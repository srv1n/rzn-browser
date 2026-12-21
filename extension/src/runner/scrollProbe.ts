import { probeReadiness } from './readiness';

interface ScrollProgress {
  url: string;
  path_identity_pattern?: string;
  key_attribute?: string;
  end_selector?: string;
}

function matchesRequest(href: string, progress: ScrollProgress): boolean {
  const requested = new URL(progress.url);
  const actual = new URL(href);
  if (requested.origin !== actual.origin || requested.search !== actual.search) return false;
  if (!progress.path_identity_pattern) return requested.pathname === actual.pathname;
  const pattern = new RegExp(progress.path_identity_pattern);
  const want = pattern.exec(requested.pathname)?.slice(1);
  const saw = pattern.exec(actual.pathname)?.slice(1);
  return !!want?.some(Boolean) && !!saw && want.every((part, i) => part === undefined || part === saw[i]);
}

/** A one-shot probe of the owned document. Timing and retry policy live in the worker. */
export function probeScroll(step: any) {
  const { document_token, href } = probeReadiness();
  const progress: ScrollProgress = step.progress;
  if (!matchesRequest(href, progress) ||
      (step.expected_document && step.expected_document !== document_token) ||
      (step.expected_href && step.expected_href !== href)) {
    return { rejected: 'scroll_identity_changed' };
  }

  if (performance.timeOrigin + performance.now() >= step.deadline_epoch_ms) {
    return { rejected: 'scroll_deadline' };
  }
  const scroller = document.scrollingElement;
  if (!scroller) throw new Error('scroll_document_unavailable');
  const keys = new Set<string>();
  for (const item of Array.from(document.querySelectorAll(step.target_selector)).slice(0, 500)) {
    const key = (progress.key_attribute ? item.getAttribute(progress.key_attribute) : item.textContent)
      ?.replace(/\s+/g, ' ').trim().slice(0, 512);
    if (key) keys.add(key);
  }

  const end = progress.end_selector && document.querySelector(progress.end_selector);
  const atEnd = !!end && end.getClientRects().length > 0 && getComputedStyle(end).visibility === 'visible';
  if (performance.timeOrigin + performance.now() >= step.deadline_epoch_ms) {
    return { rejected: 'scroll_deadline' };
  }
  if (!atEnd && keys.size < step.target_count && step.move === 'down') {
    window.scrollTo({ top: scroller.scrollHeight, behavior: 'instant' as ScrollBehavior });
  }
  if (!atEnd && keys.size < step.target_count && step.move === 'up') {
    window.scrollTo({ top: Math.max(0, scroller.scrollTop - 500), behavior: 'instant' as ScrollBehavior });
  }
  return { document_token, href, keys: [...keys], end: atEnd, height: scroller.scrollHeight };
}
