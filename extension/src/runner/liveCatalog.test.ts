// `make check-live-workflows`, by hand before every catalog publish. A new workflow: add its id to `live-workflows.json`. Every workflow there goes
// through the checks between a claimed server job and the page, with the real runner. The browser half
// is "the live catalog" in tests/extension-fleet-job.spec.ts.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { scriptHits, unreviewed } from '../../liveScriptHits';
import { liveWorkflowIds, readWorkflows } from '../../packagedScriptsBuild';
import { LIVE_JOBS } from '../../tests/fixtures/liveSites';
import { MemoryCatalogStorage, MemoryKeyValueStore } from '../fleet/catalog';
import { manifestContentHash, onlyReads } from '../fleet/contract';
import { createJobGate } from '../fleet/gate';
import { createSiteQueue } from '../fleet/queue';
import { serverScript } from '../serverScript';
import { createFleetConsumer } from './fleetConsumer';

beforeEach(() => {
  const bytes = readFileSync(new URL('./pkg/rzn_runner_bg.wasm', import.meta.url));
  vi.stubGlobal('chrome', { runtime: { getManifest: () => ({}), getURL: (path: string) => 'https://extension.test/' + path } });
  vi.stubGlobal('fetch', async () => new Response(bytes, { headers: { 'content-type': 'application/wasm' } }));
});
afterEach(() => { vi.unstubAllGlobals(); });

/** What a server job may not ask of a step: the debugger, by any of its names. */
async function refusal(workflow: string, step: any): Promise<string | undefined> {
  if (step.use_cdp === true || step.backend === 'cdp' || step.execution_backend === 'cdp' ||
      ['take_screenshot', 'type_text', 'press_key', 'press_special_key', 'upload_file'].includes(step.type)) return `${step.type} uses the debugger`;
  if (typeof step.script === 'string') return serverScript(step, workflow, step.use_cdp_eval === true).then(() => undefined, error => error.message);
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
  expect((await Promise.all(steps.map(step => refusal(id, step)))).filter(Boolean)).toEqual([]);
});

it('a person has looked at every click, submit and request in the scripts of the live workflows', () => {
  const hits = readWorkflows(liveWorkflowIds).flatMap(({ manifest }) => scriptHits(manifest));
  const open = unreviewed(hits);
  for (const hit of hits) console.log(`${open.includes(hit) ? 'LOOK AT' : 'known  '} ${hit.workflow} ${hit.step} line ${hit.line}: ${hit.text}`);
  expect(open, 'look at each, then record it with its reason in live-workflows-reviewed.json').toEqual([]);
});

it('finds what a script could change, and asks again when the script changed', () => {
  const manifest = (script: string) => ({ id: 'a/b', steps: [{ id: 's', action: { kind: 'execute_javascript', inputs: { script } } }] });
  for (const acting of ["b.click();", "b['click']()", 'form.submit()', 'f.requestSubmit()', 'b.dispatchEvent(new Event("x"))',
    "await fetch('/api', {method: 'POST'})", 'new XMLHttpRequest()', "navigator.sendBeacon('/x')"]) {
    expect(scriptHits(manifest('const a = 1;\n' + acting)), acting).toMatchObject([{ workflow: 'a/b', step: 's', line: 2 }]);
  }
  expect(scriptHits(manifest('// a.click() as a person would\nreturn document.title;'))).toEqual([]);
  expect(scriptHits({ id: 'a/b', steps: [{ id: 's', action: { kind: 'click_element', inputs: {} } }] })).toHaveLength(1);
  const [hit] = scriptHits(manifest('b.click()'));
  const row = { ...hit, reason: 'opens a menu', by: 'someone' };
  expect(unreviewed([hit], [row])).toEqual([]);
  expect(unreviewed([hit], [{ ...row, reason: '' }])).toEqual([hit]);
  expect(unreviewed(scriptHits(manifest('b.click();')), [row])).toHaveLength(1);
});
