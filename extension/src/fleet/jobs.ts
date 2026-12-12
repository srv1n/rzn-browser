// Server jobs in the extension (BFL-T-0036; backend docs/plans/browser-fleet/extension-runner.md
// sections 3.3 and 3.4). Mirrors the helper's `supervisor_fleet.rs`: one job at a time, the same
// `FleetResultPost`, the same outcomes.
//
// - On an assignment the job is recorded in `chrome.storage.session` before anything runs, then
//   its manifest is loaded from the catalog store (or fetched by its exact hash) and run through
//   the WASM runner with the job's params (`expect_account` rides in the params; the runner checks
//   it). The check-in is not held while the job runs.
// - The result is kept in session storage until the server takes it. It is posted at once and
//   again after each check-in while its lease lasts; a 409 means the claim is gone: dropped.
// - A worker that starts with a job on record and no run of its own posts the result the helper
//   posts after a restart: aborted, class `browser_unavailable`, so the server requeues it unspent.
// - While a job runs, a cheap extension call every 20 s keeps the worker awake.

import type { CatalogStorage, KeyValueStore, ManifestFetcher } from './catalog';
import { manifestContentHash } from './catalog';
import { SERVER_HOLD_FALLBACK_MS, serverHolder, waitForGate, type JobGate, type Reservation } from './gate';
import type { SiteQueue } from './queue';
import {
  BROWSER_UNAVAILABLE,
  parseFleetError,
  type FleetJobAssignment,
  type FleetJobTerminalStatus,
  type FleetResultPost,
  type RunResultLike,
} from './contract';

export const JOB_RECORD_KEY = 'fleet.job';
export const PENDING_RESULTS_KEY = 'fleet.pendingResults';
export const KEEPALIVE_MS = 20_000;
/** As the helper: an assignment with no deadline gets ten minutes. */
export const DEFAULT_JOB_DEADLINE_SECS = 600;
/** A result with no lease is offered for this long, then left to the server's give-back. */
const UNLEASED_RESULT_TTL_MS = 10 * 60_000;
const RUN_RESULT_CONTRACT = 'rzn.run_result';
const CHALLENGE_MARKER = 'site_challenge';

/** What `chrome.storage.session` holds while a job runs. */
export interface JobRecord {
  job_id: string;
  workflow_id: string;
  workflow_hash: string;
  lease_expires_at_ms: number | null;
  started_at_ms: number;
}

/** The finished job behind `onResult`, for the Activity page. */
export interface JobOutcome {
  job_id: string;
  started_at_ms: number;
  finished_at_ms: number;
  result: RunResultLike;
}

export interface RunJobOptions {
  runId: string;
  workflowHash: string;
  deadlineMs: number;
  isCancelled: () => boolean;
}

