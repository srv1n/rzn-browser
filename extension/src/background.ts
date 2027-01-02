// Background script for RZN Browser Automation
// Handles communication between broker and content script
import { pruneDOM } from './domPrune';
import { assetPath, assetURL } from './assetPath';

import { logInfo, logError, logDebug, logWarn, setNativePort } from './logger';
import { cdpIntegration } from './cdp/integration';
import { accessibilityService } from './cdp/accessibility';
import { ExecutionTier } from './cdp/executionStrategy';
import { frameRouter } from './cdp/frameRouter';
import { networkCapture } from './networkCaptureRuntime';
import { cdpErrorText, isExecutionContextDestroyedCdpError } from './cdp/errors';
import { setFlags, getFlags } from './config/flags';
import { cdpSessionManager } from './runtime/cdp_session_manager';
import { getActiveBrowserTab, getActiveBrowserTabId } from './browserTabs';
import {
  retainedWorkflowTabLifecyclePayload,
  type RetainedWorkflowTabState,
  updateRetainedWorkflowTabState,
} from './workflowTabRetention';
import { actionSuccess } from './actions/actionResult';
import { RZN_EVAL_ERROR_KEY, evalErrorFromScriptingResult } from './scriptingEvalResult';
import { buildScriptEvalBody } from './scriptingEvalBody';
import { tabNavigationChanged, type TabNavigationState } from './tabNavigation';
import { RZN_BUILD_SIGNATURE, RZN_EXTENSION_TARGET, RZN_PAGE_TEST_BRIDGE_ENABLED, RZN_STANDALONE_FIXTURE } from './buildInfo';
import { createLocalJobConsumer } from './runner/localConsumer';
import { resolveWholeJob, runWholeJob } from './runner/jobConsumer';
import { createAgentSessions } from './runner/agentSessions';
import { brokerStepFunction as wholeJobSteps, type BrokerSessionLifetime } from './runner';
import { serverRendering } from './cdp/attach';
import { renderLentTab, stopRendering } from './runner/renderedTab';
import { matchTabs } from './tabLookup';
declare const __RZN_OFFLINE_FIXTURE__: boolean;
declare const __RZN_DOCUMENT_CAPTURE__: boolean;
// Vite sets this only when both the test bridge and document experiment are enabled.
import { captureOwnedFetch, waitInOwnedDocument } from './runner/documentCapture';
const isolatedFixture = (typeof __RZN_OFFLINE_FIXTURE__ !== 'undefined' && __RZN_OFFLINE_FIXTURE__);
import { installOwnedWorkflowTabs } from './runner/ownedTabBrowser';
import type { PackagedScript } from 'virtual:rzn-packaged-scripts';
import { serverScript } from './serverScript';
import { installRunnerSpike, loadRunner, type ManagedTabGuard } from './runner'; // BFL-T-0033 extension-runner spike
import { helperRequest, getDeviceToken, personRequest, state as accountState, STORAGE_KEY as ACCOUNT_KEY } from './fleet/account';
import { openGrantedFiles } from './fleet/files';
import { createPublicCatalog, idbCatalogStorage } from './fleet/catalog';
import { installFleet, UPDATE_BADGE } from './fleet/boot';
import { installSelfReload } from './fleet/self_reload'; // BFL-T-0049 reloads itself when the version on disk changes
import { WHOLE_JOBS_VERSION } from './wholeJobProtocol';
import { installUpdater } from './fleet/updater'; // BFL-T-0052 writes newer releases into its own folder
import { installExternalVersionReply } from './fleet/external'; // BFL-T-0053 join page asks the version
import { BROKER_MISSING_RETRY_MS } from './fleet/gate'; // BFL-T-0034/0035/0040 the extension's own fleet client
import {handleFleetRunNotice,installFleetNotificationClickHandler} from './ui/notifications';
import { FleetWindowRegistry } from './ui/fleetWindow';
import { badgeForState } from './ui/badge';
import { RENDERED_MESSAGE, watchScroll } from './capture';
import { createSaver } from './saved';
import { createLibrary } from './saved/library';
import { createQueue } from './saved/queue';
import { copyOldSites } from './saved/sites';
import { idbPageStore } from './saved/store';
import { pageStatus, SAVED_PAGES_CMD } from './ui/savedPages';
import {
  activeLeaseExpirationsAfterStartup,
  cdpTargetTabIdsToDetachOnStartup,
  normalizePersistedCdpLeases,
  removePersistedCdpLeaseByTab,
  upsertPersistedCdpLease,
  type PersistedCdpLease,
} from './cdpLeaseDurability';
import {
  invalidContentScriptTargetMessage,
  isContentScriptTargetUrl,
  tabContentTargetUrl,
} from './contentTarget';
import {
  ensureBrowserInstanceId,
  extensionRuntimePingMetadata,
  getCachedBrowserInstanceId,
  resetBrowserInstanceIdCacheForTests,
} from './browserInstanceId';
import { isOwnExtensionPageSender } from './runtimeSender';
import {
  CHALLENGE_SELECTORS,
  canNavigateInPage,
  firstWorkflowStepNeedsInitializedTab,
  navigationReuseDisposition,
  siteChallengeKind,
  type PageFacts,
} from './navigationReuse';
import {
  closeExactWorkflowTab,
  exactTabMissingError,
  isExactTabMissingError,
  liveTabOrDefer,
  nameLostTab,
} from './workflowTabLifecycle';

// CDP Lease Manager - keeps sessions alive briefly to avoid repeated attach/detach
type TabId = number;
const CDP_LEASE_TTL_MS = 1500;
const CDP_LEASE_STORAGE_KEY = 'rzn_cdp_leases';
const CDP_LEASE_SWEEP_ALARM_NAME = 'rzn-cdp-lease-sweep';
const CDP_LEASE_SWEEP_PERIOD_MINUTES = 0.5;
const leaseTimers = new Map<TabId, number>(); // timeout id
const leaseExpirations = new Map<TabId, number>();

async function loadPersistedCdpLeases(): Promise<PersistedCdpLease[]> {
  try {
    const value = await chrome.storage?.session?.get?.(CDP_LEASE_STORAGE_KEY);
    return normalizePersistedCdpLeases(value?.[CDP_LEASE_STORAGE_KEY]);
  } catch (error) {
    console.warn('[CDPLease] Failed to load persisted leases:', error);
    return [];
  }
}

async function savePersistedCdpLeases(leases: PersistedCdpLease[]): Promise<void> {
  try {
    await chrome.storage?.session?.set?.({ [CDP_LEASE_STORAGE_KEY]: leases });
  } catch (error) {
    console.warn('[CDPLease] Failed to persist leases:', error);
  }
}

// All persisted-lease writes go through one queue: load-modify-save from concurrent
// upserts and sweeps would otherwise overwrite each other's changes.
let cdpLeaseStorageMutationQueue: Promise<void> = Promise.resolve();

function mutatePersistedCdpLeases(
  mutate: (leases: PersistedCdpLease[]) => PersistedCdpLease[],
): Promise<void> {
  const run = async (): Promise<void> => {
    const leases = await loadPersistedCdpLeases();
    await savePersistedCdpLeases(mutate(leases));
  };
  cdpLeaseStorageMutationQueue = cdpLeaseStorageMutationQueue.then(run, run);
  return cdpLeaseStorageMutationQueue;
}

async function persistCdpLease(tabId: TabId, expiresAtMs: number, purpose = 'cdp'): Promise<void> {
  await mutatePersistedCdpLeases((leases) =>
    upsertPersistedCdpLease(leases, { tabId, expiresAtMs, purpose }),
  );
}

async function removePersistedCdpLease(tabId: TabId): Promise<void> {
  await mutatePersistedCdpLeases((leases) => removePersistedCdpLeaseByTab(leases, tabId));
}

function ensureCdpLeaseSweepAlarm(): void {
  try {
    if (!chrome.alarms?.create || !chrome.alarms?.get) {
      console.warn('[CDPLease] chrome.alarms unavailable; CDP lease expiry may not survive service worker suspension');
      return;
    }
    void chrome.alarms.get(CDP_LEASE_SWEEP_ALARM_NAME).then((alarm) => {
      if (!alarm) {
        chrome.alarms.create(CDP_LEASE_SWEEP_ALARM_NAME, {
          periodInMinutes: CDP_LEASE_SWEEP_PERIOD_MINUTES,
        });
      }
    });
  } catch (error) {
    console.warn('[CDPLease] Failed to schedule lease sweep alarm:', error);
  }
}

async function sweepPersistedCdpLeases(): Promise<void> {
  const leases = await loadPersistedCdpLeases();
  // Treat storage as a recovery source, not permission to interrupt an
  // in-flight command. Both restored and current leases use the same timer.
  for (const { tabId, expiresAtMs } of leases) {
    const current = leaseExpirations.get(tabId);
    if (current === undefined || expiresAtMs > current) leaseExpirations.set(tabId, expiresAtMs);
    ensureLeaseTimer(tabId);
  }
}

async function reconcilePersistedCdpLeases(): Promise<void> {
  const leases = await loadPersistedCdpLeases();
  const now = Date.now();

  for (const [tabId, expiresAtMs] of activeLeaseExpirationsAfterStartup(leases, now)) {
    leaseExpirations.set(tabId, expiresAtMs);
    ensureLeaseTimer(tabId);
  }

  const targets = await new Promise<any[]>((resolve) => {
    try {
      chrome.debugger?.getTargets?.((items) => {
        if (chrome.runtime.lastError) {
          console.warn('[CDPLease] debugger.getTargets failed:', chrome.runtime.lastError.message);
          resolve([]);
          return;
        }
        resolve(items || []);
      });
    } catch (error) {
      console.warn('[CDPLease] debugger.getTargets threw:', error);
      resolve([]);
    }
  });

  for (const tabId of cdpTargetTabIdsToDetachOnStartup(targets, leases, now)) {
    if (cdpLockQueues.has(tabId)) continue;
    await withCdpLock(tabId, async () => {
      if (leaseExpirations.has(tabId) || frameRouter.isAttachedToTab(tabId) || serverRendering(tabId)) return;
      await chrome.debugger.detach({ tabId }).catch(() => {
        console.warn(`[CDPLease] Failed to detach orphaned CDP target for tab ${tabId}`);
      });
    });
  }

  await sweepPersistedCdpLeases();
}

function initializeCdpLeaseDurability(): void {
  ensureCdpLeaseSweepAlarm();
  void reconcilePersistedCdpLeases();
}

function ensureLeaseTimer(tabId: TabId) {
  if (leaseTimers.has(tabId)) return;
  const intervalId = setInterval(() => {
    void maybeExpireCdpLease(tabId, intervalId);
  }, 300) as unknown as number;
  leaseTimers.set(tabId, intervalId);
}

async function maybeExpireCdpLease(tabId: TabId, intervalId: number): Promise<void> {
  // Keep the timer armed while a command owns the tab. A queued expiry
  // could itself time out before a long Runtime.evaluate finishes.
  if (leaseTimers.get(tabId) !== intervalId || cdpLockQueues.has(tabId)) return;
  const exp = leaseExpirations.get(tabId) ?? 0;
  if (Date.now() <= exp) {
    return;
  }

  clearInterval(intervalId);
  leaseTimers.delete(tabId);

  await withCdpLock(tabId, async () => {
    const currentExp = leaseExpirations.get(tabId) ?? 0;
    if (Date.now() <= currentExp) {
      ensureLeaseTimer(tabId);
      return;
    }

    leaseExpirations.delete(tabId);
    await removePersistedCdpLease(tabId);
    await frameRouter.detachFromTab(tabId).catch(() => {
      console.warn(`Failed to detach CDP from tab ${tabId} after lease expiry`);
    });
  });
}

function setCdpLeaseExpiration(tabId: TabId, expiresAtMs: number) {
  // Never shorten an existing lease (e.g., when a long break-glass lease is active).
  const prev = leaseExpirations.get(tabId) ?? 0;
  const next = Math.max(prev, expiresAtMs);
  leaseExpirations.set(tabId, next);
  void persistCdpLease(tabId, next);
  ensureCdpLeaseSweepAlarm();
  ensureLeaseTimer(tabId);
}

async function getTabHostname(tabId: number): Promise<string | null> {
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = tab.url || tab.pendingUrl || '';
    if (!/^https?:\/\//i.test(url)) return null;
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

async function isCDPEnabledForTab(tabId: number): Promise<boolean> {
  const exp = leaseExpirations.get(tabId) ?? 0;
  if (Date.now() <= exp) return true;
  const host = await getTabHostname(tabId);
  const flags = await getFlags(host || undefined);
  return !!flags.cdpEnable;
}

export async function extendCDPLease(tabId: number) {
  // Get dynamic lease TTL from flags based on current tab's domain
  let leaseMs = CDP_LEASE_TTL_MS;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url) {
      const host = new URL(tab.url).hostname;
      const flags = await getFlags(host);
      leaseMs = Math.max(200, flags.stickyLeaseMs || CDP_LEASE_TTL_MS);
    }
  } catch (error) {
    console.warn('Failed to get dynamic lease TTL, using default:', error);
  }

  setCdpLeaseExpiration(tabId, Date.now() + leaseMs);
}

export async function forceDetachCDP(tabId: number) {
  const timerId = leaseTimers.get(tabId);
  if (timerId) {
    clearInterval(timerId);
    leaseTimers.delete(tabId);
  }
  leaseExpirations.delete(tabId);
  await removePersistedCdpLease(tabId);
  await cdpSessionManager.releaseTab(tabId);
}

async function releaseCdpSessionResources(sessionId: string): Promise<number[]> {
  const detachedTabs = await cdpSessionManager.releaseSession(sessionId);
  for (const tabId of detachedTabs) {
    const timerId = leaseTimers.get(tabId);
    if (timerId) {
      clearInterval(timerId);
      leaseTimers.delete(tabId);
    }
    leaseExpirations.delete(tabId);
    await removePersistedCdpLease(tabId);
  }
  return detachedTabs;
}

async function resetCdpTabResources(tabId: number): Promise<void> {
  const timerId = leaseTimers.get(tabId);
  if (timerId) {
    clearInterval(timerId);
    leaseTimers.delete(tabId);
  }
  leaseExpirations.delete(tabId);
  await removePersistedCdpLease(tabId);
  await cdpSessionManager.releaseTab(tabId);
}

async function buildCapabilities(tabId: number) {
  const host = await getTabHostname(tabId);
  const cdpAttached = frameRouter.isAttachedToTab(tabId);
  const cdpEnabled = await isCDPEnabledForTab(tabId);
  return {
    extension_actor: true,
    cdp_available: typeof chrome.debugger !== 'undefined',
    cdp_enabled: !!cdpEnabled,
    cdp_attached: !!cdpAttached,
    hostname: host || undefined,
  };
}

// Circuit Breaker - per-domain failure tracking and automatic flag adjustments
type HostWindowEntry = { 
  ok: boolean; 
  dur: number; 
  cdpError: boolean; 
  ts: number; 
};

const hostWindows = new Map<string, HostWindowEntry[]>();

/**
 * Record action metrics for circuit breaker analysis
 */
export function recordActionMetric(host: string, ok: boolean, durMs: number, cdpError = false) {
  const key = host.toLowerCase();
  const arr = hostWindows.get(key) || [];
  arr.push({ ok, dur: durMs, cdpError, ts: Date.now() });

  // Keep last 5 minutes or 200 entries max
  const cutoff = Date.now() - (5 * 60 * 1000);
  while (arr.length > 200 || (arr[0] && arr[0].ts < cutoff)) {
    arr.shift();
  }

  hostWindows.set(key, arr);

  console.log(`[CircuitBreaker] Recorded for ${host}: ok=${ok}, dur=${durMs}ms, cdpError=${cdpError}`);
}

/**
 * Analyze recent metrics and update flags for problematic domains
 */
async function recomputeCircuitBreakers() {
  const overrides: Record<string, any> = {};

  for (const [host, arr] of hostWindows) {
    if (!arr.length) continue;

    const total = arr.length;
    const failures = arr.filter(a => !a.ok).length;
    const avg = Math.round(arr.reduce((s, a) => s + a.dur, 0) / total);
    const cdpErrRate = arr.filter(a => a.cdpError).length / total;
    const failureRate = failures / total;

    console.log(`[CircuitBreaker] ${host}: failure=${(failureRate*100).toFixed(1)}%, avg=${avg}ms, cdpErr=${(cdpErrRate*100).toFixed(1)}%`);

    const override: any = {};
    let changed = false;

    // High failure rate or slow responses
    if (failureRate > 0.30 || avg > 3000) {
      override.batchActionsEnabled = false;
      changed = true;
      console.log(`[CircuitBreaker] Disabling batch actions for ${host} (failure=${(failureRate*100).toFixed(1)}%, avg=${avg}ms)`);

      // If CDP errors are high, disable CDP entirely
      if (cdpErrRate > 0.10) {
        override.cdpEnable = false;
        changed = true;
        console.log(`[CircuitBreaker] Disabling CDP for ${host} (cdpErr=${(cdpErrRate*100).toFixed(1)}%)`);
      }

      // Reduce lease time to minimize resource contention
      override.stickyLeaseMs = 800;
      changed = true;
    }

    // Recovery logic - if things improve, gradually re-enable
    if (failureRate < 0.05 && avg < 1000 && cdpErrRate < 0.02) {
      // Domain is performing well, could restore defaults
      const currentFlags = await getFlags(host);
      if (!currentFlags.batchActionsEnabled || !currentFlags.cdpEnable) {
        console.log(`[CircuitBreaker] ${host} recovering, considering flag restoration`);
        // Note: We don't auto-restore here to avoid flip-flopping
        // Manual intervention or longer observation period recommended
      }
    }

    if (changed) {
      overrides[host] = override;
    }
  }

  if (Object.keys(overrides).length) {
    console.log('[CircuitBreaker] Updating flags for domains:', Object.keys(overrides));
    await setFlags(overrides);
  }
}

// Run circuit breaker analysis every minute
setInterval(recomputeCircuitBreakers, 60_000);

// Single canonical native host name (keep in sync with rznapp + setup.sh).
const BROKER_HOST_CANDIDATES = ['com.rzn.browser.broker'] as const;
let brokerHostIndex = 0;
let brokerHostInUse: string | null = null;

// DOM Snapshot Types
interface ElementStub {
  id?: string;
  tag: string;
  text?: string;
  attributes: Record<string, string>;
  selector: string;
  spatial_info?: {
    x: number;
    y: number;
    width: number;
    height: number;
    area: number;
    viewport_percentage: number;
  };
}

interface DOMSnapshot {
  elements: ElementStub[];
  hash: string;
  prompt: string;
  metadata: {
    timestamp: number;
    url: string;
    title: string;
    viewport: { width: number; height: number };
  };
  delta?: {
    added: ElementStub[];
    removed: ElementStub[];
    modified: ElementStub[];
  };
}

// Observe cache: hostname|instrHash|scope|dom_hash -> candidates
type ObserveCacheEntry = { ts: number; dom_hash: string; candidates: any[] };
const observeCache = new Map<string, ObserveCacheEntry>();
const OBSERVE_TTL_MS = 120_000;
const OBSERVE_CACHE_MAX_ENTRIES = 128;

function simpleHash(str: string): string {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h) + str.charCodeAt(i);
    h |= 0;
  }
  return Math.abs(h).toString(16);
}

interface BrokerMessage {
  // Support both formats for compatibility
  cmd?: string;          // Extension format
  action?: string;       // Orchestrator format
  req_id?: string;       // Extension format
  task_id?: string;      // Orchestrator format  
  lease_id?: string;
  plan_id?: string;
  payload?: any;
  task?: any;            // Orchestrator format
  data?: any;            // Orchestrator format
  dom_snapshot?: DOMSnapshot;    // New DOM snapshot format
  dom_hash?: string;     // DOM hash for delta tracking
  success?: boolean;
  error?: string;
  error_msg?: string;
  result?: any;
  tab_id?: number;
  tabId?: number;
  timeout_ms?: number;
  timeoutMs?: number;
  message?: any;
  rzn?: any;
  rzn_bridge?: any;
}

interface ExtensionResponse {
  req_id?: string;       // Extension format
  task_id?: string;      // Orchestrator format
  lease_id?: string;
  action?: string;       // Orchestrator format (for responses)
  success: boolean;
  error_code?: string;
  error_msg?: string;
  error?: string;        // Orchestrator format
  validation_passed?: boolean;
  result?: any;          // For step results
  dom_snapshot?: DOMSnapshot;    // New DOM snapshot format
  dom_hash?: string;     // DOM hash for delta tracking
  current_url?: string;  // Current page URL
  tabId?: number;
  url?: string;
  title?: string;
  text?: string;
  id_url_map?: Record<string, string>;
  count?: number;
}

let nativePort: chrome.runtime.Port | null = null;
let nativePortEpoch = 0;
// The supervisor process, on one native port, that holds the open agent sessions.
let agentOwner = '';
function stopAgentOwner(): void {
  void agentSessions?.stopOwner(agentOwner).catch(() => logWarn('Agent session cleanup failed'));
}
// connectNative() hands back a port even when no helper is installed; the failure arrives later
// as a disconnect. A port counts as a helper only once the host has sent something over it.
let nativeHostConfirmedPort: chrome.runtime.Port | null = null;
// Leases for steps this worker runs itself (fleet jobs, no helper) carry this epoch: they belong
// to no native port, so a helper connecting, failing or flapping can never cancel them.
const IN_WORKER_PORT_EPOCH = -1;
let lastNativePortDisconnectReason: string | null = null;

function nativeHostConfirmed(): boolean {
  return nativePort !== null && nativeHostConfirmedPort === nativePort;
}

function confirmNativeHost(port: chrome.runtime.Port): void {
  if (nativeHostConfirmedPort === port) return;
  nativeHostConfirmedPort = port;
  console.log('Connected to native host');
  logInfo('Connected to native host');
}

/** A lease's native port is gone. In-worker leases never go stale this way. */
function nativePortEpochIsStale(epoch: number): boolean {
  return epoch !== IN_WORKER_PORT_EPOCH && epoch !== nativePortEpoch;
}
const EXTENSION_WORKER_BOOT_ID =
  typeof crypto?.randomUUID === 'function'
    ? `extension-worker-${crypto.randomUUID()}`
    : `extension-worker-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const RZN_BRIDGE_PROTOCOL_LEVEL = 9;
const NATIVE_CONTROL_TIMEOUT_MS = 10_000;
type NativeControlCallback = {
  responseCmd?: string;
  nativePortEpoch: number;
  resolve: (message: BrokerMessage) => void;
  reject: (error: Error) => void;
  timeoutId: number;
};
const nativeControlCallbacks = new Map<string, NativeControlCallback>();
const timedOutNativeControlRequests = new Set<string>();

function initializeBrowserInstanceId(): void {
  void ensureBrowserInstanceId().catch((error: any) => {
    logWarn('Failed to initialize browser instance id', {
      error: error?.message || String(error),
    });
  });
}

function clearNativeControlCallback(reqId: string): void {
  const callback = nativeControlCallbacks.get(reqId);
  if (!callback) return;
  clearTimeout(callback.timeoutId);
  nativeControlCallbacks.delete(reqId);
}

function rejectAllNativeControlCallbacks(reason: string): void {
  for (const [reqId, callback] of nativeControlCallbacks.entries()) {
    clearTimeout(callback.timeoutId);
    callback.reject(new Error(reason));
    nativeControlCallbacks.delete(reqId);
  }
}

function maybeResolveNativeControlCallback(message: BrokerMessage): boolean {
  const reqId = message.req_id || message.task_id;
  if (!reqId) return false;
  const callback = nativeControlCallbacks.get(reqId);
  if (!callback) {
    if (timedOutNativeControlRequests.delete(reqId)) {
      console.warn('[NativeControl] Dropping late response', { req_id: reqId, cmd: message.cmd });
      return true;
    }
    return false;
  }
  if (callback.nativePortEpoch !== nativePortEpoch) {
    clearNativeControlCallback(reqId);
    callback.reject(new Error('native control callback resolved on stale native port epoch'));
    return true;
  }
  if (callback.responseCmd && message.cmd !== callback.responseCmd) {
    return false;
  }
  clearNativeControlCallback(reqId);
  callback.resolve(message);
  return true;
}

async function ensureNativeHostConnected(timeoutMs = 1500): Promise<void> {
  if (RZN_STANDALONE_FIXTURE) throw new Error('Native messaging is disabled in this fixture');
  if (nativePort) return;
  // A live request must not expire while a longer background backoff is pending.
  if (!nativeReconnectSlowMode) {
    clearReconnectTimer();
    connectToNative();
  }
  const deadline = Date.now() + timeoutMs;
  while (!nativePort && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!nativePort) {
    throw new Error('Native host is not connected');
  }
}

async function callNativeHostControl(
  cmd: string,
  payload: any = {},
  options?: { timeoutMs?: number; responseCmd?: string }
): Promise<BrokerMessage> {
  await ensureNativeHostConnected();
  if (!nativePort) {
    throw new Error('Native host is not connected');
  }
  const requestPort = nativePort;
  const requestNativePortEpoch = nativePortEpoch;

  const reqId = `native-control-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const timeoutMs = Math.max(1000, options?.timeoutMs ?? NATIVE_CONTROL_TIMEOUT_MS);
  return await new Promise<BrokerMessage>((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      nativeControlCallbacks.delete(reqId);
      timedOutNativeControlRequests.add(reqId);
      setTimeout(() => timedOutNativeControlRequests.delete(reqId), WATCHDOG_STALE_RESPONSE_TTL_MS);
      reject(new Error(`Native host timeout for ${cmd}; retry or run \`rzn-browser runtime doctor\``));
    }, timeoutMs) as unknown as number;

    nativeControlCallbacks.set(reqId, {
      responseCmd: options?.responseCmd || `${cmd}_response`,
      nativePortEpoch: requestNativePortEpoch,
      resolve,
      reject,
      timeoutId,
    });

    try {
      if (nativePort !== requestPort || nativePortEpoch !== requestNativePortEpoch) {
        throw new Error('native port epoch changed before control request was sent');
      }
      requestPort.postMessage({
        cmd,
        req_id: reqId,
        payload,
      } as BrokerMessage);
    } catch (error: any) {
      clearNativeControlCallback(reqId);
      const reason = error?.message || String(error);
      // A missed disconnect event must not leave a dead port cached as connected.
      // Only tear down the port this request used; a replacement may already exist.
      if (nativePort === requestPort && nativePortEpoch === requestNativePortEpoch) {
        disconnectNativePort(reason);
        scheduleReconnect();
      }
      reject(new Error(reason));
    }
  });
}
// Reconnect/backoff management for native host
let reconnectTimer: number | null = null;
let reconnectAttempts = 0;
let nativeConnectInFlight = false;
let fixturePortHeldOffline = false;
let nativeConnectStartedAtMs = 0;
let nativeReconnectSlowMode = false;
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 15000;
// No host installed: a standalone browser looks again every 5 minutes (BFL-T-0037).
const NATIVE_UNAVAILABLE_RETRY_DELAY_MS = RZN_PAGE_TEST_BRIDGE_ENABLED ? 1000 : BROKER_MISSING_RETRY_MS;
const RECONNECT_ALARM_NAME = 'rzn_native_reconnect';
const NATIVE_KEEPALIVE_ALARM_NAME = 'rzn_native_keepalive';
const NATIVE_KEEPALIVE_PERIOD_MINUTES = 0.5;
const AUTOMATION_BADGE_ALARM_NAME = 'rzn_automation_badge';
const AUTOMATION_BADGE_PERIOD_MINUTES = 0.5;
const CONTENT_KEEPALIVE_PORT_NAME = 'rzn_content_keepalive';
const CONTENT_KEEPALIVE_EXPECTED_INTERVAL_MS = 15_000;
const CONTENT_KEEPALIVE_ACK_MIN_INTERVAL_MS = 10_000;

// Heartbeat management
let heartbeatTimer: number | null = null;
let missedNativeHeartbeats = 0;
let lastNativeRoundtripPingMs: number | null = null;
const suppressedNativeDisconnectPorts = new WeakSet<chrome.runtime.Port>();
const HEARTBEAT_INTERVAL_MS = 10000;
const HEARTBEAT_TIMEOUT_MS = 5000;
const HEARTBEAT_MISSES_BEFORE_RECONNECT = 2;
const BROKER_WATCHDOG_DEFAULT_MS = 30_000;
const BROKER_WATCHDOG_GRACE_MS = 1_000;
const BROKER_WATCHDOG_DISCONNECT_GRACE_MS = 1000;
const NATIVE_HOST_STDOUT_HEARTBEAT_CMD = 'native_host_heartbeat';
// Mirrors STDOUT_HEARTBEAT_INTERVAL_MS in crates/rzn_native_host/src/main.rs.
const STDOUT_HEARTBEAT_INTERVAL_MS = 20_000;
let lastNativeHostStdoutHeartbeatMs: number | null = null;
let lastNativeHostStdoutHeartbeatSeq: number | null = null;
let lastNativeHostBootId: string | null = null;
let lastNativeHostPid: number | null = null;
const WATCHDOG_STALE_RESPONSE_TTL_MS = 120_000;
const brokerWatchdogTimedOutLeaseIds = new Set<string>();
const brokerWatchdogTimedOutRequestIds = new Set<string>();
const CONTROL_PLANE_BROKER_COMMANDS = new Set(['ping', 'RZN_CANCEL_REQUEST']);
type BrokerRequestLease = {
  leaseId: string;
  requestId: string;
  command: string;
  nativePortEpoch: number;
  workflowSessionId: string;
  workflowSessionEpoch: number;
  startedAtMs: number;
  deadlineAtMs: number;
  cancelled: boolean;
  cancelReason?: string;
  lastOperation?: string;
  abortController: AbortController;
  watchdogTimedOut: boolean;
};
const brokerRequestLeases = new Map<string, BrokerRequestLease>();
const brokerRequestLeasesById = new Map<string, BrokerRequestLease>();
const brokerRequestLeaseKeysByRequestId = new Map<string, Set<string>>();
let lastBrokerWatchdogTimeoutMs: number | null = null;
let lastBrokerWatchdogRequestId: string | null = null;
let lastBrokerWatchdogSessionId: string | null = null;
let lastBrokerWatchdogQuarantineMs: number | null = null;
let lastBrokerWatchdogQuarantineSessionId: string | null = null;
let lastBrokerWatchdogQuarantineReason: string | null = null;
let brokerWatchdogQuarantineCount = 0;
let brokerWatchdogBridgeRestartCount = 0;

function clearHeartbeat() {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  missedNativeHeartbeats = 0;
}

async function runNativeHeartbeat(timeoutMs = HEARTBEAT_TIMEOUT_MS): Promise<void> {
  const heartbeatPort = nativePort;
  const heartbeatEpoch = nativePortEpoch;
  if (!heartbeatPort) return;

  try {
    const pong = await callNativeHostControl(
      'ping',
      { source: 'extension_keepalive' },
      { timeoutMs, responseCmd: 'ping_response' }
    );
    // A late response from a replaced connection cannot heal its successor's state.
    if (nativePort !== heartbeatPort || nativePortEpoch !== heartbeatEpoch) return;
    if (pong.result?.bridge_connected === false) {
      throw new Error('supervisor bridge disconnected');
    }
    lastNativeRoundtripPingMs = Date.now();
    missedNativeHeartbeats = 0;
    reconnectAttempts = 0;
    nativeReconnectSlowMode = false;
    void fleet.brokerFound();
    if (savesPages) copySitesFromApp();
  } catch (error) {
    // disconnectNativePort rejects outstanding callbacks. Ignore those stale failures
    // after a replacement port has been installed.
    if (nativePort !== heartbeatPort || nativePortEpoch !== heartbeatEpoch) return;

    const stdoutFresh =
      lastNativeHostStdoutHeartbeatMs !== null &&
      Date.now() - lastNativeHostStdoutHeartbeatMs < 2 * STDOUT_HEARTBEAT_INTERVAL_MS;
    // Stdout proves the process is alive, not that it can answer extension control
    // requests. Count missed round trips even while stdout heartbeats continue.
    missedNativeHeartbeats += 1;
    console.warn(
      `[Heartbeat] native host control ping missed (${missedNativeHeartbeats}/${HEARTBEAT_MISSES_BEFORE_RECONNECT}; stdout fresh: ${stdoutFresh})`,
      error
    );
    if (missedNativeHeartbeats >= HEARTBEAT_MISSES_BEFORE_RECONNECT) {
      disconnectNativePort('heartbeat missed native host echo');
      scheduleReconnect();
    }
  }
}

function startHeartbeat() {
  clearHeartbeat();
  heartbeatTimer = setInterval(() => {
    void runNativeHeartbeat();
  }, HEARTBEAT_INTERVAL_MS) as unknown as number;
}

function clearReconnectTimer() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    if (chrome.alarms?.clear) {
      chrome.alarms.clear(RECONNECT_ALARM_NAME);
    }
  } catch (e) {
    console.warn('[NativeReconnect] Failed to clear alarm:', e);
  }
}

function scheduleReconnectAlarm(delayMs: number) {
  // MV3 service workers can be suspended, and timers are not guaranteed to survive.
  // Use alarms as a best-effort wakeup so reconnect continues even after suspension.
  try {
    if (!chrome.alarms?.create) {
      console.warn('[NativeReconnect] chrome.alarms unavailable; reconnect may not survive service worker suspension');
      return;
    }
    const when = Date.now() + Math.max(1000, delayMs);
    chrome.alarms.create(RECONNECT_ALARM_NAME, { when });
  } catch (e) {
    console.warn('[NativeReconnect] Failed to schedule alarm:', e);
  }
}

function ensureNativeKeepaliveAlarm() {
  if (RZN_STANDALONE_FIXTURE) return;
  // MV3 service workers can be suspended without an explicit native port disconnect callback.
  // A lightweight periodic alarm gives the extension a chance to wake up and reconnect the
  // native host before the next native-run attaches.
  try {
    if (!chrome.alarms?.create || !chrome.alarms?.get) {
      console.warn('[NativeKeepalive] chrome.alarms unavailable; add the alarms permission to enable SW wakeups');
      return;
    }
    void chrome.alarms.get(NATIVE_KEEPALIVE_ALARM_NAME).then((alarm) => {
      if (!alarm) {
        chrome.alarms.create(NATIVE_KEEPALIVE_ALARM_NAME, {
          periodInMinutes: NATIVE_KEEPALIVE_PERIOD_MINUTES,
        });
      }
    });
  } catch (e) {
    console.warn('[NativeKeepalive] Failed to schedule keepalive alarm:', e);
  }
}

function ensureAutomationBadgeAlarm() {
  if (RZN_STANDALONE_FIXTURE) return;
  try {
    chrome.alarms?.create?.(AUTOMATION_BADGE_ALARM_NAME, {
      periodInMinutes: AUTOMATION_BADGE_PERIOD_MINUTES,
    });
  } catch (error) {
    console.warn('[AutomationBadge] Failed to schedule refresh alarm:', error);
  }
}

function scheduleReconnect() {
  if (RZN_STANDALONE_FIXTURE) return;
  // Avoid duplicate timers
  if (reconnectTimer !== null) return;
  // Missing or temporarily forbidden host registration must not strand the
  // extension forever. Keep probing slowly until an administrator repairs it.
  const baseDelay = nativeReconnectSlowMode
    ? NATIVE_UNAVAILABLE_RETRY_DELAY_MS
    : Math.min(
        RECONNECT_MAX_DELAY_MS,
        RECONNECT_BASE_DELAY_MS * Math.pow(2, Math.max(0, reconnectAttempts))
      );
  const delay = nativeReconnectSlowMode
    ? baseDelay
    : Math.round(baseDelay * (0.8 + Math.random() * 0.4));
  console.log(`[NativeReconnect] Scheduling reconnect in ${delay}ms (attempt ${reconnectAttempts + 1})`);
  scheduleReconnectAlarm(delay);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectAttempts++;
    connectToNative();
  }, delay) as unknown as number;
}

function disconnectNativePort(reason: string): void {
  const port = nativePort;
  if (!port) return;

  console.warn('[NativeReconnect] Tearing down native port:', reason);
  const disconnectedEpoch = nativePortEpoch;
  nativePortEpoch += 1;
  lastNativePortDisconnectReason = reason;
  suppressedNativeDisconnectPorts.add(port);
  cancelBrokerLeasesForNativePortEpoch(disconnectedEpoch, reason);
  nativePort = null;
  nativeConnectInFlight = false;
  setNativePort(null);
  clearHeartbeat();
  rejectAllNativeControlCallbacks(reason);

  try {
    port.disconnect();
  } catch (error) {
    console.warn('[NativeReconnect] Native port disconnect failed:', error);
  }
}

function disconnectNativePortAfterResponseFlush(reason: string): void {
  const scheduledEpoch = nativePortEpoch;
  setTimeout(() => {
    if (nativePortEpoch !== scheduledEpoch) return;
    disconnectNativePort(reason);
    scheduleReconnect();
  }, BROKER_WATCHDOG_DISCONNECT_GRACE_MS);
}

function isNativeHostStdoutHeartbeat(message: BrokerMessage): boolean {
  return message?.cmd === NATIVE_HOST_STDOUT_HEARTBEAT_CMD;
}

function handleNativeHostStdoutHeartbeat(message: BrokerMessage): void {
  lastNativeHostStdoutHeartbeatMs = Date.now();
  lastNativeHostStdoutHeartbeatSeq =
    typeof message.payload?.seq === 'number' ? message.payload.seq : lastNativeHostStdoutHeartbeatSeq;
  lastNativeHostBootId =
    typeof message.payload?.native_host_boot_id === 'string'
      ? message.payload.native_host_boot_id
      : lastNativeHostBootId;
  lastNativeHostPid =
    typeof message.payload?.native_host_pid === 'number'
      ? message.payload.native_host_pid
      : lastNativeHostPid;
  console.debug('[NativeKeepalive] Native-host stdout heartbeat', {
    seq: message.payload?.seq,
    interval_ms: message.payload?.interval_ms,
    native_host_pid: message.payload?.native_host_pid,
    native_host_boot_id: message.payload?.native_host_boot_id,
  });
}

function markBrokerRequestTimedOut(requestId: string, lease?: BrokerRequestLease | null): void {
  const staleSet = lease ? brokerWatchdogTimedOutLeaseIds : brokerWatchdogTimedOutRequestIds;
  const key = lease?.leaseId || requestId;
  staleSet.add(key);
  setTimeout(() => {
    staleSet.delete(key);
  }, WATCHDOG_STALE_RESPONSE_TTL_MS);
}

const DEFAULT_WORKFLOW_SESSION_ID = 'default';
const CONTROL_PLANE_WORKFLOW_SESSION_ID = '__control_plane';
const WORKFLOW_SESSION_STORAGE_KEY = 'workflow_sessions';
const fleetWindows = new FleetWindowRegistry();

interface WorkflowSessionState {
  inWorkerOpen?: boolean;
  workflowTabId?: number;
  currentUrl?: string;
  tabLifecycle?: RetainedWorkflowTabState;
  updatedAtMs?: number;
  brokerEpoch: number;
  queue: Promise<void>;
}

interface StoredWorkflowSessionState {
  workflowTabId?: number;
  currentUrl?: string;
  tabLifecycle?: RetainedWorkflowTabState;
  updatedAtMs: number;
  // Per-browser-boot id: tab ids are reused across browser restarts, so a session stored
  // under a previous boot must not re-bind to whatever tab now has that id.
  bootId?: string;
}

const BROWSER_BOOT_ID_STORAGE_KEY = 'rzn_browser_boot_id';
let browserBootIdPromise: Promise<string | null> | null = null;

// chrome.storage.session survives service-worker restarts but not browser restarts, so a
// marker stored there identifies the current browser boot.
function getBrowserBootId(): Promise<string | null> {
  if (!browserBootIdPromise) {
    browserBootIdPromise = (async () => {
      const area = chrome.storage?.session;
      if (!area) return null;
      try {
        const existing = (await area.get(BROWSER_BOOT_ID_STORAGE_KEY))?.[BROWSER_BOOT_ID_STORAGE_KEY];
        if (typeof existing === 'string' && existing) return existing;
        const bootId = createBrokerLeaseId();
        await area.set({ [BROWSER_BOOT_ID_STORAGE_KEY]: bootId });
        return bootId;
      } catch (error) {
        console.warn('[WorkflowSessions] Failed to resolve browser boot id:', error);
        return null;
      }
    })();
  }
  return browserBootIdPromise;
}

const workflowSessions = new Map<string, WorkflowSessionState>();
const cdpLockQueues = new Map<number, Promise<void>>();
let workflowSessionsLoaded = false;
let workflowSessionsLoadPromise: Promise<void> | null = null;
let workflowSessionsPersistChain: Promise<void> = Promise.resolve();

function normalizeSessionId(raw: any): string {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return DEFAULT_WORKFLOW_SESSION_ID;
}

function extractSessionIdCandidate(message?: BrokerMessage): any {
  return (
    (message as any)?.data?.session_id ??
    (message as any)?.payload?.session_id
  );
}

function resolveSessionId(message?: BrokerMessage): string {
  return normalizeSessionId(extractSessionIdCandidate(message));
}

function resolveRequestedTabId(message?: BrokerMessage): number | undefined {
  const candidate =
    (message as any)?.data?.current_tab_id ??
    (message as any)?.payload?.current_tab_id;
  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : undefined;
}

function messageUsesExactTabRef(message?: BrokerMessage): boolean {
  return message?.data?.tab_ref_target === true || message?.payload?.tab_ref_target === true;
}

function isDefaultWorkflowSession(sessionId?: string): boolean {
  return normalizeSessionId(sessionId) === DEFAULT_WORKFLOW_SESSION_ID;
}

function sessionMayUseActiveTab(sessionId: string, preferCurrentTab = false): boolean {
  return preferCurrentTab || isDefaultWorkflowSession(sessionId);
}

function buildMissingWorkflowTabError(sessionId: string, action: string): string {
  return `No dedicated workflow tab available for ${action} (session=${normalizeSessionId(sessionId)}).`;
}

function createMissingWorkflowTabError(sessionId: string, action: string): Error {
  const error = new Error(buildMissingWorkflowTabError(sessionId, action));
  (error as any).code = 'NO_WORKFLOW_TAB';
  return error;
}

function isMissingWorkflowTabError(error: unknown): error is Error & { code: 'NO_WORKFLOW_TAB' } {
  return typeof error === 'object' && error !== null && (error as any).code === 'NO_WORKFLOW_TAB';
}

async function loadWorkflowSessionsFromStorage(): Promise<void> {
  if (workflowSessionsLoaded) {
    return;
  }
  if (!workflowSessionsLoadPromise) {
    workflowSessionsLoadPromise = (async () => {
      try {
        const bootId = await getBrowserBootId();
        const stored = await chrome.storage.local.get(WORKFLOW_SESSION_STORAGE_KEY);
        const raw = stored?.[WORKFLOW_SESSION_STORAGE_KEY];
        let droppedStale = false;
        if (raw && typeof raw === 'object') {
          for (const [sessionId, value] of Object.entries(raw as Record<string, StoredWorkflowSessionState>)) {
            if (!value || typeof value !== 'object') continue;
            if (bootId && value.bootId !== bootId) {
              droppedStale = true;
              continue;
            }
            const normalized = normalizeSessionId(sessionId);
            workflowSessions.set(normalized, {
              workflowTabId:
                typeof value.workflowTabId === 'number' && Number.isFinite(value.workflowTabId)
                  ? value.workflowTabId
                  : undefined,
              currentUrl: typeof value.currentUrl === 'string' ? value.currentUrl : undefined,
              tabLifecycle:
                value.tabLifecycle && typeof value.tabLifecycle === 'object'
                  ? updateRetainedWorkflowTabState(
                      undefined,
                      value.tabLifecycle,
                      Number(value.tabLifecycle.updatedAtMs) || Date.now(),
                    )
                  : undefined,
              updatedAtMs:
                typeof value.updatedAtMs === 'number' && Number.isFinite(value.updatedAtMs)
                  ? value.updatedAtMs
                  : undefined,
              brokerEpoch: 0,
              queue: Promise.resolve(),
            });
          }
        }
        if (droppedStale) {
          scheduleWorkflowSessionsPersist();
        }
      } catch (error) {
        console.warn('[WorkflowSessions] Failed to load from storage:', error);
      } finally {
        workflowSessionsLoaded = true;
      }
    })();
  }
  await workflowSessionsLoadPromise;
}

function snapshotWorkflowSessionsForStorage(): Record<string, StoredWorkflowSessionState> {
  const snapshot: Record<string, StoredWorkflowSessionState> = {};
  for (const [sessionId, state] of workflowSessions.entries()) {
    if (sessionId !== DEFAULT_WORKFLOW_SESSION_ID && state.workflowTabId === undefined && !state.currentUrl) {
      continue;
    }
    snapshot[sessionId] = {
      workflowTabId: state.workflowTabId,
      currentUrl: state.currentUrl,
      tabLifecycle: state.tabLifecycle,
      updatedAtMs: state.updatedAtMs || Date.now(),
    };
  }
  return snapshot;
}

function scheduleWorkflowSessionsPersist(): void {
  const snapshot = snapshotWorkflowSessionsForStorage();
  workflowSessionsPersistChain = workflowSessionsPersistChain
    .catch(() => {})
    .then(async () => {
      try {
        const bootId = await getBrowserBootId();
        if (bootId) {
          for (const entry of Object.values(snapshot)) entry.bootId = bootId;
        }
        await chrome.storage.local.set({
          [WORKFLOW_SESSION_STORAGE_KEY]: snapshot,
        });
      } catch (error) {
        console.warn('[WorkflowSessions] Failed to persist session store:', error);
      }
    });
}

function updateWorkflowSessionMetadata(
  sessionId: string,
  updates: Partial<Pick<WorkflowSessionState, 'workflowTabId' | 'currentUrl' | 'tabLifecycle'>>
): void {
  const state = getWorkflowSessionState(sessionId);
  if (Object.prototype.hasOwnProperty.call(updates, 'workflowTabId')) {
    state.workflowTabId = updates.workflowTabId;
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'currentUrl')) {
    state.currentUrl = updates.currentUrl;
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'tabLifecycle')) {
    state.tabLifecycle = updates.tabLifecycle;
  }
  state.updatedAtMs = Date.now();
  scheduleWorkflowSessionsPersist();
}

function refreshWorkflowSessionUrl(sessionId: string, tabId: number | undefined): void {
  if (tabId === undefined) {
    updateWorkflowSessionMetadata(sessionId, { currentUrl: undefined });
    return;
  }
  const normalized = normalizeSessionId(sessionId);
  const state = getWorkflowSessionState(normalized);
  const stillOwnsTab = () =>
    workflowSessions.get(normalized) === state && state.workflowTabId === tabId;

  void chrome.tabs
    .get(tabId)
    .then((tab) => {
      if (!stillOwnsTab()) return;
      updateWorkflowSessionMetadata(sessionId, {
        currentUrl: tab.url || tab.pendingUrl || undefined,
        tabLifecycle: updateRetainedWorkflowTabState(
          getWorkflowSessionState(sessionId).tabLifecycle,
          { frozen: (tab as any).frozen, discarded: tab.discarded },
        ),
      });
    })
    .catch(() => {
      if (!stillOwnsTab()) return;
      updateWorkflowSessionMetadata(sessionId, { currentUrl: undefined });
    });
}

async function getActiveTabIdOrThrow(action: string): Promise<number> {
  return await getActiveBrowserTabId(action);
}

function rememberFleetSession(message: BrokerMessage, workflowSessionId: string): void {
  fleetWindows.rememberSession({
    sessionId: workflowSessionId,
    origin: message.payload?.origin ?? message.data?.origin,
    runId: message.payload?.run_id ?? message.data?.run_id,
  });
}

async function createWorkflowTab(
  workflowSessionId: string,
  properties: chrome.tabs.CreateProperties,
): Promise<chrome.tabs.Tab> {
  const tab = await fleetWindows.createTab(workflowSessionId, properties);
  if (typeof tab.id === 'number') {
    await retainChatGptWorkflowTab(tab.id, tab.url || tab.pendingUrl || properties.url);
  }
  return tab;
}

function isChatGptUrl(raw: string | undefined): boolean {
  try {
    const host = new URL(raw || '').hostname.toLowerCase();
    return host === 'chatgpt.com' || host.endsWith('.chatgpt.com');
  } catch {
    return false;
  }
}

// Retention is limited to ChatGPT handoff tabs and ends at terminal exact-tab
// cleanup. Generic workflow tabs remain under Chrome's normal memory policy.
async function retainChatGptWorkflowTab(tabId: number, knownUrl?: string): Promise<void> {
  let url = knownUrl;
  if (!isChatGptUrl(url)) {
    try {
      const tab = await chrome.tabs.get(tabId);
      url = tab.url || tab.pendingUrl;
    } catch {
      return;
    }
  }
  if (!isChatGptUrl(url)) return;
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  } catch (error) {
    console.warn('[WorkflowTabs] Failed to retain workflow tab', {
      tab_id: tabId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function getWorkflowSessionState(sessionId: string): WorkflowSessionState {
  const normalized = normalizeSessionId(sessionId);
  let state = workflowSessions.get(normalized);
  if (!state) {
    state = { brokerEpoch: 0, queue: Promise.resolve() };
    workflowSessions.set(normalized, state);
  }
  return state;
}

function getWorkflowTabId(sessionId: string): number | undefined {
  return getWorkflowSessionState(sessionId).workflowTabId;
}

function setWorkflowTabId(sessionId: string, tabId: number | undefined): void {
  const normalized = normalizeSessionId(sessionId);
  updateWorkflowSessionMetadata(normalized, {
    workflowTabId: tabId,
    tabLifecycle: tabId === undefined ? undefined : getWorkflowSessionState(normalized).tabLifecycle,
  });
  if (tabId !== undefined) void retainChatGptWorkflowTab(tabId);
  refreshWorkflowSessionUrl(normalized, tabId);
}

function brokerRequestId(message: BrokerMessage): string | undefined {
  const reqId = message.req_id;
  if (typeof reqId === 'string' && reqId.trim().length > 0) {
    return reqId;
  }
  const taskId = message.task_id;
  if (typeof taskId === 'string' && taskId.trim().length > 0) {
    return taskId;
  }
  return undefined;
}

function brokerCommandName(message: BrokerMessage): string {
  return message.cmd || message.action || 'unknown';
}

function brokerDispatchCommandName(message: BrokerMessage): string {
  return message.cmd || (message.action === 'perform_task' ? 'execute_workflow' : message.action) || 'unknown';
}

// Only the native port calls this guard. The worker's own broker and
// interactive agent actions are not legacy workflow executions.
function legacyWorkflowRefusal(message: BrokerMessage) {
  const command = brokerDispatchCommandName(message);
  const body = message.payload ?? message.data;
  const workflowStep = command === 'execute_step' && (body?.workflow_id != null || body?.workflow_version != null);
  const workflowOpen = command === 'session_open' && body?.run_id && ['cli', 'fleet'].includes(body.origin);
  if (!workflowStep && !workflowOpen && command !== 'execute_workflow' && command !== 'execute_task') return;
  return {
    req_id: message.req_id, task_id: message.task_id, success: false,
    error_code: 'whole_job_required',
    error_msg: 'This extension requires whole workflow jobs. Update rzn-browser and the native host, then retry.',
  };
}

function isBrokerControlPlaneMessage(message: BrokerMessage): boolean {
  return CONTROL_PLANE_BROKER_COMMANDS.has(brokerDispatchCommandName(message));
}

function createBrokerLeaseId(): string {
  if (typeof crypto?.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `lease-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function brokerRequestLeaseKey(requestId: string, leaseId: string): string {
  return `${requestId}:${leaseId}`;
}

function indexBrokerRequestLease(lease: BrokerRequestLease): void {
  const key = brokerRequestLeaseKey(lease.requestId, lease.leaseId);
  brokerRequestLeases.set(key, lease);
  brokerRequestLeasesById.set(lease.leaseId, lease);
  let keys = brokerRequestLeaseKeysByRequestId.get(lease.requestId);
  if (!keys) {
    keys = new Set();
    brokerRequestLeaseKeysByRequestId.set(lease.requestId, keys);
  }
  keys.add(key);
}

function brokerLeaseIsRegistered(lease: BrokerRequestLease): boolean {
  return brokerRequestLeasesById.get(lease.leaseId) === lease;
}

function activeBrokerLeasesForRequestId(requestId: string): BrokerRequestLease[] {
  const keys = brokerRequestLeaseKeysByRequestId.get(requestId);
  if (!keys) {
    return [];
  }
  const leases: BrokerRequestLease[] = [];
  for (const key of Array.from(keys)) {
    const lease = brokerRequestLeases.get(key);
    if (lease) {
      leases.push(lease);
    } else {
      keys.delete(key);
    }
  }
  if (keys.size === 0) {
    brokerRequestLeaseKeysByRequestId.delete(requestId);
  }
  return leases;
}

function resolveBrokerLeaseForResponse(
  correlationId: string | undefined,
  responseLeaseId: string | undefined
): BrokerRequestLease | undefined {
  if (responseLeaseId) {
    const lease = brokerRequestLeasesById.get(responseLeaseId);
    if (lease) {
      return lease;
    }
  }
  if (!correlationId) {
    return undefined;
  }
  const leases = activeBrokerLeasesForRequestId(correlationId);
  if (leases.length === 1) {
    return leases[0];
  }
  if (leases.length > 1) {
    console.warn('[NativeReconnect] Ambiguous response correlation; require lease_id to match active request', {
      req_id: correlationId,
      active_lease_ids: leases.map((lease) => lease.leaseId),
    });
  }
  return undefined;
}

function registerBrokerRequestLease(
  message: BrokerMessage,
  sessionId: string,
  sourceNativePortEpoch: number = nativePortEpoch,
  watchdogMs: number = brokerMessageWatchdogMs(message)
): BrokerRequestLease | null {
  const requestId = brokerRequestId(message);
  if (!requestId) {
    return null;
  }

  const workflowSessionId = normalizeSessionId(sessionId);
  const abortController = new AbortController();
  const leaseId = createBrokerLeaseId();
  const lease: BrokerRequestLease = {
    leaseId,
    requestId,
    command: brokerCommandName(message),
    nativePortEpoch: sourceNativePortEpoch,
    workflowSessionId,
    workflowSessionEpoch: getWorkflowSessionState(workflowSessionId).brokerEpoch,
    startedAtMs: Date.now(),
    deadlineAtMs: Date.now() + watchdogMs,
    cancelled: false,
    abortController,
    watchdogTimedOut: false,
  };
  indexBrokerRequestLease(lease);
  return lease;
}

function clearBrokerRequestLease(lease: BrokerRequestLease | null): void {
  if (!lease) {
    return;
  }
  const key = brokerRequestLeaseKey(lease.requestId, lease.leaseId);
  if (brokerRequestLeases.get(key) === lease) {
    brokerRequestLeases.delete(key);
  }
  const keys = brokerRequestLeaseKeysByRequestId.get(lease.requestId);
  if (keys) {
    keys.delete(key);
    if (keys.size === 0) {
      brokerRequestLeaseKeysByRequestId.delete(lease.requestId);
    }
  }
  if (brokerRequestLeasesById.get(lease.leaseId) === lease) {
    brokerRequestLeasesById.delete(lease.leaseId);
  }
  scheduleWorkflowSessionPrune(lease.workflowSessionId);
}

function scheduleWorkflowSessionPrune(sessionId: string): void {
  const normalized = normalizeSessionId(sessionId);
  if (
    normalized === DEFAULT_WORKFLOW_SESSION_ID ||
    normalized === CONTROL_PLANE_WORKFLOW_SESSION_ID
  ) {
    return;
  }
  const state = workflowSessions.get(normalized);
  if (!state) return;
  const queueTail = state.queue;

  const pruneIfIdle = () => {
    if (workflowSessions.get(normalized) !== state || state.queue !== queueTail) return;
    if (state.inWorkerOpen || state.workflowTabId !== undefined || state.currentUrl || state.tabLifecycle) return;
    for (const lease of brokerRequestLeasesById.values()) {
      if (lease.workflowSessionId === normalized) return;
    }
    workflowSessions.delete(normalized);
  };

  // A close request bypasses this FIFO, so wait until all already-queued work
  // has settled. Identity and queue-tail checks protect a reused session.
  void queueTail.then(pruneIfIdle, pruneIfIdle);
}

function cancelBrokerRequestLease(lease: BrokerRequestLease | null, reason: string): void {
  if (!lease || lease.cancelled) {
    return;
  }
  lease.cancelled = true;
  lease.cancelReason = reason;
  try {
    lease.abortController.abort(reason);
  } catch {
    lease.abortController.abort();
  }
  // An owned work tab is named by the step's guard, not by the session's own tab binding.
  const tabId = managedBrokerTabGuards.get(lease)?.tabId ?? getWorkflowTabId(lease.workflowSessionId);
  if (tabId !== undefined) {
    void chrome.tabs.sendMessage(tabId, {
      cmd: 'RZN_CANCEL_REQUEST',
      req_id: lease.requestId,
      lease_id: lease.leaseId,
      reason,
    }).catch(() => {});
  }
}

function cancelBrokerLeasesForNativePortEpoch(portEpoch: number, reason: string): void {
  for (const lease of Array.from(brokerRequestLeasesById.values())) {
    if (lease.nativePortEpoch === portEpoch) {
      cancelBrokerRequestLease(lease, reason);
      invalidateWorkflowSessionEpoch(lease.workflowSessionId, reason);
    }
  }
}

function brokerLeaseIsCurrent(lease: BrokerRequestLease | null): boolean {
  if (!lease) {
    return true;
  }
  if (lease.cancelled) {
    return false;
  }
  if (nativePortEpochIsStale(lease.nativePortEpoch)) {
    return false;
  }
  return (inWorkerBrokerLifetimes.get(lease)?.current() ?? true)
    && lease.workflowSessionEpoch === getWorkflowSessionState(lease.workflowSessionId).brokerEpoch;
}

const inWorkerBrokerLifetimes = new WeakMap<BrokerRequestLease, BrokerSessionLifetime>();
const managedBrokerTabGuards = new WeakMap<BrokerRequestLease, ManagedTabGuard>();

function assertBrokerLeaseCurrent(lease: BrokerRequestLease | null, where: string): void {
  if (brokerLeaseIsCurrent(lease)) {
    if (lease) managedBrokerTabGuards.get(lease)?.assertCurrent();
    return;
  }
  const reason = lease?.cancelReason || 'broker request lease is stale';
  throw new Error(`${reason} (${where})`);
}

function brokerLeaseAbortError(lease: BrokerRequestLease, where: string): Error {
  const signalReason = (lease.abortController.signal as any)?.reason;
  const reason = lease.cancelReason || (typeof signalReason === 'string' ? signalReason : null) || 'broker request lease aborted';
  const error = new Error(`${reason} (${where})`);
  (error as any).name = 'AbortError';
  return error;
}

function createBrokerLeaseAbortRace<T>(
  lease: BrokerRequestLease | null,
  where: string
): { promise: Promise<T>; cleanup: () => void } | null {
  if (!lease) {
    return null;
  }
  const signal = lease.abortController.signal;
  if (signal.aborted) {
    return {
      promise: Promise.reject(brokerLeaseAbortError(lease, where)),
      cleanup: () => {},
    };
  }

  let listener: (() => void) | null = null;
  const promise = new Promise<T>((_, reject) => {
    listener = () => reject(brokerLeaseAbortError(lease, where));
    signal.addEventListener('abort', listener, { once: true });
  });
  return {
    promise,
    cleanup: () => {
      if (listener) {
        signal.removeEventListener('abort', listener);
      }
    },
  };
}

function cleanupLateBrokerSideEffectResult(
  lease: BrokerRequestLease | null,
  where: string,
  result: unknown
): void {
  if (brokerLeaseIsCurrent(lease)) {
    return;
  }
  const lowerWhere = where.toLowerCase();
  const value = result as any;
  if (lowerWhere.includes('chrome.tabs.create') && typeof value?.id === 'number') {
    void chrome.tabs.remove(value.id).catch((error) => {
      console.debug('[NativeReconnect] Late created tab cleanup failed', {
        where,
        req_id: lease?.requestId,
        lease_id: lease?.leaseId,
        tab_id: value.id,
        error: error?.message || String(error),
      });
    });
  }
  if (lowerWhere.includes('chrome.windows.create') && typeof value?.id === 'number') {
    void chrome.windows.remove(value.id).catch((error) => {
      console.debug('[NativeReconnect] Late created window cleanup failed', {
        where,
        req_id: lease?.requestId,
        lease_id: lease?.leaseId,
        window_id: value.id,
        error: error?.message || String(error),
      });
    });
  }
}

async function guardedBrokerSideEffect<T>(
  lease: BrokerRequestLease | null,
  where: string,
  operation: () => Promise<T>
): Promise<T> {
  assertBrokerLeaseCurrent(lease, `before ${where}`);
  if (lease) lease.lastOperation = where;
  const operationPromise = operation();
  const abortRace = createBrokerLeaseAbortRace<T>(lease, where);
  if (!abortRace) {
    const result = await operationPromise;
    assertBrokerLeaseCurrent(lease, `after ${where}`);
    return result;
  }

  let operationSettled = false;
  const trackedOperation = operationPromise.finally(() => {
    operationSettled = true;
  });
  try {
    const result = await Promise.race([trackedOperation, abortRace.promise]);
    assertBrokerLeaseCurrent(lease, `after ${where}`);
    return result;
  } catch (error) {
    if (!operationSettled) {
      trackedOperation
        .then((lateResult) => {
          cleanupLateBrokerSideEffectResult(lease, where, lateResult);
        })
        .catch((lateError) => {
          console.debug('[NativeReconnect] Ignored late side-effect completion after broker lease abort', {
            where,
            req_id: lease?.requestId,
            lease_id: lease?.leaseId,
            error: lateError?.message || String(lateError),
          });
        });
    }
    throw error;
  } finally {
    abortRace.cleanup();
  }
}

function onBrokerLeaseAbort(
  lease: BrokerRequestLease | null,
  cleanup: () => void | Promise<void>
): () => void {
  if (!lease) {
    return () => {};
  }
  const signal = lease.abortController.signal;
  let armed = true;
  const listener = () => {
    if (!armed) return;
    void Promise.resolve(cleanup()).catch((error) => {
      console.debug('[NativeReconnect] Broker lease abort cleanup failed', {
        req_id: lease.requestId,
        lease_id: lease.leaseId,
        error: error?.message || String(error),
      });
    });
  };
  signal.addEventListener('abort', listener, { once: true });
  if (signal.aborted) {
    listener();
  }
  return () => {
    armed = false;
    signal.removeEventListener('abort', listener);
  };
}

function commitWorkflowTabIdForLease(
  lease: BrokerRequestLease | null,
  setSessionWorkflowTabId: (tabId: number | undefined) => void,
  tabId: number | undefined,
  where: string
): void {
  assertBrokerLeaseCurrent(lease, `before ${where}`);
  setSessionWorkflowTabId(tabId);
  assertBrokerLeaseCurrent(lease, `after ${where}`);
}

function attachBrokerLeaseToMessage<T extends BrokerMessage>(
  message: T,
  lease: BrokerRequestLease | null
): T {
  if (!lease) {
    return message;
  }
  return {
    ...message,
    lease_id: lease.leaseId,
    rzn: {
      ...(message.rzn || {}),
      lease_id: lease.leaseId,
      request_id: lease.requestId,
      native_port_epoch: lease.nativePortEpoch,
      workflow_session_epoch: lease.workflowSessionEpoch,
    },
    payload: {
      ...(message.payload || {}),
      lease_id: message.payload?.lease_id || lease.leaseId,
    },
  };
}

function invalidateWorkflowSessionEpoch(sessionId: string, reason: string): number {
  const normalized = normalizeSessionId(sessionId);
  const state = getWorkflowSessionState(normalized);
  state.brokerEpoch += 1;
  console.warn('[NativeReconnect] Invalidated workflow session broker epoch', {
    session_id: normalized,
    broker_epoch: state.brokerEpoch,
    reason,
  });
  return state.brokerEpoch;
}

function messageEnvelopeUsesCurrentTab(message: BrokerMessage): boolean {
  return (
    message.payload?.use_current_tab === true ||
    message.payload?.use_active_tab === true ||
    message.data?.use_current_tab === true ||
    message.data?.use_active_tab === true
  );
}

function messageStepUsesCurrentTab(message: BrokerMessage): boolean {
  return (
    message.payload?.step?.use_current_tab === true ||
    message.payload?.step?.use_active_tab === true ||
    message.data?.step?.use_current_tab === true ||
    message.data?.step?.use_active_tab === true
  );
}

async function resolveSessionCommandTab(
  workflowSessionId: string,
  workflowTabId: number | undefined,
  setSessionWorkflowTabId: (tabId: number | undefined) => void,
  action: string,
  mayUseCurrentTab: boolean,
  brokerLease: BrokerRequestLease | null = null
): Promise<{ tabId: number; usedCurrentTab: boolean }> {
  assertBrokerLeaseCurrent(brokerLease, `resolve ${action} start`);
  if (workflowTabId !== undefined) {
    try {
      const tab = await guardedBrokerSideEffect(
        brokerLease,
        `chrome.tabs.get ${action}`,
        () => chrome.tabs.get(workflowTabId)
      );
      if (tab) {
        return { tabId: workflowTabId, usedCurrentTab: false };
      }
      commitWorkflowTabIdForLease(
        brokerLease,
        setSessionWorkflowTabId,
        undefined,
        `clear missing workflow tab for ${action}`
      );
    } catch {
      commitWorkflowTabIdForLease(
        brokerLease,
        setSessionWorkflowTabId,
        undefined,
        `clear inaccessible workflow tab for ${action}`
      );
    }
  }

  if (!mayUseCurrentTab) {
    throw createMissingWorkflowTabError(workflowSessionId, action);
  }

  const tabId = await guardedBrokerSideEffect(
    brokerLease,
    `get active tab for ${action}`,
    () => getActiveTabIdOrThrow(action)
  );
  commitWorkflowTabIdForLease(
    brokerLease,
    setSessionWorkflowTabId,
    tabId,
    `bind active workflow tab for ${action}`
  );
  return { tabId, usedCurrentTab: true };
}

async function resolveSessionCommandTabId(
  workflowSessionId: string,
  workflowTabId: number | undefined,
  setSessionWorkflowTabId: (tabId: number | undefined) => void,
  action: string,
  mayUseCurrentTab: boolean,
  brokerLease: BrokerRequestLease | null = null
): Promise<number> {
  const { tabId } = await resolveSessionCommandTab(
    workflowSessionId,
    workflowTabId,
    setSessionWorkflowTabId,
    action,
    mayUseCurrentTab,
    brokerLease
  );
  return tabId;
}

async function getAxTreeForSession(
  message: BrokerMessage,
  workflowSessionId: string,
  workflowTabId: number | undefined,
  setSessionWorkflowTabId: (tabId: number | undefined) => void,
  brokerLease: BrokerRequestLease | null = null
): Promise<{
  success: boolean;
  error?: string;
  error_code?: string;
  text?: string;
  id_url_map?: Record<string, string>;
  count?: number;
}> {
  try {
    const maxNodes = message.payload?.maxNodes ?? 400;
    const includeFrames = !!message.payload?.includeFrames;
    const mayUseCurrentTab =
      sessionMayUseActiveTab(workflowSessionId) || messageEnvelopeUsesCurrentTab(message);
    const tabId = await resolveSessionCommandTabId(
      workflowSessionId,
      workflowTabId,
      setSessionWorkflowTabId,
      'get_ax_tree',
      mayUseCurrentTab,
      brokerLease
    );

    if (!(await guardedBrokerSideEffect(
      brokerLease,
      'isCDPEnabledForTab get_ax_tree',
      () => isCDPEnabledForTab(tabId)
    ))) {
      return {
        success: false,
        error_code: 'CDP_DISABLED',
        error: 'CDP is disabled for this tab/domain',
      };
    }

    const nodesOut = await guardedBrokerSideEffect(brokerLease, 'CDP get_ax_tree', () => withCdpLock(tabId, async () => {
      await frameRouter.attachToTab(tabId);
      await extendCDPLease(tabId);
      const cleanupAbort = onBrokerLeaseAbort(brokerLease, () => forceDetachCDP(tabId));

      try {
        const frames = frameRouter.getFrameSessionsForTab(tabId);
        const collected: Array<{
          id: number;
          role: string;
          name?: string;
          frameId: string;
          actionable: boolean;
          href?: string;
          nodeName?: string;
        }> = [];

        for (const { target, frameId } of frames) {
          try {
            if (!includeFrames && frameId !== frames[0].frameId) continue;
            const { cdpClient } = await import('./cdp/cdpClient');
            await cdpClient.enableDomains(target, ['Accessibility', 'DOM']);
            const axResult = await cdpClient.sendCommand<any>(
              target,
              'Accessibility.getFullAXTree',
              {}
            );
            if (!axResult?.nodes) continue;

            const interestingRoles = new Set([
              'link',
              'heading',
              'button',
              'textbox',
              'combobox',
              'list',
              'listitem',
              'article',
              'cell',
              'row',
              'table',
              'img',
              'paragraph',
            ]);

            for (const node of axResult.nodes) {
              const role = node.role?.value as string | undefined;
              if (!role || !interestingRoles.has(role)) continue;
              const backendNodeId = node.backendDOMNodeId ?? node.backendNodeId;
              if (!backendNodeId) continue;

              let nodeId: number | undefined;
              try {
                const push = await cdpClient.sendCommand<any>(
                  target,
                  'DOM.pushNodesByBackendIdsToFrontend',
                  { backendNodeIds: [backendNodeId] }
                );
                nodeId = push?.nodeIds?.[0];
              } catch {}

              let href: string | undefined;
              let nodeName: string | undefined;
              if (nodeId) {
                try {
                  const desc = await cdpClient.sendCommand<any>(
                    target,
                    'DOM.describeNode',
                    { nodeId }
                  );
                  nodeName = desc?.node?.nodeName;
                } catch {}
                try {
                  const attrs = await cdpClient.sendCommand<any>(
                    target,
                    'DOM.getAttributes',
                    { nodeId }
                  );
                  const arr: string[] = attrs?.attributes || [];
                  for (let i = 0; i + 1 < arr.length; i += 2) {
                    if (arr[i].toLowerCase() === 'href') {
                      href = arr[i + 1];
                      break;
                    }
                  }
                } catch {}
              }

              const actionable = [
                'button',
                'link',
                'textbox',
                'combobox',
                'menuitem',
                'switch',
                'checkbox',
                'radio',
                'tab',
                'option',
              ].includes((role || '').toLowerCase());
              collected.push({
                id: backendNodeId,
                role,
                name: node.name?.value,
                frameId,
                actionable,
                href,
                nodeName,
              });
              if (collected.length >= maxNodes) break;
            }
          } catch (e) {
            console.warn('[AXTree] frame error', e);
          }
          if (collected.length >= maxNodes) break;
        }

        return collected;
      } finally {
        cleanupAbort();
        await forceDetachCDP(tabId).catch(() => {
          console.warn(`Failed to detach CDP from tab ${tabId} after AX tree`);
        });
      }
    }));

    let text = 'AX Document Summary\n';
    const idUrlMap: Record<string, string> = {};
    for (const n of nodesOut) {
      const safeName = (n.name || '').replace(/\s+/g, ' ').trim();
      text += `[${n.id}] role=${n.role}${n.nodeName ? ` node=${n.nodeName}` : ''}${safeName ? ` name="${safeName}"` : ''}${n.actionable ? ' actionable' : ''}\n`;
      if (n.href && /^https?:\/\//i.test(n.href)) {
        idUrlMap[String(n.id)] = n.href;
      }
    }

    return {
      success: true,
      text,
      id_url_map: idUrlMap,
      count: nodesOut.length,
    };
  } catch (error: any) {
    console.error('get_ax_tree failed:', error);
    if (isMissingWorkflowTabError(error)) {
      return {
        success: false,
        error_code: 'NO_WORKFLOW_TAB',
        error: error.message,
      };
    }
    return {
      success: false,
      error_code: 'GET_AX_TREE_ERROR',
      error: error?.message || String(error),
    };
  }
}

async function setFlagsForMessage(message: BrokerMessage): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    const overrides = message.payload?.overrides || {};
    await setFlags(overrides);
    return { success: true };
  } catch (error: any) {
    console.error('Failed to set flags:', error);
    return { success: false, error: error?.message || String(error) };
  }
}

// Close the dedicated tab bound to a session (if any), clear its tab metadata,
// and return whether a tab was actually closed. Used by session_close
// so callers don't accumulate ghost tabs across `rzn-browser run` invocations.
async function disposeWorkflowSession(
  sessionId: string,
  keepFleetWindow = false,
  keepTab = false,
): Promise<{ closed: boolean; retained?: boolean; tabId?: number }> {
  const normalized = normalizeSessionId(sessionId);
  const state = workflowSessions.get(normalized);
  const tabId = state?.workflowTabId;
  const keepWorkerTab = !!state?.inWorkerOpen && keepTab;
  if (state) state.inWorkerOpen = false;

  // Capture ends with the run: detach before the tab is kept, parked or closed.
  await networkCapture.stop(normalized).catch((error) => console.warn('[NetworkCapture] stop failed:', error));

  const fleetCleanup = await fleetWindows.closeSession(
    normalized,
    keepFleetWindow || keepWorkerTab,
  );

  // Preserve the epoch and FIFO: deleting state resets the epoch to zero on
  // the next lease check, invalidating session_close's own cleanup response.
  updateWorkflowSessionMetadata(normalized, {
    workflowTabId: undefined,
    currentUrl: undefined,
    tabLifecycle: undefined,
  });

  if (fleetCleanup.handled) {
    return { closed: fleetCleanup.closed, retained: keepWorkerTab && tabId !== undefined && !fleetCleanup.closed, tabId };
  }

  if (tabId === undefined) {
    return { closed: false };
  }

  if (keepTab) {
    return { closed: false, retained: true, tabId };
  }

  try {
    await chrome.tabs.remove(tabId);
    return { closed: true, tabId };
  } catch (e: any) {
    const msg = e?.message || String(e);
    const alreadyGone =
      msg.includes('No tab with id') ||
      msg.includes('No tab') ||
      msg.includes('The tab was closed');
    if (alreadyGone) {
      return { closed: false, tabId };
    }
    throw e;
  }
}

async function withCdpLock<T>(tabId: number, run: () => Promise<T>, acquireTimeoutMs = 10_000): Promise<T> {
  let release!: () => void;
  const waitForTurn = cdpLockQueues.get(tabId) ?? Promise.resolve();
  const queued = new Promise<void>((resolve) => {
    release = resolve;
  });
  cdpLockQueues.set(tabId, queued);

  try {
    await Promise.race([
      waitForTurn,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`CDP lock timeout for tab ${tabId}`)), acquireTimeoutMs)),
    ]);
  } catch (error) {
    // Free our slot only after the holder ahead of us finishes, or the next waiter would run
    // concurrently with it.
    void waitForTurn.then(() => {
      release();
      if (cdpLockQueues.get(tabId) === queued) cdpLockQueues.delete(tabId);
    });
    throw error;
  }
  try {
    return await run();
  } finally {
    release();
    if (cdpLockQueues.get(tabId) === queued) cdpLockQueues.delete(tabId);
  }
}

// Clear cached tab IDs if a tab is closed by the user.
chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [sessionId, state] of workflowSessions.entries()) {
    if (state.workflowTabId === tabId) {
      state.workflowTabId = undefined;
      state.currentUrl = undefined;
      state.tabLifecycle = undefined;
      state.updatedAtMs = Date.now();
      // Keep map entries lightweight for active/default sessions; otherwise prune.
      if (sessionId !== DEFAULT_WORKFLOW_SESSION_ID) {
        workflowSessions.set(sessionId, state);
      }
      scheduleWorkflowSessionsPersist();
    }
  }
});

// Observe state transitions without polling or opening/focusing the tab. A
// frozen/discarded state tells callers the page observer is unavailable; any
// recovery must stay on this exact tab and direct saved URL.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const lifecycleChanged =
    Object.prototype.hasOwnProperty.call(changeInfo as object, 'frozen') ||
    Object.prototype.hasOwnProperty.call(changeInfo as object, 'discarded');
  if (!lifecycleChanged && !changeInfo.url) return;

  let updated = false;
  for (const [sessionId, state] of workflowSessions.entries()) {
    if (state.workflowTabId !== tabId) continue;
    state.tabLifecycle = updateRetainedWorkflowTabState(state.tabLifecycle, {
      frozen: (changeInfo as any).frozen ?? (tab as any)?.frozen,
      discarded: (changeInfo as any).discarded ?? tab?.discarded,
    });
    if (changeInfo.url) state.currentUrl = changeInfo.url;
    state.updatedAtMs = Date.now();
    workflowSessions.set(sessionId, state);
    updated = true;
  }
  if (updated) scheduleWorkflowSessionsPersist();
  if (changeInfo.url && isChatGptUrl(changeInfo.url)) {
    void retainChatGptWorkflowTab(tabId, changeInfo.url);
  }
});

// Wait for navigation events using webNavigation or tabs APIs
async function waitForNavigation(
  tabId: number,
  wait: any,
  timeoutMs: number
): Promise<void> {
  let waitCondition: 'load' | 'domcontentloaded' | 'networkidle' = 'domcontentloaded';
  let extraDelay = 0;

  if (typeof wait === 'string') {
    if (['load', 'domcontentloaded', 'networkidle'].includes(wait)) {
      waitCondition = wait as any;
    } else if (!isNaN(Number(wait))) {
      extraDelay = Number(wait);
    }
  } else if (typeof wait === 'number') {
    extraDelay = wait;
  }

  let timeoutHandle: number;

  const eventPromise = new Promise<void>((resolve) => {
    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.webNavigation.onDOMContentLoaded.removeListener(onDomContentLoaded);
      chrome.webNavigation.onCompleted.removeListener(onCompleted);
      clearTimeout(timeoutHandle);
    };

    const done = () => {
      cleanup();
      resolve();
    };

    const onUpdated = (id: number, info: chrome.tabs.TabChangeInfo) => {
      if (waitCondition === 'load' && id === tabId && info.status === 'complete') {
        done();
      }
    };

    const onDomContentLoaded = (
      details: chrome.webNavigation.WebNavigationFramedCallbackDetails
    ) => {
      if (waitCondition === 'domcontentloaded' && details.tabId === tabId && details.frameId === 0) {
        done();
      }
    };

    const onCompleted = (details: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
      if (details.tabId === tabId && details.frameId === 0) {
        if (waitCondition === 'load' || waitCondition === 'networkidle') {
          done();
        }
      }
    };

    if (waitCondition === 'domcontentloaded') {
      chrome.webNavigation.onDOMContentLoaded.addListener(onDomContentLoaded);
    } else {
      chrome.webNavigation.onCompleted.addListener(onCompleted);
      if (waitCondition === 'load') {
        chrome.tabs.onUpdated.addListener(onUpdated);
      }
    }

    timeoutHandle = setTimeout(done, timeoutMs);
  });

  await Promise.race([eventPromise]);

  if (waitCondition === 'networkidle') {
    // Approximate network idle with small delay after load
    await new Promise((r) => setTimeout(r, 500));
  }

  if (extraDelay > 0) {
    await new Promise((r) => setTimeout(r, extraDelay));
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function urlMatchesGlobPattern(url: string, pattern: string): boolean {
  const p = String(pattern ?? '').trim();
  if (!p) return true;

  // If no wildcards, treat as substring match (more forgiving).
  if (!p.includes('*')) {
    return url.includes(p);
  }

  try {
    const escaped = escapeRegExp(p)
      .replace(/\\\*\\\*/g, '.*')
      .replace(/\\\*/g, '.*');
    const re = new RegExp(`^${escaped}$`);
    return re.test(url);
  } catch {
    return url.includes(p.replace(/\*/g, ''));
  }
}

async function waitForNavigationOrUrlMatch(
  tabId: number,
  urlPattern: string | undefined,
  timeoutMs: number
): Promise<string> {
  const start = Date.now();
  let timeoutHandle: number;

  return await new Promise((resolve, reject) => {
    const cleanup = () => {
      if (chrome.tabs?.onUpdated?.removeListener) {
        chrome.tabs.onUpdated.removeListener(onUpdated);
      }
      if (chrome.webNavigation?.onCompleted?.removeListener) {
        chrome.webNavigation.onCompleted.removeListener(onCompleted);
      }
      if (chrome.webNavigation?.onCommitted?.removeListener) {
        chrome.webNavigation.onCommitted.removeListener(onCommitted);
      }
      if (chrome.webNavigation?.onHistoryStateUpdated?.removeListener) {
        chrome.webNavigation.onHistoryStateUpdated.removeListener(onHistory);
      }
      clearTimeout(timeoutHandle);
    };

    const done = (url: string) => {
      cleanup();
      resolve(url);
    };

    const fail = (err: any) => {
      cleanup();
      reject(err);
    };

    const checkTab = async (urlHint?: string) => {
      try {
        const tab = await chrome.tabs.get(tabId);
        const url = urlHint || tab.url || tab.pendingUrl || '';

        if (urlPattern) {
          if (url && urlMatchesGlobPattern(url, urlPattern)) {
            // If it's still loading, give it a short bounded chance to settle.
            if (tab.status !== 'complete') {
              const remaining = Math.max(0, timeoutMs - (Date.now() - start));
              await waitForTabComplete(tabId, Math.min(remaining, 15000)).catch(() => {});
            }
            done(url);
          }
          return;
        }

        // No pattern: wait until tab completes.
        if (tab.status === 'complete') {
          done(url);
        }
      } catch {
        // Ignore transient tab lookup errors.
      }
    };

    const onUpdated = (id: number, info: chrome.tabs.TabChangeInfo, tab?: chrome.tabs.Tab) => {
      if (id !== tabId) return;
      if (info.url) {
        void checkTab(info.url);
        return;
      }
      if (info.status === 'complete') {
        void checkTab(tab?.url);
      }
    };

    const onCommitted = (details: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
      if (details.tabId !== tabId || details.frameId !== 0) return;
      void checkTab(details.url);
    };

    const onHistory = (details: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
      if (details.tabId !== tabId || details.frameId !== 0) return;
      void checkTab(details.url);
    };

    const onCompleted = (details: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
      if (details.tabId !== tabId || details.frameId !== 0) return;
      void checkTab(details.url);
    };

    if (guardListener(chrome.tabs?.onUpdated, 'chrome.tabs.onUpdated')) {
      chrome.tabs.onUpdated.addListener(onUpdated);
    }
    if (guardListener(chrome.webNavigation?.onCommitted, 'chrome.webNavigation.onCommitted')) {
      chrome.webNavigation.onCommitted.addListener(onCommitted);
    }
    if (
      guardListener(
        chrome.webNavigation?.onHistoryStateUpdated,
        'chrome.webNavigation.onHistoryStateUpdated'
      )
    ) {
      chrome.webNavigation.onHistoryStateUpdated.addListener(onHistory);
    }
    if (guardListener(chrome.webNavigation?.onCompleted, 'chrome.webNavigation.onCompleted')) {
      chrome.webNavigation.onCompleted.addListener(onCompleted);
    }

    timeoutHandle = setTimeout(() => {
      const msg = urlPattern
        ? `wait_for_navigation timeout waiting for url_pattern=${urlPattern}`
        : 'wait_for_navigation timeout waiting for tab to complete';
      fail(new Error(msg));
    }, timeoutMs);

    // Immediate check (handles the "already satisfied" case).
    void checkTab();
  });
}

// Browse like one person: when the tab already shows the same site, navigate
// inside the page after a short pause instead of a cold address-bar jump.
// Returns false when the caller must navigate the tab itself.
async function navigateInPage(tabId: number, url: string, wait: any, timeoutMs: number): Promise<boolean> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab || tab.discarded || !canNavigateInPage(tab.url || '', url, tab.status)) return false;
  await sleepMs(400 + Math.floor(Math.random() * 800));
  // Listen before navigating so a fast load cannot slip past.
  const loaded = waitForNavigation(tabId, wait, timeoutMs);
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (target: string) => {
        setTimeout(() => location.assign(target), 0);
      },
      args: [url],
    });
  } catch {
    return false;
  }
  await loaded;
  return true;
}

function readPageFacts(selectors: string[]): PageFacts {
  const text = document.body ? document.body.innerText || '' : '';
  return {
    url: location.href,
    title: document.title || '',
    selectorHits: selectors.filter((selector) => {
      try {
        return document.querySelector(selector) !== null;
      } catch {
        return false;
      }
    }),
    bodyText: text.slice(0, 4000),
    bodyLength: text.length,
  };
}

// Bot check the tab shows after a navigation, or null. Cloudflare's automatic
// check clears itself within seconds, so only a wall that stays counts.
async function detectSiteChallenge(tabId: number): Promise<{ kind: string; url: string } | null> {
  const deadline = Date.now() + 8000;
  let seen: { kind: string; url: string } | null = null;
  for (;;) {
    try {
      const [probe] = await chrome.scripting.executeScript({
        target: { tabId },
        func: readPageFacts,
        args: [Object.keys(CHALLENGE_SELECTORS)],
      });
      const facts = probe?.result as PageFacts | undefined;
      const kind = facts ? siteChallengeKind(facts) : null;
      if (!kind) return null;
      seen = { kind, url: facts!.url };
    } catch {
      // Not scriptable (chrome://, PDF): nothing to check. After a challenge
      // was seen, a failed probe means the page is moving on; look again.
      if (!seen) return null;
    }
    if (Date.now() >= deadline) return seen;
    await sleepMs(1000);
  }
}

// The CLI pauses the site for a while when an error carries `site_challenge`.
async function assertNoSiteChallenge(tabId: number): Promise<void> {
  const challenge = await detectSiteChallenge(tabId);
  if (challenge) {
    throw new Error(
      `site_challenge: ${challenge.url} shows a ${challenge.kind} bot check; solve it by hand in this tab`,
    );
  }
}

function isSiteChallengeError(error: any): boolean {
  return String(error?.message || error).includes('site_challenge');
}

// Guard function to safely add listeners
function guardListener(obj: any, name: string): boolean {
  if (!obj) {
    console.error(`[RZN] ${name} is undefined (permission or context issue)`);
    logError(`${name} is undefined`, { context: 'listener_guard' });
    return false;
  }
  if (!obj.addListener) {
    console.error(`[RZN] ${name}.addListener is undefined (wrong API or context)`);
    logError(`${name}.addListener is undefined`, { context: 'listener_guard' });
    return false;
  }
  return true;
}

// Wait for tab to be complete with timeout
async function waitForTabComplete(tabId: number, timeoutMs = 10000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo, tab?: chrome.tabs.Tab) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    };
    if (guardListener(chrome.tabs?.onUpdated, 'chrome.tabs.onUpdated')) {
      chrome.tabs.onUpdated.addListener(onUpdated);
    }
    const t = setInterval(async () => {
      if (Date.now() - start > timeoutMs) {
        if (chrome.tabs?.onUpdated?.removeListener) {
          chrome.tabs.onUpdated.removeListener(onUpdated);
        }
        clearInterval(t);
        reject(new Error('waitForTabComplete timeout'));
      } else {
        try {
          const tab = await chrome.tabs.get(tabId);
          if (tab.status === 'complete') {
            if (chrome.tabs?.onUpdated?.removeListener) {
              chrome.tabs.onUpdated.removeListener(onUpdated);
            }
            clearInterval(t);
            resolve();
          }
        } catch {}
      }
    }, 200);
  });
}

function getTabNavigationUrl(tab?: chrome.tabs.Tab | null): string {
  return (tab?.url || tab?.pendingUrl || '').trim();
}

function isHttpNavigableUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

async function waitForTabUrl(
  tabId: number,
  predicate: (url: string) => boolean,
  timeoutMs = 10000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    let settled = false;
    let t: ReturnType<typeof setInterval>;

    const cleanup = () => {
      if (chrome.tabs?.onUpdated?.removeListener) {
        chrome.tabs.onUpdated.removeListener(onUpdated);
      }
      clearInterval(t);
    };

    const maybeResolve = async (candidateTab?: chrome.tabs.Tab) => {
      if (settled) return;

      try {
        const tab = candidateTab ?? await chrome.tabs.get(tabId);
        const url = getTabNavigationUrl(tab);
        if (url && predicate(url)) {
          settled = true;
          cleanup();
          resolve(url);
          return;
        }
      } catch {}

      if (Date.now() - start > timeoutMs) {
        settled = true;
        cleanup();
        reject(new Error('waitForTabUrl timeout'));
      }
    };

    const onUpdated = (
      updatedTabId: number,
      changeInfo: chrome.tabs.TabChangeInfo,
      tab?: chrome.tabs.Tab,
    ) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo.url || changeInfo.status || getTabNavigationUrl(tab)) {
        void maybeResolve(tab);
      }
    };

    if (guardListener(chrome.tabs?.onUpdated, 'chrome.tabs.onUpdated')) {
      chrome.tabs.onUpdated.addListener(onUpdated);
    }

    t = setInterval(() => {
      void maybeResolve();
    }, 200);

    void maybeResolve();
  });
}

const CONTENT_SCRIPT_PROTOCOL_VERSION = 'rzn-cs-2026-03-17-3';
const CONTENT_SCRIPT_HANDSHAKE_CMD = 'rzn_handshake';
const CONTENT_SCRIPT_EXECUTE_STEP_CMD = 'rzn_execute_step';
const CONTENT_SCRIPT_DOM_SNAPSHOT_CMD = 'rzn_get_dom_snapshot';
const RZN_NOTIFICATION_ICON_DATA_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
    <rect width="128" height="128" rx="24" fill="#111827"/>
    <rect x="18" y="18" width="92" height="92" rx="18" fill="#f97316"/>
    <path d="M39 92V36h19.8c12.5 0 20.2 6.8 20.2 17.8 0 7.6-4.2 13.1-11.5 15.7L90 92H71.7L52.8 71.6H55V92H39zm16-31.5h3.3c6.1 0 9.7-2.4 9.7-6.9 0-4.4-3.3-6.8-9.5-6.8H55v13.7z" fill="#fff"/>
  </svg>`
)}`;

function withContentScriptCommand(message: any): any {
  if (!message || typeof message !== 'object') {
    return message;
  }

  if (message.cmd === 'execute_step') {
    return { ...message, cmd: CONTENT_SCRIPT_EXECUTE_STEP_CMD };
  }

  if (message.cmd === 'get_dom_snapshot') {
    return { ...message, cmd: CONTENT_SCRIPT_DOM_SNAPSHOT_CMD };
  }

  return message;
}

// Ensure content script is ready with handshake
async function ensureContentReady(tabId: number, injectPath = 'contentScript.js', timeoutMs = 5000): Promise<void> {
  if (__RZN_DOCUMENT_CAPTURE__) throw new Error('The isolated document experiment does not install a content bridge.');
  // 1) Ensure URL is http(s)
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || tab.pendingUrl || '';
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`Cannot inject on non-http(s) URL: ${url}`);
  }
  const host = new URL(url).hostname;

  // 2) Require a versioned handshake so stale content scripts from a previous
  // extension reload do not count as "ready".
  try {
    const resp = await chrome.tabs.sendMessage(tabId, { cmd: CONTENT_SCRIPT_HANDSHAKE_CMD });
    if (resp?.success && resp?.protocol_version === CONTENT_SCRIPT_PROTOCOL_VERSION) return;
  } catch {}

  // 3) Fallback: inject content script
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: [assetPath(injectPath)] });
    const [bridge] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => (window as any).__rznPageBridgeInstalled === true,
    });
    if (bridge?.result !== true) {
      await chrome.scripting.executeScript({ target: { tabId }, files: [assetPath('pageBridge.js')], world: 'MAIN' });
    }
  } catch (e) {
    console.warn('[ensureContentReady] executeScript returned:', e);
  }

  // 4) Ping loop
  const start = Date.now();
  while (true) {
    try {
      const resp = await chrome.tabs.sendMessage(tabId, { cmd: CONTENT_SCRIPT_HANDSHAKE_CMD });
      if (resp?.success && resp?.protocol_version === CONTENT_SCRIPT_PROTOCOL_VERSION) {
        try {
          const leaseActive = (leaseExpirations.get(tabId) ?? 0) > Date.now();
          await withCdpLock(tabId, async () => {
            if (leaseActive) {
              if (!frameRouter.isAttachedToTab(tabId)) {
                await frameRouter.attachToTab(tabId);
              }
              await extendCDPLease(tabId);
            } else if (frameRouter.isAttachedToTab(tabId)) {
              // Ensure we don't leave the "Chrome is being controlled" banner around
              // after a previous CDP operation has finished.
              await frameRouter.detachFromTab(tabId);
            }
          });
        } catch (err) {
          console.warn('[ensureContentReady] Failed to reconcile CDP state after ping:', err);
        }
        return;
      }
    } catch (e) {
      // ignore and retry
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error('Content script did not respond to ping');
    }
    await new Promise(r => setTimeout(r, 150));
  }
}

async function wakeDiscardedWorkflowTab(
  tabId: number,
  brokerLease: BrokerRequestLease | null,
  action: string,
  exactTabTarget: boolean,
): Promise<void> {
  // `chrome.tabs.get` has already identified this exact tab. Reload by its ID;
  // never substitute the active tab if Chrome discarded it under Memory Saver.
  try {
    await guardedBrokerSideEffect(
      brokerLease,
      `chrome.tabs.reload ${action}`,
      () => chrome.tabs.reload(tabId),
    );
    await guardedBrokerSideEffect(
      brokerLease,
      `waitForTabComplete ${action}`,
      () => waitForTabComplete(tabId, 15_000),
    );
    await guardedBrokerSideEffect(
      brokerLease,
      `ensureContentReady ${action}`,
      () => ensureContentReady(tabId, 'contentScript.js', 8_000),
    );
  } catch (error) {
    throw exactTabTarget ? exactTabMissingError(tabId, error) : error;
  }
}

// Send a message specifically to the top-level frame of a tab.
// Falls back to enumerating frames via webNavigation and finally to default routing.
async function sendMessageTopFrame<T = any>(tabId: number, message: any): Promise<T> {
  const normalizedMessage = withContentScriptCommand(message);
  try {
    // Preferred: explicitly target top frame (frameId 0)
    return await chrome.tabs.sendMessage(tabId, normalizedMessage, { frameId: 0 as number } as any) as T;
  } catch (primaryErr: any) {
    const messageText = primaryErr?.message || String(primaryErr);
    // Chrome: "...the message channel closed before a response was received" or
    // "The message port closed before a response was received."
    if (/message (channel|port) (?:is )?closed|back\/forward cache/i.test(messageText)) {
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      throw new Error(`NAVIGATED_DURING_STEP: message channel closed at ${tab?.url || tab?.pendingUrl || 'unknown URL'}`);
    }
    if (!messageText.includes('Receiving end does not exist') && !messageText.includes('Could not establish connection')) {
      throw primaryErr;
    }
    try {
      // Robust fallback: find the top-level frame using webNavigation
      const frames = await chrome.webNavigation.getAllFrames({ tabId });
      const top = frames.find(f => (f as any).parentFrameId === -1) || frames.find(f => f.frameId === 0);
      if (top) {
        return await chrome.tabs.sendMessage(tabId, normalizedMessage, { frameId: top.frameId } as any) as T;
      }
    } catch (enumErr) {
      // Swallow and fallback to default routing below
      console.warn('[sendMessageTopFrame] getAllFrames failed; falling back to default routing', enumErr);
    }
    throw primaryErr;
  }
}

async function withMessageTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timeoutId: number | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs) as unknown as number;
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

async function createSystemNotification(title: string, message: string): Promise<string> {
  if (!chrome.notifications?.create) {
    throw new Error('chrome.notifications is unavailable');
  }

  return await new Promise((resolve, reject) => {
    chrome.notifications.create(
      {
        type: 'basic',
        iconUrl: RZN_NOTIFICATION_ICON_DATA_URL,
        title,
        message,
        priority: 2,
      },
      (notificationId) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }

        if (notificationId) {
          setTimeout(() => {
            try {
              chrome.notifications.clear(notificationId, () => void chrome.runtime.lastError);
            } catch {}
          }, 30000);
        }

        resolve(notificationId || '');
      }
    );
  });
}

async function sendMessageTopFrameWithRetry<T = any>(
  tabId: number,
  message: any,
  opts?: { injectPath?: string; attempts?: number; timeoutMs?: number; signal?: AbortSignal }
): Promise<T> {
  const attempts = Math.max(1, opts?.attempts ?? 3);
  const injectPath = opts?.injectPath ?? 'contentScript.js';
  const timeoutMs = opts?.timeoutMs ?? 8000;

  let lastErr: any;
  for (let i = 0; i < attempts; i++) {
    opts?.signal?.throwIfAborted();
    try {
      return await withMessageTimeout(
        sendMessageTopFrame<T>(tabId, message),
        timeoutMs,
        `content script message ${message?.cmd || 'unknown'}`
      );
    } catch (e: any) {
      lastErr = e;
      const msg = (e && (e.message || e.toString?.())) ? (e.message || e.toString()) : String(e);
      const retriable =
        msg.includes('Receiving end does not exist') ||
        msg.includes('Could not establish connection') ||
        msg.includes('No tab with id') ||
        msg.includes('The tab was closed');
      if (!retriable || i === attempts - 1) throw e;

      console.debug(
        `[sendMessageTopFrameWithRetry] Retrying after transient error (attempt ${i + 1}/${attempts}): ${msg}`
      );
      await new Promise(r => setTimeout(r, 200));
      opts?.signal?.throwIfAborted();
      await ensureContentReady(tabId, injectPath, timeoutMs).catch(() => {});
    }
  }
  throw lastErr;
}

// Steps like wait_for_element poll up to step.timeout_ms in the content script.
// The message-passing layer must outlive that, otherwise we kill the call before
// the content script can answer. Floor at 8s for cheap steps with no declared
// timeout; for declared timeouts, add a small grace window for the round-trip.
const STEP_MESSAGE_TIMEOUT_FLOOR_MS = 8000;
const STEP_MESSAGE_TIMEOUT_GRACE_MS = 5000;
function messageTimeoutForStep(step: any): number {
  const declared = Number(step?.timeout_ms ?? step?.timeoutMs);
  if (!Number.isFinite(declared) || declared <= 0) {
    return STEP_MESSAGE_TIMEOUT_FLOOR_MS;
  }
  return Math.max(STEP_MESSAGE_TIMEOUT_FLOOR_MS, Math.floor(declared) + STEP_MESSAGE_TIMEOUT_GRACE_MS);
}

async function ensureEvalBridgeReady(tabId: number, timeoutMs = 8000): Promise<void> {
  if (__RZN_DOCUMENT_CAPTURE__) throw new Error('The isolated document experiment does not install an eval bridge.');
  let url = '';
  try {
    const tab = await chrome.tabs.get(tabId);
    url = tab.url || tab.pendingUrl || '';
  } catch {
    return;
  }

  if (!/^https?:\/\//i.test(url)) {
    return;
  }

  await ensureContentReady(tabId, 'contentScript.js', timeoutMs).catch((error) => {
    console.warn('[ensureEvalBridgeReady] content script ensure failed:', error);
  });

  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => (window as any).__rznPageBridgeInstalled === true,
    });
    if (result?.result === true) {
      return;
    }
  } catch (error) {
    console.warn('[ensureEvalBridgeReady] bridge probe failed:', error);
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [assetPath('pageBridge.js')],
      world: 'MAIN',
    });
  } catch (error) {
    console.warn('[ensureEvalBridgeReady] pageBridge inject failed:', error);
  }
}

async function focusTypeTextTarget(tabId: number, selector?: string): Promise<void> {
  const trimmedSelector = typeof selector === 'string' ? selector.trim() : '';
  if (!trimmedSelector) {
    return;
  }

  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (sel: string) => {
      const isVisible = (node: Element): boolean => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          return false;
        }
        if (node.getAttribute('aria-hidden') === 'true') {
          return false;
        }
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const matches = Array.from(document.querySelectorAll(sel));
      const activeElement = document.activeElement;
      const target =
        matches.find((node) => node === activeElement || (!!activeElement && node.contains(activeElement))) ||
        matches.find(isVisible) ||
        matches[0] ||
        null;
      if (!target) {
        return { ok: false, error: `TYPE_TEXT_TARGET_NOT_FOUND: ${sel}` };
      }

      if (target instanceof HTMLElement) {
        try {
          target.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        } catch {
          target.scrollIntoView();
        }
        target.focus?.();
      }

      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        try {
          const end = target.value.length;
          target.setSelectionRange(end, end);
        } catch {}
      }

      return {
        ok: document.activeElement === target || (!!document.activeElement && target.contains(document.activeElement)),
        tag: target.tagName,
        matchCount: matches.length,
      };
    },
    args: [trimmedSelector],
  });

  const focusResult = result?.result as { ok?: boolean; error?: string } | undefined;
  if (focusResult?.ok !== true) {
    throw new Error(focusResult?.error || 'Failed to focus type_text target');
  }
}

async function executeDirectTypeTextStep(tabId: number, step: any, brokerLease: BrokerRequestLease | null = null): Promise<any> {
  const text = String(step?.text ?? step?.value ?? '');
  if (!text) {
    return actionSuccess({
      action: 'type_text',
      result: {
        inserted: false,
        textLength: 0,
        reason: 'empty_text',
        tabId,
      },
      tabId,
    });
  }

  assertBrokerLeaseCurrent(brokerLease, 'before direct type_text focus');
  await focusTypeTextTarget(tabId, step?.selector);
  assertBrokerLeaseCurrent(brokerLease, 'after direct type_text focus');
  const { handleTypeText } = await import('./actions/type_text');
  return await runWithAttachedCdpTab(tabId, async () =>
    handleTypeText({
      text,
      tabId,
      manageDebuggerLifecycle: false,
      assertActive: () => assertBrokerLeaseCurrent(brokerLease, 'direct type_text CDP input'),
    })
  );
}

async function resolveMessageTargetTab(
  sender: chrome.runtime.MessageSender,
  sessionId = DEFAULT_WORKFLOW_SESSION_ID
): Promise<number> {
  const senderTabId = sender?.tab?.id;
  if (senderTabId !== undefined) {
    return senderTabId;
  }

  const workflowTabId = getWorkflowTabId(sessionId);
  if (workflowTabId !== undefined) {
    return workflowTabId;
  }

  return await getActiveBrowserTabId('message target');
}

async function ensureAttachedCdpTab(tabId: number): Promise<void> {
  await frameRouter.attachToTab(tabId);
  await extendCDPLease(tabId);
}

async function runWithAttachedCdpTab<T>(tabId: number, run: () => Promise<T>): Promise<T> {
  return await withCdpLock(tabId, async () => {
    await ensureAttachedCdpTab(tabId);
    try {
      return await run();
    } finally {
      await forceDetachCDP(tabId).catch(() => {
        console.warn(`Failed to detach CDP from tab ${tabId} after one-shot action`);
      });
    }
  });
}

function isContentScriptDisconnectError(error: unknown): boolean {
  const msg =
    typeof error === 'string'
      ? error
      : (error as any)?.message || (error as any)?.toString?.() || String(error);
  return (
    msg.includes('NAVIGATED_DURING_STEP:') ||
    /back\/forward cache/i.test(msg) ||
    msg.includes('Receiving end does not exist') ||
    msg.includes('Could not establish connection') ||
    msg.includes('No tab with id') ||
    msg.includes('The tab was closed') ||
    msg.includes('Content script did not respond to ping') ||
    msg.includes('Cannot inject on non-http(s) URL') ||
    msg.includes('Cannot access contents of url') ||
    msg.includes('Cannot access a chrome:// URL') ||
    msg.includes('The extensions gallery cannot be scripted')
  );
}

function isExecutionContextDestroyedError(error: unknown): boolean {
  return isExecutionContextDestroyedCdpError(error);
}

function executionContextDestroyedError(error: unknown): Error {
  const original = cdpErrorText(error);
  const suggestion =
    'The page likely navigated, re-rendered, or detached the debugger target while the script was awaiting. Keep ordinary scripts JS-first; for trusted actions, split state-changing clicks into short CDP evals with a wait_for_timeout after them, or use direct download actions instead of UI save clicks.';
  const wrapped = new Error(
    `EXEC_CONTEXT_DESTROYED: page execution context died during Runtime.evaluate. ${suggestion} Original CDP error: ${original}`
  );
  (wrapped as any).code = 'EXEC_CONTEXT_DESTROYED';
  (wrapped as any).suggestion = suggestion;
  (wrapped as any).original_error = original;
  return wrapped;
}

function isTruthyWorkflowValue(value: unknown): boolean {
  const text = String(value ?? '').trim().toLowerCase();
  return text === 'true' || text === '1' || text === 'yes' || text === 'y' || text === 'on';
}

function shouldUseCdpEvalForStep(step: any): boolean {
  if (
    step?.use_cdp === true ||
    step?.use_cdp_eval === true ||
    step?.execution_backend === 'cdp' ||
    step?.backend === 'cdp'
  ) {
    return true;
  }

  const conditionalIndex = step?.use_cdp_eval_when_arg_truthy ?? step?.use_cdp_when_arg_truthy;
  if (conditionalIndex === undefined || conditionalIndex === null || conditionalIndex === '') {
    return false;
  }
  const index = Number(conditionalIndex);
  if (!Number.isInteger(index) || index < 0 || !Array.isArray(step?.args)) {
    return false;
  }
  return isTruthyWorkflowValue(step.args[index]);
}

const DEFAULT_SCRIPT_EVAL_TIMEOUT_MS = 8_000;
const SCRIPT_EVAL_POLL_MS = 250;

type ScriptEvalSettled =
  | { status: 'fulfilled'; value: chrome.scripting.InjectionResult<any>[] }
  | { status: 'rejected'; reason: any };

function normalizeScriptEvalTimeoutMs(value: any): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_SCRIPT_EVAL_TIMEOUT_MS;
  }
  return Math.min(120_000, Math.max(1_000, Math.round(parsed)));
}

async function readTabNavigationState(tabId: number): Promise<TabNavigationState> {
  try {
    const tab = await chrome.tabs.get(tabId);
    return {
      url: tab.url || '',
      pendingUrl: tab.pendingUrl || '',
      status: tab.status || '',
    };
  } catch {
    return { url: '', pendingUrl: '', status: '' };
  }
}

function sleepMs(ms: number): Promise<null> {
  return new Promise(resolve => setTimeout(() => resolve(null), ms));
}

function navigationObservedEvalResult(
  requestedWorld: string,
  wantsReturn: boolean,
  tabId: number,
  before: TabNavigationState,
  after: TabNavigationState,
  elapsedMs: number,
): {
  success: true;
  execution_backend: string;
  requested_world: string;
  result: any;
  tabId: number;
} {
  return {
    success: true,
    execution_backend: 'chrome_scripting_main_world_navigation_observed',
    requested_world: requestedWorld,
    result: wantsReturn
      ? {
          navigation_observed: true,
          before_url: before.url || before.pendingUrl || '',
          current_url: after.url || '',
          pending_url: after.pendingUrl || '',
          tab_status: after.status || '',
          elapsed_ms: elapsedMs,
        }
      : null,
    tabId,
  };
}

async function injectedRznScriptingEval(
  script: string,
  args: any[],
  params: Record<string, any>,
  returnValue: boolean,
  evalErrorKey: string,
): Promise<any> {
  const serialize = (value: any, depth = 0, seen = new WeakSet<object>()): any => {
    if (value == null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
    if (typeof Element !== 'undefined' && value instanceof Element) {
      const rect = value instanceof HTMLElement ? value.getBoundingClientRect() : null;
      return {
        tag: value.tagName.toLowerCase(),
        text: (value.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160),
        rect: rect
          ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
          : null,
      };
    }
    if (value instanceof Error) {
      return { name: value.name, message: value.message, stack: value.stack };
    }
    if (depth >= 64) {
      if (Array.isArray(value)) return `[Array(${value.length})]`;
      return '[Object]';
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
      const out = value.map((item) => serialize(item, depth + 1, seen));
      seen.delete(value);
      return out;
    }
    if (typeof value === 'object') {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
      const out: Record<string, any> = {};
      for (const [key, child] of Object.entries(value)) {
        out[key] = serialize(child, depth + 1, seen);
      }
      seen.delete(value);
      return out;
    }
    return String(value);
  };

  try {
  const buildInjectedScriptEvalBody = (rawScript: string): string => {
    const source = String(rawScript || '');
    const trimmed = source.trim();
    if (!trimmed) return '';
    if (/^return\b/.test(trimmed)) return source;
    const expressionSource = trimmed.replace(/^;+/, '').trimStart();
    const expressionLike =
      expressionSource.startsWith('(') ||
      expressionSource.startsWith('[') ||
      expressionSource.startsWith('{') ||
      /^async\s*\(/.test(expressionSource) ||
      /^function\b/.test(expressionSource);
    const statementLike =
      !expressionLike &&
      ((/(^|[\s;])(?:const|let|var|if|for|while|throw|try|await)\b/).test(trimmed) ||
        trimmed.includes('\n') ||
        (trimmed.includes(';') && !expressionLike));
    return statementLike ? source : `return (${expressionSource});`;
  };
  const body = buildInjectedScriptEvalBody(script);

  const wrapperBody = `
    "use strict";
    const __args = Array.isArray(args) ? args : [];
    const __rzn_params = params && typeof params === 'object' ? params : {};
    const arg0 = __args[0];
    const arg1 = __args[1];
    const arg2 = __args[2];
    const arg3 = __args[3];
    const arg4 = __args[4];
    const arg5 = __args[5];
    const arg6 = __args[6];
    const arg7 = __args[7];
    const arg8 = __args[8];
    const arg9 = __args[9];
    const __rznGlobal = globalThis;
    const __rznNamespace =
      __rznGlobal.__rzn && typeof __rznGlobal.__rzn === 'object'
        ? __rznGlobal.__rzn
        : {};
    const __rznWalkDeep = (root, visit) => {
      if (!root) return;
      let stop = visit(root);
      if (stop) return stop;
      const nodes = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
      for (const node of nodes) {
        stop = visit(node);
        if (stop) return stop;
        if (node && node.shadowRoot) {
          stop = __rznWalkDeep(node.shadowRoot, visit);
          if (stop) return stop;
        }
      }
      return undefined;
    };
    __rznNamespace.qsDeep = (selector, root = document) => {
      let found = null;
      __rznWalkDeep(root, (current) => {
        if (!current || !current.querySelector) return false;
        try {
          const el = current.querySelector(selector);
          if (el) {
            found = el;
            return true;
          }
        } catch {}
        return false;
      });
      return found;
    };
    __rznNamespace.qsAllDeep = (selector, root = document) => {
      const found = [];
      const seen = new Set();
      __rznWalkDeep(root, (current) => {
        if (!current || !current.querySelectorAll) return false;
        try {
          for (const el of Array.from(current.querySelectorAll(selector))) {
            if (!seen.has(el)) {
              seen.add(el);
              found.push(el);
            }
          }
        } catch {}
        return false;
      });
      return found;
    };
    const __previousRznParams = __rznGlobal.__rzn_params;
    __rznGlobal.__rzn = __rznNamespace;
    __rznGlobal.__rzn_params = __rzn_params;
    try {
      return await (async () => {
        ${body}
      })();
    } finally {
      if (typeof __previousRznParams === 'undefined') {
        try { delete __rznGlobal.__rzn_params; } catch {}
      } else {
        __rznGlobal.__rzn_params = __previousRznParams;
      }
    }
  `;

  // Fast path: AsyncFunction wrapper. Subject to page CSP `unsafe-eval`.
  let runError: any = null;
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as FunctionConstructor;
    const run = new AsyncFunction('args', 'params', wrapperBody);
    const value = await run(args, params);
    return returnValue === false ? null : serialize(value);
  } catch (err) {
    runError = err;
  }

  const errMsg = (runError && (runError.message || String(runError))) || '';
  const isCspBlock = /unsafe-eval|EvalError|Content Security Policy/i.test(errMsg);
  if (!isCspBlock) throw runError;

  // Page CSP forbids `unsafe-eval` (e.g. chatgpt.com). Fall back to a
  // <script nonce=...> injection — script elements whose nonce matches the
  // page's CSP execute even when eval/Function are forbidden.
  const findNonce = (): string | null => {
    const scripts = document.querySelectorAll('script');
    for (let i = 0; i < scripts.length; i += 1) {
      const s = scripts[i] as HTMLScriptElement;
      if (s.nonce) return s.nonce;
    }
    // Kept by scriptNonce.ts for pages that delete their scripts after boot.
    return (window as any).__rzn_script_nonce || null;
  };

  const nonce = findNonce();
  if (!nonce) {
    throw new Error('CSP blocks unsafe-eval and no script[nonce] available on the page');
  }

  const channelId = '__rzn_eval_' + Math.random().toString(36).slice(2);
  const wrapped = `(function(){
    "use strict";
    try { window['${channelId}_started'] = true; } catch (e) {}
    return (async function(args, params){
      ${wrapperBody}
    })(window['${channelId}_args'], window['${channelId}_params']).then(
      function(v){
        var fn = window['${channelId}_resolve'];
        if (fn) fn(v);
      },
      function(e){
        var fn = window['${channelId}_reject'];
        var err = e instanceof Error ? { name: e.name, message: e.message, stack: e.stack } : e;
        if (fn) fn(err);
      }
    );
  })();`;

  const value = await new Promise<any>((resolve, reject) => {
    const w = window as any;
    let timer: any;
    let earlyCheck: any;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(earlyCheck);
      try { delete w[channelId + '_args']; } catch {}
      try { delete w[channelId + '_params']; } catch {}
      try { delete w[channelId + '_resolve']; } catch {}
      try { delete w[channelId + '_reject']; } catch {}
      try { delete w[channelId + '_started']; } catch {}
    };

    w[channelId + '_args'] = args;
    w[channelId + '_params'] = params;
    w[channelId + '_resolve'] = (v: any) => {
      cleanup();
      resolve(v);
    };
    w[channelId + '_reject'] = (e: any) => {
      cleanup();
      const message = e && typeof e === 'object' && e.message ? e.message : String(e);
      const err = new Error(message);
      if (e && typeof e === 'object' && e.name) err.name = e.name;
      reject(err);
    };

    const s = document.createElement('script');
    (s as HTMLScriptElement).nonce = nonce;
    s.textContent = wrapped;

    timer = setTimeout(() => {
      cleanup();
      try { s.remove(); } catch {}
      reject(new Error('Script-tag eval timeout'));
    }, 30000);

    earlyCheck = setTimeout(() => {
      if (!w[channelId + '_started']) {
        cleanup();
        try { s.remove(); } catch {}
        reject(new Error('Script-tag injection blocked (likely CSP nonce mismatch)'));
      }
    }, 200);

    const root = document.head || document.documentElement || document.body;
    if (!root) {
      cleanup();
      reject(new Error('No DOM root for script-tag injection'));
      return;
    }
    root.appendChild(s);
    try { s.remove(); } catch {}
  });

  return returnValue === false ? null : serialize(value);
  } catch (error: any) {
    return {
      [evalErrorKey]: {
        name: error?.name || 'Error',
        message: error?.message || String(error),
        stack: error?.stack,
      },
    };
  }
}

async function runScriptingEval(
  sender: chrome.runtime.MessageSender | undefined,
  message: any,
  managed?: ManagedTabGuard,
  packaged?: PackagedScript,
): Promise<{
  success: true;
  execution_backend: string;
  requested_world: string;
  result: any;
  tabId: number;
}> {
  const senderTabId = sender?.tab?.id;
  const explicitTabId = senderTabId === undefined && typeof message?.tabId === 'number'
    ? message.tabId
    : undefined;
  const tabId = senderTabId ?? explicitTabId ?? await getActiveBrowserTabId('script eval');
  if (tabId === undefined) {
    throw new Error('No target tab available for script eval');
  }

  const script = String(message?.script || '');
  const args = Array.isArray(message?.args) ? message.args : [];
  const params =
    message?.params && typeof message.params === 'object' && !Array.isArray(message.params)
      ? message.params
      : {};
  const requestedWorld = String(message?.world || 'main').toLowerCase();
  const evalTimeoutMs = normalizeScriptEvalTimeoutMs(message?.timeout_ms ?? message?.timeoutMs);
  // Arbitrary string eval in MV3 isolated worlds runs into extension CSP because it
  // requires Function/AsyncFunction inside the injected function. Keep JS-first by
  // using MAIN world for string eval; callers that truly need isolated CDP semantics
  // can opt into runCdpEval explicitly.
  const world = 'MAIN';
  const wantsReturn = message?.return_value !== false;
  const beforeNavigation = await readTabNavigationState(tabId);

  try {
    managed?.assertCurrent();
    const scriptEvalPromise: Promise<ScriptEvalSettled> = chrome.scripting.executeScript({
        target: managed ? { tabId, documentIds: [managed.documentId] } : { tabId },
        world,
        ...(packaged ? { func: packaged, args: [args, params, wantsReturn, RZN_EVAL_ERROR_KEY] }
          : { func: injectedRznScriptingEval, args: [script, args, params, wantsReturn, RZN_EVAL_ERROR_KEY] }),
    } as chrome.scripting.ScriptInjection<any[], any>)
      .then(value => ({ status: 'fulfilled' as const, value }))
      .catch(reason => ({ status: 'rejected' as const, reason }));

    const startedAt = Date.now();
    let settled: ScriptEvalSettled | null = null;

    while (Date.now() - startedAt < evalTimeoutMs) {
      const remainingMs = Math.max(0, evalTimeoutMs - (Date.now() - startedAt));
      settled = await Promise.race([
        scriptEvalPromise,
        sleepMs(Math.min(SCRIPT_EVAL_POLL_MS, remainingMs)),
      ]);

      if (settled) break;

      const currentNavigation = await readTabNavigationState(tabId);
      if (tabNavigationChanged(beforeNavigation, currentNavigation)) {
        return navigationObservedEvalResult(
          requestedWorld,
          wantsReturn,
          tabId,
          beforeNavigation,
          currentNavigation,
          Date.now() - startedAt,
        );
      }
    }

    if (!settled) {
      const currentNavigation = await readTabNavigationState(tabId);
      if (tabNavigationChanged(beforeNavigation, currentNavigation)) {
        return navigationObservedEvalResult(
          requestedWorld,
          wantsReturn,
          tabId,
          beforeNavigation,
          currentNavigation,
          Date.now() - startedAt,
        );
      }
      throw new Error(`SCRIPT_EVAL_TIMEOUT: chrome.scripting eval did not finish within ${evalTimeoutMs}ms`);
    }

    if (settled.status === 'rejected') {
      if (isExecutionContextDestroyedError(settled.reason)) {
        const currentNavigation = await readTabNavigationState(tabId);
        if (tabNavigationChanged(beforeNavigation, currentNavigation)) {
          return navigationObservedEvalResult(
            requestedWorld,
            wantsReturn,
            tabId,
            beforeNavigation,
            currentNavigation,
            Date.now() - startedAt,
          );
        }
        throw executionContextDestroyedError(settled.reason);
      }
      throw settled.reason;
    }

    const [result] = settled.value;
    const evalError = evalErrorFromScriptingResult(result);
    if (evalError) {
      throw evalError;
    }

    return {
      success: true,
      execution_backend: packaged ? 'chrome_scripting_packaged' :
        requestedWorld === 'isolated'
          ? 'chrome_scripting_main_world_for_isolated_eval'
          : 'chrome_scripting_main_world',
      requested_world: requestedWorld,
      result: result?.result ?? null,
      tabId,
    };
  } catch (error) {
    if (isExecutionContextDestroyedError(error)) {
      throw executionContextDestroyedError(error);
    }
    throw error;
  }
}

async function runCdpEval(
  sender: chrome.runtime.MessageSender | undefined,
  message: any,
  guard?: ManagedTabGuard,
): Promise<{
  success: true;
  execution_backend: string;
  requested_world: string;
  result: any;
  tabId: number;
}> {
  const senderTabId = sender?.tab?.id;
  const explicitTabId = senderTabId === undefined && typeof message?.tabId === 'number'
    ? message.tabId
    : undefined;
  const tabId = senderTabId ?? explicitTabId ?? await getActiveBrowserTabId('CDP eval');
  if (tabId === undefined) {
    throw new Error('No target tab available for CDP eval');
  }

  const verifyTarget = async () => {
    if (!guard) return;
    guard.assertCurrent();
    const frame = await chrome.webNavigation.getFrame({tabId, frameId:0});
    if (tabId !== guard.tabId || frame?.documentId !== guard.documentId) {
      throw new Error('Owned document changed before debugger operation');
    }
    guard.assertCurrent();
  };
  if (guard) await verifyTarget();
  else await ensureEvalBridgeReady(tabId);
  const wantsReturn = message?.return_value !== false;
  const { cdpClient } = await import('./cdp/cdpClient');
  const script = String(message?.script || '');
  const args = Array.isArray(message?.args) ? message.args : [];
  const params =
    message?.params && typeof message.params === 'object' && !Array.isArray(message.params)
      ? message.params
      : {};
  const body = buildScriptEvalBody(script);
  const expression = `(async () => {
    const __args = ${JSON.stringify(args)};
    const __rzn_params = ${JSON.stringify(params)};
    const arg0 = __args[0];
    const arg1 = __args[1];
    const arg2 = __args[2];
    const arg3 = __args[3];
    const arg4 = __args[4];
    const arg5 = __args[5];
    const arg6 = __args[6];
    const arg7 = __args[7];
    const arg8 = __args[8];
    const arg9 = __args[9];
    const __previousRznParams = globalThis.__rzn_params;
    const __rznGlobal = globalThis;
    const __rznNamespace =
      __rznGlobal.__rzn && typeof __rznGlobal.__rzn === 'object'
        ? __rznGlobal.__rzn
        : {};
    const __rznWalkDeep = (root, visit) => {
      if (!root) return;
      let stop = visit(root);
      if (stop) return stop;
      const nodes = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
      for (const node of nodes) {
        stop = visit(node);
        if (stop) return stop;
        if (node && node.shadowRoot) {
          stop = __rznWalkDeep(node.shadowRoot, visit);
          if (stop) return stop;
        }
      }
      return undefined;
    };
    __rznNamespace.qsDeep = (selector, root = document) => {
      let found = null;
      __rznWalkDeep(root, (current) => {
        if (!current || !current.querySelector) return false;
        try {
          const el = current.querySelector(selector);
          if (el) {
            found = el;
            return true;
          }
        } catch {}
        return false;
      });
      return found;
    };
    __rznNamespace.qsAllDeep = (selector, root = document) => {
      const found = [];
      const seen = new Set();
      __rznWalkDeep(root, (current) => {
        if (!current || !current.querySelectorAll) return false;
        try {
          for (const el of Array.from(current.querySelectorAll(selector))) {
            if (!seen.has(el)) {
              seen.add(el);
              found.push(el);
            }
          }
        } catch {}
        return false;
      });
      return found;
    };
    __rznGlobal.__rzn = __rznNamespace;
    globalThis.__rzn_params = __rzn_params;
    if (typeof window !== 'undefined') {
      window.__rzn = __rznNamespace;
      window.__rzn_params = __rzn_params;
    }
    try {
      ${body}
    } finally {
      if (typeof __previousRznParams === 'undefined') {
        try { delete globalThis.__rzn_params; } catch {}
        if (typeof window !== 'undefined') {
          try { delete window.__rzn_params; } catch {}
        }
      } else {
        globalThis.__rzn_params = __previousRznParams;
        if (typeof window !== 'undefined') {
          window.__rzn_params = __previousRznParams;
        }
      }
    }
  })()`;

  const evalResult: any = await withCdpLock(tabId, async () => {
    await verifyTarget();
    await frameRouter.attachToTab(tabId);
    try {
      setCdpLeaseExpiration(tabId, Date.now() + 15_000);
      const target = frameRouter.getFrameSessionsForTab(tabId)[0]?.target;
      if (!target) throw new Error(`No CDP session available for tab ${tabId}`);
      const stepTimeoutMs = Number(message?.timeout_ms);
      const cdpTimeout = Number.isFinite(stepTimeoutMs) && stepTimeoutMs > 0
        ? Math.max(30000, Math.min(stepTimeoutMs + 5000, 600000))
        : 30000;
      await verifyTarget();
      return await cdpClient.evaluate(
        target,
        expression,
        {
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
          allowUnsafeEvalBlockedByCSP: true,
          timeout: cdpTimeout,
        }
      );
    } catch (error) {
      if (isExecutionContextDestroyedError(error)) throw executionContextDestroyedError(error);
      throw error;
    } finally {
      await forceDetachCDP(tabId).catch(() => {
        console.warn(`Failed to detach CDP from tab ${tabId} after eval`);
      });
    }
  });

  const errorDescription =
    evalResult?.exceptionDetails?.exception?.description ||
    evalResult?.exceptionDetails?.text;
  if (errorDescription) {
    if (isExecutionContextDestroyedError(errorDescription)) {
      throw executionContextDestroyedError(errorDescription);
    }
    throw new Error(String(errorDescription));
  }

  return {
    success: true,
    execution_backend:
      message?.world === 'isolated'
        ? 'cdp_main_world_fallback'
        : 'cdp_runtime_evaluate',
    requested_world: message?.world || 'main',
    result: wantsReturn
      ? (evalResult?.result?.value ?? evalResult?.result?.unserializableValue ?? null)
      : null,
    tabId,
  };
}

function normalizeScreenshotFormat(format: any): 'png' | 'jpeg' {
  const raw = typeof format === 'string' ? format.toLowerCase().trim() : '';
  if (raw === 'jpg' || raw === 'jpeg') return 'jpeg';
  return 'png';
}

function clampScreenshotQuality(quality: any): number | undefined {
  const n = Number(quality);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(0, Math.min(100, Math.round(n)));
}

type ScreenshotAnnotationRect = {
  idx: number;
  ref: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

function clampAnnotateMaxLabels(max: any): number {
  const n = Number(max);
  if (!Number.isFinite(n)) return 30;
  return Math.max(1, Math.min(200, Math.round(n)));
}

function clampAnnotateMaxElements(max: any): number {
  const n = Number(max);
  if (!Number.isFinite(n)) return 80;
  return Math.max(1, Math.min(200, Math.round(n)));
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, i + chunk);
    let s = '';
    for (let j = 0; j < sub.length; j++) {
      s += String.fromCharCode(sub[j]);
    }
    binary += s;
  }
  return btoa(binary);
}

async function blobToDataUrl(blob: Blob, mimeType: string): Promise<string> {
  const buf = await blob.arrayBuffer();
  const b64 = arrayBufferToBase64(buf);
  return `data:${mimeType};base64,${b64}`;
}

function collectAnnotationRectsFromSnapshot(domSnapshot: any, maxLabels: number): {
  rects: ScreenshotAnnotationRect[];
  viewport?: { width: number; height: number };
} {
  const elements: any[] = domSnapshot?.elements || [];
  const viewport = domSnapshot?.metadata?.viewport;
  const rects: ScreenshotAnnotationRect[] = [];

  for (let idx = 0; idx < elements.length; idx++) {
    if (rects.length >= maxLabels) break;
    const el = elements[idx];
    const s = el?.spatial_info;
    if (!s) continue;
    const x = Number(s.x);
    const y = Number(s.y);
    const width = Number(s.width);
    const height = Number(s.height);
    if (![x, y, width, height].every(Number.isFinite)) continue;
    if (width <= 0 || height <= 0) continue;
    rects.push({ idx, ref: `@e${idx + 1}`, x, y, width, height });
  }

  return { rects, viewport };
}

async function annotateScreenshotDataUrl(
  dataUrl: string,
  rects: ScreenshotAnnotationRect[],
  viewport: { width: number; height: number } | undefined,
  outputFormat: 'png' | 'jpeg',
  quality?: number,
): Promise<string> {
  const offscreenOk = typeof (globalThis as any).OffscreenCanvas === 'function';
  const createBitmapOk = typeof (globalThis as any).createImageBitmap === 'function';
  if (!offscreenOk || !createBitmapOk) {
    return dataUrl;
  }

  const res = await fetch(dataUrl);
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob);

  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return dataUrl;

  ctx.drawImage(bitmap, 0, 0);

  const vw = viewport?.width ? Number(viewport.width) : undefined;
  const vh = viewport?.height ? Number(viewport.height) : undefined;
  const scaleX = vw && vw > 0 ? bitmap.width / vw : 1;
  const scaleY = vh && vh > 0 ? bitmap.height / vh : 1;

  const fontPx = Math.max(12, Math.round(12 * Math.max(scaleX, scaleY)));
  const lineWidth = Math.max(2, Math.round(2 * Math.max(scaleX, scaleY)));

  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = 'rgba(0, 153, 255, 0.95)';
  ctx.fillStyle = 'rgba(0, 153, 255, 0.95)';
  ctx.font = `${fontPx}px ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial`;
  ctx.textBaseline = 'top';

  for (const r of rects) {
    const x = Math.max(0, Math.round(r.x * scaleX));
    const y = Math.max(0, Math.round(r.y * scaleY));
    const w = Math.max(1, Math.round(r.width * scaleX));
    const h = Math.max(1, Math.round(r.height * scaleY));

    // Clamp within the image.
    const x2 = Math.min(bitmap.width - 1, x);
    const y2 = Math.min(bitmap.height - 1, y);
    const w2 = Math.min(bitmap.width - x2 - 1, w);
    const h2 = Math.min(bitmap.height - y2 - 1, h);

    ctx.strokeRect(x2, y2, w2, h2);

    const label = r.ref;
    const metrics = ctx.measureText(label);
    const padX = Math.max(4, Math.round(4 * scaleX));
    const padY = Math.max(2, Math.round(2 * scaleY));
    const boxW = Math.round(metrics.width + padX * 2);
    const boxH = Math.round(fontPx + padY * 2);

    // Slightly above the rect when possible, else inside.
    const lx = x2;
    const ly = y2 - boxH >= 0 ? y2 - boxH : y2;

    ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
    ctx.fillRect(lx, ly, boxW, boxH);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.98)';
    ctx.fillText(label, lx + padX, ly + padY);
    ctx.fillStyle = 'rgba(0, 153, 255, 0.95)';
  }

  const mime = outputFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
  const outQuality = (() => {
    const q = clampScreenshotQuality(quality);
    if (q === undefined) return undefined;
    return Math.max(0, Math.min(1, q / 100));
  })();

  const outBlob = await canvas.convertToBlob({
    type: mime,
    quality: mime === 'image/jpeg' ? outQuality : undefined,
  } as any);

  return await blobToDataUrl(outBlob, mime);
}

// Chrome answers a capture with the tab's next frame. An idle page in a background tab
// may never paint one (always so on Linux), so a stalled capture forces a repaint and asks again.
async function captureWithRepaint(
  capture: () => Promise<any>, repaint: (attempt: number) => Promise<void>, stallMs = 1500, maxRepaints = 5,
): Promise<any> {
  const shots = [capture()];
  for (let attempt = 1; attempt <= maxRepaints; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), stallMs); });
    const shot = await Promise.race([...shots, stalled]).finally(() => clearTimeout(timer));
    if (shot) return shot;
    await repaint(attempt);
    shots.push(capture());
  }
  return await Promise.race(shots);
}

async function captureScreenshotForTab(
  tabId: number,
  opts?: { format?: any; quality?: any; selector?: any; fullPage?: any; exactViewport?: boolean }
): Promise<string> {
  const selector = typeof opts?.selector === 'string' && opts.selector.trim()
    ? opts.selector.trim()
    : undefined;
  if (opts?.exactViewport && !selector && !opts.fullPage) {
    // captureVisibleTab targets the window selection, which can change mid-call.
    return withCdpLock(tabId, async () => {
      // Chrome's debugger infobar can shrink the content area on attach.
      // Preserve the viewport the requester saw, including its bottom edge.
      const size = await chrome.tabs.get(tabId);
      const [viewport] = await chrome.scripting.executeScript({
        target: {tabId, frameIds: [0]},
        func: () => devicePixelRatio,
      });
      const dpr = viewport?.result;
      if (!size.width || !size.height || !dpr) throw new Error('Missing screenshot viewport dimensions');
      const id = 'viewport-' + crypto.randomUUID();
      const handle = await cdpSessionManager.acquire(id, tabId);
      let overridden = false;
      try {
        // A clip taller than the painted surface can tile its first rows at
        // the bottom. Restore the original CSS viewport before capturing the
        // surface itself. Do not change the scroll position or activate a tab.
        await handle.sendCommand('Emulation.setDeviceMetricsOverride', {
          width: size.width, height: size.height, deviceScaleFactor: dpr, mobile: false,
        });
        overridden = true;
        const format = normalizeScreenshotFormat(opts.format);
        const shot: any = await handle.sendCommand('Page.captureScreenshot', {
          format, fromSurface: true, captureBeyondViewport: false,
          ...(format === 'jpeg' && {quality: clampScreenshotQuality(opts.quality)}),
        });
        if (!shot?.data) throw new Error('Chrome returned an empty screenshot');
        return 'data:image/' + format + ';base64,' + shot.data;
      } finally {
        if (overridden) await handle.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => {});
        await cdpSessionManager.releaseSession(id);
      }
    });
  }
  if (selector || opts?.fullPage === true) {
    return await withCdpLock(tabId, async () => {
      const sessionId = `screenshot-${tabId}-${Date.now()}`;
      const handle = await cdpSessionManager.acquire(sessionId, tabId);
      let viewportOverridden = false;
      try {
      // Clip in document coordinates plus the current viewport, measured together.
      const measure = async () => {
        const target = selector
          ? `(() => {
              const element = document.querySelector(${JSON.stringify(selector)});
              if (!element) throw new Error('Screenshot selector not found: ' + ${JSON.stringify(selector)});
              const rect = element.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) throw new Error('Screenshot target has no visible area: ' + ${JSON.stringify(selector)});
              return { x: rect.left + scrollX, y: rect.top + scrollY, width: rect.width, height: rect.height };
            })()`
          : `({ x: 0, y: 0, width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight })`;
        const evaluated: any = await handle.sendCommand('Runtime.evaluate', {
          expression: `({ clip: ${target}, sx: scrollX, sy: scrollY, w: innerWidth, h: innerHeight, dpr: devicePixelRatio })`,
          returnByValue: true,
          awaitPromise: false,
        });
        if (evaluated?.exceptionDetails) {
          throw new Error(evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text || 'Failed to resolve screenshot target');
        }
        return evaluated.result.value as {
          clip: { x: number; y: number; width: number; height: number };
          sx: number; sy: number; w: number; h: number; dpr: number;
        };
      };

      let m = await measure();
      if (!m.clip.width || !m.clip.height) throw new Error('Chrome returned empty page dimensions');
      // A headed tab only paints its viewport; captureBeyondViewport fills the
      // rest of the clip by repeating viewport pixels. Bring the clip top into
      // view, then grow the viewport (same width and DPR) to hold the clip.
      if (m.clip.y < m.sy) {
        await handle.sendCommand('Runtime.evaluate', { expression: `scrollTo(${m.sx}, ${m.clip.y})` });
        m = await measure();
      }
      const resize = async (height: number) => {
        viewportOverridden = true;
        await handle.sendCommand('Emulation.setDeviceMetricsOverride', {
          width: Math.round(m.w), height, deviceScaleFactor: m.dpr || 1, mobile: false,
        });
      };
      const neededHeight = Math.ceil(m.clip.y - m.sy + m.clip.height);
      if (neededHeight > m.h) {
        // ponytail: fixed 200px margin keeps bottom-pinned bars (X's Messages
        // drawer, cookie banners) below the clip; taller bars would need hiding.
        await resize(neededHeight + 200);
        await new Promise(r => setTimeout(r, 400)); // let the page re-layout and paint
        m = await measure();
      }
      const format = normalizeScreenshotFormat(opts?.format);
      const quality = format === 'jpeg' ? clampScreenshotQuality(opts?.quality) : undefined;
      const capture = () => {
        const shot: Promise<any> = handle.sendCommand('Page.captureScreenshot', {
          format,
          ...(quality === undefined ? {} : { quality }),
          clip: { ...m.clip, scale: 1 },
          captureBeyondViewport: true,
          fromSurface: true,
        });
        shot.catch(() => {}); // the race below reports the first outcome
        return shot;
      };
      const result = await captureWithRepaint(capture, async attempt => {
        // Any change of viewport height makes Chrome paint; one or two pixels do.
        await resize(Math.round(m.h) + (attempt % 2 ? 1 : -1));
        m = await measure();
      });
      if (!result?.data) throw new Error('Chrome returned an empty screenshot');
      return `data:image/${format};base64,${result.data}`;
      } finally {
        if (viewportOverridden) {
          await handle.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => {});
        }
        await cdpSessionManager.releaseSession(sessionId);
      }
    });
  }

  const tab = await chrome.tabs.get(tabId);
  if (tab.windowId === undefined || tab.windowId === chrome.windows.WINDOW_ID_NONE) {
    throw new Error(`No browser window available for tab ${tabId}`);
  }
  const windowId = tab.windowId;

  // captureVisibleTab only captures the active tab in a window.
  try {
    await chrome.tabs.update(tabId, { active: true });
  } catch {}

  await new Promise(r => setTimeout(r, 250));

  const format = normalizeScreenshotFormat(opts?.format);
  const captureOpts: any = { format };

  const quality = clampScreenshotQuality(opts?.quality);
  if (format === 'jpeg' && quality !== undefined) {
    captureOpts.quality = quality;
  }

  return await chrome.tabs.captureVisibleTab(windowId, captureOpts);
}

function brokerMessageWatchdogMs(message: BrokerMessage): number {
  const raw = Number(
    message.timeout_ms ??
    message.timeoutMs ??
    message.payload?.timeout_ms ??
    message.payload?.timeoutMs ??
    message.payload?.step?.timeout_ms ??
    message.payload?.step?.timeoutMs
  );
  if (Number.isFinite(raw) && raw > 0) {
    return Math.max(1_000, raw - BROKER_WATCHDOG_GRACE_MS);
  }
  return BROKER_WATCHDOG_DEFAULT_MS;
}

async function quarantineWorkflowSessionAfterWatchdog(
  lease: BrokerRequestLease | null,
  sessionId: string,
  reason: string
): Promise<void> {
  const workflowSessionId = normalizeSessionId(lease?.workflowSessionId || sessionId);
  lastBrokerWatchdogQuarantineMs = Date.now();
  lastBrokerWatchdogQuarantineSessionId = workflowSessionId;
  lastBrokerWatchdogQuarantineReason = reason;
  brokerWatchdogQuarantineCount += 1;

  try {
    await releaseCdpSessionResources(workflowSessionId);
  } catch (error) {
    console.warn('[NativeReconnect] Failed to release CDP resources after broker watchdog timeout', {
      session_id: workflowSessionId,
      error: (error as any)?.message || String(error),
    });
  }

  if (isDefaultWorkflowSession(workflowSessionId)) {
    console.warn('[NativeReconnect] Quarantined default workflow session after watchdog timeout', {
      session_id: workflowSessionId,
      reason,
    });
    return;
  }

  try {
    const result = await disposeWorkflowSession(workflowSessionId);
    console.warn('[NativeReconnect] Quarantined workflow session after watchdog timeout', {
      session_id: workflowSessionId,
      tab_closed: result.closed,
      tab_id: result.tabId,
      reason,
    });
  } catch (error) {
    console.warn('[NativeReconnect] Failed to dispose workflow session after broker watchdog timeout', {
      session_id: workflowSessionId,
      error: (error as any)?.message || String(error),
    });
  }
}

async function recoverAfterBrokerWatchdogTimeout(
  lease: BrokerRequestLease | null,
  sessionId: string,
  reason: string
): Promise<void> {
  await quarantineWorkflowSessionAfterWatchdog(lease, sessionId, reason);

  if (RZN_PAGE_TEST_BRIDGE_ENABLED && (globalThis as any).__rznTestNativeControlPlaneHealthy === true) {
    lastNativeRoundtripPingMs = Date.now();
    missedNativeHeartbeats = 0;
    console.warn('[NativeReconnect] Test hook marked native control plane healthy after broker watchdog timeout', {
      session_id: normalizeSessionId(lease?.workflowSessionId || sessionId),
      reason,
    });
    return;
  }

  if (!nativePort) {
    console.warn('[NativeReconnect] Broker watchdog quarantine completed after native port was already disconnected', {
      session_id: normalizeSessionId(lease?.workflowSessionId || sessionId),
      reason,
    });
    return;
  }

  try {
    await callNativeHostControl(
      'ping',
      { source: 'broker_watchdog_recovery' },
      { timeoutMs: HEARTBEAT_TIMEOUT_MS, responseCmd: 'ping_response' }
    );
    lastNativeRoundtripPingMs = Date.now();
    missedNativeHeartbeats = 0;
    console.warn('[NativeReconnect] Broker watchdog recovered by quarantining the workflow session; native port kept alive', {
      session_id: normalizeSessionId(lease?.workflowSessionId || sessionId),
      reason,
    });
  } catch (error) {
    brokerWatchdogBridgeRestartCount += 1;
    console.warn('[NativeReconnect] Broker watchdog quarantine could not prove native control-plane health; restarting native port', {
      session_id: normalizeSessionId(lease?.workflowSessionId || sessionId),
      reason,
      error: (error as any)?.message || String(error),
    });
    disconnectNativePortAfterResponseFlush(`${reason}; native control ping failed`);
  }
}

async function handleBrokerMessageWithWatchdog(
  message: BrokerMessage,
  sessionId?: string,
  sourceNativePortEpoch: number = nativePortEpoch,
  handlerFn: (
    message: BrokerMessage,
    sessionId: string,
    brokerLease: BrokerRequestLease | null
  ) => Promise<void> = handleBrokerMessage
): Promise<void> {
  const watchdogMs = brokerMessageWatchdogMs(message);
  const workflowSessionId = normalizeSessionId(sessionId || resolveSessionId(message));
  const lease = registerBrokerRequestLease(message, workflowSessionId, sourceNativePortEpoch, watchdogMs);
  if (nativePortEpochIsStale(sourceNativePortEpoch)) {
    cancelBrokerRequestLease(lease, 'native port epoch became stale before queued work started');
    clearBrokerRequestLease(lease);
    return;
  }
  let settled = false;
  let timeoutId: number | undefined;

  const watchdog = new Promise<void>((resolve) => {
    timeoutId = setTimeout(() => {
      if (settled) {
        resolve();
        return;
      }
      const requestId = message.req_id || message.task_id;
      console.error('[NativeReconnect] Broker handler watchdog timeout ' + JSON.stringify({
        cmd: message.cmd || message.action,
        req_id: requestId,
        session_id: workflowSessionId,
        native_port_epoch: lease?.nativePortEpoch ?? nativePortEpoch,
        watchdog_ms: watchdogMs,
        elapsed_ms: Date.now() - (lease?.startedAtMs ?? Date.now()),
        step_type: message.payload?.step?.type,
        last_operation: lease?.lastOperation,
      }));
      if (lease) {
        lease.watchdogTimedOut = true;
      }
      cancelBrokerRequestLease(lease, 'broker handler watchdog timeout');
      lastBrokerWatchdogTimeoutMs = Date.now();
      lastBrokerWatchdogRequestId = requestId || null;
      lastBrokerWatchdogSessionId = workflowSessionId;
      invalidateWorkflowSessionEpoch(workflowSessionId, 'broker handler watchdog timeout');
      if (requestId) {
        markBrokerRequestTimedOut(requestId, lease);
        sendResponseToBroker({
          req_id: requestId,
          lease_id: lease?.leaseId,
          success: false,
          error_code: 'BROKER_WATCHDOG_TIMEOUT',
          error_msg: `Extension broker handler timed out after ${watchdogMs}ms`,
          error: `Extension broker handler timed out after ${watchdogMs}ms`,
        }, { allowAfterWatchdog: true });
      }
      void recoverAfterBrokerWatchdogTimeout(lease, workflowSessionId, 'broker handler watchdog timeout');
      resolve();
    }, watchdogMs) as unknown as number;
  });

  const handler = (async () => {
    try {
      assertBrokerLeaseCurrent(lease, 'before broker handler');
      await handlerFn(message, workflowSessionId, lease);
    } finally {
      settled = true;
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      clearBrokerRequestLease(lease);
    }
  })();

  const winner = await Promise.race([
    handler.then(() => 'handler' as const),
    watchdog.then(() => 'watchdog' as const),
  ]);
  if (winner === 'watchdog') {
    void handler.catch((error) => {
      console.warn('[NativeReconnect] Cancelled broker handler unwound after watchdog', {
        req_id: lease?.requestId,
        lease_id: lease?.leaseId,
        error: error?.message || String(error),
      });
    });
    return;
  }
}

function dispatchBrokerMessageWithWatchdog(
  message: BrokerMessage,
  sourceNativePortEpoch: number = nativePortEpoch,
  handlerFn?: (
    message: BrokerMessage,
    sessionId: string,
    brokerLease: BrokerRequestLease | null
  ) => Promise<void>
): Promise<void> {
  const isControlPlane = isBrokerControlPlaneMessage(message);
  const sessionId = isControlPlane ? CONTROL_PLANE_WORKFLOW_SESSION_ID : resolveSessionId(message);
  const run = () =>
    handleBrokerMessageWithWatchdog(
      message,
      sessionId,
      sourceNativePortEpoch,
      handlerFn || handleBrokerMessage
    );

  if (isControlPlane) {
    return run().catch(err => {
      console.error('[RZN] control-plane broker message handler error:', err);
    });
  }

  if (brokerDispatchCommandName(message) === 'session_close') {
    // session_close must not wait in the FIFO behind the step it is meant to tear down:
    // cancel the session's in-flight leases, bump its epoch, and run immediately.
    for (const lease of Array.from(brokerRequestLeasesById.values())) {
      if (lease.workflowSessionId === sessionId) {
        cancelBrokerRequestLease(lease, 'workflow session closed');
      }
    }
    invalidateWorkflowSessionEpoch(sessionId, 'session_close');
    return run().catch(err => {
      console.error('[RZN] session_close handler error:', err);
    });
  }

  const state = getWorkflowSessionState(sessionId);
  const queued = state.queue.then(run);
  state.queue = queued.catch(err => {
    console.error('[RZN] broker message handler error:', err);
  });
  return queued;
}

function isNativeHostUnavailableError(reason: string): boolean {
  const normalized = reason.toLowerCase();
  // Firefox: "No such native application <name>".
  return normalized.includes('not found') || normalized.includes('forbidden') || normalized.includes('no such native application');
}

function handleNativePortDisconnect(
  port: chrome.runtime.Port,
  portEpoch: number,
  errorMessage?: string,
): void {
  const suppressed = suppressedNativeDisconnectPorts.has(port);
  if (nativePort !== port) {
    console.debug('[NativeReconnect] Ignoring stale native port disconnect', {
      error: errorMessage,
      host: brokerHostInUse,
      suppressed,
    });
    return;
  }
  console.log('Native host disconnected:', errorMessage);
  logWarn('Native host disconnected', { error: errorMessage, host: brokerHostInUse });
  const disconnectedEpoch = portEpoch;
  stopAgentOwner();
  nativePortEpoch += 1;
  lastNativePortDisconnectReason = errorMessage || 'Native host disconnected';
  cancelBrokerLeasesForNativePortEpoch(disconnectedEpoch, errorMessage || 'Native host disconnected');
  rejectAllNativeControlCallbacks(errorMessage || 'Native host disconnected');
  setNativePort(null);  // Clear the logger's reference too
  nativePort = null;
  nativeConnectInFlight = false;
  clearHeartbeat();
  if (suppressed) {
    return;
  }
  // If the preferred host isn't installed, immediately try the fallback host.
  if (
    errorMessage &&
    brokerHostIndex < BROKER_HOST_CANDIDATES.length - 1 &&
    (errorMessage.toLowerCase().includes('not found') || errorMessage.toLowerCase().includes('no such native application'))
  ) {
    brokerHostIndex++;
    reconnectAttempts = 0;
    clearReconnectTimer();
    connectToNative();
    return;
  }
  if (errorMessage && isNativeHostUnavailableError(errorMessage)) {
    nativeReconnectSlowMode = true;
    // Standalone (no helper installed) is a normal state: say it once, then retry quietly.
    void fleet.brokerMissing().then((first) => {
      if (first) logInfo('No native host installed; running standalone', { error: errorMessage });
    });
    scheduleReconnect();
    return;
  }
  // Attempt reconnection with backoff
  scheduleReconnect();
}

/** The site list of an older version, kept by the RZN app: copied once, at the first connection that answers. */
function copySitesFromApp(): void {
  void copyOldSites(async () => {
    const settings: any = await callNativeHostControl('supervisor_rpc', { method: 'settings.get', params: {} }, { timeoutMs: 5_000 });
    if (settings?.success !== true || !settings.result) throw new Error('the RZN app did not answer');
    return settings.result;
  }).catch(error => console.debug('[Saved] the old site list is not copied yet:', error));
}

/** The helper's status; its pause holds this browser's server jobs too. */
async function readHelperStatus(): Promise<any> {
  let status: any;
  await fleet.followHelperPause(async () => {
    const response: any = await callNativeHostControl('supervisor_rpc', { method: 'status.snapshot', params: {} }, { timeoutMs: 10_000 });
    if (!response?.success) throw new Error(response?.error || 'No supervisor response');
    status = response.result;
    return status?.paused === true;
  });
  return status;
}

// Connect to native messaging host
function connectToNative(): void {
  if (RZN_STANDALONE_FIXTURE || (RZN_PAGE_TEST_BRIDGE_ENABLED && fixturePortHeldOffline)) return;
  initializeBrowserInstanceId();
  const connectNative = chrome.runtime?.connectNative;
  if (typeof connectNative !== 'function') {
    const manifest = chrome.runtime?.getManifest?.();
    const perms = (manifest as any)?.permissions ?? [];
    logWarn('Native messaging not available in this context', {
      reason: 'connectNative_undefined',
      extension_id: chrome.runtime?.id,
      has_native_messaging_permission: Array.isArray(perms) ? perms.includes('nativeMessaging') : false,
      manifest_version: (manifest as any)?.manifest_version,
      browser_ua: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
      note: 'Some Chromium-based browsers disable native messaging; try Chrome stable if this persists.',
    });
    return;
  }

  // Avoid spawning multiple native host processes (each connectNative() spawns a new host).
  // MV3 service worker lifecycle + multiple startup hooks can otherwise race and collide on
  // broker IPC sockets (e.g. /tmp/rzn.sock "address in use").
  if (nativePort) return;
  // connectNative is synchronous, so a flag still set after a few seconds is left over from
  // a path that threw or was torn down mid-connect. Never let it block reconnects forever.
  if (nativeConnectInFlight && Date.now() - nativeConnectStartedAtMs < 5_000) return;
  nativeConnectInFlight = true;
  nativeConnectStartedAtMs = Date.now();

  try {
    const host = BROKER_HOST_CANDIDATES[Math.min(brokerHostIndex, BROKER_HOST_CANDIDATES.length - 1)];
    brokerHostInUse = host;
    console.log('Connecting to native host:', host);
    logInfo('Connecting to native host');
    const port = connectNative(host);
    nativePort = port;
    nativePortEpoch += 1;
    const portEpoch = nativePortEpoch;

    // Set the native port for the logger
    setNativePort(port);

    if (guardListener(port?.onMessage, 'nativePort.onMessage')) {
      port.onMessage.addListener((message: BrokerMessage) => {
        if (nativePort !== port || portEpoch !== nativePortEpoch) {
          console.warn('[NativeReconnect] Dropping message from stale native port epoch', {
            message_cmd: message?.cmd || message?.action,
            message_req_id: message?.req_id || message?.task_id,
            port_epoch: portEpoch,
            current_epoch: nativePortEpoch,
          });
          return;
        }
        confirmNativeHost(port);
        if (isNativeHostStdoutHeartbeat(message)) {
          handleNativeHostStdoutHeartbeat(message);
          return;
        }
        console.log('Received from broker:', {
          cmd: message?.cmd || message?.action,
          req_id: message?.req_id || message?.task_id,
        });
        logInfo('Received message from broker', {
          cmd: message.cmd || message.action,
          req_id: message.req_id || message.task_id,
          hasTask: !!message.task,
          taskKeys: message.task ? Object.keys(message.task) : []
        });
        if (maybeResolveNativeControlCallback(message)) {
          return;
        }
        if (message.cmd === 'rzn_account_request') {
          const answer = (result: object) => {
            if (nativePort === port && nativePortEpoch === portEpoch) {
              port.postMessage({req_id: message.req_id, success: true, result});
            }
          };
          void helperRequest(message.payload).then(answer, () => answer({status: 0}));
          return;
        }
        if (message.cmd === 'check_for_update') {
          if (updater) void updater.check().catch(() => logWarn('Extension update check failed'));
          port.postMessage({req_id: message.req_id, success: !!updater});
          return;
        }
        const refusal = legacyWorkflowRefusal(message);
        if (refusal) {
          port.postMessage(refusal);
          return;
        }
        if (message.payload?.agent_session === true) {
          const answer = (result: object) => {
            if (nativePort === port && nativePortEpoch === portEpoch) {
              port.postMessage({...result, req_id:message.req_id, task_id:message.task_id});
            }
          };
          if (!agentSessions) {
            answer({success:false, error_code:'session_lost', error_msg:'Agent sessions unavailable'});
            return;
          }
          if (message.data?.session_id != null && message.data.session_id !== message.payload.session_id) {
            answer({success:false, error_code:'session_lost', error_msg:'Conflicting session identifiers'});
            return;
          }
          // A restarted supervisor has no callers left for its old sessions: free their sites.
          const owner = `${portEpoch}:${(message as any).rzn_bridge?.supervisor_boot_id ?? ''}`;
          if (agentOwner !== owner) stopAgentOwner();
          agentOwner = owner;
          void agentSessions.handle(brokerDispatchCommandName(message), {...message.data, ...message.payload},
            brokerMessageWatchdogMs(message), agentOwner, String(message.req_id ?? '')).then(answer, () =>
              answer({success:false, error_code:'session_lost', error_msg:'Open a new agent session'}));
          return;
        }
        if (typeof message.cmd === 'string' && message.cmd.startsWith('job_')) {
          const response = {cmd: message.cmd + '_response', req_id: message.req_id};
          const {requester, ...body} = message.payload ?? {};
          const send = (reply: object) => {
            if (nativePort === port) port.postMessage({...response, ...reply});
          };
          if (!localJobs || Object.hasOwn(body, 'type')) {
            send({success: false, error_code: 'invalid_job'});
            return;
          }
          void (async () => {
            if (message.cmd === 'job_submit' && !await fleet.localEnabled()) {
              return {type: 'job_error', code: 'local_jobs_disabled', message: 'Local jobs are disabled'};
            }
            if (nativePort !== port || portEpoch !== nativePortEpoch) throw new Error('disconnected');
            if (message.cmd === 'job_artifact_read') {
              return await localJobs.readArtifactChunk(requester, body.job_id, body.artifact_id, body.offset)
                ?? {type: 'job_error', code: 'artifact_not_found', message: 'Artifact not available'};
            }
            const bridge = message.rzn_bridge?.supervisor_bridge_id;
            if (typeof requester === 'string' && /^desktop:[0-9a-f]{64}$/.test(requester)
                && typeof bridge === 'string' && bridge) {
              // A single native port may serve multiple desktop pairings.
              localJobBridges.delete(requester);
              localJobBridges.set(requester, bridge);
              if (localJobBridges.size > 128) localJobBridges.delete(localJobBridges.keys().next().value!);
            }
            return localJobs(requester, {type: message.cmd, ...body});
          })().then(
            result => send({success: true, result}),
            () => send({success: false, error_code: 'invalid_job'}),
          );
          return;
        }
        if(message.cmd==='fleet_run_notice'){void handleFleetRunNotice(message.payload as any);return;}
        // One job at a time: a local run's step is refused while a server job holds the browser.
        const busy = fleet.gateLocalMessage(brokerDispatchCommandName(message), normalizeSessionId(resolveSessionId(message)), brokerMessageWatchdogMs(message));
        if (busy) {
          sendResponseToBroker({ req_id: message.req_id, task_id: message.task_id, success: false, error_code: busy.error_code, error_msg: busy.error_msg, result: { remaining_ms: busy.remaining_ms, job_id: busy.job_id } });
          return;
        }
        void dispatchBrokerMessageWithWatchdog(message, portEpoch);
      });
    }

    if (guardListener(port?.onDisconnect, 'nativePort.onDisconnect')) {
      port.onDisconnect.addListener(() => {
        // Firefox reports the reason on the port, not runtime.lastError (BFL-T-0055).
        handleNativePortDisconnect(port, portEpoch, chrome.runtime.lastError?.message ?? (port as any).error?.message);
      });
    }

    // Not connected yet: a missing host still yields a port. confirmNativeHost logs the connection
    // on the host's first message.
    console.log('Native port opened; waiting for the host');
    // A connection is not healthy until the first pong or stdout heartbeat.
    clearReconnectTimer();
    nativeConnectInFlight = false;
    startHeartbeat();
    // After this file has run to its end: the first connection opens before `fleet` exists.
    void Promise.resolve().then(readHelperStatus).catch(() => undefined);
  } catch (error) {
    console.error('Failed to connect to native host:', error);
    logError('Failed to connect to native host', { error: error });
    nativePort = null;
    nativeConnectInFlight = false;
    const reason = error instanceof Error ? error.message : String(error);
    if (isNativeHostUnavailableError(reason)) {
      nativeReconnectSlowMode = true;
    }
    // Schedule reconnect if initial connect fails
    scheduleReconnect();
  }
}

if (!RZN_STANDALONE_FIXTURE) installFleetNotificationClickHandler();

// Handle delta DOM messages for efficient updates
function handleDeltaMessage(message: BrokerMessage): void {
  if (message.action === 'dom_delta' || message.cmd === 'apply_dom_delta') {
    console.log('Received DOM delta message:', {
      cmd: message.cmd || message.action,
      req_id: message.req_id || message.task_id,
      dom_hash: message.dom_hash,
    });
    // Delta messages are informational and don't require immediate action
    // They are stored and passed through to the orchestrator
    if (nativePort) {
      const deltaResponse = {
        action: 'delta_received',
        task_id: message.task_id || message.req_id,
        success: true,
        dom_hash: message.dom_hash,
        timestamp: Date.now()
      };
      nativePort.postMessage(deltaResponse);
    }
  }
}

// Handle messages from broker
const sendResponseToBrokerRaw = sendResponseToBroker;
type BrokerCommandRegistration = {
  command: string;
  source: 'native_broker';
  dispatch: string;
};

const BROKER_COMMAND_REGISTRY = new Map<string, BrokerCommandRegistration>([
  'apply_dom_delta',
  'cdp_action',
  'detect_auto_list',
  'disable_debug',
  'dom_delta',
  'enable_debug',
  'eval_with_cdp',
  'execute_extraction_plan',
  'execute_step',
  'execute_workflow',
  'find_tabs',
  'get_active_tab',
  'get_ax_tree',
  'get_cdp_context',
  'get_dom_hash',
  'get_dom_snapshot',
  'get_interactive_elements',
  'observe',
  'ping',
  'process_dom',
  'send_to_tab',
  'session_close',
  'set_execution_tier',
  'set_flags',
].map((command) => [command, { command, source: 'native_broker', dispatch: command }]));

function getBrokerCommandRegistration(
  command: string | undefined,
  message: BrokerMessage
): BrokerCommandRegistration | undefined {
  if (!command) return undefined;
  const registered = BROKER_COMMAND_REGISTRY.get(command);
  if (registered) return registered;
  if (message.rzn && typeof message.cmd === 'string' && message.cmd === command) {
    return { command, source: 'native_broker', dispatch: command };
  }
  return undefined;
}

async function handleBrokerMessage(
  message: BrokerMessage,
  sessionId?: string,
  brokerLease: BrokerRequestLease | null = null
): Promise<void> {
  if (message.cmd === 'RZN_CANCEL_REQUEST') {
    const requestId = String(message.payload?.request_id || '');
    // An agent session sends its page steps under an ID of its own.
    const agentStep = agentSessions?.cancelRequest(requestId);
    const leases = [...activeBrokerLeasesForRequestId(requestId), ...(agentStep ? activeBrokerLeasesForRequestId(agentStep) : [])];
    for (const lease of leases) {
      cancelBrokerRequestLease(lease, String(message.payload?.reason || 'run cancelled'));
    }
    sendResponseToBrokerRaw({
      req_id: brokerRequestId(message),
      success: true,
      result: { cancelled: leases.length, request_id: requestId },
    });
    return;
  }
  assertBrokerLeaseCurrent(brokerLease, 'handleBrokerMessage start');
  if (brokerDispatchCommandName(message) === 'ping') {
    const requestId = message.req_id || message.task_id || 'unknown';
    const isOrchestratorFormat = !!message.task_id || !!message.action;
    const workflowSessionId = normalizeSessionId(sessionId || resolveSessionId(message));
    // Health checks must not wait for startup persistence. Identity is included once
    // the asynchronous browser-instance initialization has populated the memory cache.
    // The one exception is short: fleet_jobs comes from the stored device, read once per
    // worker, so the first ping after a restart already tells the supervisor.
    await Promise.race([Promise.all([fleet.ready, queueIdentityReady]), new Promise((resolve) => setTimeout(resolve, 250))]);
    sendResponseToBrokerRaw({
      req_id: isOrchestratorFormat ? undefined : requestId,
      task_id: isOrchestratorFormat ? requestId : undefined,
      success: true,
      result: {
        pong: true,
        source: message.payload?.source || 'extension_background',
        current_tab_id: workflowSessions.get(workflowSessionId)?.workflowTabId,
        extension_build_signature: RZN_BUILD_SIGNATURE,
        extension_target: RZN_EXTENSION_TARGET,
        bridge_contract_version: RZN_BRIDGE_PROTOCOL_LEVEL,
        extension_worker_boot_id: EXTENSION_WORKER_BOOT_ID,
        extension_queue_id: cachedQueueId,
        whole_jobs: localJobs ? WHOLE_JOBS_VERSION : undefined,
        ...extensionRuntimePingMetadata(),
        browser_instance_id: getCachedBrowserInstanceId(),
        supervisor_boot_id: message.rzn_bridge?.supervisor_boot_id || null,
        supervisor_bridge_id: message.rzn_bridge?.supervisor_bridge_id || null,
        supervisor_bridge_epoch: message.rzn_bridge?.supervisor_bridge_epoch ?? null,
        native_host_boot_id: message.rzn_bridge?.native_host_boot_id || lastNativeHostBootId,
        native_host_pid: message.rzn_bridge?.native_host_pid ?? lastNativeHostPid,
        native_host_connected: !!nativePort,
        native_connect_in_flight: nativeConnectInFlight,
        native_port_epoch: nativePortEpoch,
        last_native_port_disconnect_reason: lastNativePortDisconnectReason,
        last_native_host_stdout_heartbeat_ms: lastNativeHostStdoutHeartbeatMs,
        last_native_host_stdout_heartbeat_seq: lastNativeHostStdoutHeartbeatSeq,
        last_native_host_stdout_heartbeat_age_ms:
          lastNativeHostStdoutHeartbeatMs === null ? null : Date.now() - lastNativeHostStdoutHeartbeatMs,
        last_native_roundtrip_ping_ms: lastNativeRoundtripPingMs,
        last_native_roundtrip_ping_age_ms:
          lastNativeRoundtripPingMs === null ? null : Date.now() - lastNativeRoundtripPingMs,
        missed_native_roundtrip_pings: missedNativeHeartbeats,
        broker_active_request_count: brokerRequestLeasesById.size,
        last_broker_watchdog_timeout_ms: lastBrokerWatchdogTimeoutMs,
        last_broker_watchdog_request_id: lastBrokerWatchdogRequestId,
        last_broker_watchdog_session_id: lastBrokerWatchdogSessionId,
        last_broker_watchdog_quarantine_ms: lastBrokerWatchdogQuarantineMs,
        last_broker_watchdog_quarantine_session_id: lastBrokerWatchdogQuarantineSessionId,
        last_broker_watchdog_quarantine_reason: lastBrokerWatchdogQuarantineReason,
        broker_watchdog_quarantine_count: brokerWatchdogQuarantineCount,
        broker_watchdog_bridge_restart_count: brokerWatchdogBridgeRestartCount,
        capabilities: {
          content_keepalive_port: true,
          content_keepalive_port_name: CONTENT_KEEPALIVE_PORT_NAME,
          content_keepalive_interval_ms: CONTENT_KEEPALIVE_EXPECTED_INTERVAL_MS,
          native_keepalive_alarm: !!chrome.alarms?.create,
          native_host_stdout_heartbeat: true,
          native_roundtrip_ping_health: true,
          native_port_epoch_fencing: true,
          workflow_session_epoch_fencing: true,
          broker_watchdog: true,
          request_lease_cancellation: true,
          watchdog_queue_unblock: true,
          epoch_chain_identity: true,
          native_control_epoch_fencing: true,
          supervisor_bridge_response_fencing: true,
          health_beacon: true,
          auxiliary_path_lease_guards: true,
          control_plane_queue_bypass: true,
          watchdog_session_quarantine: true,
          port_scoped_disconnect_suppression: true,
          native_message_frame_cap: true,
          // Server jobs belong to the extension, signed in or not: a helper before WAS-T-0052
          // stops claiming for this browser when it reads this.
          claims_fleet_jobs: true,
          extension_account: true,
        },
        // Whether this browser takes them, for `rzn-browser fleet status`.
        fleet_jobs: fleet.jobsState(),
      },
    }, { lease: brokerLease });
    return;
  }
  await loadWorkflowSessionsFromStorage();
  assertBrokerLeaseCurrent(brokerLease, 'after workflow session load');
  const workflowSessionId = normalizeSessionId(sessionId || resolveSessionId(message));
  const inWorker = brokerLease?.nativePortEpoch === IN_WORKER_PORT_EPOCH;
  if (brokerDispatchCommandName(message) === 'session_open') {
    if (inWorker) {
      getWorkflowSessionState(workflowSessionId).inWorkerOpen = true;
      rememberFleetSession(message, workflowSessionId);
    }
    sendResponseToBrokerRaw({
      req_id: message.req_id,
      task_id: message.task_id,
      success: inWorker,
      ...(inWorker ? { result: { session_id: workflowSessionId } } : {
        error_code: 'UNKNOWN_COMMAND', error_msg: 'session_open is handled by the native supervisor',
      }),
    }, { lease: brokerLease });
    return;
  }
  if (inWorker && workflowSessionId.startsWith('ext-run-') && brokerDispatchCommandName(message) !== 'session_close'
      && !getWorkflowSessionState(workflowSessionId).inWorkerOpen) {
    sendResponseToBrokerRaw({
      req_id: message.req_id, task_id: message.task_id, success: false,
      error_code: 'SESSION_NOT_OPEN', error_msg: 'The browser runner session has already ended.',
    }, { lease: brokerLease });
    return;
  }
  rememberFleetSession(message, workflowSessionId);
  let workflowTabId = getWorkflowTabId(workflowSessionId);
  const requestedTabId = resolveRequestedTabId(message);
  const managedTab = brokerLease ? managedBrokerTabGuards.get(brokerLease) : undefined;
  const borrowedTab = inWorker && messageUsesExactTabRef(message);
  if (managedTab) {
    // The managed registry owns these tab IDs. Never persist them as a legacy
    // session binding or reattach to one after the registry loses authority.
    if (requestedTabId !== managedTab.tabId) {
      sendResponseToBrokerRaw({
        req_id: message.req_id, task_id: message.task_id, success: false,
        error_code: 'WORK_TAB_TARGET_NOT_APPROVED', error_msg: 'The request does not target the approved work tab.',
      }, { lease: brokerLease });
      return;
    }
    workflowTabId = managedTab.tabId;
  } else if (borrowedTab) {
    // An instance-scoped tab supplied by the caller is not owned by this run.
    workflowTabId = requestedTabId;
  } else if (requestedTabId !== undefined) {
    commitWorkflowTabIdForLease(
      brokerLease,
      (tabId) => {
        workflowTabId = tabId;
        setWorkflowTabId(workflowSessionId, tabId);
      },
      requestedTabId,
      'bind requested workflow tab'
    );
  }
  const setSessionWorkflowTabId = (tabId: number | undefined) => {
    if (managedTab && tabId !== managedTab.tabId) throw createMissingWorkflowTabError(workflowSessionId, 'owned tab changed');
    assertBrokerLeaseCurrent(brokerLease, 'before workflow tab id commit');
    workflowTabId = tabId;
    setWorkflowTabId(workflowSessionId, tabId);
    assertBrokerLeaseCurrent(brokerLease, 'after workflow tab id commit');
  };
  const sendResponseToBroker = (
    response: ExtensionResponse,
    options: {
      allowAfterWatchdog?: boolean;
      allowStalePortEpoch?: boolean;
      lease?: BrokerRequestLease | null;
    } = {}
  ) => {
    const lifecycle = retainedWorkflowTabLifecyclePayload(
      getWorkflowSessionState(workflowSessionId).tabLifecycle,
    );
    const enriched = lifecycle
      ? {
          ...(response as any),
          tab_lifecycle: lifecycle,
          result:
            response.result && typeof response.result === 'object'
              ? { ...(response.result as any), tab_lifecycle: lifecycle }
              : response.result,
        }
      : response;
    sendResponseToBrokerRaw(enriched as ExtensionResponse, {
      ...options,
      lease: options.lease ?? brokerLease,
    });
  };

  // Support both message formats
  const command = message.cmd || (message.action === 'perform_task' ? 'execute_workflow' : message.action);
  const requestId = message.req_id || message.task_id || 'unknown';
  const isOrchestratorFormat = !!message.task_id || !!message.action;

  const commandRegistration = getBrokerCommandRegistration(command, message);
  if (!commandRegistration) {
    sendResponseToBroker({
      req_id: isOrchestratorFormat ? undefined : requestId,
      task_id: isOrchestratorFormat ? requestId : undefined,
      success: false,
      error_code: 'UNKNOWN_COMMAND',
      error_msg: `Unknown broker command: ${command || '<missing>'}`,
    });
    return;
  }
  const registeredCommand = commandRegistration.dispatch;

  console.log('Handling broker message:', registeredCommand, 'req_id:', requestId, 'orchestrator format:', isOrchestratorFormat);
  console.log('Message has task:', !!message.task);
  console.log('Broker message summary:', {
    cmd: registeredCommand,
    req_id: requestId,
    has_task: !!message.task,
    task_step_count: Array.isArray(message.task?.steps) ? message.task.steps.length : undefined,
  });

  // Handle delta messages
  handleDeltaMessage(message);

  if (registeredCommand === 'session_close') {
    try {
      const result = await guardedBrokerSideEffect(
        brokerLease,
        'disposeWorkflowSession session_close',
        () => disposeWorkflowSession(
          workflowSessionId,
          message.payload?.keep_window === true,
          message.payload?.keep_tab === true,
        )
      );
      sendResponseToBroker({
        req_id: isOrchestratorFormat ? undefined : requestId,
        task_id: isOrchestratorFormat ? requestId : undefined,
        success: true,
        result: {
          session_id: workflowSessionId,
          tab_closed: result.closed,
          tab_retained: result.retained === true,
          tab_id: result.tabId,
        },
      });
    } catch (error: any) {
      console.error('session_close failed:', error);
      sendResponseToBroker({
        req_id: isOrchestratorFormat ? undefined : requestId,
        task_id: isOrchestratorFormat ? requestId : undefined,
        success: false,
        error_code: 'SESSION_CLOSE_ERROR',
        error_msg: error?.message || String(error),
      });
    }
    return;
  }

  // Break-glass: explicit, time-bounded CDP enablement (no CDP by default)
  if (registeredCommand === 'enable_debug') {
    try {
      const mode = (message.payload?.mode || 'enrichment').toString();
      const ttlMs = Math.max(1000, Number(message.payload?.ttl_ms ?? message.payload?.ttlMs ?? 120000));
      const mayUseCurrentTab =
        sessionMayUseActiveTab(workflowSessionId) || messageEnvelopeUsesCurrentTab(message);
      const tabId = await resolveSessionCommandTabId(
        workflowSessionId,
        workflowTabId,
        setSessionWorkflowTabId,
        'enable_debug',
        mayUseCurrentTab,
        brokerLease
      );

      const tab = await guardedBrokerSideEffect(
        brokerLease,
        'chrome.tabs.get enable_debug',
        () => chrome.tabs.get(tabId)
      );
      const url = tab.url || tab.pendingUrl || '';
      if (!/^https?:\/\//i.test(url)) {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'RESTRICTED_URL',
          error_msg: `Cannot enable CDP on restricted URL: ${url || 'unknown'}`,
        });
        return;
      }

      await guardedBrokerSideEffect(
        brokerLease,
        'CDP attach enable_debug',
        () => withCdpLock(tabId, async () => {
          await frameRouter.attachToTab(tabId);
          setCdpLeaseExpiration(tabId, Date.now() + ttlMs);
        })
      );

      sendResponseToBroker({
        req_id: requestId,
        success: true,
        result: { mode, ttl_ms: ttlMs, tab_id: tabId, expires_at_ms: leaseExpirations.get(tabId) },
        capabilities: await guardedBrokerSideEffect(
          brokerLease,
          'buildCapabilities enable_debug',
          () => buildCapabilities(tabId)
        ),
      } as any);
      return;
    } catch (error) {
      console.error('enable_debug error:', error);
      if (isMissingWorkflowTabError(error)) {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'NO_WORKFLOW_TAB',
          error_msg: error.message,
        });
        return;
      }
      sendResponseToBroker({
        req_id: requestId,
        success: false,
        error_code: 'ENABLE_DEBUG_ERROR',
        error_msg: (error as Error).message,
      });
      return;
    }
  }

  if (registeredCommand === 'disable_debug') {
    try {
      const mayUseCurrentTab =
        sessionMayUseActiveTab(workflowSessionId) || messageEnvelopeUsesCurrentTab(message);
      const tabId = await resolveSessionCommandTabId(
        workflowSessionId,
        workflowTabId,
        setSessionWorkflowTabId,
        'disable_debug',
        mayUseCurrentTab,
        brokerLease
      );

      await guardedBrokerSideEffect(
        brokerLease,
        'CDP detach disable_debug',
        () => withCdpLock(tabId, async () => {
          await forceDetachCDP(tabId);
        })
      );
      sendResponseToBroker({
        req_id: requestId,
        success: true,
        result: { tab_id: tabId, cdp_attached: false },
        capabilities: await guardedBrokerSideEffect(
          brokerLease,
          'buildCapabilities disable_debug',
          () => buildCapabilities(tabId)
        ),
      } as any);
      return;
    } catch (error) {
      console.error('disable_debug error:', error);
      if (isMissingWorkflowTabError(error)) {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'NO_WORKFLOW_TAB',
          error_msg: error.message,
        });
        return;
      }
      sendResponseToBroker({
        req_id: requestId,
        success: false,
        error_code: 'DISABLE_DEBUG_ERROR',
        error_msg: (error as Error).message,
      });
      return;
    }
  }

  // Map orchestrator actions to extension commands
  if (registeredCommand === 'execute_workflow' && message.task) {
    // Handle workflow execution from orchestrator
    logInfo('Routing to executeWorkflow', { hasTask: true });
    await executeWorkflow(message, requestId, isOrchestratorFormat, workflowSessionId, brokerLease);
  } else if (registeredCommand === 'execute_workflow' && !message.task) {
    // Log why we're not executing
    logError('execute_workflow command received but no task provided', {
      command,
      hasTask: false,
      messageKeys: Object.keys(message)
    });
    sendResponseToBroker({
      req_id: isOrchestratorFormat ? undefined : requestId,
      task_id: isOrchestratorFormat ? requestId : undefined,
      success: false,
      error_code: 'NO_TASK',
      error_msg: 'execute_workflow command received but no task object in message'
    });
  } else if (
    (registeredCommand === 'execute_step' || (registeredCommand === 'execute_workflow' && message.payload?.step)) &&
    message.payload?.step?.type === 'get_page_source'
  ) {
    try {
      const mayUseCurrentTab =
        sessionMayUseActiveTab(workflowSessionId) ||
        messageEnvelopeUsesCurrentTab(message) ||
        messageStepUsesCurrentTab(message);
      const tabId = await resolveSessionCommandTabId(
        workflowSessionId,
        workflowTabId,
        setSessionWorkflowTabId,
        'get_page_source',
        mayUseCurrentTab,
        brokerLease
      );
      const [result] = await guardedBrokerSideEffect(
        brokerLease,
        'chrome.scripting.executeScript get_page_source',
        () => chrome.scripting.executeScript({
          target: { tabId },
          func: () => document.documentElement.outerHTML
        })
      );

      sendResponseToBroker({
        req_id: isOrchestratorFormat ? undefined : requestId,
        task_id: isOrchestratorFormat ? requestId : undefined,
        success: true,
        result: {
          type: 'page_source',
          html: result.result
        }
      });
      return;
    } catch (error) {
      console.error('Error getting page source:', error);
      if (isMissingWorkflowTabError(error)) {
        sendResponseToBroker({
          req_id: isOrchestratorFormat ? undefined : requestId,
          task_id: isOrchestratorFormat ? requestId : undefined,
          success: false,
          error_code: 'NO_WORKFLOW_TAB',
          error_msg: error.message
        });
        return;
      }
      sendResponseToBroker({
        req_id: isOrchestratorFormat ? undefined : requestId,
        task_id: isOrchestratorFormat ? requestId : undefined,
        success: false,
        error_code: 'PAGE_SOURCE_ERROR',
        error_msg: (error as Error).message
      });
      return;
    }
  } else if (registeredCommand === 'eval_with_cdp') {
    try {
      const payload = message.payload || {};
      const mayUseCurrentTab =
        sessionMayUseActiveTab(workflowSessionId) || messageEnvelopeUsesCurrentTab(message);
      const { tabId, usedCurrentTab } = await resolveSessionCommandTab(
        workflowSessionId,
        workflowTabId,
        setSessionWorkflowTabId,
        'eval_with_cdp',
        mayUseCurrentTab,
        brokerLease
      );
      if (usedCurrentTab) {
        await guardedBrokerSideEffect(
          brokerLease,
          'waitForTabComplete eval_with_cdp active tab',
          () => waitForTabComplete(tabId, 15000).catch(() => {})
        );
      }

      const evalResponse = await guardedBrokerSideEffect(
        brokerLease,
        'runCdpEval eval_with_cdp',
        () => runCdpEval(undefined, {
          script: payload.script,
          args: payload.args,
          params: payload.params,
          return_value: payload.return_value,
          world: payload.world,
          timeout_ms: payload.timeout_ms,
          tabId,
        })
      );
      const tab = await guardedBrokerSideEffect(
        brokerLease,
        'chrome.tabs.get eval_with_cdp response',
        () => chrome.tabs.get(tabId)
      );
      sendResponseToBroker({
        req_id: isOrchestratorFormat ? undefined : requestId,
        task_id: isOrchestratorFormat ? requestId : undefined,
        success: true,
        result: {
          success: true,
          world: evalResponse.requested_world,
          execution_backend: evalResponse.execution_backend,
          result: evalResponse.result,
        },
        current_url: tab.url || '',
        current_tab_id: tabId,
      } as any);
      return;
    } catch (error: any) {
      if (isMissingWorkflowTabError(error)) {
        sendResponseToBroker({
          req_id: isOrchestratorFormat ? undefined : requestId,
          task_id: isOrchestratorFormat ? requestId : undefined,
          success: false,
          error_code: 'EVAL_ERROR',
          error_msg: error.message
        } as any);
        return;
      }
      sendResponseToBroker({
        req_id: isOrchestratorFormat ? undefined : requestId,
        task_id: isOrchestratorFormat ? requestId : undefined,
        success: false,
        error_code: 'EVAL_ERROR',
        error_msg: error?.message || String(error)
      } as any);
      return;
    }
  } else if (registeredCommand === 'execute_step' || (registeredCommand === 'execute_workflow' && message.payload?.step)) {
    // Forward to content script - create tab if needed
    try {
      assertBrokerLeaseCurrent(brokerLease, 'execute_step start');
      let tabId: number | undefined;
      const step = message.payload?.step;
      const stepType = typeof step?.type === 'string' ? step.type : '';
      if (__RZN_DOCUMENT_CAPTURE__) {
        const ids = { req_id: isOrchestratorFormat ? undefined : requestId, task_id: isOrchestratorFormat ? requestId : undefined };
        if (stepType === 'capture_responses' || step?.captured_responses === true) {
          sendResponseToBroker({ ...ids, success: false, error_code: 'CAPTURE_INCOMPLETE',
            error_msg: 'Early responses are unavailable before document approval. Only an approved post-grant fetch can be observed.' });
          return;
        }
        // Navigation is handled by the owned-tab registry before dispatch.
        // No legacy tab selection, content-script fallback or debugger path.
        if (!managedTab || requestedTabId === undefined ||
            !['wait_for_element', 'execute_javascript'].includes(stepType) || step.use_cdp_eval) {
          sendResponseToBroker({ ...ids, success: false, error_code: 'OWNED_DOCUMENT_REQUIRED',
            error_msg: 'Only reviewed reads on the current owned document are supported.' });
          return;
        }
        if (stepType === 'wait_for_element') {
          const reply = await guardedBrokerSideEffect(brokerLease, 'wait for approved document selector',
            () => waitInOwnedDocument(requestedTabId, managedTab, step))
            .then(() => ({ success: true, result: true }),
              (e: Error) => ({ success: false, error_code: 'DOCUMENT_WAIT_FAILED', error_msg: e.message }));
          sendResponseToBroker({ ...ids, ...reply });
          return;
        }
      }
      if (stepType === 'take_screenshot') {
        if ((managedTab && isolatedFixture) || (inWorker && workflowTabId === undefined)) {
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'SCREENSHOT_TARGET_NOT_APPROVED',
            error_msg: 'This runner requires an explicitly authorized, tab-scoped screenshot.',
          });
          return;
        }
      }
      const requiresExistingTab =
        stepType !== 'open_new_tab' &&
        stepType !== 'navigate_to_url' &&
        stepType !== 'capture_responses' &&
        stepType !== 'switch_to_tab' &&
        stepType !== 'close_current_tab';
      const prefersCurrentTab =
        messageEnvelopeUsesCurrentTab(message) || messageStepUsesCurrentTab(message);
      const mayUseCurrentTab =
        !fleetWindows.isFleetSession(workflowSessionId) &&
        sessionMayUseActiveTab(workflowSessionId, prefersCurrentTab);

      // First check if we have a stored workflow tab
      if (borrowedTab) {
        if (workflowTabId === undefined) throw createMissingWorkflowTabError(workflowSessionId, 'exact execute_step');
        tabId = await guardedBrokerSideEffect(brokerLease, 'chrome.tabs.get exact step target',
          () => liveTabOrDefer(workflowTabId, true, (id) => chrome.tabs.get(id)));
      } else if (workflowTabId !== undefined && requiresExistingTab) {
        try {
          const tab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.get existing workflow tab',
            () => chrome.tabs.get(workflowTabId)
          );
          if (tab) {
            tabId = workflowTabId;
            console.log(`Using existing workflow tab ID: ${tabId}`);
          } else {
            commitWorkflowTabIdForLease(
              brokerLease,
              setSessionWorkflowTabId,
              undefined,
              'clear missing workflow tab'
            );
          }
        } catch (e) {
          commitWorkflowTabIdForLease(
            brokerLease,
            setSessionWorkflowTabId,
            undefined,
            'clear inaccessible workflow tab'
          );
        }
      }

      // A managed job or a tab-scoped screenshot may not select an active tab
      // or create a provisional tab in place of its original target.
      if (workflowTabId === undefined && requiresExistingTab && (managedTab || (inWorker && stepType === 'take_screenshot'))) {
        throw createMissingWorkflowTabError(workflowSessionId, stepType || 'managed execute_step');
      }

      // If no workflow tab, either bind to the visible active tab or create a dedicated one.
      if (workflowTabId === undefined && requiresExistingTab) {
        if (mayUseCurrentTab) {
          console.log('Binding execute_step session to current active tab');
          tabId = await guardedBrokerSideEffect(
            brokerLease,
            'get active tab for execute_step',
            () => getActiveTabIdOrThrow('use_current_tab execute_step')
          );
          commitWorkflowTabIdForLease(
            brokerLease,
            setSessionWorkflowTabId,
            tabId,
            'bind active workflow tab'
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete active workflow tab',
            () => waitForTabComplete(tabId!, 15000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady active workflow tab',
            () => ensureContentReady(tabId!, 'contentScript.js', 8000).catch(() => {})
          );
        } else {
          console.log('Creating dedicated workflow tab');
          const newTab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.create dedicated workflow tab',
            () => createWorkflowTab(workflowSessionId, { url: 'https://www.example.com', active: true })
          );
          tabId = newTab.id!;
          commitWorkflowTabIdForLease(
            brokerLease,
            setSessionWorkflowTabId,
            tabId,
            'bind dedicated workflow tab'
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete dedicated workflow tab',
            () => waitForTabComplete(tabId!, 15000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady dedicated workflow tab',
            () => ensureContentReady(tabId!, 'contentScript.js', 8000).catch(() => {})
          );
        }
      } else if (!borrowedTab) {
        tabId = workflowTabId;
      }

      if (step?.type === 'open_new_tab') {
        try {
          const url =
            step.url && typeof step.url === 'string' && step.url.trim() !== ''
              ? step.url
              : 'about:blank';
          const shouldPrepareContent = isHttpNavigableUrl(url);

          const newTab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.create open_new_tab',
            () => createWorkflowTab(workflowSessionId, { url, active: true })
          );
          tabId = newTab.id!;
          commitWorkflowTabIdForLease(
            brokerLease,
            setSessionWorkflowTabId,
            tabId,
            'bind open_new_tab workflow tab'
          );

          if (shouldPrepareContent) {
            await guardedBrokerSideEffect(
              brokerLease,
              'waitForTabUrl open_new_tab',
              () => waitForTabUrl(tabId!, candidateUrl => isHttpNavigableUrl(candidateUrl), 15000).catch(() => {})
            );
            const openedTab = await guardedBrokerSideEffect(
              brokerLease,
              'chrome.tabs.get open_new_tab',
              () => chrome.tabs.get(tabId!).catch(() => undefined)
            );
            const openedUrl = getTabNavigationUrl(openedTab);
            if (isHttpNavigableUrl(openedUrl)) {
              await guardedBrokerSideEffect(
                brokerLease,
                'waitForTabComplete open_new_tab',
                () => waitForTabComplete(tabId!, 15000).catch(() => {})
              );
              await guardedBrokerSideEffect(
                brokerLease,
                'ensureContentReady open_new_tab',
                () => ensureContentReady(tabId!, 'contentScript.js', 8000).catch(() => {})
              );
            }
          }

          const openedTab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.get open_new_tab response',
            () => chrome.tabs.get(tabId!)
          );
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result: { tabId, tab_id: tabId, opened: true, url: openedTab.url || openedTab.pendingUrl || url },
            current_url: openedTab.url || openedTab.pendingUrl || url,
            current_tab_id: tabId,
          } as any);
          return;
        } catch (error: any) {
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'TAB_CREATE_ERROR',
            error_msg: error?.message || String(error),
          } as any);
          return;
        }
      }

      if (step?.type === 'capture_responses') { // Without a tab yet it starts on the tab navigate_to_url opens.
        const reply = await guardedBrokerSideEffect(brokerLease, 'capture_responses', async () => {
          if (managedTab && !managedTab.capture) throw Object.assign(new Error('The work tab does not authorize response capture.'), { code: 'CAPTURE_TARGET_LOST' });
          const liveTabId = await liveTabOrDefer(tabId, messageUsesExactTabRef(message), (id) => chrome.tabs.get(id));
          if (liveTabId === undefined && tabId !== undefined) {
            commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, undefined, 'clear missing capture tab');
          }
          return networkCapture.start(workflowSessionId, liveTabId, step as any, managedTab?.capture);
        })
          .then((result) => ({ success: true, result }), (error: any) => ({ success: false, error_code: error?.code || 'CAPTURE_ERROR', error_msg: error?.message || String(error) }));
        sendResponseToBroker({ req_id: isOrchestratorFormat ? undefined : requestId, task_id: isOrchestratorFormat ? requestId : undefined, ...reply } as any);
        return;
      }

      // Background-level navigation for `execute_step` to ensure we actually wait for page load.
      // The content-script `navigate_to_url` handler sets `window.location.href` and returns immediately,
      // which can cause follow-up steps (detect/extract) to run against the previous page.
      if (step?.type === 'navigate_to_url') {
        try {
          const url = (step.url && typeof step.url === 'string') ? step.url.trim() : '';
          if (!url) throw new Error('Missing URL for navigation');

          // A pending capture opens the tab blank, attaches, then navigates: the first responses are kept too.
          const capturePending = tabId === undefined && networkCapture.hasPending(workflowSessionId);
          const createdTab = tabId === undefined && !capturePending;
          if (tabId === undefined) {
            const newTab = await guardedBrokerSideEffect(
              brokerLease,
              'chrome.tabs.create navigate_to_url',
              () => createWorkflowTab(workflowSessionId, { url: capturePending ? 'about:blank' : url, active: true })
            );
            tabId = newTab.id!;
            commitWorkflowTabIdForLease(
              brokerLease,
              setSessionWorkflowTabId,
              tabId,
              'bind navigate_to_url workflow tab'
            );
            if (capturePending) {
              await guardedBrokerSideEffect(brokerLease, 'capture navigate_to_url', () => networkCapture.attachPending(workflowSessionId, tabId!));
            }
          }
          if (!createdTab) {
            if (typeof step.skip_if_url_contains === 'string') {
              const currentTab = await guardedBrokerSideEffect(
                brokerLease,
                'chrome.tabs.get navigate_to_url reuse check',
                () => chrome.tabs.get(tabId!),
              ).catch((error) => {
                throw messageUsesExactTabRef(message) ? exactTabMissingError(tabId!, error) : error;
              });
              const currentUrl = currentTab.url || currentTab.pendingUrl || '';
              const reuse = navigationReuseDisposition(
                currentUrl,
                step.skip_if_url_contains,
                currentTab.discarded,
              );
              if (reuse !== 'navigate') {
                if (reuse === 'wake_and_skip') {
                  await wakeDiscardedWorkflowTab(
                    tabId!,
                    brokerLease,
                    'reused navigate_to_url',
                    messageUsesExactTabRef(message),
                  );
                } else {
                  await guardedBrokerSideEffect(
                    brokerLease,
                    'ensureContentReady reused navigate_to_url',
                    () => ensureContentReady(tabId!, 'contentScript.js', 8000).catch(() => {}),
                  );
                }
                sendResponseToBroker({
                  req_id: isOrchestratorFormat ? undefined : requestId,
                  task_id: isOrchestratorFormat ? requestId : undefined,
                  success: true,
                  result: { skipped: true, reason: 'already_on_matching_url', url: currentUrl },
                  current_url: currentUrl,
                  current_tab_id: tabId,
                } as any);
                return;
              }
            }
            const navTimeoutMs = step.timeout_ms || step.timeoutMs || 15000;
            const inPage = await guardedBrokerSideEffect(
              brokerLease,
              'navigateInPage navigate_to_url',
              () => navigateInPage(tabId!, url, step.wait, navTimeoutMs)
            );
            if (!inPage) {
              await guardedBrokerSideEffect(
                brokerLease,
                'chrome.tabs.update navigate_to_url',
                () => chrome.tabs.update(tabId!, { url })
              );
              await guardedBrokerSideEffect(
                brokerLease,
                'waitForNavigation navigate_to_url',
                () => waitForNavigation(tabId!, step.wait, navTimeoutMs)
              );
            }
          }
          if (createdTab) {
            await guardedBrokerSideEffect(
              brokerLease,
              'waitForNavigation navigate_to_url',
              () => waitForNavigation(tabId!, step.wait, step.timeout_ms || step.timeoutMs || 15000)
            );
          }
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady navigate_to_url',
            () => ensureContentReady(tabId!, 'contentScript.js', 8000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'assertNoSiteChallenge navigate_to_url',
            () => assertNoSiteChallenge(tabId!)
          );

          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result: true,
            current_url: url,
            // The CLI site queue parks this tab for the next run of the site.
            current_tab_id: tabId,
          } as any);
          return;
        } catch (error: any) {
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: isExactTabMissingError(error)
              ? 'TAB_MISSING'
              : isSiteChallengeError(error) ? 'SITE_CHALLENGE' : 'NAVIGATION_ERROR',
            error_msg: error?.message || String(error)
          } as any);
          return;
        }
      }

      if (step?.type === 'get_current_url') {
        try {
          const tab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.get get_current_url',
            () => chrome.tabs.get(tabId!)
          );
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result: { url: tab.url || '' }
          } as any);
          return;
        } catch (error: any) {
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'GET_URL_ERROR',
            error_msg: error?.message || String(error)
          } as any);
          return;
        }
      }

      if (
        step?.type === 'execute_javascript' ||
        step?.type === 'eval_main_world' ||
        step?.type === 'eval_isolated_world'
      ) {
        try {
          const cdpFlag = shouldUseCdpEvalForStep(step);
          const serverJob = managedTab && !managedTab.localWorkflow;
          const packaged = serverJob ? await serverScript(step, managedTab.workflowId, cdpFlag) : undefined;
          const wantsCdpEval = !serverJob && cdpFlag;
          const evalRunner = (options: any) => wantsCdpEval
            ? runCdpEval(undefined, options, managedTab)
            : runScriptingEval(undefined, options, managedTab, packaged);
          // `captured_responses: true` hands the script what capture_responses kept.
          const params = step.captured_responses === true
            ? { ...(step.params ?? {}), captured_responses: await networkCapture.read(workflowSessionId) }
            : step.params;
          const evalResponse = await guardedBrokerSideEffect(
            brokerLease,
            `execute ${wantsCdpEval ? 'CDP' : 'scripting'} eval`,
            () => evalRunner({
              script: step.script,
              args: step.args,
              params,
              return_value: step.return_value,
              timeout_ms: step.timeout_ms ?? step.timeoutMs,
              world:
                step.type === 'eval_main_world'
                  ? 'main'
                  : step.type === 'eval_isolated_world'
                    ? 'isolated'
                    : step.world,
              tabId,
            })
          );
          const tab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.get after eval',
            () => chrome.tabs.get(tabId!)
          );
          // Managed tabs are never bound to the legacy session. Preserve the
          // caller's root-selector metadata from the exact tab we just read.
          const tabLifecycle = (managedTab ? managedTab.localWorkflow : borrowedTab) ? retainedWorkflowTabLifecyclePayload(
            updateRetainedWorkflowTabState(undefined, {frozen: (tab as any).frozen, discarded: tab.discarded}),
          ) : undefined;
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result: {
              success: true,
              world: evalResponse.requested_world,
              execution_backend: evalResponse.execution_backend,
              ...(tabLifecycle ? {tab_lifecycle: tabLifecycle} : {}),
              result: evalResponse.result,
            },
            current_url: tab.url || '',
            current_tab_id: tabId,
          } as any);
          return;
        } catch (error: any) {
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: error?.code === 'CAPTURE_NOT_STARTED' ? 'CAPTURE_NOT_STARTED' : 'EVAL_ERROR',
            error_msg: error?.message || String(error)
          } as any);
          return;
        }
      }

      if (step?.type === 'switch_to_tab') {
        try {
          const tabIdentifier = (step as any).tab_identifier;
          let targetTabId: number | undefined;

          if (typeof tabIdentifier === 'number' && Number.isFinite(tabIdentifier)) {
            targetTabId = tabIdentifier;
          } else if (typeof tabIdentifier === 'string') {
            const raw = tabIdentifier.trim().toLowerCase();
            if (raw === 'workflow' || raw === 'current_workflow') {
              targetTabId = workflowTabId;
            } else {
              const n = parseInt(tabIdentifier, 10);
              if (Number.isFinite(n)) targetTabId = n;
            }
          }

          if (targetTabId === undefined) {
            throw new Error(`Invalid tab_identifier: ${String(tabIdentifier)}`);
          }
          if (borrowedTab && targetTabId !== workflowTabId) {
            throw new Error('A step cannot switch away from its exact tab reference.');
          }

          // Validate tab exists
          await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.get switch_to_tab',
            () => chrome.tabs.get(targetTabId!)
          );

          await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.update switch_to_tab',
            () => chrome.tabs.update(targetTabId!, { active: true })
          );
          if (!borrowedTab) {
            commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, targetTabId, 'bind switch_to_tab workflow tab');
          }

          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete switch_to_tab',
            () => waitForTabComplete(targetTabId!, 15000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady switch_to_tab',
            () => ensureContentReady(targetTabId!, 'contentScript.js', 8000).catch(() => {})
          );

          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result: { tabId: targetTabId, switched: true }
          } as any);
          return;
        } catch (error: any) {
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'TAB_SWITCH_ERROR',
            error_msg: error?.message || String(error)
          } as any);
          return;
        }
      }

      if (step?.type === 'close_current_tab') {
        try {
          const tabIdentifier = (step as any).tab_identifier;
          const maybeTabId =
            (typeof tabIdentifier === 'number' ? tabIdentifier : undefined) ??
            workflowTabId ??
            (typeof (message as any)?.data?.current_tab_id === 'number'
              ? (message as any).data.current_tab_id
              : undefined);

          if (maybeTabId === undefined) {
            sendResponseToBroker({
              req_id: isOrchestratorFormat ? undefined : requestId,
              task_id: isOrchestratorFormat ? requestId : undefined,
              success: true,
              result: { closed: false, reason: 'no_tab_id_available' },
            } as any);
            return;
          }
          if (borrowedTab && maybeTabId !== workflowTabId) {
            throw new Error('A step cannot close a tab other than its exact tab reference.');
          }

          const closeResult = await closeExactWorkflowTab(maybeTabId, (targetTabId) =>
            guardedBrokerSideEffect(
              brokerLease,
              'chrome.tabs.remove close_current_tab',
              () => chrome.tabs.remove(targetTabId),
            )
          );

          if (getWorkflowTabId(workflowSessionId) === maybeTabId) {
            commitWorkflowTabIdForLease(
              brokerLease,
              setSessionWorkflowTabId,
              undefined,
              'clear closed workflow tab'
            );
          }

          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result: {
              tabId: maybeTabId,
              closed: closeResult.closed,
              already_missing: closeResult.alreadyMissing,
            },
          } as any);
          return;
        } catch (error: any) {
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'TAB_CLOSE_ERROR',
            error_msg: error?.message || String(error),
          } as any);
          return;
        }
      }

      if (tabId === undefined) {
        throw new Error(buildMissingWorkflowTabError(workflowSessionId, stepType || 'execute_step'));
      }

      if (step?.type === 'wait_for_navigation') {
        try {
          const urlPatternRaw = (step as any).url_pattern;
          const urlPattern =
            typeof urlPatternRaw === 'string' && urlPatternRaw.trim() ? urlPatternRaw.trim() : undefined;
          const timeoutMs = (step as any).timeout_ms || (step as any).timeoutMs || 30000;

          const url = await guardedBrokerSideEffect(
            brokerLease,
            'waitForNavigationOrUrlMatch',
            () => waitForNavigationOrUrlMatch(tabId, urlPattern, timeoutMs)
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'assertNoSiteChallenge wait_for_navigation',
            () => assertNoSiteChallenge(tabId)
          );

          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result: { url, url_pattern: urlPattern || null }
          } as any);
          return;
        } catch (error: any) {
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: isSiteChallengeError(error) ? 'SITE_CHALLENGE' : 'WAIT_NAVIGATION_ERROR',
            error_msg: error?.message || String(error)
          } as any);
          return;
        }
      }

      if (step?.type === 'wait_for_network_idle') {
        try {
          const idleTimeMs = Number((step as any).idle_time_ms ?? 500);
          const maxWaitMs = Number((step as any).max_wait_ms ?? 30000);
          const idle = Number.isFinite(idleTimeMs) ? Math.max(0, Math.round(idleTimeMs)) : 500;
          const maxWait = Number.isFinite(maxWaitMs) ? Math.max(0, Math.round(maxWaitMs)) : 30000;

          const start = Date.now();
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete wait_for_network_idle',
            () => waitForTabComplete(tabId, maxWait).catch(() => {})
          );
          const spent = Date.now() - start;
          const remaining = Math.max(0, maxWait - spent);
          await guardedBrokerSideEffect(
            brokerLease,
            'idle delay wait_for_network_idle',
            () => new Promise(r => setTimeout(r, Math.min(idle, remaining)))
          );

          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result: { idle_time_ms: idle, max_wait_ms: maxWait, waited_ms: Date.now() - start }
          } as any);
          return;
        } catch (error: any) {
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'WAIT_NETWORK_IDLE_ERROR',
            error_msg: error?.message || String(error)
          } as any);
          return;
        }
      }

      if (step?.type === 'type_text' && (step as any).use_cdp === true) {
        try {
          const result = await guardedBrokerSideEffect(
            brokerLease,
            'executeDirectTypeTextStep',
            () => executeDirectTypeTextStep(tabId, step, brokerLease)
          );
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result
          } as any);
          return;
        } catch (error: any) {
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'TYPE_TEXT_ERROR',
            error_msg: error?.message || String(error)
          } as any);
          return;
        }
      }

      if (step?.type === 'upload_file') {
        try {
          const { handleUploadFile } = await import('./actions/upload_file');
          const result = await guardedBrokerSideEffect(
            brokerLease,
            'upload_file CDP action',
            () => withCdpLock(tabId, async () =>
              handleUploadFile({ ...(step as any), tabId })
            )
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'forceDetachCDP upload_file',
            () => forceDetachCDP(tabId).catch(() => {
              console.warn(`Failed to detach CDP from tab ${tabId} after upload_file`);
            })
          );
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result
          } as any);
          return;
        } catch (error: any) {
          await forceDetachCDP(tabId).catch(() => {
            console.warn(`Failed to detach CDP from tab ${tabId} after upload_file error`);
          });
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'UPLOAD_FILE_ERROR',
            error_msg: error?.message || String(error)
          } as any);
          return;
        }
      }

      if (step?.type === 'take_screenshot') {
        try {
          let dataUrl = await guardedBrokerSideEffect(
            brokerLease,
            'captureScreenshotForTab',
            () => captureScreenshotForTab(tabId, {
              exactViewport: inWorker,
              format: (step as any).format,
              quality: (step as any).quality,
              selector: (step as any).selector,
              fullPage: (step as any).full_page,
            })
          );

          const wantAnnotate = (step as any).annotate === true;
          let annotations: ScreenshotAnnotationRect[] | undefined;
          let annotateError: string | undefined;
          if (wantAnnotate) {
            try {
              const maxLabels = clampAnnotateMaxLabels((step as any).annotate_max_labels);
              const maxElements = clampAnnotateMaxElements((step as any).annotate_max_elements);

              await guardedBrokerSideEffect(
                brokerLease,
                'waitForTabComplete screenshot annotate',
                () => waitForTabComplete(tabId, 15000).catch(() => {})
              );
              await guardedBrokerSideEffect(
                brokerLease,
                'ensureContentReady screenshot annotate',
                () => ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {})
              );

              const domResp: any = await guardedBrokerSideEffect(
                brokerLease,
                'sendMessageTopFrameWithRetry screenshot annotate',
                () => sendMessageTopFrameWithRetry(
                  tabId,
                  {
                    cmd: 'get_dom_snapshot',
                    req_id: `${requestId}-dom`,
                    lease_id: brokerLease?.leaseId,
                    payload: { options: { maxElements, highlightElements: false } },
                  },
                  { attempts: 2, timeoutMs: 8000, signal: brokerLease?.abortController.signal }
                )
              );
              const domSnapshot = domResp?.dom_snapshot;

              const collected = collectAnnotationRectsFromSnapshot(domSnapshot, maxLabels);
              annotations = collected.rects;
              if (annotations.length > 0) {
                dataUrl = await annotateScreenshotDataUrl(
                  dataUrl,
                  annotations,
                  collected.viewport,
                  normalizeScreenshotFormat((step as any).format),
                  (step as any).quality
                );
              } else {
                annotateError = 'no_spatial_info_in_snapshot';
              }
            } catch (e: any) {
              annotateError = e?.message || String(e);
            }
          }

          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result: {
              type: 'screenshot',
              format: normalizeScreenshotFormat((step as any).format),
              full_page: !!(step as any).full_page,
              data_url: dataUrl,
              annotated: wantAnnotate && !annotateError,
              annotations: annotations?.map(a => ({ ref: a.ref, idx: a.idx, bbox: { x: a.x, y: a.y, width: a.width, height: a.height } })),
              annotate_error: annotateError,
            }
          } as any);
          return;
        } catch (error: any) {
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'SCREENSHOT_ERROR',
            error_msg: error?.message || String(error)
          } as any);
          return;
        }
      }

      // Break-glass: trusted click via CDP when explicitly requested.
      // Some sites ignore synthetic DOM clicks (isTrusted=false). When a workflow sets
      // `use_cdp: true` on a click_element step, perform the click here in the background
      // using chrome.debugger + Input.dispatchMouseEvent.
      if (step?.type === 'click_element' && (step as any).use_cdp === true) {
        try {
          console.log('[RZN] use_cdp click_element: begin', { selector: (step as any).selector });
          const { handleClickElement } = await import('./actions/click_element');
          const result = await guardedBrokerSideEffect(
            brokerLease,
            'click_element CDP action',
            () => withCdpLock(tabId, async () =>
              handleClickElement({ ...(step as any), tabId })
            )
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'forceDetachCDP CDP click',
            () => forceDetachCDP(tabId).catch(() => {
              console.warn(`Failed to detach CDP from tab ${tabId} after CDP click`);
            })
          );
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: true,
            result
          } as any);
          return;
        } catch (error: any) {
          console.warn('[RZN] use_cdp click_element: failed', { error: error?.message || String(error) });
          await forceDetachCDP(tabId).catch(() => {
            console.warn(`Failed to detach CDP from tab ${tabId} after CDP click error`);
          });
          sendResponseToBroker({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'CDP_CLICK_ERROR',
            error_msg: error?.message || String(error),
          } as any);
          return;
        }
      }

      // Managed steps target the verified document, including after a tab reload.
      try {
        if (!managedTab) {
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady content-script dispatch',
            () => ensureContentReady(tabId, 'contentScript.js', 8000)
          );
        }
        const stepMessage = attachBrokerLeaseToMessage(message, brokerLease);
        const response = await guardedBrokerSideEffect(
          brokerLease,
          'sendMessageTopFrameWithRetry content-script dispatch',
          () => managedTab
            ? withMessageTimeout(chrome.tabs.sendMessage(tabId, withContentScriptCommand(stepMessage), {
                frameId: 0, documentId: managedTab.documentId,
              }), messageTimeoutForStep(step), 'managed content script message')
            : sendMessageTopFrameWithRetry(tabId, stepMessage, {
                attempts: 3,
                timeoutMs: messageTimeoutForStep(step),
                signal: brokerLease?.abortController.signal,
              }),
        );
        sendResponseToBroker(response, { lease: brokerLease });
      } catch (error: any) {
        if (brokerLease?.cancelled) return;
        const log = isContentScriptDisconnectError(error) ? console.warn : console.error;
        log('Failed to send message to content script:', error);
        sendResponseToBroker({
          req_id: isOrchestratorFormat ? undefined : requestId,
          task_id: isOrchestratorFormat ? requestId : undefined,
          success: false,
          error_code: 'CONTENT_SCRIPT_ERROR',
          error_msg: error?.message || String(error)
        });
      }
    } catch (error) {
      if (brokerLease?.cancelled) return;
      console.error('Error forwarding to content script:', error);
      sendResponseToBroker({
        req_id: isOrchestratorFormat ? undefined : requestId,
        task_id: isOrchestratorFormat ? requestId : undefined,
        success: false,
        error_code: borrowedTab && isExactTabMissingError(error) ? 'TAB_MISSING' : 'CONTENT_SCRIPT_ERROR',
        error_msg: (error as Error).message
      });
    }
  } else if (registeredCommand === 'get_dom_snapshot' || registeredCommand === 'get_dom_hash' || registeredCommand === 'process_dom' || registeredCommand === 'detect_auto_list' || registeredCommand === 'execute_extraction_plan' ||
             (registeredCommand === 'execute_step' && message.payload?.step?.type === 'get_dom_snapshot')) {
    // Forward to content script for DOM processing - use workflow tab if available
    try {
      let tabId: number;
      const mustHaveTab = inWorker || !!managedTab;
      if (mustHaveTab && workflowTabId === undefined) {
        throw createMissingWorkflowTabError(workflowSessionId, 'snapshot');
      }
      const mayUseCurrentTab =
        sessionMayUseActiveTab(workflowSessionId) ||
        messageEnvelopeUsesCurrentTab(message) ||
        messageStepUsesCurrentTab(message);

      // First check if we have a stored workflow tab
      if (workflowTabId !== undefined) {
        try {
          const tab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.get DOM processing workflow tab',
            () => chrome.tabs.get(workflowTabId!)
          );
          if (tab) {
            tabId = workflowTabId;
            console.log(`Using workflow tab for DOM processing: ${tabId}`);
          } else {
            if (mustHaveTab) throw createMissingWorkflowTabError(workflowSessionId, 'snapshot');
            commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, undefined, 'clear missing DOM workflow tab');
          }
        } catch (e) {
          if (mustHaveTab) throw borrowedTab ? exactTabMissingError(workflowTabId, e) : e;
          commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, undefined, 'clear inaccessible DOM workflow tab');
        }
      }

      // If no workflow tab, either bind to the visible active tab or create a dedicated one.
      if (workflowTabId === undefined) {
        if (mayUseCurrentTab) {
          tabId = await guardedBrokerSideEffect(
            brokerLease,
            'get active tab for DOM processing',
            () => getActiveTabIdOrThrow('dom processing')
          );
          commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, tabId, 'bind DOM workflow tab');
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete DOM processing',
            () => waitForTabComplete(tabId, 15000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady DOM processing',
            () => ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {})
          );
        } else {
          const newTab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.create DOM processing',
            () => chrome.tabs.create({ url: 'https://www.example.com', active: true })
          );
          tabId = newTab.id!;
          commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, tabId, 'bind DOM workflow tab');
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete DOM processing',
            () => waitForTabComplete(tabId, 15000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady DOM processing',
            () => ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {})
          );
        }
      } else {
        tabId = workflowTabId;
      }

      const targetTab = await guardedBrokerSideEffect(
        brokerLease,
        'chrome.tabs.get DOM request target',
        () => chrome.tabs.get(tabId).catch((error) => {
          throw borrowedTab ? exactTabMissingError(tabId, error) : error;
        })
      );
      const targetUrl = tabContentTargetUrl(targetTab);
      if (!isContentScriptTargetUrl(targetUrl)) {
        sendResponseToBroker({
          req_id: isOrchestratorFormat ? undefined : requestId,
          task_id: isOrchestratorFormat ? requestId : undefined,
          success: false,
          error_code: 'INVALID_PAGE',
          error_msg: invalidContentScriptTargetMessage(targetUrl, 'inspect DOM'),
          current_url: targetUrl,
        });
        return;
      }

      if (!managedTab) {
        await guardedBrokerSideEffect(
          brokerLease,
          'ensureContentReady DOM request',
          () => ensureContentReady(tabId, 'contentScript.js', 8000)
        );
      }

      // Target the top-level frame to avoid iframe snapshots (e.g., YouTube embeds)
      const domMessage = attachBrokerLeaseToMessage(message, brokerLease);
      const response = await guardedBrokerSideEffect(
        brokerLease,
        'sendMessageTopFrameWithRetry DOM request',
        () => managedTab
          ? withMessageTimeout(chrome.tabs.sendMessage(tabId, withContentScriptCommand(domMessage), {
              frameId: 0, documentId: managedTab.documentId,
            }), 5000, 'managed DOM request')
          : sendMessageTopFrameWithRetry(tabId, domMessage, {
              attempts: 3,
              timeoutMs: 8000,
              signal: brokerLease?.abortController.signal,
            })
      );
      // process_dom may omit correlation. Bind every reply to the worker's
      // original request and target, never to identifiers supplied by the page.
      response.req_id = isOrchestratorFormat ? undefined : requestId;
      response.task_id = isOrchestratorFormat ? requestId : undefined;
      response.current_tab_id = tabId;
      if (!managedTab) {
        try {
          (response as any).capabilities = await guardedBrokerSideEffect(
            brokerLease,
            'buildCapabilities DOM request',
            () => buildCapabilities(tabId)
          );
        } catch {
          // Non-fatal; capabilities are best-effort.
        }
      }
      sendResponseToBroker(response);
    } catch (error) {
      if (brokerLease?.cancelled) return;
      if (isContentScriptDisconnectError(error)) {
        const errorMessage = (error as Error)?.message || String(error);
        console.warn(`DOM request could not reach content script: ${errorMessage}`);
        sendResponseToBroker({
          req_id: isOrchestratorFormat ? undefined : requestId,
          task_id: isOrchestratorFormat ? requestId : undefined,
          success: false,
          error_code: 'CONTENT_SCRIPT_ERROR',
          error_msg: errorMessage
        });
        return;
      }

      console.error('Error processing DOM request:', error);
      sendResponseToBroker({
        req_id: isOrchestratorFormat ? undefined : requestId,
        task_id: isOrchestratorFormat ? requestId : undefined,
        success: false,
        error_code: borrowedTab && isExactTabMissingError(error) ? 'TAB_MISSING'
          : (inWorker || managedTab) && isMissingWorkflowTabError(error) ? 'NO_WORKFLOW_TAB' : 'DOM_PROCESSING_ERROR',
        error_msg: (error as Error).message
      });
    }
  } else if (registeredCommand === 'observe') {
    // Observe candidates (selectors) with caching keyed by hostname + instruction + scope + dom_hash
    try {
      let tabId: number;
      const mayUseCurrentTab =
        sessionMayUseActiveTab(workflowSessionId) || messageEnvelopeUsesCurrentTab(message);
      if (workflowTabId !== undefined) {
        try {
          const tab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.get observe workflow tab',
            () => chrome.tabs.get(workflowTabId!)
          );
          if (tab) {
            tabId = workflowTabId;
          } else {
            commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, undefined, 'clear missing observe workflow tab');
          }
        } catch {
          commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, undefined, 'clear inaccessible observe workflow tab');
        }
      }
      if (workflowTabId === undefined) {
        if (mayUseCurrentTab) {
          tabId = await guardedBrokerSideEffect(
            brokerLease,
            'get active tab for observe',
            () => getActiveTabIdOrThrow('observe')
          );
          commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, tabId, 'bind observe workflow tab');
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete observe',
            () => waitForTabComplete(tabId, 15000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady observe',
            () => ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {})
          );
        } else {
          const newTab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.create observe',
            () => chrome.tabs.create({ url: 'https://www.example.com', active: true })
          );
          tabId = newTab.id!;
          commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, tabId, 'bind observe workflow tab');
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete observe',
            () => waitForTabComplete(tabId, 15000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady observe',
            () => ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {})
          );
        }
      } else {
        tabId = workflowTabId!;
      }

      await guardedBrokerSideEffect(
        brokerLease,
        'ensureContentReady observe request',
        () => ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {})
      );

      const tab = await guardedBrokerSideEffect(
        brokerLease,
        'chrome.tabs.get observe current tab',
        () => chrome.tabs.get(tabId)
      );
      const hostname = tab.url ? new URL(tab.url).hostname : 'unknown';

      // Get dom hash first
      let domHashResp: any;
      try {
        domHashResp = await guardedBrokerSideEffect(
          brokerLease,
          'sendMessageTopFrame observe get_dom_hash',
          () => sendMessageTopFrame(tabId, attachBrokerLeaseToMessage(
            { cmd: 'get_dom_hash', req_id: `${requestId}-hash` },
            brokerLease
          ))
        );
      } catch (e) {
        domHashResp = { success: false };
      }
      const dom_hash = domHashResp?.hash || 'nohash';
      const instr = (message.payload?.instruction || message.payload?.query || '').toString();
      const scopeSel = (message.payload?.scope_selector || '').toString();
      const instrHash = simpleHash(instr);
      const cacheKey = `${hostname}|${instrHash}|${scopeSel}|${dom_hash}`;

      // Cache hit?
      const entry = observeCache.get(cacheKey);
      const now = Date.now();
      if (entry && (now - entry.ts) < OBSERVE_TTL_MS) {
        sendResponseToBroker({
          req_id: requestId,
          success: true,
          result: { candidates: entry.candidates, cached: true, dom_hash },
        } as any);
        return;
      }

      // Forward as execute_step to content script handler
      const step = {
        type: 'observe',
        instruction: message.payload?.instruction,
        scope_selector: message.payload?.scope_selector,
        max_items: message.payload?.max_items ?? 10,
      };

      let response: any;
      try {
        response = await guardedBrokerSideEffect(
          brokerLease,
          'sendMessageTopFrame observe execute_step',
          () => sendMessageTopFrame(tabId, attachBrokerLeaseToMessage(
            { cmd: 'execute_step', req_id: requestId, payload: { step } },
            brokerLease
          ))
        );
      } catch (e: any) {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'CONTENT_SCRIPT_ERROR',
          error_msg: e?.message || String(e)
        });
        return;
      }

      if (response?.success && response?.result?.candidates) {
        for (const [key, cached] of observeCache) {
          if ((now - cached.ts) >= OBSERVE_TTL_MS) observeCache.delete(key);
        }
        while (observeCache.size >= OBSERVE_CACHE_MAX_ENTRIES) {
          observeCache.delete(observeCache.keys().next().value!);
        }
        observeCache.set(cacheKey, { ts: now, dom_hash, candidates: response.result.candidates });
      }

      sendResponseToBroker(response);
    } catch (error) {
      console.error('Error handling observe request:', error);
      sendResponseToBroker({
        req_id: requestId,
        success: false,
        error_code: 'OBSERVE_ERROR',
        error_msg: (error as Error).message
      });
    }
  } else if (registeredCommand === 'find_tabs') {
    const wanted = typeof message.payload?.url === 'string' ? message.payload.url : '';
    try {
      const tabs = matchTabs(await chrome.tabs.query({}), wanted, await ensureBrowserInstanceId());
      sendResponseToBroker({ req_id: requestId, success: true, result: { url: wanted, tabs } } as any);
    } catch (error: any) {
      sendResponseToBroker({ req_id: requestId, success: false, error_code: 'FIND_TABS_ERROR', error_msg: error?.message || String(error) } as any);
    }
  } else if (registeredCommand === 'get_active_tab') {
    // Handle get active tab request
    try {
      const tab = await getActiveBrowserTab();
      if (tab?.id !== undefined) {
        sendResponseToBroker({
          req_id: requestId,
          success: true,
          tabId: tab.id,
          url: tab.url,
          title: tab.title
        });
      } else {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'NO_ACTIVE_TAB',
          error_msg: 'No active tab found'
        });
      }
    } catch (error) {
      console.error('Error getting active tab:', error);
      sendResponseToBroker({
        req_id: requestId,
        success: false,
        error_code: 'TAB_ERROR',
        error_msg: (error as Error).message
      });
    }
  } else if (registeredCommand === 'send_to_tab') {
    // Handle sending message to specific tab
    try {
      const tabId = message.tab_id || message.tabId;
      const tabMessage = message.message;

      if (!tabId || !tabMessage) {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'INVALID_REQUEST',
          error_msg: 'Missing tab_id or message'
        });
        return;
      }

      const response = await guardedBrokerSideEffect(
        brokerLease,
        'sendMessageTopFrame send_to_tab',
        () => sendMessageTopFrame(tabId, attachBrokerLeaseToMessage(tabMessage, brokerLease))
      );
      sendResponseToBroker({
        req_id: requestId,
        success: true,
        ...response
      });
    } catch (error) {
      console.error('Error sending to tab:', error);
      sendResponseToBroker({
        req_id: requestId,
        success: false,
        error_code: 'TAB_MESSAGE_ERROR',
        error_msg: (error as Error).message
      });
    }
  } else if (registeredCommand === 'cdp_action') {
    // Handle CDP-enhanced actions with new frameRouter
    try {
      let tabId: number;
      const mayUseCurrentTab =
        sessionMayUseActiveTab(workflowSessionId) || messageEnvelopeUsesCurrentTab(message);

      // Get tab ID
      if (workflowTabId !== undefined) {
        tabId = workflowTabId;
      } else {
        // Either bind to the current active tab or ensure a dedicated workflow tab exists.
        if (mayUseCurrentTab) {
          tabId = await guardedBrokerSideEffect(
            brokerLease,
            'get active tab for cdp_action',
            () => getActiveTabIdOrThrow('cdp_action')
          );
          commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, tabId, 'bind cdp_action workflow tab');
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete cdp_action',
            () => waitForTabComplete(tabId, 15000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady cdp_action',
            () => ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {})
          );
        } else {
          const newTab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.create cdp_action',
            () => chrome.tabs.create({ url: 'https://www.example.com', active: true })
          );
          tabId = newTab.id!;
          commitWorkflowTabIdForLease(brokerLease, setSessionWorkflowTabId, tabId, 'bind cdp_action workflow tab');
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete cdp_action',
            () => waitForTabComplete(tabId, 15000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady cdp_action',
            () => ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {})
          );
        }
      }

      if (!(await guardedBrokerSideEffect(
        brokerLease,
        'isCDPEnabledForTab cdp_action',
        () => isCDPEnabledForTab(tabId)
      ))) {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'CDP_DISABLED',
          error_msg: 'CDP is disabled for this tab/domain (enable flags.cdpEnable to use CDP actions)'
        });
        return;
      }

      // Use CDP integration with lease-managed sessions
      const result = await guardedBrokerSideEffect(brokerLease, 'CDP cdp_action', () => withCdpLock(tabId, async () => {
        await frameRouter.attachToTab(tabId);
        await extendCDPLease(tabId);
        const cleanupAbort = onBrokerLeaseAbort(brokerLease, () => forceDetachCDP(tabId));
        try {
          return await cdpIntegration.executeAction(tabId, message.payload);
        } finally {
          cleanupAbort();
          await forceDetachCDP(tabId).catch(() => {
            console.warn(`Failed to detach CDP from tab ${tabId} after cdp_action`);
          });
        }
      }));

      sendResponseToBroker({
        req_id: requestId,
        success: result.success,
        result: result.data,
        error_code: result.error ? 'CDP_ACTION_FAILED' : undefined,
        error_msg: result.error
      });
    } catch (error) {
      console.error('CDP action error:', error);
      sendResponseToBroker({
        req_id: requestId,
        success: false,
        error_code: 'CDP_ACTION_ERROR',
        error_msg: (error as Error).message
      });
    }
  } else if (registeredCommand === 'get_ax_tree') {
    const response = await getAxTreeForSession(
      message,
      workflowSessionId,
      workflowTabId,
      setSessionWorkflowTabId,
      brokerLease
    );
    sendResponseToBroker({
      req_id: requestId,
      success: response.success,
      error_code: response.error_code,
      error_msg: response.error,
      result: response.success
        ? {
            text: response.text,
            id_url_map: response.id_url_map,
            count: response.count,
          }
        : undefined,
      text: response.success ? response.text : undefined,
      id_url_map: response.success ? response.id_url_map : undefined,
      count: response.success ? response.count : undefined,
    } as any);
  } else if (registeredCommand === 'set_flags') {
    const response = await setFlagsForMessage(message);
    sendResponseToBroker({
      req_id: requestId,
      success: response.success,
      error_msg: response.error,
    } as any);
  } else if (registeredCommand === 'get_cdp_context') {
    // Get DOM context using CDP with short-lived session
    try {
      const mayUseCurrentTab =
        sessionMayUseActiveTab(workflowSessionId) || messageEnvelopeUsesCurrentTab(message);
      const tabId = await resolveSessionCommandTabId(
        workflowSessionId,
        workflowTabId,
        setSessionWorkflowTabId,
        'get_cdp_context',
        mayUseCurrentTab,
        brokerLease
      );

      if (!(await guardedBrokerSideEffect(
        brokerLease,
        'isCDPEnabledForTab get_cdp_context',
        () => isCDPEnabledForTab(tabId)
      ))) {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'CDP_DISABLED',
          error_msg: 'CDP is disabled for this tab/domain (enable flags.cdpEnable to use CDP context)'
        });
        return;
      }

      const context = await guardedBrokerSideEffect(brokerLease, 'CDP get_cdp_context', () => withCdpLock(tabId, async () => {
        await frameRouter.attachToTab(tabId);
        await extendCDPLease(tabId);
        const cleanupAbort = onBrokerLeaseAbort(brokerLease, () => forceDetachCDP(tabId));
        try {
          return await cdpIntegration.getDOMContext(tabId, message.payload?.options);
        } finally {
          cleanupAbort();
          await forceDetachCDP(tabId).catch(() => {
            console.warn(`Failed to detach CDP from tab ${tabId} after get_cdp_context`);
          });
        }
      }));

      sendResponseToBroker({
        req_id: requestId,
        success: true,
        result: context
      });
    } catch (error) {
      console.error('CDP context error:', error);
      if (isMissingWorkflowTabError(error)) {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'NO_WORKFLOW_TAB',
          error_msg: error.message
        });
        return;
      }
      sendResponseToBroker({
        req_id: requestId,
        success: false,
        error_code: 'CDP_CONTEXT_ERROR',
        error_msg: (error as Error).message
      });
    }
  } else if (registeredCommand === 'set_execution_tier') {
    // Set execution tier for CDP strategy
    try {
      cdpIntegration.configureStrategy({ tier: message.payload.tier as ExecutionTier });
      sendResponseToBroker({
        req_id: requestId,
        success: true,
        result: { tier: message.payload.tier }
      });
    } catch (error) {
      console.error('Set tier error:', error);
      sendResponseToBroker({
        req_id: requestId,
        success: false,
        error_code: 'CONFIG_ERROR',
        error_msg: (error as Error).message
      });
    }
  } else if (registeredCommand === 'get_interactive_elements') {
    try {
      const mayUseCurrentTab =
        sessionMayUseActiveTab(workflowSessionId) || messageEnvelopeUsesCurrentTab(message);
      const tabId = await resolveSessionCommandTabId(
        workflowSessionId,
        workflowTabId,
        setSessionWorkflowTabId,
        'get_interactive_elements',
        mayUseCurrentTab,
        brokerLease
      );

      if (!(await guardedBrokerSideEffect(
        brokerLease,
        'isCDPEnabledForTab get_interactive_elements',
        () => isCDPEnabledForTab(tabId)
      ))) {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'CDP_DISABLED',
          error_msg: 'CDP is disabled for this tab/domain (enable flags.cdpEnable to use interactive elements)'
        });
        return;
      }

      const list = await guardedBrokerSideEffect(brokerLease, 'CDP get_interactive_elements', () => withCdpLock(tabId, async () => {
        await frameRouter.attachToTab(tabId);
        await extendCDPLease(tabId);
        try {
          return await accessibilityService.getInteractiveElements(tabId);
        } finally {
          await forceDetachCDP(tabId).catch(() => {
            console.warn(`Failed to detach CDP from tab ${tabId} after get_interactive_elements`);
          });
        }
      }));

      sendResponseToBroker({
        req_id: requestId,
        success: true,
        result: { elements: list }
      });
    } catch (error) {
      console.error('get_interactive_elements error:', error);
      if (isMissingWorkflowTabError(error)) {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'NO_WORKFLOW_TAB',
          error_msg: error.message
        });
        return;
      }
      sendResponseToBroker({
        req_id: requestId,
        success: false,
        error_code: 'CDP_INTERACTIVE_ERROR',
        error_msg: (error as Error).message
      });
    }
  } else if (message.rzn && command) {
    // Handle new static action format for CSP compliance
    try {
      const mayUseCurrentTab =
        sessionMayUseActiveTab(workflowSessionId) || messageEnvelopeUsesCurrentTab(message);
      const tabId = await resolveSessionCommandTabId(
        workflowSessionId,
        workflowTabId,
        setSessionWorkflowTabId,
        command || 'tab action',
        mayUseCurrentTab,
        brokerLease
      );

      // Forward to content script
      const response = await guardedBrokerSideEffect(
        brokerLease,
        'sendMessageTopFrame static action',
        () => sendMessageTopFrame(tabId, attachBrokerLeaseToMessage(message, brokerLease))
      );
      sendResponseToBroker({
        req_id: requestId,
        success: response.success || response.ok,
        result: response.data,
        error_code: response.error,
        error_msg: response.details || response.error
      });
    } catch (error) {
      console.error('Error forwarding static action to content script:', error);
      if (isMissingWorkflowTabError(error)) {
        sendResponseToBroker({
          req_id: requestId,
          success: false,
          error_code: 'NO_WORKFLOW_TAB',
          error_msg: error.message
        });
        return;
      }
      sendResponseToBroker({
        req_id: requestId,
        success: false,
        error_code: 'STATIC_ACTION_ERROR',
        error_msg: (error as Error).message
      });
    }
  } else {
    sendResponseToBroker({
      req_id: isOrchestratorFormat ? undefined : requestId,
      task_id: isOrchestratorFormat ? requestId : undefined,
      success: false,
      error_code: 'UNKNOWN_COMMAND',
      error_msg: `Unknown command: ${command}`
    });
  }
}

const testBrokerResponseWaiters: Map<string, (response: ExtensionResponse) => void> = new Map();

function getResponseCorrelationId(response: ExtensionResponse): string | undefined {
  const reqId = (response as any)?.req_id;
  if (typeof reqId === 'string' && reqId.trim().length > 0) {
    return reqId;
  }

  const taskId = (response as any)?.task_id;
  if (typeof taskId === 'string' && taskId.trim().length > 0) {
    return taskId;
  }

  return undefined;
}

function resolveTestBrokerResponse(response: ExtensionResponse): boolean {
  const correlationId = getResponseCorrelationId(response);
  if (!correlationId) {
    return false;
  }

  const waiter = testBrokerResponseWaiters.get(correlationId);
  if (!waiter) {
    return false;
  }

  testBrokerResponseWaiters.delete(correlationId);
  waiter(response);
  return true;
}

function brokerResponseLogSummary(response: ExtensionResponse, lease?: BrokerRequestLease | null): Record<string, unknown> {
  const result = (response as any).result;
  return {
    req_id: response.req_id,
    task_id: response.task_id,
    lease_id: response.lease_id || lease?.leaseId,
    command: lease?.command,
    success: response.success,
    error_code: response.error_code || response.error,
    has_result: result !== undefined && result !== null,
    result_type: Array.isArray(result) ? 'array' : typeof result,
  };
}

// Send response back to broker
function sendResponseToBroker(
  response: ExtensionResponse,
  options: {
    allowAfterWatchdog?: boolean;
    allowStalePortEpoch?: boolean;
    lease?: BrokerRequestLease | null;
  } = {}
): void {
  if (resolveTestBrokerResponse(response)) {
    return;
  }

  const correlationId = getResponseCorrelationId(response);
  const lease = options.lease || resolveBrokerLeaseForResponse(correlationId, response.lease_id);
  if (
    options.lease &&
    correlationId &&
    !brokerLeaseIsRegistered(options.lease) &&
    activeBrokerLeasesForRequestId(correlationId).length > 0 &&
    !options.allowAfterWatchdog
  ) {
    console.warn('[NativeReconnect] Dropping response whose request id was reused by a newer lease', {
      req_id: response.req_id,
      task_id: response.task_id,
      response_lease_id: options.lease.leaseId,
      active_lease_ids: activeBrokerLeasesForRequestId(correlationId).map((activeLease) => activeLease.leaseId),
    });
    return;
  }
  if (lease?.cancelled && !options.allowAfterWatchdog) {
    console.warn('[NativeReconnect] Dropping response from cancelled broker lease', {
      req_id: response.req_id,
      task_id: response.task_id,
      success: response.success,
      error_code: response.error_code,
      lease_id: lease.leaseId,
      cancel_reason: lease.cancelReason,
      command: lease.command,
    });
    return;
  }
  if (
    (
      (lease && brokerWatchdogTimedOutLeaseIds.has(lease.leaseId)) ||
      (!lease && correlationId && brokerWatchdogTimedOutRequestIds.has(correlationId))
    ) &&
    !options.allowAfterWatchdog
  ) {
    console.warn('[NativeReconnect] Dropping stale response after broker watchdog timeout', {
      req_id: response.req_id,
      task_id: response.task_id,
      success: response.success,
      error_code: response.error_code,
    });
    return;
  }
  if (
    lease &&
    nativePortEpochIsStale(lease.nativePortEpoch) &&
    !options.allowStalePortEpoch
  ) {
    console.warn('[NativeReconnect] Dropping stale response from previous native port epoch', {
      req_id: response.req_id,
      task_id: response.task_id,
      success: response.success,
      error_code: response.error_code,
      request_epoch: lease.nativePortEpoch,
      current_epoch: nativePortEpoch,
      command: lease.command,
    });
    return;
  }
  if (
    lease &&
    lease.workflowSessionEpoch !== getWorkflowSessionState(lease.workflowSessionId).brokerEpoch &&
    !options.allowAfterWatchdog
  ) {
    console.warn('[NativeReconnect] Dropping stale response from invalidated workflow session epoch', {
      req_id: response.req_id,
      task_id: response.task_id,
      success: response.success,
      error_code: response.error_code,
      session_id: lease.workflowSessionId,
      request_session_epoch: lease.workflowSessionEpoch,
      current_session_epoch: getWorkflowSessionState(lease.workflowSessionId).brokerEpoch,
      command: lease.command,
    });
    return;
  }

  const postToNative = (payload: any): boolean => {
    if (!nativePort) return false;
    try {
      nativePort.postMessage(payload);
      return true;
    } catch (error: any) {
      console.warn('[NativeReconnect] Failed to send response; reconnecting native port:', error);
      disconnectNativePort(error?.message || 'native port postMessage failed');
      scheduleReconnect();
      return false;
    }
  };

  if (nativePort) {
    // Adapt response format based on the original message format
    // If we have a task_id, it's from the orchestrator and expects different format
    if (response.task_id || response.action) {
      // IMPORTANT: The native broker correlates extension replies using `req_id`.
      // Some call paths (e.g. when we respond using task_id/action) previously omitted `req_id`,
      // which can cause the broker to never match the in-flight request and the host to hang.
      const reqId = response.req_id || response.task_id;

      // Orchestrator format - map error_code/error_msg to error field
      const orchestratorResponse: any = {
        action: response.action || 'task_result',
        task_id: response.task_id || response.req_id,
        req_id: reqId,
        lease_id: response.lease_id || lease?.leaseId,
        success: response.success,
        result: response.result || null,
        error: response.error || response.error_msg || null
      };

      // Preserve html_content, steps, current_url, dom_snapshot, and dom_hash if present
      if ((response as any).html_content) {
        orchestratorResponse.html_content = (response as any).html_content;
      }
      if ((response as any).steps) {
        orchestratorResponse.steps = (response as any).steps;
      }
      if ((response as any).current_url) {
        orchestratorResponse.current_url = (response as any).current_url;
      }
      if (response.dom_snapshot) {
        orchestratorResponse.dom_snapshot = response.dom_snapshot;
      }
      if (response.dom_hash) {
        orchestratorResponse.dom_hash = response.dom_hash;
      }
      console.log('Sending orchestrator response to broker:', brokerResponseLogSummary(response, lease));
      postToNative(orchestratorResponse);
    } else {
      // Extension format - keep as is
      console.log('Sending extension response to broker:', brokerResponseLogSummary(response, lease));
      postToNative(response);
    }
  } else {
    console.warn('[NativeReconnect] Dropping stale response because native port is not connected', {
      req_id: response.req_id,
      task_id: response.task_id,
      success: response.success,
      error_code: response.error_code,
    });
    scheduleReconnect();
  }
}

// Send test ping to broker
function sendTestPing(): void {
  if (nativePort) {
    const pingMessage: BrokerMessage = {
      cmd: 'ping',
      req_id: `ping-${Date.now()}`,
      payload: {}
    };
    console.log('Sending ping to broker:', pingMessage);
    nativePort.postMessage(pingMessage);
  } else {
    console.error('Cannot send ping: native port not connected');
  }
}

// Initialize connection on startup (if available)
// Note: onStartup is not available in all contexts, so we check first
if (chrome.runtime?.onStartup?.addListener) {
  chrome.runtime.onStartup.addListener(() => {
    logInfo('Extension startup event');
    initializeBrowserInstanceId();
    ensureNativeKeepaliveAlarm();
    connectToNative();
  });
} else {
  console.warn('[RZN] chrome.runtime.onStartup not available in this context');
}

if (chrome.runtime?.onInstalled?.addListener) {
  chrome.runtime.onInstalled.addListener(async (details) => {
    logInfo('Extension installed/updated event');
    // First install only (not an update or a self-reload): lead the person through setup.
    if (details?.reason === 'install') {
      chrome.tabs.create({ url: assetURL('dashboard.html#account') }).catch(error => console.warn('open setup failed:', error));
    }
    initializeBrowserInstanceId();
    ensureNativeKeepaliveAlarm();
    connectToNative();

    if (RZN_STANDALONE_FIXTURE) return;
    // Register content scripts for auto-injection
    try {
      // A registration outlives a self-update, and its old v/<version>/ path goes away: register afresh.
      await chrome.scripting.unregisterContentScripts({ ids: ['rzn_main'] }).catch(() => undefined);
      if (__RZN_DOCUMENT_CAPTURE__) return;
      await chrome.scripting.registerContentScripts([{
        id: 'rzn_main',
        js: [assetPath('contentScript.js')],
        matches: ['http://*/*','https://*/*'],
        allFrames: true,
        runAt: 'document_idle'
      }]);
      console.log('Registered content script rzn_main');
    } catch (e) {
      console.warn('registerContentScripts failed:', e);
    }
  });
} else {
  console.warn('[RZN] chrome.runtime.onInstalled not available in this context');
}

// Every service-worker start (not only onStartup/onInstalled) re-arms the 30 s keepalive.
ensureNativeKeepaliveAlarm();

// Initialize CDP integration with safe defaults
if (!RZN_STANDALONE_FIXTURE) {
  cdpIntegration.initialize();
  initializeCdpLeaseDurability();
  ensureAutomationBadgeAlarm();
}

if (!RZN_STANDALONE_FIXTURE && chrome.runtime?.onStartup?.addListener) {
  chrome.runtime.onStartup.addListener(() => {
    initializeCdpLeaseDurability();
    ensureAutomationBadgeAlarm();
  });
}

if (chrome.debugger?.onDetach?.addListener) {
  chrome.debugger.onDetach.addListener((source) => {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') {
      return;
    }
    const timerId = leaseTimers.get(tabId);
    if (timerId) {
      clearInterval(timerId);
      leaseTimers.delete(tabId);
    }
    leaseExpirations.delete(tabId);
    void removePersistedCdpLease(tabId);
  });
}

// Alarm-based reconnect fallback (MV3 timers can be dropped when the SW is suspended).
if (!RZN_STANDALONE_FIXTURE && chrome.alarms?.onAlarm?.addListener) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name === CDP_LEASE_SWEEP_ALARM_NAME) {
      void sweepPersistedCdpLeases();
      return;
    }

    if (alarm?.name === RECONNECT_ALARM_NAME) {
      if (nativePort) return;
      console.log('[NativeReconnect] Alarm fired; attempting native host connect');
      connectToNative();
      return;
    }

    if (alarm?.name === NATIVE_KEEPALIVE_ALARM_NAME) {
      if (nativePort) return;
      // Connect now. scheduleReconnect() would return early if an earlier backoff timer is
      // still recorded, and a native port that stays down for minutes (seen 2026-11-11, 18 min)
      // fails every unattended run in that window. With no host installed only the 5 minute
      // retry tries again (fleet/gate.ts), so a standalone browser stays quiet.
      void fleet.brokerRetryDue().then((due) => {
        if (!due || nativePort) return;
        console.log('[NativeKeepalive] Alarm fired; native port missing, connecting now');
        clearReconnectTimer();
        connectToNative();
      });
      return;
    }

    if (alarm?.name === AUTOMATION_BADGE_ALARM_NAME) {
      void (async () => {
        try {
          await updateAutomationBadge(await readHelperStatus());
        } catch {
          await updateAutomationBadge(null);
        }
      })();
    }
  });
}

if (!RZN_STANDALONE_FIXTURE && chrome.runtime?.onConnect?.addListener) {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== CONTENT_KEEPALIVE_PORT_NAME) {
      return;
    }

    let lastAckMs = 0;
    const senderTabId = port.sender?.tab?.id;
    const senderFrameId = port.sender?.frameId;

    const ensureNativeFromContentPort = (reason: string) => {
      ensureNativeKeepaliveAlarm();
      if (!nativePort) {
        console.log('[NativeKeepalive] Content port wake; native port missing, attempting reconnect', {
          reason,
          tabId: senderTabId,
          frameId: senderFrameId,
        });
        scheduleReconnect();
      }

      const now = Date.now();
      if (now - lastAckMs < CONTENT_KEEPALIVE_ACK_MIN_INTERVAL_MS) {
        return;
      }
      lastAckMs = now;
      try {
        port.postMessage({
          type: 'RZN_CONTENT_KEEPALIVE_ACK',
          nativeHostConnected: nativeHostConfirmed(),
          nativeConnectInFlight,
          host: brokerHostInUse || null,
          ts: now,
        });
      } catch {
        // The page side may have navigated away; onDisconnect will clean up.
      }
    };

    ensureNativeFromContentPort('port_open');

    port.onMessage.addListener((message) => {
      if (message?.type === 'RZN_CONTENT_KEEPALIVE') {
        ensureNativeFromContentPort(message.reason || 'port_heartbeat');
      }
    });

    port.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError?.message;
      console.debug('[NativeKeepalive] Content keepalive port disconnected', {
        tabId: senderTabId,
        frameId: senderFrameId,
        error: err,
      });
    });
  });
} else if (!RZN_STANDALONE_FIXTURE) {
  console.warn('[RZN] chrome.runtime.onConnect not available in this context');
}

// Connect immediately when service worker starts
logInfo('RZN Background Script loaded');
initializeBrowserInstanceId();
ensureNativeKeepaliveAlarm();
void loadWorkflowSessionsFromStorage();
connectToNative();

if (RZN_PAGE_TEST_BRIDGE_ENABLED && !RZN_STANDALONE_FIXTURE) {
  // Expose test functions only in explicit dev/test extension builds.
  (globalThis as any).sendTestPing = sendTestPing;
  (globalThis as any).reconnectNative = () => {
    fixturePortHeldOffline = false;
    connectToNative();
  };
  (globalThis as any).__rznTestCallNativeHostControl = callNativeHostControl;
  (globalThis as any).__rznTestResetNativeConnection = (hold = false) => {
    // Hold an explicit disconnect across alarms until the test requests reconnect.
    fixturePortHeldOffline = RZN_PAGE_TEST_BRIDGE_ENABLED && hold;
    disconnectNativePort('native reconnect regression setup');
    nativeReconnectSlowMode = false;
    reconnectAttempts = 0;
    clearReconnectTimer();
    missedNativeHeartbeats = 0;
  };
  (globalThis as any).__rznTestRunNativeHeartbeat = runNativeHeartbeat;
  (globalThis as any).__rznTestSimulateNativePortDisconnect = (reason: string) => {
    const port = nativePort;
    if (!port) return false;
    handleNativePortDisconnect(port, nativePortEpoch, reason);
    return true;
  };
  (globalThis as any).__rznTestEmitNativeStdoutHeartbeat = () => {
    handleNativeHostStdoutHeartbeat({
      cmd: NATIVE_HOST_STDOUT_HEARTBEAT_CMD,
      payload: { seq: Date.now() },
    } as BrokerMessage);
  };
  (globalThis as any).__rznTestGetNativeConnectionState = () => ({
    connected: !!nativePort,
    slowMode: nativeReconnectSlowMode,
    missedHeartbeats: missedNativeHeartbeats,
    portEpoch: nativePortEpoch,
  });
  (globalThis as any).__rznTestHasWorkflowSession = (sessionId: string) =>
    workflowSessions.has(normalizeSessionId(sessionId));
  (globalThis as any).__rznTestStartBlockedStorageInitialization = () => {
    workflowSessionsLoaded = false;
    workflowSessionsLoadPromise = null;
    browserBootIdPromise = Promise.resolve('fixture-browser-boot');
    resetBrowserInstanceIdCacheForTests();
    void loadWorkflowSessionsFromStorage();
    void ensureBrowserInstanceId();
  };
  (globalThis as any).__rznTestFinishBlockedStorageInitialization = async () => {
    await loadWorkflowSessionsFromStorage();
    return await ensureBrowserInstanceId();
  };
  (globalThis as any).__rznTestGetWorkflowSession = (sessionId: string) => {
    const state = workflowSessions.get(normalizeSessionId(sessionId));
    return state
      ? {
          workflowTabId: state.workflowTabId,
          currentUrl: state.currentUrl,
          tabLifecycle: state.tabLifecycle,
        }
      : null;
  };
  (globalThis as any).__rznTestSetWorkflowTabId = setWorkflowTabId;
  (globalThis as any).__rznTestFlushWorkflowSessionPersistence = async () => {
    await workflowSessionsPersistChain;
  };
  (globalThis as any).__rznTestRunWorkflowSteps = async (steps: any[], data?: any) => {
    await loadWorkflowSessionsFromStorage();
    const requestId = `pw-test-${Date.now()}`;
    const message: any = {
      action: 'perform_task',
      task_id: requestId,
      task: { steps },
      data: data || {},
    };
    await executeWorkflow(message, requestId, true);
    return true;
  };
  (globalThis as any).__rznTestFrameRoutes = async (tabId: number) => {
    await frameRouter.attachToTab(tabId);
    const { cdpClient } = await import('./cdp/cdpClient');
    return await Promise.all(frameRouter.getFrameSessionsForTab(tabId).map(async ({ frameId, target }) => {
      const result = await cdpClient.evaluate(target, 'location.href', { returnByValue: true });
      return { frameId, target, url: result?.result?.value };
    }));
  };
  (globalThis as any).__rznTestFrameRouterAttached = (tabId: number) => frameRouter.isAttachedToTab(tabId);
}

function normalizeTestBrokerMessage(message: any): { normalizedMessage: any; correlationId: string } {
  const normalizedMessage = message && typeof message === 'object' ? { ...message } : {};
  const fallbackReqId = `pw-broker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const correlationId = normalizeSessionId(
    (typeof normalizedMessage.req_id === 'string' && normalizedMessage.req_id) ||
      (typeof normalizedMessage.task_id === 'string' && normalizedMessage.task_id) ||
      fallbackReqId,
  );

  if (typeof normalizedMessage.req_id !== 'string' || normalizedMessage.req_id.trim().length === 0) {
    normalizedMessage.req_id = correlationId;
  }
  return { normalizedMessage, correlationId };
}

function waitForTestBrokerResponse(correlationId: string, timeoutMs = 20000): Promise<ExtensionResponse> {
  return new Promise<ExtensionResponse>((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      testBrokerResponseWaiters.delete(correlationId);
      reject(new Error(`Timed out waiting for broker response (${correlationId})`));
    }, timeoutMs);

    testBrokerResponseWaiters.set(correlationId, (response) => {
      clearTimeout(timeoutId);
      resolve(response);
    });
  });
}

if (RZN_PAGE_TEST_BRIDGE_ENABLED && !RZN_STANDALONE_FIXTURE) {
  (globalThis as any).__rznTestHandleBrokerMessage = async (message: any, sessionId?: string) => {
  if (brokerDispatchCommandName(message as BrokerMessage) !== 'ping') {
    await loadWorkflowSessionsFromStorage();
  }
  const { normalizedMessage, correlationId } = normalizeTestBrokerMessage(message);
  const responsePromise = waitForTestBrokerResponse(correlationId);

  try {
    await handleBrokerMessage(
      normalizedMessage as BrokerMessage,
      normalizeSessionId(sessionId || resolveSessionId(normalizedMessage as BrokerMessage)),
    );
  } catch (error) {
    testBrokerResponseWaiters.delete(correlationId);
    throw error;
  }

  return await responsePromise;
  };
  (globalThis as any).__rznTestHandleBrokerMessageWithWatchdog = async (message: any, sessionId?: string) => {
  if (brokerDispatchCommandName(message as BrokerMessage) !== 'ping') {
    await loadWorkflowSessionsFromStorage();
  }
  const { normalizedMessage, correlationId } = normalizeTestBrokerMessage(message);
  if (sessionId && !extractSessionIdCandidate(normalizedMessage as BrokerMessage)) {
    normalizedMessage.payload = {
      ...(normalizedMessage.payload || {}),
      session_id: normalizeSessionId(sessionId),
    };
  }
  const responsePromise = waitForTestBrokerResponse(
    correlationId,
    Math.max(20000, brokerMessageWatchdogMs(normalizedMessage as BrokerMessage) + 5000),
  );
  const testHandler =
    normalizedMessage.cmd === '__rzn_test_sleep_then_mutate'
      ? async (
          brokerMessage: BrokerMessage,
          _workflowSessionId: string,
          brokerLease: BrokerRequestLease | null
        ): Promise<void> => {
          const requestId = brokerMessage.req_id || brokerMessage.task_id || correlationId;
          const sleepMsRaw = Number(brokerMessage.payload?.sleep_ms ?? brokerMessage.payload?.sleepMs ?? 0);
          const sleepMs = Number.isFinite(sleepMsRaw) ? Math.max(0, sleepMsRaw) : 0;
          await new Promise(resolve => setTimeout(resolve, sleepMs));
          try {
            assertBrokerLeaseCurrent(brokerLease, 'before __rzn_test_sleep_then_mutate mutation');
          } catch (error) {
            sendResponseToBrokerRaw(
              {
                req_id: requestId,
                lease_id: brokerLease?.leaseId,
                success: false,
                error_code: 'STALE_BROKER_LEASE',
                error_msg: error instanceof Error ? error.message : String(error),
              },
              { lease: brokerLease }
            );
            return;
          }
          const currentCount = Number((globalThis as any).__rznTestLateMutationCount || 0);
          (globalThis as any).__rznTestLateMutationCount = currentCount + 1;
          sendResponseToBrokerRaw(
            {
              req_id: requestId,
              lease_id: brokerLease?.leaseId,
              success: true,
              result: { mutated: true },
            },
            { lease: brokerLease }
          );
        }
      : undefined;
  void dispatchBrokerMessageWithWatchdog(
    normalizedMessage as BrokerMessage,
    nativePortEpoch,
    testHandler
  ).catch(err => {
    console.error('[RZN] test broker message handler error:', err);
  });
  return await responsePromise;
  };
}

// One broker message handled in this worker with no native host, answered through the same
// response waiters the test bridge uses: the step function of the extension runner (fleet jobs).
async function dispatchBrokerMessageInWorker(
  message: any, sessionId?: string, managed?: ManagedTabGuard, lifetime?: BrokerSessionLifetime,
): Promise<any> {
  await loadWorkflowSessionsFromStorage();
  if (lifetime && !lifetime.current()) throw new Error('Browser job session ended before dispatch');
  const { normalizedMessage, correlationId } = normalizeTestBrokerMessage(message);
  if (brokerDispatchCommandName(normalizedMessage) === 'session_open') {
    const opened = lifetime?.id ?? `ext-run-${createBrokerLeaseId()}`;
    normalizedMessage.payload = { ...normalizedMessage.payload, session_id: opened };
    if (normalizedMessage.data) normalizedMessage.data = { ...normalizedMessage.data, session_id: opened };
  } else if (sessionId && !extractSessionIdCandidate(normalizedMessage as BrokerMessage)) {
    normalizedMessage.payload = { ...(normalizedMessage.payload || {}), session_id: normalizeSessionId(sessionId) };
  }
  const response = waitForTestBrokerResponse(
    correlationId,
    Math.max(20000, brokerMessageWatchdogMs(normalizedMessage as BrokerMessage) + 5000),
  );
  void dispatchBrokerMessageWithWatchdog(
    normalizedMessage as BrokerMessage,
    IN_WORKER_PORT_EPOCH,
    managed || lifetime ? async (request, session, lease) => {
      if (lease && managed) managedBrokerTabGuards.set(lease, managed);
      if (lease && lifetime) inWorkerBrokerLifetimes.set(lease, lifetime);
      try {
        if (lifetime && (session !== lifetime.id || !lifetime.current())) throw new Error('Browser job session ended before dispatch');
        await handleBrokerMessage(request, session, lease);
      } catch (error: any) {
        sendResponseToBrokerRaw({
          req_id: request.req_id,
          success: false,
          error_code: error?.code || 'WORK_TAB_UNAVAILABLE',
          error_msg: error?.message || String(error),
        }, { lease });
      }
    } : undefined,
  ).catch((err) => {
    console.error('[RZN] in-worker broker message failed:', err);
  });
  return nameLostTab(await response, managed);
}

/** Bypass the per-session FIFO: a hung step cannot be asked to close itself. */
async function abortInWorkerJobSession(sessionId: string, preserveTab: boolean): Promise<boolean> {
  const state = workflowSessions.get(sessionId);
  if (!state) return true; // A pending dispatcher is already fenced by its lifetime.
  const reason = 'browser job ended';
  state.inWorkerOpen = false;
  invalidateWorkflowSessionEpoch(sessionId, reason);
  if (!preserveTab) {
    for (const lease of brokerRequestLeasesById.values()) {
      if (lease.nativePortEpoch === IN_WORKER_PORT_EPOCH && lease.workflowSessionId === sessionId) {
        cancelBrokerRequestLease(lease, reason);
      }
    }
  }
  // Managed tab closure is confirmed separately by OwnedWorkflowTabs.abort.
  // Capture/CDP cleanup cannot issue any further page action after this fence
  // and closing the tab also ends an in-flight debugger command.
  void releaseCdpSessionResources(sessionId).catch(() => {});
  if (state.workflowTabId === undefined) {
    void networkCapture.stop(sessionId).catch(() => {});
    updateWorkflowSessionMetadata(sessionId, { currentUrl: undefined, tabLifecycle: undefined });
    scheduleWorkflowSessionPrune(sessionId);
    return true;
  }
  // An unscoped binding is never evidence that we own the tab. Release
  // metadata without removing it; a dispatched borrowed step must drain.
  void disposeWorkflowSession(sessionId, true, true).catch(() => {});
  return preserveTab;
}

if (!RZN_STANDALONE_FIXTURE) {
  installExternalVersionReply(chrome.runtime?.onMessageExternal, () => chrome.runtime.getManifest().version);
}
// The extension's own fleet account, check-in, server jobs and update notice (src/fleet/boot.ts).
// No device token (signed out, or the browser is the helper's) means it never checks in.
const ownedWorkflowTabs = __RZN_DOCUMENT_CAPTURE__ ? installOwnedWorkflowTabs(waitForTabComplete) : undefined;
// Worker-only fixture seam. No content listener, page message or fleet input
// can supply a grant, register a site or request a new capture operation.
if (__RZN_DOCUMENT_CAPTURE__ && ownedWorkflowTabs) {
  (globalThis as any).__rznDocumentScope = { tabs: ownedWorkflowTabs, capture: captureOwnedFetch.bind(null, ownedWorkflowTabs) };
}
if (RZN_PAGE_TEST_BRIDGE_ENABLED) {
  // Test worker only. Never a page message, personal poll, or claim-time fetch.
  (globalThis as any).__rznFixtureOpenFiles = openGrantedFiles;
  (globalThis as any).__rznFixtureCatalog = async (port: number, spki: number[]) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid fixture port');
    const verificationKey = await crypto.subtle.importKey('spki', new Uint8Array(spki), 'Ed25519', false, ['verify']);
    return createPublicCatalog({
      storage: idbCatalogStorage(), verificationKey, extensionVersion: chrome.runtime.getManifest().version,
      now: Date.now,
      approved: new Map([
        ['title', {operation: 'read_title', variants: ['original', 'repair']}],
        ['count', {operation: 'read_count', variants: ['original']}],
      ]),
      request: (path, init) => fetch('http://127.0.0.1:' + port + path, init),
    });
  };
}
const sharedTabs = !isolatedFixture && !RZN_STANDALONE_FIXTURE
  ? installOwnedWorkflowTabs(waitForTabComplete, {mode: 'shared'}) : undefined;
// Only an explicit intervention needs a separately surfaceable window.
const productionTabs = !isolatedFixture && !RZN_STANDALONE_FIXTURE
  ? installOwnedWorkflowTabs(waitForTabComplete, {mode: 'production'}) : undefined;
const fleet = installFleet({
  ownedTabs: sharedTabs,
  localJobs: !!productionTabs,
  dispatch: RZN_STANDALONE_FIXTURE ? undefined : dispatchBrokerMessageInWorker,
  abortSession: abortInWorkerJobSession,
  brokerConnected: nativeHostConfirmed,
  helperAccountStatus: async (browserInstanceId) => {
    if (!nativePort) return null;
    const response: any = await callNativeHostControl('supervisor_rpc', { method: 'account.status', params: { browser_instance_id: browserInstanceId } }, { timeoutMs: 5_000 });
    return response?.success ? response.result : null;
  },
  helperPause: async (paused) => {
    if (!nativePort) return false;
    const response: any = await callNativeHostControl('supervisor_rpc', { method: paused ? 'automation.pause' : 'automation.resume', params: { cancel_current: false } }, { timeoutMs: 5_000 });
    return response?.success === true;
  },
});
let cachedQueueId: string | undefined;
const queueIdentityReady = !isolatedFixture && fleet.queue
  ? fleet.queue.queueId().then(id => { cachedQueueId = id; }).catch(() => {})
  : Promise.resolve();
const agentSessions = productionTabs && fleet.queue ? createAgentSessions({
  queue: fleet.queue, tabs: sharedTabs!, enabled: () => fleet.localEnabled(),
  dispatch: dispatchBrokerMessageInWorker, abortSession: abortInWorkerJobSession,
}) : null;
const localJobBridges = new Map<string, string>();
// Tabs lent to a running job with --tab-ref. Such a tab is usually unselected, and a site that
// needs drawing (X, LinkedIn) never asks for its posts there. A capture reads the page the owner
// is looking at: it changes nothing about the tab.
const lentTabs = new Set<number>();
const lentTab = (jobId: string, system: string) => jobId.startsWith('capture-') ? undefined : {
  begin: async (tabId: number) => {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) return; // the step itself reports TAB_MISSING
    lentTabs.add(tabId);
    await renderLentTab(tabId, system, tab.url);
  },
  end: async (tabId: number) => { lentTabs.delete(tabId); await stopRendering(tabId); },
};
const localJobs = !isolatedFixture && fleet.queue ? createLocalJobConsumer({
  queue: fleet.queue,
  enabled: () => fleet.localEnabled(),
  onMessage(requester, message) {
    nativePort?.postMessage({cmd: 'job_message', payload: {requester, message}});
  },
  step: (resolved, requester) => wholeJobSteps(dispatchBrokerMessageInWorker, resolved.isCancelled, undefined,
    sharedTabs && !resolved.job.options.tab_ref ? {
      tabs: Array.isArray(resolved.manifest.steps) && resolved.manifest.steps.some(step =>
        (step as any)?.action?.kind === 'request_user_intervention') ? productionTabs! : sharedTabs,
      requester, source: 'local', site: resolved.site,
      workflowHash: resolved.job.workflow_hash, account: resolved.account,
      handOff: resolved.job.options.keep_tab_open,
    } : undefined, abortInWorkerJobSession, () => ({
      browser: RZN_EXTENSION_TARGET,
      browser_instance_id: getCachedBrowserInstanceId(),
      bridge_id: localJobBridges.get(requester),
    }), resolved.job.options.tab_ref ? lentTab(resolved.job.job_id, resolved.site) : undefined),
}) : null;
const selfReload = RZN_STANDALONE_FIXTURE ? null : installSelfReload(fleet);
const updater = selfReload && !isolatedFixture
  ? installUpdater({ selfReload, updateNeeded: () => fleet.updateNotice().updateNeeded, testOverrides: RZN_PAGE_TEST_BRIDGE_ENABLED })
  : null;

// BFL-T-0033 extension-runner spike, dev builds only: the WASM runner's steps go through the
// broker dispatcher above (no native host); see src/runner/index.ts.
if (RZN_PAGE_TEST_BRIDGE_ENABLED && !RZN_STANDALONE_FIXTURE) {
  // Accessible only by the test worker, never through an extension or page message.
  (globalThis as any).__rznTestJob = async (job: unknown, catalog?: Record<string, unknown>) => {
    const resolved = catalog
      ? await resolveWholeJob(job, {source: 'cloud', lane: 'mine', leaseExpiresAtMs: Date.now() + 60_000}, {
          loadManifest: async (id, hash) => catalog[id + ':' + hash],
        })
      : await resolveWholeJob(job, {source: 'local', paired: true});
    const events: string[] = [];
    const result = await runWholeJob(resolved, {
      step: wholeJobSteps(dispatchBrokerMessageInWorker),
      onEvent: event => { events.push(event.type); },
    });
    return {result, events};
  };
  (globalThis as any).__rznFleet = fleet; // dev builds: tests trigger a check-in without waiting 30 s
  (globalThis as any).__rznUpdater = updater; // dev builds: tests run an update check
  (globalThis as any).__rznNativeHostConfirmed = nativeHostConfirmed;
  // A standalone WASM step must survive unrelated native reconnects.
  installRunnerSpike(dispatchBrokerMessageInWorker);
}

// Add workflow execution handler
async function executeWorkflow(
  message: BrokerMessage,
  requestId: string,
  isOrchestratorFormat: boolean,
  sessionId: string = resolveSessionId(message),
  brokerLease: BrokerRequestLease | null = null,
): Promise<void> {
  const workflowSessionId = normalizeSessionId(sessionId);
  const sendWorkflowResponse = (response: ExtensionResponse): void => {
    const leasedResponse =
      brokerLease?.leaseId && !response.lease_id
        ? { ...response, lease_id: brokerLease.leaseId }
        : response;
    sendResponseToBroker(leasedResponse, { lease: brokerLease });
  };

  console.log('Executing workflow from orchestrator', {
    req_id: requestId,
    has_task: !!message.task,
    step_count: Array.isArray(message.task?.steps) ? message.task.steps.length : undefined,
  });

  // Log to the aggregated log file
  // Log to the aggregated log file
  logInfo('executeWorkflow called', { 
    hasTask: !!message.task,
    hasWorkflow: !!(message.task?.workflow),
    hasSteps: !!(message.task?.steps),
    requestId 
  });

  // Determine steps early (so we can decide whether we need an initial tab).
  // Supports both CLI workflow format (task.workflow) and orchestrator task format (task.steps).
  let steps: any[] | undefined;
  if (message.task?.workflow) {
    const workflow = message.task.workflow;
    steps = workflow?.browser_automation?.sequences?.[0]?.steps;
    if (!steps) {
      sendWorkflowResponse({
        req_id: isOrchestratorFormat ? undefined : requestId,
        task_id: isOrchestratorFormat ? requestId : undefined,
        success: false,
        error_code: 'INVALID_WORKFLOW',
        error_msg: 'Invalid workflow structure'
      });
      return;
    }
  } else if (message.task?.steps) {
    steps = message.task.steps;
  } else {
    sendWorkflowResponse({
      req_id: isOrchestratorFormat ? undefined : requestId,
      task_id: isOrchestratorFormat ? requestId : undefined,
      success: false,
      error_code: 'INVALID_TASK',
      error_msg: 'No steps found in task'
    });
    return;
  }

  const preferCurrentTab =
    message.task?.workflow?.browser_automation?.use_current_tab === true ||
    message.task?.workflow?.browser_automation?.use_active_tab === true;

  // Resolve workflow tab:
  // 1) Prefer the session-provided current_tab_id (sent by the broker client)
  // 2) Fall back to the extension's cached global workflow tab id
  // 3) As a last resort, create/use an active tab depending on step type
  let workflowTabId: number | undefined = undefined;
  const managedTab = brokerLease ? managedBrokerTabGuards.get(brokerLease) : undefined;
  const setSessionWorkflowTabId = (tabId: number | undefined) => {
    if (managedTab && tabId !== managedTab.tabId) throw createMissingWorkflowTabError(workflowSessionId, 'owned tab changed');
    assertBrokerLeaseCurrent(brokerLease, 'before workflow tab id commit');
    workflowTabId = tabId;
    setWorkflowTabId(workflowSessionId, tabId);
    assertBrokerLeaseCurrent(brokerLease, 'after workflow tab id commit');
  };
  const mayUseActiveTab =
    !fleetWindows.isFleetSession(workflowSessionId) &&
    sessionMayUseActiveTab(workflowSessionId, preferCurrentTab);
  const sessionTabIdRaw = resolveRequestedTabId(message);
  const exactTabTarget = messageUsesExactTabRef(message);
  if (sessionTabIdRaw !== undefined) {
    workflowTabId = sessionTabIdRaw;
  }
  if (workflowTabId === undefined) {
    workflowTabId = getWorkflowTabId(workflowSessionId);
  }

  const firstStepType = steps?.[0]?.type;
  // A first navigation creates its dedicated tab at its final URL. Never stage
  // about:blank/example.com before a known destination.
  const requiresExistingTab = firstWorkflowStepNeedsInitializedTab(firstStepType);

  // If a tab id is provided via session/global state but is no longer valid, clear it so we can
  // create a fresh workflow tab below. Avoid recursion here: broker messages can reuse the same
  // data.current_tab_id across retries.
  if (requiresExistingTab && workflowTabId !== undefined) {
    try {
      await guardedBrokerSideEffect(
        brokerLease,
        'chrome.tabs.get workflow tab',
        () => chrome.tabs.get(workflowTabId!)
      );
    } catch {
      if (exactTabTarget) {
        sendWorkflowResponse({
          req_id: isOrchestratorFormat ? undefined : requestId,
          task_id: isOrchestratorFormat ? requestId : undefined,
          success: false,
          error_code: 'TAB_MISSING',
          error_msg: `Exact tab target ${workflowTabId} is missing.`,
        });
        return;
      }
      logInfo(`Workflow tab no longer exists, clearing: ${workflowTabId}`);
      commitWorkflowTabIdForLease(
        brokerLease,
        setSessionWorkflowTabId,
        undefined,
        'clear missing workflow tab'
      );
      workflowTabId = undefined;
    }
  }

  // Ensure we have a valid tab at the start of the workflow (when needed)
  if (requiresExistingTab && workflowTabId === undefined) {
    logInfo('No workflow tab, initializing...');
    try {
      if (preferCurrentTab) {
        logInfo('Binding workflow to current active tab');
        workflowTabId = await guardedBrokerSideEffect(
          brokerLease,
          'get active workflow tab',
          () => getActiveTabIdOrThrow('use_current_tab workflow')
        );
        commitWorkflowTabIdForLease(
          brokerLease,
          setSessionWorkflowTabId,
          workflowTabId,
          'bind active workflow tab'
        );
        try {
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete active workflow tab',
            () => waitForTabComplete(workflowTabId!, 15000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady active workflow tab',
            () => ensureContentReady(workflowTabId!, 'contentScript.js', 8000)
          );
        } catch (e) {
          logError('Failed to ensure active tab readiness', e);
        }
      } else {
        // Prefer a dedicated workflow tab over hijacking the user's active tab.
        // This keeps automation isolated and allows deterministic cleanup (tab close) after workflows.
        logInfo('Creating dedicated tab for workflow');
        const newTab = await guardedBrokerSideEffect(
          brokerLease,
          'chrome.tabs.create dedicated workflow tab',
          () => createWorkflowTab(workflowSessionId, {
            url: 'about:blank',
            active: true,
          })
        );
        workflowTabId = newTab.id!;
        commitWorkflowTabIdForLease(
          brokerLease,
          setSessionWorkflowTabId,
          workflowTabId,
          'bind dedicated workflow tab'
        );
        logInfo(
          `Created new tab for workflow: ${workflowTabId}, URL: ${newTab.url || newTab.pendingUrl}`
        );

        // Wait for the new tab to load and ensure content script is ready
        logInfo('Waiting for new tab to load and content script to be ready...');
        try {
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete dedicated workflow tab',
            () => waitForTabComplete(workflowTabId!, 15000)
          );
          logInfo('New tab loaded successfully');
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady dedicated workflow tab',
            () => ensureContentReady(workflowTabId!, 'contentScript.js', 8000)
          );
          logInfo('Content script is ready in new workflow tab');
        } catch (e) {
          logError('Failed to ensure tab and content script readiness', e);
        }
      }
    } catch (error) {
      logError('Failed to initialize workflow tab', error);
      sendWorkflowResponse({
        req_id: requestId,
        success: false,
        error_code: 'TAB_INIT_FAILED',
        error_msg: `Failed to initialize workflow tab: ${error}`
      });
      return;
    }
  } else if (requiresExistingTab) {
    logInfo(`Using existing workflow tab: ${workflowTabId}`);
  }

  try {
    const results: any[] = [];
    const includeDomSnapshot: boolean = message?.data?.include_dom_snapshot !== false;
    let latestDomSnapshot: any | undefined;
    let latestDomHash: string | undefined;

    // Execute each step sequentially
    for (let i = 0; i < steps.length; i++) {
      assertBrokerLeaseCurrent(brokerLease, `executeWorkflow step ${i + 1} start`);
      const step = steps[i];
      console.log(`Executing step ${i + 1}/${steps.length}:`, step.type);

      // Create a step execution message
      const stepMessage = attachBrokerLeaseToMessage(
        {
          cmd: 'execute_step',
          req_id: `${requestId}_step_${i}`,
          payload: { step }
        },
        brokerLease
      );

      // Convert old action types to enhanced versions when needed
      let convertedStep = step;

      // Map old action types to new enhanced versions if they need CDP
      if (step.type === 'submit_input' || step.type === 'fill_input_field') {
        // These actions might need CDP for cross-origin or complex inputs
        // For now, pass through to content script which will handle them
        console.log('Processing input action:', step.type);
      }

      // Handle special step types in the background script
      if (step.type === 'open_new_tab') {
        try {
          const url = (step.url && typeof step.url === 'string' && step.url.trim() !== '')
            ? step.url
            : 'about:blank';
          const shouldPrepareContent = isHttpNavigableUrl(url);

          const newTab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.create workflow open_new_tab',
            () => createWorkflowTab(workflowSessionId, { url, active: true })
          );
          const tabId = newTab.id!;
          console.log(`Opened new tab for workflow: ${tabId} (${url})`);

          // Treat this as the active workflow tab for subsequent steps.
          commitWorkflowTabIdForLease(
            brokerLease,
            setSessionWorkflowTabId,
            tabId,
            'bind workflow open_new_tab'
          );

          if (shouldPrepareContent) {
            await guardedBrokerSideEffect(
              brokerLease,
              'waitForTabUrl workflow open_new_tab',
              () => waitForTabUrl(tabId, candidateUrl => isHttpNavigableUrl(candidateUrl), 15000).catch(() => {})
            );

            const openedTab = await guardedBrokerSideEffect(
              brokerLease,
              'chrome.tabs.get workflow open_new_tab',
              () => chrome.tabs.get(tabId).catch(() => undefined)
            );
            const openedUrl = getTabNavigationUrl(openedTab);
            if (isHttpNavigableUrl(openedUrl)) {
              await guardedBrokerSideEffect(
                brokerLease,
                'waitForTabComplete workflow open_new_tab',
                () => waitForTabComplete(tabId, 15000).catch(() => {})
              );
              await guardedBrokerSideEffect(
                brokerLease,
                'ensureContentReady workflow open_new_tab',
                () => ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {})
              );
            } else {
              console.warn(
                `[open_new_tab] Skipping content readiness for non-http tab ${tabId}: ${openedUrl || 'unknown'}`
              );
            }
          }

          results.push({ type: 'open_new_tab', url, tabId, tab_id: tabId, success: true });
          continue;
        } catch (error) {
          console.error('open_new_tab error:', error);
          sendWorkflowResponse({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'TAB_CREATE_ERROR',
            error_msg: `Failed to open new tab: ${(error as Error).message}`
          });
          return;
        }
      } else if (step.type === 'switch_to_tab') {
        try {
          const tabIdentifier = (step as any).tab_identifier;
          let targetTabId: number | undefined;

          if (typeof tabIdentifier === 'number' && Number.isFinite(tabIdentifier)) {
            targetTabId = tabIdentifier;
          } else if (typeof tabIdentifier === 'string') {
            const raw = tabIdentifier.trim().toLowerCase();
            if (raw === 'workflow' || raw === 'current_workflow') {
              targetTabId = workflowTabId ?? getWorkflowTabId(workflowSessionId);
            } else {
              const n = parseInt(tabIdentifier, 10);
              if (Number.isFinite(n)) targetTabId = n;
            }
          }

          if (targetTabId === undefined) {
            throw new Error(`Invalid tab_identifier: ${String(tabIdentifier)}`);
          }

          // Validate tab exists
          await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.get workflow switch_to_tab',
            () => chrome.tabs.get(targetTabId!)
          );

          await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.update workflow switch_to_tab',
            () => chrome.tabs.update(targetTabId!, { active: true })
          );
          commitWorkflowTabIdForLease(
            brokerLease,
            setSessionWorkflowTabId,
            targetTabId,
            'bind workflow switch_to_tab'
          );

          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete workflow switch_to_tab',
            () => waitForTabComplete(targetTabId!, 15000).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady workflow switch_to_tab',
            () => ensureContentReady(targetTabId!, 'contentScript.js', 8000).catch(() => {})
          );

          results.push({ type: 'switch_to_tab', tabId: targetTabId, success: true });
          continue;
        } catch (error: any) {
          console.error('switch_to_tab error:', error);
          sendWorkflowResponse({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'TAB_SWITCH_ERROR',
            error_msg: `Failed to switch tabs: ${(error as Error).message}`
          });
          return;
        }
      } else if (step.type === 'navigate_to_url') {
        try {
          // Skip navigation if URL is empty or invalid
          if (!step.url || step.url.trim() === '') {
            console.log('Skipping navigation - empty URL provided');
            results.push({ 
              type: 'navigation',
              status: 'skipped',
              reason: 'Empty URL'
            });
            continue;
          }

          let tabId: number;
          let navigated = false;

          if (workflowTabId !== undefined) {
            // Reuse existing workflow tab
            tabId = workflowTabId;
            console.log(`Reusing existing workflow tab ID: ${tabId}`);
            if (typeof step.skip_if_url_contains === 'string') {
              const currentTab = await guardedBrokerSideEffect(
                brokerLease,
                'chrome.tabs.get workflow navigate_to_url reuse check',
                () => chrome.tabs.get(tabId),
              ).catch((error) => {
                throw exactTabTarget ? exactTabMissingError(tabId, error) : error;
              });
              const currentUrl = currentTab.url || currentTab.pendingUrl || '';
              const reuse = navigationReuseDisposition(
                currentUrl,
                step.skip_if_url_contains,
                currentTab.discarded,
              );
              if (reuse !== 'navigate') {
                if (reuse === 'wake_and_skip') {
                  await wakeDiscardedWorkflowTab(
                    tabId,
                    brokerLease,
                    'reused workflow navigate_to_url',
                    exactTabTarget,
                  );
                } else {
                  await guardedBrokerSideEffect(
                    brokerLease,
                    'ensureContentReady reused workflow navigate_to_url',
                    () => ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {}),
                  );
                }
                results.push({
                  type: 'navigation',
                  status: 'skipped',
                  reason: 'already_on_matching_url',
                  url: currentUrl,
                  success: true,
                });
                continue;
              }
            }
            const navTimeoutMs = step.timeout_ms || step.timeoutMs || 15000;
            navigated = await guardedBrokerSideEffect(
              brokerLease,
              'navigateInPage workflow navigate_to_url',
              () => navigateInPage(tabId, step.url, step.wait, navTimeoutMs)
            );
            if (!navigated) {
              await guardedBrokerSideEffect(
                brokerLease,
                'chrome.tabs.update workflow navigate_to_url',
                () => chrome.tabs.update(tabId, { url: step.url })
              );
            }
          } else {
            // Create a dedicated workflow tab if none exists (do not hijack the user's active tab).
            const newTab = await guardedBrokerSideEffect(
              brokerLease,
              'chrome.tabs.create workflow navigate_to_url',
              () => createWorkflowTab(workflowSessionId, { url: step.url, active: true })
            );
            tabId = newTab.id!;
            console.log(`Created new workflow tab ID: ${tabId}`);

            // Store tab ID for subsequent steps
            commitWorkflowTabIdForLease(
              brokerLease,
              setSessionWorkflowTabId,
              tabId,
              'bind workflow navigate_to_url'
            );
          }

          // Wait for navigation according to step.wait (navigateInPage already did)
          if (!navigated) {
            await guardedBrokerSideEffect(
              brokerLease,
              'waitForNavigation workflow navigate_to_url',
              () => waitForNavigation(tabId, step.wait, step.timeout_ms || step.timeoutMs || 15000)
            );
          }

          // Ensure content script is ready after navigation
          try {
            await guardedBrokerSideEffect(
              brokerLease,
              'ensureContentReady workflow navigate_to_url',
              () => ensureContentReady(tabId, 'contentScript.js', 8000)
            );
            console.log('Content script ready after navigation');
          } catch (injectionError) {
            console.warn('Content script not ready after navigation:', injectionError);
          }
          await guardedBrokerSideEffect(
            brokerLease,
            'assertNoSiteChallenge workflow navigate_to_url',
            () => assertNoSiteChallenge(tabId)
          );

          // Navigation successful
          results.push({ type: 'navigation', url: step.url, success: true });
          continue;
        } catch (error) {
          console.error('Navigation error:', error);
          sendWorkflowResponse({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: isExactTabMissingError(error)
              ? 'TAB_MISSING'
              : isSiteChallengeError(error) ? 'SITE_CHALLENGE' : 'NAVIGATION_ERROR',
            error_msg: `Navigation failed: ${(error as Error).message}`
          });
          return;
        }
      } else if (step.type === 'wait_for_navigation') {
        try {
          const tabId = await resolveSessionCommandTabId(
            workflowSessionId,
            workflowTabId,
            setSessionWorkflowTabId,
            'wait_for_navigation',
            mayUseActiveTab,
            brokerLease
          );

          const urlPatternRaw = (step as any).url_pattern;
          const urlPattern =
            typeof urlPatternRaw === 'string' && urlPatternRaw.trim() ? urlPatternRaw.trim() : undefined;
          const timeoutMs = (step as any).timeout_ms || (step as any).timeoutMs || 30000;

          const url = await guardedBrokerSideEffect(
            brokerLease,
            'waitForNavigationOrUrlMatch workflow',
            () => waitForNavigationOrUrlMatch(tabId, urlPattern, timeoutMs)
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'assertNoSiteChallenge workflow wait_for_navigation',
            () => assertNoSiteChallenge(tabId)
          );
          results.push({ type: 'wait_for_navigation', url, url_pattern: urlPattern || null, success: true });
          continue;
        } catch (error: any) {
          console.error('wait_for_navigation error:', error);
          if (isMissingWorkflowTabError(error)) {
            sendWorkflowResponse({
              req_id: isOrchestratorFormat ? undefined : requestId,
              task_id: isOrchestratorFormat ? requestId : undefined,
              success: false,
              error_code: 'NO_WORKFLOW_TAB',
              error_msg: error.message,
            });
            return;
          }
          sendWorkflowResponse({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: isSiteChallengeError(error) ? 'SITE_CHALLENGE' : 'WAIT_NAVIGATION_ERROR',
            error_msg: `Failed to wait for navigation: ${error?.message || String(error)}`,
          });
          return;
        }
      } else if (step.type === 'wait_for_network_idle') {
        try {
          const tabId = await resolveSessionCommandTabId(
            workflowSessionId,
            workflowTabId,
            setSessionWorkflowTabId,
            'wait_for_network_idle',
            mayUseActiveTab,
            brokerLease
          );

          const idleTimeMs = Number((step as any).idle_time_ms ?? 500);
          const maxWaitMs = Number((step as any).max_wait_ms ?? 30000);
          const idle = Number.isFinite(idleTimeMs) ? Math.max(0, Math.round(idleTimeMs)) : 500;
          const maxWait = Number.isFinite(maxWaitMs) ? Math.max(0, Math.round(maxWaitMs)) : 30000;

          const start = Date.now();
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete workflow wait_for_network_idle',
            () => waitForTabComplete(tabId, maxWait).catch(() => {})
          );
          const spent = Date.now() - start;
          const remaining = Math.max(0, maxWait - spent);
          await guardedBrokerSideEffect(
            brokerLease,
            'idle delay workflow wait_for_network_idle',
            () => new Promise(r => setTimeout(r, Math.min(idle, remaining)))
          );

          results.push({ type: 'wait_for_network_idle', idle_time_ms: idle, max_wait_ms: maxWait, waited_ms: Date.now() - start, success: true });
          continue;
        } catch (error: any) {
          console.error('wait_for_network_idle error:', error);
          if (isMissingWorkflowTabError(error)) {
            sendWorkflowResponse({
              req_id: isOrchestratorFormat ? undefined : requestId,
              task_id: isOrchestratorFormat ? requestId : undefined,
              success: false,
              error_code: 'NO_WORKFLOW_TAB',
              error_msg: error.message,
            });
            return;
          }
          sendWorkflowResponse({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'WAIT_NETWORK_IDLE_ERROR',
            error_msg: `Failed to wait for network idle: ${error?.message || String(error)}`,
          });
          return;
        }
      } else if (step.type === 'type_text' && (step as any).use_cdp === true) {
        try {
          const tabId = await resolveSessionCommandTabId(
            workflowSessionId,
            workflowTabId,
            setSessionWorkflowTabId,
            'type_text',
            mayUseActiveTab,
            brokerLease
          );

          const result = await guardedBrokerSideEffect(
            brokerLease,
            'executeDirectTypeTextStep workflow',
            () => executeDirectTypeTextStep(tabId, step, brokerLease)
          );
          results.push(result);
          continue;
        } catch (error: any) {
          console.error('type_text error:', error);
          if (isMissingWorkflowTabError(error)) {
            sendWorkflowResponse({
              req_id: isOrchestratorFormat ? undefined : requestId,
              task_id: isOrchestratorFormat ? requestId : undefined,
              success: false,
              error_code: 'NO_WORKFLOW_TAB',
              error_msg: error.message,
            });
            return;
          }
          sendWorkflowResponse({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'TYPE_TEXT_ERROR',
            error_msg: `Failed to type text: ${error?.message || String(error)}`,
          });
          return;
        }
      } else if (step.type === 'upload_file') {
        try {
          const tabId = await resolveSessionCommandTabId(
            workflowSessionId,
            workflowTabId,
            setSessionWorkflowTabId,
            'upload_file',
            mayUseActiveTab,
            brokerLease
          );

          const { handleUploadFile } = await import('./actions/upload_file');
          const result = await guardedBrokerSideEffect(
            brokerLease,
            'upload_file workflow CDP action',
            () => withCdpLock(tabId, async () =>
              handleUploadFile({ ...(step as any), tabId })
            )
          );
          // upload_file uses a direct debugger attach/detach cycle. Clear the shared
          // frame-router lease state so the next CDP-backed step reattaches cleanly.
          await guardedBrokerSideEffect(
            brokerLease,
            'forceDetachCDP workflow upload_file',
            () => forceDetachCDP(tabId).catch(() => {
              console.warn(`Failed to clear CDP state after upload_file on tab ${tabId}`);
            })
          );
          results.push(result);
          continue;
        } catch (error: any) {
          console.error('upload_file error:', error);
          if (isMissingWorkflowTabError(error)) {
            sendWorkflowResponse({
              req_id: isOrchestratorFormat ? undefined : requestId,
              task_id: isOrchestratorFormat ? requestId : undefined,
              success: false,
              error_code: 'NO_WORKFLOW_TAB',
              error_msg: error.message,
            });
            return;
          }
          sendWorkflowResponse({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'UPLOAD_FILE_ERROR',
            error_msg: `Failed to upload file: ${error?.message || String(error)}`,
          });
          return;
        }
      } else if (step.type === 'get_page_source') {
        // Handle get_page_source in background script
        try {
          const tabId = await resolveSessionCommandTabId(
            workflowSessionId,
            workflowTabId,
            setSessionWorkflowTabId,
            'get_page_source',
            mayUseActiveTab,
            brokerLease
          );
          console.log(`Using workflow tab ID for get_page_source: ${tabId}`);
          const targetTab = await guardedBrokerSideEffect(
            brokerLease,
            'chrome.tabs.get workflow get_page_source',
            () => chrome.tabs.get(tabId)
          );

          // Check if we're trying to access a restricted URL
          if (!targetTab.url || targetTab.url.startsWith('chrome://') || targetTab.url.startsWith('chrome-extension://')) {
            console.log(`Cannot get page source from restricted URL: ${targetTab.url}`);
            sendWorkflowResponse({
              req_id: isOrchestratorFormat ? undefined : requestId,
              task_id: isOrchestratorFormat ? requestId : undefined,
              success: false,
              error_code: 'RESTRICTED_URL',
              error_msg: `Cannot access page source from ${targetTab.url?.startsWith('chrome-extension://') ? 'extension' : 'system'} pages. Please navigate to a website first.`
            });
            return;
          }

          const timeoutMs = (step as any).timeout_ms || (step as any).timeoutMs || 15000;

          // Best-effort settle: avoid injecting while the top frame is being swapped during redirects.
          // This is generic and bounded: we don't require "complete" forever, we just give it a chance.
          await guardedBrokerSideEffect(
            brokerLease,
            'waitForTabComplete workflow get_page_source',
            () => waitForTabComplete(tabId, Math.min(timeoutMs, 15000)).catch(() => {})
          );
          await guardedBrokerSideEffect(
            brokerLease,
            'ensureContentReady workflow get_page_source',
            () => ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {})
          );

          // Execute script to get page source
          let result: chrome.scripting.InjectionResult<any> | undefined;
          let lastError: any;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              [result] = await guardedBrokerSideEffect(
                brokerLease,
                'chrome.scripting.executeScript workflow get_page_source',
                () => chrome.scripting.executeScript({
                  target: { tabId: tabId },
                  func: async () => {
                    if (document.readyState !== 'complete') {
                      await new Promise(resolve => window.addEventListener('load', resolve, { once: true }));
                    }
                    return document.documentElement.outerHTML;
                  }
                })
              );
              break;
            } catch (e: any) {
              lastError = e;
              const msg = (e && (e.message || e.toString?.())) ? (e.message || e.toString()) : String(e);
              const retriable =
                msg.includes('Frame with ID') && msg.includes('removed') ||
                msg.includes('No tab with id') ||
                msg.includes('The tab was closed');
              if (!retriable || attempt === 2) throw e;
              console.warn(`[get_page_source] executeScript failed (attempt ${attempt + 1}/3):`, msg);
              await guardedBrokerSideEffect(
                brokerLease,
                'retry delay workflow get_page_source',
                () => new Promise(r => setTimeout(r, 250))
              );
              await guardedBrokerSideEffect(
                brokerLease,
                'retry waitForTabComplete workflow get_page_source',
                () => waitForTabComplete(tabId, 3000).catch(() => {})
              );
            }
          }
          if (!result) throw lastError || new Error('No executeScript result for page source');

          let html: string = result.result as string;
          try {
            const [pruned] = await guardedBrokerSideEffect(
              brokerLease,
              'chrome.scripting.executeScript workflow pruneDOM',
              () => chrome.scripting.executeScript({ target: { tabId: tabId }, func: pruneDOM })
            );
            if (typeof pruned.result === 'string') {
              html = pruned.result;
            }
          } catch (e) {
            console.warn('DOM prune failed:', e);
          }

          // Also try to fetch the DOM snapshot for richer downstream debugging/planning.
          let dom_snapshot: any | undefined;
          let selector_map: any | undefined;
          try {
            const domSnapshotResponse = await guardedBrokerSideEffect(
              brokerLease,
              'sendMessageTopFrame workflow get_dom_snapshot',
              () => sendMessageTopFrame(tabId, attachBrokerLeaseToMessage({
                cmd: 'get_dom_snapshot',
                req_id: requestId,
                payload: {
                  options: {
                    maxElements: 200,
                    highlightElements: false
                  }
                }
              }, brokerLease))
            );
            dom_snapshot = domSnapshotResponse?.dom_snapshot;
            selector_map = domSnapshotResponse?.selector_map;
          } catch (snapshotError) {
            console.warn('Failed to get DOM snapshot, returning HTML only:', snapshotError);
          }

          const pageSourceResult: any = {
            type: 'page_source',
            html,
            success: true
          };
          if (dom_snapshot) pageSourceResult.dom_snapshot = dom_snapshot;
          if (selector_map) pageSourceResult.selector_map = selector_map;
          results.push(pageSourceResult);
          continue;
        } catch (error) {
          console.error('Get page source error:', error);
          if (isMissingWorkflowTabError(error)) {
            sendWorkflowResponse({
              req_id: isOrchestratorFormat ? undefined : requestId,
              task_id: isOrchestratorFormat ? requestId : undefined,
              success: false,
              error_code: 'NO_WORKFLOW_TAB',
              error_msg: error.message
            });
            return;
          }
          sendWorkflowResponse({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'PAGE_SOURCE_ERROR',
            error_msg: `Failed to get page source: ${(error as Error).message}`
          });
          return;
        }
      }

      if (step.type === 'close_current_tab') {
        try {
          const tabIdentifier = (step as any).tab_identifier;
          const maybeTabId =
            (typeof tabIdentifier === 'number' ? tabIdentifier : undefined) ??
            workflowTabId ??
            (typeof (message as any)?.data?.current_tab_id === 'number'
              ? (message as any).data.current_tab_id
              : undefined);

          if (maybeTabId === undefined) {
            results.push({
              type: 'close_current_tab',
              closed: false,
              reason: 'no_tab_id_available',
              success: true,
            });
            continue;
          }

          const closeResult = await closeExactWorkflowTab(maybeTabId, (targetTabId) =>
            guardedBrokerSideEffect(
              brokerLease,
              'chrome.tabs.remove workflow close_current_tab',
              () => chrome.tabs.remove(targetTabId),
            )
          );

          if (workflowTabId === maybeTabId) {
            commitWorkflowTabIdForLease(
              brokerLease,
              setSessionWorkflowTabId,
              undefined,
              'clear workflow close_current_tab'
            );
          }

          results.push({
            type: 'close_current_tab',
            tabId: maybeTabId,
            closed: closeResult.closed,
            already_missing: closeResult.alreadyMissing,
            success: true,
          });
          continue;
        } catch (error: any) {
          console.error('close_current_tab error:', error);
          sendWorkflowResponse({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'TAB_CLOSE_ERROR',
            error_msg: `Failed to close tab: ${error?.message || String(error)}`,
          });
          return;
        }
      }

      if (step.type === 'take_screenshot') {
        try {
          if (workflowTabId === undefined) {
            throw new Error('No workflow tab available for screenshot');
          }

          let dataUrl = await guardedBrokerSideEffect(
            brokerLease,
            'captureScreenshotForTab workflow',
            () => captureScreenshotForTab(workflowTabId!, {
              format: (step as any).format,
              quality: (step as any).quality,
              selector: (step as any).selector,
              fullPage: (step as any).full_page,
            })
          );

          const wantAnnotate = (step as any).annotate === true;
          let annotations: ScreenshotAnnotationRect[] | undefined;
          let annotateError: string | undefined;
          if (wantAnnotate) {
            try {
              const maxLabels = clampAnnotateMaxLabels((step as any).annotate_max_labels);
              const maxElements = clampAnnotateMaxElements((step as any).annotate_max_elements);

              await guardedBrokerSideEffect(
                brokerLease,
                'waitForTabComplete workflow screenshot annotate',
                () => waitForTabComplete(workflowTabId!, 15000).catch(() => {})
              );
              await guardedBrokerSideEffect(
                brokerLease,
                'ensureContentReady workflow screenshot annotate',
                () => ensureContentReady(workflowTabId!, 'contentScript.js', 8000).catch(() => {})
              );

              const domResp: any = await guardedBrokerSideEffect(
                brokerLease,
                'sendMessageTopFrameWithRetry workflow screenshot annotate',
                () => sendMessageTopFrameWithRetry(
                  workflowTabId!,
                  attachBrokerLeaseToMessage(
                    {
                      cmd: 'get_dom_snapshot',
                      req_id: `${requestId}-dom`,
                      payload: { options: { maxElements, highlightElements: false } },
                    },
                    brokerLease
                  ),
                  { attempts: 2, timeoutMs: 8000, signal: brokerLease?.abortController.signal }
                )
              );
              const domSnapshot = domResp?.dom_snapshot;

              const collected = collectAnnotationRectsFromSnapshot(domSnapshot, maxLabels);
              annotations = collected.rects;
              if (annotations.length > 0) {
                dataUrl = await annotateScreenshotDataUrl(
                  dataUrl,
                  annotations,
                  collected.viewport,
                  normalizeScreenshotFormat((step as any).format),
                  (step as any).quality
                );
              } else {
                annotateError = 'no_spatial_info_in_snapshot';
              }
            } catch (e: any) {
              annotateError = e?.message || String(e);
            }
          }

          results.push({
            type: 'screenshot',
            format: normalizeScreenshotFormat((step as any).format),
            full_page: !!(step as any).full_page,
            data_url: dataUrl,
            annotated: wantAnnotate && !annotateError,
            annotations: annotations?.map(a => ({ ref: a.ref, idx: a.idx, bbox: { x: a.x, y: a.y, width: a.width, height: a.height } })),
            annotate_error: annotateError,
          });
          continue;
        } catch (error: any) {
          console.error('Screenshot error:', error);
          sendWorkflowResponse({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'SCREENSHOT_ERROR',
            error_msg: `Failed to take screenshot: ${error?.message || String(error)}`
          });
          return;
        }
      }

      // For non-navigation steps, execute via content script
      let tabId: number;
      if (workflowTabId !== undefined) {
        tabId = workflowTabId;
        console.log(`Using cached workflow tab ID for content script: ${tabId}`);
      } else {
        if (!mayUseActiveTab) {
          sendWorkflowResponse({
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: 'NO_WORKFLOW_TAB',
            error_msg: buildMissingWorkflowTabError(workflowSessionId, step.type || 'content-script step')
          });
          return;
        }
        tabId = await guardedBrokerSideEffect(
          brokerLease,
          'get active tab workflow content-script step',
          () => getActiveTabIdOrThrow(step.type || 'content-script step')
        );
        commitWorkflowTabIdForLease(
          brokerLease,
          setSessionWorkflowTabId,
          tabId,
          'bind workflow content-script step'
        );
      }

      // Check if we're on a valid page (not extension pages, chrome:// pages, etc.)
      const tab = await guardedBrokerSideEffect(
        brokerLease,
        'chrome.tabs.get workflow content-script step',
        () => chrome.tabs.get(tabId)
      );
      if (!tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://')) {
        console.error(`Cannot execute content script on ${tab.url || 'invalid URL'}`);
        sendWorkflowResponse({
          req_id: isOrchestratorFormat ? undefined : requestId,
          task_id: isOrchestratorFormat ? requestId : undefined,
          success: false,
          error_code: 'INVALID_PAGE',
          error_msg: `Cannot execute actions on ${tab.url?.startsWith('chrome-extension://') ? 'extension' : 'system'} pages. Please navigate to a valid website first.`
        });
        return;
      }

      try {
        // Ensure content script is ready before sending message
        await guardedBrokerSideEffect(
          brokerLease,
          'ensureContentReady workflow content-script dispatch',
          () => ensureContentReady(tabId, 'contentScript.js', 8000)
        );

        // Send message to content script (target top frame)
        const response = await guardedBrokerSideEffect(
          brokerLease,
          'sendMessageTopFrameWithRetry workflow content-script dispatch',
          () => sendMessageTopFrameWithRetry(tabId, stepMessage, { attempts: 3, timeoutMs: messageTimeoutForStep(step), signal: brokerLease?.abortController.signal })
        );
        if (!response.success) {
          // Step failed, stop workflow. Keep the response compact by default; snapshots are optional.
          const errResp: any = {
            req_id: isOrchestratorFormat ? undefined : requestId,
            task_id: isOrchestratorFormat ? requestId : undefined,
            success: false,
            error_code: response.error_code || 'STEP_FAILED',
            error_msg: `Step ${i + 1} failed: ${response.error_msg || 'Unknown error'}`,
            current_url: response.current_url
          };
          if (includeDomSnapshot) {
            errResp.dom_snapshot = response.dom_snapshot;
            errResp.dom_hash = response.dom_hash;
          }
          sendWorkflowResponse(errResp);
          return;
        }

        if (response.result) {
          results.push(response.result);
        }

        // Track the latest snapshot (optionally returned to broker at the end).
        // Do NOT push snapshots into `results` (it can easily exceed native messaging limits).
        if (response.dom_snapshot) {
          latestDomSnapshot = response.dom_snapshot;
          latestDomHash = response.dom_hash;
        }

        // If the step triggered a navigation, wait for it to settle so the next step doesn't
        // hit "Could not establish connection. Receiving end does not exist." during load.
        // Keep this generic: we only wait when the tab is actually loading.
        try {
          const maybeNavSteps = new Set(['click_element', 'submit_input', 'press_key', 'press_special_key']);
          if (maybeNavSteps.has(step.type)) {
            const settleTimeout = step.timeout_ms || step.timeoutMs || 15000;
            const pollStart = Date.now();

            // A short polling window catches the common race where navigation starts just after
            // we check tab.status once.
            while (Date.now() - pollStart < 1500) {
              const after = await guardedBrokerSideEffect(
                brokerLease,
                'chrome.tabs.get workflow post-step poll',
                () => chrome.tabs.get(tabId)
              );
              if (after.status === 'loading') break;
              await guardedBrokerSideEffect(
                brokerLease,
                'post-step poll delay workflow',
                () => new Promise(r => setTimeout(r, 150))
              );
            }

            // If a navigation is in progress, wait for it. Otherwise, still re-ensure content
            // readiness once more to handle fast redirects.
            const after = await guardedBrokerSideEffect(
              brokerLease,
              'chrome.tabs.get workflow post-step settle',
              () => chrome.tabs.get(tabId)
            );
            if (after.status === 'loading') {
              await guardedBrokerSideEffect(
                brokerLease,
                'waitForNavigation workflow post-step settle',
                () => waitForNavigation(tabId, 'domcontentloaded', settleTimeout)
              );
            }
            await guardedBrokerSideEffect(
              brokerLease,
              'ensureContentReady workflow post-step settle',
              () => ensureContentReady(tabId, 'contentScript.js', 8000)
            );
          }
        } catch (e) {
          console.warn('Post-step navigation settle failed (continuing):', e);
        }
      } catch (error) {
        if (brokerLease?.cancelled) return;
        console.error(`Error executing step ${i + 1}:`, error);
        sendWorkflowResponse({
          req_id: isOrchestratorFormat ? undefined : requestId,
          task_id: isOrchestratorFormat ? requestId : undefined,
          success: false,
          error_code: 'STEP_EXECUTION_ERROR',
          error_msg: `Step ${i + 1} error: ${(error as Error).message}`
        });
        return;
      }

      // Small delay between steps
      await guardedBrokerSideEffect(
        brokerLease,
        'workflow inter-step delay',
        () => new Promise(resolve => setTimeout(resolve, 100))
      );
    }

    // All steps completed successfully
    // Get the current URL from the active tab
    let currentUrl = '';
    if (workflowTabId !== undefined) {
      try {
        const tab = await guardedBrokerSideEffect(
          brokerLease,
          'chrome.tabs.get workflow final current_url',
          () => chrome.tabs.get(workflowTabId!)
        );
        currentUrl = tab.url || '';
      } catch (e) {
        console.warn('Could not get current URL:', e);
      }
    }

    // Format response with HTML content for broker client compatibility
    const response: any = {
      req_id: isOrchestratorFormat ? undefined : requestId,
      task_id: isOrchestratorFormat ? requestId : undefined,
      success: true,
      result: { results },
      current_url: currentUrl,
      current_tab_id: workflowTabId
    };

    // Include latest DOM snapshot only when requested (or default behavior).
    // This keeps responses smaller and prevents native host disconnects on heavy pages.
    if (includeDomSnapshot && latestDomSnapshot) {
      response.dom_snapshot = latestDomSnapshot;
      response.dom_hash = latestDomHash;
    }

    // Also include HTML content in expected format for broker client compatibility
    const htmlResults = results.filter(r => r.type === 'page_source' && r.html);
    if (htmlResults.length > 0) {
      response.html_content = htmlResults[htmlResults.length - 1].html; // Use latest HTML
      response.steps = results.map(r => {
        if (r.type === 'page_source') {
          return { data: { html_content: r.html } };
        } else {
          return { data: r };
        }
      });
    }

    sendWorkflowResponse(response);

  } catch (error) {
    if (brokerLease?.cancelled) return;
    console.error('Workflow execution error:', error);
    sendWorkflowResponse({
      req_id: isOrchestratorFormat ? undefined : requestId,
      task_id: isOrchestratorFormat ? requestId : undefined,
      success: false,
      error_code: 'WORKFLOW_ERROR',
      error_msg: (error as Error).message
    });
  }
}

function runtimeSenderSummary(sender: chrome.runtime.MessageSender): Record<string, any> {
  return {
    id: sender.id || null,
    tabId: sender.tab?.id ?? null,
    frameId: sender.frameId ?? null,
    url: sender.url ? '[redacted]' : null,
  };
}

function isOwnExtensionSender(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === chrome.runtime.id;
}

function isPopupOrExtensionPageSender(sender: chrome.runtime.MessageSender): boolean {
  return isOwnExtensionPageSender(sender, chrome.runtime.id, chrome.runtime.getURL(''));
}

function isContentScriptSender(sender: chrome.runtime.MessageSender): boolean {
  return isOwnExtensionSender(sender) && typeof sender.tab?.id === 'number';
}

function rejectRuntimeSender(
  cmd: string,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: any) => void
): void {
  logWarn('Rejected runtime message from unauthorized sender', {
    cmd,
    sender: runtimeSenderSummary(sender),
  });
  sendResponse({
    success: false,
    ok: false,
    error: `Unauthorized sender for ${cmd}`,
  });
}

function requirePopupSender(
  cmd: string,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: any) => void
): boolean {
  if (isPopupOrExtensionPageSender(sender)) return true;
  rejectRuntimeSender(cmd, sender, sendResponse);
  return false;
}

function requireContentSender(
  cmd: string,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: any) => void
): boolean {
  if (isContentScriptSender(sender)) return true;
  rejectRuntimeSender(cmd, sender, sendResponse);
  return false;
}

async function updateAutomationBadge(snapshot:any|null){const b=fleet.updateNotice().updateNeeded?UPDATE_BADGE:badgeForState(snapshot?{reachable:true,paused:snapshot.paused,runningCount:snapshot.now_running?1:0,lastRunFailed:snapshot.recent_runs?.[0]?.status==='failed',flaggedWorkflows:snapshot.flagged_workflows}:{reachable:false});await chrome.action.setBadgeText({text:b.text});await chrome.action.setBadgeBackgroundColor({color:b.color});}

function isWorkflowSessionTab(tabId: number): boolean {
  if (lentTabs.has(tabId) || sharedTabs?.owns(tabId) || productionTabs?.owns(tabId)) return true;
  for (const state of workflowSessions.values()) if (state.workflowTabId === tabId) return true;
  return false;
}
// Saved pages (WAS-T-0060, saved/): read in the tab with scripts of the extension, kept in this browser
// until the server has them.
const SAVE_ALARM = 'rzn-saved-pages';
const signedInPerson = async () => {
  const { machine_signed_in, server_url, user_id } = await accountState();
  return machine_signed_in && server_url && user_id ? { server_url, user_id } : null;
};
const libraryKey = (person: { server_url: string; user_id: string }) => `saved_library ${person.server_url} ${person.user_id}`;
const savedLibrary = createLibrary({
  call: personRequest,
  ids: {
    get: async person => (await chrome.storage.local.get(libraryKey(person)))[libraryKey(person)],
    set: (person, ids) => ids ? chrome.storage.local.set({ [libraryKey(person)]: ids }) : chrome.storage.local.remove(libraryKey(person)),
  },
});
const savedQueue = createQueue({
  store: idbPageStore(), library: savedLibrary, person: signedInPerson,
  wakeAt: async at => { if (at === null) await chrome.alarms.clear(SAVE_ALARM); else await chrome.alarms.create(SAVE_ALARM, { when: Math.max(at, Date.now() + 1_000) }); },
});
const saver = createSaver({
  queue: savedQueue, library: savedLibrary, person: signedInPerson, isWorkTab: isWorkflowSessionTab,
  watch: async tabId => { await chrome.scripting.executeScript({ target: { tabId }, func: watchScroll, args: [1_500, 4_000] }); },
});
const warnSaved = (error: unknown) => console.warn('[Saved]', error);
const savesPages = !RZN_STANDALONE_FIXTURE && !__RZN_DOCUMENT_CAPTURE__;
const pageOpened = (tabId: number, event: 'load' | 'move' | 'scroll' = 'load') => { void saver.opened(tabId, event).catch(warnSaved); };

/** The keyboard shortcut: the popup is closed, so the button at the top of the browser shows the result. */
async function saveByKeyboard(tabId: number): Promise<void> {
  const show = async (text: string, title: string, color: string) => {
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setTitle({ tabId, title });
  };
  await show('…', 'Saving…', '#6b7280');
  const page = await saver.press(tabId);
  await show(page.state === 'saved' ? '✓' : page.state === 'waiting' ? '…' : '!', pageStatus(page), page.state === 'saved' ? '#15803d' : page.state === 'waiting' ? '#6b7280' : '#b91c1c');
  setTimeout(() => {
    void chrome.action.setBadgeText({ tabId, text: null as any }).catch(() => {});
    void chrome.action.setTitle({ tabId, title: '' }).catch(() => {});
  }, 4_000);
}

if (savesPages) {
  if (guardListener(chrome.commands?.onCommand, 'chrome.commands.onCommand')) {
    chrome.commands.onCommand.addListener((command, tab) => { if (command === 'save-page' && tab?.id !== undefined) void saveByKeyboard(tab.id).catch(warnSaved); });
  }
  if (guardListener(chrome.webNavigation?.onCompleted, 'chrome.webNavigation.onCompleted')) {
    chrome.webNavigation.onCompleted.addListener(({ tabId, frameId }) => { if (frameId === 0) pageOpened(tabId); });
  }
  // The address changed without a load; `#/…` addresses report themselves as the second one.
  const moved = ({ tabId, frameId }: { tabId: number; frameId: number }) => { if (frameId === 0) pageOpened(tabId, 'move'); };
  if (guardListener(chrome.webNavigation?.onHistoryStateUpdated, 'chrome.webNavigation.onHistoryStateUpdated')) chrome.webNavigation.onHistoryStateUpdated.addListener(moved);
  if (guardListener(chrome.webNavigation?.onReferenceFragmentUpdated, 'chrome.webNavigation.onReferenceFragmentUpdated')) chrome.webNavigation.onReferenceFragmentUpdated.addListener(moved);
  if (guardListener(chrome.runtime?.onMessage, 'chrome.runtime.onMessage')) {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      // The person stopped scrolling a page of posts (watchScroll): read what it shows now.
      if (message?.cmd === RENDERED_MESSAGE) {
        if (isContentScriptSender(sender) && sender.frameId === 0) pageOpened(sender.tab!.id!, 'scroll');
        return false;
      }
      if (message?.cmd !== SAVED_PAGES_CMD) return false;
      if (!requirePopupSender(message.cmd, sender, sendResponse)) return false;
      void saver.answer(message).then(sendResponse);
      return true;
    });
  }
  chrome.alarms?.onAlarm?.addListener(alarm => { if (alarm?.name === SAVE_ALARM) void savedQueue.run().catch(warnSaved); });
  chrome.runtime.onStartup?.addListener(() => { void savedQueue.run(true).catch(warnSaved); });
  self.addEventListener('online', () => { void savedQueue.run(true).catch(warnSaved); });
  // Signing in sends what waited for it; signing out (the whole record goes) drops the copies kept here.
  chrome.storage.onChanged?.addListener((changes, area) => {
    const account = area === 'local' ? changes[ACCOUNT_KEY] : undefined;
    if (!account || (account.oldValue?.user_id === account.newValue?.user_id && !!account.oldValue?.refresh_token === !!account.newValue?.refresh_token)) return;
    void savedQueue.tidy(!account.newValue).then(() => savedQueue.run(true)).catch(warnSaved);
  });
  void savedQueue.tidy().then(() => savedQueue.run()).catch(warnSaved);
}

// Handle native input messages from content script
if (guardListener(chrome.runtime?.onMessage, 'chrome.runtime.onMessage')) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (RZN_STANDALONE_FIXTURE) {
    const method = message?.method;
    if (message?.cmd !== 'fleet_account' || (method !== 'account.status' && method !== 'account.helper')) {
      sendResponse({ success: false, error: 'Only account status is available in this offline fixture' });
      return false;
    }
    void fleet.handleMessage(message, sender).then(async reply => {
      if (method !== 'account.status' || !reply.success) return reply;
      // Check the real packaged runner, and report its result through the normal account API.
      const runnerReady = await loadRunner().then(() => true, (error) => {
        console.error('[standalone fixture] Runner failed to load:', error);
        return false;
      });
      return { ...reply, result: { ...reply.result, runner_ready: runnerReady } };
    }).then(sendResponse, () => sendResponse({ success: false, error: 'Account status is unavailable' }));
    return true;
  }
  if (typeof message?.cmd === 'string' && /^(?:demo_)?job_/.test(message.cmd)) {
    sendResponse({ success: false, error_code: 'native_port_required' });
    return false;
  }
  if (message?.cmd === 'fleet_account') {
    void fleet.handleMessage(message, sender).then(sendResponse);
    return true;
  }
  if (message?.cmd === 'supervisor_rpc') {
    if (!requirePopupSender(message.cmd, sender, sendResponse)) return false;
    const method = message.payload?.method || '<missing>';
    const timeoutMs = method === 'diagnostics.export' ? 65_000 : method === 'logs.tail' ? 35_000 : 12_000;
    void (async () => {
      try {
        const runId = message.payload?.params?.run_id;
        if (method === 'runs.cancel' && agentSessions?.list().some(session => session.id === runId)) {
          sendResponse({success:true, result:{ok:await agentSessions.stop(runId), run_id:runId}});
          return;
        }
        const response:any = await callNativeHostControl('supervisor_rpc', message.payload || {}, {timeoutMs});
        if ((method === 'status.snapshot' || method === 'runs.list') && response?.result) {
          const sessions = (agentSessions?.list() ?? []).map(session => ({
            run_id:session.id, workflow_id:'Agent session', origin:'agent', site:session.site,
            started_at:session.started_at_ms, status:session.status,
          }));
          response.result.agent_sessions = sessions;
          if (method === 'status.snapshot') {
            response.result.now_running ??= sessions[0] ?? null;
            void updateAutomationBadge(response.result);
          }
        }
        sendResponse(response);
      } catch (error:any) {
        void updateAutomationBadge(null);
        sendResponse({success:false, error_code:'SUPERVISOR_UNREACHABLE', transport_error:true,
          error:method + ': ' + String(error?.message || error)});
      }
    })();
    return true;
  }
  // Forward content logs into native logger and console
  if (message && message.type === 'CONTENT_LOG') {
    try {
      const lvl = message.level || 'info';
      const msg = message.message || '';
      const meta = { context: message.context, ...message.metadata };
      if (lvl === 'error') console.error('[RZN:CS]', msg, meta);
      else if (lvl === 'warn') console.warn('[RZN:CS]', msg, meta);
      else if (lvl === 'info') console.info('[RZN:CS]', msg, meta);
      else console.debug('[RZN:CS]', msg, meta);
      // Also send to broker unified log if native host is connected
      try {
        logInfo(`[CS] ${msg}`, meta);
      } catch {}
      sendResponse({ ok: true });
    } catch (e: any) {
      sendResponse({ ok: false, error: e?.message || String(e) });
    }
    return true;
  }

  if (message && message.type === 'RZN_WAKE_NATIVE') {
    try {
      if (message.resetTerminal === true) {
        nativeReconnectSlowMode = false;
        reconnectAttempts = 0;
        clearReconnectTimer();
      }
      if (!nativePort) {
        if (message.resetTerminal === true) connectToNative();
        else scheduleReconnect();
      }
      sendResponse({
        ok: true,
        nativeHostConnected: nativeHostConfirmed(),
        host: brokerHostInUse || null,
      });
    } catch (e: any) {
      sendResponse({ ok: false, error: e?.message || String(e) });
    }
    return true;
  }

  if (message.cmd === 'rzn_system_notification') {
    (async () => {
      try {
        const title = String(message.title || 'RZN Automation');
        const body = String(message.message || 'Manual intervention required.');
        const notificationId = await createSystemNotification(title, body);
        sendResponse({ success: true, notificationId });
      } catch (error: any) {
        sendResponse({ success: false, error: error?.message || String(error) });
      }
    })();
    return true;
  }

  if (message.cmd === 'take_screenshot') {
    if (!requireContentSender(message.cmd, sender, sendResponse)) return false;
    (async () => {
      try {
        const tabId = sender?.tab?.id;

        if (tabId === undefined) {
          throw new Error('No sender tab available for content screenshot');
        }

        let dataUrl = await captureScreenshotForTab(tabId, {
          format: (message as any).format,
          quality: (message as any).quality,
          selector: (message as any).selector,
          fullPage: (message as any).full_page,
        });

        const wantAnnotate = (message as any).annotate === true;
        let annotations: ScreenshotAnnotationRect[] | undefined;
        let annotateError: string | undefined;
        if (wantAnnotate) {
          try {
            const maxLabels = clampAnnotateMaxLabels((message as any).annotate_max_labels);
            const maxElements = clampAnnotateMaxElements((message as any).annotate_max_elements);

            await waitForTabComplete(tabId, 15000).catch(() => {});
            await ensureContentReady(tabId, 'contentScript.js', 8000).catch(() => {});

            const reqId = (message as any).req_id || `screenshot-${Date.now()}`;
            const domResp: any = await sendMessageTopFrameWithRetry(
              tabId,
              {
                cmd: 'get_dom_snapshot',
                req_id: `${reqId}-dom`,
                payload: { options: { maxElements, highlightElements: false } },
              },
              { attempts: 2, timeoutMs: 8000 }
            );
            const domSnapshot = domResp?.dom_snapshot;
            const collected = collectAnnotationRectsFromSnapshot(domSnapshot, maxLabels);
            annotations = collected.rects;
            if (annotations.length > 0) {
              dataUrl = await annotateScreenshotDataUrl(
                dataUrl,
                annotations,
                collected.viewport,
                normalizeScreenshotFormat((message as any).format),
                (message as any).quality
              );
            } else {
              annotateError = 'no_spatial_info_in_snapshot';
            }
          } catch (e: any) {
            annotateError = e?.message || String(e);
          }
        }

        sendResponse({
          success: true,
          dataUrl,
          annotated: wantAnnotate && !annotateError,
          annotations: annotations?.map(a => ({ ref: a.ref, idx: a.idx, bbox: { x: a.x, y: a.y, width: a.width, height: a.height } })),
          annotate_error: annotateError,
        });
      } catch (error: any) {
        sendResponse({ success: false, error: error?.message || String(error) });
      }
    })();
    return true;
  }

  if (message.cmd === 'eval_with_scripting') {
    if (!requireContentSender(message.cmd, sender, sendResponse)) return false;
    (async () => {
      try {
        const response = await runScriptingEval(sender, message);
        sendResponse({
          success: true,
          execution_backend: response.execution_backend,
          requested_world: response.requested_world,
          result: response.result,
        });
      } catch (error: any) {
        sendResponse({ success: false, error: error?.message || String(error) });
      }
    })();
    return true;
  }

  if (message.cmd === 'eval_with_cdp') {
    if (!requireContentSender(message.cmd, sender, sendResponse)) return false;
    (async () => {
      try {
        const response = await runCdpEval(sender, message);
        sendResponse({
          success: true,
          execution_backend: response.execution_backend,
          requested_world: response.requested_world,
          result: response.result,
        });
      } catch (error: any) {
        sendResponse({ success: false, error: error?.message || String(error) });
      }
    })();
    return true;
  }

  if (message.cmd === 'download_image') {
    if (!requireContentSender(message.cmd, sender, sendResponse)) return false;
    // Handle image download request
    console.log('Downloading image request:', {
      req_id: message.req_id,
      has_url: typeof message.url === 'string' && message.url.length > 0,
      filename: message.filename,
    });
    chrome.downloads.download({
      url: message.url,
      filename: message.filename,
      saveAs: false,
      conflictAction: 'uniquify'
    }, (downloadId) => {
      if (chrome.runtime.lastError) {
        console.error('Download failed:', chrome.runtime.lastError);
        sendResponse({ success: false, error: chrome.runtime.lastError.message });
      } else {
        console.log('Download started:', downloadId);
        sendResponse({ success: true, downloadId: downloadId });
      }
    });
    return true; // Keep message channel open for async response
  } else if (message.cmd === 'native_input') {
    // The native host has no native_input handler; answer immediately so the content-side
    // probe falls back to DOM input instead of waiting on a callback that never resolves.
    sendResponse({ ok: false, error: 'native input is not supported by the native host' });
    return false;
  } else if (message.cmd === 'export_flight_recorder') {
    if (!requireContentSender(message.cmd, sender, sendResponse)) return false;
    // Handle flight recorder export request
    console.log('[Background] Exporting flight recorder session');

    (async () => {
      try {
        // Get the active tab to request export
        const tab = await getActiveBrowserTab();
        if (!tab.id) throw new Error('No active tab found');

        // Request export from content script
        const response = await chrome.tabs.sendMessage(tab.id, { cmd: 'export_recorder_data' });

        if (response.success) {
          // Create download
          const blob = new Blob([response.data], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const filename = `rzn-debug-${response.session_id}-${new Date().toISOString().slice(0, 19)}.json`;

          chrome.downloads.download({
            url: url,
            filename: filename,
            saveAs: true,
            conflictAction: 'uniquify'
          }, (downloadId) => {
            URL.revokeObjectURL(url);
            if (chrome.runtime.lastError) {
              console.error('Flight recorder export failed:', chrome.runtime.lastError);
              sendResponse({ success: false, error: chrome.runtime.lastError.message });
            } else {
              console.log(`Flight recorder exported as ${filename}`);
              sendResponse({ success: true, filename, downloadId });
            }
          });
        } else {
          sendResponse({ success: false, error: response.error });
        }
      } catch (error: any) {
        console.error('Flight recorder export failed:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true; // Keep message channel open for async response
  } else if (message.action === 'press_key_cdp') {
    if (!requireContentSender(message.action, sender, sendResponse)) return false;
    // Handle first-class press_key action using CDP
    console.log('Handling press_key_cdp:', { req_id: message.req_id, has_key: !!message.key });

    (async () => {
      try {
        const targetTabId = await resolveMessageTargetTab(sender);
        const { handlePressKey } = await import('./actions/press_key');
        const result = await runWithAttachedCdpTab(targetTabId, async () =>
          handlePressKey({
            key: message.key,
            tabId: targetTabId,
            manageDebuggerLifecycle: false,
          })
        );
        sendResponse({ success: true, ...result });
      } catch (error: any) {
        console.error('press_key_cdp failed:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true; // Keep message channel open for async response
  } else if (message.action === 'type_text_cdp') {
    if (!requireContentSender(message.action, sender, sendResponse)) return false;
    console.log('Handling type_text_cdp');

    (async () => {
      try {
        const assertActive = () => {
          const leaseId = typeof message.lease_id === 'string' ? message.lease_id.trim() : '';
          if (!leaseId) return;
          const lease = brokerRequestLeasesById.get(leaseId);
          if (!lease || (message.req_id && lease.requestId !== message.req_id)) {
            throw new Error('type_text_cdp request lease is stale');
          }
          assertBrokerLeaseCurrent(lease, 'type_text_cdp input');
        };
        assertActive();
        const targetTabId = await resolveMessageTargetTab(sender);
        const { handleTypeText } = await import('./actions/type_text');
        const result = await runWithAttachedCdpTab(targetTabId, async () => {
          assertActive();
          return handleTypeText({
            text: message.text,
            tabId: targetTabId,
            manageDebuggerLifecycle: false,
            assertActive,
          });
        });
        sendResponse({ success: true, ...result });
      } catch (error: any) {
        console.error('type_text_cdp failed:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true; // Keep message channel open for async response
  } else if (message.cmd === 'rzn_fetch_ax_slice') {
    if (!requireContentSender(message.cmd, sender, sendResponse)) return false;
    // Handle AX slice request for accessibility-first DOM capture
    console.log('Handling rzn_fetch_ax_slice:', {
      req_id: message.req_id,
      maxNodes: message.maxNodes,
      viewportOnly: !!message.viewportOnly,
    });

    (async () => {
      try {
        const nodes = await withCdpLock(sender.tab?.id ?? 0, async () =>
          fetchAXSlice(message.maxNodes ?? 150, !!message.viewportOnly)
        );
        sendResponse({ ok: true, nodes });
      } catch (error: any) {
        console.error('rzn_fetch_ax_slice failed:', error);
        sendResponse({ ok: false, error: error.message });
      }
    })();

    return true; // Keep message channel open for async response
  } else if (message.cmd === 'get_ax_tree') {
    if (!requireContentSender(message.cmd, sender, sendResponse)) return false;
    (async () => {
      await loadWorkflowSessionsFromStorage();
      const workflowSessionId = normalizeSessionId(resolveSessionId(message));
      let workflowTabId = getWorkflowTabId(workflowSessionId);
      const requestedTabId = resolveRequestedTabId(message);
      if (requestedTabId !== undefined) {
        workflowTabId = requestedTabId;
        setWorkflowTabId(workflowSessionId, requestedTabId);
      }
      const setSessionWorkflowTabId = (tabId: number | undefined) => {
        workflowTabId = tabId;
        setWorkflowTabId(workflowSessionId, tabId);
      };

      const response = await getAxTreeForSession(
        message,
        workflowSessionId,
        workflowTabId,
        setSessionWorkflowTabId
      );
      sendResponse(response);
    })();
    return true;
  } else if (message.cmd === 'set_flags') {
    if (!requireContentSender(message.cmd, sender, sendResponse)) return false;
    (async () => {
      sendResponse(await setFlagsForMessage(message));
    })();
    return true; // Keep channel open for async response
  }
  });
}

/**
 * Fetch AX slice by iterating through all frame sessions
 * Returns compact accessibility nodes from all frames
 */
async function fetchAXSlice(maxNodes = 150, viewportOnly = true): Promise<any[]> {
  const tab = await getActiveBrowserTab();
  if (!tab?.id) {
    throw new Error('No active tab found');
  }

  const tabId = tab.id;
  if (!(await isCDPEnabledForTab(tabId))) {
    throw new Error('CDP disabled for this tab/domain');
  }
  await frameRouter.attachToTab(tabId);
  await extendCDPLease(tabId);

  try {
    const frames = frameRouter.getFrameSessionsForTab(tabId);
    const stitched: any[] = [];

    console.log(`[AXSlice] Processing ${frames.length} frame sessions for tab ${tabId}`);

    for (const { target, frameId } of frames) {
      try {
        console.log(`[AXSlice] Processing frame ${frameId}${target.sessionId ? ` with session ${target.sessionId}` : ''}`);

      // Enable domains for this session
      const { cdpClient } = await import('./cdp/cdpClient');
      await cdpClient.enableDomains(target, ['Accessibility', 'DOM']);

      // Get accessibility tree for this frame
      const axResult = await cdpClient.sendCommand<any>(target, 'Accessibility.getFullAXTree', {});
      if (!axResult?.nodes) {
        console.warn(`[AXSlice] No AX nodes found for frame ${frameId}`);
        continue;
      }

      // Convert to candidates for processing
      const candidates: Array<{
        role: string;
        name?: string;
        frameId: string;
        backendNodeId: number;
      }> = [];

      for (const node of axResult.nodes) {
        const role = node.role?.value as string | undefined;
        if (!role || role === 'generic' || role === 'none') continue;

        const backendNodeId = node.backendDOMNodeId ?? node.backendNodeId;
        if (!backendNodeId) continue;

        const name = node.name?.value as string | undefined;
        candidates.push({ role, name, frameId, backendNodeId });

        // Stop if we have enough candidates across all frames
        if (stitched.length + candidates.length >= maxNodes * 2) break;
      }

      // Process candidates to compute bounds and filter by viewport
      for (const candidate of candidates) {
        if (stitched.length >= maxNodes) break;

        let bounds: { x: number; y: number; w: number; h: number } | undefined;
        let actionable = false;

        try {
          // Push backend node to frontend to get nodeId
          const pushResult = await cdpClient.sendCommand<any>(
            target,
            'DOM.pushNodesByBackendIdsToFrontend', 
            { backendNodeIds: [candidate.backendNodeId] }
          );

          const nodeId = pushResult?.nodeIds?.[0];
          if (!nodeId) continue;

          // Get box model for bounds
          const boxModel = await cdpClient.sendCommand<any>(
            target,
            'DOM.getBoxModel', 
            { nodeId }
          );

          const quad = boxModel?.model?.content ?? boxModel?.model?.border;
          if (quad && quad.length >= 8) {
            const xs = [quad[0], quad[2], quad[4], quad[6]];
            const ys = [quad[1], quad[3], quad[5], quad[7]];
            const x = (Math.min(...xs) + Math.max(...xs)) / 2;
            const y = (Math.min(...ys) + Math.max(...ys)) / 2;
            const w = Math.abs(Math.max(...xs) - Math.min(...xs));
            const h = Math.abs(Math.max(...ys) - Math.min(...ys));
            bounds = { x, y, w, h };
          }
        } catch (error) {
          // Skip nodes that can't be processed
          console.debug(`[AXSlice] Failed to process node ${candidate.backendNodeId}:`, error);
          continue;
        }

        // Skip offscreen elements if viewport filtering is enabled
        if (viewportOnly && bounds) {
          const inViewport = 
            bounds.y + bounds.h > 0 && 
            bounds.x + bounds.w > 0 &&
            bounds.y < tab.height! && 
            bounds.x < tab.width!;

          if (!inViewport) continue;
        }

        // Determine if element is actionable
        actionable = [
          'button', 'link', 'textbox', 'combobox', 'menuitem', 
          'switch', 'checkbox', 'radio', 'tab', 'option'
        ].includes(candidate.role.toLowerCase());

        stitched.push({
          role: candidate.role,
          name: candidate.name,
          frameId: candidate.frameId,
          backendNodeId: candidate.backendNodeId,
          bounds,
          actionable
        });
      }

    } catch (error) {
      console.warn(`[AXSlice] Error processing frame ${frameId}:`, error);
      // Continue with other frames
    }

    if (stitched.length >= maxNodes) break;
  }

    console.log(`[AXSlice] Collected ${stitched.length} AX nodes from ${frames.length} frames`);
    return stitched.slice(0, maxNodes);
  } finally {
    await forceDetachCDP(tabId).catch(() => {
      console.warn(`Failed to detach CDP from tab ${tabId} after AX slice`);
    });
  }
}

// Export for testing
(globalThis as any).__test_fetchAXSlice = fetchAXSlice;
