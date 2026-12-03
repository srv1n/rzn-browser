// Wires the extension's own fleet modules into the service worker (backend
// docs/plans/browser-fleet/extension-runner.md section 3.3): the account (`account.ts`), the
// check-in client (`client.ts`), server jobs (`jobs.ts`) and the update notice (`version.ts`). background.ts only calls
// `installFleet()` at top level and routes the `fleet_account` message here.
//
// - Every worker start checks in once and keeps the 30 s alarm; the alarm checks in again.
// - No device token (signed out, or the browser is the helper's) means no check-in.
// - A revoked device is forgotten (the session stays), so the Account page offers "Add this browser".
// - After each check-in the update notice is recomputed, stored and shown on the toolbar badge.

import * as account from './account';
import { chromeKeyValueStore, idbCatalogStorage, type CatalogStorage, type KeyValueStore } from './catalog';
import { CHECK_IN_ALARM, createFleetClient, type AlarmsApi, type FleetClient, type FleetClientDeps, type FleetClientState } from './client';
import { NO_NOTICE, updateNoticeFor, type UpdateNotice } from './version';
import { createJobRunner, loadJobManifest, type JobRunner, type JobRunnerDeps } from './jobs';
import {
  brokerRetryDue,
  clearBrokerMissing,
  createJobGate,
  gateLocalStep,
  isLocalHold,
  localHolder,
  noteBrokerMissing,
  type JobGate,
} from './gate';
import { createFileStore } from './files';
import { createStandaloneSink, refuseUploadStandalone } from './files_sink';
import { brokerStepFunction, runWithStep, type BrokerDispatch } from '../runner';

export const UPDATE_NOTICE_KEY = 'fleet.updateNotice';
export const UPDATE_BADGE = { text: 'UPD', color: '#d74455' } as const;

type DeviceCredentials = Awaited<ReturnType<typeof account.getDeviceToken>>;

/** The slice of `account.ts` the boot uses (the module's shared instance in the extension). */
export interface AccountApi {
  getDeviceToken(): Promise<DeviceCredentials>;
  forgetDevice(): Promise<void>;
  handleMessage(message: any, sender: { id?: string; url?: string }): Promise<{ success: boolean; result?: any; error?: string }>;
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
  /** Runs a server job's manifest. Present means this browser claims jobs (it has a device token only when signed in via the extension). */
  runJob?: JobRunnerDeps['run'];
  /** `chrome.storage.session` in the extension: the running job and the results not yet taken. */
  session?: KeyValueStore;
  keepalive?: () => unknown;
  /** Extra client wiring (accounts, busy). */
  client?: Partial<FleetClientDeps>;
}

export interface FleetBoot {
  client: FleetClient;
  jobs: JobRunner | null;
  /** One job at a time across server jobs and local runs. */
  gate: JobGate;
  /** For the bridge hello: this extension is signed in and enrolled itself, so it claims for its browser. */
  claimsFleetJobs(): boolean;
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

