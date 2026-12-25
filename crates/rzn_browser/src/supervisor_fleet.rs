//! The helper's side of the fleet: it keeps the workflow catalog local runs use in step with the
//! server, and closes what the claim loop it had before WAS-T-0052 left on disk.
//!
//! The helper takes no server job. The extension checks in, claims and runs every one
//! (`docs/system/decisions/extension-runs-every-job.md`), so nothing here calls
//! `/v1/fleet/poll`: a check-in, even one asking for no job, shows the device as online. When
//! `fleet_config.json` (written by `fleet_cli`) holds a device, one loop per browser:
//!   - reads `GET /v1/fleet/catalog` every ten minutes and syncs the workflow files (`fleet_catalog`),
//!   - sends queued repair proposals (`fleet_cli::repair`),
//!   - at start closes the old journal (`fleet_journal.jsonl`): a job left accepted or running
//!     without a result is posted `aborted`, never run again, and a stored result
//!     (`fleet_results/<job_id>.json`) is posted until the server acks it.
//!
//! The device token is never logged. All timestamps are epoch milliseconds.

use anyhow::anyhow;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::task::JoinHandle;

use rzn_contracts::fleet::{
    error_codes, FleetCatalog, FleetJobTerminalStatus, FleetResultAck, FleetResultPost,
};
use rzn_contracts::workflow::{RunError, RunResult, RunStatus, RUN_RESULT_CONTRACT};
use rzn_core::runtime_paths::{default_app_base_dir, env_trimmed};

use crate::fleet_catalog::{self, HeldCatalog, HELD_CATALOG_FILENAME};
use crate::supervisor::SupervisorState;
use crate::workflow_cache::{HttpManifestFetcher, ManifestFetcher, WorkflowCache};

// ---------------------------------------------------------------------------
// Constants + env overrides
// ---------------------------------------------------------------------------

/// Test override: forces the catalog and retry interval, in ms.
const FLEET_SYNC_INTERVAL_MS_ENV: &str = "RZN_FLEET_SYNC_INTERVAL_MS";
/// Test override: disable jitter for deterministic timing.
const FLEET_DISABLE_JITTER_ENV: &str = "RZN_FLEET_DISABLE_JITTER";

const JOURNAL_FILENAME: &str = "fleet_journal.jsonl";
const RESULTS_DIRNAME: &str = "fleet_results";
const WORKFLOW_CACHE_DIRNAME: &str = "workflow_cache";

/// How often the catalog is read. Each read costs the server the whole catalog.
const SYNC_INTERVAL_MS: u64 = 10 * 60 * 1_000;
/// The first wait after a failed read or post; it doubles up to `MAX_BACKOFF_MS`.
const RETRY_INTERVAL_MS: u64 = 45 * 1_000;
/// Backoff ceiling for network errors: 5 minutes.
const MAX_BACKOFF_MS: u64 = 5 * 60 * 1_000;
/// ±33% client-side jitter on the cadence.
const JITTER_FRACTION: f64 = 0.33;
/// The server refuses a device it has not seen for two weeks, and this one never checks in.
const REFUSED_REASON: &str =
    "the server refuses this helper's workflow updates; workflows already \
    here still run, the browser's own jobs are not affected, and it keeps asking";
const MAX_JOURNAL_TAIL: usize = 5;
/// How often the manifest cache is garbage-collected (once daily).
const CACHE_GC_INTERVAL_SECS: u64 = 24 * 60 * 60;

mod accounts;
mod browsers;
pub(crate) use accounts::{known_accounts, set_site_account_rpc, site_accounts};
pub(crate) use browsers::{
    browser_kind, fleet_rpc, fleet_status_rpc, forget_browsers, maybe_spawn_fleet_loop,
    restart_fleet_loop, stop_fleet_loop,
};

