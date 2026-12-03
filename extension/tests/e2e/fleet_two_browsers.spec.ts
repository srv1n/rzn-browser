// Own-accounts fleet pilot, live (backend docs/plans/browser-fleet/spec.md 14.3-14.6; BFL-T-0027..0030):
// one supervisor, two headless Chromium profiles A and B with the extension. A signs in, B is added
// with the machine's session, each is its own device with its own check-ins and typed site accounts,
// and the server routes jobs to a device, an account tag or a site tag. A job whose browser closes
// mid-run goes back to the queue without spending an attempt and runs when the browser is back; a
// job whose supervisor dies is taken back after the device goes silent.
//
//   RZN_E2E_FLEET=1 RZN_E2E_SERVER=https://build1-api.rzn.ai RZN_E2E_EMAIL=smoke@example.com \
//   RZN_E2E_CTL=/path/ctl bun x playwright test tests/e2e/fleet_two_browsers.spec.ts
//
// The server-side half is `scripts/fleet_pilot_driver.py run`, which reads the emailed code and
// submits and watches the jobs. They exchange marker files in RZN_E2E_CTL:
//   test -> driver: otp-requested, enrolled.json, slow-<key>.json, b-closed.json, b-reopened.json,
//                   supervisor-killed.json, supervisor-restarted.json, signed-out.json
//   driver -> test: otp, arm-close-b, reopen-b, arm-kill, restart-supervisor, finish
// The jobs run `_smoke/fleet-item` against this test's own page server (127.0.0.1:18766): `/post`
// answers at once; `/slow?k=<key>` holds its first request until the test acts on it. No token is
// written to RZN_E2E_CTL. Never run against a browser profile of a person.
import { chromium, test, expect, type BrowserContext, type Page } from '@playwright/test';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const extensionDir = path.resolve(__dirname, '../../dist/chromium');
const enabled = process.env.RZN_E2E_FLEET === '1';
const server = process.env.RZN_E2E_SERVER || '';
const email = process.env.RZN_E2E_EMAIL || '';
const ctl = process.env.RZN_E2E_CTL || '';
const PAGE_PORT = 18766;
const ACCOUNTS: Record<'a' | 'b', [string, string][]> = { a: [['x', 'pilot_a']], b: [['x', 'pilot_b'], ['reddit', 'pilot_r']] };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function binary(name: 'rzn-browser' | 'rzn-native-host'): string {
  const env = name === 'rzn-browser' ? process.env.RZN_BROWSER_BIN : process.env.RZN_NATIVE_HOST_BIN;
  return env || path.join(repoRoot, 'target/debug', name);
}

// The user workflow directory is a copy: after each catalog pull the supervisor moves a user
// workflow identical to the fleet version to its trash, which must not touch the checkout.
function envFor(home: string, appBase: string, workflows: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'),
    RZN_APP_BASE_DIR: appBase, RZN_SUPERVISOR_APP_BASE: appBase, RZN_WORKFLOWS_DIR: workflows,
    RZN_FLEET_CONFIG_PATH: path.join(appBase, 'fleet_config.json'),
  };
  for (const key of ['RZN_LOCAL_RUNTIME_SOCKET_PATH', 'RZN_SUPERVISOR_SOCKET_PATH', 'RZN_LOCAL_RUNTIME_TOKEN_PATH', 'RZN_SUPERVISOR_TOKEN_PATH']) delete env[key];
  return env;
}

async function cli(env: NodeJS.ProcessEnv, args: string[]): Promise<any> {
  const { stdout } = await execFileAsync(binary('rzn-browser'), args, { cwd: repoRoot, env, timeout: 60_000 });
  return JSON.parse(stdout);
}

const call = (env: NodeJS.ProcessEnv, appBase: string, method: string, params: object = {}) =>
  cli(env, ['supervisor', 'call', '--app-base', appBase, '--json', method, '--params', JSON.stringify(params)]);

async function launch(profile: string, env: NodeJS.ProcessEnv): Promise<BrowserContext> {
  return await chromium.launchPersistentContext(profile, {
    headless: process.env.RZN_PW_HEADFUL !== '1', channel: 'chromium', env,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
  });
}

async function extensionId(context: BrowserContext): Promise<string> {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 10_000 }));
  return new URL(worker.url()).host;
}

async function waitFor<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, ms = 30_000, every = 250): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await sleep(every);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const mark = (name: string, value: unknown) => fs.writeFileSync(path.join(ctl, name), JSON.stringify(value, null, 2));
const marker = (name: string) => () => (fs.existsSync(path.join(ctl, name)) ? fs.readFileSync(path.join(ctl, name), 'utf8').trim() : undefined);

