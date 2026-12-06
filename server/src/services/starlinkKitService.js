import mongoose from 'mongoose';
import { StarlinkKit, Transaction } from '../models/index.js';
import { config } from '../config.js';
import { sendArkeselSms } from '../integrations/arkesel.js';
import { sendSmtpMail } from '../integrations/mail.js';
import { normalizeGhanaMsisdn } from '../utils/phoneGhana.js';
import { allocateUniqueRenewCode, normalizeRenewCode } from '../utils/renewCode.js';
import { publicRenewUrl } from '../utils/renewLink.js';
import { addBillingMonths, daysFromToday, parseDay, startOfDay, DAY_MS } from '../utils/fixedBillingDate.js';
import { resolveSmsBranding } from './smsRouterBranding.js';
import { alertRecipients } from './routerMonitorService.js';
import { notifyTransactionPaidAdminEmail } from './paymentAdminNotifyService.js';
import { newClientReference, startHubtelCheckoutForTx } from './paymentService.js';

/** Days before the renewal date that count as "due soon". */
export const DUE_SOON_DAYS = 7;
export const DEFAULT_GRACE_DAYS = 21;
const MAX_PERIODS = 12;
/** Renew page: a paid renewal this recent, or a MoMo payment still going through, needs "pay again". */
const PORTAL_PAID_WINDOW_MS = 30 * 60 * 1000;
const PENDING_WINDOW_MS = 10 * 60 * 1000;

function httpError(status, message, extra = {}) {
  const e = new Error(message);
  e.status = status;
  Object.assign(e, extra);
  return e;
}

/** "5 Jan 2027" in Ghana time. */
export function formatKitDate(d) {
  if (!d) return '';
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return '';
  return x.toLocaleDateString('en-GB', { timeZone: 'Africa/Accra', day: 'numeric', month: 'short', year: 'numeric' });
}

function money(cents, currency = 'GHS') {
  return `${currency} ${(Math.max(0, Number(cents) || 0) / 100).toFixed(2)}`;
}

export function graceEndsAt(kit) {
  return new Date(startOfDay(kit.nextDueDate).getTime() + (Number(kit.graceDays) || 0) * DAY_MS);
}

/**
 * Where a kit stands today.
 * - paid: renewal date more than 7 days away
 * - due_soon: renewal date within 7 days
 * - grace: renewal date passed, still within the grace days (up to and including the last grace day)
 * - overdue: grace is over and it was not renewed
 */
export function kitStatus(kit, now = new Date()) {
  const daysToDue = daysFromToday(kit.nextDueDate, now);
  const graceEnd = graceEndsAt(kit);
  const graceDaysLeft = daysFromToday(graceEnd, now);
  let status;
  if (kit.cancelled) status = 'cancelled';
  else if (daysToDue > DUE_SOON_DAYS) status = 'paid';
  else if (daysToDue > 0) status = 'due_soon';
  else if (graceDaysLeft >= 0) status = 'grace';
  else status = 'overdue';
  return { status, daysToDue, graceEndsAt: graceEnd, graceDaysLeft: Math.max(0, graceDaysLeft) };
}

function publicKit(kit, now) {
  const k = typeof kit.toObject === 'function' ? kit.toObject() : kit;
  const { remindersSent, ...rest } = k;
  const lastReminder = (remindersSent || []).reduce((a, r) => (!a || r.at > a.at ? r : a), null);
  return {
    ...rest,
    ...kitStatus(k, now),
    renewUrl: k.renewCode ? publicRenewUrl(k.renewCode) : '',
    lastReminder,
  };
}

function orgFilter(organizationId) {
  if (!organizationId || !mongoose.isValidObjectId(String(organizationId))) return {};
  return { organizationId: new mongoose.Types.ObjectId(String(organizationId)) };
}

function requireOrg(organizationId) {
  if (!organizationId || !mongoose.isValidObjectId(String(organizationId))) {
    throw httpError(400, 'Pick an organisation first.');
  }
  return String(organizationId);
}

