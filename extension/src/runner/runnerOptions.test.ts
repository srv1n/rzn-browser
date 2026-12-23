import { afterEach, expect, it, vi } from 'vitest';
import { BROWSER_INSTANCE_ID_STORAGE_KEY, resetBrowserInstanceIdCacheForTests } from '../browserInstanceId';
import { createFileStore } from '../fleet/files';
import { memoryRoot } from '../fleet/files_testkit';
import { fixtureConsumer, fixtureOutput } from './fixtureHarness';
import { brokerStepFunction, runWithStep, type RunnerEvent } from './index';
import { REVIEWED_DIGEST } from '../../tests/fixtures/pinnedConsumer';

const browserInstance = '11111111-2222-4333-8444-555555555555';
const open = { success: true, result: { session_id: 'broker-session' } };
const snapshot = { success: true, dom_hash: 'test-dom', dom_snapshot: { title: 'Fixture page' } };
const step = (id: string, kind: string, inputs: object, sideEffects = ['read_only']) => ({
  id, timeout_ms: 100, action: { kind, inputs, side_effects: sideEffects },
});
const manifest = (...steps: ReturnType<typeof step>[]) => ({
  schema_version: 'rzn.workflow_manifest',
  id: 'demo/runner-options',
  name: 'Runner options',
  version: '1.0.0',
  system: 'demo',
  capability: 'demo.read',
  side_effects: [{ class: 'read_only' }, { class: 'browser_state' }, { class: 'file_write' }],
  runtime: { actor: 'supervisor' },
  steps,
});

function installBrowserMetadata() {
  Object.assign(chrome.runtime, { getPlatformInfo: async () => ({ os: 'mac' }) });
  Object.assign(chrome, { storage: { local: {
    get: async () => ({ [BROWSER_INSTANCE_ID_STORAGE_KEY]: browserInstance }),
    set: async () => { throw new Error('Expected the saved browser instance ID'); },
  } } });
}

afterEach(() => {
  resetBrowserInstanceIdCacheForTests();
  vi.unstubAllGlobals();
});

it('wasm_options_reach_run: applies the provided options to the broker session and step', async () => {
  fixtureConsumer();
  installBrowserMetadata();
  const dispatch = vi.fn(async (request: any, _sessionId: string) => {
    if (request.cmd === 'session_open') return open;
    if (request.cmd === 'get_dom_snapshot') return snapshot;
    return { success: true };
  });
  const result = await runWithStep(
    manifest(step('review', 'request_user_intervention',
      { message: 'Review', approval_mode: 'ask_user', continue_on_timeout: true }, ['browser_state'])),
    {},
    {
      runId: 'options', approvalMode: 'auto-continue', continueOnTimeout: false, stepRpcGraceMs: 321,
      snapshotMode: 'after_step',
      session: { origin: 'local', jobId: 'job-1', tabRef: `rzn://browser/${browserInstance}/tab/42`, retainTabOnClose: true },
    },
    brokerStepFunction(dispatch),
  );
  expect(result).toMatchObject({ status: 'succeeded', run_id: 'options', debug: { raw: {
    snapshots: [{ step_id: 'review', dom_hash: 'test-dom', dom_excerpt: expect.stringContaining('Fixture page') }],
  } } });
  expect(dispatch.mock.calls.map(([message, sessionId]) => [message.cmd, sessionId])).toEqual([
    ['session_open', ''], ['execute_step', 'broker-session'],
    ['get_dom_snapshot', 'broker-session'], ['session_close', 'broker-session'],
  ]);
  const [opened, executed, captured, closed] = dispatch.mock.calls.map(([message]) => message.payload);
  for (const payload of [opened, executed, captured, closed]) {
    expect(payload).toMatchObject({ current_tab_id: 42, tab_ref_target: true });
  }
  expect(opened).toMatchObject({ origin: 'local', run_id: 'options', job_id: 'job-1' });
  expect(executed).toMatchObject({ timeout_ms: 421, step: { approval_mode: 'auto_continue', continue_on_timeout: false } });
  expect(captured).toMatchObject({ options: { highlightElements: false } });
  expect(closed).toMatchObject({ session_id: 'broker-session', keep_tab: true });
});

it('local_output_selector: keeps the native step wrapper until the manifest selects its output', async () => {
  fixtureConsumer();
  installBrowserMetadata();
  // "result" here is application data; resolving $.result twice would silently lose the title.
  const data = { title: 'fixture', result: { nested: true } };
  const broker = { success: true, world: 'isolated', execution_backend: 'fixture', result: data };
  const dispatch = async ({ cmd }: { cmd: string }) => {
    if (cmd === 'session_open') return open;
    if (cmd === 'execute_step') return { success: true, current_tab_id: 42, result: broker };
    return { success: true };
  };
  const target = { browser: 'chrome', browser_instance_id: browserInstance, bridge_id: 'native-host-test' };
  const stepFn = brokerStepFunction(dispatch, undefined, undefined, undefined, undefined, () => target);
  const run = async (origin: string, path: string) => {
    const workflow = {
      ...manifest(step('read', 'execute_javascript', { script: 'return 1;' })),
      result: { contract: 'none', output_selector: { step_id: 'read', path } },
    };
    const result = await runWithStep(workflow, {}, { session: { origin } }, stepFn);
    expect(result.status).toBe('succeeded');
    return result.output;
  };
  const ref = 'rzn://browser/' + browserInstance + '/tab/42';
  expect(await run('local', '$')).toEqual({
    ...broker, ...target, tab_id: 42, current_tab_id: 42, tab_ref: ref, current_tab_ref: ref,
  });
  expect(await run('local', '$.result')).toEqual(data);
  expect(await run('local', '$.result.result.nested')).toBe(true);
  expect(await run('fleet', '$')).toEqual(data);
});

