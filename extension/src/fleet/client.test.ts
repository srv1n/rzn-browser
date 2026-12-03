import { describe, expect, it } from 'vitest';
import { MemoryCatalogStorage, MemoryKeyValueStore, activeSitePauses, manifestContentHash } from './catalog';
import {
  CHECK_IN_ALARM,
  CHECK_IN_PERIOD_MINUTES,
  backoffMs,
  canonicalHandle,
  createAccountReporter,
  createFleetClient,
  type AlarmsApi,
  type FleetClientDeps,
} from './client';
import type { FleetPollRequest, FleetPollResponse } from './contract';

const SERVER = 'https://fleet.example.test';

interface Call {
  method: string;
  path: string;
  auth: string | null;
  body: any;
}

/** A scripted server: `poll` answers in order (the last repeats); everything else by path. */
function fakeServer(opts: {
  poll: Array<FleetPollResponse | { status: number; body?: unknown } | Error>;
  catalog?: unknown;
  manifests?: Record<string, unknown>;
}) {
  const calls: Call[] = [];
  let pollIndex = 0;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? 'GET',
      path: decodeURIComponent(url.pathname),
      auth: headers.get('authorization'),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.pathname === '/v1/fleet/poll') {
      const next = opts.poll[Math.min(pollIndex++, opts.poll.length - 1)];
      if (next instanceof Error) throw next;
      if ('status' in next) return json(next.status, next.body ?? {});
      return json(200, next);
    }
    if (url.pathname === '/v1/fleet/catalog') return json(200, opts.catalog);
    const m = /^\/v1\/fleet\/workflows\/([^/]+)\/([0-9a-f]+)$/.exec(url.pathname);
    if (m && opts.manifests) {
      const id = decodeURIComponent(m[1]);
      if (id in opts.manifests) return json(200, { workflow_id: id, content_hash: m[2], manifest: opts.manifests[id] });
    }
    return json(404, {});
  }) as typeof fetch;
  return { fetchFn, calls, polls: () => calls.filter((c) => c.path === '/v1/fleet/poll') };
}

function fakeAlarms() {
  const alarms = new Map<string, { periodInMinutes: number }>();
  const api: AlarmsApi = {
    create: (name, info) => void alarms.set(name, info),
    clear: (name) => void alarms.delete(name),
    get: async (name) => alarms.get(name),
  };
  return { api, alarms };
}

function setup(server: ReturnType<typeof fakeServer>, extra: Partial<FleetClientDeps> = {}) {
  const clock = { t: 1_000_000 };
  const alarms = fakeAlarms();
  const kv = new MemoryKeyValueStore();
  const catalog = new MemoryCatalogStorage();
  const client = createFleetClient({
    serverUrl: SERVER,
    getDeviceToken: async () => 'fld_token',
    catalog,
    kv,
    extensionVersion: '1.2.0',
    alarms: alarms.api,
    fetch: server.fetchFn,
    now: () => clock.t,
    ...extra,
  });
  return { client, clock, alarms, kv, catalog };
}

const active: FleetPollResponse = { device_status: 'active', poll_interval_seconds: 45 };

