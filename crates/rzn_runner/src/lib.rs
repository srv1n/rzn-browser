//! The workflow run loop shared by the CLI, the supervisor's fleet loop and the browser
//! extension (built for `wasm32-unknown-unknown`, see `wasm.rs`).
//!
//! It loads a canonical workflow manifest handed over as a value (param normalization and
//! injection, `expect_account`), runs the steps (transient retry, external-write guard,
//! per-step watchdog, run deadline, cancellation, `stop_workflow`), selects the output and
//! assembles the `RunResult`.
//!
//! It never prints, opens a file, reads the environment, starts a process or dials a socket:
//! steps go through [`StepTransport`], progress (and screenshot bytes) through
//! [`RunEventSink`], time through [`timer::Timer`], and environment-derived settings arrive
//! in [`RunOptions`]. File loading and CLI glue stay in `rzn-browser`.

pub mod failure;
pub mod health;
pub mod params;
pub mod timer;

mod base64;
mod expect_account;
mod listing;
mod timing;
#[cfg(target_arch = "wasm32")]
mod wasm;
#[cfg(any(target_arch = "wasm32", test))]
mod wasm_options;

pub use crate::listing::failure_page;

use crate::failure::{build_failure_context_for_platform, platform_family, WorkflowRunFailure};
use crate::params::{apply_parameters, inject_script_params};
use crate::timer::Timer;
use anyhow::{anyhow, Context, Result};
use futures_util::future::{select, Either};
use rzn_contracts::workflow::{
    validate_manifest_value, DebugBundle, OutputContract, ParamDef, ParamKind, RunError, RunResult,
    RunStatus, WorkflowManifest, WorkflowStep, RUN_RESULT_CONTRACT,
};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fmt;
use std::path::Path;
use std::time::Duration;

const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 30000;
pub const DEFAULT_STEP_RPC_GRACE_MS: u64 = 5000;
/// A short bridge-recovery window is useful after an extension restart, but a
/// deadline-sized retry loop turns an upstream throttle into request hammering.
const MAX_TRANSIENT_STEP_RETRIES: usize = 2;
const TRANSIENT_STEP_RETRY_DELAY_MS: u64 = 350;

// ---------------------------------------------------------------------------
// Public run-loop surface (implemented by the CLI and the fleet loop).
// ---------------------------------------------------------------------------

/// Error surfaced by a [`StepTransport`] call.
///
/// `Timeout` is the client-side watchdog firing (the request never returned
/// within its budget); `Call` wraps an underlying RPC/transport failure.
#[derive(Debug)]
pub enum TransportError {
    Timeout,
    Call(anyhow::Error),
}

impl TransportError {
    pub fn into_anyhow(self) -> anyhow::Error {
        match self {
            TransportError::Timeout => anyhow!("transport call timed out"),
            TransportError::Call(err) => err,
        }
    }
}

impl std::fmt::Display for TransportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TransportError::Timeout => f.write_str("transport call timed out"),
            TransportError::Call(err) => write!(f, "{}", err),
        }
    }
}

impl std::error::Error for TransportError {}

/// How the runner talks to the browser session layer.
///
/// `timeout_ms` is a client-side watchdog on the whole call; `0` means "no
/// watchdog, await directly" (used for session open and snapshots). The runner
/// separately bounds session close so cleanup cannot hold the run forever.
/// Natively the call future is `Send` (the supervisor spawns runs); in the browser it holds
/// JS promises and is not.
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
pub trait StepTransport: Send + Sync {
    fn cancelled(&self) -> bool {
        false
    }

    async fn call(
        &self,
        method: &str,
        params: Value,
        timeout_ms: u64,
    ) -> Result<Value, TransportError>;
}

/// Progress sink so the runner never prints directly.
///
/// Every method carries the raw data the CLI needs to reproduce its exact
/// stdout lines; all methods default to no-ops so an in-process / headless
/// caller (e.g. the fleet loop) can implement only what it cares about.
pub trait RunEventSink: Send + Sync {
    /// Session opened; `session_id` is `None` when the layer returned none.
    fn on_session_open(&self, _session_id: Option<&str>) {}
    /// A step is about to run (`idx` is zero-based, `total` is the step count).
    fn on_step_start(&self, _idx: usize, _total: usize, _step_id: &str, _step_type: &str) {}
    /// A step produced a (final) response — success or the failing response.
    fn on_step_response(&self, _step_id: &str, _step_type: &str, _response: &Value) {}
    /// A best-effort snapshot completed; `dom_hash` is `None` when unavailable.
    fn on_snapshot(&self, _dom_hash: Option<&str>) {}
    /// Best-effort browser session cleanup is about to run.
    fn on_session_close(&self) {}
    /// A step requested the workflow halt early.
    fn on_stop(&self, _step_id: &str, _step_type: &str, _reason: &str) {}
    /// The assembled run result value (what the CLI pretty-prints).
    fn on_result(&self, _run_result: &Value) {}
    /// A `take_screenshot` image when [`RunOptions::screenshots`] is set: the caller decides
    /// where the bytes go and returns the URI the result lists for them.
    fn on_screenshot(&self, step_id: &str, _format: &str, _bytes: &[u8]) -> Result<String> {
        Err(anyhow!(
            "screenshot step {step_id}: this caller keeps no screenshots"
        ))
    }
}

/// Session target for the run (browser routing + existing-session reqs).
#[derive(Debug, Clone, Default)]
pub struct SessionSpec {
    pub browser_target: Option<Value>,
    /// Exact browser tab to reuse for this run, scoped by browser instance.
    pub tab_ref: Option<String>,
    /// Release session ownership without closing the dedicated tab.
    pub retain_tab_on_close: bool,
    /// Optional run lifecycle metadata forwarded to the browser session layer.
    /// Absent metadata preserves the local-session protocol.
    pub origin: Option<String>,
    pub job_id: Option<String>,
}

/// Options for a single [`execute_workflow`] invocation.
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
    /// Hand `take_screenshot` images to [`RunEventSink::on_screenshot`] and list them as
    /// artifacts. Off, the image stays in the step's output (the fleet loop keeps no files).
    pub screenshots: bool,
    /// Extra time the step call gets beyond the step's own timeout (CLI env
    /// `RZN_SUPERVISOR_STEP_RPC_GRACE_MS`, default [`DEFAULT_STEP_RPC_GRACE_MS`]).
    pub step_rpc_grace_ms: u64,
    pub step_overrides: StepOverrides,
}

/// Settings applied to `request_user_intervention` steps (CLI env `RZN_APPROVAL_MODE` /
/// `RZN_INTERVENTION_POLICY` and `RZN_CONTINUE_ON_TIMEOUT`).
#[derive(Debug, Clone, Default)]
pub struct StepOverrides {
    /// One of `ask_user`, `notify`, `auto_continue`, `noop` ([`normalize_approval_mode`]).
    pub approval_mode: Option<String>,
    pub continue_on_timeout: Option<bool>,
}

#[derive(Debug)]
struct RunDeadlineExceeded;

impl fmt::Display for RunDeadlineExceeded {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("execution deadline exceeded")
    }
}

