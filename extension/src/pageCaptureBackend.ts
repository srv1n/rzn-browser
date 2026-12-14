// The extension's half of the page capture backend (see pageCapture.ts), and the router that
// sends each capture_responses step to the page backend (default) or, with `backend: "cdp"`, to
// the debugger backend (networkCapture.ts). Both return the same CaptureRead shape.
//
// The page half lives in one document. The tab's later documents are armed as they commit, and
// what a document kept is collected before it is left, so a capture spans navigations as the
// debugger one does. The bodies come back through chrome.scripting.executeScript in the page's
// world, the route script steps already use; nothing here issues a request.

import {
  captureError,
  noDrops,
  parseCaptureSpec,
  ResponseKeeper,
  type CaptureRead,
  type CaptureFence,
  type CaptureSpec,
  type Dropped,
  type NetworkCapture,
} from './networkCapture';
import { PAGE_CAPTURE_EARLY_ARM_KEY, PAGE_CAPTURE_KEY, type TakeResult } from './pageCapture';

export interface PageCaptureDeps {
  /** Runs `func(...args)` in the main world of the tab's top frame; its (awaited) result. */
  exec<T>(tabId: number, func: (...args: any[]) => T | Promise<T>, args: unknown[],
    documentId?: string, current?: () => boolean): Promise<T | undefined>;
}

interface PageSession {
  id: string;
  spec: CaptureSpec;
  keeper: ResponseKeeper;
  tabId?: number;
  documentId?: string;
  fence?: CaptureFence;
  unsubscribe?: () => void;
  /** Collections run one at a time, in order. */
  chain: Promise<void>;
  seq: number;
}

// These three run in the page (serialized by chrome.scripting): self-contained, no imports.
function armInPage(key: string, earlyKey: string, captureId: string, spec: CaptureSpec, includeEarly: boolean) {
  const controller = (window as any)[Symbol.for(key)];
  if (controller) return controller.arm(captureId, spec, includeEarly);
  // pageBridge has not run in this document yet; it arms itself from this when it does.
  (window as any)[Symbol.for(earlyKey)] = { captureId, spec };
  return { armed: false, url: String(location.href) };
}

function takeInPage(key: string, captureId: string) {
  const controller = (window as any)[Symbol.for(key)];
  return controller ? controller.take(captureId) : null;
}

function disarmInPage(key: string, earlyKey: string, captureId: string) {
  const pending = Symbol.for(earlyKey);
  if ((window as any)[pending]?.captureId === captureId) delete (window as any)[pending];
  const controller = (window as any)[Symbol.for(key)];
  return controller ? controller.disarm(captureId) : false;
}

let captureCounter = 0;

export class PageCapture {
  private sessions = new Map<string, PageSession>();

  constructor(private readonly deps: PageCaptureDeps) {}

  hasPending(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return !!session && session.tabId === undefined;
  }

  async start(sessionId: string, tabId: number | undefined, spec: CaptureSpec, fence?: CaptureFence): Promise<Record<string, unknown>> {
    const config = parseCaptureSpec(spec);
    await this.stop(sessionId);
    if (fence && (tabId === undefined || !fence.current())) throw captureError('CAPTURE_TARGET_LOST', 'The work tab is no longer owned.');
    const session: PageSession = {
      id: `${sessionId}:${Date.now().toString(36)}:${++captureCounter}`,
      spec: { ...spec, backend: undefined },
      keeper: new ResponseKeeper(config),
      chain: Promise.resolve(),
      seq: 0,
      fence,
      documentId: fence?.documentId,
    };
    this.sessions.set(sessionId, session);
    if (fence) session.unsubscribe = fence.onRevoke(() => { void this.stop(sessionId).catch(() => {}); });
    if (tabId !== undefined) {
      session.tabId = tabId;
      // The page already open keeps what it receives from now on, as the debugger would.
      await this.arm(session, false);
    }
    if (fence && !fence.current()) throw captureError('CAPTURE_TARGET_LOST', 'The work tab is no longer owned.');
    return { capturing: tabId !== undefined, pending: tabId === undefined, tab_id: tabId ?? null, url_pattern: config.urlPattern, backend: 'page' };
  }

