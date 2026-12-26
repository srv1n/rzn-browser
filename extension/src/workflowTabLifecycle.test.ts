import { describe, expect, it } from 'vitest';
import { brokerStepFunction } from './runner';
import {
  closeExactWorkflowTab,
  exactTabMissingError,
  isExactTabMissingError,
  liveTabOrDefer, nameLostTab, WorkTabError,
  defaultWorkTabPolicy, listingWorkTabPolicy, OwnedWorkflowTabs,
  type OwnedTabBrowser, type OwnedWorkTabScope, type ParkedWorkTab, type WorkTabPage,
} from './workflowTabLifecycle';

describe('closeExactWorkflowTab', () => {
  it('removes only the supplied tab ID', async () => {
    const removed: number[] = [];
    const result = await closeExactWorkflowTab(42, async (tabId) => {
      removed.push(tabId);
    });

    expect(result).toEqual({ closed: true, alreadyMissing: false });
    expect(removed).toEqual([42]);
  });

  it('makes an already-missing exact tab an idempotent no-op', async () => {
    const result = await closeExactWorkflowTab(42, async () => {
      throw new Error('No tab with id: 42');
    });

    expect(result).toEqual({ closed: false, alreadyMissing: true });
  });

  it('preserves a missing exact tab as TAB_MISSING for caller fallback', () => {
    const error = exactTabMissingError(42, new Error('No tab with id: 42'));

    expect(isExactTabMissingError(error)).toBe(true);
    expect(error.message).toContain('42');
  });
});

describe('nameLostTab', () => {
  const cut = { success: false, error_code: 'EXEC_CONTEXT_DESTROYED', error_msg: 'EXEC_CONTEXT_DESTROYED: gone', kept: 1 };
  const lost = (code: string) => ({ assertCurrent() { throw new WorkTabError(code, 'why: ' + code); } });

  it.each(['SITE_CHALLENGE', 'CONSENT_REQUIRED'])('puts %s in place of what the cut-off step said', code => {
    expect(nameLostTab(cut, lost(code))).toEqual({ success: false, error_code: code, error_msg: 'why: ' + code, kept: 1 });
  });

  it('leaves every other result as it is', () => {
    const done = { success: true };
    expect(nameLostTab(cut, lost('WORK_TAB_UNAVAILABLE'))).toBe(cut);
    expect(nameLostTab(cut, { assertCurrent() {} })).toBe(cut);
    expect(nameLostTab(cut)).toBe(cut);
    expect(nameLostTab(done, lost('SITE_CHALLENGE'))).toBe(done);
  });
});

describe('liveTabOrDefer', () => {
  // Chrome's wording when a tab id outlived its tab (e.g. a parked tab after an extension reload).
  const gone = async () => {
    throw new Error('No tab with given id 639035019.');
  };

  it('keeps a live session tab', async () => {
    await expect(liveTabOrDefer(7, false, async () => ({}))).resolves.toBe(7);
  });

  it('defers to the navigation path when the session tab is gone', async () => {
    await expect(liveTabOrDefer(639035019, false, gone)).resolves.toBeUndefined();
  });

  it('reports a gone exact tab ref as TAB_MISSING so the runner opens a fresh tab', async () => {
    await expect(liveTabOrDefer(639035019, true, gone)).rejects.toMatchObject({ code: 'TAB_MISSING' });
  });

  it('waits for a tab when the session has none', async () => {
    await expect(liveTabOrDefer(undefined, true, gone)).resolves.toBeUndefined();
  });
});


const feed = 'https://old.reddit.com/r/alpha/top/';
const otherFeed = 'https://old.reddit.com/r/other/hot/';
const defaultScope: OwnedWorkTabScope = {
  source: 'local', requesterId: 'authenticated-operator', account: 'guest',
  workflowHash: 'reviewed-digest', policy: listingWorkTabPolicy,
};

