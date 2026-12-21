import { afterEach, describe, expect, it } from 'vitest';
import { NetworkCapture, type CaptureDeps } from './networkCapture';
import { installPageCapture, PAGE_CAPTURE_EARLY_ARM_KEY, type PageCaptureController } from './pageCapture';
import { CaptureRouter, PageCapture } from './pageCaptureBackend';

const TIMELINE = 'https://x.com/i/api/graphql/q1/UserTweets?variables=%7B%7D';
const PATTERN = '/graphql/[^/?]+/UserTweets\\?';
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

type Served = { body: string | ReadableStream<Uint8Array>; status?: number; type?: string } | Error;

class FakeXhr extends EventTarget {
  static served: Record<string, Served> = {};
  readyState = 0;
  status = 0;
  responseType: XMLHttpRequestResponseType = '';
  responseText = '';
  responseURL = '';
  private url = '';
  private type = '';
  get response(): any {
    return this.responseType === 'json' ? JSON.parse(this.responseText) : this.responseText;
  }
  open(_method: string, url: string) {
    this.url = url;
    this.readyState = 1;
  }
  send() {
    const served = FakeXhr.served[this.url];
    setTimeout(() => {
      if (!served || served instanceof Error) {
        this.readyState = 4;
        this.dispatchEvent(new Event('readystatechange'));
        this.dispatchEvent(new Event('error'));
        this.dispatchEvent(new Event('loadend'));
        return;
      }
      this.responseURL = this.url;
      this.status = served.status ?? 200;
      this.type = served.type ?? 'application/json';
      this.readyState = 2;
      this.dispatchEvent(new Event('readystatechange'));
      this.responseText = String(served.body);
      this.readyState = 4;
      this.dispatchEvent(new Event('readystatechange'));
      this.dispatchEvent(new Event('load'));
      this.dispatchEvent(new Event('loadend'));
    }, 0);
  }
  getResponseHeader(name: string) {
    return name.toLowerCase() === 'content-type' ? this.type : null;
  }
}

/** A page: a window whose fetch and XMLHttpRequest serve fixed bodies, and the page's own reads. */
function fakePage(served: Record<string, Served>, href = 'https://x.com/jack') {
  const network: string[] = [];
  const nativeFetch = async function (input: any, init?: any) {
    const url = typeof input === 'string' ? input : input.url;
    network.push(`${init?.method || 'GET'} ${url}`);
    const s = served[url];
    if (!s) throw new TypeError('Failed to fetch');
    if (s instanceof Error) throw s;
    const response = new Response(s.body, { status: s.status ?? 200, headers: { 'content-type': s.type ?? 'application/json; charset=utf-8' } });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  };
  FakeXhr.served = served;
  const XHR = class extends FakeXhr {
    send() {
      network.push(`XHR ${(this as any).url}`);
      super.send();
    }
  };
  const win: any = {
    fetch: nativeFetch,
    XMLHttpRequest: XHR,
    EventTarget,
    location: { href },
    document: { baseURI: href, addEventListener: () => {} },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  };
  return { win, network, nativeFetch, XHR };
}

const controllerOf = (win: any): PageCaptureController => win[Symbol.for('rzn.pageCapture')];

function xhrGet(win: any, url: string): Promise<string> {
  return new Promise((resolve) => {
    const xhr = new win.XMLHttpRequest();
    xhr.open('GET', url);
    xhr.addEventListener('loadend', () => resolve(xhr.responseText));
    xhr.send();
  });
}

