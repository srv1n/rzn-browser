// The Account page (backend docs/plans/browser-fleet/design.md section 3, spec 14.3-14.4): who is
// signed in, this browser, the site accounts RZN may use, sign out. The extension always holds the
// account itself (fleet/account.ts), helper or not: since 8 Dec 2026 the page never asks the helper,
// so there is no "Add this browser" offer from a signed-in computer and no "move to the extension".
// The helper only adds the Advanced tools. Codes remain for headless machines
// (`rzn-browser fleet enroll`).
import { markSvg } from '../../ui/brand';
import { RZN_STANDALONE_FIXTURE } from '../../buildInfo';
import type { FleetJobsState } from '../../fleet/boot';
import { accountSaves } from './saves';
import type { SourceSettingsView } from '../../fleet/sourceSettings';
import { friendly } from '../../ui/errors';
import { DashboardRoute, esc, RpcClient } from '../shared';
import { DEFAULT_SERVER_URL as DEFAULT_SERVER, serverUrl, clearPending, markStarting, pendingSignIn, signIn } from './signin';
import { emailAlertsCard, readEmailAlerts, type EmailAlertsView } from './email_alerts';
import { poolAccountCard, poolConsentCard, readPool } from './pool_card';
import { accountsCard, loginWallsBanner, newAccountsView, wireAccounts, type FleetAccounts } from './accounts';

type SignIn = (server: string, call: RpcClient) => Promise<unknown>;

/** `jobs`: whether RZN may do tasks in this browser and why not (fleet/boot.ts `JOBS_STATES`). */
function sourcesCard(sources: SourceSettingsView, signedIn: boolean, jobs?: FleetJobsState, paused = false): string {
  const cloud = sources.cloud;
  const cloudControl = signedIn ? `<div class="card device-row"><div class="device-text"><b data-cloud-state>${cloud ? 'RZN may do tasks in this browser' : 'RZN may not do tasks in this browser'}</b><p class="muted small">When allowed, RZN opens sites in this browser and does the tasks your RZN account sends. A task can read a site, and it can also post or change things there.</p></div><button class="${cloud ? 'secondary' : 'primary'}" data-cloud-source>${cloud ? 'Stop allowing' : 'Allow'}</button></div>` : '';
  return `${cloudControl}<div class="card" data-source-settings><div class="card-head"><h2>Workflow sources</h2></div>${jobs && !jobs.taking ? `<p data-jobs-state class="banner warn small" role="status">${esc(jobs.message)}</p>` : ''}${paused ? '<button class="primary" data-resume>Resume</button>' : ''}<label class="check"><input type="checkbox" data-local-source ${sources.local ? 'checked' : ''}> <b>Allow local workflows</b></label><p class="muted small">Accept workflows started from the command line on this computer.</p></div>`;
}

/**
 * `call` answers the `account.*` methods: the extension's own worker (`standaloneCall`) in the
 * dashboard. `settings` reads the server override (Settings, under Advanced); it defaults to `call`.
 */
