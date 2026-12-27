// Every state of the popup, for the unit tests and the screenshots.
import type { OpenPage, PageSave } from './savedPages';
import type { Account, PopupState, Snapshot } from './popupView';

export const account: Account = { signed_in: true, helper_access: 'ready', user_email: 'sam@example.com', sources: { cloud: true }, fleet: { state: 'online' } };
export const snapshot: Snapshot = { supervisor_version: '1', native_host_connected: true, extension_connected: true, paused: false, now_running: null, fleet: null, recent_runs: [], flagged_workflows: 0 };

const SITE = 'nytimes.com';
const open = (page: PageSave, on = false): OpenPage => ({ page, site: { site: SITE, on } });
const state = (over: Partial<PopupState> = {}): PopupState => ({ account, snapshot, tabId: 1, icon: null, open: open({ state: 'ready' }), ...over });

export const popupFixtures: Record<string, PopupState> = {
  'signed-out': state({ account: { signed_in: false } }),
  'removed-browser': state({ account: { ...account, fleet: { state: 'stopped_revoked' } } }),
  ready: state(),
  saving: state({ open: open({ state: 'saving' }) }),
  saved: state({ open: open({ state: 'saved' }) }),
  'saved-part': state({ open: open({ state: 'saved', partial: true }) }),
  'not-saved': state({ open: open({ state: 'failed', why: 'server' }) }),
  'not-saved-kept': state({ open: open({ state: 'failed', why: 'kept' }) }),
  'not-saved-unreadable': state({ open: open({ state: 'failed', why: 'unreadable' }) }),
  'not-saved-full': state({ open: open({ state: 'failed', why: 'full' }) }),
  'not-saved-limit': state({ open: open({ state: 'failed', why: 'limit' }) }),
  'not-saved-account': state({ open: open({ state: 'failed', why: 'account' }) }),
  offline: state({ open: open({ state: 'waiting' }) }),
  'cant-be-saved': state({ open: { page: { state: 'unsavable', why: 'not_a_website' }, site: null } }),
  'private-window': state({ open: { page: { state: 'unsavable', why: 'private_window' }, site: null } }),
  'switch-on': state({ open: open({ state: 'saved' }, true) }),
  'switch-on-password-page': state({ open: { page: { state: 'ready' }, site: { site: SITE, on: true, skipped: true } } }),
  'switch-on-full': state({ open: { page: { state: 'ready' }, site: { site: SITE, on: true, full: true } } }),
  'switch-on-limit': state({ open: { page: { state: 'ready' }, site: { site: SITE, on: true, limit: true } } }),
  'switch-on-account': state({ open: { page: { state: 'ready' }, site: { site: SITE, on: true, account: true } } }),
  'switch-on-no-space': state({ open: { page: { state: 'ready' }, site: { site: SITE, on: true, no_space: true } } }),
  'long-site-name': state({ open: { page: { state: 'ready' }, site: { site: 'the-very-long-name-of-a-local-newspaper.example.com', on: true } } }),
  'notice-stop': state({ snapshot: { ...snapshot, now_running: { run_id: 'r', workflow_id: 'x/open' } } }),
  'notice-sign-in-again': state({ account: { ...account, fleet: { state: 'online', login_walls: ['linkedin', 'x'] } } }),
  'notice-lost': state({ open: { ...open({ state: 'ready' }), not_saved: 3 } }),
  'notice-allow-tasks': state({ account: { ...account, sources: { cloud: false } } }),
};
