// `rzn-browser browser tabs --url <address>`: the open tabs showing an address, as exact tab refs.
// A caller whose `--tab-ref` stopped working finds the page again without opening another tab.
// It answers only for the address asked about: there is no way to list every open tab.

export type TabMatch = {
  tab_ref: string; url: string; title: string; active: boolean; discarded: boolean; last_accessed_ms: number | null;
};

/** `https://www.X.com/Name/` and `x.com/name` are the same address. */
const plain = (url: string): string =>
  url.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+(?=$|[?#])/, '');

/** The page itself, or one below it: `x.com/name` matches `x.com/name/status/1`, not `x.com/name2`. */
export function showsAddress(tabUrl: string, wanted: string): boolean {
  if (!/^https?:\/\//i.test(tabUrl)) return false;
  const url = plain(tabUrl);
  const start = plain(wanted);
  return start !== '' && url.startsWith(start) && (url.length === start.length || /[/?#&]/.test(url[start.length]));
}

/** The matching tabs, the one used last first. */
export function matchTabs(tabs: readonly chrome.tabs.Tab[], wanted: string, browserInstanceId: string): TabMatch[] {
  return tabs
    .filter(tab => tab.id !== undefined && !tab.incognito && showsAddress(tab.url || tab.pendingUrl || '', wanted))
    .map(tab => ({
      tab_ref: `rzn://browser/${browserInstanceId}/tab/${tab.id}`,
      url: tab.url || tab.pendingUrl || '',
      title: tab.title ?? '',
      active: tab.active,
      discarded: tab.discarded === true,
      last_accessed_ms: (tab as chrome.tabs.Tab & { lastAccessed?: number }).lastAccessed ?? null,
    }))
    .sort((a, b) => (b.last_accessed_ms ?? 0) - (a.last_accessed_ms ?? 0));
}
