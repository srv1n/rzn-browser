import { vi } from 'vitest';

/** `chrome.storage` with this list of sites, for unit tests. Gives the list held now. */
export function stubSites(sites: string[] = [], held: Record<string, any> = { saved_sites: { sites, off: [], copied: true } }): () => string[] {
  const area = (kept: Record<string, any>) => ({ get: async (key: string) => ({ [key]: kept[key] }), set: async (items: object) => { Object.assign(kept, items); } });
  vi.stubGlobal('chrome', { storage: { local: area(held), session: area({}) } });
  vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => unknown) => run() } });
  return () => held.saved_sites?.sites ?? [];
}
