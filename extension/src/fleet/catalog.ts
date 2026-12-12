// Workflow catalog held by the extension (mirrors crates/rzn_browser/src/fleet_catalog.rs).
//
// The server sends `catalog_changed` in a check-in reply; `syncCatalog` then reads the catalog,
// fetches each manifest whose hash it does not hold, verifies the sha256, stores it, and removes
// a workflow the catalog no longer lists or has retired. A failed fetch or a bad hash leaves the
// previous version in place and the catalog hash unheld, so the next check-in is told the
// catalog changed and retries. Site pauses live in a small key/value store (chrome.storage.local).

import type { FleetCatalog, FleetCatalogEntry, FleetSitePause, FleetWorkflowFetchResponse } from './contract';
import { z } from 'zod';
import { sha256Hex } from './release_verify';
import { compareVersions } from './version';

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

// A separate record in meta, never a manifest in workflows. Keep the newest
// signed revocation list even if staging the corresponding data fails.
interface PublicState {
  generation: number;
  latest: string;
  active?: string;
  bodies: Map<string, string>;
}

export interface PublicCatalogStorage {
  readPublic(): Promise<PublicState | undefined>;
  replacePublic(expectedGeneration: number, next: PublicState): Promise<void>;
}

export class MemoryCatalogStorage implements CatalogStorage, PublicCatalogStorage {
  private publicState?: PublicState;
  async readPublic() {
    return structuredClone(this.publicState);
  }
  async replacePublic(expected: number, next: PublicState) {
    if ((this.publicState?.generation ?? 0) !== expected) throw new Error('catalog changed');
    this.publicState = structuredClone(next);
  }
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
const PUBLIC_KEY = 'public-data-v1';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** IndexedDB-backed storage: `workflows` keyed by workflow id, `meta` holding the held catalog. */
export function idbCatalogStorage(factory: IDBFactory = indexedDB, name = 'rzn-fleet-catalog'): CatalogStorage & PublicCatalogStorage {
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
    async readPublic() {
      return request<PublicState | undefined>((await store(META, 'readonly')).get(PUBLIC_KEY));
    },
    async replacePublic(expected, next) {
      const meta = await store(META, 'readwrite');
      const tx = meta.transaction;
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('catalog changed'));
        const current = meta.get(PUBLIC_KEY);
        current.onsuccess = () => {
          if ((current.result?.generation ?? 0) !== expected) return tx.abort();
          meta.put(next, PUBLIC_KEY);
        };
      });
    },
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

// ---------------------------------------------------------------------------
// Anonymous public data. No fleet credentials, job claims, reloads or file access.
// ---------------------------------------------------------------------------

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const token = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const envelope = z.object({ payload: z.string(), signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/) }).strict();
const publicIndex = z.object({
  kind: z.literal('rzn-public-data-v1'),
  sequence: z.number().int().positive().safe(),
  expiresAtMs: z.number().int().positive().safe(),
  minVersion: z.string().regex(/^\d{1,5}(\.\d{1,5}){0,3}$/),
  entries: z.array(z.object({ id: z.string().max(128).refine(isWorkflowId), digest }).strict()).max(64),
  revoked: z.array(digest).max(256),
}).strict();
const dataRevision = z.object({ operation: token, variant: token }).strict();
const utf8 = new TextEncoder();

interface PublicCatalogDeps {
  storage: PublicCatalogStorage;
  // Supplied by the package, never by the response. Only predeclared data
  // variants for an already approved operation are representable.
  verificationKey: CryptoKey;
  approved: ReadonlyMap<string, { operation: string; variants: readonly string[] }>;
  extensionVersion: string;
  now: () => number;
  request: (path: string, init: RequestInit) => Promise<Response>;
}

async function boundedText(response: Response, maximum: number) {
  if (response.status !== 200 || !response.body) throw new Error('catalog unavailable');
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maximum);
  let used = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (used + value.length > maximum) {
      await reader.cancel();
      throw new Error('catalog size limit');
    }
    bytes.set(value, used);
    used += value.length;
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used));
}