function setup(takeOverDuringCreation = false, persistent = false, shared = false) {
  let now = 0;
  let tabId = 10;
  let documentId = 0;
  let homeReady = false;
  let homeLink = true;
  let homeArrival: string | undefined;
  const cleanPage = (url: string): WorkTabPage => ({
    url, documentId: String(++documentId), account: 'guest', dirty: false,
    blocked: false, ready: true, homeReady,
  });
  const pages = new Map([[1, cleanPage(feed)], [2, cleanPage(feed)]]);
  const created: number[] = [];
  const inspected: number[] = [];
  const closed: number[] = [];
  const navigated: string[] = [];
  const homeClicks: string[] = [];
  const ended: number[] = [];
  const tokens = new Map<number, string>();
  let onMark: ((id: number) => void) | undefined;
  const windows = new Map<number, number>();
  let stored: readonly ParkedWorkTab[] | undefined;
  const browser: OwnedTabBrowser = {
    closeAfterRun: shared,
    ended: id => { ended.push(id); },
    create: async url => {
      const id = tabId++;
      pages.set(id, cleanPage(url));
      windows.set(id, 1);
      created.push(id);
      if (takeOverDuringCreation) tabs.relinquish(id);
      return { id, windowId: 1 };
    },
    check: async (id, windowId, url, _policy, token) => {
      inspected.push(id);
      const page = pages.get(id);
      return page?.url === url && windows.get(id) === windowId && (!token || token === tokens.get(id)) ? { ...page } : null;
    },
    navigate: async (id, url) => {
      navigated.push(url);
      pages.set(id, cleanPage(url));
    },
    clickHome: async (id, _, page, policy, assertOwned) => {
      assertOwned();
      if (!homeLink || !policy.home) return { ...page, homeClicked: false };
      homeClicks.push(policy.home.url);
      const url = homeArrival ?? policy.home.url;
      pages.set(id, cleanPage(url));
      return { ...page, homeClicked: true };
    },
    wait: async () => {},
    close: async id => {
      closed.push(id);
      pages.delete(id);
    },
    ...(persistent && {
      mark: async (id, _, _page, token, assertOwned) => {
        assertOwned();
        tokens.set(id, token);
        onMark?.(id);
        assertOwned();
        return true;
      },
      loadParked: async () => structuredClone(stored),
      saveParked: async records => { stored = structuredClone(records); },
    }),
  };
  const worker = () => new OwnedWorkflowTabs(browser, () => now, 100, 2);
  let tabs = worker();

  function patch(id: number, state: Partial<WorkTabPage>) {
    pages.set(id, { ...pages.get(id)!, ...state });
  }

  async function visit(id: string, scope = defaultScope, url = feed) {
    tabs.open(id, scope, () => false);
    return await tabs.navigate(id, url, 50);
  }

  return { get tabs() { return tabs; }, pages, created, inspected, closed, ended, navigated, homeClicks, patch, visit, tokens, windows,
    onMark: (hook: typeof onMark) => { onMark = hook; }, restart: () => { tabs = worker(); }, stored: () => stored,
    elapsed: (ms: number) => { now += ms; }, readyHome: () => { homeReady = true; },
    removeHomeLink: () => { homeLink = false; }, redirectHome: (url: string) => { homeArrival = url; } };
}

