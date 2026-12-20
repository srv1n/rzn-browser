// BFL-T-0036: the extension claims a server job, runs it with the in-extension runner and posts
// the result, with no helper. Needs a dev build: `bun run build:dev`.
//
// A small fake fleet server (plain node http on loopback) stands in for the backend: check-in,
// catalog, manifest and result. old.reddit.com resolves to a local HTTPS fixture, as in
// extension-runner-spike.spec.ts. The browser is signed in by seeding the account record the
// extension keeps after a real sign-in (fleet/account.ts), so no OAuth runs here.
import { chromium, test, expect, type BrowserContext, type Worker } from '@playwright/test';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import https from 'https';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../dist/chrome');
const listing = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../workflows/reddit/reddit-listing.json'), 'utf8'));
const CHECK_IN_ALARM = 'rzn-fleet-check-in';

const row = (id: string) => `
  <div class="thing link" data-fullname="t3_${id}" data-author="parent_${id}" data-subreddit="NewParents"
       data-permalink="/r/NewParents/comments/${id}/post_${id}/" data-timestamp="1764720000000"
       data-score="42" data-comments-count="7" data-domain="self.NewParents"
       data-url="/r/NewParents/comments/${id}/post_${id}/">
    <a class="title" href="/r/NewParents/comments/${id}/post_${id}/">Post ${id}</a>
  </div>`;
const LISTING_HTML = `<!doctype html><html><body><div id="siteTable">${row('aaa111')}${row('bbb222')}</div></body></html>`;

/** `manifest_content_hash`: sha256 of the JSON with object keys sorted. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, canonical((value as any)[k])]));
  }
  return value;
}
const LISTING_HASH = createHash('sha256').update(JSON.stringify(canonical(listing))).digest('hex');

type Post = { path: string; auth: string | undefined; body: any };

/** The fake fleet: hands out queued jobs on check-in and records every result. */
class FakeFleet {
  queue: any[] = [];
  polls: any[] = [];
  results: Post[] = [];
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://fleet');
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== 'Bearer fld_test') return reply(401, { error: { code: 'unauthorized', message: 'bad token' } });
      if (url.pathname === '/v1/fleet/poll') {
        const body = JSON.parse(raw);
        this.polls.push(body);
        const jobs = body.max_jobs > 0 ? this.queue.splice(0, 1) : [];
        return reply(200, { device_status: 'active', jobs, catalog_changed: body.catalog_hash !== 'cat1' });
      }
      if (url.pathname === '/v1/fleet/catalog') {
        return reply(200, { catalog_hash: 'cat1', workflows: [{ workflow_id: 'reddit/listing', content_hash: LISTING_HASH, status: 'active', system: 'reddit' }] });
      }
      if (url.pathname === `/v1/fleet/workflows/reddit%2Flisting/${LISTING_HASH}`) {
        return reply(200, { workflow_id: 'reddit/listing', content_hash: LISTING_HASH, manifest: listing });
      }
      const m = /^\/v1\/fleet\/jobs\/([^/]+)\/result$/.exec(url.pathname);
      if (m && req.method === 'POST') {
        this.results.push({ path: url.pathname, auth: req.headers.authorization, body: JSON.parse(raw) });
        return reply(200, { ok: true, job_status: 'stored' });
      }
      reply(404, { error: { code: 'not_found', message: url.pathname } });
    });
  });
  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as any).port}`;
  }
}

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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-fleet-job-'));
  fleet = new FakeFleet();
  serverUrl = await fleet.listen();
  const port = await startRedditFixture(userDataDir);
  context = await chromium.launchPersistentContext(userDataDir, {
    headless: process.env.RZN_PW_HEADFUL !== '1',
    // RZN_PW_EXECUTABLE: a local Chromium, where Playwright's own is not installed.
    ...(process.env.RZN_PW_EXECUTABLE ? { executablePath: process.env.RZN_PW_EXECUTABLE } : { channel: (process.env.RZN_PW_CHANNEL || (process.env.RZN_PW_HEADFUL === '1' ? undefined : 'chromium')) as any }),
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      `--host-resolver-rules=MAP old.reddit.com 127.0.0.1:${port}`,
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
  fleet?.server.close();
  fixture?.close();
});

test('A1: a queued reddit/listing job is claimed, run and its result posted, with no helper', async () => {
  fleet.queue.push({
    job_id: 'job_a1',
    workflow_id: 'reddit/listing',
    workflow_hash: `sha256:${LISTING_HASH}`,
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

test('A4: retries to reach a missing helper during a job never cancel it', async () => {
  fleet.results = [];
  // No helper in this profile: each retry opens a native port that fails at once.
  fleet.queue.push({
    job_id: 'job_a4',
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
async function postedFor(jobId: string, params: Record<string, unknown>): Promise<any> {
  fleet.results = [];
  fleet.queue.push({
    job_id: jobId, workflow_id: 'reddit/listing', workflow_hash: LISTING_HASH, params,
    lease_expires_at_ms: Date.now() + 10 * 60_000, execution_deadline_seconds: 120,
  });
  await expect.poll(async () => {
    await checkIn(worker);
    return fleet.results.some((r) => r.path.includes(`/${jobId}/`));
  }, { timeout: 60_000 }).toBe(true);
  return fleet.results.find((r) => r.path.includes(`/${jobId}/`))!.body;
}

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

test('A3: stopping the service worker mid-job posts an interrupted result on restart', async () => {
  fleet.results = [];
  fleet.queue.push({
    job_id: 'job_a3',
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
  await page.close();
});
