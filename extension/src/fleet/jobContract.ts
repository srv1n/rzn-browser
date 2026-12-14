// Mirror of `rzn_contracts::job`. The receiving transport supplies the source separately.
import { z } from 'zod';
import { manifestContentHash } from './manifestHash';

/** Chrome's host-to-extension limit, excluding the four-byte length prefix. */
export const MAX_JOB_FRAME_BYTES = 1024 * 1024;
export const MAX_INLINE_LOCAL_RESULT_BYTES = 8 * 1024 * 1024;
export const MAX_INLINE_CLOUD_RESULT_BYTES = 512 * 1024;

export type JobSource = 'local' | 'cloud';
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue }

const uint = z.number().int().nonnegative().safe();
const digest = z.string().length(64).regex(/^[0-9a-f]{64}$/);
const string = z.string();

function isJsonObject(value: unknown): value is JsonObject {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && Object.values(value).every(isJsonValue);
}

function isJsonValue(value: unknown): value is JsonValue {
  return value === null || typeof value === 'boolean' || typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    (Array.isArray(value) ? Array.from(value).every(isJsonValue) : isJsonObject(value));
}

// Open JSON data must preserve every key (including `__proto__`) for the manifest hash.
const jsonValue = z.custom<JsonValue>(isJsonValue);
const jsonObject = z.custom<JsonObject>(isJsonObject);
const jobOptions = z.object({
  // Absolute Unix time in milliseconds; omit for a run without a deadline.
  deadline_ms: uint.optional(),
  snapshot: z.enum(['none', 'after-step', 'on-error']).optional(),
  keep_tab_open: z.boolean().optional(),
  tab_ref: string.optional(),
  screenshots: z.boolean().optional(),
  approval_mode: z.enum(['ask_user', 'notify', 'auto_continue', 'noop']).optional(),
  continue_on_timeout: z.boolean().optional(),
  step_rpc_grace_ms: uint.optional(),
}).strict();
export type JobOptions = z.infer<typeof jobOptions>;

export interface JobEnvelope {
  job_id: string;
  workflow_id: string;
  workflow_hash: string;
  params: JsonObject;
  options: JobOptions;
  manifest?: JsonObject;
}

const jobEnvelope = z.object({
  job_id: string,
  workflow_id: string,
  workflow_hash: string,
  params: jsonObject,
  options: jobOptions,
  manifest: jsonObject.optional(),
}).strict();

const jobStatus = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'interrupted']);
export type JobStatus = z.infer<typeof jobStatus>;

// The full, existing `rzn_contracts::workflow::RunResult` is carried as-is. Structs are strict;
// fields declared Option<T> in that type accept null as well as omission.
const runStatus = z.enum(['succeeded', 'failed', 'cancelled', 'timed_out', 'policy_blocked']);
type RunStatus = z.infer<typeof runStatus>;
const runArtifactKind = z.enum(['file', 'download', 'screenshot', 'json', 'text']);
interface RunArtifact {
  id: string;
  kind: z.infer<typeof runArtifactKind>;
  uri: string;
  label?: string | null;
  media_type?: string | null;
  byte_count?: number | null;
  sha256?: string | null;
}
interface RunWarning { code: string; message: string; step_id?: string | null }
interface RunError extends RunWarning { retry_hint?: string | null }
interface StepRunResult {
  step_id: string;
  status: RunStatus;
  output?: JsonValue;
  error?: RunError | null;
  warnings?: RunWarning[];
}
interface DebugEvent { at_ms: number; message: string; step_id?: string | null; data?: JsonValue }
interface DebugBundle { trace_id?: string | null; events?: DebugEvent[]; raw?: JsonValue }
interface FailureSummary { error_class: string; failing_step_index?: number | null; fingerprint: string; message: string }

export interface JobRunResult {
  version: string;
  run_id: string;
  workflow_id: string;
  status: RunStatus;
  output?: JsonValue;
  artifacts?: RunArtifact[];
  warnings?: RunWarning[];
  steps?: StepRunResult[];
  debug?: DebugBundle | null;
  error?: RunError | null;
  failure_summary?: FailureSummary | null;
}

const runArtifact = z.object({
  id: string, kind: runArtifactKind, uri: string, label: string.nullish(), media_type: string.nullish(),
  byte_count: uint.nullish(), sha256: string.nullish(),
}).strict();
const runWarning = z.object({ code: string, message: string, step_id: string.nullish() }).strict();
const runError = runWarning.extend({ retry_hint: string.nullish() });
const stepRunResult = z.object({
  step_id: string, status: runStatus, output: jsonValue.optional(), error: runError.nullish(),
  warnings: z.array(runWarning).optional(),
}).strict();
const debugEvent = z.object({
  at_ms: uint, message: string, step_id: string.nullish(), data: jsonValue.optional(),
}).strict();
const debugBundle = z.object({
  trace_id: string.nullish(), events: z.array(debugEvent).optional(), raw: jsonValue.optional(),
}).strict();
const failureSummary = z.object({
  error_class: string, failing_step_index: uint.nullish(), fingerprint: string, message: string,
}).strict();
const runResult = z.object({
  version: string,
  run_id: string,
  workflow_id: string,
  status: runStatus,
  output: jsonValue.optional(),
  artifacts: z.array(runArtifact).optional(),
  warnings: z.array(runWarning).optional(),
  steps: z.array(stepRunResult).optional(),
  debug: debugBundle.nullish(),
  error: runError.nullish(),
  failure_summary: failureSummary.nullish(),
}).strict();