impl std::error::Error for RunDeadlineExceeded {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotMode {
    None,
    AfterStep,
    OnError,
}

/// Run a fully-loaded workflow to completion and return a typed `RunResult`.
///
/// This is the contract entry point for both the CLI (via [`run_workflow`],
/// below, which preserves the CLI's richer `Result<Option<Value>>` behavior)
/// and the fleet loop. Progress is reported through `sink`; steps are driven
/// through `transport`.
pub async fn execute_workflow(
    transport: &dyn StepTransport,
    sink: &dyn RunEventSink,
    timer: &dyn Timer,
    workflow: LoadedWorkflow,
    opts: RunOptions,
) -> RunResult {
    execute_workflow_with_platform(transport, sink, timer, workflow, opts, None).await
}

async fn execute_workflow_with_platform(
    transport: &dyn StepTransport,
    sink: &dyn RunEventSink,
    timer: &dyn Timer,
    workflow: LoadedWorkflow,
    opts: RunOptions,
    host_platform: Option<&str>,
) -> RunResult {
    let workflow_id = workflow
        .runtime_context
        .as_ref()
        .map(|context| context.workflow_id.clone())
        .unwrap_or_else(|| "rzn.workflow".to_string());

    let mut snapshots = Vec::new();
    let platform = host_platform.unwrap_or(platform_family());
    match run_workflow_inner(
        transport,
        sink,
        timer,
        &workflow,
        &opts,
        platform,
        Some(&mut snapshots),
    )
    .await
    {
        Ok(Some(value)) => run_result_from_output_value(value, &opts.run_id, &workflow_id),
        Ok(None) => run_result_shell(RunStatus::Succeeded, None, &opts.run_id, &workflow_id, None),
        Err(err) => {
            let wait_code = err
                .downcast_ref::<timing::WaitFailure>()
                .map(|error| error.0);
            let timed_out =
                err.is::<RunDeadlineExceeded>() || wait_code == Some("readiness_timeout");
            let cancelled = transport.cancelled();
            let mut result = run_result_shell(
                if timed_out {
                    RunStatus::TimedOut
                } else if cancelled {
                    RunStatus::Cancelled
                } else {
                    RunStatus::Failed
                },
                (!cancelled)
                    .then(|| failure_page(&workflow, &err))
                    .flatten(),
                &opts.run_id,
                &workflow_id,
                Some(RunError {
                    code: typed_error_code(&err)
                        .or_else(|| wait_code.map(str::to_owned))
                        .unwrap_or_else(|| {
                            if timed_out {
                                "execution_deadline_exceeded".to_string()
                            } else if cancelled {
                                "run_cancelled".to_string()
                            } else {
                                "step_failed".to_string()
                            }
                        }),
                    message: err.to_string(),
                    step_id: None,
                    retry_hint: None,
                }),
            );
            if result.status == RunStatus::Failed {
                enrich_failure_result(
                    &mut result,
                    &err,
                    opts.workflow_hash.as_deref().unwrap_or(""),
                );
                if let (Some(_), Some(failure)) =
                    (host_platform, err.downcast_ref::<WorkflowRunFailure>())
                {
                    add_debug_field(
                        &mut result,
                        "platform",
                        json!(failure.report_context.platform),
                    );
                }
            }
            if !snapshots.is_empty() {
                add_debug_field(&mut result, "snapshots", Value::Array(snapshots));
            }
            result
        }
    }
}

/// The stable code a failed run carries: the browser's own, or how its listing stopped.
pub fn typed_error_code(error: &anyhow::Error) -> Option<String> {
    if let Some(stop) = error.downcast_ref::<listing::ListingStop>() {
        return Some(stop.code().to_string());
    }
    error
        .downcast_ref::<WorkflowRunFailure>()
        .and_then(|failure| failure.error_code.clone())
}

fn add_debug_field(result: &mut RunResult, field: &str, value: Value) {
    let debug = result.debug.get_or_insert_with(|| DebugBundle {
        trace_id: None,
        events: Vec::new(),
        raw: None,
    });
    let raw = debug.raw.take();
    let mut map = match raw {
        Some(Value::Object(map)) => map,
        Some(other) => Map::from_iter([("previous".to_owned(), other)]),
        None => Map::new(),
    };
    map.insert(field.to_owned(), value);
    debug.raw = Some(Value::Object(map));
}

pub fn run_result_from_output_value(value: Value, run_id: &str, workflow_id: &str) -> RunResult {
    if let Ok(result) = serde_json::from_value::<RunResult>(value.clone()) {
        return result;
    }
    run_result_shell(RunStatus::Succeeded, Some(value), run_id, workflow_id, None)
}

pub fn run_result_shell(
    status: RunStatus,
    output: Option<Value>,
    run_id: &str,
    workflow_id: &str,
    error: Option<RunError>,
) -> RunResult {
    RunResult {
        version: RUN_RESULT_CONTRACT.to_string(),
        run_id: run_id.to_string(),
        workflow_id: workflow_id.to_string(),
        status,
        output,
        artifacts: Vec::new(),
        warnings: Vec::new(),
        steps: Vec::new(),
        debug: None,
        error,
        failure_summary: None,
    }
}

pub fn enrich_failure_result(result: &mut RunResult, error: &anyhow::Error, workflow_hash: &str) {
    if let Some(summary) = expect_account::failure_summary(error, workflow_hash) {
        result.failure_summary = Some(summary);
        return;
    }
    if let Some(stop) = error.downcast_ref::<listing::ListingStop>() {
        result.failure_summary = Some(stop.failure_summary(workflow_hash));
        return;
    }
    let Some(failure) = error.downcast_ref::<WorkflowRunFailure>() else {
        return;
    };
    result.failure_summary = Some(crate::health::failure_summary(
        workflow_hash,
        Some(failure.failing_step_index),
        "step_failed",
        &failure.classification_message,
    ));
    if let Some(capture) = failure.failure_capture.clone() {
        result.debug = Some(DebugBundle {
            trace_id: None,
            events: Vec::new(),
            raw: Some(capture),
        });
    }
}

/// The shared step loop. Returns the CLI's historical `Result<Option<Value>>`:
/// `Ok(Some(run_result_value))` / `Ok(None)` on success, `Err(WorkflowRunFailure)`
/// on step failure, and a plain `Err` on transport, cancellation, or deadline
/// failure. Session open/close happens here so a single call is self-contained.
pub async fn run_workflow(
    transport: &dyn StepTransport,
    sink: &dyn RunEventSink,
    timer: &dyn Timer,
    workflow: &LoadedWorkflow,
    opts: &RunOptions,
) -> Result<Option<Value>> {
    run_workflow_inner(
        transport,
        sink,
        timer,
        workflow,
        opts,
        platform_family(),
        None,
    )
    .await
}

async fn run_workflow_inner(
    transport: &dyn StepTransport,
    sink: &dyn RunEventSink,
    timer: &dyn Timer,
    workflow: &LoadedWorkflow,
    opts: &RunOptions,
    platform: &str,
    mut after_step_snapshots: Option<&mut Vec<Value>>,
) -> Result<Option<Value>> {
    let mut session_id: Option<String> = None;
    let mut final_payload: Option<Value> = None;
    let mut step_outputs: HashMap<String, Value> = HashMap::new();
    let local_selector = workflow
        .runtime_context
        .as_ref()
        .filter(|_| opts.session.origin.as_deref() == Some("local"))
        .and_then(|context| context.output_selector_step_id.as_deref())
        .map(str::trim);
    let mut screenshots: Vec<Value> = Vec::new();
    let mut stopped_page: Option<Value> = None;
    let run_deadline = opts.deadline.map(|limit| {
        timer
            .now_ms()
            .saturating_add(limit.as_millis().min(u64::MAX as u128) as u64)
    });
    let guard = timing::Guard {
        timer,
        transport,
        run_deadline,
    };

    let run = async {
        guard.check()?;
        let session_resp = transport
            .call("browser.session_open", session_open_payload(opts), 0)
            .await
            .map_err(TransportError::into_anyhow)?;
        session_id = extract_session_id(&session_resp);
        sink.on_session_open(session_id.as_deref());

        for (idx, step) in workflow.steps.iter().enumerate() {
            guard.check()?;
            let step_id = step.id();
            let step_type = step.step_type();
            let executor_step = step.executor_step();

            sink.on_step_start(idx, workflow.steps.len(), step_id, &step_type);

            let timeout_ms = step.timeout_ms();
            let rpc_grace_ms = opts.step_rpc_grace_ms;
            let rpc_timeout_ms = timeout_ms.saturating_add(rpc_grace_ms).max(timeout_ms);

            if should_handle_step_locally(&step_type) {
                guard.pause(timeout_ms).await?;
                let response = json!({ "ok": true, "success": true, "waited_ms": timeout_ms });
                sink.on_step_response(step_id, &step_type, &response);
                continue;
            }

            let payload = step_execution_payload(
                session_id.as_deref(),
                &executor_step,
                workflow.prefer_current_tab,
                workflow.runtime_context.as_ref(),
                &opts.step_overrides,
            );
            let payload = with_browser_target(payload, opts.session.browser_target.as_ref());
            let payload = with_tab_ref(payload, opts.session.tab_ref.as_deref());
            if step_type == "wait" {
                let RuntimeStep::Manifest { step, .. } = step;
                let spec = timing::Wait::parse(step)?;
                let response = guard.wait(spec, payload, timeout_ms).await;
                match response {
                    Ok(timing) => {
                        sink.on_step_response(
                            step_id,
                            &step_type,
                            &json!({"success":true,"result":timing}),
                        );
                        // Only an explicit output selector should choose timing metadata.
                        step_outputs.insert(step_id.to_owned(), timing);
                    }
                    Err(err) => {
                        sink.on_step_response(
                            step_id,
                            &step_type,
                            &json!({"success":false,"error_msg":err.to_string()}),
                        );
                        return Err(err);
                    }
                }
                continue;
            }
            // A step that performs an external write may have already applied its
            // side effect (e.g. posted a comment) even when the transport times out
            // before the response comes back. Retrying such a step risks a duplicate
            // write, so these fail fast instead of looping on transient errors.
            let step_writes_externally = step_has_external_write(&executor_step);
            // Hard per-step watchdog. Bounds the CLI's wall-clock wait to the step's
            // own timeout budget so a single hung step cannot hold the single-instance
            // browser queue open for the supervisor's global 10-minute ceiling.
            let step_watchdog_ms = rpc_timeout_ms.saturating_add(rpc_grace_ms);
            let deadline = timer.now_ms().saturating_add(rpc_timeout_ms);
            let mut transient_retries = 0usize;
            let stop_reason: Option<String>;
            loop {
                guard.check()?;
                let response = match transport
                    .call(
                        "browser.execute_step",
                        with_timeout(payload.clone(), rpc_timeout_ms),
                        step_watchdog_ms,
                    )
                    .await
                {
                    Ok(response) => response,
                    Err(TransportError::Timeout) => {
                        let failure_capture = if opts.snapshot_mode == SnapshotMode::OnError {
                            take_snapshot(
                                transport,
                                sink,
                                session_id.as_deref(),
                                opts.session.tab_ref.as_deref(),
                            )
                            .await
                            .ok()
                            .and_then(|snapshot| bounded_failure_capture(&snapshot))
                        } else {
                            None
                        };
                        let error = format!(
                            "per-step watchdog fired after {}ms; supervisor.execute_step did not return",
                            step_watchdog_ms
                        );
                        let report_context = build_failure_context_for_platform(
                            &workflow.report_workflow,
                            Path::new(&opts.workflow_path),
                            &executor_step,
                            idx,
                            &error,
                            platform,
                        );
                        return Err(anyhow!(WorkflowRunFailure {
                            error_code: None,
                            retry_after_s: None,
                            classification_message: format!(
                                "step {} ({}) timed out after {}ms",
                                step_id, step_type, step_watchdog_ms
                            ),
                            message: format!(
                                "step {} ({}) timed out after {}ms",
                                step_id, step_type, step_watchdog_ms
                            ),
                            report_context,
                            failing_step_index: idx,
                            failure_capture,
                        }));
                    }
                    Err(TransportError::Call(err)) => {
                        let error = err.to_string();
                        let report_context = build_failure_context_for_platform(
                            &workflow.report_workflow,
                            Path::new(&opts.workflow_path),
                            &executor_step,
                            idx,
                            &error,
                            platform,
                        );
                        return Err(anyhow!(WorkflowRunFailure {
                            error_code: None,
                            retry_after_s: None,
                            message: error.clone(),
                            report_context,
                            failing_step_index: idx,
                            failure_capture: None,
                            classification_message: error,
                        }));
                    }
                };
                guard.check()?;
                let success = response_success(&response);

                if success {
                    sink.on_step_response(step_id, &step_type, &response);
                    match opts.screenshots {
                        // The image is an artifact, not step output: keep the
                        // base64 payload out of the selected/fallback output.
                        true if step_type == "take_screenshot" => {
                            screenshots.push(hand_over_screenshot(sink, step_id, &response)?)
                        }
                        _ if local_selector == Some(step_id)
                            && response["resolved_browser_target"].is_object()
                            && response["result"].is_object()
                            && !is_run_result(&response["run_result"]) =>
                        {
                            step_outputs
                                .insert(step_id.to_owned(), local_selector_output(&response));
                        }
                        _ => record_step_output(
                            step_id,
                            &response,
                            &mut step_outputs,
                            &mut final_payload,
                        ),
                    }
                    stop_reason = response_stop_reason(&response);
                    if workflow.is_listing() {
                        stopped_page = stop_reason
                            .as_deref()
                            .and_then(|reason| listing::stopped_page(&response, reason));
                    }
                    break;
                }

                let err_str = response_error_message(&response).unwrap_or("");
                let error_code = response_error_code(&response);
                let transient = is_transient_step_error(err_str)
                    || (err_str.starts_with("EXEC_CONTEXT_DESTROYED")
                        && step_only_reads(&executor_step));
                if transient
                    && !is_rate_limited_step_error(err_str, error_code)
                    && !step_writes_externally
                    && transient_retries < MAX_TRANSIENT_STEP_RETRIES
                    && timer.now_ms() < deadline
                {
                    transient_retries += 1;
                    timer
                        .sleep(Duration::from_millis(TRANSIENT_STEP_RETRY_DELAY_MS))
                        .await;
                    continue;
                }

                sink.on_step_response(step_id, &step_type, &response);
                record_step_output(step_id, &response, &mut step_outputs, &mut final_payload);

                let failure_capture = if opts.snapshot_mode == SnapshotMode::OnError {
                    take_snapshot(
                        transport,
                        sink,
                        session_id.as_deref(),
                        opts.session.tab_ref.as_deref(),
                    )
                    .await
                    .ok()
                    .and_then(|snapshot| bounded_failure_capture(&snapshot))
                } else {
                    None
                };
                let error = response_error_message(&response).unwrap_or("unknown failure");
                let error_code = response_error_code(&response).map(str::to_string);
                let report_context = build_failure_context_for_platform(
                    &workflow.report_workflow,
                    Path::new(&opts.workflow_path),
                    &executor_step,
                    idx,
                    error,
                    platform,
                );
                return Err(anyhow!(WorkflowRunFailure {
                    message: format!("step {} ({}) failed", step_id, step_type),
                    error_code: error_code.clone(),
                    retry_after_s: listing::retry_after_s(&response),
                    report_context,
                    failing_step_index: idx,
                    failure_capture,
                    // The step kind rides along so the class can tell a wait for an element
                    // that ran out of time (a missing selector) from a slow site.
                    classification_message: error_code
                        .map(|code| format!("{}: {} ({})", code, error, step_type))
                        .unwrap_or_else(|| format!("{} ({})", error, step_type)),
                }));
            }

            if opts.snapshot_mode == SnapshotMode::AfterStep {
                let snapshot = take_snapshot(
                    transport,
                    sink,
                    session_id.as_deref(),
                    opts.session.tab_ref.as_deref(),
                )
                .await;
                if let (Some(snapshots), Ok(snapshot)) = (&mut after_step_snapshots, snapshot) {
                    if let Some(capture) = after_step_capture(step_id, &snapshot) {
                        snapshots.push(capture);
                    }
                }
            }

            if let Some(check) = workflow.account_check.as_ref() {
                check.verify_after(idx, &step_outputs)?;
            }

            if let Some(reason) = stop_reason {
                sink.on_stop(step_id, &step_type, &reason);
                break;
            }
        }

        guard.check()?;
        let mut output = stopped_page.take().or_else(|| {
            selected_or_fallback_output(
                workflow.runtime_context.as_ref(),
                &step_outputs,
                final_payload.take(),
            )
        });
        if let Some(output) = output.as_mut() {
            listing::settle(workflow, output)?;
        }
        final_payload = attach_screenshots(output, &screenshots).map(|payload| {
            build_cli_run_result(
                workflow.runtime_context.as_ref(),
                &opts.run_id,
                payload,
                &screenshots,
            )
        });
        if let Some(snapshots) = &mut after_step_snapshots {
            if !snapshots.is_empty() {
                let workflow_id = workflow
                    .runtime_context
                    .as_ref()
                    .map_or("rzn.workflow", |context| context.workflow_id.as_str());
                let mut result = match final_payload.take() {
                    Some(value) => run_result_from_output_value(value, &opts.run_id, workflow_id),
                    None => run_result_shell(
                        RunStatus::Succeeded,
                        None,
                        &opts.run_id,
                        workflow_id,
                        None,
                    ),
                };
                add_debug_field(
                    &mut result,
                    "snapshots",
                    Value::Array(std::mem::take(*snapshots)),
                );
                final_payload = Some(serde_json::to_value(result)?);
            }
        }
        if let Some(run_result) = final_payload.as_ref() {
            sink.on_result(run_result);
        }

        Ok(())
    };
    // Cancellation is polled first, then the run, then its deadline (the order the
    // previous `tokio::select!` biased on).
    let result: Result<()> = {
        let body = std::pin::pin!(async {
            match opts.deadline {
                Some(deadline) => timer::timeout(timer, deadline, run)
                    .await
                    .unwrap_or_else(|| Err(anyhow!(RunDeadlineExceeded))),
                None => run.await,
            }
        });
        let cancel = std::pin::pin!(wait_for_cancellation(timer, transport));
        match select(cancel, body).await {
            Either::Left(_) => Err(anyhow!("run cancelled")),
            Either::Right((result, _)) => result,
        }
    };
    let result = match workflow.account_check.as_ref() {
        Some(check) => result.map_err(|err| check.map_failure(err)),
        None => result,
    };

    if session_id.is_some() {
        sink.on_session_close();
        let mut close_payload = with_tab_ref(
            with_session(session_id.as_deref(), json!({})),
            opts.session.tab_ref.as_deref(),
        );
        if opts.session.origin.as_deref() == Some("fleet") {
            close_payload["outcome"] = Value::String(
                if result.is_ok() {
                    "succeeded"
                } else {
                    "failed"
                }
                .to_string(),
            );
        }
        if opts.session.retain_tab_on_close {
            close_payload["keep_tab"] = Value::Bool(true);
        }
        let _ = timer::timeout(
            timer,
            Duration::from_secs(5),
            transport.call("browser.session_close", close_payload, 5_000),
        )
        .await;
    }
    result.map(|_| final_payload)
}

async fn wait_for_cancellation(timer: &dyn Timer, transport: &dyn StepTransport) {
    while !transport.cancelled() {
        timer.sleep(Duration::from_millis(50)).await;
    }
}

fn session_open_payload(opts: &RunOptions) -> Value {
    let mut payload = with_browser_target(json!({}), opts.session.browser_target.as_ref());
    payload = with_tab_ref(payload, opts.session.tab_ref.as_deref());
    let Some(origin) = opts.session.origin.as_deref() else {
        return payload;
    };
    payload["origin"] = Value::String(origin.to_string());
    payload["run_id"] = Value::String(opts.run_id.clone());
    if let Some(job_id) = opts.session.job_id.as_deref() {
        payload["job_id"] = Value::String(job_id.to_string());
    }
    payload
}

fn with_tab_ref(mut payload: Value, tab_ref: Option<&str>) -> Value {
    if let Some(tab_ref) = tab_ref.map(str::trim).filter(|value| !value.is_empty()) {
        if let Value::Object(map) = &mut payload {
            map.insert("tab_ref".to_string(), Value::String(tab_ref.to_string()));
        }
    }
    payload
}

async fn take_snapshot(
    transport: &dyn StepTransport,
    sink: &dyn RunEventSink,
    session_id: Option<&str>,
    tab_ref: Option<&str>,
) -> Result<Value> {
    let response = transport
        .call(
            "browser.snapshot",
            with_tab_ref(with_session(session_id, json!({})), tab_ref),
            5_000,
        )
        .await
        .map_err(TransportError::into_anyhow)?;
    let hash = response
        .get("dom_hash")
        .and_then(|value| value.as_str())
        .map(|s| s.to_string())
        .or_else(|| {
            response
                .pointer("/result/dom_hash")
                .and_then(|value| value.as_str())
                .map(|s| s.to_string())
        });
    sink.on_snapshot(hash.as_deref());
    Ok(response)
}

fn after_step_capture(step_id: &str, snapshot: &Value) -> Option<Value> {
    if !response_success(snapshot) {
        return None;
    }
    let mut capture = bounded_snapshot_capture(snapshot, false);
    if let Some(hash) = find_string_field(snapshot, "dom_hash") {
        capture.insert("dom_hash".into(), json!(truncate_utf8(hash, 128)));
    }
    if capture.is_empty() {
        return None;
    }
    capture.insert("step_id".into(), json!(step_id));
    Some(Value::Object(capture))
}

fn bounded_failure_capture(snapshot: &Value) -> Option<Value> {
    let capture = bounded_snapshot_capture(snapshot, true);
    (!capture.is_empty()).then_some(Value::Object(capture))
}

fn bounded_snapshot_capture(snapshot: &Value, include_screenshot: bool) -> Map<String, Value> {
    const MAX_DOM_BYTES: usize = 4 * 1024;
    const MAX_SCREENSHOT_BYTES: usize = 2 * 1024 * 1024;

    let mut capture = Map::new();
    if let Some(screenshot) = include_screenshot
        .then(|| find_string_field(snapshot, "screenshot_b64"))
        .flatten()
    {
        capture.insert(
            "screenshot_b64".into(),
            Value::String(truncate_utf8(screenshot, MAX_SCREENSHOT_BYTES)),
        );
    }
    if let Some(excerpt) = find_string_field(snapshot, "dom_excerpt") {
        capture.insert(
            "dom_excerpt".into(),
            Value::String(truncate_utf8(excerpt, MAX_DOM_BYTES)),
        );
    } else if let Some(dom_snapshot) = find_field(snapshot, "dom_snapshot") {
        if let Ok(serialized) = serde_json::to_string(dom_snapshot) {
            capture.insert(
                "dom_excerpt".into(),
                Value::String(truncate_utf8(&serialized, MAX_DOM_BYTES)),
            );
        }
    }
    capture
}

fn find_field<'a>(value: &'a Value, name: &str) -> Option<&'a Value> {
    match value {
        Value::Object(map) => map
            .get(name)
            .or_else(|| map.values().find_map(|value| find_field(value, name))),
        Value::Array(values) => values.iter().find_map(|value| find_field(value, name)),
        _ => None,
    }
}

