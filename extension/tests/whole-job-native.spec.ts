import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { startNativeJobs, type CliOutcome } from './fixtures/nativeJobs';

test.skip(process.env.RZN_E2E_NATIVE_JOBS !== '1', 'set RZN_E2E_NATIVE_JOBS=1 after building the native CLI and host');
test.skip(process.env.RZN_WHOLE_JOB_DEMO === '1' || process.env.RZN_OFFLINE_FIXTURE === '1', 'requires the ordinary Chromium extension bundle with only the test bridge enabled');

const fixtureText = 'whole job loopback';
const page = `<meta charset="utf-8"><style>body{margin:0}#capture{width:113px;height:47px;background:#1264b5;color:white}</style><div id="capture">${fixtureText}</div>`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

async function serve(handler: RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/fixture`,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

function sendPage(response: http.ServerResponse) {
  response.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'}).end(page);
}

const step = (id: string, kind: string, inputs: Record<string, unknown>, side_effects: string[]) => ({
  id, action: {kind, inputs, side_effects}, timeout_ms: 25_000,
});

function manifest(name: string, script: string, screenshot = false) {
  return {
    schema_version: 'rzn.workflow_manifest', id: `loopback/${name}`, name, version: '1.0.0',
    system: 'loopback', capability: `loopback.${name}`,
    params: {properties: {url: {kind: 'string', required: true}}, additional_params: false},
    side_effects: ['browser_state', 'read_only', ...(screenshot ? ['file_write'] : [])].map(cls => ({
      class: cls, idempotency: 'safe_retry', confirmation_required: false, scopes: [],
    })),
    runtime: {actor: 'supervisor', requires_cdp: screenshot},
    steps: [
      step('open', 'navigate_to_url', {url: '{url}'}, ['browser_state']),
      step('read', 'execute_javascript', {world: 'isolated', return_value: true, script}, ['read_only']),
      ...(screenshot ? [step('clip', 'take_screenshot', {selector: '#capture', format: 'png'}, ['read_only', 'file_write'])] : []),
    ],
    result: {contract: 'none', include_debug: false, output_selector: {step_id: 'read', path: '$.result'}},
  };
}

function resultFromCli(result: CliOutcome) {
  // Progress precedes the base CLI's pretty JSON; --output-file notices can follow it.
  expect(result.code, result.stderr).toBe(0);
  const start = result.stdout.indexOf('\n{\n');
  const end = result.stdout.indexOf('\n}\n', start);
  expect(start, 'final JSON must reach the CLI').toBeGreaterThanOrEqual(0);
  expect(end, 'final JSON must contain the closing brace').toBeGreaterThan(start);
  return JSON.parse(result.stdout.slice(start + 1, end + 2));
}

function cliArgs(fx: Awaited<ReturnType<typeof startNativeJobs>>, workflow: string, url: string) {
  return ['run', workflow, '--app-base', fx.appBase, '--browser-instance', fx.target.browser_instance_id,
    '--param', `url=${url}`, '--snapshot', 'none', '--timeout', '45'];
}

test('events_stream_to_requester and screenshot_artifact_roundtrip through the native CLI', async () => {
  test.setTimeout(130_000);
  const fx = await startNativeJobs();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let requested = false;
  let fixture: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    fixture = await serve((req, res) => {
      if (req.url !== '/fixture') { res.writeHead(404).end(); return; }
      requested = true;
      void pending.then(() => { if (!res.destroyed) sendPage(res); });
    });
    const workflow = await fx.writeManifest('selector-shot', manifest('selector-shot',
      'return { marker: document.querySelector("#capture").textContent };', true));
    const copied = path.join(fx.dir, 'requested.png');
    const run = fx.startCli([...cliArgs(fx, workflow, fixture.url), '--output-file', copied]);
    // A withheld HTTP response prevents any terminal result. If progress only arrived
    // with the result, the first step notice could never satisfy this assertion.
    await expect.poll(() => ({requested, progress: run.stdout.includes('[STEP] 1/3 open (navigate_to_url)')}),
      {timeout: 15_000, message: 'the CLI prints progress while the page response is still held'})
      .toEqual({requested: true, progress: true});
    expect(run.child.exitCode).toBeNull();
    release();
    const completed = await run.done;
    const result = resultFromCli(completed);
    const ordered = ['open (navigate_to_url)', 'read (execute_javascript)', 'clip (take_screenshot)'];
    const lines = completed.stdout.split('\n').filter(line =>
      line.startsWith('[STEP] ') || ordered.some(label => line === `[OK] ${label}`),
    );
    expect(lines).toEqual(ordered.flatMap((label, i) => [`[STEP] ${i + 1}/3 ${label}`, `[OK] ${label}`]));
    expect(result).toMatchObject({version: 'rzn.run_result', workflow_id: 'loopback/selector-shot', status: 'succeeded',
      output: {marker: fixtureText}, artifacts: [{id: 'clip', kind: 'screenshot', media_type: 'image/png'}]});

    const shot = result.output.artifacts.screenshots[0].path;
    expect(result.artifacts[0].uri).toBe(shot);
    expect(path.dirname(await fs.realpath(shot))).toBe(await fs.realpath(path.join(fx.appBase, 'runs', 'artifacts', result.run_id)));
    const png = await fs.readFile(shot);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([113, 47]);
    expect(await fs.readFile(copied)).toEqual(png);
  } finally {
    release();
    try { await fixture?.close(); } finally { await fx.close(); }
  }
});

test('large_result_spills_to_artifact and the hard limit fails without hanging', async () => {
  test.setTimeout(180_000);
  const fx = await startNativeJobs();
  let fixture: Awaited<ReturnType<typeof serve>> | undefined;
  const mib = 1024 * 1024;
  const pattern = '0123456789abcdef';
  const empty = Buffer.byteLength(JSON.stringify({data: '', marker: fixtureText}));
  const script = (length: number) => `return {data: ${JSON.stringify(pattern)}.repeat(${Math.ceil(length / pattern.length)}).slice(0,${length}), marker: document.querySelector("#capture").textContent};`;
  try {
    fixture = await serve((req, res) => {
      if (req.url === '/fixture') sendPage(res);
      else res.writeHead(404).end();
    });
    for (const size of [5, 9]) {
      const workflow = await fx.writeManifest(`result-${size}m`, manifest(`result-${size}m`, script(size * mib - empty)));
      const result = resultFromCli(await fx.command(cliArgs(fx, workflow, fixture.url)));
      expect(result).toMatchObject({workflow_id: `loopback/result-${size}m`, status: 'succeeded'});
      const data = pattern.repeat(Math.ceil((size * mib - empty) / pattern.length)).slice(0, size * mib - empty);
      const bytes = JSON.stringify(result.output);
      expect(Buffer.byteLength(bytes)).toBe(size * mib);
      expect(digest(bytes)).toBe(digest(JSON.stringify({data, marker: fixtureText})));
      if (size > 8) {
        const spilled = path.join(fx.appBase, 'runs', 'artifacts', result.run_id, 'result.json');
        expect(digest(JSON.stringify(JSON.parse(await fs.readFile(spilled, 'utf8')).output))).toBe(digest(bytes));
      }
    }
    const workflow = await fx.writeManifest('result-over-limit', manifest('result-over-limit', script(32 * mib)));
    const refused = await fx.command(cliArgs(fx, workflow, fixture.url), {timeoutMs: 55_000});
    expect(refused.signal).toBeNull();
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/^RZN_ERROR_CODE=result_too_large$/m);
  } finally {
    try { await fixture?.close(); } finally { await fx.close(); }
  }
});
