import mongoose from 'mongoose';
import { SubscriptionReminder } from '../models/index.js';
import { config } from '../config.js';
import { sendArkeselSms } from '../integrations/arkesel.js';
import { sendSmtpMail } from '../integrations/mail.js';
import { normalizeGhanaMsisdn } from '../utils/phoneGhana.js';
import { addBillingMonths, daysFromToday, parseDay, startOfDay, DAY_MS } from '../utils/fixedBillingDate.js';
import { alertRecipients } from './routerMonitorService.js';

export const DUE_SOON_DAYS = 7;
export const DEFAULT_GRACE_DAYS = 21;
/** Overdue ones stay in the daily reminder this many days after grace ends, then drop off. */
const OVERDUE_REMIND_DAYS = 7;

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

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

const view = (r, now) => ({ ...(typeof r.toObject === 'function' ? r.toObject() : r), ...reminderStatus(r, now) });

export async function listSubscriptionReminders({ now = new Date() } = {}) {
  const rows = await SubscriptionReminder.find().sort({ renewalDate: 1 }).lean();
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
  if (input.graceDays !== undefined && input.graceDays !== '') {
    const g = Math.floor(Number(input.graceDays));
    if (!Number.isFinite(g) || g < 0 || g > 90) throw httpError(400, 'Grace period must be 0–90 days.');
    out.graceDays = g;
  }
  return out;
}

export async function createSubscriptionReminder(input) {
  return view(await SubscriptionReminder.create(readInput(input)));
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
