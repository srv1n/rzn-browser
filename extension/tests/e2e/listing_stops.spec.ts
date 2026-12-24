// How each listing's own script ends its page (BAC-T-0001, BAC-T-0003), on small pages served at the
// site's URL in a headless Chromium: no extension and no network.
//
//   bun x playwright test tests/e2e/listing_stops.spec.ts
import { chromium, test, expect, type Browser } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const workflows = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../workflows');
let browser: Browser;
test.beforeAll(async () => {
  browser = await chromium.launch(process.env.RZN_PW_EXECUTABLE ? { executablePath: process.env.RZN_PW_EXECUTABLE } : { channel: 'chromium' });
});
test.afterAll(() => browser?.close());

/** Runs step `id` (the last one by default) of a workflow on `html` served at `url`. */
async function run(file: string, url: string, html: string, args: string[] = [], options: { id?: string; params?: object } = {}): Promise<any> {
  const steps = JSON.parse(fs.readFileSync(path.join(workflows, file), 'utf8')).steps;
  const step = options.id ? steps.find((s: any) => s.id === options.id) : steps.at(-1);
  const page = await browser.newPage();
  await page.route('**/*', (route) => route.request().url() === url
    ? route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: `<!doctype html><body>${html}</body>` })
    : route.fulfill({ status: 404, body: '' }));
  await page.goto(url);
  const out = await page.evaluate(async ([body, a, params]: any) => {
    const F = Object.getPrototypeOf(async function () {}).constructor;
    return new F('arg0', 'arg1', 'arg2', '__rzn_params', 'params', body)(a[0], a[1], a[2], params, params);
  }, [step.action.inputs.script, args, options.params ?? {}] as any);
  await page.close();
  return out;
}

const post = (id: string) => `<div class="thing link" data-fullname="t3_${id}" data-permalink="/r/rust/comments/${id}/t/" data-timestamp="1764720000000"><a class="title">T</a></div>`;
const reddit = (body: string, user = '<span class="user"><a class="login-required" href="/login">log in</a></span>') => `<div id="header-bottom-right">${user}</div>${body}`;

test('web/links: the end of the page, the cap, a login shell and a bot check', async () => {
  const url = 'https://blog.example/';
  const links = (n: number) => Array.from({ length: n }, (_, i) => `<a href="/p/${i}">Post ${i}</a>`).join('');
  const ended = await run('web/web_links.json', url, links(3), [url]);
  expect(ended).toMatchObject({ stop_reason: 'exhausted', listing: 'feed', next_cursor: null, account: { context: 'unknown' } });
  expect(ended.items[0]).toMatchObject({ key: 'web:page:https://blog.example/p/0', url: 'https://blog.example/p/0' });
  expect((await run('web/web_links.json', url, links(500), [url])).stop_reason).toBe('exhausted');
  const capped = await run('web/web_links.json', url, links(501), [url]);
  expect(capped.stop_reason).toBe('limit');
  expect(capped.items).toHaveLength(500);
  const login = 'https://blog.example/login';
  expect(await run('web/web_links.json', login, '<a href="/help">Help</a><input type="password">', [login])).toMatchObject({ stop_reason: 'auth', items: [] });
  expect(await run('web/web_links.json', url, '<form id="challenge-form"></form>', [url])).toMatchObject({ stop_reason: 'challenge', items: [] });
});

