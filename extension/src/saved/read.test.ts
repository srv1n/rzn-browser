import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { saveReaders as packed } from 'virtual:rzn-packaged-scripts';
import { readWorkflows, saveReaders } from '../../packagedScriptsBuild';
import { inPlace } from './inPlace';
import { isReadable, itemProblem, itemsOf, wholeItems } from './item';
import { pageAddress } from './address';
import { pressReader, readerFor, readPage } from './read';

const step = (id: string, kind: string, side_effects: string[] | undefined = ['read_only'], inputs?: object) => ({ id, action: { kind, side_effects, inputs } });

it('in place runs only reading steps and never a write', () => {
  const kept = inPlace({ side_effects: [{ class: 'read_only' }], steps: [
    step('a', 'navigate_to_url', ['browser_state']), step('b', 'scroll_element_into_view'), step('c', 'infinite_scroll'),
    step('d', 'dismiss_popups'), step('e', 'execute_javascript', ['browser_state'], { script: 'location.assign("/x")' }),
    step('f', 'wait_for_navigation'), step('g', 'wait_for_element'),
    step('h', 'execute_javascript', ['read_only'], { script: 'return 1', captured_responses: true }), { id: 'i', action: { kind: 'execute_javascript' } },
  ] });
  expect(kept.steps.map((s: any) => s.id)).toEqual(['g', 'h']);
  expect(kept.steps[1].action.inputs).toEqual({ script: 'return 1', params: { in_place: true } });
  expect(() => inPlace({ side_effects: [{ class: 'external_write' }], steps: [step('a', 'wait_for_element')] })).toThrow('writes');
  expect(() => inPlace({ steps: [step('a', 'navigate_to_url')] })).toThrow('nothing');
});

it('the four readers are packed as they run in place, with no script text left', () => {
  expect(Object.fromEntries(Object.entries(packed).map(([id, { manifest }]) => [id, manifest.steps.map((s: any) => s.id)]))).toEqual({
    'web/page': ['read'], 'x/open': ['s3', 's4', 's5'], 'linkedin/open': ['s3', 's4'], 'reddit/thread': ['s4', 's5'],
  });
  for (const { manifest } of readWorkflows(Object.keys(saveReaders))) {
    const { manifest: held, scripts } = packed[manifest.id];
    for (const { id, action } of held.steps) if (action.inputs?.script) { expect(action.inputs.script).toBe(id); expect(scripts[id]).toBeTypeOf('function'); }
  }
  expect(Object.entries(saveReaders).filter(([, sites]) => sites === null)).toEqual([['web/page', null]]);
});

const X = { workflow: 'x/open', param: 'url' }, LI = { workflow: 'linkedin/open', param: 'url' };
const REDDIT = { workflow: 'reddit/thread', param: 'post', rendered: false }, WEB = { workflow: 'web/page', param: 'url', rendered: false };
const post = (r: object) => ({ ...r, rendered: false }), list = (r: object) => ({ ...r, rendered: true });
const pages: [string, object | null][] = [
  ['https://x.com/jack/status/20', post(X)], ['https://twitter.com/jack/status/20?s=20', post(X)], ['https://x.com/i/web/status/20', post(X)],
  ['https://x.com/a/article/1890', post(X)], ['https://x.com/home', list(X)], ['https://x.com/jack', list(X)], ['https://x.com/jack/with_replies', list(X)],
  ['https://x.com/search?q=offline%20notes', list(X)], ['https://x.com/i/lists/1234567890', list(X)],
  ...['messages', 'messages/123-456', 'i/bookmarks', 'settings/account', 'notifications', 'jack/followers'].map(p => [`https://x.com/${p}`, null] as [string, null]),
  ['https://www.linkedin.com/feed/update/urn:li:activity:7400000000000000000/', post(LI)],
  ['https://www.linkedin.com/posts/ada_notes-activity-7400000000000000000-AbCd', post(LI)], ['https://www.linkedin.com/feed/', list(LI)],
  ['https://www.linkedin.com/in/ada/recent-activity/all/', list(LI)], ['https://www.linkedin.com/company/stripe/posts/', list(LI)],
  ['https://www.linkedin.com/company/stripe/', list(LI)], ['https://www.linkedin.com/in/ada/', list(LI)],
  ['https://www.linkedin.com/pulse/offline-notes-ada-example-abcde/', WEB], ['https://www.linkedin.com/messaging/thread/2-abc/', null],
  ['https://www.linkedin.com/newsletters/offline-notes-7000000000000000000/', null], ['https://www.linkedin.com/jobs/view/123/', null],
  ['https://www.reddit.com/r/rust/comments/1y2ifey/a_title/', REDDIT], ['https://old.reddit.com/r/rust/comments/1y2ifey/', REDDIT],
  ['https://www.reddit.com/comments/1y2ifey', REDDIT], ['https://www.reddit.com/r/rust/', null],
  ['https://voicebraindump.com/offline', WEB], ['https://notx.com/a/status/1', WEB], ['chrome://settings', null],
];
it('a post or thread is read by its site reader; a press reads any other page as text', () => {
  for (const [url, expected] of pages) {
    expect(readerFor(url), url).toEqual(expected);
    expect(pressReader(url), url).toEqual(expected && !(expected as any).rendered ? expected : WEB);
  }
});