fn find_string_field<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    find_field(value, name).and_then(Value::as_str)
}

fn truncate_utf8(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let mut end = max_bytes;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_string()
}

// ---------------------------------------------------------------------------
// Workflow model + loading.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct WorkflowRuntimeContext {
    pub workflow_id: String,
    workflow_version: String,
    system: String,
    capability: String,
    declared_side_effects: Vec<String>,
    enforce_side_effects: bool,
    /// `result.contract` is an item or a page of them.
    pub(crate) is_item: bool,
    /// `result.contract` is `rzn.items/v2`.
    pub(crate) is_listing: bool,
    /// The cursor this run was asked to continue from.
    pub(crate) request_cursor: Option<String>,
    output_selector_step_id: Option<String>,
    output_selector_path: Option<String>,
}

#[derive(Debug, Clone)]
pub struct LoadedWorkflow {
    pub report_workflow: Value,
    pub steps: Vec<RuntimeStep>,
    pub prefer_current_tab: bool,
    pub runtime_context: Option<WorkflowRuntimeContext>,
    /// Set when the run carries `expect_account`: its whoami steps lead `steps`.
    pub(crate) account_check: Option<expect_account::AccountCheck>,
}

impl LoadedWorkflow {
    /// The run returns a page of items (`result.contract: rzn.items/v2`).
    pub fn is_listing(&self) -> bool {
        self.runtime_context
            .as_ref()
            .is_some_and(|context| context.is_listing)
    }
}

