import { expect, it, vi } from 'vitest';
import { FakeLibrary } from '../../tests/fixtures/fakeLibrary';
import { createLibrary, WAITING_FOR_SERVER, type Person } from './library';
import { BATCH, createQueue, MAX_BYTES, MAX_PAGES } from './queue';
import type { Item } from './item';
import { createSaver } from '.';
import { MemoryPageStore } from './store';

const SAM = '1b7c0f1e-0000-4000-8000-000000000001', ANA = '1b7c0f1e-0000-4000-8000-000000000002';
const MINUTE = 60_000;
const item = (n: number | string, text = `Text ${n}`): Item => ({ type: 'rzn.item/v2', key: `web:page:https://a.example/${n}`, kind: 'page', url: `https://a.example/${n}`,
  title: `Page ${n}`, author: { name: 'A' }, published_in: { name: 'A' }, blocks: [{ id: 'b0', kind: 'paragraph', text }] });
const at = (page: Item) => ({ page_url: page.url, title: 'Tab title' });

function setup(server = WAITING_FOR_SERVER) {
  const remote = new FakeLibrary();
  remote.users = new Map([['sam', SAM], ['ana', ANA]]);
  const world = { user: SAM as string | null, online: true, now: Date.UTC(2026, 11, 27), wake: undefined as number | null | undefined };
  const store = new MemoryPageStore(), ids = new Map<string, any>();
  const who = (): Person => ({ server_url: 'https://rzn.test', user_id: world.user! });
  let library!: ReturnType<typeof createLibrary>;
  const build = () => createQueue({
    store, now: () => world.now, person: async () => world.user ? who() : null, wakeAt: at => { world.wake = at; },
    library: library = createLibrary({ server, sleep: async () => {}, ids: { get: async p => ids.get(p.user_id), set: async (p, v) => { v ? ids.set(p.user_id, v) : ids.delete(p.user_id); } },
      call: async (person, method, path, body) => !world.online ? { status: 0 } : person.user_id !== world.user ? { status: 401 }
        : remote.handle(method, path, `Bearer ${person.user_id === SAM ? 'sam' : 'ana'}`, body) }),
  });
  const queue = build();
  const list = async (params = {}) => (await createSaver({ queue, library, person: async () => who(), isWorkTab: () => false, watch: async () => {}, now: () => world.now })
    .answer({ method: 'items.list', params })) as { success: boolean; result?: any };
  return { remote, world, store, who, build, queue, library, list, ids };
}

it('a press makes the library and is saved only once the server took it', async () => {
  const { remote, queue, who, store } = setup();
  let stateAtPush: string | undefined;
  remote.before = async path => { if (path.endsWith('/items')) stateAtPush = (await store.pages())[0].state; return undefined; };
  expect(await queue.press(who(), item(1), at(item(1)))).toMatchObject({ state: 'saved', title: 'Page 1', site: 'a.example', text: 'Text 1' });
  expect(stateAtPush).toBe('waiting');
  expect(await store.item((await store.pages())[0].id)).toBeUndefined();
  expect(remote.creates()[0].body).toEqual({ label: 'saved-pages-1b7c0f1e000040008000000000000001', title: 'Saved pages', idempotency_key: 'saved-pages-v1',
    embedding: 'local:unsloth/embeddinggemma-2-GGUF', dimension: 128, source: { pushed: { connector: 'web' } }, runners: { version: 1, job: { kind: 'self' } } });
});

it('two first saves at once make one library; two people have one each', async () => {
  const { remote, queue, who, world } = setup();
  await Promise.all([1, 2].map(n => queue.press(who(), item(n), at(item(n)))));
  expect(remote.creates()).toHaveLength(1);
  world.user = ANA;
  await queue.press(who(), item(1), at(item(1)));
  expect(remote.libraries.size).toBe(2);
  expect(remote.saved(ANA)).toHaveLength(1);
});

it('two worker lives that both make the library send the same body', async () => {
  const { remote, build, who } = setup();
  await Promise.all([build().press(who(), item(1), at(item(1))), build().press(who(), item(2), at(item(2)))]);
  expect(new Set(remote.creates().map(call => JSON.stringify(call.body))).size).toBe(1);
  expect(remote.libraries.size).toBe(1);
});

it('a library still being made is not "saved"', async () => {
  const { remote, queue, who } = setup();
  remote.before = path => path === '/api/indexes' ? { status: 202, data: { index_id: 'ix', surface_id: 's', state: 'building' } } : undefined;
  expect(await queue.press(who(), item(1), at(item(1)))).toMatchObject({ state: 'waiting', why: 'later' });
  expect(remote.pushes()).toEqual([]);
});

