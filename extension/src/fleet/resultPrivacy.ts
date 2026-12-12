// Reviewed output for the pinned Reddit listing. A delivery grant for this
// workflow covers these fields, never the runner's steps, debug, or artifacts.
import type { RunResultLike } from './contract';

export const ACTIVITY_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_PENDING_RESULT_MS = 24 * 60 * 60_000;
export const MAX_RESULT_BYTES = 512 * 1024;
const MAX_LISTING_ROWS = 100;
const MAX_FIELD_LENGTH = 1024;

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
  return {
    type: 'rzn.items/v2',
    listing: 'feed',
    next_cursor: typeof page.next_cursor === 'string' && /^[a-zA-Z0-9_]{1,128}$/.test(page.next_cursor)
      ? page.next_cursor : null,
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

const failureClasses = new Set([
  'selector_not_found', 'timeout', 'navigation', 'auth_wall', 'site_challenge', 'popup_blocked',
  'engine_error', 'cancelled', 'browser_unavailable', 'unknown',
]);

export const safeFailureClass = (value: unknown): string | null =>
  typeof value === 'string' && failureClasses.has(value) ? value : null;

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
