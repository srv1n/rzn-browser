import { browserBundle } from './fixtures/browserBundle';
import { wakeBackground } from './fixtures/wake-background';
import { chromium, expect, test, type BrowserContext, type Worker } from '@playwright/test';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { canonical, CHECK_IN_ALARM, FakeFleet, LISTING_HASH, LISTING_HTML } from './fixtures/fake-reddit-fleet';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const bundle = browserBundle;
const cli = process.env.RZN_BROWSER_BIN || path.join(root, 'target/debug/rzn-browser');
const host = process.env.RZN_NATIVE_HOST_BIN || path.join(root, 'target/debug/rzn-native-host');
const wasmPath = 'runner/rzn_runner_bg.wasm';
const workflowHash = 'sha256:' + LISTING_HASH;
const params = { subreddit: 'NewParents', limit: 25 };
const job = (job_id: string) => ({ job_id, workflow_id: 'reddit/listing', workflow_hash: workflowHash, params });
const expected = {
  type: 'rzn.items/v2', listing: 'feed', next_cursor: null,
  items: ['aaa111', 'bbb222'].map(id => {
    const url = `https://www.reddit.com/r/NewParents/comments/${id}/post_${id}/`;
    return {
      type: 'rzn.item/v2', key: 'reddit:thread:' + id, kind: 'thread', url, title: 'Post ' + id,
      author: { id: 'parent_' + id, name: 'u/parent_' + id, url: `https://www.reddit.com/user/parent_${id}/` },
      published_at: '2025-12-03T00:00:00+00:00',
      published_in: { id: 'NewParents', name: 'r/NewParents', url: 'https://www.reddit.com/r/NewParents/' },
      fields: { domain: 'self.NewParents', link: url, is_self: true, over_18: false },
      counts: { score: 42, comments: 7 },
    };
  }),
};
const resultHash = 'sha256:' + createHash('sha256').update(JSON.stringify(canonical({
  status: 'succeeded', output: expected, error: null,
}))).digest('hex');

function environment(dir: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k,v]) => v !== undefined && !k.startsWith('RZN_'))) as Record<string,string>;
  return Object.assign(env, {
    HOME: dir, ...(process.platform === 'darwin' ? { CFFIXED_USER_HOME: dir } : {}), USERPROFILE: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), XDG_CACHE_HOME: path.join(dir, '.cache'),
    XDG_DATA_HOME: path.join(dir, '.local/share'), RZN_APP_BASE_DIR: path.join(dir, 'app'),
    RZN_SUPERVISOR_APP_BASE: path.join(dir, 'app'),
  });
}

async function engine(worker: Worker) {
  return worker.evaluate(async name => {
    const bytes = await (await fetch(chrome.runtime.getURL(name))).arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  }, wasmPath);
}
const frames = (worker: Worker) => worker.evaluate(() => (globalThis as any).__rznWholeJobFrames);
const invocations = (worker: Worker) => worker.evaluate(() => (globalThis as any).__rznWholeJobInvocations ?? []);
const nativeSteps = (worker: Worker) => worker.evaluate(() => (globalThis as any).__rznWholeJobNativeStepAttempts);
const checkIn = (worker: Worker) => worker.evaluate(name => (globalThis as any).__rznFleet.handleAlarm({ name }), CHECK_IN_ALARM);

