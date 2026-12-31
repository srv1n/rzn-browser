// The Activity page: what RZN ran in this browser and a test run, answered by the extension's own
// worker (fleet/activity.ts through `account.activity` / `account.test_run`), so it works with no
// helper. The list refreshes every 5 s; the test-run form is left alone so typing is not lost.
import { friendly } from '../../ui/errors';
import { standaloneCall } from '../account/standalone';
import { activityLog, type ActivityEntry, type TestableWorkflow } from '../../fleet/activity';
import { dot, duration, esc, relativeTime, RpcClient } from '../shared';

type ActivityView = { scoped?: boolean; revoked?: boolean; clearNonce?: string; entries: ActivityEntry[]; workflows: TestableWorkflow[]; running: boolean; helper: boolean };

const KIND_LABEL: Record<string, string> = { job: 'Job', test: 'Test run', check: 'Account check' };

function delivery(entry: ActivityEntry): string {
  switch (entry.delivery) {
    case 'delivery_quota': return 'No space to keep this result for delivery.';
    case 'delivery_expired': return 'Delivery expired. The saved result was removed.';
    case 'delivery_refused': return 'Delivery was refused. The saved result was removed.';
    case 'delivery_revoked': return 'Device access changed. The saved result was removed.';
    case 'delivery_pending': return 'Waiting to deliver this result to the requesting device.';
    case 'delivered': return 'Result delivered to the requester.';
  }
  return '';
}

export function detail(entry: ActivityEntry): string {
  if (entry.status === 'succeeded') {
    const count = entry.items === null ? '' : `${entry.items} item${entry.items === 1 ? '' : 's'}`;
    return [count, entry.message].filter(Boolean).join(' · ');
  }
  const parts = [entry.error_class, entry.failing_step === null ? '' : `step ${entry.failing_step}`].filter(Boolean).join(' · ');
  return [parts, entry.message].filter(Boolean).join(': ');
}

