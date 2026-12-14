import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { LISTING_HTML } from './fake-reddit-fleet';

export const repo = fileURLToPath(new URL('../../../', import.meta.url));
export const builtInRoot = path.join(repo, 'workflows');
export const userRoot = process.env.RZN_PARITY_USER_ROOT ??
  path.join(homedir(), 'Library/Application Support/rzn/workflows/user');

type Manifest = {
  id: string;
  schema_version: string;
  params?: { properties?: Record<string, {
    required?: boolean; kind: string; default?: unknown; enum_values?: string[]; min_length?: number;
  }> };
};
export type CatalogEntry = { id: string; file: string; source: 'built_in' | 'user'; value: Manifest | null };

export async function loadCatalog(root: string, source: CatalogEntry['source']): Promise<CatalogEntry[]> {
  async function visit(dir: string): Promise<CatalogEntry[]> {
    const results: CatalogEntry[] = [];
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...await visit(file));
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        let value: Manifest;
        try {
          value = JSON.parse(await fs.readFile(file, 'utf8'));
        } catch {
          // Retain an unreadable entry so it cannot silently disappear from the inventory.
          results.push({ id: path.relative(root, file).replace(/\.json$/, ''), file, source, value: null });
          continue;
        }
        if (value?.schema_version !== 'rzn.workflow_manifest') continue;
        results.push({ id: typeof value.id === 'string' ? value.id : path.relative(root, file).replace(/\.json$/, ''),
          file, source, value });
      }
    }
    return results;
  }
  return (await visit(root)).sort((a, b) => a.id.localeCompare(b.id));
}

const redditHost = 'old.reddit.com';
const chatHost = 'chatgpt.com';
const xHost = 'x.com';
const liHost = 'www.linkedin.com';
const ytHost = 'www.youtube.com';
const pageHost = 'page.fixture.invalid';
const threadId = '1y9abcd';
const threadPath = '/r/rust/comments/1y9abcd/offline_notes_that_survive_the_train/';
const postPath = '/ada/status/1890000000000000001';
const chatId = '31415926-5358-4979-8238-462643383279';
const chatPath = '/c/' + chatId;
const videoId = 'aBcDeFgHiJk';
export const prompt = 'Offline parity prompt';
export const uploadContents = 'attachment supplied to the offline composer\n';
export const attachmentContents = 'attachment supplied by the offline conversation\n';

export type DailyCase = {
  id: string;
  host: string;
  source?: 'user';
  variant?: 'no-upload' | 'upload';
  params?: Record<string, string>;
  artifact?: 'download' | 'screenshot';
  sessionPath?: string;
  visitedPath: string;
};

export const dailyCases: DailyCase[] = [
  { id: 'reddit/listing', host: redditHost, params: { subreddit: 'NewParents', sort: 'top', time: 'week', limit: '2' }, visitedPath: '/r/NewParents/top/' },
  { id: 'reddit/thread', host: redditHost, params: { post: threadId }, visitedPath: threadPath },
  { id: 'reddit/search', host: redditHost, params: { search_query: 'offline notes' }, visitedPath: '/search' },
  { id: 'reddit/whoami', host: redditHost, visitedPath: '/' },
  { id: 'chatgpt/send', host: chatHost, variant: 'no-upload', params: { entry_url: 'https://chatgpt.com/', message_text: prompt }, visitedPath: '/fixture-submit' },
  { id: 'chatgpt/send', host: chatHost, variant: 'upload', params: { entry_url: 'https://chatgpt.com/', message_text: prompt }, visitedPath: '/fixture-submit' },
  { id: 'chatgpt/read', host: chatHost, params: { chat_id: chatId, chat_url: 'https://chatgpt.com' + chatPath }, artifact: 'download', visitedPath: '/backend-api/files/attachment-fixture/download' },
  { id: 'chatgpt/recent_chats', host: chatHost, visitedPath: '/' },
  { id: 'x/open', host: xHost, params: { url: 'https://x.com' + postPath }, sessionPath: '/home', visitedPath: postPath },
  { id: 'x/search_posts', host: xHost, params: { handle: 'ada', max_posts: '1' }, visitedPath: '/search' },
  { id: 'x/screenshot', host: xHost, params: { url: 'https://x.com' + postPath }, sessionPath: '/home', artifact: 'screenshot', visitedPath: postPath },
  { id: 'linkedin/whoami', host: liHost, visitedPath: '/feed/' },
  { id: 'linkedin/profile', host: liHost, params: { profile: 'ada-fixture' }, sessionPath: '/feed/', visitedPath: '/in/ada-fixture/' },
  { id: 'youtube/transcript', source: 'user', host: ytHost, params: { video_id: videoId }, visitedPath: '/watch' },
  { id: 'page/shot_top', source: 'user', host: pageHost, params: { url: 'https://' + pageHost + '/capture' }, sessionPath: '/capture', artifact: 'screenshot', visitedPath: '/capture' },
  { id: 'x/feed_read', source: 'user', host: xHost, params: { url: 'https://x.com/home' }, visitedPath: '/home' },
];

