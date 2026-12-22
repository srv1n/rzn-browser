// web/article: read at once when the text is all there, scroll only when it looks incomplete, and
// say so when it still is. Small pages in a headless Chromium: no extension and no network.
//
//   bun x playwright test tests/e2e/article_read.spec.ts
import { chromium, test, expect, type Browser } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const manifest = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../workflows/web/web_article.json');
const script = JSON.parse(fs.readFileSync(manifest, 'utf8')).steps.at(-1).action.inputs.script;
const url = 'https://news.example/story';

test.describe.configure({ mode: 'parallel' });
let browser: Browser;
test.beforeAll(async () => {
  browser = await chromium.launch(process.env.RZN_PW_EXECUTABLE ? { executablePath: process.env.RZN_PW_EXECUTABLE } : { channel: 'chromium' });
});
test.afterAll(() => browser?.close());

async function read(html: string, status = 200): Promise<{ item: any; ms: number; scrolled: number }> {
  const page = await browser.newPage();
  await page.route('**/*', (route) => route.request().url() === url
    ? route.fulfill({ status, contentType: 'text/html; charset=utf-8', body: `<!doctype html>${html}` })
    : route.fulfill({ status: 404, body: '' }));
  try {
    await page.goto(url);
    return await page.evaluate(async (body) => {
      const F = Object.getPrototypeOf(async function () {}).constructor;
      const from = performance.now();
      const item = await new F(body)();
      return { item, ms: performance.now() - from, scrolled: window.scrollY };
    }, script);
  } finally {
    await page.close();
  }
}

const sentence = (n: number) => `Sentence ${n} says something particular about the subject of the story, at a normal length.`;
const paragraphs = (from: number, count: number) => Array.from({ length: count }, (_, i) => `<p>${sentence(from + i)}</p>`).join('');
const texts = (item: any) => item.blocks.map((b: any) => b.text);
const ld = (value: object) => `<script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', ...value })}</script>`;
/** Adds paragraphs `from`.. once the page has been scrolled. */
const lazy = (from: number, count: number) => `<script>addEventListener('scroll', () => document.querySelector('article').insertAdjacentHTML('beforeend', ${JSON.stringify(paragraphs(from, count))}), { once: true })</script>`;
const TALL = '<div style="height:3000px"></div>';

test('a complete article is returned at once, without scrolling', async () => {
  const { item, ms, scrolled } = await read(`<head><meta property="article:published_time" content="2026-12-20T08:15:00Z"></head><header>Site menu</header>
    <main><article><h1>Title</h1>${paragraphs(0, 20)}<aside>Related story</aside></article></main>${TALL}`);
  expect(item).toMatchObject({ type: 'rzn.item/v2', key: `web:page:${url}`, published_at: '2026-12-20T08:15:00Z', fields: { read_mode: 'fast' } });
  expect(item.truncated).toBeUndefined();
  expect(texts(item)).toEqual(['Title', ...Array.from({ length: 20 }, (_, i) => sentence(i))]);
  expect(scrolled).toBe(0);
  expect(ms).toBeLessThan(2500);
});

test('text in bare divs, <br> paragraphs, inline markup, lists and tables is all kept', async () => {
  const { item } = await read(`<article><div>${sentence(1)}<br><br>${sentence(2)} <b>Bold</b> and <a href="/x">a link</a>.</div>
    <div><span><div>${sentence(3)}</div></span></div>${paragraphs(4, 12)}
    <ul><li>One <em>item</em></li><li><p>Two</p></li></ul><table><tr><th>Year</th><th>Revenue</th></tr><tr><td>2026</td><td>$ 4.1</td></tr></table>
    <p style="display:none">Hidden words</p></article>`);
  expect(texts(item).slice(0, 3)).toEqual([sentence(1), `${sentence(2)} Bold and a link.`, sentence(3)]);
  expect(item.blocks.slice(-4).map((b: any) => [b.kind, b.text])).toEqual([['list_item', 'One item'], ['list_item', 'Two'], ['table_row', 'Year | Revenue'], ['table_row', '2026 | $ 4.1']]);
  expect(JSON.stringify(item)).not.toContain('Hidden words');
});

test('the article is chosen over teaser cards and the site around it', async () => {
  const card = (n: number) => `<article><h3>Card ${n}</h3><p>Teaser</p></article>`;
  const { item } = await read(`<body>${card(1)}${card(2)}<div>Menu</div><article>${paragraphs(0, 15)}</article>${card(3)}</body>`);
  expect(texts(item)).toEqual(Array.from({ length: 15 }, (_, i) => sentence(i)));
});

test('an article shorter than its own metadata declares is scrolled until it is whole', async () => {
  const body = Array.from({ length: 30 }, (_, i) => sentence(i)).join(' ');
  const { item } = await read(`${ld({ articleBody: body })}<article>${paragraphs(0, 15)}</article>${TALL}${lazy(15, 15)}`);
  expect(item.fields.read_mode).toBe('deep');
  expect(item.truncated).toBeUndefined();
  expect(texts(item)).toHaveLength(30);
});

test('text a page adds late, without a scroll, is waited for', async () => {
  const { item } = await read(`<article><div aria-busy="true">Loading</div></article><script>setTimeout(() => { document.querySelector('article').innerHTML = ${JSON.stringify(paragraphs(0, 15))}; }, 900)</script>`);
  expect(item.fields.read_mode).toBe('fast');
  expect(texts(item)).toHaveLength(15);
});

test('an article that never completes is marked truncated', async () => {
  const cut = await read(`${ld({ wordCount: 5000 })}<article>${paragraphs(0, 15)}</article>`);
  expect(cut.item.truncated).toEqual({ reason: 'shorter_than_declared', returned_blocks: 15 });
  const collapsed = await read(`<article>${paragraphs(0, 15)}<button>Continue reading</button></article>`);
  expect(collapsed.item.truncated.reason).toBe('text_collapsed');
});

test('a short brief is read to its bottom and is complete', async () => {
  const { item } = await read(`<article><h1>Brief</h1>${paragraphs(0, 2)}</article>`);
  expect(item.fields.read_mode).toBe('deep');
  expect(item.truncated).toBeUndefined();
});

test('a bot check and an error page fail instead of returning as articles', async () => {
  await expect(read('<title>Just a moment...</title><p>Checking your browser</p>', 403)).rejects.toThrow(/site_challenge/);
  await expect(read('<title>Not found</title><p>That page does not exist.</p>', 404)).rejects.toThrow(/page_unavailable: HTTP 404/);
});
