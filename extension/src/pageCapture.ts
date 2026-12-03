// The page-world half of capture_responses (backend "page", the default): no debugger, so no
// "started debugging this browser" banner. pageBridge installs it at document_start in the
// page's own world. It wraps fetch and XMLHttpRequest so it sees each response the page's app
// downloads, and keeps a clone of the bodies a running capture wants. It never issues a request
// (backend docs/plans/browser-fleet/design.md, section 11 ruling 7) and the page sees exactly
// what it would without it: the same promise, the same values, the same errors.
//
// The extension drives it with chrome.scripting.executeScript in this world (pageCaptureBackend):
// `arm` on each document the capture's tab commits, `take` to collect what was kept, `disarm`.
// Until a document is armed it holds the fetch/XHR responses of its first seconds unread, so a
// response that lands before the arm call reaches the page is not lost.

import { parseCaptureSpec, ResponseKeeper, noDrops, type CaptureSpec, type Config, type Dropped, type KeptBody } from './networkCapture';

export const PAGE_CAPTURE_KEY = 'rzn.pageCapture';
/** Where an arm call that reached the document before pageBridge did waits for it. */
export const PAGE_CAPTURE_EARLY_ARM_KEY = 'rzn.pageCapture.earlyArm';

/** How long a document holds responses for an arm call still on its way. */
export const EARLY_WINDOW_MS = 15_000;
const EARLY_AFTER_DOM_READY_MS = 5_000;
const EARLY_MAX = 200;
/** How long `take` waits for bodies still being read. */
const TAKE_GRACE_MS = 1_500;

export interface TakeResult {
  url: string;
  responses: KeptBody[];
  duplicates: number;
  dropped: Dropped;
}

export interface PageCaptureController {
  arm(captureId: string, spec: CaptureSpec, includeEarly: boolean): { armed: boolean; url: string };
  take(captureId: string): Promise<TakeResult | null>;
  disarm(captureId: string): boolean;
}

interface Seen {
  url: string;
  method: string;
  resourceType: 'Fetch' | 'XHR';
  status: number;
  mimeType: string;
  seq: number;
  /** Reads the body, at most `max` bytes; null when it is larger. */
  read(max: number): Promise<string | null>;
  /** Lets go of an unread body. */
  release(): void;
}

interface Armed {
  id: string;
  config: Config;
  keeper: ResponseKeeper;
  reads: Set<Promise<void>>;
}

function mimeOf(contentType: string | null): string {
  return String(contentType || '').split(';')[0].trim().toLowerCase();
}

