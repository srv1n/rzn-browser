import { createActivity, type ActivityEntry } from '../../src/fleet/activity';
import { MemoryKeyValueStore } from '../../src/fleet/catalog';
// The end-user screens (popup, Account, Settings) in each state, in a headless Chromium with the
// extension loaded unpacked. Helper and Account worker calls get fixed answers inside the page.
// The save-pages spec covers the real integration.
// Checks plain words, keyboard use and the collapsed Advanced section. With RZN_UI_SHOTS=<dir> it
// also writes one screenshot per state there.
//
//   RZN_UI_SHOTS=../docs/ui-redesign-2026-11-28 make test-ext-e2e ARGS='tests/e2e/ui_screens.spec.ts'
import { chromium, test, expect, type BrowserContext, type Page, type Worker } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { browserBundle } from '../fixtures/browserBundle';
import { popupFixtures } from '../../src/ui/popupFixtures';
import { items as savedItems, NOW, savedFixtures } from '../../src/dashboard/saved/fixtures';

const shots = process.env.RZN_UI_SHOTS ? path.resolve(process.cwd(), process.env.RZN_UI_SHOTS) : '';
/** Words the save screens never show. */
const hard = /\b(index|source|helper|capture|sync|device|workflows?|fleet|automation|supervisor|jobs?|worker|tenant)\b/i;
const banned = /fleet|automation|supervisor|workflow|\bjobs?\b|worker|tenant|enrol/i;

type Answers = Record<string, unknown> & { unreachable?: boolean; tabUrl?: string; tabIcon?: string; errors?: Record<string, string>;
  /** The worker's answers about saved pages: a value, 'never' (no answer yet) or 'fails'. */
  saved?: Record<string, unknown> };
const snapshot = { supervisor_version: '0.1.6', native_host_connected: true, extension_connected: true, paused: false, now_running: null, fleet: null, recent_runs: [], flagged_workflows: 0 };
const settings = { run_retention_count: 500, run_retention_days: 30, notifications_enabled: true, notify_on: 'failures_only', fleet_keep_window_on_failure: false, server_url: '' };
const sources = { cloud: false, local: true };
const signedIn = { signed_in: true, enrolled: true, user_email: 'sam@example.com', user_id: 'u1', device_id: 'b7f1c2e4-1d2a-4c55-9e0e-6f1f0c9a77d3', device_name: 'Sam’s MacBook Air', server_url: 'https://app.rzn.ai', fleet: { state: 'online', last_check_in_ms: Date.now() - 42_000 }, sources };
const signedOut = { signed_in: false, enrolled: false, sources };
// The tab's own icon, as Chrome reports it in favIconUrl.
const tabIcon = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="#111"/><path d="M5 4h6M8 4v8" stroke="#fff" stroke-width="2"/></svg>')}`;
const answers = (over: Answers = {}): Answers => ({ tabIcon, 'status.snapshot': snapshot, 'account.status': signedIn, 'account.helper': { connected: false }, 'account.get_pool': { available: false }, 'account.get_notify': { on: true }, 'account.get_email_alerts': { available: false }, 'settings.get': settings, tabUrl: 'https://www.nytimes.com/2026/11/28/technology/ai-search.html', ...over });

