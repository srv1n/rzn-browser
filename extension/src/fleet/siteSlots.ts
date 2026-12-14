import { TOP_SITES } from './accounts_list';

/** Fleet systems and their browser hosts share one key. Unknown hosts retain
 * their domain (including its public suffix), apart from the www alias. */
export function normalizeSiteKey(site: string): string {
  const value = site.trim().toLowerCase();
  if (!value) return '';
  if (/^[a-z0-9_-]+$/.test(value)) return value;
  try {
    const url = /^https?:\/\//.test(value) ? new URL(value) :
      /^[a-z0-9.[\]:-]+$/.test(value) ? new URL('https://' + value) : null;
    if (!url) return '';
    const host = url.hostname.replace(/\.$/, '');
    const known = TOP_SITES.find(({ host: domain }) => host === domain || host.endsWith('.' + domain));
    return known?.system ?? host.replace(/^(www\.)+/, '');
  } catch {
    return '';
  }
}

export interface SiteNavigation {
  readonly site: string;
  /** Whether the reserved navigation can still be dispatched. */
  current(): boolean;
  /** Finish a confirmed navigation. An unexpected destination must be handled
   * by the caller before releasing the session or attempting another step. */
  commit(actualDestination?: string): boolean;
  /** Roll back when the tab did not leave the previous site. */
  release(): void;
}

export interface SiteSlot {
  /** The original site, held for the lifetime of the slot. */
  readonly site: string;
  /** The last confirmed site in the tab. */
  readonly destination: string;
  current(): boolean;
  /** Fence further operations before cancelling work or closing its tab. */
  fence(): void;
  /** Free reserved sites after work settles or its tab is closed. */
  release(): void;
  /** Reserve the destination before navigation without waiting on another slot. */
  tryVisit(destination: string): SiteNavigation | null;
}

interface WaitOptions {
  deadlineMs?: number;
  signal?: AbortSignal;
}

interface Waiter {
  deadlineMs: number;
  signal?: AbortSignal;
  finish(slot: SiteSlot | null): void;
}

const MAX_TIMER_MS = 2_147_483_647;

/** Independent site slots, FIFO within each site. Slot ownership survives
 * fencing until the caller has stopped work; late callbacks own no new slot. */
export function createSiteSlots(now = Date.now) {
  const held = new Map<string, SiteSlot>();
  const waiting = new Map<string, Set<Waiter>>();

  function pump(site: string) {
    const line = waiting.get(site);
    if (!line) return;
    for (const waiter of line) {
      if (waiter.signal?.aborted || !(waiter.deadlineMs > now())) {
        waiter.finish(null);
        continue;
      }
      if (!held.has(site)) waiter.finish(acquire(site, waiter.deadlineMs, waiter.signal));
      break;
    }
  }

  function free(key: string): boolean {
    if (!key) return false;
    pump(key);
    return !held.has(key) && !waiting.has(key);
  }

  function acquire(site: string, deadlineMs: number, signal?: AbortSignal): SiteSlot {
    let fenced = false;
    let destination = site;
    let pending: SiteNavigation | undefined;

    function drop(key: string) {
      if (held.get(key) !== slot) return;
      held.delete(key);
      pump(key);
    }

    const slot: SiteSlot = {
      site,
      get destination() { return destination; },
      current() {
        if (signal?.aborted || now() >= deadlineMs) slot.fence();
        return !fenced && held.get(site) === slot;
      },
      fence() { fenced = true; },
      release() {
        slot.fence();
        signal?.removeEventListener('abort', slot.fence);
        const keys = new Set([site, destination, ...(pending ? [pending.site] : [])]);
        pending = undefined;
        for (const key of keys) drop(key);
      },
      tryVisit(next) {
        const key = normalizeSiteKey(next);
        if (!key || pending || !slot.current()) return null;
        const needsHold = key !== site && key !== destination;
        if (needsHold) {
          if (!free(key)) return null;
          held.set(key, slot);
        }
        const navigation: SiteNavigation = {
          site: key,
          current: () => pending === navigation && slot.current(),
          commit(actual) {
            if (!navigation.current() || (actual !== undefined && normalizeSiteKey(actual) !== key)) return false;
            const previous = destination;
            destination = key;
            pending = undefined;
            if (previous !== site && previous !== key) drop(previous);
            return true;
          },
          release() {
            if (pending !== navigation || !slot.current()) return;
            pending = undefined;
            if (needsHold) drop(key);
          },
        };
        pending = navigation;
        return navigation;
      },
    };
    held.set(site, slot);
    signal?.addEventListener('abort', slot.fence, { once: true });
    return slot;
  }

  return {
    available(site?: string): boolean {
      return site === undefined ? held.size === 0 && waiting.size === 0 : free(normalizeSiteKey(site));
    },
    tryAcquire(site: string, deadlineMs = Infinity): SiteSlot | null {
      const key = normalizeSiteKey(site);
      return deadlineMs > now() && free(key) ? acquire(key, deadlineMs) : null;
    },
    enqueue(site: string, { deadlineMs = Infinity, signal }: WaitOptions = {}): Promise<SiteSlot | null> {
      const key = normalizeSiteKey(site);
      if (!key || signal?.aborted || !(deadlineMs > now())) return Promise.resolve(null);
      return new Promise(resolve => {
        const line = waiting.get(key) ?? new Set<Waiter>();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const abort = () => {
          waiter.finish(null);
          pump(key);
        };
        const tick = () => {
          const remaining = deadlineMs - now();
          if (remaining <= 0) abort();
          else timer = setTimeout(tick, Math.min(remaining, MAX_TIMER_MS));
        };
        const waiter: Waiter = {
          deadlineMs, signal,
          finish(slot) {
            if (!line.delete(waiter)) return;
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            if (!line.size) waiting.delete(key);
            resolve(slot);
          },
        };
        line.add(waiter);
        waiting.set(key, line);
        signal?.addEventListener('abort', abort, { once: true });
        if (deadlineMs !== Infinity) tick();
        pump(key);
      });
    },
  };
}

export type SiteSlots = ReturnType<typeof createSiteSlots>;
