import { expect, it, vi } from 'vitest';
import { FakeLibrary } from '../../tests/fixtures/fakeLibrary';
import { createLibrary, type Person } from './library';
import { BATCH, createQueue, MAX_BYTES, MAX_PAGES, nextAct } from './queue';
import type { Item } from './item';
import { createSaver } from '.';
import { MemoryPageStore } from './store';

const SAM = '1b7c0f1e-0000-4000-8000-000000000001', ANA = '1b7c0f1e-0000-4000-8000-000000000002';
const MINUTE = 60_000;
const item = (n: number | string, text = `Text ${n}`): Item => ({ type: 'rzn.item/v2', key: `web:page:https://a.example/${n}`, kind: 'page', url: `https://a.example/${n}`,
  title: `Page ${n}`, author: { name: 'A' }, published_in: { name: 'A' }, blocks: [{ id: 'b0', kind: 'paragraph', text }] });
const at = (page: Item) => ({ page_url: page.url, title: 'Tab title' });

/** One browser. With another one's `remote`: a second browser of the same people. */
function setup(remote = new FakeLibrary()) {
  remote.users = new Map([['sam', SAM], ['ana', ANA]]);
  const world = { user: SAM as string | null, online: true, now: Date.UTC(2026, 11, 27), wake: undefined as number | null | undefined };
  const store = new MemoryPageStore(), ids = new Map<string, any>();
  const who = (): Person => ({ server_url: 'https://rzn.test', user_id: world.user! });
  let library!: ReturnType<typeof createLibrary>;
  const build = () => createQueue({
    store, now: () => world.now, person: async () => world.user ? who() : null, wakeAt: at => { world.wake = at; },
    library: library = createLibrary({ sleep: async () => {}, ids: { get: async p => ids.get(p.user_id), set: async (p, v) => { v ? ids.set(p.user_id, v) : ids.delete(p.user_id); } },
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

it('a search shows what the server sends, each page once, two pages of one title apart, and no removed page', async () => {
  const { remote, queue, who, list, world } = setup(), other = setup(remote);
  const same = (n: number): Item => ({ ...item(n), title: 'Tomatoes' });
  for (const n of [1, 2]) await queue.press(who(), same(n), at(same(n)));
  const part = { ...same(3), truncated: { reason: 'text_collapsed', returned_blocks: 1 } };
  await other.queue.press(who(), part, at(part));
  const row = remote.libraries.get(SAM)!.items.get(item(3).key)!;
  expect((await list({ query: 'tomatoes' })).result.items).toMatchObject([{ id: item(1).key }, { id: item(2).key },
    { id: item(3).key, title: 'Tomatoes', url: 'https://a.example/3', site: 'a.example', text: 'Text 3', saved_at: row.saved_at, partial: true }]);
  await other.queue.remove(who(), item(2).key);
  world.now += 11 * MINUTE; // the copy kept here is no proof that it is still saved
  expect((await list({ query: 'tomatoes' })).result.items.map((i: any) => i.id)).toEqual([item(1).key, item(3).key]);
  await queue.remove(who(), item(3).key); // through the key of the result
  expect(remote.saved(SAM).map(saved => saved.key)).toEqual([item(1).key]);
  remote.libraries.get(SAM)!.removed.clear(); // a search can lag behind a removal
  expect((await list({ query: 'tomatoes' })).result.items.map((i: any) => i.id)).not.toContain(item(3).key);
});

it('a page saved just now and removed in another browser: no search shows it, before and after the first publish', async () => {
  const { remote, queue, who, list } = setup();
  for (const n of [1, 2]) await queue.press(who(), item(n), at(item(n)));
  const other = setup(remote);
  await other.queue.remove(who(), item(1).key);
  for (const published of [false, true]) {
    remote.published = published;
    expect((await list({ query: 'page' })).result.items.map((one: any) => one.title)).toEqual(['Page 2']);
  }
  // Not found by the search yet, and still on the list: shown.
  remote.before = path => path === '/api/search' ? { status: 200, data: { results: [], next_cursor: null } } : undefined;
  expect((await list({ query: 'page' })).result.items.map((one: any) => one.title)).toEqual(['Page 2']);
});

it('before the first publish a search shows the pages kept here, and says when new pages are not found yet', async () => {
  const { remote, queue, who, world, list } = setup();
  await queue.press(who(), item(1), at(item(1)));
  remote.published = false; world.now += 11 * MINUTE;
  expect(await list({ query: 'page' })).toMatchObject({ success: true, result: { items: [{ title: 'Page 1' }] } });
  expect(await list({ query: 'bicycle' })).toEqual({ success: true, result: { items: [], note: 'soon' } });
  remote.published = true;
  expect((await list({ query: 'bicycle' })).result).toEqual({ items: [] });
  await queue.press(who(), item(2), at(item(2)));
  expect((await list({ query: 'bicycle' })).result).toEqual({ items: [], note: 'soon' });
});

it('a new browser finds the library by looking, never makes one, and remembers it for that person', async () => {
  const { remote, queue, who, list, ids } = setup(), fresh = setup(remote);
  for (const params of [{}, { query: 'page' }]) expect((await list(params)).result).toMatchObject({ items: [] });
  expect(remote.calls.map(call => `${call.method} ${call.path}`)).toEqual(['GET /api/indexes', 'GET /api/indexes']);
  expect(ids.size).toBe(0);
  await queue.press(who(), item(1), at(item(1)));
  const creates = remote.creates().length;
  expect((await fresh.list()).result).toMatchObject({ items: [{ id: item(1).key, title: 'Page 1', url: item(1).url, site: 'a.example' }], next: null });
  expect((await fresh.list({ query: 'page' })).result.items).toMatchObject([{ title: 'Page 1' }]);
  expect(await fresh.queue.remove(who(), item(1).key)).toBe(true);
  expect(remote.saved(SAM)).toEqual([]);
  expect(remote.creates()).toHaveLength(creates);
  expect(remote.calls.filter(call => call.method === 'GET' && call.path === '/api/indexes')).toHaveLength(3); // once more for the fresh browser
  fresh.world.user = ANA;
  expect((await fresh.list()).result.items).toEqual([]);
  expect([...fresh.ids.keys()]).toEqual([SAM]);
});

it('kept ids the server does not know are looked up once more; a server that does not say is asked again later', async () => {
  const { remote, queue, who, list, ids, world } = setup();
  await queue.press(who(), item(1), at(item(1)));
  const right = ids.get(SAM);
  for (const params of [{}, { query: 'page' }]) {
    ids.set(SAM, { index_id: 'ix_old', surface_id: 'lib_old' });
    const before = remote.calls.length;
    expect((await list(params)).result.items).toMatchObject([{ title: 'Page 1' }]);
    expect(remote.calls.length - before).toBe(3);
    expect(ids.get(SAM)).toEqual(right);
  }
  ids.set(SAM, { index_id: 'ix_old', surface_id: 'lib_old' });
  expect(await queue.remove(who(), item(1).key)).toBe(true);
  expect(remote.saved(SAM)).toEqual([]);
  remote.libraries.clear(); world.now += 11 * MINUTE;
  expect((await list()).result).toEqual({ items: [], next: null });
  expect(remote.creates()).toHaveLength(1);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  remote.before = () => ({ status: 200, data: { indexes: [] } }); // not what this server says: no claim that there is none
  expect((await list()).success).toBe(false);
});

it('the list is the server\'s, newest first and in parts, with the pages on their way on top, each once', async () => {
  const { remote, queue, who, list, world } = setup(), other = setup(remote);
  for (let n = 0; n < 130; n += BATCH) await other.queue.add(who(), Array.from({ length: BATCH }, (_, i) => item(n + i)), at);
  await queue.press(who(), item(149), at(item(149)));
  const first = (await list()).result;
  expect(first.items).toHaveLength(100); expect(first.items[0]).toMatchObject({ id: item(149).key, text: 'Text 149' });
  remote.before = path => path.endsWith('/items') ? { status: 502 } : undefined;
  await queue.press(who(), item('new'), at(item('new'))); await queue.press(who(), item(149, 'newer'), at(item(149)));
  const now = (await list()).result;
  expect(now.items.slice(0, 2)).toMatchObject([{ id: item('new').key, waiting: true }, { id: item(149).key }]);
  expect(now.items[1]).not.toHaveProperty('waiting');
  const rest = (await list({ next: now.next })).result;
  expect(rest.next).toBeNull();
  const all = [...now.items, ...rest.items].map((i: any) => i.id);
  expect(all).toHaveLength(151); expect(new Set(all).size).toBe(151);
  // Removed in the other browser: the copy kept here does not bring it back.
  remote.before = undefined; world.now += MINUTE; await queue.run(true);
  await other.queue.remove(who(), item(149).key);
  expect((await list()).result.items.map((i: any) => i.id)).not.toContain(item(149).key);
});

it('the server can not be reached: the pages kept here, said so; with none it is an error, not an empty list', async () => {
  const { remote, queue, who, list, world } = setup();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  world.online = false;
  expect(await list()).toMatchObject({ success: false });
  world.online = true;
  await queue.press(who(), item(1), at(item(1))); await queue.press(who(), item(2), at(item(2)));
  await queue.remove(who(), item(1).key);
  remote.before = () => ({ status: 503 });
  expect((await list()).result).toMatchObject({ items: [{ id: item(2).key }], next: null, note: 'here' });
  expect((await list({ query: 'page' })).result).toMatchObject({ items: [{ id: item(2).key }], note: 'here' });
  expect((await list({ next: '00000000000000000001-x' })).success).toBe(false);
});

it('someone else signs in while the list is read: they do not get it', async () => {
  const { remote, queue, who, world, store, library } = setup();
  await queue.press(who(), item(1), at(item(1)));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const saver = createSaver({ queue, library, person: async () => who(), isWorkTab: () => false, watch: async () => {} });
  for (const params of [{}, { query: 'page' }]) for (const status of [200, 503]) {
    world.user = SAM;
    remote.before = path => { if (path.includes('saved_pages') || path === '/api/search') { world.user = ANA; if (status !== 200) return { status }; } return undefined; };
    expect(await saver.answer({ method: 'items.list', params })).toMatchObject({ success: false });
  }
  expect(await store.pages()).toHaveLength(1);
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
  remote.bad.add(items[17].key);
  await queue.add(who(), items, at);
  expect(remote.saved(SAM)).toHaveLength(24);
  expect(remote.pushes()).toHaveLength(1);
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

it('removed: stays removed for the switch, quietly; a press saves it again', async () => {
  const { remote, queue, who, build } = setup(), other = setup(remote);
  await queue.press(who(), item(1), at(item(1)));
  expect(remote.pushes()[0].body).toMatchObject({ save_again: true, allow_truncated: true });
  expect(await queue.remove(who(), item(1).key)).toBe(true);
  await queue.add(who(), [item(1, 'changed')], at); await queue.run(true);
  expect(remote.pushes()).toHaveLength(1);
  // Removed in another browser: this one learns it from the answer.
  await other.queue.add(who(), [item(1)], at); await other.queue.run(true);
  expect(remote.pushes()[1].body).not.toHaveProperty('save_again'); expect(remote.pushes()[1].body.allow_truncated).toBe(true);
  expect(await other.queue.pages(who())).toMatchObject([{ state: 'removed', title: '', url: '' }]);
  expect(remote.saved(SAM)).toEqual([]);
  expect(await build().press(who(), item(1), at(item(1)))).toMatchObject({ state: 'saved' });
  expect(remote.saved(SAM)).toHaveLength(1);
});

it('pages of a press and of the switch go in separate pushes', async () => {
  const { remote, queue, who, world } = setup();
  world.online = false;
  await queue.add(who(), [item(1), item(2)], at); await queue.press(who(), item(3), at(item(3)));
  world.online = true; await queue.run(true);
  expect(remote.pushes().map(call => [call.body.save_again, call.body.items.map((i: Item) => i.title)])).toEqual([[true, ['Page 3']], [undefined, ['Page 1', 'Page 2']]]);
});

it('the last act wins: remove then save, save then remove, also while the server is slow or the page is still being read', async () => {
  const slow = () => { let open!: () => void; const gate = new Promise<undefined>(done => { open = () => done(undefined); }); return { gate, open }; };
  for (const order of ['remove, save', 'save, remove', 'save, remove, save', 'remove behind a send, save'] as const) {
    const { remote, queue, who } = setup();
    await queue.press(who(), item(1), at(item(1)));
    const { gate, open } = slow(); remote.before = () => gate;
    const acts = order === 'remove behind a send, save' ? [queue.press(who(), item(2), at(item(2))), queue.run(true)] : [];
    for (const act of order.replace('remove behind a send', 'remove').split(', ')) {
      acts.push(act === 'save' ? queue.press(who(), item(1, 'again'), at(item(1))) as any : queue.remove(who(), item(1).key) as any);
      await new Promise(done => setTimeout(done, 5));
    }
    open(); await Promise.all(acts);
    const stays = order.endsWith('save');
    expect(remote.saved(SAM).some(saved => saved.key === item(1).key), order).toBe(stays);
    expect((await queue.pages(who())).find(page => page.key === item(1).key)?.state, order).toBe(stays ? 'saved' : 'removed');
  }
  // Pressed first, and removed while the page was still being read.
  const { remote, queue, who } = setup();
  await queue.press(who(), item(1), at(item(1)));
  const pressed = nextAct();
  await queue.remove(who(), item(1).key);
  expect(await queue.press(who(), item(1), at(item(1)), pressed)).toMatchObject({ state: 'removed' });
  expect(remote.saved(SAM)).toEqual([]);
});

it('a full list: never saved, not tried again by itself, and tried once there is room', async () => {
  const { remote, queue, who, world } = setup();
  const state = async (n: number) => (await queue.pages(who())).find(page => page.key === item(n).key);
  remote.limit = 2;
  for (const n of [1, 2]) await queue.press(who(), item(n), at(item(n)));
  expect(await queue.press(who(), item(3), at(item(3)))).toMatchObject({ state: 'set_aside', why: 'limit' });
  expect(await queue.press(who(), item(1, 'newer'), at(item(1)))).toMatchObject({ state: 'saved' }); // a page of the list can still change
  await queue.add(who(), [item(4)], at); world.now += MINUTE; await queue.run();
  expect(await state(4)).toMatchObject({ state: 'set_aside', why: 'limit' });
  const before = remote.pushes().length;
  for (let day = 0; day < 5; day++) { world.now += 24 * 60 * MINUTE; await queue.run(true); }
  expect(remote.pushes()).toHaveLength(before);
  await queue.remove(who(), item(2).key);
  await vi.waitFor(async () => expect(await state(3)).toMatchObject({ state: 'saved' }));
  await vi.waitFor(async () => expect(await state(4)).toMatchObject({ state: 'set_aside', why: 'limit' }));
});

it('no library for this person: one try a day, said as such, and everything goes once there is one', async () => {
  const { remote, queue, who, world } = setup();
  let refuse = true, tries = 0;
  remote.before = (path: string) => { if (path !== '/api/indexes' || !refuse) return undefined; tries++; return { status: 422, data: { code: 'preflight_failed' } }; };
  await queue.add(who(), [item(2), item(3)], at);
  expect(await queue.press(who(), item(1), at(item(1)))).toMatchObject({ state: 'waiting', why: 'account' });
  expect((await queue.pages(who())).map(page => page.why)).toEqual(['account', 'account', 'account']);
  expect(tries).toBe(1);
  for (let minute = 0; minute < 23 * 60; minute += 10) { world.now += 10 * MINUTE; await queue.run(); }
  expect(tries).toBe(1);
  world.now += 60 * MINUTE; await queue.run();
  expect(tries).toBe(2);
  refuse = false;
  expect(await queue.press(who(), item(1), at(item(1)))).toMatchObject({ state: 'saved' });
  world.now += MINUTE; await queue.run();
  expect(remote.saved(SAM)).toHaveLength(3);
});

it('not allowed, a fault, or a reason nobody knows yet: never saved', async () => {
  const { remote, queue, who } = setup();
  remote.notAllowed.add(item(1).key); remote.bad.add(item(2).key);
  const answers = [];
  for (const n of [1, 2]) answers.push(await queue.press(who(), item(n), at(item(n))));
  remote.before = path => path.endsWith('/items') ? { status: 202, data: { documents: [], not_taken: [{ key: item(3).key, reason: 'a_new_reason' }] } } : undefined;
  answers.push(await queue.press(who(), item(3), at(item(3))));
  expect(answers.map((page: any) => [page.state, page.why])).toEqual([['set_aside', 'not_allowed'], ['set_aside', undefined], ['set_aside', undefined]]);
  remote.before = path => path.endsWith('/items') ? { status: 202, data: {} } : undefined; // no word about what was taken
  expect(await queue.press(who(), item(4), at(item(4)))).toMatchObject({ state: 'waiting', why: 'later' });
});

it('half an emoji in one page makes the server refuse the whole push: the others are saved', async () => {
  const { remote, queue, who } = setup();
  await queue.add(who(), Array.from({ length: BATCH }, (_, n) => item(n, n === 7 ? 'cut \ud83d' : 'whole 🚆')), at);
  expect(remote.saved(SAM)).toHaveLength(BATCH - 1);
  expect((await queue.pages(who())).filter(page => page.state === 'set_aside').map(page => page.key)).toEqual([item(7).key]);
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
  expect((await press(read(3)) as any).partial).toBeUndefined();
  expect((await queue.pages(who()))[0].state).toBe('saved');
  expect(remote.saved(SAM)).toEqual([read(4, true)]);
});

it('a part never replaces a whole page of another browser: it counts as saved, and not as a part', async () => {
  const { remote, queue, who } = setup(), other = setup(remote);
  const whole = item(1), part = { ...item(1, 'Less'), truncated: { reason: 'text_collapsed', returned_blocks: 1 } };
  await other.queue.press(who(), whole, at(whole));
  const saved = await queue.press(who(), part, at(part)) as any;
  expect(saved.state).toBe('saved'); expect(saved.partial).toBeUndefined();
  expect(remote.saved(SAM)).toEqual([whole]);
  // Taken out over there: what is kept here is no proof, so a press asks the server again.
  await other.queue.remove(who(), whole.key);
  expect(await queue.press(who(), part, at(part))).toMatchObject({ state: 'saved', partial: true });
  expect(remote.saved(SAM)).toEqual([part]);
});

it('the switch saves a part too, and leaves a copy that holds more alone', async () => {
  const { remote, queue, who, world } = setup();
  const part = { ...item(1), truncated: { reason: 'text_collapsed', returned_blocks: 1 } };
  await queue.add(who(), [part], at); world.now += MINUTE; await queue.run();
  expect(await queue.pages(who())).toMatchObject([{ state: 'saved', partial: true }]);
  await queue.press(who(), item(1), at(item(1)));
  await queue.add(who(), [{ ...part, title: 'Changed' }], at); await queue.run(true);
  expect(remote.saved(SAM)).toEqual([item(1)]); expect(remote.pushes()).toHaveLength(2);
});

it('pages the server refused do not fill the waiting list; each is tried once more a day, alone; the oldest go first', async () => {
  const { remote, queue, who, world } = setup();
  const DAY = 24 * 60 * MINUTE;
  for (let n = 0; n < MAX_PAGES; n++) remote.bad.add(item(n).key);
  await queue.add(who(), Array.from({ length: MAX_PAGES }, (_, n) => item(n)), at);
  world.now += MINUTE; await queue.run(true);
  expect((await queue.pages(who())).filter(page => page.state === 'set_aside')).toHaveLength(MAX_PAGES);
  expect(await queue.press(who(), item('new'), at(item('new')))).toMatchObject({ state: 'saved' });

  const before = remote.pushes().length;
  await queue.run(true);
  expect(remote.pushes()).toHaveLength(before); // not before its day, also when the browser is back online
  remote.bad.delete(item(3).key);
  world.now += DAY; await queue.run();
  const daily = remote.pushes().slice(before);
  expect(daily).toHaveLength(MAX_PAGES);
  expect(daily.every(call => call.body.items.length === 1)).toBe(true);
  expect((await queue.pages(who())).find(page => page.key === item(3).key)).toMatchObject({ state: 'saved' });
  await queue.run(true);
  expect(remote.pushes()).toHaveLength(before + MAX_PAGES);

  for (const n of ['x', 'y']) { remote.bad.add(item(n).key); await queue.press(who(), item(n), at(item(n))); }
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

it('a removed page keeps nothing but its key', async () => {
  const { queue, who } = setup();
  await queue.press(who(), item(1), at(item(1)));
  await queue.remove(who(), item(1).key);
  const [left] = await queue.pages(who());
  expect(left).toMatchObject({ state: 'removed', url: '', page_url: '', title: '', text: '', hash: '' });
});
