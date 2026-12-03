import { describe, expect, it } from 'vitest';
import {
  MemoryCatalogStorage,
  MemoryKeyValueStore,
  activeSitePauses,
  isSitePaused,
  manifestContentHash,
  saveSitePauses,
  syncCatalog,
  type ManifestFetcher,
} from './catalog';
import type { FleetCatalog } from './contract';

const manifestA1 = { id: 'x/profile_posts', steps: [{ t: 1 }], version: '1' };
const manifestA2 = { id: 'x/profile_posts', steps: [{ t: 2 }], version: '2' };
const manifestB = { id: 'reddit/whoami', steps: [], version: '1' };

async function entry(manifest: { id: string }, status = 'active') {
  return { workflow_id: manifest.id, content_hash: await manifestContentHash(manifest), status, system: 'x' };
}

/** A fetcher serving `manifests` by id; `tamper` serves a different manifest under the same hash. */
function fetcherFor(manifests: Record<string, unknown>, calls: string[] = []): ManifestFetcher {
  return async (id, hash) => {
    calls.push(`${id}@${hash.slice(0, 6)}`);
    if (!(id in manifests)) throw new Error('404');
    return { workflow_id: id, content_hash: hash, manifest: manifests[id] };
  };
}

describe('manifestContentHash', () => {
  it('matches the pinned Rust fixture and ignores key order', async () => {
    // crates/rzn_browser/src/workflow_cache.rs manifest_content_hash_matches_pinned_fixture
    const pinned = 'f140e20a25515cdf131ffbf57b439d8e7ee0e577af99ae7d78ef4b98aec2c08b';
    expect(await manifestContentHash({ z: 'x', a: 1, b: [2, 3] })).toBe(pinned);
    expect(await manifestContentHash({ b: [2, 3], a: 1, z: 'x' })).toBe(pinned);
    expect(await manifestContentHash({ o: { y: 1, x: { d: 1, c: 2 } } })).toBe(
      await manifestContentHash({ o: { x: { c: 2, d: 1 }, y: 1 } }),
    );
  });
});

