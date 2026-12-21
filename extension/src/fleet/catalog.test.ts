import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MemoryCatalogStorage,
  MemoryKeyValueStore,
  activeSitePauses,
  createPublicCatalog,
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

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const firstData = { operation: 'read_title', variant: 'original' };
const repairedData = { operation: 'read_title', variant: 'repair' };
const otherData = { operation: 'read_count', variant: 'original' };
const initial = { title: firstData, count: otherData };
const repaired = { ...initial, title: repairedData };
const indexPath = '/public/v1/index.json';
const pathOf = (value: unknown) => '/public/v1/sha256/' + sha(JSON.stringify(value));

async function publicFixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const verificationKey = await crypto.subtle.importKey('spki',
    new Uint8Array(publicKey.export({ type: 'spki', format: 'der' })), 'Ed25519', false, ['verify']);
  const storage = new MemoryCatalogStorage();
  const files = new Map<string, string>();
  const calls: { path: string; init: RequestInit; bytes: number }[] = [];
  let time = 100;
  let offline = false;

  function publish(sequence: number, revisions: Record<string, unknown>, meta: Record<string, unknown> = {}) {
    const entries = Object.entries(revisions).map(([id, value]) => {
      files.set(pathOf(value), JSON.stringify(value));
      return { id, digest: sha(JSON.stringify(value)) };
    });
    const payload = JSON.stringify({
      kind: 'rzn-public-data-v1', sequence, expiresAtMs: 500, minVersion: '1.2', revoked: [], entries, ...meta,
    });
    const signature = sign(null, Buffer.from(payload), privateKey).toString('base64');
    files.set(indexPath, JSON.stringify({ payload, signature }));
  }

  const start = (extensionVersion = '1.10') => createPublicCatalog({
    storage, verificationKey, now: () => time, extensionVersion,
    approved: new Map([
      ['title', { operation: 'read_title', variants: ['original', 'repair'] }],
      ['count', { operation: 'read_count', variants: ['original'] }],
    ]),
    async request(path, init) {
      if (offline) throw new Error('offline');
      const body = files.get(path);
      if (!body) throw new Error('unexpected public request');
      const same = path === indexPath && new Headers(init.headers).get('if-none-match') === '"' + sha(JSON.parse(body).payload) + '"';
      calls.push({ path, init, bytes: same ? 0 : Buffer.byteLength(body) });
      return same ? new Response(null, { status: 304 }) : new Response(body);
    },
  });
  publish(1, initial);
  return { storage, calls, files, publish, start, catalog: start(), disconnect() { offline = true; }, expire() { time = 500; } };
}

describe('signed public data', () => {
  it('anonymous_delta_only', async () => {
    const { catalog, calls, publish, files } = await publicFixture();
    const tag = '"' + sha(JSON.parse(files.get(indexPath)!).payload) + '"';
    expect(await catalog.refresh()).toEqual({ sequence: 1, downloaded: 2 });
    expect(await catalog.refresh()).toEqual({ sequence: 1, downloaded: 0 });
    publish(2, repaired);
    expect(await catalog.refresh()).toEqual({ sequence: 2, downloaded: 1 });
    expect(calls.map(c => c.path)).toEqual([
      indexPath, pathOf(firstData), pathOf(otherData), indexPath, indexPath, pathOf(repairedData),
    ]);
    expect(calls[3].bytes).toBe(0);
    expect(calls[5].bytes).toBe(Buffer.byteLength(JSON.stringify(repairedData)));
    for (const [i, { init }] of calls.entries()) {
      expect(init).toEqual({
        method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
        signal: expect.any(AbortSignal), headers: i === 3 || i === 4 ? { 'If-None-Match': tag } : {},
      });
    }
  });

  it('no_reload_for_data and pinned_digest_survives_swap', async () => {
    const { catalog, publish, start, disconnect } = await publicFixture();
    await catalog.refresh();
    const running = await catalog.pin('title');
    publish(2, repaired);
    await catalog.refresh();
    const next = await catalog.pin('title');
    expect(next).toMatchObject({ ...repairedData, extensionVersion: '1.10', digest: sha(JSON.stringify(repairedData)) });
    expect(running).toMatchObject({ ...firstData, extensionVersion: '1.10', digest: sha(JSON.stringify(firstData)) });
    expect(Object.isFrozen(running)).toBe(true);
    disconnect();
    const restarted = start();
    await expect(restarted.refresh()).rejects.toThrow('offline');
    expect(await restarted.pin('title')).toEqual(next);
    await expect(start('1.1').pin('title')).rejects.toThrow('extension update');
  });

  it('namespace_and_revocation: a bad replacement cannot undo a signed revocation', async () => {
    const { catalog, storage, publish, files, start } = await publicFixture();
    const local = { workflow_id: 'title', content_hash: 'private', manifest: { script: 'local only' } };
    await storage.putWorkflow(local);
    await catalog.refresh();
    const running = await catalog.pin('title');
    expect(running.namespace).toBe('public');
    expect(await storage.getWorkflow('title')).toEqual(local);
    publish(2, repaired, { revoked: [running.digest] });
    files.set(pathOf(repairedData), '{}');
    await expect(catalog.refresh()).rejects.toThrow('damaged');
    await expect(start().pin('title')).rejects.toThrow('revoked');
    await expect(start().pin('count')).resolves.toMatchObject(otherData);
    publish(1, initial);
    await expect(start().refresh()).rejects.toThrow('replay');
    publish(3, initial);
    await expect(start().refresh()).rejects.toThrow('replay');
    expect(await storage.getWorkflow('title')).toEqual(local);
  });

  it('rejects forged metadata, incompatible data, expired indexes and damaged cache bytes', async () => {
    const { catalog, files, storage, publish, expire } = await publicFixture();
    await catalog.refresh();
    publish(2, repaired);
    files.set(indexPath, files.get(indexPath)!.replace('500', '900'));
    await expect(catalog.refresh()).rejects.toThrow('signature');
    publish(2, repaired, { minVersion: '1.11' });
    await expect(catalog.refresh()).rejects.toThrow('extension update');
    expect(await catalog.pin('title')).toMatchObject(firstData);
    const stored = (await storage.readPublic())!;
    stored.bodies.set(sha(JSON.stringify(firstData)), JSON.stringify(repairedData));
    await storage.replacePublic(stored.generation, { ...stored, generation: stored.generation + 1 });
    await expect(catalog.pin('title')).rejects.toThrow('damaged');
    expire();
    await expect(catalog.pin('count')).rejects.toThrow('expired');
    await expect(catalog.refresh()).rejects.toThrow('expired');
  });

  it('data_cannot_install_code: signed new authority or executable fields need review', async () => {
    const { catalog, publish } = await publicFixture();
    await catalog.refresh();
    const attempts = [
      { ...otherData, steps: [{ execute_script: 'evil()' }] },
      { ...otherData, variant: 'extra_fields' },
      { ...otherData, operation: 'read_title' },
      { ...otherData, wasm: 'AGFzbQ==' },
    ];
    for (const [i, count] of attempts.entries()) {
      publish(i + 2, { ...repaired, count });
      await expect(catalog.refresh()).rejects.toThrow('approval required');
      // The valid first item must not be partially activated.
      expect(await catalog.pin('title')).toMatchObject(firstData);
    }
    publish(6, { title: 'x'.repeat(4097) });
    await expect(catalog.refresh()).rejects.toThrow('size limit');
    expect(await catalog.pin('title')).toMatchObject(firstData);
  });
});
