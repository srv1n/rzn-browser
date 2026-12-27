// One local and fleet queue per extension worker. Site slots are independent; waiting jobs
// and compact terminal state survive worker restarts in the session journal.
import { normalizeSiteKey } from './siteSlots';
import { activeSitePauses, type KeyValueStore } from './catalog';
import type { FleetSitePause, JobEnvelope, RunResultLike } from './contract';
import { manifestContentHash } from './manifestHash';
import { localHolder, type JobGate, type Reservation } from './gate';
import { QUEUE_JOURNAL_KEY, queueJournalFits, readQueueJournal, type QueueJournal } from './queueJournal';

export const QUEUE_LIMIT = 32;
export const HISTORY_LIMIT = 128;
export const CHALLENGE_COOLDOWN_MS = 15 * 60_000;
export const MAX_QUEUE_WAIT_MS = 10 * 60_000;
export const QUEUE_ABORT_GRACE_MS = 2_000;
const COOLDOWNS = 'fleet.siteCooldowns';
const NO_DEADLINE = Number.MAX_SAFE_INTEGER;
const RECONNECT_MS = 2 * 60_000;
/**
 * How long an ended server job is remembered. The server deletes a job whose final result it accepted
 * (backend `crates/rzn-fleet/src/routes/results.rs`, "DELETE FROM fleet_jobs"), and hands any other out
 * only until `queue_expires_at` (`routes/poll.rs`): 6 h after the submit by default (`submit.rs`,
 * DEFAULT_QUEUE_TTL_MS), a day for the longest, the daily canary (`release.rs`). Twice that here.
 */
const FINISHED_MS = 48 * 60 * 60_000;
const FINISHED = 'fleet.finishedJobs';
/**
 * A job that may have changed something and must not run again; or, `cut`, a read that stopped the worker twice.
 * `begun`: saved before its first step, and no result seen since. How it ended is not known.
 */
interface Finished { until: number; cut?: true; begun?: true }

export interface QueueRequest {
  requester: string;
  jobId: string;
  site: string;
  account: string;
  payload: unknown;
  /** Absolute execution deadline. The queue independently limits time spent waiting. */
  deadlineMs?: number;
  onTerminal?: (reply: QueueReply) => void;
}

export interface DurableQueueRequest extends Omit<QueueRequest, 'payload'> {
  job: JobEnvelope;
  /** The job only reads: it runs again whenever the server hands it out again; after a worker restart cut it off, once. */
  rerun?: boolean;
  /** When the server's lease ends. A later one shows that the server handed the job out again. */
  leaseMs?: number;
}

export interface QueueReply {
  job_id: string;
  /** succeeded = a whole-job envelope is available. See result for the workflow outcome. */
  status: 'queued' | 'running' | 'backpressure' | 'succeeded' | 'failed' | 'cancelled' | 'expired' | 'interrupted';
  error_code?: string;
  result?: unknown;
}

/** Thrown by a run that has done nothing yet and gives its job back: the job may be queued again at once. */
export class HeldBack extends Error { readonly code = HELD_BACK; }
export const HELD_BACK = 'held_back';
/** An earlier run of a job that may change something was cut off: it is not run again. */
export const OUTCOME_UNKNOWN = 'outcome_unknown';

type Run = (remainingMs: number, isCancelled: () => boolean, reservation: Reservation) => Promise<unknown>;
export interface QueueExecution {
  run: Run;
  onTerminal?: QueueRequest['onTerminal'];
  /** True only after the old run can no longer use its broker capability or tab. */
  abort?: () => boolean | Promise<boolean>;
}
type DurableExecutor = (requester: string, job: JobEnvelope) => QueueExecution;
interface Entry {
  requester: string;
  site: string;
  deadline: number;
  waitUntil: number;
  fingerprint: string;
  execution?: QueueExecution;
  onTerminal?: QueueRequest['onTerminal'];
  reply: QueueReply;
  forgetAt?: number;
  durable: boolean;
  rerun?: boolean;
  /** A worker restart cut an earlier run off. A second one ends it: the job itself may be what stops the worker. */
  cut?: boolean;
  leaseMs?: number;
  admitted: boolean;
  job?: JobEnvelope;
  lease?: Reservation;
  started?: boolean;
  abortAt?: number;
  aborting?: boolean;
  resolveDrain?: () => void;
}

