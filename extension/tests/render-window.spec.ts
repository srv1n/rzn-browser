import { test, expect, chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// The same server job, with and without render:true. Only the policy is a
// fixture; use the real ownership, window creation and debugger refusal code.
test('server list draws without selecting the job in the user window', async ({}, info) => {
  const results: any[] = [];
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => { console.log(body); results.push(JSON.parse(body)); res.end(); });
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<ul></ul><script>
      let frames = 0;
      function draw() {
        document.body.dataset.frames = String(++frames);
        if (frames === 6) document.querySelector('ul').innerHTML = '<li>Post</li>';
        requestAnimationFrame(draw);
      }
      requestAnimationFrame(draw);
    </script>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = 'http://127.0.0.1:' + (server.address() as {port: number}).port;
    const dir = info.outputPath('fixture');
    mkdirSync(dir, {recursive: true});
    writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Local rendering test', version: '1',
      permissions: ['tabs', 'alarms', 'storage', 'scripting', 'webNavigation'],
      host_permissions: ['http://127.0.0.1/*'], background: {service_worker: 'worker.js'},
    }));
    const headed = process.env.RZN_PW_HEADFUL === '1';
    // A tiling window manager may move or focus the popup when resized.
    // Run the stricter occlusion experiment separately from normal placement.
    const modes = headed && process.env.RZN_TEST_OCCLUSION === '1' ? ['inactive', 'render', 'covered'] : ['inactive', 'render'];
    await build({
      bundle: true, outfile: path.join(dir, 'worker.js'),
      stdin: {resolveDir: process.cwd(), contents: `
        import { installOwnedWorkflowTabs } from './src/runner/ownedTabBrowser';
        import { defaultWorkTabPolicy } from './src/workflowTabLifecycle';
        import { assertDebuggerAllowed } from './src/cdp/attach';
        import { workTabPolicies } from 'virtual:rzn-work-tab-policies';
        const tabs = installOwnedWorkflowTabs(async id => {
          for (let i = 0; i < 100; i++) {
            if ((await chrome.tabs.get(id)).status === 'complete') return;
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          throw Error('loading');
        }, { mode: 'shared' });
        const focused = [];
        chrome.windows.onFocusChanged.addListener(id => focused.push(id));
        self.run = async (site, render, cover) => {
          workTabPolicies.fixture = { site, render };
          const first = await chrome.windows.getLastFocused({windowTypes:['normal']});
          await chrome.windows.update(first.id, {focused:true});
          let user;
          for (let i = 0; i < 30; i++) {
            await new Promise(resolve => setTimeout(resolve, 100));
            user = await chrome.windows.get(first.id, {populate:true});
            if (user.focused) break;
          }
          if (!user.focused) throw Error('Fixture window did not have focus before ' + site);
          const active = user.tabs.find(t => t.active).id;
          focused.length = 0;
          tabs.open('job', {source:'fleet', account:'profile', requesterId:'fixture',
            workflowHash:'test', policy:defaultWorkTabPolicy(site)}, () => false);
          try {
            const {tabId} = await tabs.navigate('job', site + '/list', 3000);
            const tab = await chrome.tabs.get(tabId);
            if (cover) {
              await chrome.windows.update(tab.windowId, {left:user.left+40, top:user.top+80, width:500, height:400});
            }
            const read = async () => (await chrome.scripting.executeScript({target:{tabId},
              func: () => ({visible:document.visibilityState, count:document.querySelectorAll('li').length, frames:document.body.dataset.frames})
            }))[0].result;
            await new Promise(resolve => setTimeout(resolve, 1200));
            const before = await read();
            await new Promise(resolve => setTimeout(resolve, 800));
            const after = await read();
            const current = await chrome.windows.getLastFocused({populate:true});
            const denied = await assertDebuggerAllowed(tabId).then(() => false, () => true);
            const w = await chrome.windows.get(tab.windowId);
            const covered = w.left >= current.left && w.top >= current.top &&
              w.left+w.width <= current.left+current.width && w.top+w.height <= current.top+current.height;
            return {before, after, covered, bounds:[current,w].map(t => [t.left,t.top,t.width,t.height]), denied, initialFocus:user.focused, selected:tab.active, focused, user:user.id,
              unchanged: current.focused && current.id === user.id && current.tabs.find(t => t.active).id === active};
          } finally { await tabs.finish('job', false); }
        };
        (async () => {
          const site = '${origin}';
          const post = value => fetch(site, {method:'POST', body:JSON.stringify(value)});
          try {
            await new Promise(resolve => setTimeout(resolve, 3500));
            for (const mode of ${JSON.stringify(modes)}) {
              const result = await self.run(site, mode !== 'inactive', mode === 'covered');
              await post({...result, mode, remaining:(await chrome.tabs.query({})).length});
            }
          } catch (error) { await post({error:String(error), stack:error.stack}); }
        })();
      `},
      plugins: [{name:'fixture', setup(b) {
        b.onResolve({filter:/^virtual:rzn-work-tab-policies$/}, () => ({namespace:'test', path:'policy'}));
        b.onLoad({filter:/.*/, namespace:'test'}, () => ({contents:'export const workTabPolicies = {}; export const listingWorkTabPolicy = () => null;'}));
      }}],
    });
    // Playwright attaches to every page and emulates focus, which draws even
    // inactive tabs. Launch its Chromium directly and report over loopback.
    const browser = spawn(chromium.executablePath(), [
      ...(headed ? [] : ['--headless=new']), '--no-first-run', '--no-default-browser-check',
      '--user-data-dir=' + info.outputPath('profile'), '--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
      '--disable-background-networking', '--window-position=20,30', '--window-size=1050,800',
      '--disable-extensions-except=' + dir, '--load-extension=' + dir, 'about:blank',
      '--use-mock-keychain', '--password-store=basic',
    ], {stdio: 'ignore'});
    try {
      await expect.poll(() => results.length === modes.length || results.some(r => r.error),
        {timeout: 35000}).toBe(true);

      for (const result of results) {
        expect(result.error).toBeUndefined();
        expect(result.denied).toBe(true);
        expect(result.initialFocus).toBe(true);
        expect(result.unchanged).toBe(true);
        expect(result.focused.filter((id: number) => id !== result.user)).toEqual([]);
        expect(result.selected).toBe(result.mode !== 'inactive');
        if (result.mode === 'covered') expect(result.covered).toBe(true);
        expect(result.after.count).toBe(result.mode === 'inactive' ? 0 : 1);
        expect(result.remaining).toBe(1);
      }
    } finally { browser.kill(); }
  } finally { server.close(); }
});
