import type { BrowserContext, Worker } from '@playwright/test';

// A Playwright target can exist before the extension has processed its first event.
// Use a real extension message to wake it before reading worker test hooks.
export async function wakeBackground(context: BrowserContext): Promise<Worker> {
  const matches = (worker: Worker) => worker.url().endsWith('/background.js');
  const current = () => context.serviceWorkers().filter(matches).at(-1);
  const worker = current() ?? await context.waitForEvent('serviceworker', matches);
  const page = await context.newPage();
  try {
    await page.goto(new URL('/manifest.json', worker.url()).href);
    await page.evaluate(async () => {
      await chrome.runtime.sendMessage({ cmd: 'fleet_account', method: 'account.status' });
    });
    return current() ?? worker;
  } finally {
    await page.close();
  }
}
