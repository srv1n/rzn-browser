import { expect, test } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { builtInRoot, dailyCases, prompt, startDailySite } from './fixtures/dailySet';
import { startNativeJobs, type CliOutcome } from './fixtures/nativeJobs';

test.skip(process.env.RZN_E2E_PARITY !== '1', 'run using make test-parity');

type Stack = Awaited<ReturnType<typeof startNativeJobs>>;
const workflow = path.join(builtInRoot, 'chatgpt/chatgpt_send.json');
const followup = path.join(builtInRoot, 'chatgpt/chatgpt_recent_chats.json');

function cliArgs(stack: Stack, file: string) {
  return ['run', file, '--app-base', stack.appBase, '--browser-instance', stack.target.browser_instance_id,
    '--snapshot', 'none'];
}

async function call(stack: Stack, method: string, params: object = {}) {
  const outcome = await stack.command(['supervisor', 'call', method, '--app-base', stack.appBase,
    '--json', '--params', JSON.stringify(params)], { timeoutMs: 8000 });
  expect(outcome.code, method + ': ' + outcome.stderr).toBe(0);
  return JSON.parse(outcome.stdout);
}

function expectSendResult(outcome: CliOutcome) {
  expect(outcome.signal, outcome.stderr).toBeNull();
  expect(outcome.code, outcome.stderr).toBe(0);
  const first = outcome.stdout.lastIndexOf('\n{\n');
  const last = outcome.stdout.indexOf('\n}', first);
  expect(first, 'CLI returned the send RunResult').toBeGreaterThanOrEqual(0);
  expect(last).toBeGreaterThan(first);
  expect(JSON.parse(outcome.stdout.slice(first + 1, last + 2))).toMatchObject({
    workflow_id: 'chatgpt/send', status: 'succeeded', output: { result: { submitted_message_id: 'user-fixture' } },
  });
}

async function restartWorker(stack: Stack) {
  const oldTarget = stack.target;
  const scriptURL = stack.worker.url();
  const control = await stack.context.newPage();
  try {
    await control.goto(new URL('manifest.json', stack.extensionOrigin).href);
    const cdp = await stack.context.newCDPSession(control);
    try {
      let liveVersion: string | undefined;
      let stoppingVersion: string | undefined;
      let stopped = false;
      cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
        for (const worker of versions) {
          if (worker.scriptURL !== scriptURL) continue;
          if (worker.runningStatus === 'running') liveVersion = worker.versionId;
          if (worker.versionId === stoppingVersion && worker.runningStatus === 'stopped') stopped = true;
        }
      });
      await cdp.send('ServiceWorker.enable');
      await expect.poll(() => liveVersion, { timeout: 5000, message: 'locate the isolated running worker' }).toBeTruthy();
      stoppingVersion = liveVersion!;
      await cdp.send('ServiceWorker.stopWorker', { versionId: stoppingVersion });
      await expect.poll(() => stopped, { timeout: 10_000, message: 'Chromium stopped the running worker' }).toBe(true);
    } finally {
      await cdp.detach();
    }
    await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'fleet_account', method: 'account.status' }));
  } finally {
    await control.close();
  }
  await stack.refreshBrowser(oldTarget.bridge_id);
  expect(stack.target.browser_instance_id).toBe(oldTarget.browser_instance_id);
  expect(stack.target.bridge_id).not.toBe(oldTarget.bridge_id);
}

