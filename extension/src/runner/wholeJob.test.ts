import { describe, expect, it, vi } from 'vitest';
import { createWholeJobConsumer, REVIEWED_DIGEST, validateWholeJob } from '../../tests/fixtures/pinnedConsumer';

const job = {job_id: 'cli-1', workflow_id: 'reddit/listing', workflow_hash: REVIEWED_DIGEST, params: {subreddit: 'NewParents', limit: 2}};

describe('pinned whole jobs', () => {
  it('accepts the same typed inputs from the native port and a current personal lease', async () => {
    expect(await validateWholeJob(job, 'local')).toEqual(job.params);
    expect(await validateWholeJob({...job, lane: 'mine', lease_expires_at_ms: Date.now() + 10000}, 'fleet')).toEqual(job.params);
  });
  it.each([
    {workflow_hash: 'sha256:' + '0'.repeat(64)}, {manifest: {}}, {callback_url: 'https://example.invalid'},
    {params: {subreddit: 'NewParents', limit: '2'}}, {params: {subreddit: '../other'}},
  ])('rejects unsupported native requests before any runner invocation', async change => {
    const dispatch = vi.fn();
    const invoke = vi.fn();
    const result = await createWholeJobConsumer(dispatch, invoke)({...job, ...change}, 'local');
    expect(result).toMatchObject({job_id: job.job_id, status: 'failed', run_result: {status: 'failed'}});
    expect(invoke).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('rejects shared or expired assignments', async () => {
    await expect(validateWholeJob({...job, lease_expires_at_ms: Date.now()+10000}, 'fleet')).rejects.toThrow('personal fleet lease');
    await expect(validateWholeJob({...job, lane: 'pool', lease_expires_at_ms: Date.now() + 10000}, 'fleet')).rejects.toThrow('personal fleet lease');
    await expect(validateWholeJob({...job, lane: 'mine', lease_expires_at_ms: 1}, 'fleet')).rejects.toThrow('personal fleet lease');
  });
});

it('returns a correlated failure without dispatching page work if the packaged WASM is missing', async () => {
  const invoke = vi.fn();
  const dispatch = vi.fn();
  vi.stubGlobal('chrome', {runtime: {getManifest: () => ({}), getURL: (s: string) => s}});
  vi.stubGlobal('fetch', async () => new Response(null, {status: 404}));
  try {
    const outcome = await createWholeJobConsumer(dispatch, invoke)(job, 'local');
    expect(outcome).toMatchObject({
      job_id: job.job_id, status: 'failed',
      run_result: {error: {code: 'RUNNER_WASM_LOAD_FAILED'}},
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
