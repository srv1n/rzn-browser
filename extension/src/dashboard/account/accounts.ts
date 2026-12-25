// The accounts the person added (backend docs/plans/browser-fleet/extension-runner.md section 3.8):
// top sites with a Check button, a typeahead over the catalog, typed handles, Remove, and the beta
// disclaimer. A site is read when the person presses Check, and an added one once a day.
// Shown on the setup screen after the first sign-in and on the Account page.
import { friendly } from '../../ui/errors';
import { BETA_DISCLAIMER, TOP_SITES, loginUrlFor, type AddedAccount, type CheckOutcome } from '../../fleet/accounts_list';
import { esc, RpcClient } from '../shared';

export interface FleetAccounts {
  added: AddedAccount[];
  /** Catalog systems; `whoami` is true when the site can be checked. */
  sites: { system: string; whoami: boolean }[];
  setup_done: boolean;
}

/** What the page remembers between renders: last Check results and the site picked in the typeahead. */
export interface AccountsView {
  checks: Map<string, CheckOutcome>;
  picked: string[];
}
export const newAccountsView = (): AccountsView => ({ checks: new Map(), picked: [] });

const label = (system: string) => TOP_SITES.find(s => s.system === system)?.label ?? system.charAt(0).toUpperCase() + system.slice(1);
const hostOf = (system: string) => TOP_SITES.find(s => s.system === system)?.host ?? system;

function outcomeLine(system: string, outcome: CheckOutcome | undefined): string {
  if (!outcome) return '';
  switch (outcome.result) {
    case 'signed_in': return `<p class="small" data-check-result="${system}">Signed in as <b>${esc(outcome.handle)}</b> <button class="primary" data-add-checked="${system}" data-handle="${esc(outcome.handle)}">Add this account</button></p>`;
    case 'not_signed_in': {
      const url = outcome.login_url || loginUrlFor(system);
      return `<p class="small" data-check-result="${system}">Not signed in. ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">Sign in to ${esc(label(system))}</a>` : ''}</p>`;
    }
    case 'busy': return `<p class="small muted" data-check-result="${system}">RZN is busy right now, try in a minute.</p>`;
    case 'unsupported': return `<p class="small muted" data-check-result="${system}">Can't check this site yet. Type the account name below instead.</p>`;
    default: return `<p class="small muted" data-check-result="${system}">Couldn't read this site. ${esc(outcome.message)}</p>`;
  }
}

function row(system: string, whoami: boolean, held: AddedAccount | undefined, view: AccountsView): string {
  const name = label(system);
  const outcome = view.checks.get(system);
  const manual = !whoami || outcome?.result === 'unsupported';
  let state = '';
  if (held) {
    const how = !whoami ? `added by you. RZN can't check this site yet` : held.source === 'typed' ? 'added by you, not checked' : 'checked';
    if (held.state === 'confirm') state = `<span class="muted small" data-state="confirm">Confirm account: RZN found <b>${esc(held.seen_handle || '')}</b>, not ${esc(held.handle)}. Jobs for ${esc(name)} are paused. <button data-confirm-site="${system}">Use ${esc(held.seen_handle || '')}</button></span>`;
    else if (held.state === 'logged_out') state = `<span class="muted small" data-state="logged_out">${esc(held.handle)} is signed out of ${esc(name)}. Jobs for it are paused. <a href="${esc(loginUrlFor(system) || `https://${hostOf(system)}`)}" target="_blank" rel="noopener">Sign in to ${esc(name)}</a></span>`;
    else state = `<span class="muted small" data-state="active">${esc(held.handle)} · ${how}</span>`;
  } else {
    state = '<span class="muted small">Not added</span>';
  }
  const check = whoami ? `<button data-check="${system}" title="Opens ${esc(hostOf(system))} in a background tab and reads only your account name">${held ? 'Check again' : 'Check'}</button>` : '';
  const remove = held ? `<button data-remove-site="${system}">Remove</button>` : '';
  const typed = manual && !held ? `<div class="device-row"><input data-handle-input="${system}" aria-label="${esc(name)} account" placeholder="your account name"><button data-handle-save="${system}">Add</button><span class="muted small">Added by you, not checked.</span></div>` : '';
  return `<div class="site-account" data-site-row="${system}"><div class="device-row"><div class="device-text"><b>${esc(name)}</b>${state}</div>${check}${remove}</div>${outcomeLine(system, outcome)}${typed}</div>`;
}

