// Saving pages with only the extension (WAS-T-0060): the built extension in a headless Chromium, fixture
// pages at the sites' own addresses under a policy that forbids scripts from text, and a strict fake of
// the server on this computer. Nothing real is called.
//
//   make test-ext-e2e-run ARGS="tests/save-pages.spec.ts"
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserBundle } from './fixtures/browserBundle';
import { FakeLibrary } from './fixtures/fakeLibrary';
import { wakeBackground } from './fixtures/wake-background';

const fixture = (name: string) => fs.readFileSync(fileURLToPath(new URL(`./fixtures/capture/${name}`, import.meta.url)), 'utf8');
const SECRET = 'typed-secret-4242';
const USER = '1b7c0f1e-0000-4000-8000-000000000001';
const ACCESS = 'access-1', REFRESH = 'refresh-1';
const article = (title: string, body = '') => `<!doctype html><title>${title}</title><main><h1>${title}</h1><p>All about ${title.toLowerCase()} in one line.</p>${body}</main>`;
const typing = `<form><p>In a form <input name="q"> <textarea></textarea></p></form>
  <p>Before <input name="name"> <input name="card" autocomplete="cc-number"> <input type="password"> <textarea></textarea> <select><option>one</option><option>${SECRET}</option></select> <span contenteditable="true">draft</span> after</p>
  ${['CodeMirror', 'monaco-editor', 'ace_editor'].map(editor => `<div class="${editor}"><pre>typed-secret-4242</pre><div><p>typed-secret-4242</p></div></div>`).join('')}
  <div contenteditable="true"><p>draft</p></div><div role="textbox" contenteditable="plaintext-only"><p>draft</p></div>`;
const PAGES: Record<string, string> = {
  'https://garden.example.com/tomatoes': article('Growing tomatoes'),
  'https://garden.example.com/roses': article('Pruning roses'),
  'https://garden.example.com/login': article('Garden login', '<div hidden><input type="password"></div>'),
  'https://garden.example.com/shadow': article('Garden shop', '<div id="host"></div>'),
  'https://garden.example.com/srcdoc': article('Garden frame', `<iframe srcdoc="<input type='password'>"></iframe>`),
  'https://garden.example.com/sandbox': article('Garden sandbox', `<iframe sandbox srcdoc="<input autocomplete='cc-number'>"></iframe>`),
  'https://garden.example.com/empty': '<!doctype html><title>Nothing</title><div>no blocks</div>',
  'https://recipes.example.org/cake': article('Easy apple cake'),
  'https://forms.example.com/typed': article('A page with boxes', typing),
  'https://www.chase.com/news': article('Bank news'),
  'https://x.com/ada/status/1890000000000000002': fixture('x_post.html'),
  'https://x.com/home': fixture('x_home.html'),
  'https://www.linkedin.com/feed/update/urn:li:activity:7400000000000000001/': fixture('linkedin_post.html'),
  'https://www.reddit.com/r/rust/comments/1y9abcd/offline_notes_that_survive_the_train/': fixture('reddit_thread.html'),
};
/** No script from text runs under this: neither eval nor a script element nor Trusted Types. */
const POLICY = "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-src 'self' blob:; require-trusted-types-for 'script'; trusted-types 'none'";

class World {
  /** With another one's library: a second browser of the same person. */
  constructor(readonly library = new FakeLibrary()) {}
  context!: BrowserContext; worker!: Worker; id = '';
  readonly log: string[] = [];
  private server?: http.Server; private port = 0;
  private readonly profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-save-'));

