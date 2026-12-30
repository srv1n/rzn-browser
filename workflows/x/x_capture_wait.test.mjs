import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { page, runStep } from '../../scripts/workflow_samples/fake_dom.mjs';
import { userTweets, searchTimeline, listTimeline } from '../../scripts/workflow_samples/x_fixtures.mjs';

const url = 'https://x.com/jack';
for (const [name, id, batch] of [
  ['profile_posts', 's5', userTweets], ['search_posts', 's5', searchTimeline],
  ['list_timeline', 's5', listTimeline], ['export_account', 's3_1', searchTimeline],
  ['home_timeline_digest', 's4'], ['timeline_full', 'c1'],
]) {
  const wf = JSON.parse(readFileSync(new URL('./x_' + name + '.json', import.meta.url)));
  const args = [name === 'list_timeline' ? '' : 'jack', '20', ''];
  const wait = capture => runStep(wf, id, args, { captured_responses: capture });
  if (batch) {
    assert.equal(wf.steps.find(s => s.id === id).action.inputs.captured_responses, true);
    page('<main><span>Something went wrong: private query</span></main>', url).hidden = true;
    assert.equal((await wait(batch)).stop_workflow, undefined);
    assert.ok(window.__rznCards.done);
    if (id === 's5') {
      const out = await runStep(wf, 's6', args, { captured_responses: batch });
      assert.ok(out.items.length > 0);
    }
  }
  page('<main><span>Something went wrong: private query</span></main>', url);
  await assert.rejects(wait({ responses: [{ status: 200, json: {data: {}} }] }), {message: 'x_error_notice'});
  page('<main></main>', 'https://x.com/i/flow/login');
  await assert.rejects(wait(), {message: 'login_wall'});
  for (const hidden of [true, false]) {
    page('<main></main>', url).hidden = hidden;
    const now = Date.now;
    let clock = 0;
    Date.now = () => clock += 25000;
    try {
      await assert.rejects(wait(), {message: hidden ? 'page_hidden' : 'no_posts_rendered_or_captured'});
    } finally { Date.now = now; }
  }
}
console.log('ok');