it('offline: kept, and sent once by a new worker life when the connection is back', async () => {
  const { remote, queue, build, who, world } = setup();
  world.online = false;
  expect(await queue.press(who(), item(1), at(item(1)))).toMatchObject({ state: 'waiting', why: 'offline', next_try: world.now + MINUTE / 2 });
  world.online = true;
  const next = build();
  await next.run();
  expect(remote.calls).toEqual([]);
  await next.run(true); await next.run(true);
  expect(remote.pushes()).toHaveLength(1);
  expect((await next.pages(who()))[0].state).toBe('saved');
});

it('a server in trouble: a pressed page is tried each 30 s for three minutes, then after 1, 5, 15, 60 minutes, then every hour', async () => {
  const { remote, queue, who, world } = setup();
  for (const status of [500, 408, 429, 403]) {
    remote.before = () => ({ status });
    expect(await queue.press(who(), item(status), at(item(status)))).toMatchObject({ state: 'waiting', why: 'later' });
  }
  const waits: number[] = [];
  for (let i = 0; i < 12; i++) { const [page] = await queue.pages(who()); waits.push((page.next_try - world.now) / MINUTE); world.now = page.next_try; await queue.run(); }
  expect(waits).toEqual([.5, .5, .5, .5, .5, .5, 1, 5, 15, 60, 60, 60]);
  remote.before = undefined; await queue.run(true);
  expect((await queue.pages(who())).every(page => page.state === 'saved')).toBe(true);
  expect(world.wake).toBeNull();
});

it('a server in trouble: pages of the switch after 1, 5, 15, 60 minutes; never two tries within 30 s, however many pages wait', async () => {
  const { remote, queue, who, world } = setup();
  world.online = false;
  await queue.add(who(), Array.from({ length: 60 }, (_, n) => item(n)), at);
  await queue.press(who(), item('pressed'), at(item('pressed')));
  world.online = true; remote.before = () => ({ status: 502 });
  const tries: number[] = [], until = world.now + 10 * MINUTE;
  while (world.wake! < until) {
    world.now = Math.max(world.now, world.wake!);
    const before = remote.calls.length; await queue.run();
    if (remote.calls.length > before) tries.push(world.now);
    expect(remote.calls.length - before).toBeLessThanOrEqual(1);
  }
  expect(tries.length).toBeGreaterThan(5);
  expect(tries.slice(1).every((at, i) => at - tries[i] >= MINUTE / 2)).toBe(true);
  const one = setup(); one.remote.before = () => ({ status: 502 });
  await one.queue.add(one.who(), [item(1)], at);
  const waits: number[] = [];
  for (let i = 0; i < 5; i++) { one.world.now = one.world.wake!; await one.queue.run(); waits.push((one.world.wake! - one.world.now) / MINUTE); }
  expect(waits).toEqual([1, 5, 15, 60, 60]);
});

it('the server works again: a save, a search or a removal lets the waiting pages go at once', async () => {
  for (const act of ['save', 'search', 'remove'] as const) {
    const { remote, queue, library, who, world } = setup();
    await queue.press(who(), item('old'), at(item('old')));
    remote.before = () => ({ status: 502 });
    await queue.press(who(), item(1), at(item(1)));
    for (let i = 0; i < 8; i++) { world.now = world.wake!; await queue.run(); }
    expect(world.wake! - world.now).toBe(15 * MINUTE);
    world.now += MINUTE; remote.before = undefined;
    if (act === 'save') await queue.press(who(), item(2), at(item(2)));
    else if (act === 'search') await library.search(who(), 'text');
    else await queue.remove(who(), item('old').key);
    await vi.waitFor(async () => expect((await queue.pages(who())).find(page => page.key === item(1).key), act).toMatchObject({ state: 'saved' }));
  }
});

it('searches that work do not hurry a push that fails: 30 s between tries', async () => {
  const { remote, queue, library, who, world } = setup();
  await queue.press(who(), item('old'), at(item('old')));
  remote.before = path => path.endsWith('/items') ? { status: 502 } : undefined;
  await queue.press(who(), item(1), at(item(1)));
  const before = remote.pushes().length;
  for (let i = 0; i < 5; i++) { await library.search(who(), 'text'); world.now += 1_000; }
  await new Promise(done => setTimeout(done, 20));
  expect(remote.pushes()).toHaveLength(before);
});

