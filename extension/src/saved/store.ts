// Pages kept in this browser: those waiting to be sent, with what was read, and a small copy of those
// the server has. IndexedDB, so they are still here after the browser closes.
import type { Item } from './item';

export type Page = {
  /** Owner and key: one record per person and page. */
  id: string; owner: string; key: string;
  /** The address of the tab it was saved from. */
  page_url: string;
  url: string; title: string; site: string; text: string;
  hash: string;
  /** Of its address: what a removed page is known by when a search result has no key. */
  url_hash: string;
  /** `set_aside`: the server refuses it. `removed`: the person took it out, only the key is left. */
  state: 'waiting' | 'set_aside' | 'saved' | 'removed';
  why?: 'offline' | 'signed_out' | 'later';
  /** The person pressed Save on it; the site switch did not. */
  pressed: boolean;
  /** It was removed before this save. */
  was_removed?: boolean;
  /** The page showed only a part of what it holds. */
  partial?: true;
  /** How many blocks were read. */
  blocks: number;
  tries: number; next_try: number; changed_at: number; bytes: number;
  /** When the server first took it. */
  saved_at?: number;
};

export interface PageStore {
  pages(): Promise<Page[]>;
  item(id: string): Promise<Item | undefined>;
  /** Writes the record. `item`: what was read is kept with it, null drops that, undefined leaves it. */
  put(page: Page, item?: Item | null): Promise<void>;
  delete(ids: string[]): Promise<void>;
}

export class MemoryPageStore implements PageStore {
  private readonly held = new Map<string, Page>();
  private readonly items = new Map<string, Item>();
  async pages() { return structuredClone([...this.held.values()]); }
  async item(id: string) { return structuredClone(this.items.get(id)); }
  async put(page: Page, item?: Item | null) {
    this.held.set(page.id, structuredClone(page));
    if (item) this.items.set(page.id, structuredClone(item)); else if (item === null) this.items.delete(page.id);
  }
  async delete(ids: string[]) { for (const id of ids) { this.held.delete(id); this.items.delete(id); } }
}

const PAGES = 'pages', ITEMS = 'items';
export function idbPageStore(name = 'rzn-saved-pages'): PageStore {
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(PAGES, { keyPath: 'id' }); request.result.createObjectStore(ITEMS); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opened = undefined; reject(request.error); };
  });
  const read = async <T>(store: string, ask: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const request = ask((await open()).transaction(store).objectStore(store));
    return new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  };
  /** Resolves once it is on disk, with both stores changed or neither. */
  const write = async (change: (pages: IDBObjectStore, items: IDBObjectStore) => void): Promise<void> => {
    const tx = (await open()).transaction([PAGES, ITEMS], 'readwrite', { durability: 'strict' });
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('the page could not be kept'));
      change(tx.objectStore(PAGES), tx.objectStore(ITEMS));
    });
  };
  return {
    pages: () => read<Page[]>(PAGES, store => store.getAll()),
    item: id => read<Item | undefined>(ITEMS, store => store.get(id)),
    put: (page, item) => write((pages, items) => { pages.put(page); if (item) items.put(item, page.id); else if (item === null) items.delete(page.id); }),
    delete: ids => write((pages, items) => { for (const id of ids) { pages.delete(id); items.delete(id); } }),
  };
}
