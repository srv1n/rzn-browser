import { arxivHtml } from './fixtures/timingPages';
import { browserBundle } from './fixtures/browserBundle';
import { attachWorker, startNativeJobs } from './fixtures/nativeJobs';
// BFL-T-0036: the extension claims a server job, runs it with the in-extension runner and posts
// the result, with no helper; the last block runs it again beside a connected and enrolled helper
// (WAS-T-0052). Needs a dev build (`bun run build:dev`) and the debug helper
// (`cargo build -p rzn-browser -p rzn-native-host`).
//
// A small fake fleet server (plain node http on loopback) stands in for the backend: check-in,
// catalog, manifest and result. old.reddit.com resolves to a local HTTPS fixture, as in
// extension-runner-spike.spec.ts. The browser is signed in by seeding the account record the
// extension keeps after a real sign-in (fleet/account.ts), so no OAuth runs here.
import { chromium, test, expect, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { CHECK_IN_ALARM, FakeFleet, CUT_HASH, SEARCH_HASH, LISTING_HASH, LISTING_HTML, WRITE_HASH, ARTICLE, DEBUGGER_STEPS, LIVE, REFUSED } from './fixtures/fake-reddit-fleet';
import { answerLiveSite, LIVE_HOSTS, LIVE_JOBS } from './fixtures/liveSites';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import type http from 'http';
import https from 'https';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = browserBundle;
let userDataDir: string;
let context: BrowserContext;
let worker: Worker;
let extensionId: string;
let fleet: FakeFleet;
let serverUrl: string;
let fixture: https.Server;
let hangSeen = false;
let onceSeen = 0;
let writesSeen = 0;
const unanswered: http.ServerResponse[] = [];
let flakySeen = false;
/** Every page and file the sites were asked for. */
const sitesSeen: string[] = [];

async function startRedditFixture(dir: string): Promise<number> {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=old.reddit.com'], { stdio: 'ignore' });
  fixture = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    // arxiv.org/write never answers, nor does /r/Once/ the first time.
    if (req.url === '/write') return void (writesSeen++, unanswered.push(res));
    if (req.url?.startsWith('/r/Once/') && ++onceSeen === 1) return void unanswered.push(res);
    sitesSeen.push(req.headers.host + (req.url ?? ''));
    if (answerLiveSite(req, res)) return;
    if (req.headers.host === 'arxiv.org' && req.url === '/article') {
      res.writeHead(200, {'Content-Type': 'text/html'}).end(`<!doctype html><html><head><title>Fixture</title></head><body><article><h1>Fixture</h1>${'<p>Words of the fixture article, long enough to be a paragraph of its own.</p>'.repeat(30)}</article></body></html>`);
      return;
    }
    if (req.headers.host === 'arxiv.org') {
      res.writeHead(200, {'Content-Type': 'text/html'}).end(arxivHtml('fixture query'));
      return;
    }
    // /r/Hang never answers: the job stays mid-run until the worker is stopped.
    if (req.url?.startsWith('/r/Hang/')) {
      hangSeen = true;
      return;
    }
    // Typed stops: /r/Login/ redirects to the sign-in page; the header names another reader.
    const html = (body: string) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><body>${body}</body></html>`);
    };
    // /r/Flaky/ asks for a sign-in the first time only.
    if (req.url?.startsWith('/r/Login/') || (req.url?.startsWith('/r/Flaky/') && !flakySeen)) {
      flakySeen ||= req.url.startsWith('/r/Flaky/');
      res.writeHead(302, { Location: 'https://old.reddit.com/login/?dest=listing' });
      return void res.end();
    }
    // /r/Consent/ sends the page to the site's cookie choice, on another host, while the job reads it.
    if (req.url?.startsWith('/r/Consent/')) return html(`<script>setTimeout(() => { location.href = 'https://consent.reddit.com/m'; }, 1500)</script>`);
    if (req.url?.startsWith('/login')) return html('<div id="login_login-main"><form action="/login"></form></div>');
    if (req.url?.startsWith('/r/Challenge/')) {
      return html('<h1>Please verify you are human</h1><form id="challenge-form"></form>');
    }
    if (req.url === '/') return html('<div id="header-bottom-right"><span class="user"><a href="https://old.reddit.com/user/bob/">bob</a></span></div>');
    // /r/Slow/ answers after 4 s: dev builds retry the missing helper every 1 s meanwhile.
    if (req.url?.startsWith('/r/Slow/')) {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(LISTING_HTML);
      }, 4_000);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(LISTING_HTML);
  });
  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  return (fixture.address() as any).port;
}

async function backgroundWorker(): Promise<Worker> {
  // The newest one: a stopped worker can stay listed after its successor starts.
  const found = context.serviceWorkers().filter((w) => w.url().includes('background')).at(-1);
  return found || (await context.waitForEvent('serviceworker', { timeout: 15_000 }));
}

/** Wakes the worker the way an extension page would, and waits for the fleet hook. */
async function wakeWorker(): Promise<Worker> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`).catch(() => undefined);
  // A message starts a stopped worker.
  await page.evaluate(() => chrome.runtime.sendMessage({ cmd: 'fleet_account', method: 'account.status' })).catch(() => undefined);
  let w!: Worker;
  // A worker that was just stopped may still be listed until Playwright sees it close.
  await expect.poll(async () => {
    w = await backgroundWorker();
    return w.evaluate(() => typeof (globalThis as any).__rznFleet?.handleAlarm === 'function').catch(() => false);
  }, { timeout: 10_000 }).toBeTruthy();
  await page.close();
  return w;
}