  async online() {
    this.server = http.createServer((request, response) => {
      const parts: Buffer[] = [];
      request.on('data', part => parts.push(part)).on('end', async () => {
        const url = request.url!;
        // What is not about saved pages (tasks, sign-in renewal) is not part of this server.
        const answer = /^\/(me$|api\/)/.test(url)
          ? await this.library.handle(request.method!, url, request.headers.authorization, parts.length ? JSON.parse(Buffer.concat(parts).toString()) : undefined) : { status: 503 };
        response.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify('data' in answer ? answer.data : {}));
      });
    });
    await new Promise<void>(resolve => { this.server!.listen(this.port, '127.0.0.1', resolve); });
    this.port = (this.server.address() as AddressInfo).port;
  }
  async offline() { this.server!.closeAllConnections(); await new Promise(resolve => this.server!.close(resolve)); this.server = undefined; }

  async start() {
    this.context = await chromium.launchPersistentContext(this.profile, {
      headless: true, channel: 'chromium', ignoreDefaultArgs: ['--disable-extensions'],
      args: [`--disable-extensions-except=${browserBundle}`, `--load-extension=${browserBundle}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server', '--disable-background-networking'],
    });
    await this.context.route(/^https?:\/\/(?!127\.0\.0\.1)/, route => {
      const body = PAGES[route.request().url()];
      return route.fulfill(body === undefined ? { status: 404, body: '' } : { status: 200, contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': POLICY }, body });
    });
    this.worker = await wakeBackground(this.context);
    this.id = new URL(this.worker.url()).host;
    this.worker.on('console', message => { this.log.push(message.text()); });
    // What a save may never do. Counted in the browser itself, whoever calls it.
    await this.worker.evaluate(() => {
      const seen: string[] = (globalThis as any).__seen = [];
      const watch = (api: any, name: string, label: string) => { const real = api[name].bind(api); api[name] = (...args: any[]) => { seen.push(label); return real(...args); }; };
      watch(chrome.debugger, 'attach', 'debugger'); watch(chrome.debugger, 'sendCommand', 'debugger');
      for (const name of ['update', 'create', 'reload', 'goBack', 'remove']) watch(chrome.tabs, name, `tabs.${name}`);
    });
  }
  async stop() { await this.context?.close(); if (this.server) await this.offline(); fs.rmSync(this.profile, { recursive: true, force: true }); }

  signIn(token = ACCESS, user = USER) {
    return this.worker.evaluate(async ({ server, token, user, refresh }) => {
      await chrome.storage.local.set({ rzn_fleet_account: { version: 'rzn.fleet.account', server_url: server, refresh_token: refresh, access_token: token, access_expires_at: 2 ** 50, user_id: user, user_email: 'sam@example.com',
        device: { device_id: 'd1', device_token: 'device-1', name: 'Test', poll_interval_seconds: 3600 } } });
    }, { server: `http://127.0.0.1:${this.port}`, token, user, refresh: REFRESH });
  }
  async visit(url: string): Promise<{ page: Page; tabId: number }> {
    const page = await this.context.newPage();
    await page.addInitScript(() => {
      const acts: string[] = (window as any).__acts = [];
      for (const kind of ['click', 'mousedown', 'keydown', 'scroll', 'focusin', 'beforeunload']) window.addEventListener(kind, () => acts.push(kind), true);
    });
    await page.goto(url);
    return { page, tabId: await this.worker.evaluate(async url => (await chrome.tabs.query({})).filter(tab => tab.url === url).pop()!.id!, url) };
  }
  /** The real popup, told which tab is open under it. */
  async popup(tabId: number): Promise<Page> {
    const popup = await this.context.newPage();
    await popup.addInitScript(id => { (chrome.tabs as any).query = async () => [{ id }]; }, tabId);
    await popup.goto(`chrome-extension://${this.id}/popup.html`);
    return popup;
  }
  async savedPage(): Promise<Page> { const page = await this.context.newPage(); await page.goto(`chrome-extension://${this.id}/dashboard.html#saved`); return page; }
  /** Sends what the switch gathered, without waiting the minute. */
  async sendNow() { await this.worker.evaluate(() => { self.dispatchEvent(new Event('online')); }); }
  stored() {
    return this.worker.evaluate(() => new Promise<any[]>((resolve, reject) => {
      const open = indexedDB.open('rzn-saved-pages');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => { const tx = open.result.transaction(['pages', 'items']); const pages = tx.objectStore('pages').getAll(), items = tx.objectStore('items').getAll(); tx.oncomplete = () => { open.result.close(); resolve([...pages.result, ...items.result]); }; };
    }));
  }
}

let w: World;
test.beforeEach(async () => { w = new World(); await w.online(); await w.start(); await w.signIn(); });
test.afterEach(async () => { await w.stop(); });
const press = async (popup: Page) => { await popup.locator('#save-page').click(); };
const says = (popup: Page, text: string) => expect(popup.locator('#save-page, .cant').last()).toHaveText(text, { timeout: 15_000 });

test('save, "Saved" only after the server took it, find, open, remove; the token is nowhere', async () => {
  let release!: () => void;
  w.library.before = path => path.endsWith('/items') ? new Promise<undefined>(resolve => { release = () => resolve(undefined); }) : undefined;
  const { tabId } = await w.visit('https://garden.example.com/tomatoes');
  const popup = await w.popup(tabId);
  await says(popup, 'Save this page');
  await press(popup);
  await expect.poll(() => release).toBeTruthy();
  await popup.waitForTimeout(2_500); // longer than the popup's own refresh
  await says(popup, 'Saving…');
  w.library.before = undefined; release();
  await says(popup, 'Saved');
  expect(w.library.saved()).toMatchObject([{ key: 'web:page:https://garden.example.com/tomatoes', title: 'Growing tomatoes' }]);
  expect(w.library.creates()).toHaveLength(1);
  await popup.reload(); await says(popup, 'Saved');
  // A page saved earlier can be saved again; when that fails it is not called saved, also later.
  w.library.before = path => path.endsWith('/items') ? { status: 500 } : undefined;
  await popup.locator('#save-again').click(); await expect(popup.locator('#save-failed')).toBeVisible();
  await popup.reload(); await says(popup, 'Try again');
  w.library.before = undefined; await press(popup); await says(popup, 'Saved');

  const roses = await w.visit('https://garden.example.com/roses');
  const second = await w.popup(roses.tabId); await press(second); await says(second, 'Saved');
  expect(w.library.creates()).toHaveLength(1);
  const saved = await w.savedPage();
  await expect(saved.locator('.saved-title')).toHaveText(['Pruning roses', 'Growing tomatoes']);
  await saved.locator('[data-find]').fill('tomatoes');
  await expect(saved.locator('.saved-title')).toHaveText(['Growing tomatoes']);
  await expect(saved.locator('.saved-title')).toHaveAttribute('href', 'https://garden.example.com/tomatoes');
  await expect(saved.locator('.saved-where')).toHaveText('garden.example.com · Today');
  const [opened] = await Promise.all([w.context.waitForEvent('page'), saved.locator('.saved-title').click()]);
  await expect(opened.locator('h1')).toHaveText('Growing tomatoes');

  w.library.before = path => path.endsWith('/takedown') ? { status: 503 } : undefined;
  await saved.locator('[data-remove]').click(); await saved.locator('[data-remove-yes]').click();
  await expect(saved.locator('[role=alert]')).toContainText('It is still here');
  w.library.before = undefined;
  await saved.locator('[data-remove]').click(); await saved.locator('[data-remove-yes]').click();
  await expect(saved.locator('[data-saved]')).toContainText('Nothing found');
  expect(w.library.saved().map(item => item.title)).toEqual(['Pruning roses']);
  await saved.locator('[data-find]').fill('');
  await expect(saved.locator('.saved-title')).toHaveText(['Pruning roses']);

  // Removed, then opened with the switch on: stays removed, quietly.
  const again = await w.popup(tabId); await says(again, 'Save this page');
  await again.locator('#site-switch').check();
  await expect(again.locator('#site-help')).toContainText('are saved');
  await w.visit('https://garden.example.com/tomatoes'); await again.waitForTimeout(1_500); await w.sendNow(); await again.waitForTimeout(1_000);
  expect(w.library.saved().map(item => item.title)).toEqual(['Pruning roses']);
  // Pressed: saved again, and on top of the list.
  await press(again); await says(again, 'Saved');
  await saved.reload(); await expect(saved.locator('.saved-title')).toHaveText(['Growing tomatoes', 'Pruning roses']);

  const kept = JSON.stringify([await w.stored(), await w.worker.evaluate(async () => { const { rzn_fleet_account: _, ...rest } = await chrome.storage.local.get(null); return [rest, await chrome.storage.session.get(null)]; }), w.log]);
  const answers = await saved.evaluate(async tab_id => JSON.stringify(await Promise.all(['page.state', 'items.list'].map(method => chrome.runtime.sendMessage({ cmd: 'saved_pages', method, params: { tab_id } })))), tabId);
  for (const secret of [ACCESS, REFRESH]) { expect(kept).not.toContain(secret); expect(answers).not.toContain(secret); }
});

const READERS: [string, string, string][] = [
  ['any page', 'https://garden.example.com/tomatoes', 'web:page:https://garden.example.com/tomatoes'],
  ['X post', 'https://x.com/ada/status/1890000000000000002', 'x:post:1890000000000000001'],
  ['LinkedIn post', 'https://www.linkedin.com/feed/update/urn:li:activity:7400000000000000001/', 'linkedin:post:7400000000000000001'],
  ['Reddit thread', 'https://www.reddit.com/r/rust/comments/1y9abcd/offline_notes_that_survive_the_train/', 'reddit:thread:'],
];
for (const [name, url, key] of READERS) {
  test(`${name}: read in place under a strict policy; no debugger, navigation, scroll or click; nothing typed is saved`, async () => {
    const { page, tabId } = await w.visit(url);
    await page.evaluate(secret => {
      const box = document.createElement('section');
      box.append(Object.assign(document.createElement('textarea'), { value: secret }), Object.assign(document.createElement('input'), { value: secret }));
      for (const place of [document.body, ...document.querySelectorAll('article, main, [data-urn], shreddit-comment, shreddit-post')]) {
        const draft = Object.assign(document.createElement('div'), { contentEditable: 'true', textContent: secret, role: 'textbox' });
        const inside = document.createElement('p'); inside.contentEditable = 'true'; inside.textContent = secret;
        place.append(box.cloneNode(true), draft, inside);
      }
      for (const field of document.querySelectorAll<HTMLInputElement>('textarea, input')) field.value = secret;
      (window as any).__acts.length = 0; (window as any).__same = true;
    }, SECRET);
    await w.worker.evaluate(() => { (globalThis as any).__seen.length = 0; });
    // Asked by the extension: the test driver's own scripts are let past the page's policy.
    expect(await w.worker.evaluate(async tabId => (await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN',
      func: () => { try { return String(new Function('return 1')()); } catch { return 'forbidden'; } } }))[0].result, tabId)).toBe('forbidden');
    const own = await w.context.newPage(); await own.goto(`chrome-extension://${w.id}/manifest.json`);
    const answer = await own.evaluate(tab_id => chrome.runtime.sendMessage({ cmd: 'saved_pages', method: 'page.save', params: { tab_id } }), tabId);
    expect(answer, w.log.join('\n')).toEqual({ success: true, result: { state: 'saved' } });
    expect(w.library.saved()).toHaveLength(1);
    expect(w.library.saved()[0].key).toContain(key);
    expect(JSON.stringify(w.library.saved())).not.toContain(SECRET);
    expect(await w.worker.evaluate(() => (globalThis as any).__seen)).toEqual([]);
    expect(await page.evaluate(() => [(window as any).__same, (window as any).__acts, scrollY])).toEqual([true, [], 0]);
    expect(page.url()).toBe(url);
  });
}

