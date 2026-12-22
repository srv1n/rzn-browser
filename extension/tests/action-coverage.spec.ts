import { expect, test, type Worker } from '@playwright/test';
import fs from 'node:fs/promises';
import http, { type RequestListener } from 'node:http';
import path from 'node:path';
import { startNativeJobs, type CliOutcome } from './fixtures/nativeJobs';

type Native = Awaited<ReturnType<typeof startNativeJobs>>;
type Effect = 'read_only' | 'browser_state' | 'network_access' | 'external_read' | 'file_write';
type DebuggerEvent = { operation: 'attach' | 'detach' | 'command'; tabId?: number; method?: string };

const step = (id: string, kind: string, inputs: Record<string, unknown>, effects: Effect[] = ['read_only'], timeout_ms = 20_000) => ({
  id, timeout_ms, action: {kind, inputs, side_effects: effects},
});
type Step = ReturnType<typeof step>;

const navigate = (url: string) => step('navigate', 'navigate_to_url', {url}, ['browser_state']);
const html = (res: http.ServerResponse, text: string, headers: http.OutgoingHttpHeaders = {}) =>
  res.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers}).end(text);
const json = (res: http.ServerResponse, value: unknown) =>
  res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'}).end(JSON.stringify(value));

async function fixture(handler: RequestListener, body: (native: Native, origin: string) => Promise<void>) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  let native: Native | undefined;
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Fixture needs a loopback port');
    native = await startNativeJobs();
    await body(native, `http://127.0.0.1:${address.port}`);
  } finally {
    try { await native?.close(); }
    finally { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); }
  }
}

function gate() {
  let release!: () => void;
  const response = new Promise<void>(resolve => { release = resolve; });
  return {response, release};
}

// An ordinary job closes its work tab when it finishes. Tests that inspect the
// tab afterwards pass keepTabOpen, which hands the tab back to the user.
async function start(native: Native, name: string, steps: Step[], outputId: string, outputPath: string, requiresCdp = false,
  keepTabOpen = false) {
  const workflow = await native.writeManifest(name, {
    schema_version: 'rzn.workflow_manifest', id: `loopback/${name}`, name, version: '1.0.0',
    system: 'loopback', capability: `loopback.${name}`,
    runtime: {actor: 'supervisor', requires_cdp: requiresCdp},
    params: {properties: {}, additional_params: false},
    side_effects: [...new Set(steps.flatMap(s => s.action.side_effects))].map(cls => ({class: cls})),
    steps, result: {contract: 'none', include_debug: false, output_selector: {step_id: outputId, path: outputPath}},
  });
  return native.startCli(['run', workflow, '--app-base', native.appBase,
    '--browser-instance', native.target.browser_instance_id, '--snapshot', 'none', '--timeout', '60',
    ...(keepTabOpen ? ['--keep-tab-open'] : [])]);
}

function succeeded(outcome: CliOutcome, steps: Step[]) {
  expect(outcome.signal).toBeNull();
  expect(outcome.code, outcome.stderr + '\n' + outcome.stdout).toBe(0);
  const completedSteps = outcome.stdout.split('\n').filter(line => /^\[OK\] [^ ]+ \([a-z_]+\)$/.test(line));
  expect(completedSteps).toEqual(steps.map(({id, action}) => `[OK] ${id} (${action.kind})`));
  const start = outcome.stdout.lastIndexOf('\n{\n');
  const end = outcome.stdout.indexOf('\n}', start);
  expect(start, 'CLI must emit a RunResult after the step stream').toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const result = JSON.parse(outcome.stdout.slice(start + 1, end + 2));
  expect(result).toMatchObject({version: 'rzn.run_result', status: 'succeeded'});
  return result;
}

