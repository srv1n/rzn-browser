import { expect, it, vi } from 'vitest';
import { createFleetBoot, type FleetBootDeps } from './boot';
import { MemoryCatalogStorage, MemoryKeyValueStore, SITE_PAUSES_KEY } from './catalog';
import { fixtureRecipientBinding, JOB_RECORD_KEY, PENDING_RESULTS_KEY } from './jobs';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return {promise, resolve};
}

const assignment = {job_id: 'held-read', workflow_id: 'reddit/listing', workflow_hash: 'h',
  params: {}, lease_expires_at_ms: 90_000};
const result = {workflow_hash: 'h', result_hash: 'r', run_result: {
  version: 'rzn.run_result', run_id: assignment.job_id, workflow_id: assignment.workflow_id,
  status: 'succeeded', output: {items: ['private-pending-output']},
}};
const origin = 'https://fleet.example.test';
const own = {id: 'ext', url: 'chrome-extension://ext/dashboard.html'};

function setup(fetch: typeof globalThis.fetch, run: FleetBootDeps['wholeJob'] = async () => result, now = () => 1_000) {
  const kv = new MemoryKeyValueStore(), session = new MemoryKeyValueStore();
  const account = {
    device: {server_url: origin, device_token: 'first', device_id: 'd', poll_interval_seconds: 30},
    getDeviceToken: async () => ({...account.device}),
    forgetDevice: vi.fn(async () => {}),
    handleMessage: async (_message: any, sender: {id?: string}) => ({success: sender.id === own.id}),
  };
  const wholeJob = vi.fn(run);
  const boot = createFleetBoot({
    kv, session, account, now, fetch, wholeJob,
    catalog: new MemoryCatalogStorage(), extensionVersion: 'test',
    alarms: {create: vi.fn(), clear: vi.fn(), get: async () => undefined},
  });
  return {boot, jobs: boot.jobs!, wholeJob, account, kv, session};
}

it.each(['assignment', 'revocation'])('discards a stale %s when the account changes during a poll', async kind => {
  const sent = deferred(), respond = deferred();
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe(origin + '/v1/fleet/poll');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer first');
    sent.resolve();
    await respond.promise;
    return kind === 'assignment'
      ? Response.json({device_status: 'active', jobs: [assignment], sites_paused: [{system: 'reddit', reason: 'auth_wall'}]})
      : Response.json({code: 'device_revoked', message: 'secret-reflected-body'}, {status: 403});
  });
  const {boot, account, jobs, wholeJob, kv} = setup(fetch);
  const started = boot.start();
  await sent.promise;
  account.device = {...account.device, device_token: 'second', server_url: 'https://second.example.test'};
  respond.resolve();
  await started;
  await jobs.idle();
  expect(wholeJob).not.toHaveBeenCalled();
  expect(account.forgetDevice).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
  expect(await kv.get(SITE_PAUSES_KEY)).toBeUndefined();
  expect((await boot.client.getState()).status).toBe('idle');
});

it('checks the original poll binding again at admission, even for a same-origin switch', async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const {account, jobs, session, wholeJob} = setup(fetch);
  const prior = await fixtureRecipientBinding(origin, account.device.device_token);
  account.device.device_token = 'second';
  await jobs.onAssignments([assignment], prior);
  await jobs.idle();
  expect(wholeJob).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(await session.get(JOB_RECORD_KEY)).toBeUndefined();
});

it('a duplicate assignment cannot rerun or replace an undelivered result during a retry', async () => {
  const retry = deferred(), ack = deferred();
  const fetch = vi.fn(async () => {
    retry.resolve();
    await ack.promise;
    return Response.json({});
  }).mockResolvedValueOnce(new Response(null, {status: 503}));
  const {jobs, session, wholeJob} = setup(fetch);
  await jobs.onAssignments([assignment]);
  await jobs.idle();
  const held = JSON.stringify(await session.get(PENDING_RESULTS_KEY));
  expect(held).toContain('private-pending-output');
  const first = jobs.flushPending();
  await retry.promise;
  const second = jobs.flushPending();
  await jobs.onAssignments([assignment]);
  expect(JSON.stringify(await session.get(PENDING_RESULTS_KEY))).toBe(held);
  ack.resolve();
  await Promise.all([first, second, jobs.idle()]);
  expect(wholeJob).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
});

it('only authorized sign-out cancels a run and erases held results before remote revocation finishes', async () => {
  const started = deferred(), finish = deferred(), revoking = deferred(), revoked = deferred();
  let cancelled!: () => boolean;
  const fetch = vi.fn(async () => new Response(null, {status: 503}));
  const {boot, jobs, session, account} = setup(fetch, async (job, _, stopped) => {
    if (job.job_id === 'running') {
      cancelled = stopped;
      started.resolve();
      await finish.promise;
    }
    return result;
  });
  const handle = account.handleMessage;
  account.handleMessage = async (message, sender) => {
    if (message.method === 'account.sign_out' && sender.id === own.id) {
      revoking.resolve();
      await revoked.promise;
    }
    return handle(message, sender);
  };
  await jobs.onAssignments([assignment]);
  await jobs.idle();
  await jobs.onAssignments([{...assignment, job_id: 'running'}]);
  await started.promise;
  const signOut = {method: 'account.sign_out'};
  expect((await boot.handleMessage(signOut, {id: 'forged'})).success).toBe(false);
  expect(cancelled()).toBe(false);
  expect(JSON.stringify(await session.get(PENDING_RESULTS_KEY))).toContain('private-pending-output');
  const signingOut = boot.handleMessage(signOut, own);
  await revoking.promise;
  expect(cancelled()).toBe(true);
  expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
  expect(await session.get(JOB_RECORD_KEY)).toBeNull();
  finish.resolve();
  revoked.resolve();
  await Promise.all([signingOut, jobs.idle()]);
  expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
  expect(fetch).toHaveBeenCalledOnce();
});

