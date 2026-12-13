//! Feature-gated client for the isolated whole-job demonstration.
use anyhow::{ensure, Context, Result};
use rzn_contracts::workflow::{RunResult, RunStatus, RUN_RESULT_CONTRACT};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{path::PathBuf, time::Duration};
use tokio::time::{sleep, timeout};

pub(super) const METHOD: &str = "demo.job.submit";
pub(super) const STATUS: &str = "demo.job.status";
pub(super) const CANCEL: &str = "demo.job.cancel";
pub(super) const TIMEOUT_MS: u64 = 5_000;
const MAX_DEADLINE_MS: u64 = 600_000;

#[derive(clap::Args, Debug)]
#[command(group(clap::ArgGroup::new("operation").required(true).args(["job", "status", "cancel"])))]
pub(super) struct Args {
    /// Entire job envelope as JSON
    #[arg(long)]
    job: Option<String>,
    /// Check a job from this pairing without resubmitting it
    #[arg(long, value_name = "JOB_ID")]
    status: Option<String>,
    /// Cancel a job from this pairing
    #[arg(long, value_name = "JOB_ID")]
    cancel: Option<String>,
    /// Total wait and execution budget in milliseconds (default: 100000)
    #[arg(long, requires = "job", value_parser = clap::value_parser!(u64).range(1..=MAX_DEADLINE_MS))]
    timeout_ms: Option<u64>,
    /// Directory containing the isolated supervisor socket and token
    #[arg(long)]
    app_base: Option<PathBuf>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Job {
    job_id: String,
    workflow_id: String,
    workflow_hash: String,
    params: serde_json::Map<String, Value>,
}

impl Job {
    pub(super) fn parse(value: Value) -> Result<Self> {
        let job: Job = serde_json::from_value(value).context("invalid whole-job envelope")?;
        validate_id(&job.job_id)?;
        ensure!(
            job.workflow_id == "reddit/listing",
            "unsupported demo workflow"
        );
        let hash = job.workflow_hash.strip_prefix("sha256:").unwrap_or("");
        ensure!(
            hash.len() == 64
                && hash
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "invalid workflow hash"
        );
        Ok(job)
    }