/** List kits with today's status, soonest renewal first, plus counts per status. */
export async function listStarlinkKits(organizationId, { now = new Date() } = {}) {
  const rows = await StarlinkKit.find(orgFilter(organizationId)).sort({ nextDueDate: 1 }).lean();
  const kits = rows.map((k) => publicKit(k, now));
  const summary = { total: 0, paid: 0, due_soon: 0, grace: 0, overdue: 0, cancelled: 0 };
  for (const k of kits) {
    summary[k.status] += 1;
    if (k.status !== 'cancelled') summary.total += 1;
  }
  return { kits, summary };
}

export async function getStarlinkKit(id, organizationId) {
  if (!mongoose.isValidObjectId(String(id))) return null;
  return StarlinkKit.findOne({ _id: id, ...orgFilter(organizationId) });
}

function cleanText(v, max = 120) {
  return String(v ?? '').trim().slice(0, max);
}

function readPrice(v) {
  if (v === undefined) return undefined;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 0) throw httpError(400, 'Enter a valid price.');
  return n;
}

function readWhole(v, { min, max, label }) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < min || n > max) throw httpError(400, `${label} must be between ${min} and ${max}.`);
  return n;
}

function readPhone(v) {
  const raw = cleanText(v, 30);
  if (!raw) return '';
  const msisdn = normalizeGhanaMsisdn(raw);
  if (!msisdn) throw httpError(400, 'Enter a valid Ghana phone number (e.g. 024 123 4567).');
  return `0${msisdn.slice(3)}`;
}

export function normalizeKitNumber(v) {
  return String(v || '').trim().toUpperCase().replace(/\s+/g, '');
}

function duplicateKitError(e) {
  if (e?.code === 11000 && /kitNumber/.test(String(e.message))) {
    return httpError(409, 'This kit number is already in the list.');
  }
  return e;
}

/**
 * @param {object} input customerName, kitNumber, nextDueDate (YYYY-MM-DD), billingDay?, priceCents, ...
 */
export async function createStarlinkKit(input, organizationId) {
  const orgId = requireOrg(organizationId);
  const customerName = cleanText(input.customerName);
  if (!customerName) throw httpError(400, 'Enter the customer name.');
  const kitNumber = normalizeKitNumber(input.kitNumber);
  if (!kitNumber) throw httpError(400, 'Enter the Starlink kit number.');
  const due = parseDay(input.nextDueDate);
  if (!due) throw httpError(400, 'Enter the next renewal date.');
  const billingDay =
    input.billingDay != null && input.billingDay !== ''
      ? readWhole(input.billingDay, { min: 1, max: 31, label: 'Billing day' })
      : due.getUTCDate();
  try {
    const doc = await StarlinkKit.create({
      organizationId: orgId,
      userId: input.userId && mongoose.isValidObjectId(String(input.userId)) ? input.userId : undefined,
      customerName,
      phone: readPhone(input.phone),
      email: cleanText(input.email),
      kitNumber,
      starlinkAccount: cleanText(input.starlinkAccount, 60),
      location: cleanText(input.location),
      planName: cleanText(input.planName, 60),
      priceCents: readPrice(input.priceCents) ?? 0,
      currency: cleanText(input.currency, 5) || 'GHS',
      billingDay,
      periodMonths:
        input.periodMonths != null && input.periodMonths !== ''
          ? readWhole(input.periodMonths, { min: 1, max: 12, label: 'Months per period' })
          : 1,
      nextDueDate: due,
      graceDays:
        input.graceDays != null && input.graceDays !== ''
          ? readWhole(input.graceDays, { min: 0, max: 90, label: 'Grace days' })
          : DEFAULT_GRACE_DAYS,
      smsReminders: input.smsReminders !== false,
      notes: cleanText(input.notes, 500),
      renewCode: await allocateUniqueRenewCode(),
    });
    return doc;
  } catch (e) {
    throw duplicateKitError(e);
  }
}

