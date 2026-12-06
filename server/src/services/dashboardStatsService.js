import mongoose from 'mongoose';
import {
  StarlinkKit,
  Organization,
  Router,
  PlanPackage,
  HotspotVoucher,
  Transaction,
  User,
  PppoeAccount,
  RemoteAccessSubscription,
  Admin,
  WithdrawalRequest,
} from '../models/index.js';
import { activatedTicketSales } from './ticketSalesReportService.js';

function orgMatch(organizationId) {
  if (
    organizationId == null ||
    !String(organizationId).trim() ||
    !mongoose.isValidObjectId(String(organizationId).trim())
  ) {
    return {};
  }
  return { organizationId: new mongoose.Types.ObjectId(String(organizationId).trim()) };
}

/**
 * Sales since a date: payments received online (MoMo) plus tickets activated, which count as sold
 * the first time a customer logs in with the code.
 */
async function salesSince(since, organizationId) {
  const scoped = Object.keys(orgMatch(organizationId)).length > 0;
  const [paid, tickets] = await Promise.all([
    /* admin_dashboard = recorded by staff (named hotspot users, cash PPPoE renewals); the rest came in by MoMo. */
    Transaction.aggregate([
      { $match: { status: 'paid', createdAt: { $gte: since }, ...orgMatch(organizationId) } },
      {
        $group: {
          _id: { $cond: [{ $eq: ['$provider', 'admin_dashboard'] }, 'office', 'online'] },
          total: { $sum: '$amountCents' },
        },
      },
    ]),
    activatedTicketSales(scoped ? String(organizationId).trim() : null, since),
  ]);
  const sum = (k) => paid.find((r) => r._id === k)?.total ?? 0;
  const online = sum('online');
  const office = sum('office');
  return {
    totalCents: online + office + tickets.cents,
    onlineCents: online,
    officeCents: office,
    ticketCents: tickets.cents,
    ticketQty: tickets.qty,
  };
}

async function getPlatformOverview() {
  const [orgCount, statusRows, walletAgg, pendingWithdrawals, pendingInvites] = await Promise.all([
    Organization.countDocuments({}),
    Organization.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    Organization.aggregate([
      { $group: { _id: null, total: { $sum: { $ifNull: ['$walletBalanceCents', 0] } } } },
    ]),
    WithdrawalRequest.countDocuments({ status: 'pending' }),
    Admin.countDocuments({
      status: 'invited',
      role: { $in: ['org_admin', 'org_staff', 'ticket_manager'] },
    }),
  ]);

  const organizationsByStatus = {
    active: 0,
    trial: 0,
    past_due: 0,
    suspended: 0,
  };
  for (const row of statusRows) {
    const key = String(row._id || '');
    if (key in organizationsByStatus) organizationsByStatus[key] = Number(row.n) || 0;
  }

  return {
    organizations: orgCount,
    organizationsByStatus,
    totalWalletBalanceCents: Number(walletAgg[0]?.total) || 0,
    pendingWithdrawals,
    pendingInvites,
  };
}

export async function getDashboardSummary(organizationId) {
  const om = orgMatch(organizationId);
  const scoped =
    organizationId != null &&
    String(organizationId).trim() &&
    mongoose.isValidObjectId(String(organizationId).trim());

  let organization = null;
  if (scoped) {
    organization = await Organization.findById(String(organizationId).trim())
      .select('name slug status walletBalanceCents')
      .lean();
  }
  const now = new Date();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const weekStart = new Date(now);
  weekStart.setUTCDate(weekStart.getUTCDate() - 7);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

  const [
    routers,
    packages,
    vouchers,
    customers,
    pppoeAccounts,
    remoteAccessSubscriptions,
    paymentsPending,
    salesToday,
    salesWeek,
    salesMonth,
    platform,
    starlinkNotRenewed,
  ] = await Promise.all([
    Router.countDocuments(om),
    PlanPackage.countDocuments(om),
    /* Named hotspot users are customers, not tickets. */
    HotspotVoucher.countDocuments({ ...om, source: { $ne: 'user' } }),
    User.countDocuments(om),
    PppoeAccount.countDocuments(om),
    RemoteAccessSubscription.countDocuments(om),
    Transaction.countDocuments({ status: 'pending', ...om }),
    salesSince(dayStart, organizationId),
    salesSince(weekStart, organizationId),
    salesSince(monthStart, organizationId),
    scoped ? Promise.resolve(null) : getPlatformOverview(),
    /* Kits whose renewal date has come and that are not renewed yet (in grace or overdue). */
    StarlinkKit.countDocuments({ ...om, cancelled: { $ne: true }, nextDueDate: { $lte: dayStart } }),
  ]);

  return {
    organization: organization
      ? {
          ...organization,
          walletBalanceCents: Number(organization.walletBalanceCents) || 0,
        }
      : null,
    platformScope: !scoped,
    platform,
    counts: {
      routers,
      packages,
      vouchers,
      customers,
      pppoeAccounts,
      remoteAccessSubscriptions,
      paymentsPending,
      starlinkNotRenewed,
    },
    revenueCents: {
      today: salesToday.totalCents,
      week: salesWeek.totalCents,
      month: salesMonth.totalCents,
    },
    sales: { today: salesToday, week: salesWeek, month: salesMonth },
    walletBalanceCents: Number(organization?.walletBalanceCents) || 0,
    currency: 'GHS',
  };
}
