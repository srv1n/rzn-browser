import { describe, expect, it } from 'vitest';
import { ACTIVITY_LIMIT, activityEntry, coerceParams, createActivity, itemCount, readOnly, testParams } from './activity';
import { MemoryKeyValueStore } from './catalog';

const listing = {
  side_effects: [{ class: 'browser_state' }, { class: 'read_only' }],
  params: { properties: {
    subreddit: { kind: 'string', required: true, description: 'Subreddit name' },
    sort: { kind: 'string', enum_values: ['top', 'hot'], default: 'top' },
    limit: { kind: 'integer', default: 25 },
  } },
};

describe('activity', () => {
  it('a failed run keeps its class, step and message; a succeeded one its item count', () => {
    const failed = activityEntry('job', 'job_1', 'reddit/listing', 'failed', 10, 2_010, {
      version: 'v', run_id: 'r', workflow_id: 'x', status: 'failed',
      failure_summary: { error_class: 'selector_not_found', failing_step_index: 1, message: 'no posts' },
    });
    expect(failed).toMatchObject({ workflow_id: 'reddit/listing', error_class: 'selector_not_found', failing_step: 1, message: 'no posts', items: null });
    const ok = activityEntry('test', 't', 'reddit/listing', 'succeeded', 0, 1, { version: 'v', run_id: 'r', workflow_id: 'x', status: 'succeeded', output: { posts: [1, 2, 3], next: 'c' } });
    expect(ok).toMatchObject({ error_class: null, message: null, items: 3 });
    expect(itemCount([1])).toBe(1);
    expect(itemCount({ a: 'b' })).toBeNull();
  });

  it('keeps the newest entries first, capped', async () => {
    const activity = createActivity(new MemoryKeyValueStore());
    const entry = (n: number) => activityEntry('job', `j${n}`, 'w/x', 'succeeded', n, n, { version: 'v', run_id: 'r', workflow_id: 'w', status: 'succeeded' });
    await Promise.all(Array.from({ length: ACTIVITY_LIMIT + 5 }, (_, n) => activity.record(entry(n))));
    const list = await activity.list();
    expect(list).toHaveLength(ACTIVITY_LIMIT);
    expect(list[0].id).toBe(`j${ACTIVITY_LIMIT + 4}`);
  });

  it('offers read-only workflows only, with their inputs typed', () => {
    expect(readOnly(listing)).toBe(true);
    expect(readOnly({ side_effects: [{ class: 'read_only' }, { class: 'external_write' }] })).toBe(false);
    expect(readOnly({})).toBe(false);
    expect(testParams(listing)).toEqual([
      { name: 'subreddit', required: true, description: 'Subreddit name', default: '', choices: [] },
      { name: 'sort', required: false, description: '', default: 'top', choices: ['top', 'hot'] },
      { name: 'limit', required: false, description: '', default: '25', choices: [] },
    ]);
    expect(coerceParams(listing, { subreddit: ' rust ', sort: '', limit: '5' })).toEqual({ subreddit: 'rust', limit: 5 });
    expect(() => coerceParams(listing, { limit: '5' })).toThrow('subreddit is needed.');
    expect(() => coerceParams(listing, { subreddit: 'a', limit: 'x' })).toThrow('limit must be a number.');
  });
});
