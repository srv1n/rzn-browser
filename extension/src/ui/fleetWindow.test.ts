import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createOwnedInactiveTab, FleetWindowRegistry } from './fleetWindow';

const tabsCreate = vi.fn();
const windowsCreate = vi.fn();
const windowsRemove = vi.fn();

beforeEach(() => {
  tabsCreate.mockReset();
  windowsCreate.mockReset();
  windowsRemove.mockReset();
  (globalThis as any).chrome = {
    tabs: { create: tabsCreate },
    windows: { create: windowsCreate, remove: windowsRemove },
  };
});

describe('fleet window isolation', () => {
  it('creates one unfocused fleet window and targets later tabs to it', async () => {
    windowsCreate.mockResolvedValue({ id: 71, tabs: [{ id: 701 }] });
    tabsCreate.mockResolvedValue({ id: 702, windowId: 71 });
    const windows = new FleetWindowRegistry();
    windows.rememberSession({ sessionId: 'session-1', origin: 'fleet', runId: 'run-1' });

    await windows.createTab('session-1', { url: 'https://one.example', active: true });
    await windows.createTab('session-1', { url: 'https://two.example', active: true });

    expect(windowsCreate).toHaveBeenCalledWith({ url: 'https://one.example', focused: false });
    expect(tabsCreate).toHaveBeenCalledWith({ url: 'https://two.example', active: true, windowId: 71 });
  });

  it('opens a background window when Chrome has no window open', async () => {
    tabsCreate.mockRejectedValue(new Error('No current window'));
    windowsCreate.mockResolvedValue({ id: 9, tabs: [{ id: 90 }] });
    const windows = new FleetWindowRegistry();

    await expect(windows.createTab('local-2', { url: 'https://old.reddit.com/', active: true })).resolves.toEqual({ id: 90 });
    expect(windowsCreate).toHaveBeenCalledWith({ url: 'https://old.reddit.com/', focused: false });
  });

  it('leaves local runs on the existing tab-create path', async () => {
    tabsCreate.mockResolvedValue({ id: 42 });
    const windows = new FleetWindowRegistry();
    windows.rememberSession({ sessionId: 'local-1', origin: 'local_cli', runId: 'run-local' });

    await windows.createTab('local-1', { url: 'https://local.example', active: true });

    expect(windowsCreate).not.toHaveBeenCalled();
    expect(tabsCreate).toHaveBeenCalledWith({ url: 'https://local.example', active: true });
  });

  // A capture session reads a post whole in a tab of its own; the owner's tab stays in front.
  it('opens a capture session tab inactive', async () => {
    tabsCreate.mockResolvedValue({ id: 43 });
    const windows = new FleetWindowRegistry();
    windows.rememberSession({ sessionId: 'capture-1', origin: 'capture', runId: 'capture-run' });

    await windows.createTab('capture-1', { url: 'https://x.com/ada/status/1', active: true });

    expect(windowsCreate).not.toHaveBeenCalled();
    expect(tabsCreate).toHaveBeenCalledWith({ url: 'https://x.com/ada/status/1', active: false });
    await expect(windows.closeSession('capture-1', false)).resolves.toEqual({ handled: false, closed: false });
  });

  it('closes fleet windows after a successful run', async () => {
    windowsCreate.mockResolvedValue({ id: 73, tabs: [{ id: 703 }] });
    windowsRemove.mockResolvedValue(undefined);
    const windows = new FleetWindowRegistry();
    windows.rememberSession({ sessionId: 'session-3', origin: 'fleet', runId: 'run-3' });
    await windows.createTab('session-3', { url: 'https://done.example', active: true });

    await expect(windows.closeSession('session-3', false)).resolves.toEqual({ handled: true, closed: true });
    expect(windowsRemove).toHaveBeenCalledWith(73);
  });

  it('keeps failed fleet windows when instructed and ignores an already-closed window', async () => {
    windowsCreate.mockResolvedValue({ id: 74, tabs: [{ id: 704 }] });
    const windows = new FleetWindowRegistry();
    windows.rememberSession({ sessionId: 'session-4', origin: 'fleet', runId: 'run-4' });
    await windows.createTab('session-4', { url: 'https://failed.example', active: true });

    await expect(windows.closeSession('session-4', true)).resolves.toEqual({ handled: true, closed: false });
    expect(windowsRemove).not.toHaveBeenCalled();

    windows.rememberSession({ sessionId: 'session-5', origin: 'fleet', runId: 'run-5' });
    windowsCreate.mockResolvedValue({ id: 75, tabs: [{ id: 705 }] });
    windowsRemove.mockRejectedValue(new Error('No window with id: 75'));
    await windows.createTab('session-5', { url: 'https://gone.example', active: true });
    await expect(windows.closeSession('session-5', false)).resolves.toEqual({ handled: true, closed: false });
  });
});

describe('owned whole-job tabs', () => {
  it('creates an inactive tab and leaves existing windows alone', async () => {
    tabsCreate.mockResolvedValue({ id: 9, windowId: 2 });
    await expect(createOwnedInactiveTab('https://old.reddit.com/r/test/top/')).resolves.toEqual({ id: 9, windowId: 2 });
    expect(tabsCreate).toHaveBeenCalledTimes(1);
    expect(tabsCreate).toHaveBeenCalledWith({ url: 'https://old.reddit.com/r/test/top/', active: false });
    expect(windowsCreate).not.toHaveBeenCalled();
    expect(windowsRemove).not.toHaveBeenCalled();
  });

  it('stops when there is no browser window to host an inactive tab', async () => {
    tabsCreate.mockRejectedValue(new Error('No current window'));
    await expect(createOwnedInactiveTab('https://old.reddit.com/r/test/top/')).rejects.toThrow('No current window');
    expect(windowsCreate).not.toHaveBeenCalled();
  });
});
