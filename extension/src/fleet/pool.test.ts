import { describe, expect, it, vi } from 'vitest';
import { MemoryKeyValueStore } from './catalog';
import { createPool, localDay } from './pool';

const device = { server_url: 'https://app.rzn.ai/', device_token: 'tok' };
const reply = (status: number, body: unknown = {}) => ({ ok: status < 300, status, json: async () => body }) as Response;

function make(over: { fetch?: any; device?: any; now?: () => number } = {}) {
  const kv = new MemoryKeyValueStore();
  const fetch = over.fetch ?? vi.fn(async () => reply(200, { pool_jobs_this_month: 7 }));
  const pool = createPool({ kv, fetch, getDeviceToken: async () => ('device' in over ? over.device : device), now: over.now });
  return { kv, fetch, pool };
}

describe('pool counter', () => {
  it('counts succeeded jobs per site and ignores the rest', async () => {
    const { pool } = make();
    await pool.record('reddit/search', 'succeeded'); await pool.record('reddit/thread', 'succeeded');
    await pool.record('x/profile', 'succeeded'); await pool.record('x/profile', 'failed'); await pool.record('x/profile', 'cancelled');
    expect((await pool.view()).today).toEqual({ reddit: 2, x: 1 });
  });

  it('starts again at local midnight', async () => {
    let t = new Date(2026, 11, 3, 23, 59).getTime();
    const { pool } = make({ now: () => t });
    await pool.record('x/a', 'succeeded');
    expect((await pool.view()).today).toEqual({ x: 1 });
    t = new Date(2026, 11, 4, 0, 1).getTime();
    expect((await pool.view()).today).toEqual({});
    await pool.record('x/a', 'succeeded');
    expect((await pool.view()).today).toEqual({ x: 1 });
    expect(localDay(t)).toBe('2026-12-4');
  });
});

describe('pool switch', () => {
  it('posts join with the device token and remembers it', async () => {
    const fetch = vi.fn(async (url: string) => url.endsWith('/self') ? reply(200, { pool_jobs_this_month: 3 }) : reply(200, { pool: true }));
    const { pool } = make({ fetch });
    const view = await pool.setJoined(true);
    const post: any = fetch.mock.calls.find(([u]: any) => u.endsWith('/v1/fleet/device/pool'));
    expect(post[0]).toBe('https://app.rzn.ai/v1/fleet/device/pool');
    expect(post[1]).toMatchObject({ method: 'POST', body: '{"join":true}', headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' } });
    expect(view).toMatchObject({ available: true, joined: true, month: 3 });
  });

  it('a 404 means no pool: the switch is hidden from then on', async () => {
    const { pool } = make({ fetch: vi.fn(async () => reply(404)) });
    expect((await pool.setJoined(true)).available).toBe(false);
    expect((await pool.view()).available).toBe(false);
    expect((await pool.view()).joined).toBe(false);
  });

  it('another failure throws and changes nothing', async () => {
    const { pool } = make({ fetch: vi.fn(async () => reply(500)) });
    await expect(pool.setJoined(true)).rejects.toThrow('500');
    expect((await pool.view()).joined).toBe(false);
  });

  it('signed out: no calls, joining is refused', async () => {
    const { pool, fetch } = make({ device: null });
    expect(await pool.view()).toMatchObject({ signed_in: false, month: null });
    await expect(pool.setJoined(true)).rejects.toThrow('Sign in');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads the month from self and survives a failed read', async () => {
    expect((await make().pool.view()).month).toBe(7);
    expect((await make({ fetch: vi.fn(async () => { throw new Error('offline'); }) }).pool.view()).month).toBeNull();
  });
});
