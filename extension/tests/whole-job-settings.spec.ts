import { chromium, expect, test, type BrowserContext, type Worker } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { browserBundle } from './fixtures/browserBundle';
import { CHECK_IN_ALARM, FakeFleet } from './fixtures/fake-reddit-fleet';
import { wakeBackground } from './fixtures/wake-background';

test.skip(process.env.RZN_WHOLE_JOB_DEMO === '1' || process.env.RZN_OFFLINE_FIXTURE === '1',
  'requires the ordinary extension bundle with the test bridge enabled');

test('production Account page keeps local and cloud choices independent', async ({}, testInfo) => {
  test.setTimeout(90_000);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rzn-source-settings-'));
  const fleet = new FakeFleet(false);
  const trace: { state: string; max_jobs: number; active_job_ids: string[] }[] = [];
  let context: BrowserContext | undefined;

  async function launch() {
    const headless = process.env.RZN_PW_HEADFUL !== '1';
    context = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
      headless,
      channel: process.env.RZN_PW_CHANNEL || (headless ? 'chromium' : undefined),
      env: { HOME: dir, CFFIXED_USER_HOME: dir, USERPROFILE: dir, PATH: process.env.PATH || '',
        XDG_CONFIG_HOME: path.join(dir, '.config'), XDG_CACHE_HOME: path.join(dir, '.cache'),
        XDG_DATA_HOME: path.join(dir, '.local/share') },
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        `--disable-extensions-except=${browserBundle}`, `--load-extension=${browserBundle}`,
        '--host-resolver-rules=EXCLUDE 127.0.0.1, MAP * ~NOTFOUND',
        '--no-proxy-server', '--disable-background-networking', '--disable-component-update',
      ],
    });
    const worker = await wakeBackground(context);
    expect(await worker.evaluate(() => ({
      alarm: typeof (globalThis as any).__rznFleet?.handleAlarm,
      demo: typeof (globalThis as any).__rznWholeJobInvocations,
    })), 'ordinary extension with the test bridge enabled').toEqual({ alarm: 'function', demo: 'undefined' });
    const page = await context.newPage();
    await page.goto(new URL('dashboard.html#account', worker.url()).href);
    return { worker, page, local: page.getByRole('checkbox', { name: 'Allow local workflows' }),
      cloudState: page.locator('[data-cloud-state]') };
  }

  async function checkIn(worker: Worker, state: string, capacity: number, localEnabled: boolean) {
    await expect.poll(() => worker.evaluate(() => (globalThis as any).__rznFleet.localEnabled())).toBe(localEnabled);
    const before = fleet.polls.length;
    await expect.poll(async () => {
      await worker.evaluate(name => (globalThis as any).__rznFleet.handleAlarm({ name }), CHECK_IN_ALARM);
      return fleet.polls.slice(before).at(-1)?.max_jobs;
    }, { timeout: 8_000, message: `loopback check-in while ${state}` }).toBe(capacity);
    const { max_jobs, active_job_ids } = fleet.polls.at(-1);
    expect(active_job_ids).toEqual([]);
    trace.push({ state, max_jobs, active_job_ids });
  }

  try {
    const serverUrl = await fleet.listen();
    let ui = await launch();
    const capture = async (name: string) => {
      const file = testInfo.outputPath(`${name}.png`);
      await ui.page.screenshot({ path: file, fullPage: true });
      await testInfo.attach(name, { path: file, contentType: 'image/png' });
    };

    await expect(ui.page.getByRole('button', { name: 'Sign in to RZN' })).toBeVisible();
    await expect(ui.local).toBeChecked();
    await expect(ui.page.getByRole('button', { name: 'Take workflows', exact: true })).toHaveCount(0);
    await capture('account-signed-out');

    // Seed only the enrollment created after sign-in. Source flags still start at their defaults.
    await ui.worker.evaluate(async server_url => {
      await chrome.storage.local.set({ rzn_fleet_account: {
        version: 'rzn.fleet.account', server_url,
        user_id: 'fixture-user', user_email: 'fixture@example.test',
        refresh_token: 'rt_test', access_token: 'at_test', access_expires_at: Date.now() + 3_600_000,
        device: { device_id: 'dev_fixture', device_token: 'fld_test', name: 'Fixture browser', poll_interval_seconds: 30 },
      } });
    }, serverUrl);
    await ui.page.reload();
    const take = () => ui.page.getByRole('button', { name: 'Take workflows', exact: true });
    const stop = () => ui.page.getByRole('button', { name: 'Stop taking workflows', exact: true });
    await expect(take()).toBeVisible();
    await expect(ui.cloudState).toHaveText('Cloud workflows are off');
    await expect(ui.local).toBeChecked();
    await checkIn(ui.worker, 'signed in, cloud off', 0, true);
    await capture('account-cloud-off');

    await ui.local.uncheck();
    await expect(take()).toBeVisible();
    await checkIn(ui.worker, 'both off', 0, false);
    await expect(ui.local).toBeEnabled();
    await take().click();
    await expect(ui.cloudState).toHaveText('Taking cloud workflows');
    await expect(ui.local).not.toBeChecked();
    await checkIn(ui.worker, 'cloud on, local off', 1, false);
    await capture('account-taking-workflows');

    await context!.close();
    context = undefined;
    ui = await launch();
    await expect(stop()).toBeVisible();
    await expect(ui.local).not.toBeChecked();
    await checkIn(ui.worker, 'cloud on, local off after browser restart', 1, false);

    await stop().click();
    await expect(take()).toBeVisible();
    await expect(ui.local).not.toBeChecked();
    await checkIn(ui.worker, 'cloud turned off, local still off', 0, false);
    await ui.local.check();
    await expect(ui.cloudState).toHaveText('Cloud workflows are off');
    await checkIn(ui.worker, 'local on, cloud still off', 0, true);
    expect(await ui.worker.evaluate(name => chrome.alarms.get(name), CHECK_IN_ALARM)).toMatchObject({ name: CHECK_IN_ALARM });

    await testInfo.attach('fleet-check-ins', { body: JSON.stringify(trace, null, 2), contentType: 'application/json' });
  } finally {
    try { await context?.close(); } finally {
      fleet.server.closeAllConnections();
      await new Promise<void>(resolve => fleet.server.close(() => resolve()));
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});
