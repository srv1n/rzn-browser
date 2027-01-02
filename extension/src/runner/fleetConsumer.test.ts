import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSiteQueue } from '../fleet/queue';
import { createJobGate } from '../fleet/gate';
import { MemoryCatalogStorage, MemoryKeyValueStore } from '../fleet/catalog';
import { manifestContentHash, type JobRunResult, type JsonObject } from '../fleet/contract';
import { activityEntry, createActivity } from '../fleet/activity';
import { createFleetConsumer } from './fleetConsumer';
import type { RunOptions, StepFunction } from './index';

const { runWithStep } = vi.hoisted(() => ({
  runWithStep: vi.fn<(manifest: JsonObject, params: JsonObject, options: RunOptions, step: StepFunction) => Promise<JobRunResult>>(),
}));
vi.mock('./index', () => ({ runWithStep }));

const now = () => 1_720_000_000_000;
const leaseExpires = now() + 1000;
const manifest: JsonObject = {
  id: 'example/search', system: 'example', runtime: { requires_existing_session: false },
  params: { properties: { query: { kind: 'string', required: true } } },
  steps: [{ id: 'query', action: { kind: 'execute_javascript', inputs: { script: 'return window.__rzn_params.query;' } } }],
};

async function fixture(revision = manifest) {
  const hash = await manifestContentHash(revision);
  const catalog = new MemoryCatalogStorage();
  const fetchManifest = vi.fn(async (id: string, requested: string) => {
    if (id !== revision.id || requested !== hash) throw new Error('Missing fixture revision');
    return { workflow_id: id, content_hash: requested, manifest: revision };
  });
  const step = vi.fn<StepFunction>().mockResolvedValue({ success: true });
  const stepFor = vi.fn(() => step);
  const wire = {
    job_id: 'fixture', workflow_id: String(revision.id), workflow_hash: hash, params: { query: 'fixture query' },
    priority: 0, single_delivery: true, execution_deadline_seconds: 30,
    lease_expires_at_ms: leaseExpires, lane: 'mine', contract: null,
  };
  const kv = new MemoryKeyValueStore();
  const queue = createSiteQueue(createJobGate(kv, now), kv, now, {session: kv});
  return {catalog, fetchManifest, step, stepFor, wire, deps: {catalog, fetchManifest, stepFor, now, queue}};
}

beforeEach(() => { runWithStep.mockReset(); });

