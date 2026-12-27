// What the popup and the Saved page know about saved pages: the states they draw, and the calls
// the extension's own worker answers. No screen shows a library name, a key or a server word.

/** Why a page was not saved; each has one plain sentence in the popup. */
export type SaveFailure = 'unreadable' | 'server' | 'full' | 'unknown';
/** Why a page can't be saved at all. */
export type Unsavable = 'not_a_website' | 'private_window';

/** The open page. `saved` only after the server accepted it; `waiting` while it is kept here until the browser is online. */
export type PageSave =
  | { state: 'ready' }
  | { state: 'saving' }
  | { state: 'saved' }
  | { state: 'waiting' }
  | { state: 'failed'; why: SaveFailure }
  | { state: 'unsavable'; why: Unsavable };

/** "Save everything here" for the open page's site. `site` is the listed site that covers the page
 *  (it may be a parent domain); `skipped` when this page has a password or card-number field. */
export type SiteSwitch = { site: string; on: boolean; skipped?: boolean };

/** The answer for the open page. No switch where nothing is ever saved. */
export type OpenPage = { page: PageSave; site: SiteSwitch | null };

/** `url` is the page's own address; `saved_at` is missing when the server does not know the day. */
export type SavedItem = { id: string; title: string; url: string; site: string; saved_at?: number | null; text: string };
export type SavedList = { items: SavedItem[]; next?: string | null };

/** The worker's calls. */
export type SavedCalls = {
  'page.state': { params: { tab_id: number }; result: OpenPage };
  'page.save': { params: { tab_id: number }; result: PageSave };
  'site.set': { params: { tab_id: number; on: boolean }; result: SiteSwitch };
  /** Newest first; with `query`, best match first. The server has no newest-first list yet
   *  (IDX-T-0127): the worker's answer to this call without `query` is the one place that stands in. */
  'items.list': { params: { query?: string; next?: string }; result: SavedList };
  /** Takes the page out of the list and out of search. It does not promise that the server's copy is erased. */
  'items.remove': { params: { id: string }; result: { removed: true } };
};
export type SavedCall = <M extends keyof SavedCalls>(method: M, params: SavedCalls[M]['params']) => Promise<SavedCalls[M]['result']>;

export const SAVED_PAGES_CMD = 'saved_pages';

export const savedCall: SavedCall = async (method, params) => {
  const answer = await chrome.runtime.sendMessage({ cmd: SAVED_PAGES_CMD, method, params });
  if (!answer?.success) throw new Error(typeof answer?.error === 'string' ? answer.error : 'The extension did not answer.');
  return answer.result;
};
