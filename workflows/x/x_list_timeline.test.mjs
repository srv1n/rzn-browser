// Fixture check for x/list_timeline's mapping step (s6): the list's ListLatestTweetsTimeline
// batches the page loaded become rzn.item/v2 items from every member, reposts and ads dropped,
// plus a card no batch carried. Run: node workflows/x/x_list_timeline.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { page, runStep } from '../../scripts/workflow_samples/fake_dom.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const wf = JSON.parse(fs.readFileSync(path.join(here, 'x_list_timeline.json'), 'utf8'));
assert.equal(wf.steps[0].action.kind, 'capture_responses');
assert.ok(new RegExp(wf.steps[0].action.inputs.url_pattern).test('https://x.com/i/api/graphql/q1/ListLatestTweetsTimeline?variables=%7B%7D'));

const user = (id, sn) => ({ __typename: 'User', rest_id: id, core: { screen_name: sn, name: sn.toUpperCase() }, legacy: {} });
const tweet = (id, u, text, extra = {}) => ({ __typename: 'Tweet', rest_id: id, core: { user_results: { result: u } },
  legacy: { id_str: id, user_id_str: u.rest_id, full_text: text, created_at: 'Fri Nov 20 08:15:00 +0000 2026', conversation_id_str: id, lang: 'en', ...extra } });
const entry = (t, extra = {}) => ({ entryId: 'tweet-' + t.rest_id, content: { itemContent: { tweet_results: { result: t }, ...extra } } });
const ann = user('1', 'ann'), bob = user('2', 'bob');
const batch = { data: { list: { tweets_timeline: { timeline: { instructions: [{ type: 'TimelineAddEntries', entries: [
  entry(tweet('1900000000000000001', ann, 'Ann on the list.')),
  entry(tweet('1900000000000000002', bob, 'Bob on the list.')),
  entry(tweet('1900000000000000003', bob, 'RT @ann: x', { retweeted_status_result: { result: tweet('1900000000000000001', ann, 'x') } })),
  entry(tweet('1900000000000000004', ann, 'An ad.'), { promotedMetadata: {} }),
] }] } } } } };
const captured = { responses: [{ status: 200, url: 'https://x.com/i/api/graphql/q1/ListLatestTweetsTimeline?v=1', json: batch }] };

// The page still shows one card from a third member no captured batch carried.
page(`<html><body><main><article data-testid="tweet">
  <div data-testid="User-Name"><span>Cy</span></div>
  <a href="/cy/status/1899999999999999999"><time datetime="2026-11-19T10:00:00.000Z">Nov 19</time></a>
  <div data-testid="tweetText">Cy's older post.</div>
</article></main></body></html>`, 'https://x.com/i/lists/1234567890');

const out = await runStep(wf, 's6', ['1234567890', '40'], { captured_responses: captured });
assert.equal(out.type, 'rzn.items/v2');
assert.equal(out.listing, 'feed');
assert.deepEqual(out.items.map((i) => [i.key, i.author.id]), [
  ['x:post:1900000000000000001', 'ann'],
  ['x:post:1900000000000000002', 'bob'],
  ['x:post:1899999999999999999', 'cy'],
]);
assert.equal(out.items[1].blocks[0].text, 'Bob on the list.');
assert.equal(out.items[2].truncated.reason, 'post_detail_unavailable');

// max_posts caps what comes back.
assert.equal((await runStep(wf, 's6', ['1234567890', '1'], { captured_responses: captured })).items.length, 1);
console.log('ok');
