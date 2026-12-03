// The shared pool switch and the job counter (backend docs/plans/browser-fleet/open-pool.md
// sections 4.2 and 5.3). Service-worker module: the device token stays here.
//
// - `setJoined` calls `POST /v1/fleet/device/pool {"join": true|false}` with the device token. A 404
//   means the server has no pool: the answer is `available: false` and the page hides the switch.
// - `record` counts one succeeded job on its site for today (local midnight starts a new day). The
//   server counts the month; `view` reads it as `pool_jobs_this_month` from `GET /v1/fleet/device/self`.
import type { KeyValueStore } from './catalog';

export const POOL_JOINED_KEY = 'fleet.pool.joined';
export const POOL_MISSING_KEY = 'fleet.pool.missing';
export const POOL_TODAY_KEY = 'fleet.pool.today';

type Credentials = { server_url: string; device_token: string } | null;
export type PoolDeps = { kv: KeyValueStore; getDeviceToken: () => Promise<Credentials>; fetch?: typeof fetch; now?: () => number };
/** What the Account page and setup screen get; `available` false hides the switch. */
export type PoolView = { available: boolean; signed_in: boolean; joined: boolean; today: Record<string, number>; month: number | null };

type Today = { day: string; counts: Record<string, number> };

/** The local calendar day, so the count resets at local midnight. */
export const localDay = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

export function createPool(deps: PoolDeps) {
  const now = deps.now ?? Date.now;
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const call = async (device: NonNullable<Credentials>, method: 'GET' | 'POST', path: string, body?: unknown) =>
    doFetch(`${device.server_url.replace(/\/+$/, '')}${path}`, {
      method,
      headers: { Authorization: `Bearer ${device.device_token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });

  async function today(): Promise<Record<string, number>> {
    const held = await deps.kv.get<Today>(POOL_TODAY_KEY);
    return held?.day === localDay(now()) ? held.counts : {};
  }

  return {
    /** One finished job: a succeeded one counts for its site (the part of the workflow id before `/`). */
    async record(workflowId: string, status: string): Promise<void> {
      if (status !== 'succeeded') return;
      const site = workflowId.split('/')[0] || workflowId;
      const counts = await today();
      await deps.kv.set(POOL_TODAY_KEY, { day: localDay(now()), counts: { ...counts, [site]: (counts[site] ?? 0) + 1 } } satisfies Today);
    },

    async view(): Promise<PoolView> {
      const device = await deps.getDeviceToken();
      const view: PoolView = {
        available: (await deps.kv.get<boolean>(POOL_MISSING_KEY)) !== true,
        signed_in: !!device, joined: (await deps.kv.get<boolean>(POOL_JOINED_KEY)) === true,
        today: await today(), month: null,
      };
      if (!device) return view;
      try {
        const response = await call(device, 'GET', '/v1/fleet/device/self');
        const json: any = response.ok ? await response.json().catch(() => null) : null;
        if (typeof json?.pool_jobs_this_month === 'number') view.month = json.pool_jobs_this_month;
        if (typeof json?.pool === 'boolean') view.joined = json.pool;
      } catch { /* offline: the month stays unknown */ }
      return view;
    },

    /** Throws a plain message on failure; a 404 stores that the server has no pool. */
    async setJoined(join: boolean): Promise<PoolView> {
      const device = await deps.getDeviceToken();
      if (!device) throw new Error('Sign in to RZN in this browser to turn this on.');
      let response: Response;
      try { response = await call(device, 'POST', '/v1/fleet/device/pool', { join }); }
      catch { throw new Error("Couldn't reach RZN. Check your connection and try again."); }
      if (response.status === 404) await deps.kv.set(POOL_MISSING_KEY, true);
      else if (!response.ok) throw new Error(`RZN answered ${response.status}.`);
      else await deps.kv.set(POOL_JOINED_KEY, join);
      return this.view();
    },
  };
}

export type Pool = ReturnType<typeof createPool>;