for (const mode of ['success', 'cancelled', 'interrupted'] as const) {
  test('write_submits_once: unchanged ChatGPT send, ' + mode, async ({}, testInfo) => {
    test.setTimeout(160_000);
    const item = dailyCases.find(item => item.id === 'chatgpt/send' && item.variant === 'no-upload')!;
    const original = await fs.readFile(workflow);
    expect(JSON.parse(original.toString('utf8')).id).toBe('chatgpt/send');
    const site = await startDailySite(item, { holdSendAcknowledgement: mode !== 'success' });
    let stack: Stack | undefined;
    let finished = false;
    const posts = () => site.requests.filter(route => route === '/fixture-submit').length;
    try {
      const native = stack = await startNativeJobs({ loopbackHttps: site.loopbackHttps });
      // The matching hostname resolves to the ephemeral HTTPS server via nativeJobs.
      // Abort any other page HTTP(S) request before it can leave the disposable profile.
      await native.context.route(/^https?:\/\//, async route => {
        const url = new URL(route.request().url());
        if (url.origin === 'https://' + site.loopbackHttps.host) await route.continue();
        else await route.abort('blockedbyclient');
      });
      const send = native.startCli([...cliArgs(native, workflow),
        ...Object.entries(item.params!).flatMap(([key, value]) => ['--param', key + '=' + value]),
      ], { timeoutMs: 100_000 });
      await expect.poll(() => {
        if (send.child.exitCode !== null || send.child.signalCode) {
          throw Error('CLI exited before the fixture accepted the write: ' + send.stderr.slice(-1600));
        }
        return site.submissions;
      }, { timeout: 55_000, message: 'loopback accepted the real workflow POST before any interruption' }).toEqual([
        { message: prompt, filename: null, contents: null },
      ]);

      if (mode === 'success') {
        expectSendResult(await send.done);
      } else {
        // The server recorded the POST, but has not acknowledged it. Wait for
        // the actual manifest to reach its final submission verification step.
        await expect.poll(() => send.stdout, { timeout: 12_000 }).toMatch(/\[STEP\][^\n]+s17 \(execute_javascript\)/);
        const state = await call(native, 'status.snapshot');
        const job = state.active_runs.find((run: { workflow_id: string }) => run.workflow_id === item.id);
        expect(job?.run_id).toMatch(/^local-/);
        const status = () => call(native, 'job.status', { job_id: job.run_id });
        expect(await status()).toMatchObject({ type: 'job_status_reply', job_id: job.run_id, status: 'running' });

        if (mode === 'cancelled') {
          expect(send.child.kill('SIGINT')).toBe(true);
          const result = await send.done;
          expect(result.signal, result.stderr).toBeNull();
          expect(result.code, result.stderr).toBe(130);
          expect(result.stderr).toContain('workflow cancelled by Ctrl-C');
        } else {
          await restartWorker(native);
          const result = await send.done;
          expect(result.signal, result.stderr).toBeNull();
          expect(result.code, result.stderr).toBe(1);
          expect(result.stderr).toContain('RZN_ERROR_CODE=worker_interrupted');
          expect(result.stderr).toContain('outcome unknown');
        }
        expect(await status()).toMatchObject({ type: 'job_status_reply', job_id: job.run_id, status: mode });

        // A subsequent real read on the same site must run after the terminal
        // write, even once the held reply is released. The write stays terminal.
        site.releaseSendAcknowledgements();
        const read = await native.command(cliArgs(native, followup), { timeoutMs: 45_000 });
        expect(read.signal, read.stderr).toBeNull();
        expect(read.code, read.stderr).toBe(0);
        expect(read.stdout).toContain('"workflow_id": "chatgpt/recent_chats"');
        expect(read.stdout).toContain('"status": "succeeded"');
        expect(await status()).toMatchObject({ type: 'job_status_reply', job_id: job.run_id, status: mode });
      }
      await native.close();
      stack = undefined;
      expect(posts(), 'total fixture POST attempts after the browser closes').toBe(1);
      expect(site.submissions).toHaveLength(1);
      expect((await fs.readFile(workflow)).equals(original), 'run used the unchanged ChatGPT manifest').toBe(true);
      finished = true;
    } finally {
      site.releaseSendAcknowledgements();
      try { await stack?.close(); } finally {
        await site.close();
        const report = testInfo.outputPath('write-once.json');
        await fs.writeFile(report, JSON.stringify({
          workflow_id: 'chatgpt/send', mode, verdict: finished ? 'passed' : 'failed',
          submit_attempts: posts(), submissions: site.submissions.length,
        }, null, 2) + '\n');
        await testInfo.attach('write-once.json', { path: report, contentType: 'application/json' });
      }
    }
  });
}
