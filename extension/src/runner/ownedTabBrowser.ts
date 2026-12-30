import { createOwnedInactiveTab } from '../ui/fleetWindow';
import { isAlreadyMissingTabError, OwnedWorkflowTabs, WorkTabError } from '../workflowTabLifecycle';
import { inspectWorkPage } from './homePolicy';
import { forgetTab, refuseDebugger, tabTaken } from '../cdp/attach';
import { isRendered, keepRendered, needsRendering, stopRendering } from './renderedTab';

const JOB_WINDOWS = 'rzn_render_windows_v1';
type JobWindow = { tabId: number; windowId: number; url: string; documentId: string; token: string };

const SWEEP_ALARM = 'rzn_owned_work_tabs_sweep';
const PARKED_TABS_KEY = 'rzn_owned_work_tabs_v1';

function available(tab: chrome.tabs.Tab, windowId: number, url: string, selected: boolean, rechecking: boolean): boolean {
  return tab.windowId === windowId && tab.active === selected && !tab.discarded &&
    !(tab as chrome.tabs.Tab & { frozen?: boolean }).frozen &&
    !tab.pendingUrl && tab.url === url &&
    (tab.status === 'complete' || (rechecking && tab.status === 'loading'));
}

type WorkPageInjection = chrome.scripting.InjectionResult<ReturnType<typeof inspectWorkPage>> & { documentId?: string };

// This function runs in the isolated world of the exact main document. The
// token is only ownership evidence alongside tab, window, document, and URL.
function pageOwnership(expectedUrl: string, token: string, action: 'verify' | 'mark' | 'pause-input' | 'resume-input', focusEmulated = false): boolean {
  if (window.top !== window || location.href !== expectedUrl) return false;
  // A late iframe can put the tab back in "loading" long after the top
  // document completed. Only a pinned document that was seen complete qualifies.
  if ((action === 'verify' || action === 'mark') && document.readyState !== 'complete') return false;
  const key = '__rzn_owned_work_tab_v1';
  const isolated = globalThis as typeof globalThis & { rznWorkTabInputPaused?: string };
  try {
    if (action === 'mark') {
      sessionStorage.setItem(key, token);
      // Emulated focus says nothing about the user; selecting the tab still ends ownership.
      if (focusEmulated) return true;
      const relinquish = (event: Event) => {
        if (!event.isTrusted || isolated.rznWorkTabInputPaused === token ||
            (event.type !== 'focus' && !document.hasFocus())) return;
        if (sessionStorage.getItem(key) === token) sessionStorage.removeItem(key);
        window.removeEventListener('focus', relinquish);
        document.removeEventListener('keydown', relinquish, true);
        document.removeEventListener('beforeinput', relinquish, true);
      };
      window.addEventListener('focus', relinquish);
      document.addEventListener('keydown', relinquish, true);
      document.addEventListener('beforeinput', relinquish, true);
    }
    if (sessionStorage.getItem(key) !== token) return false;
    if (action === 'pause-input') isolated.rznWorkTabInputPaused = token;
    if (action === 'resume-input' && isolated.rznWorkTabInputPaused === token) delete isolated.rznWorkTabInputPaused;
    return true;
  } catch {
    return false;
  }
}

/** The window a job's page opens in, unselected: one the user has on screen. Chrome brings a minimized
 * window back, focused, when a tab is added to it. So with only minimized windows, or none, open one
 * behind the user's apps; its blank first tab keeps the job's tab unselected. */
async function hostWindow(blankTabs: Map<number, number>): Promise<number> {
  const usable = (window?: chrome.windows.Window) =>
    window?.id !== undefined && !window.incognito && window.state !== 'minimized';
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
  const window = usable(last) ? last : (await chrome.windows.getAll({ windowTypes: ['normal'] })).find(usable);
  if (window) return window.id!;
  const created = await chrome.windows.create({ url: 'about:blank', focused: false, type: 'normal' });
  const blank = created?.tabs?.[0]?.id;
  if (created?.id === undefined || blank === undefined) {
    throw new WorkTabError('WORK_TAB_UNAVAILABLE', 'Chrome has no window on screen and would not open one.');
  }
  blankTabs.set(created.id, blank);
  return created.id;
}

