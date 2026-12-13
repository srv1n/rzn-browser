use crate::log_buffer::LogBuffer;
use crate::run_store::{RunListFilter, RunRecord, RunStore};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Instant;

pub const SUPERVISOR_SHUTTING_DOWN_RUN_ID: &str = "supervisor-shutting-down";

#[derive(Debug, Clone, Serialize)]
pub struct RunningRun {
    pub run_id: String,
    pub workflow_id: String,
    pub origin: String,
    pub step_index: usize,
    pub step_total: usize,
    /// Set for runs claimed by an out-of-process client (CLI). A dead owner frees the slot.
    #[serde(skip)]
    pub(crate) owner_pid: Option<u32>,
    #[serde(skip)]
    pub(crate) started: Instant,
    #[serde(skip)]
    lane: Option<String>,
    #[serde(skip)]
    cancel_requested: bool,
}

/// Whether a run's owning process is alive (kill(0) on unix, OpenProcess on Windows).
fn owner_is_live(pid: u32) -> bool {
    crate::supervisor::process_is_live(pid)
}
#[derive(Serialize, Deserialize, Default)]
struct Persisted {
    paused: bool,
}
pub struct SupervisorControl {
    path: PathBuf,
    paused: AtomicBool,
    quiesced: AtomicBool,
    running: Mutex<BTreeMap<String, RunningRun>>,
    snapshot_cache: Mutex<(Vec<crate::run_store::RunRecord>, usize)>,
    pub logs: LogBuffer,
}
impl SupervisorControl {
    pub fn open(base: &Path) -> Self {
        let path = base.join("automation_state.json");
        let paused = fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Persisted>(&b).ok())
            .is_some_and(|s| s.paused);
        Self {
            path,
            paused: AtomicBool::new(paused),
            quiesced: AtomicBool::new(false),
            running: Mutex::new(BTreeMap::new()),
            snapshot_cache: Mutex::new((Vec::new(), 0)),
            logs: LogBuffer::new(2000),
        }
    }
    pub fn paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }
    pub fn pause(&self, cancel: bool) -> Result<Value> {
        {
            let mut running = self.running.lock().unwrap();
            self.paused.store(true, Ordering::SeqCst);
            if cancel {
                for run in running.values_mut() {
                    run.cancel_requested = true;
                }
            }
        }
        self.persist()?;
        Ok(json!({"ok":true,"paused":true,"cancel_current":cancel}))
    }
    pub fn resume(&self) -> Result<Value> {
        self.paused.store(false, Ordering::SeqCst);
        self.persist()?;
        Ok(json!({"ok":true,"paused":false}))
    }
    pub fn cancel(&self, requested_run_id: Option<&str>) -> Value {
        let mut running = self.running.lock().unwrap();
        if requested_run_id.is_none() && running.len() > 1 {
            return json!({"ok":false,"error":"multiple runs are in progress; specify run_id"});
        }
        let current = match requested_run_id {
            Some(id) => running.get_mut(id),
            None => running.values_mut().next(),
        };
        let Some(current) = current else {
            return json!({"ok":false,"error":"requested run is not in progress"});
        };
        current.cancel_requested = true;
        json!({"ok":true,"cancel_requested":true,"run_id":current.run_id})
    }
    // Legacy in-process runners hold an exclusive claim.
    pub fn cancel_requested(&self) -> bool {
        self.running
            .lock()
            .unwrap()
            .values()
            .any(|run| run.cancel_requested)
    }
    pub fn cancel_requested_for(&self, run_id: &str) -> bool {
        self.running
            .lock()
            .unwrap()
            .get(run_id)
            .is_some_and(|run| run.cancel_requested)
    }
    pub fn try_begin_run(
        &self,
        run_id: String,
        workflow_id: String,
        origin: String,
        total: usize,
    ) -> std::result::Result<(), RunningRun> {
        self.try_begin_run_owned(run_id, workflow_id, origin, total, None)
    }
    pub fn try_begin_run_owned(
        &self,
        run_id: String,
        workflow_id: String,
        origin: String,
        total: usize,
        owner_pid: Option<u32>,
    ) -> std::result::Result<(), RunningRun> {
        self.try_begin_run_in_lane(run_id, workflow_id, origin, total, owner_pid, None)
    }
    /// Independent session tabs may overlap. A missing lane remains exclusive;
    /// matching lanes (explicit tab refs) wait for their current owner.
    pub fn try_begin_run_in_lane(
        &self,
        run_id: String,
        workflow_id: String,
        origin: String,
        total: usize,
        owner_pid: Option<u32>,
        lane: Option<String>,
    ) -> std::result::Result<(), RunningRun> {
        let mut running = self.running.lock().unwrap();
        if self.quiesced.load(Ordering::SeqCst) {
            return Err(RunningRun {
                run_id: SUPERVISOR_SHUTTING_DOWN_RUN_ID.into(),
                workflow_id: "supervisor-shutdown".into(),
                origin: "maintenance".into(),
                step_index: 0,
                step_total: 0,
                owner_pid: None,
                started: Instant::now(),
                lane: None,
                cancel_requested: false,
            });
        }
        running.retain(|_, run| !run.owner_pid.is_some_and(|pid| !owner_is_live(pid)));
        if let Some(current) = running.values().find(|run| {
            run.run_id == run_id || lane.is_none() || run.lane.is_none() || run.lane == lane
        }) {
            return Err(current.clone());
        }
        running.insert(
            run_id.clone(),
            RunningRun {
                run_id,
                workflow_id,
                origin,
                step_index: 0,
                step_total: total,
                owner_pid,
                started: Instant::now(),
                lane,
                cancel_requested: false,
            },
        );
        Ok(())
    }
    /// Atomically stop new run claims if no workflow currently owns the slot.
    pub fn quiesce_if_idle(&self) -> std::result::Result<(), RunningRun> {
        let mut running = self.running.lock().unwrap();
        running.retain(|_, run| !run.owner_pid.is_some_and(|pid| !owner_is_live(pid)));
        if let Some(current) = running.values().next() {
            return Err(current.clone());
        }
        self.quiesced.store(true, Ordering::SeqCst);
        Ok(())
    }
    pub fn begin_run(&self, run_id: String, workflow_id: String, origin: String, total: usize) {
        let _ = self.try_begin_run(run_id, workflow_id, origin, total);
    }
    pub fn step(&self, index: usize, total: usize) {
        if let Some(run) = self
            .running
            .lock()
            .unwrap()
            .values_mut()
            .find(|run| run.lane.is_none())
        {
            run.step_index = index + 1;
            run.step_total = total;
        }
    }
    pub fn end_run(&self) {
        self.end_run_if(None);
    }
    pub fn end_run_if(&self, run_id: Option<&str>) {
        let mut running = self.running.lock().unwrap();
        match run_id {
            Some(id) => {
                running.remove(id);
            }
            None => running.clear(),
        }
    }
    pub fn running_run(&self, run_id: &str) -> Value {
        self.running
            .lock()
            .unwrap()
            .get(run_id)
            .map(run_snapshot)
            .unwrap_or(Value::Null)
    }
    pub fn active_runs(&self) -> Vec<Value> {
        self.running
            .lock()
            .unwrap()
            .values()
            .map(run_snapshot)
            .collect()
    }
    pub fn now_running(&self) -> Value {
        self.running
            .lock()
            .unwrap()
            .values()
            .min_by_key(|run| run.started)
            .map(run_snapshot)
            .unwrap_or(Value::Null)
    }
    pub fn refresh_snapshot_cache(&self, store: &RunStore) -> Result<()> {
        let (_, recent) = store.list(RunListFilter {
            limit: 5,
            ..Default::default()
        })?;
        let (_, all) = store.list(RunListFilter {
            limit: 200,
            ..Default::default()
        })?;
        let flagged = crate::workflow_health::snapshots(all)
            .iter()
            .filter(|x| x.pointer("/health/flag").and_then(Value::as_str) != Some("healthy"))
            .count();
        *self.snapshot_cache.lock().unwrap() = (recent, flagged);
        Ok(())
    }
    fn persist(&self) -> Result<()> {
        if let Some(p) = self.path.parent() {
            fs::create_dir_all(p)?
        }
        fs::write(
            &self.path,
            serde_json::to_vec(&Persisted {
                paused: self.paused(),
            })?,
        )
        .context("persist automation pause")
    }
}
fn run_snapshot(r: &RunningRun) -> Value {
    json!({
        "run_id":r.run_id,"workflow_id":r.workflow_id,"origin":r.origin,
        "step_index":r.step_index,"step_total":r.step_total,
        "elapsed_ms":r.started.elapsed().as_millis() as u64
    })
}
fn diagnostic_id(value: &str) -> Option<&str> {
    (!value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_./:".contains(&c)))
    .then_some(value)
}

fn allowed_status<'a>(value: &'a Value, allowed: &[&str]) -> Option<&'a str> {
    value.as_str().filter(|s| allowed.contains(s))
}

