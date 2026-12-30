import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountAccount } from '.';
import { JOBS_STATES } from '../../fleet/boot';
import { esc } from '../shared';
import { authorizeUrl, codeFrom, pkce, redirectUri, serverUrl, waitForCode } from './signin';
import { TestElement, TestRoot, route } from '../testDom';

const defaults = { cloud: false, local: true };
const signedIn = { signed_in: true, enrolled: true, user_email: 'me@example.com', user_id: 'u1', device_id: 'dev-1', device_name: 'mac', server_url: 'https://app.rzn.ai', fleet: { state: 'online', last_check_in_ms: 1 }, sources: defaults };

describe('Account tab', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('offers sign-in, not a server URL and code, when signed out', async () => {
    const root = new TestRoot(); const button = new TestElement(); root.children.set('[data-sign-in]', button);
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { signed_in: false, sources: defaults } : method === 'settings.get' ? { server_url: '' } : { runs: [] });
    const signIn = vi.fn().mockResolvedValue({ ok: true });
    const dispose = await mountAccount(root as any, call, route('account'), { signIn });
    expect(root.innerHTML).toContain('Sign in to RZN'); expect(root.innerHTML).not.toContain('app.rzn.ai'); expect(root.innerHTML).not.toContain('Enrollment code');
    expect(root.innerHTML).toContain('choose if RZN may do tasks');
    expect(root.innerHTML).toContain('data-local-source checked');
    expect(root.innerHTML).not.toContain('data-cloud-source');
    await button.fire('click');
    expect(signIn).toHaveBeenCalledWith('https://app.rzn.ai', call);
    dispose();
  });

  it('replaces sign-in immediately, then offers retry on failure', async () => {
    const root = new TestRoot();
    const button = new TestElement();
    root.children.set('[data-sign-in]', button);
    let fail!: (cause: Error) => void;
    const signIn = () => new Promise((_, reject) => { fail = reject; });
    const dispose = await mountAccount(root as any, vi.fn().mockResolvedValue({}), route('account'), { signIn });
    const pending = button.fire('click');
    expect(root.innerHTML).toContain('Signing in…');
    expect(root.innerHTML).not.toContain('data-sign-in');
    fail(new Error('Closed'));
    await pending;
    expect(root.innerHTML).toContain('Try again');
    expect(root.innerHTML).toContain('Couldn&#39;t sign in');
    dispose();
  });

  it('uses the Settings server override', async () => {
    const root = new TestRoot(); const button = new TestElement(); root.children.set('[data-sign-in]', button);
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { signed_in: false } : method === 'settings.get' ? { server_url: 'https://build1-api.rzn.ai/' } : { runs: [] });
    const signIn = vi.fn().mockResolvedValue({});
    const dispose = await mountAccount(root as any, call, route('account'), { signIn }); await button.fire('click');
    expect(signIn).toHaveBeenCalledWith('https://build1-api.rzn.ai', call); dispose();
  });

  it('shows who, this browser and sign out, in plain words', async () => {
    const root = new TestRoot();
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? signedIn : {});
    const dispose = await mountAccount(root as any, call, route('account'));
    for (const text of ['Account', 'Signed in as', 'me@example.com', 'This browser', 'mac', 'Connected', 'Sign out']) expect(root.innerHTML).toContain(text);
    expect(root.innerHTML).not.toMatch(/fleet|job|enrol|device id/i);
    dispose();
  });

  it('turns cloud and local workflows on or off independently in the Account page', async () => {
    const root = new TestRoot();
    const cloud = new TestElement(); root.children.set('[data-cloud-source]', cloud);
    const local = new TestElement(); root.children.set('[data-local-source]', local);
    const sources = { cloud: false, local: true };
    const call: any = vi.fn(async (method: string, params: { source: 'cloud' | 'local'; enabled: boolean }) => {
      if (method === 'account.status') return { ...signedIn, sources: { ...sources } };
      if (method === 'account.set_source') sources[params.source] = params.enabled;
      return {};
    });
    const dispose = await mountAccount(root as any, call, route('account'));
    expect(root.innerHTML).toContain('>Allow</button>');
    expect(root.innerHTML).toContain('RZN may not do tasks in this browser');
    expect(root.innerHTML).toContain('data-local-source checked');
    expect(call.mock.calls.map(([method]: [string]) => method)).not.toContain('account.set_source');
    await cloud.fire('click');
    expect(call).toHaveBeenCalledWith('account.set_source', { source: 'cloud', enabled: true });
    expect(root.innerHTML).toContain('RZN may do tasks in this browser');
    expect(root.innerHTML).toContain('data-local-source checked');
    local.checked = false;
    await local.fire('change');
    expect(call).toHaveBeenCalledWith('account.set_source', { source: 'local', enabled: false });
    expect(root.innerHTML).toContain('RZN may do tasks in this browser');
    expect(root.innerHTML).not.toContain('data-local-source checked');
    await cloud.fire('click');
    expect(call).toHaveBeenCalledWith('account.set_source', { source: 'cloud', enabled: false });
    expect(root.innerHTML).toContain('RZN may not do tasks in this browser');
    expect(root.innerHTML).not.toContain('data-local-source checked');
    dispose();
  });

  it('says an update is needed, with the download link, while still connected', async () => {
    const root = new TestRoot();
    const notice = { updateNeeded: true, minVersion: '0.2.0', downloadUrl: 'https://get.rzn.ai/ext.zip' };
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { ...signedIn, update_notice: notice } : {});
    const dispose = await mountAccount(root as any, call, route('account'));
    for (const text of ['Update needed', '0.2.0 or later', 'href="https://get.rzn.ai/ext.zip"', 'Connected']) expect(root.innerHTML).toContain(text);
    dispose();
  });

  it('says "Update RZN" with the join page when the browser cannot update itself', async () => {
    const root = new TestRoot();
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { ...signedIn, self_update: { manual: '2026.1204.1.1' } } : {});
    const dispose = await mountAccount(root as any, call, route('account'));
    for (const text of ['Update RZN', '2026.1204.1.1', 'href="https://app.rzn.ai/join"']) expect(root.innerHTML).toContain(text);
    dispose();
  });

  it('a browser revoked in the app is told and signs in again', async () => {
    const root = new TestRoot(); const button = new TestElement(); root.children.set('[data-sign-in]', button);
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { ...signedIn, fleet: { state: 'stopped_revoked' } } : method === 'settings.get' ? {} : { runs: [] });
    const signIn = vi.fn().mockResolvedValue({});
    const dispose = await mountAccount(root as any, call, route('account'), { signIn });
    expect(root.innerHTML).toContain('signed out from the app');
    await button.fire('click');
    expect(call).toHaveBeenCalledWith('account.sign_out', {}); expect(signIn).toHaveBeenCalled(); dispose();
  });
});

