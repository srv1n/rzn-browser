// The extension updates itself (backend docs/plans/browser-fleet/open-pool.md section 5.2,
// BFL-T-0052). Chrome never updates an unpacked extension, so the extension writes its own folder
// with `chrome.downloads` ("way A" of the spike in rzn-browser docs/features/extension_runner).
//
// 1. Hourly, and on a check-in that says this version is below the server's minimum, fetch
//    `latest.json` and verify its Ed25519 signature (release_verify.ts). A version at or below the
//    running one is ignored.
// 2. Probe once per running version: write a random file to `Downloads/rzn-extension/v/` and read it
//    back through `chrome.runtime.getURL`. Found means the downloads land in this extension's folder.
// 3. Write every file of the new version under `v/<version>/`, read each back and compare its
//    sha256 and size. Nothing the running version uses is touched.
// 4. Write `manifest.json` last, from bytes checked before writing. self_reload.ts then sees the new
//    version on disk and reloads when no job runs.
// 5. The new version deletes the older `v/` files this extension downloaded itself (zip files have
//    no download id and stay).
// Fallback, when way A is not available (Windows until gate BFL-G-0007, a flat dev build is never
// updated), the probe fails, or a write or check fails: the Account page and at most one
// notification a day say "Update RZN" with the join page link. A failed or partial update never
// writes `manifest.json`, so the old version keeps running and the next hour retries.
//
// Downloads are hidden while the updater writes (`downloads.setUiOptions`, permission
// `downloads.ui`). Entries are erased once their files are no longer needed; the current version's
// entries stay in the downloads list so the next version can delete their files.

import { assetDir } from '../assetPath';
import { chromeKeyValueStore, type KeyValueStore } from './catalog';
import { CHECK_IN_ALARM } from './client';
import { chromeNotifier, JOIN_URL } from './notify';
import { RELEASE_PUBLIC_KEY_B64 } from './release_key';
import { sha256Hex, verifyReleaseList, type ReleaseFile, type ReleaseList } from './release_verify';
import type { SelfReload } from './self_reload';
import { WHOLE_JOBS_MARKER } from '../wholeJobProtocol';
import { compareVersions } from './version';

export const UPDATER_KEY = 'fleet.updater';
/** Dev builds only: `{ base_url, public_key }` replacing the release bucket and key in tests. */
export const UPDATER_TEST_KEY = 'fleet.updater.test';
export const UPDATE_ALARM = 'rzn-extension-update';
export const RELEASE_BASE_URL = 'https://files.rzn.ai/extension';
export { JOIN_URL };
/** The folder under Downloads the release zip unzips to. */
export const EXTENSION_FOLDER = 'rzn-extension';
export const CHECK_EVERY_MS = 60 * 60_000;
/** A check-in asking for a newer version starts a check at most this often. */
export const NUDGE_EVERY_MS = 5 * 60_000;

export interface UpdaterRecord {
  /** Way A reached this extension's folder, tested once per running version. */
  probe?: { version: string; ok: boolean };
  /** The newest verified version this browser could not install itself: the "Update RZN" notice. */
  manual?: string | null;
  /** Download ids of the files this extension wrote, per version. */
  downloads?: Record<string, number[]>;
  latest_version?: string;
  last_check_ms?: number;
  last_error?: string | null;
}

export type UpdateOutcome =
  | 'disabled' // a flat (dev) build: never updated
  | 'offline' // latest.json could not be fetched; the next hour retries
  | 'bad_signature' // the list is refused, nothing written
  | 'incompatible' // keep the installed executor and wait for a compatible release
  | 'current' // no newer version
  | 'manual' // the fallback notice is shown
  | 'written'; // the new version is on disk; self_reload takes it from here

/** Way A: files in the extension's own folder through `chrome.downloads`. */
export interface ExtensionFolder {
  /** Writes `url` to `<folder>/<path>`; resolves with the download id once complete, rejects otherwise. */
  write(path: string, url: string): Promise<number>;
  /** The bytes at `<folder>/<path>` as the extension sees them, or null. */
  read(path: string): Promise<Uint8Array | null>;
  /** Deletes the files of these downloads and drops the entries. */
  remove(ids: number[]): Promise<void>;
  /** Drops the entries, keeps the files. */
  forget(ids: number[]): Promise<void>;
  /** Hides (true) or shows again (false) the downloads bubble. */
  hide(on: boolean): Promise<void>;
}

