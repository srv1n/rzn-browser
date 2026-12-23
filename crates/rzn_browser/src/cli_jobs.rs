//! The CLI owns manifest resolution, input help and output processing. The paired
//! extension admits and executes the entire job; this client only relays progress.

use crate::native_runner::{ensure_supervisor_run_ready, CliEventSink};
use crate::supervisor::{self, SupervisorConfig};
use crate::workflow_failure_report::{build_failure_context, WorkflowRunFailure};
use crate::workflow_runner::{parse_env_bool, validate_steps, RunEventSink};
use anyhow::{anyhow, bail, ensure, Context, Result};
use async_trait::async_trait;
use rzn_contracts::job::{
    manifest_content_hash, JobApprovalMode, JobArtifactKind, JobArtifactRef, JobEnvelope,
    JobOptions, JobSnapshot, JobSource, JobStatus,
};
use rzn_contracts::workflow::{
    parse_tab_ref, RunError, RunResult, RunStatus, SideEffectClass, WorkflowManifest,
    RUN_RESULT_CONTRACT,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt;
use std::future::{pending, Future};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncReadExt;
use tokio::time::{sleep, timeout};
use uuid::Uuid;

// Bound an explicit timeout to a duration valid in both the JS and Rust runtimes.
pub(crate) const MAX_TIMEOUT_SECS: u64 = 365 * 24 * 60 * 60;
const RETRY_DELAY: Duration = Duration::from_millis(250);
const CANCEL_GRACE: Duration = Duration::from_secs(15);
const MAX_ARTIFACT_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug)]
pub(crate) struct Cancelled;

impl fmt::Display for Cancelled {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("workflow cancelled by Ctrl-C")
    }
}

impl std::error::Error for Cancelled {}

#[derive(Debug)]
pub(crate) struct JobFailure {
    pub code: String,
    message: String,
}

impl fmt::Display for JobFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for JobFailure {}

fn job_failure(code: &str, message: impl Into<String>) -> anyhow::Error {
    JobFailure {
        code: code.to_owned(),
        message: message.into(),
    }
    .into()
}

pub(crate) fn options_from_cli(
    snapshot: &str,
    tab_ref: Option<String>,
    keep_tab_open: bool,
) -> JobOptions {
    let approval = std::env::var("RZN_APPROVAL_MODE")
        .or_else(|_| std::env::var("RZN_INTERVENTION_POLICY"))
        .ok();
    let grace = std::env::var("RZN_SUPERVISOR_STEP_RPC_GRACE_MS")
        .ok()
        .and_then(|value| value.parse().ok());
    make_options(
        snapshot,
        tab_ref,
        keep_tab_open,
        approval.as_deref(),
        grace,
        parse_env_bool("RZN_CONTINUE_ON_TIMEOUT")
            .or_else(|| parse_env_bool("RZN_APPROVAL_CONTINUE_ON_TIMEOUT")),
    )
}

fn make_options(
    snapshot: &str,
    tab_ref: Option<String>,
    keep_tab_open: bool,
    approval: Option<&str>,
    step_rpc_grace_ms: Option<u64>,
    continue_on_timeout: Option<bool>,
) -> JobOptions {
    JobOptions {
        snapshot: Some(match snapshot.to_ascii_lowercase().as_str() {
            "after-step" | "after" => JobSnapshot::AfterStep,
            "none" => JobSnapshot::None,
            _ => JobSnapshot::OnError,
        }),
        keep_tab_open: Some(keep_tab_open),
        tab_ref,
        screenshots: Some(true),
        approval_mode: match approval.and_then(rzn_runner::normalize_approval_mode) {
            Some("ask_user") => Some(JobApprovalMode::AskUser),
            Some("notify") => Some(JobApprovalMode::Notify),
            Some("auto_continue") => Some(JobApprovalMode::AutoContinue),
            Some("noop") => Some(JobApprovalMode::Noop),
            _ => None,
        },
        continue_on_timeout,
        step_rpc_grace_ms,
        ..Default::default()
    }
}

fn job_envelope(
    manifest: Value,
    params: HashMap<String, String>,
    options: JobOptions,
) -> Result<JobEnvelope> {
    let workflow_id = manifest["id"]
        .as_str()
        .context("workflow ID missing")?
        .to_owned();
    let job = JobEnvelope {
        job_id: new_job_id(),
        workflow_id,
        workflow_hash: manifest_content_hash(&manifest),
        params: params
            .into_iter()
            .map(|(name, value)| (name, Value::String(value)))
            .collect(),
        options,
        manifest: Some(manifest),
    };
    job.validate(JobSource::Local)
        .map_err(|err| job_failure(err.code(), "cannot submit this workflow"))?;
    Ok(job)
}

fn new_job_id() -> String {
    format!("local-{}", Uuid::new_v4())
}

