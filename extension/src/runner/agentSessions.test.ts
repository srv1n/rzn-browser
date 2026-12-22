import { afterEach, expect, it, vi } from 'vitest';
import { MemoryKeyValueStore } from '../fleet/catalog';
import { createJobGate } from '../fleet/gate';
import { createSiteQueue } from '../fleet/queue';
import { OwnedWorkflowTabs, type OwnedTabBrowser, type WorkTabPage } from '../workflowTabLifecycle';
import { createAgentSessions } from './agentSessions';
import type { BrokerSessionLifetime, ManagedTabGuard } from './index';

const alpha = 'https://alpha.example/work';
const beta = 'https://beta.example/work';
const gamma = 'https://gamma.example/work';

function signal() {
  let fire!: () => void;
  const wait = new Promise<void>(resolve => { fire = resolve; });
  return { wait, fire };
}

function fixture() {
  const kv = new MemoryKeyValueStore();
  const newQueue = () => createSiteQueue(createJobGate(kv), kv);
  const queue = newQueue();
  let nextTab = 1;
  let nextDocument = 0;
  const page = (url: string): WorkTabPage => ({ url, documentId: `${++nextDocument}`, account: null,
    dirty: false, blocked: false, ready: true, homeReady: false });
  const pages = new Map([[1, page(alpha)]]);
  const created: number[] = [];
  const closed: number[] = [];
  const navigated: string[] = [];
  const requests: Array<{ cmd: string; tabId?: number }> = [];
  let redirect: string | undefined;
  let slowStep: ReturnType<typeof signal> | undefined;
  const browser: OwnedTabBrowser = {
    async create(url) {
      const id = ++nextTab;
      pages.set(id, page(url));
      created.push(id);
      return { id, windowId: id };
    },
    async check(id, windowId, url) {
      const candidate = pages.get(id);
      return id === windowId && candidate?.url === url ? candidate : null;
    },
    async navigate(id, url) {
      navigated.push(url);
      const next = page(redirect ?? url);
      pages.set(id, next);
      tabs.documentCommitted(id, next.url, next.documentId);
    },
    async wait() {},
    async close(id) {
      closed.push(id);
      pages.delete(id);
    },
    async abortClose(id, _, stillOwned) {
      if (!stillOwned()) return false;
      await browser.close(id);
      return true;
    },
  };
  const tabs = new OwnedWorkflowTabs(browser);
  const enabled = vi.fn(() => true);
  const dispatch = vi.fn(async ({ cmd, payload }, id: string, guard?: ManagedTabGuard, lifetime?: BrokerSessionLifetime) => {
    if (!lifetime?.current() || id !== lifetime.id) throw new Error('missing current broker capability');
    if (cmd === 'session_open') return { success: true, result: { session_id: id } };
    if (!guard || payload.current_tab_id !== guard.tabId || guard.tabId === 1) throw new Error('not the owned tab');
    guard.assertCurrent();
    requests.push({ cmd, tabId: guard.tabId });
    if (cmd === 'execute_step') await slowStep?.wait;
    return { success: true, result: { tabId: guard.tabId, url: pages.get(guard.tabId)?.url } };
  });
  const abortSession = vi.fn(async () => true);
  const worker = (fresh = false) => createAgentSessions({ queue: fresh ? newQueue() : queue,
    tabs: fresh ? new OwnedWorkflowTabs(browser) : tabs, enabled, dispatch, abortSession });
  const sessions = worker();
  const open = (id: string, url?: string, idle_timeout_ms?: number) => sessions.handle('session_open', { session_id: id, url, idle_timeout_ms });
  const snap = (id: string, body: object = {}) => sessions.handle('get_dom_snapshot', { session_id: id, ...body });
  const nav = (id: string, url: string) => sessions.handle('execute_step', { session_id: id, step: { type: 'navigate_to_url', url } });
  const close = (id: string) => sessions.handle('session_close', { session_id: id });
  function job(id: string, site: string, wait?: ReturnType<typeof signal>) {
    const started = signal();
    const run = vi.fn(async () => { started.fire(); await wait?.wait; });
    const reply = queue.submit({ jobId: id, requester: 'desktop:paired', site, account: '', payload: null }, run);
    return { reply, run, started: started.wait };
  }
  return { queue, worker, sessions, open, snap, nav, close, job, pages, created, closed, navigated, requests, enabled, abortSession,
    redirectTo: (url: string) => { redirect = url; }, pauseStep: () => slowStep = signal() };
}

