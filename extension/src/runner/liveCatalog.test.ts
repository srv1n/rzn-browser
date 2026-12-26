// `make check-live-workflows`, by hand before every catalog publish. A new workflow: add its id to `live-workflows.json`. Every workflow there goes
// through the checks between a claimed server job and the page, with the real runner. The browser half
// is "the live catalog" in tests/extension-fleet-job.spec.ts.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { liveScripts, reviewed, scriptHits, unread } from '../../liveScriptHits';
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

it('every script of the live workflows has been read as it is now', () => {
  const live = readWorkflows(liveWorkflowIds);
  const scripts = live.flatMap(({ manifest }) => liveScripts(manifest));
  const open = unread(scripts);
  for (const { workflow, step } of scripts) {
    const does = reviewed.find(row => row.used_by.includes(`${workflow} ${step}`))?.does;
    console.log(`${open.some(row => row.workflow === workflow && row.step === step) ? 'READ THIS' : 'read     '} ${workflow} ${step}: ${does ?? 'no record'}`);
  }
  for (const hit of live.flatMap(({ manifest }) => scriptHits(manifest))) console.log(`hint      ${hit.workflow} ${hit.step} line ${hit.line}: ${hit.text}`);
  expect(open, 'read each script, then record in live-workflows-reviewed.json what it does').toEqual([]);
  expect(reviewed.flatMap(row => row.used_by).sort(), 'a record without its script').toEqual(scripts.map(row => `${row.workflow} ${row.step}`).sort());
});

it('every live workflow declares its site, so an address in a parameter cannot choose it', () => {
  for (const { manifest } of readWorkflows(liveWorkflowIds)) {
    expect(manifest.side_effects.flatMap((effect: any) => effect.scopes ?? []).length, manifest.id).toBeGreaterThan(0);
  }
});

it('a new or changed script fails until it is read, also one the search sees nothing in', () => {
  const manifest = (script: string) => ({ id: 'a/b', steps: [{ id: 's', action: { kind: 'execute_javascript', inputs: { script } } }] });
  const quiet = manifest('const send = button[name]; send.call(button);');
  expect(scriptHits(quiet)).toEqual([]);
  expect(unread(liveScripts(quiet), [])).toMatchObject([{ workflow: 'a/b', step: 's' }]);
  const [script] = liveScripts(quiet);
  const row = { script_sha256: script.script_sha256, used_by: ['a/b s'], does: 'sends', by: 'someone' };
  expect(unread([script], [row])).toEqual([]);
  expect(unread([script], [{ ...row, does: ' ' }])).toEqual([script]);
  expect(unread([script], [{ ...row, used_by: ['a/b other'] }])).toEqual([script]);
  expect(unread(liveScripts(manifest('const send = button[name]; send.call(button); ')), [row])).toHaveLength(1);
});

it('the hint names the plain ways to act', () => {
  const manifest = (script: string) => ({ id: 'a/b', steps: [{ id: 's', action: { kind: 'execute_javascript', inputs: { script } } }] });
  for (const acting of ["b.click();", "b['click']()", 'b.onclick()', 'b.onclick?.(e)', 'form.submit()', 'form.onsubmit()', 'f.requestSubmit()', 'b.dispatchEvent(new Event("x"))',
    "await fetch('/api', {method: 'POST'})", 'new XMLHttpRequest()', "navigator.sendBeacon('/x')"]) {
    expect(scriptHits(manifest('const a = 1;\n' + acting)), acting).toMatchObject([{ workflow: 'a/b', step: 's', line: 2 }]);
  }
  expect(scriptHits(manifest('// a.click() as a person would\nreturn document.title;'))).toEqual([]);
  expect(scriptHits({ id: 'a/b', steps: [{ id: 's', action: { kind: 'click_element', inputs: {} } }] })).toHaveLength(1);
});
