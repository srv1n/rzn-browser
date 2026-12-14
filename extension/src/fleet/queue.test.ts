import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFleetBoot } from './boot';
import { MemoryCatalogStorage, MemoryKeyValueStore, saveSitePauses } from './catalog';
import type { FleetJobAssignment, FleetResultPost } from './contract';
import { createJobGate, localHolder } from './gate';
import { JOB_RECORD_KEY } from './jobs';
import { CHALLENGE_COOLDOWN_MS, createSiteQueue, MAX_QUEUE_WAIT_MS, QUEUE_ABORT_GRACE_MS, QUEUE_LIMIT } from './queue';
import { QUEUE_JOURNAL_KEY, type QueueJournal } from './queueJournal';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
afterEach(() => { vi.useRealTimers(); });

function request(jobId: string, site = 'example', wait = 60_000) {
  return {jobId, site, account: 'guest', payload: {job_id: jobId, params: {limit: 2}},
    deadlineMs: Date.now() + wait, requester: 'paired'};
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return {promise, resolve};
}

it('one_job_per_site_fair_order: independent sites advance while a paused site waits', async () => {
  const kv = new MemoryKeyValueStore();
  await saveSitePauses(kv, [{system: 'Paused', reason: 'site_challenge', until_ms: Date.now() + 500}]);
  const queue = createSiteQueue(createJobGate(kv), kv);
  const timeline: string[] = [];
  const first = deferred();
  const submit = (id: string, site: string) => queue.submit(request(id, site), async remaining => {
    timeline.push(id + ':' + remaining);
    if (id === 'a1') await first.promise;
    return id;
  });
  // Enqueue before the stored pause has been read.
  expect(submit('p1', 'paused').status).toBe('queued');
  await queue.ready;
  expect(submit('a1', 'a').status).toBe('running');
  for (const id of ['a2', 'a3', 'b1', 'b2', 'c1']) expect(submit(id, id[0]).status).toBe(id.endsWith('1') ? 'running' : 'queued');
  await vi.advanceTimersByTimeAsync(100);
  expect(timeline).toEqual(['a1:60000', 'b1:60000', 'c1:60000', 'b2:60000']);
  first.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(timeline).toEqual(['a1:60000', 'b1:60000', 'c1:60000', 'b2:60000', 'a2:59900', 'a3:59900']);
  await vi.advanceTimersByTimeAsync(400);
  expect(timeline[timeline.length - 1]).toBe('p1:59500');
});

it('cancel_queued_and_reconnect: only the paired caller can recover, deduplicate or cancel', async () => {
  const kv = new MemoryKeyValueStore();
  const gate = createJobGate(kv);
  const queue = createSiteQueue(gate, kv);
  await queue.ready;
  const held = gate.reserve('server:poll', Date.now() + 500)!;
  const run = vi.fn(async () => 'private result');
  const job = request('same');
  expect(queue.submit(job, run).status).toBe('queued');
  expect(queue.status('other', 'same')).toBeNull();
  expect(queue.cancel('other', 'same')).toBeNull();
  expect(queue.submit({...job, payload: {params: {limit: 2}, job_id: 'same'}}, run).status).toBe('queued');
  expect(queue.submit({...job, payload: {params: {limit: 3}}}, run).error_code).toBe('job_conflict');
  expect(queue.submit({...job, account: 'other'}, run).error_code).toBe('job_conflict');
  queue.submit(request('withdraw'), run);
  expect(queue.cancel('paired', 'withdraw')?.status).toBe('cancelled');
  queue.submit(request('late', 'example', 50), run);
  await vi.advanceTimersByTimeAsync(50);
  expect(queue.status('paired', 'late')?.status).toBe('expired');
  expect(run).not.toHaveBeenCalled();
  held.release();
  await vi.advanceTimersByTimeAsync(250);
  expect(queue.status('paired', 'same')).toEqual({job_id: 'same', status: 'succeeded', result: 'private result'});
  expect(queue.submit(job, run).result).toBe('private result');
  expect(queue.submit(request('withdraw'), run).status).toBe('cancelled');
  expect(queue.status('other', 'same')).toBeNull();
  expect(run).toHaveBeenCalledOnce();
});