/// One catalog per machine: the browsers' loops sync it one at a time.
static CATALOG_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Run the loop on its own task and watch it: a panic flips the published
/// status to `crashed` instead of leaving it stale. The daily manifest-cache GC
/// (keep newest 3 per id, drop >30d) lives and dies with the loop.
fn spawn_supervised(fleet: FleetLoop, cache: Option<Arc<WorkflowCache>>) -> JoinHandle<()> {
    let shared = fleet.shared.clone();
    tokio::spawn(async move {
        let mut inner = tokio::spawn(fleet.run());
        let outcome = match cache {
            Some(cache) => tokio::select! {
                outcome = &mut inner => outcome,
                _ = async move {
                    loop {
                        cache.gc(3, 30);
                        tokio::time::sleep(Duration::from_secs(CACHE_GC_INTERVAL_SECS)).await;
                    }
                } => unreachable!("cache gc loop never returns"),
            },
            None => inner.await,
        };
        if let Err(err) = outcome {
            let message = format!("fleet loop crashed: {}", join_error_message(err));
            tracing::error!("{message}");
            shared.set_state(LoopState::Crashed, Some(message));
        }
    })
}

fn join_error_message(err: tokio::task::JoinError) -> String {
    if !err.is_panic() {
        return err.to_string();
    }
    let payload = err.into_panic();
    payload
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panic".to_string())
}

// ---------------------------------------------------------------------------
// Shared loop status (published for fleet.status)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LoopState {
    /// Keeps the workflow catalog in step; takes no job.
    CatalogSync,
    StoppedRevoked,
    /// The server will not let this device read the catalog now; asked again at the same interval.
    CatalogRefused,
    Disabled,
    /// The loop task panicked; `fleet.enroll` (restart) brings it back.
    Crashed,
}

impl LoopState {
    fn as_str(self) -> &'static str {
        match self {
            LoopState::CatalogSync => "catalog_sync",
            LoopState::StoppedRevoked => "stopped_revoked",
            LoopState::CatalogRefused => "catalog_refused",
            LoopState::Disabled => "disabled",
            LoopState::Crashed => "crashed",
        }
    }
}

struct FleetLoopStatus {
    state: LoopState,
    reason: Option<String>,
    last_sync_ms: Option<i64>,
    journal_tail: Vec<JournalTailEntry>,
}

/// Loop-owned shared state: the published status plus the disable signal.
struct FleetShared {
    status: Mutex<FleetLoopStatus>,
    disabled: AtomicBool,
    /// Cuts the wait short on a stop.
    wake: tokio::sync::Notify,
}

impl FleetShared {
    fn new() -> Self {
        Self {
            status: Mutex::new(FleetLoopStatus {
                state: LoopState::CatalogSync,
                reason: None,
                last_sync_ms: None,
                journal_tail: Vec::new(),
            }),
            disabled: AtomicBool::new(false),
            wake: tokio::sync::Notify::new(),
        }
    }

    /// Stop the loop for good (this instance): status flips to `disabled` now and a waiting
    /// loop wakes up to exit.
    fn request_stop(&self, reason: &str) {
        self.disabled.store(true, Ordering::SeqCst);
        {
            let mut status = self.status.lock().unwrap();
            status.state = LoopState::Disabled;
            status.reason = Some(reason.to_string());
        }
        // notify_one stores a permit, so a loop not yet waiting still wakes.
        self.wake.notify_one();
    }

    async fn sleep_or_wake(&self, ms: u64) {
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(ms)) => {}
            _ = self.wake.notified() => {}
        }
    }

    /// Whether this changed what was published, so a lasting problem is logged once.
    fn set_state(&self, state: LoopState, reason: Option<String>) -> bool {
        // Once stopped, the exiting loop must not flip status back to running.
        if self.disabled.load(Ordering::SeqCst) && state == LoopState::CatalogSync {
            return false;
        }
        let mut status = self.status.lock().unwrap();
        let changed = status.state != state || status.reason != reason;
        status.state = state;
        status.reason = reason;
        changed
    }

    fn set_last_sync(&self, ms: i64) {
        self.status.lock().unwrap().last_sync_ms = Some(ms);
    }

    fn refresh_tail(&self, journal: &Journal) {
        let tail = journal.tail(MAX_JOURNAL_TAIL);
        self.status.lock().unwrap().journal_tail = tail;
    }

    fn status_json(&self) -> Value {
        let status = self.status.lock().unwrap();
        let mut map = Map::new();
        map.insert("state".to_string(), json!(status.state.as_str()));
        if let Some(reason) = &status.reason {
            map.insert("reason".to_string(), json!(reason));
        }
        if let Some(ms) = status.last_sync_ms {
            map.insert("last_sync_ms".to_string(), json!(ms));
        }
        map.insert(
            "journal_tail".to_string(),
            serde_json::to_value(&status.journal_tail).unwrap_or_else(|_| json!([])),
        );
        Value::Object(map)
    }
}

