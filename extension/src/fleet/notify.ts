// Browser notifications when RZN needs the person (backend docs/plans/browser-fleet/
// extension-runner.md section 3.9, first layer). The `notifications` permission is granted at
// install, so there is no prompt; the switch "Notify me when RZN needs me" (on by default, on the
// setup screen and in Settings) is the person's consent. Off means no notification of any kind.
//
// Six reasons, each with a fixed id per (reason, site) and at most one notification a day:
//   logged_out        an added account is signed out of its site      -> the site's login page
//   different_account a re-check found another handle than the added  -> the Account page
//   signed_out        RZN signed this browser out / device removed    -> the Account page
//   failed_in_a_row   three failed jobs in a row on one site          -> the Runs page for that site
//   update_needed     below the server's minimum extension version    -> the download link
//   update_manual     a newer release this browser cannot install     -> the join page
//                     itself (updater.ts fallback)
// A single failed job never notifies.

import { chromeKeyValueStore, type KeyValueStore } from './catalog';
import { loginUrlFor, TOP_SITES } from './accounts_list';
import { assetURL } from '../assetPath';

export type NotifyReason = 'logged_out' | 'different_account' | 'signed_out' | 'failed_in_a_row' | 'update_needed' | 'update_manual';

export const NOTIFY_ON_KEY = 'fleet.notify';
export const NOTIFY_SENT_KEY = 'fleet.notifySent';
export const FAIL_STREAK_KEY = 'fleet.failStreaks';
export const UPDATE_NOTICE_STORE_KEY = 'fleet.updateNotice';
export const NOTIFY_PREFIX = 'rzn-needs:';
export const NOTIFY_EVERY_MS = 24 * 60 * 60 * 1000;
export const FAILS_IN_A_ROW = 3;
/** Where a person gets the current extension by hand. */
export const JOIN_URL = 'https://app.rzn.ai/join';

export interface NotifyDeps {
  kv: KeyValueStore;
  /** Shows one notification. May throw (no `notifications` API, or Chrome refuses). */
  create: (id: string, options: { title: string; message: string }) => unknown | Promise<unknown>;
  /** `chrome.runtime.getURL` */
  getURL: (path: string) => string;
  openTab: (url: string) => unknown;
  now?: () => number;
  log?: (message: string) => void;
}

export interface Notifier {
  enabled(): Promise<boolean>;
  setEnabled(on: boolean): Promise<void>;
  loggedOut(system: string): Promise<boolean>;
  differentAccount(system: string): Promise<boolean>;
  signedOut(why?: string): Promise<boolean>;
  updateNeeded(minVersion?: string | null): Promise<boolean>;
  /** A newer release is out and this browser cannot write it itself. */
  updateManual(version: string): Promise<boolean>;
  /** One finished job on a site. Three failures in a row notify; a success starts the count again. */
  jobResult(workflowId: string, status: string): Promise<void>;
  /** The notification was clicked; false when the id is not ours. */
  clicked(id: string): Promise<boolean>;
}

const labelOf = (system: string) => TOP_SITES.find((s) => s.system === system)?.label ?? system;
export const siteOfWorkflow = (workflowId: string) => workflowId.split('/')[0] || workflowId;

