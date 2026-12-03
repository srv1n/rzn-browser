import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFleetBoot, installFleet, UPDATE_BADGE, UPDATE_NOTICE_KEY, type AccountApi } from './boot';
import { MemoryCatalogStorage, MemoryKeyValueStore } from './catalog';
import { CHECK_IN_ALARM, CHECK_IN_PERIOD_MINUTES, type AlarmsApi } from './client';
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

function setup(poll: Array<FleetPollResponse | { status: number; body: unknown }>, opts: { device?: typeof DEVICE | null; version?: string } = {}) {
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
    const runJob = vi.fn(async (_m: unknown, _p: unknown, o: any) => {
      await gate;
      return { version: 'rzn.run_result', run_id: o.runId, workflow_id: 'reddit/listing', status: 'succeeded' };
    });
    const boot = createFleetBoot({
      account: fakeAccount().api, kv: new MemoryKeyValueStore(), session: new MemoryKeyValueStore(), catalog,
      extensionVersion: '0.1.6', alarms: fakeAlarms().api, fetch: fetchFn, now: () => 1_000_000, runJob,
    });
    await boot.start();
    expect(calls[0].body.max_jobs).toBe(1);
    expect(runJob).toHaveBeenCalledWith(manifest, { limit: 5 }, expect.objectContaining({ runId: 'fleet-job_9' }));
    await boot.handleAlarm({ name: CHECK_IN_ALARM });
    const second = calls.filter((c) => c.path === '/v1/fleet/poll')[1].body;
    expect(second).toMatchObject({ max_jobs: 0, active_job_ids: ['job_9'] });
    release();
    await boot.jobs!.idle();
    expect(calls.filter((c) => c.path === '/v1/fleet/jobs/job_9/result')).toHaveLength(1);
  });

  it('without a runner the browser never asks for a job', async () => {
    const { boot, polls } = setup([{ device_status: 'active' }]);
    await boot.start();
    expect(polls[0].body.max_jobs).toBe(0);
    expect(boot.jobs).toBeNull();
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
