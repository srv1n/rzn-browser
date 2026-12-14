import { describe, expect, it } from 'vitest';
import { MemoryKeyValueStore } from './catalog';
import type { FleetResultPost, RunResultLike } from './contract';
import {
  BROKER_MISSING_RETRY_MS,
  BUSY_FLEET_JOB,
  GATE_KEY,
  LOCAL_HOLD_MS,
  brokerRetryDue,
  clearBrokerMissing,
  createJobGate,
  gateLocalStep,
  localHolder,
  noteBrokerMissing,
  serverHolder,
} from './gate';
import { createJobRunner, JOB_RECORD_KEY } from './jobs';
import { createFleetBoot } from './boot';
import { MemoryCatalogStorage } from './catalog';

function clock(t = 1_000_000) {
  const c = { t, now: () => c.t };
  return c;
}

/** A job runner on a shared gate whose run waits until released, logging what holds the browser. */
function runnerWithGate(session: MemoryKeyValueStore, gate: ReturnType<typeof createJobGate>, timeline: string[]) {
  let release!: () => void;
  const finished = new Promise<void>((resolve) => (release = resolve));
  const posts: FleetResultPost[] = [];
  const runner = createJobRunner({
    session,
    gate,
    serverUrl: async () => 'https://fleet.example.test',
    getDeviceToken: async () => 'fld',
    loadManifest: async () => ({}),
    run: async (_m, _p, o): Promise<RunResultLike> => {
      timeline.push(`job start (gate: ${gate.current()?.holder})`);
      await finished;
      timeline.push('job end');
      return { version: 'rzn.run_result', run_id: o.runId, workflow_id: 'w', status: 'succeeded' };
    },
    fetch: (async (_url: unknown, init?: RequestInit) => {
      posts.push(JSON.parse(String(init?.body)));
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  return { runner, release, posts };
}

const job = (id: string, extra = {}) => ({ job_id: id, workflow_id: 'w', workflow_hash: 'h', params: {}, lease_expires_at_ms: Date.now() + 60_000, execution_deadline_seconds: 30, ...extra });

describe('A1: a local run and a server job never overlap; both complete', () => {
  it('a local step is refused with BROWSER_BUSY_FLEET_JOB and the remaining time while a job runs', async () => {
    const c = clock();
    const gate = createJobGate(new MemoryKeyValueStore(), c.now);
    await gate.ready;
    expect(gate.acquire(serverHolder('job_1'), c.t + 90_000)).toEqual({ ok: true });
    const refusal = gateLocalStep(gate, 'cli-session', c.t);
    expect(refusal).toMatchObject({ error_code: BUSY_FLEET_JOB, remaining_ms: 90_000, job_id: 'job_1' });
    expect(refusal!.error_msg).toContain('90 s');
    gate.release(serverHolder('job_1'));
    expect(gateLocalStep(gate, 'cli-session', c.t)).toBeNull();
    expect(gate.current()).toEqual({ holder: localHolder('cli-session'), until_ms: c.t + LOCAL_HOLD_MS });
  });

  it('a job claimed while a local run holds the browser waits for it, then runs; the local run is never interrupted', async () => {
    const session = new MemoryKeyValueStore();
    const gate = createJobGate(session);
    await gate.ready;
    const timeline: string[] = [];
    expect(gateLocalStep(gate, 'cli', Date.now())).toBeNull();
    timeline.push('local start');
    const { runner, release, posts } = runnerWithGate(session, gate, timeline);
    await runner.onAssignments([job('job_1')]);
    await new Promise((r) => setTimeout(r, 700));
    expect(timeline).toEqual(['local start']);
    // A later local step of the same run still goes ahead.
    expect(gateLocalStep(gate, 'cli', Date.now())).toBeNull();
    gate.release(localHolder('cli'));
    timeline.push('local end');
    await new Promise((r) => setTimeout(r, 700));
    expect(timeline).toEqual(['local start', 'local end', 'job start (gate: server:job_1)']);
    // While the job runs a new local run is refused.
    expect(gateLocalStep(gate, 'cli-2', Date.now())?.error_code).toBe(BUSY_FLEET_JOB);
    release();
    await runner.idle();
    expect(posts.map((p) => p.status)).toEqual(['succeeded']);
    expect(gate.current()).toBeNull();
    expect(gateLocalStep(gate, 'cli-2', Date.now())).toBeNull();
  });

  it('a local run that outlasts the job deadline ends the job timed out, without running it', async () => {
    const session = new MemoryKeyValueStore();
    const gate = createJobGate(session);
    await gate.ready;
    gateLocalStep(gate, 'cli', Date.now());
    const timeline: string[] = [];
    const { runner, posts } = runnerWithGate(session, gate, timeline);
    await runner.onAssignments([job('job_t', { execution_deadline_seconds: 1 })]);
    await runner.idle();
    expect(timeline).toEqual([]);
    expect(posts[0]).toMatchObject({ status: 'timed_out', error: 'execution deadline exceeded' });
    expect(posts[0].run_result.error).toEqual({ code: 'execution_deadline_exceeded', message: 'execution deadline exceeded' });
    expect(gate.current()?.holder).toBe(localHolder('cli'));
  });

  it('while a local run holds the browser the check-in asks for no job and reports busy', async () => {
    const session = new MemoryKeyValueStore();
    const bodies: any[] = [];
    const boot = createFleetBoot({
      account: {
        getDeviceToken: async () => ({ server_url: 'https://fleet.example.test', device_id: 'd', device_token: 'fld', poll_interval_seconds: 45 }),
        forgetDevice: async () => undefined,
        handleMessage: async () => ({ success: true, result: {} }),
      },
      kv: new MemoryKeyValueStore(),
      session,
      catalog: new MemoryCatalogStorage(),
      extensionVersion: '0.1.6',
      alarms: { create: () => undefined, clear: () => undefined, get: async () => ({}) },
      fetch: (async (_u: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ device_status: 'active' }), { status: 200 });
      }) as typeof fetch,
      runJob: async () => ({ version: 'rzn.run_result', run_id: 'r', workflow_id: 'w', status: 'succeeded' }),
    });
    await boot.start();
    expect(bodies[0].max_jobs).toBe(1);
    expect(boot.claimsFleetJobs()).toBe(true);
    gateLocalStep(boot.gate, 'cli', Date.now());
    await boot.client.checkIn();
    expect(bodies[1].max_jobs).toBe(0);
  });
});

describe('A4: a dropped broker or a restarted worker never holds the gate past the lease', () => {
  it('a local run whose broker went away frees the gate when its lease ends', async () => {
    const c = clock();
    const gate = createJobGate(new MemoryKeyValueStore(), c.now);
    await gate.ready;
    gateLocalStep(gate, 'cli', c.t);
    c.t += LOCAL_HOLD_MS - 1;
    expect(gate.acquire(serverHolder('job_1'), c.t + 1000).ok).toBe(false);
    c.t += 1;
    expect(gate.acquire(serverHolder('job_1'), c.t + 1000)).toEqual({ ok: true });
  });

  it('drops only the dead queue capability, not a broker session with the same name', async () => {
    const session = new MemoryKeyValueStore();
    const first = createJobGate(session);
    await first.ready;
    const lease = first.reserve('local:queue', Date.now() + 600_000);
    expect(lease?.current()).toBe(true);
    const second = createJobGate(session);
    await second.ready;
    expect(second.current()).toBeNull();
    gateLocalStep(second, 'queue', Date.now());
    const third = createJobGate(session);
    await third.ready;
    expect(third.current()?.holder).toBe('local:queue');
  });

  it('clears an untagged legacy queue hold left by a dead worker', async () => {
    const session = new MemoryKeyValueStore();
    await session.set(GATE_KEY, {holder: 'local:queue', until_ms: Date.now() + 600_000});
    const gate = createJobGate(session);
    await gate.ready;
    expect(gate.current()).toBeNull();
    expect(await session.get(GATE_KEY)).toBeNull();
  });

  it('a restarted worker reads the local hold from session storage and keeps it until the lease ends', async () => {
    const c = clock();
    const session = new MemoryKeyValueStore();
    const first = createJobGate(session, c.now);
    await first.ready;
    gateLocalStep(first, 'cli', c.t);
    await Promise.resolve();
    expect(await session.get(GATE_KEY)).toEqual({ holder: 'local:cli', until_ms: c.t + LOCAL_HOLD_MS });

    const second = createJobGate(session, c.now);
    await second.ready;
    expect(second.current()?.holder).toBe('local:cli');
    expect(second.acquire(serverHolder('job_1'), c.t + 1000).ok).toBe(false);
    c.t += LOCAL_HOLD_MS;
    expect(second.current()).toBeNull();
  });

  it('a restarted worker frees the hold of the job it reports interrupted', async () => {
    const session = new MemoryKeyValueStore();
    const gate = createJobGate(session);
    await gate.ready;
    gate.acquire(serverHolder('job_1'), Date.now() + 600_000);
    await session.set(JOB_RECORD_KEY, { job_id: 'job_1', workflow_id: 'w', workflow_hash: 'h', lease_expires_at_ms: Date.now() + 600_000, started_at_ms: Date.now() });
    const restarted = createJobGate(session);
    const runner = createJobRunner({
      session, gate: restarted, serverUrl: async () => 'https://f', getDeviceToken: async () => 'fld',
      loadManifest: async () => ({}), run: async () => ({ version: '', run_id: '', workflow_id: '', status: 'succeeded' }),
      fetch: (async () => new Response('{}', { status: 200 })) as typeof fetch,
    });
    await runner.recover();
    expect(restarted.current()).toBeNull();
    expect(gateLocalStep(restarted, 'cli', Date.now())).toBeNull();
  });
});

describe('A3: no native host, standalone, retried quietly', () => {
  it('a missing host is noted once, retried every 5 minutes across worker restarts, and cleared on connect', async () => {
    const kv = new MemoryKeyValueStore();
    const t = 1_000_000;
    expect(await brokerRetryDue(kv, t)).toBe(true);
    expect(await noteBrokerMissing(kv, t)).toBe(true);
    expect(await brokerRetryDue(kv, t + 30_000)).toBe(false);
    expect(await brokerRetryDue(kv, t + BROKER_MISSING_RETRY_MS - 1)).toBe(false);
    expect(await brokerRetryDue(kv, t + BROKER_MISSING_RETRY_MS)).toBe(true);
    // The next failure is not news: the caller stays quiet.
    expect(await noteBrokerMissing(kv, t + BROKER_MISSING_RETRY_MS)).toBe(false);
    expect(await brokerRetryDue(kv, t + BROKER_MISSING_RETRY_MS + 60_000)).toBe(false);
    await clearBrokerMissing(kv);
    expect(await brokerRetryDue(kv, t + BROKER_MISSING_RETRY_MS + 60_000)).toBe(true);
  });
});
