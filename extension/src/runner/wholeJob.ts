import listing from '../../../workflows/reddit/reddit-listing.json';
import { manifestContentHash } from '../fleet/catalog';
import type { FleetJobAssignment, RunResultLike } from '../fleet/contract';
import { brokerStepFunction, loadRunner, type BrokerDispatch } from './index';
import { runWorkflow } from './pkg/rzn_runner.js';

const fields = ['job_id', 'workflow_id', 'workflow_hash', 'params'];
const fleetFields = [...fields, 'lane', 'priority', 'single_delivery', 'lease_expires_at_ms', 'execution_deadline_seconds', 'contract'];
export const REVIEWED_DIGEST = 'sha256:536110a0daa8e5f0b78c46b345071915ee05358c96f4f5ebb29cd738bdcd12d3';

class JobRejection extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
function requireJob(ok: unknown, code: string, reason: string): asserts ok {
  if (!ok) throw new JobRejection(code, reason);
}

export async function validateWholeJob(job: FleetJobAssignment, source: 'local' | 'fleet') {
  const allowed = source === 'local' ? fields : fleetFields;
  requireJob(job && typeof job === 'object' && Object.keys(job).every(k => allowed.includes(k)), 'invalid_job', 'Unexpected job fields');
  requireJob(typeof job.job_id === 'string' && job.job_id.trim().length > 0, 'invalid_job', 'Missing job ID');
  if (source === 'fleet') {
    requireJob(job.lane === 'mine' && Number.isSafeInteger(job.lease_expires_at_ms) && job.lease_expires_at_ms > Date.now(), 'outside_grant', 'A current personal fleet lease is required');
  }
  requireJob(job.workflow_id === listing.id && job.workflow_hash === REVIEWED_DIGEST && 'sha256:' + await manifestContentHash(listing) === REVIEWED_DIGEST, 'workflow_digest_mismatch', 'Job must select the packaged reddit/listing revision');
  const p = job.params as Record<string, unknown>;
  requireJob(p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).every(k => Object.prototype.hasOwnProperty.call(listing.params.properties, k)), 'invalid_inputs', 'Unknown listing inputs');
  requireJob(typeof p.subreddit === 'string' && /^[a-zA-Z0-9_]+$/.test(p.subreddit)
    && (p.sort === undefined || ['top', 'hot'].includes(String(p.sort)) && typeof p.sort === 'string')
    && (p.time === undefined || listing.params.properties.time.enum_values.includes(String(p.time)) && typeof p.time === 'string')
    && (p.limit === undefined || Number.isSafeInteger(p.limit))
    && (p.after === undefined || typeof p.after === 'string' && /^[a-zA-Z0-9_]*$/.test(p.after)), 'invalid_inputs', 'Invalid typed listing inputs');
  return p;
}

export async function resultHash(result: RunResultLike) {
  return 'sha256:' + await manifestContentHash({status: result.status, output: result.output ?? null, error: result.error ?? null});
}

export function createWholeJobConsumer(dispatch: BrokerDispatch, onInvoke: (id: string) => void) {
  const step = brokerStepFunction(dispatch);
  return async (job: FleetJobAssignment, source: 'local' | 'fleet', deadlineMs = 90_000, isCancelled = () => false) => {
    let result: RunResultLike;
    try {
      const params = await validateWholeJob(job, source);
      await loadRunner();
      const remaining = source === 'fleet' ? Math.min(deadlineMs, job.lease_expires_at_ms - Date.now()) : deadlineMs;
      requireJob(remaining > 0 && !isCancelled(), 'outside_grant', 'Expired or cancelled before execution');
      onInvoke(job.job_id);
      result = await runWorkflow(listing, params, {source, runId: job.job_id, workflowHash: job.workflow_hash, deadlineMs: remaining, isCancelled}, step, () => {});
    } catch (error: any) {
      result = {version: 'rzn.run_result', run_id: job?.job_id ?? '', workflow_id: job?.workflow_id ?? '', status: 'failed', error: {code: error?.code || 'runner_failed', message: error?.message || String(error)}};
    }
    return {job_id: result.run_id, workflow_hash: job?.workflow_hash ?? '', status: result.status, result_hash: await resultHash(result), run_result: result};
  };
}
