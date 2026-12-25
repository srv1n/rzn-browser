//! FLA-T-0005: operator-facing `rzn-browser fleet {enroll,status,disable}` CLI.
//!
//! These commands write and read `fleet_config.json` (the device identity the supervisor reads
//! the workflow catalog with; it takes no job, see `supervisor_fleet`). The version-tagged config
//! is written with 0600 permissions via `rzn_core::secure_files` and replaced
//! atomically by renaming a temporary file.
//!
//! Config shape (shared contract with FLA-T-0003; one device per browser profile, spec 14.3):
//! ```json
//! {
//!   "version": "rzn.fleet.device_config",
//!   "server_url": "https://fleet.example.com",
//!   "user_id": "usr_1",
//!   "user_email": "me@example.com",
//!   "poll_interval_seconds": 30,
//!   "browsers": {"<browser_instance_id>": {"device_id": "dev_42", "device_token": "fld_...",
//!                                          "name": "Air · Edge 1", "browser": "edge"}},
//!   "device_id": "dev_7", "device_token": "fld_..."
//! }
//! ```
//! The top-level `device_id`/`device_token` is a device not yet tied to a browser: one enrolled
//! with a typed code, or the single device of a machine from before 2 Dec. The supervisor ties it
//! to the first connected browser that has no device. `poll_interval_seconds` is omitted when the
//! server did not pin one. The device token is never printed or logged.

use anyhow::{bail, Context, Result};
use clap::{Args, Subcommand};
use rzn_contracts::fleet::{
    FleetDeviceSelf, FleetDeviceStatus, FleetEnrollRequest, FleetEnrollResponse, FleetError,
};
use rzn_core::runtime_paths::{default_app_base_dir, env_trimmed};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use url::Url;

/// Version tag pinned into `fleet_config.json`.
const FLEET_DEVICE_CONFIG_CONTRACT: &str = "rzn.fleet.device_config";
/// Basename of the device config file in the runtime dir.
const FLEET_CONFIG_FILENAME: &str = "fleet_config.json";
/// Env override for the config path (primarily for tests / advanced operators).
const FLEET_CONFIG_PATH_ENV: &str = "RZN_FLEET_CONFIG_PATH";

const FLEET_HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const FLEET_HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Cap on best-effort local supervisor RPC probes so the CLI never hangs.
const SUPERVISOR_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

pub(crate) mod repair;
pub(crate) mod signin;

// ---------------------------------------------------------------------------
// CLI surface
// ---------------------------------------------------------------------------

#[derive(Subcommand, Debug)]
pub enum FleetCommands {
    /// Enroll this device with a one-time code, to keep its workflows in step with the server.
    /// Jobs run only in a browser signed in on the extension's Account page.
    Enroll(FleetEnrollArgs),
    /// Show this device's enrollment, and which browsers here take jobs or why not.
    Status(FleetStatusArgs),
    /// Remove this device's local fleet enrollment.
    Disable(FleetDisableArgs),
    /// Send your fixed copy of a workflow (a user fork) to the fleet as a repair candidate.
    Propose(FleetProposeArgs),
    /// List user workflows that shadow a fleet or builtin version, with their diffs; moves a
    /// fork the catalog already carries to the trash.
    Forks(FleetStatusArgs),
}

#[derive(Args, Debug)]
pub struct FleetProposeArgs {
    /// The workflow id (the manifest's `id`, e.g. `x/screenshot`).
    pub workflow_id: String,
    /// What broke (the failure fingerprint, class and step) and what the fork changed.
    #[arg(long)]
    pub reason: String,
}

#[derive(Args, Debug)]
pub struct FleetEnrollArgs {
    /// Fleet control-plane base URL (https, or http only for loopback).
    #[arg(long)]
    pub server: String,
    /// One-time enrollment code copied from the fleet dashboard.
    #[arg(long)]
    pub code: String,
    /// Device name to register (defaults to this machine's hostname).
    #[arg(long)]
    pub name: Option<String>,
    /// Replace an existing enrollment on this device.
    #[arg(long)]
    pub force: bool,
}

#[derive(Args, Debug)]
pub struct FleetStatusArgs {
    /// Emit a single machine-readable JSON object.
    #[arg(long)]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct FleetDisableArgs {
    /// Skip the interactive confirmation prompt.
    #[arg(long)]
    pub yes: bool,
}

pub async fn handle_fleet_commands(cmd: FleetCommands) -> Result<()> {
    match cmd {
        FleetCommands::Enroll(args) => run_enroll(args).await,
        FleetCommands::Status(args) => run_status(args).await,
        FleetCommands::Disable(args) => run_disable(args).await,
        FleetCommands::Propose(args) => repair::run_propose(&args.workflow_id, &args.reason).await,
        FleetCommands::Forks(args) => repair::run_forks(args.json),
    }
}

// ---------------------------------------------------------------------------
// Device config
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct FleetDeviceConfig {
    version: String,
    pub(crate) server_url: String,
    /// The device not yet tied to a browser (see the module doc); empty when none.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    device_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    device_token: String,
    /// The user the devices belong to; they work for that user's tenants. Empty for a device
    /// enrolled with a typed code before sign-in existed: it still polls, and reads as enrolled
    /// but not signed in instead of failing every `account.status`.
    #[serde(default)]
    user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    user_email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) poll_interval_seconds: Option<u64>,
    /// One device per browser profile, by the extension's `browser_instance_id`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) browsers: BTreeMap<String, BrowserDevice>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct BrowserDevice {
    pub(crate) device_id: String,
    pub(crate) device_token: String,
    #[serde(default)]
    pub(crate) name: String,
    /// The browser kind the bridge reported (`chrome`, `edge`, ...), for the default name.
    #[serde(default)]
    pub(crate) browser: String,
}