test('a page full of boxes: its text is saved, nothing typed or chosen is', async () => {
  const { page, tabId } = await w.visit('https://forms.example.com/typed');
  await page.evaluate(secret => {
    for (const field of document.querySelectorAll<HTMLInputElement>('input, textarea, select')) field.value = secret;
    for (const field of document.querySelectorAll('[contenteditable] p, span[contenteditable]')) field.textContent = secret;
  }, SECRET);
  const popup = await w.popup(tabId); await press(popup); await says(popup, 'Saved');
  const [item] = w.library.saved();
  expect(item.blocks.map((block: any) => block.text)).toEqual(['A page with boxes', 'All about a page with boxes in one line.', 'Before after']);
  expect(JSON.stringify([item, await w.stored()])).not.toContain(SECRET);
});

test('refused by the server, unreadable, or not a web page: never "Saved"', async () => {
  const { tabId } = await w.visit('https://garden.example.com/tomatoes');
  const popup = await w.popup(tabId);
  await says(popup, 'Save this page');
  w.library.before = path => path.endsWith('/items') ? { status: 500 } : undefined;
  await press(popup); await expect(popup.locator('#save-failed')).toHaveText('This page is kept. We’ll save it as soon as we can.');
  await popup.waitForTimeout(2_500); await says(popup, 'Try again');
  w.library.before = undefined; await press(popup); await says(popup, 'Saved');
  const empty = await w.popup((await w.visit('https://garden.example.com/empty')).tabId);
  await press(empty); await expect(empty.locator('#save-failed')).toHaveText('We couldn’t read this page, so it isn’t saved.');
  await empty.waitForTimeout(2_500); await expect(empty.locator('#save-failed')).toBeVisible();
  const own = await w.savedPage();
  const ownTab = await w.worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url)!.id!, own.url());
  await says(await w.popup(ownTab), 'This page can’t be saved.');
});

