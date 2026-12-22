import { expect, test, type Worker } from '@playwright/test';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { canonical } from './fixtures/fake-reddit-fleet';
import { startNativeJobs } from './fixtures/nativeJobs';

test.skip(process.env.RZN_OFFLINE_FIXTURE === '1', 'requires the production extension with the test bridge');

type NativeJobs = Awaited<ReturnType<typeof startNativeJobs>>;
const parkedKey = 'rzn_owned_work_tabs_v1';
const tokenKey = '__rzn_owned_work_tab_v1';
const maxIdle = 3;

// Ordinary jobs run in a shared window and close their tab when they finish.
// Only a manifest with a request_user_intervention step runs in a dedicated
// window whose clean tab is parked for reuse, so the parking tests opt in.
async function startSite(system: string, sampleTimers = false, parks = false) {
  const hits: string[] = [];
  const held = new Set<ServerResponse>();
  let samples: { visibility: string; intervals: number[] } | undefined;
  const html = (work: boolean) => `<!doctype html><main><span>${system}</span></main>${sampleTimers && work ? `<script>
    fetch('/hold').then(() => {
      const ready = document.createElement('div');
      ready.id = 'released'; document.body.append(ready);
    });
    const intervals = [];
    let previous = performance.now();
    function tick() {
      const now = performance.now();
      intervals.push(now - previous); previous = now;
      if (intervals.length < 7) setTimeout(tick, 70);
      else fetch('/sample', { method: 'POST', body: JSON.stringify({ visibility: document.visibilityState, intervals }) });
    }
    setTimeout(tick, 70);
  </script>` : ''}`;
  const server = createServer((request, response) => {
    if (request.url === '/hold' && sampleTimers) {
      held.add(response);
      response.on('close', () => held.delete(response));
    } else if (request.url === '/sample' && request.method === 'POST' && sampleTimers) {
      let raw = '';
      request.setEncoding('utf8').on('data', part => { raw += part; });
      request.on('end', () => {
        try { samples = JSON.parse(raw); response.writeHead(204).end(); }
        catch { response.writeHead(400).end(); }
      });
    } else if (request.url === '/work' || request.url === '/personal') {
      hits.push(request.url);
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html(request.url === '/work'));
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const step = (id: string, kind: string, inputs: object, sideEffect: string) => ({
    id, timeout_ms: 15_000, action: { kind, inputs, side_effects: [sideEffect] },
  });
  const manifest = {
    schema_version: 'rzn.workflow_manifest', id: `${system}/read`, name: `${system} tab fixture`, version: '1.0.0',
    system, capability: `${system}.read`, runtime: { actor: 'supervisor' },
    params: { properties: { url: { kind: 'string', required: true } }, additional_params: false },
    side_effects: [{ class: 'browser_state' }, { class: 'read_only' }],
    steps: [
      step('open', 'navigate_to_url', { url: '{url}', wait: 'domcontentloaded' }, 'browser_state'),
      ...(sampleTimers ? [step('wait', 'wait_for_element', { selector: '#released', timeout_ms: 15_000 }, 'read_only')] : []),
      step('read', 'extract_structured_data', { item_selector: 'main', fields: [{ name: 'system', selector: 'span' }] }, 'read_only'),
      ...(parks ? [step('continue', 'request_user_intervention', { approval_mode: 'auto_continue', message: 'Fixture approval policy' }, 'browser_state')] : []),
    ],
    result: { output_selector: { step_id: 'read', path: '$.result' } },
  };
  return {
    system, manifest, url: `${origin}/work`, personal: `${origin}/personal`, hits,
    get waiting() { return held.size > 0; }, get samples() { return samples; },
    release() { for (const response of held) response.writeHead(204).end(); held.clear(); },
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

type Site = Awaited<ReturnType<typeof startSite>>;

async function call(native: NativeJobs, method: string, params: object) {
  const result = await native.command(['supervisor', 'call', method, '--app-base', native.appBase,
    '--json', '--params', JSON.stringify(params)], { timeoutMs: 8000 });
  expect(result.code, `${method}: ${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout);
}

async function submitReply(native: NativeJobs, site: Site, id: string) {
  const { manifest } = site;
  const workflow_hash = createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex');
  return call(native, 'job.submit', {
    browser_target: { browser_instance_id: native.target.browser_instance_id },
    job: { job_id: id, workflow_id: manifest.id, workflow_hash, params: { url: site.url },
      options: { deadline_ms: Date.now() + 35_000, snapshot: 'none' }, manifest },
  });
}

async function submit(native: NativeJobs, site: Site, id: string) {
  const reply = await submitReply(native, site, id);
  expect(reply, [reply.code ?? reply.error_code, reply.message].filter(Boolean).join(': ')).toMatchObject({ type: 'job_submit_reply', job_id: id });
}

async function waitForOutput(native: NativeJobs, site: Site, id: string) {
  await expect.poll(async () => {
    const reply = await call(native, 'job.status', { job_id: id });
    if (reply.type === 'job_error' || ['failed', 'expired', 'interrupted', 'cancelled'].includes(reply.status)) {
      throw new Error(`Job ${id} ended before the expected output: ${JSON.stringify(reply)}`);
    }
    return reply;
  }, { timeout: 22_000, message: `real native job ${id} succeeds` }).toMatchObject({
    type: 'job_status_reply', job_id: id, status: 'succeeded',
    result: { run_result: { run_id: id, output: [{ system: site.system }] } },
  });
}

async function tabs(worker: Worker) {
  return worker.evaluate(async () => (await chrome.windows.getAll({ populate: true })).flatMap(window =>
    (window.tabs ?? []).map(tab => ({ id: tab.id!, windowId: window.id!, url: tab.url, active: tab.active,
      focused: window.focused, minimized: window.state === 'minimized' })),
  ));
}

async function selectPersonal(native: NativeJobs, url: string) {
  const page = native.context.pages()[0] ?? await native.context.newPage();
  await page.goto(url);
  const initial = (await tabs(native.worker)).find(tab => tab.url === url);
  expect(initial, 'locate the personal fixture tab').toBeDefined();
  const { id, windowId } = initial!;
  // The native fixture wakes the worker from an extension page. Picking the
  // first Playwright page does not guarantee that Chrome selected that tab.
  await native.worker.evaluate(async ({ id, windowId }) => {
    if (!(await chrome.windows.get(windowId)).focused) await chrome.windows.update(windowId, { focused: true });
    await chrome.tabs.update(id, { active: true });
  }, { id, windowId });
  const state = async () => (await tabs(native.worker)).find(tab => tab.id === id);
  await expect.poll(state, { message: 'the personal tab is selected in its focused window before submitting a job' })
    .toMatchObject({ active: true, focused: true });
  return { page, state: (await state())! };
}

async function parked(worker: Worker) {
  return worker.evaluate(async key => {
    const rows = ((await chrome.storage.session.get(key))[key] ?? []) as
      Array<{ id: number; windowId: number; documentId: string; url: string; token: string }>;
    return rows.map(({ id, windowId, documentId, url, token }) => ({ id, windowId, documentId, url, token }));
  }, parkedKey);
}

async function restartWorker(native: NativeJobs) {
  const workerUrl = native.worker.url();
  const before = native.target;
  const control = await native.context.newPage();
  try {
    await control.goto(new URL('manifest.json', native.extensionOrigin).href);
    const cdp = await native.context.newCDPSession(control);
    try {
      let version: string | undefined;
      let stopped = false;
      cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
        for (const entry of versions) {
          if (entry.scriptURL === workerUrl && entry.runningStatus === 'running') version = entry.versionId;
          if (version && entry.versionId === version && entry.runningStatus === 'stopped') stopped = true;
        }
      });
      await cdp.send('ServiceWorker.enable');
      await expect.poll(() => version, { timeout: 5000, message: 'locate the live MV3 worker' }).toBeTruthy();
      await cdp.send('ServiceWorker.stopWorker', { versionId: version! });
      await expect.poll(() => stopped, { timeout: 10_000, message: 'Chrome stopped the old worker' }).toBe(true);
    } finally {
      await cdp.detach();
    }
    await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'fleet_account', method: 'account.status' }));
  } finally {
    await control.close();
  }
  await native.refreshBrowser(before.bridge_id);
  expect(native.target.browser_instance_id).toBe(before.browser_instance_id);
  expect(native.target.bridge_id).not.toBe(before.bridge_id);
}

test('a loading subframe does not revoke the unchanged main work document', async () => {
  const site = await startSite('tab-frame-fixture', true);
  let native: NativeJobs | undefined;
  try {
    const browser = native = await startNativeJobs();
    const { state: home } = await selectPersonal(browser, site.personal);
    await submit(browser, site, 'frame-work');
    await expect.poll(() => site.waiting && !!site.samples, {timeout: 12000}).toBe(true);
    const work = browser.context.pages().find(p => p.url() === site.url)!;
    await work.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.src = '/hold';
      document.body.append(frame);
    });
    await expect.poll(() => browser.worker.evaluate(async url =>
      (await chrome.tabs.query({})).find(t => t.url === url)?.status, site.url)).toBe('loading');
    await work.evaluate(() => {
      const ready = document.createElement('div');
      ready.id = 'released';
      document.body.append(ready);
    });
    await waitForOutput(browser, site, 'frame-work');
    expect((await tabs(browser.worker)).find(t => t.id === home.id)).toEqual(home);
  } finally {
    site.release();
    try { await native?.close(); } finally { await site.close(); }
  }
});

test('shared_work_tab: timers progress in an inactive tab and cleanup leaves the selected tab alone', async () => {
  test.setTimeout(100_000);
  const site = await startSite('tab-timer-fixture', true);
  let native: NativeJobs | undefined;
  try {
    const browser = native = await startNativeJobs({ normalBackgroundScheduling: true });
    const { page: personal, state: home } = await selectPersonal(browser, site.personal);
    const cdp = await browser.context.newCDPSession(personal);
    try {
      const { arguments: flags } = await cdp.send('Browser.getBrowserCommandLine');
      expect(flags.filter(flag => /^--disable-(background-timer-throttling|backgrounding-occluded-windows|renderer-backgrounding)$/.test(flag))).toEqual([]);
    } finally {
      await cdp.detach();
    }
    await browser.worker.evaluate(() => {
      const activations: number[] = [];
      (globalThis as any).__ownedActivations = activations;
      chrome.tabs.onActivated.addListener(({tabId}) => activations.push(tabId));
      const focus: number[] = [];
      (globalThis as any).__ownedTabsTestFocus = focus;
      chrome.windows.onFocusChanged.addListener(id => focus.push(id));
    });
    await submit(browser, site, 'timer-work');
    await expect.poll(() => site.waiting, { timeout: 12_000 }).toBe(true);
    expect(await call(browser, 'job.status', { job_id: 'timer-work' })).toMatchObject({ status: 'running' });
    const active = await tabs(browser.worker);
    const owned = active.find(tab => tab.url === site.url)!;
    expect(owned).toMatchObject({ active: false, focused: true, minimized: false });
    expect(owned.windowId).toBe(home.windowId);
    expect(active.find(tab => tab.id === home.id)).toEqual(home);
    await expect.poll(() => site.samples, { timeout: 10_000 }).toMatchObject({ visibility: expect.stringMatching(/^(visible|hidden)$/), intervals: expect.any(Array) });
    const intervals = [...site.samples!.intervals].sort((a, b) => a - b);
    expect(intervals).toHaveLength(7);
    expect(intervals.every(ms => ms > 0)).toBe(true);
    expect(await call(browser, 'job.status', { job_id: 'timer-work' })).toMatchObject({ status: 'running' });
    site.release();
    await waitForOutput(browser, site, 'timer-work');
    await expect.poll(async () => (await tabs(browser.worker)).some(tab => tab.id === owned.id)).toBe(false);
    expect((await tabs(browser.worker)).find(t => t.id === home.id)).toEqual(home);
    // Chrome can expose a visible document to a debugger even in an inactive tab.
    expect(await browser.worker.evaluate(() => (globalThis as any).__ownedActivations)).toEqual([]);
    expect(await browser.worker.evaluate(() => (globalThis as any).__ownedTabsTestFocus)).toEqual([]);
  } finally {
    site.release();
    try { await native?.close(); } finally { await site.close(); }
  }
});

test('tabs_after_restart: readopt matching ownership; leave wrong tokens, addresses, and a same-URL personal tab untouched', async () => {
  test.setTimeout(140_000);
  const sites: Site[] = [];
  let native: NativeJobs | undefined;
  try {
    const a = await startSite('tab-token-fixture', false, true); sites.push(a);
    const b = await startSite('tab-address-fixture', false, true); sites.push(b);
    const browser = native = await startNativeJobs();
    const { page: personal, state: person } = await selectPersonal(browser, a.url);
    await personal.evaluate(() => sessionStorage.setItem('personal-draft-fixture', 'unchanged'));

    for (const [i, site] of sites.entries()) {
      await submit(browser, site, `cold-${i}`);
      await waitForOutput(browser, site, `cold-${i}`);
    }
    const before = await parked(browser.worker);
    expect(before).toHaveLength(2);
    expect(before.map(row => row.id)).not.toContain(person.id);
    const ownedA = before.find(row => row.url === a.url)!;
    const ownedB = before.find(row => row.url === b.url)!;
    const hitsBefore = sites.map(site => site.hits.length);
    await restartWorker(browser);
    for (const [i, site] of sites.entries()) {
      await submit(browser, site, `warm-${i}`);
      await waitForOutput(browser, site, `warm-${i}`);
    }
    expect(await parked(browser.worker)).toEqual(expect.arrayContaining(before));
    expect(sites.map(site => site.hits.length)).toEqual(hitsBefore);

    // Keep both tabs in place but make a distinct part of each stored proof false.
    await browser.worker.evaluate(async ({ tokenKey, parkedKey, ownedA, ownedB }) => {
      await chrome.scripting.executeScript({ target: { tabId: ownedA.id }, args: [tokenKey], func: key => sessionStorage.removeItem(key) });
      const rows = (await chrome.storage.session.get(parkedKey))[parkedKey];
      await chrome.storage.session.set({ [parkedKey]: rows.map((row: { id: number; url: string }) =>
        row.id === ownedB.id ? { ...row, url: `${row.url}?different=1` } : row) });
    }, { tokenKey, parkedKey, ownedA, ownedB });
    await restartWorker(browser);
    await expect.poll(() => parked(browser.worker), { timeout: 5000 }).toEqual([]);
    for (const [i, site] of sites.entries()) {
      await submit(browser, site, `fresh-${i}`);
      await waitForOutput(browser, site, `fresh-${i}`);
    }
    const fresh = await parked(browser.worker);
    expect(fresh).toHaveLength(2);
    expect(fresh.every(row => ![ownedA.id, ownedB.id, person.id].includes(row.id))).toBe(true);
    expect(await tabs(browser.worker)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ownedA.id, url: a.url }), expect.objectContaining({ id: ownedB.id, url: b.url }),
      expect.objectContaining({ id: person.id, url: a.url }),
    ]));
    expect(await personal.evaluate(() => sessionStorage.getItem('personal-draft-fixture'))).toBe('unchanged');
  } finally {
    try { await native?.close(); } finally { await Promise.all(sites.map(site => site.close())); }
  }
});

test('idle_tabs_bounded: fifty jobs across five unconfigured systems reuse clean tabs and bound the actual idle tab count', async () => {
  test.setTimeout(240_000);
  const sites: Site[] = [];
  let native: NativeJobs | undefined;
  try {
    for (const index of [1, 2, 3, 4, 5]) sites.push(await startSite(`tab-mixed-${index}`, false, true));
    const browser = native = await startNativeJobs();
    const { state: person } = await selectPersonal(browser, sites[0].personal);
    const urls = new Set(sites.map(site => site.url));
    const opened = new Set<number>();
    for (let index = 0; index < 50; index++) {
      const site = sites[Math.floor(index / 2) % sites.length];
      const previous = (await parked(browser.worker)).find(row => row.url === site.url);
      const id = `mixed-${index}`;
      await submit(browser, site, id);
      await waitForOutput(browser, site, id);
      const state = await tabs(browser.worker);
      const idle = state.filter(tab => tab.url && urls.has(tab.url));
      expect(idle.length, `idle work tabs after ${id}`).toBeLessThanOrEqual(maxIdle);
      const row = (await parked(browser.worker)).find(tab => tab.url === site.url)!;
      expect(idle.find(tab => tab.id === row.id)).toMatchObject({ active: true, focused: false });
      expect(state.find(tab => tab.id === person.id)).toEqual(person);
      if (index % 2 === 1) {
        expect(previous).toBeDefined();
        expect(row.id, 'same system and address keeps the clean owned tab').toBe(previous!.id);
      }
      opened.add(row.id);
    }
    expect(opened.size).toBeGreaterThan(maxIdle);
    expect((await tabs(browser.worker)).filter(tab => tab.url && urls.has(tab.url))).toHaveLength(maxIdle);
    expect(await parked(browser.worker)).toHaveLength(maxIdle);
  } finally {
    try { await native?.close(); } finally { await Promise.all(sites.map(site => site.close())); }
  }
});

test('old_extension_clear_error: first submission rejects a mismatched bundle before opening a work tab', async () => {
  const base = process.env.RZN_BASE_BROWSER_BIN;
  test.skip(!base, 'Set RZN_BASE_BROWSER_BIN to an independently built base CLI to compare an old extension bundle; CI has no baseline.');
  const bundle = process.env.RZN_BASE_EXTENSION ?? path.resolve(path.dirname(base!), '../../extension/dist/chrome');
  const native = await startNativeJobs({bundle});
  try {
    const site = await startSite('mixed');
    try {
      const started = performance.now();
      const reply = await submitReply(native, site, 'mixed-0');
      expect(performance.now() - started).toBeLessThan(5000);
      expect(reply).toMatchObject({type:'job_error', job_id:'mixed-0', code:'whole_job_unsupported',
        message:expect.stringMatching(/update the extension/i)});
      expect(site.hits).toEqual([]);
      expect((await tabs(native.worker)).some(tab => tab.url === site.url)).toBe(false);
    } finally { await site.close(); }
  } finally { await native.close(); }
});

for (const [name, how] of [['every Chrome window is minimized', 'minimize'], ['Chrome has no window open', 'close']] as const) {
  test(`shared_work_tab: a job runs while ${name} and leaves the windows as they were`, async () => {
    // Without a window manager Linux ignores minimize, and there Chrome quits with its last window.
    test.skip(process.platform !== 'darwin', 'needs a desktop that minimizes windows and keeps Chrome open without one');
    test.setTimeout(100_000);
    const site = await startSite(`tab-${how}-fixture`);
    const other = await startSite(`tab-${how}-other-fixture`);
    let native: NativeJobs | undefined;
    try {
      const browser = native = await startNativeJobs();
      const windows = () => browser.worker.evaluate(async () =>
        (await chrome.windows.getAll()).map(({ id, state }) => ({ id, state })));
      await browser.worker.evaluate(async how => {
        for (const { id } of await chrome.windows.getAll()) {
          if (how === 'close') await chrome.windows.remove(id!);
          else await chrome.windows.update(id!, { state: 'minimized' });
        }
      }, how);
      await expect.poll(async () => (await windows()).every(window => window.state === 'minimized')).toBe(true);
      await browser.worker.evaluate(() => {
        const focus: number[] = (globalThis as any).__ownedTabsTestFocus = [];
        chrome.windows.onFocusChanged.addListener(id => focus.push(id));
      });
      const before = await windows();
      expect(before.length > 0).toBe(how === 'minimize');
      for (const run of ['first', 'second']) {
        await submit(browser, site, `${how}-${run}`);
        await waitForOutput(browser, site, `${how}-${run}`);
        await expect.poll(windows).toEqual(before);
      }
      await Promise.all(['third', 'fourth'].map(run => submit(browser, other, `${how}-${run}`)).concat(submit(browser, site, `${how}-fifth`)));
      await Promise.all(['third', 'fourth'].map(run => waitForOutput(browser, other, `${how}-${run}`)).concat(waitForOutput(browser, site, `${how}-fifth`)));
      await expect.poll(windows).toEqual(before);
      expect(site.hits).toHaveLength(3);
      expect(other.hits).toHaveLength(2);
      expect(await browser.worker.evaluate(() => (globalThis as any).__ownedTabsTestFocus)).toEqual([]);
    } finally {
      try { await native?.close(); } finally { await Promise.all([site.close(), other.close()]); }
    }
  });
}
