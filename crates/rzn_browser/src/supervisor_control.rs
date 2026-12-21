// RunningRun is the busy-slot answer callers inspect; boxing it would only add indirection.
#![allow(clippy::result_large_err)]
use crate::log_buffer::{LogBuffer, LogEntry};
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
const REDACTED: &str = "[REDACTED]";

#[derive(Default)]
pub(crate) struct DiagnosticScrubber {
    tokens: Vec<String>,
}

impl DiagnosticScrubber {
    /// Remember the current local credentials so even an unlabeled copy of one is scrubbed.
    pub(crate) fn open(base: &Path) -> Self {
        let config = std::env::var_os("RZN_FLEET_CONFIG_PATH")
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| base.join("fleet_config.json"));
        let mut tokens = Vec::new();
        for path in [config.with_file_name("account.json"), config] {
            if let Some(value) = fs::read(path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            {
                for device in std::iter::once(&value).chain(
                    value["browsers"]
                        .as_object()
                        .into_iter()
                        .flat_map(|map| map.values()),
                ) {
                    for key in ["device_token", "access_token", "refresh_token"] {
                        if let Some(token) = device[key].as_str().filter(|s| !s.is_empty()) {
                            tokens.push(token.to_string());
                        }
                    }
                }
            }
        }
        // Match a longer credential first if one credential is a prefix of another.
        tokens.sort_unstable_by_key(|token| std::cmp::Reverse(token.len()));
        Self { tokens }
    }

    pub(crate) fn text(&self, text: &str) -> String {
        let lower = text.to_ascii_lowercase();
        let mut out = String::with_capacity(text.len());
        let mut copied = 0;
        let mut cursor = 0;
        while cursor < text.len() {
            let rest = &text[cursor..];
            // Fields in prose, HTTP headers, JSON/debug output and URL query strings.
            if cursor == 0 || !is_field_char(lower.as_bytes()[cursor - 1]) {
                if let Some((start, end)) = credential_field(&lower[cursor..], rest) {
                    out.push_str(&text[copied..cursor + start]);
                    out.push_str(REDACTED);
                    cursor += end;
                    copied = cursor;
                    continue;
                }
            }
            let known = self
                .tokens
                .iter()
                .find(|token| rest.starts_with(token.as_str()));
            let raw = if cursor == 0 || !is_field_char(lower.as_bytes()[cursor - 1]) {
                raw_token_len(rest)
            } else {
                0
            };
            let len = known.map_or(raw, |token| raw.max(token.len()));
            if len > 0 {
                out.push_str(&text[copied..cursor]);
                out.push_str(REDACTED);
                cursor += len;
                copied = cursor;
            } else {
                cursor += rest.chars().next().unwrap().len_utf8();
            }
        }
        out.push_str(&text[copied..]);
        out
    }
}

fn is_field_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || b"_-".contains(&c)
}

fn token_word(value: &str) -> &str {
    value
        .split(|c: char| c.is_whitespace() || "\"'\\,;:&?#(){}[]<>".contains(c))
        .next()
        .unwrap_or("")
        .trim_end_matches('.')
}

fn raw_token_len(value: &str) -> usize {
    if value.starts_with("fld_") {
        return value.bytes().take_while(|&c| is_field_char(c)).count();
    }
    if value.starts_with("eyJ") {
        let token = token_word(value);
        // Signed access tokens are three base64url segments.
        let mut segments = token.split('.');
        if segments
            .by_ref()
            .take(3)
            .filter(|part| !part.is_empty() && part.bytes().all(is_field_char))
            .count()
            == 3
            && segments.next().is_none()
        {
            return token.len();
        }
    }
    0
}

/// Return the range of a credential's value, leaving the field label and quotes intact.
fn credential_field(lower: &str, text: &str) -> Option<(usize, usize)> {
    const TOKEN_FIELDS: &[&str] = &[
        "device_token",
        "device-token",
        "devicetoken",
        "access_token",
        "access-token",
        "accesstoken",
        "refresh_token",
        "refresh-token",
        "refreshtoken",
    ];
    const HEADER_FIELDS: &[&str] = &[
        "authorization",
        "proxy-authorization",
        "cookie",
        "set-cookie",
    ];
    let Some(&field) = TOKEN_FIELDS
        .iter()
        .chain(HEADER_FIELDS)
        .find(|&&field| lower.starts_with(field))
    else {
        let tail = lower.strip_prefix("bearer")?;
        let value = tail.trim_start_matches([' ', '\t']);
        let start = text.len() - value.len();
        let len = token_word(&text[start..]).len();
        return (start > "bearer".len() && len > 0).then_some((start, start + len));
    };
    let rest = &text[field.len()..];
    let rest = ["\\\"", "\\'", "\"", "'"]
        .into_iter()
        .find_map(|quote| rest.strip_prefix(quote))
        .unwrap_or(rest)
        .trim_start_matches([' ', '\t']);
    let value = rest
        .strip_prefix(['=', ':'])?
        .trim_start_matches([' ', '\t']);
    let start = text.len() - value.len();
    if let Some((quote, inner)) = ["\\\"", "\\'", "\"", "'"]
        .into_iter()
        .find_map(|quote| value.strip_prefix(quote).map(|inner| (quote, inner)))
    {
        let end = inner
            .match_indices(quote)
            .find(|&(index, _)| {
                inner.as_bytes()[..index]
                    .iter()
                    .rev()
                    .take_while(|&&c| c == b'\\')
                    .count()
                    % 2
                    == 0
            })
            .map_or(inner.len(), |(index, _)| index);
        let start = start + quote.len();
        return (end > 0).then_some((start, start + end));
    }
    let len = if HEADER_FIELDS.contains(&field) {
        // An unquoted header has no delimiter between cookie pairs or auth parameters.
        value.lines().next().map_or(0, str::len)
    } else {
        token_word(value).len()
    };
    (len > 0).then_some((start, start + len))
}

