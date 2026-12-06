import mongoose from 'mongoose';
import { SubscriptionReminder, Transaction } from '../models/index.js';
import { config } from '../config.js';
import { sendArkeselSms } from '../integrations/arkesel.js';
import { sendSmtpMail } from '../integrations/mail.js';
import { normalizeGhanaMsisdn } from '../utils/phoneGhana.js';
import { addBillingMonths, daysFromToday, parseDay, startOfDay, DAY_MS } from '../utils/fixedBillingDate.js';
import { alertRecipients } from './routerMonitorService.js';
import { allocateUniqueRenewCode, normalizeRenewCode } from '../utils/renewCode.js';
import { publicRenewUrl } from '../utils/renewLink.js';
import { newClientReference, startHubtelCheckoutForTx } from './paymentService.js';

export const DUE_SOON_DAYS = 7;
export const DEFAULT_GRACE_DAYS = 21;
/** Overdue ones stay in the daily reminder this many days after grace ends, then drop off. */
const OVERDUE_REMIND_DAYS = 7;

function httpError(status, message, extra = {}) {
  const e = new Error(message);
  e.status = status;
  Object.assign(e, extra);
  return e;
}

const money = (cents, currency = 'GHS') => `${currency} ${((Number(cents) || 0) / 100).toFixed(2)}`;

