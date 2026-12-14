import { describe, expect, it } from 'vitest';
import type { JobResult, JobRunResult } from '../fleet/jobContract';
import { createJobArtifactStore, JOB_ARTIFACT_CHUNK_BYTES } from './artifactStore';

function result(run: Partial<JobRunResult> = {}): JobResult {
  return {
    run_result: { version: 'rzn.run_result', run_id: 'job', workflow_id: 'fixture/read', status: 'succeeded', ...run },
    workflow_hash: 'a'.repeat(64), result_hash: 'b'.repeat(64), artifacts: [],
  };
}

const decode = (b64: string) => Uint8Array.from(atob(b64), char => char.charCodeAt(0));

describe('job artifact store', () => {
  it('captures a screenshot synchronously and gives chunks only to its requester and job', async () => {
    const store = createJobArtifactStore();
    const job = store.open('requester-a', 'job');
    const second = store.open('requester-b', 'job');
    const pixels = new Uint8Array(JOB_ARTIFACT_CHUNK_BYTES + 3).fill(127);
    const ref = job.captureScreenshot({ type: 'screenshot', step_id: 'capture', format: 'png', bytes: pixels });
    expect(ref).toMatch(/^rzn-artifact:/);
    expect(job.captureScreenshot({ type: 'step_start' })).toBeUndefined();
    expect(store.readChunk('requester-a', 'job', 'capture', 0)).toBeUndefined();
    // Future changes to the producer's view cannot alter the captured image.
    pixels.fill(0);
    const b = second.captureScreenshot({ type: 'screenshot', step_id: 'capture', format: 'png', bytes: new Uint8Array([8]) });
    expect(b).not.toBe(ref);
    const completed = await job.finalize(result());
    await second.finalize(result());
    expect(completed.artifacts).toEqual([{
      id: 'capture', kind: 'screenshot', uri: ref, media_type: 'image/png',
      byte_count: JOB_ARTIFACT_CHUNK_BYTES + 3, sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    }]);

    const first = store.readChunk('requester-a', 'job', 'capture', 0)!;
    const tail = store.readChunk('requester-a', 'job', 'capture', JOB_ARTIFACT_CHUNK_BYTES)!;
    expect(first).toMatchObject({ artifact: completed.artifacts[0], offset: 0, done: false });
    expect(decode(first.bytes_b64).every(byte => byte === 127)).toBe(true);
    expect(decode(first.bytes_b64).length).toBe(JOB_ARTIFACT_CHUNK_BYTES);
    expect(tail.done).toBe(true);
    expect(decode(tail.bytes_b64)).toEqual(new Uint8Array([127, 127, 127]));
    expect(store.readChunk('requester-a', 'job', 'capture', pixels.length)).toBeUndefined();
    expect(store.readChunk('requester-a', 'different-job', 'capture', 0)).toBeUndefined();
    expect(store.readChunk('requester-c', 'job', 'capture', 0)).toBeUndefined();
    expect(store.readChunk('requester-b', 'job', 'capture', 0)?.artifact.uri).toBe(b);
  });

  it('stores snapshot JSON without displacing a screenshot with the same ID', async () => {
    const store = createJobArtifactStore();
    const job = store.open('owner', 'job');
    job.captureScreenshot({ type: 'screenshot', step_id: 'snapshot', format: 'jpeg', bytes: new Uint8Array([1, 2]) });
    const frames = [{step_id: 'read', dom_excerpt: 'fixture', dom_hash: '4'}];
    const original = result({debug: {raw: {snapshots: frames, platform: 'linux'}}});
    const final = await job.finalize(original);
    expect(final.run_result).toEqual(original.run_result);
    expect(final.artifacts.map(({id, kind}) => [id, kind])).toEqual([
      ['snapshot', 'screenshot'], ['snapshot-2', 'snapshot'],
    ]);
    const chunk = store.readChunk('owner', 'job', 'snapshot-2', 0)!;
    expect(JSON.parse(new TextDecoder().decode(decode(chunk.bytes_b64)))).toEqual({ snapshots: frames });
  });

  it('keeps a 5 MiB structured output inline and spills larger results as original UTF-8 JSON', async () => {
    const store = createJobArtifactStore();
    const inline = result({output: {body: 'x'.repeat(5 * 1024 * 1024)}});
    expect(await store.open('owner', 'inline').finalize(inline)).toEqual(inline);

    const large = result({output: {body: 'é'.repeat(4 * 1024 * 1024)}});
    const original = JSON.stringify(large.run_result);
    const final = await store.open('owner', 'large').finalize(large);
    expect(final.result_hash).toBe(large.result_hash);
    expect(final.run_result).not.toHaveProperty('output');
    expect(final.artifacts).toHaveLength(1);
    const [ref] = final.artifacts;
    expect(ref.kind).toBe('oversize_output');
    const received = new Uint8Array(ref.byte_count!);
    for (let at = 0; at < received.length;) {
      const chunk = store.readChunk('owner', 'large', ref.id, at)!;
      const payload = decode(chunk.bytes_b64);
      received.set(payload, at);
      at += payload.byteLength;
      expect(chunk.done).toBe(at === received.length);
    }
    expect(new TextDecoder().decode(received)).toBe(original);
  });

  it('rejects a result above the hard byte limit and drops its partial artifacts', async () => {
    const store = createJobArtifactStore({ inlineBytes: 128, hardBytes: 256 });
    const job = store.open('owner', 'job');
    job.captureScreenshot({ type: 'screenshot', step_id: 'capture', format: 'png', bytes: new Uint8Array([1]) });
    await expect(job.finalize(result({output: 'é'.repeat(200)}))).rejects.toMatchObject({code: 'result_too_large'});
    expect(store.readChunk('owner', 'job', 'capture', 0)).toBeUndefined();
    expect(() => store.open('owner', 'job')).not.toThrow();
  });

  it('bounds retained bytes and expires results after the reconnect window', async () => {
    let now = 0;
    const store = createJobArtifactStore({ now: () => now, capacityBytes: 2 });
    const screenshot = {type: 'screenshot', step_id: 'capture', format: 'webp', bytes: new Uint8Array([1, 2])};
    const first = store.open('owner', 'first', 5_000);
    const next = store.open('owner', 'next');
    first.captureScreenshot(screenshot);
    await first.finalize(result());
    expect(() => next.captureScreenshot(screenshot)).toThrow('artifact_store_full');
    now = 120_000;
    expect(store.readChunk('owner', 'first', 'capture', 0)).toBeDefined();
    now = 125_000;
    expect(store.readChunk('owner', 'first', 'capture', 0)).toBeUndefined();
    expect(next.captureScreenshot(screenshot)).toMatch(/^rzn-artifact:/);
    next.discard();
    expect(() => next.captureScreenshot(screenshot)).toThrow('invalid_artifact');
  });
});
