// Server jobs in the extension (BFL-T-0036; backend docs/plans/browser-fleet/extension-runner.md
// sections 3.3 and 3.4). Mirrors the helper's `supervisor_fleet.rs`: one job at a time, the same
// `FleetResultPost`, the same outcomes.
//
// - On an assignment the job is recorded in `chrome.storage.session` before anything runs, then
//   the shared consumer loads its exact catalog revision and queues it for the WASM runner
//   with the job's params (`expect_account` rides in the params; the runner checks
//   it). The check-in is not held while the job runs.
// - The result is kept in session storage until the server takes it. It is posted at once and
//   again after each check-in while its lease lasts. Expiry and rejection are visible in Activity.
// - A worker that starts with a job on record and no run of its own posts the result the helper
//   posts after a restart: aborted, class `browser_unavailable`, so the server requeues it unspent.
// - A job that has not started when the person pauses is given back the same way, also one that
//   arrives as they do.
// - While a job runs, a cheap extension call every 20 s keeps the worker awake.

import type { CatalogStorage, KeyValueStore, ManifestFetcher } from './catalog';
import { manifestContentHash } from './catalog';
import { serverHolder, type JobGate } from './gate';
import { HELD_BACK, type SiteQueue } from './queue';
import { MAX_PENDING_RESULT_MS, MAX_RESULT_BYTES } from './resultPrivacy';
import {
  BROWSER_UNAVAILABLE,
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
const MAX_HELD_RESULTS = 8;
// Reserve bounded space for failure receipts even when all payload slots
// are occupied. The 8 MiB queue journal shares storage.session with these.
const MAX_RECEIPT_BYTES = 64 * 1024;
type DeliveryOutcome = 'delivered' | 'delivery_pending' | 'delivery_expired' | 'delivery_revoked' | 'delivery_refused' | 'delivery_quota';
interface HeldResult extends FleetResultPost {
  recipient?: string;
  /** The revision it was made under. Kept here only: the server's contract has no such field. */
  workflow_hash?: string;
  /** A compact failure report; delivery does not change the original Activity outcome. */
  failure_receipt?: true;
}

/** What `chrome.storage.session` holds while a job runs. */
export interface JobRecord {
  job_id: string;
  workflow_id: string;
  workflow_hash: string;
  lease_expires_at_ms: number | null;
  started_at_ms: number;
  recipient?: string;
  /** Routing and lease metadata only. The queue journal owns the inputs and pinned manifest. */
  assignment?: Pick<FleetJobAssignment, 'lane' | 'single_delivery' | 'execution_deadline_seconds' | 'priority' | 'contract'>;
}

/** The finished job behind `onResult`, for the Activity page. */
export interface JobOutcome {
  job_id: string;
  started_at_ms: number;
  finished_at_ms: number;
  result: RunResultLike;
  recipient?: string;
}

export interface JobRunnerDeps {
  /** `chrome.storage.session`: survives a worker restart, not a browser restart. */
  session: KeyValueStore;
  getCredentials: () => Promise<{origin: string; token: string} | null>;
  /** Resolve the exact catalog revision and submit it to the shared job consumer. */
  wholeJob: (job: FleetJobAssignment, deadlineMs: number, cancelled: () => boolean, recipient: string) => Promise<{run_result: RunResultLike}>;
  keepalive?: () => unknown;
  /** A finished job's site and status, for the three-failures-in-a-row notice (notify.ts) and the Activity page (activity.ts). */
  onResult?: (workflowId: string, status: FleetJobTerminalStatus, detail: JobOutcome) => unknown;
  onDelivery?: (post: HeldResult, outcome: DeliveryOutcome) => unknown;
  /** Clears the previous worker’s interrupted hold during recovery. */
  gate?: JobGate;
  queue?: SiteQueue;
  /** This browser starts no job for this device now. */
  paused?: (recipient: string) => Promise<boolean>;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

export interface JobRunner {
  /** `FleetClientDeps.onAssignments`: starts the first job and returns once it is recorded. */
  onAssignments(jobs: FleetJobAssignment[], pollRecipient?: string): Promise<void>;
  onCancellations(jobIds: string[]): void | Promise<void>;
  activeJobIds(recipient?: string): string[];
  /** Cancel fleet work and erase undelivered payloads when the account goes away. */
  revoke(): Promise<void>;
  isRunning(): boolean;
  /** Worker start: an orphaned job record becomes an interrupted result; held results are posted. */
  recover(): Promise<void>;
  /** Post every held result (after each check-in). */
  flushPending(): Promise<void>;
  expirePending(): Promise<void>;
  /** Resolves when the running job (if any) has finished and its result has been offered. */
  idle(): Promise<void>;
  /** Before a reload that cuts the running job short (self_reload.ts): offer it as interrupted now, since the reload clears session storage. */
  interrupt(): Promise<void>;
}

export const fixtureRecipientBinding = (origin: string, token: string) =>
  manifestContentHash(['demo-result-recipient-v1', origin.replace(/\/+$/, ''), token]);

export function createJobRunner(deps: JobRunnerDeps): JobRunner {
  const now = deps.now ?? Date.now;
  const doFetch = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const log = deps.log ?? (() => undefined);
  type Slot = { record: JobRecord; cancelled: boolean; delivering?: boolean; done: Promise<void>; signal: AbortSignal };
  let current: Slot | null = null;
  let device = new AbortController();
  let flushing: Promise<void> | null = null;
  // Concurrent credential hashes can settle out of order. Keep offer checks
  // in arrival order without holding a lock during execution or result POST.
  let offerChecks: Promise<unknown> = Promise.resolve();

  const pending = async () => (await deps.session.get<Record<string, HeldResult>>(PENDING_RESULTS_KEY)) ?? {};
  let changes: Promise<unknown> = Promise.resolve();
  const serialized = <T>(fn: (held: Record<string, HeldResult>) => T | Promise<T>, write = true) => {
    const op = changes.then(async () => {
      const held = await pending();
      const result = await fn(held);
      if (write) await deps.session.set(PENDING_RESULTS_KEY, held);
      return result;
    });
    changes = op.catch(() => {});
    return op;
  };
  async function delivery(result: HeldResult, outcome: DeliveryOutcome) {
    try { await deps.onDelivery?.(result, outcome); }
    catch { log('fleet delivery outcome not saved'); }
  }
  async function store(post: HeldResult, signal: AbortSignal, receipt = false) {
    return serialized(held => {
      if (signal.aborted) return false;
      if (!Object.prototype.hasOwnProperty.call(held, heldKey(post))
        && Object.keys(held).length >= MAX_HELD_RESULTS * (receipt ? 2 : 1)) return false;
      const candidate = {...held, [heldKey(post)]: post};
      const limit = MAX_RESULT_BYTES + (receipt ? MAX_RECEIPT_BYTES : 0);
      if (new TextEncoder().encode(JSON.stringify(candidate)).byteLength > limit) return false;
      Object.defineProperty(held, heldKey(post), {value: post, enumerable: true, configurable: true, writable: true});
      return true;
    });
  }

  async function hold(result: HeldResult, signal: AbortSignal): Promise<HeldResult | undefined> {
    try {
      if (await store(result, signal)) return result;
    } catch { /* Try the compact failure receipt even if storage failed. */ }
    if (signal.aborted) return;
    await delivery(result, 'delivery_quota');
    // Report the failure without echoing the unholdable output.
    const {recipient, job_id, started_at_ms, finished_at_ms, lease_expires_at_ms, workflow_hash} = result;
    const message = 'The browser could not retain the workflow result.';
    const run_result = failedResult(result.run_result.run_id, result.run_result.workflow_id, 'delivery_quota', message);
    const receipt: HeldResult = {recipient, job_id, started_at_ms, finished_at_ms, lease_expires_at_ms, workflow_hash,
      status: 'failed', run_result, error: message, failure_receipt: true};
    if (await store(receipt, signal, true).catch(() => false)) return receipt;
    // Even a storage failure must not suppress the attempt to notify the server.
    if (!signal.aborted && await post(receipt, signal) === 'delivery_pending') {
      log('fleet delivery failure could not be stored or reported');
    }
  }
  const heldKey = (post: Pick<HeldResult, 'recipient' | 'job_id'>) => post.recipient ? `${post.recipient}:${post.job_id}` : post.job_id;
  const hasResult = (record: JobRecord) =>
    serialized(held => Object.prototype.hasOwnProperty.call(held, heldKey(record)), false);

  async function recipient() {
    const to = await deps.getCredentials();
    return to ? fixtureRecipientBinding(to.origin, to.token) : undefined;
  }

  async function post(result: HeldResult, signal: AbortSignal): Promise<DeliveryOutcome> {
    const to = await deps.getCredentials();
    if (!to) return 'delivery_revoked';
    const {origin, token} = to;
    if (!result.recipient || result.recipient !== await fixtureRecipientBinding(origin, token)) {
      return 'delivery_revoked';
    }
    if (signal.aborted) return 'delivery_revoked';
    if (expired(result)) return 'delivery_expired';
    const body = {...result};
    delete body.recipient;
    delete body.failure_receipt;
    delete body.workflow_hash;
    let response: Response;
    try {
      response = await doFetch(`${origin.replace(/\/+$/, '')}/v1/fleet/jobs/${encodeURIComponent(result.job_id)}/result`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1,
          Math.min(10_000, (result.lease_expires_at_ms ?? Infinity) - now(),
            (result.finished_at_ms ?? 0) + MAX_PENDING_RESULT_MS - now())))]),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      return 'delivery_pending';
    }
    if (response.ok) return 'delivered';
    if (response.status === 401 || response.status === 403) return 'delivery_revoked';
    if (response.status === 409) {
      log('fleet result refused (HTTP 409)');
      return 'delivery_refused';
    }
    return 'delivery_pending';
  }

  const expired = (result: HeldResult) =>
    now() >= Math.min(result.lease_expires_at_ms ?? (result.finished_at_ms ?? 0) + UNLEASED_RESULT_TTL_MS,
      (result.finished_at_ms ?? 0) + MAX_PENDING_RESULT_MS);

  /** A read's result that never reached the server is no reason to refuse the job: a later lease reads again. */
  async function thrownAway(result: HeldResult) {
    if (result.recipient && (result.status === 'succeeded' || result.failure_receipt)) {
      await deps.queue?.forget('fleet:' + result.recipient, result.job_id, true);
    }
  }

  /** The job was paused, or cut short, and nothing of it ran here. */
  const pausedUnstarted = async ({recipient, job_id}: JobRecord) =>
    !!recipient && !!deps.queue?.neverStarted('fleet:' + recipient, job_id) && !!await deps.paused?.(recipient);
  const pausedPost = (record: JobRecord) =>
    interruptedPost(record, now(), 'tasks_paused', 'tasks were paused before this one started');

  /** Instead of a held result this lease did not ask for, of a job that must not run again. */
  async function conflictPost(record: JobRecord): Promise<HeldResult> {
    const {recipient, job_id, workflow_id, workflow_hash, lease_expires_at_ms} = record;
    const message = 'job_conflict';
    return {recipient, job_id, workflow_hash, lease_expires_at_ms, status: 'failed', error: message,
      run_result: {...failedResult(`fleet-${job_id}`, workflow_id, message, message),
        failure_summary: await failureSummary(workflow_hash, null, message, message)},
      started_at_ms: record.started_at_ms, finished_at_ms: now(), failure_receipt: true};
  }

  async function offer(result: HeldResult, signal: AbortSignal, key = heldKey(result), stored = true) {
    if (signal.aborted) return;
    let outcome = expired(result) ? 'delivery_expired' : await post(result, signal);
    if (signal.aborted) return;
    if (outcome === 'delivery_pending' && expired(result)) outcome = 'delivery_expired';
    const latest = await serialized(async held => {
      // While this one was on its way the job may have come back under a later lease.
      if (signal.aborted || held[key]?.lease_expires_at_ms !== result.lease_expires_at_ms) return false;
      if (outcome === 'delivery_expired' || outcome === 'delivery_refused') await thrownAway(result);
      if (outcome !== 'delivery_pending') delete held[key];
      return true;
    });
    if (stored && !latest) return;
    // Acknowledging the failure receipt did not deliver the original output.
    if (!result.failure_receipt) {
      await delivery(result, outcome);
    }
  }

  function flushPending(): Promise<void> {
    flushing ??= (async () => {
      const {signal} = device;
      const activeAtRead = current?.record.job_id;
      for (const [key, result] of await serialized(held => Object.entries(held), false)) {
        if (signal.aborted) return;
        if (activeAtRead === result.job_id || current?.record.job_id === result.job_id) continue;
        await offer(result, signal, key);
      }
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  }

  async function execute(job: FleetJobAssignment, state: Slot) {
    const record = state.record;
    const runId = `fleet-${job.job_id}`;
    const timer = deps.keepalive ? setInterval(() => void deps.keepalive?.(), KEEPALIVE_MS) : undefined;
    const deadlineSecs = job.execution_deadline_seconds && job.execution_deadline_seconds > 0 ? job.execution_deadline_seconds : DEFAULT_JOB_DEADLINE_SECS;
    const deadlineAt = Math.min(record.started_at_ms + deadlineSecs * 1000, record.lease_expires_at_ms ?? Infinity);
    const cancelled = () => state.cancelled || state.signal.aborted || now() >= deadlineAt;
    let result: RunResultLike;
    let heldBack = false;
    try {
      if (!record.recipient || record.recipient !== await recipient() || state.signal.aborted) {
        throw new Error('device changed before execution');
      }
      const terminal = await deps.wholeJob(job, deadlineAt - now(), cancelled, record.recipient);
      result = terminal.run_result;
    } catch (error) {
      heldBack = (error as { code?: string } | undefined)?.code === HELD_BACK;
      result = now() >= deadlineAt
        ? { ...failedResult(runId, job.workflow_id, 'execution_deadline_exceeded', 'execution deadline exceeded'), status: 'timed_out' }
        : failedResult(runId, job.workflow_id, 'fleet_execution_error', messageOf(error));
    } finally {
      if (timer !== undefined) clearInterval(timer);
      // Revalidation can fail before a restored waiting entry is reattached.
      if (record.recipient && deps.queue?.waitingFleet('fleet:' + record.recipient, record.job_id)) {
        await deps.queue.cancelFleet('fleet:' + record.recipient, record.job_id);
      }
    }
    if (state.signal.aborted) return;
    if (heldBack && !state.cancelled) return deliver(await pausedPost(record), state);
    if (state.cancelled && result.status !== 'cancelled') {
      result = {...failedResult(runId, job.workflow_id, 'cancelled', 'Workflow was cancelled'), status: 'cancelled'};
    }
    if (result.status !== 'succeeded' && !result.failure_summary) {
      const error = result.error as { code?: string; message?: string } | undefined;
      result.failure_summary = await failureSummary(job.workflow_hash, null, error?.code ?? 'unknown', error?.message ?? 'workflow failed');
    }
    const status = terminalStatus(result, state.cancelled);
    if (state.signal.aborted) return;
    try {
      await deps.onResult?.(job.workflow_id, status, { job_id: job.job_id, started_at_ms: record.started_at_ms, finished_at_ms: now(), result, ...(record.recipient ? {recipient: record.recipient} : {}) });
    } catch {
      log('fleet result hook failed');
    }
    await deliver({
      ...(record.recipient ? {recipient: record.recipient} : {}),
      job_id: job.job_id,
      status,
      run_result: result,
      error: terminalError(status, result),
      started_at_ms: record.started_at_ms,
      finished_at_ms: now(),
      lease_expires_at_ms: record.lease_expires_at_ms,
      workflow_hash: record.workflow_hash,
    }, state);
  }

  async function deliver(finished: HeldResult, state: Slot) {
    // Held before the record is cleared, so a restart between the two never loses the result.
    state.delivering = true;
    const stored = await hold(finished, state.signal);
    await deps.session.set(JOB_RECORD_KEY, null);
    // A check-in must not retry this held result while its first POST is in flight.
    if (stored) await offer(stored, state.signal);
  }

  function launch(job: FleetJobAssignment, slot: Slot) {
    slot.done = execute(job, slot).catch(() => {
      log('fleet job ended without a result');
    }).finally(() => { if (current === slot) current = null; });
  }

  async function cancelSlot(slot: Slot) {
    slot.cancelled = true;
    const {recipient, job_id} = slot.record;
    if (recipient) await deps.queue?.cancelFleet('fleet:' + recipient, job_id);
  }

  return {
    async onAssignments(jobs, pollRecipient) {
      const {signal} = device;
      const job = jobs[0];
      if (!job) return;
      await deps.gate?.ready;
      await deps.queue?.ready;
      if (current || typeof job.workflow_id !== 'string' || !job.job_id) return;
      const lease = job.lease_expires_at_ms;
      if (lease === undefined || !Number.isSafeInteger(lease) || lease <= now()) return;
      const {lane, single_delivery, execution_deadline_seconds, priority, contract} = job;
      const record: JobRecord = {
        job_id: job.job_id,
        workflow_id: job.workflow_id,
        workflow_hash: job.workflow_hash,
        lease_expires_at_ms: lease,
        started_at_ms: now(),
        assignment: {lane, single_delivery, execution_deadline_seconds, priority, contract},
      };
      const check = offerChecks.then(recipient);
      offerChecks = check.catch(() => undefined);
      const live = await check;
      if (!live || (pollRecipient !== undefined && pollRecipient !== live)) return;
      record.recipient = live;
      // A held result owns this job until it is delivered, even across a restart. A later lease shows
      // that the server is done with the earlier one, whose answer was lost: the job runs again if it
      // may, else its result is handed in under the new lease, the only one the server still takes. A
      // result of another revision, or too old to hand in, is thrown away; one that names no revision
      // (held before results did) may be of another.
      if (await hasResult(record)) {
        const key = heldKey(record);
        let replaced: HeldResult | undefined;
        const owned = await serialized(async held => {
          const post = held[key];
          if (!post) return false;
          if (lease <= (post.lease_expires_at_ms ?? Infinity)) return true;
          const renewed = {...post, lease_expires_at_ms: lease};
          const usable = post.workflow_hash === record.workflow_hash && !expired(renewed);
          if (!usable) await thrownAway(post);
          if (deps.queue?.mayRun('fleet:' + live, job.job_id, lease)) {
            delete held[key];
            return false;
          }
          if (!usable) replaced = post;
          held[key] = usable ? renewed : await conflictPost(record);
          return true;
        });
        if (replaced && !replaced.failure_receipt) await delivery(replaced, 'delivery_refused');
        if (owned) return;
      }
      if (signal.aborted || current) return;
      // Claim synchronously before awaiting storage, otherwise two concurrent
      // offers can both observe an empty slot and overwrite one another.
      const slot = { record, signal, cancelled: false, done: Promise.resolve() };
      current = slot;
      try {
        await deps.session.set(JOB_RECORD_KEY, record);
      } catch (error) {
        if (current === slot) current = null;
        throw error;
      }
      launch(job, slot);
    },
    onCancellations(jobIds) {
      if (current && jobIds.includes(current.record.job_id)) return cancelSlot(current);
    },
    activeJobIds: scope => current && !current.signal.aborted && (!scope || current.record.recipient === scope)
      ? [current.record.job_id] : [],
    async revoke() {
      device.abort();
      device = new AbortController();
      if (current) await cancelSlot(current);
      await deps.queue?.pruneFleet();
      const [removed] = await Promise.all([
        serialized(held => {
          const removed = Object.values(held);
          for (const key of Object.keys(held)) delete held[key];
          return removed;
        }),
        deps.session.set(JOB_RECORD_KEY, null),
      ]);
      for (const result of removed) if (!result.failure_receipt) await delivery(result, 'delivery_revoked');
    },
    isRunning: () => current !== null,
    async recover() {
      const {signal} = device;
      await deps.queue?.ready;
      const record = await deps.session.get<JobRecord | null>(JOB_RECORD_KEY);
      const owner = record?.recipient && 'fleet:' + record.recipient;
      await deps.queue?.pruneFleet(owner, record?.job_id);
      if (record && !current) {
        await deps.gate?.ready;
        deps.gate?.release(serverHolder(record.job_id));
        // A crash after hold() and before clearing the active record must not
        // replace an already finished payload with a retryable abort.
        const held = await hasResult(record);
        const waiting = owner && deps.queue?.waitingFleet(owner, record.job_id);
        if (waiting && owner) {
          const lease = record.lease_expires_at_ms;
          if (!held && record.assignment && lease && lease > now() && waiting.workflow_id === record.workflow_id
              && waiting.workflow_hash === record.workflow_hash && record.recipient === await recipient()
              && !signal.aborted && !current) {
            // Revalidate as cloud work using the original lease and absolute
            // deadline. No admission or execution is repeated for a running row.
            const job = {...record.assignment, job_id: record.job_id, workflow_id: record.workflow_id,
              workflow_hash: record.workflow_hash, lease_expires_at_ms: lease, params: waiting.params};
            current = {record, signal, cancelled: false, done: Promise.resolve()};
            launch(job, current);
            await flushPending();
            return;
          }
          await deps.queue?.cancelFleet(owner, record.job_id);
        }
        if (!held && !signal.aborted) {
          // A cancel or deadline may have committed just before the worker
          // stopped, while the result POST had not yet been put on disk.
          const status = owner && !waiting
            ? deps.queue?.status(owner, record.job_id)?.status : undefined;
          if (status !== 'cancelled' && owner && await pausedUnstarted(record)) {
            if (!waiting) await deps.queue?.forget(owner, record.job_id);
            await hold(await pausedPost(record), signal);
          } else if (status === 'cancelled' || status === 'expired') {
            const cancelled = status === 'cancelled';
            const message = cancelled ? 'Workflow was cancelled' : 'Execution deadline exceeded';
            const run = failedResult(record.job_id, record.workflow_id,
              cancelled ? 'cancelled' : 'execution_deadline_exceeded', message);
            const outcome = cancelled ? 'cancelled' : 'timed_out';
            await hold({recipient: record.recipient, job_id: record.job_id, status: outcome,
              run_result: {...run, status: outcome}, error: message, started_at_ms: record.started_at_ms,
              finished_at_ms: now(), lease_expires_at_ms: record.lease_expires_at_ms, workflow_hash: record.workflow_hash}, signal);
          } else {
            await hold(await interruptedPost(record, now()), signal);
          }
        }
        await deps.session.set(JOB_RECORD_KEY, null);
      }
      await flushPending();
    },
    flushPending,
    async expirePending() {
      const removed = await serialized(async held => {
        const expiredPosts: HeldResult[] = [];
        for (const [key, post] of Object.entries(held)) {
          if (!expired(post)) continue;
          expiredPosts.push(post);
          await thrownAway(post);
          delete held[key];
        }
        return expiredPosts;
      });
      for (const post of removed) if (!post.failure_receipt) await delivery(post, 'delivery_expired');
    },
    async idle() {
      await current?.done;
      await flushing;
    },
    async interrupt() {
      const slot = current;
      if (slot?.delivering) await slot.done;
      else if (slot?.record.recipient && await pausedUnstarted(slot.record)) {
        // Out of the queue first, so it cannot start any more; then it gives itself back as paused.
        await deps.queue?.cancelFleet('fleet:' + slot.record.recipient, slot.record.job_id);
        await slot.done;
      } else if (slot) {
        const post = await interruptedPost(slot.record, now());
        await offer(post, slot.signal, heldKey(post), false);
      }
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
export async function interruptedPost(
  record: JobRecord, at: number, code = 'extension_restarted', message = 'extension restarted mid-run',
): Promise<HeldResult> {
  return {
    ...(record.recipient ? {recipient: record.recipient} : {}),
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
    workflow_hash: record.workflow_hash,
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
