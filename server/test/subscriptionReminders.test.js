import { beforeEach, describe, expect, it, vi } from 'vitest';

const out = vi.hoisted(() => ({ sms: [], mail: [] }));

/* No real SMS or email is ever sent. */
vi.mock('../src/integrations/arkesel.js', async (o) => ({
  ...(await o()),
  sendArkeselSms: vi.fn(async (m) => {
    out.sms.push(m);
    return { ok: true };
  }),
}));
vi.mock('../src/integrations/hubtel.js', async (o) => ({
  ...(await o()),
  buildHubtelCheckoutSession: vi.fn(() => ({ ok: true, mock: true, checkoutUrl: 'https://pay.test/checkout' })),
}));
vi.mock('../src/integrations/mail.js', async (o) => ({
  ...(await o()),
  sendSmtpMail: vi.fn(async (m) => {
    out.mail.push(m);
    return { ok: true };
  }),
}));

const { Admin, SubscriptionReminder, Transaction } = await import('../src/models/index.js');
const { markTransactionPaidByReference, retryPaidFulfillments } = await import('../src/services/paymentService.js');
const svc = await import('../src/services/subscriptionReminderService.js');
const { addBillingMonths, parseDay } = await import('../src/utils/fixedBillingDate.js');

const DAY = 86400000;
const today = () => parseDay(new Date().toISOString());
const day = (n) => new Date(today().getTime() + n * DAY).toISOString().slice(0, 10);
const iso = (d) => new Date(d).toISOString().slice(0, 10);

