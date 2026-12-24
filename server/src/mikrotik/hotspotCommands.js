import { rosPairs, formatLimitUptime, formatRateLimit } from '../utils/rosParams.js';
import { cliEscapeValue, parseDetailPrintOutput, rosFindLit, rosScriptLit } from './rosSsh.js';
import { normalizePrintRows } from './helpers.js';

function rowName(r) {
  return String(r?.name || r?.user || '').trim();
}

function pickHotspotUserRow(rows, want) {
  const name = String(want || '').trim();
  if (!name) return null;
  return rows.find((r) => rowName(r) === name) ?? null;
}

/**
 * Locate a hotspot user by login name.
 * Prefer filtered SSH lookups — full `print` parsing often misses rows on RouterOS 7.
 */
export async function findHotspotUserByName(api, name) {
  const want = String(name || '').trim();
  if (!want) return null;

  let rows = normalizePrintRows(await api.write('/ip/hotspot/user/print'));
  let hit = pickHotspotUserRow(rows, want);
  if (hit) return hit;

  if (typeof api?.execCli !== 'function') return null;

  const lit = rosFindLit(want);

  try {
    const cnt = await api.execCli(`/ip hotspot user print count-only where name=${lit}`);
    const n = parseInt(String(cnt).trim().split(/\s+/)[0] || '0', 10);
    if (!Number.isNaN(n) && n > 0) {
      try {
        const filtered = await api.execCli(
          `/ip hotspot user print detail without-paging where name=${lit}`
        );
        hit = pickHotspotUserRow(parseDetailPrintOutput(filtered), want);
        if (hit) return hit;
      } catch {
        /* filtered detail failed — still know the row exists */
      }
      return { name: want, '.id': undefined };
    }
  } catch {
    /* count-only / where unsupported on some builds */
  }

  try {
    const full = await api.execCli('/ip hotspot user print detail without-paging');
    const re = new RegExp(`(?:^|[\\s;])name=${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[\\s;]|$)`);
    if (!re.test(String(full).replace(/\r/g, ''))) return null;
    hit = pickHotspotUserRow(parseDetailPrintOutput(full), want);
    return hit || { name: want };
  } catch {
    return null;
  }
}

export async function printHotspotServers(api) {
  return normalizePrintRows(await api.write('/ip/hotspot/print'));
}

export async function printHotspotUserProfiles(api) {
  return normalizePrintRows(await api.write('/ip/hotspot/user/profile/print'));
}

function nameAppearsInRosPrint(stdout, want) {
  const w = String(want || '').trim();
  if (!w || !stdout) return false;
  const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s;])name=${escaped}(?:[\\s;"']|$)`, 'm').test(String(stdout));
}

async function hotspotProfileExists(api, name) {
  const want = String(name || '').trim();
  if (!want) return false;

  try {
    const rows = await printHotspotUserProfiles(api);
    if (rows.some((r) => String(r.name || '').trim() === want)) return true;
  } catch {
    /* continue with CLI probes */
  }

  if (typeof api?.execCli !== 'function') return false;
  const lit = rosFindLit(want);

  try {
    const detail = await api.execCli(
      `/ip hotspot user profile print detail without-paging where name=${lit}`
    );
    if (nameAppearsInRosPrint(detail, want)) return true;
    if (parseDetailPrintOutput(detail).some((r) => String(r.name || '').trim() === want)) {
      return true;
    }
  } catch {
    /* fall through */
  }

  try {
    const cnt = await api.execCli(
      `/ip hotspot user profile print count-only where name=${lit}`
    );
    const n = parseInt(String(cnt).trim().split(/\s+/)[0] || '0', 10);
    if (Number.isFinite(n) && n > 0) return true;
  } catch {
    /* fall through */
  }

  try {
    const full = await api.execCli('/ip hotspot user profile print detail without-paging');
    if (nameAppearsInRosPrint(full, want)) return true;
  } catch {
    /* ignore */
  }
  return false;
}

function assertCliOk(stdout, context) {
  const text = String(stdout || '');
  if (
    /failure:\s|syntax error|expected end of command|ambiguous command|script error|input does not match|no such item|invalid value|unknown parameter|already have|bad command/i.test(
      text
    )
  ) {
    const line =
      text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .find((l) =>
          /failure:|syntax error|expected|input does not match|no such item|invalid|unknown|already have|bad command/i.test(
            l
          )
        ) || text.trim();
    const err = new Error(`${context}: ${line.slice(0, 400)}`);
    err.status = 502;
    throw err;
  }
}

/** The router answered; this is a config/command problem, not an unreachable host. */
function markRosCommandError(e) {
  const err = e instanceof Error ? e : new Error(String(e));
  err.rosCommandError = true;
  if (!err.status) err.status = 502;
  return err;
}

function normalizeRate(v) {
  return String(v || '')
    .replace(/^"|"$/g, '')
    .trim()
    .toUpperCase()
    .replace(/(\d)000K/g, '$1M');
}

function sameRateLimit(a, b) {
  return normalizeRate(a).split(' ')[0] === normalizeRate(b).split(' ')[0];
}

/** Current rate-limit on the profile, '' when unlimited, null when it cannot be read. */
async function readHotspotProfileRateLimit(api, findLit) {
  try {
    const out = String(
      await api.execCli(`/ip hotspot user profile print detail without-paging where name=${findLit}`)
    );
    if (!/name=/.test(out)) return null;
    const m = /rate-limit=("([^"]*)"|(\S+))/.exec(out);
    if (!m) return '';
    return m[2] ?? m[3] ?? '';
  } catch {
    return null;
  }
}

