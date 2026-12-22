import { chromium, expect, test, type BrowserContext, type Worker } from '@playwright/test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import https from 'node:https';
import type { Server } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { browserBundle } from './fixtures/browserBundle';
import { canonical, CHECK_IN_ALARM, FakeFleet, LISTING_HASH, LISTING_HTML, listingGolden } from './fixtures/fake-reddit-fleet';
import { startNativeJobs, type CliOutcome } from './fixtures/nativeJobs';
import { wakeBackground } from './fixtures/wake-background';

const exec = promisify(execFile);
const wasmPath = 'runner/rzn_runner_bg.wasm';
const workflowId = 'reddit/listing';
const listingPath = '/r/NewParents/top/?t=all&limit=25&after=';
const params = { subreddit: 'NewParents', limit: 25 };
const wrongHash = '0'.repeat(64);
const manifestPath = (hash: string) => '/v1/fleet/workflows/reddit%2Flisting/' + hash;
const resultPath = (id: string) => '/v1/fleet/jobs/' + id + '/result';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const closeServer = (server: Server & {closeAllConnections(): void}) =>
  new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });

type NativeJobs = Awaited<ReturnType<typeof startNativeJobs>>;

function runListing(native: NativeJobs, workflow: string) {
  return native.command(['run', workflow, '--app-base', native.appBase,
    '--browser-instance', native.target.browser_instance_id, '--param', 'subreddit=NewParents',
    '--param', 'limit=25', '--snapshot', 'none', '--timeout', '45']);
}

function supervisorCall(native: NativeJobs, method: string, params: object) {
  return native.command(['supervisor', 'call', method, '--app-base', native.appBase,
    '--json', '--params', JSON.stringify(params)], {timeoutMs: 8000});
}

function parseCliResult(outcome: CliOutcome) {
  expect(outcome.code, outcome.stderr).toBe(0);
  const start = outcome.stdout.lastIndexOf('\n{\n');
  const end = outcome.stdout.indexOf('\n}', start);
  expect(start, 'CLI prints the final RunResult after progress').toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return JSON.parse(outcome.stdout.slice(start + 1, end + 2));
}

function checkIn(worker: Worker) {
  // Drive the regular poll handler without waiting for Chromium's alarm interval.
  return worker.evaluate(name => (globalThis as any).__rznFleet.handleAlarm({name}), CHECK_IN_ALARM);
}

async function browserWasmDigest(worker: Worker) {
  return worker.evaluate(async name => {
    const response = await fetch(chrome.runtime.getURL(name));
    if (!response.ok) throw Error('Cannot read packaged runner: ' + response.status);
    const digest = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  }, wasmPath);
}

async function launchFleetProfile(profile: string, origin: string, port: number) {
  const home = path.join(profile, 'home');
  const config = path.join(home, '.config');
  const chromiumHome = process.platform === 'darwin'
    ? path.join(home, 'Library/Application Support/Chromium') : path.join(config, 'chromium');
  // Shadow any machine registration with an absent host in the isolated profile.
  const host = 'com.rzn.browser.broker';
  for (const base of [profile, chromiumHome]) {
    const hosts = path.join(base, 'NativeMessagingHosts');
    await fs.mkdir(hosts, {recursive: true});
    await fs.writeFile(path.join(hosts, host + '.json'), JSON.stringify({
      name: host, description: 'No native host for fleet comparison', path: path.join(profile, 'absent-host'),
      type: 'stdio', allowed_origins: [origin],
    }));
  }
  return chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true,
    env: {HOME: home, CFFIXED_USER_HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config, PATH: process.env.PATH ?? ''},
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      `--disable-extensions-except=${browserBundle}`, `--load-extension=${browserBundle}`,
      `--host-resolver-rules=MAP old.reddit.com 127.0.0.1:${port}, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND`,
      '--no-proxy-server', '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--ignore-certificate-errors',
    ],
  });
}