test('reddit/listing: continue, end, local bound, sign-in page, missing subreddit', async () => {
  const url = 'https://old.reddit.com/r/rust/top/';
  const list = (next = '') => reddit(`<div id="siteTable">${post('a1')}${post('b2')}</div>${next}`);
  const next = '<div class="nav-buttons"><span class="next-button"><a href="/r/rust/top/?after=t3_b2">next</a></span></div>';
  expect(await run('reddit/reddit-listing.json', url, list(next), ['rust', '25'])).toMatchObject({ stop_reason: 'continue', next_cursor: 't3_b2', account: { context: 'public' } });
  expect(await run('reddit/reddit-listing.json', url, list(), ['rust', '2'])).toMatchObject({ stop_reason: 'exhausted', next_cursor: null });
  expect(await run('reddit/reddit-listing.json', url, list(next), ['rust', '1'])).toMatchObject({ stop_reason: 'continue', next_cursor: 't3_a1' });
  const alice = await run('reddit/reddit-listing.json', url, reddit(`<div id="siteTable">${post('a1')}</div>`, '<span class="user"><a href="/user/Alice/">Alice</a></span>'), ['rust', '25']);
  expect(alice.account).toEqual({ context: 'account', ref: 'reddit:alice' });
  expect(await run('reddit/reddit-listing.json', 'https://old.reddit.com/login/', '<form action="/login"></form>', ['rust', '25'])).toMatchObject({ stop_reason: 'auth', items: [], account: { context: 'public' } });
  expect(await run('reddit/reddit-listing.json', url, reddit('<div class="interstitial">gone</div>'), ['rust', '25'])).toMatchObject({ stop_reason: 'error', error: { class: 'permanent', code: 'subreddit_unavailable' } });
});

test('reddit/search: a ranked page is bounded, and keeps the exact date', async () => {
  const url = 'https://old.reddit.com/search?q=x';
  const hit = (id: string) => `<div class="search-result search-result-link"><a class="search-title" href="/r/rust/comments/${id}/t/">T</a><time datetime="2026-11-20T08:15:00+00:00"></time></div>`;
  const all = await run('reddit/reddit-search.json', url, hit('a1') + hit('b2'), ['25']);
  expect(all).toMatchObject({ stop_reason: 'exhausted', listing: 'feed' });
  expect(all.items[0].published_at).toBe('2026-11-20T08:15:00+00:00');
  expect(await run('reddit/reddit-search.json', url, hit('a1') + hit('b2'), ['1'])).toMatchObject({ stop_reason: 'limit', next_cursor: null });
  expect((await run('reddit/reddit-search.json', url, hit('a1') + '<div class="nav-buttons"><a rel="nofollow next" href="?after=t3_a1">next</a></div>', ['25'])).stop_reason).toBe('limit');
});

