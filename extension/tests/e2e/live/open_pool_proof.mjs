// Open-pool proof, live against app.rzn.ai (backend docs/plans/browser-fleet/open-pool.md section 9,
// BFL-T-0056). One browser per call: Playwright's bundled Chromium in a throwaway profile, never an
// installed Chrome or a person's profile. No helper is installed or started.
//
//   bun tests/e2e/live/open_pool_proof.mjs join <dir>
//       Row 6: a fresh profile opens /join, downloads the zip through the page, unzips it into
//       <dir>/Downloads/rzn-extension; the extension is then loaded unpacked (the
//       --load-extension switch, which is what "Load unpacked" does), and the page must turn green
//       (body.installed) and the setup tab must open.
//   bun tests/e2e/live/open_pool_proof.mjs run <dir> <email> [--pool on|off] [--reddit <handle>]
//       Rows 1, 2, 5: the browser of <dir> (after `join`) signs in through the extension with
//       <email> (the code is read from build1's development outbox, scripts/dev/desktop_test_otp.sh
//       in the backend checkout), turns the pool switch on or off, adds a Reddit account by typed
//       handle and finishes setup. It then stays open and takes jobs until <dir>/stop exists,
//       writing <dir>/state.json (account status and pool view) every 15 s.
//
// Environment: RZN_BACKEND_DIR (backend checkout, default ../backend next to this repo),
// RZN_PW_HEADFUL=1 to watch. No token is printed or written; the profile holds the only copy.
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const backend = process.env.RZN_BACKEND_DIR || path.resolve(here, '../../../../../backend');
const SERVER = 'https://app.rzn.ai';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' }) + ' IST';
const log = (...a) => console.log(`[${stamp()}]`, ...a);

const [cmd, dirArg, ...rest] = process.argv.slice(2);
if (!cmd || !dirArg) { console.error('usage: join <dir> | run <dir> <email> [--pool on|off] [--reddit handle]'); process.exit(2); }
const dir = path.resolve(dirArg);
const profile = path.join(dir, 'profile');
const downloads = path.join(dir, 'Downloads');
const extDir = path.join(downloads, 'rzn-extension');
fs.mkdirSync(downloads, { recursive: true });

