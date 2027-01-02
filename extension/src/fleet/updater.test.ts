import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { publicKeyB64, signReleaseList } from '../../scripts/release';
import { MemoryKeyValueStore } from './catalog';
import { createUpdater, safeReleasePath, UPDATER_KEY, type ExtensionFolder, type UpdaterRecord } from './updater';

const BASE = 'https://files.test/extension';
const OLD = '2026.1203.1.1';
const NEW = '2026.1204.1.1';
const { privateKey } = crypto.generateKeyPairSync('ed25519');
const PEM = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
const PUB = publicKeyB64(PEM);
const enc = (text: string) => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex');

/** A release of `version`: its files and the signed list. */
function release(version: string, extra: Record<string, string> = {}) {
  const files: Record<string, Uint8Array> = {
    'manifest.json': enc(JSON.stringify({ version, background: { service_worker: `v/${version}/background.js` } })),
    [`v/${version}/background.js`]: enc(`self.v = '${version}';`),
    [`v/${version}/runner/whole-jobs-v1.json`]: enc('{}'),
    [`v/${version}/runner/rzn_runner_bg.wasm`]: enc('wasm'),
  };
  for (const [p, body] of Object.entries(extra)) files[p] = enc(body);
  const list = signReleaseList(version, Object.entries(files).map(([path, b]) => ({ path, sha256: sha(b), bytes: b.length })), PEM);
  return { files, list };
}

function make(opts: { served?: ReturnType<typeof release>; list?: unknown; wayA?: boolean; probeLands?: boolean; corrupt?: string; failWrite?: string; releaseLayout?: boolean } = {}) {
  const served = opts.served ?? release(NEW);
  const disk = new Map<string, Uint8Array>();
  const downloads = new Map<number, string>();
  const removed: number[] = [];
  const forgotten: number[] = [];
  const hidden: boolean[] = [];
  let nextId = 1;
  const fetch = vi.fn(async (url: string) => {
    if (url === `${BASE}/latest.json`) return new Response(JSON.stringify(opts.list ?? served.list));
    const prefix = `${BASE}/files/v/${served.list.version}/`;
    const body = url.startsWith(prefix) ? served.files[url.slice(prefix.length)] : undefined;
    return body ? new Response(body as BodyInit) : new Response('missing', { status: 404 });
  });
  const folder: ExtensionFolder = {
    async write(path, url) {
      if (opts.failWrite === path) throw new Error(`download of ${path} interrupted: USER_CANCELED`);
      let bytes: Uint8Array;
      if (url.startsWith('data:')) bytes = Uint8Array.from(atob(url.split(',')[1]), (c) => c.charCodeAt(0));
      else {
        const r = await fetch(url);
        if (!r.ok) throw new Error('interrupted');
        bytes = new Uint8Array(await r.arrayBuffer());
      }
      if (opts.corrupt === path) bytes = enc('tampered');
      // The probe lands somewhere this extension cannot read when way A misses its folder.
      if (!(path.includes('probe-') && opts.probeLands === false)) disk.set(path, bytes);
      const id = nextId++;
      downloads.set(id, path);
      return id;
    },
    read: async (path) => disk.get(path) ?? null,
    async remove(ids) {
      for (const id of ids) { removed.push(id); disk.delete(downloads.get(id)!); }
    },
    forget: async (ids) => void forgotten.push(...ids),
    hide: async (on) => void hidden.push(on),
  };
  const kv = new MemoryKeyValueStore();
  const notifyManual = vi.fn(async () => true);
  const written = vi.fn();
  const updater = createUpdater({
    kv, runningVersion: OLD, releaseLayout: opts.releaseLayout ?? true, wayA: async () => opts.wayA ?? true,
    config: async () => ({ baseUrl: BASE, publicKeyB64: PUB }), folder, fetch: fetch as any, notifyManual, written,
    random: () => 'r1',
  });
  disk.set('manifest.json', enc(JSON.stringify({ version: OLD })));
  return { updater, disk, removed, forgotten, hidden, notifyManual, written, kv, served, fetch };
}

describe('A1: a newer signed release is written, manifest.json last', () => {
  it.each(['whole-jobs-v1.json', 'rzn_runner_bg.wasm'])('keeps the worker when a signed update lacks %s', async missing => {
    const served = release(NEW, { [`v/${NEW}/runner/whole-jobs-v2.json`]: '{}' });
    served.list = signReleaseList(NEW, served.list.files.filter(f => !f.path.endsWith('/' + missing)), PEM);
    const t = make({ served });
    const before = new Map(t.disk);
    expect(await t.updater.check()).toBe('incompatible');
    expect(t.disk).toEqual(before);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.written).not.toHaveBeenCalled();
    expect(t.notifyManual).not.toHaveBeenCalled();
  });

  it('writes every file under v/<version>/, checks each, then the manifest', async () => {
    const t = make();
    expect(await t.updater.check()).toBe('written');
    for (const [p, b] of Object.entries(t.served.files)) expect(t.disk.get(p)).toEqual(b);
    expect(t.written).toHaveBeenCalledOnce();
    expect(t.notifyManual).not.toHaveBeenCalled();
    expect(t.hidden).toEqual([true, false]);
    const record = (await t.kv.get<UpdaterRecord>(UPDATER_KEY))!;
    expect(record.probe).toEqual({ version: OLD, ok: true });
    expect(record.downloads?.[NEW]).toHaveLength(3); // the three v/ files; manifest.json's entry is dropped
    expect(t.forgotten).toHaveLength(1);
    expect(t.removed).toEqual([1]); // the probe file
    expect([...t.disk.keys()].some((p) => p.includes('probe-'))).toBe(false);
  });

  it('a later start on the new version deletes the files it downloaded for older versions', async () => {
    const t = make();
    await t.kv.set(UPDATER_KEY, { downloads: { '2026.1202.1.1': [7, 8], [NEW]: [9] }, manual: OLD });
    await t.updater.cleanup();
    expect(t.removed).toEqual([7, 8]);
    expect(await t.kv.get(UPDATER_KEY)).toMatchObject({ downloads: { [NEW]: [9] }, manual: null });
  });
});