it('reserves admission for another site while startup pauses are unknown', () => {
  const kv = new MemoryKeyValueStore();
  const queue = createSiteQueue(createJobGate(kv), kv);
  const run = vi.fn(async () => null);
  for (let i = 0; i < QUEUE_LIMIT - 1; ++i) expect(queue.submit(request(String(i)), run).status).toBe('queued');
  expect(queue.submit(request('extra'), run).status).toBe('backpressure');
  expect(queue.submit(request('different', 'other'), run).status).toBe('queued');
});

it('applies backpressure without accepting more work or evicting a live job', async () => {
  const kv = new MemoryKeyValueStore();
  const queue = createSiteQueue(createJobGate(kv), kv);
  await queue.ready;
  queue.updatePauses([{system: 'example', reason: 'auth_wall', until_ms: null}]);
  const run = vi.fn(async () => null);
  for (let i = 0; i < QUEUE_LIMIT - 1; ++i) expect(queue.submit(request(String(i)), run).status).toBe('queued');
  expect(queue.submit(request('extra'), run).status).toBe('backpressure');
  expect(queue.status('paired', 'extra')).toBeNull();
  expect(queue.submit(request('0'), run).status).toBe('queued');
  queue.cancel('paired', '0');
  expect(queue.submit(request('extra'), run).status).toBe('queued');
  expect(queue.canPoll()).toBe(true);
  expect(queue.submit(request('runnable', 'other'), run).status).toBe('running');
  expect(queue.canPoll()).toBe(false);
  expect(queue.submit(request('overflow', 'other'), run).status).toBe('backpressure');
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledOnce();
  expect(queue.canPoll()).toBe(true);
});