const html = (title: string, body: string) => '<!doctype html><html lang="en"><meta charset="utf-8">' +
  '<title>' + title + '</title><style>html{background:white;color:#222}article{width:560px;padding:12px}</style><body>' +
  body + '</body></html>';

const xCard = `<main><article data-testid="tweet" role="article">
  <div data-testid="User-Name"><a href="/ada">Ada Example</a><a href="/ada">@ada</a>
    <a href="${postPath}"><time datetime="2026-11-20T09:00:00.000Z">Nov 20</time></a></div>
  <div data-testid="tweetText" lang="en">Offline parity post.</div>
  <div role="group" aria-label="2 replies, 4 reposts, 7 likes, 1 bookmark, 100 views"></div>
  </article></main>`;

const redditSearch = `<div class="search-result-listing"><div class="search-result search-result-link">
  <a class="search-title" href="${threadPath}">Offline notes</a>
  <a class="search-comments" href="${threadPath}">2 comments</a>
  <a class="search-subreddit-link" href="/r/rust">r/rust</a><a class="author">ada_example</a>
  <time datetime="2026-11-27T15:11:36Z">Nov 27</time><span class="search-score">42 points</span>
  </div></div>`;

const linkedInFeed = '<div id="global-nav"><a class="global-nav__primary-link" href="/feed/">Home</a></div>' +
  '<div class="feed-shared-update-v2 feed-identity-module"><a href="/in/ada-fixture/">Ada Fixture</a></div>';

const ytWatch = `<h1>Offline recording</h1><ytd-watch-metadata id="description-inline-expander">
  <button aria-label="Show transcript" onclick="document.getElementById('segments').hidden=false">Show transcript</button>
  </ytd-watch-metadata><div id="segments" hidden><ytd-transcript-segment-renderer>
  <span class="segment-timestamp">0:01</span><span class="segment-text">Offline transcript fixture.</span>
  </ytd-transcript-segment-renderer></div>`;

const composer = html('Offline ChatGPT', `<aside><h2>Today</h2><a href="${chatPath}">Offline conversation</a></aside>
  <main><form><textarea id="prompt-textarea" placeholder="Message"></textarea><input id="upload-files" type="file">
  <button type="submit" data-testid="send-button" aria-label="Send prompt">Send</button></form></main>
  <script>document.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault();
    const file = document.querySelector('input[type=file]').files[0];
    const message = document.querySelector('textarea').value;
    const reply = await fetch('/fixture-submit', {
      method: 'POST', keepalive: true, headers: {'content-type': 'application/json'},
      body: JSON.stringify({message, filename: file?.name ?? null, contents: file ? await file.text() : null})
    });
    if (reply.ok) history.replaceState(null, '', ${JSON.stringify(chatPath)});
  });</script>`);

function conversation(message: string, read: boolean) {
  const user = { id: 'user-fixture', author: { role: 'user' }, content: { content_type: 'text', parts: [message] },
    create_time: read ? 1_760_000_000 : 4_102_444_800, status: 'finished_successfully',
    ...(read ? { metadata: { attachments: [{ id: 'attachment-fixture', name: 'fixture.txt', mime_type: 'text/plain' }] } } : {}) };
  const assistant = { id: 'reply-fixture', author: { role: 'assistant' },
    content: { content_type: 'text', parts: ['Offline conversation answer.'] }, create_time: 1_760_000_001,
    status: 'finished_successfully', end_turn: true };
  return { conversation_id: chatId, title: 'Offline conversation', current_node: read ? 'reply-fixture' : 'user-fixture',
    mapping: {
      'user-fixture': { id: 'user-fixture', parent: null, children: read ? ['reply-fixture'] : [], message: user },
      ...(read ? { 'reply-fixture': { id: 'reply-fixture', parent: 'user-fixture', children: [], message: assistant } } : {}),
    } };
}

const exec = promisify(execFile);

async function fixtureCertificate(host: string) {
  const dir = await fs.mkdtemp('/tmp/rzn-daily-cert-');
  try {
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=' + host]);
    return { key: await fs.readFile(key), cert: await fs.readFile(cert) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const listen = (server: http.Server | https.Server) => new Promise<number>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    server.off('error', reject);
    resolve((server.address() as AddressInfo).port);
  });
});