/** Replace the helper and Account worker calls with fixed answers in the page under test. */
function mock(page: Page, a: Answers) {
  return page.addInitScript((a: any) => {
    const state = structuredClone(a); (window as any).__rznCalls = [];
    const runtime: any = chrome.runtime;
    runtime.sendMessage = async (message: any) => {
      if (message?.cmd === 'fleet_account') {
        const { method, params } = message;
        (window as any).__rznCalls.push({ method, params });
        return method in state ? { success: true, result: state[method] } : { success: false, error: `Unexpected Account method: ${method}` };
      }
      if (message?.cmd === 'saved_pages') {
        const { method, params } = message;
        (window as any).__rznCalls.push({ method, params });
        const answer = state.saved?.[method];
        if (answer === 'never') return new Promise(() => {});
        if (answer === 'fails' || answer === undefined) return { success: false, error: 'no answer' };
        if (method === 'site.set') state.saved['page.state'].site.on = params.on;
        if (method === 'page.save') state.saved['page.state'].page = answer;
        if (method === 'items.list' && params.query) return { success: true, result: { note: (answer as any).note, items: (answer as any).items.filter((item: any) => `${item.title} ${item.text}`.toLowerCase().includes(params.query)) } };
        return { success: true, result: answer };
      }
      if (message?.cmd !== 'supervisor_rpc') return { success: true };
      const { method, params } = message.payload; (window as any).__rznCalls.push({ method, params });
      if (state.unreachable) return { success: false, transport_error: true, error: 'native host disconnected' };
      if (state.errors?.[method]) return { success: false, error: state.errors[method] };
      if (method === 'settings.set') { state['settings.get'] = { ...state['settings.get'], ...params.patch }; return { success: true, result: state['settings.get'] }; }
      if (method in state) return { success: true, result: state[method] };
      return { success: true, result: { ok: true } };
    };
    (chrome.tabs as any).query = async () => [{ id: 1, url: state.tabUrl, favIconUrl: state.tabIcon }];
  }, a);
}

let context: BrowserContext; let id = '';
/** The extension's own list of switched-on sites. */
let keepSites: (sites: string[]) => Promise<void>;
test.beforeAll(async () => {
  expect(fs.existsSync(path.join(browserBundle, 'manifest.json')), `extension bundle at ${browserBundle}`).toBe(true);
  context = await chromium.launchPersistentContext('', {
    headless: process.env.RZN_PW_HEADFUL !== '1', channel: process.env.RZN_PW_CHANNEL || 'chromium', ignoreDefaultArgs: ['--disable-extensions'],
    deviceScaleFactor: 2,
    args: [`--disable-extensions-except=${browserBundle}`, `--load-extension=${browserBundle}`,
      '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking', '--disable-component-update'],
  });
  const isBackground = (worker: Worker) => worker.url().endsWith('/background.js');
  const worker = context.serviceWorkers().find(isBackground) ?? await context.waitForEvent('serviceworker', { predicate: isBackground, timeout: 10_000 });
  id = new URL(worker.url()).host;
  keepSites = async sites => {
    const own = await context.newPage(); await own.goto(`chrome-extension://${id}/manifest.json`);
    await own.evaluate(sites => chrome.storage.local.set({ saved_sites: { sites, off: [], copied: true } }), sites); await own.close();
  };
  await keepSites(['lambda.ai']);
  if (shots) fs.mkdirSync(shots, { recursive: true });
});
test.afterAll(async () => { await context?.close(); });

type Scheme = 'light' | 'dark';
async function open(file: string, a: Answers, size: { width: number; height: number }, colorScheme: Scheme = 'light'): Promise<Page> {
  const page = await context.newPage(); await page.setViewportSize(size); await page.emulateMedia({ colorScheme }); await mock(page, a);
  await page.clock.setFixedTime(NOW);
  await page.goto(`chrome-extension://${id}/${file}`);
  return page;
}
const popup = (a: Answers, scheme?: Scheme) => open('popup.html', a, { width: 360, height: 560 }, scheme);
const dashboard = (hash: string, a: Answers, scheme?: Scheme) => open(`dashboard.html#${hash}`, a, { width: 1280, height: 800 }, scheme);
/** Nothing is cut off at the side; the popup is at most as tall as Chrome allows. */
async function fits(page: Page, height?: number) {
  const size = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth - document.documentElement.clientWidth, tall: document.body.getBoundingClientRect().height }));
  expect(size.wide).toBe(0);
  if (height) expect(size.tall).toBeLessThanOrEqual(height);
}
async function shot(page: Page, name: string, element = false) {
  await page.evaluate(async () => { await document.fonts.load('400 16px Geist'); await document.fonts.ready;
    // A frame taken while the page is still painting can come out tiled.
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))); });
  // Geist, plus Geist Mono for the small section labels; upright only, no serif or italics.
  const fonts = await page.evaluate(() => [...new Set([...document.fonts].map(f => `${f.family.replace(/"/g, '')} ${f.style}`))]);
  expect(fonts.sort()).toEqual(['Geist Mono normal', 'Geist normal']);
  const loaded = await page.evaluate(() => [...document.fonts].some(f => f.status === 'loaded'));
  expect(loaded).toBe(true);
  if (shots) element ? await page.locator('body').screenshot({ path: path.join(shots, `${name}.png`) }) : await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true });
}
const text = (page: Page) => page.locator('body').innerText();

