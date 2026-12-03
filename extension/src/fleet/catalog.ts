// Workflow catalog held by the extension (mirrors crates/rzn_browser/src/fleet_catalog.rs).
//
// The server sends `catalog_changed` in a check-in reply; `syncCatalog` then reads the catalog,
// fetches each manifest whose hash it does not hold, verifies the sha256, stores it, and removes
// a workflow the catalog no longer lists or has retired. A failed fetch or a bad hash leaves the
// previous version in place and the catalog hash unheld, so the next check-in is told the
// catalog changed and retries. Site pauses live in a small key/value store (chrome.storage.local).

import type { FleetCatalog, FleetCatalogEntry, FleetSitePause, FleetWorkflowFetchResponse } from './contract';

const RETIRED = 'retired';

/** What the device holds. `catalog_hash` is null after a sync that could not store everything. */
export interface HeldCatalog {
  catalog_hash: string | null;
  workflows: FleetCatalogEntry[];
}

export interface StoredWorkflow {
  workflow_id: string;
  content_hash: string;
  manifest: unknown;
}

/** Storage seam: IndexedDB in the extension, in memory in tests. */
export interface CatalogStorage {
  getWorkflow(workflowId: string): Promise<StoredWorkflow | undefined>;
  putWorkflow(workflow: StoredWorkflow): Promise<void>;
  deleteWorkflow(workflowId: string): Promise<void>;
  listWorkflowIds(): Promise<string[]>;
  getHeld(): Promise<HeldCatalog>;
  setHeld(held: HeldCatalog): Promise<void>;
}

export class MemoryCatalogStorage implements CatalogStorage {
  workflows = new Map<string, StoredWorkflow>();
  held: HeldCatalog = { catalog_hash: null, workflows: [] };
  async getWorkflow(id: string) {
    return this.workflows.get(id);
  }
  async putWorkflow(workflow: StoredWorkflow) {
    this.workflows.set(workflow.workflow_id, workflow);
  }
  async deleteWorkflow(id: string) {
    this.workflows.delete(id);
  }
  async listWorkflowIds() {
    return [...this.workflows.keys()];
  }
  async getHeld() {
    return this.held;
  }
  async setHeld(held: HeldCatalog) {
    this.held = held;
  }
}

const DB_VERSION = 1;
const WORKFLOWS = 'workflows';
const META = 'meta';
const HELD_KEY = 'held';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** IndexedDB-backed storage: `workflows` keyed by workflow id, `meta` holding the held catalog. */
export function idbCatalogStorage(factory: IDBFactory = indexedDB, name = 'rzn-fleet-catalog'): CatalogStorage {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const open = () => {
    dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(name, DB_VERSION);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(WORKFLOWS, { keyPath: 'workflow_id' });
        req.result.createObjectStore(META);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  };
  const store = async (name: string, mode: IDBTransactionMode) => (await open()).transaction(name, mode).objectStore(name);
  return {
    async getWorkflow(id) {
      return (await request((await store(WORKFLOWS, 'readonly')).get(id))) as StoredWorkflow | undefined;
    },
    async putWorkflow(workflow) {
      await request((await store(WORKFLOWS, 'readwrite')).put(workflow));
    },
    async deleteWorkflow(id) {
      await request((await store(WORKFLOWS, 'readwrite')).delete(id));
    },
    async listWorkflowIds() {
      return (await request((await store(WORKFLOWS, 'readonly')).getAllKeys())) as string[];
    },
    async getHeld() {
      const held = (await request((await store(META, 'readonly')).get(HELD_KEY))) as HeldCatalog | undefined;
      return held ?? { catalog_hash: null, workflows: [] };
    },
    async setHeld(held) {
      await request((await store(META, 'readwrite')).put(held, HELD_KEY));
    },
  };
}

// ---------------------------------------------------------------------------
// Content hash
// ---------------------------------------------------------------------------

function compareCodePoints(a: string, b: string): number {
  // UTF-8 byte order equals code point order; JS default sort is UTF-16 order.
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done || y.done) return x.done === y.done ? 0 : x.done ? -1 : 1;
    const d = x.value.codePointAt(0)! - y.value.codePointAt(0)!;
    if (d !== 0) return d;
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareCodePoints)) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * sha256 hex of the compact JSON with object keys recursively sorted by byte order: the same
 * digest as `manifest_content_hash` in crates/rzn_browser/src/workflow_cache.rs. Floats that
 * serde_json and JSON.stringify print differently would disagree; manifests carry integers.
 */