export interface UpdaterDeps {
  kv: KeyValueStore;
  runningVersion: string;
  /** The running build is in the release layout (`v/<version>/`). */
  releaseLayout: boolean;
  /** Way A may be used on this platform. */
  wayA: () => Promise<boolean>;
  config: () => Promise<{ baseUrl: string; publicKeyB64: string }>;
  folder: ExtensionFolder;
  fetch?: typeof fetch;
  /** Shows "Update RZN" (at most once a day). */
  notifyManual: (version: string) => Promise<unknown>;
  /** The new version is on disk. */
  written?: () => void;
  now?: () => number;
  random?: () => string;
  log?: (message: string) => void;
}

export interface Updater {
  check(): Promise<UpdateOutcome>;
  inspectDeveloperCopy(): Promise<UpdateOutcome>;
  /** At worker start: delete older versions' files, clear a notice the running version answers. */
  cleanup(): Promise<void>;
  record(): Promise<UpdaterRecord>;
}

/** A path from the list is `manifest.json` or a plain relative path under `v/<version>/`. */
export function safeReleasePath(path: string, version: string): boolean {
  if (path === 'manifest.json') return true;
  if (!path.startsWith(`v/${version}/`) || path.length <= `v/${version}/`.length) return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..') && !/[\\:\0]/.test(path);
}

function dataUrl(bytes: Uint8Array, type: string): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return `data:${type};base64,${btoa(bin)}`;
}

