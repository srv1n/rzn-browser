import { describe, expect, it, vi } from 'vitest';
import { mountAccount } from '.';
import { POOL_CONSENT, poolAccountCard, poolConsentCard, readPool } from './pool_card';
import { TestElement, TestRoot, route } from '../testDom';

const view = { available: true, signed_in: true, joined: false, today: { reddit: 2, x: 1 }, month: 12 };
const signedIn = { signed_in: true, enrolled: true, user_email: 'me@example.com', server_url: 'https://app.rzn.ai', fleet: { state: 'polling' } };

describe('pool card', () => {
  it('consent shows the exact text, an off switch and the disclaimer', () => {
    const html = poolConsentCard(view);
    expect(html).toContain(POOL_CONSENT);
    expect(POOL_CONSENT).toBe('Let RZN run read-only jobs in this browser on the accounts you add below. RZN never posts, votes, follows or messages.');
    expect(html).toContain('data-pool'); expect(html).not.toContain('checked'); expect(html).toContain('data-disclaimer');
  });

  it('account card shows jobs today per site and the month', () => {
    const html = poolAccountCard(view);
    expect(html).toContain('Jobs today'); expect(html).toContain('data-jobs-today="reddit">2<'); expect(html).toContain('Jobs this month: <b>12</b>');
  });

  it('signed out disables the switch', () => expect(poolConsentCard({ ...view, signed_in: false })).toContain('disabled'));

  it('hidden when the server has no pool or the call fails', async () => {
    expect(await readPool(async () => ({ ...view, available: false }) as any)).toBeNull();
    expect(await readPool(async () => { throw new Error('x'); })).toBeNull();
  });

  it('saves pool consent immediately and retains a failed choice', async () => {
    const root = new TestRoot();
    const box = new TestElement();
    root.children.set('[data-pool]', box);
    const own = vi.fn(async (method: string) => {
      if (method === 'account.set_pool') throw new Error('Offline');
      return method === 'account.status' ? signedIn : view;
    });
    const dispose = await mountAccount(root as any, own as any, route('account'));
    box.checked = true;
    await box.fire('change');
    expect(own).toHaveBeenCalledWith('account.set_pool', { join: true });
    expect(box.checked).toBe(true);
    dispose();
  });

  it('the Account page shows the card only when the extension reports a pool', async () => {
    const own: any = vi.fn(async (m: string) => m === 'account.get_pool' ? view : m === 'account.status' ? signedIn : {});
    const root = new TestRoot();
    const dispose = await mountAccount(root as any, own, route('account'));
    expect(root.innerHTML).toContain('Jobs today'); dispose();
    const none: any = vi.fn(async (m: string) => m === 'account.get_pool' ? { ...view, available: false } : m === 'account.status' ? signedIn : {});
    const root2 = new TestRoot();
    const d2 = await mountAccount(root2 as any, none, route('account'));
    expect(root2.innerHTML).not.toContain('Jobs today'); d2();
  });
});
