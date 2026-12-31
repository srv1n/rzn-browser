// What this browser ran, kept in the extension so the Activity page works with no helper: server
// jobs, test runs started from the Activity page and the account checks (whoami). Service-worker
// module; the page reads it through `account.activity`.
//
// - The newest 200 entries under seven days old are kept in `chrome.storage.local`; older ones drop off.
// - Each entry stores the outcome: workflow, times, status, the failure class, step and scrubbed
//   message, and how many items the run returned. The run output itself is not stored.
import type { KeyValueStore } from './catalog';
import type { RunResultLike } from './contract';
import { ACTIVITY_TTL_MS, safeFailureClass } from './resultPrivacy';

export const ACTIVITY_KEY = 'fleet.activity';
export const ACTIVITY_LIMIT = 200;

export type ActivityKind = 'job' | 'test' | 'check';

export interface ActivityEntry {
  id: string;
  kind: ActivityKind;
  workflow_id: string;
  status: string;
  delivery?: string;
  started_at_ms: number;
  finished_at_ms: number;
  error_class: string | null;
  failing_step: number | null;
  message: string | null;
  /** Items the run returned (the first list in its output), when it returned a list. */
  items: number | null;
}

// A workflow can quote any page or input. Emit only known phrases, including
// when re-reading an already scrubbed row. Never interpolate the source text.
const reasons = [
  ['A managed read cannot attach the debugger, and this extension has no copy of the script.', 'Update the RZN extension'],
  ['render_unavailable', 'render_unavailable'],
  ['no readable text on ', 'No readable text'],
  ['site_challenge:', 'Site showed a bot check'],
  ['URL must be on ', 'Address outside allowed site'],
  ['outside_grant:', 'Address outside allowed site'],
  ['auth wall: age_check:', 'Age check required'],
  ['auth wall:', 'Sign-in or verification required'],
  ['login required', 'login required'],
  ['Navigation timed out', 'Navigation timed out'],
  ['No posts found', 'No posts found'],
] as const;

export function failureMessage(value: unknown, errorClass: unknown): string {
  if (typeof value === 'string') {
    const message = value.replace(/^(?:EVAL_ERROR:\s*)?(?:Error:\s*)?/, '');
    for (const [prefix, label] of reasons) {
      if (message === label || message.startsWith(prefix)) return label;
    }
    const code = message.match(/^(no_posts_rendered_or_captured|login_wall|x_error_notice|x_protected|x_suspended|x_account_missing|page_hidden|consent_required|video_unavailable)\b/);
    if (code) return code[1];
  }
  const reason = safeFailureClass(errorClass);
  if (reason === 'selector_not_found') return 'Page element not found';
  return reason ? reason.replaceAll('_', ' ') : 'Run failed';
}

export function drawingSymptom(value: unknown): boolean {
  return ['page_hidden', 'no_posts_rendered_or_captured', 'No posts found'].includes(failureMessage(value, null));
}

/** The entry for one finished run. */
export function activityEntry(kind: ActivityKind, id: string, workflowId: string, status: string, startedAt: number, finishedAt: number, result: RunResultLike): ActivityEntry {
  const summary = result.failure_summary as { error_class?: string; failing_step_index?: number | null; message?: string } | undefined;
  const error = result.error as { message?: string } | undefined;
  const failed = status !== 'succeeded';
  const message = summary?.message || error?.message;
  return {
    id,
    kind,
    workflow_id: workflowId,
    status,
    started_at_ms: startedAt,
    finished_at_ms: finishedAt,
    error_class: failed ? safeFailureClass(summary?.error_class) : null,
    failing_step: failed && typeof summary?.failing_step_index === 'number' ? summary.failing_step_index : null,
    message: Array.isArray(result.warnings) && result.warnings.some(w => w?.code === 'render_unavailable')
        && (!failed || drawingSymptom(message))
      ? 'render_unavailable' : failed ? failureMessage(message, summary?.error_class) : null,
    items: itemCount(result.output),
  };
}

/** The length of the output when it is a list, else of its first list field (one level down). */
export function itemCount(output: unknown): number | null {
  if (Array.isArray(output)) return output.length;
  if (output && typeof output === 'object') {
    for (const value of Object.values(output)) if (Array.isArray(value)) return value.length;
  }
  return null;
}

const statuses = new Set(['running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'aborted',
  'policy_blocked', 'delivered', 'delivery_pending', 'delivery_expired', 'delivery_revoked', 'delivery_refused', 'delivery_quota']);
const identifier = (value: unknown) =>
  typeof value === 'string' && !value.includes('://') && /^[A-Za-z0-9_./:-]{1,128}$/.test(value) ? value : '';
const natural = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function scrub(entry: ActivityEntry): ActivityEntry {
  return {
    id: identifier(entry.id),
    kind: entry.kind === 'check' || entry.kind === 'test' ? entry.kind : 'job',
    workflow_id: identifier(entry.workflow_id),
    ...(entry.delivery && statuses.has(entry.delivery) && entry.delivery.startsWith('deliver') ? {delivery: entry.delivery} : {}),
    status: statuses.has(entry.status) ? entry.status : 'failed',
    started_at_ms: natural(entry.started_at_ms) ?? 0,
    finished_at_ms: natural(entry.finished_at_ms) ?? 0,
    error_class: safeFailureClass(entry.error_class),
    failing_step: natural(entry.failing_step),
    message: entry.status === 'succeeded' && entry.message !== 'render_unavailable' ? null : failureMessage(entry.message, entry.error_class),
    items: natural(entry.items),
  };
}