const artifactKind = z.enum(['screenshot', 'snapshot', 'oversize_output']);
export interface JobArtifactRef {
  id: string;
  kind: z.infer<typeof artifactKind>;
  uri: string;
  media_type?: string;
  byte_count?: number;
  sha256?: string;
}

export interface JobResult {
  run_result: JobRunResult;
  workflow_hash: string;
  result_hash: string;
  artifacts: JobArtifactRef[];
}

const artifactRef = z.object({
  id: string, kind: artifactKind, uri: string, media_type: string.optional(),
  byte_count: uint.optional(), sha256: string.optional(),
}).strict();
const jobResult = z.object({
  run_result: runResult, workflow_hash: string, result_hash: string, artifacts: z.array(artifactRef),
}).strict();

export type JobRequest =
  | { type: 'job_submit'; job: JobEnvelope }
  | { type: 'job_status'; job_id: string }
  | { type: 'job_cancel'; job_id: string };

export type JobMessage = JobRequest
  | { type: 'job_submit_reply'; job_id: string; status: JobStatus }
  | { type: 'job_status_reply'; job_id: string; status: JobStatus; result?: JobResult }
  | { type: 'job_cancel_reply'; job_id: string; status: JobStatus; result?: JobResult }
  | { type: 'job_event'; job_id: string; status: JobStatus; event: JsonObject }
  | { type: 'job_error'; job_id?: string; code: string; message: string };

const identity = { job_id: string };
const progress = { ...identity, status: jobStatus };
const completion = { ...progress, result: jobResult.optional() };
const jobMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('job_submit'), job: jobEnvelope }).strict(),
  z.object({ type: z.literal('job_status'), ...identity }).strict(),
  z.object({ type: z.literal('job_cancel'), ...identity }).strict(),
  z.object({ type: z.literal('job_submit_reply'), ...progress }).strict(),
  z.object({ type: z.literal('job_status_reply'), ...completion }).strict(),
  z.object({ type: z.literal('job_cancel_reply'), ...completion }).strict(),
  z.object({ type: z.literal('job_event'), ...progress, event: jsonObject }).strict(),
  z.object({ type: z.literal('job_error'), job_id: string.optional(), code: string, message: string }).strict(),
]);

export type JobErrorCode = 'invalid_job' | 'invalid_workflow_hash' | 'manifest_required' |
  'manifest_forbidden' | 'manifest_mismatch' | 'job_too_large';

export class JobContractError extends Error {
  constructor(readonly code: JobErrorCode, message: string) { super(message); }
}

/** Parse the wire record. For submissions, use parseJobEnvelope to also check the transport binding. */
export function parseJobMessage(raw: unknown): JobMessage {
  const parsed = jobMessage.safeParse(raw);
  if (parsed.success === false) throw new JobContractError('invalid_job', parsed.error.message);
  return parsed.data as JobMessage;
}

async function checkManifestBinding(manifest: JsonObject, workflow: Pick<JobEnvelope, 'workflow_id' | 'workflow_hash'>) {
  return manifest.id === workflow.workflow_id && await manifestContentHash(manifest) === workflow.workflow_hash;
}

/** Bind a trusted catalog lookup to its requested revision, including on cache hits. */
export async function bindJobManifest(
  raw: unknown, workflow: Pick<JobEnvelope, 'workflow_id' | 'workflow_hash'>,
): Promise<JsonObject> {
  if (!isJsonObject(raw)) throw new JobContractError('manifest_mismatch', 'Catalog did not return a manifest');
  const manifest = structuredClone(raw);
  if (!await checkManifestBinding(manifest, workflow)) {
    throw new JobContractError('manifest_mismatch', 'Manifest does not match the requested workflow revision');
  }
  return manifest;
}

/** No source or reply address can be supplied in the envelope. */
export async function parseJobEnvelope(raw: unknown, source: JobSource): Promise<JobEnvelope> {
  const parsed = jobEnvelope.safeParse(raw);
  if (parsed.success === false) throw new JobContractError('invalid_job', parsed.error.message);
  // Hash and return the same snapshot. The open JSON fields can alias the input.
  const job = structuredClone(parsed.data) as JobEnvelope;
  if (new TextEncoder().encode(JSON.stringify({ type: 'job_submit', job })).byteLength > MAX_JOB_FRAME_BYTES) {
    throw new JobContractError('job_too_large', 'Job exceeds the native message limit');
  }
  if (!job.job_id.trim() || !job.workflow_id.trim()) {
    throw new JobContractError('invalid_job', 'Job and workflow IDs cannot be blank');
  }
  if (!digest.safeParse(job.workflow_hash).success) {
    throw new JobContractError('invalid_workflow_hash', 'Expected a bare sha256 digest');
  }
  if (source === 'cloud') {
    if (job.manifest !== undefined) throw new JobContractError('manifest_forbidden', 'Cloud jobs cannot carry a manifest');
  } else if (source === 'local') {
    if (job.manifest === undefined) throw new JobContractError('manifest_required', 'Local jobs must carry a manifest');
    if (!await checkManifestBinding(job.manifest, job)) {
      throw new JobContractError('manifest_mismatch', 'Manifest does not match the requested workflow revision');
    }
  } else {
    throw new JobContractError('invalid_job', 'Unexpected job transport');
  }
  return job;
}
