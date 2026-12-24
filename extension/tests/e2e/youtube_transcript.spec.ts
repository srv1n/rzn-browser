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
const response = (play: object = { status: 'OK' }, tracks = [track('en', 'asr')], details = true, lengthSeconds: string | undefined = '66') => ({
  playabilityStatus: play,
  ...(details ? { videoDetails: { videoId: ID, title: 'Sleep', author: 'Parenting Lab', channelId: 'UCabc', lengthSeconds, viewCount: '42', keywords: ['sleep'], shortDescription: 'About sleep' } } : {}),
  captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } },
  microformat: { playerMicroformatRenderer: { publishDate: '2026-01-02T06:00:00-08:00' } },
});
const chapters = { playerOverlays: { markersMap: [['Intro', 0], ['Night weaning', 60000]].map(([simpleText, timeRangeStartMillis]) => ({ chapterRenderer: { title: { simpleText }, timeRangeStartMillis } })) } };
const LINES = [['0:00', '0 seconds', 'Welcome back.'], ['0:07', '7 seconds', 'Today: sleep.'], ['1:01', '1 minute, 1 second', 'Start night weaning at six months.']];

/** A watch page: the description opens to the button, the button opens the panel, and its lines are filled later. */
const watch = (player: object, lines = LINES, late = 700, then = '') => `<div id="description-inline-expander"><button id="expand">more</button></div><div id="slot"></div><ytd-engagement-panel-section-list-renderer id="panel"></ytd-engagement-panel-section-list-renderer><script>
  window.ytInitialPlayerResponse = ${JSON.stringify(player)}; window.ytInitialData = ${JSON.stringify(chapters)};
  const lines = ${JSON.stringify(lines)}; let clicks = 0;
  document.querySelector('#expand').onclick = () => { if (++clicks < 2) return; // the first click comes before the page is ready
    document.querySelector('#slot').innerHTML = '<ytd-video-description-transcript-section-renderer><button>Show transcript</button></ytd-video-description-transcript-section-renderer>';
    document.querySelector('#slot button').onclick = () => { window.opened = true;
      document.querySelector('#panel').innerHTML = lines.map(([t, said]) => '<transcript-segment-view-model><div class="ytwTranscriptSegmentViewModelTimestamp">' + t + '</div><div class="ytwTranscriptSegmentViewModelTimestampA11yLabel">' + said + '</div><span role="text"></span></transcript-segment-view-model>').join('');
      setTimeout(() => document.querySelectorAll('#panel span').forEach((s, i) => { s.textContent = lines[i][2]; }), ${late}); ${then} }; };
</script>`;
const NO_BOT = { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' };
/** Page code that makes the player ask for a sign-in, as YouTube's own player reports it. */
const asks = (play: object) => `const p = document.createElement('div'); p.id = 'movie_player'; p.getPlayerResponse = () => (${JSON.stringify(response(play))}); document.body.append(p);`;
const texts = (out: any) => out.item?.blocks.map((b: any) => b.text);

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

test.describe.configure({ mode: 'parallel', timeout: 90000 });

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

test('a bot check stops the read though the page names the video and its captions', async () => {
  const out = await read(watch(response(NO_BOT)));
  expect(out.error).toContain('SITE_CHALLENGE: bot_check');
  expect(out.opened).toBe(false);
});

test('a bot check that comes after the first look stops the read', async () => {
  const before = await read(watch(response()).replace('if (++clicks < 2) return;', `if (++clicks < 2) return; ${asks(NO_BOT)}`));
  expect(before.error).toContain('SITE_CHALLENGE: bot_check');
  expect(before.opened).toBe(false);
  const [filled, none, screen] = await Promise.all([
    read(watch(response(), LINES, 700, asks(NO_BOT))),
    read(watch(response(), [], 0, `setTimeout(() => { ${asks(NO_BOT)} }, 3000);`)),
    read(watch(response(), LINES, 700, `document.body.insertAdjacentHTML('beforeend', '<yt-playability-error-supported-renderers>Anmelden <a href="https://accounts.google.com/ServiceLogin">Anmelden</a></yt-playability-error-supported-renderers>');`)),
  ]);
  for (const out of [filled, none, screen]) expect(out.error).toContain('SITE_CHALLENGE: bot_check');
});

test('a cookie choice laid over the watch page is reported, and a hidden one is not', async () => {
  const over = (style: string) => `<ytd-consent-bump-v2-lightbox><tp-yt-paper-dialog style="${style}">Before you continue</tp-yt-paper-dialog></ytd-consent-bump-v2-lightbox>` + watch(response());
  const [shown, hidden] = await Promise.all([read(over('display:block')), read(over('display:none'))]);
  expect(shown.error).toContain('consent_required');
  expect(shown.opened).toBe(false);
  expect(texts(hidden)).toHaveLength(3);
});

test('captions are listed but the panel shows no line: the run fails', async () => {
  expect((await read(watch(response(), []))).error).toContain('transcript_unread: no_lines');
});

test('captions are listed but the page has no transcript button: the run fails', async () => {
  expect((await read(watch(response()).replace('ytd-video-description-transcript-section-renderer><button', 'renamed-section><button'))).error).toContain('transcript_unread: no_transcript_panel');
});

test('lines filled one after another are all read', async () => {
  const fill = `lines.forEach((l, i) => setTimeout(() => { document.querySelectorAll('#panel span')[i].textContent = l[2]; }, 100 + i * 3000));`;
  expect(texts(await read(watch(response(), LINES, 60000, fill)))).toEqual(LINES.map((l) => l[2]));
});

test('a line that stays blank, or a panel still growing at the end, marks the item truncated', async () => {
  const grow = `let n = 100; setInterval(() => { const l = document.querySelector('#panel transcript-segment-view-model').cloneNode(true); l.firstChild.textContent = '1:' + String(n++ % 60).padStart(2, '0'); l.lastChild.textContent = 'more ' + n; document.querySelector('#panel').append(l); }, 300);`;
  const [blank, growing] = await Promise.all([read(watch(response(), [LINES[0], ['0:07', '7 seconds', ''], LINES[2]])), read(watch(response(), LINES, 0, grow))]);
  expect(texts(blank)).toEqual([LINES[0][2], LINES[2][2]]);
  expect(blank.item.truncated).toEqual({ reason: 'transcript_partial:blank_lines', returned_blocks: 2 });
  expect(growing.item.truncated.reason).toBe('transcript_partial:still_loading');
  expect(growing.item.truncated.returned_blocks).toBe(growing.item.blocks.length);
});

test('times past an hour are read, a second copy of the panel adds nothing, and a line said twice in a second stays', async () => {
  const long = [['59:58', '', 'Before the hour.'], ['1:00:05', '', 'No.'], ['1:00:05', '', 'No.']];
  const copy = `setTimeout(() => document.body.append(document.querySelector('#panel').cloneNode(true)), 800);`;
  const { item } = await read(watch(response(undefined, undefined, true, '3610'), long, 700, copy));
  expect(item.blocks.map((b: any) => [b.at.time.start_ms, b.text])).toEqual([[3598000, 'Before the hour.'], [3605000, 'No.'], [3605000, 'No.']]);
  expect(item).not.toHaveProperty('truncated');
});

test('filled lines that come in batches are all read, and a transcript that ends early is marked', async () => {
  const batch = `const all = [...document.querySelectorAll('#panel transcript-segment-view-model')]; all.forEach((l, i) => { l.querySelector('span').textContent = lines[i][2]; }); all.slice(1).forEach((l) => l.remove());`;
  const [batches, short, unknown] = await Promise.all([
    read(watch(response(), LINES, 60000, `${batch} setTimeout(() => document.querySelector('#panel').append(...all.slice(1)), 4000);`)),
    read(watch(response(), LINES.slice(0, 1), 0)),
    read(watch(response(undefined, undefined, true, ''), LINES, 0)),
  ]);
  expect(texts(batches)).toEqual(LINES.map((l) => l[2]));
  expect(batches.item).not.toHaveProperty('truncated');
  expect(short.item.truncated).toEqual({ reason: 'transcript_partial:ends_early', returned_blocks: 1 });
  expect(unknown.item.truncated).toEqual({ reason: 'transcript_partial:length_unknown', returned_blocks: 3 });
});

test('a panel gone right after its lines were read does not turn them into an empty transcript', async () => {
  // A second look in the same moment finds no line.
  const gone = `let looked = false; const all = Document.prototype.querySelectorAll; document.querySelectorAll = function (q) { if (!q.includes('transcript-segment')) return all.call(document, q); if (looked) return []; looked = true; setTimeout(() => { looked = false; }, 0); return all.call(document, q); };`;
  expect(texts(await read(watch(response(), LINES, 0, gone)))).toEqual(LINES.map((l) => l[2]));
});

test('a bot check that comes with the last look at the panel stops the read', async () => {
  // Asked only in the moment after a look at the lines, so only the check after the loop can see it.
  const last = `let now = false; ${asks(NO_BOT)} const ask = p.getPlayerResponse; p.getPlayerResponse = () => now ? ask() : null; const all = Document.prototype.querySelectorAll; document.querySelectorAll = function (q) { if (q.includes('transcript-segment')) { now = true; setTimeout(() => { now = false; }, 0); } return all.call(document, q); };`;
  expect((await read(watch(response(), LINES, 0, last))).error).toContain('SITE_CHALLENGE: bot_check');
});

test('an age check in another language or under its own status is not a bot check', async () => {
  const german = response({ status: 'LOGIN_REQUIRED', reason: 'Melde dich an, um dein Alter zu bestätigen', desktopLegacyAgeGateReason: 1 });
  expect((await read(watch(german))).error).toContain('auth wall: age_check');
  expect((await read(watch(response({ status: 'AGE_CHECK_REQUIRED', reason: 'x' })))).error).toContain('auth wall: age_check');
  expect((await read(watch(response({ status: 'CONTENT_CHECK_REQUIRED', reason: 'x' })))).error).toContain('auth wall: content_check');
});

test('a bot check in words this script does not know, on a video not marked family safe, is still a bot check', async () => {
  const asked = response({ status: 'LOGIN_REQUIRED', reason: 'Connectez-vous pour confirmer que vous êtes humain' }) as any;
  asked.microformat.playerMicroformatRenderer.isFamilySafe = false;
  expect((await read(watch(asked))).error).toContain('SITE_CHALLENGE: bot_check');
});
