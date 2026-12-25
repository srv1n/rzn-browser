import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RunOptions } from '../runner';
import { createFleetBoot } from './boot';
import { MemoryCatalogStorage, MemoryKeyValueStore, manifestContentHash } from './catalog';
import type { FleetResultPost, JobRunResult, JsonObject } from './contract';
import { fixtureRecipientBinding, JOB_RECORD_KEY, PENDING_RESULTS_KEY } from './jobs';
import { QUEUE_JOURNAL_KEY, type QueueJournal } from './queueJournal';

const { runWithStep } = vi.hoisted(() => ({
  runWithStep: vi.fn<(manifest: JsonObject, params: JsonObject, options: RunOptions) => Promise<JobRunResult>>(),
}));
vi.mock('../runner', () => ({runWithStep, brokerStepFunction: () => vi.fn()}));

const server = 'https://fleet.test';
const manifest = {id: 'fixture/read', system: 'reddit', params: {properties: {query: {kind: 'string'}}}, steps: []};
const success: JobRunResult = {version: 'rzn.run_result', workflow_id: manifest.id,
  run_id: 'fleet-cloud', status: 'succeeded', output: {value: 'answer'}};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  runWithStep.mockReset().mockResolvedValue(success);
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

async function fixture(sideEffects?: string[], single_delivery = true) {
  const session = new MemoryKeyValueStore();
  const kv = new MemoryKeyValueStore();
  await kv.set('sources.cloud', true);
  const catalog = new MemoryCatalogStorage();
  const pinned = {...manifest, ...(sideEffects && {side_effects: sideEffects.map(name => ({class: name}))})};
  const hash = await manifestContentHash(pinned);
  await catalog.putWorkflow({workflow_id: manifest.id, content_hash: hash, manifest: pinned});
  const job = {job_id: 'cloud', workflow_id: manifest.id, workflow_hash: hash,
    params: {query: 'needle'}, lane: 'mine', single_delivery,
    execution_deadline_seconds: 45, lease_expires_at_ms: Date.now() + 90_000};
  const owner = 'fleet:' + await fixtureRecipientBinding(server, 'first');
  const posts: FleetResultPost[] = [];
  let response = 200;
  const poll = vi.fn(async (): Promise<object> => ({device_status: 'active'}));
  const boot = (token = 'first') => createFleetBoot({
    session, kv, catalog, extensionVersion: 'test', localJobs: true,
    account: {
      getDeviceToken: async () => ({server_url: server, device_token: token, device_id: 'd', poll_interval_seconds: 30}),
      forgetDevice: async () => undefined, handleMessage: async () => ({success: true}),
    },
    fetch: async (url, init) => {
      if (String(url).endsWith('/poll')) return Response.json(await poll());
      expect(String(url)).toBe(server + '/v1/fleet/jobs/cloud/result');
      posts.push(JSON.parse(String(init?.body)));
      return Response.json({}, {status: response});
    },
    jobDispatch: vi.fn(),
  });
  return {session, kv, poll, catalog, job, owner, posts, boot, respond: (status: number) => {response = status;}};
}

async function waiting(ahead: Promise<unknown> = new Promise(() => {})) {
  const state = await fixture();
  const original = state.boot();
  const queue = original.queue!;
  await queue.ready;
  queue.submit({requester: 'local', jobId: 'first', site: 'reddit', account: 'a', payload: {}},
    () => ahead);
  await original.jobs!.onAssignments([state.job]);
  await vi.waitFor(async () => {
    const saved = await state.session.get<QueueJournal>(QUEUE_JOURNAL_KEY);
    expect(saved?.entries[0]).toMatchObject({requester: state.owner, reply: {status: 'queued'}});
  });
  expect(runWithStep).not.toHaveBeenCalled();
  return {...state, original};
}

it('restores a waiting single-delivery cloud job before later local work, without a catalog refetch', async () => {
  const {catalog, session, job, owner, posts, boot} = await waiting();
  await catalog.deleteWorkflow(job.workflow_id);
  await vi.advanceTimersByTimeAsync(10_000);
  const next = boot();
  const queue = next.queue!;
  const desktop = vi.fn();
  queue.setDurableExecutor(desktop);
  await queue.ready;
  expect(queue.waitingFleet(owner, job.job_id)?.params).toEqual(job.params);
  const later = vi.fn(async () => null);
  expect(queue.submit({requester: 'local', jobId: 'later', site: 'reddit', account: 'b', payload: {}}, later).status).toBe('queued');
  await next.jobs!.recover();
  await next.jobs!.idle();
  expect(desktop).not.toHaveBeenCalled();
  expect(runWithStep).toHaveBeenCalledOnce();
  expect(runWithStep.mock.calls[0][2].deadlineMs).toBeLessThanOrEqual(35_000);
  expect(later).toHaveBeenCalledOnce();
  expect(later.mock.invocationCallOrder[0]).toBeGreaterThan(runWithStep.mock.invocationCallOrder[0]);
  expect(posts).toMatchObject([{job_id: 'cloud', status: 'succeeded', run_result: success}]);
  expect(await session.get(JOB_RECORD_KEY)).toBeNull();
});

