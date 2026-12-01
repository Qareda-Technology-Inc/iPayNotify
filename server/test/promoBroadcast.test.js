import { beforeEach, describe, expect, it, vi } from 'vitest';

const sms = vi.hoisted(() => ({ sent: [] }));

/* No real SMS is ever sent. */
vi.mock('../src/integrations/arkesel.js', async (o) => ({
  ...(await o()),
  sendArkeselSms: vi.fn(async ({ to, message }) => {
    sms.sent.push({ to, message });
    return { ok: true };
  }),
}));

const { PppoeAccount, PlanPackage, User } = await import('../src/models/index.js');
const { runMessageBroadcast } = await import('../src/services/messageBroadcastService.js');
const { formatSmsDate } = await import('../src/services/messageRecipientService.js');
const { createOrg, createRouter } = await import('./helpers/fixtures.js');

const DAY = 86400000;
const BODY = '{{brand}}: Hi {{name}}, December is free. Paid until {{paidUntil}} ({{days_left}} days left) on {{package}}. ID {{renew_code}}';

describe('promo SMS to PPPoE customers with their next renewal date', () => {
  let org;
  let ama;
  let kofi;
  let amaUntil;
  let kofiUntil;

  beforeEach(async () => {
    sms.sent.length = 0;
    org = await createOrg({ name: 'Qare Net' });
    const router = await createRouter(org, { name: 'main' });
    const plan = await PlanPackage.create({
      organizationId: org._id, name: 'Home 20Mbps', kind: 'pppoe', activeProfile: 'home', priceCents: 20000,
    });
    ama = await User.create({ organizationId: org._id, fullName: 'Ama Mensah', phone: '0241111111', email: `ama${Date.now()}@x.test` });
    kofi = await User.create({ organizationId: org._id, fullName: 'Kofi Boateng', phone: '0242222222', email: `kofi${Date.now()}@x.test` });
    amaUntil = new Date(Date.now() + 40 * DAY);
    kofiUntil = new Date(Date.now() + 10 * DAY);
    const line = (user, secretName, paidUntil, renewCode) =>
      PppoeAccount.create({
        organizationId: org._id, routerId: router._id, userId: user._id, packageId: plan._id,
        secretName, secretPassword: 'pw', activeProfile: 'home', expiredProfile: 'expired', paidUntil, renewCode,
      });
    await line(ama, 'ama', amaUntil, `QA${Date.now()}`.slice(0, 10));
    /* Kofi has no renew ID yet: he must still get his date. */
    await line(kofi, 'kofi', kofiUntil, undefined);
  });

  it('preview lists every customer with their next renewal date, soonest first', async () => {
    const r = await runMessageBroadcast({ organizationId: String(org._id), body: BODY, audiences: { pppoe: true }, dryRun: true });
    expect(r.recipientCount).toBe(2);
    expect(r.recipients.map((x) => [x.name, x.secret, x.package])).toEqual([
      ['Kofi Boateng', 'kofi', 'Home 20Mbps'],
      ['Ama Mensah', 'ama', 'Home 20Mbps'],
    ]);
    expect(r.recipients[1].paidUntil).toBe(amaUntil.toISOString());
    expect(sms.sent).toHaveLength(0);
  });

  it('each SMS carries that customer’s own date, plan and days left', async () => {
    await runMessageBroadcast({ organizationId: String(org._id), body: BODY, audiences: { pppoe: true } });
    expect(sms.sent).toHaveLength(2);
    const toAma = sms.sent.find((s) => s.message.includes('Ama Mensah')).message;
    const toKofi = sms.sent.find((s) => s.message.includes('Kofi Boateng')).message;
    expect(toAma).toContain(`Paid until ${formatSmsDate(amaUntil)} (40 days left) on Home 20Mbps`);
    expect(toKofi).toContain(`Paid until ${formatSmsDate(kofiUntil)} (10 days left) on Home 20Mbps`);
    expect(toAma).not.toMatch(/\{\{/);
    expect(toKofi).not.toMatch(/\{\{/);
  });

  it('can SMS only the customers who got a free-days promo', async () => {
    const { grantFreePppoeDays, listFreeDayPromos } = await import('../src/services/pppoeFreeDaysService.js');
    /* Kofi is suspended, so only Ama gets the December promo. */
    await PppoeAccount.updateOne({ secretName: 'kofi', organizationId: org._id }, { $set: { disabled: true } });
    await grantFreePppoeDays({ organizationId: org._id, days: 31, label: 'December 2026 free month' });
    expect(await listFreeDayPromos(org._id)).toMatchObject([
      { key: 'december-2026-free-month', label: 'December 2026 free month', days: 31, customers: 1 },
    ]);

    const r = await runMessageBroadcast({
      organizationId: String(org._id), body: BODY, audiences: { pppoe: true }, dryRun: true,
      pppoeFreeGrantKey: 'december-2026-free-month',
    });
    expect(r.recipientCount).toBe(1);
    expect(r.recipients[0]).toMatchObject({ name: 'Ama Mensah' });
    expect(r.recipients[0].paidUntil).toBe(new Date(amaUntil.getTime() + 31 * DAY).toISOString());
    expect(r.samples[0].message).toContain(formatSmsDate(new Date(amaUntil.getTime() + 31 * DAY)));

    /* A made-up key reaches nobody rather than everybody. */
    const none = await runMessageBroadcast({
      organizationId: String(org._id), body: BODY, audiences: { pppoe: true }, dryRun: true, pppoeFreeGrantKey: 'no-such-promo',
    });
    expect(none.recipientCount).toBe(0);
  });

  it('formats dates short and in Ghana time', () => {
    expect(formatSmsDate(new Date('2027-01-10T23:30:00Z'))).toBe('10 Jan 2027');
    expect(formatSmsDate('nonsense')).toBe('');
  });
});
