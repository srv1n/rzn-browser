import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountSaved } from '.';
import { TestElement, TestRoot } from '../testDom';
import { items, NOW, savedFixtures } from './fixtures';
import { dayOf, savedBody, savedPage, savedStatus } from './view';

const words = (html: string) => html.replace(/<[^>]*>/g, ' ');
const HARD_WORDS = /\b(index|source|helper|capture|sync|device|workflows?|query|server|delete[ds]?|forever)\b/i;

describe('Saved page states', () => {
  it.each(Object.keys(savedFixtures))('%s: only everyday words, and no promise that a page is erased', name => {
    expect(words(savedPage + savedBody(savedFixtures[name], NOW))).not.toMatch(HARD_WORDS);
  });

  it('a result shows title, site, day and a line, links to the page itself, and can be removed', () => {
    const html = savedBody(savedFixtures.results, NOW);
    expect(html).toContain('href="https://recipes.example.org/apple-cake" target="_blank"');
    for (const text of ['Easy apple cake', 'recipes.example.org · Yesterday', 'Four apples', 'aria-label="Remove Easy apple cake"']) expect(html).toContain(text);
    expect(savedStatus(savedFixtures.results)).toBe('1 page found');
  });

  it('says Today, Yesterday, the day, and the year only when it is another one', () => {
    expect(items.map(item => dayOf(item.saved_at!, NOW, 'en-GB'))).toEqual(['Today', 'Yesterday', '12 December', '22 November 2025']);
    expect(savedBody({ state: 'list', query: '', more: false, items: [{ ...items[0], saved_at: undefined }] }, NOW)).toContain('garden.example.com</span>');
  });

  it('says of a page on its way that it waits, and of a part that it is one', () => {
    const html = savedBody(savedFixtures.waiting, NOW);
    expect(html).toContain('garden.example.com · Waiting to be saved<'); expect(html).toContain('recipes.example.org · Yesterday · Only a part<');
  });

  it('never links to anything but a web address, and escapes what was saved', () => {
    const html = savedBody({ state: 'list', query: '', more: false, items: [{ ...items[0], title: '<img src=x>', url: 'javascript:alert(1)', text: '<b>hi' }] }, NOW);
    expect(html).not.toMatch(/javascript:|<img src=x>|<b>hi/);
  });
});

describe('Saved page', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const mounted = async (call: any, signed_in = true) => {
    const parts = Object.fromEntries(['find-box', 'find', 'saved', 'said'].map(name => [name, new TestElement()]));
    const more = new TestElement(); parts.saved.children.set('[data-more]', more);
    const root = new TestRoot(new Map(Object.entries(parts).map(([name, part]) => [`[data-${name}]`, part])));
    const dispose = await mountSaved(root as any, { call, own: (async () => ({ signed_in })) as any });
    return { box: parts['find-box'], input: parts.find, body: parts.saved, said: parts.said, more: () => more.fire('click'), dispose };
  };

  it('signed out: asks for nothing and offers to sign in', async () => {
    const call = vi.fn(); const page = await mounted(call, false);
    expect(call).not.toHaveBeenCalled(); expect(page.body.innerHTML).toContain('Sign in'); expect(page.box.hidden).toBe(true);
  });

  it('nothing saved: how to save a page, and no search box', async () => {
    const page = await mounted(async () => ({ items: [] }));
    expect(page.body.innerHTML).toContain('Nothing saved yet'); expect(page.body.innerHTML).toContain('press “Save this page”');
    expect(page.body.innerHTML).not.toContain('another browser'); expect(page.box.hidden).toBe(true);
  });

  it('only the pages kept here: says that some are missing', async () => {
    const page = await mounted(async () => ({ items, note: 'here' }));
    expect(page.body.innerHTML).toContain('We couldn’t get all your pages. Here are some of them.'); expect(page.said.textContent).toContain('some of them');
  });

  it('Show more: a page that is already there does not come twice', async () => {
    const page = await mounted(async (_: string, { next }: any) => next ? { items: [items[1], items[2]] } : { items: items.slice(0, 2), next: 'n' });
    expect(page.body.innerHTML).toContain('data-more');
    await page.more();
    await vi.waitFor(() => expect(page.body.innerHTML.match(/data-item=/g)).toHaveLength(3));
  });

  it('nothing found: says that new pages take a minute only when that may be why', async () => {
    let answer: any = { items: [], note: 'soon' };
    const page = await mounted(async (_: string, { query }: any) => query ? answer : { items });
    page.input.value = 'apple'; await page.box.fire('submit');
    await vi.waitFor(() => expect(page.body.innerHTML).toContain('A page you just saved can take a minute'));
    answer = { items: [] }; await page.box.fire('submit');
    await vi.waitFor(() => expect(page.body.innerHTML).toContain('We found nothing about “apple”'));
    expect(page.body.innerHTML).not.toContain('minute');
  });

  it('another person signs in while the page is open: the first one\'s pages leave the screen', async () => {
    let changed: any; let theirs = items;
    vi.stubGlobal('chrome', { storage: { onChanged: { addListener: (heard: any) => { changed = heard; }, removeListener: () => { changed = undefined; } } } });
    const page = await mounted(async () => ({ items: theirs }));
    expect(page.body.innerHTML).toContain('tomatoes');
    theirs = [items[1]];
    changed({ rzn_fleet_account: { oldValue: { user_id: 'sam', access_token: '1' }, newValue: { user_id: 'ana' } } }, 'local');
    expect(page.body.innerHTML).not.toContain('tomatoes');
    await vi.waitFor(() => expect(page.body.innerHTML).toContain('Easy apple cake'));
    page.dispose(); expect(changed).toBeUndefined(); vi.unstubAllGlobals();
  });

  it('looks while typing, and an older answer never replaces a newer one', async () => {
    vi.useFakeTimers();
    const answers: Record<string, (value: any) => void> = {};
    const call = vi.fn((_: string, { query }: any) => query ? new Promise(resolve => { answers[query] = resolve; }) : Promise.resolve({ items }));
    const page = await mounted(call);
    page.input.value = 'app'; await page.input.fire('input'); await vi.advanceTimersByTimeAsync(400);
    page.input.value = 'apple'; await page.box.fire('submit');
    answers.apple({ items: [items[1]] }); await vi.advanceTimersByTimeAsync(0);
    answers.app({ items: [items[0]] }); await vi.advanceTimersByTimeAsync(0);
    expect(page.body.innerHTML).toContain('Easy apple cake'); expect(page.body.innerHTML).not.toContain('tomatoes');
    expect(page.said.textContent).toBe('1 page found');
  });

  it('an error is one plain sentence with Try again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = await mounted(async () => { throw new Error('HTTP 503 {"x":1}'); });
    expect(page.body.innerHTML).toContain('data-retry'); expect(page.body.innerHTML).not.toContain('503');
  });
});
