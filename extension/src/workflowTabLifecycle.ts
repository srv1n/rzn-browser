import { isGoogleHost, sameSite } from './navigationReuse';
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
  /** Site-independent policy scopes the account to the browser profile and requester. */
  profileScoped?: true;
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
  /** The tab sits unselected in the user's window and closes with its run. Selecting it ends ownership,
   * so until then its edits and same-site navigations are the page's or the job's, never the user's. */
  readonly closeAfterRun?: boolean;
  /** Ownership of the tab ended, by takeover, hand-off or close. */
  released?(tabId: number): void;
  /** The run that opened the tab is over and does not own it any more. */
  ended?(tabId: number): void;
  create(url: string, job?: { source: string; site: string }): Promise<{ id?: number; windowId?: number }>;
  check(tabId: number, windowId: number, url: string, policy: WorkTabPolicy, token?: string): Promise<WorkTabPage | null>;
  clickHome?(tabId: number, windowId: number, page: WorkTabPage, policy: WorkTabPolicy, assertOwned: () => void, token?: string): Promise<(WorkTabPage & { homeClicked: boolean }) | null>;
  mark?(tabId: number, windowId: number, page: WorkTabPage, token: string, assertOwned: () => void): Promise<boolean>;
  setAutomatedInput?(id: number, page: WorkTabPage, token: string, active: boolean): Promise<boolean>;
  surface?(tabId: number, windowId: number, page: WorkTabPage, token: string, assertOwned: () => void): Promise<() => Promise<void>>;
  loadParked?(): Promise<unknown>;
  saveParked?(tabs: readonly ParkedWorkTab[]): Promise<void>;
  navigate(tabId: number, url: string): Promise<void>;
  wait(tabId: number, timeoutMs: number): Promise<void>;
  close(tabId: number): Promise<void>;
  /** Check browser ownership without waiting for the navigating document. */
  abortClose?(tabId: number, windowId: number, stillOwned: () => boolean): Promise<boolean>;
}

export interface ParkedWorkTab {
  id: number;
  windowId: number;
  url: string;
  documentId: string;
  token: string;
  key: string;
  parkedAt: number;
  account: string | null;
  policy: WorkTabPolicy;
}

export const OWNED_TAB_IDLE_MS = 5 * 60_000;
export const MAX_IDLE_OWNED_TABS = 3;

type OwnedTab = {
  /** Why the job lost this tab, for the error the run reports. */
  lost?: string;
  /** The address that took the tab from the job. */
  leftFor?: string;
  id: number;
  windowId: number;
  expectedUrl: string;
  transitioning: boolean;
  page?: WorkTabPage;
  owner?: ManagedRun;
  parkedAt?: number;
  token?: string;
  policy: WorkTabPolicy;
  closing?: Promise<CloseWorkflowTabResult>;
  captureRevoked?: Set<() => void>;
  pageNavigation?: { expiresAt: number; observed: boolean; committed?: { url: string; documentId: string } };
};
type ManagedRun = {
  key?: string;
  scope: OwnedWorkTabScope;
  tab?: OwnedTab;
  members: Set<OwnedTab>;
  targets: Set<OwnedTab>;
  creating: Set<Promise<void>>;
  unidentifiedCreation?: boolean;
  finishing?: Promise<void>;
  aborting?: Promise<boolean>;
  closed: boolean;
  started: boolean;
  isCancelled: () => boolean;
};

export class WorkTabError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** How long a page in a closeAfterRun tab may keep moving before the run gives up on it. */
const UNSETTLED_PAGE_MS = 10_000;
const OPENED_PAGE_MS = 20_000;

function tabUnavailable(why?: string) {
  return new WorkTabError('WORK_TAB_UNAVAILABLE', `The owned tab is closed, changed, or no longer available${why ? ` (${why})` : ''}.`);
}

/** Google's bot check and its cookie choice are pages of their own, on another origin than the job's. */
function lostTab(tab: OwnedTab): WorkTabError {
  const left = tab.leftFor && URL.canParse(tab.leftFor) ? new URL(tab.leftFor) : null;
  if (left && isGoogleHost(left.hostname) && /^\/sorry(\/|$)/.test(left.pathname)) {
    return new WorkTabError('SITE_CHALLENGE', `site_challenge: the site sent the page to its bot check at ${left.hostname}/sorry; solve it by hand first`);
  }
  if (left && left.hostname.startsWith('consent.') && (sameSite(tab.leftFor!, tab.policy.site) || isGoogleHost(left.hostname))) {
    return new WorkTabError('CONSENT_REQUIRED', `consent_required: the site sent the page to ${left.hostname} for a cookie choice; make it once by hand`);
  }
  return tabUnavailable(tab.lost);
}