// Match logs.tail's entries and diagnostics.export's versions. Free text can
// quote arbitrary inputs or page fragments even after credential scrubbing.
export function activityLog(entries: ActivityEntry[], version: string): string {
  return JSON.stringify({
    versions: { rzn_extension: version },
    entries: entries.map(scrub),
  }, null, 2);
}

interface StoredActivity extends ActivityEntry { scope?: string }

const scrubStored = (entry: StoredActivity): StoredActivity => ({...scrub(entry), ...(entry.scope ? {scope: entry.scope} : {})});

export function createActivity(kv: KeyValueStore, now = Date.now, currentScope?: () => Promise<string | undefined>) {
  let writing: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>) => {
    const next = writing.then(fn);
    writing = next.catch(() => console.warn('[fleet] activity unavailable'));
    return next;
  };
  const stored = async () => (await kv.get<StoredActivity[]>(ACTIVITY_KEY)) ?? [];
  const trim = (entries: StoredActivity[]) => {
    const at = now();
    return entries.filter(entry => entry && Number.isSafeInteger(entry.finished_at_ms)
      && entry.finished_at_ms > at - ACTIVITY_TTL_MS && entry.finished_at_ms <= at).slice(0, ACTIVITY_LIMIT);
  };
  return {
    /** Newest first. Project legacy fields for display and remove old free text from storage. */
    list: (expected?: string) => serial(async () => {
      const source = await stored();
      const entries = trim(source).map(scrubStored);
      if (entries.length !== source.length || entries.some((row, i) => row.message !== source[i].message)) await kv.set(ACTIVITY_KEY, entries);
      const scope = await currentScope?.();
      if (expected && expected !== scope) return [];
      return entries.filter(entry => entry.scope === scope && (!currentScope || scope)).map(scrub);
    }),
    // Delete local summaries only. Never discard the result delivery journal.
    clearFor: (expected: string) => serial(async () => {
      if (!expected || !currentScope || await currentScope() !== expected) return false;
      const rows = trim(await stored());
      if (await currentScope() !== expected) return false;
      await kv.set(ACTIVITY_KEY, rows.filter(row => row.scope !== expected).map(scrubStored));
      return true;
    }),
    /** Upsert the latest delivery state for a job and scope without exposing its binding. */
    record(entry: ActivityEntry, boundScope?: string): Promise<void> {
      return serial(async () => {
        const scope = boundScope ?? await currentScope?.();
        if (currentScope && !scope) return;
        const next = scrubStored({...entry, scope});
        const entries = await stored();
        const prior = entries.filter(item => item && !(next.id && next.id === item.id && next.kind === item.kind && next.scope === item.scope));
        const rows = trim([next, ...prior]).map(scrubStored);
        await kv.set(ACTIVITY_KEY, rows);
      }).catch(() => {});
    },
  };
}

export type Activity = ReturnType<typeof createActivity>;

/** A catalog workflow's parameters, for the test-run form. */
export interface TestParam {
  name: string;
  required: boolean;
  description: string;
  default: string;
  choices: string[];
}

export interface TestableWorkflow {
  workflow_id: string;
  params: TestParam[];
}

/** A test run only reads: a manifest declaring an external write (post, vote, message) is never offered. */
export function readOnly(manifest: unknown): boolean {
  const effects = (manifest as { side_effects?: unknown })?.side_effects;
  if (!Array.isArray(effects)) return false;
  return !effects.some((e) => (e as { class?: string })?.class === 'external_write');
}

export function testParams(manifest: unknown): TestParam[] {
  const properties = (manifest as { params?: { properties?: Record<string, any> } })?.params?.properties ?? {};
  return Object.entries(properties).map(([name, spec]) => ({
    name,
    required: spec?.required === true,
    description: typeof spec?.description === 'string' ? spec.description : '',
    default: spec?.default === undefined || spec?.default === null ? '' : String(spec.default),
    choices: Array.isArray(spec?.enum_values) ? spec.enum_values.map(String) : [],
  }));
}

/** The form's text values as the manifest's kinds; empty optional values are left out. */
export function coerceParams(manifest: unknown, values: Record<string, unknown>): Record<string, unknown> {
  const properties = (manifest as { params?: { properties?: Record<string, any> } })?.params?.properties ?? {};
  const out: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(properties)) {
    const raw = values[name];
    const text = raw === undefined || raw === null ? '' : String(raw).trim();
    if (!text) {
      if (spec?.required === true) throw new Error(`${name} is needed.`);
      continue;
    }
    if (spec?.kind === 'integer' || spec?.kind === 'number') {
      const n = Number(text);
      if (!Number.isFinite(n)) throw new Error(`${name} must be a number.`);
      out[name] = spec.kind === 'integer' ? Math.trunc(n) : n;
    } else if (spec?.kind === 'boolean') {
      out[name] = text === 'true';
    } else {
      out[name] = text;
    }
  }
  return out;
}
