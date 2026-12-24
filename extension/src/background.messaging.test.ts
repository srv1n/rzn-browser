import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { nameLostTab } from './workflowTabLifecycle';

// Exercise the actual background helpers without starting the service worker.
const source = readFileSync(new URL('./background.ts', import.meta.url), 'utf8');
function loadHelpers(names: string[], bindings: Record<string, unknown>) {
  const helpers = names.map(name => {
    const match = source.match(new RegExp(`^(?:async )?function ${name}(?=[<(])[\\s\\S]*?^}`, 'm'));
    if (!match) throw new Error(`Missing background helper: ${name}`);
    return stripTypeScriptTypes(match[0]);
  }).join('\n');
  return new Function(...Object.keys(bindings), `${helpers}\nreturn { ${names.join(', ')} };`)(...Object.values(bindings));
}

const cacheError = 'The page keeping the extension port is moved into back/forward cache, so the message channel is closed.';

afterEach(() => vi.useRealTimers());

describe('content-script navigation and cancellation', () => {
  function messaging() {
    const sendMessage = vi.fn();
    const ensureContentReady = vi.fn().mockResolvedValue(undefined);
    const helpers = loadHelpers([
      'sendMessageTopFrame', 'withMessageTimeout', 'sendMessageTopFrameWithRetry',
      'isContentScriptDisconnectError',
    ], {
      chrome: {
        tabs: { sendMessage, get: vi.fn().mockResolvedValue({ url: 'https://example.com/new' }) },
        webNavigation: { getAllFrames: vi.fn() },
      },
      withContentScriptCommand: (message: unknown) => message,
      ensureContentReady,
      console: { debug: vi.fn(), warn: vi.fn() },
    });
    return { ...helpers, sendMessage, ensureContentReady };
  }

  it('reports a cached-page disconnect as navigation without replaying a click', async () => {
    const h = messaging();
    h.sendMessage.mockRejectedValue(new Error(cacheError));
    await expect(h.sendMessageTopFrameWithRetry(1, { cmd: 'execute_step', payload: { step: { type: 'click_element' } } }))
      .rejects.toThrow('NAVIGATED_DURING_STEP:');
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.ensureContentReady).not.toHaveBeenCalled();
    expect(h.isContentScriptDisconnectError(new Error(cacheError))).toBe(true);
    expect(h.isContentScriptDisconnectError(new Error('NAVIGATED_DURING_STEP: message channel closed'))).toBe(true);
    expect(h.isContentScriptDisconnectError(new Error('Unexpected DOM failure'))).toBe(false);
  });

  it('does not dispatch an already-cancelled request', async () => {
    const h = messaging();
    const controller = new AbortController();
    controller.abort();
    await expect(h.sendMessageTopFrameWithRetry(1, { cmd: 'get_dom_snapshot' }, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('stops a pending retry after session cancellation', async () => {
    vi.useFakeTimers();
    const h = messaging();
    const controller = new AbortController();
    h.sendMessage.mockRejectedValue(new Error('Receiving end does not exist'));
    const request = h.sendMessageTopFrameWithRetry(1, { cmd: 'get_dom_snapshot' }, { signal: controller.signal });
    const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(200);
    await rejected;
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.ensureContentReady).not.toHaveBeenCalled();
  });

  it('still recovers when a receiver was missing before dispatch', async () => {
    vi.useFakeTimers();
    const h = messaging();
    h.sendMessage.mockRejectedValueOnce(new Error('Receiving end does not exist')).mockResolvedValue({ success: true });
    const request = h.sendMessageTopFrameWithRetry(1, { cmd: 'get_dom_snapshot' });
    await vi.advanceTimersByTimeAsync(200);
    await expect(request).resolves.toEqual({ success: true });
    expect(h.sendMessage).toHaveBeenCalledTimes(2);
    expect(h.ensureContentReady).toHaveBeenCalledOnce();
  });

  it.each([true, false])('DOM failure with cancelled=%s preserves real errors and ignores cancellation', async cancelled => {
    const lease = { cancelled: false };
    const error = vi.fn();
    const sendResponse = vi.fn();
    const { handleBrokerMessage } = loadHelpers(['handleBrokerMessage'], {
      IN_WORKER_PORT_EPOCH: -1,
      managedBrokerTabGuards: new WeakMap(),
      console: { log: vi.fn(), warn: vi.fn(), error },
      brokerDispatchCommandName: (message: any) => message.cmd,
      assertBrokerLeaseCurrent: vi.fn(),
      loadWorkflowSessionsFromStorage: vi.fn(),
      normalizeSessionId: (session: string) => session,
      resolveSessionId: () => 'session-1',
      rememberFleetSession: vi.fn(),
      handleDeltaMessage: vi.fn(),
      getWorkflowTabId: () => undefined,
      resolveRequestedTabId: () => undefined,
      getBrokerCommandRegistration: () => ({ dispatch: 'get_dom_snapshot' }),
      sessionMayUseActiveTab: () => true,
      guardedBrokerSideEffect: async () => {
        lease.cancelled = cancelled;
        throw new DOMException(cancelled ? 'workflow session closed' : 'DOM failed', cancelled ? 'AbortError' : 'Error');
      },
      isContentScriptDisconnectError: () => false,
      retainedWorkflowTabLifecyclePayload: () => undefined,
      getWorkflowSessionState: () => ({}),
      sendResponseToBrokerRaw: sendResponse,
    });
    await handleBrokerMessage({ cmd: 'get_dom_snapshot', req_id: 'dom-1' }, 'session-1', lease);
    expect(error).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    expect(sendResponse).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    if (!cancelled) expect(sendResponse.mock.calls[0][0]).toMatchObject({ error_code: 'DOM_PROCESSING_ERROR' });
  });

  it('opens distinct worker sessions without honoring caller-supplied session IDs', async () => {
    const sessions = new Map<string, {inWorkerOpen?: boolean}>();
    const waiters = new Map<string, (response: any) => void>();
    const leaseId = vi.fn().mockReturnValueOnce('first').mockReturnValueOnce('second');
    const { handleBrokerMessage, dispatchBrokerMessageInWorker } = loadHelpers([
      'handleBrokerMessage', 'dispatchBrokerMessageInWorker', 'extractSessionIdCandidate', 'resolveSessionId', 'normalizeTestBrokerMessage',
    ], {
      nameLostTab,
      IN_WORKER_PORT_EPOCH: -1,
      loadWorkflowSessionsFromStorage: vi.fn(),
      normalizeSessionId: (session: string) => session,
      brokerDispatchCommandName: (message: any) => message.cmd,
      createBrokerLeaseId: leaseId,
      brokerMessageWatchdogMs: () => 1000,
      waitForTestBrokerResponse: (id: string) => new Promise(resolve => waiters.set(id, resolve)),
      dispatchBrokerMessageWithWatchdog: (message: any, nativePortEpoch: number) => handleBrokerMessage(message, undefined, {nativePortEpoch}),
      assertBrokerLeaseCurrent: vi.fn(),
      getWorkflowSessionState: (id: string) => {
        if (!sessions.has(id)) sessions.set(id, {});
        return sessions.get(id);
      },
      rememberFleetSession: vi.fn(),
      sendResponseToBrokerRaw: (response: any) => waiters.get(response.req_id)?.(response),
    });
    const message = {cmd: 'session_open', req_id: 'open', payload: {session_id: 'payload'}, data: {session_id: 'envelope'}};
    await expect(dispatchBrokerMessageInWorker(message, 'previous')).resolves.toMatchObject({success: true, result: {session_id: 'ext-run-first'}});
    await expect(dispatchBrokerMessageInWorker(message, 'previous')).resolves.toMatchObject({success: true, result: {session_id: 'ext-run-second'}});
    expect([...sessions]).toEqual([['ext-run-first', {inWorkerOpen: true}], ['ext-run-second', {inWorkerOpen: true}]]);
  });

  function inWorkerSnapshot({ requested, missing, managed }: { requested?: number; missing?: boolean; managed?: boolean } = {}) {
    const lease = { nativePortEpoch: -1, abortController: new AbortController() };
    const guard = { tabId: 41, documentId: 'approved-document', assertCurrent: vi.fn() };
    const guards = new WeakMap();
    if (managed) guards.set(lease, guard);
    const get = missing ? vi.fn().mockRejectedValue(new Error('No tab with id: 41'))
      : vi.fn().mockResolvedValue({url: 'https://example.com/owned'});
    const sendMessage = vi.fn().mockResolvedValue({ success: true, dom_hash: 'test-hash' });
    const create = vi.fn();
    const getActiveTabIdOrThrow = vi.fn();
    const ensureContentReady = vi.fn();
    const sendResponseToBrokerRaw = vi.fn();
    const setWorkflowTabId = vi.fn();
    const { handleBrokerMessage } = loadHelpers(['handleBrokerMessage', 'createMissingWorkflowTabError', 'buildMissingWorkflowTabError', 'isMissingWorkflowTabError'], {
      IN_WORKER_PORT_EPOCH: -1,
      managedBrokerTabGuards: guards,
      console: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      brokerDispatchCommandName: (message: any) => message.cmd,
      assertBrokerLeaseCurrent: () => guards.get(lease)?.assertCurrent(),
      loadWorkflowSessionsFromStorage: vi.fn(),
      normalizeSessionId: (session: string) => session,
      rememberFleetSession: vi.fn(),
      handleDeltaMessage: vi.fn(),
      getWorkflowTabId: () => undefined,
      resolveRequestedTabId: () => requested,
      messageUsesExactTabRef: () => requested !== undefined,
      getBrokerCommandRegistration: () => ({ dispatch: 'get_dom_snapshot' }),
      sessionMayUseActiveTab: () => true,
      guardedBrokerSideEffect: async (_lease: unknown, _op: string, call: () => unknown) => call(),
      isContentScriptDisconnectError: () => false,
      exactTabMissingError: () => Object.assign(new Error('Exact tab target 41 is missing.'), {code: 'TAB_MISSING'}),
      isExactTabMissingError: (error: any) => error.code === 'TAB_MISSING',
      retainedWorkflowTabLifecyclePayload: () => undefined,
      getWorkflowSessionState: () => ({}),
      sendResponseToBrokerRaw,
      chrome: { tabs: { get, sendMessage, create } },
      getActiveTabIdOrThrow,
      ensureContentReady,
      setWorkflowTabId,
      tabContentTargetUrl: (tab: {url: string}) => tab.url,
      isContentScriptTargetUrl: () => true,
      attachBrokerLeaseToMessage: (message: unknown) => message,
      withContentScriptCommand: (message: unknown) => message,
      withMessageTimeout: (promise: Promise<unknown>) => promise,
    });
    return { call: () => handleBrokerMessage({cmd: 'get_dom_snapshot', req_id: 'dom-1'}, 'run-1', lease),
      getActiveTabIdOrThrow, create, get, sendMessage, ensureContentReady, sendResponseToBrokerRaw, setWorkflowTabId };
  }

  it('answers managed snapshots only from the approved document without injecting a replacement receiver', async () => {
    const h = inWorkerSnapshot({requested: 41, managed: true});
    await h.call();
    expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith(41, expect.objectContaining({cmd: 'get_dom_snapshot'}), {
      frameId: 0, documentId: 'approved-document',
    });
    expect(h.ensureContentReady).not.toHaveBeenCalled();
    expect(h.sendResponseToBrokerRaw.mock.calls[0][0]).toMatchObject({success: true, dom_hash: 'test-hash', current_tab_id: 41});
  });

  it.each([[undefined, 'NO_WORKFLOW_TAB'], [41, 'TAB_MISSING']] as const)(
    'never selects or creates a tab when snapshot target %s is unavailable', async (requested, error_code) => {
      const h = inWorkerSnapshot({requested, missing: true});
      await h.call();
      expect(h.sendResponseToBrokerRaw.mock.calls[0][0]).toMatchObject({success: false, error_code});
      expect(h.getActiveTabIdOrThrow).not.toHaveBeenCalled();
      expect(h.create).not.toHaveBeenCalled();
      expect(h.setWorkflowTabId).not.toHaveBeenCalled();
      expect(h.sendMessage).not.toHaveBeenCalled();
    }
  );

  it('keeps watchdog failure and recovery, with readable command and operation details', async () => {
    vi.useFakeTimers();
    const lease = { startedAtMs: Date.now(), nativePortEpoch: 1, lastOperation: 'sendMessageTopFrameWithRetry DOM request' };
    const error = vi.fn();
    const recover = vi.fn();
    const respond = vi.fn();
    const { handleBrokerMessageWithWatchdog } = loadHelpers(['handleBrokerMessageWithWatchdog'], {
      brokerMessageWatchdogMs: () => 1000,
      normalizeSessionId: (session: string) => session,
      registerBrokerRequestLease: () => lease,
      nativePortEpoch: 1,
      nativePortEpochIsStale: (epoch: number) => epoch !== 1,
      assertBrokerLeaseCurrent: vi.fn(),
      clearBrokerRequestLease: vi.fn(),
      cancelBrokerRequestLease: vi.fn(),
      invalidateWorkflowSessionEpoch: vi.fn(),
      markBrokerRequestTimedOut: vi.fn(),
      sendResponseToBroker: respond,
      recoverAfterBrokerWatchdogTimeout: recover,
      lastBrokerWatchdogTimeoutMs: null,
      lastBrokerWatchdogRequestId: null,
      lastBrokerWatchdogSessionId: null,
      console: { error, warn: vi.fn() },
    });
    const request = handleBrokerMessageWithWatchdog(
      { cmd: 'get_dom_snapshot', req_id: 'stalled-1' }, 'session-1', 1,
      () => new Promise(() => {}),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await request;
    expect(respond.mock.calls[0][0]).toMatchObject({ success: false, error_code: 'BROKER_WATCHDOG_TIMEOUT' });
    expect(recover).toHaveBeenCalledOnce();
    expect(error.mock.calls[0][0]).toContain('"req_id":"stalled-1"');
    expect(error.mock.calls[0][0]).toContain('"last_operation":"sendMessageTopFrameWithRetry DOM request"');
    expect(error.mock.calls[0][0]).toContain('"elapsed_ms":1000');
  });
});

it('old_cli_clear_error: refuse native workflow traffic before dispatch and preserve interactive actions', () => {
  const {legacyWorkflowRefusal} = loadHelpers(['brokerDispatchCommandName', 'legacyWorkflowRefusal'], {});
  for (const frame of [
    {cmd: 'session_open', payload: {origin:'cli', run_id:'local-123'}},
    {cmd: 'execute_step', payload: {workflow_id:'example/read', step:{type:'navigate_to_url'}}},
    {action: 'perform_task', task_id: 'task'},
  ]) {
    expect(legacyWorkflowRefusal({...frame, req_id: 'old'})).toMatchObject({
      req_id: 'old', success:false, error_code:'whole_job_required', error_msg:expect.stringMatching(/update rzn-browser/i),
    });
  }
  expect(legacyWorkflowRefusal({cmd:'execute_step', payload:{step:{type:'get_dom_snapshot'}}})).toBeUndefined();
  expect(legacyWorkflowRefusal({cmd:'job_submit'})).toBeUndefined();
});