/** A step cut off by the site's own bot check or cookie choice fails in its own words: name the cause. */
export function nameLostTab<T extends { success?: boolean } | undefined>(result: T, guard?: { assertCurrent(): void }): T {
  if (!guard || result?.success !== false) return result;
  try { guard.assertCurrent(); } catch (error) {
    if (error instanceof WorkTabError && (error.code === 'SITE_CHALLENGE' || error.code === 'CONSENT_REQUIRED')) {
      return { ...result, error_code: error.code, error_msg: error.message };
    }
  }
  return result;
}

function homeUnverified() {
  return new WorkTabError('WORK_TAB_HOME_UNVERIFIED', 'The reviewed Home link or destination could not be verified.');
}

function canonicalUrl(url: string, exactOrigin: string) {
  try {
    const target = new URL(url);
    if ((target.protocol !== 'https:' && target.protocol !== 'http:') || target.origin !== exactOrigin || target.username || target.password || target.hash) return null;
    return target.href;
  } catch {
    return null;
  }
}

export function defaultWorkTabPolicy(exactOrigin: string): WorkTabPolicy {
  if (!canonicalUrl(exactOrigin, exactOrigin)) {
    throw new WorkTabError('WORK_TAB_TARGET_NOT_APPROVED', 'The work tab requires an exact HTTP(S) origin.');
  }
  return {
    site: exactOrigin, startPath: '^/', readySelector: 'body', accountSelector: ':not(*)',
    guestSelector: ':not(*)', accountPath: '^$', blockedSelector: ':not(*)', profileScoped: true,
    challengeSelector: 'form#challenge-form, #cf-challenge-running, iframe[src^="https://challenges.cloudflare.com/"]',
  };
}

function approvedWorkStart(url: string, policy: WorkTabPolicy): string {
  const allowed = canonicalUrl(url, policy.site);
  if (!allowed || !new RegExp(policy.startPath).test(new URL(allowed).pathname)) {
    throw new WorkTabError('WORK_TAB_TARGET_NOT_APPROVED', 'Navigation is outside the reviewed work-tab start.');
  }
  return allowed;
}

export { listingWorkTabPolicy } from 'virtual:rzn-work-tab-policies';

