import { failureMessage } from '../fleet/activity';
import {
  JobContractError, manifestContentHash, parseJobMessage,
  type JobMessage, type JobResult, type JobRunResult, type JobStatus, type JsonObject,
} from '../fleet/contract';
import type { QueueExecution, QueueReply, SiteQueue } from '../fleet/queue';
import { createJobArtifactStore, JobArtifactError } from './artifactStore';
import type { AbortableStepFunction, RunnerEvent } from './index';
import { JobConsumerError, resolveWholeJob, runWholeJob, type ResolvedWholeJob } from './jobConsumer';

interface LocalJobDeps {
  queue: Pick<SiteQueue, 'submitDurable' | 'statusDurable' | 'cancelDurable' | 'setDurableExecutor'>;
  step: (resolved: ResolvedWholeJob, requester: string) => AbortableStepFunction;
  enabled?: () => boolean | Promise<boolean>;
  onMessage?: (requester: string, message: JobMessage) => void | Promise<void>;
  now?: () => number;
}

const pairedRequester = /^desktop:[a-f0-9]{64}$/;
const errorMessages: Readonly<Record<string, string>> = {
  outside_grant: 'A paired native requester is required.',
  local_jobs_disabled: 'Local jobs are disabled.',
  invalid_job: 'Invalid whole job request.',
  invalid_workflow_hash: 'Expected the workflow revision as a SHA-256 digest.',
  invalid_manifest: 'The workflow manifest is invalid.',
  manifest_required: 'A local job must include its workflow manifest.',
  manifest_mismatch: 'The manifest does not match the requested workflow revision.',
  invalid_inputs: 'The job contains parameters that the manifest does not declare.',
  job_too_large: 'The job exceeds the native message size limit.',
  job_not_found: 'No job with this ID is available to this requester.',
  job_conflict: 'This requester already submitted a different job with this ID.',
  queue_unavailable: 'The browser job queue is unavailable.',
  backpressure: 'The browser job queue is full.',
  reservation_lost: 'The browser job no longer owns its site slot.',
  result_unavailable: 'The browser restarted after completing the job and no longer has the result.',
  execution_deadline_exceeded: 'The job deadline passed.',
  result_too_large: 'The workflow result exceeds the browser transfer limit.',
  artifact_too_large: 'The workflow artifact exceeds the browser transfer limit.',
  artifact_store_full: 'The browser has no room to hold another workflow artifact.',
  invalid_artifact: 'The workflow produced an invalid artifact.',
  cancelled: 'The job was cancelled.',
  runner_failed: 'The browser runner could not execute the workflow.',
};

// Local protocol diagnostics are separate from persisted Activity summaries.
function redactedValue(_: string, label: string, value: string): string {
  const quote = value[0];
  return quote === '"' || quote === "'" ? `${label}${quote}[redacted]${quote}` : `${label}[redacted]`;
}