/**
 * Create or update a hotspot user profile from a QareFi package.
 * New profiles are added with rate-limit in the same command; existing ones are updated,
 * then the rate-limit is read back from the router.
 */
export async function upsertHotspotUserProfile(api, profileName, opts = {}) {
  const name = String(profileName || 'default').trim() || 'default';
  const rateLimit = formatRateLimit(opts.speedDownMbps, opts.speedUpMbps);
  const shared =
    opts.sharedUsers != null && Number(opts.sharedUsers) > 0
      ? String(Math.floor(Number(opts.sharedUsers)))
      : undefined;
  /* No comment: hotspot user profiles have no `comment` property, and RouterOS rejects the whole
   * add/set with "expected end of command" when one is sent. */
  const nameLit = cliEscapeValue(name);
  /* Always quote inside [find]: an unquoted `5-Hours` is read as an expression and matches nothing,
   * so `set` silently changes no profile and the speed never reaches the router. */
  const findLit = rosFindLit(name);
  const exists = await hotspotProfileExists(api, name);

  const onLogin = String(opts.onLogin || '').trim();
  /* How long a phone is let back in without the code (MAC cookie); the ticket's own limits still apply. */
  const macCookie = formatLimitUptime(opts.macCookieSeconds);
  /* A phone that left (out of range, power cut) is logged out after this, so the code is free for
   * the customer's next login instead of "no more sessions are allowed". */
  const keepalive = formatLimitUptime(opts.keepaliveSeconds);

  if (typeof api?.execCli === 'function') {
    /* Profile first (quoted name — `10MIN` unquoted can be read as a number/time), then speed,
     * then the login script on its own so a script problem never blocks the profile. */
    const props = [];
    if (rateLimit) props.push(`rate-limit=${cliEscapeValue(rateLimit)}`);
    if (shared) props.push(`shared-users=${cliEscapeValue(shared)}`);
    const propStr = props.join(' ');
    const outputs = [];
    const run = async (line, context) => {
      const out = await api.execCli(line);
      if (String(out || '').trim()) outputs.push(`${context}: ${String(out).trim().slice(0, 160)}`);
      assertCliOk(out, context);
      return out;
    };

    let present = exists;
    let propsApplied = false;
    if (!present) {
      try {
        await run(
          `/ip hotspot user profile add name=${findLit}${propStr ? ` ${propStr}` : ''}`,
          'Hotspot profile add'
        );
        propsApplied = true;
      } catch (e) {
        if (!/already have/i.test(String(e?.message || e))) throw markRosCommandError(e);
      }
      present = await hotspotProfileExists(api, name);
      if (!present) {
        try {
          await run(`/ip hotspot user profile add name=${findLit}`, 'Hotspot profile add (name only)');
        } catch (e) {
          if (!/already have/i.test(String(e?.message || e))) throw markRosCommandError(e);
        }
        propsApplied = false;
        present = await hotspotProfileExists(api, name);
      }
    }

    if (present && propStr && !propsApplied) {
      try {
        await run(`/ip hotspot user profile set [find where name=${findLit}] ${propStr}`, 'Hotspot profile set');
      } catch (e) {
        throw markRosCommandError(e);
      }
    }

    let onLoginOk = false;
    if (present && onLogin) {
      try {
        await run(
          `/ip hotspot user profile set [find where name=${findLit}] on-login=${rosScriptLit(onLogin)}`,
          'Hotspot profile on-login'
        );
        onLoginOk = true;
      } catch (e) {
        console.error('[hotspot] on-login script not installed', name, e?.message || e);
      }
    }

    if (present && macCookie) {
      try {
        await run(
          `/ip hotspot user profile set [find where name=${findLit}] add-mac-cookie=yes mac-cookie-timeout=${macCookie}`,
          'Hotspot profile mac-cookie'
        );
      } catch (e) {
        console.error('[hotspot] mac-cookie not set', name, e?.message || e);
      }
    }

    if (present && keepalive) {
      try {
        await run(
          `/ip hotspot user profile set [find where name=${findLit}] keepalive-timeout=${keepalive}`,
          'Hotspot profile keepalive-timeout'
        );
      } catch (e) {
        console.error('[hotspot] keepalive-timeout not set', name, e?.message || e);
      }
    }

    const ok = present;
    let applied = null;
    if (ok && rateLimit) {
      applied = await readHotspotProfileRateLimit(api, findLit);
      if (applied != null && !sameRateLimit(applied, rateLimit)) {
        /* One more set on its own (some builds ignore rate-limit when combined with a long on-login) */
        try {
          await run(
            `/ip hotspot user profile set [find where name=${findLit}] rate-limit=${cliEscapeValue(rateLimit)}`,
            'Hotspot profile rate-limit'
          );
        } catch (e) {
          throw markRosCommandError(e);
        }
        applied = await readHotspotProfileRateLimit(api, findLit);
      }
      if (applied != null && !sameRateLimit(applied, rateLimit)) {
        throw markRosCommandError(
          new Error(
            `Hotspot profile “${name}” rate-limit is “${applied || 'unlimited'}” on the router, expected “${rateLimit}”.`
          )
        );
      }
    }
    if (!ok) {
      let sample = '';
      try {
        sample = String(
          await api.execCli('/ip hotspot user profile print terse without-paging')
        ).slice(0, 300);
      } catch {
        /* ignore */
      }
      throw markRosCommandError(
        new Error(
          `Hotspot user profile “${name}” could not be created on the router. ` +
            (outputs.length ? `Router said: ${outputs.join(' | ')}. ` : 'Router returned no message. ') +
            (sample ? `Existing profiles: ${sample.replace(/\s+/g, ' ')}` : '')
        )
      );
    }
    return {
      name,
      created: !exists,
      updated: exists,
      rateLimit: applied ?? rateLimit ?? '',
      onLogin: onLoginOk,
    };
  }

  const rows = await printHotspotUserProfiles(api);
  const props = {
    ...(rateLimit ? { 'rate-limit': rateLimit } : {}),
    ...(shared ? { 'shared-users': shared } : {}),
    ...(onLogin ? { 'on-login': onLogin } : {}),
    ...(macCookie ? { 'add-mac-cookie': 'yes', 'mac-cookie-timeout': macCookie } : {}),
    ...(keepalive ? { 'keepalive-timeout': keepalive } : {}),
  };
  if (exists) {
    const row = rows.find((r) => String(r.name || '').trim() === name);
    const id = row?.['.id'];
    if (id) {
      await api.write(['/ip/hotspot/user/profile/set', `=.id=${id}`, ...rosPairs(props)]);
      return { name, created: false, updated: true, rateLimit: rateLimit || '', onLogin: Boolean(onLogin) };
    }
  }

  await api.write(['/ip/hotspot/user/profile/add', ...rosPairs({ name, ...props })]);
  return { name, created: true, updated: false, rateLimit: rateLimit || '', onLogin: Boolean(onLogin) };
}