/** Owns only tabs it created or re-verified from a clean parked record. */
export class OwnedWorkflowTabs {
  private readonly creating = new Set<Set<number>>();
  private readonly creatingWindows = new Set<Set<number>>();
  private readonly runs = new Map<string, ManagedRun>();
  private readonly tabs = new Map<number, OwnedTab>();
  /** Reuse is scoped to source, requester, account and policy. The pinned demo also scopes by revision. */
  private readonly parked = new Map<string, OwnedTab>();
  private restoring?: { tabs: Set<number>; windows: Set<number> };
  private restored?: Promise<void>;
  private writes = Promise.resolve();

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
      ? JSON.stringify([scope.source, scope.requesterId, scope.account, scope.policy.site,
        scope.policy.profileScoped ? null : scope.workflowHash, scope.policy])
      : undefined;
    if (this.runs.has(sessionId)) throw tabUnavailable();
    this.runs.set(sessionId, {
      key, scope, members: new Set(), targets: new Set(), creating: new Set(),
      closed: false, started: false, isCancelled,
    });
  }

  /** A job or the idle pool holds this tab. */
  owns(tabId: number): boolean {
    return this.tabs.has(tabId);
  }

  relinquish(tabId: number, why?: string, leftFor?: string): void {
    // Chrome can report activation before tabs.create resolves with the new ID.
    for (const events of this.creating) events.add(tabId);
    this.restoring?.tabs.add(tabId);
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.tabs.delete(tabId);
    tab.lost = why;
    tab.leftFor = leftFor;
    tab.owner?.members.delete(tab);
    this.browser.released?.(tabId);
    this.revokeCapture(tab);
    for (const [key, parked] of this.parked) {
      if (parked !== tab) continue;
      this.parked.delete(key);
      void this.persist().catch(() => {});
    }
  }

  relinquishWindow(windowId: number): void {
    for (const windows of this.creatingWindows) windows.add(windowId);
    this.restoring?.windows.add(windowId);
    for (const tab of this.tabs.values()) if (tab.windowId === windowId) this.relinquish(tab.id);
  }

  selectionChanged(windowId: number, selectedId: number): void {
    for (const tab of this.tabs.values()) if (tab.windowId === windowId && tab.id !== selectedId) this.relinquish(tab.id);
  }

  /** Called for main-frame commits, address changes, and document replacement. */
  addressChanged(tabId: number, url: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) this.restoring?.tabs.add(tabId);
    if (!tab || tab.expectedUrl === url || this.redirected(tab, url)) return;
    const navigation = this.pageNavigation(tab, url);
    if (navigation) navigation.observed = true;
    else this.relinquish(tabId, 'its address changed outside the job', url);
  }

  navigationStarted(tabId: number, url: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) this.restoring?.tabs.add(tabId);
    if (!tab || (tab.transitioning && tab.expectedUrl === url) || this.redirected(tab, url)) return;
    const navigation = this.pageNavigation(tab, url);
    if (navigation) {
      navigation.observed = true;
      navigation.committed = undefined;
    } else this.relinquish(tabId, 'a navigation outside the job started', url);
  }

  documentCommitted(tabId: number, url: string, documentId: string | undefined): void {
    const tab = this.tabs.get(tabId);
    if (!tab) this.restoring?.tabs.add(tabId);
    if (!tab || (tab.expectedUrl === url && (tab.transitioning || tab.page?.documentId === documentId)) || this.redirected(tab, url)) return;
    const navigation = this.pageNavigation(tab, url);
    if (navigation && documentId) {
      navigation.observed = true;
      navigation.committed = { url, documentId };
    } else this.relinquish(tabId, 'a page the job did not open replaced its page', url);
  }

  /** A site may redirect while the job's own navigation settles: follow it within the origin. */
  private redirected(tab: OwnedTab, url: string): boolean {
    const target = this.browser.closeAfterRun && tab.transitioning && tab.owner && canonicalUrl(url, tab.policy.site);
    if (!target) return false;
    tab.expectedUrl = target;
    return true;
  }

  private pageNavigation(tab: OwnedTab, url: string): OwnedTab['pageNavigation'] {
    const run = tab.owner;
    const navigation = tab.pageNavigation ??= this.browser.closeAfterRun && tab.token
      ? { observed: false, expiresAt: Infinity } : undefined;
    if (!navigation || !run || run.tab !== tab || run.closed || run.isCancelled() || tab.transitioning ||
        navigation.expiresAt <= this.now() || !canonicalUrl(url, tab.policy.site)) return;
    return navigation;
  }

  private assertRun(run: ManagedRun): void {
    if (run.closed || run.isCancelled()) {
      throw new WorkTabError('WORK_TAB_RUN_ENDED', 'The browser job no longer owns its slot.');
    }
  }

  private assertOwns(run: ManagedRun, tab: OwnedTab): void {
    this.assertRun(run);
    if (this.tabs.get(tab.id) !== tab || tab.owner !== run) throw lostTab(tab);
  }

  private revokeCapture(tab: OwnedTab): void {
    const handlers = tab.captureRevoked;
    tab.captureRevoked = undefined;
    for (const revoke of handlers ?? []) revoke();
  }

  /** Capture outlives a step's document guard, but may never outlive its tab ownership. */
  captureFence(sessionId: string, tabId: number, documentId: string) {
    const run = this.runs.get(sessionId);
    const tab = this.tabs.get(tabId);
    if (!run || !tab || tab.owner !== run || tab.page?.documentId !== documentId) throw tabUnavailable();
    this.assertOwns(run, tab);
    const origin = tab.policy.site;
    const current = () => this.tabs.get(tabId) === tab && tab.owner === run &&
      !run.closed && !run.isCancelled() && tab.policy.site === origin;
    return {
      current,
      documentId,
      permitsUrl: (url: string) => !!canonicalUrl(url, origin),
      allowsDocument: (url: string, newDocumentId: string) => current() &&
        !!canonicalUrl(url, origin) && (
          (tab.page?.documentId === newDocumentId && tab.page.url === url) ||
          (tab.transitioning && tab.expectedUrl === url) ||
          !!(tab.pageNavigation?.observed && this.pageNavigation(tab, url) &&
            (!tab.pageNavigation.committed || tab.pageNavigation.committed.documentId === newDocumentId))),
      onRevoke: (handler: () => void) => {
        if (!current()) {
          handler();
          return () => {};
        }
        const handlers = tab.captureRevoked ??= new Set();
        handlers.add(handler);
        return () => { handlers.delete(handler); };
      },
    };
  }

  private async check(tab: OwnedTab): Promise<WorkTabPage | null> {
    if (this.tabs.get(tab.id) !== tab) return null;
    const page = await this.browser.check(tab.id, tab.windowId, tab.expectedUrl, tab.policy, tab.transitioning ? undefined : tab.token).catch(() => null);
    return this.tabs.get(tab.id) === tab && page?.url === tab.expectedUrl ? page : null;
  }

  private verifyPage(page: WorkTabPage, run: ManagedRun, allowDirty = false): void {
    if (page.challenge) throw new WorkTabError('SITE_CHALLENGE', 'The site requires verification.');
    if (page.blocked || (page.url !== 'about:blank' && !run.scope.policy.profileScoped && page.account !== run.scope.account)) {
      throw new WorkTabError('WORK_TAB_ACCOUNT_UNVERIFIED', 'Verify the site account or clear the site access prompt before retrying.');
    }
    if (page.dirty && !allowDirty && !this.browser.closeAfterRun) throw new WorkTabError('WORK_TAB_DIRTY', 'The work tab contains edits and has been left untouched.');
  }

  private persist(): Promise<void> {
    if (!this.browser.saveParked) return Promise.resolve();
    const records: ParkedWorkTab[] = [];
    for (const [key, tab] of this.parked) {
      if (!tab.page || !tab.token || tab.parkedAt === undefined) continue;
      records.push({ id: tab.id, windowId: tab.windowId, url: tab.expectedUrl, documentId: tab.page.documentId,
        token: tab.token, account: tab.page.account, key, parkedAt: tab.parkedAt, policy: tab.policy });
    }
    const write = this.writes.then(() => this.browser.saveParked!(records));
    this.writes = write.catch(() => {});
    return write;
  }

  private async restoreParked(): Promise<void> {
    if (!this.browser.loadParked || !this.browser.saveParked || !this.browser.mark) return;
    const touched = { tabs: new Set<number>(), windows: new Set<number>() };
    this.restoring = touched;
    try {
      const stored = await this.browser.loadParked();
      if (!Array.isArray(stored)) return;
      for (const value of stored) {
        const row = value as Partial<ParkedWorkTab> | null;
        if (!row || !Number.isSafeInteger(row.id) || row.id! < 0 || !Number.isSafeInteger(row.windowId) ||
            row.windowId! < 0 || typeof row.url !== 'string' || typeof row.documentId !== 'string' || !row.documentId ||
            typeof row.token !== 'string' || !/^[a-f0-9-]{36}$/.test(row.token) || typeof row.key !== 'string' || !row.key ||
            typeof row.parkedAt !== 'number' || !Number.isFinite(row.parkedAt) || row.parkedAt > this.now() ||
            (row.account !== null && typeof row.account !== 'string') || typeof row.policy?.site !== 'string' ||
            canonicalUrl(row.url, row.policy.site) !== row.url || touched.tabs.has(row.id!) || touched.windows.has(row.windowId!)) continue;

        const { id, windowId, url, documentId, token, key, parkedAt, account, policy } = row as ParkedWorkTab;
        if (this.tabs.has(id) || this.parked.has(key)) continue;
        const page = await this.browser.check(id, windowId, url, policy, token).catch(() => null);
        if (!page || !page.ready || page.url !== url || page.documentId !== documentId || page.account !== account ||
            page.blocked || page.dirty || page.challenge || touched.tabs.has(id) || touched.windows.has(windowId)) continue;
        const tab: OwnedTab = { id, windowId, expectedUrl: url, transitioning: false, page, token, parkedAt, policy };
        this.tabs.set(id, tab);
        this.parked.set(key, tab);
      }
      await this.persist();
    } finally {
      this.restoring = undefined;
    }
  }

  private async ensureRestored(): Promise<void> {
    await (this.restored ??= this.restoreParked().catch(() => {}));
  }

  private async adopt(run: ManagedRun): Promise<OwnedTab | undefined> {
    if (!run.key) return;
    const tab = this.parked.get(run.key);
    if (!tab) return;
    // Remove the reference before yielding. A second session cannot claim it.
    this.parked.delete(run.key);
    try { await this.persist(); } catch {
      this.relinquish(tab.id);
      throw tabUnavailable();
    }
    const page = await this.check(tab);
    if (!page || !page.ready || !tab.page || page.documentId !== tab.page.documentId) {
      this.relinquish(tab.id);
      // Once a warm Home reset has claimed a parked tab, an inconclusive
      // check must not turn the same request into direct URL navigation.
      if (run.scope.policy.home) throw homeUnverified();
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
    run.members.add(tab);
    run.targets.add(tab);
    tab.owner = run;
    tab.parkedAt = undefined;
    return tab;
  }

  async navigate(sessionId: string, rawUrl: string, timeoutMs: number,
    beforeFirstNavigation?: (guard: Awaited<ReturnType<OwnedWorkflowTabs['current']>>) => Promise<void>) {
    const run = this.runs.get(sessionId);
    if (!run) throw tabUnavailable();
    const target = approvedWorkStart(rawUrl, run.scope.policy);
    if (beforeFirstNavigation) {
      const deadline = this.now() + timeoutMs;
      // Request capture must be attached before the site's first document.
      // A parked document may already have made those requests.
      if (!run.tab && !run.started) await this.openNewTab(sessionId, undefined, timeoutMs);
      if (run.tab?.expectedUrl !== 'about:blank') throw tabUnavailable();
      const guard = await this.current(sessionId);
      await beforeFirstNavigation(guard);
      guard.assertCurrent();
      timeoutMs = deadline - this.now();
      if (timeoutMs <= 0) throw tabUnavailable();
    }
    if (run.tab?.pageNavigation?.observed) {
      const deadline = this.now() + timeoutMs;
      await this.forWorkflowStep(sessionId, timeoutMs);
      timeoutMs = deadline - this.now();
      if (timeoutMs <= 0) throw tabUnavailable();
    }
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
        tab = await this.create(run, target, timeoutMs);
        run.tab = tab;
      }
      return { tabId: tab.id, url: target, reused, skipped: false };
    } catch (error) {
      if (tab && !run.closed && !run.isCancelled()) this.relinquish(tab.id);
      throw error;
    }
  }

  /** The caller already holds both site slots. Keep the same tab and verify
   * the old document before authorizing the exact new address. */
  async navigateAgent(sessionId: string, rawUrl: string, timeoutMs: number) {
    const run = this.runs.get(sessionId);
    const tab = run?.tab;
    const policy = defaultWorkTabPolicy(new URL(rawUrl).origin);
    const target = approvedWorkStart(rawUrl, policy);
    if (!run || !tab) throw tabUnavailable();
    if (policy.site === run.scope.policy.site) return this.navigate(sessionId, target, timeoutMs);
    const guard = await this.verifyCurrent(run, tab, false);
    guard.assertCurrent();
    this.revokeCapture(tab);
    tab.policy = policy;
    run.scope = { ...run.scope, system: undefined, policy };
    try {
      const page = await this.transition(run, tab, target, timeoutMs);
      return { tabId: tab.id, url: page.url, reused: false, skipped: false };
    } catch (error) {
      if (!run.closed && !run.isCancelled()) this.relinquish(tab.id);
      throw error;
    }
  }

  /** Drop only in-memory authority after the caller fenced and drained work.
   * A tab that could not be confirmed owned is left in the browser. */
  forgetAgent(sessionId: string): void {
    const run = this.runs.get(sessionId);
    if (!run) return;
    run.closed = true;
    for (const tab of run.members) this.relinquish(tab.id);
    this.runs.delete(sessionId);
  }

  private async create(run: ManagedRun, url: string, timeoutMs: number): Promise<OwnedTab> {
    this.assertRun(run);
    const events = new Set<number>();
    const windows = new Set<number>();
    this.creating.add(events);
    this.creatingWindows.add(windows);
    let identified!: () => void;
    const creating = new Promise<void>(resolve => { identified = resolve; });
    run.creating.add(creating);
    let tab: OwnedTab | undefined;
    try {
      const fresh = await this.browser.create(url, { source: run.scope.source, site: run.scope.policy.site });
      if (typeof fresh.id !== 'number' || typeof fresh.windowId !== 'number') throw tabUnavailable();
      tab = { id: fresh.id, windowId: fresh.windowId, expectedUrl: url, transitioning: true, owner: run, policy: run.scope.policy };
      run.targets.add(tab);
      // Register it even when cancellation raced creation. The abort path can
      // now close this exact tab, without letting the run start another step.
      if (events.has(fresh.id) || windows.has(fresh.windowId)) throw tabUnavailable();
      this.tabs.set(tab.id, tab);
      run.members.add(tab);
    } catch (error) {
      if (!tab) run.unidentifiedCreation = true;
      throw error;
    } finally {
      this.creating.delete(events);
      this.creatingWindows.delete(windows);
      run.creating.delete(creating);
      identified();
    }
    try {
      await this.settle(run, tab, timeoutMs);
    } catch (error) {
      // Keep our proof while cancellation closes a still-navigating tab.
      if (!run.closed && !run.isCancelled()) this.relinquish(tab.id);
      throw error;
    }
    return tab;
  }

  async openNewTab(sessionId: string, rawUrl: string | undefined, timeoutMs: number) {
    const run = this.runs.get(sessionId);
    if (!run) throw tabUnavailable();
    const target = rawUrl === undefined || rawUrl === '' || rawUrl === 'about:blank'
      ? 'about:blank' : approvedWorkStart(rawUrl, run.scope.policy);
    await this.ensureRestored();
    const tab = await this.create(run, target, timeoutMs);
    run.started = true;
    run.tab = tab;
    return { tabId: tab.id, url: target, reused: false, skipped: false };
  }

  async switchToTab(sessionId: string, tabId: number) {
    const run = this.runs.get(sessionId);
    const tab = this.tabs.get(tabId);
    if (!run || !tab || tab.owner !== run) throw new WorkTabError('WORK_TAB_TARGET_NOT_APPROVED', 'The job may only switch to one of its own tabs.');
    await this.verifyCurrent(run, tab);
    run.tab = tab;
    return { tabId, url: tab.expectedUrl };
  }

  async closeCurrentTab(sessionId: string, tabId?: number) {
    const run = this.runs.get(sessionId);
    const tab = tabId === undefined ? run?.tab : this.tabs.get(tabId);
    if (!run) throw tabUnavailable();
    if (!tab && tabId === undefined) return { closed: false, tabId: undefined };
    if (!tab || tab.owner !== run) throw new WorkTabError('WORK_TAB_TARGET_NOT_APPROVED', 'The job may only close one of its own tabs.');
    await this.verifyCurrent(run, tab, false);
    this.assertOwns(run, tab);
    this.relinquish(tab.id);
    if (run.tab === tab) {
      const remaining = [...run.members];
      run.tab = remaining[remaining.length - 1];
      if (!run.tab) run.started = false;
    }
    const result = await (tab.closing ??= closeExactWorkflowTab(tab.id, id => this.browser.close(id)));
    return { ...result, tabId: run.tab?.id };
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
    const clicked = await this.browser.clickHome?.(tab.id, tab.windowId, page, tab.policy, assertOwned, tab.token);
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
          await this.commitPage(run, tab, destination);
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
    tab.pageNavigation = undefined;
    tab.expectedUrl = url;
    tab.transitioning = true;
    await this.browser.navigate(tab.id, url);
    return await this.settle(run, tab, timeoutMs);
  }

  private async settle(run: ManagedRun, tab: OwnedTab, timeoutMs: number): Promise<WorkTabPage> {
    this.assertOwns(run, tab);
    await this.browser.wait(tab.id, timeoutMs);
    this.assertOwns(run, tab);
    // A redirect can land between the wait and the check; see `settling` in forWorkflowStep.
    const until = this.now() + (this.browser.closeAfterRun ? Math.min(UNSETTLED_PAGE_MS, timeoutMs) : 0);
    for (;;) {
      const page = await this.check(tab);
      this.assertOwns(run, tab);
      if (page) this.verifyPage(page, run);
      const committed = page && await this.commitPage(run, tab, page).then(() => true, error => {
        this.assertOwns(run, tab);
        if (this.now() >= until) throw error;
        return false;
      });
      if (page && committed) return page;
      if (this.now() >= until) throw tabUnavailable('the page it opened could not be verified');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  private async commitPage(run: ManagedRun, tab: OwnedTab, page: WorkTabPage, remainsCurrent = () => true, token = crypto.randomUUID() as string): Promise<void> {
    const assertOwned = () => {
      this.assertOwns(run, tab);
      if (!remainsCurrent()) throw tabUnavailable('its page moved again');
    };
    assertOwned();
    if (this.browser.mark && page.url !== 'about:blank') {
      if (!await this.browser.mark(tab.id, tab.windowId, page, token, assertOwned)) throw tabUnavailable('its new page could not be marked');
      assertOwned();
      tab.token = token;
    }
    tab.page = page;
    tab.transitioning = false;
  }

  /** Rebind a browser-driven navigation only after a main-frame commit and
   * fresh proof in the same tab, window and origin. The old token must have
   * survived; a URL change alone never grants access to a new document. */
  async forWorkflowStep(sessionId: string, timeoutMs: number, options: {
    mayNavigate?: boolean;
    matchesUrl?: (url: string) => boolean;
  } = {}): Promise<{ tabId: number; documentId: string; url: string; assertCurrent: () => void }> {
    const run = this.runs.get(sessionId);
    const tab = run?.tab;
    if (!run || !tab) throw tabUnavailable();
    // A page the previous step opened may load longer than a quick step, such as a scroll, is given.
    const deadline = this.now() + (this.browser.closeAfterRun && tab.pageNavigation?.observed ? Math.max(timeoutMs, OPENED_PAGE_MS) : timeoutMs);
    // The page of a tab that closes with its run may move again (a redirect, history.replaceState)
    // between a check and Chrome's event for it. One failed check there proves nothing: look again
    // for a few seconds. A tab the user took has left `tabs` and still fails at once.
    let unsettledSince: number | undefined;
    const attempted: string[] = [];
    const settling = async () => {
      if (!this.browser.closeAfterRun) return false;
      unsettledSince ??= this.now();
      if (this.now() - unsettledSince >= UNSETTLED_PAGE_MS || this.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 100));
      return true;
    };
    try {
      while (this.now() < deadline) {
        this.assertOwns(run, tab);
        const navigation = tab.pageNavigation;
        if (navigation && (navigation.observed || options.matchesUrl) && navigation.expiresAt > this.now()) {
          navigation.expiresAt = Math.max(navigation.expiresAt, deadline);
        }
        if (navigation?.observed) {
          if (navigation.expiresAt <= this.now()) throw tabUnavailable('its navigation took too long');
          const committed = navigation.committed;
          if (committed) {
            await this.browser.wait(tab.id, Math.max(1, deadline - this.now()));
            this.assertOwns(run, tab);
            const markIsCurrent = () => tab.pageNavigation === navigation && navigation.committed === committed && this.now() < deadline;
            if (!markIsCurrent()) continue;
            // Unlike extension-initiated cross-document navigation, this
            // same-origin handoff must see the prior sessionStorage token.
            let page: WorkTabPage | null = null;
            for (const token of [tab.token, ...attempted]) {
              page ??= await this.browser.check(tab.id, tab.windowId, committed.url, tab.policy, token).catch(() => null);
              this.assertOwns(run, tab);
            }
            if (!markIsCurrent()) continue;
            if (!page || page.url !== committed.url || page.documentId !== committed.documentId) {
              if (await settling()) continue;
              throw tabUnavailable('the new page could not be verified');
            }
            // The same in-flight form remains editable after history.pushState.
            // Never carry that allowance across a document boundary.
            this.verifyPage(page, run, !!tab.token && tab.page?.documentId === page.documentId);
            if (tab.page?.documentId === page.documentId) tab.page = page;
            else {
              // The page can move while it is marked too. Look again, for the mark that may have gone
              // through before the move as well as for the one the page carried.
              const token = crypto.randomUUID();
              const moved = await this.commitPage(run, tab, page, markIsCurrent, token).then(() => null, error => error);
              if (moved) {
                this.assertOwns(run, tab);
                attempted.push(token);
                if (await settling()) continue;
                throw moved;
              }
            }
            tab.expectedUrl = page.url;
            tab.pageNavigation = undefined;
            continue;
          }
        } else {
          const page = await this.check(tab);
          this.assertOwns(run, tab);
          if (tab.pageNavigation?.observed) continue;
          if (!page || page.documentId !== tab.page?.documentId) {
            if (await settling()) continue;
            throw tabUnavailable('its page could not be verified');
          }
          this.verifyPage(page, run, !!tab.token);
          if (!options.matchesUrl || options.matchesUrl(page.url)) {
            if (options.mayNavigate && tab.token) tab.pageNavigation = { observed: false, expiresAt: this.browser.closeAfterRun ? Infinity : deadline };
            const pinned = tab.page;
            const assertCurrent = () => {
              this.assertOwns(run, tab);
              if (run.tab !== tab || tab.page !== pinned) throw tabUnavailable();
            };
            return { tabId: tab.id, documentId: page.documentId, url: page.url, assertCurrent };
          }
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(0, deadline - this.now()))));
      }
      if (tab.pageNavigation?.observed) throw tabUnavailable('the page it opened did not finish loading');
      throw new WorkTabError('WAIT_NAVIGATION_ERROR', 'The owned tab did not reach the expected URL before the deadline.');
    } catch (error) {
      if (error instanceof WorkTabError && error.code === 'WAIT_NAVIGATION_ERROR') throw error;
      if (!run.closed && !run.isCancelled()) this.relinquish(tab.id);
      throw error instanceof WorkTabError ? error : tabUnavailable(error instanceof Error ? error.message : undefined);
    }
  }

  // CDP dispatches trusted input even in a background window. Keep Chrome's
  // focus and selection listeners active throughout; suppress only the document
  // input heuristic for this command, never beyond the current document.
  async withAutomatedInput<T>(sessionId: string, execute: () => Promise<T>): Promise<T> {
    const run = this.runs.get(sessionId);
    const tab = run?.tab;
    if (!run || !tab || !tab.page || !tab.token || !this.browser.setAutomatedInput) throw tabUnavailable();
    const { id, page, token } = tab;
    this.assertOwns(run, tab);
    if (!await this.browser.setAutomatedInput(id, page, token, true)) throw tabUnavailable();
    try {
      this.assertOwns(run, tab);
      return await execute();
    } finally {
      if (!await this.browser.setAutomatedInput(id, page, token, false).catch(() => false)) {
        this.relinquish(id);
      }
    }
  }

  async current(sessionId: string): Promise<{ tabId: number; documentId: string; assertCurrent: () => void }> {
    const run = this.runs.get(sessionId);
    if (!run?.tab) throw tabUnavailable();
    const tab = run.tab;
    const guard = await this.verifyCurrent(run, tab);
    const assertCurrent = () => {
      guard.assertCurrent();
      if (run.tab !== tab) throw tabUnavailable();
    };
    assertCurrent();
    return { ...guard, assertCurrent };
  }

  private async verifyCurrent(run: ManagedRun, tab: OwnedTab, allowDirty = !!tab.token): Promise<{ tabId: number; documentId: string; assertCurrent: () => void }> {
    const assertCurrent = () => this.assertOwns(run, tab);
    assertCurrent();
    const page = await this.check(tab);
    assertCurrent();
    try {
      if (!page || page.documentId !== tab.page?.documentId) throw tabUnavailable();
      this.verifyPage(page, run, allowDirty);
    } catch (error) {
      this.relinquish(tab.id);
      throw error;
    }
    return { tabId: tab.id, documentId: page!.documentId, assertCurrent };
  }

  async withUserIntervention<T>(sessionId: string, handle: (guard: Awaited<ReturnType<OwnedWorkflowTabs['current']>>) => Promise<T>): Promise<T> {
    const run = this.runs.get(sessionId);
    const tab = run?.tab;
    if (!run || !tab) throw tabUnavailable();
    const guard = await this.current(sessionId);
    if (guard.tabId !== tab.id) throw tabUnavailable();
    if (!this.browser.surface || !tab.token || !tab.page) {
      throw new WorkTabError('WORK_TAB_INTERVENTION_UNAVAILABLE', 'The owned work window could not be brought forward.');
    }
    const restore = await this.browser.surface(tab.id, tab.windowId, tab.page, tab.token, guard.assertCurrent);
    let result: T;
    try {
      guard.assertCurrent();
      result = await handle(guard);
    } finally {
      await restore();
    }
    await this.verifyCurrent(run, tab);
    return result;
  }

  /** Fence immediately; resolve true only when every known tab is gone. */
  abort(sessionId: string): Promise<boolean> {
    const run = this.runs.get(sessionId);
    if (!run) return Promise.resolve(true);
    if (run.aborting) return run.aborting;
    run.closed = true;
    for (const tab of run.members) this.revokeCapture(tab);
    const aborting = (async () => {
      // A browser create already sent to Chrome may still produce a site tab.
      // Do not free the slot until its callback identifies the target.
      await Promise.all(run.creating);
      const closed = await Promise.all([...run.targets].map(async tab => {
        try {
          if (tab.closing) { await tab.closing; return true; }
          const stillOwned = () => this.tabs.get(tab.id) === tab && tab.owner === run;
          const result = await this.browser.abortClose?.(tab.id, tab.windowId, stillOwned);
          if (result && stillOwned()) this.relinquish(tab.id);
          return result === true;
        } catch { return false; }
      }));
      const confirmed = !run.unidentifiedCreation && closed.every(Boolean);
      if (confirmed && this.runs.get(sessionId) === run) this.runs.delete(sessionId);
      return confirmed;
    })().finally(() => { run.aborting = undefined; this.reportEnded(run); });
    run.aborting = aborting;
    return aborting;
  }

  async finish(sessionId: string, keepTab: boolean, handOff = false): Promise<void> {
    const run = this.runs.get(sessionId);
    if (!run) return;
    if (run.aborting && await run.aborting) return;
    if (run.isCancelled() && this.browser.abortClose) {
      // A normal runner close can race cancellation before the queue's grace
      // expires. It must not drop a tab whose pending creation is not known.
      await this.abort(sessionId);
      return;
    }
    if (run.finishing) return run.finishing;
    run.closed = true;
    for (const tab of run.members) this.revokeCapture(tab);
    run.finishing = this.finishRun(run, keepTab, handOff).finally(() => {
      if (!run.aborting && this.runs.get(sessionId) === run) this.runs.delete(sessionId);
      this.reportEnded(run);
    });
    return run.finishing;
  }

  /** `run.closed` is set: nothing the run still asks for reaches a tab. */
  private reportEnded(run: ManagedRun): void {
    for (const tab of run.targets) if (this.tabs.get(tab.id) !== tab) this.browser.ended?.(tab.id);
  }

  private async finishRun(run: ManagedRun, keepTab: boolean, handOff: boolean): Promise<void> {
    const tab = run.tab;
    for (const sibling of run.members) if (sibling !== tab && !run.aborting) await this.cleanup(sibling);
    if (run.aborting || !tab || this.tabs.get(tab.id) !== tab) return;
    if (handOff && !run.isCancelled()) { this.relinquish(tab.id); return; }
    const page = await this.check(tab);
    if (run.aborting) return;
    if (!page || !tab.page || page.documentId !== tab.page.documentId || (page.dirty && !this.browser.closeAfterRun) ||
        page.challenge || page.blocked || (!run.scope.policy.profileScoped && page.url !== 'about:blank' && page.account !== run.scope.account)) {
      this.relinquish(tab.id);
      return;
    }
    if (!this.browser.closeAfterRun && keepTab && page.ready && page.url !== 'about:blank' && run.key && !run.isCancelled()) {
      const previous = this.parked.get(run.key);
      tab.parkedAt = this.now();
      tab.owner = undefined;
      this.parked.set(run.key, tab);
      if (previous && previous !== tab) await this.cleanup(previous);
      if (this.tabs.get(tab.id) !== tab) return;
      try { await this.persist(); } catch { await this.cleanup(tab); return; }
      await this.sweep();
    } else {
      await this.cleanup(tab);
    }
  }

  private async cleanup(tab: OwnedTab): Promise<void> {
    const page = await this.check(tab);
    if (this.tabs.get(tab.id) !== tab) return;
    this.relinquish(tab.id);
    if (!page || !tab.page || page.documentId !== tab.page.documentId || (page.dirty && !this.browser.closeAfterRun) ||
        page.challenge || page.blocked || page.account !== tab.page.account) return;
    await (tab.closing ??= closeExactWorkflowTab(tab.id, id => this.browser.close(id))).catch(() => undefined);
  }

  async sweep(): Promise<void> {
    await this.ensureRestored();
    const idle = [...this.parked.entries()].sort((a, b) => a[1].parkedAt! - b[1].parkedAt!);
    let changed = false;
    while (idle.length) {
      const [key, tab] = idle[0];
      if (idle.length <= this.maxIdleTabs && this.now() - tab.parkedAt! < this.idleMs) break;
      idle.shift();
      if (this.parked.get(key) !== tab) continue;
      // Synchronously claim the item for deletion so no session can adopt it
      // during the asynchronous document and form check.
      this.parked.delete(key);
      changed = true;
      await this.cleanup(tab);
    }
    if (changed) await this.persist();
  }
}
