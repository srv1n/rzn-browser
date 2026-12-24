import { arxivHtml } from './fixtures/timingPages';
import { browserBundle } from './fixtures/browserBundle';
import { attachWorker } from './fixtures/nativeJobs';
// BFL-T-0036: the extension claims a server job, runs it with the in-extension runner and posts
// the result, with no helper. Needs a dev build: `bun run build:dev`.
//
// A small fake fleet server (plain node http on loopback) stands in for the backend: check-in,
// catalog, manifest and result. old.reddit.com resolves to a local HTTPS fixture, as in
// extension-runner-spike.spec.ts. The browser is signed in by seeding the account record the
// extension keeps after a real sign-in (fleet/account.ts), so no OAuth runs here.
import { chromium, test, expect, type BrowserContext, type Worker } from '@playwright/test';
import { CHECK_IN_ALARM, FakeFleet, CUT_HASH, SEARCH_HASH, LISTING_HASH, LISTING_HTML } from './fixtures/fake-reddit-fleet';
import { execFileSync } from 'child_process';
import fs from 'fs';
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

async function startRedditFixture(dir: string): Promise<number> {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=old.reddit.com'], { stdio: 'ignore' });
  fixture = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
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
    if (req.url?.startsWith('/r/Login/')) {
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
      `--host-resolver-rules=MAP arxiv.org 127.0.0.1:${port}, MAP old.reddit.com 127.0.0.1:${port}, MAP www.google.com 127.0.0.1:${port}, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND`, '--no-proxy-server', '--disable-background-networking', '--disable-component-update',
      '--ignore-certificate-errors',
    ],
  });
  worker = await backgroundWorker();
  extensionId = new URL(worker.url()).host;
  worker = await wakeWorker();
  // What fleet/account.ts stores after a sign-in and enrollment.
  await worker.evaluate(async (server_url) => {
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
  }, serverUrl);
});

test.afterAll(async () => {
  await context?.close();
  if (userDataDir) fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3});
  fleet?.server.close();
  fixture?.close();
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

  // Stop every service worker, as Chrome does to an idle or crashed one.
  // The ServiceWorker domain sees the workers of its page's origin: open an extension page.
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const cdp = await context.newCDPSession(page);
  const versions: string[] = [];
  cdp.on('ServiceWorker.workerVersionUpdated', (event: any) => {
    for (const v of event.versions) if (v.runningStatus === 'running') versions.push(v.versionId);
  });
  await cdp.send('ServiceWorker.enable');
  await expect.poll(() => versions.length, { timeout: 5_000 }).toBeGreaterThan(0);
  for (const versionId of new Set(versions)) await cdp.send('ServiceWorker.stopWorker', { versionId });
  await expect.poll(() => worker.evaluate(() => 1).catch(() => 'stopped'), { timeout: 10_000 }).toBe('stopped');

  // A message from an extension page starts a new worker; its start reports the orphaned job.
  // (Playwright does not hand out the restarted worker, so the page reads the session record.)
  await page.reload();
  await page.evaluate(() => chrome.runtime.sendMessage({ cmd: 'fleet_account', method: 'account.status' }));
  await expect.poll(() => fleet.results.length, { timeout: 15_000 }).toBe(1);
  const body = fleet.results[0].body;
  expect(body).toMatchObject({ job_id: 'job_a3', status: 'aborted', error: 'extension restarted mid-run', lease_expires_at_ms: expect.any(Number) });
  expect(body.run_result).toMatchObject({ run_id: 'fleet-abort-job_a3', status: 'failed', error: { code: 'extension_restarted' } });
  expect(body.run_result.failure_summary).toMatchObject({ error_class: 'browser_unavailable', failing_step_index: null });
  expect(await page.evaluate(async () => (await chrome.storage.session.get('fleet.job'))['fleet.job'] ?? null)).toBeNull();
  // Later tests drive the worker this restart started; Playwright keeps listing only the stopped one.
  worker = await attachWorker(context, `chrome-extension://${extensionId}/background.js`);
  await expect.poll(() => worker.evaluate(() => typeof (globalThis as any).__rznFleet?.handleAlarm).catch(() => null)).toBe('function');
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
