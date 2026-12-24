import crypto from 'crypto';
import mongoose from 'mongoose';
import { HotspotVoucher, PlanPackage, Router } from '../models/index.js';
import { withRouterMikrotik } from '../mikrotik/routeros.js';
import * as hs from '../mikrotik/hotspotCommands.js';
import {
  formatMikroTicketComment,
  normalizeMacAddress,
} from '../utils/mikroTicketComment.js';
import { resolveRouter } from './routerResolver.js';
import { rosFindLit } from '../mikrotik/rosSsh.js';
import { organizationIdForRouter } from '../db/defaultOrganizationId.js';
import { syncHotspotExpiryScheduler } from './hotspotExpirySchedulerService.js';
import { config } from '../config.js';
import { normalizePrintRows } from '../mikrotik/helpers.js';
import { archiveLinkedUsage } from './ticketLedgerService.js';
import { configuredHtmlDirectory } from './captivePortalPushService.js';

/** Tickets per generate request (preview + create). */
export const MAX_TICKETS_PER_BATCH = 500;

/** Per-router secret the on-login script sends home (created on first profile sync). */
export async function ensureRouterHookKey(router) {
  const id = router?._id;
  if (!id) return '';
  const current = await Router.findById(id).select('+hotspotHookKey').lean();
  if (current?.hotspotHookKey) return current.hotspotHookKey;
  const key = crypto.randomBytes(18).toString('hex');
  await Router.updateOne({ _id: id }, { $set: { hotspotHookKey: key } });
  return key;
}

/**
 * RouterOS on-login for QareFi package profiles. On the first login of a code it stamps
 * `-da:<date time>-mc:<mac>` on the user comment and reports the login to the API,
 * so the plan clock starts at the real first login.
 */
export function buildHotspotOnLoginScript({ url, key }) {
  return [
    '# QAREFI HOTSPOT LOGIN',
    ':local qfUser $user',
    ':local qfMac $"mac-address"',
    ':local qfId [/ip hotspot user find where name=$qfUser]',
    ':if ([:len $qfId] > 0) do={',
    ':local qfComment [/ip hotspot user get $qfId comment]',
    ':if (([:typeof [:find $qfComment "QareFi-"]] != "nil") and ([:typeof [:find $qfComment "-da:"]] = "nil")) do={',
    ':local qfDate [/system clock get date]',
    ':local qfTime [/system clock get time]',
    '/ip hotspot user set $qfId comment=($qfComment . "-da:" . $qfDate . " " . $qfTime . "-mc:" . $qfMac)',
    ':do {',
    `/tool fetch url="${url}" mode=https http-method=post http-header-field="Content-Type: application/json" http-data=("{\\"key\\":\\"${key}\\",\\"code\\":\\"" . $qfUser . "\\",\\"mac\\":\\"" . $qfMac . "\\"}") output=none`,
    '} on-error={ :log warning ("QareFi login sync failed " . $qfUser) }',
    '}',
    '}',
  ].join('\n');
}

async function hotspotOnLoginForRouter(router) {
  const base = String(config.publicApiUrl || '').trim();
  if (!/^https:\/\//i.test(base)) return '';
  const key = await ensureRouterHookKey(router);
  if (!key) return '';
  return buildHotspotOnLoginScript({ url: `${base}/api/public/hotspot/login-event`, key });
}

/**
 * Called by the router's on-login script. Starts the plan clock at the real first login
 * and locks the code to the device MAC.
 */
export async function recordHotspotLoginEvent({ key, code, mac }) {
  const k = String(key || '').trim();
  const c = String(code || '').trim();
  if (!k || !c) return { ok: false, status: 400 };
  const router = await Router.findOne({ hotspotHookKey: k });
  if (!router) return { ok: false, status: 403 };
  const voucher = await HotspotVoucher.findOne({ routerId: router._id, code: c });
  if (!voucher) return { ok: true, known: false };

  const now = new Date();
  if (!voucher.usedAt) voucher.usedAt = now;
  const elapsed = Number(voucher.elapsedSeconds);
  if (!voucher.validUntil && Number.isFinite(elapsed) && elapsed > 0) {
    voucher.validUntil = new Date(voucher.usedAt.getTime() + elapsed * 1000);
  }
  const m = normalizeMacAddress(mac);
  if (m && !voucher.lockedMac) voucher.lockedMac = m;
  voucher.lastSeenAt = now;
  await voucher.save();

  setImmediate(() => {
    withRouterMikrotik(router, async (api) => {
      const comment = formatMikroTicketComment({
        createdAt: voucher.createdAt,
        voucherId: voucher._id,
        usersPerTicket: voucher.usersPerTicket,
        activatedAt: voucher.usedAt,
        mac: voucher.lockedMac,
        validUntil: voucher.validUntil,
      });
      await hs.setHotspotUserCommentAnyDevice(api, voucher.code, comment);
      if (voucher.timeLimitSeconds) {
        await hs.setHotspotUserLimitUptime(api, voucher.code, voucher.timeLimitSeconds);
      }
    }).catch((e) => console.error('[hotspot] login-event router update failed', e?.message || e));
  });

  return { ok: true, known: true, validUntil: voucher.validUntil || null };
}

/** Length of new ticket codes. Older 6-digit codes, and codes with letters, still work everywhere. */
export const TICKET_CODE_LENGTH = 8;

/** A ticket code: 4–16 letters or numbers (what MikroTik accepts as a hotspot user name here). */
export function isTicketCode(code) {
  return /^[A-Za-z0-9]{4,16}$/.test(String(code || ''));
}

/** A named hotspot user: 3–32 letters, numbers, dot, dash or underscore, starting with a letter or number. */
export function isHotspotUserName(name) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/.test(String(name || ''));
}

/** Named users keep their password; tickets log in with the code alone. */
function routerPasswordFor(voucher) {
  return voucher.codeType === 'user_pass' ? String(voucher.password || '') : '';
}

function randomNumericCode(length = TICKET_CODE_LENGTH) {
  const n = Math.min(10, Math.max(4, Math.floor(Number(length) || TICKET_CODE_LENGTH)));
  /* No leading zero, so a code never looks shorter than it is: first digit 1–9. */
  return String(crypto.randomInt(1, 10)) + Array.from({ length: n - 1 }, () => crypto.randomInt(0, 10)).join('');
}

async function uniqueNumericCode(routerId, length = TICKET_CODE_LENGTH) {
  for (let i = 0; i < 40; i++) {
    const code = randomNumericCode(length);
    const exists = await HotspotVoucher.findOne({ routerId, code });
    if (!exists) return code;
  }
  throw new Error('Could not allocate unique voucher code');
}

