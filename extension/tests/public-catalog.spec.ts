import { chromium, expect, test, type BrowserContext } from '@playwright/test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wakeBackground } from './fixtures/wake-background';

test('anonymous_delta_only: signed data survives offline restart without replacing a running pin', async () => {
  test.skip(process.env.RZN_WHOLE_JOB_DEMO !== '1', 'isolated fixture build only');
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const spki = [...publicKey.export({format: 'der', type: 'spki'})];
  const files = new Map<string, string>();
  const index = '/public/v1/index.json';
  const digest = (body: string) => createHash('sha256').update(body).digest('hex');
  let tag = '';
  function publish(sequence: number, variant: string) {
    const entries = ['title', 'count'].map(id => {
      const body = JSON.stringify({operation: 'read_' + id, variant: id === 'title' ? variant : 'original'});
      files.set('/public/v1/sha256/' + digest(body), body);
      return {id, digest: digest(body)};
    });
    const payload = JSON.stringify({kind: 'rzn-public-data-v1', sequence, expiresAtMs: Date.now() + 120000,
      minVersion: '0.0.0', entries, revoked: []});
    tag = '"' + digest(payload) + '"';
    files.set(index, JSON.stringify({payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64')}));
    return entries[0].digest;
  }
  const calls: {status: number; bytes: number; anonymous: boolean}[] = [];
  const server = createServer((req, res) => {
    const same = req.url === index && req.headers['if-none-match'] === tag;
    const body = same ? '' : files.get(req.url || '');
    const status = body === undefined ? 404 : same ? 304 : 200;
    calls.push({status, bytes: Buffer.byteLength(body ?? ''), anonymous: req.method === 'GET' &&
      !Object.keys(req.headers).some(k => /cookie|authorization|rzn|device|account|referer/i.test(k))});
    res.writeHead(status, {'Content-Type': 'application/json'}).end(body);
  });
  const tmp = await mkdtemp(path.join(tmpdir(), 'rzn-public-'));
  const bundle = fileURLToPath(new URL('../dist/chrome/', import.meta.url));
  let browser: BrowserContext | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as {port: number}).port;
    const start = async () => {
      browser = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
        env: {HOME: tmp, CFFIXED_USER_HOME: tmp, XDG_CONFIG_HOME: tmp, PATH: process.env.PATH || ''},
        headless: true, channel: 'chromium', args: ['--load-extension=' + bundle, '--disable-extensions-except=' + bundle,
          '--host-resolver-rules=EXCLUDE 127.0.0.1, MAP * ~NOTFOUND', '--disable-background-networking',
          '--no-proxy-server', '--disable-component-update'],
      });
      const worker = await wakeBackground(browser);
      await worker.evaluate(async ({port, spki}) => {
        const g = globalThis as any;
        g.catalog = await g.__rznFixtureCatalog(port, spki);
      }, {port, spki});
      return worker;
    };
    const worker = await start();
    const refresh = () => worker.evaluate(() => (globalThis as any).catalog.refresh());
    const first = publish(1, 'original');
    expect(await refresh()).toEqual({sequence: 1, downloaded: 2});
    const running = await worker.evaluate(async () => {
      const g = globalThis as any;
      g.running = await g.catalog.pin('title');
      // Pause an approved operation at the input boundary while the index changes.
      // No strings from the catalog become code or selectors.
      const sample = new Promise<{original: string; repair: string}>(resolve => { g.release = resolve; });
      g.runTitle = async (selection: typeof g.running) => {
        if (selection.operation !== 'read_title') throw new Error('unsupported operation');
        const row = await sample;
        return selection.variant === 'original' ? row.original : row.repair;
      };
      g.inFlight = g.runTitle(g.running);
      return g.running;
    });
    expect(running.digest).toBe(first);
    expect(await refresh()).toEqual({sequence: 1, downloaded: 0});
    const repaired = publish(2, 'repair');
    expect(await refresh()).toEqual({sequence: 2, downloaded: 1});
    const pins = await worker.evaluate(async () => {
      const g = globalThis as any;
      return {running: g.running, active: await g.catalog.pin('title')};
    });
    expect(pins.running).toEqual(running);
    expect(pins.active).toMatchObject({digest: repaired, variant: 'repair', extensionVersion: running.extensionVersion});
    const outputs = await worker.evaluate(async () => {
      const g = globalThis as any;
      g.release({original: 'Original title', repair: 'Repaired title'});
      return [await g.inFlight, await g.runTitle(await g.catalog.pin('title'))];
    });
    expect(outputs).toEqual(['Original title', 'Repaired title']);
    const corrupt = publish(3, 'original');
    files.set('/public/v1/sha256/' + corrupt, 'damaged');
    await expect(refresh()).rejects.toThrow(/damaged catalog data/);
    expect(calls.map(c => c.status)).toEqual([200,200,200,304,200,200,200,200]);
    expect(calls.every(c => c.anonymous)).toBe(true);
    await browser!.close();
    server.close();
    const restarted = await start();
    expect(await restarted.evaluate(() => (globalThis as any).catalog.pin('title'))).toEqual(pins.active);
    console.log('Catalog proof', JSON.stringify({pins, calls, offlineRestart: true}));
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
    await rm(tmp, {recursive: true, force: true, maxRetries: 3});
  }
});
