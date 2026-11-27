import { beforeEach, describe, expect, it, vi } from 'vitest';

const hsMocks = vi.hoisted(() => ({
  addHotspotUser: vi.fn(async () => ({ '.id': '*9' })),
  upsertHotspotUserProfile: vi.fn(async () => {}),
  disconnectHotspotUser: vi.fn(async () => {}),
  sendArkeselSms: vi.fn(async () => ({ ok: true })),
}));

/* No router, SMS or mail provider is ever contacted. */
vi.mock('../src/mikrotik/routeros.js', async (o) => ({ ...(await o()), withRouterMikrotik: vi.fn(async (_r, fn) => fn({})) }));
vi.mock('../src/mikrotik/hotspotCommands.js', async (o) => ({
  ...(await o()),
  addHotspotUser: hsMocks.addHotspotUser,
  upsertHotspotUserProfile: hsMocks.upsertHotspotUserProfile,
  disconnectHotspotUser: hsMocks.disconnectHotspotUser,
}));
vi.mock('../src/services/hotspotExpirySchedulerService.js', () => ({ syncHotspotExpiryScheduler: vi.fn(async () => ({})) }));
vi.mock('../src/integrations/arkesel.js', async (o) => ({ ...(await o()), sendArkeselSms: hsMocks.sendArkeselSms }));
vi.mock('../src/integrations/mail.js', async (o) => ({ ...(await o()), sendSmtpMail: vi.fn(async () => ({ ok: true })) }));

const { HotspotVoucher, Transaction } = await import('../src/models/index.js');
const { createHotspotUser, renewHotspotUser } = await import('../src/services/hotspotUserService.js');
const { buildTicketFilter, listTicketBatches } = await import('../src/services/hotspotService.js');
const { activatedTicketSales } = await import('../src/services/ticketSalesReportService.js');
const { plansForRouter } = await import('../src/services/ticketOpsService.js');
const { renderLoginPage } = await import('../src/services/captiveTemplates.js');
const { createHotspotPackage, createOrg, createRouter } = await import('./helpers/fixtures.js');

describe('named hotspot users', () => {
  let org;
  let router;
  let day;
  let week;

  beforeEach(async () => {
    Object.values(hsMocks).forEach((m) => m.mockClear());
    org = await createOrg();
    router = await createRouter(org);
    day = await createHotspotPackage(org, { name: '1 Day', priceCents: 500, elapsedSeconds: 86400 });
    week = await createHotspotPackage(org, { name: '1 Week', priceCents: 3000, elapsedSeconds: 7 * 86400 });
  });

  const add = (extra = {}) =>
    createHotspotUser({
      organizationId: org._id,
      routerId: router._id,
      packageId: day._id,
      username: 'richmond',
      hotspotServer: 'hotspot1',
      ...extra,
    });

  it('adds richmond on a plan, with the password on the router, and records the sale', async () => {
    const out = await add({ password: 'pass123', customerPhone: '0241234567', customerName: 'Richmond A.' });
    expect(out.routerError).toBeUndefined();
    const v = await HotspotVoucher.findById(out.user._id).lean();
    expect(v).toMatchObject({ code: 'richmond', source: 'user', codeType: 'user_pass', password: 'pass123', customerName: 'Richmond A.' });
    expect(hsMocks.addHotspotUser).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: 'richmond', password: 'pass123' }));

    const tx = await Transaction.findOne({ kind: 'hotspot_user' }).lean();
    expect(tx).toMatchObject({ status: 'paid', amountCents: 500, meta: expect.objectContaining({ action: 'create', code: 'richmond' }) });
    expect(hsMocks.sendArkeselSms).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/user name is richmond and password pass123/) })
    );
  });

  it('can make a password, or have none, and takes the amount received', async () => {
    const auto = await add({ generatePassword: true, amountCents: 300 });
    expect(auto.user.password).toMatch(/^\d{6}$/);
    expect(auto.sale.amountCents).toBe(300);
    const none = await add({ username: 'ama.k' });
    expect(none.user.password).toBe('');
    expect(hsMocks.addHotspotUser).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ name: 'ama.k', password: '' }));
  });

  it('refuses bad or taken names', async () => {
    await expect(add({ username: 'rich mond' })).rejects.toMatchObject({ status: 400 });
    await expect(add({ username: 'ab' })).rejects.toMatchObject({ status: 400 });
    await add();
    await expect(add({ username: 'Richmond' })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Renew it instead/) });
  });

  it('renew gives a fresh period on another plan and records a second sale', async () => {
    const { user } = await add();
    await HotspotVoucher.updateOne(
      { _id: user._id },
      { $set: { usedAt: new Date(Date.now() - 2 * 86400000), validUntil: new Date(Date.now() - 86400000), lockedMac: 'AA:BB:CC:DD:EE:FF', bytesIn: 900 } }
    );
    const out = await renewHotspotUser(user._id, { organizationId: org._id, packageId: week._id });
    expect(out.routerError).toBeUndefined();
    const v = await HotspotVoucher.findById(user._id).lean();
    expect(v).toMatchObject({ code: 'richmond', usedAt: null, validUntil: null, lockedMac: '', bytesIn: 0, elapsedSeconds: 7 * 86400 });
    expect(String(v.packageId)).toBe(String(week._id));
    expect(hsMocks.disconnectHotspotUser).toHaveBeenCalledWith(expect.anything(), 'richmond');

    const sales = await Transaction.find({ kind: 'hotspot_user' }).sort({ createdAt: 1 }).lean();
    expect(sales.map((t) => [t.meta.action, t.amountCents])).toEqual([
      ['create', 500],
      ['renew', 3000],
    ]);
  });

  it('users are kept apart from tickets: not seller stock, not batches, not counted again at login', async () => {
    const { user } = await add();
    await HotspotVoucher.updateOne({ _id: user._id }, { $set: { usedAt: new Date() } });
    expect((await activatedTicketSales(String(org._id), new Date(Date.now() - 3600000))).qty).toBe(0);
    expect(await listTicketBatches({ organizationId: String(org._id) })).toHaveLength(0);
    const plans = await plansForRouter(String(org._id), String(router._id));
    expect(plans.every((p) => !p.available)).toBe(true);

    expect(buildTicketFilter({ type: 'user', q: 'rich' }).$and).toEqual(
      expect.arrayContaining([{ source: 'user' }, { code: { $regex: '^rich', $options: 'i' } }])
    );
    expect(buildTicketFilter({ type: 'ticket' }).$and).toEqual(expect.arrayContaining([{ source: { $ne: 'user' } }]));
  });

  it('login page takes a user name and an optional password', () => {
    const html = renderLoginPage({});
    expect(html).toContain('Access code or user name');
    expect(html).toMatch(/<details class="pw">[\s\S]*type="password" name="password" value=""/);
  });
});