/** @deprecated use upsertHotspotUserProfile */
export async function ensureHotspotUserProfile(api, profileName, opts = {}) {
  return upsertHotspotUserProfile(api, profileName, opts);
}

/** Hotspot users per SSH exec in addHotspotUsersBulk (keeps each command around 20 KB). */
export const HOTSPOT_BULK_CHUNK = 40;

function hotspotUserAddCli(u) {
  const limitUptime = formatLimitUptime(u.timeLimitSeconds);
  const pass = u.password == null ? '' : String(u.password);
  const serverName = String(u.server || '').trim();
  let line =
    `/ip hotspot user add name=${cliEscapeValue(u.name)} ` +
    `password=${pass === '' ? '""' : cliEscapeValue(pass)} profile=${cliEscapeValue(u.profile || 'default')}`;
  if (serverName) line += ` server=${cliEscapeValue(serverName)}`;
  if (u.comment) line += ` comment=${cliEscapeValue(u.comment)}`;
  if (limitUptime) line += ` limit-uptime=${cliEscapeValue(limitUptime)}`;
  if (u.dataLimitBytes != null && u.dataLimitBytes > 0) {
    line += ` limit-bytes-total=${cliEscapeValue(String(u.dataLimitBytes))}`;
  }
  return line;
}

/**
 * One RouterOS script line that adds many hotspot users: each add replaces a same-named user
 * on conflict, and any user that still fails prints `QFERR <name>`. Ends with `QFDONE`.
 */
