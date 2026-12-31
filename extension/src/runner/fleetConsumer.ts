import { drawingSymptom } from '../fleet/activity';
import { z } from 'zod';
import { isWorkflowId, type CatalogStorage, type ManifestFetcher } from '../fleet/catalog';
import { onlyReads, type JobResult, type JobRunResult, type RunResultLike } from '../fleet/contract';
import { loadJobManifest } from '../fleet/jobs';
import { HeldBack, OUTCOME_UNKNOWN } from '../fleet/queue';
import { runWithStep, type AbortableStepFunction, type StepFunction } from './index';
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
  queue: import('../fleet/queue').SiteQueue;
  catalog: CatalogStorage;
  fetchManifest: ManifestFetcher;
  /** Supplies the transport's browser broker only after validating source, revision and scope. */
  stepFor(resolved: ResolvedWholeJob, renderFailed: () => void): AbortableStepFunction;
  now?: () => number;
  run?: typeof runWithStep;
  /** Asked just before a job starts: a browser that no longer takes jobs for this device gives it back. */
  paused?: (recipient: string) => Promise<boolean>;
  /** The person added an account for this site in this browser. */
  accountAdded?: (site: string) => Promise<boolean>;
}

export type FleetWholeJobResult = JobResult & { run_result: JobRunResult & RunResultLike };

function selectsTab(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const fields = value as Record<string, unknown>;
  return fields.tab_ref != null || fields.current_tab_id != null || fields.tab_id != null ||
    fields.target_tab_id != null || fields.tab_ref_target === true || fields.use_active_tab === true ||
    fields.use_current_tab === true;
}

function validateTabScope(manifest: ResolvedWholeJob['manifest']): void {
  for (const entry of Array.isArray(manifest.steps) ? manifest.steps : []) {
    const action = entry && typeof entry === 'object' && !Array.isArray(entry) && entry.action;
    if (!action || typeof action !== 'object' || Array.isArray(action)) continue;
    if (action.kind === 'switch_to_tab' || action.custom_kind === 'switch_to_tab' ||
        selectsTab(action.inputs) || selectsTab(action.options)) {
      throw new JobConsumerError('outside_grant');
    }
  }
}

/** The hosts a workflow declares in the scopes of its manifest. */
function declaredHosts(manifest: ResolvedWholeJob['manifest']): string[] {
  const effects = Array.isArray(manifest.side_effects) ? manifest.side_effects as { scopes?: unknown }[] : [];
  const scopes = effects.flatMap(effect => Array.isArray(effect?.scopes) ? effect.scopes : []);
  return [...new Set(scopes.filter(scope => typeof scope === 'string' && scope))];
}

/** A site's name: no IP address and none of the names of this computer or its network. */
function publicName(host: string): boolean {
  return /\.[a-z][a-z0-9-]*$/.test(host) && !/\.(localhost|local|internal|lan|home\.arpa)$/.test(host);
}

/** `hosts` are scopes: a host stands for itself and what is under it, `*` for any public https site, and
 * a word without a dot ("local_output") for no site. */
