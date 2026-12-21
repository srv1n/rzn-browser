//! A fleet device is one browser profile (backend `docs/plans/browser-fleet/spec.md` 14.3,
//! BFL-T-0027).
//!
//! `fleet_config.json` holds a device per `browser_instance_id`; this module runs one fleet loop
//! per enrolled browser, each with its own token, journal and results. A loop checks in only
//! while its browser's bridge is connected, runs its jobs in that browser and nowhere else, and
//! keeps its own status, cancel and login walls. The machine still runs one job at a time
//! ([`MachineSlot`]) and holds one catalog. Every few seconds the supervisor ties an untied
//! device (a typed code, or a machine's single device from before 2 Dec) to the first connected
//! browser that has none, and starts loops for newly enrolled browsers.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use anyhow::Result;
use rzn_contracts::workflow::FailureSummary;

use super::*;
use crate::fleet_cli::signin::browser_param;
use crate::fleet_cli::{machine_config, BrowserDevice, FleetDeviceConfig};
use crate::workflow_health::{fingerprint, ErrorClass};

/// Per-browser state lives under `<runtime dir>/fleet_browsers/<browser_instance_id>/`.
const BROWSERS_DIRNAME: &str = "fleet_browsers";
/// How often the supervisor looks for an untied device and newly enrolled browsers.
const BROWSER_SCAN_SECS: u64 = 5;

/// A browser's loop: its device, published status and supervising task.
struct FleetRuntime {
    device_id: String,
    shared: Arc<FleetShared>,
    handle: JoinHandle<()>,
}

static FLEET_RUNTIME: Mutex<BTreeMap<String, FleetRuntime>> = Mutex::new(BTreeMap::new());
/// The supervisor the loops run against, recorded at `serve` start.
static FLEET_SUPERVISOR: Mutex<Option<Weak<SupervisorState>>> = Mutex::new(None);
/// Serializes starting and stopping loops so two calls cannot leak or double a loop.
static FLEET_START_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// The machine's one job slot, shared by every browser's loop.
static MACHINE: LazyLock<Arc<MachineSlot>> = LazyLock::new(Arc::default);

/// The pilot runs one fleet job (or `whoami`) per machine at a time: the browser holding the
/// slot may claim; every other browser's check-in asks for no job.
#[derive(Default)]
pub(super) struct MachineSlot(Mutex<Option<String>>);

impl MachineSlot {
    /// Take the slot for `browser` (kept if it already holds it). Whether it holds it now.
    pub(super) fn try_reserve(&self, browser: &str) -> bool {
        let mut holder = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        match holder.as_deref() {
            None => {
                *holder = Some(browser.to_string());
                true
            }
            Some(current) => current == browser,
        }
    }

    pub(super) fn release(&self, browser: &str) {
        let mut holder = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if holder.as_deref() == Some(browser) {
            *holder = None;
        }
    }
}

fn supervisor() -> Option<Arc<SupervisorState>> {
    FLEET_SUPERVISOR
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()
        .and_then(Weak::upgrade)
}

/// Record the supervisor and keep the browsers' loops in step with `fleet_config.json`. No loop
/// starts when nothing is enrolled, so local-only supervisors are unchanged.
pub(crate) fn maybe_spawn_fleet_loop(state: Arc<SupervisorState>) {
    *FLEET_SUPERVISOR
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = Some(Arc::downgrade(&state));
    drop(state);
    tokio::spawn(async {
        while supervisor().is_some() {
            sync_loops(false).await;
            sleep_ms(BROWSER_SCAN_SECS * 1_000).await;
        }
    });
}

/// Bring every enrolled browser's loop up with its current device, also restarting loops that
/// ended (stopped, revoked, crashed). Called after enroll and sign-in. Whether any loop runs.
pub(crate) async fn restart_fleet_loop() -> bool {
    sync_loops(true).await
}