describe('page capture (in the page)', () => {
  it('keeps clones of matching fetch and XHR bodies; the page gets the same promise, body and errors', async () => {
    const { win, network } = fakePage({
      [TIMELINE]: { body: '{"page":1}' },
      [TIMELINE + '&cursor=2']: { body: '{"page":2}' },
      'https://x.com/i/api/graphql/q2/UserByScreenName?v=1': { body: '{"user":1}' },
      [TIMELINE + '&cursor=3']: new TypeError('network down'),
    });
    const capture = installPageCapture(win)!;
    expect(capture.arm('c1', { url_pattern: PATTERN }, false)).toMatchObject({ armed: true });

    // The page reads its own body as usual; the capture never touches it.
    const page1 = await (await win.fetch(TIMELINE)).json();
    expect(page1).toEqual({ page: 1 });
    expect(await xhrGet(win, TIMELINE + '&cursor=2')).toBe('{"page":2}');
    await (await win.fetch('https://x.com/i/api/graphql/q2/UserByScreenName?v=1')).text();
    await expect(win.fetch(TIMELINE + '&cursor=3')).rejects.toThrow('network down');
    // A second, identical response is counted, not kept twice.
    await (await win.fetch(TIMELINE)).text();

    const taken = (await capture.take('c1'))!;
    expect(taken.responses.map((r) => [r.resource_type, r.text, r.mime_type])).toEqual([
      ['Fetch', '{"page":1}', 'application/json'],
      ['XHR', '{"page":2}', 'application/json'],
    ]);
    expect(taken.duplicates).toBe(1);
    // Only the page's own requests went out.
    expect(network).toEqual([
      `GET ${TIMELINE}`,
      `XHR ${TIMELINE}&cursor=2`,
      'GET https://x.com/i/api/graphql/q2/UserByScreenName?v=1',
      `GET ${TIMELINE}&cursor=3`,
      `GET ${TIMELINE}`,
    ]);
    // A second take hands over only what came since.
    expect((await capture.take('c1'))!.responses).toEqual([]);
    expect(await capture.take('other')).toBeNull();
  });

  it('returns the very promise the browser fetch returned and passes this and arguments through', async () => {
    const { win } = fakePage({ [TIMELINE]: { body: '[]' } });
    let seenThis: any = 'unset';
    const promise = Promise.resolve(new Response('[]'));
    win.fetch = function (this: any) {
      seenThis = this;
      return promise;
    };
    installPageCapture(win)!.arm('c1', { url_pattern: PATTERN }, false);
    expect(win.fetch.call(win, TIMELINE)).toBe(promise);
    expect(seenThis).toBe(win);
    expect(win.fetch.name).toBe('');
  });

  it('caps a large or streamed body the same as the debugger backend and lets the page read it whole', async () => {
    const chunks = ['{"a":"', 'x'.repeat(40), '"}'];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
        controller.close();
      },
    });
    const { win } = fakePage({ [TIMELINE]: { body: stream } });
    const capture = installPageCapture(win)!;
    capture.arm('c1', { url_pattern: PATTERN, max_body_bytes: 16 }, false);
    expect(await (await win.fetch(TIMELINE)).text()).toBe(chunks.join(''));
    const taken = (await capture.take('c1'))!;
    expect(taken.responses).toEqual([]);
    expect(taken.dropped).toMatchObject({ too_large: 1 });
  });

  it('holds responses that came before the arm call and keeps the matching ones', async () => {
    const { win } = fakePage({ [TIMELINE]: { body: '{"early":1}' }, 'https://x.com/other': { body: '{}' } });
    const capture = installPageCapture(win)!;
    await (await win.fetch(TIMELINE)).text();
    await (await win.fetch('https://x.com/other')).text();
    capture.arm('c1', { url_pattern: PATTERN }, true);
    expect((await capture.take('c1'))!.responses.map((r) => r.text)).toEqual(['{"early":1}']);

    // An arm for a page already open keeps nothing from before it, as the debugger would.
    const later = fakePage({ [TIMELINE]: { body: '{"early":1}' } });
    const c2 = installPageCapture(later.win)!;
    await (await later.win.fetch(TIMELINE)).text();
    c2.arm('c1', { url_pattern: PATTERN }, false);
    expect((await c2.take('c1'))!.responses).toEqual([]);
  });

  it('stops holding once its early window closes with no arm call', async () => {
    let clock = 0;
    const { win } = fakePage({ [TIMELINE]: { body: '{}' } });
    const capture = installPageCapture(win, () => clock)!;
    clock = 60_000;
    await (await win.fetch(TIMELINE)).text();
    capture.arm('c1', { url_pattern: PATTERN }, true);
    expect((await capture.take('c1'))!.responses).toEqual([]);
  });

  it('arms itself from an arm call that ran before it was installed', async () => {
    const { win } = fakePage({ [TIMELINE]: { body: '{"x":1}' } });
    win[Symbol.for(PAGE_CAPTURE_EARLY_ARM_KEY)] = { captureId: 'c9', spec: { url_pattern: PATTERN } };
    const capture = installPageCapture(win)!;
    await (await win.fetch(TIMELINE)).text();
    expect((await capture.take('c9'))!.responses).toHaveLength(1);
  });

  it('still sees requests when the page wraps fetch again after load', async () => {
    const { win } = fakePage({ [TIMELINE]: { body: '{"x":1}' } });
    const capture = installPageCapture(win)!;
    capture.arm('c1', { url_pattern: PATTERN }, false);
    const ours = win.fetch;
    win.fetch = (...args: any[]) => ours(...args);
    await (await win.fetch(TIMELINE)).text();
    expect((await capture.take('c1'))!.responses).toHaveLength(1);
    // Installing twice keeps the first install.
    expect(installPageCapture(win)).toBe(capture);
  });
});

