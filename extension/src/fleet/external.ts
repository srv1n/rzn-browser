// BFL-T-0053: the join page (https://app.rzn.ai/join) asks the extension whether it is installed.
// It answers one question, `{type: "rzn.version"}`, from that origin only, with `{version}`.
// Any other message or origin gets no answer.

export const JOIN_PAGE_ORIGIN = 'https://app.rzn.ai';

/** The reply to an external message, or null (no answer). */
export function externalReply(
  message: unknown,
  senderUrl: string | undefined,
  version: string,
): { version: string } | null {
  if (!message || typeof message !== 'object' || (message as { type?: unknown }).type !== 'rzn.version') return null;
  let origin: string;
  try {
    origin = new URL(senderUrl ?? '').origin;
  } catch {
    return null;
  }
  return origin === JOIN_PAGE_ORIGIN ? { version } : null;
}

/** Wires the listener; `onMessageExternal` is `chrome.runtime.onMessageExternal`. */
export function installExternalVersionReply(
  onMessageExternal: { addListener(cb: (m: unknown, s: { url?: string }, send: (r: unknown) => void) => void): void } | undefined,
  version: () => string,
): void {
  onMessageExternal?.addListener((message, sender, sendResponse) => {
    const reply = externalReply(message, sender?.url, version());
    if (reply) sendResponse(reply);
  });
}
