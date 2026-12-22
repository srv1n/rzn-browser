import type { Reservation } from '../fleet/gate';
import { QUEUE_LIMIT, type SiteQueue } from '../fleet/queue';
import { normalizeSiteKey } from '../fleet/siteSlots';
import { defaultWorkTabPolicy, type OwnedWorkflowTabs } from '../workflowTabLifecycle';
import type { BrokerDispatch, ManagedTabGuard } from './index';

export const AGENT_SESSION_IDLE_MS = 10 * 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_STEP_MS = 30_000;

const ownedCommands = new Set([
  'execute_step', 'get_dom_snapshot', 'get_dom_hash', 'process_dom', 'detect_auto_list',
  'execute_extraction_plan', 'observe', 'get_cdp_context', 'get_ax_tree', 'get_interactive_elements',
  'enable_debug', 'disable_debug', 'cdp_action',
]);

type Fields = Record<string, unknown>;
export interface AgentSessionReply {
  success: boolean;
  session_id?: string;
  result?: unknown;
  current_tab_id?: number;
  current_url?: string;
  error_code?: string;
  error_msg?: string;
}

export interface AgentSessionView {
  id: string;
  site?: string;
  status: 'queued' | 'running';
  started_at_ms: number;
}

type TabNavigation = Awaited<ReturnType<OwnedWorkflowTabs['navigate']>>;
/** One caller's request, so its cancellation reaches the page step made for it. */
type Request = { cancelled: boolean; dispatched?: string };
type Admission = { navigation: TabNavigation } | { error: AgentSessionReply };

interface Session {
  id: string;
  brokerId: string;
  owner: string;
  startedAt: number;
  idleMs: number;
  site?: string;
  destination?: string;
  pendingSite?: string;
  tabId?: number;
  tabClosed?: boolean;
  reservation?: Reservation;
  cancelled?: () => boolean;
  tabOpened: boolean;
  abortTabs: boolean;
  stopping: boolean;
  idle?: ReturnType<typeof setTimeout>;
  admission: ReturnType<typeof deferred<Admission>>;
  done: ReturnType<typeof deferred<void>>;
  preparing?: Promise<TabNavigation>;
  operation?: Promise<AgentSessionReply>;
  tail: Promise<unknown>;
  close?: Promise<boolean>;
}

interface Deps {
  queue: Pick<SiteQueue, 'ready' | 'submit' | 'cancel' | 'available' | 'position' | 'paused'>;
  tabs: Pick<OwnedWorkflowTabs, 'open' | 'navigate' | 'navigateAgent' | 'forWorkflowStep' | 'abort' | 'closeCurrentTab' | 'forgetAgent'>;
  enabled: () => boolean | Promise<boolean>;
  dispatch: BrokerDispatch;
  abortSession: (sessionId: string, preserveTab: boolean) => Promise<boolean>;
  now?: () => number;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function failure(code: string, message: string): AgentSessionReply {
  return { success: false, error_code: code, error_msg: message };
}

const lost = () => failure('session_lost', 'This agent session has ended. Open another session.');
const cancelledRequest = () => failure('RUN_CANCELLED', 'The run was cancelled before this action ran.');
const mismatch = () => failure('session_tab_mismatch', 'An agent session can target only its own work tab.');
const needsUrl = () => failure('session_url_required', 'Open with a URL or navigate to an HTTP(S) URL first.');
const unverified = () => failure('session_destination_unverified', 'The work tab or its destination could not be verified. Open another session.');

function target(value: unknown) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || !normalizeSiteKey(url.href)) return null;
    return url;
  } catch { return null; }
}

function namesOtherTab(body: Fields, tabId?: number): boolean {
  const step = fields(body.step);
  return [body, step, fields(step.inputs), fields(body.options)].some(row => {
    if (row.use_current_tab === true || row.use_active_tab === true || row.tab_ref != null) return true;
    return [row.current_tab_id, row.tab_id, row.tabId, row.tab_identifier].some(value => value != null &&
      (tabId === undefined || ![tabId, String(tabId), 'workflow', 'current_workflow'].includes(value as string | number)));
  });
}

function navigationReply(nav: TabNavigation): AgentSessionReply {
  return { success: true, result: nav.skipped ? { skipped: true, reason: 'verified_owned_document', url: nav.url } : true,
    current_tab_id: nav.tabId, current_url: nav.url };
}

/** Native agent sessions live only in this worker. The queue owns their first
 * site; its capability reserves another site before an explicit navigation. */
