import mongoose from 'mongoose';
import { PppoeAccount } from '../models/index.js';
import { syncPppoeAccountToRouter } from './pppoeService.js';

const DAY_MS = 86400000;
export const MAX_FREE_DAYS = 92;
export const MAX_RECENT_EXPIRED_DAYS = 365;

/** "December 2026 free month" → "december-2026-free-month": the same gift is never given twice. */
export function grantKeyFromLabel(label) {
  return String(label || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function badRequest(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

function readOptions({ organizationId, days, label, includeExpiredWithinDays }) {
  if (!organizationId || !mongoose.isValidObjectId(String(organizationId))) {
    throw badRequest('Pick an organisation first.');
  }
  const d = Math.floor(Number(days));
  if (!Number.isFinite(d) || d < 1 || d > MAX_FREE_DAYS) {
    throw badRequest(`Days must be between 1 and ${MAX_FREE_DAYS}.`);
  }
  const cleanLabel = String(label || '').trim().slice(0, 80);
  const key = grantKeyFromLabel(cleanLabel);
  if (!key) throw badRequest('Give the promo a name, e.g. "December 2026 free month".');
  let expiredWithin = Math.floor(Number(includeExpiredWithinDays) || 0);
  if (!Number.isFinite(expiredWithin) || expiredWithin < 0) expiredWithin = 0;
  if (expiredWithin > MAX_RECENT_EXPIRED_DAYS) {
    throw badRequest(`Recently ended can go back at most ${MAX_RECENT_EXPIRED_DAYS} days.`);
  }
  return { organizationId: String(organizationId), days: d, label: cleanLabel, key, expiredWithin };
}

/**
 * Who would get the free days, and who is left out (and why).
 * Active lines get the days added to their own paid-until date, so everyone gets the same
 * number of free days whatever day they normally pay. Lines that ended within
 * `expiredWithin` days (optional) are switched back on for `days` from now.
 * Suspended lines and lines that already got this promo are left out.
 */
async function classify(opts, now) {
  const { organizationId, key, expiredWithin } = opts;
  const rows = await PppoeAccount.find({ organizationId })
    .select('_id paidUntil disabled freeGrants')
    .lean();
  const out = { active: [], recentlyEnded: [], alreadyGiven: 0, suspended: 0, endedLongAgo: 0 };
  const cutoff = new Date(now.getTime() - expiredWithin * DAY_MS);
  for (const r of rows) {
    if ((r.freeGrants || []).some((g) => g.key === key)) out.alreadyGiven++;
    else if (r.disabled) out.suspended++;
    else if (r.paidUntil && r.paidUntil >= now) out.active.push(r);
    else if (expiredWithin > 0 && r.paidUntil && r.paidUntil >= cutoff) out.recentlyEnded.push(r);
    else out.endedLongAgo++;
  }
  return out;
}

function summary(c) {
  return {
    active: c.active.length,
    recentlyEnded: c.recentlyEnded.length,
    alreadyGiven: c.alreadyGiven,
    suspended: c.suspended,
    endedLongAgo: c.endedLongAgo,
  };
}

/**
 * Give every PPPoE customer in the organisation `days` free days.
 * With `dryRun`, only counts. Otherwise updates paid-until dates and returns the ids to push to routers
 * (see `pushFreeDaysToRouters`): billing follows paid-until, so customers are covered even before the routers update.
 */
export async function grantFreePppoeDays(input, { dryRun = false, now = new Date() } = {}) {
  const opts = readOptions(input);
  const c = await classify(opts, now);
  const preview = { ...summary(c), days: opts.days, label: opts.label, key: opts.key };
  if (dryRun) return preview;

  const grantedIds = [];
  const reenabledIds = [];
  let changedMeanwhile = 0;
  const give = async (row, base, list) => {
    const newUntil = new Date(base.getTime() + opts.days * DAY_MS);
    const r = await PppoeAccount.updateOne(
      /* Only if nothing changed since we read it (a payment landing now) and the promo is not on it yet. */
      { _id: row._id, paidUntil: row.paidUntil, disabled: { $ne: true }, 'freeGrants.key': { $ne: opts.key } },
      {
        $set: { paidUntil: newUntil },
        $push: {
          freeGrants: {
            key: opts.key,
            label: opts.label,
            days: opts.days,
            previousPaidUntil: row.paidUntil,
            grantedAt: now,
            by: input.actorEmail || '',
          },
        },
      }
    );
    if (r.modifiedCount === 1) list.push(String(row._id));
    else changedMeanwhile++;
  };
  for (const row of c.active) await give(row, row.paidUntil, grantedIds);
  for (const row of c.recentlyEnded) await give(row, now, reenabledIds);

  return {
    ...preview,
    granted: grantedIds.length,
    reenabled: reenabledIds.length,
    changedMeanwhile,
    grantedIds,
    reenabledIds,
  };
}

/**
 * Write the new dates to the routers. Customers who were already online keep their session
 * (only the date comment changes); customers switched back on get the active profile, which
 * reconnects them. One failure never stops the rest.
 */
export async function pushFreeDaysToRouters({ grantedIds = [], reenabledIds = [] }) {
  const result = { synced: 0, failed: 0, errors: [] };
  const run = async (ids, keepSession) => {
    for (const id of ids) {
      const acc = await PppoeAccount.findById(id);
      if (!acc) continue;
      try {
        await syncPppoeAccountToRouter(acc, { keepSessionOnDateChange: keepSession });
        result.synced++;
      } catch (e) {
        result.failed++;
        if (result.errors.length < 20) {
          result.errors.push({ secretName: acc.secretName, message: String(e?.message || e) });
        }
      }
    }
  };
  await run(grantedIds, true);
  await run(reenabledIds, false);
  return result;
}

/** Promos given so far in this organisation, newest first: [{ key, label, days, customers, lastGivenAt }]. */
export async function listFreeDayPromos(organizationId) {
  if (!organizationId || !mongoose.isValidObjectId(String(organizationId))) return [];
  const rows = await PppoeAccount.aggregate([
    { $match: { organizationId: new mongoose.Types.ObjectId(String(organizationId)), 'freeGrants.0': { $exists: true } } },
    { $unwind: '$freeGrants' },
    {
      $group: {
        _id: '$freeGrants.key',
        label: { $last: '$freeGrants.label' },
        days: { $max: '$freeGrants.days' },
        customers: { $sum: 1 },
        lastGivenAt: { $max: '$freeGrants.grantedAt' },
      },
    },
    { $sort: { lastGivenAt: -1 } },
    { $limit: 50 },
  ]);
  return rows.map((r) => ({ key: r._id, label: r.label || r._id, days: r.days, customers: r.customers, lastGivenAt: r.lastGivenAt }));
}