it('a search shows the address the server sends, each page once, two pages of one title apart, and no removed page', async () => {
  const { remote, queue, who, list } = setup();
  const same = (n: number): Item => ({ ...item(n), title: 'Tomatoes' });
  for (const n of [1, 2]) await queue.press(who(), same(n), at(same(n)));
  for (const n of [3, 4]) remote.libraries.get(SAM)!.items.set(item(n).key, same(n)); // saved in another browser
  expect((await list({ query: 'tomatoes' })).result.items.map((i: any) => [i.url, i.site, i.fixed ?? false]))
    .toEqual([1, 2, 3, 4].map(n => [`https://a.example/${n}`, 'a.example', n > 2]));
  await queue.remove(who(), same(1).key);
  remote.libraries.get(SAM)!.items.set(same(1).key, same(1)); // still found until the next publish
  expect((await list({ query: 'tomatoes' })).result.items.map((i: any) => i.url)).toEqual([2, 3, 4].map(n => `https://a.example/${n}`));
});

it('before the first publish a search shows the pages kept here, and says when new pages are not found yet', async () => {
  const { remote, queue, who, world, list } = setup();
  await queue.press(who(), item(1), at(item(1)));
  remote.published = false;
  expect(await list({ query: 'page' })).toMatchObject({ success: true, result: { items: [{ title: 'Page 1' }] } });
  expect(await list({ query: 'bicycle' })).toEqual({ success: true, result: { items: [], note: 'soon' } });
  remote.published = true;
  expect((await list({ query: 'bicycle' })).result).toEqual({ items: [], note: 'soon' });
  world.now += 5 * MINUTE;
  expect((await list({ query: 'bicycle' })).result).toEqual({ items: [] });
  await queue.remove(who(), item(1).key); remote.published = false;
  expect((await list({ query: 'bicycle' })).result).toEqual({ items: [] });
});

it('looking never makes a library; without copies a known library can still be searched', async () => {
  const { remote, queue, who, store, list } = setup();
  expect((await list()).result).toEqual({ items: [] });
  await list({ query: 'page' });
  expect(remote.calls).toEqual([]);
  await queue.press(who(), item(1), at(item(1)));
  await store.delete((await store.pages()).map(page => page.id));
  expect((await list()).result).toEqual({ items: [], note: 'search' });
  expect((await list({ query: 'page' })).result.items).toMatchObject([{ title: 'Page 1' }]);
});

