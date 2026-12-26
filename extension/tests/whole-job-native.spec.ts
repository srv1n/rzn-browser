import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { canonical } from './fixtures/fake-reddit-fleet';
import { startNativeJobs, type CliOutcome } from './fixtures/nativeJobs';

test.skip(process.env.RZN_E2E_NATIVE_JOBS !== '1', 'set RZN_E2E_NATIVE_JOBS=1 after building the native CLI and host');
test.skip(process.env.RZN_OFFLINE_FIXTURE === '1', 'requires the ordinary Chromium extension bundle with only the test bridge enabled');

const fixtureText = 'whole job loopback';
const page = `<meta charset="utf-8"><style>body{margin:0}#capture{width:113px;height:47px;background:#1264b5;color:white}</style><div id="capture">${fixtureText}</div>`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

async function serve(handler: RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/fixture`,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

function sendPage(response: http.ServerResponse) {
  response.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'}).end(page);
}

const step = (id: string, kind: string, inputs: Record<string, unknown>, side_effects: string[]) => ({
  id, action: {kind, inputs, side_effects}, timeout_ms: 25_000,
});

function manifest(name: string, script: string, screenshot = false) {
  return {
    schema_version: 'rzn.workflow_manifest', id: `loopback/${name}`, name, version: '1.0.0',
    system: 'loopback', capability: `loopback.${name}`,
    params: {properties: {url: {kind: 'string', required: true}}, additional_params: false},
    side_effects: ['browser_state', 'read_only', ...(screenshot ? ['file_write'] : [])].map(cls => ({
      class: cls, idempotency: 'safe_retry', confirmation_required: false, scopes: [],
    })),
    runtime: {actor: 'supervisor', requires_cdp: screenshot},
    steps: [
      step('open', 'navigate_to_url', {url: '{url}'}, ['browser_state']),
      step('read', 'execute_javascript', {world: 'isolated', return_value: true, script}, ['read_only']),
      ...(screenshot ? [step('clip', 'take_screenshot', {selector: '#capture', format: 'png'}, ['read_only', 'file_write'])] : []),
    ],
    result: {contract: 'none', include_debug: false, output_selector: {step_id: 'read', path: '$.result'}},
  };
}

function resultFromCli(result: CliOutcome) {
  // Progress precedes the base CLI's pretty JSON; --output-file notices can follow it.
  expect(result.code, result.stderr).toBe(0);
  const start = result.stdout.indexOf('\n{\n');
  const end = result.stdout.indexOf('\n}\n', start);
  expect(start, 'final JSON must reach the CLI').toBeGreaterThanOrEqual(0);
  expect(end, 'final JSON must contain the closing brace').toBeGreaterThan(start);
  return JSON.parse(result.stdout.slice(start + 1, end + 2));
}

function cliArgs(fx: Awaited<ReturnType<typeof startNativeJobs>>, workflow: string, url: string) {
  return ['run', workflow, '--app-base', fx.appBase, '--browser-instance', fx.target.browser_instance_id,
    '--param', `url=${url}`, '--snapshot', 'none', '--timeout', '45'];
}

test('events_stream_to_requester and screenshot_artifact_roundtrip through the native CLI', async () => {
  test.setTimeout(130_000);
  const fx = await startNativeJobs();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let requested = false;
  let fixture: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    fixture = await serve((req, res) => {
      if (req.url !== '/fixture') { res.writeHead(404).end(); return; }
      requested = true;
      void pending.then(() => { if (!res.destroyed) sendPage(res); });
    });
    const workflow = await fx.writeManifest('selector-shot', manifest('selector-shot',
      'return { marker: document.querySelector("#capture").textContent };', true));
    const copied = path.join(fx.dir, 'requested.png');
    const run = fx.startCli([...cliArgs(fx, workflow, fixture.url), '--output-file', copied]);
    // A withheld HTTP response prevents any terminal result. If progress only arrived
    // with the result, the first step notice could never satisfy this assertion.
    await expect.poll(() => ({requested, progress: run.stdout.includes('[STEP] 1/3 open (navigate_to_url)')}),
      {timeout: 15_000, message: 'the CLI prints progress while the page response is still held'})
      .toEqual({requested: true, progress: true});
    expect(run.child.exitCode).toBeNull();
    release();
    const completed = await run.done;
    const result = resultFromCli(completed);
    const ordered = ['open (navigate_to_url)', 'read (execute_javascript)', 'clip (take_screenshot)'];
    const lines = completed.stdout.split('\n').filter(line =>
      line.startsWith('[STEP] ') || ordered.some(label => line === `[OK] ${label}`),
    );
    expect(lines).toEqual(ordered.flatMap((label, i) => [`[STEP] ${i + 1}/3 ${label}`, `[OK] ${label}`]));
    expect(result).toMatchObject({version: 'rzn.run_result', workflow_id: 'loopback/selector-shot', status: 'succeeded',
      output: {marker: fixtureText}, artifacts: [{id: 'clip', kind: 'screenshot', media_type: 'image/png'}]});

    const shot = result.output.artifacts.screenshots[0].path;
    expect(result.artifacts[0].uri).toBe(shot);
    expect(path.dirname(await fs.realpath(shot))).toBe(await fs.realpath(path.join(fx.appBase, 'runs', 'artifacts', result.run_id)));
    const png = await fs.readFile(shot);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([113, 47]);
    expect(await fs.readFile(copied)).toEqual(png);
  } finally {
    release();
    try { await fixture?.close(); } finally { await fx.close(); }
  }
});

test('large_result_spills_to_artifact and the hard limit fails without hanging', async () => {
  test.setTimeout(180_000);
  const fx = await startNativeJobs();
  let fixture: Awaited<ReturnType<typeof serve>> | undefined;
  const mib = 1024 * 1024;
  const pattern = '0123456789abcdef';
  const empty = Buffer.byteLength(JSON.stringify({data: '', marker: fixtureText}));
  const script = (length: number) => `return {data: ${JSON.stringify(pattern)}.repeat(${Math.ceil(length / pattern.length)}).slice(0,${length}), marker: document.querySelector("#capture").textContent};`;
  try {
    fixture = await serve((req, res) => {
      if (req.url === '/fixture') sendPage(res);
      else res.writeHead(404).end();
    });
    for (const size of [5, 9]) {
      const workflow = await fx.writeManifest(`result-${size}m`, manifest(`result-${size}m`, script(size * mib - empty)));
      const result = resultFromCli(await fx.command(cliArgs(fx, workflow, fixture.url)));
      expect(result).toMatchObject({workflow_id: `loopback/result-${size}m`, status: 'succeeded'});
      const data = pattern.repeat(Math.ceil((size * mib - empty) / pattern.length)).slice(0, size * mib - empty);
      const bytes = JSON.stringify(result.output);
      expect(Buffer.byteLength(bytes)).toBe(size * mib);
      expect(digest(bytes)).toBe(digest(JSON.stringify({data, marker: fixtureText})));
      if (size > 8) {
        const spilled = path.join(fx.appBase, 'runs', 'artifacts', result.run_id, 'result.json');
        expect(digest(JSON.stringify(JSON.parse(await fs.readFile(spilled, 'utf8')).output))).toBe(digest(bytes));
      }
    }
    const workflow = await fx.writeManifest('result-over-limit', manifest('result-over-limit', script(32 * mib)));
    const refused = await fx.command(cliArgs(fx, workflow, fixture.url), {timeoutMs: 55_000});
    expect(refused.signal).toBeNull();
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/^RZN_ERROR_CODE=result_too_large$/m);
  } finally {
    try { await fixture?.close(); } finally { await fx.close(); }
  }
});

test('one sign-in: popup starts OAuth, offers workflows and forgets a removed browser', async () => {
  test.setTimeout(150_000);
  const fx = await startNativeJobs({});
  const email = 'casey@example.org';
  let removed = false;
  const claims:number[] = [];
  const fixture = await serve((req,res) => {
    const url = new URL(req.url!, 'http://localhost');
    const answer = (data:unknown) => res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data));
    if (url.pathname === '/oauth/authorize') {
      const redirect = new URL(url.searchParams.get('redirect_uri')!);
      redirect.searchParams.set('state',url.searchParams.get('state')!);
      redirect.searchParams.set('code','fixture');
      return res.writeHead(200,{'content-type':'text/html'}).end(`<a href="${redirect}">Continue as Casey</a>`);
    }
    if (req.url === '/oauth/token') return answer({access_token:'fake-access',refresh_token:'fake-refresh',expires_in:3600});
    if (req.url === '/v1/fleet/enrollment-codes') return answer({code:'single'});
    if (req.url === '/v1/fleet/enroll') return answer({user_email:email,user_id:'casey',device_id:'dev-casey',device_token:'fake-device'});
    if (req.url === '/v1/fleet/device/email-alerts') return answer({enabled:false});
    if (req.url === '/v1/fleet/catalog') return answer({catalog_hash:'test',workflows:[]});
    if (req.url === '/v1/fleet/poll') {
      let body = '';
      req.on('data',chunk=>body+=chunk).on('end',()=>{
        claims.push(JSON.parse(body).max_jobs);
        answer({device_status:removed?'revoked':'active',jobs:[],catalog_changed:false});
      });
      return;
    }
    res.writeHead(404).end();
  });
  try {
    const server = new URL(fixture.url).origin;
    const popup = async () => {
      const p = await fx.context.newPage();
      await p.setViewportSize({width:360,height:600});
      await p.goto(fx.extensionOrigin+'popup.html');
      return p;
    };
    let panel = await popup();
    const settings = await panel.evaluate(server_url => chrome.runtime.sendMessage({cmd:'supervisor_rpc',
      payload:{method:'settings.set',params:{patch:{server_url}}}}),server);
    expect(settings.success).toBe(true);
    let account = await fx.context.newPage();
    await account.goto(fx.extensionOrigin+'dashboard.html#account');
    const pictures = async (state:string) => {
      const dir = process.env.RZN_ACCOUNT_PICTURES;
      if (!dir) return;
      await panel.locator('#app').screenshot({path:path.join(dir,state+'-popup.png')});
      await account.screenshot({path:path.join(dir,state+'-account.png'),fullPage:true});
    };
    await expect(account.locator('[data-sign-in]')).toBeVisible();
    await expect(account.locator('main')).toContainText(server.slice(7));
    await expect(panel.locator('#sign-in')).toBeVisible();
    await pictures('signed-out');
    await account.close();
    const opened = fx.context.waitForEvent('page',p=>p.url().startsWith(fx.extensionOrigin+'dashboard.html'));
    const authorization = fx.context.waitForEvent('page',p=>p.url().startsWith(server+'/oauth/authorize'));
    await panel.locator('#sign-in').click();
    account = await opened;
    await panel.close();
    const auth = await authorization;
    await auth.getByText('Continue as Casey').click({noWaitAfter:true});
    const take = account.getByRole('button',{name:'Take workflows',exact:true});
    await expect(take).toBeInViewport({timeout:20000});
    await expect(account.locator('[data-source-settings] [data-cloud-source]')).toHaveCount(0);
    panel = await popup();
    await expect(panel.locator('.who')).toHaveText(email);
    await expect(panel.locator('#take-workflows')).toBeInViewport();
    expect(claims[0]).toBe(0);
    await pictures('signed-in');
    await panel.locator('#take-workflows').click();
    await expect(panel.locator('#take-workflows')).toHaveCount(0);
    await account.bringToFront();
    const stop = account.getByRole('button',{name:'Stop taking workflows'});
    await expect(stop).toBeVisible({timeout:12000});
    await stop.click();
    await expect(take).toBeVisible();
    await expect(panel.locator('#take-workflows')).toBeVisible({timeout:10000});
    await take.click();
    await expect(stop).toBeVisible();
    await expect(panel.locator('#take-workflows')).toHaveCount(0,{timeout:10000});
    await pictures('enabled');
    const settingsTab = await fx.context.newPage();
    await settingsTab.goto(fx.extensionOrigin+'dashboard.html#settings');
    await expect(settingsTab.locator('[data-identity]')).toContainText(email);
    const deviceField = settingsTab.locator('[data-account-field="device_id"]');
    await expect(deviceField).toHaveText('dev-casey');
    await account.bringToFront();
    removed = true;
    await account.evaluate(()=>chrome.alarms.create('rzn-fleet-check-in',{when:Date.now()+500}));
    await expect(account.locator('[data-add-browser]')).toBeVisible({timeout:45000});
    await expect(panel.locator('#sign-in')).toBeVisible({timeout:10000});
    await expect(panel.locator('body')).not.toContainText('Signed in as');
    expect(await panel.content()).not.toContain('casey');
    await expect(settingsTab.locator('[data-identity]')).toHaveText('Sign in to RZN');
    await expect(deviceField).toHaveText('—');
    await pictures('removed');
  } finally {
    await fixture.close();
    await fx.close();
  }
});

for (const pairing of ['current', 'accounts', 'older helper', 'older extension']) {
  test('one sign-in: ' + pairing, async () => {
    test.skip(pairing === 'older helper' && !process.env.RZN_BASE_BROWSER_BIN);
    test.skip(pairing === 'older extension' && !process.env.RZN_BASE_EXTENSION);
    const mixed = pairing.startsWith('older');
    test.setTimeout(240_000);
    const articleHtml = await fs.readFile(new URL('./fixtures/capture/article.html', import.meta.url));
    const fx = await startNativeJobs({
      auditAccount: true,
      operatorPath: pairing === 'accounts',
      binary: pairing === 'older helper' ? process.env.RZN_BASE_BROWSER_BIN : undefined,
      bundle: pairing === 'older extension' ? process.env.RZN_BASE_EXTENSION : undefined,
    });
    const account = {device_id:'dev-browser', user_id:'owner', user_email:'owner@example.org', name:'Browser'};
    const other = {device_id:'dev-other',user_id:'other',user_email:'second@example.org',name:'Other'};
    const revision = manifest('account-sync', 'return {marker:"installed-revision"};');
    const content_hash = digest(JSON.stringify(canonical(revision)));
    const entry = {workflow_id:revision.id,content_hash,status:'active',system:revision.system};
    let trades = 0, saves = 0, catalogs = 0, enrollments = 0, rejected = 0;
    let reject = false;
    let proposals = 0;
    const secrets = /fake-(access|refresh|device)/;
    let exposed = false;
    fx.context.on('console', msg => { if (secrets.test(msg.text())) exposed = true; });
    const fixture = await serve((req,res) => {
      const answer = (value:unknown) => res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
      const device = req.headers.authorization === 'Bearer fake-device';
      if (req.url === '/fixture') return sendPage(res);
      if (req.url?.startsWith('/article')) return res.writeHead(200,{'content-type':'text/html'}).end(articleHtml);
      if (req.url === '/oauth/token') {
        trades++;
        return answer({access_token:'fake-access',refresh_token:'fake-refresh',expires_in:3600});
      }
      if (req.url === '/v1/fleet/candidates') {
        proposals++;
        return answer({candidate_id:'ack1',content_hash, deduped:false});
      }
      if (req.url === '/v1/fleet/enrollment-codes') return answer({code:'single'});
      if (req.url === '/v1/fleet/enroll') return answer(++enrollments === 1
        ? {...account,device_token:'fake-device'} : {...other,device_token:'fake-device2'});
      if (req.url === '/v1/fleet/device/self' && req.headers.authorization === 'Bearer fake-device2')
        return answer({...other,status:'active'});
      if (req.url === '/v1/fleet/catalog' && req.headers.authorization === 'Bearer fake-device2')
        return res.writeHead(403).end('fake-device2');
      if (req.url === '/v1/fleet/workflows/'+encodeURIComponent(revision.id)+'/'+content_hash && device)
        return answer({...entry,manifest:revision});
      if (req.url === '/v1/fleet/device/self' && device) return answer({...account,status:'active'});
      if (req.url === '/v1/fleet/catalog' && device) {
        catalogs++;
        return answer({catalog_hash:'test',workflows:[entry]});
      }
      if (req.url === '/v1/fleet/poll' && device) return answer({device_status:'active',jobs:[],catalog_changed:false});
      if (req.url === '/api/indexes/reading/sources/main/items' && req.headers.authorization === 'Bearer fake-access') {
        if (reject) { rejected++; return res.writeHead(401).end('fake-access'); }
        let body = '';
        req.on('data',chunk=>body+=chunk).on('end',()=>{
          if (JSON.parse(body).items?.length === 1) saves++;
          answer({ok:true});
        });
        return;
      }
      res.writeHead(404).end();
    });
    const server = new URL(fixture.url).origin;
    const cli = async (...args:string[]) => {
      const result = await fx.command([...args,'--json']);
      expect(result.code).toBe(0);
      expect(/fake-(access|refresh|device)/.test(result.stdout+result.stderr)).toBe(false);
      return JSON.parse(result.stdout);
    };
    try {
      const dashboard = await fx.context.newPage();
      await dashboard.goto(fx.extensionOrigin+'dashboard.html#account',{timeout:12000});
      const openTab = async (url:string) => {
        const tab = await fx.context.newPage();
        await tab.goto(fx.extensionOrigin+'manifest.json');
        const id = await tab.evaluate(async () => (await chrome.tabs.getCurrent())?.id);
        await tab.goto(url,{timeout:12000});
        if (mixed) await dashboard.bringToFront();
        return id;
      };
      if (mixed) {
        const tabId = await openTab(fixture.url);
        expect(tabId).toBeDefined();
        await cli('supervisor','call','runtime.ensure_ready','--app-base',fx.appBase,'--params','{"whole_jobs":1}');
        const local = manifest('account-check', 'return {marker:document.querySelector("#capture").textContent};');
        local.steps = local.steps.filter(step => step.id === 'read');
        const workflow = await fx.writeManifest('account-check',{
          ...local, runtime:{actor:'supervisor',requires_existing_session:true},
          params:{properties:{},additional_params:false},
        });
        const ref = `rzn://browser/${fx.target.browser_instance_id}/tab/${tabId}`;
        const result = resultFromCli(await fx.command(['run',workflow,'--app-base',fx.appBase,
          '--browser-instance',fx.target.browser_instance_id,'--snapshot','none','--tab-ref',ref],{timeoutMs:110000}));
        expect(result).toMatchObject({status:'succeeded',output:{marker:fixtureText}});
      }
      if (!mixed) await expect(dashboard.locator('main')).toContainText('Take workflows');
      const browser_instance_id = fx.target.browser_instance_id;
      const call = (method:string, params:object={}) => dashboard.evaluate(({method,params,browser_instance_id}) =>
        chrome.runtime.sendMessage({cmd:'fleet_account',method,params:{...params,browser_instance_id}}),
        {method,params,browser_instance_id});
      if (mixed) {
        const signed = await call('account.sign_in',{server_url:server,code:'fixture',code_verifier:'fixture',redirect_uri:server});
        expect(signed.success).toBe(true);
        const configured = await dashboard.evaluate(()=>chrome.runtime.sendMessage({cmd:'supervisor_rpc',
          payload:{method:'settings.set',params:{patch:{capture_sites:['127.0.0.1'],capture_index:'reading',capture_source:'main'}}}}));
        expect(configured.result.capture_sites).toEqual(['127.0.0.1']);
        await dashboard.reload();
        await expect(dashboard.locator('main')).toContainText(account.user_email);
        if (pairing === 'older helper') await fx.worker.evaluate(() => {
          const debug = console.debug;
          console.debug = (...args) => {
            if (args[0] === '[Capture] Skipped: desktop helper lacks extension account support') {
              (globalThis as any).captureSkipped = true;
              console.debug = debug;
            }
            debug(...args);
          };
        });
        const id = await openTab(server+'/article');
        const marker = path.join(fx.dir,'audit.capture');
        if (pairing === 'older extension') {
          expect((await cli('fleet','status')).notice).toContain('Update the RZN extension');
          await expect.poll(()=>fs.stat(marker).then(()=>true,()=>false)).toBe(true);
          const params = {url:server+'/article',tab_ref:`rzn://browser/${browser_instance_id}/tab/${id}`};
          expect(await cli('supervisor','call','capture.page','--app-base',fx.appBase,'--params',JSON.stringify(params)))
            .toMatchObject({read:false,reason:'Update the RZN extension to save pages'});
        } else {
          await expect(dashboard.locator('main')).toContainText('Update the desktop helper');
          await expect.poll(()=>fx.worker.evaluate(() => !!(globalThis as any).captureSkipped),{timeout:12000}).toBe(true);
          await expect(fs.stat(marker)).rejects.toMatchObject({code:'ENOENT'});
        }
        await cli('supervisor','call','capture.flush','--app-base',fx.appBase);
        expect(saves).toBe(0);
        return;
      }
      const config = fx.env.RZN_FLEET_CONFIG_PATH || path.join(fx.appBase,'fleet_config.json');
      const legacy = [path.join(path.dirname(config),'account.json'),config];
      const installed = path.join(fx.appBase,'workflows/fleet/loopback/account-sync.json');
      if (pairing === 'accounts') {
        await fs.mkdir(path.dirname(installed),{recursive:true});
        await fs.writeFile(installed,JSON.stringify({...revision,version:'0.9.0',steps:[]}));
      }
      await fs.writeFile(legacy[0],JSON.stringify({version:'rzn.account.session',server_url:server,refresh_token:'fake-refresh-old'}));
      await fs.writeFile(legacy[1],JSON.stringify({version:'rzn.fleet.device_config',server_url:server,
        user_id:'previous',user_email:'previous@example.org',browsers:{[browser_instance_id]:{device_id:'old',device_token:'fake-device-old'}}}));
      const surfaces = async (ctx: typeof fx.context, identity: string) => {
        for (const route of ['popup.html','dashboard.html#settings','dashboard.html#account']) {
          const view = await ctx.newPage();
          await view.goto(fx.extensionOrigin+route);
          await expect(view.locator('body')).toContainText(identity,{timeout:20000});
          expect(secrets.test(await view.content())).toBe(false);
          await expect(view.locator('body')).not.toContainText('previous@example.org');
          await view.close();
        }
      };
      const original = await Promise.all(legacy.map(file=>fs.readFile(file,'utf8')));
      if (pairing === 'accounts') await surfaces(fx.context,'Sign in');
      const login = {server_url:server,code:'fixture',code_verifier:'fixture',redirect_uri:server};
      const signed = await call('account.sign_in',login);
      expect(signed.success).toBe(true);
      expect((await call('account.status')).result).toMatchObject({signed_in:true,sources:{cloud:false},helper_access:'ready'});
      const status = await cli('fleet','status');
      expect(status).toMatchObject({user_email:account.user_email,server_reachable:true,device_status:'active'});
      if (pairing === 'accounts') await surfaces(fx.context,account.user_email);
      await expect.poll(()=>catalogs,{timeout:20000}).toBeGreaterThan(0);
      if (pairing === 'accounts') {
        expect(status.notice).toContain('RZN_FLEET_CONFIG_PATH');
        for (const [i,file] of legacy.entries()) expect(await fs.readFile(file,'utf8') === original[i]).toBe(true);
        await expect.poll(async()=>fs.readFile(installed,'utf8').then(JSON.parse,()=>null),{timeout:15000}).toEqual(revision);
        const id = await openTab(fixture.url);
        const replies = await dashboard.evaluate(async tabId => (await chrome.scripting.executeScript({
          target:{tabId}, world:'ISOLATED', func: async () => {
            const answers = [];
            for (const msg of [{cmd:'fleet_account',method:'account.status'},
              {cmd:'supervisor_rpc',payload:{method:'fleet.account'}},
              {cmd:'rzn_account_request',payload:{op:'status'}}]) {
              answers.push(await chrome.runtime.sendMessage(msg).catch(()=>null));
            }
            return answers;
          },
        }))[0].result,id!);
        expect(replies?.length).toBe(3);
        expect(replies?.[0]?.success).toBe(false);
        expect(replies?.some(r=>r?.success || r?.result)).toBe(false);
        expect(secrets.test(JSON.stringify(replies))).toBe(false);
        await dashboard.bringToFront();
        const run = await fx.command(cliArgs(fx,revision.id,fixture.url));
        expect(resultFromCli(run)).toMatchObject({status:'succeeded',output:{marker:'installed-revision'}});
        const second = await fx.extraProfile(true);
        try {
          const page = await second.newPage();
          await page.goto(fx.extensionOrigin+'dashboard.html#account');
          const loginHere = () => page.evaluate(params=>chrome.runtime.sendMessage({cmd:'fleet_account',method:'account.sign_in',params}),login);
          expect((await loginHere()).success).toBe(true);
          const rows = async () => (await cli('fleet','status')).browsers;
          await expect.poll(rows,{timeout:30000}).toEqual(expect.arrayContaining([
            expect.objectContaining({browser_instance_id,user_email:account.user_email,loop_state:expect.objectContaining({state:'catalog_sync'})}),
            expect.objectContaining({user_email:other.user_email,device_id:other.device_id,loop_state:expect.objectContaining({state:'catalog_refused'})}),
          ]));
          expect((await call('account.sign_out')).success).toBe(true);
          expect(await rows()).toEqual(expect.arrayContaining([
            expect.objectContaining({browser_instance_id,enrolled:false}),
            expect.objectContaining({user_email:other.user_email,server_reachable:true}),
          ]));
        } finally { await second.close(); }

        const standalone = await fx.extraProfile(false);
        try {
          const page = await standalone.newPage();
          await page.goto(fx.extensionOrigin+'dashboard.html#account');
          await page.evaluate(params=>chrome.runtime.sendMessage({cmd:'fleet_account',method:'account.sign_in',params}),login);
          const state = await page.evaluate(async () => chrome.runtime.sendMessage({cmd:'fleet_account',method:'account.status',params:{browser_instance_id:'offline'}}));
          expect(state.result.helper_access).toBe('absent');
          await surfaces(standalone,other.user_email);
        } finally { await standalone.close(); }
        expect(exposed).toBe(false);
        await fx.assertPrivate();
        return;
      }
      for (const file of legacy) {
        await expect(fs.stat(file)).rejects.toMatchObject({code:'ENOENT'});
        await fs.writeFile(file, 'unrelated operator data');
      }
      await cli('fleet','status');
      for (const file of legacy) expect(await fs.readFile(file,'utf8')).toBe('unrelated operator data');
      const settings = await dashboard.evaluate(()=>chrome.runtime.sendMessage({cmd:'supervisor_rpc',
        payload:{method:'settings.set',params:{patch:{capture_sites:['127.0.0.1'],capture_index:'reading',capture_source:'main'}}}}));
      expect(settings.result?.capture_sites).toEqual(['127.0.0.1']);
      const proposal = {owner:{server_url:server,browser_instance_id,device_id:account.device_id},
        candidate:{workflow_id:revision.id,manifest:revision,reason:'fixture'}};
      const propose = () => fx.command(['supervisor','call','fleet.propose','--app-base',fx.appBase,'--params',JSON.stringify(proposal),'--json']);
      expect((await propose()).stdout).toContain('ack1');
      expect(proposals).toBe(1);
      await dashboard.reload();
      await expect(dashboard.locator('main')).toContainText(account.user_email);
      await expect(dashboard.getByRole('button',{name:'Take workflows',exact:true})).toBeVisible();
      const id = await openTab(server+'/article');
      expect(id).toBeDefined();
      await expect.poll(async()=>{
        await cli('supervisor','call','capture.flush','--app-base',fx.appBase);
        return saves;
      },{timeout:75000}).toBe(1);
      expect(trades).toBe(1);
      reject = true;
      await openTab(server+'/article2');
      const flush = () => cli('supervisor','call','capture.flush','--app-base',fx.appBase);
      await expect.poll(async()=>{ await flush(); return rejected; },{timeout:45000}).toBeGreaterThanOrEqual(2);
      expect((await call('account.sign_out')).success).toBe(true);
      expect((await cli('fleet','status')).enrolled).toBe(false);
      reject = false;
      expect((await call('account.sign_in',login)).success).toBe(true);
      await flush();
      expect(saves).toBe(1);
      expect((await propose()).code).not.toBe(0);
      expect(proposals).toBe(1);
      const log = await fs.readFile(path.join(fx.appBase,'capture/activity.jsonl'),'utf8');
      expect(log).toContain('batch_held');
      expect(log).toContain('browser enrollment ended');
      const loss = await fx.context.newPage();
      await loss.goto(fx.extensionOrigin+'popup.html');
      await expect(loss.getByRole('alert')).toContainText('Saves lost since the helper started: 1');
      expect(secrets.test(log)).toBe(false);
      expect(exposed).toBe(false);
      await fx.assertPrivate();
    } finally {
      await fixture.close();
      await fx.close();
    }
  });
}
