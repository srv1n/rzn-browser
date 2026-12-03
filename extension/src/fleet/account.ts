// The extension's own RZN account and fleet enrollment (backend docs/plans/browser-fleet/
// extension-runner.md section 3.3, BFL-T-0034). Service-worker module: it does what the helper's
// `fleet_cli/signin.rs` does, with `fetch`, so a browser signs in and enrolls with no helper.
//
// 1. `signIn` trades the code the Account page got from `/oauth/authorize` (public client
//    `rzn-browser`, PKCE) at `/oauth/token` for the user's access token and rotating refresh token.
// 2. `enroll` mints a one-time code (`POST /v1/fleet/enrollment-codes`) and redeems it
//    (`POST /v1/fleet/enroll`) with the same fields as `FleetEnrollRequest`; the device token is the
//    user's, with no code typed.
// 3. `refresh` (inside `userAccessToken`) rotates the refresh token and stores the new one before
//    the new access token is used. A refresh the server rejects ends the session.
// 4. `signOut` revokes this browser's device (`/v1/fleet/devices/:id/revoke`) and the session, then
//    clears the one storage key.
//
// Tokens live in `chrome.storage.local` under STORAGE_KEY only. They are never logged (this file
// has no logging), never put in an error message, and never leave the worker: `state()` and the
// message handler answer with no token. Only `getDeviceToken()` and `userAccessToken()` hand one out,
// to worker code.
import { ensureBrowserInstanceId } from '../browserInstanceId';
import { normalizeCloudServerUrl } from '../cloudTransport';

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

/** A refusal or failure whose message is safe to show: the server's own words, never a token. */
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

/** The server's own words for a refusal: fleet `{code,message}`, `{error:{..}}`, or OAuth `{error_description}`. */
function describe(status: number, body: string): string {
  try {
    const json = JSON.parse(body);
    const nested = json?.error && typeof json.error === 'object' ? json.error : json;
    const message = nested?.message || nested?.error_description || (typeof json?.error === 'string' ? json.error : '');
    if (message) return nested?.code ? `${message} (${nested.code})` : String(message);
  } catch { /* not JSON */ }
  const text = body.trim().slice(0, 200);
  return text ? `server returned HTTP ${status}: ${text}` : `server returned HTTP ${status}`;
}