fn allowed_status<'a>(value: &'a Value, allowed: &[&str]) -> Option<&'a str> {
    value.as_str().filter(|s| allowed.contains(s))
}

/// Project each browser and each journal row explicitly. The underlying RPC may
/// carry errors or newer fields derived from a connection, so do not forward them.
pub(crate) fn fleet_status_view(value: &Value) -> Value {
    scrubbed_fleet_status(value, &DiagnosticScrubber::default())
}

pub(crate) fn scrubbed_fleet_status(value: &Value, scrubber: &DiagnosticScrubber) -> Value {
    if !value.is_object() {
        return Value::Null;
    }
    let mut out = fleet_loop_view(value, scrubber);
    if let Some(browsers) = value["browsers"].as_object() {
        let safe = browsers
            .iter()
            .take(50)
            .filter(|(_, status)| status.is_object())
            .map(|(id, status)| (scrubber.text(id), fleet_loop_view(status, scrubber)))
            .collect::<serde_json::Map<_, _>>();
        out["browsers"] = Value::Object(safe);
    }
    out
}

fn fleet_loop_view(value: &Value, scrubber: &DiagnosticScrubber) -> Value {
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
    if let Some(reason) = value["reason"].as_str() {
        out["reason"] = json!(scrubber.text(reason));
    }
    if let Some(ms) = value["last_poll_ms"].as_i64() {
        out["last_poll_ms"] = json!(ms);
    }
    if let Some(id) = value["active_job_id"].as_str() {
        out["active_job_id"] = json!(scrubber.text(id));
    }
    if let Some(walls) = value["login_walls"].as_array() {
        out["login_walls"] = json!(walls
            .iter()
            .take(50)
            .filter_map(Value::as_str)
            .map(|wall| scrubber.text(wall))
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
                let job_id = scrubber.text(entry["job_id"].as_str()?);
                let ts_ms = entry["ts_ms"].as_i64()?;
                Some(json!({"job_id":job_id,"state":state,"ts_ms":ts_ms}))
            })
            .collect::<Vec<_>>());
    }
    out
}

