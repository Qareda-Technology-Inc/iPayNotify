import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Fake MikroTik over SSH: every command costs `latencyMs` (one round trip through the tunnel).
 * It understands the bulk add script and can be told to reject some codes.
 */
const router = vi.hoisted(() => ({
  latencyMs: 300,
  users: new Map(),
  reject: new Set(),
  /* Router answers "ok" to adds but keeps nothing (the case seen in the field). */
  swallow: false,
  offline: false,
  cliCalls: [],
  reset() {
    this.users.clear();
    this.reject.clear();
    this.swallow = false;
    this.offline = false;
    this.cliCalls.length = 0;
  },
}));

vi.mock('../src/mikrotik/routeros.js', async (importOriginal) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const api = {
    async execCli(line) {
      router.cliCalls.push(line);
      await sleep(router.latencyMs);
      if (line.includes(':put "QFEND"')) {
        return [...router.users.keys()].map((n) => `QFU ${n}`).concat('QFEND').join('\n');
      }
      if (line.includes(':put "QFDONE"')) {
        const errs = [];
        for (const m of line.matchAll(/:do \{\/ip hotspot user add name=(\S+) /g)) {
          if (router.reject.has(m[1])) errs.push(`QFERR ${m[1]}`);
          else if (!router.swallow) router.users.set(m[1], true);
        }
        return `${errs.join('\n')}\nQFDONE\n`;
      }
      const single = line.match(/^\/ip hotspot user add name=(\S+) /);
      if (single) {
        if (router.reject.has(single[1])) throw new Error('failure: rejected by router');
        if (!router.swallow) router.users.set(single[1], true);
      }
      return '';
    },
    async write() {
      await sleep(router.latencyMs);
      return [];
    },
  };
  return {
    ...(await importOriginal()),
    withRouterMikrotik: async (_router, fn) => {
      if (router.offline) throw new Error('WireGuard jump: VPS cannot reach 10.66.54.9:22 (no answer through the tunnel).');
      return fn(api);
    },
  };
});

/* Profile setup is a few commands per batch and is not what is being measured; costs one round trip. */
vi.mock('../src/mikrotik/hotspotCommands.js', async (importOriginal) => ({
  ...(await importOriginal()),
  upsertHotspotUserProfile: async (_api, name) => {
    await new Promise((r) => setTimeout(r, router.latencyMs));
    return { name, created: false, updated: false };
  },
}));

const { buildHotspotUsersBulkScript } = await import('../src/mikrotik/hotspotCommands.js');
const { HotspotVoucher } = await import('../src/models/index.js');
const { generateVouchers, MAX_TICKETS_PER_BATCH } = await import('../src/services/hotspotService.js');
const { createHotspotPackage, createOrg, createRouter } = await import('./helpers/fixtures.js');

describe('bulk ticket script', () => {
  it('adds each user, replaces a same-named one on conflict, and reports failures', () => {
    const script = buildHotspotUsersBulkScript([
      { name: '482193', profile: 'QF-1-Day', comment: 'QareFi-dc:2026-10-28 10:00:00', timeLimitSeconds: 86400 },
      { name: '771020', profile: 'QF-1-Day', server: 'hotspot1' },
    ]);
    expect(script).toContain(':do {/ip hotspot user add name=482193 password="" profile=QF-1-Day comment="QareFi-dc:2026-10-28 10:00:00" limit-uptime=1d');
    expect(script).toContain('on-error={:do {/ip hotspot user remove [find where name="482193"];');
    expect(script).toContain('on-error={:put ("QFERR " . "771020")}');
    expect(script).toContain('server=hotspot1');
    expect(script.endsWith(':put "QFDONE"')).toBe(true);
  });
});

describe('generating tickets', () => {
  let org;
  let site;
  let pkg;

  beforeEach(async () => {
    router.reset();
    router.latencyMs = 300;
    org = await createOrg();
    site = await createRouter(org);
    pkg = await createHotspotPackage(org, { elapsedSeconds: 86400 });
  });

  const generate = (count) =>
    generateVouchers({ count, packageId: pkg._id, routerId: site._id, organizationId: org._id, pushToRouter: true });

  it('puts 200 tickets on a slow router within 5 seconds', async () => {
    const started = Date.now();
    const vouchers = await generate(200);
    const seconds = (Date.now() - started) / 1000;

    expect(vouchers).toHaveLength(200);
    expect(vouchers.routerPush).toMatchObject({ pushed: 200, failed: [] });
    expect(router.users.size).toBe(200);
    expect(router.cliCalls.filter((c) => c.includes('QFDONE'))).toHaveLength(5);
    expect(seconds).toBeLessThan(5);
  });

  it('retries only the tickets the router rejected, one by one', async () => {
    const vouchers = await generateVouchers({
      count: 3,
      packageId: pkg._id,
      routerId: site._id,
      organizationId: org._id,
      pushToRouter: false,
    });
    router.reject.add(vouchers[1].code);
    const { pushSavedVouchersToRouter } = await import('../src/services/hotspotService.js');
    await expect(pushSavedVouchersToRouter(vouchers)).rejects.toThrow(`Router rejected ${vouchers[1].code}`);
    expect(router.users.has(vouchers[0].code)).toBe(true);
    expect(router.users.has(vouchers[2].code)).toBe(true);
    expect(router.cliCalls.some((c) => c.startsWith(`/ip hotspot user add name=${vouchers[1].code} `))).toBe(true);
  });

  it('allows up to 500 tickets per batch, all saved', async () => {
    router.latencyMs = 5;
    expect(MAX_TICKETS_PER_BATCH).toBe(500);
    const vouchers = await generate(600);
    expect(vouchers).toHaveLength(500);
    expect(await HotspotVoucher.countDocuments({ routerId: site._id })).toBe(500);
    expect(new Set(vouchers.map((v) => v.code)).size).toBe(500);
  });
});

