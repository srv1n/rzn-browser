import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFleetBoot, installFleet, JOBS_STATES, OLD_HELPER_MESSAGE, UPDATE_BADGE, UPDATE_NOTICE_KEY, whoamiOutcome, type AccountApi, type FleetBootDeps } from './boot';
import { GATE_KEY, gateLocalStep, serverHolder } from './gate';
import { MemoryCatalogStorage, MemoryKeyValueStore, saveSitePauses } from './catalog';
import { CHECK_IN_ALARM, CHECK_IN_PERIOD_MINUTES, SITES_CLEARED_KEY, type AlarmsApi } from './client';
import type { FleetPollResponse } from './contract';

const SERVER = 'https://fleet.example.test';
const DEVICE = { server_url: SERVER, device_id: 'dev_1', device_token: 'fld_secret', poll_interval_seconds: 45 };

function fakeAlarms() {
  const alarms = new Map<string, { periodInMinutes: number }>();
  const api: AlarmsApi = {
    create: (name, info) => void alarms.set(name, info),
    clear: (name) => void alarms.delete(name),
    get: async (name) => alarms.get(name),
  };
  return { api, alarms };
}

function fakeAccount(device: typeof DEVICE | null = DEVICE) {
  const held = { device };
  const api: AccountApi & { calls: string[] } = {
    calls: [],
    getDeviceToken: async () => held.device,
    forgetDevice: async () => {
      api.calls.push('forgetDevice');
      held.device = null;
    },
    handleMessage: async (message) => {
      api.calls.push(message.method);
      if (message.method === 'account.status') return { success: true, result: { signed_in: !!held.device, fleet: null } };
      if (message.method === 'account.add_browser') {
        held.device = DEVICE;
        return { success: true, result: { ok: true } };
      }
      return { success: true, result: { ok: true } };
    },
  };
  return { api, held };
}

function setup(poll: Array<FleetPollResponse | { status: number; body: unknown }>, opts: { device?: typeof DEVICE | null; version?: string } = {}, extra: Partial<FleetBootDeps> = {}) {
  let i = 0;
  const polls: Array<{ auth: string | null; body: any }> = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname !== '/v1/fleet/poll') return new Response('{}', { status: 404 });
    polls.push({ auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) });
    const next = poll[Math.min(i++, poll.length - 1)];
    if ('status' in next) return new Response(JSON.stringify(next.body), { status: next.status });
    return new Response(JSON.stringify(next), { status: 200 });
  }) as typeof fetch;
  const alarms = fakeAlarms();
  const account = fakeAccount(opts.device === undefined ? DEVICE : opts.device);
  const kv = new MemoryKeyValueStore();
  const badges: Array<{ text: string; color: string } | null> = [];
  const boot = createFleetBoot({
    account: account.api,
    kv,
    catalog: new MemoryCatalogStorage(),
    extensionVersion: opts.version ?? '0.1.6',
    alarms: alarms.api,
    fetch: fetchFn,
    now: () => 1_000_000,
    setBadge: (badge) => void badges.push(badge),
    ...extra,
  });
  return { boot, polls, alarms, account, kv, badges };
}

const OWN_PAGE = { id: 'ext', url: 'chrome-extension://ext/dashboard.html' };

describe('boot', () => {
  it('a worker start keeps the 30 s alarm and checks in with the device token', async () => {
    const { boot, polls, alarms } = setup([{ device_status: 'active' }]);
    await boot.start();
    expect(alarms.alarms.get(CHECK_IN_ALARM)).toEqual({ periodInMinutes: CHECK_IN_PERIOD_MINUTES });
    expect(polls).toHaveLength(1);
    expect(polls[0].auth).toBe('Bearer fld_secret');
    expect(await boot.handleAlarm({ name: 'other' })).toBe(false);
    expect(await boot.handleAlarm({ name: CHECK_IN_ALARM })).toBe(true);
    expect(polls).toHaveLength(2);
  });

  it('no device token means no check-in', async () => {
    const { boot, polls } = setup([{ device_status: 'active' }], { device: null });
    await boot.start();
    expect(polls).toHaveLength(0);
    expect((await boot.client.getState()).status).toBe('no_token');
  });

  it('a 403 device_revoked forgets the device and stops; adding the browser again resumes', async () => {
    const { boot, polls, account } = setup([
      { status: 403, body: { error: { code: 'device_revoked', message: 'revoked' } } },
      { device_status: 'active' },
    ]);
    await boot.start();
    expect(account.api.calls).toContain('forgetDevice');
    expect(account.held.device).toBeNull();
    expect((await boot.client.getState()).status).toBe('stopped_revoked');
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    expect(polls).toHaveLength(1);

    await boot.handleMessage({ cmd: 'fleet_account', method: 'account.add_browser' }, OWN_PAGE);
    expect(polls).toHaveLength(2);
    expect((await boot.client.getState()).status).toBe('online');
  });

  it('account.status carries the loop state and the update notice', async () => {
    const { boot } = setup([{ device_status: 'active' }]);
    await boot.start();
    const reply = await boot.handleMessage({ cmd: 'fleet_account', method: 'account.status' }, OWN_PAGE);
    expect(reply.result.fleet).toMatchObject({ state: 'online', last_check_in_ms: 1_000_000 });
    expect(reply.result.update_notice).toEqual({ updateNeeded: false, minVersion: null, downloadUrl: null });
    expect(JSON.stringify(reply)).not.toContain('fld_secret');
  });

  it('a minimum above the running version sets the notice and the badge; a later reply clears both', async () => {
    const { boot, kv, badges } = setup([
      { device_status: 'active', min_extension_version: '0.2.0', extension_download_url: 'https://get.rzn.ai/ext.zip' },
      { device_status: 'active', min_extension_version: '0.1.0' },
    ]);
    await boot.start();
    expect(boot.updateNotice()).toEqual({ updateNeeded: true, minVersion: '0.2.0', downloadUrl: 'https://get.rzn.ai/ext.zip' });
    expect(await kv.get(UPDATE_NOTICE_KEY)).toMatchObject({ updateNeeded: true });
    expect(badges).toEqual([UPDATE_BADGE]);
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    expect(boot.updateNotice().updateNeeded).toBe(false);
    expect(badges).toEqual([UPDATE_BADGE, null]);
  });

  it('sign-out stops the alarm', async () => {
    const { boot, alarms } = setup([{ device_status: 'active' }]);
    await boot.start();
    await boot.handleMessage({ cmd: 'fleet_account', method: 'account.sign_out' }, OWN_PAGE);
    expect(alarms.alarms.has(CHECK_IN_ALARM)).toBe(false);
  });
});