it('forwards fleet cancellation while waiting, before the blocking site becomes available', async () => {
  const {original, job, posts, owner} = await waiting();
  await original.jobs!.onCancellations([job.job_id]);
  expect(await original.queue!.statusDurable(owner, job.job_id)).toMatchObject({status: 'cancelled'});
  await original.jobs!.idle();
  expect(posts).toMatchObject([{job_id: 'cloud', status: 'cancelled'}]);
  expect(runWithStep).not.toHaveBeenCalled();
});

it('discards a restored waiting job when the device changed', async () => {
  const {boot, job, owner, posts} = await waiting();
  const next = boot('replacement');
  await next.jobs!.recover();
  expect(next.queue!.status(owner, job.job_id)).toMatchObject({status: 'cancelled'});
  expect(runWithStep).not.toHaveBeenCalled();
  expect(posts).toEqual([]);
});

it('never reruns a cloud job whose durable claim was running at restart', async () => {
  const {boot, job, posts} = await fixture();
  runWithStep.mockImplementation(() => new Promise(() => {}));
  await boot().jobs!.onAssignments([job]);
  await vi.waitFor(() => expect(runWithStep).toHaveBeenCalledOnce());
  await boot().jobs!.recover();
  expect(runWithStep).toHaveBeenCalledOnce();
  expect(posts).toMatchObject([{job_id: 'cloud', status: 'aborted',
    run_result: {failure_summary: {error_class: 'browser_unavailable'}}}]);
});

it('undeliverable_result_is_visible: a compact failure survives offline retry without the oversized output', async () => {
  const {boot, job, posts, session, respond} = await fixture();
  runWithStep.mockResolvedValue({...success, output: {text: 'X'.repeat(600_000)}});
  const worker = boot();
  respond(503);
  await worker.jobs!.onAssignments([job]);
  await worker.jobs!.idle();
  expect(posts).toMatchObject([{job_id: 'cloud', status: 'failed', run_result: {error: {code: 'delivery_quota'}}}]);
  expect(JSON.stringify(await session.get(PENDING_RESULTS_KEY))).not.toContain('X'.repeat(100));
  const activity = await worker.handleMessage({method: 'account.activity'}, {});
  expect(activity.result.entries[0]).toMatchObject({id: 'cloud', delivery: 'delivery_quota'});
  respond(200);
  await boot().jobs!.recover();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
});

it('still reports a delivery failure when session storage rejects the compact receipt', async () => {
  const {boot, job, posts, session} = await fixture();
  const set = session.set.bind(session);
  vi.spyOn(session, 'set').mockImplementation(async (key, value) => {
    if (key === PENDING_RESULTS_KEY) throw new Error('storage quota exceeded');
    await set(key, value);
  });
  const worker = boot();
  await worker.jobs!.onAssignments([job]);
  await worker.jobs!.idle();
  expect(posts).toMatchObject([{job_id: 'cloud', status: 'failed', run_result: {error: {code: 'delivery_quota'}}}]);
  expect(posts[0].run_result).not.toHaveProperty('output');
  const activity = await worker.handleMessage({method: 'account.activity'}, {});
  expect(activity.result.entries[0]).toMatchObject({id: 'cloud', delivery: 'delivery_quota'});
});

const setPaused = (boot: ReturnType<typeof createFleetBoot>, paused: boolean) =>
  boot.handleMessage({method: 'account.set_paused', params: {paused}}, {});

it('gives a waiting cloud job back when the browser is paused before its turn, and can take it again at once', async () => {
  let done!: () => void;
  const {original, job, posts, session, owner} = await waiting(new Promise<void>(resolve => { done = resolve; }));
  await setPaused(original, true);
  done();
  await original.jobs!.idle();
  expect(runWithStep).not.toHaveBeenCalled();
  expect(posts).toMatchObject([{job_id: 'cloud', status: 'aborted', error: 'tasks were paused before this one started',
    lease_expires_at_ms: job.lease_expires_at_ms, run_result: {failure_summary: {error_class: 'browser_unavailable'}}}]);
  expect(await session.get(JOB_RECORD_KEY)).toBeNull();
  expect(original.queue!.status(owner, 'cloud')).toBeNull();

  await setPaused(original, false);
  await original.jobs!.onAssignments([{...job, lease_expires_at_ms: Date.now() + 80_000}]);
  await original.jobs!.idle();
  expect(posts.slice(1)).toMatchObject([{job_id: 'cloud', status: 'succeeded'}]);
});

