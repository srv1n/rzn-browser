import { describe, expect, it, vi } from 'vitest';
import { MemoryKeyValueStore } from './catalog';
import { NOTIFY_EVERY_MS, NOTIFY_ON_KEY, createNotifier, UPDATE_NOTICE_STORE_KEY } from './notify';

function make(create: (id: string, o: any) => unknown = () => undefined) {
  const kv = new MemoryKeyValueStore();
  const clock = { t: 5_000_000 };
  const shown: Array<{ id: string; title: string; message: string }> = [];
  const opened: string[] = [];
  const log = vi.fn();
  const notifier = createNotifier({
    kv, now: () => clock.t, log,
    create: (id, o) => { shown.push({ id, ...o }); return create(id, o); },
    getURL: (p) => `chrome-extension://ext/${p}`,
    openTab: (u) => opened.push(u),
  });
  return { kv, clock, shown, opened, log, notifier };
}

describe('A1: each reason shows one notification that opens the right page', () => {
  it('logged out: the site login page', async () => {
    const { notifier, shown, opened } = make();
    expect(await notifier.loggedOut('x')).toBe(true);
    expect(shown[0]).toMatchObject({ id: 'rzn-needs:logged_out:x', title: 'Log back in to X' });
    await notifier.clicked(shown[0].id);
    expect(opened).toEqual(['https://x.com/i/flow/login']);
  });

  it('a different account: the Account page', async () => {
    const { notifier, shown, opened } = make();
    await notifier.differentAccount('reddit');
    expect(shown[0].title).toBe('Confirm which Reddit account RZN should use');
    await notifier.clicked(shown[0].id);
    expect(opened).toEqual(['chrome-extension://ext/dashboard.html#account']);
  });

  it('signed out of RZN or device removed: the Account page', async () => {
    const { notifier, shown, opened } = make();
    await notifier.signedOut('This browser was removed from your RZN account.');
    expect(shown[0]).toMatchObject({ id: 'rzn-needs:signed_out:', message: 'This browser was removed from your RZN account.' });
    await notifier.clicked(shown[0].id);
    expect(opened).toEqual(['chrome-extension://ext/dashboard.html#account']);
  });

  it('three failed jobs in a row: the Runs page for that site', async () => {
    const { notifier, shown, opened } = make();
    for (let i = 0; i < 3; i++) await notifier.jobResult('linkedin/profile', 'failed');
    expect(shown).toHaveLength(1);
    expect(shown[0].id).toBe('rzn-needs:failed_in_a_row:linkedin');
    await notifier.clicked(shown[0].id);
    expect(opened).toEqual(['chrome-extension://ext/dashboard.html#runs?site=linkedin']);
  });

  it('below the minimum version: the download link, else the Account page', async () => {
    const { notifier, shown, opened, kv } = make();
    await kv.set(UPDATE_NOTICE_STORE_KEY, { updateNeeded: true, downloadUrl: 'https://get.rzn.ai/ext.zip' });
    await notifier.updateNeeded('0.2.0');
    expect(shown[0].message).toContain('0.2.0');
    await notifier.clicked(shown[0].id);
    await kv.set(UPDATE_NOTICE_STORE_KEY, { updateNeeded: true, downloadUrl: 'javascript:alert(1)' });
    await notifier.clicked(shown[0].id);
    expect(opened).toEqual(['https://get.rzn.ai/ext.zip', 'chrome-extension://ext/dashboard.html#account']);
  });

  it('a release this browser cannot install: "Update RZN" opens the join page, once a day', async () => {
    const { notifier, shown, opened } = make();
    expect(await notifier.updateManual('2026.1204.1.1')).toBe(true);
    expect(await notifier.updateManual('2026.1204.1.1')).toBe(false);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ id: 'rzn-needs:update_manual:', title: 'Update RZN' });
    await notifier.clicked(shown[0].id);
    expect(opened).toEqual(['https://app.rzn.ai/join']);
  });

  it('ignores a notification that is not its own', async () => {
    const { notifier, opened } = make();
    expect(await notifier.clicked('other:1')).toBe(false);
    expect(opened).toEqual([]);
  });
});

describe('A2: the same reason and site notifies at most once a day', () => {
  it('a repeat within a day is silent, another site or a day later is not', async () => {
    const { notifier, shown, clock } = make();
    expect(await notifier.loggedOut('x')).toBe(true);
    expect(await notifier.loggedOut('x')).toBe(false);
    expect(await notifier.loggedOut('reddit')).toBe(true);
    expect(await notifier.differentAccount('x')).toBe(true);
    clock.t += NOTIFY_EVERY_MS - 1;
    expect(await notifier.loggedOut('x')).toBe(false);
    clock.t += 1;
    expect(await notifier.loggedOut('x')).toBe(true);
    expect(shown).toHaveLength(4);
  });

  it('a browser closed for days shows one notification for a reason it saw many times', async () => {
    const { notifier, shown } = make();
    for (let i = 0; i < 10; i++) await notifier.signedOut();
    expect(shown).toHaveLength(1);
  });
});

describe('A3: the switch off stops all notifications', () => {
  it('is on by default, off shows nothing and does not use up the day, on again shows', async () => {
    const { notifier, shown, kv } = make();
    expect(await notifier.enabled()).toBe(true);
    await notifier.setEnabled(false);
    expect(await kv.get(NOTIFY_ON_KEY)).toBe(false);
    expect(await notifier.loggedOut('x')).toBe(false);
    expect(await notifier.differentAccount('x')).toBe(false);
    expect(await notifier.signedOut()).toBe(false);
    expect(await notifier.updateNeeded('1')).toBe(false);
    for (let i = 0; i < 3; i++) await notifier.jobResult('x/p', 'failed');
    expect(shown).toEqual([]);
    await notifier.setEnabled(true);
    expect(await notifier.loggedOut('x')).toBe(true);
  });
});

describe('A4: a single failed run does not notify; three in a row on one site do', () => {
  it('counts per site, a success resets, and a cancelled or interrupted job counts for nothing', async () => {
    const { notifier, shown } = make();
    await notifier.jobResult('x/a', 'failed');
    await notifier.jobResult('x/a', 'failed');
    await notifier.jobResult('reddit/a', 'failed');
    await notifier.jobResult('x/a', 'cancelled');
    await notifier.jobResult('x/a', 'aborted');
    expect(shown).toEqual([]);
    await notifier.jobResult('x/a', 'succeeded');
    await notifier.jobResult('x/b', 'failed');
    await notifier.jobResult('x/b', 'timed_out');
    expect(shown).toEqual([]);
    await notifier.jobResult('x/b', 'failed');
    expect(shown.map((s) => s.id)).toEqual(['rzn-needs:failed_in_a_row:x']);
  });
});

describe('failure cases', () => {
  it('a throwing create is logged once and nothing else breaks', async () => {
    const { notifier, log } = make(() => { throw new Error('no permission'); });
    expect(await notifier.loggedOut('x')).toBe(false);
    expect(await notifier.loggedOut('reddit')).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
  });
});