// ---------------------------------------------------------------------------
// Journal (append-only, fsync'd)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum JournalState {
    Accepted,
    Running,
    Finished,
    Posted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct JournalEntry {
    job_id: String,
    state: JournalState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    terminal_status: Option<FleetJobTerminalStatus>,
    ts_ms: i64,
    #[serde(default)]
    workflow_id: String,
    #[serde(default)]
    workflow_hash: String,
    #[serde(default)]
    single_delivery: bool,
    /// The claim this entry belongs to: a retry keeps its job id under a new lease.
    /// 0 for markers written without an assignment.
    #[serde(default)]
    lease_expires_at_ms: i64,
}

/// The compact `{job_id, state, ts_ms}` view surfaced in `fleet.status`.
#[derive(Debug, Clone, Serialize)]
struct JournalTailEntry {
    job_id: String,
    state: JournalState,
    ts_ms: i64,
}

impl JournalEntry {
    fn carry(
        prev: &JournalEntry,
        state: JournalState,
        terminal_status: Option<FleetJobTerminalStatus>,
    ) -> Self {
        Self {
            job_id: prev.job_id.clone(),
            state,
            terminal_status,
            ts_ms: now_ms(),
            workflow_id: prev.workflow_id.clone(),
            workflow_hash: prev.workflow_hash.clone(),
            single_delivery: prev.single_delivery,
            lease_expires_at_ms: prev.lease_expires_at_ms,
        }
    }

    fn marker(
        job_id: &str,
        workflow_id: &str,
        state: JournalState,
        terminal_status: Option<FleetJobTerminalStatus>,
    ) -> Self {
        Self {
            job_id: job_id.to_string(),
            state,
            terminal_status,
            ts_ms: now_ms(),
            workflow_id: workflow_id.to_string(),
            workflow_hash: String::new(),
            single_delivery: false,
            lease_expires_at_ms: 0,
        }
    }

    fn tail_view(&self) -> JournalTailEntry {
        JournalTailEntry {
            job_id: self.job_id.clone(),
            state: self.state,
            ts_ms: self.ts_ms,
        }
    }
}

/// Append-only journal held in memory and mirrored to a fsync'd JSONL file.
struct Journal {
    path: PathBuf,
    entries: Mutex<Vec<JournalEntry>>,
}

