import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RunOptions } from '../runner';
import { createFleetBoot, JOBS_STATES } from './boot';
import { CHECK_IN_ALARM, STATE_KEY } from './client';
import { MemoryCatalogStorage, MemoryKeyValueStore, manifestContentHash } from './catalog';
import type { FleetResultPost, JobRunResult, JsonObject } from './contract';
import { fixtureRecipientBinding, JOB_RECORD_KEY, PENDING_RESULTS_KEY } from './jobs';
import { createJobGate } from './gate';
import { createSiteQueue } from './queue';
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

const realTimeout = globalThis.setTimeout;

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
  const answers: Promise<Response>[] = [];
  const poll = vi.fn(async (_asked?: {max_jobs: number}): Promise<object> => ({device_status: 'active'}));
  let device: string | undefined = 'd';
  const forgetDevice = vi.fn(async (id: string) => {
    // It takes a moment, in which a job already let in would start.
    await new Promise(resolve => realTimeout(resolve, 100));
    if (device !== id) return false;
    device = undefined;
    return true;
  });
  let changed: string | undefined;
  const boot = (token = 'first') => createFleetBoot({
    session, kv, catalog, extensionVersion: 'test', localJobs: true,
    account: {
      getDeviceToken: async () => device ? {server_url: server, device_token: changed ?? token, device_id: device, poll_interval_seconds: 30} : null,
      forgetDevice, handleMessage: async () => ({success: true}),
    },
    fetch: async (url, init) => {
      if (String(url).endsWith('/poll')) return Response.json(await poll(JSON.parse(String(init?.body))));
      // The catalog and its workflows never come.
      if (/\/catalog$|\/workflows\//.test(String(url))) return new Promise<Response>(() => {});
      expect(String(url)).toBe(server + '/v1/fleet/jobs/cloud/result');
      posts.push(JSON.parse(String(init?.body)));
      return answers.shift() ?? Response.json({}, {status: response});
    },
    jobDispatch: vi.fn(),
    alarms: {get: async () => ({}), create: () => undefined, clear: () => undefined},
  });
  return {session, kv, poll, answers, forgetDevice, endSession: () => { device = undefined; }, changeToken: (token: string) => { changed = token; }, catalog, job, owner, posts, boot, respond: (status: number) => {response = status;}};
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
  const {posts} = await cutOffAndHandedBack(['browser_state', 'network_access', 'auth', 'external_read']);
  expect(runWithStep).toHaveBeenCalledTimes(2);
  expect(posts).toMatchObject([{status: 'aborted'}, {job_id: 'cloud', status: 'succeeded', run_result: success}]);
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

it('a finished write handed back is not run again, with or without a restart', async () => {
  for (const restart of [false, true]) {
    runWithStep.mockClear();
    const {boot, job} = await fixture(['external_write'], false);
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
  expect(posts.slice(-1)).toMatchObject([{status: 'failed', error: expect.stringContaining('outcome_unknown')}]);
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
  const {boot, job, respond, posts, session} = await fixture(['read_only'], false);
  const worker = boot();
  respond(503);
  await worker.jobs!.onAssignments([job]);
  await worker.jobs!.idle();
  respond(200);
  await worker.jobs!.onAssignments([{...job, lease_expires_at_ms: job.lease_expires_at_ms + 60_000}]);
  await worker.jobs!.idle();
  expect(runWithStep).toHaveBeenCalledOnce();
  await worker.jobs!.flushPending();
  // Under the new lease: the server takes no result that names an earlier one.
  expect(posts).toMatchObject([{status: 'succeeded', lease_expires_at_ms: job.lease_expires_at_ms},
    {status: 'succeeded', lease_expires_at_ms: job.lease_expires_at_ms + 60_000}]);
  expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
});

it('a failed job whose answer was lost: its result is handed in again under the new lease, without a new run', async () => {
  for (const restart of [false, true]) for (const effect of ['read_only', 'external_write']) {
    runWithStep.mockReset().mockResolvedValueOnce({...success, status: 'failed', output: undefined}).mockResolvedValue(success);
    const {boot, job, respond, posts, session} = await fixture([effect], false);
    let worker = boot();
    respond(503);
    await worker.jobs!.onAssignments([job]);
    await worker.jobs!.idle();
    if (restart) { worker = boot(); await worker.jobs!.recover(); }
    respond(200);
    const lease = job.lease_expires_at_ms + 60_000;
    await worker.jobs!.onAssignments([{...job, lease_expires_at_ms: lease}]);
    await worker.jobs!.idle();
    await worker.jobs!.flushPending();
    expect(runWithStep, effect + restart).toHaveBeenCalledOnce();
    expect(posts[0], effect + restart).toMatchObject({status: 'failed', lease_expires_at_ms: job.lease_expires_at_ms});
    expect(posts.at(-1), effect + restart).toMatchObject({status: 'failed', lease_expires_at_ms: lease});
    expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
  }
});

it('a job whose worker died before the queue took it runs under a new lease although the report\'s answer was lost', async () => {
  for (const effect of ['read_only', 'external_write']) {
    runWithStep.mockReset().mockResolvedValue(success);
    const {boot, job, respond, posts, catalog} = await fixture([effect], false);
    const held = (await catalog.getWorkflow(manifest.id))!;
    await catalog.deleteWorkflow(manifest.id);
    // It waits for the workflow, and there the worker stops.
    await boot().jobs!.onAssignments([job]);
    respond(503);
    const next = boot();
    await next.jobs!.recover();
    expect(posts).toMatchObject([{status: 'aborted'}]);
    respond(200);
    await catalog.putWorkflow(held);
    await next.jobs!.onAssignments([{...job, lease_expires_at_ms: job.lease_expires_at_ms + 60_000}]);
    await next.jobs!.idle();
    expect(runWithStep, effect).toHaveBeenCalledOnce();
    expect(posts.at(-1), effect).toMatchObject({status: 'succeeded', lease_expires_at_ms: job.lease_expires_at_ms + 60_000});
  }
});

it('a pause gives an arriving job back although the catalog or its workflow never comes', async () => {
  const back = {job_id: 'cloud', status: 'aborted', run_result: {error: {code: 'tasks_paused'}}};
  // The pause lands during the check-in, and the answer also announces a new catalog.
  for (const known of [true, false]) {
    const {boot, job, posts, poll, catalog} = await fixture();
    if (!known) await catalog.deleteWorkflow(manifest.id);
    const only = boot();
    poll.mockImplementationOnce(async () => { await setPaused(only, true); return {device_status: 'active', catalog_changed: true, jobs: [job]}; });
    void only.client.checkIn();
    await vi.waitFor(() => expect(posts, String(known)).toMatchObject([back]));
    // The check-in ends too, or there would be no other.
    await vi.advanceTimersByTimeAsync(70_000);
    await only.client.checkIn();
    expect(poll).toHaveBeenCalledTimes(2);
  }
  // The pause lands while the job waits for its workflow.
  const {boot, job, posts, catalog} = await fixture();
  await catalog.deleteWorkflow(manifest.id);
  const only = boot();
  await only.jobs!.onAssignments([job]);
  await setPaused(only, true);
  await vi.advanceTimersByTimeAsync(30_000);
  await only.jobs!.idle();
  expect(posts).toMatchObject([back]);
  expect(Date.now()).toBeLessThan(job.lease_expires_at_ms);
  expect(runWithStep).not.toHaveBeenCalled();
});

it('a late answer to a give-back leaves the later run in Activity', async () => {
  let done!: () => void;
  const {original, job, respond, answers, kv, session} = await waiting(new Promise<void>(resolve => { done = resolve; }));
  await setPaused(original, true);
  respond(503);
  done();
  await original.jobs!.idle();
  let answer!: (response: Response) => void;
  answers.push(new Promise(resolve => { answer = resolve; }));
  const flush = original.jobs!.flushPending();
  await vi.waitFor(() => expect(answers).toHaveLength(0));
  respond(200);
  await setPaused(original, false);
  await original.jobs!.onAssignments([{...job, lease_expires_at_ms: job.lease_expires_at_ms + 60_000}]);
  await vi.waitFor(async () => expect(await kv.get('fleet.activity')).toMatchObject([{id: 'cloud', status: 'succeeded', delivery: 'delivered'}]));
  answer(Response.json({}));
  await flush;
  expect(await kv.get('fleet.activity')).toMatchObject([{id: 'cloud', status: 'succeeded', delivery: 'delivered'}]);
  expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
});

/** The job ends with `first`, and the server hands it out again `after` ms later under a newer lease. */
async function handedOutAgain(first: Partial<JobRunResult>, sideEffects?: string[], {single = false, restart = false, lease = 90_000, after = 30_000, browserRestart = false} = {}) {
  const state = await fixture(sideEffects, single);
  runWithStep.mockResolvedValueOnce({...success, ...first});
  let worker = state.boot();
  await worker.jobs!.onAssignments([state.job]);
  await worker.jobs!.idle();
  await vi.advanceTimersByTimeAsync(after);
  if (browserRestart) state.session.data.clear();
  if (restart || browserRestart) { worker = state.boot(); await worker.jobs!.recover(); }
  await worker.jobs!.onAssignments([{...state.job, lease_expires_at_ms: lease === 0 ? state.job.lease_expires_at_ms : Date.now() + lease}]);
  await worker.jobs!.idle();
  return state;
}

it('a read that failed runs again when the server hands it out again, also after a worker restart', async () => {
  for (const status of ['failed', 'timed_out'] as const) for (const restart of [false, true]) {
    runWithStep.mockReset().mockResolvedValue(success);
    const {posts} = await handedOutAgain({status, output: undefined}, ['auth', 'browser_state', 'read_only'], {restart});
    expect(runWithStep, status + restart).toHaveBeenCalledTimes(2);
    expect(posts, status + restart).toMatchObject([{job_id: 'cloud', status}, {job_id: 'cloud', status: 'succeeded', run_result: success}]);
  }
});

it('a write, a single delivery and the same lease do not run again', async () => {
  const cases: Array<Parameters<typeof handedOutAgain>> = [
    [{status: 'failed'}, ['read_only', 'external_write']], [{status: 'failed'}, ['browser_state']], [{status: 'failed'}, undefined],
    [{status: 'failed'}, ['read_only'], {single: true}], [{status: 'succeeded'}, ['read_only'], {lease: 0}], [{status: 'failed'}, ['read_only'], {lease: 0}],
  ];
  for (const args of cases) {
    runWithStep.mockReset().mockResolvedValue(success);
    await handedOutAgain(...args);
    expect(runWithStep, JSON.stringify(args)).toHaveBeenCalledOnce();
  }
});

/** What the check-in saves when the server removed this browser (`client.ts`). */
const removed = {status: 'stopped_revoked', reason: 'device revoked', failures: 0, nextAttemptMs: 0, revokedDevice: {id: 'd', origin: server}};

it('a browser the server removed starts no waiting job when the worker died before the removal was processed', async () => {
  for (const wake of ['start', 'alarm'] as const) {
    const {kv, boot, posts, job, owner, forgetDevice} = await waiting();
    await kv.set(STATE_KEY, removed);
    const next = boot();
    if (wake === 'start') await next.start();
    else await next.handleAlarm({name: CHECK_IN_ALARM});
    await next.jobs!.idle();
    expect(runWithStep, wake).not.toHaveBeenCalled();
    expect(forgetDevice, wake).toHaveBeenCalledWith('d', server);
    expect(next.queue!.status(owner, job.job_id), wake).toMatchObject({status: 'cancelled'});
    expect(await kv.get('sources.cloud'), wake).toBe(false);
    expect(posts, wake).toEqual([]);
    expect(next.jobsState().taking, wake).toBe(false);
  }
});

it('a job waiting for its site does not start once the session ended, the device changed, or cloud work stopped', async () => {
  type Waiting = Awaited<ReturnType<typeof waiting>>;
  const changes: Record<string, (state: Waiting) => unknown> = {
    'session ended': state => state.endSession(),
    'other device': state => state.changeToken('second'),
    'removed': state => state.kv.set(STATE_KEY, removed),
    'switched off': state => state.kv.set('sources.cloud', false),
    'nothing changed': () => undefined,
  };
  for (const [name, change] of Object.entries(changes)) {
    runWithStep.mockReset().mockResolvedValue(success);
    let done!: () => void;
    const state = await waiting(new Promise<void>(resolve => { done = resolve; }));
    await change(state);
    done();
    await state.original.jobs!.idle();
    expect(runWithStep, name).toHaveBeenCalledTimes(name === 'nothing changed' ? 1 : 0);
  }
});

it('a write whose result the server accepted never runs again, however late the lease and through restarts; a read does', async () => {
  const minutes = 60_000;
  for (const after of [3 * minutes, 7 * 60 * minutes, 47 * 60 * minutes]) for (const how of [{}, {restart: true}, {browserRestart: true}]) {
    for (const [first, effects] of [[{status: 'succeeded'}, ['external_write']], [{status: 'failed'}, ['external_write']]] as const) {
      runWithStep.mockReset().mockResolvedValue(success);
      const {posts} = await handedOutAgain(first, [...effects], {after, ...how});
      expect(posts[0], String(after)).toMatchObject({status: first.status});
      expect(runWithStep, JSON.stringify([after, how, first, effects])).toHaveBeenCalledOnce();
    }
    for (const status of ['succeeded', 'failed'] as const) {
      runWithStep.mockReset().mockResolvedValue(success);
      await handedOutAgain({status}, ['read_only'], {after, ...how});
      expect(runWithStep, status).toHaveBeenCalledTimes(2);
    }
  }
});

const newLease = <T extends object>(job: T, more: Partial<T> = {}) => ({...job, lease_expires_at_ms: Date.now() + 90_000, ...more});

it('a held result of another workflow revision, or of none it names, is never handed in: a read runs again, a write is a conflict', async () => {
  for (const held of ['other revision', 'no revision'] as const) for (const [effect, runs] of [['read_only', 2], ['external_write', 1]] as const) {
    const name = held + effect;
    runWithStep.mockReset().mockResolvedValueOnce({...success, output: {value: 'old'}}).mockResolvedValue({...success, output: {value: 'new'}});
    const {boot, job, respond, posts, session, catalog, kv} = await fixture([effect], false);
    const worker = boot();
    respond(503);
    await worker.jobs!.onAssignments([job]);
    await worker.jobs!.idle();
    let workflow_hash = job.workflow_hash;
    if (held === 'other revision') {
      const next = {...manifest, name: 'B', side_effects: [{class: effect}]};
      workflow_hash = await manifestContentHash(next);
      await catalog.putWorkflow({workflow_id: manifest.id, content_hash: workflow_hash, manifest: next});
    } else {
      const results = (await session.get<Record<string, {workflow_hash?: string}>>(PENDING_RESULTS_KEY))!;
      for (const result of Object.values(results)) delete result.workflow_hash;
      await session.set(PENDING_RESULTS_KEY, results);
    }
    respond(200);
    const again = newLease(job, {workflow_hash, lease_expires_at_ms: job.lease_expires_at_ms + 60_000});
    await worker.jobs!.onAssignments([again]);
    await worker.jobs!.idle();
    await worker.jobs!.flushPending();
    expect(runWithStep, name).toHaveBeenCalledTimes(runs);
    expect(posts, name).toHaveLength(2);
    expect(posts[1], name).toMatchObject({lease_expires_at_ms: job.lease_expires_at_ms + 60_000,
      ...(runs === 2 ? {status: 'succeeded', run_result: {output: {value: 'new'}}} : {status: 'failed', run_result: {error: {code: 'job_conflict'}}})});
    for (const post of posts) expect(post, name).not.toHaveProperty('workflow_hash');
    expect(JSON.stringify(posts[1]), name).not.toContain('old');
    expect(await session.get(PENDING_RESULTS_KEY), name).toEqual({});
    // Activity keeps what the write did.
    if (runs === 1) expect(await kv.get('fleet.activity'), name).toMatchObject([{id: 'cloud', status: 'succeeded', delivery: 'delivery_refused'}]);
  }
});

it('paused before anything ran: the answer is tasks_paused whatever clock ran out, and the job runs when it comes back', async () => {
  const cases = ['its workflow never comes', 'its site stays busy', 'the worker stops while the site is busy',
    'the worker stops before the queue has it', 'a reload while the site is busy'] as const;
  for (const name of cases) {
    runWithStep.mockReset().mockResolvedValue(success);
    let done!: () => void;
    const fetching = name === cases[0] || name === cases[3];
    const state: Awaited<ReturnType<typeof fixture>> & {original?: ReturnType<typeof createFleetBoot>} =
      fetching ? await fixture() : await waiting(new Promise<void>(resolve => { done = resolve; }));
    const {job, posts, catalog, boot} = state;
    let worker = state.original ?? boot();
    const held = (await catalog.getWorkflow(manifest.id))!;
    if (fetching) {
      await catalog.deleteWorkflow(manifest.id);
      await worker.jobs!.onAssignments([{...job, execution_deadline_seconds: 10}]);
    }
    await setPaused(worker, true);
    if (name === cases[4]) await worker.jobs!.interrupt();
    else if (name === cases[2] || name === cases[3]) {
      // The old worker is gone: only the clock goes on.
      vi.setSystemTime(Date.now() + 50_000);
      worker = boot();
      await worker.jobs!.recover();
    } else await vi.advanceTimersByTimeAsync(50_000);
    await worker.jobs!.idle();
    expect(Date.now(), name).toBeLessThan(job.lease_expires_at_ms);
    // A test cannot stop the old worker for good: it may answer once more, at any time, also as paused.
    const paused = {status: 'aborted', run_result: {error: {code: 'tasks_paused'}, failure_summary: {error_class: 'browser_unavailable'}}};
    expect(posts.length, name).toBeGreaterThan(0);
    for (const post of posts) expect(post, name).toMatchObject(paused);
    expect(runWithStep, name).not.toHaveBeenCalled();
    if (name !== cases[2]) done?.();
    await catalog.putWorkflow(held);
    await setPaused(worker, false);
    await worker.jobs!.onAssignments([newLease(job, {lease_expires_at_ms: Date.now() + 120_000})]);
    await worker.jobs!.idle();
    expect(posts.filter(post => post.status === 'succeeded'), name).toHaveLength(1);
    for (const post of posts) if (post.status !== 'succeeded') expect(post, name).toMatchObject(paused);
    expect(runWithStep, name).toHaveBeenCalledOnce();
  }
});

it('a write that already ran is never answered as paused, or the server would hand it to another browser', async () => {
  const {boot, job, posts} = await fixture(['external_write'], false);
  const worker = boot();
  await worker.jobs!.onAssignments([job]);
  await worker.jobs!.idle();
  await setPaused(worker, true);
  await worker.jobs!.onAssignments([newLease(job, {lease_expires_at_ms: Date.now() + 120_000})]);
  await worker.jobs!.idle();
  expect(posts).toMatchObject([{status: 'succeeded'}, {status: 'failed', error: 'job_conflict'}]);
  // Cut off while it ran, then paused: it may have written.
  runWithStep.mockReset().mockImplementation(() => new Promise(() => {}));
  const cut = await fixture(['external_write'], false);
  const first = cut.boot();
  await first.jobs!.onAssignments([cut.job]);
  await vi.waitFor(() => expect(runWithStep).toHaveBeenCalledOnce());
  await setPaused(first, true);
  await cut.boot().jobs!.recover();
  expect(cut.posts).toMatchObject([{status: 'aborted', run_result: {error: {code: 'extension_restarted'}}}]);
});

it('a result that never reached the server: a read runs again under the next lease, a write does not', async () => {
  for (const lost of ['extension reload', 'lease ran out', 'refused'] as const) for (const [effect, runs] of [['read_only', 2], ['external_write', 1]] as const) {
    const name = lost + effect;
    runWithStep.mockReset().mockResolvedValue(success);
    const {boot, job, respond, posts, session} = await fixture([effect], false);
    let worker = boot();
    respond(lost === 'refused' ? 409 : 503);
    await worker.jobs!.onAssignments([job]);
    await worker.jobs!.idle();
    expect(posts, name).toMatchObject([{status: 'succeeded'}]);
    if (lost === 'extension reload') {
      // Chrome clears session storage when the extension is reloaded or updated.
      session.data.clear();
      worker = boot();
      await worker.jobs!.recover();
    } else if (lost === 'lease ran out') {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await worker.handleAlarm({name: 'rzn-whole-job-expiry'});
    }
    respond(200);
    await worker.jobs!.onAssignments([newLease(job, {lease_expires_at_ms: Date.now() + 120_000})]);
    await worker.jobs!.idle();
    expect(runWithStep, name).toHaveBeenCalledTimes(runs);
    expect(posts[posts.length - 1], name).toMatchObject(runs === 2 ? {status: 'succeeded', run_result: success} : {status: 'failed', error: 'job_conflict'});
  }
});

it('an entry saved before reads were left out does not block a read, and still blocks a write', async () => {
  for (const [effect, runs] of [['read_only', 1], ['external_write', 0]] as const) {
    runWithStep.mockReset().mockResolvedValue(success);
    const {boot, job, kv, owner} = await fixture([effect], false);
    await kv.set('fleet.finishedJobs', {[JSON.stringify([owner, job.job_id])]: {until: Date.now() + 60 * 60_000, leaseMs: 1, again: false}});
    const worker = boot();
    await worker.jobs!.onAssignments([job]);
    await worker.jobs!.idle();
    expect(runWithStep, effect).toHaveBeenCalledTimes(runs);
  }
});

const MARKS = 'fleet.finishedJobs';
/** Chrome clears session storage when the extension is reloaded or updated. */
async function reloadAndHandOutAgain(state: Awaited<ReturnType<typeof fixture>>, after = 30_000) {
  state.session.data.clear();
  const next = state.boot();
  await next.jobs!.recover();
  // The clock alone: the timers of the first worker died with it.
  vi.setSystemTime(Date.now() + after);
  await next.jobs!.onAssignments([{...state.job, lease_expires_at_ms: Date.now() + 90_000}]);
  await next.jobs!.idle();
  return next;
}
const unknownOutcome = {status: 'failed', error: expect.stringContaining('outcome_unknown')};

it('a write cut off by an extension reload is not run again for 48 hours and says its outcome is unknown; a read runs again', async () => {
  for (const [effect, after, runs] of [['external_write', 30_000, 1], ['external_write', 47 * 3_600_000, 1], ['read_only', 30_000, 2]] as const) {
    runWithStep.mockReset().mockResolvedValue(success).mockImplementationOnce(() => new Promise(() => {}));
    const state = await fixture([effect], false);
    await state.boot().jobs!.onAssignments([state.job]);
    await vi.waitFor(() => expect(runWithStep).toHaveBeenCalledOnce());
    await reloadAndHandOutAgain(state, after);
    expect(runWithStep, effect).toHaveBeenCalledTimes(runs);
    expect(state.posts, effect).toMatchObject([runs === 2 ? {status: 'succeeded'} : unknownOutcome]);
  }
});

it('a write starts only once its mark is saved, and the mark holds nothing of the job but its id', async () => {
  const state = await fixture(['external_write'], false);
  const set = state.kv.set.bind(state.kv);
  let saved!: () => void;
  vi.spyOn(state.kv, 'set').mockImplementation(async (key, value) => {
    if (key === MARKS) await new Promise<void>(resolve => { saved = resolve; });
    return set(key, structuredClone(value));
  });
  await state.boot().jobs!.onAssignments([state.job]);
  await vi.waitFor(() => expect(saved).toBeTypeOf('function'));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(runWithStep).not.toHaveBeenCalled();
  saved();
  await vi.waitFor(() => expect(runWithStep).toHaveBeenCalledOnce());
  // Read before the run's end is saved: the mark of the start.
  expect(await state.kv.get(MARKS)).toEqual({[JSON.stringify([state.owner, 'cloud'])]: {until: expect.any(Number), begun: true}});
});

it('a reload between the saved mark and the first step: not run, outcome unknown', async () => {
  const state = await fixture(['external_write'], false);
  const set = state.kv.set.bind(state.kv);
  // The mark is on disk; the worker dies before it hears so.
  const spy = vi.spyOn(state.kv, 'set').mockImplementation(async (key, value) => {
    await set(key, structuredClone(value));
    if (key === MARKS) await new Promise(() => {});
  });
  await state.boot().jobs!.onAssignments([state.job]);
  await vi.waitFor(async () => expect(await state.kv.get(MARKS)).toBeDefined());
  spy.mockRestore();
  await reloadAndHandOutAgain(state);
  expect(runWithStep).not.toHaveBeenCalled();
  expect(state.posts).toMatchObject([unknownOutcome]);
});

it('a write whose mark cannot be saved does not start, is given back, and runs once storage works', async () => {
  const state = await fixture(['external_write'], false);
  const spy = vi.spyOn(state.kv, 'set').mockImplementation(async key => { if (key === MARKS) throw new Error('disk full'); });
  const worker = state.boot();
  await worker.jobs!.onAssignments([state.job]);
  await worker.jobs!.idle();
  expect(runWithStep).not.toHaveBeenCalled();
  expect(state.posts).toMatchObject([{status: 'aborted', run_result: {error: {code: 'tasks_paused'}}}]);
  spy.mockRestore();
  await worker.jobs!.onAssignments([{...state.job, lease_expires_at_ms: Date.now() + 120_000}]);
  await worker.jobs!.idle();
  expect(runWithStep).toHaveBeenCalledOnce();
  expect(state.posts[1]).toMatchObject({status: 'succeeded'});
});

it('a marked write given back before its first step keeps no mark and runs when it comes back', async () => {
  const state = await fixture(['external_write'], false);
  const worker = state.boot();
  const set = state.kv.set.bind(state.kv);
  // The person pauses while the mark is being saved: the last look before the start sees it.
  const spy = vi.spyOn(state.kv, 'set').mockImplementation(async (key, value) => {
    await set(key, structuredClone(value));
    if (key !== MARKS) return;
    spy.mockRestore();
    await setPaused(worker, true);
  });
  await worker.jobs!.onAssignments([state.job]);
  await worker.jobs!.idle();
  expect(runWithStep).not.toHaveBeenCalled();
  expect(state.posts).toMatchObject([{status: 'aborted', run_result: {error: {code: 'tasks_paused'}}}]);
  expect(await state.kv.get(MARKS)).toEqual({});
  await setPaused(worker, false);
  await reloadAndHandOutAgain(state);
  expect(runWithStep).toHaveBeenCalledOnce();
  expect(state.posts[1]).toMatchObject({status: 'succeeded'});
});

/** Holds each save of the marks until it is let go. */
function heldSaves(kv: MemoryKeyValueStore) {
  const saves: (() => void)[] = [];
  const set = kv.set.bind(kv);
  vi.spyOn(kv, 'set').mockImplementation(async (key, value) => {
    const copy = structuredClone(value);
    if (key === MARKS) await new Promise<void>(resolve => { saves.push(resolve); });
    return set(key, copy);
  });
  return saves;
}

it('two sites start a write together: whichever save is slower, both marks are on disk', async () => {
  const kv = new MemoryKeyValueStore(), session = new MemoryKeyValueStore();
  const saves = heldSaves(kv);
  const queue = createSiteQueue(createJobGate(session), kv, Date.now, {session});
  await queue.ready;
  const ran: string[] = [];
  const submit = (jobId: string, site: string) => queue.submitFleet({requester: 'fleet:d', jobId, site, account: 'a',
    job: {job_id: jobId, workflow_id: site + '/write', workflow_hash: 'a'.repeat(64), params: {}, options: {}, manifest: {id: site}} as any},
  {run: () => { ran.push(jobId); return new Promise(() => {}); }});
  await submit('one', 'reddit');
  await submit('two', 'x');
  // Both jobs got as far as their save.
  await new Promise(resolve => realTimeout(resolve, 50));
  // Let go the newest first, as a slow disk may.
  for (let i = 0; i < 4; i++) { saves.pop()?.(); await vi.advanceTimersByTimeAsync(10); }
  expect(ran.sort()).toEqual(['one', 'two']);
  expect(Object.keys((await kv.get<object>(MARKS))!)).toHaveLength(2);
});

it('cancelled, out of time or paused while the mark is saved: nothing ran, no mark stays, and the answer says which', async () => {
  const cases = {
    'cancelled by the person': [{status: 'cancelled'}],
    'out of time': [{status: 'timed_out'}],
    'the site paused': [{status: 'aborted', run_result: {error: {code: 'tasks_paused'}}}],
    'the person paused': [{status: 'aborted', run_result: {error: {code: 'tasks_paused'}}}],
    'cancelled and paused': [{status: 'cancelled'}],
  };
  for (const [name, answer] of Object.entries(cases)) {
    runWithStep.mockReset().mockResolvedValue(success);
    const state = await fixture(['external_write'], false);
    const saves = heldSaves(state.kv);
    const worker = state.boot();
    await worker.jobs!.onAssignments([state.job]);
    await vi.waitFor(() => expect(saves, name).toHaveLength(1));
    if (name.includes('person paused') || name.includes('and paused')) await setPaused(worker, true);
    if (name.startsWith('cancelled')) void worker.jobs!.onCancellations([state.job.job_id]);
    if (name === 'out of time') await vi.advanceTimersByTimeAsync(46_000);
    if (name === 'the site paused') worker.queue!.updatePauses([{system: 'reddit', until_ms: Date.now() + 60_000}] as any);
    for (let i = 0; i < 4; i++) { await vi.advanceTimersByTimeAsync(10); saves.pop()?.(); }
    await worker.jobs!.idle();
    expect(runWithStep, name).not.toHaveBeenCalled();
    expect(state.posts, name).toMatchObject(answer);
    expect(await state.kv.get(MARKS), name).toEqual({});
  }
});

it('while storage fails no job is asked for and the person sees why; jobs go on by themselves once it works', async () => {
  const state = await fixture(['external_write'], false);
  const worker = state.boot();
  await worker.ready;
  const set = state.kv.set.bind(state.kv);
  const spy = vi.spyOn(state.kv, 'set').mockImplementation(async (key, value) => { if (key === MARKS) throw new Error('disk full'); return set(key, value); });
  const checkIn = async () => { vi.setSystemTime(Date.now() + 30_000); await worker.handleAlarm({name: CHECK_IN_ALARM}); await worker.jobs!.idle(); };
  state.poll.mockResolvedValueOnce({device_status: 'active', jobs: [state.job]});
  await checkIn();
  expect(state.poll.mock.lastCall![0]).toMatchObject({max_jobs: 1});
  expect(state.posts).toMatchObject([{status: 'aborted', error: expect.stringContaining('storage'), run_result: {error: {code: 'tasks_paused'}}}]);
  await checkIn();
  await checkIn();
  expect(state.poll.mock.lastCall![0]).toMatchObject({max_jobs: 0});
  expect(worker.jobsState()).toEqual(JOBS_STATES.storage_failing);
  expect(state.posts).toHaveLength(1);
  spy.mockRestore();
  state.poll.mockResolvedValueOnce({device_status: 'active', jobs: [{...state.job, lease_expires_at_ms: Date.now() + 300_000}]});
  await checkIn();
  expect(state.poll.mock.lastCall![0]).toMatchObject({max_jobs: 1});
  expect(worker.jobsState()).toEqual(JOBS_STATES.taking);
  expect(runWithStep).toHaveBeenCalledOnce();
  expect(state.posts[1]).toMatchObject({status: 'succeeded'});
});
