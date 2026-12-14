//! Pull local artifacts only from the bridge that owns this terminal reply.
//! The CLI reads oversized results from disk; they never re-enter a 16 MiB frame.
use super::{BridgeTarget, SupervisorState};
use anyhow::{ensure, Context, Result};
use rzn_contracts::job::{is_content_hash, manifest_content_hash, JobArtifactKind, JobArtifactRef};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tokio::fs;

const CHUNK_BYTES: usize = 512 * 1024;
const MAX_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;

fn file_name(artifact: &JobArtifactRef) -> Result<String> {
    use JobArtifactKind::*;
    let extension = match (artifact.kind, artifact.media_type.as_deref()) {
        (Screenshot, Some("image/png")) => "png",
        (Screenshot, Some("image/jpeg")) => "jpg",
        (Screenshot, Some("image/webp")) => "webp",
        (Snapshot | OversizeOutput, Some("application/json")) => "json",
        _ => anyhow::bail!("invalid artifact media type"),
    };
    let stem: String = artifact
        .id
        .chars()
        .take(200)
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    Ok(format!("{stem}.{extension}"))
}

struct Transfer<'a> {
    state: &'a SupervisorState,
    bridge_id: &'a str,
    requester: &'a str,
    job_id: &'a str,
}

impl Transfer<'_> {
    async fn read(&self, artifact: &JobArtifactRef) -> Result<Vec<u8>> {
        let size = artifact.byte_count.context("missing artifact size")? as usize;
        let mut bytes = Vec::with_capacity(size);
        while bytes.len() < size {
            let offset = bytes.len();
            let mut reply = self
                .state
                .try_call_native_bridge_raw_inner(
                    "job_artifact_read",
                    json!({"requester":self.requester, "job_id":self.job_id,
                    "artifact_id":artifact.id, "offset":offset}),
                    None,
                    Some(5_000),
                    None,
                    false,
                    BridgeTarget::BridgeId(self.bridge_id.to_owned()),
                )
                .await?
                .context("artifact bridge disconnected")?;
            ensure!(reply["success"] == true, "artifact transfer refused");
            let chunk = &mut reply["result"];
            let actual: JobArtifactRef = serde_json::from_value(chunk["artifact"].take())?;
            let length = (size - offset).min(CHUNK_BYTES);
            ensure!(
                actual == *artifact
                    && chunk["offset"] == offset
                    && chunk["done"] == (offset + length == size),
                "mismatched artifact chunk"
            );
            let encoded = chunk["bytes_b64"]
                .as_str()
                .context("missing artifact bytes")?;
            ensure!(
                encoded.len() == length.div_ceil(3) * 4,
                "invalid artifact chunk length"
            );
            let part = crate::base64_decode_standard(encoded)?;
            ensure!(part.len() == length, "invalid artifact byte count");
            bytes.extend_from_slice(&part);
        }
        ensure!(
            artifact.sha256.as_deref() == Some(hex::encode(Sha256::digest(&bytes)).as_str()),
            "artifact digest mismatch"
        );
        Ok(bytes)
    }
}

// Rewrite only fields the runner uses as references. A matching string in page
// content or arbitrary workflow output is data, not a path to substitute.
fn resolve_paths(run: &mut Value, paths: &HashMap<String, String>) -> bool {
    let mut changed = false;
    for (pointer, field) in [
        ("/artifacts", "uri"),
        ("/output/artifacts/screenshots", "path"),
    ] {
        if let Some(entries) = run.pointer_mut(pointer).and_then(Value::as_array_mut) {
            for entry in entries {
                if let Some(path) = entry[field].as_str().and_then(|uri| paths.get(uri)) {
                    entry[field] = Value::String(path.clone());
                    changed = true;
                }
            }
        }
    }
    changed
}

