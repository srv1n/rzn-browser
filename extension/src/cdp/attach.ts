// The extension's only call of chrome.debugger.attach. A tab opened for a job from the server, or for
// an account check, never gets the debugger, whichever step asks for it.
interface Refusal { ended: boolean; working: number }
const refused = new Map<number, Refusal>();

/** Called when such a tab is created, before any step runs in it. */
export function refuseDebugger(tabId: number): void { refused.set(tabId, { ended: false, working: 0 }); }
export function forgetTab(tabId: number): void { refused.delete(tabId); }

/** The job that opened the tab is over and the tab is the person's now: once the last thing the job
 * started there has come back, the person's own workflows may use the debugger in it. */
export function liftRefusal(tabId: number): void {
  const tab = refused.get(tabId);
  if (!tab) return;
  tab.ended = true;
  if (!tab.working) refused.delete(tabId);
}

/** Work a job started in its tab. It can outlive the job, so the refusal outlives the work. */
export function jobWork(tabId: number, work: Promise<unknown>): void {
  const tab = refused.get(tabId);
  if (!tab) return;
  tab.working++;
  const done = () => { if (!--tab.working && tab.ended && refused.get(tabId) === tab) refused.delete(tabId); };
  void work.then(done, done);
}

export async function attachDebugger(tabId: number): Promise<void> {
  if (refused.has(tabId)) throw new Error('A managed read cannot attach the debugger.');
  await chrome.debugger.attach({ tabId }, '1.3');
}
