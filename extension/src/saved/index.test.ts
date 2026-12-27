import { afterEach, expect, it, vi } from 'vitest';
import { createSaver } from '.';
import { readPage } from './read';
import { copyOldSites, isBank, setSite, siteName } from './sites';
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

const page = (key: string, over: Partial<Page> = {}) => ({ key, url: `https://a.example/${key}`, page_url: `https://a.example/${key}`, title: `Title ${key}`, site: 'a.example', text: `line ${key}`, state: 'saved', saved_at: 1, ...over }) as Page;
const saver = (pages: Page[], search: () => Promise<any[]> = async () => []) => createSaver({
  queue: { pages: async () => pages } as any, library: { search } as any, person: async () => ({ server_url: 's', user_id: 'u' }), isWorkTab: () => false, watch: async () => {} });

it('the list is newest first; a search joins what the server found with pages it does not find yet', async () => {
  const pages = [page('a', { saved_at: 1 }), page('b', { saved_at: 3 }), page('gone', { state: 'removed', saved_at: undefined }), page('w', { state: 'waiting', saved_at: undefined })];
  const { answer } = saver(pages, async () => [
    { title: 'Title a', url: 'https://a.example/a', text: 'found line' }, { title: 'Title a', url: 'https://a.example/a', text: 'again' },
    { key: 'gone', title: 'x', url: 'https://a.example/gone', text: '' }, { title: 'Elsewhere', url: 'https://b.example/', text: 'z' }]);
  expect(await answer({ method: 'items.list' })).toMatchObject({ success: true, result: { items: [{ id: 'b' }, { id: 'a' }], next: null } });
  const found: any = await answer({ method: 'items.list', params: { query: 'title' } });
  expect(found.result.items.map((i: any) => [i.id, i.text, i.fixed ?? false])).toEqual([['a', 'found line', false], ['found:https://b.example/', 'z', true], ['b', 'line b', false]]);
});

it('a search the server does not answer fails, unless a page kept here matches', async () => {
  const { answer } = saver([page('a')], async () => { throw new Error('503'); });
  expect(await answer({ method: 'items.list', params: { query: 'nothing' } })).toEqual({ success: false, error: 'That didn’t work.' });
  expect(await answer({ method: 'items.list', params: { query: 'title' } })).toMatchObject({ success: true });
  expect((await answer({ method: 'toString' })).success).toBe(false);
});

it('a press saves the part a page shows and says so, also when asked again later; the switch leaves it', async () => {
  const url = 'https://www.reddit.com/r/rust/comments/1y9abcd/';
  const part = (text: string) => ({ url, title: 'T', secret: false, items: [{ type: 'rzn.item/v2', key: 'reddit:thread:1', url, blocks: [{ id: 'b0', kind: 'post', text }], truncated: { reason: 'more_comments_not_fetched', returned_blocks: 1 } }] });
  stubSites(['reddit.com']);
  Object.assign(chrome, { tabs: { get: async () => ({ url }) }, scripting: { executeScript: async () => [{ result: false }] } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const kept: Page[] = [];
  const queue = { pages: async () => kept, press: vi.fn(async () => { kept[0] = page('1', { page_url: url, partial: true }); return kept[0]; }), add: vi.fn(async () => {}) };
  const build = () => createSaver({ queue: queue as any, library: {} as any, person: async () => ({ server_url: 's', user_id: 'u' }), isWorkTab: () => false, watch: async () => {} });
  vi.mocked(readPage).mockResolvedValue(part(' '));
  expect(await build().press(1)).toEqual({ state: 'failed', why: 'unreadable' });
  vi.mocked(readPage).mockResolvedValue(part('Shown'));
  expect(await build().press(1)).toEqual({ state: 'saved', partial: true });
  expect(queue.press).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ truncated: expect.anything() }), expect.anything());
  expect((await build().answer({ method: 'page.state', params: { tab_id: 1 } })).result).toMatchObject({ page: { state: 'saved', partial: true } });
  await build().opened(1);
  expect(queue.add).toHaveBeenCalledWith(expect.anything(), [], expect.anything());
});
