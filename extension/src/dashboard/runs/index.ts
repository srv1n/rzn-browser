import { createFileStore, FileStore } from '../../fleet/files';
import { DashboardRoute, dot, duration, esc, isPaused, relativeTime, RpcClient, statusClass } from '../shared';

type Run = { run_id: string; workflow_id: string; origin: string; status: string; started_at: number; ended_at?: number; failing_step_index?: number; error_class?: string; fingerprint?: string; error_message?: string };
type MountOptions = { navigate: (hash: string) => void; files?: FileStore };
const pageSize = 50;
const fileStore = createFileStore();
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;

// Dashboard and background share the extension's origin-private storage, so no RPC is needed.
async function download(store: FileStore, ref: string, name: string): Promise<void> {
  const file = await store.read(ref);
  if (!file) return;
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}


const originLabel = (origin: string) => origin.startsWith('fleet:') ? 'fleet' : origin;
const option = (value: string, current: string) => `<option value="${esc(value)}" ${value === current ? 'selected' : ''}>${esc(value || 'All')}</option>`;

export async function mountRuns(root: HTMLElement, call: RpcClient, route: DashboardRoute, options: MountOptions): Promise<void> {
  if (route.id) return mountDetail(root, call, route.id, options);
  let page = 0;
  let workflow = '';
  let status = '';
  let origin = '';
  let text = route.query.get('site') ? `${route.query.get('site')}/` : '';

  const render = async (): Promise<void> => {
    root.innerHTML = '<p>Loading runs…</p>';
    const [listed, health] = await Promise.all([
      call<any>('runs.list', { limit: pageSize, offset: page * pageSize, ...(workflow && { workflow_id: workflow }), ...(status && { status }), ...(origin && { origin }) }),
      call<any>('workflows.health', {}).catch(() => ({ workflows: [] })),
    ]);
    const sessions = (listed.agent_sessions ?? []).map((session: any) =>
      `<p>Agent session · ${esc(session.site || 'Waiting for a site')} · ${esc(session.status)}
        <button data-stop-agent="${esc(session.run_id)}">Stop</button></p>`).join('');
    const runs: Run[] = listed.runs || [];
    const visible = runs.filter(run => `${run.workflow_id} ${run.origin} ${run.status} ${run.run_id}`.toLowerCase().includes(text.toLowerCase()));
    const workflows = [...new Set([...(health.workflows || []).map((item: any) => item.workflow_id), ...runs.map(run => run.workflow_id)])].sort();
    const statuses = [...new Set(runs.map(run => run.status))].sort();
    const origins = [...new Set(runs.map(run => originLabel(run.origin)))].sort();
    const total = Number(listed.total || 0);
    root.innerHTML = `<section><header class="page-header"><div><h1>Runs</h1><p>Recent activity in this browser, including remote tasks.</p></div></header>${sessions}<div class="filters">
      <label class="control"><span>Workflow</span><select data-filter="workflow">${option('', workflow)}${workflows.map(value => option(value, workflow)).join('')}</select></label>
      <label class="control"><span>Status</span><select data-filter="status">${option('', status)}${statuses.map(value => option(value, status)).join('')}</select></label>
      <label class="control"><span>Origin</span><select data-filter="origin">${option('', origin)}${origins.map(value => option(value, origin)).join('')}</select></label>
      <label class="control search"><span>Find on this page</span><input type="search" data-filter="text" value="${esc(text)}" placeholder="Workflow, origin, or status"></label>
    </div>
    ${total === 0 ? '<div class="empty"><p>No runs yet.</p><a href="#workflows">Run a workflow</a></div>' : `<div class="table-wrap"><table><thead><tr><th>Status</th><th>Workflow</th><th>Origin</th><th>Started</th><th>Duration</th><th>Failing step</th></tr></thead><tbody>${visible.map(run => `<tr data-run="${esc(run.run_id)}"><td><span class="status">${dot(run.status)} ${esc(run.status)}</span></td><td>${esc(run.workflow_id)}</td><td><span class="chip">${esc(originLabel(run.origin))}</span></td><td>${relativeTime(run.started_at)}</td><td>${duration(run.started_at, run.ended_at)}</td><td>${run.status === 'failed' ? esc(run.failing_step_index ?? '—') : '—'}</td></tr>`).join('')}</tbody></table></div>`}
    <nav class="pagination"><button data-page="prev" ${page === 0 ? 'disabled' : ''}>Previous</button><span>Page ${page + 1} of ${Math.max(1, Math.ceil(total / pageSize))}</span><button data-page="next" ${(page + 1) * pageSize >= total ? 'disabled' : ''}>Next</button></nav></section>`;
    root.querySelectorAll<HTMLButtonElement>('[data-stop-agent]').forEach(button => {
      button.addEventListener('click', async () => {
        button.disabled = true;
        try { await call('runs.cancel', {run_id:button.dataset.stopAgent}); await render(); }
        catch { button.disabled = false; button.textContent = 'Retry stop'; }
      });
    });
    root.querySelectorAll<HTMLSelectElement>('select[data-filter]').forEach(select => select.addEventListener('change', () => {
      if (select.dataset.filter === 'workflow') workflow = select.value;
      if (select.dataset.filter === 'status') status = select.value;
      if (select.dataset.filter === 'origin') origin = select.value;
      page = 0; void render();
    }));
    root.querySelector<HTMLInputElement>('input[data-filter="text"]')?.addEventListener('input', event => { text = (event.target as HTMLInputElement).value; void render(); });
    root.querySelectorAll<HTMLTableRowElement>('tr[data-run]').forEach(row => row.addEventListener('click', () => options.navigate(`#runs/${encodeURIComponent(row.dataset.run!)}`)));
    root.querySelector('[data-page="prev"]')?.addEventListener('click', () => { page--; void render(); });
    root.querySelector('[data-page="next"]')?.addEventListener('click', () => { page++; void render(); });
  };
  await render();
}