describe('fleet whole-job adapter', () => {
  it.each([
    ['failed', 'EVAL_ERROR: Error: page_hidden: private', 'render_unavailable'],
    ['failed', 'no_posts_rendered_or_captured', 'render_unavailable'],
    ['failed', 'No posts found', 'render_unavailable'],
    ['failed', 'auth wall: private', 'Sign-in or verification required'],
    ['failed', 'A managed read cannot attach the debugger, and this extension has no copy of the script. Update the RZN extension.', 'Update the RZN extension'],
    ['succeeded', '', 'render_unavailable'],
  ] as const)('drawing warning with %s: %s', async (status, message, label) => {
    const { deps, wire, step } = await fixture();
    runWithStep.mockImplementationOnce(async (_, __, opts) => ({
      version: 'rzn.run_result', run_id: opts.runId, workflow_id: wire.workflow_id, status,
      ...(status === 'failed' && {
        error: { code: 'engine_error', message },
        failure_summary: { error_class: 'engine_error', fingerprint: 'abc', message },
      }),
    }));
    const result = await createFleetConsumer({ ...deps, stepFor: (_, failed) => { failed(); return step; } })(wire, 5000, () => false, 'device');
    expect(result.run_result.status).toBe(status);
    expect(result.run_result.warnings).toContainEqual({ code: 'render_unavailable', message: 'render_unavailable' });
    if (status === 'failed') {
      const expected = label === 'render_unavailable' ? label : message;
      expect(result.run_result.failure_summary?.message).toBe(expected);
      expect(result.run_result.error?.message).toBe(expected);
    }
    const activity = createActivity(new MemoryKeyValueStore(), now);
    await activity.record(activityEntry('job', 'job1', wire.workflow_id, status, now(), now(), result.run_result));
    expect(await activity.list()).toMatchObject([{ status, message: label }]);
  });

  const session = { ...manifest, runtime: { requires_existing_session: true },
    side_effects: [{ class: 'read_only', scopes: ['example.com'] }, { class: 'auth', scopes: ['example.com'] }] };

  it('explicit_tab_local_only: a cloud manifest that uses the signed-in session needs an added account for its site', async () => {
    const { deps, wire, stepFor } = await fixture(session);
    for (const accountAdded of [undefined, async (site: string) => site !== 'example']) {
      await expect(createFleetConsumer({ ...deps, accountAdded })(wire, 1000, () => false, 'device'))
        .rejects.toMatchObject({ code: 'outside_grant', message: expect.stringContaining('no example account is added') });
    }
    expect(stepFor).not.toHaveBeenCalled();
    expect(runWithStep).not.toHaveBeenCalled();
  });

  it('a session job gives itself back when its account was removed while it waited', async () => {
    const { deps, wire, stepFor } = await fixture(session);
    let release!: () => void;
    deps.queue.submit({ requester: 'local', jobId: 'ahead', site: 'example', account: '', payload: {} }, () => new Promise<void>(resolve => { release = resolve; }));
    let added = true;
    const done = createFleetConsumer({ ...deps, accountAdded: async () => added })(wire, 5000, () => false, 'device').catch(error => error);
    await vi.waitFor(() => expect(deps.queue.status('fleet:device', wire.job_id)).toMatchObject({ status: 'queued' }));
    added = false;
    release();
    expect(await done).toMatchObject({ code: 'held_back' });
    expect(stepFor).not.toHaveBeenCalled();
    expect(runWithStep).not.toHaveBeenCalled();
  });

  it('runs a signed-in session job in its own tab, on its own site only', async () => {
    const { deps, wire, step } = await fixture(session);
    const refused: string[] = [];
    runWithStep.mockImplementationOnce(async (_manifest, _params, opts, guarded) => {
      const send = (step: object, tab = {}) => guarded('browser.execute_step', { use_current_tab: true, ...tab, step }, 100);
      await send({ type: 'navigate_to_url', url: 'https://www.example.com/post' });
      await send({ type: 'execute_javascript', script: 'return 1' });
      for (const url of ['https://example.com.evil.test/', 'https://notexample.com/', 'http://example.com/', 'https://example.com@evil.test/', 'chrome://settings', undefined]) {
        await send({ type: 'navigate_to_url', url }).catch(() => refused.push(String(url)));
        await send({ type: 'open_new_tab', url }).catch(() => refused.push(String(url)));
      }
      await send({ type: 'execute_javascript' }, { tab_id: 5 }).catch(() => refused.push('tab_id'));
      await send({ type: 'execute_javascript', use_current_tab: true }).catch(() => refused.push('step tab'));
      return { version: 'rzn.run_result', run_id: opts.runId, workflow_id: wire.workflow_id, status: 'succeeded', output: {} };
    });
    await createFleetConsumer({ ...deps, accountAdded: async (site) => site === 'example' })(wire, 5000, () => false, 'device');
    expect(step.mock.calls.map(([, payload]: any) => [payload.use_current_tab, payload.step.type])).toEqual([[false, 'navigate_to_url'], [false, 'execute_javascript']]);
    expect(refused).toHaveLength(14);
  });

  it('fetches exactly the assigned revision and preserves the production RunResult', async () => {
    const { catalog, deps, fetchManifest, step, stepFor, wire } = await fixture();
    const old = { ...manifest, version: 'old' };
    await catalog.putWorkflow({ workflow_id: wire.workflow_id, content_hash: await manifestContentHash(old), manifest: old });
    runWithStep.mockImplementationOnce(async (resolvedManifest, params, opts, guardedStep) => {
      expect(resolvedManifest).toEqual(manifest);
      expect(params).toEqual(wire.params);
      expect(opts).toMatchObject({
        runId: 'fleet-fixture', deadlineMs: 1000, workflowHash: wire.workflow_hash,
        session: { origin: 'fleet', jobId: 'fixture', site: 'example' },
      });
      await guardedStep('browser.execute_step', { use_current_tab: false, step: { type: 'execute_javascript' } }, 100);
      return {
        version: 'rzn.run_result', run_id: opts.runId, workflow_id: wire.workflow_id, status: 'failed',
        output: [{ title: 'Partially collected data' }], debug: { trace_id: 'fixture-trace' },
        warnings: [{ code: 'partial', message: 'Partial output' }],
        error: { code: 'browser_failed', message: 'Original' },
      };
    });
    const result = await createFleetConsumer(deps)(wire, 5000, () => false, 'device');
    expect(stepFor).toHaveBeenCalledOnce();
    expect(fetchManifest).toHaveBeenCalledExactlyOnceWith(wire.workflow_id, wire.workflow_hash);
    expect(runWithStep).toHaveBeenCalledOnce();
    expect(step).toHaveBeenCalledExactlyOnceWith('browser.execute_step', {
      use_current_tab: false, step: { type: 'execute_javascript' },
    }, 100);
    expect(result.run_result).toEqual({
      version: 'rzn.run_result', run_id: 'fleet-fixture', workflow_id: wire.workflow_id, status: 'failed',
      output: [{ title: 'Partially collected data' }], debug: { trace_id: 'fixture-trace' },
      warnings: [{ code: 'partial', message: 'Partial output' }],
      error: { code: 'browser_failed', message: 'Original' },
    });
    expect(result.result_hash).toBe(await manifestContentHash(result.run_result));
  });

  it('refuses caller code, routing or tab controls and unsupported lanes before lookup or browser access', async () => {
    const { deps, fetchManifest, stepFor, wire } = await fixture();
    const consume = createFleetConsumer(deps);
    for (const extra of [
      { manifest }, { script: 'arbitrary source' }, { source: 'local' }, { reply_to: 'caller' },
      { tab_ref: 'rzn://browser/unknown/tab/10' }, { options: { keep_tab_open: true } },
    ]) await expect(consume({ ...wire, ...extra }, 1000, () => false, 'device')).rejects.toMatchObject({ code: 'invalid_job' });
    for (const lane of [undefined, 'pool', 'team']) {
      await expect(consume({ ...wire, lane }, 1000, () => false, 'device')).rejects.toMatchObject({ code: 'outside_grant' });
    }
    await expect(consume({ ...wire, workflow_hash: `sha256:${wire.workflow_hash}` }, 1000, () => false, 'device'))
      .rejects.toMatchObject({ code: 'invalid_workflow_hash' });
    await expect(consume({ ...wire, lease_expires_at_ms: now() }, 1000, () => false, 'device'))
      .rejects.toMatchObject({ code: 'execution_deadline_exceeded' });
    expect(fetchManifest).not.toHaveBeenCalled();
    expect(stepFor).not.toHaveBeenCalled();
    expect(runWithStep).not.toHaveBeenCalled();
  });

  it('rejects a missing catalog hash, a bad cached revision, and undeclared parameters before access', async () => {
    const { catalog, deps, fetchManifest, stepFor, wire } = await fixture();
    const consume = createFleetConsumer(deps);
    const wrongHash = '1'.repeat(64);
    await expect(consume({ ...wire, workflow_hash: wrongHash }, 1000, () => false, 'device'))
      .rejects.toMatchObject({ code: 'catalog_lookup_failed' });
    expect(fetchManifest).toHaveBeenCalledExactlyOnceWith(wire.workflow_id, wrongHash);
    await catalog.putWorkflow({ workflow_id: wire.workflow_id, content_hash: wire.workflow_hash, manifest: { ...manifest, name: 'different revision' } });
    await expect(consume(wire, 1000, () => false, 'device')).rejects.toMatchObject({ code: 'manifest_mismatch' });
    await catalog.deleteWorkflow(wire.workflow_id);
    await expect(consume({ ...wire, params: { script: 'undeclared' } }, 1000, () => false, 'device'))
      .rejects.toMatchObject({ code: 'invalid_inputs', message: 'invalid_inputs' });
    expect(stepFor).not.toHaveBeenCalled();
    expect(runWithStep).not.toHaveBeenCalled();
  });

  it('rejects an explicit tab selector in a catalog step before calling the runner', async () => {
    const { deps, stepFor, wire } = await fixture({ ...manifest, steps: [
      { id: 'borrow', action: { kind: 'execute_javascript', options: { use_active_tab: true } } },
    ] });
    await expect(createFleetConsumer(deps)(wire, 1000, () => false, 'device')).rejects.toMatchObject({ code: 'outside_grant' });
    expect(stepFor).not.toHaveBeenCalled();
    expect(runWithStep).not.toHaveBeenCalled();
  });

  it('fences browser-directed tab selectors at the step boundary', async () => {
    const { deps, step, wire } = await fixture();
    runWithStep.mockImplementationOnce(async (_manifest, _params, options, scoped) => {
      for (const payload of [
        { step: { type: 'switch_to_tab' } },
        { tab_ref: 'rzn://browser/other/tab/4' },
        { current_tab_id: 4 },
        { use_current_tab: true },
        { step: { type: 'execute_javascript', use_current_tab: true } },
      ]) {
        await expect(scoped('browser.execute_step', payload, 50)).rejects.toMatchObject({ code: 'outside_grant' });
      }
      return { version: 'rzn.run_result', run_id: options.runId, workflow_id: wire.workflow_id, status: 'failed' };
    });
    await createFleetConsumer(deps)(wire, 1000, () => false, 'device');
    expect(step).not.toHaveBeenCalled();
  });
});