it('a restored waiting job is given back too when the browser is paused', async () => {
  const {original, boot, posts} = await waiting();
  await setPaused(original, true);
  const next = boot();
  await next.jobs!.recover();
  await next.jobs!.idle();
  expect(runWithStep).not.toHaveBeenCalled();
  expect(posts).toMatchObject([{job_id: 'cloud', status: 'aborted'}]);
});

it('a cloud job already running goes on after a pause', async () => {
  const {boot, job, posts} = await fixture();
  let finish!: () => void;
  runWithStep.mockImplementation(() => new Promise(resolve => { finish = () => resolve(success); }));
  const only = boot();
  await only.jobs!.onAssignments([job]);
  await vi.waitFor(() => expect(runWithStep).toHaveBeenCalledOnce());
  await setPaused(only, true);
  finish();
  await only.jobs!.idle();
  expect(posts).toMatchObject([{job_id: 'cloud', status: 'succeeded'}]);
});

/** The job starts, the worker dies, the next one reports it, and the server hands it out again. */
async function cutOffAndHandedBack(sideEffects?: string[], {single = false, after = 30_000} = {}) {
  const state = await fixture(sideEffects, single);
  runWithStep.mockImplementationOnce(() => new Promise(() => {}));
  await state.boot().jobs!.onAssignments([state.job]);
  await vi.waitFor(() => expect(runWithStep).toHaveBeenCalledOnce());
  const next = state.boot();
  await next.jobs!.recover();
  await vi.advanceTimersByTimeAsync(after);
  await next.jobs!.onAssignments([{...state.job, lease_expires_at_ms: Date.now() + 90_000}]);
  await next.jobs!.idle();
  return {...state, next};
}

it('a reading job cut off by a restart runs again when handed back, and returns its result', async () => {
  const {posts, next, job} = await cutOffAndHandedBack(['browser_state', 'network_access', 'auth', 'external_read']);
  expect(runWithStep).toHaveBeenCalledTimes(2);
  expect(posts).toMatchObject([{status: 'aborted'}, {job_id: 'cloud', status: 'succeeded', run_result: success}]);
  // Finished now: the same job once more is not a third run.
  await next.jobs!.onAssignments([{...job, lease_expires_at_ms: Date.now() + 80_000}]);
  await next.jobs!.idle();
  expect(runWithStep).toHaveBeenCalledTimes(2);
});

it('a job that may have written is not run again after a restart', async () => {
  const undeclared: Array<string[] | undefined> = [undefined, [], ['browser_state'], ['browser_state', 'network_access'],
    ['read_only', 'external_write'], ['read_only', 'file_write'], ['read_only', 'destructive'], ['destructive'], ['read_only', 'made_up']];
  const cases: Array<[string[] | undefined, boolean]> = [...undeclared.map((names): [string[] | undefined, boolean] => [names, false]), [['read_only'], true]];
  for (const [sideEffects, single] of cases) {
    runWithStep.mockClear();
    const {posts} = await cutOffAndHandedBack(sideEffects, {single});
    expect(runWithStep).toHaveBeenCalledOnce();
    expect(posts.map(post => post.status)).toEqual(['aborted', 'failed']);
  }
});

it('a finished job handed back is not run again, with or without a restart', async () => {
  for (const restart of [false, true]) {
    runWithStep.mockClear();
    const {boot, job} = await fixture(['read_only'], false);
    const first = boot();
    await first.jobs!.onAssignments([job]);
    await first.jobs!.idle();
    const next = restart ? boot() : first;
    await next.jobs!.recover();
    await next.jobs!.onAssignments([{...job, lease_expires_at_ms: Date.now() + 80_000}]);
    await next.jobs!.idle();
    expect(runWithStep).toHaveBeenCalledOnce();
  }
});