test('whole-job demo compares actual CLI and helper-free fleet against golden Reddit fixture', async () => {
  test.skip(process.env.RZN_WHOLE_JOB_DEMO !== '1', 'requires unpublished demo build and local binaries');
  test.setTimeout(180_000);
  const tmp = await fs.mkdtemp('/tmp/rzn-was-');
  const env = environment(path.join(tmp, 'local'));
  const profile = path.join(tmp, 'local-profile');
  const fleetEnv = environment(path.join(tmp, 'fleet'));
  const nativeName = 'com.rzn.browser.whole_job_demo';
  const contexts: BrowserContext[] = [];
  const fake = new FakeFleet(false);
  const requests: string[] = [];
  let supervisor: ReturnType<typeof spawn> | undefined;
  let fixture: https.Server | undefined;
  const command = async (args: string[]) => JSON.parse((await exec(cli, args, { env, cwd: root, timeout: 45_000 })).stdout);
  async function demo(...args: string[]) {
    try {
      return await command(['demo-job', '--app-base', env.RZN_APP_BASE_DIR, ...args]);
    } catch (error: any) {
      if (error.stdout?.trim()) return JSON.parse(error.stdout);
      throw error;
    }
  }
  const submit = (input: ReturnType<typeof job>, ...args: string[]) => demo('--job', JSON.stringify(input), ...args);
  const status = (id: string) => demo('--status', id);
  try {
    const serverUrl = await fake.listen();
    const cert = path.join(tmp, 'cert.pem');
    const key = path.join(tmp, 'key.pem');
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=old.reddit.com']);
    let releasePage!: () => void;
    const pendingPage = new Promise<void>(resolve => { releasePage = resolve; });
    let releaseQueue!: () => void;
    const queuePage = new Promise<void>(resolve => { releaseQueue = resolve; });
    const homeVisits: number[] = [];
    const withHome = LISTING_HTML.replace('<div id="siteTable">', `
      <header id="header"><a id="header-img" href="/">Home</a></header>
      <script>document.getElementById('header-img').addEventListener('click', () => sessionStorage.setItem('viaHome','yes'))</script>
      <div id="siteTable">`);
    fixture = https.createServer({ key: await fs.readFile(key), cert: await fs.readFile(cert) }, async (req, res) => {
      if (req.url === '/') {
        homeVisits.push(requests.length);
        // A direct tabs.update to the same URL cannot satisfy the readiness check.
        res.writeHead(200, {'content-type':'text/html','cache-control':'no-store'}).end(`
          <body data-rzn-fixture-guest><script>
          if (sessionStorage.getItem('viaHome') === 'yes') {
            sessionStorage.removeItem('viaHome');
            document.body.appendChild(document.createElement('div')).id='siteTable';
          }</script></body>`);
      } else if (req.url === '/r/Personal/top/') {
        res.writeHead(200, {'content-type': 'text/html'}).end(LISTING_HTML + '<div contenteditable="true" id="draft"></div>');
      } else if (req.url?.startsWith('/r/NewParents/')) {
        requests.push(req.url);
        if (req.url.endsWith('&after=first')) await queuePage;
        if (requests.length === 6) await pendingPage;
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(withHome);
      } else res.writeHead(404).end();
    });
    await new Promise<void>(resolve => fixture!.listen(0, '127.0.0.1', resolve));
    const port = (fixture.address() as AddressInfo).port;
    const logs: string[] = [];
    const targets = async () => (await command(['browser', 'targets', '--app-base', env.RZN_APP_BASE_DIR, '--json'])).targets;
    const launch = async (dir: string, extension: string, browserEnv: Record<string,string>) => {
      const netlog = path.join(tmp, 'net-' + logs.length + '.json');
      logs.push(netlog);
      const context = await chromium.launchPersistentContext(dir, {
        headless: true, channel: 'chromium', env: browserEnv,
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [`--log-net-log=${netlog}`, `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
          `--host-resolver-rules=MAP old.reddit.com 127.0.0.1:${port}, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND`,
          '--disable-features=AutofillServerCommunication', '--no-proxy-server', '--disable-background-networking', '--disable-component-update', '--ignore-certificate-errors'],
      });
      contexts.push(context);
      const worker = await wakeBackground(context);
      expect(new URL(worker.url()).host, 'service worker origin must match native manifest').toBe(extensionId);
      await expect.poll(() => worker.evaluate(() => ({
        native: typeof chrome.runtime?.connectNative,
        bridge: typeof (globalThis as any).__rznNativeHostConfirmed,
        demo: Array.isArray((globalThis as any).__rznWholeJobInvocations),
        updaterDisabled: (globalThis as any).__rznUpdater === null,
      })), {timeout: 10_000, message: 'load the whole-job build with the test bridge enabled'}).toEqual({updaterDisabled: true, native: 'function', bridge: 'function', demo: true});
      return { context, worker };
    };
    // Use the bundle key for the manifest, then verify the actual worker ID at launch.
    const { key: publicKey } = JSON.parse(await fs.readFile(path.join(bundle, 'manifest.json'), 'utf8'));
    const extensionId = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex')
      .slice(0, 32).replace(/[0-9a-f]/g, ch => String.fromCharCode(97 + parseInt(ch, 16)));
    const origin = `chrome-extension://${extensionId}/`;
    async function register(dir: string, home: Record<string,string>, executable: string, origins: string[]) {
      const chromiumHome = process.platform === 'darwin'
        ? path.join(home.HOME, 'Library/Application Support/Chromium')
        : path.join(home.XDG_CONFIG_HOME, 'chromium');
      for (const base of [dir, chromiumHome]) {
        const hosts = path.join(base, 'NativeMessagingHosts');
        await fs.mkdir(hosts, {recursive: true});
        await fs.writeFile(path.join(hosts, nativeName + '.json'), JSON.stringify({
          name: nativeName, description: 'Isolated whole-job fixture', path: executable,
          type: 'stdio', allowed_origins: origins,
        }));
      }
    }
    const socket = path.join(env.RZN_APP_BASE_DIR, 'run/rzn-supervisor.sock');
    const token = path.join(env.RZN_APP_BASE_DIR, 'secure/rzn-supervisor-token');
    const launcher = path.join(tmp, 'launch-host');
    const marker = path.join(tmp, 'host-started');
    // Keep Chrome's origin and framed stdio intact. Pin the same endpoint as the CLI.
    const quote = (value: string) => "'" + value.replaceAll("'", `'"'"'`) + "'";
    await fs.writeFile(launcher, [
      '#!/bin/sh',
      `export HOME=${quote(env.HOME)} RZN_APP_BASE_DIR=${quote(env.RZN_APP_BASE_DIR)}`,
      `echo started >> ${quote(marker)}`,
      `exec ${quote(await fs.realpath(host))} "$@" --socket ${quote(socket)} --token ${quote(token)}`,
    ].join('\n') + '\n', {mode: 0o700});
    await register(profile, env, launcher, [origin]);
    const fleetProfile = path.join(tmp, 'fleet-profile');
    await register(fleetProfile, fleetEnv, path.join(tmp, 'absent-host'), []);
    supervisor = spawn(cli, ['supervisor', 'serve', '--app-base', env.RZN_APP_BASE_DIR], { env, stdio: ['ignore','ignore','pipe'] });
    let supervisorError = '';
    supervisor.stderr!.on('data', bytes => { supervisorError = (supervisorError + bytes).slice(-1000); });
    supervisor.on('error', error => { supervisorError = error.message; });
    await expect.poll(async () => {
      if (!supervisor?.pid || supervisor.exitCode !== null || supervisor.signalCode) throw Error('Supervisor exited ' + supervisorError);
      return await fs.stat(socket).then(f => f.isSocket(), () => false)
        && await fs.stat(token).then(f => f.size > 0, () => false);
    }, {timeout: 10_000, message: 'isolated supervisor socket and token'}).toBe(true);
    const probe = await exec(launcher, [origin, '--self-test'], {env, timeout: 5000});
    const report = JSON.parse(probe.stderr.trim().split('\n').pop()!);
    expect(report.caller_origin).toBe(origin);
    expect(report.candidate_endpoints).toEqual([expect.objectContaining({
      socket_path: socket, token_path: token, socket_exists: true, token_exists: true,
    })]);
    await fs.unlink(marker);
    console.log('Supervisor ready and native host verified against isolated endpoint');
    async function waitForLocal(worker: Worker) {
      let last = '';
      await expect.poll(async () => {
        const state = {
          hostLaunched: await fs.stat(marker).then(() => true, () => false),
          ...await worker.evaluate(() => ({
            confirmed: (globalThis as any).__rznNativeHostConfirmed(),
            port: (globalThis as any).__rznTestGetNativeConnectionState(),
          })),
          targets: (await targets()).length,
          supervisorExit: supervisor?.exitCode,
        };
        const snapshot = JSON.stringify(state);
        if (snapshot !== last) console.log('Native handshake', snapshot);
        last = snapshot;
        return state;
      }, {timeout: 25_000, message: 'Chromium must launch the fixture host and register one browser'})
        .toMatchObject({hostLaunched: true, confirmed: true, targets: 1, supervisorExit: null, port: {connected: true}});
    }
    const local = await launch(profile, bundle, env);
    await waitForLocal(local.worker);
    expect(await targets()).toMatchObject([{caller_origin: origin, extension_id: extensionId}]);
    const fleet = await launch(fleetProfile, bundle, fleetEnv);
    await fleet.worker.evaluate(async server_url => {
      await chrome.storage.local.set({ rzn_fleet_account: { version: 'rzn.fleet.account', server_url,
        refresh_token: 'rt_test', access_token: 'at_test', access_expires_at: Date.now() + 3_600_000,
        user_id: 'fixture', device: { device_id: 'dev_ext', device_token: 'fld_test', name: 'Fixture', poll_interval_seconds: 45 },
      } });
    }, serverUrl);
    const wasmHash = createHash('sha256').update(await fs.readFile(path.join(bundle, wasmPath))).digest('hex');
    expect(await engine(local.worker)).toBe(wasmHash);
    expect(await engine(fleet.worker)).toBe(wasmHash);
    const localJob = job('local-demo');
    const sender = await local.context.newPage();
    await sender.goto(origin + 'manifest.json');
    expect(await sender.evaluate(job => chrome.runtime.sendMessage({cmd: 'demo_job_submit', payload: {job}}),
      job('forged-sender'))).toEqual({success: false, error_code: 'native_port_required'});
    for (const cmd of ['demo_job_status', 'demo_job_cancel']) {
      expect(await sender.evaluate(cmd => chrome.runtime.sendMessage({cmd, payload: {job_id: 'local-demo'}}), cmd))
        .toEqual({success: false, error_code: 'native_port_required'});
    }
    await sender.close();
    expect(await invocations(local.worker)).toEqual([]);
    const personal = await local.context.newPage();
    await personal.goto('https://old.reddit.com/r/Personal/top/');
    await personal.locator('#draft').fill('unsaved personal draft');
    const foreground = await local.context.newPage();
    await foreground.bringToFront();
    await local.worker.evaluate(() => {
      const events = (globalThis as any).__tabEvents = {created: [] as number[], focused: [] as number[], closed: [] as number[]};
      chrome.tabs.onCreated.addListener(t => events.created.push(t.id!));
      chrome.tabs.onActivated.addListener(t => events.focused.push(t.tabId));
      chrome.tabs.onRemoved.addListener(id => events.closed.push(id));
    });
    const events = () => local.worker.evaluate(() => (globalThis as any).__tabEvents);
    const snapshot = () => local.worker.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      return {
        active: tabs.filter(t => t.active).map(t => t.id),
        personal: tabs.find(t => t.url?.includes('/r/Personal/'))?.id,
        owned: tabs.filter(t => t.url?.includes('/r/NewParents/')).map(t => ({id: t.id, active: t.active})),
      };
    });
    const before = await snapshot();
    expect(before.personal).toBeDefined();
    expect(before.active).toHaveLength(1);
    expect(before.active).not.toContain(before.personal);
    const received = await submit(localJob);
    expect(received).toMatchObject({job_id: localJob.job_id, workflow_hash: workflowHash, result_hash: resultHash,
      status: 'succeeded', run_result: { workflow_id: localJob.workflow_id, run_id: localJob.job_id, status: 'succeeded' }});
    expect(received.run_result.output).toEqual(expected);
    const retained = await snapshot();
    expect(retained).toEqual({...before, owned: [{id: expect.any(Number), active: false}]});
    expect(requests).toHaveLength(1);
    expect(fake.results).toHaveLength(0);
    const opened: string[] = [];
    const onOpen = (page: import('@playwright/test').Page) => opened.push(page.url());
    local.context.on('page', onOpen);
    const bad = await submit({ ...job('bad-digest'), workflow_hash: 'sha256:' + '0'.repeat(64) });
    expect(bad).toMatchObject({job_id: 'bad-digest', status: 'failed', run_result: {error: {code: 'workflow_digest_mismatch'}}});
    expect(await nativeSteps(local.worker)).toEqual([]);
    expect(await nativeSteps(fleet.worker)).toEqual([]);
    expect(await invocations(local.worker)).toEqual([localJob.job_id]);
    expect(opened).toEqual([]);
    const trace = await frames(local.worker);
    expect(trace).toMatchObject([localJob.job_id, 'bad-digest'].map(jobId => ({
      jobId, requestId: expect.stringMatching(/^native-host-[0-9a-f-]{36}$/), replied: true, portEpoch: trace[0].portEpoch,
    })));
    expect(trace[0].requestId).not.toBe(trace[1].requestId);
    console.log('Paired frames', JSON.stringify(trace));
    local.context.off('page', onOpen);

    // queued_local_waits_no_busy / cancel_queued_and_reconnect: each operation
    // uses a new CLI process. Hold the first HTTPS response through a real port
    // disconnect so queued work cannot start before status and cancellation.
    const queueJob = (after: string) => ({...job('queue-' + after), params: {...params, after}});
    const first = submit(queueJob('first'));
    await Promise.race([
      expect.poll(() => requests.at(-1), {timeout: 10_000}).toContain('&after=first'),
      first.then(reply => { throw new Error('Unexpected early completion ' + JSON.stringify({
        homeVisits, status: reply.status, error: reply.run_result?.error?.code,
      })); }),
    ]);
    const second = submit(queueJob('second'));
    try {
      await expect.poll(() => status('queue-second')).toMatchObject({status: 'queued'});
      expect(await status('queue-first')).toEqual({job_id: 'queue-first', status: 'running'});
      const conflict = await submit({...queueJob('second'), params: {...params, limit: 5}});
      expect(conflict).toMatchObject({status: 'failed', error_code: 'job_conflict'});
      const cancelled = submit(queueJob('cancel'));
      await expect.poll(() => status('queue-cancel')).toMatchObject({status: 'queued'});
      expect(await demo('--cancel', 'queue-cancel')).toMatchObject({status: 'cancelled'});
      expect(await cancelled).toMatchObject({job_id: 'queue-cancel', status: 'cancelled'});
      const expired = submit(queueJob('expire'), '--timeout-ms', '1500');
      await expect.poll(() => status('queue-expire')).toMatchObject({status: 'queued'});
      expect(await expired).toMatchObject({job_id: 'queue-expire', status: 'expired'});
      await expect.poll(() => status('queue-expire')).toMatchObject({status: 'expired'});
      const [oldBridge] = await targets();
      await local.worker.evaluate(() => (globalThis as any).__rznTestResetNativeConnection(true));
      await expect.poll(async () => (await targets()).map((t: any) =>
        t.bridge_id === oldBridge.bridge_id ? 'previous bridge' : 'replacement bridge')).toEqual([]);
      await local.worker.evaluate(() => (globalThis as any).reconnectNative());
      await waitForLocal(local.worker);
      const [newBridge] = await targets();
      expect(newBridge.bridge_id).not.toEqual(oldBridge.bridge_id);
      expect(newBridge.browser_instance_id).toEqual(oldBridge.browser_instance_id);
      expect(await status('queue-second')).toEqual({job_id: 'queue-second', status: 'queued'});
      expect(await status('queue-cancel')).toMatchObject({status: 'cancelled'});
      expect(await invocations(local.worker)).toEqual([localJob.job_id, 'queue-first']);
      expect(requests).toHaveLength(2);
    } finally {
      releaseQueue();
    }
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toMatchObject({job_id: 'queue-first', status: 'succeeded', result_hash: resultHash});
    expect(secondResult).toMatchObject({job_id: 'queue-second', status: 'succeeded', result_hash: resultHash});
    expect(await submit(queueJob('second'))).toEqual(secondResult);
    expect(await invocations(local.worker)).toEqual([localJob.job_id, 'queue-first', 'queue-second']);
    expect(await nativeSteps(local.worker)).toEqual([]);
    expect(await snapshot()).toEqual(retained);
    expect(homeVisits).toEqual([1, 2]);
    await expect(personal.locator('#draft')).toHaveText('unsaved personal draft');
    console.log('Work tab reused across three jobs; personal tab, focus and draft preserved');
    const queueTrace = (await frames(local.worker)).slice(trace.length);
    expect(queueTrace.at(-1).portEpoch).toBeGreaterThan(queueTrace[0].portEpoch);
    console.log('Paired queue', JSON.stringify({queueTrace, requests, firstResult: firstResult.status,
      secondResult: secondResult.status, cancelled: await status('queue-cancel'), expired: await status('queue-expire')}));
    const [taken] = retained.owned;
    expect(await events()).toEqual({created: [taken.id], focused: [], closed: []});
    // A user selects the previously parked tab. Never reclaim or close it.
    await local.worker.evaluate(async id => { await chrome.tabs.update(id!, {active: true}); }, taken.id);
    await expect.poll(async () => (await events()).focused).toEqual([taken.id]);
    expect(await submit(queueJob('takeover'))).toMatchObject({status: 'succeeded', result_hash: resultHash});
    const afterTakeover = await snapshot();
    expect(afterTakeover.active).toEqual([taken.id]);
    expect(afterTakeover.owned).toHaveLength(2);
    const replacement = afterTakeover.owned.find(t => !t.active)!;
    await local.worker.evaluate(id => chrome.tabs.remove(id!), replacement.id);
    await expect.poll(async () => (await events()).closed).toEqual([replacement.id]);
    expect(await submit(queueJob('reopen'))).toMatchObject({status: 'succeeded', result_hash: resultHash});
    const last = await snapshot();
    expect(last.active).toEqual([taken.id]);
    expect(last.owned).toHaveLength(2);
    expect(last.personal).toBe(before.personal);
    const reopened = last.owned.find(t => !t.active)!;
    expect(new Set([taken.id, replacement.id, reopened.id]).size).toBe(3);
    await expect(personal.locator('#draft')).toHaveText('unsaved personal draft');
    expect(await events()).toEqual({created: [taken.id, replacement.id, reopened.id], focused: [taken.id], closed: [replacement.id]});
    expect(await invocations(local.worker)).toEqual([localJob.job_id, 'queue-first', 'queue-second', 'queue-takeover', 'queue-reopen']);
    expect(await nativeSteps(local.worker)).toEqual([]);
    console.log('Owned tab timeline', JSON.stringify(await events()));
    await local.context.close();
    await expect.poll(targets).toEqual([]);

    const fleetJob = job('fleet-demo');
    fake.queue.push({ ...fleetJob, lane: 'mine', lease_expires_at_ms: Date.now() + 120_000, execution_deadline_seconds: 60 });
    try {
      await expect.poll(async () => { await checkIn(fleet.worker); return requests.length; }, {timeout: 15_000}).toBe(6);
      await checkIn(fleet.worker);
      expect(fake.polls.at(-1)).toMatchObject({active_job_ids: [fleetJob.job_id], max_jobs: 0});
      expect(fake.results).toEqual([]);
    } finally {
      releasePage();
    }
    await expect.poll(async () => { await checkIn(fleet.worker); return fake.results.length; }, { timeout: 30_000 }).toBe(1);
    const [post] = fake.results;
    expect(post).toMatchObject({ path: '/v1/fleet/jobs/fleet-demo/result', auth: 'Bearer fld_test',
      body: { job_id: fleetJob.job_id, workflow_hash: workflowHash, result_hash: resultHash, status: 'succeeded',
        run_result: { run_id: fleetJob.job_id, workflow_id: fleetJob.workflow_id, status: 'succeeded' } } });
    expect(post.body.run_result.output).toEqual(expected);
    expect(post.body.run_result.output).toEqual(received.run_result.output);
    expect(requests).toEqual(['', 'first', 'second', 'takeover', 'reopen', ''].map(after => '/r/NewParents/top/?t=all&limit=25&after=' + after));
    expect(await invocations(fleet.worker)).toEqual([fleetJob.job_id]);
    expect(await fleet.worker.evaluate(() => (globalThis as any).__rznNativeHostConfirmed())).toBe(false);
    expect(fake.requests.filter(p => p.includes('/catalog') || p.includes('/workflows/'))).toEqual([]);

    expect(await targets()).toEqual([]);
    expect(await nativeSteps(fleet.worker)).toEqual([]);
    const history = await fleet.context.newPage();
    await history.goto(origin + 'dashboard.html#activity');
    await expect(history.locator('[data-activity="fleet-demo"]')).toContainText('Result delivered to the requester.');
    await expect(history.locator('[data-activity-list]')).not.toContainText('aaa111');
    const audit = await history.evaluate(async () => {
      const dir = await navigator.storage.getDirectory();
      const names: string[] = [];
      for await (const key of (dir as any).keys()) names.push(key);
      return {storedRunFiles: names.includes('rzn-run-files'), summary: document.querySelector('[data-activity-list]')?.textContent};
    });
    expect(audit.storedRunFiles).toBe(false);
    expect(audit.summary).not.toContain('fld_test');
    console.log('Activity proof: delivery shown, no listing text, no run files');
    // No account storage access from the listing's isolated content world.
    const access = await fleet.worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({url: 'https://old.reddit.com/*'});
      const [probe] = await chrome.scripting.executeScript({
        target: {tabId: tab.id!},
        func: async () => {
          const readable = async (area: 'local' | 'session') => {
            try { return !!(await chrome.storage[area].get('rzn_fleet_account')).rzn_fleet_account; }
            catch { return false; }
          };
          return [await readable('local'), await readable('session')];
        },
      });
      return probe.result;
    });
    expect(access).toEqual([false, false]);
    await history.getByRole('button', {name: 'Clear local history'}).click();
    await expect(history.getByText('Local history cleared.')).toBeVisible();
    await history.reload();
    await expect(history.getByText('Nothing has run in this browser yet.')).toBeVisible();
    await history.close();
    fleet.context.on('page', page => opened.push(page.url()));
    const denials = [
      {id: 'fleet-digest', extra: {workflow_hash: 'sha256:' + '0'.repeat(64)}, code: 'workflow_digest_mismatch'},
      {id: 'fleet-replace', extra: {manifest: {steps: []}}, code: 'invalid_job'},
      {id: 'fleet-reply', extra: {callback_url: serverUrl + '/wrong'}, code: 'invalid_job'},
    ];
    for (const [i, {id, extra, code}] of denials.entries()) {
      fake.queue.push({...job(id), lane: 'mine', lease_expires_at_ms: Date.now() + 60_000, ...extra});
      await expect.poll(async () => { await checkIn(fleet.worker); return fake.results.length; }).toBe(i + 2);
      expect(fake.results[i + 1]).toMatchObject({path: '/v1/fleet/jobs/' + id + '/result',
        body: {job_id: id, status: 'failed', run_result: {run_id: id, error: {code}}}});
    }
    expect(await invocations(fleet.worker)).toEqual([fleetJob.job_id]);
    expect(await nativeSteps(fleet.worker)).toEqual([]);
    const broken = path.join(tmp, 'broken-extension');
    await fs.cp(bundle, broken, {recursive: true});
    await fs.unlink(path.join(broken, wasmPath));
    await fs.unlink(marker);
    const missing = await launch(profile, broken, env);
    await waitForLocal(missing.worker);
    missing.context.on('page', page => opened.push(page.url()));
    const failure = await submit(job('missing-wasm'));
    expect(failure).toMatchObject({job_id: 'missing-wasm', status: 'failed', run_result: {error: {code: 'RUNNER_WASM_LOAD_FAILED'}}});
    expect(await nativeSteps(missing.worker)).toEqual([]);
    expect(await invocations(missing.worker)).toEqual([]);
    expect(opened).toEqual([]);
    expect(requests).toHaveLength(6);
    const resultIds = [fleetJob.job_id, ...denials.map(d => d.id)];
    expect(fake.results.map(post => post.body.job_id)).toEqual(resultIds);
    await missing.context.close();
    expect(await frames(fleet.worker)).toEqual([]);
    await fleet.context.close();
    expect(fake.results.map(post => post.body.job_id)).toEqual(resultIds);
    for (const [i, file] of logs.entries()) {
      const {constants, events} = JSON.parse(await fs.readFile(file, 'utf8'));
      const types = constants.logEventTypes;
      const urls: string[] = [], sockets: string[] = [];
      const blocked = new Map<number, string>();
      const failed = new Set<number>();
      const udp = new Set<string>();
      expect(types.UDP_BYTES_SENT).toBeDefined();
      expect(types.TCP_CONNECT_ATTEMPT).toBeDefined();
      expect(events.filter((e: any) => e.type === types.UDP_BYTES_SENT)).toHaveLength(0);
      for (const {type, params, source} of events) {
        if (params?.net_error < 0) failed.add(source.id);
        if (type === types.UDP_CONNECT && params?.address) udp.add(params.address);
        if (type === types.TCP_CONNECT_ATTEMPT && params?.address) sockets.push(params.address);
        if (type !== types.URL_REQUEST_START_JOB || !params?.url) continue;
        const url = new URL(params.url);
        if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) continue;
        if (['clients2.google.com', 'accounts.google.com', 'android.clients.google.com'].includes(url.hostname)
          && !String(params.initiator).startsWith('chrome-extension:')) {
          blocked.set(source.id, url.hostname);
          continue;
        }
        urls.push(url.origin === serverUrl ? 'fleet' + url.pathname : url.origin === 'https://old.reddit.com' ? 'site' + url.pathname : url.hostname);
      }
      console.log('Network', i, JSON.stringify({urls: [...new Set(urls)], sockets: [...new Set(sockets)],
        chromiumStartup: [...new Set(blocked.values())], udpConnect: [...udp], udpBytesSent: 0}));
      expect([...udp].filter(address => address !== '[2001:4860:4860::8888]:443')).toEqual([]);
      expect([...blocked.keys()].filter(id => !failed.has(id))).toEqual([]);
      expect(sockets.every(address => ['127.0.0.1:' + port, new URL(serverUrl).host].includes(address))).toBe(true);
      expect(urls.filter(u => u === 'site/r/NewParents/top/')).toHaveLength([5, 1, 0][i]);
      expect(urls.filter(u => u === 'site/r/Personal/top/')).toHaveLength(i === 0 ? 1 : 0);
      const results = i === 1 ? resultIds.map(id => 'fleet/v1/fleet/jobs/' + id + '/result') : [];
      expect(urls.filter(u => u.startsWith('fleet/') && u !== 'fleet/v1/fleet/poll')).toEqual(results);
      expect(urls.includes('fleet/v1/fleet/poll')).toBe(i === 1);
      expect(urls.filter(u => u === 'site/')).toHaveLength(i === 0 ? 2 : 0);
      expect(urls.filter(u => !['site/', 'site/r/NewParents/top/', 'site/r/Personal/top/', 'site/favicon.ico', 'fleet/v1/fleet/poll', ...results].includes(u))).toEqual([]);
      if (i !== 2) expect(sockets).toContain('127.0.0.1:' + port);
      if (i === 1) expect(sockets).toContain(new URL(serverUrl).host);
    }
    console.log(JSON.stringify({ fixture: 'loopback HTTPS old.reddit.com', workflowHash, wasmHash, resultHash,
      output: received.run_result.output, requests, recipients: [localJob.job_id, post.path],
      invocations: [localJob.job_id, 'queue-first', 'queue-second', 'queue-takeover', 'queue-reopen', fleetJob.job_id], nativeStepAttempts: 0, fleetDenials: denials.map(d => [d.id, d.code]), rejected: [bad, failure].map(r => r.run_result?.error?.code) }));
  } finally {
    for (const context of contexts.reverse()) await context.close();
    supervisor?.kill();
    fake.server.closeAllConnections();
    fake.server.close();
    fixture?.closeAllConnections();
    fixture?.close();
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
});
