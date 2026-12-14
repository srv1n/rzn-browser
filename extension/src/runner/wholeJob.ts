import listing from '../../../workflows/reddit/reddit-listing.json';
import { manifestContentHash } from '../fleet/catalog';
import type { FleetJobAssignment, RunResultLike } from '../fleet/contract';
import { projectWholeJobResult } from '../fleet/resultPrivacy';
import {
  demoPersonalRead, permitsPersonalRead, requireJob, REVIEWED_DIGEST, verifiedRevision, type PersonalReadGrant,
} from '../fleet/scriptAuthority';
import { type OwnedWorkflowTabs, listingWorkTabPolicy } from '../workflowTabLifecycle';
import { brokerStepFunction, loadRunner, runWithStep, type BrokerDispatch, type RunOptions, type RunnerEventSink } from './index';

const fields = ['job_id', 'workflow_id', 'workflow_hash', 'params'];
const fleetFields = [...fields, 'lane', 'priority', 'single_delivery', 'lease_expires_at_ms', 'execution_deadline_seconds', 'contract'];
export { REVIEWED_DIGEST };
type Source = 'local' | 'fleet';
type ReadPersonalGrant = () => PersonalReadGrant | null;
/** Trusted in-worker inputs; these are never taken from the job envelope. */
type WholeJobRunOptions = Pick<RunOptions, 'approvalMode' | 'continueOnTimeout' | 'stepRpcGraceMs' | 'snapshotMode' | 'screenshots'> & {
  tabRef?: string;
  retainTabOnClose?: boolean;
  onEvent?: RunnerEventSink;
};

async function resolveWholeJob(job: FleetJobAssignment, source: Source, personalGrant: ReadPersonalGrant) {
  requireJob(source === 'local' || source === 'fleet', 'outside_grant', 'Unknown transport');
  const allowed = source === 'local' ? fields : fleetFields;
  requireJob(job && typeof job === 'object' && Object.keys(job).every(k => allowed.includes(k)), 'invalid_job', 'Unexpected job fields');
  requireJob(typeof job.job_id === 'string' && job.job_id.trim().length > 0, 'invalid_job', 'Missing job ID');
  if (source === 'fleet') {
    requireJob(job.lane === 'mine' && Number.isSafeInteger(job.lease_expires_at_ms) && job.lease_expires_at_ms > Date.now(), 'outside_grant', 'A current personal fleet lease is required');
    requireJob(permitsPersonalRead(personalGrant(), Date.now()), 'outside_grant', 'Personal read is not approved');
    requireJob((job.contract == null || job.contract === listing.result.contract)
      && (job.priority === undefined || Number.isSafeInteger(job.priority))
      && (job.single_delivery === undefined || typeof job.single_delivery === 'boolean')
      && (job.execution_deadline_seconds === undefined || Number.isSafeInteger(job.execution_deadline_seconds) && job.execution_deadline_seconds > 0),
      'invalid_job', 'Invalid fleet metadata');
  }
  requireJob(job.workflow_id === 'reddit/listing' && job.workflow_hash === REVIEWED_DIGEST, 'workflow_digest_mismatch', 'Job must select the packaged reddit/listing revision');
  const p = job.params as Record<string, unknown>;
  requireJob(p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).every(k => Object.prototype.hasOwnProperty.call(listing.params.properties, k)), 'invalid_inputs', 'Unknown listing inputs');
  requireJob(typeof p.subreddit === 'string' && /^[a-zA-Z0-9_]+$/.test(p.subreddit)
    && (p.sort === undefined || ['top', 'hot'].includes(String(p.sort)) && typeof p.sort === 'string')
    && (p.time === undefined || listing.params.properties.time.enum_values.includes(String(p.time)) && typeof p.time === 'string')
    && (p.limit === undefined || Number.isSafeInteger(p.limit))
    && (p.after === undefined || typeof p.after === 'string' && /^[a-zA-Z0-9_]*$/.test(p.after)), 'invalid_inputs', 'Invalid typed listing inputs');
  const manifest = await verifiedRevision(listing, job.workflow_id, REVIEWED_DIGEST);
  return { manifest, params: p };
}

export async function validateWholeJob(job: FleetJobAssignment, source: Source, personalGrant: ReadPersonalGrant = () => demoPersonalRead) {
  return (await resolveWholeJob(structuredClone(job), source, personalGrant)).params;
}

export async function resultHash(result: RunResultLike) {
  return 'sha256:' + await manifestContentHash({status: result.status, output: result.output ?? null, error: result.error ?? null});
}

export function createWholeJobConsumer(
  dispatch: BrokerDispatch,
  onInvoke: (id: string) => void,
  workTabs?: OwnedWorkflowTabs,
  personalGrant: ReadPersonalGrant = () => demoPersonalRead,
) {
  return async (
    job: FleetJobAssignment, source: Source, deadlineMs = 90_000, cancelled = () => false, requesterId = '',
    { onEvent, tabRef, retainTabOnClose, ...options }: WholeJobRunOptions = {},
  ) => {
    let result: RunResultLike;
    try {
      job = structuredClone(job);
      const { manifest, params } = await resolveWholeJob(job, source, personalGrant);
      const isCancelled = () => cancelled() || source === 'fleet' &&
        (job.lease_expires_at_ms <= Date.now() || !permitsPersonalRead(personalGrant(), Date.now()));
      await loadRunner();
      const remaining = source === 'fleet' ? Math.min(deadlineMs, job.lease_expires_at_ms - Date.now()) : deadlineMs;
      requireJob(remaining > 0 && !isCancelled(), 'outside_grant', 'Expired or cancelled before execution');
      const step = brokerStepFunction(dispatch, isCancelled, workTabs && {
        tabs: workTabs,
        scope: {source, requesterId, system: manifest.system, account: 'guest', workflowHash: job.workflow_hash, policy: listingWorkTabPolicy},
      });
      onInvoke(job.job_id);
      result = await runWithStep(manifest, params, {
        ...options,
        source, runId: job.job_id, workflowHash: job.workflow_hash, deadlineMs: remaining, isCancelled,
        session: {
          origin: source, jobId: job.job_id, tabRef,
          retainTabOnClose: retainTabOnClose ?? Boolean(workTabs),
          ...(workTabs && { account: 'guest', site: listingWorkTabPolicy.site }),
        },
      }, step, onEvent);
    } catch (error: any) {
      result = {version: 'rzn.run_result', run_id: job?.job_id ?? '', workflow_id: job?.workflow_id ?? '', status: 'failed', error: {code: error?.code || 'runner_failed', message: error?.message || String(error)}};
    }
    result = projectWholeJobResult(result, job?.job_id ?? '');
    return {job_id: result.run_id, workflow_hash: job?.workflow_hash ?? '', status: result.status, result_hash: await resultHash(result), run_result: result};
  };
}
