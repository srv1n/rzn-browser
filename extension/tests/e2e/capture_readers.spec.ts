// Capture readers on saved pages (BFL-T-0025): each page kind the owner may open on X and
// LinkedIn, served at the site's own URL in a headless Chromium, read by the site's reader script
// exactly as a read in place runs it (`__rzn_params.in_place`, no captured responses). No
// extension, supervisor or network: every other request is answered 404.
//
//   bun x playwright test tests/e2e/capture_readers.spec.ts
import { chromium, test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(__dirname, '../fixtures/capture');
const workflows = path.resolve(__dirname, '../../../workflows');
const script = (file: string) => {
  const manifest = JSON.parse(fs.readFileSync(path.join(workflows, file), 'utf8'));
  return manifest.steps.at(-1).action.inputs.script as string;
};

async function read(url: string, fixture: string, workflow: string, before?: (page: any) => Promise<void>) {
  // RZN_PW_EXECUTABLE: a local Chromium, where Playwright's own is not installed.
  const browser = await chromium.launch(process.env.RZN_PW_EXECUTABLE ? { executablePath: process.env.RZN_PW_EXECUTABLE } : { channel: 'chromium' });
  const page = await browser.newPage();
  await page.route('**/*', (route) => route.request().url() === url
    ? route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(fixtures, fixture)) })
    : route.fulfill({ status: 404, body: '' }));
  await page.goto(url, { waitUntil: 'load' });
  if (before) await before(page);
  const out = await page.evaluate(async ([body, arg]) => {
    const F = Object.getPrototypeOf(async function () {}).constructor;
    const params = { in_place: true };
    return await new F('arg0', 'arg1', '__rzn_params', 'params', body)(arg, '', params, params);
  }, [script(workflow), url]);
  // In place: nothing scrolled or clicked by the reader.
  expect(await page.evaluate(() => document.body.dataset.clicked ?? null)).toBeNull();
  await browser.close();
  return out;
}

test('X home timeline: every rendered post, one item each, ads left out', async () => {
  const out = await read('https://x.com/home', 'x_home.html', 'x/x_open.json');
  expect(out.type).toBe('rzn.items/v2');
  expect(out.items.map((i: any) => i.key)).toEqual(['x:post:1890000000000000011', 'x:post:1890000000000000012', 'x:post:1890000000000000013', 'x:post:1890000000000000014']);
  const [link, quote, video, long] = out.items;
  expect(link).toMatchObject({ kind: 'post', url: 'https://x.com/ada/status/1890000000000000011', author: { name: 'Ada Example', id: 'ada' }, published_at: '2026-11-28T09:00:00Z',
    counts: { replies: 2, reposts: 5, likes: 40, bookmarks: 1, views: 900 } });
  expect(link.blocks[0].attachments).toEqual([{ kind: 'link', url: 'https://t.co/xyz', site: 'voicebraindump.com', title: 'Offline notes that survive the train',
    description: 'How we moved transcription onto the phone.', image: 'https://pbs.twimg.com/card_img/1/abc?format=jpg&name=small' }]);
  // The quote's author is the quoted post's, the item's is the quoting post's.
  expect(quote.author).toEqual({ name: 'Bob Builder', id: 'bob', url: 'https://x.com/bob' });
  expect(quote.blocks[1]).toMatchObject({ id: 'q-1880000000000000019', kind: 'quoted', text: 'Keep the data on the device.', author: { name: 'Grace Hopper', id: 'grace' },
    attachments: [{ kind: 'image', url: 'https://pbs.twimg.com/media/GqQuote.png', alt: 'A laptop with no cable', width: 680, height: 383 }] });
  expect(quote.blocks[0].attachments).toBeUndefined();
  expect(video.blocks[0].attachments).toEqual([{ kind: 'video', poster: 'https://pbs.twimg.com/amplify_video_thumb/1890000000000000013/img/demo.jpg', duration_ms: 45_000,
    alt: 'Embedded video', captions: [{ lang: 'en', label: 'English', url: 'https://video.twimg.com/captions/demo.vtt' }] }]);
  expect(long.truncated).toEqual({ reason: 'text_collapsed', returned_blocks: 1 });
});

