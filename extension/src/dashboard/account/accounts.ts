// Add reads only the account name, on demand, then saves it before setup can finish.
// Shown on the setup screen after the first sign-in and on the Account page.
import type { Save } from './saves';
import { friendly } from '../../ui/errors';
import { BETA_DISCLAIMER, TOP_SITES, loginUrlFor, type AddedAccount, type CheckOutcome } from '../../fleet/accounts_list';
import { esc, RpcClient } from '../shared';

export interface FleetAccounts {
  added: AddedAccount[];
  /** Catalog systems; `whoami` is true when the site can be checked. */
  sites: { system: string; whoami: boolean }[];
  setup_done: boolean;
}

/** What the page remembers between renders: last read failures and the site picked in the typeahead. */
export interface AccountsView {
  checks: Map<string, CheckOutcome>;
  checking: Set<string>;
  picked: string[];
}
export const newAccountsView = (): AccountsView => ({ checks: new Map(), checking: new Set(), picked: [] });

const label = (system: string) => TOP_SITES.find(s => s.system === system)?.label ?? system.charAt(0).toUpperCase() + system.slice(1);
const hostOf = (system: string) => TOP_SITES.find(s => s.system === system)?.host ?? system;

function outcomeLine(system: string, outcome: CheckOutcome | undefined): string {
  if (!outcome) return '';
  switch (outcome.result) {
    case 'signed_in': return '';
    case 'not_signed_in': {
      const url = outcome.login_url || loginUrlFor(system);
      return `<p class="small" data-check-result="${system}">Signed out. ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">Sign in to ${esc(label(system))}</a>` : 'Sign in on the site'}, then press Add my ${esc(label(system))} account.</p>`;
    }
    case 'busy': return `<p class="small error" data-check-result="${system}">RZN is busy right now, try in a minute.</p>`;
    case 'unsupported': return `<p class="small error" data-check-result="${system}">Can't check this site yet. Type the account name below instead.</p>`;
    default: return `<p class="small error" data-check-result="${system}">Couldn't read this site. ${esc(outcome.message)}</p>`;
  }
}

function row(system: string, whoami: boolean, held: AddedAccount | undefined, view: AccountsView): string {
  const name = label(system);
  const outcome = view.checks.get(system);
  const manual = !whoami || outcome?.result === 'unsupported';
  const addLabel = `Add my ${esc(name)} account`;
  let state = '<span class="muted small">Adding allows RZN to use this account.</span>';
  if (held) {
    const handle = esc(held.handle);
    if (held.state === 'confirm' || outcome?.result === 'signed_in') {
      const seen = esc(outcome?.result === 'signed_in' ? outcome.handle : held.seen_handle || '');
      state = `<span class="small warn" data-state="confirm">Signed in as ${seen}, not ${handle}. <button ${outcome?.result === 'signed_in' ? 'data-use-found' : 'data-confirm-site'}="${system}">Use ${seen}</button></span>`;
    } else if (held.state === 'logged_out') {
      const url = loginUrlFor(system) || `https://${hostOf(system)}`;
      state = `<span class="small warn" data-state="logged_out">${handle} is signed out. <a href="${esc(url)}" target="_blank" rel="noopener">Sign in to ${esc(name)}</a>, then press Retry.</span>`;
    } else {
      state = `<span class="muted small" data-state="active">${handle} · Added${held.source === 'typed' ? ' by you, not checked' : ''}</span>`;
    }
  }
  const canRead = !manual && (!held || (held.state === 'logged_out' && outcome?.result !== 'signed_in'));
  const check = view.checking.has(system) ? `<button data-check="${system}" disabled aria-busy="true">Checking…</button>` : canRead ? `<button data-check="${system}" title="Opens ${esc(hostOf(system))} in a background tab and reads only your account name">${held ? 'Retry' : addLabel}</button>` : '';
  const remove = held ? `<button class="danger" data-remove-site="${system}">Remove</button>` : '';
  const typed = manual && !held ? `<div class="device-row"><input data-handle-input="${system}" aria-label="${esc(name)} account" placeholder="your account name"><button data-handle-save="${system}">${addLabel}</button><span class="muted small">Added by you, not checked.</span></div>` : '';
  return `<div class="site-account" data-site-row="${system}"><div class="device-row"><div class="device-text"><b>${esc(name)}</b>${state}</div>${check}${remove}</div>${held && outcome?.result === 'not_signed_in' ? '' : outcomeLine(system, outcome)}${typed}</div>`;
}

