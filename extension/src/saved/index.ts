// Saved pages in the extension's worker: answers the popup and the Saved page (`ui/savedPages.ts`), the
// keyboard shortcut, and the site switch.
import { siteOf, switchedOn } from '../capture';
import type { OpenPage, PageSave, SavedCalls, SavedItem, SavedList, SiteSwitch } from '../ui/savedPages';
import type { Library, Person } from './library';
import type { Queue } from './queue';
import { isReadable, wholeItems } from './item';
import { asksForSecret, pressReader, readerFor, readPage, Unreadable, withoutHash } from './read';
import { isBank, savedSites, setSite } from './sites';
import type { Page } from './store';

/** A page loaded again within this time is not read again by the switch. */
const REREAD_MS = 30_000;
/** The same for a page of posts after the person scrolled. */
const SCROLLED_REREAD_MS = 3_000;
const PER_PAGE = 50;

export type SaverDeps = {
  queue: Queue; library: Library;
  person: () => Promise<Person | null>;
  /** A tab RZN works in; the switch leaves those alone. */
  isWorkTab: (tabId: number) => boolean;
  /** Tells the worker when the person stops scrolling this page of posts. */
  watch: (tabId: number) => Promise<void>;
  now?: () => number;
};

const stateOf = (page: Page | undefined): PageSave => {
  if (page?.state === 'saved') return { state: 'saved', ...(page.partial ? { partial: true } : {}) };
  if (page?.state === 'set_aside') return { state: 'failed', why: 'unknown' };
  if (page?.state !== 'waiting' || !page.why) return { state: 'ready' };
  return page.why === 'offline' ? { state: 'waiting' } : { state: 'failed', why: 'server' };
};