/// Project each browser and each journal row explicitly. The underlying RPC may
/// carry errors or newer fields derived from a connection, so do not forward them.
pub(crate) fn fleet_status_view(value: &Value) -> Value {
    if !value.is_object() {
        return Value::Null;
    }
    let mut out = fleet_loop_view(value);
    if let Some(browsers) = value["browsers"].as_object() {
        let safe = browsers
            .iter()
            .take(50)
            .filter(|(id, status)| diagnostic_id(id).is_some() && status.is_object())
            .map(|(id, status)| (id.clone(), fleet_loop_view(status)))
            .collect::<serde_json::Map<_, _>>();
        out["browsers"] = Value::Object(safe);
    }
    out
}

fn fleet_loop_view(value: &Value) -> Value {
    let mut out = json!({});
    if let Some(state) = allowed_status(
        &value["state"],
        &[
            "polling",
            "stopped_revoked",
            "stopped_dormant",
            "disabled",
            "crashed",
            "browser_closed",
            "extension_claims",
        ],
    ) {
        out["state"] = json!(state);
    }
    if let Some(available) = value["available"].as_bool() {
        out["available"] = json!(available);
    }
    if let Some(reason) = allowed_status(
        &value["reason"],
        &[
            "device revoked",
            "fleet loop crashed",
            "fleet not enrolled",
            "supervisor did not respond",
            "loop state unavailable (supervisor lacks fleet mode)",
            "loop state unavailable (supervisor not running)",
        ],
    ) {
        out["reason"] = json!(reason);
    }
    if let Some(reason) = value["reason"].as_str().and_then(fleet_event) {
        out["reason"] = json!(reason);
    }
    if let Some(ms) = value["last_poll_ms"].as_i64() {
        out["last_poll_ms"] = json!(ms);
    }
    if let Some(id) = value["active_job_id"].as_str().and_then(diagnostic_id) {
        out["active_job_id"] = json!(id);
    }
    if let Some(walls) = value["login_walls"].as_array() {
        out["login_walls"] = json!(walls
            .iter()
            .take(50)
            .filter_map(|v| v.as_str().and_then(diagnostic_id))
            .collect::<Vec<_>>());
    }
    if let Some(entries) = value["journal_tail"].as_array() {
        out["journal_tail"] = json!(entries
            .iter()
            .take(50)
            .filter_map(|entry| {
                let state = allowed_status(
                    &entry["state"],
                    &["accepted", "running", "finished", "posted"],
                )?;
                let job_id = entry["job_id"].as_str().and_then(diagnostic_id)?;
                let ts_ms = entry["ts_ms"].as_i64()?;
                Some(json!({"job_id":job_id,"state":state,"ts_ms":ts_ms}))
            })
            .collect::<Vec<_>>());
    }
    out
}

