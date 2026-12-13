import { browserBundle } from './fixtures/browserBundle';
import { wakeBackground } from './fixtures/wake-background';
import { chromium, expect, test, type BrowserContext, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = browserBundle;
const base = '0d2fb520f23e98c1b5375c20c837e8af5d9f46c9';
const arxiv = 'workflows/arxiv/arxiv-search.json';
const store = 'workflows/appstore/app-details.json';
const load = (file: string, reference = false) => JSON.parse(reference
  ? execFileSync('git', ['show', base + ':' + file], { cwd: root, encoding: 'utf8' })
  : fs.readFileSync(path.join(root, file.replace('workflows/', 'extension/tests/fixtures/timing/')), 'utf8'));

function arxivHtml(query: string) {
  const card = '<ol class="breathe-horizontal"><li class="arxiv-result"><p class="list-title"><a href="/abs/1234.5678">arXiv:1234.5678</a></p>' +
    '<p class="title">Fixture paper</p><p class="authors"><a>Fixture Author</a></p><span class="abstract-full">Fixture abstract</span>' +
    '<span><a href="/pdf/1234.5678">PDF</a></span><span class="primary-subject">cs.IR</span></li></ol>';
  const populated = '<input name="query" value="fixture query">' + card;
  return '<!doctype html><main>' + (query === 'wrong-context' ? '<input name="query" value="previous">' + card : populated) + '</main>';
}

function storeHtml(id: string, mode: string | null) {
  const review = '<article data-review-key="a"><h3>First review</h3><p>Fixture text A</p></article>';
  const next = '<article data-review-key="b"><h3>Second review</h3><p>Fixture text B</p></article>';
  if (mode === 'virtual') return '<!doctype html><section id="allProductReviews">' + review +
    '</section><div style="height:1900px"></div><script>addEventListener("scroll", () => {document.querySelector("article").dataset.reviewKey="b"})</script>';
  if (mode === 'target') return '<!doctype html><section id="allProductReviews">' + review + next + '</section>';
  if (mode === 'end') return '<!doctype html><section id="allProductReviews">' + review + '<p data-feed-end>End of list</p></section>';
  if (mode === 'stopped') return '<!doctype html><section id="allProductReviews">' + review + '</section><div style="height:1900px"></div>';
  return '<!doctype html><main><h1>Fixture app ' + id + '</h1><div id="productRatings">5 stars</div>' +
    '<div id="product_media_phone_"><img src="data:," alt="Fixture shot"></div>' +
    '<section id="allProductReviews">' + review + '</section><div style="height:1900px"></div></main><script>' +
    'window.addEventListener("scroll", function append() {' +
    'if (window.scrollY + window.innerHeight < document.documentElement.scrollHeight - 3) return;' +
    'document.getElementById("allProductReviews").insertAdjacentHTML("beforeend", ' + JSON.stringify(next) + ');' +
    'window.removeEventListener("scroll", append); });</script>';
}

type Fixture = { dir: string; port: number; server: https.Server };

async function startFixture(): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-wait-fixture-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=local-rzn-fixture'], { stdio: 'ignore' });
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    const url = new URL(req.url || '/', 'https://fixture.invalid');
    const host = req.headers.host?.split(':')[0];
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (host === 'arxiv.org' && url.pathname === '/search/') {
      res.end(arxivHtml(url.searchParams.get('query') || ''));
    } else if (host === 'apps.apple.com') {
      const id = url.pathname.match(/id([0-9]+)$/)?.[1];
      if (id === '404') {
        res.writeHead(302, { Location: '/us/app/different-app/id999' });
        res.end();
      } else if (id) {
        res.end(storeHtml(id, url.searchParams.get('mode')));
      } else {
        res.writeHead(404).end();
      }
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { dir, server, port: (server.address() as { port: number }).port };
}

async function inBrowser<T>(fixture: Fixture, drive: (worker: Worker) => Promise<T>): Promise<T> {
  const extension = path.join(fixture.dir, 'extension');
  const dir = fs.mkdtempSync(path.join(fixture.dir, 'profile-'));
  let context: BrowserContext | undefined;
  try {
    context = await chromium.launchPersistentContext(dir, {
      env: { HOME: dir, CFFIXED_USER_HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), PATH: process.env.PATH || '' },
      headless: process.env.RZN_PW_HEADFUL !== '1',
      channel: process.env.RZN_PW_CHANNEL || (process.env.RZN_PW_HEADFUL === '1' ? undefined : 'chromium'),
      args: [
        '--disable-extensions-except=' + extension, '--load-extension=' + extension,
        '--host-resolver-rules=MAP arxiv.org 127.0.0.1:' + fixture.port + ', MAP apps.apple.com 127.0.0.1:' + fixture.port + ', EXCLUDE 127.0.0.1, MAP * ~NOTFOUND',
        '--no-proxy-server', '--disable-background-networking', '--disable-component-update', '--ignore-certificate-errors',
      ],
    });
    const worker = await wakeBackground(context);
    try {
      await expect.poll(() => worker.evaluate(() => typeof (globalThis as any).__rznRunner?.run)).toBe('function');
    } catch (error) {
      console.log('Fixture startup failed', await worker.evaluate(() => ({
        url: location.pathname, extension: !!chrome.runtime?.id, globals: Object.keys(globalThis).filter(k => k.startsWith('__rzn')),
      })), context.serviceWorkers().map(w => new URL(w.url()).pathname));
      throw error;
    }
    await worker.evaluate(() => {
      const global = globalThis as any;
      global.waitBenchmarkDebuggerAttempts = 0;
      const attach = chrome.debugger.attach.bind(chrome.debugger);
      (chrome.debugger as any).attach = (...args: any[]) => {
        global.waitBenchmarkDebuggerAttempts++;
        return (attach as any)(...args);
      };
    });
    return await drive(worker);
  } finally {
    await context?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function run(worker: Worker, manifest: any, params: Record<string, string>) {
  return worker.evaluate(async ({ manifest, params }) => {
    const global = globalThis as any;
    const before = global.waitBenchmarkDebuggerAttempts;
    const reply = await global.__rznRunner.run({ manifest, params });
    return { ...reply, debugger_attempts: global.waitBenchmarkDebuggerAttempts - before };
  }, { manifest, params });
}

let fixture: Fixture;
test.beforeAll(async () => { fixture = await startFixture();
  fs.cpSync(bundle, path.join(fixture.dir, 'extension'), { recursive: true }); });
test.afterAll(() => {
  fixture?.server.closeAllConnections();
  fixture?.server.close();
  if (fixture) fs.rmSync(fixture.dir, { recursive: true, force: true });
});

test('bounded_scroll_progress stops on an item target, visible end marker, repeated no growth or deadline', async () => {
  await inBrowser(fixture, async worker => {
    const manifest = load(store);
    const scroll = manifest.steps.find((s: any) => s.id === 's6');
    const inputs = scroll.action.inputs;
    scroll.continue_on_error = false;
    manifest.steps = [manifest.steps[0], scroll];
    manifest.result.output_schema = { type: 'object' };
    manifest.result.output_selector = { step_id: 's6', path: '$' };
    Object.assign(inputs.progress, { end_selector: '[data-feed-end]', key_attribute: 'data-review-key', budget_ms: 2_000 });
    inputs.scroll_delay = 200;
    for (const expected of [
      { mode: 'target', stop_reason: 'target', items_found: 2, scrolls_performed: 0, target: 2 },
      { mode: 'virtual', stop_reason: 'target', items_found: 1, distinct_items_seen: 2, target: 2 },
      { mode: 'end', stop_reason: 'end', items_found: 1, scrolls_performed: 0, target: 20 },
      { mode: 'stopped', stop_reason: 'no_progress', items_found: 1, scrolls_performed: 2, target: 20 },
      { mode: 'stopped', stop_reason: 'deadline', target: 20 },
    ]) {
      inputs.target_count = expected.target;
      inputs.progress.budget_ms = expected.stop_reason === 'deadline' ? 350 : 2_000;
      inputs.scroll_delay = expected.stop_reason === 'deadline' ? 1_000 : 200;
      const reply = await run(worker, manifest, { app_url: 'https://apps.apple.com/us/app/id123?mode=' + expected.mode });
      expect(reply.result?.status, JSON.stringify(reply)).toBe('succeeded');
      const { target: _, mode: _mode, ...output } = expected;
      expect(reply.result.output).toMatchObject(output);
      expect(reply.debugger_attempts).toBe(0);
    }
    const redirected = await run(worker, manifest, { app_id: '404' });
    expect(redirected.result?.status, JSON.stringify(redirected)).toBe('failed');
    expect(JSON.stringify(redirected.result)).toContain('scroll_identity_changed');
  });
});

test('arxiv waits for the requested query instead of accepting rows beside another query', async () => {
  await inBrowser(fixture, async worker => {
    const manifest = load(arxiv);
    const correct = await run(worker, manifest, { search_query: 'fixture query' });
    expect(correct.result?.status, JSON.stringify(correct)).toBe('succeeded');
    expect(correct.result.output).toMatchObject([{ arxiv_id: 'arXiv:1234.5678', title: 'Fixture paper' }]);
    manifest.steps.find((s: any) => s.id === 's4').timeout_ms = 500;
    const stale = await run(worker, manifest, { search_query: 'wrong-context' });
    expect(stale.result?.status, JSON.stringify(stale)).toBe('timed_out');
    expect(stale.result?.error?.code).toBe('readiness_timeout');
    expect(stale.result?.output ?? null).toBeNull();
  });
});

function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

test('paired fixture timings with fixed inputs and identical deliberate dwell', async ({}, testInfo) => {
  const pairs = Number(process.env.RZN_WAIT_BENCH_PAIRS || 0);
  test.skip(!Number.isSafeInteger(pairs) || pairs < 2 || pairs > 30, 'Opt in with RZN_WAIT_BENCH_PAIRS=2–30; use at least 20 for a useful p95');
  test.setTimeout(60_000 + 65_000 * pairs);
  const samples: any[] = [];
  const cases: Array<{ file: string; params: Record<string, string>; keys: string[]; key: string }> = [
    { file: arxiv, params: { search_query: 'fixture query' }, keys: ['arXiv:1234.5678'], key: 'arxiv_id' },
    { file: store, params: { app_id: '123' }, keys: ['First review', 'Second review'], key: 'title' },
  ];
  for (const selection of cases) {
    const manifests = { before: load(selection.file, true), after: load(selection.file) };
    for (let pair = 0; pair < pairs; pair++) {
      const order = pair % 2 ? ['after', 'before'] as const : ['before', 'after'] as const;
      for (const variant of order) {
        await inBrowser(fixture, async (worker) => {
          for (const phase of ['cold', 'warm']) {
            const reply = await run(worker, manifests[variant], selection.params);
            expect.soft(reply.load_cached, JSON.stringify(reply)).toBe(phase === 'warm');
            const rows = Array.isArray(reply.result?.output) ? reply.result.output : [];
            const status = reply.result?.status ?? 'runner_error';
            const outputCorrect = status === 'succeeded' && JSON.stringify(rows.map((row: any) => row[selection.key])) === JSON.stringify(selection.keys);
            console.log('sample', JSON.stringify({file: selection.file, variant, phase, status, outputCorrect,
              keys: rows.map((row: any) => row[selection.key]), error: reply.result?.error ?? reply.error_code,
              runMs: reply.run_ms, debugger: reply.debugger_attempts}));
            samples.push({
              case: selection.file, pair, variant, phase, status, outputCorrect,
              timeout: reply.result?.failure_summary?.error_class === 'timeout' || /timeout|timed out/i.test(JSON.stringify(reply.result?.error ?? reply.error ?? '')),
              debuggerAttempts: reply.debugger_attempts, deliberateDwellMs: 0,
              totalMs: reply.ok ? reply.load_ms * (reply.load_cached ? 0 : 1) + reply.run_ms : null,
              output: reply.result?.output ?? null,
            });
          }
        });
      }
    }
  }
  const groups = cases.flatMap(({ file }) => ['before', 'after'].flatMap(variant => ['cold', 'warm'].map(phase => {
    const group = samples.filter(row => row.case === file && row.variant === variant && row.phase === phase);
    const times = group.flatMap(row => row.totalMs === null ? [] : [row.totalMs - row.deliberateDwellMs]);
    const sorted = [...times].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return { file, variant, phase, median_ms: times.length ? median : null, p95_ms: times.length ? percentile(times, 0.95) : null,
      correct: group.filter(row => row.outputCorrect).length, timeouts: group.filter(row => row.timeout).length,
      debugger_attempts: group.reduce((n, row) => n + row.debuggerAttempts, 0), samples: group.length };
  })));
  await testInfo.attach('paired-wait-timings', { body: JSON.stringify({ base, groups, samples }, null, 2), contentType: 'application/json' });
  console.log(JSON.stringify(groups));
  expect(groups.every(group => group.correct === group.samples && !group.timeouts && !group.debugger_attempts)).toBe(true);
  for (const left of samples.filter(s => s.variant === 'before')) {
    const right = samples.find(s => s.variant === 'after' && s.case === left.case && s.pair === left.pair && s.phase === left.phase);
    expect(right?.output).toEqual(left.output);
  }
});
