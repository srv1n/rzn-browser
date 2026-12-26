// The extension's only call of chrome.debugger.attach. A tab opened for a job from the server, or for
// an account check, never gets the debugger, whichever step asks for it.
const refused = new Set<number>();

/** Called when such a tab is created, before any step runs in it. Lasts until the tab is gone. */
export function refuseDebugger(tabId: number): void { refused.add(tabId); }
export function forgetTab(tabId: number): void { refused.delete(tabId); }

export async function attachDebugger(tabId: number): Promise<void> {
  if (refused.has(tabId)) throw new Error('A managed read cannot attach the debugger.');
  await chrome.debugger.attach({ tabId }, '1.3');
}
