// YouTube can send the page to Google's bot check or its cookie choice while youtube/transcript reads
// it. That ends the running script; the runner runs a reading step again
// (`a_replaced_page_reruns_only_a_step_that_reads` in rzn_runner), and the script names what it finds.
//
//   bun run build:dev && bun x playwright test tests/e2e/youtube_wall_redirect.spec.ts
import { chromium, test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wakeBackground } from '../fixtures/wake-background';

const here = path.dirname(fileURLToPath(import.meta.url));
const step = JSON.parse(fs.readFileSync(path.resolve(here, '../../../workflows/youtube/youtube-transcript.json'), 'utf8')).steps.at(-1);
const ID = 'abcdefghij1';

test('a page sent to the bot check or the cookie choice mid-read says so when the step runs again', async () => {
  test.setTimeout(90_000);
  expect(step.side_effects ?? step.action.side_effects).toEqual(['read_only']);
  const extension = path.resolve(here, '../../dist/chrome');
  // Every host resolves to this server: nothing reaches the real sites.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-yt-wall-'));
  const [key, cert] = ['key.pem', 'cert.pem'].map((file) => path.join(dir, file));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=www.youtube.com'], { stdio: 'ignore' });
  let wall = '';
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(req.headers.host === 'www.youtube.com' ? `<p>watch</p><script>setTimeout(() => { location.href = '${wall}'; }, 4000)</script>` : '<p>wall</p>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', args: [`--host-resolver-rules=MAP * 127.0.0.1:${(server.address() as any).port}`, '--no-proxy-server', '--ignore-certificate-errors', '--disable-background-networking', '--disable-component-update', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    const worker = await wakeBackground(context);
    await expect.poll(() => worker.evaluate(() => typeof (globalThis as any).__rznTestHandleBrokerMessage), { timeout: 10_000 }).toBe('function');
    const send = (one: object) => worker.evaluate((payload) => (globalThis as any).__rznTestHandleBrokerMessage({ cmd: 'execute_step', payload }), { session_id: 'pw-wall', step: one });
    const read = { type: step.action.kind, ...step.action.inputs, args: [ID], timeout_ms: step.timeout_ms };
    for (const [url, says] of [['https://www.google.com/sorry/index', 'SITE_CHALLENGE: bot_check'], ['https://consent.youtube.com/m', 'consent_required']]) {
      wall = url;
      expect((await send({ type: 'navigate_to_url', url: 'https://www.youtube.com/watch?v=' + ID })).success).toBe(true);
      const cut = await send(read);
      expect(cut.success).toBe(false);
      expect(cut.error_msg).toMatch(/^EXEC_CONTEXT_DESTROYED/);
      expect((await send(read)).error_msg).toContain(says);
    }
  } finally { await context.close(); server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true }); }
});
