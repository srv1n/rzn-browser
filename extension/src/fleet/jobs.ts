import { failureMessage } from './activity';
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
interface HeldResult extends FleetResultPost { recipient?: string }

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
  getFixtureRecipient?: () => Promise<{origin: string; token: string} | null>;
  /** The manifest the server dispatched (exact hash); throws when it cannot be had. */
  loadManifest: (workflowId: string, workflowHash: string) => Promise<unknown>;
  wholeJob?: (job: FleetJobAssignment, deadlineMs: number, cancelled: () => boolean, recipient?: string) => Promise<{run_result: RunResultLike; workflow_hash: string; result_hash: string}>;
  /** Runs the manifest through the runner; rejects when the manifest does not load. */
  run: (manifest: unknown, params: Record<string, unknown>, options: RunJobOptions) => Promise<RunResultLike>;
  keepalive?: () => unknown;
  /** A finished job's site and status, for the three-failures-in-a-row notice (notify.ts) and the Activity page (activity.ts). */
  onResult?: (workflowId: string, status: FleetJobTerminalStatus, detail: JobOutcome) => unknown;
  onDelivery?: (post: HeldResult, outcome: DeliveryOutcome) => unknown;
  /** One job at a time with local runs (gate.ts): a job waits for a local run inside its deadline. */
  gate?: JobGate;
  queue?: SiteQueue;
  sharedQueue?: boolean;
  /** Only a known packaged read may be returned unspent after a poll race. */
  canGiveBack?: (job: FleetJobAssignment) => Promise<boolean>;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

export interface JobRunner {
  /** `FleetClientDeps.onAssignments`: starts the first job and returns once it is recorded. */
  onAssignments(jobs: FleetJobAssignment[], pollRecipient?: string): Promise<void>;
  onCancellations(jobIds: string[]): void | Promise<void>;
  activeJobIds(recipient?: string): string[];
  /** Cancel fixture work and erase undelivered payloads when the account goes away. */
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
  const serialized = <T>(fn: (held: Record<string, HeldResult>) => T, write = true) => {
    const op = changes.then(async () => {
      const held = await pending();
      const result = fn(held);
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
      if (deps.wholeJob && !Object.prototype.hasOwnProperty.call(held, heldKey(post))
        && Object.keys(held).length >= MAX_HELD_RESULTS * (receipt ? 2 : 1)) return false;
      if (deps.wholeJob) {
        const candidate = {...held, [heldKey(post)]: post};
        const limit = MAX_RESULT_BYTES + (receipt ? MAX_RECEIPT_BYTES : 0);
        if (new TextEncoder().encode(JSON.stringify(candidate)).byteLength > limit) return false;
      }
      Object.defineProperty(held, heldKey(post), {value: post, enumerable: true, configurable: true, writable: true});
      return true;
    });
  }

  async function hold(result: HeldResult, signal: AbortSignal): Promise<HeldResult | undefined> {
    try {
      if (await store(result, signal)) return result;
    } catch (error) {
      if (!deps.sharedQueue) throw error;
    }
    if (signal.aborted) return;
    await delivery(result, 'delivery_quota');
    if (!deps.sharedQueue) return;
    // Report the failure without echoing the unholdable output or its digest.
    const {recipient, job_id, started_at_ms, finished_at_ms, lease_expires_at_ms} = result;
    const message = 'The browser could not retain the workflow result.';
    const run_result = failedResult(result.run_result.run_id, result.run_result.workflow_id, 'delivery_quota', message);
    const receipt: HeldResult = {recipient, job_id, started_at_ms, finished_at_ms, lease_expires_at_ms,
      status: 'failed', run_result, error: message};
    if (await store(receipt, signal, true).catch(() => false)) return receipt;
    // Even a storage failure must not suppress the attempt to notify the server.
    if (!signal.aborted && await post(receipt, signal) === 'delivery_pending') {
      log('fleet delivery failure could not be stored or reported');
    }
  }
  const heldKey = (post: Pick<HeldResult, 'recipient' | 'job_id'>) => post.recipient ? `${post.recipient}:${post.job_id}` : post.job_id;
  const hasResult = (record: JobRecord) =>
    serialized(held => Object.prototype.hasOwnProperty.call(held, heldKey(record)), false);