test('X home timeline after the owner scrolled: the newly rendered post too', async () => {
  const out = await read('https://x.com/home', 'x_home.html', 'x/x_open.json', async (page) => {
    await page.mouse.wheel(0, 800);
    await page.waitForSelector('#more article');
  });
  expect(out.items.map((i: any) => i.key)).toContain('x:post:1890000000000000015');
});

test('X post page: the thread in place, as before', async () => {
  const out = await read('https://x.com/ada/status/1890000000000000002', 'x_post.html', 'x/x_open.json');
  expect(out).toMatchObject({ type: 'rzn.item/v2', key: 'x:post:1890000000000000001', title: 'Ada Example (@ada): A notes app that needs the network loses the thought you had on the train. 🚆' });
  expect(out.truncated).toBeUndefined();
  expect(out.blocks[2].attachments).toEqual([{ kind: 'image', url: 'https://pbs.twimg.com/media/GdAbCdEf.jpg', alt: 'A phone transcribing offline' }]);
});

// 29 Nov: a re-read of an X post failed (EVAL_ERROR in s5): the read began as the tab moved within
// X, before the post was drawn. The post is looked for again for up to 8 s.
test('X post page drawn after the read began: read', async () => {
  const out = await read('https://x.com/ada/status/1890000000000000002', 'x_post.html', 'x/x_open.json', async (page) => {
    await page.evaluate(() => { const main = document.querySelector('main')!; const html = main.innerHTML; main.innerHTML = ''; setTimeout(() => { main.innerHTML = html; }, 1500); });
  });
  expect(out).toMatchObject({ type: 'rzn.item/v2', key: 'x:post:1890000000000000001' });
  expect(out.blocks.filter((b: any) => b.kind === 'post').map((b: any) => b.id)).toEqual(['1890000000000000001', '1890000000000000002']);
});

test('X post page answering the author\'s own collapsed older post: read, the older post kept as shown', async () => {
  const out = await read('https://x.com/ada/status/1890000000000000021', 'x_post_parent_collapsed.html', 'x/x_open.json');
  expect(out).toMatchObject({ type: 'rzn.item/v2', key: 'x:post:1870000000000000001', title: 'Ada Example (@ada): Six months ago: the first lines of a long post',
    fields: { collapsed_posts: 1 } });
  expect(out.truncated).toBeUndefined();
  expect(out.blocks.map((b: any) => b.text)).toEqual(['Six months ago: the first lines of a long post', 'Update: it shipped.']);
});

test('X Article: the full text from the read view, headings as the path', async () => {
  const out = await read('https://x.com/ada/article/1890000000000000005', 'x_article.html', 'x/x_open.json');
  expect(out).toMatchObject({ type: 'rzn.item/v2', key: 'x:post:1890000000000000005', kind: 'post', url: 'https://x.com/ada/status/1890000000000000005',
    title: 'Offline notes, the long version', author: { name: 'Ada Example', id: 'ada', url: 'https://x.com/ada' }, published_at: '2026-11-21T08:00:00Z',
    fields: { lang: 'en', is_article: true }, counts: { replies: 40, reposts: 90, likes: 800, bookmarks: 60, views: 51234 } });
  expect(out.truncated).toBeUndefined();
  expect(out.blocks.map((b: any) => [b.kind, b.text ?? null, b.path ?? null])).toEqual([
    ['paragraph', 'A notes app that needs the network loses the thought you had on the train.', null],
    ['heading', 'Transcription on the device', null],
    ['paragraph', 'The speech model runs on the phone, so nothing leaves it.', ['Transcription on the device']],
    ['list_item', 'No network', ['Transcription on the device']],
    ['list_item', 'No upload', ['Transcription on the device']],
  ]);
  expect(out.blocks[2].attachments).toEqual([{ kind: 'image', url: 'https://pbs.twimg.com/media/GdArt.jpg', alt: 'The model on a phone', width: 1200, height: 675 }]);
});

