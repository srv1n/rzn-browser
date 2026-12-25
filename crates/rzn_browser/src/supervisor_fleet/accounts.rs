//! The site accounts the person typed for each browser (backend
//! `docs/plans/browser-fleet/spec.md` 14.4, BFL-T-0028).
//!
//! Kept in `fleet_accounts.json` beside `fleet_config.json` (`browser_instance_id ->
//! [DeviceAccount]`); a page capture is held to them. The extension reads and reports the
//! accounts jobs run as (`extension/src/fleet/accounts_list.ts`). Entries a helper before
//! WAS-T-0052 read itself (`source: whoami`) are no longer kept current, so they are ignored.

use std::collections::BTreeMap;

use anyhow::{bail, Result};
use rzn_contracts::fleet::DeviceAccount;

use super::*;
use crate::fleet_cli::signin::browser_param;

/// The pilot's sites (spec 14.1).
pub(super) const SITES: [&str; 3] = ["x", "reddit", "linkedin"];
const ACCOUNTS_FILENAME: &str = "fleet_accounts.json";
const SOURCE_TYPED: &str = "typed";

/// Serializes read-modify-write of the accounts file.
static STORE_LOCK: Mutex<()> = Mutex::new(());

/// A bare, lowercase handle: `x` without `@`, `reddit` without `u/` or `/u/`, `linkedin` the
/// public profile slug (a profile URL gives its slug). `None` when nothing usable is left.
pub(crate) fn canonical_handle(system: &str, raw: &str) -> Option<String> {
    let lower = raw.trim().to_lowercase();
    let handle = match system {
        "x" => lower.trim_start_matches('@'),
        "reddit" => lower
            .strip_prefix("/u/")
            .or_else(|| lower.strip_prefix("u/"))
            .unwrap_or(&lower),
        "linkedin" => match lower.split_once("/in/") {
            Some((_, rest)) => rest.split(['/', '?', '#']).next().unwrap_or_default(),
            None => &lower,
        },
        _ => &lower,
    }
    .trim_matches('/');
    let usable =
        !handle.is_empty() && !handle.contains(char::is_whitespace) && !handle.contains('/');
    usable.then(|| handle.to_string())
}

fn put(accounts: &mut Vec<DeviceAccount>, system: &str, handle: &str, now: i64) {
    accounts.retain(|a| a.system != system);
    accounts.push(DeviceAccount {
        system: system.to_string(),
        account: handle.to_string(),
        source: SOURCE_TYPED.to_string(),
        checked_at_ms: now,
    });
    accounts.sort_by(|a, b| a.system.cmp(&b.system));
}

/// `fleet_accounts.json`: `browser_instance_id -> accounts`.
pub(super) struct AccountStore {
    path: PathBuf,
}

impl AccountStore {
    pub(super) fn machine() -> Self {
        Self::at(crate::fleet_cli::fleet_config_path().with_file_name(ACCOUNTS_FILENAME))
    }

    pub(super) fn at(path: PathBuf) -> Self {
        Self { path }
    }

    fn load(&self) -> BTreeMap<String, Vec<DeviceAccount>> {
        fs::read(&self.path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn update(&self, change: impl FnOnce(&mut BTreeMap<String, Vec<DeviceAccount>>)) {
        let _one = STORE_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        let mut all = self.load();
        change(&mut all);
        all.retain(|_, accounts| !accounts.is_empty());
        let written = serde_json::to_vec_pretty(&all)
            .map_err(io_error)
            .and_then(|bytes| {
                let tmp = self.path.with_extension("json.tmp");
                fs::write(&tmp, bytes)?;
                fs::rename(&tmp, &self.path)
            });
        if let Err(err) = written {
            tracing::warn!("fleet: could not write {}: {err}", self.path.display());
        }
    }

    pub(super) fn accounts(&self, browser: &str) -> Vec<DeviceAccount> {
        let mut accounts = self.load().remove(browser).unwrap_or_default();
        accounts.retain(|a| a.source == SOURCE_TYPED);
        accounts
    }

    /// The person's own entry for a site; an empty account removes the site's entry.
    pub(super) fn set_typed(&self, browser: &str, system: &str, account: Option<&str>, now: i64) {
        self.update(|all| {
            let accounts = all.entry(browser.to_string()).or_default();
            match account {
                Some(handle) => put(accounts, system, handle, now),
                None => accounts.retain(|a| a.system != system),
            }
        });
    }

    /// Drop the accounts of `browser`, or of every browser when `None`.
    pub(super) fn forget(&self, browser: Option<&str>) {
        self.update(|all| match browser {
            Some(id) => {
                all.remove(id);
            }
            None => all.clear(),
        });
    }
}

/// The accounts (`<system>:<handle>`) the browser of `tab_ref` is known to hold on `system`.
pub(crate) fn known_accounts(tab_ref: Option<&str>, system: &str) -> Vec<String> {
    let Some(tab) = tab_ref.and_then(|tab| rzn_contracts::workflow::parse_tab_ref(tab).ok()) else {
        return Vec::new();
    };
    AccountStore::machine()
        .accounts(&tab.browser_instance_id)
        .into_iter()
        .filter(|held| held.system == system)
        .map(|held| format!("{system}:{}", held.account.to_lowercase()))
        .collect()
}

/// `account.status`'s `accounts`: what the calling browser holds.
pub(crate) fn site_accounts(browser: Option<&str>) -> Value {
    let accounts = browser.map_or_else(Vec::new, |id| AccountStore::machine().accounts(id));
    serde_json::to_value(accounts).unwrap_or_else(|_| json!([]))
}

/// `account.set_site_account {browser_instance_id, system, account}`: the person types the
/// account a browser holds on a site; an empty account clears it.
pub(crate) fn set_site_account_rpc(params: &Value) -> Result<Value> {
    let Some(browser) = browser_param(params) else {
        bail!("missing browser_instance_id");
    };
    let system = params["system"].as_str().unwrap_or_default().trim();
    if !SITES.contains(&system) {
        bail!("system must be one of {}", SITES.join(", "));
    }
    let raw = params["account"].as_str().unwrap_or_default();
    let handle = canonical_handle(system, raw);
    if handle.is_none() && !raw.trim().is_empty() {
        bail!("{raw:?} is not a {system} account");
    }
    AccountStore::machine().set_typed(browser, system, handle.as_deref(), now_ms());
    Ok(json!({ "ok": true, "accounts": site_accounts(Some(browser)) }))
}
