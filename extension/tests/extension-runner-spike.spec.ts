// BFL-T-0033: the shared Rust runner, built as WebAssembly, runs a workflow inside the
// extension with no helper process. Needs a dev build with the runner module:
//   src/runner/build-wasm.sh && bun run build:dev
//
// reddit/listing runs unchanged (byte-for-byte the catalog manifest). Live old.reddit.com sends
// a logged-out headless browser to /login (checked 3 Dec), so by default the browser resolves
// old.reddit.com to a local HTTPS server that serves the listing fixture below; Playwright's
// own routing does not see the tab the extension opens. RZN_SPIKE_LIVE_REDDIT=1 runs it against
// the live site instead.
import { chromium, test, expect, type BrowserContext, type Worker } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import https from 'https';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../dist/chrome');
const manifestPath = path.resolve(__dirname, '../../workflows/reddit/reddit-listing.json');
const live = process.env.RZN_SPIKE_LIVE_REDDIT === '1';

const row = (id: string, extra = '') => `
  <div class="thing link" data-fullname="t3_${id}" data-author="parent_${id}" data-subreddit="NewParents"
       data-permalink="/r/NewParents/comments/${id}/post_${id}/" data-timestamp="1764720000000"
       data-score="42" data-comments-count="7" data-domain="self.NewParents"
       data-url="/r/NewParents/comments/${id}/post_${id}/" ${extra}>
    <a class="title" href="/r/NewParents/comments/${id}/post_${id}/">Post ${id}</a>
  </div>`;

const LISTING_HTML = `<!doctype html><html><head><title>NewParents</title></head><body>
  <div id="siteTable">
    ${row('aaa111')}
    ${row('ad0000', 'data-promoted="true"')}
    ${row('bbb222')}
    ${row('ccc333')}
  </div>
  <div class="nav-buttons"><span class="next-button"><a href="https://old.reddit.com/r/NewParents/top/?count=25&after=t3_ccc333">next</a></span></div>
</body></html>`;

test.describe.configure({ mode: 'serial' });

let userDataDir: string;
let context: BrowserContext;
let worker: Worker;
let extensionId: string;
let fixtureServer: https.Server | undefined;

/** An HTTPS server for old.reddit.com with a throwaway self-signed certificate. */
async function startListingServer(dir: string): Promise<number> {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=old.reddit.com'], { stdio: 'ignore' });
  fixtureServer = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(LISTING_HTML);
  });
  await new Promise<void>((resolve) => fixtureServer!.listen(0, '127.0.0.1', resolve));
  return (fixtureServer.address() as any).port;
}

