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
      onBeforeNavigate: event(), onCommitted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event(),
    },
    scripting: {
      executeScript: async ({ target, func, args }: { target: { tabId: number; documentIds: string[] }; func: unknown; args: unknown[] }) => {
        const tabId = target.tabId;
        let result: unknown;
        if (func === inspectWorkPage) result = { url: locate(tabId).url, account: null, ready: true, blocked: false, homeReady: false, dirty: false };
        else {
          const [, token, action] = args as [string, string, string];
          if (action === 'mark') tokens.set(tabId, token);
          result = tokens.get(tabId) === token;
        }
        return [{ frameId: 0, documentId: target.documentIds[0], result }];
      },
    },
  });
  return { create, focus, windows, tokens, remove };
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

const fleet = { ...scope, source: 'fleet' as const, policy: defaultWorkTabPolicy('https://x.com') };

it.each(['finish', 'abort', 'timeout', 'restart', 'replacement', 'focus'])('render window: %s', async outcome => {
  const f = fakeBrowser();
  const install = () => installOwnedWorkflowTabs(async () => {
    if (outcome === 'timeout') throw new Error('load timeout');
  }, { mode: 'shared' });
  const tabs = install();
  tabs.open('job', fleet, () => false);
  const opening = tabs.navigate('job', 'https://x.com/feed', 100);
  if (outcome === 'timeout') await expect(opening).rejects.toThrow('load timeout');
  else await opening;
  expect(f.create).toHaveBeenCalledWith(expect.objectContaining({type: 'popup', focused: false}));
  if (outcome === 'restart' || outcome === 'replacement') {
    if (outcome === 'replacement') f.tokens.delete(2);
    install();
    await new Promise(resolve => setTimeout(resolve, 20));
  } else if (outcome === 'abort') await tabs.abort('job');
  else {
    if (outcome === 'focus') f.focus(2);
    await tabs.finish('job', false);
  }
  expect(f.remove.mock.calls).toEqual(['replacement', 'focus'].includes(outcome) ? [] : [[2]]);
});
