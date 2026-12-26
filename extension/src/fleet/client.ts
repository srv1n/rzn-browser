// Fleet client: the extension checks in with the server on a chrome.alarms alarm, keeps the
// catalog in step, and reports site accounts (mirrors crates/rzn_browser/src/supervisor_fleet.rs).
// `max_jobs` is 0 unless `claimJobs` is on; `boot.ts` turns it on and hands jobs to `jobs.ts`.

import {
  activeSitePauses,
  heldCatalogHash,
  saveSitePauses,
  syncCatalog,
  type CatalogStorage,
  type KeyValueStore,
  type ManifestFetcher,
} from './catalog';
import {
  ERROR_CODES,
  parseFleetError,
  type DeviceAccount,
  type FleetCatalog,
  type FleetJobAssignment,
  type FleetPollRequest,
  type FleetPollResponse,
  type FleetSitePause,
  type FleetWorkflowFetchResponse,
} from './contract';
import { fixtureRecipientBinding } from './jobs';

export const CHECK_IN_ALARM = 'rzn-fleet-check-in';
/** 30 s, the shortest period Chrome allows for an alarm. */
export const CHECK_IN_PERIOD_MINUTES = 0.5;
export const CHECK_IN_PERIOD_MS = CHECK_IN_PERIOD_MINUTES * 60_000;
/** A job waits this long for its workflow, well inside its lease; a new catalog holds up a check-in this long. */
const MANIFEST_MS = 20_000;
const CATALOG_MS = 60_000;
/** Backoff ceiling after failed check-ins (same as the helper). */
export const MAX_BACKOFF_MS = 5 * 60_000;
export const STATE_KEY = 'fleet.clientState';
export const SITES_CLEARED_KEY = 'fleet.sitesCleared';

export type FleetClientStatus =
  | 'idle'
  | 'no_token'
  | 'online'
  | 'backoff'
  | 'stopped_revoked'
  | 'stopped_dormant';

/** What the Account page shows. Persisted so a restarted service worker keeps a stop. */
export interface FleetClientState {
  revokedDevice?: {id: string; origin: string};
  status: FleetClientStatus;
  /** The server's answer to the last failed check-in; null when it gave none. */
  httpStatus: number | null;
  /** Visible reason for a stop or a backoff. */
  reason: string | null;
  lastCheckInMs: number | null;
  failures: number;
  /** No network attempt before this time (backoff). */
  nextAttemptMs: number;
  minExtensionVersion: string | null;
  extensionDownloadUrl: string | null;
}

const INITIAL_STATE: FleetClientState = {
  status: 'idle',
  httpStatus: null,
  reason: null,
  lastCheckInMs: null,
  failures: 0,
  nextAttemptMs: 0,
  minExtensionVersion: null,
  extensionDownloadUrl: null,
};

export function isStopped(state: FleetClientState): boolean {
  return state.status === 'stopped_revoked' || state.status === 'stopped_dormant';
}

export async function readFleetClientState(kv: KeyValueStore): Promise<FleetClientState> {
  const state = { ...INITIAL_STATE, ...((await kv.get<FleetClientState>(STATE_KEY)) ?? {}) };
  // Older workers saved arbitrary response bodies, including reflected credentials.
  const reason = state.status === 'stopped_revoked' ? 'device revoked'
    : state.status === 'stopped_dormant' ? 'device dormant'
    : state.status === 'no_token' ? 'this browser is not enrolled'
    : state.status === 'backoff' ? 'check-in failed' : null;
  if (state.reason !== reason) {
    state.reason = reason;
    await kv.set(STATE_KEY, state);
  }
  return state;
}

/** Exponential backoff: `base * 2^(failures-1)`, capped at 5 minutes. */
export function backoffMs(baseMs: number, failures: number): number {
  const shift = Math.min(Math.max(failures - 1, 0), 20);
  return Math.min(Math.max(baseMs * 2 ** shift, 1), MAX_BACKOFF_MS);
}

/** The slice of chrome.alarms the client uses. */
export interface AlarmsApi {
  create(name: string, info: { periodInMinutes: number; delayInMinutes?: number }): unknown;
  clear(name: string): unknown;
  get(name: string): Promise<unknown>;
}

/** Where the account list comes from. `refresh` and `force` are optional (see `accounts_list.ts`). */
export interface AccountsSource {
  list(): Promise<DeviceAccount[]>;
  /** Read accounts that are due; called after a check-in when no job runs. */
  refresh?(busy: boolean): Promise<void>;
  /** Re-read a site now (the user reported its login wall cleared). */
  force?(system: string): void;
}

