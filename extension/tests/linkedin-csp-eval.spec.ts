import { browserBundle } from './fixtures/browserBundle';
import { wakeBackground } from './fixtures/wake-background';
// Why the LinkedIn workflows set use_cdp_eval (BFL-T-0038; docs/features/extension_runner/README.md,
// "LinkedIn and the debugger"). A fixture page at www.linkedin.com carries the Content-Security-Policy
// LinkedIn sends its signed-in pages (copied from the /feed/ response on 3 Dec 2026: script-src lists
// hashes and hosts, no 'unsafe-eval', no nonce). Every LinkedIn script step is run through the
// extension with the flag off (chrome.scripting in the page's world) and must fail on the policy
// before its first line runs; the same step with the flag on (the debugger's Runtime.evaluate) runs.
//
//   cd extension && bun run build:dev && bun x playwright test tests/linkedin-csp-eval.spec.ts
import { chromium, expect, test, type BrowserContext, type Worker } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { broker, withSitePolicyFixture } from './fixtures/site-policy';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const extensionPath = browserBundle;

// The script-src of LinkedIn's signed-in pages, as served on 3 Dec 2026 (hosts abridged; no
// 'unsafe-eval', no 'nonce-…' and no 'unsafe-inline' were dropped).
const LINKEDIN_SIGNED_IN_CSP =
  "default-src 'none'; base-uri 'self'; connect-src 'self' *.linkedin.com *.licdn.com; " +
  "style-src 'unsafe-inline' static.licdn.com; img-src data: blob: * 'self'; " +
  "script-src 'report-sample' 'sha256-6gLjSWp3GRKZCUFvRX5aGHtECD1wVRgJOJp7r0ZQjV0=' 'sha256-3woF8BZ54TeXM+czaH3aXoaJsVpiamuAKFsXDykAR/Q=' " +
  'static.licdn.com static-exp1.licdn.com static-exp2.licdn.com static-exp3.licdn.com s.c.lnkd.licdn.com static-src.linkedin.com ' +
  "www.linkedin.com/sc/ www.linkedin.com/scds/ www.linkedin.com/sw.js; frame-ancestors 'self'";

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

/** Every LinkedIn script step, with its workflow, step id and whether it sets use_cdp_eval. */
function linkedinScriptSteps() {
  const dir = path.join(repoRoot, 'workflows/linkedin');
  const steps: { workflow: string; id: string; script: string; cdp: boolean }[] = [];
  for (const file of fs.readdirSync(dir).filter((f) => /^linkedin_.*\.json$/.test(f)).sort()) {
    const wf = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const s of wf.steps) {
      if (s.action.kind !== 'execute_javascript') continue;
      steps.push({ workflow: file.replace(/\.json$/, ''), id: s.id, script: s.action.inputs.script, cdp: s.action.inputs.use_cdp_eval === true });
    }
  }
  return steps;
}