function packageSummary(pkg) {
  return {
    id: String(pkg._id),
    name: pkg.name,
    priceCents: pkg.priceCents,
    currency: pkg.currency || 'GHS',
    ticketDurationType: pkg.ticketDurationType || 'elapsed',
    elapsedSeconds: pkg.elapsedSeconds,
    pausedSeconds: pkg.pausedSeconds ?? pkg.timeLimitSeconds,
    dataLimitBytes: pkg.dataLimitBytes,
    usersPerTicket: pkg.usersPerTicket ?? 1,
    speedUpMbps: pkg.speedUpMbps,
    speedDownMbps: pkg.speedDownMbps,
    activeProfile: hotspotProfileNameForPackage(pkg),
  };
}

/**
 * MikroTik hotspot user-profile name for a QareFi package (= package name).
 * Spaces → hyphens; no pkg- prefix. Digit-leading names are CLI-quoted.
 */
export function hotspotProfileNameForPackage(pkg) {
  const raw = String(pkg?.name || pkg?.activeProfile || 'hotspot').trim();
  const fromName = raw
    .replace(/^pkg-/i, '')
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._@-]/g, '')
    .slice(0, 48);
  return fromName || 'hotspot';
}

/**
 * Push / update the hotspot user profile that represents this package on the router.
 */
export async function pushHotspotPackageProfile(pkg, router) {
  const profileName = hotspotProfileNameForPackage(pkg);
  const onLogin = await hotspotOnLoginForRouter(router);
  return withRouterMikrotik(router, async (api) => {
    const result = await hs.upsertHotspotUserProfile(api, profileName, {
      speedDownMbps: pkg.speedDownMbps,
      speedUpMbps: pkg.speedUpMbps,
      sharedUsers: pkg.usersPerTicket,
      onLogin,
      macCookieSeconds: macCookieSecondsFor(pkg),
      keepaliveSeconds: TICKET_KEEPALIVE_SECONDS,
    });
    return { ...result, profileName };
  });
}

/**
 * Save package profile name and sync hotspot user profile to a router.
 */
export async function syncHotspotPackageToRouter(packageId, routerId, organizationId) {
  const pkgQ = { _id: packageId };
  if (
    organizationId != null &&
    String(organizationId).trim() &&
    mongoose.isValidObjectId(String(organizationId).trim())
  ) {
    pkgQ.organizationId = String(organizationId).trim();
  }
  const pkg = await PlanPackage.findOne(pkgQ);
  if (!pkg || pkg.kind !== 'hotspot') {
    const err = new Error('Only hotspot packages can sync as user profiles');
    err.status = 400;
    throw err;
  }
  const router = await resolveRouter(routerId, {
    organizationId:
      organizationId && mongoose.isValidObjectId(String(organizationId).trim())
        ? String(organizationId).trim()
        : undefined,
  });
  const profileName = hotspotProfileNameForPackage(pkg);
  if (pkg.activeProfile !== profileName) {
    pkg.activeProfile = profileName;
    await pkg.save();
  }
  const result = await pushHotspotPackageProfile(pkg, router);
  return {
    packageId: String(pkg._id),
    packageName: pkg.name,
    routerId: String(router._id),
    routerName: router.name || router.host,
    profileName: result.profileName,
    created: result.created,
    updated: result.updated,
    rateLimit: result.rateLimit || '',
    onLogin: Boolean(result.onLogin),
  };
}

export async function listHotspotServersForRouter(routerId, organizationId) {
  const router = await resolveRouter(routerId, {
    organizationId:
      organizationId && mongoose.isValidObjectId(String(organizationId).trim())
        ? String(organizationId).trim()
        : undefined,
  });
  const servers = await withRouterMikrotik(router, async (api) => {
    const rows = await hs.printHotspotServers(api);
    const profiles = normalizePrintRows(await api.write('/ip/hotspot/profile/print').catch(() => []));
    return rows
      .map((r) => {
        const profile = String(r.profile || '').trim();
        const p = profiles.find((x) => String(x.name || '').trim() === (profile || 'default'));
        return {
          name: String(r.name || '').trim(),
          interface: String(r.interface || '').trim(),
          profile,
          htmlDirectory: p ? configuredHtmlDirectory(p) : '',
          disabled: r.disabled === 'true' || r.disabled === true,
        };
      })
      .filter((s) => s.name);
  });
  return {
    routerId: String(router._id),
    routerName: router.name || router.host,
    servers,
  };
}

/**
 * Preview unique ticket codes without writing to DB / router.
 */
export async function previewVouchers({
  count,
  packageId,
  routerId,
  hotspotServer,
  organizationId,
}) {
  const pkgQ = { _id: packageId };
  if (
    organizationId != null &&
    String(organizationId).trim() &&
    mongoose.isValidObjectId(String(organizationId).trim())
  ) {
    pkgQ.organizationId = String(organizationId).trim();
  }
  const pkg = await PlanPackage.findOne(pkgQ);
  if (!pkg || pkg.kind !== 'hotspot') {
    const err = new Error('packageId must reference a hotspot package');
    err.status = 400;
    throw err;
  }
  const router = await resolveRouter(routerId, {
    organizationId:
      organizationId && mongoose.isValidObjectId(String(organizationId).trim())
        ? String(organizationId).trim()
        : undefined,
  });
  const n = Math.min(MAX_TICKETS_PER_BATCH, Math.max(1, Number(count) || 1));
  const existing = await HotspotVoucher.find({ routerId: router._id }).select('code').lean();
  const taken = new Set(existing.map((r) => String(r.code)));
  const codes = [];
  const used = new Set();
  let guard = 0;
  while (codes.length < n && guard < n * 50) {
    guard++;
    const code = randomNumericCode();
    if (used.has(code) || taken.has(code)) continue;
    used.add(code);
    codes.push(code);
  }
  if (codes.length < n) throw new Error('Could not allocate unique voucher codes for preview');
  return {
    codes,
    quantity: codes.length,
    hotspotServer: String(hotspotServer || '').trim(),
    package: packageSummary(pkg),
    router: {
      id: String(router._id),
      name: router.name || router.host,
    },
  };
}

export function pausedSecondsFromPackage(pkg) {
  const type = pkg.ticketDurationType || 'elapsed';
  if (type === 'elapsed') return undefined;
  const paused = Number(pkg.pausedSeconds);
  if (Number.isFinite(paused) && paused > 0) return paused;
  const legacy = Number(pkg.timeLimitSeconds);
  if (Number.isFinite(legacy) && legacy > 0) return legacy;
  return undefined;
}

