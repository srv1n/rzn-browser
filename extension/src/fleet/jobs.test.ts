import { describe, expect, it, vi } from 'vitest';
import { MemoryCatalogStorage, MemoryKeyValueStore, manifestContentHash } from './catalog';
import type { FleetJobAssignment, FleetResultPost, RunResultLike } from './contract';
import {
  JOB_RECORD_KEY,
  KEEPALIVE_MS,
  PENDING_RESULTS_KEY,
  classifyError,
  createJobRunner,
  fingerprint,
  interruptedPost,
  loadJobManifest,
  type JobRunnerDeps,
} from './jobs';

const SERVER = 'https://fleet.example.test';
const LISTING = { schema_version: 'rzn.workflow_manifest', id: 'reddit/listing', system: 'reddit', steps: [] };

function job(extra: Partial<FleetJobAssignment> = {}): FleetJobAssignment {
  return {
    job_id: 'job_1',
    workflow_id: 'reddit/listing',
    workflow_hash: 'sha256:abc',
    params: { subreddit: 'NewParents', expect_account: 'alice' },
    lease_expires_at_ms: 2_000_000,
    execution_deadline_seconds: 120,
    ...extra,
  };
}

const succeeded = (runId: string): RunResultLike => ({
  version: 'rzn.run_result',
  run_id: runId,
  workflow_id: 'reddit/listing',
  status: 'succeeded',
  output: { type: 'rzn.items/v2', items: [{ key: 'reddit:thread:aaa111' }] },
});

/** A result server: answers each post with the next status (the last repeats). */
function resultServer(statuses: Array<number | Error> = [200]) {
  const posts: Array<{ path: string; auth: string | null; body: FleetResultPost }> = [];
  let i = 0;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const next = statuses[Math.min(i++, statuses.length - 1)];
    posts.push({ path: new URL(String(input)).pathname, auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) });
    if (next instanceof Error) throw next;
    const body = next === 409 ? { error: { code: 'job_not_claimed_by_device', message: 'gone' } } : { ok: true, job_status: 'succeeded' };
    return new Response(JSON.stringify(body), { status: next });
  }) as typeof fetch;
  return { fetchFn, posts };
}

function setup(extra: Partial<JobRunnerDeps> = {}, statuses?: Array<number | Error>) {
  const server = resultServer(statuses);
  const session = new MemoryKeyValueStore();
  const clock = { t: 1_000_000 };
  const runs: Array<{ assignment: FleetJobAssignment; deadline: number }> = [];
  const runner = createJobRunner({
    session,
    getCredentials: async () => ({origin: SERVER, token: 'fld_token'}),
    wholeJob: async (assignment, deadline) => {
      runs.push({assignment, deadline});
      return {run_result: succeeded('fleet-' + assignment.job_id)};
    },
    fetch: server.fetchFn,
    now: () => clock.t,
    ...extra,
  });
  return { runner, server, session, clock, runs };
}

describe('result hook for the failure notice', () => {
  it('keeps the same finish time when the activity hook takes time', async () => {
    let finished = 0;
    const { runner, server, clock } = setup({
      onResult: (_id, _status, done) => {
        finished = done.finished_at_ms;
        clock.t += 100;
      },
    });
    await runner.onAssignments([job()]);
    await runner.idle();
    expect(server.posts[0].body.finished_at_ms).toBe(finished);
  });

  it('reports the workflow and terminal status of each finished job, and a throwing hook breaks nothing', async () => {
    const seen: Array<[string, string]> = [];
    const { runner, server } = setup({
      onResult: (id, status) => {
        seen.push([id, status]);
        throw new Error('hook broke');
      },
      wholeJob: async assignment => ({run_result: {...succeeded('fleet-' + assignment.job_id), status: 'failed', error: {code: 'x', message: 'y'}}}),
    });
    await runner.onAssignments([job()]);
    await runner.idle();
    expect(seen).toEqual([['reddit/listing', 'failed']]);
    expect(server.posts).toHaveLength(1);
  });
});

