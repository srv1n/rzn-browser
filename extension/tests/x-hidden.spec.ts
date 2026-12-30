import { chromium, expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
// @ts-ignore Shared hand-built GraphQL fixture.
import { userTweets } from '../../scripts/workflow_samples/x_fixtures.mjs';

test('X profile reads the same posts without drawing in a hidden tab', async ({}, info) => {
  const wf = JSON.parse(readFileSync(process.env.X_PROFILE_FIXTURE || '../workflows/x/x_profile_posts.json', 'utf8'));
  const inputs = (id: string) => wf.steps.find((s: any) => s.id === id).action.inputs;
  const urls = userTweets.responses.map((r: any) => new URL(r.url).pathname + new URL(r.url).search);
  const results: any[] = [];
  const server = createServer((req, res) => {
    if (req.url === '/reader.js') return res.writeHead(200, {'Content-Type': 'text/javascript'}).end(script.outputFiles[0].text);
    if (req.method === 'POST') {
      let data = '';
      req.on('data', part => { data += part; });
      req.on('end', () => { results.push(JSON.parse(data)); res.end(); });
      return;
    }
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    const index = urls.indexOf(req.url);
    if (index >= 0) {
      res.writeHead(200, {'Content-Type': 'application/json'});
      return res.end(JSON.stringify(userTweets.responses[index].json));
    }
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end(`<main></main><script src="/reader.js"></script><script>
      // One after another, as the page loads its batches: the reader keeps the order they came in.
      window.loaded = (async () => {
        const batches = [];
        for (const u of ${JSON.stringify(urls)}) batches.push(await (await fetch(u)).json());
        return batches;
      })().then(batches => {
        if (document.hidden) return;
        function draw(node) {
          if (!node || typeof node !== 'object' || node.promotedMetadata) return;
          const t = node.tweet_results?.result;
          if (t && !t.legacy.retweeted_status_result) {
            document.querySelector('main').insertAdjacentHTML('beforeend',
              '<article><a href="/jack/status/' + t.rest_id + '"><time></time></a><div data-testid="tweetText"></div></article>');
            document.querySelector('article:last-child div').textContent = t.legacy.full_text;
          }
          Object.values(node).forEach(draw);
        }
        draw(batches);
      });
      window.read().catch(e => ({error: String(e)})).then(result =>
        fetch('/result', {method: 'POST', body: JSON.stringify({...result, mode: location.pathname})}));
    </script>`);
  });
  const script = await build({bundle: true, write: false, stdin: {resolveDir: process.cwd(), contents: `
    import { installPageCapture } from './src/pageCapture';
    import { ResponseKeeper, parseCaptureSpec } from './src/networkCapture';
    const spec = ${JSON.stringify(inputs('capture'))};
    const capture = installPageCapture(window);
    capture.arm('job', spec, true);
    const keeper = new ResponseKeeper(parseCaptureSpec(spec));
    window.read = async () => {
      await window.loaded;
      const snapshot = async () => {
        for (const body of (await capture.take('job')).responses) keeper.add(body);
        return { captured_responses: { responses: keeper.responses() } };
      };
      const wait = async (params, arg0, arg1, arg2, arg3, arg4, arg5, arg6, arg7, arg8, arg9) => { ${inputs('s5').script} };
      const read = async (params, arg0, arg1, arg2, arg3, arg4, arg5, arg6, arg7, arg8, arg9) => { ${inputs('s6').script} };
      const drawn = document.querySelectorAll('article').length;
      await wait(${inputs('s5').captured_responses ? 'await snapshot()' : '{}'}, 'jack', '4');
      return { drawn, hidden: document.hidden, output: await read(await snapshot(), 'jack', '4') };
    };
  `}});
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + (server.address() as {port: number}).port;
  // Playwright emulates focus in every tab. Launch its Chromium directly
  // with a fresh profile and let the browser report actual visibility.
  const dir = info.outputPath('fixture');
  mkdirSync(dir, {recursive: true});
  writeFileSync(dir + '/manifest.json', JSON.stringify({
    manifest_version: 3, name: 'Fixture tabs', version: '1', background: {service_worker: 'worker.js'},
  }));
  writeFileSync(dir + '/worker.js', `
    chrome.runtime.onInstalled.addListener(async () => {
      await chrome.tabs.create({url: '${origin}/visible', active: true});
      await chrome.tabs.create({url: '${origin}/hidden', active: false});
    });
  `);
  const browser = spawn(chromium.executablePath(), [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--user-data-dir=' + info.outputPath('profile'), '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
    '--disable-extensions-except=' + dir, '--load-extension=' + dir, 'about:blank',
    '--use-mock-keychain', '--password-store=basic',
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []), // GitHub's Ubuntu refuses Chromium's own sandbox
  ], {stdio: 'ignore'});
  try {
    await expect.poll(() => results.length, {timeout: 40000}).toBe(2);
    const hidden = results.find(r => r.mode === '/hidden');
    const visible = results.find(r => r.mode === '/visible');
    expect(visible.error).toBeUndefined();
    expect(hidden.error).toBeUndefined();
    expect(hidden).toMatchObject({hidden: true, drawn: 0});
    expect(hidden.output.items.length).toBeGreaterThan(0);
    expect(visible).toMatchObject({hidden: false, drawn: 4});
    expect(hidden.output).toEqual(visible.output);
    console.log('Hidden vs visible:', hidden.drawn, visible.drawn, 'cards;', hidden.output.items.length, 'identical items');
  } finally {
    browser.kill();
    server.close();
  }
});
