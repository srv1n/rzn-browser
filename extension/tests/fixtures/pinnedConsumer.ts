import listing from '../../../workflows/reddit/reddit-listing.json';
import { manifestContentHash } from '../../src/fleet/catalog';
import type { FleetJobAssignment, RunResultLike } from '../../src/fleet/contract';
import { MAX_RESULT_BYTES, safeFailureClass } from '../../src/fleet/resultPrivacy';
import { requireJob, verifiedRevision } from '../../src/fleet/scriptAuthority';
import { type OwnedWorkflowTabs, listingWorkTabPolicy } from '../../src/workflowTabLifecycle';
import { brokerStepFunction, loadRunner, runWithStep, type BrokerDispatch, type RunOptions, type RunnerEventSink } from '../../src/runner/index';

const fields = ['job_id', 'workflow_id', 'workflow_hash', 'params'];
const fleetFields = [...fields, 'lane', 'priority', 'single_delivery', 'lease_expires_at_ms', 'execution_deadline_seconds', 'contract'];
export const REVIEWED_DIGEST = 'sha256:33a36b238a5a0bcc755e1362d2c0db357719b0aa2a0a48ffbc82cf4b2b0c9085';

export interface PersonalReadGrant {
  namespace: 'personal';
  workflowId: string;
  digest: string;
  origin: string;
  account: string;
  effect: 'reviewed_public_read';
  expiresAtMs?: number;
}

// Preinstalled only in the isolated fixture. A catalog entry, manifest effect
// declaration or local enrollment is never a personal-cloud grant.
export const demoPersonalRead: Readonly<PersonalReadGrant> = Object.freeze({
  namespace: 'personal',
  workflowId: 'reddit/listing',
  digest: REVIEWED_DIGEST,
  origin: 'https://old.reddit.com',
  account: 'guest',
  effect: 'reviewed_public_read',
});

export function permitsPersonalRead(grant: PersonalReadGrant | null, now: number): boolean {
  return grant?.namespace === 'personal'
    && grant.workflowId === demoPersonalRead.workflowId
    && grant.digest === REVIEWED_DIGEST
    && grant.origin === demoPersonalRead.origin
    && grant.account === demoPersonalRead.account
    && grant.effect === 'reviewed_public_read'
    && (grant.expiresAtMs === undefined || Number.isSafeInteger(grant.expiresAtMs) && grant.expiresAtMs > now);
}

const MAX_LISTING_ROWS = 100;
const MAX_FIELD_LENGTH = 1024;
const STOP_REASONS = ['continue', 'exhausted', 'limit', 'auth', 'challenge', 'error'];
const ACCOUNT_CONTEXTS = ['public', 'account', 'unknown'];

type Fields = Record<string, unknown>;
const object = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
const text = (value: unknown) =>
  typeof value === 'string' && value.length <= MAX_FIELD_LENGTH ? value : undefined;
const count = (value: unknown) => Number.isSafeInteger(value) ? value : undefined;
const flag = (value: unknown) => typeof value === 'boolean' ? value : undefined;

function link(value: unknown) {
  const raw = text(value);
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) return raw;
  } catch { /* malformed links are outside the reviewed output */ }
}