describe('server jobs', () => {
  it('with a runner the browser asks for one job, runs it, reports it active, then posts the result', async () => {
    const hash = 'a'.repeat(64);
    const manifest = { id: 'reddit/listing' };
    const calls: Array<{ path: string; body: any }> = [];
    let polls = 0;
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === '/v1/fleet/poll') {
        polls++;
        const jobs = polls === 1 ? [{ job_id: 'job_9', workflow_id: 'reddit/listing', workflow_hash: hash, params: { limit: 5 }, lease_expires_at_ms: 9_000_000 }] : [];
        return new Response(JSON.stringify({ device_status: 'active', jobs }), { status: 200 });
      }
      if (path === '/v1/fleet/jobs/job_9/result') return new Response('{"job_status":"succeeded"}', { status: 200 });
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    const catalog = new MemoryCatalogStorage();
    await catalog.putWorkflow({ workflow_id: 'reddit/listing', content_hash: hash, manifest });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const wholeJob = vi.fn(async (assignment: {job_id: string}) => {
      await gate;
      return {run_result: {version: 'rzn.run_result', run_id: 'fleet-' + assignment.job_id, workflow_id: 'reddit/listing', status: 'succeeded'}};
    });
    const kv = new MemoryKeyValueStore();
    const boot = createFleetBoot({
      account: fakeAccount().api, kv, session: new MemoryKeyValueStore(), catalog,
      extensionVersion: '0.1.6', alarms: fakeAlarms().api, fetch: fetchFn, now: () => 1_000_000, wholeJob,
    });
    await boot.start();
    expect(calls[0].body.max_jobs).toBe(1);
    await vi.waitFor(() => expect(wholeJob).toHaveBeenCalledWith(
      expect.objectContaining({job_id: 'job_9', workflow_hash: hash, params: {limit: 5}}),
      600_000, expect.any(Function), expect.any(String)));
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    const second = calls.filter((c) => c.path === '/v1/fleet/poll')[1].body;
    expect(second).toMatchObject({ max_jobs: 0, active_job_ids: ['job_9'] });
    release();
    await boot.jobs!.idle();
    expect(calls.filter((c) => c.path === '/v1/fleet/jobs/job_9/result')).toHaveLength(1);
    expect(await kv.get('fleet.activity')).toEqual([expect.objectContaining({ kind: 'job', id: 'job_9', workflow_id: 'reddit/listing', status: 'succeeded' })]);
  });

  it('without a runner the browser never asks for a job', async () => {
    const { boot, polls } = setup([{ device_status: 'active' }]);
    await boot.start();
    expect(polls[0].body.max_jobs).toBe(0);
    expect(boot.jobs).toBeNull();
  });
});

/** A boot with a runner, a scripted poll and a catalog holding the whoami workflows. */
async function jobBoot(extra: Partial<FleetBootDeps> = {}, runActivityJob: FleetBootDeps['runActivityJob'] = async () => ({ version: 'rzn.run_result', run_id: 'r', workflow_id: 'w', status: 'succeeded' })) {
  const bodies: any[] = [];
  const catalog = new MemoryCatalogStorage();
  for (const site of ['x', 'reddit', 'linkedin']) {
    await catalog.putWorkflow({ workflow_id: `${site}/whoami`, content_hash: `h-${site}`, manifest: { id: `${site}/whoami` } });
  }
  const fetchFn = (async (_u: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ device_status: 'active' }), { status: 200 });
  }) as typeof fetch;
  const kv = new MemoryKeyValueStore();
  const boot = createFleetBoot({
    account: fakeAccount().api, kv, session: new MemoryKeyValueStore(), catalog,
    extensionVersion: '0.1.6', alarms: fakeAlarms().api, fetch: fetchFn, runActivityJob, wholeJob: async () => {throw new Error('unexpected cloud job')}, ...extra,
  });
  return { boot, bodies, kv, catalog };
}

it('cloud_needs_explicit_switch and source_guards_independent: ignore unsolicited jobs and drain on disable', async () => {
  vi.stubGlobal('chrome', {runtime: {id: 'ext', getURL: () => 'chrome-extension://ext/'}});
  const capacities: number[] = [];
  const finished: string[] = [];
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const wholeJob = vi.fn(async (job, _deadline, cancelled) => {
    await waiting;
    if (!cancelled()) finished.push(job.job_id);
    return {workflow_hash: 'h', result_hash: 'r', run_result: {
      version: 'rzn.run_result', status: 'succeeded' as const, workflow_id: job.workflow_id, run_id: job.job_id,
    }};
  });
  try {
    const {boot} = await jobBoot({localJobs: true, wholeJob, fetch: (async (url: string, init: RequestInit) => {
      if (!url.endsWith('/poll')) return Response.json({ok: true});
      capacities.push(JSON.parse(String(init.body)).max_jobs);
      return Response.json({device_status: 'active', jobs: [{job_id: 'j' + capacities.length,
        workflow_id: 'fixture/read', workflow_hash: 'h', lane: 'mine', params: {}, lease_expires_at_ms: Date.now() + 60_000}]});
    }) as typeof fetch});
    const toggle = async (source: string, enabled: boolean) => {
      expect((await boot.handleMessage({method: 'account.set_source', params: {source, enabled}}, OWN_PAGE)).success).toBe(true);
    };
    await boot.client.checkIn();
    expect(await boot.localEnabled()).toBe(true);
    expect(wholeJob).not.toHaveBeenCalled();
    await toggle('local', false);
    expect(await boot.localEnabled()).toBe(false);
    await toggle('cloud', true);
    await boot.client.checkIn();
    await vi.waitFor(() => expect(wholeJob).toHaveBeenCalledOnce());
    await toggle('cloud', false);
    release();
    await boot.jobs!.idle();
    await boot.client.checkIn();
    expect(capacities).toEqual([0, 1, 0]);
    expect(finished).toEqual(['j2']);
    expect(wholeJob).toHaveBeenCalledOnce();
  } finally { release(); vi.unstubAllGlobals(); }
});

