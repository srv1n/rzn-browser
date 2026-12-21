import {
  bindJobManifest, JobContractError, manifestContentHash, parseJobEnvelope,
  type JobEnvelope, type JobResult, type JobRunResult, type JsonObject, type JsonValue,
} from '../fleet/contract';
import { runWithStep, type RunOptions, type RunnerEventSink, type StepFunction } from './index';

type Cancellation = { account?: string; isCancelled?: () => boolean };
/** Constructed by the receiving transport. None of these fields come from the job envelope. */
export type WholeJobContext = Cancellation & (
  | { source: 'local'; paired: boolean }
  | { source: 'cloud'; lane: string; leaseExpiresAtMs: number }
);

interface ResolverDeps {
  /** The fleet catalog's exact ID/hash lookup; never resolve the latest version by ID. */
  loadManifest?: (workflowId: string, workflowHash: string) => Promise<unknown>;
  now?: () => number;
}

const checked = Symbol('resolved whole job');
export interface ResolvedWholeJob {
  readonly [checked]: true;
  readonly source: WholeJobContext['source'];
  readonly job: JobEnvelope;
  readonly manifest: JsonObject;
  readonly site: string;
  readonly account?: string;
  readonly deadlineAt?: number;
  readonly isCancelled?: () => boolean;
}

export class JobConsumerError extends Error {
  constructor(readonly code: string, message = code) { super(message); }
}

const object = (value: JsonValue | undefined): JsonObject | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;
const owns = (record: object | undefined, key: string) =>
  record !== undefined && Object.prototype.hasOwnProperty.call(record, key);

function freezeJson<T extends JsonValue>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(freezeJson);
    Object.freeze(value);
  }
  return value;
}

/** Resolve the immutable executable revision and its browser scope before reserving a tab. */
export async function resolveWholeJob(
  raw: unknown, context: WholeJobContext, deps: ResolverDeps = {},
): Promise<ResolvedWholeJob> {
  const { source, account, isCancelled } = context;
  const now = deps.now ?? Date.now;
  const lease = source === 'cloud' ? context.leaseExpiresAtMs : undefined;
  if (source === 'local' ? context.paired !== true : context.lane !== 'mine') {
    throw new JobConsumerError('outside_grant');
  }
  if (source === 'cloud' && (lease === undefined || !Number.isSafeInteger(lease) || lease <= now())) {
    throw new JobConsumerError('execution_deadline_exceeded');
  }

  let job: JobEnvelope;
  try {
    job = await parseJobEnvelope(raw, source);
  } catch (error) {
    if (source === 'cloud' && error instanceof JobContractError) throw new JobConsumerError(error.code);
    throw error;
  }

  const deadlineAt = lease === undefined ? job.options.deadline_ms : Math.min(job.options.deadline_ms ?? lease, lease);
  const assertCurrent = () => {
    if (isCancelled?.()) throw new JobConsumerError('cancelled');
    if (deadlineAt !== undefined && deadlineAt <= now()) throw new JobConsumerError('execution_deadline_exceeded');
  };
  assertCurrent();

  let manifest = job.manifest;
  if (source === 'cloud') {
    // Only the paired local transport can borrow or retain a browser tab.
    if (job.options.tab_ref !== undefined || job.options.keep_tab_open) {
      throw new JobConsumerError('outside_grant');
    }
    const lookup = deps.loadManifest;
    if (!lookup) throw new JobConsumerError('outside_grant');
    let found: unknown;
    try {
      found = await lookup(job.workflow_id, job.workflow_hash);
    } catch {
      throw new JobConsumerError('catalog_lookup_failed');
    }
    if (found == null) throw new JobConsumerError('catalog_lookup_failed');
    try {
      manifest = await bindJobManifest(found, job);
    } catch {
      throw new JobConsumerError('manifest_mismatch');
    }
  }
  assertCurrent();
  if (!manifest) throw new JobConsumerError('manifest_required');
  const site = text(manifest.system);
  if (!site || manifest.system !== site) throw new JobConsumerError('invalid_manifest');

  const schema = object(manifest.params);
  const properties = object(schema?.properties);
  for (const key of Object.keys(job.params)) {
    if (!owns(properties, key)) {
      throw new JobConsumerError('invalid_inputs', source === 'local' ? `Undeclared workflow parameter: ${key}` : undefined);
    }
  }
  // The Rust loader validates the complete manifest and resolves types/defaults before its
  // first call into the step function. The consumer only forbids undeclared job parameters.
  const expectAccount = owns(properties, 'expect_account') && (
    text(job.params.expect_account) ?? text(object(properties.expect_account)?.default)
  );
  freezeJson(job.params);
  Object.freeze(job.options);
  Object.freeze(job);
  return Object.freeze({
    [checked]: true as const,
    source, job, manifest: freezeJson(manifest), site,
    account: text(account) ?? (expectAccount || undefined),
    deadlineAt,
    isCancelled,
  });
}

interface RunnerDeps {
  step: StepFunction;
  onEvent?: RunnerEventSink;
  /** The direct WASM call is the only production executor. */
  run?: typeof runWithStep;
  now?: () => number;
  projectResult?: (result: JobRunResult, source: WholeJobContext['source']) => JobRunResult;
}

/** Run one resolved job. The caller supplies the transport's scoped browser step function. */
export async function runWholeJob(resolved: ResolvedWholeJob, deps: RunnerDeps): Promise<JobResult> {
  if (!resolved[checked]) throw new JobConsumerError('invalid_job');
  const { account, deadlineAt, isCancelled, manifest, job, site, source } = resolved;
  const now = deps.now ?? Date.now;
  const deadlineMs = deadlineAt === undefined ? undefined : deadlineAt - now();
  if (isCancelled?.()) throw new JobConsumerError('cancelled');
  if (deadlineMs !== undefined && deadlineMs <= 0) throw new JobConsumerError('execution_deadline_exceeded');

  const { options } = job;
  const snapshotMode = options.snapshot === 'after-step' ? 'after_step' : options.snapshot === 'on-error' ? 'on_error' : options.snapshot;
  const runnerOptions: RunOptions = {
    runId: job.job_id,
    workflowHash: job.workflow_hash,
    source,
    deadlineMs,
    snapshotMode,
    approvalMode: options.approval_mode,
    continueOnTimeout: options.continue_on_timeout,
    stepRpcGraceMs: options.step_rpc_grace_ms,
    screenshots: options.screenshots,
    isCancelled,
    session: {
      // The browser broker still uses 'fleet' for the cloud tab scope.
      origin: source === 'cloud' ? 'fleet' : source,
      jobId: job.job_id,
      site,
      account,
      tabRef: options.tab_ref,
      retainTabOnClose: options.keep_tab_open,
    },
  };

  let result: JobRunResult;
  try {
    result = await (deps.run ?? runWithStep)(manifest, job.params, runnerOptions, deps.step, deps.onEvent);
  } catch (error) {
    if (source === 'cloud') throw new JobConsumerError('runner_failed');
    throw error;
  }
  const run_result = deps.projectResult?.(result, source) ?? result;
  const artifacts = (run_result.artifacts ?? []).filter(({ kind }) => kind === 'screenshot')
    .map(({ id, uri, media_type, byte_count, sha256 }) => ({
      id, kind: 'screenshot' as const, uri,
      ...(media_type != null && { media_type }),
      ...(byte_count != null && { byte_count }),
      ...(sha256 != null && { sha256 }),
    }));
  return { run_result, workflow_hash: job.workflow_hash, result_hash: await manifestContentHash(run_result), artifacts };
}