impl FleetDeviceConfig {
    /// `(device_id, device_token)` of the untied device, else of the first browser's.
    fn any_device(&self) -> Option<(&str, &str)> {
        if !self.device_id.is_empty() {
            return Some((&self.device_id, &self.device_token));
        }
        self.browsers
            .values()
            .next()
            .map(|d| (d.device_id.as_str(), d.device_token.as_str()))
    }

    /// Whether a device waits to be tied to a browser.
    pub(crate) fn has_untied_device(&self) -> bool {
        !self.device_id.is_empty()
    }

    /// The device id of `browser` (or of the untied device); empty when none.
    fn device_of(&self, browser: Option<&str>) -> String {
        match browser {
            Some(id) => self.browsers.get(id).map(|d| d.device_id.clone()),
            None => Some(self.device_id.clone()),
        }
        .unwrap_or_default()
    }
}

/// Resolve the on-disk path of `fleet_config.json`.
///
/// `RZN_FLEET_CONFIG_PATH` wins when set (tests, advanced operators); otherwise
/// the file lives directly in the runtime dir (`default_app_base_dir()`), the
/// same base the supervisor resolves — so FLA-T-0003 reads the identical path.
pub(crate) fn fleet_config_path() -> PathBuf {
    if let Some(path) = env_trimmed(FLEET_CONFIG_PATH_ENV) {
        return PathBuf::from(path);
    }
    default_app_base_dir().join(FLEET_CONFIG_FILENAME)
}

/// Write the config atomically with 0600 perms (temp file + rename).
fn write_fleet_config(path: &Path, config: &FleetDeviceConfig) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(config).context("serialize fleet config")?;
    write_private(path, &bytes)
}

/// Write a secret file atomically with 0600 perms (temp file + rename).
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        rzn_core::secure_files::ensure_private_dir(parent)
            .with_context(|| format!("prepare config dir {}", parent.display()))?;
    }
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(FLEET_CONFIG_FILENAME);
    let tmp = path.with_file_name(format!("{file_name}.tmp"));
    rzn_core::secure_files::write_secret_file(&tmp, bytes)
        .with_context(|| format!("write temp config {}", tmp.display()))?;
    std::fs::rename(&tmp, path)
        .with_context(|| format!("atomically replace {}", path.display()))?;
    rzn_core::secure_files::set_secret_file_permissions(path)
        .with_context(|| format!("secure config perms {}", path.display()))?;
    Ok(())
}

/// Read the config, returning `None` when no enrollment exists.
fn read_fleet_config(path: &Path) -> Result<Option<FleetDeviceConfig>> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let config = serde_json::from_slice(&bytes)
                .with_context(|| format!("parse fleet config {}", path.display()))?;
            Ok(Some(config))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err).with_context(|| format!("read fleet config {}", path.display())),
    }
}

/// `(server_url, device_token)` of one of this machine's devices, `None` when not enrolled.
fn device_credentials() -> Result<Option<(String, String)>> {
    Ok(read_fleet_config(&fleet_config_path())?
        .and_then(|c| Some((c.server_url.clone(), c.any_device()?.1.to_string()))))
}

/// The machine's config for the supervisor; `None` (with a warning) when absent or unreadable.
pub(crate) fn machine_config() -> Option<FleetDeviceConfig> {
    read_fleet_config(&fleet_config_path())
        .inspect_err(|err| tracing::warn!("fleet: ignoring {err:#}"))
        .ok()
        .flatten()
}

/// `<machine> · <browser> <n>`, e.g. `Air · Edge 2`, numbered past the machine's other browsers.
pub(crate) fn browser_device_name(
    config: Option<&FleetDeviceConfig>,
    browser_id: &str,
    kind: &str,
) -> String {
    let host = default_device_name();
    let machine = host.strip_suffix(".local").unwrap_or(&host);
    let label = match kind {
        "" => "Browser".to_string(),
        "chrome" | "chromium" | "edge" | "brave" => kind[..1].to_ascii_uppercase() + &kind[1..],
        other => other.to_string(),
    };
    let taken = |name: &str| {
        config.is_some_and(|c| {
            c.browsers
                .iter()
                .any(|(id, d)| id != browser_id && d.name == name)
        })
    };
    (1..)
        .map(|n| format!("{machine} · {label} {n}"))
        .find(|name| !taken(name))
        .unwrap_or_default()
}

/// Tie the untied device to `browser_id` when that browser has none (spec 14.3: the single
/// device of an older machine goes to the browser connected first). Whether it was tied.
pub(crate) fn attach_untied_device(browser_id: &str, kind: &str) -> Result<bool> {
    attach_untied_at(&fleet_config_path(), browser_id, kind)
}

fn attach_untied_at(path: &Path, browser_id: &str, kind: &str) -> Result<bool> {
    let Some(mut config) = read_fleet_config(path)? else {
        return Ok(false);
    };
    if config.device_id.is_empty() || config.browsers.contains_key(browser_id) {
        return Ok(false);
    }
    let device = BrowserDevice {
        device_id: std::mem::take(&mut config.device_id),
        device_token: std::mem::take(&mut config.device_token),
        name: browser_device_name(Some(&config), browser_id, kind),
        browser: kind.to_string(),
    };
    config.browsers.insert(browser_id.to_string(), device);
    write_fleet_config(path, &config)?;
    Ok(true)
}

/// Forget one browser's device. The machine's user and server stay for the other browsers.
fn remove_browser_device(path: &Path, browser_id: &str) -> Result<Option<BrowserDevice>> {
    let Some(mut config) = read_fleet_config(path)? else {
        return Ok(None);
    };
    let removed = config.browsers.remove(browser_id);
    if removed.is_some() {
        write_fleet_config(path, &config)?;
    }
    Ok(removed)
}

/// Delete the config; returns whether a file was actually removed (idempotent).
fn delete_fleet_config(path: &Path) -> Result<bool> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err).with_context(|| format!("remove fleet config {}", path.display())),
    }
}

