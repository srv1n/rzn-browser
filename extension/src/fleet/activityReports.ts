import { ACTIVITY_LIMIT, activityLog, type Activity, type ActivityEntry } from './activity';
import type { KeyValueStore } from './catalog';
import { fixtureRecipientBinding } from './jobs';

const KEY = 'fleet.activityReports';
const minute = 60_000;
const sixHours = 360 * minute;
type Preference = { scope: string; since: number; sent: string[]; due?: number; retries?: number };
type Device = { origin: string; token: string };
const changed = { message: 'Activity changed. Check the list and try again.' };
const refused = { message: 'RZN refused this browser; sign in again to submit logs.' };
const identity = (row: ActivityEntry) => JSON.stringify([row.kind, row.id]);

export function createActivityReports(kv: KeyValueStore, activity: Activity, version: string,
  credentials: () => Promise<Device | null>, now = Date.now, request: typeof fetch = fetch) {
  const read = () => kv.get<Preference | null>(KEY);
  let controller = new AbortController();
  let pending = Promise.resolve();
  function serialize(work: () => Promise<void>) {
    const next = pending.then(work);
    pending = next.catch(() => undefined);
    return next;
  }
  function stop() {
    controller.abort();
    controller = new AbortController();
    return serialize(() => kv.set(KEY, null));
  }

  async function post(scope: string, entries: ActivityEntry[], trigger: 'manual' | 'auto', signal: AbortSignal) {
    const body = JSON.stringify({ schema: 1, trigger, extension_version: version,
      entries: JSON.parse(activityLog(entries, version)).entries });
    if (!entries.length || entries.length > ACTIVITY_LIMIT || new TextEncoder().encode(body).length > 256_000) return changed;
    const device = await credentials();
    if (!device || await fixtureRecipientBinding(device.origin, device.token) !== scope || signal.aborted) return changed;
    try {
      const response = await request(device.origin + '/v1/fleet/activity-log', {
        method: 'POST', redirect: 'error', credentials: 'omit', body,
        headers: { authorization: 'Bearer ' + device.token, 'content-type': 'application/json' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (response.status === 401 || response.status === 403) return refused;
      if (response.status === 404) return { message: 'This RZN server needs an update before it can accept logs.', retryMs: sixHours };
      if (response.status === 429) {
        const retry = response.headers.get('Retry-After');
        const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : (Date.parse(retry ?? '') - now()) / 1000;
        const minutes = Math.max(1, Math.ceil(seconds / 60) || 1);
        return { message: 'Too many reports; try again in ' + minutes + (minutes === 1 ? ' minute.' : ' minutes.'), retryMs: minutes * minute };
      }
      if (response.status === 202) {
        const id = (await response.json()).report_id;
        if (typeof id === 'string' && /^[\w.-]{1,128}$/.test(id)) return { reportId: id };
      }
      return { message: 'RZN could not accept the log; try again later.' };
    } catch {
      return { message: 'Could not reach RZN; check your connection and try again.' };
    }
  }

  return {
    stop,
    enabled: async (scope: string) => (await read())?.scope === scope,
    enable: (scope: string) => serialize(async () => {
      if ((await read())?.scope !== scope) await kv.set(KEY, { scope, since: now(), sent: [] });
    }),
    async submit(scope: string, visible: ActivityEntry[]) {
      const signal = controller.signal;
      const rows = await activity.list(scope);
      if (JSON.stringify(rows) !== JSON.stringify(visible)) return changed;
      const result = await post(scope, rows, 'manual', signal);
      if (result === refused && !signal.aborted) await stop();
      return result;
    },
    // Use the existing check-in alarm. Keep only identities, never another copy of history.
    tick: () => serialize(async () => {
      const signal = controller.signal;
      const pref = await read();
      if (!pref || (pref.due && now() < pref.due)) return;
      const device = await credentials();
      if (!device || await fixtureRecipientBinding(device.origin, device.token) !== pref.scope) return;
      const failures = (await activity.list(pref.scope)).filter(row => row.finished_at_ms > pref.since &&
        (row.status === 'failed' || row.status === 'timed_out'));
      const batch = failures.filter(row => !pref.sent.includes(identity(row)));
      if (!batch.length || signal.aborted) return;
      if (!pref.due) return kv.set(KEY, { ...pref, due: now() + minute });
      // Leave the batch pending until acknowledged. The server deduplicates replays.
      const result = await post(pref.scope, batch, 'auto', signal);
      if (signal.aborted) return;
      if (result === refused) return kv.set(KEY, null);
      if ('reportId' in result) {
        return kv.set(KEY, { scope: pref.scope, since: pref.since, sent: failures.map(identity) });
      }
      const retries = (pref.retries ?? 0) + 1;
      const backoff = Math.min(sixHours, minute * 2 ** (retries - 1));
      const delay = Math.max(backoff, 'retryMs' in result ? result.retryMs : 0);
      await kv.set(KEY, { ...pref, retries, due: now() + delay });
    }),
  };
}