const NAV = '<a data-testid="AppTabBar_Profile_Link" href="/Reader_1">Profile</a>';
const X: [string, string, string[]][] = [
  ['x/x_search_posts.json', 'https://x.com/search?q=from%3Aada', ['ada', '40']],
  ['x/x_list_timeline.json', 'https://x.com/i/lists/123', ['123', '40']],
  ['x/x_profile_posts.json', 'https://x.com/ada', ['ada', '20']],
];
for (const [file, url, args] of X) {
  test(`${file}: a scroll bound is limit, a 429 is rate_limited, a sign-in page is auth`, async () => {
    const tweet = { data: { e: [{ tweet_results: { result: { rest_id: '1890000000000000011', core: { user_results: { result: { rest_id: '7', core: { screen_name: 'ada', name: 'Ada' } } } },
      legacy: { user_id_str: '7', full_text: 'Hello', created_at: 'Sat Nov 28 09:00:00 +0000 2026', conversation_id_str: '1890000000000000011' } } } }] } };
    const batch = { status: 200, json: tweet };
    const ok = await run(file, url, `${NAV}<main></main>`, args, { params: { captured_responses: { responses: [batch] } } });
    expect(ok).toMatchObject({ stop_reason: 'limit', listing: 'feed', next_cursor: null, account: { context: 'account', ref: 'x:reader_1' } });
    expect(ok.items[0]).toMatchObject({ key: 'x:post:1890000000000000011', url: 'https://x.com/ada/status/1890000000000000011', published_at: '2026-11-28T09:00:00Z' });
    const limited = await run(file, url, `${NAV}<main></main>`, args, { params: { captured_responses: { responses: [batch, { status: 429 }] } } });
    expect(limited).toMatchObject({ stop_reason: 'error', error: { class: 'rate_limited' } });
    expect(limited.items).toHaveLength(1);

    const guard = { id: 's5' };
    expect(await run(file, 'https://x.com/i/flow/login', '<input autocomplete="username">', [], guard)).toMatchObject({ stop_workflow: true, stop_reason: 'auth', account: { context: 'public' } });
    expect(await run(file, url, `${NAV}<main><div data-testid="emptyState"></div></main>`, [], guard)).toMatchObject({ stop_workflow: true, stop_reason: 'exhausted' });
  });

  test(`${file}: X's web client of December 2026 (no data-testid, no <time>)`, async () => {
    const card = (id: string, sn: string, text: string, extra = '', before = '') => `<li><div role="article" data-href="/${sn}/status/${id}"><article role="none">${before}<div id="_r_${id}_-author"><a href="/${sn}"><div dir="auto">Ada <img alt="🎤"></div></a><a href="/${sn}"><span dir="ltr">@${sn}</span></a></div>
      <a id="_r_${id}_-time" href="/${sn}/status/${id}">Nov 28</a><div dir="auto" lang="en"><span id="_r_${id}_-text">${text}</span></div><div id="_r_${id}_-attachments">${extra}</div>
      <div id="_r_${id}_-counts" role="group" aria-label="1,204 replies, 3 reposts, 9 likes, 2 bookmarks"></div></article></div></li>`;
    const quote = `<a data-engagement-action="media" href="/ada/status/1/photo/1"><img alt="A chart" width="800" height="600" src="https://pbs.twimg.com/media/AbC?format=jpg&amp;name=large"></a>
      <div role="link" data-href="/bob/status/1890000000000000001"><article><div dir="auto">Bob</div><span dir="ltr">@bob</span><div dir="auto" lang="en">Quoted words</div></article></div>`;
    const html = `<nav><a aria-label="Profile" href="/Reader_1">Profile</a></nav><main><ul>
      ${card('2134635436291297645', 'ada', 'See <a href="https://t.co/x" title="https://example.com/a/long/path">example.com/a/lo…</a>', quote)}
      ${card('2134635436291297646', 'ada', 'An ad', '', '<div id="_r_9_-promoted">Ad</div>')}
      ${card('2134635436291297644', 'ada', 'Cut text</span><button>Show more</button><span>')}</ul></main>`;
    const out = await run(file, url, html, args);
    expect(out.account).toEqual({ context: 'account', ref: 'x:reader_1' });
    expect(out.items.map((i: any) => i.key)).toEqual(['x:post:2134635436291297645', 'x:post:2134635436291297644']);
    expect(out.items[0]).toMatchObject({ author: { name: 'Ada 🎤', id: 'ada' }, published_at: '2026-12-20T13:02:02Z', counts: { replies: 1204, reposts: 3, likes: 9, bookmarks: 2 } });
    expect(out.items[0].blocks[0]).toMatchObject({ text: 'See https://example.com/a/long/path', attachments: [{ kind: 'image', url: 'https://pbs.twimg.com/media/AbC.jpg', alt: 'A chart', width: 800, height: 600 }] });
    expect(out.items[0].blocks[1]).toMatchObject({ kind: 'quoted', text: 'Quoted words', author: { id: 'bob' }, url: 'https://x.com/bob/status/1890000000000000001' });
    expect(out.items[0].truncated).toBeUndefined();
    expect(out.items[1].truncated.reason).toBe('text_collapsed');
  });
}

const linkedinCard = (id: string) => `<div class="feed-shared-update-v2" data-urn="urn:li:activity:${id}"><a class="update-components-actor__meta-link" href="/company/acme/"><span class="update-components-actor__title">Acme</span></a>
    <span class="update-components-actor__sub-description">2w • Edited</span><div class="update-components-text">Hello</div></div>`;