describe('A2: catalog sync', () => {
  it('stores a new workflow, records the hash, and fetches nothing when nothing changed', async () => {
    const storage = new MemoryCatalogStorage();
    const catalog: FleetCatalog = { catalog_hash: 'cat1', workflows: [await entry(manifestA1)] };
    const calls: string[] = [];
    const first = await syncCatalog(catalog, storage, fetcherFor({ 'x/profile_posts': manifestA1 }, calls));
    expect(first).toEqual({ written: ['x/profile_posts'], removed: [], failed: [] });
    expect((await storage.getWorkflow('x/profile_posts'))?.manifest).toEqual(manifestA1);
    expect((await storage.getHeld()).catalog_hash).toBe('cat1');

    const again = await syncCatalog(catalog, storage, fetcherFor({}, calls));
    expect(again.written).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('replaces a workflow whose hash changed', async () => {
    const storage = new MemoryCatalogStorage();
    await syncCatalog({ catalog_hash: 'c1', workflows: [await entry(manifestA1)] }, storage, fetcherFor({ 'x/profile_posts': manifestA1 }));
    const report = await syncCatalog(
      { catalog_hash: 'c2', workflows: [await entry(manifestA2)] },
      storage,
      fetcherFor({ 'x/profile_posts': manifestA2 }),
    );
    expect(report.written).toEqual(['x/profile_posts']);
    expect((await storage.getWorkflow('x/profile_posts'))?.manifest).toEqual(manifestA2);
    expect((await storage.getHeld()).catalog_hash).toBe('c2');
  });

  it('rejects a manifest whose sha256 does not match, keeps the old version, leaves the hash unheld', async () => {
    const storage = new MemoryCatalogStorage();
    await syncCatalog({ catalog_hash: 'c1', workflows: [await entry(manifestA1)] }, storage, fetcherFor({ 'x/profile_posts': manifestA1 }));
    // The server names A2's hash but serves A1's bytes.
    const report = await syncCatalog(
      { catalog_hash: 'c2', workflows: [await entry(manifestA2), await entry(manifestB)] },
      storage,
      fetcherFor({ 'x/profile_posts': manifestA1, 'reddit/whoami': manifestB }),
    );
    expect(report.failed).toEqual(['x/profile_posts']);
    expect(report.written).toEqual(['reddit/whoami']);
    expect((await storage.getWorkflow('x/profile_posts'))?.manifest).toEqual(manifestA1);
    const held = await storage.getHeld();
    expect(held.catalog_hash).toBeNull();
    expect(held.workflows.find((w) => w.workflow_id === 'x/profile_posts')?.content_hash).toBe((await entry(manifestA1)).content_hash);
  });

  it('a failed fetch stores nothing new and retries on the next sync', async () => {
    const storage = new MemoryCatalogStorage();
    const catalog: FleetCatalog = { catalog_hash: 'c1', workflows: [await entry(manifestB)] };
    const failed = await syncCatalog(catalog, storage, fetcherFor({}));
    expect(failed.failed).toEqual(['reddit/whoami']);
    expect(await storage.getWorkflow('reddit/whoami')).toBeUndefined();
    expect((await storage.getHeld()).catalog_hash).toBeNull();
    const retry = await syncCatalog(catalog, storage, fetcherFor({ 'reddit/whoami': manifestB }));
    expect(retry.written).toEqual(['reddit/whoami']);
    expect((await storage.getHeld()).catalog_hash).toBe('c1');
  });

  it('refuses a manifest served for another workflow id and a bad id', async () => {
    const storage = new MemoryCatalogStorage();
    const wrongId: ManifestFetcher = async (_id, hash) => ({ workflow_id: 'other', content_hash: hash, manifest: manifestB });
    const report = await syncCatalog(
      { catalog_hash: 'c1', workflows: [await entry(manifestB), { workflow_id: '../evil', content_hash: 'a'.repeat(64), status: 'active' }] },
      storage,
      wrongId,
    );
    expect(report.failed.sort()).toEqual(['../evil', 'reddit/whoami']);
    expect(await storage.listWorkflowIds()).toEqual([]);
  });

  it('removes a retired workflow and one the catalog no longer lists; keeps a paused one', async () => {
    const storage = new MemoryCatalogStorage();
    const manifests = { 'x/profile_posts': manifestA1, 'reddit/whoami': manifestB };
    await syncCatalog({ catalog_hash: 'c1', workflows: [await entry(manifestA1), await entry(manifestB)] }, storage, fetcherFor(manifests));
    const retired = await syncCatalog(
      { catalog_hash: 'c2', workflows: [await entry(manifestA1, 'retired'), await entry(manifestB, 'paused')] },
      storage,
      fetcherFor(manifests),
    );
    expect(retired.removed).toEqual(['x/profile_posts']);
    expect(await storage.listWorkflowIds()).toEqual(['reddit/whoami']);
    expect((await storage.getHeld()).workflows.map((w) => [w.workflow_id, w.status])).toEqual([['reddit/whoami', 'paused']]);

    const unlisted = await syncCatalog({ catalog_hash: 'c3', workflows: [] }, storage, fetcherFor(manifests));
    expect(unlisted.removed).toEqual(['reddit/whoami']);
    expect(await storage.listWorkflowIds()).toEqual([]);
    expect((await storage.getHeld()).catalog_hash).toBe('c3');
  });
});

describe('site pauses', () => {
  it('a challenge pause ends at until_ms; a login wall lasts until the next reply drops it', async () => {
    const kv = new MemoryKeyValueStore();
    await saveSitePauses(kv, [
      { system: 'x', until_ms: 2_000, reason: 'site_challenge' },
      { system: 'reddit', until_ms: null, reason: 'auth_wall' },
    ]);
    expect(await isSitePaused(kv, 'x', 1_000)).toBe(true);
    expect(await isSitePaused(kv, 'x', 2_000)).toBe(false);
    expect(await isSitePaused(kv, 'reddit', 9_999_999)).toBe(true);
    expect((await activeSitePauses(kv, 3_000)).map((p) => p.system)).toEqual(['reddit']);
    await saveSitePauses(kv, []);
    expect(await isSitePaused(kv, 'reddit', 3_000)).toBe(false);
  });
});