test('CLI and helper-free fleet run the same pinned Reddit listing', async () => {
  test.setTimeout(150_000);
  const dir = await fs.mkdtemp('/tmp/rzn-pinned-listing-');
  const fake = new FakeFleet(false);
  const requests: string[] = [];
  let fixture: https.Server | undefined;
  let native: NativeJobs | undefined;
  let fleet: BrowserContext | undefined;
  let releasePage!: () => void;
  const blockedPage = new Promise<void>(resolve => { releasePage = resolve; });
  try {
    const cert = path.join(dir, 'cert.pem');
    const key = path.join(dir, 'key.pem');
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
      '-days', '1', '-subj', '/CN=old.reddit.com']);
    fixture = https.createServer({key: await fs.readFile(key), cert: await fs.readFile(cert)}, (req, res) => {
      if (req.url === '/favicon.ico') { res.writeHead(404).end(); return; }
      // The account probe page below is not a listing request.
      if (req.url === '/account-probe') { res.writeHead(200, {'content-type': 'text/html'}).end('<!doctype html><title>probe</title>'); return; }
      requests.push(req.url ?? '/');
      if (req.url !== listingPath) { res.writeHead(404).end(); return; }
      const reply = () => {
        if (!res.destroyed) res.writeHead(200, {'content-type': 'text/html', 'cache-control': 'no-store'}).end(LISTING_HTML);
      };
      // Hold the fleet run to observe its active ID and capacity during real execution.
      if (requests.length === 2) void blockedPage.then(reply);
      else reply();
    });
    await new Promise<void>(resolve => fixture!.listen(0, '127.0.0.1', resolve));
    const address = fixture.address();
    if (!address || typeof address === 'string') throw Error('Reddit fixture did not get a loopback port');

    const manifest = JSON.parse(await fs.readFile(new URL('../../workflows/reddit/reddit-listing.json', import.meta.url), 'utf8'));
    expect(digest(manifest)).toBe(LISTING_HASH);
    native = await startNativeJobs({loopbackHttps: {host: 'old.reddit.com', port: address.port}});
    const workflow = await native.writeManifest('reddit-listing', manifest);
    const wasmDigest = createHash('sha256').update(await fs.readFile(path.join(browserBundle, wasmPath))).digest('hex');
    expect(await browserWasmDigest(native.worker)).toBe(wasmDigest);

    const cliResult = parseCliResult(await runListing(native, workflow));
    expect(cliResult).toMatchObject({
      version: 'rzn.run_result', workflow_id: workflowId, run_id: expect.stringMatching(/^local-[0-9a-f-]{36}$/),
      status: 'succeeded', artifacts: [], warnings: [], steps: [],
    });
    expect(cliResult.output).toEqual(listingGolden);
    const status = await supervisorCall(native, 'job.status', {job_id: cliResult.run_id});
    expect(status.code, status.stderr).toBe(0);
    const localReply = JSON.parse(status.stdout);
    expect(localReply).toMatchObject({
      type: 'job_status_reply', job_id: cliResult.run_id, status: 'succeeded',
      result: {workflow_hash: LISTING_HASH, run_result: {run_id: cliResult.run_id, output: listingGolden}},
    });
    expect(localReply.result.result_hash).toBe(digest(localReply.result.run_result));
    expect(requests).toEqual([listingPath]);

    const sender = await native.context.newPage();
    await sender.goto(new URL('manifest.json', native.extensionOrigin).href);
    const localJob = {job_id: 'forged-sender', workflow_id: workflowId, workflow_hash: LISTING_HASH, params, options: {}, manifest};
    const replies = await sender.evaluate(job => Promise.all([
      chrome.runtime.sendMessage({cmd: 'job_submit', payload: {job}}),
      ...['job_status', 'job_cancel'].map(cmd => chrome.runtime.sendMessage({cmd, payload: {job_id: job.job_id}})),
    ]), localJob);
    expect(replies).toEqual(Array.from({length: 3}, () => ({success: false, error_code: 'native_port_required'})));
    await sender.close();
    let locallyOpened = 0;
    native.context.on('page', () => locallyOpened++);
    const badLocal = await supervisorCall(native, 'job.submit', {
      browser_target: {browser_instance_id: native.target.browser_instance_id},
      job: {...localJob, job_id: 'bad-local-digest', workflow_hash: wrongHash},
    });
    expect(badLocal.signal).toBeNull();
    expect(badLocal.code).not.toBe(0);
    expect(badLocal.stderr).toContain('manifest_mismatch');
    expect(locallyOpened).toBe(0);
    expect(requests).toEqual([listingPath]);

    const serverUrl = await fake.listen();
    fleet = await launchFleetProfile(path.join(dir, 'fleet'), native.extensionOrigin, address.port);
    const worker = await wakeBackground(fleet);
    expect(new URL(worker.url()).host).toBe(new URL(native.extensionOrigin).host);
    expect(await browserWasmDigest(worker)).toBe(wasmDigest);
    await worker.evaluate(server_url => chrome.storage.local.set({rzn_fleet_account: {
      version: 'rzn.fleet.account', server_url, refresh_token: 'rt_test', access_token: 'at_test',
      access_expires_at: Date.now() + 3_600_000, user_id: 'fixture',
      device: {device_id: 'dev_ext', device_token: 'fld_test', name: 'Fixture', poll_interval_seconds: 45},
    }}), serverUrl);
    await checkIn(worker);
    expect(fake.polls.at(-1)).toMatchObject({max_jobs: 0});
    const settings = await fleet.newPage();
    await settings.goto(new URL('manifest.json', native.extensionOrigin).href);
    expect(await settings.evaluate(() => chrome.runtime.sendMessage({
      cmd: 'fleet_account', method: 'account.set_source', params: {source: 'cloud', enabled: true},
    }))).toMatchObject({success: true, result: {cloud: true}});
    await settings.close();

    const fleetJob = (job_id: string) => ({job_id, workflow_id: workflowId, workflow_hash: LISTING_HASH, params,
      lane: 'mine', lease_expires_at_ms: Date.now() + 120_000, execution_deadline_seconds: 60});
    const id = 'pinned-listing';
    fake.queue.push(fleetJob(id));
    await expect.poll(async () => { await checkIn(worker); return requests.length; }, {timeout: 15_000}).toBe(2);
    await checkIn(worker);
    expect(fake.polls.at(-1)).toMatchObject({active_job_ids: [id], max_jobs: 0});
    expect(fake.results).toEqual([]);
    releasePage();
    await expect.poll(() => fake.results.length, {timeout: 30_000}).toBe(1);
    const [post] = fake.results;
    expect(post).toMatchObject({
      path: resultPath(id), auth: 'Bearer fld_test', body: {
        job_id: id, status: 'succeeded', error: null,
        run_result: {version: 'rzn.run_result', run_id: 'fleet-' + id, workflow_id: workflowId, status: 'succeeded'},
      },
    });
    // The production fleet DTO keeps its own identity and has no native digest wrapper.
    expect(post.body).not.toHaveProperty('workflow_hash');
    expect(post.body).not.toHaveProperty('result_hash');
    expect(post.body).not.toHaveProperty('recipient');
    expect(post.body.run_result.output).toEqual(listingGolden);
    expect(post.body.run_result.output).toEqual(cliResult.output);
    expect(await worker.evaluate(() => (globalThis as any).__rznNativeHostConfirmed())).toBe(false);

    const history = await fleet.newPage();
    await history.goto(new URL('dashboard.html#activity', native.extensionOrigin).href);
    await expect(history.locator('[data-activity="' + id + '"]')).toContainText('Result delivered to the requester.');
    await expect(history.locator('[data-activity-list]')).not.toContainText(/aaa111|fld_test/);
    expect(await history.evaluate(async () => {
      const storage = await navigator.storage.getDirectory();
      return storage.getDirectoryHandle('rzn-run-files').then(() => true, error => {
        if (error.name !== 'NotFoundError') throw error;
        return false;
      });
    })).toBe(false);
    const accountAccess = await worker.evaluate(async () => {
      // The fleet run closed its work tab (shared tabs close with their run): probe a page of the same site.
      const tab = await chrome.tabs.create({url: 'https://old.reddit.com/account-probe', active: false});
      try {
        await new Promise<void>(resolve => {
          const done = (id: number, info: chrome.tabs.TabChangeInfo) => {
            if (id !== tab.id || info.status !== 'complete') return;
            chrome.tabs.onUpdated.removeListener(done);
            resolve();
          };
          chrome.tabs.onUpdated.addListener(done);
          void chrome.tabs.get(tab.id!).then(t => { if (t.status === 'complete' && t.url?.endsWith('/account-probe')) done(t.id!, {status: 'complete'}); });
        });
        const [probe] = await chrome.scripting.executeScript({target: {tabId: tab.id!}, func: async () => {
          const readable = async (area: 'local' | 'session') => {
            try { return Boolean((await chrome.storage[area].get('rzn_fleet_account')).rzn_fleet_account); }
            catch { return false; }
          };
          return [await readable('local'), await readable('session')];
        }});
        return probe.result;
      } finally { await chrome.tabs.remove(tab.id!); }
    });
    expect(accountAccess).toEqual([false, false]);
    await history.getByRole('button', {name: 'Clear local history'}).click();
    await expect(history.getByText('Local history cleared.')).toBeVisible();
    await history.reload();
    await expect(history.getByText('Nothing has run in this browser yet.')).toBeVisible();
    await history.close();

    let fleetOpened = 0;
    fleet.on('page', () => fleetOpened++);
    const denials = [
      {id: 'bad-fleet-digest', extra: {workflow_hash: wrongHash}, reason: 'catalog_lookup_failed'},
      {id: 'inline-fleet-manifest', extra: {manifest}, reason: 'invalid_job'},
      {id: 'forged-fleet-recipient', extra: {callback_url: serverUrl + '/wrong'}, reason: 'invalid_job'},
    ];
    for (const [index, {id, extra, reason}] of denials.entries()) {
      fake.queue.push({...fleetJob(id), ...extra});
      await expect.poll(async () => { await checkIn(worker); return fake.results.length; }, {timeout: 15_000}).toBe(index + 2);
      expect(fake.results[index + 1]).toMatchObject({path: resultPath(id), auth: 'Bearer fld_test', body: {
        job_id: id, status: 'failed', run_result: {
          run_id: 'fleet-' + id, status: 'failed', error: {code: 'fleet_execution_error', message: reason},
        },
      }});
      expect(fake.results[index + 1].body.run_result).not.toHaveProperty('output');
    }
    expect(fleetOpened).toBe(0);
    expect(requests).toEqual([listingPath, listingPath]);
    await fleet.close();
    fleet = undefined;
    expect(fake.requests.filter(request => request !== '/v1/fleet/poll')).toEqual([
      manifestPath(LISTING_HASH), resultPath(id), manifestPath(wrongHash), ...denials.map(item => resultPath(item.id)),
    ]);
    expect(fake.results.map(result => result.body.job_id)).toEqual([id, ...denials.map(item => item.id)]);
  } finally {
    releasePage();
    try { await fleet?.close(); }
    finally {
      try { await native?.close(); }
      finally {
        await Promise.all([closeServer(fake.server), ...(fixture ? [closeServer(fixture)] : [])]);
        await fs.rm(dir, {recursive: true, force: true, maxRetries: 3});
      }
    }
  }
});

test('CLI fails closed when the packaged runner is missing', async () => {
  test.setTimeout(90_000);
  const dir = await fs.mkdtemp('/tmp/rzn-missing-runner-');
  let native: NativeJobs | undefined;
  try {
    const broken = path.join(dir, 'extension');
    await fs.cp(browserBundle, broken, {recursive: true});
    await fs.unlink(path.join(broken, wasmPath));
    native = await startNativeJobs({bundle: broken});
    const manifest = JSON.parse(await fs.readFile(new URL('../../workflows/reddit/reddit-listing.json', import.meta.url), 'utf8'));
    const workflow = await native.writeManifest('reddit-listing', manifest);
    let opened = 0;
    native.context.on('page', () => opened++);
    const failure = await runListing(native, workflow);
    expect(failure.signal).toBeNull();
    expect(failure.code).not.toBe(0);
    // The local transport reports a sanitized runner failure rather than the loader's details.
    expect(failure.stderr).toMatch(/^RZN_ERROR_CODE=runner_failed$/m);
    expect(failure.stdout).not.toContain('[STEP]');
    expect(opened).toBe(0);
  } finally {
    try { await native?.close(); }
    finally { await fs.rm(dir, {recursive: true, force: true, maxRetries: 3}); }
  }
});
