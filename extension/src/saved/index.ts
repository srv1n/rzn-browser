// Saved pages in the extension's worker: answers the popup and the Saved page (`ui/savedPages.ts`), the
// keyboard shortcut, and the site switch.
import { siteOf, switchedOn } from '../capture';
import type { OpenPage, PageSave, SavedCalls, SavedItem, SavedList, SiteSwitch } from '../ui/savedPages';
import type { Found, Library, Person } from './library';
import { nextAct, ownerOf, type Queue } from './queue';
import { isReadable } from './item';
import { pageAddress } from './address';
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
/** Pages of the copies kept here; the server has its own. Its `next` starts with a digit. */
const PER_PAGE = 50, HERE = 'here ';
const FAILED = 'saved_failed', NO_ROOM = 'saved_no_room', DAY = 24 * 60 * 60_000;
/** A page the server took is found by a search within this time, and one it removed no longer. */
const SEARCHABLE_MS = 10 * 60_000;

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
  if (page?.state === 'set_aside') return page.why === 'not_allowed' ? { state: 'unsavable', why: 'not_allowed' } : { state: 'failed', why: page.why === 'limit' ? 'limit' : 'unknown' };
  if (page?.state !== 'waiting' || !page.why) return { state: 'ready' };
  return page.why === 'offline' ? { state: 'waiting' } : { state: 'failed', why: page.why === 'account' ? 'account' : 'kept' };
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
    const reasons = new Set(who ? (await queue.pages(who)).map(page => page.why) : []);
    if (reasons.has('account')) return { site: covering, on: true, account: true };
    if (reasons.has('limit')) return { site: covering, on: true, limit: true };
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
    const setAside = mine.filter(held => held.state === 'set_aside' && !held.why).length;
    return {
      page: saving.has(`${tabId} ${nameOf(who)} ${page.url}`) ? { state: 'saving' } : failed ?? stateOf(held),
      site: await siteSwitch(tabId, page.site, who), ...(setAside ? { not_saved: setAside } : {}),
    };
  }

  async function press(tabId: number): Promise<PageSave> {
    const act = nextAct();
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
        const kept = await queue.press(who, item, { page_url: page.url, title: read.title }, act);
        if (kept === 'full') return { state: 'failed', why: 'full' };
        if (kept.state === 'removed') return { state: 'ready' }; // removed while the page was read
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
        const items = read.items.filter(isReadable);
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

  /** Newest first. A page the server does not list yet is on the way there; a page it no longer lists was removed. */
  async function list({ query = '', next }: { query?: string; next?: string }): Promise<SavedList> {
    const who = await person();
    if (!who) throw new Error('not signed in');
    const mine = await queue.pages(who);
    const day = (page: Page) => page.saved_at ?? page.changed_at;
    const kept = mine.filter(page => page.state === 'waiting' || page.saved_at).sort((a, b) => day(b) - day(a));
    const copy = (page: Page): SavedItem => ({ id: page.key, title: page.title, url: page.url, site: page.site, text: page.text,
      ...(page.saved_at ? { saved_at: page.saved_at } : { waiting: true }), ...(page.partial ? { partial: true } : {}) });
    const row = ({ key, text, ...page }: Found): SavedItem => ({ ...page, id: key, site: siteOf(page.url) ?? '', text: text || (kept.find(held => held.key === key)?.text ?? '') });
    const stillTheirs = async () => { if (nameOf(await person()) !== ownerOf(who)) throw new Error('someone else signed in'); };

    if (!query) {
      const got = next?.startsWith(HERE) ? null : await library.list(who, next).catch(error => { if (next || !kept.length) throw error; return null; });
      await stillTheirs();
      if (!got) {
        const from = Number(next?.slice(HERE.length)) || 0, to = from + PER_PAGE;
        return { items: kept.slice(from, to).map(copy), next: kept.length > to ? HERE + to : null, note: 'here' };
      }
      const listed = new Set(got.pages.map(page => page.key));
      const onTheWay = next ? [] : kept.filter(page => !page.saved_at && !listed.has(page.key));
      return { items: [...onTheWay.map(copy), ...got.pages.map(row)], next: got.after };
    }

    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const matching = kept.filter(page => words.every(word => `${page.title} ${page.text} ${page.site}`.toLowerCase().includes(word)));
    const found = await library.search(who, query).catch(error => { if (matching.length) return null; throw error; });
    await stillTheirs();
    const recent = (page: Page) => now() - page.changed_at < SEARCHABLE_MS;
    const gone = new Set(mine.filter(page => page.state === 'removed' && recent(page)).map(page => page.key));
    const items = new Map<string, SavedItem>();
    // A page can match more than once.
    for (const page of Array.isArray(found) ? found : []) if (page.key && !gone.has(page.key) && !items.has(page.key)) items.set(page.key, row(page));
    const own = matching.filter(page => !items.has(page.key) && (!Array.isArray(found) || page.state === 'waiting' || recent(page)));
    // Not found yet, or removed in another browser? The list knows.
    if (found && own.some(page => page.saved_at)) {
      const newest = await library.list(who).catch(() => null);
      await stillTheirs();
      const listed = new Set(newest?.pages.map(page => page.key));
      for (const page of own) if (newest && page.state === 'saved' && !listed.has(page.key) && (!newest.after || recent(page))) gone.add(page.key);
    }
    for (const page of own) if (!gone.has(page.key)) items.set(page.key, copy(page));
    const note = found === null ? 'here' as const : !items.size && (found === 'not_yet' || kept.some(recent)) ? 'soon' as const : undefined;
    return { items: [...items.values()], ...(note ? { note } : {}) };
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