export async function mountAccount(root: HTMLElement, call: RpcClient, route: DashboardRoute, options: { signIn?: SignIn; settings?: RpcClient } = {}): Promise<() => void> {
  if (RZN_STANDALONE_FIXTURE) {
    const status = await call<{ runner_ready?: boolean }>('account.status', {});
    root.innerHTML = `<section class="narrow"><div class="card welcome"><span class="welcome-mark">${markSvg(44)}</span><h1>Standalone mode</h1><p class="lede" role="status">${status.runner_ready ? 'Ready for offline checks.' : 'The workflow runner could not start.'}</p><p class="muted small">This fixture runs offline without a desktop helper, account, or site permissions.</p></div></section>`;
    return () => {};
  }
  const startSignIn = options.signIn || ((server: string, rpc: RpcClient) => signIn(server, rpc));
  const settingsCall = options.settings || call;
  const view = newAccountsView();
  let timer: ReturnType<typeof setTimeout> | undefined; let disposed = false; let busy = false; let shown = ''; let renderVersion = 0;
  // The page refreshes every 5 s; replacing unchanged markup would drop keyboard focus.
  const show = (html: string): boolean => { if (html === shown) return false; shown = html; root.innerHTML = html; return true; };
  let signInError = '';
  const progress = () => show(`<section class="narrow"><div class="card welcome" role="status" aria-busy="true"><span class="welcome-mark">${markSvg(44)}</span><h1>Signing in…</h1></div></section>`);
  const beginSignIn = async (server: string, enrolled = false) => {
    if (busy) return;
    busy = true;
    progress();
    signInError = '';
    try {
      if (!pendingSignIn()) markStarting(server, enrolled);
      if (enrolled) {
        await call('account.sign_out', {});
        markStarting(server, false);
      }
      await startSignIn(server, call);
    } catch (cause) {
      signInError = `Couldn't sign in. ${friendly(cause, 'RZN account').line}`;
    }
    clearPending();
    busy = false;
    await render();
  };
  const render = async (message = ''): Promise<void> => {
    if (busy || disposed) return;
    const version = ++renderVersion;
    const [accountResult, settingsResult] = await Promise.allSettled([call<any>('account.status', {}), settingsCall<any>('settings.get', {})]);
    if (busy || disposed || version !== renderVersion) return;
    if (accountResult.status === 'rejected') {
      const { title, line } = friendly(accountResult.reason, 'RZN account');
      if (!show(`<section class="narrow"><div class="card empty"><h1>${esc(title)}</h1><p class="lede">${esc(line)}</p><div class="actions"><button class="primary" data-retry>Try again</button></div></div></section>`)) return;
      root.querySelector('[data-retry]')?.addEventListener('click', () => { void render(); });
      return;
    }
    const account = accountResult.value || {};
    const server = account.server_url || serverUrl(settingsResult.status === 'fulfilled' ? settingsResult.value : undefined);
    if (route.query.get('signin') === '1') {
      route.query.delete('signin');
      history.replaceState(null, '', '#account');
      if (!account.signed_in) { void beginSignIn(server, account.enrolled); return; }
    }
    const state = account.fleet?.state || 'disabled';
    const stopped = ['stopped_revoked', 'stopped_dormant', 'revoked', 'dormant'].includes(state);
    const revoked = state.includes('revoked');
    // BFL-T-0040: the server's minimum extension version is above this one (fleet/boot.ts).
    const update = account.update_notice?.updateNeeded ? `<div data-update class="banner warn" role="status"><p><b>Update needed.</b> This browser keeps checking in, but RZN needs extension ${esc(account.update_notice.minVersion || '')} or later. Download it, replace the extension folder, then press Reload on the Extensions page.</p>${/^https:\/\//.test(account.update_notice.downloadUrl || '') ? `<a class="button primary" data-update-download href="${esc(account.update_notice.downloadUrl)}" target="_blank" rel="noopener">Download</a>` : ''}</div>` : '';
    // BFL-T-0052: a newer release is out and this browser cannot write it itself (fleet/updater.ts).
    const selfUpdate = account.self_update?.manual ? `<div data-self-update class="banner warn" role="status"><p><b>Update RZN.</b> RZN ${esc(account.self_update.manual)} is out, and this browser can't update itself. Get it from the join page, replace the rzn-extension folder, then press Reload on the Extensions page.</p><a class="button primary" data-self-update-link href="https://app.rzn.ai/join" target="_blank" rel="noopener">Update RZN</a></div>` : '';
    const messageText = message || signInError || account.notice || (account.helper_access === 'update' ? 'Update the desktop helper to save pages and get workflow updates. Local workflows still run.' : '');
    const error = messageText ? `<p data-error class="alert bad" role="alert">${esc(messageText)}</p>` : '';
    const who = account.user_email || account.user_id || '';
    const sources = account.sources ? sourcesCard(account.sources, account.signed_in === true && !stopped, account.fleet_jobs, account.paused === true) : '';
    let html: string;
    if (!account.signed_in && account.machine_signed_in) {
      // Signed in to RZN, but this browser's device was removed in the app (fleet/boot.ts forgets it).
      html = `<section class="narrow"><div class="card welcome"><span class="welcome-mark">${markSvg(44)}</span><h1>Reconnect this browser</h1><p class="lede">You're signed in to RZN as ${esc(who || 'your account')}, but this browser was disconnected. Reconnect it to keep working here.</p>${error}<div class="actions"><button class="primary" data-add-browser>Reconnect this browser</button></div></div>${sources}</section>`;
    } else if (!account.signed_in) {
      const custom = server !== DEFAULT_SERVER ? `<p class="muted small">Using the server ${esc(server.replace(/^https?:\/\//, ''))}. Change it in Settings, under Advanced.</p>` : '';
      html = `<section class="narrow"><div class="card welcome"><span class="welcome-mark">${markSvg(44)}</span><h1>Sign in to RZN</h1><p class="lede">Connect this browser to your RZN account to save the pages you choose and keep them searchable.</p>${error}<div class="actions"><button class="primary" data-sign-in>${signInError ? 'Try again' : 'Sign in to RZN'}</button></div><p class="muted small">A sign-in page opens in a new tab. After signing in, come back here to choose if RZN may do tasks in this browser.</p>${custom}</div>${sources}</section>`;
    } else {
      const status = stopped ? `<span class="chip ${revoked ? 'bad' : 'warn'}">${revoked ? 'Signed out from the app' : 'Inactive'}</span>` : '<span class="chip ok">Connected</span>';
      const fa: FleetAccounts | undefined = account.fleet_accounts;
      if (fa && !fa.setup_done && !stopped) {
        // The first sign-in lands here: the person adds accounts before anything is read or run.
        const email: EmailAlertsView = await readEmailAlerts(call);
        const pool = await readPool(call);
        html = `<section class="narrow"><header class="page-head"><h1>Add your accounts</h1><p class="lede">You are signed in to RZN as ${esc(who)}. Choose the site accounts RZN may use in this browser.</p></header>${error}${sources}${pool ? poolConsentCard(pool) : ''}${accountsCard(fa, view, !pool)}${typeof account.notify === 'boolean' ? `<div class="card"><label class="check"><input type="checkbox" data-notify ${account.notify ? 'checked' : ''}> <b>Notify me when RZN needs me</b></label><p class="muted small">A browser notification, at most once a day for each thing, when a site needs you to sign in again or RZN needs your attention. You can change this in Settings.</p></div>` : ''}${emailAlertsCard(email)}<div class="actions"><button class="primary" data-finish-setup>Done</button></div></section>`;
      } else {
        const pool = stopped ? null : await readPool(call);
        const banner = stopped ? `<div class="banner ${revoked ? 'bad' : 'warn'}" role="status"><p><b>This browser is ${revoked ? 'signed out from the app' : 'inactive'}.</b> Sign in again to keep saving pages.</p><button class="primary" data-sign-in>Sign in again</button></div>` : '';
        const initial = (who.match(/[a-z0-9]/i)?.[0] || '?').toUpperCase();
        html = `<section class="narrow"><header class="page-head"><h1>Account</h1></header>${banner}${loginWallsBanner(account.fleet?.login_walls ?? [])}${update}${selfUpdate}${error}
<div class="card user"><span class="avatar lg">${esc(initial)}</span><div class="user-text"><span class="label">Signed in as</span><span class="user-email">${esc(who)}</span><span class="muted small">This browser: ${esc(account.device_name || 'this browser')} · ${esc(server.replace(/^https?:\/\//, ''))}</span></div>${status}<button data-sign-out title="Sign out of RZN in this browser only">Sign out</button></div>
${sources}${pool ? poolAccountCard(pool) : ''}${fa ? accountsCard(fa, view) : ''}</section>`;
      }
    }
    if (busy || disposed || version !== renderVersion || !show(html)) return;
    saves.refresh();
    const toggle = (selector: string, method: string, params: (checked: boolean) => Record<string, unknown>) => {
      const box = root.querySelector<HTMLInputElement>(selector);
      box?.addEventListener('change', () => saves.save(selector, { method, params: params(box.checked) }));
    };
    toggle('[data-local-source]', 'account.set_source', enabled => ({ source: 'local', enabled }));
    toggle('[data-notify]', 'account.set_notify', on => ({ on }));
    toggle('[data-pool]', 'account.set_pool', join => ({ join }));
    toggle('[data-email-alerts]', 'account.set_email_alerts', enabled => ({ enabled }));
    root.querySelector('[data-cloud-source]')?.addEventListener('click', () =>
      saves.save('[data-cloud-source]', { method: 'account.set_source', params: { source: 'cloud', enabled: !account.sources.cloud } }));
    root.querySelector('[data-resume]')?.addEventListener('click', () =>
      saves.save('[data-source-settings]', { method: 'account.set_paused', params: { paused: false } }));
    root.querySelector('[data-sign-in]')?.addEventListener('click', () => beginSignIn(server, account.enrolled));
    root.querySelector('[data-add-browser]')?.addEventListener('click', async () => {
      busy = true;
      try { await call('account.add_browser', {}); busy = false; await render(); }
      catch (cause) { busy = false; await render(`Couldn't reconnect this browser. ${friendly(cause, 'RZN account').line}`); }
    });
    root.querySelector('[data-sign-out]')?.addEventListener('click', async () => {
      if (!confirm('Sign out of RZN in this browser? Pages stop saving here until you sign in again.')) return;
      await call('account.sign_out', {}); await render();
    });
    root.querySelector('[data-finish-setup]')?.addEventListener('click', async () => {
      try { await call('account.finish_setup', {}); await render(); }
      catch (cause) { await render(`Couldn't finish. ${friendly(cause, 'RZN account').line}`); }
    });
    wireAccounts(root, call, view, async message => { shown = ''; await render(message); }, saves.save, saves.refresh, account.fleet_accounts?.added ?? []);
  };
  const saves = accountSaves(root, call, render, view.checking);
  const pending = pendingSignIn();
  if (pending) {
    route.query.delete('signin');
    if ('starting' in pending) void beginSignIn(pending.starting, pending.enrolled);
    else void beginSignIn(DEFAULT_SERVER);
  } else {
    if (route.query.get('signin') === '1') progress();
    await render();
  }
  const poll = async () => { if (document.visibilityState !== 'hidden') await render(); if (!disposed) timer = setTimeout(poll, 5_000); };
  timer = setTimeout(poll, 5_000);
  return () => { disposed = true; if (timer) clearTimeout(timer); };
}