test('linkedin/posts: the bound, the sign-in wall, the checkpoint, and a relative date kept as a label', async () => {
  const url = 'https://www.linkedin.com/company/acme/posts/';
  const me = '<code>{"data":{"*miniProfile":"urn:me"},"included":[{"entityUrn":"urn:me","publicIdentifier":"Reader-1","$type":"com.linkedin.voyager.common.Me"}]}</code>';
  const card = linkedinCard;
  const read = { id: 's6' };
  const out = await run('linkedin/linkedin_posts.json', url, me + card('7270000000000000000') + card('42'), ['in/acme'], read);
  expect(out).toMatchObject({ stop_reason: 'limit', listing: 'feed', account: { context: 'account', ref: 'linkedin:reader-1' } });
  const [exact, relative] = out.items;
  expect(exact.published_at).toBe(new Date(Number(7270000000000000000n >> 22n)).toISOString().replace('.000Z', 'Z'));
  expect(exact.fields).toEqual({ activity_id: '7270000000000000000' });
  expect(relative.published_at).toBeUndefined();
  expect(relative.fields.published_label).toBe('2w');
  expect(Number.isNaN(Date.parse(relative.fields.published_label_observed_at))).toBe(false);

  // December 2026: a card carries its id only in React's binding.
  const current = `<div role="listitem" componentkey="update-card-1"><button aria-label="Open control menu for post by Acme"></button><a href="/company/acme/">Acme</a><p>2d •</p><span data-testid="expandable-text-box">Bound</span></div>
    <script>document.querySelector('[role=listitem]').__reactFiber$x = { child: { memoizedProps: { children: [{ props: { bindingKey: { key: { value: { id: 'reactionState-urn:li:ugcPost:7270000000000000001' } } } } }] } } };</script>`;
  const bound = (await run('linkedin/linkedin_posts.json', url, current, ['in/acme'], read)).items[0];
  expect(bound).toMatchObject({ key: 'linkedin:post:7270000000000000001', url: 'https://www.linkedin.com/feed/update/urn:li:ugcPost:7270000000000000001/' });
  expect(bound.fields).toBeUndefined();
  // The post's activity id goes with a ugcPost key wherever the page names both: a list card, and the post's own page.
  const both = current.replace('ugcPost:7270000000000000001', 'activity:7270000000000000002').replace('<p>2d', '<a href="/feed/update/urn:li:ugcPost:7270000000000000001/">2d</a><p>2d');
  expect((await run('linkedin/linkedin_posts.json', url, both, ['in/acme'], read)).items[0]).toMatchObject({ key: 'linkedin:post:7270000000000000001', fields: { activity_id: '7270000000000000002' } });
  // The data behind the "Send" button pairs the ids; the card's own activity id can be a repost's.
  const send = (activity: string, slug: string) => `<script type="x">{"messagingFeedUpdateUrn":{"valueActivityUrn":{"activityUrn":{"activityId":"${activity}"}}},"prioritizedProfileId":null,"postSlugUrl":"https://www.linkedin.com/posts/acme_hello-${slug}-aB3-"}</script>`;
  const sends = send('7270000000000000009', 'ugcPost-7270000000000000008') + send('7270000000000000003', 'ugcPost-7270000000000000001');
  for (const list of [current, both])
    expect((await run('linkedin/linkedin_posts.json', url, list + sends, ['in/acme'], read)).items[0]).toMatchObject({ key: 'linkedin:post:7270000000000000001', fields: { activity_id: '7270000000000000003' } });
  // A post loaded later has that data in its card's React tree only; another post's data there is not its own.
  const held = current.replace('</script>', `document.querySelector('[role=listitem]').__reactFiber$x.child.sibling = { _payload: { value: [['ugcPost-7270000000000000008', '9'], ['ugcPost-7270000000000000001', '7270000000000000004']].map(([slug, activityId]) => ({ postSlugUrl: 'https://www.linkedin.com/posts/acme_hi-' + slug + '-Ab1', messagingFeedUpdateUrn: { valueActivityUrn: { activityUrn: { activityId } } } })) } };</script>`);
  expect((await run('linkedin/linkedin_posts.json', url, held, ['in/acme'], read)).items[0]).toMatchObject({ key: 'linkedin:post:7270000000000000001', fields: { activity_id: '7270000000000000004' } });
  const permalink = 'https://www.linkedin.com/feed/update/urn:li:ugcPost:7270000000000000001/';
  expect(await run('linkedin/linkedin_open.json', permalink, card('7270000000000000002'), [permalink], { id: 's4' })).toMatchObject({ key: 'linkedin:post:7270000000000000001', url: permalink, fields: { activity_id: '7270000000000000002' } });

  const go = { id: 's2' };
  for (const gone of ['404/', 'company/unavailable/'])
    expect(await run('linkedin/linkedin_posts.json', 'https://www.linkedin.com/' + gone, '<main></main>', ['in/nobody'], go)).toMatchObject({ stop_workflow: true, stop_reason: 'error', error: { class: 'permanent', code: 'page_unavailable' }, account: { context: 'unknown' } });
  expect(await run('linkedin/linkedin_posts.json', 'https://www.linkedin.com/authwall', '', ['company/acme'], go)).toMatchObject({ stop_workflow: true, stop_reason: 'auth', account: { context: 'public' } });
  expect(await run('linkedin/linkedin_posts.json', 'https://www.linkedin.com/checkpoint/challenge/x', '', ['company/acme'], go)).toMatchObject({ stop_workflow: true, stop_reason: 'challenge' });

  // The same walls after the first page: before the posts (s5), and when the read runs again on them (s6).
  for (const id of ['s2', 's5', 's6']) {
    for (const wall of ['authwall?trk=x', 'login', 'uas/login', 'checkpoint/lg/login'])
      expect(await run('linkedin/linkedin_posts.json', 'https://www.linkedin.com/' + wall, '', ['company/acme'], { id })).toMatchObject({ stop_workflow: true, stop_reason: 'auth', account: { context: 'public' } });
    expect(await run('linkedin/linkedin_posts.json', 'https://www.linkedin.com/checkpoint/challenge/x', '', ['company/acme'], { id })).toMatchObject({ stop_workflow: true, stop_reason: 'challenge' });
  }
  // A sign-in form over the posts already shown: they are kept, and the page says why it stopped.
  const covered = await run('linkedin/linkedin_posts.json', url, card('7270000000000000000') + '<form class="join-form"></form>', ['in/acme'], read);
  expect(covered).toMatchObject({ stop_reason: 'auth', account: { context: 'public' }, items: [{ key: 'linkedin:post:7270000000000000000' }] });
  await expect(run('linkedin/linkedin_posts.json', url, '<main id="workspace"></main>', ['in/acme'], read)).rejects.toThrow('showed no posts');
});