export function buildHotspotUsersBulkScript(users) {
  const parts = users.map((u) => {
    const add = hotspotUserAddCli(u);
    const name = rosFindLit(u.name);
    return (
      `:do {${add}} on-error={:do {/ip hotspot user remove [find where name=${name}]; ${add}} ` +
      `on-error={:put ("QFERR " . ${name})}}`
    );
  });
  parts.push(':put "QFDONE"');
  return parts.join('; ');
}

/**
 * Add many hotspot users over SSH in a few round trips instead of two per user.
 * Users are already-resolved add options (profile upserted by the caller).
 * Returns the names that need the slow per-user path: those the router rejected, plus every
 * user of a chunk whose script did not run to the end.
 * @returns {Promise<{ added: number, retry: Set<string> }>}
 */
export async function addHotspotUsersBulk(api, users, { chunkSize = HOTSPOT_BULK_CHUNK } = {}) {
  const retry = new Set();
  let added = 0;
  for (let i = 0; i < users.length; i += chunkSize) {
    const chunk = users.slice(i, i + chunkSize);
    let out = '';
    try {
      out = String((await api.execCli(buildHotspotUsersBulkScript(chunk))) || '');
    } catch (e) {
      console.warn('[hotspot] bulk add chunk failed, falling back per user:', String(e?.message || e).slice(0, 200));
      out = '';
    }
    if (!out.includes('QFDONE')) {
      chunk.forEach((u) => retry.add(String(u.name)));
      continue;
    }
    const failed = new Set(
      out
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.startsWith('QFERR '))
        .map((l) => l.slice(6).trim())
    );
    for (const u of chunk) {
      if (failed.has(String(u.name))) retry.add(String(u.name));
      else added += 1;
    }
  }
  return { added, retry };
}

/**
 * Add hotspot user. Username-only login → empty password.
 * Profile is upserted first unless skipProfileUpsert. Verify unless skipVerify.
 */