it('a search the server answers with 401 is asked once, and makes nothing', async () => {
  const { remote, ids, list } = setup();
  ids.set(SAM, { index_id: 'ix_other', surface_id: 'lib_other' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect((await list({ query: 'page' })).success).toBe(false);
  expect(remote.calls.map(call => [call.path, call.status])).toEqual([['/api/search', 401]]);
});

it('a library that is gone is made again, once', async () => {
  const { remote, queue, who } = setup();
  await queue.press(who(), item(1), at(item(1)));
  remote.libraries.clear();
  expect(await queue.press(who(), item(2), at(item(2)))).toMatchObject({ state: 'saved' });
  expect(remote.creates()).toHaveLength(2);
  remote.before = path => path.endsWith('/items') ? { status: 404 } : undefined;
  expect(await queue.press(who(), item(3), at(item(3)))).toMatchObject({ state: 'waiting' });
  expect(remote.creates()).toHaveLength(3);
});

it('one bad page in 25: 24 are saved, 1 is set aside', async () => {
  const { remote, queue, who } = setup();
  const items = Array.from({ length: BATCH }, (_, n) => item(n));
  remote.refuse.add(items[17].key);
  await queue.add(who(), items, at);
  expect(remote.saved(SAM)).toHaveLength(24);
  const pages = await queue.pages(who());
  expect(pages.filter(page => page.state !== 'saved').map(page => [page.key, page.state])).toEqual([[items[17].key, 'set_aside']]);
});

it('the switch waits for 25 pages or a minute, and skips an unchanged page', async () => {
  const { remote, queue, who, world } = setup();
  await queue.add(who(), [item(1), item(2)], at);
  expect(remote.calls).toEqual([]);
  expect(world.wake).toBe(world.now + MINUTE);
  world.now += MINUTE; await queue.run();
  expect(remote.pushes().map(call => call.body.items.length)).toEqual([2]);
  await queue.add(who(), [{ ...item(1), counts: { likes: 5 } }, item(2, 'New text')], at);
  world.now += MINUTE; await queue.run();
  expect(remote.pushes().map(call => call.body.items.map((i: Item) => i.key))).toEqual([[item(1).key, item(2).key], [item(2).key]]);
});

it('when 200 pages or 50 MB wait, a new page is refused and nothing is lost', async () => {
  const { queue, who, world, remote } = setup();
  world.online = false;
  await queue.add(who(), Array.from({ length: MAX_PAGES }, (_, n) => item(n)), at);
  expect(await queue.press(who(), item('one more'.replace(/ /g, '-')), at(item(0)))).toBe('full');
  expect(await queue.press(who(), item(5, 'newer'), at(item(5)))).toMatchObject({ state: 'waiting' });
  world.online = true; await queue.run(true);
  expect(remote.saved(SAM)).toHaveLength(MAX_PAGES);
  const big = setup(); big.world.online = false;
  expect(await big.queue.press(big.who(), item(1, 'x'.repeat(MAX_BYTES / 2)), at(item(1)))).toMatchObject({ state: 'waiting' });
  expect(await big.queue.press(big.who(), item(2, 'x'.repeat(MAX_BYTES / 2)), at(item(2)))).toBe('full');
});

it('sign-out: nothing is sent, the copies go, unsent pages stay for that person for 30 days', async () => {
  const { remote, queue, who, world, store } = setup();
  const sam = who();
  await queue.press(sam, item(1), at(item(1)));
  world.online = false; await queue.press(sam, item(2), at(item(2))); world.online = true;
  world.user = null; await queue.tidy(); expect(await queue.pages(sam)).toHaveLength(2); // the session only ended
  await queue.tidy(true); await queue.run(true);
  expect((await store.pages()).map(page => page.key)).toEqual([item(2).key]);
  world.user = ANA; await queue.tidy(); await queue.run(true);
  expect(await queue.pages(who())).toEqual([]);
  expect(remote.pushes()).toHaveLength(1);
  world.user = SAM; await queue.run(true);
  expect(remote.saved(SAM)).toHaveLength(2);
  world.online = false; await queue.press(sam, item(3), at(item(3)));
  world.user = ANA; world.now += 31 * 24 * 60 * MINUTE; await queue.tidy();
  expect((await store.pages()).some(page => page.key === item(3).key)).toBe(false);
});

it('removed: stays removed for the switch; a press sends the flag, and never says saved without it', async () => {
  const today = setup();
  await today.queue.press(today.who(), item(1), at(item(1)));
  expect(await today.queue.remove(today.who(), item(1).key)).toBe(true);
  await today.queue.add(today.who(), [item(1, 'changed')], at); await today.queue.run(true);
  expect(today.remote.saved(SAM)).toEqual([]);
  expect(await today.queue.press(today.who(), item(1), at(item(1)))).toMatchObject({ state: 'waiting', why: 'later' });
  expect(today.remote.pushes()).toHaveLength(1);

  const later = setup({ ...WAITING_FOR_SERVER, saveAgain: 'save_again' });
  Object.assign(later.remote, { saveAgain: 'save_again', namesRemoved: true });
  await later.queue.press(later.who(), item(1), at(item(1)));
  await later.queue.remove(later.who(), item(1).key);
  expect(await later.queue.press(later.who(), item(1), at(item(1)))).toMatchObject({ state: 'saved' });
  expect(later.remote.pushes().slice(-1)[0].body.save_again).toBe(true);
  // Removed in another browser: this one learns it from the answer.
  later.remote.libraries.get(SAM)!.removed.add(item(2).key);
  await later.queue.add(later.who(), [item(2)], at); await later.queue.run(true);
  expect(later.remote.pushes().slice(-1)[0].body).not.toHaveProperty('save_again');
  expect((await later.queue.pages(later.who())).find(page => page.key === item(2).key)).toMatchObject({ state: 'removed', title: '' });
});

it('a page the server does not take out stays', async () => {
  const { remote, queue, who } = setup();
  await queue.press(who(), item(1), at(item(1)));
  remote.before = () => ({ status: 503 });
  expect(await queue.remove(who(), item(1).key)).toBe(false);
  expect((await queue.pages(who()))[0].state).toBe('saved');
});

it('a part of a thread is saved with its mark; more of it takes its place, less does not', async () => {
  const { remote, queue, build, who, world } = setup();
  remote.takesPartial = true;
  const read = (blocks: number, whole = false): Item => ({ ...item(1), blocks: Array.from({ length: blocks }, (_, n) => ({ id: `b${n}`, kind: 'comment', text: `Comment ${n}` })),
    ...(whole ? {} : { truncated: { reason: 'more_comments_not_fetched', returned_blocks: blocks } }) });
  const press = (page: Item) => queue.press(who(), page, at(page));
  world.online = false;
  expect(await press(read(2))).toMatchObject({ state: 'waiting', partial: true });
  world.online = true; await build().run(true);
  expect((await queue.pages(who()))[0]).toMatchObject({ state: 'saved', partial: true });
  expect(remote.saved(SAM)).toEqual([read(2)]);
  expect(await press(read(3))).toMatchObject({ state: 'saved', partial: true });
  expect(await press(read(1))).toMatchObject({ state: 'saved', partial: true });
  expect(remote.saved(SAM)).toEqual([read(3)]);
  await queue.add(who(), [read(4, true)], at); await queue.run(true);
  expect(await press(read(3))).toMatchObject({ state: 'saved', blocks: 4 });
  expect((await queue.pages(who()))[0]).not.toHaveProperty('partial');
  expect(remote.saved(SAM)).toEqual([read(4, true)]);
});

it('a server that takes no part of a page: set aside, never saved', async () => {
  const { queue, who } = setup();
  const part = { ...item(1), truncated: { reason: 'text_collapsed', returned_blocks: 1 } };
  expect(await queue.press(who(), part, at(part))).toMatchObject({ state: 'set_aside' });
});

it('pages the server refused do not fill the waiting list; each is tried once more a day, alone; the oldest go first', async () => {
  const { remote, queue, who, world } = setup();
  const DAY = 24 * 60 * MINUTE;
  for (let n = 0; n < MAX_PAGES; n++) remote.refuse.add(item(n).key);
  await queue.add(who(), Array.from({ length: MAX_PAGES }, (_, n) => item(n)), at);
  world.now += MINUTE; await queue.run(true);
  expect((await queue.pages(who())).filter(page => page.state === 'set_aside')).toHaveLength(MAX_PAGES);
  expect(await queue.press(who(), item('new'), at(item('new')))).toMatchObject({ state: 'saved' });

  const before = remote.pushes().length;
  await queue.run(true);
  expect(remote.pushes()).toHaveLength(before); // not before its day, also when the browser is back online
  remote.refuse.delete(item(3).key);
  world.now += DAY; await queue.run();
  const daily = remote.pushes().slice(before);
  expect(daily).toHaveLength(MAX_PAGES);
  expect(daily.every(call => call.body.items.length === 1)).toBe(true);
  expect((await queue.pages(who())).find(page => page.key === item(3).key)).toMatchObject({ state: 'saved' });
  await queue.run(true);
  expect(remote.pushes()).toHaveLength(before + MAX_PAGES);

  for (const n of ['x', 'y']) { remote.refuse.add(item(n).key); await queue.press(who(), item(n), at(item(n))); }
  const apart = (await queue.pages(who())).filter(page => page.state === 'set_aside').map(page => page.key);
  expect(apart).toHaveLength(MAX_PAGES);
  expect(apart).toEqual(expect.arrayContaining([item('x').key, item('y').key]));
});

it('tells a page the browser could not write down from one too many', async () => {
  const { queue, who, world, store } = setup();
  world.online = false; vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await queue.add(who(), Array.from({ length: MAX_PAGES }, (_, n) => item(n)), at)).toBe('kept');
  expect(await queue.add(who(), [item('more')], at)).toBe('full');
  vi.spyOn(store, 'put').mockRejectedValue(new DOMException('The quota has been exceeded.', 'QuotaExceededError'));
  expect(await queue.add(who(), [item(1, 'newer')], at)).toBe('no_space');
  await expect(queue.press(who(), item(1, 'newer'), at(item(1)))).rejects.toThrow('quota');
});

it('says when no more pages can wait', async () => {
  const { queue, who, world } = setup();
  world.online = false;
  await queue.add(who(), Array.from({ length: MAX_PAGES - 1 }, (_, n) => item(n)), at);
  expect(await queue.isFull(who())).toBe(false);
  await queue.add(who(), [item('last')], at);
  expect(await queue.isFull(who())).toBe(true);
});

it('a removed page keeps nothing but its key and a hash of its address', async () => {
  const { queue, who } = setup();
  await queue.press(who(), item(1), at(item(1)));
  await queue.remove(who(), item(1).key);
  const [left] = await queue.pages(who());
  expect(left).toMatchObject({ state: 'removed', url: '', page_url: '', title: '', text: '', url_hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
});
