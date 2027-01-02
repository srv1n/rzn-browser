import { describe, expect, it } from 'vitest';
import type { ActivityEntry } from '../../fleet/activity';
import { activityTable, logControls, detail, paramFields } from '.';

const entry = (over: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id: 'job_1', kind: 'job', workflow_id: 'reddit/listing', status: 'succeeded', started_at_ms: 1_000, finished_at_ms: 5_000,
  error_class: null, failing_step: null, message: null, items: 25, ...over,
});

describe('activity page', () => {
  it('says what happened in one line', () => {
    expect(detail(entry())).toBe('25 items');
    expect(detail(entry({ message: 'render_unavailable' }))).toBe('25 items · render_unavailable');
    expect(detail(entry({ items: null, message: 'render_unavailable' }))).toBe('render_unavailable');
    expect(detail(entry({ status: 'failed', error_class: 'auth_wall', failing_step: 1, message: 'login required', items: null }))).toBe('auth_wall · step 1: login required');
  });

  it('lists runs newest first with kind, workflow, result and time taken', () => {
    const html = activityTable([entry(), entry({ id: 't', kind: 'test', status: 'failed', message: '<b>x</b>' })], 10_000);
    expect(html).toContain('Test run'); expect(html).toContain('reddit/listing'); expect(html).toContain('4s');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;'); expect(html).not.toContain('<b>x</b>');
    expect(activityTable([])).toContain('Nothing has run in this browser yet.');
  });

  it('builds the inputs from the workflow, with defaults and choices', () => {
    const html = paramFields({ workflow_id: 'reddit/listing', params: [
      { name: 'subreddit', required: true, description: 'Subreddit', default: '', choices: [] },
      { name: 'sort', required: false, description: '', default: 'hot', choices: ['top', 'hot'] },
    ] });
    expect(html).toContain('data-param="subreddit"'); expect(html).toContain('required');
    expect(html).toContain('<option value="hot" selected>');
    expect(paramFields({ workflow_id: 'x/open', params: [] })).toContain('takes no inputs');
  });
});

it('explains missing results separately from run status', () => {
  for (const [delivery, message] of [
    ['delivery_pending', 'Waiting to deliver'], ['delivery_expired', 'Delivery expired'],
    ['delivery_revoked', 'Device access changed'], ['delivery_quota', 'No space'],
    ['delivered', 'Result delivered'], ['delivery_refused', 'Delivery was refused'], ['', ''],
  ]) {
    const html = activityTable([entry({delivery, status: 'failed', error_class: 'timeout', failing_step: 0, message: 'List missing'})]);
    expect(html).toContain('timeout · step 0: List missing');
    const ok = activityTable([entry({delivery})]);
    expect(ok).toContain('25 items');
    expect(ok).toContain(message);
    expect(html).toContain('failed');
    expect(html).toContain(message);
  }
});

it('only offers submission for an enrolled browser with a current view', () => {
  const controls = logControls({clearNonce: 'current', autoSubmit: false});
  expect(controls).toContain('Submit log');
  expect(controls).toContain('Submit failures automatically');
  for (const view of [{}, {revoked: true, clearNonce: 'old', autoSubmit: true}]) {
    expect(logControls(view)).toContain('Sign in to RZN');
    expect(logControls(view)).not.toContain('data-submit-log');
  }
});