impl Journal {
    fn open(path: PathBuf) -> io::Result<Self> {
        let mut entries = Vec::new();
        match fs::read_to_string(&path) {
            Ok(text) => {
                for line in text.lines() {
                    let line = line.trim();
                    if line.is_empty() {
                        continue;
                    }
                    if let Ok(entry) = serde_json::from_str::<JournalEntry>(line) {
                        entries.push(entry);
                    }
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        Ok(Self {
            path,
            entries: Mutex::new(entries),
        })
    }

    fn append(&self, entry: JournalEntry) -> io::Result<()> {
        let mut guard = self.entries.lock().unwrap();
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut line = serde_json::to_vec(&entry).map_err(io_error)?;
        line.push(b'\n');
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        file.write_all(&line)?;
        file.flush()?;
        file.sync_all()?;
        guard.push(entry);
        Ok(())
    }

    /// Latest entry per job (insertion order preserved by the file).
    fn latest_per_job(&self) -> Vec<JournalEntry> {
        let guard = self.entries.lock().unwrap();
        let mut order: Vec<String> = Vec::new();
        let mut map: HashMap<String, JournalEntry> = HashMap::new();
        for entry in guard.iter() {
            if !map.contains_key(&entry.job_id) {
                order.push(entry.job_id.clone());
            }
            map.insert(entry.job_id.clone(), entry.clone());
        }
        order.into_iter().filter_map(|id| map.remove(&id)).collect()
    }

    /// Rewrite the journal keeping only the latest entry of each non-`posted` job.
    fn compact(&self) -> io::Result<()> {
        let retained: Vec<JournalEntry> = self
            .latest_per_job()
            .into_iter()
            .filter(|entry| entry.state != JournalState::Posted)
            .collect();

        let mut buf = Vec::new();
        for entry in &retained {
            buf.extend_from_slice(&serde_json::to_vec(entry).map_err(io_error)?);
            buf.push(b'\n');
        }
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp = self.path.with_extension("jsonl.tmp");
        {
            let mut file = fs::File::create(&tmp)?;
            file.write_all(&buf)?;
            file.flush()?;
            file.sync_all()?;
        }
        fs::rename(&tmp, &self.path)?;

        let mut guard = self.entries.lock().unwrap();
        *guard = retained;
        Ok(())
    }

    fn tail(&self, n: usize) -> Vec<JournalTailEntry> {
        let guard = self.entries.lock().unwrap();
        let start = guard.len().saturating_sub(n);
        guard[start..].iter().map(JournalEntry::tail_view).collect()
    }
}

// ---------------------------------------------------------------------------
// Fleet control-plane API
// ---------------------------------------------------------------------------

/// The server's error, sent as `{"error": {"code", "message"}}` (every backend route renders
/// this envelope); a bare `{"code", "message"}` is read too. Before 28 Nov only the bare form was
/// read, so a revoked device took `device_revoked` for a network error and kept polling.
fn fleet_error(body: &str) -> Option<rzn_contracts::fleet::FleetError> {
    #[derive(serde::Deserialize)]
    struct Envelope {
        error: rzn_contracts::fleet::FleetError,
    }
    serde_json::from_str::<Envelope>(body)
        .map(|e| e.error)
        .or_else(|_| serde_json::from_str(body))
        .ok()
}

/// A read/post failure the loop must distinguish.
#[derive(Debug)]
enum FleetCallError {
    /// The answer names `device_revoked`: stop for good.
    Revoked { message: String },
    /// 401 or 403 without that: a dormant device, today without a reason.
    Refused(String),
    /// Transport error or a retryable non-2xx: back off and retry.
    Network(String),
}

#[async_trait]
trait FleetApi: Send + Sync {
    async fn post_result(
        &self,
        job_id: &str,
        post: &FleetResultPost,
    ) -> Result<FleetResultAck, FleetCallError>;
    /// `GET /v1/fleet/catalog`.
    async fn catalog(&self) -> Result<FleetCatalog, FleetCallError>;
}

/// Real reqwest-backed fleet API. The device token is only ever sent as a bearer
/// credential; it is never logged.
struct HttpFleetApi {
    client: reqwest::Client,
    server_url: String,
    device_token: String,
}

impl HttpFleetApi {
    fn new(server_url: impl Into<String>, device_token: impl Into<String>) -> Self {
        let server_url = server_url.into().trim_end_matches('/').to_string();
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_default();
        Self {
            client,
            server_url,
            device_token: device_token.into(),
        }
    }

    /// The server's message when it says this device is revoked. The catalog can refuse one
    /// without a reason; the device's own page names it, and reading that is no check-in.
    async fn revoked(&self, body: &str) -> Option<String> {
        let named = |body: &str| {
            fleet_error(body)
                .filter(|err| err.code == error_codes::DEVICE_REVOKED)
                .map(|err| err.message)
        };
        if let Some(message) = named(body) {
            return Some(message);
        }
        let url = format!("{}/v1/fleet/device/self", self.server_url);
        let request = self.client.get(&url).bearer_auth(&self.device_token);
        named(&request.send().await.ok()?.text().await.ok()?)
    }
}

#[async_trait]
impl FleetApi for HttpFleetApi {
    async fn post_result(
        &self,
        job_id: &str,
        post: &FleetResultPost,
    ) -> Result<FleetResultAck, FleetCallError> {
        let url = format!("{}/v1/fleet/jobs/{}/result", self.server_url, job_id);
        let response = self
            .client
            .post(&url)
            .bearer_auth(&self.device_token)
            .json(post)
            .send()
            .await
            .map_err(|err| FleetCallError::Network(format!("result post failed: {err}")))?;
        let status = response.status();
        if status.as_u16() == 409 {
            let body = response.text().await.unwrap_or_default();
            let code = fleet_error(&body).map(|e| e.code).unwrap_or_default();
            if code == error_codes::JOB_NOT_CLAIMED_BY_DEVICE {
                // The claim ended (its lease expired, or another attempt holds the job): the
                // server will never take this result, so stop retrying it.
                tracing::warn!(job_id, "fleet result refused: the claim is gone; dropped");
                return Ok(FleetResultAck {
                    ok: false,
                    job_status: "not_claimed".to_string(),
                    deduped: false,
                });
            }
            return Err(FleetCallError::Network(format!(
                "result post status {status}: {body}"
            )));
        }
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            // The fleet server's own 404: it no longer has the job. A bare 404 is a proxy or a
            // wrong address, and says nothing about the job.
            if status.as_u16() == 404 && fleet_error(&body).is_some() {
                tracing::warn!(job_id, "fleet result refused: the job is gone; dropped");
                return Ok(FleetResultAck {
                    ok: false,
                    job_status: "not_found".to_string(),
                    deduped: false,
                });
            }
            return Err(FleetCallError::Network(format!(
                "result post status {status}: {body}"
            )));
        }
        response
            .json::<FleetResultAck>()
            .await
            .map_err(|err| FleetCallError::Network(format!("result ack decode failed: {err}")))
    }

    async fn catalog(&self) -> Result<FleetCatalog, FleetCallError> {
        let url = format!("{}/v1/fleet/catalog", self.server_url);
        let response = self
            .client
            .get(&url)
            .bearer_auth(&self.device_token)
            .send()
            .await
            .map_err(|err| FleetCallError::Network(format!("catalog request failed: {err}")))?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            if matches!(status.as_u16(), 401 | 403) {
                return Err(match self.revoked(&body).await {
                    Some(message) => FleetCallError::Revoked { message },
                    None => FleetCallError::Refused(format!("catalog status {status}")),
                });
            }
            return Err(FleetCallError::Network(format!(
                "catalog status {status}: {body}"
            )));
        }
        response
            .json::<FleetCatalog>()
            .await
            .map_err(|err| FleetCallError::Network(format!("catalog decode failed: {err}")))
    }
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

struct FleetLoop {
    api: Arc<dyn FleetApi>,
    shared: Arc<FleetShared>,
    journal: Arc<Journal>,
    results_dir: PathBuf,
    /// Direct interval override (ms) — takes precedence over the env var.
    /// Used by tests for deterministic cadence without touching process env.
    interval_ms_override: Option<u64>,
    /// Runtime dir: queued repair proposals live under it.
    app_base: PathBuf,
    catalog_sync: CatalogSync,
}

/// What the loop needs to sync the catalog (see `fleet_catalog`).
struct CatalogSync {
    cache: Arc<WorkflowCache>,
    fetcher: Arc<dyn ManifestFetcher>,
    held_path: PathBuf,
    workflows_dir: PathBuf,
    /// Where user forks are tidied after a pull (`fleet_cli::repair`).
    forks: crate::fleet_cli::repair::Dirs,
}

impl FleetLoop {
    async fn run(self) {
        self.reconcile_startup();
        let _ = self.journal.compact();
        self.shared.refresh_tail(&self.journal);

        let mut failures: u32 = 0;
        while !self.shared.disabled.load(Ordering::SeqCst) {
            self.flush_pending().await;
            for err in crate::fleet_cli::repair::send_queued(&self.app_base).await {
                tracing::debug!("fleet repair proposal still queued: {err}");
            }
            let answered = match self.sync_catalog().await {
                Ok(()) => {
                    self.shared.set_last_sync(now_ms());
                    self.shared.set_state(LoopState::CatalogSync, None);
                    true
                }
                Err(FleetCallError::Revoked { message }) => {
                    self.shared
                        .set_state(LoopState::StoppedRevoked, Some(message));
                    break;
                }
                // Nothing here is removed, and a later read goes through once the server allows it.
                Err(FleetCallError::Refused(message)) => {
                    let reason = format!("{REFUSED_REASON} ({message})");
                    if self
                        .shared
                        .set_state(LoopState::CatalogRefused, Some(reason))
                    {
                        tracing::warn!("fleet catalog refused: {message}; keeping what is held");
                    }
                    true
                }
                Err(FleetCallError::Network(message)) => {
                    // An error page can be long.
                    let message: String = message.chars().take(200).collect();
                    let reason = format!("not updating: {message}");
                    if self.shared.set_state(LoopState::CatalogSync, Some(reason)) {
                        tracing::warn!("fleet catalog: {message}");
                    }
                    false
                }
            };
            let delay = if answered {
                failures = 0;
                self.interval_ms(SYNC_INTERVAL_MS)
            } else {
                failures = failures.saturating_add(1);
                backoff_ms(self.interval_ms(RETRY_INTERVAL_MS), failures)
            };
            self.shared.sleep_or_wake(jittered_ms(delay)).await;
        }
        self.shared.refresh_tail(&self.journal);
    }

    /// Bring the machine's catalog to the server's.
    async fn sync_catalog(&self) -> Result<(), FleetCallError> {
        let sync = &self.catalog_sync;
        let _one = CATALOG_LOCK.lock().await;
        let catalog = self.api.catalog().await?;
        // Read fresh: another browser's loop may have synced it.
        if HeldCatalog::load(&sync.held_path).catalog_hash.as_ref() == Some(&catalog.catalog_hash) {
            return Ok(());
        }
        let report = fleet_catalog::sync(
            catalog,
            &sync.held_path,
            &sync.workflows_dir,
            &sync.cache,
            &*sync.fetcher,
        )
        .await;
        let message = format!(
            "not synced: {} ({})",
            report.failed.join(", "),
            report.error.as_deref().unwrap_or_default()
        );
        if report.refused {
            return Err(FleetCallError::Refused(message.chars().take(200).collect()));
        }
        tracing::info!(
            fetched = ?report.fetched,
            written = ?report.written,
            removed = ?report.removed,
            failed = ?report.failed,
            "fleet catalog synced"
        );
        crate::fleet_cli::repair::tidy_after_pull(&sync.forks, &self.app_base);
        if report.failed.is_empty() {
            return Ok(());
        }
        Err(FleetCallError::Network(message))
    }

    fn interval_ms(&self, default_ms: u64) -> u64 {
        self.interval_ms_override
            .or_else(|| env_trimmed(FLEET_SYNC_INTERVAL_MS_ENV).and_then(|v| v.parse().ok()))
            .unwrap_or(default_ms)
            .max(1)
    }

    /// Post every persisted-but-unposted result; on ack, journal `posted` and
    /// delete the stored result. A `deduped` ack counts as posted. A failed
    /// post keeps its file for the next round and does not change the catalog interval.
    async fn flush_pending(&self) {
        let read_dir = match fs::read_dir(&self.results_dir) {
            Ok(read_dir) => read_dir,
            Err(_) => return,
        };
        let mut files: Vec<PathBuf> = Vec::new();
        for entry in read_dir.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("json") {
                files.push(path);
            }
        }

        for path in files {
            let bytes = match fs::read(&path) {
                Ok(bytes) => bytes,
                Err(_) => continue,
            };
            let post: FleetResultPost = match serde_json::from_slice(&bytes) {
                Ok(post) => post,
                Err(_) => {
                    let _ = fs::remove_file(&path);
                    continue;
                }
            };
            match self.api.post_result(&post.job_id, &post).await {
                Ok(_ack) => {
                    let _ = self.journal.append(JournalEntry::marker(
                        &post.job_id,
                        &post.run_result.workflow_id,
                        JournalState::Posted,
                        Some(post.status.clone()),
                    ));
                    let _ = fs::remove_file(&path);
                    self.shared.refresh_tail(&self.journal);
                }
                Err(err) => {
                    tracing::debug!(job_id = %post.job_id, "fleet result not posted: {err:?}");
                }
            }
        }
    }

    /// Reconcile the journal on startup:
    ///   accepted/running w/o finished  → persist an Aborted result (unless a real
    ///                                     result was already persisted) + journal finished,
    ///   finished w/o result file       → persist an Aborted fallback,
    ///   posted                         → drop any stale result file.
    fn reconcile_startup(&self) {
        for entry in self.journal.latest_per_job() {
            let result_path = self.results_dir.join(result_filename(&entry.job_id));
            match entry.state {
                JournalState::Accepted | JournalState::Running => {
                    if let Ok(bytes) = fs::read(&result_path) {
                        if let Ok(post) = serde_json::from_slice::<FleetResultPost>(&bytes) {
                            // A real result survived the crash; mark finished so it posts.
                            let _ = self.journal.append(JournalEntry::carry(
                                &entry,
                                JournalState::Finished,
                                Some(post.status),
                            ));
                            continue;
                        }
                    }
                    let post = aborted_post(&entry);
                    let _ = persist_result(&self.results_dir, &entry.job_id, &post);
                    let _ = self.journal.append(JournalEntry::carry(
                        &entry,
                        JournalState::Finished,
                        Some(FleetJobTerminalStatus::Aborted),
                    ));
                }
                JournalState::Finished => {
                    if !result_path.exists() {
                        let post = aborted_post(&entry);
                        let _ = persist_result(&self.results_dir, &entry.job_id, &post);
                    }
                }
                JournalState::Posted => {
                    let _ = fs::remove_file(&result_path);
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Result persistence + helpers
// ---------------------------------------------------------------------------

fn persist_result(dir: &Path, job_id: &str, post: &FleetResultPost) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let bytes = serde_json::to_vec(post).map_err(io_error)?;
    let name = result_filename(job_id);
    let tmp = dir.join(format!(".{name}.tmp"));
    fs::write(&tmp, &bytes)?;
    fs::rename(&tmp, dir.join(&name))?;
    Ok(())
}

/// Storage-safe filename for a job's persisted result (content carries the real
/// `job_id`; the filename is only a key).
fn result_filename(job_id: &str) -> String {
    let sanitized: String = job_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("{sanitized}.json")
}

/// The result of a claim the supervisor was running when it stopped. Its browser session ended
/// with the supervisor, so it is `browser_unavailable`: the server gives the job back without
/// spending the attempt (spec 14.6), as it does for a browser that closed mid-run.
fn aborted_post(entry: &JournalEntry) -> FleetResultPost {
    let message = "supervisor restarted mid-run";
    let class = crate::workflow_health::ErrorClass::BrowserUnavailable;
    let now = now_ms();
    FleetResultPost {
        job_id: entry.job_id.clone(),
        status: FleetJobTerminalStatus::Aborted,
        run_result: RunResult {
            version: RUN_RESULT_CONTRACT.to_string(),
            run_id: format!("fleet-abort-{}", entry.job_id),
            workflow_id: entry.workflow_id.clone(),
            status: RunStatus::Failed,
            output: None,
            artifacts: Vec::new(),
            warnings: Vec::new(),
            steps: Vec::new(),
            debug: None,
            error: Some(RunError {
                code: "supervisor_restarted".to_string(),
                message: message.to_string(),
                step_id: None,
                retry_hint: None,
            }),
            failure_summary: Some(rzn_contracts::workflow::FailureSummary {
                error_class: class.as_str().into(),
                failing_step_index: None,
                fingerprint: crate::workflow_health::fingerprint(&entry.workflow_hash, None, class),
                message: message.to_string(),
            }),
        },
        error: Some(message.to_string()),
        started_at_ms: now,
        finished_at_ms: now,
        lease_expires_at_ms: lease_of(entry.lease_expires_at_ms),
    }
}

/// The claim's lease for a result post; 0 (a marker written without an assignment) is none.
fn lease_of(lease_expires_at_ms: i64) -> Option<i64> {
    (lease_expires_at_ms > 0).then_some(lease_expires_at_ms)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Apply ±`JITTER_FRACTION` jitter to a base interval, unless jitter is disabled.
fn jittered_ms(base_ms: u64) -> u64 {
    if base_ms == 0 {
        return 0;
    }
    if env_trimmed(FLEET_DISABLE_JITTER_ENV).is_some() {
        return base_ms;
    }
    let span = (base_ms as f64 * JITTER_FRACTION) as i64;
    if span <= 0 {
        return base_ms;
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as i64)
        .unwrap_or(0);
    let offset = (nanos % (2 * span + 1)) - span;
    (base_ms as i64 + offset).max(1) as u64
}

/// Exponential backoff: `base * 2^(failures-1)`, capped at 5 minutes.
fn backoff_ms(base_ms: u64, failures: u32) -> u64 {
    let shift = failures.saturating_sub(1).min(20);
    let factor = 1u64 << shift;
    base_ms.saturating_mul(factor).clamp(1, MAX_BACKOFF_MS)
}

fn io_error<E: std::fmt::Display>(err: E) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, err.to_string())
}

#[cfg(test)]
mod tests;
