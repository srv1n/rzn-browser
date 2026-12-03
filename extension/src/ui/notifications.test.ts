import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleFleetRunNotice, installFleetNotificationClickHandler } from './notifications';
import type { Notifier } from '../fleet/notify';

const fake = () => ({ jobResult: vi.fn(async () => undefined), clicked: vi.fn(async () => true) }) as unknown as Notifier & { jobResult: any; clicked: any };

describe('per-run notices fold into the three-failures-in-a-row rule', () => {
  let click: (id: string) => void;
  beforeEach(() => {
    (globalThis as any).chrome = { notifications: { onClicked: { addListener: (fn: any) => (click = fn) } } };
  });

  it('a started run says nothing; a failed or a succeeded run only feeds the count', async () => {
    const n = fake();
    await handleFleetRunNotice({ job_id: 'j', run_id: 'r', workflow_id: 'x/wf', phase: 'started' }, n);
    expect(n.jobResult).not.toHaveBeenCalled();
    await handleFleetRunNotice({ job_id: 'j', workflow_id: 'x/wf', phase: 'failed', error_class: 'timeout' }, n);
    expect(n.jobResult).toHaveBeenLastCalledWith('x/wf', 'failed');
    await handleFleetRunNotice({ job_id: 'j', workflow_id: 'x/wf', phase: 'succeeded' }, n);
    expect(n.jobResult).toHaveBeenLastCalledWith('x/wf', 'succeeded');
  });

  it('a single failed run creates no notification, three in a row create one', async () => {
    const { createNotifier } = await import('../fleet/notify');
    const { MemoryKeyValueStore } = await import('../fleet/catalog');
    const create = vi.fn();
    const n = createNotifier({ kv: new MemoryKeyValueStore(), create, getURL: (p) => p, openTab: () => undefined });
    await handleFleetRunNotice({ job_id: '1', workflow_id: 'x/wf', phase: 'failed' }, n);
    expect(create).not.toHaveBeenCalled();
    await handleFleetRunNotice({ job_id: '2', workflow_id: 'x/wf', phase: 'failed' }, n);
    await handleFleetRunNotice({ job_id: '3', workflow_id: 'x/wf', phase: 'failed' }, n);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith('rzn-needs:failed_in_a_row:x', expect.objectContaining({ title: 'X jobs keep failing' }));
  });

  it('clicks go to the notifier', () => {
    const n = fake();
    installFleetNotificationClickHandler(n);
    click('rzn-needs:logged_out:x');
    expect(n.clicked).toHaveBeenCalledWith('rzn-needs:logged_out:x');
  });
});
