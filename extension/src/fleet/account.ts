// The extension's own RZN account and fleet enrollment (backend docs/plans/browser-fleet/
// extension-runner.md section 3.3, BFL-T-0034). The service worker owns the session, with or without a helper.
//
// Overlap rules (all stored changes use one FIFO):
// Sign-out   | abort device and session work; unconditional clear wins over every operation.
// Removal    | stop saves/enrollment now; wait for a started rotation; keep only the session.
// Refresh    | one rotation at a time; commit before use; lost response requires fresh sign-in.
// Save       | queue token acquisition/retry; bind sends to the original device generation.
// Enrollment | wait for rotation; replace device on success; saves recheck identity.
//
// 1. `signIn` trades the code the Account page got from `/oauth/authorize` (public client
//    `rzn-browser`, PKCE) at `/oauth/token` for the user's access token and rotating refresh token.
// 2. `enroll` mints a one-time code (`POST /v1/fleet/enrollment-codes`) and redeems it
//    (`POST /v1/fleet/enroll`) with the same fields as `FleetEnrollRequest`; the device token is the
//    user's, with no code typed.
// 3. `refresh` (inside `userAccessToken`) rotates the refresh token and stores the new one before
//    the new access token is used. A refresh the server rejects ends the session.
// 4. `signOut` interrupts requests and clears local access first. Revoking the device and
//    session on the server is best effort.
//
// Tokens live in `chrome.storage.local` under STORAGE_KEY only. They are never logged (this file
// has no logging), never put in an error message, and never leave the worker: `state()` and the
// message handler answer with no token. Only `getDeviceToken()` and `userAccessToken()` hand one out,
// to worker code.
import { ensureBrowserInstanceId } from '../browserInstanceId';
import { normalizeCloudServerUrl } from '../cloudTransport';
import { isOwnExtensionPageSender, type RuntimeSenderIdentity } from '../runtimeSender';

export const STORAGE_KEY = 'rzn_fleet_account';
export const CLIENT_ID = 'rzn-browser';
export const MESSAGE_CMD = 'fleet_account';
const CONTRACT = 'rzn.fleet.account';
const RENEW_EARLY_MS = 60_000;

/** `rzn_contracts::fleet::FleetEnrollRequest`, plus the id of the browser enrolling. */
export type FleetEnrollRequest = {
  code: string;
  device_name: string;
  platform: string;
  capabilities: string[];
  cli_version: string;
  extension_version: string;
  browser_instance_id: string;
};

/** `rzn_contracts::fleet::FleetEnrollResponse`. */
export type FleetEnrollResponse = {
  device_id: string;
  device_token: string;
  user_id: string;
  user_email?: string | null;
  poll_interval_seconds?: number;
  server_time_ms?: number;
};

type Device = { device_id: string; device_token: string; name: string; poll_interval_seconds: number };

/** What is stored. With no `refresh_token` it is only a notice for the Account page. */
type Stored = {
  version: typeof CONTRACT;
  server_url?: string;
  refresh_token?: string;
  access_token?: string;
  access_expires_at?: number;
  user_id?: string;
  user_email?: string | null;
  device?: Device | null;
  notice?: string;
};

/** What the Account page and popup may see: no token. */
export type AccountState = {
  signed_in: boolean;
  machine_signed_in: boolean;
  enrolled: boolean;
  server_url: string | null;
  user_id: string | null;
  user_email: string | null;
  device_id: string | null;
  device_name: string;
  browsers: number;
  fleet: null;
  accounts: [];
  notice?: string;
};

export type SignInParams = { server_url: string; code: string; code_verifier: string; redirect_uri: string };

type Storage = { get(key: string): Promise<Record<string, any>>; set(items: Record<string, any>): Promise<void>; remove(key: string): Promise<void> };

export type AccountDeps = {
  fetch: typeof fetch;
  storage: Storage;
  now: () => number;
  browserInstanceId: () => Promise<string>;
  extensionVersion: () => string;
  deviceName: () => string;
  platform: () => string;
  capabilities: string[];
};

/** A refusal with a local message safe to show in an extension page. */
export class AccountError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'AccountError';
  }
}

const nav = (): any => (globalThis as any).navigator || {};