/// Tie an untied device to a connected browser; stop loops whose browser left the config or got
/// a new device; start loops for enrolled browsers without one (with `restart`, also for loops
/// that ended). Whether any loop runs.
async fn sync_loops(restart: bool) -> bool {
    let _serial = FLEET_START_LOCK.lock().await;
    let Some(state) = supervisor() else {
        return false;
    };
    let Some(mut config) = machine_config() else {
        stop_loops(None, "fleet unenrolled").await;
        return false;
    };
    if config.has_untied_device() {
        for browser in connected_browsers(&state).await {
            if crate::fleet_cli::attach_untied_device(&browser.id, &browser.kind).unwrap_or(false) {
                adopt_legacy_journal(&default_app_base_dir(), &browser.id);
                tracing::info!(browser = %browser.id, "fleet: the machine's device is now this browser's");
                config = machine_config().unwrap_or_default();
                break;
            }
        }
    }
    let ended: Vec<FleetRuntime> = {
        let mut runtimes = FLEET_RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
        let stale: Vec<String> = runtimes
            .iter()
            .filter(|(id, rt)| {
                config.browsers.get(*id).map(|d| &d.device_id) != Some(&rt.device_id)
                    || (restart && rt.handle.is_finished())
            })
            .map(|(id, _)| id.clone())
            .collect();
        stale.iter().filter_map(|id| runtimes.remove(id)).collect()
    };
    for runtime in ended {
        runtime.shared.request_stop("restarting");
        let _ = runtime.handle.await;
    }
    for (id, device) in &config.browsers {
        let running = FLEET_RUNTIME
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .contains_key(id);
        if !running {
            start_browser_loop(state.clone(), &config, id, device);
        }
    }
    FLEET_RUNTIME
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .values()
        .any(|rt| !rt.handle.is_finished())
}

/// Stop (and wait for) the loop of `browser`, or every loop when `None`.
async fn stop_loops(browser: Option<&str>, reason: &str) {
    let stopped: Vec<FleetRuntime> = {
        let mut runtimes = FLEET_RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
        match browser {
            Some(id) => runtimes.remove(id).into_iter().collect(),
            None => std::mem::take(&mut *runtimes).into_values().collect(),
        }
    };
    for runtime in stopped {
        runtime.shared.request_stop(reason);
        let _ = runtime.handle.await;
    }
}

/// After a sign-out: stop the loop of `browser` (or all) and forget its site accounts.
pub(crate) async fn forget_browsers(browser: Option<&str>) {
    let _serial = FLEET_START_LOCK.lock().await;
    stop_loops(browser, "signed out").await;
    super::accounts::AccountStore::machine().forget(browser);
}

fn browser_dir(base: &Path, browser: &str) -> PathBuf {
    base.join(BROWSERS_DIRNAME)
        .join(result_filename(browser).trim_end_matches(".json"))
}

/// The single device's journal and unposted results (before 2 Dec) move with it to its browser.
fn adopt_legacy_journal(base: &Path, browser: &str) {
    let dir = browser_dir(base, browser);
    let _ = fs::create_dir_all(&dir);
    for (from, to) in [
        (JOURNAL_FILENAME, JOURNAL_FILENAME),
        (RESULTS_DIRNAME, RESULTS_DIRNAME),
    ] {
        let (from, to) = (base.join(from), dir.join(to));
        if from.exists() && !to.exists() {
            if let Err(err) = fs::rename(&from, &to) {
                tracing::warn!("fleet: could not move {}: {err}", from.display());
            }
        }
    }
}

/// Build and spawn one browser's loop. Caller holds `FLEET_START_LOCK` and has no loop for it.
fn start_browser_loop(
    state: Arc<SupervisorState>,
    config: &FleetDeviceConfig,
    browser: &str,
    device: &BrowserDevice,
) {
    let base = default_app_base_dir();
    let dir = browser_dir(&base, browser);
    let journal = match Journal::open(dir.join(JOURNAL_FILENAME)) {
        Ok(journal) => Arc::new(journal),
        Err(err) => {
            tracing::warn!(
                browser,
                "fleet: could not open journal, loop not started: {err}"
            );
            return;
        }
    };
    let cache = Arc::new(WorkflowCache::new(base.join(WORKFLOW_CACHE_DIRNAME)));
    let fetcher = Arc::new(HttpManifestFetcher::new(
        config.server_url.clone(),
        device.device_token.clone(),
    ));
    let catalog_sync = CatalogSync {
        cache: cache.clone(),
        fetcher: fetcher.clone(),
        held_path: base.join(HELD_CATALOG_FILENAME),
        workflows_dir: crate::workflow_catalog::fleet_workflows_dir(),
        forks: crate::fleet_cli::repair::Dirs::installed(),
    };
    let api: Arc<dyn FleetApi> = Arc::new(HttpFleetApi::new(
        config.server_url.clone(),
        device.device_token.clone(),
    ));
    let executor: Arc<dyn FleetJobExecutor> = Arc::new(InProcessJobExecutor {
        state: state.clone(),
        cache: cache.clone(),
        fetcher,
        default_deadline_secs: DEFAULT_JOB_DEADLINE_SECS,
        browser: browser.to_string(),
    });
    let accounts = super::accounts::BrowserAccounts::new(
        super::accounts::AccountStore::machine(),
        Arc::new(super::accounts::StateWhoami {
            state: state.clone(),
        }),
    );
    let shared = Arc::new(FleetShared::new());
    let fleet = FleetLoop {
        api,
        executor,
        health: Arc::new(StateHealthProbe {
            state: state.clone(),
        }),
        shared: shared.clone(),
        journal,
        results_dir: dir.join(RESULTS_DIRNAME),
        config_interval_secs: config.poll_interval_seconds,
        interval_ms_override: None,
        started_at_ms: now_ms(),
        cli_version: env!("CARGO_PKG_VERSION").to_string(),
        state,
        app_base: base,
        catalog_sync: Some(catalog_sync),
        browser: browser.to_string(),
        machine: MACHINE.clone(),
        accounts: Some(Arc::new(accounts)),
    };
    tracing::info!(
        server = %config.server_url,
        device_id = %device.device_id,
        browser,
        "fleet: starting this browser's poll loop"
    );
    let handle = spawn_supervised(fleet, Some(cache));
    FLEET_RUNTIME
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(
            browser.to_string(),
            FleetRuntime {
                device_id: device.device_id.clone(),
                shared,
                handle,
            },
        );
}