fn is_read_only(manifest: &WorkflowManifest) -> bool {
    // Reading an external site can require navigation and temporary local browser state.
    let effects = &manifest.side_effects;
    effects.iter().any(|effect| {
        matches!(
            effect.class,
            SideEffectClass::ReadOnly | SideEffectClass::ExternalRead
        )
    }) && effects.iter().all(|effect| {
        matches!(
            effect.class,
            SideEffectClass::ReadOnly
                | SideEffectClass::ExternalRead
                | SideEffectClass::NetworkAccess
                | SideEffectClass::BrowserState
        )
    })
}

pub(crate) async fn ensure_job_ready<F, Fut>(mut call: F, target: Option<&Value>) -> Result<Value>
where
    F: FnMut(&'static str, Value) -> Fut,
    Fut: Future<Output = Result<Value>>,
{
    ensure_supervisor_run_ready(
        |method, mut params| {
            params["whole_jobs"] = json!(supervisor::WHOLE_JOBS_VERSION);
            let response = call(method, params);
            async move {
                let ready = response.await?;
                if let Some(issue) = supervisor::job_version_error(&ready) {
                    return Err(job_failure(issue.code, issue.message));
                }
                Ok(ready)
            }
        },
        target,
    )
    .await
}

pub(crate) async fn run(
    config: SupervisorConfig,
    target: Option<Value>,
    path: &Path,
    params: HashMap<String, String>,
    options: JobOptions,
    timeout_secs: Option<u64>,
) -> Result<Option<Value>> {
    let content = std::fs::read(path).with_context(|| format!("Read {}", path.display()))?;
    let manifest: Value = serde_json::from_slice(&content).context("Invalid JSON workflow")?;
    // Reuse native input/step validation to retain the same help and errors before any browser call.
    let loaded =
        rzn_runner::load_manifest_value(manifest.clone(), &params, &path.to_string_lossy())?;
    validate_steps(&loaded.steps)?;
    let typed = serde_json::from_value(manifest.clone()).context("invalid workflow manifest")?;
    let mut job = job_envelope(manifest, params, options)?;
    let sink = CliProgress::default();
    let outcome = submit_and_wait(
        &config,
        target,
        path,
        &mut job,
        is_read_only(&typed),
        timeout_secs,
        &sink,
    )
    .await;
    // The browser may never have run the job, or lost it: a listing still ends in a typed page.
    if let Err(error) = &outcome {
        if !sink.printed.get() && !error.is::<Cancelled>() {
            if let Some(frame) = unfinished_listing(&loaded, &job, error) {
                CliEventSink.on_result(&frame);
            }
        }
    }
    outcome
}

/// The result of a listing that failed without one of its own; `None` for any other workflow.
fn unfinished_listing(
    loaded: &rzn_runner::LoadedWorkflow,
    job: &JobEnvelope,
    error: &anyhow::Error,
) -> Option<Value> {
    let mut page = rzn_runner::failure_page(loaded, error)?;
    let code = error
        .downcast_ref::<JobFailure>()
        .map(|failure| failure.code.clone());
    if let (Some(code), Some(cause)) = (&code, page.get_mut("error")) {
        cause["code"] = json!(code);
    }
    let error = RunError {
        code: code.unwrap_or_else(|| "workflow_execution_error".into()),
        message: error.to_string(),
        step_id: None,
        retry_hint: None,
    };
    let result = rzn_runner::run_result_shell(
        RunStatus::Failed,
        Some(page),
        &job.job_id,
        &job.workflow_id,
        Some(error),
    );
    serde_json::to_value(result).ok()
}

async fn submit_and_wait(
    config: &SupervisorConfig,
    target: Option<Value>,
    path: &Path,
    job: &mut JobEnvelope,
    read_only: bool,
    timeout_secs: Option<u64>,
    sink: &CliProgress,
) -> Result<Option<Value>> {
    let tab = job
        .options
        .tab_ref
        .as_deref()
        .map(parse_tab_ref)
        .transpose()
        .map_err(anyhow::Error::msg)?;
    let tab_target = tab
        .filter(|_| {
            target
                .as_ref()
                .is_none_or(|value| value.get("preferred").is_some())
        })
        .map(|tab| json!({"browser_instance_id": tab.browser_instance_id}));
    supervisor::ensure_running(config.clone()).await?;
    ensure_job_ready(
        |method, params| supervisor::call(config.clone(), method, params),
        tab_target.as_ref().or(target.as_ref()),
    )
    .await?;
    let started = epoch_ms();
    let deadline = timeout_secs.map(Duration::from_secs);
    job.options.deadline_ms = deadline.map(|limit| started + limit.as_millis() as u64);
    let stop = async {
        tokio::select! {
            _ = async {
                if tokio::signal::ctrl_c().await.is_err() { pending::<()>().await; }
            } => Stop::Interrupt,
            _ = async {
                if let Some(duration) = deadline { sleep(duration).await } else { pending::<()>().await }
            } => Stop::Deadline,
        }
    };
    match run_job(config, job, target.as_ref(), read_only, stop, |value| {
        sink.event(value)
    })
    .await
    {
        Ok(reply) => finish(config, job, path, reply, sink).await,
        Err(err) => {
            sink.finish(None);
            Err(err)
        }
    }
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[async_trait]
pub(crate) trait JobRpc: Sync {
    async fn call(&self, method: &'static str, params: Value) -> Result<Value>;
}

#[async_trait]
impl JobRpc for SupervisorConfig {
    async fn call(&self, method: &'static str, params: Value) -> Result<Value> {
        supervisor::call(self.clone(), method, params).await
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Stop {
    Interrupt,
    Deadline,
}

impl Stop {
    fn error(self) -> anyhow::Error {
        match self {
            Self::Interrupt => Cancelled.into(),
            Self::Deadline => job_failure("deadline_exceeded", "workflow deadline elapsed"),
        }
    }
}

pub(crate) async fn run_job(
    rpc: &impl JobRpc,
    job: &mut JobEnvelope,
    target: Option<&Value>,
    read_only: bool,
    stop: impl Future<Output = Stop>,
    mut on_event: impl FnMut(&Value),
) -> Result<Value> {
    tokio::pin!(stop);
    let mut retried = false;
    loop {
        // Register Ctrl-C before sending the first frame. Once submit has begun,
        // wait for its reply before cancelling so the control cannot arrive first.
        tokio::select! {
            biased;
            reason = &mut stop => return Err(reason.error()),
            _ = std::future::ready(()) => {},
        }
        let params = crate::workflow_runner::with_browser_target(json!({"job": job}), target);
        let submit = rpc.call("job.submit", params);
        tokio::pin!(submit);
        let (submission, stopped) = tokio::select! {
            result = &mut submit => (result, None),
            reason = &mut stop => (submit.await, Some(reason)),
        };
        let mut recover = false;
        match submission {
            Ok(reply) => {
                check_job_id(&reply, &job.job_id)?;
                match reply["type"].as_str() {
                    Some("job_error") if reply["code"] == "backpressure" => {
                        if let Some(reason) = stopped {
                            return Err(reason.error());
                        }
                        tokio::select! {
                            _ = sleep(RETRY_DELAY) => continue,
                            reason = &mut stop => return Err(reason.error()),
                        }
                    }
                    Some("job_error") if reply["code"] == "browser_disconnected" => recover = true,
                    Some("job_error") => return Err(wire_error(&reply)),
                    Some("job_submit_reply") => {
                        // If the worker already finished during admission, fetch the full result.
                        if is_terminal(&reply)? {
                            recover = true;
                        }
                    }
                    _ => bail!("unexpected job.submit response"),
                }
            }
            Err(err) if disconnected(&err) => recover = true,
            Err(err) if err.to_string().contains("Unknown supervisor method") => {
                return Err(update_required())
            }
            Err(err) => return Err(err),
        }
        let mut cursor = 0;
        if let Some(reason) = stopped {
            return stop_job(rpc, &job.job_id, &mut cursor, &mut on_event, reason).await;
        }
        let reply = tokio::select! {
            result = wait_terminal(rpc, &job.job_id, &mut cursor, &mut on_event, recover) => Ok(result?),
            reason = &mut stop => Err(reason),
        };
        let reply = match reply {
            Ok(reply) => reply,
            Err(reason) => {
                return stop_job(rpc, &job.job_id, &mut cursor, &mut on_event, reason).await
            }
        };
        if reply["status"] != "interrupted" {
            return Ok(reply);
        }
        if read_only && !retried {
            eprintln!(
                "[WARN] Browser interrupted job {}; retrying once",
                job.job_id
            );
            retried = true;
            job.job_id = new_job_id();
            continue;
        }
        return Err(job_failure(
            "worker_interrupted",
            format!("job {} interrupted; outcome unknown", job.job_id),
        ));
    }
}

fn is_terminal(reply: &Value) -> Result<bool> {
    let status: JobStatus =
        serde_json::from_value(reply["status"].clone()).context("invalid job status")?;
    Ok(!matches!(status, JobStatus::Queued | JobStatus::Running))
}

fn check_job_id(reply: &Value, id: &str) -> Result<()> {
    if reply["type"] != "job_error" || reply.get("job_id").is_some() {
        ensure!(
            reply["job_id"] == id,
            "mismatched job ID in supervisor reply"
        );
    }
    Ok(())
}

fn update_required() -> anyhow::Error {
    job_failure("whole_job_unavailable", "Update the RZN CLI, native host and browser extension, then reload the extension and retry.")
}

fn wire_error(reply: &Value) -> anyhow::Error {
    let code = reply["code"].as_str().unwrap_or("job_error");
    // A worker may have changed between CLI preflight and admission. Keep
    // the selected worker's version diagnostic from the supervisor.
    if matches!(code, "whole_job_unsupported" | "version_mismatch") {
        if let Some(message) = reply["message"]
            .as_str()
            .filter(|m| !m.is_empty() && *m != code)
        {
            return job_failure(code, message);
        }
    }
    if matches!(
        code,
        "whole_job_unavailable"
            | "whole_job_unsupported"
            | "version_mismatch"
            | "unsupported_command"
    ) {
        return update_required();
    }
    job_failure(
        code,
        reply["message"].as_str().unwrap_or("browser job failed"),
    )
}

fn disconnected(err: &anyhow::Error) -> bool {
    if let Some(io) = err.downcast_ref::<std::io::Error>() {
        use std::io::ErrorKind::*;
        if matches!(
            io.kind(),
            ConnectionAborted
                | ConnectionRefused
                | ConnectionReset
                | BrokenPipe
                | NotFound
                | UnexpectedEof
        ) {
            return true;
        }
    }
    let text = err.to_string();
    text.starts_with("Supervisor request read failed")
        || text.starts_with("Supervisor request timed out")
        || text.starts_with("Connect supervisor timeout")
        || text.contains("native host disconnected")
}

async fn wait_terminal(
    rpc: &impl JobRpc,
    id: &str,
    cursor: &mut u64,
    on_event: &mut impl FnMut(&Value),
    mut recover: bool,
) -> Result<Value> {
    loop {
        if recover {
            match rpc.call("job.status", json!({"job_id": id})).await {
                Ok(reply) => {
                    check_job_id(&reply, id)?;
                    if reply["type"] == "job_error" {
                        if reply["code"] == "browser_disconnected" {
                            sleep(RETRY_DELAY).await;
                            continue;
                        }
                        if matches!(reply["code"].as_str(), Some("job_not_found" | "not_found")) {
                            return Err(job_failure(
                                "job_not_found",
                                format!("job {id} was lost while reconnecting; outcome unknown"),
                            ));
                        }
                        return Err(wire_error(&reply));
                    }
                    ensure!(
                        reply["type"] == "job_status_reply",
                        "unexpected job.status response"
                    );
                    if is_terminal(&reply)? {
                        return Ok(reply);
                    }
                    recover = false;
                }
                Err(err) if disconnected(&err) => {
                    sleep(RETRY_DELAY).await;
                    continue;
                }
                Err(err) => return Err(err),
            }
        }
        let batch = match rpc
            .call("job.events", json!({"job_id": id, "after": *cursor}))
            .await
        {
            Ok(reply) => reply,
            Err(err) if disconnected(&err) => {
                recover = true;
                sleep(RETRY_DELAY).await;
                continue;
            }
            Err(err) => return Err(err),
        };
        if batch["type"] == "job_error" {
            check_job_id(&batch, id)?;
            if batch["code"] == "browser_disconnected" {
                recover = true;
                sleep(RETRY_DELAY).await;
                continue;
            }
            if matches!(batch["code"].as_str(), Some("job_not_found" | "not_found")) {
                return Err(job_failure(
                    "job_not_found",
                    format!("job {id} was lost while waiting; outcome unknown"),
                ));
            }
            return Err(wire_error(&batch));
        }
        let next = batch["cursor"]
            .as_u64()
            .context("job event reply is missing its cursor")?;
        let messages = batch["messages"]
            .as_array()
            .context("job event reply is missing its messages")?;
        ensure!(
            next >= *cursor && (messages.is_empty() || next > *cursor),
            "job event cursor moved backwards or repeated"
        );
        // An idle heartbeat is the only reason to probe a still-connected subscription:
        // the native port may have disappeared while the supervisor socket stayed up.
        if messages.is_empty() {
            recover = true;
        }
        for message in messages {
            check_job_id(message, id)?;
            match message["type"].as_str() {
                Some("job_event") => on_event(&message["event"]),
                Some("job_status_reply") if is_terminal(message)? => return Ok(message.clone()),
                Some("job_error") if message["code"] == "browser_disconnected" => recover = true,
                Some("job_error") => return Err(wire_error(message)),
                _ => bail!("unexpected job event response"),
            }
        }
        *cursor = next;
    }
}

async fn stop_job(
    rpc: &impl JobRpc,
    id: &str,
    cursor: &mut u64,
    on_event: &mut impl FnMut(&Value),
    reason: Stop,
) -> Result<Value> {
    let cleanup = async {
        loop {
            let reply = match rpc.call("job.cancel", json!({"job_id": id})).await {
                Ok(reply) => reply,
                Err(err) if disconnected(&err) => {
                    sleep(RETRY_DELAY).await;
                    continue;
                }
                Err(err) => return Err(err),
            };
            check_job_id(&reply, id)?;
            if reply["type"] == "job_cancel_reply" {
                if is_terminal(&reply)? {
                    return Ok(reply);
                }
                return wait_terminal(rpc, id, cursor, on_event, false).await;
            }
            if reply["type"] == "job_error"
                && matches!(
                    reply["code"].as_str(),
                    Some("browser_disconnected" | "backpressure")
                )
            {
                sleep(RETRY_DELAY).await;
                continue;
            }
            return Err(wire_error(&reply));
        }
    };
    match timeout(CANCEL_GRACE, cleanup).await {
        Ok(Ok(_)) => {}
        Ok(Err(err)) => eprintln!("[WARN] Could not confirm cancellation of job {id}: {err}"),
        Err(_) => eprintln!(
            "[WARN] Could not confirm cancellation of job {id} before the cleanup deadline"
        ),
    }
    Err(reason.error())
}

#[derive(Default)]
struct CliProgress {
    closed: std::cell::Cell<bool>,
    printed: std::cell::Cell<bool>,
}

impl CliProgress {
    fn event(&self, value: &Value) {
        let sink = CliEventSink;
        let string = |key: &str| value[key].as_str();
        match string("type") {
            Some("session_open") => sink.on_session_open(string("session_id")),
            Some("step_start") => {
                if let (Some(index), Some(total), Some(id), Some(kind)) = (
                    value["index"].as_u64(),
                    value["total"].as_u64(),
                    string("step_id"),
                    string("step_type"),
                ) {
                    sink.on_step_start(index as usize, total as usize, id, kind)
                }
            }
            Some("step_response") => {
                if let (Some(id), Some(kind)) = (string("step_id"), string("step_type")) {
                    sink.on_step_response(id, kind, &value["response"]);
                }
            }
            Some("snapshot") => sink.on_snapshot(string("dom_hash")),
            Some("session_close") => self.closed.set(true),
            Some("stop") => {
                if let (Some(id), Some(kind), Some(reason)) =
                    (string("step_id"), string("step_type"), string("reason"))
                {
                    sink.on_stop(id, kind, reason);
                }
            }
            // The authenticated terminal reply is authoritative and may spill to disk.
            _ => {}
        }
    }

    fn finish(&self, payload: Option<&Value>) {
        if let Some(payload) = payload {
            self.printed.set(true);
            CliEventSink.on_result(payload);
        }
        if self.closed.replace(false) {
            CliEventSink.on_session_close();
        }
    }
}

async fn finish(
    config: &SupervisorConfig,
    job: &JobEnvelope,
    path: &Path,
    reply: Value,
    sink: &CliProgress,
) -> Result<Option<Value>> {
    let status: JobStatus = serde_json::from_value(reply["status"].clone())?;
    let wrap = &reply["result"];
    if wrap.is_null() {
        sink.finish(None);
        return Err(match status {
            JobStatus::Cancelled => job_failure("run_cancelled", "workflow cancelled"),
            JobStatus::Expired => Stop::Deadline.error(),
            _ => job_failure(
                "run_result_missing",
                format!("job {} finished without a result", job.job_id),
            ),
        });
    }
    let mut value = restore_run_result(&config.app_base_dir(), &job.job_id, wrap).await?;
    ensure!(
        wrap["workflow_hash"] == job.workflow_hash
            && wrap["result_hash"] == manifest_content_hash(&value),
        "whole-job result digest does not match"
    );
    let result: RunResult =
        serde_json::from_value(value.clone()).context("invalid job run result")?;
    ensure!(
        result.version == RUN_RESULT_CONTRACT
            && result.run_id == job.job_id
            && result.workflow_id == job.workflow_id,
        "job result does not match the submitted job"
    );
    ensure!(
        matches!(
            (&result.status, status),
            (RunStatus::Succeeded, JobStatus::Succeeded)
                | (RunStatus::Cancelled, JobStatus::Cancelled)
                | (RunStatus::TimedOut, JobStatus::Expired)
                | (
                    RunStatus::Failed | RunStatus::PolicyBlocked,
                    JobStatus::Failed
                )
        ),
        "job result status does not match the terminal reply"
    );
    if result.status == RunStatus::Succeeded {
        if result.debug.is_none() {
            // The native stdout envelope includes these arrays even when they are empty.
            let object = value.as_object_mut().context("invalid result envelope")?;
            for key in ["artifacts", "warnings", "steps"] {
                object.entry(key.to_owned()).or_insert_with(|| json!([]));
            }
        }
        let payload = (result.output.is_some() || result.debug.is_some()).then_some(value);
        sink.finish(payload.as_ref());
        Ok(payload)
    } else {
        // A stopped listing prints its typed page as a finished one does; the exit code says it failed.
        sink.finish(result.output.is_some().then_some(&value));
        Err(run_failure(path, job, &result))
    }
}

async fn restore_run_result(base: &Path, job_id: &str, result: &Value) -> Result<Value> {
    let artifacts: Vec<JobArtifactRef> =
        serde_json::from_value(result["artifacts"].clone()).context("invalid job artifact list")?;
    let mut spilled = artifacts
        .iter()
        .filter(|artifact| artifact.kind == JobArtifactKind::OversizeOutput);
    let Some(reference) = spilled.next() else {
        return Ok(result["run_result"].clone());
    };
    ensure!(
        spilled.next().is_none(),
        "job result has multiple oversize output artifacts"
    );
    let expected_bytes = reference
        .byte_count
        .context("result artifact size missing")?;
    ensure!(expected_bytes <= MAX_ARTIFACT_BYTES, "result_too_large");
    let job_dir = base.join("runs").join("artifacts").join(job_id);
    let expected_dir = tokio::fs::canonicalize(job_dir)
        .await
        .context("open result artifact directory")?;
    let path = tokio::fs::canonicalize(&reference.uri)
        .await
        .context("open result artifact")?;
    ensure!(
        path.parent() == Some(expected_dir.as_path()),
        "result artifact is outside this job"
    );
    let file = tokio::fs::File::open(path)
        .await
        .context("read result artifact")?;
    let mut bytes = Vec::new();
    file.take(expected_bytes + 1)
        .read_to_end(&mut bytes)
        .await?;
    ensure!(
        bytes.len() as u64 == expected_bytes,
        "result artifact size does not match"
    );
    let digest = format!("{:x}", Sha256::digest(&bytes));
    ensure!(
        reference.sha256.as_deref() == Some(digest.as_str()),
        "result artifact checksum does not match"
    );
    serde_json::from_slice(&bytes).context("invalid oversize run result")
}

fn run_failure(path: &Path, job: &JobEnvelope, result: &RunResult) -> anyhow::Error {
    let Some(RunError {
        code,
        message,
        step_id,
        ..
    }) = result.error.as_ref()
    else {
        return job_failure(
            "workflow_execution_error",
            "workflow failed without error details",
        );
    };
    let manifest = job.manifest.as_ref().unwrap_or(&Value::Null);
    let index = result
        .failure_summary
        .as_ref()
        .and_then(|summary| summary.failing_step_index)
        .or_else(|| {
            manifest["steps"]
                .as_array()?
                .iter()
                .position(|step| step["id"].as_str() == step_id.as_deref())
        });
    let step = index
        .and_then(|index| manifest["steps"].get(index))
        .unwrap_or(&Value::Null);
    let prose = message
        .strip_prefix(code.as_str())
        .and_then(|text| text.strip_prefix(": "))
        .unwrap_or(message);
    WorkflowRunFailure {
        message: prose.to_owned(),
        error_code: Some(code.clone()),
        report_context: build_failure_context(manifest, path, step, index.unwrap_or(0), message),
        failing_step_index: index.unwrap_or(0),
        failure_capture: None,
        classification_message: message.clone(),
        retry_after_s: None,
    }
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Cli, Commands};
    use clap::Parser;
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use tokio::sync::oneshot;

    fn manifest(effect: &str) -> Value {
        json!({"schema_version":"rzn.workflow_manifest","id":"fixture/run","name":"Fixture",
            "version":"1.0.0","system":"fixture","capability":"fixture.run",
            "side_effects":[{"class":"browser_state"},{"class":effect}],
            "runtime":{"timeout_ms":120000},
            "steps":[{"id":"step","action":{"kind":"get_current_url"}}]})
    }

    fn job(effect: &str) -> JobEnvelope {
        job_envelope(manifest(effect), HashMap::new(), JobOptions::default()).unwrap()
    }

    fn response(kind: &str, status: &str) -> Value {
        json!({"type":kind,"status":status})
    }

    struct Stub {
        responses: Mutex<VecDeque<(&'static str, Value)>>,
        requests: Mutex<Vec<(&'static str, Value)>>,
        ctrl_c: Mutex<Option<oneshot::Sender<()>>>,
    }

    impl Stub {
        fn new(responses: Vec<(&'static str, Value)>) -> Self {
            Self {
                responses: Mutex::new(responses.into()),
                requests: Mutex::default(),
                ctrl_c: Mutex::new(None),
            }
        }
    }

    #[async_trait]
    impl JobRpc for Stub {
        async fn call(&self, method: &'static str, params: Value) -> Result<Value> {
            let (expected, mut reply) = self
                .responses
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected RPC");
            assert_eq!(method, expected);
            let id = if method == "job.submit" {
                params["job"]["job_id"].clone()
            } else {
                params["job_id"].clone()
            };
            self.requests.lock().unwrap().push((method, params));
            if method == "job.events" && reply.is_null() {
                self.ctrl_c
                    .lock()
                    .unwrap()
                    .take()
                    .unwrap()
                    .send(())
                    .unwrap();
                return pending::<Result<Value>>().await;
            }
            if method == "job.events" {
                if let Some(messages) = reply["messages"].as_array_mut() {
                    for message in messages {
                        message["job_id"] = id.clone();
                    }
                } else {
                    reply["job_id"] = id;
                }
            } else {
                reply["job_id"] = id;
            }
            Ok(reply)
        }
    }

    #[test]
    fn cli_flag_parity() {
        let tab = rzn_contracts::workflow::format_tab_ref("fixture-profile", 12).unwrap();
        let cli = Cli::try_parse_from([
            "rzn-browser",
            "run",
            "fixture/run",
            "--param",
            "query=two words",
            "--browser-instance",
            "fixture-profile",
            "--tab-ref",
            &tab,
            "--keep-tab-open",
            "--snapshot",
            "after-step",
            "--output-file",
            "result.json",
            "--download-dir",
            "assets",
            "--max-download-mib",
            "22",
            "--agent-output",
        ])
        .unwrap();
        let Commands::Run(args) = cli.command else {
            panic!("expected run")
        };
        let expected_target = json!({"browser_instance_id":"fixture-profile"});
        let target = crate::browser_target_routing_value(&args.target).unwrap();
        let options = make_options(
            &args.snapshot,
            args.tab_ref,
            args.keep_tab_open,
            Some("ask"),
            Some(5),
            Some(false),
        );
        let mut params = crate::normalize_run_params(args.params.into_iter().collect()).unwrap();
        let (output, download) =
            crate::extract_output_overrides(&mut params, args.output_file, args.download_dir);
        let job = job_envelope(manifest("read_only"), params, options).unwrap();
        let wire =
            crate::workflow_runner::with_browser_target(json!({"job": job}), target.as_ref());
        // Each existing flag lands on either the unchanged local output path or the authenticated job.
        for (flag, actual, expected) in [
            (
                "--param",
                wire["job"]["params"]["query"].clone(),
                json!("two words"),
            ),
            (
                "--browser-instance",
                wire["browser_target"].clone(),
                expected_target,
            ),
            (
                "--tab-ref",
                wire["job"]["options"]["tab_ref"].clone(),
                json!(tab),
            ),
            (
                "--keep-tab-open",
                wire["job"]["options"]["keep_tab_open"].clone(),
                json!(true),
            ),
            (
                "--snapshot",
                wire["job"]["options"]["snapshot"].clone(),
                json!("after-step"),
            ),
            ("--output-file", json!(output), json!("result.json")),
            ("--download-dir", json!(download), json!("assets")),
            (
                "--max-download-mib",
                json!(args.max_download_mib),
                json!(22),
            ),
            ("--agent-output", json!(cli.agent_output), json!(true)),
            (
                "RZN_APPROVAL_MODE",
                wire["job"]["options"]["approval_mode"].clone(),
                json!("ask_user"),
            ),
            (
                "RZN_STEP_RPC_GRACE_MS",
                wire["job"]["options"]["step_rpc_grace_ms"].clone(),
                json!(5),
            ),
            (
                "RZN_CONTINUE_ON_TIMEOUT",
                wire["job"]["options"]["continue_on_timeout"].clone(),
                json!(false),
            ),
        ] {
            assert_eq!(actual, expected, "{flag}");
        }
        assert!(wire["job"]["options"].get("deadline_ms").is_none());
        for (flag, value, key) in [
            ("--browser", "chrome", "browser"),
            ("--bridge", "bridge-1", "bridge_id"),
        ] {
            let cli = Cli::try_parse_from([
                "rzn-browser",
                "run",
                "fixture/run",
                flag,
                value,
                "--timeout",
                "180",
            ])
            .unwrap();
            let Commands::Run(args) = cli.command else {
                panic!("expected run")
            };
            assert_eq!(
                crate::browser_target_routing_value(&args.target)
                    .unwrap()
                    .unwrap()[key],
                value
            );
            assert_eq!(args.timeout, Some(180));
        }
    }

    #[tokio::test]
    async fn run_makes_no_native_steps() {
        let rpc = Stub::new(vec![
            ("job.submit", response("job_submit_reply", "queued")),
            (
                "job.events",
                json!({"cursor":1,"messages":[{"type":"job_event","event":{"type":"step_start","index":0}}]}),
            ),
            (
                "job.events",
                json!({"cursor":3,"messages":[{"type":"job_event","event":{"type":"step_start","index":1}},response("job_status_reply", "succeeded")]}),
            ),
        ]);
        let mut job = job("read_only");
        let mut indices = Vec::new();
        let reply = run_job(&rpc, &mut job, None, true, pending(), |event| {
            indices.push(event["index"].as_u64().unwrap())
        })
        .await
        .unwrap();
        assert_eq!(reply["status"], "succeeded");
        assert_eq!(indices, [0, 1]);
        assert!(rpc.responses.lock().unwrap().is_empty());
        let calls = rpc.requests.lock().unwrap();
        assert_eq!(calls[1].1["after"], 0);
        assert_eq!(calls[2].1["after"], 1);
        assert!(!calls
            .iter()
            .any(|(method, _)| *method == "browser.execute_step"));
        assert!(calls[0].1["job"]["options"].get("deadline_ms").is_none());
        assert_eq!(
            calls[0].1["job"]["manifest"]["runtime"]["timeout_ms"],
            120_000
        );
    }

    #[tokio::test]
    async fn ctrl_c_cancels_job() {
        let rpc = Stub::new(vec![
            ("job.submit", response("job_submit_reply", "running")),
            ("job.events", Value::Null),
            ("job.cancel", response("job_cancel_reply", "running")),
            (
                "job.events",
                json!({"cursor":1,"messages":[response("job_status_reply", "cancelled")]}),
            ),
        ]);
        let (send, receive) = oneshot::channel();
        *rpc.ctrl_c.lock().unwrap() = Some(send);
        let mut job = job("read_only");
        let err = run_job(
            &rpc,
            &mut job,
            None,
            true,
            async {
                receive.await.unwrap();
                Stop::Interrupt
            },
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(err.is::<Cancelled>());
        assert!(
            rpc.responses.lock().unwrap().is_empty(),
            "CLI exited before terminal cancellation"
        );
        assert_eq!(rpc.requests.lock().unwrap()[2].1["job_id"], job.job_id);
    }

    #[tokio::test]
    async fn interrupted_retry_by_effect() {
        for (effect, retry) in [("read_only", true), ("external_write", false)] {
            let mut job = job(effect);
            let typed = serde_json::from_value(job.manifest.clone().unwrap()).unwrap();
            assert_eq!(is_read_only(&typed), retry);
            let mut responses = vec![
                ("job.submit", response("job_submit_reply", "running")),
                (
                    "job.events",
                    json!({"type":"job_error","code":"browser_disconnected","message":"browser disconnected"}),
                ),
                ("job.status", response("job_status_reply", "interrupted")),
            ];
            if retry {
                responses.extend([
                    ("job.submit", response("job_submit_reply", "running")),
                    ("job.events", json!({"cursor":1,"messages":[response("job_status_reply", "interrupted")]})),
                ]);
            }
            let original = job.job_id.clone();
            let rpc = Stub::new(responses);
            let err = run_job(
                &rpc,
                &mut job,
                None,
                is_read_only(&typed),
                pending(),
                |_| {},
            )
            .await
            .unwrap_err();
            assert!(err.to_string().contains("outcome unknown"));
            assert!(err.to_string().contains(&job.job_id));
            let calls = rpc.requests.lock().unwrap();
            assert_eq!(
                calls
                    .iter()
                    .filter(|(method, _)| *method == "job.submit")
                    .count(),
                if retry { 2 } else { 1 }
            );
            assert_eq!(original != job.job_id, retry);
        }
    }

    #[test]
    fn cli_guidance_unchanged() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let path = manifest_dir.join("../../workflows/reddit/reddit-listing.json");
        let guidance =
            crate::render_run_missing_parameter_guidance("reddit/listing", &path, &HashMap::new());
        assert!(guidance
            .unwrap()
            .unwrap()
            .contains("Missing required parameters: subreddit"));
        assert!(crate::resolve_named_workflow_path("fixture-never-exists/absent").is_err());
    }

    #[test]
    fn a_listing_the_browser_never_ran_still_ends_in_a_typed_page() {
        let mut listing = manifest("read_only");
        let load = |manifest: &Value| {
            rzn_runner::load_manifest_value(manifest.clone(), &HashMap::new(), "fixture").unwrap()
        };
        let lost = job_failure("worker_interrupted", "outcome unknown");
        assert!(unfinished_listing(&load(&listing), &job("read_only"), &lost).is_none());

        listing["result"] =
            json!({"contract": "rzn.items/v2", "output_selector": {"step_id": "step"}});
        let frame = unfinished_listing(&load(&listing), &job("read_only"), &lost).unwrap();
        assert_eq!(frame["status"], "failed");
        assert_eq!(frame["workflow_id"], "fixture/run");
        assert_eq!(frame["output"]["type"], "rzn.items/v2");
        assert_eq!(frame["output"]["stop_reason"], "error");
        assert_eq!(frame["output"]["error"]["class"], "transient");
        assert_eq!(frame["output"]["error"]["code"], "worker_interrupted");
        let unreachable = anyhow!("Requested browser target is not connected");
        let frame = unfinished_listing(&load(&listing), &job("read_only"), &unreachable).unwrap();
        assert_eq!(
            frame["output"]["error"]["message"],
            "Requested browser target is not connected"
        );
    }
}
