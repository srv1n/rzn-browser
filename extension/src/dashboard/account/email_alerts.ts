// The "Email me if my browser stops working for RZN" switch, shared by the setup screen and
// Settings. The extension's worker holds the server call and the device token (fleet/email_alerts.ts);
// the page only sends `account.get_email_alerts` / `account.set_email_alerts`.
import { esc, RpcClient } from '../shared';

export const EMAIL_LABEL = 'Email me if my browser stops working for RZN';
export const EMAIL_NEEDS_EXTENSION = 'Available once this browser is signed in to RZN through the extension.';
const HELP = 'One email when RZN cannot use this browser, for example after it was signed out. It applies to all your browsers. Off by default.';

/** Either the current choice, or why the switch cannot be used. */
export type EmailAlertsView = { enabled: boolean; note?: undefined } | { note: string; enabled?: undefined };

/** Reads the choice; a note instead of the switch when not signed in through the extension or the call fails. */
export async function readEmailAlerts(own: RpcClient): Promise<EmailAlertsView> {
  try {
    const r: any = await own('account.get_email_alerts', {});
    return r?.available ? { enabled: r.enabled === true } : { note: EMAIL_NEEDS_EXTENSION };
  } catch (cause) {
    return { note: `Couldn't read this setting. ${cause instanceof Error ? cause.message : ''}`.trim() };
  }
}

export const emailAlertsControl = (view: EmailAlertsView) =>
  `<label class="check"><input type="checkbox" data-email-alerts ${view.note ? 'disabled' : view.enabled ? 'checked' : ''}> <b>${EMAIL_LABEL}</b></label><p class="muted small">${esc(view.note ?? HELP)}</p>`;

export const emailAlertsCard = (view: EmailAlertsView) => `<div class="card">${emailAlertsControl(view)}</div>`;

/** A change goes to the worker; a failure puts the switch back and reports the server's error. */
export function wireEmailAlerts(root: HTMLElement, own: RpcClient, onError: (message: string) => void): void {
  const box = root.querySelector<HTMLInputElement>('[data-email-alerts]');
  box?.addEventListener('change', async () => {
    const wanted = box.checked;
    try { await own('account.set_email_alerts', { enabled: wanted }); }
    catch (cause) { box.checked = !wanted; onError(`Couldn't change that. ${cause instanceof Error ? cause.message : 'Try again.'}`); }
  });
}