/** What fleet/account.ts stores after a sign-in and enrollment. */
const seedAccount = async (server_url: string) => {
  await chrome.storage.local.set({
    rzn_fleet_account: {
      version: 'rzn.fleet.account',
      server_url,
      refresh_token: 'rt_test',
      access_token: 'at_test',
      access_expires_at: Date.now() + 3_600_000,
      user_id: 'u1',
      device: { device_id: 'dev_ext', device_token: 'fld_test', name: 'Chrome on Mac', poll_interval_seconds: 45 },
    },
  });
};
const seedSignIn = (w: Worker, url: string) => w.evaluate(seedAccount, url);

const checkIn = (w: Worker) => w.evaluate((name) => (globalThis as any).__rznFleet.handleAlarm({ name }), CHECK_IN_ALARM);

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-fleet-job-'));
  fleet = new FakeFleet();
  serverUrl = await fleet.listen();
  const port = await startRedditFixture(userDataDir);
  context = await chromium.launchPersistentContext(userDataDir, {
    env: { HOME: userDataDir, CFFIXED_USER_HOME: userDataDir, USERPROFILE: userDataDir,
      XDG_CONFIG_HOME: path.join(userDataDir, '.config'), PATH: process.env.PATH || '' },
    headless: process.env.RZN_PW_HEADFUL !== '1',
    // RZN_PW_EXECUTABLE: a local Chromium, where Playwright's own is not installed.
    ...(process.env.RZN_PW_EXECUTABLE ? { executablePath: process.env.RZN_PW_EXECUTABLE } : { channel: (process.env.RZN_PW_CHANNEL || (process.env.RZN_PW_HEADFUL === '1' ? undefined : 'chromium')) as any }),
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      `--host-resolver-rules=MAP arxiv.org 127.0.0.1:${port}, MAP old.reddit.com 127.0.0.1:${port}, MAP www.google.com 127.0.0.1:${port}, ${LIVE_HOSTS.map((host) => `MAP ${host} 127.0.0.1:${port}, `).join('')}EXCLUDE 127.0.0.1, MAP * ~NOTFOUND`, '--no-proxy-server', '--disable-background-networking', '--disable-component-update',
      '--ignore-certificate-errors',
    ],
  });
  worker = await backgroundWorker();
  extensionId = new URL(worker.url()).host;
  worker = await wakeWorker();
  await seedSignIn(worker, serverUrl);
});

test.afterAll(async () => {
  await context?.close();
  if (userDataDir) fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3});
  fleet?.server.close();
  fixture?.close();
});

// Playwright sends focus emulation to every page. Launch its Chromium directly so that
// only the extension can make the inactive fixture load its timeline.
test('an unselected server tab reads a list that stays empty without drawing', async ({}, info) => {
  test.setTimeout(90_000);
  const local = new FakeFleet();
  const url = await local.listen();
  const id = 'x/profile_posts';
  local.queue.push({ job_id: 'draw_list', workflow_id: id, workflow_hash: LIVE[id].hash,
    params: LIVE_JOBS[id].params, lane: 'mine', lease_expires_at_ms: Date.now() + 120_000, execution_deadline_seconds: 60 });
  const dir = info.outputPath('extension');
  fs.cpSync(extensionPath, dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'background.js'), `
    chrome.runtime.onInstalled.addListener(async () => {
      const report = name => fetch('${url}/control/' + name);
      try {
        const person = await chrome.tabs.create({ url: 'https://x.com/home', active: true });
        const control = await chrome.tabs.create({ url: 'https://x.com/jack', active: false });
        while ((await chrome.tabs.get(control.id)).status !== 'complete') await new Promise(r => setTimeout(r, 50));
        const [state] = await chrome.scripting.executeScript({ target: { tabId: control.id },
          func: () => document.hidden && !document.querySelector('article') });
        await chrome.tabs.remove(control.id);
        if (!state.result) return report('not-hidden');
        await report('hidden');
        chrome.tabs.onActivated.addListener(() => report('selected'));
        chrome.windows.onFocusChanged.addListener(id => { if (id !== person.windowId) report('focus-changed'); });
        await (${seedAccount.toString()})('${url}');
        const sender = { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') };
        const call = (method, params) => globalThis.__rznFleet.handleMessage({ method, params }, sender);
        if (!(await call('account.add_site', {system: 'x', handle: 'reader_account', source: 'checked'})).success) return report('site');
        if (!(await call('account.set_source', {source: 'cloud', enabled: true})).success) return report('source');
        await globalThis.__rznFleet.handleAlarm({ name: '${CHECK_IN_ALARM}' });
      } catch (e) { await report('error-' + encodeURIComponent(String(e))); }
    });
  `);
  const port = (fixture.address() as any).port;
  const browser = spawn(chromium.executablePath(), [
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []), // GitHub's Ubuntu refuses Chromium's own sandbox
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--no-proxy-server', '--ignore-certificate-errors', '--use-mock-keychain',
    '--password-store=basic', '--user-data-dir=' + info.outputPath('profile'),
    `--host-resolver-rules=MAP x.com 127.0.0.1:${port}, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND`,
    '--disable-extensions-except=' + dir, '--load-extension=' + dir, 'about:blank',
  ], { stdio: 'ignore' });
  try {
    const reports = () => local.requests.filter(r => r.startsWith('/control/'));
    await expect.poll(() => local.results.length || reports().some(r => r !== '/control/hidden'), {timeout: 70_000}).toBeTruthy();
    expect(reports()).toEqual(['/control/hidden']);
    expect(local.results[0].body).toMatchObject({ status: 'succeeded' });
    expect(JSON.stringify(local.results[0].body.run_result.output)).toContain(LIVE_JOBS[id].holds);
  } finally {
    browser.kill();
    local.server.close();
  }
});

test('cloud_needs_explicit_switch: a signed-in profile checks in but takes no jobs', async () => {
  await checkIn(worker);
  expect(fleet.polls.at(-1).max_jobs).toBe(0);
  const page = await context.newPage();
  await page.goto('chrome-extension://' + extensionId + '/popup.html');
  const enabled = await page.evaluate(() => chrome.runtime.sendMessage({
    cmd: 'fleet_account', method: 'account.set_source', params: {source: 'cloud', enabled: true},
  }));
  expect(enabled).toMatchObject({success: true, result: {cloud: true, local: true}});
  await page.close();
});

