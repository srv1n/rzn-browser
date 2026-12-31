import { afterEach, expect, it, vi } from 'vitest';
import { defaultWorkTabPolicy } from '../workflowTabLifecycle';
import { installOwnedWorkflowTabs } from './ownedTabBrowser';
import { inspectWorkPage } from './homePolicy';

const origin = 'https://work.example';
const url = `${origin}/feed`;
const scope = { source: 'local' as const, requesterId: 'pair', account: 'profile', workflowHash: 'revision', policy: defaultWorkTabPolicy(origin) };

function event() {
  const listeners: Array<(...args: any[]) => void> = [];
  return {
    addListener: (listener: (...args: any[]) => void) => { listeners.push(listener); },
    emit: (...args: any[]) => { for (const listener of listeners) listener(...args); },
  };
}

function fakeBrowser() {
  const onFocusChanged = event();
  const tokens = new Map<number, string>();
  const stored: Record<string, unknown> = {};
  const window = (id: number, focused: boolean, idOfTab: number, address: string) => ({
    id, focused, state: 'normal', tabs: [{ id: idOfTab, windowId: id, active: true, discarded: false, status: 'complete', url: address }],
  });
  const windows = new Map([[1, window(1, true, 1, url)]]);
  const focus = (id: number) => {
    for (const item of windows.values()) item.focused = item.id === id;
    onFocusChanged.emit(id);
  };
  const remove = vi.fn(async (id: number) => { windows.delete(id); });
  const create = vi.fn(async ({ url, focused }: { url: string; focused: boolean }) => {
    const id = Math.max(...windows.keys()) + 1;
    const item = window(id, focused, id, url);
    windows.set(id, item);
    return item;
  });
  const locate = (id: number) => [...windows.values()].flatMap(item => item.tabs).find(tab => tab.id === id)!;
  vi.stubGlobal('chrome', {
    tabs: {
      get: async (id: number) => locate(id), remove,
      onActivated: event(), onCreated: event(), onMoved: event(), onRemoved: event(), onDetached: event(), onReplaced: event(), onUpdated: event(),
    },
    windows: {
      create, get: async (id: number) => windows.get(id), getLastFocused: async () => [...windows.values()].find(item => item.focused),
      update: async (id: number) => { focus(id); return windows.get(id); }, onFocusChanged, onRemoved: event(),
    },
    alarms: { create: async () => {}, onAlarm: event() },
    storage: { session: { get: async () => structuredClone(stored), set: async (record: Record<string, unknown>) => Object.assign(stored, structuredClone(record)) } },
    webNavigation: {
      getFrame: async ({ tabId }: { tabId: number }) => ({ documentId: `document-${tabId}`, documentLifecycle: 'active', url: locate(tabId).url }),
      onDOMContentLoaded: event(), onBeforeNavigate: event(), onCommitted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event(),
    },
    scripting: {
      executeScript: async ({ target, func, args }: { target: { tabId: number; documentIds: string[] }; func: unknown; args: unknown[] }) => {
        const tabId = target.tabId;
        let result: unknown;
        if ((func as Function).name === inspectWorkPage.name) result = { url: locate(tabId).url, account: null, ready: true, blocked: false, homeReady: false, dirty: false };
        else {
          const [, token, action] = args as [string, string, string];
          if (action === 'mark') tokens.set(tabId, token);
          result = tokens.get(tabId) === token;
        }
        return [{ frameId: 0, documentId: target.documentIds[0], result }];
      },
    },
  });
  return { create, focus, windows, tokens, remove, stored };
}

afterEach(() => vi.unstubAllGlobals());

it('keeps the work tab selected in a different unfocused window and hands it off when the user focuses it', async () => {
  const f = fakeBrowser();
  const tabs = installOwnedWorkflowTabs(async () => {}, { mode: 'production' });
  tabs.open('work', scope, () => false);
  await expect(tabs.navigate('work', url, 100)).resolves.toMatchObject({ tabId: 2 });
  expect(f.create).toHaveBeenCalledExactlyOnceWith({ url, focused: false, type: 'normal' });
  expect(f.windows.get(1)).toMatchObject({ focused: true, tabs: [expect.objectContaining({ id: 1, active: true })] });
  expect(f.windows.get(2)).toMatchObject({ focused: false, tabs: [expect.objectContaining({ id: 2, active: true })] });
  expect(f.tokens.get(2)).toBeTypeOf('string');
  f.focus(2);
  await expect(tabs.current('work')).rejects.toMatchObject({ code: 'WORK_TAB_UNAVAILABLE' });
  await tabs.finish('work', false);
  expect(f.remove).not.toHaveBeenCalled();
});

