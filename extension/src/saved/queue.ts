// Pages on their way to the person's library. A page is written down before it is sent, stays until the
// server has it, and is sent again by itself. One sender at a time.
//
// A press goes at once, alone. The site switch's pages go 25 together, or after a minute.
// Kept at most: 200 pages or 50 MB per person that wait for the server; then a new page is refused. As
// many again that the server did not take, the oldest dropped first. One it found a fault in is tried once
// more a day, alone; when the person's list is full, the next try is after they removed a page.
import { siteOf } from '../capture';
import { sha256Hex } from '../fleet/release_verify';
import type { Library, Person } from './library';
import type { Item } from './item';
import type { Page, PageStore } from './store';

export const MAX_PAGES = 200;
export const MAX_BYTES = 50 * 1024 * 1024;
/** Less room than this, and the list counts as full. */
const ROOM = 1024 * 1024;
export const BATCH = 25;
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const BATCH_WAIT_MS = MINUTE;
/** The last one repeats. */
const RETRY_MS = [1, 5, 15, 60].map(minutes => minutes * MINUTE);
/** After a failed try the server is left alone this long, whatever waits. */
const REST_MS = MINUTE / 2;
/** A page the person pressed: sooner for the first three minutes. */
const PRESSED_RETRY_MS = [...Array(6).fill(REST_MS), ...RETRY_MS];
/** Copies of pages the server has. */
export const MAX_COPIES = 1_000;
const KEEP_MS = 30 * DAY;

export const ownerOf = (person: Person) => `${person.server_url} ${person.user_id}`;
const lineOf = (item: Item) => String((item.blocks?.find((block: any) => block.kind !== 'heading') ?? item.blocks?.[0])?.text ?? '').replace(/\s+/g, ' ').slice(0, 240);
/** The content without its counts, which change on every read. */
const hashOf = ({ counts: _, ...item }: Item) => sha256Hex(new TextEncoder().encode(JSON.stringify(item)));

let acts = 0;
/** The order in which the person pressed Save and Remove: reading a page or a slow answer must not change it. */
export const nextAct = () => ++acts;

export type QueueDeps = {
  store: PageStore; library: Library; now?: () => number;
  /** The person signed in now. */
  person: () => Promise<Person | null>;
  /** Wakes the worker to call `run` at this time; null when nothing waits. */
  wakeAt: (at: number | null) => void | Promise<void>;
};

