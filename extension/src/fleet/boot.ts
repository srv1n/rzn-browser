// Wires the extension's own fleet modules into the service worker (backend
// docs/plans/browser-fleet/extension-runner.md section 3.3): the account (`account.ts`), the
// check-in client (`client.ts`), server jobs (`jobs.ts`) and the update notice (`version.ts`). background.ts only calls
// `installFleet()` at top level and routes the `fleet_account` message here.
//
// - Every worker start checks in once and keeps the 30 s alarm; the alarm checks in again.
// - No device token (signed out, or the browser is the helper's) means no check-in.
// - A revoked device is forgotten (the session stays), so the Account page offers "Add this browser".
// - After each check-in the update notice is recomputed, stored and shown on the toolbar badge.

import { createFleetConsumer, siteAccess } from '../runner/fleetConsumer';
import { createSourceSettings } from './sourceSettings';
import * as account from './account';
import { activeSitePauses, chromeKeyValueStore, idbCatalogStorage, type CatalogStorage, type KeyValueStore } from './catalog';
import { BusyError, createAccountsList, NoWhoamiError, TOP_SITES } from './accounts_list';
import { CHECK_IN_ALARM, SITES_CLEARED_KEY, createFleetClient, isStopped, type AlarmsApi, type FleetClient, type FleetClientDeps, type FleetClientState } from './client';
import { NO_NOTICE, updateNoticeFor, type UpdateNotice } from './version';
import { createJobRunner, fixtureRecipientBinding, type JobRunner, type JobRunnerDeps } from './jobs';
import { createSiteQueue, type SiteQueue } from './queue';
import {
  brokerRetryDue,
  clearBrokerMissing,
  createJobGate,
  gateLocalStep,
  localHolder,
  noteBrokerMissing,
  serverHolder,
  type JobGate,
} from './gate';
import { chromeNotifier, type Notifier } from './notify';
import { createEmailAlerts, type EmailAlerts } from './email_alerts';
import { createPool, type Pool } from './pool';
import { createFileStore } from './files';
import { createStandaloneSink, refuseUploadStandalone } from './files_sink';
import { brokerStepFunction, runWithStep, type BrokerDispatch } from '../runner';
import type { RunResultLike } from './contract';
import { createActivityReports } from './activityReports';
import { activityEntry, coerceParams, createActivity, readOnly, testParams, type Activity, type TestableWorkflow } from './activity';

export const UPDATE_NOTICE_KEY = 'fleet.updateNotice';
/** The updater's record (`updater.ts` UPDATER_KEY), read here for the Account page. */
const SELF_UPDATE_KEY = 'fleet.updater';
export const UPDATE_BADGE = { text: 'UPD', color: '#d74455' } as const;
/** A site's whoami holds the gate at most this long (the helper bounds it to 60 s). */
export const WHOAMI_DEADLINE_MS = 60_000;
/** A test run from the Activity page gets three minutes. */
export const TEST_RUN_DEADLINE_MS = 180_000;
/** The test run's output shown on the Activity page is cut at this many characters. */
const TEST_OUTPUT_CHARS = 20_000;
export const OLD_HELPER_MESSAGE =
  'This browser is signed in through an older desktop helper. Update the desktop helper, or move this browser to the extension.';

/** The account-page calls that read or change the person's added accounts (handled here, not in `account.ts`). */
const SITE_CALLS: Record<string, true> = {
  'account.check_site': true,
  'account.add_site': true,
  'account.remove_site': true,
  'account.confirm_site': true,
  'account.finish_setup': true,
};

/** Whether this browser takes workflows from RZN, and in words why not and what to do. */
export interface FleetJobsState {
  taking: boolean;
  message: string;
}
const TAKES_NONE = 'RZN does no tasks in this browser because';
/** Shown on the Account page and by `rzn-browser fleet status`. */
export const JOBS_STATES = {
  taking: { taking: true, message: 'RZN may do tasks in this browser.' },
  starting: { taking: false, message: 'The RZN extension is still starting. Look again in a few seconds.' },
  signed_out: { taking: false, message: `${TAKES_NONE} it is not signed in. Sign in on the RZN extension's Account page, then press Allow.` },
  removed: { taking: false, message: `${TAKES_NONE} it was removed from your RZN account. Reconnect it on the RZN extension's Account page, then press Allow.` },
  inactive: { taking: false, message: `${TAKES_NONE} it was inactive for too long. Sign in again on the RZN extension's Account page, then press Allow.` },
  update_needed: { taking: false, message: `${TAKES_NONE} its RZN extension is too old. Update the extension, then press Reload on the Extensions page.` },
  switched_off: { taking: false, message: `${TAKES_NONE} it is not allowed to. Press Allow on the RZN extension's Account page.` },
  paused: { taking: false, message: `${TAKES_NONE} tasks are paused in this browser. Press Resume on the RZN extension's Account page.` },
  storage_failing: { taking: false, message: `${TAKES_NONE} it can't save anything on this computer. Free up some disk space; it tries again by itself.` },
  offline: { taking: false, message: `${TAKES_NONE} it can't reach RZN. Check the internet connection; it tries again by itself.` },
  refused: { taking: false, message: `${TAKES_NONE} RZN did not accept its sign-in. Sign out on the RZN extension's Account page, then sign in again.` },
  server_error: { taking: false, message: `${TAKES_NONE} RZN answered with an error. The problem is at RZN, not in this browser; it tries again by itself.` },
} as const satisfies Record<string, FleetJobsState>;

