// The extension reloads itself when the manifest on disk names a different version than the one
// running (backend docs/plans/browser-fleet/open-pool.md section 5.1, BFL-T-0049). It ends the
// manual reload after every local build and is the last step of every self-update.
//
// - Checked every 5 s while a dashboard page is open, on each fleet check-in alarm, and once per
//   worker start.
// - Never during a job: with the gate held or a job running it waits, at most 10 minutes; then the
//   running job is given back as interrupted (the normal requeue) and the extension reloads.
// - A manifest that cannot be read or parsed (a build half written) means no reload this tick.
// - Never twice for the same on-disk version: the version reloaded for is kept in
//   `chrome.storage.local` (a reload clears `chrome.storage.session`).
// - After a reload or update, open tabs of catalog sites get the content script again, so the
//   next job there needs no manual refresh.

import { assetPath, assetURL } from '../assetPath';
import { TOP_SITES } from './accounts_list';
import { chromeKeyValueStore, idbCatalogStorage, type CatalogStorage, type KeyValueStore } from './catalog';
import { CHECK_IN_ALARM } from './client';
import type { JobGate } from './gate';

export const SELF_RELOAD_KEY = 'fleet.selfReload';
export const DASHBOARD_TICK_MS = 5_000;
export const MAX_JOB_WAIT_MS = 10 * 60_000;

/** What `chrome.storage.local` keeps across the reload. */
export interface SelfReloadRecord {
  /** The on-disk version the last reload was for. */
  reloaded_for?: string;
  /** Since when a newer version has waited for a job to end. */
  waiting_since_ms?: number;
}

export type CheckOutcome = 'same' | 'unreadable' | 'tried' | 'waiting' | 'reload' | 'forced';

export interface SelfReloadDeps {
  kv: KeyValueStore;
  runningVersion: string;
  /** The version in `manifest.json` on disk, or null when it cannot be read. */
  readDiskVersion: () => Promise<string | null>;
  /** A job runs or the gate is held. */
  busy: () => Promise<boolean>;
  /** Before a reload that cuts a job short: give the job back the normal way. */
  interrupt?: () => Promise<void>;
  reload: () => void;
  now?: () => number;
}

export interface SelfReload {
  check(): Promise<CheckOutcome>;
}

/** A Chrome manifest version (1 to 4 dot-separated integers), or null for anything else. */
export function parseManifestVersion(text: string): string | null {
  try {
    const version = JSON.parse(text)?.version;
    return typeof version === 'string' && /^\d+(\.\d+){0,3}$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

export function createSelfReload(deps: SelfReloadDeps): SelfReload {
  const now = deps.now ?? Date.now;
  let inFlight: Promise<CheckOutcome> | null = null;

  async function run(): Promise<CheckOutcome> {
    const disk = await deps.readDiskVersion().catch(() => null);
    if (!disk) return 'unreadable';
    const record = (await deps.kv.get<SelfReloadRecord>(SELF_RELOAD_KEY)) ?? {};
    if (disk === deps.runningVersion) {
      if (record.waiting_since_ms !== undefined) await deps.kv.set(SELF_RELOAD_KEY, { reloaded_for: record.reloaded_for });
      return 'same';
    }
    if (record.reloaded_for === disk) return 'tried';
    let outcome: CheckOutcome = 'reload';
    if (await deps.busy()) {
      const since = record.waiting_since_ms ?? now();
      if (now() - since < MAX_JOB_WAIT_MS) {
        if (record.waiting_since_ms === undefined) await deps.kv.set(SELF_RELOAD_KEY, { ...record, waiting_since_ms: since });
        return 'waiting';
      }
      await deps.interrupt?.().catch(() => undefined);
      outcome = 'forced';
    }
    await deps.kv.set(SELF_RELOAD_KEY, { reloaded_for: disk });
    deps.reload();
    return outcome;
  }

  return {
    check: () =>
      (inFlight ??= run().finally(() => {
        inFlight = null;
      })),
  };
}

// ---------------------------------------------------------------------------
// Catalog sites
// ---------------------------------------------------------------------------

/** The part of a hostname a site is known by: the last two labels, or the whole name for an IP or a single label. */
export function siteKey(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (/^[\d.]+$/.test(host) || host.includes(':') || !host.includes('.')) return host;
  return host.split('.').slice(-2).join('.');
}

/** The sites of the top-site list and of every held workflow (`side_effects[].scopes` and any `url`). */
export function catalogSiteKeys(manifests: unknown[]): Set<string> {
  const keys = new Set<string>(TOP_SITES.map((site) => siteKey(site.host)));
  const addHost = (value: string) => {
    const host = /^https?:\/\//i.test(value) ? safeHostname(value) : value;
    if (host && /^[a-z0-9.-]+$/i.test(host)) keys.add(siteKey(host));
  };
  const walk = (value: unknown, key = '') => {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (key === 'scopes' && typeof item === 'string') addHost(item);
        else walk(item, key);
      }
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, k);
    } else if (key === 'url' && typeof value === 'string' && /^https?:\/\//i.test(value)) {
      addHost(value);
    }
  };
  for (const manifest of manifests) walk(manifest);
  return keys;
}