export function activityTable(entries: ActivityEntry[], now = Date.now(), opened?: ActivityEntry): string {
  if (!entries.length) return '<div class="card empty"><p class="lede">Nothing has run in this browser yet.</p><p class="muted small">Jobs, test runs and account checks show up here as they finish.</p></div>';
  const rows = entries.map((e, i) => {
    const text = detail(e);
    const open = opened?.id === e.id && opened.kind === e.kind;
    return `<tr data-row="${i}" data-activity="${esc(e.id)}"><td class="when">${relativeTime(e.finished_at_ms, now)}</td><td><span class="chip">${esc(KIND_LABEL[e.kind] || e.kind)}</span></td><td><button data-toggle aria-expanded="${open}">${open ? '▾' : '▸'} ${esc(e.workflow_id)}</button></td><td><span class="status">${dot(e.status)} ${esc(e.status)}</span></td><td>${duration(e.started_at_ms, e.finished_at_ms)}</td><td class="small" title="${esc(text)}">${esc(text.length > 160 ? `${text.slice(0, 160)}…` : text)}</td><td class="small">${esc(delivery(e))}</td></tr>
${open ? `<tr><td colspan="7"><button data-copy-entry>Copy</button><pre data-record>${esc(JSON.stringify(e, null, 2))}</pre></td></tr>` : ''}`;
  }).join('');
  return `<div class="table-wrap"><table><thead><tr><th>When</th><th>Kind</th><th>Task</th><th>Result</th><th>Took</th><th>Detail</th><th>Delivery</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function paramFields(workflow: TestableWorkflow | undefined): string {
  if (!workflow) return '';
  if (!workflow.params.length) return '<p class="muted small">This task takes no inputs.</p>';
  return `<div class="parameter-grid">${workflow.params.map(p => {
    const control = p.choices.length
      ? `<select data-param="${esc(p.name)}">${p.required ? '' : '<option value=""></option>'}${p.choices.map(c => `<option value="${esc(c)}" ${c === p.default ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>`
      : `<input data-param="${esc(p.name)}" value="${esc(p.default)}" spellcheck="false" autocomplete="off">`;
    return `<label class="parameter-field"><span class="parameter-label">${esc(p.name)} <span class="${p.required ? 'required-mark' : 'optional-mark'}">${p.required ? 'required' : 'optional'}</span></span>${control}<small class="field-help">${esc(p.description)}</small></label>`;
  }).join('')}</div>`;
}

function testCard(view: ActivityView, selected: string): string {
  if (!view.workflows.length) return '<div class="card"><div class="card-head"><h2>Test run</h2><p>Sign in to RZN in this browser and the read-only tasks it can run show up here.</p></div></div>';
  const options = view.workflows.map(w => `<option value="${esc(w.workflow_id)}" ${w.workflow_id === selected ? 'selected' : ''}>${esc(w.workflow_id)}</option>`).join('');
  return `<div class="card"><div class="card-head"><h2>Test run</h2><p>Run one read-only task in this browser now. It opens the site in a window, reads, and closes it. The result stays here; nothing is sent to RZN.</p></div>
<div class="stack tight"><label class="field"><span class="field-label">Task</span><select data-test-workflow>${options}</select></label>
<div data-test-params>${paramFields(view.workflows.find(w => w.workflow_id === selected))}</div>
<div class="test-actions"><button class="primary" data-test-run>Run</button><span class="muted small" data-test-status></span></div>
<pre data-test-output hidden></pre></div></div>`;
}

export async function mountActivity(root: HTMLElement, call: RpcClient = standaloneCall): Promise<() => void> {
  let view: ActivityView;
  try { view = await call<ActivityView>('account.activity', {}); }
  catch (cause) {
    const { title, line } = friendly(cause, 'RZN activity');
    root.innerHTML = `<section class="narrow"><div class="card empty"><h1>${esc(title)}</h1><p class="lede">${esc(line)}</p></div></section>`;
    return () => undefined;
  }
  let selected = view.workflows[0]?.workflow_id ?? '';
  root.innerHTML = `<section><header class="page-head"><h1>Activity</h1><p class="lede">What RZN ran in this browser, newest first. This browser keeps up to 200 summaries for seven days.</p></header>
${view.scoped ? '<button data-clear-history>Clear local history</button> <span role="status" data-clear-result></span><p class="muted small">Only summaries for this account will be cleared. Pending deliveries are unaffected.</p>' : ''}
${testCard(view, selected)}
<div class="section-heading"><h2>Recent</h2><span class="section-count" data-activity-count>${view.entries.length}</span>
<span role="status" data-log-status></span><div><button data-copy-log>Copy</button> <button data-save-log>Save log</button></div></div>
<div data-activity-list>${activityTable(view.entries)}</div></section>`;

  const list = root.querySelector<HTMLElement>('[data-activity-list]');
  const count = root.querySelector<HTMLElement>('[data-activity-count]');
  let opened: ActivityEntry | undefined;
  let shown = activityTable(view.entries);
  const copy = root.querySelector<HTMLButtonElement>('[data-copy-log]')!;
  const save = root.querySelector<HTMLButtonElement>('[data-save-log]')!;
  const notice = root.querySelector<HTMLElement>('[data-log-status]')!;
  const draw = () => {
    const html = activityTable(view.entries, Date.now(), opened);
    if (list && html !== shown) { shown = html; list.innerHTML = html; }
    copy.disabled = save.disabled = !view.entries.length;
    if (count) count.textContent = String(view.entries.length);
  };
  draw();
  list?.addEventListener('click', event => {
    const target = event.target as Element;
    const row = target.closest<HTMLElement>('[data-row]');
    if (row) {
      opened = row.querySelector('[aria-expanded=true]') ? undefined : view.entries[Number(row.dataset.row)];
      draw();
      if (target.closest('button')) list.querySelector<HTMLButtonElement>(`[data-row="${row.dataset.row}"] button`)?.focus();
    }
  });
  const clear = root.querySelector<HTMLButtonElement>('[data-clear-history]');
  const feedback = root.querySelector<HTMLElement>('[data-clear-result]');
  const syncAccount = (next: ActivityView) => {
    if (clear) clear.disabled = !next.clearNonce || !next.entries.length;
    if (feedback && next.revoked) feedback.textContent = 'Device access was revoked. Pending results were removed.';
    else if (feedback && feedback.textContent?.startsWith('Device access')) feedback.textContent = '';
  };
  syncAccount(view);
  let revision = 0;
  const refresh = async () => {
    const request = ++revision;
    try {
      const next = await call<ActivityView>('account.activity', {});
      if (request !== revision) return;
      if (next.clearNonce !== view.clearNonce || !next.entries.some(e => e.id === opened?.id && e.kind === opened.kind)) opened = undefined;
      view = next;
      syncAccount(next);
      draw();
      return true;
    } catch {
      if (request !== revision) return;
      opened = undefined;
      view = { ...view, entries: [], clearNonce: undefined };
      syncAccount(view);
      draw();
    }
  };

  const share = async (action: 'save' | 'copy' | 'entry') => {
    const nonce = view.clearNonce;
    const record = list?.querySelector('[data-record]')?.textContent;
    if (!await refresh() || nonce !== view.clearNonce || !view.entries.length ||
        (action === 'entry' && (!record || record !== list?.querySelector('[data-record]')?.textContent))) {
      notice.textContent = 'Activity changed. Check the list and try again.';
      return;
    }
    const text = action === 'entry' ? record! : activityLog(view.entries, chrome.runtime.getManifest().version);
    if (action === 'save') {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      link.download = 'rzn-activity.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
    } else {
      try { await navigator.clipboard.writeText(text); notice.textContent = 'Copied.'; }
      catch { notice.textContent = 'Could not copy. Try Save log.'; }
    }
  };
  copy.onclick = () => void share('copy');
  save.onclick = () => void share('save');
  list?.addEventListener('click', event => {
    if ((event.target as Element).closest('[data-copy-entry]')) void share('entry');
  });

  clear?.addEventListener('click', async () => {
    if (!view.clearNonce || !feedback) return;
    clear.disabled = true;
    try {
      await call('account.clear_activity', {nonce: view.clearNonce});
      feedback.textContent = 'Local history cleared.';
    } catch {
      feedback.textContent = 'History was not cleared. Check the current account and retry.';
    }
    await refresh();
  });

  const picker = root.querySelector<HTMLSelectElement>('[data-test-workflow]');
  const params = root.querySelector<HTMLElement>('[data-test-params]');
  picker?.addEventListener('change', () => {
    selected = picker.value;
    if (params) params.innerHTML = paramFields(view.workflows.find(w => w.workflow_id === selected));
  });
  const button = root.querySelector<HTMLButtonElement>('[data-test-run]');
  const status = root.querySelector<HTMLElement>('[data-test-status]');
  const output = root.querySelector<HTMLElement>('[data-test-output]');
  button?.addEventListener('click', async () => {
    const values: Record<string, string> = {};
    root.querySelectorAll<HTMLInputElement>('[data-param]').forEach(input => { values[input.dataset.param || ''] = input.value; });
    button.disabled = true;
    if (status) status.textContent = 'Running…';
    if (output) output.hidden = true;
    try {
      const result = await call<{ entry: ActivityEntry | null; output: string }>('account.test_run', { workflow_id: selected, params: values });
      const entry = result.entry;
      if (status) status.textContent = entry ? `${entry.status} in ${duration(entry.started_at_ms, entry.finished_at_ms)}${detail(entry) ? ` · ${detail(entry)}` : ''}` : 'Finished.';
      if (output && result.output) { output.textContent = result.output; output.hidden = false; }
    } catch (cause) {
      if (status) status.textContent = cause instanceof Error ? cause.message : 'The test run failed.';
    } finally {
      button.disabled = false;
      await refresh();
    }
  });

  let disposed = false; let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => { if (document.visibilityState !== 'hidden') await refresh(); if (!disposed) timer = setTimeout(poll, 5_000); };
  timer = setTimeout(poll, 5_000);
  return () => { disposed = true; if (timer) clearTimeout(timer); };
}