afterEach(() => { vi.useRealTimers(); });

it('session_and_job_share_site_slot: earlier jobs and waiting sessions run in the same FIFO', async () => {
  const f = fixture();
  await f.queue.ready;
  const finish = signal();
  const first = f.job('first', alpha, finish);
  await first.started;
  expect(await f.open('agent', alpha)).toMatchObject({ success: true, result: { session_id: 'agent', queue_position: 1 } });
  const waiting = f.job('after-agent', alpha);
  expect(waiting.reply.status).toBe('queued');
  await f.job('other-site', beta).started;
  const snapshot = f.snap('agent');
  expect(f.created).toEqual([]);
  finish.fire();
  expect(await snapshot).toMatchObject({ success: true, result: { tabId: 2, url: alpha } });
  expect(waiting.run).not.toHaveBeenCalled();
  expect(await f.close('agent')).toMatchObject({ success: true });
  await waiting.started;
  expect(f.closed).toEqual([2]);
  expect(f.pages.get(1)?.url).toBe(alpha);
});

it('session_and_job_share_site_slot: opposing transfers refuse, and a successful transfer retains the original slot', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.open('a', alpha);
  expect(await f.snap('a')).toMatchObject({ result: { tabId: 2 } });
  await f.open('b', beta);
  expect(await f.snap('b')).toMatchObject({ result: { tabId: 3 } });
  const opposite = await Promise.all([f.nav('a', beta), f.nav('b', alpha)]);
  expect(opposite).toEqual([expect.objectContaining({ error_code: 'session_site_busy' }), expect.objectContaining({ error_code: 'session_site_busy' })]);
  expect(f.navigated).toEqual([]);
  await f.close('b');
  expect(await f.nav('a', beta)).toMatchObject({ success: true, current_url: beta, current_tab_id: 2 });
  const firstSite = f.job('on-original', alpha);
  const secondSite = f.job('on-destination', beta);
  expect(firstSite.reply.status).toBe('queued');
  expect(secondSite.reply.status).toBe('queued');
  expect(await f.nav('a', gamma)).toMatchObject({ success: true, current_tab_id: 2 });
  await vi.advanceTimersByTimeAsync(250);
  expect(secondSite.run).toHaveBeenCalledOnce();
  expect(firstSite.run).not.toHaveBeenCalled();
  await f.close('a');
  await firstSite.started;
  expect(f.closed).toEqual([3, 2]);
});

it('session_and_job_share_site_slot: a redirect cannot grant a different destination or run another step', async () => {
  const f = fixture();
  await f.open('agent', alpha);
  await f.snap('agent');
  f.redirectTo(gamma);
  expect(await f.nav('agent', beta)).toMatchObject({ error_code: 'session_destination_unverified' });
  expect(await f.snap('agent')).toMatchObject({ error_code: 'session_lost' });
  expect(f.requests).toEqual([{ cmd: 'get_dom_snapshot', tabId: 2 }]);
  expect(f.pages.get(2)?.url).toBe(gamma);
  expect(f.closed).toEqual([]);
  await Promise.all([f.job('on-original', alpha).started, f.job('on-redirect-source', beta).started]);
});

