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
  type FleetWorkflowFetchResponse,
} from './contract';

export const CHECK_IN_ALARM = 'rzn-fleet-check-in';
/** 30 s, the shortest period Chrome allows for an alarm. */
export const CHECK_IN_PERIOD_MINUTES = 0.5;
export const CHECK_IN_PERIOD_MS = CHECK_IN_PERIOD_MINUTES * 60_000;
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
  status: FleetClientStatus;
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
  return { ...INITIAL_STATE, ...((await kv.get<FleetClientState>(STATE_KEY)) ?? {}) };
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

/** Where the account list comes from. `refresh` and `force` are optional (see `createAccountReporter`). */
export interface AccountsSource {
  list(): Promise<DeviceAccount[]>;
  /** Read accounts that are due; called after a check-in when no job runs. */
  refresh?(busy: boolean): Promise<void>;
  /** Re-read a site now (the user reported its login wall cleared). */
  force?(system: string): void;
}

export interface FleetClientDeps {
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
  getActiveJobIds?: () => string[] | Promise<string[]>;
  accounts?: AccountsSource;
  /** Ask the server for a job (`max_jobs: 1` when idle). Off until the runner exists. */
  claimJobs?: boolean;
  onAssignments?: (jobs: FleetJobAssignment[]) => void | Promise<void>;
  onCancellations?: (jobIds: string[]) => void | Promise<void>;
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

  const origin = async () => {
    const url = typeof deps.serverUrl === 'function' ? await deps.serverUrl() : deps.serverUrl;
    return url.replace(/\/+$/, '');
  };
  const getState = () => readFleetClientState(deps.kv);
  const patch = async (change: Partial<FleetClientState>) => {
    const next = { ...(await getState()), ...change };
    await deps.kv.set(STATE_KEY, next);
    return next;
  };

  async function stopWith(status: 'stopped_revoked' | 'stopped_dormant', reason: string) {
    await alarms().clear(CHECK_IN_ALARM);
    return patch({ status, reason, failures: 0, nextAttemptMs: 0 });
  }

  async function post(token: string, body: FleetPollRequest): Promise<FleetPollResponse> {
    const response = await doFetch(`${await origin()}/v1/fleet/poll`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.status === 403) {
      const text = await response.text().catch(() => '');
      const err = parseFleetError(text);
      if (err && (err.code === ERROR_CODES.DEVICE_REVOKED || err.code === ERROR_CODES.DEVICE_DORMANT)) {
        throw new StopError(err.code, err.message);
      }
      throw new Error(`poll 403: ${text}`);
    }
    if (!response.ok) throw new Error(`poll status ${response.status}`);
    return (await response.json()) as FleetPollResponse;
  }