test('a thread shown only in part: that part is saved and says so, the switch saves it too, all of it takes its place', async () => {
  const url = 'https://www.reddit.com/r/rust/comments/1y9abcd/offline_notes_that_survive_the_train/';
  const { page, tabId } = await w.visit(url);
  await page.evaluate(() => { document.querySelector('shreddit-comment-tree')!.setAttribute('total-comments', '5'); });
  const popup = await w.popup(tabId);
  const line = popup.locator('#save-partial');
  await press(popup); await says(popup, 'Saved'); await expect(line).toHaveText('Only part of this page was saved.');
  const [first] = w.library.saved();
  expect(first.truncated).toMatchObject({ reason: 'more_comments_not_fetched', returned_blocks: first.blocks.length });
  await popup.waitForTimeout(2_500); await expect(line).toBeVisible();
  await popup.close();
  const again = await w.popup(tabId); await says(again, 'Saved'); await expect(again.locator('#save-partial')).toBeVisible();
  await expect((await w.savedPage()).locator('.saved-where')).toHaveText('reddit.com · Today · Only a part');
  // The switch saves what a page shows, also when that is only a part.
  await again.locator('#site-switch').check(); await expect(again.locator('#site-help')).toContainText('are saved');
  await page.evaluate(() => { document.querySelector('shreddit-comment p')!.textContent = 'Edited since'; history.replaceState({}, '', '?sort=new'); });
  await expect.poll(async () => { await w.sendNow(); return JSON.stringify(w.library.saved()); }, { timeout: 15_000 }).toContain('Edited since');
  expect(w.library.pushes().slice(-1)[0].body).not.toHaveProperty('save_again'); expect(w.library.saved()[0].truncated).toBeTruthy();
  await again.locator('#site-switch').uncheck(); await expect(again.locator('#site-help')).toContainText('Saves each page');
  await page.evaluate(url => { history.replaceState({}, '', url); }, url);
  // The rest of the thread loads, and a press saves it.
  await page.evaluate(() => {
    const tree = document.querySelector('shreddit-comment-tree')!, last = tree.querySelector(':scope > shreddit-comment:last-of-type')!;
    for (const n of [4, 5]) {
      const more = last.cloneNode(true) as HTMLElement; more.setAttribute('thingid', `t1_19aaab${n}`); more.querySelector('[slot=comment]')!.id = `t1_19aaab${n}-comment-rtjson-content`;
      more.querySelector('p')!.textContent = `Loaded later ${n}`; tree.append(more);
    }
  });
  await again.locator('#save-again').click(); await expect(again.locator('#save-partial')).toHaveCount(0, { timeout: 15_000 }); await says(again, 'Saved');
  const saved = w.library.saved();
  expect(saved).toHaveLength(1); expect(saved[0]).not.toHaveProperty('truncated');
  expect(saved[0].blocks).toHaveLength(first.blocks.length + 2);
});