fn run_status_view(row: &RunRecord, scrubber: &DiagnosticScrubber) -> Value {
    json!({
        "run_id": scrubber.text(&row.run_id),
        "workflow_id": scrubber.text(&row.workflow_id),
        "origin": scrubber.text(&row.origin),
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
    let scrubber =
        DiagnosticScrubber::open(control.path.parent().unwrap_or_else(|| Path::new(".")));
    let (recent, flagged) = control.snapshot_cache.lock().unwrap().clone();
    let recent: Vec<_> = recent
        .iter()
        .map(|row| run_status_view(row, &scrubber))
        .collect();
    let fleet = scrubbed_fleet_status(&fleet, &scrubber);
    let scrub_run = |mut run: Value| {
        for key in ["run_id", "workflow_id", "origin"] {
            if let Some(text) = run[key].as_str() {
                run[key] = json!(scrubber.text(text));
            }
        }
        run
    };
    Ok(
        json!({"supervisor_version":env!("CARGO_PKG_VERSION"),"native_host_connected":native,"extension_connected":extension,"paused":control.paused(),"now_running":scrub_run(control.now_running()),"active_runs":control.active_runs().into_iter().map(scrub_run).collect::<Vec<_>>(),"fleet":fleet,"recent_runs":recent,"flagged_workflows":flagged}),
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
pub(crate) fn diagnostic_logs(
    mut entries: Vec<LogEntry>,
    scrubber: &DiagnosticScrubber,
) -> Vec<LogEntry> {
    for entry in &mut entries {
        entry.level = scrubber.text(&entry.level);
        entry.component = scrubber.text(&entry.component);
        entry.run_id = entry.run_id.as_deref().map(|id| scrubber.text(id));
        entry.message = scrubber.text(&entry.message);
    }
    entries
}

pub fn export_diagnostics(base: &Path, store: &RunStore, logs: &LogBuffer) -> Result<Value> {
    let scrubber = DiagnosticScrubber::open(base);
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
        .map(|row| run_status_view(row, &scrubber))
        .collect();
    zip.start_file("runs/index.json", opt)?;
    zip.write_all(&serde_json::to_vec(&rows)?)?;
    let entries = diagnostic_logs(logs.tail(500, None, None, None), &scrubber);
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

    #[tokio::test]
    async fn diagnostics_keep_text_and_scrub_secrets() {
        use crate::run_store::AppendRun;
        use crate::supervisor::{SupervisorConfig, SupervisorState};
        use rzn_contracts::workflow::{RunError, RunResult, RunStatus, RUN_RESULT_CONTRACT};

        let base = temp();
        let store = RunStore::open(&base).unwrap();
        fs::write(
            base.join("fleet_config.json"),
            br#"{"browsers":{"fixture-browser":{"device_token":"candidate-device-token"}}}"#,
        )
        .unwrap();
        let message = concat!(
            "Fleet request timed out for candidate-device-token (fld_old-device-token) ",
            "access_token=candidate-access-token; retrying after refresh_token=candidate-refresh-token.\n",
            "Authorization: Bearer candidate-auth-token\n",
            "Cookie: session=candidate-cookie-value; session2=candidate-second-cookie\n",
            r#"response = {"deviceToken":"candidate-json-token","cookie":"id=candidate-json-cookie"}"#,
            "\n", r#"debug = {\"access_token\":\"candidate-escaped-token\"}"#,
            "\n", "retry ended with eyJheader.payload.signature",
        );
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
        let supervisor = SupervisorState::new(SupervisorConfig {
            app_base: Some(base.clone()),
        });
        supervisor.control.refresh_snapshot_cache(&store).unwrap();
        let status = status_snapshot(&store, &supervisor.control, true, true, json!({
            "state": "polling",
            "browsers": {"fixture-browser": {"state": "crashed", "reason": message,
                "device_token": "candidate-device-token", "raw": "candidate-unrelated-page",
                "journal_tail": [{"job_id":"fixture-job", "state":"posted", "ts_ms":3, "token":"candidate-device-token"}]
            }}
        })).unwrap();
        assert_eq!(
            status["fleet"]["browsers"]["fixture-browser"]["state"],
            "crashed"
        );
        assert_eq!(status["recent_runs"][0]["status"], "failed");
        assert_eq!(status["recent_runs"][0]["run_id"], "fixture-run");
        assert_eq!(status["recent_runs"][0]["workflow_id"], "reddit/listing");
        let reason = status["fleet"]["browsers"]["fixture-browser"]["reason"]
            .as_str()
            .unwrap();
        assert!(reason.starts_with("Fleet request timed out for [REDACTED]"));
        assert!(reason.contains("retrying after"));
        assert!(reason.ends_with("retry ended with [REDACTED]"));
        supervisor.control.logs.push(LogEntry {
            ts: 1,
            level: "warn".into(),
            component: "runtime".into(),
            run_id: Some("fixture-run".into()),
            message: message.into(),
        });
        supervisor.control.logs.push(LogEntry {
            ts: 2,
            level: "error".into(),
            component: "fleet".into(),
            run_id: None,
            message: "device revoked".into(),
        });
        let tail = supervisor
            .dispatch("logs.tail", json!({"run_id": "fixture-run"}))
            .await
            .unwrap();
        assert_eq!(
            tail["entries"],
            json!([{
                "ts": 1, "level": "warn", "component": "runtime", "run_id": "fixture-run", "message": reason
            }])
        );
        let output = supervisor
            .dispatch("diagnostics.export", json!({}))
            .await
            .unwrap();
        let file = fs::File::open(output["path"].as_str().unwrap()).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut members = BTreeMap::new();
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).unwrap();
            let mut text = String::new();
            entry.read_to_string(&mut text).unwrap();
            members.insert(entry.name().unwrap().into_owned(), text);
        }
        assert_eq!(
            members.keys().map(String::as_str).collect::<Vec<_>>(),
            ["logs.json", "runs/index.json", "versions.json"]
        );
        let rows: Value = serde_json::from_str(&members["runs/index.json"]).unwrap();
        assert_eq!(rows[0]["run_id"], "fixture-run");
        assert_eq!(rows[0]["workflow_id"], "reddit/listing");
        let exported: Value = serde_json::from_str(&members["logs.json"]).unwrap();
        assert_eq!(exported[0]["message"], "device revoked");
        assert_eq!(exported[0]["run_id"], Value::Null);
        assert_eq!(exported[1], tail["entries"][0]);
        let status_text = status.to_string();
        let tail_text = tail.to_string();
        for text in members.values().chain([&status_text, &tail_text]) {
            for secret in [
                "candidate-",
                "fld_old-device-token",
                "eyJheader.payload.signature",
            ] {
                assert!(
                    !text.contains(secret),
                    "credential or excluded payload in {text}"
                );
            }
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
