// Saved pages in the extension's worker: answers the popup and the Saved page (`ui/savedPages.ts`), the
// keyboard shortcut, and the site switch.
import { siteOf, switchedOn } from '../capture';
import type { OpenPage, PageSave, SavedCalls, SavedItem, SavedList, SiteSwitch } from '../ui/savedPages';
import type { Library, Person } from './library';
import { ownerOf, type Queue } from './queue';
import { isReadable, wholeItems } from './item';
import { addressHash, pageAddress } from './address';
import { textArrived, watchText } from './moved';
import { asksForSecret, pressReader, readerFor, readPage, Unreadable, WEB_PAGE } from './read';
import { isBank, savedSites, setSite } from './sites';
import type { Page } from './store';

/** A page loaded again within this time is not read again by the switch. */
const REREAD_MS = 30_000;
/** The same for a page of posts after the person scrolled. */
const SCROLLED_REREAD_MS = 3_000;
/** A page the switch could not read is tried again after these times, then left. */
const AGAIN_MS = [2_000, 4_000, 8_000];
const PER_PAGE = 50;
const FAILED = 'saved_failed', NO_ROOM = 'saved_no_room', DAY = 24 * 60 * 60_000;
/** A page the server took is found by a search within this time. */
const SEARCHABLE_MS = 2 * 60_000;

export type SaverDeps = {
  queue: Queue; library: Library;
  person: () => Promise<Person | null>;
  /** A tab RZN works in; the switch leaves those alone. */
  isWorkTab: (tabId: number) => boolean;
  /** Tells the worker when the person stops scrolling this page of posts. */
  watch: (tabId: number) => Promise<void>;
  now?: () => number; sleep?: (ms: number) => Promise<unknown>;
};

const stateOf = (page: Page | undefined): PageSave => {
  if (page?.state === 'saved') return { state: 'saved', ...(page.partial ? { partial: true } : {}) };
  if (page?.state === 'set_aside') return { state: 'failed', why: 'unknown' };
  if (page?.state !== 'waiting' || !page.why) return { state: 'ready' };
  return page.why === 'offline' ? { state: 'waiting' } : { state: 'failed', why: 'kept' };
};

