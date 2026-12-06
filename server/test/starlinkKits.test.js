import { beforeEach, describe, expect, it, vi } from 'vitest';

const out = vi.hoisted(() => ({ sms: [], mail: [] }));

/* No real SMS, email or Hubtel call is ever made. */
vi.mock('../src/integrations/arkesel.js', async (o) => ({
  ...(await o()),
  sendArkeselSms: vi.fn(async ({ to, message }) => {
    out.sms.push({ to, message });
    return { ok: true };
  }),
}));
vi.mock('../src/integrations/mail.js', async (o) => ({
  ...(await o()),
  sendSmtpMail: vi.fn(async (m) => {
    out.mail.push(m);
    return { ok: true };
  }),
}));
vi.mock('../src/services/paymentAdminNotifyService.js', () => ({ notifyTransactionPaidAdminEmail: vi.fn() }));
vi.mock('../src/integrations/hubtel.js', async (o) => ({
  ...(await o()),
  buildHubtelCheckoutSession: vi.fn(() => ({ ok: true, mock: true, checkoutUrl: 'https://pay.test/checkout' })),
}));

const { StarlinkKit, Transaction, OrgLedgerEntry, Admin } = await import('../src/models/index.js');
const kits = await import('../src/services/starlinkKitService.js');
const { addBillingMonths, parseDay } = await import('../src/utils/fixedBillingDate.js');
const { markTransactionPaidByReference } = await import('../src/services/paymentService.js');
const { createOrg, setPlatformFee } = await import('./helpers/fixtures.js');

const DAY = 86400000;
const today = () => parseDay(new Date().toISOString());
const dayOffset = (n) => new Date(today().getTime() + n * DAY);
const iso = (d) => d.toISOString().slice(0, 10);

describe('fixed renewal dates', () => {
  it('keeps the billing day, using the last day of shorter months', () => {
    const jan31 = parseDay('2027-01-31');
    const feb = addBillingMonths(jan31, 1, 31);
    expect(iso(feb)).toBe('2027-02-28');
    expect(iso(addBillingMonths(feb, 1, 31))).toBe('2027-03-31');
    expect(iso(addBillingMonths(parseDay('2028-01-31'), 1, 31))).toBe('2028-02-29');
    expect(iso(addBillingMonths(parseDay('2026-12-05'), 1, 5))).toBe('2027-01-05');
    expect(iso(addBillingMonths(parseDay('2026-12-05'), 12, 5))).toBe('2027-12-05');
  });

  it('status: paid, due soon, 3 weeks of grace, then overdue', () => {
    const at = (n) => kits.kitStatus({ nextDueDate: dayOffset(n), graceDays: 21 }).status;
    expect(at(8)).toBe('paid');
    expect(at(7)).toBe('due_soon');
    expect(at(0)).toBe('grace');
    expect(at(-21)).toBe('grace'); // last day of grace
    expect(at(-22)).toBe('overdue');
    expect(kits.kitStatus({ nextDueDate: dayOffset(-5), graceDays: 21 }).graceDaysLeft).toBe(16);
  });
});

