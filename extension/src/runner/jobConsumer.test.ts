import { describe, expect, it, vi } from 'vitest';
import listing from '../../../workflows/reddit/reddit-listing.json';
import arxiv from '../../tests/fixtures/timing/arxiv/arxiv-search.json';
import app from '../../tests/fixtures/timing/appstore/app-details.json';
import { manifestContentHash, type JobEnvelope, type JobRunResult, type JsonObject } from '../fleet/contract';
import { resolveWholeJob, runWholeJob } from './jobConsumer';
import type { RunOptions, StepFunction } from './index';

// These tests isolate job dispatch at the single WASM call boundary. The browser fixture suite
// exercises the real WASM, browser session and resulting page output.
vi.mock('./index', () => ({ runWithStep: vi.fn() }));

const cases: { manifest: JsonObject; params: JsonObject; golden: JsonObject }[] = [
  { manifest: listing, params: { subreddit: 'fixture' }, golden: { items: [{ title: 'A local thread' }], next_cursor: null } },
  { manifest: arxiv, params: { search_query: 'fixture paper' }, golden: { results: [{ title: 'A fixture paper', authors: ['A. Author'] }] } },
  { manifest: app, params: { app_id: '123' }, golden: { name: 'Fixture app', reviews: [{ rating: 5 }, { rating: 4 }] } },
];
const now = () => 1_720_000_000_000;
const paired = { source: 'local', paired: true } as const;
const cloud = { source: 'cloud', lane: 'mine', leaseExpiresAtMs: now() + 30_000 } as const;

async function envelope(manifest: JsonObject, params: JsonObject): Promise<JobEnvelope> {
  const workflow_hash = await manifestContentHash(manifest);
  return { job_id: `fixture-${manifest.system}`, workflow_id: String(manifest.id), workflow_hash, params, options: {}, manifest };
}

function runner(output: JsonObject) {
  return vi.fn(async (manifest: JsonObject, _params: JsonObject, opts: RunOptions, step: StepFunction): Promise<JobRunResult> => {
    await step('browser.session_open', opts.session, 5000);
    return {
      version: 'rzn.run_result', run_id: opts.runId, workflow_id: String(manifest.id), status: 'succeeded', output,
      warnings: [{ code: 'fixture_warning', message: 'Fixture warning' }],
      steps: [{ step_id: 'fixture', status: 'succeeded', output }],
      debug: { trace_id: 'fixture_trace' },
      artifacts: [{ id: 'fixture-image', kind: 'screenshot', uri: 'opfs:fixture.png', byte_count: 5 }],
    };
  });
}

