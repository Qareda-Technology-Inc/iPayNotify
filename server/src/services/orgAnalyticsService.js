import mongoose from 'mongoose';
import { HotspotVoucher, PppoeAccount, Router, Transaction } from '../models/index.js';
import { ticketSalesReport } from './ticketSalesReportService.js';

const DAY_MS = 86400000;
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const str = (v) => (v == null ? '' : String(v));
/** Unpaid payments younger than this may still be approved on the phone, so they are not counted as missed. */
const STILL_PAYING_MS = 30 * 60 * 1000;

/** PPPoE, remote access and other paid income that is not a hotspot ticket, per day and router. */
async function renewalIncome(organizationId, from, to, tz) {
  const rows = await Transaction.aggregate([
    {
      $match: {
        organizationId: oid(organizationId),
        status: 'paid',
        kind: { $nin: ['voucher', 'hotspot_user', 'org_subscription'] },
        createdAt: { $gte: from, $lte: to },
      },
    },
    {
      $group: {
        _id: {
          day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: tz } },
          account: '$pppoeAccountId',
        },
        qty: { $sum: 1 },
        cents: { $sum: '$amountCents' },
      },
    },
  ]);
  const accounts = await PppoeAccount.find({ _id: { $in: rows.map((r) => r._id.account).filter(Boolean) } })
    .select('routerId')
    .lean();
  const routerOf = new Map(accounts.map((a) => [str(a._id), str(a.routerId)]));
  return rows.map((r) => ({
    day: r._id.day,
    routerId: routerOf.get(str(r._id.account)) || '',
    qty: r.qty,
    cents: Number(r.cents || 0),
  }));
}

/** Where a sale came from: online tickets, every other ticket, renewals. */
async function salesFor(organizationId, { from, to, tz, routerId }) {
  const [tickets, renewalsAll] = await Promise.all([
    ticketSalesReport(organizationId, { from, to, tz, routerId }),
    renewalIncome(organizationId, from, to, tz),
  ]);
  const renewals = renewalsAll.filter((r) => !routerId || r.routerId === routerId);
  const sum = (list, k) => list.reduce((n, r) => n + r[k], 0);
  const onlineCents = tickets.totals.channels.online.cents;
  const renewalCents = sum(renewals, 'cents');
  return {
    tickets,
    renewals,
    totals: {
      cents: tickets.totals.cents + renewalCents,
      onlineCents,
      ticketCents: tickets.totals.cents - onlineCents,
      renewalCents,
      ticketQty: tickets.totals.qty,
      renewalQty: sum(renewals, 'qty'),
    },
  };
}

/** Tickets logged in with for the first time, per hour of the day. Named users are customers, not tickets. */
async function activationHours(organizationId, { from, to, tz, routerId }) {
  const rows = await HotspotVoucher.aggregate([
    {
      $match: {
        organizationId: oid(organizationId),
        source: { $ne: 'user' },
        usedAt: { $gte: from, $lte: to },
        ...(routerId ? { routerId: oid(routerId) } : {}),
      },
    },
    { $group: { _id: { $hour: { date: '$usedAt', timezone: tz } }, qty: { $sum: 1 } } },
  ]);
  const hours = Array.from({ length: 24 }, () => 0);
  for (const r of rows) hours[r._id] = r.qty;
  return hours;
}

/** How many mobile money payments customers started, and how many were completed. */
async function onlinePayments(organizationId, { from, to, routerId }) {
  const site = {};
  if (routerId) {
    const accounts = await PppoeAccount.find({ organizationId: oid(organizationId), routerId: oid(routerId) }).distinct('_id');
    site.$or = [{ 'meta.routerId': String(routerId) }, { pppoeAccountId: { $in: accounts } }];
  }
  const rows = await Transaction.aggregate([
    {
      $match: {
        organizationId: oid(organizationId),
        provider: { $in: ['hubtel', 'paystack'] },
        kind: { $in: ['voucher', 'renewal'] },
        createdAt: { $gte: from, $lte: to },
        $and: [{ $or: [{ status: { $ne: 'pending' } }, { createdAt: { $lte: new Date(Date.now() - STILL_PAYING_MS) } }] }],
        ...site,
      },
    },
    { $group: { _id: { $in: ['$status', ['paid', 'refunded']] }, qty: { $sum: 1 } } },
  ]);
  const paid = rows.find((r) => r._id === true)?.qty || 0;
  return { started: rows.reduce((n, r) => n + r.qty, 0), paid };
}

