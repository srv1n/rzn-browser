import { afterEach, expect, it, vi } from 'vitest';
import { createSaver } from '.';
import { readPage, Unreadable } from './read';
import { copyOldSites, isBank, savedSites, setSite, siteName } from './sites';
import type { Page } from './store';
import { stubSites } from './testSites';

vi.mock('./read', async real => ({ ...await real<typeof import('./read')>(), readPage: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

it('the old site list is copied once, joined with what was switched since, without banks', async () => {
  const sites = stubSites([], {});
  await expect(copyOldSites(async () => { throw new Error('no app'); })).rejects.toThrow();
  await setSite('new.example', true); await setSite('off.example', true); await setSite('off.example', false);
  const ask = vi.fn(async () => ({ capture_sites: ['old.example', 'off.example', 'www.chase.com', 'new.example'], capture_index: 'x' }));
  await copyOldSites(ask);
  expect(sites()).toEqual(['new.example', 'old.example']);
  await setSite('old.example', false); await copyOldSites(ask);
  expect(sites()).toEqual(['new.example']); expect(ask).toHaveBeenCalledTimes(1);
});

it('a typed address becomes the bare site', () => {
  expect(siteName(' https://News.Example.com:8443/a?b ')).toBe('news.example.com');
  expect(siteName('www.lambda.ai/')).toBe('lambda.ai');
  for (const typed of ['  ', 'my dog', 'file:///etc', '[::1]']) expect(siteName(typed), typed).toBeNull();
  expect(isBank('secure.chase.com')).toBe(true); expect(isBank('purchase.com')).toBe(false);
});

const page = (key: string, over: Partial<Page> = {}) => ({ key, url: `https://a.example/${key}`, page_url: `https://a.example/${key}`, title: `Title ${key}`, changed_at: 0, site: 'a.example', text: `line ${key}`, state: 'saved', saved_at: 1, ...over }) as Page;
const saver = (pages: Page[], search: () => Promise<any[]> = async () => []) => createSaver({
  queue: { pages: async () => pages, isFull: async () => false } as any, library: { search, list: async () => { throw new Error('503'); } } as any, person: async () => ({ server_url: 's', user_id: 'u' }), isWorkTab: () => false, watch: async () => {} });

it('a search joins what the server found with pages it does not find yet', async () => {
  const now = Date.now();
  const pages = [page('a'), page('b', { changed_at: now }), page('gone', { state: 'removed', saved_at: undefined, changed_at: now }), page('w', { state: 'waiting', saved_at: undefined }), page('old')];
  const { answer } = saver(pages, async () => [
    { key: 'a', title: 'Title a', url: 'https://a.example/a', text: 'found line' }, { key: 'a', title: 'Title a', url: 'https://a.example/a', text: 'again' },
    { key: 'gone', title: 'x', url: 'https://a.example/gone', text: '' }, { key: '', title: 'Untitled', url: '', text: '' }, { key: 'e', title: 'Elsewhere', url: 'https://b.example/', text: 'z' }]);
  const found: any = await answer({ method: 'items.list', params: { query: 'title' } });
  expect(found.result.items.map((i: any) => [i.id, i.text, i.waiting ?? false])).toEqual([['a', 'found line', false], ['e', 'z', false], ['b', 'line b', false], ['w', 'line w', true]]);
});

it('a search the server does not answer fails, unless a page kept here matches', async () => {
  const { answer } = saver([page('a')], async () => { throw new Error('503'); });
  expect(await answer({ method: 'items.list', params: { query: 'nothing' } })).toEqual({ success: false, error: 'That didn’t work.' });
  expect(await answer({ method: 'items.list', params: { query: 'title' } })).toMatchObject({ success: true });
  expect((await answer({ method: 'toString' })).success).toBe(false);
});

it('a press saves the part a page shows and says so, also when asked again later; the switch saves it too', async () => {
  const url = 'https://www.reddit.com/r/rust/comments/1y9abcd/';
  const part = (text: string) => ({ url, title: 'T', secret: false, items: [{ type: 'rzn.item/v2', key: 'reddit:thread:1', url, blocks: [{ id: 'b0', kind: 'post', text }], truncated: { reason: 'more_comments_not_fetched', returned_blocks: 1 } }] });
  stubSites(['reddit.com']);
  Object.assign(chrome, { tabs: { get: async () => ({ url }) }, scripting: { executeScript: async () => [{ result: false }] } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const kept: Page[] = [];
  const queue = { pages: async () => kept, press: vi.fn(async () => { kept[0] = page('1', { page_url: url, partial: true }); return kept[0]; }), add: vi.fn(async () => {}), isFull: async () => false };
  const build = () => createSaver({ queue: queue as any, library: {} as any, person: async () => ({ server_url: 's', user_id: 'u' }), isWorkTab: () => false, watch: async () => {} });
  vi.mocked(readPage).mockResolvedValue(part(' '));
  expect(await build().press(1)).toEqual({ state: 'failed', why: 'unreadable' });
  vi.mocked(readPage).mockResolvedValue(part('Shown'));
  expect(await build().press(1)).toEqual({ state: 'saved', partial: true });
  expect(queue.press).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ truncated: expect.anything() }), expect.anything(), expect.any(Number));
  expect((await build().answer({ method: 'page.state', params: { tab_id: 1 } })).result).toMatchObject({ page: { state: 'saved', partial: true } });
  await build().opened(1);
  expect(queue.add).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({ truncated: expect.anything() })], expect.anything());
});

