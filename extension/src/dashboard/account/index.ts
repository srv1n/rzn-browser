// The Account page (backend docs/plans/browser-fleet/design.md section 3, spec 14.3-14.4): who is
// signed in, this browser, the site accounts it holds, sign out. Each browser profile is its own
// device: a second browser on a signed-in computer is added with one click, and signing out here
// signs out this browser only ("Sign out of this computer" signs out every browser). Device details
// live in Settings, under Advanced. Codes remain for headless machines (`rzn-browser fleet enroll`).
import { markSvg } from '../../ui/brand';
import { friendly } from '../../ui/errors';
import { DashboardRoute, esc, RpcClient } from '../shared';

const laptop = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/></svg>';
import { DEFAULT_SERVER_URL as DEFAULT_SERVER, serverUrl, signIn } from './signin';
import { noBroker, standaloneCall } from './standalone';
import { EMAIL_NEEDS_EXTENSION, emailAlertsCard, readEmailAlerts, wireEmailAlerts, type EmailAlertsView } from './email_alerts';
import { poolAccountCard, poolConsentCard, readPool, wirePool } from './pool_card';
import { accountsCard, newAccountsView, wireAccounts, type FleetAccounts } from './accounts';

type SignIn = (server: string, call: RpcClient) => Promise<unknown>;
type SiteAccount = { system: string; account: string; source: string };

const SITES: [string, string][] = [['x', 'X'], ['reddit', 'Reddit'], ['linkedin', 'LinkedIn']];

/** Each site's account in this browser: found by RZN, or typed here when it can't read it. */
function sitesCard(accounts: SiteAccount[]): string {
  const rows = SITES.map(([system, label]) => {
    const held = accounts.find(a => a.system === system);
    const how = held ? (held.source === 'typed' ? 'You typed this' : 'Found by RZN') : 'Not signed in, or not found yet';
    return `<div class="device-row"><div class="device-text"><b>${label}</b><span class="muted small">${esc(held ? `${held.account} · ${how}` : how)}</span></div><input data-site-input="${system}" aria-label="${label} account" placeholder="${esc(held?.account || 'your account')}"><button data-site-save="${system}">Save</button></div>`;
  }).join('');
  return `<div class="card"><div class="card-head"><h2>Sites</h2><p>The account this browser is signed in to on each site.</p></div>${rows}</div>`;
}