test('offline: kept through a browser restart, then sent once', async () => {
  const { tabId } = await w.visit('https://garden.example.com/tomatoes');
  await w.offline();
  const popup = await w.popup(tabId); await press(popup);
  await says(popup, 'Will be saved when you’re back online');
  await w.context.close(); await w.online(); await w.start();
  await expect.poll(async () => { await w.sendNow(); return w.library.saved().length; }, { timeout: 20_000 }).toBe(1);
  await w.sendNow(); await w.sendNow(); await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(w.library.pushes()).toHaveLength(1);
  await says(await w.popup((await w.visit('https://garden.example.com/tomatoes')).tabId), 'Saved');
});

test('the switch: off by default, saves what is opened, never a page with a password or card field, a bank, or a private window', async () => {
  const first = await w.visit('https://garden.example.com/tomatoes');
  await w.sendNow();
  expect(w.library.calls).toEqual([]);
  const popup = await w.popup(first.tabId);
  await popup.locator('#site-switch').check();
  await expect(popup.locator('#site-help')).toContainText('are saved');
  await w.visit('https://garden.example.com/roses');
  await w.visit('https://recipes.example.org/cake'); // another site
  const login = await w.visit('https://garden.example.com/login');
  const shop = await w.context.newPage();
  await shop.addInitScript(() => { document.addEventListener('DOMContentLoaded', () => {
    const card = document.createElement('input'); card.setAttribute('autocomplete', 'billing cc-number');
    document.getElementById('host')!.attachShadow({ mode: 'closed' }).append(card);
  }); });
  await shop.goto('https://garden.example.com/shadow');
  await w.worker.evaluate(async () => { const held = await chrome.storage.local.get('saved_sites'); held.saved_sites.sites.push('chase.com'); await chrome.storage.local.set(held); });
  const bank = await w.visit('https://www.chase.com/news');
  await expect.poll(async () => (await w.stored()).filter(page => page.state).map(page => page.key)).toEqual(expect.arrayContaining(['web:page:https://garden.example.com/roses']));
  await popup.waitForTimeout(2_000); await w.sendNow();
  await expect.poll(() => w.library.saved().map(item => item.title)).toEqual(['Pruning roses']);
  await popup.waitForTimeout(500); expect(w.library.saved()).toHaveLength(1);
  const asks = await w.popup(login.tabId);
  await expect(asks.locator('#site-help')).toHaveText('Not this page: it asks for a password or card number.');
  await press(asks); await says(asks, 'Saved'); // a press still saves its text
  const atBank = await w.popup(bank.tabId);
  await says(atBank, 'Save this page'); await expect(atBank.locator('#site-switch')).toHaveCount(0);
  // A private window can't be opened here: the browser's own answer about the tab is changed instead.
  await w.worker.evaluate(() => { const get = chrome.tabs.get.bind(chrome.tabs); (chrome.tabs as any).get = async (id: number) => ({ ...await get(id), incognito: true }); });
  const calls = w.library.calls.length;
  const secret = await w.popup(first.tabId); await says(secret, 'Pages in a private window are never saved.');
  await expect(secret.locator('#site-switch')).toHaveCount(0);
  await w.visit('https://garden.example.com/tomatoes'); await secret.waitForTimeout(1_500); await w.sendNow(); await secret.waitForTimeout(500);
  expect(w.library.calls).toHaveLength(calls);
});