function osName(): string {
  const text = `${nav().userAgentData?.platform || ''} ${nav().platform || ''} ${nav().userAgent || ''}`;
  if (/mac/i.test(text)) return 'macos';
  if (/win/i.test(text)) return 'windows';
  if (/cros/i.test(text)) return 'chromeos';
  if (/linux|x11/i.test(text)) return 'linux';
  return 'unknown';
}

function defaultDeviceName(): string {
  const ua: string = nav().userAgent || '';
  const kind = /Edg\//.test(ua) ? 'Edge' : /Brave/i.test(ua) ? 'Brave' : /Chrome\//.test(ua) ? 'Chrome' : 'Browser';
  const os = { macos: 'Mac', windows: 'Windows', linux: 'Linux', chromeos: 'ChromeOS', unknown: 'computer' }[osName()];
  return `${kind} on ${os}`;
}

/** `chrome.storage.local`, looked up at each use so importing this file needs no browser. */
const chromeStorage = (): Storage => ({
  get: key => (globalThis as any).chrome.storage.local.get(key),
  set: items => (globalThis as any).chrome.storage.local.set(items),
  remove: key => (globalThis as any).chrome.storage.local.remove(key),
});

export async function restrictFixtureStorage(): Promise<void> {
  await Promise.all([
    chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}),
    chrome.storage.session.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}),
  ]);
}

const defaultDeps = (): AccountDeps => ({
  fetch: (input, init) => globalThis.fetch(input, init),
  storage: chromeStorage(),
  now: () => Date.now(),
  browserInstanceId: () => ensureBrowserInstanceId(),
  extensionVersion: () => (globalThis as any).chrome?.runtime?.getManifest?.().version || '0',
  deviceName: defaultDeviceName,
  platform: osName,
  capabilities: ['fleet_poll', 'extension_actor'],
});

/** The server can reflect submitted credentials in any field of its error body. */
function describe(status: number): string {
  return `server returned HTTP ${status}`;
}

