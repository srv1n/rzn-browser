// BFL-T-0055 spike: the Firefox build signs in and runs a hand-fed reddit/listing job.
//
//   RZN_PAGE_TEST_BRIDGE_ENABLED=1 bash firefox/build.sh
//   bunx @puppeteer/browsers install firefox@stable --path ../.tmp/browsers   (from the repo root)
//   node firefox/spike.mjs
//
// A downloaded Firefox with a throwaway profile, driven over WebDriver BiDi (puppeteer-core);
// never a personal Firefox or profile. app.rzn.ai and old.reddit.com are routed by a PAC file to a
// local CONNECT proxy that ends at one local HTTPS server: a fake RZN server (OAuth authorize and
// token, enrollment, check-in, catalog, result) and the reddit listing fixture. The extension code
// is unchanged: it opens the real sign-in flow against "app.rzn.ai" and checks in on its alarm hook.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const extensionPath = path.resolve(here, '../dist/firefox');
const ADDON_ID = JSON.parse(fs.readFileSync(path.join(extensionPath, 'manifest.json'), 'utf8')).browser_specific_settings.gecko.id;
const UUID = '6f1c3a52-0d7e-4c1b-9a55-2b7d1f0e4a11';
const ORIGIN = `moz-extension://${UUID}`;
const firefoxBin = process.env.RZN_FIREFOX_BIN || findFirefox();
const listing = JSON.parse(fs.readFileSync(path.join(repo, 'workflows/reddit/reddit-listing.json'), 'utf8'));
const report = [];
const note = (line) => { report.push(line); console.log(`[spike] ${line}`); };

function findFirefox() {
  const root = path.join(repo, '.tmp/browsers/firefox');
  const dir = fs.readdirSync(root).sort().at(-1);
  return path.join(root, dir, 'Firefox.app/Contents/MacOS/firefox');
}

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return v;
}
const LISTING_HASH = createHash('sha256').update(JSON.stringify(canonical(listing))).digest('hex');
const row = (id) => `<div class="thing link" data-fullname="t3_${id}" data-author="parent_${id}" data-subreddit="NewParents"
  data-permalink="/r/NewParents/comments/${id}/post_${id}/" data-timestamp="1764720000000" data-score="42"
  data-comments-count="7" data-domain="self.NewParents" data-url="/r/NewParents/comments/${id}/post_${id}/">
  <a class="title" href="/r/NewParents/comments/${id}/post_${id}/">Post ${id}</a></div>`;
const LISTING_HTML = `<!doctype html><html><body><div id="siteTable">${row('aaa111')}${row('bbb222')}</div></body></html>`;

// The fake RZN server.
const fleet = { queue: [], polls: [], results: [], authorize: [], token: [], enrolled: [] };
function rzn(req, raw, reply, res) {
  const url = new URL(req.url, 'https://app.rzn.ai');
  if (url.pathname === '/oauth/authorize') {
    fleet.authorize.push(Object.fromEntries(url.searchParams));
    const back = `${url.searchParams.get('redirect_uri')}?code=code_ff&state=${encodeURIComponent(url.searchParams.get('state'))}`;
    res.writeHead(302, { location: back });
    return res.end();
  }
  if (url.pathname === '/oauth/token') {
    fleet.token.push(Object.fromEntries(new URLSearchParams(raw)));
    return reply(200, { access_token: 'at_ff', refresh_token: 'rt_ff', expires_in: 3600, token_type: 'Bearer' });
  }
  if (url.pathname === '/v1/fleet/enrollment-codes') return reply(200, { code: 'enr_ff' });
  if (url.pathname === '/v1/fleet/enroll') {
    fleet.enrolled.push(JSON.parse(raw));
    return reply(200, { device_id: 'dev_ff', device_token: 'fld_test', user_id: 'u_ff', user_email: 'spike@example.test', poll_interval_seconds: 45 });
  }
  if (url.pathname.startsWith('/v1/fleet/') && req.headers.authorization !== 'Bearer fld_test' && req.headers.authorization !== 'Bearer at_ff') {
    return reply(401, { error: { code: 'unauthorized', message: 'bad token' } });
  }
  if (url.pathname === '/v1/fleet/poll') {
    const body = JSON.parse(raw);
    fleet.polls.push(body);
    const jobs = body.max_jobs > 0 ? fleet.queue.splice(0, 1) : [];
    return reply(200, { device_status: 'active', jobs, catalog_changed: body.catalog_hash !== 'cat1' });
  }
  if (url.pathname === '/v1/fleet/catalog') {
    return reply(200, { catalog_hash: 'cat1', workflows: [{ workflow_id: 'reddit/listing', content_hash: LISTING_HASH, status: 'active', system: 'reddit' }] });
  }
  if (url.pathname === `/v1/fleet/workflows/reddit%2Flisting/${LISTING_HASH}`) {
    return reply(200, { workflow_id: 'reddit/listing', content_hash: LISTING_HASH, manifest: listing });
  }
  const m = /^\/v1\/fleet\/jobs\/([^/]+)\/result$/.exec(url.pathname);
  if (m && req.method === 'POST') {
    fleet.results.push({ path: url.pathname, auth: req.headers.authorization, body: JSON.parse(raw) });
    return reply(200, { ok: true, job_status: 'stored' });
  }
  console.log(`[fake rzn] 404 ${req.method} ${url.pathname}`);
  reply(404, { error: { code: 'not_found', message: url.pathname } });
}

