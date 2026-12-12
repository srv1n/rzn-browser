export type FleetSessionMetadata = {
  sessionId: string;
  origin?: string;
  runId?: string;
};

type FleetSession = { key: string };

export type FleetWindowCloseResult = {
  handled: boolean;
  closed: boolean;
};

/**
 * chrome.tabs.create throws "No current window" when Chrome is running with every
 * window closed (normal on macOS). Open a background window and use its tab instead,
 * so unattended runs do not fail on an empty browser.
 */
export async function createTabOrWindow(
  properties: chrome.tabs.CreateProperties,
): Promise<chrome.tabs.Tab> {
  try {
    return await chrome.tabs.create(properties);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/No current window|No window with id/i.test(msg)) throw err;
    const window = await chrome.windows.create({ url: properties.url || 'about:blank', focused: false });
    const firstTab = window.tabs?.find((tab) => typeof tab.id === 'number');
    if (!firstTab) throw new Error(`Created window but no tab available: ${msg}`);
    return firstTab;
  }
}

/** Whole jobs never select the personal tab or open a new window to get a target. */
export function createOwnedInactiveTab(url: string): Promise<chrome.tabs.Tab> {
  return chrome.tabs.create({ url, active: false });
}

/**
 * Keeps fleet windows tied to the run that owns them. Local sessions are never
 * recorded here, so their tab creation path stays exactly as it was.
 */
export class FleetWindowRegistry {
  private readonly sessions = new Map<string, FleetSession>();
  private readonly windows = new Map<string, number>();
  /** Capture sessions: a post read whole opens its tab inactive, so the owner's tab stays in front. */
  private readonly background = new Set<string>();

  rememberSession({ sessionId, origin, runId }: FleetSessionMetadata): void {
    if (origin === 'capture') this.background.add(sessionId);
    if (origin !== 'fleet') return;
    this.sessions.set(sessionId, { key: runId || sessionId });
  }

  isFleetSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  async createTab(
    sessionId: string,
    properties: chrome.tabs.CreateProperties,
  ): Promise<chrome.tabs.Tab> {
    const session = this.sessions.get(sessionId);
    if (!session) return await createTabOrWindow(this.background.has(sessionId) ? { ...properties, active: false } : properties);

    const windowId = this.windows.get(session.key);
    if (windowId !== undefined) {
      return await chrome.tabs.create({ ...properties, windowId });
    }

    // `focused: false` leaves the user's active window alone. Deliberately do
    // not set state=minimized: minimized windows are occlusion-throttled.
    const window = await chrome.windows.create({
      url: properties.url || 'about:blank',
      focused: false,
    });
    if (typeof window.id !== 'number') {
      throw new Error('Fleet window creation returned no window id');
    }
    this.windows.set(session.key, window.id);

    const firstTab = window.tabs?.find((tab) => typeof tab.id === 'number');
    if (!firstTab) {
      throw new Error('Fleet window creation returned no tab');
    }
    return firstTab;
  }

  async closeSession(sessionId: string, keepWindow: boolean): Promise<FleetWindowCloseResult> {
    this.background.delete(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return { handled: false, closed: false };
    this.sessions.delete(sessionId);

    const windowId = this.windows.get(session.key);
    if (windowId === undefined || keepWindow) {
      return { handled: true, closed: false };
    }
    this.windows.delete(session.key);

    try {
      await chrome.windows.remove(windowId);
      return { handled: true, closed: true };
    } catch {
      // The user may have already closed the window. Cleanup must not turn a
      // completed workflow into a failed run.
      return { handled: true, closed: false };
    }
  }
}
