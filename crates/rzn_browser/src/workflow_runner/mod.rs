//! Native glue around the shared run loop in the `rzn_runner` crate.
//!
//! `rzn_runner` holds the loop itself (also built as WebAssembly for the extension) and
//! touches no file, environment or clock of its own. This module is what the CLI, the
//! supervisor and the fleet loop call: it reads manifests from disk, turns the
//! `RZN_*` environment settings into [`rzn_runner::RunOptions`], writes `take_screenshot`
//! images under the run's artifact directory, runs on tokio's timer, and lints steps
//! against `schema/actions.json`.

use anyhow::{anyhow, Context, Result};
use rzn_contracts::workflow::RunResult;
use rzn_core::dsl;
use rzn_runner::timer::TokioTimer;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub use rzn_runner::{
    enrich_failure_result, failure_page, load_workflow_value_for_run, response_error_message,
    response_success, run_result_from_output_value, run_result_shell, typed_error_code,
    with_browser_target, LoadedWorkflow, RunEventSink, RuntimeStep, SessionSpec, SnapshotMode,
    StepOverrides, StepTransport, TransportError, WorkflowRuntimeContext,
};

/// Options for a single native run; [`execute_workflow`] maps them onto the shared loop's.
pub struct RunOptions {
    pub run_id: String,
    /// Canonical hash identity used by failure fingerprints. Fleet callers pass
    /// the server-assigned value; local callers use the workflow file digest.
    pub workflow_hash: Option<String>,
    pub params: HashMap<String, String>,
    /// Bounds execution from session open through the last step; session close
    /// gets its own cleanup window after this deadline.
    pub deadline: Option<Duration>,
    pub session: SessionSpec,
    pub snapshot_mode: SnapshotMode,
    /// Original workflow path (used only to build failure-report context).
    pub workflow_path: String,
    /// Where `take_screenshot` images are written. `None` leaves them out of
    /// the result (the fleet loop has no local artifact store).
    pub artifacts_dir: Option<PathBuf>,
}

impl RunOptions {
    fn shared(&self) -> rzn_runner::RunOptions {
        rzn_runner::RunOptions {
            run_id: self.run_id.clone(),
            workflow_hash: self.workflow_hash.clone(),
            params: self.params.clone(),
            deadline: self.deadline,
            session: self.session.clone(),
            snapshot_mode: self.snapshot_mode,
            workflow_path: self.workflow_path.clone(),
            screenshots: self.artifacts_dir.is_some(),
            step_rpc_grace_ms: std::env::var("RZN_SUPERVISOR_STEP_RPC_GRACE_MS")
                .ok()
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(rzn_runner::DEFAULT_STEP_RPC_GRACE_MS),
            step_overrides: step_overrides_from_env(),
        }
    }
}

/// Run a loaded workflow to completion and return a typed `RunResult`.
pub async fn execute_workflow(
    transport: &dyn StepTransport,
    sink: &dyn RunEventSink,
    workflow: LoadedWorkflow,
    opts: RunOptions,
) -> RunResult {
    let sink = ArtifactSink {
        inner: sink,
        dir: opts.artifacts_dir.clone(),
    };
    let timer = TokioTimer::default();
    rzn_runner::execute_workflow(transport, &sink, &timer, workflow, opts.shared()).await
}

/// The CLI's form of a run: `Ok(Some(run_result_value))` / `Ok(None)` on success and the
/// typed failure as `Err` (see [`rzn_runner::run_workflow`]).
pub async fn run_workflow(
    transport: &dyn StepTransport,
    sink: &dyn RunEventSink,
    workflow: &LoadedWorkflow,
    opts: &RunOptions,
) -> Result<Option<Value>> {
    let sink = ArtifactSink {
        inner: sink,
        dir: opts.artifacts_dir.clone(),
    };
    let timer = TokioTimer::default();
    rzn_runner::run_workflow(transport, &sink, &timer, workflow, &opts.shared()).await
}

/// Read and parse a canonical workflow manifest file into a [`LoadedWorkflow`].
pub fn load_workflow_for_run(
    path: &str,
    params: &HashMap<String, String>,
) -> Result<LoadedWorkflow> {
    let content = std::fs::read_to_string(path).with_context(|| format!("Read {}", path))?;
    let value: Value = serde_json::from_str(&content).with_context(|| "Invalid JSON workflow")?;
    rzn_runner::load_manifest_value(value, params, path)
}

/// Step payload for a session, with the environment's approval overrides applied.
pub(crate) fn step_execution_payload(
    session_id: Option<&str>,
    step: &Value,
    prefer_current_tab: bool,
    runtime_context: Option<&WorkflowRuntimeContext>,
) -> Value {
    rzn_runner::step_execution_payload(
        session_id,
        step,
        prefer_current_tab,
        runtime_context,
        &step_overrides_from_env(),
    )
}