/**
 * The pause the person set on the Settings page. With a desktop helper there is one pause for the
 * computer: a press goes to the helper, and what the helper says holds here and in every other
 * browser that uses it. A press the helper has not heard yet is `owed`, wins here at once, and is
 * passed on when the helper is back. `at` is when it was pressed. Kept apart from Allow (`sources.cloud`),
 * so resuming brings back what the person had.
 */
const PAUSE_KEY = 'sources.paused';
interface PauseState { paused: boolean; owed: boolean; at: number }
const NOT_PAUSED: PauseState = { paused: false, owed: false, at: 0 };
/** An older Resume is not passed on: it could lift a pause someone set since in another browser. */
const OWED_RESUME_MS = 2 * 60_000;
/** The first claim waits this long for the helper to say whether it is paused. */
export const HELPER_PAUSE_WAIT_MS = 2_000;

type DeviceCredentials = Awaited<ReturnType<typeof account.getDeviceToken>>;

/** The slice of `account.ts` the boot uses (the module's shared instance in the extension). */
export interface AccountApi {
  getDeviceToken(): Promise<DeviceCredentials>;
  forgetDevice(id: string, origin: string): Promise<boolean | void>;
  handleMessage(message: any, sender: { id?: string; url?: string }): Promise<{ success: boolean; result?: any; error?: string }>;
}

interface ActivityRunOptions {
  runId: string;
  workflowHash: string;
  deadlineMs: number;
  isCancelled: () => boolean;
  /** Keeps the run on its workflow's own site, as a server job is kept. */
  bind: ReturnType<typeof siteAccess>['bind'];
}

export interface FleetBootDeps {
  account: AccountApi;
  kv: KeyValueStore;
  catalog: CatalogStorage;
  extensionVersion: string;
  /** Shows or clears the toolbar badge for the update notice. */
  setBadge?: (badge: { text: string; color: string } | null) => Promise<void> | void;
  alarms?: AlarmsApi;
  fetch?: typeof fetch;
  now?: () => number;
  /** Reads a catalog workflow for an Activity test run or account check. */
  runActivityJob?: (manifest: unknown, params: Record<string, unknown>, options: ActivityRunOptions) => Promise<RunResultLike>;
  localJobs?: boolean;
  jobDispatch?: BrokerDispatch;
  abortSession?: (sessionId: string, preserveTab: boolean) => Promise<boolean>;
  ownedTabs?: import('../workflowTabLifecycle').OwnedWorkflowTabs;
  storageReady?: Promise<void>;
  /** Unit seam for the authenticated poll and delivery adapter. Production supplies jobDispatch. */
  wholeJob?: JobRunnerDeps['wholeJob'];
  /** `chrome.storage.session` in the extension: the running job and the results not yet taken. */
  session?: KeyValueStore;
  keepalive?: () => unknown;
  /**
   * The helper's `account.status` for a browser, or null with no broker connected. Used at sign-in:
   * a helper that holds a device for this browser and does not know `claims_fleet_jobs` would keep
   * claiming for it, so the extension does not also enroll.
   */
  helperAccountStatus?: (browserInstanceId: string) => Promise<any | null>;
  /** Pauses or resumes the desktop helper too; false when it did not answer. */
  helperPause?: (paused: boolean) => Promise<boolean>;
  /** Browser notifications when RZN needs the person (BFL-T-0044); none when absent. */
  notify?: Notifier;
  /** The server-held "email me if my browser stops working" choice; built from the device token when absent. */
  emailAlerts?: EmailAlerts;
  pool?: Pool;
  /** What this browser ran, for the Activity page; built on `kv` when absent. */
  activity?: Activity;
  /** True while the desktop helper is connected; the dashboard then shows Runs, Workflows and Logs. */
  helperConnected?: () => boolean;
  /** Extra client wiring (busy). */
  client?: Partial<FleetClientDeps>;
}

export interface FleetBoot {
  client: FleetClient;
  jobs: JobRunner | null;
  /** One job at a time across server jobs and local runs. */
  gate: JobGate;
  localEnabled(): Promise<boolean>;
  queue?: SiteQueue;
  /** For the bridge hello and the Account page: does this browser take workflows, and why not. */
  jobsState(): FleetJobsState;
  /** Asks the helper whether it is paused and follows it; a press it has not heard is passed on. */
  followHelperPause(ask: () => Promise<boolean>): Promise<void>;
  /** Resolves once `jobsState()` reflects the stored device (read at worker start). */
  ready: Promise<void>;
  /**
   * The gate for one native-broker message of a local run: `execute_step` takes or renews the
   * hold (refused while a server job runs), `session_close` frees it. Null means go ahead.
   */
  gateLocalMessage(cmd: string, sessionId: string, stepBudgetMs: number): ReturnType<typeof gateLocalStep>;
  /** No native host installed: true the first time (log it once), then quiet. */
  brokerMissing(): Promise<boolean>;
  /** A connect attempt is due (never missing, or the 5 min retry has come). */
  brokerRetryDue(): Promise<boolean>;
  brokerFound(): Promise<void>;
  /** Worker start: the alarm, one check-in, the notice. */
  start(): Promise<void>;
  /** True when the alarm was the fleet's. */
  handleAlarm(alarm: { name: string }): Promise<boolean>;
  /** The Account page's `fleet_account` calls, with the client's state and the update notice added to `account.status`. */
  handleMessage(message: any, sender: { id?: string; url?: string }): Promise<{ success: boolean; result?: any; error?: string }>;
  /** The notice held now (for the badge refresh in background.ts). */
  updateNotice(): UpdateNotice;
}

