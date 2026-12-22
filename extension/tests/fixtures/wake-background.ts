import type { BrowserContext, Worker } from '@playwright/test';

// A Playwright target can exist before the extension has processed its first event.
// Use a real extension message to wake it before reading worker test hooks.
// Closing the selected wake page makes Chrome select a neighbour, which can be
// a job's inactive work tab; selecting that tab ends the job's ownership.
// Pass the tab that was selected before the wake to give the selection back.
export async function wakeBackground(context: BrowserContext, reselect?: number): Promise<Worker> {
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
    if (reselect !== undefined) await page.evaluate(id => chrome.tabs.update(id, { active: true }), reselect).catch(() => {});
    await page.close();
  }
}