export function createPublicCatalog(deps: PublicCatalogDeps) {
  const { storage, extensionVersion, verificationKey, now } = deps;

  async function verify(raw: string) {
    const { payload, signature } = envelope.parse(JSON.parse(raw));
    const sig = Uint8Array.from(atob(signature), c => c.charCodeAt(0));
    if (!await crypto.subtle.verify('Ed25519', verificationKey, sig, utf8.encode(payload))) {
      throw new Error('bad catalog signature');
    }
    const index = publicIndex.parse(JSON.parse(payload));
    if (new Set(index.entries.map(e => e.id)).size !== index.entries.length) throw new Error('duplicate public id');
    return index;
  }

  function compatible(index: z.infer<typeof publicIndex>) {
    if (!(now() < index.expiresAtMs)) throw new Error('catalog expired');
    if ((compareVersions(extensionVersion, index.minVersion) ?? -1) < 0) throw new Error('extension update required');
  }

  async function data(id: string, hash: string, body: string) {
    if (await sha256Hex(utf8.encode(body)) !== hash) throw new Error('damaged catalog data');
    const parsed = dataRevision.safeParse(JSON.parse(body));
    const allowed = deps.approved.get(id);
    if (!parsed.success || !allowed || allowed.operation !== parsed.data.operation ||
        !allowed.variants.includes(parsed.data.variant)) throw new Error('approval required');
    return Object.freeze({ namespace: 'public' as const, id, digest: hash, ...parsed.data, extensionVersion });
  }

  function get(path: string, tag?: string) {
    return deps.request(path, {
      method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
      headers: tag ? { 'If-None-Match': '"' + tag + '"' } : {},
      signal: AbortSignal.timeout(10_000),
    });
  }

  async function refresh() {
    let state = await storage.readPublic();
    const previous = state && await verify(state.latest);
    // Only signed bytes can affect the validator, never an arbitrary ETag or
    // unsigned envelope whitespace. An incomplete refresh retries unconditionally.
    const tag = state?.active && state.active === state.latest
      ? await sha256Hex(utf8.encode(JSON.parse(state.latest).payload)) : undefined;
    const response = await get('/public/v1/index.json', tag);
    const raw = response.status === 304 && tag ? state.active : await boundedText(response, 64 * 1024);
    const index = await verify(raw);
    if (!(now() < index.expiresAtMs)) throw new Error('catalog expired');
    if (previous && (index.sequence < previous.sequence ||
        (index.sequence === previous.sequence && raw !== state.latest) ||
        previous.revoked.some(hash => !index.revoked.includes(hash)))) throw new Error('catalog replay');

    if (state?.latest !== raw) {
      // Publish the new anti-replay floor and revocations before any download.
      // This does not change the active revision or make staged data available.
      const generation = state?.generation ?? 0;
      state = { generation: generation + 1, latest: raw, active: state?.active, bodies: state?.bodies ?? new Map() };
      await storage.replacePublic(generation, state);
    }
    compatible(index);
    const bodies = new Map<string, string>();
    let downloaded = 0;
    for (const { id, digest: hash } of index.entries) {
      if (index.revoked.includes(hash)) throw new Error('catalog data revoked');
      let body = bodies.get(hash) ?? state.bodies.get(hash);
      if (body === undefined || await sha256Hex(utf8.encode(body)) !== hash) {
        body = await boundedText(await get('/public/v1/sha256/' + hash), 4096);
        downloaded++;
      }
      await data(id, hash, body);
      bodies.set(hash, body);
    }
    compatible(index);
    if (state.active !== raw || downloaded) {
      await storage.replacePublic(state.generation, { generation: state.generation + 1, latest: raw, active: raw, bodies });
    }
    return { sequence: index.sequence, downloaded };
  }

  // Reverify on each start, including offline after the worker restarts. A
  // running job owns a frozen copy, not a pointer into the mutable catalog.
  async function pin(id: string) {
    const state = await storage.readPublic();
    if (!state?.active) throw new Error('no public catalog');
    const active = await verify(state.active);
    const latest = state.latest === state.active ? active : await verify(state.latest);
    const entry = active.entries.find(e => e.id === id);
    if (!entry) throw new Error('no public revision');
    if (latest.sequence < active.sequence || latest.revoked.includes(entry.digest) ||
        active.revoked.includes(entry.digest)) throw new Error('catalog data revoked');
    const revision = await data(id, entry.digest, state.bodies.get(entry.digest) ?? '');
    if ((await storage.readPublic())?.generation !== state.generation) throw new Error('catalog changed');
    compatible(active);
    return revision;
  }

  return { refresh, pin };
}
