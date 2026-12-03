import { describe, expect, it } from 'vitest';
import { MemoryKeyValueStore } from './catalog';
import {
  MAX_JOB_WAIT_MS,
  SELF_RELOAD_KEY,
  catalogSiteKeys,
  catalogTabIds,
  createSelfReload,
  parseManifestVersion,
  siteKey,
} from './self_reload';

function harness(opts: { running?: string; disk?: string | null; busy?: boolean } = {}) {
  const h = {
    kv: new MemoryKeyValueStore(),
    t: 1_000_000,
    disk: opts.disk === undefined ? '2026.1203.1200.1' : opts.disk,
    busy: opts.busy ?? false,
    reloads: 0,
    interrupts: 0,
  };
  const selfReload = createSelfReload({
    kv: h.kv,
    runningVersion: opts.running ?? '2026.1203.1100.1',
    readDiskVersion: async () => h.disk,
    busy: async () => h.busy,
    interrupt: async () => {
      h.interrupts += 1;
    },
    reload: () => {
      h.reloads += 1;
    },
    now: () => h.t,
  });
  return { h, check: () => selfReload.check() };
}

describe('self reload', () => {
  it('reloads when the version on disk differs and the gate is free', async () => {
    const { h, check } = harness();
    expect(await check()).toBe('reload');
    expect(h.reloads).toBe(1);
    expect(await h.kv.get(SELF_RELOAD_KEY)).toEqual({ reloaded_for: '2026.1203.1200.1' });
  });

  it('does nothing when the versions match', async () => {
    const { h, check } = harness({ running: '1.2.3', disk: '1.2.3' });
    expect(await check()).toBe('same');
    expect(h.reloads).toBe(0);
  });

  it('does nothing when the manifest on disk cannot be read', async () => {
    const { h, check } = harness({ disk: null });
    expect(await check()).toBe('unreadable');
    expect(h.reloads).toBe(0);
  });

  it('never reloads twice for the same on-disk version', async () => {
    const { h, check } = harness();
    await check();
    // The reload did not take (the worker still runs the old version): no loop.
    expect(await check()).toBe('tried');
    expect(h.reloads).toBe(1);
    // A newer build is a new version: one more reload.
    h.disk = '2026.1203.1300.1';
    expect(await check()).toBe('reload');
    expect(h.reloads).toBe(2);
  });

  it('A2: no reload while a job runs; reload once it ends', async () => {
    const { h, check } = harness({ busy: true });
    expect(await check()).toBe('waiting');
    h.t += 60_000;
    expect(await check()).toBe('waiting');
    expect(h.reloads).toBe(0);
    h.busy = false;
    h.t += 1_000;
    expect(await check()).toBe('reload');
    expect(h.reloads).toBe(1);
    expect(h.interrupts).toBe(0);
  });

  it('A2: waits at most 10 minutes, then gives the job back and reloads', async () => {
    const { h, check } = harness({ busy: true });
    expect(await check()).toBe('waiting');
    h.t += MAX_JOB_WAIT_MS - 1;
    expect(await check()).toBe('waiting');
    h.t += 1;
    expect(await check()).toBe('forced');
    expect(h.interrupts).toBe(1);
    expect(h.reloads).toBe(1);
  });

  it('the wait survives a worker restart (kept in storage.local)', async () => {
    const first = harness({ busy: true });
    await first.check();
    const kv = first.h.kv;
    let reloads = 0;
    const restarted = createSelfReload({
      kv,
      runningVersion: '2026.1203.1100.1',
      readDiskVersion: async () => '2026.1203.1200.1',
      busy: async () => true,
      reload: () => {
        reloads += 1;
      },
      now: () => first.h.t + MAX_JOB_WAIT_MS,
    });
    expect(await restarted.check()).toBe('forced');
    expect(reloads).toBe(1);
  });

  it('runs one check at a time', async () => {
    const { h, check } = harness();
    const [a, b] = await Promise.all([check(), check()]);
    expect([a, b]).toEqual(['reload', 'reload']);
    expect(h.reloads).toBe(1);
  });

  it('reads only a whole, valid manifest version', () => {
    expect(parseManifestVersion('{"version":"2026.1203.1215.7"}')).toBe('2026.1203.1215.7');
    expect(parseManifestVersion('{"version":"2026.12')).toBeNull();
    expect(parseManifestVersion('{"version":"1.2.3.4.5"}')).toBeNull();
    expect(parseManifestVersion('{"name":"RZN"}')).toBeNull();
    expect(parseManifestVersion('')).toBeNull();
  });
});

describe('catalog sites', () => {
  it('keys hosts by their last two labels', () => {
    expect(siteKey('old.reddit.com')).toBe('reddit.com');
    expect(siteKey('WWW.LinkedIn.com.')).toBe('linkedin.com');
    expect(siteKey('127.0.0.1')).toBe('127.0.0.1');
    expect(siteKey('localhost')).toBe('localhost');
  });

  it('holds the top sites and the hosts of held workflows', () => {
    const keys = catalogSiteKeys([
      { side_effects: [{ scopes: ['news.ycombinator.com'] }], steps: [{ action: 'navigate', url: 'https://www.goodreads.com/search' }] },
      { steps: [{ url: '{{params.url}}' }] },
    ]);
    expect([...keys].sort()).toEqual(['goodreads.com', 'linkedin.com', 'reddit.com', 'x.com', 'ycombinator.com']);
  });

  it('picks the open tabs on a catalog site', () => {
    const keys = catalogSiteKeys([]);
    const tabs = [
      { id: 1, url: 'https://old.reddit.com/r/x' },
      { id: 2, url: 'https://example.org/' },
      { id: 3, url: 'chrome-extension://abc/dashboard.html' },
      { id: 4, url: 'https://x.com/home' },
      { url: 'https://www.linkedin.com/feed' },
    ];
    expect(catalogTabIds(tabs, keys)).toEqual([1, 4]);
  });
});