#[derive(Debug, Clone)]
pub enum RuntimeStep {
    Manifest {
        step: WorkflowStep,
        params: HashMap<String, String>,
    },
}

impl RuntimeStep {
    pub fn id(&self) -> &str {
        match self {
            Self::Manifest { step, .. } => step.id.as_str(),
        }
    }

    pub fn step_type(&self) -> String {
        match self {
            Self::Manifest { step, .. } => step
                .action
                .kind
                .engine_step_type()
                .or(step.action.custom_kind.as_deref())
                .unwrap_or("custom")
                .to_string(),
        }
    }

    pub fn timeout_ms(&self) -> u64 {
        match self {
            Self::Manifest { step, .. } => {
                step.timeout_ms.unwrap_or(DEFAULT_REQUEST_TIMEOUT_MS).max(1)
            }
        }
    }

    pub fn executor_step(&self) -> Value {
        match self {
            Self::Manifest { step, params } => {
                let mut step = manifest_step_to_executor_step(step);
                inject_script_params(&mut step, params);
                step
            }
        }
    }
}

fn should_handle_step_locally(step_type: &str) -> bool {
    step_type == "wait_for_timeout"
}

/// True when the executor step declares an `external_write` side effect, either
/// at the top level on canonical manifest steps.
fn step_has_external_write(step: &Value) -> bool {
    let contains_external_write = |value: Option<&Value>| {
        value
            .and_then(Value::as_array)
            .map(|classes| {
                classes
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|class| class.eq_ignore_ascii_case("external_write"))
            })
            .unwrap_or(false)
    };
    contains_external_write(step.get("side_effects"))
}

