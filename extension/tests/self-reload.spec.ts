// BFL-T-0049: the extension reloads itself when manifest.json on disk names a new version, with
// no click. Playwright's bundled Chromium loads a copy of the unpacked build; the test then
// rebuilds that copy with the real manifest step of the build (scripts/build-ext.ts, which stamps
// the version from the build signature) and watches the new version start.
//
// Needs a build first: `make build-ext` (dist/chrome is the source of the files).
import { chromium, test, expect, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const built = path.resolve(__dirname, '../dist/chrome');
const FIRST = { signature: '20261203T120000Z', version: '2026.1203.1200.0' };
const SECOND = { signature: '20261203T120001Z', version: '2026.1203.1200.1' };
const HANDSHAKE = { cmd: 'rzn_handshake' };

let root: string;
let extDir: string;
let context: BrowserContext;
let extensionId: string;

/** The build's last step: copy the built files into `<root>/chrome` and write the stamped manifest last. */
function rebuild(signature: string) {
  execFileSync('bun', ['scripts/build-ext.ts', '--target', 'chrome', '--source-dir', built, '--dist-root', root, '--build-signature', signature], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
}

/** The live background worker's manifest version, or null while none answers. */
async function runningVersion(): Promise<string | null> {
  for (const worker of [...context.serviceWorkers()].reverse()) {
    if (!worker.url().startsWith(`chrome-extension://${extensionId}/`)) continue;
    const version = await worker.evaluate(() => chrome.runtime.getManifest().version).catch(() => null);
    if (version) return version;
  }
  return null;
}

async function liveWorker(): Promise<Worker> {
  for (const worker of [...context.serviceWorkers()].reverse()) {
    if (await worker.evaluate(() => true).catch(() => false)) return worker;
  }
  throw new Error('no live service worker');
}

/** The content script's handshake reply in the first tab on `host`, as the background sees it. */
async function handshake(host: string): Promise<string> {
  const worker = await liveWorker();
  return await worker.evaluate(
    async ({ host, message }) => {
      const [tab] = (await chrome.tabs.query({})).filter((t) => (t.url ?? '').includes(host));
      if (!tab?.id) return 'no tab';
      try {
        const reply: any = await chrome.tabs.sendMessage(tab.id, message);
        return reply?.protocol_version ? 'answered' : 'no answer';
      } catch (error) {
        return `no receiver`;
      }
    },
    { host, message: HANDSHAKE },
  );
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(built, 'background.js'))) throw new Error('no build at dist/chrome: run make build-ext first');
  if (!fs.readFileSync(path.join(built, 'background.js'), 'utf8').includes('fleet.selfReload')) {
    throw new Error('dist/chrome predates self-reload: run make build-ext');
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-self-reload-'));
  extDir = path.join(root, 'chrome');
  rebuild(FIRST.signature);
  // A person loads an unpacked extension with Developer mode on. With it off (Playwright's
  // default profile) Chrome disables the extension on its first reload.
  fs.mkdirSync(path.join(root, 'profile', 'Default'), { recursive: true });
  fs.writeFileSync(path.join(root, 'profile', 'Default', 'Preferences'), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
  context = await chromium.launchPersistentContext(path.join(root, 'profile'), {
    headless: process.env.RZN_PW_HEADFUL !== '1',
    channel: 'chromium',
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  const isBackground = (w: Worker) => w.url().endsWith('/background.js');
  const worker = context.serviceWorkers().find(isBackground) ?? (await context.waitForEvent('serviceworker', { predicate: isBackground, timeout: 15_000 }));
  extensionId = new URL(worker.url()).host;
  const extensions = await context.newPage();
  await extensions.goto('chrome://extensions');
  const devMode = await extensions.evaluate(() => {
    const toggle = (document.querySelector('extensions-manager') as any).shadowRoot.querySelector('extensions-toolbar').shadowRoot.querySelector('#devMode');
    if (!toggle.checked) toggle.click();
    return toggle.checked;
  });
  expect(devMode).toBe(true);
  await extensions.close();
  // A catalog site (reddit.com is a top site) and one that is not, both served locally.
  const html = (title: string) => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`;
  await context.route('https://www.reddit.com/**', (route) => route.fulfill({ contentType: 'text/html', body: html('reddit') }));
  await context.route('https://example.org/**', (route) => route.fulfill({ contentType: 'text/html', body: html('example') }));
});

test.afterAll(async () => {
  await context?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test('A1 + A3: a rebuilt folder runs within 10 s with a dashboard open, and open site tabs answer without a refresh', async () => {
  await expect.poll(runningVersion, { timeout: 10_000 }).toBe(FIRST.version);

  const pages: Page[] = [];
  for (const url of ['https://www.reddit.com/r/test', 'https://example.org/']) {
    const page = await context.newPage();
    await page.goto(url);
    pages.push(page);
  }
  // Before the reload both tabs hold the manifest's content script.
  await expect.poll(() => handshake('reddit.com'), { timeout: 10_000 }).toBe('answered');
  await expect.poll(() => handshake('example.org'), { timeout: 10_000 }).toBe('answered');

  const dashboard = await context.newPage();
  await dashboard.goto(`chrome-extension://${extensionId}/dashboard.html`);

  const started = Date.now();
  rebuild(SECOND.signature);
  await expect.poll(runningVersion, { timeout: 10_000, intervals: [250] }).toBe(SECOND.version);
  const tookMs = Date.now() - started;
  console.log(`[self-reload] new version running ${tookMs} ms after the rebuild`);
  expect(tookMs).toBeLessThan(10_000);

  // A3: the catalog-site tab got the content script again; the other site's old script is orphaned.
  await expect.poll(() => handshake('reddit.com'), { timeout: 10_000 }).toBe('answered');
  expect(await handshake('example.org')).toBe('no receiver');

  // No second reload for the same version on disk.
  const worker = await liveWorker();
  await worker.evaluate(() => ((globalThis as any).__selfReloadMarker = true));
  await new Promise((resolve) => setTimeout(resolve, 6_000));
  expect(await worker.evaluate(() => (globalThis as any).__selfReloadMarker === true)).toBe(true);
  expect(await runningVersion()).toBe(SECOND.version);
});