async function checkAccountCopy(page: Page, signedIn: boolean) {
  const sources = page.locator('[data-source-settings]');
  await expect(sources.getByRole('heading')).toHaveText('Workflow sources');
  await expect(sources.getByRole('checkbox', { name: 'Allow local workflows' })).toBeChecked();
  const take = page.getByRole('button', { name: 'Allow', exact: true });
  if (signedIn) {
    await expect(page.locator('[data-cloud-state]')).toHaveText('RZN may not do tasks in this browser');
    await expect(take).toBeVisible();
  } else {
    await expect(take).toHaveCount(0);
  }
  // Set aside only the intentional copy in the workflow controls and site account warning.
  const intentional = ['Workflow sources', 'Allow local workflows', 'Accept workflows started from the command line on this computer.'];
  if (signedIn) {
    const warning = 'Jobs run in your browser as that account';
    await expect(page.locator('[data-accounts] [data-disclaimer]')).toContainText(warning);
    intentional.push(warning);
  }
  expect(intentional.reduce((copy, phrase) => copy.replace(phrase, ''), await text(page))).not.toMatch(banned);
}

test.describe('end-user screens', () => {
  for (const scheme of ['light', 'dark'] as const) {
    for (const [name, state] of Object.entries(popupFixtures)) {
      test(`popup, ${name}, ${scheme}`, async () => {
        const page = await popup(answers({ 'account.status': state.account, 'status.snapshot': state.snapshot, saved: { 'page.state': state.open } }), scheme);
        await expect(page.locator('main')).toBeVisible();
        expect(await text(page)).not.toMatch(hard);
        await fits(page, 600);
        await shot(page, `popup-${name}-${scheme}`, true); await page.close();
      });
    }

    test(`popup, no answer, ${scheme}`, async () => {
      const page = await popup(answers(), scheme); // the worker does not answer about the page
      await expect(page.locator('#retry')).toHaveText('Try again');
      expect(await text(page)).not.toMatch(hard);
      await fits(page, 600);
      await shot(page, `popup-no-answer-${scheme}`, true); await page.close();
    });
  }

  test('popup, by keyboard: save, then the switch; focus stays put and each change is spoken', async () => {
    const page = await popup(answers({ saved: { 'page.state': popupFixtures.ready.open, 'page.save': { state: 'saved' }, 'site.set': {} } }));
    const save = page.locator('#save-page'); await expect(save).toBeVisible();
    await page.keyboard.press('Tab'); await expect(save).toBeFocused();
    expect(await save.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('solid');
    await shot(page, 'popup-keyboard-focus', true);
    await page.keyboard.press('Enter');
    await expect(save).toHaveText('Saved'); await expect(save).toBeFocused();
    await expect(page.getByRole('status')).toHaveText('Saved');
    await page.keyboard.press('Tab'); await expect(page.getByRole('button', { name: 'Save again' })).toBeFocused();
    await page.keyboard.press('Enter'); await expect(page.getByRole('button', { name: 'Save again' })).toBeVisible(); await expect(save).toBeFocused();
    expect(await page.evaluate(() => (window as any).__rznCalls.filter((c: any) => c.method === 'page.save').length)).toBe(2);
    await page.keyboard.press('Tab'); await page.keyboard.press('Tab');
    const toggle = page.getByRole('switch', { name: 'Save everything here' }); await expect(toggle).toBeFocused();
    await page.keyboard.press('Space');
    await expect(toggle).toBeChecked(); await expect(toggle).toBeFocused();
    await expect(page.locator('#site-help')).toHaveText('Pages you open on nytimes.com are saved.');
    await page.close();
  });

  test('popup, "Saving…" stays until the answer, also across a refresh, and one press saves once', async () => {
    const page = await popup(answers({ saved: { 'page.state': popupFixtures.ready.open, 'page.save': 'never' } }));
    await page.locator('#save-page').click(); await page.locator('#save-page').click({ force: true });
    await expect.poll(() => page.evaluate(() => (window as any).__rznCalls.filter((c: any) => c.method === 'page.state').length), { timeout: 6_000 }).toBeGreaterThan(1);
    await expect(page.locator('#save-page')).toHaveText('Saving…');
    expect(await page.evaluate(() => (window as any).__rznCalls.filter((c: any) => c.method === 'page.save').length)).toBe(1);
    await page.close();
  });

  for (const scheme of ['light', 'dark'] as const) {
    const saved = (name: string, list: unknown, over: Answers = {}, then?: (page: Page) => Promise<void>) => test(`Saved, ${name}, ${scheme}`, async () => {
      const page = await dashboard('saved', answers({ saved: { 'items.list': list, 'items.remove': 'fails' }, ...over }), scheme);
      await expect(page.locator('h1')).toHaveText('Saved');
      await then?.(page);
      expect(await page.locator('main').innerText()).not.toMatch(hard);
      await fits(page);
      await shot(page, `saved-${name}-${scheme}`); await page.close();
    });
    const list = { items: savedItems, next: 'n' };
    const find = async (page: Page, what: string) => { await page.getByRole('searchbox').fill(what); await page.keyboard.press('Enter'); };
    saved('newest', list, {}, page => expect(page.locator('[data-item]')).toHaveCount(4));
    saved('results', list, {}, async page => { await expect(page.locator('[data-item]')).toHaveCount(4); await find(page, 'apple'); await expect(page.locator('[data-item]')).toHaveCount(1); });
    saved('nothing-found', list, {}, async page => { await expect(page.locator('[data-item]')).toHaveCount(4); await find(page, 'bicycle'); await expect(page.locator('main')).toContainText('Nothing found'); });
    saved('nothing-found-yet', { ...list, note: 'soon' }, {}, async page => { await expect(page.locator('[data-item]')).toHaveCount(4); await find(page, 'bicycle'); await expect(page.locator('main')).toContainText('can take a minute'); });
    saved('empty', { items: [] }, {}, page => expect(page.locator('main')).toContainText('Nothing saved yet'));
    saved('waiting', { items: (savedFixtures.waiting as any).items }, {}, page => expect(page.locator('main')).toContainText('Waiting to be saved'));
    saved('here', { items: savedItems, note: 'here' }, {}, page => expect(page.locator('main')).toContainText('Here are some of them'));
    saved('loading', 'never', {}, page => expect(page.locator('.wait')).toHaveCount(3));
    saved('error', 'fails', {}, page => expect(page.getByRole('button', { name: 'Try again' })).toBeVisible());
    saved('signed-out', list, { 'account.status': signedOut }, page => expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible());
    saved('remove-asked', list, {}, page => page.getByRole('button', { name: 'Remove Easy apple cake' }).click());
    saved('remove-failed', list, {}, async page => { await page.getByRole('button', { name: 'Remove Easy apple cake' }).click(); await page.getByRole('button', { name: 'Yes, remove' }).click(); await expect(page.getByRole('alert')).toContainText('still here'); });

    test(`Settings, ${scheme}`, async () => {
      const page = await dashboard('settings', answers(), scheme);
      await expect(page.locator('main')).toContainText('Sites I always save');
      expect(await page.locator('main').innerText()).not.toMatch(hard);
      await page.setViewportSize({ width: 1280, height: 1100 });
      await shot(page, `settings-${scheme}`); await page.close();
    });
  }

  test('Saved, by keyboard: remove a page, and focus moves to the next one', async () => {
    const page = await dashboard('saved', answers({ saved: { 'items.list': { items: savedItems }, 'items.remove': { removed: true } } }));
    const remove = page.getByRole('button', { name: 'Remove Easy apple cake' });
    await remove.focus(); await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Keep it' })).toBeFocused();
    await page.keyboard.press('Enter'); await expect(remove).toBeFocused();
    await page.keyboard.press('Enter'); await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Enter');
    await expect(page.locator('[data-item]')).toHaveCount(3);
    await expect(page.getByRole('button', { name: /^Remove The night train/ })).toBeFocused();
    expect(await page.evaluate(() => (window as any).__rznCalls.filter((c: any) => c.method === 'items.remove').map((c: any) => c.params))).toEqual([{ id: 'b' }]);
    await page.close();
  });

  test('Account, signed out', async () => {
    const page = await dashboard('account', answers({ 'account.status': signedOut }));
    await expect(page.locator('[data-sign-in]')).toHaveText('Sign in to RZN');
    await expect(page.locator('.sidebar nav a')).toHaveText(['Saved', 'Account', 'Activity', 'Settings']);
    await expect(page.locator('.sidebar .mark svg')).toBeVisible();
    await expect(page.locator('.sidebar')).toHaveCount(1);
    await checkAccountCopy(page, false);
    await shot(page, 'account-signed-out'); await page.close();
  });

  test('Account, signed in: who, this browser, sign out, and site accounts checked only by hand', async () => {
    const fleet_accounts = { setup_done: true, sites: [{ system: 'x', whoami: true }, { system: 'reddit', whoami: true }, { system: 'linkedin', whoami: true }], added: [{ system: 'reddit', handle: 'sam_reads', source: 'checked', checked_at: Date.now() - 3_600_000, state: 'active' }] };
    const page = await dashboard('account', answers({ 'account.status': { ...signedIn, fleet_accounts } }));
    await expect(page.locator('.user')).toContainText('Signed in as');
    await expect(page.locator('.user-email')).toHaveText('sam@example.com');
    await expect(page.locator('.user .chip')).toHaveText('Connected');
    await expect(page.locator('.user')).toContainText('This browser: Sam’s MacBook Air');
    await expect(page.locator('[data-sign-out]')).toHaveText('Sign out');
    await expect(page.locator('[data-site-row="reddit"]')).toContainText('sam_reads');
    await expect(page.locator('[data-check]')).toHaveText(['Add my X account', 'Add my LinkedIn account']);
    await expect(page.locator('main')).not.toContainText(/Move this browser|Sign out of this computer|helper/);
    // Nothing is read on its own: rendering the page asks no site.
    expect(await page.evaluate(() => (window as any).__rznCalls.filter((c: any) => c.method.includes('check')))).toEqual([]);
    await checkAccountCopy(page, true);
    await shot(page, 'account-signed-in'); await page.close();
  });

  test('Account, signed out from the app', async () => {
    const page = await dashboard('account', answers({ 'account.status': { ...signedIn, fleet: { state: 'stopped_revoked' } } }));
    await expect(page.locator('main')).toContainText('signed out from the app');
    await shot(page, 'account-revoked'); await page.close();
  });

  test('Settings: saving pages first, everything else behind one collapsed Advanced', async () => {
    const page = await dashboard('settings', answers());
    const advanced = page.locator('details[data-advanced]');
    await expect(advanced).not.toHaveAttribute('open', '');
    await expect(page.locator('[name="server_url"]')).toBeHidden();
    await expect(page.locator('.site-label')).toHaveText(['lambda.ai']);
    await expect(page.locator('[data-site="lambda.ai"]')).toBeChecked();
    expect(await text(page)).not.toMatch(banned);
    await shot(page, 'settings-advanced-collapsed');
    await page.locator('details[data-advanced] > summary').focus(); await page.keyboard.press('Enter');
    await expect(page.locator('[name="server_url"]')).toBeVisible();
    await expect(advanced).toContainText(signedIn.device_id);
    await page.locator('details[data-advanced] > summary').blur();
    await page.setViewportSize({ width: 1280, height: 1800 });
    await shot(page, 'settings-advanced-open'); await page.close();
  });

  test('Settings: Add a site, switch one off, each change saves itself and says so', async () => {
    await keepSites(['lambda.ai', 'x.com']);
    const page = await dashboard('settings', answers());
    const sites = () => page.evaluate(async () => (await chrome.storage.local.get('saved_sites')).saved_sites.sites);
    await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
    await page.getByLabel('Add a site').fill('https://Example.com/news');
    await page.keyboard.press('Enter');
    await expect(page.locator('.site-label')).toHaveText(['lambda.ai', 'x.com', 'example.com']);
    await expect(page.getByLabel('Add a site')).toHaveValue('');
    await expect.poll(sites).toEqual(['lambda.ai', 'x.com', 'example.com']);
    await page.locator('[data-site="x.com"]').uncheck();
    await expect.poll(sites).toEqual(['lambda.ai', 'example.com']);
    await expect(page.locator('.site-label')).toHaveText(['lambda.ai', 'x.com', 'example.com']);
    await expect(page.locator('.card').first().locator('[data-save-note]')).toHaveText('Saved');
    await shot(page, 'settings-saved');
    // A typed site that was never added is added when the box loses focus.
    await page.getByLabel('Add a site').fill('lambda.com');
    await page.getByLabel('Add a site').blur();
    await expect.poll(sites).toEqual(['lambda.ai', 'example.com', 'lambda.com']);
    await page.close(); await keepSites(['lambda.ai']);
  });

  test('Activity: a revoked account cannot copy stale entries', async () => {
    const activity = { scoped: true, clearNonce: 'first', entries: [{id: 'prior', status: 'failed', kind: 'job',
      workflow_id: 'reddit/listing', message: 'prior message', failing_step: 0}], workflows: [] };
    const page = await dashboard('activity', answers({ 'account.activity': activity }));
    await page.locator('[data-activity]').click();
    await page.evaluate(() => {
      const original = chrome.runtime.sendMessage;
      (chrome.runtime as any).sendMessage = async (msg: any) => msg.method === 'account.activity'
        ? {success: true, result: {scoped: true, revoked: true, entries: [], workflows: []}} : original(msg);
    });
    await page.locator('[data-copy-entry]').click();
    await expect(page.locator('[data-copy-log]')).toBeDisabled();
    await expect(page.locator('[data-save-log]')).toBeDisabled();
    await expect(page.locator('[data-record]')).toHaveCount(0);
    await expect(page.locator('[data-clear-result]')).toContainText('revoked');
  });

  test('Activity: what ran in this browser and a test run, with no helper', async () => {
    const now = Date.now();
    const entry = (id: string, kind: ActivityEntry["kind"], workflow_id: string, status: string, ago: number, took: number, over: Partial<ActivityEntry> = {}): ActivityEntry =>
      ({ id, kind, workflow_id, status, started_at_ms: now - ago - took, finished_at_ms: now - ago, error_class: null, failing_step: null, message: null, items: null, ...over });
    const history = createActivity(new MemoryKeyValueStore(), () => now);
    const activity = {
      helper: false, running: false,
      workflows: [
        { workflow_id: 'reddit/listing', params: [
          { name: 'subreddit', required: true, description: 'Subreddit name without r/, e.g. NewParents.', default: '', choices: [] },
          { name: 'sort', required: false, description: 'Feed to read.', default: 'top', choices: ['top', 'hot'] },
          { name: 'limit', required: false, description: 'Posts to return.', default: '25', choices: [] },
        ] },
        { workflow_id: 'x/profile_posts', params: [{ name: 'handle', required: true, description: 'X handle without the leading @.', default: '', choices: [] }] },
      ],
      entries: [
        entry('t1', 'test', 'reddit/listing', 'succeeded', 40_000, 6_000, { items: 25 }),
        entry('j2', 'job', 'reddit/thread', 'failed', 600_000, 31_000, { error_class: 'auth_wall', failing_step: 1, delivery: 'delivered', message: 'login required: old.reddit.com asked to sign in https://user:pw@example.org/private?token=secret' }),
        entry('j1', 'job', 'x/search_posts', 'failed', 3_600_000, 12_000, { error_class: 'timeout', message: 'Cookie: session=secret1; Bearer secret2; input=secret3; page=secret4' }),
        entry('c1', 'check', 'reddit/whoami', 'succeeded', 86_400_000, 3_000),
      ],
    };
    for (const row of [...activity.entries].reverse()) await history.record(row);
    activity.entries = await history.list();
    const page = await dashboard('activity', answers({ 'account.activity': activity, 'account.helper': { connected: false }, 'account.test_run': { entry: activity.entries[0], output: '{\n  "posts": [ … ]\n}' } }));
    await expect(page.locator('h1')).toHaveText('Activity');
    await expect(page.locator('nav')).toContainText('Activity');
    await expect(page.locator('nav')).not.toContainText('Runs');
    await expect(page.locator('[data-activity]')).toHaveCount(4);
    await expect(page.locator('[data-activity="j2"]')).toContainText('auth_wall · step 1: login required');
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {value: {
      writeText: async (text: string) => { (window as any).copied = text; },
    }}));
    await page.locator('[data-activity="j2"]').click();
    await expect(page.locator('[data-record]')).toContainText('login required');
    await expect(page.locator('body')).not.toContainText('secret');
    await shot(page, 'activity-open');
    await page.locator('[data-copy-entry]').click();
    const copied = () => page.evaluate(() => (window as any).copied);
    await expect.poll(copied).toBe(await page.locator('[data-record]').textContent());
    expect(await copied()).not.toMatch(/old\.reddit|https:|secret|user:pw/);
    await page.locator('[data-copy-log]').click();
    await expect.poll(copied).toContain('rzn_extension');
    const download = page.waitForEvent('download');
    await page.locator('[data-save-log]').click();
    const file = fs.readFileSync(await (await download).path(), 'utf8');
    expect(file).toBe(await copied());
    expect(file).not.toMatch(/old\.reddit\.com|secret|NewParents/);
    expect(JSON.parse(file).entries).toHaveLength(4);
    await expect(page.locator('[data-param="subreddit"]')).toBeVisible();
    await page.locator('[data-test-workflow]').selectOption('x/profile_posts');
    await expect(page.locator('[data-param="handle"]')).toBeVisible();
    await page.locator('[data-test-workflow]').selectOption('reddit/listing');
    await page.locator('[data-param="subreddit"]').fill('NewParents');
    await page.locator('[data-test-run]').click();
    await expect(page.locator('[data-test-status]')).toContainText('succeeded in 6s · 25 items');
    const calls = await page.evaluate(() => (window as any).__rznCalls.filter((c: any) => c.method === 'account.test_run'));
    expect(calls).toEqual([expect.objectContaining({
      params: expect.objectContaining({ workflow_id: 'reddit/listing', params: { subreddit: 'NewParents', sort: 'top', limit: '25' } }),
    })]);
    await shot(page, 'activity');
  });

  test('With the helper connected, Runs, Workflows and Logs are in the navigation', async () => {
    const page = await dashboard('account', answers({ 'account.helper': { connected: true } }));
    await expect(page.locator('nav')).toContainText('Runs');
    await expect(page.locator('nav')).toContainText('Workflows');
    await expect(page.locator('nav')).toContainText('Logs');
    await shot(page, 'nav-with-helper');
  });
});