  const session = deps.session ?? deps.kv;
  const gate = createJobGate(session, deps.now);
  let enrolled = false;
  const serverUrl = async () => (await deps.account.getDeviceToken())?.server_url ?? '';
  const getDeviceToken = async () => (await deps.account.getDeviceToken())?.device_token ?? null;
  const jobs = deps.runJob
    ? createJobRunner({
        session,
        gate,
        serverUrl,
        getDeviceToken,
        loadManifest: (id, hash) => loadJobManifest(deps.catalog, client.fetchManifest, id, hash),
        run: deps.runJob,
        keepalive: deps.keepalive,
        fetch: deps.fetch,
        now: deps.now,
        log: (message) => console.warn(`[fleet] ${message}`),
      })
    : null;
  const client: FleetClient = createFleetClient({
    serverUrl,
    getDeviceToken,
    claimJobs: jobs !== null,
    // A local run holding the browser: claim nothing and report busy.
    isBusy: async () => {
      await gate.ready;
      return (jobs?.isRunning() ?? false) || isLocalHold(gate.current());
    },
    getActiveJobIds: () => jobs?.activeJobIds() ?? [],
    onAssignments: jobs ? (assigned) => jobs.onAssignments(assigned) : undefined,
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

  /** After a check-in: forget a revoked device, recompute the notice from the last reply. */
  async function settle(state: FleetClientState) {
    if (state.status === 'stopped_revoked' && (await deps.account.getDeviceToken())) {
      await deps.account.forgetDevice();
    }
    enrolled = jobs !== null && !!(await deps.account.getDeviceToken()) && state.status !== 'stopped_revoked' && state.status !== 'stopped_dormant';
    if (state.status === 'online') {
      await showNotice(
        updateNoticeFor(
          { min_extension_version: state.minExtensionVersion, extension_download_url: state.extensionDownloadUrl },
          deps.extensionVersion,
        ),
      );
    }
  }

  return {
    client,
    jobs,
    gate,
    claimsFleetJobs: () => enrolled,
    gateLocalMessage(cmd, sessionId, stepBudgetMs) {
      if (!sessionId) return null;
      if (cmd === 'session_close') {
        gate.release(localHolder(sessionId));
        return null;
      }
      return cmd === 'execute_step' ? gateLocalStep(gate, sessionId, (deps.now ?? Date.now)(), stepBudgetMs) : null;
    },
    brokerMissing: () => noteBrokerMissing(session, (deps.now ?? Date.now)()),
    brokerRetryDue: () => brokerRetryDue(session, (deps.now ?? Date.now)()),
    brokerFound: () => clearBrokerMissing(session),
    async start() {
      // A job on record from a worker that died is reported before this worker asks for another.
      await jobs?.recover();
      notice = (await deps.kv.get<UpdateNotice>(UPDATE_NOTICE_KEY)) ?? NO_NOTICE;
      if (notice.updateNeeded) {
        // A reload with a newer manifest clears the notice before the next check-in.
        await showNotice(updateNoticeFor({ min_extension_version: notice.minVersion, extension_download_url: notice.downloadUrl }, deps.extensionVersion));
      }
      await client.start();
      await settle(await client.getState());
    },
    async handleAlarm(alarm) {
      if (alarm.name !== CHECK_IN_ALARM) return false;
      await settle(await client.checkIn());
      await jobs?.flushPending();
      return true;
    },
    async handleMessage(message, sender) {
      const reply = await deps.account.handleMessage(message, sender);
      if (!reply.success) return reply;
      switch (message?.method) {
        case 'account.status': {
          const state = await client.getState();
          reply.result = {
            ...reply.result,
            fleet: { state: state.status, reason: state.reason, last_check_in_ms: state.lastCheckInMs },
            update_notice: notice,
          };
          break;
        }
        case 'account.sign_in':
        case 'account.add_browser':
          // A new device token: clear any revoke/dormant stop and check in now.
          await client.resume().catch(() => undefined);
          await settle(await client.getState());
          break;
        case 'account.sign_out':
          await client.stop();
          enrolled = false;
          break;
      }
      return reply;
    },
    updateNotice: () => notice,
  };
}

/**
 * A server job's run in this browser: the WASM runner over the background's broker dispatcher.
 * Standalone, screenshots go to the origin-private file store and `upload_file` is refused; with a
 * broker connected files are the helper's business, so screenshots stay off.
 */
export function extensionJobRun(dispatch: BrokerDispatch, brokerConnected: () => boolean): JobRunnerDeps['run'] {
  return async (manifest, params, options) => {
    const step = brokerStepFunction(dispatch);
    const base = { ...options, source: 'fleet' };
    if (brokerConnected()) return await runWithStep(manifest, params, { ...base, screenshots: false }, step);
    const sink = createStandaloneSink(createFileStore(), options.runId);
    try {
      return await runWithStep(manifest, params, { ...base, screenshots: true }, refuseUploadStandalone(step), sink.onEvent);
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
  const boot = createFleetBoot({
    runJob: dispatch ? extensionJobRun(dispatch, brokerConnected ?? (() => false)) : undefined,
    session: chrome.storage?.session ? chromeKeyValueStore(chrome.storage.session) : undefined,
    keepalive: () => chrome.runtime.getPlatformInfo?.(),
    account: extra.account ?? {
      getDeviceToken: account.getDeviceToken,
      forgetDevice: account.forgetDevice,
      handleMessage: account.handleFleetAccountMessage,
    },
    kv: extra.kv ?? chromeKeyValueStore(),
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
