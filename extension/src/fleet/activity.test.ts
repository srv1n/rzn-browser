import { describe, expect, it } from 'vitest';
import { ACTIVITY_KEY, ACTIVITY_LIMIT, activityEntry, coerceParams, createActivity, itemCount, readOnly, testParams } from './activity';
import { MemoryKeyValueStore } from './catalog';
import { ACTIVITY_TTL_MS } from './resultPrivacy';

const listing = {
  side_effects: [{ class: 'browser_state' }, { class: 'read_only' }],
  params: { properties: {
    subreddit: { kind: 'string', required: true, description: 'Subreddit name' },
    sort: { kind: 'string', enum_values: ['top', 'hot'], default: 'top' },
    limit: { kind: 'integer', default: 25 },
  } },
};

describe('activity', () => {
  it('a failed run keeps its class and step; a succeeded one its item count', () => {
    const failed = activityEntry('job', 'job_1', 'reddit/listing', 'failed', 10, 2_010, {
      version: 'v', run_id: 'r', workflow_id: 'x', status: 'failed',
      failure_summary: { error_class: 'selector_not_found', failing_step_index: 1, message: 'private form sentinel' },
    });
    expect(failed).toMatchObject({ workflow_id: 'reddit/listing', error_class: 'selector_not_found', failing_step: 1, message: 'Page element not found', items: null });
    const ok = activityEntry('test', 't', 'reddit/listing', 'succeeded', 0, 1, { version: 'v', run_id: 'r', workflow_id: 'x', status: 'succeeded', output: { posts: [1, 2, 3], next: 'c' } });
    expect(ok).toMatchObject({ error_class: null, message: null, items: 3 });
    expect(itemCount([1])).toBe(1);
    expect(itemCount({ a: 'b' })).toBeNull();
  });

  it('projects a legacy failure without rewriting its stored message', async () => {
    const kv = new MemoryKeyValueStore();
    const rows = [{id: 'j', workflow_id: 'w', status: 'failed', finished_at_ms: 42,
      error_class: 'timeout', message: 'private form sentinel'}];
    await kv.set(ACTIVITY_KEY, rows);
    expect((await createActivity(kv, () => 43).list())[0].message).toBe('timeout');
    expect(await kv.get(ACTIVITY_KEY)).toEqual(rows);
  });

  it('keeps the newest entries first, capped', async () => {
    const activity = createActivity(new MemoryKeyValueStore(), () => ACTIVITY_LIMIT + 5);
    const entry = (n: number) => activityEntry('job', `j${n}`, 'w/x', 'succeeded', n, n, { version: 'v', run_id: 'r', workflow_id: 'w', status: 'succeeded' });
    await Promise.all(Array.from({ length: ACTIVITY_LIMIT + 5 }, (_, n) => activity.record(entry(n))));
    const list = await activity.list();
    expect(list).toHaveLength(ACTIVITY_LIMIT);
    expect(list[0].id).toBe(`j${ACTIVITY_LIMIT + 4}`);
  });

  it('retention_and_revoke: old and unrelated account activity stays unavailable', async () => {
    const kv = new MemoryKeyValueStore();
    let now = ACTIVITY_TTL_MS;
    let scope: string | undefined = 'paired-account';
    const activity = createActivity(kv, () => now, async () => scope);
    const row = activityEntry('job', 'job_1', 'reddit/listing', 'succeeded', now, now, {
      version: 'v', run_id: 'r', workflow_id: 'w', status: 'succeeded', output: ['unrelated-page-sentinel'],
    });
    await activity.record(row);
    expect(await activity.list()).toEqual([row]);
    expect(JSON.stringify(await kv.get(ACTIVITY_KEY))).not.toContain('unrelated-page-sentinel');
    scope = 'different-account';
    expect(await activity.list()).toEqual([]);
    await activity.record({...row, id: 'another'});
    expect(await activity.clearFor('paired-account')).toBe(false);
    expect(await activity.clearFor('different-account')).toBe(true);
    expect(await activity.list()).toEqual([]);
    scope = undefined;
    expect(await activity.list()).toEqual([]);
    scope = 'paired-account';
    expect(await activity.list()).toEqual([row]);
    now += ACTIVITY_TTL_MS;
    expect(await activity.list()).toEqual([]);
    expect(await kv.get(ACTIVITY_KEY)).toEqual([]);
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
