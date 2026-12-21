//! Which site account each browser holds (backend `docs/plans/browser-fleet/spec.md` 14.4,
//! BFL-T-0028, supervisor side).
//!
//! The supervisor runs the site's read-only `<system>/whoami` workflow locally in a browser (not
//! a server job): when the browser's loop starts, once a day per site, after "I've logged in"
//! (`fleet.site_cleared`) and after a new login wall. The workflow ends with output
//! `{"account": "<handle>"}`, or fails `login_required` (an auth wall). What it found is kept in
//! `fleet_accounts.json` beside `fleet_config.json` (`browser_instance_id -> [DeviceAccount]`)
//! and sent in every check-in's `DeviceHealth.accounts`. The person may type an account on the
//! Account page (`account.set_site_account`, source `typed`) when `whoami` cannot read it.
//!
//! Merge rules: a `whoami` handle replaces the site's entry (a typed one too); `login_required`
//! removes it; any other failure keeps what was there.

use std::collections::BTreeMap;

use anyhow::{bail, Result};
use rzn_contracts::fleet::DeviceAccount;

use super::browsers::{browser_session, MachineSlot};
use super::*;
use crate::fleet_cli::signin::browser_param;

/// The pilot's sites (spec 14.1).
pub(super) const SITES: [&str; 3] = ["x", "reddit", "linkedin"];
const ACCOUNTS_FILENAME: &str = "fleet_accounts.json";
/// A site's account is read again after a day.
const WHOAMI_EVERY_MS: i64 = 24 * 60 * 60 * 1_000;
/// Bounds a check (the loop waits for it, so its check-ins pause meanwhile).
const WHOAMI_DEADLINE: Duration = Duration::from_secs(60);
const SOURCE_WHOAMI: &str = "whoami";
const SOURCE_TYPED: &str = "typed";

/// Serializes read-modify-write of the accounts file across the browsers' loops.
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

/// What one `whoami` run found.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum WhoamiOutcome {
    Found(String),
    LoginRequired,
    /// Anything else: the site's entry stays as it was.
    Failed,
}

/// Read a `whoami` run: its output's `account`, or a `login_required` / auth-wall failure.
pub(super) fn whoami_outcome(system: &str, result: &RunResult) -> WhoamiOutcome {
    if result.status == RunStatus::Succeeded {
        return result
            .output
            .as_ref()
            .and_then(|output| find_string_field(output, "account"))
            .and_then(|handle| canonical_handle(system, &handle))
            .map_or(WhoamiOutcome::Failed, WhoamiOutcome::Found);
    }
    let error = result.error.as_ref();
    let text = format!(
        "{} {} {}",
        error.map_or("", |e| e.code.as_str()),
        error.map_or("", |e| e.message.as_str()),
        result
            .failure_summary
            .as_ref()
            .map_or("", |f| f.error_class.as_str()),
    )
    .to_ascii_lowercase();
    if ["login_required", "login required", "auth_wall"]
        .iter()
        .any(|marker| text.contains(marker))
    {
        WhoamiOutcome::LoginRequired
    } else {
        WhoamiOutcome::Failed
    }
}

/// Apply one `whoami` outcome to a browser's accounts (the merge rules in the module doc).
pub(super) fn merge_whoami(
    accounts: &mut Vec<DeviceAccount>,
    system: &str,
    outcome: &WhoamiOutcome,
    now: i64,
) {
    match outcome {
        WhoamiOutcome::Found(handle) => {
            put(accounts, system, handle, SOURCE_WHOAMI, now);
        }
        WhoamiOutcome::LoginRequired => accounts.retain(|a| a.system != system),
        WhoamiOutcome::Failed => {}
    }
}