it('local_and_cloud_share_queue: lock on the verified manifest system even under a different workflow prefix', async () => {
  const kv = new MemoryKeyValueStore();
  const queue = createSiteQueue(createJobGate(kv, now), kv, now, {session:kv});
  await queue.ready;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const request = {requester: 'local', jobId: 'other', site: 'reddit', payload: {}, account: 'alice'};
  expect(queue.submit(request, () => hold).status).toBe('running');
  const {deps, wire} = await fixture({...manifest, system: 'reddit'});
  const cloud = createFleetConsumer({...deps, queue});
  runWithStep.mockImplementation(async (_manifest, _params, opts) => ({
    version: 'rzn.run_result', status: 'succeeded', workflow_id: wire.workflow_id, run_id: opts.runId!, output: [],
  }));
  const waiting = cloud(wire, 500, () => false, 'device');
  await vi.waitFor(() => expect(queue.status('fleet:device', 'fixture')?.status).toBe('queued'));
  expect(runWithStep).not.toHaveBeenCalled();
  const unrelated = await fixture({...manifest, system: 'linkedin'});
  await createFleetConsumer({...unrelated.deps, queue})({...unrelated.wire, job_id: 'second'}, 500, () => false, 'device');
  expect(runWithStep).toHaveBeenCalledOnce();
  release();
  await waiting;
  expect(runWithStep.mock.calls.map(args => args[0].system)).toEqual(['linkedin', 'reddit']);
});