fn run_status_view(row: &RunRecord) -> Value {
    json!({
        "run_id": diagnostic_id(&row.run_id).unwrap_or(""),
        "workflow_id": diagnostic_id(&row.workflow_id).unwrap_or(""),
        "origin": diagnostic_id(&row.origin).unwrap_or(""),
        "status": row.status,
        "started_at": row.started_at,
        "ended_at": row.ended_at,
        "step_count": row.step_count,
        "failing_step_index": row.failing_step_index
    })
}

pub fn status_snapshot(
    _store: &RunStore,
    control: &SupervisorControl,
    native: bool,
    extension: bool,
    fleet: Value,
) -> Result<Value> {
    let (recent, flagged) = control.snapshot_cache.lock().unwrap().clone();
    let recent: Vec<_> = recent.iter().map(run_status_view).collect();
    let fleet = fleet_status_view(&fleet);
    Ok(
        json!({"supervisor_version":env!("CARGO_PKG_VERSION"),"native_host_connected":native,"extension_connected":extension,"paused":control.paused(),"now_running":control.now_running(),"active_runs":control.active_runs(),"fleet":fleet,"recent_runs":recent,"flagged_workflows":flagged}),
    )
}
pub fn failure_context(base: &Path, run_id: &str) -> Result<Value> {
    let safe: String = run_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let p = base.join("runs").join(format!("{safe}.failure.json"));
    match fs::read(p) {
        Ok(b) => Ok(serde_json::from_slice(&b)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Ok(json!({"capture_unavailable":"no failure context captured"}))
        }
        Err(e) => Err(e.into()),
    }
}
fn fleet_event(message: &str) -> Option<&'static str> {
    match message {
        "device revoked" => Some("device revoked"),
        "fleet loop crashed" => Some("fleet loop crashed"),
        s if s.starts_with("fleet loop crashed:") => Some("fleet loop crashed"),
        _ => None,
    }
}

