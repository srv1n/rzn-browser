import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryKeyValueStore } from '../fleet/catalog';
import { manifestContentHash, type JobEnvelope, type JobMessage, type JobRunResult, type JsonObject } from '../fleet/contract';
import { createJobGate } from '../fleet/gate';
import { createSiteQueue } from '../fleet/queue';
import { runWithStep } from './index';
import { createLocalJobConsumer } from './localConsumer';

vi.mock('./index', () => ({ runWithStep: vi.fn() }));

const paired = 'desktop:' + 'a'.repeat(64);
const other = 'desktop:' + 'b'.repeat(64);
const runner = vi.mocked(runWithStep);
const manifest: JsonObject = {
  schema_version: 'rzn.workflow_manifest', id: 'example/read', name: 'Fixture read', version: '1.0.0',
  system: 'example', capability: 'example.read', side_effects: [{ class: 'read_only' }],
  params: { properties: { expect_account: { type: 'string', default: 'fixture-reader' } } },
  runtime: { actor: 'supervisor' },
  steps: [{ id: 'read', action: { kind: 'execute_javascript', inputs: { script: 'return true;' }, side_effects: ['read_only'] } }],
};

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); runner.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

async function makeJob(id = 'fixture-local'): Promise<JobEnvelope> {
  return { job_id: id, workflow_id: String(manifest.id), workflow_hash: await manifestContentHash(manifest), params: {}, options: {}, manifest };
}

const submit = (job: JobEnvelope) => ({ type: 'job_submit', job });
const status = (job_id: string) => ({ type: 'job_status', job_id });
const cancel = (job_id: string) => ({ type: 'job_cancel', job_id });
const successful = (runId = 'fixture-local'): JobRunResult => ({
  version: 'rzn.run_result', run_id: runId, workflow_id: String(manifest.id), status: 'succeeded',
  output: { items: ['full local output'] }, debug: { raw: { trace: 'local debug' } },
});

async function setup(onMessage?: (requester: string, message: JobMessage) => void | Promise<void>) {
  const kv = new MemoryKeyValueStore();
  const queue = createSiteQueue(createJobGate(kv), kv, Date.now, { session: new MemoryKeyValueStore() });
  const step = vi.fn(() => vi.fn());
  const consume = createLocalJobConsumer({ queue, step, onMessage });
  await queue.ready;
  return { consume, step };
}

it('authenticates admission, deduplicates a retry and keeps terminal data scoped to the pairing', async () => {
  const { consume, step } = await setup();
  const job = await makeJob();
  runner.mockResolvedValue(successful());
  await expect(consume('unpaired', submit(job))).resolves.toMatchObject({ type: 'job_error', code: 'outside_grant' });
  await expect(consume(paired, { ...submit(job), requester: other })).resolves.toMatchObject({ type: 'job_error', code: 'invalid_job' });
  await expect(consume(paired, submit({ ...job, workflow_hash: '0'.repeat(64) })))
    .resolves.toMatchObject({ type: 'job_error', code: 'manifest_mismatch' });
  expect(runner).not.toHaveBeenCalled();

  await expect(consume(paired, submit(job))).resolves.toMatchObject({ type: 'job_submit_reply', job_id: job.job_id });
  await vi.waitFor(async () => {
    expect(await consume(paired, status(job.job_id))).toMatchObject({
      type: 'job_status_reply', status: 'succeeded', result: { run_result: successful() },
    });
  });
  await expect(consume(other, status(job.job_id))).resolves.toMatchObject({ type: 'job_error', code: 'job_not_found' });
  await expect(consume(other, cancel(job.job_id))).resolves.toMatchObject({ type: 'job_error', code: 'job_not_found' });
  await expect(consume(paired, submit(job))).resolves.toEqual({ type: 'job_submit_reply', job_id: job.job_id, status: 'succeeded' });
  await expect(consume(paired, submit({ ...job, params: { expect_account: 'different' } })))
    .resolves.toMatchObject({ type: 'job_error', code: 'job_conflict' });
  expect(runner).toHaveBeenCalledOnce();
  expect(runner.mock.calls[0][2]).toMatchObject({ deadlineMs: undefined, session: { origin: 'local', site: 'example', account: 'fixture-reader' } });
  expect(step).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ site: 'example', account: 'fixture-reader' }), paired);
});

