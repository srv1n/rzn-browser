// BFL-T-0052: the extension moves itself to a newer signed release with no click (open-pool spec
// section 5.2, src/fleet/updater.ts).
//
// An older release-layout build sits in a test `Downloads/rzn-extension`, as a person who unzipped
// the release would have it. A local server plays the release bucket, signed with a throwaway key;
// dev builds read that bucket and key from `fleet.updater.test` in storage (production builds never
// do). Needs a dev build in dist/chrome: `bun run build:dev`.
//
// Playwright's bundled Chromium is started directly, never an installed Chrome: Playwright's own
// launcher takes over the download behaviour (as in spikes/self-update/run.ts), so the worker is
// driven over raw CDP.
import { chromium, expect, test } from '@playwright/test';
import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { fileList, layoutRelease, publicKeyB64, signReleaseList } from '../scripts/release';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const built = path.resolve(__dirname, '../dist/chrome');
const OLD = '1.0.0.1';
const NEW = '1.0.0.2';

const { privateKey } = crypto.generateKeyPairSync('ed25519');
const PEM = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
const PUB = publicKeyB64(PEM);

let root: string;
const browsers: ChildProcess[] = [];

/** The dev build as release `version`, laid out under `out`. */
function releaseAt(version: string, out: string): void {
  const src = path.join(root, `src-${version}`);
  if (!fs.existsSync(src)) {
    fs.cpSync(built, src, { recursive: true });
    const m = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'));
    m.version = version;
    m.version_name = version;
    fs.writeFileSync(path.join(src, 'manifest.json'), JSON.stringify(m, null, 2));
  }
  layoutRelease(src, out, version);
}

/** The release bucket: `latest.json` and `files/v/<version>/<path>`. */
class Bucket {
  latest = '';
  tamper: string | null = null;
  dir = '';
  server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://bucket');
    if (url.pathname === '/extension/latest.json') return void res.end(this.latest);
    const m = /^\/extension\/files\/v\/([^/]+)\/(.+)$/.exec(url.pathname);
    const file = m ? path.join(this.dir, m[2]) : '';
    if (!m || !file.startsWith(this.dir) || !fs.existsSync(file)) return void ((res.statusCode = 404), res.end());
    res.end(m[2] === this.tamper ? Buffer.from('tampered') : fs.readFileSync(file));
  });
  base = '';
  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.base = `http://127.0.0.1:${(this.server.address() as any).port}/extension`;
  }
  publish(version: string, pem = PEM): void {
    this.dir = path.join(root, `bucket-${version}`);
    releaseAt(version, this.dir);
    this.latest = JSON.stringify(signReleaseList(version, fileList(this.dir), pem));
  }
}

/** One Chromium over raw CDP. */
class Browser {
  ws!: WebSocket;
  next = 1;
  pending = new Map<number, (msg: any) => void>();
  constructor(readonly debugPort: number) {}
  async connect(): Promise<void> {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${this.debugPort}/json/version`)).json();
    this.ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve) => (this.ws.onopen = resolve));
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)!(msg);
        this.pending.delete(msg.id);
      }
    };
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  /** Evaluates `expression` (awaiting a promise) in the first target whose url matches. */
  async evaluate(match: (t: any) => boolean, expression: string): Promise<any> {
    const { targetInfos } = await this.send('Target.getTargets');
    const target = targetInfos.find(match);
    if (!target) throw new Error('no such target');
    const { sessionId } = await this.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    try {
      const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    } finally {
      await this.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
    }
  }
  async workerUrls(): Promise<string[]> {
    const { targetInfos } = await this.send('Target.getTargets');
    return targetInfos.filter((t: any) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://')).map((t: any) => t.url);
  }
  /** Evaluates in this extension's worker of `version`. */
  inWorker(version: string, expression: string): Promise<any> {
    return this.evaluate((t) => t.type === 'service_worker' && t.url.endsWith(`/v/${version}/background.js`), expression);
  }
}

/** Starts Chromium with the extension at `extDir`, downloads to `downloads`, Developer mode on. */
async function launch(name: string, extDir: string, downloads: string): Promise<Browser> {
  const profile = path.join(root, `profile-${name}`);
  fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
    download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true },
    savefile: { default_directory: downloads },
    extensions: { ui: { developer_mode: true } },
  }));
  const child = spawn(chromium.executablePath(), [
    `--user-data-dir=${profile}`, process.env.RZN_PW_HEADFUL === '1' ? '' : '--headless=new', '--no-first-run', '--use-mock-keychain',
    '--password-store=basic', '--no-default-browser-check', '--remote-debugging-port=0',
    `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, 'about:blank',
  ].filter(Boolean), { stdio: 'ignore' });
  browsers.push(child);
  const portFile = path.join(profile, 'DevToolsActivePort');
  await expect.poll(() => fs.existsSync(portFile), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => fs.readFileSync(portFile, 'utf8').includes('\n')).toBe(true);
  const browser = new Browser(Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]));
  await browser.connect();
  // Developer mode, as a person who loaded an unpacked extension has it: without it a reload disables it.
  const { targetId } = await browser.send('Target.createTarget', { url: 'chrome://extensions' });
  await expect.poll(() => browser.evaluate((t) => t.targetId === targetId,
    `(() => { const t = document.querySelector('extensions-manager')?.shadowRoot?.querySelector('extensions-toolbar')?.shadowRoot?.querySelector('#devMode'); if (!t) return false; if (!t.checked) t.click(); return t.checked; })()`,
  ).catch(() => false), { timeout: 10_000 }).toBe(true);
  await browser.send('Target.closeTarget', { targetId });
  await expect.poll(() => browser.workerUrls(), { timeout: 15_000 }).toContainEqual(expect.stringContaining(`/v/${OLD}/background.js`));
  await expect.poll(() => browser.inWorker(OLD, `typeof globalThis.__rznUpdater?.check === 'function'`).catch(() => false), { timeout: 10_000 }).toBe(true);
  return browser;
}

