import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountError, createFleetAccount, STORAGE_KEY } from './account';

type Call = { url: string; method: string; headers: Record<string, string>; body: string };

const SECRETS = ['ACC1', 'REF1', 'ACC2', 'REF2', 'fld_secret', 'ONETIME'];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** A fake server: `routes` keyed by path; the last matching entry answers each call (or a function). */
function harness(routes: Record<string, (call: Call) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const store: Record<string, any> = {};
  const storage = {
    get: async (key: string) => (key in store ? { [key]: structuredClone(store[key]) } : {}),
    set: async (items: Record<string, any>) => { Object.assign(store, structuredClone(items)); },
    remove: async (key: string) => { delete store[key]; },
  };
  const fetchMock = vi.fn(async (input: any, init: any) => {
    const url = String(input);
    const call: Call = { url, method: init.method, headers: init.headers, body: init.body };
    calls.push(call);
    const handler = routes[new URL(url).pathname];
    if (!handler) return json(404, { error: { code: 'not_found', message: 'no route' } });
    return handler(call);
  });
  let clock = 1_000_000;
  const account = createFleetAccount({
    fetch: fetchMock as any, storage, now: () => clock,
    browserInstanceId: async () => 'b1b1b1b1-0000-4000-8000-000000000001',
    extensionVersion: () => '9.9.9', deviceName: () => 'Chrome on Mac', platform: () => 'macos',
  });
  return { account, calls, store, advance: (ms: number) => { clock += ms; }, fetchMock };
}

const TRADE = { grant_type: 'authorization_code' };
const params = { server_url: 'https://app.rzn.ai/', code: 'authcode', code_verifier: 'ver', redirect_uri: 'https://ext.chromiumapp.org/' };
const form = (call: Call) => Object.fromEntries(new URLSearchParams(call.body));

const happy = (extra: Record<string, (call: Call) => Response | Promise<Response>> = {}) => ({
  '/oauth/token': (call: Call) => {
    const f = form(call);
    return f.grant_type === 'refresh_token'
      ? json(200, { access_token: 'ACC2', refresh_token: 'REF2', expires_in: 3600 })
      : json(200, { access_token: 'ACC1', refresh_token: 'REF1', expires_in: 3600 });
  },
  '/v1/fleet/enrollment-codes': () => json(200, { code: 'ONETIME', expires_at_ms: 1 }),
  '/v1/fleet/enroll': () => json(200, { device_id: 'dev_1', device_token: 'fld_secret', user_id: 'usr_1', user_email: 'me@example.com', poll_interval_seconds: 45 }),
  '/v1/fleet/devices/dev_1/revoke': () => json(200, {}),
  '/oauth/revoke': () => json(200, {}),
  ...extra,
});

afterEach(() => vi.restoreAllMocks());