const EDITABLE_TEXT = { customerName: 120, email: 120, starlinkAccount: 60, location: 120, planName: 60, notes: 500 };

export async function updateStarlinkKit(id, patch, organizationId) {
  const kit = await getStarlinkKit(id, organizationId);
  if (!kit) throw httpError(404, 'Kit not found.');
  for (const [key, max] of Object.entries(EDITABLE_TEXT)) {
    if (patch[key] !== undefined) kit[key] = cleanText(patch[key], max);
  }
  if (!kit.customerName) throw httpError(400, 'Enter the customer name.');
  if (patch.kitNumber !== undefined) {
    const k = normalizeKitNumber(patch.kitNumber);
    if (!k) throw httpError(400, 'Enter the Starlink kit number.');
    kit.kitNumber = k;
  }
  if (patch.phone !== undefined) kit.phone = readPhone(patch.phone);
  if (patch.priceCents !== undefined) kit.priceCents = readPrice(patch.priceCents);
  if (patch.billingDay !== undefined && patch.billingDay !== '') {
    kit.billingDay = readWhole(patch.billingDay, { min: 1, max: 31, label: 'Billing day' });
  }
  if (patch.periodMonths !== undefined && patch.periodMonths !== '') {
    kit.periodMonths = readWhole(patch.periodMonths, { min: 1, max: 12, label: 'Months per period' });
  }
  if (patch.graceDays !== undefined && patch.graceDays !== '') {
    kit.graceDays = readWhole(patch.graceDays, { min: 0, max: 90, label: 'Grace days' });
  }
  if (patch.nextDueDate !== undefined) {
    const due = parseDay(patch.nextDueDate);
    if (!due) throw httpError(400, 'Enter the next renewal date.');
    kit.nextDueDate = due;
    /* Changing the date by hand also moves the billing day, unless one was given. */
    if (patch.billingDay === undefined || patch.billingDay === '') kit.billingDay = due.getUTCDate();
  }
  if (patch.smsReminders !== undefined) kit.smsReminders = Boolean(patch.smsReminders);
  if (patch.cancelled !== undefined) kit.cancelled = Boolean(patch.cancelled);
  try {
    await kit.save();
  } catch (e) {
    throw duplicateKitError(e);
  }
  return kit;
}

export async function deleteStarlinkKit(id, organizationId) {
  const kit = await getStarlinkKit(id, organizationId);
  if (!kit) throw httpError(404, 'Kit not found.');
  await kit.deleteOne();
  return { ok: true };
}

/**
 * Move the renewal date forward by `periods` periods, on the kit's billing day.
 * The date never moves to the payment day: a late payment pays for the period that already
 * started. Only applies if nobody renewed it meanwhile (same nextDueDate as read).
 * @returns {Promise<{ kit, fromDue: Date, toDue: Date } | null>} null when it changed meanwhile
 */
async function advanceKit(kit, periods, entry) {
  const fromDue = new Date(kit.nextDueDate);
  const toDue = addBillingMonths(fromDue, periods * (Number(kit.periodMonths) || 1), kit.billingDay);
  const now = new Date();
  const filter = { _id: kit._id, nextDueDate: fromDue };
  /* One payment renews a kit once, even if its "done" mark on the payment is lost. */
  if (entry.transactionId) filter['renewals.transactionId'] = { $ne: entry.transactionId };
  const updated = await StarlinkKit.findOneAndUpdate(
    filter,
    {
      $set: { nextDueDate: toDue, lastRenewedAt: now },
      $push: { renewals: { ...entry, at: now, periods, fromDue, toDue } },
    },
    { new: true }
  );
  return updated ? { kit: updated, fromDue, toDue } : null;
}

const ADMIN_METHODS = new Set(['cash', 'momo', 'bank', 'other']);

