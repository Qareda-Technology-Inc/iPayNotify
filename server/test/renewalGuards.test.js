import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/integrations/mail.js', async (o) => ({ ...(await o()), sendSmtpMail: vi.fn().mockResolvedValue({ ok: true }) }));
vi.mock('../src/integrations/arkesel.js', async (o) => ({ ...(await o()), sendArkeselSms: vi.fn().mockResolvedValue({ ok: true }) }));
vi.mock('../src/services/paymentSmsService.js', () => ({ notifyTransactionPaidSms: vi.fn() }));
vi.mock('../src/services/paymentAdminNotifyService.js', () => ({ notifyTransactionPaidAdminEmail: vi.fn() }));
/* No router is ever contacted. */
vi.mock('../src/mikrotik/routeros.js', async (o) => ({
  ...(await o()),
  withRouterMikrotik: vi.fn(async (_router, fn) => fn({})),
}));
vi.mock('../src/mikrotik/pppoeCommands.js', async (o) => ({
  ...(await o()),
  findPppSecretByName: vi.fn(async () => ({ '.id': '*1' })),
  setPppSecret: vi.fn(async () => {}),
  addPppSecret: vi.fn(async () => {}),
  disconnectPppSessionsBySecretName: vi.fn(async () => {}),
}));
vi.mock('../src/integrations/hubtel.js', async (o) => ({
  ...(await o()),
  buildHubtelCheckoutSession: vi.fn(() => ({ ok: true, mock: true, checkoutUrl: 'https://pay.test/checkout' })),
}));

const { PppoeAccount, PlanPackage, Transaction } = await import('../src/models/index.js');
const { adminRenewPppoeAccount } = await import('../src/services/pppoeService.js');
const { createPppoeRenewalCheckout, markTransactionPaidByReference } = await import('../src/services/paymentService.js');
const { createOrg, createRouter, setPlatformFee } = await import('./helpers/fixtures.js');

const DAY = 86400000;

describe('PPPoE renewal guards', () => {
  let org;
  let acc;
  let left;

  beforeEach(async () => {
    await setPlatformFee(500);
    org = await createOrg();
    const router = await createRouter(org);
    const plan = await PlanPackage.create({
      organizationId: org._id,
      name: 'Premium plan',
      kind: 'pppoe',
      priceCents: 25000,
      durationAmount: 30,
      durationUnit: 'day',
      activeProfile: 'premium',
    });
    left = new Date(Date.now() + 2 * DAY);
    acc = await PppoeAccount.create({
      organizationId: org._id,
      routerId: router._id,
      packageId: plan._id,
      secretName: `kofi${Date.now()}`,
      secretPassword: 'pw',
      renewCode: `R${Date.now()}`,
      activeProfile: 'premium',
      expiredProfile: 'expired',
      paidUntil: left,
    });
  });

  const daysAdded = async () => {
    const fresh = await PppoeAccount.findById(acc._id);
    return Math.round((fresh.paidUntil - left) / DAY);
  };

  const momoPaid = async () => {
    const out = await createPppoeRenewalCheckout({ renewCode: acc.renewCode, customerMsisdn: '0241234567' });
    await markTransactionPaidByReference(out.clientReference, { TransactionId: 'h1' });
  };

  it('admin renew after a MoMo renewal is refused until confirmed', async () => {
    await momoPaid();
    expect(await daysAdded()).toBe(30);

    await expect(adminRenewPppoeAccount(acc._id, { organizationId: org._id })).rejects.toMatchObject({
      status: 409,
      publicCode: 'recent_renewal',
      message: expect.stringMatching(/already renewed by MoMo/),
    });
    expect(await daysAdded()).toBe(30);

    await adminRenewPppoeAccount(acc._id, { organizationId: org._id, allowRepeat: true });
    expect(await daysAdded()).toBe(60);
  });

  it('first admin renew goes through; a second one warns', async () => {
    await adminRenewPppoeAccount(acc._id, { organizationId: org._id });
    expect(await daysAdded()).toBe(30);
    await expect(adminRenewPppoeAccount(acc._id, { organizationId: org._id })).rejects.toMatchObject({
      publicCode: 'recent_renewal',
      message: expect.stringMatching(/by an admin/),
    });
  });

  it('admin renew warns while a MoMo payment is still in progress', async () => {
    await createPppoeRenewalCheckout({ renewCode: acc.renewCode, customerMsisdn: '0241234567' });
    await expect(adminRenewPppoeAccount(acc._id, { organizationId: org._id })).rejects.toMatchObject({
      publicCode: 'recent_renewal',
      message: expect.stringMatching(/may still go through/),
    });
  });

  it('renew page will not start a second payment while one is in progress', async () => {
    await createPppoeRenewalCheckout({ renewCode: acc.renewCode, customerMsisdn: '0241234567' });
    await expect(
      createPppoeRenewalCheckout({ renewCode: acc.renewCode, customerMsisdn: '0241234567' })
    ).rejects.toMatchObject({ status: 409, publicCode: 'renewal_payment_pending' });

    const again = await createPppoeRenewalCheckout({
      renewCode: acc.renewCode,
      customerMsisdn: '0241234567',
      payAgain: true,
    });
    expect(again.clientReference).toBeTruthy();
  });

  it('renew page says the line was just paid', async () => {
    await momoPaid();
    await expect(
      createPppoeRenewalCheckout({ renewCode: acc.renewCode, customerMsisdn: '0241234567' })
    ).rejects.toMatchObject({ publicCode: 'renewal_recently_paid', message: expect.stringMatching(/do not need to pay again/) });
  });

  it('an old abandoned checkout does not block', async () => {
    const tx = await Transaction.create({
      organizationId: org._id,
      pppoeAccountId: acc._id,
      amountCents: 25000,
      status: 'pending',
      kind: 'renewal',
      clientReference: `old${Date.now()}`,
    });
    await Transaction.collection.updateOne({ _id: tx._id }, { $set: { createdAt: new Date(Date.now() - 20 * 60000) } });
    const out = await createPppoeRenewalCheckout({ renewCode: acc.renewCode, customerMsisdn: '0241234567' });
    expect(out.clientReference).toBeTruthy();
  });
});

describe('PPPoE renewal confirmed several times at once', () => {
  it('keeps the renewal marks, so the retry job never extends it again', async () => {
    const org = await createOrg();
    const router = await createRouter(org);
    const plan = await PlanPackage.create({
      organizationId: org._id, name: 'Plan', kind: 'pppoe', priceCents: 10000, durationAmount: 30, durationUnit: 'day', activeProfile: 'p',
    });
    const until = new Date(Date.now() + 2 * DAY);
    const acc = await PppoeAccount.create({
      organizationId: org._id, routerId: router._id, packageId: plan._id, secretName: `race${Date.now()}`, secretPassword: 'pw',
      renewCode: `RC${Date.now()}`, activeProfile: 'p', expiredProfile: 'e', paidUntil: until,
    });
    const out = await createPppoeRenewalCheckout({ renewCode: acc.renewCode, customerMsisdn: '0241234567' });
    await Promise.all([1, 2, 3].map(() => markTransactionPaidByReference(out.clientReference, { TransactionId: 'r1' })));
    const tx = await Transaction.findOne({ clientReference: out.clientReference }).lean();
    expect(tx.meta.renewedUntil).toBeTruthy();
    expect(tx.meta.walletSettled).toBe(true);
    const fresh = await PppoeAccount.findById(acc._id);
    expect(Math.round((fresh.paidUntil - until) / DAY)).toBe(30);
  });
});
