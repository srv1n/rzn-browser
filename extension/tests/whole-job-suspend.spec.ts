import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { performance as hostClock } from 'node:perf_hooks';
import { startNativeJobs, type CliOutcome } from './fixtures/nativeJobs';

// Human proof, after building the regular test-enabled bundle, CLI and native host:
// RZN_E2E_MAC_SLEEP=1 RZN_E2E_NATIVE_JOBS=1 make test-ext-e2e-run ARGS='tests/whole-job-suspend.spec.ts --workers=1'
test.skip(process.env.RZN_E2E_MAC_SLEEP !== '1' || process.platform !== 'darwin',
  'Real Mac suspend proof requires RZN_E2E_MAC_SLEEP=1 and manual sleep/wake on macOS.');
test.skip(process.env.RZN_E2E_NATIVE_JOBS !== '1', 'Build the native CLI and host, then set RZN_E2E_NATIVE_JOBS=1.');
test.skip(process.env.RZN_WHOLE_JOB_DEMO === '1' || process.env.RZN_OFFLINE_FIXTURE === '1',
  'Requires the ordinary Chromium extension bundle with the test bridge enabled.');

type NativeJobs = Awaited<ReturnType<typeof startNativeJobs>>;
type Run = 'awake' | 'suspend';
const workflowId = 'loopback/suspend-fence';
const waitStep = 'wait-for-release';
const nextStep = 'next-page-operation';
const suspendThresholdMs = 3_000;

function hostSample() {
  return {wall: Date.now(), monotonic: hostClock.now()};
}

async function sample(native: NativeJobs) {
  const browser = await native.worker.evaluate(() => ({
    wall: Date.now(), monotonic: performance.now(), timeOrigin: performance.timeOrigin,
  }));
  return {browser, host: hostSample()};
}

type Sample = Awaited<ReturnType<typeof sample>>;