export function createNotifier(deps: NotifyDeps): Notifier {
  const now = deps.now ?? Date.now;
  let warned = false;
  const idFor = (reason: NotifyReason, site = '') => `${NOTIFY_PREFIX}${reason}:${site}`;
  const enabled = async () => (await deps.kv.get<boolean>(NOTIFY_ON_KEY)) !== false;

  /** Once a day per id; nothing at all while the switch is off (so the first one after switching on still shows). */
  async function show(reason: NotifyReason, site: string, title: string, message: string): Promise<boolean> {
    if (!(await enabled())) return false;
    const id = idFor(reason, site);
    const sent = (await deps.kv.get<Record<string, number>>(NOTIFY_SENT_KEY)) ?? {};
    const live = Object.fromEntries(Object.entries(sent).filter(([, at]) => now() - at < NOTIFY_EVERY_MS));
    if (id in live) return false;
    await deps.kv.set(NOTIFY_SENT_KEY, { ...live, [id]: now() });
    try {
      await deps.create(id, { title, message });
      return true;
    } catch (error) {
      if (!warned) {
        warned = true;
        deps.log?.(`notification failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return false;
    }
  }

  async function urlFor(reason: NotifyReason, site: string): Promise<string> {
    const dashboard = (hash: string) => deps.getURL(`dashboard.html#${hash}`);
    switch (reason) {
      case 'logged_out':
        return loginUrlFor(site) ?? `https://${site}`;
      case 'failed_in_a_row':
        return dashboard(`runs?site=${encodeURIComponent(site)}`);
      case 'update_needed': {
        const notice = await deps.kv.get<{ downloadUrl?: string | null }>(UPDATE_NOTICE_STORE_KEY);
        return /^https:\/\//.test(notice?.downloadUrl ?? '') ? notice!.downloadUrl! : dashboard('account');
      }
      case 'update_manual':
        return JOIN_URL;
      default:
        return dashboard('account');
    }
  }

  return {
    enabled,
    setEnabled: (on) => deps.kv.set(NOTIFY_ON_KEY, on),
    loggedOut: (system) => show('logged_out', system, `Log back in to ${labelOf(system)}`, `RZN can't use your ${labelOf(system)} account until you are signed in again.`),
    differentAccount: (system) =>
      show('different_account', system, `Confirm which ${labelOf(system)} account RZN should use`, `${labelOf(system)} is signed in to a different account than the one you added.`),
    signedOut: (why) => show('signed_out', '', 'RZN needs you to sign in again', why || 'This browser was signed out of RZN, so it gets no jobs.'),
    updateNeeded: (minVersion) =>
      show('update_needed', '', 'Update the RZN extension', minVersion ? `RZN needs extension ${minVersion} or later to give this browser jobs.` : 'This extension is out of date, so it gets no jobs.'),
    updateManual: (version) =>
      show('update_manual', '', 'Update RZN', `RZN ${version} is out, and this browser can't update itself. Get it from the join page.`),
    async jobResult(workflowId, status) {
      if (status !== 'succeeded' && status !== 'failed' && status !== 'timed_out') return; // cancelled or interrupted says nothing about the site
      const site = siteOfWorkflow(workflowId);
      const streaks = (await deps.kv.get<Record<string, number>>(FAIL_STREAK_KEY)) ?? {};
      const count = status === 'succeeded' ? 0 : (streaks[site] ?? 0) + 1;
      await deps.kv.set(FAIL_STREAK_KEY, { ...streaks, [site]: count });
      if (count >= FAILS_IN_A_ROW) {
        await show('failed_in_a_row', site, `${labelOf(site)} jobs keep failing`, `The last ${count} jobs on ${labelOf(site)} failed in a row. Open Runs to see why.`);
      }
    },
    async clicked(id) {
      if (!id.startsWith(NOTIFY_PREFIX)) return false;
      const [reason, site = ''] = id.slice(NOTIFY_PREFIX.length).split(':');
      deps.openTab(await urlFor(reason as NotifyReason, site));
      return true;
    },
  };
}

/** The extension's notifier: `chrome.notifications`, `chrome.storage.local`, a new tab on click. */
export function chromeNotifier(): Notifier {
  return createNotifier({
    kv: chromeKeyValueStore(),
    getURL: (path) => assetURL(path),
    openTab: (url) => void chrome.tabs.create({ url }),
    log: (message) => console.warn(`[fleet] ${message}`),
    create: (id, options) => {
      if (!chrome.notifications?.create) throw new Error('chrome.notifications is unavailable');
      return chrome.notifications.create(id, { type: 'basic', iconUrl: assetURL('icons/brain-128.png'), ...options });
    },
  });
}
