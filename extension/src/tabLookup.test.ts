import { describe, expect, it } from 'vitest';
import { matchTabs, showsAddress } from './tabLookup';

describe('finding open tabs by address', () => {
  it('matches the page and the pages below it, however the address is written', () => {
    for (const wanted of ['https://x.com/juliechoi', 'x.com/JulieChoi/', 'www.x.com/juliechoi']) {
      expect(showsAddress('https://x.com/juliechoi', wanted)).toBe(true);
      expect(showsAddress('https://x.com/juliechoi/status/1', wanted)).toBe(true);
      expect(showsAddress('https://x.com/juliechoi?s=20', wanted)).toBe(true);
      expect(showsAddress('https://x.com/juliechoi2', wanted)).toBe(false);
      expect(showsAddress('https://example.com/?u=x.com/juliechoi', wanted)).toBe(false);
    }
    expect(showsAddress('https://www.linkedin.com/feed/', 'linkedin.com')).toBe(true);
  });

  it('never answers with every tab', () => {
    for (const wanted of ['', ' ', '/', 'https://', 'http']) expect(showsAddress('https://x.com/home', wanted)).toBe(false);
    expect(showsAddress('chrome://settings/', 'chrome://settings')).toBe(false);
  });

  it('gives exact refs, the tab used last first, and leaves private windows out', () => {
    const tab = (id: number, url: string, more = {}) => ({ id, url, title: 'T' + id, active: false, incognito: false, ...more }) as chrome.tabs.Tab;
    const found = matchTabs([
      tab(1, 'https://x.com/juliechoi', { lastAccessed: 10 }),
      tab(2, 'https://x.com/juliechoi', { lastAccessed: 20, active: true }),
      tab(3, 'https://x.com/juliechoi', { incognito: true }),
      tab(4, 'https://x.com/home'),
    ], 'x.com/juliechoi', 'abc');
    expect(found.map(t => t.tab_ref)).toEqual(['rzn://browser/abc/tab/2', 'rzn://browser/abc/tab/1']);
    expect(found[0]).toMatchObject({ active: true, discarded: false, title: 'T2', last_accessed_ms: 20 });
  });
});