export function createFleetAccount(overrides: Partial<AccountDeps> = {}) {
  const d: AccountDeps = { ...defaultDeps(), ...overrides };

  const read = async (): Promise<Stored | null> => {
    const held = (await d.storage.get(STORAGE_KEY))?.[STORAGE_KEY];
    return held && held.version === CONTRACT ? (held as Stored) : null;
  };
  const write = (stored: Stored) => d.storage.set({ [STORAGE_KEY]: stored });
  const endSession = (notice: string) => write({ version: CONTRACT, notice });

  // Interrupt network waits, never the serialized storage commit itself.
  let generation = new AbortController();
  let active = generation.signal;
  let session = new AbortController();
  class LostResponse extends AccountError {}

  async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, parent = active): Promise<T> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    parent.throwIfAborted();
    parent.addEventListener('abort', cancel);
    const timer = setTimeout(cancel, 15_000);
    try {
      const stopped = new Promise<never>((_, reject) =>
        controller.signal.addEventListener('abort', () => reject(new LostResponse('account request stopped'))));
      return await Promise.race([run(controller.signal), stopped]);
    } finally {
      clearTimeout(timer);
      parent.removeEventListener('abort', cancel);
    }
  }

  async function request(method: 'POST', url: string, init: { form?: Record<string, string>; json?: unknown; bearer?: string }, parent = active): Promise<{ ok: boolean; status: number; body: string }> {
    const headers: Record<string, string> = {};
    let body: string;
    if (init.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(init.form).toString(); }
    else { headers['content-type'] = 'application/json'; body = JSON.stringify(init.json ?? {}); }
    if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
    try {
      return await bounded(async signal => {
        const response = await d.fetch(url, { method, headers, body, signal, credentials: 'omit', redirect: 'error' });
        try { return { ok: response.ok, status: response.status, body: await response.text() }; }
        catch { throw new LostResponse('account response interrupted'); }
      }, parent);
    } catch (error) {
      if (!parent.aborted && error instanceof LostResponse) throw new LostResponse('could not reach server before the response ended');
      throw new AccountError(`could not reach ${new URL(url).host}; check the connection and try again`);
    }
  }

  type Granted = { access_token: string; refresh_token: string; expires_in: number };
  async function tokenRequest(server: string, form: Record<string, string>): Promise<Granted> {
    active.throwIfAborted();
    const res = await request('POST', `${server}/oauth/token`, { form },
      form.grant_type === 'refresh_token' ? session.signal : active);
    if (!res.ok) throw new AccountError(`sign-in refused: ${describe(res.status)}`, res.status);
    let json: any;
    try { json = JSON.parse(res.body); } catch { throw new LostResponse('sign-in answer could not be read'); }
    if (typeof json?.access_token !== 'string' || typeof json?.refresh_token !== 'string') throw new LostResponse('sign-in answer had no tokens');
    return { access_token: json.access_token, refresh_token: json.refresh_token, expires_in: Number(json.expires_in) || 0 };
  }

  const expiry = (granted: Granted) => d.now() + Math.max(0, granted.expires_in * 1000 - RENEW_EARLY_MS);

  /** Sign in with the code the Account page got. A refused trade stores nothing. Enrolls this browser. */
  async function signIn(params: SignInParams, browserInstanceId?: string): Promise<AccountState> {
    return serial(async () => {
      const server = normalizeCloudServerUrl(params.server_url);
      const granted = await tokenRequest(server, {
        grant_type: 'authorization_code', code: params.code, redirect_uri: params.redirect_uri,
        client_id: CLIENT_ID, code_verifier: params.code_verifier,
      });
      // The session is kept from here on: a failed enrollment is retried, not signed in again.
      await write({
        version: CONTRACT, server_url: server, refresh_token: granted.refresh_token,
        access_token: granted.access_token, access_expires_at: expiry(granted), device: null,
      });
      await enrollNow(browserInstanceId);
      return stateNow();
    });
  }

  /** The user's access token, renewed when about to expire; the rotated refresh token is stored first. */
  async function userAccessToken(): Promise<{ server_url: string; token: string }> {
    const stored = await read();
    if (!stored?.refresh_token || !stored.server_url) throw new AccountError('not signed in to RZN: sign in on the Account page');
    if (stored.access_token && (stored.access_expires_at || 0) > d.now()) return { server_url: stored.server_url, token: stored.access_token };
    return refresh();
  }

  let refreshing: Promise<{ server_url: string; token: string }> | null = null;
  /** One refresh at a time: the refresh token rotates, so two callers must never spend the same one. */
  function refresh() {
    return (refreshing ||= (async () => {
      const stored = await read();
      if (!stored?.refresh_token || !stored.server_url) throw new AccountError('not signed in to RZN: sign in on the Account page');
      let granted: Granted;
      try {
        granted = await tokenRequest(stored.server_url, { grant_type: 'refresh_token', refresh_token: stored.refresh_token, client_id: CLIENT_ID });
      } catch (error) {
        // A refused or lost rotation cannot be retried with a possibly spent token.
        if (error instanceof LostResponse || (error instanceof AccountError && error.status !== undefined
            && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429)) {
          await endSession('Your RZN session ended. Sign in again.');
        }
        throw error;
      }
      await write({ ...stored, refresh_token: granted.refresh_token, access_token: granted.access_token, access_expires_at: expiry(granted) });
      return { server_url: stored.server_url, token: granted.access_token };
    })().finally(() => { refreshing = null; }));
  }

  /** Enroll this browser as its own device with the signed-in user's token. Enrolling again replaces its identity. */
  async function enrollNow(browserInstanceId?: string): Promise<Device> {
    const { server_url, token } = await userAccessToken();
    const minted = await request('POST', `${server_url}/v1/fleet/enrollment-codes`, { bearer: token, json: {} });
    if (!minted.ok) throw new AccountError(`could not register this browser: ${describe(minted.status)}`, minted.status);
    let code: unknown;
    try { code = JSON.parse(minted.body)?.code; } catch { /* below */ }
    if (typeof code !== 'string' || !code) throw new AccountError('the server minted no enrollment code');
    const body: FleetEnrollRequest = {
      code, device_name: d.deviceName(), platform: d.platform(), capabilities: d.capabilities,
      cli_version: 'extension', extension_version: d.extensionVersion(),
      browser_instance_id: browserInstanceId || await d.browserInstanceId(),
    };
    const res = await request('POST', `${server_url}/v1/fleet/enroll`, { json: body });
    if (!res.ok) throw new AccountError(`enrollment failed: ${describe(res.status)}`, res.status);
    let enrolled: FleetEnrollResponse;
    try { enrolled = JSON.parse(res.body); } catch { throw new AccountError('enrollment answer could not be read'); }
    if (!enrolled?.device_id || !enrolled.device_token) throw new AccountError('enrollment answer had no device');
    const device: Device = {
      device_id: enrolled.device_id, device_token: enrolled.device_token, name: body.device_name,
      poll_interval_seconds: enrolled.poll_interval_seconds || 0,
    };
    const stored = await read();
    if (!stored?.refresh_token) throw new AccountError('signed out while enrolling');
    const identity = JSON.stringify([device.device_id, enrolled.user_id, enrolled.user_email]);
    if ([device.device_token, stored.refresh_token, token].some(secret => secret && identity.includes(secret))) {
      throw new AccountError('invalid enrollment identity');
    }
    active.throwIfAborted();
    await write({ ...stored, user_id: enrolled.user_id, user_email: enrolled.user_email ?? null, device });
    return device;
  }

  /** Enroll this browser with the session already held (the retry after a failed enrollment, or "move to the extension"). */
  function enroll(browserInstanceId?: string): Promise<AccountState> {
    return serial(async () => { await enrollNow(browserInstanceId); return stateNow(); });
  }

  async function signOut(waitForServer = true) {
    session.abort();
    session = new AbortController();
    const stored = await retire(async () => {
      const previous = await read();
      await d.storage.remove(STORAGE_KEY);
      return previous;
    });
    const remoteSignal = session.signal;
    const revoke = async () => {
      let device_revoked = false, session_revoked = false;
      if (stored?.refresh_token && stored.server_url) {
        if (stored.device && stored.access_token) {
          try {
            device_revoked = (await request('POST', `${stored.server_url}/v1/fleet/devices/${encodeURIComponent(stored.device.device_id)}/revoke`, { bearer: stored.access_token }, remoteSignal)).ok;
          } catch { /* best effort */ }
        }
        try {
          session_revoked = (await request('POST', `${stored.server_url}/oauth/revoke`, { form: { token: stored.refresh_token } }, remoteSignal)).ok;
        } catch { /* best effort */ }
      }
      return { ok: true as const, device_revoked, session_revoked };
    };
    const remote = revoke();
    if (waitForServer) return remote;
    return {ok:true};
  }

  async function forgetDevice(id: string, origin: string) {
    const current = await read();
    if (current?.server_url !== origin || current.device?.device_id !== id) return false;
    return retire(async () => {
      const stored = await read();
      if (!stored?.refresh_token || stored.server_url !== origin || stored.device?.device_id !== id) return false;
      await write({ ...stored, device: null });
      return true;
    });
  }

  /** The device credentials for check-ins; null when signed out or not enrolled. Worker code only. */
  async function getDeviceToken(): Promise<{ server_url: string; device_id: string; device_token: string; poll_interval_seconds: number } | null> {
    const stored = await read();
    if (generation.signal.aborted || !stored?.refresh_token || !stored.server_url || !stored.device) return null;
    const { device_id, device_token, poll_interval_seconds } = stored.device;
    return { server_url: stored.server_url, device_id, device_token, poll_interval_seconds };
  }

  async function stateNow(): Promise<AccountState> {
    const stored = await read();
    const session = !!stored?.refresh_token;
    return {
      signed_in: session && !!stored?.device, machine_signed_in: session, enrolled: session && !!stored?.device,
      server_url: stored?.server_url ?? null, user_id: stored?.user_id ?? null, user_email: stored?.user_email ?? null,
      device_id: stored?.device?.device_id ?? null, device_name: stored?.device?.name || d.deviceName(),
      browsers: stored?.device ? 1 : 0, fleet: null, accounts: [],
      ...(stored?.notice ? { notice: stored.notice } : {}),
    };
  }

  let tail: Promise<unknown> = Promise.resolve();
  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const next = tail.then(job);
    tail = next.catch(() => undefined);
    return next;
  }

  // Never cancel a local teardown. Keep admission closed until the last teardown commits.
  function retire<T>(job: () => Promise<T>): Promise<T> {
    generation.abort();
    const closed = generation = new AbortController();
    closed.abort();
    return enqueue(async () => {
      try { return await job(); }
      finally {
        if (generation === closed) generation = new AbortController();
        active = generation.signal;
      }
    });
  }

  function serial<T>(job: () => Promise<T>): Promise<T> {
    const signal = generation.signal;
    return enqueue(() => {
      signal.throwIfAborted();
      active = signal;
      return job();
    });
  }

  /**
   * The `account.*` calls of the Account page, as `{success, result|error}`.
   * Only the extension's own pages may ask: a content script or another extension gets nothing.
   */
  async function handleMessage(message: any, sender: RuntimeSenderIdentity, runtimeId = (globalThis as any).chrome?.runtime?.id, origin = (globalThis as any).chrome?.runtime?.getURL?.('')): Promise<{ success: boolean; result?: unknown; error?: string }> {
    if (!runtimeId || !origin || !sender || !isOwnExtensionPageSender(sender, runtimeId, origin)) return { success: false, error: 'not allowed' };
    const params = message?.params || {};
    try {
      switch (message?.method) {
        case 'account.status': return { success: true, result: await stateNow() };
        case 'account.sign_in': {
          const field = (key: keyof SignInParams) => {
            const value = typeof params[key] === 'string' ? params[key].trim() : '';
            if (!value) throw new AccountError(`missing ${key}`);
            return value;
          };
          await signIn({ server_url: field('server_url'), code: field('code'), code_verifier: field('code_verifier'), redirect_uri: field('redirect_uri') }, params.browser_instance_id);
          return { success: true, result: { ok: true } };
        }
        case 'account.add_browser': await enroll(params.browser_instance_id); return { success: true, result: { ok: true } };
        case 'account.sign_out': return { success: true, result: await signOut(false) };
        default: return { success: false, error: 'unknown account method' };
      }
    } catch (error) {
      return { success: false, error: error instanceof AccountError ? error.message : 'account call failed' };
    }
  }

  // Only connectNative may request these operations. No caller-supplied URL,
  // bearer or server error crosses the port. A new login invalidates old work.
  async function helperRequest(input: any): Promise<any> {
    try {
      const deviceSignal = generation.signal;
      if (input?.browser !== await d.browserInstanceId()) return {status: 403};
      deviceSignal.throwIfAborted();
      if (input.op === 'status') return {status: 200, data: await stateNow()};
      const stored = await read();
      const device = stored?.device;
      if (!stored?.refresh_token || !stored.server_url || !device || input.device !== device.device_id) return input.op === 'capture' ? {status:401, retired:true} : {status:401};
      const segment = (s: unknown) => {
        if (typeof s !== 'string' || !s || s === '.' || s === '..') throw new Error();
        return encodeURIComponent(s);
      };
      let path: string;
      let bearer = device.device_token;
      let body: string | undefined;
      switch (input.op) {
        case 'self': path = '/v1/fleet/device/self'; break;
        case 'catalog': path = '/v1/fleet/catalog'; break;
        case 'manifest': path = '/v1/fleet/workflows/' + segment(input.workflow) + '/' + segment(input.hash); break;
        case 'proposal':
          if (input.server !== stored.server_url) return {status: 403};
          path = '/v1/fleet/candidates';
          body = JSON.stringify(input.candidate);
          if (!body) return {status: 400};
          break;
        // Only an older helper still sends this: pages it read before the extension saved them itself.
        case 'capture':
          if (!Array.isArray(input.items)) return {status: 400};
          path = '/api/indexes/' + segment(input.index) + '/sources/' + segment(input.source) + '/items';
          body = JSON.stringify({type: 'rzn.items/v2', items: input.items});
          deviceSignal.throwIfAborted();
          bearer = (await serial(async () => {
            if ((await read())?.device?.device_id !== input.device) throw new Error();
            return userAccessToken();
          })).token;
          break;
        default: return {status: 400};
      }
      const current = await read();
      if (current?.device?.device_id !== input.device || current?.server_url !== stored.server_url) return {status: 401};
      const send = () => bounded(async signal => {
        const result = await d.fetch(stored.server_url + path, {
          method: body ? 'POST' : 'GET', credentials: 'omit', redirect: 'error',
          headers: {authorization: 'Bearer ' + bearer, ...(body && {'content-type': 'application/json'})},
          body, signal,
        });
        const data = result.ok && input.op !== 'capture' ? await result.json() : undefined;
        return {status:result.status, ok:result.ok, data};
      }, deviceSignal);
      let response = await send();
      if (input.op === 'capture' && response.status === 401) {
        return await serial(async () => {
          const latest = await read();
          if (latest?.server_url !== stored.server_url || latest?.device?.device_id !== input.device) return {status:401};
          // A concurrent save may already have rotated this rejected token.
          bearer = (await (latest.access_token === bearer ? refresh() : userAccessToken())).token;
          return {status: (await send()).status};
        });
      }
      if (!response.ok || input.op === 'capture') return {status: response.status};
      const data = response.data;
      const serialized = JSON.stringify(data);
      if ([bearer, stored.refresh_token, stored.access_token].some(secret => secret && serialized.includes(secret))) return {status: 502};
      if (input.op === 'self') {
        const {device_id, name, status, user_id, user_email, tenant_ids, last_seen_at_ms} = data;
        return {status: 200, data: {device_id, name, status, user_id, user_email, tenant_ids, last_seen_at_ms}};
      }
      return {status: 200, data};
    } catch { return {status: 0}; }
  }

  /**
   * One call of the server as this person, for saved pages (`saved/library.ts`). The token stays here.
   * Refused locally (401) when someone else, or nobody, is signed in. A 401 answer renews the token and
   * asks once more. `status` 0: no connection; 408: no answer in time.
   */
  async function personRequest(person: { server_url: string; user_id: string }, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; data?: any }> {
    const signal = generation.signal;
    const token = (rejected?: string) => serial(async () => {
      const stored = await read();
      if (stored?.user_id !== person.user_id || stored.server_url !== person.server_url) throw new AccountError('not signed in', 401);
      const { token } = await (rejected && stored.access_token === rejected ? refresh() : userAccessToken());
      return { token, secrets: [token, stored.refresh_token, stored.access_token] };
    });
    const send = async ({ token, secrets }: { token: string; secrets: (string | undefined)[] }) => {
      const late = AbortSignal.timeout(60_000);
      try {
        const response = await d.fetch(person.server_url + path, {
          method, credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, late]),
          headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        const text = await response.text();
        if (secrets.some(secret => secret && text.includes(secret))) return { status: 502 };
        let data: unknown;
        try { data = JSON.parse(text); } catch { /* the status says enough */ }
        return { status: response.status, data };
      } catch { return { status: signal.aborted ? 401 : late.aborted ? 408 : 0 }; }
    };
    try {
      const first = await token();
      const answer = await send(first);
      return answer.status === 401 && !signal.aborted ? await send(await token(first.token)) : answer;
    } catch (error) {
      // No answer from the sign-in server is no connection; a refusal, or a sign-out meanwhile, is no sign-in.
      const stored = await read();
      return { status: signal.aborted || !stored?.refresh_token || (error as AccountError)?.status !== undefined ? 401 : 0 };
    }
  }

  const access = () => serial(userAccessToken);
  return { helperRequest, personRequest, signIn, enroll, refresh: access, signOut, getDeviceToken, forgetDevice, state: stateNow, userAccessToken: access, handleMessage };
}

let instance: ReturnType<typeof createFleetAccount> | null = null;
const shared = () => (instance ||= createFleetAccount());

export const signIn = (params: SignInParams, browserInstanceId?: string) => shared().signIn(params, browserInstanceId);
export const enroll = (browserInstanceId?: string) => shared().enroll(browserInstanceId);
export const refresh = () => shared().refresh();
export const signOut = () => shared().signOut();
export const getDeviceToken = () => shared().getDeviceToken();
export const forgetDevice = (id: string, origin: string) => shared().forgetDevice(id, origin);
export const state = () => shared().state();
export const handleFleetAccountMessage = (message: any, sender: RuntimeSenderIdentity) => shared().handleMessage(message, sender);

export const personRequest = (...args: Parameters<ReturnType<typeof createFleetAccount>['personRequest']>) => shared().personRequest(...args);

export const helperRequest = async (input: unknown) => {
  await restrictFixtureStorage();
  return shared().helperRequest(input);
};
