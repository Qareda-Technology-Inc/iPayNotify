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
vi.mock('../src/integrations/mail.js', async (o) => ({
  ...(await o()),
  sendSmtpMail: vi.fn(async (m) => {
    out.mail.push(m);
    return { ok: true };
  }),
}));

const { Admin, SubscriptionReminder } = await import('../src/models/index.js');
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
});
