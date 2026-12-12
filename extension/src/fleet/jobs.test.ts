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
  type RunJobOptions,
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
  const runs: Array<{ manifest: unknown; params: Record<string, unknown>; options: RunJobOptions }> = [];
  const runner = createJobRunner({
    session,
    serverUrl: async () => SERVER,
    getDeviceToken: async () => 'fld_token',
    loadManifest: async () => LISTING,
    run: async (manifest, params, options) => {
      runs.push({ manifest, params, options });
      return succeeded(options.runId);
    },
    fetch: server.fetchFn,
    now: () => clock.t,
    ...extra,
  });
  return { runner, server, session, clock, runs };
}

describe('result hook for the failure notice', () => {
  it('reports the workflow and terminal status of each finished job, and a throwing hook breaks nothing', async () => {
    const seen: Array<[string, string]> = [];
    const { runner, server } = setup({
      onResult: (id, status) => {
        seen.push([id, status]);
        throw new Error('hook broke');
      },
      run: async (_m, _p, options) => ({ ...succeeded(options.runId), status: 'failed', error: { code: 'x', message: 'y' } }),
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
      run: async (manifest, params, options) => {
        runs.push({ manifest, params, options });
        await gate;
        return succeeded(options.runId);
      },
    });
    await runner.onAssignments([job()]);
    expect(await session.get(JOB_RECORD_KEY)).toEqual({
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
    expect(runs[0].manifest).toBe(LISTING);
    expect(runs[0].params).toEqual({ subreddit: 'NewParents', expect_account: 'alice' });
    expect(runs[0].options).toMatchObject({ runId: 'fleet-job_1', workflowHash: 'sha256:abc', deadlineMs: 120_000 });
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
    const { runner, runs } = setup();
    await runner.onAssignments([job(), job({ job_id: 'job_2' })]);
    await runner.onAssignments([job({ job_id: 'job_3' })]);
    await runner.idle();
    expect(runs.map((r) => r.options.runId)).toEqual(['fleet-job_1']);
  });

  it('a workflow it cannot load fails with the helper code and a failure summary', async () => {
    const { runner, server, runs } = setup({ loadManifest: async () => { throw new Error('manifest status 404'); } });
    await runner.onAssignments([job()]);
    await runner.idle();
    expect(runs).toHaveLength(0);
    const body = server.posts[0].body;
    expect(body.status).toBe('failed');
    expect(body.error).toBe('workflow cache/fetch failed: manifest status 404');
    expect(body.run_result.error).toEqual({ code: 'fleet_execution_error', message: 'workflow cache/fetch failed: manifest status 404' });
    expect(body.run_result.failure_summary).toMatchObject({ error_class: 'unknown', failing_step_index: null });
  });

  it('a manifest the runner refuses fails as a load failure', async () => {
    const { runner, server } = setup({ run: async () => { throw new Error('missing required param subreddit'); } });
    await runner.onAssignments([job()]);
    await runner.idle();
    expect(server.posts[0].body.error).toBe('workflow load failed: missing required param subreddit');
  });

  it('a cancellation from the server ends the job cancelled', async () => {
    let seen: RunJobOptions | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { runner, server } = setup({
      run: async (_m, _p, options) => {
        seen = options;
        await gate;
        return { version: 'rzn.run_result', run_id: options.runId, workflow_id: 'reddit/listing', status: options.isCancelled() ? 'cancelled' : 'succeeded' };
      },
    });
    await runner.onAssignments([job()]);
    runner.onCancellations(['other']);
    expect(seen!.isCancelled()).toBe(false);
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
      const { runner } = setup({ keepalive, run: async (_m, _p, o) => { await gate; return succeeded(o.runId); } });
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
      run: async (_m, _p, o) => ({ version: 'rzn.run_result', run_id: o.runId, workflow_id: 'reddit/listing', status: 'failed', error: { code: 'auth_wall', message: wall }, failure_summary: summary }),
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
    const first = setup({ run: () => new Promise(() => {}) });
    await first.runner.onAssignments([job()]);
    // The worker dies here. A new worker on the same session storage:
    const server = resultServer();
    const second = createJobRunner({
      session: first.session,
      serverUrl: async () => SERVER,
      getDeviceToken: async () => 'fld_token',
      loadManifest: async () => LISTING,
      run: async () => succeeded('x'),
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
    const next = createJobRunner({ session, serverUrl: async () => SERVER, getDeviceToken: async () => 'fld_token', loadManifest: async () => LISTING, run: async () => succeeded('x'), fetch: server.fetchFn, now: () => 1_100_000 });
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
    expect(Object.keys((await session.get<Record<string, unknown>>(PENDING_RESULTS_KEY))!)).toEqual(['job_1']);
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
    expect(classifyError('x', 'site_challenge seen')).toBe('site_challenge');
  });
});
