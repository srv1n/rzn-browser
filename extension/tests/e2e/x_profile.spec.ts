// x/profile's read step on small pages served at x.com's URL in a headless Chromium: no extension, no
// network. The records and the header markup follow x.com as it was on 22 Dec 2026.
//
//   bun x playwright test tests/e2e/x_profile.spec.ts
import { chromium, test, expect, type Browser } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const manifest = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../workflows/x/x_profile.json');
const script = JSON.parse(fs.readFileSync(manifest, 'utf8')).steps.at(-1).action.inputs.script;

test.describe.configure({ mode: 'parallel' });
let browser: Browser;
test.beforeAll(async () => {
  browser = await chromium.launch(process.env.RZN_PW_EXECUTABLE ? { executablePath: process.env.RZN_PW_EXECUTABLE } : { channel: 'chromium' });
});
test.afterAll(() => browser?.close());

/** Reads @handle; `records` is what X's store holds, keyed after the account's own id. */
async function read(handle: string, html: string, records?: Record<string, object>, at = `https://x.com/${handle}`): Promise<any> {
  const page = await browser.newPage();
  await page.route('**/*', (route) => route.request().url() === at
    ? route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: `<!doctype html><body>${html}</body>` })
    : route.fulfill({ status: 404, body: '' }));
  try {
    await page.goto(at);
    return await page.evaluate(async ([body, name, recs]: any) => {
      if (recs) {
        const base = 'client:' + btoa('User:42');
        const all = new Map(Object.entries(recs).map(([id, r]) => [`${base}:${id}`, JSON.parse(JSON.stringify(r).replaceAll('@base', base))]));
        const source = { getRecordIDs: () => [...all.keys()], get: (id: string) => all.get(id) };
        (document.querySelector('h1') as any).__reactFiber$t = { memoizedProps: {}, return: { memoizedProps: { value: { getStore: () => ({ getSource: () => source }) } } } };
      }
      const F = Object.getPrototypeOf(async function () {}).constructor;
      return await new F('arg0', body)(name);
    }, [script, handle, records] as any);
  } finally {
    await page.close();
  }
}

const header = (handle: string, icon: string, org = '', bio = '', rows = '') => `<main><div><div><div><div><span><h1 dir="auto">Ada B</h1><div>${icon ? `<span aria-label="Verified account" role="button"><svg><use href="#icon-verified-${icon}-color"></use></svg></span>` : ''}${org}</div></span><span><span dir="ltr">@${handle}</span></span></div></div>
  ${bio}<div>${rows}<div><a href="/${handle}/about">Joined April 2021</a></div></div><div><a href="/${handle}/following">7 Following</a></div></div></div></main>`;
const bio = '<div><span>Research </span><span><a href="/acme">@acme</a></span><span>, see </span><a href="https://t.co/b" target="_blank">notes.example</a></div>';
const site = '<div><a href="https://t.co/w" target="_blank">ada.example</a></div>';
const records = (extra: Record<string, object> = {}) => ({
  core: { screen_name: 'Ada_B', name: 'Ada B', created_at_ms: 1618024198337 },
  profile_bio: { description: 'Research @acme, see https://t.co/b' },
  'profile_bio:entities:description': { urls: { __refs: ['@base:u0'] }, user_mentions: { __refs: ['@base:m0'] } },
  'profile_bio:entities:url': { urls: { __refs: ['@base:u1'] } },
  u0: { url: 'https://t.co/b', expanded_url: 'https://notes.example/a' }, u1: { url: 'https://t.co/w', expanded_url: 'https://ada.example' }, m0: { screen_name: 'acme' },
  verification: { is_blue_verified: true, verified_type: null }, relationship_counts: { followers: 10, following: 7 }, tweet_counts: { tweets: 3 },
  privacy: { protected: false }, location: { location: 'Oslo' }, ...extra,
});
const L = 'identity_profile_labels_highlighted_label:label';

test('the page data gives the badge, affiliation, id and unshortened links', async () => {
  const item = await read('ada_b', header('Ada_B', 'premium'), records({ [L]: { description: 'Acme Labs', user_label_type: 'BusinessLabel' }, [`${L}:url`]: { url: 'https://twitter.com/AcmeLabs' } }));
  expect(item).toMatchObject({ type: 'rzn.item/v2', key: 'x:profile:ada_b', url: 'https://x.com/Ada_B', counts: { followers: 10, following: 7, posts: 3 } });
  expect(item.fields).toEqual({ handle: 'Ada_B', display_name: 'Ada B', user_id: '42', bio: 'Research @acme, see https://notes.example/a', location: 'Oslo', website: 'https://ada.example',
    bio_links: ['https://notes.example/a'], bio_mentions: ['acme'], badge: 'premium', affiliation: 'Acme Labs', affiliation_handle: 'AcmeLabs', protected: false, joined_at: '2021-04-10T03:09:58.337Z', read_from: 'page_data' });
});

test('an organization only mentioned in the bio is not an affiliation, and another label is not one either', async () => {
  const plain = await read('ada_b', header('Ada_B', ''), records({ verification: { is_blue_verified: false, verified_type: null } }));
  expect(plain.fields.badge).toBe('none');
  expect(plain.fields).not.toHaveProperty('affiliation');
  const bot = await read('ada_b', header('Ada_B', ''), records({ [L]: { description: 'Automated', user_label_type: 'AutomatedLabel' } }));
  expect(bot.fields.account_label).toBe('Automated');
  expect(bot.fields).not.toHaveProperty('affiliation');
});

test('organization and government badges are told apart from the paid one', async () => {
  const badge = async (verified_type: string) => (await read('ada_b', header('Ada_B', ''), records({ verification: { is_blue_verified: true, verified_type } }))).fields.badge;
  expect(await badge('Business')).toBe('business');
  expect(await badge('Government')).toBe('government');
});

test('without the page data the header is read', async () => {
  const org = '<a aria-label="Acme Labs" href="/AcmeLabs"><img alt="Acme Labs"></a>';
  const item = await read('Ada_B', header('Ada_B', 'business', org, bio, site));
  expect(item.fields).toEqual({ handle: 'Ada_B', display_name: 'Ada B', bio: 'Research @acme, see notes.example', website: 'https://ada.example', bio_links: ['https://notes.example'], bio_mentions: ['acme'],
    badge: 'business', affiliation: 'Acme Labs', affiliation_handle: 'AcmeLabs', read_from: 'page_header' });
  const bare = await read('Ada_B', header('Ada_B', '', '', '', site));
  expect(bare.fields).toEqual({ handle: 'Ada_B', display_name: 'Ada B', website: 'https://ada.example', badge: 'none', read_from: 'page_header' });
  expect(bare.blocks[0].text).toBe('Ada B (@Ada_B)');
});

test('a missing account, a sign-in page and a bad handle fail by name', async () => {
  await expect(read('nobody', '<main><h1>@nobody</h1><p>This account doesn’t exist</p></main>')).rejects.toThrow(/profile_unavailable: @nobody/);
  await expect(read('ada_b', '<input autocomplete="username">', undefined, 'https://x.com/i/flow/login')).rejects.toThrow(/login required/);
  await expect(read('https://x.com/ada', '', undefined, 'https://x.com/ada')).rejects.toThrow(/handle must be/);
});
