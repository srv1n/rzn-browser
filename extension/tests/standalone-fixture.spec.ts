import { chromium, expect, test, type BrowserContext } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bundle = fileURLToPath(new URL('../.build/standalone-fixture/dist/chrome/', import.meta.url));

for (const missing of [false, true]) test(missing ? 'standalone reports missing WASM instead of readiness' : 'standalone_ready_without_helper', async () => {
  test.skip(process.env.RZN_STANDALONE_FIXTURE !== '1', 'requires the offline standalone fixture build');

  const manifest = JSON.parse(await fs.readFile(path.join(bundle, 'manifest.json'), 'utf8'));
  expect(manifest.name).toBe('RZN (Standalone Fixture)');
  expect(manifest.permissions.slice().sort()).toEqual(['alarms', 'storage']);
  for (const key of ['key', 'update_url', 'externally_connectable', 'host_permissions',
    'optional_permissions', 'optional_host_permissions', 'content_scripts', 'web_accessible_resources']) {
    expect(manifest[key], key).toBeUndefined();
  }
  expect(manifest.content_security_policy.extension_pages).toContain("connect-src 'self'");
  for (const file of ['contentScript.js', 'pageBridge.js', 'shadow-dom-instrumentation.js', 'rzn-build.json']) {
    await expect(fs.stat(path.join(bundle, file))).rejects.toMatchObject({ code: 'ENOENT' });
  }

  // The server doubles as a deny-only proxy. Direct traffic stays on loopback, and the proxy
  // refuses non-loopback requests without resolving a hostname or forwarding anything.
  const server = createServer((req, res) => {
    if (req.url === '/fixture') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Loopback fixture</h1>');
    } else {
      res.writeHead(403).end();
    }
  });
  server.on('connect', (_req, socket) => socket.destroy());
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rzn-standalone-'));
  let context: BrowserContext | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const endpoint = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const extension = path.join(tmp, 'bundle');
    await fs.cp(bundle, extension, {recursive: true});
    if (missing) await fs.unlink(path.join(extension, 'runner/rzn_runner_bg.wasm'));
    context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
      env: { HOME: tmp, CFFIXED_USER_HOME: tmp, USERPROFILE: tmp, XDG_CONFIG_HOME: path.join(tmp, '.config'), PATH: process.env.PATH || '' },
      channel: 'chromium',
      headless: process.env.RZN_PW_HEADFUL !== '1',
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
        `--proxy-server=http://${endpoint}`, '--host-resolver-rules=EXCLUDE 127.0.0.1, MAP * ~NOTFOUND',
        '--disable-background-networking', '--disable-component-update', '--disable-quic',
      ],
    });
    const browserContext = context;
    const worker = browserContext.serviceWorkers()[0] ?? await browserContext.waitForEvent('serviceworker');
    const workerUrl = new URL(worker.url());
    expect(workerUrl.protocol).toBe('chrome-extension:');
    expect(workerUrl.pathname).toBe('/' + manifest.background.service_worker);

    const dashboardUrl = new URL('dashboard.html#account', workerUrl).href;
    const installedDashboard = () => browserContext.pages().find(page => page.url() === dashboardUrl);
    await expect.poll(() => Boolean(installedDashboard()), { message: 'install opens the Account dashboard' }).toBe(true);
    const dashboard = installedDashboard()!;
    await expect(dashboard.getByRole('heading', { name: 'Standalone mode' })).toBeVisible();
    await expect(dashboard.getByRole('status')).toHaveText(missing ? 'The workflow runner could not start.' : 'Ready for offline checks.');
    await expect(dashboard.getByRole('button', { name: 'Sign in to RZN' })).toHaveCount(0);

    const reported = await dashboard.evaluate(async () => {
      const call = (method: string) => chrome.runtime.sendMessage({ cmd: 'fleet_account', method });
      const credentials = await chrome.storage.local.get(['rzn_fleet_account', 'fleet.updater', 'fleet.selfReload']);
      return {
        helper: await call('account.helper'),
        account: await call('account.status'),
        signIn: await call('account.sign_in'),
        wakeNative: await chrome.runtime.sendMessage({ type: 'RZN_WAKE_NATIVE', resetTerminal: true }),
        grants: await chrome.permissions.getAll(),
        alarmNames: (await chrome.alarms.getAll()).map(alarm => alarm.name),
        stored: Object.keys(credentials),
      };
    });
    expect(reported.helper).toMatchObject({ success: true, result: { connected: false } });
    expect(reported.account).toMatchObject({
      success: true, result: { signed_in: false, machine_signed_in: false, enrolled: false, runner_ready: !missing },
    });
    expect(reported.signIn).toEqual({ success: false, error: 'Only account status is available in this offline fixture' });
    expect(reported.wakeNative).toEqual(reported.signIn);
    expect(reported.grants.origins ?? []).toEqual([]);
    expect(reported.grants.permissions?.slice().sort()).toEqual(['alarms', 'storage']);
    expect(reported.alarmNames.filter(name => name !== 'rzn-fleet-check-in')).toEqual([]);
    expect(reported.stored).toEqual([]);

    const site = await browserContext.newPage();
    await site.goto(`http://${endpoint}/fixture`);
    await expect(site.getByRole('heading', { name: 'Loopback fixture' })).toBeVisible();
    expect(await site.evaluate(() => ({
      pageBridge: '__rznPageBridgeInstalled' in window,
      shadowInstrumentation: '__rznShadowInstrumented' in window,
    }))).toEqual({ pageBridge: false, shadowInstrumentation: false });
  } finally {
    try {
      await context?.close();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }
});