async function startServers(dir) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1',
    '-subj', '/CN=app.rzn.ai', '-addext', 'subjectAltName=DNS:app.rzn.ai,DNS:old.reddit.com'], { stdio: 'ignore' });
  const tls = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if ((req.headers.host || '').startsWith('old.reddit.com')) {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(LISTING_HTML);
      }
      rzn(req, raw, reply, res);
    });
  });
  await new Promise((r) => tls.listen(0, '127.0.0.1', r));
  const tlsPort = tls.address().port;
  const proxy = http.createServer((_req, res) => { res.writeHead(400); res.end(); });
  proxy.on('connect', (req, client, head) => {
    const upstream = net.connect(tlsPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  return { tls, proxy, proxyPort: proxy.address().port };
}

async function poll(fn, timeoutMs, label) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-ff-spike-'));
  const { tls, proxy, proxyPort } = await startServers(dir);
  const pac = `function FindProxyForURL(u,h){if(h=='app.rzn.ai'||h=='old.reddit.com')return 'PROXY 127.0.0.1:${proxyPort}';return 'DIRECT';}`;
  const browser = await puppeteer.launch({
    browser: 'firefox',
    executablePath: firefoxBin,
    headless: process.env.RZN_FF_HEADFUL !== '1',
    acceptInsecureCerts: true,
    dumpio: !!process.env.RZN_FF_VERBOSE,
    // Scripting an extension page over BiDi counts as system access.
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
    userDataDir: path.join(dir, 'profile'),
    extraPrefsFirefox: {
      'extensions.webextensions.uuids': JSON.stringify({ [ADDON_ID]: UUID }),
      'devtools.console.stdout.chrome': true,
      'devtools.console.stdout.content': true,
      'network.proxy.type': 2,
      'network.proxy.autoconfig_url': `data:text/plain,${encodeURIComponent(pac)}`,
    },
  });
  const version = await browser.version();
  note(`Firefox ${version}, profile ${dir}`);
  try {
    const id = await browser.installExtension(extensionPath);
    note(`installed temporary add-on ${id}`);

    // WebDriver BiDi refuses to navigate to moz-extension:// URLs (and reports the tab as
    // about:blank), so the driver uses the Account tab the extension opens itself on install.
    const href = (p) => p.evaluate(() => location.href).catch(() => '');
    const page = await poll(async () => {
      for (const p of await browser.pages()) if ((await href(p)).startsWith(ORIGIN)) return p;
    }, 15_000, 'the setup tab');
    note(`the extension opened ${await href(page)} on install`);
    page.on('console', (m) => { if (process.env.RZN_FF_VERBOSE) console.log(`[page] ${m.text()}`); });
    const env = await page.evaluate(async () => {
      const bg = await browser.runtime.getBackgroundPage().catch((e) => ({ error: String(e) }));
      return {
        runtimeId: chrome.runtime.id,
        redirectUrl: chrome.identity?.getRedirectURL?.() ?? null,
        backgroundKind: bg?.error ? bg.error : (typeof bg?.__rznFleet?.handleAlarm === 'function' ? 'event page, fleet hook present' : 'event page, no fleet hook'),
        runner: typeof bg?.__rznRunner?.run === 'function',
        debuggerApi: typeof chrome.debugger,
        connectNative: typeof chrome.runtime.connectNative,
        sessionStorage: typeof chrome.storage.session,
        offscreen: typeof chrome.offscreen,
      };
    });
    note(`environment ${JSON.stringify(env)}`);

    // Sign in through the Account page, as a person would: the button opens app.rzn.ai/oauth/authorize.
    const account = page;
    await account.waitForSelector('[data-sign-in]', { timeout: 15_000 });
    await account.click('[data-sign-in]');
    const signedIn = await poll(() => page.evaluate(async () => (await chrome.storage.local.get('rzn_fleet_account')).rzn_fleet_account?.device), 20_000, 'sign-in')
      .then(() => true, (e) => { note(`sign-in did not finish: ${e.message}`); return false; });
    const asked = fleet.authorize[0];
    note(`authorize asked with redirect_uri=${asked?.redirect_uri ?? '(never reached)'}`);
    note(`token trade ${fleet.token.length ? JSON.stringify({ grant_type: fleet.token[0].grant_type, redirect_uri: fleet.token[0].redirect_uri }) : 'never happened'}`);
    note(`enrolled ${fleet.enrolled.length ? JSON.stringify({ platform: fleet.enrolled[0].platform, device_name: fleet.enrolled[0].device_name, capabilities: fleet.enrolled[0].capabilities }) : 'no'}`);
    note(`signed in: ${signedIn}`);
    if (!signedIn) {
      // The furthest point without a real sign-in: seed what fleet/account.ts keeps after one.
      await page.evaluate(async () => chrome.storage.local.set({ rzn_fleet_account: {
        version: 'rzn.fleet.account', server_url: 'https://app.rzn.ai', refresh_token: 'rt_ff', access_token: 'at_ff',
        access_expires_at: Date.now() + 3_600_000, user_id: 'u_ff',
        device: { device_id: 'dev_ff', device_token: 'fld_test', name: 'Firefox spike', poll_interval_seconds: 45 } } }));
      note('seeded the signed-in account record instead');
    }

    // The hand-fed job.
    fleet.queue.push({
      job_id: 'job_ff1', workflow_id: 'reddit/listing', workflow_hash: `sha256:${LISTING_HASH}`,
      params: { subreddit: 'NewParents', limit: 25 }, lease_expires_at_ms: Date.now() + 10 * 60_000,
      execution_deadline_seconds: 120, lane: 'mine',
    });
    const checkIn = () => page.evaluate(async () => {
      const bg = await browser.runtime.getBackgroundPage();
      await bg.__rznFleet.handleAlarm({ name: 'rzn-fleet-check-in' });
    });
    const started = Date.now();
    if (process.env.RZN_FF_ALARM === '1') {
      // No hook: wait for the extension's own check-in alarm to wake the event page.
      await poll(async () => fleet.queue.length === 0, 180_000, 'job claimed on the alarm');
      note(`claimed on the extension's own alarm after ${Math.round((Date.now() - started) / 1000)} s`);
    } else {
      await checkIn();
      await poll(async () => { await checkIn(); return fleet.queue.length === 0; }, 20_000, 'job claimed');
    }
    const claim = fleet.polls.find((p) => p.max_jobs === 1);
    note(`claimed after ${fleet.polls.length} check-ins; health ${JSON.stringify(claim?.health)}`);
    const result = await poll(async () => fleet.results[0], 120_000, 'job result');
    const body = result.body;
    note(`result in ${Date.now() - started} ms: status=${body.status} error=${JSON.stringify(body.error)} run_error=${JSON.stringify(body.run_result?.error ?? null)}`);
    note(`items ${JSON.stringify(body.run_result?.output?.items?.map((i) => i.key) ?? null)}`);
    const ok = body.status === 'succeeded' && body.run_result?.output?.items?.length === 2;
    note(ok ? 'PASS: reddit/listing ran in Firefox from a hand-fed job' : 'FAIL');
    if (!ok) note(`run_result ${JSON.stringify(body.run_result).slice(0, 4000)}`);
    fs.mkdirSync(path.join(here, 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(here, 'evidence', 'last-run.txt'), `${new Date().toISOString()}\n${report.join('\n')}\n`);
    process.exitCode = ok ? 0 : 1;
  } finally {
    await browser.close().catch(() => undefined);
    tls.close(); proxy.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