/** An admin records a renewal paid outside the app (cash, MoMo to the office…). */
export async function adminRenewStarlinkKit(id, input, organizationId) {
  const kit = await getStarlinkKit(id, organizationId);
  if (!kit) throw httpError(404, 'Kit not found.');
  if (kit.cancelled) throw httpError(400, 'This kit is cancelled. Switch it back on before renewing.');
  const periods = readWhole(input.periods ?? 1, { min: 1, max: MAX_PERIODS, label: 'Periods' });
  const method = ADMIN_METHODS.has(input.method) ? input.method : 'cash';
  const amountCents =
    input.amountCents !== undefined && input.amountCents !== '' ? readPrice(input.amountCents) : kit.priceCents * periods;
  const out = await advanceKit(kit, periods, {
    method,
    amountCents,
    by: cleanText(input.actorEmail),
    note: cleanText(input.note, 200),
  });
  if (!out) throw httpError(409, 'This kit was just renewed by someone else. Refresh and check the date.');
  if (input.notifyCustomer !== false) {
    await sendKitSms(out.kit, paidMessage(await brandFor(out.kit), out.kit)).catch(() => {});
  }
  return out;
}

/** Take back the last renewal recorded by an admin (a mistake), restoring the previous date. */
export async function undoLastStarlinkRenewal(id, organizationId) {
  const kit = await getStarlinkKit(id, organizationId);
  if (!kit) throw httpError(404, 'Kit not found.');
  const last = kit.renewals[kit.renewals.length - 1];
  if (!last) throw httpError(400, 'There is no renewal to undo.');
  if (last.method === 'online') {
    throw httpError(400, 'Online payments cannot be undone here; the customer paid for that period.');
  }
  const r = await StarlinkKit.updateOne(
    { _id: kit._id, nextDueDate: last.toDue },
    { $set: { nextDueDate: last.fromDue }, $pop: { renewals: 1 } }
  );
  if (!r.modifiedCount) throw httpError(409, 'The date changed meanwhile. Refresh and try again.');
  return getStarlinkKit(id, organizationId);
}

/* —— Online renewal (public renew page) —— */

function phoneVariants(raw) {
  const msisdn = normalizeGhanaMsisdn(raw);
  if (!msisdn) return [];
  return [...new Set([`0${msisdn.slice(3)}`, msisdn, msisdn.slice(3)])];
}

/**
 * The kit a customer means on the renew page, or null when it is not a kit (the PPPoE flow
 * then takes over). Renew ID or kit number match one kit; a phone must match exactly one
 * account across kits and PPPoE lines (`pppoeMatchesForPhone`).
 */
export async function findStarlinkKitForRenew({ renewCode, phone, pppoeMatchesForPhone }) {
  const code = normalizeRenewCode(renewCode);
  if (code) {
    const kit =
      (await StarlinkKit.findOne({ renewCode: code, cancelled: { $ne: true } })) ||
      (await StarlinkKit.findOne({ kitNumber: normalizeKitNumber(renewCode), cancelled: { $ne: true } }));
    return kit || null;
  }
  const variants = phoneVariants(phone);
  if (!variants.length) return null;
  const kits = await StarlinkKit.find({ phone: { $in: variants }, cancelled: { $ne: true } });
  if (!kits.length) return null;
  const others = pppoeMatchesForPhone ? await pppoeMatchesForPhone() : 0;
  if (kits.length + others > 1) {
    throw httpError(409, 'Several accounts match that phone. Use the renew ID from your SMS instead.');
  }
  return kits[0];
}

export function quoteStarlinkKit(kit, now = new Date()) {
  const s = kitStatus(kit, now);
  const periods = 1;
  return {
    type: 'starlink',
    renewCode: kit.renewCode || null,
    kitNumber: kit.kitNumber,
    customerName: kit.customerName || null,
    customerPhone: kit.phone || null,
    planName: kit.planName || 'Starlink subscription',
    packageName: kit.planName || 'Starlink subscription',
    amountCents: kit.priceCents * periods,
    currency: kit.currency || 'GHS',
    needsPrice: !(kit.priceCents > 0),
    nextDueDate: kit.nextDueDate,
    status: s.status,
    graceEndsAt: s.graceEndsAt,
    graceDaysLeft: s.graceDaysLeft,
    daysToDue: s.daysToDue,
    nextDueAfterPay: addBillingMonths(kit.nextDueDate, periods * (kit.periodMonths || 1), kit.billingDay),
  };
}

