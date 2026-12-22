import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// A missing or flapping native helper must never cancel a step this worker runs itself (a fleet
// job with no helper), and a port that only failed is never reported as a connected helper.
// Firefox spike (BFL-T-0055): each retry to reach the missing helper advanced the native port
// epoch, and the running job's step failed with "broker request lease is stale".
const source = readFileSync(new URL('./background.ts', import.meta.url), 'utf8');

function extract(name: string): string {
  const match = source.match(new RegExp(`^(?:async )?function ${name}(?=[<(])[\\s\\S]*?^}`, 'm'));
  if (!match) throw new Error(`Missing background helper: ${name}`);
  return stripTypeScriptTypes(match[0]);
}

const epochConst = /^const IN_WORKER_PORT_EPOCH = (-?\d+);$/m.exec(source)?.[1];

function background() {
  const names = [
    'nativePortEpochIsStale', 'brokerLeaseIsCurrent', 'cancelBrokerRequestLease',
    'cancelBrokerLeasesForNativePortEpoch', 'isNativeHostUnavailableError', 'handleNativePortDisconnect',
    'nativeHostConfirmed', 'confirmNativeHost',
  ];
  const state = { epoch: 0 };
  const leases = new Map<string, any>();
  const sessionEpochs = new Map<string, number>();
  const bindings: Record<string, unknown> = {
    console: { log: vi.fn(), debug: vi.fn(), warn: vi.fn() },
    logInfo: vi.fn(),
    logWarn: vi.fn(),
    chrome: { tabs: { sendMessage: vi.fn() } },
    stopAgentOwner: () => {},
    brokerRequestLeasesById: leases,
    inWorkerBrokerLifetimes: new WeakMap(),
    managedBrokerTabGuards: new WeakMap(),
    getWorkflowTabId: () => undefined,
    getWorkflowSessionState: (id: string) => ({ brokerEpoch: sessionEpochs.get(id) ?? 0 }),
    invalidateWorkflowSessionEpoch: (id: string) => sessionEpochs.set(id, (sessionEpochs.get(id) ?? 0) + 1),
    suppressedNativeDisconnectPorts: new WeakSet(),
    brokerHostInUse: 'com.rzn.browser.broker',
    lastNativePortDisconnectReason: null,
    rejectAllNativeControlCallbacks: vi.fn(),
    setNativePort: vi.fn(),
    nativeConnectInFlight: false,
    clearHeartbeat: vi.fn(),
    brokerHostIndex: 0,
    BROKER_HOST_CANDIDATES: ['com.rzn.browser.broker'],
    reconnectAttempts: 0,
    clearReconnectTimer: vi.fn(),
    connectToNative: vi.fn(),
    nativeReconnectSlowMode: false,
    fleet: { brokerMissing: vi.fn().mockResolvedValue(false) },
    scheduleReconnect: vi.fn(),
  };
  const body = `
    let nativePort = null;
    let nativePortEpoch = 0;
    let nativeHostConfirmedPort = null;
    const IN_WORKER_PORT_EPOCH = ${epochConst};
    ${names.map(extract).join('\n')}
    // What connectToNative does when connectNative hands back a port.
    function openPort(port) { nativePort = port; nativePortEpoch += 1; return nativePortEpoch; }
    function currentEpoch() { return nativePortEpoch; }
    return { ${names.join(', ')}, openPort, currentEpoch };`;
  const h = new Function(...Object.keys(bindings), body)(...Object.values(bindings));
  const lease = (id: string, nativePortEpoch: number) => {
    const l = {
      leaseId: id, requestId: id, command: 'execute_step', nativePortEpoch,
      workflowSessionId: `s-${id}`, workflowSessionEpoch: 0, cancelled: false,
      abortController: new AbortController(),
    };
    leases.set(id, l);
    return l;
  };
  return { ...h, lease, state, bindings };
}

const missingHost = 'Specified native messaging host not found.';

describe('in-worker steps and the native helper', () => {
  it('declares a sentinel epoch no native port can have', () => {
    expect(Number(epochConst)).toBeLessThan(0);
  });

  it('a missing helper retried during a step never cancels the step', () => {
    const h = background();
    const job = h.lease('job-step', Number(epochConst));
    // Five retries: each opens a port that the browser then disconnects.
    for (let i = 0; i < 5; i++) {
      const port = {};
      const epoch = h.openPort(port);
      expect(h.brokerLeaseIsCurrent(job)).toBe(true);
      h.handleNativePortDisconnect(port, epoch, missingHost);
    }
    expect(job.cancelled).toBe(false);
    expect(job.abortController.signal.aborted).toBe(false);
    expect(h.brokerLeaseIsCurrent(job)).toBe(true);
    expect(h.nativePortEpochIsStale(Number(epochConst))).toBe(false);
  });

  it('a helper request still goes stale when its port drops', () => {
    const h = background();
    const port = {};
    const epoch = h.openPort(port);
    const helperStep = h.lease('helper-step', epoch);
    const job = h.lease('job-step', Number(epochConst));
    h.handleNativePortDisconnect(port, epoch, 'Native host has exited.');
    expect(helperStep.cancelled).toBe(true);
    expect(h.brokerLeaseIsCurrent(helperStep)).toBe(false);
    expect(job.cancelled).toBe(false);
    expect(h.brokerLeaseIsCurrent(job)).toBe(true);
  });

  it('an opened port is not a connected helper until the host speaks', () => {
    const h = background();
    const port = {};
    const epoch = h.openPort(port);
    expect(h.nativeHostConfirmed()).toBe(false);
    h.handleNativePortDisconnect(port, epoch, missingHost);
    expect(h.nativeHostConfirmed()).toBe(false);

    const real = {};
    h.openPort(real);
    h.confirmNativeHost(real);
    expect(h.nativeHostConfirmed()).toBe(true);
    // A replacement port starts unconfirmed.
    h.openPort({});
    expect(h.nativeHostConfirmed()).toBe(false);
  });

  it('the in-worker dispatcher and fleet wiring use the sentinel and the confirmed state', () => {
    expect(extract('dispatchBrokerMessageInWorker')).toContain('IN_WORKER_PORT_EPOCH');
    expect(source).toContain('brokerConnected: nativeHostConfirmed,');
    expect(source).not.toContain('Connected to native host successfully');
  });
});