fn put(accounts: &mut Vec<DeviceAccount>, system: &str, handle: &str, source: &str, now: i64) {
    accounts.retain(|a| a.system != system);
    accounts.push(DeviceAccount {
        system: system.to_string(),
        account: handle.to_string(),
        source: source.to_string(),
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
        self.load().remove(browser).unwrap_or_default()
    }

    fn apply(&self, browser: &str, system: &str, outcome: &WhoamiOutcome, now: i64) {
        self.update(|all| {
            merge_whoami(
                all.entry(browser.to_string()).or_default(),
                system,
                outcome,
                now,
            )
        });
    }

    /// The person's own entry for a site; an empty account removes the site's entry.
    fn set_typed(&self, browser: &str, system: &str, account: Option<&str>, now: i64) {
        self.update(|all| {
            let accounts = all.entry(browser.to_string()).or_default();
            match account {
                Some(handle) => put(accounts, system, handle, SOURCE_TYPED, now),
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

/// Runs `<system>/whoami` in one browser.
#[async_trait]
pub(super) trait Whoami: Send + Sync {
    /// `None` when it could not run now (the browser is busy); it is tried again later.
    async fn whoami(&self, browser: &str, system: &str) -> Option<WhoamiOutcome>;
}

/// One browser loop's `whoami` schedule.
pub(super) struct BrowserAccounts {
    pub(super) store: AccountStore,
    whoami: Arc<dyn Whoami>,
    /// When each site was last read in this process.
    attempts: Mutex<HashMap<String, i64>>,
    /// Sites to read at the next chance: after "I've logged in" or a new login wall.
    forced: Mutex<Vec<String>>,
}

impl BrowserAccounts {
    pub(super) fn new(store: AccountStore, whoami: Arc<dyn Whoami>) -> Self {
        Self {
            store,
            whoami,
            attempts: Mutex::new(HashMap::new()),
            forced: Mutex::new(Vec::new()),
        }
    }

    pub(super) fn force(&self, system: &str) {
        let mut forced = self.forced.lock().unwrap_or_else(PoisonError::into_inner);
        if SITES.contains(&system) && !forced.iter().any(|s| s == system) {
            forced.push(system.to_string());
        }
    }

    /// A site that newly shows a login wall is read again.
    pub(super) fn walls_changed(&self, before: &[String], after: &[String]) {
        for site in after.iter().filter(|site| !before.contains(site)) {
            self.force(site);
        }
    }

    /// The next site to read: a forced one, else one neither read nor tried for a day.
    fn next_due(&self, browser: &str, now: i64) -> Option<String> {
        if let Some(site) = self
            .forced
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .first()
        {
            return Some(site.clone());
        }
        let held = self.store.accounts(browser);
        let attempts = self.attempts.lock().unwrap_or_else(PoisonError::into_inner);
        let stale = |at: i64| now - at >= WHOAMI_EVERY_MS;
        SITES
            .iter()
            .find(|site| {
                attempts.get(**site).is_none_or(|at| stale(*at))
                    && held
                        .iter()
                        .find(|a| a.system == **site)
                        .is_none_or(|a| stale(a.checked_at_ms))
            })
            .map(|site| site.to_string())
    }

    /// Read one due site's account when the machine is free (`busy`: a run holds the browser or
    /// automation is paused). One site per check-in keeps the loop responsive.
    pub(super) async fn refresh_one(&self, browser: &str, machine: &MachineSlot, busy: bool) {
        if busy {
            return;
        }
        let now = now_ms();
        let Some(system) = self.next_due(browser, now) else {
            return;
        };
        if !machine.try_reserve(browser) {
            return;
        }
        let outcome = self.whoami.whoami(browser, &system).await;
        machine.release(browser);
        let Some(outcome) = outcome else {
            return;
        };
        tracing::info!(browser, system, ?outcome, "fleet: whoami");
        self.attempts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(system.clone(), now);
        self.forced
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retain(|s| s != &system);
        self.store.apply(browser, &system, &outcome, now_ms());
    }
}

/// Runs the bundled `<system>/whoami` workflow through the shared runner, in the browser.
pub(super) struct StateWhoami {
    pub(super) state: Arc<SupervisorState>,
}

struct QuietSink;
impl RunEventSink for QuietSink {}

#[async_trait]
impl Whoami for StateWhoami {
    async fn whoami(&self, browser: &str, system: &str) -> Option<WhoamiOutcome> {
        let workflow_id = format!("{system}/whoami");
        let params = HashMap::new();
        let loaded = self
            .state
            .resolve_local_workflow(&workflow_id)
            .and_then(|path| {
                Ok((
                    load_workflow_for_run(&path.to_string_lossy(), &params)?,
                    path,
                ))
            });
        let (workflow, path) = match loaded {
            Ok(loaded) => loaded,
            Err(err) => {
                tracing::debug!("fleet: {workflow_id} unavailable: {err:#}");
                return Some(WhoamiOutcome::Failed);
            }
        };
        let run_id = format!("fleet-whoami-{system}-{}", now_ms());
        let steps = workflow.steps.len();
        let claimed = self.state.control.try_begin_run(
            run_id.clone(),
            workflow_id,
            "fleet_whoami".into(),
            steps,
        );
        if claimed.is_err() {
            return None;
        }
        let _run_guard = FleetRunGuard {
            state: self.state.clone(),
            run_id: run_id.clone(),
        };
        let transport = InProcessTransport {
            state: self.state.clone(),
            cancel: Arc::new(AtomicBool::new(false)),
        };
        let opts = RunOptions {
            run_id,
            workflow_hash: None,
            params,
            deadline: Some(WHOAMI_DEADLINE),
            session: browser_session(browser, "fleet_whoami", None),
            snapshot_mode: SnapshotMode::None,
            workflow_path: path.to_string_lossy().into_owned(),
            artifacts_dir: None,
        };
        let result = execute_workflow(&transport, &QuietSink, workflow, opts).await;
        Some(whoami_outcome(system, &result))
    }
}
