import { describe, expect, it, vi } from 'vitest';
import { bindPopupActions, popupHtml, problemHtml } from './popupView';
import { pageStatus } from './savedPages';
import { popupFixtures as at, snapshot } from './popupFixtures';
import { SupervisorApplicationError, SupervisorUnreachable } from './rpc';

/** Words nobody should need to know. */
export const HARD_WORDS = /\b(index|source|helper|capture|sync|device|workflows?|fleet|automation|supervisor|jobs?|worker|tenant)\b/i;
const words = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

class ElementStub {
  listeners: Record<string, (event: any) => unknown> = {}; checked = false; disabled = false; hidden = false; textContent = ''; dataset: Record<string, string> = {};
  addEventListener(type: string, fn: (event: any) => unknown) { this.listeners[type] = fn; }
}
const rootWith = (map: Record<string, ElementStub>, all: ElementStub[] = []) => ({ querySelector: (s: string) => map[s] ?? null, querySelectorAll: () => all }) as unknown as ParentNode;
const hooks = (over: Record<string, unknown> = {}) => ({ savePage: vi.fn(), refresh: vi.fn(), call: vi.fn().mockResolvedValue({}), own: vi.fn().mockResolvedValue({}), saved: vi.fn().mockResolvedValue({}), ...over }) as any;

describe('popup states', () => {
  it.each(Object.keys(at))('%s: only everyday words, one main button at most', name => {
    const html = popupHtml(at[name]);
    expect(words(html)).not.toMatch(HARD_WORDS);
    expect((html.match(/class="[^"]*\bprimary\b/g) ?? []).length).toBeLessThanOrEqual(1);
    expect((html.match(/class="notice"/g) ?? []).length).toBeLessThanOrEqual(1);
  });

  it.each([
    ['ready', 'Save this page'], ['saving', 'Saving…'], ['saved', 'Saved'], ['not-saved', 'Try again'], ['offline', 'Will be saved when you’re back online'],
  ])('%s: the big button says "%s"', (name, said) => {
    expect(popupHtml(at[name])).toMatch(new RegExp(`id="save-page"[^>]*>.*?<span>${said}</span></button>`));
  });

  it('a failed save says so in one sentence tied to the button, and a screen reader hears it', () => {
    const html = popupHtml(at['not-saved']);
    expect(html).toContain('so this page isn’t saved yet.'); expect(html).toContain('aria-describedby="save-failed"');
    expect(pageStatus(at['not-saved'].open.page)).toContain('isn’t saved yet');
  });

  it('a page that waits for the server: says that it is kept and goes by itself', () => {
    expect(popupHtml(at['not-saved-kept'])).toContain('This page is kept. We’ll save it as soon as we can.');
    expect(popupHtml(at['not-saved-kept'])).toContain('class="failed kept"'); // not in the colour of an error
  });

  it('a full list: one line that says what to do', () => {
    expect(popupHtml(at['not-saved-limit'])).toContain('Your list is full. Remove some pages to save new ones.');
    expect(popupHtml(at['not-saved-limit'])).not.toMatch(/<span>Saved</);
  });

  it('a part of a page: "Saved", with one line under it that a screen reader hears too', () => {
    const html = popupHtml(at['saved-part']);
    expect(html).toMatch(/aria-describedby="save-partial"[^>]*>.*?<span>Saved<\/span><\/button><p class="help" id="save-partial">Only part of this page was saved\.<\/p><button id="save-again">/);
    expect(pageStatus(at['saved-part'].open.page)).toBe('Saved. Only part of this page was saved.');
    expect(popupHtml(at.saved)).not.toContain('Only the part');
  });

  it('a page that can\'t be saved has no button and no switch', () => {
    for (const name of ['cant-be-saved', 'private-window']) {
      const html = popupHtml(at[name]);
      expect(html).not.toMatch(/save-page|site-switch/); expect(html).toContain('Find something I saved');
    }
  });

  it('the switch is off unless turned on, and says what on means', () => {
    expect(popupHtml(at.ready)).not.toMatch(/id="site-switch"[^>]*checked/); expect(popupHtml(at.ready)).toContain('Saves each page you open on <b>nytimes.com</b>.');
    expect(popupHtml(at['switch-on'])).toMatch(/id="site-switch"[^>]*checked/); expect(popupHtml(at['switch-on'])).toContain('Pages you open on <b>nytimes.com</b> are saved.');
    expect(popupHtml(at['switch-on-password-page'])).toContain('it asks for a password');
    expect(popupHtml(at['switch-on-full'])).toContain('Too many pages are waiting. New ones aren’t saved.');
    expect(popupHtml(at['switch-on-no-space'])).toContain('Your computer is out of space. New pages aren’t saved.');
    for (const name of ['not-saved-account', 'switch-on-account']) expect(popupHtml(at[name])).toContain('Your account can’t save pages right now.');
    expect(popupHtml(at['switch-on-limit'])).toContain('Your list is full. New pages aren’t saved.');
  });

  it('Save by topic is shown as coming soon and is not a control', () => {
    expect(popupHtml(at.ready)).toMatch(/<div class="row soon"><span class="row-text">Save by topic<\/span><span>Coming soon<\/span><\/div>/);
  });

  it('signed out, or removed in the app: one sign-in button and nothing about the account', () => {
    for (const name of ['signed-out', 'removed-browser']) {
      const html = popupHtml(at[name]);
      expect(html).toContain('dashboard.html#account?signin=1'); expect(html).not.toMatch(/sam@example|save-page|site-switch|take-workflows/);
    }
  });

  it('shows one notice, the most urgent first', () => {
    const all = { ...at.ready, open: { ...at.ready.open, not_saved: 2 }, snapshot: at['notice-stop'].snapshot, account: { ...at.ready.account, sources: { cloud: false }, fleet: { state: 'online', login_walls: ['linkedin'] } } };
    expect(popupHtml(all)).toContain('id="stop"'); expect(popupHtml(all)).not.toMatch(/take-workflows|LinkedIn/);
    const wall = popupHtml({ ...all, snapshot: null });
    expect(wall).toContain('Sign in to LinkedIn'); expect(wall).not.toContain('take-workflows');
  });

  it('works without the app on this computer', () => {
    expect(popupHtml({ ...at.ready, snapshot: null, account: { ...at.ready.account, helper_access: 'update' } })).toContain('Save this page');
  });

  it('escapes what comes from outside', () => {
    const html = popupHtml({ ...at.ready, icon: 'https://x.test/"><script>', open: { page: { state: 'ready' }, site: { site: '<b>x</b>', on: false } } });
    expect(html).not.toMatch(/<script>|<b>x/);
  });
});

