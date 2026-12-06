import mongoose from 'mongoose';
import { Organization, OrgLedgerEntry, WithdrawalRequest, Transaction } from '../models/index.js';
import { resolvePlatformFeeBps } from './platformSettingsService.js';

/** Withdrawals that hold money back from the available balance until they finish. */
export const RESERVED_WITHDRAWAL_STATUSES = ['pending', 'approved', 'processing'];

export { resolvePlatformFeeBps } from './platformSettingsService.js';

export function computeFeeSplit(amountCents, feeBps) {
  const gross = Math.max(0, Math.round(Number(amountCents) || 0));
  const bps = Math.max(0, Math.min(10_000, Math.round(Number(feeBps) || 0)));
  const platformFeeCents = Math.min(gross, Math.round((gross * bps) / 10_000));
  const orgNetCents = Math.max(0, gross - platformFeeCents);
  return { feeBps: bps, platformFeeCents, orgNetCents };
}

export async function getOrgAvailableBalanceCents(organizationId) {
  const oid = String(organizationId || '').trim();
  if (!oid || !mongoose.isValidObjectId(oid)) return 0;
  const org = await Organization.findById(oid).select('walletBalanceCents').lean();
  return Number(org?.walletBalanceCents) || 0;
}

/**
 * Append a ledger row and update Organization.walletBalanceCents atomically.
 */
export async function appendLedgerEntry({
  organizationId,
  type,
  amountCents,
  transactionId,
  withdrawalId,
  note,
}) {
  const oid = String(organizationId || '').trim();
  if (!oid || !mongoose.isValidObjectId(oid)) {
    const e = new Error('Invalid organisation for wallet ledger');
    e.status = 400;
    throw e;
  }
  const delta = Math.round(Number(amountCents) || 0);
  if (!delta) {
    const e = new Error('Ledger amount cannot be zero');
    e.status = 400;
    throw e;
  }

  const org = await Organization.findByIdAndUpdate(
    oid,
    { $inc: { walletBalanceCents: delta } },
    { new: true }
  ).select('walletBalanceCents');
  if (!org) {
    const e = new Error('Organisation not found');
    e.status = 404;
    throw e;
  }

  try {
    const entry = await OrgLedgerEntry.create({
      organizationId: oid,
      type,
      amountCents: delta,
      balanceAfterCents: org.walletBalanceCents,
      ...(transactionId ? { transactionId } : {}),
      ...(withdrawalId ? { withdrawalId } : {}),
      note: note || '',
    });
    return entry;
  } catch (err) {
    await Organization.findByIdAndUpdate(oid, { $inc: { walletBalanceCents: -delta } });
    if (err?.code === 11000) return null;
    throw err;
  }
}

/** A claim older than this belongs to a settlement that crashed; another caller may take over. */
const WALLET_CLAIM_STALE_MS = 10 * 60 * 1000;

/**
 * Idempotent: credit org wallet with net of platform fee when a Hubtel sale is paid.
 * Fee is recorded on the Transaction; balance only increases by orgNetCents.
 * Concurrent callers (callback, status poll, cron) race on an atomic claim of the tx,
 * so exactly one credits — without relying on the ledger's unique index existing.
 */
export async function settlePaidTransactionToWallet(txDoc) {
  if (!txDoc || txDoc.status !== 'paid') {
    return { ok: false, reason: 'not_paid' };
  }
  const orgId = txDoc.organizationId ? String(txDoc.organizationId) : '';
  if (!orgId || !mongoose.isValidObjectId(orgId)) {
    return { ok: false, reason: 'no_organization' };
  }
  if (txDoc.meta?.walletSettled) {
    return { ok: true, duplicate: true };
  }

  const claimedAt = new Date();
  const claim = await Transaction.updateOne(
    {
      _id: txDoc._id,
      status: 'paid',
      'meta.walletSettled': { $ne: true },
      $or: [
        { walletClaimedAt: null },
        { walletClaimedAt: { $lt: new Date(claimedAt.getTime() - WALLET_CLAIM_STALE_MS) } },
      ],
    },
    { $set: { walletClaimedAt: claimedAt } }
  );
  if (!claim.modifiedCount) {
    return { ok: true, duplicate: true };
  }

  try {
    return await creditClaimedTransaction(txDoc, orgId);
  } catch (e) {
    /* Release the claim so the next confirmation or the backfill script can retry. */
    await Transaction.updateOne(
      { _id: txDoc._id, walletClaimedAt: claimedAt },
      { $set: { walletClaimedAt: null } }
    );
    throw e;
  }
}

