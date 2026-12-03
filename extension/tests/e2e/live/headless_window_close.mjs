// Repro: does removing an extension-created window end a Playwright Chromium (headless or not)?
// The fleet runner opens a window per fleet run (ui/fleetWindow.ts) and removes it at the end; in
// the two-browser pilot both headless browsers exited at that moment.
//
//   node tests/e2e/live/headless_window_close.mjs            # headless
//   RZN_PW_HEADFUL=1 node tests/e2e/live/headless_window_close.mjs
//   KEEPER=1 node ...   # an extension-made window opened first keeps it alive?
//   MODE=tab node ...   # remove the window's only tab instead of the window
//   EXTRA_ARGS=--keep-alive-for-test node ...
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// BARE=1: a minimal MV3 extension with no listeners, to tell Chromium's behaviour from ours.
const bare = process.env.BARE === '1';
const extensionDir = bare ? fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-bare-ext-')) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../dist/chromium');
if (bare) {
  fs.writeFileSync(path.join(extensionDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'bare', version: '1', background: { service_worker: 'sw.js' } }));
  fs.writeFileSync(path.join(extensionDir, 'sw.js'), '');
}
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-window-close-'));
const context = await chromium.launchPersistentContext(profile, {
  headless: process.env.RZN_PW_HEADFUL !== '1', channel: 'chromium', ignoreDefaultArgs: ['--disable-extensions'],
  args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`, ...(process.env.EXTRA_ARGS ? process.env.EXTRA_ARGS.split(' ') : [])],
});
let closed = false;
context.on('close', () => { closed = true; });
const page = context.pages()[0] ?? (await context.newPage());
await page.goto('about:blank');
const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
const before = await worker.evaluate(async () => (await chrome.windows.getAll({ populate: true })).map((w) => ({ id: w.id, type: w.type, tabs: w.tabs?.length })));
const keeper = process.env.KEEPER === '1' ? await worker.evaluate(async () => (await chrome.windows.create({ url: 'about:blank', focused: false })).id) : null;
const made = await worker.evaluate(async () => { const w = await chrome.windows.create({ url: 'about:blank', focused: false }); return { id: w.id, tab: w.tabs?.[0]?.id }; });
const created = made.id;
const during = await worker.evaluate(async () => (await chrome.windows.getAll()).map((w) => w.id));
const how = process.env.MODE === 'tab' ? 'tabs.remove' : 'windows.remove';
await worker.evaluate(async ([how, id, tab]) => { if (how === 'tabs.remove') await chrome.tabs.remove(tab); else await chrome.windows.remove(id); }, [how, created, made.tab]).catch((e) => `remove threw: ${e}`);
await new Promise((r) => setTimeout(r, 3000));
const probe = async (what, fn) => { try { await fn(); return 'ok'; } catch (e) { return `${what}: ${String(e).split('\n')[0]}`; } };
const checks = {
  context_close_event: closed,
  old_page: await probe('old page', () => page.evaluate(() => 1)),
  new_page: await probe('new page', async () => { const p = await context.newPage(); await p.goto('about:blank'); }),
  pages: context.pages().length,
};
const alive = !closed && checks.new_page === 'ok';
const pid = context.browser()?.process?.()?.pid;
console.log(JSON.stringify({ bare, extra: process.env.EXTRA_ARGS || '', how, keeper, headless: process.env.RZN_PW_HEADFUL !== '1', before, created, during, browser_alive_after_remove: alive, checks }));
await context.close().catch(() => undefined);
