// Whole jobs reserve independent site slots. Legacy unscoped runs require exclusive access.
// The lease and session-storage rules below describe the legacy hold only.
// The legacy gate has one holder: `server:<job_id>` (a fleet job this extension claimed) or
// `local:<session_id>` (a run the CLI or desktop app drives over the native broker). Every hold
// has a lease; a holder that vanishes (a dropped broker, a dead worker) frees the gate when its
// lease ends, never later. The hold is mirrored to `chrome.storage.session`, so a restarted worker
// keeps a local run's hold until it ends or its lease runs out.
//
// - While a local run holds the gate the fleet client claims nothing and reports busy.
// - While a server job holds it, a local run's step is refused with BROWSER_BUSY_FLEET_JOB and
//   the job's remaining time (review question 3: refuse first, waiting may come later).
// - A server job that arrives while a local run holds the gate waits for it inside its deadline.
//
// Also here: the slow retry of a native host that is not installed (standalone browsers).

import { createSiteSlots, type SiteNavigation } from './siteSlots';
import type { KeyValueStore } from './catalog';

export const GATE_KEY = 'fleet.gate';
export const BUSY_FLEET_JOB = 'BROWSER_BUSY_FLEET_JOB';
/** A local run holds the gate this long past its last step (renewed by every step). */
export const LOCAL_HOLD_MS = 2 * 60_000;
/** A server job with no lease holds the gate this long at most. */
export const SERVER_HOLD_FALLBACK_MS = 10 * 60_000;

export interface GateHold {
  holder: string;
  until_ms: number;
}

export type AcquireResult = { ok: true } | { ok: false; held_by: string; remaining_ms: number };

export const serverHolder = (jobId: string) => `server:${jobId}`;
export const localHolder = (sessionId: string) => `local:${sessionId}`;
export const isServerHold = (hold: GateHold | null) => !!hold?.holder.startsWith('server:');
export const isLocalHold = (hold: GateHold | null) => !!hold?.holder.startsWith('local:');

/** Whole jobs use a capability, not a reusable job ID, to release and check their lease. */
export interface Reservation {
  current(): boolean;
  release(): void;
  /** Scoped slots can fence immediately without freeing a draining site. */
  fence?(): void;
  tryVisit?(destination: string): SiteNavigation | null;
}

export interface JobGate {
  /** Resolves once the hold on record (if any) has been read. */
  ready: Promise<void>;
  /** The live hold, or null. An expired hold is dropped here. */
  current(): GateHold | null;
  reserve(holder: string, untilMs: number, site?: string): Reservation | null;
  hasExclusiveHold(): boolean;
  available(site?: string): boolean;
  /** Take or renew the gate for `holder` until `untilMs`; refused while someone else holds it. */
  acquire(holder: string, untilMs: number): AcquireResult;
  /** Free the gate if `holder` holds it. */
  release(holder: string): void;
}