export interface JobRunnerDeps {
  /** `chrome.storage.session`: survives a worker restart, not a browser restart. */
  session: KeyValueStore;
  serverUrl: () => Promise<string>;
  getDeviceToken: () => Promise<string | null>;
  /** The manifest the server dispatched (exact hash); throws when it cannot be had. */
  loadManifest: (workflowId: string, workflowHash: string) => Promise<unknown>;
  wholeJob?: (job: FleetJobAssignment, deadlineMs: number, cancelled: () => boolean) => Promise<{run_result: RunResultLike; workflow_hash: string; result_hash: string}>;
  /** Runs the manifest through the runner; rejects when the manifest does not load. */
  run: (manifest: unknown, params: Record<string, unknown>, options: RunJobOptions) => Promise<RunResultLike>;
  keepalive?: () => unknown;
  /** A finished job's site and status, for the three-failures-in-a-row notice (notify.ts) and the Activity page (activity.ts). */
  onResult?: (workflowId: string, status: FleetJobTerminalStatus, detail: JobOutcome) => unknown;
  /** One job at a time with local runs (gate.ts): a job waits for a local run inside its deadline. */
  gate?: JobGate;
  queue?: SiteQueue;
  /** Only a known packaged read may be returned unspent after a poll race. */
  canGiveBack?: (job: FleetJobAssignment) => Promise<boolean>;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

export interface JobRunner {
  /** `FleetClientDeps.onAssignments`: starts the first job and returns once it is recorded. */
  onAssignments(jobs: FleetJobAssignment[]): Promise<void>;
  onCancellations(jobIds: string[]): void;
  activeJobIds(): string[];
  isRunning(): boolean;
  /** Worker start: an orphaned job record becomes an interrupted result; held results are posted. */
  recover(): Promise<void>;
  /** Post every held result (after each check-in). */
  flushPending(): Promise<void>;
  /** Resolves when the running job (if any) has finished and its result has been offered. */
  idle(): Promise<void>;
  /** Before a reload that cuts the running job short (self_reload.ts): offer it as interrupted now, since the reload clears session storage. */
  interrupt(): Promise<void>;
}

export function createJobRunner(deps: JobRunnerDeps): JobRunner {
  const now = deps.now ?? Date.now;
  const doFetch = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const log = deps.log ?? (() => undefined);
  let current: { record: JobRecord; cancelled: boolean; delivering?: boolean; done: Promise<void> } | null = null;
  let flushing: Promise<void> | null = null;

  const pending = async () => (await deps.session.get<Record<string, FleetResultPost>>(PENDING_RESULTS_KEY)) ?? {};
  async function hold(post: FleetResultPost) {
    await deps.session.set(PENDING_RESULTS_KEY, { ...(await pending()), [post.job_id]: post });
  }
  async function release(jobId: string) {
    const held = await pending();
    delete held[jobId];
    await deps.session.set(PENDING_RESULTS_KEY, held);
  }

  /** One post. True when the result is settled (taken, deduped or refused for good). */
  async function post(result: FleetResultPost): Promise<boolean> {
    const token = await deps.getDeviceToken();
    if (!token) return false;
    const origin = (await deps.serverUrl()).replace(/\/+$/, '');
    let response: Response;
    try {
      response = await doFetch(`${origin}/v1/fleet/jobs/${encodeURIComponent(result.job_id)}/result`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(result),
      });
    } catch {
      return false;
    }
    if (response.ok) return true;
    if (response.status === 409) {
      // The claim ended (lease expired, or another attempt holds the job): the server will never
      // take this result. Dropped, never retried.
      const code = parseFleetError(await response.text().catch(() => ''))?.code ?? '';
      log(`fleet result for ${result.job_id} refused (409 ${code || 'conflict'}); dropped`);
      return true;
    }
    return false;
  }

  /** Expired results are left to the server's give-back. */
  const expired = (result: FleetResultPost) =>
    now() > (result.lease_expires_at_ms ?? (result.finished_at_ms ?? 0) + UNLEASED_RESULT_TTL_MS);

  async function offer(result: FleetResultPost) {
    if (expired(result) || (await post(result))) await release(result.job_id);
  }

