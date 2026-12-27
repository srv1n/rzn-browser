// The person's private library on the server: the ONE place for its create body, its paths, and the shapes
// of its answers. The token stays in fleet/account.ts, which sends these calls.
import type { Item } from './item';

/** Whose pages: both parts, so no call is ever made with another person's sign-in. */
export type Person = { server_url: string; user_id: string };
/** `status` 0: no connection. 408: no answer in time. 401: signed out, or someone else is signed in. */
export type Call = (person: Person, method: 'GET' | 'POST', path: string, body?: unknown) => Promise<{ status: number; data?: any }>;

/** Always exactly this: a repeat with the same `idempotency_key` and another body is refused (409).
 *  Only `dimension` may still change, before the first real library (IDX-T-0126). */
export const createBody = (userId: string) => ({
  label: `saved-pages-${userId.replace(/-/g, '')}`, title: 'Saved pages', idempotency_key: 'saved-pages-v1',
  embedding: 'local:unsloth/embeddinggemma-2-GGUF', dimension: 128,
  source: { pushed: { connector: 'web' } },
  runners: { version: 1, job: { kind: 'self' } },
});

export type PushAnswer =
  /** `not_taken`: the pages it left out, by key, each with its reason. */
  | { kind: 'taken'; not_taken: Map<string, string> }
  | { kind: 'offline' } | { kind: 'signed_out' }
  /** The server can't take it now: try again later. */
  | { kind: 'later' }
  /** It makes no library for this person, for example because of their plan: soon again is no use. */
  | { kind: 'account' }
  /** The server can't read what was sent, so it took none of it: half an emoji in one text is enough. */
  | { kind: 'refused' };
/** A page as the list and the search give it. `partial`: only a part of it is saved. */
export type Found = { key: string; title: string; url: string; text: string; saved_at?: number; partial?: true };
type Ids = { index_id: string; surface_id: string };
export type IdStore = { get(person: Person): Promise<Ids | undefined>; set(person: Person, ids: Ids | undefined): Promise<void> };

/** Its first pages are taken, and not searchable yet. */
const NOT_PUBLISHED = 'no_active_search_version';
const BUILDING_TRIES = 5;
const PER_PAGE = 100;
const text = (value: unknown) => typeof value === 'string' ? value : '';
/** One page: the list's rows and a search result's `display_fields` have the same names. `saved_at` is in ms. */
const found = (page: any, line = ''): Found => ({ key: text(page?.item_key), title: text(page?.title), url: text(page?.link), text: line,
  ...(typeof page?.saved_at === 'number' ? { saved_at: page.saved_at } : {}), ...(page?.truncated === true ? { partial: true } : {}) });
const failure = (status: number): PushAnswer => ({ kind: status === 0 ? 'offline' : status === 401 ? 'signed_out' : 'later' });

export function createLibrary({ call, ids, sleep = ms => new Promise(done => setTimeout(done, ms)) }: {
  call: Call; ids: IdStore; sleep?: (ms: number) => Promise<unknown>;
}) {
  const making = new Map<string, Promise<Ids | PushAnswer>>();
  let heard: (person: Person) => void = () => {};
  /** Asks the server for the library. Never makes one; undefined when there is none, throws when the server does not say. */
  async function find(person: Person): Promise<Ids | undefined> {
    const all = await call(person, 'GET', '/api/indexes');
    if (all.status !== 200 || all.data?.saved_pages === undefined) throw new Error(`the library was not looked up: ${all.status}`);
    const { index_id, surface_id } = all.data.saved_pages ?? {};
    if (!index_id || !surface_id) return undefined;
    await ids.set(person, { index_id, surface_id });
    return { index_id, surface_id };
  }
  /** One call about the library; undefined when there is none. Kept ids the server does not know are looked up once more. */
  async function ask(person: Person, run: (to: Ids) => ReturnType<Call>): Promise<Awaited<ReturnType<Call>> | undefined> {
    const held = await ids.get(person);
    const to = held ?? await find(person);
    const answer = to && await run(to);
    if (!held || answer?.status !== 404 || answer.data?.code === NOT_PUBLISHED) return answer;
    await ids.set(person, undefined);
    const now = await find(person);
    return now && run(now);
  }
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
      if ([400, 402, 403, 409, 422].includes(made.status)) return { kind: 'account' };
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
    /** `then` runs after each list, search or removal the server did: it works, so waiting pages can go. */
    whenItWorks(then: (person: Person) => void) { heard = then; },

    /** `again`: the person pressed Save on these pages, so one they removed is let in again. */
    async push(person: Person, batch: Item[], again: boolean): Promise<PushAnswer> {
      for (let turn = 0; ; turn++) {
        const to = await ready(person);
        if ('kind' in to) return to;
        const sent = await call(person, 'POST', items(to.index_id, 'items'),
          { type: 'rzn.items/v2', ...(again ? { save_again: true } : {}), allow_truncated: true, items: batch });
        if (sent.status === 202 && Array.isArray(sent.data?.not_taken)) return { kind: 'taken', not_taken: new Map(sent.data.not_taken.map((page: any) => [page.key, String(page.reason)])) };
        if (sent.status === 404 && turn === 0) { await ids.set(person, undefined); continue; } // the library is gone: make it again, once
        return [400, 413, 422].includes(sent.status) ? { kind: 'refused' } : failure(sent.status);
      }
    },

    /** All saved pages, newest first; `after` continues. None without a library; throws when the server does not answer. */
    async list(person: Person, after?: string): Promise<{ pages: Found[]; after: string | null }> {
      const got = await ask(person, to => call(person, 'GET',
        `/api/indexes/${encodeURIComponent(to.index_id)}?include=saved_pages&limit=${PER_PAGE}${after ? `&after=${encodeURIComponent(after)}` : ''}`));
      if (!got) return { pages: [], after: null };
      if (got.status !== 200 || !Array.isArray(got.data?.pages)) throw new Error(`the list answered ${got.status}`);
      heard(person);
      return { pages: got.data.pages.map((page: any) => found(page)), after: text(got.data.after) || null };
    },

    /** Pages whose words match, best first; `not_yet` before the server has made the first pages searchable.
     *  None without a library; throws when the server does not answer. */
    async search(person: Person, query: string): Promise<Found[] | 'not_yet'> {
      const got = await ask(person, to => call(person, 'POST', '/api/search', {
        schema: 'rzn.search_intent/v1', kind: 'first_page', surface_id: to.surface_id,
        query: { text: query, mode: 'keyword' }, page: { limit: 50 },
      }));
      if (!got) return [];
      if (got.status === 404) return 'not_yet'; // the library is there: `ask` looked
      if (got.status !== 200 || !Array.isArray(got.data?.results)) throw new Error(`search answered ${got.status}`);
      heard(person);
      return got.data.results.map((result: any) => found(result.display_fields, text(result.snippet)));
    },

    /** Takes a page out. True only when the server accepted it, or has no such page. */
    async remove(person: Person, key: string): Promise<boolean> {
      const done = await ask(person, to => call(person, 'POST', items(to.index_id, 'takedown'), { keys: [key] })).catch(() => ({ status: 0 }));
      if (done && done.status !== 202) return false;
      if (done) heard(person);
      return true;
    },
  };
}
export type Library = ReturnType<typeof createLibrary>;