export function createQueue({ store, library, person, wakeAt, now = Date.now }: QueueDeps) {
  const turns = () => { let tail: Promise<unknown> = Promise.resolve(); return <T>(job: () => Promise<T>): Promise<T> => { const next = tail.then(job); tail = next.catch(() => {}); return next; }; };
  const edit = turns();
  const send = turns();
  /** The newest press, and the newest removal that was done, by page. */
  const pressedAct = new Map<string, number>(), removedAct = new Map<string, number>();
  const pagesOf = async (who: Person) => (await store.pages()).filter(page => page.owner === ownerOf(who));
  const waiting = (page: Page) => page.state === 'waiting';
  const setAside = (page: Page) => page.state === 'set_aside';
  const size = (pages: Page[]) => pages.reduce((sum, page) => sum + page.bytes, 0);

  async function setWake(): Promise<void> {
    const who = await person();
    const times = who ? (await pagesOf(who)).filter(page => waiting(page) || setAside(page)).map(page => page.next_try) : [];
    await wakeAt(times.length ? Math.min(...times) : null);
  }

  /** Changes a page the sender worked on, unless it was saved or removed again meanwhile. */
  const settle = (sent: Page, change: Partial<Page>, item?: null) => edit(async () => {
    const held = (await store.pages()).find(page => page.id === sent.id);
    if (held && (waiting(held) || setAside(held)) && held.hash === sent.hash && held.pressed === sent.pressed) await store.put({ ...held, changed_at: now(), ...change }, item);
  });
  const later = (page: Page, why: Page['why']) => {
    if (setAside(page)) return settle(page, { changed_at: page.changed_at, next_try: now() + 60 * MINUTE });
    const waits = page.pressed ? PRESSED_RETRY_MS : RETRY_MS;
    return settle(page, { why, tries: page.tries + 1, next_try: now() + waits[Math.min(page.tries, waits.length - 1)] });
  };
  /** A try failed: nothing else goes for a while either. */
  const rest = (who: Person) => edit(async () => {
    const from = now() + REST_MS;
    for (const page of await pagesOf(who)) if ((waiting(page) || setAside(page)) && page.next_try < from) await store.put({ ...page, next_try: from });
  });
  /** The server works again: pages that failed go now, or once the rest after their last try is over. */
  const release = (who: Person) => edit(async () => {
    for (const page of await pagesOf(who)) {
      const next_try = Math.max(now(), page.changed_at + REST_MS);
      if (waiting(page) && page.why && next_try < page.next_try) await store.put({ ...page, next_try });
    }
  });

  /** The server does not take it: kept apart, and tried again tomorrow unless `change` says when. Its first day counts for how long it is kept. */
  const aside = (page: Page, change: Partial<Page> = {}) =>
    settle(page, { state: 'set_aside', why: undefined, next_try: now() + DAY, ...(setAside(page) ? { changed_at: page.changed_at } : {}), ...change });

  /** Sends these pages as one batch. False: no use trying the next batch now. */
  async function sendBatch(who: Person, pages: Page[]): Promise<boolean> {
    const again = pages[0].pressed;
    const items: Item[] = [];
    for (const page of pages) { const item = await store.item(page.id); if (item) items.push(item); }
    const answer = await library.push(who, items, again);
    switch (answer.kind) {
      case 'taken':
        for (const page of pages) {
          const reason = answer.not_taken.get(page.key);
          // `full_kept`: the server holds more of this page than was sent.
          if (reason === undefined || reason === 'full_kept') await settle(page, { state: 'saved', bytes: 0, why: undefined, saved_at: now(), ...(reason ? { partial: undefined } : {}) }, null);
          else if (reason === 'removed' && !page.pressed) await settle(page, bare(page), null);
          else if (reason === 'saved_pages_limit' || reason === 'not_allowed') await aside(page, { why: reason === 'not_allowed' ? reason : 'limit', next_try: now() + KEEP_MS, saved_at: undefined });
          else await aside(page);
        }
        return true;
      case 'refused': {
        if (pages.length === 1) { await aside(pages[0]); return true; }
        const half = Math.ceil(pages.length / 2);
        return await sendBatch(who, pages.slice(0, half)) && sendBatch(who, pages.slice(half));
      }
      case 'account': // no library: true for every page that waits
        await edit(async () => {
          for (const page of await pagesOf(who)) if (waiting(page)) await store.put({ ...page, why: 'account', changed_at: now(), next_try: now() + DAY });
        });
        return false;
      default:
        for (const page of pages) await later(page, answer.kind);
        return false;
    }
  }

  /** Sends the waiting pages chosen. How many went, or false when the server did not take them. */
  async function sendChosen(who: Person, choose: (page: Page) => boolean): Promise<number | false> {
    const chosen = (await pagesOf(who)).filter(page => waiting(page) && choose(page)).sort((a, b) => a.changed_at - b.changed_at);
    // Apart: only a press lets a removed page in again.
    for (const pressed of [true, false]) {
      const pages = chosen.filter(page => page.pressed === pressed);
      for (let i = 0; i < pages.length; i += BATCH) if (!await sendBatch(who, pages.slice(i, i + BATCH))) return false;
    }
    return chosen.length;
  }
  const sendNow = (who: Person, choose: (page: Page) => boolean) => send(async () => {
    const sent = await sendChosen(who, choose);
    if (sent) await release(who);
    if (sent === false || (sent && await sendChosen(who, page => !!page.why && page.next_try <= now()) === false)) return rest(who);
    for (const page of (await pagesOf(who)).filter(page => setAside(page) && page.next_try <= now())) if (!await sendBatch(who, [page])) return rest(who);
  }).finally(async () => {
    const copies = (await pagesOf(who)).filter(page => page.state === 'saved').sort((a, b) => b.saved_at! - a.saved_at!);
    const drop = copies.slice(MAX_COPIES);
    const apart = (await pagesOf(who)).filter(setAside).sort((a, b) => a.changed_at - b.changed_at);
    while (apart.length > MAX_PAGES || size(apart) > MAX_BYTES) drop.push(apart.shift()!);
    if (drop.length) await store.delete(drop.map(page => page.id));
    await setWake();
  });

  /** All that is left of a removed page. */
  const bare = (page: Page): Page => ({ ...page, state: 'removed', url: '', page_url: '', title: '', site: '', text: '', hash: '', bytes: 0, blocks: 0, partial: undefined, pressed: false, why: undefined, saved_at: undefined });

  /** Writes a page down. `act`: of the press; none for the switch. `skipped`: the switch leaves an unchanged or removed page alone. */
  const keep = (who: Person, item: Item, page: { page_url: string; title: string }, act?: number) => edit(async (): Promise<Page | 'full' | 'no_space' | 'skipped'> => {
    const pressed = act !== undefined;
    const mine = await pagesOf(who);
    const id = `${ownerOf(who)} ${item.key}`;
    const held = mine.find(other => other.id === id);
    const hash = await hashOf(item);
    if (!pressed && held && (held.state === 'removed' || held.hash === hash)) return 'skipped';
    if (pressed && held?.state === 'removed' && removedAct.get(id)! > act) return held; // removed while this press read the page
    // A part never takes the place of a copy that holds more. Whether the server still has a whole one, it says itself.
    if (item.truncated && held && (held.state === 'saved' || waiting(held)) && (!held.partial || held.blocks > item.blocks.length)) {
      if (!pressed) return 'skipped';
      if (waiting(held)) await store.put({ ...held, pressed });
      if (waiting(held) || held.partial) { pressedAct.set(id, act); return held; }
    }
    const bytes = new TextEncoder().encode(JSON.stringify(item)).length;
    const unsent = mine.filter(other => waiting(other) && other.id !== id);
    if (unsent.length >= MAX_PAGES || size(unsent) + bytes > MAX_BYTES) return 'full';
    if (pressed) pressedAct.set(id, act);
    const url = String(item.url);
    const record: Page = {
      id, owner: ownerOf(who), key: item.key, page_url: page.page_url, url, title: String(item.title || page.title || ''),
      site: siteOf(url) ?? '', text: lineOf(item), hash, state: 'waiting', pressed: pressed || (held?.state === 'waiting' && held.pressed),
      tries: 0, next_try: now() + BATCH_WAIT_MS, changed_at: now(), bytes, blocks: item.blocks.length, ...(item.truncated ? { partial: true } : {}),
      ...(held?.saved_at ? { saved_at: held.saved_at } : {}),
    };
    try { await store.put(record, item); } catch (error) {
      if (pressed) throw error;
      console.warn('[Saved] the browser could not write a page down:', error);
      return 'no_space';
    }
    return record;
  });

  const run = async (all = false): Promise<void> => {
    const who = await person();
    if (who) await sendNow(who, page => all || page.next_try <= now());
  };
  library.whenItWorks(who => { void release(who).then(() => run()).catch(error => console.warn('[Saved]', error)); });

  return {
    /** A press: kept first, then sent at once. The page as it is afterwards; `full` when there is no room.
     *  `act`: taken when the person pressed, before the page was read. */
    async press(who: Person, item: Item, page: { page_url: string; title: string }, act = nextAct()): Promise<Page | 'full'> {
      const kept = await keep(who, item, page, act);
      if (typeof kept === 'string') return 'full';
      await setWake();
      await sendNow(who, other => other.id === kept.id);
      return (await pagesOf(who)).find(other => other.id === kept.id) ?? kept;
    },
    /** The site switch: kept, and sent with others. `full`: too many wait for one of them; `no_space`: the browser could not write one down. */
    async add(who: Person, items: Item[], page: (item: Item) => { page_url: string; title: string }): Promise<'kept' | 'full' | 'no_space'> {
      let result: 'kept' | 'full' | 'no_space' = 'kept';
      for (const item of items) {
        const kept = await keep(who, item, page(item));
        if (kept === 'no_space' || (kept === 'full' && result === 'kept')) result = kept;
      }
      await setWake();
      if (result === 'no_space') return result; // a send writes too
      const fresh = (page: Page) => page.tries === 0;
      if ((await pagesOf(who)).filter(page => waiting(page) && fresh(page)).length >= BATCH) await sendNow(who, fresh);
      return result;
    },
    /** Sends what is due; `all`: everything that waits (the browser started, or is back online). */
    run,
    /** No room for another page of a common size. */
    async isFull(who: Person): Promise<boolean> {
      const unsent = (await pagesOf(who)).filter(waiting);
      return unsent.length >= MAX_PAGES || size(unsent) > MAX_BYTES - ROOM;
    },
    /** This person's pages. */
    pages: pagesOf,
    /** Takes a page out. False when the server did not accept it: then it stays. A press after it wins. */
    remove(who: Person, key: string): Promise<boolean> {
      const act = nextAct(), id = `${ownerOf(who)} ${key}`;
      const pressedSince = () => (pressedAct.get(id) ?? 0) > act;
      return send(async () => {
        if (pressedSince()) return true;
        if (!await library.remove(who, key)) return false;
        await edit(async () => {
          const mine = await pagesOf(who);
          removedAct.set(id, act);
          if (!pressedSince()) await store.put({ ...bare(mine.find(held => held.id === id) ?? { id, owner: ownerOf(who), key, tries: 0, next_try: 0 } as Page), changed_at: now() }, null);
          // There is room in the list again.
          for (const page of mine) if (page.id !== id && page.why === 'limit') await store.put({ ...page, state: 'waiting', why: undefined, next_try: now(), changed_at: now() });
        });
        await setWake();
        return true;
      });
    },
    /** At worker start and at each sign-in or sign-out. A session that only ended keeps its copies; a sign-out does not. */
    tidy: (signedOut = false) => edit(async () => {
      const who = await person();
      const owner = who && ownerOf(who);
      const old = now() - KEEP_MS;
      const drop: string[] = [];
      for (const page of await store.pages()) {
        const other = owner ? page.owner !== owner : signedOut;
        if ((page.state === 'saved' && other) || (page.state === 'set_aside' && page.changed_at < old)
          || (page.state === 'waiting' && page.owner !== owner && page.changed_at < old)) drop.push(page.id);
      }
      if (drop.length) await store.delete(drop);
    }).then(setWake),
  };
}
export type Queue = ReturnType<typeof createQueue>;
