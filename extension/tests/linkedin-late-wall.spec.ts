import { expect, test } from '@playwright/test';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startNativeJobs } from './fixtures/nativeJobs';

test.skip(process.env.RZN_OFFLINE_FIXTURE === '1', 'requires the production extension with the test bridge');

// linkedin/posts through the real CLI and extension, on pages served as www.linkedin.com: the first
// page is always fine, and the sign-in page comes after it.
const workflow = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../workflows/linkedin/linkedin_posts.json');
const nav = '<div class="global-nav__me"></div>';
const post = (id: string) => `<div class="feed-shared-update-v2" data-urn="urn:li:activity:${id}"><a class="update-components-actor__meta-link" href="/company/x/"><span class="update-components-actor__title">X</span></a><div class="update-components-text">Hello</div></div>`;
const posts = nav + post('7270000000000000000');
// LinkedIn keeps adding frames to a page that has loaded, and Chrome calls the tab "loading" for each.
const frames = '<script>addEventListener("load", () => { setInterval(() => { document.querySelector("iframe")?.remove(); document.body.append(Object.assign(document.createElement("iframe"), { src: "/frame?" + Math.random() })); }, 60); })</script>';
// On a busy computer the page also takes seconds to settle: here it works in one-second blocks for 7 s and rewrites its address after each.
const busy = '<script>addEventListener("load", () => { let n = 0; const work = () => { const end = Date.now() + 1000; while (Date.now() < end); history.replaceState(null, "", "?settling=" + n++); if (n < 7) setTimeout(work, 5); }; setTimeout(work, 5); })</script>';
const signIn = '<form class="login__form"><input type="password"></form>';
const pages: Record<string, string> = {
  '/company/redirected/': nav, '/company/midway/': nav, '/company/fine/': nav + frames + busy, '/frame': 'frame',
  // LinkedIn rewrites the address of a page it has just shown.
  '/company/fine/posts/': posts.replaceAll('/company/x/', '/company/fine/') + '<script>addEventListener("load", () => { let n = 0; const t = setInterval(() => { history.replaceState(null, "", "?feedView=" + n++); if (n > 20) clearInterval(t); }, 40); })</script>' + frames,
  // Signed out while the list is being read: the page itself goes to the sign-in page.
  '/company/midway/posts/': posts.replaceAll('/company/x/', '/company/midway/') + '<script>setTimeout(() => location.assign("/login?fromSignIn=true"), 3500)</script>',
  '/login': signIn, '/uas/login': signIn,
};

test('a LinkedIn sign-in page after the first page is a typed auth stop, printed by the CLI', async () => {
  test.setTimeout(240_000);
  const dir = await fs.mkdtemp('/tmp/rzn-li-cert-');
  const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=www.linkedin.com']);
  const server = createServer({ key: await fs.readFile(key), cert: await fs.readFile(cert) }, (request, response) => {
    const at = new URL(request.url!, 'https://www.linkedin.com');
    if (at.pathname === '/company/redirected/posts/') return void response.writeHead(302, { location: '/uas/login?session_redirect=' + encodeURIComponent(at.href) }).end();
    const body = pages[at.pathname];
    response.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><body>${body ?? ''}</body>`);
  });
  await rm(dir);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  let native: Awaited<ReturnType<typeof startNativeJobs>> | undefined;
  try {
    const browser = native = await startNativeJobs({ loopbackHttps: { host: 'www.linkedin.com', port: (server.address() as AddressInfo).port } });
    const run = async (account: string, flags: string[] = []) => {
      const out = await browser.command([...flags, 'run', workflow, '--param', `account=company/${account}`, '--app-base', browser.appBase,
        '--browser-instance', browser.target.browser_instance_id, '--snapshot', 'none'], { timeoutMs: 100_000 });
      const start = out.stdout.search(/^\{$/m);
      return { ...out, frame: start < 0 ? null : JSON.parse(out.stdout.slice(start, out.stdout.lastIndexOf('\n}') + 2)) };
    };
    const fine = await run('fine');
    expect(fine.code, fine.stderr).toBe(0);
    expect(fine.frame.output).toMatchObject({ stop_reason: 'limit', items: [{ key: 'linkedin:post:7270000000000000000' }] });
    for (const account of ['redirected', 'midway']) {
      const stopped = await run(account);
      expect(stopped.code).toBe(1);
      expect(stopped.frame, stopped.stdout + stopped.stderr).toMatchObject({ status: 'failed', failure_summary: { error_class: 'auth_wall' },
        output: { type: 'rzn.items/v2', items: [], stop_reason: 'auth', account: { context: 'public' } } });
    }
    const agent = await run('redirected', ['--agent-output']);
    expect(agent.frame, agent.stdout + agent.stderr).toMatchObject({ success: false, result: { type: 'rzn.items/v2', stop_reason: 'auth' } });
  } finally {
    try { await native?.close(); } finally { server.close(); server.closeAllConnections(); }
  }
});

const rm = (dir: string) => fs.rm(dir, { recursive: true, force: true });