  async attachPending(sessionId: string, tabId: number): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.tabId !== undefined) return;
    session.tabId = tabId;
    await this.arm(session, true);
  }

  async stop(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    session.unsubscribe?.();
    if (session.tabId !== undefined) {
      // This only removes our old hook from the exact document we armed.
      await this.deps.exec(session.tabId, disarmInPage, [PAGE_CAPTURE_KEY, PAGE_CAPTURE_EARLY_ARM_KEY, session.id],
        session.documentId).catch(() => undefined);
    }
    return true;
  }

  async read(sessionId: string): Promise<CaptureRead> {
    const session = this.sessions.get(sessionId);
    if (!session || (session.fence && !session.fence.current())) {
      throw captureError(
        'CAPTURE_NOT_STARTED',
        'no response capture is running for this session; add a capture_responses step before the page opens',
      );
    }
    await this.collect(session);
    if (session.fence && !session.fence.current()) throw captureError('CAPTURE_TARGET_LOST', 'The work tab is no longer owned.');
    return {
      url_pattern: session.keeper.config.urlPattern,
      responses: session.keeper.responses(),
      duplicates: session.keeper.duplicates,
      dropped: { ...session.keeper.dropped },
      detached: null,
    };
  }

  /** webNavigation.onBeforeNavigate: collect from the document about to be left. */
  onBeforeNavigate(tabId: number, frameId: number): void {
    if (frameId !== 0) return;
    for (const session of this.sessionsForTab(tabId)) void this.collect(session);
  }

  /** webNavigation.onCommitted / onDOMContentLoaded: arm the tab's new document (idempotent). */
  onDocument(tabId: number, frameId: number, url?: string, documentId?: string): void {
    if (frameId !== 0) return;
    for (const session of this.sessionsForTab(tabId)) {
      if (session.fence) {
        if (!url || !documentId || !session.fence.allowsDocument(url, documentId)) continue;
        session.documentId = documentId;
      }
      void this.arm(session, true).catch(() => {});
    }
  }

  private sessionsForTab(tabId: number): PageSession[] {
    return [...this.sessions.values()].filter((s) => s.tabId === tabId);
  }

  private active(session: PageSession): boolean {
    return (!session.fence || session.fence.current()) && [...this.sessions.values()].includes(session);
  }

  private async arm(session: PageSession, includeEarly: boolean): Promise<void> {
    if (session.tabId === undefined || !this.active(session)) return;
    const documentId = session.documentId;
    // A tab still on about:blank or a browser page has no page world to arm; its next document is.
    await this.deps
      .exec(session.tabId, armInPage, [PAGE_CAPTURE_KEY, PAGE_CAPTURE_EARLY_ARM_KEY, session.id, session.spec, includeEarly],
        documentId, session.fence ? () => this.active(session) && session.documentId === documentId : undefined)
      .catch(() => undefined);
  }

  private collect(session: PageSession): Promise<void> {
    const documentId = session.documentId;
    const run = session.chain.then(async () => {
      if (session.tabId === undefined || !this.active(session)) return;
      const taken = (await this.deps
        .exec(session.tabId, takeInPage, [PAGE_CAPTURE_KEY, session.id], documentId, session.fence ? () => this.active(session) : undefined)
        .catch(() => undefined)) as TakeResult | null | undefined;
      if (!taken || !this.active(session)) return;
      const { keeper } = session;
      keeper.duplicates += Number(taken.duplicates) || 0;
      addDrops(keeper.dropped, taken.dropped);
      // Numbered again across documents: a later document's responses come after.
      for (const body of [...(taken.responses || [])].sort((a, b) => a.seq - b.seq)) {
        keeper.add({ ...body, seq: ++session.seq });
      }
    });
    session.chain = run.catch(() => {});
    return session.chain;
  }
}

function addDrops(into: Dropped, from: Partial<Dropped> | undefined): void {
  for (const key of Object.keys(noDrops()) as (keyof Dropped)[]) into[key] += Number(from?.[key]) || 0;
}

type Backend = 'page' | 'cdp';

/** What background.ts calls `networkCapture`: one capture per session, on the backend its step chose. */
export class CaptureRouter {
  private backends = new Map<string, Backend>();

  constructor(private readonly cdp: NetworkCapture, private readonly page: PageCapture) {}

  private pick(sessionId: string) {
    return this.backends.get(sessionId) === 'cdp' ? this.cdp : this.page;
  }

  hasPending(sessionId: string): boolean {
    return this.pick(sessionId).hasPending(sessionId);
  }

  async start(sessionId: string, tabId: number | undefined, spec: CaptureSpec, fence?: CaptureFence): Promise<Record<string, unknown>> {
    if (spec.stop === true) {
      const stopped = await this.stop(sessionId);
      return { stopped, session_id: sessionId };
    }
    const backend = spec.backend === undefined || spec.backend === null || spec.backend === '' ? 'page' : spec.backend;
    if (backend !== 'page' && backend !== 'cdp') {
      throw captureError('CAPTURE_SPEC_INVALID', 'backend must be "page" (default) or "cdp"');
    }
    await this.stop(sessionId);
    this.backends.set(sessionId, backend);
    try {
      return await this.pick(sessionId).start(sessionId, tabId, spec, fence);
    } catch (error) {
      this.backends.delete(sessionId);
      throw error;
    }
  }

  attachPending(sessionId: string, tabId: number): Promise<void> {
    return this.pick(sessionId).attachPending(sessionId, tabId);
  }

  async stop(sessionId: string): Promise<boolean> {
    const backend = this.pick(sessionId);
    this.backends.delete(sessionId);
    return backend.stop(sessionId);
  }

  read(sessionId: string): Promise<CaptureRead> {
    return this.pick(sessionId).read(sessionId);
  }
}