/// A script that only reads may run again when its page was replaced under it: the new page (a
/// sign-in page, say) is then what it reports.
fn step_only_reads(step: &Value) -> bool {
    step.get("side_effects")
        .and_then(Value::as_array)
        .is_some_and(|effects| {
            !effects.is_empty()
                && effects.iter().all(|effect| {
                    let class = effect.get("class").unwrap_or(effect);
                    class.as_str() == Some("read_only")
                })
        })
}

fn is_transient_step_error(err_str: &str) -> bool {
    let lower = err_str.to_ascii_lowercase();
    lower.contains("receiving end does not exist")
        || lower.contains("could not establish connection")
        || lower.contains("native host timeout")
        || lower.contains("extension timeout")
        || lower.contains("native_host_disconnected")
        || lower.contains("native host disconnected")
        || lower.contains("native-host bridge response channel closed")
        || lower.contains("native-host extension bridge timeout")
        || lower.contains("broker_watchdog_timeout")
}

/// Rate limits must be surfaced to the caller immediately. Retrying them in the
/// generic bridge-recovery loop only extends the cooldown and multiplies load.
fn is_rate_limited_step_error(err_str: &str, error_code: Option<&str>) -> bool {
    let contains_rate_limit = |value: &str| {
        let lower = value.to_ascii_lowercase();
        lower.contains("429")
            || lower.contains("rate limit")
            || lower.contains("rate-limit")
            || lower.contains("rate_limit")
            || lower.contains("ratelimit")
            || lower.contains("too many requests")
    };
    contains_rate_limit(err_str) || error_code.is_some_and(contains_rate_limit)
}

/// Parse a canonical workflow manifest (already read and parsed by the caller) into a
/// [`LoadedWorkflow`] ready for [`execute_workflow`]. `source` names the manifest in errors
/// and failure reports: the file path for the CLI, `<cloud-request>` or a catalog id elsewhere.
pub fn load_manifest_value(
    value: Value,
    params: &HashMap<String, String>,
    source: &str,
) -> Result<LoadedWorkflow> {
    let manifest = validate_manifest_value(&value).map_err(|issues| {
        anyhow!(
            "Invalid workflow manifest: {}",
            format_contract_issues(issues)
        )
    })?;
    load_manifest_workflow_for_run(Path::new(source), value, manifest, params)
}

pub fn load_workflow_value_for_run(
    value: Value,
    params: &HashMap<String, String>,
) -> Result<LoadedWorkflow> {
    load_manifest_value(value, params, "<cloud-request>")
}

fn load_manifest_workflow_for_run(
    manifest_path: &Path,
    manifest_value: Value,
    manifest: WorkflowManifest,
    params: &HashMap<String, String>,
) -> Result<LoadedWorkflow> {
    let normalized_params = normalize_manifest_params(&manifest, params)?;
    let mut runtime_context = runtime_context_from_manifest(manifest.clone());
    runtime_context.request_cursor = normalized_params
        .get(listing::CURSOR_PARAM)
        .filter(|cursor| !cursor.is_empty())
        .cloned();
    let runtime_context = Some(runtime_context);

    if manifest.steps.is_empty() {
        return Err(anyhow!(
            "Workflow manifest {} must declare at least one step",
            manifest_path.display()
        ));
    }

    let executable_value = apply_parameters(manifest_value, &normalized_params);
    let executable_manifest = validate_manifest_value(&executable_value).map_err(|issues| {
        anyhow!(
            "Invalid manifest after parameter substitution: {:?}",
            issues
        )
    })?;
    // Reject invalid duration and readiness data before *any* earlier step can act.
    for step in &executable_manifest.steps {
        if step.action.kind == rzn_contracts::workflow::WorkflowActionKind::Wait {
            timing::Wait::parse(step).with_context(|| format!("invalid wait step {}", step.id))?;
        }
    }
    let mut steps = executable_manifest
        .steps
        .iter()
        .cloned()
        .map(|step| RuntimeStep::Manifest {
            step,
            params: normalized_params.clone(),
        })
        .collect::<Vec<_>>();
    let account_check =
        expect_account::plan(&executable_manifest.system, &normalized_params, &mut steps)?;

    Ok(LoadedWorkflow {
        report_workflow: executable_value,
        steps,
        prefer_current_tab: executable_manifest.runtime.requires_existing_session,
        runtime_context,
        account_check,
    })
}

