// BFL-T-0051 A2: the released zip, unzipped, loads as an unpacked extension.
// Needs a release build first: `make release-extension DRY_RUN=1` (writes ../dist/release).
// Always Playwright's bundled Chromium in a throwaway profile, never an installed Chrome.
import { chromium, test, expect, type BrowserContext } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const releaseDir = path.resolve(__dirname, '../../dist/release');
const zipPath = path.join(releaseDir, 'rzn-extension.zip');

test.skip(!fs.existsSync(zipPath), 'no release zip; run `make release-extension DRY_RUN=1` first');

let context: BrowserContext;
let tmp: string;

test.afterAll(async () => {
  await context?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test('unzipped release loads, its worker and pages run from v/<version>/', async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-release-load-'));
  const folder = path.join(tmp, 'rzn-extension');
  execFileSync('unzip', ['-q', zipPath, '-d', folder]);
  const { version } = JSON.parse(fs.readFileSync(path.join(releaseDir, 'latest.json'), 'utf8'));
  expect(fs.readdirSync(folder).sort()).toEqual(['manifest.json', 'v']);

  context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
    headless: process.env.RZN_PW_HEADFUL !== '1',
    channel: 'chromium',
    args: [`--disable-extensions-except=${folder}`, `--load-extension=${folder}`],
  });
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  const workerUrl = new URL(worker.url());
  expect(workerUrl.pathname).toBe(`/v/${version}/background.js`);

  const failed: string[] = [];
  const page = await context.newPage();
  page.on('requestfailed', (r) => failed.push(r.url()));
  page.on('response', (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`); });
  await page.goto(`chrome-extension://${workerUrl.host}/v/${version}/popup.html`);
  await page.waitForLoadState('networkidle');
  expect(await page.evaluate(() => document.styleSheets.length)).toBeGreaterThan(0);
  expect(failed).toEqual([]);
  expect(await page.evaluate(() => chrome.runtime.getManifest().version)).toBe(version);
});
