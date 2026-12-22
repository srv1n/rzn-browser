import { browserBundle } from './fixtures/browserBundle';
import { wakeBackground } from './fixtures/wake-background';
// X read workflows with capture_responses on the page backend: chrome.debugger is never attached,
// so Chrome never shows "started debugging this browser" (BFL-T-0038, backend
// docs/plans/browser-fleet/extension-runner.md section 3.6). Headless Chromium with the dev build
// of the extension (bun run build:dev); x.com is played by Playwright routes serving fixture
// pages whose own scripts download the hand-built X GraphQL batches in
// scripts/workflow_samples/x_fixtures.mjs, by fetch and by XMLHttpRequest, early and late, one
// twice. Each workflow's own capture, navigation and mapping steps run through the extension;
// the output must equal the workflow's sample, and the debugger backend (backend: "cdp") must
// still return the same.
//
//   cd extension && bun run build:dev && bun x playwright test tests/x-capture-no-debugger.spec.ts
import { chromium, expect, test, type BrowserContext, type Frame, type Page, type Worker } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { broker, withSitePolicyFixture } from './fixtures/site-policy';
// @ts-ignore plain ESM fixture module
import { cards, listTimeline, postPage, searchTimeline, userTweets } from '../../scripts/workflow_samples/x_fixtures.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const extensionPath = browserBundle;
const workflow = (name: string) => JSON.parse(fs.readFileSync(path.join(repoRoot, 'workflows/x', `${name}.json`), 'utf8'));
const sampleOutput = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(repoRoot, 'workflows/x/samples', `${name}.sample.json`), 'utf8')).output;
const step = (wf: any, id: string) => wf.steps.find((s: any) => s.id === id).action;

type Captured = { responses: { url: string; json: unknown }[] };
const bodies = new Map<string, unknown>();
for (const fixture of [userTweets, searchTimeline, listTimeline, postPage] as Captured[]) {
  for (const r of fixture.responses) bodies.set(r.url, r.json);
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const cardHtml = ([sn, id, name, text, time]: string[]) =>
  `<article data-testid="tweet"><div data-testid="User-Name"><span>${esc(name)}</span></div>` +
  `<a href="/${sn}/status/${id}"><time datetime="${time}">${time.slice(0, 10)}</time></a>` +
  `<div data-testid="tweetText">${esc(text)}</div><button data-testid="like" aria-label="7 Likes. Like"></button></article>`;

/**
 * A page that downloads its batches as X's app does: the first by fetch from the head (before
 * the extension's content script runs), the rest by XMLHttpRequest after DOMContentLoaded, then
 * the first again, which the capture counts as a duplicate. An unrelated GraphQL call is made too.
 */
function fixturePage(fixture: Captured | null, withCards: boolean): string {
  const urls = fixture ? fixture.responses.map((r) => r.url) : [];
  return `<!doctype html><html><head><title>X</title><script>
const urls = ${JSON.stringify(urls)};
const xhr = (u) => new Promise((ok) => { const x = new XMLHttpRequest(); x.open('GET', u); x.onloadend = ok; x.send(); });
const first = urls.length ? fetch(urls[0]).then((r) => r.json()) : Promise.resolve();
const other = fetch('/i/api/graphql/zzz/HomeTimeline?variables=%7B%7D').then((r) => r.json());
document.addEventListener('DOMContentLoaded', () => setTimeout(async () => {
  for (const u of urls.slice(1)) await xhr(u);
  if (urls.length) await fetch(urls[0]).then((r) => r.text());
  await first; await other;
  window.__fixtureDone = true;
}, 200));
</script></head><body><nav><a data-testid="AppTabBar_Profile_Link" href="/reader_account">Profile</a></nav>
<main>${withCards ? cards.map(cardHtml).join('') : ''}</main></body></html>`;
}

async function routeX(context: BrowserContext) {
  await context.route('https://x.com/**', async (route) => {
    const url = route.request().url();
    const { pathname } = new URL(url);
    if (pathname.startsWith('/i/api/graphql/')) {
      const body = bodies.get(url) ?? { data: {} };
      return route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
    }
    const pages: Record<string, [Captured | null, boolean]> = {
      '/home': [null, false],
      '/search': [searchTimeline, true],
      '/jack': [userTweets, true],
      '/i/lists/1234567890': [listTimeline, true],
      '/jack/status/1790000000000000002': [postPage, false],
    };
    const page = pages[pathname];
    if (!page) return route.fulfill({ status: 404, body: 'not in the fixture' });
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fixturePage(page[0], page[1]) });
  });
}