describe('syncing saved tickets to a router', () => {
  let org;
  let site;
  let pkg;

  beforeEach(async () => {
    router.reset();
    router.latencyMs = 1;
    org = await createOrg();
    site = await createRouter(org);
    pkg = await createHotspotPackage(org, { elapsedSeconds: 86400 });
  });

  const saveOffline = (count) =>
    generateVouchers({ count, packageId: pkg._id, routerId: site._id, organizationId: org._id, pushToRouter: false });

  it('adds 500 tickets made while the router was offline, 200 per call, and never counts past 500', async () => {
    const { syncRouterVouchers } = await import('../src/services/hotspotService.js');
    await saveOffline(500);
    const check = await syncRouterVouchers({ routerId: site._id, dryRun: true });
    expect(check).toMatchObject({ unusedInSystem: 500, onRouter: 0, missing: 500 });

    let total = 0;
    for (let i = 0; i < 10; i++) {
      const r = await syncRouterVouchers({ routerId: site._id });
      total += r.pushed;
      if (!r.remaining || !r.pushed) break;
    }
    expect(total).toBe(500);
    expect(router.users.size).toBe(500);
    expect(await syncRouterVouchers({ routerId: site._id, dryRun: true })).toMatchObject({ onRouter: 500, missing: 0 });
  });

  it('reports 0 added, with a reason, when the router accepts adds but keeps nothing', async () => {
    const { syncRouterVouchers } = await import('../src/services/hotspotService.js');
    await saveOffline(5);
    router.swallow = true;
    const r = await syncRouterVouchers({ routerId: site._id });
    expect(r.pushed).toBe(0);
    expect(r.remaining).toBe(5);
    expect(r.failed).toHaveLength(5);
    expect(r.failed[0].error).toMatch(/not on the router afterwards/);
  });
});

describe('creating tickets only on a reachable router', () => {
  let org;
  let site;
  let pkg;

  beforeEach(async () => {
    router.reset();
    router.latencyMs = 1;
    org = await createOrg();
    site = await createRouter(org);
    pkg = await createHotspotPackage(org, { elapsedSeconds: 86400 });
  });

  const create = (count) =>
    generateVouchers({
      count,
      packageId: pkg._id,
      routerId: site._id,
      organizationId: org._id,
      pushToRouter: true,
      requireRouter: true,
    });

  it('creates nothing when the router is offline', async () => {
    router.offline = true;
    await expect(create(500)).rejects.toMatchObject({ status: 503, code: 'ROUTER_UNREACHABLE' });
    expect(await HotspotVoucher.countDocuments({ routerId: site._id })).toBe(0);
  });

  it('keeps only the tickets the router took', async () => {
    const { previewVouchers } = await import('../src/services/hotspotService.js');
    const preview = await previewVouchers({ count: 3, packageId: pkg._id, routerId: site._id, organizationId: org._id });
    const { codes } = preview;
    router.reject.add(codes[1]);
    const kept = await generateVouchers({
      count: 3,
      codes,
      packageId: pkg._id,
      routerId: site._id,
      organizationId: org._id,
      pushToRouter: true,
      requireRouter: true,
    });
    expect(kept.map((v) => v.code)).toEqual([codes[0], codes[2]]);
    expect(await HotspotVoucher.countDocuments({ routerId: site._id })).toBe(2);
    expect(await HotspotVoucher.countDocuments({ code: codes[1] })).toBe(0);
  });

  it('creates nothing and says why when the router rejects every ticket', async () => {
    router.swallow = false;
    const orig = router.reject;
    router.reject = { has: () => true, add() {}, clear() {} };
    try {
      await expect(create(3)).rejects.toMatchObject({ status: 502 });
    } finally {
      router.reject = orig;
    }
    expect(await HotspotVoucher.countDocuments({ routerId: site._id })).toBe(0);
  });
});
