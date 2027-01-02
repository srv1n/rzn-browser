// Fixture check for photo-only / wordless posts and wordless quoted posts across the four X read
// workflows: every block keeps "text" (string, "" when wordless) and every item validates against
// schema/rzn.item.v2.json. Run: node workflows/x/x_empty_text.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { page, runStep } from '../../scripts/workflow_samples/fake_dom.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const itemSchema = JSON.parse(fs.readFileSync(path.join(root, 'schema/rzn.item.v2.json'), 'utf8'));

function resolveRef(rootSchema, ref) {
  return ref.slice(2).split('/').reduce((cur, part) => cur[part], rootSchema);
}

function matchesType(val, type) {
  if (type === 'null') return val === null;
  if (type === 'array') return Array.isArray(val);
  if (type === 'object') return val !== null && typeof val === 'object' && !Array.isArray(val);
  if (type === 'integer') return typeof val === 'number' && Number.isInteger(val);
  if (type === 'number') return typeof val === 'number' && Number.isFinite(val);
  return typeof val === type;
}

function validate(val, schema, rootSchema = itemSchema, at = '$') {
  if (schema.$ref) return validate(val, resolveRef(rootSchema, schema.$ref), rootSchema, at);
  if (schema.anyOf) {
    const errs = schema.anyOf.map((s) => validate(val, s, rootSchema, at));
    return errs.some((e) => e.length === 0) ? [] : [`${at}: failed anyOf (${errs.flat().join('; ')})`];
  }
  if (schema.oneOf) {
    const ok = schema.oneOf.filter((s) => validate(val, s, rootSchema, at).length === 0).length;
    return ok === 1 ? [] : [`${at}: expected 1 oneOf match, got ${ok}`];
  }
  const errors = [];
  if (schema.const !== undefined && val !== schema.const) errors.push(`${at}: expected const ${JSON.stringify(schema.const)}`);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(val, t))) return [`${at}: expected ${types.join('|')}, got ${val === null ? 'null' : typeof val}`];
  }
  if (typeof val === 'number' && schema.minimum !== undefined && val < schema.minimum) errors.push(`${at}: ${val} < ${schema.minimum}`);
  if (Array.isArray(val) && schema.items) {
    val.forEach((el, i) => errors.push(...validate(el, schema.items, rootSchema, `${at}[${i}]`)));
  }
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    for (const req of schema.required || []) {
      if (!(req in val)) errors.push(`${at}: missing required property "${req}"`);
    }
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(val)) {
      if (k in props) errors.push(...validate(v, props[k], rootSchema, `${at}.${k}`));
      else if (schema.additionalProperties === false) errors.push(`${at}: unexpected property "${k}"`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        errors.push(...validate(v, schema.additionalProperties, rootSchema, `${at}.${k}`));
      }
    }
  }
  return errors;
}

const loadWf = (name) => JSON.parse(fs.readFileSync(path.join(here, name), 'utf8'));

// Fake page with three cards (card-fallback path):
// 1. post with words
// 2. post with only a photo (no words)
// 3. post quoting a post without words (photo-only quote)
const fakeHtml = `<html><body><main>
  <article data-testid="tweet">
    <div data-testid="User-Name"><span>Alice</span></div>
    <a href="/alice/status/1900000000000000001"><time datetime="2026-11-20T08:00:00.000Z">Nov 20</time></a>
    <div data-testid="tweetText">Post with words.</div>
  </article>
  <article data-testid="tweet">
    <div data-testid="User-Name"><span>Alice</span></div>
    <a href="/alice/status/1900000000000000002"><time datetime="2026-11-20T08:01:00.000Z">Nov 20</time></a>
    <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/photo1?format=jpg" alt="Sunset" /></div>
  </article>
  <article data-testid="tweet">
    <div data-testid="User-Name"><span>Alice</span></div>
    <a href="/alice/status/1900000000000000003"><time datetime="2026-11-20T08:02:00.000Z">Nov 20</time></a>
    <div data-testid="tweetText">Quoting a wordless photo post.</div>
    <div role="link" data-href="/bob/status/1900000000000000099">
      <div data-testid="User-Name"><span>Bob</span><span>@bob</span></div>
      <a href="/bob/status/1900000000000000099"><time datetime="2026-11-19T10:00:00.000Z">Nov 19</time></a>
      <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/quoted1?format=jpg" alt="Image" /></div>
    </div>
  </article>
</main></body></html>`;