it('restored exclusive holds and legacy local steps block claims while held', async () => {
  const session = new MemoryKeyValueStore();
  await session.set(GATE_KEY, {holder: serverHolder('interrupted'), until_ms: Date.now() + 600_000});
  const {boot, bodies} = await jobBoot({session});
  await boot.client.checkIn();
  expect(boot.gate.current()?.holder).toBe(serverHolder('interrupted'));
  boot.gate.release(serverHolder('interrupted'));
  gateLocalStep(boot.gate, 'cli', Date.now());
  await boot.client.checkIn();
  expect(bodies.map(body => body.max_jobs)).toEqual([0, 0]);
});

describe('added accounts', () => {
  const okResult = (manifest: any, account: string) => ({ version: 'rzn.run_result', run_id: 'r', workflow_id: manifest.id, status: 'succeeded' as const, output: { account } });

  it('a fresh sign-in and every check-in after it read no site', async () => {
    const runJob = vi.fn(async (manifest: any) => okResult(manifest, 'alice'));
    const { boot, bodies } = await jobBoot({}, runJob);
    await boot.start();
    await boot.handleMessage({ method: 'account.sign_in', params: { browser_instance_id: 'b1' } }, OWN_PAGE);
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    expect(runJob).not.toHaveBeenCalled();
    expect(bodies.every((b) => b.health.accounts.length === 0)).toBe(true);
    const status = await boot.handleMessage({ method: 'account.status' }, OWN_PAGE);
    expect(status.result.fleet_accounts).toMatchObject({ added: [], setup_done: false });
  });

  it('Check runs one whoami through the gate, then Add puts it in the next check-in', async () => {
    const seen: Array<{ id: unknown; gate: string | undefined }> = [];
    const { boot, bodies } = await jobBoot({}, async (manifest: any) => {
      seen.push({ id: manifest.id, gate: boot.gate.current()?.holder });
      return okResult(manifest, '@Alice');
    });
    await boot.start();
    const checked = await boot.handleMessage({ method: 'account.check_site', params: { system: 'x' } }, OWN_PAGE);
    expect(checked.result).toEqual({ result: 'signed_in', handle: 'alice' });
    expect(seen).toEqual([{ id: 'x/whoami', gate: serverHolder('whoami:x') }]);
    expect(boot.gate.current()).toBeNull();
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    expect(bodies[1].health.accounts).toEqual([]);
    expect((await boot.handleMessage({ method: 'account.add_site', params: { system: 'x', handle: 'alice', source: 'checked' } }, OWN_PAGE)).success).toBe(true);
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    expect(bodies[2].health.accounts).toEqual([expect.objectContaining({ system: 'x', account: 'alice', source: 'whoami' })]);
    expect(seen).toHaveLength(1);
    await boot.handleMessage({ method: 'account.remove_site', params: { system: 'x' } }, OWN_PAGE);
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    expect(bodies[3].health.accounts).toEqual([]);
  });

  it('Check while a job or a local run holds the gate says busy and queues nothing', async () => {
    const runJob = vi.fn(async (manifest: any) => okResult(manifest, 'bob'));
    const { boot } = await jobBoot({}, runJob);
    await boot.ready;
    gateLocalStep(boot.gate, 'cli', Date.now());
    expect((await boot.handleMessage({ method: 'account.check_site', params: { system: 'x' } }, OWN_PAGE)).result).toEqual({ result: 'busy' });
    boot.gate.release('local:cli');
    boot.gate.acquire(serverHolder('job_1'), Date.now() + 60_000);
    expect((await boot.handleMessage({ method: 'account.check_site', params: { system: 'x' } }, OWN_PAGE)).result).toEqual({ result: 'busy' });
    expect(runJob).not.toHaveBeenCalled();
  });

  it('a site with no whoami in the catalog cannot be checked yet; it takes a typed handle', async () => {
    const { boot } = await jobBoot();
    expect((await boot.handleMessage({ method: 'account.check_site', params: { system: 'bing' } }, OWN_PAGE)).result).toEqual({ result: 'unsupported' });
    expect((await boot.handleMessage({ method: 'account.add_site', params: { system: 'bing', handle: 'Me', source: 'typed' } }, OWN_PAGE)).success).toBe(true);
    const status = await boot.handleMessage({ method: 'account.status' }, OWN_PAGE);
    expect(status.result.fleet_accounts.added).toEqual([expect.objectContaining({ system: 'bing', handle: 'me', source: 'typed' })]);
    expect(status.result.fleet_accounts.sites).toEqual(expect.arrayContaining([{ system: 'x', whoami: true }, { system: 'reddit', whoami: true }]));
  });

  it('no timed re-check: added accounts are not read again on their own, even days later', async () => {
    let t = 1_000_000;
    const runJob = vi.fn(async (manifest: any) => okResult(manifest, 'alice'));
    const { boot } = await jobBoot({ now: () => t }, runJob);
    await boot.start();
    await boot.handleMessage({ method: 'account.add_site', params: { system: 'x', handle: 'alice', source: 'checked' } }, OWN_PAGE);
    await boot.handleMessage({ method: 'account.add_site', params: { system: 'reddit', handle: 'bob', source: 'typed' } }, OWN_PAGE);
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    expect(runJob).not.toHaveBeenCalled();
    t += 3 * 25 * 60 * 60 * 1000;
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    expect(runJob).not.toHaveBeenCalled();
  });

  it('setup is finished once and a second sign-in does not bring it back', async () => {
    const { boot } = await jobBoot();
    await boot.handleMessage({ method: 'account.finish_setup' }, OWN_PAGE);
    await boot.handleMessage({ method: 'account.sign_in', params: { browser_instance_id: 'b1' } }, OWN_PAGE);
    const status = await boot.handleMessage({ method: 'account.status' }, OWN_PAGE);
    expect(status.result.fleet_accounts.setup_done).toBe(true);
  });

  it('reads whoami as the helper does: a handle, null for a login wall, a throw otherwise', () => {
    const base = { version: 'rzn.run_result', run_id: 'r', workflow_id: 'x/whoami' };
    expect(whoamiOutcome({ ...base, status: 'succeeded', output: { data: { account: 'Alice' } } })).toBe('Alice');
    expect(whoamiOutcome({ ...base, status: 'failed', error: { code: 'login_required', message: 'log in' } })).toBeNull();
    expect(whoamiOutcome({ ...base, status: 'failed', error: { code: 'x', message: 'y' }, failure_summary: { error_class: 'auth_wall' } })).toBeNull();
    expect(() => whoamiOutcome({ ...base, status: 'failed', error: { code: 'timeout', message: 'timed out' } })).toThrow();
    expect(() => whoamiOutcome({ ...base, status: 'succeeded', output: {} })).toThrow();
  });
});