test.describe('legacy workflow comparison', () => {
  test.skip(process.env.RZN_WHOLE_JOB_DEMO === '1', 'legacy CDP comparisons are excluded from the isolated policy experiment');

  let userDataDir: string;
  let context: BrowserContext;
  let worker: Worker;

  test.beforeAll(async () => {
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
    await context.route('https://www.linkedin.com/**', (route) =>
      route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': LINKEDIN_SIGNED_IN_CSP },
        body: '<!doctype html><html><head><title>Feed | LinkedIn</title></head><body><main><h1>Fixture</h1></main></body></html>',
      }),
    );
    worker = await wakeBackground(context);
    await expect.poll(() => worker.evaluate(() => typeof (globalThis as any).__rznTestHandleBrokerMessage), { timeout: 10_000 }).toBe('function');
  });

  test.afterAll(async () => {
    await context?.close();
    if (userDataDir) fs.rmSync(userDataDir, {recursive: true, force: true, maxRetries: 3});
  });

  const send = (step: any) =>
    worker.evaluate(
      (step) => (globalThis as any).__rznTestHandleBrokerMessage({ cmd: 'execute_step', payload: { session_id: 'pw-linkedin-csp', step } }),
      step,
    );

  test('LinkedIn script steps fail on the page policy without the debugger and run with it', async () => {
    test.setTimeout(120_000);
    // A tab the extension opens straight on a URL loads before Playwright's routes see it; open a
    // blank tab first so the LinkedIn navigation is served by the fixture, never by linkedin.com.
    expect((await send({ type: 'navigate_to_url', url: 'about:blank' }))?.success).toBe(true);
    const opened = await send({ type: 'navigate_to_url', url: 'https://www.linkedin.com/feed/' });
    expect(opened?.success, JSON.stringify(opened)).toBe(true);

    const steps = linkedinScriptSteps();
    expect(steps.length).toBe(27);
    const errors = new Map<string, string>();
    for (const s of steps) {
      const reply = await send({ type: 'execute_javascript', world: 'main', script: s.script, args: [], timeout_ms: 10_000 });
      const text = JSON.stringify(reply);
      errors.set(`${s.workflow}/${s.id}`, text);
      expect(reply?.success === true && reply?.result?.success !== false, `${s.workflow}/${s.id} ran without the debugger: ${text.slice(0, 300)}`).toBe(false);
      expect(text, `${s.workflow}/${s.id}`).toContain('CSP blocks unsafe-eval and no script[nonce] available on the page');
    }

    // The same kind of step on the debugger path runs: Runtime.evaluate is not bound by the page's policy.
    const viaCdp = await send({ type: 'execute_javascript', world: 'main', script: 'return document.title;', args: [], use_cdp_eval: true });
    expect(JSON.stringify(viaCdp)).toContain('Feed | LinkedIn');
    const viaScripting = await send({ type: 'execute_javascript', world: 'main', script: 'return document.title;', args: [] });
    expect(JSON.stringify(viaScripting)).toContain('CSP blocks unsafe-eval');
  });
});

test('packaged_extraction_strict_policy', async () => {
  test.skip(process.env.RZN_WHOLE_JOB_DEMO !== '1', 'requires the unpublished demo build');
  test.setTimeout(60_000);
  const fixture = `<!doctype html>
    <html><head><title>Feed | LinkedIn policy fixture</title>
    <script>document.documentElement.dataset.inlineScriptRan = 'true';</script></head>
    <body><main><h1>Fixture feed</h1><article>
      <a rel="author" href="/in/fixture/">Fixture Author</a>
      <time datetime="2026-12-03T12:00:00Z">December 3</time>
    </article></main></body></html>`;
  const readFile = new URL('./fixtures/packaged-strict-policy-read.js', import.meta.url);
  await withSitePolicyFixture((req, res) => {
    if (req.url !== '/feed/') return res.writeHead(404).end();
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': LINKEDIN_SIGNED_IN_CSP,
      'cache-control': 'no-store',
    }).end(fixture);
  }, async ({ context, worker, origin }) => {
    const session = 'pw-policy-packaged';
    const opened = await broker(worker, 'execute_step', session, { step: { type: 'navigate_to_url', url: origin + '/feed/' } });
    const target = () => context.pages().find(p => p.url() === origin + '/feed/');
    await expect.poll(() => Boolean(target())).toBe(true);
    const page = target()!;
    expect(opened).toMatchObject({ success: true, current_tab_id: expect.any(Number) });
    await expect(page).toHaveURL(origin + '/feed/');
    const response = await page.reload();
    expect(response?.headers()['content-security-policy']).toBe(LINKEDIN_SIGNED_IN_CSP);
    await expect(page.locator('main > h1')).toHaveText('Fixture feed');
    expect(await page.locator('html').getAttribute('data-inline-script-ran')).toBeNull();

    const dynamic = await broker(worker, 'execute_step', session, {
      step: { type: 'execute_javascript', world: 'main', script: 'return document.title;' },
    });
    expect(dynamic).toMatchObject({
      success: false,
      error_code: 'EVAL_ERROR',
      error_msg: expect.stringContaining('CSP blocks unsafe-eval and no script[nonce] available on the page'),
    });

    const results = await worker.evaluate(async ({ tabId, file }) => {
      return chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: 'MAIN', files: [file] });
    }, { tabId: opened.current_tab_id as number, file: 'packaged-strict-policy-read.js' });
    const fields = {
      title: 'Feed | LinkedIn policy fixture',
      headline: 'Fixture feed',
      author: 'Fixture Author',
      publishedAt: '2026-12-03T12:00:00Z',
    };
    expect(results).toEqual([expect.objectContaining({ frameId: 0, result: fields })]);
    console.log('A1 fixture fields:', JSON.stringify(fields));
  }, readFile);
});