/** One tab, and a browser whose page answers what `text` gives (`pageText`). */
function world(url: string, pages: Page[] = [], full = false) {
  const who = { server_url: 's', user_id: 'u' };
  const tab = { url };
  let looks: { moved: boolean; changed: boolean; mark: string }[] = [];
  stubSites([new URL(url).hostname.replace('www.', '')]);
  Object.assign(chrome, { tabs: { get: async () => ({ ...tab }) }, scripting: { executeScript: async ({ func }: any) => [{ result: func.name === 'pageText' ? looks.length > 1 ? looks.shift() : looks[0] ?? { moved: false, changed: true, mark: '' } : false }] } });
  for (const name of ['warn', 'debug'] as const) vi.spyOn(console, name).mockImplementation(() => {});
  const clock = { now: 1_000_000 }, order: string[] = [];
  const queue = { pages: async () => pages, isFull: async () => full, press: vi.fn(), add: vi.fn(async (_who: any, items: any[]) => { order.push(`add ${items.length}`); return 'kept'; }) };
  const build = () => createSaver({ queue: queue as any, library: {} as any, person: async () => ({ ...who }), isWorkTab: () => false,
    now: () => clock.now, sleep: async ms => { clock.now += ms; }, watch: async () => { order.push('watch'); } });
  const good = { url, title: 'T', secret: false, items: [{ type: 'rzn.item/v2', key: 'k', url, blocks: [{ id: 'b0', kind: 'p', text: 'x' }] }] };
  vi.mocked(readPage).mockReset().mockImplementation(async () => { order.push('read'); return good; });
  return { who, tab, queue, build, clock, order, good, look: (...next: typeof looks) => { looks = next; } };
}
const state = async (saver: ReturnType<typeof createSaver>) => (await saver.answer({ method: 'page.state', params: { tab_id: 1 } })).result as any;

it('saving a saved page again: a failure is shown, not "Saved", also by a new worker life; a later save clears it', async () => {
  const url = 'https://a.example/1';
  const kept = page('1', { page_url: url });
  const w = world(url, [kept]);
  expect(await state(w.build())).toMatchObject({ page: { state: 'saved' } });
  vi.mocked(readPage).mockRejectedValueOnce(new Unreadable('x'));
  expect(await w.build().press(1)).toEqual({ state: 'failed', why: 'unreadable' });
  expect((await state(w.build())).page).toEqual({ state: 'failed', why: 'unreadable' });
  kept.changed_at = w.clock.now + 1; // sent by itself since
  expect((await state(w.build())).page).toEqual({ state: 'saved' });
});

it('a failed or running save is shown only to the person who pressed, on the same tab', async () => {
  const w = world('https://a.example/1');
  vi.mocked(readPage).mockRejectedValueOnce(new Unreadable('x'));
  await w.build().press(1);
  w.who.user_id = 'ana';
  expect((await state(w.build())).page).toEqual({ state: 'ready' });
  w.who.user_id = 'u';
  expect((await state(w.build())).page).toEqual({ state: 'failed', why: 'unreadable' });
  const saver = w.build(); let done!: (page: Page) => void;
  w.queue.press.mockImplementationOnce(() => new Promise(resolve => { done = resolve; })).mockResolvedValueOnce(page('1', { state: 'waiting', why: 'offline' }));
  const sams = saver.press(1);
  await vi.waitFor(() => expect(done).toBeTruthy());
  expect((await state(saver)).page).toEqual({ state: 'saving' });
  w.who.user_id = 'ana';
  expect((await state(saver)).page).toEqual({ state: 'ready' });
  expect(await saver.press(1)).toEqual({ state: 'waiting' });
  done(page('1')); expect(await sams).toEqual({ state: 'saved' });
});

it('the switch reads a page again when another person opens it', async () => {
  const w = world('https://a.example/1'); const saver = w.build();
  await saver.opened(1); w.who.user_id = 'ana'; await saver.opened(1);
  expect(w.queue.add.mock.calls.map(([who]) => who.user_id)).toEqual(['u', 'ana']);
});

it('the sites switched on belong to the person: another one starts with none, and the first finds them again', async () => {
  const held: Record<string, any> = { saved_sites: { sites: ['old.example'], off: [], copied: true } };
  stubSites([], held);
  const signIn = (user_id?: string) => { held.rzn_fleet_account = user_id && { server_url: 's', user_id }; };
  signIn('sam'); expect(await savedSites()).toEqual(['old.example']);
  signIn('ana'); expect(await savedSites()).toEqual([]);
  await setSite('ana.example', true);
  signIn(); expect(await savedSites()).toEqual([]);
  signIn('sam'); expect(await setSite('new.example', true)).toEqual(['old.example', 'new.example']);
  signIn('ana'); expect(await savedSites()).toEqual(['ana.example']);
});