describe('fleet account (BFL-T-0034)', () => {
  it('A1: signs in, enrolls with the helper\'s request fields and stores the device token', async () => {
    const { account, calls, store } = harness(happy());
    const state = await account.signIn(params);
    expect(state).toMatchObject({ signed_in: true, enrolled: true, user_email: 'me@example.com', device_id: 'dev_1', server_url: 'https://app.rzn.ai' });
    expect(calls.map(c => new URL(c.url).pathname)).toEqual(['/oauth/token', '/v1/fleet/enrollment-codes', '/v1/fleet/enroll']);
    expect(form(calls[0])).toEqual({ ...TRADE, code: 'authcode', redirect_uri: params.redirect_uri, client_id: 'rzn-browser', code_verifier: 'ver' });
    expect(calls[1].headers.authorization).toBe('Bearer ACC1');
    expect(calls[2].headers.authorization).toBeUndefined();
    expect(JSON.parse(calls[2].body)).toEqual({
      code: 'ONETIME', device_name: 'Chrome on Mac', platform: 'macos', capabilities: ['fleet_poll', 'extension_actor'],
      cli_version: 'extension', extension_version: '9.9.9', browser_instance_id: 'b1b1b1b1-0000-4000-8000-000000000001',
    });
    expect(store[STORAGE_KEY].device.device_token).toBe('fld_secret');
    expect(Object.keys(store)).toEqual([STORAGE_KEY]);
    expect(await account.getDeviceToken()).toEqual({ server_url: 'https://app.rzn.ai', device_id: 'dev_1', device_token: 'fld_secret', poll_interval_seconds: 45 });
  });

  it('A2: tokens never reach the log, the state or the page-facing answers', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
    const { account, store } = harness(happy());
    const origin = 'chrome-extension://ext/';
    const own = { id: 'ext', url: `${origin}dashboard.html` };
    const answers = [
      await account.handleMessage({ method: 'account.sign_in', params }, own, 'ext', origin),
      await account.handleMessage({ method: 'account.status' }, own, 'ext', origin),
      await account.handleMessage({ method: 'account.add_browser', params: {} }, own, 'ext', origin),
    ];
    const everything = JSON.stringify([answers, await account.state()]);
    for (const secret of SECRETS) expect(everything).not.toContain(secret);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(store[STORAGE_KEY].refresh_token).toBe('REF1');
    // A content script (a page's url), another extension, or a page asking from outside is refused.
    for (const sender of [{ id: 'ext', url: 'https://evil.example/' }, { id: 'ext', url: 'chrome-extension://ext.evil/' }, { id: 'other', url: `${origin}x` }, {}]) {
      expect(await account.handleMessage({ method: 'account.status' }, sender, 'ext', origin)).toEqual({ success: false, error: 'not allowed' });
    }
  });

  it('untrusted_context_denied: a page cannot sign in by forging sender fields in its message', async () => {
    const {account, calls, store} = harness(happy());
    const origin = 'chrome-extension://ext/';
    const reply = await account.handleMessage({
      method: 'account.sign_in',
      params: {...params, sender: {id: 'ext', url: origin + 'dashboard.html'}},
    }, {id: 'ext', url: 'https://fixture.invalid/form'}, 'ext', origin);
    expect(reply).toEqual({success: false, error: 'not allowed'});
    expect(calls).toEqual([]);
    expect(store).toEqual({});
  });

  it('nested_credentials_redacted: account refuses to echo the server response', async () => {
    const { account } = harness(happy({ '/v1/fleet/enroll': () => json(403, { error: { code: 'forbidden', message: 'device limit reached: ACC1 REF1', nested: { device_token: 'fld_secret' } } }) }));
    const error = await account.signIn(params).catch(e => e);
    expect(error).toBeInstanceOf(AccountError);
    expect(error.message).toBe('enrollment failed: server returned HTTP 403');
    for (const secret of SECRETS) expect(error.message).not.toContain(secret);
  });

  it('A4: a refused trade shows the HTTP status and stores nothing', async () => {
    const { account, store, calls } = harness(happy({ '/oauth/token': () => json(400, { error: 'invalid_grant', error_description: 'code already used' }) }));
    await expect(account.signIn(params)).rejects.toThrow('sign-in refused: server returned HTTP 400');
    expect(store).toEqual({});
    expect(calls).toHaveLength(1);
    expect((await account.state()).signed_in).toBe(false);
  });

  it('A4: network down on the trade stores nothing', async () => {
    const { account, store, fetchMock } = harness(happy());
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(account.signIn(params)).rejects.toThrow(/could not reach app\.rzn\.ai/);
    expect(store).toEqual({});
  });

  it('A4: a non-https server is refused before any request', async () => {
    const { account, fetchMock } = harness(happy());
    await expect(account.signIn({ ...params, server_url: 'http://app.rzn.ai' })).rejects.toThrow(/https/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('A4: failed enrollment after a good trade keeps the session, is not signed in, and retries', async () => {
    let enrollWorks = false;
    const { account, store, calls } = harness(happy({
      '/v1/fleet/enroll': () => (enrollWorks
        ? json(200, { device_id: 'dev_1', device_token: 'fld_secret', user_id: 'usr_1', user_email: 'me@example.com' })
        : json(503, { error: { code: 'unavailable', message: 'try later' } })),
    }));
    await expect(account.signIn(params)).rejects.toThrow('enrollment failed: server returned HTTP 503');
    expect(store[STORAGE_KEY].refresh_token).toBe('REF1');
    expect(await account.state()).toMatchObject({ signed_in: false, machine_signed_in: true, enrolled: false, device_id: null });
    expect(await account.getDeviceToken()).toBeNull();
    enrollWorks = true;
    const before = calls.length;
    expect(await account.enroll()).toMatchObject({ signed_in: true, enrolled: true, device_id: 'dev_1' });
    // Retry reuses the stored session: no second code trade.
    expect(calls.slice(before).map(c => new URL(c.url).pathname)).toEqual(['/v1/fleet/enrollment-codes', '/v1/fleet/enroll']);
  });

  it('refresh stores the rotated token before the new one is used, one refresh at a time', async () => {
    const seen: string[] = [];
    const { account, store, advance } = harness(happy({
      '/oauth/token': async (call) => {
        const f = form(call);
        if (f.grant_type === 'refresh_token') { seen.push(f.refresh_token); await Promise.resolve(); return json(200, { access_token: 'ACC2', refresh_token: 'REF2', expires_in: 3600 }); }
        return json(200, { access_token: 'ACC1', refresh_token: 'REF1', expires_in: 3600 });
      },
      '/v1/fleet/enrollment-codes': (call) => {
        // By the time the new access token is used the rotated refresh token is already stored.
        if (call.headers.authorization === 'Bearer ACC2') expect(store[STORAGE_KEY].refresh_token).toBe('REF2');
        return json(200, { code: 'ONETIME' });
      },
    }));
    await account.signIn(params);
    advance(2 * 3600 * 1000);
    const [a, b] = await Promise.all([account.refresh(), account.refresh()]);
    expect(a.token).toBe('ACC2'); expect(b.token).toBe('ACC2');
    expect(seen).toEqual(['REF1']);
    expect(store[STORAGE_KEY].refresh_token).toBe('REF2');
    await account.enroll();
  });

  it('A4: a rejected refresh signs the browser out and stops it checking in', async () => {
    const { account, store, advance } = harness(happy({
      '/oauth/token': (call) => (form(call).grant_type === 'refresh_token'
        ? json(400, { error: 'invalid_grant', error_description: 'refresh token revoked' })
        : json(200, { access_token: 'ACC1', refresh_token: 'REF1', expires_in: 3600 })),
    }));
    await account.signIn(params);
    advance(2 * 3600 * 1000);
    await expect(account.refresh()).rejects.toThrow('sign-in refused: server returned HTTP 400');
    expect(await account.getDeviceToken()).toBeNull();
    expect(await account.state()).toMatchObject({ signed_in: false, machine_signed_in: false, enrolled: false, notice: 'Your RZN session ended. Sign in again.' });
    expect(JSON.stringify(store)).not.toMatch(/REF1|fld_secret|ACC1/);
  });

  it('A4: a refresh that cannot reach the server keeps the session', async () => {
    const { account, fetchMock, advance } = harness(happy());
    await account.signIn(params);
    advance(2 * 3600 * 1000);
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await expect(account.refresh()).rejects.toThrow(/could not reach/);
    expect((await account.state()).signed_in).toBe(true);
    expect(await account.getDeviceToken()).not.toBeNull();
  });

  it('A3: sign-out revokes this browser\'s device and the session, then clears the key', async () => {
    const { account, calls, store } = harness(happy());
    await account.signIn(params);
    const before = calls.length;
    expect(await account.signOut()).toEqual({ ok: true, device_revoked: true, session_revoked: true });
    const out = calls.slice(before);
    expect(out.map(c => new URL(c.url).pathname)).toEqual(['/v1/fleet/devices/dev_1/revoke', '/oauth/revoke']);
    expect(out[0].headers.authorization).toBe('Bearer ACC1');
    expect(form(out[1])).toEqual({ token: 'REF1' });
    expect(store).toEqual({});
    expect(await account.getDeviceToken()).toBeNull();
    expect((await account.state()).signed_in).toBe(false);
  });

  it('A3: sign-out offline still forgets everything locally', async () => {
    const { account, store, fetchMock } = harness(happy());
    await account.signIn(params);
    fetchMock.mockRejectedValue(new TypeError('offline'));
    expect(await account.signOut()).toEqual({ ok: true, device_revoked: false, session_revoked: false });
    expect(store).toEqual({});
  });

  it('forgetDevice drops a server-revoked device and keeps the session for a re-enroll', async () => {
    const { account } = harness(happy());
    await account.signIn(params);
    await account.forgetDevice('dev_1','https://app.rzn.ai');
    expect(await account.getDeviceToken()).toBeNull();
    expect(await account.state()).toMatchObject({ signed_in: false, machine_signed_in: true });
  });

  it('not signed in: no access token', async () => {
    const { account } = harness(happy());
    await expect(account.userAccessToken()).rejects.toThrow('not signed in');
  });
});

describe('extension-owned helper access', () => {
  const route = {browser:'b1b1b1b1-0000-4000-8000-000000000001', device:'dev_1'};
  const save = {...route, op:'capture', index:'reading', source:'main', items:[{key:'page'}]};
  it('saves after one login, refreshes in the worker, and never relays a reflected body', async () => {
    const {account, calls, advance} = harness(happy({
      '/api/indexes/reading/sources/main/items': () => json(202,{job_id:'ACC2'}),
      '/v1/fleet/catalog': () => json(403,{message:'fld_secret'}),
    }));
    await account.signIn(params);
    advance(3600_000);
    expect(await account.helperRequest(save)).toEqual({status:202});
    expect(calls.at(-1)?.headers.authorization).toBe('Bearer ACC2');
    expect(await account.helperRequest({...route,op:'catalog'})).toEqual({status:403});
    expect(calls.at(-1)?.headers.authorization).toBe('Bearer fld_secret');
    const state = await account.helperRequest({...route,op:'status'});
    for (const secret of SECRETS) expect(JSON.stringify(state)).not.toContain(secret);
    await account.signOut();
    const count = calls.length;
    expect(await account.helperRequest(save)).toEqual({status:401,retired:true});
    expect(calls).toHaveLength(count);
  });

  it.each([202,401])('refreshes once on a rejected save and returns the retry status %s', async status => {
    let attempts = 0;
    const {account, calls} = harness(happy({
      '/api/indexes/reading/sources/main/items': () => json(++attempts === 1 ? 401 : status,{}),
    }));
    await account.signIn(params);
    expect(await account.helperRequest(save)).toEqual({status});
    expect(attempts).toBe(2);
    expect(calls.at(-1)?.headers.authorization).toBe('Bearer ACC2');
    expect(calls.filter(c => form(c).grant_type === 'refresh_token')).toHaveLength(1);
  });

  it('serializes revocation with a save rotation and ignores stale device removal', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => release = resolve);
    const {account,store,advance,calls} = harness(happy({
      '/oauth/token': async c => {
        if (form(c).grant_type === 'refresh_token') await pending;
        return happy()['/oauth/token'](c);
      },
    }));
    await account.signIn(params);
    expect(await account.forgetDevice('old','https://app.rzn.ai')).toBe(false);
    advance(3600_000);
    const saving = account.helperRequest(save);
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    const revoke = account.forgetDevice('dev_1','https://app.rzn.ai');
    await vi.waitFor(async () => expect(await account.getDeviceToken()).toBeNull());
    expect((await account.helperRequest(save)).status).not.toBe(200);
    release();
    await Promise.all([saving,revoke]);
    expect(store[STORAGE_KEY]).toMatchObject({device:null, refresh_token:'REF2'});
    expect(calls).toHaveLength(4);
  });

  it.each(['out first','removal first','removal only'])('stalled rotation: %s', async order => {
    const {account,advance,fetchMock,store} = harness(happy());
    await account.signIn(params);
    advance(3600_000);
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce(new Response(new ReadableStream()));
      const rotating = account.refresh().catch(()=>null);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      const remove = () => account.forgetDevice('dev_1','https://app.rzn.ai');
      if (order === 'removal only') {
        const removing = remove();
        await vi.advanceTimersByTimeAsync(15000);
        await Promise.all([rotating,removing]);
        expect(await account.state()).toMatchObject({machine_signed_in:false,notice:expect.stringContaining('Sign in again')});
      } else {
        const first = order === 'out first' ? account.signOut() : remove();
        await Promise.resolve();
        const second = order === 'out first' ? remove() : account.signOut();
        await vi.advanceTimersByTimeAsync(0);
        expect(store).toEqual({});
        await Promise.all([first,second,rotating]);
        expect(store).toEqual({});
      }
    } finally { vi.useRealTimers(); }
  });

  it.each(['save','enroll'])('stops a pending %s on either teardown', async work => {
    for (const out of [false,true]) {
      const {account,fetchMock,store} = harness(happy());
      await account.signIn(params);
      fetchMock.mockImplementationOnce(()=>new Promise<Response>(()=>{}));
      const pending = work === 'save' ? account.helperRequest(save) : account.enroll().catch(()=>null);
      await vi.waitFor(()=>expect(fetchMock).toHaveBeenCalledTimes(4));
      if (out) await account.signOut();
      else await account.forgetDevice('dev_1','https://app.rzn.ai');
      expect(await pending).toEqual(work === 'save' ? {status:0} : null);
      if (out) expect(store).toEqual({});
      else expect(store[STORAGE_KEY]).toMatchObject({device:null,refresh_token:'REF1'});
    }
  });

  it('queues enrollment behind a rotating save and rejects the old device retry', async () => {
    let replacement = false;
    const {account,advance,fetchMock,store,calls} = harness(happy({
      '/v1/fleet/enroll': () => json(200,{device_id: replacement ? 'new' : 'dev_1',device_token:'new-secret'}),
      '/api/indexes/reading/sources/main/items': () => json(401,{}),
    }));
    await account.signIn(params);
    advance(3600_000);
    let release!: (response:Response)=>void;
    fetchMock.mockImplementationOnce(()=>new Promise<Response>(resolve=>release=resolve));
    const saving = account.helperRequest(save);
    await vi.waitFor(()=>expect(fetchMock).toHaveBeenCalledTimes(4));
    replacement = true;
    const enrolling = account.enroll();
    release(json(200,{access_token:'ACC2',refresh_token:'REF2',expires_in:3600}));
    await Promise.all([saving,enrolling]);
    expect(store[STORAGE_KEY]).toMatchObject({refresh_token:'REF2',device:{device_id:'new'}});
    expect(fetchMock.mock.calls.filter(([,init])=>new URLSearchParams(init.body).get('grant_type')==='refresh_token')).toHaveLength(1);
    expect(calls.filter(c=>c.url.endsWith('/items')).length).toBeLessThanOrEqual(1);
    expect((await account.helperRequest(save)).retired).toBe(true);
  });

  it('bounds body reads and interrupts refresh before waiting for remote sign-out', async () => {
    const {account,fetchMock,advance,store} = harness(happy());
    const stalled = () => new Response(new ReadableStream());
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce(stalled());
      const expired = expect(account.signIn(params)).rejects.toThrow(/could not reach/);
      await vi.advanceTimersByTimeAsync(15000);
      await expired;
      await account.signIn(params);
      advance(3600_000);
      fetchMock.mockResolvedValueOnce(stalled()).mockResolvedValueOnce(stalled());
      const refresh = account.refresh().catch(()=>null);
      await vi.advanceTimersByTimeAsync(0);
      const out = account.signOut();
      await vi.advanceTimersByTimeAsync(0);
      expect(store).toEqual({});
      await vi.advanceTimersByTimeAsync(15000);
      await Promise.all([refresh,out]);
      expect(fetchMock.mock.calls.at(-1)?.[0]).toMatch(/oauth\/revoke$/);
    } finally { vi.useRealTimers(); }
  });

  it('signing out one profile leaves the other working', async () => {
    const first = harness(happy()).account;
    const second = harness(happy({'/v1/fleet/catalog': () => json(200, {workflows:[]})})).account;
    await Promise.all([first.signIn(params), second.signIn(params)]);
    await first.signOut();
    expect(await first.helperRequest({...route,op:'catalog'})).toEqual({status:401});
    expect(await second.helperRequest({...route,op:'catalog'})).toEqual({status:200,data:{workflows:[]}});
  });

  it('refuses enrollment metadata reflecting a credential', async () => {
    const {account} = harness(happy({
      '/v1/fleet/enroll': () => json(200,{device_id:'dev_1', device_token:'fld_secret', user_id:'ACC1'}),
    }));
    await expect(account.signIn(params)).rejects.toThrow('invalid enrollment identity');
    expect((await account.state()).user_id).toBeNull();
  });

  it('only sends a repair from the original server, profile and enrollment', async () => {
    const {account, calls} = harness(happy({'/v1/fleet/candidates': () => json(201,{candidate_id:'id'})}));
    await account.signIn(params);
    const proposal = {...route, op:'proposal', server:'https://app.rzn.ai', candidate:{reason:'fix'}};
    for (const change of [{server:undefined},{server:'https://elsewhere.example'},{browser:'b'},{device:'old'}]) {
      await account.helperRequest({...proposal,...change});
    }
    expect(calls).toHaveLength(3);
    expect(await account.helperRequest(proposal)).toEqual({status:200,data:{candidate_id:'id'}});
  });

  it('rejects other profiles, replaced devices, arbitrary routes and page requests', async () => {
    const {account,calls} = harness(happy());
    await account.signIn(params);
    for (const change of [{browser:'other'}, {device:'old'}, {op:'fetch'}, {index:'..'}]) {
      expect((await account.helperRequest({...save,...change})).status).not.toBe(200);
    }
    const reply = await account.handleMessage({method:'rzn_account_request',params:save},
      {id:'ext',url:'https://page.invalid/'},'ext','chrome-extension://ext/');
    expect(reply.success).toBe(false);
    expect(calls).toHaveLength(3);
  });
});