describe('source-bound whole-job consumer', () => {
  it.each(cases)('any_workflow_local_job: $manifest.id', async ({ manifest, params, golden }) => {
    const job = await envelope(manifest, params);
    const loadManifest = vi.fn();
    const step = vi.fn();
    const run = runner(golden);
    const resolved = await resolveWholeJob(job, paired, { loadManifest, now });
    // The caller cannot swap executable bytes while a resolved job is waiting for a slot.
    job.manifest = { ...manifest, name: 'different revision' };
    const result = await runWholeJob(resolved, { run, step, now });
    expect(loadManifest).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0].slice(0, 2)).toEqual([manifest, params]);
    expect(run.mock.calls[0][2]).toMatchObject({ deadlineMs: undefined, session: { site: manifest.system } });
    expect(result.run_result).toMatchObject({
      output: golden, warnings: [{ code: 'fixture_warning' }], steps: [{ output: golden }], debug: { trace_id: 'fixture_trace' },
    });
    expect(result.artifacts).toEqual([{ id: 'fixture-image', kind: 'screenshot', uri: 'opfs:fixture.png', byte_count: 5 }]);
    expect(result.result_hash).toBe(await manifestContentHash(result.run_result));
    expect(step).toHaveBeenCalledOnce();
  });

  it.each(cases)('any_workflow_cloud_job: $manifest.id', async ({ manifest, params, golden }) => {
    const { manifest: _, ...job } = await envelope(manifest, params);
    const loadManifest = vi.fn(async (id: string, hash: string) =>
      id === manifest.id && hash === job.workflow_hash ? manifest : undefined);
    const step = vi.fn();
    const run = runner(golden);
    const resolved = await resolveWholeJob({ ...job, options: { deadline_ms: now() + 60_000 } }, cloud, { loadManifest, now });
    const result = await runWholeJob(resolved, { run, step, now });
    expect(loadManifest).toHaveBeenCalledExactlyOnceWith(job.workflow_id, job.workflow_hash);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][2]).toMatchObject({ deadlineMs: 30_000, session: { origin: 'fleet' } });
    expect(result.run_result.output).toEqual(golden);
  });

  it('job_refused_before_site_access', async () => {
    const job = await envelope(cases[0].manifest, cases[0].params);
    const { manifest: _, ...cloudJob } = job;
    const step = vi.fn();
    const run = runner({});
    const attempt = async (raw: unknown, context: Parameters<typeof resolveWholeJob>[1], loadManifest = vi.fn(async () => job.manifest)) =>
      runWholeJob(await resolveWholeJob(raw, context, { loadManifest, now }), { run, step, now });

    const noLookup = vi.fn();
    await expect(attempt(job, cloud, noLookup)).rejects.toMatchObject({ code: 'manifest_forbidden' });
    await expect(attempt(cloudJob, { ...cloud, lane: 'pool' }, noLookup)).rejects.toMatchObject({ code: 'outside_grant' });
    await expect(attempt(cloudJob, { ...cloud, lane: 'team' }, noLookup)).rejects.toMatchObject({ code: 'outside_grant' });
    await expect(attempt(job, { ...paired, paired: false }, noLookup)).rejects.toMatchObject({ code: 'outside_grant' });
    for (const options of [{tab_ref: 'rzn://browser/test/tab/5'}, {keep_tab_open: true}]) {
      await expect(attempt({...cloudJob, options}, cloud, noLookup)).rejects.toMatchObject({ code: 'outside_grant' });
    }
    expect(noLookup).not.toHaveBeenCalled();
    await expect(attempt(cloudJob, cloud, vi.fn(async () => undefined))).rejects.toMatchObject({ code: 'catalog_lookup_failed' });
    await expect(attempt(cloudJob, cloud, vi.fn(async () => ({ ...job.manifest, name: 'cache mismatch' }))))
      .rejects.toMatchObject({ code: 'manifest_mismatch' });
    await expect(attempt({ ...job, workflow_hash: 'a'.repeat(64) }, paired)).rejects.toMatchObject({ code: 'manifest_mismatch' });
    await expect(attempt({ ...job, params: { ...job.params, undeclared: 'secret' } }, paired)).rejects.toMatchObject({ code: 'invalid_inputs' });
    await expect(attempt({ ...cloudJob, params: { undeclared: 'secret' } }, cloud))
      .rejects.toMatchObject({ code: 'invalid_inputs', message: 'invalid_inputs' });
    expect(run).not.toHaveBeenCalled();
    expect(step).not.toHaveBeenCalled();
  });

  it('maps the complete local options and uses the manifest account expectation', async () => {
    const fixture: JsonObject = { ...listing, params: { properties: {
      expect_account: { kind: 'string', default: 'alice' },
    } } };
    const input = await envelope(fixture, {});
    const job: JobEnvelope = { ...input, options: {
      deadline_ms: now() + 50, snapshot: 'on-error', keep_tab_open: true,
      tab_ref: 'rzn://browser/test/tab/5', screenshots: true, approval_mode: 'notify',
      continue_on_timeout: true, step_rpc_grace_ms: 400,
    } };
    const step = vi.fn();
    const run = runner({});
    const resolved = await resolveWholeJob(job, paired, { now });
    await runWholeJob(resolved, { step, run, now });
    expect(run.mock.calls[0][2]).toMatchObject({
      deadlineMs: 50, snapshotMode: 'on_error', approvalMode: 'notify', continueOnTimeout: true,
      screenshots: true, stepRpcGraceMs: 400,
      session: { site: fixture.system, account: 'alice', tabRef: 'rzn://browser/test/tab/5', retainTabOnClose: true },
    });
    run.mockClear();
    await expect(runWholeJob(resolved, { step, run, now: () => now() + 50 }))
      .rejects.toMatchObject({ code: 'execution_deadline_exceeded' });
    expect(run).not.toHaveBeenCalled();
  });
});