export function createUpdater(deps: UpdaterDeps): Updater {
  const now = deps.now ?? Date.now;
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const random = deps.random ?? (() => crypto.randomUUID().replace(/-/g, '').slice(0, 16));
  const log = deps.log ?? (() => undefined);
  let inFlight: Promise<UpdateOutcome> | null = null;

  const load = async () => (await deps.kv.get<UpdaterRecord>(UPDATER_KEY)) ?? {};
  const save = async (patch: Partial<UpdaterRecord>) => {
    const next = { ...(await load()), ...patch };
    await deps.kv.set(UPDATER_KEY, next);
    return next;
  };

  async function manual(version: string, why: string): Promise<UpdateOutcome> {
    log(`update to ${version} needs the person: ${why}`);
    await save({ manual: version, last_error: why });
    await deps.notifyManual(version).catch(() => undefined);
    return 'manual';
  }

  /** Writes a random file and reads it back. */
  async function probe(): Promise<boolean> {
    const token = random();
    const path = `v/probe-${token}.js`;
    let id: number | null = null;
    try {
      id = await deps.folder.write(path, dataUrl(new TextEncoder().encode(`// ${token}\n`), 'text/javascript'));
      const back = await deps.folder.read(path);
      return !!back && new TextDecoder().decode(back) === `// ${token}\n`;
    } catch (error) {
      log(`probe failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      if (id !== null) await deps.folder.remove([id]).catch(() => undefined);
    }
  }

  async function matches(path: string, file: ReleaseFile): Promise<boolean> {
    const back = await deps.folder.read(path).catch(() => null);
    return !!back && back.byteLength === file.bytes && (await sha256Hex(back)) === file.sha256;
  }

  /** Steps 3 and 4. Throws on any file that does not land exactly. */
  async function writeVersion(list: ReleaseList, baseUrl: string): Promise<void> {
    const { version } = list;
    const manifest = list.files.find((f) => f.path === 'manifest.json')!;
    const ids = new Set<number>((await load()).downloads?.[version] ?? []);
    const keepIds = async () => {
      const record = await load();
      await save({ downloads: { ...record.downloads, [version]: [...ids] } });
    };
    await deps.folder.hide(true).catch(() => undefined);
    try {
      for (const file of list.files) {
        if (file === manifest) continue;
        // A retry after a partial write keeps what already landed.
        if (await matches(file.path, file)) continue;
        const id = await deps.folder.write(file.path, `${baseUrl}/files/v/${version}/${file.path}`);
        ids.add(id);
        await keepIds();
        if (!(await matches(file.path, file))) throw new Error(`${file.path} does not match the list after writing`);
      }
      // The manifest is checked before it is written: the bytes on disk are the bytes signed for.
      const response = await doFetch(`${baseUrl}/files/v/${version}/manifest.json`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`manifest.json: HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength !== manifest.bytes || (await sha256Hex(bytes)) !== manifest.sha256) {
        throw new Error('manifest.json does not match the list');
      }
      const id = await deps.folder.write('manifest.json', dataUrl(bytes, 'application/json'));
      // manifest.json is never deleted (the next version overwrites it): drop its entry now.
      await deps.folder.forget([id]).catch(() => undefined);
      if (!(await matches('manifest.json', manifest))) throw new Error('manifest.json does not match the list after writing');
    } finally {
      await deps.folder.hide(false).catch(() => undefined);
    }
  }

  async function run(inspectOnly = false): Promise<UpdateOutcome> {
    if (!deps.releaseLayout && !inspectOnly) return 'disabled';
    await save({ last_check_ms: now() });
    const { baseUrl, publicKeyB64 } = await deps.config();

    let list: ReleaseList;
    try {
      const response = await doFetch(`${baseUrl}/latest.json`, { cache: 'no-store' });
      if (!response.ok) return 'offline';
      list = await response.json();
    } catch {
      return 'offline';
    }
    if (!(await verifyReleaseList(list, publicKeyB64))) {
      log('latest.json signature refused');
      await save({ last_error: 'latest.json signature refused' });
      return 'bad_signature';
    }

    if (!/^\d+(\.\d+){0,3}$/.test(list.version)) return 'current';
    await save({ latest_version: list.version });
    if (!deps.releaseLayout || inspectOnly) return 'disabled';
    if (compareVersions(list.version, deps.runningVersion) !== 1) return 'current';
    if (!list.files.some((f) => f.path === 'manifest.json') || !list.files.every((f) => safeReleasePath(f.path, list.version))) {
      return manual(list.version, 'the release list has a path outside v/<version>/');
    }

    // A newer signed build may come from a branch predating whole-job execution.
    // Never direct the user to install that build manually either.
    const paths = new Set(list.files.map(f => f.path));
    if (![WHOLE_JOBS_MARKER, 'runner/rzn_runner_bg.wasm'].every(p => paths.has(`v/${list.version}/${p}`))) {
      const reason = `Release ${list.version} lacks compatible whole-job support`;
      log(reason);
      await save({ last_error: reason });
      return 'incompatible';
    }

    if (!(await deps.wayA().catch(() => false))) return manual(list.version, 'this platform does not update itself yet');
    let record = await load();
    if (record.probe?.version !== deps.runningVersion) {
      record = await save({ probe: { version: deps.runningVersion, ok: await probe() } });
    }
    if (!record.probe?.ok) return manual(list.version, 'downloads do not reach the extension folder');

    try {
      await writeVersion(list, baseUrl);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      // A write that failed after a good probe: probe again next time before trusting way A.
      await save({ probe: undefined });
      return manual(list.version, why);
    }
    await save({ manual: null, last_error: null });
    log(`version ${list.version} written; reloading when idle`);
    deps.written?.();
    return 'written';
  }

  return {
    inspectDeveloperCopy: () => run(true),
    check: () =>
      (inFlight ??= run().finally(() => {
        inFlight = null;
      })),
    async cleanup() {
      const record = await load();
      const downloads = { ...(record.downloads ?? {}) };
      let changed = false;
      for (const [version, ids] of Object.entries(downloads)) {
        // Older versions only: a newer one may be a partial write the next check finishes.
        if (compareVersions(version, deps.runningVersion) !== -1) continue;
        await deps.folder.remove(ids).catch(() => undefined);
        delete downloads[version];
        changed = true;
      }
      const answered = record.manual && compareVersions(deps.runningVersion, record.manual) !== -1;
      if (changed || answered) await save({ downloads, ...(answered ? { manual: null } : {}) });
    },
    record: load,
  };
}

// ---------------------------------------------------------------------------
// Chrome wiring
// ---------------------------------------------------------------------------

const DOWNLOAD_TIMEOUT_MS = 2 * 60_000;