describe('A1: claim, run, post', () => {
  it('records the job, runs the manifest with the params and deadline, posts the helper-shaped result', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { runner, server, session, runs } = setup({
      wholeJob: async (assignment, deadline) => {
        runs.push({assignment, deadline});
        await gate;
        return {run_result: succeeded('fleet-' + assignment.job_id)};
      },
    });
    await runner.onAssignments([job()]);
    expect(await session.get(JOB_RECORD_KEY)).toMatchObject({
      job_id: 'job_1',
      workflow_id: 'reddit/listing',
      workflow_hash: 'sha256:abc',
      lease_expires_at_ms: 2_000_000,
      started_at_ms: 1_000_000,
    });
    expect(runner.activeJobIds()).toEqual(['job_1']);
    expect(runner.isRunning()).toBe(true);

    release();
    await runner.idle();
    expect(runs).toEqual([{assignment: job(), deadline: 120_000}]);
    expect(server.posts).toHaveLength(1);
    const [post] = server.posts;
    expect(post.path).toBe('/v1/fleet/jobs/job_1/result');
    expect(post.auth).toBe('Bearer fld_token');
    expect(Object.keys(post.body)).toEqual(['job_id', 'status', 'run_result', 'error', 'started_at_ms', 'finished_at_ms', 'lease_expires_at_ms']);
    expect(post.body).toMatchObject({ job_id: 'job_1', status: 'succeeded', error: null, lease_expires_at_ms: 2_000_000 });
    expect(post.body.run_result.output).toMatchObject({ type: 'rzn.items/v2' });
    expect(await session.get(JOB_RECORD_KEY)).toBeNull();
    expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
    expect(runner.activeJobIds()).toEqual([]);
  });

  it('takes one job at a time', async () => {
    const wholeJob = vi.fn(async () => new Promise<never>(() => {}));
    const {runner} = setup({wholeJob});
    await Promise.all([runner.onAssignments([job(), job({job_id: 'job_2'})]),
      runner.onAssignments([job({job_id: 'job_3'})])]);
    await vi.waitFor(() => expect(wholeJob).toHaveBeenCalledOnce());
    expect(runner.activeJobIds()).toEqual(['job_1']);
  });

  it('a rejected whole job fails with the helper code and a failure summary', async () => {
    const {runner, server} = setup({wholeJob: async () => { throw new Error('catalog_lookup_failed'); }});
    await runner.onAssignments([job()]);
    await runner.idle();
    const body = server.posts[0].body;
    expect(body.status).toBe('failed');
    expect(body.error).toBe('catalog_lookup_failed');
    expect(body.run_result.error).toEqual({ code: 'fleet_execution_error', message: 'catalog_lookup_failed' });
    expect(body.run_result.failure_summary).toMatchObject({ error_class: 'unknown', failing_step_index: null });
  });

  it('a cancellation from the server ends the job cancelled', async () => {
    let seen: (() => boolean) | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { runner, server } = setup({
      wholeJob: async (assignment, _deadline, cancelled) => {
        seen = cancelled;
        await gate;
        return {run_result: {...succeeded('fleet-' + assignment.job_id), status: cancelled() ? 'cancelled' : 'succeeded'}};
      },
    });
    await runner.onAssignments([job()]);
    await vi.waitFor(() => expect(seen).toBeDefined());
    runner.onCancellations(['other']);
    expect(seen!()).toBe(false);
    runner.onCancellations(['job_1']);
    release();
    await runner.idle();
    expect(server.posts[0].body).toMatchObject({ status: 'cancelled', error: 'cancelled by control plane' });
  });

  it('keeps the worker awake every 20 s while a job runs, and stops after', async () => {
    vi.useFakeTimers();
    try {
      const keepalive = vi.fn();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const { runner } = setup({ keepalive, wholeJob: async assignment => { await gate; return {run_result: succeeded('fleet-' + assignment.job_id)}; } });
      await runner.onAssignments([job()]);
      await vi.advanceTimersByTimeAsync(KEEPALIVE_MS * 3);
      expect(keepalive).toHaveBeenCalledTimes(3);
      release();
      await vi.advanceTimersByTimeAsync(0);
      await runner.idle();
      await vi.advanceTimersByTimeAsync(KEEPALIVE_MS * 3);
      expect(keepalive).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('A2: expect_account', () => {
  it('a mismatch the runner reports reaches the server unchanged, as the helper posts it', async () => {
    const wall = 'auth wall: reddit account is bob, expected alice';
    const summary = { error_class: 'auth_wall', failing_step_index: 2, fingerprint: 'f00d', message: wall };
    const { runner, server } = setup({
      wholeJob: async assignment => ({run_result: {...succeeded('fleet-' + assignment.job_id), status: 'failed', error: {code: 'auth_wall', message: wall}, failure_summary: summary}}),
    });
    await runner.onAssignments([job()]);
    await runner.idle();
    const body = server.posts[0].body;
    expect(body.status).toBe('failed');
    expect(body.error).toBe(wall);
    expect(body.run_result.failure_summary).toEqual(summary);
  });
});

describe('A3: a worker restart mid-job', () => {
  it('posts an aborted browser_unavailable result on restart and clears the record', async () => {
    const first = setup({ wholeJob: () => new Promise(() => {}) });
    await first.runner.onAssignments([job()]);
    // The worker dies here. A new worker on the same session storage:
    const server = resultServer();
    const second = createJobRunner({
      session: first.session,
      getCredentials: async () => ({origin: SERVER, token: 'fld_token'}),
      wholeJob: async () => ({run_result: succeeded('x')}),
      fetch: server.fetchFn,
      now: () => 1_500_000,
    });
    await second.recover();
    expect(server.posts).toHaveLength(1);
    const body = server.posts[0].body;
    expect(body).toMatchObject({ job_id: 'job_1', status: 'aborted', lease_expires_at_ms: 2_000_000 });
    expect(body.run_result).toMatchObject({ version: 'rzn.run_result', run_id: 'fleet-abort-job_1', workflow_id: 'reddit/listing', status: 'failed' });
    expect(body.run_result.failure_summary).toEqual({
      error_class: 'browser_unavailable',
      failing_step_index: null,
      fingerprint: await fingerprint('sha256:abc', null, 'browser_unavailable'),
      message: 'extension restarted mid-run',
    });
    expect(await first.session.get(JOB_RECORD_KEY)).toBeNull();
    expect(await first.session.get(PENDING_RESULTS_KEY)).toEqual({});
  });

  it('a result finished before the restart is posted as is, not replaced', async () => {
    const { runner, session } = setup({}, [new Error('offline')]);
    await runner.onAssignments([job()]);
    await runner.idle();
    const server = resultServer();
    const next = createJobRunner({ session, getCredentials: async () => ({origin: SERVER, token: 'fld_token'}), wholeJob: async () => ({run_result: succeeded('x')}), fetch: server.fetchFn, now: () => 1_100_000 });
    await next.recover();
    expect(server.posts.map((p) => p.body.status)).toEqual(['succeeded']);
  });

  it('the fingerprint is the runner\'s: first 16 hex of sha256("hash:step:class")', async () => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('h::browser_unavailable'));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(await fingerprint('h', null, 'browser_unavailable')).toBe(hex.slice(0, 16));
    expect((await interruptedPost({ job_id: 'j', workflow_id: 'w', workflow_hash: 'h', lease_expires_at_ms: null, started_at_ms: 0 }, 5)).lease_expires_at_ms).toBeNull();
  });
});

describe('A4: result post failures', () => {
  it('does not post the held result twice when a check-in overlaps delivery', async () => {
    let acknowledge!: () => void;
    const waiting = new Promise<void>(resolve => { acknowledge = resolve; });
    const post = vi.fn(async () => new Response('{}')).mockImplementationOnce(async () => {
      await waiting;
      return new Response('{}');
    });
    const { runner } = setup({ fetch: post });
    await runner.onAssignments([job()]);
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    await runner.flushPending();
    const interrupt = runner.interrupt();
    acknowledge();
    await interrupt;
    await runner.idle();
    await runner.flushPending();
    expect(post).toHaveBeenCalledOnce();
  });

  it('a 409 is dropped without a retry loop', async () => {
    const { runner, server, session } = setup({}, [409]);
    await runner.onAssignments([job()]);
    await runner.idle();
    expect(server.posts).toHaveLength(1);
    expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});
    await runner.flushPending();
    await runner.flushPending();
    expect(server.posts).toHaveLength(1);
  });

  it('a network failure is retried after each check-in within the lease, then left to the give-back', async () => {
    const { runner, server, session, clock } = setup({}, [new Error('offline'), 503, 200]);
    await runner.onAssignments([job()]);
    await runner.idle();
    expect(Object.values((await session.get<Record<string, FleetResultPost>>(PENDING_RESULTS_KEY))!).map(post => post.job_id)).toEqual(['job_1']);
    await runner.flushPending();
    expect(server.posts).toHaveLength(2);
    await runner.flushPending();
    expect(server.posts).toHaveLength(3);
    expect(await session.get(PENDING_RESULTS_KEY)).toEqual({});

    const late = setup({}, [new Error('offline')]);
    await late.runner.onAssignments([job()]);
    await late.runner.idle();
    late.clock.t = 2_000_001; // past the lease
    await late.runner.flushPending();
    expect(late.server.posts).toHaveLength(1);
    expect(await late.session.get(PENDING_RESULTS_KEY)).toEqual({});
    void clock;
  });
});