interface Device { id?: string; origin: string; token: string }

export interface FleetClientDeps {
  /** Read both fields from a single account record in the service worker. */
  getCredentials?: () => Promise<Device | null>;
  /** Server origin, e.g. `https://api.rzn.ai`. */
  serverUrl: string | (() => string | Promise<string>);
  /** Device token (`fld_...`); null when this browser is not enrolled. */
  getDeviceToken: () => Promise<string | null>;
  catalog: CatalogStorage;
  /** chrome.storage.local in the extension. Holds client state, site pauses, pending cleared sites. */
  kv: KeyValueStore;
  extensionVersion: string;
  /** True while a local run or job holds the browser: no job is requested. Default false. */
  isBusy?: () => boolean | Promise<boolean>;
  /** Jobs this device is running now. Default none. */
  getActiveJobIds?: (recipient?: string) => string[] | Promise<string[]>;
  accounts?: AccountsSource;
  /** Ask the server for a job (`max_jobs: 1` when idle). Off until the runner exists. */
  claimJobs?: boolean;
  canClaim?: () => Promise<boolean>;
  onAssignments?: (jobs: FleetJobAssignment[], recipient: string) => void | Promise<void>;
  onCancellations?: (jobIds: string[]) => void | Promise<void>;
  onSitePauses?: (pauses: FleetSitePause[]) => void;
  cliVersion?: string;
  alarms?: AlarmsApi;
  fetch?: typeof fetch;
  now?: () => number;
  /** Bounds one account refresh; the check-in loop waits for it. */
  accountRefreshDeadlineMs?: number;
}

export interface FleetClient {
  /** Create the alarm (unless stopped) and check in once now. */
  start(): Promise<void>;
  /** Route `chrome.alarms.onAlarm` here. Returns true when the alarm was ours. */
  handleAlarm(alarm: { name: string }): Promise<boolean>;
  /** One check-in (skipped inside a backoff window, when stopped, or when already running). */
  checkIn(): Promise<FleetClientState>;
  getState(): Promise<FleetClientState>;
  /** Clear a revoke/dormant stop (after re-enrolling) and start again. */
  resume(): Promise<void>;
  /** The user reports a site's login wall cleared; sent on the next check-in. */
  reportSiteCleared(system: string): Promise<void>;
  stop(): Promise<void>;
  /** One manifest by its exact hash (a job's workflow the catalog store does not hold). */
  fetchManifest: ManifestFetcher;
}