export async function addHotspotUser(api, opts) {
  const {
    name,
    password,
    profile,
    comment,
    timeLimitSeconds,
    dataLimitBytes,
    sharedUsers,
    speedDownMbps,
    speedUpMbps,
    server,
    skipProfileUpsert = false,
    skipVerify = false,
  } = opts;
  let resolvedProfile = String(profile || 'default').trim() || 'default';

  if (!skipProfileUpsert) {
    const upserted = await upsertHotspotUserProfile(api, resolvedProfile, {
      speedDownMbps,
      speedUpMbps,
      sharedUsers,
    });
    resolvedProfile = upserted.name;
  }

  const limitUptime = formatLimitUptime(timeLimitSeconds);
  const pass = password == null ? '' : String(password);
  const serverName = String(server || '').trim();
  const nameLit = cliEscapeValue(name);
  const passLit = pass === '' ? '""' : cliEscapeValue(pass);
  const profileLit = cliEscapeValue(resolvedProfile);

  const buildCli = (includeServer) => {
    let line =
      `/ip hotspot user add name=${nameLit} ` +
      `password=${passLit} profile=${profileLit}`;
    if (includeServer && serverName) line += ` server=${cliEscapeValue(serverName)}`;
    if (comment) line += ` comment=${cliEscapeValue(comment)}`;
    if (limitUptime) line += ` limit-uptime=${cliEscapeValue(limitUptime)}`;
    if (dataLimitBytes != null && dataLimitBytes > 0) {
      line += ` limit-bytes-total=${cliEscapeValue(String(dataLimitBytes))}`;
    }
    return line;
  };

  const buildApiPayload = (includeServer) => ({
    name,
    password: pass,
    profile: resolvedProfile,
    ...(includeServer && serverName ? { server: serverName } : {}),
    ...(comment ? { comment } : {}),
    ...(limitUptime ? { 'limit-uptime': limitUptime } : {}),
    ...(dataLimitBytes != null && dataLimitBytes > 0
      ? { 'limit-bytes-total': String(dataLimitBytes) }
      : {}),
  });

  if (typeof api?.execCli === 'function') {
    try {
      const out = await api.execCli(buildCli(true));
      assertCliOk(out, 'Hotspot user add');
    } catch (e) {
      const msg = String(e?.message || e);
      if (serverName && /server|input does not match|invalid value/i.test(msg) && !/profile/i.test(msg)) {
        const out = await api.execCli(buildCli(false));
        assertCliOk(out, 'Hotspot user add (without server)');
      } else {
        throw e;
      }
    }
  } else {
    try {
      await api.write(['/ip/hotspot/user/add', ...rosPairs(buildApiPayload(true))]);
    } catch (e) {
      const msg = String(e?.message || e);
      if (
        serverName &&
        /server|input does not match|invalid value|no such item/i.test(msg) &&
        !/profile/i.test(msg)
      ) {
        await api.write(['/ip/hotspot/user/add', ...rosPairs(buildApiPayload(false))]);
      } else {
        throw e;
      }
    }
  }

  if (skipVerify) return { name, profile: resolvedProfile };

  const row = await findHotspotUserByName(api, name);
  if (!row) {
    const err = new Error(
      `Hotspot user “${name}” was not found on the router after add. Check Winbox → IP → Hotspot → Users.`
    );
    err.status = 502;
    throw err;
  }
  return row;
}

/**
 * Drop the live session and the hotspot user. Removing the user alone leaves
 * an already-open session online past the plan.
 */
export async function disconnectHotspotUser(api, username) {
  const name = String(username || '').trim();
  if (!name) return;
  const lit = rosFindLit(name);
  if (typeof api?.execCli === 'function') {
    await api.execCli(`/ip hotspot active remove [find where user=${lit}]`).catch(() => {});
    await api.execCli(`/ip hotspot user remove [find where name=${lit}]`).catch(() => {});
    await api.execCli(`/ip hotspot cookie remove [find where user=${lit}]`).catch(() => {});
    return;
  }
  const active = normalizePrintRows(await api.write('/ip/hotspot/active/print'));
  for (const row of active) {
    const u = String(row.user || row.name || '').trim();
    if (u !== name || !row['.id']) continue;
    await api.write(['/ip/hotspot/active/remove', `=.id=${row['.id']}`]).catch(() => {});
  }
  const user = await findHotspotUserByName(api, name);
  if (user?.['.id']) await removeHotspotUser(api, user['.id']);
  /* The phone's MAC cookie would otherwise keep trying to log in with a code that no longer exists. */
  const cookies = normalizePrintRows(await api.write('/ip/hotspot/cookie/print').catch(() => []));
  for (const row of cookies) {
    if (String(row.user || '').trim() !== name || !row['.id']) continue;
    await api.write(['/ip/hotspot/cookie/remove', `=.id=${row['.id']}`]).catch(() => {});
  }
}

/** Absolute online cap. MikroTik compares this to the user's accumulated uptime. */
export async function setHotspotUserLimitUptime(api, username, seconds) {
  const limit = formatLimitUptime(seconds);
  if (!limit) return;
  const lit = rosFindLit(username);
  if (typeof api?.execCli === 'function') {
    const out = await api.execCli(
      `/ip hotspot user set [find where name=${lit}] limit-uptime=${cliEscapeValue(limit)}`
    );
    assertCliOk(out, 'Hotspot limit-uptime');
    return;
  }
  const row = await findHotspotUserByName(api, username);
  if (!row?.['.id']) return;
  await api.write([
    '/ip/hotspot/user/set',
    `=.id=${row['.id']}`,
    `=limit-uptime=${limit}`,
  ]);
}

