import type { WorkTabPolicy } from '../workflowTabLifecycle';
import { workTabPolicies } from 'virtual:rzn-work-tab-policies';

export interface HomePolicy {
  /** The exact address to verify after clicking the site's Home link. */
  readonly url: string;
  readonly linkSelector: string;
  readonly readySelector: string;
  readonly label?: string;
}

export function packagedHomePolicy(system: string | undefined, exactOrigin: string): HomePolicy | undefined {
  if (!system || !Object.prototype.hasOwnProperty.call(workTabPolicies, system)) return undefined;
  const config = workTabPolicies[system];
  return config?.site === exactOrigin ? parseHomePolicy(config.home, exactOrigin) : undefined;
}

function textField(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

export function parseHomePolicy(value: unknown, exactOrigin: string): HomePolicy | undefined {
  if (value === undefined) return undefined;
  const invalid = () => new Error('Invalid work-tab Home policy.');
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['url', 'linkSelector', 'readySelector', 'label'].includes(key))) throw invalid();
  const { url, linkSelector, readySelector, label } = value as Partial<HomePolicy>;
  if (!textField(url, 2048) || !textField(linkSelector, 512) || !textField(readySelector, 512) ||
      (label !== undefined && !textField(label, 120))) throw invalid();

  let home: URL;
  try { home = new URL(url); } catch { throw invalid(); }
  if (!['https:', 'http:'].includes(home.protocol) || home.origin !== exactOrigin ||
      home.username || home.password || home.href !== `${home.origin}${home.pathname}` || home.href !== url) throw invalid();

  return { url, linkSelector, readySelector, ...(label === undefined ? {} : { label }) };
}

export function isHomeDestination(url: string, home: HomePolicy): boolean {
  return url === home.url;
}

// Inject only in the rechecked top document of an owned tab. Chromium
// serializes this function without its module scope. With a Home request,
// inspect again in the same task as the click so drafts and account changes
// cannot appear between the DOM check and navigation.
export function inspectWorkPage(policy: WorkTabPolicy, click?: { url: string; account: string; inactiveVerified?: boolean; token?: string }) {
  const accountLink = document.querySelector<HTMLAnchorElement>(policy.accountSelector);
  let account: string | null = null;
  if (accountLink) {
    const accountPath = new URL(accountLink.href).pathname;
    account = accountPath.match(new RegExp(policy.accountPath, 'i'))?.[1]?.toLowerCase() ?? null;
  } else if (document.querySelector(policy.guestSelector)) {
    account = 'guest';
  }

  const dirty = Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select')).some(control => {
    if (control instanceof HTMLSelectElement) {
      return Array.from(control.options).some((option, index, options) =>
        option.selected !== (option.defaultSelected || (index === 0 && !control.multiple && !options.some(o => o.defaultSelected))));
    }
    if (control instanceof HTMLInputElement) {
      if (control.type === 'hidden' || control.type === 'button' || control.type === 'submit' || control.type === 'reset') return false;
      if (control.type === 'checkbox' || control.type === 'radio') return control.checked !== control.defaultChecked;
      if (control.type === 'file') return !!control.files?.length;
    }
    return control.value !== control.defaultValue;
  }) || Array.from(document.querySelectorAll<HTMLElement>('[contenteditable]')).some(el => el.isContentEditable && (!!el.textContent?.trim() || !!el.querySelector('img,video,audio,iframe')));

  const home = policy.home;
  const state = {
    url: location.href,
    account,
    dirty,
    userTouched: typeof navigator === 'undefined' ? undefined : navigator.userActivation?.hasBeenActive,
    challenge: !!document.querySelector(policy.challengeSelector),
    blocked: !!document.querySelector(policy.blockedSelector),
    ready: !!document.querySelector(policy.readySelector),
    homeReady: !!home && location.href === home.url && !!document.querySelector(home.readySelector),
    homeClicked: false,
  };
  if (!home || !click || state.url !== click.url || state.url === home.url || state.account !== (click.account === '' ? null : click.account) ||
      state.dirty || state.challenge || state.blocked || !state.ready ||
      window.top !== window || (!click.inactiveVerified && document.hasFocus()) || new URL(home.url).origin !== location.origin) return state;

  let matches: NodeListOf<Element>;
  try { matches = document.querySelectorAll(home.linkSelector); } catch { return state; }
  const baseTarget = document.querySelector('base[target]')?.getAttribute('target');
  const links = Array.from(matches).filter((el): el is HTMLAnchorElement => {
    if (!(el instanceof HTMLAnchorElement) || !el.isConnected || !el.hasAttribute('href') || el.href !== home.url ||
        el.hasAttribute('download') || el.hasAttribute('ping') || el.hasAttribute('attributionsrc') ||
        el.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"]')) return false;
    const target = el.getAttribute('target') || baseTarget;
    if (target && target.toLowerCase() !== '_self') return false;
    if (!el.getClientRects().length || (el.checkVisibility && !el.checkVisibility({
      checkOpacity: true, checkVisibilityCSS: true,
    }))) return false;
    const style = getComputedStyle(el);
    if (style.visibility !== 'visible' || style.pointerEvents === 'none') return false;
    return !home.label || (el.getAttribute('aria-label') ?? el.innerText).trim().replace(/\s+/g, ' ') === home.label;
  });
  if (links.length !== 1) return state;
  // Trusted focus/input can revoke ownership after the worker's last check.
  // Keep the check and click in a single synchronous document task.
  if (click.token !== undefined) {
    try {
      if (!click.token || sessionStorage.getItem('__rzn_owned_work_tab_v1') !== click.token) return state;
    } catch { return state; }
  }
  links[0].click();
  return { ...state, homeClicked: true };
}