async function assertNoRecentKitPayment(kit, payAgain) {
  if (payAgain) return;
  const now = Date.now();
  const [paid, pending] = await Promise.all([
    Transaction.findOne({
      starlinkKitId: kit._id,
      kind: 'starlink_renewal',
      status: 'paid',
      updatedAt: { $gte: new Date(now - PORTAL_PAID_WINDOW_MS) },
    }).lean(),
    Transaction.findOne({
      starlinkKitId: kit._id,
      kind: 'starlink_renewal',
      status: 'pending',
      createdAt: { $gte: new Date(now - PENDING_WINDOW_MS) },
    }).lean(),
  ]);
  if (paid) {
    throw httpError(
      409,
      `This kit was renewed a few minutes ago. The next renewal date is now ${formatKitDate(kit.nextDueDate)}. You do not need to pay again.`,
      { publicCode: 'renewal_recently_paid' }
    );
  }
  if (pending) {
    throw httpError(
      409,
      'A payment for this kit started a few minutes ago and may still go through. Approve the MoMo prompt on your phone, or wait a few minutes before paying again.',
      { publicCode: 'renewal_payment_pending' }
    );
  }
}

export async function createStarlinkRenewalCheckout(kit, { customerMsisdn, customerName, payAgain = false }) {
  if (kit.cancelled) throw httpError(404, 'No account found for that renew ID');
  if (!(kit.priceCents > 0)) {
    throw httpError(400, 'This kit has no renewal price yet. Ask your provider to set it.');
  }
  await assertNoRecentKitPayment(kit, payAgain);
  const phone = normalizeGhanaMsisdn(customerMsisdn) || normalizeGhanaMsisdn(kit.phone) || '';
  if (!phone) throw httpError(400, 'Enter the MoMo number that will pay.');
  const name = cleanText(customerName) || kit.customerName || '';
  const tx = await Transaction.create({
    organizationId: kit.organizationId,
    starlinkKitId: kit._id,
    amountCents: kit.priceCents,
    currency: kit.currency || 'GHS',
    status: 'pending',
    kind: 'starlink_renewal',
    clientReference: newClientReference(),
    provider: 'hubtel',
    customerPhone: phone,
    customerName: name || undefined,
    meta: {
      kitNumber: kit.kitNumber,
      renewCode: kit.renewCode || undefined,
      dueWhenStarted: kit.nextDueDate,
      fulfillment: 'pending',
    },
  });
  return startHubtelCheckoutForTx(tx, {
    description: `Starlink renewal — ${kit.kitNumber}`,
    packageName: kit.planName || 'Starlink subscription',
    customerMsisdn: phone,
    customerName: name,
  });
}

function mergeMeta(tx, patch) {
  tx.meta = { ...(tx.meta && typeof tx.meta === 'object' ? tx.meta : {}), ...patch };
}

/**
 * Paid online: move the kit's renewal date one period forward. The callback, the status poll
 * and the retry cron can all get here for the same payment; the claim lets exactly one apply it.
 */
