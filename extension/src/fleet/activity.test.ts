import { describe, expect, it } from 'vitest';
import { ACTIVITY_KEY, ACTIVITY_LIMIT, activityEntry, activityLog, coerceParams, createActivity, itemCount, readOnly, testParams } from './activity';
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
  it('activity_keeps_failure_message', async () => {
    const kv = new MemoryKeyValueStore();
    const activity = createActivity(kv, () => 2_010);
    const failed = activityEntry('job', 'job_1', 'reddit/listing', 'failed', 10, 2_010, {
      version: 'v', run_id: 'r', workflow_id: 'x', status: 'failed',
      failure_summary: { error_class: 'selector_not_found', failing_step_index: 1, message: [
        'No posts found for request fld_device_secret',
        '{"access_token":"access-secret","refresh_token":"refresh-secret"}',
        'Authorization: Basic authorization-secret',
        'Cookie: session=cookie-secret; another=other-cookie-secret',
      ].join('\n') },
    });
    const message = 'No posts found';
    await activity.record(failed);
    expect(await kv.get(ACTIVITY_KEY)).toEqual([{...failed, message}]);
    expect(await activity.list()).toEqual([{...failed, message}]);
    expect(failed).toMatchObject({ workflow_id: 'reddit/listing', error_class: 'selector_not_found', failing_step: 1, message, items: null });

    const capped = activityEntry('test', 't', 'w', 'failed', 0, 1, { version: 'v', run_id: 'r', workflow_id: 'w', status: 'failed',
      error: { message: `${'🧭'.repeat(499)} fld_very_private` } });
    expect(capped.message).toBe('Run failed');
  });

  it.each([
    ['no readable text on https://app.example.com/reset?token=abc123&email=a@b.com#private', 'No readable text'],
    ['site_challenge: app.example.com is showing a bot check ("Inbox (3) - jane@corp.com")', 'Site showed a bot check'],
    ['URL must be on www.g2.com: https://user:pw@evil.com/private?sig=1', 'Address outside allowed site'],
    ['auth wall: age_check: Private video title', 'Age check required'],
    ['session=abcd; auth_token=deadbeef', 'engine error'],
    ['{"password":"private","api_key":"secret"}', 'engine error'],
    ['x-csrf-token: secret', 'engine error'],
    ['consent_required: private', 'consent_required'],
    ['video_unavailable: private', 'video_unavailable'],
    ['Error: no readable text on private', 'No readable text'],
    ['Error: page_hidden', 'page_hidden'],
  ])('stores and returns only a fixed reason for %s', async (source, expected) => {
    const message = `EVAL_ERROR: ${source} (execute_javascript)`;
    const kv = new MemoryKeyValueStore();
    const activity = createActivity(kv, () => 20);
    const row = activityEntry('job', 'j', 'web/article', 'failed', 10, 20, {
      version: 'v', run_id: 'r', workflow_id: 'web/article', status: 'failed',
      failure_summary: { error_class: 'engine_error', failing_step_index: 0, message },
    });
    expect(row).toMatchObject({ error_class: 'engine_error', failing_step: 0, message: expected });
    expect(JSON.parse(activityLog([{...row, message}], 'v')).entries).toEqual([row]);
    await activity.record({...row, message});
    expect(await kv.get(ACTIVITY_KEY)).toEqual([row]);
    expect(await activity.list()).toEqual([row]);
  });

  it('a succeeded run keeps the item count', () => {
    const ok = activityEntry('test', 't', 'reddit/listing', 'succeeded', 0, 1, { version: 'v', run_id: 'r', workflow_id: 'x', status: 'succeeded', output: { posts: [1, 2, 3], next: 'c' } });
    expect(ok).toMatchObject({ error_class: null, message: null, items: 3 });
    expect(itemCount([1])).toBe(1);
    expect(itemCount({ a: 'b' })).toBeNull();
  });

  it('removes legacy free text once', async () => {
    const kv = new MemoryKeyValueStore();
    const now = ACTIVITY_TTL_MS + 43;
    const row = {id: 'j', workflow_id: 'w', status: 'failed', finished_at_ms: now - 1,
      error_class: 'timeout', message: 'Navigation timed out\nCookie: session=private form sentinel'};
    const activity = createActivity(kv, () => now);
    await kv.set(ACTIVITY_KEY, [row, {...row, id: 'expired', finished_at_ms: 43}]);
    expect((await activity.list())[0].message).toBe('Navigation timed out');
    expect(await kv.get(ACTIVITY_KEY)).toEqual(await activity.list());
    const stored = await kv.get(ACTIVITY_KEY);
    await activity.list();
    expect(await kv.get(ACTIVITY_KEY)).toBe(stored);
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
    await activity.record({...row, id: 'unbound', kind: 'test'});
    expect(JSON.stringify(await kv.get(ACTIVITY_KEY))).not.toContain('unbound');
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