test('LinkedIn feed: every rendered post with its media, ads left out', async () => {
  const out = await read('https://www.linkedin.com/feed/', 'linkedin_feed.html', 'linkedin/linkedin_open.json');
  expect(out.type).toBe('rzn.items/v2');
  expect(out.items.map((i: any) => i.key)).toEqual(['linkedin:post:7400000000000000011', 'linkedin:post:7400000000000000012', 'linkedin:post:7400000000000000013']);
  const [image, link, video] = out.items;
  expect(image).toMatchObject({ author: { name: 'Ada Example', id: 'ada-example' }, counts: { reactions: 45, comments: 6 },
    blocks: [{ kind: 'post', text: 'Our notes app now works on the train.', attachments: [{ kind: 'image', url: 'https://media.licdn.com/dms/image/v2/D4E22AQ/feedshare-shrink_800/0/1?e=1', alt: 'A phone on a train', width: 800, height: 600 }] }] });
  expect(link.author).toMatchObject({ name: 'Example Notes', id: 'example-notes' });
  expect(link.blocks[0].attachments).toEqual([{ kind: 'link', url: 'https://voicebraindump.com/offline', title: 'Offline notes that survive the train', site: 'voicebraindump.com', image: 'https://media.licdn.com/dms/image/v2/article-cover/1' }]);
  expect(video.blocks[0].attachments).toEqual([{ kind: 'video', poster: 'https://media.licdn.com/dms/image/v2/video-poster/1', duration_ms: 65_000, alt: 'Demo video',
    captions: [{ lang: 'en', label: 'English', url: 'https://dms.licdn.com/captions/demo.vtt' }] }]);
});

// 29 Nov live test: an activity list held every post back as text_collapsed. A text the page holds
// whole and only clips with CSS is read whole; one the page cut short stays held back.
test('LinkedIn activity list: a text clipped by CSS is read whole, a text cut short is held back', async () => {
  const out = await read('https://www.linkedin.com/in/ada-example/recent-activity/all/', 'linkedin_activity.html', 'linkedin/linkedin_open.json');
  expect(out.items.map((i: any) => i.key)).toEqual(['linkedin:post:7400000000000000021', 'linkedin:post:7400000000000000022']);
  const [clipped, cut] = out.items;
  expect(clipped.truncated).toBeUndefined();
  expect(clipped.author).toMatchObject({ name: 'Ada Example', id: 'ada-example' });
  expect(clipped.blocks[0].text.split('\n')).toEqual([
    'A notes app that needs the network loses the thought you had on the train.',
    'We moved transcription onto the phone, so it works with no signal at all.',
    'It took three tries to get the model small enough.',
    'The last one runs in under a second on a four year old phone.',
    'Here is what we learned on the way.',
  ]);
  expect(cut.truncated).toEqual({ reason: 'text_collapsed', returned_blocks: 1 });
});

// 29 Nov: /in/craigsdennis/ was read before its posts were drawn (0 items). The read waits for them.
test('LinkedIn profile page: posts drawn after the read began are read', async () => {
  const out = await read('https://www.linkedin.com/in/ada-example/', 'linkedin_feed.html', 'linkedin/linkedin_open.json', async (page) => {
    await page.evaluate(() => { const main = document.querySelector('main')!; const html = main.innerHTML; main.innerHTML = ''; setTimeout(() => { main.innerHTML = html; }, 1500); });
  });
  expect(out.items.map((i: any) => i.key)).toEqual(['linkedin:post:7400000000000000011', 'linkedin:post:7400000000000000012', 'linkedin:post:7400000000000000013']);
});

test('LinkedIn post page: one item, as before', async () => {
  const out = await read('https://www.linkedin.com/feed/update/urn:li:activity:7400000000000000001/', 'linkedin_post.html', 'linkedin/linkedin_open.json');
  expect(out).toMatchObject({ type: 'rzn.item/v2', key: 'linkedin:post:7400000000000000001', title: 'Ada Example on LinkedIn: A notes app that needs the network loses the thought you had on the train.', counts: { reactions: 128, comments: 14, reposts: 3 } });
});

test('LinkedIn article (/pulse/): the full text, by web/page', async () => {
  const url = 'https://www.linkedin.com/pulse/offline-notes-ada-example-abcde/';
  const out = await read(url, 'linkedin_pulse.html', 'web/web_page.json');
  expect(out).toMatchObject({ type: 'rzn.item/v2', key: 'web:page:https://www.linkedin.com/pulse/offline-notes-ada-example-abcde', title: 'Offline notes, the long version',
    author: { name: 'Ada Example' }, published_at: '2026-11-22T07:30:00Z' });
  expect(out.blocks.map((b: any) => b.text)).toEqual([
    'Offline notes, the long version',
    'A notes app that needs the network loses the thought you had on the train.',
    'Transcription on the device',
    'The speech model runs on the phone, so nothing leaves it.',
  ]);
});