async function mountDetail(root: HTMLElement, call: RpcClient, id: string, options: MountOptions): Promise<void> {
  root.innerHTML = '<p>Loading run…</p>';
  const decoded = decodeURIComponent(id);
  const [response, snapshot, history, workflows] = await Promise.all([
    call<any>('runs.get', { run_id: decoded }),
    call<any>('status.snapshot', {}).catch(() => ({ paused: false })),
    call<any>('runs.list', { limit: 200 }).catch(() => ({ runs: [] })),
    call<any>('workflows.list', {}).catch(() => ({ workflows: [] })),
  ]);
  if (!response.ok) { root.innerHTML = `<section class="empty"><h1>Run not found</h1><p>${esc(response.error)}</p></section>`; return; }
  const record: Run = response.record;
  const result = response.result || {};
  const context = await call<any>('runs.get_failure_context', { run_id: decoded }).catch(() => ({ capture_unavailable: 'Failure context could not be loaded.' }));
  const firstSeen = record.fingerprint && (history.runs || []).filter((run: Run) => run.fingerprint === record.fingerprint).sort((a: Run, b: Run) => a.started_at - b.started_at)[0]?.started_at;
  const available = (workflows.workflows || []).some((workflow: any) => workflow.workflow_id === record.workflow_id);
  const disabled = isPaused(snapshot) || !available;
  const disabledReason = isPaused(snapshot) ? 'Automation is paused.' : 'This workflow is no longer available.';
  const steps = result.steps || [];
  const store = options.files ?? fileStore;
  const files = await store.list(decoded).catch(() => []);
  root.innerHTML = `<section><a href="#runs">← All runs</a><header class="page-header"><div><h1>Run ${esc(decoded)}</h1><p>Execution detail and captured failure context.</p></div></header>
    <div class="run-meta">${dot(record.status)} ${esc(record.workflow_id)} <span class="chip">${esc(originLabel(record.origin))}</span></div>
    <h2>Steps</h2><ol class="timeline">${steps.map((step: any, index: number) => `<li class="${index === record.failing_step_index ? 'failed-step' : ''}">${dot(step.status)} <b>${esc(step.step_id || `Step ${index + 1}`)}</b> <small>${esc(step.duration_ms != null ? `${step.duration_ms}ms` : step.duration || '')}</small></li>`).join('') || '<li>No step timeline recorded.</li>'}</ol>
    ${record.error_class || record.fingerprint || record.error_message ? `<section class="error-block"><h2>Failure</h2><span class="chip ${statusClass('failed')}">${esc(record.error_class || 'unknown')}</span><p>${esc(record.error_message || result.error?.message || result.failure_summary?.message || '')}</p><code>${esc(record.fingerprint || result.failure_summary?.fingerprint || '')}</code>${firstSeen ? `<p>First seen ${relativeTime(firstSeen)}</p>` : ''}</section>` : ''}
    <section><h2>Failure context</h2>${context.console_tail ? `<details><summary>Console tail</summary><pre class="console">${esc(context.console_tail)}</pre></details>` : ''}${context.screenshot_b64 ? `<img class="failure-screenshot" alt="Failure screenshot" src="data:image/png;base64,${esc(context.screenshot_b64)}">` : ''}${context.dom_excerpt ? `<details><summary>DOM excerpt</summary><pre>${esc(context.dom_excerpt)}</pre></details>` : ''}${context.capture_unavailable ? `<p class="muted">${esc(context.capture_unavailable)}</p>` : ''}</section>
    ${files.length ? `<section><h2>Files</h2><ul class="run-files">${files.map(file => `<li>${esc(file.name)} <small>${size(file.size)}</small> <button data-download="${esc(file.ref)}" data-name="${esc(file.name)}">Download</button></li>`).join('')}</ul></section>` : ''}
    <section><h2>Result</h2><button data-copy-result>Copy JSON</button><details><summary>Show result JSON</summary><pre data-result>${esc(JSON.stringify(result, null, 2))}</pre></details></section>
    <button data-rerun ${disabled ? 'disabled title="' + esc(disabledReason) + '"' : ''}>Re-run with same params</button><p data-action-error class="error"></p></section>`;
  root.querySelectorAll<HTMLElement>('[data-download]').forEach(button => button.addEventListener('click', () => { void download(store, button.dataset.download!, button.dataset.name!); }));
  root.querySelector('[data-copy-result]')?.addEventListener('click', async () => { await navigator.clipboard?.writeText(JSON.stringify(result, null, 2)); });
  root.querySelector('[data-rerun]')?.addEventListener('click', async () => {
    const error = root.querySelector<HTMLElement>('[data-action-error]')!;
    try { const next: any = await call('runs.replay', { run_id: decoded }); options.navigate(`#runs/${encodeURIComponent(next.run_id || next.record?.run_id)}`); }
    catch (cause) { error.textContent = cause instanceof Error ? cause.message : String(cause); }
  });
}
