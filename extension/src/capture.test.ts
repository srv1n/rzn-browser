import { describe, expect, it, vi } from 'vitest';
import { siteOf, switchedOn, watchScroll } from './capture';

describe('saving opened pages', () => {
  it('matches a site and its subdomains, never a suffix', () => {
    expect(siteOf('https://WWW.Example.com/a#b')).toBe('example.com');
    expect(siteOf('file:///tmp/a.html')).toBeNull();
    expect(switchedOn(['example.com'], 'blog.example.com')).toBe(true);
    expect(switchedOn(['ample.com'], 'example.com')).toBe(false);
  });

  it('reports a scrolled page once the owner stops, at most once per interval, and only listens', () => {
    vi.useFakeTimers();
    const listeners: Record<string, (e?: unknown) => void> = {};
    const sent: unknown[] = [];
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', { addEventListener: (k: string, f: () => void) => { listeners[k] = f; }, removeEventListener: () => {} });
    vi.stubGlobal('chrome', { runtime: { sendMessage: (m: unknown) => { sent.push(m); return Promise.resolve(); } } });
    try {
      watchScroll(1_500, 4_000);
      watchScroll(1_500, 4_000); // once per document
      expect(Object.keys(listeners)).toEqual(['scroll']);
      for (let i = 0; i < 5; i++) { listeners.scroll(); vi.advanceTimersByTime(500); }
      expect(sent).toEqual([]); // still scrolling
      vi.advanceTimersByTime(1_000);
      expect(sent).toEqual([{ cmd: 'capture_rendered' }]);
      listeners.scroll(); vi.advanceTimersByTime(1_500);
      expect(sent).toHaveLength(1); // too soon after the last report: waits
      vi.advanceTimersByTime(2_500);
      expect(sent).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
