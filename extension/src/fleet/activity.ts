// What this browser ran, kept in the extension so the Activity page works with no helper: server
// jobs, test runs started from the Activity page and the account checks (whoami). Service-worker
// module; the page reads it through `account.activity`.
//
// - The newest 200 entries are kept in `chrome.storage.local`; older ones drop off.
// - Each entry is the outcome only: workflow, times, status, the failure class, step and message,
//   and how many items the run returned. No page content is stored.
import type { KeyValueStore } from './catalog';
import type { RunResultLike } from './contract';

export const ACTIVITY_KEY = 'fleet.activity';
export const ACTIVITY_LIMIT = 200;

export type ActivityKind = 'job' | 'test' | 'check';

export interface ActivityEntry {
  id: string;
  kind: ActivityKind;
  workflow_id: string;
  status: string;
  started_at_ms: number;
  finished_at_ms: number;
  error_class: string | null;
  failing_step: number | null;
  message: string | null;
  /** Items the run returned (the first list in its output), when it returned a list. */
  items: number | null;
}

/** The entry for one finished run. */
export function activityEntry(kind: ActivityKind, id: string, workflowId: string, status: string, startedAt: number, finishedAt: number, result: RunResultLike): ActivityEntry {
  const summary = result.failure_summary as { error_class?: string; failing_step_index?: number | null; message?: string } | undefined;
  const error = result.error as { message?: string } | undefined;
  const failed = status !== 'succeeded';
  return {
    id,
    kind,
    workflow_id: workflowId,
    status,
    started_at_ms: startedAt,
    finished_at_ms: finishedAt,
    error_class: failed ? summary?.error_class ?? null : null,
    failing_step: failed && typeof summary?.failing_step_index === 'number' ? summary.failing_step_index : null,
    message: failed ? [...(summary?.message || error?.message || '')].slice(0, 500).join('') || null : null,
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

export function createActivity(kv: KeyValueStore) {
  let writing: Promise<void> = Promise.resolve();
  const list = async () => (await kv.get<ActivityEntry[]>(ACTIVITY_KEY)) ?? [];
  return {
    /** Newest first. */
    list,
    /** Writes one at a time, so two runs finishing together both land. */
    record(entry: ActivityEntry): Promise<void> {
      writing = writing.then(async () => {
        await kv.set(ACTIVITY_KEY, [entry, ...(await list())].slice(0, ACTIVITY_LIMIT));
      }).catch((error) => console.warn('[fleet] activity not saved:', error));
      return writing;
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