export function createJobGate(kv: KeyValueStore, now: () => number = Date.now): JobGate {
  // Unscoped legacy operations require the entire profile. Scoped jobs
  // share the profile but keep their own site until execution settles.
  const slots = createSiteSlots(now);
  const scoped = new Set<GateHold>();
  let hold: GateHold | null = null;
  let reserved: GateHold | null = null;
  // A write issued before the record is read must not be overwritten by it.
  let touched = false;
  const persist = (): Promise<void> => {
    touched = true;
    // Mark an explicitly acquired broker session named "queue" so it can
    // be distinguished from the old queue singleton on the next restore.
    const queueHold = hold?.holder === localHolder('queue');
    const stored = queueHold ? reserved ? null : {...hold, owner: 'broker'} : hold;
    return kv.set(GATE_KEY, stored).catch(() => undefined);
  };
  const ready = kv
    .get<(GateHold & {owner?: string}) | null>(GATE_KEY)
    .then(async (stored) => {
      if (touched || !stored || typeof stored.holder !== 'string' || typeof stored.until_ms !== 'number') return;
      if (stored.holder === localHolder('queue') && stored.owner !== 'broker') {
        // Earlier builds persisted a local queue singleton whose old worker
        // could no longer own it after restart.
        await persist();
        return;
      }
      hold = {holder: stored.holder, until_ms: stored.until_ms};
    })
    .catch(() => undefined);

  function current(): GateHold | null {
    if (hold && hold.until_ms <= now()) {
      hold = null;
      reserved = null;
      persist();
    }
    return hold ?? scoped.values().next().value ?? null;
  }

  return {
    ready,
    current,
    hasExclusiveHold() { current(); return hold !== null; },
    available(site) {
      current();
      return !hold && slots.available(site);
    },
    reserve(holder, untilMs, site) {
      if (site !== undefined) {
        current();
        if (hold || !Number.isSafeInteger(untilMs) || untilMs <= now()) return null;
        const slot = slots.tryAcquire(site, untilMs);
        if (!slot) return null;
        const token = {holder, until_ms: untilMs};
        scoped.add(token);
        return {
          current: () => slot.current(),
          fence: () => slot.fence(),
          tryVisit: destination => slot.tryVisit(destination),
          release() {
            scoped.delete(token);
            slot.release();
          },
        };
      }
      if (current() || !Number.isSafeInteger(untilMs) || untilMs <= now()) return null;
      const token = { holder, until_ms: untilMs };
      reserved = hold = token;
      persist();
      return {
        current: () => current() === token,
        release() {
          if (current() !== token) return;
          reserved = hold = null;
          persist();
        },
      };
    },
    acquire(holder, untilMs) {
      const live = current();
      if (live && (scoped.size || reserved || live.holder !== holder)) {
        return { ok: false, held_by: live.holder, remaining_ms: Math.max(0, live.until_ms - now()) };
      }
      hold = { holder, until_ms: untilMs };
      persist();
      return { ok: true };
    },
    release(holder) {
      if (scoped.size || current()?.holder !== holder || reserved) return;
      hold = null;
      persist();
    },
  };
}

/**
 * The gate decision for one step of a local run (a native-broker `execute_step`). Null means go
 * ahead (the run holds the gate); otherwise the refusal to send back to the broker.
 */
export function gateLocalStep(
  gate: JobGate,
  sessionId: string,
  now: number,
  stepBudgetMs = 0,
): { error_code: typeof BUSY_FLEET_JOB; error_msg: string; remaining_ms: number; job_id: string } | null {
  const result = gate.acquire(localHolder(sessionId), now + Math.max(LOCAL_HOLD_MS, stepBudgetMs + 30_000));
  if (!('held_by' in result)) return null;
  const jobId = result.held_by.replace(/^server:/, '');
  const seconds = Math.ceil(result.remaining_ms / 1000);
  return {
    error_code: BUSY_FLEET_JOB,
    error_msg: `this browser is running a server job (${jobId}); try again in up to ${seconds} s`,
    remaining_ms: result.remaining_ms,
    job_id: jobId,
  };
}

/** Waits for the gate inside `deadlineMs`; true once `holder` has it. */
export async function waitForGate(
  gate: JobGate,
  holder: string,
  untilMs: number,
  deadlineMs: number,
  isCancelled: () => boolean = () => false,
  now: () => number = Date.now,
  pollMs = 500,
): Promise<boolean> {
  await gate.ready;
  for (;;) {
    if (isCancelled() || now() >= Math.min(deadlineMs, untilMs)) return false;
    if (gate.acquire(holder, untilMs).ok) return true;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, deadlineMs - now(), untilMs - now())));
  }
}

// ---------------------------------------------------------------------------
// Finding the broker
// ---------------------------------------------------------------------------

export const BROKER_MISSING_KEY = 'fleet.brokerMissing';
/** With no native host installed the extension looks again this often. */
export const BROKER_MISSING_RETRY_MS = 5 * 60_000;

/**
 * Remembers (across worker restarts) that no native host is installed. Returns true the first
 * time, so the caller logs it once and stays quiet after.
 */
export async function noteBrokerMissing(kv: KeyValueStore, now: number): Promise<boolean> {
  const held = await kv.get<{ since_ms: number; next_try_ms: number }>(BROKER_MISSING_KEY);
  await kv.set(BROKER_MISSING_KEY, { since_ms: held?.since_ms ?? now, next_try_ms: now + BROKER_MISSING_RETRY_MS });
  return !held;
}

/** True when a connect attempt is due: never marked missing, or the slow retry time has come. */
export async function brokerRetryDue(kv: KeyValueStore, now: number): Promise<boolean> {
  const held = await kv.get<{ next_try_ms: number }>(BROKER_MISSING_KEY);
  return !held || now >= held.next_try_ms;
}

export async function clearBrokerMissing(kv: KeyValueStore): Promise<void> {
  await kv.set(BROKER_MISSING_KEY, null);
}