// ---------------------------------------------------------------------------
// Local RPCs (`fleet.*`), keyed by the calling browser
// ---------------------------------------------------------------------------

/// The local fleet RPCs. A call that names no browser (the CLI) acts on every browser.
pub(crate) async fn fleet_rpc(method: &str, params: &Value) -> Result<Value> {
    let text = |key: &str| {
        params
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("missing {key}"))
    };
    match method {
        "fleet.status" => Ok(fleet_status_rpc(params)),
        "fleet.disable" => {
            stop_fleet_loop("disabled via fleet.disable");
            Ok(json!({ "ok": true }))
        }
        "fleet.site_cleared" => Ok(fleet_site_cleared_rpc(params)),
        "fleet.start" => Ok(json!({"ok": true, "loop_started": restart_fleet_loop().await})),
        "fleet.enroll" => {
            let browser = match browser_param(params) {
                Some(id) => Some((id, browser_kind(id).await.unwrap_or_default())),
                None => None,
            };
            let browser = browser.as_ref().map(|(id, kind)| (*id, kind.as_str()));
            crate::fleet_cli::enroll_from_rpc(text("server_url")?, text("code")?, browser).await
        }
        "fleet.unenroll" => crate::fleet_cli::unenroll_from_rpc(),
        other => Err(anyhow!("unknown method: {other}")),
    }
}

/// `fleet.status`: the calling browser's loop; with no browser named, the one loop, or every
/// loop under `browsers` with the most active state and all login walls on top.
pub(crate) fn fleet_status_rpc(params: &Value) -> Value {
    let runtimes = FLEET_RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
    let loops = runtimes.iter().map(|(id, rt)| (id.as_str(), &*rt.shared));
    status_of(loops, browser_param(params))
}

pub(super) fn status_of<'a>(
    loops: impl Iterator<Item = (&'a str, &'a FleetShared)>,
    browser: Option<&str>,
) -> Value {
    let disabled = json!({ "state": "disabled", "reason": "fleet not enrolled" });
    let mut loops = loops.filter(|(id, _)| browser.is_none_or(|b| b == *id));
    if browser.is_some() {
        return loops
            .next()
            .map_or(disabled, |(_, shared)| shared.status_json());
    }
    let statuses: Map<String, Value> = loops
        .map(|(id, shared)| (id.to_string(), shared.status_json()))
        .collect();
    match statuses.len() {
        0 => disabled,
        1 => statuses.into_values().next().unwrap_or(disabled),
        _ => {
            let states: Vec<&str> = statuses
                .values()
                .filter_map(|s| s["state"].as_str())
                .collect();
            let state = ["polling", "browser_closed"]
                .into_iter()
                .find(|s| states.contains(s))
                .or(states.first().copied())
                .unwrap_or("disabled")
                .to_string();
            let mut walls: Vec<Value> = statuses
                .values()
                .flat_map(|s| s["login_walls"].as_array().cloned().unwrap_or_default())
                .collect();
            walls.sort_by_key(|w| w.to_string());
            walls.dedup();
            json!({ "state": state, "login_walls": walls, "browsers": statuses })
        }
    }
}

/// `fleet.site_cleared` (`{"system": "x", "browser_instance_id"}`): the user reports the site's
/// login wall cleared in that browser (every browser when none is named). Its next check-in,
/// sent at once, names it in `sites_cleared`, and `whoami` reads the site's account again.
fn fleet_site_cleared_rpc(params: &Value) -> Value {
    let Some(system) = params
        .get("system")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return json!({ "ok": false, "error": "system is required" });
    };
    let runtimes = FLEET_RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
    let loops = runtimes.iter().map(|(id, rt)| (id.as_str(), &*rt.shared));
    if report_cleared_in(loops, browser_param(params), system) == 0 {
        return json!({ "ok": false, "error": "fleet not enrolled" });
    }
    json!({ "ok": true, "system": system })
}

