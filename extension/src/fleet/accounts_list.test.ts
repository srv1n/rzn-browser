import { describe, expect, it, vi } from 'vitest';
import { MemoryKeyValueStore } from './catalog';
import { ADDED_KEY, BusyError, NoWhoamiError, RECHECK_EVERY_MS, createAccountsList, type AddedAccount } from './accounts_list';

function make(answer: () => string | null | Error = () => 'Alice', extra: Partial<Parameters<typeof createAccountsList>[0]> = {}) {
  const kv = new MemoryKeyValueStore();
  const clock = { t: 1_000_000 };
  const ran: string[] = [];
  const list = createAccountsList({
    kv, now: () => clock.t,
    runWhoami: async (site) => {
      ran.push(site);
      const a = answer();
      if (a instanceof Error) throw a;
      return a;
    },
    ...extra,
  });
  return { kv, clock, ran, list };
}

describe('A1: nothing is read until the person asks', () => {
  it('a fresh list reports nothing and a refresh reads no site', async () => {
    const { list, ran, clock } = make();
    expect(await list.list()).toEqual([]);
    clock.t += 10 * RECHECK_EVERY_MS;
    await list.refresh(false);
    expect(ran).toEqual([]);
  });

  it('the re-check reads only added, checked accounts: never a typed one', async () => {
    const { list, ran, clock } = make();
    await list.add('reddit', 'u/Bob', 'typed');
    clock.t += 2 * RECHECK_EVERY_MS;
    await list.refresh(false);
    expect(ran).toEqual([]);
    await list.add('x', '@Alice', 'checked');
    clock.t += 2 * RECHECK_EVERY_MS;
    await list.refresh(false);
    expect(ran).toEqual(['x']);
  });

  it('a busy browser skips the re-check, and a busy gate is tried again, not postponed a day', async () => {
    let answer: string | Error = new BusyError();
    const { list, ran, clock } = make(() => answer);
    await list.add('x', 'alice', 'checked');
    clock.t += 2 * RECHECK_EVERY_MS;
    await list.refresh(true);
    expect(ran).toEqual([]);
    await list.refresh(false);
    answer = 'alice';
    await list.refresh(false);
    expect(ran).toEqual(['x', 'x']);
  });

  it('a failing read waits a day before the next try', async () => {
    const { list, ran, clock } = make(() => new Error('timed out'));
    await list.add('x', 'alice', 'checked');
    clock.t += 2 * RECHECK_EVERY_MS;
    await list.refresh(false);
    await list.refresh(false);
    expect(ran).toEqual(['x']);
    clock.t += RECHECK_EVERY_MS;
    await list.refresh(false);
    expect(ran).toEqual(['x', 'x']);
  });
});

describe('A2: Check reads one site once', () => {
  it('answers signed in with the handle, and stores nothing', async () => {
    const { list, ran, kv } = make(() => '@Alice');
    expect(await list.check('x')).toEqual({ result: 'signed_in', handle: 'alice' });
    expect(ran).toEqual(['x']);
    expect(await kv.get(ADDED_KEY)).toBeUndefined();
  });

  it('answers not signed in with the login page', async () => {
    const { list } = make(() => null);
    expect(await list.check('reddit')).toEqual({ result: 'not_signed_in', login_url: 'https://www.reddit.com/login' });
  });

  it('says busy, unsupported or error without queueing', async () => {
    expect(await make(() => new BusyError()).list.check('x')).toEqual({ result: 'busy' });
    expect(await make(() => new NoWhoamiError('bing')).list.check('bing')).toEqual({ result: 'unsupported' });
    expect(await make(() => new Error('boom')).list.check('x')).toEqual({ result: 'error', message: 'boom' });
    const { list, ran } = make();
    expect(await list.check('x/../y')).toEqual({ result: 'unsupported' });
    expect(ran).toEqual([]);
  });
});

describe('A3 and A4: adding and removing', () => {
  it('stores a checked and a typed account and reports both, as the server expects', async () => {
    const { list, clock } = make();
    expect(await list.add('x', '@Alice', 'checked')).toBe(true);
    expect(await list.add('bing', 'Me', 'typed')).toBe(true);
    expect(await list.add('bing', 'a b', 'typed')).toBe(false);
    expect(await list.list()).toEqual([
      { system: 'x', account: 'alice', source: 'whoami', checked_at_ms: clock.t },
      { system: 'bing', account: 'me', source: 'typed', checked_at_ms: clock.t },
    ]);
  });

  it('removing an account drops it from the next report', async () => {
    const { list } = make();
    await list.add('x', 'alice', 'checked');
    await list.add('reddit', 'bob', 'typed');
    await list.remove('x');
    expect((await list.list()).map((a) => a.system)).toEqual(['reddit']);
  });

  it('sign-out of RZN clears nothing: the list is its own key', async () => {
    const { list, kv } = make();
    await list.add('x', 'alice', 'checked');
    const again = createAccountsList({ kv, runWhoami: async () => null });
    expect((await again.added()).map((a: AddedAccount) => a.handle)).toEqual(['alice']);
  });
});

describe('A5: a re-check that finds a logout or a different handle', () => {
  it('a logout stops reporting the site and tells the hook; a later sign-in resumes it', async () => {
    let answer: string | null = null;
    const onLoggedOut = vi.fn();
    const { list, clock } = make(() => answer, { onLoggedOut });
    await list.add('x', 'alice', 'checked');
    clock.t += RECHECK_EVERY_MS;
    await list.refresh(false);
    expect(await list.list()).toEqual([]);
    expect(onLoggedOut).toHaveBeenCalledWith('x');
    expect((await list.added())[0].state).toBe('logged_out');
    answer = 'alice';
    clock.t += RECHECK_EVERY_MS;
    await list.refresh(false);
    expect((await list.list()).map((a) => a.account)).toEqual(['alice']);
  });

  it('a different handle stops the site until the person confirms it', async () => {
    const onDifferent = vi.fn();
    const { list, clock, ran } = make(() => 'carol', { onDifferent });
    await list.add('x', 'alice', 'checked');
    clock.t += RECHECK_EVERY_MS;
    await list.refresh(false);
    expect(await list.list()).toEqual([]);
    expect(onDifferent).toHaveBeenCalledWith('x');
    expect(await list.added()).toEqual([expect.objectContaining({ state: 'confirm', seen_handle: 'carol', handle: 'alice' })]);
    clock.t += RECHECK_EVERY_MS;
    await list.refresh(false);
    expect(ran).toEqual(['x']);
    expect(await list.confirm('x')).toBe(true);
    expect((await list.list()).map((a) => a.account)).toEqual(['carol']);
  });

  it('a site the login wall of which was cleared is re-read at once', async () => {
    const { list, ran } = make(() => 'alice');
    await list.add('x', 'alice', 'checked');
    list.force!('x');
    await list.refresh(false);
    expect(ran).toEqual(['x']);
  });
});