test.beforeAll(async () => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-runner-spike-'));
  const args = [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`];
  if (!live) {
    const port = await startListingServer(userDataDir);
    args.push(`--host-resolver-rules=MAP old.reddit.com 127.0.0.1:${port}, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND`, '--no-proxy-server', '--disable-background-networking', '--disable-component-update', '--ignore-certificate-errors');
  }
  context = await chromium.launchPersistentContext(userDataDir, {
    env: { HOME: userDataDir, CFFIXED_USER_HOME: userDataDir, USERPROFILE: userDataDir,
      XDG_CONFIG_HOME: path.join(userDataDir, '.config'), PATH: process.env.PATH || '' },
    headless: process.env.RZN_PW_HEADFUL !== '1',
    channel: (process.env.RZN_PW_CHANNEL || (process.env.RZN_PW_HEADFUL === '1' ? undefined : 'chromium')) as any,
    args,
  });
  worker = context.serviceWorkers().find((w) => w.url().includes('background')) || (await context.waitForEvent('serviceworker'));
  extensionId = new URL(worker.url()).host;
  await expect
    .poll(() => worker.evaluate(() => typeof (globalThis as any).__rznRunner?.run === 'function'), { timeout: 10_000 })
    .toBeTruthy();
});

test.afterAll(async () => {
  await context?.close();
  if (userDataDir) fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3});
  fixtureServer?.close();
});

/** Sends the dev message from an extension page, as a person's dev tools would. */
async function sendSpikeMessage(message: Record<string, unknown>): Promise<any> {
  const page = await context.newPage();
  try {
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    return await page.evaluate((msg) => chrome.runtime.sendMessage(msg), { cmd: 'rzn_runner_spike_run', ...message });
  } finally {
    await page.close();
  }
}

test('a missing module answers with a named error and broker runs keep working', async () => {
  const reply = await sendSpikeMessage({ manifest: {}, params: {}, wasm_path: 'runner/missing.wasm' });
  expect(reply.ok).toBe(false);
  expect(reply.error_code).toBe('RUNNER_WASM_LOAD_FAILED');

  const pong = await worker.evaluate(() => (globalThis as any).__rznTestHandleBrokerMessage({ cmd: 'ping', req_id: 'spike-ping' }));
  expect(pong.success).toBe(true);
});

test('reddit/listing runs from a hand-fed manifest and returns rzn.items/v2', async () => {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const reply = await sendSpikeMessage({ manifest, params: { subreddit: 'NewParents', limit: 25 } });

  expect(reply.ok, JSON.stringify(reply).slice(0, 2000)).toBe(true);
  const result = reply.result;
  expect(result.status, JSON.stringify(result.error)).toBe('succeeded');
  expect(result.workflow_id).toBe('reddit/listing');
  expect(result.output.type).toBe('rzn.items/v2');
  expect(result.output.listing).toBe('feed');
  if (!live) {
    expect(result.output.items.map((item: any) => item.key)).toEqual([
      'reddit:thread:aaa111',
      'reddit:thread:bbb222',
      'reddit:thread:ccc333',
    ]);
    expect(result.output.next_cursor).toBe('t3_ccc333');
  } else {
    expect(result.output.items.length).toBeGreaterThan(0);
  }
  expect(reply.events).toEqual([
    'session_open',
    'step_start', 'step_response',
    'step_start', 'step_response',
    'step_start', 'step_response',
    'result',
    'session_close',
  ]);
  console.log(`[spike] module load ${reply.load_ms.toFixed(1)} ms (cached=${reply.load_cached}), run ${reply.run_ms.toFixed(0)} ms`);
});

const ONE_STEP = {
  schema_version: 'rzn.workflow_manifest',
  id: 'demo/hang',
  name: 'Hang',
  version: '1.0.0',
  system: 'demo',
  capability: 'demo.read',
  side_effects: [{ class: 'read_only' }],
  runtime: { actor: 'supervisor' },
  steps: [{ id: 'hang', timeout_ms: 100, action: { kind: 'execute_javascript', inputs: { script: 'return 1;' }, side_effects: ['read_only'] } }],
};

test('a step that outlives its watchdog fails the run as the native runner does', async () => {
  const result = await worker.evaluate(async (manifest) => {
    const methods: string[] = [];
    const step = async (method: string) => {
      methods.push(method);
      if (method === 'browser.session_open') return { session_id: 'hang-session' };
      if (method === 'browser.execute_step') return new Promise(() => {});
      return { ok: true };
    };
    const result = await (globalThis as any).__rznRunner.runWithStep(manifest, {}, { stepRpcGraceMs: 50 }, step);
    return { result, methods };
  }, ONE_STEP);

  // Watchdog = step timeout + grace + grace = 100 + 50 + 50 ms.
  expect(result.result.status).toBe('failed');
  expect(result.result.error.message).toContain('timed out after 200ms');
  expect(result.result.failure_summary.error_class).toBe('timeout');
  expect(result.methods).toEqual(['browser.session_open', 'browser.execute_step', 'browser.session_close']);
});

test('cancellation mid-step ends the run as cancelled and closes the session', async () => {
  const result = await worker.evaluate(async (manifest) => {
    const methods: string[] = [];
    let cancelled = false;
    setTimeout(() => { cancelled = true; }, 100);
    const step = async (method: string) => {
      methods.push(method);
      if (method === 'browser.session_open') return { session_id: 'cancel-session' };
      if (method === 'browser.execute_step') return new Promise(() => {});
      return { ok: true };
    };
    const options = { isCancelled: () => cancelled, stepRpcGraceMs: 60_000 };
    const result = await (globalThis as any).__rznRunner.runWithStep(manifest, {}, options, step);
    return { result, methods };
  }, ONE_STEP);

  expect(result.result.status).toBe('cancelled');
  expect(result.result.error.code).toBe('run_cancelled');
  expect(result.methods).toEqual(['browser.session_open', 'browser.execute_step', 'browser.session_close']);
});