it('a stale callback cannot release the next reservation or overwrite its own expiry', async () => {
  const kv = new MemoryKeyValueStore();
  const gate = createJobGate(kv);
  const queue = createSiteQueue(gate, kv);
  await queue.ready;
  const old = deferred(), next = deferred();
  let fenced!: () => boolean;
  queue.submit(request('old', 'site', 50), async (_, cancelled) => {
    fenced = cancelled;
    await old.promise;
  });
  const startNext = vi.fn(() => next.promise);
  queue.submit(request('next', 'site'), startNext);
  await vi.advanceTimersByTimeAsync(50);
  expect(fenced()).toBe(true);
  expect(queue.status('paired', 'old')?.status).toBe('expired');
  expect(queue.status('paired', 'next')?.status).toBe('queued');
  expect(queue.available()).toBe(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(startNext).not.toHaveBeenCalled();
  old.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(startNext).toHaveBeenCalledOnce();
  expect(queue.status('paired', 'next')?.status).toBe('running');
  gate.release(localHolder('queue'));
  expect(gate.acquire(localHolder('queue'), Date.now() + 1).ok).toBe(false);
  expect(gate.current()?.holder).toBe(localHolder('queue'));
  expect(queue.status('paired', 'old')?.status).toBe('expired');
  next.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(gate.current()).toBeNull();
});

it('challenge_and_pause_respected: keeps a challenge cooldown across restart and never shortens it to meet a caller deadline', async () => {
  const kv = new MemoryKeyValueStore();
  const first = createSiteQueue(createJobGate(kv), kv);
  await first.ready;
  first.submit(request('challenge'), async () => ({run_result: {error: {code: 'site_challenge'}}}));
  await vi.advanceTimersByTimeAsync(0);
  const next = createSiteQueue(createJobGate(kv), kv);
  await next.ready;
  expect(CHALLENGE_COOLDOWN_MS).toBe(15 * 60_000);
  next.updatePauses([{system:'paused', reason:'site_challenge', until_ms:Date.now() + 500}]);
  const other = vi.fn(async () => null);
  expect(next.submit(request('outside','other'), other).status).toBe('running');
  expect(next.submit(request('cloud','paused'), other).status).toBe('queued');
  await vi.advanceTimersByTimeAsync(0);
  expect(other).toHaveBeenCalledOnce();
  const run = vi.fn(async () => null);
  next.submit(request('expires'), run);
  await vi.advanceTimersByTimeAsync(CHALLENGE_COOLDOWN_MS - 1);
  expect(run).not.toHaveBeenCalled();
  expect(other).toHaveBeenCalledTimes(2);
  expect(next.submit(request('allowed'), run).status).toBe('queued');
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledOnce();
});

it('site_queue_and_poll_race: a lost slot gives back a safe read; concurrent offers reserve once before storage', async () => {
  const session = new MemoryKeyValueStore();
  const parallel = deferred(), polling = deferred(), reply = deferred(), local = deferred(), remote = deferred();
  const capacities: number[] = [];
  const posts: FleetResultPost[] = [];
  const job = (job_id: string): FleetJobAssignment => ({job_id, workflow_id: 'fixture/list', workflow_hash: 'h',
    lane: 'mine', params: {}, lease_expires_at_ms: Date.now() + 30_000});
  const runs: string[] = [];
  const boot = createFleetBoot({
    session, kv: new MemoryKeyValueStore(), catalog: new MemoryCatalogStorage(), extensionVersion: 'test',
    account: {
      getDeviceToken: async () => ({server_url: 'https://fleet.example.test', device_id: 'd', device_token: 'fld', poll_interval_seconds: 45}),
      forgetDevice: async () => undefined,
      handleMessage: async () => ({success: true}),
    },
    runJob: async () => { throw new Error('unexpected fallback'); },
    wholeJob: async assignment => {
      runs.push(assignment.job_id);
      if (assignment.job_id === 'parallel') await parallel.promise; else await remote.promise;
      return {workflow_hash: 'h', result_hash: 'r', run_result: {
        version: 'rzn.run_result', run_id: assignment.job_id, workflow_id: assignment.workflow_id, status: 'succeeded',
      }};
    },
    canGiveBack: async assignment => assignment.workflow_id === 'fixture/list' && !assignment.single_delivery,
    fetch: (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (url.endsWith('/poll')) {
        capacities.push(body.max_jobs);
        polling.resolve();
        await reply.promise;
        return Response.json({device_status: 'active', jobs: capacities.length === 1 ? [job('lost')] : []});
      }
      posts.push(body);
      return Response.json({});
    }) as typeof fetch,
  });
  const poll = boot.client.checkIn();
  await polling.promise;
  expect(boot.queue!.submit(request('cli', 'fixture'), () => local.promise).status).toBe('running');
  reply.resolve();
  await poll;
  expect(posts[0]).toMatchObject({job_id: 'lost', status: 'aborted',
    run_result: {failure_summary: {error_class: 'browser_unavailable'}}});
  expect(boot.gate.current()?.holder).toBe(localHolder('queue'));
  await boot.client.checkIn();
  expect(await session.get(JOB_RECORD_KEY)).toBeUndefined();
  expect(capacities).toEqual([1, 1]);
  await boot.jobs!.onAssignments([{...job('parallel'), workflow_id: 'other/list'}]);
  await vi.waitFor(() => expect(runs).toEqual(['parallel']));
  expect(boot.queue!.status('paired', 'cli')?.status).toBe('running');
  await boot.client.checkIn();
  expect(capacities).toEqual([1, 1, 0]);
  parallel.resolve();
  await boot.jobs!.idle();
  expect(posts.at(-1)).toMatchObject({job_id: 'parallel', status: 'succeeded'});
  expect(boot.queue!.status('paired', 'cli')?.status).toBe('running');
  expect(await session.get(JOB_RECORD_KEY)).toBeNull();
  local.resolve();
  await vi.advanceTimersByTimeAsync(0);
  await boot.jobs!.onAssignments([{...job('write'), single_delivery: true}]);
  expect(await session.get(JOB_RECORD_KEY)).toBeNull();
  expect(runs).toEqual(['parallel']);
  await Promise.all([boot.jobs!.onAssignments([job('one')]), boot.jobs!.onAssignments([job('two')])]);
  expect(boot.gate.current()?.holder).toBe('server:one');
  expect(await session.get(JOB_RECORD_KEY)).toMatchObject({job_id: 'one'});
  expect(runs).toEqual(['parallel', 'one']);
  remote.resolve();
  await boot.jobs!.idle();
  expect(posts.map(post => [post.job_id, post.status])).toEqual([['lost', 'aborted'], ['parallel', 'succeeded'], ['two', 'aborted'], ['one', 'succeeded']]);
  expect(boot.gate.current()).toBeNull();
});

