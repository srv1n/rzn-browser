import { createOwnedInactiveTab } from '../ui/fleetWindow';
import { OwnedWorkflowTabs, type WorkTabPolicy } from '../workflowTabLifecycle';

const SWEEP_ALARM = 'rzn_owned_work_tabs_sweep';

function available(tab: chrome.tabs.Tab, windowId: number, url: string): boolean {
  return tab.windowId === windowId && !tab.active && !tab.discarded &&
    !(tab as chrome.tabs.Tab & { frozen?: boolean }).frozen &&
    !tab.pendingUrl && tab.status === 'complete' && tab.url === url;
}

// Runs in the isolated top frame of a tab the extension already owns. Report
// state only: no form values, user text, or unrelated tabs leave the document.
function inspectWorkPage(policy: WorkTabPolicy) {
  const accountLink = document.querySelector<HTMLAnchorElement>(policy.accountSelector);
  let account: string | null = null;
  if (accountLink) {
    const accountPath = new URL(accountLink.href).pathname;
    account = accountPath.match(new RegExp(policy.accountPath, 'i'))?.[1]?.toLowerCase() ?? null;
  } else if (document.querySelector(policy.guestSelector)) {
    account = 'guest';
  }

  const dirty = Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select')).some(control => {
    if (control instanceof HTMLSelectElement) {
      return Array.from(control.options).some((option, index, options) =>
        option.selected !== (option.defaultSelected || (index === 0 && !control.multiple && !options.some(o => o.defaultSelected))));
    }
    if (control instanceof HTMLInputElement) {
      if (control.type === 'hidden' || control.type === 'button' || control.type === 'submit' || control.type === 'reset') return false;
      if (control.type === 'checkbox' || control.type === 'radio') return control.checked !== control.defaultChecked;
      if (control.type === 'file') return !!control.files?.length;
    }
    return control.value !== control.defaultValue;
  }) || Array.from(document.querySelectorAll<HTMLElement>('[contenteditable]')).some(el => el.isContentEditable && (!!el.textContent?.trim() || !!el.querySelector('img,video,audio,iframe')));

  return {
    url: location.href,
    account,
    dirty,
    challenge: !!document.querySelector(policy.challengeSelector),
    blocked: !!document.querySelector(policy.blockedSelector),
    ready: !!document.querySelector(policy.readySelector),
    homeReady: !!policy.home && !!document.querySelector(policy.home.readySelector),
  };
}

export function installOwnedWorkflowTabs(wait: (tabId: number, timeoutMs: number) => Promise<void>): OwnedWorkflowTabs {
  const tabs = new OwnedWorkflowTabs({
    // A window's first tab would be active by construction. Without an existing
    // window, refuse this managed run rather than taking focus or guessing ownership.
    create: createOwnedInactiveTab,
    check: async (tabId, windowId, url, policy) => {
      if (!available(await chrome.tabs.get(tabId), windowId, url)) return null;
      const before = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
      if (!before?.documentId || before.errorOccurred || before.documentLifecycle !== 'active' || before.url !== url) return null;
      const [main] = await chrome.scripting.executeScript({
        target: { tabId, documentIds: [before.documentId] },
        func: inspectWorkPage,
        args: [policy],
      }) as Array<chrome.scripting.InjectionResult<ReturnType<typeof inspectWorkPage>> & { documentId?: string }>;
      if (main?.frameId !== 0 || main.documentId !== before.documentId || !main.result ||
          !available(await chrome.tabs.get(tabId), windowId, url)) return null;
      const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
      if (!frame || frame.errorOccurred || frame.documentLifecycle !== 'active' || frame.documentId !== main.documentId || frame.url !== url) return null;
      return { ...main.result, documentId: main.documentId };
    },
    navigate: async (tabId, url) => { await chrome.tabs.update(tabId, { url }); },
    wait,
    close: (tabId) => chrome.tabs.remove(tabId),
  });

  chrome.tabs.onActivated.addListener(({ tabId }) => tabs.relinquish(tabId));
  chrome.tabs.onMoved.addListener((tabId) => tabs.relinquish(tabId));
  chrome.tabs.onRemoved.addListener((tabId) => tabs.relinquish(tabId));
  chrome.tabs.onDetached.addListener((tabId) => tabs.relinquish(tabId));
  chrome.tabs.onReplaced.addListener((_, oldTabId) => tabs.relinquish(oldTabId));
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.discarded || (change as chrome.tabs.TabChangeInfo & { frozen?: boolean }).frozen) tabs.relinquish(tabId);
    if (change.url) tabs.addressChanged(tabId, change.url);
  });
  chrome.webNavigation.onBeforeNavigate.addListener(d => {
    if (d.frameId === 0) tabs.navigationStarted(d.tabId, d.url);
  });
  chrome.webNavigation.onCommitted.addListener(d => {
    if (d.frameId === 0) tabs.documentCommitted(d.tabId, d.url, d.documentId);
  });
  chrome.webNavigation.onHistoryStateUpdated.addListener(d => {
    if (d.frameId === 0) tabs.addressChanged(d.tabId, d.url);
  });
  chrome.webNavigation.onReferenceFragmentUpdated.addListener(d => {
    if (d.frameId === 0) tabs.addressChanged(d.tabId, d.url);
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === SWEEP_ALARM) void tabs.sweep().catch(() => {});
  });
  void chrome.alarms.create(SWEEP_ALARM, { periodInMinutes: 1 });
  return tabs;
}