test('the switch: a page reached inside the site without a load is saved too, once', async () => {
  const { page, tabId } = await w.visit('https://garden.example.com/tomatoes');
  await (await w.popup(tabId)).locator('#site-switch').check();
  // The address first, as such sites do; the text of the new page comes later, in two steps.
  await page.evaluate(() => { history.pushState({}, '', '/watering'); });
  await page.waitForTimeout(2_500);
  expect((await w.stored()).filter(held => held.state)).toEqual([]);
  await page.evaluate(() => { document.querySelector('h1')!.textContent = document.title = 'Watering'; setTimeout(() => { document.querySelector('p')!.textContent = 'How to water.'; }, 500); });
  const waits = async () => (await w.stored()).filter(held => held.state).map(held => `${held.state} ${held.key}`);
  await expect.poll(waits).toEqual(['waiting web:page:https://garden.example.com/watering']);
  await page.evaluate(() => { history.replaceState({}, '', '/watering#later'); }); await page.waitForTimeout(500);
  await w.sendNow();
  await expect.poll(() => w.library.saved().map(item => item.title)).toEqual(['Watering']);
  expect(w.library.pushes()).toHaveLength(1);
  expect(w.library.saved()[0].blocks.map((block: any) => block.text)).toEqual(['Watering', 'How to water.']);
});

test('the switch: when the text never changes after an address change, nothing is saved', async () => {
  const { page, tabId } = await w.visit('https://garden.example.com/tomatoes');
  await (await w.popup(tabId)).locator('#site-switch').check();
  await page.evaluate(() => { history.pushState({}, '', '/nowhere'); });
  await page.waitForTimeout(18_000);
  expect((await w.stored()).filter(held => held.state)).toEqual([]);
});

test('`#/` addresses are pages of their own: one saved, the next not yet', async () => {
  const { page, tabId } = await w.visit('https://garden.example.com/tomatoes');
  await page.evaluate(() => { location.hash = '#/one'; });
  const popup = await w.popup(tabId); await press(popup); await says(popup, 'Saved');
  await page.evaluate(() => { location.hash = '#/two'; document.querySelector('p')!.textContent = 'Two.'; });
  await popup.reload(); await says(popup, 'Save this page');
  await popup.locator('#site-switch').check();
  await page.evaluate(() => { location.hash = '#/three'; }); await page.waitForTimeout(300);
  await page.evaluate(() => { document.querySelector('p')!.textContent = 'Three.'; });
  await expect.poll(async () => { await w.sendNow(); return w.library.saved().map(item => [item.key.split('#')[1], item.blocks[1].text]); }, { timeout: 15_000 })
    .toEqual([['/one', 'All about growing tomatoes in one line.'], ['/three', 'Three.']]);
});

test('LinkedIn: another post than the address asks for is not read', async () => {
  const url = 'https://www.linkedin.com/feed/update/urn:li:activity:7400000000000000001/';
  const { page, tabId } = await w.visit(url);
  await page.evaluate(() => { history.pushState({}, '', '/feed/update/urn:li:activity:7400000000000000999/'); });
  const popup = await w.popup(tabId); await press(popup);
  await expect(popup.locator('#save-failed')).toHaveText('We couldn’t read this page, so it isn’t saved.', { timeout: 15_000 });
  expect(w.library.saved()).toEqual([]);
});