  function flushPending(): Promise<void> {
    flushing ??= (async () => {
      const activeAtRead = current?.record.job_id;
      for (const result of Object.values(await pending())) {
        if (activeAtRead === result.job_id || current?.record.job_id === result.job_id) continue;
        await offer(result);
      }
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  }

  async function execute(job: FleetJobAssignment, state: { cancelled: boolean; record: JobRecord; delivering?: boolean }, reservation?: Reservation) {
    const record = state.record;
    const runId = `fleet-${job.job_id}`;
    const timer = deps.keepalive ? setInterval(() => void deps.keepalive?.(), KEEPALIVE_MS) : undefined;
    let result: RunResultLike;
    let digests: {workflow_hash: string; result_hash: string} | undefined;
    const holder = serverHolder(job.job_id);
    const deadlineSecs = job.execution_deadline_seconds && job.execution_deadline_seconds > 0 ? job.execution_deadline_seconds : DEFAULT_JOB_DEADLINE_SECS;
    const executionEnd = record.started_at_ms + deadlineSecs * 1000;
    const deadlineAt = deps.wholeJob ? Math.min(executionEnd, record.lease_expires_at_ms ?? Infinity) : executionEnd;
    const site = deps.wholeJob ? job.workflow_id.split('/')[0] : '';
    const cancelled = () => state.cancelled || now() >= deadlineAt || (!!reservation && !reservation.current())
      || !!deps.queue?.paused(site);
    try {
      if (deps.gate && !reservation) {
        const holdUntil = record.lease_expires_at_ms ?? record.started_at_ms + SERVER_HOLD_FALLBACK_MS;
        // A local run holding the browser makes the job wait inside its deadline, as the helper does.
        if (!(await waitForGate(deps.gate, holder, holdUntil, deadlineAt, () => state.cancelled, now))) {
          throw state.cancelled
            ? new EarlyFailure('cancelled while waiting for the browser')
            : new WaitedOut();
        }
      }
      if (deps.wholeJob) {
        if (deps.queue?.paused(site)) throw new EarlyFailure('site paused before execution');
        if (cancelled()) throw new WaitedOut();
        const terminal = await deps.wholeJob(job, Math.max(1, deadlineAt - now()), cancelled);
        result = terminal.run_result;
        if (!state.cancelled && deps.queue?.paused(site)) throw new EarlyFailure('site paused during execution');
        if (cancelled() && !state.cancelled) throw new WaitedOut();
        if (!state.cancelled) deps.queue?.observe(site, result);
        digests = {workflow_hash: terminal.workflow_hash, result_hash: terminal.result_hash};
      } else {
        let manifest: unknown;
        try {
          manifest = await deps.loadManifest(job.workflow_id, job.workflow_hash);
        } catch (error) {
          throw new EarlyFailure(`workflow cache/fetch failed: ${messageOf(error)}`);
        }
        try {
          result = await deps.run(manifest, paramsObject(job.params), {
            runId,
            workflowHash: job.workflow_hash,
            deadlineMs: Math.max(1, deadlineAt - now()),
            isCancelled: () => state.cancelled,
          });
        } catch (error) {
          throw new EarlyFailure(`workflow load failed: ${messageOf(error)}`);
        }
      }
    } catch (error) {
      result =
        error instanceof WaitedOut
          ? { ...failedResult(runId, job.workflow_id, 'execution_deadline_exceeded', 'execution deadline exceeded'), status: 'timed_out' }
          : failedResult(runId, job.workflow_id, 'fleet_execution_error', error instanceof EarlyFailure ? error.message : messageOf(error));
    } finally {
      if (timer !== undefined) clearInterval(timer);
      if (reservation) reservation.release();
      else deps.gate?.release(holder);
    }
    if (result.status !== 'succeeded' && !result.failure_summary) {
      const error = result.error as { code?: string; message?: string } | undefined;
      result.failure_summary = await failureSummary(job.workflow_hash, null, error?.code ?? 'unknown', error?.message ?? 'workflow failed');
    }
    const status = terminalStatus(result, state.cancelled);
    try {
      await deps.onResult?.(job.workflow_id, status, { job_id: job.job_id, started_at_ms: record.started_at_ms, finished_at_ms: now(), result });
    } catch (error) {
      log(`result hook failed: ${messageOf(error)}`);
    }
    const finished: FleetResultPost = {
      ...digests,
      job_id: job.job_id,
      status,
      run_result: result,
      error: terminalError(status, result),
      started_at_ms: record.started_at_ms,
      finished_at_ms: now(),
      lease_expires_at_ms: record.lease_expires_at_ms,
    };
    // Held before the record is cleared, so a restart between the two never loses the result.
    state.delivering = true;
    await hold(finished);
    await deps.session.set(JOB_RECORD_KEY, null);
    // A check-in must not retry this held result while its first POST is in flight.
    await offer(finished);
    current = null;
  }

  return {
    async onAssignments(jobs) {
      const job = jobs[0];
      if (!job) return;
      if (deps.wholeJob && deps.gate) {
        await deps.gate.ready;
        await deps.queue?.ready;
      }
      if (current?.record.job_id === job.job_id) return;
      if (current && !deps.wholeJob) return;
      const record: JobRecord = {
        job_id: job.job_id,
        workflow_id: job.workflow_id,
        workflow_hash: job.workflow_hash,
        lease_expires_at_ms: job.lease_expires_at_ms && job.lease_expires_at_ms > 0 ? job.lease_expires_at_ms : null,
        started_at_ms: now(),
      };
      let reservation: Reservation | undefined;
      if (deps.wholeJob) {
        // The whole-job fixture cannot take a single-delivery assignment. Never
        // convert one into a generic browser_unavailable (retryable) result.
        if (job.single_delivery || record.lease_expires_at_ms === null || !Number.isSafeInteger(record.lease_expires_at_ms) || record.lease_expires_at_ms <= now()
          || typeof job.workflow_id !== 'string' || !job.job_id) return;
        const site = job.workflow_id.split('/')[0];
        if (!current && (!deps.queue || deps.queue.available(site))) {
          reservation = deps.gate?.reserve(serverHolder(job.job_id), record.lease_expires_at_ms) ?? undefined;
        }
        if (current || (deps.gate && !reservation)) {
          if (await deps.canGiveBack?.(job)) {
            const reply = await interruptedPost(record, now(), 'reservation_unavailable');
            if (!expired(reply)) await post(reply);
          }
          return;
        }
      }
      // Claim synchronously before awaiting storage, otherwise two concurrent
      // offers can both observe an empty slot and overwrite one another.
      const slot = { record, cancelled: false, done: Promise.resolve() };
      current = slot;
      try {
        await deps.session.set(JOB_RECORD_KEY, record);
      } catch (error) {
        reservation?.release();
        current = null;
        throw error;
      }
      slot.done = execute(job, slot, reservation).catch((error) => {
        log(`fleet job ${job.job_id} ended without a result: ${messageOf(error)}`);
        current = null;
      });
    },
    onCancellations(jobIds) {
      if (current && jobIds.includes(current.record.job_id)) current.cancelled = true;
    },
    activeJobIds: () => (current ? [current.record.job_id] : []),
    isRunning: () => current !== null,
    async recover() {
      const record = await deps.session.get<JobRecord | null>(JOB_RECORD_KEY);
      if (record && !current) {
        await deps.gate?.ready;
        deps.gate?.release(serverHolder(record.job_id));
        await hold(await interruptedPost(record, now()));
        await deps.session.set(JOB_RECORD_KEY, null);
      }
      await flushPending();
    },
    flushPending,
    async idle() {
      await current?.done;
      await flushing;
    },
    async interrupt() {
      if (current?.delivering) await current.done;
      else if (current) await offer(await interruptedPost(current.record, now()));
    },
  };
}

/** The exact manifest an assignment names: the catalog store's copy, else fetched by hash and verified. */
export async function loadJobManifest(
  catalog: CatalogStorage,
  fetchManifest: ManifestFetcher,
  workflowId: string,
  workflowHash: string,
): Promise<unknown> {
  const hash = workflowHash.trim().replace(/^sha256:/, '').toLowerCase();
  const held = await catalog.getWorkflow(workflowId);
  if (held?.content_hash === hash) return held.manifest;
  const fetched = await fetchManifest(workflowId, hash);
  const actual = await manifestContentHash(fetched.manifest);
  if (fetched.workflow_id !== workflowId || actual !== hash) {
    throw new Error(`manifest for ${workflowId} did not match ${hash}`);
  }
  await catalog.putWorkflow({ workflow_id: workflowId, content_hash: hash, manifest: fetched.manifest });
  return fetched.manifest;
}

/** The helper's `aborted_post` after a restart: aborted, `browser_unavailable`, given back unspent. */
export async function interruptedPost(record: JobRecord, at: number, code: 'extension_restarted' | 'reservation_unavailable' = 'extension_restarted'): Promise<FleetResultPost> {
  const message = code === 'extension_restarted' ? 'extension restarted mid-run' : 'browser reservation unavailable before start';
  return {
    job_id: record.job_id,
    status: 'aborted',
    run_result: {
      version: RUN_RESULT_CONTRACT,
      run_id: `fleet-abort-${record.job_id}`,
      workflow_id: record.workflow_id,
      status: 'failed',
      error: { code, message },
      failure_summary: {
        error_class: BROWSER_UNAVAILABLE,
        failing_step_index: null,
        fingerprint: await fingerprint(record.workflow_hash, null, BROWSER_UNAVAILABLE),
        message,
      },
    },
    error: message,
    started_at_ms: at,
    finished_at_ms: at,
    lease_expires_at_ms: record.lease_expires_at_ms,
  };
}

function failedResult(runId: string, workflowId: string, code: string, message: string): RunResultLike {
  return { version: RUN_RESULT_CONTRACT, run_id: runId, workflow_id: workflowId, status: 'failed', error: { code, message } };
}

function terminalStatus(result: RunResultLike, cancelled: boolean): FleetJobTerminalStatus {
  if (cancelled) return 'cancelled';
  switch (result.status) {
    case 'succeeded':
      return 'succeeded';
    case 'timed_out':
      return 'timed_out';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'failed';
  }
}

function terminalError(status: FleetJobTerminalStatus, result: RunResultLike): string | null {
  switch (status) {
    case 'succeeded':
      return null;
    case 'cancelled':
      return 'cancelled by control plane';
    case 'timed_out':
      return 'execution deadline exceeded';
    case 'aborted':
      return 'supervisor restarted mid-run';
    default:
      return (result.error as { message?: string } | undefined)?.message ?? 'workflow failed';
  }
}

/** `rzn_runner::health::classify_error`, for results the runner did not produce. */
export function classifyError(code: string, message: string): string {
  const text = `${code} ${message}`.toLowerCase();
  if (text.includes(CHALLENGE_MARKER)) return 'site_challenge';
  if (text.includes('browser_instance_not_connected')) return BROWSER_UNAVAILABLE;
  if ((text.includes('selector') && (text.includes('not found') || text.includes('missing'))) || text.includes('wait_for_element')) return 'selector_not_found';
  if (text.includes('timeout') || text.includes('timed out') || text.includes('deadline')) return 'timeout';
  if (text.includes('navigation') || text.includes('navigate') || text.includes('net::err')) return 'navigation';
  if (text.includes('auth wall') || text.includes('login required') || text.includes('unauthorized')) return 'auth_wall';
  if (text.includes('popup') && text.includes('block')) return 'popup_blocked';
  if (text.includes('cancel') || text.includes('abort')) return 'cancelled';
  if (text.includes('engine') || text.includes('javascript') || text.includes('browser')) return 'engine_error';
  return 'unknown';
}

/** `rzn_runner::health::fingerprint`: first 16 hex of sha256("hash:step:class"). */
export async function fingerprint(workflowHash: string, step: number | null, errorClass: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${workflowHash}:${step ?? ''}:${errorClass}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

async function failureSummary(workflowHash: string, step: number | null, code: string, message: string) {
  const errorClass = classifyError(code, message);
  return {
    error_class: errorClass,
    failing_step_index: step,
    fingerprint: await fingerprint(workflowHash, step, errorClass),
    message: [...message].slice(0, 2048).join(''),
  };
}

function paramsObject(params: unknown): Record<string, unknown> {
  return params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class EarlyFailure extends Error {}
class WaitedOut extends Error {}

