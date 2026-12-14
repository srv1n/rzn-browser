import { z } from 'zod';
import { isWorkflowId, type CatalogStorage, type ManifestFetcher } from '../fleet/catalog';
import type { JobResult, JobRunResult, RunResultLike } from '../fleet/contract';
import { loadJobManifest } from '../fleet/jobs';
import { runWithStep, type StepFunction } from './index';
import { JobConsumerError, resolveWholeJob, runWholeJob, type ResolvedWholeJob } from './jobConsumer';

const unsigned = z.number().int().nonnegative().safe();
const assignment = z.object({
  job_id: z.string(),
  workflow_id: z.string().refine(isWorkflowId),
  workflow_hash: z.string(),
  params: z.custom<object>(value => value !== null && typeof value === 'object' && !Array.isArray(value)),
  priority: z.number().int().min(-2147483648).max(2147483647).optional(),
  single_delivery: z.boolean().optional(),
  execution_deadline_seconds: unsigned.optional(),
  lease_expires_at_ms: unsigned.optional(),
  lane: z.string().optional(),
  contract: z.string().nullish(),
}).strict();

interface FleetConsumerDeps {
  catalog: CatalogStorage;
  fetchManifest: ManifestFetcher;
  /** Supplies the transport's browser broker only after validating source, revision and scope. */
  stepFor(resolved: ResolvedWholeJob): StepFunction;
  now?: () => number;
  projectResult?(result: JobRunResult, source: 'local' | 'cloud'): JobRunResult;
}

export type FleetWholeJobResult = JobResult & { run_result: JobRunResult & RunResultLike };

function selectsTab(value: unknown, ignoreSessionPreference = false): boolean {
  if (!value || typeof value !== 'object') return false;
  const fields = value as Record<string, unknown>;
  return fields.tab_ref != null || fields.current_tab_id != null || fields.tab_id != null ||
    fields.target_tab_id != null || fields.tab_ref_target === true || fields.use_active_tab === true ||
    (!ignoreSessionPreference && fields.use_current_tab === true);
}

function validateTabScope(resolved: ResolvedWholeJob): boolean {
  const { manifest } = resolved;
  for (const entry of Array.isArray(manifest.steps) ? manifest.steps : []) {
    const action = entry && typeof entry === 'object' && !Array.isArray(entry) && entry.action;
    if (!action || typeof action !== 'object' || Array.isArray(action)) continue;
    if (action.kind === 'switch_to_tab' || action.custom_kind === 'switch_to_tab' ||
        selectsTab(action.inputs) || selectsTab(action.options)) {
      throw new JobConsumerError('outside_grant');
    }
  }
  const runtime = manifest.runtime;
  return runtime !== null && typeof runtime === 'object' && !Array.isArray(runtime) && runtime.requires_existing_session === true;
}

function fleetStep(step: StepFunction, requiresSignedInBrowser: boolean): StepFunction {
  return async (method, payload, timeoutMs) => {
    // The shared runner translates the manifest's session hint into `use_current_tab` on the
    // envelope. Cloud jobs can use existing cookies in the job's own tab, never a visible tab.
    const fromSessionHint = method === 'browser.execute_step' && requiresSignedInBrowser;
    if (selectsTab(payload, fromSessionHint) || selectsTab(payload?.step) || payload?.step?.type === 'switch_to_tab' ||
        (method === 'browser.session_close' && payload?.keep_tab === true)) {
      throw new JobConsumerError('outside_grant');
    }
    const scoped = fromSessionHint && payload?.use_current_tab === true ? { ...payload, use_current_tab: false } : payload;
    return step(method, scoped, timeoutMs);
  };
}

/** Adapt the authenticated fleet poll DTO to the shared whole-job runner. */
export function createFleetConsumer(deps: FleetConsumerDeps) {
  const now = deps.now ?? Date.now;
  const lookup = (id: string, hash: string) => loadJobManifest(deps.catalog, deps.fetchManifest, id, hash);
  return async (raw: unknown, deadlineMs: number, isCancelled: () => boolean): Promise<FleetWholeJobResult> => {
    const parsed = assignment.safeParse(raw);
    if (!parsed.success) throw new JobConsumerError('invalid_job');
    const { job_id, workflow_id, workflow_hash, params, lease_expires_at_ms, lane } = parsed.data;
    if (lane !== 'mine') throw new JobConsumerError('outside_grant');
    const deadlineAt = now() + deadlineMs;
    if (!Number.isSafeInteger(deadlineMs) || !Number.isSafeInteger(deadlineAt) || deadlineMs <= 0 || lease_expires_at_ms === undefined) {
      throw new JobConsumerError('execution_deadline_exceeded');
    }
    const resolved = await resolveWholeJob({ job_id, workflow_id, workflow_hash, params, options: { deadline_ms: deadlineAt } },
      { source: 'cloud', lane, leaseExpiresAtMs: lease_expires_at_ms, isCancelled }, { loadManifest: lookup, now });
    const requiresSignedInBrowser = validateTabScope(resolved);
    const result = await runWholeJob(resolved, {
      step: fleetStep(deps.stepFor(resolved), requiresSignedInBrowser),
      now,
      projectResult: deps.projectResult,
      // Keep the production fleet RunResult identity. Job IDs are still unchanged in the session.
      run: (manifest, params, options, step, onEvent) =>
        runWithStep(manifest, params, { ...options, runId: `fleet-${job_id}` }, step, onEvent),
    });
    return { ...result, run_result: { ...result.run_result } };
  };
}