async function watchDebugger(worker: Worker) {
  // Observe the actual Chrome calls. Keep promise and callback behavior intact;
  // no protocol replies or job outcomes are supplied by the test.
  await worker.evaluate(() => {
    const events: DebuggerEvent[] = [];
    (globalThis as any).__actionCoverageDebugger = events;
    const debuggerApi = chrome.debugger as any;
    for (const [name, operation] of [
      ['attach', 'attach'], ['detach', 'detach'], ['sendCommand', 'command'],
    ] as const) {
      const original = debuggerApi[name].bind(debuggerApi);
      debuggerApi[name] = (target: chrome.debugger.Debuggee, ...args: unknown[]) => {
        events.push({operation, tabId: target.tabId, ...(operation === 'command' && {method: args[0] as string})});
        return original(target, ...args);
      };
    }
  });
  return () => worker.evaluate(() => (globalThis as any).__actionCoverageDebugger as DebuggerEvent[]);
}

async function tabAt(worker: Worker, url: string) {
  const ids = await worker.evaluate(async url => (await chrome.tabs.query({}))
    .filter(tab => tab.url === url).map(tab => tab.id), url);
  expect(ids).toHaveLength(1);
  expect(ids[0]).toEqual(expect.any(Number));
  return ids[0]!;
}

function expectScope(events: DebuggerEvent[], tabId: number, commands: string[]) {
  expect(events.length).toBeGreaterThan(0);
  expect([...new Set(events.map(event => event.tabId))]).toEqual([tabId]);
  for (const method of commands) expect(events).toContainEqual({operation: 'command', tabId, method});
  expect(events).toContainEqual({operation: 'attach', tabId});
}

async function expectDetached(worker: Worker, events: DebuggerEvent[], tabId: number) {
  expect(events).toContainEqual({operation: 'detach', tabId});
  // The handed-off tab is still open. A fresh extension command must be rejected by Chrome,
  // so mere observation of an attempted detach is not enough to pass.
  const result = await worker.evaluate(async tabId => {
    const tab = await chrome.tabs.get(tabId);
    try {
      await chrome.debugger.sendCommand({tabId}, 'Runtime.evaluate', {expression: '1'});
      return {url: tab.url, error: null};
    } catch (error) {
      return {url: tab.url, error: error instanceof Error ? error.message : String(error)};
    }
  }, tabId);
  expect(result.url).toContain('http://127.0.0.1:');
  expect(result.error).toMatch(/not attached/i);
}

test('cdp_scoped_to_job_tab: strict CSP eval uses and releases only its work tab', async () => {
  test.setTimeout(105_000);
  const held = gate();
  let heldRequests = 0;
  await fixture((req, res) => {
    if (req.url === '/work' || req.url === '/decoy') {
      return html(res, '<!doctype html><main>' + (req.url === '/work' ? 'owned' : 'unrelated') + '</main>',
        {'content-security-policy': "default-src 'none'; connect-src 'self'"});
    }
    if (req.url === '/hold-eval') {
      heldRequests++;
      void held.response.then(() => { if (!res.destroyed) json(res, {kind: 'gate'}); });
      return;
    }
    res.writeHead(404).end();
  }, async (native, origin) => {
    const decoy = await native.context.newPage();
    await decoy.goto(origin + '/decoy');
    await decoy.bringToFront();
    const trace = await watchDebugger(native.worker);
    const steps = [
      navigate(origin + '/work'),
      step('cdp-read', 'execute_javascript', {
        world: 'main', use_cdp_eval: true, return_value: true,
        script: `const gate = await (await fetch('/hold-eval')).json();
          return {marker: document.querySelector('main').textContent, gate: gate.kind};`,
      }, ['read_only', 'network_access']),
    ];
    const job = await start(native, 'scoped-cdp-eval', steps, 'cdp-read', '$.result', true, true);
    try {
      await expect.poll(() => heldRequests, {timeout: 15_000}).toBe(1);
      expect(job.child.exitCode).toBeNull();
      const owned = await tabAt(native.worker, origin + '/work');
      expect(owned).not.toBe(await tabAt(native.worker, origin + '/decoy'));
      const active = await trace();
      expectScope(active, owned, ['Runtime.evaluate']);
      expect(active).not.toContainEqual({operation: 'detach', tabId: owned});
      held.release();
      expect(succeeded(await job.done, steps).output).toEqual({marker: 'owned', gate: 'gate'});
      const terminal = await trace();
      expectScope(terminal, owned, ['Runtime.evaluate']);
      await expectDetached(native.worker, terminal, owned);
      await expect(decoy.locator('main')).toHaveText('unrelated');
      expect(heldRequests).toBe(1);
    } finally { held.release(); }
  });
});