pub(crate) fn diagnostic_logs(entries: Vec<crate::log_buffer::LogEntry>) -> Vec<Value> {
    entries.into_iter().map(|entry| {
        json!({
            "ts": entry.ts,
            "level": match entry.level.as_str() {
                "error" | "warn" | "info" | "debug" | "trace" => entry.level.as_str(),
                _ => "unknown",
            },
            "message": fleet_event(&entry.message).unwrap_or("details withheld"),
        })
    }).collect()
}

pub fn export_diagnostics(base: &Path, store: &RunStore, logs: &LogBuffer) -> Result<Value> {
    let dir = base.join("diagnostics");
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{}.zip", chrono::Utc::now().timestamp_millis()));
    let file = fs::File::create(&path)?;
    let mut zip = zip::ZipWriter::new(file);
    let opt = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    let (_, runs) = store.list(RunListFilter {
        limit: 20,
        ..Default::default()
    })?;
    let rows: Vec<_> = runs
        .iter()
        .map(|row| {
            json!({
                "status": row.status, "started_at": row.started_at, "ended_at": row.ended_at,
                "step_count": row.step_count, "failing_step_index": row.failing_step_index
            })
        })
        .collect();
    zip.start_file("runs/index.json", opt)?;
    zip.write_all(&serde_json::to_vec(&rows)?)?;
    let entries = diagnostic_logs(logs.tail(500, None, None, None));
    zip.start_file("logs.json", opt)?;
    zip.write_all(&serde_json::to_vec(&entries)?)?;
    zip.start_file("versions.json", opt)?;
    zip.write_all(
        serde_json::to_string(&json!({"rzn_browser":env!("CARGO_PKG_VERSION")}))?.as_bytes(),
    )?;
    zip.finish()?;
    Ok(json!({"path":path}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use uuid::Uuid;

    fn temp() -> PathBuf {
        std::env::temp_dir().join(format!("rzn-supervisor-control-{}", Uuid::new_v4()))
    }

    #[test]
    fn supervisor_control_pause_persists_across_restart() {
        let base = temp();
        let control = SupervisorControl::open(&base);
        control.pause(false).unwrap();
        assert!(SupervisorControl::open(&base).paused());
        SupervisorControl::open(&base).resume().unwrap();
        assert!(!SupervisorControl::open(&base).paused());
    }

    #[test]
    fn supervisor_control_snapshot_contains_now_running_and_cached_counts() {
        let base = temp();
        let store = RunStore::open(&base).unwrap();
        let control = SupervisorControl::open(&base);
        control.refresh_snapshot_cache(&store).unwrap();
        control.begin_run("run-1".into(), "wf".into(), "local_cli".into(), 3);
        control.step(0, 3);
        let value = status_snapshot(&store, &control, true, false, Value::Null).unwrap();
        assert_eq!(value.pointer("/now_running/run_id"), Some(&json!("run-1")));
        assert_eq!(value["native_host_connected"], true);
        assert_eq!(value["extension_connected"], false);
    }

    #[test]
    fn supervisor_control_accepts_exactly_one_concurrent_run() {
        let control = SupervisorControl::open(&temp());
        assert!(control
            .try_begin_run("run-1".into(), "wf".into(), "local_cli".into(), 1)
            .is_ok());
        let current = control
            .try_begin_run("run-2".into(), "wf".into(), "local_cli".into(), 1)
            .expect_err("second run must be rejected atomically");
        assert_eq!(current.run_id, "run-1");
        control.end_run();
        assert!(control
            .try_begin_run("run-2".into(), "wf".into(), "local_cli".into(), 1)
            .is_ok());
    }

    #[test]
    fn independent_lanes_isolate_cancel_release_and_shutdown() {
        let control = SupervisorControl::open(&temp());
        let claim = |id: &str, lane: &str| {
            control.try_begin_run_in_lane(
                id.into(),
                "wf".into(),
                "cli".into(),
                2,
                Some(std::process::id()),
                Some(lane.into()),
            )
        };
        claim("a", "tab-a").unwrap();
        claim("b", "tab-b").unwrap();
        assert_eq!(control.active_runs().len(), 2);
        assert_eq!(claim("c", "tab-a").unwrap_err().run_id, "a");
        assert!(claim("a", "tab-c").is_err(), "run ids must be unique");
        assert!(control
            .try_begin_run("legacy".into(), "wf".into(), "fleet".into(), 1)
            .is_err());
        assert_eq!(
            control.cancel(None)["ok"],
            false,
            "ambiguous cancel must do nothing"
        );
        assert!(!control.cancel_requested_for("a"));
        assert_eq!(control.cancel(Some("b"))["ok"], true);
        assert!(!control.cancel_requested_for("a"));
        assert!(control.cancel_requested_for("b"));
        control.end_run_if(Some("a"));
        assert!(control.running_run("a").is_null());
        assert_eq!(control.now_running()["run_id"], "b");
        assert!(
            control.cancel_requested_for("b"),
            "releasing another lane must not reset cancellation"
        );
        assert!(control.quiesce_if_idle().is_err());
        control.end_run_if(Some("b"));
        control
            .try_begin_run("legacy".into(), "wf".into(), "fleet".into(), 1)
            .unwrap();
        assert!(
            claim("c", "tab-c").is_err(),
            "exclusive runs block new lanes too"
        );
        control.end_run();
        control.quiesce_if_idle().unwrap();
        assert_eq!(
            claim("c", "tab-c").unwrap_err().run_id,
            SUPERVISOR_SHUTTING_DOWN_RUN_ID
        );
    }

    #[test]
    fn pause_cancels_every_lane_without_new_claim_resetting_them() {
        let control = SupervisorControl::open(&temp());
        for id in ["a", "b"] {
            control
                .try_begin_run_in_lane(
                    id.into(),
                    "wf".into(),
                    "cli".into(),
                    1,
                    None,
                    Some(id.into()),
                )
                .unwrap();
        }
        control.pause(true).unwrap();
        assert!(control.cancel_requested_for("a"));
        assert!(control.cancel_requested_for("b"));
        control.resume().unwrap();
        control
            .try_begin_run_in_lane(
                "c".into(),
                "wf".into(),
                "cli".into(),
                1,
                None,
                Some("c".into()),
            )
            .unwrap();
        assert!(control.cancel_requested_for("a"));
        assert!(!control.cancel_requested_for("c"));
    }

    #[tokio::test]
    async fn rpc_parallel_claims_can_be_queried_and_released_independently() {
        let state = crate::supervisor::SupervisorState::new(crate::supervisor::SupervisorConfig {
            app_base: Some(temp()),
        });
        for id in ["a", "b"] {
            state
                .dispatch("runs.claim", json!({"run_id":id,"lane":id}))
                .await
                .unwrap();
        }
        let result = state
            .dispatch("runs.get", json!({"run_id":"b"}))
            .await
            .unwrap();
        assert_eq!(result["record"]["run_id"], "b");
        assert_eq!(result["record"]["status"], "running");
        assert!(state.dispatch("runs.release", json!({})).await.is_err());
        assert_eq!(state.control.active_runs().len(), 2);
        state
            .dispatch("runs.release", json!({"run_id":"a"}))
            .await
            .unwrap();
        assert_eq!(state.control.active_runs().len(), 1);
        assert_eq!(state.control.now_running()["run_id"], "b");
    }

    #[test]
    fn idle_shutdown_quiesces_run_claims_atomically() {
        let control = SupervisorControl::open(&temp());
        control
            .try_begin_run("active-run".into(), "wf".into(), "cli".into(), 1)
            .unwrap();
        assert_eq!(control.quiesce_if_idle().unwrap_err().run_id, "active-run");

        control.end_run();
        control.quiesce_if_idle().unwrap();
        assert_eq!(
            control
                .try_begin_run("late-run".into(), "wf".into(), "cli".into(), 1)
                .unwrap_err()
                .run_id,
            SUPERVISOR_SHUTTING_DOWN_RUN_ID
        );
    }

    #[cfg(unix)]
    #[test]
    fn slot_claimed_by_exited_client_is_reclaimed() {
        let control = SupervisorControl::open(&temp());
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let dead_pid = child.id();
        child.wait().unwrap();
        control
            .try_begin_run_owned(
                "cli-run".into(),
                "wf".into(),
                "cli".into(),
                1,
                Some(dead_pid),
            )
            .unwrap();
        control
            .try_begin_run("next-run".into(), "wf".into(), "dashboard".into(), 1)
            .expect("slot held by an exited client is reclaimed");
        assert_eq!(control.now_running()["run_id"], "next-run");

        control
            .try_begin_run_owned(
                "live-cli".into(),
                "wf".into(),
                "cli".into(),
                1,
                Some(std::process::id()),
            )
            .expect_err("slot is still held by next-run");
    }

    #[test]
    fn releasing_stale_run_does_not_free_current_slot() {
        let control = SupervisorControl::open(&temp());
        control
            .try_begin_run("run-1".into(), "wf".into(), "cli".into(), 1)
            .unwrap();
        control.end_run_if(Some("stale-run"));
        assert_eq!(control.now_running()["run_id"], "run-1");
        control.end_run_if(Some("run-1"));
        assert!(control.now_running().is_null());
    }

    #[test]
    fn cancellation_status_is_scoped_to_current_run() {
        let control = SupervisorControl::open(&temp());
        control
            .try_begin_run("run-1".into(), "wf".into(), "cli".into(), 1)
            .unwrap();
        assert!(!control.cancel_requested_for("run-1"));
        assert_eq!(control.cancel(Some("run-1"))["ok"], true);
        assert!(control.cancel_requested_for("run-1"));
        assert!(!control.cancel_requested_for("run-2"));
        control.end_run_if(Some("run-1"));
        assert!(!control.cancel_requested_for("run-1"));
    }

    #[test]
    fn nested_credentials_redacted_in_status_and_uncompressed_support_members() {
        use crate::log_buffer::LogEntry;
        use crate::run_store::AppendRun;
        use rzn_contracts::workflow::{RunError, RunResult, RunStatus, RUN_RESULT_CONTRACT};

        let base = temp();
        let store = RunStore::open(&base).unwrap();
        fs::write(
            base.join("fleet_config.json"),
            br#"{"browsers":{"fixture-browser":{"device_token":"candidate-device-token"}}}"#,
        )
        .unwrap();
        let result = RunResult {
            version: RUN_RESULT_CONTRACT.into(),
            run_id: "fixture-run".into(),
            workflow_id: "reddit/listing".into(),
            status: RunStatus::Failed,
            output: Some(json!({"raw":"candidate-unrelated-page"})),
            artifacts: vec![],
            warnings: vec![],
            steps: vec![],
            debug: None,
            error: Some(RunError {
                code: "engine_error".into(),
                message: "candidate-form-value".into(),
                step_id: None,
                retry_hint: None,
            }),
            failure_summary: None,
        };
        let now = chrono::Utc::now().timestamp_millis();
        store
            .append(AppendRun {
                origin: "local_cli",
                workflow_hash: None,
                started_at: now - 10,
                ended_at: now,
                params: &json!({"password": "candidate-form-value"}),
                result: &result,
            })
            .unwrap();
        let control = SupervisorControl::open(&base);
        control.refresh_snapshot_cache(&store).unwrap();
        let status = status_snapshot(&store, &control, true, true, json!({
            "state": "polling",
            "browsers": {"fixture-browser": {"state": "crashed", "reason": "candidate-device-token",
                "device_token": "candidate-device-token", "raw": "candidate-unrelated-page",
                "journal_tail": [{"job_id":"fixture-job", "state":"posted", "ts_ms":3, "token":"candidate-device-token"}]
            }}
        })).unwrap();
        assert_eq!(
            status["fleet"]["browsers"]["fixture-browser"]["state"],
            "crashed"
        );
        assert_eq!(status["recent_runs"][0]["status"], "failed");
        control.logs.push(LogEntry {
            ts: 1,
            level: "warn".into(),
            component: "runtime".into(),
            run_id: Some("fixture-run".into()),
            message: "candidate-device-token candidate-form-value".into(),
        });
        for reason in ["device revoked", "fleet loop crashed: candidate-device-token"] {
            let projected = fleet_status_view(&json!({"reason": reason}));
            assert_eq!(projected["reason"], reason.split(':').next().unwrap());
            control.logs.push(LogEntry {
                ts: 2,
                level: "error".into(),
                component: "fleet".into(),
                run_id: None,
                message: reason.into(),
            });
        }
        let tail = json!(diagnostic_logs(control.logs.tail(10, None, None, None))).to_string();
        assert!(tail.contains("device revoked") && tail.contains("fleet loop crashed"));
        assert!(!tail.contains("candidate-"));
        let output = export_diagnostics(&base, &store, &control.logs).unwrap();
        let file = fs::File::open(output["path"].as_str().unwrap()).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut names = Vec::new();
        let mut text = status.to_string();
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).unwrap();
            names.push(entry.name().to_owned());
            entry.read_to_string(&mut text).unwrap();
        }
        assert_eq!(names, ["runs/index.json", "logs.json", "versions.json"]);
        assert!(text.contains("warn"));
        for sensitive in [
            "candidate-device-token",
            "candidate-form-value",
            "candidate-unrelated-page",
        ] {
            assert!(!text.contains(sensitive));
        }
    }

    #[tokio::test]
    async fn supervisor_control_paused_refuses_runs_start() {
        let base = temp();
        let state = crate::supervisor::SupervisorState::new(crate::supervisor::SupervisorConfig {
            app_base: Some(base),
        });
        state.dispatch("automation.pause", json!({})).await.unwrap();
        let error = state
            .dispatch("runs.start", json!({"workflow_id":"missing"}))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("paused"));
        let error = state
            .dispatch("runs.claim", json!({"run_id":"claimed-during-pause"}))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("paused"));
        assert!(state.control.now_running().is_null());
    }

    #[tokio::test]
    async fn supervisor_control_native_host_passthrough_enforces_allowlist() {
        let state = crate::supervisor::SupervisorState::new(crate::supervisor::SupervisorConfig {
            app_base: Some(temp()),
        });
        let error = state
            .dispatch(
                "native_host.rpc",
                json!({"method":"runtime.shutdown","params":{}}),
            )
            .await
            .unwrap_err();
        assert!(error.to_string().contains("not allowed"));
    }
}