/** `/post` answers at once; the first `/slow?k=<key>` waits until `release(key)` (or 60 s), later ones answer at once. */
function pageServer() {
  const held = new Map<string, () => void>();
  const seen = new Set<string>();
  const hits: { key: string; at_ms: number }[] = [];
  const post = '<!doctype html><title>fleet pilot</title><article id="post" data-key="smoke:post:1">A post the fleet canary knows.</article>';
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${PAGE_PORT}`);
    const answer = () => { if (!res.writableEnded) { res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }); res.end(post); } };
    if (url.pathname === '/post') return answer();
    if (url.pathname !== '/slow') { res.writeHead(404); res.end(); return; }
    const key = url.searchParams.get('k') || '';
    hits.push({ key, at_ms: Date.now() });
    if (seen.has(key)) return answer();
    seen.add(key);
    mark(`slow-${key}.json`, { key, at_ms: Date.now() });
    const timer = setTimeout(answer, 60_000);
    held.set(key, () => { clearTimeout(timer); answer(); });
  });
  return {
    listen: () => new Promise<void>((resolve) => srv.listen(PAGE_PORT, '127.0.0.1', resolve)),
    hit: (key: string) => hits.find((h) => h.key === key),
    release: (key: string) => held.get(key)?.(),
    hits,
    close: () => { for (const r of held.values()) r(); srv.close(); },
  };
}

async function browserId(context: BrowserContext, id: string): Promise<{ page: Page; browser: string }> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${id}/dashboard.html#account`);
  const browser = await waitFor('the browser instance id', async () =>
    (await page.evaluate(async () => (await chrome.storage.local.get('rzn_browser_instance_id')).rzn_browser_instance_id)) || undefined, 30_000, 500);
  return { page, browser };
}