async function startLoopback() {
  const requests: Array<{route: string; wall: number; monotonic: number}> = [];
  const held: Record<Run, Set<ServerResponse>> = {awake: new Set(), suspend: new Set()};
  const released = new Set<Run>();
  const html = (response: ServerResponse, body: string) =>
    response.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'}).end(body);
  const server = createServer((request, response) => {
    const match = /^\/(before|hold|next)\/(awake|suspend)$/.exec(request.url ?? '');
    if (request.method !== 'GET' || !match) return response.writeHead(404).end();
    const [, route, run] = match as [string, string, Run];
    requests.push({route: request.url!, ...hostSample()});
    if (route === 'next') return html(response, '<!doctype html><main>Reached the next page.</main>');
    if (route === 'before') return html(response, '<!doctype html><main>Waiting for release.</main><script>' +
      "fetch('/hold/" + run + "').then(r => { if (!r.ok) return; const marker = document.createElement('p');" +
      "marker.id = 'released'; document.body.append(marker); });</script>");
    if (released.has(run)) return response.writeHead(204).end();
    held[run].add(response);
    response.on('close', () => held[run].delete(response));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    requests,
    waiting: (run: Run) => held[run].size > 0,
    release(run: Run) {
      released.add(run);
      let sent = 0;
      for (const response of held[run]) {
        if (!response.destroyed) { response.writeHead(204).end(); sent++; }
      }
      held[run].clear();
      return {run, sent, ...hostSample()};
    },
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

function manifest(origin: string) {
  const navigate = (id: string, url: string) => ({id, timeout_ms: 120_000,
    action: {kind: 'navigate_to_url', inputs: {url, wait: 'domcontentloaded'}, side_effects: ['browser_state']}});
  return {
    schema_version: 'rzn.workflow_manifest', id: workflowId, name: 'Mac suspend fence', version: '1.0.0',
    system: '127.0.0.1', capability: 'loopback.suspend-fence', runtime: {actor: 'supervisor'},
    params: {properties: {fixture_run: {kind: 'string', required: true}}, additional_params: false},
    side_effects: [{class: 'browser_state'}, {class: 'read_only'}],
    steps: [
      navigate('open', origin + '/before/{fixture_run}'),
      {id: waitStep, timeout_ms: 120_000, action: {kind: 'wait_for_element',
        inputs: {selector: '#released', timeout_ms: 120_000}, side_effects: ['read_only']}},
      navigate(nextStep, origin + '/next/{fixture_run}'),
    ],
  };
}

function runCli(native: NativeJobs, workflow: string, run: Run) {
  return native.startCli(['run', workflow, '--app-base', native.appBase,
    '--browser-instance', native.target.browser_instance_id, '--param', 'fixture_run=' + run,
    '--snapshot', 'none', '--timeout', '45'], {timeoutMs: 150_000});
}

async function call(native: NativeJobs, method: string, job_id: string) {
  const args = method === 'job.events' ? {job_id, after: 0} : {job_id};
  const outcome = await native.command(['supervisor', 'call', method, '--app-base', native.appBase,
    '--json', '--params', JSON.stringify(args)], {timeoutMs: 8_000});
  expect(outcome.code, method + ': ' + outcome.stderr).toBe(0);
  return JSON.parse(outcome.stdout);
}

async function activeLease(native: NativeJobs) {
  const entries = await native.worker.evaluate(async () => {
    const key = 'fleet.queue.v1';
    const journal = (await chrome.storage.session.get(key))[key] as undefined | {
      entries: Array<{reply: {job_id: string; status: string}; deadline: number}>;
    };
    return (journal?.entries ?? []).filter(entry => entry.reply.status === 'running');
  });
  expect(entries, 'the native CLI must have exactly one claimed extension job').toHaveLength(1);
  return {id: entries[0].reply.job_id, deadline: entries[0].deadline};
}

async function waitAtBarrier(
  cli: ReturnType<NativeJobs['startCli']>, loopback: Awaited<ReturnType<typeof startLoopback>>, run: Run,
) {
  await expect.poll(() => {
    if (cli.child.exitCode !== null || cli.child.signalCode !== null) {
      throw Error('CLI exited before reaching the sleep barrier: ' + cli.stderr + cli.stdout);
    }
    return {requestHeld: loopback.waiting(run), waitStarted: cli.stdout.includes(waitStep + ' (wait_for_element)')};
  }, {timeout: 20_000}).toEqual({requestHeld: true, waitStarted: true});
}

async function waitForPause(native: NativeJobs, start: Sample, deadline: number, record: (pair: unknown) => void) {
  let before = start;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 100));
    const after = await sample(native);
    const wallElapsed = after.browser.wall - before.browser.wall;
    const activeElapsed = after.browser.monotonic - before.browser.monotonic;
    const sleepElapsed = wallElapsed - activeElapsed;
    const pair = {before, after, wallElapsed, activeElapsed, sleepElapsed};
    record(pair);
    expect(after.browser.timeOrigin, 'the same extension worker must survive sleep').toBe(start.browser.timeOrigin);
    if (sleepElapsed >= suspendThresholdMs) return pair;
    if (after.browser.wall >= deadline) throw Error('Deadline passed before a real sleep gap was observed. Rerun and sleep when prompted.');
    before = after;
  }
}