export async function manifestContentHash(manifest: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(canonicalize(manifest)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function normalizeHash(hash: string): string {
  return hash.startsWith('sha256:') ? hash.slice('sha256:'.length) : hash;
}

/** A catalog id is `/`-separated segments of `[a-z0-9_-]`. */
export function isWorkflowId(id: string): boolean {
  return id.split('/').every((segment) => /^[a-z0-9_-]+$/.test(segment));
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

export type ManifestFetcher = (workflowId: string, contentHash: string) => Promise<FleetWorkflowFetchResponse>;

export interface SyncReport {
  /** Stored this sync (new version or a missing record). */
  written: string[];
  removed: string[];
  /** Not stored: bad id, fetch error, or a manifest whose sha256 did not match. */
  failed: string[];
}

export async function heldCatalogHash(storage: CatalogStorage): Promise<string | null> {
  return (await storage.getHeld()).catalog_hash ?? null;
}

/** Bring the store to `catalog` and record it as held. */
export async function syncCatalog(
  catalog: FleetCatalog,
  storage: CatalogStorage,
  fetchManifest: ManifestFetcher,
): Promise<SyncReport> {
  const held = await storage.getHeld();
  const heldById = new Map(held.workflows.map((entry) => [entry.workflow_id, entry]));
  const report: SyncReport = { written: [], removed: [], failed: [] };
  const kept: FleetCatalogEntry[] = [];
  const entries = catalog.workflows ?? [];

  for (const entry of entries) {
    if (entry.status === RETIRED) continue;
    const id = entry.workflow_id;
    if (!isWorkflowId(id)) {
      report.failed.push(id);
      continue;
    }
    const expected = normalizeHash(entry.content_hash);
    const have = await storage.getWorkflow(id);
    const heldSame = heldById.get(id)?.content_hash === entry.content_hash && have?.content_hash === expected;
    if (!heldSame) {
      try {
        const fetched = await fetchManifest(id, entry.content_hash);
        if (fetched.workflow_id !== id) throw new Error(`manifest is for ${fetched.workflow_id}, not ${id}`);
        const actual = await manifestContentHash(fetched.manifest);
        if (actual !== expected) throw new Error(`sha256 mismatch for ${id}: wanted ${expected}, got ${actual}`);
        await storage.putWorkflow({ workflow_id: id, content_hash: expected, manifest: fetched.manifest });
        report.written.push(id);
      } catch {
        // The previous version, if any, stays stored and stays held.
        report.failed.push(id);
        const previous = heldById.get(id);
        if (previous) kept.push(previous);
        continue;
      }
    }
    kept.push(entry);
  }

  const live = new Set(entries.filter((e) => e.status !== RETIRED).map((e) => e.workflow_id));
  const stored = new Set([...(await storage.listWorkflowIds()), ...held.workflows.map((h) => h.workflow_id)]);
  for (const id of stored) {
    if (live.has(id)) continue;
    await storage.deleteWorkflow(id);
    report.removed.push(id);
  }

  await storage.setHeld({
    catalog_hash: report.failed.length === 0 ? catalog.catalog_hash : null,
    workflows: kept,
  });
  return report;
}

// ---------------------------------------------------------------------------
// Site pauses (chrome.storage.local in the extension)
// ---------------------------------------------------------------------------

export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

export class MemoryKeyValueStore implements KeyValueStore {
  data = new Map<string, unknown>();
  async get<T>(key: string) {
    return this.data.get(key) as T | undefined;
  }
  async set(key: string, value: unknown) {
    this.data.set(key, value);
  }
}

/** `chrome.storage.local` (or session) as a [`KeyValueStore`]. */
export function chromeKeyValueStore(area: chrome.storage.StorageArea = chrome.storage.local): KeyValueStore {
  return {
    async get<T>(key: string) {
      return (await area.get(key))[key] as T | undefined;
    },
    async set(key: string, value: unknown) {
      await area.set({ [key]: value });
    },
  };
}

export const SITE_PAUSES_KEY = 'fleet.sitePauses';

/** Keep the server's pauses for this device (each reply carries the whole current list). */
export async function saveSitePauses(kv: KeyValueStore, pauses: FleetSitePause[]): Promise<void> {
  await kv.set(SITE_PAUSES_KEY, pauses);
}

/** Pauses in force at `now`: a challenge pause until its end, a login wall until reported cleared. */
export async function activeSitePauses(kv: KeyValueStore, now: number): Promise<FleetSitePause[]> {
  const pauses = (await kv.get<FleetSitePause[]>(SITE_PAUSES_KEY)) ?? [];
  return pauses.filter((p) => p.until_ms == null || p.until_ms > now);
}

/** True when no job for `system` may start on this browser now. */
export async function isSitePaused(kv: KeyValueStore, system: string, now: number): Promise<boolean> {
  return (await activeSitePauses(kv, now)).some((p) => p.system === system);
}