fn normalize_manifest_params(
    manifest: &WorkflowManifest,
    params: &HashMap<String, String>,
) -> Result<HashMap<String, String>> {
    let mut input = Map::new();
    for (key, value) in params {
        let value = match manifest.params.properties.get(key) {
            Some(def) => cli_manifest_param_value(key, def, value)?,
            None => Value::String(value.clone()),
        };
        input.insert(key.clone(), value);
    }
    let normalized = manifest
        .params
        .normalize(&Value::Object(input))
        .map_err(|issues| {
            let messages = issues
                .into_iter()
                .map(|issue| {
                    if issue.field.is_empty() {
                        issue.message
                    } else {
                        format!("{}: {}", issue.field, issue.message)
                    }
                })
                .collect::<Vec<_>>();
            anyhow!("Invalid workflow parameters: {}", messages.join(", "))
        })?;

    Ok(normalized
        .into_iter()
        .map(|(key, value)| {
            let text = match value {
                Value::String(value) => value,
                other => other.to_string(),
            };
            (key, text)
        })
        .collect())
}

fn cli_manifest_param_value(field: &str, def: &ParamDef, raw: &str) -> Result<Value> {
    match def.kind {
        ParamKind::Array => cli_manifest_array_param_value(field, raw),
        ParamKind::Object => cli_manifest_object_param_value(field, raw),
        _ => Ok(Value::String(raw.to_string())),
    }
}

fn cli_manifest_array_param_value(field: &str, raw: &str) -> Result<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Value::Array(Vec::new()));
    }

    if trimmed.starts_with('[') {
        let parsed: Value = serde_json::from_str(trimmed)
            .with_context(|| format!("{field}: invalid JSON array parameter"))?;
        if parsed.is_array() {
            return Ok(parsed);
        }
        return Err(anyhow!("{field}: expected JSON array parameter"));
    }

    let values = if trimmed.contains(',') {
        trimmed
            .split(',')
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| Value::String(value.to_string()))
            .collect()
    } else {
        vec![Value::String(trimmed.to_string())]
    };
    Ok(Value::Array(values))
}

fn cli_manifest_object_param_value(field: &str, raw: &str) -> Result<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Value::Object(Map::new()));
    }
    let parsed: Value = serde_json::from_str(trimmed)
        .with_context(|| format!("{field}: invalid JSON object parameter"))?;
    if parsed.is_object() {
        Ok(parsed)
    } else {
        Err(anyhow!("{field}: expected JSON object parameter"))
    }
}