/** Runs one step through the extension's broker entry, as the native host would send it. */
async function send(worker: Worker, sessionId: string, step: any): Promise<any> {
  return worker.evaluate(
    ({ sessionId, step }) => (globalThis as any).__rznTestHandleBrokerMessage({ cmd: 'execute_step', payload: { session_id: sessionId, step } }),
    { sessionId, step },
  );
}

/** A step's value: execute_step replies carry the script's return under result.result. */
const resultOf = (reply: any) => {
  expect(reply?.success, JSON.stringify(reply)?.slice(0, 600)).toBe(true);
  const r = reply.result;
  return r && typeof r === 'object' && 'execution_backend' in r ? r.result : r;
};

async function waitFor(worker: Worker, sessionId: string, script: string, timeout = 20_000) {
  await expect
    .poll(async () => {
      const reply = await send(worker, sessionId, { type: 'eval_main_world', script }).catch(() => null);
      return reply?.success ? resultOf(reply) : 'not yet';
    }, { timeout })
    .toBe(true);
}

/** The manifest's steps for the extension: capture, open, wait for the page's downloads, then any extra steps. */
async function runWorkflow(worker: Worker, sessionId: string, name: string, opts: { args: Record<string, string[]>; url?: string; backend?: 'cdp' }) {
  const wf = workflow(name);
  const capture = step(wf, 'capture');
  expect(capture.kind).toBe('capture_responses');
  const started = resultOf(await send(worker, sessionId, { type: 'capture_responses', ...capture.inputs, ...(opts.backend ? { backend: opts.backend } : {}) }));
  expect(started).toMatchObject({ pending: true });
  const nav = wf.steps.find((s: any) => s.action.kind === 'navigate_to_url').action.inputs;
  const url = String(nav.url).replace(/\{(\w+)\}/g, (_m: string, k: string) => ({ handle: 'jack', list_id: '1234567890', url: opts.url ?? '' } as Record<string, string>)[k] ?? '');
  resultOf(await send(worker, sessionId, { type: 'navigate_to_url', url }));
  let output: any;
  for (const [id, args] of Object.entries(opts.args)) {
    if (id === 'wait') {
      await waitFor(worker, sessionId, args[0]);
      continue;
    }
    const action = step(wf, id);
    output = resultOf(await send(worker, sessionId, {
      type: 'execute_javascript', world: action.inputs.world, script: action.inputs.script, args,
      ...(action.inputs.captured_responses ? { captured_responses: true } : {}),
      timeout_ms: action.timeout_ms ?? 60_000,
    }));
  }
  return output;
}

/** Playwright's own Chromium, or else the newest one already in its cache (no download). */
function chromiumExecutable(): string | undefined {
  if (fs.existsSync(chromium.executablePath())) return undefined;
  for (const cache of [path.join(os.homedir(), 'Library/Caches/ms-playwright'), path.join(os.homedir(), '.cache/ms-playwright')]) {
    const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse() : [];
    for (const dir of dirs) {
      for (const bin of ['chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-linux/chrome']) {
        if (fs.existsSync(path.join(cache, dir, bin))) return path.join(cache, dir, bin);
      }
    }
  }
  return undefined;
}

const pageDone = 'return window.__fixtureDone === true;';

