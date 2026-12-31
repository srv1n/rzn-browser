// The extension's only call of chrome.debugger.attach. A tab opened for a job from the server, or for
// an account check, refuses debugger steps until it is closed, whichever step or workflow asks for it:
// a script the job injected can still be running there after the job ended.
const KEY = 'rzn_no_debugger_tabs_v1';
const MANAGED = 'A managed read cannot attach the debugger.';
/** All a person reads whose own workflow asks for the debugger there. */
export const TAKEN = 'Open the page in a new tab to run this.';
/** Why each such tab is refused. */
const refused = new Map<number, string>();
let restored = false;
let loaded: Promise<void> | undefined;

/** The tabs an earlier worker of this browser session refused. Their jobs ended with it. */
const load = () => loaded ??= (async () => {
  const stored = await chrome.storage?.session?.get(KEY);
  for (const id of stored?.[KEY] ?? []) if (!refused.has(id)) refused.set(id, TAKEN);
  restored = true;
})();

/** Holds at once in this worker; the copy for the next one follows. */
function change(edit: () => void): Promise<void> {
  edit();
  return load().then(() => { edit(); return chrome.storage?.session?.set({ [KEY]: [...refused.keys()] }); })
    .catch(error => console.warn('[Debugger] the refused tabs were not saved:', error));
}

/** Called when such a tab is created, before any step runs in it. */
export function refuseDebugger(tabId: number): Promise<void> { return change(() => refused.set(tabId, MANAGED)); }
/** The tab is the person's now. It stays refused; only the reason changes. */
export function tabTaken(tabId: number): void {
  if (refused.has(tabId)) refused.set(tabId, TAKEN);
  stopServerRendering(tabId);
}
export function forgetTab(tabId: number): void { change(() => refused.delete(tabId)); }

export async function assertDebuggerAllowed(tabId: number): Promise<void> {
  await load();
  checkRefusal(tabId);
}

// Preserve synchronous CDP event ordering once the worker knows the refused tabs.
export function assertCommandAllowed(tabId: number): void | Promise<void> {
  if (!restored && chrome.storage?.session) return assertDebuggerAllowed(tabId);
  checkRefusal(tabId);
}

function checkRefusal(tabId: number): void {
  const why = refused.get(tabId);
  if (why) throw new Error(why);
}

export async function attachDebugger(tabId: number): Promise<void> {
  await assertDebuggerAllowed(tabId);
  await attach(tabId);
}

async function attach(tabId: number): Promise<void> {
  await chrome.debugger.attach({ tabId }, '1.3');
}

// Never register this attachment with the frame router or share it with a step.
// No CDP lease: startup reconciliation detaches it if this worker disappears.
const drawing = new Map<number, () => void>();
export const serverRendering = (tabId: number) => drawing.has(tabId);

export function stopServerRendering(tabId: number): void {
  if (drawing.delete(tabId)) void chrome.debugger.detach({ tabId }).catch(() => {});
}

if (typeof chrome !== 'undefined') chrome.debugger?.onDetach?.addListener(({ tabId }, reason) => {
  if (tabId === undefined) return;
  const failed = drawing.get(tabId);
  drawing.delete(tabId);
  if (reason === 'canceled_by_user') failed?.();
});

/** Only the owner of a newly registered server tab calls this, before the first page step. */
export async function drawServerJobTab(tabId: number, failed: () => void, timeoutMs: number): Promise<void> {
  if (refused.get(tabId) !== MANAGED || drawing.has(tabId)) return;
  drawing.set(tabId, failed);
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      if (drawing.has(tabId)) failed();
      stopServerRendering(tabId);
      resolve();
    }, timeoutMs);
  });
  async function draw() {
    try {
      await attach(tabId);
    } catch {
      if (drawing.delete(tabId)) failed();
      return;
    }
    // Chrome may finish attaching after timeout, takeover or cancellation.
    if (!drawing.has(tabId)) {
      void chrome.debugger.detach({ tabId }).catch(() => {});
      return;
    }
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch {
      if (drawing.has(tabId)) failed();
      stopServerRendering(tabId);
    }
  }
  try {
    await Promise.race([draw(), deadline]);
  } finally {
    clearTimeout(timer!);
  }
}