test('capture_responses and same_origin_request keep only the work tab response', async () => {
  test.setTimeout(105_000);
  const held = gate();
  const requests: string[] = [];
  await fixture((req, res) => {
    if (req.url === '/work' || req.url === '/decoy') return html(res, '<!doctype html><main>Capture fixture</main>');
    if (req.url === '/api/unrelated') {
      requests.push(req.method + ' ' + req.url);
      return json(res, {marker: 'unrelated'});
    }
    if (req.url === '/api/owned?page=2') {
      requests.push(req.method + ' ' + req.url);
      void held.response.then(() => { if (!res.destroyed) json(res, {marker: 'owned'}); });
      return;
    }
    res.writeHead(404).end();
  }, async (native, origin) => {
    const decoy = await native.context.newPage();
    await decoy.goto(origin + '/decoy');
    const trace = await watchDebugger(native.worker);
    const steps = [
      navigate(origin + '/work'),
      step('observe', 'capture_responses', {backend: 'cdp', url_pattern: '/api/', methods: ['GET'], resource_types: ['Fetch', 'XHR']}, ['browser_state']),
      step('read-api', 'same_origin_request', {path: '/api/owned', query: {page: 2}, method: 'GET', response_format: 'json'},
        ['read_only', 'network_access', 'external_read']),
      // Keep the run alive until Chrome actually requests the captured body.
      step('ready', 'wait_for_element', {selector: '#body-captured'}),
      step('output', 'execute_javascript', {
        world: 'isolated', captured_responses: true, return_value: true,
        script: `return params.captured_responses.responses.map(({url, method, status, json}) =>
          ({path: new URL(url).pathname + new URL(url).search, method, status, json}));`,
      }),
    ];
    const job = await start(native, 'scoped-cdp-capture', steps, 'output', '$.result', true, true);
    try {
      await expect.poll(() => requests, {timeout: 15_000}).toEqual(['GET /api/owned?page=2']);
      const owned = await tabAt(native.worker, origin + '/work');
      expect(owned).not.toBe(await tabAt(native.worker, origin + '/decoy'));
      const active = await trace();
      expectScope(active, owned, ['Network.enable']);
      expect(active).not.toContainEqual({operation: 'detach', tabId: owned});
      expect(await decoy.evaluate(async () => (await fetch('/api/unrelated')).json())).toEqual({marker: 'unrelated'});
      held.release();
      await expect.poll(trace, {timeout: 12_000}).toContainEqual({operation: 'command', tabId: owned, method: 'Network.getResponseBody'});
      const page = native.context.pages().find(page => page.url() === origin + '/work');
      expect(page).toBeDefined();
      await page!.evaluate(() => { document.body.appendChild(document.createElement('div')).id = 'body-captured'; });
      expect(succeeded(await job.done, steps).output).toEqual([
        {path: '/api/owned?page=2', method: 'GET', status: 200, json: {marker: 'owned'}},
      ]);
      const terminal = await trace();
      expectScope(terminal, owned, ['Network.enable', 'Network.getResponseBody', 'Network.disable']);
      await expectDetached(native.worker, terminal, owned);
      expect(requests).toEqual(['GET /api/owned?page=2', 'GET /api/unrelated']);
    } finally { held.release(); }
  });
});

