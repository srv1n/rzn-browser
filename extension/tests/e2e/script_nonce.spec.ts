import { chromium, expect, test } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';
import { wakeBackground } from '../fixtures/wake-background';

const here = path.dirname(fileURLToPath(import.meta.url));

// x.com deletes its nonce scripts after boot; its policy has no 'unsafe-eval'.
test('script evaluation still works after the page deletes its nonce scripts', async () => {
  const extensionPath = path.resolve(here, '../../dist/chrome');
  const context = await chromium.launchPersistentContext('', {
    headless: process.env.RZN_PW_HEADFUL !== '1',
    ...(process.env.RZN_PW_EXECUTABLE ? { executablePath: process.env.RZN_PW_EXECUTABLE } : { channel: 'chromium' }),
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
  try {
    const url = 'https://nonce.example/';
    await context.route(url, route => route.fulfill({
      headers: { 'content-type': 'text/html', 'content-security-policy': "script-src 'nonce-n0nce'" },
      body: '<title>t</title><script nonce="n0nce">window.booted = 1; document.currentScript.remove();</script><p>x</p>',
    }));
    const worker = await wakeBackground(context);
    const page = await context.newPage();
    await page.goto(url);
    expect(await page.evaluate(() => [(window as any).booted, document.scripts.length])).toEqual([1, 0]);
    await page.bringToFront();
    await expect.poll(() => worker.evaluate(() => typeof (globalThis as any).__rznTestHandleBrokerMessage)).toBe('function');
    const reply = await worker.evaluate(() => (globalThis as any).__rznTestHandleBrokerMessage({
      cmd: 'execute_step', payload: { session_id: 'pw-nonce', use_current_tab: true,
        step: { type: 'execute_javascript', script: 'return document.title;' } },
    }));
    expect(reply).toMatchObject({ success: true, result: { result: 't', execution_backend: 'chrome_scripting_main_world' } });
  } finally {
    await context.close();
  }
});