export function createFleetClient(deps: FleetClientDeps): FleetClient {
  const now = deps.now ?? Date.now;
  const doFetch = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const alarms = (): AlarmsApi => deps.alarms ?? (chrome.alarms as unknown as AlarmsApi);
  const startedAt = now();
  let inFlight: Promise<FleetClientState> | null = null;
  let generation = 0;
  let paused = false;

  const credentials = async (): Promise<Device | null> => {
    if (deps.getCredentials) {
      const snapshot = await deps.getCredentials();
      return snapshot;
    }
    const token = await deps.getDeviceToken();
    if (!token) return null;
    const url = typeof deps.serverUrl === 'function' ? await deps.serverUrl() : deps.serverUrl;
    return {origin: url.replace(/\/+$/, ''), token};
  };
  const getState = () => readFleetClientState(deps.kv);
  const patch = async (change: Partial<FleetClientState>) => {
    const next = { ...(await getState()), ...change };
    await deps.kv.set(STATE_KEY, next);
    return next;
  };

  async function stopWith(status: 'stopped_revoked' | 'stopped_dormant', reason: string, revoked?: Device) {
    await alarms().clear(CHECK_IN_ALARM);
    return patch({ status, reason, failures: 0, nextAttemptMs: 0,
      revokedDevice: revoked?.id ? {id: revoked.id, origin: revoked.origin} : undefined });
  }

  async function post({origin, token}: Device, body: FleetPollRequest): Promise<FleetPollResponse> {
    const response = await doFetch(`${origin}/v1/fleet/poll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.status === 403) {
      const text = await response.text().catch(() => '');
      const err = parseFleetError(text);
      if (err && (err.code === ERROR_CODES.DEVICE_REVOKED || err.code === ERROR_CODES.DEVICE_DORMANT)) {
        throw new StopError(err.code);
      }
    }
    if (!response.ok) throw new PollStatusError(response.status);
    return (await response.json()) as FleetPollResponse;
  }

  async function fetchFrom({origin, token}: Device, workflowId: string, contentHash: string, signal: AbortSignal) {
    // A workflow id holds `/` (`x/profile_posts`); the route takes it as one segment.
    const url = `${origin}/v1/fleet/workflows/${workflowId.replace(/\//g, '%2F')}/${contentHash}`;
    const response = await doFetch(url, { headers: { authorization: `Bearer ${token}` }, signal });
    if (!response.ok) throw new Error(`manifest status ${response.status}`);
    return (await response.json()) as FleetWorkflowFetchResponse;
  }
  const fetchManifest: ManifestFetcher = async (workflowId, contentHash) => {
    const to = await credentials();
    if (!to) throw new Error('this browser is not enrolled');
    return within(MANIFEST_MS, (signal) => fetchFrom(to, workflowId, contentHash, signal));
  };

  /** Sync the catalog. A failure is swallowed: the held hash stays old and the next check-in retries. */
  async function syncCatalogNow(to: Device, current: () => Promise<boolean>) {
    try {
      await within(CATALOG_MS, async (signal) => {
        const response = await doFetch(`${to.origin}/v1/fleet/catalog`, {
          headers: { authorization: `Bearer ${to.token}` }, signal,
        });
        if (!response.ok) return;
        const catalog = (await response.json()) as FleetCatalog;
        if (await current()) await syncCatalog(catalog, deps.catalog, async (id, hash) => {
          if (signal.aborted || !await current()) throw new Error('device changed');
          return fetchFrom(to, id, hash, signal);
        });
      });
    } catch {
      // network error: keep what is held
    }
  }

  async function run(): Promise<FleetClientState> {
    const started = generation;
    const state = await getState();
    if (paused || isStopped(state)) return state;
    const to = await credentials();
    if (started !== generation) return getState();
    if (!to) return patch({ status: 'no_token', reason: 'this browser is not enrolled' });
    // A delayed or doubled alarm lands here too: honour the backoff window, else check in now.
    if (now() < state.nextAttemptMs) return state;

    const current = async () => {
      const latest = await credentials();
      return started === generation && latest?.origin === to.origin && latest.token === to.token;
    };
    const recipient = await fixtureRecipientBinding(to.origin, to.token);
    const activeIds = (await deps.getActiveJobIds?.(recipient)) ?? [];
    const cleared = (await deps.kv.get<string[]>(SITES_CLEARED_KEY)) ?? [];
    const accounts = (await deps.accounts?.list()) ?? [];
    const catalogHash = await heldCatalogHash(deps.catalog);
    const busy = (await deps.isBusy?.()) ?? false;
    const accepting = deps.claimJobs && (!deps.canClaim || await deps.canClaim());
    const request: FleetPollRequest = {
      health: {
        browser_running: true,
        extension_bridge_up: true,
        readiness_cause: null,
        cli_version: deps.cliVersion ?? 'extension',
        extension_version: deps.extensionVersion,
        uptime_seconds: Math.max(0, Math.floor((now() - startedAt) / 1000)),
        running_job_ids: activeIds,
        accounts,
      },
      active_job_ids: activeIds,
      max_jobs: accepting && !busy && activeIds.length === 0 ? 1 : 0,
      catalog_hash: catalogHash,
      sites_cleared: cleared,
    };

    let response: FleetPollResponse;
    try {
      if (!await current()) return getState();
      response = await post(to, request);
    } catch (error) {
      if (!await current()) return getState();
      if (error instanceof StopError) {
        return error.code === ERROR_CODES.DEVICE_DORMANT
          ? stopWith('stopped_dormant', 'device dormant') : stopWith('stopped_revoked', 'device revoked', to);
      }
      const failures = state.failures + 1;
      // A device holding a job retries at the normal cadence: a blip must not look like a dead device.
      const delay = activeIds.length > 0 ? CHECK_IN_PERIOD_MS : backoffMs(CHECK_IN_PERIOD_MS, failures);
      return patch({
        status: 'backoff',
        reason: 'check-in failed',
        httpStatus: error instanceof PollStatusError ? error.status : null,
        failures,
        nextAttemptMs: now() + delay,
      });
    }

    if (!await current()) return getState();
    if (response.device_status === 'revoked') return stopWith('stopped_revoked', 'device revoked', to);
    if (response.device_status === 'dormant') return stopWith('stopped_dormant', 'device dormant');

    if (cleared.length > 0) {
      const pending = (await deps.kv.get<string[]>(SITES_CLEARED_KEY)) ?? [];
      await deps.kv.set(SITES_CLEARED_KEY, pending.filter((s) => !cleared.includes(s)));
    }
    deps.onSitePauses?.(response.sites_paused ?? []);
    await saveSitePauses(deps.kv, response.sites_paused ?? []);
    if (!await current()) return getState();
    if (response.cancellations?.length) await deps.onCancellations?.(response.cancellations);
    // A pause since the question is seen just before the job starts, which gives it back (jobs.ts).
    if (accepting && response.jobs?.length) await deps.onAssignments?.(response.jobs, recipient);
    if (!await current()) return getState();
    // After the jobs: each names its workflow by hash and does not wait for the catalog.
    if (response.catalog_changed) await syncCatalogNow(to, current);
    if (!await current()) return getState();

    const next = await patch({
      status: 'online',
      reason: null,
      failures: 0,
      nextAttemptMs: 0,
      lastCheckInMs: now(),
      minExtensionVersion: response.min_extension_version ?? null,
      extensionDownloadUrl: response.extension_download_url ?? null,
    });

    if (activeIds.length === 0 && deps.accounts?.refresh) {
      cleared.forEach((site) => deps.accounts?.force?.(site));
      await withDeadline(deps.accounts.refresh(busy), deps.accountRefreshDeadlineMs ?? 60_000);
    }
    return next;
  }

  async function ensureAlarm() {
    const existing = await alarms().get(CHECK_IN_ALARM);
    if (!existing) await alarms().create(CHECK_IN_ALARM, { periodInMinutes: CHECK_IN_PERIOD_MINUTES });
  }

  const checkIn = () => {
    // One check-in at a time: a late alarm and a manual trigger must not overlap.
    if (!inFlight) {
      const started = generation;
      inFlight = run().finally(() => {
        if (started === generation) inFlight = null;
      });
    }
    return inFlight;
  };

  return {
    async start() {
      if (!isStopped(await getState())) await ensureAlarm();
      await checkIn();
    },
    async handleAlarm(alarm) {
      if (alarm.name !== CHECK_IN_ALARM) return false;
      await checkIn();
      return true;
    },
    checkIn,
    getState,
    async resume() {
      paused = false;
      generation++;
      inFlight = null;
      await patch({ status: 'idle', reason: null, failures: 0, nextAttemptMs: 0 });
      await ensureAlarm();
      await checkIn();
    },
    async reportSiteCleared(system) {
      const pending = (await deps.kv.get<string[]>(SITES_CLEARED_KEY)) ?? [];
      if (!pending.includes(system)) await deps.kv.set(SITES_CLEARED_KEY, [...pending, system]);
    },
    async stop() {
      paused = true;
      generation++;
      inFlight = null;
      await alarms().clear(CHECK_IN_ALARM);
      await patch({ status: 'idle', reason: null });
    },
    fetchManifest,
  };
}

class PollStatusError extends Error {
  constructor(readonly status: number) {
    super(`poll status ${status}`);
  }
}

class StopError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** `work` with a signal that ends its requests after `ms`; then it fails, also when it ignores the signal. */
async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const control = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work(control.signal), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        control.abort();
        reject(new Error('the server did not answer in time'));
      }, ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function withDeadline(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Accounts: the person adds them (`accounts_list.ts`); this module only reports the list.
// ---------------------------------------------------------------------------

/** A bare, lowercase handle (`@` / `u/` / profile URL stripped); null when nothing usable is left. */
export function canonicalHandle(system: string, raw: string): string | null {
  const lower = raw.trim().toLowerCase();
  let handle = lower;
  if (system === 'x') handle = lower.replace(/^@+/, '');
  else if (system === 'reddit') handle = lower.replace(/^\/?u\//, '');
  else if (system === 'linkedin') {
    const at = lower.indexOf('/in/');
    if (at >= 0) handle = lower.slice(at + 4).split(/[/?#]/)[0];
  }
  handle = handle.replace(/^\/+|\/+$/g, '');
  return handle && !/\s/.test(handle) && !handle.includes('/') ? handle : null;
}

/** The pauses currently in force, for the Account page. */
export { activeSitePauses };
