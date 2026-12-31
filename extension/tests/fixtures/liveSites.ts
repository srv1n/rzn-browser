// The sites of the live catalog, on loopback: enough of each page for its workflows to read, under the
// script policy the site sends signed-in pages. LinkedIn's names hosts and hashes only, so no string is
// evaluated (docs/features/extension_runner/README.md, "LinkedIn and the debugger"). X's names a nonce,
// and X deletes its scripts after boot.
import type { IncomingMessage, ServerResponse } from 'node:http';
// @ts-ignore plain ESM fixture module
import { postPage, searchTimeline, userTweets } from '../../../scripts/workflow_samples/x_fixtures.mjs';

export const LIVE_HOSTS = ['www.linkedin.com', 'x.com'];
const POST = 'urn:li:activity:7270000000000000000';
const X_POST = 'https://x.com/jack/status/1790000000000000002';

/** What each live workflow is asked for here, and what its result must hold. A live workflow with no entry fails the test. */
export const LIVE_JOBS: Record<string, { params: Record<string, unknown>; holds: string }> = {
  'linkedin/open': { params: { url: `https://www.linkedin.com/feed/update/${POST}/` }, holds: 'linkedin:post:7270000000000000000' },
  'linkedin/posts': { params: { account: 'company/microsoft', expect_account: 'alice' }, holds: 'linkedin:post:7270000000000000000' },
  'linkedin/whoami': { params: {}, holds: '"account":"alice"' },
  'reddit/listing': { params: { subreddit: 'NewParents', limit: 25 }, holds: 'reddit:thread:aaa111' },
  'reddit/thread': { params: { post: 'aaa111' }, holds: 'reddit:thread:aaa111' },
  'reddit/whoami': { params: {}, holds: '"account":"bob"' },
  'x/open': { params: { url: X_POST }, holds: '"key":"x:post:1790000000000000001"' },
  'x/profile_posts': { params: { handle: 'jack' }, holds: 'x:post:' },
  'x/search_posts': { params: { handle: 'jack' }, holds: 'x:post:' },
  'x/whoami': { params: {}, holds: '"account":"reader_account"' },
};

const LINKEDIN_POLICY = "default-src 'none'; base-uri 'self'; connect-src 'self'; style-src 'unsafe-inline'; " +
  "script-src 'report-sample' 'sha256-6gLjSWp3GRKZCUFvRX5aGHtECD1wVRgJOJp7r0ZQjV0=' static.licdn.com; frame-ancestors 'self'";
const linkedinPage = (post: boolean) => `<!doctype html><html><head><title>LinkedIn</title></head><body>
  <div class="global-nav__me"><button>Me</button></div>
  <div class="feed-identity-module"><a href="/in/alice/">Alice</a></div><main>${post ? `
  <div class="feed-shared-update-v2" data-urn="${POST}">
    <a class="update-components-actor__meta-link" href="/company/microsoft/"><span class="update-components-actor__title">Microsoft</span></a>
    <div class="update-components-text">A post on the fixture page</div>
  </div>` : ''}</main></body></html>`;

const X_POLICY = "default-src 'self'; script-src 'self' 'nonce-fixture'; style-src 'unsafe-inline'";
const xBodies = new Map<string, unknown>([userTweets, searchTimeline, postPage].flatMap((page: any) => page.responses.map((r: any) => [r.url, r.json])));
const xPages: Record<string, any> = { '/home': null, '/search': searchTimeline, '/jack': userTweets, '/jack/status/1790000000000000002': postPage };
const xPage = (page: any) => `<!doctype html><html><head><title>X</title><script nonce="fixture">
  document.currentScript.remove();
  document.addEventListener('DOMContentLoaded', () => {
    const load = () => {
      if (location.pathname === '/jack' && document.hidden) return;
      document.removeEventListener('visibilitychange', load);
      document.querySelector('main').append(document.querySelector('template').content);
      for (const url of ${JSON.stringify(page ? page.responses.map((r: any) => r.url) : [])}) fetch(url);
    };
    document.addEventListener('visibilitychange', load);
    load();
  });
</script></head><body><nav><a data-testid="AppTabBar_Profile_Link" href="/reader_account">Profile</a></nav><main></main><template>${page ? `
  <article data-testid="tweet"><a href="/jack/status/1790000000000000002"><time datetime="2024-05-13T12:00:00.000Z">May 13</time></a><div data-testid="tweetText">A post</div></article>` : ''}</template></body></html>`;

const THREAD = `<!doctype html><html><body><div id="siteTable"><div class="thing link" data-fullname="t3_aaa111" data-author="parent" data-subreddit="NewParents"
  data-permalink="/r/NewParents/comments/aaa111/post/" data-timestamp="1764720000000" data-score="4" data-comments-count="1" data-domain="self.NewParents" data-url="/r/NewParents/comments/aaa111/post/">
  <div class="entry"><p class="title"><a class="title" href="/r/NewParents/comments/aaa111/post/">Post aaa111</a></p><p class="tagline"><time datetime="2025-12-03T00:00:00+00:00">then</time></p></div></div></div>
  <div class="commentarea"><div class="sitetable nestedlisting"></div></div></body></html>`;

/** Answers a request for one of the live sites; false for any other. */
export function answerLiveSite(req: IncomingMessage, res: ServerResponse): boolean {
  const html = (body: string, policy?: string) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...(policy && { 'Content-Security-Policy': policy }) }).end(body);
    return true;
  };
  const { pathname } = new URL(req.url || '/', 'https://site');
  if (req.headers.host === 'www.linkedin.com') return html(linkedinPage(pathname !== '/feed/' && pathname !== '/company/microsoft/'), LINKEDIN_POLICY);
  if (req.headers.host === 'x.com') {
    if (pathname in xPages) return html(xPage(xPages[pathname]), X_POLICY);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(xBodies.get('https://x.com' + req.url) ?? { data: {} }));
    return true;
  }
  if (req.headers.host === 'old.reddit.com' && pathname === '/comments/aaa111/') {
    res.writeHead(302, { Location: '/r/NewParents/comments/aaa111/post/' }).end();
    return true;
  }
  if (req.headers.host === 'old.reddit.com' && pathname === '/r/NewParents/comments/aaa111/post/') return html(THREAD);
  return false;
}
