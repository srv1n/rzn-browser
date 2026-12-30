import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { page, parse, runStep } from '../../scripts/workflow_samples/fake_dom.mjs';

const url = 'https://x.com/jack';
const batch = start => ({ status: 200, json: Array.from({ length: 20 }, (_, i) => {
  const id = String(1900000000000000000n + BigInt(start + i));
  return { tweet_results: { result: {
    rest_id: id, core: { user_results: { result: { rest_id: '12', core: { screen_name: 'jack', name: 'Jack' } } } },
    legacy: { id_str: id, user_id_str: '12', full_text: 'post ' + id, conversation_id_str: id,
      created_at: 'Fri Nov 20 08:15:00 +0000 2026' },
  } } };
}) });

// Each script sees only the responses available at entry, as in the extension.
let clock, tick;
const now = Date.now, timer = globalThis.setTimeout;
Date.now = () => clock;
globalThis.setTimeout = (resolve, ms) => { clock += ms; tick(); resolve(); };
globalThis.getComputedStyle = () => ({});
try {
  for (const name of ['search_posts', 'list_timeline', 'profile_posts', 'export_account']) {
    const wf = JSON.parse(readFileSync(new URL('./x_' + name + '.json', import.meta.url)));
    const exporting = name === 'export_account';
    const dates = ['2026-01-01', '2027-01-01'];
    async function run({ hidden = true, limit = 100, arrivals = [0], promoted = false, notice = '', address = url } = {}) {
      clock = 0;
      const doc = page('<main><span>' + notice + '</span></main>', address);
      doc.hidden = hidden;
      const responses = [];
      const draw = response => {
        for (const { tweet_results: { result: t } } of response.json) {
          doc.querySelector('main').append(parse(`<article><a href="/jack/status/${t.rest_id}"><time></time></a><div data-testid="tweetText">${t.legacy.full_text}</div></article>`).children[0]);
        }
      };
      let scrolls = 0, drawn = false;
      window.innerHeight = 700;
      window.scrollBy = () => {
        scrolls++;
        if (!hidden) {
          const next = batch(responses.length * 20);
          responses.push(next);
          draw(next);
        }
      };
      tick = () => {
        while (arrivals[responses.length] <= clock) responses.push(batch(responses.length * 20));
        if (promoted && responses.length) responses[0].json[0].promotedMetadata = {};
        if (!hidden && !drawn && clock >= 600 && responses.length) {
          draw(responses[0]);
          drawn = true;
        }
      };
      tick();
      for (const step of wf.steps.filter(s => /^s[56]$|^s3_\d+$|^s4$/.test(s.id))) {
        const args = step.action.inputs.args.map(v => ({
          '{handle}': 'jack', '{max_posts}': String(limit), '{since_date}': dates[0], '{until_date}': dates[1],
        })[v] ?? v);
        while (args.length < 10) args.push(undefined);
        const out = await runStep(wf, step.id, args, step.action.inputs.captured_responses
          ? { captured_responses: { responses: responses.slice() } } : {});
        if (out.stop_workflow || step === wf.steps.at(-1)) return { ...out, scrolls };
      }
    }

    if (name !== 'profile_posts') {
      const visible = await run({ hidden: false });
      assert.equal(visible.scrolls, 4, name);
      assert.equal((visible.items ?? visible.posts).length, 100, name);
      if (!exporting) assert.equal(visible.stop_reason, 'limit');
    }
    for (const [arrivals, count, reason] of [
      [[0], 20, 'budget'], [[0, 3000, 23000], 60, 'budget'],
      [[0, 1000, 3000, 8000, 23000], 100, 'limit'], [[23000], 20, 'budget'],
    ]) {
      const result = await run({ arrivals });
      assert.equal(result.scrolls, 0);
      const profile = name === 'profile_posts';
      assert.equal((result.items ?? result.posts).length, profile ? 20 : count, name);
      assert.equal(result.stop_reason, profile ? 'limit' : reason, name);
    }
    const short = await run({ limit: 20, promoted: true });
    assert.equal((short.items ?? short.posts).length, 19);
    assert.equal(short.stop_reason, 'budget');
    if (exporting) {
      const later = await run({ arrivals: [0, 35000], limit: 40 });
      assert.equal(later.posts_found, 40);
      assert.equal(later.stop_reason, 'limit');
      assert.ok(clock < 72000);
    }
    const login = run({ address: 'https://x.com/i/flow/login' });
    if (exporting) await assert.rejects(login, { message: 'login required' });
    else {
      const wall = await login;
      assert.equal(wall.stop_workflow, true);
      assert.equal(wall.stop_reason, 'auth'); // runner ListingStop => auth_wall
    }
    for (const [notice, message] of [
      ['These posts are protected', 'x_protected'], ['Account suspended', 'x_suspended'],
      ['This account doesn’t exist', 'x_account_missing'], ['Something went wrong: private', 'x_error_notice'],
    ]) await assert.rejects(run({ notice }), { message });
    assert.equal((await run({ notice: '@jack hasn’t posted', arrivals: [] })).stop_reason, 'exhausted');
    await assert.rejects(run({ arrivals: [] }), { message: 'page_hidden' });
    await assert.rejects(run({ hidden: false, arrivals: [] }), { message: 'no_posts_rendered_or_captured' });
  }
} finally {
  Date.now = now;
  globalThis.setTimeout = timer;
}
console.log('ok');
