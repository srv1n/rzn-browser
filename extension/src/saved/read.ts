// Reads the page a tab shows, where it is, for the save button and the site switch.
//
// The site's own read workflow runs in the shared runner against the small step function below. It
// knows two kinds of step: wait for an element, and run a script that was built into the extension.
// So a save can't attach the debugger, navigate, scroll or click: there is no code here that would.
import { saveReaders } from 'virtual:rzn-packaged-scripts';
import { siteOf } from '../capture';
import { runWithStep, type StepFunction } from '../runner';

const DEADLINE_MS = 60_000;
const EVAL_ERROR = '__rzn_save_error';

export type Reader = { workflow: string; param: 'url' | 'post'; /** The page lists posts: read what it shows, again after a scroll. */ rendered: boolean };
const reader = (workflow: string, rendered = false): Reader => ({ workflow, param: workflow === 'reddit/thread' ? 'post' : 'url', rendered });
const WEB_PAGE = reader('web/page');

/** X pages under these first path segments do not list posts to save. */
const X_NOT_LISTS = ['messages', 'settings', 'notifications', 'compose', 'login', 'logout', 'signup', 'account', 'i', 'explore', 'jobs', 'tos', 'privacy', 'intent'];

/**
 * The reader of a page for the site switch: the site's own for an X post, a LinkedIn post or a Reddit
 * thread; the same X or LinkedIn reader for a page that lists posts; null for another page of those
 * sites; `web/page` for every other site.
 */
export function readerFor(url: string): Reader | null {
  const site = siteOf(url);
  if (!site) return null;
  const path = new URL(url).pathname;
  const parts = path.split('/').filter(Boolean);
  const on = (domain: string) => site === domain || site.endsWith(`.${domain}`);
  const digits = (text = '') => /^\d+$/.test(text);
  if (on('x.com') || on('twitter.com')) {
    if (parts.some((part, i) => (part === 'status' || part === 'article') && digits(parts[i + 1]))) return reader('x/open');
    const [first, second] = parts;
    const list = (parts.length === 1 && (first === 'home' || first === 'search' || !X_NOT_LISTS.includes(first)))
      || (parts.length === 2 && !X_NOT_LISTS.includes(first) && ['with_replies', 'highlights', 'articles'].includes(second))
      || (parts.length === 3 && first === 'i' && second === 'lists' && digits(parts[2]));
    return list ? reader('x/open', true) : null;
  }
  if (on('linkedin.com')) {
    const [first, , third] = parts;
    if (/urn:li:(activity|share|ugcPost):/.test(path) || (first === 'posts' && path.includes('-activity-'))) return reader('linkedin/open');
    if (first === 'pulse' && parts.length === 2) return WEB_PAGE;
    const list = (first === 'feed' && parts.length === 1)
      || (first === 'in' && (parts.length === 2 || third === 'recent-activity'))
      || ((first === 'company' || first === 'showcase') && (parts.length === 2 || (parts.length === 3 && third === 'posts')));
    return list ? reader('linkedin/open', true) : null;
  }
  if (on('reddit.com')) return parts.some((part, i) => part === 'comments' && /^[a-z0-9]+$/i.test(parts[i + 1] ?? '')) ? reader('reddit/thread') : null;
  return WEB_PAGE;
}

/** For a press: the site's own reader for one post or thread, else the page as text. */
export function pressReader(url: string): Reader {
  const found = readerFor(url);
  return found && !found.rendered ? found : WEB_PAGE;
}

export type Item = Record<string, any> & { key: string };

/** A page the reader saw only in part is not saved. */
export const wholeItems = (items: Item[]): Item[] => items.filter(item => item.truncated == null);

/** Why the server would refuse this item, and with it the whole push; null when it is well-formed (the
 *  rules of crates/rzn_core/src/item_contract.rs that need no schema). */
export function itemProblem(item: any): string | null {
  if (item?.type !== 'rzn.item/v2') return 'type';
  if (!/^[a-z0-9.-]+:[a-z0-9_]+:\S+$/.test(String(item.key ?? ''))) return 'key';
  if (new TextEncoder().encode(item.key).length > 1024) return 'key is too long to remove later';
  for (const name of ['kind', 'url']) if (typeof item[name] !== 'string' || !item[name].trim()) return name;
  for (const name of ['author', 'published_in']) if (typeof item[name]?.name !== 'string' || !item[name].name.trim()) return name;
  if (item.published_at != null && !isDate(item.published_at)) return 'published_at';
  if (item.truncated != null) return 'truncated';
  const { blocks } = item;
  if (!Array.isArray(blocks) || !blocks.length || item.document != null) return 'blocks';
  const seen = new Set<string>();
  for (const block of blocks) {
    if (typeof block?.id !== 'string' || !block.id.trim() || seen.has(block.id)) return 'block id';
    if (typeof block.kind !== 'string' || !block.kind.trim() || typeof block.text !== 'string') return 'block';
    if (block.parent != null && !seen.has(block.parent)) return 'block parent';
    if (block.published_at != null && !isDate(block.published_at)) return 'block date';
    if (!plainFields(block.fields)) return 'block fields';
    seen.add(block.id);
  }
  return plainFields(item.fields) ? null : 'fields';
}
const isDate = (text: unknown) => typeof text === 'string' && /^\d{4}-\d\d-\d\d[Tt ]\d\d:\d\d:\d\d(\.\d+)?([Zz]|[+-]\d\d:\d\d)$/.test(text) && !Number.isNaN(Date.parse(text.replace(' ', 'T')));
const plainFields = (fields: any) => fields == null || Object.values(fields).every(value =>
  (Array.isArray(value) ? value : [value]).every(one => ['string', 'number', 'boolean'].includes(typeof one)));

