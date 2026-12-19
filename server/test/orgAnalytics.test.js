import { describe, expect, it } from 'vitest';

const { HotspotVoucher, PppoeAccount, Transaction } = await import('../src/models/index.js');
const { getOrgAnalytics } = await import('../src/services/orgAnalyticsService.js');
const { createHotspotPackage, createOrg, createRouter } = await import('./helpers/fixtures.js');

let n = 0;
async function pay(org, over, at) {
  const tx = await Transaction.create({
    organizationId: org._id, amountCents: 500, status: 'paid', kind: 'voucher', provider: 'paystack', clientReference: `a-${++n}`, ...over,
  });
  await Transaction.collection.updateOne({ _id: tx._id }, { $set: { createdAt: new Date(at) } });
}
const ticket = (org, router, pkg, usedAt, over = {}) =>
  HotspotVoucher.create({
    organizationId: org._id, routerId: router._id, packageId: pkg._id, code: `c${++n}`, profileName: 'p', usedAt: usedAt && new Date(usedAt), ...over,
  });

const period = { from: new Date('2026-03-10T00:00:00Z'), to: new Date('2026-03-12T23:59:59.999Z') };

describe('organisation analytics', () => {
  it('adds up tickets, renewals, activations and payments, and compares with the days before', async () => {
    const org = await createOrg();
    const [a, b] = [await createRouter(org, { name: 'Osu' }), await createRouter(org, { name: 'Legon' })];
    const pkg = await createHotspotPackage(org, { priceCents: 300 });
    const line = await PppoeAccount.create({
      organizationId: org._id, routerId: b._id, secretName: 's', secretPassword: 'x', activeProfile: 'p', expiredProfile: 'e', paidUntil: new Date(),
    });
    const online = { packageId: pkg._id, meta: { routerId: String(a._id) } };

    await pay(org, online, '2026-03-10T10:00:00Z');
    await pay(org, { ...online, status: 'failed' }, '2026-03-10T11:00:00Z');
    await pay(org, { kind: 'renewal', amountCents: 10000, pppoeAccountId: line._id }, '2026-03-12T09:00:00Z');
    await ticket(org, a, pkg, '2026-03-10T10:05:00Z', { source: 'online' });
    await ticket(org, a, pkg, '2026-03-12T10:20:00Z');
    /* Not counted as tickets: unused, a named user, the period before, another organisation. */
    await ticket(org, a, pkg, null);
    await ticket(org, a, pkg, '2026-03-11T08:00:00Z', { source: 'user' });
    await ticket(org, a, pkg, '2026-03-08T08:00:00Z');
    const other = await createOrg();
    await pay(other, {}, '2026-03-10T10:00:00Z');

    const r = await getOrgAnalytics(org._id, period);
    expect(r.totals).toMatchObject({
      cents: 10800, onlineCents: 500, ticketCents: 300, renewalCents: 10000, ticketQty: 2, renewalQty: 1, activations: 2,
      payments: { started: 3, paid: 2 },
    });
    expect(r.previousTotals).toMatchObject({ cents: 300, activations: 1 });
    expect(r.days).toEqual([
      { day: '2026-03-10', onlineCents: 500, ticketCents: 0, renewalCents: 0 },
      { day: '2026-03-11', onlineCents: 0, ticketCents: 0, renewalCents: 0 },
      { day: '2026-03-12', onlineCents: 0, ticketCents: 300, renewalCents: 10000 },
    ]);
    expect(r.activationHours[10]).toBe(2);
    expect(r.sites.map((s) => [s.label, s.cents])).toEqual([['Legon', 10000], ['Osu', 800]]);

    const osu = await getOrgAnalytics(org._id, { ...period, routerId: String(a._id) });
    expect(osu.totals).toMatchObject({ cents: 800, renewalCents: 0, payments: { started: 2, paid: 1 } });
    const legon = await getOrgAnalytics(org._id, { ...period, routerId: String(b._id) });
    expect(legon.totals).toMatchObject({ cents: 10000, ticketQty: 0, payments: { started: 1, paid: 1 } });
  });
});
