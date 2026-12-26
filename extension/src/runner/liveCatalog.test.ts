// Run before a workflow goes live: add its id to `live-workflows.json`. Every workflow there goes
// through the checks between a claimed server job and the page, with the real runner. The browser half
// is "the live catalog" in tests/extension-fleet-job.spec.ts.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { packagedScripts } from 'virtual:rzn-packaged-scripts';
import { liveWorkflowIds, readWorkflows } from '../../packagedScriptsBuild';
import { LIVE_JOBS } from '../../tests/fixtures/liveSites';
import { MemoryCatalogStorage, MemoryKeyValueStore } from '../fleet/catalog';
import { manifestContentHash, onlyReads } from '../fleet/contract';
import { createJobGate } from '../fleet/gate';
import { createSiteQueue } from '../fleet/queue';
import { createFleetConsumer } from './fleetConsumer';

beforeEach(() => {
  const bytes = readFileSync(new URL('./pkg/rzn_runner_bg.wasm', import.meta.url));
  vi.stubGlobal('chrome', { runtime: { getManifest: () => ({}), getURL: (path: string) => 'https://extension.test/' + path } });
  vi.stubGlobal('fetch', async () => new Response(bytes, { headers: { 'content-type': 'application/wasm' } }));
});
afterEach(() => { vi.unstubAllGlobals(); });

/** What a server job may not ask of a step: the debugger, by any of its names. */
function debuggerUse(step: any): string | undefined {
  if (step.use_cdp === true || step.backend === 'cdp' || step.execution_backend === 'cdp' || step.type === 'take_screenshot') return 'the debugger';
  if (step.use_cdp_eval && !Object.hasOwn(packagedScripts, createHash('sha256').update(step.script).digest('hex'))) return 'a script the extension has no copy of';
}

for (const id of liveWorkflowIds) it(`${id} passes the checks of a server job`, { timeout: 60_000 }, async () => {
  const [{ manifest }] = readWorkflows([id]);
  expect(onlyReads(manifest.side_effects), 'a live workflow only reads').toBe(true);
  expect(LIVE_JOBS, 'give it a page in tests/fixtures/liveSites.ts').toHaveProperty([id]);
  const hash = await manifestContentHash(manifest);
  const catalog = new MemoryCatalogStorage();
  await catalog.putWorkflow({ workflow_id: id, content_hash: hash, manifest });
  const kv = new MemoryKeyValueStore();
  const steps: any[] = [];
  const consume = createFleetConsumer({
    catalog, fetchManifest: async () => { throw new Error('not needed'); },
    queue: createSiteQueue(createJobGate(kv), kv, Date.now, { session: kv }),
    accountAdded: async site => site === manifest.system,
    stepFor: () => async (method, payload) => {
      if (method === 'browser.session_open') return { success: true, session_id: 's' };
      if (method !== 'browser.execute_step') return { success: true };
      steps.push(payload.step);
      const script = typeof payload.step.script === 'string';
      return { success: true, current_url: LIVE_JOBS[id].params.url ?? 'https://site.test/',
        result: script ? { success: true, result: { account: String(LIVE_JOBS[id].params.expect_account ?? 'someone'), posts: true } } : true };
    },
  });
  const { expect_account, ...params } = LIVE_JOBS[id].params;
  const { run_result } = await consume({ job_id: 'live', workflow_id: id, workflow_hash: hash, params, lane: 'mine',
    lease_expires_at_ms: Date.now() + 60_000 }, 60_000, () => false, 'device');
  // A refused step never gets here. The pages, not this test, decide what the scripts return.
  const scripts = manifest.steps.map((step: any) => step.action.inputs?.script).filter(Boolean);
  expect(steps.map(step => step.script).filter(Boolean), JSON.stringify(run_result.error)).toEqual(scripts);
  expect(steps.map(debuggerUse).filter(Boolean)).toEqual([]);
});