describe('subscription reminders', () => {
  beforeEach(async () => {
    out.sms.length = 0;
    out.mail.length = 0;
    await SubscriptionReminder.deleteMany({});
    await Admin.deleteMany({ role: 'super_admin' });
    await Admin.create({ email: `boss${Date.now()}@isp.test`, phone: '0207777777', role: 'super_admin', status: 'active', passwordHash: 'x' });
  });

  it('keeps the same day each month; the last day in short months', () => {
    expect(iso(addBillingMonths(parseDay('2027-01-31'), 1, 31))).toBe('2027-02-28');
    expect(iso(addBillingMonths(parseDay('2027-02-28'), 1, 31))).toBe('2027-03-31');
    expect(iso(addBillingMonths(parseDay('2026-12-05'), 1, 5))).toBe('2027-01-05');
  });

  it('status: due soon, 3 weeks of grace, then overdue', () => {
    const st = (n) => svc.reminderStatus({ renewalDate: parseDay(day(n)), graceDays: 21 }).status;
    expect(st(8)).toBe('upcoming');
    expect(st(7)).toBe('due_soon');
    expect(st(-1)).toBe('grace');
    expect(st(-21)).toBe('grace');
    expect(st(-22)).toBe('overdue');
  });

  it('marking renewed 15 days late keeps the fixed date', async () => {
    const r = await svc.createSubscriptionReminder({ customerName: 'Ama', phone: '233241111111', service: 'Starlink', renewalDate: day(-15) });
    expect(r).toMatchObject({ phone: '0241111111', graceDays: 21, status: 'grace', graceDaysLeft: 6 });
    const renewed = await svc.markSubscriptionRenewed(r._id);
    expect(iso(renewed.renewalDate)).toBe(iso(addBillingMonths(parseDay(day(-15)), 1, r.billingDay)));
  });

  it('checks the input', async () => {
    await expect(svc.createSubscriptionReminder({ customerName: '', renewalDate: day(1) })).rejects.toMatchObject({ status: 400 });
    await expect(svc.createSubscriptionReminder({ customerName: 'A', renewalDate: '2027-02-30' })).rejects.toMatchObject({ status: 400 });
    await expect(svc.createSubscriptionReminder({ customerName: 'A', phone: '12', renewalDate: day(1) })).rejects.toMatchObject({ status: 400 });
  });

  it('daily reminder to the super admin lists due soon, in grace and recently overdue only', async () => {
    await svc.createSubscriptionReminder({ customerName: 'Soon', renewalDate: day(2) });
    await svc.createSubscriptionReminder({ customerName: 'Grace', renewalDate: day(-5) });
    await svc.createSubscriptionReminder({ customerName: 'Late', renewalDate: day(-25) });
    await svc.createSubscriptionReminder({ customerName: 'Gone', renewalDate: day(-60) });
    await svc.createSubscriptionReminder({ customerName: 'Later', renewalDate: day(20) });

    const r = await svc.runSubscriptionReminderJob();
    expect(r).toMatchObject({ listed: 3, emails: 1, sms: 1 });
    expect(out.mail[0].subject).toBe('Subscription reminders: 1 renewing soon, 1 in grace, 1 overdue');
    expect(out.mail[0].text).toMatch(/Soon: renews in 2 days/);
    expect(out.mail[0].text).not.toMatch(/Gone|Later/);
    expect(out.sms[0].to).toMatch(/207777777$/);
  });

  it('sends nothing when nothing is due', async () => {
    await svc.createSubscriptionReminder({ customerName: 'Later', renewalDate: day(20) });
    expect(await svc.runSubscriptionReminderJob()).toMatchObject({ listed: 0 });
    expect(out.mail).toHaveLength(0);
  });

  it('customer renews online: found by renew ID or phone, paid once, date stays on the same day', async () => {
    const r = await svc.createSubscriptionReminder({
      customerName: 'Ama Mensah', phone: '0241111111', service: 'Starlink', priceCents: 75000, renewalDate: day(-10),
    });
    expect(r.renewCode).toMatch(/^QF[A-Z2-9]{6}$/);
    expect(r.renewUrl).toContain(`id=${r.renewCode}`);

    const byCode = await svc.findSubscriptionForRenew({ renewCode: r.renewCode.toLowerCase() });
    const byPhone = await svc.findSubscriptionForRenew({ phone: '233241111111', pppoeMatchesForPhone: async () => 0 });
    expect(String(byCode._id)).toBe(String(r._id));
    expect(String(byPhone._id)).toBe(String(r._id));
    await expect(svc.findSubscriptionForRenew({ phone: '0241111111', pppoeMatchesForPhone: async () => 1 })).rejects.toMatchObject({ status: 409 });
    expect(await svc.findSubscriptionForRenew({ renewCode: 'QFNOPE22' })).toBeNull();

    const quote = svc.quoteSubscription(byCode);
    expect(quote).toMatchObject({ type: 'subscription', status: 'grace', amountCents: 75000, service: 'Starlink' });
    const next = addBillingMonths(parseDay(day(-10)), 1, r.billingDay);
    expect(iso(quote.nextRenewalAfterPay)).toBe(iso(next));

    const checkout = await svc.createSubscriptionCheckout(byCode, { customerMsisdn: '0249999999' });
    await expect(svc.createSubscriptionCheckout(byCode, {})).rejects.toMatchObject({ publicCode: 'renewal_payment_pending' });

    /* Three confirmations of the same payment at once. */
    await Promise.all([1, 2, 3].map(() => markTransactionPaidByReference(checkout.clientReference, { TransactionId: 'h1' })));
    const after = await SubscriptionReminder.findById(r._id);
    expect(iso(after.renewalDate)).toBe(iso(next));
    const tx = await Transaction.findOne({ clientReference: checkout.clientReference }).lean();
    expect(tx).toMatchObject({ kind: 'subscription', status: 'paid' });
    expect(tx.organizationId).toBeUndefined();
    expect(tx.meta.fulfillment).toBe('done');
    expect(out.sms.filter((m) => /is renewed/.test(m.message))).toHaveLength(1);

    /* A lost "done" mark is repaired by the retry job without renewing again. */
    await Transaction.updateOne(
      { _id: tx._id },
      { $unset: { 'meta.renewedUntil': '', 'meta.fulfillment': '' }, $set: { 'meta.renewClaimedAt': new Date(Date.now() - 600000).toISOString(), updatedAt: new Date(Date.now() - 600000) } },
      { timestamps: false }
    );
    await retryPaidFulfillments();
    expect(iso((await SubscriptionReminder.findById(r._id)).renewalDate)).toBe(iso(next));
    expect((await Transaction.findById(tx._id).lean()).meta.fulfillment).toBe('done');
    expect(out.sms.filter((m) => /is renewed/.test(m.message))).toHaveLength(1);
  });

  it('SMS link tells the customer the date, amount and link', async () => {
    const r = await svc.createSubscriptionReminder({ customerName: 'Kofi Boateng', phone: '0242222222', service: 'Starlink', priceCents: 45000, renewalDate: day(3) });
    await svc.smsRenewLink(r._id);
    expect(out.sms[0].message).toMatch(/^Hi Kofi, your Starlink renews on .*\. Amount GHS 450\.00\. Renew online: https:\/\/app\.test\/portal\/renew\?id=QF/);
    const noPhone = await svc.createSubscriptionReminder({ customerName: 'Yaw', renewalDate: day(3) });
    await expect(svc.smsRenewLink(noPhone._id)).rejects.toMatchObject({ status: 400 });
  });
});

