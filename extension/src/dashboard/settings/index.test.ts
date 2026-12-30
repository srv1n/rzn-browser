import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountSettings } from '.';
import { stubSites } from '../../saved/testSites';
import { TestElement, TestRoot, route } from '../testDom';

const stored = { run_retention_count: 500, run_retention_days: 30, notifications_enabled: true, notify_on: 'all', fleet_keep_window_on_failure: true };
let sites: () => string[];
beforeEach(() => { sites = stubSites(['example.com']); });
afterEach(() => vi.unstubAllGlobals());
const helper = (settings: any) => vi.fn(async (method: string): Promise<any> => method === 'account.status' ? { device_id: 'dev-1', server_url: 'https://app.rzn.ai' } : method === 'status.snapshot' ? { supervisor_version: '1.2.3', paused: false } : settings());

describe('Settings tab DOM', () => {
  it('leads with saving pages and keeps every other control under one collapsed Advanced', async () => {
    const root = new TestRoot(); root.children.set('[data-settings]', new TestElement());
    const both = helper(() => stored);
    await mountSettings(root as any, both, route('settings'), { own: both });
    const html = root.innerHTML; const advancedAt = html.indexOf('<details class="advanced" data-advanced>');
    expect(advancedAt).toBeGreaterThan(0);
    const [main, advanced] = [html.slice(0, advancedAt), html.slice(advancedAt)];
    expect(main).toContain('data-site-list'); expect(main).toContain('Sites I always save');
    expect(html).not.toMatch(/capture_index|capture_source|\bindex\b|\bsource\b|\bdevice\b/i);
    expect(main).not.toMatch(/fleet|automation|workflow|server|job|token|log/i);
    for (const text of ['name="server_url"', 'Retention days', 'Poll interval', 'dev-1', 'Helper version', '1.2.3', 'href="#runs"', 'href="#workflows"', 'href="#logs"', 'data-pause']) expect(advanced).toContain(text);
  });

  it('omits the helper version when the helper is absent even with a cached snapshot', async () => {
    const root = new TestRoot();
    root.children.set('[data-settings]', new TestElement());
    await mountSettings(root as any, helper(() => stored), route('settings'), {
      own: vi.fn().mockResolvedValue({ helper_access: 'absent' }),
    });
    expect(root.innerHTML).not.toMatch(/Helper version|1\.2\.3/);
  });

  // A mounted page with the add box, its button, the site list and a card note wired up.
  const mounted = async (settings: () => any, fields: TestElement[] = []) => {
    const root = new TestRoot(); const form = new TestRoot(); root.children.set('[data-settings]', form); form.all.set('input[name]', fields);
    const note = new TestElement(); const cardEl = new TestElement(new Map([['[data-save-note]', note]]));
    const list = new TestRoot(new Map([['__closest', cardEl]])); root.children.set('[data-site-list]', list);
    const addInput = new TestElement(); const addButton = new TestElement();
    root.children.set('[data-add-site]', addInput); root.children.set('[data-add]', addButton);
    fields.forEach(f => f.children.set('__closest', cardEl));
    const call = helper(settings);
    await mountSettings(root as any, call, route('settings'));
    const sets = () => call.mock.calls.filter(([method]) => method === 'settings.set').map(([, params]: any) => params.patch);
    const settled = () => new Promise(resolve => setTimeout(resolve, 0));
    return { root, form, list, note, cardEl, addInput, addButton, call, sets, settled };
  };

  it('saves a site the moment Add site is clicked, with no Save button', async () => {
    const page = await mounted(() => stored);
    expect(page.root.innerHTML).not.toContain('Save changes');
    page.addInput.value = 'https://Lambda.com/pricing'; await page.addButton.fire('click'); await page.settled();
    expect(sites()).toEqual(['example.com', 'lambda.com']); expect(page.sets()).toEqual([]);
    expect(page.addInput.value).toBe('');
    expect(page.list.innerHTML).toContain('data-site="lambda.com" checked');
    expect(page.note.textContent).toBe('Saved');
  });

  it('adds a typed but unadded site when the box loses focus', async () => {
    const page = await mounted(() => stored);
    page.addInput.value = 'lambda.com'; await page.addInput.fire('blur'); await page.settled();
    expect(sites()).toEqual(['example.com', 'lambda.com']); expect(page.sets()).toEqual([]);
    await page.addInput.fire('blur'); await page.settled();
    expect(sites()).toEqual(['example.com', 'lambda.com']);
  });

  it('saves a site switch as soon as it is toggled, keeping the row listed', async () => {
    const page = await mounted(() => stored);
    const toggle = new TestElement(); toggle.dataset.site = 'example.com'; page.list.all.set('[data-site]', [toggle]);
    page.addInput.value = 'lambda.ai'; await page.addButton.fire('click'); await page.settled();
    toggle.checked = false; await toggle.fire('change'); await page.settled();
    expect(sites()).toEqual(['lambda.ai']);
    expect(page.list.innerHTML).toContain('data-site="example.com" ');
  });

  const input = (props: Partial<TestElement> & { name: string; type: string }) => Object.assign(new TestElement(), props);

  it('saves a field on change and shows the error inline when the save fails', async () => {
    const days = input({ name: 'run_retention_days', type: 'number', value: '30' });
    const notify = input({ name: 'fleet_keep_window_on_failure', type: 'checkbox', checked: true });
    let reads = 0; const page = await mounted(() => { if (reads++ === 0) return stored; throw new Error('disk full'); }, [days, notify]);
    await days.fire('change'); await page.settled();
    expect(page.sets()).toEqual([]); // unchanged value: nothing to save
    days.value = '4'; await days.fire('change'); await page.settled();
    expect(page.sets()).toEqual([{ run_retention_days: 4 }]);
    expect(page.note.textContent).toBe("Couldn't save. disk full");
    expect(page.note.className).toBe('save-note error');
    notify.checked = false; await notify.fire('change'); await page.settled();
    expect(page.sets().slice(-1)[0]).toEqual({ fleet_keep_window_on_failure: false });
    expect(notify.checked).toBe(true); // rolled back to what the helper holds
  });

  it('a bank, or something that is not a site, is not added', async () => {
    const page = await mounted(() => stored);
    page.addInput.value = 'www.chase.com'; await page.addButton.fire('click'); await page.settled();
    expect(page.note.textContent).toBe('Pages on this site are saved only when you press “Save this page”.');
    page.addInput.value = 'my dog'; await page.addButton.fire('click'); await page.settled();
    expect(page.note.textContent).toContain('That is not a site');
    expect(sites()).toEqual(['example.com']);
  });

  it('works without the RZN app: the sites are there, what only the app does is not', async () => {
    const page = await mounted(() => { throw new Error('no app'); });
    expect(page.root.innerHTML).toContain('data-pause'); expect(page.root.innerHTML).not.toMatch(/Open the RZN app|name="|Tools/);
    page.addInput.value = 'lambda.com'; await page.addButton.fire('click'); await page.settled();
    expect(sites()).toEqual(['example.com', 'lambda.com']);
  });
});

describe('Settings: Pause tasks', () => {
  const mountWith = async (set: () => any, account: any = {}) => {
    const root = new TestRoot(); root.children.set('[data-settings]', new TestElement());
    const note = new TestElement(); const box = new TestElement(new Map([['__closest', new TestElement(new Map([['[data-save-note]', note]]))]]));
    root.children.set('[data-pause]', box);
    const own: any = vi.fn(async (method: string) => method === 'account.set_paused' ? set() : method === 'account.status' ? account : {});
    await mountSettings(root as any, helper(() => stored), route('settings'), { own });
    return { root, box, note, own };
  };

  it('saves in the extension, which holds the claim, and shows what it holds', async () => {
    const { root, box, note, own } = await mountWith(() => ({ helper: true }), { paused: true, fleet: { last_check_in_ms: Date.now() - 5_000 } });
    expect(root.innerHTML).toContain('data-pause type="checkbox" checked');
    expect(root.innerHTML).toContain('> Pause tasks in this browser and in every other one on this computer that uses the RZN app</label>');
    expect(root.innerHTML).toMatch(/Last check-in<\/dt><dd>\ds ago/);
    expect(root.innerHTML).not.toMatch(/Notify on|Show notifications for remote tasks/);
    box.checked = true; await box.fire('change');
    expect(own).toHaveBeenCalledWith('account.set_paused', { paused: true });
    expect(note.textContent).toBe('Saved');
  });

  it('says so when the helper did not follow, and puts the box back when nothing was saved', async () => {
    const half = await mountWith(() => ({ helper: false }));
    half.box.checked = true; await half.box.fire('change');
    expect(half.box.checked).toBe(true); expect(half.note.textContent).toContain('still run');
    const failed = await mountWith(() => { throw new Error('disk full'); });
    failed.box.checked = true; await failed.box.fire('change');
    expect(failed.box.checked).toBe(false); expect(failed.note.textContent).toContain('disk full');
  });
});

describe('Settings: Notify me when RZN needs me', () => {
  const mountWith = async (own: any) => {
    const root = new TestRoot(); root.children.set('[data-settings]', new TestElement());
    const box = new TestElement(); root.children.set('[data-notify]', box);
    await mountSettings(root as any, helper(() => stored), route('settings'), { own });
    return { root, box };
  };

  it('shows the switch on by default, outside Advanced, and saves a change', async () => {
    const own: any = vi.fn(async (method: string) => method === 'account.get_notify' ? { on: true } : { on: false });
    const { root, box } = await mountWith(own);
    const html = root.innerHTML; const advancedAt = html.indexOf('<details class="advanced" data-advanced>');
    const main = html.slice(0, advancedAt);
    expect(main).toContain('Notify me when RZN needs me'); expect(main).toContain('data-notify checked');
    box.checked = false; await box.fire('change');
    expect(own).toHaveBeenCalledWith('account.set_notify', { on: false });
  });

  it('shows it off when the extension says off, and is absent when the extension does not answer', async () => {
    expect((await mountWith(async () => ({ on: false }))).root.innerHTML).not.toContain('data-notify checked');
    expect((await mountWith(async () => { throw new Error('no extension'); })).root.innerHTML).not.toContain('Notify me when RZN needs me');
  });
});

describe('Settings: Email me if my browser stops working for RZN', () => {
  const mountWith = async (own: any) => {
    const root = new TestRoot(); root.children.set('[data-settings]', new TestElement());
    const box = new TestElement(); root.children.set('[data-email-alerts]', box);
    const note = new TestElement(); root.children.set('__closest', new TestElement(new Map([['[data-save-note]', note]])));
    box.children.set('__closest', new TestElement(new Map([['[data-save-note]', note]])));
    await mountSettings(root as any, helper(() => stored), route('settings'), { own });
    return { root, box, note };
  };
  const notifyOnly = (email: (method: string, params: any) => any) => vi.fn(async (method: string, params: any) => method === 'account.get_notify' ? { on: true } : email(method, params));

  it('is off by default, outside Advanced, and saves a change', async () => {
    const own = notifyOnly(method => method === 'account.get_email_alerts' ? { available: true, enabled: false } : { available: true, enabled: true });
    const { root, box } = await mountWith(own);
    const html = root.innerHTML; const main = html.slice(0, html.indexOf('<details class="advanced" data-advanced>'));
    expect(main).toContain('Email me if my browser stops working for RZN');
    expect(main).not.toContain('data-email-alerts checked'); expect(main).not.toContain('data-email-alerts disabled');
    box.checked = true; await box.fire('change');
    expect(own).toHaveBeenCalledWith('account.set_email_alerts', { enabled: true });
  });

  it('shows it on when the server says on', async () => {
    expect((await mountWith(notifyOnly(() => ({ available: true, enabled: true })))).root.innerHTML).toContain('data-email-alerts checked');
  });

  it('is disabled with a note when not signed in through the extension', async () => {
    const html = (await mountWith(notifyOnly(() => ({ available: false })))).root.innerHTML;
    expect(html).toContain('data-email-alerts disabled'); expect(html).toContain('Available once this browser is signed in');
  });

  it('shows the server error and puts the switch back when the save fails', async () => {
    const own = notifyOnly(method => { if (method === 'account.set_email_alerts') throw new Error('No verified email on this account.'); return { available: true, enabled: false }; });
    const { box, note } = await mountWith(own);
    box.checked = true; await box.fire('change');
    expect(box.checked).toBe(false); expect(note.textContent).toContain('No verified email on this account.');
  });
});

describe('About', () => {
  async function mount(published: boolean, outcome = 'disabled') {
    const version = published ? '2026.1230.1043.7' : '0.1.6';
    const sendMessage = vi.fn(async ({ check }) => ({
      outcome: check || !published ? outcome : undefined,
      latest_version: '2026.1230.1043.7', last_check_ms: 1798603200000,
    }));
    Object.assign(chrome, { runtime: {
      getManifest: () => ({ version, background: { service_worker: published ? 'v/' + version + '/background.js' : 'background.js' } }),
      sendMessage,
    } });
    const root = new TestRoot();
    for (const key of ['settings', 'latest', 'checked', 'update-result', 'update']) {
      root.children.set(`[data-${key}]`, new TestElement());
    }
    const call = helper(() => stored);
    await mountSettings(root as any, call, route('settings'), { own: call });
    expect(root.innerHTML).toContain('Extension version</dt><dd><code>' + version);
    expect(root.querySelector('[data-latest]')?.textContent).toBe('2026.1230.1043.7');
    expect(root.querySelector('[data-checked]')?.textContent).toBe(new Date(1798603200000).toLocaleString());
    return { root, sendMessage };
  }

  it('explains how to switch a developer copy without offering a check button', async () => {
    const { root } = await mount(false);
    for (const text of ['Developer copy', 'does not update itself', 'chrome://extensions', 'Downloads/rzn-extension', 'without removing this copy first']) {
      expect(root.innerHTML).toContain(text);
    }
    expect(root.innerHTML).not.toContain('Check for updates');
  });

  it.each([
    ['written', 'will reload'], ['current', 'up to date'], ['offline', 'connection'],
    ['bad_signature', 'couldn’t verify'], ['manual', 'Automatic update failed'],
    ['incompatible', 'isn’t compatible'],
  ])('checks a published copy on click: %s', async (outcome, expected) => {
    const { root, sendMessage } = await mount(true, outcome);
    expect(root.innerHTML).toContain('Published copy');
    expect(root.innerHTML).toContain('Check for updates');
    const button = root.querySelector('[data-update]')!;
    await button.fire('click');
    expect(sendMessage).toHaveBeenLastCalledWith({ cmd: 'extension_update', check: true });
    expect(root.querySelector('[data-update-result]')?.textContent).toContain(expected);
    expect(button.disabled).toBe(false);
  });
});
