// Sign in to RZN (backend docs/plans/browser-fleet/design.md section 3, BFL-T-0012).
// The server's own sign-in page opens in a tab as the public OAuth client `rzn-browser` with
// PKCE. Its last step returns to the extension's reserved address
// (https://<extension id>.chromiumapp.org/), which never loads: the tab is closed as soon as it
// reaches it, and the extension trades the code for a session and enrolls this browser (`account.sign_in`).
import type { RpcClient } from '../shared';

export const DEFAULT_SERVER_URL = 'https://app.rzn.ai';
export const CLIENT_ID = 'rzn-browser';

type Tabs = Pick<typeof chrome.tabs, 'create' | 'remove' | 'onUpdated' | 'onRemoved'> & Partial<Pick<typeof chrome.tabs, 'get'>>;

// Firefox (BFL-T-0055): the id is an email-like gecko id, so the address comes from
// identity.getRedirectURL() (https://<hash>.extensions.allizom.org/); the Chrome build has no
// `identity` permission and keeps the chromiumapp.org address.
export const redirectUri = (extensionId = chrome.runtime.id): string =>
  (globalThis as any).chrome?.identity?.getRedirectURL?.() || `https://${extensionId}.chromiumapp.org/`;

export function serverUrl(settings: { server_url?: string } | undefined): string {
  return (settings?.server_url || '').trim().replace(/\/+$/, '') || DEFAULT_SERVER_URL;
}

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const random = (n: number): string => b64url(crypto.getRandomValues(new Uint8Array(n)));

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = random(32);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(new Uint8Array(digest)) };
}

export function authorizeUrl(server: string, challenge: string, state: string, redirect: string): string {
  const url = new URL('/oauth/authorize', server);
  for (const [key, value] of Object.entries({
    response_type: 'code', client_id: CLIENT_ID, redirect_uri: redirect,
    code_challenge: challenge, code_challenge_method: 'S256', state,
  })) url.searchParams.set(key, value);
  return url.toString();
}

/** The code in `url` when it is the return address with our `state`; `null` while not there yet. */
export function codeFrom(url: string | undefined, redirect: string, state: string): string | null {
  if (!url || !url.startsWith(redirect)) return null;
  const params = new URL(url).searchParams;
  if (params.get('state') !== state) throw new Error('Sign-in answered a different request; try again.');
  const code = params.get('code');
  if (!code) throw new Error(params.get('error_description') || params.get('error') || 'Sign-in returned no code.');
  return code;
}

/** Open the sign-in tab and wait for its code. */
export function waitForCode(tabs: Tabs, url: string, redirect: string, state: string, existing?: number, opened?: (id: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    let tabId: number | undefined;
    const done = (finish: () => void) => {
      tabId = undefined;
      tabs.onUpdated.removeListener(onUpdated); tabs.onRemoved.removeListener(onRemoved); finish();
    };
    const onUpdated = (id: number, info: { url?: string }, tab?: { url?: string }) => {
      if (id !== tabId) return;
      try {
        const code = codeFrom(info.url || tab?.url, redirect, state);
        if (code === null) return;
        done(() => resolve(code));
      } catch (error) { done(() => reject(error)); }
      void tabs.remove(id);
    };
    const onRemoved = (id: number) => { if (id === tabId) done(() => reject(new Error('The sign-in tab was closed before signing in.'))); };
    tabs.onUpdated.addListener(onUpdated); tabs.onRemoved.addListener(onRemoved);
    const closed = () => done(() => reject(new Error('The sign-in tab was closed before signing in.')));
    const watch = (id: number) => {
      tabId = id;
      opened?.(id);
      // The return may have arrived while the dashboard was reloading.
      if (tabs.get) void tabs.get(id).then(tab => onUpdated(id, { url: tab.pendingUrl || tab.url }), closed);
    };
    if (existing !== undefined) watch(existing);
    else tabs.create({ url }).then(tab => tab.id === undefined ? closed() : watch(tab.id), error => done(() => reject(error)));
  });
}

// Tab-scoped: never persist the authorization code or replay a token exchange.
const key = 'rzn.signIn';
type Pending = { starting: string; enrolled: boolean } | { server: string; state: string; verifier: string; tabId: number } | { exchanging: number };
export const pendingSignIn = (): Pending | null => JSON.parse(globalThis.sessionStorage?.getItem(key) || 'null');
export const markStarting = (starting: string, enrolled: boolean) =>
  globalThis.sessionStorage?.setItem(key, JSON.stringify({ starting, enrolled }));
export const clearPending = () => globalThis.sessionStorage?.removeItem(key);
let active: Promise<unknown> | undefined;

export function signIn(server: string, call: RpcClient): Promise<unknown> {
  return active ??= run(server, call).finally(() => {
    active = undefined;
    clearPending();
  });
}

async function run(server: string, call: RpcClient) {
  const pending = pendingSignIn();
  if (pending && 'exchanging' in pending) {
    // Reload disconnected the reply port. The worker still owns enrollment.
    do {
      if ((await call('account.status', {})).signed_in) return;
      await new Promise(resolve => setTimeout(resolve, 1000));
    } while (Date.now() - pending.exchanging < 120_000);
    throw new Error('Sign-in did not finish.');
  }
  const redirect = redirectUri();
  let code: string;
  let verifier: string;
  if (pending && 'tabId' in pending) {
    ({ server, verifier } = pending);
    code = await waitForCode(chrome.tabs, '', redirect, pending.state, pending.tabId);
  } else {
    const pair = await pkce();
    verifier = pair.verifier;
    const state = random(16);
    code = await waitForCode(chrome.tabs, authorizeUrl(server, pair.challenge, state, redirect), redirect, state,
      undefined, tabId => sessionStorage.setItem(key, JSON.stringify({ server, verifier, state, tabId })));
  }
  sessionStorage.setItem(key, JSON.stringify({ exchanging: Date.now() }));
  return call('account.sign_in', { server_url: server, code, code_verifier: verifier, redirect_uri: redirect });
}
