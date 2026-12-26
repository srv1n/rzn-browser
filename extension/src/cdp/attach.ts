// The extension's only call of chrome.debugger.attach. A tab opened for a job from the server, or for
// an account check, never gets the debugger until it is closed, whichever step or workflow asks for it:
// a script the job injected can still be running there after the job ended.
const KEY = 'rzn_no_debugger_tabs_v1';
const MANAGED = 'A managed read cannot attach the debugger.';
/** All a person reads whose own workflow asks for the debugger there. */
export const TAKEN = 'Open the page in a new tab to run this.';
/** Why each such tab is refused. */
const refused = new Map<number, string>();
let loaded: Promise<void> | undefined;

/** The tabs an earlier worker of this browser session refused. Their jobs ended with it. */
const load = () => loaded ??= (async () => {
  const stored = await chrome.storage?.session?.get(KEY);
  for (const id of stored?.[KEY] ?? []) if (!refused.has(id)) refused.set(id, TAKEN);
})();

/** Holds at once in this worker; the copy for the next one follows. */
function change(edit: () => void): void {
  edit();
  void load().then(() => { edit(); return chrome.storage?.session?.set({ [KEY]: [...refused.keys()] }); })
    .catch(error => console.warn('[Debugger] the refused tabs were not saved:', error));
}

/** Called when such a tab is created, before any step runs in it. */
export function refuseDebugger(tabId: number): void { change(() => refused.set(tabId, MANAGED)); }
/** The tab is the person's now. It stays refused; only the reason changes. */
export function tabTaken(tabId: number): void { if (refused.has(tabId)) refused.set(tabId, TAKEN); }
export function forgetTab(tabId: number): void { change(() => refused.delete(tabId)); }

export async function assertDebuggerAllowed(tabId: number): Promise<void> {
  await load();
  const why = refused.get(tabId);
  if (why) throw new Error(why);
}

export async function attachDebugger(tabId: number): Promise<void> {
  await assertDebuggerAllowed(tabId);
  await chrome.debugger.attach({ tabId }, '1.3');
}
