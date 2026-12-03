import { describe, expect, it, vi } from 'vitest';
import { createFileStore } from './files';
import { createStandaloneSink, refuseUploadStandalone } from './files_sink';
import { memoryRoot } from './files_testkit';

describe('standalone file sink', () => {
  it('answers screenshot events with opfs refs and stores the bytes', async () => {
    const store = createFileStore({ root: memoryRoot().root });
    const seen: any[] = [];
    const sink = createStandaloneSink(store, 'run-9', e => seen.push(e));
    const a = sink.onEvent({ type: 'screenshot', step_id: 'shot', format: 'png', bytes: new Uint8Array(4) });
    const b = sink.onEvent({ type: 'screenshot', step_id: 'shot', format: 'jpeg', bytes: new Uint8Array(2) });
    expect(sink.onEvent({ type: 'step_start' })).toBeUndefined();
    expect([a, b]).toEqual(['opfs:run-9/shot.png', 'opfs:run-9/shot.jpg']);
    expect(await sink.flush()).toEqual({ dropped: [] });
    expect((await store.list('run-9')).map(f => f.name)).toEqual(['shot.jpg', 'shot.png']);
    expect(seen.map(e => e.type)).toEqual(['screenshot', 'screenshot', 'step_start']);
  });

  it('keeps the run going when the store refuses a file', async () => {
    const sink = createStandaloneSink(createFileStore({ root: memoryRoot({ failWrites: true }).root }), 'r');
    expect(sink.onEvent({ type: 'screenshot', step_id: 's', format: 'png', bytes: new Uint8Array(1) })).toBe('opfs:r/s.png');
    expect((await sink.flush()).dropped).toEqual([{ ref: 'opfs:r/s.png', reason: 'QuotaExceededError' }]);
  });

  it('refuses upload_file with a named error and passes other steps through', async () => {
    const inner = vi.fn().mockResolvedValue({ ok: true });
    const step = refuseUploadStandalone(inner);
    await expect(step('browser.execute_step', { step: { type: 'upload_file' } }, 1)).rejects.toThrow(/^UPLOAD_FILE_NEEDS_DESKTOP_APP: .*desktop app/);
    expect(inner).not.toHaveBeenCalled();
    await step('browser.execute_step', { step: { type: 'click' } }, 1);
    expect(inner).toHaveBeenCalledOnce();
  });
});