const actionPage = `<!doctype html><meta charset="utf-8"><title>Step fixture</title>
<button class="dismiss" onclick="this.remove()">Dismiss</button>
<input id="fill"><input id="type"><input id="upload" type="file">
<button id="click">Click</button><strong id="receipt"></strong>
<form><input id="enter"><button>Submit</button></form>
<div style="height: 3400px"></div><div id="bottom"></div>
<script>
  document.querySelector('#click').addEventListener('click', e => document.body.dataset.trusted = String(e.isTrusted));
  document.querySelector('form').addEventListener('submit', e => {
    e.preventDefault();
    const receipt = document.querySelector('#receipt');
    receipt.textContent += [document.querySelector('#fill').value, document.querySelector('#type').value,
      document.querySelector('#enter').value].join(':');
  });
  window.addEventListener('scroll', () => {
    if (window.scrollY < 1000 || document.querySelector('.loaded-row')) return;
    document.querySelector('#bottom').appendChild(document.createElement('span')).className = 'loaded-row';
  });
</script>`;

test('step_kind_coverage: scoped tabs, forms, CDP input, scrolling, and policy continuation', async () => {
  test.setTimeout(120_000);
  const visits: string[] = [];
  await fixture((req, res) => {
    if (req.url === '/actions' || req.url === '/sibling' || req.url === '/decoy' || req.url === '/approval') {
      visits.push(req.url);
      return html(res, req.url === '/actions' ? actionPage : '<!doctype html><main>' + req.url + '</main>');
    }
    res.writeHead(404).end();
  }, async (native, origin) => {
    const decoy = await native.context.newPage();
    await decoy.goto(origin + '/decoy');
    await decoy.bringToFront();
    const trace = await watchDebugger(native.worker);
    const file = path.join(native.dir, 'fixture-upload.txt');
    const bytes = 'local attachment for browser fixture\n';
    await fs.writeFile(file, bytes);
    const steps = [
      navigate(origin + '/actions'),
      step('wait-url', 'wait_for_navigation', {url_pattern: '*/actions'}),
      step('open-sibling', 'open_new_tab', {url: origin + '/sibling'}, ['browser_state']),
      step('sibling-ready', 'wait_for_element', {selector: 'main'}),
      step('close-sibling', 'close_current_tab', {}, ['browser_state']),
      step('dismiss', 'dismiss_popups', {max_dismissals: 1, timeout_ms: 1800}, ['browser_state']),
      step('popup-gone', 'assert_selector_state', {selector: 'button.dismiss', condition: 'not_exists'}),
      step('fill', 'fill_input_field', {selector: '#fill', value: 'filled'}, ['browser_state']),
      step('type', 'type_text', {selector: '#type', text: 'typed', use_cdp: true}, ['browser_state']),
      step('click', 'click_element', {selector: '#click', use_cdp: true}, ['browser_state']),
      step('screenshot', 'take_screenshot', {selector: '#click', format: 'png'}, ['read_only', 'file_write']),
      step('attach-file', 'upload_file', {selector: '#upload', file_path: file}, ['browser_state']),
      step('submit', 'submit_input', {selector: '#enter', text: 'submitted'}, ['browser_state']),
      step('scroll', 'scroll_window_to', {y: 150, wait_after_ms: 800}, ['browser_state']),
      step('record-scroll', 'execute_javascript', {world: 'isolated', return_value: true,
        script: 'document.body.dataset.firstScroll = String(window.scrollY); return true;'}),
      step('more', 'infinite_scroll', {max_scrolls: 2, scroll_delay: 200, target_selector: '.loaded-row', target_count: 1}, ['browser_state']),
      step('settle', 'wait_for_timeout', {timeout_ms: 50}, ['read_only'], 50),
      step('receipt', 'get_element_text', {selector: '#receipt'}),
    ];
    const job = await start(native, 'covered-actions', steps, 'receipt', '$', true, true);
    const result = succeeded(await job.done, steps);
    expect(result.output).toMatchObject({text: 'filled:typed:submitted'});
    expect(result.artifacts).toEqual([expect.objectContaining({id: 'screenshot', kind: 'screenshot', media_type: 'image/png'})]);
    const screenshot = await fs.readFile(result.artifacts[0].uri);
    expect(screenshot.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    const owned = await tabAt(native.worker, origin + '/actions');
    const events = await trace();
    expectScope(events, owned, ['Input.dispatchMouseEvent', 'Input.insertText', 'Page.captureScreenshot', 'DOM.setFileInputFiles']);
    await expectDetached(native.worker, events, owned);
    expect(await native.worker.evaluate(url => chrome.tabs.query({url}), origin + '/sibling')).toEqual([]);
    const page = native.context.pages().find(page => page.url() === origin + '/actions');
    expect(page).toBeDefined();
    await expect(page!.locator('button.dismiss')).toHaveCount(0);
    await expect(page!.locator('body')).toHaveAttribute('data-trusted', 'true');
    await expect(page!.locator('.loaded-row')).toHaveCount(1);
    const firstScroll = Number(await page!.locator('body').getAttribute('data-first-scroll'));
    expect(firstScroll).toBeGreaterThan(0);
    expect(firstScroll).toBeLessThan(1000);
    expect(await page!.locator('#upload').evaluate(async input => {
      const file = (input as HTMLInputElement).files?.item(0);
      return file ? {name: file.name, body: await file.text()} : null;
    })).toEqual({name: 'fixture-upload.txt', body: bytes});
    await expect(decoy.locator('main')).toHaveText('/decoy');

    const approval = [
      navigate(origin + '/approval'),
      step('continue', 'request_user_intervention', {approval_mode: 'auto_continue', message: 'Loopback approval policy'}, ['browser_state']),
    ];
    const followup = await start(native, 'continue-by-policy', approval, 'continue', '$');
    expect(succeeded(await followup.done, approval).output).toMatchObject({
      intervention_completed: true, continued_by: 'policy', approval_mode: 'auto_continue',
    });
    expect(visits).toEqual(['/decoy', '/actions', '/sibling', '/approval']);
  });
});

// These two supported actions supplement the observed inventory; they are not inventory entries.
test('step_kind_coverage: supplemental switch_to_tab and press_special_key', async () => {
  test.setTimeout(105_000);
  const visits: string[] = [];
  await fixture((req, res) => {
    const name = req.url === '/first' ? 'first' : req.url === '/sibling' ? 'sibling' : null;
    if (!name) { res.writeHead(404).end(); return; }
    visits.push(name);
    html(res, `<!doctype html><input id="key"><output id="log">${name}</output>
      <script>
        for (const type of ['keydown', 'keyup']) {
          document.querySelector('#key').addEventListener(type, event => {
            document.querySelector('#log').textContent += ':' + event.type + ':' + event.key;
          });
        }
      </script>`);
  }, async (native, origin) => {
    const name = 'supplemental-tab-keys';
    const first = origin + '/first';
    const receipt = step('read-keys', 'get_element_text', {selector: '#log'});
    // Seed a clean parked tab so its real browser ID is available to the next
    // job. That job adopts it before opening a sibling and switching back.
    // Only a job with an intervention step parks its tab (in a dedicated
    // window); an ordinary job closes its tab when it finishes.
    const approve = step('approve', 'request_user_intervention', {approval_mode: 'auto_continue', message: 'Loopback approval policy'}, ['browser_state']);
    const seed = [navigate(first), receipt, approve];
    const opened = await start(native, name, seed, 'read-keys', '$');
    expect(succeeded(await opened.done, seed).output).toMatchObject({text: 'first'});
    const original = await tabAt(native.worker, first);

    const steps = [
      navigate(first),
      step('open-sibling', 'open_new_tab', {url: origin + '/sibling'}, ['browser_state']),
      step('switch-back', 'switch_to_tab', {tab_identifier: original}, ['browser_state']),
      step('escape', 'press_special_key', {key: 'Escape', selector: '#key'}, ['browser_state']),
      receipt,
      approve,
    ];
    const job = await start(native, name, steps, 'read-keys', '$');
    expect(succeeded(await job.done, steps).output).toMatchObject({text: 'first:keydown:Escape:keyup:Escape'});
    expect(await tabAt(native.worker, first)).toBe(original);
    expect(visits).toEqual(['first', 'sibling']);
  });
});