const sample = (path: string) => JSON.parse(readFileSync(new URL(`../../../workflows/${path}`, import.meta.url), 'utf8')).output;
it('a read gives one item or a page of them, without the account that read it', () => {
  const page = sample('web/samples/web_page.sample.json');
  expect(itemsOf({ ...page, account: { context: 'public' } })).toEqual([page]);
  expect(itemsOf({ type: 'rzn.items/v2', items: [page, page] })).toHaveLength(2);
  expect(() => itemsOf({ type: 'other' })).toThrow('not rzn.item/v2');
  expect(() => itemsOf(null)).toThrow();
});

it('an item the server would refuse is held back; one read in part is for a press only, and only with text', () => {
  const page = sample('web/samples/web_page.sample.json');
  expect(itemProblem(page)).toBeNull();
  for (const [change, problem] of [
    [{ type: 'x' }, 'type'], [{ key: 'no key' }, 'key'], [{ url: '' }, 'url'], [{ author: {} }, 'author'], [{ published_in: undefined }, 'published_in'],
    [{ published_at: 'yesterday' }, 'published_at'], [{ blocks: [] }, 'blocks'], [{ blocks: [page.blocks[0], page.blocks[0]] }, 'block id'],
    [{ blocks: [{ ...page.blocks[0], parent: 'later' }] }, 'block parent'], [{ fields: { a: { b: 1 } } }, 'fields'],
  ] as const) expect(itemProblem({ ...page, ...change }), problem).toBe(problem);
  const part = { ...page, truncated: { reason: 'text_collapsed', returned_blocks: 1 } };
  expect(itemProblem(part)).toBeNull();
  expect(wholeItems([page, part])).toEqual([page]);
  expect([page, part, { ...part, blocks: [{ id: 'b0', kind: 'paragraph', text: ' ' }] }].map(isReadable)).toEqual([true, true, false]);
});

it('`#/` and `#!` are part of an address, a place on the page is not', () => {
  expect(['https://a.example/#/one', 'https://a.example/#!two', 'https://a.example/x#part', 'https://a.example/#/one#part', 'https://a.example/x'].map(pageAddress))
    .toEqual(['https://a.example/#/one', 'https://a.example/#!two', 'https://a.example/x', 'https://a.example/#/one', 'https://a.example/x']);
});

it('a tab that is at another address than the one asked for is not read', async () => {
  const executeScript = vi.fn();
  vi.stubGlobal('chrome', { tabs: { get: async () => ({ url: 'https://a.example/#/two' }) }, webNavigation: { getFrame: async () => ({ documentId: 'd' }) }, scripting: { executeScript } });
  await expect(readPage(1, pressReader('https://a.example/'), 'https://a.example/#/one')).rejects.toThrow('moved');
  expect(executeScript).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
