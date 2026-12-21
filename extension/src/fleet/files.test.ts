import { describe, expect, it } from 'vitest';
import { openGrantedFiles, type LocalFileGrant, createFileStore, fileRef, parseFileRef } from './files';
import { memoryRoot } from './files_testkit';

const bytes = (n: number) => new Uint8Array(n).fill(7);

describe('file store', () => {
  it('keeps one folder per run and lists it from a fresh store (worker restart)', async () => {
    const { root } = memoryRoot();
    await createFileStore({ root }).put('run-1', 'shot.png', bytes(10));
    await createFileStore({ root }).put('run-2', 'other.png', bytes(5));
    const files = await createFileStore({ root }).list('run-1');
    expect(files.map(f => [f.ref, f.size])).toEqual([['opfs:run-1/shot.png', 10]]);
    expect(await createFileStore({ root }).list('nope')).toEqual([]);
  });

  it('reads a stored file back by reference', async () => {
    const { root } = memoryRoot();
    const store = createFileStore({ root });
    await store.put('r', 'a.png', bytes(3));
    expect((await store.read('opfs:r/a.png'))?.size).toBe(3);
    expect(await store.read('opfs:r/missing.png')).toBeNull();
    expect(await store.read('file:///etc/passwd')).toBeNull();
  });

  it('evicts oldest files first when the cap would be passed', async () => {
    const { root } = memoryRoot();
    const store = createFileStore({ root, capBytes: 25 });
    await store.put('old', 'a', bytes(10));
    await store.put('mid', 'b', bytes(10));
    const result = await store.put('new', 'c', bytes(10));
    expect(result.stored).toBe(true);
    expect(await store.list('old')).toEqual([]);
    expect((await store.list('mid')).length).toBe(1);
    expect(await store.totalBytes()).toBe(20);
  });

  it('does not fail when the store is full or refuses the write', async () => {
    const big = await createFileStore({ root: memoryRoot().root, capBytes: 5 }).put('r', 'x', bytes(10));
    expect(big).toMatchObject({ stored: false, ref: 'opfs:r/x' });
    const quota = await createFileStore({ root: memoryRoot({ failWrites: true }).root }).put('r', 'x', bytes(1));
    expect(quota).toMatchObject({ stored: false, reason: 'QuotaExceededError' });
    const none = await createFileStore({ root: async () => { throw new Error('no storage'); } }).put('r', 'x', bytes(1));
    expect(none).toMatchObject({ stored: false, reason: 'no storage' });
  });

  it('builds safe references', () => {
    expect(fileRef('a/b', '../x y.png')).toBe('opfs:a_b/__x_y.png');
    expect(parseFileRef('opfs:r/a.png')).toEqual({ runId: 'r', name: 'a.png' });
    expect(parseFileRef('opfs:r/../a')).toBeNull();
  });
});

it('keeps identical filenames separate across accounts, runs and screenshot grants', async () => {
  const first: LocalFileGrant = {recipient: 'account-a', grantId: 'one', runId: 'same', kind: 'export', expiresAt: 200};
  const {root} = memoryRoot();
  let now = 100;
  let live: LocalFileGrant | null = first;
  const open = (g: LocalFileGrant) => openGrantedFiles(g, async () => live, {root, now: () => now, capBytes: 32});
  const owner = await open(first);
  expect(await owner.save('private.txt', bytes(7))).toBe(true);
  expect(await owner.save('../private.txt', bytes(7))).toBe(false);
  for (const change of [{recipient: 'account-b'}, {grantId: 'two'}, {runId: 'other'}, {kind: 'screenshot' as const}]) {
    live = {...first, ...change};
    expect(await owner.read('private.txt')).toBeNull();
    expect(await owner.erase()).toBe(false);
    const another = await open(live);
    expect(await another.read('private.txt')).toBeNull();
    expect(await another.save('private.txt', bytes(50))).toBe(false);
    expect(await another.save('private.txt', bytes(9))).toBe(true);
    expect(await another.erase()).toBe(true);
  }
  live = null;
  expect(await owner.read('private.txt')).toBeNull();
  live = first;
  expect((await (await open(first)).read('private.txt'))?.size).toBe(7);
  expect(await owner.erase()).toBe(true);
  expect(await owner.read('private.txt')).toBeNull();
  expect(await owner.save('private.txt', bytes(7))).toBe(true);
  const second = {...first, grantId: 'other'};
  const other = await openGrantedFiles(second, async () => second, {root, now: () => now, capBytes: 32});
  expect(await Promise.all([owner.save('a', bytes(15)), other.save('b', bytes(15))])).toEqual([true, false]);
  now = first.expiresAt;
  expect(await owner.read('private.txt')).toBeNull();
  expect(await owner.save('private.txt', bytes(3))).toBe(false);
  live = second;
  expect(await owner.erase()).toBe(false);
  live = first;
  expect(await owner.erase()).toBe(true);
  now = 101;
  expect(await owner.read('private.txt')).toBeNull();
  expect(await other.save('b', bytes(32))).toBe(true);
});