/** A person's Downloads with the older release unzipped in it, and a browser running it. */
async function installedOld(name: string, inDownloads = true): Promise<{ browser: Browser; extDir: string }> {
  const downloads = path.join(root, name, 'Downloads');
  const extDir = inDownloads ? path.join(downloads, 'rzn-extension') : path.join(root, name, 'Elsewhere', 'rzn-extension');
  fs.mkdirSync(downloads, { recursive: true });
  releaseAt(OLD, extDir);
  const browser = await launch(name, extDir, downloads);
  await browser.inWorker(OLD, `chrome.storage.local.set({ 'fleet.updater.test': { base_url: ${JSON.stringify(bucket.base)}, public_key: ${JSON.stringify(PUB)} } })`);
  return { browser, extDir };
}

const diskVersion = (extDir: string) => JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8')).version;
const check = (browser: Browser) => browser.inWorker(OLD, `globalThis.__rznUpdater.check()`);
const record = (browser: Browser, version = OLD) => browser.inWorker(version, `chrome.storage.local.get('fleet.updater').then((r) => r['fleet.updater'])`);

let bucket: Bucket;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(built, 'background.js')) || !fs.readFileSync(path.join(built, 'background.js'), 'utf8').includes('__rznUpdater')) {
    throw new Error('dist/chrome is not a dev build with the updater: run `bun run build:dev`');
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-self-update-'));
  bucket = new Bucket();
  await bucket.start();
});

test.afterAll(() => {
  for (const child of browsers) child.kill('SIGKILL');
  bucket?.server.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test('A1: a newer signed release runs with no click, its downloads hidden from the list', async () => {
  bucket.publish(NEW);
  bucket.tamper = null;
  const { browser, extDir } = await installedOld('a1');
  expect(await check(browser)).toBe('written');
  expect(diskVersion(extDir)).toBe(NEW);
  // self_reload sees the new manifest and reloads: the worker now runs from v/<new>/.
  await expect.poll(() => browser.workerUrls(), { timeout: 20_000 }).toContainEqual(expect.stringContaining(`/v/${NEW}/background.js`));
  await expect.poll(() => browser.inWorker(NEW, 'chrome.runtime.getManifest().version').catch(() => null), { timeout: 10_000 }).toBe(NEW);
  const after = await record(browser, NEW);
  expect(after.manual ?? null).toBeNull();
  expect(after.downloads[NEW].length).toBeGreaterThan(5);
  // Only the new version's files stay listed (for the next version to delete); manifest.json and the probe are erased.
  const listed: string[] = await browser.inWorker(NEW, `chrome.downloads.search({}).then((d) => d.map((x) => x.filename))`);
  expect(listed.some((f) => f.endsWith('/rzn-extension/manifest.json') || f.includes('probe-'))).toBe(false);
  expect(listed.every((f) => f.includes(`/rzn-extension/v/${NEW}/`))).toBe(true);
  expect(fs.readdirSync(path.join(extDir, 'v')).filter((f) => f.startsWith('probe-'))).toEqual([]);
});

test('A2: a bad signature leaves the old version running and untouched', async () => {
  const { privateKey: other } = crypto.generateKeyPairSync('ed25519');
  bucket.publish(NEW, other.export({ format: 'pem', type: 'pkcs8' }) as string);
  bucket.tamper = null;
  const { browser, extDir } = await installedOld('a2-sig');
  expect(await check(browser)).toBe('bad_signature');
  expect(diskVersion(extDir)).toBe(OLD);
  expect(fs.existsSync(path.join(extDir, 'v', NEW))).toBe(false);
  expect(await browser.inWorker(OLD, 'chrome.runtime.getManifest().version')).toBe(OLD);
});

test('A2: a file that does not match its hash leaves the old version running', async () => {
  bucket.publish(NEW);
  bucket.tamper = `v/${NEW}/background.js`;
  const { browser, extDir } = await installedOld('a2-hash');
  expect(await check(browser)).toBe('manual');
  expect(diskVersion(extDir)).toBe(OLD);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  expect(await browser.workerUrls()).not.toContainEqual(expect.stringContaining(`/v/${NEW}/`));
  expect(await browser.inWorker(OLD, 'chrome.runtime.getManifest().version')).toBe(OLD);
  expect((await record(browser)).manual).toBe(NEW);
});

test('A3: a folder the downloads cannot reach gets the "Update RZN" notice', async () => {
  bucket.publish(NEW);
  bucket.tamper = null;
  const { browser, extDir } = await installedOld('a3', false);
  expect(await check(browser)).toBe('manual');
  expect(diskVersion(extDir)).toBe(OLD);
  expect(await record(browser)).toMatchObject({ manual: NEW, probe: { version: OLD, ok: false } });
  const status = await browser.inWorker(OLD, `globalThis.__rznFleet.handleMessage({ method: 'account.status' }, { id: chrome.runtime.id, url: chrome.runtime.getURL('v/${OLD}/dashboard.html') })`);
  expect(status.result?.self_update ?? status.self_update).toEqual({ manual: NEW });
});
