import { beforeEach, describe, expect, it, vi } from 'vitest';

const rt = vi.hoisted(() => ({ offline: new Set(), set: [], kicked: [] }));

/* No router is ever contacted. */
vi.mock('../src/mikrotik/routeros.js', async (o) => ({
  ...(await o()),
  withRouterMikrotik: vi.fn(async (r, fn) => {
    if (rt.offline.has(String(r._id))) throw new Error('SSH failed (ECONNREFUSED)');
    return fn({});
  }),
}));
vi.mock('../src/mikrotik/pppoeCommands.js', async (o) => ({
  ...(await o()),
  /* Router row as it was: on the active profile with the old date comment. */
  findPppSecretByName: vi.fn(async (_api, name) => ({ '.id': '*1', name, profile: 'premium', comment: 'old date', disabled: 'false' })),
  setPppSecret: vi.fn(async (_api, _id, fields, name) => { rt.set.push({ name, ...fields }); }),
  addPppSecret: vi.fn(async () => {}),
  disconnectPppSessionsBySecretName: vi.fn(async (_api, name) => { rt.kicked.push(name); }),
}));

const { PppoeAccount } = await import('../src/models/index.js');
const { grantFreePppoeDays, grantKeyFromLabel, pushFreeDaysToRouters } = await import(
  '../src/services/pppoeFreeDaysService.js'
);
const { createOrg, createRouter } = await import('./helpers/fixtures.js');

const DAY = 86400000;
/* Real time: router sync decides active vs expired by the real clock. */
const now = new Date();
const at = (days) => new Date(now.getTime() + days * DAY);

describe('giving every PPPoE customer free days', () => {
  let org;
  let router;
  const line = (secretName, paidUntil, extra = {}) =>
    PppoeAccount.create({
      organizationId: org._id,
      routerId: router._id,
      secretName,
      secretPassword: 'pw',
      activeProfile: 'premium',
      expiredProfile: 'expired',
      paidUntil,
      ...extra,
    });

  beforeEach(async () => {
    rt.offline.clear();
    rt.set.length = 0;
    rt.kicked.length = 0;
    org = await createOrg();
    router = await createRouter(org, { name: 'main' });
    await line('ama', at(9)); // pays on the 10th
    await line('kofi', at(25)); // pays on the 26th
    await line('yaw', at(-5)); // ended 5 days ago
    await line('esi', at(-200)); // left long ago
    await line('kwame', at(20), { disabled: true }); // suspended
  });

  const input = (o = {}) => ({ organizationId: org._id, days: 31, label: 'December 2026 free month', ...o });
  const until = async (name) => (await PppoeAccount.findOne({ secretName: name }).lean()).paidUntil.getTime();

  it('adds the days to each customer’s own date, whatever day they pay', async () => {
    expect(await grantFreePppoeDays(input(), { dryRun: true, now })).toMatchObject({
      active: 2, recentlyEnded: 0, alreadyGiven: 0, suspended: 1, endedLongAgo: 2, key: 'december-2026-free-month',
    });
    expect(await until('ama')).toBe(at(9).getTime()); // dry run changes nothing

    const out = await grantFreePppoeDays(input({ actorEmail: 'boss@isp.test' }), { now });
    expect(out).toMatchObject({ granted: 2, reenabled: 0, changedMeanwhile: 0 });
    expect(await until('ama')).toBe(at(40).getTime());
    expect(await until('kofi')).toBe(at(56).getTime());
    expect(await until('yaw')).toBe(at(-5).getTime());
    expect(await until('esi')).toBe(at(-200).getTime());
    expect(await until('kwame')).toBe(at(20).getTime());

    const ama = await PppoeAccount.findOne({ secretName: 'ama' }).lean();
    expect(ama.freeGrants).toHaveLength(1);
    expect(ama.freeGrants[0]).toMatchObject({ key: 'december-2026-free-month', days: 31, by: 'boss@isp.test' });
    expect(ama.freeGrants[0].previousPaidUntil.getTime()).toBe(at(9).getTime());
  });

  it('never gives the same promo twice, even when pressed again', async () => {
    await grantFreePppoeDays(input(), { now });
    const again = await grantFreePppoeDays(input({ label: '  december 2026 FREE month ' }), { now });
    expect(again).toMatchObject({ granted: 0, alreadyGiven: 2 });
    expect(await until('ama')).toBe(at(40).getTime());
  });

  it('can also switch back on customers who ended recently, counted from today', async () => {
    const out = await grantFreePppoeDays(input({ includeExpiredWithinDays: 30 }), { now });
    expect(out).toMatchObject({ granted: 2, reenabled: 1, endedLongAgo: 1 });
    expect(await until('yaw')).toBe(at(31).getTime());
    expect(await until('esi')).toBe(at(-200).getTime());
  });

  it('keeps online customers connected and moves switched-on customers to the active profile', async () => {
    await PppoeAccount.updateOne({ secretName: 'yaw' }, { $set: { paidUntil: at(-2) } });
    const out = await grantFreePppoeDays(input({ includeExpiredWithinDays: 30 }), { now });
    /* Router still has yaw on the expired profile. */
    const { findPppSecretByName } = await import('../src/mikrotik/pppoeCommands.js');
    findPppSecretByName.mockImplementation(async (_api, name) => ({
      '.id': '*1', name, profile: name === 'yaw' ? 'expired' : 'premium', comment: 'old date', disabled: 'false',
    }));
    const r = await pushFreeDaysToRouters(out);
    expect(r).toMatchObject({ synced: 3, failed: 0 });
    expect(rt.kicked).toEqual(['yaw']);
    expect(rt.set.find((x) => x.name === 'ama')).toMatchObject({ profile: 'premium' });
    expect(rt.set.find((x) => x.name === 'ama').comment).toContain(at(40).toISOString().slice(0, 10));
    expect(rt.set.find((x) => x.name === 'yaw')).toMatchObject({ profile: 'premium' });
  });

  it('an offline router does not undo the free days', async () => {
    const out = await grantFreePppoeDays(input(), { now });
    rt.offline.add(String(router._id));
    const r = await pushFreeDaysToRouters(out);
    expect(r).toMatchObject({ synced: 0, failed: 2 });
    expect(r.errors[0].message).toMatch(/ECONNREFUSED/);
    expect(await until('ama')).toBe(at(40).getTime());
  });

  it('skips a customer whose date changed while it ran', async () => {
    const { PppoeAccount: P } = await import('../src/models/index.js');
    const spy = vi.spyOn(P, 'updateOne');
    spy.mockImplementationOnce(async () => ({ modifiedCount: 0 }));
    const out = await grantFreePppoeDays(input(), { now });
    spy.mockRestore();
    expect(out).toMatchObject({ granted: 1, changedMeanwhile: 1 });
  });

  it('checks the input', async () => {
    await expect(grantFreePppoeDays(input({ days: 0 }), { now })).rejects.toMatchObject({ status: 400 });
    await expect(grantFreePppoeDays(input({ days: 200 }), { now })).rejects.toMatchObject({ status: 400 });
    await expect(grantFreePppoeDays(input({ label: ' !! ' }), { now })).rejects.toMatchObject({ status: 400 });
    expect(grantKeyFromLabel('December 2026 — Free!')).toBe('december-2026-free');
  });
});