/// Tell the loop of `browser` (every loop when `None`) the site's wall cleared; how many heard.
pub(super) fn report_cleared_in<'a>(
    loops: impl Iterator<Item = (&'a str, &'a FleetShared)>,
    browser: Option<&str>,
    system: &str,
) -> usize {
    loops
        .filter(|(id, _)| browser.is_none_or(|b| b == *id))
        .map(|(_, shared)| shared.report_cleared(system))
        .count()
}

/// Signal every loop to stop; status flips at once, the loops wind down on their own.
pub(crate) fn stop_fleet_loop(reason: &str) {
    for runtime in FLEET_RUNTIME
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .values()
    {
        runtime.shared.request_stop(reason);
    }
}

// ---------------------------------------------------------------------------
// The browsers connected now
// ---------------------------------------------------------------------------

pub(super) struct ConnectedBrowser {
    pub(super) id: String,
    /// `chrome`, `edge`, `chromium`, ... as the extension build reports it.
    pub(super) kind: String,
    pub(super) extension_version: Option<String>,
    /// Its extension checks in and claims server jobs itself.
    pub(super) claims_fleet_jobs: bool,
}

/// Every connected bridge that names its browser profile.
pub(super) async fn connected_browsers(state: &SupervisorState) -> Vec<ConnectedBrowser> {
    let targets = state
        .dispatch("browser.targets", json!({}))
        .await
        .unwrap_or_else(|_| json!({}));
    let targets = targets["targets"].as_array().cloned().unwrap_or_default();
    targets
        .iter()
        .filter_map(|target| {
            Some(ConnectedBrowser {
                id: target["browser_instance_id"].as_str()?.to_string(),
                kind: target["browser"].as_str().unwrap_or_default().to_string(),
                extension_version: find_string_field(target, "extension_version")
                    .or_else(|| find_string_field(target, "extension_build_signature")),
                claims_fleet_jobs: target["claims_fleet_jobs"].as_bool().unwrap_or(false),
            })
        })
        .collect()
}

/// The kind of browser `browser` is, while its bridge is connected.
pub(crate) async fn browser_kind(browser: &str) -> Option<String> {
    let state = supervisor()?;
    connected_browsers(&state)
        .await
        .into_iter()
        .find(|b| b.id == browser)
        .map(|b| b.kind)
}

/// Health of one browser: running and bridged while its bridge is connected.
pub(super) struct StateHealthProbe {
    pub(super) state: Arc<SupervisorState>,
}

#[async_trait]
impl HealthProbe for StateHealthProbe {
    async fn probe(&self, browser: &str) -> HealthSnapshot {
        let found = connected_browsers(&self.state)
            .await
            .into_iter()
            .find(|b| b.id == browser);
        HealthSnapshot {
            browser_running: found.is_some(),
            extension_bridge_up: found.is_some(),
            readiness_cause: found.is_none().then(|| "bridge_down".to_string()),
            claims_fleet_jobs: found.as_ref().is_some_and(|b| b.claims_fleet_jobs),
            extension_version: found.and_then(|b| b.extension_version),
        }
    }
}

/// The session spec that pins a run to one browser profile: it never falls back to another.
pub(super) fn browser_session(browser: &str, origin: &str, job_id: Option<&str>) -> SessionSpec {
    SessionSpec {
        browser_target: Some(json!({ "browser_instance_id": browser })),
        origin: Some(origin.to_string()),
        job_id: job_id.map(str::to_string),
        ..SessionSpec::default()
    }
}

/// A run that failed while its browser's bridge was gone ends `browser_unavailable`: the server
/// returns the job to the queue without spending an attempt, marking the device or pacing the site.
pub(super) fn mark_browser_unavailable(
    result: &mut RunResult,
    workflow_hash: &str,
    bridge_connected: bool,
) {
    if bridge_connected || !matches!(result.status, RunStatus::Failed | RunStatus::TimedOut) {
        return;
    }
    let step = result
        .failure_summary
        .as_ref()
        .and_then(|f| f.failing_step_index);
    let class = ErrorClass::BrowserUnavailable;
    let message = result.error.as_ref().map_or_else(
        || "the browser closed during the run".to_string(),
        |e| e.message.chars().take(2048).collect(),
    );
    result.failure_summary = Some(FailureSummary {
        error_class: class.as_str().into(),
        failing_step_index: step,
        fingerprint: fingerprint(workflow_hash, step, class),
        message,
    });
}