/** Sites RZN paused until the person signs in there again. */
export const loginWallsBanner = (systems: string[]): string => systems.map(system =>
  `<div class="banner warn" data-login-wall role="status"><p><b>Sign in to ${esc(label(system))}</b> in this browser so RZN can carry on there.</p><button data-site-cleared="${esc(system)}">I've signed in</button></div>`).join('');

/** The disclaimer, the daily-re-check line, every row, and the typeahead. */
export function accountsCard(fa: FleetAccounts, view: AccountsView, disclaimer = true): string {
  const whoamiOf = new Map(fa.sites.map(s => [s.system, s.whoami]));
  const systems = [...new Set([...TOP_SITES.map(s => s.system), ...fa.added.map(a => a.system), ...view.picked])];
  const rows = systems.map(system => row(system, whoamiOf.get(system) ?? false, fa.added.find(a => a.system === system), view)).join('');
  const options = fa.sites.map(s => `<option value="${esc(s.system)}">`).join('');
  return `<div class="card" data-accounts><div class="card-head"><h2>Site accounts</h2><p>RZN uses only the accounts you add here. Press Check to see which account this browser is signed in to; RZN opens the site in a background tab and reads only the account name. While this browser takes workflows, RZN checks each account you added again once a day.</p></div>
<div class="stack tight">${rows}
<div class="device-row"><input data-site-pick list="rzn-sites" aria-label="Find a site" placeholder="Another site, e.g. github" autocomplete="off" spellcheck="false"><datalist id="rzn-sites">${options}</datalist><button data-pick-add>Add a site</button></div></div>
${disclaimer ? `<p class="muted small" data-disclaimer role="note">${esc(BETA_DISCLAIMER)}</p>` : ''}</div>`;
}

/** Wires the card's controls. `render` redraws the page after a change. */
export function wireAccounts(root: HTMLElement, call: RpcClient, view: AccountsView, render: (message?: string) => Promise<void>): void {
  const act = async (method: string, params: Record<string, unknown>, after?: () => void) => {
    try { await call(method, params); after?.(); await render(); }
    catch (cause) { await render(`Couldn't do that. ${friendly(cause, 'RZN account').line}`); }
  };
  const each = (selector: string, key: string, handler: (value: string, button: HTMLElement) => Promise<void>) =>
    root.querySelectorAll<HTMLElement>(selector).forEach(button => button.addEventListener('click', () => handler(button.dataset[key] || '', button)));
  const check = async (system: string) => {
    try { view.checks.set(system, await call<CheckOutcome>('account.check_site', { system })); }
    catch (cause) { view.checks.set(system, { result: 'error', message: friendly(cause, 'RZN account').line }); }
    await render();
  };
  each('[data-check]', 'check', check);
  each('[data-add-checked]', 'addChecked', (system, button) => act('account.add_site', { system, handle: button.dataset.handle || '', source: 'checked' }, () => view.checks.delete(system)));
  each('[data-handle-save]', 'handleSave', (system) => {
    const input = root.querySelector<HTMLInputElement>(`[data-handle-input="${system}"]`);
    return act('account.add_site', { system, handle: input?.value || '', source: 'typed' }, () => view.checks.delete(system));
  });
  each('[data-remove-site]', 'removeSite', (system) => act('account.remove_site', { system }, () => view.checks.delete(system)));
  each('[data-site-cleared]', 'siteCleared', (system) => act('account.site_cleared', { system }));
  each('[data-confirm-site]', 'confirmSite', (system) => act('account.confirm_site', { system }));
  root.querySelector('[data-pick-add]')?.addEventListener('click', async () => {
    const system = (root.querySelector<HTMLInputElement>('[data-site-pick]')?.value || '').trim().toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(system)) return;
    if (!view.picked.includes(system)) view.picked.push(system);
    await render();
  });
}
