// The "run read-only jobs in this browser" switch (backend docs/plans/browser-fleet/open-pool.md
// section 5.3), with the counts under it on the Account page. The extension's worker holds the
// server call and the device token (fleet/pool.ts); the page sends `account.get_pool` / `account.set_pool`.
import { TOP_SITES, BETA_DISCLAIMER } from '../../fleet/accounts_list';
import type { PoolView } from '../../fleet/pool';
import { esc, RpcClient } from '../shared';

export const POOL_CONSENT = 'Let RZN run read-only jobs in this browser on the accounts you add below. RZN never posts, votes, follows or messages.';

/** The view, or null when the extension cannot answer (no extension account) or the server has no pool. */
export async function readPool(own: RpcClient): Promise<PoolView | null> {
  try {
    const view = await own<PoolView>('account.get_pool', {});
    return view && view.available ? view : null;
  } catch { return null; }
}

const label = (system: string) => TOP_SITES.find(s => s.system === system)?.label ?? system.charAt(0).toUpperCase() + system.slice(1);

const toggle = (view: PoolView) =>
  `<label class="check"><input type="checkbox" data-pool ${view.signed_in ? '' : 'disabled'} ${view.joined ? 'checked' : ''}> <b>Run read-only jobs in this browser</b></label><p class="muted small">${esc(POOL_CONSENT)}</p>${view.signed_in ? '' : '<p class="muted small">Sign in to RZN to turn this on.</p>'}`;

/** Setup screen 2: the consent and its one switch, the spare-account disclaimer under it. */
export const poolConsentCard = (view: PoolView) =>
  `<div class="card" data-pool-card><div class="card-head"><h2>Help RZN</h2></div>${toggle(view)}<p class="banner warn small" data-disclaimer role="note">${esc(BETA_DISCLAIMER)}</p></div>`;

/** Account page: the switch, jobs today per site, jobs this month. */
export function poolAccountCard(view: PoolView): string {
  const sites = Object.entries(view.today).filter(([, n]) => n > 0);
  const today = sites.length ? sites.map(([s, n]) => `<div class="device-row"><div class="device-text"><b>${esc(label(s))}</b></div><span data-jobs-today="${esc(s)}">${n}</span></div>`).join('') : '<p class="muted small">None yet today.</p>';
  const month = view.month === null ? '' : `<p class="small" data-jobs-month>Jobs this month: <b>${view.month}</b></p>`;
  return `<div class="card" data-pool-card><div class="card-head"><h2>Help RZN</h2></div>${toggle(view)}<h3>Jobs today</h3>${today}${month}</div>`;
}

/** A change goes to the worker; a failure puts the switch back and reports the error. */
export function wirePool(root: HTMLElement, own: RpcClient, onError: (message: string) => void): void {
  const box = root.querySelector<HTMLInputElement>('[data-pool]');
  box?.addEventListener('change', async () => {
    const wanted = box.checked;
    try { await own('account.set_pool', { join: wanted }); }
    catch (cause) { box.checked = !wanted; onError(`Couldn't change that. ${cause instanceof Error ? cause.message : 'Try again.'}`); }
  });
}
