// Wires the extension's own fleet modules into the service worker (backend
// docs/plans/browser-fleet/extension-runner.md section 3.3): the account (`account.ts`), the
// check-in client (`client.ts`) and the update notice (`version.ts`). background.ts only calls
// `installFleet()` at top level and routes the `fleet_account` message here.
//
// - Every worker start checks in once and keeps the 30 s alarm; the alarm checks in again.
// - No device token (signed out, or the browser is the helper's) means no check-in.
// - A revoked device is forgotten (the session stays), so the Account page offers "Add this browser".
// - After each check-in the update notice is recomputed, stored and shown on the toolbar badge.

import * as account from './account';
import { chromeKeyValueStore, idbCatalogStorage, type CatalogStorage, type KeyValueStore } from './catalog';
import { CHECK_IN_ALARM, createFleetClient, type AlarmsApi, type FleetClient, type FleetClientDeps, type FleetClientState } from './client';
import { NO_NOTICE, updateNoticeFor, type UpdateNotice } from './version';

export const UPDATE_NOTICE_KEY = 'fleet.updateNotice';
export const UPDATE_BADGE = { text: 'UPD', color: '#d74455' } as const;

type DeviceCredentials = Awaited<ReturnType<typeof account.getDeviceToken>>;

/** The slice of `account.ts` the boot uses (the module's shared instance in the extension). */
export interface AccountApi {
  getDeviceToken(): Promise<DeviceCredentials>;
  forgetDevice(): Promise<void>;
  handleMessage(message: any, sender: { id?: string; url?: string }): Promise<{ success: boolean; result?: any; error?: string }>;
}

export interface FleetBootDeps {
  account: AccountApi;
  kv: KeyValueStore;
  catalog: CatalogStorage;
  extensionVersion: string;
  /** Shows or clears the toolbar badge for the update notice. */
  setBadge?: (badge: { text: string; color: string } | null) => Promise<void> | void;
  alarms?: AlarmsApi;
  fetch?: typeof fetch;
  now?: () => number;
  /** Extra client wiring (jobs, accounts, busy); see `jobs.ts`. */
  client?: Partial<FleetClientDeps>;
}

export interface FleetBoot {
  client: FleetClient;
  /** Worker start: the alarm, one check-in, the notice. */
  start(): Promise<void>;
  /** True when the alarm was the fleet's. */
  handleAlarm(alarm: { name: string }): Promise<boolean>;
  /** The Account page's `fleet_account` calls, with the client's state and the update notice added to `account.status`. */
  handleMessage(message: any, sender: { id?: string; url?: string }): Promise<{ success: boolean; result?: any; error?: string }>;
  /** The notice held now (for the badge refresh in background.ts). */
  updateNotice(): UpdateNotice;
}

export function createFleetBoot(deps: FleetBootDeps): FleetBoot {
  let notice: UpdateNotice = NO_NOTICE;
  let badgeShown = false;

  const client = createFleetClient({
    serverUrl: async () => (await deps.account.getDeviceToken())?.server_url ?? '',
    getDeviceToken: async () => (await deps.account.getDeviceToken())?.device_token ?? null,
    catalog: deps.catalog,
    kv: deps.kv,
    extensionVersion: deps.extensionVersion,
    alarms: deps.alarms,
    fetch: deps.fetch,
    now: deps.now,
    ...deps.client,
  });

  async function showNotice(next: UpdateNotice) {
    notice = next;
    await deps.kv.set(UPDATE_NOTICE_KEY, next);
    if (next.updateNeeded) {
      badgeShown = true;
      await deps.setBadge?.(UPDATE_BADGE);
    } else if (badgeShown) {
      badgeShown = false;
      await deps.setBadge?.(null);
    }
  }

  /** After a check-in: forget a revoked device, recompute the notice from the last reply. */
  async function settle(state: FleetClientState) {
    if (state.status === 'stopped_revoked' && (await deps.account.getDeviceToken())) {
      await deps.account.forgetDevice();
    }
    if (state.status === 'online') {
      await showNotice(
        updateNoticeFor(
          { min_extension_version: state.minExtensionVersion, extension_download_url: state.extensionDownloadUrl },
          deps.extensionVersion,
        ),
      );
    }
  }

  return {
    client,
    async start() {
      notice = (await deps.kv.get<UpdateNotice>(UPDATE_NOTICE_KEY)) ?? NO_NOTICE;
      if (notice.updateNeeded) {
        // A reload with a newer manifest clears the notice before the next check-in.
        await showNotice(updateNoticeFor({ min_extension_version: notice.minVersion, extension_download_url: notice.downloadUrl }, deps.extensionVersion));
      }
      await client.start();
      await settle(await client.getState());
    },
    async handleAlarm(alarm) {
      if (alarm.name !== CHECK_IN_ALARM) return false;
      await settle(await client.checkIn());
      return true;
    },
    async handleMessage(message, sender) {
      const reply = await deps.account.handleMessage(message, sender);
      if (!reply.success) return reply;
      switch (message?.method) {
        case 'account.status': {
          const state = await client.getState();
          reply.result = {
            ...reply.result,
            fleet: { state: state.status, reason: state.reason, last_check_in_ms: state.lastCheckInMs },
            update_notice: notice,
          };
          break;
        }
        case 'account.sign_in':
        case 'account.add_browser':
          // A new device token: clear any revoke/dormant stop and check in now.
          await client.resume().catch(() => undefined);
          await settle(await client.getState());
          break;
        case 'account.sign_out':
          await client.stop();
          break;
      }
      return reply;
    },
    updateNotice: () => notice,
  };
}

/**
 * The service-worker wiring. Call once at the top level of background.ts so the alarm listener is
 * registered before Chrome delivers the alarm that woke the worker.
 */
export function installFleet(extra: Partial<FleetBootDeps> = {}): FleetBoot {
  const boot = createFleetBoot({
    account: extra.account ?? {
      getDeviceToken: account.getDeviceToken,
      forgetDevice: account.forgetDevice,
      handleMessage: account.handleFleetAccountMessage,
    },
    kv: extra.kv ?? chromeKeyValueStore(),
    catalog: extra.catalog ?? idbCatalogStorage(),
    extensionVersion: chrome.runtime.getManifest().version,
    setBadge: async (badge) => {
      await chrome.action?.setBadgeText?.({ text: badge?.text ?? '' });
      if (badge) await chrome.action?.setBadgeBackgroundColor?.({ color: badge.color });
    },
    ...extra,
  });
  chrome.alarms?.onAlarm?.addListener((alarm) => {
    void boot.handleAlarm(alarm).catch((error) => console.warn('[fleet] check-in failed:', error));
  });
  void boot.start().catch((error) => console.warn('[fleet] start failed:', error));
  return boot;
}