export async function fulfillStarlinkRenewalTransaction(txDoc) {
  const tx = await Transaction.findOneAndUpdate(
    {
      _id: txDoc._id,
      status: 'paid',
      'meta.renewedUntil': { $exists: false },
      'meta.renewClaimedAt': { $exists: false },
    },
    { $set: { 'meta.renewClaimedAt': new Date().toISOString() } },
    { new: true }
  );
  if (!tx) return { ok: true, already: true };

  let out = null;
  let repair = false;
  for (let i = 0; i < 5 && !out; i++) {
    const kit = await StarlinkKit.findById(tx.starlinkKitId);
    if (!kit) {
      await Transaction.updateOne({ _id: tx._id }, { $set: { 'meta.fulfillment': 'failed', 'meta.reason': 'kit_missing' } });
      return { ok: false, reason: 'kit_missing' };
    }
    const applied = kit.renewals.find((r) => String(r.transactionId) === String(tx._id));
    if (applied) {
      /* Already renewed by this payment (an earlier attempt's marks were lost): only repair the marks. */
      out = { kit, fromDue: applied.fromDue, toDue: applied.toDue };
      repair = true;
      break;
    }
    /* Paid is paid: a cancelled kit still gets its period; the admin sees it in the history. */
    out = await advanceKit(kit, 1, {
      method: 'online',
      amountCents: tx.amountCents,
      by: tx.customerPhone || '',
      transactionId: tx._id,
    });
  }
  if (!out) throw new Error('starlink renewal: kit kept changing');

  /* Path-level writes: another confirmation of the same payment may be saving its own copy. */
  const marks = {
    'meta.fulfillment': 'done',
    'meta.renewedFrom': new Date(out.fromDue).toISOString(),
    'meta.renewedUntil': out.toDue,
  };
  await Transaction.updateOne({ _id: tx._id }, { $set: marks });
  mergeMeta(tx, { fulfillment: 'done', renewedFrom: marks['meta.renewedFrom'], renewedUntil: out.toDue });
  /* A repair never re-sends: the customer was already told when it was applied. */
  if (repair) return { ok: true, kind: 'starlink_renewal', nextDueDate: out.toDue, repaired: true };
  await notifyStarlinkRenewalPaid(tx, out.kit);
  await Transaction.updateOne(
    { _id: tx._id },
    {
      $set: {
        ...marks,
        ...(tx.meta.smsNotification ? { 'meta.smsNotification': tx.meta.smsNotification } : {}),
        ...(tx.meta.adminEmailNotification ? { 'meta.adminEmailNotification': tx.meta.adminEmailNotification } : {}),
      },
    }
  );
  return { ok: true, kind: 'starlink_renewal', nextDueDate: out.toDue };
}

/** Customer SMS + admin email after an online kit payment (each only once). */
export async function notifyStarlinkRenewalPaid(tx, kitDoc) {
  const kit = kitDoc || (await StarlinkKit.findById(tx.starlinkKitId));
  if (!kit) return;
  if (tx.meta?.smsNotification?.status !== 'sent') {
    if (!tx.customerPhone) {
      mergeMeta(tx, { smsNotification: { status: 'skipped', reason: 'no_phone' } });
    } else {
      try {
        const branding = await resolveSmsBranding(null, String(kit.organizationId));
        const r = await sendArkeselSms({
          to: tx.customerPhone,
          message: paidMessage(branding.brandName, kit),
          senderId: branding.senderId || undefined,
        });
        mergeMeta(tx, {
          smsNotification: r.skipped
            ? { status: 'skipped', reason: r.reason || 'provider_not_configured' }
            : { status: r.ok ? 'sent' : 'failed', at: new Date().toISOString(), error: r.ok ? null : r.error || 'unknown' },
        });
      } catch (e) {
        mergeMeta(tx, { smsNotification: { status: 'failed', at: new Date().toISOString(), error: e?.message || 'sms_threw' } });
      }
    }
  }
  try {
    await notifyTransactionPaidAdminEmail(tx, {
      kind: 'renewal',
      packageName: `Starlink ${kit.kitNumber}${kit.planName ? ` (${kit.planName})` : ''}`,
      paidUntil: kit.nextDueDate,
      customerName: tx.customerName || kit.customerName,
    });
  } catch (e) {
    mergeMeta(tx, { adminEmailNotification: { status: 'failed', at: new Date().toISOString(), error: e?.message || 'email_threw' } });
  }
}

/* —— Reminders —— */

async function brandFor(kit) {
  return (await resolveSmsBranding(null, String(kit.organizationId))).brandName;
}

async function sendKitSms(kit, message) {
  const to = normalizeGhanaMsisdn(kit.phone);
  if (!to) return { ok: false, reason: 'no_phone' };
  const branding = await resolveSmsBranding(null, String(kit.organizationId));
  return sendArkeselSms({ to, message, senderId: branding.senderId || undefined });
}

