import { beforeEach, describe, expect, it, vi } from 'vitest';

/* Fake router: one active session and the hotspot user rows; records every command. */
const fake = vi.hoisted(() => ({ active: [], users: [], cli: [], writes: [] }));

vi.mock('../src/mikrotik/routeros.js', async (o) => {
  const api = {
    async execCli(line) {
      fake.cli.push(line);
      return '';
    },
    async write(cmd) {
      fake.writes.push(cmd);
      if (cmd === '/ip/hotspot/active/print') return fake.active;
      if (cmd === '/ip/hotspot/user/print') return fake.users;
      return [];
    },
  };
  return { ...(await o()), withRouterMikrotik: async (_r, fn) => fn(api) };
});

const { HotspotVoucher } = await import('../src/models/index.js');
const hs = await import('../src/mikrotik/hotspotCommands.js');
const { recordHotspotLoginEvent, reconcileHotspotVoucherUsage, TICKET_KEEPALIVE_SECONDS } = await import(
  '../src/services/hotspotService.js'
);
const { createHotspotPackage, createOrg, createRouter } = await import('./helpers/fixtures.js');

const MAC1 = 'AA:BB:CC:00:00:01';

async function ticket(org, router, pkg, extra = {}) {
  return HotspotVoucher.create({
    organizationId: org._id, packageId: pkg._id, routerId: router._id, code: `${Date.now()}`.slice(-8),
    profileName: '1-Day', elapsedSeconds: 86400, timeLimitSeconds: 86400, usersPerTicket: 1, ...extra,
  });
}

describe('tickets work on any device, one at a time', () => {
  beforeEach(() => {
    fake.active = [];
    fake.users = [];
    fake.cli.length = 0;
    fake.writes.length = 0;
  });

  it('plan profile logs out a device that left after 2 minutes; one device per ticket', async () => {
    const calls = [];
    await hs.upsertHotspotUserProfile({ write: async (c) => (calls.push(c), []) }, '1-Day', {
      sharedUsers: 1,
      keepaliveSeconds: TICKET_KEEPALIVE_SECONDS,
    });
    const add = calls.find((c) => Array.isArray(c) && c[0] === '/ip/hotspot/user/profile/add');
    expect(add).toEqual(expect.arrayContaining(['=shared-users=1', '=keepalive-timeout=2m']));

    const lines = [];
    const cli = {
      execCli: async (l) => (lines.push(l), ''),
      write: async (c) => (c === '/ip/hotspot/user/profile/print' ? [{ name: '1-Day' }] : []),
    };
    await hs.upsertHotspotUserProfile(cli, '1-Day', { sharedUsers: 1, keepaliveSeconds: TICKET_KEEPALIVE_SECONDS });
    expect(lines).toContain('/ip hotspot user profile set [find where name="1-Day"] keepalive-timeout=2m');
  });

  it('first login records the phone but does not tie the code to it', async () => {
    const org = await createOrg();
    const router = await createRouter(org, { hotspotHookKey: `k${Date.now()}` });
    const pkg = await createHotspotPackage(org);
    const v = await ticket(org, router, pkg);

    await recordHotspotLoginEvent({ key: router.hotspotHookKey, code: v.code, mac: MAC1 });
    await new Promise((r) => setTimeout(r, 50));

    expect((await HotspotVoucher.findById(v._id)).lockedMac).toBe(MAC1);
    const set = fake.cli.find((l) => l.startsWith('/ip hotspot user set'));
    expect(set).toContain(`mac-address=${hs.ANY_MAC}`);
    expect(fake.cli.join('\n')).not.toContain(`mac-address=${MAC1}`);
  });

  it('unlocks tickets an older version tied to one phone', async () => {
    const org = await createOrg();
    const router = await createRouter(org);
    const pkg = await createHotspotPackage(org);
    const v = await ticket(org, router, pkg, { usedAt: new Date(), validUntil: new Date(Date.now() + 3600e3), lockedMac: MAC1 });
    fake.users = [{ name: v.code, 'mac-address': MAC1, comment: 'QareFi-x', uptime: '5m' }];

    const out = await reconcileHotspotVoucherUsage(org._id);
    expect(out.macUnlocked).toBe(1);
    expect(fake.cli).toContain(`/ip hotspot user set [find where name="${v.code}"] mac-address=${hs.ANY_MAC}`);

    fake.cli.length = 0;
    fake.users = [{ name: v.code, 'mac-address': hs.ANY_MAC, comment: 'QareFi-x', uptime: '6m' }];
    expect((await reconcileHotspotVoucherUsage(org._id)).macUnlocked).toBe(0);
  });
});
