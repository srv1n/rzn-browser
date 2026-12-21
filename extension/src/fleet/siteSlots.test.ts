import { afterEach, expect, it, vi } from 'vitest';
import { createSiteSlots, normalizeSiteKey } from './siteSlots';

afterEach(() => { vi.useRealTimers(); });

it('starts work independently across sites and preserves FIFO among aliases of each site', async () => {
  const slots = createSiteSlots();
  const order: string[] = [];
  const enter = (name: string, site: string) => slots.enqueue(site).then(slot => {
    if (slot) order.push(name);
    return slot!;
  });

  const a1 = await enter('a1', 'reddit');
  const a2 = enter('a2', 'https://old.reddit.com/r/rust');
  const a3 = enter('a3', ' www.reddit.com. ');
  const b1 = await enter('b1', 'https://uk.linkedin.com/feed/');
  const b2 = enter('b2', 'LINKEDIN');
  const c1 = await enter('c1', 'localhost:8080');
  expect(order).toEqual(['a1', 'b1', 'c1']);
  expect(a1.current()).toBe(true);
  expect(b1.current()).toBe(true);

  a1.release();
  b1.release();
  c1.release();
  expect(slots.tryAcquire('reddit')).toBeNull();
  (await a2).release();
  (await b2).release();
  (await a3).release();
  expect(order).toEqual(['a1', 'b1', 'c1', 'a2', 'b2', 'a3']);
  expect(slots.available()).toBe(true);
});

it('fences a hung owner after its deadline and never lets its stale release affect the next owner', async () => {
  let now = 10;
  const slots = createSiteSlots(() => now);
  const hung = slots.tryAcquire('reddit', 20)!;
  const queued = slots.enqueue('old.reddit.com');

  now = 21;
  expect(hung.current()).toBe(false);
  expect(hung.tryVisit('linkedin')).toBeNull();
  expect(slots.tryAcquire('reddit')).toBeNull();
  now = 19; // Seeing expiry once must fence permanently.
  expect(hung.current()).toBe(false);

  // Caller has now closed the old tab; completion of its work is not required.
  hung.release();
  const next = (await queued)!;
  hung.release();
  expect(next.current()).toBe(true);
  expect(slots.tryAcquire('reddit')).toBeNull();
  next.release();
  expect(slots.available('reddit')).toBe(true);
});

it('withdraws cancelled and expired waiters and fences an acquired waiter on abort', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100);
  const slots = createSiteSlots();
  const active = slots.tryAcquire('reddit')!;
  const cancelled = new AbortController();
  const aborted = slots.enqueue('www.reddit.com', { signal: cancelled.signal });
  const expired = slots.enqueue('reddit', { deadlineMs: 120 });
  const next = new AbortController();
  const remaining = slots.enqueue('reddit', { signal: next.signal });
  cancelled.abort();
  await expect(aborted).resolves.toBeNull();
  await vi.advanceTimersByTimeAsync(20);
  await expect(expired).resolves.toBeNull();

  active.release();
  const running = (await remaining)!;
  next.abort();
  expect(running.current()).toBe(false);
  expect(slots.available('reddit')).toBe(false);
  running.release();
  expect(slots.available('reddit')).toBe(true);
});

it('refuses opposing session navigation without waiting or losing either home slot', () => {
  const slots = createSiteSlots();
  const reddit = slots.tryAcquire('reddit')!;
  const linkedin = slots.tryAcquire('linkedin')!;
  expect(reddit.tryVisit('https://uk.linkedin.com/feed/')).toBeNull();
  expect(linkedin.tryVisit('https://old.reddit.com')).toBeNull();
  expect(reddit.current()).toBe(true);
  expect(linkedin.current()).toBe(true);
  reddit.release();
  linkedin.release();
});

it('holds the visited site until confirmed departure while continuing to hold the home site', async () => {
  const slots = createSiteSlots();
  const session = slots.tryAcquire('reddit')!;
  const toLinkedIn = session.tryVisit('www.linkedin.com')!;
  expect(toLinkedIn.current()).toBe(true);
  const job = slots.enqueue('linkedin');
  expect(toLinkedIn.commit('https://www.linkedin.com/feed/')).toBe(true);
  expect(session.destination).toBe('linkedin');
  expect(slots.available('linkedin')).toBe(false);
  expect(slots.available('reddit')).toBe(false);

  const toSite = session.tryVisit('https://example.test/')!;
  expect(toSite.commit('https://third-party.test/')).toBe(false);
  expect(slots.available('linkedin')).toBe(false);
  expect(slots.available('example.test')).toBe(false);
  // Confirmed there was no navigation; roll back the unused reservation.
  toSite.release();
  expect(slots.available('example.test')).toBe(true);

  const home = session.tryVisit('https://old.reddit.com/')!;
  expect(home.commit('https://www.reddit.com/')).toBe(true);
  const launched = (await job)!;
  toLinkedIn.release();
  expect(launched.current()).toBe(true);
  expect(session.destination).toBe('reddit');
  expect(slots.available('reddit')).toBe(false);
  session.release();
  launched.release();
  expect(slots.available()).toBe(true);
});

it('retains an in-flight destination on cancellation until the session is closed', () => {
  const slots = createSiteSlots();
  const session = slots.tryAcquire('reddit')!;
  const navigation = session.tryVisit('linkedin')!;
  session.fence();
  expect(navigation.commit()).toBe(false);
  navigation.release();
  expect(slots.available('linkedin')).toBe(false);
  session.release();
  expect(slots.available('linkedin')).toBe(true);
});

it('does not mistake lookalike domains, private suffixes or loopback hosts for a fleet site', () => {
  expect(normalizeSiteKey('https://reddit.com.example.test')).toBe('reddit.com.example.test');
  expect(normalizeSiteKey('https://www.tenant.github.io')).toBe('tenant.github.io');
  expect(normalizeSiteKey('https://www.example.co.uk')).toBe('example.co.uk');
  expect(normalizeSiteKey('http://[::1]:8080/')).toBe('[::1]');
  expect(normalizeSiteKey('http://127.0.0.1:8080/')).toBe('127.0.0.1');
  expect(normalizeSiteKey('javascript:alert(1)')).toBe('');
});