describe('notifications from the boot (BFL-T-0044)', () => {
  const okResult = (manifest: any, account: string | null) =>
    account === null
      ? { version: 'rzn.run_result', run_id: 'r', workflow_id: manifest.id, status: 'failed' as const, error: { code: 'login_required', message: 'log in' } }
      : { version: 'rzn.run_result', run_id: 'r', workflow_id: manifest.id, status: 'succeeded' as const, output: { account } };
  const recorder = () => ({
    enabled: vi.fn(async () => true), setEnabled: vi.fn(async () => undefined),
    loggedOut: vi.fn(async () => true), differentAccount: vi.fn(async () => true), signedOut: vi.fn(async () => true),
    updateNeeded: vi.fn(async () => true), updateManual: vi.fn(async () => true), jobResult: vi.fn(async () => undefined), clicked: vi.fn(async () => true),
  });

  it('a re-read the person asked for (signed back in, reported in the app) that finds a logout or another handle notifies', async () => {
    let found: string | null = null;
    const notify = recorder();
    const { boot, kv } = await jobBoot({ notify }, async (m: any) => okResult(m, found));
    await boot.start();
    await boot.handleMessage({ method: 'account.add_site', params: { system: 'x', handle: 'alice', source: 'checked' } }, OWN_PAGE);
    await kv.set(SITES_CLEARED_KEY, ['x']);
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    expect(notify.loggedOut).toHaveBeenCalledWith('x');
    found = 'carol';
    await kv.set(SITES_CLEARED_KEY, ['x']);
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    expect(notify.differentAccount).toHaveBeenCalledWith('x');
  });

  it('a revoked device notifies about RZN sign-in; the update notice notifies below the minimum version', async () => {
    const revoked = recorder();
    const a = setup([{ device_status: 'revoked' }], {}, { notify: revoked });
    await a.boot.start();
    expect(revoked.signedOut).toHaveBeenCalled();
    const old = recorder();
    const b = setup([{ device_status: 'active', min_extension_version: '9.0.0', extension_download_url: 'https://get.rzn.ai/e.zip' }], {}, { notify: old });
    await b.boot.start();
    expect(old.updateNeeded).toHaveBeenCalledWith('9.0.0');
    expect(old.signedOut).not.toHaveBeenCalled();
  });

  it('a finished job reports its site and status, and the switch is read and written from the Account page', async () => {
    const notify = recorder();
    const { boot } = await jobBoot({ notify });
    expect((await boot.handleMessage({ method: 'account.set_notify', params: { on: false } }, OWN_PAGE)).success).toBe(true);
    expect(notify.setEnabled).toHaveBeenCalledWith(false);
    expect((await boot.handleMessage({ method: 'account.status' }, OWN_PAGE)).result.notify).toBe(true);
    expect((await boot.handleMessage({ method: 'account.get_notify' }, OWN_PAGE)).result).toEqual({ on: true });
  });
});

