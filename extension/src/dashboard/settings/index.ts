import { avatar } from '../../ui/brand';
import { friendly } from '../../ui/errors';
import { DashboardRoute, esc, relativeTime, RpcClient } from '../shared';
import { standaloneCall } from '../account/standalone';
import { emailAlertsControl, readEmailAlerts, wireEmailAlerts } from '../account/email_alerts';

const field = (label: string, control: string, help = '') => `<label class="field"><span class="field-label">${label}</span>${control}${help ? `<small class="field-help">${help}</small>` : ''}</label>`;
const check = (name: string, on: boolean, label: string) => `<label class="check"><input name="${name}" type="checkbox" ${on ? 'checked' : ''}> ${label}</label>`;
const card = (title: string, help: string, body: string, extra = '') => `<div class="card ${extra}"><div class="card-head"><div class="card-title"><h2>${title}</h2><span class="save-note" data-save-note role="status"></span></div>${help ? `<p>${help}</p>` : ''}</div>${body}</div>`;

/** A typed site as the bare host the capture list holds: no scheme, path or port. */
export function siteEntry(typed: string): string {
  return typed.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#:].*$/, '').replace(/^\.+|\.+$/g, '');
}

/** This browser's account (the extension holds it) and the helper's facts, for Advanced; absent when either does not answer. */
async function facts(call: RpcClient, own: RpcClient): Promise<{ account: any; snapshot: any }> {
  const [account, snapshot] = await Promise.allSettled([own<any>('account.status', {}), call<any>('status.snapshot', {})]);
  return { account: account.status === 'fulfilled' ? account.value : {}, snapshot: snapshot.status === 'fulfilled' ? snapshot.value : {} };
}

type Site = { site: string; on: boolean };

const siteRow = ({ site, on }: Site, i: number) => `<li class="site-row">${avatar(site, 'site')}<label class="site-label" for="site-${i}">${esc(site)}</label><input id="site-${i}" class="switch" type="checkbox" role="switch" data-site="${esc(site)}" ${on ? 'checked' : ''} aria-label="Save pages from ${esc(site)}"></li>`;
const siteRows = (sites: Site[]) => sites.length ? sites.map(siteRow).join('') : '<li class="site-empty">No sites yet. Add one below, or switch a site on from the RZN button in the toolbar.</li>';

/** How a field's control maps to its settings value; null when the typed value cannot be saved. */
function valueOf(input: HTMLInputElement): unknown {
  if (input.type === 'checkbox') return input.checked;
  if (input.type === 'number') { const n = input.value.trim() === '' ? NaN : Number(input.value); return Number.isFinite(n) ? n : null; }
  return input.value.trim();
}