const key = (requester: string, jobId: string) => JSON.stringify([requester, jobId]);
const isFleet = (requester: string) => requester.startsWith('fleet:');

// Inputs arrive as JSON. Sort keys so a reconnect may reserialize the same object.
function fingerprint(site: string, account: string, payload: unknown): string {
  return JSON.stringify([site, account, payload], (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  });
}

function compactReply({ result, ...reply }: QueueReply): QueueReply {
  if (result === undefined || reply.status !== 'succeeded') return reply;
  const status = (result as {run_result?: RunResultLike})?.run_result?.status;
  if (status === 'timed_out') return {...reply, status: 'expired'};
  if (status === 'cancelled' || status === 'failed') return {...reply, status};
  if (status === 'policy_blocked') return {...reply, status: 'failed'};
  return {...reply, error_code: 'result_unavailable'};
}

export function createSiteQueue(
  gate: JobGate, kv: KeyValueStore, now = Date.now, {session}: {session?: KeyValueStore} = {},
) {
  const records = new Map<string, Entry>();
  const waiting = new Map<string, Entry[]>();
  const active = new Map<string, Entry>();
  let queueId: string | undefined;
  let writes = Promise.resolve();
  let admissions = Promise.resolve();
  let executor: DurableExecutor | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let initialized = false;
  let unavailable = false;
  /** The list of ended jobs could not be saved. No server job is taken until a save works again. */
  let storageFailing = false;
  let finished: Record<string, Finished> = {};
  let pauses = new Map<string, number>();
  const cooldowns = new Map<string, number>();

  function failedStorage() {
    if (unavailable) return;
    unavailable = true;
    pump();
  }

  function snapshot(): QueueJournal {
    const journal: QueueJournal = {version: 1, id: queueId!, entries: [], manifests: {}};
    for (const entry of records.values()) {
      if (!entry.durable) continue;
      let reply = compactReply(entry.reply);
      if (entry.lease && reply.status === 'queued') reply = {...reply, status: 'running'};
      const row = {requester: entry.requester, site: entry.site, fingerprint: entry.fingerprint,
        deadline: entry.deadline, waitUntil: entry.waitUntil, reply, forgetAt: entry.forgetAt, rerun: entry.rerun, cut: entry.cut, leaseMs: entry.leaseMs, started: entry.started};
      if (reply.status === 'queued' && entry.job?.manifest) {
        const {manifest, ...job} = entry.job;
        journal.manifests[job.workflow_hash] = manifest;
        journal.entries.push({...row, job});
      } else journal.entries.push(row);
    }
    return journal;
  }

  function checkpoint(state = snapshot()): Promise<void> {
    if (!session || unavailable) return Promise.reject(new Error('queue storage unavailable'));
    const commit = writes.then(() => session.set(QUEUE_JOURNAL_KEY, state));
    writes = commit;
    void commit.catch(failedStorage);
    return commit;
  }

  function updatePauses(next: FleetSitePause[]) {
    pauses = new Map();
    for (const p of next) {
      const site = normalizeSiteKey(p.system);
      pauses.set(site, Math.max(pauses.get(site) ?? 0, p.until_ms ?? Infinity));
    }
    pump();
  }

  function pausedUntil(site: string) {
    return Math.max(pauses.get(site) ?? 0, cooldowns.get(site) ?? 0);
  }

  function observe(site: string, result?: RunResultLike) {
    const summary = result?.failure_summary as {error_class?: string} | undefined;
    const error = result?.error as {code?: string; message?: string} | undefined;
    if (!/site_challenge/i.test([summary?.error_class, error?.code, error?.message].join(' '))) return;
    const name = normalizeSiteKey(site);
    cooldowns.set(name, Math.max(cooldowns.get(name) ?? 0, now() + CHALLENGE_COOLDOWN_MS));
    for (const [s, until] of cooldowns) if (until <= now()) cooldowns.delete(s);
    void kv.set(COOLDOWNS, Object.fromEntries(cooldowns)).catch(failedStorage);
  }

  const cutOffRead = (entry: Entry) => entry.reply.status === 'interrupted' && entry.rerun === true && !entry.cut;

  const marked = (entry: Entry) => isFleet(entry.requester) && entry.durable && !entry.rerun;

  // One save at a time, each with all that is known at its turn: sites run side by side, and an older copy must not land last.
  let listWrites: Promise<unknown> = Promise.resolve();
  function saveList(undo?: () => void): Promise<void> {
    const save = listWrites.then(async () => {
      try { await kv.set(FINISHED, {...finished}); }
      catch (error) { undo?.(); throw error; }
    });
    listWrites = save.catch(() => undefined);
    return save;
  }

  function keep(id: string, how: Omit<Finished, 'until'>, undo?: () => void): Promise<void> {
    for (const [other, row] of Object.entries(finished)) if (row.until <= now()) delete finished[other];
    finished[id] = {until: now() + FINISHED_MS, ...how};
    return saveList(undo);
  }

  /** Nothing of it ran. If this cannot be saved the job is refused after a restart, never the other way round. */
  function dropMark(entry: Entry): Promise<void> | undefined {
    const id = key(entry.requester, entry.reply.job_id);
    if (!marked(entry) || !finished[id]) return;
    delete finished[id];
    return saveList().catch(() => { storageFailing = true; });
  }

  /** Before the first step: an extension reload or update clears the journal, and no code of ours runs then. */
  async function markBegun(entry: Entry): Promise<void> {
    const id = key(entry.requester, entry.reply.job_id);
    try { await keep(id, {begun: true}, () => { delete finished[id]; }); }
    catch {
      storageFailing = true;
      throw new HeldBack();
    }
  }

  /** Kept in local storage, so a restart of the worker or of the browser does not lose it. */
  async function remember(entry: Entry): Promise<void> {
    if (!isFleet(entry.requester) || !entry.durable) return;
    const {status, error_code} = compactReply(entry.reply);
    const id = key(entry.requester, entry.reply.job_id);
    if (error_code === HELD_BACK || (!entry.started && finished[id]?.begun)) return dropMark(entry);
    // Nothing ran, or it only reads: the server's next hand-out decides, except after a second cut.
    const cut = status === 'interrupted' && entry.cut;
    if ((status === 'cancelled' && !entry.started) || (entry.rerun && !cut)) return;
    const begun = status === 'interrupted' && marked(entry);
    await keep(id, {...(cut && {cut}), ...(begun && {begun})}).catch(error => { failedStorage(); throw error; });
  }

  function finish(entry: Entry, outcome: Omit<QueueReply, 'job_id'>, persist = true) {
    if (entry.forgetAt !== undefined) return;
    entry.reply = {job_id: entry.reply.job_id, ...outcome};
    entry.job = undefined;
    entry.forgetAt = now() + RECONNECT_MS;
    if (entry.lease && outcome.status !== 'succeeded') {
      entry.lease.fence?.();
      entry.abortAt = (outcome.status === 'expired' ? Math.min(now(), entry.deadline) : now()) + QUEUE_ABORT_GRACE_MS;
    }
    const settled = Promise.all([remember(entry), persist && entry.durable && !unavailable ? checkpoint() : undefined]);
    // Record cancellation immediately for crash recovery, but do not tell the
    // local requester cleanup is complete until the runner or broker releases.
    const drain = entry.durable && !isFleet(entry.requester) && entry.lease && outcome.status === 'cancelled'
      ? new Promise<void>(resolve => { entry.resolveDrain = resolve; }) : undefined;
    const notify = entry.onTerminal;
    entry.onTerminal = undefined;
    void Promise.all([settled, drain]).then(() => {
      try { notify?.(entry.reply); } catch { /* status is still available on reconnect */ }
    }, () => {
      try { notify?.({job_id: entry.reply.job_id, status: 'failed', error_code: 'queue_unavailable'}); } catch { /* best effort */ }
    });
  }

  function release(entry: Entry, lease: Reservation) {
    lease.release();
    if (active.get(entry.site) !== entry) return;
    active.delete(entry.site);
    entry.resolveDrain?.();
    entry.resolveDrain = undefined;
    entry.lease = undefined;
    entry.execution = undefined;
    // Eligible sites launch independently. Preserve arrival order within each site.
    const rest = waiting.get(entry.site);
    if (rest) {
      waiting.delete(entry.site);
      waiting.set(entry.site, rest);
    }
    pump();
  }

  async function run(entry: Entry, lease: Reservation) {
    const cancelled = () => active.get(entry.site) !== entry || entry.forgetAt !== undefined || !lease.current()
      || now() >= entry.deadline || unavailable || pausedUntil(entry.site) > now();
    try {
      if (cancelled()) {
        finish(entry, now() >= entry.deadline ? {status: 'expired'} : {status: 'failed', error_code: 'reservation_lost'});
        return;
      }
      entry.reply = {job_id: entry.reply.job_id, status: 'running'};
      if (marked(entry)) {
        await markBegun(entry);
        // Cancelled, out of time or paused while that was saved: nothing ran. A person's cancel is already its answer.
        if (cancelled()) throw new HeldBack();
      }
      entry.started = true;
      const result = await entry.execution!.run(entry.deadline - now(), cancelled, lease);
      if (now() >= entry.deadline) finish(entry, {status: 'expired'});
      else if (cancelled()) finish(entry, {status: 'failed', error_code: 'reservation_lost'});
      else {
        observe(entry.site, (result as {run_result?: RunResultLike})?.run_result);
        finish(entry, {status: 'succeeded', result});
      }
    } catch (error) {
      const heldBack = error instanceof HeldBack;
      finish(entry, now() >= entry.deadline ? {status: 'expired'} : {status: 'failed', error_code: heldBack ? HELD_BACK : 'runner_failed'});
      // Nothing ran, so there is no reply to keep: the server may hand the same job out again.
      if (entry.reply.error_code === HELD_BACK) entry.forgetAt = now();
      // It ended (cancelled, out of time) after the last look and before its first step.
      else if (heldBack) await dropMark(entry);
    } finally {
      release(entry, lease);
    }
  }

  function start(entry: Entry, lease: Reservation) {
    active.set(entry.site, entry);
    entry.lease = lease;
    if (entry.durable) {
      // No page operation (nor running acknowledgement) before the durable claim.
      void checkpoint().then(() => run(entry, lease), () => release(entry, lease));
    } else {
      entry.reply = {job_id: entry.reply.job_id, status: 'running'};
      void Promise.resolve().then(() => run(entry, lease));
    }
  }

  function tryAbort(entry: Entry) {
    const {execution, lease} = entry;
    if (!entry.started || !execution?.abort || entry.aborting || !lease) return;
    entry.aborting = true;
    void Promise.resolve().then(() => {
      if (active.get(entry.site) === entry) return execution.abort?.();
    }).then(fenced => {
      if (fenced === true) release(entry, lease);
    }, () => { /* No positive fence: wait for the existing runner to settle. */ });
  }

  function pump() {
    clearTimeout(timer);
    const at = now();
    let wake = NO_DEADLINE;
    let removedDurable = false;
    for (const [id, entry] of records) {
      const held = active.get(entry.site) === entry;
      if (entry.deadline <= at) finish(entry, {status: 'expired'});
      else if (!held && entry.waitUntil <= at) finish(entry, {status: 'backpressure'});
      if (unavailable) finish(entry, {status: 'failed', error_code: 'queue_unavailable'});
      else if (held && pausedUntil(entry.site) > at) {
        finish(entry, {status: 'failed', error_code: marked(entry) && !entry.started ? HELD_BACK : 'reservation_lost'});
      }
      if (entry.forgetAt !== undefined && entry.forgetAt <= at && !held) {
        records.delete(id);
        removedDurable ||= entry.durable;
      } else if (entry.forgetAt === undefined) {
        wake = Math.min(wake, entry.deadline, held ? NO_DEADLINE : entry.waitUntil);
      } else if (!held) wake = Math.min(wake, entry.forgetAt);
      else if (entry.started && !entry.aborting && entry.execution?.abort && entry.abortAt !== undefined) {
        if (entry.abortAt <= at) tryAbort(entry);
        else wake = Math.min(wake, entry.abortAt);
      }
    }
    if (removedDurable && !unavailable) void checkpoint().catch(() => undefined);

    for (const [site, line] of waiting) {
      const pending = line.filter(e => e.forgetAt === undefined);
      if (!pending.length) { waiting.delete(site); continue; }
      waiting.set(site, pending);
      if (!initialized || unavailable || active.has(site)) continue;
      const until = pausedUntil(site);
      if (until > at) { wake = Math.min(wake, until); continue; }
      const entry = pending[0];
      if (!entry.admitted) continue;
      if (!entry.execution) {
        // Restored cloud work keeps its place in line, but the desktop executor
        // must never consume it. Fleet recovery verifies the device and lease
        // before reattaching the original job's execution and result callback.
        if (!entry.job || !executor || isFleet(entry.requester)) continue;
        try {
          entry.execution = executor(entry.requester, entry.job);
          entry.onTerminal ??= entry.execution.onTerminal;
        }
        catch {
          finish(entry, {status: 'failed', error_code: 'runner_failed'});
          wake = Math.min(wake, at);
          continue;
        }
      }
      const lease = gate.reserve(localHolder('queue'), entry.deadline, site);
      if (!lease) {
        // An external holder (e.g. a cloud job or agent session) may release early.
        wake = Math.min(wake, at + 250);
        continue;
      }
      pending.shift();
      if (!pending.length) waiting.delete(site);
      start(entry, lease);
    }
    if (wake < NO_DEADLINE) timer = setTimeout(pump, Math.min(2_147_483_647, Math.max(0, wake - now())));
  }

  function wait(entry: Entry) {
    const line = waiting.get(entry.site) ?? [];
    line.push(entry);
    waiting.set(entry.site, line);
  }

  const ready = Promise.all([
    gate.ready, activeSitePauses(kv, now()), kv.get<Record<string, number>>(COOLDOWNS),
    session && readQueueJournal(session), kv.get<typeof finished>(FINISHED),
  ]).then(async ([, stored, local, journal, ended]) => {
    finished = ended ?? {};
    for (const [site, until] of Object.entries(local ?? {})) if (until > now()) cooldowns.set(normalizeSiteKey(site), until);
    if (journal) {
      queueId = journal.id;
      for (const row of journal.entries) {
        if (row.forgetAt !== undefined && row.forgetAt <= now()) continue;
        const entry: Entry = {...row, site: normalizeSiteKey(row.site), durable: true, admitted: true,
          job: row.job && {...row.job, manifest: journal.manifests[row.job.workflow_hash]}};
        records.set(key(entry.requester, entry.reply.job_id), entry);
        if (entry.reply.status === 'running') {
          entry.started = true;
          finish(entry, {status: 'interrupted'}, false);
        }
        if (entry.reply.status === 'queued') wait(entry);
      }
      // Save the queue identity and interruption records before routing or starting work.
      await checkpoint();
    }
    initialized = true;
    updatePauses(stored);
  }).catch(failedStorage);

  function failure(job_id: string, error_code: string): QueueReply { return {job_id, status: 'failed', error_code}; }

  function admit(
    request: Omit<QueueRequest, 'payload'> & {rerun?: boolean; leaseMs?: number}, signature: string, execution?: QueueExecution, job?: JobEnvelope,
  ): {reply: QueueReply; entry?: Entry} {
    pump();
    const {requester, jobId, account, deadlineMs = NO_DEADLINE} = request;
    const site = typeof request.site === 'string' ? normalizeSiteKey(request.site) : '';
    if (![requester, jobId, site].every(s => typeof s === 'string' && s.trim() && s.length <= 256)
      || typeof account !== 'string' || account.length > 256 || !Number.isSafeInteger(deadlineMs)) return {reply: failure(jobId, 'invalid_request')};
    if (unavailable) return {reply: failure(jobId, 'queue_unavailable')};
    const id = key(requester, jobId);
    const known = records.get(id);
    if (known) return {reply: known.fingerprint === signature ? known.reply : failure(jobId, 'job_conflict')};
    const at = now();
    if (deadlineMs <= at) return {reply: {job_id: jobId, status: 'expired'}};
    const live = [...records.values()].filter(e => e.forgetAt === undefined);
    // Never evict an unexpired reply to accept more work: retries must not re-execute it.
    // Reserve room for another site even before stored pauses are loaded.
    if (live.length >= QUEUE_LIMIT || live.filter(e => e.site === site).length >= QUEUE_LIMIT - 1
      || records.size >= HISTORY_LIMIT) return {reply: {job_id: jobId, status: 'backpressure'}};
    const entry: Entry = {
      requester, site, onTerminal: request.onTerminal ?? execution?.onTerminal,
      deadline: deadlineMs, waitUntil: at + MAX_QUEUE_WAIT_MS,
      fingerprint: signature, execution, job, durable: !!job, rerun: request.rerun, leaseMs: request.leaseMs, admitted: !job, reply: {job_id: jobId, status: 'queued'},
    };
    records.set(id, entry);
    wait(entry);
    return {reply: entry.reply, entry};
  }

  function submit(request: QueueRequest, execute: Run): QueueReply {
    let signature: string;
    try { signature = fingerprint(typeof request.site === 'string' ? normalizeSiteKey(request.site) : '', request.account, request.payload); }
    catch { return failure(request.jobId, 'invalid_request'); }
    if (new TextEncoder().encode(signature).byteLength > 1024 * 1024 + 4096) return failure(request.jobId, 'request_too_large');
    const {entry, reply} = admit(request, signature, {run: execute});
    pump();
    return entry?.reply ?? reply;
  }

  function submitDurable(request: DurableQueueRequest, execution?: QueueExecution): Promise<QueueReply> {
    // Hashing is asynchronous, but it must not reorder admissions submitted to one site.
    const result = admissions.then(() => admitDurably(request, execution));
    admissions = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * Whether a server job that was here before may run under this lease. Yes when nothing of it ran, or
   * when it only reads and did not stop the worker twice; for a job still on record only under a later
   * lease than before. The check-in asks this too, before it drops a held result.
   */
  function mayRun(requester: string, jobId: string, leaseMs = 0): boolean {
    pump();
    if (!initialized || unavailable) return false;
    const id = key(requester, jobId);
    const known = records.get(id);
    if (known && (known.forgetAt === undefined || known.lease)) return false;
    if (finished[id]?.until > now()) return false;
    // Ended and not in `finished`: given back, cancelled before it started, or a read.
    return !known || leaseMs > (known.leaseMs ?? Infinity);
  }

  /** Nothing of this server job ran here: not under this lease, and no write under an earlier one. */
  function neverStarted(requester: string, jobId: string): boolean {
    pump();
    if (!initialized || unavailable) return false;
    const id = key(requester, jobId);
    const known = records.get(id);
    if (known) return !known.started && !known.lease;
    return !(finished[id]?.until > now());
  }

  /** The job is given back unstarted: it runs when the server hands it out again. */
  async function forget(requester: string, jobId: string): Promise<void> {
    await ready;
    const id = key(requester, jobId);
    const known = records.get(id);
    if (known?.forgetAt !== undefined) known.forgetAt = now();
    if (finished[id]) {
      delete finished[id];
      await saveList().catch(error => { failedStorage(); throw error; });
    }
    pump();
  }

  function waitingFleet(requester: string, jobId: string): JobEnvelope | undefined {
    const entry = records.get(key(requester, jobId));
    if (!isFleet(requester) || entry?.reply.status !== 'queued' || entry.execution || entry.lease) return;
    return structuredClone(entry.job);
  }

  function submitFleet(request: DurableQueueRequest, execution: QueueExecution): Promise<QueueReply> {
    if (!isFleet(request.requester)) return Promise.resolve(failure(request.jobId, 'invalid_request'));
    return submitDurable(request, execution);
  }

  async function admitDurably(request: DurableQueueRequest, execution?: QueueExecution): Promise<QueueReply> {
    await ready;
    const {jobId} = request;
    try {
      if (!session || unavailable || !queueId) return failure(jobId, 'queue_unavailable');
      const job = structuredClone(request.job);
      const {manifest, ...jobRef} = job;
      if (!manifest || jobId !== jobRef.job_id || !/^[a-f0-9]{64}$/.test(jobRef.workflow_hash)) return failure(jobId, 'invalid_request');
      const signature = await manifestContentHash([normalizeSiteKey(request.site), request.account, jobRef]);
      const restored = records.get(key(request.requester, jobId));
      if (execution && isFleet(request.requester) && restored?.reply.status === 'queued'
          && !restored.execution && !restored.lease) {
        if (restored.fingerprint !== signature || restored.site !== normalizeSiteKey(request.site)
            || restored.deadline !== request.deadlineMs) return failure(jobId, 'job_conflict');
        restored.execution = execution;
        restored.onTerminal = request.onTerminal ?? execution.onTerminal;
        pump();
        await writes;
        return restored.reply;
      }
      const id = key(request.requester, jobId);
      const known = records.get(id);
      const cut = !!known && cutOffRead(known);
      if (isFleet(request.requester) && !known?.lease && (!known || known.forgetAt !== undefined)) {
        // Before 27 Dec 2026 finished reads were kept here too.
        if (request.rerun && !finished[id]?.cut) delete finished[id];
        if (mayRun(request.requester, jobId, request.leaseMs)) records.delete(id);
        else if ((finished[id]?.until ?? 0) > now()) return failure(jobId, finished[id].begun ? OUTCOME_UNKNOWN : 'job_conflict');
      }
      const {entry, reply} = admit(request, signature, execution, job);
      if (entry && cut) entry.cut = true;
      if (!entry) {
        await writes;
        return reply;
      }
      const state = snapshot();
      let fits = false;
      try { fits = queueJournalFits(state); } catch { /* Cannot safely budget this input. */ }
      if (!fits) {
        records.delete(key(entry.requester, entry.reply.job_id));
        const line = waiting.get(entry.site);
        if (line) waiting.set(entry.site, line.filter(candidate => candidate !== entry));
        pump();
        return {job_id: jobId, status: 'backpressure'};
      }
      await checkpoint(state);
      entry.admitted = true;
      pump();
      return entry.reply;
    } catch {
      return failure(jobId, unavailable ? 'queue_unavailable' : 'invalid_request');
    }
  }

  function status(requester: string, jobId: string): QueueReply | null {
    pump();
    return records.get(key(requester, jobId))?.reply ?? null;
  }

  function cancel(requester: string, jobId: string): QueueReply | null {
    pump();
    const entry = records.get(key(requester, jobId));
    if (!entry) return null;
    finish(entry, {status: entry.deadline <= now() ? 'expired' : 'cancelled'});
    pump();
    return entry.reply;
  }

  async function durableReply(operation: typeof status, requester: string, jobId: string) {
    await ready;
    try {
      operation(requester, jobId);
      await writes;
      const entry = records.get(key(requester, jobId));
      if (unavailable) return failure(jobId, 'queue_unavailable');
      if (entry?.resolveDrain) return {job_id: jobId, status: 'running' as const};
      return entry?.reply ?? null;
    } catch { return failure(jobId, 'queue_unavailable'); }
  }

  return {
    ready, submit, submitDurable, submitFleet, waitingFleet, mayRun, neverStarted, forget, updatePauses, observe, status, cancel,
    position(requester: string, jobId: string): number | undefined {
      pump();
      const entry = records.get(key(requester, jobId));
      if (!entry || entry.forgetAt !== undefined) return;
      if (active.get(entry.site) === entry) return 0;
      const index = waiting.get(entry.site)?.indexOf(entry) ?? -1;
      return index < 0 ? undefined : index + 1;
    },
    async cancelFleet(requester: string, jobId: string) {
      if (!isFleet(requester)) return;
      // Cancellation can race a still-hashing admission.
      await admissions;
      await durableReply(cancel, requester, jobId);
    },
    async pruneFleet(requester?: string, jobId?: string) {
      await ready;
      for (const entry of records.values()) {
        if (isFleet(entry.requester) && !entry.execution && entry.reply.status === 'queued'
            && (entry.requester !== requester || entry.reply.job_id !== jobId)) {
          finish(entry, {status: 'cancelled'});
        }
      }
      pump();
      await writes;
    },
    async queueId(): Promise<string> {
      await ready;
      if (!queueId || unavailable) throw new Error('queue storage unavailable');
      return queueId;
    },
    setDurableExecutor(execute: DurableExecutor): void { executor = execute; pump(); },
    statusDurable: (requester: string, jobId: string) => durableReply(status, requester, jobId),
    cancelDurable: (requester: string, jobId: string) => durableReply(cancel, requester, jobId),
    storageFailing: () => storageFailing || unavailable,
    /** Before each check-in: tries the save again, so jobs go on by themselves once it works. */
    async retryStorage(): Promise<void> {
      if (storageFailing) await saveList().then(() => { storageFailing = false; }, () => undefined);
    },
    paused: (site: string) => unavailable || pausedUntil(normalizeSiteKey(site)) > now(),
    canPoll(): boolean {
      pump();
      // The destination is unknown until assignment. The fleet owns a separate
      // single flight, but still has to reserve the actual site before starting.
      return initialized && !unavailable && !storageFailing && !gate.hasExclusiveHold() && records.size < HISTORY_LIMIT
        && [...records.values()].filter(e => e.forgetAt === undefined).length < QUEUE_LIMIT;
    },
    available(site?: string): boolean {
      pump();
      const name = site && normalizeSiteKey(site);
      return initialized && !unavailable && gate.available(site) &&
        (!name ? active.size === 0 : !active.has(name) && !waiting.has(name) && pausedUntil(name) <= now());
    },
  };
}

export type SiteQueue = ReturnType<typeof createSiteQueue>;