it('queued_local_waits_no_busy: Reddit and LinkedIn overlap, Reddit aliases never overlap', async () => {
  const kv = new MemoryKeyValueStore();
  const gate = createJobGate(kv);
  const queue = createSiteQueue(gate, kv);
  await queue.ready;
  const first = deferred(), second = deferred();
  const order: string[] = [];
  queue.submit(request('r1', 'reddit'), async () => { order.push('r1'); await first.promise; });
  queue.submit({...request('r2', 'https://old.reddit.com/r/test'), account: 'second-account'}, async () => { order.push('r2'); });
  queue.submit(request('l1', 'linkedin'), async () => { order.push('l1'); await second.promise; });
  await vi.advanceTimersByTimeAsync(1);
  expect(order).toEqual(['r1', 'l1']);
  expect(gate.reserve('server:other', Date.now() + 100, 'www.reddit.com')).toBeNull();
  expect(queue.status('paired', 'r2')?.status).toBe('queued');
  first.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(order).toEqual(['r1', 'l1', 'r2']);
  expect(queue.status('paired', 'l1')?.status).toBe('running');
  second.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(queue.available()).toBe(true);
});

const workflowHash = 'a'.repeat(64);
function durableRequest(jobId: string, site = 'reddit', wait = 60_000) {
  const {payload: _, ...base} = request(jobId, site, wait);
  return {...base, job: {job_id: jobId, workflow_id: 'fixture/read', workflow_hash: workflowHash,
    params: {}, options: {}, manifest: {id: 'fixture/read', system: 'reddit'}}};
}

it('writes admission and running before acknowledging work or calling the runner', async () => {
  const session = new MemoryKeyValueStore();
  const queue = createSiteQueue(createJobGate(session), new MemoryKeyValueStore(), Date.now, {session});
  await queue.ready;
  const write = session.set.bind(session);
  const admissions = deferred(), admitting = deferred(), starts = deferred(), starting = deferred();
  session.set = async (key, value) => {
    if (key === QUEUE_JOURNAL_KEY) {
      const row = (value as QueueJournal).entries[0];
      if (row?.reply.status === 'queued') { admitting.resolve(); await admissions.promise; }
      if (row?.reply.status === 'running') { starting.resolve(); await starts.promise; }
    }
    await write(key, value);
  };
  const run = vi.fn(async () => 'done');
  const reply = vi.fn();
  const submitted = queue.submitDurable(durableRequest('pinned'), {run}).then(reply);
  await admitting.promise;
  expect(reply).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  admissions.resolve();
  await starting.promise;
  await submitted;
  expect(reply).toHaveBeenCalledWith({job_id: 'pinned', status: 'queued'});
  expect(run).not.toHaveBeenCalled();
  starts.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledOnce();
  expect(await queue.statusDurable('paired', 'pinned')).toMatchObject({status: 'succeeded', result: 'done'});
  const persisted = await session.get<QueueJournal>(QUEUE_JOURNAL_KEY);
  expect(persisted?.entries[0].reply).toEqual({job_id: 'pinned', status: 'succeeded', error_code: 'result_unavailable'});
  expect(persisted?.manifests).toEqual({});
});

it('restores queue identity, interrupts the old owner and resumes waiting jobs in their original order', async () => {
  const storage = new MemoryKeyValueStore(), session = new MemoryKeyValueStore();
  const oldGate = createJobGate(session);
  const old = createSiteQueue(oldGate, storage, Date.now, {session});
  const first = deferred();
  const run = vi.fn(() => first.promise);
  await old.submitDurable(durableRequest('old'), {run});
  expect(await old.statusDurable('paired', 'old')).toMatchObject({status: 'running'});
  for (const id of ['next', 'last', 'cancel']) await old.submitDurable(durableRequest(id), {run});
  const journal = await session.get<QueueJournal>(QUEUE_JOURNAL_KEY);
  expect(Object.keys(journal?.manifests ?? {})).toEqual([workflowHash]);
  expect(journal?.entries.map(row => [row.reply.job_id, row.reply.status, !!row.job])).toEqual([
    ['old', 'running', false], ['next', 'queued', true], ['last', 'queued', true], ['cancel', 'queued', true],
  ]);

  const gate = createJobGate(session);
  const queue = createSiteQueue(gate, storage, Date.now, {session});
  expect(await queue.queueId()).toBe(await old.queueId());
  expect(gate.current()).toBeNull();
  expect(await queue.statusDurable('paired', 'old')).toEqual({job_id: 'old', status: 'interrupted'});
  expect(await queue.statusDurable('other', 'next')).toBeNull();
  expect(await queue.cancelDurable('paired', 'cancel')).toMatchObject({status: 'cancelled'});

  const replayed: string[] = [];
  queue.setDurableExecutor((requester, job) => ({run: async () => {
    expect(requester).toBe('paired');
    expect(job.manifest?.id).toBe('fixture/read');
    replayed.push(job.job_id);
    return job.job_id;
  }}));
  await vi.advanceTimersByTimeAsync(0);
  expect(replayed).toEqual(['next', 'last']);
  expect(await queue.statusDurable('paired', 'last')).toMatchObject({status: 'succeeded', result: 'last'});
  expect(run).toHaveBeenCalledOnce();
});

