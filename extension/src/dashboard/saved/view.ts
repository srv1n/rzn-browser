// The Saved page as markup: one search box, the saved pages below it. Pure, so every state renders
// from a fixture (./fixtures.ts).
import { avatar } from '../../ui/brand';
import type { SavedItem } from '../../ui/savedPages';
import { esc } from '../shared';

/** What is on the page below the search box. */
export type SavedView =
  | { state: 'signed_out' }
  | { state: 'loading'; query: string }
  /** The server says that nothing is saved. */
  | { state: 'empty' }
  /** `soon`: pages saved just now are not found yet. */
  | { state: 'nothing_found'; query: string; soon?: boolean }
  | { state: 'error'; query: string }
  /** `here`: only the pages kept in this browser, the server did not answer. */
  | { state: 'list'; query: string; items: SavedItem[]; more: boolean; here?: boolean; asking?: string; failed?: string };

const HERE = 'We couldn’t get all your pages. Here are some of them.';
export const ASK = 'What are you looking for?';

/** Today, Yesterday, or the day itself; the year only when it is not this one. */
export function dayOf(at: number, now = Date.now(), locale?: string): string {
  const day = (t: number) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  const ago = Math.round((day(now) - day(at)) / 86_400_000);
  if (ago === 0) return 'Today';
  if (ago === 1) return 'Yesterday';
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Date(at).toLocaleDateString(locale, { day: 'numeric', month: 'long', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** Only web addresses are ever links. */
const webAddress = (url: string) => /^https?:\/\//i.test(url) ? url : '';

function row(item: SavedItem, view: { asking?: string; failed?: string }, now: number): string {
  const title = item.title.trim() || item.site;
  const icon = avatar(item.site, 'site');
  if (view.asking === item.id) {
    return `<li class="saved-row" data-item="${esc(item.id)}">${icon}<div class="saved-ask" role="group" aria-label="Remove ${esc(title)}"><p>Take <b>${esc(title)}</b> off this list?</p><div><button class="danger" data-remove-yes>Yes, remove</button><button data-remove-no>Keep it</button></div></div></li>`;
  }
  const url = webAddress(item.url);
  const name = url ? `<a class="saved-title" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(title)}</a>` : `<b class="saved-title">${esc(title)}</b>`;
  const failed = view.failed === item.id ? '<p class="bad small" role="alert">That didn’t work. It is still here. Please try again.</p>' : '';
  const where = [item.site, item.waiting ? 'Waiting to be saved' : item.saved_at ? dayOf(item.saved_at, now) : '', item.partial ? 'Only a part' : ''].filter(Boolean).join(' · ');
  return `<li class="saved-row" data-item="${esc(item.id)}">${icon}<div class="saved-text">${name}<span class="saved-where">${esc(where)}</span>${item.text ? `<p class="saved-line">${esc(item.text)}</p>` : ''}${failed}</div><button class="quiet" data-remove aria-label="Remove ${esc(title)}">Remove</button></li>`;
}

const message = (title: string, line: string, extra = '', top = '') => `<div class="saved-message">${top}<h2>${title}</h2>${line ? `<p>${line}</p>` : ''}${extra}</div>`;

/** Everything below the search box. */
export function savedBody(view: SavedView, now = Date.now()): string {
  switch (view.state) {
    case 'signed_out': return message('Sign in to see your pages', '', '<div class="actions"><a class="button primary large" href="#account?signin=1">Sign in</a></div>');
    case 'loading': return `<p class="sr-only">Looking…</p><ul class="saved-list" aria-hidden="true">${'<li class="saved-row wait"><span class="avatar site"></span><div class="saved-text"><i></i><i></i></div></li>'.repeat(3)}</ul>`;
    case 'empty': return message('Nothing saved yet', 'Open a page you like and press “Save this page”.', '', '<img src="icons/brain-128.png" alt="The RZN button">');
    case 'nothing_found': return view.soon ? message('Nothing found yet', 'A page you just saved can take a minute to show up here. Please try again soon.')
      : message('Nothing found', `We found nothing about “${esc(view.query)}”. Try another word.`);
    case 'error': return message('We couldn’t get your pages', 'Please try again in a moment.', '<div class="actions"><button class="primary large" data-retry>Try again</button></div>');
    case 'list': return `${view.here ? `<p class="saved-here">${HERE}</p>` : ''}<ul class="saved-list" aria-label="${view.query ? 'Pages found' : 'Saved pages, newest first'}">${view.items.map(item => row(item, view, now)).join('')}</ul>${view.more ? '<div class="actions"><button data-more>Show more</button></div>' : ''}`;
  }
}

/** What a screen reader hears when the list changes. */
export function savedStatus(view: SavedView): string {
  switch (view.state) {
    case 'loading': return 'Looking…';
    case 'nothing_found': return view.soon ? 'Nothing found yet' : 'Nothing found';
    case 'error': return 'We couldn’t get your pages';
    case 'list': return view.here ? HERE : view.query ? `${view.items.length}${view.more ? ' or more' : ''} ${view.items.length === 1 ? 'page' : 'pages'} found` : '';
    default: return '';
  }
}

export const savedPage = `<section class="narrow"><h1>Saved</h1><form class="find-box" role="search" data-find-box><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="M15.5 15.5L20 20"/></svg><input type="search" data-find placeholder="${ASK}" aria-label="${ASK}" autocomplete="off" enterkeyhint="search"></form><p class="sr-only" role="status" data-said></p><div data-saved></div></section>`;