describe('activity and test runs', () => {
  const listing = { id: 'reddit/listing', side_effects: [{ class: 'read_only' }], params: { properties: { subreddit: { kind: 'string', required: true }, limit: { kind: 'integer', default: 25 } } } };
  const dm = { id: 'reddit/dm', side_effects: [{ class: 'external_write' }], params: { properties: {} } };

  it('a test run of a read-only workflow takes the gate, posts nothing and lands on the Activity page', async () => {
    const seen: any[] = [];
    const { boot, bodies, catalog } = await jobBoot({ helperConnected: () => true }, async (manifest: any, params, o) => {
      seen.push({ id: manifest.id, params, gate: boot.gate.current()?.holder });
      return { version: 'rzn.run_result', run_id: o.runId, workflow_id: manifest.id, status: 'succeeded', output: { posts: [{ t: 1 }, { t: 2 }] } };
    });
    await catalog.putWorkflow({ workflow_id: 'reddit/listing', content_hash: 'h1', manifest: listing });
    await catalog.putWorkflow({ workflow_id: 'reddit/dm', content_hash: 'h2', manifest: dm });
    const before = await boot.handleMessage({ method: 'account.activity' }, OWN_PAGE);
    expect(before.result).toMatchObject({ entries: [], helper: true, running: false });
    expect(before.result.workflows.map((w: any) => w.workflow_id)).toEqual(['reddit/listing']);

    const ran = await boot.handleMessage({ method: 'account.test_run', params: { workflow_id: 'reddit/listing', params: { subreddit: 'rust', limit: '3' } } }, OWN_PAGE);
    expect(ran.success).toBe(true);
    expect(seen).toEqual([{ id: 'reddit/listing', params: { subreddit: 'rust', limit: 3 }, gate: serverHolder('test:reddit/listing') }]);
    expect(ran.result.entry).toMatchObject({ kind: 'test', workflow_id: 'reddit/listing', status: 'succeeded', items: 2 });
    expect(ran.result.output).toContain('"posts"');
    expect(bodies).toHaveLength(0);
    expect(boot.gate.current()).toBeNull();
    expect((await boot.handleMessage({ method: 'account.activity' }, OWN_PAGE)).result.entries).toHaveLength(1);
  });

  it('a test run needs the added account and keeps to the declared site, as a server job does', async () => {
    const steps: any[] = [];
    const runJob = vi.fn(async (manifest: any, params: any, o: any) => {
      const step = o.bind(async (...args: any[]) => { steps.push(args); return { success: true }; });
      const error = await step('browser.execute_step', { use_current_tab: true, step: { type: 'navigate_to_url', url: params.url } }, 1).then(() => undefined, (e: Error) => e.message);
      return { version: 'rzn.run_result', run_id: o.runId, workflow_id: manifest.id, status: error ? 'failed' as const : 'succeeded' as const, ...(error && { error: { code: 'x', message: error } }) };
    });
    const { boot, catalog } = await jobBoot({}, runJob);
    const manifest = { id: 'x/open', system: 'x', runtime: { requires_existing_session: true }, side_effects: [{ class: 'read_only', scopes: ['x.com'] }], params: { properties: { url: { kind: 'string', required: true } } }, steps: [] };
    await catalog.putWorkflow({ workflow_id: 'x/open', content_hash: 'h1', manifest });
    const open = (url: string) => boot.handleMessage({ method: 'account.test_run', params: { workflow_id: 'x/open', params: { url } } }, OWN_PAGE);
    expect(await open('https://x.com/a/status/1')).toEqual({ success: false, error: 'This workflow needs your X account. Add it on the Account page, then run it again.' });
    expect(runJob).not.toHaveBeenCalled();
    expect(boot.gate.current()).toBeNull();
    await boot.handleMessage({ method: 'account.add_site', params: { system: 'x', handle: 'a', source: 'typed' } }, OWN_PAGE);
    expect((await open('https://evil.example/x.com')).result.entry).toMatchObject({ status: 'failed', message: 'Address outside allowed site' });
    expect(steps).toEqual([]);
    expect((await open('https://x.com/a/status/1')).result.entry).toMatchObject({ status: 'succeeded' });
    expect(steps).toEqual([['browser.execute_step', { use_current_tab: false, step: { type: 'navigate_to_url', url: 'https://x.com/a/status/1' } }, 1]]);
  });

  it('refuses a workflow that writes, a missing input, and a busy browser', async () => {
    const runJob = vi.fn(async () => ({ version: 'rzn.run_result', run_id: 'r', workflow_id: 'w', status: 'succeeded' }));
    const { boot, catalog } = await jobBoot({}, runJob);
    await catalog.putWorkflow({ workflow_id: 'reddit/listing', content_hash: 'h1', manifest: listing });
    await catalog.putWorkflow({ workflow_id: 'reddit/dm', content_hash: 'h2', manifest: dm });
    expect((await boot.handleMessage({ method: 'account.test_run', params: { workflow_id: 'reddit/dm' } }, OWN_PAGE)).error).toContain("can't be test run");
    expect((await boot.handleMessage({ method: 'account.test_run', params: { workflow_id: 'reddit/listing', params: {} } }, OWN_PAGE)).error).toBe('subreddit is needed.');
    await boot.ready;
    boot.gate.acquire(serverHolder('job_1'), Date.now() + 60_000);
    expect((await boot.handleMessage({ method: 'account.test_run', params: { workflow_id: 'reddit/listing', params: { subreddit: 'a' } } }, OWN_PAGE)).error).toContain('Try again in a minute');
    expect(runJob).not.toHaveBeenCalled();
    expect((await boot.handleMessage({ method: 'account.helper' }, OWN_PAGE)).result).toEqual({ connected: false });
  });

  it('an account check is listed too', async () => {
    const { boot, kv } = await jobBoot({}, async (manifest: any) => ({ version: 'rzn.run_result', run_id: 'r', workflow_id: manifest.id, status: 'succeeded', output: { account: 'alice' } }));
    await boot.handleMessage({ method: 'account.check_site', params: { system: 'x' } }, OWN_PAGE);
    const entries = (await boot.handleMessage({ method: 'account.activity' }, OWN_PAGE)).result.entries;
    expect(entries).toEqual([expect.objectContaining({ kind: 'check', workflow_id: 'x/whoami', status: 'succeeded' })]);
    expect(await kv.get('fleet.activity')).toHaveLength(1);
  });
});

describe('email alerts messages', () => {
  const emailAlerts = (over: any = {}) => ({ getEmailAlerts: vi.fn(async () => true), setEmailAlerts: vi.fn(async (on: boolean) => on), signedIn: vi.fn(async () => true), ...over });

  it('reads and writes through the worker, with no token in the reply', async () => {
    const ea = emailAlerts();
    const { boot } = await jobBoot({ emailAlerts: ea });
    expect((await boot.handleMessage({ method: 'account.get_email_alerts' }, OWN_PAGE)).result).toEqual({ available: true, enabled: true });
    expect((await boot.handleMessage({ method: 'account.set_email_alerts', params: { enabled: false } }, OWN_PAGE)).result).toEqual({ available: true, enabled: false });
    expect(ea.setEmailAlerts).toHaveBeenCalledWith(false);
  });

  it('says unavailable when not signed in, and passes the server error on a failure', async () => {
    const { boot } = await jobBoot({ emailAlerts: emailAlerts({ signedIn: async () => false }) });
    expect((await boot.handleMessage({ method: 'account.get_email_alerts' }, OWN_PAGE)).result).toEqual({ available: false });
    const failing = await jobBoot({ emailAlerts: emailAlerts({ setEmailAlerts: async () => { throw new Error('No verified email.'); } }) });
    expect(await failing.boot.handleMessage({ method: 'account.set_email_alerts', params: { enabled: true } }, OWN_PAGE)).toEqual({ success: false, error: 'No verified email.' });
  });
});