/**
 * Write only these fields of the payment. Several confirmations of one payment run at once, and
 * saving the whole `meta` from an older copy would wipe what another one just wrote
 * (e.g. the renewal's "done" marks, which the retry job would then apply a second time).
 */
async function writeTxFields(txDoc, fields, metaFields) {
  const $set = { ...fields };
  for (const [k, v] of Object.entries(metaFields)) $set[`meta.${k}`] = v;
  await Transaction.updateOne({ _id: txDoc._id }, { $set });
  Object.assign(txDoc, fields);
  txDoc.meta = { ...(txDoc.meta && typeof txDoc.meta === 'object' ? txDoc.meta : {}), ...metaFields };
  if (typeof txDoc.unmarkModified === 'function') {
    for (const k of ['meta', ...Object.keys(fields)]) txDoc.unmarkModified(k);
  }
}

async function creditClaimedTransaction(txDoc, orgId) {
  const existing = await OrgLedgerEntry.findOne({
    organizationId: orgId,
    transactionId: txDoc._id,
    type: 'sale_credit',
  }).lean();
  if (existing) {
    await writeTxFields(
      txDoc,
      txDoc.orgNetCents == null ? { orgNetCents: existing.amountCents } : {},
      { walletSettled: true }
    );
    return { ok: true, duplicate: true };
  }

  const org = await Organization.findById(orgId).select('billing').lean();
  const feeBps = await resolvePlatformFeeBps(org?.billing);
  const { platformFeeCents, orgNetCents } = computeFeeSplit(txDoc.amountCents, feeBps);

  if (orgNetCents > 0) {
    await appendLedgerEntry({
      organizationId: orgId,
      type: 'sale_credit',
      amountCents: orgNetCents,
      transactionId: txDoc._id,
      note: `Net sale after ${feeBps / 100}% platform fee`,
    });
  }

  await writeTxFields(
    txDoc,
    { feeBps, platformFeeCents, orgNetCents },
    { walletSettled: true, feeBps, platformFeeCents, orgNetCents }
  );

  return { ok: true, feeBps, platformFeeCents, orgNetCents };
}

export async function getWalletSummary(organizationId) {
  const oid = String(organizationId || '').trim();
  const balanceCents = await getOrgAvailableBalanceCents(oid);
  const org = await Organization.findById(oid).select('billing name').lean();
  const feeBps = await resolvePlatformFeeBps(org?.billing);

  const [pendingWithdrawals, paidSalesAgg, ledger] = await Promise.all([
    WithdrawalRequest.aggregate([
      {
        $match: {
          organizationId: new mongoose.Types.ObjectId(oid),
          status: { $in: RESERVED_WITHDRAWAL_STATUSES },
        },
      },
      { $group: { _id: null, cents: { $sum: '$amountCents' }, count: { $sum: 1 } } },
    ]),
    Transaction.aggregate([
      {
        $match: {
          organizationId: new mongoose.Types.ObjectId(oid),
          status: 'paid',
        },
      },
      {
        $group: {
          _id: null,
          grossCents: { $sum: '$amountCents' },
          feeCents: { $sum: { $ifNull: ['$platformFeeCents', 0] } },
          netCents: { $sum: { $ifNull: ['$orgNetCents', 0] } },
          count: { $sum: 1 },
        },
      },
    ]),
    OrgLedgerEntry.find({ organizationId: oid }).sort({ createdAt: -1 }).limit(40).lean(),
  ]);

  const pending = pendingWithdrawals[0] || { cents: 0, count: 0 };
  const sales = paidSalesAgg[0] || { grossCents: 0, feeCents: 0, netCents: 0, count: 0 };

  return {
    organizationId: oid,
    organizationName: org?.name || '',
    balanceCents,
    feeBps,
    feePercent: feeBps / 100,
    payoutMomoNumber: String(org?.billing?.payoutMomoNumber || '').trim(),
    payoutNote: String(org?.billing?.payoutNote || '').trim(),
    pendingWithdrawals: {
      count: pending.count || 0,
      amountCents: pending.cents || 0,
    },
    sales: {
      paidCount: sales.count || 0,
      grossCents: sales.grossCents || 0,
      feeCents: sales.feeCents || 0,
      netCents: sales.netCents || 0,
    },
    ledger: ledger.map((e) => ({
      id: String(e._id),
      type: e.type,
      amountCents: e.amountCents,
      balanceAfterCents: e.balanceAfterCents,
      note: e.note || '',
      transactionId: e.transactionId ? String(e.transactionId) : null,
      withdrawalId: e.withdrawalId ? String(e.withdrawalId) : null,
      createdAt: e.createdAt,
    })),
  };
}

