// Some pages (x.com) delete their nonce scripts once they have booted. The policy still accepts the
// nonce, so remember the first one parsed: string evaluation needs it for its script-tag path.

/** Also read by name in background.ts `injectedRznScriptingEval`, which is serialized without imports. */
export const SCRIPT_NONCE_KEY = '__rzn_script_nonce';

export function rememberScriptNonce(win: Window & typeof globalThis): void {
  const doc = win.document;
  const keep = (node: Node | null | undefined): boolean => {
    const nonce = node instanceof win.HTMLScriptElement ? node.nonce : '';
    if (!nonce) return false;
    Object.defineProperty(win, SCRIPT_NONCE_KEY, { value: nonce, configurable: true });
    return true;
  };
  if (Array.from(doc.scripts).some(keep)) return;
  const observer = new win.MutationObserver(records => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        if (keep(node)) { observer.disconnect(); return; }
      }
    }
  });
  observer.observe(doc, { childList: true, subtree: true });
  // Page scripts are parsed by load; do not watch a busy page for its whole life.
  win.addEventListener('load', () => observer.disconnect(), { once: true });
}
