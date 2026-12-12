import type { ManagedTabGuard } from './index';
import type { OwnedWorkflowTabs } from '../workflowTabLifecycle';

// The pinned Chrome typings predate document targeting. An absent result
// documentId always fails validation; there is no frame-ID fallback.
declare global {
  namespace chrome.scripting {
    interface InjectionTarget { documentIds?: string[] }
    interface InjectionResult<T> { documentId?: string }
  }
}

// The pinned listing uses only a plain CSS presence check. Keep polling in
// the worker so no listener or observer is left in the page on cancellation.
export async function waitInOwnedDocument(tabId: number, guard: ManagedTabGuard, step: {
  selector?: string; visible?: boolean; pierce_shadow?: boolean; timeout_ms?: number;
}) {
  if (!step.selector || step.visible || step.pierce_shadow) throw new Error('Unsupported document wait');
  const deadline = Date.now() + Math.min(step.timeout_ms ?? 10_000, 30_000);
  do {
    guard.assertCurrent();
    const [hit] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [guard.documentId] },
      func: (selector: string) => self === top && !!document.querySelector(selector),
      args: [step.selector],
    });
    guard.assertCurrent();
    if (hit?.frameId !== 0 || hit.documentId !== guard.documentId) throw new Error('The approved document changed');
    if (hit.result) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for the approved document selector');
}

type Grant = { sessionId: string; tabId: number; documentId: string; page: string; response: string };
type Reading = { status: 'observed'; json: unknown } | { status: 'incomplete' };

// Serialized into exactly one MAIN document. This is passive: it never makes
// a request, calls a page-to-extension bridge or buffers unrelated responses.
// The only event the page can send is a stop. Results are untrusted page data.
function observeOneFetch(page: string, response: string, stop: string, expires: number): Promise<Reading> {
  return new Promise(resolve => {
    if (self !== top || location.href !== page || Date.now() >= expires) {
      resolve({ status: 'incomplete' });
      return;
    }
    const original = window.fetch;
    let active = true;
    let reading: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const current = () => active && location.href === page && Date.now() < expires;
    const finish = (result: Reading) => {
      if (!active) return;
      active = false;
      if (window.fetch === observe) window.fetch = original;
      clearTimeout(timer);
      removeEventListener('pagehide', cancel, true);
      removeEventListener(stop, cancel, true);
      void reading?.cancel().catch(() => {});
      resolve(result);
    };
    const cancel = () => finish({ status: 'incomplete' });
    const timer = setTimeout(cancel, Math.max(0, expires - Date.now()));
    async function inspect(r: Response) {
      if (!current() || reading || r.redirected || r.url !== response || !r.ok ||
          r.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return;
      const reader = r.clone().body?.getReader();
      if (!reader) return cancel();
      reading = reader;
      let size = 0;
      let body = '';
      const decoder = new TextDecoder();
      for (;;) {
        const next = await reader.read();
        if (!current()) return cancel();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > 32_768) return cancel();
        body += decoder.decode(next.value, { stream: true });
      }
      finish({ status: 'observed', json: JSON.parse(body + decoder.decode()) });
    }
    function observe(this: Window, input: RequestInfo | URL, init?: RequestInit) {
      const promise = original.call(this, input, init);
      try {
        if (current() && typeof input === 'string' && (init?.method ?? 'GET') === 'GET' &&
            new URL(input, document.baseURI).href === response) {
          void promise.then(inspect).catch(cancel);
        }
      } catch {} // Preserve the original promise for malformed page requests.
      return promise;
    }
    addEventListener('pagehide', cancel, true);
    addEventListener(stop, cancel, true);
    window.fetch = observe;
  });
}

// A worker-local policy experiment, deliberately restricted to loopback.
// There is no document-start support, grant transfer, XHR support or CDP
// fallback. Even an identical URL in a new document needs new approval.
export async function captureOwnedFetch(tabs: OwnedWorkflowTabs, grant: Grant, signal: AbortSignal): Promise<Reading> {
  const page = new URL(grant.page);
  const response = new URL(grant.response);
  if (signal.aborted || page.protocol !== 'http:' || page.hostname !== '127.0.0.1' ||
      response.origin !== page.origin || page.username || page.password || response.username || response.password ||
      page.hash || response.hash) return { status: 'incomplete' };
  const guard = await tabs.current(grant.sessionId).catch(() => null);
  if (!guard) return { status: 'incomplete' };
  const { tabId, documentId } = guard;
  if (tabId !== grant.tabId || documentId !== grant.documentId || signal.aborted) return { status: 'incomplete' };

  const target = { tabId, documentIds: [documentId] };
  const stop = crypto.randomUUID();
  const expires = Date.now() + 10_000;
  let stopped = false;
  const cancel = () => {
    if (stopped) return;
    stopped = true;
    void chrome.scripting.executeScript({
      target, world: 'MAIN',
      func: (key: string) => { window.dispatchEvent(new Event(key)); }, args: [stop],
    }).catch(() => {}); // No replacement document is ever targeted.
  };
  signal.addEventListener('abort', cancel, { once: true });
  // The registry also relinquishes on takeover, SPA navigation and revocation.
  const watch = setInterval(() => {
    try { guard.assertCurrent(); } catch { cancel(); }
  }, 50);
  // Do not rely on page timers or message delivery after a document freezes.
  // The original observer also has its own deadline if the worker disappears.
  let timeout: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      cancel();
      reject(new Error('Document observation expired'));
    }, Math.max(0, expires - Date.now()));
  });
  try {
    guard.assertCurrent();
    const [hit] = await Promise.race([expired, chrome.scripting.executeScript({
      target, world: 'MAIN', func: observeOneFetch, args: [page.href, response.href, stop, expires],
    })]);
    if (stopped || signal.aborted || Date.now() >= expires || hit?.frameId !== 0 ||
        hit.documentId !== documentId || hit.result?.status !== 'observed') return { status: 'incomplete' };
    const live = await Promise.race([expired, tabs.current(grant.sessionId)]);
    if (stopped || signal.aborted || live.tabId !== tabId || live.documentId !== documentId) return { status: 'incomplete' };
    return hit.result;
  } catch {
    return { status: 'incomplete' };
  } finally {
    clearTimeout(timeout);
    clearInterval(watch);
    signal.removeEventListener('abort', cancel);
  }
}
