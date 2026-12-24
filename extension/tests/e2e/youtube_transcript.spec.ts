// youtube/transcript's own script on small pages served at YouTube's URL in a headless Chromium: no
// extension and no network.
//
//   bun x playwright test tests/e2e/youtube_transcript.spec.ts
import { chromium, test, expect, type Browser } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const youtube = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../workflows/youtube');
const steps = JSON.parse(fs.readFileSync(path.join(youtube, 'youtube-transcript.json'), 'utf8')).steps;
const ID = 'abcdefghij1';
let browser: Browser;
test.beforeAll(async () => {
  browser = await chromium.launch(process.env.RZN_PW_EXECUTABLE ? { executablePath: process.env.RZN_PW_EXECUTABLE } : { channel: 'chromium' });
});
test.afterAll(() => browser?.close());

const track = (languageCode: string, kind?: string) => ({ languageCode, kind, baseUrl: 'https://www.youtube.com/api/timedtext?v=' + ID });
const response = (play: object = { status: 'OK' }, tracks = [track('en', 'asr')], details = true) => ({
  playabilityStatus: play,
  ...(details ? { videoDetails: { videoId: ID, title: 'Sleep', author: 'Parenting Lab', channelId: 'UCabc', lengthSeconds: '120', viewCount: '42', keywords: ['sleep'], shortDescription: 'About sleep' } } : {}),
  captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
  microformat: { playerMicroformatRenderer: { publishDate: '2026-01-02T06:00:00-08:00' } },
});
const chapters = { playerOverlays: { markersMap: [['Intro', 0], ['Night weaning', 60000]].map(([simpleText, timeRangeStartMillis]) => ({ chapterRenderer: { title: { simpleText }, timeRangeStartMillis } })) } };
const LINES = [['0:00', '0 seconds', 'Welcome back.'], ['0:07', '7 seconds', 'Today: sleep.'], ['1:01', '1 minute, 1 second', 'Start night weaning at six months.']];

/** A watch page: the description opens to the button, the button opens the panel, and its lines are filled later. */
const watch = (player: object, lines = LINES, late = 700) => `<div id="description-inline-expander"><button id="expand">more</button></div><div id="slot"></div><div id="panel"></div><script>
  window.ytInitialPlayerResponse = ${JSON.stringify(player)}; window.ytInitialData = ${JSON.stringify(chapters)};
  const lines = ${JSON.stringify(lines)}; let clicks = 0;
  document.querySelector('#expand').onclick = () => { if (++clicks < 2) return; // the first click comes before the page is ready
    document.querySelector('#slot').innerHTML = '<ytd-video-description-transcript-section-renderer><button>Show transcript</button></ytd-video-description-transcript-section-renderer>';
    document.querySelector('#slot button').onclick = () => { window.opened = true;
      document.querySelector('#panel').innerHTML = lines.map(([t, said]) => '<transcript-segment-view-model><div class="ytwTranscriptSegmentViewModelTimestamp">' + t + '</div><div class="ytwTranscriptSegmentViewModelTimestampA11yLabel">' + said + '</div><span role="text"></span></transcript-segment-view-model>').join('');
      setTimeout(() => document.querySelectorAll('#panel span').forEach((s, i) => { s.textContent = lines[i][2]; }), ${late}); }; };
</script>`;

async function read(html: string, id = ID, url = 'https://www.youtube.com/watch?v=' + ID): Promise<any> {
  const page = await browser.newPage();
  try {
    await page.route('**/*', (route) => route.request().url() === url
      ? route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: `<!doctype html><body>${html}</body>` })
      : route.fulfill({ status: 404, body: '' }));
    await page.goto(url);
    return await page.evaluate(async ([body, arg]) => {
      const F = Object.getPrototypeOf(async function () {}).constructor;
      try { return { item: await new F('arg0', body)(arg), opened: !!(window as any).opened }; } catch (e) { return { error: String(e), opened: !!(window as any).opened }; }
    }, [steps.at(-1).action.inputs.script, id]);
  } finally { await page.close(); }
}

test.describe.configure({ mode: 'parallel' });

test('a video with its transcript is the shipped sample item', async () => {
  const { item } = await read(watch(response()));
  expect(item).toEqual(JSON.parse(fs.readFileSync(path.join(youtube, 'samples/youtube-transcript.sample.json'), 'utf8')).output);
});

test('several caption languages: the item names none', async () => {
  const { item } = await read(watch(response(undefined, [track('en'), track('es', 'asr')])));
  expect(item.blocks).toHaveLength(3);
  expect(item.fields).not.toHaveProperty('language');
  expect(item.fields).not.toHaveProperty('captions');
});

test('no captions, and a panel whose lines stay empty: an item marked truncated', async () => {
  const [none, empty] = await Promise.all([read(watch(response(undefined, []))), read(watch(response(), [['0:00', '0 seconds', '']]))]);
  expect(none.item).toMatchObject({ key: 'youtube:video:' + ID, blocks: [], truncated: { reason: 'transcript_unavailable:transcripts_disabled', returned_blocks: 0 } });
  expect(none.opened).toBe(false);
  expect(empty.item).toMatchObject({ blocks: [], truncated: { reason: 'transcript_unavailable:empty_transcript' } });
});

test('a bot check stops the read, in any language, though the panel would answer', async () => {
  for (const reason of ['Sign in to confirm you’re not a bot', 'Melde dich an, um zu bestätigen, dass du kein Bot bist']) {
    const out = await read(watch(response({ status: 'LOGIN_REQUIRED', reason }, [], false)));
    expect(out.error).toContain('SITE_CHALLENGE: bot_check');
    expect(out.opened).toBe(false);
  }
  expect((await read('', ID, 'https://www.youtube.com/sorry/index')).error).toContain('SITE_CHALLENGE: bot_check');
});

test('an age check, a private video, an unavailable one and a wrong id each say so', async () => {
  expect((await read(watch(response({ status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age', desktopLegacyAgeGateReason: 1 })))).error).toContain('auth wall: age_check');
  expect((await read(watch(response({ status: 'LOGIN_REQUIRED', messages: ['This is a private video.'] }, [], false)))).error).toContain('auth wall: private_video');
  expect((await read(watch(response({ status: 'ERROR', reason: 'Video unavailable' }, [], false)))).error).toContain('video_unavailable: ERROR: Video unavailable');
  expect((await read('', 'https://youtu.be/x')).error).toContain('video_id must be the 11 characters');
});