describe('A1: check-in on the alarm', () => {
  it('creates a 30 s alarm and checks in with the device token and health', async () => {
    const server = fakeServer({ poll: [active] });
    const { client, alarms } = setup(server);
    await client.start();
    expect(alarms.alarms.get(CHECK_IN_ALARM)).toEqual({ periodInMinutes: CHECK_IN_PERIOD_MINUTES });
    expect(CHECK_IN_PERIOD_MINUTES * 60).toBe(30);

    const [poll] = server.polls();
    expect(poll.method).toBe('POST');
    expect(poll.auth).toBe('Bearer fld_token');
    const body: FleetPollRequest = poll.body;
    expect(Object.keys(body)).toEqual(['health', 'active_job_ids', 'max_jobs', 'catalog_hash', 'sites_cleared']);
    expect(body.health).toMatchObject({ browser_running: true, extension_bridge_up: true, extension_version: '1.2.0', accounts: [] });
    expect(body.max_jobs).toBe(0);
    expect(body.catalog_hash).toBeNull();
    expect(await client.getState()).toMatchObject({ status: 'online', lastCheckInMs: 1_000_000, failures: 0 });
  });

  it('checks in on each alarm, ignores other alarms, and does not double-post a concurrent trigger', async () => {
    const server = fakeServer({ poll: [active] });
    const { client } = setup(server);
    expect(await client.handleAlarm({ name: 'something-else' })).toBe(false);
    expect(server.polls()).toHaveLength(0);
    await Promise.all([client.handleAlarm({ name: CHECK_IN_ALARM }), client.handleAlarm({ name: CHECK_IN_ALARM })]);
    expect(server.polls()).toHaveLength(1);
    await client.handleAlarm({ name: CHECK_IN_ALARM });
    expect(server.polls()).toHaveLength(2);
  });

  it('a delayed alarm sends current state, not a replay', async () => {
    const server = fakeServer({ poll: [active] });
    let active_ids: string[] = [];
    const { client, clock } = setup(server, { getActiveJobIds: () => active_ids });
    await client.checkIn();
    clock.t += 5 * 60_000; // Chrome held the alarm for five minutes
    active_ids = ['job_7'];
    await client.checkIn();
    const last = server.polls().slice(-1)[0].body as FleetPollRequest;
    expect(last.active_job_ids).toEqual(['job_7']);
    expect(last.health.running_job_ids).toEqual(['job_7']);
    expect(last.health.uptime_seconds).toBe(300);
  });

  it('does not touch the network without a device token', async () => {
    const server = fakeServer({ poll: [active] });
    const { client } = setup(server, { getDeviceToken: async () => null });
    expect((await client.checkIn()).status).toBe('no_token');
    expect(server.calls).toHaveLength(0);
  });

  it('requests a job only when claiming is on, idle, and not busy', async () => {
    const server = fakeServer({ poll: [active] });
    let busy = false;
    const { client } = setup(server, { claimJobs: true, isBusy: () => busy });
    await client.checkIn();
    busy = true;
    await client.checkIn();
    expect(server.polls().map((p) => p.body.max_jobs)).toEqual([1, 0]);
  });

  it('backs off on failures, doubling to a 5 minute cap, never touches the catalog, and recovers', async () => {
    const server = fakeServer({ poll: [new Error('offline'), { status: 502 }, { status: 502 }, active] });
    const { client, clock, catalog } = setup(server);
    await catalog.setHeld({ catalog_hash: 'kept', workflows: [] });

    let state = await client.checkIn();
    expect(state).toMatchObject({ status: 'backoff', failures: 1, nextAttemptMs: clock.t + 30_000 });
    // An alarm inside the window does not hit the network.
    clock.t += 10_000;
    await client.checkIn();
    expect(server.polls()).toHaveLength(1);

    clock.t = state.nextAttemptMs;
    state = await client.checkIn();
    expect(state).toMatchObject({ failures: 2, nextAttemptMs: clock.t + 60_000 });
    clock.t = state.nextAttemptMs;
    state = await client.checkIn();
    expect(state).toMatchObject({ failures: 3, nextAttemptMs: clock.t + 120_000 });
    clock.t = state.nextAttemptMs;
    state = await client.checkIn();
    expect(state).toMatchObject({ status: 'online', failures: 0, nextAttemptMs: 0 });
    expect((await catalog.getHeld()).catalog_hash).toBe('kept');

    expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoffMs(30_000, n))).toEqual([
      30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000, 300_000,
    ]);
  });

  it('keeps the normal cadence on a failed check-in while holding a job', async () => {
    const server = fakeServer({ poll: [{ status: 500 }] });
    const { client, clock } = setup(server, { getActiveJobIds: () => ['job_1'] });
    await client.checkIn();
    await client.checkIn(); // still inside the window: no call
    await client.checkIn();
    expect((await client.getState()).failures).toBe(1);
    clock.t += 30_000;
    await client.checkIn();
    expect((await client.getState()).failures).toBe(2);
    expect((await client.getState()).nextAttemptMs).toBe(clock.t + 30_000);
  });
});

