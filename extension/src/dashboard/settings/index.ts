import { assetDir } from '../../assetPath';
import type { UpdateOutcome, UpdaterRecord } from '../../fleet/updater';
import { avatar } from '../../ui/brand';
import { friendly } from '../../ui/errors';
import { DashboardRoute, esc, relativeTime, RpcClient } from '../shared';
import { standaloneCall } from '../account/standalone';
import { isBank, savedSites, setSite, siteName } from '../../saved/sites';
import { emailAlertsControl, readEmailAlerts, wireEmailAlerts } from '../account/email_alerts';

const field = (label: string, control: string, help = '') => `<label class="field"><span class="field-label">${label}</span>${control}${help ? `<small class="field-help">${help}</small>` : ''}</label>`;
const check = (name: string, on: boolean, label: string) => `<label class="check"><input name="${name}" type="checkbox" ${on ? 'checked' : ''}> ${label}</label>`;
const card = (title: string, help: string, body: string, extra = '') => `<div class="card ${extra}"><div class="card-head"><div class="card-title"><h2>${title}</h2><span class="save-note" data-save-note role="status"></span></div>${help ? `<p>${help}</p>` : ''}</div>${body}</div>`;

const updateResults: Record<UpdateOutcome, string> = {
  written: 'Update downloaded. The extension will reload when idle.',
  current: 'Your extension is up to date.',
  offline: 'Couldn’t reach RZN. Check your connection and try again.',
  bad_signature: 'RZN couldn’t verify the update. Nothing was installed.',
  incompatible: 'This update isn’t compatible. RZN will check again later.',
  manual: 'Automatic update failed. Open Account and choose Update RZN.',
  disabled: '',
};

function aboutCard() {
  const manifest = globalThis.chrome?.runtime?.getManifest?.();
  if (!manifest) return '';
  const published = !!assetDir(manifest);
  return card('About', published ? 'Published copy' : 'Developer copy', `
    <dl class="facts">
      <dt>Extension version</dt><dd><code>${esc(manifest.version)}</code></dd>
      <dt>Latest published</dt><dd><code data-latest>Unknown</code></dd>
      <dt>Last checked</dt><dd data-checked>Never</dd>
    </dl>
    ${published ? '<button type="button" class="facts-note" data-update>Check for updates</button>' :
      '<p class="facts-note">This copy does not update itself. In <code>chrome://extensions</code>, load <code>Downloads/rzn-extension</code> without removing this copy first.</p>'}
    <div role="status" data-update-result></div>`);
}

function wireAbout(root: HTMLElement) {
  const result = root.querySelector<HTMLElement>('[data-update-result]');
  if (!result) return;
  const button = root.querySelector<HTMLButtonElement>('[data-update]');
  let revision = 0;
  async function refresh(check: boolean) {
    const request = ++revision;
    if (button) button.disabled = check;
    if (check) result!.textContent = 'Checking for updates…';
    try {
      const info: UpdaterRecord & { outcome?: UpdateOutcome } =
        await chrome.runtime.sendMessage({ cmd: 'extension_update', check });
      if (request !== revision) return;
      if (!info || (check && !info.outcome)) throw new Error();
      root.querySelector<HTMLElement>('[data-latest]')!.textContent = info.latest_version || 'Unknown';
      root.querySelector<HTMLElement>('[data-checked]')!.textContent =
        info.last_check_ms ? new Date(info.last_check_ms).toLocaleString() : 'Never';
      result!.textContent = info.outcome ? updateResults[info.outcome] : '';
    } catch {
      if (request === revision) result!.textContent = 'Couldn’t check for updates. Try again later.';
    } finally {
      if (button && request === revision) button.disabled = false;
    }
  }
  button?.addEventListener('click', () => refresh(true));
  void refresh(false);
}

/** This browser's account (the extension holds it) and the helper's facts, for Advanced; absent when either does not answer. */
async function facts(call: RpcClient, own: RpcClient): Promise<{ account: any; snapshot: any }> {
  const [account, snapshot] = await Promise.allSettled([own<any>('account.status', {}), call<any>('status.snapshot', {})]);
  return { account: account.status === 'fulfilled' ? account.value : {}, snapshot: snapshot.status === 'fulfilled' ? snapshot.value : {} };
}

type Site = { site: string; on: boolean };

const siteRow = ({ site, on }: Site, i: number) => `<li class="site-row">${avatar(site, 'site')}<label class="site-label" for="site-${i}">${esc(site)}</label><input id="site-${i}" class="switch" type="checkbox" role="switch" data-site="${esc(site)}" ${on ? 'checked' : ''} aria-label="Save pages from ${esc(site)}"></li>`;
const siteRows = (sites: Site[]) => sites.length ? sites.map(siteRow).join('') : '<li class="site-empty">No sites yet. Add one below, or open a site, press the RZN button and turn on “Save everything here”.</li>';

/** How a field's control maps to its settings value; null when the typed value cannot be saved. */
function valueOf(input: HTMLInputElement): unknown {
  if (input.type === 'checkbox') return input.checked;
  if (input.type === 'number') { const n = input.value.trim() === '' ? NaN : Number(input.value); return Number.isFinite(n) ? n : null; }
  return input.value.trim();
}