function dayKeys(from, to, tz) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const last = fmt.format(to);
  const out = [];
  let d = new Date(`${fmt.format(from)}T00:00:00Z`);
  for (; d.toISOString().slice(0, 10) <= last; d = new Date(d.getTime() + DAY_MS)) out.push(d.toISOString().slice(0, 10));
  return out;
}

/**
 * One organisation's sales and usage for a period, with the same stretch of time just before it to
 * compare with. Ticket figures are the ones in the Ticket report.
 */
export async function getOrgAnalytics(organizationId, { from, to, tz = 'Africa/Accra', routerId = '' }) {
  const now = new Date();
  const end = to > now ? now : to;
  const scope = { from, to: end, tz, routerId };
  /* Whole days back, so "today until 2 pm" is compared with yesterday until 2 pm. */
  const shift = Math.max(1, Math.ceil((end - from) / DAY_MS)) * DAY_MS;
  const before = { from: new Date(from.getTime() - shift), to: new Date(end.getTime() - shift), tz, routerId };

  const [cur, prev, hours, hoursBefore, payments, paymentsBefore, routers] = await Promise.all([
    salesFor(organizationId, scope),
    salesFor(organizationId, before),
    activationHours(organizationId, scope),
    activationHours(organizationId, before),
    onlinePayments(organizationId, scope),
    onlinePayments(organizationId, before),
    Router.find({ organizationId: oid(organizationId) }).select('name comment').sort({ name: 1 }).lean(),
  ]);

  const days = new Map(
    dayKeys(from, end, tz).map((day) => [day, { day, onlineCents: 0, ticketCents: 0, renewalCents: 0 }])
  );
  for (const r of cur.tickets.byDay) {
    const d = days.get(r.key);
    if (!d) continue;
    d.onlineCents += r.channels.online.cents;
    d.ticketCents += r.cents - r.channels.online.cents;
  }
  for (const r of cur.renewals) {
    const d = days.get(r.day);
    if (d) d.renewalCents += r.cents;
  }

  const labels = new Map(routers.map((r) => [str(r._id), String(r.comment || '').trim() || r.name]));
  const bySite = new Map();
  const addSite = (key, qty, cents) => {
    const s = bySite.get(key) || { key, label: labels.get(key) || (key ? 'Deleted router' : 'No router'), qty: 0, cents: 0 };
    s.qty += qty;
    s.cents += cents;
    bySite.set(key, s);
  };
  for (const r of cur.tickets.byRouter) addSite(r.key, r.qty, r.cents);
  for (const r of cur.renewals) addSite(r.routerId, r.qty, r.cents);

  const sum = (list) => list.reduce((a, b) => a + b, 0);
  return {
    from,
    to: end,
    previous: { from: before.from, to: before.to },
    totals: { ...cur.totals, activations: sum(hours), payments },
    previousTotals: { ...prev.totals, activations: sum(hoursBefore), payments: paymentsBefore },
    days: [...days.values()],
    activationHours: hours,
    plans: cur.tickets.byPlan.map(({ key, label, qty, cents }) => ({ key, label, qty, cents })),
    sites: [...bySite.values()].filter((s) => s.qty || s.cents).sort((a, b) => b.cents - a.cents || b.qty - a.qty),
    routers: routers.map((r) => ({ _id: str(r._id), label: labels.get(str(r._id)) })),
  };
}