/** Sites RZN paused until the person signs in there again. */
export const loginWallsBanner = (systems: string[], look = 'banner warn'): string => systems.map(system =>
  `<div class="${look}" data-login-wall role="status"><p><b>Sign in to ${esc(label(system))}</b> in this browser so RZN can carry on there.</p><button data-site-cleared="${esc(system)}">I've signed in</button></div>`).join('');

/** The disclaimer, the on-demand read explanation, every row, and the typeahead. */
export function accountsCard(fa: FleetAccounts, view: AccountsView, disclaimer = true): string {
  const whoamiOf = new Map(fa.sites.map(s => [s.system, s.whoami]));
  const systems = [...new Set([...TOP_SITES.map(s => s.system), ...fa.added.map(a => a.system), ...view.picked])];
  const rows = systems.map(system => row(system, whoamiOf.get(system) ?? false, fa.added.find(a => a.system === system), view)).join('');
  const options = fa.sites.map(s => `<option value="${esc(s.system)}">`).join('');
  return `<div class="card" data-accounts><div class="card-head"><h2>Site accounts</h2><p>RZN uses only the accounts you add here. When you press Add, RZN opens the site in one background tab and reads only your account name. Nothing is checked on its own.</p></div>
<div class="stack tight">${rows}
<div class="device-row"><input data-site-pick list="rzn-sites" aria-label="Find a site" placeholder="Another site, e.g. github" autocomplete="off" spellcheck="false"><datalist id="rzn-sites">${options}</datalist><button data-pick-add>Add a site</button></div></div>
${disclaimer ? `<p class="muted small" data-disclaimer role="note">${esc(BETA_DISCLAIMER)}</p>` : ''}</div>`;
}

/** Wires the card's controls. `render` redraws the page after a change. */
export function wireAccounts(root: HTMLElement, call: RpcClient, view: AccountsView, render: (message?: string) => Promise<void>, save: Save, refresh: () => void, added: AddedAccount[]): void {
  const act = (method: string, params: { system: string; handle?: string; source?: string }, after?: () => void) =>
    save(`[data-site-row="${params.system}"]`, { method, params, after });
  const each = (selector: string, key: string, handler: (value: string, button: HTMLElement) => Promise<void>) =>
    root.querySelectorAll<HTMLElement>(selector).forEach(button => button.addEventListener('click', () => handler(button.dataset[key] || '', button)));
  const check = async (system: string, button: HTMLElement) => {
    if (view.checking.has(system)) return;
    view.checking.add(system);
    refresh();
    view.checks.delete(system);
    (button as HTMLButtonElement).disabled = true;
    button.textContent = 'Checking…';
    button.closest('.site-account')?.querySelector('[data-check-result]')?.remove();
    let outcome: CheckOutcome;
    try { outcome = await call<CheckOutcome>('account.check_site', { system }); }
    catch (cause) { outcome = { result: 'error', message: friendly(cause, 'RZN account').line }; }
    view.checking.delete(system);
    (button as HTMLButtonElement).disabled = false;
    button.textContent = added.some(a => a.system === system) ? 'Retry' : `Add my ${label(system)} account`;
    if (outcome.result === 'signed_in') {
      const held = added.find(a => a.system === system);
      if (held && held.handle !== outcome.handle) {
        view.checks.set(system, outcome);
      } else {
        await act('account.add_site', { system, handle: outcome.handle, source: 'checked' });
        return;
      }
    } else view.checks.set(system, outcome);
    await render();
  };
  each('[data-check]', 'check', check);
  each('[data-use-found]', 'useFound', system => {
    const found = view.checks.get(system);
    if (found?.result === 'signed_in') return act('account.add_site', { system, handle: found.handle, source: 'checked' }, () => view.checks.delete(system));
    return Promise.resolve();
  });
  each('[data-handle-save]', 'handleSave', (system) => {
    const input = root.querySelector<HTMLInputElement>(`[data-handle-input="${system}"]`);
    return act('account.add_site', { system, handle: input?.value || '', source: 'typed' }, () => view.checks.delete(system));
  });
  each('[data-remove-site]', 'removeSite', (system) => view.checking.has(system) ? Promise.resolve() : act('account.remove_site', { system }, () => view.checks.delete(system)));
  each('[data-site-cleared]', 'siteCleared', (system) => act('account.site_cleared', { system }));
  each('[data-confirm-site]', 'confirmSite', (system) => act('account.confirm_site', { system }));
  root.querySelector('[data-pick-add]')?.addEventListener('click', async () => {
    const system = (root.querySelector<HTMLInputElement>('[data-site-pick]')?.value || '').trim().toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(system)) return;
    if (!view.picked.includes(system)) view.picked.push(system);
    await render();
  });
}