describe('A2: catalog at the next check-in', () => {
  it('sends the held hash, syncs on catalog_changed, and stores the verified manifest', async () => {
    const manifest = { id: 'x/profile_posts', steps: [] };
    const hash = await manifestContentHash(manifest);
    const server = fakeServer({
      poll: [
        { device_status: 'active', catalog_changed: true },
        { device_status: 'active', catalog_changed: false },
      ],
      catalog: { catalog_hash: 'cat1', workflows: [{ workflow_id: 'x/profile_posts', content_hash: hash, status: 'active' }] },
      manifests: { 'x/profile_posts': manifest },
    });
    const { client, catalog } = setup(server);
    await client.checkIn();
    expect((await catalog.getWorkflow('x/profile_posts'))?.manifest).toEqual(manifest);
    expect(server.calls.some((c) => c.path === `/v1/fleet/workflows/x/profile_posts/${hash}`)).toBe(true);
    await client.checkIn();
    expect(server.polls().map((p) => p.body.catalog_hash)).toEqual([null, 'cat1']);
  });

  it('a tampered manifest is not stored and the hash stays unheld, so the next check-in retries', async () => {
    const real = { id: 'x/profile_posts', steps: [] };
    const server = fakeServer({
      poll: [{ device_status: 'active', catalog_changed: true }],
      catalog: { catalog_hash: 'cat1', workflows: [{ workflow_id: 'x/profile_posts', content_hash: await manifestContentHash(real), status: 'active' }] },
      manifests: { 'x/profile_posts': { id: 'x/profile_posts', steps: ['evil'] } },
    });
    const { client, catalog } = setup(server);
    await client.checkIn();
    expect(await catalog.getWorkflow('x/profile_posts')).toBeUndefined();
    await client.checkIn();
    expect(server.polls().map((p) => p.body.catalog_hash)).toEqual([null, null]);
  });

  it('removes a retired workflow at the next check-in and keeps the site pauses', async () => {
    const manifest = { id: 'reddit/whoami' };
    const hash = await manifestContentHash(manifest);
    const entry = { workflow_id: 'reddit/whoami', content_hash: hash, status: 'active' };
    const server = fakeServer({
      poll: [
        { device_status: 'active', catalog_changed: true },
        { device_status: 'active', catalog_changed: true, sites_paused: [{ system: 'x', until_ms: null, reason: 'auth_wall' }] },
      ],
      catalog: { catalog_hash: 'cat1', workflows: [entry] },
      manifests: { 'reddit/whoami': manifest },
    });
    const { client, catalog, kv } = setup(server);
    await client.checkIn();
    expect(await catalog.listWorkflowIds()).toEqual(['reddit/whoami']);
    (server as any).calls.length = 0;
    // The catalog now retires it.
    const retired = fakeServer({
      poll: [{ device_status: 'active', catalog_changed: true, sites_paused: [{ system: 'x', until_ms: null, reason: 'auth_wall' }] }],
      catalog: { catalog_hash: 'cat2', workflows: [{ ...entry, status: 'retired' }] },
    });
    const second = createFleetClient({
      serverUrl: SERVER, getDeviceToken: async () => 'fld_token', catalog, kv, extensionVersion: '1.2.0',
      alarms: fakeAlarms().api, fetch: retired.fetchFn, now: () => 2_000_000,
    });
    await second.checkIn();
    expect(await catalog.listWorkflowIds()).toEqual([]);
    expect((await activeSitePauses(kv, 2_000_000)).map((p) => p.system)).toEqual(['x']);
  });
});

