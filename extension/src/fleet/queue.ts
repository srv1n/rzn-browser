// One in-memory local queue per extension worker. A reconnect on the same pairing
// sees its own pending work and recent replies. A worker restart is a new attempt
// boundary: no persisted executable closures, payloads or local outputs.
import { normalizeSiteKey } from './siteSlots';
import { activeSitePauses, type KeyValueStore } from './catalog';
import type { FleetSitePause, RunResultLike } from './contract';
import { localHolder, type JobGate, type Reservation } from './gate';

export const QUEUE_LIMIT = 32;
export const HISTORY_LIMIT = 128;
export const CHALLENGE_COOLDOWN_MS = 15 * 60_000;
const COOLDOWNS = 'fleet.siteCooldowns';
const NO_DEADLINE = Number.MAX_SAFE_INTEGER;
const RECONNECT_MS = 2 * 60_000;

export interface QueueRequest {
  requester: string;
  jobId: string;
  site: string;
  account: string;
  payload: unknown;
  /** Absolute epoch time, including time spent waiting. */
  deadlineMs?: number;
  onTerminal?: (reply: QueueReply) => void;
}

export interface QueueReply {
  job_id: string;
  /** succeeded = a whole-job envelope is available. See result for the workflow outcome. */
  status: 'queued' | 'running' | 'backpressure' | 'succeeded' | 'failed' | 'cancelled' | 'expired';
  error_code?: string;
  result?: unknown;
}

type Run = (remainingMs: number, isCancelled: () => boolean) => Promise<unknown>;
interface Entry {
  site: string;
  deadline: number;
  fingerprint: string;
  run?: Run;
  onTerminal?: QueueRequest['onTerminal'];
  reply: QueueReply;
  forgetAt?: number;
}

const key = (requester: string, jobId: string) => JSON.stringify([requester, jobId]);
const siteKey = (site: string) => normalizeSiteKey(site) ?? '';

// Inputs arrive as JSON. Sort keys so a reconnect may reserialize the same object.
function fingerprint(site: string, account: string, payload: unknown): string {
  return JSON.stringify([site, account, payload], (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  });
}

