//! A fleet device is one browser profile (backend `docs/plans/browser-fleet/spec.md` 14.3,
//! BFL-T-0027).
//!
//! `fleet_config.json` holds a device per `browser_instance_id`; this module runs one catalog
//! loop per device, each with its own token, old journal and results. The machine holds one
//! catalog. Every few seconds the supervisor ties an untied device (a typed code, or a machine's
//! single device from before 2 Dec) to the first connected browser that has none, and starts
//! loops for newly enrolled browsers.

use std::collections::BTreeMap;

use anyhow::Result;

use super::*;
use crate::fleet_cli::signin::browser_param;
use crate::fleet_cli::{machine_config, BrowserDevice, FleetDeviceConfig};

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
            tokio::time::sleep(Duration::from_secs(BROWSER_SCAN_SECS)).await;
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
            start_browser_loop(&config, id, device);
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
fn start_browser_loop(config: &FleetDeviceConfig, browser: &str, device: &BrowserDevice) {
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
        fetcher,
        held_path: base.join(HELD_CATALOG_FILENAME),
        workflows_dir: crate::workflow_catalog::fleet_workflows_dir(),
        forks: crate::fleet_cli::repair::Dirs::installed(),
    };
    let api: Arc<dyn FleetApi> = Arc::new(HttpFleetApi::new(
        config.server_url.clone(),
        device.device_token.clone(),
    ));
    let shared = Arc::new(FleetShared::new());
    let fleet = FleetLoop {
        api,
        shared: shared.clone(),
        journal,
        results_dir: dir.join(RESULTS_DIRNAME),
        interval_ms_override: None,
        app_base: base,
        catalog_sync,
    };
    tracing::info!(
        server = %config.server_url,
        device_id = %device.device_id,
        browser,
        "fleet: starting this browser's catalog loop"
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
/// loop under `browsers` with the most active state on top.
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
            let state = states
                .iter()
                .find(|s| **s == LoopState::CatalogSync.as_str())
                .or(states.first())
                .map_or("disabled", |s| *s)
                .to_string();
            json!({ "state": state, "browsers": statuses })
        }
    }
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