describe('whether this browser takes workflows, for the bridge hello and the Account page', () => {
  const status = (boot: any) => boot.handleMessage({ method: 'account.status' }, OWN_PAGE).then((r: any) => r.result);

  it('is known from the stored device before the first check-in', async () => {
    const { boot } = await jobBoot();
    expect(boot.jobsState()).toEqual(JOBS_STATES.starting);
    await boot.ready;
    expect(boot.jobsState()).toEqual(JOBS_STATES.taking);
  });

  it('says why not: signed out, switched off, update needed, no connection, removed, inactive', async () => {
    const none = await jobBoot({ account: fakeAccount(null).api });
    await none.boot.ready;
    expect(none.boot.jobsState()).toEqual(JOBS_STATES.signed_out);

    const kv = new MemoryKeyValueStore();
    await kv.set('sources.cloud', false);
    const off = await jobBoot({ kv, localJobs: true });
    await off.boot.start();
    expect(off.boot.jobsState()).toEqual(JOBS_STATES.switched_off);
    expect(off.bodies[0].max_jobs).toBe(0);
    vi.stubGlobal('chrome', { runtime: { id: 'ext', getURL: () => 'chrome-extension://ext/' } });
    try { await off.boot.handleMessage({ method: 'account.set_source', params: { source: 'cloud', enabled: true } }, OWN_PAGE); }
    finally { vi.unstubAllGlobals(); }
    expect(off.boot.jobsState()).toEqual(JOBS_STATES.taking);

    const answer = (reply: () => Response) => ({ fetch: (async () => reply()) as unknown as typeof fetch });
    const poll = (body: any) => () => new Response(JSON.stringify(body), { status: 200 });
    for (const [reply, said] of [
      [poll({ device_status: 'active', min_extension_version: '999.0.0' }), JOBS_STATES.update_needed],
      [() => { throw new TypeError('Failed to fetch'); }, JOBS_STATES.offline],
      [() => new Response('', { status: 401 }), JOBS_STATES.refused],
      [() => new Response('', { status: 503 }), JOBS_STATES.server_error],
      [poll({ device_status: 'revoked' }), JOBS_STATES.removed],
      [poll({ device_status: 'dormant' }), JOBS_STATES.inactive],
    ] as const) {
      const { boot } = await jobBoot(answer(reply));
      await boot.start();
      expect(boot.jobsState()).toEqual(said);
      expect((await status(boot)).fleet_jobs).toEqual(said);
    }
  });

  describe('Pause tasks in this browser', () => {
    const pause = (boot: any, paused: boolean) => boot.handleMessage({ method: 'account.set_paused', params: { paused } }, OWN_PAGE).then((r: any) => r.result);
    const cloudKv = async (cloud: boolean) => { const kv = new MemoryKeyValueStore(); await kv.set('sources.cloud', cloud); return kv; };

    it('asks for no job while paused, with no helper and after a worker restart, and asks again once resumed', async () => {
      const kv = await cloudKv(true);
      const first = await jobBoot({ kv, localJobs: true });
      await first.boot.client.checkIn();
      expect(await pause(first.boot, true)).toEqual({ paused: true, helper: false });
      await first.boot.client.checkIn();
      expect(first.bodies.map((b) => b.max_jobs)).toEqual([1, 0]);

      const second = await jobBoot({ kv, localJobs: true });
      await second.boot.ready;
      expect(second.boot.jobsState()).toEqual(JOBS_STATES.paused);
      await second.boot.client.checkIn();
      expect(await status(second.boot)).toMatchObject({ paused: true, sources: { cloud: true }, fleet_jobs: JOBS_STATES.paused });
      await pause(second.boot, false);
      await second.boot.client.checkIn();
      expect(second.bodies.map((b) => b.max_jobs)).toEqual([0, 1]);
      expect(second.boot.jobsState()).toEqual(JOBS_STATES.taking);
    });

    it('resuming leaves Take workflows off when it was off', async () => {
      const { boot, bodies } = await jobBoot({ kv: await cloudKv(false), localJobs: true });
      await pause(boot, true);
      await pause(boot, false);
      expect(boot.jobsState()).toEqual(JOBS_STATES.switched_off);
      await boot.client.checkIn();
      expect(bodies[0].max_jobs).toBe(0);
    });

    const reads = (boot: any, paused: boolean) => boot.followHelperPause(async () => paused);
    const withHelper = async (extra: Partial<FleetBootDeps> = {}) => {
      const helper = { away: false, paused: false, told: [] as boolean[], at: 1_000_000 };
      const made = await jobBoot({ kv: await cloudKv(true), localJobs: true, now: () => helper.at,
        helperPause: async (paused) => { if (helper.away) return false; helper.told.push(paused); helper.paused = paused; return true; }, ...extra });
      return { ...made, helper };
    };

    it('one pause for the computer: what the helper says holds here, and a press here goes to the helper', async () => {
      const { boot, helper } = await withHelper();
      await reads(boot, true);
      expect(boot.jobsState()).toEqual(JOBS_STATES.paused);
      expect(await pause(boot, false)).toEqual({ paused: false, helper: true });
      expect(boot.jobsState()).toEqual(JOBS_STATES.taking);
      await pause(boot, true);
      expect(helper.told).toEqual([false, true]);
      await reads(boot, true);
      expect(boot.jobsState()).toEqual(JOBS_STATES.paused);
      // Resumed in another browser.
      await reads(boot, false);
      expect(boot.jobsState()).toEqual(JOBS_STATES.taking);
      expect(helper.told).toEqual([false, true]);
    });

    it('a pause pressed before the helper has answered a resume stays, and the helper hears it last', async () => {
      for (const resumeOwed of [false, true]) {
        const answers: Array<() => void> = [];
        const told: boolean[] = [];
        let away = resumeOwed;
        const { boot } = await withHelper({ helperPause: (paused) => away ? Promise.resolve(false)
          : new Promise((resolve) => { told.push(paused); answers.push(() => resolve(true)); }) });
        if (resumeOwed) await pause(boot, false);
        away = false;
        const resume = resumeOwed ? reads(boot, true) : pause(boot, false);
        await vi.waitFor(() => expect(told).toEqual([false]));
        const paused = pause(boot, true);
        // At once: the helper has answered nothing yet.
        await vi.waitFor(() => expect(boot.jobsState()).toEqual(JOBS_STATES.paused));
        expect(told).toEqual([false]);
        answers[0]();
        await resume;
        await vi.waitFor(() => expect(told).toEqual([false, true]));
        answers[1]();
        expect(await paused).toEqual({ paused: true, helper: true });
        expect(await status(boot)).toMatchObject({ paused: true });
      }
    });

    it('a helper reading begun before a press does not undo it', async () => {
      const { boot } = await withHelper();
      let answer!: (paused: boolean) => void;
      const reading = boot.followHelperPause(() => new Promise((resolve) => { answer = resolve; }));
      await pause(boot, true);
      answer(false);
      await reading;
      expect(await status(boot)).toMatchObject({ paused: true });
    });

    it('a press while the helper is away reaches it when it is back, the newest one only', async () => {
      const { boot, helper } = await withHelper();
      helper.away = true;
      await pause(boot, false);
      expect(await pause(boot, true)).toEqual({ paused: true, helper: false });
      helper.at += 24 * 60 * 60_000;
      await reads(boot, false);
      expect(boot.jobsState()).toEqual(JOBS_STATES.paused);
      helper.away = false;
      await reads(boot, false);
      expect(helper.told).toEqual([true]);
      expect(boot.jobsState()).toEqual(JOBS_STATES.paused);

      helper.away = true;
      await pause(boot, false);
      helper.away = false;
      await reads(boot, true);
      expect(helper.told).toEqual([true, false]);
      expect(boot.jobsState()).toEqual(JOBS_STATES.taking);
    });

    it('an old resume does not lift a pause set since in another browser', async () => {
      const { boot, helper } = await withHelper();
      helper.away = true;
      await pause(boot, false);
      helper.away = false;
      helper.at += 2 * 60_000;
      await reads(boot, true);
      expect(helper.told).toEqual([]);
      expect(boot.jobsState()).toEqual(JOBS_STATES.paused);
    });

    it('the first claim waits for the helper to say it is paused', async () => {
      const { boot, bodies } = await withHelper();
      const checkIn = boot.client.checkIn();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(bodies).toEqual([]);
      await reads(boot, true);
      await checkIn;
      expect(bodies[0].max_jobs).toBe(0);
    });

    it('a helper that never answers holds the first claim two seconds, no helper not at all', async () => {
      const claimAfter = async (missing: boolean) => {
        const { boot, bodies } = await withHelper();
        const started = Date.now();
        void boot.followHelperPause(() => new Promise(() => {}));
        if (missing) await boot.brokerMissing();
        await boot.client.checkIn();
        expect(bodies[0].max_jobs).toBe(1);
        return Date.now() - started;
      };
      expect(await claimAfter(true)).toBeLessThan(500);
      const hung = await claimAfter(false);
      expect(hung).toBeGreaterThan(1_500);
      expect(hung).toBeLessThan(3_000);
    });
  });

  it('a login wall is listed until the person reports it, and the next check-in tells the server', async () => {
    const { boot, kv, bodies } = await jobBoot();
    await saveSitePauses(kv, [{ system: 'reddit', until_ms: null }, { system: 'x', until_ms: Date.now() + 60_000 }] as any);
    expect((await status(boot)).fleet.login_walls).toEqual(['reddit']);
    await boot.handleMessage({ method: 'account.site_cleared', params: { system: 'reddit' } }, OWN_PAGE);
    expect((await status(boot)).fleet.login_walls).toEqual([]);
    await boot.client.checkIn();
    expect(bodies[0].sites_cleared).toEqual(['reddit']);
  });
});