describe('Account tab, one device per browser', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a browser disconnected in the app reconnects with one click, without a new sign-in', async () => {
    const root = new TestRoot(); const button = new TestElement(); root.children.set('[data-add-browser]', button);
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { signed_in: false, machine_signed_in: true, user_email: 'me@example.com' } : {});
    const signIn = vi.fn();
    const dispose = await mountAccount(root as any, call, route('account'), { signIn });
    expect(root.innerHTML).toContain('Reconnect this browser'); expect(root.innerHTML).toContain('me@example.com');
    expect(root.innerHTML).not.toMatch(/computer|helper/i);
    await button.fire('click');
    expect(call).toHaveBeenCalledWith('account.add_browser', {}); expect(signIn).not.toHaveBeenCalled();
    dispose();
  });

  it('signs out this browser only; there is no helper move or computer-wide sign-out', async () => {
    vi.stubGlobal('confirm', () => true);
    const root = new TestRoot(); const one = new TestElement();
    root.children.set('[data-sign-out]', one);
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? signedIn : { ok: true });
    const dispose = await mountAccount(root as any, call, route('account'));
    expect(root.innerHTML).not.toMatch(/data-move-browser|data-sign-out-machine|Move this browser|helper/i);
    await one.fire('click'); expect(call).toHaveBeenCalledWith('account.sign_out', {});
    dispose();
  });
});

