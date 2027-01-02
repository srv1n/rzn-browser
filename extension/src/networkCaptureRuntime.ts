// The extension's one response capture. capture_responses runs on the page backend by default
// (pageBridge keeps the bodies in the page; no debugger, no banner) and on the debugger backend
// when its step says `backend: "cdp"`; the debugger one shares this extension's attachment with
// the frame router (see FrameRouter.holdAttachment). Neither issues a request.
import { assertCommandAllowed, attachDebugger } from './cdp/attach';
import { frameRouter } from './cdp/frameRouter';
import { NetworkCapture } from './networkCapture';
import { CaptureRouter, PageCapture } from './pageCaptureBackend';

const cdpCapture = new NetworkCapture({
  attach: attachDebugger,
  detach: (tabId) => chrome.debugger.detach({ tabId }),
  send: async (tabId, method, params) => {
    const ready = assertCommandAllowed(tabId);
    if (ready) await ready;
    return chrome.debugger.sendCommand({ tabId }, method, params);
  },
  hold: (tabId) => frameRouter.holdAttachment(tabId),
  release: (tabId) => frameRouter.releaseAttachment(tabId),
});

const pageCapture = new PageCapture({
  exec: async (tabId, func, args, documentId, current) => {
    if (current) {
      const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
      if (!current() || !documentId || frame?.documentId !== documentId || frame.documentLifecycle !== 'active') return undefined;
    }
    const [first] = await chrome.scripting.executeScript({
      target: documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] },
      world: 'MAIN',
      injectImmediately: true,
      func: func as any,
      args: args as any[],
    });
    return first?.frameId === 0 && (!documentId || first.documentId === documentId) ? first.result as any : undefined;
  },
});

export const networkCapture = new CaptureRouter(cdpCapture, pageCapture);

if (typeof chrome !== 'undefined' && chrome.debugger?.onEvent?.addListener) {
  chrome.debugger.onEvent.addListener((source, method, params) => cdpCapture.onEvent(source as any, method, params));
  chrome.debugger.onDetach.addListener((source, reason) => cdpCapture.onDetach(source?.tabId, String(reason || '')));
}

if (typeof chrome !== 'undefined' && chrome.webNavigation?.onCommitted?.addListener) {
  chrome.webNavigation.onBeforeNavigate.addListener((d) => pageCapture.onBeforeNavigate(d.tabId, d.frameId));
  chrome.webNavigation.onCommitted.addListener((d) => pageCapture.onDocument(d.tabId, d.frameId, d.url, d.documentId));
  chrome.webNavigation.onDOMContentLoaded.addListener((d) => pageCapture.onDocument(d.tabId, d.frameId, d.url, d.documentId));
}