describe('a helper that holds this browser and predates claims_fleet_jobs', () => {
  const signIn = { method: 'account.sign_in', params: { browser_instance_id: 'b1', server_url: 'https://s', code: 'c', code_verifier: 'v', redirect_uri: 'r' } };

  it('blocks the extension sign-in with a plain next step', async () => {
    const account = fakeAccount();
    const { boot } = await jobBoot({ account: account.api, helperAccountStatus: async () => ({ enrolled: true, signed_in: true }) });
    expect(await boot.handleMessage(signIn, OWN_PAGE)).toEqual({ success: false, error: OLD_HELPER_MESSAGE });
    expect(await boot.handleMessage({ ...signIn, method: 'account.add_browser' }, OWN_PAGE)).toEqual({ success: false, error: OLD_HELPER_MESSAGE });
    expect(account.api.calls).not.toContain('account.sign_in');
    expect(OLD_HELPER_MESSAGE.length).toBeLessThanOrEqual(140);
  });

  it('lets it through with a current helper, a helper without this browser, or no broker', async () => {
    for (const helper of [{ enrolled: true, understands_claims_fleet_jobs: true }, { enrolled: false }, null]) {
      const account = fakeAccount();
      const { boot } = await jobBoot({ account: account.api, helperAccountStatus: async () => helper });
      expect((await boot.handleMessage(signIn, OWN_PAGE)).success).toBe(true);
      expect(account.api.calls).toContain('account.sign_in');
    }
  });
});

describe('installFleet', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('registers the alarm listener at once and routes the check-in alarm', async () => {
    const listeners: Array<(alarm: { name: string }) => void> = [];
    const alarmStore = new Map<string, unknown>();
    const storage = new Map<string, unknown>();
    vi.stubGlobal('chrome', {
      runtime: { getManifest: () => ({ version: '0.1.6' }), id: 'ext', getURL: (p: string) => `chrome-extension://ext/${p}` },
      alarms: {
        onAlarm: { addListener: (f: any) => listeners.push(f) },
        create: (name: string, info: unknown) => void alarmStore.set(name, info),
        clear: async (name: string) => alarmStore.delete(name),
        get: async (name: string) => alarmStore.get(name),
      },
      storage: {
        local: {
          get: async (key: string) => (storage.has(key) ? { [key]: storage.get(key) } : {}),
          set: async (items: Record<string, unknown>) => Object.entries(items).forEach(([k, v]) => storage.set(k, v)),
          remove: async (key: string) => void storage.delete(key),
        },
      },
      action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
    });
    const handleAlarm = vi.fn(async () => true);
    const boot = installFleet({ catalog: new MemoryCatalogStorage(), account: fakeAccount(null).api });
    expect(listeners).toHaveLength(1);
    boot.handleAlarm = handleAlarm;
    listeners[0]({ name: CHECK_IN_ALARM });
    expect(handleAlarm).toHaveBeenCalledWith({ name: CHECK_IN_ALARM });
    // The worker-start check-in ran on its own: no token, but the alarm is kept.
    await vi.waitFor(async () => expect((await boot.client.getState()).status).toBe('no_token'));
    expect(alarmStore.has(CHECK_IN_ALARM)).toBe(true);
  });
});