export function createSaver({ queue, library, person, isWorkTab, watch, now = Date.now }: SaverDeps) {
  /** Presses not finished, and how the last one on a tab's page ended when nothing was kept of it. */
  const saving = new Map<string, Promise<PageSave>>();
  const ended = new Map<number, { url: string; page: PageSave }>();
  const lastRead = new Map<string, number>();

  type Open = { tab: chrome.tabs.Tab; url: string; site: string };
  /** Asked of the browser each time, never taken from a message. */
  async function open(tabId: number): Promise<Open | PageSave> {
    const tab = await chrome.tabs.get(tabId);
    if (tab.incognito) return { state: 'unsavable', why: 'private_window' };
    const url = withoutHash(tab.url ?? '');
    const site = siteOf(url);
    return site ? { tab, url, site } : { state: 'unsavable', why: 'not_a_website' };
  }

  async function siteSwitch(tabId: number, site: string): Promise<SiteSwitch | null> {
    if (isBank(site)) return null;
    const covering = (await savedSites()).filter(on => switchedOn([on], site)).sort((a, b) => a.length - b.length)[0];
    return covering ? { site: covering, on: true, ...(await asksForSecret(tabId) ? { skipped: true } : {}) } : { site, on: false };
  }

  async function pageState(tabId: number): Promise<OpenPage> {
    const page = await open(tabId);
    if ('state' in page) return { page, site: null };
    const who = await person();
    const mine = who ? await queue.pages(who) : [];
    const last = ended.get(tabId);
    const kept = stateOf(mine.find(held => held.page_url === page.url && held.state !== 'removed'));
    const setAside = mine.filter(held => held.state === 'set_aside').length;
    return {
      page: saving.has(`${tabId} ${page.url}`) ? { state: 'saving' } : kept.state === 'ready' && last?.url === page.url ? last.page : kept,
      site: await siteSwitch(tabId, page.site), ...(setAside ? { not_saved: setAside } : {}),
    };
  }

  async function press(tabId: number): Promise<PageSave> {
    const page = await open(tabId);
    if ('state' in page) return page;
    const run = `${tabId} ${page.url}`;
    const already = saving.get(run);
    if (already) return already;
    const save = (async (): Promise<PageSave> => {
      try {
        const who = await person();
        if (!who) return { state: 'failed', why: 'server' };
        const read = await readPage(tabId, pressReader(page.url));
        const item = read.items.find(isReadable);
        if (!item) throw new Unreadable('nothing to save');
        const kept = await queue.press(who, item, { page_url: page.url, title: read.title });
        if (kept === 'full') return { state: 'failed', why: 'full' };
        const state = stateOf(kept);
        return state.state === 'ready' ? { state: 'failed', why: 'server' } : state;
      } catch (error) {
        console.warn('[Saved] the page was not saved:', error);
        return { state: 'failed', why: error instanceof Unreadable ? 'unreadable' : 'unknown' };
      }
    })();
    saving.set(run, save);
    try {
      const result = await save;
      if (result.state === 'failed') ended.set(tabId, { url: page.url, page: result }); else ended.delete(tabId);
      return result;
    } finally { saving.delete(run); }
  }

  /** The person opened a page, or scrolled a page of posts. Saves it when its site is switched on. */
  async function opened(tabId: number, scrolled = false): Promise<void> {
    if (isWorkTab(tabId)) return; // asked now: a short run can give its tab up while the list is read
    const page = await open(tabId);
    if ('state' in page || isBank(page.site) || !switchedOn(await savedSites(), page.site)) return;
    const reader = readerFor(page.url);
    const who = await person();
    if (!reader || !who || (scrolled && !reader.rendered)) return;
    const at = now();
    for (const [url, when] of lastRead) if (at - when >= REREAD_MS) lastRead.delete(url);
    if (at - (lastRead.get(page.url) ?? -Infinity) < (scrolled ? SCROLLED_REREAD_MS : REREAD_MS)) return;
    lastRead.set(page.url, at);
    if (reader.rendered && !scrolled) await watch(tabId).catch(() => {});
    const read = await readPage(tabId, reader);
    // Asked again at the send: the switch, the window and the tab may have changed during the read.
    const after = await open(tabId);
    if (read.secret || isWorkTab(tabId) || 'state' in after || !switchedOn(await savedSites(), after.site)) return;
    await queue.add(who, wholeItems(read.items), item => ({ page_url: reader.rendered ? withoutHash(String(item.url)) : page.url, title: reader.rendered ? '' : read.title }));
  }

  async function list({ query = '', next }: { query?: string; next?: string }): Promise<SavedList> {
    const who = await person();
    if (!who) throw new Error('not signed in');
    const mine = await queue.pages(who);
    const gone = new Set(mine.filter(page => page.state === 'removed' || page.was_removed).map(page => page.key));
    // The server has no newest-first list yet (IDX-T-0127): the copies kept here stand in for it.
    const copies = mine.filter(page => page.saved_at && !gone.has(page.key)).sort((a, b) => b.saved_at! - a.saved_at!);
    const shown = (page: Page): SavedItem => ({ id: page.key, title: page.title, url: page.url, site: page.site, saved_at: page.saved_at, text: page.text });
    if (!query) {
      const from = Number(next) || 0;
      return { items: copies.slice(from, from + PER_PAGE).map(shown), next: copies.length > from + PER_PAGE ? String(from + PER_PAGE) : null };
    }
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const here = copies.filter(page => words.every(word => `${page.title} ${page.text} ${page.site}`.toLowerCase().includes(word)));
    const found = await library.search(who, query).catch(error => { if (here.length) return []; throw error; });
    const items = new Map<string, SavedItem>();
    for (const result of found) {
      const copy = copies.find(page => result.key ? page.key === result.key : page.url === result.url);
      const key = copy?.key ?? result.key;
      if ((key && gone.has(key)) || (!key && mine.some(page => page.state === 'removed' && page.key.endsWith(`:${result.url}`)))) continue;
      const id = key ?? `found:${result.url || result.title}`;
      if ((!result.url && !result.title && !copy) || items.has(id)) continue; // a page can match more than once
      items.set(id, copy ? { ...shown(copy), text: result.text || copy.text }
        : { id, title: result.title, url: result.url, site: siteOf(result.url) ?? '', saved_at: result.saved_at, text: result.text, ...(key ? {} : { fixed: true }) });
    }
    for (const page of here) if (!items.has(page.key)) items.set(page.key, shown(page));
    return { items: [...items.values()] };
  }

  const answers: { [M in keyof SavedCalls]: (params: SavedCalls[M]['params']) => Promise<SavedCalls[M]['result']> } = {
    'page.state': ({ tab_id }) => pageState(tab_id),
    'page.save': ({ tab_id }) => press(tab_id),
    'site.set': async ({ tab_id, on }) => {
      const page = await open(tab_id);
      const held = 'state' in page ? null : await siteSwitch(tab_id, page.site);
      if (!held) throw new Error('nothing is saved by itself here');
      await setSite(held.site, on === true);
      return (await siteSwitch(tab_id, (page as Open).site))!;
    },
    'items.list': params => list(params),
    'items.remove': async ({ id }) => {
      const who = await person();
      if (!who || !await queue.remove(who, id)) throw new Error('the page was not removed');
      return { removed: true };
    },
  };

  return {
    press, opened,
    async answer(message: { method?: string; params?: any }): Promise<{ success: boolean; result?: unknown; error?: string }> {
      const run = Object.prototype.hasOwnProperty.call(answers, message.method ?? '') ? answers[message.method as keyof SavedCalls] : undefined;
      if (!run) return { success: false, error: 'unknown call' };
      try { return { success: true, result: await run(message.params ?? {}) }; }
      catch (error) { console.warn('[Saved]', message.method, error); return { success: false, error: 'That didn’t work.' }; }
    },
  };
}
