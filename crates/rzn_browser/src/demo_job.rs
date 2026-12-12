//! Feature-gated client for the isolated whole-job demonstration.
use anyhow::{ensure, Context, Result};
use rzn_contracts::workflow::{RunResult, RunStatus, RUN_RESULT_CONTRACT};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;

pub(super) const METHOD: &str = "demo.job.submit";
pub(super) const TIMEOUT_MS: u64 = 100_000;

#[derive(clap::Args, Debug)]
pub(super) struct Args {
    /// Entire job envelope as JSON
    #[arg(long)]
    job: String,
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
        ensure!(!job.job_id.trim().is_empty(), "empty job ID");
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

    pub(super) fn terminal(&self, reply: Value) -> Result<Value> {
        ensure!(
            reply["success"] == true,
            "extension transport failed: {}",
            reply
                .get("error_msg")
                .or_else(|| reply.get("error"))
                .unwrap_or(&Value::Null)
        );
        let result = reply
            .get("result")
            .context("missing extension job result")?;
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
        Ok(result.clone())
    }
}

pub(super) async fn run(args: &Args) -> Result<bool> {
    let job = Job::parse(serde_json::from_str(&args.job).context("invalid --job JSON")?)?;
    let config = crate::supervisor::SupervisorConfig {
        app_base: args.app_base.clone(),
    };
    let terminal = crate::supervisor::call(config, METHOD, serde_json::to_value(job)?).await?;
    println!("{}", serde_json::to_string(&terminal)?);
    Ok(terminal["status"] == "succeeded")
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
        assert!(job.terminal(reply.clone()).is_ok());
        reply["result"]["job_id"] = json!("other");
        assert!(job.terminal(reply.clone()).is_err());
        reply["result"]["job_id"] = json!("local-1");
        reply["result"]["run_result"]["output"]["items"] = json!([1]);
        assert!(job.terminal(reply).is_err());
    }
}