async function launch(withExtension) {
  const args = withExtension ? [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`] : [];
  return chromium.launchPersistentContext(profile, {
    headless: process.env.RZN_PW_HEADFUL !== '1', channel: 'chromium', acceptDownloads: true,
    ignoreDefaultArgs: withExtension ? ['--disable-extensions'] : [], args, viewport: { width: 1280, height: 900 },
  });
}

async function waitFor(what, probe, ms = 60_000, every = 500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await probe().catch(() => undefined);
    if (v) return v;
    await sleep(every);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const dashboardOf = (ctx) => ctx.pages().find((p) => p.url().includes('/dashboard.html'));

async function join() {
  fs.rmSync(extDir, { recursive: true, force: true });
  let ctx = await launch(false);
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(`${SERVER}/join`);
  const link = page.locator('a[href$="rzn-extension.zip"]').first();
  log('join page open; download link', await link.getAttribute('href'));
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
  const zip = path.join(downloads, 'rzn-extension.zip');
  await download.saveAs(zip);
  execFileSync('unzip', ['-q', '-o', zip, '-d', extDir]);
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  log('downloaded and unzipped version', manifest.version, `(${fs.statSync(zip).size} bytes)`);
  await ctx.close();

  ctx = await launch(true);
  const joinPage = ctx.pages()[0] || (await ctx.newPage());
  await joinPage.goto(`${SERVER}/join`);
  const setup = await waitFor('the setup tab', async () => dashboardOf(ctx), 30_000);
  log('setup tab opened by itself:', setup.url().replace(/^chrome-extension:\/\/[^/]+/, 'chrome-extension://<id>'));
  await waitFor('the join page to turn green', () => joinPage.evaluate(() => document.body.classList.contains('installed')), 30_000);
  const status = await joinPage.locator('#status').innerText();
  log('join page turned green; status line:', JSON.stringify(status));
  await joinPage.screenshot({ path: path.join(dir, 'join-green.png'), fullPage: false });
  await setup.screenshot({ path: path.join(dir, 'setup-tab.png') });
  fs.writeFileSync(path.join(dir, 'join.json'), JSON.stringify({ at: stamp(), version: manifest.version, status, setup: true }, null, 2));
  await ctx.close();
}

function otp(email) {
  return execFileSync(path.join(backend, 'scripts/dev/desktop_test_otp.sh'), [email], { encoding: 'utf8' }).trim();
}

async function signIn(ctx, dash, email) {
  const before = (() => { try { return otp(email); } catch { return null; } })();
  const [tab] = await Promise.all([ctx.waitForEvent('page'), dash.locator('[data-sign-in]').click()]);
  await tab.waitForLoadState();
  log('sign-in page:', new URL(tab.url()).pathname);
  await tab.locator('input[name=email]').fill(email);
  await tab.locator('form button').click();
  await tab.locator('input[name=otp]').waitFor({ timeout: 20_000 });
  const code = await waitFor('the emailed code', async () => { const c = otp(email); return c && c !== before ? c : undefined; }, 60_000, 2_000);
  log('code arrived in the outbox for', email);
  await tab.locator('input[name=otp]').fill(code);
  await tab.locator('form button').click();
  await waitFor('the sign-in tab to close', async () => tab.isClosed(), 30_000);
}

async function run() {
  const email = rest[0];
  const opt = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  const pool = opt('--pool') || 'on';
  const reddit = opt('--reddit');
  const ctx = await launch(true);
  const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 15_000 }));
  const extId = new URL(worker.url()).host;
  let dash = dashboardOf(ctx);
  if (!dash) { dash = await ctx.newPage(); }
  const base = new URL(worker.url()).pathname.replace(/background\.js$/, '');
  await dash.goto(`chrome-extension://${extId}${base}dashboard.html#account`);
  await dash.waitForLoadState();
  await waitFor('the account page', async () => (await dash.locator('[data-sign-in], [data-pool], [data-sign-out], [data-finish-setup]').count()) > 0, 20_000);
  if ((await dash.locator('[data-sign-in]').count()) > 0) {
    await signIn(ctx, dash, email);
    log('signed in as', email);
  }
  await waitFor('the pool switch', async () => (await dash.locator('[data-pool]').count()) > 0, 30_000);
  const box = dash.locator('[data-pool]').first();
  const want = pool === 'on';
  if ((await box.isChecked()) !== want) await box.click();
  await waitFor(`pool switch ${pool}`, async () => (await dash.locator('[data-pool]').first().isChecked()) === want, 15_000);
  log('pool switch', pool);
  if (reddit) {
    const input = dash.locator('[data-handle-input="reddit"]');
    if (await input.count()) {
      await input.fill(reddit);
      await dash.locator('[data-handle-save="reddit"]').click();
      await waitFor('the reddit account', async () => (await dash.locator('[data-site-row="reddit"]').innerText()).includes(reddit), 15_000);
      log('reddit account added by typed handle:', reddit);
    } else log('reddit already has an account here');
  }
  if (await dash.locator('[data-finish-setup]').count()) {
    await dash.locator('[data-finish-setup]').click();
    log('setup finished');
  }
  await dash.screenshot({ path: path.join(dir, `account-${pool}.png`), fullPage: true });
  // Stay open: the worker checks in and takes jobs. state.json says what this browser holds.
  const stop = path.join(dir, 'stop');
  fs.rmSync(stop, { force: true });
  while (!fs.existsSync(stop)) {
    const w = ctx.serviceWorkers()[0];
    const state = await w?.evaluate(async () => {
      const fleet = globalThis.__rznFleet;
      const ask = (method) => fleet?.handleMessage?.({ method }, { id: chrome.runtime.id, url: chrome.runtime.getURL('dashboard.html') }).then((r) => r?.result ?? r).catch((e) => ({ error: String(e) }));
      return { version: chrome.runtime.getManifest().version, status: await ask('account.status'), pool: await ask('account.get_pool') };
    }).catch((e) => ({ error: String(e) }));
    if (state?.status && typeof state.status === 'object') { delete state.status.device_token; delete state.status.token; }
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ at: stamp(), ...state }, null, 2));
    await sleep(15_000);
  }
  await dash.screenshot({ path: path.join(dir, `account-${pool}-end.png`), fullPage: true }).catch(() => undefined);
  await ctx.close();
  log('stopped');
}

