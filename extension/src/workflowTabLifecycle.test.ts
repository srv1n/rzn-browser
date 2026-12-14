import { describe, expect, it } from 'vitest';
import {
  closeExactWorkflowTab,
  exactTabMissingError,
  isExactTabMissingError,
  liveTabOrDefer,
  listingWorkTabPolicy, OwnedWorkflowTabs, type OwnedWorkTabScope, type WorkTabPage,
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

function setup(takeOverDuringCreation = false) {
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
  const tabs = new OwnedWorkflowTabs({
    create: async url => {
      const id = tabId++;
      pages.set(id, cleanPage(url));
      created.push(id);
      if (takeOverDuringCreation) tabs.relinquish(id);
      return { id, windowId: 1 };
    },
    check: async (id, _window, url) => {
      inspected.push(id);
      const page = pages.get(id);
      return page?.url === url ? { ...page } : null;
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
  }, () => now, 100, 2);

  function patch(id: number, state: Partial<WorkTabPage>) {
    pages.set(id, { ...pages.get(id)!, ...state });
  }

  async function visit(id: string, scope = defaultScope, url = feed) {
    tabs.open(id, scope, () => false);
    return await tabs.navigate(id, url, 50);
  }

  return { tabs, pages, created, inspected, closed, navigated, homeClicks, patch, visit,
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
});
