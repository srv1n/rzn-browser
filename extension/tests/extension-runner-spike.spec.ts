import { browserBundle } from './fixtures/browserBundle';
import { wakeBackground } from './fixtures/wake-background';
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
const extensionPath = browserBundle;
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
    // RZN_PW_EXECUTABLE: a local Chromium, where Playwright's own is not installed.
    ...(process.env.RZN_PW_EXECUTABLE ? { executablePath: process.env.RZN_PW_EXECUTABLE } : { channel: (process.env.RZN_PW_CHANNEL || (process.env.RZN_PW_HEADFUL === '1' ? undefined : 'chromium')) as any }),
    args,
  });
  worker = await wakeBackground(context);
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

// Exercise the real service worker, WASM and content-script probe against a
// deliberately inactive local fixture. The test-only transport changes the
// fixture between observations; no clock or readiness signal comes from it.
async function waitFixture(source: 'local' | 'fleet', scenario: string) {
  const readiness = {
    context_selector: '#results', context_attribute: 'data-query', context_value: 'new',
    result_selector: '.row', empty_selector: '.empty', blocked_selector: '.blocked',
    partial_selector: '.partial', loading_selector: '.loading',
  };
  const interval = scenario === 'cancel' ? 20_000 : 125;
  const options = {
    readiness,
    ...(['dwell', 'cancel'].includes(scenario) ? {
      dwell: { min_ms: interval, typical_ms: interval, max_ms: interval },
      observation_ms: 50, cooldown_ms: 75,
    } : {}),
  };
  const manifest = {
    ...ONE_STEP, id: 'demo/wait',
    result: { output_selector: {step_id: 'view'} },
    steps: [{ id: 'view', timeout_ms: scenario === 'stale' ? 450 : 2500,
      action: {kind: 'wait', options, side_effects: ['read_only']} }],
  };
  return worker.evaluate(async ({ manifest, source, scenario }) => {
    const [active] = await chrome.tabs.query({active: true, currentWindow: true});
    const tab = await chrome.tabs.create({active: false, url: 'https://old.reddit.com/fixture-timing'});
    const tabId = tab.id!;
    const target = {tabId};
    try {
      for (let n = 0; n < 100 && (await chrome.tabs.get(tabId)).status !== 'complete'; n++) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const observations: string[] = [];
      let cancelled = false;
      let lostFocus = false;
      const step = async (method: string, params: any) => {
        if (method === 'browser.session_open') return {session_id: 'fixture'};
        if (method === 'browser.session_close') return {ok: true};
        if (method !== 'browser.execute_step' || params.step.type !== 'probe_readiness') {
          throw new Error('unexpected non-probe operation');
        }
        if ((await chrome.tabs.get(tabId)).active) lostFocus = true;
        await chrome.scripting.executeScript({
          target, args: [scenario, observations.length],
          func: (scenario: string, n: number) => {
            // No spinner. Unrelated mutations must not turn old rows into fresh ones.
            if (!n) {
              const stale = ['stale', 'late', 'empty'].includes(scenario);
              document.body.innerHTML = '<aside></aside><main id="results" data-query="' +
                (stale ? 'old' : 'new') + '"><p class="row">item</p></main>';
              if (['partial', 'blocked'].includes(scenario)) {
                document.querySelector('main')!.innerHTML += '<div class="' + scenario + '">stop</div>';
              }
            }
            if (n === 2 && ['late', 'empty'].includes(scenario)) {
              document.querySelector('main')!.outerHTML = '<main id="results" data-query="new">' +
                (scenario === 'empty' ? '<p class="empty">none</p>' : '<p class="row">fresh</p>') + '</main>';
            }
            document.querySelector('aside')!.textContent = String(n);
          },
        });
        const reply = await chrome.tabs.sendMessage(tabId,
          {cmd: 'rzn_execute_step', req_id: crypto.randomUUID(), payload: params}, {frameId: 0});
        observations.push(reply.result?.state);
        if (scenario === 'cancel') setTimeout(() => { cancelled = true; }, 100);
        return reply;
      };
      const result = await (globalThis as any).__rznRunner.runWithStep(
        manifest, {}, {source, deadlineMs: 5000, isCancelled: () => cancelled}, step,
      );
      return {result, observations, inactive: !lostFocus && !(await chrome.tabs.get(tabId)).active &&
        (await chrome.tabs.get(active.id!)).active};
    } finally {
      await chrome.tabs.remove(tabId);
    }
  }, {manifest, source, scenario});
}

test('stale_to_fresh_or_empty: result identity is required even with no spinner', async () => {
  test.skip(live, 'fixture only');
  for (const scenario of ['late', 'empty', 'stale', 'blocked', 'partial']) {
    const {result, observations, inactive} = await waitFixture('local', scenario);
    expect(inactive).toBe(true);
    if (scenario === 'late' || scenario === 'empty') {
      const state = scenario === 'late' ? 'ready' : 'empty';
      expect(observations).toEqual(['pending', 'pending', state]);
      expect(result.output).toMatchObject({readiness: state, dwell_ms: 0});
    } else if (scenario === 'stale') {
      expect(observations.length).toBeGreaterThan(1);
      expect(new Set(observations)).toEqual(new Set(['pending']));
      expect(result.error.code).toBe('readiness_timeout');
    } else {
      expect(result.error.code).toBe('readiness_' + scenario);
    }
  }
});

test('worker_dwell_inactive_tab: local and fleet include each declared interval', async () => {
  test.skip(live, 'fixture only');
  for (const source of ['local', 'fleet'] as const) {
    const {result, observations, inactive} = await waitFixture(source, 'dwell');
    expect(inactive).toBe(true);
    expect(observations).toEqual(['ready', 'ready', 'ready', 'ready']);
    expect(result.output).toMatchObject({readiness: 'ready', selected_dwell_ms: 125});
    expect(result.output.dwell_ms).toBeGreaterThanOrEqual(125);
    expect(result.output.observation_ms).toBeGreaterThanOrEqual(50);
    expect(result.output.cooldown_ms).toBeGreaterThanOrEqual(75);
  }
  const cancelled = await waitFixture('fleet', 'cancel');
  expect(cancelled.result.status).toBe('cancelled');
  expect(cancelled.observations).toEqual(['ready']);
});