describe('sign-in flow', () => {
  const redirect = redirectUri('bogjdnehdficgkhklinmnbgiiofbamji');

  it('asks for a PKCE S256 code as client rzn-browser', async () => {
    const { verifier, challenge } = await pkce();
    expect(verifier.length).toBeGreaterThanOrEqual(43); expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const url = new URL(authorizeUrl('https://app.rzn.ai', challenge, 'st', redirect));
    expect(url.pathname).toBe('/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({ response_type: 'code', client_id: 'rzn-browser', redirect_uri: 'https://bogjdnehdficgkhklinmnbgiiofbamji.chromiumapp.org/', code_challenge: challenge, code_challenge_method: 'S256', state: 'st' });
    expect(serverUrl({ server_url: ' ' })).toBe('https://app.rzn.ai');
  });

  it('takes the code from the return address only, with our state', () => {
    expect(codeFrom('https://app.rzn.ai/oauth/authorize?x', redirect, 'st')).toBeNull();
    expect(codeFrom(`${redirect}?code=abc&state=st`, redirect, 'st')).toBe('abc');
    expect(() => codeFrom(`${redirect}?code=abc&state=other`, redirect, 'st')).toThrow('different request');
  });

  it('closes the sign-in tab when it reaches the return address', async () => {
    const updated: any[] = []; const removed: any[] = [];
    const tabs: any = { create: vi.fn().mockResolvedValue({ id: 7 }), remove: vi.fn().mockResolvedValue(undefined), onUpdated: { addListener: (f: any) => updated.push(f), removeListener: vi.fn() }, onRemoved: { addListener: (f: any) => removed.push(f), removeListener: vi.fn() } };
    const pending = waitForCode(tabs, 'https://app.rzn.ai/oauth/authorize', redirect, 'st');
    await Promise.resolve(); await Promise.resolve();
    updated[0](7, { url: 'https://app.rzn.ai/oauth/authorize' });
    updated[0](8, { url: `${redirect}?code=other&state=st` });
    updated[0](7, {}, { url: `${redirect}?code=abc&state=st` });
    await expect(pending).resolves.toBe('abc'); expect(tabs.remove).toHaveBeenCalledWith(7);
  });

  it('sign-in goes to the account client; settings are read through the settings client', async () => {
    const root = new TestRoot(); const button = new TestElement(); root.children.set('[data-sign-in]', button);
    const own: any = vi.fn(async (method: string) => method === 'account.status' ? { signed_in: false } : { ok: true });
    const settings: any = vi.fn(async () => ({ server_url: 'https://build1-api.rzn.ai' }));
    const signIn = vi.fn().mockResolvedValue({ ok: true });
    const dispose = await mountAccount(root as any, own, route('account'), { signIn, settings });
    await button.fire('click');
    expect(signIn).toHaveBeenCalledWith('https://build1-api.rzn.ai', own);
    expect(own.mock.calls.map(([m]: any) => m)).not.toContain('settings.get');
    dispose();
  });
});

describe('Account tab, why this browser takes no workflows', () => {
  it('says it signed out and with the switch off, in plain words, and nothing while it takes them', async () => {
    for (const [base, jobs] of [[{ signed_in: false }, JOBS_STATES.signed_out], [signedIn, JOBS_STATES.switched_off], [signedIn, JOBS_STATES.update_needed]] as const) {
      const root = new TestRoot();
      const dispose = await mountAccount(root as any, vi.fn(async () => ({ ...base, sources: { cloud: false, local: true }, fleet_jobs: jobs })) as any, route('account'));
      expect(root.innerHTML).toContain('data-jobs-state');
      expect(root.innerHTML).toContain(esc(jobs.message));
      dispose();
    }
    const root = new TestRoot();
    const dispose = await mountAccount(root as any, vi.fn(async () => ({ ...signedIn, sources: { cloud: true, local: true }, fleet_jobs: JOBS_STATES.taking })) as any, route('account'));
    expect(root.innerHTML).not.toContain('data-jobs-state');
    for (const { message } of Object.values(JOBS_STATES)) expect(message).not.toMatch(/fleet|job|enrol|device id/i);
    dispose();
  });

  it('paused has a Resume button, and only then', async () => {
    const root = new TestRoot(); const button = new TestElement(); root.children.set('[data-resume]', button);
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { ...signedIn, sources: { cloud: true, local: true }, paused: true, fleet_jobs: JOBS_STATES.paused } : { ok: true });
    const dispose = await mountAccount(root as any, call, route('account'));
    expect(root.innerHTML).toContain('data-resume');
    await button.fire('click');
    expect(call).toHaveBeenCalledWith('account.set_paused', { paused: false });
    dispose();
    const other = new TestRoot();
    const done = await mountAccount(other as any, vi.fn(async () => ({ ...signedIn, sources: { cloud: true, local: true }, paused: false })) as any, route('account'));
    expect(other.innerHTML).not.toContain('data-resume'); done();
  });

  it('a site waiting for a sign-in is named, and I\'ve signed in reports it', async () => {
    const root = new TestRoot();
    const button = Object.assign(new TestElement(), { dataset: { siteCleared: 'reddit' } }); root.all.set('[data-site-cleared]', [button]);
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { ...signedIn, fleet: { state: 'online', login_walls: ['reddit'] } } : { ok: true });
    const dispose = await mountAccount(root as any, call, route('account'));
    expect(root.innerHTML).toContain('Sign in to Reddit');
    await button.fire('click');
    expect(call).toHaveBeenCalledWith('account.site_cleared', { system: 'reddit' });
    dispose();
  });
});