  const fetchManifest: ManifestFetcher = async (workflowId, contentHash) => {
    const token = await deps.getDeviceToken();
    // A workflow id holds `/` (`x/profile_posts`); the route takes it as one segment.
    const url = `${await origin()}/v1/fleet/workflows/${workflowId.replace(/\//g, '%2F')}/${contentHash}`;
    const response = await doFetch(url, { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error(`manifest status ${response.status}`);
    return (await response.json()) as FleetWorkflowFetchResponse;
  };

  /** Sync the catalog. A failure is swallowed: the held hash stays old and the next check-in retries. */
  async function syncCatalogNow(token: string) {
    try {
      const response = await doFetch(`${await origin()}/v1/fleet/catalog`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) return;
      await syncCatalog((await response.json()) as FleetCatalog, deps.catalog, fetchManifest);
    } catch {
      // network error: keep what is held
    }
  }

  async function run(): Promise<FleetClientState> {
    const state = await getState();
    if (isStopped(state)) return state;
    const token = await deps.getDeviceToken();
    if (!token) return patch({ status: 'no_token', reason: 'this browser is not enrolled' });
    // A delayed or doubled alarm lands here too: honour the backoff window, else check in now.
    if (now() < state.nextAttemptMs) return state;

    const activeIds = (await deps.getActiveJobIds?.()) ?? [];
    const busy = (await deps.isBusy?.()) ?? false;
    const cleared = (await deps.kv.get<string[]>(SITES_CLEARED_KEY)) ?? [];
    const request: FleetPollRequest = {
      health: {
        browser_running: true,
        extension_bridge_up: true,
        readiness_cause: null,
        cli_version: deps.cliVersion ?? 'extension',
        extension_version: deps.extensionVersion,
        uptime_seconds: Math.max(0, Math.floor((now() - startedAt) / 1000)),
        running_job_ids: activeIds,
        accounts: (await deps.accounts?.list()) ?? [],
      },
      active_job_ids: activeIds,
      max_jobs: deps.claimJobs && !busy && activeIds.length === 0 ? 1 : 0,
      catalog_hash: await heldCatalogHash(deps.catalog),
      sites_cleared: cleared,
    };

    let response: FleetPollResponse;
    try {
      response = await post(token, request);
    } catch (error) {
      if (error instanceof StopError) {
        const status = error.code === ERROR_CODES.DEVICE_DORMANT ? 'stopped_dormant' : 'stopped_revoked';
        return stopWith(status, error.message || error.code);
      }
      const failures = state.failures + 1;
      // A device holding a job retries at the normal cadence: a blip must not look like a dead device.
      const delay = activeIds.length > 0 ? CHECK_IN_PERIOD_MS : backoffMs(CHECK_IN_PERIOD_MS, failures);
      return patch({
        status: 'backoff',
        reason: error instanceof Error ? error.message : String(error),
        failures,
        nextAttemptMs: now() + delay,
      });
    }

    if (response.device_status === 'revoked') return stopWith('stopped_revoked', 'device revoked');
    if (response.device_status === 'dormant') return stopWith('stopped_dormant', 'device dormant');

    if (cleared.length > 0) {
      const pending = (await deps.kv.get<string[]>(SITES_CLEARED_KEY)) ?? [];
      await deps.kv.set(SITES_CLEARED_KEY, pending.filter((s) => !cleared.includes(s)));
    }
    if (response.catalog_changed) await syncCatalogNow(token);
    await saveSitePauses(deps.kv, response.sites_paused ?? []);
    if (response.cancellations?.length) await deps.onCancellations?.(response.cancellations);
    if (deps.claimJobs && response.jobs?.length) await deps.onAssignments?.(response.jobs);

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
    inFlight ??= run().finally(() => {
      inFlight = null;
    });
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
      await patch({ status: 'idle', reason: null, failures: 0, nextAttemptMs: 0 });
      await ensureAlarm();
      await checkIn();
    },
    async reportSiteCleared(system) {
      const pending = (await deps.kv.get<string[]>(SITES_CLEARED_KEY)) ?? [];
      if (!pending.includes(system)) await deps.kv.set(SITES_CLEARED_KEY, [...pending, system]);
    },
    async stop() {
      await alarms().clear(CHECK_IN_ALARM);
      await patch({ status: 'idle', reason: null });
    },
    fetchManifest,
  };
}

class StopError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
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
// Account report (behind a flag, off by default)
// ---------------------------------------------------------------------------

/** The pilot's sites. */
export const ACCOUNT_SITES = ['x', 'reddit', 'linkedin'] as const;
export const ACCOUNTS_KEY = 'fleet.accounts';
export const ACCOUNTS_CHECKED_KEY = 'fleet.accountsChecked';
/** A site's account is read again after a day. */
export const WHOAMI_EVERY_MS = 24 * 60 * 60 * 1000;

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

export interface AccountReporterDeps {
  kv: KeyValueStore;
  /**
   * Run the site's whoami workflow (the runner arrives with another task). Resolve a handle when
   * signed in, null when the site shows a login wall; throw on any other failure.
   */
  runWhoami: (site: string) => Promise<string | null>;
  /** The flag: false (default) lists what is held but never runs whoami. */
  enabled?: () => boolean | Promise<boolean>;
  sites?: readonly string[];
  now?: () => number;
}

/**
 * Keeps one account per site. Merge rules (as the helper): a found handle replaces the site's
 * entry (a typed one too); null removes it; a thrown failure keeps what was there.
 */
export function createAccountReporter(deps: AccountReporterDeps): AccountsSource & {
  setTypedAccount(system: string, handle: string): Promise<boolean>;
} {
  const now = deps.now ?? Date.now;
  const sites = deps.sites ?? ACCOUNT_SITES;
  const forced = new Set<string>();
  const list = async () => (await deps.kv.get<DeviceAccount[]>(ACCOUNTS_KEY)) ?? [];
  const save = (accounts: DeviceAccount[]) => deps.kv.set(ACCOUNTS_KEY, accounts);

  return {
    list,
    force(system) {
      forced.add(system);
    },
    async setTypedAccount(system, handle) {
      const account = canonicalHandle(system, handle);
      if (!account) return false;
      const rest = (await list()).filter((a) => a.system !== system);
      await save([...rest, { system, account, source: 'typed', checked_at_ms: now() }]);
      return true;
    },
    async refresh(busy) {
      if (busy || !(await deps.enabled?.())) return;
      const checked = (await deps.kv.get<Record<string, number>>(ACCOUNTS_CHECKED_KEY)) ?? {};
      const due = sites.find((s) => forced.has(s) || now() - (checked[s] ?? 0) >= WHOAMI_EVERY_MS);
      if (!due) return;
      // One site per refresh, like the helper: a check-in is not held up by every site at once.
      forced.delete(due);
      let found: string | null;
      try {
        found = await deps.runWhoami(due);
      } catch {
        return;
      }
      await deps.kv.set(ACCOUNTS_CHECKED_KEY, { ...checked, [due]: now() });
      const rest = (await list()).filter((a) => a.system !== due);
      const handle = found === null ? null : canonicalHandle(due, found);
      await save(handle ? [...rest, { system: due, account: handle, source: 'whoami', checked_at_ms: now() }] : rest);
    },
  };
}

/** The pauses currently in force, for the Account page. */
export { activeSitePauses };
