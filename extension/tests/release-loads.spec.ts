// BFL-T-0051 A2 / BFL-T-0052: the released zip, unzipped, loads as an unpacked extension and its
// code finds its own files under v/<version>/ (src/assetPath.ts): the content script injects into a
// page, the dashboard opens, the WASM runner loads.
//
// Needs a release build first: `make release-extension DRY_RUN=1` (writes ../dist/release). The
// runner test also needs a dev build in dist/chrome (`bun run build:dev`, after the release build),
// which it lays out the release way.
// Always Playwright's bundled Chromium in a throwaway profile, never an installed Chrome.
import { chromium, test, expect, type BrowserContext, type Worker } from '@playwright/test';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { layoutRelease } from '../scripts/release';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// RZN_RELEASE_DIR: a folder holding a downloaded latest.json and rzn-extension.zip (the public release).
const releaseDir = process.env.RZN_RELEASE_DIR || path.resolve(__dirname, '../../dist/release');
const zipPath = path.join(releaseDir, 'rzn-extension.zip');
const devBuild = path.resolve(__dirname, '../dist/chrome');

let context: BrowserContext | undefined;
let server: http.Server | undefined;
const tmps: string[] = [];

test.afterEach(async () => {
  await context?.close();
  context = undefined;
});
test.afterAll(() => {
  server?.close();
  for (const dir of tmps) fs.rmSync(dir, { recursive: true, force: true });
});

async function pageServer(): Promise<string> {
  server ??= http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>plain page</title><p>hello</p>');
  });
  if (!server.listening) await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as any).port}/`;
}

async function launch(folder: string): Promise<{ worker: Worker; id: string }> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-release-load-'));
  tmps.push(tmp);
  context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
    headless: process.env.RZN_PW_HEADFUL !== '1',
    channel: 'chromium',
    args: [`--disable-extensions-except=${folder}`, `--load-extension=${folder}`],
  });
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  return { worker, id: new URL(worker.url()).host };
}

test('unzipped release loads; worker, pages, content script and dashboard run from v/<version>/', async () => {
  test.skip(!fs.existsSync(zipPath), 'no release zip; run `make release-extension DRY_RUN=1` first');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-release-zip-'));
  tmps.push(tmp);
  const folder = path.join(tmp, 'rzn-extension');
  execFileSync('unzip', ['-q', zipPath, '-d', folder]);
  const { version, files } = JSON.parse(fs.readFileSync(path.join(releaseDir, 'latest.json'), 'utf8'));
  // The server finds the list of packed scripts through latest.json.
  const packed = fs.readFileSync(path.join(folder, 'v', version, 'packaged-scripts.json'));
  expect(files).toContainEqual({ path: `v/${version}/packaged-scripts.json`, sha256: createHash('sha256').update(packed).digest('hex'), bytes: packed.length });
  expect(fs.readdirSync(folder).sort()).toEqual(['manifest.json', 'v']);

  const { worker, id } = await launch(folder);
  const v = `v/${version}/`;
  expect(new URL(worker.url()).pathname).toBe(`/${v}background.js`);

  // The first install opens the Account page (background.ts onInstalled, through assetURL).
  await expect.poll(() => context!.pages().map((p) => p.url()), { timeout: 10_000 })
    .toContain(`chrome-extension://${id}/${v}dashboard.html#account`);

  const failed: string[] = [];
  for (const file of ['popup.html', 'dashboard.html#account']) {
    const page = await context!.newPage();
    page.on('requestfailed', (r) => failed.push(r.url()));
    page.on('response', (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`); });
    await page.goto(`chrome-extension://${id}/${v}${file}`);
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(() => document.styleSheets.length)).toBeGreaterThan(0);
    expect(await page.evaluate(() => chrome.runtime.getManifest().version)).toBe(version);
  }
  expect(failed).toEqual([]);

  // The content script registered at install points into v/<version>/ (Chrome refuses a missing file).
  const registered = await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts());
  expect(registered.find((s: any) => s.id === 'rzn_main')?.js).toEqual([`${v}contentScript.js`]);

  // The content script injects into a web page and answers the background's handshake.
  const pageUrl = await pageServer();
  const web = await context!.newPage();
  await web.goto(pageUrl);
  await expect.poll(() => worker.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url: `${url}*` });
    return (await chrome.tabs.sendMessage(tab.id!, { cmd: 'rzn_handshake' }).catch(() => null))?.success === true;
  }, pageUrl), { timeout: 10_000 }).toBe(true);

  // The runner module is where the code looks for it.
  const wasmOk = await worker.evaluate(async () => {
    const worker = (chrome.runtime.getManifest() as any).background.service_worker as string;
    const bytes = await (await fetch(chrome.runtime.getURL(worker.replace(/[^/]*$/, '') + 'runner/rzn_runner_bg.wasm'))).arrayBuffer();
    return WebAssembly.validate(bytes);
  });
  expect(wasmOk).toBe(true);
});

test('a dev build laid out as a release: the WASM runner loads through its own path', async () => {
  test.skip(!fs.existsSync(path.join(devBuild, 'manifest.json')), 'no build in dist/chrome');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-release-dev-'));
  tmps.push(tmp);
  const version = JSON.parse(fs.readFileSync(path.join(devBuild, 'manifest.json'), 'utf8')).version;
  const folder = path.join(tmp, 'rzn-extension');
  layoutRelease(devBuild, folder, version);
  const { worker } = await launch(folder);
  const dev = await expect.poll(() => worker.evaluate(() => typeof (globalThis as any).__rznRunner?.load === 'function'), { timeout: 5_000 })
    .toBe(true).then(() => true, () => false);
  test.skip(!dev, 'dist/chrome is not a dev build (`bun run build:dev`)');
  const load = await worker.evaluate(() => (globalThis as any).__rznRunner.load().then((r: any) => ({ ok: true, ...r }), (e: any) => ({ ok: false, error: String(e?.message || e) })));
  expect(load).toMatchObject({ ok: true });
});