describe('Account tab, accounts the person adds', () => {
  const fleetAccounts = (extra: any = {}) => ({ added: [], sites: [{ system: 'x', whoami: true }, { system: 'reddit', whoami: true }, { system: 'linkedin', whoami: true }, { system: 'bing', whoami: false }], setup_done: true, ...extra });
  const page = (fa: any, answers: Record<string, any> = {}) => {
    const root = new TestRoot();
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { ...signedIn, fleet_accounts: fa } : answers[method] ?? { ok: true });
    return { root, call };
  };
  const button = (root: TestRoot, selector: string, dataset: Record<string, string>) => { const el = Object.assign(new TestElement(), { dataset }); root.all.set(selector, [el]); return el; };
  const SAME = /RZN is in beta\. Use a spare account, not your main one\. Jobs run in your browser as that account and a site may limit or suspend it\./;

  it('lists the top sites each with Add and what it reads, and the beta disclaimer, reading nothing', async () => {
    const { root, call } = page(fleetAccounts());
    const dispose = await mountAccount(root as any, call, route('account'));
    for (const text of ['Add my X account', 'Add my Reddit account', 'Add my LinkedIn account', 'allows RZN to use this account', 'Opens x.com in a background tab and reads only your account name', 'Nothing is checked on its own', 'data-site-pick', 'rzn-sites']) expect(root.innerHTML).toContain(text);
    expect(root.innerHTML).toMatch(SAME);
    expect(call.mock.calls.map(([m]: any) => m).filter((m: string) => m.includes('check_site'))).toEqual([]);
    dispose();
  });

  it('keeps a slow check on its row and ignores another click', async () => {
    let finish!: (value: unknown) => void;
    const slow = new Promise(resolve => { finish = resolve; });
    const { root, call } = page(fleetAccounts({ setup_done: false }), { 'account.check_site': slow });
    const done = new TestElement(); root.children.set('[data-finish-setup]', done);
    const check = button(root, '[data-check]', { check: 'x' });
    const dispose = await mountAccount(root as any, call, route('account'));
    const pending = check.fire('click');
    expect(check.disabled).toBe(true);
    expect(done.disabled).toBe(true);
    expect(check.textContent).toBe('Checking…');
    await check.fire('click');
    expect(call.mock.calls.filter(([method]: any) => method === 'account.check_site')).toHaveLength(1);
    finish({ result: 'signed_in', handle: 'alice' });
    await pending;
    expect(done.disabled).toBe(false);
    expect(call).toHaveBeenCalledWith('account.add_site', { system: 'x', handle: 'alice', source: 'checked' });
    dispose();
  });

  it('adds in one press, waits for storage, then shows the account after Done and reload', async () => {
    const fa = fleetAccounts({ setup_done: false });
    let finish!: () => void;
    const saving = new Promise<void>(resolve => { finish = resolve; });
    const call: any = vi.fn(async (method: string, params: any) => {
      if (method === 'account.status') return { ...signedIn, fleet_accounts: fa };
      if (method === 'account.check_site') return { result: 'signed_in', handle: 'alice' };
      if (method === 'account.add_site') {
        await saving;
        fa.added.push({ ...params, state: 'active' });
      }
      if (method === 'account.finish_setup') fa.setup_done = true;
      return { ok: true };
    });
    const root = new TestRoot();
    const done = new TestElement(); root.children.set('[data-finish-setup]', done);
    const check = button(root, '[data-check]', { check: 'x' });
    const dispose = await mountAccount(root as any, call, route('account'));
    const pending = check.fire('click');
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith('account.add_site', { system: 'x', handle: 'alice', source: 'checked' }));
    expect(done.disabled).toBe(true);
    finish();
    await pending;
    expect(done.disabled).toBe(false);
    await done.fire('click');
    dispose();
    const reload = new TestRoot();
    const close = await mountAccount(reload as any, call, route('account'));
    expect(reload.innerHTML).toContain('alice · Added');
    expect(reload.innerHTML).toContain('data-remove-site="x"');
    expect(reload.innerHTML).not.toContain('data-finish-setup');
    expect(reload.innerHTML).not.toContain('data-check="x"');
    close();
  });

  it('requires explicit consent before replacing a signed-out account', async () => {
    const added = [{ system: 'x', handle: 'alice', state: 'logged_out' }];
    const { root, call } = page(fleetAccounts({ added }), { 'account.check_site': { result: 'signed_in', handle: 'bob' } });
    const check = button(root, '[data-check]', { check: 'x' });
    const use = button(root, '[data-use-found]', { useFound: 'x' });
    const dispose = await mountAccount(root as any, call, route('account'));
    await check.fire('click');
    expect(root.innerHTML).toContain('Signed in as bob, not alice');
    expect(call).not.toHaveBeenCalledWith('account.add_site', expect.anything());
    await use.fire('click');
    expect(call).toHaveBeenCalledWith('account.add_site', { system: 'x', handle: 'bob', source: 'checked' });
    dispose();
  });

  it('Not signed in comes with a sign-in link; busy and unsupported say so', async () => {
    for (const [outcome, text] of [
      [{ result: 'not_signed_in', login_url: 'https://x.com/i/flow/login' }, 'Sign in to X'],
      [{ result: 'busy' }, 'busy right now, try in a minute'],
      [{ result: 'unsupported' }, "Can't check this site yet"],
    ] as const) {
      const { root, call } = page(fleetAccounts(), { 'account.check_site': outcome });
      const check = button(root, '[data-check]', { check: 'x' });
      const dispose = await mountAccount(root as any, call, route('account'));
      await check.fire('click');
      expect(root.innerHTML).toContain(text);
      if (outcome.result === 'unsupported') expect(root.innerHTML).toContain('data-handle-input="x"');
      dispose();
    }
  });

  it('the typeahead adds a catalog site; one without a check takes a typed handle, saved as typed', async () => {
    const { root, call } = page(fleetAccounts());
    const pick = Object.assign(new TestElement(), { value: 'Bing' }); root.children.set('[data-site-pick]', pick);
    const add = new TestElement(); root.children.set('[data-pick-add]', add);
    const save = button(root, '[data-handle-save]', { handleSave: 'bing' });
    const dispose = await mountAccount(root as any, call, route('account'));
    expect(root.innerHTML).toContain('<option value="bing">');
    await add.fire('click');
    expect(root.innerHTML).toContain('data-site-row="bing"');
    expect(root.innerHTML).toContain('data-handle-input="bing"');
    expect(root.innerHTML).toContain('Added by you, not checked');
    expect(root.innerHTML).not.toContain('data-check="bing"');
    const input = Object.assign(new TestElement(), { value: 'Me' }); root.children.set('[data-handle-input="bing"]', input);
    await save.fire('click');
    expect(call).toHaveBeenCalledWith('account.add_site', { system: 'bing', handle: 'Me', source: 'typed' });
    dispose();
  });

  it('shows added accounts with Remove, and the confirm and signed-out states', async () => {
    const added = [
      { system: 'x', handle: 'alice', source: 'checked', state: 'active', checked_at: 1 },
      { system: 'reddit', handle: 'bob', source: 'checked', state: 'confirm', seen_handle: 'carol', checked_at: 1 },
      { system: 'linkedin', handle: 'jane', source: 'checked', state: 'logged_out', checked_at: 1 },
      { system: 'bing', handle: 'me', source: 'typed', state: 'active', checked_at: 1 },
    ];
    const { root, call } = page(fleetAccounts({ added }));
    const remove = button(root, '[data-remove-site]', { removeSite: 'x' });
    const dispose = await mountAccount(root as any, call, route('account'));
    for (const text of ['alice · Added', 'Signed in as carol, not bob', 'Use carol', 'jane is signed out', 'Sign in to LinkedIn', 'press Retry', 'me · Added by you, not checked', 'data-remove-site="bing"']) expect(root.innerHTML).toContain(text);
    await remove.fire('click');
    expect(call).toHaveBeenCalledWith('account.remove_site', { system: 'x' });
    dispose();
  });

  it('the setup screen has the notification switch, on by default, and saves a change', async () => {
    const root = new TestRoot();
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { ...signedIn, fleet_accounts: fleetAccounts({ setup_done: false }), notify: true } : { ok: true });
    const box = new TestElement(); root.children.set('[data-notify]', box);
    const dispose = await mountAccount(root as any, call, route('account'));
    expect(root.innerHTML).toContain('Notify me when RZN needs me'); expect(root.innerHTML).toContain('data-notify checked');
    box.checked = false; await box.fire('change');
    expect(call).toHaveBeenCalledWith('account.set_notify', { on: false });
    dispose();
  });

  describe('setup screen email switch', () => {
    const setup = async (own: any) => {
      const root = new TestRoot();
      const box = new TestElement(); root.children.set('[data-email-alerts]', box);
      const dispose = await mountAccount(root as any, own, route('account'));
      return { root, box, dispose };
    };
    const ownWith = (email: (method: string) => any) => vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { ...signedIn, fleet_accounts: fleetAccounts({ setup_done: false }) } : email(method));

    it('is off by default and saves a change through the extension', async () => {
      const own = ownWith(m => m === 'account.get_email_alerts' ? { available: true, enabled: false } : { available: true, enabled: true });
      const { root, box, dispose } = await setup(own);
      expect(root.innerHTML).toContain('Email me if my browser stops working for RZN'); expect(root.innerHTML).not.toContain('data-email-alerts checked'); expect(root.innerHTML).not.toContain('data-email-alerts disabled');
      box.checked = true; await box.fire('change');
      expect(own).toHaveBeenCalledWith('account.set_email_alerts', { enabled: true });
      dispose();
    });

    it('is disabled with a note when the extension is not signed in, and when the read fails', async () => {
      const a = await setup(ownWith(() => ({ available: false })));
      expect(a.root.innerHTML).toContain('data-email-alerts disabled'); expect(a.root.innerHTML).toContain('Available once'); a.dispose();
      const b = await setup(ownWith(m => { if (m === 'account.get_email_alerts') throw new Error('RZN answered 503.'); return {}; }));
      expect(b.root.innerHTML).toContain('data-email-alerts disabled'); expect(b.root.innerHTML).toContain('RZN answered 503.'); b.dispose();
    });

    it('keeps the switch selected when the save fails', async () => {
      const own = ownWith(m => { if (m === 'account.set_email_alerts') throw new Error('No verified email on this account.'); return { available: true, enabled: false }; });
      const { root, box, dispose } = await setup(own);
      box.checked = true; await box.fire('change'); await new Promise(r => setTimeout(r, 0));
      expect(box.checked).toBe(true); expect(box.disabled).toBe(false);
      dispose();
    });
  });

  it('the setup screen after the first sign-in has the accounts and the disclaimer, and Done finishes it', async () => {
    const { root, call } = page(fleetAccounts({ setup_done: false }));
    const done = new TestElement(); root.children.set('[data-finish-setup]', done);
    const dispose = await mountAccount(root as any, call, route('account'));
    expect(root.innerHTML).toContain('Add your accounts'); expect(root.innerHTML).toContain('data-check="x"'); expect(root.innerHTML).toMatch(SAME);
    expect(root.innerHTML).toContain('>Allow</button>');
    await done.fire('click');
    expect(call).toHaveBeenCalledWith('account.finish_setup', {});
    dispose();
  });
});