describe('A3: accounts in the check-in', () => {
  it('carries the held accounts per site', async () => {
    const server = fakeServer({ poll: [active] });
    const kv = new MemoryKeyValueStore();
    const reporter = createAccountReporter({ kv, runWhoami: async () => null });
    await reporter.setTypedAccount('x', '@Alice');
    await reporter.setTypedAccount('reddit', 'u/Bob');
    const { client } = setup(server, { kv, accounts: reporter });
    await client.checkIn();
    expect(server.polls()[0].body.health.accounts).toEqual([
      { system: 'x', account: 'alice', source: 'typed', checked_at_ms: expect.any(Number) },
      { system: 'reddit', account: 'bob', source: 'typed', checked_at_ms: expect.any(Number) },
    ]);
  });

  it('is off by default: the flag keeps whoami from running, and the next check-in then carries what it read', async () => {
    const server = fakeServer({ poll: [active] });
    const kv = new MemoryKeyValueStore();
    const ran: string[] = [];
    let flag = false;
    const reporter = createAccountReporter({
      kv,
      enabled: () => flag,
      runWhoami: async (site) => {
        ran.push(site);
        return site === 'x' ? '@Carol' : null;
      },
    });
    const { client, clock } = setup(server, { kv, accounts: reporter });
    await client.checkIn();
    expect(ran).toEqual([]);

    flag = true;
    clock.t += 30_000;
    await client.checkIn(); // refresh reads one site (x) after this check-in
    await client.checkIn();
    expect(ran).toEqual(['x', 'reddit']);
    clock.t += 30_000;
    await client.checkIn();
    expect(ran).toEqual(['x', 'reddit', 'linkedin']);
    const accounts = server.polls().slice(-1)[0].body.health.accounts;
    expect(accounts).toEqual([{ system: 'x', account: 'carol', source: 'whoami', checked_at_ms: expect.any(Number) }]);
  });

  it('merge rules: found replaces typed, null removes, a thrown failure keeps', async () => {
    const kv = new MemoryKeyValueStore();
    let answer: string | null | Error = 'Dave';
    const reporter = createAccountReporter({
      kv,
      enabled: () => true,
      sites: ['x'],
      now: () => 5,
      runWhoami: async () => {
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    await reporter.setTypedAccount('x', 'typed_one');
    reporter.force('x');
    await reporter.refresh(false);
    expect(await reporter.list()).toEqual([{ system: 'x', account: 'dave', source: 'whoami', checked_at_ms: 5 }]);
    answer = new Error('timeout');
    reporter.force('x');
    await reporter.refresh(false);
    expect((await reporter.list()).map((a) => a.account)).toEqual(['dave']);
    answer = null;
    reporter.force('x');
    await reporter.refresh(false);
    expect(await reporter.list()).toEqual([]);
    // busy: no run
    answer = 'eve';
    reporter.force('x');
    await reporter.refresh(true);
    expect(await reporter.list()).toEqual([]);
  });

  it('cleared sites ride the next check-in once and force a re-read', async () => {
    const server = fakeServer({ poll: [active] });
    const kv = new MemoryKeyValueStore();
    const reporter = createAccountReporter({ kv, enabled: () => true, sites: ['x'], now: () => 1_000_000, runWhoami: async () => 'frank' });
    const { client } = setup(server, { kv, accounts: reporter });
    await client.checkIn(); // x is due (never read): reads frank
    await client.reportSiteCleared('x');
    await client.reportSiteCleared('x');
    await client.checkIn();
    await client.checkIn();
    expect(server.polls().map((p) => p.body.sites_cleared)).toEqual([[], ['x'], []]);
  });

  it('canonicalHandle strips decoration', () => {
    expect(canonicalHandle('x', ' @Alice ')).toBe('alice');
    expect(canonicalHandle('reddit', '/u/Bob')).toBe('bob');
    expect(canonicalHandle('linkedin', 'https://www.linkedin.com/in/Jane-Doe/?x=1')).toBe('jane-doe');
    expect(canonicalHandle('x', '@')).toBeNull();
    expect(canonicalHandle('x', 'a b')).toBeNull();
  });
});

describe('A4: revoked and dormant stop check-ins', () => {
  it.each([
    ['device_revoked', 'stopped_revoked'],
    ['device_dormant', 'stopped_dormant'],
  ])('a 403 %s stops the alarm and shows the reason', async (code, status) => {
    const server = fakeServer({ poll: [{ status: 403, body: { error: { code, message: `reason for ${code}` } } }] });
    const { client, alarms, clock } = setup(server);
    await client.start();
    expect(await client.getState()).toMatchObject({ status, reason: `reason for ${code}` });
    expect(alarms.alarms.has(CHECK_IN_ALARM)).toBe(false);
    clock.t += 10 * 60_000;
    await client.handleAlarm({ name: CHECK_IN_ALARM });
    expect(server.polls()).toHaveLength(1);
  });

  it('a bare {code, message} body stops too, and an unrelated 403 only backs off', async () => {
    const bare = fakeServer({ poll: [{ status: 403, body: { code: 'device_revoked', message: 'gone' } }] });
    expect((await setup(bare).client.checkIn()).status).toBe('stopped_revoked');
    const other = fakeServer({ poll: [{ status: 403, body: { error: { code: 'forbidden', message: 'x' } } }] });
    expect((await setup(other).client.checkIn()).status).toBe('backoff');
  });

  it('a 200 reply with device_status revoked or dormant stops as well', async () => {
    for (const [device_status, status] of [['revoked', 'stopped_revoked'], ['dormant', 'stopped_dormant']] as const) {
      const server = fakeServer({ poll: [{ device_status }] });
      const { client, alarms } = setup(server);
      await client.start();
      expect((await client.getState()).status).toBe(status);
      expect(alarms.alarms.size).toBe(0);
    }
  });

  it('the stop survives a service worker restart and start() does not recreate the alarm; resume() does', async () => {
    const server = fakeServer({ poll: [{ status: 403, body: { code: 'device_revoked', message: 'gone' } }, active] });
    const first = setup(server);
    await first.client.start();
    const restarted = createFleetClient({
      serverUrl: SERVER, getDeviceToken: async () => 'fld_new', catalog: first.catalog, kv: first.kv, extensionVersion: '1.2.0',
      alarms: first.alarms.api, fetch: server.fetchFn, now: () => first.clock.t,
    });
    await restarted.start();
    expect(first.alarms.alarms.size).toBe(0);
    expect(server.polls()).toHaveLength(1);
    await restarted.resume();
    expect(first.alarms.alarms.has(CHECK_IN_ALARM)).toBe(true);
    expect((await restarted.getState()).status).toBe('online');
  });
});
