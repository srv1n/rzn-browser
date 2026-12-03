import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountAccount } from '.';
import { authorizeUrl, codeFrom, pkce, redirectUri, serverUrl, waitForCode } from './signin';
import { TestElement, TestRoot, route } from '../testDom';

const signedIn = { signed_in: true, enrolled: true, user_email: 'me@example.com', user_id: 'u1', device_id: 'dev-1', device_name: 'mac', server_url: 'https://app.rzn.ai', fleet: { state: 'polling', last_poll_ms: 1 } };

describe('Account tab', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('offers sign-in, not a server URL and code, when signed out', async () => {
    const root = new TestRoot(); const button = new TestElement(); root.children.set('[data-sign-in]', button);
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { signed_in: false } : method === 'settings.get' ? { server_url: '' } : { runs: [] });
    const signIn = vi.fn().mockResolvedValue({ ok: true });
    const dispose = await mountAccount(root as any, call, route('account'), { signIn });
    expect(root.innerHTML).toContain('Sign in to RZN'); expect(root.innerHTML).not.toContain('app.rzn.ai'); expect(root.innerHTML).not.toContain('Enrollment code');
    await button.fire('click');
    expect(signIn).toHaveBeenCalledWith('https://app.rzn.ai', call);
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
    expect(root.innerHTML).not.toMatch(/fleet|job|enrol|device id|workflow/i);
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

  it('a second browser on a signed-in computer is added with one click', async () => {
    const root = new TestRoot(); const button = new TestElement(); root.children.set('[data-add-browser]', button);
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { signed_in: false, machine_signed_in: true, user_email: 'me@example.com' } : {});
    const signIn = vi.fn();
    const dispose = await mountAccount(root as any, call, route('account'), { signIn });
    expect(root.innerHTML).toContain('Add this browser'); expect(root.innerHTML).toContain('me@example.com');
    await button.fire('click');
    expect(call).toHaveBeenCalledWith('account.add_browser', {}); expect(signIn).not.toHaveBeenCalled();
    dispose();
  });

  it('shows and saves the account this browser holds on each site', async () => {
    const root = new TestRoot(); const save = Object.assign(new TestElement(), { dataset: { siteSave: 'reddit' } });
    const input = Object.assign(new TestElement(), { value: 'u/Me' });
    root.all.set('[data-site-save]', [save]); root.children.set('[data-site-input="reddit"]', input);
    const accounts = [{ system: 'x', account: 'sarav', source: 'whoami', checked_at_ms: 1 }];
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { ...signedIn, accounts } : { ok: true });
    const dispose = await mountAccount(root as any, call, route('account'));
    for (const text of ['Sites', 'X', 'sarav', 'Found by RZN', 'Reddit', 'LinkedIn']) expect(root.innerHTML).toContain(text);
    await save.fire('click');
    expect(call).toHaveBeenCalledWith('account.set_site_account', { system: 'reddit', account: 'u/Me' });
    dispose();
  });

  it('signs out this browser, or every browser on the computer', async () => {
    vi.stubGlobal('confirm', () => true);
    const root = new TestRoot(); const one = new TestElement(); const all = new TestElement();
    root.children.set('[data-sign-out]', one); root.children.set('[data-sign-out-machine]', all);
    const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? signedIn : { ok: true });
    const dispose = await mountAccount(root as any, call, route('account'));
    await one.fire('click'); expect(call).toHaveBeenCalledWith('account.sign_out', {});
    await all.fire('click'); expect(call).toHaveBeenCalledWith('account.sign_out', { machine: true });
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

  it('with no broker connected, the extension holds the account and sign-in goes to it', async () => {
    const root = new TestRoot(); const button = new TestElement(); root.children.set('[data-sign-in]', button);
    const unreachable = Object.assign(new Error('Supervisor unreachable'), { name: 'SupervisorUnreachable' });
    const helper: any = vi.fn(async () => { throw unreachable; });
    const standalone: any = vi.fn(async (method: string) => method === 'account.status' ? { signed_in: false, server_url: 'https://app.rzn.ai' } : { ok: true });
    const signIn = vi.fn().mockResolvedValue({ ok: true });
    const dispose = await mountAccount(root as any, helper, route('account'), { signIn, standalone });
    expect(root.innerHTML).toContain('Sign in to RZN');
    await button.fire('click');
    expect(signIn).toHaveBeenCalledWith('https://app.rzn.ai', standalone);
    dispose();
  });

  it('a helper-enrolled browser can move to the extension: helper signs out, then the extension signs in', async () => {
    const root = new TestRoot(); const move = new TestElement(); root.children.set('[data-move-browser]', move);
    vi.stubGlobal('confirm', () => true);
    const helper: any = vi.fn(async (method: string) => method === 'account.status' ? { ...signedIn } : method === 'settings.get' ? { server_url: '' } : { ok: true });
    const standalone: any = vi.fn(async () => ({ signed_in: false }));
    const signIn = vi.fn().mockResolvedValue({ ok: true });
    const dispose = await mountAccount(root as any, helper, route('account'), { signIn, standalone });
    expect(root.innerHTML).toContain('Move this browser to the extension');
    await move.fire('click');
    expect(helper).toHaveBeenCalledWith('account.sign_out', {});
    expect(signIn).toHaveBeenCalledWith('https://app.rzn.ai', standalone);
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

  it('lists the top sites each with Check and what it reads, and the beta disclaimer, reading nothing', async () => {
    const { root, call } = page(fleetAccounts());
    const dispose = await mountAccount(root as any, call, route('account'));
    for (const text of ['data-check="x"', 'data-check="reddit"', 'data-check="linkedin"', 'Opens x.com in a background tab and reads only your handle.', 'data-site-pick', 'rzn-sites']) expect(root.innerHTML).toContain(text);
    expect(root.innerHTML).toMatch(SAME);
    expect(call.mock.calls.map(([m]: any) => m).filter((m: string) => m.includes('check_site'))).toEqual([]);
    dispose();
  });

  it('Check shows the handle with Add, and Add stores it as checked', async () => {
    const { root, call } = page(fleetAccounts(), { 'account.check_site': { result: 'signed_in', handle: 'alice' } });
    const check = button(root, '[data-check]', { check: 'x' });
    const add = button(root, '[data-add-checked]', { addChecked: 'x', handle: 'alice' });
    const dispose = await mountAccount(root as any, call, route('account'));
    await check.fire('click');
    expect(call).toHaveBeenCalledWith('account.check_site', { system: 'x' });
    expect(root.innerHTML).toContain('Signed in as <b>alice</b>');
    await add.fire('click');
    expect(call).toHaveBeenCalledWith('account.add_site', { system: 'x', handle: 'alice', source: 'checked' });
    expect(root.innerHTML).not.toContain('Signed in as <b>alice</b>');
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
    for (const text of ['alice · checked', 'Confirm account', 'carol', 'signed out of LinkedIn', 'Sign in to LinkedIn', 'me · added by you, not checked', 'data-remove-site="bing"']) expect(root.innerHTML).toContain(text);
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
      // No helper answers, so the extension holds the account.
      const call: any = vi.fn(async (): Promise<any> => { throw Object.assign(new Error('no helper'), { name: 'SupervisorUnreachable' }); });
      const box = new TestElement(); root.children.set('[data-email-alerts]', box);
      const dispose = await mountAccount(root as any, call, route('account'), { standalone: own });
      return { root, box, dispose };
    };
    const ownWith = (email: (method: string) => any) => vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { ...signedIn, fleet_accounts: fleetAccounts({ setup_done: false }) } : email(method));

    const mountHelperHeld = async () => {
      const root = new TestRoot();
      const call: any = vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { ...signedIn, fleet_accounts: fleetAccounts({ setup_done: false }) } : { ok: true });
      const own: any = vi.fn(async () => ({ signed_in: false }));
      const dispose = await mountAccount(root as any, call, route('account'), { standalone: own }); dispose();
      return root.innerHTML;
    };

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
      const h = await mountHelperHeld(); expect(h).toContain('data-email-alerts disabled');
      const b = await setup(ownWith(m => { if (m === 'account.get_email_alerts') throw new Error('RZN answered 503.'); return {}; }));
      expect(b.root.innerHTML).toContain('data-email-alerts disabled'); expect(b.root.innerHTML).toContain('RZN answered 503.'); b.dispose();
    });

    it('puts the switch back and shows the server error when the save fails', async () => {
      const own = ownWith(m => { if (m === 'account.set_email_alerts') throw new Error('No verified email on this account.'); return { available: true, enabled: false }; });
      const { root, box, dispose } = await setup(own);
      box.checked = true; await box.fire('change'); await new Promise(r => setTimeout(r, 0));
      expect(box.checked).toBe(false); expect(root.innerHTML).toContain('No verified email on this account.');
      dispose();
    });
  });

  it('the setup screen after the first sign-in has the accounts and the disclaimer, and Done finishes it', async () => {
    const { root, call } = page(fleetAccounts({ setup_done: false }));
    const done = new TestElement(); root.children.set('[data-finish-setup]', done);
    const dispose = await mountAccount(root as any, call, route('account'));
    expect(root.innerHTML).toContain('Add your accounts'); expect(root.innerHTML).toContain('data-check="x"'); expect(root.innerHTML).toMatch(SAME);
    await done.fire('click');
    expect(call).toHaveBeenCalledWith('account.finish_setup', {});
    dispose();
  });
});