it('a job that arrives while the person is pausing, or switching Take workflows off, is given back as paused', async () => {
  for (const stop of ['pause', 'switch'] as const) {
    const {boot, job, posts, poll, kv} = await fixture();
    const only = boot();
    poll.mockImplementationOnce(async () => {
      if (stop === 'pause') await setPaused(only, true);
      else await kv.set('sources.cloud', false);
      return {device_status: 'active', jobs: [job]};
    });
    await only.client.checkIn();
    await only.jobs!.idle();
    expect(poll).toHaveBeenCalledOnce();
    expect(runWithStep).not.toHaveBeenCalled();
    expect(posts).toMatchObject([{job_id: 'cloud', status: 'aborted', lease_expires_at_ms: job.lease_expires_at_ms,
      run_result: {error: {code: 'tasks_paused'}, failure_summary: {error_class: 'browser_unavailable'}}}]);
  }
});

it('handed back later than two minutes, a cut-off read runs and a cut-off write does not', async () => {
  await cutOffAndHandedBack(['read_only'], {after: 3 * 60_000});
  expect(runWithStep).toHaveBeenCalledTimes(2);
  runWithStep.mockClear();
  const {posts} = await cutOffAndHandedBack(['external_write'], {after: 3 * 60_000});
  expect(runWithStep).toHaveBeenCalledOnce();
  expect(posts.slice(-1)).toMatchObject([{status: 'failed', error: 'job_conflict'}]);
});

it('a read that stops the worker twice is not run a third time', async () => {
  const {boot, job, posts} = await fixture(['read_only'], false);
  runWithStep.mockImplementation(() => new Promise(() => {}));
  for (let crash = 1; crash <= 3; crash++) {
    const worker = boot();
    await worker.jobs!.recover();
    await worker.jobs!.onAssignments([{...job, lease_expires_at_ms: Date.now() + 90_000}]);
    if (crash < 3) await vi.waitFor(() => expect(runWithStep).toHaveBeenCalledTimes(crash));
    else await worker.jobs!.idle();
  }
  expect(runWithStep).toHaveBeenCalledTimes(2);
  expect(posts.map(post => [post.status, post.error])).toEqual([
    ['aborted', 'extension restarted mid-run'], ['aborted', 'extension restarted mid-run'], ['failed', 'job_conflict']]);
});

it('a job given back whose answer was lost runs when it comes back with a new lease, a write too', async () => {
  let done!: () => void;
  const {original, job, posts, respond, session} = await waiting(new Promise<void>(resolve => { done = resolve; }));
  await setPaused(original, true);
  respond(503);
  done();
  await original.jobs!.idle();
  expect(Object.values((await session.get<object>(PENDING_RESULTS_KEY))!)).toHaveLength(1);
  respond(200);
  await setPaused(original, false);
  // The same lease: the give-back still stands.
  await original.jobs!.onAssignments([job]);
  await original.jobs!.idle();
  expect(runWithStep).not.toHaveBeenCalled();
  await original.jobs!.onAssignments([{...job, lease_expires_at_ms: job.lease_expires_at_ms + 60_000}]);
  await original.jobs!.idle();
  expect(runWithStep).toHaveBeenCalledOnce();
  expect(posts.map(post => post.status)).toEqual(['aborted', 'succeeded']);
  expect(posts[0]).not.toHaveProperty('may_run');
  expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
});

it('a restart report whose answer was lost lets a read run again, never a write', async () => {
  for (const [effect, runs, statuses] of [['read_only', 2, ['aborted', 'succeeded']], ['external_write', 1, ['aborted']]] as const) {
    runWithStep.mockReset().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(success);
    const {boot, job, respond, posts} = await fixture([effect], false);
    await boot().jobs!.onAssignments([job]);
    await vi.waitFor(() => expect(runWithStep).toHaveBeenCalledOnce());
    respond(503);
    const next = boot();
    await next.jobs!.recover();
    respond(200);
    await next.jobs!.onAssignments([{...job, lease_expires_at_ms: job.lease_expires_at_ms + 60_000}]);
    await next.jobs!.idle();
    expect(runWithStep).toHaveBeenCalledTimes(runs);
    expect(posts.map(post => post.status)).toEqual(statuses);
  }
});

it('a finished result not yet delivered keeps the job, whatever the lease', async () => {
  const {boot, job, respond, posts} = await fixture(['read_only'], false);
  const worker = boot();
  respond(503);
  await worker.jobs!.onAssignments([job]);
  await worker.jobs!.idle();
  respond(200);
  await worker.jobs!.onAssignments([{...job, lease_expires_at_ms: job.lease_expires_at_ms + 60_000}]);
  await worker.jobs!.idle();
  expect(runWithStep).toHaveBeenCalledOnce();
  await worker.jobs!.flushPending();
  expect(posts.map(post => post.status)).toEqual(['succeeded', 'succeeded']);
});
