// Small parts of saving pages that run in a page or are shared: which site an address is of, and
// noticing that the person stopped scrolling a page of posts.

/** The message `watchScroll` sends from the page when the owner stopped scrolling. */
export const RENDERED_MESSAGE = 'capture_rendered';

/**
 * Injected into a tab whose page lists posts (isolated world, once per document): when the owner
 * stops scrolling for `quietMs`, at most once per `everyMs`, the extension is told to read the
 * page again from what it has rendered. It only listens; it never scrolls or clicks.
 */
export function watchScroll(quietMs: number, everyMs: number): void {
  const w = window as unknown as { __rznCaptureScroll?: boolean };
  if (w.__rznCaptureScroll) return;
  w.__rznCaptureScroll = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last = 0;
  const report = () => {
    timer = null;
    const wait = everyMs - (Date.now() - last);
    if (wait > 0) { timer = setTimeout(report, wait); return; }
    last = Date.now();
    try {
      void chrome.runtime.sendMessage({ cmd: 'capture_rendered' }).catch(() => {});
    } catch {
      // The extension was reloaded: this page's watch is over.
      document.removeEventListener('scroll', onScroll, true);
    }
  };
  const onScroll = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(report, quietMs);
  };
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
}

/** The site of a web page: its host, lowercase, without `www.`; null for anything else. */
export function siteOf(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  return host.startsWith('www.') ? host.slice(4) : host;
}

/** A site is on when it, or a domain it belongs to, is in the owner's list. */
export function switchedOn(sites: readonly string[], site: string): boolean {
  return sites.some((raw) => {
    const lower = String(raw).trim().toLowerCase();
    const on = lower.startsWith('www.') ? lower.slice(4) : lower;
    return on !== '' && (site === on || site.endsWith(`.${on}`));
  });
}
