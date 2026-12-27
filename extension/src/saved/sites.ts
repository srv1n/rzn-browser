// The sites the person switched on ("Save everything here"), kept in this browser. The worker, the popup
// and the Settings page all use this list. An older version kept it in the RZN app on the computer: it
// is copied from there once, and never read there again.
import { siteOf, switchedOn } from '../capture';
import { STORAGE_KEY as ACCOUNT_KEY } from '../fleet/account';

const KEY = 'saved_sites';
type Held = { sites: string[]; /** Switched off before the old list was copied: the copy leaves them off. */ off: string[]; copied: boolean;
  /** Whose `sites` these are; none yet: they go to the next person who signs in. */ owner?: string;
  /** The lists of the other people who use this browser. */ others?: Record<string, string[]> };

/** Some well-known banks and payment sites, where the switch is not offered. Not a complete list, and
 *  never shown as one: the check for a password or card-number field covers every site. */
const BANKS = [
  'bankofamerica.com', 'barclays.co.uk', 'bnpparibas.fr', 'bnpparibas.net', 'capitalone.com', 'chase.com', 'citi.com', 'commbank.com.au', 'db.com', 'deutsche-bank.de',
  'fidelity.com', 'halifax.co.uk', 'hdfcbank.com', 'hsbc.com', 'hsbc.co.uk', 'icicibank.com', 'ing.com', 'ing.nl', 'lloydsbank.co.uk', 'lloydsbank.com', 'monzo.com', 'n26.com',
  'nationwide.co.uk', 'natwest.com', 'onlinesbi.sbi', 'paypal.com', 'pnc.com', 'revolut.com', 'santander.co.uk', 'santander.com', 'schwab.com', 'sparkasse.de', 'starlingbank.com',
  'td.com', 'usbank.com', 'vanguard.com', 'venmo.com', 'wellsfargo.com', 'wise.com',
];
export const isBank = (site: string) => switchedOn(BANKS, site);

/** A typed or stored site as a bare host; null when it is not one. */
export function siteName(typed: string): string | null {
  const text = typed.trim();
  const site = siteOf(/^[a-z]+:\/\//i.test(text) ? text : `http://${text}`);
  return site && /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(site) ? site : null;
}

/** The person signed in; '' when nobody is. */
const signedIn = async (): Promise<string> => {
  const account = (await chrome.storage.local.get(ACCOUNT_KEY))[ACCOUNT_KEY] as { server_url?: string; user_id?: string } | undefined;
  return account?.user_id ? `${account.server_url} ${account.user_id}` : '';
};
/** The list as this person has it: never another person's sites. */
function seenBy(me: string, held: Held): Held {
  if (held.owner === me) return held;
  const own = held.others?.[me] ?? [];
  if (!held.owner) return { ...held, owner: me, sites: [...new Set([...own, ...held.sites])] };
  return { ...held, owner: me, sites: own, off: [], others: { ...held.others, [held.owner]: held.sites } };
}
const read = async (): Promise<Held> => ({ sites: [], off: [], copied: false, ...(await chrome.storage.local.get(KEY))[KEY] as Partial<Held> });
/** One change at a time, also between the worker and an open Settings page. */
const change = (next: (held: Held) => Held): Promise<Held> => navigator.locks.request(KEY, async () => {
  const held = next(seenBy(await signedIn(), await read()));
  await chrome.storage.local.set({ [KEY]: held });
  return held;
}) as Promise<Held>;

export async function savedSites(): Promise<string[]> {
  const me = await signedIn(), held = await read();
  // Written down at once: a list without an owner would go to the next person too.
  return (me && held.owner !== me ? await change(same => same) : seenBy(me, held)).sites;
}

export async function setSite(site: string, on: boolean): Promise<string[]> {
  return (await change(held => ({
    ...held,
    sites: on ? [...new Set([...held.sites, site])] : held.sites.filter(other => other !== site),
    off: held.copied ? [] : on ? held.off.filter(other => other !== site) : [...new Set([...held.off, site])],
  }))).sites;
}

/** Takes the old list over once. `ask` answers the app's settings, and fails when the app does not answer. */
export async function copyOldSites(ask: () => Promise<{ capture_sites?: unknown }>): Promise<void> {
  if ((await read()).copied) return;
  const old = (await ask()).capture_sites;
  const names = (Array.isArray(old) ? old : []).map(site => siteName(String(site))).filter((site): site is string => !!site && !isBank(site));
  await change(held => held.copied ? held : { sites: [...new Set([...held.sites, ...names.filter(site => !held.off.includes(site))])], off: [], copied: true });
}
