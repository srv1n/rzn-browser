// BFL-T-0050 spike harness: can an unpacked extension write its own folder (way A, downloads)?
// Does Chrome accept a worker, content scripts and web-accessible resources under v/<version>/,
// and does chrome.runtime.reload() pick up a rewritten manifest with a new worker path?
//
// Runs Playwright's bundled Chromium directly (never the person's Chrome), headless, in a fresh
// profile whose downloads folder is <tmp>/Downloads. The toy extension is "unzipped" to
// <tmp>/Downloads/rzn-extension and loaded from there with --load-extension. Its worker
// (toy/sw.js) runs every probe and POSTs the results here. Raw CDP is used once, to turn on
// Developer mode (a reload disables an unpacked extension without it); Playwright's own launcher
// is not used because it takes over the download behaviour.
//
//   bun spikes/self-update/run.ts            # way A, "Ask where to save" off
//   bun spikes/self-update/run.ts ask        # with "Ask where to save each file" on
import { chromium } from 'playwright';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const mode = process.argv[2] === 'ask' ? 'ask' : 'plain';
const here = path.dirname(new URL(import.meta.url).pathname);
const root = fs.mkdtempSync(path.join(os.tmpdir(), `rzn-self-update-${mode}-`));
const downloads = path.join(root, 'Downloads');
const extDir = path.join(downloads, 'rzn-extension');
const profile = path.join(root, 'profile');

function manifest(version: string, n: number) {
  return {
    manifest_version: 3,
    name: 'RZN self-update spike',
    version,
    background: { service_worker: `v/${n}/sw.js` },
    content_scripts: [{ matches: ['http://127.0.0.1/*'], js: [`v/${n}/cs.js`] }],
    web_accessible_resources: [{ resources: [`v/${n}/war.txt`], matches: ['http://127.0.0.1/*'] }],
    permissions: ['downloads', 'downloads.ui', 'tabs', 'storage'],
    host_permissions: ['http://127.0.0.1/*'],
  };
}

const reports: any[] = [];
let finish!: () => void;
const finished = new Promise<void>((resolve) => (finish = resolve));
let port = 0;
// The worker's first call waits until Developer mode is on, so its reload at the end is honoured.
let markReady!: () => void;
const ready = new Promise<void>((resolve) => (markReady = resolve));

const PAGE = `<!doctype html><title>spike page</title><script>
const id = new URLSearchParams(location.search).get('id');
(async () => {
  const out = {};
  for (const n of [1, 2]) {
    try { const r = await fetch('chrome-extension://' + id + '/v/' + n + '/war.txt'); out['v' + n] = r.ok ? await r.text() : 'HTTP ' + r.status; }
    catch (e) { out['v' + n] = 'blocked'; }
  }
  await fetch('/report', { method: 'POST', body: JSON.stringify({ probe: 'web_accessible_resources', result: out }) });
})();
</script>`;

const files: Record<string, string | Buffer> = {
  'probe.js': '/* probe js */',
  'probe.html': '<!doctype html><p>probe html</p>',
  'probe.json': '{"probe":"json"}',
  'probe.wasm': Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
  'v/2/war.txt': 'war v2',
};
const types: Record<string, string> = { js: 'text/javascript', html: 'text/html', json: 'application/json', wasm: 'application/wasm', txt: 'text/plain' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    if (url.pathname === '/report') {
      const entry = JSON.parse(body);
      reports.push(entry);
      console.log(JSON.stringify(entry));
      if (entry.probe === 'done') setTimeout(finish, 500);
      res.end('ok');
    } else if (url.pathname === '/mode') {
      void ready.then(() => res.end(JSON.stringify({ mode })));
    } else if (url.pathname === '/page') {
      res.setHeader('content-type', 'text/html');
      res.end(PAGE);
    } else if (url.pathname.startsWith('/files/')) {
      const name = url.pathname.slice('/files/'.length);
      let content: string | Buffer | undefined = files[name];
      if (name === 'manifest.json') content = JSON.stringify(manifest('2.0', 2), null, 2);
      if (name === 'v/2/sw.js') content = fs.readFileSync(path.join(here, 'toy/sw.js'), 'utf8').replace('__PORT__', String(port));
      if (name === 'v/2/cs.js') content = fs.readFileSync(path.join(here, 'toy/cs.js'), 'utf8');
      if (content === undefined) return void ((res.statusCode = 404), res.end());
      res.setHeader('content-type', types[name.split('.').pop()!] ?? 'application/octet-stream');
      res.end(content);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
});