test('a password or card field in a frame without an address of its own counts too', async () => {
  const popup = await w.popup((await w.visit('https://garden.example.com/tomatoes')).tabId); await popup.locator('#site-switch').check();
  const skipped = (tabId: number) => popup.evaluate(async tab_id => (await chrome.runtime.sendMessage({ cmd: 'saved_pages', method: 'page.state', params: { tab_id } })).result.site.skipped ?? false, tabId);
  for (const kind of ['srcdoc', 'sandbox', 'blank', 'blob']) {
    const { page, tabId } = await w.visit(kind === 'srcdoc' || kind === 'sandbox' ? `https://garden.example.com/${kind}` : 'https://garden.example.com/roses');
    if (kind === 'blank' || kind === 'blob') {
      expect(await skipped(tabId), kind).toBe(false);
      await page.evaluate(async kind => {
        const frame = document.createElement('iframe');
        if (kind === 'blob') frame.src = URL.createObjectURL(new Blob(['<input type="password">'], { type: 'text/html' }));
        const loaded = new Promise(done => { frame.onload = done; });
        document.body.append(frame); await loaded;
        if (kind === 'blank') { const input = frame.contentDocument!.createElement('input'); input.type = 'password'; frame.contentDocument!.body.append(input); }
      }, kind);
    }
    expect(await skipped(tabId), kind).toBe(true);
    await page.close();
  }
});

test('the switch on X: the posts a list shows, and those the person scrolls to', async () => {
  const { tabId } = await w.visit('https://x.com/ada/status/1890000000000000002');
  await (await w.popup(tabId)).locator('#site-switch').check();
  const home = await w.visit('https://x.com/home');
  const keys = async () => (await w.stored()).filter(page => page.state).map(page => page.key).sort();
  await expect.poll(keys, { timeout: 15_000 }).toEqual(['11', '12', '13', '14'].map(n => `x:post:18900000000000000${n}`)); // the fourth is cut off: its part
  await w.sendNow();
  await expect.poll(() => w.library.saved().length).toBe(4);
  expect(w.library.saved().filter(item => item.truncated)).toHaveLength(1);
  expect(await w.worker.evaluate(() => (globalThis as any).__seen.filter((name: string) => name === 'debugger'))).toEqual([]);
  expect(home.page.url()).toBe('https://x.com/home');
});

test('the keyboard shortcut saves the page and shows it on the button', async () => {
  const { tabId } = await w.visit('https://garden.example.com/tomatoes');
  expect(await w.worker.evaluate(async () => (await chrome.commands.getAll()).find(command => command.name === 'save-page'))).toMatchObject({ description: 'Save this page' });
  await w.worker.evaluate(async id => { (chrome.commands.onCommand as any).dispatch('save-page', await chrome.tabs.get(id)); }, tabId);
  await expect.poll(() => w.worker.evaluate(async tabId => [await chrome.action.getBadgeText({ tabId }), await chrome.action.getTitle({ tabId })], tabId)).toEqual(['✓', 'Saved']);
  expect(w.library.saved()).toHaveLength(1);
});

test('a second browser: shows, finds, opens and removes a page of the first, and makes no second library', async () => {
  const popup = await w.popup((await w.visit('https://garden.example.com/tomatoes')).tabId); await press(popup); await says(popup, 'Saved');
  const second = new World(w.library);
  try {
    await second.online(); await second.start(); await second.signIn();
    const saved = await second.savedPage();
    await expect(saved.locator('.saved-title')).toHaveText(['Growing tomatoes']);
    await expect(saved.locator('.saved-where')).toHaveText('garden.example.com · Today');
    const [opened] = await Promise.all([second.context.waitForEvent('page'), saved.locator('.saved-title').click()]);
    await expect(opened.locator('h1')).toHaveText('Growing tomatoes');
    await saved.locator('[data-find]').fill('tomatoes'); await expect(saved.locator('.saved-line')).toHaveText('Growing tomatoes');
    // The box is emptied just before the removal is answered: the page follows the box, not the old search.
    let answer = () => {}; const held = new Promise<undefined>(done => { answer = () => done(undefined); });
    w.library.before = path => path.endsWith('/takedown') ? held : undefined;
    await saved.locator('[data-remove]').click(); await saved.locator('[data-remove-yes]').click();
    await saved.locator('[data-find]').fill(''); answer();
    await expect.poll(() => w.library.saved()).toEqual([]);
    await expect(saved.locator('[data-saved]')).toContainText('Nothing saved yet');
    expect(w.library.creates()).toHaveLength(1);
  } finally { await second.stop(); }
  // The first browser still has its copy, and does not show it as saved.
  await expect((await w.savedPage()).locator('[data-saved]')).toContainText('Nothing saved yet');
});