// Row 3: the contributor's own credentials against every operator route of the pool tenant.
// Runs in the extension's worker, which holds them; only statuses and short bodies come out.
async function probe() {
  const [jobId, deviceId] = rest;
  const ctx = await launch(true);
  const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 15_000 }));
  const W = encodeURIComponent('reddit/listing');
  const routes = [
    ['GET', '/v1/fleet/jobs'], ['POST', '/v1/fleet/jobs', { workflow_id: 'reddit/listing', params: { subreddit: 'rust' }, lane: 'pool', target: { kind: 'tag', value: 'site:reddit' } }],
    ['GET', `/v1/fleet/jobs/${jobId}`], ['POST', `/v1/fleet/jobs/${jobId}/cancel`],
    ['GET', '/v1/fleet/devices'], ['POST', `/v1/fleet/devices/${deviceId}/revoke`], ['POST', `/v1/fleet/devices/${deviceId}/reactivate`],
    ['PATCH', `/v1/fleet/devices/${deviceId}`, { name: 'x' }],
    ['GET', '/v1/fleet/enrollment-codes'], ['POST', '/v1/fleet/enrollment-codes', {}],
    ['GET', '/v1/fleet/workflows'], ['POST', '/v1/fleet/workflows', { id: 'probe/x' }], ['GET', `/v1/fleet/workflows/${W}/versions`],
    ['POST', `/v1/fleet/catalog/${W}/release`, { content_hash: '0', force: true, pool_safe: true }],
    ['POST', `/v1/fleet/catalog/${W}/pause`, { reason: 'probe' }], ['POST', `/v1/fleet/catalog/${W}/rollback`, {}],
    ['POST', `/v1/fleet/catalog/${W}/retire`], ['PUT', '/v1/fleet/families/reddit-browser', {}],
    ['GET', '/v1/fleet/candidates'], ['GET', '/v1/fleet/schedules'], ['POST', '/v1/fleet/schedules', {}],
    ['GET', '/v1/fleet/health/workflows'], ['GET', `/v1/fleet/health/devices/${deviceId}`], ['GET', '/v1/fleet/history'],
    ['GET', `/v1/fleet/jobs/${jobId}/artifacts`],
  ];
  const out = await worker.evaluate(async ({ routes }) => {
    const stored = (await chrome.storage.local.get('rzn_fleet_account')).rzn_fleet_account || {};
    const creds = { device: stored.device?.device_token, user: stored.access_token };
    const result = { stored_keys: Object.keys(stored).sort(), rows: [] };
    for (const [who, token] of Object.entries(creds)) {
      if (!token) { result.rows.push({ who, missing: true }); continue; }
      for (const [method, path, body] of routes) {
        const r = await fetch(`${stored.server_url}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = (await r.text()).slice(0, 160);
        result.rows.push({ who, method, path, status: r.status, body: text });
      }
    }
    return result;
  }, { routes });
  fs.writeFileSync(path.join(dir, 'probe.json'), JSON.stringify({ at: stamp(), ...out }, null, 2));
  for (const r of out.rows) log(r.who, r.method || '', r.path || '', r.status ?? 'missing', (r.body || '').replace(/\s+/g, ' ').slice(0, 100));
  log('stored keys:', out.stored_keys.join(','));
  await ctx.close();
}

// Row 7: the same browser started without Playwright. Playwright takes over Chrome's downloads, so
// under `run` the updater's probe never reaches the extension folder; here Chromium is spawned
// directly (as tests/self-update.spec.ts does) with downloads going to <dir>/Downloads, Developer
// mode on, and watched over raw CDP until its worker runs a newer version or <dir>/stop exists.
async function update() {
  const { spawn } = await import('node:child_process');
  const prefsPath = path.join(profile, 'Default', 'Preferences');
  const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
  prefs.download = { ...(prefs.download || {}), default_directory: downloads, prompt_for_download: false, directory_upgrade: true };
  prefs.savefile = { ...(prefs.savefile || {}), default_directory: downloads };
  prefs.extensions = { ...(prefs.extensions || {}), ui: { ...(prefs.extensions?.ui || {}), developer_mode: true } };
  fs.writeFileSync(prefsPath, JSON.stringify(prefs));
  fs.rmSync(path.join(profile, 'DevToolsActivePort'), { force: true });
  const child = spawn(chromium.executablePath(), [
    `--user-data-dir=${profile}`, process.env.RZN_PW_HEADFUL === '1' ? '' : '--headless=new', '--no-first-run', '--use-mock-keychain',
    '--password-store=basic', '--no-default-browser-check', '--remote-debugging-port=0',
    `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, 'about:blank',
  ].filter(Boolean), { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  await waitFor('DevTools', async () => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').includes('\n'), 20_000);
  const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let next = 1; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = next++; pending.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const evaluate = async (match, expression) => {
    const { targetInfos } = await send('Target.getTargets');
    const t = targetInfos.find(match); if (!t) throw new Error('no such target');
    const { sessionId } = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    try { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId); return r.result.value; }
    finally { await send('Target.detachFromTarget', { sessionId }).catch(() => undefined); }
  };
  const workers = async () => (await send('Target.getTargets')).targetInfos.filter((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://')).map((t) => t.url);
  const { targetId } = await send('Target.createTarget', { url: 'chrome://extensions' });
  await waitFor('Developer mode on', () => evaluate((t) => t.targetId === targetId,
    `(() => { const t = document.querySelector('extensions-manager')?.shadowRoot?.querySelector('extensions-toolbar')?.shadowRoot?.querySelector('#devMode'); if (!t) return false; if (!t.checked) t.click(); return t.checked; })()`), 15_000);
  await send('Target.closeTarget', { targetId });
  const start = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8')).version;
  log('started directly; version on disk', start);
  if (process.env.RZN_CLEAR_PROBE === '1') {
    // A probe recorded while Playwright owned the downloads says nothing about this launch.
    const [w] = await waitFor('the worker', async () => { const u = await workers(); return u.length ? u : undefined; }, 15_000);
    log('cleared probe', await evaluate((t) => t.url === w, `chrome.storage.local.get('fleet.updater').then((r) => { const x = r['fleet.updater'] || {}; const was = JSON.stringify(x.probe); delete x.probe; return chrome.storage.local.set({ 'fleet.updater': x }).then(() => was); })`));
  }
  const stop = path.join(dir, 'stop');
  fs.rmSync(stop, { force: true });
  let last = '';
  while (!fs.existsSync(stop)) {
    const urls = await workers().catch(() => []);
    const running = urls.map((u) => (u.match(/\/v\/([^/]+)\/background\.js$/) || [])[1]).filter(Boolean);
    const record = urls.length ? await evaluate((t) => t.type === 'service_worker' && t.url === urls[0],
      `chrome.storage.local.get('fleet.updater').then((r) => { const x = r['fleet.updater'] || {}; return JSON.stringify({ last_check_ms: x.last_check_ms, manual: x.manual, probe: x.probe, status: x.last_status || x.status }); })`).catch((e) => String(e)) : '';
    const disk = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8')).version;
    const line = `disk=${disk} worker=${running.join(',') || '-'} updater=${record}`;
    if (line !== last) { log(line); last = line; }
    if (running.length && running.every((v) => v !== start)) { log('running the new version with no click'); break; }
    await sleep(20_000);
  }
  if (!fs.existsSync(stop)) { await sleep(60_000); log('still running', (await workers()).join(',')); }
  while (!fs.existsSync(stop)) await sleep(5_000);
  child.kill('SIGTERM');
  log('stopped');
}

if (cmd === 'join') await join();
else if (cmd === 'update') await update();
else if (cmd === 'run') await run();
else if (cmd === 'probe') await probe();
else { console.error(`unknown command ${cmd}`); process.exit(2); }