describe('A2: a bad signature or a bad hash leaves the running version untouched', () => {
  it('refuses a list whose signature fails and writes nothing', async () => {
    const served = release(NEW);
    const t = make({ served, list: { ...served.list, version: '2026.1205.1.1' } });
    expect(await t.updater.check()).toBe('bad_signature');
    expect((await t.updater.record()).latest_version).toBeUndefined();
    expect(t.disk.get('manifest.json')).toEqual(enc(JSON.stringify({ version: OLD })));
    expect(t.disk.size).toBe(1);
  });

  it('a file that does not match its hash stops before manifest.json', async () => {
    const t = make({ corrupt: `v/${NEW}/runner/rzn_runner_bg.wasm` });
    expect(await t.updater.check()).toBe('manual');
    expect(t.disk.get('manifest.json')).toEqual(enc(JSON.stringify({ version: OLD })));
    expect(t.written).not.toHaveBeenCalled();
    expect(t.notifyManual).toHaveBeenCalledWith(NEW);
    expect(t.hidden).toEqual([true, false]);
  });

  it('a manifest.json that does not match is never written', async () => {
    const served = release(NEW);
    served.files['manifest.json'] = enc('{"version":"9.9.9"}');
    const t = make({ served });
    expect(await t.updater.check()).toBe('manual');
    expect(t.disk.get('manifest.json')).toEqual(enc(JSON.stringify({ version: OLD })));
  });

  it('refuses a signed list with a path outside v/<version>/', async () => {
    const t = make({ served: release(NEW, { '../evil.js': 'x' }) });
    expect(await t.updater.check()).toBe('manual');
    expect(t.disk.size).toBe(1);
  });

  it('a retry after a partial write keeps the files that landed', async () => {
    const t = make({ failWrite: `v/${NEW}/runner/rzn_runner_bg.wasm` });
    expect(await t.updater.check()).toBe('manual');
    expect(t.disk.has(`v/${NEW}/background.js`)).toBe(true);
    expect(t.disk.get('manifest.json')).toEqual(enc(JSON.stringify({ version: OLD })));
  });
});

describe('A3: when way A does not reach the folder, the fallback notice', () => {
  it('a probe that is not found shows "Update RZN" and writes nothing', async () => {
    const t = make({ probeLands: false });
    expect(await t.updater.check()).toBe('manual');
    expect(t.notifyManual).toHaveBeenCalledWith(NEW);
    expect(await t.kv.get(UPDATER_KEY)).toMatchObject({ manual: NEW, probe: { version: OLD, ok: false } });
    expect(t.disk.size).toBe(1);
    // The failed probe is remembered: no second probe (no second Save dialog) on the next check.
    expect(await t.updater.check()).toBe('manual');
    expect(t.removed).toEqual([1]);
  });

  it('a platform without way A goes straight to the notice', async () => {
    const t = make({ wayA: false });
    expect(await t.updater.check()).toBe('manual');
    expect(t.disk.size).toBe(1);
  });
});

describe('A4: an older or equal version is ignored', () => {
  it.each([OLD, '2026.1202.9.9'])('%s', async (version) => {
    const t = make({ served: release(version) });
    expect(await t.updater.check()).toBe('current');
    expect((await t.updater.record()).latest_version).toBe(version);
    expect(t.disk.size).toBe(1);
    expect(t.notifyManual).not.toHaveBeenCalled();
  });

  it('a flat dev build never updates', async () => {
    const t = make({ releaseLayout: false });
    expect(await t.updater.check()).toBe('disabled');
    expect(t.fetch).not.toHaveBeenCalled();
    expect(await t.updater.inspectDeveloperCopy()).toBe('disabled');
    expect(await t.updater.record()).toMatchObject({ latest_version: NEW, last_check_ms: expect.any(Number) });
    expect(t.disk.size).toBe(1);
    expect(t.notifyManual).not.toHaveBeenCalled();
  });
});

describe('safeReleasePath', () => {
  it('accepts manifest.json and plain paths under v/<version>/ only', () => {
    expect(safeReleasePath('manifest.json', NEW)).toBe(true);
    expect(safeReleasePath(`v/${NEW}/a/b.js`, NEW)).toBe(true);
    for (const bad of [`v/${NEW}/`, `v/${NEW}/../x`, `v/${OLD}/a.js`, 'a.js', `v/${NEW}/a\\b`, `v/${NEW}//a`]) {
      expect(safeReleasePath(bad, NEW)).toBe(false);
    }
  });
});