export function installOwnedWorkflowTabs(
  wait: (tabId: number, timeoutMs: number) => Promise<void>,
  options: { mode: 'production' | 'shared' | 'demo' } = { mode: 'demo' },
): OwnedWorkflowTabs {
  const production = options.mode !== 'demo';
  const dedicated = options.mode === 'production';
  const store = dedicated ? chrome.storage?.session : undefined;
  const session = options.mode === 'shared' ? chrome.storage?.session : undefined;
  // A popup cannot be picked as a normal host window by another job.
  const popups = new Map<number, number>();
  const selected = (id: number) => dedicated || popups.has(id);
  const marked = new Map<number, JobWindow>();
  const save = () => session?.set({ [JOB_WINDOWS]: [...marked.values()] });
  const surfaced = new Set<number>();
  /** Windows opened for jobs, by the blank tab each started with. */
  const blankTabs = new Map<number, number>();
  const availableNow = async (tabId: number, windowId: number, url: string, rechecking = false) => {
    const tab = await chrome.tabs.get(tabId);
    if (!available(tab, windowId, url, selected(tabId), rechecking)) return false;
    if (!selected(tabId)) return true;
    const window = await chrome.windows.get(windowId, { populate: true });
    return (!window.focused || surfaced.has(windowId)) && window.state !== 'minimized' &&
      window.tabs?.length === 1 && window.tabs[0].id === tabId && available(window.tabs[0], windowId, url, true, rechecking);
  };
  const frameAt = async (tabId: number, url: string) => {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    return frame?.documentId && !frame.errorOccurred && frame.documentLifecycle === 'active' && frame.url === url ? frame : null;
  };
  const tokenMatches = async (tabId: number, documentId: string, url: string, token: string, action: Parameters<typeof pageOwnership>[3]) => {
    const [main] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      func: pageOwnership,
      args: [url, token, action, isRendered(tabId)],
    }) as Array<chrome.scripting.InjectionResult<boolean> & { documentId?: string }>;
    return main?.frameId === 0 && main.documentId === documentId && main.result === true;
  };
  // A worker restart ends the job. Never reclaim by tab ID or URL alone.
  const recovering = session?.get(JOB_WINDOWS).then(async state => {
    const rows: JobWindow[] = state[JOB_WINDOWS] ?? [];
    for (const {tabId, windowId, url, documentId, token} of rows) {
      popups.set(tabId, windowId);
      try {
        if (await availableNow(tabId, windowId, url, true) &&
            await tokenMatches(tabId, documentId, url, token, 'verify') &&
            await availableNow(tabId, windowId, url, true) && popups.has(tabId)) {
          await chrome.tabs.remove(tabId);
        }
      } catch { /* Closed or no longer ours. */ }
      popups.delete(tabId);
    }
    if (rows.length) await save();
  }).catch(() => console.warn('Could not check previous job windows.'));
  const forgetPopup = (id: number) => {
    popups.delete(id);
    if (marked.delete(id)) void save()?.catch(() => {});
  };
  const tabs = new OwnedWorkflowTabs({
    closeOnLoadError: id => popups.has(id),
    closeAfterRun: options.mode === 'shared',
    released: tabId => { forgetPopup(tabId); tabTaken(tabId); void stopRendering(tabId); },
    create: options.mode === 'shared' ? async (url, job) => {
      if (job?.source === 'fleet' && needsRendering(job.site)) {
        await recovering;
        const window = await chrome.windows.create({ url, type: 'popup', focused: false, width: 900, height: 720 });
        const tab = window?.tabs?.[0];
        if (tab?.id === undefined) return {};
        refuseDebugger(tab.id);
        if (window.focused || !tab.active || window.tabs?.length !== 1) return {};
        popups.set(tab.id, tab.windowId);
        return tab;
      }
      const open = async () => chrome.tabs.create({ windowId: await hostWindow(blankTabs), active: false, url });
      // The chosen window can close first, for example when the last job in it ends.
      const tab = await open().catch(error => /No window with id/i.test(String(error)) ? open() : Promise.reject(error));
      if (tab.id === undefined) return tab;
      if (job?.source !== 'local') refuseDebugger(tab.id);
      else if (needsRendering(job.site)) await keepRendered(tab.id);
      return tab;
    } : dedicated ? async url => {
      const window = await chrome.windows.create({ url, focused: false, type: 'normal' });
      const tab = window?.tabs?.[0];
      if (!tab || window.tabs?.length !== 1 || window.focused || !tab.active) return {};
      return tab;
    } : createOwnedInactiveTab,
    check: async (tabId, windowId, url, policy, token) => {
      // A page that keeps adding frames is "loading" most of the time. `mark` still wants its document complete.
      if (!await availableNow(tabId, windowId, url, !!token || production)) return null;
      const before = await frameAt(tabId, url);
      if (!before) return null;
      if (url === 'about:blank' && !token) {
        return { url, documentId: before.documentId, account: null, dirty: false, blocked: false, ready: false, homeReady: false };
      }
      // A stale session record must never lead to inspecting a replacement tab.
      if (token && !await tokenMatches(tabId, before.documentId, url, token, 'verify')) return null;
      const [main] = await chrome.scripting.executeScript({
        target: { tabId, documentIds: [before.documentId] },
        func: inspectWorkPage,
        args: [policy],
      }) as WorkPageInjection[];
      if (main?.frameId !== 0 || main.documentId !== before.documentId || !main.result ||
          (token && !await tokenMatches(tabId, before.documentId, url, token, 'verify')) ||
          !await availableNow(tabId, windowId, url, true) || (await frameAt(tabId, url))?.documentId !== main.documentId) return null;
      return { ...main.result, documentId: main.documentId };
    },
    ...(production && {
      setAutomatedInput: async (id, page, token, active) =>
        tokenMatches(id, page.documentId, page.url, token, active ? 'pause-input' : 'resume-input'),
      mark: async (tabId, windowId, page, token, assertOwned) => {
        if (!await availableNow(tabId, windowId, page.url, true) || (await frameAt(tabId, page.url))?.documentId !== page.documentId) return false;
        assertOwned();
        if (!await tokenMatches(tabId, page.documentId, page.url, token, 'mark') ||
            !await availableNow(tabId, windowId, page.url, true) ||
            (await frameAt(tabId, page.url))?.documentId !== page.documentId) return false;
        assertOwned();
        if (popups.has(tabId)) {
          marked.set(tabId, {tabId, windowId, url: page.url, documentId: page.documentId, token});
          await save();
          assertOwned();
        }
        return true;
      },
    }),
    ...(dedicated && {
      surface: async (tabId, windowId, page, token, assertOwned) => {
        const unavailable = () => new WorkTabError('WORK_TAB_INTERVENTION_UNAVAILABLE', 'The owned work window could not be brought forward.');
        if (surfaced.has(windowId) || !await availableNow(tabId, windowId, page.url)) throw unavailable();
        const prior = await chrome.windows.getLastFocused();
        if (!prior.focused || prior.id === undefined || prior.id === windowId) throw unavailable();
        const resumeInput = async () => await tokenMatches(tabId, page.documentId, page.url, token, 'resume-input').catch(() => false);
        const restore = async () => {
          try {
            await resumeInput();
            if ((await chrome.windows.get(windowId).catch(() => undefined))?.focused) {
              await chrome.windows.update(prior.id!, { focused: true }).catch(() => undefined);
            }
          } finally {
            surfaced.delete(windowId);
          }
        };
        if (!await tokenMatches(tabId, page.documentId, page.url, token, 'pause-input')) throw unavailable();
        surfaced.add(windowId);
        try {
          assertOwned();
          const foreground = await chrome.windows.update(windowId, { focused: true });
          if (!foreground.focused || !await availableNow(tabId, windowId, page.url)) throw unavailable();
          assertOwned();
        } catch (error) {
          await restore();
          throw error;
        }
        return restore;
      },
    }),
    ...(store && {
      loadParked: async () => (await store.get(PARKED_TABS_KEY))[PARKED_TABS_KEY],
      saveParked: async records => { await store.set({ [PARKED_TABS_KEY]: records }); },
    }),
    clickHome: async (tabId, windowId, page, policy, assertOwned, token) => {
      if (production && !token) return null;
      if ((await frameAt(tabId, page.url))?.documentId !== page.documentId || !await availableNow(tabId, windowId, page.url)) return null;
      // Page focus is emulated by automation clients even on background tabs.
      if (!selected(tabId)) {
        const selected = await chrome.tabs.query({ active: true, windowId });
        if (selected.length !== 1 || selected[0].id === undefined || selected[0].id === tabId) return null;
      }
      assertOwned();
      const [main] = await chrome.scripting.executeScript({
        target: { tabId, documentIds: [page.documentId] },
        func: inspectWorkPage,
        // Use an explicit string for the accountless case across the scripting
        // boundary, where null-valued object properties can be omitted.
        args: [policy, { url: page.url, account: page.account ?? '', inactiveVerified: true, ...(production && { token }) }],
      }).catch(() => []) as WorkPageInjection[];
      return main?.frameId === 0 && main.documentId === page.documentId && main.result
        ? { ...main.result, documentId: main.documentId } : null;
    },
    navigate: async (tabId, url) => { await chrome.tabs.update(tabId, { url }); },
    wait,
    close: (tabId) => chrome.tabs.remove(tabId),
    abortClose: async (tabId, windowId, stillOwned) => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab.windowId !== windowId || tab.active !== selected(tabId)) return false;
        if (selected(tabId)) {
          const window = await chrome.windows.get(windowId, { populate: true });
          if (window.focused || window.state === 'minimized' ||
              window.tabs?.length !== 1 || window.tabs[0].id !== tabId) return false;
        }
        // A handoff/replacement during the asynchronous browser checks wins.
        if (!stillOwned()) return false;
        await chrome.tabs.remove(tabId);
        return true;
      } catch (error) {
        return isAlreadyMissingTabError(error);
      }
    },
  });

  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    if (dedicated || popups.has(tabId)) tabs.selectionChanged(windowId, tabId);
    // The popup's first activation can precede windows.create's callback.
    // Other tabs must still be inactive at the first ownership check.
    else if (options.mode !== 'shared' || tabs.owns(tabId)) tabs.relinquish(tabId, 'it was selected in its window');
  });
  if (options.mode === 'shared') {
    chrome.windows.onFocusChanged.addListener(windowId => {
      for (const [id, window] of popups) if (window === windowId) {
        tabs.relinquish(id, 'its window was focused');
        forgetPopup(id);
      }
    });
    chrome.tabs.onCreated.addListener(tab => {
      for (const [id, window] of popups) if (window === tab.windowId && id !== tab.id) {
        tabs.relinquish(id, 'another tab opened in its window');
        forgetPopup(id);
      }
    });
  }
  if (dedicated) {
    chrome.windows.onFocusChanged.addListener(windowId => { if (windowId >= 0 && !surfaced.has(windowId)) tabs.relinquishWindow(windowId); });
    chrome.windows.onRemoved.addListener(windowId => tabs.relinquishWindow(windowId));
    chrome.tabs.onCreated.addListener(tab => { if (tab.id !== undefined) tabs.selectionChanged(tab.windowId, tab.id); });
  }
  chrome.tabs.onMoved.addListener((tabId) => tabs.relinquish(tabId, 'it was moved'));
  chrome.tabs.onRemoved.addListener((tabId, { windowId }) => {
    tabs.relinquish(tabId, 'it was closed');
    forgetPopup(tabId);
    forgetTab(tabId);
    const blank = blankTabs.get(windowId);
    if (blank === undefined) return;
    if (blank === tabId) { blankTabs.delete(windowId); return; }
    // Close a window opened for jobs once only its untouched blank tab is left.
    void chrome.tabs.query({ windowId }).then(async left => {
      if (left.length !== 1 || left[0].id !== blank || left[0].url !== 'about:blank' || left[0].pendingUrl) return;
      await chrome.tabs.remove(blank);
    }).catch(() => {});
  });
  chrome.tabs.onDetached.addListener((tabId) => tabs.relinquish(tabId, 'it was moved to another window'));
  chrome.tabs.onReplaced.addListener((_, oldTabId) => tabs.relinquish(oldTabId, 'Chrome replaced it'));
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.discarded || (change as chrome.tabs.TabChangeInfo & { frozen?: boolean }).frozen) tabs.relinquish(tabId, 'Chrome suspended it');
    if (change.url) tabs.addressChanged(tabId, change.url);
  });
  chrome.webNavigation.onBeforeNavigate.addListener(d => {
    if (d.frameId === 0) tabs.navigationStarted(d.tabId, d.url);
  });
  chrome.webNavigation.onCommitted.addListener(d => {
    if (d.frameId === 0) tabs.documentCommitted(d.tabId, d.url, d.documentId);
  });
  chrome.webNavigation.onHistoryStateUpdated.addListener(d => {
    if (d.frameId === 0) tabs.documentCommitted(d.tabId, d.url, d.documentId);
  });
  chrome.webNavigation.onReferenceFragmentUpdated.addListener(d => {
    if (d.frameId === 0) tabs.documentCommitted(d.tabId, d.url, d.documentId);
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === SWEEP_ALARM) void tabs.sweep().catch(() => {});
  });
  void chrome.alarms.create(SWEEP_ALARM, { periodInMinutes: 1 });
  if (dedicated) void tabs.sweep().catch(() => {});
  return tabs;
}