it('cancellation fences the running job and waits for cleanup before starting another job on that site', async () => {
  const { consume } = await setup();
  const first = await makeJob('first');
  const next = await makeJob('next');
  let drain!: () => void;
  const cleanUp = new Promise<void>(resolve => { drain = resolve; });
  runner.mockImplementationOnce(async () => { await cleanUp; return successful(first.job_id); });
  runner.mockResolvedValueOnce(successful(next.job_id));
  await consume(paired, submit(first));
  await vi.waitFor(() => { expect(runner).toHaveBeenCalledOnce(); });
  await expect(consume(paired, submit(next))).resolves.toMatchObject({ status: 'queued' });
  await expect(consume(paired, cancel(first.job_id))).resolves.toMatchObject({ type: 'job_cancel_reply', status: 'cancelled' });
  expect(runner.mock.calls[0][2].isCancelled?.()).toBe(true);
  expect(runner).toHaveBeenCalledOnce();
  await expect(consume(paired, status(next.job_id))).resolves.toMatchObject({ status: 'queued' });
  drain();
  await vi.waitFor(async () => {
    expect(await consume(paired, status(next.job_id))).toMatchObject({ type: 'job_status_reply', status: 'succeeded' });
  });
  await expect(consume(paired, status(first.job_id))).resolves.toEqual({
    type: 'job_status_reply', job_id: first.job_id, status: 'cancelled',
  });
});

it('streams compact progress and terminal result in order without awaiting the requester', async () => {
  const seen: Array<[string, JobMessage]> = [];
  const { consume } = await setup((requester, message) => {
    seen.push([requester, message]);
    return new Promise<void>(() => {});
  });
  const job = await makeJob();
  runner.mockImplementationOnce(async (_manifest, _params, _options, _step, send) => {
    send?.({ type: 'step_start', index: 0, total: 1, step_id: 'read', step_type: 'execute_javascript' });
    send?.({
      type: 'step_response', step_id: 'read', step_type: 'execute_javascript',
      response: { success: false, error_msg: 'Request failed for fld_device_secret', result: { data_url: 'raw step bytes' } },
    });
    send?.({ type: 'result', run_result: { output: 'raw result progress' } });
    return {
      ...successful(), status: 'failed', error: { code: 'fixture', message: 'Could not read: fld_device_secret' },
      failure_summary: { error_class: 'engine_error', fingerprint: 'fixture', message: 'Request failed for fld_device_secret' },
    } satisfies JobRunResult;
  });
  await consume(paired, submit(job));
  await vi.waitFor(() => { expect(seen).toHaveLength(3); });
  expect(seen.map(([requester]) => requester)).toEqual([paired, paired, paired]);
  expect(seen[0][1]).toMatchObject({ type: 'job_event', status: 'running', event: { type: 'step_start', index: 0 } });
  expect(seen[1][1]).toMatchObject({
    type: 'job_event', status: 'running', event: { type: 'step_response', response: { success: false, error_msg: 'Request failed for [redacted]' } },
  });
  expect(seen[2][1]).toMatchObject({
    type: 'job_status_reply', status: 'failed', result: { run_result: {
      status: 'failed', output: successful().output, debug: successful().debug,
      error: { message: 'Could not read: [redacted]' }, failure_summary: { message: 'Request failed for [redacted]' },
    } },
  });
  expect(JSON.stringify(seen)).not.toMatch(/fld_device_secret|raw step bytes|raw result progress/);
});

it('returns screenshot bytes only for the pairing whose terminal result owns the artifact', async () => {
  const { consume } = await setup();
  const job = await makeJob();
  runner.mockImplementationOnce(async (_manifest, _params, _options, _step, send) => {
    const uri = send?.({ type: 'screenshot', step_id: 'shot', format: 'png', bytes: new Uint8Array([1, 2, 3]) });
    expect(typeof uri).toBe('string');
    return { ...successful(), artifacts: [{ id: 'shot', kind: 'screenshot', uri, media_type: 'image/png', byte_count: 3 }] };
  });
  await consume(paired, submit(job));
  const final = await vi.waitFor(async () => {
    const result = await consume(paired, status(job.job_id));
    expect(result).toMatchObject({ type: 'job_status_reply', status: 'succeeded' });
    return result;
  });
  if (final.type !== 'job_status_reply' || !final.result) throw new Error('Missing terminal result');
  const [image] = final.result.artifacts;
  expect(image.kind).toBe('screenshot');
  await expect(consume.readArtifactChunk(other, job.job_id, image.id, 0)).resolves.toBeUndefined();
  await expect(consume.readArtifactChunk('unpaired', job.job_id, image.id, 0)).resolves.toBeUndefined();
  await expect(consume.readArtifactChunk(paired, 'another-job', image.id, 0)).resolves.toBeUndefined();
  await expect(consume.readArtifactChunk(paired, job.job_id, image.id, 0))
    .resolves.toMatchObject({ offset: 0, bytes_b64: 'AQID', done: true });
});
