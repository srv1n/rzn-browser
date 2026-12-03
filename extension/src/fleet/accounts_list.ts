// The accounts the person added (backend docs/plans/browser-fleet/extension-runner.md section 3.8).
//
// Nothing here reads a site on its own initiative for a site the person did not add: a fresh sign-in
// reads nothing. Check runs one site's whoami once when the person presses the button. Only added
// accounts are reported in check-ins, so only they get jobs. The daily re-check covers added,
// checked accounts only; a logout or a different handle stops that site being reported.

import type { KeyValueStore } from './catalog';
import { canonicalHandle, type AccountsSource } from './client';
import type { DeviceAccount } from './contract';

export const ADDED_KEY = 'fleet.addedAccounts';
export const SETUP_DONE_KEY = 'fleet.setupDone';
/** An added, checked account is read again after a day. */
export const RECHECK_EVERY_MS = 24 * 60 * 60 * 1000;

/** The sites with a whoami workflow today, in the order the setup screen lists them. */
export const TOP_SITES = [
  { system: 'x', label: 'X', host: 'x.com', login_url: 'https://x.com/i/flow/login' },
  { system: 'reddit', label: 'Reddit', host: 'reddit.com', login_url: 'https://www.reddit.com/login' },
  { system: 'linkedin', label: 'LinkedIn', host: 'linkedin.com', login_url: 'https://www.linkedin.com/login' },
] as const;

export const BETA_DISCLAIMER =
  'RZN is in beta. Use a spare account, not your main one. Jobs run in your browser as that account and a site may limit or suspend it.';

/** `active` is reported; `logged_out` and `confirm` (a different handle turned up) are not. */
export type AddedState = 'active' | 'logged_out' | 'confirm';

export interface AddedAccount {
  system: string;
  handle: string;
  source: 'checked' | 'typed';
  /** When the handle was last read or typed. */
  checked_at: number;
  state: AddedState;
  /** The handle a re-check found when it was not the added one. */
  seen_handle?: string;
  /** The last re-check attempt, so a failing site is not retried at every check-in. */
  last_attempt?: number;
}

export type CheckOutcome =
  | { result: 'signed_in'; handle: string }
  | { result: 'not_signed_in'; login_url: string | null }
  | { result: 'busy' }
  | { result: 'unsupported' }
  | { result: 'error'; message: string };

/** The browser is held by a job or a local run: the read did not start. */
export class BusyError extends Error {
  constructor() {
    super('the browser is busy');
  }
}
/** The catalog holds no `<site>/whoami`. */
export class NoWhoamiError extends Error {
  constructor(site: string) {
    super(`no ${site}/whoami in the catalog`);
  }
}

export const loginUrlFor = (system: string): string | null => TOP_SITES.find((s) => s.system === system)?.login_url ?? null;
const validSystem = (system: string) => /^[a-z0-9_-]+$/.test(system);

export interface AccountsListDeps {
  kv: KeyValueStore;
  /** Runs the site's whoami through the gate: a handle, null for a login wall; throws `BusyError`, `NoWhoamiError` or any other failure. */
  runWhoami: (site: string) => Promise<string | null>;
  now?: () => number;
  /** A re-check found an added account logged out. */
  onLoggedOut?: (system: string) => void | Promise<void>;
  /** A re-check found another handle than the added one. */
  onDifferent?: (system: string) => void | Promise<void>;
}

export interface AccountsList extends AccountsSource {
  added(): Promise<AddedAccount[]>;
  /** One read of one site, now. Stores nothing: the person adds the account after seeing the handle. */
  check(system: string): Promise<CheckOutcome>;
  add(system: string, handle: string, source: 'checked' | 'typed'): Promise<boolean>;
  remove(system: string): Promise<void>;
  /** The person confirms the handle a re-check found. */
  confirm(system: string): Promise<boolean>;
  setupDone(): Promise<boolean>;
  finishSetup(): Promise<void>;
}

export function createAccountsList(deps: AccountsListDeps): AccountsList {
  const now = deps.now ?? Date.now;
  const forced = new Set<string>();
  const added = async () => (await deps.kv.get<AddedAccount[]>(ADDED_KEY)) ?? [];
  const save = (accounts: AddedAccount[]) => deps.kv.set(ADDED_KEY, accounts);
  const update = async (system: string, change: Partial<AddedAccount>) =>
    save((await added()).map((a) => (a.system === system ? { ...a, ...change } : a)));

  return {
    added,
    /** The person reported the site's login wall cleared: its re-check is due now (only if it was added). */
    force(system) {
      forced.add(system);
    },
    /** Reported in check-ins: active accounts only. */
    async list(): Promise<DeviceAccount[]> {
      return (await added())
        .filter((a) => a.state === 'active')
        .map((a) => ({ system: a.system, account: a.handle, source: a.source === 'typed' ? 'typed' : 'whoami', checked_at_ms: a.checked_at }));
    },
    async check(system) {
      if (!validSystem(system)) return { result: 'unsupported' };
      try {
        const found = await deps.runWhoami(system);
        const handle = found === null ? null : canonicalHandle(system, found);
        return handle ? { result: 'signed_in', handle } : { result: 'not_signed_in', login_url: loginUrlFor(system) };
      } catch (error) {
        if (error instanceof BusyError) return { result: 'busy' };
        if (error instanceof NoWhoamiError) return { result: 'unsupported' };
        return { result: 'error', message: error instanceof Error ? error.message : String(error) };
      }
    },
    async add(system, raw, source) {
      const handle = validSystem(system) ? canonicalHandle(system, raw) : null;
      if (!handle) return false;
      const rest = (await added()).filter((a) => a.system !== system);
      await save([...rest, { system, handle, source, checked_at: now(), state: 'active' }]);
      return true;
    },
    async remove(system) {
      await save((await added()).filter((a) => a.system !== system));
    },
    async confirm(system) {
      const held = (await added()).find((a) => a.system === system);
      if (!held || held.state !== 'confirm' || !held.seen_handle) return false;
      await update(system, { handle: held.seen_handle, seen_handle: undefined, state: 'active', checked_at: now() });
      return true;
    },
    async setupDone() {
      return (await deps.kv.get<boolean>(SETUP_DONE_KEY)) === true;
    },
    async finishSetup() {
      await deps.kv.set(SETUP_DONE_KEY, true);
    },
    /** The daily re-check: one added, checked account per check-in, never a site that was not added. */
    async refresh(busy) {
      if (busy) return;
      const due = (await added()).find(
        (a) =>
          a.source === 'checked' &&
          a.state !== 'confirm' &&
          (forced.has(a.system) || now() - (a.last_attempt ?? a.checked_at) >= RECHECK_EVERY_MS),
      );
      if (!due) return;
      forced.delete(due.system);
      let found: string | null;
      try {
        found = await deps.runWhoami(due.system);
      } catch (error) {
        // A busy browser is tried again at the next check-in; any other failure waits a day.
        if (!(error instanceof BusyError)) await update(due.system, { last_attempt: now() });
        return;
      }
      const handle = found === null ? null : canonicalHandle(due.system, found);
      if (handle === null) {
        await update(due.system, { state: 'logged_out', last_attempt: now() });
        await deps.onLoggedOut?.(due.system);
      } else if (handle !== due.handle) {
        await update(due.system, { state: 'confirm', seen_handle: handle, last_attempt: now() });
        await deps.onDifferent?.(due.system);
      } else {
        await update(due.system, { state: 'active', checked_at: now(), last_attempt: now() });
      }
    },
  };
}
