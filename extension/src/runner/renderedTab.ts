// Chrome does not draw a tab nobody has selected: no scroll or intersection events, so lazy sections
// and endless lists stay empty. Emulated focus makes Chrome treat this one tab as shown, without
// selecting it or moving the window. It lasts as long as the debugger stays attached.
import { workTabPolicies } from 'virtual:rzn-work-tab-policies';
import { assertDebuggerAllowed, attachDebugger } from '../cdp/attach';
import { frameRouter } from '../cdp/frameRouter';

const held = new Set<number>();

/** `render: true` in workflows/<system>/policies/work-tab.json. */
export function needsRendering(site: string): boolean {
  return Object.values(workTabPolicies).some(policy => policy.render === true && policy.site === site);
}

/** For a run in a tab the caller lent: its workflow's system, or the site the tab shows, asks for it. */
export function lentTabNeedsRendering(system: string, tabUrl: string | undefined): boolean {
  if (Object.prototype.hasOwnProperty.call(workTabPolicies, system) && workTabPolicies[system].render === true) return true;
  try { return !!tabUrl && needsRendering(new URL(tabUrl).origin); } catch { return false; }
}

/** Fails in a tab that never gets the debugger: undrawn, it would show the workflow only a part of the page. */
export async function renderLentTab(tabId: number, system: string, tabUrl: string | undefined): Promise<void> {
  if (!lentTabNeedsRendering(system, tabUrl)) return;
  await assertDebuggerAllowed(tabId);
  await keepRendered(tabId);
}

export const isRendered = (tabId: number): boolean => held.has(tabId);

export async function keepRendered(tabId: number): Promise<void> {
  if (held.has(tabId)) return;
  held.add(tabId);
  frameRouter.holdAttachment(tabId);
  try {
    await attachDebugger(tabId);
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
  } catch (error) {
    // The job can still read what an undrawn tab loads.
    console.warn(`[RenderedTab] tab ${tabId} stays undrawn:`, error);
    await stopRendering(tabId);
  }
}

export async function stopRendering(tabId: number): Promise<void> {
  if (!held.delete(tabId)) return;
  if (await frameRouter.releaseAttachment(tabId)) await chrome.debugger.detach({ tabId }).catch(() => {});
}

if (typeof chrome !== 'undefined') {
  chrome.tabs?.onRemoved?.addListener(tabId => { void stopRendering(tabId); });
  chrome.debugger?.onDetach?.addListener(({ tabId }) => { if (tabId !== undefined) void stopRendering(tabId); });
}