export function createFleetBoot(deps: FleetBootDeps): FleetBoot {
  let notice: UpdateNotice = NO_NOTICE;
  let badgeShown = false;
  const now = deps.now ?? Date.now;

  const session = deps.session ?? deps.kv;
  const gate = createJobGate(session, deps.now);
  const sources = deps.localJobs || deps.jobDispatch ? createSourceSettings(deps.kv) : undefined;
  const enabled = async (source: 'local' | 'cloud') => {
    if (!sources) return true;
    try {
      await deps.storageReady;
      return (await sources.view())[source];
    } catch { return false; }
  };
  const pauseState = async () => ({ ...NOT_PAUSED, ...(await deps.kv.get<Partial<PauseState>>(PAUSE_KEY)) });
  const isPaused = async () => {
    try { return (await pauseState()).paused; } catch { return true; }
  };
  // One change at a time, and never a wait for the helper inside one: a new press wins at once.
  let pauseWrites: Promise<unknown> = Promise.resolve();
  const changePause = (next: (held: PauseState) => PauseState) => {
    const write = pauseWrites.then(async () => deps.kv.set(PAUSE_KEY, next(await pauseState())));
    pauseWrites = write.catch(() => undefined);
    return write;
  };
  /** Counts presses and deliveries: a helper reading begun before one is out of date. */
  let pauseTurn = 0;
  let tells: Promise<unknown> = Promise.resolve();
  /** Tells the helper the newest press it has not heard, one call at a time. False: it did not answer. */
  function tellHelper(): Promise<boolean> {
    const told = tells.then(async () => {
      const { owed, paused, at } = await pauseState();
      if (!owed) return true;
      if (!(await deps.helperPause?.(paused))) return false;
      pauseTurn++;
      await changePause((held) => held.at === at && held.paused === paused ? { ...held, owed: false } : held);
      return true;
    }).catch(() => false);
    tells = told;
    return told;
  }
  /** Saved here first, so it holds with no helper. Returns whether the helper followed. */
  async function setPaused(paused: boolean): Promise<boolean> {
    pauseTurn++;
    await changePause(() => ({ paused, owed: true, at: now() }));
    await refreshJobsState();
    return tellHelper();
  }
  async function followHelperPause(ask: () => Promise<boolean>): Promise<void> {
    const turn = pauseTurn;
    const paused = await ask();
    await changePause((held) => {
      if (turn !== pauseTurn) return held;
      const owed = held.owed && held.paused !== paused && (held.paused || now() - held.at < OWED_RESUME_MS);
      return owed ? held : { ...held, paused, owed: false };
    });
    helperHeard();
    await refreshJobsState();
    await tellHelper();
  }
  // A pause set on the helper while this worker slept is not known here until the helper says so.
  let helperHeard = () => {};
  const helperKnown = deps.helperPause && new Promise<void>((resolve) => {
    helperHeard = resolve;
    setTimeout(resolve, HELPER_PAUSE_WAIT_MS);
  });
  const heldByPause = async () => { await helperKnown; return isPaused(); };
  /** The last look before a job starts: it may have waited minutes for its site since it was let in. */
  const mayStart = async (recipient: string) => {
    if (!await enabled('cloud') || await heldByPause()) return false;
    if ((await client.getState()).status.startsWith('stopped')) return false;
    const to = await getCredentials();
    return !!to && recipient === await fixtureRecipientBinding(to.origin, to.token);
  };
  const dispatch = deps.jobDispatch;
  const queue = deps.wholeJob || dispatch || deps.localJobs ? createSiteQueue(gate, deps.kv, deps.now, {session}) : undefined;
  const accountAdded = async (site: string) => (await accounts?.list())?.some(({ system }) => system === site) ?? false;
  const wholeJob = dispatch && queue ? createFleetConsumer({
    queue,
    catalog: deps.catalog, fetchManifest: (id, hash) => client.fetchManifest(id, hash),
    stepFor: (resolved, renderFailed) => brokerStepFunction(dispatch, resolved.isCancelled, undefined, deps.ownedTabs && {
      tabs: deps.ownedTabs, source: 'fleet', renderFailed, requester: resolved.job.job_id,
      site: resolved.site, account: resolved.account, workflowHash: resolved.job.workflow_hash, workflowId: resolved.job.workflow_id,
    }, deps.abortSession),
    now: deps.now,
    paused: async (recipient) => !await mayStart(recipient),
    accountAdded,
    run: fleetRunWithFiles(deps.helperConnected ?? (() => false)),
  }) : deps.wholeJob;
  let jobsState: FleetJobsState = JOBS_STATES.starting;
  const serverUrl = async () => (await deps.account.getDeviceToken())?.server_url ?? '';
  const emailAlerts = deps.emailAlerts ?? createEmailAlerts({ getDeviceToken: () => deps.account.getDeviceToken(), fetch: deps.fetch });
  const pool = deps.pool ?? createPool({ kv: deps.kv, getDeviceToken: () => deps.account.getDeviceToken(), fetch: deps.fetch, now: deps.now });
  const getDeviceToken = async () => (await deps.account.getDeviceToken())?.device_token ?? null;
  const getCredentials = async () => {
    const credentials = await deps.account.getDeviceToken();
    return credentials ? {id: credentials.device_id, origin: credentials.server_url.replace(/\/+$/, ''), token: credentials.device_token} : null;
  };
  const activityScope = wholeJob && (async () => {
    const to = await getCredentials();
    return to ? fixtureRecipientBinding(to.origin, to.token) : undefined;
  });
  const expiryAlarm = 'rzn-whole-job-expiry';
  let activityView: {scope: string; nonce: string} | undefined;
  const activity = deps.activity ?? createActivity(deps.kv, deps.now, activityScope);
  const reports = createActivityReports(deps.kv, activity, deps.extensionVersion, async () => {
    const state = await client.getState();
    return isStopped(state) ? null : getCredentials();
  }, deps.now, deps.fetch);
  const jobs = wholeJob
    ? createJobRunner({
        session,
        gate,
        getCredentials,
        wholeJob,
        queue,
        paused: async (recipient) => !await mayStart(recipient),
        keepalive: deps.keepalive,
        onResult: async (workflowId, status, done) => {
          await activity.record(activityEntry('job', done.job_id, workflowId, status, done.started_at_ms, done.finished_at_ms, done.result), done.recipient);
          await pool.record(workflowId, status);
          await deps.notify?.jobResult(workflowId, status);
        },
        onDelivery: async (post, status) => {
          if (!post.recipient) return;
          const finished = post.finished_at_ms ?? deps.now?.() ?? Date.now();
          const entry = activityEntry('job', post.job_id, post.run_result.workflow_id, post.status,
            post.started_at_ms ?? finished, finished, post.run_result);
          await activity.record({...entry, delivery: status}, post.recipient);
        },
        fetch: deps.fetch,
        now: deps.now,
        log: (message) => console.warn(`[fleet] ${message}`),
      })
    : null;

  /**
   * The site's `<site>/whoami` from the catalog, run like a job: it takes the gate, so it never
   * runs beside a server job or a local run. Only the person's Check press and a re-read the person asked for (signed back in, in the app) of
   * an added account call this. A held gate throws `BusyError`: nothing is queued.
   */
  async function runWhoami(site: string): Promise<string | null> {
    const held = await deps.catalog.getWorkflow(`${site}/whoami`);
    if (!held) throw new NoWhoamiError(site);
    const result = await runHeld('check', `whoami:${site}`, `whoami-${site}-${now()}`, `${site}/whoami`, held, {}, WHOAMI_DEADLINE_MS);
    return whoamiOutcome(result);
  }

  /**
   * A held workflow run outside a server job (an account check or a test run): it takes the gate,
   * so it never runs beside a server job or a local run, and lands on the Activity page. A held
   * gate throws `BusyError`: nothing is queued.
   */
  async function runHeld(kind: 'check' | 'test', gateName: string, runId: string, workflowId: string, held: { manifest: unknown; content_hash: string }, params: Record<string, unknown>, deadlineMs: number): Promise<RunResultLike> {
    const holder = serverHolder(gateName);
    await gate.ready;
    if (jobs?.isRunning() || !gate.acquire(holder, now() + deadlineMs + 5_000).ok) {
      throw new BusyError();
    }
    const started = now();
    try {
      const site = (held.manifest as { system?: string }).system ?? workflowId.split('/')[0];
      const access = siteAccess(held.manifest as Parameters<typeof siteAccess>[0], site, accountAdded);
      if (await access.accountMissing()) {
        const label = TOP_SITES.find(({ system }) => system === site)?.label ?? site;
        throw new Error(`This workflow needs your ${label} account. Add it on the Account page, then run it again.`);
      }
      const result = await deps.runActivityJob!(held.manifest, params, { runId, workflowHash: held.content_hash, deadlineMs, isCancelled: () => false, bind: access.bind });
      await activity.record(activityEntry(kind, runId, workflowId, result.status, started, now(), result));
      return result;
    } finally {
      gate.release(holder);
    }
  }

  /** The held read-only workflows with their parameters, for the test-run form. */
  async function testableWorkflows(): Promise<TestableWorkflow[]> {
    const ids = (await deps.catalog.listWorkflowIds().catch(() => [] as string[])).sort();
    const out: TestableWorkflow[] = [];
    for (const id of ids) {
      const held = await deps.catalog.getWorkflow(id).catch(() => undefined);
      if (held && readOnly(held.manifest)) out.push({ workflow_id: id, params: testParams(held.manifest) });
    }
    return out;
  }

  /** One test run from the Activity page: read-only workflows only, nothing goes to the server. */
  async function testRun(workflowId: string, values: Record<string, unknown>) {
    const held = await deps.catalog.getWorkflow(workflowId);
    if (!held) throw new Error(`This browser does not hold ${workflowId}.`);
    if (!readOnly(held.manifest)) throw new Error(`${workflowId} can change things on the site, so it can't be test run here.`);
    const params = coerceParams(held.manifest, values);
    let result: RunResultLike;
    try {
      result = await runHeld('test', `test:${workflowId}`, `test-${workflowId.replace('/', '-')}-${now()}`, workflowId, held, params, TEST_RUN_DEADLINE_MS);
    } catch (error) {
      if (error instanceof BusyError) throw new Error('RZN is running a job in this browser. Try again in a minute.');
      throw error;
    }
    const text = result.output === undefined ? '' : JSON.stringify(result.output, null, 2) ?? '';
    return {
      entry: (await activity.list())[0] ?? null,
      output: text.length > TEST_OUTPUT_CHARS ? `${text.slice(0, TEST_OUTPUT_CHARS)}\n… cut at ${TEST_OUTPUT_CHARS} characters` : text,
    };
  }
  const accounts = deps.runActivityJob ? createAccountsList({
        kv: deps.kv,
        runWhoami,
        now: deps.now,
        onLoggedOut: (system) => deps.notify?.loggedOut(system),
        onDifferent: (system) => deps.notify?.differentAccount(system),
      }) : undefined;

  // An alarm that wakes the worker can arrive while start() is awaiting storage.
  // Complete orphan recovery before a new poll can replace the active record.
  let recovery: Promise<void> | undefined;
  const recoverJobs = () => recovery ??= (async () => {
    // The last worker may have died after the server removed this browser and before it dropped the jobs.
    const state = await client.getState();
    if (state.status === 'stopped_revoked') await settle(state).catch(() => console.warn('[fleet] removal not finished'));
    await jobs?.recover();
  })();
  const client: FleetClient = createFleetClient({
    serverUrl,
    getDeviceToken,
    getCredentials,
    claimJobs: jobs !== null,
    canClaim: async () => (await enabled('cloud')) && !(await heldByPause()),
    accounts,
    // A scoped local job does not monopolize unrelated sites.
    isBusy: async () => {
      await gate.ready;
      if (queue) await queue.ready;
      await queue?.retryStorage();
      return (jobs?.isRunning() ?? false) || (queue ? !queue.canPoll() : gate.hasExclusiveHold());
    },
    onSitePauses: queue?.updatePauses,
    getActiveJobIds: recipient => jobs?.activeJobIds(recipient) ?? [],
    onAssignments: jobs ? (assigned, recipient) => jobs.onAssignments(assigned, recipient) : undefined,
    onCancellations: jobs ? (ids) => jobs.onCancellations(ids) : undefined,
    catalog: deps.catalog,
    kv: deps.kv,
    extensionVersion: deps.extensionVersion,
    alarms: deps.alarms,
    fetch: deps.fetch,
    now: deps.now,
    ...deps.client,
  });

  async function showNotice(next: UpdateNotice) {
    notice = next;
    await deps.kv.set(UPDATE_NOTICE_KEY, next);
    if (next.updateNeeded) {
      badgeShown = true;
      await deps.setBadge?.(UPDATE_BADGE);
    } else if (badgeShown) {
      badgeShown = false;
      await deps.setBadge?.(null);
    }
  }

  async function readJobsState(): Promise<FleetJobsState> {
    const { status, httpStatus } = await client.getState();
    if (status === 'stopped_revoked') return JOBS_STATES.removed;
    if (!(await deps.account.getDeviceToken())) return JOBS_STATES.signed_out;
    if (status === 'stopped_dormant') return JOBS_STATES.inactive;
    const held = await deps.kv.get<UpdateNotice>(UPDATE_NOTICE_KEY);
    if (updateNoticeFor({ min_extension_version: held?.minVersion }, deps.extensionVersion).updateNeeded) return JOBS_STATES.update_needed;
    if (await isPaused()) return JOBS_STATES.paused;
    if (!(await enabled('cloud'))) return JOBS_STATES.switched_off;
    if (queue?.storageFailing()) return JOBS_STATES.storage_failing;
    if (status !== 'backoff') return JOBS_STATES.taking;
    if (httpStatus === null) return JOBS_STATES.offline;
    return httpStatus === 401 ? JOBS_STATES.refused : JOBS_STATES.server_error;
  }
  const refreshJobsState = async () => (jobsState = await readJobsState());
  // Read at construction, so the first ping after a worker restart already answers correctly.
  const ready = refreshJobsState().then(() => undefined, () => undefined);

  /** After a check-in: forget a revoked device, recompute the notice from the last reply. */
  async function settle(state: FleetClientState) {
    if (state.status === 'stopped_revoked') await reports.stop();
    if (state.status === 'stopped_revoked' && state.revokedDevice) {
      if (await deps.account.forgetDevice(state.revokedDevice.id, state.revokedDevice.origin) === false) return;
      await sources?.set('cloud', false);
      await jobs?.revoke();
    }
    if (state.status === 'stopped_revoked' || state.status === 'stopped_dormant') {
      await deps.notify?.signedOut(state.status === 'stopped_revoked' ? 'This browser was removed from your RZN account, so it gets no jobs.' : 'This browser went inactive, so it gets no jobs.');
    }
    if (state.status === 'online') {
      await showNotice(
        updateNoticeFor(
          { min_extension_version: state.minExtensionVersion, extension_download_url: state.extensionDownloadUrl },
          deps.extensionVersion,
        ),
      );
      if (notice.updateNeeded) await deps.notify?.updateNeeded(notice.minVersion);
    }
    await refreshJobsState();
  }

  /** Sites the server paused until the person signs in there, less those already reported cleared. */
  async function loginWalls() {
    const cleared = (await deps.kv.get<string[]>(SITES_CLEARED_KEY)) ?? [];
    return (await activeSitePauses(deps.kv, now()))
      .filter((p) => p.until_ms == null && !cleared.includes(p.system))
      .map((p) => p.system);
  }

  /** The catalog's systems for the typeahead, and whether each can be checked. The top sites are always listed. */
  async function catalogSites() {
    const ids = await deps.catalog.listWorkflowIds().catch(() => [] as string[]);
    const systems = new Map<string, boolean>(TOP_SITES.map((s) => [s.system, false]));
    for (const id of ids) {
      const [system, name] = id.split('/');
      if (system && name) systems.set(system, (systems.get(system) ?? false) || name === 'whoami');
    }
    return [...systems].map(([system, whoami]) => ({ system, whoami }));
  }

  /** The Account page's calls on the added-accounts list. */
  async function siteCall(method: string, params: Record<string, any>): Promise<{ success: boolean; result?: any; error?: string }> {
    const list = accounts!;
    const system = String(params.system ?? '');
    switch (method) {
      case 'account.check_site':
        return { success: true, result: await list.check(system) };
      case 'account.add_site': {
        const ok = await list.add(system, String(params.handle ?? ''), params.source === 'checked' ? 'checked' : 'typed');
        return ok ? { success: true, result: { ok: true } } : { success: false, error: 'That account name could not be read.' };
      }
      case 'account.remove_site':
        await list.remove(system);
        return { success: true, result: { ok: true } };
      case 'account.confirm_site':
        return { success: true, result: { ok: await list.confirm(system) } };
      default:
        await list.finishSetup();
        return { success: true, result: { ok: true } };
    }
  }

  return {
    client,
    jobs,
    gate,
    queue,
    localEnabled: () => enabled('local'),
    jobsState: () => jobsState,
    followHelperPause,
    ready,
    gateLocalMessage(cmd, sessionId, stepBudgetMs) {
      if (!sessionId) return null;
      if (cmd === 'session_close') {
        gate.release(localHolder(sessionId));
        return null;
      }
      return cmd === 'execute_step' ? gateLocalStep(gate, sessionId, (deps.now ?? Date.now)(), stepBudgetMs) : null;
    },
    brokerMissing: () => {
      helperHeard();
      return noteBrokerMissing(session, (deps.now ?? Date.now)());
    },
    brokerRetryDue: () => brokerRetryDue(session, (deps.now ?? Date.now)()),
    brokerFound: () => clearBrokerMissing(session),
    async start() {
      // A job on record from a worker that died is reported before this worker asks for another.
      if (jobs) {
        const alarms = deps.alarms ?? globalThis.chrome?.alarms;
        if (alarms && !await alarms.get(expiryAlarm)) await alarms.create(expiryAlarm, {periodInMinutes: 1});
      }
      await recoverJobs();
      notice = (await deps.kv.get<UpdateNotice>(UPDATE_NOTICE_KEY)) ?? NO_NOTICE;
      if (notice.updateNeeded) {
        // A reload with a newer manifest clears the notice before the next check-in.
        await showNotice(updateNoticeFor({ min_extension_version: notice.minVersion, extension_download_url: notice.downloadUrl }, deps.extensionVersion));
      }
      await client.start();
      await settle(await client.getState());
    },
    async handleAlarm(alarm) {
      if (jobs && alarm.name === expiryAlarm) {
        await jobs.expirePending();
        return true;
      }
      if (alarm.name !== CHECK_IN_ALARM) return false;
      await recoverJobs();
      await settle(await client.checkIn());
      await jobs?.flushPending();
      if (activityScope) await reports.tick();
      return true;
    },
    async handleMessage(message, sender) {
      if (sources && message?.method === 'account.set_source') {
        const allowed = await deps.account.handleMessage({method: 'account.status'}, sender);
        if (!allowed.success) return allowed;
        await deps.storageReady;
        if (message.params?.source === 'cloud' && message.params.enabled === true && !await deps.account.getDeviceToken()) {
          return {success: false, error: 'Sign in first.'};
        }
        const response = await sources.handleMessage(message, sender);
        if (response.success) await refreshJobsState();
        return response;
      }
      if (message?.method === 'account.sign_in' || message?.method === 'account.add_browser') {
        const browserId = typeof message?.params?.browser_instance_id === 'string' ? message.params.browser_instance_id : '';
        const helper = browserId ? await deps.helperAccountStatus?.(browserId).catch(() => null) : null;
        if (helper?.enrolled && helper.understands_claims_fleet_jobs !== true) return { success: false, error: OLD_HELPER_MESSAGE };
      }
      if ((message?.method === 'account.get_notify' || message?.method === 'account.set_notify') && deps.notify) {
        const allowed = await deps.account.handleMessage({ method: 'account.status' }, sender);
        if (!allowed.success) return allowed;
        if (message.method === 'account.set_notify') await deps.notify.setEnabled(message.params?.on !== false);
        return { success: true, result: { on: await deps.notify.enabled() } };
      }
      if (message?.method === 'account.get_pool' || message?.method === 'account.set_pool') {
        const allowed = await deps.account.handleMessage({ method: 'account.status' }, sender);
        if (!allowed.success) return allowed;
        try { return { success: true, result: message.method === 'account.set_pool' ? await pool.setJoined(message.params?.join === true) : await pool.view() }; }
        catch (cause) { return { success: false, error: cause instanceof Error ? cause.message : 'Something went wrong.' }; }
      }
      const reporting = message?.method === 'account.submit_activity' || message?.method === 'account.auto_activity';
      if (reporting || message?.method === 'account.activity' || message?.method === 'account.clear_activity' || message?.method === 'account.test_run' || message?.method === 'account.helper') {
        const allowed = await deps.account.handleMessage({ method: 'account.status' }, sender);
        if (!allowed.success) return allowed;
        const helper = deps.helperConnected?.() ?? false;
        if (message.method === 'account.helper') return { success: true, result: { connected: helper } };
        if (reporting) {
          const view = activityView;
          if (!view || message.params?.nonce !== view.nonce || view.scope !== await activityScope?.()
              || isStopped(await client.getState())) {
            return {success: false, error: 'Refresh Activity and check your sign-in.'};
          }
          if (message.method === 'account.submit_activity') {
            return {success: true, result: await reports.submit(view.scope, message.params.entries)};
          }
          const enabled = message.params.enabled === true;
          await (enabled ? reports.enable(view.scope) : reports.stop());
          return {success: true, result: {enabled}};
        }
        if (message.method === 'account.clear_activity') {
          const view = activityView;
          if (!view || message.params?.nonce !== view.nonce || !await activity.clearFor(view.scope)) {
            return {success: false, error: 'Refresh Activity before clearing local history.'};
          }
          activityView = undefined;
          return {success: true, result: {cleared: true}};
        }
        if (message.method === 'account.activity' && activityScope) {
          const scope = await activityScope();
          const [entries, workflows] = await Promise.all([activity.list(scope), deps.runActivityJob ? testableWorkflows() : []]);
          const revoked = (await client.getState()).status === 'stopped_revoked';
          if (!scope || revoked || scope !== await activityScope()) {
            activityView = undefined;
            return {success: true, result: {entries: [], workflows: [], running: false, helper, scoped: true, revoked}};
          }
          if (activityView?.scope !== scope) activityView = {scope, nonce: crypto.randomUUID()};
          return {success: true, result: {entries, workflows, running: jobs?.isRunning() ?? false,
            helper, scoped: true, autoSubmit: await reports.enabled(scope), clearNonce: activityView.nonce}};
        }
        if (message.method === 'account.activity') {
          return { success: true, result: { localOnly: true, entries: await activity.list(), workflows: deps.runActivityJob ? await testableWorkflows() : [], running: jobs?.isRunning() ?? false, helper } };
        }
        if (!deps.runActivityJob) return { success: false, error: 'This browser does not run workflows itself.' };
        try { return { success: true, result: await testRun(String(message.params?.workflow_id ?? ''), message.params?.params ?? {}) }; }
        catch (cause) { return { success: false, error: cause instanceof Error ? cause.message : 'Something went wrong.' }; }
      }
      if (message?.method === 'account.get_email_alerts' || message?.method === 'account.set_email_alerts') {
        const allowed = await deps.account.handleMessage({ method: 'account.status' }, sender);
        if (!allowed.success) return allowed;
        try {
          if (message.method === 'account.set_email_alerts') return { success: true, result: { available: true, enabled: await emailAlerts.setEmailAlerts(message.params?.enabled === true) } };
          // Not signed in through the extension: nothing to read, and the page says why.
          if (!(await emailAlerts.signedIn())) return { success: true, result: { available: false } };
          return { success: true, result: { available: true, enabled: await emailAlerts.getEmailAlerts() } };
        } catch (cause) { return { success: false, error: cause instanceof Error ? cause.message : 'Something went wrong.' }; }
      }
      if (typeof message?.method === 'string' && message.method in SITE_CALLS && accounts) {
        // The same caller check as every other account call: a status call answers it.
        const allowed = await deps.account.handleMessage({ method: 'account.status' }, sender);
        if (!allowed.success) return allowed;
        return await siteCall(message.method, message.params ?? {});
      }
      if (message?.method === 'account.set_paused') {
        const allowed = await deps.account.handleMessage({ method: 'account.status' }, sender);
        if (!allowed.success) return allowed;
        const paused = message.params?.paused === true;
        return { success: true, result: { paused, helper: await setPaused(paused) } };
      }
      if (message?.method === 'account.site_cleared') {
        const allowed = await deps.account.handleMessage({ method: 'account.status' }, sender);
        if (!allowed.success) return allowed;
        // The next check-in tells the server, which lifts the pause.
        await client.reportSiteCleared(String(message.params?.system ?? ''));
        return { success: true, result: { ok: true } };
      }
      // Sign-out can wait for remote revocation. Stop work and drop payloads
      // as soon as the sender has passed the account page check.
      if (message?.method === 'account.sign_out') {
        const allowed = await deps.account.handleMessage({method: 'account.status'}, sender);
        if (!allowed.success) return allowed;
        activityView = undefined;
        await reports.stop();
        await sources?.set('cloud', false);
        await Promise.all([client.stop(), jobs?.revoke()]);
      }
      const reply = await deps.account.handleMessage(message, sender);
      if (!reply.success) return reply;
      switch (message?.method) {
        case 'account.status': {
          const state = await client.getState();
          const browser = message.params?.browser_instance_id;
          const helper = browser ? await deps.helperAccountStatus?.(browser).catch(() => null) : null;
          reply.result = {
            helper_access: !helper ? 'absent' : helper.extension_account === true ? 'ready' : 'update',
            ...reply.result,
            ...(sources && {sources: await sources.view()}),
            fleet: { state: state.status, reason: state.reason, last_check_in_ms: state.lastCheckInMs, login_walls: await loginWalls() },
            ...(jobs && {fleet_jobs: await refreshJobsState()}),
            paused: await isPaused(),
            accounts: (await accounts?.list()) ?? [],
            fleet_accounts: accounts ? { added: await accounts.added(), sites: await catalogSites(), setup_done: await accounts.setupDone() } : undefined,
            update_notice: notice,
            // updater.ts fallback: a newer release this browser cannot install itself.
            self_update: { manual: (await deps.kv.get<{ manual?: string | null }>(SELF_UPDATE_KEY))?.manual ?? null },
            notify: deps.notify ? await deps.notify.enabled() : undefined,
          };
          break;
        }
        case 'account.sign_in':
        case 'account.add_browser':
          await sources?.set('cloud', false);
          // A new device token: clear any revoke/dormant stop and check in now.
          await jobs?.revoke();
          await client.resume().catch(() => undefined);
          await settle(await client.getState());
          break;
        case 'account.sign_out':
          await refreshJobsState();
          break;
      }
      return reply;
    },
    updateNotice: () => notice,
  };
}