/// `fleet.enroll`: with `browser` (`(browser_instance_id, kind)`) the code enrolls that browser,
/// else the untied device.
pub(crate) async fn enroll_from_rpc(
    server: &str,
    code: &str,
    browser: Option<(&str, &str)>,
) -> Result<Value> {
    let server_url = normalize_fleet_server_url(server)?;
    let config_path = fleet_config_path();
    let device_name = match browser {
        Some((id, kind)) => {
            browser_device_name(read_fleet_config(&config_path)?.as_ref(), id, kind)
        }
        None => default_device_name(),
    };
    let request = FleetEnrollRequest {
        code: code.to_string(),
        device_name,
        platform: device_platform(),
        capabilities: device_capabilities(),
        cli_version: cli_version(),
        extension_version: detect_extension_version().await,
    };
    let config = perform_enroll(
        &fleet_http_client()?,
        &server_url,
        &request,
        &config_path,
        false,
        browser,
    )
    .await?;
    // Start the catalog loop now with the new identity instead of on the next restart.
    let loop_started = crate::supervisor_fleet::restart_fleet_loop().await;
    let device_id = config.device_of(browser.map(|b| b.0));
    Ok(
        json!({"ok":true,"device_id":device_id,"user_id":config.user_id,"user_email":config.user_email,"server_url":config.server_url,"loop_started":loop_started}),
    )
}

pub(crate) fn unenroll_from_rpc() -> Result<Value> {
    // Stop the loop first so it never polls again with the discarded token.
    crate::supervisor_fleet::stop_fleet_loop("fleet unenrolled");
    let removed = delete_fleet_config(&fleet_config_path())?;
    Ok(json!({"ok":true,"removed":removed}))
}

// ---------------------------------------------------------------------------
// Enroll
// ---------------------------------------------------------------------------

async fn run_enroll(args: FleetEnrollArgs) -> Result<()> {
    let server_url = normalize_fleet_server_url(&args.server)?;
    let device_name = args.name.clone().unwrap_or_else(default_device_name);
    let request = FleetEnrollRequest {
        code: args.code.clone(),
        device_name,
        platform: device_platform(),
        capabilities: device_capabilities(),
        cli_version: cli_version(),
        extension_version: detect_extension_version().await,
    };
    let config_path = fleet_config_path();
    let config = perform_enroll(
        &fleet_http_client()?,
        &server_url,
        &request,
        &config_path,
        args.force,
        None,
    )
    .await?;

    // Never print the device token.
    println!("device_id={}", config.device_id);
    println!("user_id={}", config.user_id);
    println!("server={}", config.server_url);
    println!("config written to {}", config_path.display());
    if notify_supervisor_start().await {
        println!("the helper keeps this machine's workflows in step with the server");
    } else {
        println!("supervisor not reachable; it will sync workflows the next time it starts");
    }
    println!("jobs run only in a browser signed in to RZN on the extension's Account page");
    Ok(())
}

/// Core enroll: guard existing identity, POST the code, persist the config. With `browser`
/// (`(browser_instance_id, kind)`) the device is that browser's, else the untied device.
///
/// Split from `run_enroll` so tests can drive it against a mock server without
/// constructing the whole CLI arg surface or touching the local supervisor.
async fn perform_enroll(
    client: &reqwest::Client,
    server_url: &str,
    request: &FleetEnrollRequest,
    config_path: &Path,
    force: bool,
    browser: Option<(&str, &str)>,
) -> Result<FleetDeviceConfig> {
    let existing = read_fleet_config(config_path)?;
    let taken = existing.as_ref().is_some_and(|c| match browser {
        Some((id, _)) => c.browsers.contains_key(id),
        None => !c.device_id.is_empty(),
    });
    if !force && taken {
        bail!(
            "already enrolled ({}); re-run with --force to replace the existing device identity",
            config_path.display()
        );
    }

    let url = format!("{server_url}/v1/fleet/enroll");
    let response = client
        .post(&url)
        .json(request)
        .send()
        .await
        .with_context(|| format!("POST {url}"))?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        bail!("enrollment failed: {}", describe_http_error(status, &body));
    }

    let enroll: FleetEnrollResponse =
        serde_json::from_str(&body).context("decode enroll response")?;
    let mut config = existing.unwrap_or_default();
    config.version = FLEET_DEVICE_CONFIG_CONTRACT.to_string();
    config.server_url = server_url.to_string();
    config.user_id = enroll.user_id;
    config.user_email = enroll.user_email;
    config.poll_interval_seconds =
        (enroll.poll_interval_seconds > 0).then_some(enroll.poll_interval_seconds);
    match browser {
        Some((id, kind)) => {
            let device = BrowserDevice {
                device_id: enroll.device_id,
                device_token: enroll.device_token,
                name: request.device_name.clone(),
                browser: kind.to_string(),
            };
            config.browsers.insert(id.to_string(), device);
        }
        None => {
            config.device_id = enroll.device_id;
            config.device_token = enroll.device_token;
        }
    }
    write_fleet_config(config_path, &config)?;
    Ok(config)
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/// Machine-readable status report. Never carries the device token.
#[derive(Debug, Clone, PartialEq, Serialize)]
struct FleetStatusReport {
    enrolled: bool,
    device_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_email: Option<String>,
    /// The tenants the device works for now (its user's memberships); empty when unreachable.
    tenant_ids: Vec<String>,
    server_url: String,
    server_reachable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_seen_at_ms: Option<i64>,
    loop_state: Value,
    #[serde(flatten)]
    jobs: JobsReport,
}