it('a stale dashboard, another site or a repeated click cannot clear another account history', async () => {
  const {boot, jobs, account, session} = setup(async () => new Response(null, {status: 503}));
  await jobs.onAssignments([assignment]);
  await jobs.idle();
  const view = async () => (await boot.handleMessage({method: 'account.activity'}, own)).result;
  const initial = await view();
  expect(initial.entries).toHaveLength(1);
  const clear = {method: 'account.clear_activity', params: {nonce: initial.clearNonce}};
  expect((await boot.handleMessage(clear, {id: 'forged'})).success).toBe(false);
  account.device.device_token = 'different';
  expect((await boot.handleMessage(clear, own)).success).toBe(false);
  expect((await view()).entries).toEqual([]);
  account.device.device_token = 'first';
  const restored = await view();
  expect(restored.entries).toEqual(initial.entries);
  expect((await boot.handleMessage(clear, own)).success).toBe(false);
  clear.params.nonce = restored.clearNonce;
  expect((await boot.handleMessage(clear, own)).success).toBe(true);
  expect((await boot.handleMessage(clear, own)).success).toBe(false);
  expect((await view()).entries).toEqual([]);
  expect(JSON.stringify(await session.get(PENDING_RESULTS_KEY))).toContain('private-pending-output');
});

it('expires a held result without polling and preserves the original failure and duration', async () => {
  let now = 1000;
  const fetch = vi.fn(async () => new Response(null, {status: 503}));
  const {boot, jobs, session} = setup(fetch, async () => {
    now = 1250;
    return {...result, run_result: {...result.run_result, status: 'failed', error: {code: 'invalid_job'}}};
  }, () => now);
  const view = async () => (await boot.handleMessage({method: 'account.activity'}, own)).result.entries;
  await jobs.onAssignments([assignment]);
  await jobs.idle();
  expect(await view()).toMatchObject([{status: 'failed', delivery: 'delivery_pending', finished_at_ms: 1250}]);
  now = assignment.lease_expires_at_ms;
  expect(await boot.handleAlarm({name: 'rzn-whole-job-expiry'})).toBe(true);
  expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
  expect(await view()).toMatchObject([{status: 'failed', delivery: 'delivery_expired', finished_at_ms: 1250}]);
  expect(fetch).toHaveBeenCalledOnce();
});

it('bounds pending results by total UTF-8 bytes without evicting the first reply', async () => {
  const fetch = vi.fn(async () => new Response(null, {status: 503}));
  const {boot, jobs, session} = setup(fetch, async () => ({
    ...result, run_result: {...result.run_result, output: {items: ['é'.repeat(140_000)]}},
  }));
  for (const job_id of ['first', 'second']) {
    await jobs.onAssignments([{...assignment, job_id}]);
    await jobs.idle();
  }
  const held = await session.get<Record<string, {job_id: string}>>(PENDING_RESULTS_KEY);
  expect(Object.values(held ?? {}).map(entry => entry.job_id)).toEqual(['first', 'second']);
  expect(fetch).toHaveBeenLastCalledWith(origin + '/v1/fleet/jobs/second/result', expect.objectContaining({
    body: expect.stringContaining('delivery_quota'),
  }));
  const view = (await boot.handleMessage({method: 'account.activity'}, own)).result;
  expect(view.entries[0]).toMatchObject({id: 'second', delivery: 'delivery_quota'});
});

it('reports a full pending queue without evicting earlier results', async () => {
  const fetch = vi.fn(async () => new Response(null, {status: 503}));
  const {boot, jobs, session} = setup(fetch);
  for (let i = 1; i <= 9; i++) {
    await jobs.onAssignments([{...assignment, job_id: 'job_' + i}]);
    await jobs.idle();
  }
  const held = Object.values(await session.get<Record<string, any>>(PENDING_RESULTS_KEY) ?? {});
  expect(held.map(p => p.job_id)).toEqual(Array.from({length: 9}, (_, i) => 'job_' + (i + 1)));
  expect(held[8]).toMatchObject({status: 'failed', run_result: {error: {code: 'delivery_quota'}}});
  expect(fetch).toHaveBeenCalledTimes(9);
  const view = (await boot.handleMessage({method: 'account.activity'}, own)).result;
  expect(view.entries[0]).toMatchObject({id: 'job_9', status: 'succeeded', delivery: 'delivery_quota'});
});
