import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { canonical } from './fixtures/fake-reddit-fleet';
import { startNativeJobs } from './fixtures/nativeJobs';

test.skip(process.env.RZN_OFFLINE_FIXTURE === '1', 'requires the production extension with the test bridge');

// 23 Dec: profile reads in a kept, unselected X tab found no posts. Like X, this page asks for its
// posts only once Chrome treats the tab as showing and draws a frame.
const html = `<!doctype html><main><h1>Profile</h1></main><script>
  const load = () => {
    if (document.visibilityState !== 'visible' || document.querySelector('article')) return;
    requestAnimationFrame(() => {
      document.querySelector('main').innerHTML = '<article><span>first post</span></article>';
    });
  };
  document.addEventListener('visibilitychange', load);
  load();
</script>`;

test('a run in a lent, unselected tab gets the posts a drawn page loads, and the tab is found by address', async () => {
  test.setTimeout(100_000);
  const hits: string[] = [];
  const server = createServer((request, response) => { hits.push(request.url!); response.writeHead(200, { 'content-type': 'text/html' }).end(html); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let native: Awaited<ReturnType<typeof startNativeJobs>> | undefined;
  try {
    const browser = native = await startNativeJobs({ normalBackgroundScheduling: true });
    const cli = async (args: string[]) => {
      const result = await browser.command([...args, '--app-base', browser.appBase, '--json'], { timeoutMs: 8000 });
      expect(result.code, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const tabId = await browser.worker.evaluate(
      async (url) => (await chrome.tabs.create({ url, active: false })).id!, `${origin}/kept`);
    // Playwright makes every page it attaches to count as showing. Only its own session can undo that.
    const page = await expect.poll(() => browser.context.pages().some((open) => open.url() === `${origin}/kept`))
      .toBe(true).then(() => browser.context.pages().find((open) => open.url() === `${origin}/kept`)!);
    await (page as any)._connection.toImpl(page).delegate._mainFrameSession._client
      .send('Emulation.setFocusEmulationEnabled', { enabled: false });
    const visibility = () => browser.worker.evaluate(async (id) => (await chrome.scripting.executeScript({
      target: { tabId: id }, func: () => document.visibilityState }))[0].result, tabId);
    await expect.poll(visibility).toBe('hidden');
    const ref = `rzn://browser/${browser.target.browser_instance_id}/tab/${tabId}`;
    await expect.poll(async () => (await cli(['browser', 'tabs', '--url', `${origin}/kept`])).tabs)
      .toMatchObject([{ tab_ref: ref, active: false }]);
    expect((await cli(['browser', 'tabs', '--url', `${origin}/other`])).tabs).toEqual([]);

    const run = async (system: string, waitMs: number) => {
      const step = (id: string, kind: string, inputs: object, effect: string) =>
        ({ id, timeout_ms: 16_000, action: { kind, inputs, side_effects: [effect] } });
      const manifest = {
        schema_version: 'rzn.workflow_manifest', id: `${system}/lent`, name: 'Lent tab fixture', version: '1.0.0',
        system, capability: `${system}.lent`, runtime: { actor: 'supervisor' },
        params: { properties: {}, additional_params: false },
        side_effects: [{ class: 'browser_state' }, { class: 'read_only' }],
        steps: [
          step('open', 'navigate_to_url', { url: `${origin}/${system}` }, 'browser_state'),
          step('posts', 'wait_for_element', { selector: 'article', timeout_ms: waitMs }, 'read_only'),
        ],
      };
      const job_id = `lent-${system}`;
      const send = (method: string, params: object) => cli(['supervisor', 'call', method, '--params', JSON.stringify(params)]);
      expect(await send('job.submit', {
        browser_target: { browser_instance_id: browser.target.browser_instance_id },
        job: { job_id, workflow_id: manifest.id, manifest, params: {},
          workflow_hash: createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex'),
          options: { tab_ref: ref, keep_tab_open: true, snapshot: 'none', deadline_ms: Date.now() + 35_000 } },
      })).toMatchObject({ type: 'job_submit_reply' });
      let status = '';
      let why: string | undefined;
      await expect.poll(async () => {
        const reply = await send('job.status', { job_id });
        status = reply.status;
        why = JSON.stringify(reply.result?.run_result?.failure_summary);
        return ['queued', 'running'].includes(status);
      }, { timeout: 30_000 }).toBe(false);
      return { status, why };
    };
    // A site that does not ask to be drawn stays as Chrome leaves it: the fixture does need drawing.
    expect(await run('undrawn', 4000)).toMatchObject({ status: 'failed', why: expect.stringContaining('(wait_for_element)') });
    expect(hits).toContain('/undrawn');
    expect(await run('x', 15_000)).toMatchObject({ status: 'succeeded' });
    await expect.poll(visibility).toBe('hidden');
    expect(await browser.worker.evaluate(async (id) => (await chrome.tabs.get(id)).active, tabId)).toBe(false);
  } finally {
    try { await native?.close(); } finally { server.close(); server.closeAllConnections(); }
  }
});