describe('Starlink kits', () => {
  let org;

  beforeEach(async () => {
    out.sms.length = 0;
    out.mail.length = 0;
    await setPlatformFee(500);
    org = await createOrg({ name: 'Qare Net' });
  });

  const addKit = (o = {}) =>
    kits.createStarlinkKit(
      {
        customerName: 'Ama Mensah',
        phone: '0241111111',
        kitNumber: `kit${Math.random().toString().slice(2, 11)}`,
        planName: 'Residential',
        priceCents: 75000,
        nextDueDate: iso(dayOffset(-15)),
        ...o,
      },
      org._id
    );

  it('a late renewal keeps the fixed date: paying 15 days late still renews from the old date', async () => {
    const kit = await addKit();
    expect(kit.renewCode).toMatch(/^QF[A-Z2-9]{6}$/);
    expect(kit.kitNumber).toMatch(/^KIT/);
    const due = kit.nextDueDate;
    const { kit: renewed } = await kits.adminRenewStarlinkKit(kit._id, { method: 'cash', actorEmail: 'boss@isp.test' }, org._id);
    expect(iso(renewed.nextDueDate)).toBe(iso(addBillingMonths(due, 1, kit.billingDay)));
    expect(renewed.renewals[0]).toMatchObject({ method: 'cash', amountCents: 75000, by: 'boss@isp.test', periods: 1 });
    expect(out.sms[0].message).toMatch(/is renewed\. Next renewal date/);

    /* Months behind: each period paid moves it one month; the day never changes. */
    const two = await kits.adminRenewStarlinkKit(kit._id, { periods: 2, notifyCustomer: false }, org._id);
    expect(iso(two.kit.nextDueDate)).toBe(iso(addBillingMonths(due, 3, kit.billingDay)));
    expect(two.kit.renewals[1].amountCents).toBe(150000);
  });

  it('undo takes back a mistaken renewal', async () => {
    const kit = await addKit();
    await kits.adminRenewStarlinkKit(kit._id, { notifyCustomer: false }, org._id);
    const back = await kits.undoLastStarlinkRenewal(kit._id, org._id);
    expect(iso(back.nextDueDate)).toBe(iso(kit.nextDueDate));
    expect(back.renewals).toHaveLength(0);
    await expect(kits.undoLastStarlinkRenewal(kit._id, org._id)).rejects.toMatchObject({ status: 400 });
  });

  it('refuses a duplicate kit number and a bad phone', async () => {
    await addKit({ kitNumber: 'KIT123' });
    await expect(addKit({ kitNumber: ' kit123 ' })).rejects.toMatchObject({ status: 409 });
    await expect(addKit({ phone: '12' })).rejects.toMatchObject({ status: 400 });
    await expect(addKit({ nextDueDate: '2027-02-30' })).rejects.toMatchObject({ status: 400 });
  });

  it('customer renews online with the renew ID or kit number; the payment applies once', async () => {
    const kit = await addKit({ kitNumber: 'KIT304125361' });
    const byCode = await kits.findStarlinkKitForRenew({ renewCode: kit.renewCode.toLowerCase() });
    const byKit = await kits.findStarlinkKitForRenew({ renewCode: 'kit 304125361' });
    expect(String(byCode._id)).toBe(String(kit._id));
    expect(String(byKit._id)).toBe(String(kit._id));

    const quote = kits.quoteStarlinkKit(byCode);
    expect(quote).toMatchObject({ type: 'starlink', status: 'grace', amountCents: 75000, graceDaysLeft: 6 });
    expect(iso(new Date(quote.nextDueAfterPay))).toBe(iso(addBillingMonths(kit.nextDueDate, 1, kit.billingDay)));

    const checkout = await kits.createStarlinkRenewalCheckout(byCode, { customerMsisdn: '0249999999' });
    expect(checkout.checkoutUrl).toBe('https://pay.test/checkout');
    /* A second checkout right away is held back until the customer says "pay again". */
    await expect(kits.createStarlinkRenewalCheckout(byCode, {})).rejects.toMatchObject({ publicCode: 'renewal_payment_pending' });

    await markTransactionPaidByReference(checkout.clientReference, { TransactionId: 'h1' });
    await markTransactionPaidByReference(checkout.clientReference, { TransactionId: 'h1' }); // duplicate callback

    const after = await StarlinkKit.findById(kit._id);
    expect(iso(after.nextDueDate)).toBe(iso(addBillingMonths(kit.nextDueDate, 1, kit.billingDay)));
    expect(after.renewals).toHaveLength(1);
    expect(after.renewals[0].method).toBe('online');

    const tx = await Transaction.findOne({ clientReference: checkout.clientReference }).lean();
    expect(tx).toMatchObject({ status: 'paid', kind: 'starlink_renewal' });
    expect(tx.meta.fulfillment).toBe('done');
    expect(tx.meta.smsNotification.status).toBe('sent');
    expect(out.sms.find((s) => s.to.endsWith('249999999')).message).toMatch(/Next renewal date/);

    /* The money reaches the organisation's wallet like any online sale (minus the 5% fee). */
    const credit = await OrgLedgerEntry.findOne({ transactionId: tx._id, type: 'sale_credit' }).lean();
    expect(credit.amountCents).toBe(71250);

    /* Online payments cannot be undone by an admin. */
    await expect(kits.undoLastStarlinkRenewal(kit._id, org._id)).rejects.toMatchObject({ status: 400 });
  });

  it('a payment whose "done" mark was lost is never applied twice', async () => {
    const kit = await addKit();
    const checkout = await kits.createStarlinkRenewalCheckout(kit, { customerMsisdn: '0249999999' });
    await markTransactionPaidByReference(checkout.clientReference, { TransactionId: 'h2' });
    const renewedTo = (await StarlinkKit.findById(kit._id)).nextDueDate;

    /* Another confirmation saved an old copy of the payment over the marks. */
    await Transaction.updateOne(
      { clientReference: checkout.clientReference },
      {
        $unset: { 'meta.renewedUntil': '', 'meta.fulfillment': '' },
        $set: { 'meta.renewClaimedAt': new Date(Date.now() - 10 * 60000).toISOString(), updatedAt: new Date(Date.now() - 10 * 60000) },
      },
      { timestamps: false }
    );
    const smsBefore = out.sms.length;
    const { retryPaidFulfillments } = await import('../src/services/paymentService.js');
    await retryPaidFulfillments();

    const after = await StarlinkKit.findById(kit._id);
    expect(after.nextDueDate.getTime()).toBe(renewedTo.getTime());
    expect(after.renewals).toHaveLength(1);
    const tx = await Transaction.findOne({ clientReference: checkout.clientReference }).lean();
    expect(tx.meta).toMatchObject({ fulfillment: 'done' });
    expect(new Date(tx.meta.renewedUntil).getTime()).toBe(renewedTo.getTime());
    expect(out.sms.length).toBe(smsBefore);
  });

  it('three confirmations of one payment at once: renewed once and marked done', async () => {
    const kit = await addKit();
    const checkout = await kits.createStarlinkRenewalCheckout(kit, { customerMsisdn: '0249999999' });
    await Promise.all([1, 2, 3].map(() => markTransactionPaidByReference(checkout.clientReference, { TransactionId: 'h3' })));
    const after = await StarlinkKit.findById(kit._id);
    expect(after.renewals).toHaveLength(1);
    const tx = await Transaction.findOne({ clientReference: checkout.clientReference }).lean();
    expect(tx.meta).toMatchObject({ fulfillment: 'done', walletSettled: true });
    expect(new Date(tx.meta.renewedUntil).getTime()).toBe(after.nextDueDate.getTime());
  });

  it('a phone shared by a kit and a PPPoE line asks for the renew ID', async () => {
    await addKit({ phone: '0243333333' });
    const kit = await kits.findStarlinkKitForRenew({ phone: '233243333333', pppoeMatchesForPhone: async () => 0 });
    expect(kit.customerName).toBe('Ama Mensah');
    await expect(
      kits.findStarlinkKitForRenew({ phone: '0243333333', pppoeMatchesForPhone: async () => 1 })
    ).rejects.toMatchObject({ status: 409 });
    /* No kit with that phone: the PPPoE flow handles it. */
    expect(await kits.findStarlinkKitForRenew({ phone: '0200000000' })).toBeNull();
  });
});