/// Which browsers of this machine take server jobs. The helper takes none.
#[derive(Debug, Clone, PartialEq, Serialize)]
struct JobsReport {
    browsers: Vec<BrowserJobs>,
    /// Why no browser is listed, and what to do.
    #[serde(skip_serializing_if = "Option::is_none")]
    jobs_note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct BrowserJobs {
    browser_instance_id: String,
    browser: String,
    takes_jobs: bool,
    message: String,
}

const NO_BROWSER_NOTE: &str = "no browser is connected, so jobs wait in the queue. Open a browser \
    window with the RZN extension on; with no window open the extension does not run";
const NO_HELPER_NOTE: &str = "the helper is not running, so this command can't see the browsers. \
    The extension's Account page says whether its browser takes jobs";
const OLD_EXTENSION: &str =
    "This browser takes no jobs: its RZN extension is signed out or out of \
    date. Update the extension, sign in on its Account page and press Take workflows.";

/// What each connected browser's extension says (`browser.targets`; `None`: no helper answered).
fn jobs_report(targets: Option<&Value>) -> JobsReport {
    let browsers: Vec<BrowserJobs> = targets
        .and_then(|t| t["targets"].as_array())
        .into_iter()
        .flatten()
        .map(|target| {
            let text = |key: &str| target[key].as_str().unwrap_or_default().to_string();
            let said = &target["fleet_jobs"];
            let (takes_jobs, message) = match (said["taking"].as_bool(), said["message"].as_str()) {
                (Some(taking), Some(message)) => (taking, message),
                _ if target["claims_fleet_jobs"] == true => (true, "This browser takes jobs."),
                _ => (false, OLD_EXTENSION),
            };
            BrowserJobs {
                browser_instance_id: text("browser_instance_id"),
                browser: text("browser"),
                takes_jobs,
                message: message
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(300)
                    .collect(),
            }
        })
        .collect();
    let jobs_note = match (targets, browsers.is_empty()) {
        (None, _) => Some(NO_HELPER_NOTE.to_string()),
        (Some(_), true) => Some(NO_BROWSER_NOTE.to_string()),
        _ => None,
    };
    JobsReport {
        browsers,
        jobs_note,
    }
}

async fn probe_jobs() -> JobsReport {
    let config = crate::supervisor::SupervisorConfig { app_base: None };
    let future = crate::supervisor::call(config, "browser.targets", json!({}));
    let targets = tokio::time::timeout(SUPERVISOR_PROBE_TIMEOUT, future).await;
    jobs_report(targets.ok().and_then(|t| t.ok()).as_ref())
}

async fn run_status(args: FleetStatusArgs) -> Result<()> {
    let config_path = fleet_config_path();
    let config = read_fleet_config(&config_path)?.filter(|c| c.any_device().is_some());
    let jobs = probe_jobs().await;
    let Some(config) = config else {
        if args.json {
            let mut report = serde_json::to_value(&jobs)?;
            report["enrolled"] = json!(false);
            println!("{}", serde_json::to_string_pretty(&report)?);
        } else {
            println!(
                "helper not enrolled (no {} found): it does not update workflows for local runs",
                config_path.display()
            );
            render_jobs_human(&jobs);
        }
        return Ok(());
    };

    let client = fleet_http_client()?;
    let token = config.any_device().map_or("", |d| d.1);
    let self_result = fetch_device_self(&client, &config.server_url, token).await;
    let server_reachable = self_result.is_ok();
    if !server_reachable && !args.json {
        eprintln!("warning: could not reach fleet server");
    }
    let device_self = self_result.ok();

    let loop_state = probe_fleet_loop_state().await;
    let report = build_status_report(
        &config,
        device_self.as_ref(),
        server_reachable,
        loop_state,
        jobs,
    );

    if args.json {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        render_status_human(&report);
    }
    // Graceful degradation: status always exits 0.
    Ok(())
}

async fn fetch_device_self(
    client: &reqwest::Client,
    server_url: &str,
    device_token: &str,
) -> Result<FleetDeviceSelf> {
    let url = format!("{server_url}/v1/fleet/device/self");
    let response = client
        .get(&url)
        .bearer_auth(device_token)
        .send()
        .await
        .with_context(|| format!("GET {url}"))?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        bail!(
            "device self lookup failed: {}",
            describe_http_error(status, &body)
        );
    }
    serde_json::from_str(&body).context("decode device self response")
}

fn build_status_report(
    config: &FleetDeviceConfig,
    device_self: Option<&FleetDeviceSelf>,
    server_reachable: bool,
    loop_state: Value,
    jobs: JobsReport,
) -> FleetStatusReport {
    FleetStatusReport {
        enrolled: true,
        device_id: config.any_device().map_or("", |d| d.0).to_string(),
        name: device_self.map(|view| view.name.clone()),
        user_id: config.user_id.clone(),
        user_email: config.user_email.clone(),
        tenant_ids: device_self
            .map(|view| view.tenant_ids.clone())
            .unwrap_or_default(),
        server_url: config.server_url.clone(),
        server_reachable,
        device_status: device_self.map(|view| device_status_str(&view.status).to_string()),
        last_seen_at_ms: device_self.and_then(|view| view.last_seen_at_ms),
        loop_state: crate::supervisor_control::fleet_status_view(&loop_state),
        jobs,
    }
}

fn render_status_human(report: &FleetStatusReport) {
    let name = report.name.as_deref().unwrap_or("-");
    println!("Fleet device {} ({})", report.device_id, name);
    println!(
        "  user:      {}",
        report.user_email.as_deref().unwrap_or(&report.user_id)
    );
    println!("  tenants:   {}", report.tenant_ids.join(", "));
    println!("  server:    {}", report.server_url);
    println!(
        "  reachable: {}",
        if report.server_reachable { "yes" } else { "no" }
    );
    println!(
        "  status:    {}",
        report.device_status.as_deref().unwrap_or("unknown")
    );
    println!(
        "  last seen: {}",
        report
            .last_seen_at_ms
            .map(|ms| ms.to_string())
            .unwrap_or_else(|| "-".to_string())
    );
    let loop_summary = report
        .loop_state
        .get("reason")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            report
                .loop_state
                .get("state")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| report.loop_state.to_string());
    println!("  workflows: {loop_summary}");
    let last_sync = report.loop_state["last_sync_ms"]
        .as_i64()
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map_or("never since the helper started".to_string(), |at| {
            at.with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M")
                .to_string()
        });
    println!("  last sync: {last_sync}");
    render_jobs_human(&report.jobs);
}