export function createSaver({ queue, library, person, isWorkTab, watch, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }: SaverDeps) {
  /** Presses not finished. */
  const saving = new Map<string, Promise<PageSave>>();
  const lastRead = new Map<string, number>();
  /** The address last seen in a tab, and the newest reason to read it: an older one gives way. */
  const seen = new Map<number, string>(), newest = new Map<number, object>();

  const nameOf = (who: Person | null) => who ? ownerOf(who) : '';
  /** How the last press on a tab's page failed, by tab, and whose press it was: another person may sign in.
   *  In the browser's session: Chrome stops an idle worker. */
  type Failed = Record<string, { url: string; owner: string; page: PageSave; at: number }>;
  const failures = async (): Promise<Failed> => (await chrome.storage.session.get(FAILED))[FAILED] as Failed ?? {};
  async function pressEnded(tabId: number, url: string, owner: string, page: PageSave): Promise<void> {
    const held = Object.fromEntries(Object.entries(await failures()).filter(([tab, { at }]) => tab !== String(tabId) && now() - at < DAY));
    await chrome.storage.session.set({ [FAILED]: page.state === 'failed' ? { ...held, [tabId]: { url, owner, page, at: now() } } : held });
  }

  /** How the switch's last page was kept, by person. */
  type Room = Awaited<ReturnType<Queue['add']>>;
  const rooms = async (): Promise<Record<string, Room>> => (await chrome.storage.session.get(NO_ROOM))[NO_ROOM] as Record<string, Room> ?? {};
  const setRoom = async (who: Person, room: Room) => { await chrome.storage.session.set({ [NO_ROOM]: { ...await rooms(), [ownerOf(who)]: room } }); };

  type Open = { tab: chrome.tabs.Tab; url: string; site: string };
  /** Asked of the browser each time, never taken from a message. */
  async function open(tabId: number): Promise<Open | PageSave> {
    const tab = await chrome.tabs.get(tabId);
    if (tab.incognito) return { state: 'unsavable', why: 'private_window' };
    const url = pageAddress(tab.url ?? '');
    const site = siteOf(url);
    return site ? { tab, url, site } : { state: 'unsavable', why: 'not_a_website' };
  }

  async function siteSwitch(tabId: number, site: string, who: Person | null): Promise<SiteSwitch | null> {
    if (isBank(site)) return null;
    const covering = (await savedSites()).filter(on => switchedOn([on], site)).sort((a, b) => a.length - b.length)[0];
    if (!covering) return { site, on: false };
    if (await asksForSecret(tabId)) return { site: covering, on: true, skipped: true };
    const room = who && (await rooms())[ownerOf(who)];
    if (room === 'no_space') return { site: covering, on: true, no_space: true };
    return { site: covering, on: true, ...(who && (room === 'full' || await queue.isFull(who)) ? { full: true } : {}) };
  }

  async function pageState(tabId: number): Promise<OpenPage> {
    const page = await open(tabId);
    if ('state' in page) return { page, site: null };
    const who = await person();
    const mine = who ? await queue.pages(who) : [];
    const held = mine.find(held => held.page_url === page.url && held.state !== 'removed');
    const last = (await failures())[tabId];
    const failed = last?.url === page.url && last.owner === nameOf(who) && !(held && held.changed_at > last.at) ? last.page : null;
    const setAside = mine.filter(held => held.state === 'set_aside').length;
    return {
      page: saving.has(`${tabId} ${nameOf(who)} ${page.url}`) ? { state: 'saving' } : failed ?? stateOf(held),
      site: await siteSwitch(tabId, page.site, who), ...(setAside ? { not_saved: setAside } : {}),
    };
  }

  async function press(tabId: number): Promise<PageSave> {
    const page = await open(tabId);
    if ('state' in page) return page;
    const who = await person().catch(() => null);
    const run = `${tabId} ${nameOf(who)} ${page.url}`;
    const already = saving.get(run);
    if (already) return already;
    const save = (async (): Promise<PageSave> => {
      try {
        if (!who) return { state: 'failed', why: 'server' };
        const read = await readPage(tabId, pressReader(page.url), page.url);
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
      await pressEnded(tabId, page.url, nameOf(who), result).catch(() => {});
      return result;
    } finally { saving.delete(run); }
  }

  /** A page was loaded, the site changed its address without a load, or the person scrolled a page of
   *  posts. Saves it when its site is switched on. */
  async function opened(tabId: number, event: 'load' | 'move' | 'scroll' = 'load'): Promise<void> {
    if (isWorkTab(tabId)) return; // asked now: a short run can give its tab up while the list is read
    const page = await open(tabId);
    if ('state' in page) return;
    if (event === 'move' && seen.get(tabId) === page.url) return; // only a place on the same page
    seen.set(tabId, page.url);
    if (isBank(page.site) || !switchedOn(await savedSites(), page.site)) return;
    const reader = readerFor(page.url);
    const who = await person();
    if (!reader || !who || (event === 'scroll' && !reader.rendered)) return;
    if (reader.rendered && event !== 'scroll') await watch(tabId).catch(() => {});
    const at = now(), readKey = `${ownerOf(who)} ${page.url}`;
    for (const [key, when] of lastRead) if (at - when >= REREAD_MS) lastRead.delete(key);
    if (at - (lastRead.get(readKey) ?? -Infinity) < (event === 'scroll' ? SCROLLED_REREAD_MS : REREAD_MS)) {
      if (reader === WEB_PAGE) await watchText(tabId).catch(() => {});
      return;
    }
    const mine = {};
    newest.set(tabId, mine);
    const still = () => newest.get(tabId) === mine;
    // Only the text of any page can be another page's: the sites' own readers look for the post asked for.
    if (reader === WEB_PAGE && !await textArrived(tabId, event as 'load' | 'move', sleep, still)) return;
    for (const again of [...AGAIN_MS, null]) {
      if (!still()) return;
      lastRead.set(readKey, now());
      try {
        const read = await readPage(tabId, reader, page.url);
        // Asked again at the send: the switch, the window and the tab may have changed during the read.
        const after = await open(tabId);
        if (read.secret || isWorkTab(tabId) || 'state' in after || !switchedOn(await savedSites(), after.site)) return;
        const items = wholeItems(read.items);
        const kept = await queue.add(who, items, item => ({ page_url: reader.rendered ? pageAddress(String(item.url)) : page.url, title: reader.rendered ? '' : read.title }))
          .catch(error => { console.warn('[Saved] the browser could not keep a page:', error); return 'full' as const; });
        if (items.length) await setRoom(who, kept);
        return;
      } catch (error) {
        lastRead.delete(readKey);
        if (!(error instanceof Unreadable) || again === null) { console.debug('[Saved] the switch did not save a page:', error); return; }
        await sleep(again);
      }
    }
  }

  async function list({ query = '', next }: { query?: string; next?: string }): Promise<SavedList> {
    const who = await person();
    if (!who) throw new Error('not signed in');
    const mine = await queue.pages(who);
    const out = mine.filter(page => page.state === 'removed' || page.was_removed);
    const gone = new Set(out.map(page => page.key)), goneAddresses = new Set(out.map(page => page.url_hash));
    // The server has no newest-first list yet (IDX-T-0127): the copies kept here stand in for it.
    const copies = mine.filter(page => page.saved_at && !gone.has(page.key)).sort((a, b) => b.saved_at! - a.saved_at!);
    const shown = (page: Page): SavedItem => ({ id: page.key, title: page.title, url: page.url, site: page.site, saved_at: page.saved_at, text: page.text });
    if (!query) {
      if (!copies.length) return { items: [], ...(await library.canSearch(who) ? { note: 'search' as const } : {}) };
      const from = Number(next) || 0;
      return { items: copies.slice(from, from + PER_PAGE).map(shown), next: copies.length > from + PER_PAGE ? String(from + PER_PAGE) : null };
    }
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const here = copies.filter(page => words.every(word => `${page.title} ${page.text} ${page.site}`.toLowerCase().includes(word)));
    const found = await library.search(who, query).catch(error => { if (here.length) return []; throw error; });
    const items = new Map<string, SavedItem>();
    for (const result of found === 'not_yet' ? [] : found) {
      const copy = copies.find(page => result.key ? page.key === result.key : page.url === result.url);
      const key = copy?.key ?? result.key;
      if (key ? gone.has(key) : goneAddresses.has(await addressHash(result.url))) continue;
      const id = key ?? `found:${result.url || result.title}`;
      if ((!result.url && !result.title && !copy) || items.has(id)) continue; // a page can match more than once
      items.set(id, copy ? { ...shown(copy), text: result.text || copy.text }
        : { id, title: result.title, url: result.url, site: siteOf(result.url) ?? '', saved_at: result.saved_at, text: result.text, ...(key ? {} : { fixed: true }) });
    }
    for (const page of here) if (!items.has(page.key)) items.set(page.key, shown(page));
    const soon = !items.size && copies.length > 0 && (found === 'not_yet' || copies.some(page => now() - page.changed_at < SEARCHABLE_MS));
    return { items: [...items.values()], ...(soon ? { note: 'soon' as const } : {}) };
  }

  const answers: { [M in keyof SavedCalls]: (params: SavedCalls[M]['params']) => Promise<SavedCalls[M]['result']> } = {
    'page.state': ({ tab_id }) => pageState(tab_id),
    'page.save': ({ tab_id }) => press(tab_id),
    'site.set': async ({ tab_id, on }) => {
      const page = await open(tab_id);
      const who = await person();
      const held = 'state' in page ? null : await siteSwitch(tab_id, page.site, who);
      if (!held) throw new Error('nothing is saved by itself here');
      await setSite(held.site, on === true);
      // The next page may come without a load: from now on it is known what this one said.
      if (on === true && readerFor((page as Open).url) === WEB_PAGE) await watchText(tab_id).catch(() => {});
      return (await siteSwitch(tab_id, (page as Open).site, who))!;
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