it('temporarily surfaces the owned window for intervention and returns focus after the waiter completes', async () => {
  const f = fakeBrowser();
  const tabs = installOwnedWorkflowTabs(async () => {}, { mode: 'production' });
  tabs.open('work', scope, () => false);
  await tabs.navigate('work', url, 100);
  await expect(tabs.withUserIntervention('work', async guard => {
    guard.assertCurrent();
    expect(f.windows.get(2)?.focused).toBe(true);
    return 'continued';
  })).resolves.toBe('continued');
  expect(f.windows.get(1)?.focused).toBe(true);
  await expect(tabs.current('work')).resolves.toMatchObject({ tabId: 2 });
});

it.each(['pending navigation', 'missing token', 'focused window'])('rejects a loading tab with %s', async reason => {
  const f = fakeBrowser();
  const tabs = installOwnedWorkflowTabs(async () => {}, { mode: 'production' });
  tabs.open('work', scope, () => false);
  await tabs.navigate('work', url, 100);
  const window = f.windows.get(2)!;
  const tab = window.tabs[0];
  tab.status = 'loading';
  if (reason === 'pending navigation') Object.assign(tab, { pendingUrl: url });
  if (reason === 'missing token') f.tokens.delete(2);
  if (reason === 'focused window') window.focused = true;
  await expect(tabs.forWorkflowStep('work', 500)).rejects.toMatchObject({ code: 'WORK_TAB_UNAVAILABLE' });
  await tabs.finish('work', false);
  expect(f.remove).not.toHaveBeenCalled();
});

it('a new worker closes no tab: it cannot know whose a tab from before is', async () => {
  const session: Record<string, unknown> = { rzn_server_job_tabs_v1: { 11: 'https://a.test' } };
  const event = () => ({ addListener: () => {} });
  const events = new Proxy({}, { get: () => event() });
  const remove = vi.fn(async () => {});
  vi.stubGlobal('chrome', {
    storage: { session: { get: async (key: string) => ({ [key]: session[key] }), set: async (row: object) => { Object.assign(session, row); } } },
    tabs: new Proxy({ get: async () => ({ active: false, url: 'https://a.test/job' }), remove }, { get: (target: any, name) => target[name] ?? event() }),
    windows: events, webNavigation: events, alarms: { onAlarm: event(), create: async () => {} },
  });
  installOwnedWorkflowTabs(async () => {}, { mode: 'shared' });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(remove).not.toHaveBeenCalled();
});

async function serverTab(site = 'https://x.com', server = true) {
  const f = fakeBrowser();
  const create = vi.fn(async ({ url, active }) => {
    const tab = { id: 42, windowId: 1, active, discarded: false, status: 'complete', url };
    f.windows.get(1)!.tabs.push(tab);
    return tab;
  });
  Object.assign(chrome.tabs, { create });
  const debug = {
    attach: vi.fn(async () => {}), sendCommand: vi.fn(async () => {}),
    detach: vi.fn(async () => {}), onDetach: event(),
  };
  Object.assign(chrome, { debugger: debug });
  vi.resetModules();
  const { installOwnedWorkflowTabs } = await import('./ownedTabBrowser');
  const tabs = installOwnedWorkflowTabs(async () => {}, { mode: 'shared' });
  const failed = vi.fn();
  tabs.open('server', { ...scope, source: 'fleet', policy: defaultWorkTabPolicy(site),
    ...(server && { renderFailed: failed }) }, () => false);
  const navigate = () => tabs.navigate('server', site + '/feed', 100);
  return { ...f, tabs, debug, failed, navigate, openTab: create, guard: await import('../cdp/attach') };
}

it.each(['https://x.com', 'https://www.linkedin.com'])('only draws the new inactive tab at %s and refuses debugger steps throughout', async site => {
  const f = await serverTab(site);
  await f.navigate();
  expect(f.openTab).toHaveBeenCalledExactlyOnceWith({ windowId: 1, active: false, url: site + '/feed' });
  expect(f.create).not.toHaveBeenCalled();
  expect(f.windows.get(1)).toMatchObject({ focused: true, tabs: [{ id: 1, active: true }, { id: 42, active: false }] });
  expect(f.debug.attach).toHaveBeenCalledExactlyOnceWith({ tabId: 42 }, '1.3');
  expect(f.debug.detach).not.toHaveBeenCalled();
  const { frameRouter } = await import('../cdp/frameRouter');
  const { cdpClient } = await import('../cdp/cdpClient');
  const { PressKeyAction } = await import('../actions/press_key');
  const { TypeTextAction } = await import('../actions/type_text');
  const { networkCapture } = await import('../networkCaptureRuntime');
  for (const step of [
    () => new PressKeyAction().execute(42, 'Enter', { manageDebuggerLifecycle: false }),
    () => new TypeTextAction().execute(42, 'x', { manageDebuggerLifecycle: false }),
    () => networkCapture['cdp']['deps'].send(42, 'Network.enable', {}),
    () => networkCapture.start('server', 42, { backend: 'cdp', url_pattern: 'post' }),
    () => f.guard.assertDebuggerAllowed(42), () => f.guard.attachDebugger(42),
    () => frameRouter.attachToTab(42), () => frameRouter.sendCommand(42, 'Network.enable'),
    () => cdpClient.sendCommand({ tabId: 42 }, 'Runtime.evaluate'),
  ]) await expect(step()).rejects.toThrow('A managed read cannot attach');
  await frameRouter.detachFromTab(42);
  expect(f.debug.detach).not.toHaveBeenCalled();
  expect(f.debug.attach).toHaveBeenCalledTimes(1);
  expect(f.debug.sendCommand).toHaveBeenCalledExactlyOnceWith({ tabId: 42 }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
  await f.tabs.finish('server', true);
  expect(f.debug.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 42 });
  await expect(f.guard.attachDebugger(42)).rejects.toThrow('Open the page');
});

