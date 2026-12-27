// The person's private library on the server: the ONE place for its create body, its paths, and what
// stands in for server features that are not there yet (`WAITING_FOR_SERVER`). The token stays in
// fleet/account.ts, which sends these calls.
import type { Item } from './item';

/** Whose pages: both parts, so no call is ever made with another person's sign-in. */
export type Person = { server_url: string; user_id: string };
/** `status` 0: no connection. 408: no answer in time. 401: signed out, or someone else is signed in. */
export type Call = (person: Person, method: 'GET' | 'POST', path: string, body?: unknown) => Promise<{ status: number; data?: any }>;

/**
 * What IDX-T-0127 brings. Until then:
 * - `saveAgain` is the name of the push's flag that lets a removed page in again. Undefined: such a page is not sent.
 * - `notTaken` is where the push answer names the removed keys it did not take.
 * - `itemKey` and `savedAt` are where a search result carries the page's key and day; the copy kept here gives them now.
 * - `find` in `createLibrary` is where a plain read of the person's library goes in, for a browser that never
 *   saved (IDX-T-0127, name not fixed). Until then such a browser has nothing to search.
 * - the list of all pages, newest first, is the copy kept here (`saved/index.ts`).
 */
export const WAITING_FOR_SERVER: { saveAgain?: string; notTaken: string; itemKey: string; savedAt: string } =
  { notTaken: 'removed_keys', itemKey: 'item_key', savedAt: 'saved_at' };

/** Always exactly this: a repeat with the same `idempotency_key` and another body is refused (409).
 *  Only `dimension` may still change, before the first real library (IDX-T-0126). */
export const createBody = (userId: string) => ({
  label: `saved-pages-${userId.replace(/-/g, '')}`, title: 'Saved pages', idempotency_key: 'saved-pages-v1',
  embedding: 'local:unsloth/embeddinggemma-2-GGUF', dimension: 128,
  source: { pushed: { connector: 'web' } },
  runners: { version: 1, job: { kind: 'self' } },
});

export type PushAnswer =
  | { kind: 'taken'; /** Removed pages the server did not take. */ removed: string[] }
  | { kind: 'offline' } | { kind: 'signed_out' }
  /** The server can't take it now: try again later. */
  | { kind: 'later' }
  /** The server refuses these items as they are. */
  | { kind: 'refused' };
export type Found = { key?: string; title: string; url: string; text: string; saved_at?: number };
type Ids = { index_id: string; surface_id: string };
export type IdStore = { get(person: Person): Promise<Ids | undefined>; set(person: Person, ids: Ids | undefined): Promise<void> };

const BUILDING_TRIES = 5;
const text = (value: unknown) => typeof value === 'string' ? value : '';
const failure = (status: number): PushAnswer => ({ kind: status === 0 ? 'offline' : status === 401 ? 'signed_out' : 'later' });

export function createLibrary({ call, ids, server = WAITING_FOR_SERVER, sleep = ms => new Promise(done => setTimeout(done, ms)) }: {
  call: Call; ids: IdStore; server?: typeof WAITING_FOR_SERVER; sleep?: (ms: number) => Promise<unknown>;
}) {
  const making = new Map<string, Promise<Ids | PushAnswer>>();
  let heard: (person: Person) => void = () => {};
  /** The library, when this browser knows it. Never makes one. */
  const find = (person: Person): Promise<Ids | undefined> => ids.get(person);
  const items = (index: string, action: 'items' | 'takedown') => `/api/indexes/${encodeURIComponent(index)}/sources/main/${action}`;

  async function make(person: Person): Promise<Ids | PushAnswer> {
    const me = await call(person, 'GET', '/me');
    if (me.status !== 200) return failure(me.status);
    // The server's own answer wins over the id kept at sign-in.
    const userId = text(me.data?.data?.id);
    if (!userId) return { kind: 'later' };
    for (let turn = 0; ; turn++) {
      const made = await call(person, 'POST', '/api/indexes', createBody(userId));
      const { index_id, surface_id, state } = made.data ?? {};
      if (made.status === 200 && state === 'ready' && index_id && surface_id) {
        await ids.set(person, { index_id, surface_id });
        return { index_id, surface_id };
      }
      if (made.status !== 202 && made.status !== 200) return failure(made.status);
      if (turn >= BUILDING_TRIES) return { kind: 'later' };
      await sleep(2_000);
    }
  }
  /** The library, made at the first save. Two first saves at once make it once. */
  async function ready(person: Person): Promise<Ids | PushAnswer> {
    const held = await ids.get(person);
    if (held) return held;
    const who = `${person.server_url} ${person.user_id}`;
    let run = making.get(who);
    if (!run) making.set(who, run = make(person).finally(() => making.delete(who)));
    return run;
  }

  return {
    /** `then` runs after each search or removal the server did: it works, so waiting pages can go. */
    whenItWorks(then: (person: Person) => void) { heard = then; },
    /** Whether there is a library to search from here. */
    canSearch: async (person: Person) => !!await find(person),
    /** Whether a page the person removed can be let in again. */
    canSaveAgain: () => server.saveAgain !== undefined,

    /** `again`: the person pressed Save on these pages, so a removed one is let in again. */
    async push(person: Person, batch: Item[], again: boolean): Promise<PushAnswer> {
      for (let turn = 0; ; turn++) {
        const to = await ready(person);
        if ('kind' in to) return to;
        const sent = await call(person, 'POST', items(to.index_id, 'items'),
          { type: 'rzn.items/v2', items: batch, ...(again && server.saveAgain ? { [server.saveAgain]: true } : {}) });
        if (sent.status === 202) {
          const removed = sent.data?.[server.notTaken];
          return { kind: 'taken', removed: Array.isArray(removed) ? removed.filter(key => typeof key === 'string') : [] };
        }
        if (sent.status === 404 && turn === 0) { await ids.set(person, undefined); continue; } // the library is gone: make it again, once
        return [400, 413, 422].includes(sent.status) ? { kind: 'refused' } : failure(sent.status);
      }
    },

    /** Pages whose words match, best first; `not_yet` before the server has made the first pages searchable.
     *  None without a library; throws when the server does not answer. */
    async search(person: Person, query: string): Promise<Found[] | 'not_yet'> {
      const to = await find(person);
      if (!to) return [];
      const found = await call(person, 'POST', '/api/search', {
        schema: 'rzn.search_intent/v1', kind: 'first_page', surface_id: to.surface_id,
        query: { text: query, mode: 'keyword' }, page: { limit: 50 },
      });
      if (found.status === 404 && found.data?.code === 'no_active_search_version') return 'not_yet';
      if (found.status !== 200 || !Array.isArray(found.data?.results)) throw new Error(`search answered ${found.status}`);
      heard(person);
      return found.data.results.map((result: any): Found => {
        const shown = result.display_fields ?? {};
        const day = result[server.savedAt];
        const at = typeof day === 'string' ? Date.parse(day) : day;
        return { key: text(result[server.itemKey]) || undefined, title: text(shown.title) || text(result.title), url: text(shown.link) || text(shown.url), text: text(result.snippet), ...(Number.isFinite(at) ? { saved_at: at } : {}) };
      });
    },

    /** Takes a page out. True only when the server accepted it. */
    async remove(person: Person, key: string): Promise<boolean> {
      const to = await find(person);
      if (!to || (await call(person, 'POST', items(to.index_id, 'takedown'), { keys: [key] })).status !== 202) return false;
      heard(person);
      return true;
    },
  };
}
export type Library = ReturnType<typeof createLibrary>;