describe('activity reports', () => {
  async function reports() {
    const kv = new MemoryKeyValueStore();
    const account = fakeAccount();
    let clock = 100_000;
    const posts: RequestInit[] = [];
    let status = 202;
    let revoked = false;
    let interrupt = false;
    const worker = () => setup([], {}, {
      kv, account: account.api, now: () => clock,
      wholeJob: async () => { throw new Error('unexpected job'); },
      fetch: async (url, init) => {
        if (String(url).endsWith('/poll')) return revoked
          ? Response.json({error: {code: 'device_revoked'}}, {status: 403})
          : Response.json({device_status: 'active'});
        expect(String(url)).toBe(SERVER + '/v1/fleet/activity-log');
        posts.push(init!);
        if (interrupt) {
          interrupt = false;
          return new Promise<never>(() => {}); // Worker dies without a response.
        }
        if (!status) throw new Error('offline');
        return Response.json({report_id: 'report-1', accepted: 1, duplicates: 0}, {status, headers: {'retry-after': '120'}});
      },
    }).boot;
    let boot = worker();
    const call = async (method: string, params = {}) => (await boot.handleMessage({method, params}, OWN_PAGE)).result;
    const view = () => call('account.activity');
    const {fixtureRecipientBinding} = await import('./jobs');
    const scope = await fixtureRecipientBinding(SERVER, DEVICE.device_token);
    const add = async (id: string, status = 'failed') => {
      const rows = await kv.get<object[]>('fleet.activity') ?? [];
      await kv.set('fleet.activity', [{scope, id, kind: 'job', workflow_id: 'test/read', status,
        started_at_ms: clock, finished_at_ms: ++clock, message: 'Bearer planted https://example.test/private',
        input: 'privateInput', output: 'pageText', error_class: 'timeout'}, ...rows]);
    };
    return { posts, view, add, account, call, interrupt: () => { interrupt = true; }, revoke: () => { revoked = true; },
      answer: (code: number) => { status = code; },
      restart: () => { boot = worker(); },
      toggle: async (enabled: boolean) => call('account.auto_activity', {nonce: (await view()).clearNonce, enabled}),
      tick: async (ms: number) => { clock += ms; await boot.handleAlarm({name: CHECK_IN_ALARM}); },
    };
  }

  it('posts precisely the saved entries with device authorization and keeps history on every error', async () => {
    const r = await reports();
    await r.add('job');
    await r.add('https://example.test/private', 'succeeded');
    const {entries, clearNonce: nonce} = await r.view();
    const submit = () => r.call('account.submit_activity', {entries, nonce});
    expect(await submit()).toEqual({reportId: 'report-1'});
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0].method).toBe('POST');
    expect(new Headers(r.posts[0].headers).get('authorization')).toBe('Bearer ' + DEVICE.device_token);
    const {activityLog} = await import('./activity');
    expect(JSON.parse(String(r.posts[0].body))).toEqual({schema: 1, trigger: 'manual', extension_version: '0.1.6',
      entries: JSON.parse(activityLog(entries, '0.1.6')).entries});
    expect(r.posts[0].body).not.toMatch(/planted|privateInput|pageText|https:|fld_secret/);
    for (const [code, phrase] of [[0, 'connection'], [401, 'refused'], [403, 'refused'], [404, 'update'], [429, '2 minutes']] as const) {
      r.answer(code);
      expect((await submit()).message).toContain(phrase);
      expect((await r.view()).entries).toEqual(entries);
    }
    await r.add('new');
    expect((await submit()).message).toContain('changed');
    expect(r.posts).toHaveLength(6);
  });

  it('batches only new failures once across restarts and overlapping alarms', async () => {
    const r = await reports();
    expect((await r.view()).autoSubmit).toBe(false);
    await r.add('old');
    await r.tick(120_000);
    await r.toggle(true);
    await r.add('good', 'succeeded');
    await r.add('bad');
    await r.tick(0);
    r.restart();
    await r.tick(59_999);
    expect(r.posts).toHaveLength(0);
    await Promise.all([r.tick(1), r.tick(0)]);
    r.restart();
    await r.tick(120_000);
    await r.tick(120_000);
    expect(r.posts).toHaveLength(1);
    expect(JSON.parse(String(r.posts[0].body))).toMatchObject({trigger: 'auto', entries: [{id: 'bad'}]});
  });

  it('replays an unacknowledged batch after restart but not an accepted one', async () => {
    const r = await reports();
    await r.toggle(true);
    await r.add('pending');
    await r.tick(0);
    r.interrupt();
    void r.tick(60_000);
    await vi.waitFor(() => expect(r.posts).toHaveLength(1));
    r.restart();
    await r.tick(0);
    expect(r.posts[1].body).toBe(r.posts[0].body);
    r.restart();
    await r.tick(60_000);
    await r.tick(60_000);
    expect(r.posts).toHaveLength(2);
  });

  it('backs off across restarts to six hours, then resets after acceptance', async () => {
    const r = await reports();
    await r.toggle(true);
    await r.add('offline');
    await r.tick(0);
    r.answer(0);
    await r.tick(60_000);
    for (const minutes of [1, 2, 4, 8, 16, 32, 64, 128, 256, 360, 360]) {
      const before = r.posts.length;
      r.restart();
      await r.tick(minutes * 60_000 - 1);
      expect(r.posts).toHaveLength(before);
      await r.tick(1);
      expect(r.posts).toHaveLength(before + 1);
    }
    r.answer(202);
    await r.tick(360 * 60_000);
    const accepted = r.posts.length;
    await r.add('another');
    r.answer(500);
    await r.tick(0);
    await r.tick(60_000);
    await r.tick(60_000);
    expect(r.posts).toHaveLength(accepted + 2);
  });

  it('waits six hours immediately on a missing route', async () => {
    const r = await reports();
    await r.toggle(true);
    await r.add('missing');
    await r.tick(0);
    r.answer(404);
    await r.tick(60_000);
    r.restart();
    await r.tick(360 * 60_000 - 1);
    expect(r.posts).toHaveLength(1);
    await r.tick(1);
    expect(r.posts).toHaveLength(2);
  });

  it('does not resend a job when delivery updates its finish time', async () => {
    const r = await reports();
    await r.toggle(true);
    await r.add('same');
    await r.tick(0);
    await r.tick(60_000);
    await r.add('same');
    await r.tick(0);
    await r.tick(60_000);
    expect(r.posts).toHaveLength(1);
  });

  it('keeps the server retry delay over a restart', async () => {
    const r = await reports();
    await r.toggle(true);
    await r.add('bad');
    await r.tick(0);
    r.answer(429);
    await r.tick(60_000);
    r.restart();
    r.answer(202);
    await r.tick(119_999);
    expect(r.posts).toHaveLength(1);
    await r.tick(1);
    expect(r.posts).toHaveLength(2);
  });

  it.each(['off', 'sign out', 'revoked', 'other device'])('stops a pending batch on %s', async reason => {
    const r = await reports();
    await r.toggle(true);
    await r.add('bad');
    await r.tick(0);
    if (reason === 'off') await r.toggle(false);
    if (reason === 'sign out') await r.call('account.sign_out');
    if (reason === 'other device') r.account.held.device = {...DEVICE, device_token: 'different'};
    if (reason === 'revoked') r.revoke();
    await r.tick(120_000);
    expect(r.posts).toHaveLength(0);
    expect((await r.view()).autoSubmit).toBeFalsy();
  });
});