test('real Mac suspend outlasts a native job deadline before the next page operation', async ({}, info) => {
  test.setTimeout(210_000);
  const loopback = await startLoopback();
  let native: NativeJobs | undefined;
  const evidence: {
    workflow: string; control?: CliOutcome; lease?: unknown; armed?: Sample; bracket?: unknown;
    ownedTabId?: number; release?: unknown; terminal?: unknown; terminalObservedAt?: ReturnType<typeof hostSample>;
    cli?: CliOutcome; events?: unknown; requests?: unknown;
  } = {workflow: workflowId};
  try {
    const fixture = native = await startNativeJobs();
    const workflow = await fixture.writeManifest('suspend-fence', manifest(loopback.origin));

    // Run the identical workflow and verify the normally executable next step.
    const awake = runCli(fixture, workflow, 'awake');
    await waitAtBarrier(awake, loopback, 'awake');
    loopback.release('awake');
    evidence.control = await awake.done;
    expect(evidence.control.code, evidence.control.stderr).toBe(0);
    expect(evidence.control.stdout).toContain(nextStep + ' (navigate_to_url)');
    expect(loopback.requests.filter(request => request.route === '/next/awake')).toHaveLength(1);

    const suspended = runCli(fixture, workflow, 'suspend');
    await waitAtBarrier(suspended, loopback, 'suspend');
    const lease = evidence.lease = await activeLease(fixture);
    const workTabs = await fixture.worker.evaluate(async url => (await chrome.tabs.query({}))
      .filter(tab => tab.url === url).map(tab => tab.id), loopback.origin + '/before/suspend');
    expect(workTabs, 'locate the suspended job’s owned tab').toHaveLength(1);
    const tabId = evidence.ownedTabId = workTabs[0]!;
    expect(typeof tabId).toBe('number');
    const armed = evidence.armed = await sample(fixture);
    expect(Number.isSafeInteger(lease.deadline)).toBe(true);
    const remaining = lease.deadline - armed.browser.wall;
    expect(remaining, 'give the operator time to start sleep').toBeGreaterThan(10_000);
    expect(remaining, 'the recorded deadline must come from the CLI’s 45-second limit').toBeLessThanOrEqual(46_000);
    console.log('Sleep this Mac now using the system UI. Wake it after ' + new Date(lease.deadline + 5_000).toISOString() +
      ' (UTC). Leave the test running; it will resume automatically.');

    const gap = await waitForPause(fixture, armed, lease.deadline, pair => { evidence.bracket = pair; });
    evidence.release = loopback.release('suspend');
    expect(gap.before.browser.wall + gap.activeElapsed, 'active time alone must not have exhausted the lease').toBeLessThan(lease.deadline);
    expect(gap.after.browser.wall, 'wake must be after the actual extension deadline').toBeGreaterThanOrEqual(lease.deadline);

    await expect.poll(async () => {
      const status = evidence.terminal = await call(fixture, 'job.status', lease.id);
      if (status.status === 'expired') evidence.terminalObservedAt = hostSample();
      return status;
    }, {
      timeout: 15_000, message: 'the original extension job expires after resume',
    }).toMatchObject({type: 'job_status_reply', job_id: lease.id, status: 'expired'});
    evidence.cli = await suspended.done;
    expect(evidence.cli.signal).toBeNull();
    expect(evidence.cli.code, evidence.cli.stderr).not.toBe(0);
    expect(evidence.cli.stderr).toMatch(/deadline|timed out/i);
    expect(evidence.cli.stdout).not.toContain(nextStep + ' (navigate_to_url)');
    const events = evidence.events = await call(fixture, 'job.events', lease.id);
    const started = events.messages.filter((message: {event?: {type?: string}}) => message.event?.type === 'step_start')
      .map((message: {event: {step_id: string}}) => message.event.step_id);
    expect(started).toEqual(['open', waitStep]);
    await expect.poll(() => fixture.worker.evaluate(async id => (await chrome.tabs.query({}))
      .some(tab => tab.id === id), tabId), {
      timeout: 10_000, message: 'the exact expired work tab is closed',
    }).toBe(false);
    expect(loopback.requests.filter(request => request.route === '/before/suspend'), 'the job was not replayed').toHaveLength(1);
    expect(loopback.requests.filter(request => request.route === '/next/suspend')).toEqual([]);
  } finally {
    try {
      evidence.requests = loopback.requests;
      const path = info.outputPath('mac-suspend-evidence.json');
      await writeFile(path, JSON.stringify(evidence, null, 2) + '\n');
      await info.attach('mac-suspend-evidence', {path, contentType: 'application/json'});
      console.log('Mac suspend evidence: ' + path);
    } finally {
      try { await native?.close(); } finally { await loopback.close(); }
    }
  }
});
