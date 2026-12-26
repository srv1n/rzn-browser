import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { packagedScripts } from 'virtual:rzn-packaged-scripts';
import { liveWorkflowIds, readWorkflows } from '../packagedScriptsBuild';
import { attachDebugger, forgetTab, jobWork, liftRefusal, refuseDebugger } from './cdp/attach';
import { serverScript } from './serverScript';

afterEach(() => { vi.unstubAllGlobals(); });
const scriptOf = (id: string, step: string) =>
  readWorkflows([id])[0].manifest.steps.find((s: any) => s.id === step).action.inputs.script as string;

it('a packed script runs only for its workflow, with the arguments that workflow gives it', async () => {
  const posts = { script: scriptOf('linkedin/posts', 's6'), args: ['company/microsoft'], params: { account: 'company/microsoft' } };
  await expect(serverScript(posts, 'linkedin/posts', true)).resolves.toBeTypeOf('function');
  for (const [step, workflow] of [
    [posts, 'linkedin/other'], [posts, 'x/whoami'], [posts, undefined], [{ ...posts, args: [] }, 'linkedin/posts'],
    [{ ...posts, args: ['a', 'b'] }, 'linkedin/posts'], [{ ...posts, args: [{ a: 1 }] }, 'linkedin/posts'],
    [{ ...posts, args: 'company/microsoft' }, 'linkedin/posts'], [{ ...posts, params: { in_place: 'true' } }, 'linkedin/posts'],
    [{ ...posts, params: { account: { a: 1 } } }, 'linkedin/posts'],
  ] as const) {
    await expect(serverScript(step, workflow, true), JSON.stringify([workflow, { ...step, script: '' }])).rejects.toThrow('not for this workflow');
  }
  await expect(serverScript({ ...posts, script: posts.script + ' ' }, 'linkedin/posts', true)).rejects.toThrow('Update the RZN extension');
});

it('the whoami scripts also run in front of the workflows of their site that expect an account, and of no other', async () => {
  const whoami = { script: scriptOf('linkedin/whoami', 's3'), params: {} };
  for (const id of ['linkedin/whoami', 'linkedin/open', 'linkedin/posts']) await expect(serverScript(whoami, id, true)).resolves.toBeTypeOf('function');
  for (const id of ['x/open', 'reddit/listing']) await expect(serverScript(whoami, id, true)).rejects.toThrow('not for this workflow');
});

it('a packed script does nothing on another site', async () => {
  for (const { origin, run } of Object.values(packagedScripts)) {
    vi.stubGlobal('location', { origin: 'https://example.com', pathname: '/' });
    vi.stubGlobal('document', new Proxy({}, { get: () => { throw new Error('touched the page'); } }));
    expect(await run([], {}, true, 'e')).toEqual({ e: { name: 'Error', message: `This script is only for ${origin}.` } });
  }
  expect([...new Set(Object.values(packagedScripts).map(({ origin }) => origin))].sort()).toEqual(['https://www.linkedin.com', 'https://x.com']);
});

it('text runs as text: a server job without a CDP flag needs no copy', async () => {
  for (const { manifest } of readWorkflows(liveWorkflowIds)) for (const step of manifest.steps) {
    const { script, use_cdp_eval } = step.action.inputs ?? {};
    if (script && !use_cdp_eval) await expect(serverScript({ script }, manifest.id, false)).resolves.toBeUndefined();
  }
});

it('a server job\'s tab never gets the debugger; every attach in the extension goes through that one check', async () => {
  const attach = vi.fn(async () => undefined);
  vi.stubGlobal('chrome', { debugger: { attach } });
  refuseDebugger(7);
  await expect(attachDebugger(7)).rejects.toThrow('A managed read cannot attach the debugger.');
  expect(attach).not.toHaveBeenCalled();
  await attachDebugger(8);
  forgetTab(7);
  await attachDebugger(7);
  expect(attach.mock.calls).toEqual([[{ tabId: 8 }, '1.3'], [{ tabId: 7 }, '1.3']]);

  const src = fileURLToPath(new URL('.', import.meta.url));
  const callers = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter(name => /\.tsx?$/.test(name) && !name.includes('.test.'))
    .filter(name => /debugger\s*(\?\.|\.)\s*attach\b|\bdebugger\b[^\n]*\[['"]attach/.test(readFileSync(join(src, name), 'utf8')));
  expect(callers).toEqual(['cdp/attach.ts']);
});

it('the refusal is lifted after the job ended and its last work came back, never before', async () => {
  const attach = vi.fn(async () => undefined);
  vi.stubGlobal('chrome', { debugger: { attach } });
  refuseDebugger(9);
  let back!: () => void;
  jobWork(9, new Promise<void>(resolve => { back = resolve; }));
  await expect(attachDebugger(9)).rejects.toThrow('cannot attach');
  liftRefusal(9);
  await expect(attachDebugger(9), 'the job ended, its step is still out').rejects.toThrow('cannot attach');
  expect(attach).not.toHaveBeenCalled();
  back();
  await new Promise(resolve => setTimeout(resolve));
  await attachDebugger(9);
  expect(attach).toHaveBeenCalledOnce();
});
