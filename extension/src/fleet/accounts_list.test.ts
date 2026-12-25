import { describe, expect, it, vi } from 'vitest';
import { MemoryKeyValueStore } from './catalog';
import { ADDED_KEY, BusyError, NoWhoamiError, createAccountsList, type AddedAccount } from './accounts_list';

const DAY = 24 * 60 * 60 * 1000;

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
    clock.t += 30 * DAY;
    await list.refresh(false);
    expect(ran).toEqual([]);
  });

  it('no timed re-check while this browser takes no workflows', async () => {
    const { list, ran, clock } = make(undefined, { dailyChecks: async () => false });
    await list.add('x', '@Alice', 'checked');
    for (let day = 0; day < 5; day++) { clock.t += DAY; await list.refresh(false); }
    expect(ran).toEqual([]);
  });

  it('a site the person signed back in to is read once; a busy browser tries it at the next check-in', async () => {
    let answer: string | Error = new BusyError();
    const { list, ran } = make(() => answer);
    await list.add('x', 'alice', 'checked');
    list.force!('x');
    await list.refresh(true);
    expect(ran).toEqual([]);
    await list.refresh(false);
    answer = 'alice';
    await list.refresh(false);
    await list.refresh(false);
    expect(ran).toEqual(['x', 'x']);
  });

  it('a failing read is not retried until asked again', async () => {
    const { list, ran } = make(() => new Error('timed out'));
    await list.add('x', 'alice', 'checked');
    list.force!('x');
    await list.refresh(false);
    await list.refresh(false);
    expect(ran).toEqual(['x']);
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

describe('A5: a requested re-read that finds a logout or a different handle', () => {
  it('a logout stops reporting the site and tells the hook; a later sign-in resumes it', async () => {
    let answer: string | null = null;
    const onLoggedOut = vi.fn();
    const { list } = make(() => answer, { onLoggedOut });
    await list.add('x', 'alice', 'checked');
    list.force!('x');
    await list.refresh(false);
    expect(await list.list()).toEqual([]);
    expect(onLoggedOut).toHaveBeenCalledWith('x');
    expect((await list.added())[0].state).toBe('logged_out');
    answer = 'alice';
    list.force!('x');
    await list.refresh(false);
    expect((await list.list()).map((a) => a.account)).toEqual(['alice']);
  });

  it('a different handle stops the site until the person confirms it', async () => {
    const onDifferent = vi.fn();
    const { list, ran } = make(() => 'carol', { onDifferent });
    await list.add('x', 'alice', 'checked');
    list.force!('x');
    await list.refresh(false);
    expect(await list.list()).toEqual([]);
    expect(onDifferent).toHaveBeenCalledWith('x');
    expect(await list.added()).toEqual([expect.objectContaining({ state: 'confirm', seen_handle: 'carol', handle: 'alice' })]);
    list.force!('x');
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

describe('WAS-T-0052 A5: added accounts are read again once a day', () => {
  const dailyChecks = async () => true;

  it('one site per check-in, each once a day, only the added ones', async () => {
    const { list, ran, clock } = make(() => 'alice', { dailyChecks });
    await list.add('x', 'alice', 'checked');
    await list.add('reddit', 'alice', 'typed');
    await list.refresh(false);
    expect(ran).toEqual([]);
    for (let day = 1; day <= 3; day++) {
      clock.t += DAY;
      await list.refresh(true);
      for (let i = 0; i < 4; i++) await list.refresh(false);
      expect(ran).toHaveLength(day * 2);
    }
    expect(new Set(ran)).toEqual(new Set(['x', 'reddit']));
    expect((await list.added()).map((a) => a.checked_at)).toEqual([clock.t, clock.t]);
  });

  it('a failed read waits a day; a busy browser is tried at the next check-in', async () => {
    let answer: string | Error = new BusyError();
    const { list, ran, clock } = make(() => answer, { dailyChecks });
    await list.add('x', 'alice', 'checked');
    clock.t += DAY;
    await list.refresh(false);
    answer = new Error('timed out');
    await list.refresh(false);
    await list.refresh(false);
    expect(ran).toEqual(['x', 'x']);
    expect((await list.added())[0].state).toBe('active');
    clock.t += DAY;
    await list.refresh(false);
    expect(ran).toHaveLength(3);
  });

  it('a site the catalog cannot read is no failure and does not hold up the next one', async () => {
    const seen: string[] = [];
    const { list, clock } = make(undefined, { dailyChecks, runWhoami: async (site) => {
      seen.push(site);
      if (site === 'bing') throw new NoWhoamiError(site);
      return 'alice';
    } });
    await list.add('bing', 'me', 'typed');
    await list.add('x', 'alice', 'checked');
    clock.t += DAY;
    await list.refresh(false);
    expect(seen).toEqual(['bing', 'x']);
    const [bing] = await list.added();
    expect(bing).toMatchObject({ state: 'active' });
    expect(bing.last_attempt).toBeUndefined();
    expect((await list.list()).map((a) => a.system)).toEqual(['bing', 'x']);
  });
});