function selected(value: Fields): Fields | undefined {
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function label(value: unknown) {
  const {id, name, url} = object(value);
  return selected({id: text(id), name: text(name), url: link(url)});
}

function listingOutput(value: unknown) {
  const page = object(value);
  if (page.type !== 'rzn.items/v2' || page.listing !== 'feed' || !Array.isArray(page.items)
    || page.items.length > MAX_LISTING_ROWS) return undefined;
  if (page.items.some(item => {
    const key = object(item).key;
    return typeof key !== 'string' || !/^reddit:thread:[a-zA-Z0-9]{1,32}$/.test(key);
  })) return undefined;
  // The runner's listing check always settles stop_reason and account; a page without them was not checked.
  if (!STOP_REASONS.includes(page.stop_reason as string)) return undefined;
  const account = object(page.account);
  if (!ACCOUNT_CONTEXTS.includes(account.context as string)) return undefined;
  const ref = account.context === 'account' && typeof account.ref === 'string' && /^reddit:[a-z0-9_-]{1,32}$/.test(account.ref)
    ? account.ref : undefined;
  if (account.context === 'account' && !ref) return undefined;
  return {
    type: 'rzn.items/v2',
    listing: 'feed',
    next_cursor: typeof page.next_cursor === 'string' && /^[a-zA-Z0-9_]{1,128}$/.test(page.next_cursor)
      ? page.next_cursor : null,
    stop_reason: page.stop_reason,
    account: ref ? {context: 'account', ref} : {context: account.context},
    items: page.items.map(item => {
      const row = object(item);
      const fields = object(row.fields);
      const counts = object(row.counts);
      return selected({
        type: row.type === 'rzn.item/v2' ? row.type : undefined,
        key: typeof row.key === 'string' && /^reddit:thread:[a-zA-Z0-9]{1,32}$/.test(row.key) ? row.key : undefined,
        kind: row.kind === 'thread' ? row.kind : undefined,
        url: link(row.url),
        title: text(row.title),
        author: label(row.author),
        published_at: text(row.published_at),
        published_in: label(row.published_in),
        fields: selected({flair: text(fields.flair), domain: text(fields.domain), link: link(fields.link),
          is_self: flag(fields.is_self), over_18: flag(fields.over_18)}),
        counts: selected({score: count(counts.score), comments: count(counts.comments)}),
      });
    }).filter(item => item && typeof item.key === 'string'),
  };
}

const messages = new Map([
  ['invalid_job', 'Invalid job envelope'],
  ['invalid_inputs', 'Invalid listing inputs'],
  ['outside_grant', 'Job is outside the current grant'],
  ['workflow_digest_mismatch', 'Workflow differs from the approved revision'],
  ['RUNNER_WASM_LOAD_FAILED', 'Runner module could not be loaded'],
  ['execution_deadline_exceeded', 'Execution deadline exceeded'],
  ['cancelled', 'Workflow was cancelled'],
  ['invalid_listing_output', 'Runner did not return listing output'],
  ['SITE_CHALLENGE', 'The site requires verification'],
  ['runner_failed', 'Workflow failed'],
]);

export function projectWholeJobResult(raw: RunResultLike, runId: string): RunResultLike {
  const base = {version: 'rzn.run_result', run_id: runId, workflow_id: 'reddit/listing'};
  if (raw.status === 'succeeded') {
    const output = listingOutput(raw.output);
    return output && new TextEncoder().encode(JSON.stringify(output)).byteLength <= MAX_RESULT_BYTES
      ? {...base, status: 'succeeded', output}
      : {...base, status: 'failed', error: {code: 'invalid_listing_output', message: messages.get('invalid_listing_output')}};
  }
  const status = raw.status === 'cancelled' || raw.status === 'timed_out' || raw.status === 'policy_blocked'
    ? raw.status : 'failed';
  const rawCode = object(raw.error).code;
  const code = typeof rawCode === 'string' && messages.has(rawCode) ? rawCode
    : status === 'timed_out' ? 'execution_deadline_exceeded' : status === 'cancelled' ? 'cancelled' : 'runner_failed';
  const message = messages.get(code)!;
  const summary = object(raw.failure_summary);
  const errorClass = safeFailureClass(summary.error_class);
  const step = summary.failing_step_index;
  const fingerprint = summary.fingerprint;
  return {
    ...base, status, error: {code, message},
    ...(errorClass && typeof fingerprint === 'string' && /^[0-9a-f]{16}$/.test(fingerprint)
      ? {failure_summary: {error_class: errorClass, fingerprint, message,
        ...(typeof step === 'number' && Number.isSafeInteger(step) && step >= 0 && step < 3
          ? {failing_step_index: step} : {})}}
      : {}),
  };
}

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
    && (p.cursor === undefined || typeof p.cursor === 'string' && /^[a-zA-Z0-9_]*$/.test(p.cursor))
    // The personal grant is for the guest account; an account pin is outside it.
    && p.expect_account === undefined, 'invalid_inputs', 'Invalid typed listing inputs');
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