function localMessage(value: unknown, errorClass: unknown): string {
  if (typeof value === 'string' && value) {
    const safe = value
      .replace(/(\b(?:authorization|(?:set-)?cookie)["']?[ \t]*[:=][ \t]*)("(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|[^\r\n]+)/gi, redactedValue)
      .replace(/(\b(?:device|access|refresh)[ _-]token["']?[ \t]*[:=][ \t]*)("(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|[^\s,;'"&<>()[\]{}#]+)/gi, redactedValue)
      .replace(/(\bbearer[ \t]+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[redacted]')
      .replace(/\b(?:fld_[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g, '[redacted]');
    // Scrub the whole message first so the cutoff cannot leave a partial credential.
    return [...safe].slice(0, 500).join('');
  }
  return failureMessage(null, errorClass);
}

function errorText(code: string): string {
  return Object.prototype.hasOwnProperty.call(errorMessages, code) ? errorMessages[code] : errorMessages.runner_failed;
}

function errorReply(code: string, jobId?: string): JobMessage {
  return { type: 'job_error', code, message: errorText(code), ...(jobId !== undefined && { job_id: jobId }) };
}

function errorCode(error: unknown, fallback: string): string {
  // Never place data from an exception (which can include parameters or script text) on the wire.
  return error instanceof JobConsumerError || error instanceof JobContractError || error instanceof JobArtifactError
    ? error.code : fallback;
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && id.trim().length > 0 && new TextEncoder().encode(id).length <= 256;
}

function validRequester(requester: unknown): requester is string {
  return typeof requester === 'string' && pairedRequester.test(requester);
}

function runStatus(result: JobRunResult): JobStatus {
  switch (result.status) {
    case 'succeeded': return 'succeeded';
    case 'cancelled': return 'cancelled';
    case 'timed_out': return 'expired';
    default: return 'failed';
  }
}

function replyFor(
  command: 'job_submit' | 'job_status' | 'job_cancel',
  jobId: string,
  reply: QueueReply | null,
): JobMessage {
  if (!reply) return errorReply('job_not_found', jobId);
  if (reply.status === 'backpressure') return errorReply('backpressure', jobId);
  if (reply.error_code) return errorReply(reply.error_code, jobId);
  // This queue holds only the result of the execution closure submitted below.
  const result = reply.status === 'succeeded' ? reply.result as JobResult | undefined : undefined;
  const status = result ? runStatus(result.run_result) : reply.status;
  if (command === 'job_submit') return { type: 'job_submit_reply', job_id: jobId, status };
  const type = command === 'job_status' ? 'job_status_reply' : 'job_cancel_reply';
  return { type, job_id: jobId, status, ...(result && { result }) };
}

async function executionFailure(resolved: ResolvedWholeJob, error: unknown): Promise<JobResult> {
  const code = errorCode(error, 'runner_failed');
  const { job_id, workflow_id, workflow_hash } = resolved.job;
  const run_result: JobRunResult = {
    version: 'rzn.run_result', run_id: job_id, workflow_id,
    status: code === 'execution_deadline_exceeded' ? 'timed_out' : code === 'cancelled' ? 'cancelled' : 'failed',
    error: { code, message: errorText(code) },
  };
  return { run_result, workflow_hash, result_hash: await manifestContentHash(run_result), artifacts: [] };
}

function scrubRunErrors(result: JobRunResult): JobRunResult {
  return {
    ...result,
    ...(result.error && { error: { ...result.error, message: localMessage(result.error.message, undefined) } }),
    ...(result.failure_summary && { failure_summary: {
      ...result.failure_summary, message: localMessage(result.failure_summary.message, result.failure_summary.error_class),
    } }),
    ...(result.steps && { steps: result.steps.map(step => !step.error ? step : {
      ...step, error: { ...step.error, message: localMessage(step.error.message, undefined) },
    }) }),
  };
}

const progressFields: Readonly<Record<string, readonly string[]>> = {
  session_open: ['session_id'],
  step_start: ['index', 'total', 'step_id', 'step_type'],
  step_response: ['step_id', 'step_type'],
  snapshot: ['dom_hash'],
  session_close: [],
  stop: ['step_id', 'step_type', 'reason'],
  screenshot: ['step_id', 'format'],
};

function progressRecord(event: RunnerEvent, screenshotRef: string | undefined): JsonObject | undefined {
  if (!Object.prototype.hasOwnProperty.call(progressFields, event.type)) return;
  const record: JsonObject = { type: event.type };
  for (const key of progressFields[event.type]) {
    const value = event[key];
    if (typeof value === 'string') record[key] = key === 'reason'
      ? localMessage(value, undefined) : [...value].slice(0, 256).join('');
    else if (typeof value === 'number' && Number.isSafeInteger(value)) record[key] = value;
  }
  if (event.type === 'step_response' && event.response && typeof event.response === 'object') {
    const original = event.response as Record<string, unknown>;
    const result = original.result as Record<string, unknown> | undefined;
    const reason = original.error ?? original.error_msg ?? original.message ?? result?.error ?? result?.error_msg;
    const success = result?.success ?? result?.ok ?? original.success ?? original.ok;
    const ok = typeof success === 'boolean' ? success : !original.error_code && typeof reason !== 'string';
    // Full step data can contain a screenshot or large output. The terminal reply owns those bytes.
    record.response = { success: ok, ...(!ok && { error_msg: localMessage(reason, undefined) }) };
  }
  if (event.type === 'screenshot' && screenshotRef) record.ref = screenshotRef;
  return record;
}

/**
 * Called only by the current authenticated native port. The supervisor derives
 * the requester from its pairing; jobs, content scripts, and pages cannot supply it.
 */
export function createLocalJobConsumer({ queue, step, onMessage, enabled = () => true, now = Date.now }: LocalJobDeps) {
  const artifacts = createJobArtifactStore({ now });
  const emit = (requester: string, message: JobMessage) => {
    if (!onMessage) return;
    // Requests and execution do not await listeners or a native port write.
    setTimeout(() => {
      try { void Promise.resolve(onMessage(requester, message)).catch(() => {}); }
      catch { /* progress can be dropped on disconnect; status remains available */ }
    }, 0);
  };
  function execution(
    requester: string,
    id: string,
    resolve: (cancelled: () => boolean) => Promise<ResolvedWholeJob>,
  ): QueueExecution & { onTerminal: (reply: QueueReply) => void } {
    let handler: AbortableStepFunction | undefined;
    let aborted = false;
    let fencing: Promise<boolean> | undefined;
    let discarded: (() => void) | undefined;
    return {
      abort() {
        if (fencing) return fencing;
        aborted = true;
        discarded?.();
        // Before the browser handler is constructed there is no operation to drain.
        const abortBrowser = handler?.abort;
        fencing = !handler ? Promise.resolve(true)
          : Promise.resolve().then(() => abortBrowser?.() ?? false).catch(() => false);
        return fencing;
      },
      onTerminal(reply) {
        const terminal = replyFor('job_status', id, reply);
        if (terminal.type === 'job_error') {
          emit(requester, { type: 'job_event', job_id: id, status: 'failed', event: terminal });
          emit(requester, { type: 'job_status_reply', job_id: id, status: 'failed' });
        } else {
          emit(requester, terminal);
        }
      },
      async run(_remainingMs, cancelled) {
        const isCancelled = () => aborted || cancelled();
        const resolved = await resolve(isCancelled);
        let scope: ReturnType<typeof artifacts.open> | undefined;
        try {
          if (!await enabled()) throw new JobConsumerError('local_jobs_disabled');
          if (isCancelled()) throw new JobConsumerError('cancelled');
          const activeScope = scope = artifacts.open(requester, id, resolved.deadlineAt);
          discarded = () => activeScope.discard();
          handler = step(resolved, requester);
          const result = await runWholeJob(resolved, {
            step: handler, now, projectResult: scrubRunErrors,
            onEvent: event => {
              if (isCancelled()) {
                // A missing screenshot reference would trigger the caller's fallback store.
                if (event.type === 'screenshot') throw new JobConsumerError('cancelled');
                return;
              }
              const reference = activeScope.captureScreenshot(event);
              const progress = onMessage && progressRecord(event, reference);
              if (progress) emit(requester, { type: 'job_event', job_id: id, status: 'running', event: progress });
              return reference;
            },
          });
          if (isCancelled()) {
            activeScope.discard();
            return result;
          }
          const terminal = await activeScope.finalize(result);
          if (isCancelled()) activeScope.discard();
          return terminal;
        } catch (error) {
          scope?.discard();
          return await executionFailure(resolved, error);
        } finally {
          discarded = undefined;
          // A runner can notice cancellation before the queue grace elapses.
          // Its promise must not settle while browser cleanup is still pending.
          if (!fencing && isCancelled() && handler?.abort) {
            const abortBrowser = handler.abort;
            fencing = Promise.resolve().then(abortBrowser).catch(() => false);
          }
          await fencing;
        }
      },
    };
  }
  queue.setDurableExecutor((requester, job) => execution(requester, job.job_id, cancelled => {
    if (!validRequester(requester) || !validId(job.job_id)) throw new JobConsumerError('outside_grant');
    return resolveWholeJob(job, { source: 'local', paired: true, isCancelled: cancelled }, { now });
  }));

  const consume = async (requester: unknown, raw: unknown): Promise<JobMessage> => {
    if (!validRequester(requester)) return errorReply('outside_grant');

    let jobId: string | undefined;
    try {
      const message = parseJobMessage(raw);
      if (message.type !== 'job_submit' && message.type !== 'job_status' && message.type !== 'job_cancel') {
        return errorReply('invalid_job');
      }
      const id = message.type === 'job_submit' ? message.job.job_id : message.job_id;
      if (!validId(id)) return errorReply('invalid_job');
      jobId = id;

      if (message.type === 'job_status') return replyFor(message.type, id, await queue.statusDurable(requester, id));
      if (message.type === 'job_cancel') return replyFor(message.type, id, await queue.cancelDurable(requester, id));

      // The queue owns the cancellation capability once it grants the site slot.
      let isCancelled = () => false;
      const resolved = await resolveWholeJob(message.job, {
        source: 'local', paired: true, isCancelled: () => isCancelled(),
      }, { now });
      const queued = execution(requester, id, async cancelled => {
        isCancelled = cancelled;
        return resolved;
      });
      const entry = await queue.submitDurable({
        requester, jobId: id, site: resolved.site, account: resolved.account ?? '',
        job: resolved.job, deadlineMs: resolved.deadlineAt, onTerminal: queued.onTerminal,
      }, queued);
      return replyFor(message.type, id, entry);
    } catch (error) {
      const code = errorCode(error, 'invalid_job');
      if (jobId !== undefined && code === 'execution_deadline_exceeded') {
        return { type: 'job_submit_reply', job_id: jobId, status: 'expired' };
      }
      return errorReply(code, jobId);
    }
  };
  return Object.assign(consume, {
    async readArtifactChunk(requester: unknown, jobId: unknown, artifactId: unknown, offset: unknown) {
      if (!validRequester(requester) || !validId(jobId) || !validId(artifactId)
          || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return;
      const entry = await queue.statusDurable(requester, jobId);
      const result = entry?.status === 'succeeded' ? entry.result as JobResult | undefined : undefined;
      if (!result?.artifacts.some(ref => ref.id === artifactId)) return;
      return artifacts.readChunk(requester, jobId, artifactId, offset);
    },
  });
}