/** One item, or the items of a page of them. The account that read them is not part of what is saved. */
export function itemsOf(output: any): Item[] {
  if (output?.type === 'rzn.items/v2') return Array.isArray(output.items) ? output.items : [];
  if (output?.type !== 'rzn.item/v2') throw new Error(`the read returned ${output?.type}, not rzn.item/v2`);
  const { account: _, ...item } = output;
  return [item];
}

/** Runs in the page: does the frame have a password or card-number field, shown or not? */
function hasSecretField(): boolean {
  const roots: (Document | ShadowRoot)[] = [document];
  for (let root = roots.pop(); root; root = roots.pop()) {
    for (const element of root.querySelectorAll('*')) {
      if (element.matches('input, select, textarea')) {
        const names = (element.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/);
        if ((element as HTMLInputElement).type === 'password' || names.some(name => name.startsWith('cc-') || name.endsWith('-password'))) return true;
      }
      const shadow = element instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(element) : null;
      if (shadow) roots.push(shadow);
    }
  }
  return false;
}

/** True also when the page can't be asked: then the switch does not save it. */
export async function asksForSecret(tabId: number): Promise<boolean> {
  try {
    const frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: hasSecretField });
    return !frames.length || frames.some(({ result }) => result !== false);
  } catch { return true; }
}

/** Runs in the page: waits for an element. */
async function waitFor(selector: string, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (!document.querySelector(selector)) {
    if (Date.now() > until) return false;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return true;
}

const documentOf = async (tabId: number) => (await chrome.webNavigation.getFrame({ tabId, frameId: 0 }) as { documentId?: string } | null)?.documentId;
export const withoutHash = (url: string) => url.replace(/#.*$/, '');

function stepsIn(tabId: number, documentId: string, scripts: Readonly<Record<string, any>>): StepFunction {
  const target = { tabId, documentIds: [documentId] } as chrome.scripting.InjectionTarget;
  return async (method, params, timeoutMs) => {
    if (method === 'browser.session_open') return { success: true, session_id: 'save' };
    if (method === 'browser.session_close') return { success: true };
    const step = params?.step;
    if (method === 'browser.execute_step' && step?.type === 'wait_for_element' && typeof step.selector === 'string') {
      const [found] = await chrome.scripting.executeScript({ target, func: waitFor, args: [step.selector, Math.min(step.timeout_ms ?? 10_000, timeoutMs)] });
      return found?.result === true ? { success: true, result: true } : { success: false, error_code: 'ELEMENT_NOT_FOUND', error_msg: 'the page did not show what this reader waits for' };
    }
    const run = method === 'browser.execute_step' && step?.type === 'execute_javascript' && Object.prototype.hasOwnProperty.call(scripts, step.script) ? scripts[step.script] : undefined;
    if (!run) return { success: false, error_code: 'NOT_IN_A_SAVE', error_msg: `a save does not run ${step?.type ?? method}` };
    const [answer] = await chrome.scripting.executeScript({ target, world: 'MAIN', func: run, args: [step.args ?? [], step.params ?? {}, true, EVAL_ERROR] } as any);
    const failed = (answer?.result as any)?.[EVAL_ERROR];
    return failed ? { success: false, error_code: 'EVAL_ERROR', error_msg: String(failed.message) } : { success: true, result: { success: true, result: answer?.result ?? null } };
  };
}

export type PageRead = { url: string; title: string; items: Item[]; /** A password or card-number field, or no way to tell. */ secret: boolean };
/** The page could not be read, or shows only a part of what it holds. */
export class Unreadable extends Error {}

/** Reads the tab. Throws `Unreadable`, or another error when the tab moved to another page meanwhile. */
export async function readPage(tabId: number, using: Reader): Promise<PageRead> {
  const before = await chrome.tabs.get(tabId);
  const url = before.url ?? '';
  const documentId = await documentOf(tabId);
  if (!documentId) throw new Unreadable('the tab has no page');
  const { manifest, scripts } = saveReaders[using.workflow];
  const result = await runWithStep(manifest, { [using.param]: url },
    { runId: `save-${crypto.randomUUID()}`, deadlineMs: Date.now() + DEADLINE_MS, snapshotMode: 'none', screenshots: false },
    stepsIn(tabId, documentId, scripts));
  const secret = await asksForSecret(tabId);
  const after = await chrome.tabs.get(tabId);
  if (await documentOf(tabId) !== documentId || withoutHash(after.url ?? '') !== withoutHash(url)) throw new Error('the tab moved to another page');
  if (result?.status !== 'succeeded') throw new Unreadable(result?.failure_summary?.message || result?.error?.message || 'the page could not be read');
  const items = wholeItems(itemsOf(result.output)).filter(item => itemProblem(item) === null);
  return { url, title: after.title ?? '', items, secret };
}
