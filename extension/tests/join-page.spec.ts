// BFL-T-0053: the join page finds the extension and turns its steps green. Needs a build:
// `bun run build:chrome`. The page is the backend's template (routes/join.html in the rzn backend
// repo, a sibling checkout, or RZN_JOIN_HTML), served by Playwright routing at
// https://app.rzn.ai/join, the origin the manifest's externally_connectable allows. Bundled
// Chromium only.
import { chromium, test, expect, type BrowserContext } from '@playwright/test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../dist/chrome');
const templatePath =
  process.env.RZN_JOIN_HTML || path.resolve(__dirname, '../../../backend/crates/rzn-fleet/src/routes/join.html');

test.skip(!fs.existsSync(templatePath), `join page template not found at ${templatePath}`);

let context: BrowserContext;
let userDataDir: string;

test.beforeAll(async () => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-join-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    headless: process.env.RZN_PW_HEADFUL !== '1',
    channel: (process.env.RZN_PW_CHANNEL || (process.env.RZN_PW_HEADFUL === '1' ? undefined : 'chromium')) as any,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
});

test.afterAll(async () => {
  await context?.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

async function openJoin(origin: string) {
  const html = fs
    .readFileSync(templatePath, 'utf8')
    .replace('__DOWNLOAD_BUTTON__', '<a class="btn" href="https://dl.example/rzn.zip">Download RZN</a>')
    .replace(/__CLIP_\d__/g, '');
  const page = await context.newPage();
  await page.route(`${origin}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: html }));
  await page.goto(`${origin}/join`);
  return page;
}

test('join page: steps turn green when the extension answers', async () => {
  const page = await openJoin('https://app.rzn.ai');
  await expect(page.locator('#status')).toHaveText('Now sign in, in the tab that just opened.', { timeout: 15_000 });
  await expect(page.locator('.step.done')).toHaveCount(6);
});

test('join page: another origin gets no answer', async () => {
  const page = await openJoin('https://example.test');
  await page.waitForTimeout(5_000);
  await expect(page.locator('.step.done')).toHaveCount(0);
  await expect(page.locator('#status')).toHaveText('This page will notice when RZN is installed.');
});