test('linkedin/posts: a company list is loaded with Load more, however late the button', async () => {
  const url = 'https://www.linkedin.com/company/acme/posts/';
  const read = { id: 's6' };
  // A company's list: each click on "Load more" adds ten posts, until there are enough or no more.
  const listed = (clicks: number) => `<main id="workspace"><div id="list">${linkedinCard('7270000000000000100')}</div><button id="more">Load more</button></main><script>let c = 0; document.querySelector('#more').onclick = () => setTimeout(() => {
    for (let i = 1; i <= 10; i++) { const e = document.querySelector('[data-urn]').cloneNode(true); e.setAttribute('data-urn', 'urn:li:activity:727000000000000' + (1000 + c * 10 + i)); document.querySelector('#list').append(e); }
    if (++c === ${clicks}) document.querySelector('#more').remove(); }, 300);</script>`;
  expect((await run('linkedin/linkedin_posts.json', url, listed(9), ['company/acme'], read)).items).toHaveLength(20);
  expect((await run('linkedin/linkedin_posts.json', url, listed(1), ['company/acme'], read)).items).toHaveLength(11);
  // On a busy computer the button can take several seconds to appear.
  const slow = listed(9).replace('</script>', "const late = document.querySelector('#more'); late.remove(); setTimeout(() => document.querySelector('#workspace').append(late), 7000);</script>");
  expect((await run('linkedin/linkedin_posts.json', url, slow, ['company/acme'], read)).items).toHaveLength(20);
});

test('web/page: an exact date is kept, and a page without one gets none', async () => {
  const url = 'https://blog.example/p/1';
  const text = `<article><h1>Title</h1><p>${'A sentence about the subject. '.repeat(20)}</p></article>`;
  const dated = await run('web/web_page.json', url, `<meta property="article:published_time" content="2026-11-20T08:15:00Z">${text}`, [url]);
  expect(dated.published_at).toBe('2026-11-20T08:15:00Z');
  const undated = await run('web/web_page.json', url, text, [url]);
  expect(undated.key).toBe('web:page:https://blog.example/p/1');
  expect(undated).not.toHaveProperty('published_at');
});