export async function mountAccount(root: HTMLElement, helperCall: RpcClient, _route: DashboardRoute, options: { signIn?: SignIn; standalone?: RpcClient } = {}): Promise<() => void> {
  // With no broker connected the extension holds the account itself (fleet/account.ts); with one,
  // the helper does, and an older helper-enrolled browser can be moved to the extension.
  const ownCall = options.standalone || standaloneCall;
  let standalone = false;
  const call: RpcClient = (method, params) => (standalone && method.startsWith('account.') ? ownCall : helperCall)(method, params);
  const startSignIn = options.signIn || ((server: string, rpc: RpcClient) => signIn(server, rpc));
  const view = newAccountsView();
  let timer: ReturnType<typeof setTimeout> | undefined; let disposed = false; let busy = false; let shown = '';
  // The page refreshes every 5 s; replacing unchanged markup would drop keyboard focus.
  const show = (html: string): boolean => { if (html === shown) return false; shown = html; root.innerHTML = html; return true; };
  const render = async (message = ''): Promise<void> => {
    if (busy) return;
    let [accountResult, settingsResult] = await Promise.allSettled([call<any>('account.status', {}), call<any>('settings.get', {})]);
    if (!standalone && accountResult.status === 'rejected' && noBroker(accountResult.reason)) {
      standalone = true;
      accountResult = await Promise.allSettled([call<any>('account.status', {})]).then(([r]) => r);
    } else if (!standalone && accountResult.status === 'fulfilled' && !accountResult.value?.signed_in) {
      // A browser already moved to the extension is signed in there, whatever the helper says.
      const own = await ownCall<any>('account.status', {}).catch(() => null);
      if (own?.signed_in) { standalone = true; accountResult = { status: 'fulfilled', value: own }; }
    }
    if (accountResult.status === 'rejected') {
      const { title, line } = friendly(accountResult.reason, 'RZN account');
      if (!show(`<section class="narrow"><div class="card empty"><h1>${esc(title)}</h1><p class="lede">${esc(line)}</p><div class="actions"><button class="primary" data-retry>Try again</button></div></div></section>`)) return;
      root.querySelector('[data-retry]')?.addEventListener('click', () => { void render(); });
      return;
    }
    const account = accountResult.value || {};
    const server = account.server_url || serverUrl(settingsResult.status === 'fulfilled' ? settingsResult.value : undefined);
    const state = account.fleet?.state || 'disabled';
    const stopped = ['stopped_revoked', 'stopped_dormant', 'revoked', 'dormant'].includes(state);
    const revoked = state.includes('revoked');
    // BFL-T-0040: the server's minimum extension version is above this one (fleet/boot.ts).
    const update = account.update_notice?.updateNeeded ? `<div data-update class="banner warn" role="status"><p><b>Update needed.</b> This browser keeps checking in, but RZN needs extension ${esc(account.update_notice.minVersion || '')} or later. Download it, replace the extension folder, then press Reload on the Extensions page.</p>${/^https:\/\//.test(account.update_notice.downloadUrl || '') ? `<a class="button primary" data-update-download href="${esc(account.update_notice.downloadUrl)}" target="_blank" rel="noopener">Download</a>` : ''}</div>` : '';
    // BFL-T-0052: a newer release is out and this browser cannot write it itself (fleet/updater.ts).
    const selfUpdate = account.self_update?.manual ? `<div data-self-update class="banner warn" role="status"><p><b>Update RZN.</b> RZN ${esc(account.self_update.manual)} is out, and this browser can't update itself. Get it from the join page, replace the rzn-extension folder, then press Reload on the Extensions page.</p><a class="button primary" data-self-update-link href="https://app.rzn.ai/join" target="_blank" rel="noopener">Update RZN</a></div>` : '';
    const error = message || account.notice ? `<p data-error class="alert bad" role="alert">${esc(message || account.notice)}</p>` : '';
    let html: string;
    if (!account.signed_in && account.machine_signed_in) {
      const who = account.user_email || account.user_id || 'your account';
      html = `<section class="narrow"><div class="card welcome"><span class="welcome-mark">${markSvg(44)}</span><h1>Add this browser</h1><p class="lede">This computer is signed in to RZN as ${esc(who)}. Add this browser to save pages and work here too.</p>${error}<div class="actions"><button class="primary large" data-add-browser>Add this browser</button></div></div></section>`;
    } else if (!account.signed_in) {
      const custom = server !== DEFAULT_SERVER ? `<p class="muted small">Using the server ${esc(server.replace(/^https?:\/\//, ''))}. Change it in Settings, under Advanced.</p>` : '';
      html = `<section class="narrow"><div class="card welcome"><span class="welcome-mark">${markSvg(44)}</span><h1>Sign in to RZN</h1><p class="lede">Connect this browser to your RZN account to save the pages you choose and keep them searchable.</p>${error}<div class="actions"><button class="primary large" data-sign-in>Sign in to RZN</button></div><p class="muted small">A sign-in page opens in a new tab. You come back here when you're done.</p>${custom}</div></section>`;
    } else {
      const who = account.user_email || account.user_id || '';
      const status = stopped ? `<span class="chip ${revoked ? 'bad' : 'warn'}">${revoked ? 'Signed out from the app' : 'Inactive'}</span>` : '<span class="chip ok">Connected</span>';
      const fa: FleetAccounts | undefined = account.fleet_accounts;
      if (fa && !fa.setup_done && !stopped) {
        // The first sign-in lands here: the person adds accounts before anything is read or run.
        const email: EmailAlertsView = standalone ? await readEmailAlerts(ownCall) : { note: EMAIL_NEEDS_EXTENSION };
        const pool = standalone ? await readPool(ownCall) : null;
        html = `<section class="narrow"><header class="page-head"><h1>Add your accounts</h1><p class="lede">You are signed in to RZN as ${esc(who)}. Choose the site accounts RZN may use in this browser. Nothing is read until you press Check.</p></header>${error}${pool ? poolConsentCard(pool) : ''}${accountsCard(fa, view, !pool)}${typeof account.notify === 'boolean' ? `<div class="card"><label class="check"><input type="checkbox" data-notify ${account.notify ? 'checked' : ''}> <b>Notify me when RZN needs me</b></label><p class="muted small">A browser notification, at most once a day for each thing, when a site needs you to sign in again or RZN needs your attention. You can change this in Settings.</p></div>` : ''}${emailAlertsCard(email)}<div class="actions"><button class="primary large" data-finish-setup>Done</button></div></section>`;
      } else {
      const pool = standalone && !stopped ? await readPool(ownCall) : null;
      const banner = stopped ? `<div class="banner ${revoked ? 'bad' : 'warn'}" role="status"><p><b>This browser is ${revoked ? 'signed out from the app' : 'inactive'}.</b> Sign in again to keep saving pages.</p><button class="primary" data-sign-in>Sign in again</button></div>` : '';
      html = `<section class="narrow"><header class="page-head"><h1>Account</h1><p class="lede">Who this browser saves pages for.</p></header>${banner}${update}${selfUpdate}${error}
<div class="card user"><span class="avatar lg">${esc((who.match(/[a-z0-9]/i)?.[0] || '?').toUpperCase())}</span><div class="user-text"><span class="label">Signed in as</span><span class="user-email">${esc(who)}</span></div>${status}</div>
<div class="card"><div class="card-head"><h2>This browser</h2><p>Pages you switch on here are saved to your account.</p></div><div class="device-row"><span class="avatar site">${laptop}</span><div class="device-text"><b>${esc(account.device_name || 'This browser')}</b><span class="muted small">RZN at ${esc(server.replace(/^https?:\/\//, ''))}</span></div><button data-sign-out>Sign out</button></div></div>
${pool ? poolAccountCard(pool) : ''}${fa ? accountsCard(fa, view) : sitesCard(Array.isArray(account.accounts) ? account.accounts : [])}${standalone ? '' : `<p class="muted small"><button class="quiet" data-move-browser>Move this browser to the extension</button> signs this browser in on its own, with no helper.</p><p class="muted small"><button class="quiet" data-sign-out-machine>Sign out of this computer</button> signs out every browser here.</p>`}</section>`;
      }
    }
    if (!show(html)) return;
    root.querySelector('[data-sign-in]')?.addEventListener('click', async () => {
      busy = true;
      try { if (account.enrolled) await call('account.sign_out', {}); await startSignIn(server, standalone ? ownCall : helperCall); busy = false; await render(); }
      catch (cause) { busy = false; await render(`Couldn't sign in. ${friendly(cause, 'RZN account').line}`); }
    });
    root.querySelector('[data-add-browser]')?.addEventListener('click', async () => {
      busy = true;
      try { await call('account.add_browser', {}); busy = false; await render(); }
      catch (cause) { busy = false; await render(`Couldn't add this browser. ${friendly(cause, 'RZN account').line}`); }
    });
    root.querySelector('[data-sign-out]')?.addEventListener('click', async () => {
      if (!confirm('Sign out of RZN on this browser? Pages stop saving here until you sign in again.')) return;
      await call('account.sign_out', {}); await render();
    });
    root.querySelector('[data-move-browser]')?.addEventListener('click', async () => {
      if (!confirm('Move this browser to the extension? It signs out of the helper, then signs in again here.')) return;
      busy = true;
      try { await helperCall('account.sign_out', {}); await startSignIn(server, ownCall); standalone = true; busy = false; await render(); }
      catch (cause) { busy = false; await render(`Couldn't move this browser. ${friendly(cause, 'RZN account').line}`); }
    });
    root.querySelector('[data-sign-out-machine]')?.addEventListener('click', async () => {
      if (!confirm('Sign out of RZN in every browser on this computer?')) return;
      await call('account.sign_out', { machine: true }); await render();
    });
    root.querySelector('[data-finish-setup]')?.addEventListener('click', async () => {
      try { await call('account.finish_setup', {}); await render(); }
      catch (cause) { await render(`Couldn't finish. ${friendly(cause, 'RZN account').line}`); }
    });
    root.querySelector<HTMLInputElement>('[data-notify]')?.addEventListener('change', async event => {
      try { await call('account.set_notify', { on: (event.target as HTMLInputElement).checked }); }
      catch (cause) { await render(`Couldn't change that. ${friendly(cause, 'RZN account').line}`); }
    });
    wirePool(root, ownCall, message => { void render(message); });
    wireEmailAlerts(root, ownCall, message => { void render(message); });
    wireAccounts(root, call, view, render);
    root.querySelectorAll<HTMLButtonElement>('[data-site-save]').forEach(button => button.addEventListener('click', async () => {
      const system = button.dataset.siteSave || '';
      const input = root.querySelector<HTMLInputElement>(`[data-site-input="${system}"]`);
      try { await call('account.set_site_account', { system, account: input?.value || '' }); await render(); }
      catch (cause) { await render(`Couldn't save that account. ${friendly(cause, 'RZN account').line}`); }
    }));
  };
  await render();
  const poll = async () => { if (document.visibilityState !== 'hidden') await render(); if (!disposed) timer = setTimeout(poll, 5_000); };
  timer = setTimeout(poll, 5_000);
  return () => { disposed = true; if (timer) clearTimeout(timer); };
}