const MAX_MAC_COOKIE_SECONDS = 90 * 86400;

/**
 * A device the router cannot reach for this long is logged out. With one device per ticket, the
 * customer can then log in again from any phone (or the same phone with a new Wi-Fi address).
 */
export const TICKET_KEEPALIVE_SECONDS = 120;

/**
 * How long a phone is let back in without its code: the plan's wall-clock length, or 30 days for
 * online-time plans (they can last a long time). Expired codes are removed with their cookies.
 */
export function macCookieSecondsFor(pkg) {
  const seconds = elapsedSecondsFromPackage(pkg) || 30 * 86400;
  return Math.min(MAX_MAC_COOKIE_SECONDS, Math.max(3600, seconds));
}

export function elapsedSecondsFromPackage(pkg) {
  const type = pkg.ticketDurationType || 'elapsed';
  if (type === 'paused') return undefined;
  const elapsed = Number(pkg.elapsedSeconds);
  if (Number.isFinite(elapsed) && elapsed > 0) return elapsed;
  return undefined;
}

export async function syncVoucherToRouter(voucher) {
  const router = await resolveRouter(voucher.routerId);
  const comment = formatMikroTicketComment({
    createdAt: voucher.createdAt || new Date(),
    voucherId: voucher._id,
    usersPerTicket: voucher.usersPerTicket,
    activatedAt: voucher.usedAt,
    mac: voucher.lockedMac,
    validUntil: voucher.validUntil,
  });

  await withRouterMikrotik(router, async (api) => {
    if (typeof api.execCli === 'function') {
      await api
        .execCli(`/ip hotspot user remove [find where name=${rosFindLit(voucher.code)}]`)
        .catch(() => {});
    } else {
      const existing = await hs.findHotspotUserByName(api, voucher.code);
      if (existing?.['.id']) await hs.removeHotspotUser(api, existing['.id']);
    }

    const row = await hs.addHotspotUser(api, {
      name: voucher.code,
      password: routerPasswordFor(voucher),
      profile: voucher.profileName || 'default',
      server: voucher.hotspotServer || undefined,
      comment,
      timeLimitSeconds: voucher.timeLimitSeconds,
      dataLimitBytes: voucher.dataLimitBytes,
      sharedUsers: voucher.usersPerTicket,
      speedDownMbps: voucher.speedDownMbps,
      speedUpMbps: voucher.speedUpMbps,
    });
    if (voucher.codeType !== 'user_pass') voucher.password = '';
    voucher.mikrotikInternalId = row?.['.id'] || row?.id || undefined;
    await voucher.save();
  });
  return voucher;
}

/**
 * One SSH session: ensure profile once, then add all voucher users (fast path).
 */
const API_PUSH_CONCURRENCY = 8;