export async function requestWithdrawal({
  organizationId,
  amountCents,
  destinationNote,
  requestedByAdminId,
}) {
  const oid = String(organizationId || '').trim();
  const amount = Math.round(Number(amountCents) || 0);
  if (amount < 100) {
    const e = new Error('Minimum withdrawal is GHS 1.00');
    e.status = 400;
    throw e;
  }
  const balance = await getOrgAvailableBalanceCents(oid);
  const pendingAgg = await WithdrawalRequest.aggregate([
    {
      $match: {
        organizationId: new mongoose.Types.ObjectId(oid),
        status: { $in: RESERVED_WITHDRAWAL_STATUSES },
      },
    },
    { $group: { _id: null, cents: { $sum: '$amountCents' } } },
  ]);
  const pendingCents = pendingAgg[0]?.cents || 0;
  const available = balance - pendingCents;
  if (amount > available) {
    const e = new Error(
      `Insufficient available balance. Available: GHS ${(available / 100).toFixed(2)} (pending withdrawals reserved).`
    );
    e.status = 400;
    throw e;
  }

  const doc = await WithdrawalRequest.create({
    organizationId: oid,
    amountCents: amount,
    status: 'pending',
    destinationNote: String(destinationNote || '').trim(),
    requestedByAdminId: requestedByAdminId || undefined,
  });
  /* Two requests at the same moment can both pass the check above; recount with this one in. */
  const after = await WithdrawalRequest.aggregate([
    {
      $match: {
        organizationId: new mongoose.Types.ObjectId(oid),
        status: { $in: RESERVED_WITHDRAWAL_STATUSES },
      },
    },
    { $group: { _id: null, cents: { $sum: '$amountCents' } } },
  ]);
  if ((after[0]?.cents || 0) > balance) {
    await WithdrawalRequest.updateOne({ _id: doc._id }, { $set: { status: 'cancelled', processNote: 'Over balance' } });
    const e = new Error('Another withdrawal was just requested. Refresh and check your available balance.');
    e.status = 409;
    throw e;
  }
  return doc;
}

export async function markWithdrawalPaid(withdrawalId, { processedByAdminId, processNote } = {}) {
  const doc = await WithdrawalRequest.findById(withdrawalId);
  if (!doc) {
    const e = new Error('Withdrawal not found');
    e.status = 404;
    throw e;
  }
  if (doc.status === 'paid') {
    return { ok: true, duplicate: true, withdrawal: doc };
  }
  if (!['pending', 'approved'].includes(doc.status)) {
    const e = new Error(`Cannot pay withdrawal in status ${doc.status}`);
    e.status = 400;
    throw e;
  }

  const balance = await getOrgAvailableBalanceCents(doc.organizationId);
  if (doc.amountCents > balance) {
    const e = new Error('Organisation balance is lower than this withdrawal');
    e.status = 400;
    throw e;
  }

  /* Claim it first so a double click (or an automatic payout) cannot debit the wallet twice. */
  const claimed = await WithdrawalRequest.findOneAndUpdate(
    { _id: doc._id, status: { $in: ['pending', 'approved'] } },
    {
      $set: {
        status: 'paid',
        payoutMethod: 'manual',
        processedByAdminId: processedByAdminId || undefined,
        processedAt: new Date(),
        processNote: String(processNote || '').trim(),
      },
    },
    { new: true }
  );
  if (!claimed) {
    const e = new Error('This withdrawal changed meanwhile. Refresh and try again.');
    e.status = 409;
    throw e;
  }
  await appendLedgerEntry({
    organizationId: claimed.organizationId,
    type: 'withdrawal',
    amountCents: -claimed.amountCents,
    withdrawalId: claimed._id,
    note: processNote || 'Payout',
  });
  return { ok: true, withdrawal: claimed };
}

export async function rejectWithdrawal(withdrawalId, { processedByAdminId, processNote } = {}) {
  const doc = await WithdrawalRequest.findById(withdrawalId);
  if (!doc) {
    const e = new Error('Withdrawal not found');
    e.status = 404;
    throw e;
  }
  if (doc.status === 'paid') {
    const e = new Error('Already paid');
    e.status = 400;
    throw e;
  }
  if (doc.status === 'rejected' || doc.status === 'cancelled') {
    return { ok: true, duplicate: true, withdrawal: doc };
  }
  if (doc.status === 'processing') {
    const e = new Error('This payout is already on its way to the MoMo wallet');
    e.status = 400;
    throw e;
  }
  doc.status = 'rejected';
  doc.processedByAdminId = processedByAdminId || undefined;
  doc.processedAt = new Date();
  doc.processNote = String(processNote || '').trim();
  await doc.save();
  return { ok: true, withdrawal: doc };
}