export function formatDay(d) {
  return new Date(d).toLocaleDateString('en-GB', { timeZone: 'Africa/Accra', day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * - upcoming: renewal more than 7 days away
 * - due_soon: within 7 days (0 = today)
 * - grace: date passed, still within grace (the last grace day included)
 * - overdue: grace over, not renewed
 */
export function reminderStatus(r, now = new Date()) {
  const daysToRenewal = daysFromToday(r.renewalDate, now);
  const graceEndsAt = new Date(startOfDay(r.renewalDate).getTime() + (Number(r.graceDays) || 0) * DAY_MS);
  const graceLeft = daysFromToday(graceEndsAt, now);
  let status = 'upcoming';
  if (daysToRenewal <= DUE_SOON_DAYS) status = 'due_soon';
  if (daysToRenewal < 0) status = graceLeft >= 0 ? 'grace' : 'overdue';
  return { status, daysToRenewal, graceEndsAt, graceDaysLeft: Math.max(0, graceLeft) };
}

function view(r, now) {
  const { paidTransactionIds, ...rest } = typeof r.toObject === 'function' ? r.toObject() : r;
  return { ...rest, ...reminderStatus(r, now), renewUrl: rest.renewCode ? publicRenewUrl(rest.renewCode) : '' };
}

export async function listSubscriptionReminders({ now = new Date() } = {}) {
  let rows = await SubscriptionReminder.find().sort({ renewalDate: 1 }).lean();
  if (rows.some((r) => !r.renewCode)) {
    for (const r of rows) if (!r.renewCode) await ensureRenewCode(r._id);
    rows = await SubscriptionReminder.find().sort({ renewalDate: 1 }).lean();
  }
  return rows.map((r) => view(r, now));
}

function readInput(input, { partial = false } = {}) {
  const out = {};
  if (!partial || input.customerName !== undefined) {
    out.customerName = String(input.customerName || '').trim().slice(0, 120);
    if (!out.customerName) throw httpError(400, 'Enter the customer name.');
  }
  if (input.phone !== undefined) {
    const raw = String(input.phone || '').trim();
    const msisdn = raw ? normalizeGhanaMsisdn(raw) : '';
    if (raw && !msisdn) throw httpError(400, 'Enter a valid phone number (e.g. 024 123 4567).');
    out.phone = msisdn ? `0${msisdn.slice(3)}` : '';
  }
  if (input.service !== undefined) out.service = String(input.service || '').trim().slice(0, 60);
  if (!partial || input.renewalDate !== undefined) {
    const d = parseDay(input.renewalDate);
    if (!d) throw httpError(400, 'Enter the renewal date.');
    out.renewalDate = d;
    out.billingDay = d.getUTCDate();
  }
  if (input.priceCents !== undefined) {
    const p = Math.round(Number(input.priceCents));
    if (!Number.isFinite(p) || p < 0) throw httpError(400, 'Enter a valid price.');
    out.priceCents = p;
  }
  if (input.graceDays !== undefined && input.graceDays !== '') {
    const g = Math.floor(Number(input.graceDays));
    if (!Number.isFinite(g) || g < 0 || g > 90) throw httpError(400, 'Grace period must be 0–90 days.');
    out.graceDays = g;
  }
  return out;
}

export async function createSubscriptionReminder(input) {
  return view(await SubscriptionReminder.create({ ...readInput(input), renewCode: await allocateUniqueRenewCode() }));
}

export async function updateSubscriptionReminder(id, input) {
  if (!mongoose.isValidObjectId(String(id))) throw httpError(404, 'Not found.');
  const doc = await SubscriptionReminder.findByIdAndUpdate(id, { $set: readInput(input, { partial: true }) }, { new: true });
  if (!doc) throw httpError(404, 'Not found.');
  return view(doc);
}

export async function deleteSubscriptionReminder(id) {
  if (!mongoose.isValidObjectId(String(id))) throw httpError(404, 'Not found.');
  const r = await SubscriptionReminder.deleteOne({ _id: id });
  if (!r.deletedCount) throw httpError(404, 'Not found.');
  return { ok: true };
}

/** Renewed: the date moves one month, on the same day, however late it was paid. */
export async function markSubscriptionRenewed(id) {
  if (!mongoose.isValidObjectId(String(id))) throw httpError(404, 'Not found.');
  const doc = await SubscriptionReminder.findById(id);
  if (!doc) throw httpError(404, 'Not found.');
  const from = doc.renewalDate;
  const updated = await SubscriptionReminder.findOneAndUpdate(
    { _id: id, renewalDate: from },
    { $set: { renewalDate: addBillingMonths(from, 1, doc.billingDay), lastRenewedAt: new Date() } },
    { new: true }
  );
  if (!updated) throw httpError(409, 'It was just changed. Refresh and check the date.');
  return view(updated);
}

function line(r) {
  const s = reminderStatus(r);
  const who = `${r.customerName}${r.phone ? ` (${r.phone})` : ''}${r.service ? ` — ${r.service}` : ''}`;
  if (s.status === 'overdue') return `${who}: NOT renewed, grace ended ${formatDay(s.graceEndsAt)}`;
  if (s.status === 'grace') {
    return `${who}: not renewed, was due ${formatDay(r.renewalDate)}, ${s.graceDaysLeft} grace day${s.graceDaysLeft === 1 ? '' : 's'} left`;
  }
  return `${who}: renews ${s.daysToRenewal === 0 ? 'today' : `in ${s.daysToRenewal} day${s.daysToRenewal === 1 ? '' : 's'}`} (${formatDay(r.renewalDate)})`;
}

/**
 * Daily: one email + SMS to the super admins listing subscriptions renewing within 3 days,
 * in grace, or overdue (for a week after grace ends). Nothing is sent when the list is empty.
 */
export async function runSubscriptionReminderJob({ now = new Date() } = {}) {
  const rows = await SubscriptionReminder.find({
    renewalDate: { $lte: new Date(startOfDay(now).getTime() + 3 * DAY_MS) },
  })
    .sort({ renewalDate: 1 })
    .lean();
  const items = rows.filter((r) => {
    const s = reminderStatus(r, now);
    return s.status !== 'overdue' || daysFromToday(s.graceEndsAt, now) >= -OVERDUE_REMIND_DAYS;
  });
  if (!items.length) return { listed: 0, emails: 0, sms: 0 };

  const count = (st) => items.filter((r) => reminderStatus(r, now).status === st).length;
  const soon = count('due_soon');
  const grace = count('grace');
  const overdue = count('overdue');
  const parts = [soon && `${soon} renewing soon`, grace && `${grace} in grace`, overdue && `${overdue} overdue`].filter(Boolean);
  const lines = items.map(line);
  const appUrl = config.publicAppUrl ? `${String(config.publicAppUrl).replace(/\/$/, '')}/super/subscriptions` : '';
  const subject = `Subscription reminders: ${parts.join(', ')}`;
  const text = `${lines.join('\n')}${appUrl ? `\n\nOpen: ${appUrl}` : ''}`;
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const html = `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>${appUrl ? `<p><a href="${esc(appUrl)}">Open subscription reminders</a></p>` : ''}`;
  const sms = `Subscriptions: ${parts.join(', ')}. ${items
    .slice(0, 3)
    .map((r) => r.customerName)
    .join(', ')}${items.length > 3 ? '…' : ''}`;

  const { emails, phones } = await alertRecipients(null);
  const [mail, texts] = await Promise.all([
    Promise.allSettled(emails.map((to) => sendSmtpMail({ to, subject, text, html }))),
    Promise.allSettled(phones.map((to) => sendArkeselSms({ to, message: sms }))),
  ]);
  const ok = (rs) => rs.filter((r) => r.status === 'fulfilled' && r.value?.ok).length;
  return { listed: items.length, emails: ok(mail), sms: ok(texts) };
}

/* —— Online renewal on the public renew page —— */

/** Older rows had no renew ID: give them one the first time it is needed. */
export async function ensureRenewCode(id) {
  const doc = await SubscriptionReminder.findById(id);
  if (doc && !doc.renewCode) {
    doc.renewCode = await allocateUniqueRenewCode();
    await doc.save();
  }
  return doc;
}

function phoneVariants(raw) {
  const msisdn = normalizeGhanaMsisdn(raw);
  return msisdn ? [`0${msisdn.slice(3)}`, msisdn] : [];
}

/**
 * The subscription a customer means on the renew page, or null (then it is a PPPoE line).
 * A phone must match exactly one account across subscriptions and PPPoE lines.
 */
export async function findSubscriptionForRenew({ renewCode, phone, pppoeMatchesForPhone }) {
  const code = normalizeRenewCode(renewCode);
  if (code) return SubscriptionReminder.findOne({ renewCode: code });
  const variants = phoneVariants(phone);
  if (!variants.length) return null;
  const subs = await SubscriptionReminder.find({ phone: { $in: variants } });
  if (!subs.length) return null;
  const others = pppoeMatchesForPhone ? await pppoeMatchesForPhone() : 0;
  if (subs.length + others > 1) {
    throw httpError(409, 'Several accounts match that phone. Use the renew ID you were sent instead.');
  }
  return subs[0];
}

export function quoteSubscription(r, now = new Date()) {
  const s = reminderStatus(r, now);
  return {
    type: 'subscription',
    renewCode: r.renewCode,
    customerName: r.customerName,
    customerPhone: r.phone || null,
    service: r.service || 'Subscription',
    packageName: r.service || 'Subscription',
    amountCents: r.priceCents || 0,
    currency: r.currency || 'GHS',
    needsPrice: !(r.priceCents > 0),
    renewalDate: r.renewalDate,
    nextRenewalAfterPay: addBillingMonths(r.renewalDate, 1, r.billingDay),
    ...s,
  };
}

const PAID_WINDOW_MS = 30 * 60 * 1000;
const PENDING_WINDOW_MS = 10 * 60 * 1000;

export async function createSubscriptionCheckout(r, { customerMsisdn, customerName, payAgain = false }) {
  if (!(r.priceCents > 0)) throw httpError(400, 'This subscription has no price yet. Ask your provider.');
  if (!payAgain) {
    const now = Date.now();
    const [paid, pending] = await Promise.all([
      Transaction.exists({ subscriptionReminderId: r._id, status: 'paid', updatedAt: { $gte: new Date(now - PAID_WINDOW_MS) } }),
      Transaction.exists({ subscriptionReminderId: r._id, status: 'pending', createdAt: { $gte: new Date(now - PENDING_WINDOW_MS) } }),
    ]);
    if (paid) {
      throw httpError(409, `This was renewed a few minutes ago. The next renewal date is ${formatDay(r.renewalDate)}.`, {
        publicCode: 'renewal_recently_paid',
      });
    }
    if (pending) {
      throw httpError(409, 'A payment started a few minutes ago and may still go through. Approve the MoMo prompt, or wait a few minutes.', {
        publicCode: 'renewal_payment_pending',
      });
    }
  }
  const msisdn = normalizeGhanaMsisdn(customerMsisdn) || normalizeGhanaMsisdn(r.phone) || '';
  if (!msisdn) throw httpError(400, 'Enter the MoMo number that will pay.');
  const name = String(customerName || '').trim() || r.customerName;
  /* No organisation: this is the platform's own customer, paid to the platform's Hubtel account. */
  const tx = await Transaction.create({
    subscriptionReminderId: r._id,
    amountCents: r.priceCents,
    currency: r.currency || 'GHS',
    status: 'pending',
    kind: 'subscription',
    clientReference: newClientReference(),
    provider: 'hubtel',
    customerPhone: msisdn,
    customerName: name,
    meta: { service: r.service || '', renewCode: r.renewCode, fulfillment: 'pending' },
  });
  return startHubtelCheckoutForTx(tx, {
    description: `${r.service || 'Subscription'} renewal — ${r.customerName}`,
    packageName: r.service || 'Subscription',
    customerMsisdn: msisdn,
    customerName: name,
  });
}

/**
 * Paid online: move the renewal date one month (same day). The callback, the status poll and the
 * retry job may all arrive here for one payment; it is applied once, and lost marks are repaired.
 */
export async function fulfillSubscriptionPayment(txDoc) {
  const tx = await Transaction.findOneAndUpdate(
    { _id: txDoc._id, status: 'paid', 'meta.renewedUntil': { $exists: false }, 'meta.renewClaimedAt': { $exists: false } },
    { $set: { 'meta.renewClaimedAt': new Date().toISOString() } },
    { new: true }
  );
  if (!tx) return { ok: true, already: true };

  let doc = null;
  let repaired = false;
  for (let i = 0; i < 5 && !doc; i++) {
    const r = await SubscriptionReminder.findById(tx.subscriptionReminderId);
    if (!r) {
      await Transaction.updateOne({ _id: tx._id }, { $set: { 'meta.fulfillment': 'failed', 'meta.reason': 'subscription_missing' } });
      return { ok: false, reason: 'subscription_missing' };
    }
    if (r.paidTransactionIds.some((id) => String(id) === String(tx._id))) {
      doc = r;
      repaired = true;
      break;
    }
    doc = await SubscriptionReminder.findOneAndUpdate(
      { _id: r._id, renewalDate: r.renewalDate, paidTransactionIds: { $ne: tx._id } },
      {
        $set: { renewalDate: addBillingMonths(r.renewalDate, 1, r.billingDay), lastRenewedAt: new Date() },
        $push: { paidTransactionIds: { $each: [tx._id], $slice: -50 } },
      },
      { new: true }
    );
  }
  if (!doc) throw new Error('subscription renewal: kept changing');

  await Transaction.updateOne({ _id: tx._id }, { $set: { 'meta.fulfillment': 'done', 'meta.renewedUntil': doc.renewalDate } });
  tx.meta = { ...tx.meta, fulfillment: 'done', renewedUntil: doc.renewalDate };
  if (!repaired) await notifySubscriptionPaid(tx, doc);
  return { ok: true, kind: 'subscription', renewalDate: doc.renewalDate };
}

/** Thank-you SMS with the next renewal date (once per payment). */
export async function notifySubscriptionPaid(tx, docArg) {
  const r = docArg || (await SubscriptionReminder.findById(tx.subscriptionReminderId));
  if (!r || !tx.customerPhone) return;
  let status;
  try {
    const res = await sendArkeselSms({
      to: tx.customerPhone,
      message: `Thank you ${String(r.customerName).split(/\s+/)[0]}. Your ${r.service || 'subscription'} is renewed. Next renewal date: ${formatDay(r.renewalDate)}.`,
    });
    status = res.skipped ? { status: 'skipped', reason: res.reason || 'not_configured' } : { status: res.ok ? 'sent' : 'failed', at: new Date().toISOString() };
  } catch (e) {
    status = { status: 'failed', at: new Date().toISOString(), error: e?.message || 'sms_threw' };
  }
  await Transaction.updateOne({ _id: tx._id }, { $set: { 'meta.smsNotification': status } });
}

/** Admin "SMS link": tells the customer the date, amount and their renew link. */
export async function smsRenewLink(id) {
  const r = await ensureRenewCode(id);
  if (!r) throw httpError(404, 'Not found.');
  const to = normalizeGhanaMsisdn(r.phone);
  if (!to) throw httpError(400, 'Add a phone number first.');
  const s = reminderStatus(r);
  const when =
    s.status === 'grace' || s.status === 'overdue'
      ? `was due on ${formatDay(r.renewalDate)}`
      : `renews on ${formatDay(r.renewalDate)}`;
  const amount = r.priceCents > 0 ? ` Amount ${money(r.priceCents, r.currency)}.` : '';
  const res = await sendArkeselSms({
    to,
    message: `Hi ${String(r.customerName).split(/\s+/)[0]}, your ${r.service || 'subscription'} ${when}.${amount} Renew online: ${publicRenewUrl(r.renewCode)}`,
  });
  if (!res.ok && !res.mock) throw httpError(502, res.error || res.reason || 'SMS was not sent.');
  return { ok: true };
}