export async function removeHotspotUser(api, internalId) {
  if (internalId == null || String(internalId).trim() === '') {
    return null;
  }
  const id = String(internalId).trim();
  if (typeof api?.execCli === 'function') {
    try {
      return await api.execCli(`/ip hotspot user remove ${cliEscapeValue(id)}`);
    } catch {
      /* fall through to API-style */
    }
  }
  return api.write(['/ip/hotspot/user/remove', `=.id=${id}`]);
}

/** Update comment (used to stamp wall-clock expiry after first activation). */
export async function setHotspotUserComment(api, username, comment) {
  if (typeof api?.execCli === 'function') {
    return api.execCli(
      `/ip hotspot user set [find where name=${rosFindLit(username)}] comment=${cliEscapeValue(comment)}`
    );
  }
  const row = await findHotspotUserByName(api, username);
  if (!row?.['.id']) return null;
  return api.write([
    '/ip/hotspot/user/set',
    `=.id=${row['.id']}`,
    `=comment=${comment}`,
  ]);
}

/** Router value meaning "any device": the user is not tied to one MAC address. */
export const ANY_MAC = '00:00:00:00:00:00';

/** True when the router has this hotspot user tied to one MAC address. */
export function hotspotUserMacLocked(row) {
  const mac = String(row?.['mac-address'] || '').trim().toUpperCase();
  return Boolean(mac) && mac !== ANY_MAC;
}

/**
 * Set a ticket's comment and let it log in from any device. Tickets are never tied to the first
 * phone's MAC (phones change their Wi-Fi address); `shared-users` on the profile limits how many
 * devices use a code at the same time. Also clears the MAC lock older versions set.
 */
export async function setHotspotUserCommentAnyDevice(api, username, comment) {
  if (typeof api?.execCli === 'function') {
    const out = await api.execCli(
      `/ip hotspot user set [find where name=${rosFindLit(username)}] mac-address=${ANY_MAC} comment=${cliEscapeValue(comment)}`
    );
    assertCliOk(out, 'Hotspot user comment set');
    return out;
  }
  const row = await findHotspotUserByName(api, username);
  if (!row?.['.id']) return null;
  return api.write(['/ip/hotspot/user/set', `=.id=${row['.id']}`, `=mac-address=${ANY_MAC}`, `=comment=${comment}`]);
}

/** Let a ticket log in from any device again (removes a MAC lock), keeping everything else. */
export async function unlockHotspotUserMac(api, username) {
  if (typeof api?.execCli === 'function') {
    const out = await api.execCli(`/ip hotspot user set [find where name=${rosFindLit(username)}] mac-address=${ANY_MAC}`);
    assertCliOk(out, 'Hotspot user MAC unlock');
    return out;
  }
  const row = await findHotspotUserByName(api, username);
  if (!row?.['.id']) return null;
  return api.write(['/ip/hotspot/user/set', `=.id=${row['.id']}`, `=mac-address=${ANY_MAC}`]);
}

export async function printHotspotUsers(api) {
  return normalizePrintRows(await api.write('/ip/hotspot/user/print'));
}

/** Router-side script that prints every hotspot user name on its own line, then `QFEND`. */
export const HOTSPOT_USER_NAMES_SCRIPT =
  ':foreach i in=[/ip hotspot user find] do={:put ("QFU " . [/ip hotspot user get $i name])}; :put "QFEND"';

/**
 * Names of all hotspot users on the router, upper-cased. Over SSH this asks the router to print
 * one name per line, so the answer does not depend on guessing the print format (a wrong guess
 * reads as "no users" and the same tickets are pushed again and again). Falls back to print.
 * @returns {Promise<Set<string>>}
 */
export async function listHotspotUserNames(api) {
  if (typeof api?.execCli === 'function') {
    try {
      const out = String((await api.execCli(HOTSPOT_USER_NAMES_SCRIPT)) || '');
      if (out.includes('QFEND')) {
        const names = new Set();
        for (const raw of out.split(/\r?\n/)) {
          const line = raw.trim();
          if (line.startsWith('QFU ')) {
            const name = line.slice(4).trim().toUpperCase();
            if (name) names.add(name);
          }
        }
        return names;
      }
      console.warn('[hotspot] user name list did not finish, using print:', out.slice(0, 200));
    } catch (e) {
      console.warn('[hotspot] user name list failed, using print:', String(e?.message || e).slice(0, 200));
    }
  }
  const names = new Set();
  for (const row of await printHotspotUsers(api)) {
    const name = String(row.name || '').trim().toUpperCase();
    if (name) names.add(name);
  }
  return names;
}