test('fleet_job_after_control_plane_removal cloud_job_without_helper: a queued reddit/listing job is claimed, run and its result posted, with no helper', async () => {
  fleet.queue.push({
    job_id: 'job_a1',
    workflow_id: 'reddit/listing',
    workflow_hash: LISTING_HASH,
    params: { subreddit: 'NewParents', limit: 25 },
    lease_expires_at_ms: Date.now() + 10 * 60_000,
    execution_deadline_seconds: 120,
    lane: 'mine',
  });
  // First check-in syncs the catalog; the next asks for and gets the job.
  await checkIn(worker);
  await expect.poll(async () => { await checkIn(worker); return fleet.queue.length; }, { timeout: 15_000 }).toBe(0);
  const claimed = fleet.polls.find((p) => p.max_jobs === 1);
  expect(claimed.health).toMatchObject({ browser_running: true, extension_bridge_up: true, cli_version: 'extension' });

  await expect.poll(() => fleet.results.length, { timeout: 30_000 }).toBe(1);
  const [result] = fleet.results;
  expect(result.path).toBe('/v1/fleet/jobs/job_a1/result');
  expect(result.auth).toBe('Bearer fld_test');
  expect(result.body.status, JSON.stringify(result.body.run_result?.error)).toBe('succeeded');
  expect(result.body.run_result).toMatchObject({ version: 'rzn.run_result', run_id: 'fleet-job_a1', workflow_id: 'reddit/listing' });
  expect(result.body.run_result.output.items.map((i: any) => i.key)).toEqual(['reddit:thread:aaa111', 'reddit:thread:bbb222']);
  expect(result.body.error).toBeNull();

  // The job is gone from the device: the next check-in reports nothing running and asks again.
  await checkIn(worker);
  expect(fleet.polls.at(-1)).toMatchObject({ active_job_ids: [], max_jobs: 1 });
});

test('cloud_jobs_any_workflow: another catalog site delivers to its own endpoint', async () => {
  fleet.queue.push({
    job_id: 'paper', workflow_id: 'arxiv/search', workflow_hash: SEARCH_HASH, lane: 'mine',
    params: {search_query: 'fixture query'}, lease_expires_at_ms: Date.now() + 60_000,
  });
  await checkIn(worker);
  await expect.poll(() => fleet.results.length, {timeout: 30_000}).toBe(2);
  const [first, second] = fleet.results;
  expect(first.path).toBe('/v1/fleet/jobs/job_a1/result');
  expect(second.path).toBe('/v1/fleet/jobs/paper/result');
  expect(second.body.run_result).toMatchObject({status: 'succeeded', workflow_id: 'arxiv/search',
    output: [{arxiv_id: 'arXiv:1234.5678', title: 'Fixture paper'}]});
});

test('A4: retries to reach a missing helper during a job never cancel it', async () => {
  fleet.results = [];
  // No helper in this profile: each retry opens a native port that fails at once.
  fleet.queue.push({
    job_id: 'job_a4', lane: 'mine',
    workflow_id: 'reddit/listing',
    workflow_hash: LISTING_HASH,
    params: { subreddit: 'Slow', limit: 25 },
    lease_expires_at_ms: Date.now() + 10 * 60_000,
    execution_deadline_seconds: 120,
  });
  await checkIn(worker);
  await expect.poll(() => fleet.results.length, { timeout: 30_000 }).toBe(1);
  const body = fleet.results[0].body;
  expect(body.status, JSON.stringify(body.run_result?.error)).toBe('succeeded');
  expect(body.run_result.output.items.map((i: any) => i.key)).toEqual(['reddit:thread:aaa111', 'reddit:thread:bbb222']);
  // A port that failed is never reported as a helper.
  expect(await worker.evaluate(() => (globalThis as any).__rznNativeHostConfirmed?.() ?? null)).toBe(false);
});

/** Runs one job and gives the result the server was posted. */
async function postedFor(jobId: string, params: Record<string, unknown>, workflow = { workflow_id: 'reddit/listing', workflow_hash: LISTING_HASH }): Promise<any> {
  fleet.results = [];
  fleet.queue.push({
    job_id: jobId, ...workflow, params, lane: 'mine',
    lease_expires_at_ms: Date.now() + 10 * 60_000, execution_deadline_seconds: 120,
  });
  await expect.poll(async () => {
    await checkIn(worker);
    return fleet.results.some((r) => r.path.includes(`/${jobId}/`));
  }, { timeout: 60_000 }).toBe(true);
  return fleet.results.find((r) => r.path.includes(`/${jobId}/`))!.body;
}

/** Stops every service worker of the extension page's origin, as Chrome does to an idle one. */
async function stopWorkers(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const versions: string[] = [];
  cdp.on('ServiceWorker.workerVersionUpdated', (event: any) => {
    for (const v of event.versions) if (v.runningStatus === 'running') versions.push(v.versionId);
  });
  await cdp.send('ServiceWorker.enable');
  await expect.poll(() => versions.length, { timeout: 5_000 }).toBeGreaterThan(0);
  for (const versionId of new Set(versions)) await cdp.send('ServiceWorker.stopWorker', { versionId });
}