test.describe('fleet pilot: two browsers, own accounts', () => {
  test.skip(!enabled, 'set RZN_E2E_FLEET=1 and the RZN_E2E_* variables (needs target/debug binaries and dist/chromium)');

  test('each browser is a device with its own accounts; jobs route to it and come back when it goes', async () => {
    test.setTimeout(3_600_000);
    fs.mkdirSync(ctl, { recursive: true });
    const root = await fs.promises.mkdtemp('/tmp/rzn-fleet-pilot-');
    const home = path.join(root, 'home');
    const appBase = path.join(root, 'app-base');
    await fs.promises.mkdir(appBase, { recursive: true });
    const workflows = path.join(root, 'workflows');
    await fs.promises.cp(path.join(repoRoot, 'workflows'), workflows, { recursive: true });
    const env = envFor(home, appBase, workflows);
    const pages = pageServer();
    await pages.listen();

    const first = await launch(path.join(root, 'profile-first'), env);
    const id = await extensionId(first);
    await first.close();
    expect(id).toBe('bogjdnehdficgkhklinmnbgiiofbamji');
    const installed = await cli(env, ['native-host', 'install', '--browser', 'chromium', '--extension-origin', `chrome-extension://${id}/`,
      '--native-host-path', binary('rzn-native-host'), '--json']);
    const manifest = installed.reports?.[0]?.manifest_path;
    const profiles = { a: path.join(root, 'profile-a'), b: path.join(root, 'profile-b') };
    for (const profile of Object.values(profiles)) {
      await fs.promises.mkdir(path.join(profile, 'NativeMessagingHosts'), { recursive: true });
      await fs.promises.copyFile(manifest, path.join(profile, 'NativeMessagingHosts', path.basename(manifest)));
    }
    const supervisorLog = path.join(root, 'supervisor.log');
    const startSupervisor = (): ChildProcess => {
      const log = fs.openSync(supervisorLog, 'a');
      return spawn(binary('rzn-browser'), ['supervisor', 'serve', '--app-base', appBase], {
        cwd: repoRoot, env: { ...env, RUST_LOG: env.RUST_LOG || 'info' }, stdio: ['ignore', log, log],
      });
    };
    let supervisor = startSupervisor();
    const contexts: Partial<Record<'a' | 'b', BrowserContext>> = {};
    // Headless Chromium quits when a window the extension opened closes (even with other windows
    // open; tests/e2e/live/headless_window_close.mjs, also with a bare extension), and every fleet
    // run closes its own window. A browser that quits on its own is started again on the same
    // profile (same browser instance id), as a person reopens theirs; each restart is recorded.
    // Only the close this test makes on purpose (B, mid-run) is not undone.
    const relaunches: { browser: string; at_ms: number }[] = [];
    const closing = new Set<string>();
    const open = async (key: 'a' | 'b'): Promise<BrowserContext> => {
      const context = await launch(profiles[key], env);
      contexts[key] = context;
      context.on('close', () => {
        if (contexts[key] !== context) return;
        contexts[key] = undefined;
        if (closing.has(key) || closing.has('all')) return;
        relaunches.push({ browser: key.toUpperCase(), at_ms: Date.now() });
        mark('relaunches.json', relaunches);
        void open(key).catch((error) => console.error(`relaunch ${key} failed`, error));
      });
      return context;
    };
    const targets = async (): Promise<string[]> => {
      const listed = await call(env, appBase, 'browser.targets').catch(() => null);
      return [...JSON.stringify(listed?.targets ?? []).matchAll(/"browser_instance_id":"([0-9a-f-]{36})"/g)].map((m) => m[1]);
    };
    try {
      await sleep(750);
      const a = await browserId(await open('a'), id);
      const b = await browserId(await open('b'), id);
      expect(a.browser).not.toBe(b.browser);
      await waitFor('both browsers at the supervisor', async () => {
        const ids = await targets();
        return ids.includes(a.browser) && ids.includes(b.browser) ? true : undefined;
      }, 90_000, 500).catch(async (error) => {
        mark('targets-debug.json', { a: a.browser, b: b.browser, targets: await call(env, appBase, 'browser.targets').catch((e) => String(e)) });
        throw error;
      });
      const ofA = { browser_instance_id: a.browser };
      const ofB = { browser_instance_id: b.browser };

      // A signs in through the server's own page (the emailed code comes from the driver).
      const saved = await a.page.evaluate(async (patch) => await chrome.runtime.sendMessage({
        cmd: 'supervisor_rpc', payload: { method: 'settings.set', params: { patch } },
      }), { server_url: server });
      expect(saved?.result?.server_url).toBe(server);
      await a.page.reload();
      await expect(a.page.locator('[data-sign-in]')).toHaveText('Sign in to RZN', { timeout: 30_000 });
      const opened = contexts.a!.waitForEvent('page');
      await a.page.locator('[data-sign-in]').click();
      const signin = await opened;
      await signin.waitForLoadState('domcontentloaded');
      expect(signin.url()).toContain('client_id=rzn-browser');
      await signin.locator('input[name=email]').fill(email);
      await signin.locator('button').click();
      await signin.locator('input[name=otp]').waitFor({ timeout: 30_000 });
      mark('otp-requested', { at_ms: Date.now() });
      const otp = await waitFor('the emailed code from the driver', marker('otp'), 180_000, 500);
      await signin.locator('input[name=otp]').fill(otp);
      await signin.locator('button').click();
      await waitFor('the sign-in tab to close', () => (signin.isClosed() ? true : undefined), 60_000);
      const statusA = await waitFor('A signed in', async () => {
        const s = await call(env, appBase, 'account.status', ofA).catch(() => null);
        return s?.signed_in ? s : undefined;
      }, 60_000, 500);

      // B: the machine is signed in, so B's Account page offers "Add this browser" (account.add_browser).
      await b.page.reload();
      await expect(b.page.locator('[data-add-browser]')).toBeVisible({ timeout: 30_000 });
      await b.page.locator('[data-add-browser]').click();
      const statusB = await waitFor('B added', async () => {
        const s = await call(env, appBase, 'account.status', ofB).catch(() => null);
        return s?.signed_in ? s : undefined;
      }, 60_000, 500);
      expect(statusB.device_id).not.toBe(statusA.device_id);
      expect(statusB.user_id).toBe(statusA.user_id);
      const polling = async (of: object) => waitFor('a check-in', async () => {
        const s = await call(env, appBase, 'fleet.status', of);
        return s.state === 'polling' && s.last_poll_ms ? s : undefined;
      }, 180_000, 1_000);
      await polling(ofA);
      await polling(ofB);

      // Each loop reads every pilot site's account once at start (whoami); a headless profile is
      // signed in nowhere, so a typed account must come after those reads or one clears it.
      const whoamis = (browser: string) => fs.readFileSync(supervisorLog, 'utf8').split('\n')
        .filter((l) => l.includes('fleet: whoami') && l.includes(browser));
      await waitFor('whoami of every site in both browsers', () =>
        (whoamis(a.browser).length >= 3 && whoamis(b.browser).length >= 3 ? true : undefined), 600_000, 2_000);

      // Typed accounts on each browser's Account page.
      for (const [key, page] of [['a', a.page], ['b', b.page]] as const) {
        await page.reload();
        for (const [system, account] of ACCOUNTS[key]) {
          await page.locator(`[data-site-input="${system}"]`).fill(account);
          await page.locator(`[data-site-save="${system}"]`).click();
          await expect(page.locator('main')).toContainText(`${account} · You typed this`, { timeout: 30_000 });
        }
        await page.screenshot({ path: path.join(ctl, `account-${key}.png`), fullPage: true });
      }
      const fleetA = await call(env, appBase, 'fleet.status', ofA);
      const fleetB = await call(env, appBase, 'fleet.status', ofB);
      const accountA = await call(env, appBase, 'account.status', ofA);
      const accountB = await call(env, appBase, 'account.status', ofB);
      const fleetAll = await call(env, appBase, 'fleet.status');
      mark('enrolled.json', {
        a: { browser: a.browser, device_id: statusA.device_id, account: accountA, fleet: fleetA },
        b: { browser: b.browser, device_id: statusB.device_id, account: accountB, fleet: fleetB },
        fleet_no_browser_named: fleetAll, user_id: statusA.user_id, page_server: `http://127.0.0.1:${PAGE_PORT}`,
      });

      // Give-back: when the driver's slow job to B reaches B's page, close B mid-run; reopen on cue.
      await waitFor('the driver to arm the browser close', marker('arm-close-b'), 1_200_000, 1_000);
      await waitFor('the slow job in B', () => pages.hit('giveback'), 600_000, 200);
      const bLoopBefore = await call(env, appBase, 'fleet.status', ofB);
      closing.add('b');
      await contexts.b?.close();
      const afterClose = await waitFor('B gone from the supervisor', async () => ((await targets()).includes(b.browser) ? undefined : true), 60_000, 250);
      mark('b-closed.json', { at_ms: Date.now(), slow_hit: pages.hit('giveback'), b_fleet_before: bLoopBefore, gone: afterClose });
      await waitFor('the job to be back in the queue', async () => {
        const s = await call(env, appBase, 'fleet.status', ofB);
        return s.state !== 'running' ? s : undefined;
      }, 120_000, 500).then((s) => mark('b-fleet-after-close.json', s));
      await waitFor('the driver to reopen B', marker('reopen-b'), 900_000, 1_000);
      closing.delete('b');
      const reopened = await browserId(await open('b'), id);
      expect(reopened.browser).toBe(b.browser);
      await waitFor('B back at the supervisor', async () => ((await targets()).includes(b.browser) ? true : undefined), 90_000, 500);
      mark('b-reopened.json', { at_ms: Date.now(), browser: reopened.browser });

      // Supervisor gone: when the driver's slow job to A reaches A's page, kill the supervisor.
      await waitFor('the driver to arm the kill', marker('arm-kill'), 1_200_000, 1_000);
      await waitFor('the slow job in A', () => pages.hit('kill'), 600_000, 200);
      supervisor.kill('SIGKILL');
      mark('supervisor-killed.json', { at_ms: Date.now(), slow_hit: pages.hit('kill'), pid: supervisor.pid });
      pages.release('kill');
      await waitFor('the driver to restart the supervisor', marker('restart-supervisor'), 900_000, 1_000);
      supervisor = startSupervisor();
      await waitFor('both browsers back at the supervisor', async () => {
        const ids = await targets();
        return ids.includes(a.browser) && ids.includes(b.browser) ? true : undefined;
      }, 180_000, 1_000);
      mark('supervisor-restarted.json', { at_ms: Date.now(), pid: supervisor.pid, fleet: await call(env, appBase, 'fleet.status') });

      // Done: sign out of this computer, which revokes both devices.
      await waitFor('the driver to finish', marker('finish'), 1_200_000, 1_000);
      const out = await call(env, appBase, 'account.sign_out', { ...ofA, machine: true });
      mark('signed-out.json', { at_ms: Date.now(), answer: out, page_hits: pages.hits, relaunches });
    } finally {
      closing.add('all');
      for (const context of Object.values(contexts)) await context?.close().catch(() => undefined);
      supervisor.kill('SIGTERM');
      pages.close();
      await fs.promises.copyFile(supervisorLog, path.join(ctl, 'supervisor.log')).catch(() => undefined);
      console.log('logs in', root);
    }
  });
});
