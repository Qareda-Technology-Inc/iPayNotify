import crypto from 'crypto';
import mongoose from 'mongoose';
import { HotspotVoucher, PlanPackage, Transaction } from '../models/index.js';
import { withRouterMikrotik } from '../mikrotik/routeros.js';
import * as hs from '../mikrotik/hotspotCommands.js';
import { resolveRouter } from './routerResolver.js';
import {
  elapsedSecondsFromPackage,
  generateVouchers,
  hotspotProfileNameForPackage,
  isHotspotUserName,
  pausedSecondsFromPackage,
  pushSavedVouchersToRouter,
} from './hotspotService.js';
import { sitePriceMap } from './portalContextService.js';
import { notifyTransactionPaidSms } from './paymentSmsService.js';
import { normalizeGhanaMsisdn } from '../utils/phoneGhana.js';

/**
 * Named hotspot users: an admin types a user name (e.g. "richmond") instead of generating tickets.
 * Stored as a HotspotVoucher with source `user` and codeType `user_pass`, so the router push, usage
 * sync and expiry all work as for tickets. Unlike a ticket the name is kept: Renew gives it a fresh
 * period on the same or another plan. Each create and renew is recorded as a sale at the amount received.
 */

function badRequest(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  return e;
}

const PASSWORD_RE = /^[A-Za-z0-9._@#-]{1,32}$/;

export function randomUserPassword() {
  return String(crypto.randomInt(100000, 1000000));
}

function cleanPassword(password, generatePassword) {
  if (generatePassword) return randomUserPassword();
  const p = String(password ?? '').trim();
  if (!p) return '';
  if (!PASSWORD_RE.test(p)) {
    throw badRequest('Password can use letters, numbers and . _ @ # - (up to 32).');
  }
  return p;
}

function cleanAmount(amountCents) {
  if (amountCents == null || amountCents === '') return null;
  const n = Math.round(Number(amountCents));
  if (!Number.isFinite(n) || n < 0) throw badRequest('Amount received must be 0 or more.');
  return n;
}

async function loadHotspotPlan(packageId, organizationId) {
  if (!packageId || !mongoose.isValidObjectId(String(packageId))) throw badRequest('Choose a plan.');
  const pkg = await PlanPackage.findOne({ _id: packageId, organizationId, kind: 'hotspot' });
  if (!pkg) throw badRequest('Plan not found, or it is not a hotspot plan.');
  return pkg;
}

/** The site's price for the plan, else the plan price. */
async function planPriceAtSite(pkg, routerId) {
  const prices = await sitePriceMap(routerId);
  const site = prices.get(String(pkg._id));
  return Number.isFinite(Number(site)) ? Number(site) : Number(pkg.priceCents) || 0;
}

async function recordSale(voucher, pkg, { action, amountCents, adminEmail, password }) {
  const tx = await Transaction.create({
    organizationId: voucher.organizationId,
    packageId: pkg._id,
    amountCents,
    currency: pkg.currency || 'GHS',
    status: 'paid',
    kind: 'hotspot_user',
    provider: 'admin_dashboard',
    providerReference: `hotspot_user_${action}`,
    customerName: voucher.customerName || undefined,
    customerPhone: normalizeGhanaMsisdn(voucher.customerPhone) || undefined,
    meta: {
      action,
      voucherId: String(voucher._id),
      code: voucher.code,
      routerId: String(voucher.routerId),
      adminEmail: String(adminEmail || '').trim(),
    },
  });
  if (tx.customerPhone) {
    try {
      await notifyTransactionPaidSms(tx, {
        kind: 'hotspot_user',
        action,
        code: voucher.code,
        password,
        packageName: pkg.name,
        routerId: String(voucher.routerId),
      });
      await tx.save();
    } catch (e) {
      console.error('[hotspot-user] sms failed', e?.message || e);
    }
  }
  return tx;
}

export async function createHotspotUser({
  organizationId,
  routerId,
  packageId,
  username,
  password,
  generatePassword = false,
  hotspotServer,
  customerName,
  customerPhone,
  amountCents,
  adminEmail,
}) {
  const name = String(username || '').trim();
  if (!isHotspotUserName(name)) {
    throw badRequest(
      'User name must be 3–32 letters or numbers (dot, dash and underscore allowed), with no spaces.'
    );
  }
  const pass = cleanPassword(password, generatePassword);
  const amount = cleanAmount(amountCents);
  const pkg = await loadHotspotPlan(packageId, organizationId);
  const router = await resolveRouter(routerId, { organizationId });

  /* Names are matched without case on the login page's search, so keep them unique that way too. */
  const taken = await HotspotVoucher.findOne({
    routerId: router._id,
    code: { $regex: `^${name.replace(/[.]/g, '\\.')}$`, $options: 'i' },
  })
    .select('source')
    .lean();
  if (taken) {
    throw badRequest(
      taken.source === 'user'
        ? `There is already a user called ${name} on this site. Renew it instead.`
        : `${name} is already a ticket code on this site. Choose another name.`,
      409
    );
  }

  const created = await generateVouchers({
    count: 1,
    codes: [name],
    packageId: pkg._id,
    routerId: router._id,
    hotspotServer,
    organizationId,
    source: 'user',
    password: pass,
    customerName,
    customerPhone,
  });
  const voucher = created[0];
  /* Saved even when the router is offline; "Sync" on the row pushes it later. */
  const routerError = created.routerPush?.failed?.[0]?.error || created.routerPush?.error || undefined;
  const price = amount ?? (await planPriceAtSite(pkg, router._id));
  const tx = await recordSale(voucher, pkg, { action: 'create', amountCents: price, adminEmail, password: pass });
  return { user: voucher, routerError, sale: { id: String(tx._id), amountCents: price } };
}

export async function renewHotspotUser(id, { organizationId, packageId, amountCents, adminEmail } = {}) {
  const voucher = await HotspotVoucher.findOne({ _id: id, organizationId, source: 'user' });
  if (!voucher) throw badRequest('Hotspot user not found.', 404);
  const amount = cleanAmount(amountCents);
  const pkg = await loadHotspotPlan(packageId || voucher.packageId, organizationId);

  const paused = pausedSecondsFromPackage(pkg);
  const elapsed = elapsedSecondsFromPackage(pkg);

  /* A fresh period: the clock starts again at the next login. */
  voucher.packageId = pkg._id;
  voucher.profileName = hotspotProfileNameForPackage(pkg);
  voucher.dataLimitBytes = pkg.dataLimitBytes;
  voucher.timeLimitSeconds = paused || elapsed;
  voucher.elapsedSeconds = elapsed;
  voucher.usersPerTicket = Math.max(1, Number(pkg.usersPerTicket) || 1);
  voucher.speedUpMbps = pkg.speedUpMbps;
  voucher.speedDownMbps = pkg.speedDownMbps;
  voucher.usedAt = null;
  voucher.validUntil = null;
  voucher.lockedMac = '';
  voucher.lastSeenAt = null;
  voucher.bytesIn = 0;
  voucher.bytesOut = 0;
  voucher.renewedAt = new Date();
  await voucher.save();

  /* Remove the old router user (and its session and cookies) so its used time and data start from zero. */
  let routerError;
  try {
    const router = await resolveRouter(voucher.routerId);
    await withRouterMikrotik(router, (api) => hs.disconnectHotspotUser(api, voucher.code));
    await pushSavedVouchersToRouter([voucher]);
  } catch (e) {
    routerError = String(e?.message || e).slice(0, 300);
  }

  const price = amount ?? (await planPriceAtSite(pkg, voucher.routerId));
  const tx = await recordSale(voucher, pkg, { action: 'renew', amountCents: price, adminEmail });
  return { user: voucher, routerError, sale: { id: String(tx._id), amountCents: price } };
}