pub fn format_contract_issues(
    issues: Vec<rzn_contracts::workflow::ContractValidationIssue>,
) -> String {
    issues
        .into_iter()
        .map(|issue| {
            if issue.field.is_empty() {
                issue.message
            } else {
                format!("{}: {}", issue.field, issue.message)
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

pub fn manifest_step_to_executor_step(step: &WorkflowStep) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("id".to_string(), Value::String(step.id.clone()));
    if let Some(name) = &step.name {
        map.insert("name".to_string(), Value::String(name.clone()));
    }
    let step_type = step
        .action
        .kind
        .engine_step_type()
        .or(step.action.custom_kind.as_deref())
        .unwrap_or("custom")
        .to_string();
    map.insert("type".to_string(), Value::String(step_type));
    if let Some(timeout_ms) = step.timeout_ms {
        map.insert(
            "timeout_ms".to_string(),
            Value::Number(serde_json::Number::from(timeout_ms)),
        );
    }
    if step.continue_on_error {
        map.insert("continue_on_error".to_string(), Value::Bool(true));
    }
    if !step.action.side_effects.is_empty() {
        map.insert(
            "side_effects".to_string(),
            Value::Array(
                step.action
                    .side_effects
                    .iter()
                    .map(|class| Value::String(class.as_str().to_string()))
                    .collect(),
            ),
        );
    }

    if let Some(target) = &step.action.target {
        insert_optional_string(&mut map, "encoded_id", target.encoded_id.as_deref());
        insert_optional_string(&mut map, "selector", target.selector.as_deref());
        insert_optional_string(&mut map, "text", target.text.as_deref());
        insert_optional_string(&mut map, "role", target.role.as_deref());
        insert_optional_string(&mut map, "frame_id", target.frame_id.as_deref());
    }
    for (key, value) in &step.action.inputs {
        map.insert(key.clone(), value.clone());
    }
    for (key, value) in &step.action.options {
        map.insert(key.clone(), value.clone());
    }
    Value::Object(map)
}

fn insert_optional_string(
    map: &mut serde_json::Map<String, Value>,
    key: &str,
    value: Option<&str>,
) {
    if let Some(value) = value.filter(|value| !value.trim().is_empty()) {
        map.insert(key.to_string(), Value::String(value.to_string()));
    }
}

fn runtime_context_from_manifest(manifest: WorkflowManifest) -> WorkflowRuntimeContext {
    let output_selector = manifest.result.output_selector.clone();
    WorkflowRuntimeContext {
        workflow_id: manifest.id,
        workflow_version: manifest.version,
        system: manifest.system,
        capability: manifest.capability,
        declared_side_effects: manifest
            .side_effects
            .iter()
            .map(|effect| effect.class.as_str().to_string())
            .collect(),
        enforce_side_effects: true,
        is_item: manifest
            .result
            .contract
            .is_some_and(OutputContract::is_item),
        is_listing: manifest.result.contract == Some(OutputContract::ItemsV2),
        request_cursor: None,
        output_selector_step_id: output_selector
            .as_ref()
            .map(|selector| selector.step_id.clone()),
        output_selector_path: output_selector.and_then(|selector| selector.path),
    }
}

// ---------------------------------------------------------------------------
// Step payload assembly.
// ---------------------------------------------------------------------------

pub fn step_execution_payload(
    session_id: Option<&str>,
    step: &Value,
    prefer_current_tab: bool,
    runtime_context: Option<&WorkflowRuntimeContext>,
    overrides: &StepOverrides,
) -> Value {
    let effective_step = apply_runtime_step_overrides(step, overrides);
    let mut payload = with_session(
        session_id,
        json!({
            "step": effective_step
        }),
    );

    if prefer_current_tab {
        payload["use_current_tab"] = Value::Bool(true);
    }

    if let Some(context) = runtime_context {
        inject_runtime_context(&mut payload, context);
    }

    payload
}

fn inject_runtime_context(payload: &mut Value, context: &WorkflowRuntimeContext) {
    let Some(map) = payload.as_object_mut() else {
        return;
    };
    map.insert(
        "workflow_id".to_string(),
        Value::String(context.workflow_id.clone()),
    );
    map.insert(
        "workflow_version".to_string(),
        Value::String(context.workflow_version.clone()),
    );
    map.insert("system".to_string(), Value::String(context.system.clone()));
    map.insert(
        "capability".to_string(),
        Value::String(context.capability.clone()),
    );
    map.insert(
        "side_effect_policy".to_string(),
        json!({
            "enforce": context.enforce_side_effects,
            "declared_side_effects": context.declared_side_effects
        }),
    );
}

fn apply_runtime_step_overrides(step: &Value, overrides: &StepOverrides) -> Value {
    let mut effective_step = step.clone();
    if step.get("type").and_then(|value| value.as_str()) != Some("request_user_intervention") {
        return effective_step;
    }

    if let Some(step_obj) = effective_step.as_object_mut() {
        if let Some(mode) = overrides.approval_mode.as_deref() {
            step_obj.insert("approval_mode".to_string(), Value::String(mode.to_string()));
        }

        if let Some(continue_on_timeout) = overrides.continue_on_timeout {
            step_obj.insert(
                "continue_on_timeout".to_string(),
                Value::Bool(continue_on_timeout),
            );
        }
    }

    effective_step
}

/// The approval mode a `request_user_intervention` step understands, from a user's spelling.
pub fn normalize_approval_mode(raw: &str) -> Option<&'static str> {
    let normalized = raw.trim().to_ascii_lowercase().replace(['-', ' '], "_");

    match normalized.as_str() {
        "ask_user" | "ask" | "prompt" => Some("ask_user"),
        "notify" | "notification" | "system_notify" => Some("notify"),
        "auto_continue" | "auto" | "continue" | "yolo" => Some("auto_continue"),
        "noop" | "none" | "stop" | "do_nothing" => Some("noop"),
        _ => None,
    }
}

fn extract_session_id(response: &Value) -> Option<String> {
    response
        .get("session_id")
        .and_then(|value| value.as_str())
        .map(|text| text.to_string())
        .or_else(|| {
            response
                .pointer("/result/session_id")
                .and_then(|value| value.as_str())
                .map(|text| text.to_string())
        })
        .or_else(|| {
            response
                .pointer("/result/sessionId")
                .and_then(|value| value.as_str())
                .map(|text| text.to_string())
        })
}

fn with_session(session_id: Option<&str>, mut payload: Value) -> Value {
    if let Some(session) = session_id {
        if let Value::Object(map) = &mut payload {
            map.insert("session_id".to_string(), Value::String(session.to_string()));
        }
    }
    payload
}

pub fn with_browser_target(mut payload: Value, browser_target: Option<&Value>) -> Value {
    let Some(browser_target) = browser_target else {
        return payload;
    };
    if let Value::Object(map) = &mut payload {
        map.entry("browser_target".to_string())
            .or_insert_with(|| browser_target.clone());
    }
    payload
}

fn with_timeout(mut payload: Value, timeout_ms: u64) -> Value {
    if let Value::Object(map) = &mut payload {
        map.insert(
            "timeout_ms".to_string(),
            Value::Number(serde_json::Number::from(timeout_ms)),
        );
    }
    payload
}

// ---------------------------------------------------------------------------
// Response inspection + output selection + result assembly.
// ---------------------------------------------------------------------------

pub fn response_success(response: &Value) -> bool {
    if let Some(status) = response
        .get("run_result")
        .filter(|value| is_run_result(value))
        .and_then(|value| value.get("status"))
        .and_then(Value::as_str)
        .or_else(|| {
            is_run_result(response)
                .then(|| response.get("status").and_then(Value::as_str))
                .flatten()
        })
    {
        return status == "succeeded";
    }

    let top_level = response
        .get("success")
        .and_then(|value| value.as_bool())
        .or_else(|| response.get("ok").and_then(|value| value.as_bool()));

    let nested = response
        .pointer("/result/success")
        .and_then(|value| value.as_bool())
        .or_else(|| {
            response
                .pointer("/result/ok")
                .and_then(|value| value.as_bool())
        })
        .or_else(|| {
            response
                .pointer("/result/result/success")
                .and_then(|value| value.as_bool())
        })
        .or_else(|| {
            response
                .pointer("/result/result/ok")
                .and_then(|value| value.as_bool())
        });

    if let Some(nested_success) = nested {
        return nested_success;
    }

    if response_error_message(response).is_some() || response.get("error_code").is_some() {
        return false;
    }

    top_level.unwrap_or(true)
}

fn response_stop_reason(response: &Value) -> Option<String> {
    let stop_requested = response
        .pointer("/result/stop_workflow")
        .and_then(|value| value.as_bool())
        .or_else(|| {
            response
                .pointer("/result/result/stop_workflow")
                .and_then(|value| value.as_bool())
        })
        .unwrap_or(false);

    if !stop_requested {
        return None;
    }

    response
        .pointer("/result/stop_reason")
        .and_then(|value| value.as_str())
        .or_else(|| {
            response
                .pointer("/result/result/stop_reason")
                .and_then(|value| value.as_str())
        })
        .map(|value| value.to_string())
        .or_else(|| Some("stop_requested".to_string()))
}

pub fn response_error_message(response: &Value) -> Option<&str> {
    response
        .get("error")
        .and_then(|value| value.as_str())
        .or_else(|| response.get("error_msg").and_then(|value| value.as_str()))
        .or_else(|| response.get("message").and_then(|value| value.as_str()))
        .or_else(|| {
            response
                .pointer("/result/error")
                .and_then(|value| value.as_str())
        })
        .or_else(|| {
            response
                .pointer("/result/error_msg")
                .and_then(|value| value.as_str())
        })
        .or_else(|| {
            response
                .pointer("/result/message")
                .and_then(|value| value.as_str())
        })
        .or_else(|| {
            response
                .pointer("/result/result/error")
                .and_then(|value| value.as_str())
        })
        .or_else(|| {
            response
                .pointer("/result/result/error_msg")
                .and_then(|value| value.as_str())
        })
        .or_else(|| {
            response
                .pointer("/result/result/message")
                .and_then(|value| value.as_str())
        })
}

pub fn response_error_code(response: &Value) -> Option<&str> {
    response
        .get("error_code")
        .and_then(Value::as_str)
        .or_else(|| response.pointer("/error/code").and_then(Value::as_str))
        .or_else(|| {
            response
                .pointer("/result/error_code")
                .and_then(Value::as_str)
        })
        .or_else(|| {
            response
                .pointer("/result/error/code")
                .and_then(Value::as_str)
        })
        .or_else(|| {
            response
                .pointer("/result/result/error_code")
                .and_then(Value::as_str)
        })
        .or_else(|| {
            response
                .pointer("/result/result/error/code")
                .and_then(Value::as_str)
        })
}

/// Native step RPCs put the broker result in run_result.output before
/// selection. Local WASM has no intermediate RunResult: retain this same layer
/// so `$` selects the broker object and `$.result` selects the application data.
fn local_selector_output(response: &Value) -> Value {
    let mut output = response["result"].clone();
    let target = &response["resolved_browser_target"];
    let Some(instance) = target["browser_instance_id"].as_str() else {
        return output;
    };
    let decorate = |object: &mut Map<String, Value>, fallback: Option<u64>| {
        for key in ["browser_instance_id", "browser", "bridge_id"] {
            if let Some(field) = target.get(key).filter(|value| value.is_string()) {
                object.entry(key).or_insert_with(|| field.clone());
            }
        }
        let tab = ["current_tab_id", "tab_id", "tabId"]
            .iter()
            .find_map(|key| object.get(*key).and_then(Value::as_u64));
        if let Some(id) = tab.or(fallback) {
            if tab.is_none() {
                object.entry("current_tab_id").or_insert_with(|| json!(id));
            }
            object.entry("tab_id").or_insert_with(|| json!(id));
            if let Ok(reference) = rzn_contracts::workflow::format_tab_ref(instance, id) {
                object.entry("tab_ref").or_insert_with(|| json!(reference));
                if fallback.is_some() || object.contains_key("current_tab_id") {
                    object
                        .entry("current_tab_ref")
                        .or_insert_with(|| json!(reference));
                }
            }
        }
    };
    if let Some(object) = output.as_object_mut() {
        decorate(
            object,
            response["current_tab_id"]
                .as_u64()
                .or_else(|| response["tab_id"].as_u64()),
        );
        if let Some(Value::Array(results)) = object.get_mut("results") {
            for entry in results.iter_mut().filter_map(Value::as_object_mut) {
                decorate(entry, None);
            }
        }
    }
    output
}

fn record_step_output(
    step_id: &str,
    response: &Value,
    step_outputs: &mut HashMap<String, Value>,
    final_payload: &mut Option<Value>,
) {
    let output = extract_payload_for_output(response);
    if let Some(output) = output {
        step_outputs.insert(step_id.to_string(), output);
    }

    if let Some(run_result) = extract_run_result_for_output(response) {
        *final_payload = Some(run_result);
    } else if let Some(output) = extract_payload_for_output(response) {
        *final_payload = Some(output);
    }
}

fn extract_run_result_for_output(response: &Value) -> Option<Value> {
    response
        .get("run_result")
        .filter(|value| is_run_result(value))
        .cloned()
        .or_else(|| is_run_result(response).then(|| response.clone()))
}

fn extract_payload_for_output(response: &Value) -> Option<Value> {
    if let Some(output) = response
        .get("run_result")
        .filter(|value| is_run_result(value))
        .and_then(|value| value.get("output"))
    {
        if !matches!(output, Value::Null | Value::Bool(_)) {
            return Some(output.clone());
        }
    }

    if response.get("version").and_then(|value| value.as_str()) == Some(RUN_RESULT_CONTRACT) {
        return response.get("output").cloned();
    }

    let primary = response
        .get("result")
        .cloned()
        .or_else(|| response.get("data").cloned())?;

    if matches!(primary, Value::Null | Value::Bool(_)) {
        return None;
    }

    if let Value::Object(map) = &primary {
        if let Some(inner) = map.get("result") {
            if !matches!(inner, Value::Null | Value::Bool(_)) {
                return Some(inner.clone());
            }
        }
        if let Some(inner) = map.get("data") {
            if !matches!(inner, Value::Null | Value::Bool(_)) {
                return Some(inner.clone());
            }
        }
    }

    Some(primary)
}

/// Decode a `take_screenshot` response's data URL and hand the bytes to the sink.
fn hand_over_screenshot(sink: &dyn RunEventSink, step_id: &str, response: &Value) -> Result<Value> {
    let data_url = find_string_field(response, "data_url")
        .or_else(|| find_string_field(response, "dataUrl"))
        .ok_or_else(|| anyhow!("screenshot step {step_id} returned no image data"))?;
    let (header, b64) = data_url
        .split_once(',')
        .ok_or_else(|| anyhow!("screenshot step {step_id} returned a malformed data URL"))?;
    let format = if header.contains("image/jpeg") || header.contains("image/jpg") {
        "jpeg"
    } else if header.contains("image/webp") {
        "webp"
    } else {
        "png"
    };
    let bytes = base64::decode_standard(b64)
        .with_context(|| format!("decode screenshot from step {step_id}"))?;
    let uri = sink.on_screenshot(step_id, format, &bytes)?;
    Ok(json!({
        "type": "screenshot",
        "step_id": step_id,
        "format": format,
        "path": uri,
        "byte_count": bytes.len(),
    }))
}

/// Expose saved screenshots as `output.artifacts.screenshots[]`.
fn attach_screenshots(output: Option<Value>, screenshots: &[Value]) -> Option<Value> {
    if screenshots.is_empty() {
        return output;
    }
    let artifacts = json!({ "screenshots": screenshots });
    Some(match output {
        Some(Value::Object(mut map)) => {
            map.insert("artifacts".to_string(), artifacts);
            Value::Object(map)
        }
        Some(other) => json!({ "results": other, "artifacts": artifacts }),
        None => json!({ "artifacts": artifacts }),
    })
}

fn build_cli_run_result(
    runtime_context: Option<&WorkflowRuntimeContext>,
    run_id: &str,
    output: Value,
    screenshots: &[Value],
) -> Value {
    if is_run_result(&output) {
        return output;
    }

    let workflow_id = runtime_context
        .map(|context| context.workflow_id.clone())
        .unwrap_or_else(|| "rzn.workflow".to_string());

    json!({
        "version": RUN_RESULT_CONTRACT,
        "run_id": run_id,
        "workflow_id": workflow_id,
        "status": RunStatus::Succeeded,
        "output": output,
        "artifacts": screenshots.iter().map(|shot| json!({
            "id": shot["step_id"],
            "kind": "screenshot",
            "uri": shot["path"],
            "media_type": format!("image/{}", shot["format"].as_str().unwrap_or("png")),
            "byte_count": shot["byte_count"],
        })).collect::<Vec<_>>(),
        "warnings": [],
        "steps": []
    })
}

fn select_workflow_output(
    runtime_context: Option<&WorkflowRuntimeContext>,
    step_outputs: &HashMap<String, Value>,
    fallback: Option<Value>,
) -> Option<Value> {
    let context = runtime_context?;
    let step_id = context.output_selector_step_id.as_deref()?.trim();
    if step_id.is_empty() {
        return fallback;
    }

    let selected = step_outputs.get(step_id)?;
    let path = context.output_selector_path.as_deref().unwrap_or("$");
    select_json_path(selected, path).or_else(|| Some(selected.clone()))
}

fn selected_or_fallback_output(
    runtime_context: Option<&WorkflowRuntimeContext>,
    step_outputs: &HashMap<String, Value>,
    fallback: Option<Value>,
) -> Option<Value> {
    select_workflow_output(runtime_context, step_outputs, fallback.clone()).or(fallback)
}

fn select_json_path(value: &Value, path: &str) -> Option<Value> {
    let path = path.trim();
    if path.is_empty() || path == "$" {
        return Some(value.clone());
    }
    let mut current = value;
    let mut rest = path.strip_prefix('$')?;
    while !rest.is_empty() {
        if let Some(after_dot) = rest.strip_prefix('.') {
            let end = after_dot.find(['.', '[']).unwrap_or(after_dot.len());
            let key = &after_dot[..end];
            if key.is_empty() {
                return None;
            }
            current = current.get(key)?;
            rest = &after_dot[end..];
        } else {
            let after_bracket = rest.strip_prefix('[')?;
            let end = after_bracket.find(']')?;
            let index = after_bracket[..end].parse::<usize>().ok()?;
            current = current.get(index)?;
            rest = &after_bracket[end + 1..];
        }
    }
    Some(current.clone())
}

fn is_run_result(value: &Value) -> bool {
    value.get("version").and_then(|value| value.as_str()) == Some(RUN_RESULT_CONTRACT)
}

#[cfg(test)]
mod tests;
