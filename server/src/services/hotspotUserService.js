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
  parseRosDurationSeconds,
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

/** Names are matched without case on the login page's search, so keep them unique that way too. */
async function nameTaken(routerId, name, exceptId) {
  return HotspotVoucher.findOne({
    routerId,
    code: { $regex: `^${String(name).replace(/[.]/g, '\\.')}$`, $options: 'i' },
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  })
    .select('source')
    .lean();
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

  const taken = await nameTaken(router._id, name);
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
    /* Created only when the router is reachable and takes the user, so no sale is recorded for a user the router lacks. */
    requireRouter: true,
  });
  const voucher = created[0];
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

/**
 * Edit a named user's login details and contact. The plan is changed with Renew, not here.
 * The router user is changed in place, so time and data already used are kept.
 * Body fields left out are not changed. `password: ''` removes the password.
 */
export async function updateHotspotUser(
  id,
  { organizationId, username, password, generatePassword = false, hotspotServer, customerName, customerPhone } = {}
) {
  const voucher = await HotspotVoucher.findOne({ _id: id, organizationId, source: 'user' });
  if (!voucher) throw badRequest('Hotspot user not found.', 404);
  const oldName = voucher.code;
  const router = {};

  if (username != null && String(username).trim() !== oldName) {
    const name = String(username).trim();
    if (!isHotspotUserName(name)) {
      throw badRequest(
        'User name must be 3–32 letters or numbers (dot, dash and underscore allowed), with no spaces.'
      );
    }
    const taken = await nameTaken(voucher.routerId, name, voucher._id);
    if (taken) {
      throw badRequest(
        taken.source === 'user'
          ? `There is already a user called ${name} on this site.`
          : `${name} is already a ticket code on this site. Choose another name.`,
        409
      );
    }
    voucher.code = name;
    router.name = name;
  }
  if (generatePassword || password != null) {
    const pass = cleanPassword(password, generatePassword);
    if (pass !== (voucher.password || '')) {
      voucher.password = pass;
      router.password = pass;
    }
  }
  if (hotspotServer != null && String(hotspotServer).trim() !== (voucher.hotspotServer || '')) {
    voucher.hotspotServer = String(hotspotServer).trim();
    router.server = voucher.hotspotServer;
  }
  if (customerName != null) voucher.customerName = String(customerName).trim().slice(0, 80);
  if (customerPhone != null) {
    const raw = String(customerPhone).trim();
    if (raw && !normalizeGhanaMsisdn(raw)) throw badRequest('Phone number is not valid.');
    voucher.customerPhone = raw;
  }
  let routerError;
  let found;
  if (Object.keys(router).length) {
    try {
      const r = await resolveRouter(voucher.routerId);
      found = await withRouterMikrotik(r, (api) => hs.updateHotspotUser(api, oldName, router));
    } catch (e) {
      /* An old name left on the router could still log in, and Sync only knows the new name. */
      if (router.name) {
        throw badRequest(
          `Could not reach the router to rename ${oldName}, so nothing was changed. Try again when it is online.`,
          502
        );
      }
      routerError = String(e?.message || e).slice(0, 300);
    }
    if (found === false) routerError = 'The user is not on the router yet. Use “Sync” to add it.';
  }
  await voucher.save();
  return { user: voucher, routerError };
}

function rowName(r) {
  return String(r?.name || r?.user || '').trim();
}

function rowServer(r) {
  const s = String(r?.server || '').trim();
  return s && s.toLowerCase() !== 'all' ? s : '';
}

