// BFL-T-0052: the extension moves itself to a newer signed release with no click (open-pool spec
// section 5.2, src/fleet/updater.ts).
//
// An older release-layout build sits in a test `Downloads/rzn-extension`, as a person who unzipped
// the release would have it. A local server plays the release bucket, signed with a throwaway key;
// dev builds read that bucket and key from `fleet.updater.test` in storage (production builds never
// do). Run with `make test-ext-e2e ARGS=tests/self-update.spec.ts`.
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
const built = process.env.RZN_TEST_BUNDLE || path.resolve(__dirname, '../dist/chrome');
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
    // Direct loopback requests use a path. Chromium sends all other HTTP requests
    // here as a proxy with an absolute URL; never forward them.
    if (!req.url?.startsWith('/')) return void ((res.statusCode = 403), res.end());
    const url = new URL(req.url, 'http://bucket');
    if (url.pathname === '/extension/latest.json') return void res.end(this.latest);
    const m = /^\/extension\/files\/v\/([^/]+)\/(.+)$/.exec(url.pathname);
    const file = m ? path.join(this.dir, m[2]) : '';
    if (!m || !file.startsWith(this.dir) || !fs.existsSync(file)) return void ((res.statusCode = 404), res.end());
    res.end(m[2] === this.tamper ? Buffer.from('tampered') : fs.readFileSync(file));
  });
  base = '';
  async start(): Promise<void> {
    this.server.on('connect', (_req, socket) => socket.destroy());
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
  pending = new Map<number, { finish: (msg: any) => void; fail: (error: Error) => void }>();
  constructor(readonly debugPort: number) {}
  async connect(): Promise<void> {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${this.debugPort}/json/version`, { signal: AbortSignal.timeout(5_000) })).json();
    this.ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ws.close();
        reject(new Error('Chromium CDP did not open'));
      }, 5_000);
      this.ws.onopen = () => { clearTimeout(timer); resolve(); };
      this.ws.onerror = () => { clearTimeout(timer); reject(new Error('Chromium CDP connection failed')); };
    });
    this.ws.onclose = () => {
      for (const pending of this.pending.values()) pending.fail(new Error('Chromium CDP connection closed'));
    };
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      this.pending.get(msg.id)?.finish(msg);
    };
  }
  send(method: string, params: object = {}, sessionId?: string, timeout = 5_000): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.pending.delete(id); };
      const fail = (error: Error) => { done(); reject(error); };
      const timer = setTimeout(() => fail(new Error(`Chromium CDP timed out: ${method}`)), timeout);
      this.pending.set(id, {
        fail,
        finish: (msg) => {
          done();
          if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
          else resolve(msg.result);
        },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        fail(new Error(`Chromium CDP could not send ${method}: ${String(error)}`));
      }
    });
  }
  /** Evaluates `expression` (awaiting a promise) in the first target whose url matches. */
  async evaluate(match: (t: any) => boolean, expression: string, timeout?: number): Promise<any> {
    const { targetInfos } = await this.send('Target.getTargets');
    const target = targetInfos.find(match);
    if (!target) throw new Error('no such target');
    const { sessionId } = await this.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    try {
      const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId, timeout);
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
  inWorker(version: string, expression: string, timeout?: number): Promise<any> {
    return this.evaluate((t) => t.type === 'service_worker' && t.url.endsWith(`/v/${version}/background.js`), expression, timeout);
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
    '--disable-background-networking', `--proxy-server=http://${new URL(bucket.base).host}`,
    // Playwright launches pass this too: GitHub's Ubuntu runners forbid the namespaces Chromium's Linux sandbox needs.
    process.platform === 'linux' ? '--no-sandbox' : '',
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
const check = (browser: Browser) => browser.inWorker(OLD, `globalThis.__rznUpdater.check()`, 30_000);
const record = (browser: Browser, version = OLD) => browser.inWorker(version, `chrome.storage.local.get('fleet.updater').then((r) => r['fleet.updater'])`);

let bucket: Bucket;

test.describe.configure({ mode: 'default' });

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(built, 'background.js')) || !fs.readFileSync(path.join(built, 'background.js'), 'utf8').includes('__rznUpdater')) {
    throw new Error(`No test-bridge updater at ${built}; run make test-ext-e2e ARGS=tests/self-update.spec.ts`);
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-self-update-'));
  bucket = new Bucket();
  await bucket.start();
});

test.afterAll(async () => {
  await Promise.all(browsers.map(child => new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
  })));
  bucket?.server.close();
  // Chromium's helper processes can write to the profile for a moment after the browser dies.
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test('A1: a newer signed release runs with no click, its downloads hidden from the list', async () => {
  bucket.publish(NEW);
  bucket.tamper = null;
  const { browser, extDir } = await installedOld('a1');
  // Dispatch the real check without holding a CDP request open on the worker it replaces.
  await browser.inWorker(OLD, `void globalThis.__rznUpdater.check()`);
  await expect.poll(() => diskVersion(extDir), { message: 'signed release writes its manifest', timeout: 30_000 }).toBe(NEW);
  // self_reload sees the new manifest and reloads: the worker now runs from v/<new>/.
  await expect.poll(() => browser.workerUrls(), { timeout: 20_000 }).toContainEqual(expect.stringContaining(`/v/${NEW}/background.js`));
  await expect.poll(() => browser.inWorker(NEW, 'chrome.runtime.getManifest().version').catch(() => null), { timeout: 10_000 }).toBe(NEW);
  const after = await record(browser, NEW);
  const written = fileList(bucket.dir);
  expect(fileList(extDir).filter((file) => file.path === 'manifest.json' || file.path.startsWith(`v/${NEW}/`))).toEqual(written);
  expect(after).toMatchObject({ manual: null, last_error: null, probe: { version: OLD, ok: true } });
  expect(after.downloads[NEW]).toHaveLength(written.length - 1);
  // Only the new version's files stay listed (for the next version to delete); manifest.json and the probe are erased.
  const listed: string[] = await browser.inWorker(NEW, `chrome.downloads.search({}).then((d) => d.map((x) => x.filename))`);
  expect(listed).toHaveLength(written.length - 1);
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