function safeHostname(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** The ids of open http(s) tabs on a catalog site. */
export function catalogTabIds(tabs: Array<{ id?: number; url?: string }>, keys: Set<string>): number[] {
  return tabs.flatMap((tab) => {
    if (typeof tab.id !== 'number' || !tab.url || !/^https?:\/\//i.test(tab.url)) return [];
    const host = safeHostname(tab.url);
    return host && keys.has(siteKey(host)) ? [tab.id] : [];
  });
}

async function heldManifests(catalog: CatalogStorage): Promise<unknown[]> {
  const ids = await catalog.listWorkflowIds().catch(() => [] as string[]);
  const held = await Promise.all(ids.map((id) => catalog.getWorkflow(id).catch(() => undefined)));
  return held.flatMap((workflow) => (workflow ? [workflow.manifest] : []));
}

/** Injects the content script (and the page bridge where missing) into open catalog-site tabs. */
export async function reinjectCatalogTabs(catalog: CatalogStorage = idbCatalogStorage()): Promise<number[]> {
  const ids = catalogTabIds(await chrome.tabs.query({}), catalogSiteKeys(await heldManifests(catalog)));
  const done: number[] = [];
  for (const tabId of ids) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: [assetPath('contentScript.js')] });
      const [bridge] = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: () => (window as any).__rznPageBridgeInstalled === true,
      });
      if (bridge?.result !== true) {
        await chrome.scripting.executeScript({ target: { tabId }, files: [assetPath('pageBridge.js')], world: 'MAIN' });
      }
      done.push(tabId);
    } catch (error) {
      console.warn(`[self-reload] content script not injected into tab ${tabId}:`, error);
    }
  }
  return done;
}

// ---------------------------------------------------------------------------
// Service-worker wiring
// ---------------------------------------------------------------------------

/** The slice of the fleet boot the check needs. */
export interface FleetForReload {
  gate: JobGate;
  jobs: { isRunning(): boolean; interrupt(): Promise<void> } | null;
}

async function readDiskVersion(): Promise<string | null> {
  const response = await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' });
  return response.ok ? parseManifestVersion(await response.text()) : null;
}

/** Call once at the top level of background.ts, after `installFleet()`. */
export function installSelfReload(fleet: FleetForReload): SelfReload {
  const selfReload = createSelfReload({
    kv: chromeKeyValueStore(chrome.storage.local),
    runningVersion: chrome.runtime.getManifest().version,
    readDiskVersion,
    busy: async () => {
      await fleet.gate.ready;
      return (fleet.jobs?.isRunning() ?? false) || fleet.gate.current() !== null;
    },
    interrupt: async () => fleet.jobs?.interrupt(),
    reload: () => chrome.runtime.reload(),
  });
  const check = () => void selfReload.check().catch((error) => console.warn('[self-reload] check failed:', error));

  // Every 5 s while a dashboard page is open. Each tick calls an extension API, which keeps the
  // worker alive exactly as long as a dashboard is open.
  const dashboardUrl = assetURL('dashboard.html');
  let timer: ReturnType<typeof setInterval> | null = null;
  const tick = async () => {
    const tabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
    if (!tabs.some((tab) => (tab.url ?? '').startsWith(dashboardUrl))) {
      if (timer !== null) clearInterval(timer);
      timer = null;
      return;
    }
    check();
  };
  const watchDashboard = () => {
    timer ??= setInterval(() => void tick(), DASHBOARD_TICK_MS);
  };
  chrome.tabs?.onUpdated?.addListener((_id, _change, tab) => {
    if ((tab.url ?? '').startsWith(dashboardUrl)) watchDashboard();
  });
  chrome.alarms?.onAlarm?.addListener((alarm) => {
    if (alarm.name === CHECK_IN_ALARM) check();
  });
  chrome.runtime.onInstalled?.addListener((details) => {
    if (details.reason === 'install' || details.reason === 'update') {
      void reinjectCatalogTabs().catch((error) => console.warn('[self-reload] reinject failed:', error));
    }
  });
  watchDashboard();
  check();
  return selfReload;
}