export async function mountSettings(root: HTMLElement, call: RpcClient, _route: DashboardRoute, options: { own?: RpcClient } = {}): Promise<() => void> {
  // The RZN app's settings; absent without the app, and then so are the cards that change them.
  let current: any = await call('settings.get', {}).catch(() => null);
  // The extension's own "Notify me when RZN needs me" switch; absent when the extension does not answer.
  const own = options.own || standaloneCall;
  const notify: { on: boolean } | null = await own<any>('account.get_notify', {}).then(r => ({ on: r?.on !== false })).catch(() => null);
  const email = await readEmailAlerts(own);
  const { account, snapshot } = await facts(call, own);
  const label = (state:any) => state.signed_in ? 'Signed in as ' + (state.user_email || state.user_id || 'your account') : 'Sign in to RZN';
  const identity = '<p><a data-identity href="#account">' + esc(label(account)) + '</a></p>';
  function watchIdentity() {
    const changes = globalThis.chrome?.storage?.onChanged;
    let revision = 0;
    const update = async (keys:Record<string,unknown>, area:string) => {
      if (area !== 'local' || !('rzn_fleet_account' in keys)) return;
      const version = ++revision;
      const link = root.querySelector('[data-identity]');
      if (!link) return;
      link.textContent = 'Account';
      const state = await own<any>('account.status', {}).catch(()=>({}));
      if (version !== revision) return;
      link.textContent = label(state);
      for (const field of ['device_id','server_url']) {
        const value = root.querySelector(`[data-account-field="${field}"]`);
        if (value) value.textContent = state[field] || '—';
      }
    };
    changes?.addListener(update);
    return () => changes?.removeListener(update);
  }
  // Switched-off rows stay listed until the page reloads, so a slip can be undone.
  const sites: Site[] = (await savedSites()).map(site => ({ site, on: true }));
  root.innerHTML = `<section class="narrow"><header class="page-head"><h1>Settings</h1>${identity}<p class="lede">Changes are saved as you make them.</p></header>
<form data-settings>
${card('Sites I always save', 'Pages you open on these sites are saved for you. Other pages are saved only when you press “Save this page”.', `
<ul class="site-list" data-site-list>${siteRows(sites)}</ul>
<div class="add-site"><input data-add-site type="text" placeholder="example.com" aria-label="Add a site" autocomplete="off" spellcheck="false"><button type="button" data-add>Add site</button></div>
<small class="field-help">Adding example.com also covers news.example.com.</small>`)}
${notify ? card('Notifications', 'A browser notification when a site needs you to sign in again or RZN needs your attention. At most one a day for each thing, and a single failed task never notifies.', `<label class="check"><input type="checkbox" data-notify ${notify.on ? 'checked' : ''}> Notify me when RZN needs me</label>`) : ''}
${card('Email', 'RZN can email you when your browser stops working for it.', emailAlertsControl(email))}
${aboutCard()}
<details class="advanced" data-advanced><summary><span class="summary-text"><b>Advanced</b><span>Server, this browser's details, history and tools</span></span></summary>
<div class="advanced-body">
${card('This browser', '', `<dl class="facts"><dt>Browser ID</dt><dd><code data-account-field="device_id">${esc(account.device_id || '—')}</code></dd><dt>Server</dt><dd><code data-account-field="server_url">${esc(account.server_url || '—')}</code></dd><dt>Last check-in</dt><dd>${relativeTime(account.fleet?.last_check_in_ms)}</dd>${account.helper_access !== 'absent' && snapshot.supervisor_version ? `<dt>Helper version</dt><dd><code>${esc(snapshot.supervisor_version)}</code></dd>` : ''}</dl>`)}
${current ? `${card('Server', '', `${field('RZN server', `<input name="server_url" placeholder="https://app.rzn.ai" value="${esc(current.server_url || '')}">`, 'Empty uses https://app.rzn.ai. After changing it, sign in again on the Account page.')}`)}` : ''}
${card('Remote tasks', '', `<div class="stack tight">
<label class="check"><input data-pause type="checkbox" ${account.paused ?? snapshot.paused ? 'checked' : ''}> Pause tasks in this browser and in every other one on this computer that uses the RZN app</label>
${current ? check('fleet_keep_window_on_failure', current.fleet_keep_window_on_failure, 'Keep the window open when a remote task fails') : ''}
</div>`)}
${current ? `${card('History', '', `<div class="pair">
${field('Runs to retain', `<input name="run_retention_count" type="number" min="10" max="10000" value="${esc(current.run_retention_count)}">`)}
${field('Retention days', `<input name="run_retention_days" type="number" min="1" max="365" value="${esc(current.run_retention_days)}">`)}
</div><p class="field-help facts-note">Poll interval: <code>${esc(current.poll_interval_seconds || 'environment-controlled')}</code> · Config path: <code>${esc(current.config_path || 'environment-controlled')}</code></p>`)}
${card('Tools', '', `<p class="tools"><a href="#runs">Runs</a><a href="#workflows">Workflows</a><a href="#logs">Logs</a></p>`)}` : ''}
</div>
</details>
</form></section>`;
  wireAbout(root);
  const form = root.querySelector<HTMLFormElement>('[data-settings]')!;
  const list = root.querySelector<HTMLElement>('[data-site-list]');
  // Each save shows its outcome in the changed control's card: a "Saved" tick that fades, or the error.
  const show = (near: HTMLElement | null, text: string, failed: boolean) => {
    const note = near?.closest<HTMLElement>('.card')?.querySelector<HTMLElement>('[data-save-note]');
    if (!note) return;
    note.textContent = text; note.className = `save-note ${failed ? 'error' : 'saved'}`;
    if (!failed) setTimeout(() => { if (note.textContent === text && note.className === 'save-note saved') note.className = 'save-note saved fade'; }, 1500);
  };
  // Saves run one after another, so a later change is never overwritten by an earlier answer.
  let queue: Promise<unknown> = Promise.resolve();
  const save = (near: HTMLElement | null, patch: () => Record<string, unknown>, undo: () => void = () => {}) => queue = queue.then(async () => {
    try { current = await call('settings.set', { patch: patch() }); show(near, 'Saved', false); }
    catch (cause) { undo(); show(near, `Couldn't save. ${friendly(cause, 'RZN settings').line}`, true); }
  });
  const saveSite = (entry: Site) => queue = queue.then(async () => {
    try { await setSite(entry.site, entry.on); show(list, 'Saved', false); }
    catch (cause) { console.warn('[RZN settings]', cause); entry.on = !entry.on; drawSites(); show(list, "Couldn't save. Please try again.", true); }
  });
  const drawSites = () => {
    if (!list) return;
    list.innerHTML = siteRows(sites);
    list.querySelectorAll<HTMLInputElement>('[data-site]').forEach(input => input.addEventListener('change', () => {
      const entry = sites.find(s => s.site === input.dataset.site); if (entry) { entry.on = input.checked; void saveSite(entry); }
    }));
  };
  drawSites();
  const addInput = root.querySelector<HTMLInputElement>('[data-add-site]');
  const add = (refocus: boolean) => {
    if (!addInput) return;
    const typed = addInput.value; addInput.value = '';
    if (!typed.trim()) return;
    const site = siteName(typed);
    if (!site) { show(list, 'That is not a site. Type one such as example.com.', true); return; }
    if (isBank(site)) { show(list, 'Pages on this site are saved only when you press “Save this page”.', true); return; }
    const entry = sites.find(s => s.site === site) ?? sites[sites.push({ site, on: true }) - 1];
    entry.on = true;
    drawSites(); void saveSite(entry);
    if (refocus) addInput.focus();
  };
  root.querySelector('[data-add]')?.addEventListener('click', () => add(true));
  addInput?.addEventListener('keydown', event => { if ((event as KeyboardEvent).key === 'Enter') { event.preventDefault(); add(true); } });
  // A typed site is added when the box loses focus, so leaving the page never drops it.
  addInput?.addEventListener('blur', () => add(false));
  // Every named field saves itself: switches and choices on change, text on blur or Enter.
  form.querySelectorAll<HTMLInputElement>('input[name]').forEach(input => {
    const name = input.name;
    const commit = () => {
      if (input.type === 'radio' && !input.checked) return;
      const value = valueOf(input);
      if (value === null) { show(input, 'Enter a number.', true); return; }
      if (value === (current[name] ?? '')) return;
      void save(input, () => ({ [name]: value }), () => { if (input.type === 'checkbox') input.checked = Boolean(current[name]); });
    };
    input.addEventListener('change', commit);
    if (input.type === 'checkbox' || input.type === 'radio') return;
    input.addEventListener('keydown', event => { if ((event as KeyboardEvent).key === 'Enter') { event.preventDefault(); commit(); } });
  });
  form.addEventListener('submit', event => event.preventDefault());
  const notifyBox = root.querySelector<HTMLInputElement>('[data-notify]');
  notifyBox?.addEventListener('change', async () => {
    try { await own('account.set_notify', { on: notifyBox.checked }); show(notifyBox, 'Saved', false); }
    catch (cause) { notifyBox.checked = !notifyBox.checked; show(notifyBox, `Couldn't save. ${friendly(cause, 'RZN settings').line}`, true); }
  });
  const emailBox = root.querySelector<HTMLInputElement>('[data-email-alerts]');
  wireEmailAlerts(root, own, message => { if (emailBox) show(emailBox, message, true); });
  root.querySelector<HTMLInputElement>('[data-pause]')?.addEventListener('change', async event => {
    const input = event.target as HTMLInputElement;
    try {
      const { helper } = await own<any>('account.set_paused', { paused: input.checked });
      if (helper) show(input, 'Saved', false);
      else show(input, `Saved for tasks from RZN. The RZN app did not answer, so tasks started on this computer ${input.checked ? 'still run until it does' : 'may stay paused'}.`, true);
    } catch (cause) { input.checked = !input.checked; show(input, `Couldn't save. ${friendly(cause, 'RZN settings').line}`, true); }
  });
  return watchIdentity();
}