// Publish the files together only after the full result and every chunk verify.
// A reconnect must not replace an earlier run's artifacts or follow a symlink.
async fn publish(dir: &Path, files: &[(PathBuf, Vec<u8>)]) -> Result<()> {
    let root = dir.parent().context("missing artifact root")?;
    fs::create_dir_all(root).await?;
    ensure!(
        fs::symlink_metadata(root).await?.is_dir(),
        "invalid artifact root"
    );
    if fs::try_exists(dir).await? {
        ensure!(
            fs::symlink_metadata(dir).await?.is_dir(),
            "invalid artifact directory"
        );
        for (name, data) in files {
            let path = dir.join(name);
            let meta = fs::symlink_metadata(&path).await?;
            ensure!(
                meta.is_file() && meta.len() == data.len() as u64 && fs::read(path).await? == *data,
                "artifact path conflict"
            );
        }
        return Ok(());
    }
    let staging = root.join(format!(".transfer-{}", uuid::Uuid::new_v4()));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(&staging).await?;
    let result = async {
        for (name, data) in files {
            fs::write(staging.join(name), data).await?;
        }
        fs::rename(&staging, dir).await
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_dir_all(staging).await;
    }
    Ok(result?)
}

pub(super) async fn materialize(
    state: &SupervisorState,
    bridge_id: &str,
    requester: &str,
    message: &mut Value,
) -> Result<()> {
    let job_id = message["job_id"].as_str().context("missing job ID")?;
    let transfer = Transfer {
        state,
        bridge_id,
        requester,
        job_id,
    };
    let result = &message["result"];
    let shell = &result["run_result"];
    ensure!(shell["run_id"] == job_id, "mismatched artifact run");
    let dir = state.run_store.artifacts_dir(job_id);
    let mut refs: Vec<JobArtifactRef> = serde_json::from_value(result["artifacts"].clone())?;
    let mut paths = HashMap::new();
    let mut names = HashSet::new();
    let mut ids = HashSet::new();
    let mut total = 0;
    let mut spill = None;
    let mut files = Vec::new();
    for (i, item) in refs.iter().enumerate() {
        let size = item.byte_count.context("missing artifact size")?;
        ensure!((1..=MAX_BYTES).contains(&size), "result_too_large");
        total += size;
        ensure!(total <= MAX_TOTAL_BYTES, "artifact_store_full");
        ensure!(
            !item.id.is_empty()
                && ids.insert(item.id.clone())
                && item.uri.starts_with("rzn-artifact:")
                && item.sha256.as_deref().is_some_and(is_content_hash),
            "invalid artifact reference"
        );
        if item.kind == JobArtifactKind::OversizeOutput {
            ensure!(spill.replace(i).is_none(), "duplicate spilled result");
        }
        let name = file_name(item)?;
        ensure!(
            names.insert(name.to_ascii_lowercase()),
            "ambiguous artifact names"
        );
        let path = dir.join(&name);
        ensure!(
            paths
                .insert(item.uri.clone(), path.to_string_lossy().into_owned())
                .is_none(),
            "duplicate artifact URI"
        );
        files.push((PathBuf::from(name), Vec::new()));
    }

    // The digest always describes the original full JSON, never just its shell.
    let mut run = if let Some(i) = spill {
        files[i].1 = transfer.read(&refs[i]).await?;
        let full: Value = serde_json::from_slice(&files[i].1)?;
        ensure!(
            ["version", "run_id", "workflow_id", "status"]
                .iter()
                .all(|&key| full[key] == shell[key]),
            "mismatched spilled result"
        );
        full
    } else {
        shell.clone()
    };
    let mut digest = manifest_content_hash(&run);
    ensure!(result["result_hash"] == digest, "result digest mismatch");

    for (i, item) in refs.iter_mut().enumerate() {
        if Some(i) != spill {
            files[i].1 = transfer.read(item).await?;
        }
        item.uri = paths[&item.uri].clone();
    }
    let mut changed = resolve_paths(&mut run, &paths);
    // The CLI prints RunResult, not the transport envelope. Expose captured
    // snapshot files alongside the runner's screenshot references.
    for snapshot in refs.iter().filter(|r| r.kind == JobArtifactKind::Snapshot) {
        if run.get("artifacts").is_none() {
            run["artifacts"] = json!([]);
        }
        let artifacts = run["artifacts"]
            .as_array_mut()
            .context("invalid run artifacts")?;
        let mut reference = serde_json::to_value(snapshot)?;
        reference["kind"] = json!("json");
        artifacts.push(reference);
        changed = true;
    }
    if changed {
        digest = manifest_content_hash(&run);
        if let Some(i) = spill {
            let bytes = serde_json::to_vec(&run)?;
            ensure!(bytes.len() as u64 <= MAX_BYTES, "result_too_large");
            refs[i].sha256 = Some(hex::encode(Sha256::digest(&bytes)));
            refs[i].byte_count = Some(bytes.len() as u64);
            files[i].1 = bytes;
        }
    }
    let artifacts = serde_json::to_value(refs)?;
    publish(&dir, &files).await?;
    let result = &mut message["result"];
    if spill.is_none() {
        result["run_result"] = run;
    }
    result["result_hash"] = Value::String(digest);
    result["artifacts"] = artifacts;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::SupervisorConfig;
    use tokio::sync::mpsc;

    fn terminal(run: Value, artifact: Value) -> Value {
        json!({"type":"job_status_reply", "job_id":"job", "status":"succeeded",
            "result":{"artifacts":[artifact], "run_result":run, "result_hash":manifest_content_hash(&run)}})
    }

    fn fixture() -> SupervisorState {
        let base = std::env::temp_dir().join(format!("rzn-artifacts-{}", uuid::Uuid::new_v4()));
        SupervisorState::new(SupervisorConfig {
            app_base: Some(base),
        })
    }

    // Exercise the real bridge request correlation, not a substitute file reader.
    async fn transfer(
        state: &SupervisorState,
        terminal: &mut Value,
        chunks: Vec<String>,
    ) -> Result<()> {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (other, mut unrelated) = mpsc::unbounded_channel();
        let epoch = state.register_native_bridge("owner".into(), tx).await;
        state.register_native_bridge("other".into(), other).await;
        let artifact = terminal["result"]["artifacts"][0].clone();
        let count = chunks.len();
        let serve = async {
            for (i, encoded) in chunks.into_iter().enumerate() {
                let frame: Value = serde_json::from_slice(&rx.recv().await.unwrap()).unwrap();
                let params = &frame["params"];
                assert_eq!(params["cmd"], "job_artifact_read");
                assert_eq!(params["payload"]["requester"], "paired");
                assert_eq!(params["payload"]["job_id"], "job");
                assert_eq!(params["payload"]["artifact_id"], artifact["id"]);
                assert_eq!(params["payload"]["offset"], i * CHUNK_BYTES);
                let reply = json!({"jsonrpc":"2.0", "id":frame["id"], "result":{"success":true,
                    "result":{"artifact":artifact, "offset":i * CHUNK_BYTES,
                        "bytes_b64":encoded, "done":i + 1 == count}}});
                assert!(
                    state
                        .complete_native_bridge_response("owner", epoch, &reply)
                        .await
                );
            }
        };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(30), async {
            tokio::join!(materialize(state, "owner", "paired", terminal), serve)
        })
        .await
        .unwrap();
        assert!(unrelated.try_recv().is_err());
        result
    }

    fn shot() -> Value {
        let uri = "rzn-artifact:a";
        let run = json!({"version":"rzn.run_result","run_id":"job", "workflow_id":"x/test",
            "status":"succeeded", "output":{"title":uri,"artifacts":{"screenshots":[{"path":uri}]}},
            "artifacts":[{"id":"../shot","kind":"screenshot","uri":uri}]});
        terminal(
            run,
            json!({"id":"../shot","uri":uri, "kind":"screenshot",
            "media_type":"image/png","byte_count":8, "sha256":hex::encode(Sha256::digest(b"\x89PNG\r\n\x1a\n"))}),
        )
    }

    #[tokio::test]
    async fn screenshot_artifact_roundtrip() {
        let state = fixture();
        let mut message = shot();
        transfer(&state, &mut message, vec!["iVBORw0KGgo=".into()])
            .await
            .unwrap();
        let result = &message["result"];
        let run = &result["run_result"];
        let path = state.run_store.artifacts_dir("job").join("___shot.png");
        assert_eq!(fs::read(&path).await.unwrap(), b"\x89PNG\r\n\x1a\n");
        assert_eq!(result["artifacts"][0]["uri"], json!(path));
        assert_eq!(run["artifacts"][0]["uri"], json!(path));
        assert_eq!(
            run["output"]["artifacts"]["screenshots"][0]["path"],
            json!(path)
        );
        assert_eq!(run["output"]["title"], "rzn-artifact:a");
        assert_eq!(result["result_hash"], manifest_content_hash(run));
        fs::remove_dir_all(&state.paths.app_base).await.unwrap();
    }

    #[tokio::test]
    async fn rejects_corrupt_bytes_and_bad_terminal_digest_before_publication() {
        let state = fixture();
        let mut message = shot();
        let original = message.clone();
        assert!(transfer(&state, &mut message, vec!["AAAAAAAAAAA=".into()])
            .await
            .is_err());
        assert_eq!(message, original);
        message["result"]["run_result"]["output"]["title"] = json!("tampered");
        assert!(materialize(&state, "owner", "paired", &mut message)
            .await
            .unwrap_err()
            .to_string()
            .contains("result digest"));
        assert!(!state.run_store.artifacts_dir("job").exists());
        fs::remove_dir_all(&state.paths.app_base).await.unwrap();
    }

    #[tokio::test]
    async fn snapshot_file_reaches_cli_run_artifacts() {
        let state = fixture();
        let mut message = terminal(
            json!({"version":"rzn.run_result","run_id":"job","workflow_id":"x/test","status":"succeeded"}),
            json!({"id":"snapshot","kind":"snapshot","uri":"rzn-artifact:s",
                "media_type":"application/json","byte_count":2,"sha256":hex::encode(Sha256::digest(b"{}"))}),
        );
        transfer(&state, &mut message, vec!["e30=".into()])
            .await
            .unwrap();
        let result = &message["result"];
        let snapshot = &result["run_result"]["artifacts"][0];
        assert_eq!(snapshot["kind"], "json");
        assert_eq!(snapshot["uri"], result["artifacts"][0]["uri"]);
        assert_eq!(
            fs::read(snapshot["uri"].as_str().unwrap()).await.unwrap(),
            b"{}"
        );
        assert_eq!(
            result["result_hash"],
            manifest_content_hash(&result["run_result"])
        );
        fs::remove_dir_all(&state.paths.app_base).await.unwrap();
    }

    #[tokio::test]
    async fn large_result_spills_to_artifact() {
        // 16 full chunks, with JSON closing bytes in a final short chunk.
        // Keeping this exact wire form (including whitespace) checks byte identity.
        let prefix = r#"  {"version":"rzn.run_result","run_id":"job","workflow_id":"x/test","status":"succeeded","output":""#;
        let bytes = format!(
            "{prefix}{}\"}}",
            "A".repeat(16 * CHUNK_BYTES - prefix.len())
        )
        .into_bytes();
        let full: Value = serde_json::from_slice(&bytes).unwrap();
        let mut chunks = vec!["QUFB".repeat(CHUNK_BYTES / 3) + "QUE="; 16];
        chunks[0].replace_range(..prefix.len() / 3 * 4,
            "ICB7InZlcnNpb24iOiJyem4ucnVuX3Jlc3VsdCIsInJ1bl9pZCI6ImpvYiIsIndvcmtmbG93X2lkIjoieC90ZXN0Iiwic3RhdHVzIjoic3VjY2VlZGVkIiwib3V0cHV0Ijoi");
        chunks.push("In0=".into());

        let state = fixture();
        let mut message = terminal(
            json!({"version":"rzn.run_result","run_id":"job",
            "workflow_id":"x/test","status":"succeeded"}),
            json!({"id":"result",
            "uri":"rzn-artifact:r", "kind":"oversize_output", "media_type":"application/json",
            "byte_count":bytes.len(),"sha256":hex::encode(Sha256::digest(&bytes))}),
        );
        message["result"]["result_hash"] = json!(manifest_content_hash(&full));
        transfer(&state, &mut message, chunks).await.unwrap();
        let result = &message["result"];
        assert!(result["run_result"].get("output").is_none());
        let path = result["artifacts"][0]["uri"].as_str().unwrap();
        assert_eq!(fs::read(path).await.unwrap(), bytes);
        assert_eq!(result["result_hash"], manifest_content_hash(&full));
        message["result"]["artifacts"][0]["byte_count"] = json!(MAX_BYTES + 1);
        assert_eq!(
            materialize(&state, "owner", "paired", &mut message)
                .await
                .unwrap_err()
                .to_string(),
            "result_too_large"
        );
        fs::remove_dir_all(&state.paths.app_base).await.unwrap();
    }
}