async function readStream(stream: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!stream) return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > max) {
      reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

async function xhrText(xhr: XMLHttpRequest, max: number): Promise<string | null> {
  const type = xhr.responseType;
  let text: string;
  if (type === '' || type === 'text') text = xhr.responseText;
  else if (type === 'json') text = xhr.response == null ? '' : JSON.stringify(xhr.response);
  else if (type === 'arraybuffer') text = xhr.response ? new TextDecoder().decode(xhr.response as ArrayBuffer) : '';
  else if (type === 'blob') text = xhr.response ? await (xhr.response as Blob).text() : '';
  else throw new Error(`unreadable responseType ${type}`);
  return text.length > max ? null : text;
}

function wanted(config: Config, seen: Seen): boolean {
  return (
    config.pattern.test(seen.url) &&
    (!config.resourceTypes || config.resourceTypes.has(seen.resourceType.toUpperCase())) &&
    (!config.methods || config.methods.has(seen.method))
  );
}

function sameShape<T extends Function>(wrapper: T, original: Function): T {
  try {
    Object.defineProperty(wrapper, 'name', { value: original.name, configurable: true });
    Object.defineProperty(wrapper, 'length', { value: original.length, configurable: true });
  } catch {}
  return wrapper;
}

/** Installs the wrappers on `win` once; returns the controller the extension calls. */
export function installPageCapture(win: any, now: () => number = Date.now): PageCaptureController | null {
  const key = Symbol.for(PAGE_CAPTURE_KEY);
  if (win[key]) return win[key];
  const doc = win.document;
  let seq = 0;
  let armed: Armed | null = null;
  let early: Seen[] | null = [];
  const earlyUntil = now() + EARLY_WINDOW_MS;
  const closeEarly = () => {
    if (!early) return;
    for (const seen of early) seen.release();
    early = null;
  };
  const earlyOpen = () => {
    if (early && now() > earlyUntil) closeEarly();
    return early !== null;
  };
  const timer = win.setTimeout?.bind(win) ?? setTimeout;
  timer(closeEarly, EARLY_WINDOW_MS);
  try {
    doc?.addEventListener?.('DOMContentLoaded', () => timer(closeEarly, EARLY_AFTER_DOM_READY_MS), { once: true });
  } catch {}

  const keep = (state: Armed, seen: Seen) => {
    if (!wanted(state.config, seen)) {
      seen.release();
      return;
    }
    if (state.keeper.full()) {
      seen.release();
      state.keeper.dropped.over_budget++;
      return;
    }
    const read = seen
      .read(state.config.maxBodyBytes)
      .then(
        (text) => {
          if (armed !== state) return;
          if (text === null) state.keeper.dropped.too_large++;
          else
            state.keeper.add({
              seq: seen.seq,
              url: seen.url,
              method: seen.method,
              status: seen.status,
              mime_type: seen.mimeType,
              resource_type: seen.resourceType,
              text,
            });
        },
        () => {
          if (armed === state) state.keeper.dropped.failed++;
        },
      )
      .finally(() => state.reads.delete(read));
    state.reads.add(read);
  };

  /** A response's headers arrived (the debugger backend numbers responses at the same point). */
  const onResponse = (seen: Seen) => {
    if (armed) keep(armed, seen);
    else if (earlyOpen() && early!.length < EARLY_MAX) early!.push(seen);
    else seen.release();
  };
  const watching = () => armed !== null || earlyOpen();

  // fetch: the page gets back the very promise the browser's fetch returned. A clone is taken
  // in a reaction registered before the page's own, so the page's body is never touched.
  const nativeFetch = win.fetch;
  if (typeof nativeFetch === 'function') {
    const fetch = function (this: any, input: any, init?: any) {
      const result = nativeFetch.apply(this, arguments as any);
      if (!watching()) return result;
      let method = 'GET';
      try {
        method = String(init?.method || (input && typeof input === 'object' && 'method' in input ? input.method : '') || 'GET').toUpperCase();
      } catch {}
      Promise.resolve(result).then(
        (response: Response) => {
          try {
            if (!watching()) return;
            const copy = response.clone();
            onResponse({
              url: String(response.url || ''),
              method,
              resourceType: 'Fetch',
              status: Number(response.status || 0),
              mimeType: mimeOf(response.headers.get('content-type')),
              seq: ++seq,
              read: (max) => readStream(copy.body, max),
              release: () => {
                copy.body?.cancel().catch(() => {});
              },
            });
          } catch {}
        },
        () => {},
      );
      return result;
    };
    win.fetch = sameShape(fetch, nativeFetch);
  }

  // XMLHttpRequest: open records the method and URL; send watches the request. The body is read
  // after loadend from the object the page already has; nothing about the request changes.
  const XHR = win.XMLHttpRequest;
  if (typeof XHR === 'function' && XHR.prototype) {
    const proto = XHR.prototype;
    const nativeOpen = proto.open;
    const nativeSend = proto.send;
    const listen = win.EventTarget?.prototype?.addEventListener;
    const opened = new WeakMap<object, { method: string; url: string }>();
    const open = function (this: any, method: any, url: any) {
      try {
        opened.set(this, { method: String(method || 'GET').toUpperCase(), url: String(url) });
      } catch {}
      return nativeOpen.apply(this, arguments as any);
    };
    const send = function (this: any) {
      try {
        const request = opened.get(this);
        if (request && listen && watching()) {
          const xhr = this as XMLHttpRequest;
          let seen: Seen | null = null;
          let settle: (ok: boolean) => void = () => {};
          const done = new Promise<boolean>((resolve) => (settle = resolve));
          listen.call(xhr, 'readystatechange', () => {
            if (xhr.readyState < 2 || seen) return;
            let url = request.url;
            try {
              url = xhr.responseURL || new URL(request.url, doc?.baseURI).href;
            } catch {}
            seen = {
              url,
              method: request.method,
              resourceType: 'XHR',
              status: Number(xhr.status || 0),
              mimeType: mimeOf(xhr.getResponseHeader('content-type')),
              seq: ++seq,
              read: async (max) => {
                if (!(await done)) throw new Error('request failed');
                return xhrText(xhr, max);
              },
              release: () => {},
            };
            onResponse(seen);
          });
          listen.call(xhr, 'loadend', () => settle(xhr.readyState === 4 && xhr.status !== 0));
        }
      } catch {}
      return nativeSend.apply(this, arguments as any);
    };
    proto.open = sameShape(open, nativeOpen);
    proto.send = sameShape(send, nativeSend);
  }

  const controller: PageCaptureController = {
    arm(captureId, spec, includeEarly) {
      const url = String(win.location?.href || '');
      if (armed?.id === captureId) return { armed: true, url };
      const config = parseCaptureSpec(spec);
      const state: Armed = { id: captureId, config, keeper: new ResponseKeeper(config), reads: new Set() };
      armed = state;
      const held = early || [];
      early = null;
      for (const seen of held) {
        if (includeEarly) keep(state, seen);
        else seen.release();
      }
      return { armed: true, url };
    },
    async take(captureId) {
      const state = armed;
      if (!state || state.id !== captureId) return null;
      const deadline = new Promise((resolve) => timer(resolve, TAKE_GRACE_MS));
      if (state.reads.size) await Promise.race([Promise.all([...state.reads]), deadline]);
      const { keeper } = state;
      const result: TakeResult = {
        url: String(win.location?.href || ''),
        responses: keeper.kept,
        duplicates: keeper.duplicates,
        dropped: keeper.dropped,
      };
      // Hand over what was kept; the keeper still remembers what it saw, so nothing is kept twice.
      keeper.kept = [];
      keeper.duplicates = 0;
      keeper.dropped = noDrops();
      return result;
    },
    disarm(captureId) {
      if (!armed || armed.id !== captureId) return false;
      armed = null;
      return true;
    },
  };
  try {
    Object.defineProperty(win, key, { value: controller, configurable: false, enumerable: false, writable: false });
  } catch {
    return null;
  }
  // An arm call that ran before this script did left its arguments behind.
  const earlyKey = Symbol.for(PAGE_CAPTURE_EARLY_ARM_KEY);
  const pending = win[earlyKey];
  if (pending && typeof pending === 'object') {
    try {
      delete win[earlyKey];
      controller.arm(pending.captureId, pending.spec, true);
    } catch {}
  }
  return controller;
}