it.each(['cancel', 'failure', 'takeover', 'early takeover'])('stops server drawing on %s', async reason => {
  const f = await serverTab();
  const activate = () => (chrome.tabs.onActivated as any).emit({ tabId: 42, windowId: 1 });
  if (reason === 'early takeover') {
    f.openTab.mockImplementationOnce(async () => { activate(); return { id: 42, windowId: 1 } as any; });
    await expect(f.navigate()).rejects.toThrow();
    expect(f.debug.attach).not.toHaveBeenCalled();
    return;
  }
  await f.navigate();
  if (reason === 'cancel') {
    f.remove.mockRejectedValueOnce(new Error('cannot close'));
    await f.tabs.abort('server');
  } else if (reason === 'failure') await f.tabs.finish('server', false);
  else activate();
  expect(f.debug.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 42 });
  await expect(f.guard.attachDebugger(42)).rejects.toThrow();
});

it.each(['attach', 'sendCommand'] as const)('bounds a stalled %s by the navigation timeout', async method => {
  const f = await serverTab();
  vi.useFakeTimers();
  try {
    let answer!: () => void;
    f.debug[method].mockReturnValueOnce(new Promise<void>(resolve => { answer = resolve; }));
    const navigation = f.navigate();
    await vi.advanceTimersByTimeAsync(99);
    expect(f.debug[method]).toHaveBeenCalledOnce();
    expect(f.failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await navigation;
    expect(f.failed).toHaveBeenCalledOnce();
    expect(f.guard.serverRendering(42)).toBe(false);
    expect(f.debug.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 42 });
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.debug.detach).toHaveBeenCalledTimes(method === 'attach' ? 2 : 1);
    if (method === 'attach') expect(f.debug.sendCommand).not.toHaveBeenCalled();
    await f.tabs.finish('server', false);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['conflict', 'command', 'banner'])('keeps reading after %s and reports no raw error', async mode => {
  const f = await serverTab();
  if (mode === 'conflict') f.debug.attach.mockRejectedValueOnce(new Error('Another debugger: private'));
  if (mode === 'command') f.debug.sendCommand.mockRejectedValueOnce(new Error('private'));
  await f.navigate();
  if (mode === 'banner') f.debug.onDetach.emit({ tabId: 42 }, 'canceled_by_user');
  expect(f.failed).toHaveBeenCalledExactlyOnceWith();
  await expect(f.tabs.current('server')).resolves.toMatchObject({ tabId: 42 });
  await expect(f.guard.attachDebugger(42)).rejects.toThrow('A managed read');
  await f.tabs.finish('server', false);
  expect(f.debug.detach).toHaveBeenCalledTimes(mode === 'command' ? 1 : 0);
});

it.each([['https://old.reddit.com', true], ['https://x.com', false]] as const)('no drawing for %s (server: %s)', async (site, server) => {
  const f = await serverTab(site, server);
  await f.navigate();
  await expect(f.guard.attachDebugger(42)).rejects.toThrow();
  expect(f.debug.attach).not.toHaveBeenCalled();
});

it('worker restart leaves the server tab refused and eligible for startup detach without closing it', async () => {
  const f = await serverTab();
  await f.navigate();
  expect(f.guard.serverRendering(42)).toBe(true);
  vi.resetModules();
  const next = await import('../cdp/attach');
  const { cdpTargetTabIdsToDetachOnStartup } = await import('../cdpLeaseDurability');
  const orphan = cdpTargetTabIdsToDetachOnStartup([{ tabId: 42, attached: true }], [], Date.now());
  expect(orphan).toEqual([42]);
  expect(next.serverRendering(42)).toBe(false);
  await expect(next.attachDebugger(42)).rejects.toThrow('Open the page');
  await next.drawServerJobTab(42, f.failed, 100);
  expect(f.debug.attach).toHaveBeenCalledTimes(1);
  expect(f.remove).not.toHaveBeenCalled();
});