it('session_steps_own_tab_only: an unbound session requires navigation and rejects other tab claims', async () => {
  const f = fixture();
  await f.open('agent');
  expect(await f.snap('agent')).toMatchObject({ error_code: 'session_url_required' });
  expect(f.created).toEqual([]);
  expect(await f.nav('agent', alpha)).toMatchObject({ success: true, current_tab_id: 2 });
  expect(await f.snap('agent', { current_tab_id: 1 })).toMatchObject({ error_code: 'session_tab_mismatch' });
  expect(await f.sessions.handle('execute_step', { session_id: 'agent', step: { type: 'switch_to_tab', tab_identifier: '1' } }))
    .toMatchObject({ error_code: 'session_tab_mismatch' });
  expect(await f.sessions.handle('get_dom_snapshot', { session_id: 'agent' }, 500, 'other-port')).toMatchObject({ error_code: 'session_lost' });
  expect(await f.snap('agent')).toMatchObject({ success: true, result: { tabId: 2 } });
  await f.close('agent');
  expect(f.pages.get(1)?.url).toBe(alpha);
});

it('session_idle_timeout: idle cleanup closes the work tab and frees its site', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.open('agent', alpha, 300);
  await f.snap('agent');
  const queued = f.job('waiting', alpha);
  await vi.advanceTimersByTimeAsync(299);
  expect(queued.run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(queued.run).toHaveBeenCalledOnce();
  expect(f.closed).toEqual([2]);
  expect(await f.snap('agent')).toMatchObject({ error_code: 'session_lost' });
});

it('session_stop_from_popup: Stop fences a running step before the queued job starts', async () => {
  const f = fixture();
  await f.open('agent', alpha);
  await f.snap('agent');
  const slow = f.pauseStep();
  const step = f.sessions.handle('execute_step', { session_id: 'agent', step: { type: 'click', selector: 'button' } });
  await vi.waitFor(() => expect(f.requests.at(-1)?.cmd).toBe('execute_step'));
  const queued = f.job('waiting', alpha);
  expect(f.sessions.list()).toMatchObject([{ id: 'agent', site: 'alpha.example', status: 'running' }]);
  expect(await f.sessions.stop('agent')).toBe(true);
  await queued.started;
  expect(f.abortSession).toHaveBeenCalledOnce();
  expect(f.closed).toEqual([2]);
  slow.fire();
  expect(await step).toMatchObject({ error_code: 'session_lost' });
  expect(f.sessions.list()).toEqual([]);
});

it('session_lost_after_restart and session_respects_local_guard: no replay and no admission when disabled', async () => {
  const f = fixture();
  f.enabled.mockReturnValueOnce(false);
  expect(await f.open('disabled', alpha)).toMatchObject({ error_code: 'local_jobs_disabled' });
  expect(f.created).toEqual([]);
  await f.open('agent', alpha);
  await f.snap('agent');
  const replacement = f.worker(true);
  expect(await replacement.handle('execute_step', { session_id: 'agent', step: { type: 'click', selector: 'button' } }))
    .toMatchObject({ error_code: 'session_lost' });
  expect(f.requests).toEqual([{ cmd: 'get_dom_snapshot', tabId: 2 }]);
  await f.close('agent');
});

it('cancelling a request names the page step sent for it and stops one still waiting', async () => {
  const f = fixture();
  await f.open('agent', alpha);
  await f.snap('agent');
  const slow = f.pauseStep();
  const click = (requestId: string) => f.sessions.handle('execute_step',
    { session_id: 'agent', step: { type: 'click_element', selector: '#go' } }, undefined, undefined, requestId);
  const running = click('wire-1');
  const waiting = click('wire-2');
  await vi.waitFor(() => expect(f.requests.filter(r => r.cmd === 'execute_step')).toHaveLength(1));
  expect(f.sessions.cancelRequest('wire-1')).toMatch(/^agent-/);
  expect(f.sessions.cancelRequest('wire-2')).toBeUndefined();
  expect(f.sessions.cancelRequest('unknown')).toBeUndefined();
  slow.fire();
  await running;
  expect(await waiting).toMatchObject({ success: false, error_code: 'RUN_CANCELLED' });
  expect(f.requests.filter(r => r.cmd === 'execute_step')).toHaveLength(1);
});
