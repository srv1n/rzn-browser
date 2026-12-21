// Browser-free transport proof. Only page operations are stubbed. The packaged
// WASM bytes, workflow, input expansion and result serialization are real.
import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { createWholeJobConsumer } from '../../tests/fixtures/pinnedConsumer';

export const fixtureOutput = {
  type: 'rzn.items/v2', listing: 'feed', next_cursor: null, stop_reason: 'exhausted', account: {context: 'public'},
  items: [{key: 'reddit:thread:aaa111', title: 'Post aaa111'}],
};

export function fixtureConsumer(steps: string[] = [], invocations: string[] = [], output: unknown = fixtureOutput) {
  const bytes = readFileSync(new URL('./pkg/rzn_runner_bg.wasm', import.meta.url));
  vi.stubGlobal('chrome', {runtime: {getManifest: () => ({}), getURL: (s: string) => s}});
  vi.stubGlobal('fetch', async (name: string) => {
    if (name !== 'runner/rzn_runner_bg.wasm') throw new Error('unexpected network request');
    return new Response(bytes, { headers: {'Content-Type': 'application/wasm'} });
  });
  return createWholeJobConsumer(async message => {
    if (message.cmd === 'session_open') return { success: true, result: { session_id: 'fixture-session' } };
    if (message.cmd === 'session_close') return {ok: true};
    if (message.cmd === 'get_dom_snapshot') return { success: true, dom_hash: 'fixture-dom' };
    if (message.cmd !== 'execute_step') throw new Error(message.cmd);
    const step = message.payload.step;
    const kind = step.type ?? step.kind;
    steps.push(kind);
    return {ok: true, success: true, result: kind === 'execute_javascript' ? output : true};
  }, id => invocations.push(id));
}
