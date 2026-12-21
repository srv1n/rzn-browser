import { browserBundle } from './browserBundle';
import { wakeBackground } from './wake-background';
// Only use this runner with the unpublished whole-job build. The browser cannot resolve
// external hosts, has its own home/profile, and may connect only to the fixture server.
import { chromium, expect, type BrowserContext, type Worker } from '@playwright/test';
import fs from 'node:fs/promises';
import http, { type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const bundle = browserBundle;
const scopedHome = (dir: string) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith('RZN_'))) as Record<string, string>,
  HOME: dir,
  ...(process.platform === 'darwin' ? { CFFIXED_USER_HOME: dir } : {}),
  USERPROFILE: dir,
  XDG_CONFIG_HOME: path.join(dir, '.config'),
  XDG_CACHE_HOME: path.join(dir, '.cache'),
  XDG_DATA_HOME: path.join(dir, '.local/share'),
});

interface Fixture {
  context: BrowserContext;
  worker: Worker;
  origin: string;
}

export function broker(worker: Worker, cmd: string, sessionId: string, payload: Record<string, unknown> = {}) {
  return worker.evaluate(
    message => (globalThis as any).__rznTestHandleBrokerMessage(message),
    { cmd, payload: { session_id: sessionId, ...payload } },
  );
}

export async function withSitePolicyFixture(
  serve: RequestListener,
  run: (fixture: Fixture) => Promise<void>,
  packagedFile?: URL,
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rzn-site-policy-'));
  const server = http.createServer(serve);
  let context: BrowserContext | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = '127.0.0.1:' + (server.address() as AddressInfo).port;
    const origin = 'http://' + address;
    const netLog = path.join(dir, 'network.json');
    let load = bundle;
    if (packagedFile) {
      // Add only the reviewed operation to a private copy. Keep the existing manifest
      // and background code; no production handler, extra permission or page script.
      load = path.join(dir, 'extension');
      await fs.cp(bundle, load, { recursive: true });
      await fs.copyFile(packagedFile, path.join(load, path.basename(packagedFile.pathname)));
    }
    const home = path.join(dir, 'home');
    await fs.mkdir(home);
    context = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
      headless: true,
      channel: 'chromium',
      env: scopedHome(home),
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        `--disable-extensions-except=${load}`,
        `--load-extension=${load}`,
        `--log-net-log=${netLog}`,
        '--host-resolver-rules=EXCLUDE 127.0.0.1, MAP * ~NOTFOUND',
        '--no-proxy-server',
        '--disable-background-networking',
        '--disable-component-update',
      ],
    });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const worker = await wakeBackground(context);
    await expect.poll(async () => worker.evaluate(async () => ({
      bridge: typeof (globalThis as any).__rznTestHandleBrokerMessage,
      consumer: typeof (globalThis as any).__rznTestJob,
      demo: typeof (globalThis as any).__rznWholeJobInvocations,
      updaterDisabled: (globalThis as any).__rznUpdater === null ||
        await (globalThis as any).__rznUpdater?.check() === 'disabled',
    })), { timeout: 10_000, message: 'verify the test bridge, whole-job consumer and disabled updater' })
      .toEqual({ bridge: 'function', consumer: 'function', demo: 'undefined', updaterDisabled: true });
    await worker.evaluate(() => {
      const g = globalThis as any;
      g.__sitePolicyDebuggerAttempts = 0;
      chrome.debugger.attach = (() => {
        g.__sitePolicyDebuggerAttempts++;
        throw new Error('Debugger attachment is disabled in the site-policy fixture');
      }) as typeof chrome.debugger.attach;
    });

    await run({ context, worker, origin });

    expect(await worker.evaluate(() => (globalThis as any).__sitePolicyDebuggerAttempts)).toBe(0);
    await context.close();
    context = undefined;

    const { constants, events } = JSON.parse(await fs.readFile(netLog, 'utf8'));
    const types = constants.logEventTypes;
    expect(types.TCP_CONNECT_ATTEMPT).toBeDefined();
    expect(types.UDP_BYTES_SENT).toBeDefined();
    const sockets = events.filter((e: any) => e.type === types.TCP_CONNECT_ATTEMPT)
      .map((e: any) => e.params?.address).filter(Boolean);
    expect([...new Set(sockets)]).toEqual([address]);
    expect(events.some((e: any) => e.type === types.UDP_BYTES_SENT)).toBe(false);
  } finally {
    try {
      await context?.close();
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
