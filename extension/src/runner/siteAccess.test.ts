// Every workflow of workflows/, as a server job with ordinary parameters and the real runner: which
// addresses the job may open, or why it is refused. A new workflow needs a row.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryCatalogStorage, MemoryKeyValueStore } from '../fleet/catalog';
import { manifestContentHash } from '../fleet/contract';
import { createJobGate } from '../fleet/gate';
import { createSiteQueue } from '../fleet/queue';
import { stepRefusal } from '../../tests/fixtures/stepRefusal';
import { createFleetConsumer, siteAccess } from './fleetConsumer';

const folder = fileURLToPath(new URL('../../../workflows/', import.meta.url));
const manifests: any[] = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.json'))
  .map(name => JSON.parse(readFileSync(folder + name, 'utf8'))).filter(manifest => manifest.schema_version === 'rzn.workflow_manifest');

const NO_SITE = 'outside_grant: this workflow opens only the site it declares, and it declares none';
/** Its first step wants a page that is already open; a job has none. */
const NO_PAGE = 'WORK_TAB_TARGET_NOT_APPROVED';
const NO_COPY = 'A managed read cannot attach the debugger, and this extension has no copy of the script. Update the RZN extension.';
/** Ordinary parameters; the address the job opens, or why it opens none; what else a server job refuses in its steps. */
const ROWS: Record<string, [params: Record<string, unknown>, opens: string, steps?: string[]]> = {
  '_smoke/fleet-tier1': [{}, ''],
  'airbnb/search': [{}, 'https://www.airbnb.com'],
  'amazon/product_key_facts_reviews': [{ product_url: 'https://www.amazon.com/dp/B08N5WRWNW' }, 'https://www.amazon.com/dp/B08N5WRWNW'],
  'amazon/product_with_profiles': [{ product_query: 'kettle' }, 'https://www.amazon.com'],
  'amazon/search': [{ search_query: 'kettle' }, 'https://www.amazon.com/'],
  'apple_ads/keyword_recommendations': [{}, 'https://app-ads.apple.com/cm/app'],
  'apple_ads/keyword_suggest': [{ adam_id: '1', adgroup_id: '2', campaign_id: '3', org_id: '4', query: 'notes' }, 'https://app-ads.apple.com/cm/app/4/report/campaign/3/adgroup/2?tab=0'],
  'apple_ads/portal_report': [{}, 'https://app-ads.apple.com/cm/app'],
  'appstore/app_details': [{ app_url: 'https://apps.apple.com/us/app/id284882215' }, 'https://apps.apple.com/us/app/id284882215'],
  'appstore/search': [{ term: 'notes' }, 'https://apps.apple.com/us/'],
  'arxiv/html': [{ arxiv_id: '1706.03762' }, 'https://arxiv.org/abs/1706.03762'],
  'arxiv/search': [{ search_query: 'attention' }, 'https://arxiv.org/search/?searchtype=all&query=attention'],
  'bing/images_download': [{ search_query: 'kettle' }, 'https://www.bing.com/images'],
  'bing/images_search': [{ search_query: 'kettle' }, 'https://www.bing.com/images'],
  'bing/news_search': [{ search_query: 'kettle' }, 'https://www.bing.com/news'],
  'bing/videos_search': [{ search_query: 'kettle' }, 'https://www.bing.com/videos'],
  'bing/web_search': [{ search_query: 'kettle' }, 'https://www.bing.com/'],
  'book/get': [{ query: 'Brave New World' }, 'https://libgen.li/'],
  'book/search': [{ query: 'Brave New World' }, 'https://libgen.li/'],
  'capterra/product_details_reviews': [{ product_url: 'https://www.capterra.com/p/1/hubspot/reviews/' }, NO_PAGE],
  'capterra/search': [{ search_query: 'kettle' }, NO_PAGE],
  'chatgpt/artifact-url': [{ chat_id: 'abc', chat_url: 'https://chatgpt.com/c/abc', file_name: 'a.zip' }, 'https://chatgpt.com/c/abc'],
  'chatgpt/close': [{}, NO_PAGE],
  'chatgpt/export-markdown': [{ chat_id: 'abc', chat_url: 'https://chatgpt.com/c/abc' }, 'https://chatgpt.com/c/abc'],
  'chatgpt/fetch-estuary-base64': [{ content_url: 'https://chatgpt.com/backend-api/estuary/content?id=1', chat_url: 'https://chatgpt.com/c/abc' }, 'https://chatgpt.com/c/abc'],
  'chatgpt/images_download': [{ chat_id: 'abc' }, 'https://chatgpt.com/c/abc'],
  'chatgpt/projects': [{}, 'https://chatgpt.com/'],
  'chatgpt/read': [{ chat_id: 'abc', chat_url: 'https://chatgpt.com/g/g-p-1/c/abc' }, 'https://chatgpt.com/g/g-p-1/c/abc'],
  'chatgpt/recent_chats': [{}, 'https://chatgpt.com/'],
  'chatgpt/send': [{ entry_url: 'https://chatgpt.com/', message_text: 'hello' }, 'https://chatgpt.com/', ['upload_file needs the desktop app']],
  'claude/export_chat': [{ thread_id: 'abc' }, 'https://claude.ai/chat/abc'],
  'claude/recent_chats': [{}, 'https://claude.ai/'],
  'claude/send': [{ message_text: 'hello' }, 'https://claude.ai/new', ['upload_file needs the desktop app']],
  'etsy/listing_details_reviews': [{ listing_url: 'https://www.etsy.com/listing/1/kettle' }, 'https://www.etsy.com/listing/1/kettle'],
  'etsy/search': [{ search_query: 'kettle' }, 'https://www.etsy.com/'],
  'finance/stock_price': [{ ticker: 'AAPL' }, 'https://finance.yahoo.com/quote/AAPL'],
  'finance/yahoo_news': [{ ticker: 'AAPL' }, 'https://finance.yahoo.com/quote/AAPL/news'],
  'g2/product_details_reviews': [{ product_url: 'https://www.g2.com/products/slack/reviews' }, NO_PAGE],
  'g2/search': [{ search_query: 'kettle' }, NO_PAGE],
  'goodreads/book': [{ book_url: 'https://www.goodreads.com/book/show/5129.Brave_New_World' }, 'https://www.goodreads.com/book/show/5129.Brave_New_World'],
  'goodreads/reviews': [{ book_url: 'https://www.goodreads.com/book/show/5129.Brave_New_World' }, 'https://www.goodreads.com/book/show/5129.Brave_New_World/reviews'],
  'goodreads/search': [{ search_query: 'kettle' }, 'https://www.goodreads.com/'],
  'goodreads/shelf': [{ shelf: 'philosophy' }, 'https://www.goodreads.com/shelf/show/philosophy?page=1'],
  'goodreads/similar': [{ book_url: 'https://www.goodreads.com/book/show/5129.Brave_New_World' }, 'https://www.goodreads.com/book/show/5129.Brave_New_World'],
  'google/finance': [{ query: 'AAPL:NASDAQ' }, 'https://www.google.com/finance/quote/AAPL:NASDAQ', ['take_screenshot uses the debugger']],
  'google/flights': [{ origin: 'JFK', destination: 'LHR' }, 'https://www.google.com/search?q=flights%20from%20JFK%20to%20LHR'],
  'google/hotels': [{ search_query: 'kettle' }, 'https://www.google.com/search?q=hotels%20kettle'],
  'google/images': [{ search_query: 'kettle' }, 'https://www.google.com/imghp'],
  'google/lens': [{ image_source: 'https://example.com/a.png' }, 'https://lens.google.com/uploadbyurl?url=https://example.com/a.png'],
  'google/maps': [{ query: 'cafe' }, 'https://www.google.com/maps/search/?api=1&query=cafe&hl=en', ['take_screenshot uses the debugger']],
  'google/maps_directions': [{ origin: 'Delhi', destination: 'Agra' }, 'https://www.google.com/maps/dir/?api=1&origin=Delhi&destination=Agra&travelmode=driving&hl=en', ['take_screenshot uses the debugger']],
  'google/scholar': [{ search_query: 'kettle' }, 'https://scholar.google.com/'],
  'google/search': [{ search_query: 'kettle' }, 'https://www.google.com/'],
  'google/translate': [{ text: 'hello', to_language: 'French' }, 'https://www.google.com/search?q=translate%20hello%20to%20French'],
  'google/trends': [{ search_query: 'kettle' }, 'https://trends.google.com/trends/explore'],
  'google/weather': [{ location: 'Delhi' }, 'https://www.google.com/search?q=weather+Delhi'],
  'google_ads_transparency/search': [{ advertiser: 'Nike' }, 'https://adstransparency.google.com/?region=US'],
  'hn/submit_comment': [{ comment_text: 'hello' }, 'https://news.ycombinator.com/'],
  'hn/submit_link_post': [{ post_text: '', post_title: 'Title', post_url: 'https://example.com/' }, 'https://news.ycombinator.com/submit'],
  'hn/submit_reply': [{ comment_id: '1', comment_text: 'hello' }, 'https://news.ycombinator.com/reply?id=1'],
  'instagram/dm_send': [{ message_text: 'hello', recipient_handle: 'nasa' }, 'https://www.instagram.com/direct/new/'],
  'instagram/follow_account': [{ handle: 'nasa' }, 'https://www.instagram.com/'],
  'instagram/post_comment': [{ comment_text: 'hello', post_url: 'https://www.instagram.com/p/abc/' }, 'https://www.instagram.com/p/abc/'],
  'instagram/post_extract': [{ post_url: 'https://www.instagram.com/p/abc/' }, 'https://www.instagram.com/p/abc/'],
  'instagram/post_like': [{ post_url: 'https://www.instagram.com/p/abc/' }, 'https://www.instagram.com/p/abc/'],
  'instagram/profile_recent_posts': [{ handle: 'nasa' }, 'https://www.instagram.com/nasa/'],
  'instagram/search': [{ query: 'nasa' }, 'https://www.instagram.com/'],
  'linkedin/browsemap': [{ slug: 'satyanadella' }, 'https://www.linkedin.com/in/satyanadella/', [NO_COPY]],
  'linkedin/company': [{ company: 'microsoft' }, 'https://www.linkedin.com/feed/', [NO_COPY]],
  'linkedin/company-jobs': [{ company: 'microsoft' }, 'https://www.linkedin.com/feed/', [NO_COPY]],
  'linkedin/feed_digest': [{}, 'https://www.linkedin.com/feed/', [NO_COPY]],
  'linkedin/job_detail': [{ job_id: '1' }, 'https://www.linkedin.com/jobs/view/1/', [NO_COPY]],
  'linkedin/jobs_search': [{ keywords: 'editor' }, 'https://www.linkedin.com/jobs/', [NO_COPY]],
  'linkedin/my_jobs': [{}, 'https://www.linkedin.com/my-items/saved-jobs/', [NO_COPY]],
  'linkedin/open': [{ url: 'https://www.linkedin.com/feed/update/urn:li:activity:7270000000000000000/' }, 'https://www.linkedin.com/feed/update/urn:li:activity:7270000000000000000/'],
  'linkedin/page_dump': [{ path: '/in/satyanadella/' }, NO_SITE],
  'linkedin/posts': [{ account: 'company/microsoft' }, 'https://www.linkedin.com/company/microsoft/'],
  'linkedin/profile': [{ profile: 'satyanadella' }, 'https://www.linkedin.com/feed/', [NO_COPY]],
  'linkedin/search': [{ query: 'editor' }, 'https://www.linkedin.com/feed/', [NO_COPY]],
  'linkedin/search_posts': [{ query: 'editor' }, 'https://www.linkedin.com/feed/', [NO_COPY]],
  'linkedin/whoami': [{}, 'https://www.linkedin.com/feed/'],
  'meta_ad_library/search': [{ query: 'nike' }, 'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=nike&search_type=keyword_unordered&media_type=all'],
  'pubmed/extract': [{ pmid: '33495757' }, 'https://pubmed.ncbi.nlm.nih.gov/33495757/'],
  'pubmed/search': [{ search_query: 'kettle' }, 'https://pubmed.ncbi.nlm.nih.gov/?term=kettle'],
  'reddit/comment': [{ comment_text: 'hello', target: 'post_url', post_url: 'https://old.reddit.com/r/test/comments/aaa111/post/' }, 'https://old.reddit.com/'],
  'reddit/dm': [{ message_body: 'hello', recipient: 'bob' }, 'https://www.reddit.com/user/bob/'],
  'reddit/flair_list': [{ subreddit: 'test' }, 'https://www.reddit.com/'],
  'reddit/listing': [{ subreddit: 'test' }, 'https://old.reddit.com/r/test/top/?t=all&limit=25&after='],
  'reddit/messages': [{ source: 'inbox' }, 'https://old.reddit.com/'],
  'reddit/profile-history': [{ username: 'bob' }, 'https://www.reddit.com/'],
  'reddit/search': [{ search_query: 'kettle' }, 'https://old.reddit.com/'],
  'reddit/submit': [{ kind: 'text', subreddit: 'test', title: 'Title' }, 'https://www.reddit.com/', ['click_element uses the debugger', 'upload_file needs the desktop app']],
  'reddit/thread': [{ post: 'aaa111' }, 'https://old.reddit.com/'],
  'reddit/vote': [{ direction: 'up', post_url: 'https://old.reddit.com/r/test/comments/aaa111/post/', target: 'post' }, 'https://old.reddit.com/r/test/comments/aaa111/post/'],
  'reddit/whoami': [{}, 'https://old.reddit.com/'],
  'sci/judgements-by-date': [{ captcha_answer: '1' }, NO_PAGE],
  'sci/judgements-open': [{ from_date: '01-01-2026', to_date: '10-01-2026' }, 'https://www.sci.gov.in/judgements-judgement-date/'],
  'sciencedirect/paper_access': [{ paper_url: 'https://www.sciencedirect.com/science/article/pii/S0092867420300520' }, 'https://www.sciencedirect.com/science/article/pii/S0092867420300520'],
  'sciencedirect/search': [{ search_query: 'kettle' }, 'https://www.sciencedirect.com/search?qs=kettle'],
  'web/article': [{ url: 'https://www.example.com/news/story' }, 'https://www.example.com/news/story'],
  'web/links': [{ url: 'https://www.example.com/' }, NO_PAGE],
  'web/page': [{ url: 'https://www.example.com/' }, NO_PAGE],
  'x/create_post': [{ post_text: 'hello' }, 'https://x.com/compose/post'],
  'x/export_account': [{ handle: 'jack', since_date: '2026-01-01', until_date: '2026-01-02' }, 'https://x.com/home'],
  'x/home_timeline_digest': [{}, 'https://x.com/home'],
  'x/like_post': [{ post_url: 'https://x.com/jack/status/20' }, 'https://x.com/jack/status/20'],
  'x/list_timeline': [{ list_id: '1' }, 'https://x.com/i/lists/1'],
  'x/open': [{ url: 'https://x.com/jack/status/20' }, 'https://x.com/jack/status/20'],
  'x/open_dm_thread': [{ thread_url: 'https://x.com/messages/1-2' }, 'https://x.com/messages/1-2'],
  'x/open_inbox': [{}, 'https://x.com/i/chat'],
  'x/profile': [{ handle: 'jack' }, 'https://x.com/jack'],
  'x/profile_posts': [{ handle: 'jack' }, 'https://x.com/jack'],
  'x/reply_dm_thread': [{ message_text: 'hello', thread_url: 'https://x.com/messages/1-2' }, 'https://x.com/messages/1-2'],
  'x/reply_post': [{ post_url: 'https://x.com/jack/status/20', reply_text: 'hello' }, 'https://x.com/jack/status/20'],
  'x/screenshot': [{ url: 'https://x.com/jack/status/20' }, 'https://x.com/jack/status/20', ['take_screenshot uses the debugger']],
  'x/search_posts': [{ handle: 'jack' }, 'https://x.com/home'],
  'x/send_dm': [{ message_text: 'hello', recipient_handle: 'jack' }, 'https://x.com/jack'],
  'x/timeline_full': [{ handle: 'jack' }, 'https://x.com/jack'],
  'x/whoami': [{}, 'https://x.com/home'],
  'youtube/channel': [{ channel: '@nasa' }, 'https://www.youtube.com/', ['execute_javascript uses the debugger']],
  'youtube/playlist': [{ playlist_id: 'PL1' }, 'https://www.youtube.com/', ['execute_javascript uses the debugger']],
  'youtube/search': [{ search_query: 'kettle' }, 'https://www.youtube.com/', ['execute_javascript uses the debugger']],
  'youtube/transcript': [{ video_id: 'dQw4w9WgXcQ' }, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', [NO_COPY]],
  'youtube/video': [{ video_id: 'dQw4w9WgXcQ' }, 'https://www.youtube.com/', ['execute_javascript uses the debugger']],
};

beforeEach(() => {
  const bytes = readFileSync(new URL('./pkg/rzn_runner_bg.wasm', import.meta.url));
  vi.stubGlobal('chrome', { runtime: { getManifest: () => ({}), getURL: (path: string) => 'https://extension.test/' + path } });
  vi.stubGlobal('fetch', async () => new Response(bytes, { headers: { 'content-type': 'application/wasm' } }));
});
afterEach(() => { vi.unstubAllGlobals(); });

async function job(original: any, params: Record<string, unknown>) {
  // The same workflow without its pauses.
  const manifest = structuredClone(original);
  for (const step of manifest.steps) if (step.action.kind === 'wait_for_timeout') { step.timeout_ms = 1; step.action.inputs = {}; }
  const catalog = new MemoryCatalogStorage();
  const hash = await manifestContentHash(manifest);
  await catalog.putWorkflow({ workflow_id: manifest.id, content_hash: hash, manifest });
  const kv = new MemoryKeyValueStore();
  const opened: string[] = [];
  const steps: any[] = [];
  const consume = createFleetConsumer({
    catalog, fetchManifest: async () => { throw new Error('not needed'); },
    queue: createSiteQueue(createJobGate(kv), kv, Date.now, { session: kv }), accountAdded: async () => true,
    stepFor: () => async (method, payload) => {
      if (method === 'browser.session_open') return { success: true, session_id: 's' };
      if (payload?.step) steps.push(payload.step);
      // As in runner/index.ts: a job has no page until it opened one; a capture may be set up before.
      if (payload?.step && !opened.length && !['navigate_to_url', 'open_new_tab', 'capture_responses'].includes(payload.step.type)) return { success: false, error_code: NO_PAGE, error_msg: 'The job may only use its managed work tab.' };
      if (['navigate_to_url', 'open_new_tab'].includes(payload?.step?.type)) opened.push(payload.step.url);
      return { success: true, current_url: opened.at(-1), result: true };
    },
  });
  const result = await consume({ job_id: 'row', workflow_id: manifest.id, workflow_hash: hash, params, lane: 'mine',
    lease_expires_at_ms: Date.now() + 60_000 }, 60_000, () => false, 'device').then(value => value.run_result, error => ({ error }));
  return { opened, steps, error: result.error as any };
}

it('every workflow has a row', () => {
  expect(manifests.length).toBeGreaterThan(100);
  expect(Object.keys(ROWS).sort()).toEqual(manifests.map(manifest => manifest.id).sort());
});

for (const manifest of manifests) it(`${manifest.id}: what a server job may open`, async () => {
  const [params, opens, refused = []] = ROWS[manifest.id];
  const { opened, steps, error } = await job(manifest, params);
  if (opens.startsWith('https://')) {
    expect(opened, JSON.stringify(error)).toEqual([opens]);
    expect(String(error?.message)).not.toContain('outside_grant');
  } else {
    expect(opened).toEqual([]);
    expect(error?.message ?? '').toContain(opens);
  }
  const reasons = await Promise.all((opens === NO_PAGE ? [] : steps).map(step => stepRefusal(manifest.id, step)));
  expect([...new Set(reasons.filter(Boolean))].sort()).toEqual([...refused].sort());
});

it('every form of scope in the catalog, and the forms it does not have, stand for sites as written here', async () => {
  const all: string[] = [...new Set(manifests.flatMap(manifest => manifest.side_effects.flatMap((effect: any) => effect.scopes ?? [])))];
  // The words are for people: they open no site.
  expect(all.filter(scope => !/^([a-z0-9-]+\.)+[a-z]+$/.test(scope)).sort()).toEqual(['*', 'configured book sources', 'local', 'local_output']);

  const opens = async (scopes: string[], url: string) => {
    const open = vi.fn(async () => ({}));
    const access = siteAccess({ id: 'a/b', system: 'a', steps: [], side_effects: [{ class: 'read_only', scopes }] } as any, 'a');
    expect(await access.accountMissing()).toBe(false);
    return access.bind(open as any)('browser.execute_step', { step: { type: 'navigate_to_url', url } }, 1).then(() => true, error => {
      expect(error.message).toContain('outside_grant');
      expect(open).not.toHaveBeenCalled();
      return false;
    });
  };
  for (const url of ['https://example.com/a?b=c', 'https://news.example.co.uk./', 'https://xn--bcher-kva.example/', 'https://example.com:8443/']) expect(await opens(['*'], url), url).toBe(true);
  for (const url of ['http://example.com/', 'https://localhost/', 'https://a.localhost/', 'https://router/', 'https://printer.local/', 'https://vault.internal./', 'https://nas.lan/',
    'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/', 'https://10.0.0.1/', 'https://192.168.1.1/', 'https://169.254.169.254/', 'https://[::1]/', 'https://[fd00::1]/',
    'file:///etc/hosts', 'chrome://settings/', 'javascript:1', 'example.com', '']) expect(await opens(['*'], url), url).toBe(false);
  expect(await opens(['x.com'], 'https://mobile.x.com/a')).toBe(true);
  for (const url of ['http://x.com/', 'https://notx.com/', 'https://x.com.example.com/', 'https://x.com@example.com/']) expect(await opens(['x.com'], url), url).toBe(false);
  expect(await opens(['local'], 'https://printer.local/')).toBe(false);
});

it('x/open with an address on another site stays refused, and a book mirror the manifest does not name', async () => {
  const at = (id: string, params: Record<string, unknown>) => job(manifests.find(manifest => manifest.id === id), params);
  expect(await at('x/open', { url: 'https://example.com/x.com/status/20' })).toMatchObject({ opened: [], error: { message: expect.stringContaining('opens only x.com') } });
  expect(await at('web/article', { url: 'https://127.0.0.1/' })).toMatchObject({ opened: [], error: { message: expect.stringContaining('any public https site') } });
  expect(await at('book/search', { query: 'a', base_url: 'https://libgen.example/' })).toMatchObject({ opened: [], error: { message: expect.stringContaining('opens only') } });
  expect(await at('reddit/vote', { direction: 'up', target: 'post', post_url: 'https://www.reddit.com/r/a/comments/b/' })).toMatchObject({ opened: [], error: { message: expect.stringContaining('opens only old.reddit.com') } });
});
