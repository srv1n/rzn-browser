import { vi } from 'vitest';

/** `chrome.storage.local` with this list of sites, for unit tests. Gives the list held now. */
export function stubSites(sites: string[] = [], held: Record<string, any> = { saved_sites: { sites, off: [], copied: true } }): () => string[] {
  vi.stubGlobal('chrome', { storage: { local: { get: async (key: string) => ({ [key]: held[key] }), set: async (items: object) => { Object.assign(held, items); } } } });
  vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => unknown) => run() } });
  return () => held.saved_sites?.sites ?? [];
}