/** Logged-in hotspot sessions (captive portal). */
export async function printHotspotActive(api) {
  return normalizePrintRows(await api.write('/ip/hotspot/active/print'));
}

/**
 * Change an existing hotspot user in place (name, password, server). Editing in place keeps the
 * router's used-time and data counters, unlike remove + add. Returns false when the user is not on the router.
 */
export async function updateHotspotUser(api, currentName, { name, password, server } = {}) {
  const fields = {};
  if (name != null) fields.name = String(name);
  if (password != null) fields.password = String(password);
  if (server != null) fields.server = String(server).trim() || 'all';
  if (!Object.keys(fields).length) return true;

  if (typeof api?.execCli === 'function') {
    const lit = rosFindLit(currentName);
    const cnt = await api.execCli(`/ip hotspot user print count-only where name=${lit}`);
    if ((parseInt(String(cnt).trim().split(/\s+/)[0] || '0', 10) || 0) < 1) return false;
    const sets = Object.entries(fields)
      .map(([k, v]) => `${k}=${cliEscapeValue(v)}`)
      .join(' ');
    assertCliOk(await api.execCli(`/ip hotspot user set [find where name=${lit}] ${sets}`), 'Hotspot user edit');
  } else {
    const row = await findHotspotUserByName(api, currentName);
    if (!row?.['.id']) return false;
    await api.write(['/ip/hotspot/user/set', `=.id=${row['.id']}`, ...rosPairs(fields)]);
  }
  if (fields.name && fields.name !== currentName) {
    /* A phone's MAC cookie for the old name would keep failing to log in. */
    if (typeof api?.execCli === 'function') {
      await api.execCli(`/ip hotspot cookie remove [find where user=${rosFindLit(currentName)}]`).catch(() => {});
    } else {
      const cookies = normalizePrintRows(await api.write('/ip/hotspot/cookie/print').catch(() => []));
      for (const row of cookies) {
        if (String(row.user || '').trim() !== currentName || !row['.id']) continue;
        await api.write(['/ip/hotspot/cookie/remove', `=.id=${row['.id']}`]).catch(() => {});
      }
    }
  }
  return true;
}

/** Zero a hotspot user's used time and data on the router (the user itself is kept). */
export async function resetHotspotUserCounters(api, name) {
  if (typeof api?.execCli === 'function') {
    const out = await api.execCli(`/ip hotspot user reset-counters [find where name=${rosFindLit(name)}]`);
    assertCliOk(out, 'Hotspot user reset-counters');
    return;
  }
  const row = await findHotspotUserByName(api, name);
  if (!row?.['.id']) throw new Error('User not found on the router');
  await api.write(['/ip/hotspot/user/reset-counters', `=.id=${row['.id']}`]);
}

/**
 * One RouterOS script line that removes many hotspot users by name (plus any session and MAC cookie).
 * Ends with `QFDONE` so the caller knows the whole chunk ran.
 */
export function buildHotspotUsersRemoveScript(names) {
  const list = names.map((n) => rosFindLit(n)).join(';');
  return (
    `:foreach n in={${list}} do={` +
    '/ip hotspot active remove [find where user=$n]; ' +
    '/ip hotspot user remove [find where name=$n]; ' +
    '/ip hotspot cookie remove [find where user=$n]}; ' +
    ':put "QFDONE"'
  );
}

/**
 * Remove many hotspot users in a few round trips. Falls back to one call per user when the router
 * has no CLI or a chunk does not run to the end. Throws when the router cannot be used at all.
 */
export async function removeHotspotUsersBulk(api, names, { chunkSize = 100 } = {}) {
  const list = [...new Set(names.map((n) => String(n || '').trim()).filter(Boolean))];
  for (let i = 0; i < list.length; i += chunkSize) {
    const chunk = list.slice(i, i + chunkSize);
    let ok = false;
    if (typeof api?.execCli === 'function') {
      try {
        ok = String((await api.execCli(buildHotspotUsersRemoveScript(chunk))) || '').includes('QFDONE');
      } catch (e) {
        console.warn('[hotspot] bulk remove chunk failed, falling back per user:', String(e?.message || e).slice(0, 200));
      }
    }
    if (!ok) {
      for (const name of chunk) await disconnectHotspotUser(api, name);
    }
  }
  return list.length;
}
