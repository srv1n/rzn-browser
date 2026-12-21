//! The JSON options at the JavaScript boundary, also exercised by native tests.

use crate::{
    normalize_approval_mode, RunOptions, SessionSpec, SnapshotMode, StepOverrides,
    DEFAULT_STEP_RPC_GRACE_MS,
};
use serde_json::Value;
use std::{collections::HashMap, time::Duration};

pub(super) fn run_options(
    options: &Value,
    params: HashMap<String, String>,
    default_run_id: impl FnOnce() -> String,
) -> RunOptions {
    let string = |field: &str| options[field].as_str().map(str::to_owned);
    let session = &options["session"];
    let session_string = |field: &str| session[field].as_str().map(str::to_owned);
    RunOptions {
        run_id: string("runId").unwrap_or_else(default_run_id),
        workflow_hash: string("workflowHash"),
        params,
        deadline: options["deadlineMs"].as_u64().map(Duration::from_millis),
        session: SessionSpec {
            tab_ref: session_string("tabRef"),
            retain_tab_on_close: session["retainTabOnClose"].as_bool().unwrap_or(false),
            origin: session_string("origin"),
            job_id: session_string("jobId"),
            ..SessionSpec::default()
        },
        snapshot_mode: match options["snapshotMode"].as_str() {
            Some("after_step") => SnapshotMode::AfterStep,
            Some("on_error") => SnapshotMode::OnError,
            _ => SnapshotMode::None,
        },
        workflow_path: string("source").unwrap_or_else(|| "<extension>".to_owned()),
        screenshots: options["screenshots"].as_bool().unwrap_or(false),
        step_rpc_grace_ms: options["stepRpcGraceMs"]
            .as_u64()
            .unwrap_or(DEFAULT_STEP_RPC_GRACE_MS),
        step_overrides: StepOverrides {
            approval_mode: options["approvalMode"]
                .as_str()
                .and_then(normalize_approval_mode)
                .map(str::to_owned),
            continue_on_timeout: options["continueOnTimeout"].as_bool(),
        },
    }
}