describe('manifest for a job', () => {
  it('uses the held copy at the right hash, else fetches the exact hash and verifies it', async () => {
    const hash = await manifestContentHash(LISTING);
    const catalog = new MemoryCatalogStorage();
    const fetchManifest = vi.fn(async (id: string, h: string) => ({ workflow_id: id, content_hash: h, manifest: LISTING }));
    expect(await loadJobManifest(catalog, fetchManifest, 'reddit/listing', `sha256:${hash}`)).toEqual(LISTING);
    expect(fetchManifest).toHaveBeenCalledWith('reddit/listing', hash);
    expect((await catalog.getWorkflow('reddit/listing'))?.content_hash).toBe(hash);
    await loadJobManifest(catalog, fetchManifest, 'reddit/listing', hash);
    expect(fetchManifest).toHaveBeenCalledTimes(1);
    await expect(loadJobManifest(catalog, fetchManifest, 'reddit/listing', 'f'.repeat(64))).rejects.toThrow(/did not match/);
  });
});

describe('classifyError', () => {
  it('matches the runner on the classes a result built here can carry', () => {
    expect(classifyError('fleet_execution_error', 'workflow cache/fetch failed: x')).toBe('unknown');
    expect(classifyError('x', 'Timed out')).toBe('timeout');
    expect(classifyError('x', 'auth wall: x account is bob')).toBe('auth_wall');
    expect(classifyError('EVAL_ERROR', 'login required (execute_javascript)')).toBe('auth_wall');
    for (const reason of ['x_protected', 'x_suspended', 'x_account_missing', 'x_error_notice', 'page_hidden']) {
      expect(classifyError('EVAL_ERROR', reason + ' (execute_javascript)')).toBe('engine_error');
    }
    expect(classifyError('x', 'site_challenge seen')).toBe('site_challenge');
  });
});

