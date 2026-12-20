// Live public listings through the extension's own runner (BAC-T-0004), in throwaway signed-out
// profiles: web/links on a blog and web/page on the first post it lists, and one reddit/listing
// page. One load each; keep it gentle. Needs `bun run build:dev`. Writes each run result to <out dir>.
//
//   RZN_PW_EXECUTABLE=<Chromium> node tests/e2e/live/listing_public.mjs <out dir> <blog url> <link pattern>
import { chromium } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [out, blog, pattern] = process.argv.slice(2);
const extension = new URL('../../../dist/chrome', import.meta.url).pathname;
const workflow = (file) => JSON.parse(fs.readFileSync(new URL(`../../../../workflows/${file}`, import.meta.url), 'utf8'));
fs.mkdirSync(out, { recursive: true });

async function withProfile(use) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzn-live-'));
  const context = await chromium.launchPersistentContext(dir, {
    headless: true, executablePath: process.env.RZN_PW_EXECUTABLE || undefined,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
    for (let i = 0; i < 50 && !(await worker.evaluate(() => !!globalThis.__rznRunner)); i++) await new Promise((r) => setTimeout(r, 100));
    const run = async (name, file, params) => {
      const reply = await worker.evaluate((m) => globalThis.__rznRunner.run(m), { manifest: workflow(file), params });
      const result = reply.result || reply;
      fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify(result, null, 1));
      const page = result.output || {};
      console.log(name, JSON.stringify({ status: result.status, class: result.failure_summary?.error_class, type: page.type, stop_reason: page.stop_reason,
        items: page.items?.length, next_cursor: page.next_cursor, account: page.account, error: page.error ?? result.error, key: page.key ?? page.items?.[0]?.key, published_at: page.published_at, blocks: page.blocks?.length }));
      return result;
    };
    await use(context, run);
  } finally {
    await context.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const outcomes = await Promise.allSettled([
  withProfile(async (context, run) => {
    // A run closes the tab it read, so each read gets its own.
    const open = async (url) => { const page = await context.newPage(); await page.goto(url, { waitUntil: 'load', timeout: 60_000 }); await page.bringToFront(); };
    // A browser that just started can drop a run while its extension settles: that is `transient`,
    // and another read is the answer to it.
    const read = async (name, file, url) => {
      for (let attempt = 1; ; attempt++) {
        await open(url);
        const result = await run(name, file, { url });
        if (result.status === 'succeeded' || attempt === 3) return result;
      }
    };
    const listed = await read('web_links', 'web/web_links.json', blog);
    const entry = listed.output.items.find((item) => new RegExp(pattern).test(item.url));
    if (!entry) throw new Error('no listed entry matches ' + pattern);
    const item = await read('web_page', 'web/web_page.json', entry.url);
    console.log('resolved', entry.key === item.output?.key, entry.key);
  }),
  process.env.SKIP_REDDIT ? null : withProfile((_context, run) => run('reddit_listing', 'reddit/reddit-listing.json', { subreddit: 'rust', limit: 5, sort: 'top', time: 'week' })),
]);
for (const failed of outcomes.filter((o) => o.status === 'rejected')) { console.error(failed.reason); process.exitCode = 1; }