/** The helper's `whoami_outcome`: a handle, null for a login wall, a throw for anything else. */
export function whoamiOutcome(result: RunResultLike): string | null {
  if (result.status === 'succeeded') {
    const found = findStringField(result.output, 'account');
    if (found) return found;
    throw new Error('whoami found no account');
  }
  const error = result.error as { code?: string; message?: string } | undefined;
  const summary = result.failure_summary as { error_class?: string } | undefined;
  const text = `${error?.code ?? ''} ${error?.message ?? ''} ${summary?.error_class ?? ''}`.toLowerCase();
  if (['login_required', 'login required', 'auth_wall'].some((marker) => text.includes(marker))) return null;
  throw new Error(error?.message || 'whoami failed');
}

function findStringField(value: unknown, key: string): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findStringField(item, key);
      if (found) return found;
    }
  } else if (value && typeof value === 'object') {
    const own = (value as Record<string, unknown>)[key];
    if (typeof own === 'string' && own) return own;
    for (const nested of Object.values(value)) {
      const found = findStringField(nested, key);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Preserve the fleet runner's file handling in both the shared cloud consumer and
 * read-only diagnostics. The extension can run with no desktop helper.
 */
function fleetRunWithFiles(helperConnected: () => boolean): typeof runWithStep {
  return async (manifest, params, options, step, onEvent) => {
    const base = {...options, source: 'fleet'};
    if (helperConnected()) return runWithStep(manifest, params, {...base, screenshots: false}, step, onEvent);
    const sink = createStandaloneSink(createFileStore(), options.runId!, onEvent);
    try {
      return await runWithStep(manifest, params, {...base, screenshots: true}, refuseUploadStandalone(step), sink.onEvent);
    } finally {
      await sink.flush();
    }
  };
}

/**
 * The service-worker wiring. Call once at the top level of background.ts so the alarm listener is
 * registered before Chrome delivers the alarm that woke the worker.
 */
export function installFleet(extra: Partial<FleetBootDeps> & { dispatch?: BrokerDispatch; brokerConnected?: () => boolean } = {}): FleetBoot {
  const { dispatch, brokerConnected, ...rest } = extra;
  // No content script may access stored fleet credentials or held results.
  const cloudDispatch = extra.ownedTabs ? dispatch : undefined;
  const accessReady = cloudDispatch ? account.restrictFixtureStorage() : Promise.resolve();
  void accessReady.catch(() => console.warn('[fleet] storage protection unavailable'));
  const run = fleetRunWithFiles(brokerConnected ?? (() => false));
  const boot = createFleetBoot({
    storageReady: accessReady,
    jobDispatch: cloudDispatch,
    // An account check and a test run get what a server job gets: their own tab, the checked document, no debugger.
    runActivityJob: dispatch ? (manifest, params, {bind, ...options}) => {
      const {id, system: site} = manifest as {id: string; system: string};
      return run(manifest, params, {...options, session: {origin: 'fleet', jobId: options.runId, site}},
        bind(brokerStepFunction(dispatch, options.isCancelled, undefined, extra.ownedTabs && {
          tabs: extra.ownedTabs, source: 'fleet', requester: options.runId, site, workflowHash: options.workflowHash, workflowId: id,
        }, extra.abortSession)));
    } : undefined,
    helperConnected: brokerConnected,
    session: chrome.storage?.session ? chromeKeyValueStore(chrome.storage.session) : undefined,
    keepalive: () => chrome.runtime.getPlatformInfo?.(),
    account: extra.account ?? {
      getDeviceToken: async () => { await accessReady; return account.getDeviceToken(); },
      forgetDevice: account.forgetDevice,
      handleMessage: async (message, sender) => {
        try { await accessReady; } catch { return {success: false, error: 'fleet storage unavailable'}; }
        return account.handleFleetAccountMessage(message, sender);
      },
    },
    kv: extra.kv ?? chromeKeyValueStore(),
    notify: extra.notify ?? chromeNotifier(),
    catalog: extra.catalog ?? idbCatalogStorage(),
    extensionVersion: chrome.runtime.getManifest().version,
    setBadge: async (badge) => {
      await chrome.action?.setBadgeText?.({ text: badge?.text ?? '' });
      if (badge) await chrome.action?.setBadgeBackgroundColor?.({ color: badge.color });
    },
    ...rest,
  });
  chrome.alarms?.onAlarm?.addListener((alarm) => {
    void boot.handleAlarm(alarm).catch((error) => console.warn('[fleet] check-in failed:', error));
  });
  void boot.start().catch((error) => console.warn('[fleet] start failed:', error));
  return boot;
}
