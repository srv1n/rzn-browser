//! Only connected extensions supply access. No disk credential starts a loop.
use std::collections::BTreeMap;

use anyhow::Result;

use super::*;
use crate::fleet_cli::signin::browser_param;
use crate::workflow_cache::FetchError;
use rzn_contracts::fleet::FleetWorkflowFetchResponse;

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

/// Follow the signed-in devices of connected profiles. No loop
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

pub(crate) async fn request(browser: &str, input: Value) -> Result<Value> {
    supervisor()
        .ok_or_else(|| anyhow!("helper unavailable"))?
        .account_request(browser, input)
        .await
}

async fn status(browser: &ConnectedBrowser) -> Option<Value> {
    if !browser.supported {
        return None;
    }
    let reply = request(&browser.id, json!({"op":"status"})).await.ok()?;
    let mut data = reply["data"].clone();
    if data["signed_in"] == true {
        match crate::fleet_cli::signin::retire_legacy(supervisor()?.app_base()) {
            Ok(true) => (),
            Ok(false) => {
                data["notice"] =
                    json!("Check RZN_FLEET_CONFIG_PATH or unrecognized helper files. Retire old credentials manually.")
            }
            Err(_) => data["notice"] = json!("Could not retire old helper credentials."),
        }
    }
    (reply["status"] == 200).then_some(data)
}

pub(crate) async fn extension_status(id: Option<&str>, probe: bool) -> Value {
    let mut result = json!({"signed_in":false,"enrolled":false});
    let Some(state) = supervisor() else {
        return result;
    };
    for browser in connected_browsers(&state).await {
        if id.is_some_and(|id| id != browser.id) {
            continue;
        }
        if !browser.supported {
            result["notice"] =
                json!("Update the RZN extension to share sign-in. Local workflows still run.");
            continue;
        }
        let Some(mut view) = status(&browser).await else {
            continue;
        };
        if view["signed_in"] != true {
            continue;
        }
        if probe {
            let reply = request(&browser.id, json!({"op":"self","device":view["device_id"]}))
                .await
                .unwrap_or_default();
            view["server_status"] = reply["status"].clone();
            if reply["status"] == 200
                && reply["data"]["device_id"] == view["device_id"]
                && reply["data"]["user_id"] == view["user_id"]
            {
                view["device_self"] = reply["data"].clone();
            }
        }
        view["browser_instance_id"] = json!(browser.id);
        view["loop_state"] = FLEET_RUNTIME
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&browser.id)
            .filter(|rt| view["device_id"] == rt.device_id)
            .map(|rt| rt.shared.status_json())
            .unwrap_or_else(|| json!({"state":"disabled"}));
        return view;
    }
    result
}

/// Never choose a replacement browser for an offline proposal.
pub(crate) async fn propose(
    owner: crate::fleet_cli::repair::Owner,
    candidate: rzn_contracts::fleet::FleetRepairCandidate,
) -> Result<Value> {
    let reply = request(
        &owner.browser_instance_id,
        json!({"op":"proposal","server":owner.server_url,"device":owner.device_id,"candidate":candidate}),
    ).await?;
    if reply["status"] != 200 {
        return Err(anyhow!("proposal not acknowledged"));
    }
    Ok(reply["data"].clone())
}

async fn sync_loops(restart: bool) -> bool {
    let _serial = FLEET_START_LOCK.lock().await;
    let Some(state) = supervisor() else {
        return false;
    };
    let mut devices = BTreeMap::new();
    for browser in connected_browsers(&state).await {
        if let Some(view) = status(&browser).await {
            if let Some(device) = view["device_id"]
                .as_str()
                .filter(|_| view["signed_in"] == true)
            {
                devices.insert(browser.id, device.to_owned());
            }
        }
    }
    let ended: Vec<FleetRuntime> = {
        let mut runtimes = FLEET_RUNTIME.lock().unwrap_or_else(PoisonError::into_inner);
        let stale: Vec<String> = runtimes
            .iter()
            .filter(|(id, rt)| {
                devices.get(*id) != Some(&rt.device_id) || (restart && rt.handle.is_finished())
            })
            .map(|(id, _)| id.clone())
            .collect();
        stale.iter().filter_map(|id| runtimes.remove(id)).collect()
    };
    for runtime in ended {
        runtime.shared.request_stop("restarting");
        let _ = runtime.handle.await;
    }
    for (id, device) in &devices {
        let running = FLEET_RUNTIME
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .contains_key(id);
        if !running {
            start_browser_loop(id, device);
        }
    }
    FLEET_RUNTIME
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .values()
        .any(|rt| !rt.handle.is_finished())
}

