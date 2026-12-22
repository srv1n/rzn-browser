import { expect, test, type Worker } from '@playwright/test';
import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { canonical } from './fixtures/fake-reddit-fleet';
import { startNativeJobs } from './fixtures/nativeJobs';

type NativeJobs = Awaited<ReturnType<typeof startNativeJobs>>;
const queueKey = 'fleet.queue.v1';
const site = '127.0.0.1';

async function startPageFixture(blocked: string[]) {
  const seen: string[] = [];
  const held = new Map<string, Set<ServerResponse>>();
  const waiting = new Set(blocked);
  const send = (response: ServerResponse, route: string) => response.writeHead(200, {
    'content-type': 'text/html', 'cache-control': 'no-store',
  }).end(`<!doctype html><main><span>${route}</span></main>`);
  const server = createServer((request, response) => {
    const route = /^\/job\/([a-z-]+)$/.exec(request.url ?? '')?.[1];
    if (!route) return response.writeHead(404).end();
    seen.push(route);
    if (!waiting.has(route)) return send(response, route);
    const pending = held.get(route) ?? new Set<ServerResponse>();
    held.set(route, pending);
    pending.add(response);
    response.on('close', () => pending.delete(response));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, site, resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    seen,
    release(route: string) {
      waiting.delete(route);
      for (const response of held.get(route) ?? []) if (!response.destroyed) send(response, route);
      held.delete(route);
    },
    manifest: {
      schema_version: 'rzn.workflow_manifest', id: 'fixture/restart', name: 'Restart fixture', version: '1.0.0',
      system: site, capability: 'fixture.restart',
      runtime: { actor: 'supervisor' },
      params: { properties: { route: { kind: 'string', required: true } } },
      side_effects: [{ class: 'browser_state' }, { class: 'read_only' }],
      steps: [
        { id: 'open', timeout_ms: 90_000, action: {
          kind: 'navigate_to_url', inputs: { url: `http://${site}:${port}/job/{route}`, wait: 'domcontentloaded' },
          side_effects: ['browser_state'],
        } },
        { id: 'read', timeout_ms: 10_000, action: {
          kind: 'extract_structured_data', inputs: { item_selector: 'main', fields: [{ name: 'route', selector: 'span' }] },
          side_effects: ['read_only'],
        } },
      ],
      result: { output_selector: { step_id: 'read', path: '$.result' } },
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

type PageFixture = Awaited<ReturnType<typeof startPageFixture>>;

async function call(fixture: NativeJobs, method: string, params: object) {
  const outcome = await fixture.command(['supervisor', 'call', method, '--app-base', fixture.appBase,
    '--json', '--params', JSON.stringify(params)], { timeoutMs: 8000 });
  if (outcome.code !== 0) throw new Error(`${method} failed (${outcome.code ?? outcome.signal}): ${outcome.stderr}`);
  return JSON.parse(outcome.stdout);
}

const status = (native: NativeJobs, id: string) => call(native, 'job.status', { job_id: id });
const cancel = (native: NativeJobs, id: string) => call(native, 'job.cancel', { job_id: id });

function submit(native: NativeJobs, page: PageFixture, id: string) {
  const { manifest } = page;
  const workflow_hash = createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex');
  return call(native, 'job.submit', {
    browser_target: { browser_instance_id: native.target.browser_instance_id },
    job: { job_id: id, workflow_id: manifest.id, workflow_hash,
      params: { route: id }, options: { deadline_ms: Date.now() + 120_000 }, manifest },
  });
}

async function waitForStatus(native: NativeJobs, id: string, expected: string) {
  await expect.poll(async () => status(native, id), { timeout: 20_000, message: `requester sees ${id} become ${expected}` })
    .toMatchObject({ type: 'job_status_reply', job_id: id, status: expected });
}

async function journal(worker: Worker) {
  return worker.evaluate(async key => (await chrome.storage.session.get(key))[key] as {
    id: string;
    entries: { reply: { job_id: string; status: string }; job?: { manifest?: unknown; workflow_hash: string } }[];
    manifests: Record<string, unknown>;
  }, queueKey);
}

async function workerBootId(native: NativeJobs): Promise<string> {
  const { targets }: { targets: { bridge_id: string; metadata?: { extension_worker_boot_id?: string } }[] } =
    await call(native, 'browser.targets', {});
  const id = targets.find(target => target.bridge_id === native.target.bridge_id)?.metadata?.extension_worker_boot_id;
  if (!id) throw new Error('Native bridge ping did not report an extension worker boot ID');
  return id;
}

async function restartWorker(native: NativeJobs) {
  const old = native.worker;
  const target = native.target;
  const previousBoot = await workerBootId(native);
  // Closing a selected tab makes Chrome select a neighbour, which can be the
  // inactive shared work tab of the resumed job; selecting it ends ownership.
  // Both this page and the fixture's wake page give the selection back.
  const selected = await old.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
  const page = await native.context.newPage();
  try {
    await page.goto(new URL('manifest.json', native.extensionOrigin).href);
    const cdp = await native.context.newCDPSession(page);
    try {
      let version: string | undefined;
      let stopped = false;
      cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
        for (const candidate of versions) {
          if (candidate.scriptURL === old.url() && candidate.runningStatus === 'running') version = candidate.versionId;
          if (candidate.versionId === version && candidate.runningStatus === 'stopped') stopped = true;
        }
      });
      await cdp.send('ServiceWorker.enable');
      await expect.poll(() => version, { timeout: 5000, message: 'find the current extension worker in Chrome' }).toBeTruthy();
      await cdp.send('ServiceWorker.stopWorker', { versionId: version! });
      await expect.poll(() => stopped, { timeout: 10_000, message: 'Chrome stopped the original MV3 worker' }).toBe(true);
    } finally {
      await cdp.detach();
    }
    // An extension event starts the worker on demand after Chrome confirmed the old one stopped.
    await page.evaluate(() => chrome.runtime.sendMessage({ cmd: 'fleet_account', method: 'account.status' }));
  } finally {
    if (selected !== undefined) await page.evaluate(id => chrome.tabs.update(id, { active: true }), selected).catch(() => {});
    await page.close();
  }
  await native.refreshBrowser(target.bridge_id, selected);
  expect(native.target.browser_instance_id).toBe(target.browser_instance_id);
  expect(native.target.bridge_id).not.toBe(target.bridge_id);
  expect(await workerBootId(native)).not.toBe(previousBoot);
}

async function bounceNativePort(native: NativeJobs) {
  const target = native.target;
  const boot = await workerBootId(native);
  const worker = native.worker;
  const state = () => worker.evaluate(() => (globalThis as any).__rznTestGetNativeConnectionState());
  const before = await state();
  expect(before.connected).toBe(true);
  await worker.evaluate(() => (globalThis as any).__rznTestResetNativeConnection());
  await expect.poll(async () => (await state()).connected).toBe(false);
  await worker.evaluate(() => (globalThis as any).reconnectNative());
  await native.refreshBrowser(target.bridge_id);
  expect(native.target.bridge_id).not.toBe(target.bridge_id);
  expect(native.target.browser_instance_id).toBe(target.browser_instance_id);
  expect(await workerBootId(native)).toBe(boot);
  expect((await state()).portEpoch).toBeGreaterThan(before.portEpoch);
}

async function queueThree(native: NativeJobs, page: PageFixture, ids: [string, string, string]) {
  const [running, first, second] = ids;
  expect(await submit(native, page, running)).toMatchObject({ type: 'job_submit_reply', job_id: running });
  await expect.poll(() => page.seen, { timeout: 12_000 }).toEqual([running]);
  expect(await submit(native, page, first)).toMatchObject({ type: 'job_submit_reply', job_id: first, status: 'queued' });
  expect(await submit(native, page, second)).toMatchObject({ type: 'job_submit_reply', job_id: second, status: 'queued' });
  await waitForStatus(native, running, 'running');
  const stored = await journal(native.worker);
  expect(stored.entries.map(({ reply }) => [reply.job_id, reply.status])).toEqual([
    [running, 'running'], [first, 'queued'], [second, 'queued'],
  ]);
  expect(Object.keys(stored.manifests)).toHaveLength(1);
  for (const { job } of stored.entries.filter(({ reply }) => reply.status === 'queued')) {
    expect(job).not.toHaveProperty('manifest');
    expect(stored.manifests[job!.workflow_hash]).toEqual(page.manifest);
  }
  return stored.id;
}

async function expectIdleGate(native: NativeJobs) {
  await expect.poll(() => native.worker.evaluate(async () => {
    const { gate } = (globalThis as any).__rznFleet;
    const stored = await chrome.storage.session.get('fleet.gate');
    return { live: gate.current(), free: gate.available(), stored: stored['fleet.gate'] ?? null };
  }), { timeout: 8000, message: 'no live or persisted gate hold after the queue drains' })
    .toEqual({ live: null, free: true, stored: null });
}

async function expectOutput(native: NativeJobs, route: string) {
  await waitForStatus(native, route, 'succeeded');
  expect(await status(native, route)).toMatchObject({ result: { run_result: { run_id: route, output: [{ route }] } } });
}

test('worker_restart_keeps_queue: queued jobs resume FIFO and the old running job is interrupted', async () => {
  test.setTimeout(100_000);
  const page = await startPageFixture(['blocking', 'queued-first']);
  let native: NativeJobs | undefined;
  try {
    native = await startNativeJobs();
    const id = await queueThree(native, page, ['blocking', 'queued-first', 'queued-second']);
    await restartWorker(native);
    expect((await journal(native.worker)).id).toBe(id);
    await waitForStatus(native, 'blocking', 'interrupted');
    await expect.poll(() => page.seen, { timeout: 12_000 }).toEqual(['blocking', 'queued-first']);
    await waitForStatus(native, 'queued-first', 'running');
    await waitForStatus(native, 'queued-second', 'queued');
    page.release('queued-first');
    await expectOutput(native, 'queued-first');
    await expectOutput(native, 'queued-second');
    expect(page.seen).toEqual(['blocking', 'queued-first', 'queued-second']);
    await expectIdleGate(native);
  } finally {
    try { await native?.close(); } finally { await page.close(); }
  }
});

test('route_survives_restart: status and cancel reach the same queue after another native port connects', async () => {
  test.setTimeout(100_000);
  const page = await startPageFixture(['blocking', 'resume']);
  let native: NativeJobs | undefined;
  try {
    native = await startNativeJobs();
    const id = await queueThree(native, page, ['blocking', 'resume', 'cancelled']);
    await restartWorker(native);
    await waitForStatus(native, 'blocking', 'interrupted');
    await expect.poll(() => page.seen, { timeout: 12_000 }).toEqual(['blocking', 'resume']);
    await waitForStatus(native, 'cancelled', 'queued');
    await bounceNativePort(native);
    expect((await journal(native.worker)).id).toBe(id);
    await waitForStatus(native, 'resume', 'running');
    await waitForStatus(native, 'cancelled', 'queued');
    expect(await cancel(native, 'cancelled')).toMatchObject({ type: 'job_cancel_reply', job_id: 'cancelled', status: 'cancelled' });
    await waitForStatus(native, 'cancelled', 'cancelled');
    page.release('resume');
    await expectOutput(native, 'resume');
    expect(page.seen).toEqual(['blocking', 'resume']);
    await expectIdleGate(native);
  } finally {
    try { await native?.close(); } finally { await page.close(); }
  }
});