// Same three posts via captured GraphQL responses.
const user = (id, sn, name) => ({ __typename: 'User', rest_id: id, core: { screen_name: sn, name }, legacy: {} });
const alice = user('1', 'alice', 'Alice');
const bob = user('2', 'bob', 'Bob');
const photoMedia = (url, tco) => ({ extended_entities: { media: [{ type: 'photo', media_url_https: url, url: tco }] } });
const tweet = (id, u, text, extra = {}) => ({
  __typename: 'Tweet',
  rest_id: id,
  core: { user_results: { result: u } },
  legacy: { id_str: id, user_id_str: u.rest_id, full_text: text, created_at: 'Fri Nov 20 08:15:00 +0000 2026', conversation_id_str: id, lang: 'en', ...extra },
});
const entry = (t) => ({ entryId: 'tweet-' + t.rest_id, content: { itemContent: { tweet_results: { result: t } } } });
const tWords = tweet('1900000000000000001', alice, 'Post with words.');
const tPhoto = tweet('1900000000000000002', alice, 'https://t.co/img1', photoMedia('https://pbs.twimg.com/media/photo1.jpg', 'https://t.co/img1'));
const tQuotedWordless = tweet('1900000000000000099', bob, 'https://t.co/img2', photoMedia('https://pbs.twimg.com/media/quoted1.jpg', 'https://t.co/img2'));
const tQuoting = { ...tweet('1900000000000000003', alice, 'Quoting a wordless photo post.'), quoted_status_result: { result: tQuotedWordless } };
const captured = {
  responses: [{
    status: 200,
    url: 'https://x.com/i/api/graphql/q1/UserTweets?v=1',
    json: { data: { timeline: { instructions: [{ type: 'TimelineAddEntries', entries: [entry(tWords), entry(tPhoto), entry(tQuoting)] }] } } },
  }],
};

function assertThreeValidItems(items, label) {
  assert.equal(items.length, 3, `${label}: expected 3 items, got ${items.length}`);
  for (const item of items) {
    const errs = validate(item, itemSchema);
    assert.deepEqual(errs, [], `${label} (${item.key}): schema errors: ${errs.join('; ')}`);
    for (const b of item.blocks) {
      assert.equal(typeof b.text, 'string', `${label} (${item.key}/${b.id}): block.text must be string`);
    }
  }
  assert.equal(items[0].blocks[0].text, 'Post with words.', `${label}: post 1 text`);
  assert.equal(items[1].blocks[0].text, '', `${label}: photo-only post text`);
  assert.equal(items[2].blocks[0].text, 'Quoting a wordless photo post.', `${label}: quoting post text`);
  assert.equal(items[2].blocks[1].kind, 'quoted', `${label}: quoted block kind`);
  assert.equal(items[2].blocks[1].text, '', `${label}: wordless quoted post text`);
}

// 1. Listing workflows: card-fallback path (fake page, no captured responses) and captured path.
for (const [file, args, url] of [
  ['x_profile_posts.json', ['alice', '20'], 'https://x.com/alice'],
  ['x_list_timeline.json', ['1234567890', '40'], 'https://x.com/i/lists/1234567890'],
  ['x_search_posts.json', ['alice', '40'], 'https://x.com/search?q=from%3Aalice'],
]) {
  const wf = loadWf(file);
  page(fakeHtml, url);
  const fromCards = await runStep(wf, 's6', args, { captured_responses: { responses: [] } });
  assertThreeValidItems(fromCards.items, `${file} (cards)`);

  page('<html><body><main></main></body></html>', url);
  const fromCaptured = await runStep(wf, 's6', args, { captured_responses: captured });
  assertThreeValidItems(fromCaptured.items, `${file} (captured)`);
}

// 2. x_open.json (s5): in-place cards on fake page + captured single-post opens.
const openWf = loadWf('x_open.json');
page(fakeHtml, 'https://x.com/alice');
globalThis.__rzn_params = { in_place: true };
const openInPlace = await runStep(openWf, 's5', [''], { captured_responses: { responses: [] } });
delete globalThis.__rzn_params;
assertThreeValidItems(openInPlace.items, 'x_open.json (in-place cards)');

const openCapturedItems = [];
for (const id of ['1900000000000000001', '1900000000000000002', '1900000000000000003']) {
  page('<html><body><main></main></body></html>', `https://x.com/alice/status/${id}`);
  const item = await runStep(openWf, 's5', [`https://x.com/alice/status/${id}`], { captured_responses: captured });
  openCapturedItems.push(item);
}
assertThreeValidItems(openCapturedItems, 'x_open.json (captured)');

console.log('ok');