const close = (server: http.Server | https.Server) => new Promise<void>((resolve, reject) => {
  server.close(error => error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
  server.closeAllConnections();
});

type Submission = { message: string; filename: string | null; contents: string | null };

export async function startDailySite(item: DailyCase, { holdSendAcknowledgement = false } = {}) {
  const requests: string[] = [];
  const submissions: Submission[] = [];
  const pendingAcknowledgements = new Set<http.ServerResponse>();
  const acknowledge = (res: http.ServerResponse) =>
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end('{"ok":true}');
  const thread = item.id === 'reddit/thread'
    ? await fs.readFile(new URL('./capture/reddit_thread_old.html', import.meta.url), 'utf8') : '';
  const assetServer = http.createServer((req, res) => {
    if (req.url !== '/fixture.txt' || !['GET', 'OPTIONS'].includes(req.method ?? '')) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': 'https://' + chatHost,
      'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-private-network': 'true' })
      .end(req.method === 'GET' ? attachmentContents : '');
  });
  let pageServer: https.Server | undefined;
  try {
    const assetOrigin = 'http://127.0.0.1:' + await listen(assetServer);
    pageServer = https.createServer(await fixtureCertificate(item.host), (req, res) => {
      const pathname = new URL(req.url ?? '/', 'https://' + item.host).pathname;
      const respond = (type: string, status: number, body: string) => {
        res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }).end(body);
      };
      const render = (body: string) => respond('text/html; charset=utf-8', 200, body);
      const json = (data: unknown) => respond('application/json', 200, JSON.stringify(data));
      const notFound = () => respond('text/plain', 404, 'No offline fixture route');
      if (req.headers.host !== item.host) return notFound();
      requests.push(pathname);
      if (req.method === 'POST' && item.variant && pathname === '/fixture-submit') {
        let text = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { text += chunk; });
        req.on('end', () => {
          try { submissions.push(JSON.parse(text) as Submission); }
          catch { return respond('text/plain', 400, 'Malformed fixture submission'); }
          if (!holdSendAcknowledgement) return acknowledge(res);
          // The fixture has accepted and counted the write; only the response to the composer is held.
          pendingAcknowledgements.add(res);
          res.on('close', () => pendingAcknowledgements.delete(res));
        });
        return;
      }
      if (req.method !== 'GET') return notFound();
      switch (item.host) {
        case redditHost:
          if (pathname === '/') return render(html('Offline Reddit', '<div id="header-bottom-right"><span class="user">' +
            '<a href="/user/parity_fixture/">parity_fixture</a></span></div>'));
          if (pathname === '/r/NewParents/top/') return render(LISTING_HTML);
          if (pathname === '/comments/' + threadId + '/') return void res.writeHead(302, { location: threadPath }).end();
          if (pathname === threadPath && thread) return render(thread);
          if (pathname === '/search' || pathname === '/search/') return render(html('Offline Reddit search', redditSearch));
          break;
        case chatHost:
          if (pathname === '/' || pathname === chatPath) return render(composer);
          if (pathname === '/api/auth/session') return json({ accessToken: 'offline-fixture-only' });
          if (pathname === '/backend-api/conversation/' + chatId) {
            return json(conversation(submissions.at(-1)?.message ?? prompt, item.id === 'chatgpt/read'));
          }
          if (pathname === '/backend-api/files/attachment-fixture/download') {
            return json({ download_url: assetOrigin + '/fixture.txt', file_name: 'fixture.txt',
              file_size_bytes: Buffer.byteLength(attachmentContents), mime_type: 'text/plain' });
          }
          break;
        case xHost:
          if (['/home', '/search', postPath].includes(pathname)) return render(html('Offline X', xCard));
          break;
        case liHost:
          if (pathname === '/feed/') return render(html('Offline LinkedIn', linkedInFeed));
          if (pathname === '/in/ada-fixture/') return render(html('Ada Fixture | LinkedIn',
            '<main><h1>Ada Fixture</h1><p>Software engineer</p><p>Fixture City, Earth</p><h2>About</h2><p>Offline profile</p></main>'));
          break;
        case ytHost:
          if (pathname === '/watch') return render(html('Offline recording', ytWatch));
          break;
        case pageHost:
          if (pathname === '/capture') return render(html('Screenshot fixture', '<main><h1>Screenshot fixture</h1></main>'));
          break;
      }
      return notFound();
    });
    const server = pageServer;
    const port = await listen(server);
    return { loopbackHttps: { host: item.host, port }, requests, submissions,
      reset() { requests.length = 0; submissions.length = 0; },
      releaseSendAcknowledgements() {
        holdSendAcknowledgement = false;
        for (const res of pendingAcknowledgements) if (!res.destroyed) acknowledge(res);
        pendingAcknowledgements.clear();
      },
      async close() { try { await close(server); } finally { await close(assetServer); } },
    };
  } catch (error) {
    try { if (pageServer) await close(pageServer); } finally { await close(assetServer); }
    throw error;
  }
}