/// Lint every step against `schema/actions.json` before a run starts.
pub(crate) fn validate_steps(steps: &[RuntimeStep]) -> Result<()> {
    for (index, step) in steps.iter().enumerate() {
        let executor_step = step.executor_step();
        // The runner validates and executes wait internally (timing::Wait::parse).
        // Only its probes are browser actions; the wait itself is never dispatched.
        if executor_step["type"] == "wait" {
            continue;
        }
        if let Err(err) = dsl::validate_action_value(&executor_step) {
            return Err(anyhow!(
                "Step {} failed schema validation: {}",
                index + 1,
                err
            ));
        }
    }
    Ok(())
}

fn step_overrides_from_env() -> StepOverrides {
    StepOverrides {
        approval_mode: std::env::var("RZN_APPROVAL_MODE")
            .ok()
            .or_else(|| std::env::var("RZN_INTERVENTION_POLICY").ok())
            .and_then(|raw| rzn_runner::normalize_approval_mode(&raw))
            .map(str::to_string),
        continue_on_timeout: parse_env_bool("RZN_CONTINUE_ON_TIMEOUT")
            .or_else(|| parse_env_bool("RZN_APPROVAL_CONTINUE_ON_TIMEOUT")),
    }
}

pub(crate) fn parse_env_bool(name: &str) -> Option<bool> {
    let raw = std::env::var(name).ok()?;
    let normalized = raw.trim().to_ascii_lowercase();

    match normalized.as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

/// Forwards every event to the caller's sink and writes screenshot bytes under `dir`.
struct ArtifactSink<'a> {
    inner: &'a dyn RunEventSink,
    dir: Option<PathBuf>,
}

impl RunEventSink for ArtifactSink<'_> {
    fn on_session_open(&self, session_id: Option<&str>) {
        self.inner.on_session_open(session_id)
    }
    fn on_step_start(&self, idx: usize, total: usize, step_id: &str, step_type: &str) {
        self.inner.on_step_start(idx, total, step_id, step_type)
    }
    fn on_step_response(&self, step_id: &str, step_type: &str, response: &Value) {
        self.inner.on_step_response(step_id, step_type, response)
    }
    fn on_snapshot(&self, dom_hash: Option<&str>) {
        self.inner.on_snapshot(dom_hash)
    }
    fn on_session_close(&self) {
        self.inner.on_session_close()
    }
    fn on_stop(&self, step_id: &str, step_type: &str, reason: &str) {
        self.inner.on_stop(step_id, step_type, reason)
    }
    fn on_result(&self, run_result: &Value) {
        self.inner.on_result(run_result)
    }
    fn on_screenshot(&self, step_id: &str, format: &str, bytes: &[u8]) -> Result<String> {
        let dir = self
            .dir
            .as_deref()
            .ok_or_else(|| anyhow!("screenshot step {step_id}: no artifact directory"))?;
        write_screenshot(dir, step_id, format, bytes)
    }
}

fn write_screenshot(dir: &Path, step_id: &str, format: &str, bytes: &[u8]) -> Result<String> {
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let safe_step: String = step_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let path = dir.join(format!(
        "{safe_step}.{}",
        if format == "jpeg" { "jpg" } else { format }
    ));
    std::fs::write(&path, bytes).with_context(|| format!("write {}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct ShotTransport;

    #[async_trait::async_trait]
    impl StepTransport for ShotTransport {
        async fn call(&self, method: &str, _: Value, _: u64) -> Result<Value, TransportError> {
            Ok(match method {
                "browser.session_open" => json!({ "session_id": "s" }),
                "browser.execute_step" => json!({ "success": true, "result": {
                    "type": "screenshot", "data_url": "data:image/png;base64,iVBORw0KGgo="
                } }),
                _ => json!({ "ok": true }),
            })
        }
    }

    struct NoSink;
    impl RunEventSink for NoSink {}

    #[tokio::test]
    async fn persist_screenshot_writes_under_the_artifacts_dir() {
        let manifest = json!({
            "schema_version": "rzn.workflow_manifest", "id": "x/shot", "name": "Shot",
            "version": "1.0.0", "system": "x", "capability": "x.shot",
            "side_effects": [{ "class": "read_only" }], "runtime": { "actor": "supervisor" },
            "steps": [{ "id": "shot", "action": { "kind": "take_screenshot", "side_effects": ["read_only"] } }]
        });
        let workflow = rzn_runner::load_manifest_value(manifest, &HashMap::new(), "x/shot.json")
            .expect("manifest loads");
        let dir = std::env::temp_dir().join(format!("rzn-shot-{}", uuid::Uuid::new_v4()));
        let opts = RunOptions {
            run_id: "r".into(),
            workflow_hash: None,
            params: HashMap::new(),
            deadline: None,
            session: SessionSpec::default(),
            snapshot_mode: SnapshotMode::None,
            workflow_path: "x/shot.json".into(),
            artifacts_dir: Some(dir.clone()),
        };

        let result = execute_workflow(&ShotTransport, &NoSink, workflow, opts).await;

        let path = dir.join("shot.png");
        assert_eq!(result.artifacts[0].uri, path.to_string_lossy());
        assert_eq!(std::fs::read(&path).unwrap(), b"\x89PNG\r\n\x1a\n");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
