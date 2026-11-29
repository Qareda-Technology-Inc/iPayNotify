import { beforeEach, describe, expect, it, vi } from 'vitest';

const router = vi.hoisted(() => ({ offline: new Set(), removed: [] }));

/* No router is ever contacted. */
vi.mock('../src/mikrotik/routeros.js', async (o) => ({
  ...(await o()),
  withRouterMikrotik: vi.fn(async (r, fn) => {
    if (router.offline.has(String(r._id))) throw new Error('SSH failed (ECONNREFUSED)');
    return fn({});
  }),
}));
vi.mock('../src/mikrotik/hotspotCommands.js', async (o) => ({
  ...(await o()),
  removeHotspotUsersBulk: vi.fn(async (_api, names) => {
    router.removed.push(...names);
    return names.length;
  }),
}));
vi.mock('../src/services/ticketNotificationService.js', () => ({ notifyTicketTransactionUpdate: vi.fn() }));

const { HotspotVoucher } = await import('../src/models/index.js');
const { buildTicketFilter, deleteUnusedTickets, generateVouchers, unusedDeletePreview } = await import(
  '../src/services/hotspotService.js'
);
const { buildHotspotUsersRemoveScript } = await import('../src/mikrotik/hotspotCommands.js');
const { addSellerAtRouter, issueAtRouter } = await import('../src/services/ticketOpsService.js');
const { createHotspotPackage, createOrg, createRouter } = await import('./helpers/fixtures.js');

const admin = { id: '64b000000000000000000001', email: 'ops@isp.test' };

describe('deleting unused codes for a filter', () => {
  let org;
  let mall;
  let shop;
  let day;
  let week;

  beforeEach(async () => {
    router.offline.clear();
    router.removed.length = 0;
    org = await createOrg({ modules: { tickets: true } });
    mall = await createRouter(org, { name: 'mall' });
    shop = await createRouter(org, { name: 'shop' });
    day = await createHotspotPackage(org, { name: '1 Day', priceCents: 500, elapsedSeconds: 86400 });
    week = await createHotspotPackage(org, { name: '1 Week', priceCents: 3000, elapsedSeconds: 7 * 86400 });
    const make = (routerId, packageId, count) =>
      generateVouchers({ count, packageId, routerId, organizationId: org._id, pushToRouter: false });
    await make(mall._id, day._id, 10);
    await make(mall._id, week._id, 4);
    await make(shop._id, day._id, 5);
  });

  const unused = (f = {}) => buildTicketFilter({ base: { organizationId: org._id }, type: 'ticket', status: 'unused', ...f });

  it('deletes only the router and plan picked, from the router first', async () => {
    const f = unused({ routerId: String(mall._id), packageId: String(day._id) });
    expect(await unusedDeletePreview(f)).toEqual({ deletable: 10, withSellers: 0, boughtOnline: 0 });
    const out = await deleteUnusedTickets(f);
    expect(out).toMatchObject({ deleted: 10, keptRouterOffline: 0 });
    expect(router.removed).toHaveLength(10);
    expect(await HotspotVoucher.countDocuments({ routerId: mall._id })).toBe(4);
    expect(await HotspotVoucher.countDocuments({ routerId: shop._id })).toBe(5);
  });

  it('keeps used codes, codes with sellers, codes bought online and named users', async () => {
    const kofi = await addSellerAtRouter(org._id, mall._id, { name: 'Kofi', phone: '' });
    await issueAtRouter({ organizationId: org._id, admin, routerId: mall._id, sellerId: kofi._id, packageId: day._id, quantity: 3 });
    const loose = await HotspotVoucher.find({ routerId: mall._id, packageId: day._id, issueSaleId: null }).limit(2);
    await HotspotVoucher.updateOne({ _id: loose[0]._id }, { usedAt: new Date() });
    await HotspotVoucher.updateOne({ _id: loose[1]._id }, { source: 'online' });
    await HotspotVoucher.create({
      organizationId: org._id,
      routerId: mall._id,
      packageId: day._id,
      code: 'richmond',
      source: 'user',
      codeType: 'user_pass',
      profileName: '1-Day',
    });

    const f = unused({ routerId: String(mall._id), packageId: String(day._id) });
    expect(await unusedDeletePreview(f)).toEqual({ deletable: 5, withSellers: 3, boughtOnline: 1 });
    expect((await deleteUnusedTickets(f)).deleted).toBe(5);
    expect(await HotspotVoucher.countDocuments({ routerId: mall._id, packageId: day._id })).toBe(6);
    expect(await HotspotVoucher.countDocuments({ issueSaleId: { $ne: null } })).toBe(3);
    expect(await HotspotVoucher.countDocuments({ code: 'richmond' })).toBe(1);
  });

  it('keeps the codes of a router it cannot reach, so they never stay live with no record', async () => {
    router.offline.add(String(shop._id));
    const out = await deleteUnusedTickets(unused({ packageId: String(day._id) }));
    expect(out).toMatchObject({ deleted: 10, keptRouterOffline: 5 });
    expect(out.routerErrors[0].message).toMatch(/ECONNREFUSED/);
    expect(await HotspotVoucher.countDocuments({ routerId: shop._id })).toBe(5);
  });

  it('removes many router users in one script line', () => {
    const line = buildHotspotUsersRemoveScript(['12345678', 'ab"cd']);
    expect(line).toBe(
      ':foreach n in={"12345678";"ab\\"cd"} do={/ip hotspot active remove [find where user=$n]; ' +
        '/ip hotspot user remove [find where name=$n]; /ip hotspot cookie remove [find where user=$n]}; :put "QFDONE"'
    );
  });
});
