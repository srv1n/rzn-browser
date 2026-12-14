import { expect, test, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { startNativeJobs, type CliOutcome } from './fixtures/nativeJobs';

test.skip(process.env.RZN_E2E_NATIVE_JOBS !== '1', 'set RZN_E2E_NATIVE_JOBS=1 after building the CLI and native host');
test.skip(process.env.RZN_WHOLE_JOB_DEMO === '1' || process.env.RZN_OFFLINE_FIXTURE === '1', 'requires the ordinary Chromium extension bundle with only the test bridge enabled');

type NativeJobs = Awaited<ReturnType<typeof startNativeJobs>>;
type Command = (args: string[]) => Promise<CliOutcome>;
const responseDelay = 150_000;
const littleAsset = Buffer.from('loopback download contents\n');
const bigAsset = Buffer.alloc(1024 * 1024 + 32, 0x72);

async function serve(handler: RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

function html(response: http.ServerResponse, body: string) {
  response.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'}).end(body);
}

async function withFixture(body: (fixture: NativeJobs) => Promise<void>) {
  const fixture = await startNativeJobs();
  try { await body(fixture); } finally { await fixture.close(); }
}

function assertExit(outcome: CliOutcome, code = 0) {
  expect(outcome.signal, outcome.stderr).toBeNull();
  expect(outcome.code, `${outcome.stdout}\n${outcome.stderr}`).toBe(code);
}

function runResult(outcome: CliOutcome) {
  assertExit(outcome);
  const start = outcome.stdout.lastIndexOf('\n{\n');
  const end = outcome.stdout.indexOf('\n}', start);
  expect(start, 'CLI prints the final RunResult after progress').toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return JSON.parse(outcome.stdout.slice(start + 1, end + 2));
}

function localArgs(fixture: NativeJobs, workflow: string) {
  return ['run', workflow, '--app-base', fixture.appBase];
}

async function call(fixture: NativeJobs, method: string, params: object = {}) {
  const result = await fixture.command(['supervisor', 'call', method, '--app-base', fixture.appBase,
    '--json', '--params', JSON.stringify(params)], {timeoutMs: 8000});
  assertExit(result);
  return JSON.parse(result.stdout);
}

async function tabsAt(fixture: NativeJobs, url: string) {
  return fixture.worker.evaluate(async href => (await chrome.tabs.query({})).filter(
    tab => tab.url === href || tab.pendingUrl === href,
  ).map(tab => tab.id!), url);
}

const step = (id: string, kind: string, inputs: Record<string, unknown>, side_effects: string[], timeout_ms = 20_000) => ({
  id, timeout_ms, action: {kind, inputs, side_effects},
});

function waitForAnswer(timeout_ms: number) {
  return {id: 'wait-answer', timeout_ms, action: {kind: 'wait', side_effects: ['read_only'], options: {
    readiness: {result_selector: '#answer', context_selector: 'body', context_attribute: 'data-fixture', context_value: 'whole-job'},
  }}};
}

function readMarker() {
  return step('read', 'execute_javascript', {world: 'isolated', return_value: true,
    script: `const marker = document.querySelector('#answer').textContent;
      return {marker, markdown: '# ' + marker + '\\n', external_links: [...document.querySelectorAll('a[data-asset]')].map(a => a.href)};`,
  }, ['read_only']);
}

function loopbackManifest(name: string, {wait = false, borrowed = false} = {}) {
  return {
    schema_version: 'rzn.workflow_manifest', id: `loopback/${name}`, name, version: '1.0.0',
    system: 'loopback', capability: `loopback.${name}`,
    runtime: {actor: 'supervisor', requires_existing_session: borrowed},
    params: {properties: borrowed ? {} : {url: {kind: 'string', required: true}}, additional_params: false},
    side_effects: ['browser_state', 'read_only', 'download', 'external_read', 'network_access', 'file_write'].map(cls => ({class: cls})),
    steps: [...(borrowed ? [] : [step('open', 'navigate_to_url', {url: '{url}'}, ['browser_state'])]),
      ...(wait ? [waitForAnswer(80_000)] : []), readMarker()],
    result: {contract: 'none', output_selector: {step_id: 'read', path: '$.result'}},
  };
}

// The loopback page replaces the service's UI. The send workflow keeps the
// catalog identity, 120s runtime, parameters, and write declaration; a longer
// fixture readiness step isolates the whole-run deadline from website timing.
async function loopbackChatgptSend() {
  const file = new URL('../../workflows/chatgpt/chatgpt_send.json', import.meta.url);
  const original = JSON.parse(await fs.readFile(file, 'utf8'));
  expect(original.id).toBe('chatgpt/send');
  expect(original.runtime.timeout_ms).toBe(120_000);
  return {...original, steps: [
    step('open', 'navigate_to_url', {url: '{entry_url}'}, ['browser_state']),
    {id: 'fill', timeout_ms: 20_000, action: {kind: 'fill_input_field', target: {selector: '#prompt'},
      inputs: {value: '{message_text}', clear_first: true}, side_effects: ['browser_state']}},
    {id: 'send', timeout_ms: 20_000, action: {kind: 'click_element', target: {selector: '#send'},
      side_effects: ['external_write']}},
    waitForAnswer(190_000),
    readMarker(),
  ], result: {...original.result, output_selector: {step_id: 'read', path: '$.result'}}};
}

test('long_run_not_cut_at_runtime_timeout: loopback chatgpt/send receives an answer after 150 seconds', async () => {
  test.setTimeout(250_000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let posted = '';
  let requestedAt = 0;
  let sentAt = 0;
  let answerSent!: () => void;
  const answer = new Promise<void>(resolve => { answerSent = resolve; });
  const server = await serve((request, response) => {
    if (request.url === '/compose' && request.method === 'GET') {
      return html(response, `<!doctype html><body data-fixture="whole-job"><input id="prompt"><button id="send">Send</button>
        <script>document.querySelector('#send').addEventListener('click', async () => {
          const prompt = document.querySelector('#prompt');
          const value = prompt.value; prompt.value = '';
          const result = await fetch('/answer', {method: 'POST', body: value});
          const node = document.createElement('p'); node.id = 'answer'; node.textContent = await result.text();
          document.body.append(node);
        }, {once: true});</script></body>`);
    }
    if (request.url !== '/answer' || request.method !== 'POST') { response.writeHead(404).end(); return; }
    if (requestedAt !== 0) { response.writeHead(409).end(); return; }
    requestedAt = performance.now();
    request.setEncoding('utf8');
    request.on('data', chunk => { posted += chunk; });
    request.on('end', () => {
      timer = setTimeout(() => {
        if (response.destroyed) return;
        sentAt = performance.now();
        response.writeHead(200, {'content-type': 'text/plain'}).end('reply after 150 seconds', answerSent);
      }, responseDelay);
    });
  });
  try {
    await withFixture(async fixture => {
      const workflow = await fixture.writeManifest('chatgpt-send-loopback', await loopbackChatgptSend());
      // No CLI --timeout: this is specifically the unbounded default.
      const cli = fixture.startCli([...localArgs(fixture, workflow), '--browser-instance', fixture.target.browser_instance_id,
        '--param', `entry_url=${server.origin}/compose`, '--param', 'message_text=fixture prompt', '--snapshot', 'none',
      ], {timeoutMs: 225_000});
      await expect.poll(() => {
        if (cli.child.exitCode !== null) throw Error('Early CLI exit: ' + cli.stderr.slice(-500) + cli.stdout.slice(-1400));
        return ({posted, waiting: cli.stdout.includes('wait-answer (wait)')}); }, {timeout: 25_000})
        .toEqual({posted: 'fixture prompt', waiting: true});
      await Promise.race([answer, cli.done.then(result => {
        throw new Error(`CLI exited before the server sent its answer (${result.code ?? result.signal}): ${result.stderr}`);
      })]);
      // Allow the sub-millisecond timer granularity of the Node event loop.
      expect(sentAt - requestedAt).toBeGreaterThanOrEqual(responseDelay - 1);
      expect(runResult(await cli.done)).toMatchObject({workflow_id: 'chatgpt/send', status: 'succeeded',
        output: {marker: 'reply after 150 seconds'}});
    });
  } finally {
    if (timer) clearTimeout(timer);
    await server.close();
  }
});

test('ctrl_c_cancels_job: waits for terminal cancellation and releases the owned tab and site', async () => {
  test.setTimeout(120_000);
  const server = await serve((request, response) => {
    if (request.url === '/waiting') return html(response, '<body data-fixture="whole-job"><p>Waiting indefinitely</p></body>');
    if (request.url === '/after') return html(response, '<body><p id="answer">slot released</p></body>');
    response.writeHead(404).end();
  });
  try {
    await withFixture(async fixture => {
      const waiting = `${server.origin}/waiting`;
      const workflow = await fixture.writeManifest('cancel', loopbackManifest('cancel', {wait: true}));
      const cli = fixture.startCli([...localArgs(fixture, workflow), '--browser-instance', fixture.target.browser_instance_id,
        '--param', `url=${waiting}`, '--snapshot', 'none']);
      await expect.poll(() => { if (cli.child.exitCode !== null) throw Error(cli.stderr.slice(-500) + cli.stdout.slice(-1100)); return cli.stdout; }, {timeout: 25_000}).toContain('wait-answer (wait)');
      await expect.poll(() => tabsAt(fixture, waiting), {timeout: 10_000}).toHaveLength(1);
      const state = await call(fixture, 'status.snapshot');
      const job = state.active_runs.find((run: {workflow_id: string}) => run.workflow_id === 'loopback/cancel');
      expect(job?.run_id).toMatch(/^local-/);
      expect(cli.child.kill('SIGINT')).toBe(true);
      const stopped = await cli.done;
      assertExit(stopped, 130);
      expect(stopped.stderr).toContain('workflow cancelled by Ctrl-C');
      expect(await call(fixture, 'job.status', {job_id: job.run_id})).toMatchObject({
        type: 'job_status_reply', job_id: job.run_id, status: 'cancelled',
      });
      expect(await tabsAt(fixture, waiting), 'owned tab must be released before CLI exits').toEqual([]);
      const next = await fixture.writeManifest('after-cancel', loopbackManifest('after-cancel'));
      const reply = await fixture.command([...localArgs(fixture, next), '--browser-instance', fixture.target.browser_instance_id,
        '--param', `url=${server.origin}/after`, '--snapshot', 'none', '--timeout', '20']);
      expect(runResult(reply)).toMatchObject({status: 'succeeded', output: {marker: 'slot released'}});
    });
  } finally { await server.close(); }
});

function flagServer() {
  return serve((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/asset.txt' || url.pathname === '/large.txt') {
      if (request.headers.cookie) { response.writeHead(400).end(); return; }
      const bytes = url.pathname === '/asset.txt' ? littleAsset : bigAsset;
      response.writeHead(200, {'content-type': 'text/plain', 'content-length': bytes.length}).end(bytes);
      return;
    }
    if (url.pathname !== '/flags') { response.writeHead(404).end(); return; }
    const marker = url.searchParams.get('marker') ?? 'parameter absent';
    if (!/^[a-z-]+$/.test(marker)) { response.writeHead(400).end(); return; }
    const asset = marker === 'max-download-mib' ? '/large.txt' : '/asset.txt';
    response.setHeader('set-cookie', 'fixture-browser-only=present; Path=/');
    return html(response, `<body><p id="answer">${marker}</p><a data-asset href="${asset}">asset</a></body>`);
  });
}

const flags = ['param', 'browser', 'browser-instance', 'bridge', 'tab-ref', 'keep-tab-open', 'snapshot',
  'output-file', 'download-dir', 'max-download-mib', 'agent-output'] as const;

// Compare the observable lines and data exercised by each flag; session ids,
// browser snapshot hashes and temporary output filenames vary between runs.
function progress(outcome: CliOutcome) {
  return outcome.stdout.split('\n')
    .filter(line => /^\[(STEP|OK|SNAPSHOT|CLOSE)\] /.test(line))
    .map(line => line
      .replace(/^\[OK\] Session opened: .+$/, '[OK] Session opened: <session>')
      .replace(/^\[SNAPSHOT\] dom_hash=.+$/, '[SNAPSHOT] dom_hash=<digest>')
      .replace(/(?:\/private)?\/tmp\/rzn-job-[^/]+\/[^\s]+/, '<output>'));
}

async function exerciseFlags(fixture: NativeJobs, command: Command, origin: string, label: string) {
  // Compare the workflow's declared data, excluding per-tab transport metadata.
  const workflow = await fixture.writeManifest('flag-matrix', loopbackManifest('flag-matrix'));
  const borrowedWorkflow = await fixture.writeManifest('flag-matrix-borrow', loopbackManifest('flag-matrix-borrow', {borrowed:true}));
  const discovery = await call(fixture, 'browser.targets');
  const browserKind = discovery.targets.find((target: {bridge_id: string}) => target.bridge_id === fixture.target.bridge_id)?.browser;
  expect(typeof browserKind, 'the fixture bridge reports its browser target kind').toBe('string');
  const results: unknown[] = [];
  for (const flag of flags) {
    await test.step(`${label} --${flag}`, async () => {
      const url = `${origin}/flags?marker=${flag}`;
      const destination = path.join(fixture.dir, `${label}-${flag}`);
      const args = localArgs(fixture, flag === 'tab-ref' ? borrowedWorkflow : workflow);
      if (flag !== 'tab-ref') args.push('--param', `url=${url}`);
      if (flag === 'browser') args.push('--browser', browserKind);
      else if (flag === 'bridge') args.push('--bridge', fixture.target.bridge_id);
      else args.push('--browser-instance', fixture.target.browser_instance_id);
      args.push('--snapshot', flag === 'snapshot' ? 'after-step' : 'none');
      if (flag === 'keep-tab-open') args.push('--keep-tab-open');
      if (flag === 'agent-output') args.push('--agent-output');
      if (flag === 'output-file') args.push('--output-file', destination + '.md');
      if (flag === 'download-dir' || flag === 'max-download-mib') args.push('--download-dir', destination);
      if (flag === 'max-download-mib') args.push('--max-download-mib', '1');
      const borrowedPage = flag === 'tab-ref' ? await fixture.context.newPage() : undefined;
      let decoy: Page | undefined;
      try {
        if (borrowedPage) {
          await borrowedPage.goto(url);
          const ids = await tabsAt(fixture, url);
          expect(ids).toHaveLength(1);
          args.push('--tab-ref', `rzn://browser/${fixture.target.browser_instance_id}/tab/${ids[0]}`);
          decoy = await fixture.context.newPage();
          await decoy.goto(`${origin}/flags?marker=decoy`);
          await decoy.bringToFront();
        }
        const outcome = await command(args);
        assertExit(outcome);
        if (flag === 'agent-output') {
          const stdout = JSON.parse(outcome.stdout);
          expect(stdout).toMatchObject({success: true, status: 'ok', result: {marker: flag}});
          results.push({flag, code: outcome.code, stdout});
          return;
        }
        const result = runResult(outcome);
        expect(result).toMatchObject({status: 'succeeded', output: {marker: flag}});
        let file: unknown;
        let invalidTarget: number | null | undefined;
        if (['browser', 'browser-instance', 'bridge'].some(target => target === flag)) {
          const bad = flag === 'browser' ? (browserKind === 'edge' ? 'chrome' : 'edge') : 'absent-fixture-target';
          const refused = await command([...localArgs(fixture, workflow), '--param', `url=${url}`, `--${flag}`, bad, '--snapshot', 'none']);
          expect(refused.signal, refused.stderr).toBeNull();
          expect(refused.code, 'an explicit missing browser target must not fall back').not.toBe(0);
          expect(refused.stdout).not.toContain('[STEP]');
          invalidTarget = refused.code;
        }
        if (flag === 'snapshot') expect(outcome.stdout).toContain('[SNAPSHOT]');
        if (borrowedPage || flag === 'keep-tab-open') {
          // The old native runner closes even an explicitly borrowed tab unless
          // --keep-tab-open is set. Never reproduce that loss in the candidate.
          const legacyClose = borrowedPage && label === 'base';
          await expect.poll(() => tabsAt(fixture, url)).toHaveLength(legacyClose ? 0 : 1);
          file = borrowedPage ? {selectedRequestedTab: true} : {tabStayedOpen: true};
          // Do not invalidate the base runner’s parked tab between cases. The disposable profile owns cleanup.
        }
        if (flag === 'output-file') {
          file = await fs.readFile(destination + '.md', 'utf8');
          expect(file).toBe(`# ${flag}\n`);
        }
        if (flag === 'download-dir' || flag === 'max-download-mib') {
          const manifest = JSON.parse(await fs.readFile(path.join(destination, 'manifest.json'), 'utf8'));
          if (flag === 'download-dir') {
            expect(manifest).toMatchObject({downloaded: 1, skipped: 0, items: [{bytes: littleAsset.length}]});
            const bytes = await fs.readFile(path.join(destination, manifest.items[0].path));
            expect(bytes).toEqual(littleAsset);
            file = {manifest, bytes: bytes.toString('base64')};
          } else {
            expect(manifest).toMatchObject({downloaded: 0, skipped: 0, items: [{error: expect.stringContaining('exceeds cap 1048576 bytes')}]});
            expect(await fs.readdir(path.join(destination, 'pages'))).toEqual([]);
            file = manifest;
          }
        }
        results.push({flag, code: outcome.code, stdout: {progress: progress(outcome), output: result.output}, file, invalidTarget});
      } finally {
        try { await decoy?.close(); } finally { await borrowedPage?.close(); }
      }
    });
  }
  return results;
}

test('CLI flags work against a real loopback browser', async () => {
  test.setTimeout(240_000);
  const server = await flagServer();
  try {
    await withFixture(async fixture => { await exerciseFlags(fixture, fixture.command, server.origin, 'whole-job'); });
  } finally { await server.close(); }
});

test('cli_flag_parity: base and whole-job CLI flags on the same loopback fixture', async ({}, testInfo) => {
  const baseline = process.env.RZN_BASE_BROWSER_BIN;
  test.skip(!baseline, 'Set RZN_BASE_BROWSER_BIN to an independently built base CLI (0d2fb52) to compare actual behavior.');
  test.setTimeout(460_000);
  const binary = await fs.realpath(baseline!);
  const current = await fs.realpath(process.env.RZN_BROWSER_BIN ?? fileURLToPath(new URL('../../target/debug/rzn-browser', import.meta.url)));
  expect(binary, 'the baseline must be a different executable').not.toBe(current);
  const digest = async (file: string) => createHash('sha256').update(await fs.readFile(file)).digest('hex');
  expect(await digest(binary), 'a copy of the candidate binary is not a baseline').not.toBe(await digest(current));
  const server = await flagServer();
  try {
    // Run each complete stack in its own isolated profile. A new worker must
    // refuse the old CLI's raw step messages, even during a parity test.
    const old = await startNativeJobs({
      binary, nativeHost: path.join(path.dirname(binary), 'rzn-native-host'),
      bundle: process.env.RZN_BASE_EXTENSION ?? path.resolve(path.dirname(binary), '../../extension/dist/chrome'),
    });
    const base = await exerciseFlags(old, old.command, server.origin, 'base').finally(() => old.close());
    await withFixture(async fixture => {
      const candidate = await exerciseFlags(fixture, fixture.command, server.origin, 'whole-job');
      await testInfo.attach('cli-flag-parity.json', {body: JSON.stringify({base, candidate}, null, 2), contentType: 'application/json'});
      expect(candidate).toEqual(base);
    });
  } finally { await server.close(); }
});