test.describe('legacy workflow comparison', () => {

  let userDataDir: string;
  let context: BrowserContext;
  let worker: Worker;

  test.beforeAll(async () => {
    test.setTimeout(60_000);
    expect(fs.existsSync(path.join(extensionPath, 'pageBridge.js')), 'build the extension first: bun run build:dev').toBe(true);
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-policy-reference-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      env: {HOME: userDataDir, CFFIXED_USER_HOME: userDataDir, USERPROFILE: userDataDir,
        XDG_CONFIG_HOME: path.join(userDataDir, '.config'), PATH: process.env.PATH || ''},
      headless: process.env.RZN_PW_HEADFUL !== '1',
      channel: (process.env.RZN_PW_CHANNEL || (process.env.RZN_PW_HEADFUL === '1' ? undefined : 'chromium')) as any,
      executablePath: chromiumExecutable(),
      args: ['--no-proxy-server', '--disable-background-networking', '--disable-component-update',
        '--host-resolver-rules=MAP * ~NOTFOUND', `--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
    });
    await routeX(context);
    worker = await wakeBackground(context);
    await expect.poll(() => worker.evaluate(() => typeof (globalThis as any).__rznTestHandleBrokerMessage), { timeout: 10_000 }).toBe('function');
    // Every chrome.debugger attach the extension makes is recorded (and still made).
    await worker.evaluate(() => {
      const g = globalThis as any;
      g.__debuggerAttaches = [];
      const attach = chrome.debugger.attach.bind(chrome.debugger);
      (chrome.debugger as any).attach = (target: any, ...rest: any[]) => {
        g.__debuggerAttaches.push(target);
        return (attach as any)(target, ...rest);
      };
    });
  });

  test.afterAll(async () => {
    await context?.close();
    if (userDataDir) fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3});
  });

  const attaches = () => worker.evaluate(() => (globalThis as any).__debuggerAttaches.length as number);

  test.describe.configure({ mode: 'serial' });

  test('x/profile_posts, x/list_timeline and x/open return their samples with the debugger never attached', async () => {
    test.setTimeout(120_000);
    const profile = await runWorkflow(worker, 'pw-x-profile', 'x_profile_posts', { args: { wait: [pageDone], s6: ['jack', '20'] } });
    expect(profile).toEqual(sampleOutput('x_profile_posts'));

    const list = await runWorkflow(worker, 'pw-x-list', 'x_list_timeline', { args: { wait: [pageDone], s6: ['1234567890', '40'] } });
    expect(list).toEqual(sampleOutput('x_list_timeline'));

    const postUrl = 'https://x.com/jack/status/1790000000000000002';
    const open = await runWorkflow(worker, 'pw-x-open', 'x_open', { url: postUrl, args: { wait: [pageDone], s5: [postUrl] } });
    // x/open's sample is older than its mapping step; the expected output is that step run on the
    // fixture post page (it reads the page's signed-in account as well as the captured batches).
    const reference = await context.newPage();
    let expected: unknown;
    try {
      await reference.goto(postUrl);
      expected = await reference.evaluate(async ({ script, arg0, params }) => {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        return new AsyncFunction('arg0', 'params', '"use strict";' + script)(arg0, params);
      }, { script: step(workflow('x_open'), 's5').inputs.script, arg0: postUrl, params: { captured_responses: postPage } });
    } finally { await reference.close(); }
    expect(open).toEqual(expected);

    expect(await attaches()).toBe(0);
  });

  test('x/search_posts and x/export_account keep the batches of the page they navigate to, debugger never attached', async () => {
    test.setTimeout(120_000);
    const searchDone = "return location.pathname === '/search' && window.__fixtureDone === true;";
    const search = await runWorkflow(worker, 'pw-x-search', 'x_search_posts', {
      args: { s1: ['jack', '', '', 'latest'], wait: [searchDone], s6: ['jack', '40'] },
    });
    expect(search).toEqual(sampleOutput('x_search_posts'));

    const exported = await runWorkflow(worker, 'pw-x-export', 'x_export_account', {
      args: { s1: ['jack', '2026-11-01', '2026-11-30'], wait: [searchDone], s3_1: ['jack', '250', ''], s4: ['jack', '2026-11-01', '2026-11-30', '250'] },
    });
    const ok = exported.posts.filter((p: any) => p.status === 'ok').map((p: any) => p.id);
    // Every post of @jack in the window the captured SearchTimeline batches carried (the repost is not his).
    expect(ok.sort()).toEqual(['1788000000000000007', '1789000000000000005', '1790000000000000001', '1790000000000000002']);
    expect(exported.posts.find((p: any) => p.id === '1785000000000000004')?.status).toBe('partial');

    expect(await attaches()).toBe(0);
  });

  test('backend "cdp" still captures through the debugger and returns the same output', async () => {
    test.setTimeout(60_000);
    const list = await runWorkflow(worker, 'pw-x-list-cdp', 'x_list_timeline', { backend: 'cdp', args: { wait: [pageDone], s6: ['1234567890', '40'] } });
    expect(list).toEqual(sampleOutput('x_list_timeline'));
    expect(await attaches()).toBeGreaterThan(0);
  });
});

/** These are synthetic site requests. The clone marker is metadata only; it detects an
 * ungranted document's extension buffer without draining it or reading its body. */
function scopeDocument(id: string, requests: string[], frame = false): string {
  return `<!doctype html><html><head><title>${id}</title><script>
const clones = [];
const original = Response.prototype.clone;
Response.prototype.clone = function () {
  clones.push(new URL(this.url).pathname);
  document.documentElement.dataset.clones = JSON.stringify(clones);
  return original.call(this);
};
const read = (path) => fetch(path).then(r => r.json());
const xhr = (path) => new Promise((resolve, reject) => {
  const x = new XMLHttpRequest();
  x.open('GET', path);
  x.onload = () => resolve(JSON.parse(x.responseText));
  x.onerror = reject;
  x.send();
});
document.documentElement.dataset.captureHook = String(Boolean(window[Symbol.for('rzn.pageCapture')]));
const requests = ${JSON.stringify(requests)};
const carried = Promise.all(requests.map(path => path.endsWith('owned-xhr') ? xhr(path) : read(path)));
carried.then(values => document.documentElement.dataset.responses = JSON.stringify(values));
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('after').addEventListener('click', async () => {
    document.documentElement.dataset.after = JSON.stringify(await read('/responses/after-cancel'));
  });
});
</script></head><body><button id="after">Synthetic read</button>
${frame ? '<iframe src="/capture/frame" title="Same origin frame"></iframe>' : ''}
</body></html>`;
}

test('two_tab_capture_scope', async () => {
  test.skip(process.env.RZN_DOCUMENT_CAPTURE === '1', 'the original A2 observation uses the unmodified demo; scoped proof follows');
  test.setTimeout(90_000);
  const requests: string[] = [];
  const docs = new Map([
    ['/capture/approved', scopeDocument('approved', ['/responses/fetch-redirect', '/responses/owned-xhr'], true)],
    ['/capture/unrelated', scopeDocument('unrelated tab', ['/responses/unrelated'])],
    ['/capture/frame', scopeDocument('same origin frame', ['/responses/frame'])],
    ['/capture/outside-scope', scopeDocument('unapproved redirect destination', ['/responses/unapproved-redirect'])],
    ['/capture/after-cancel', scopeDocument('new document after cancellation', ['/responses/after-navigation'])],
  ]);
  const redirects = new Map([
    ['/capture/start', '/capture/approved'],
    ['/capture/escape', '/capture/outside-scope'],
    ['/responses/fetch-redirect', '/responses/owned-fetch'],
  ]);
  const ids = new Set(['owned-fetch', 'owned-xhr', 'unrelated', 'frame', 'unapproved-redirect', 'after-cancel', 'after-navigation']);
  await withSitePolicyFixture((req, res) => {
    const url = req.url ?? '';
    requests.push(url);
    const redirect = redirects.get(url);
    const body = docs.get(url);
    const id = url.slice('/responses/'.length);
    if (redirect) return res.writeHead(302, { location: redirect, 'cache-control': 'no-store' }).end();
    if (body) return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(body);
    if (url.startsWith('/responses/') && ids.has(id)) {
      return res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ id }));
    }
    res.writeHead(404).end();
  }, async ({ context, worker, origin }) => {
    const session = 'pw-policy-capture';
    const captureStep = (step: Record<string, unknown>) => broker(worker, 'execute_step', session, { step });
    const navigate = (url: string) => captureStep({ type: 'navigate_to_url', url: origin + url });
    const capture = async () => {
      const reply = await captureStep({
        type: 'execute_javascript', world: 'main', script: 'return params.captured_responses;', captured_responses: true,
      });
      expect(reply, JSON.stringify(reply)).toMatchObject({ success: true });
      return (reply.result.result.responses as Array<{ url: string; json: { id: string }; resource_type: string }>).map(r => ({
        id: r.json.id, path: new URL(r.url).pathname, type: r.resource_type,
      })).sort((a, b) => a.id.localeCompare(b.id));
    };
    const waitForPageReads = async (page: Page | Frame, ids: string[]) => {
      await expect(page.locator('html')).toHaveAttribute('data-responses', JSON.stringify(ids.map(id => ({ id }))));
    };
    const clones = async (page: Page | Frame): Promise<string[]> => JSON.parse((await page.locator('html').getAttribute('data-clones')) || '[]');

    const other = context.pages()[0] ?? await context.newPage();
    expect(await captureStep({
      type: 'capture_responses', backend: 'page', url_pattern: '^' + origin.replaceAll('.', '\\.') + '/responses/',
    })).toMatchObject({ success: true, result: { pending: true, backend: 'page' } });

    // Navigate the other tab while the workflow capture is pending, then the owned tab.
    await other.goto(origin + '/capture/unrelated');
    const nav = await navigate('/capture/start');
    const target = () => context.pages().find(p => p.url() === origin + '/capture/approved');
    await expect.poll(() => Boolean(target())).toBe(true);
    const owned = target()!;
    expect(nav, JSON.stringify(nav)).toMatchObject({ success: true, current_tab_id: expect.any(Number) });
    await expect(owned).toHaveURL(origin + '/capture/approved');
    expect(owned).not.toBe(other);
    await waitForPageReads(other, ['unrelated']);
    await waitForPageReads(owned, ['owned-fetch', 'owned-xhr']);
    const frame = owned.frame({ url: origin + '/capture/frame' });
    expect(frame).not.toBeNull();
    await waitForPageReads(frame!, ['frame']);
    const approved = await capture();
    expect(approved).toEqual([
      { id: 'owned-fetch', path: '/responses/owned-fetch', type: 'Fetch' },
      { id: 'owned-xhr', path: '/responses/owned-xhr', type: 'XHR' },
    ]);
    const unrelatedClones = await clones(other);
    expect(unrelatedClones).toEqual(['/responses/unrelated']);
    expect(await other.locator('html').getAttribute('data-capture-hook')).toBe('true');
    expect(await clones(frame!)).toEqual([]);
    expect(await frame!.locator('html').getAttribute('data-capture-hook')).toBe('false');

    // There is no document or route grant in this backend. Keep this same-origin redirect
    // entirely synthetic and demonstrate that the session still collects its destination.
    expect(await navigate('/capture/escape')).toMatchObject({ success: true, current_tab_id: nav.current_tab_id });
    await expect(owned).toHaveURL(origin + '/capture/outside-scope');
    await waitForPageReads(owned, ['unapproved-redirect']);
    const afterRedirect = await capture();
    expect(afterRedirect).toEqual([...approved, {
      id: 'unapproved-redirect', path: '/responses/unapproved-redirect', type: 'Fetch',
    }]);

    // Session cancellation with a retained tab disarms the active document and drops the
    // session. A fresh document still installs the unconditional early buffer.
    expect(await broker(worker, 'session_close', session, { keep_tab: true }))
      .toMatchObject({ success: true, result: { tab_retained: true, tab_id: nav.current_tab_id } });
    expect(await captureStep({ type: 'capture_responses', stop: true })).toMatchObject({ success: true, result: { stopped: false } });
    const before = await clones(owned);
    await owned.getByRole('button', { name: 'Synthetic read' }).click();
    await expect(owned.locator('html')).toHaveAttribute('data-after', '{"id":"after-cancel"}');
    expect(await clones(owned)).toEqual(before);
    await owned.goto(origin + '/capture/after-cancel');
    await waitForPageReads(owned, ['after-navigation']);
    const postCancelNewDocumentClones = await clones(owned);
    expect(postCancelNewDocumentClones).toEqual(['/responses/after-navigation']);
    for (const url of [...docs.keys(), ...redirects.keys()]) expect(requests).toContain(url);
    console.log('A2 capture scope: DEFER', JSON.stringify({
      approved, afterRedirect, unrelatedClones, frameClones: [], postCancelNewDocumentClones,
      sameDocumentDisarmed: true,
    }));
  });
});

test('only_owned_document_instrumented: no_capture_before_grant and hooks_removed_on_stop', async () => {
  test.skip(process.env.RZN_DOCUMENT_CAPTURE !== '1',
    'requires the unpublished document capture build');
  test.setTimeout(90_000);
  const fixture = (id: string, frame = false) => scopeDocument(id, ['/responses/' + id], frame)
    .replace('</body>', '<main data-guest></main><script>window.fixtureFetch = fetch;</script></body>');
  const documents = new Map([
    ['/capture/approved', fixture('early', true)],
    ['/capture/unrelated', fixture('personal')],
    ['/capture/frame', fixture('frame')],
    ['/capture/outside', fixture('redirect')],
  ]);
  const responses = new Set(['early', 'personal', 'frame', 'redirect', 'approved', 'other', 'after-cancel']);
  await withSitePolicyFixture((req, res) => {
    const path = req.url ?? '';
    if (path === '/escape') return res.writeHead(302, { location: '/capture/outside' }).end();
    if (path === '/responses/bounce') return res.writeHead(302, { location: '/responses/approved' }).end();
    const body = documents.get(path);
    if (body) return res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(body);
    const id = path.slice('/responses/'.length);
    if (path.startsWith('/responses/') && responses.has(id)) {
      return res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ id }));
    }
    res.writeHead(404).end();
  }, async ({ context, worker, origin }) => {
    const sessionId = 'pw-owned-document';
    const config = await worker.evaluate(async () => {
      const g = globalThis as any;
      g.injections = [];
      const execute = chrome.scripting.executeScript.bind(chrome.scripting);
      (chrome.scripting as any).executeScript = (request: any, ...rest: any[]) => {
        g.injections.push({ ...request.target, world: request.world ?? 'ISOLATED' });
        return execute(request, ...rest);
      };
      return {
        manifest: chrome.runtime.getManifest().content_scripts ?? [],
        dynamic: await chrome.scripting.getRegisteredContentScripts(),
        policy: typeof g.__rznDocumentScope?.capture,
      };
    });
    expect(config).toEqual({ manifest: [], dynamic: [], policy: 'function' });
    expect(await broker(worker, 'execute_step', sessionId, {
      step: { type: 'capture_responses', backend: 'page', url_pattern: '/responses/' },
    })).toMatchObject({ success: false, error_code: 'CAPTURE_INCOMPLETE' });

    const other = await context.newPage();
    await other.goto(origin + '/capture/unrelated');
    // Fulfilled in memory. No second fixture socket, real host or DNS resolution.
    await context.route('http://unrelated.invalid/**', route => {
      const doc = new URL(route.request().url()).pathname === '/';
      return route.fulfill({ status: 200, contentType: doc ? 'text/html' : 'application/json',
        body: doc ? fixture('outside') : JSON.stringify({ id: 'outside' }) });
    });
    const outside = await context.newPage();
    await outside.goto('http://unrelated.invalid/');

    // Only the extension registry creates and checks the work tab. Test
    // approval comes from the worker, never from an event sent by the page.
    const grant = await worker.evaluate(async ({ origin, sessionId }) => {
      const { tabs } = (globalThis as any).__rznDocumentScope;
      tabs.open(sessionId, { source: 'local', account: 'guest', workflowHash: 'fixture',
        policy: { site: origin, startPath: '^/capture/approved$', readySelector: 'main',
          guestSelector: '[data-guest]', accountSelector: '[data-user]', accountPath: '^/user/([^/]+)$', challengeSelector: '[data-challenge]', blockedSelector: '[data-blocked]' },
      }, () => false);
      const page = origin + '/capture/approved';
      await tabs.navigate(sessionId, page, 15_000);
      const { tabId, documentId } = await tabs.current(sessionId);
      return { sessionId, tabId, documentId, page, response: origin + '/responses/approved' };
    }, { origin, sessionId });
    const owned = context.pages().find(p => p.url() === grant.page)!;
    expect(owned).toBeDefined();
    const frame = owned.frame({ url: origin + '/capture/frame' })!;
    expect(frame).not.toBeNull();

    const pristine = async (doc: Page | Frame, id: string) => {
      await expect(doc.locator('html')).toHaveAttribute('data-responses', JSON.stringify([{ id }]));
      expect(await doc.evaluate(() => ({
        early: document.documentElement.dataset.captureHook,
        clones: document.documentElement.dataset.clones ?? '[]',
        original: fetch === (window as any).fixtureFetch,
        bridge: !!(window as any).__rznPageBridgeInstalled,
        shadow: !!(window as any).__rznShadowRoots,
      }))).toEqual({ early: 'false', clones: '[]', original: true, bridge: false, shadow: false });
    };
    const request = (doc: Page | Frame, id: string) =>
      doc.evaluate(id => fetch('/responses/' + id).then(r => r.json()), id);
    const armed = () => owned.evaluate(() => fetch !== (window as any).fixtureFetch);
    const start = async () => {
      await worker.evaluate(grant => {
        const g = globalThis as any;
        g.controller = new AbortController();
        g.reading = g.__rznDocumentScope.capture(grant, g.controller.signal);
      }, grant);
      await expect.poll(armed).toBe(true);
    };
    const result = () => worker.evaluate(() => (globalThis as any).reading);
    await pristine(owned, 'early');
    await pristine(other, 'personal');
    await pristine(frame, 'frame');
    await pristine(outside, 'outside');
    expect(await worker.evaluate(grant => (globalThis as any).__rznDocumentScope.capture(
      { ...grant, documentId: 'stale' }, new AbortController().signal), grant)).toEqual({ status: 'incomplete' });
    expect(await armed()).toBe(false);
    await start();
    for (const doc of [frame, other, outside]) {
      await doc.evaluate(grant => window.postMessage({ cmd: 'capture_responses', ...grant }, '*'), grant);
      await request(doc, 'approved');
    }
    await pristine(other, 'personal');
    await pristine(frame, 'frame');
    await pristine(outside, 'outside');
    expect(await request(owned, 'other')).toEqual({ id: 'other' });
    expect(await request(owned, 'bounce')).toEqual({ id: 'approved' });
    await expect(owned.locator('html')).not.toHaveAttribute('data-clones', /./);
    expect(await request(owned, 'approved')).toEqual({ id: 'approved' });
    expect(await result()).toEqual({ status: 'observed', json: { id: 'approved' } });
    expect(await armed()).toBe(false);
    await expect(owned.locator('html')).toHaveAttribute('data-clones', '["/responses/approved"]');

    await start();
    await worker.evaluate(() => (globalThis as any).controller.abort());
    expect(await result()).toEqual({ status: 'incomplete' });
    expect(await armed()).toBe(false);
    expect(await request(owned, 'approved')).toEqual({ id: 'approved' });
    await expect(owned.locator('html')).toHaveAttribute('data-clones', '["/responses/approved"]');

    await start();
    await owned.goto(origin + '/escape');
    expect(await result()).toEqual({ status: 'incomplete' });
    await pristine(owned, 'redirect');
    expect(await worker.evaluate(grant => (globalThis as any).__rznDocumentScope.capture(
      grant, new AbortController().signal), grant)).toEqual({ status: 'incomplete' });
    await request(owned, 'approved');
    await pristine(owned, 'redirect');
    const injections = await worker.evaluate(() => (globalThis as any).injections as any[]);
    expect(injections.some(i => i.world === 'MAIN')).toBe(true);
    for (const injection of injections) {
      expect(injection).toEqual({ tabId: grant.tabId, documentIds: [grant.documentId], world: expect.any(String) });
    }
    console.log('Document capture: post-approval fetch only', JSON.stringify({
      origin, tab: grant.tabId, document: grant.documentId, injections: injections.length,
      personal: 0, frame: 0, unrelatedOrigin: 0, redirect: 0,
    }));
  });
});