test('a full list: one plain line, no try after try, and saved once a page was removed', async () => {
  w.library.limit = 1;
  const first = await w.popup((await w.visit('https://garden.example.com/tomatoes')).tabId); await press(first); await says(first, 'Saved');
  const popup = await w.popup((await w.visit('https://garden.example.com/roses')).tabId); await press(popup);
  await expect(popup.locator('#save-failed')).toHaveText('Your list is full. Remove some pages to save new ones.'); await says(popup, 'Try again');
  await popup.locator('#site-switch').check(); await expect(popup.locator('#site-help')).toHaveText('Your list is full. New pages aren’t saved.');
  const calls = w.library.pushes().length;
  for (let i = 0; i < 3; i++) { await w.sendNow(); await popup.waitForTimeout(300); }
  expect(w.library.pushes()).toHaveLength(calls);
  const saved = await w.savedPage(); await expect(saved.locator('.saved-title')).toHaveText(['Growing tomatoes']);
  await saved.locator('[data-remove]').click(); await saved.locator('[data-remove-yes]').click();
  await expect.poll(() => w.library.saved().map(item => item.title)).toEqual(['Pruning roses']);
  await says(popup, 'Saved');
});

test('the server can not be reached: the pages kept here are shown, and it is said that some are missing', async () => {
  const popup = await w.popup((await w.visit('https://garden.example.com/tomatoes')).tabId); await press(popup); await says(popup, 'Saved');
  await w.offline();
  const saved = await w.savedPage();
  await expect(saved.locator('.saved-here')).toHaveText('We couldn’t get all your pages. Here are some of them.');
  await expect(saved.locator('.saved-title')).toHaveText(['Growing tomatoes']);
  await w.online(); await saved.reload();
  await expect(saved.locator('.saved-title')).toHaveText(['Growing tomatoes']); await expect(saved.locator('.saved-here')).toHaveCount(0);
});

test('two people on one computer: each sees and sends only their own', async () => {
  const other = '1b7c0f1e-0000-4000-8000-000000000002';
  w.library.users.set('access-2', other);
  const { tabId } = await w.visit('https://garden.example.com/tomatoes');
  const popup = await w.popup(tabId); await press(popup); await says(popup, 'Saved');
  // Sam's failed save and Sam's sites are not shown to the next person.
  await popup.locator('#site-switch').check(); await expect(popup.locator('#site-help')).toContainText('are saved');
  w.library.before = path => path.endsWith('/items') ? { status: 500 } : undefined;
  await popup.locator('#save-again').click(); await expect(popup.locator('#save-failed')).toBeVisible();
  w.library.before = undefined;
  await w.signIn('access-2', other);
  await popup.reload(); await expect(popup.locator('#site-switch')).not.toBeChecked(); await says(popup, 'Save this page');
  await expect((await w.savedPage()).locator('[data-saved]')).toContainText('Nothing saved yet');
  await press(popup); await says(popup, 'Saved');
  expect(w.library.libraries.size).toBe(2);
  expect(w.library.saved(USER)).toHaveLength(1); expect(w.library.saved(other)).toHaveLength(1);
  // The list, a search and Remove work on their own library only.
  const theirs = await w.savedPage(); await expect(theirs.locator('.saved-title')).toHaveCount(1);
  await theirs.locator('[data-find]').fill('tomatoes');
  await expect.poll(() => w.library.calls.filter(call => call.path === '/api/search').length).toBe(1);
  await expect(theirs.locator('.saved-title')).toHaveCount(1);
  await theirs.locator('[data-remove]').click(); await theirs.locator('[data-remove-yes]').click();
  await expect.poll(() => w.library.saved(other)).toEqual([]); expect(w.library.saved(USER)).toHaveLength(1);
  const surfaces = w.library.calls.filter(call => call.path === '/api/search').map(call => call.body.surface_id);
  expect(new Set(surfaces)).toEqual(new Set([w.library.libraries.get(other)!.surface_id]));
});

test('only the extension\'s own pages may ask', async () => {
  const { page } = await w.visit('https://garden.example.com/tomatoes');
  expect(await page.evaluate(() => typeof (globalThis as any).chrome?.runtime?.sendMessage)).toBe('undefined');
  const answer = await w.worker.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(tab => tab.url === url)!;
    return (await chrome.scripting.executeScript({ target: { tabId: tab.id! }, func: () => chrome.runtime.sendMessage({ cmd: 'saved_pages', method: 'items.list', params: {} }) }))[0].result;
  }, page.url());
  expect(answer).toMatchObject({ success: false });
});
