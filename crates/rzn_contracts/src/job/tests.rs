use super::*;
use crate::fleet::{FleetCatalog, FleetWorkflowFetchResponse};
use crate::workflow::WORKFLOW_CONTRACT;
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

fn fixtures() -> Vec<Value> {
    serde_json::from_str(include_str!("../job_fixtures/roundtrip.json")).unwrap()
}

fn local_envelope() -> JobEnvelope {
    serde_json::from_value(fixtures()[0]["job"].clone()).unwrap()
}

#[test]
fn job_contract_roundtrip() {
    for mut wire in fixtures() {
        let message: JobMessage = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(serde_json::to_value(&message).unwrap(), wire);
        wire["typo"] = json!(true);
        assert!(serde_json::from_value::<JobMessage>(wire).is_err());
    }

    let submit = &fixtures()[0];
    let bytes = serde_json::to_vec(submit).unwrap();
    assert_eq!(
        JobEnvelope::decode_submit(&bytes, JobSource::Local),
        Ok(local_envelope())
    );
    for field in ["source", "reply_to", "reply_address", "callback_url"] {
        let mut wire = submit.clone();
        wire[field] = json!("caller-supplied");
        assert!(
            serde_json::from_value::<JobMessage>(wire).is_err(),
            "message {field}"
        );

        let mut wire = submit.clone();
        wire["job"][field] = json!("caller-supplied");
        assert!(
            serde_json::from_value::<JobMessage>(wire).is_err(),
            "envelope {field}"
        );
    }
    for (field, value) in [
        ("typo", json!(true)),
        ("snapshot", json!("after_step")),
        ("tab_ref", Value::Null),
        ("deadline_ms", json!(MAX_SAFE_INTEGER + 1)),
    ] {
        let mut wire = submit.clone();
        wire["job"]["options"][field] = value;
        assert!(
            serde_json::from_value::<JobMessage>(wire).is_err(),
            "option {field}"
        );
    }
    let mut result = fixtures()[4].clone();
    result["result"]["run_result"]["error"]["typo"] = json!(true);
    assert!(serde_json::from_value::<JobMessage>(result).is_err());
}

#[test]
fn canonical_hash_matches_across_languages() {
    fn collect(root: &Path, dir: &Path, hashes: &mut BTreeMap<String, String>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if entry.file_type().unwrap().is_dir() {
                collect(root, &path, hashes);
            } else if path.extension().is_some_and(|ext| ext == "json") {
                let value: Value = serde_json::from_slice(&fs::read(&path).unwrap())
                    .unwrap_or_else(|e| panic!("{}: {e}", path.display()));
                if value["schema_version"] == WORKFLOW_CONTRACT {
                    let relative = path.strip_prefix(root).unwrap();
                    let relative = relative
                        .to_string_lossy()
                        .replace(std::path::MAIN_SEPARATOR, "/");
                    hashes.insert(relative, manifest_content_hash(&value));
                }
            }
        }
    }

    // Both suites walk the actual workflow tree, so an added, removed or edited
    // manifest requires updating their shared set of pinned digests.
    let pinned: BTreeMap<String, String> =
        serde_json::from_str(include_str!("../job_fixtures/manifest_hashes.json")).unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../workflows");
    let mut actual = BTreeMap::new();
    collect(&root, &root, &mut actual);
    assert!(!actual.is_empty());
    for (path, hash) in &actual {
        assert_eq!(pinned.get(path), Some(hash), "workflow {path}");
    }
    assert_eq!(actual.len(), pinned.len(), "stale workflow hash fixture");

    let edge: Value =
        serde_json::from_str(include_str!("../job_fixtures/canonical_edge.json")).unwrap();
    assert_eq!(
        manifest_content_hash(&edge["value"]),
        edge["hash"].as_str().unwrap()
    );
}

/// The extension reads the same table (`extension/src/fleet/contract.test.ts`).
#[test]
fn only_reads_by_side_effects() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../job_fixtures/only_reads.json")).unwrap();
    for case in cases {
        let classes = case["side_effects"].as_array().unwrap();
        let classes = classes.iter().map(|class| class.as_str().unwrap());
        assert_eq!(
            json!(crate::workflow::only_reads(classes)),
            case["only_reads"],
            "{case}"
        );
    }
}