export async function mountSettings(root: HTMLElement, call: RpcClient, _route: DashboardRoute, options: { own?: RpcClient } = {}): Promise<() => void> {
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
  if (!current) {
    root.innerHTML = '<h1>Settings</h1>' + identity + '<p>Connect the desktop helper to change save settings.</p>';
    return watchIdentity();
  }
  // Switched-off rows stay listed until the page reloads, so a slip can be undone.
  const sites: Site[] = (current.capture_sites || []).map((site: string) => ({ site, on: true }));
  const onSites = () => sites.filter(s => s.on).map(s => s.site);
  root.innerHTML = `<section class="narrow"><header class="page-head"><h1>Settings</h1>${identity}<p class="lede">Choose which sites RZN saves and where the pages go. Changes save as you make them.</p></header>
<form data-settings>
${card('Sites', 'RZN reads the pages you open on these sites, exactly as you see them. Nothing from any other site leaves your browser.', `
<ul class="site-list" data-site-list>${siteRows(sites)}</ul>
<div class="add-site"><input data-add-site type="text" placeholder="example.com" aria-label="Add a site" autocomplete="off" spellcheck="false"><button type="button" data-add>Add site</button></div>
<small class="field-help">Subdomains are included: adding example.com also covers news.example.com.</small>`)}
${notify ? card('Notifications', 'A browser notification when a site needs you to sign in again or RZN needs your attention. At most one a day for each thing, and a single failed task never notifies.', `<label class="check"><input type="checkbox" data-notify ${notify.on ? 'checked' : ''}> Notify me when RZN needs me</label>`) : ''}
${card('Email', 'RZN can email you when your browser stops working for it.', emailAlertsControl(email))}
${card('Save to index', 'Pages from the sites above go to this RZN index.', field('Index name', `<input name="capture_index" placeholder="my-index" value="${esc(current.capture_index || '')}" spellcheck="false">`, 'Use the name of an index you can write to, such as <b>reading</b>.'))}
<details class="advanced" data-advanced><summary><span class="summary-text"><b>Advanced</b><span>Server, this browser's details, history and tools</span></span></summary>
<div class="advanced-body">
${card('This browser', '', `<dl class="facts"><dt>Device ID</dt><dd><code data-account-field="device_id">${esc(account.device_id || '—')}</code></dd><dt>Server</dt><dd><code data-account-field="server_url">${esc(account.server_url || '—')}</code></dd><dt>Last check-in</dt><dd>${relativeTime(account.fleet?.last_check_in_ms)}</dd><dt>Helper version</dt><dd><code>${esc(snapshot.supervisor_version || '—')}</code></dd></dl>`)}
${card('Server and source', '', `<div class="stack">
${field('RZN server', `<input name="server_url" placeholder="https://app.rzn.ai" value="${esc(current.server_url || '')}">`, 'Empty uses https://app.rzn.ai. After changing it, sign in again on the Account page.')}
${field('Source', `<input name="capture_source" placeholder="main" value="${esc(current.capture_source || 'main')}">`, 'The pushed source inside the index; <b>main</b> is the index&#39;s first source. Every page read and batch sent is listed in <code>capture/activity.jsonl</code>.')}
</div>`)}
${card('Remote tasks', '', `<div class="stack tight">
<label class="check"><input data-pause type="checkbox" ${account.paused ?? snapshot.paused ? 'checked' : ''}> Pause tasks in this browser and in every other one on this computer that uses the desktop helper</label>
${check('fleet_keep_window_on_failure', current.fleet_keep_window_on_failure, 'Keep the window open when a remote task fails')}
</div>`)}
${card('History', '', `<div class="pair">
${field('Runs to retain', `<input name="run_retention_count" type="number" min="10" max="10000" value="${esc(current.run_retention_count)}">`)}
${field('Retention days', `<input name="run_retention_days" type="number" min="1" max="365" value="${esc(current.run_retention_days)}">`)}
</div><p class="field-help facts-note">Poll interval: <code>${esc(current.poll_interval_seconds || 'environment-controlled')}</code> · Config path: <code>${esc(current.config_path || 'environment-controlled')}</code></p>`)}
${card('Tools', '', `<p class="tools"><a href="#runs">Runs</a><a href="#workflows">Workflows</a><a href="#logs">Logs</a></p>`)}
</div>
</details>
</form></section>`;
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
  const saveSites = () => save(list, () => ({ capture_sites: onSites() }), () => {
    // Back to what the helper holds; a site that never saved stays listed, switched off.
    const held: string[] = current.capture_sites || [];
    sites.forEach(s => { s.on = held.includes(s.site); }); drawSites();
  });
  const drawSites = () => {
    if (!list) return;
    list.innerHTML = siteRows(sites);
    list.querySelectorAll<HTMLInputElement>('[data-site]').forEach(input => input.addEventListener('change', () => {
      const entry = sites.find(s => s.site === input.dataset.site); if (entry) entry.on = input.checked; void saveSites();
    }));
  };
  drawSites();
  const addInput = root.querySelector<HTMLInputElement>('[data-add-site]');
  const add = (refocus: boolean) => {
    if (!addInput) return;
    const site = siteEntry(addInput.value); addInput.value = '';
    if (!site) return;
    const existing = sites.find(s => s.site === site);
    if (existing) existing.on = true; else sites.push({ site, on: true });
    drawSites(); void saveSites();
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => { clearTimeout(timer); timer = undefined; commit(); };
    input.addEventListener('change', flush);
    if (input.type === 'checkbox' || input.type === 'radio') return;
    input.addEventListener('keydown', event => { if ((event as KeyboardEvent).key === 'Enter') { event.preventDefault(); flush(); } });
    // The index name also saves while typing, half a second after the last key.
    if (name === 'capture_index') input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(flush, 500); });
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
      else show(input, `Saved for tasks from RZN. The desktop helper did not answer, so tasks started on this computer ${input.checked ? 'still run until it does' : 'may stay paused'}.`, true);
    } catch (cause) { input.checked = !input.checked; show(input, `Couldn't save. ${friendly(cause, 'RZN settings').line}`, true); }
  });
  return watchIdentity();
}
