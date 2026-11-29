import { describe, expect, it, vi } from 'vitest';
import { captureSiteCache, captureSitesOf, onPageLoaded, siteOf, switchedOn, type CaptureDeps } from './capture';

function deps(sites: string[], workflowTabs: number[] = []) {
  const call = vi.fn(async () => ({ read: true }));
  const d: CaptureDeps = {
    sites: () => sites,
    isWorkflowTab: (tabId) => workflowTabs.includes(tabId),
    browserInstanceId: async () => '11111111-2222-4333-8444-555555555555',
    call,
  };
  return { d, call };
}

const page = { tabId: 7, frameId: 0, url: 'https://www.voicebraindump.com/blog/offline' };

describe('capture of opened pages', () => {
  it('reads nothing while the switch is off (the default)', async () => {
    const { d, call } = deps([]);
    expect(await onPageLoaded(page, d)).toBe(false);
    const other = deps(['lambda.ai']);
    expect(await onPageLoaded(page, other.d)).toBe(false);
    expect(call).not.toHaveBeenCalled();
    expect(other.call).not.toHaveBeenCalled();
  });

  it('reports a page of a switched-on site once, with its tab', async () => {
    const { d, call } = deps(['voicebraindump.com']);
    expect(await onPageLoaded(page, d)).toBe(true);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('capture.page', {
      url: page.url,
      tab_ref: 'rzn://browser/11111111-2222-4333-8444-555555555555/tab/7',
    });
  });

  // 29 Nov: lambda.ai pages 301 to lambda.com; the supervisor heard nothing and logged nothing.
  it('reports a page a switched-on site redirected to an off site, with where it started', async () => {
    const { d, call } = deps(['lambda.ai']);
    const moved = { tabId: 7, frameId: 0, url: 'https://lambda.com/superintelligence', from: 'https://lambda.ai/superintelligence' };
    expect(await onPageLoaded(moved, d)).toBe(false);
    expect(call).toHaveBeenCalledWith('capture.page', {
      url: moved.url,
      tab_ref: 'rzn://browser/11111111-2222-4333-8444-555555555555/tab/7',
      from: moved.from,
    });
    // An off site the owner went to on their own is still never reported.
    expect(await onPageLoaded({ ...moved, from: 'https://example.org/' }, d)).toBe(false);
    expect(await onPageLoaded({ ...moved, from: undefined }, d)).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('reports a page it could not name the tab of, with the error', async () => {
    const { d, call } = deps(['voicebraindump.com']);
    d.browserInstanceId = async () => { throw new Error('storage unavailable'); };
    expect(await onPageLoaded(page, d)).toBe(false);
    expect(call).toHaveBeenCalledWith('capture.page', { url: page.url, error: 'no browser instance id: Error: storage unavailable' });
  });

  it('leaves frames, workflow tabs and non-web pages alone', async () => {
    const { d, call } = deps(['voicebraindump.com'], [7]);
    expect(await onPageLoaded(page, d)).toBe(false);
    expect(await onPageLoaded({ ...page, tabId: 8, frameId: 3 }, d)).toBe(false);
    expect(await onPageLoaded({ ...page, tabId: 8, url: 'chrome://extensions' }, d)).toBe(false);
    expect(call).not.toHaveBeenCalled();
  });

  it('matches a site and its subdomains, never a suffix', () => {
    expect(siteOf('https://WWW.Example.com/a#b')).toBe('example.com');
    expect(siteOf('file:///tmp/a.html')).toBeNull();
    expect(switchedOn(['example.com'], 'blog.example.com')).toBe(true);
    expect(switchedOn(['ample.com'], 'example.com')).toBe(false);
  });

  it('reads the site list from settings', () => {
    expect(captureSitesOf({ capture_sites: ['a.com', 3] })).toEqual(['a.com']);
    expect(captureSitesOf(null)).toEqual([]);
  });

  it('reads the site list again on the next page load after a settings save', async () => {
    let held = ['example.com']; let clock = 1_000;
    const read = vi.fn(async () => [...held]);
    const cache = captureSiteCache(read, () => clock);
    await cache.refresh(); clock += 5; await cache.refresh();
    expect(read).toHaveBeenCalledTimes(1); // within the minute: cached
    held = ['example.com', 'lambda.com']; clock += 5; cache.changed();
    await cache.refresh();
    expect(read).toHaveBeenCalledTimes(2);
    expect(cache.sites()).toEqual(['example.com', 'lambda.com']);
    clock += 61_000; await cache.refresh();
    expect(read).toHaveBeenCalledTimes(3); // a minute later: read again
  });

  it('does not trust a read that started before the save', async () => {
    let release!: () => void; let clock = 1_000; let held = ['example.com'];
    const read = vi.fn(async () => { const seen = [...held]; if (read.mock.calls.length === 1) await new Promise<void>(r => { release = r; }); return seen; });
    const cache = captureSiteCache(read, () => clock);
    const first = cache.refresh();
    held = ['lambda.com']; clock += 1; cache.changed();
    const next = cache.refresh(); release(); await first; await next;
    expect(read).toHaveBeenCalledTimes(2);
    expect(cache.sites()).toEqual(['lambda.com']);
  });
});