function onHosts(url: unknown, hosts: string[]): boolean {
  if (typeof url !== 'string' || !URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  const at = hostname.replace(/\.$/, '');
  return protocol === 'https:' && hosts.some(host => host === '*' ? publicName(at) : host.includes('.') && (at === host || at.endsWith('.' + host)));
}

/**
 * What a workflow may use when nobody is at the tab: a server job, and a run from the Activity page.
 * It opens only the site its manifest declares, whatever address a parameter holds, in its own tab.
 * One that uses the person's signed-in session needs an account the person added for that site.
 */
export function siteAccess(manifest: ResolvedWholeJob['manifest'], site: string, accountAdded?: (site: string) => Promise<boolean>) {
  validateTabScope(manifest);
  const session = (manifest.runtime as { requires_existing_session?: unknown } | undefined)?.requires_existing_session === true;
  const hosts = declaredHosts(manifest);
  return {
    /** Asked before any tab opens. */
    accountMissing: async () => session && !await accountAdded?.(site),
    bind: (step: StepFunction): StepFunction => async (method, payload, timeoutMs) => {
      if (method === 'browser.execute_step') {
        // The runner marks every step of a session workflow "use the current tab". A job has its own tab,
        // which has the same signed-in session, so the mark is dropped and the person's tab stays theirs.
        if (session && payload?.use_current_tab === true) payload = { ...payload, use_current_tab: false };
        if ((session || hosts.length) && ['navigate_to_url', 'open_new_tab'].includes(payload?.step?.type) && !onHosts(payload.step.url, hosts)) {
          throw new JobConsumerError('outside_grant', `outside_grant: this workflow opens only ${hosts.map(host => host === '*' ? 'any public https site' : host).join(', ') || 'the site it declares, and it declares none'}`);
        }
      }
      if (selectsTab(payload) || selectsTab(payload?.step) || payload?.step?.type === 'switch_to_tab' ||
          (method === 'browser.session_close' && payload?.keep_tab === true)) {
        throw new JobConsumerError('outside_grant');
      }
      return step(method, payload, timeoutMs);
    },
  };
}

/** Adapt the authenticated fleet poll DTO to the shared whole-job runner. */
export function createFleetConsumer(deps: FleetConsumerDeps) {
  const now = deps.now ?? Date.now;
  const lookup = (id: string, hash: string) => loadJobManifest(deps.catalog, deps.fetchManifest, id, hash);
  return async (raw: unknown, deadlineMs: number, isCancelled: () => boolean, recipient: string): Promise<FleetWholeJobResult> => {
    const parsed = assignment.safeParse(raw);
    if (!parsed.success) throw new JobConsumerError('invalid_job');
    const { job_id, workflow_id, workflow_hash, params, lease_expires_at_ms, lane, single_delivery } = parsed.data;
    if (lane !== 'mine') throw new JobConsumerError('outside_grant');
    if (!recipient) throw new JobConsumerError('outside_grant');
    const queue = deps.queue;
    const requester = 'fleet:' + recipient;
    await queue.ready;
    const saved = queue.waitingFleet(requester, job_id);
    // Not so when an earlier lease ran it and it may have written: then it is refused, never given back as unstarted.
    let unstarted = !!saved || queue.mayRun(requester, job_id, lease_expires_at_ms);
    try {
      return await consume();
    } catch (error) {
      // Paused before anything ran: that is the answer, whatever clock ran out or fetch failed meanwhile.
      if (!unstarted || !await deps.paused?.(recipient)) throw error;
      await queue.forget(requester, job_id);
      throw new HeldBack();
    }
    async function consume(): Promise<FleetWholeJobResult> {
      const deadlineAt = saved?.options.deadline_ms ?? now() + deadlineMs;
      if (!Number.isSafeInteger(deadlineMs) || !Number.isSafeInteger(deadlineAt) || deadlineMs <= 0 || lease_expires_at_ms === undefined) {
        throw new JobConsumerError('execution_deadline_exceeded');
      }
      // Before the workflow is fetched, which can take its time.
      if (unstarted && await deps.paused?.(recipient)) throw new HeldBack();
      const resolved = await resolveWholeJob({ job_id, workflow_id, workflow_hash, params, options: { deadline_ms: deadlineAt } },
        { source: 'cloud', lane, leaseExpiresAtMs: lease_expires_at_ms, isCancelled }, { loadManifest: saved?.manifest ? async () => saved.manifest : lookup, now });
      const access = siteAccess(resolved.manifest, resolved.site, deps.accountAdded);
      if (await access.accountMissing()) {
        throw new JobConsumerError('outside_grant', `outside_grant: no ${resolved.site} account is added in this browser; add it on the RZN extension's Account page`);
      }
      if (isCancelled()) throw new JobConsumerError('cancelled');
      let handler: AbortableStepFunction | undefined;
      const rerun = !single_delivery && onlyReads(resolved.manifest.side_effects);
      // Nothing of it ran. The queue keeps no mark of a write then, and says itself when time ran out.
      const stopped = () => rerun ? new JobConsumerError('cancelled') : new HeldBack();
      const execute = async (cancelled: () => boolean) => {
        const current = {...resolved, isCancelled: () => cancelled() || isCancelled()};
        if (current.isCancelled()) throw stopped();
        // An account removed meanwhile gives the job back too: if it comes again, the check above says why.
        if (await deps.paused?.(recipient) || await access.accountMissing()) throw new HeldBack();
        if (current.isCancelled()) throw stopped();
        unstarted = false;
        let undrawn = false;
        handler = deps.stepFor(current, () => { undrawn = true; });
        const result = await runWholeJob(current, {
          step: access.bind(handler),
          projectResult: run => {
            if (!undrawn) return run;
            const message = 'render_unavailable';
            return {
              ...run, warnings: [...(run.warnings ?? []), { code: message, message }],
              ...(run.error && drawingSymptom(run.error.message) && { error: { ...run.error, message } }),
              ...(run.failure_summary && drawingSymptom(run.failure_summary.message) && { failure_summary: { ...run.failure_summary, message } }),
            };
          },
          now,
          // Keep the production fleet RunResult identity. Job IDs are still unchanged in the session.
          run: (manifest, params, options, step, onEvent) =>
            (deps.run ?? runWithStep)(manifest, params, { ...options, runId: `fleet-${job_id}` }, step, onEvent),
        });
        return { ...result, run_result: { ...result.run_result } };
      };
      // Derive the site only from the verified manifest. A workflow ID is not a site lock.
      return new Promise<FleetWholeJobResult>((resolve, reject) => {
        const finish = (reply: import('../fleet/queue').QueueReply) => {
          if (reply.result) resolve(reply.result as FleetWholeJobResult);
          else if (reply.error_code === OUTCOME_UNKNOWN) reject(new JobConsumerError(OUTCOME_UNKNOWN,
            'outcome_unknown: an earlier run was cut off and may have changed something; it is not run again'));
          else reject(new JobConsumerError(reply.error_code ?? reply.status));
        };
        void queue.submitFleet({
          requester, jobId: job_id, site: resolved.site, account: resolved.account ?? 'profile',
          job: {...resolved.job, manifest: resolved.manifest}, deadlineMs: resolved.deadlineAt, onTerminal: finish,
          rerun, leaseMs: lease_expires_at_ms,
        }, {
          run: (_remaining, cancelled) => execute(cancelled),
          abort: () => handler ? handler.abort?.() ?? false : true,
        }).then(reply => {
          if (reply.status !== 'running' && reply.status !== 'queued') finish(reply);
        }, reject);
      });
    }
  };
}