describe('popup problems', () => {
  it('are plain, never raw errors', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const raw = 'Supervisor native_host.rpc failed: {"code":-32000,"message":"native-host RPC method not allowed: account.status"}';
    expect(problemHtml(new SupervisorApplicationError(raw))).toContain('RZN needs an update');
    for (const error of [new SupervisorApplicationError(raw), new SupervisorUnreachable('gone'), new Error('boom')]) {
      expect(words(problemHtml(error))).not.toMatch(HARD_WORDS); expect(problemHtml(error)).not.toMatch(/rpc|\{|boom/i);
      expect(problemHtml(error)).toContain('id="retry"');
    }
  });
});

describe('popup actions', () => {
  it('pressing the big button saves; a saved, waiting or saving page does nothing', () => {
    for (const [name, times] of [['ready', 1], ['not-saved', 1], ['saved', 0], ['saved-part', 0], ['saving', 0], ['offline', 0]] as const) {
      const button = new ElementStub(); const h = hooks();
      bindPopupActions(rootWith({ '#save-page': button }), at[name], h);
      button.listeners.click?.({});
      expect(h.savePage, name).toHaveBeenCalledTimes(times);
    }
  });

  it('a saved page has a small "Save again" that saves it; no other state has', () => {
    for (const name of Object.keys(at)) expect(popupHtml(at[name]).includes('<button id="save-again">Save again</button>'), name).toBe(['saved', 'saved-part', 'switch-on'].includes(name));
    const again = new ElementStub(); const h = hooks();
    bindPopupActions(rootWith({ '#save-again': again }), at.saved, h);
    again.listeners.click({}); expect(h.savePage).toHaveBeenCalledTimes(1);
  });

  it('the switch tells the worker, and flips back with a sentence when that fails', async () => {
    const input = new ElementStub(); input.checked = true; const h = hooks();
    bindPopupActions(rootWith({ '#site-switch': input }), at.ready, h);
    await input.listeners.change({ target: input });
    expect(h.saved).toHaveBeenCalledWith('site.set', { tab_id: 1, on: true }); expect(h.refresh).toHaveBeenCalled();

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const help = new ElementStub(); const failing = hooks({ saved: vi.fn().mockRejectedValue(new Error('disk full')) });
    input.checked = true;
    bindPopupActions(rootWith({ '#site-switch': input, '#site-help': help }), at.ready, failing);
    await input.listeners.change({ target: input });
    expect(input.checked).toBe(false); expect(help.textContent).toBe('That didn’t work. Please try again.'); expect(failing.refresh).not.toHaveBeenCalled();
  });

  it('Stop, "I\'ve signed in" and Allow reach their owners', async () => {
    const stop = new ElementStub(); const take = new ElementStub(); const wall = Object.assign(new ElementStub(), { dataset: { siteCleared: 'linkedin' } }); const h = hooks();
    bindPopupActions(rootWith({ '#stop': stop, '#take-workflows': take }, [wall]), { ...at.ready, snapshot: { ...snapshot, now_running: { run_id: 'active' } } }, h);
    stop.listeners.click({}); wall.listeners.click({}); await take.listeners.click({ currentTarget: take });
    expect(h.call).toHaveBeenCalledWith('runs.cancel', { run_id: 'active' });
    expect(h.own).toHaveBeenCalledWith('account.site_cleared', { system: 'linkedin' });
    expect(h.own).toHaveBeenCalledWith('account.set_source', { source: 'cloud', enabled: true });
  });
});