describe('Starlink reminders', () => {
  let org;

  beforeEach(async () => {
    out.sms.length = 0;
    out.mail.length = 0;
    org = await createOrg({ name: 'Qare Net' });
    await Admin.create({
      organizationId: org._id, email: `boss${Date.now()}@isp.test`, phone: '0207777777',
      role: 'org_admin', passwordHash: 'x', status: 'active',
    }).catch(() => {});
  });

  const kitDueIn = (n, o = {}) =>
    kits.createStarlinkKit(
      {
        customerName: `Kofi ${n}`, phone: '0242222222', kitNumber: `KIT${n + 1000}${Date.now() % 1000}`,
        priceCents: 60000, nextDueDate: iso(dayOffset(n)), ...o,
      },
      org._id
    );

  it('picks the latest step only: before, on the day, during grace, last grace day', () => {
    const step = (n) => kits.reminderStepFor({ nextDueDate: dayOffset(n), graceDays: 21 });
    expect(step(10)).toBeNull();
    expect(step(7)).toBe('before-7');
    expect(step(5)).toBe('before-7');
    expect(step(3)).toBe('before-3');
    expect(step(1)).toBe('before-1');
    expect(step(0)).toBe('due');
    expect(step(-8)).toBe('grace-7');
    expect(step(-14)).toBe('grace-14');
    expect(step(-21)).toBe('grace-last');
    expect(step(-22)).toBeNull();
  });

  it('sends each reminder once, tells the customer how long is left, and lists kits for the admins', async () => {
    await kitDueIn(3);
    await kitDueIn(-10);
    await kitDueIn(30);
    await kitDueIn(-40);
    await kitDueIn(-5, { smsReminders: false });

    const first = await kits.runStarlinkReminderJob({ organizationId: org._id });
    expect(first.sent).toBe(2);
    const customer = out.sms.filter((s) => s.to.endsWith('242222222')).map((s) => s.message);
    expect(customer).toHaveLength(2);
    expect(customer.find((m) => m.includes('renews on'))).toMatch(/\(3 days\)\. Amount GHS 600\.00\. Renew ID QF/);
    expect(customer.find((m) => m.includes('not renewed yet'))).toMatch(/11 days left/);

    /* Admins get one list: the kit due in 3 days and the two in grace (one has SMS off). */
    expect(first.adminDigests).toBe(1);
    expect(out.mail[0].subject).toMatch(/2 in grace, 1 due soon/);

    out.sms.length = 0;
    const again = await kits.runStarlinkReminderJob({ organizationId: org._id });
    expect(again.sent).toBe(0);
    expect(out.sms.filter((s) => s.to.endsWith('242222222'))).toHaveLength(0);
  });

  it('a renewed kit gets no more grace reminders', async () => {
    const kit = await kitDueIn(-10);
    await kits.adminRenewStarlinkKit(kit._id, { notifyCustomer: false }, org._id);
    const r = await kits.runStarlinkReminderJob({ organizationId: org._id });
    expect(r.sent).toBe(0);
  });
});
