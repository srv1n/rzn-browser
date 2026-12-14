import { isHomeDestination, packagedHomePolicy, parseHomePolicy, type HomePolicy } from './runner/homePolicy';

export interface CloseWorkflowTabResult {
  closed: boolean;
  alreadyMissing: boolean;
}

export function isAlreadyMissingTabError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('No tab with id') ||
    message.includes('No tab') ||
    message.includes('The tab was closed')
  );
}

export function exactTabMissingError(tabId: number, error: unknown): Error {
  if (!isAlreadyMissingTabError(error)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const missing = new Error(`Exact tab target ${tabId} is missing.`);
  (missing as Error & { code?: string }).code = 'TAB_MISSING';
  return missing;
}

export function isExactTabMissingError(error: unknown): error is Error & { code: 'TAB_MISSING' } {
  return typeof error === 'object' && error !== null && (error as any).code === 'TAB_MISSING';
}

// A step that may start before the tab exists (capture_responses) uses the session's
// tab only while Chrome still has it. A gone exact tab ref fails closed as TAB_MISSING
// (the CLI site queue then reruns on a fresh tab); a gone session tab returns undefined
// so the step waits for the tab navigate_to_url opens.
export async function liveTabOrDefer(
  tabId: number | undefined,
  exactTabRef: boolean,
  get: (tabId: number) => Promise<unknown>,
): Promise<number | undefined> {
  if (tabId === undefined) return undefined;
  try {
    await get(tabId);
    return tabId;
  } catch (error) {
    if (!isAlreadyMissingTabError(error)) throw error;
    if (exactTabRef) throw exactTabMissingError(tabId, error);
    return undefined;
  }
}

// `remove` deliberately receives the caller's tab ID rather than looking up an
// active tab. A terminal cleanup can therefore be idempotent without ever
// changing its target when the original tab has already disappeared.
export async function closeExactWorkflowTab(
  tabId: number,
  remove: (tabId: number) => Promise<void>,
): Promise<CloseWorkflowTabResult> {
  try {
    await remove(tabId);
    return { closed: true, alreadyMissing: false };
  } catch (error) {
    if (isAlreadyMissingTabError(error)) {
      return { closed: false, alreadyMissing: true };
    }
    throw error;
  }
}

export interface WorkTabPolicy {
  site: string;
  startPath: string;
  readySelector: string;
  accountSelector: string;
  guestSelector: string;
  accountPath: string;
  challengeSelector: string;
  blockedSelector: string;
  home?: HomePolicy;
}

export interface OwnedWorkTabScope {
  system?: string;
  source: 'local' | 'fleet';
  requesterId?: string;
  account: string;
  workflowHash: string;
  policy: WorkTabPolicy;
}

export interface WorkTabPage {
  url: string;
  documentId: string;
  account: string | null;
  dirty: boolean;
  challenge?: boolean;
  blocked: boolean;
  homeReady: boolean;
  ready: boolean;
}

export interface OwnedTabBrowser {
  create(url: string): Promise<{ id?: number; windowId?: number }>;
  check(tabId: number, windowId: number, url: string, policy: WorkTabPolicy): Promise<WorkTabPage | null>;
  clickHome?(tabId: number, windowId: number, page: WorkTabPage, policy: WorkTabPolicy, assertOwned: () => void): Promise<(WorkTabPage & { homeClicked: boolean }) | null>;
  navigate(tabId: number, url: string): Promise<void>;
  wait(tabId: number, timeoutMs: number): Promise<void>;
  close(tabId: number): Promise<void>;
}

export const OWNED_TAB_IDLE_MS = 5 * 60_000;
export const MAX_IDLE_OWNED_TABS = 3;

type OwnedTab = {
  id: number;
  windowId: number;
  expectedUrl: string;
  transitioning: boolean;
  page?: WorkTabPage;
  owner?: ManagedRun;
  parkedAt?: number;
  policy: WorkTabPolicy;
};
type ManagedRun = {
  key?: string;
  scope: OwnedWorkTabScope;
  tab?: OwnedTab;
  closed: boolean;
  started: boolean;
  isCancelled: () => boolean;
};

export class WorkTabError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function tabUnavailable() {
  return new WorkTabError('WORK_TAB_UNAVAILABLE', 'The owned tab is closed, changed, or no longer available.');
}

function homeUnverified() {
  return new WorkTabError('WORK_TAB_HOME_UNVERIFIED', 'The reviewed Home link or destination could not be verified.');
}

function canonicalUrl(url: string, exactOrigin: string) {
  try {
    const target = new URL(url);
    if (target.origin !== exactOrigin || target.username || target.password || target.hash) return null;
    return target.href;
  } catch {
    return null;
  }
}

function approvedWorkStart(url: string, policy: WorkTabPolicy): string {
  const allowed = canonicalUrl(url, policy.site);
  if (!allowed || !new RegExp(policy.startPath).test(new URL(allowed).pathname)) {
    throw new WorkTabError('WORK_TAB_TARGET_NOT_APPROVED', 'Navigation is outside the reviewed work-tab start.');
  }
  return allowed;
}

export { default as listingWorkTabPolicy } from '../../workflows/reddit/policies/listing-work-tab.json';

/** Owns only tabs created by this registry, for this running worker. A restart
 * discards authority: a new worker never attaches to or closes an old tab ID. */
export class OwnedWorkflowTabs {
  private readonly creating = new Set<Set<number>>();
  private readonly runs = new Map<string, ManagedRun>();
  private readonly tabs = new Map<number, OwnedTab>();
  /** Scope includes source, authenticated requester, site account, site and reviewed bytes. */
  private readonly parked = new Map<string, OwnedTab>();

  constructor(
    private readonly browser: OwnedTabBrowser,
    private readonly now = Date.now,
    private readonly idleMs = OWNED_TAB_IDLE_MS,
    private readonly maxIdleTabs = MAX_IDLE_OWNED_TABS,
  ) {}

  open(sessionId: string, scope: OwnedWorkTabScope, isCancelled: () => boolean): void {
    const home = scope.policy.home === undefined
      ? packagedHomePolicy(scope.system, scope.policy.site)
      : parseHomePolicy(scope.policy.home, scope.policy.site);
    if (home) scope = { ...scope, policy: { ...scope.policy, home } };
    const key = scope.requesterId && scope.account
      ? JSON.stringify([scope.source, scope.requesterId, scope.account, scope.policy.site, scope.workflowHash, home])
      : undefined;
    this.runs.set(sessionId, { key, scope, closed: false, started: false, isCancelled });
  }

  relinquish(tabId: number): void {
    // Chrome can report activation before tabs.create resolves with the new ID.
    for (const events of this.creating) events.add(tabId);
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.tabs.delete(tabId);
    for (const [key, parked] of this.parked) if (parked === tab) this.parked.delete(key);
  }

  /** Called for main-frame commits, address changes, and document replacement. */
  addressChanged(tabId: number, url: string): void {
    const tab = this.tabs.get(tabId);
    if (tab && tab.expectedUrl !== url) this.relinquish(tabId);
  }

  navigationStarted(tabId: number, url: string): void {
    const tab = this.tabs.get(tabId);
    if (tab && (!tab.transitioning || tab.expectedUrl !== url)) this.relinquish(tabId);
  }

  documentCommitted(tabId: number, url: string, documentId: string | undefined): void {
    const tab = this.tabs.get(tabId);
    if (tab && (tab.expectedUrl !== url || (!tab.transitioning && tab.page?.documentId !== documentId))) {
      this.relinquish(tabId);
    }
  }

  private assertRun(run: ManagedRun): void {
    if (run.closed || run.isCancelled()) {
      throw new WorkTabError('WORK_TAB_RUN_ENDED', 'The browser job no longer owns its slot.');
    }
  }

  private assertOwns(run: ManagedRun, tab: OwnedTab): void {
    this.assertRun(run);
    if (this.tabs.get(tab.id) !== tab || tab.owner !== run) throw tabUnavailable();
  }

  private async check(tab: OwnedTab): Promise<WorkTabPage | null> {
    if (this.tabs.get(tab.id) !== tab) return null;
    const page = await this.browser.check(tab.id, tab.windowId, tab.expectedUrl, tab.policy).catch(() => null);
    return this.tabs.get(tab.id) === tab && page?.url === tab.expectedUrl ? page : null;
  }

  private verifyPage(page: WorkTabPage, run: ManagedRun): void {
    if (page.challenge) throw new WorkTabError('SITE_CHALLENGE', 'The site requires verification.');
    if (page.blocked || page.account !== run.scope.account) {
      throw new WorkTabError('WORK_TAB_ACCOUNT_UNVERIFIED', 'Verify the site account or clear the site access prompt before retrying.');
    }
    if (page.dirty) throw new WorkTabError('WORK_TAB_DIRTY', 'The work tab contains edits and has been left untouched.');
  }

  private async adopt(run: ManagedRun): Promise<OwnedTab | undefined> {
    if (!run.key) return;
    const tab = this.parked.get(run.key);
    if (!tab) return;
    // Remove the reference before yielding. A second session cannot claim it.
    this.parked.delete(run.key);
    const page = await this.check(tab);
    if (!page || !page.ready || !tab.page || page.documentId !== tab.page.documentId) {
      this.relinquish(tab.id);
      return;
    }
    try {
      this.assertRun(run);
      this.verifyPage(page, run);
    } catch (error) {
      this.relinquish(tab.id);
      throw error;
    }
    run.tab = tab;
    tab.owner = run;
    tab.parkedAt = undefined;
    return tab;
  }

  async navigate(sessionId: string, rawUrl: string, timeoutMs: number) {
    const run = this.runs.get(sessionId);
    if (!run) throw tabUnavailable();
    const target = approvedWorkStart(rawUrl, run.scope.policy);
    this.assertRun(run);
    let tab = run.tab;
    const reusable = !run.started;
    run.started = true;
    try {
      if (reusable) {
        await this.sweep();
        this.assertRun(run);
        tab = await this.adopt(run);
      }
      if (tab) {
        this.assertOwns(run, tab);
        const page = await this.check(tab);
        this.assertOwns(run, tab);
        if (!page || page.documentId !== tab.page?.documentId) throw tabUnavailable();
        this.verifyPage(page, run);
        if (page.url === target) return { tabId: tab.id, url: target, reused: true, skipped: true };

        const home = run.scope.policy.home;
        if (reusable && home) {
          const deadline = Date.now() + timeoutMs;
          await this.transitionHome(run, tab, page, home, deadline);
          if (isHomeDestination(target, home)) return { tabId: tab.id, url: target, reused: true, skipped: false };
          timeoutMs = deadline - Date.now();
          if (timeoutMs <= 0) throw homeUnverified();
        }
      } else if (!reusable) {
        throw tabUnavailable();
      }

      const reused = reusable && tab !== undefined;
      if (tab) {
        await this.transition(run, tab, target, timeoutMs);
      } else {
        this.assertRun(run);
        const events = new Set<number>();
        this.creating.add(events);
        let fresh;
        try {
          fresh = await this.browser.create(target);
        } finally {
          this.creating.delete(events);
        }
        if (typeof fresh.id === 'number' && events.has(fresh.id)) throw tabUnavailable();
        this.assertRun(run);
        if (typeof fresh.id !== 'number' || typeof fresh.windowId !== 'number') throw tabUnavailable();
        tab = { id: fresh.id, windowId: fresh.windowId, expectedUrl: target, transitioning: true, owner: run, policy: run.scope.policy };
        this.tabs.set(tab.id, tab);
        run.tab = tab;
        await this.settle(run, tab, timeoutMs);
      }
      return { tabId: tab.id, url: target, reused, skipped: false };
    } catch (error) {
      if (tab) this.relinquish(tab.id);
      throw error;
    }
  }

  private async transitionHome(run: ManagedRun, tab: OwnedTab, page: WorkTabPage, home: HomePolicy, deadline: number): Promise<void> {
    const assertOwned = () => {
      this.assertOwns(run, tab);
      if (Date.now() >= deadline) throw homeUnverified();
    };
    assertOwned();
    if (isHomeDestination(page.url, home)) {
      if (!page.homeReady) throw homeUnverified();
      return;
    }

    tab.expectedUrl = home.url;
    tab.transitioning = true;
    const clicked = await this.browser.clickHome?.(tab.id, tab.windowId, page, tab.policy, assertOwned);
    assertOwned();
    if (!clicked || clicked.url !== page.url || clicked.documentId !== page.documentId) throw homeUnverified();
    this.verifyPage(clicked, run);
    if (!clicked.homeClicked) throw homeUnverified();

    // The old tab can still report complete immediately after a click; wait
    // for Home's own URL and marker, including same-document navigation.
    while (Date.now() < deadline) {
      const destination = await this.check(tab);
      assertOwned();
      if (destination && isHomeDestination(destination.url, home)) {
        this.verifyPage(destination, run);
        if (destination.homeReady) {
          tab.page = destination;
          tab.transitioning = false;
          return;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
    }
    throw homeUnverified();
  }

  private async transition(run: ManagedRun, tab: OwnedTab, url: string, timeoutMs: number): Promise<WorkTabPage> {
    this.assertOwns(run, tab);
    tab.expectedUrl = url;
    tab.transitioning = true;
    await this.browser.navigate(tab.id, url);
    return await this.settle(run, tab, timeoutMs);
  }

  private async settle(run: ManagedRun, tab: OwnedTab, timeoutMs: number): Promise<WorkTabPage> {
    this.assertOwns(run, tab);
    await this.browser.wait(tab.id, timeoutMs);
    this.assertOwns(run, tab);
    const page = await this.check(tab);
    this.assertOwns(run, tab);
    if (!page) throw tabUnavailable();
    this.verifyPage(page, run);
    tab.page = page;
    tab.transitioning = false;
    return page;
  }

  async current(sessionId: string): Promise<{ tabId: number; documentId: string; assertCurrent: () => void }> {
    const run = this.runs.get(sessionId);
    if (!run?.tab) throw tabUnavailable();
    const tab = run.tab;
    const assertCurrent = () => this.assertOwns(run, tab);
    assertCurrent();
    const page = await this.check(tab);
    assertCurrent();
    try {
      if (!page || page.documentId !== tab.page?.documentId) throw tabUnavailable();
      this.verifyPage(page, run);
    } catch (error) {
      this.relinquish(tab.id);
      throw error;
    }
    return { tabId: tab.id, documentId: page!.documentId, assertCurrent };
  }

  async finish(sessionId: string, keepTab: boolean): Promise<void> {
    const run = this.runs.get(sessionId);
    if (!run) return;
    run.closed = true;
    this.runs.delete(sessionId);
    const tab = run.tab;
    if (!tab || this.tabs.get(tab.id) !== tab) return;
    const page = await this.check(tab);
    if (!page || !tab.page || page.documentId !== tab.page.documentId || page.dirty ||
        page.challenge || page.blocked || page.account !== run.scope.account) {
      this.relinquish(tab.id);
      return;
    }
    if (keepTab && page.ready && run.key && !run.isCancelled()) {
      const previous = this.parked.get(run.key);
      if (previous && previous !== tab) await this.cleanup(previous);
      if (this.tabs.get(tab.id) !== tab) return;
      tab.parkedAt = this.now();
      tab.owner = undefined;
      this.parked.set(run.key, tab);
      await this.sweep();
    } else {
      await this.cleanup(tab);
    }
  }

  private async cleanup(tab: OwnedTab): Promise<void> {
    const page = await this.check(tab);
    if (this.tabs.get(tab.id) !== tab) return;
    this.relinquish(tab.id);
    if (!page || !tab.page || page.documentId !== tab.page.documentId || page.dirty ||
        page.challenge || page.blocked || page.account !== tab.page.account) return;
    await closeExactWorkflowTab(tab.id, id => this.browser.close(id)).catch(() => undefined);
  }

  async sweep(): Promise<void> {
    const idle = [...this.parked.entries()].sort((a, b) => a[1].parkedAt! - b[1].parkedAt!);
    while (idle.length) {
      const [key, tab] = idle[0];
      if (idle.length <= this.maxIdleTabs && this.now() - tab.parkedAt! < this.idleMs) break;
      idle.shift();
      if (this.parked.get(key) !== tab) continue;
      // Synchronously claim the item for deletion so no session can adopt it
      // during the asynchronous document and form check.
      this.parked.delete(key);
      await this.cleanup(tab);
    }
  }
}
