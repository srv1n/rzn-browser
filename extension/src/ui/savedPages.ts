// What the popup and the Saved page know about saved pages: the states they draw, and the calls
// the extension's own worker answers. No screen shows a library name, a key or a server word.

/** Why a page was not saved; each has one plain sentence in the popup. */
export type SaveFailure = 'unreadable' | 'server' | 'kept' | 'full' | 'limit' | 'account' | 'unknown';
/** Why a page can't be saved at all. */
export type Unsavable = 'not_a_website' | 'private_window' | 'not_allowed';

/** The open page. `saved` only after the server accepted it; `waiting` while it is kept here until the browser is online. */
export type PageSave =
  | { state: 'ready' }
  | { state: 'saving' }
  /** `partial`: the page showed only a part of the post or thread, and that part is saved. */
  | { state: 'saved'; partial?: true }
  | { state: 'waiting' }
  | { state: 'failed'; why: SaveFailure }
  | { state: 'unsavable'; why: Unsavable };

/** "Save everything here" for the open page's site. `site` is the listed site that covers the page
 *  (it may be a parent domain); `skipped` when this page has a password or card-number field;
 *  `full` when no more pages can wait to be sent; `limit` when the person's list is full; `no_space` when
 *  the browser could not write one down; `account` when the server saves no pages for this person. */
export type SiteSwitch = { site: string; on: boolean; skipped?: boolean; full?: boolean; limit?: boolean; account?: boolean; no_space?: boolean };

/** The answer for the open page. No switch where nothing is saved by itself. `not_saved`: pages the server found a fault in. */
export type OpenPage = { page: PageSave; site: SiteSwitch | null; not_saved?: number };

/** `url` is the page's own address. `waiting`: kept in this browser, not saved yet. `partial`: only a part of it is saved. */
export type SavedItem = { id: string; title: string; url: string; site: string; saved_at?: number; text: string; waiting?: true; partial?: true };
export type SavedList = { items: SavedItem[]; next?: string | null;
  /** `soon`, with no items: pages saved just now are not found by a search yet. `here`: the server did not
   *  answer, these are only the pages kept in this browser. */ note?: 'soon' | 'here' };

const failures:Record<SaveFailure,string>={
  unreadable:'We couldn’t read this page, so it isn’t saved.',
  server:'Something went wrong, so this page isn’t saved yet.',
  kept:'This page is kept. We’ll save it as soon as we can.',
  full:'Too many pages are waiting, so this one isn’t saved.',
  limit:'Your list is full. Remove some pages to save new ones.',
  account:'Your account can’t save pages right now.',
  unknown:'That didn’t work, so this page isn’t saved yet.',
};
const unsavable:Record<Unsavable,string>={
  not_a_website:'This page can’t be saved.',
  not_allowed:'This page can’t be saved.',
  private_window:'Pages in a private window are never saved.',
};
export const PARTIAL='Only part of this page was saved.';
export const WAITING='Will be saved when you’re back online';

/** The page's state in words: for a screen reader, and for the button at the top of the browser after the shortcut. */
export function pageStatus(page:PageSave):string{
  switch(page.state){
    case 'ready':return '';
    case 'saving':return 'Saving…';
    case 'saved':return page.partial?`Saved. ${PARTIAL}`:'Saved';
    case 'waiting':return WAITING;
    case 'failed':return failures[page.why]??failures.unknown;
    case 'unsavable':return unsavable[page.why];
  }
}

/** The worker's calls. */
export type SavedCalls = {
  'page.state': { params: { tab_id: number }; result: OpenPage };
  'page.save': { params: { tab_id: number }; result: PageSave };
  'site.set': { params: { tab_id: number; on: boolean }; result: SiteSwitch };
  /** Newest first, those not saved yet on top; with `query`, best match first. A later part may repeat a page. */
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