it('a late answer to a give-back does not delete the result of the run after it', async () => {
  let answer!: (response: Response) => void;
  const answers = [Promise.reject(new Error('offline')), new Promise<Response>((resolve) => { answer = resolve; }), Promise.reject(new Error('offline'))];
  answers.forEach((reply) => reply.catch(() => undefined));
  let paused = true;
  const { runner, session } = setup({
    fetch: vi.fn(() => answers.shift()!) as unknown as typeof fetch,
    // The queue's word that nothing of it ran.
    queue: { ready: Promise.resolve(), mayRun: () => true, waitingFleet: () => undefined, storageFailing: () => false } as unknown as JobRunnerDeps['queue'],
    wholeJob: async () => { if (paused) throw Object.assign(new Error('held_back'), { code: 'held_back' }); return { run_result: succeeded('second') }; },
  });
  await runner.onAssignments([job()]);
  await runner.idle();
  const flush = runner.flushPending();
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  paused = false;
  await runner.onAssignments([job({ lease_expires_at_ms: 2_500_000 })]);
  await vi.waitFor(() => expect(answers).toHaveLength(0));
  await vi.waitFor(() => expect(runner.isRunning()).toBe(false));
  answer(new Response('{}', { status: 200 }));
  await flush;
  expect(Object.values((await session.get<any>(PENDING_RESULTS_KEY))!)).toMatchObject([{ status: 'succeeded', lease_expires_at_ms: 2_500_000 }]);
});
