import { Transaction } from '../models/index.js';

/** Admin "Apply renewal" warns when the line was renewed this recently. */
export const ADMIN_REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Renew page refuses a new payment when one was paid this recently. */
export const PORTAL_PAID_WINDOW_MS = 30 * 60 * 1000;
/** A MoMo payment can still go through this long after the customer closes checkout. */
export const PENDING_WINDOW_MS = 10 * 60 * 1000;

function ago(date) {
  const mins = Math.max(1, Math.round((Date.now() - new Date(date).getTime()) / 60000));
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`;
  const hours = Math.round(mins / 60);
  return `${hours} hour${hours === 1 ? '' : 's'} ago`;
}

function formatDate(d) {
  if (!d) return '';
  return new Date(d).toLocaleString('en-GB', {
    timeZone: 'Africa/Accra',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function guardError(status, code, message, extra = {}) {
  const e = new Error(message);
  e.status = status;
  e.publicCode = code;
  Object.assign(e, extra);
  return e;
}

/** Latest paid renewal and latest still-pending MoMo renewal for one PPPoE line. */
async function recentRenewals(accountId, { paidWindowMs, pendingWindowMs }) {
  const now = Date.now();
  const [paid, pending] = await Promise.all([
    Transaction.findOne({
      pppoeAccountId: accountId,
      kind: 'renewal',
      status: 'paid',
      updatedAt: { $gte: new Date(now - paidWindowMs) },
    })
      .sort({ updatedAt: -1 })
      .lean(),
    Transaction.findOne({
      pppoeAccountId: accountId,
      kind: 'renewal',
      status: 'pending',
      createdAt: { $gte: new Date(now - pendingWindowMs) },
    })
      .sort({ createdAt: -1 })
      .lean(),
  ]);
  return { paid, pending };
}

function paidVia(tx) {
  if (tx.provider === 'admin_dashboard' || tx.meta?.adminRenewal) return 'by an admin';
  if (tx.providerReference === 'balance') return 'from the wallet';
  return 'by MoMo';
}

/**
 * Stops an admin adding a second period right after the customer (or another admin) renewed.
 * Throws 409 `recent_renewal` unless `allowRepeat`.
 */
export async function assertNoRecentRenewalForAdmin(account, { allowRepeat = false } = {}) {
  if (allowRepeat) return;
  const { paid, pending } = await recentRenewals(account._id, {
    paidWindowMs: ADMIN_REPEAT_WINDOW_MS,
    pendingWindowMs: PENDING_WINDOW_MS,
  });
  if (paid) {
    const amount = paid.amountCents > 0 ? ` (${paid.currency || 'GHS'} ${(paid.amountCents / 100).toFixed(2)})` : '';
    throw guardError(
      409,
      'recent_renewal',
      `This line was already renewed ${paidVia(paid)} ${ago(paid.updatedAt)}${amount}. ` +
        `It is paid until ${formatDate(account.paidUntil)}. Renewing again adds another period on top.`
    );
  }
  if (pending) {
    throw guardError(
      409,
      'recent_renewal',
      `The customer started a MoMo payment for this line ${ago(pending.createdAt)} and it may still go through. ` +
        'Renewing now could give them two periods.'
    );
  }
}

/**
 * Stops the renew page starting a second MoMo payment while one is going through or was just paid.
 * Throws 409 unless `payAgain`.
 */
export async function assertNoRecentRenewalForPortal(account, { payAgain = false } = {}) {
  if (payAgain) return;
  const { paid, pending } = await recentRenewals(account._id, {
    paidWindowMs: PORTAL_PAID_WINDOW_MS,
    pendingWindowMs: PENDING_WINDOW_MS,
  });
  if (paid) {
    throw guardError(
      409,
      'renewal_recently_paid',
      `This line was renewed ${ago(paid.updatedAt)} and is paid until ${formatDate(account.paidUntil)}. ` +
        'You do not need to pay again.'
    );
  }
  if (pending) {
    throw guardError(
      409,
      'renewal_payment_pending',
      `A payment for this line started ${ago(pending.createdAt)} and may still go through. ` +
        'Check your phone and approve the MoMo prompt, or wait a few minutes before paying again.'
    );
  }
}