struct ExtensionDevice {
    browser: String,
    device: String,
}

impl ExtensionDevice {
    async fn read(&self, mut input: Value) -> Result<Value, FleetCallError> {
        input["device"] = json!(self.device);
        let reply = request(&self.browser, input)
            .await
            .map_err(|_| FleetCallError::Network("browser disconnected".into()))?;
        match reply["status"].as_u64() {
            Some(200) => Ok(reply["data"].clone()),
            Some(401 | 403) => Err(FleetCallError::Refused("access denied".into())),
            _ => Err(FleetCallError::Network(
                "workflow service unavailable".into(),
            )),
        }
    }
}

#[async_trait]
impl ManifestFetcher for ExtensionDevice {
    async fn fetch(
        &self,
        workflow_id: &str,
        content_hash: &str,
    ) -> Result<FleetWorkflowFetchResponse, FetchError> {
        let data = self
            .read(json!({"op":"manifest","workflow":workflow_id,"hash":content_hash}))
            .await
            .map_err(|_| FetchError::new("manifest unavailable"))?;
        serde_json::from_value(data).map_err(|_| FetchError::new("invalid manifest"))
    }
}

#[async_trait]
impl FleetApi for ExtensionDevice {
    async fn catalog(&self) -> Result<FleetCatalog, FleetCallError> {
        serde_json::from_value(self.read(json!({"op":"catalog"})).await?)
            .map_err(|_| FleetCallError::Network("invalid catalog".into()))
    }
    async fn post_result(
        &self,
        _: &str,
        _: &FleetResultPost,
    ) -> Result<FleetResultAck, FleetCallError> {
        Err(FleetCallError::Refused(
            "old jobs cannot be posted by a new device".into(),
        ))
    }
}

fn start_browser_loop(browser: &str, device: &str) {
    let base = default_app_base_dir();
    let dir = base
        .join(BROWSERS_DIRNAME)
        .join(result_filename(device).trim_end_matches(".json"));
    let Ok(journal) = Journal::open(dir.join(JOURNAL_FILENAME)) else {
        return;
    };
    let cache = Arc::new(WorkflowCache::new(base.join(WORKFLOW_CACHE_DIRNAME)));
    let api = Arc::new(ExtensionDevice {
        browser: browser.into(),
        device: device.into(),
    });
    let fetcher = api.clone();
    let catalog_sync = CatalogSync {
        cache: cache.clone(),
        fetcher,
        held_path: base.join(HELD_CATALOG_FILENAME),
        workflows_dir: crate::workflow_catalog::fleet_workflows_dir(),
        forks: crate::fleet_cli::repair::Dirs::installed(),
    };
    let shared = Arc::new(FleetShared::new());
    let fleet = FleetLoop {
        api,
        shared: shared.clone(),
        journal: Arc::new(journal),
        results_dir: dir.join(RESULTS_DIRNAME),
        interval_ms_override: None,
        app_base: base,
        catalog_sync,
    };
    let handle = spawn_supervised(fleet, Some(cache));
    FLEET_RUNTIME
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(
            browser.to_string(),
            FleetRuntime {
                device_id: device.into(),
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
    match method {
        "fleet.status" => Ok(fleet_status_rpc(params)),
        "fleet.disable" => {
            stop_fleet_loop("disabled via fleet.disable");
            Ok(json!({ "ok": true }))
        }
        "fleet.start" => Ok(json!({"ok": true, "loop_started": restart_fleet_loop().await})),
        "fleet.send_queued" => {
            let _guard = CATALOG_LOCK.lock().await;
            Ok(json!(
                crate::fleet_cli::repair::send_queued(&default_app_base_dir()).await
            ))
        }
        "fleet.account" => Ok(extension_status(browser_param(params), true).await),
        "fleet.enroll" => Err(anyhow!("Sign in on the RZN extension Account page")),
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
    supported: bool,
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
                supported: target["extension_account"] == true,
            })
        })
        .collect()
}
