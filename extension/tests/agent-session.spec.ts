import { expect, test } from '@playwright/test';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startNativeJobs } from './fixtures/nativeJobs';

test.skip(process.env.RZN_E2E_NATIVE_JOBS !== '1', 'requires the built CLI and native host');
test.skip(process.env.RZN_OFFLINE_FIXTURE === '1', 'requires the ordinary Chromium extension with the test bridge');

type Native = Awaited<ReturnType<typeof startNativeJobs>>;

async function serveFixture() {
  const clicks: string[] = [];
  const modelRequests: { body: string; authorization?: string }[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/agent' || req.url === '/owner')) {
      const page = req.url.slice(1);
      res.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'}).end(`
        <!doctype html><title>${page} fixture</title><main id="results">
          <article>${page} first result</article><article>${page} second result</article>
          <button id="fixture-button">Click the ${page} fixture button</button>
        </main><script>document.querySelector('#fixture-button').addEventListener('click', () =>
          fetch('/click/${page}', {method: 'POST', keepalive: true}));</script>`);
      return;
    }
    if (req.method === 'POST' && (req.url === '/click/agent' || req.url === '/click/owner')) {
      clicks.push(req.url);
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'POST' && (req.url === '/v1/responses' || req.url === '/v1/chat/completions')) {
      let body = '';
      req.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => {
        modelRequests.push({body, authorization: req.headers.authorization});
        const action = JSON.stringify({action: {method: 'click', selector: '#fixture-button'}, reason: 'loopback fixture'});
        const reply = req.url === '/v1/responses'
          ? {status: 'completed', output_text: action}
          : {choices: [{message: {content: action}, finish_reason: 'stop'}]};
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(reply));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {origin, clicks, modelRequests, close: () => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  })};
}

async function tabsAt(fx: Native, url: string) {
  return fx.worker.evaluate(async url => (await chrome.tabs.query({}))
    .filter(tab => tab.url === url).map(tab => tab.id!), url);
}

async function isolatedCli(fx: Native, origin: string) {
  const binary = await fs.realpath(process.env.RZN_BROWSER_BIN ?? fileURLToPath(
    new URL('../../target/debug/rzn-browser', import.meta.url),
  ));
  await fs.writeFile(path.join(fx.dir, '.env'), '');
  // Only copy the fixture's identity, paths and network restrictions. Real
  // provider keys, custom endpoints and workspace dotenv are excluded.
  const env = Object.fromEntries(Object.entries(fx.env).filter(([key]) => /^(?:PATH|HOME|CFFIXED_USER_HOME|USERPROFILE|XDG_(?:CONFIG|CACHE|DATA|STATE)_HOME|RZN_APP_BASE_DIR|RZN_SUPERVISOR_APP_BASE|(?:HTTP|HTTPS|ALL|NO)_PROXY)$/i.test(key)));
  Object.assign(env, {
    RZN_SUPERVISOR_SOCKET_PATH: fx.socketPath, RZN_SUPERVISOR_TOKEN_PATH: fx.tokenPath,
    RZN_DISABLE_SUPERVISOR_SELF_HEAL: '1',
    LLM_PROVIDER: 'openai', OPENAI_BASE_URL: origin + '/v1',
    OPENAI_MODEL_PLANNING: 'gpt-4o-mini', OPENAI_API_KEY: 'loopback-fixture',
  });
  const options = { cwd: fx.dir, env, timeout: 45_000, killSignal: 'SIGKILL' as const };
  function command(args: string[]) {
    return new Promise<any>((resolve, reject) => {
      execFile(binary, args, options, (error, stdout, stderr) => {
        if (error) { reject(new Error(`CLI ${args[0]} failed: ${stderr || error.message}`)); return; }
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`CLI ${args[0]} did not return JSON: ${stdout}\n${stderr}`)); }
      });
    });
  }
  async function withMcp(body: (rpc: (method: string, params?: object) => Promise<any>) => Promise<void>) {
    const child = spawn(binary, ['mcp', 'browser', '--app-base', fx.appBase], {...options, stdio: ['pipe', 'pipe', 'pipe']});
    const output = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
    child.stdin.on('error', () => {});
    const closed = new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.once('close', () => resolve());
    });
    void closed.catch(() => {});
    let id = 0;
    async function rpc(method: string, params: object = {}) {
      const next = ++id;
      child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:next, method, params}) + '\n');
      const frame = await output.next();
      if (frame.done) throw new Error(`MCP exited during ${method}: ${stderr}`);
      const reply = JSON.parse(frame.value);
      expect(reply.id).toBe(next);
      expect(reply.error).toBeUndefined();
      return reply.result;
    }
    try {
      const initialized = await rpc('initialize', {protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'loopback-test', version:'1'}});
      expect(initialized.protocolVersion).toBe('2025-06-18');
      child.stdin.write(JSON.stringify({jsonrpc:'2.0', method:'notifications/initialized'}) + '\n');
      await body(rpc);
    } finally {
      child.stdin.end();
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
      try { await closed; } finally { clearTimeout(kill); }
    }
  }
  return {command, withMcp};
}

test('agent_session_callers: desktop RPCs, CLI observe and act, and MCP use owned loopback tabs', async () => {
  test.setTimeout(130_000);
  const web = await serveFixture();
  let fx: Native | undefined;
  try {
    const native = fx = await startNativeJobs();
    const cli = await isolatedCli(native, web.origin);
    const url = web.origin + '/agent';
    const ownerUrl = web.origin + '/owner';
    const owner = await native.context.newPage();
    await owner.goto(ownerUrl);
    const [ownerId] = await tabsAt(native, ownerUrl);
    expect(ownerId).toEqual(expect.any(Number));

    // The desktop bridge uses these same tools and obtains the ID from the
    // open response before asking for a step, snapshot and close.
    const call = (method: string, params: object) => cli.command([
      'supervisor', 'call', method, '--app-base', native.appBase, '--json', '--params', JSON.stringify(params),
    ]);
    const opened = await call('browser.session_open', {url});
    expect(opened).toMatchObject({ok: true, session_id: expect.any(String), queue_position: expect.any(Number)});
    const session_id = opened.session_id;
    expect(await call('browser.execute_step', {session_id, step: {type:'get_current_url'}}))
      .toMatchObject({success: true, result: {url}});
    const [ownedId] = await tabsAt(native, url);
    expect(ownedId).toEqual(expect.any(Number));
    expect(ownedId).not.toBe(ownerId);
    expect(await call('browser.snapshot', {session_id}))
      .toMatchObject({success: true, current_tab_id: ownedId, dom_hash: expect.any(String)});
    const refused = await call('browser.execute_step', {
      session_id, current_tab_id: ownerId, step: {type:'click_element', selector:'#fixture-button'},
    });
    expect(refused).toMatchObject({success: false, error_code: 'session_tab_mismatch'});
    expect(await call('browser.session_close', {session_id})).toMatchObject({ok: true, tab_closed: true});
    await expect.poll(() => tabsAt(native, url)).toEqual([]);
    expect(await tabsAt(native, ownerUrl)).toEqual([ownerId]);
    expect(web.clicks).toEqual([]);

    const observation = await cli.command(['observe', 'find result cards', '--url', url]);
    expect(observation).toMatchObject({success: true, result: {candidates: expect.arrayContaining([
      expect.objectContaining({selector: '#results article', sample_text: 'agent first result'}),
    ])}});
    await expect.poll(() => tabsAt(native, url)).toEqual([]);

    const action = await cli.command(['act', 'Click the agent fixture button', '--url', url, '--json']);
    expect(action).toMatchObject({
      inventory: expect.stringContaining('selector_hint=#fixture-button'),
      step: {type: 'click_element', selector: '#fixture-button'},
      result: {success: true},
    });
    expect(web.modelRequests).toHaveLength(1);
    expect(web.modelRequests[0]).toMatchObject({
      authorization: 'Bearer loopback-fixture', body: expect.stringContaining('selector_hint=#fixture-button'),
    });
    await expect.poll(() => web.clicks).toEqual(['/click/agent']);
    await expect.poll(() => tabsAt(native, url)).toEqual([]);

    await cli.withMcp(async rpc => {
      async function tool(name: string, args: object) {
        const result = await rpc('tools/call', {name, arguments: args});
        expect(result.structuredContent.status, JSON.stringify(result)).toBe('succeeded');
        return result.metadata.rzn_raw_supervisor_response;
      }
      const {session_id} = await tool('browser.session_open', {url});
      expect(session_id).toEqual(expect.any(String));
      expect(await tool('browser.execute_step', {session_id, step:{type:'get_current_url'}}))
        .toMatchObject({success:true, result:{url}});
      expect(await tool('browser.snapshot', {session_id})).toMatchObject({success:true, dom_hash:expect.any(String)});
      expect(await tool('browser.session_close', {session_id})).toMatchObject({ok:true, tab_closed:true});
    });
    expect(await tabsAt(native, ownerUrl)).toEqual([ownerId]);
    await expect.poll(() => tabsAt(native, url)).toEqual([]);
  } finally {
    try { await fx?.close(); } finally { await web.close(); }
  }
});