it('a `#/` address is a page of its own, for what is saved and for what is read', async () => {
  const w = world('https://a.example/#/one', [page('1', { page_url: 'https://a.example/#/one' })]);
  expect((await state(w.build())).page.state).toBe('saved');
  w.tab.url = 'https://a.example/#/two';
  expect((await state(w.build())).page.state).toBe('ready');
  w.queue.press.mockResolvedValue(page('2'));
  await w.build().press(1);
  expect(readPage).toHaveBeenCalledWith(1, expect.anything(), 'https://a.example/#/two');
});

it('the switch says when too many pages wait', async () => {
  expect((await state(world('https://a.example/1', [], true).build())).site).toEqual({ site: 'a.example', on: true, full: true });
});

it('a full list and a page that is not allowed: said on the page, and not counted among the pages with a fault', async () => {
  const url = 'https://a.example/1', aside = (why?: Page['why']) => page('1', { page_url: url, state: 'set_aside', why });
  expect(await state(world(url, [aside('limit')]).build())).toEqual({ page: { state: 'failed', why: 'limit' }, site: { site: 'a.example', on: true, limit: true } });
  expect(await state(world(url, [page('1', { page_url: url, state: 'waiting', why: 'account' })]).build())).toEqual({ page: { state: 'failed', why: 'account' }, site: { site: 'a.example', on: true, account: true } });
  expect(await state(world(url, [aside('not_allowed')]).build())).toEqual({ page: { state: 'unsavable', why: 'not_allowed' }, site: { site: 'a.example', on: true } });
  expect(await state(world(url, [aside()]).build())).toMatchObject({ page: { state: 'failed', why: 'unknown' }, not_saved: 1 });
});

it('a page removed while a press still read it: not saved, and no failure', async () => {
  const w = world('https://a.example/1');
  w.queue.press.mockResolvedValue(page('1', { state: 'removed' }));
  expect(await w.build().press(1)).toEqual({ state: 'ready' });
});

it('a page of the switch that the browser could not keep, or had no room for: no "are saved" until one fits again', async () => {
  const w = world('https://a.example/1');
  const site = async () => (await state(w.build())).site;
  for (const [result, said] of [['no_space', { no_space: true }], ['full', { full: true }]] as const) {
    w.queue.add.mockResolvedValueOnce(result);
    await w.build().opened(1);
    expect(await site()).toEqual({ site: 'a.example', on: true, ...said });
    w.who.user_id = 'ana'; expect(await site()).toEqual({ site: 'a.example', on: true }); w.who.user_id = 'u';
    await w.build().opened(1);
    expect(await site()).toEqual({ site: 'a.example', on: true });
  }
});

it('a page the server could not take yet is shown as kept, not as lost', async () => {
  const w = world('https://a.example/1');
  w.queue.press.mockResolvedValue(page('1', { state: 'waiting', why: 'later' }));
  expect(await w.build().press(1)).toEqual({ state: 'failed', why: 'kept' });
});

it('after an address change without a load the switch waits for another, quiet text; without one it saves nothing', async () => {
  const old = { moved: true, changed: false, mark: 'old' }, now = { moved: true, changed: true, mark: 'new' };
  const w = world('https://a.example/1'); const saver = w.build();
  w.look(old, old, { ...now, mark: 'half' }, now, now);
  await saver.opened(1, 'move');
  expect(w.clock.now).toBe(1_004_000); expect(w.order).toEqual(['read', 'add 1']);
  w.tab.url = 'https://a.example/2'; w.look(old);
  await saver.opened(1, 'move');
  expect(w.order).toHaveLength(2); expect(w.clock.now).toBeLessThanOrEqual(1_020_000);
  await saver.opened(1, 'move'); // `#section` on the same page
  expect(w.clock.now).toBeLessThanOrEqual(1_020_000);
});

it('a page the switch can not read is tried again a few times, then left', async () => {
  const w = world('https://a.example/1');
  vi.mocked(readPage).mockRejectedValueOnce(new Unreadable('not yet')).mockRejectedValueOnce(new Unreadable('not yet'));
  await w.build().opened(1);
  expect(w.queue.add).toHaveBeenCalledTimes(1);
  vi.mocked(readPage).mockReset().mockRejectedValue(new Unreadable('never'));
  const saver = w.build(); await saver.opened(1);
  expect(readPage).toHaveBeenCalledTimes(4);
  expect((await state(saver)).page).toEqual({ state: 'ready' });
});

it('a page of posts opened again within 30 seconds is still watched for scrolling', async () => {
  const w = world('https://x.com/home'); const saver = w.build();
  await saver.opened(1); await saver.opened(1);
  expect(w.order).toEqual(['watch', 'read', 'add 1', 'watch']);
});