/** chrome.scripting stand-in: runs the serialized function against the tab's current page. */
function tabs() {
  const pages = new Map<number, any>();
  const execs: string[] = [];
  const page = new PageCapture({
    exec: async (tabId, func, args) => {
      const win = pages.get(tabId);
      if (!win) throw new Error('Cannot access contents of the page');
      execs.push(func.name);
      const g = globalThis as any;
      const saved = { window: g.window, location: g.location };
      g.window = win;
      g.location = win.location;
      try {
        return await func(...args);
      } finally {
        g.window = saved.window;
        g.location = saved.location;
      }
    },
  });
  return { pages, page, execs };
}

afterEach(() => {
  delete (globalThis as any).window;
});

describe('page capture backend', () => {
  it('pins capture operations to approved documents and disarms without visiting a replacement', async () => {
    const calls: Array<[string, string | undefined]> = [];
    const page = new PageCapture({ exec: async (_, func, __, documentId) => {
      calls.push([func.name, documentId]);
      return undefined;
    } });
    let current = true;
    let revoke!: () => void;
    await page.start('s1', 7, { url_pattern: PATTERN }, {
      current: () => current, documentId: 'blank',
      permitsUrl: url => url.startsWith('https://x.com/'),
      allowsDocument: (url, doc) => current && url === 'https://x.com/home' && doc === 'owned',
      onRevoke: handler => { revoke = handler; return () => {}; },
    });
    page.onDocument(7, 0, 'https://x.com/home', 'owned');
    page.onDocument(7, 0, 'https://personal.test/', 'replacement');
    current = false;
    revoke();
    page.onDocument(7, 0, 'https://x.com/home', 'replacement');
    page.onBeforeNavigate(7, 0);
    await expect(page.read('s1')).rejects.toMatchObject({ code: 'CAPTURE_NOT_STARTED' });
    expect(calls).toEqual([['armInPage', 'blank'], ['armInPage', 'owned'], ['disarmInPage', 'owned']]);
  });

  it('spans navigations: collects the page being left, arms the next, numbers them in order', async () => {
    const t = tabs();
    expect(await t.page.start('s1', undefined, { url_pattern: PATTERN })).toMatchObject({ pending: true, backend: 'page' });
    expect(t.page.hasPending('s1')).toBe(true);
    await t.page.attachPending('s1', 7); // about:blank: nothing to arm yet
    expect(t.page.hasPending('s1')).toBe(false);

    const first = fakePage({ [TIMELINE]: { body: '{"doc":1}' } });
    installPageCapture(first.win);
    t.pages.set(7, first.win);
    await (await first.win.fetch(TIMELINE)).text(); // before the commit event: held, then kept
    t.page.onDocument(7, 0);
    await tick();
    t.page.onBeforeNavigate(7, 0);
    await tick(); // the page being left lives until the next one commits

    const second = fakePage({ [TIMELINE + '&n=2']: { body: '{"doc":2}' } });
    installPageCapture(second.win);
    t.pages.set(7, second.win);
    t.page.onDocument(7, 0);
    await tick();
    await (await second.win.fetch(TIMELINE + '&n=2')).text();

    const read = await t.page.read('s1');
    expect(read.responses.map((r) => [r.seq, r.json])).toEqual([[1, { doc: 1 }], [2, { doc: 2 }]]);
    expect(read.detached).toBeNull();
    expect(await t.page.stop('s1')).toBe(true);
    await expect(t.page.read('s1')).rejects.toMatchObject({ code: 'CAPTURE_NOT_STARTED' });
    expect(t.execs).not.toContain('');
  });
});