  async function credentials() {
    if (deps.getFixtureRecipient) return deps.getFixtureRecipient();
    const token = await deps.getDeviceToken();
    const origin = (await deps.serverUrl()).replace(/\/+$/, '');
    return token && origin ? {origin, token} : null;
  }
  async function recipient() {
    const to = await credentials();
    return to ? fixtureRecipientBinding(to.origin, to.token) : undefined;
  }

  async function post(result: HeldResult, signal: AbortSignal): Promise<DeliveryOutcome> {
    const to = await credentials();
    if (!to) return deps.wholeJob ? 'delivery_revoked' : 'delivery_pending';
    const {origin, token} = to;
    if (deps.wholeJob && (!result.recipient || result.recipient !== await fixtureRecipientBinding(origin, token))) {
      return 'delivery_revoked';
    }
    if (signal.aborted) return 'delivery_revoked';
    if (deps.wholeJob && expired(result)) return 'delivery_expired';
    const body = {...result};
    delete body.recipient;
    let response: Response;
    try {
      response = await doFetch(`${origin}/v1/fleet/jobs/${encodeURIComponent(result.job_id)}/result`, {
        method: 'POST',
        signal: deps.wholeJob ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1,
          Math.min(10_000, (result.lease_expires_at_ms ?? Infinity) - now(),
            (result.finished_at_ms ?? 0) + MAX_PENDING_RESULT_MS - now())))]) : signal,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      return 'delivery_pending';
    }
    if (response.ok) return 'delivered';
    if (deps.wholeJob && (response.status === 401 || response.status === 403)) return 'delivery_revoked';
    if (response.status === 409) {
      log('fleet result refused (HTTP 409)');
      return 'delivery_refused';
    }
    return 'delivery_pending';
  }

  const expired = (result: HeldResult) =>
    now() >= Math.min(result.lease_expires_at_ms ?? (result.finished_at_ms ?? 0) + UNLEASED_RESULT_TTL_MS,
      deps.wholeJob ? (result.finished_at_ms ?? 0) + MAX_PENDING_RESULT_MS : Infinity);

  async function offer(result: HeldResult, signal: AbortSignal, key = heldKey(result)) {
    if (signal.aborted) return;
    const outcome = expired(result) ? 'delivery_expired' : await post(result, signal);
    if (signal.aborted) return;
    if (outcome === 'delivery_pending' && expired(result)) return;
    if (outcome !== 'delivery_pending') await serialized(held => {
      if (!signal.aborted) delete held[key];
    });
    // Acknowledging the failure receipt did not deliver the original output.
    if (deps.wholeJob && (result.run_result.error as {code?: string} | undefined)?.code !== 'delivery_quota') {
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

  async function execute(job: FleetJobAssignment, state: Slot, reservation?: Reservation) {
    const record = state.record;
    const runId = `fleet-${job.job_id}`;
    const timer = deps.keepalive ? setInterval(() => void deps.keepalive?.(), KEEPALIVE_MS) : undefined;
    let result: RunResultLike;
    let digests: {workflow_hash: string; result_hash: string} | undefined;
    const holder = serverHolder(job.job_id);
    const deadlineSecs = job.execution_deadline_seconds && job.execution_deadline_seconds > 0 ? job.execution_deadline_seconds : DEFAULT_JOB_DEADLINE_SECS;
    const executionEnd = record.started_at_ms + deadlineSecs * 1000;
    const deadlineAt = deps.wholeJob ? Math.min(executionEnd, record.lease_expires_at_ms ?? Infinity) : executionEnd;
    const site = deps.wholeJob && !deps.sharedQueue ? job.workflow_id.split('/')[0] : '';
    const cancelled = () => state.cancelled || now() >= deadlineAt || (!!reservation && !reservation.current())
      || !!site && !!deps.queue?.paused(site);
    try {
      if (deps.gate && !reservation && !deps.sharedQueue) {
        const holdUntil = record.lease_expires_at_ms ?? record.started_at_ms + SERVER_HOLD_FALLBACK_MS;
        // A local run holding the browser makes the job wait inside its deadline, as the helper does.
        if (!(await waitForGate(deps.gate, holder, holdUntil, deadlineAt, () => state.cancelled, now))) {
          throw state.cancelled
            ? new EarlyFailure('cancelled while waiting for the browser')
            : new WaitedOut();
        }
      }
      if (deps.wholeJob) {
        if (site && deps.queue?.paused(site)) throw new EarlyFailure('site paused before execution');
        if (cancelled()) throw new WaitedOut();
        if (record.recipient !== await recipient() || state.signal.aborted) throw new EarlyFailure('device changed before execution');
        const budget = Math.max(1, deadlineAt - now());
        const terminal = deps.sharedQueue
          ? await deps.wholeJob(job, budget, cancelled, record.recipient)
          : await deps.wholeJob(job, budget, cancelled);
        result = terminal.run_result;
        if (site && !state.cancelled && deps.queue?.paused(site)) throw new EarlyFailure('site paused during execution');
        if (cancelled() && !state.cancelled) throw new WaitedOut();
        if (site && !state.cancelled) deps.queue?.observe(site, result);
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
        error instanceof WaitedOut || (deps.sharedQueue && now() >= deadlineAt)
          ? { ...failedResult(runId, job.workflow_id, 'execution_deadline_exceeded', 'execution deadline exceeded'), status: 'timed_out' }
          : failedResult(runId, job.workflow_id, 'fleet_execution_error', error instanceof EarlyFailure ? error.message : messageOf(error));
    } finally {
      if (timer !== undefined) clearInterval(timer);
      if (reservation) reservation.release();
      else if (!deps.sharedQueue) deps.gate?.release(holder);
      // A recovered assignment may fail validation before its waiting entry
      // can be reattached. Never leave that entry blocking the rest of the site.
      else if (record.recipient && deps.queue?.waitingFleet('fleet:' + record.recipient, record.job_id)) {
        await deps.queue.cancelFleet('fleet:' + record.recipient, record.job_id);
      }
    }
    if (state.signal.aborted) return;
    if (deps.wholeJob && (!digests || state.cancelled)) {
      if (state.cancelled) result = failedResult(runId, job.workflow_id, 'cancelled', 'Workflow was cancelled');
      result = { ...result, run_id: job.job_id, workflow_id: job.workflow_id };
      if (result.error && typeof result.error === 'object') {
        const failure = result.error as {message?: string};
        result.error = {...failure, message: failureMessage(failure.message, undefined)};
      }
      if (state.cancelled) result.status = 'cancelled';
      digests = {
        workflow_hash: job.workflow_hash,
        result_hash: 'sha256:' + await manifestContentHash({status: result.status, output: result.output ?? null, error: result.error ?? null}),
      };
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
    const finished: HeldResult = {
      ...digests,
      ...(record.recipient ? {recipient: record.recipient} : {}),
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
    const stored = await hold(finished, state.signal);
    await deps.session.set(JOB_RECORD_KEY, null);
    // A check-in must not retry this held result while its first POST is in flight.
    if (stored) await offer(stored, state.signal);
  }

  function launch(job: FleetJobAssignment, slot: Slot, reservation?: Reservation) {
    slot.done = execute(job, slot, reservation).catch(() => {
      log('fleet job ended without a result');
    }).finally(() => { if (current === slot) current = null; });
  }

  async function cancelSlot(slot: Slot) {
    slot.cancelled = true;
    const {recipient, job_id} = slot.record;
    if (deps.sharedQueue && recipient) await deps.queue?.cancelFleet('fleet:' + recipient, job_id);
  }

  return {
    async onAssignments(jobs, pollRecipient) {
      const {signal} = device;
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
        // The pinned demo accepts only repeatable reads; the catalog consumer
        // also handles production single-delivery assignments.
        if ((!deps.sharedQueue && job.single_delivery) || record.lease_expires_at_ms === null || !Number.isSafeInteger(record.lease_expires_at_ms) || record.lease_expires_at_ms <= now()
          || typeof job.workflow_id !== 'string' || !job.job_id) return;
        if (deps.sharedQueue) {
          const {lane, single_delivery, execution_deadline_seconds, priority, contract} = job;
          record.assignment = {lane, single_delivery, execution_deadline_seconds, priority, contract};
        }
        const check = offerChecks.then(recipient);
        offerChecks = check.catch(() => undefined);
        const live = await check;
        if (!live || (pollRecipient !== undefined && pollRecipient !== live)) return;
        record.recipient = pollRecipient ?? live;
        // The held reply owns this job until delivery completes. Only the
        // single-flight flush retries it, even across a worker restart.
        if (await hasResult(record) || signal.aborted) return;
        const site = deps.sharedQueue ? '' : job.workflow_id.split('/')[0];
        if (!deps.sharedQueue && !current && (!deps.queue || deps.queue.available(site))) {
          reservation = deps.gate?.reserve(serverHolder(job.job_id), record.lease_expires_at_ms, deps.queue ? site : undefined) ?? undefined;
        }
        if (current || (!deps.sharedQueue && deps.gate && !reservation)) {
          if (current?.record.job_id === job.job_id) return;
          if (await deps.canGiveBack?.(job)) {
            const reply = await interruptedPost(record, now(), 'reservation_unavailable');
            if (!expired(reply)) await post(reply, signal);
          }
          return;
        }
      }
      // Claim synchronously before awaiting storage, otherwise two concurrent
      // offers can both observe an empty slot and overwrite one another.
      const slot = { record, signal, cancelled: false, done: Promise.resolve() };
      current = slot;
      try {
        await deps.session.set(JOB_RECORD_KEY, record);
      } catch (error) {
        reservation?.release();
        current = null;
        throw error;
      }
      launch(job, slot, reservation);
    },
    onCancellations(jobIds) {
      if (current && jobIds.includes(current.record.job_id)) return cancelSlot(current);
    },
    activeJobIds: scope => current && !current.signal.aborted && (!deps.wholeJob || !scope || current.record.recipient === scope)
      ? [current.record.job_id] : [],
    async revoke() {
      device.abort();
      device = new AbortController();
      if (current) await cancelSlot(current);
      if (deps.sharedQueue) await deps.queue?.pruneFleet();
      const [removed] = await Promise.all([
        serialized(held => {
          const removed = Object.values(held);
          for (const key of Object.keys(held)) delete held[key];
          return removed;
        }),
        deps.session.set(JOB_RECORD_KEY, null),
      ]);
      for (const result of removed) await delivery(result, 'delivery_revoked');
    },
    isRunning: () => current !== null,
    async recover() {
      const {signal} = device;
      if (deps.sharedQueue) await deps.queue?.ready;
      const record = await deps.session.get<JobRecord | null>(JOB_RECORD_KEY);
      const owner = record?.recipient && 'fleet:' + record.recipient;
      if (deps.sharedQueue) await deps.queue?.pruneFleet(owner, record?.job_id);
      if (record && !current) {
        await deps.gate?.ready;
        deps.gate?.release(serverHolder(record.job_id));
        // A crash after hold() and before clearing the active record must not
        // replace an already finished payload with a retryable abort.
        const held = await hasResult(record);
        const waiting = deps.sharedQueue && owner && deps.queue?.waitingFleet(owner, record.job_id);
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
          const status = deps.sharedQueue && owner && !waiting
            ? deps.queue?.status(owner, record.job_id)?.status : undefined;
          if (status === 'cancelled' || status === 'expired') {
            const cancelled = status === 'cancelled';
            const message = cancelled ? 'Workflow was cancelled' : 'Execution deadline exceeded';
            const run = failedResult(record.job_id, record.workflow_id,
              cancelled ? 'cancelled' : 'execution_deadline_exceeded', message);
            const outcome = cancelled ? 'cancelled' : 'timed_out';
            await hold({recipient: record.recipient, job_id: record.job_id, status: outcome,
              run_result: {...run, status: outcome}, error: message, started_at_ms: record.started_at_ms,
              finished_at_ms: now(), lease_expires_at_ms: record.lease_expires_at_ms}, signal);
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
      const removed = await serialized(held => {
        const expiredPosts: HeldResult[] = [];
        for (const [key, post] of Object.entries(held)) {
          if (!expired(post)) continue;
          expiredPosts.push(post);
          delete held[key];
        }
        return expiredPosts;
      });
      for (const post of removed) await delivery(post, 'delivery_expired');
    },
    async idle() {
      await current?.done;
      await flushing;
    },
    async interrupt() {
      const slot = current;
      if (slot?.delivering) await slot.done;
      else if (slot) await offer(await interruptedPost(slot.record, now()), slot.signal);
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
export async function interruptedPost(record: JobRecord, at: number, code: 'extension_restarted' | 'reservation_unavailable' = 'extension_restarted'): Promise<HeldResult> {
  const message = code === 'extension_restarted' ? 'extension restarted mid-run' : 'browser reservation unavailable before start';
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