function firstName(kit) {
  return String(kit.customerName || '').trim().split(/\s+/)[0] || 'customer';
}

function paidMessage(brand, kit) {
  return (
    `${brand}: Thank you ${firstName(kit)}. Starlink kit ${kit.kitNumber} is renewed. ` +
    `Next renewal date: ${formatKitDate(kit.nextDueDate)}.`
  );
}

/**
 * Reminder steps, in days from the renewal date: 7, 3 and 1 day before, on the day,
 * 1 and 2 weeks into grace, and the last day of grace.
 */
export function reminderSteps(graceDays = DEFAULT_GRACE_DAYS) {
  const g = Math.max(0, Number(graceDays) || 0);
  const offsets = [-7, -3, -1, 0, 7, 14, g].filter((o) => o <= g);
  return [...new Set(offsets)].sort((a, b) => a - b);
}

/** The step due today, or null. Only the latest step counts: a missed one is never sent late. */
export function reminderStepFor(kit, now = new Date()) {
  const sinceDue = -daysFromToday(kit.nextDueDate, now);
  const g = Number(kit.graceDays) || 0;
  if (sinceDue > g) return null;
  const steps = reminderSteps(g).filter((o) => o <= sinceDue);
  if (!steps.length) return null;
  const o = steps[steps.length - 1];
  return o < 0 ? `before-${-o}` : o === 0 ? 'due' : o === g ? 'grace-last' : `grace-${o}`;
}

export function reminderMessage(brand, kit, now = new Date()) {
  const s = kitStatus(kit, now);
  const pay = kit.renewCode ? ` Renew ID ${kit.renewCode}: ${publicRenewUrl(kit.renewCode)}` : '';
  const amount = kit.priceCents > 0 ? ` Amount ${money(kit.priceCents, kit.currency)}.` : '';
  const due = formatKitDate(kit.nextDueDate);
  const by = formatKitDate(s.graceEndsAt);
  if (s.daysToDue > 0) {
    return (
      `${brand}: Hi ${firstName(kit)}, your Starlink subscription (kit ${kit.kitNumber}) renews on ${due}` +
      ` (${s.daysToDue} day${s.daysToDue === 1 ? '' : 's'}).${amount}${pay}`
    );
  }
  if (s.daysToDue === 0) {
    return `${brand}: Hi ${firstName(kit)}, your Starlink subscription (kit ${kit.kitNumber}) is due today.${amount} Please renew by ${by}.${pay}`;
  }
  return (
    `${brand}: Hi ${firstName(kit)}, Starlink kit ${kit.kitNumber} was due on ${due} and is not renewed yet. ` +
    `Please renew by ${by} (${s.graceDaysLeft} day${s.graceDaysLeft === 1 ? '' : 's'} left).${amount}${pay}`
  );
}

/**
 * Daily: SMS each customer whose kit reached a reminder step today, then send each
 * organisation's admins one list of kits due within 3 days, in grace, or whose grace just ended.
 */