fn render_jobs_human(jobs: &JobsReport) {
    for browser in &jobs.browsers {
        println!(
            "Browser {} ({}): {}",
            browser.browser, browser.browser_instance_id, browser.message
        );
    }
    if let Some(note) = &jobs.jobs_note {
        println!("Jobs: {note}");
    }
}

// ---------------------------------------------------------------------------
// Disable
// ---------------------------------------------------------------------------

async fn run_disable(args: FleetDisableArgs) -> Result<()> {
    let config_path = fleet_config_path();
    if !config_path.exists() {
        println!("not enrolled (nothing to disable)");
        return Ok(());
    }
    if !args.yes && !confirm("Disable fleet enrollment on this device and delete its config?")? {
        println!("aborted");
        return Ok(());
    }

    // Best effort: tell a running supervisor to stop the catalog loop.
    notify_supervisor_disable().await;

    let removed = delete_fleet_config(&config_path)?;
    if removed {
        println!("fleet enrollment removed ({})", config_path.display());
    } else {
        println!("not enrolled (nothing to disable)");
    }
    println!(
        "note: this opts out locally only; an operator must revoke this device server-side in the dashboard/API"
    );
    Ok(())
}

fn confirm(prompt: &str) -> Result<bool> {
    use std::io::Write;
    print!("{prompt} [y/N] ");
    std::io::stdout().flush().ok();
    let mut line = String::new();
    std::io::stdin()
        .read_line(&mut line)
        .context("read confirmation from stdin")?;
    let answer = line.trim().to_ascii_lowercase();
    Ok(answer == "y" || answer == "yes")
}

// ---------------------------------------------------------------------------
// Local supervisor RPC (best effort — FLA-T-0003 provides the methods)
// ---------------------------------------------------------------------------

/// Query the supervisor's `fleet.status` RPC. Any failure (supervisor down or the
/// method not yet registered) degrades to an `available: false` marker so the CLI
/// keeps working before FLA-T-0003 lands.
async fn probe_fleet_loop_state() -> Value {
    let config = crate::supervisor::SupervisorConfig { app_base: None };
    let future = crate::supervisor::call(config, "fleet.status", json!({}));
    match tokio::time::timeout(SUPERVISOR_PROBE_TIMEOUT, future).await {
        Ok(Ok(value)) => value,
        Ok(Err(err)) => json!({ "available": false, "reason": describe_rpc_error(&err) }),
        Err(_) => json!({ "available": false, "reason": "supervisor did not respond" }),
    }
}

/// Ask a running supervisor to (re)start its fleet loop from the new config.
async fn notify_supervisor_start() -> bool {
    let config = crate::supervisor::SupervisorConfig { app_base: None };
    let future = crate::supervisor::call(config, "fleet.start", json!({}));
    matches!(
        tokio::time::timeout(SUPERVISOR_PROBE_TIMEOUT, future).await,
        Ok(Ok(value)) if value.get("loop_started").and_then(Value::as_bool) == Some(true)
    )
}

async fn notify_supervisor_disable() {
    let config = crate::supervisor::SupervisorConfig { app_base: None };
    let future = crate::supervisor::call(config, "fleet.disable", json!({}));
    let _ = tokio::time::timeout(SUPERVISOR_PROBE_TIMEOUT, future).await;
}

