import { expect, test, type Worker } from '@playwright/test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { canonical } from './fixtures/fake-reddit-fleet';
import { startNativeJobs } from './fixtures/nativeJobs';

test.skip(process.env.RZN_OFFLINE_FIXTURE === '1', 'requires the production extension with the test bridge');

type NativeJobs = Awaited<ReturnType<typeof startNativeJobs>>;
const cases = ['missing', 'ambiguous', 'unsafe', 'offsite', 'valid'] as const;
type HomeCase = typeof cases[number];
type Site = 'reddit' | 'linkedin';
const parkedKey = 'rzn_owned_work_tabs_v1';
const clickKey = 'rzn-home-fixture-click';
const visitedKey = 'rzn-home-fixture-visited';
const offsite = 'https://outside.fixture.invalid';
const exec = promisify(execFile);

const sites = {
  reddit: {
    host: 'old.reddit.com' as const, home: '/',
    link: (href: string, attrs: string) => `<a id="header-img" href="${href}" ${attrs}>Reddit</a>`,
    navigation: (links: string) => `<header id="header">${links}</header>`,
    marker: '<div id="siteTable">Front page</div>',
  },
  linkedin: {
    host: 'www.linkedin.com' as const, home: '/feed/',
    link: (href: string, attrs: string) => `<a class="global-nav__primary-link" href="${href}" ${attrs}>Home</a>`,
    navigation: (links: string) => `<header id="global-nav"><nav>${links}</nav></header>`,
    marker: '<div class="feed-shared-update-v2" data-urn="urn:li:activity:1">Home feed</div>',
  },
};

const sourcePath = (kind: HomeCase) => `/home-fixture/${kind}/source`;
const targetPath = (kind: HomeCase) => `/home-fixture/${kind}/target`;