export function createFleetAccount(overrides: Partial<AccountDeps> = {}) {
  const d: AccountDeps = { ...defaultDeps(), ...overrides };

  const read = async (): Promise<Stored | null> => {
    const held = (await d.storage.get(STORAGE_KEY))?.[STORAGE_KEY];
    return held && held.version === CONTRACT ? (held as Stored) : null;
  };
  const write = (stored: Stored) => d.storage.set({ [STORAGE_KEY]: stored });
  const endSession = (notice: string) => write({ version: CONTRACT, notice });

  async function request(method: 'POST', url: string, init: { form?: Record<string, string>; json?: unknown; bearer?: string }): Promise<{ ok: boolean; status: number; body: string }> {
    const headers: Record<string, string> = {};
    let body: string;
    if (init.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(init.form).toString(); }
    else { headers['content-type'] = 'application/json'; body = JSON.stringify(init.json ?? {}); }
    if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
    let response: Response;
    try {
      response = await d.fetch(url, { method, headers, body, credentials: 'omit' });
    } catch {
      throw new AccountError(`could not reach ${new URL(url).host}; check the connection and try again`);
    }
    return { ok: response.ok, status: response.status, body: await response.text().catch(() => '') };
  }

  type Granted = { access_token: string; refresh_token: string; expires_in: number };
  async function tokenRequest(server: string, form: Record<string, string>): Promise<Granted> {
    const res = await request('POST', `${server}/oauth/token`, { form });
    if (!res.ok) throw new AccountError(`sign-in refused: ${describe(res.status, res.body)}`, res.status);
    let json: any;
    try { json = JSON.parse(res.body); } catch { throw new AccountError('sign-in answer could not be read'); }
    if (typeof json?.access_token !== 'string' || typeof json?.refresh_token !== 'string') throw new AccountError('sign-in answer had no tokens');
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
        // The server said no (not "could not reach it"): the session is over; this browser stops checking in.
        if (error instanceof AccountError && error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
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
    if (!minted.ok) throw new AccountError(`could not register this browser: ${describe(minted.status, minted.body)}`, minted.status);
    let code: unknown;
    try { code = JSON.parse(minted.body)?.code; } catch { /* below */ }
    if (typeof code !== 'string' || !code) throw new AccountError('the server minted no enrollment code');
    const body: FleetEnrollRequest = {
      code, device_name: d.deviceName(), platform: d.platform(), capabilities: d.capabilities,
      cli_version: 'extension', extension_version: d.extensionVersion(),
      browser_instance_id: browserInstanceId || await d.browserInstanceId(),
    };
    const res = await request('POST', `${server_url}/v1/fleet/enroll`, { json: body });
    if (!res.ok) throw new AccountError(`enrollment failed: ${describe(res.status, res.body)}`, res.status);
    let enrolled: FleetEnrollResponse;
    try { enrolled = JSON.parse(res.body); } catch { throw new AccountError('enrollment answer could not be read'); }
    if (!enrolled?.device_id || !enrolled.device_token) throw new AccountError('enrollment answer had no device');
    const device: Device = {
      device_id: enrolled.device_id, device_token: enrolled.device_token, name: body.device_name,
      poll_interval_seconds: enrolled.poll_interval_seconds || 0,
    };
    const stored = await read();
    if (!stored?.refresh_token) throw new AccountError('signed out while enrolling');
    await write({ ...stored, user_id: enrolled.user_id, user_email: enrolled.user_email ?? null, device });
    return device;
  }

  /** Enroll this browser with the session already held (the retry after a failed enrollment, or "move to the extension"). */
  function enroll(browserInstanceId?: string): Promise<AccountState> {
    return serial(async () => { await enrollNow(browserInstanceId); return stateNow(); });
  }

  /** Revoke this browser's device and the session (best effort on the server), then clear the key. */
  function signOut(): Promise<{ ok: true; device_revoked: boolean; session_revoked: boolean }> {
    return serial(async () => {
      const stored = await read();
      let deviceRevoked = false;
      let sessionRevoked = false;
      if (stored?.refresh_token && stored.server_url) {
        const deviceId = stored.device?.device_id;
        try {
          const { server_url, token } = await userAccessToken();
          if (deviceId) {
            deviceRevoked = (await request('POST', `${server_url}/v1/fleet/devices/${encodeURIComponent(deviceId)}/revoke`, { bearer: token, json: {} })).ok;
          }
        } catch { /* offline or session gone: still forget locally */ }
        const latest = (await read()) || stored;
        try {
          sessionRevoked = latest.refresh_token
            ? (await request('POST', `${stored.server_url}/oauth/revoke`, { form: { token: latest.refresh_token } })).ok
            : false;
        } catch { /* best effort */ }
      }
      await d.storage.remove(STORAGE_KEY);
      return { ok: true as const, device_revoked: deviceRevoked, session_revoked: sessionRevoked };
    });
  }

  /** Forget this browser's device after the server revoked it (a 403 `device_revoked` on a check-in). Keeps the session. */
  async function forgetDevice(): Promise<void> {
    const stored = await read();
    if (stored?.refresh_token) await write({ ...stored, device: null });
  }

  /** The device credentials for check-ins; null when signed out or not enrolled. Worker code only. */
  async function getDeviceToken(): Promise<{ server_url: string; device_id: string; device_token: string; poll_interval_seconds: number } | null> {
    const stored = await read();
    if (!stored?.refresh_token || !stored.server_url || !stored.device) return null;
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
  /** Sign-in, enroll and sign-out run one after another. */
  function serial<T>(job: () => Promise<T>): Promise<T> {
    const next = tail.then(job, job);
    tail = next.catch(() => undefined);
    return next;
  }

  /**
   * The `account.*` calls of the Account page when no helper answers, as `{success, result|error}`.
   * Only the extension's own pages may ask: a content script or another extension gets nothing.
   */
  async function handleMessage(message: any, sender: { id?: string; url?: string }, runtimeId = (globalThis as any).chrome?.runtime?.id, origin = (globalThis as any).chrome?.runtime?.getURL?.('')): Promise<{ success: boolean; result?: unknown; error?: string }> {
    if (!runtimeId || sender?.id !== runtimeId || !origin || !sender.url?.startsWith(origin)) return { success: false, error: 'not allowed' };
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
        case 'account.sign_out': return { success: true, result: await signOut() };
        default: return { success: false, error: `unknown method: ${String(message?.method)}` };
      }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'account call failed' };
    }
  }

  return { signIn, enroll, refresh: userAccessToken, signOut, getDeviceToken, forgetDevice, state: stateNow, userAccessToken, handleMessage };
}

let instance: ReturnType<typeof createFleetAccount> | null = null;
const shared = () => (instance ||= createFleetAccount());

export const signIn = (params: SignInParams, browserInstanceId?: string) => shared().signIn(params, browserInstanceId);
export const enroll = (browserInstanceId?: string) => shared().enroll(browserInstanceId);
export const refresh = () => shared().refresh();
export const signOut = () => shared().signOut();
export const getDeviceToken = () => shared().getDeviceToken();
export const forgetDevice = () => shared().forgetDevice();
export const state = () => shared().state();
export const handleFleetAccountMessage = (message: any, sender: { id?: string; url?: string }) => shared().handleMessage(message, sender);