    fn terminal(&self, result: Value) -> Result<Value> {
        let run: RunResult = serde_json::from_value(result["run_result"].clone())
            .context("invalid extension run result")?;
        ensure!(
            result["job_id"] == self.job_id && run.run_id == self.job_id,
            "mismatched job ID"
        );
        ensure!(
            result["workflow_hash"] == self.workflow_hash && run.workflow_id == self.workflow_id,
            "mismatched workflow identity"
        );
        ensure!(
            run.version == RUN_RESULT_CONTRACT
                && result["status"] == serde_json::to_value(&run.status)?,
            "invalid terminal status or version"
        );
        if run.status == RunStatus::Succeeded {
            ensure!(
                run.error.is_none() && run.output.is_some(),
                "successful job missing output or reporting an error"
            );
        } else {
            ensure!(run.error.is_some(), "failed job missing error");
        }
        let fields = json!({"status": run.status, "output": run.output, "error": run.error});
        let hash = crate::workflow_cache::manifest_content_hash(&fields);
        ensure!(
            result["result_hash"] == format!("sha256:{hash}"),
            "invalid result digest"
        );
        Ok(result)
    }
}

fn validate_id(id: &str) -> Result<()> {
    ensure!(!id.trim().is_empty() && id.len() <= 256, "invalid job ID");
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Submit {
    job: Value,
    deadline_ms: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Control {
    job_id: String,
}

// Pairing survives host/CLI reconnects. Only the authenticated supervisor
// supplies this domain-separated identifier. The extension never sees the token.
pub(super) fn prepare(
    method: &str,
    params: Value,
    token: &str,
    now: u64,
) -> Result<(&'static str, Value)> {
    let digest = Sha256::new()
        .chain_update(b"rzn.desktop.whole-job.v1\0")
        .chain_update(token.as_bytes())
        .finalize();
    let requester = format!("desktop:{digest:x}");
    if method == METHOD {
        let Submit { job, deadline_ms } = serde_json::from_value(params)?;
        let job = Job::parse(job)?;
        ensure!(
            deadline_ms > now && deadline_ms - now <= MAX_DEADLINE_MS,
            "invalid or elapsed job deadline"
        );
        Ok((
            "demo_job_submit",
            json!({"job":job, "requester":requester, "deadline_ms":deadline_ms}),
        ))
    } else {
        let Control { job_id } = serde_json::from_value(params)?;
        validate_id(&job_id)?;
        let cmd = match method {
            STATUS => "demo_job_status",
            CANCEL => "demo_job_cancel",
            _ => anyhow::bail!("unknown demo operation"),
        };
        Ok((cmd, json!({"job_id":job_id, "requester":requester})))
    }
}

pub(super) fn response(payload: &Value, reply: Value) -> Result<Value> {
    let id = payload.get("job_id").unwrap_or(&payload["job"]["job_id"]);
    if reply["error_code"] == "NATIVE_BRIDGE_QUEUE_FULL" {
        return Ok(json!({"job_id":id, "status":"backpressure"}));
    }
    ensure!(
        reply["success"] == true,
        "extension transport failed: {}",
        reply
            .get("error_msg")
            .or_else(|| reply.get("error"))
            .unwrap_or(&Value::Null)
    );
    ensure!(reply["result"]["job_id"] == *id, "mismatched job ID");
    Ok(reply["result"].clone())
}

pub(super) async fn run(args: &Args) -> Result<bool> {
    let config = crate::supervisor::SupervisorConfig {
        app_base: args.app_base.clone(),
    };
    if let Some(id) = args.status.as_ref().or(args.cancel.as_ref()) {
        let method = if args.status.is_some() { STATUS } else { CANCEL };
        let status = crate::supervisor::call(config, method, json!({"job_id":id})).await?;
        let mut view = json!({"job_id":id,"status":status["status"]});
        if status["error_code"] == "worker_interrupted" {
            view["error_code"] = json!("worker_interrupted");
            view["outcome"] = json!("unknown");
        }
        println!("{view}");
        return Ok(status["status"] != "not_found" && status["status"] != "backpressure");
    }
    let input = args.job.as_ref().context("--job required")?;
    let job = Job::parse(serde_json::from_str(input).context("invalid --job JSON")?)?;
    let budget = args.timeout_ms.unwrap_or(100_000);
    let deadline = crate::supervisor::now_ms() + budget;
    let terminal = match timeout(Duration::from_millis(budget), wait(config, &job, deadline)).await {
        Ok(outcome) => outcome?,
        Err(_) => json!({"job_id":job.job_id,"status":"expired","error_code":"deadline_exceeded"}),
    };
    println!("{}", serde_json::to_string(&terminal)?);
    Ok(terminal["status"] == "succeeded")
}

async fn wait(
    config: crate::supervisor::SupervisorConfig,
    job: &Job,
    deadline: u64,
) -> Result<Value> {
    let mut accepted = false;
    let mut previous = String::new();
    loop {
        // Retry submission only on an explicit non-admission. A reconnect
        // after acceptance can query status but must never start another run.
        let (method, params) = if accepted {
            (STATUS, json!({"job_id":job.job_id}))
        } else {
            (METHOD, json!({"job":job,"deadline_ms":deadline}))
        };
        let reply = match crate::supervisor::call(config.clone(), method, params).await {
            Ok(reply) => reply,
            Err(error) if accepted && crate::supervisor::demo_bridge_disconnected(&error) => {
                sleep(Duration::from_millis(250)).await;
                continue;
            }
            Err(error) => return Err(error),
        };
        ensure!(reply["job_id"] == job.job_id, "mismatched job ID");
        let state = reply["status"].as_str().context("missing queue status")?;
        match state {
            "queued" | "running" => accepted = true,
            "backpressure" => {}
            "cancelled" | "expired" | "not_found" | "failed"
                if reply.get("run_result").is_none() =>
            {
                return Ok(reply)
            }
            _ => return job.terminal(reply),
        }
        if state != previous {
            eprintln!("{}: {state}", job.job_id);
            previous = state.to_string();
        }
        sleep(Duration::from_millis(150)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job() -> Job {
        Job::parse(json!({
            "job_id": "local-1",
            "workflow_id": "reddit/listing",
            "workflow_hash": format!("sha256:{}", "1".repeat(64)),
            "params": {"subreddit": "rust", "limit": 2}
        }))
        .unwrap()
    }

    #[test]
    fn submit_rejects_caller_selected_destination() {
        let mut envelope = serde_json::to_value(job()).unwrap();
        envelope["callback_url"] = json!("http://localhost/");
        assert!(Job::parse(envelope).is_err());
    }

    #[test]
    fn queued_local_waits_no_busy() {
        let submit = json!({"job":job(), "deadline_ms":1500});
        let (_, payload) = prepare(METHOD, submit.clone(), "paired", 1000).unwrap();
        let full = json!({"success":false, "error_code":"NATIVE_BRIDGE_QUEUE_FULL"});
        assert_eq!(
            response(&payload, full).unwrap(),
            json!({"job_id":"local-1", "status":"backpressure"})
        );
        assert!(prepare(METHOD, submit.clone(), "paired", 1500).is_err());
        assert_eq!(
            prepare(METHOD, submit, "paired", 1499).unwrap().1,
            payload
        );
        let other = json!({"success":true, "result":{"job_id":"other","status":"queued"}});
        assert!(response(&payload, other).is_err());
    }

    #[test]
    fn cancel_queued_and_reconnect() {
        let closed = anyhow::anyhow!("extension transport failed: native messaging stdin closed by browser");
        assert!(crate::supervisor::demo_bridge_disconnected(&closed));
        let changed = anyhow::anyhow!("demo job queue owner changed");
        assert!(!crate::supervisor::demo_bridge_disconnected(&changed));
        let args = json!({"job_id":"local-1"});
        let (_, submit) = prepare(
            METHOD,
            json!({"job":job(), "deadline_ms":1500}),
            "first",
            1000,
        )
        .unwrap();
        for method in [STATUS, CANCEL] {
            let (_, same) = prepare(method, args.clone(), "first", 1200).unwrap();
            let (_, other) = prepare(method, args.clone(), "second", 1200).unwrap();
            assert_eq!(same["requester"], submit["requester"]);
            assert_ne!(other["requester"], same["requester"]);
            assert!(prepare(method, same, "second", 1200).is_err());
        }
    }

    #[test]
    fn terminal_requires_matching_recipient_and_digest() {
        let job = job();
        let output = json!({"type":"rzn.items/v2","items":[]});
        let hash = crate::workflow_cache::manifest_content_hash(
            &json!({"output":output,"status":"succeeded","error":null}),
        );
        let mut reply = json!({"success":true,"result":{
            "job_id":"local-1","status":"succeeded","workflow_hash":job.workflow_hash,
            "result_hash":format!("sha256:{hash}"),"run_result":{
                "run_id":"local-1","version":RUN_RESULT_CONTRACT,"workflow_id":"reddit/listing","status":"succeeded","output":output
            }
        }});
        assert!(job.terminal(reply["result"].clone()).is_ok());
        reply["result"]["job_id"] = json!("other");
        assert!(job.terminal(reply["result"].clone()).is_err());
        reply["result"]["job_id"] = json!("local-1");
        reply["result"]["run_result"]["output"]["items"] = json!([1]);
        assert!(job.terminal(reply["result"].clone()).is_err());
    }
}