export function createSiteQueue(gate: JobGate, kv: KeyValueStore, now = Date.now) {
  const records = new Map<string, Entry>();
  const waiting = new Map<string, Entry[]>();
  const active = new Map<string, Entry>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let initialized = false;
  let unavailable = false;
  let pauses = new Map<string, number>();
  const cooldowns = new Map<string, number>();

  function updatePauses(next: FleetSitePause[]) {
    pauses = new Map();
    for (const p of next) {
      const site = siteKey(p.system);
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
    const name = siteKey(site);
    cooldowns.set(name, Math.max(cooldowns.get(name) ?? 0, now() + CHALLENGE_COOLDOWN_MS));
    for (const [s, until] of cooldowns) if (until <= now()) cooldowns.delete(s);
    void kv.set(COOLDOWNS, Object.fromEntries(cooldowns)).catch(() => { unavailable = true; pump(); });
  }

  function finish(entry: Entry, outcome: Omit<QueueReply, 'job_id'>) {
    if (entry.forgetAt !== undefined) return;
    entry.reply = {job_id: entry.reply.job_id, ...outcome};
    entry.run = undefined;
    entry.forgetAt = (entry.deadline === NO_DEADLINE ? now() : Math.max(entry.deadline, now())) + RECONNECT_MS;
    const notify = entry.onTerminal;
    entry.onTerminal = undefined;
    if (notify) queueMicrotask(() => {
      try { notify(entry.reply); } catch { /* status is still available on reconnect */ }
    });
  }

  async function run(entry: Entry, lease: Reservation) {
    const cancelled = () => active.get(entry.site) !== entry || entry.forgetAt !== undefined || !lease.current()
      || now() >= entry.deadline || unavailable || pausedUntil(entry.site) > now();
    try {
      const result = cancelled() ? undefined : await entry.run!(entry.deadline - now(), cancelled);
      if (now() >= entry.deadline) finish(entry, {status: 'expired'});
      else if (cancelled()) finish(entry, {status: 'failed', error_code: 'reservation_lost'});
      else finish(entry, {status: 'succeeded', result});
      if (entry.reply.status === 'succeeded') observe(entry.site, (result as {run_result?: RunResultLike})?.run_result);
    } catch {
      finish(entry, now() >= entry.deadline ? {status: 'expired'} : {status: 'failed', error_code: 'runner_failed'});
    } finally {
      lease.release();
      if (active.get(entry.site) !== entry) return;
      active.delete(entry.site);
      // Round robin among sites. Keep arrival order within a site (including each account).
      const rest = waiting.get(entry.site);
      if (rest) {
        waiting.delete(entry.site);
        waiting.set(entry.site, rest);
      }
      pump();
    }
  }

  function pump() {
    clearTimeout(timer);
    const at = now();
    // Expiry fences further operations, but an already dispatched operation
    // may still be draining. Only run's finally can free the execution slot.
    let wake = Infinity;
    for (const [id, entry] of records) {
      if (entry.deadline <= at) finish(entry, {status: 'expired'});
      if (unavailable) finish(entry, {status: 'failed', error_code: 'queue_unavailable'});
      if (entry.forgetAt !== undefined && entry.forgetAt <= at && active.get(entry.site) !== entry) records.delete(id);
      else if (entry.forgetAt === undefined) wake = Math.min(wake, entry.deadline);
      else if (active.get(entry.site) !== entry) wake = Math.min(wake, entry.forgetAt);
    }

    for (const [site, line] of waiting) {
      const pending = line.filter(e => e.forgetAt === undefined);
      if (!pending.length) { waiting.delete(site); continue; }
      waiting.set(site, pending);
      if (!initialized || active.has(site)) continue;
      const until = pausedUntil(site);
      if (until > at) { wake = Math.min(wake, until); continue; }
      const entry = pending[0];
      const lease = gate.reserve(localHolder('queue'), entry.deadline, site);
      if (!lease) {
        // An external holder (e.g. a fleet job) may release before its lease ends.
        wake = Math.min(wake, at + 250);
        continue;
      }
      active.set(site, entry);
      pending.shift();
      if (!pending.length) waiting.delete(site);
      entry.reply = {job_id: entry.reply.job_id, status: 'running'};
      void Promise.resolve().then(() => run(entry, lease));
    }
    if (wake < NO_DEADLINE) timer = setTimeout(pump, Math.min(2_147_483_647, Math.max(0, wake - now())));
  }

  const ready = Promise.all([gate.ready, activeSitePauses(kv, now()), kv.get<Record<string, number>>(COOLDOWNS)])
    .then(([, stored, local]) => {
      for (const [site, until] of Object.entries(local ?? {})) if (until > now()) cooldowns.set(site, until);
      initialized = true;
      updatePauses(stored);
    }).catch(() => { unavailable = true; pump(); });

  function submit(request: QueueRequest, execute: Run): QueueReply {
    pump();
    const {requester, jobId, account, payload, deadlineMs = NO_DEADLINE} = request;
    const site = typeof request.site === 'string' ? siteKey(request.site) : '';
    const failure = (error_code: string): QueueReply => ({job_id: jobId, status: 'failed', error_code});
    if (![requester, jobId, site].every(s => typeof s === 'string' && s.trim() && s.length <= 256)
      || typeof account !== 'string' || account.length > 256 || !Number.isSafeInteger(deadlineMs)) return failure('invalid_request');
    if (unavailable) return failure('queue_unavailable');
    let signature: string;
    try { signature = fingerprint(site, account, payload); }
    catch { return failure('invalid_request'); }
    if (new TextEncoder().encode(signature).byteLength > 1024 * 1024 + 4096) return failure('request_too_large');
    const id = key(requester, jobId);
    const known = records.get(id);
    if (known) return known.fingerprint === signature ? known.reply : failure('job_conflict');
    if (deadlineMs <= now()) return {job_id: jobId, status: 'expired'};
    const live = [...records.values()].filter(e => e.forgetAt === undefined);
    // Never evict an unexpired reply to accept more work: retries must not re-execute it.
    // Reserve room for another site even before stored pauses are loaded.
    if (live.length >= QUEUE_LIMIT || live.filter(e => e.site === site).length >= QUEUE_LIMIT - 1
      || records.size >= HISTORY_LIMIT) return {job_id: jobId, status: 'backpressure'};
    const entry: Entry = {
      site, onTerminal: request.onTerminal, deadline: deadlineMs, fingerprint: signature, run: execute, reply: {job_id: jobId, status: 'queued'},
    };
    records.set(id, entry);
    const line = waiting.get(site) ?? [];
    line.push(entry);
    waiting.set(site, line);
    pump();
    return entry.reply;
  }

  return {
    ready, submit, updatePauses, observe,
    paused: (site: string) => unavailable || pausedUntil(siteKey(site)) > now(),
    status(requester: string, jobId: string): QueueReply | null {
      pump();
      return records.get(key(requester, jobId))?.reply ?? null;
    },
    cancel(requester: string, jobId: string): QueueReply | null {
      const entry = records.get(key(requester, jobId));
      if (!entry) return null;
      finish(entry, {status: entry.deadline <= now() ? 'expired' : 'cancelled'});
      pump();
      return entry.reply;
    },
    canPoll(): boolean {
      pump();
      // The destination is unknown until assignment. The fleet owns a separate
      // single flight, but still has to reserve the actual site before starting.
      return initialized && !unavailable && !gate.hasExclusiveHold();
    },
    available(site?: string): boolean {
      pump();
      return initialized && !unavailable && (!site ? active.size === 0 : !active.has(siteKey(site))) && gate.available(site)
        && (!site || pausedUntil(siteKey(site)) <= now());
    },
  };
}

export type SiteQueue = ReturnType<typeof createSiteQueue>;