it('ends queue waiting at the cap without shortening a running job deadline', async () => {
  const kv = new MemoryKeyValueStore();
  const queue = createSiteQueue(createJobGate(kv), kv);
  await queue.ready;
  queue.updatePauses([{system: 'reddit', reason: 'auth_wall', until_ms: null}]);
  const never = vi.fn(async () => null);
  queue.submit(request('paused', 'reddit', MAX_QUEUE_WAIT_MS + 60_000), never);
  const live = deferred();
  const run = vi.fn(() => live.promise);
  expect(queue.submit(request('over-wait', 'linkedin', MAX_QUEUE_WAIT_MS + 60_000), run).status).toBe('running');
  await vi.advanceTimersByTimeAsync(MAX_QUEUE_WAIT_MS);
  expect(queue.status('paired', 'paused')).toMatchObject({status: 'backpressure'});
  expect(queue.status('paired', 'over-wait')).toMatchObject({status: 'running'});
  expect(never).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledOnce();
  live.resolve();
  await vi.advanceTimersByTimeAsync(0);
});

it('deadline_aborts_and_frees_slot: releases a hung deadline only after the grace and a confirmed fence', async () => {
  const kv = new MemoryKeyValueStore();
  const queue = createSiteQueue(createJobGate(kv), kv, Date.now, {session: kv});
  const old = deferred(), next = deferred(), confirming = deferred();
  let cancelled = () => false;
  const abort = vi.fn(async () => { await confirming.promise; return true; });
  await queue.submitDurable(durableRequest('hung', 'reddit', 50), {
    run: async (_, isCancelled) => { cancelled = isCancelled; await old.promise; }, abort,
  });
  const startNext = vi.fn(() => next.promise);
  await queue.submitDurable(durableRequest('next'), {run: startNext});
  await vi.advanceTimersByTimeAsync(50);
  expect(cancelled()).toBe(true);
  expect(await queue.statusDurable('paired', 'hung')).toMatchObject({status: 'expired'});
  await vi.advanceTimersByTimeAsync(QUEUE_ABORT_GRACE_MS - 1);
  expect(abort).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(abort).toHaveBeenCalledOnce();
  expect(startNext).not.toHaveBeenCalled();
  confirming.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(startNext).toHaveBeenCalledOnce();
  old.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(await queue.statusDurable('paired', 'next')).toMatchObject({status: 'running'});
  expect(await queue.statusDurable('paired', 'hung')).toMatchObject({status: 'expired'});
  next.resolve();
  await vi.advanceTimersByTimeAsync(0);
});

it('fails closed when session storage rejects a running checkpoint', async () => {
  const session = new MemoryKeyValueStore();
  const gate = createJobGate(session);
  const queue = createSiteQueue(gate, new MemoryKeyValueStore(), Date.now, {session});
  await queue.ready;
  const write = session.set.bind(session);
  session.set = async (key, snapshot) => {
    if (key === QUEUE_JOURNAL_KEY && (snapshot as QueueJournal).entries.some(row => row.reply.status === 'running')) {
      throw new Error('session storage rejected checkpoint');
    }
    await write(key, snapshot);
  };
  const run = vi.fn(async () => 'untouched');
  await queue.submitDurable(durableRequest('uncommitted'), {run});
  await expect(queue.statusDurable('paired', 'uncommitted')).resolves.toMatchObject({
    status: 'failed', error_code: 'queue_unavailable',
  });
  expect(run).not.toHaveBeenCalled();
  expect(gate.current()).toBeNull();
  // A replacement worker still sees the safely admitted queued record.
  expect((await session.get<QueueJournal>(QUEUE_JOURNAL_KEY))?.entries[0].reply.status).toBe('queued');
});