/** Stops the worker as Chrome does to an idle or crashed one, and starts the next; gives an extension page. */
async function restartWorker(): Promise<Page> {
  // The ServiceWorker domain sees the workers of its page's origin: open an extension page.
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await worker.evaluate(() => { (globalThis as any).__stopped = false; });
  await stopWorkers(page);
  // Chrome may start the next one at once, and a session attached to the old one then answers for it.
  await expect.poll(() => worker.evaluate(() => (globalThis as any).__stopped ?? 'stopped').catch(() => 'stopped'), { timeout: 10_000 }).toBe('stopped');
  // A message from an extension page starts a new worker; its start reports the orphaned job.
  await page.reload();
  await page.evaluate(() => chrome.runtime.sendMessage({ cmd: 'fleet_account', method: 'account.status' }));
  // Later tests drive the worker this restart started; Playwright keeps listing only the stopped one.
  worker = await attachWorker(context, `chrome-extension://${extensionId}/background.js`);
  await expect.poll(() => worker.evaluate(() => typeof (globalThis as any).__rznFleet?.handleAlarm).catch(() => null)).toBe('function');
  return page;
}

test('a read runs again whenever the server hands it out again, after a failure and after a success', async () => {
  const visits = () => sitesSeen.filter((url) => url.startsWith('old.reddit.com/r/Flaky/')).length;
  const again = () => postedFor('job_again', { subreddit: 'Flaky', limit: 25 });
  // The first page redirects to a sign-in: the job follows it and says so.
  const refused = await again();
  expect(refused).toMatchObject({ status: 'failed', run_result: { failure_summary: { error_class: 'auth_wall' } } });
  const first = visits();
  expect(first).toBeGreaterThan(0);
  expect(await again()).toMatchObject({ status: 'succeeded' });
  const second = visits();
  expect(second).toBeGreaterThan(first);
  expect(await again()).toMatchObject({ status: 'succeeded' });
  expect(visits()).toBeGreaterThan(second);
});