async function waitForDownload(id: number): Promise<void> {
  const started = Date.now();
  for (;;) {
    const [item] = await chrome.downloads.search({ id });
    if (!item) throw new Error(`download ${id} disappeared`);
    if (item.state === 'complete') return;
    if (item.state === 'interrupted') throw new Error(`download ${id} interrupted: ${item.error ?? 'unknown'}`);
    if (Date.now() - started > DOWNLOAD_TIMEOUT_MS) {
      await chrome.downloads.cancel(id).catch(() => undefined);
      throw new Error(`download ${id} did not finish (danger: ${item.danger})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** Way A in Chrome: `Downloads/rzn-extension/<path>`, read back through `chrome.runtime.getURL`. */
export function chromeExtensionFolder(): ExtensionFolder {
  return {
    async write(path, url) {
      const id = await chrome.downloads.download({ url, filename: `${EXTENSION_FOLDER}/${path}`, conflictAction: 'overwrite', saveAs: false });
      if (typeof id !== 'number') throw new Error(`download of ${path} did not start: ${chrome.runtime.lastError?.message ?? 'no id'}`);
      try {
        await waitForDownload(id);
      } catch (error) {
        await chrome.downloads.erase({ id }).catch(() => undefined);
        throw error;
      }
      return id;
    },
    async read(path) {
      try {
        const response = await fetch(chrome.runtime.getURL(path), { cache: 'no-store' });
        return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
      } catch {
        return null;
      }
    },
    async remove(ids) {
      for (const id of ids) {
        await chrome.downloads.removeFile(id).catch(() => undefined);
        await chrome.downloads.erase({ id }).catch(() => undefined);
      }
    },
    async forget(ids) {
      for (const id of ids) await chrome.downloads.erase({ id }).catch(() => undefined);
    },
    async hide(on) {
      await (chrome.downloads as any).setUiOptions?.({ enabled: !on });
    },
  };
}

/**
 * Call once at the top level of background.ts, after `installSelfReload()`. `testOverrides` is the
 * compile-time dev flag: only a dev build reads a test bucket and key from storage.
 */
export function installUpdater(opts: { selfReload: SelfReload; updateNeeded: () => boolean; testOverrides: boolean }): Updater {
  const kv = chromeKeyValueStore(chrome.storage.local);
  const notifier = chromeNotifier();
  const updater = createUpdater({
    kv,
    runningVersion: chrome.runtime.getManifest().version,
    releaseLayout: assetDir() !== '',
    // Windows may hold downloaded .js files as dangerous: not until gate BFL-G-0007 is run.
    wayA: async () => !!chrome.downloads?.download && (await chrome.runtime.getPlatformInfo()).os !== 'win',
    config: async () => {
      const test = opts.testOverrides ? await kv.get<{ base_url?: string; public_key?: string }>(UPDATER_TEST_KEY) : undefined;
      return {
        baseUrl: (test?.base_url || RELEASE_BASE_URL).replace(/\/+$/, ''),
        publicKeyB64: test?.public_key || RELEASE_PUBLIC_KEY_B64,
      };
    },
    folder: chromeExtensionFolder(),
    notifyManual: (version) => notifier.updateManual(version),
    written: () => void opts.selfReload.check().catch(() => undefined),
    log: (message) => console.warn(`[updater] ${message}`),
  });
  // Only Settings can request a write. Content scripts also share runtime messaging.
  const dashboard = chrome.runtime.getURL(assetDir() + 'dashboard.html');
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.cmd !== 'extension_update' || sender.id !== chrome.runtime.id ||
        sender.url?.split(/[?#]/)[0] !== dashboard) return;
    void (async () => {
      let outcome: UpdateOutcome | undefined;
      if (message.check === true) outcome = await updater.check();
      else if (!assetDir()) outcome = await updater.inspectDeveloperCopy();
      const { latest_version, last_check_ms } = await updater.record();
      return { outcome, latest_version, last_check_ms };
    })().then(reply, () => reply(null));
    return true;
  });

  const check = () => void updater.check().catch((error) => console.warn('[updater] check failed:', error));
  const due = async (every: number) => Date.now() - ((await updater.record()).last_check_ms ?? 0) >= every;

  chrome.alarms?.get?.(UPDATE_ALARM).then((alarm) => {
    if (!alarm) void chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: CHECK_EVERY_MS / 60_000, delayInMinutes: 1 });
  }).catch(() => undefined);
  chrome.alarms?.onAlarm?.addListener((alarm) => {
    if (alarm.name === UPDATE_ALARM) check();
    // The check-in runs first on the same alarm; its notice says whether this version is too old.
    else if (alarm.name === CHECK_IN_ALARM) setTimeout(() => void (async () => {
      if (opts.updateNeeded() && (await due(NUDGE_EVERY_MS))) check();
    })(), 5_000);
  });
  // A worker start catches up on a missed hourly check; a first install waits for the alarm (1 min).
  void updater.cleanup()
    .then(async () => { if ((await updater.record()).last_check_ms && (await due(CHECK_EVERY_MS))) check(); })
    .catch((error) => console.warn('[updater] start failed:', error));
  return updater;
}
