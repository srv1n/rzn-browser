// The Saved page (WAS-T-0060): find a page saved before, open it, or remove it. The extension's
// worker holds the sign-in and talks to the server; this page only asks it and draws the answer.
import { savedCall, type SavedCall } from '../../ui/savedPages';
import { STORAGE_KEY as ACCOUNT_KEY } from '../../fleet/account';
import type { RpcClient } from '../shared';
import { standaloneCall } from '../account/standalone';
import { savedBody, savedPage, savedStatus, type SavedView } from './view';

/** Wait this long after the last key before looking. */
const TYPING_MS = 350;

export async function mountSaved(root: HTMLElement, options: { call?: SavedCall; own?: RpcClient } = {}): Promise<() => void> {
  const call = options.call || savedCall;
  const own = options.own || standaloneCall;
  root.innerHTML = savedPage;
  const box = root.querySelector<HTMLElement>('[data-find-box]')!;
  const input = root.querySelector<HTMLInputElement>('[data-find]')!;
  const body = root.querySelector<HTMLElement>('[data-saved]')!;
  const said = root.querySelector<HTMLElement>('[data-said]')!;
  let view: SavedView = { state: 'loading', query: '' };
  let next: string | null = null;
  let revision = 0; // a newer search, or leaving the page, makes an older answer stale
  let typing: ReturnType<typeof setTimeout> | undefined;

  const row = (id: string) => [...body.querySelectorAll<HTMLElement>('[data-item]')].find(item => item.dataset.item === id);
  const draw = (to: SavedView) => {
    view = to;
    // Nothing to search, or not signed in: one message, one action.
    box.hidden = view.state === 'empty' || view.state === 'signed_out';
    body.innerHTML = savedBody(view);
    said.textContent = savedStatus(view);
    body.querySelector('[data-retry]')?.addEventListener('click', () => { void look(input.value); });
    body.querySelector('[data-more]')?.addEventListener('click', () => { void more(); });
    body.querySelectorAll<HTMLElement>('[data-item]').forEach(item => {
      const id = item.dataset.item!;
      item.querySelector('[data-remove]')?.addEventListener('click', () => { ask(id); row(id)?.querySelector<HTMLElement>('[data-remove-no]')?.focus(); });
      item.querySelector('[data-remove-no]')?.addEventListener('click', () => { ask(undefined); row(id)?.querySelector<HTMLElement>('[data-remove]')?.focus(); });
      item.querySelector('[data-remove-yes]')?.addEventListener('click', () => { void remove(id); });
    });
  };
  const ask = (asking?: string) => { if (view.state === 'list') draw({ ...view, asking, failed: undefined }); };

  async function look(typed: string): Promise<void> {
    clearTimeout(typing);
    const query = typed.trim();
    const mine = ++revision;
    draw({ state: 'loading', query });
    try {
      const found = await call('items.list', query ? { query } : {});
      if (mine !== revision) return;
      next = found.next ?? null;
      if (found.items.length) draw({ state: 'list', query, items: found.items, more: Boolean(next), here: found.note === 'here' });
      else draw(query ? { state: 'nothing_found', query, soon: found.note === 'soon' } : { state: 'empty' });
    } catch (error) {
      if (mine !== revision) return;
      console.warn('[RZN saved]', error);
      draw({ state: 'error', query });
    }
  }

  async function more(): Promise<void> {
    if (view.state !== 'list' || !next) return;
    const mine = revision; const from = view.items.length; const { query } = view;
    const button = body.querySelector<HTMLButtonElement>('[data-more]');
    if (button) { button.disabled = true; button.textContent = 'Looking…'; }
    try {
      const found = await call('items.list', { ...(query ? { query } : {}), next });
      if (mine !== revision || view.state !== 'list') return;
      next = found.next ?? null;
      const shown = new Set(view.items.map(item => item.id));
      draw({ ...view, items: [...view.items, ...found.items.filter(item => !shown.has(item.id))], more: Boolean(next) });
      body.querySelectorAll<HTMLElement>('.saved-title')[from]?.focus();
    } catch (error) {
      if (mine !== revision) return;
      console.warn('[RZN saved]', error);
      if (button) { button.disabled = false; button.textContent = 'That didn’t work. Try again'; }
    }
  }

  async function remove(id: string): Promise<void> {
    const mine = revision;
    const yes = row(id)?.querySelector<HTMLButtonElement>('[data-remove-yes]');
    if (yes) { yes.disabled = true; yes.textContent = 'Removing…'; }
    let failed = false;
    try { await call('items.remove', { id }); }
    catch (error) { console.warn('[RZN saved]', error); failed = true; }
    if (mine !== revision || view.state !== 'list') return;
    if (failed) { draw({ ...view, asking: undefined, failed: id }); row(id)?.querySelector<HTMLElement>('[data-remove]')?.focus(); return; }
    const at = view.items.findIndex(item => item.id === id);
    const items = view.items.filter(item => item.id !== id);
    if (!items.length) { await look(input.value); return; } // the box may have changed meanwhile
    draw({ ...view, items, asking: undefined, failed: undefined });
    said.textContent = 'Removed';
    body.querySelectorAll<HTMLElement>('[data-remove]')[Math.min(at, items.length - 1)]?.focus();
  }

  input.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => { void look(input.value); }, TYPING_MS); });
  box.addEventListener('submit', event => { event.preventDefault(); void look(input.value); });

  async function start(): Promise<void> {
    clearTimeout(typing);
    const mine = ++revision;
    input.value = '';
    draw({ state: 'loading', query: '' });
    const account = await own<{ signed_in?: boolean }>('account.status', {}).catch(() => null);
    if (mine !== revision) return;
    if (account?.signed_in === false) draw({ state: 'signed_out' });
    else { await look(''); if (!box.hidden) input.focus(); }
  }
  // Someone else signed in, or the person signed out: their pages leave the screen.
  const accountChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    const account = area === 'local' ? changes[ACCOUNT_KEY] : undefined;
    if (account && (account.oldValue as any)?.user_id !== (account.newValue as any)?.user_id) void start();
  };
  const stored = globalThis.chrome?.storage?.onChanged;
  stored?.addListener(accountChanged);
  await start();
  return () => { stored?.removeListener(accountChanged); revision++; clearTimeout(typing); };
}