export function createAgentSessions({ queue, tabs, enabled, dispatch, abortSession, now = Date.now }: Deps) {
  const sessions = new Map<string, Session>();
  const requests = new Map<string, Request>();
  const opening = new Map<string, Set<() => void>>();
  const current = (session: Session) => !session.stopping && session.reservation?.current() === true && !session.cancelled?.() &&
    !(session.destination && queue.paused(session.destination)) && !(session.pendingSite && queue.paused(session.pendingSite));
  const queueOwner = (session: Session) => `agent:${session.owner}`;

  function call(session: Session, cmd: string, payload: Fields, guard?: ManagedTabGuard, request?: Request) {
    const id = `agent-${crypto.randomUUID()}`;
    if (request) request.dispatched = id;
    return dispatch({ cmd, req_id: id, payload: { ...payload, session_id: session.brokerId } },
      session.brokerId, guard, { id: session.brokerId, current: () => current(session) });
  }

  function armIdle(session: Session) {
    clearTimeout(session.idle);
    if (!session.stopping && !session.operation) {
      session.idle = setTimeout(() => { void close(session); }, session.idleMs);
    }
  }

  function close(session: Session): Promise<boolean> {
    if (session.close) return session.close;
    session.stopping = true;
    clearTimeout(session.idle);
    session.reservation?.fence?.();
    // A waiting step must settle without issuing a browser request after Stop.
    session.admission.resolve({ error: lost() });
    if (session.site) queue.cancel(queueOwner(session), session.brokerId);
    const pending = [session.operation, session.preparing].filter(promise => promise !== undefined);
    session.abortTabs = pending.length > 0;
    session.close = Promise.resolve().then(async () => {
      try {
        const browser = Promise.resolve().then(() => abortSession(session.brokerId, false)).catch(() => false);
        const tab = Promise.resolve().then(async () => {
          if (!session.tabOpened) return true;
          if (session.abortTabs) {
            const confirmed = await tabs.abort(session.brokerId);
            session.tabClosed = session.tabId !== undefined && confirmed;
            return confirmed;
          }
          const result = await tabs.closeCurrentTab(session.brokerId);
          session.tabClosed = result.closed;
          return true;
        }).catch(() => false);
        const [brokerFenced, tabFenced] = await Promise.all([browser, tab]);
        // If Chrome could not confirm closure, wait for the dispatched browser
        // operation before giving any site slot to a different job.
        if (!brokerFenced || !tabFenced) await Promise.allSettled(pending);
        return true;
      } finally {
        if (session.tabOpened) tabs.forgetAgent(session.brokerId);
        session.done.resolve();
        if (sessions.get(session.id) === session) sessions.delete(session.id);
      }
    });
    return session.close;
  }

  async function prepare(session: Session, url: URL, timeoutMs: number) {
    if (!current(session)) throw new Error('session ended');
    const reply = await call(session, 'session_open', {});
    if (!current(session) || reply?.success !== true) throw new Error('session unavailable');
    tabs.open(session.brokerId, {
      source: 'local', account: 'profile', workflowHash: '', policy: defaultWorkTabPolicy(url.origin),
    }, () => session.abortTabs || (!session.stopping && !current(session)));
    session.tabOpened = true;
    return await tabs.navigate(session.brokerId, url.href, timeoutMs);
  }

  async function enqueue(session: Session, url: URL, timeoutMs: number): Promise<AgentSessionReply | number> {
    await queue.ready;
    if (session.stopping) return lost();
    clearTimeout(session.idle);
    session.site = session.destination = normalizeSiteKey(url.href);
    const reply = queue.submit({
      requester: queueOwner(session), jobId: session.brokerId, site: session.site, account: '', payload: null,
      onTerminal(outcome) {
        if (!session.stopping) {
          session.admission.resolve({ error: failure(outcome.error_code ?? 'session_queue_timeout', 'The session did not retain its site slot.') });
          void close(session);
        }
      },
    }, async (_remaining, cancelled, reservation) => {
      session.reservation = reservation;
      session.cancelled = cancelled;
      if (session.stopping) return;
      const preparing = prepare(session, url, timeoutMs);
      session.preparing = preparing;
      void preparing.then(navigation => {
        session.preparing = undefined;
        if (session.stopping) return;
        session.tabId = navigation.tabId;
        session.admission.resolve({ navigation });
        armIdle(session);
      }, () => {
        session.preparing = undefined;
        session.admission.resolve({ error: unverified() });
        void close(session);
      });
      await session.done.promise;
    });
    if (!['queued', 'running'].includes(reply.status)) {
      const refusal = failure(reply.error_code ?? 'session_queue_full', 'The agent session could not join the site queue.');
      session.admission.resolve({ error: refusal });
      void close(session);
      return refusal;
    }
    return queue.position(queueOwner(session), session.brokerId) ?? 0;
  }

  async function waitForAdmission(session: Session, timeoutMs: number): Promise<Admission> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        session.admission.promise,
        new Promise<Admission>(resolve => { timer = setTimeout(() => resolve({
          error: failure('session_queue_timeout', 'The work tab was not ready before the request timed out.'),
        }), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async function perform(session: Session, cmd: string, body: Fields, timeoutMs: number, request: Request): Promise<AgentSessionReply> {
    if (session.stopping) return lost();
    if (request.cancelled) return cancelledRequest();
    const deadline = now() + timeoutMs;
    const step = fields(body.step);
    const navigate = cmd === 'execute_step' && ['navigate_to_url', 'open_new_tab'].includes(String(step.type));
    const url = navigate ? target(step.url) : null;
    if (navigate && !url) return needsUrl();

    if (!session.site) {
      if (namesOtherTab(body)) return mismatch();
      if (!url) return needsUrl();
      const queued = await enqueue(session, url, timeoutMs);
      if (typeof queued !== 'number') return queued;
      const admitted = await waitForAdmission(session, Math.max(0, deadline - now()));
      if ('error' in admitted) {
        if (admitted.error.error_code === 'session_queue_timeout') void close(session);
        return admitted.error;
      }
      return current(session) ? navigationReply(admitted.navigation) : lost();
    }

    const admitted = await waitForAdmission(session, timeoutMs);
    if ('error' in admitted) return admitted.error;
    if (!current(session)) return lost();
    try {
      // A page opened by the previous step on this site stays the session's own; wait for it.
      const guard = await tabs.forWorkflowStep(session.brokerId, Math.max(1, deadline - now()));
      if (!current(session)) return lost();
      if (request.cancelled) return cancelledRequest();
      if (namesOtherTab(body, guard.tabId)) return mismatch();
      if (url) {
        if (step.type === 'open_new_tab') return mismatch();
        const destination = normalizeSiteKey(url.href);
        if (queue.paused(destination) || (destination !== session.site && destination !== session.destination && !queue.available(destination))) {
          return failure('session_site_busy', 'The destination site is busy. This session stayed on its current site.');
        }
        const visit = session.reservation?.tryVisit?.(destination);
        if (!visit?.current()) return failure('session_site_busy', 'The destination site is busy. This session stayed on its current site.');
        session.pendingSite = destination;
        guard.assertCurrent();
        const remaining = deadline - now();
        if (remaining <= 0) {
          visit.release();
          session.pendingSite = undefined;
          return failure('session_queue_timeout', 'The request expired before navigation could start.');
        }
        const nav = await tabs.navigateAgent(session.brokerId, url.href, remaining);
        if (!visit.commit(nav.url)) throw new Error('unreserved destination');
        session.destination = destination;
        session.pendingSite = undefined;
        return navigationReply(nav);
      }
      if (cmd === 'execute_step' && step.type === 'switch_to_tab') return { success: true, result: true, current_tab_id: guard.tabId };
      if (cmd === 'execute_step' && step.type === 'close_current_tab') return { success: true, result: { closed: true } };
      if (cmd === 'execute_step' && (typeof step.type !== 'string' || step.type === 'use_current_tab')) return mismatch();
      const capture = cmd === 'execute_step' && step.type === 'capture_responses'
        ? tabs.captureFence(session.brokerId, guard.tabId, guard.documentId) : undefined;
      const result = await call(session, cmd, {
        ...body, current_tab_id: guard.tabId, use_current_tab: false, use_active_tab: false, tab_ref_target: true,
      }, { ...guard, capture }, request);
      // Ordinary clicks and scripts may also trigger navigation. Follow one within the
      // site; anything else ends the session before another action can reach that page.
      await tabs.forWorkflowStep(session.brokerId, Math.max(1, deadline - now()));
      return current(session) ? result : lost();
    } catch {
      if (session.stopping) return lost();
      void close(session);
      return unverified();
    }
  }

  async function handle(cmd: string, raw: unknown, timeoutMs = DEFAULT_STEP_MS, owner = 'native', requestId = ''): Promise<AgentSessionReply> {
    const body = fields(raw);
    const id = body.session_id;
    if (typeof id !== 'string' || !id.trim() || id.length > 256) {
      return cmd === 'session_open' ? failure('invalid_session', 'A session ID is required.') : lost();
    }
    const budget = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_TIMER_MS) : DEFAULT_STEP_MS;
    if (cmd === 'session_open') {
      let revoked = false;
      const pending = opening.get(owner) ?? new Set<() => void>();
      const revoke = () => { revoked = true; };
      pending.add(revoke);
      opening.set(owner, pending);
      let allowed: boolean;
      try { allowed = await enabled(); }
      catch { allowed = false; }
      finally {
        pending.delete(revoke);
        if (!pending.size) opening.delete(owner);
      }
      if (revoked) return lost();
      if (!allowed) return failure('local_jobs_disabled', 'Local jobs are disabled.');
      if (sessions.has(id)) return failure('session_conflict', 'This session ID is already open.');
      if (sessions.size >= QUEUE_LIMIT) return failure('session_queue_full', 'Too many agent sessions are open.');
      if (namesOtherTab(body)) return mismatch();
      const url = body.url == null ? null : target(body.url);
      if (body.url != null && !url) return needsUrl();
      const idleMs = body.idle_timeout_ms ?? body.idleTimeoutMs ?? AGENT_SESSION_IDLE_MS;
      if (typeof idleMs !== 'number' || !Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > MAX_TIMER_MS) {
        return failure('invalid_idle_timeout', 'The idle timeout must be a positive number of milliseconds.');
      }
      const session: Session = {
        id, brokerId: `ext-run-${crypto.randomUUID()}`, owner, startedAt: now(), idleMs,
        tabOpened: false, abortTabs: false, stopping: false, admission: deferred<Admission>(), done: deferred<void>(), tail: Promise.resolve(),
      };
      sessions.set(id, session);
      if (!url) armIdle(session);
      const queued = url ? await enqueue(session, url, budget) : 0;
      return typeof queued === 'number'
        ? { success: true, session_id: id, result: { session_id: id, queue_position: queued } } : queued;
    }

    const session = sessions.get(id);
    if (!session || session.owner !== owner || session.stopping) return lost();
    if (cmd === 'session_close') {
      if (namesOtherTab(body, session.tabId)) return mismatch();
      await close(session);
      return { success: true, session_id: id, result: { session_id: id, closed: true, tab_closed: session.tabClosed === true } };
    }
    if (!ownedCommands.has(cmd)) return failure('session_command_not_allowed', 'This command is not available inside an agent session.');
    const deadline = now() + budget;
    const request: Request = { cancelled: false };
    if (requestId) requests.set(requestId, request);
    const result = session.tail.then(async () => {
      clearTimeout(session.idle);
      const remaining = deadline - now();
      if (remaining <= 0) {
        if (!session.site || session.reservation) armIdle(session);
        return failure('session_queue_timeout', 'The request expired while waiting for an earlier step.');
      }
      const operation = perform(session, cmd, body, remaining, request);
      session.operation = operation;
      let reply: AgentSessionReply;
      try { reply = await operation; }
      finally { session.operation = undefined; if (!session.site || session.reservation) armIdle(session); }
      if (reply.success && cmd === 'execute_step' && fields(body.step).type === 'close_current_tab') {
        await close(session);
        return { success: true, result: { closed: session.tabClosed === true } };
      }
      return reply;
    }).finally(() => { if (requests.get(requestId) === request) requests.delete(requestId); });
    session.tail = result.catch(() => undefined);
    return result;
  }

  return {
    handle,
    list: (): AgentSessionView[] => [...sessions.values()].filter(session => !session.stopping).map(session => ({
      id: session.id, site: session.site, status: session.site && !session.reservation ? 'queued' : 'running', started_at_ms: session.startedAt,
    })),
    /** Stops a request before it acts; returns the ID of the page step already sent for it. */
    cancelRequest(requestId: string): string | undefined {
      const request = requests.get(requestId);
      if (request) request.cancelled = true;
      return request?.dispatched;
    },
    stop: (id: string) => { const session = sessions.get(id); return session ? close(session) : Promise.resolve(false); },
    async stopOwner(owner: string) {
      for (const revoke of opening.get(owner) ?? []) revoke();
      await Promise.all([...sessions.values()].filter(session => session.owner === owner).map(close));
    },
  };
}