// WAS-T-0055: the real manifests of the live catalog, from the check-in to the site's page and back.
test.describe('the live catalog', () => {
  const run = (id: string, params = LIVE_JOBS[id].params, { manifest, hash } = LIVE[id]) =>
    postedFor(`live_${id.replace('/', '_')}_${++count}`, params, { workflow_id: manifest.id, workflow_hash: hash });
  let count = 0;
  let person: Page;
  let extensionPage: Page;
  const account = (method: string, params: Record<string, unknown>) =>
    extensionPage.evaluate((message) => chrome.runtime.sendMessage({ cmd: 'fleet_account', ...message }), { method, params });
  const attaches = () => worker.evaluate(() => (globalThis as any).__debuggerAttaches.length as number);

  test.beforeAll(async () => {
    // A tab the person has open on the same site, and in front.
    extensionPage = await context.newPage();
    await extensionPage.goto(`chrome-extension://${extensionId}/popup.html`);
    person = await context.newPage();
    await person.goto('https://www.linkedin.com/feed/');
    await person.bringToFront();
    await worker.evaluate(() => {
      const g = globalThis as any;
      g.__debuggerAttaches = [];
      g.__commands = [];
      g.__selections = [];
      chrome.tabs.onActivated.addListener(({ tabId }) => g.__selections.push(tabId));
      const send = chrome.debugger.sendCommand.bind(chrome.debugger);
      (chrome.debugger as any).sendCommand = (...args: any[]) => {
        g.__commands.push(args.slice(0, 3));
        return (send as any)(...args);
      };
      const attach = chrome.debugger.attach.bind(chrome.debugger);
      (chrome.debugger as any).attach = (...args: any[]) => { g.__debuggerAttaches.push(args[0]); return (attach as any)(...args); };
    });
  });
  test.beforeEach(async () => {
    await worker.evaluate(() => {
      const g = globalThis as any;
      g.__debuggerAttaches = [];
      g.__commands = [];
      g.__selections = [];
    });
  });
  test.afterEach(async () => {
    const commands = await worker.evaluate(() => (globalThis as any).__commands);
    for (const command of commands) expect(command).toEqual([
      { tabId: expect.any(Number) }, 'Emulation.setFocusEmulationEnabled', { enabled: true },
    ]);
  });
  test.afterAll(async () => { await person?.close(); await extensionPage?.close(); });

  test('a workflow that uses the signed-in session is refused until the person added an account for the site', async () => {
    const seen = sitesSeen.length;
    const body = await run('linkedin/posts');
    expect(body).toMatchObject({ status: 'failed', error: expect.stringContaining('no linkedin account is added in this browser') });
    expect(sitesSeen.slice(seen)).toEqual([]);
  });

  test('Check reads the account of a site whose scripts need the debugger as a string', async () => {
    test.setTimeout(90_000);
    for (const [system, handle] of [['linkedin', 'alice'], ['x', 'reader_account']]) {
      expect(await account('account.check_site', { system })).toMatchObject({ success: true, result: { result: 'signed_in', handle } });
      expect(await account('account.add_site', { system, handle, source: 'checked' })).toMatchObject({ success: true, result: { ok: true } });
    }
    expect(await attaches()).toBe(0);
    expect(person.url()).toBe('https://www.linkedin.com/feed/');
  });

  for (const id of Object.keys(LIVE)) test(`${id} runs in the job's own unselected tab with drawing only where needed`, async () => {
    test.setTimeout(120_000);
    expect(LIVE_JOBS, `${id} is live: give it a page in fixtures/liveSites.ts`).toHaveProperty([id]);
    const pages = context.pages().length;
    const body = await run(id);
    expect(body.status, JSON.stringify(body.run_result?.error) + JSON.stringify(body.run_result?.failure_summary)).toBe('succeeded');
    expect(JSON.stringify(body.run_result.output)).toContain(LIVE_JOBS[id].holds);
    const drawn = /^(x|linkedin)\//.test(id);
    expect(await attaches()).toBe(drawn ? 1 : 0);
    expect(await worker.evaluate(() => (globalThis as any).__commands.length)).toBe(drawn ? 1 : 0);
    expect(await worker.evaluate(() => (globalThis as any).__selections)).toEqual([]);
    expect(await person.evaluate(() => document.visibilityState)).toBe('visible');
    expect(person.url()).toBe('https://www.linkedin.com/feed/');
    await expect.poll(() => context.pages().length).toBe(pages);
  });

  test('a job with the signed-in session opens no other site', async () => {
    const seen = sitesSeen.length;
    const body = await run('linkedin/open', { url: 'https://old.reddit.com/r/NewParents/urn:li:activity:7270000000000000000/' });
    expect(body.status).toBe('failed');
    expect(sitesSeen.slice(seen)).toEqual([]);
  });

  /** The next script goes to a tab whose page was replaced by another site's just before. */
  const replacePage = () => worker.evaluate(() => {
    const g = globalThis as any;
    const original = chrome.scripting.executeScript;
    g.__replaced = null;
    (chrome.scripting as any).executeScript = async (injection: any) => {
      if (injection.world !== 'MAIN' || !Array.isArray(injection.args) || injection.args.at(-1) !== '__rzn_eval_error') return original.call(chrome.scripting, injection);
      (chrome.scripting as any).executeScript = original;
      const { tabId } = injection.target;
      await chrome.tabs.update(tabId, { url: 'https://arxiv.org/replacement' });
      for (let i = 0; i < 100; i++) {
        const tab = await chrome.tabs.get(tabId);
        if (tab.url === 'https://arxiv.org/replacement' && tab.status === 'complete') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      // A refusal comes at once; a script that got in can wait for its page for seconds.
      const accepted = setTimeout(() => { g.__replaced ??= 'ran in the wrong page'; }, 500);
      return original.call(chrome.scripting, injection).then(
        (value: any) => { g.__replaced ??= 'ran in the wrong page'; return value; },
        (error: any) => { clearTimeout(accepted); g.__replaced ??= String(error?.message ?? error); throw error; });
    };
  });

  test('a script is refused when its page was replaced: a packed and a text script of a job, and an account check', async () => {
    test.setTimeout(120_000);
    for (const id of ['linkedin/whoami', 'reddit/whoami']) {
      await replacePage();
      expect((await run(id)).status, id).toBe('failed');
      await expect.poll(() => worker.evaluate(() => String((globalThis as any).__replaced)), { message: id }).toMatch(/^No document with id/i);
    }
    await replacePage();
    expect((await account('account.check_site', { system: 'linkedin' })).result?.result).not.toBe('signed_in');
    await expect.poll(() => worker.evaluate(() => String((globalThis as any).__replaced))).toMatch(/^No document with id/i);
  });

  test('a test run from the Activity page opens only the site of its workflow', async () => {
    const seen = sitesSeen.length;
    const pages = (await worker.evaluate(() => chrome.tabs.query({}))).length;
    const run = (url: string) => account('account.test_run', { workflow_id: 'x/open', params: { url } });
    const away = await run('https://arxiv.org/x.com/status/20');
    expect(away.result.entry).toMatchObject({ status: 'failed', message: 'Address outside allowed site' });
    await account('account.remove_site', { system: 'x' });
    expect(await run(LIVE_JOBS['x/open'].params.url as string)).toEqual({ success: false, error: 'This workflow needs your X account. Add it on the Account page, then run it again.' });
    expect(sitesSeen.slice(seen)).toEqual([]);
    expect((await worker.evaluate(() => chrome.tabs.query({}))).length).toBe(pages);
    await account('account.add_site', { system: 'x', handle: 'reader_account', source: 'checked' });
    expect((await run(LIVE_JOBS['x/open'].params.url as string)).result.entry).toMatchObject({ status: 'succeeded' });
  });

  test('a tab the person takes over from a job never gets the debugger, and a local workflow there says what to do', async () => {
    test.setTimeout(120_000);
    const job = run('x/profile_posts');
    let tab: any;
    await expect.poll(async () => (tab = (await worker.evaluate(() => chrome.tabs.query({ url: 'https://x.com/*' })))[0])?.status).toBe('complete');
    await worker.evaluate((id) => chrome.tabs.update(id, { active: true }), tab.id);
    expect((await job).status).toBe('failed');
    for (const step of [
      { type: 'take_screenshot', full_page: true },
      { type: 'execute_javascript', script: 'return 1;', use_cdp_eval: true },
      { type: 'click_element', selector: 'a', use_cdp: true },
      { type: 'capture_responses', url_pattern: 'x', backend: 'cdp' },
    ]) {
      const own = await worker.evaluate(async ([tabId, step]) => (globalThis as any).__rznTestHandleBrokerMessage({ cmd: 'execute_step', req_id: 'own-' + (step as any).type,
        payload: { session_id: 'own', current_tab_id: tabId, tab_ref_target: true, step } }), [tab.id, step] as const);
      console.log('taken tab', step.type, own.error_msg);
      expect(own.success, step.type).toBe(false);
      expect(own.error_msg, step.type).toMatch(/^([A-Z_]+: )?Open the page in a new tab to run this\.$/);
    }
    expect(await attaches()).toBe(1);
    await worker.evaluate((id) => chrome.tabs.remove(id), tab.id);
    await person.bringToFront();
  });

  test('web/article, with no site of its own, reads an https page without an account', async () => {
    test.setTimeout(120_000);
    const opened = sitesSeen.length;
    const body = await run('web/article', { url: 'https://arxiv.org/article' }, ARTICLE);
    expect(body.status, JSON.stringify(body.run_result?.error) + JSON.stringify(body.run_result?.failure_summary)).toBe('succeeded');
    expect(JSON.stringify(body.run_result.output)).toContain('Words of the fixture article');
    const after = sitesSeen.length;
    expect(after).toBeGreaterThan(opened);
    const away = await run('web/article', { url: 'https://127.0.0.1/article' }, ARTICLE);
    expect(away).toMatchObject({ status: 'failed', error: expect.stringContaining('any public https site') });
    // The tab's own address check, after the site check let these pass.
    for (const url of ['https://user:secret@arxiv.org/article', 'https://arxiv.org/article#part']) {
      const body = await run('web/article', { url }, ARTICLE);
      console.log('tab address check', body.status, body.run_result?.failure_summary?.message);
      expect(JSON.stringify(body.run_result), url).toContain('WORK_TAB_TARGET_NOT_APPROVED');
    }
    expect(sitesSeen.slice(after)).toEqual([]);
    expect(await attaches()).toBe(0);
  });

  test('a drawing refusal warns without hiding the extension update instruction', async () => {
    await worker.evaluate(() => {
      const original = chrome.debugger.attach;
      (chrome.debugger as any).attach = async () => {
        (chrome.debugger as any).attach = original;
        throw new Error('Another debugger: private detail');
      };
    });
    const body = await run('linkedin/whoami', {}, REFUSED.unpackaged);
    expect(body.status).toBe('failed');
    expect(body.run_result.warnings).toContainEqual({ code: 'render_unavailable', message: 'render_unavailable' });
    expect(body.run_result.failure_summary.message).toContain('Update the RZN extension');
    expect(body.run_result.error.message).toBe('EVAL_ERROR: step s3 (execute_javascript) failed');
    expect(JSON.stringify(body)).not.toContain('private detail');
  });

  test('a changed revision cannot take a packed script to another site, workflow or argument', async () => {
    test.setTimeout(120_000);
    const why = { unpackaged: 'Update the RZN extension', moved: 'only for https://www.linkedin.com', borrowed: 'not for this workflow', arguments: 'not for this workflow' };
    for (const [name, revision] of Object.entries(REFUSED)) {
      const body = await run(revision.manifest.id, {}, revision);
      expect(body.status, name).toBe('failed');
      expect(body.run_result.failure_summary.message, name).toContain(why[name as keyof typeof why]);
    }
    expect(await attaches()).toBe(Object.keys(REFUSED).length);
  });

  test('no step of a server job gets the debugger', async () => {
    test.setTimeout(180_000);
    for (const [name, revision] of Object.entries(DEBUGGER_STEPS)) {
      const body = await run(revision.manifest.id, name === 'capture' ? { handle: 'jack' } : {}, revision);
      console.log(name, body.status, body.run_result?.failure_summary?.message);
      expect(await attaches(), name).toBe(1); // Only the first job (X capture) needs drawing.
    }
  });
});

// Runs before the listing stops: their bot check puts reddit on a challenge cooldown (fleet/queue.ts).
test('A3: stopping the service worker mid-job posts an interrupted result on restart', async () => {
  fleet.results = [];
  fleet.queue.push({
    job_id: 'job_a3', lane: 'mine',
    workflow_id: 'reddit/listing',
    workflow_hash: LISTING_HASH,
    params: { subreddit: 'Hang' },
    lease_expires_at_ms: Date.now() + 10 * 60_000,
    execution_deadline_seconds: 300,
  });
  await checkIn(worker);
  await expect.poll(() => hangSeen, { timeout: 15_000 }).toBe(true);
  await checkIn(worker);
  expect(fleet.polls.at(-1)).toMatchObject({ active_job_ids: ['job_a3'], max_jobs: 0 });
  expect(await worker.evaluate(async () => (await chrome.storage.session.get('fleet.job'))['fleet.job']?.job_id)).toBe('job_a3');

  // Chrome's own list: Playwright does not know a tab whose page never came.
  const tabs = async (from: Worker | Page) => (await from.evaluate(async () =>
    (await chrome.tabs.query({})).map((tab) => ({ id: tab.id, url: tab.pendingUrl || tab.url || '' })))) as { id: number; url: string }[];
  const before = await tabs(worker);
  const left = before.filter((tab) => tab.url.includes('/r/Hang/'));
  expect(left).toHaveLength(1);
  const page = await restartWorker();
  await expect.poll(() => fleet.results.length, { timeout: 15_000 }).toBe(1);
  const body = fleet.results[0].body;
  expect(body).toMatchObject({ job_id: 'job_a3', status: 'aborted', error: 'extension restarted mid-run', lease_expires_at_ms: expect.any(Number) });
  expect(body.run_result).toMatchObject({ run_id: 'fleet-abort-job_a3', status: 'failed', error: { code: 'extension_restarted' } });
  expect(body.run_result.failure_summary).toMatchObject({ error_class: 'browser_unavailable', failing_step_index: null });
  expect(await page.evaluate(async () => (await chrome.storage.session.get('fleet.job'))['fleet.job'] ?? null)).toBeNull();
  // A new worker closes no tab: the job's own stays too, until the person closes it.
  await page.waitForTimeout(1000);
  const open = (await tabs(page)).map((tab) => tab.id);
  expect(before.filter((tab) => !open.includes(tab.id))).toEqual([]);
  await page.evaluate((id) => chrome.tabs.remove(id), left[0].id);
  await page.close();
});

test('handed back after a worker restart, a read runs again and a write does not', async () => {
  test.setTimeout(120_000);
  for (const [id, workflow, params, started] of [
    ['job_once', { workflow_id: 'reddit/listing', workflow_hash: LISTING_HASH }, { subreddit: 'Once', limit: 25 }, () => onceSeen],
    ['job_write', { workflow_id: 'arxiv/write', workflow_hash: WRITE_HASH }, {}, () => writesSeen],
  ] as const) {
    fleet.results = [];
    const handOut = () => fleet.queue.push({
      job_id: id, ...workflow, params, lane: 'mine',
      lease_expires_at_ms: Date.now() + 10 * 60_000, execution_deadline_seconds: 120,
    });
    handOut();
    // The job before this one may still be closing, and then the check-in asks for none.
    await expect.poll(async () => { await checkIn(worker); return started(); }, { timeout: 15_000 }).toBe(1);
    const page = await restartWorker();
    // Chrome holds a second request for a URL for 20 s while the first is open.
    unanswered.splice(0).forEach((res) => res.end());
    await expect.poll(() => fleet.results.length, { timeout: 15_000 }).toBe(1);
    expect(fleet.results[0].body).toMatchObject({ job_id: id, status: 'aborted' });
    handOut();
    await expect.poll(async () => { await checkIn(worker); return fleet.results.length; }, { timeout: 45_000 }).toBe(2);
    const { body } = fleet.results[1];
    if (id === 'job_once') {
      expect(body.status, JSON.stringify(body.run_result?.error)).toBe('succeeded');
      expect(body.run_result.output.items).toHaveLength(2);
    } else {
      expect(body).toMatchObject({ job_id: id, status: 'failed', error: expect.stringContaining('outcome_unknown') });
      expect(writesSeen).toBe(1);
    }
    await page.close();
  }
});

test('a pause during the check-in gives the arriving job back, and it runs after Resume', async () => {
  test.setTimeout(60_000);
  fleet.results = [];
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const setPaused = (paused: boolean) => page.evaluate((paused) => chrome.runtime.sendMessage({
    cmd: 'fleet_account', method: 'account.set_paused', params: { paused },
  }), paused);
  const handOut = () => fleet.queue.push({
    job_id: 'job_paused', workflow_id: 'reddit/listing', workflow_hash: LISTING_HASH, lane: 'mine', single_delivery: true,
    params: { subreddit: 'NewParents', limit: 25 }, lease_expires_at_ms: Date.now() + 10 * 60_000, execution_deadline_seconds: 120,
  });
  handOut();
  fleet.duringPoll = () => setPaused(true);
  await checkIn(worker);
  await expect.poll(() => fleet.results.length, { timeout: 15_000 }).toBe(1);
  expect(fleet.polls.at(-1).max_jobs).toBe(1);
  expect(fleet.results[0].body).toMatchObject({ job_id: 'job_paused', status: 'aborted',
    run_result: { error: { code: 'tasks_paused' }, failure_summary: { error_class: 'browser_unavailable' } } });
  await setPaused(false);
  handOut();
  await expect.poll(async () => { await checkIn(worker); return fleet.results.length; }, { timeout: 45_000 }).toBe(2);
  expect(fleet.results[1].body.status).toBe('succeeded');
  await page.close();
});

test('listing stops: a job page says it ended and that nobody in particular was signed in', async () => {
  const body = await postedFor('job_s1', { subreddit: 'NewParents', limit: 25 });
  expect(body.run_result.output).toMatchObject({ stop_reason: 'exhausted', next_cursor: null, account: { context: 'unknown' } });
  // A local bound leaves rows on the page: the next page starts after the last one returned.
  const capped = await postedFor('job_s2', { subreddit: 'NewParents', limit: 1 });
  expect(capped.run_result.output).toMatchObject({ stop_reason: 'continue', next_cursor: 't3_aaa111' });
  expect(capped.run_result.output.items).toHaveLength(1);
});

test('listing stops: another account than the expected one delivers nothing', async () => {
  const body = await postedFor('job_s3', { subreddit: 'NewParents', expect_account: 'alice' });
  expect(body.status).toBe('failed');
  expect(body.run_result.failure_summary.error_class).toBe('auth_wall');
  expect(body.run_result.failure_summary.message).toBe('auth wall: reddit account is bob, expected alice');
  expect(body.run_result.output).toMatchObject({ stop_reason: 'auth', items: [], next_cursor: null });
});

test('a page sent to a cookie choice on another host says so', async () => {
  const body = await postedFor('job_consent', { subreddit: 'Consent' });
  expect(body.status).toBe('failed');
  expect(body.run_result.failure_summary.message).toContain('consent_required');
});

test('a step cut off by the bot check names it, also when the step is not run again', async () => {
  const body = await postedFor('job_cut', { to: 'https://www.google.com/sorry/index' }, { workflow_id: 'arxiv/cut', workflow_hash: CUT_HASH });
  expect(body.status).toBe('failed');
  expect(body.run_result.failure_summary.message).toContain('site_challenge');
  expect(body.run_result.failure_summary.error_class).toBe('site_challenge');
});

test('listing stops: a sign-in page is auth, a bot check is challenge', async () => {
  const login = await postedFor('job_s4', { subreddit: 'Login' });
  expect(login.status).toBe('failed');
  expect(login.run_result.failure_summary.error_class).toBe('auth_wall');
  expect(login.run_result.output).toMatchObject({ stop_reason: 'auth', items: [], account: { context: 'public' } });

  const challenge = await postedFor('job_s5', { subreddit: 'Challenge' });
  expect(challenge.status).toBe('failed');
  expect(challenge.run_result.failure_summary.error_class).toBe('site_challenge');
  expect(challenge.run_result.output).toMatchObject({ stop_reason: 'challenge', items: [] });
});

// WAS-T-0052. RZN_BROWSER_BIN runs the first test against another helper: one from before that
// ticket reports `extension_claims` and steps aside, which is the other half of A2.
test.describe('with the desktop helper connected and enrolled', () => {
  let fx: Awaited<ReturnType<typeof startNativeJobs>>;
  let server: FakeFleet;
  const call = async (args: string[]) => {
    const reply = await fx.command([...args, '--json'], { timeoutMs: 15_000 });
    expect(reply.code, reply.stderr).toBe(0);
    return JSON.parse(reply.stdout);
  };

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    server = new FakeFleet(true, ['fld_test', 'fld_helper']);
    const url = await server.listen();
    fx = await startNativeJobs({ loopbackHttps: { host: 'old.reddit.com', port: (fixture.address() as any).port } });
    server.queue.push({
      job_id: 'job_h1', workflow_id: 'reddit/listing', workflow_hash: LISTING_HASH, lane: 'mine',
      params: { subreddit: 'NewParents', limit: 25 },
      lease_expires_at_ms: Date.now() + 10 * 60_000, execution_deadline_seconds: 120,
    });
    // What the helper's own sign-in left behind (`fleet_cli.rs`): a device for this browser.
    fs.writeFileSync(path.join(fx.appBase, 'fleet_config.json'), JSON.stringify({
      version: 'rzn.fleet.device_config', server_url: url, user_id: 'u1', poll_interval_seconds: 1,
      browsers: { [fx.target.browser_instance_id]: { device_id: 'dev_helper', device_token: 'fld_helper', name: 'Mac', browser: 'chrome' } },
    }), { mode: 0o600 });
  });

  test.afterAll(async () => {
    await fx?.close();
    server?.server.close();
  });

  test('signed out: the helper leaves the job in the queue', async () => {
    test.setTimeout(90_000);
    const state = await call(['supervisor', 'call', 'fleet.status', '--app-base', fx.appBase]);
    expect(state.state).toBe('disabled');
    // Long enough for several polls of a helper that claims (it is told one per second).
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    expect(server.seen.some(entry => entry.endsWith(' fld_helper'))).toBe(false);
    expect(server.queue.map((job) => job.job_id)).toEqual(['job_h1']);
    // What makes a helper from before WAS-T-0052 step aside, signed in or not.
    const [target] = (await call(['browser', 'targets', '--app-base', fx.appBase])).targets;
    expect(target.claims_fleet_jobs).toBe(true);
  });

  test('fleet status says why this browser takes no jobs', async () => {
    test.setTimeout(60_000);
    const [browser] = (await call(['fleet', 'status'])).browsers;
    expect(browser).toMatchObject({ browser_instance_id: fx.target.browser_instance_id, takes_jobs: false });
    expect(browser.message).toContain('it is not signed in');
  });

  test('signed in: the extension claims, runs and posts it, and the helper never asks', async () => {
    test.setTimeout(90_000);
    await seedSignIn(fx.worker, server.url);
    await fx.worker.evaluate(() => chrome.storage.local.set({ 'sources.cloud': true }));
    await expect.poll(async () => { await checkIn(fx.worker); return server.results.length; }, { timeout: 45_000 }).toBe(1);
    const [result] = server.results;
    expect(result).toMatchObject({ path: '/v1/fleet/jobs/job_h1/result', auth: 'Bearer fld_test' });
    expect(result.body.status, JSON.stringify(result.body.run_result?.error)).toBe('succeeded');
    expect(result.body.run_result.output.items.map((i: any) => i.key)).toEqual(['reddit:thread:aaa111', 'reddit:thread:bbb222']);
    expect(server.seen).toContain('/v1/fleet/poll fld_test');
    expect(server.seen.some(entry => entry.endsWith(' fld_helper'))).toBe(false);
  });

  test('Pause tasks in this browser holds the next job and the helper, Resume lets it run', async () => {
    test.setTimeout(90_000);
    const page = await fx.context.newPage();
    await page.goto(fx.extensionOrigin + 'popup.html');
    const setPaused = (paused: boolean) => page.evaluate((paused) => chrome.runtime.sendMessage({
      cmd: 'fleet_account', method: 'account.set_paused', params: { paused },
    }), paused);
    const helperPaused = async () => (await call(['supervisor', 'call', 'status.snapshot', '--app-base', fx.appBase])).paused;
    expect(await setPaused(true)).toMatchObject({ success: true, result: { paused: true, helper: true } });
    expect(await helperPaused()).toBe(true);
    server.queue.push({
      job_id: 'job_h2', workflow_id: 'reddit/listing', workflow_hash: LISTING_HASH, lane: 'mine',
      params: { subreddit: 'NewParents', limit: 25 },
      lease_expires_at_ms: Date.now() + 10 * 60_000, execution_deadline_seconds: 120,
    });
    for (let i = 0; i < 3; i++) await checkIn(fx.worker);
    expect(server.polls.slice(-3).map((p) => p.max_jobs)).toEqual([0, 0, 0]);
    expect(server.queue).toHaveLength(1);
    expect(await setPaused(false)).toMatchObject({ success: true, result: { paused: false, helper: true } });
    expect(await helperPaused()).toBe(false);
    await expect.poll(async () => { await checkIn(fx.worker); return server.results.length; }, { timeout: 45_000 }).toBe(2);
    expect(server.results[1].path).toBe('/v1/fleet/jobs/job_h2/result');
    await page.close();
  });

  test('a pause set on the helper while the extension slept holds its first check-in', async () => {
    test.setTimeout(90_000);
    const control = (method: string) => call(['supervisor', 'call', method, '--app-base', fx.appBase]);
    const page = await fx.context.newPage();
    await page.goto(fx.extensionOrigin + 'popup.html');
    await stopWorkers(page);
    await control('automation.pause');
    server.queue.push({
      job_id: 'job_h3', workflow_id: 'reddit/listing', workflow_hash: LISTING_HASH, lane: 'mine',
      params: { subreddit: 'NewParents', limit: 25 },
      lease_expires_at_ms: Date.now() + 10 * 60_000, execution_deadline_seconds: 120,
    });
    const before = server.polls.length;
    await page.reload();
    const status = () => page.evaluate(() => chrome.runtime.sendMessage({ cmd: 'fleet_account', method: 'account.status' }));
    await expect.poll(async () => { await status(); return server.polls.length; }, { timeout: 20_000 }).toBeGreaterThan(before);
    expect(server.polls[before].max_jobs).toBe(0);
    expect((await status()).result).toMatchObject({ paused: true });
    expect(server.queue.map((job) => job.job_id)).toEqual(['job_h3']);
    await control('automation.resume');
    await page.close();
  });
});