export async function runStarlinkReminderJob({ now = new Date(), organizationId } = {}) {
  const summary = { checked: 0, sent: 0, failed: 0, skippedNoPhone: 0, adminDigests: 0 };
  const horizon = new Date(startOfDay(now).getTime() + 8 * DAY_MS);
  const kits = await StarlinkKit.find({
    ...orgFilter(organizationId),
    cancelled: { $ne: true },
    nextDueDate: { $lte: horizon, $gte: new Date(now.getTime() - 120 * DAY_MS) },
  });

  for (const kit of kits) {
    if (!kit.smsReminders) continue;
    const step = reminderStepFor(kit, now);
    if (!step) continue;
    summary.checked += 1;
    const due = startOfDay(kit.nextDueDate);
    if (kit.remindersSent.some((r) => r.step === step && +startOfDay(r.due) === +due)) continue;
    if (!normalizeGhanaMsisdn(kit.phone)) {
      summary.skippedNoPhone += 1;
      continue;
    }
    /* Claim the step first so two servers never both send it. */
    const claim = await StarlinkKit.updateOne(
      { _id: kit._id, nextDueDate: kit.nextDueDate, remindersSent: { $not: { $elemMatch: { due, step } } } },
      { $push: { remindersSent: { $each: [{ due, step, at: now }], $slice: -30 } } }
    );
    if (!claim.modifiedCount) continue;
    try {
      const r = await sendKitSms(kit, reminderMessage(await brandFor(kit), kit, now));
      if (r.ok || r.mock) summary.sent += 1;
      else summary.failed += 1;
    } catch (e) {
      summary.failed += 1;
      console.error('[starlink.reminder] sms failed', kit.kitNumber, e?.message || e);
    }
  }

  const byOrg = new Map();
  for (const kit of kits) {
    const s = kitStatus(kit, now);
    const graceJustEnded = s.status === 'overdue' && daysFromToday(s.graceEndsAt, now) === -1;
    if (!((s.status === 'due_soon' && s.daysToDue <= 3) || s.status === 'grace' || graceJustEnded)) continue;
    const key = String(kit.organizationId);
    if (!byOrg.has(key)) byOrg.set(key, []);
    byOrg.get(key).push({ kit, s, graceJustEnded });
  }
  for (const [orgId, items] of byOrg) {
    try {
      await sendAdminDigest(orgId, items);
      summary.adminDigests += 1;
    } catch (e) {
      console.error('[starlink.reminder] admin digest failed', orgId, e?.message || e);
    }
  }
  return summary;
}

function digestLine({ kit, s, graceJustEnded }) {
  const who = `${kit.customerName} — ${kit.kitNumber}`;
  if (graceJustEnded) return `${who}: grace ENDED, not renewed (was due ${formatKitDate(kit.nextDueDate)})`;
  if (s.status === 'grace') {
    return `${who}: not renewed, due ${formatKitDate(kit.nextDueDate)}, ${s.graceDaysLeft} grace day${s.graceDaysLeft === 1 ? '' : 's'} left`;
  }
  return `${who}: due ${formatKitDate(kit.nextDueDate)} (${s.daysToDue === 0 ? 'today' : `in ${s.daysToDue} day${s.daysToDue === 1 ? '' : 's'}`})`;
}

async function sendAdminDigest(orgId, items) {
  const { emails, phones } = await alertRecipients(orgId);
  const branding = await resolveSmsBranding(null, orgId);
  const brand = branding.brandName;
  const grace = items.filter((i) => i.s.status === 'grace').length;
  const ended = items.filter((i) => i.graceJustEnded).length;
  const soon = items.length - grace - ended;
  const lines = items.map(digestLine);
  const appUrl = config.publicAppUrl ? `${String(config.publicAppUrl).replace(/\/$/, '')}/users/starlink` : '';
  const subject = `${brand}: Starlink renewals — ${grace} in grace, ${soon} due soon${ended ? `, ${ended} grace ended` : ''}`;
  const text = `${lines.join('\n')}${appUrl ? `\n\nOpen Starlink kits: ${appUrl}` : ''}`;
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const html =
    `<p>Starlink kits that need renewing:</p><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` +
    (appUrl ? `<p><a href="${esc(appUrl)}">Open Starlink kits</a></p>` : '');
  const sms =
    `${brand} Starlink: ${grace} kit${grace === 1 ? '' : 's'} in grace, ${soon} due soon` +
    `${ended ? `, ${ended} grace ended` : ''}. ` +
    items.slice(0, 3).map((i) => i.kit.kitNumber).join(', ') +
    (items.length > 3 ? '…' : '') +
    '. Open Starlink kits for details.';
  await Promise.allSettled([
    ...emails.map((to) => sendSmtpMail({ to, subject, text, html })),
    ...phones.map((to) => sendArkeselSms({ to, message: sms, senderId: branding.senderId || undefined })),
  ]);
}