/// Best-effort extension version the supervisor last saw; empty when unavailable.
async fn detect_extension_version() -> String {
    let config = crate::supervisor::SupervisorConfig { app_base: None };
    let future = crate::supervisor::call(config, "runtime.status", json!({}));
    match tokio::time::timeout(SUPERVISOR_PROBE_TIMEOUT, future).await {
        Ok(Ok(value)) => find_string_field(&value, "extension_version")
            .or_else(|| find_string_field(&value, "extension_build_signature"))
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn describe_rpc_error(err: &anyhow::Error) -> String {
    let text = err.to_string().to_ascii_lowercase();
    if text.contains("-32601")
        || text.contains("method not found")
        || text.contains("unknown method")
    {
        "loop state unavailable (supervisor lacks fleet mode)".to_string()
    } else {
        "loop state unavailable (supervisor not running)".to_string()
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn fleet_http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(FLEET_HTTP_CONNECT_TIMEOUT)
        .timeout(FLEET_HTTP_REQUEST_TIMEOUT)
        .build()
        .context("build fleet HTTP client")
}

/// Validate and normalize the fleet server URL. HTTPS is required except for loopback.
fn normalize_fleet_server_url(server: &str) -> Result<String> {
    let mut url =
        Url::parse(server.trim()).with_context(|| format!("invalid --server URL {server}"))?;
    match url.scheme() {
        "https" => {}
        "http" if is_loopback_url(&url) => {}
        "http" => bail!("--server must use https unless it targets loopback (got {server})"),
        other => bail!("--server has unsupported scheme {other}"),
    }
    if url.path() == "/" {
        url.set_path("");
    }
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.to_string().trim_end_matches('/').to_string())
}

fn is_loopback_url(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_matches(['[', ']']).to_ascii_lowercase();
    host == "localhost"
        || host
            .parse::<std::net::IpAddr>()
            .map(|addr| addr.is_loopback())
            .unwrap_or(false)
}

fn describe_http_error(status: reqwest::StatusCode, body: &str) -> String {
    if let Ok(err) = serde_json::from_str::<FleetError>(body) {
        return format!("{} ({})", err.message, err.code);
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        format!("server returned HTTP {status}")
    } else {
        format!("server returned HTTP {status}: {trimmed}")
    }
}

fn device_platform() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

fn cli_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Capabilities advertised at enroll. `fleet_poll` marks fleet-protocol support;
/// the rest describe this device's actor surface.
fn device_capabilities() -> Vec<String> {
    vec![
        "fleet_poll".to_string(),
        "extension_actor".to_string(),
        "workflow_runner".to_string(),
    ]
}

fn default_device_name() -> String {
    os_hostname().unwrap_or_else(|| format!("rzn-{}", std::env::consts::OS))
}

#[cfg(unix)]
fn os_hostname() -> Option<String> {
    let mut buf = [0u8; 256];
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    if rc != 0 {
        return None;
    }
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    let name = String::from_utf8_lossy(&buf[..end]).trim().to_string();
    (!name.is_empty()).then_some(name)
}

#[cfg(not(unix))]
fn os_hostname() -> Option<String> {
    env_trimmed("COMPUTERNAME")
}

fn device_status_str(status: &FleetDeviceStatus) -> &'static str {
    match status {
        FleetDeviceStatus::Active => "active",
        FleetDeviceStatus::Dormant => "dormant",
        FleetDeviceStatus::Revoked => "revoked",
    }
}

fn find_string_field(value: &Value, key: &str) -> Option<String> {
    match value {
        Value::Object(map) => {
            if let Some(Value::String(found)) = map.get(key) {
                if !found.is_empty() {
                    return Some(found.clone());
                }
            }
            map.values()
                .find_map(|nested| find_string_field(nested, key))
        }
        Value::Array(items) => items
            .iter()
            .find_map(|nested| find_string_field(nested, key)),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("rzn-fleet-cli-{tag}-{unique}"));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn sample_config() -> FleetDeviceConfig {
        FleetDeviceConfig {
            version: FLEET_DEVICE_CONFIG_CONTRACT.to_string(),
            server_url: "https://fleet.example.com".to_string(),
            device_id: "dev_42".to_string(),
            device_token: "fld_secret_value".to_string(),
            user_id: "usr_1".to_string(),
            user_email: Some("me@example.com".to_string()),
            poll_interval_seconds: Some(30),
            browsers: BTreeMap::new(),
        }
    }

    async fn spawn_mock(router: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        format!("http://{addr}")
    }

    #[cfg(unix)]
    fn file_mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    // A1: config round-trip, 0600 asserted.
    #[test]
    fn config_round_trips_and_is_0600() {
        let dir = temp_dir("round-trip");
        let path = dir.join(FLEET_CONFIG_FILENAME);
        let config = sample_config();

        write_fleet_config(&path, &config).expect("write config");
        let loaded = read_fleet_config(&path)
            .expect("read config")
            .expect("present");
        assert_eq!(loaded, config);

        #[cfg(unix)]
        assert_eq!(file_mode(&path), 0o600, "fleet config must be 0600");

        // Omitted poll interval stays omitted on the wire.
        let mut no_interval = config.clone();
        no_interval.poll_interval_seconds = None;
        let text = serde_json::to_string(&no_interval).unwrap();
        assert!(
            !text.contains("poll_interval_seconds"),
            "None interval must be skipped: {text}"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    // A1: enroll happy path writes a valid 0600 config; token stored, not returned in a print.
    #[tokio::test]
    async fn enroll_happy_path_writes_config() {
        async fn enroll_ok() -> Json<FleetEnrollResponse> {
            Json(FleetEnrollResponse {
                device_id: "dev_enrolled".to_string(),
                device_token: "fld_top_secret".to_string(),
                user_id: "usr_9".to_string(),
                user_email: None,
                poll_interval_seconds: 45,
                server_time_ms: 1_720_000_000_000,
            })
        }
        let base = spawn_mock(Router::new().route("/v1/fleet/enroll", post(enroll_ok))).await;

        let dir = temp_dir("enroll-ok");
        let path = dir.join(FLEET_CONFIG_FILENAME);
        let request = FleetEnrollRequest {
            code: "otc_abc".to_string(),
            device_name: "unit-test-device".to_string(),
            platform: device_platform(),
            capabilities: device_capabilities(),
            cli_version: cli_version(),
            extension_version: String::new(),
        };

        let config = perform_enroll(
            &fleet_http_client().unwrap(),
            &base,
            &request,
            &path,
            false,
            None,
        )
        .await
        .expect("enroll succeeds");

        assert_eq!(config.device_id, "dev_enrolled");
        assert_eq!(config.device_token, "fld_top_secret");
        assert_eq!(config.user_id, "usr_9");
        assert_eq!(config.poll_interval_seconds, Some(45));
        assert_eq!(config.version, FLEET_DEVICE_CONFIG_CONTRACT);

        let on_disk = read_fleet_config(&path).unwrap().unwrap();
        assert_eq!(on_disk, config);
        #[cfg(unix)]
        assert_eq!(file_mode(&path), 0o600);

        let _ = std::fs::remove_dir_all(dir);
    }

    // A1: invalid/expired code surfaces the server's actionable message, non-zero.
    #[tokio::test]
    async fn enroll_rejects_invalid_code() {
        async fn enroll_bad() -> (StatusCode, Json<FleetError>) {
            (
                StatusCode::BAD_REQUEST,
                Json(FleetError {
                    code: rzn_contracts::fleet::error_codes::ENROLLMENT_CODE_INVALID.to_string(),
                    message: "enrollment code invalid or expired".to_string(),
                }),
            )
        }
        let base = spawn_mock(Router::new().route("/v1/fleet/enroll", post(enroll_bad))).await;

        let dir = temp_dir("enroll-bad");
        let path = dir.join(FLEET_CONFIG_FILENAME);
        let request = FleetEnrollRequest {
            code: "otc_bad".to_string(),
            device_name: "unit-test-device".to_string(),
            platform: device_platform(),
            capabilities: device_capabilities(),
            cli_version: cli_version(),
            extension_version: String::new(),
        };

        let err = perform_enroll(
            &fleet_http_client().unwrap(),
            &base,
            &request,
            &path,
            false,
            None,
        )
        .await
        .expect_err("invalid code must error");
        let text = err.to_string();
        assert!(
            text.contains("enrollment code invalid or expired"),
            "got: {text}"
        );
        assert!(text.contains("enrollment_code_invalid"), "got: {text}");
        assert!(!path.exists(), "no config should be written on failure");

        let _ = std::fs::remove_dir_all(dir);
    }

    // A1: an existing enrollment requires --force to overwrite.
    #[tokio::test]
    async fn enroll_requires_force_to_overwrite() {
        async fn enroll_ok() -> Json<FleetEnrollResponse> {
            Json(FleetEnrollResponse {
                device_id: "dev_second".to_string(),
                device_token: "fld_second".to_string(),
                user_id: "usr_2".to_string(),
                user_email: None,
                poll_interval_seconds: 0,
                server_time_ms: 0,
            })
        }
        let base = spawn_mock(Router::new().route("/v1/fleet/enroll", post(enroll_ok))).await;

        let dir = temp_dir("enroll-force");
        let path = dir.join(FLEET_CONFIG_FILENAME);
        write_fleet_config(&path, &sample_config()).unwrap();

        let request = FleetEnrollRequest {
            code: "otc_new".to_string(),
            device_name: "unit-test-device".to_string(),
            platform: device_platform(),
            capabilities: device_capabilities(),
            cli_version: cli_version(),
            extension_version: String::new(),
        };

        let err = perform_enroll(
            &fleet_http_client().unwrap(),
            &base,
            &request,
            &path,
            false,
            None,
        )
        .await
        .expect_err("existing config blocks enroll without --force");
        assert!(err.to_string().contains("--force"), "got: {err}");
        // Original identity untouched.
        assert_eq!(
            read_fleet_config(&path).unwrap().unwrap().device_id,
            "dev_42"
        );

        // With --force the identity is replaced.
        let config = perform_enroll(
            &fleet_http_client().unwrap(),
            &base,
            &request,
            &path,
            true,
            None,
        )
        .await
        .expect("force overwrites");
        assert_eq!(config.device_id, "dev_second");
        assert_eq!(config.poll_interval_seconds, None, "0 interval → omitted");
        assert_eq!(
            read_fleet_config(&path).unwrap().unwrap().device_id,
            "dev_second"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    // BFL-T-0027 A1: two browsers enroll as two devices; the machine's user stays one.
    #[tokio::test]
    async fn two_browsers_enroll_as_two_devices() {
        async fn enroll_ok(Json(body): Json<FleetEnrollRequest>) -> Json<FleetEnrollResponse> {
            Json(FleetEnrollResponse {
                device_id: format!("dev_{}", body.code),
                device_token: format!("fld_{}", body.code),
                user_id: "usr_1".to_string(),
                user_email: None,
                poll_interval_seconds: 45,
                server_time_ms: 0,
            })
        }
        let base = spawn_mock(Router::new().route("/v1/fleet/enroll", post(enroll_ok))).await;
        let dir = temp_dir("two-browsers");
        let path = dir.join(FLEET_CONFIG_FILENAME);
        let client = fleet_http_client().unwrap();
        for (code, browser) in [("a", "browser-a"), ("b", "browser-b")] {
            let request = FleetEnrollRequest {
                code: code.to_string(),
                device_name: browser_device_name(
                    read_fleet_config(&path).unwrap().as_ref(),
                    browser,
                    "edge",
                ),
                platform: device_platform(),
                capabilities: device_capabilities(),
                cli_version: cli_version(),
                extension_version: String::new(),
            };
            perform_enroll(
                &client,
                &base,
                &request,
                &path,
                false,
                Some((browser, "edge")),
            )
            .await
            .expect("enroll a browser");
        }
        let config = read_fleet_config(&path).unwrap().unwrap();
        assert_eq!(config.browsers["browser-a"].device_token, "fld_a");
        assert_eq!(config.browsers["browser-b"].device_token, "fld_b");
        assert!(config.browsers["browser-a"].name.ends_with("· Edge 1"));
        assert!(config.browsers["browser-b"].name.ends_with("· Edge 2"));
        assert!(!config.has_untied_device());

        remove_browser_device(&path, "browser-a").unwrap();
        let config = read_fleet_config(&path).unwrap().unwrap();
        assert_eq!(
            config.browsers.keys().collect::<Vec<_>>(),
            vec!["browser-b"]
        );
        assert_eq!(config.user_id, "usr_1", "the machine keeps its user");
        let _ = std::fs::remove_dir_all(dir);
    }

    // BFL-T-0027: a machine's single device from before 2 Dec goes to the first browser seen.
    #[test]
    fn the_old_single_device_attaches_to_the_first_browser() {
        let dir = temp_dir("attach");
        let path = dir.join(FLEET_CONFIG_FILENAME);
        let old = r#"{"version":"rzn.fleet.device_config","server_url":"https://f","device_id":"dev_old","device_token":"fld_old","user_id":"usr_1"}"#;
        std::fs::write(&path, old).unwrap();
        assert!(read_fleet_config(&path)
            .unwrap()
            .unwrap()
            .has_untied_device());
        assert!(attach_untied_at(&path, "browser-a", "chrome").unwrap());
        assert!(
            !attach_untied_at(&path, "browser-b", "edge").unwrap(),
            "only one device to give"
        );
        let config = read_fleet_config(&path).unwrap().unwrap();
        assert_eq!(config.browsers["browser-a"].device_id, "dev_old");
        assert_eq!(config.browsers["browser-a"].browser, "chrome");
        assert!(!config.has_untied_device());
        let _ = std::fs::remove_dir_all(dir);
    }

    // A2: status --json shape from a fixture config + mocked self endpoint.
    #[tokio::test]
    async fn status_json_shape_from_fixture_and_mock() {
        async fn device_self() -> Json<FleetDeviceSelf> {
            Json(FleetDeviceSelf {
                device_id: "dev_42".to_string(),
                name: "sarav-mbp".to_string(),
                status: FleetDeviceStatus::Active,
                user_id: "usr_1".to_string(),
                user_email: Some("me@example.com".to_string()),
                tenant_ids: vec!["tnt_1".to_string(), "tnt_2".to_string()],
                last_seen_at_ms: Some(1_720_000_000_000),
            })
        }
        let base = spawn_mock(Router::new().route("/v1/fleet/device/self", get(device_self))).await;

        let mut config = sample_config();
        config.server_url = base.clone();

        let view = fetch_device_self(&fleet_http_client().unwrap(), &base, &config.device_token)
            .await
            .expect("self lookup");
        let report = build_status_report(
            &config,
            Some(&view),
            true,
            json!({ "available": false, "reason": "loop state unavailable (supervisor not running)" }),
            jobs_report(None),
        );

        let value = serde_json::to_value(&report).unwrap();
        assert_eq!(value["enrolled"], json!(true));
        assert_eq!(value["device_id"], json!("dev_42"));
        assert_eq!(value["name"], json!("sarav-mbp"));
        assert_eq!(value["user_id"], json!("usr_1"));
        assert_eq!(value["user_email"], json!("me@example.com"));
        assert_eq!(value["tenant_ids"], json!(["tnt_1", "tnt_2"]));
        assert_eq!(value["server_reachable"], json!(true));
        assert_eq!(value["device_status"], json!("active"));
        assert_eq!(value["last_seen_at_ms"], json!(1_720_000_000_000i64));
        assert!(value.get("loop_state").is_some());
        // The token must never appear in the status report.
        assert!(
            !serde_json::to_string(&value)
                .unwrap()
                .contains("fld_secret_value"),
            "device token leaked into status report"
        );

        let _ = base;
    }

    // WAS-T-0052 A3: every browser that takes no jobs says why and what to do.
    #[test]
    fn fleet_status_says_why_a_browser_takes_no_jobs() {
        let report = jobs_report(Some(&json!({ "targets": [
            { "browser_instance_id": "new", "browser": "chrome", "claims_fleet_jobs": true,
              "fleet_jobs": { "taking": false, "message": "Press Take workflows.\u{1b}[2J" } },
            { "browser_instance_id": "taking", "browser": "edge", "claims_fleet_jobs": true,
              "fleet_jobs": { "taking": true, "message": "This browser takes jobs." } },
            { "browser_instance_id": "old", "browser": "chrome", "claims_fleet_jobs": false },
            { "browser_instance_id": "old-in", "browser": "chrome", "claims_fleet_jobs": true },
        ] })));
        let said: Vec<_> = report
            .browsers
            .iter()
            .map(|b| (b.takes_jobs, b.message.as_str()))
            .collect();
        assert_eq!(
            said,
            vec![
                (false, "Press Take workflows.[2J"),
                (true, "This browser takes jobs."),
                (false, OLD_EXTENSION),
                (true, "This browser takes jobs."),
            ]
        );
        assert_eq!(report.jobs_note, None);

        let closed = serde_json::to_value(jobs_report(Some(&json!({ "targets": [] })))).unwrap();
        assert!(closed["jobs_note"]
            .as_str()
            .unwrap()
            .contains("Open a browser window"));
        assert!(jobs_report(None)
            .jobs_note
            .unwrap()
            .contains("helper is not running"));
    }

    // A2: server unreachable degrades gracefully (no self data, still reports config).
    #[test]
    fn status_degrades_when_server_unreachable() {
        let config = sample_config();
        let report = build_status_report(
            &config,
            None,
            false,
            json!({ "available": false, "reason": "supervisor did not respond" }),
            jobs_report(None),
        );
        let value = serde_json::to_value(&report).unwrap();
        assert_eq!(value["enrolled"], json!(true));
        assert_eq!(value["server_reachable"], json!(false));
        assert_eq!(value["device_id"], json!("dev_42"));
        assert_eq!(value["server_url"], json!("https://fleet.example.com"));
        // Absent self fields are omitted, not null.
        assert!(value.get("device_status").is_none());
        assert!(value.get("name").is_none());
        assert!(value.get("last_seen_at_ms").is_none());
    }

    // A3: disable removes the config and is idempotent when not enrolled.
    #[test]
    fn disable_deletes_config_and_is_idempotent() {
        let dir = temp_dir("disable");
        let path = dir.join(FLEET_CONFIG_FILENAME);
        write_fleet_config(&path, &sample_config()).unwrap();

        assert!(
            delete_fleet_config(&path).unwrap(),
            "first delete removes the file"
        );
        assert!(!path.exists());
        assert!(
            !delete_fleet_config(&path).unwrap(),
            "second delete is a no-op (idempotent)"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    // A1/A4: only loopback URLs can use HTTP.
    #[test]
    fn server_url_validation_rules() {
        assert_eq!(
            normalize_fleet_server_url("https://fleet.example.com/").unwrap(),
            "https://fleet.example.com"
        );
        assert_eq!(
            normalize_fleet_server_url("http://127.0.0.1:8787").unwrap(),
            "http://127.0.0.1:8787"
        );
        assert_eq!(
            normalize_fleet_server_url("http://localhost:9000").unwrap(),
            "http://localhost:9000"
        );
        assert!(normalize_fleet_server_url("http://fleet.example.com").is_err());
        assert!(normalize_fleet_server_url("ftp://fleet.example.com").is_err());
        assert!(normalize_fleet_server_url("not a url").is_err());
    }

    #[test]
    fn finds_nested_string_field() {
        let value = json!({ "a": { "b": { "extension_version": "1.2.3" } } });
        assert_eq!(
            find_string_field(&value, "extension_version"),
            Some("1.2.3".to_string())
        );
        assert_eq!(
            find_string_field(&json!({ "x": 1 }), "extension_version"),
            None
        );
    }
}