async function devModeOn(debugPort: number) {
  const created = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?chrome://extensions`, { method: 'PUT' })).json();
  const ws = new WebSocket(created.webSocketDebuggerUrl);
  await new Promise((resolve) => (ws.onopen = resolve));
  const call = (id: number, method: string, params: object) =>
    new Promise<any>((resolve) => {
      ws.addEventListener('message', function on(event) {
        const msg = JSON.parse(String(event.data));
        if (msg.id === id) {
          ws.removeEventListener('message', on);
          resolve(msg.result);
        }
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await new Promise((r) => setTimeout(r, 1500));
  const result = await call(1, 'Runtime.evaluate', {
    expression: `(() => { const t = document.querySelector('extensions-manager').shadowRoot.querySelector('extensions-toolbar').shadowRoot.querySelector('#devMode'); if (!t.checked) t.click(); return t.checked; })()`,
    returnByValue: true,
  });
  ws.close();
  await fetch(`http://127.0.0.1:${debugPort}/json/close/${created.id}`);
  return result?.result?.value;
}

async function main() {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as any).port;

  // The "unzipped" version 1, as a person would have it.
  fs.mkdirSync(path.join(extDir, 'v/1'), { recursive: true });
  fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest('1.0', 1), null, 2));
  fs.writeFileSync(path.join(extDir, 'v/1/sw.js'), fs.readFileSync(path.join(here, 'toy/sw.js'), 'utf8').replace('__PORT__', String(port)));
  fs.copyFileSync(path.join(here, 'toy/cs.js'), path.join(extDir, 'v/1/cs.js'));
  fs.writeFileSync(path.join(extDir, 'v/1/war.txt'), 'war v1');

  fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
  fs.writeFileSync(
    path.join(profile, 'Default', 'Preferences'),
    JSON.stringify({
      download: { default_directory: downloads, prompt_for_download: mode === 'ask', directory_upgrade: true },
      savefile: { default_directory: downloads },
      extensions: { ui: { developer_mode: true } },
    }),
  );

  const browser = spawn(
    chromium.executablePath(),
    [
      `--user-data-dir=${profile}`,
      '--headless=new',
      '--no-first-run',
      '--use-mock-keychain',
      '--password-store=basic',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', process.env.SPIKE_STDERR ? 'inherit' : 'ignore'] },
  );
  process.on('exit', () => browser.kill('SIGKILL'));
  // Chrome writes the port it picked into DevToolsActivePort.
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 300 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
  const debugPort = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
  const version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
  console.log(JSON.stringify({ probe: 'browser', result: version.Browser, mode, root }));
  console.log(JSON.stringify({ probe: 'developer_mode', result: await devModeOn(debugPort) }));
  markReady();

  await Promise.race([finished, new Promise((r) => setTimeout(r, 60_000))]);
  browser.kill();

  // What landed on disk, and whether macOS quarantined it.
  const listing = execFileSync('find', [extDir, '-type', 'f'], { encoding: 'utf8' }).trim().split('\n').map((f) => path.relative(extDir, f)).sort();
  console.log(JSON.stringify({ probe: 'disk', result: listing }));
  const strays = fs.readdirSync(downloads).filter((f) => f !== 'rzn-extension');
  console.log(JSON.stringify({ probe: 'downloads_root_strays', result: strays }));
  const xattr = (file: string) => {
    try {
      return execFileSync('xattr', [path.join(extDir, file)], { encoding: 'utf8' }).trim() || 'none';
    } catch {
      return 'missing';
    }
  };
  console.log(JSON.stringify({ probe: 'xattr', result: { 'v/2/sw.js': xattr('v/2/sw.js'), 'manifest.json': xattr('manifest.json') } }));
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
