import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectWorkPage, isHomeDestination, packagedHomePolicy, parseHomePolicy } from './homePolicy';

const site = 'https://www.linkedin.com';
const source = `${site}/pulse/offline-notes/`;
const home = { url: `${site}/feed/`, linkSelector: 'header nav a[href]', readySelector: 'main .feed-shared-update-v2', label: 'Home' };
const policy = { site, startPath: '^/', accountPath: '^/in/([^/]+)/$', accountSelector: '#account', guestSelector: '#guest',
  readySelector: 'main', challengeSelector: '#challenge', blockedSelector: '#block', home };

class Link {
  isConnected = true;
  readonly click = vi.fn();
  constructor(readonly href = home.url, readonly innerText = 'Home', readonly attrs: Record<string, string> = {},
    readonly visible = true, readonly hiddenAncestor = false) {}
  getAttribute(name: string) { return this.attrs[name] ?? null; }
  hasAttribute(name: string) { return name === 'href' || name in this.attrs; }
  getClientRects() { return this.visible ? [{}] : []; }
  closest() { return this.hiddenAncestor ? {} : null; }
}

function syntheticDocument(links: Link[], state: { url?: string; challenge?: boolean; blocked?: boolean; dirty?: boolean;
  focused?: boolean; guest?: boolean; baseTarget?: string; subframe?: boolean; } = {}) {
  const win = { top: {} };
  if (!state.subframe) win.top = win;
  const markers = new Map([[policy.readySelector, {}], [home.readySelector, {}]]);
  if (state.guest !== false) markers.set(policy.guestSelector, {});
  if (state.challenge) markers.set(policy.challengeSelector, {});
  if (state.blocked) markers.set(policy.blockedSelector, {});
  if (state.baseTarget) markers.set('base[target]', { getAttribute: () => state.baseTarget });
  vi.stubGlobal('window', win);
  vi.stubGlobal('location', new URL(state.url ?? source));
  vi.stubGlobal('HTMLAnchorElement', Link);
  vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible', pointerEvents: 'auto' }));
  vi.stubGlobal('document', {
    hasFocus: () => !!state.focused,
    querySelector: (selector: string) => markers.get(selector) ?? null,
    querySelectorAll: (selector: string) => selector === home.linkSelector ? links :
      selector === '[contenteditable]' && state.dirty ? [{ isContentEditable: true, textContent: 'Draft' }] : [],
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('packaged Home policy', () => {
  it('selects policy by system and exact origin, and recognizes only the exact destination', () => {
    const reddit = packagedHomePolicy('reddit', 'https://old.reddit.com')!;
    const linkedIn = packagedHomePolicy('linkedin', site)!;
    expect(isHomeDestination('https://old.reddit.com/', reddit)).toBe(true);
    expect(isHomeDestination(`${site}/feed/`, linkedIn)).toBe(true);
    expect(isHomeDestination(`${site}/feed/?extra=true`, linkedIn)).toBe(false);
    expect(isHomeDestination(`${site}/feed/update/123/`, linkedIn)).toBe(false);
    expect(packagedHomePolicy('linkedin', 'https://linkedin.com')).toBeUndefined();
    expect(packagedHomePolicy('reddit', site)).toBeUndefined();
    expect(packagedHomePolicy('unknown', site)).toBeUndefined();
    expect(packagedHomePolicy(undefined, site)).toBeUndefined();
    expect(packagedHomePolicy('../linkedin', site)).toBeUndefined();
  });

  it.each([
    { url: 'javascript:alert(1)' }, { url: 'https://example.invalid/feed/' },
    { url: `${site}/feed/?` }, { url: `${site}/feed/#` }, { url: 'https://user@www.linkedin.com/feed/' },
    { linkSelector: '' }, { readySelector: '<script>\n' }, { script: 'location.href = "/feed/"' },
  ])('refuses malformed or executable policy data', patch => {
    expect(() => parseHomePolicy({ ...home, ...patch }, site)).toThrow('Invalid work-tab Home policy');
  });
});

describe('Home control in a synthetic DOM', () => {
  it('checks ownership again at click time, including revoked or inaccessible storage', () => {
    const link = new Link();
    syntheticDocument([link]);
    const click = { url: source, account: 'guest', inactiveVerified: true, token: 'owned' };
    const getItem = vi.fn().mockReturnValueOnce(null).mockReturnValueOnce('replacement')
      .mockImplementationOnce(() => { throw new Error('unavailable'); }).mockReturnValueOnce('owned');
    vi.stubGlobal('sessionStorage', { getItem });
    for (let i = 0; i < 3; i++) expect(inspectWorkPage(policy, click).homeClicked).toBe(false);
    expect(link.click).not.toHaveBeenCalled();
    expect(inspectWorkPage(policy, click).homeClicked).toBe(true);
    expect(link.click).toHaveBeenCalledOnce();
  });

  it('clicks one eligible control and does not claim Home is ready while still on the source', () => {
    const link = new Link();
    const wrong = new Link(`${site}/jobs/`);
    syntheticDocument([link, wrong]);
    expect(inspectWorkPage(policy, { url: source, account: 'guest' })).toMatchObject({ homeClicked: true, homeReady: false });
    expect(link.click).toHaveBeenCalledOnce();
    expect(wrong.click).not.toHaveBeenCalled();
  });

  it.each([
    ['off origin', [new Link('https://example.invalid/feed/')]],
    ['wrong address', [new Link(`${home.url}?redirect=1`)]],
    ['wrong name', [new Link(home.url, 'Jobs')]],
    ['competing Home links', [new Link(), new Link()]],
    ['new tab', [new Link(home.url, 'Home', { target: '_blank' })]],
    ['download', [new Link(home.url, 'Home', { download: '' })]],
    ['out-of-band request', [new Link(home.url, 'Home', { ping: '/collect' })]],
    ['hidden element', [new Link(home.url, 'Home', {}, false)]],
    ['inert ancestor', [new Link(home.url, 'Home', {}, true, true)]],
  ] as const)('does not click an unsafe control: %s', (_, links) => {
    syntheticDocument([...links]);
    expect(inspectWorkPage(policy, { url: source, account: 'guest' }).homeClicked).toBe(false);
    for (const link of links) expect(link.click).not.toHaveBeenCalled();
  });

  it.each([
    { challenge: true }, { blocked: true }, { dirty: true }, { guest: false }, { focused: true },
    { baseTarget: '_blank' }, { subframe: true }, { url: `${site}/jobs/` },
  ])('leaves the page alone when its state does not permit a Home click', state => {
    const link = new Link();
    syntheticDocument([link], state);
    expect(inspectWorkPage(policy, { url: source, account: 'guest' }).homeClicked).toBe(false);
    expect(link.click).not.toHaveBeenCalled();
  });
});
