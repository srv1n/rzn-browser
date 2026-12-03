// The helper-less run's file edge: screenshots go to the origin-private store and the run
// output carries `opfs:` references; `upload_file` needs a real local path, so it is refused.
// With a broker connected the caller does not use this: files go to disk through the helper.

import type { FileStore } from './files';
import { fileRef } from './files';

export const UPLOAD_NEEDS_DESKTOP = 'UPLOAD_FILE_NEEDS_DESKTOP_APP';

type StepFn = (method: string, params: any, timeoutMs: number) => Promise<any>;

/** Wraps a step function so `upload_file` fails with a named error standalone. */
export function refuseUploadStandalone(step: StepFn): StepFn {
  return async (method, params, timeoutMs) => {
    if (method === 'browser.execute_step' && params?.step?.type === 'upload_file') {
      throw new Error(`${UPLOAD_NEEDS_DESKTOP}: uploading a file needs the RZN desktop app; this browser runs without it`);
    }
    return step(method, params, timeoutMs);
  };
}

/**
 * Event callback for the runner. Screenshot events carry bytes; the answer is the `opfs:`
 * reference the run result lists. Writes happen in order in the background; `flush` waits for
 * them and returns what the store refused (a full store never fails the run).
 */
export function createStandaloneSink(store: FileStore, runId: string, onEvent: (event: any) => void = () => {}) {
  let writes: Promise<unknown> = Promise.resolve();
  const used = new Set<string>();
  const dropped: { ref: string; reason: string }[] = [];

  const callback = (event: any): string | void => {
    if (event?.type !== 'screenshot') {
      onEvent(event);
      return;
    }
    const ext = event.format === 'jpeg' ? 'jpg' : String(event.format || 'png');
    const base = String(event.step_id || 'screenshot');
    let name = `${base}.${ext}`;
    for (let n = 2; used.has(fileRef(runId, name)); n++) name = `${base}-${n}.${ext}`;
    const ref = fileRef(runId, name);
    used.add(ref);
    const bytes: Uint8Array = event.bytes;
    writes = writes.then(async () => {
      const outcome = await store.put(runId, name, bytes);
      if ('reason' in outcome) dropped.push({ ref, reason: outcome.reason });
    });
    onEvent({ type: 'screenshot', step_id: event.step_id, format: event.format, ref });
    return ref;
  };

  return {
    onEvent: callback,
    async flush() {
      await writes;
      return { dropped: [...dropped] };
    },
  };
}