/** Hotspot users on the router that QareFi does not know yet, so they can be brought in as named users. */
export async function listRouterUsersToImport({ routerId, organizationId }) {
  const router = await resolveRouter(routerId, { organizationId });
  const rows = await withRouterMikrotik(router, (api) => hs.printHotspotUsers(api));
  const known = new Set(
    (await HotspotVoucher.find({ routerId: router._id }).select('code').lean()).map((v) => String(v.code).toLowerCase())
  );
  const plans = await PlanPackage.find({ organizationId, kind: 'hotspot' }).select('name activeProfile').lean();
  const planByProfile = new Map(plans.map((p) => [hotspotProfileNameForPackage(p).toLowerCase(), String(p._id)]));

  const users = [];
  const seen = new Set();
  for (const r of rows) {
    const name = rowName(r);
    const key = name.toLowerCase();
    if (!name || known.has(key) || seen.has(key)) continue;
    seen.add(key);
    const profile = String(r.profile || '').trim();
    users.push({
      name,
      password: String(r.password ?? ''),
      profile,
      server: rowServer(r),
      comment: String(r.comment || '').trim().slice(0, 120),
      disabled: r.disabled === 'true' || r.disabled === true,
      uptimeSeconds: parseRosDurationSeconds(r.uptime),
      bytesIn: Number(r['bytes-in']) || 0,
      bytesOut: Number(r['bytes-out']) || 0,
      suggestedPackageId: planByProfile.get(profile.toLowerCase()) || '',
      importable: isHotspotUserName(name),
      reason: isHotspotUserName(name) ? '' : 'Name must be 3–32 letters or numbers, with no spaces',
    });
  }
  users.sort((a, b) => a.name.localeCompare(b.name));
  return { routerId: String(router._id), totalOnRouter: rows.length, users };
}

export const MAX_IMPORT = 200;

/**
 * Bring router users in as named users. The router is read again so the password and server come from
 * the router itself. No sale is recorded: they paid before. The only router change is resetting each
 * user's used time and data, because QareFi counts the plan from those counters and years of past use
 * would end the plan at once. From here they work like any named user: the plan starts at their next login.
 */
export async function importRouterUsers({ routerId, organizationId, users }) {
  const want = (Array.isArray(users) ? users : [])
    .map((u) => ({ name: String(u?.name || '').trim(), packageId: String(u?.packageId || '') }))
    .filter((u) => u.name);
  if (!want.length) throw badRequest('Choose at least one user to import.');
  if (want.length > MAX_IMPORT) throw badRequest(`Import up to ${MAX_IMPORT} users at a time.`);

  const router = await resolveRouter(routerId, { organizationId });
  const plans = new Map();
  const skipped = [];
  const ready = [];
  const seen = new Set();
  for (const u of want) {
    if (seen.has(u.name.toLowerCase())) continue;
    seen.add(u.name.toLowerCase());
    if (!isHotspotUserName(u.name)) {
      skipped.push({ name: u.name, reason: 'Name has characters a user name cannot have' });
      continue;
    }
    if (await nameTaken(router._id, u.name)) {
      skipped.push({ name: u.name, reason: 'Already in QareFi' });
      continue;
    }
    let pkg = plans.get(u.packageId);
    if (!pkg) {
      try {
        pkg = await loadHotspotPlan(u.packageId, organizationId);
      } catch {
        skipped.push({ name: u.name, reason: 'Choose a hotspot plan' });
        continue;
      }
      plans.set(u.packageId, pkg);
    }
    ready.push({ ...u, pkg });
  }

  const reset = [];
  if (ready.length) {
    await withRouterMikrotik(router, async (api) => {
      const byName = new Map((await hs.printHotspotUsers(api)).map((r) => [rowName(r), r]));
      for (const u of ready) {
        const row = byName.get(u.name);
        if (!row) {
          skipped.push({ name: u.name, reason: 'No longer on the router' });
          continue;
        }
        try {
          await hs.resetHotspotUserCounters(api, u.name);
          reset.push({ ...u, row });
        } catch (e) {
          skipped.push({ name: u.name, reason: `Router refused: ${String(e?.message || e).slice(0, 160)}` });
        }
      }
    });
  }

  const imported = [];
  for (const u of reset) {
    const [voucher] = await generateVouchers({
      count: 1,
      codes: [u.name],
      packageId: u.pkg._id,
      routerId: router._id,
      hotspotServer: rowServer(u.row),
      organizationId,
      source: 'user',
      password: String(u.row.password ?? ''),
      pushToRouter: false,
    });
    voucher.importedAt = new Date();
    await voucher.save();
    imported.push({ id: String(voucher._id), name: voucher.code, plan: u.pkg.name });
  }
  return { imported, skipped };
}