async function fixtureCertificate(host: string) {
  const dir = await fs.mkdtemp('/tmp/rzn-job-home-cert-');
  try {
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', key, '-out', cert, '-days', '1', '-subj', `/CN=${host}`]);
    return { key: await fs.readFile(key), cert: await fs.readFile(cert) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function startFixture(system: Site) {
  const site = sites[system];
  const visited: string[] = [];
  const server = createServer(await fixtureCertificate(site.host), (request, response) => {
    const path = request.url ?? '';
    const kind = cases.find(item => [sourcePath(item), targetPath(item)].includes(path));
    let markup: string;
    if (kind && path === sourcePath(kind)) {
      const href = kind === 'offsite' ? `${offsite}/home` : site.home;
      const link = site.link(href, `data-home-fixture="${kind}"${kind === 'unsafe' ? ' target="_blank"' : ''}`);
      markup = `${site.navigation(kind === 'missing' ? '' : kind === 'ambiguous' ? link + link : link)}
        <main><span data-screen>source:${kind}</span></main>
        <script>
          document.querySelectorAll('[data-home-fixture]').forEach(link => link.addEventListener('click', () => {
            sessionStorage.setItem(${JSON.stringify(clickKey)}, link.dataset.homeFixture);
          }));
        </script>`;
    } else if (kind && path === targetPath(kind)) {
      markup = `<main><span data-screen>target</span></main><script>
        if (sessionStorage.getItem(${JSON.stringify(visitedKey)}) === 'yes') {
          document.querySelector('[data-screen]').textContent = 'target:via-home';
        }
      </script>`;
    } else if (path === site.home) {
      // A direct navigation to this identical URL cannot pass the readiness check.
      markup = `<main><span data-screen>home</span></main><script>
        if (sessionStorage.getItem(${JSON.stringify(clickKey)}) === 'valid') {
          document.querySelector('main').insertAdjacentHTML('beforeend', ${JSON.stringify(site.marker)});
          sessionStorage.setItem(${JSON.stringify(visitedKey)}, 'yes');
        }
      </script>`;
    } else {
      response.writeHead(404).end();
      return;
    }
    visited.push(path);
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      .end(`<!doctype html><html lang="en"><body>${markup}</body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    origin: `https://${site.host}`, home: site.home, visited,
    loopbackHttps: { host: site.host, port: (server.address() as AddressInfo).port },
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

async function call(native: NativeJobs, method: string, params: object) {
  const response = await native.command(['supervisor', 'call', method, '--app-base', native.appBase,
    '--json', '--params', JSON.stringify(params)], { timeoutMs: 8000 });
  expect(response.code, `${method}: ${response.stderr}`).toBe(0);
  return JSON.parse(response.stdout);
}

async function run(native: NativeJobs, system: Site, id: string, url: string) {
  const manifest = {
    schema_version: 'rzn.workflow_manifest', id: `${system}/home-control-fixture`, name: 'Home control fixture', version: '1.0.0',
    system, capability: `${system}.fixture_home`, runtime: { actor: 'supervisor' },
    params: { properties: { url: { kind: 'string', required: true } }, additional_params: false },
    side_effects: [{ class: 'browser_state' }, { class: 'read_only' }],
    steps: [
      { id: 'open', timeout_ms: 10_000, action: { kind: 'navigate_to_url', inputs: { url: '{url}' }, side_effects: ['browser_state'] } },
      { id: 'read', timeout_ms: 10_000, action: { kind: 'extract_structured_data', inputs: {
        item_selector: 'main', fields: [{ name: 'screen', selector: '[data-screen]' }],
      }, side_effects: ['read_only'] } },
      // Ordinary jobs close their shared-window tab on completion. An
      // intervention step runs the job in a dedicated window that parks its
      // clean tab, which is the only path that warm-resets through Home.
      { id: 'continue', timeout_ms: 10_000, action: { kind: 'request_user_intervention', inputs: {
        approval_mode: 'auto_continue', message: 'Fixture approval policy',
      }, side_effects: ['browser_state'] } },
    ],
    result: { output_selector: { step_id: 'read', path: '$.result' } },
  };
  const workflow_hash = createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex');
  expect(await call(native, 'job.submit', {
    browser_target: { browser_instance_id: native.target.browser_instance_id },
    job: { job_id: id, workflow_id: manifest.id, workflow_hash, params: { url },
      options: { deadline_ms: Date.now() + 30_000, snapshot: 'none' }, manifest },
  })).toMatchObject({ type: 'job_submit_reply', job_id: id });
  let reply: any;
  await expect.poll(async () => {
    reply = await call(native, 'job.status', { job_id: id });
    return !['queued', 'running'].includes(reply.status);
  }, { timeout: 22_000, message: `${system} terminal result for ${id}` }).toBe(true);
  return reply;
}

async function parked(worker: Worker, url: string) {
  return worker.evaluate(async ({ key, url }) => {
    const rows = ((await chrome.storage.session.get(key))[key] ?? []) as Array<{ id: number; url: string }>;
    return rows.find(row => row.url === url)?.id ?? null;
  }, { key: parkedKey, url });
}

for (const system of ['reddit', 'linkedin'] as const) {
  test(`warm Home reset on ${system} clicks only the reviewed Home control`, async () => {
    test.setTimeout(120_000);
    const fixture = await startFixture(system);
    let native: NativeJobs | undefined;
    try {
      // Chromium opens this HTTPS page itself at the policy's exact origin.
      // Its resolver sends that hostname to the fixture and denies other hosts.
      const browser = native = await startNativeJobs({ loopbackHttps: fixture.loopbackHttps });
      // A failed reset relinquishes the suspect tab. Keep the successful pair
      // last so each case starts cold without an earlier verified tab to reuse.
      for (const kind of cases) {
        const source = sourcePath(kind);
        const target = targetPath(kind);
        const sourceUrl = fixture.origin + source;
        const targetUrl = fixture.origin + target;
        const cold = await run(browser, system, `${kind}-cold`, sourceUrl);
        expect(cold, `loopback HTTPS requests: ${fixture.visited.join(', ') || 'none'}`).toMatchObject({
          type: 'job_status_reply', status: 'succeeded', result: { run_result: { output: [{ screen: `source:${kind}` }] } },
        });
        const tabId = await parked(browser.worker, sourceUrl);
        expect(tabId, `${kind} source tab is available to reuse`).not.toBeNull();
        const before = fixture.visited.length;
        const result = await run(browser, system, `${kind}-warm`, targetUrl);
        if (kind === 'valid') {
          if (result.status !== 'succeeded') {
            const state = await browser.worker.evaluate(async ({ tabId, keys }) => {
              const tab = await chrome.tabs.get(tabId);
              const [page] = await chrome.scripting.executeScript({ target: { tabId }, args: [keys], func: keys => ({
                url: location.href,
                clicked: sessionStorage.getItem(keys.click),
                ready: sessionStorage.getItem(keys.visited),
                controls: Array.from(document.querySelectorAll<HTMLAnchorElement>('a[data-home-fixture]'), link => ({
                  href: link.href,
                  text: link.innerText,
                  rects: link.getClientRects().length,
                  visible: link.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
                })),
              }) });
              return { url: tab.url, pendingUrl: tab.pendingUrl, status: tab.status, page: page?.result };
            }, { tabId: tabId!, keys: { click: clickKey, visited: visitedKey } }).catch(error => String(error));
            console.log('Home fixture failure', JSON.stringify({ requests: fixture.visited.slice(before), state }));
          }
          expect(result).toMatchObject({ type: 'job_status_reply', status: 'succeeded',
            result: { run_result: { output: [{ screen: 'target:via-home' }] } } });
          expect(fixture.visited.slice(before)).toEqual([fixture.home, target]);
          expect(await parked(browser.worker, targetUrl)).toBe(tabId);
        } else {
          expect(result).toMatchObject({ type: 'job_status_reply', status: 'failed',
            result: { run_result: { error: { code: 'WORK_TAB_HOME_UNVERIFIED' } } } });
          expect(fixture.visited.slice(before)).toEqual([]);
          expect(await parked(browser.worker, sourceUrl)).toBeNull();
          expect(await browser.worker.evaluate(async ({ tabId, key }) => {
            const tab = await chrome.tabs.get(tabId);
            const [main] = await chrome.scripting.executeScript({
              target: { tabId }, args: [key], func: key => sessionStorage.getItem(key),
            });
            return { url: tab.url, clicked: main.result };
          }, { tabId: tabId!, key: clickKey })).toEqual({ url: sourceUrl, clicked: null });
        }
      }
    } finally {
      try { await native?.close(); } finally { await fixture.close(); }
    }
  });
}