it('prepares a lent tab before its first step and gives it back when the run closes', async () => {
  fixtureConsumer();
  installBrowserMetadata();
  const order: string[] = [];
  const dispatch = async ({ cmd }: { cmd: string }) => {
    order.push(cmd);
    return cmd === 'session_open' ? open : { success: true, result: {} };
  };
  const borrowed = {
    begin: async (tabId: number) => { order.push('begin ' + tabId); },
    end: async (tabId: number) => { order.push('end ' + tabId); },
  };
  const run = brokerStepFunction(dispatch, undefined, undefined, undefined, undefined, undefined, borrowed);
  const tab_ref = `rzn://browser/${browserInstance}/tab/42`;
  await run('browser.session_open', { tab_ref }, 0);
  const session_id = 'broker-session';
  await run('browser.execute_step', { session_id, tab_ref, step: { type: 'navigate_to_url' } }, 0);
  await run('browser.execute_step', { session_id, tab_ref, step: { type: 'execute_javascript' } }, 0);
  await run('browser.session_close', { session_id, tab_ref, keep_tab: true }, 0);
  expect(order).toEqual(['session_open', 'begin 42', 'execute_step', 'execute_step', 'session_close', 'end 42']);
});

it('rejects an exact tab reference for another browser before it can dispatch any work', async () => {
  fixtureConsumer();
  installBrowserMetadata();
  const dispatch = vi.fn();
  await expect(brokerStepFunction(dispatch)('browser.session_open', { tab_ref: 'rzn://browser/other/tab/42' }, 0))
    .rejects.toMatchObject({ code: 'INVALID_TAB_REF' });
  expect(dispatch).not.toHaveBeenCalled();
});

it('does not dispatch steps when the broker cannot open a named session', async () => {
  fixtureConsumer();
  const dispatch = vi.fn(async (_message: unknown) => ({ success: false, error_msg: 'Session unavailable' }));
  const result = await runWithStep(
    manifest(step('read', 'execute_javascript', { script: 'return 1;' })), {}, {}, brokerStepFunction(dispatch),
  );
  expect(result).toMatchObject({ status: 'failed', error: { message: expect.stringContaining('Session unavailable') } });
  expect(dispatch).toHaveBeenCalledOnce();
  expect(dispatch.mock.calls[0][0]).toMatchObject({ cmd: 'session_open' });
});

it('wasm_snapshot_modes: attaches an on-error snapshot and reports the host platform', async () => {
  fixtureConsumer();
  installBrowserMetadata();
  const dispatch = vi.fn(async ({ cmd }) => {
    if (cmd === 'session_open') return open;
    if (cmd === 'get_dom_snapshot') return snapshot;
    if (cmd === 'execute_step') return { success: false, error_msg: 'Selector not found' };
    return { success: true };
  });
  const result = await runWithStep(
    manifest(step('read', 'execute_javascript', { script: 'return 1;' })),
    {}, { snapshotMode: 'on_error' }, brokerStepFunction(dispatch),
  );
  expect(result).toMatchObject({ status: 'failed', debug: { raw: {
    platform: 'macos', dom_excerpt: expect.stringContaining('Fixture page'),
  } } });
  expect(dispatch.mock.calls.map(([request]) => request.cmd))
    .toEqual(['session_open', 'execute_step', 'get_dom_snapshot', 'session_close']);
});

it('wasm_screenshot_reference: writes the screenshot before resolving with its artifact URI', async () => {
  fixtureConsumer();
  vi.stubGlobal('navigator', { storage: { getDirectory: memoryRoot().root } });
  const dispatch = vi.fn(async ({ cmd, payload }) => {
    if (cmd === 'session_open') return open;
    if (cmd === 'execute_step') {
      expect(payload.step).toMatchObject({ type: 'take_screenshot', selector: '#fixture' });
      return { success: true, result: { data_url: 'data:image/png;base64,AQID' } };
    }
    return { success: true };
  });
  const result = await runWithStep(
    manifest(step('capture', 'take_screenshot', { selector: '#fixture', format: 'png' }, ['read_only', 'file_write'])),
    {}, { runId: 'shot-run' }, brokerStepFunction(dispatch),
  );
  expect(result).toMatchObject({ status: 'succeeded', artifacts: [
    { id: 'capture', kind: 'screenshot', uri: 'opfs:shot-run/capture.png', media_type: 'image/png', byte_count: 3 },
  ] });
  expect(await createFileStore().read(result.artifacts[0].uri)).toMatchObject({ name: 'capture.png', size: 3 });
});

it('wasm_events_forwarded: sends step start, end and progress to the whole job caller in order', async () => {
  const consume = fixtureConsumer();
  const events: RunnerEvent[] = [];
  const result = await consume({
    job_id: 'progress', workflow_id: 'reddit/listing', workflow_hash: REVIEWED_DIGEST, params: { subreddit: 'NewParents' },
  }, 'local', undefined, undefined, undefined, { snapshotMode: 'after_step', onEvent: event => { events.push(event); } });
  expect(result.run_result).toMatchObject({ status: 'succeeded', output: fixtureOutput });
  expect(result.run_result).not.toHaveProperty('debug');
  expect(events.map(({ type }) => type)).toEqual([
    'session_open',
    'step_start', 'step_response', 'snapshot',
    'step_start', 'step_response', 'snapshot',
    'step_start', 'step_response', 'snapshot',
    'result', 'session_close',
  ]);
  expect(events.filter(event => event.type === 'step_start').map(event => event.index)).toEqual([0, 1, 2]);
  expect(events.filter(event => event.type === 'step_start').map(event => event.step_id))
    .toEqual(events.filter(event => event.type === 'step_response').map(event => event.step_id));
});