/** Run `fn` over items with at most `limit` in flight. */
async function runPool(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function pushVoucherBatchToRouter(vouchers, router, pkg, { api: openApi } = {}) {
  const result = { pushed: 0, failed: [] };
  if (!vouchers.length) return result;
  const profileName = hotspotProfileNameForPackage(pkg);
  const onLogin = await hotspotOnLoginForRouter(router);

  const run = async (api) => {
    await hs.upsertHotspotUserProfile(api, profileName, {
      speedDownMbps: pkg.speedDownMbps,
      speedUpMbps: pkg.speedUpMbps,
      sharedUsers: pkg.usersPerTicket,
      comment: `QareFi-${pkg.name || profileName}`,
      onLogin,
      macCookieSeconds: macCookieSecondsFor(pkg),
      keepaliveSeconds: TICKET_KEEPALIVE_SECONDS,
    });

    const userFor = (voucher) => ({
      name: voucher.code,
      password: routerPasswordFor(voucher),
      profile: profileName,
      server: voucher.hotspotServer || undefined,
      comment: formatMikroTicketComment({
        createdAt: voucher.createdAt || new Date(),
        voucherId: voucher._id,
        usersPerTicket: voucher.usersPerTicket ?? pkg.usersPerTicket,
        validUntil: voucher.validUntil,
      }),
      timeLimitSeconds: voucher.timeLimitSeconds,
      dataLimitBytes: voucher.dataLimitBytes,
      sharedUsers: voucher.usersPerTicket,
      speedDownMbps: voucher.speedDownMbps,
      speedUpMbps: voucher.speedUpMbps,
      skipProfileUpsert: true,
      skipVerify: true,
    });

    /* Fast path: SSH sends many users per command; API transport runs adds concurrently. */
    let slow = vouchers;
    if (typeof api.execCli === 'function') {
      const { retry } = await hs.addHotspotUsersBulk(api, vouchers.map(userFor));
      result.pushed += vouchers.length - retry.size;
      slow = vouchers.filter((v) => retry.has(String(v.code)));
    } else {
      const failedFast = [];
      await runPool(vouchers, API_PUSH_CONCURRENCY, async (voucher) => {
        try {
          await hs.addHotspotUser(api, userFor(voucher));
          result.pushed += 1;
        } catch {
          failedFast.push(voucher);
        }
      });
      slow = failedFast;
    }

    /* Slow path, one at a time with the per-user fallbacks (e.g. retry without server). */
    for (const voucher of slow) {
      try {
        if (typeof api.execCli === 'function') {
          await api
            .execCli(`/ip hotspot user remove [find where name=${rosFindLit(voucher.code)}]`)
            .catch(() => {});
        }
        await hs.addHotspotUser(api, userFor(voucher));
        result.pushed += 1;
      } catch (e) {
        result.failed.push({ id: String(voucher._id), code: voucher.code, error: String(e?.message || e).slice(0, 300) });
      }
    }
  };
  if (openApi) await run(openApi);
  else await withRouterMikrotik(router, run);

  const ok = vouchers.filter(
    (v) => v.codeType !== 'user_pass' && !result.failed.some((f) => f.id === String(v._id))
  );
  for (const v of ok) {
    v.password = '';
    v.mikrotikInternalId = undefined;
  }
  if (ok.length) {
    await HotspotVoucher.bulkWrite(
      ok.map((v) => ({
        updateOne: {
          filter: { _id: v._id },
          update: { $set: { password: '' } },
        },
      }))
    );
  }
  return result;
}

/** Push vouchers already saved in the DB (one router, one plan) to MikroTik. */
export async function pushSavedVouchersToRouter(vouchers) {
  if (!vouchers.length) return;
  const router = await resolveRouter(vouchers[0].routerId);
  const pkg = await PlanPackage.findById(vouchers[0].packageId);
  if (!pkg) {
    const err = new Error('Hotspot package no longer exists');
    err.status = 400;
    throw err;
  }
  const res = await pushVoucherBatchToRouter(vouchers, router, pkg);
  if (res.failed.length) {
    throw new Error(`Router rejected ${res.failed[0].code}: ${res.failed[0].error}`);
  }
  try {
    await syncHotspotExpiryScheduler(router._id, await organizationIdForRouter(router));
  } catch (e) {
    console.error('[hotspot] expiry scheduler sync failed', e?.message || e);
  }
}

export async function removeVoucherFromRouter(voucher) {
  const router = await resolveRouter(voucher.routerId);
  await withRouterMikrotik(router, async (api) => {
    await hs.disconnectHotspotUser(api, voucher.code);
  });
  voucher.mikrotikInternalId = undefined;
  await voucher.save();
}

/**
 * Generate vouchers from a hotspot package; DB is source of truth, then push to router.
 * Codes are unique 8-digit numbers. Pass `codes` from preview to create the same set.
 */
export async function generateVouchers({
  count,
  packageId,
  routerId,
  hotspotServer,
  codes: previewCodes,
  pushToRouter = true,
  organizationId,
  source = 'batch',
  password = '',
  customerName = '',
  customerPhone = '',
  requireRouter = false,
}) {
  const isUser = source === 'user';
  const pkgQ = { _id: packageId };
  if (
    organizationId != null &&
    String(organizationId).trim() &&
    mongoose.isValidObjectId(String(organizationId).trim())
  ) {
    pkgQ.organizationId = String(organizationId).trim();
  }
  const pkg = await PlanPackage.findOne(pkgQ);
  if (!pkg || pkg.kind !== 'hotspot') {
    const err = new Error('packageId must reference a hotspot package');
    err.status = 400;
    throw err;
  }
  const router = await resolveRouter(routerId, {
    organizationId:
      organizationId && mongoose.isValidObjectId(String(organizationId).trim())
        ? String(organizationId).trim()
        : undefined,
  });

  const serverName = String(hotspotServer || '').trim();
  const fromPreview = Array.isArray(previewCodes)
    ? previewCodes
        .map((c) => String(c || '').trim())
        .filter(isUser ? isHotspotUserName : isTicketCode)
    : [];
  const n =
    fromPreview.length > 0
      ? Math.min(MAX_TICKETS_PER_BATCH, fromPreview.length)
      : Math.min(MAX_TICKETS_PER_BATCH, Math.max(1, Number(count) || 1));

  const paused = pausedSecondsFromPackage(pkg);
  const elapsed = elapsedSecondsFromPackage(pkg);
  /* Both clocks are also a MikroTik limit-uptime, so a session cannot run past the plan. */
  const onlineLimit = paused || elapsed;
  const profileName = hotspotProfileNameForPackage(pkg);
  const orgId = await organizationIdForRouter(router);

  /* Allocate all codes first (one DB read for collisions) */
  const existing = await HotspotVoucher.find({ routerId: router._id }).select('code').lean();
  const taken = new Set(existing.map((r) => String(r.code)));
  const codes = [];
  const usedInBatch = new Set();

  if (fromPreview.length > 0) {
    for (let i = 0; i < n; i++) {
      const code = fromPreview[i];
      if (usedInBatch.has(code) || taken.has(code)) {
        const err = new Error(
          taken.has(code)
            ? `Code ${code} was already created — preview again`
            : `Duplicate preview code ${code}`
        );
        err.status = taken.has(code) ? 409 : 400;
        throw err;
      }
      usedInBatch.add(code);
      codes.push(code);
    }
  } else {
    let guard = 0;
    while (codes.length < n && guard < n * 50) {
      guard++;
      const code = randomNumericCode();
      if (usedInBatch.has(code) || taken.has(code)) continue;
      usedInBatch.add(code);
      codes.push(code);
    }
    if (codes.length < n) throw new Error('Could not allocate unique voucher codes');
  }

  if (pkg.activeProfile !== profileName) {
    pkg.activeProfile = profileName;
    await pkg.save().catch(() => {});
  }

  const batchId = new mongoose.Types.ObjectId().toString();
  const docs = codes.map((code) => ({
    organizationId: orgId,
    packageId: pkg._id,
    routerId: router._id,
    batchId,
    code,
    password: isUser ? String(password || '') : '',
    codeType: isUser ? 'user_pass' : 'pin',
    ...(isUser
      ? { customerName: String(customerName || '').trim(), customerPhone: String(customerPhone || '').trim() }
      : {}),
    hotspotServer: serverName,
    profileName,
    dataLimitBytes: pkg.dataLimitBytes,
    timeLimitSeconds: onlineLimit,
    elapsedSeconds: elapsed,
    usersPerTicket: Math.max(1, Number(pkg.usersPerTicket) || 1),
    speedUpMbps: pkg.speedUpMbps,
    speedDownMbps: pkg.speedDownMbps,
    source: ['online', 'user'].includes(source) ? source : 'batch',
  }));

  if (pushToRouter && requireRouter) {
    return createOnReachableRouter({ docs, router, pkg, orgId });
  }

  const vouchers = await HotspotVoucher.insertMany(docs, { ordered: true });

  if (pushToRouter) {
    /* Codes are already saved; a router problem must not hide them from the caller. */
    let push;
    try {
      push = await pushVoucherBatchToRouter(vouchers, router, pkg);
    } catch (e) {
      const error = String(e?.message || e).slice(0, 300);
      push = { pushed: 0, failed: vouchers.map((v) => ({ id: String(v._id), code: v.code, error })), error };
    }
    vouchers.routerPush = push;
    if (push.failed.length) {
      console.warn(`[hotspot] ${push.failed.length}/${vouchers.length} vouchers not added to router ${router._id}:`, push.failed[0].error);
    }
    if (push.pushed) {
      try {
        await syncHotspotExpiryScheduler(router._id, orgId);
      } catch (e) {
        console.error('[hotspot] expiry scheduler sync failed', e?.message || e);
      }
    }
  }

  return vouchers;
}

/**
 * Open the router first and save tickets only once it answers, then keep only the tickets the
 * router took: an offline router creates nothing, and no ticket is left in the system that the
 * router does not have.
 */
async function createOnReachableRouter({ docs, router, pkg, orgId }) {
  let vouchers = [];
  let push = null;
  let pushError = null;
  let connected = false;
  try {
    await withRouterMikrotik(router, async (api) => {
      connected = true;
      vouchers = await HotspotVoucher.insertMany(docs, { ordered: true });
      try {
        push = await pushVoucherBatchToRouter(vouchers, router, pkg, { api });
      } catch (e) {
        pushError = e;
      }
    });
  } catch (e) {
    if (!connected) {
      const err = new Error(
        `The router “${router.name || router.host}” is offline or cannot be reached, so no tickets were created. ` +
          `Check that it is powered on and connected, then try again. (${String(e?.message || e).slice(0, 200)})`
      );
      err.status = 503;
      err.code = 'ROUTER_UNREACHABLE';
      throw err;
    }
    pushError = pushError || e;
  }

  /* Saving failed (e.g. a code already taken): nothing was created, report that error as is. */
  if (pushError && !vouchers.length) throw pushError;
  if (pushError) {
    const error = String(pushError?.message || pushError).slice(0, 300);
    push = { pushed: 0, failed: vouchers.map((v) => ({ id: String(v._id), code: v.code, error })), error };
  }
  const failedIds = new Set(push.failed.map((f) => f.id));
  if (failedIds.size) {
    await HotspotVoucher.deleteMany({ _id: { $in: [...failedIds] } });
    console.warn(`[hotspot] ${failedIds.size}/${vouchers.length} tickets not taken by router ${router._id}, not created:`, push.failed[0].error);
  }
  const kept = vouchers.filter((v) => !failedIds.has(String(v._id)));
  if (!kept.length) {
    const err = new Error(`The router did not accept the tickets, so none were created: ${push.failed[0]?.error || 'unknown error'}`);
    err.status = 502;
    throw err;
  }

  try {
    await syncHotspotExpiryScheduler(router._id, orgId);
  } catch (e) {
    console.error('[hotspot] expiry scheduler sync failed', e?.message || e);
  }
  kept.routerPush = { pushed: kept.length, failed: [], notCreated: push.failed };
  return kept;
}

const SYNC_MAX_PER_RUN = 200;

/**
 * Re-add unused, unexpired tickets that exist in the DB but not on the router.
 * Used tickets are left alone: re-adding them would reset their remaining time.
 */
export async function syncRouterVouchers({ routerId, organizationId, dryRun = false, limit = SYNC_MAX_PER_RUN }) {
  const router = await resolveRouter(routerId, {
    organizationId:
      organizationId && mongoose.isValidObjectId(String(organizationId).trim())
        ? String(organizationId).trim()
        : undefined,
  });
  const now = new Date();
  const candidates = await HotspotVoucher.find({
    routerId: router._id,
    usedAt: null,
    $or: [{ validUntil: null }, { validUntil: { $gt: now } }],
  }).sort({ createdAt: 1 });

  const readNames = () => withRouterMikrotik(router, (api) => hs.listHotspotUserNames(api));
  const onRouter = await readNames();
  const missing = candidates.filter((v) => !onRouter.has(String(v.code).toUpperCase()));
  const summary = {
    routerId: String(router._id),
    unusedInSystem: candidates.length,
    onRouter: candidates.length - missing.length,
    missing: missing.length,
    pushed: 0,
    failed: [],
    skippedNoPlan: 0,
    remaining: missing.length,
  };
  if (dryRun || !missing.length) return summary;

  const batch = missing.slice(0, Math.max(1, Math.min(SYNC_MAX_PER_RUN, Number(limit) || SYNC_MAX_PER_RUN)));
  const byPkg = new Map();
  for (const v of batch) {
    const k = String(v.packageId || '');
    if (!byPkg.has(k)) byPkg.set(k, []);
    byPkg.get(k).push(v);
  }
  const attempted = [];
  for (const [pkgId, group] of byPkg) {
    const pkg = pkgId && mongoose.isValidObjectId(pkgId) ? await PlanPackage.findById(pkgId) : null;
    if (!pkg) {
      summary.skippedNoPlan += group.length;
      continue;
    }
    const r = await pushVoucherBatchToRouter(group, router, pkg);
    summary.failed.push(...r.failed);
    attempted.push(...group);
  }

  /* Count only what is really on the router now: "no error" from an add is not proof it landed. */
  if (attempted.length) {
    const after = await readNames();
    const failedIds = new Set(summary.failed.map((f) => f.id));
    for (const v of attempted) {
      if (after.has(String(v.code).toUpperCase())) {
        summary.pushed += 1;
      } else if (!failedIds.has(String(v._id))) {
        summary.failed.push({
          id: String(v._id),
          code: v.code,
          error: 'The router did not report an error, but the ticket is not on the router afterwards',
        });
      }
    }
    summary.onRouter += summary.pushed;
  }
  summary.remaining = missing.length - summary.pushed;
  if (summary.pushed) {
    try {
      await syncHotspotExpiryScheduler(router._id, await organizationIdForRouter(router));
    } catch (e) {
      console.error('[hotspot] expiry scheduler sync failed', e?.message || e);
    }
  }
  console.log('[hotspot] router ticket sync', summary.routerId, {
    missing: summary.missing,
    pushed: summary.pushed,
    failed: summary.failed.length,
  });
  return summary;
}

export async function listVouchers(query = {}) {
  return HotspotVoucher.find(query)
    .populate('packageId', 'name')
    .sort({ createdAt: -1 })
    .limit(500)
    .lean();
}

/**
 * Ticket lifecycle, mutually exclusive: unused (never logged in, not expired),
 * active (logged in, still valid), expired (validUntil passed — includes exhausted data).
 */
export function ticketStatusClause(status, now = new Date()) {
  const notExpired = { $or: [{ validUntil: null }, { validUntil: { $gte: now } }] };
  if (status === 'unused') return { $and: [{ usedAt: null }, notExpired] };
  if (status === 'active' || status === 'used') return { $and: [{ usedAt: { $ne: null } }, notExpired] };
  if (status === 'expired') return { validUntil: { $lt: now } };
  return {};
}

const LEGACY_BATCH_RE = /^legacy:([a-f\d]{24}):([a-f\d]{24}|none):(\d+)$/i;

/** Tickets made before batch ids existed are grouped by router + package + creation second. */
function batchClause(batch) {
  const key = String(batch || '').trim();
  if (!key) return {};
  const legacy = LEGACY_BATCH_RE.exec(key);
  if (legacy) {
    const startMs = Number(legacy[3]) * 1000;
    return {
      batchId: null,
      routerId: legacy[1],
      packageId: legacy[2] === 'none' ? null : legacy[2],
      createdAt: { $gte: new Date(startMs), $lt: new Date(startMs + 1000) },
    };
  }
  return { batchId: key };
}

/**
 * @param {{ base?: object, status?: string, routerId?: string, packageId?: string, batch?: string, q?: string, now?: Date }} f
 */
export function buildTicketFilter({
  base = {},
  status,
  routerId,
  packageId,
  batch,
  q,
  type,
  issueSaleIds,
  inStock = false,
  now = new Date(),
} = {}) {
  const and = [base];
  /* Seller filter: codes handed out on these issues, or codes not handed to any seller. */
  if (Array.isArray(issueSaleIds)) and.push({ issueSaleId: { $in: issueSaleIds } });
  else if (inStock) and.push({ issueSaleId: null, source: { $nin: ['online', 'user'] } });
  /* `user` = named hotspot users only; `ticket` = everything else. */
  if (type === 'user') and.push({ source: 'user' });
  else if (type === 'ticket') and.push({ source: { $ne: 'user' } });
  if (routerId && mongoose.isValidObjectId(String(routerId))) and.push({ routerId: String(routerId) });
  if (packageId && mongoose.isValidObjectId(String(packageId))) and.push({ packageId: String(packageId) });
  if (batch) and.push(batchClause(batch));
  /* Letters, numbers, dot, dash and underscore; escaped so the search is safe as a regex; any case matches. */
  const code = String(q || '').replace(/[^A-Za-z0-9._-]/g, '').replace(/[.]/g, '\\.');
  if (code) and.push({ code: { $regex: `^${code}`, $options: 'i' } });
  if (status) and.push(ticketStatusClause(status, now));
  const parts = and.filter((c) => Object.keys(c).length);
  return parts.length ? { $and: parts } : {};
}

export async function listTickets(filter, { page = 1, limit = 50 } = {}) {
  const lim = Math.min(200, Math.max(1, Number(limit) || 50));
  const pg = Math.max(1, Number(page) || 1);
  const [items, total] = await Promise.all([
    HotspotVoucher.find(filter)
      .populate('packageId', 'name priceCents currency')
      .populate('routerId', 'name comment host')
      .sort({ createdAt: -1, code: 1 })
      .skip((pg - 1) * lim)
      .limit(lim)
      .lean(),
    HotspotVoucher.countDocuments(filter),
  ]);
  return { items, total, page: pg, limit: lim };
}

export async function ticketStats(filterWithoutStatus, now = new Date()) {
  const withStatus = (s) => ({ $and: [filterWithoutStatus, ticketStatusClause(s, now)] });
  const [total, unused, active, expired] = await Promise.all([
    HotspotVoucher.countDocuments(filterWithoutStatus),
    HotspotVoucher.countDocuments(withStatus('unused')),
    HotspotVoucher.countDocuments(withStatus('active')),
    HotspotVoucher.countDocuments(withStatus('expired')),
  ]);
  return { total, unused, active, used: active, expired };
}

/** One row per generate run (newest first) with unused/active/expired counts. */
export async function listTicketBatches(base = {}, { limit = 100 } = {}) {
  const now = new Date();
  const isNull = (f) => ({ $eq: [{ $ifNull: [f, null] }, null] });
  const notExpired = { $or: [isNull('$validUntil'), { $gte: ['$validUntil', now] }] };
  /* Named users are one row each and are listed on their own tab, not as batches. */
  const match = { ...base, source: { $ne: 'user' } };
  if (typeof match.organizationId === 'string') {
    match.organizationId = new mongoose.Types.ObjectId(match.organizationId);
  }
  const rows = await HotspotVoucher.aggregate([
    { $match: match },
    {
      $group: {
        _id: {
          $ifNull: [
            '$batchId',
            {
              $concat: [
                'legacy:',
                { $toString: '$routerId' },
                ':',
                { $ifNull: [{ $toString: '$packageId' }, 'none'] },
                ':',
                { $toString: { $floor: { $divide: [{ $toLong: '$createdAt' }, 1000] } } },
              ],
            },
          ],
        },
        createdAt: { $min: '$createdAt' },
        routerId: { $first: '$routerId' },
        packageId: { $first: '$packageId' },
        profileName: { $first: '$profileName' },
        hotspotServer: { $first: '$hotspotServer' },
        total: { $sum: 1 },
        unused: { $sum: { $cond: [{ $and: [isNull('$usedAt'), notExpired] }, 1, 0] } },
        active: { $sum: { $cond: [{ $and: [{ $not: [isNull('$usedAt')] }, notExpired] }, 1, 0] } },
        expired: {
          $sum: {
            $cond: [{ $and: [{ $not: [isNull('$validUntil')] }, { $lt: ['$validUntil', now] }] }, 1, 0],
          },
        },
      },
    },
    { $sort: { createdAt: -1 } },
    { $limit: Math.min(300, Math.max(1, Number(limit) || 100)) },
  ]);

  const routerIds = [...new Set(rows.map((r) => String(r.routerId)).filter(Boolean))];
  const pkgIds = [...new Set(rows.map((r) => (r.packageId ? String(r.packageId) : '')).filter(Boolean))];
  const [routers, pkgs] = await Promise.all([
    Router.find({ _id: { $in: routerIds } }).select('name comment host').lean(),
    PlanPackage.find({ _id: { $in: pkgIds } }).select('name').lean(),
  ]);
  const routerById = new Map(routers.map((r) => [String(r._id), r]));
  const pkgById = new Map(pkgs.map((p) => [String(p._id), p]));
  return rows.map((r) => {
    const router = routerById.get(String(r.routerId));
    const pkg = r.packageId ? pkgById.get(String(r.packageId)) : null;
    return {
      id: r._id,
      createdAt: r.createdAt,
      routerId: r.routerId ? String(r.routerId) : null,
      routerName: router ? String(router.comment || router.name || '').trim() : '',
      packageId: r.packageId ? String(r.packageId) : null,
      packageName: pkg?.name || r.profileName || '',
      hotspotServer: r.hotspotServer || '',
      total: r.total,
      unused: r.unused,
      active: r.active,
      expired: r.expired,
    };
  });
}

/**
 * Delete tickets: remove each still-live code from its router (one connection per router), then the DB rows.
 * Router failures are reported but do not keep the DB rows.
 */
export async function deleteTickets(vouchers) {
  const summary = { deleted: 0, routerErrors: [] };
  if (!vouchers.length) return summary;
  const now = Date.now();
  const byRouter = new Map();
  for (const v of vouchers) {
    const live = v.mikrotikInternalId || !v.validUntil || new Date(v.validUntil).getTime() >= now;
    if (!live) continue;
    const key = String(v.routerId);
    if (!byRouter.has(key)) byRouter.set(key, []);
    byRouter.get(key).push(v);
  }
  for (const [rid, list] of byRouter) {
    try {
      const router = await Router.findById(rid);
      if (!router) continue;
      await withRouterMikrotik(router, async (api) => {
        for (const v of list) {
          try {
            await hs.disconnectHotspotUser(api, v.code);
          } catch (e) {
            summary.routerErrors.push({ code: v.code, message: e.message });
          }
        }
      });
    } catch (e) {
      summary.routerErrors.push({ routerId: rid, message: e.message });
    }
  }
  await archiveLinkedUsage(vouchers);
  const r = await HotspotVoucher.deleteMany({ _id: { $in: vouchers.map((v) => v._id) } });
  summary.deleted = r.deletedCount || 0;
  return summary;
}

/** Unused codes that a filter delete may remove: not with a seller, not bought online, not a named user. */
export const DELETABLE_UNUSED = { issueSaleId: null, source: { $nin: ['online', 'user'] } };

/**
 * What "Delete unused" would do for a filter (already limited to unused codes): how many it deletes and
 * how many it keeps because a seller holds them or a customer bought them online.
 */
export async function unusedDeletePreview(unusedFilter) {
  const [deletable, withSellers, boughtOnline] = await Promise.all([
    HotspotVoucher.countDocuments({ $and: [unusedFilter, DELETABLE_UNUSED] }),
    HotspotVoucher.countDocuments({ $and: [unusedFilter, { issueSaleId: { $ne: null } }] }),
    HotspotVoucher.countDocuments({ $and: [unusedFilter, { source: 'online', issueSaleId: null }] }),
  ]);
  return { deletable, withSellers, boughtOnline };
}

export const MAX_UNUSED_DELETE = 5000;

/**
 * Delete unused codes router first: a router that cannot be reached keeps its codes in the system,
 * since codes left only on the router would still log in with no record here.
 */
export async function deleteUnusedTickets(unusedFilter, { limit = MAX_UNUSED_DELETE } = {}) {
  const vouchers = await HotspotVoucher.find({ $and: [unusedFilter, DELETABLE_UNUSED] })
    .select('code routerId issueSaleId usedAt')
    .limit(limit)
    .lean();
  const summary = { deleted: 0, keptRouterOffline: 0, routerErrors: [] };
  const byRouter = new Map();
  for (const v of vouchers) {
    const k = String(v.routerId);
    if (!byRouter.has(k)) byRouter.set(k, []);
    byRouter.get(k).push(v);
  }
  for (const [rid, list] of byRouter) {
    const router = await Router.findById(rid);
    if (router) {
      try {
        await withRouterMikrotik(router, (api) => hs.removeHotspotUsersBulk(api, list.map((v) => v.code)));
      } catch (e) {
        summary.keptRouterOffline += list.length;
        summary.routerErrors.push({
          routerId: rid,
          routerName: router.comment || router.name || '',
          message: String(e?.message || e).slice(0, 300),
        });
        continue;
      }
    }
    const r = await HotspotVoucher.deleteMany({ _id: { $in: list.map((v) => v._id) }, usedAt: null });
    summary.deleted += r.deletedCount || 0;
  }
  return summary;
}

/** RouterOS `5h2m`, `1d3h`, or `hh:mm:ss` → seconds. */
export function parseRosDurationSeconds(value) {
  const str = String(value || '').trim();
  if (!str || str === '0' || str === '0s') return 0;
  const hms = /^(\d+):(\d+):(\d+)$/.exec(str);
  if (hms) return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
  let total = 0;
  let any = false;
  const re = /(\d+)([wdhms])/gi;
  let m;
  while ((m = re.exec(str))) {
    any = true;
    const n = Number(m[1]);
    const u = m[2].toLowerCase();
    if (u === 'w') total += n * 604800;
    else if (u === 'd') total += n * 86400;
    else if (u === 'h') total += n * 3600;
    else if (u === 'm') total += n * 60;
    else total += n;
  }
  return any ? total : 0;
}

/**
 * Decide whether a voucher is past its plan.
 * Elapsed time is wall-clock from first use. Online time (limit-uptime) caps both modes.
 */
export function assessVoucherUsage({
  now,
  uptimeSec,
  elapsedSeconds,
  timeLimitSeconds,
  usedAt,
  validUntil,
  active = false,
}) {
  const nowMs = now.getTime();
  const online = Math.max(0, Math.floor(Number(uptimeSec) || 0));
  const elapsed = Number(elapsedSeconds);
  const paused = Number(timeLimitSeconds);
  const hasElapsed = Number.isFinite(elapsed) && elapsed > 0;
  const hasPaused = Number.isFinite(paused) && paused > 0;
  let nextUsedAt = usedAt ? new Date(usedAt) : null;
  let nextValid = validUntil ? new Date(validUntil) : null;
  if (nextUsedAt && Number.isNaN(nextUsedAt.getTime())) nextUsedAt = null;
  if (nextValid && Number.isNaN(nextValid.getTime())) nextValid = null;

  if (!nextUsedAt && (online > 0 || active)) {
    nextUsedAt = new Date(nowMs - online * 1000);
  }
  if (hasElapsed && nextUsedAt && !nextValid) {
    nextValid = new Date(nextUsedAt.getTime() + elapsed * 1000);
  }

  let kick = false;
  let reason = '';
  if (nextValid && nextValid.getTime() <= nowMs) {
    kick = true;
    reason = 'elapsed';
  }
  const cap = hasPaused ? paused : hasElapsed ? elapsed : 0;
  if (cap > 0 && online >= cap) {
    kick = true;
    if (!reason) reason = 'uptime';
  }
  return {
    kick,
    reason,
    usedAt: nextUsedAt,
    validUntil: nextValid,
    limitUptimeSeconds: cap > 0 ? cap : undefined,
  };
}

function rosBytes(row, keys) {
  for (const k of keys) {
    const raw = row?.[k];
    if (raw == null || raw === '') continue;
    const n = Number(String(raw).replace(/,/g, ''));
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 0;
}

/**
 * Mark vouchers as used when they appear in hotspot active sessions,
 * and snapshot byte counters from MikroTik user rows.
 */
export async function reconcileHotspotVoucherUsage(organizationId) {
  const orgFilter =
    organizationId != null &&
    String(organizationId).trim() &&
    mongoose.isValidObjectId(String(organizationId).trim())
      ? { organizationId: String(organizationId).trim() }
      : { organizationId: { $exists: true, $ne: null } };

  const routerIds = await HotspotVoucher.distinct('routerId', orgFilter);
  const summary = {
    routers: routerIds.length,
    markedUsed: 0,
    macLocked: 0,
    macUnlocked: 0,
    updatedBytes: 0,
    exhausted: 0,
    kicked: 0,
    limitsSet: 0,
    errors: [],
  };
  const now = new Date();

  for (const rid of routerIds) {
    try {
      const router = await Router.findById(rid);
      if (!router) continue;
      const vouchers = await HotspotVoucher.find({
        ...orgFilter,
        routerId: rid,
        $or: [{ validUntil: null }, { validUntil: { $gte: now } }],
      });
      if (!vouchers.length) continue;

      await withRouterMikrotik(router, async (api) => {
        const [activeRows, userRows] = await Promise.all([
          hs.printHotspotActive(api),
          hs.printHotspotUsers(api),
        ]);

        const activeByUser = new Map();
        for (const row of activeRows) {
          const user = String(row.user || row['user-name'] || row.name || '')
            .trim()
            .toUpperCase();
          if (user) activeByUser.set(user, row);
        }
        const userByName = new Map();
        for (const row of userRows) {
          const name = String(row.name || '')
            .trim()
            .toUpperCase();
          if (name) userByName.set(name, row);
        }

        for (const v of vouchers) {
          const key = String(v.code).toUpperCase();
          const active = activeByUser.get(key);
          const userRow = userByName.get(key);
          if (!active && !userRow) continue;

          const uptimeSec = Math.max(
            parseRosDurationSeconds(active?.uptime || active?.['session-time']),
            parseRosDurationSeconds(userRow?.uptime)
          );
          const decision = assessVoucherUsage({
            now,
            uptimeSec,
            elapsedSeconds: v.elapsedSeconds,
            timeLimitSeconds: v.timeLimitSeconds,
            usedAt: v.usedAt,
            validUntil: v.validUntil,
            active: Boolean(active),
          });

          let justActivated = false;
          if (!v.usedAt && decision.usedAt) {
            v.usedAt = decision.usedAt;
            summary.markedUsed++;
            justActivated = true;
          }
          if (!v.validUntil && decision.validUntil) {
            v.validUntil = decision.validUntil;
            justActivated = true;
          }
          const mac = active
            ? normalizeMacAddress(active['mac-address'] || active.mac || '')
            : '';
          if (mac && !v.lockedMac) {
            v.lockedMac = mac;
            summary.macLocked++;
            justActivated = true;
          }
          if (active) v.lastSeenAt = now;

          let overData = false;
          if (userRow) {
            const bi = rosBytes(userRow, ['bytes-in', 'bytes_in']);
            const bo = rosBytes(userRow, ['bytes-out', 'bytes_out']);
            if (bi !== (v.bytesIn || 0) || bo !== (v.bytesOut || 0)) {
              v.bytesIn = bi;
              v.bytesOut = bo;
              summary.updatedBytes++;
            }
            const dataLimit = Number(v.dataLimitBytes);
            if (Number.isFinite(dataLimit) && dataLimit > 0 && bi + bo >= dataLimit) {
              overData = true;
            }
          }

          if (decision.kick || overData) {
            try {
              await hs.disconnectHotspotUser(api, v.code);
              v.mikrotikInternalId = undefined;
              if (!v.validUntil || v.validUntil > now) v.validUntil = now;
              if (!v.usedAt) {
                v.usedAt = now;
                summary.markedUsed++;
              }
              if (overData) summary.exhausted++;
              else summary.kicked++;
            } catch (e) {
              summary.errors.push({ id: String(v._id), message: e.message });
            }
            await v.save();
            continue;
          }

          await v.save();

          const routerComment = String(userRow?.comment || active?.comment || '');
          const renameComment = /mikroticket/i.test(routerComment);
          if (renameComment || (justActivated && (v.lockedMac || v.validUntil))) {
            try {
              const comment = formatMikroTicketComment({
                createdAt: v.createdAt,
                voucherId: v._id,
                usersPerTicket: v.usersPerTicket,
                activatedAt: v.usedAt,
                mac: v.lockedMac,
                validUntil: v.validUntil,
              });
              await hs.setHotspotUserCommentAnyDevice(api, v.code, comment);
            } catch (e) {
              summary.errors.push({
                id: String(v._id),
                message: `activate: ${e.message}`,
              });
            }
          } else if (hs.hotspotUserMacLocked(userRow)) {
            /* Tickets locked to one phone by older versions: let them log in from any device. */
            try {
              await hs.unlockHotspotUserMac(api, v.code);
              summary.macUnlocked++;
            } catch (e) {
              summary.errors.push({ id: String(v._id), message: `unlock: ${e.message}` });
            }
          }

          if (userRow && decision.limitUptimeSeconds) {
            const have = parseRosDurationSeconds(userRow['limit-uptime']);
            if (have + 60 < decision.limitUptimeSeconds) {
              try {
                await hs.setHotspotUserLimitUptime(api, v.code, decision.limitUptimeSeconds);
                summary.limitsSet++;
              } catch (e) {
                summary.errors.push({
                  id: String(v._id),
                  message: `limit-uptime: ${e.message}`,
                });
              }
            }
          }
        }
      });
    } catch (e) {
      summary.errors.push({ routerId: String(rid), message: e.message });
    }
  }

  return summary;
}

let hotspotJob = null;

/** Reconcile usage and drop sessions that are past the package. Safe to call on a short interval. */
export function enforceHotspotPlans(organizationId) {
  if (hotspotJob) return hotspotJob;
  hotspotJob = (async () => {
    try {
      const usage = await reconcileHotspotVoucherUsage(organizationId);
      const purge = await purgeExpiredHotspotOnRouter();
      return { usage, purge };
    } finally {
      hotspotJob = null;
    }
  })();
  return hotspotJob;
}

/** Remove router users for vouchers past validUntil (saves router resources). */
export async function purgeExpiredHotspotOnRouter() {
  const now = new Date();
  const expired = await HotspotVoucher.find({
    validUntil: { $lt: now },
    organizationId: { $exists: true, $ne: null },
  });

  const summary = { checked: expired.length, removed: 0, errors: [] };
  for (const v of expired) {
    try {
      await removeVoucherFromRouter(v);
      summary.removed++;
    } catch (e) {
      summary.errors.push({ id: String(v._id), message: e.message });
    }
  }
  return summary;
}