describe('owned whole-job tab lifecycle', () => {
  it('never adopts a tab selected before creation returns', async () => {
    const f = setup(true);
    await expect(f.visit('selected')).rejects.toMatchObject({code: 'WORK_TAB_UNAVAILABLE'});
    expect(f.inspected).toEqual([]);
    expect(f.closed).toEqual([]);
  });

  it.each(['finish', 'abort'] as const)('a tab taken over is reported only after its run is over, by %s', async how => {
    const f = setup(false, false, true);
    await f.visit('job');
    f.tabs.relinquish(10, 'it was selected in its window');
    await expect(f.tabs.current('job')).rejects.toMatchObject({ code: 'WORK_TAB_UNAVAILABLE' });
    expect(f.ended, 'the job is still running').toEqual([]);
    await (how === 'finish' ? f.tabs.finish('job', false) : f.tabs.abort('job'));
    expect(f.ended).toEqual([10]);
    expect(f.closed).toEqual([]);
    await expect(f.tabs.current('job')).rejects.toMatchObject({ code: 'WORK_TAB_UNAVAILABLE' });
  });

  it('owned_warm_reuse_only: reuses a verified owned document, ignoring exact matching personal tabs', async () => {
    const f = setup();
    await expect(f.visit('cold')).resolves.toMatchObject({ tabId: 10, reused: false });
    await f.tabs.finish('cold', true);
    await expect(f.visit('warm')).resolves.toMatchObject({ tabId: 10, reused: true, skipped: true });
    await f.tabs.finish('warm', true);
    expect(f.created).toEqual([10]);
    expect(new Set(f.inspected)).toEqual(new Set([10]));
    expect(f.closed).toEqual([]);
    expect(f.navigated).toEqual([]);
  });

  it('accounts for source, requester, and workflow hash when claiming an otherwise matching tab', async () => {
    const f = setup();
    await f.visit('local');
    await f.tabs.finish('local', true);
    await expect(f.visit('fleet', { ...defaultScope, source: 'fleet' })).resolves.toMatchObject({ tabId: 11, reused: false });
    await f.tabs.finish('fleet', true);
    await expect(f.visit('other-requester', { ...defaultScope, requesterId: 'another-owner' })).resolves.toMatchObject({ tabId: 12, reused: false });
    await f.tabs.finish('other-requester', true);
    await expect(f.visit('other-digest', { ...defaultScope, workflowHash: 'different-digest' })).resolves.toMatchObject({ tabId: 13, reused: false });
  });

  it.each([
    ['changed site account', { account: 'another-account' }, 'WORK_TAB_ACCOUNT_UNVERIFIED'],
    ['draft', { dirty: true }, 'WORK_TAB_DIRTY'],
    ['challenge', { challenge: true }, 'SITE_CHALLENGE'],
    ['login', { blocked: true }, 'WORK_TAB_ACCOUNT_UNVERIFIED'],
  ] as const)('relinquish_on_takeover: preserves the tab on %s', async (_case, patch, errorCode) => {
    const f = setup();
    await f.visit('cold');
    await f.tabs.finish('cold', true);
    f.patch(10, patch);
    await expect(f.visit('warm')).rejects.toMatchObject({ code: errorCode });
    await f.tabs.finish('warm', false);
    expect(f.created).toEqual([10]);
    expect(f.closed).toEqual([]);
  });

  it.each(['takeover', 'closed', 'discarded', 'unexpected redirect', 'new document'] as const)('abandons %s and starts only a fresh owned tab', async reason => {
    const f = setup();
    await f.visit('cold');
    await f.tabs.finish('cold', true);
    if (reason === 'takeover' || reason === 'discarded') f.tabs.relinquish(10);
    if (reason === 'closed') f.pages.delete(10);
    if (reason === 'unexpected redirect') f.tabs.addressChanged(10, otherFeed);
    if (reason === 'new document') f.patch(10, { documentId: 'user-reload' });
    await expect(f.visit('warm')).resolves.toMatchObject({ tabId: 11, reused: false });
    expect(f.closed).toEqual([]);
  });

  it('fences a step and its cleanup when the user activates its active run tab', async () => {
    const f = setup();
    await f.visit('run');
    const guard = await f.tabs.current('run');
    f.tabs.relinquish(guard.tabId);
    expect(guard.assertCurrent).toThrow('no longer available');
    await expect(f.tabs.current('run')).rejects.toMatchObject({ code: 'WORK_TAB_UNAVAILABLE' });
    await f.tabs.finish('run', false);
    expect(f.closed).toEqual([]);
  });

  it('bounded_idle_tabs: expires only an owned verified tab and leaves a changed draft intact', async () => {
    const f = setup();
    for (let i = 1; i <= 3; i++) {
      await f.visit(`run-${i}`, { ...defaultScope, requesterId: `owner-${i}` });
      await f.tabs.finish(`run-${i}`, true);
      f.elapsed(1);
    }
    expect(f.closed).toEqual([10]);
    f.patch(11, { dirty: true });
    f.elapsed(100);
    await f.tabs.sweep();
    expect(f.closed).toEqual([10, 12]);
    expect([...f.pages.keys()]).toEqual([1, 2, 11]);
  });

  const homeScope = { ...defaultScope, system: 'reddit' };
  const home = 'https://old.reddit.com/';

  it('clicks the reviewed Home control on a warm claim with a different target', async () => {
    const f = setup();
    f.readyHome();
    await f.visit('cold', homeScope);
    await f.tabs.finish('cold', true);
    await expect(f.visit('warm', homeScope, otherFeed)).resolves.toMatchObject({ tabId: 10, reused: true });
    expect(f.created).toEqual([10]);
    expect(f.homeClicks).toEqual([home]);
    expect(f.navigated).toEqual([otherFeed]);
  });

  it('does not bypass a warm Home reset when the parked document changed during adoption', async () => {
    const f = setup();
    await f.visit('cold', homeScope);
    await f.tabs.finish('cold', true);
    f.patch(10, {documentId: 'replacement'});
    await expect(f.visit('warm', homeScope, otherFeed)).rejects.toMatchObject({code: 'WORK_TAB_HOME_UNVERIFIED'});
    expect(f.created).toEqual([10]);
    expect(f.navigated).toEqual([]);
    expect(f.homeClicks).toEqual([]);
    expect(f.closed).toEqual([]);
  });

  it.each(['missing control', 'missing ready marker', 'unexpected destination'])('stops on Home verification failure: %s', async failure => {
    const f = setup();
    if (failure === 'missing control') f.removeHomeLink();
    if (failure === 'unexpected destination') {
      f.readyHome();
      f.redirectHome(`${home}login/`);
    }
    await f.visit('cold', homeScope);
    await f.tabs.finish('cold', true);
    await expect(f.visit('warm', homeScope, otherFeed)).rejects.toMatchObject({ code: 'WORK_TAB_HOME_UNVERIFIED' });
    expect(f.created).toEqual([10]);
    expect(f.navigated).toEqual([]);
    expect(f.homeClicks).toEqual(failure === 'missing control' ? [] : [home]);
    expect(f.closed).toEqual([]);
  });

  it('keeps exact-page reuse even with Home, and direct navigation without a Home policy', async () => {
    const f = setup();
    f.removeHomeLink();
    await f.visit('cold-home', homeScope);
    await f.tabs.finish('cold-home', true);
    await expect(f.visit('same', homeScope)).resolves.toMatchObject({ tabId: 10, skipped: true });
    await f.visit('cold-default');
    await f.tabs.finish('cold-default', true);
    await expect(f.visit('warm-default', defaultScope, otherFeed)).resolves.toMatchObject({ tabId: 11, reused: true });
    expect(f.homeClicks).toEqual([]);
    expect(f.navigated).toEqual([otherFeed]);
  });

  it('default_tab_policy_any_site: reuses clean tabs across workflow hashes for five unconfigured sites', async () => {
    const f = setup(false, true);
    for (let i = 0; i < 5; i++) {
      const origin = `https://site-${i}.example`;
      const url = `${origin}/work`;
      const scope = { ...defaultScope, system: `site-${i}`, policy: defaultWorkTabPolicy(origin) };
      const cold = await f.visit(`cold-${i}`, scope, url);
      await f.tabs.finish(`cold-${i}`, true);
      await expect(f.visit(`warm-${i}`, { ...scope, workflowHash: 'other-workflow' }, url)).resolves.toMatchObject({ tabId: cold.tabId, reused: true });
      await f.tabs.finish(`warm-${i}`, true);
    }
    expect(f.created).toHaveLength(5);
    expect(f.stored()).toHaveLength(2);
    expect(f.closed).toEqual([10, 11, 12]);
  });

  it('re-adopts only a persisted parked tab with matching document and token', async () => {
    const f = setup(false, true);
    await f.visit('first');
    await f.tabs.finish('first', true);
    expect(f.stored()).toEqual([expect.objectContaining({ id: 10, windowId: 1, url: feed, token: f.tokens.get(10) })]);
    await f.visit('interrupted', { ...defaultScope, requesterId: 'different' });
    f.restart();
    await expect(f.visit('second')).resolves.toMatchObject({ tabId: 10, reused: true });
    expect(f.stored()).toEqual([]);
    expect(f.created).toEqual([10, 11]);
    expect(f.closed).toEqual([]);
    expect(f.pages.get(11)?.url).toBe(feed);
  });

  it.each(['token', 'address', 'document', 'window', 'draft'])('relinquishes rather than closing a recovered tab with changed %s', async reason => {
    const f = setup(false, true);
    await f.visit('first');
    await f.tabs.finish('first', true);
    if (reason === 'token') f.tokens.set(10, 'different-token');
    if (reason === 'address') f.patch(10, { url: otherFeed });
    if (reason === 'document') f.patch(10, { documentId: 'replacement' });
    if (reason === 'window') f.windows.set(10, 42);
    if (reason === 'draft') f.patch(10, { dirty: true });
    f.restart();
    await expect(f.visit('second')).resolves.toMatchObject({ tabId: 11, reused: false });
    expect(f.closed).toEqual([]);
    expect(f.pages.has(10)).toBe(true);
    expect(f.pages.get(1)?.url).toBe(feed);
  });

  it('scopes open, switch, and close to the job, and hands off an explicitly kept tab', async () => {
    const f = setup(false, true);
    await f.visit('job');
    await f.tabs.openNewTab('job', otherFeed, 50);
    await f.visit('other', { ...defaultScope, requesterId: 'different' });
    await expect(f.tabs.switchToTab('job', 12)).rejects.toMatchObject({ code: 'WORK_TAB_TARGET_NOT_APPROVED' });
    await expect(f.tabs.closeCurrentTab('job', 1)).rejects.toMatchObject({ code: 'WORK_TAB_TARGET_NOT_APPROVED' });
    await expect(f.tabs.switchToTab('job', 10)).resolves.toMatchObject({ tabId: 10 });
    await expect(f.tabs.closeCurrentTab('job')).resolves.toMatchObject({ closed: true, tabId: 11 });
    await f.tabs.finish('job', true, true);
    expect(f.closed).toEqual([10]);
    expect(f.stored()).toBeUndefined();
    expect(f.pages.has(11)).toBe(true);
  });

  it.each(['navigate_to_url', 'open_new_tab'])('arms capture in its own blank tab before the first %s', async type => {
    const f = setup(false, true);
    const start = 'https://x.com/home';
    const captures: number[] = [];
    const revoked: number[] = [];
    const runner = brokerStepFunction(async (message, _, guard) => {
      if (message.cmd === 'session_open') return { success: true, result: { session_id: 'run' } };
      expect(message.payload.step).toMatchObject({ type: 'capture_responses', url_pattern: '/search' });
      expect(message.payload.current_tab_id).toBe(guard!.tabId);
      expect(f.pages.get(guard!.tabId)?.url).toBe('about:blank');
      expect(f.navigated).toEqual([]);
      expect(guard!.capture?.current()).toBe(true);
      captures.push(guard!.tabId);
      guard!.capture!.onRevoke(() => revoked.push(guard!.tabId));
      return { success: true, result: { capturing: true, tab_id: guard!.tabId } };
    }, undefined, undefined, { tabs: f.tabs, requester: 'paired', source: 'local', site: 'x', workflowHash: 'h' });
    const step = (action: object, extra: object = {}) =>
      runner('browser.execute_step', { session_id: 'run', step: action, ...extra }, 100);
    await runner('browser.session_open', { origin: 'local', site: 'x' }, 100);
    await expect(step({ type: 'capture_responses', url_pattern: '/search' }, { current_tab_id: 1 }))
      .resolves.toMatchObject({ success: false, error_code: 'WORK_TAB_TARGET_NOT_APPROVED' });
    await expect(step({ type: 'capture_responses', url_pattern: '/search' }))
      .resolves.toMatchObject({ success: true, result: { pending: true, tab_id: null } });
    expect(f.created).toEqual([]);
    await expect(step({ type, url: start })).resolves.toMatchObject({ success: true, current_tab_id: 10 });
    expect(captures).toEqual([10]);
    expect(f.created).toEqual([10]);
    expect(f.navigated).toEqual([start]);
    f.tabs.relinquishWindow(1);
    expect(revoked).toEqual([10]);
    expect(f.pages.get(1)?.url).toBe(feed);
  });

  it('does not navigate after a failed capture attachment', async () => {
    const f = setup(false, true);
    const runner = brokerStepFunction(async (message, _, guard) => {
      if (message.cmd === 'session_open') return { success: true, result: { session_id: 'run' } };
      if (message.cmd === 'session_close') return { success: true };
      expect(guard!.tabId).toBe(10);
      return { success: false, error_code: 'CAPTURE_ATTACH_FAILED' };
    }, undefined, undefined, { tabs: f.tabs, requester: 'paired', source: 'local', site: 'x', workflowHash: 'h' });
    const step = (action: object) => runner('browser.execute_step', { session_id: 'run', step: action }, 100);
    await runner('browser.session_open', { origin: 'local', site: 'x' }, 100);
    await step({ type: 'capture_responses', url_pattern: '/search' });
    await expect(step({ type: 'navigate_to_url', url: 'https://x.com/home' }))
      .resolves.toMatchObject({ success: false, error_code: 'CAPTURE_ATTACH_FAILED' });
    expect(f.navigated).toEqual([]);
    await runner('browser.session_close', { session_id: 'run' }, 100);
    expect(f.closed).toEqual([10]);
  });

  it('runs a requires_existing_session job in its own tab, never the active one', async () => {
    const f = setup(false, true);
    const sent: any[] = [];
    const owned = { tabs: f.tabs, requester: 'paired', source: 'local' as const, site: 'linkedin', workflowHash: 'h' };
    const runner = brokerStepFunction(async (message, _, guard) => {
      if (message.cmd === 'session_open') return { success: true, result: { session_id: 'run' } };
      sent.push({ payload: message.payload, tabId: guard?.tabId });
      return { success: true, result: true };
    }, undefined, undefined, owned);
    // The runner marks every step of a requires_existing_session manifest with use_current_tab.
    const step = (action: object, extra: object = {}) =>
      runner('browser.execute_step', { session_id: 'run', step: action, use_current_tab: true, ...extra }, 100);
    await runner('browser.session_open', { origin: 'local', site: 'linkedin' }, 100);
    await expect(step({ type: 'navigate_to_url', url: feed })).resolves.toMatchObject({ success: true, current_tab_id: 10 });
    await expect(step({ type: 'execute_javascript', script: 'x' })).resolves.toMatchObject({ success: true });
    expect(sent).toEqual([expect.objectContaining({
      tabId: 10, payload: expect.objectContaining({ use_current_tab: false, current_tab_id: 10 }) })]);
    await expect(step({ type: 'execute_javascript', script: 'x', use_current_tab: true }))
      .resolves.toMatchObject({ success: false, error_code: 'WORK_TAB_TARGET_NOT_APPROVED' });
    expect(f.created).toEqual([10]);
    expect(f.pages.get(1)?.url).toBe(feed);

    const fresh = brokerStepFunction(async () => ({ success: true, result: { session_id: 'run' } }),
      undefined, undefined, { ...owned, tabs: setup(false, true).tabs });
    await fresh('browser.session_open', { origin: 'local', site: 'linkedin' }, 100);
    for (const extra of [{ tab_ref: 'rzn://browser/b/tab/1' }, { current_tab_id: 1 }, { tab_id: 1 }]) {
      await expect(fresh('browser.execute_step', { session_id: 'run', step: { type: 'navigate_to_url', url: feed }, ...extra }, 100))
        .resolves.toMatchObject({ success: false, error_code: 'WORK_TAB_TARGET_NOT_APPROVED' });
    }
  });

  it('waits for a same-origin redirect from a browser-state script, then pins the resulting document', async () => {
    const f = setup(false, true);
    const start = 'https://old.reddit.com/';
    const shortcut = 'https://old.reddit.com/comments/pin1/';
    const thread = 'https://old.reddit.com/r/alpha/comments/pin1/';
    const dispatched: string[] = [];
    const runner = brokerStepFunction(async (message, _, guard) => {
      if (message.cmd === 'session_open') return { success: true, result: { session_id: 'run' } };
      guard!.assertCurrent();
      dispatched.push(guard!.documentId);
      if (message.payload.step.script === 'navigate') {
        f.tabs.navigationStarted(10, shortcut);
        f.patch(10, { url: thread, documentId: 'canonical-thread' });
        f.tabs.documentCommitted(10, thread, 'canonical-thread');
        // The already issued action may respond, but only the next step can
        // request a new guard and use the newly verified document.
        guard!.assertCurrent();
      }
      return { success: true };
    }, undefined, undefined, { tabs: f.tabs, requester: 'paired', source: 'local', site: 'reddit', workflowHash: 'h' });
    const step = (action: object) => runner('browser.execute_step', { session_id: 'run', step: action }, 100);
    await runner('browser.session_open', { origin: 'local', site: 'reddit' }, 100);
    await step({ type: 'navigate_to_url', url: start });
    const oldDocument = f.pages.get(10)!.documentId;
    const oldToken = f.tokens.get(10);
    expect(await step({ type: 'execute_javascript', script: 'navigate', side_effects: ['browser_state'] })).toMatchObject({ success: true });
    expect(await step({ type: 'wait_for_navigation', url_pattern: '*old.reddit.com/r/*/comments/*' })).toEqual({
      success: true, result: { url: thread, url_pattern: '*old.reddit.com/r/*/comments/*' },
    });
    expect(await step({ type: 'wait_for_element', selector: 'main' })).toMatchObject({ success: true });
    expect(dispatched).toEqual([oldDocument, 'canonical-thread']);
    expect(f.tokens.get(10)).not.toBe(oldToken);
    expect(f.pages.get(1)?.url).toBe(feed);
  });

  // 23 Dec: linkedin/posts lost its tab when LinkedIn rewrote its address while the new page was marked.
  it('keeps a shared tab whose page moves again while it is marked', async () => {
    const f = setup(false, true, true);
    await f.visit('run');
    const moved = feed + '?sorted=new';
    f.tabs.navigationStarted(10, otherFeed);
    f.patch(10, { url: otherFeed, documentId: 'next' });
    f.tabs.documentCommitted(10, otherFeed, 'next');
    f.onMark(() => {
      f.onMark(undefined);
      f.patch(10, { url: moved });
      f.tabs.documentCommitted(10, moved, 'next');
    });
    await expect(f.tabs.forWorkflowStep('run', 1000)).resolves.toMatchObject({ tabId: 10, documentId: 'next', url: moved });

    f.tabs.navigationStarted(10, otherFeed);
    f.patch(10, { url: otherFeed, documentId: 'last' });
    f.tabs.documentCommitted(10, otherFeed, 'last');
    f.onMark(() => { f.tabs.relinquish(10, 'it was selected in its window'); });
    await expect(f.tabs.forWorkflowStep('run', 1000)).rejects.toThrow('it was selected in its window');
  });

  it('re-verifies a same-document history change after a write without replaying the write', async () => {
    const f = setup(false, true);
    const writes: number[] = [];
    const runner = brokerStepFunction(async (message, _, guard) => {
      if (message.cmd === 'session_open') return { success: true, result: { session_id: 'run' } };
      guard!.assertCurrent();
      if (message.payload.step.script === 'write') {
        writes.push(guard!.tabId);
        f.patch(guard!.tabId, { url: otherFeed, dirty: true });
        f.tabs.addressChanged(guard!.tabId, otherFeed);
        f.tabs.documentCommitted(guard!.tabId, otherFeed, guard!.documentId);
      }
      return { success: true, result: f.pages.get(guard!.tabId)?.url };
    }, undefined, undefined, { tabs: f.tabs, requester: 'paired', source: 'local', site: 'reddit', workflowHash: 'h' });
    const step = (action: object) => runner('browser.execute_step', { session_id: 'run', step: action }, 100);
    await runner('browser.session_open', { origin: 'local', site: 'reddit' }, 100);
    await step({ type: 'navigate_to_url', url: feed });
    expect(await step({ type: 'execute_javascript', script: 'write', side_effects: ['browser_state', 'external_write'] }))
      .toMatchObject({ success: true });
    expect(await step({ type: 'execute_javascript', script: 'read', side_effects: ['read_only'] }))
      .toMatchObject({ success: true, result: otherFeed });
    expect(writes).toEqual([10]);
    expect(f.pages.get(1)?.url).toBe(feed);
  });

  it('follows a same-site page change in an unselected shared tab until the user selects it', async () => {
    const f = setup(false, true, true);
    await f.visit('run');
    f.tabs.navigationStarted(10, otherFeed);
    f.patch(10, { url: otherFeed, documentId: 'redirected', dirty: true });
    f.tabs.documentCommitted(10, otherFeed, 'redirected');
    await expect(f.tabs.forWorkflowStep('run', 100)).resolves.toMatchObject({ documentId: 'redirected', url: otherFeed });
    await f.tabs.finish('run', false);
    expect(f.closed).toEqual([10]);

    await f.visit('taken');
    f.tabs.navigationStarted(11, 'https://other.example/');
    await expect(f.tabs.forWorkflowStep('taken', 100)).rejects.toMatchObject({ code: 'WORK_TAB_UNAVAILABLE' });
    await f.visit('selected');
    f.tabs.relinquish(12);
    f.tabs.navigationStarted(12, otherFeed);
    await expect(f.tabs.forWorkflowStep('selected', 100)).rejects.toMatchObject({ code: 'WORK_TAB_UNAVAILABLE' });
    expect(f.closed).toEqual([10]);
  });

  it.each([
    ['https://www.google.com/sorry/index?continue=x', 'SITE_CHALLENGE', 'site_challenge'],
    ['https://consent.reddit.com/m?continue=x', 'CONSENT_REQUIRED', 'consent_required'],
    ['https://other.example/sorry/index', 'WORK_TAB_UNAVAILABLE', 'outside the job'],
    ['https://google.attacker.net/sorry/index', 'WORK_TAB_UNAVAILABLE', 'outside the job'],
    ['https://consent.google.attacker.net/m', 'WORK_TAB_UNAVAILABLE', 'outside the job'],
    ['https://consent.example/m', 'WORK_TAB_UNAVAILABLE', 'outside the job'],
  ])('says why the page left the site: %s', async (url, code, message) => {
    for (const seen of ['navigationStarted', 'documentCommitted', 'addressChanged'] as const) {
      const f = setup(false, true, true);
      await f.visit('run');
      const guard = await f.tabs.forWorkflowStep('run', 100, { mayNavigate: true });
      if (seen === 'documentCommitted') f.tabs.documentCommitted(10, url, 'wall');
      else f.tabs[seen](10, url);
      let thrown: any;
      try { guard.assertCurrent(); } catch (error) { thrown = error; }
      if (seen !== 'documentCommitted' || code !== 'WORK_TAB_UNAVAILABLE') expect(thrown).toMatchObject({ code, message: expect.stringContaining(message) });
      await expect(f.tabs.forWorkflowStep('run', 100)).rejects.toMatchObject({ code });
    }
  });

  it.each(['unarmed change', 'off-site redirect', 'token loss', 'user took the window', 'document mismatch'])(
    'does not hand off authority after %s', async failure => {
      const f = setup(false, true);
      await f.visit('run');
      if (failure !== 'unarmed change') await f.tabs.forWorkflowStep('run', 100, { mayNavigate: true });
      const destination = failure === 'off-site redirect' ? 'https://other.example/' : otherFeed;
      f.tabs.navigationStarted(10, destination);
      f.patch(10, { url: destination, documentId: 'new-document' });
      if (failure === 'token loss') f.tokens.delete(10);
      if (failure === 'user took the window') f.tabs.relinquishWindow(1);
      f.tabs.documentCommitted(10, destination, failure === 'document mismatch' ? 'different-document' : 'new-document');
      await expect(f.tabs.forWorkflowStep('run', 100)).rejects.toMatchObject({ code: 'WORK_TAB_UNAVAILABLE' });
      await f.tabs.finish('run', false);
      expect(f.closed).toEqual([]);
      expect(f.pages.get(1)?.url).toBe(feed);
    });
});