function cdpHarness(bodies: Record<string, string>) {
  const log: string[] = [];
  const deps: CaptureDeps = {
    attach: async (tabId) => { log.push(`attach:${tabId}`); },
    detach: async (tabId) => { log.push(`detach:${tabId}`); },
    send: async (_tabId, method, params) => (method === 'Network.getResponseBody' ? { body: bodies[String(params?.requestId)] ?? '' } : {}),
    hold: () => {},
    release: async () => true,
  };
  return { cdp: new NetworkCapture(deps), log };
}

describe('capture router', () => {
  const batches = [
    [TIMELINE, '{"page":1}', 'Fetch'],
    [TIMELINE + '&cursor=2', '{"page":2}', 'XHR'],
    [TIMELINE, '{"page":1}', 'Fetch'],
    ['https://x.com/i/api/graphql/q2/UserByScreenName?v=1', '{"u":1}', 'Fetch'],
  ] as const;

  it('returns the same batches from the page backend as from the debugger backend (A1), without attaching', async () => {
    const t = tabs();
    const h = cdpHarness(Object.fromEntries(batches.map(([, body], i) => [`r${i}`, body])));
    const router = new CaptureRouter(h.cdp, t.page);

    // Debugger backend, on request (A3).
    await router.start('cdp', 7, { url_pattern: PATTERN, methods: ['GET'], backend: 'cdp' });
    batches.forEach(([url, , type], i) => {
      h.cdp.onEvent({ tabId: 7 }, 'Network.requestWillBeSent', { requestId: `r${i}`, request: { url, method: 'GET' }, type });
      h.cdp.onEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: `r${i}`, response: { status: 200, mimeType: 'application/json' } });
      h.cdp.onEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: `r${i}` });
    });
    const viaCdp = await router.read('cdp');
    expect(h.log).toEqual(['attach:7']);

    // Page backend, the default.
    const p = fakePage(Object.fromEntries(batches.map(([url, body]) => [url, { body }])));
    installPageCapture(p.win);
    t.pages.set(8, p.win);
    await router.start('page', 8, { url_pattern: PATTERN, methods: ['GET'] });
    for (const [url, , type] of batches) {
      if (type === 'XHR') await xhrGet(p.win, url);
      else await (await p.win.fetch(url)).text();
    }
    const viaPage = await router.read('page');
    expect(h.log).toEqual(['attach:7']);

    expect(viaPage).toEqual(viaCdp);
    expect(viaPage.responses.map((r) => r.json)).toEqual([{ page: 1 }, { page: 2 }]);
    expect(viaPage.duplicates).toBe(1);

    await router.stop('cdp');
    expect(h.log).toEqual(['attach:7', 'detach:7']);
    expect(await router.start('page', undefined, { stop: true })).toEqual({ stopped: true, session_id: 'page' });
  });

  it('rejects an unknown backend', async () => {
    const t = tabs();
    const router = new CaptureRouter(cdpHarness({}).cdp, t.page);
    await expect(router.start('s', 1, { url_pattern: 'x', backend: 'webrequest' })).rejects.toMatchObject({ code: 'CAPTURE_SPEC_INVALID' });
    await expect(router.read('s')).rejects.toMatchObject({ code: 'CAPTURE_NOT_STARTED' });
  });
});