#[test]
fn manifest_binding_by_source() {
    let local = local_envelope();
    assert_eq!(local.validate(JobSource::Local), Ok(()));
    assert_eq!(
        local.validate(JobSource::Cloud),
        Err(JobValidationError::ManifestForbidden)
    );

    let mut wrong_hash = local.clone();
    wrong_hash.workflow_hash = "0".repeat(64);
    assert_eq!(
        wrong_hash.validate(JobSource::Local),
        Err(JobValidationError::ManifestMismatch)
    );
    let mut wrong_workflow = local.clone();
    wrong_workflow.workflow_id = "fixture/other".into();
    assert_eq!(
        wrong_workflow.validate(JobSource::Local),
        Err(JobValidationError::ManifestMismatch)
    );

    let mut cloud = local;
    cloud.manifest = None;
    assert_eq!(cloud.validate(JobSource::Cloud), Ok(()));
    assert_eq!(
        cloud.validate(JobSource::Local),
        Err(JobValidationError::ManifestRequired)
    );
    let mut raw = serde_json::to_value(cloud).unwrap();
    raw["manifest"] = Value::Null;
    assert!(serde_json::from_value::<JobEnvelope>(raw).is_err());
}

#[test]
fn job_too_large_refused() {
    let mut job = local_envelope();
    job.params.insert("text".into(), json!(""));
    let overhead = job.encode_submit(JobSource::Local).unwrap().len();
    let text_bytes = MAX_JOB_FRAME_BYTES - overhead;
    job.params.insert(
        "text".into(),
        json!("é".repeat(text_bytes / 2) + &"x".repeat(text_bytes % 2)),
    );
    let limit_frame = job.encode_submit(JobSource::Local).unwrap();
    assert_eq!(limit_frame.len(), MAX_JOB_FRAME_BYTES);
    assert_eq!(
        JobEnvelope::decode_submit(&limit_frame, JobSource::Local),
        Ok(job.clone())
    );

    // A two-byte character exceeds the byte limit even though the character
    // count is much lower. Refuse rather than forwarding to the native port.
    let mut over_frame = limit_frame;
    over_frame.push(b' ');
    assert_eq!(
        JobEnvelope::decode_submit(&over_frame, JobSource::Local),
        Err(JobValidationError::JobTooLarge)
    );
    job.params
        .insert("text".into(), json!("é".repeat(text_bytes / 2 + 1)));
    let err = job.encode_submit(JobSource::Local).unwrap_err();
    assert_eq!(err.code(), "job_too_large");
}

#[test]
fn cloud_hash_format_unchanged() {
    // The same manifest as the backend's a3_device_fetch_guards test. Digest
    // pinned with shasum over the production route's sorted compact bytes.
    const CONTENT_HASH: &str = "9384b63e32a6017a12debb9cde97e2f2e663a4f7034ea848fda2deb95bccf07b";
    let manifest =
        json!({"schema_version": WORKFLOW_CONTRACT, "id":"wf.f", "system":"demo", "x":1});
    assert_eq!(manifest_content_hash(&manifest), CONTENT_HASH);
    let catalog: FleetCatalog = serde_json::from_value(json!({
        "catalog_hash": "catalog-revision",
        "workflows": [{"workflow_id": "wf.f", "content_hash": CONTENT_HASH, "status": "active"}]
    }))
    .unwrap();
    let fetched: FleetWorkflowFetchResponse = serde_json::from_value(json!({
        "workflow_id": "wf.f", "content_hash": CONTENT_HASH, "manifest": manifest
    }))
    .unwrap();

    let mut job = JobEnvelope {
        job_id: "from-fleet-poll".to_owned(),
        workflow_id: fetched.workflow_id,
        workflow_hash: fetched.content_hash,
        params: Map::new(),
        options: JobOptions::default(),
        manifest: None,
    };
    let bytes = job.encode_submit(JobSource::Cloud).unwrap();
    let received = JobEnvelope::decode_submit(&bytes, JobSource::Cloud).unwrap();
    assert!(catalog.workflows.iter().any(|entry| {
        entry.workflow_id == received.workflow_id && entry.content_hash == received.workflow_hash
    }));
    assert_eq!(
        received.workflow_hash,
        manifest_content_hash(&fetched.manifest)
    );

    job.workflow_hash = format!("sha256:{}", job.workflow_hash);
    assert_eq!(
        job.validate(JobSource::Cloud),
        Err(JobValidationError::InvalidWorkflowHash)
    );
}
