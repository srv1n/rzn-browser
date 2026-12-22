// Temporary: finds which state makes a work tab screenshot hang on GitHub's Linux runners.
import { test } from '@playwright/test';
import http from 'node:http';
import { startNativeJobs } from './fixtures/nativeJobs';

const step = (id: string, kind: string, inputs: Record<string, unknown>, effects = ['browser_state'], timeout_ms = 20_000) => ({
  id, timeout_ms, action: {kind, inputs, side_effects: effects},
});
const page = (tall: boolean) => `<!doctype html><meta charset="utf-8"><title>Step fixture</title>
<button class="dismiss" onclick="this.remove()">Dismiss</button><input id="fill"><input id="type">
<button id="click">Click</button>${tall ? '<div style="height: 3400px"></div>' : ''}<div id="bottom"></div>`;
const all = ['decoy', 'tall', 'sibling', 'dismiss', 'type', 'click'];
// orig runs the product code as built; the others replace its repaint with one of their own.
const cases: [string, string[], string][] = [
  ['all', all, 'orig'], ['all', all, 'orig'], ['no-tall', all.filter(x => x !== 'tall'), 'orig'], ['minimal', [], 'orig'],
  ['all', all, 'pendingBackground'], ['all', all, 'pendingResize'], ['all', all, 'resizeFirst'], ['all', all, 'stallFirst'],
];

test('screenshot probe', async () => {
  test.skip(!process.env.CI && !process.env.RZN_SCREENSHOT_PROBE, 'diagnostic for the CI runner');
  test.setTimeout(420_000);
  const rows: string[] = [];
  for (const [name, on, mode] of cases.filter(c => !process.env.RZN_SCREENSHOT_PROBE || c.join().includes(process.env.RZN_SCREENSHOT_PROBE))) {
    const has = (x: string) => on.includes(x);
    const server = http.createServer((req, res) => {
      res.writeHead(200, {'content-type': 'text/html'}).end(req.url === '/actions' ? page(has('tall')) : '<!doctype html><main>x</main>');
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${(server.address() as any).port}`;
    let native: Awaited<ReturnType<typeof startNativeJobs>> | undefined;
    try {
      native = await startNativeJobs();
      if (has('decoy')) { const p = await native.context.newPage(); await p.goto(origin + '/decoy'); await p.bringToFront(); }
      await native.worker.evaluate(mode => {
        const log: string[] = (globalThis as any).__shotLog = [];
        const api = chrome.debugger as any; const send = api.sendCommand.bind(api);
        const start = Date.now();
        const traced = async (t: any, method: string, params: any) => {
          if (mode !== 'orig' && log.some(line => line.startsWith('state=')) && /captureScreenshot|MetricsOverride/.test(method) && !(mode === 'stallFirst')) return method.startsWith('Page') ? new Promise(() => {}) : {};
          if (method === 'Page.captureScreenshot') {
            const state: any = await send(t, 'Runtime.evaluate', {returnByValue: true,
              expression: '[document.visibilityState, document.hasFocus(), innerWidth, innerHeight, scrollY, devicePixelRatio].join()'});
            const tab = await chrome.tabs.get(t.tabId);
            log.push(`state=${state.result.value} active=${tab.active} tab=${tab.width}x${tab.height} clip=${JSON.stringify(params.clip)}`);
            if (mode === 'stallFirst' && log.filter(line => line.startsWith('state=')).length === 1) return new Promise(() => {});
            if (mode === 'resizeFirst') await send(t, 'Emulation.setDeviceMetricsOverride', {width: 1280, height: 721, deviceScaleFactor: 1, mobile: false});
            if (mode === 'pendingBackground') setTimeout(() => void send(t, 'Emulation.setDefaultBackgroundColorOverride', {color: {r: 255, g: 255, b: 255, a: 1}}), 1000);
            if (mode === 'pendingResize') setTimeout(() => void send(t, 'Emulation.setDeviceMetricsOverride', {width: 1280, height: 721, deviceScaleFactor: 1, mobile: false}), 1000);
          }
          const at = Date.now(); const i = log.push(`${method} @${at - start} PENDING`) - 1;
          try { const r = await send(t, method, params); log[i] = `${method} ${Date.now() - at}ms`; return r; }
          catch (e: any) { log[i] = `${method} ERR ${e?.message}`; throw e; }
        };
        // The router uses the callback form.
        api.sendCommand = (t: any, method: string, params: any, done?: (r: any) => void) => {
          const reply = traced(t, method, params);
          if (!done) return reply;
          void reply.then(done, () => done(undefined));
        };
      }, mode);
      const steps = [
        step('navigate', 'navigate_to_url', {url: origin + '/actions'}),
        ...(has('sibling') ? [step('open-sibling', 'open_new_tab', {url: origin + '/sibling'}), step('close-sibling', 'close_current_tab', {})] : []),
        ...(has('dismiss') ? [step('dismiss', 'dismiss_popups', {max_dismissals: 1, timeout_ms: 1800})] : []),
        ...(has('type') ? [step('type', 'type_text', {selector: '#type', text: 'typed', use_cdp: true})] : []),
        ...(has('click') ? [step('click', 'click_element', {selector: '#click', use_cdp: true})] : []),
        step('screenshot', 'take_screenshot', {selector: '#click', format: 'png'}, ['read_only', 'file_write'], 12_000),
      ];
      const file = await native.writeManifest('probe', {
        schema_version: 'rzn.workflow_manifest', id: 'loopback/probe', name: 'probe', version: '1.0.0', system: 'loopback', capability: 'loopback.probe',
        params: {properties: {}, additional_params: false}, runtime: {actor: 'supervisor', requires_cdp: true},
        side_effects: ['browser_state', 'read_only', 'file_write'].map(cls => ({class: cls, idempotency: 'safe_retry', confirmation_required: false, scopes: []})),
        steps, result: {contract: 'none', include_debug: false, output_selector: {step_id: 'navigate', path: '$'}},
      });
      const out = await native.startCli(['run', file, '--app-base', native.appBase, '--browser-instance', native.target.browser_instance_id,
        '--snapshot', 'none', '--timeout', '40']).done;
      const log = await native.worker.evaluate(() => (globalThis as any).__shotLog as string[]).catch(e => [String(e)]);
      rows.push(`PROBE ${name}/${mode} exit=${out.code} ${out.stdout.match(/\[ERR\].*/)?.[0] ?? ''}\n    ${log.slice(-12).join(' | ')}`);
    } catch (e) { rows.push(`PROBE ${name}/${mode} THREW ${String(e).slice(0, 200)}`); }
    finally { await native?.close().catch(() => {}); server.closeAllConnections(); server.close(); }
    console.log(rows.at(-1));
  }
});
