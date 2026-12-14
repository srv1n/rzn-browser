import { arxivHtml, storeHtml } from './timingPages';
import { LISTING_HTML } from './fake-reddit-fleet';
import { wakeBackground } from './wake-background';
import { chromium, expect, type BrowserContext, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

export type Fixture = { dir: string; port: number; server: https.Server };

export async function startFixture(): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-wait-fixture-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=local-rzn-fixture'], { stdio: 'ignore' });
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    const url = new URL(req.url || '/', 'https://fixture.invalid');
    const host = req.headers.host?.split(':')[0];
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (host === 'old.reddit.com' && url.pathname === '/r/NewParents/top/') {
      res.end(LISTING_HTML);
    } else if (host === 'arxiv.org' && url.pathname === '/search/') {
      res.end(arxivHtml(url.searchParams.get('query') || ''));
    } else if (host === 'apps.apple.com') {
      const id = url.pathname.match(/id([0-9]+)$/)?.[1];
      if (id === '404') {
        res.writeHead(302, { Location: '/us/app/different-app/id999' });
        res.end();
      } else if (id) {
        res.end(storeHtml(id, url.searchParams.get('mode')));
      } else {
        res.writeHead(404).end();
      }
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { dir, server, port: (server.address() as { port: number }).port };
}

export async function inBrowser<T>(fixture: Fixture, drive: (worker: Worker) => Promise<T>): Promise<T> {
  const extension = path.join(fixture.dir, 'extension');
  const dir = fs.mkdtempSync(path.join(fixture.dir, 'profile-'));
  let context: BrowserContext | undefined;
  try {
    context = await chromium.launchPersistentContext(dir, {
      env: { HOME: dir, CFFIXED_USER_HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), PATH: process.env.PATH || '' },
      headless: process.env.RZN_PW_HEADFUL !== '1',
      channel: process.env.RZN_PW_CHANNEL || (process.env.RZN_PW_HEADFUL === '1' ? undefined : 'chromium'),
      args: [
        '--disable-extensions-except=' + extension, '--load-extension=' + extension,
        '--host-resolver-rules=MAP old.reddit.com 127.0.0.1:' + fixture.port + ', MAP arxiv.org 127.0.0.1:' + fixture.port + ', MAP apps.apple.com 127.0.0.1:' + fixture.port + ', EXCLUDE 127.0.0.1, MAP * ~NOTFOUND',
        '--no-proxy-server', '--disable-background-networking', '--disable-component-update', '--ignore-certificate-errors',
      ],
    });
    const worker = await wakeBackground(context);
    try {
      await expect.poll(() => worker.evaluate(() => typeof (globalThis as any).__rznTestJob)).toBe('function');
    } catch (error) {
      console.log('Fixture startup failed', await worker.evaluate(() => ({
        url: location.pathname, extension: !!chrome.runtime?.id, globals: Object.keys(globalThis).filter(k => k.startsWith('__rzn')),
      })), context.serviceWorkers().map(w => new URL(w.url()).pathname));
      throw error;
    }
    await worker.evaluate(() => {
      const global = globalThis as any;
      global.waitBenchmarkDebuggerAttempts = 0;
      const attach = chrome.debugger.attach.bind(chrome.debugger);
      (chrome.debugger as any).attach = (...args: any[]) => {
        global.waitBenchmarkDebuggerAttempts++;
        return (attach as any)(...args);
      };
    });
    return await drive(worker);
  } finally {
    await context?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
