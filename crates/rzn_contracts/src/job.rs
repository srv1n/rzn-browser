//! Whole jobs submitted by an authenticated local transport or the fleet poll.
//! The transport owns the source and reply routing; neither is wire data.

use crate::workflow::RunResult;
use serde::{de::Error as _, Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::fmt;

/// Chrome's host-to-extension limit, excluding the four-byte length prefix.
/// The inline manifest shares this budget with params, options and framing JSON.
pub const MAX_JOB_FRAME_BYTES: usize = 1024 * 1024;
/// Spill large local results to an artifact before the 16 MiB supervisor frame limit.
pub const MAX_INLINE_LOCAL_RESULT_BYTES: usize = 8 * 1024 * 1024;
/// Preserve the existing fleet result privacy limit.
pub const MAX_INLINE_CLOUD_RESULT_BYTES: usize = 512 * 1024;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobSource {
    Local,
    Cloud,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct JobEnvelope {
    pub job_id: String,
    pub workflow_id: String,
    /// Bare lowercase SHA-256, identical to the fleet catalog's content hash.
    pub workflow_hash: String,
    pub params: Map<String, Value>,
    pub options: JobOptions,
    /// Exact manifest JSON, present only on the local transport. Keep as JSON so
    /// the digest includes every manifest field without a typed reserialization.
    #[serde(
        default,
        deserialize_with = "present_object",
        skip_serializing_if = "Option::is_none"
    )]
    pub manifest: Option<Value>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct JobOptions {
    /// Absolute Unix time in milliseconds. Omit for a run without a deadline.
    #[serde(
        default,
        deserialize_with = "present_uint",
        skip_serializing_if = "Option::is_none"
    )]
    pub deadline_ms: Option<u64>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub snapshot: Option<JobSnapshot>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub keep_tab_open: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub tab_ref: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub screenshots: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub approval_mode: Option<JobApprovalMode>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub continue_on_timeout: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present_uint",
        skip_serializing_if = "Option::is_none"
    )]
    pub step_rpc_grace_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "kebab-case")]
pub enum JobSnapshot {
    None,
    AfterStep,
    OnError,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum JobApprovalMode {
    AskUser,
    Notify,
    AutoContinue,
    Noop,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Expired,
    Interrupted,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct JobResult {
    pub run_result: RunResult,
    pub workflow_hash: String,
    pub result_hash: String,
    pub artifacts: Vec<JobArtifactRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct JobArtifactRef {
    pub id: String,
    pub kind: JobArtifactKind,
    pub uri: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub media_type: Option<String>,
    #[serde(
        default,
        deserialize_with = "present_uint",
        skip_serializing_if = "Option::is_none"
    )]
    pub byte_count: Option<u64>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum JobArtifactKind {
    Screenshot,
    Snapshot,
    OversizeOutput,
}

/// The tagged records carry a job ID, never a reply address. The transport
/// associates records with their authenticated connection or fleet lease.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum JobMessage {
    JobSubmit {
        job: JobEnvelope,
    },
    JobStatus {
        job_id: String,
    },
    JobCancel {
        job_id: String,
    },
    /// Admission acknowledgement, without the completed result.
    JobSubmitReply {
        job_id: String,
        status: JobStatus,
    },
    JobStatusReply {
        job_id: String,
        status: JobStatus,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        result: Option<JobResult>,
    },
    JobCancelReply {
        job_id: String,
        status: JobStatus,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        result: Option<JobResult>,
    },
    JobEvent {
        job_id: String,
        status: JobStatus,
        event: Map<String, Value>,
    },
    JobError {
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        job_id: Option<String>,
        code: String,
        message: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobValidationError {
    InvalidJob,
    InvalidWorkflowHash,
    ManifestRequired,
    ManifestForbidden,
    ManifestMismatch,
    JobTooLarge,
}

impl JobValidationError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidJob => "invalid_job",
            Self::InvalidWorkflowHash => "invalid_workflow_hash",
            Self::ManifestRequired => "manifest_required",
            Self::ManifestForbidden => "manifest_forbidden",
            Self::ManifestMismatch => "manifest_mismatch",
            Self::JobTooLarge => "job_too_large",
        }
    }
}

impl fmt::Display for JobValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for JobValidationError {}

impl JobEnvelope {
    /// Validate and encode the complete tagged submit message. If a transport
    /// wraps this message with additional JSON, it must check that frame too.
    pub fn encode_submit(&self, source: JobSource) -> Result<Vec<u8>, JobValidationError> {
        #[derive(Serialize)]
        struct Submit<'a> {
            r#type: &'static str,
            job: &'a JobEnvelope,
        }
        let bytes = serde_json::to_vec(&Submit {
            r#type: "job_submit",
            job: self,
        })
        .map_err(|_| JobValidationError::InvalidJob)?;
        check_job_frame_size(bytes.len())?;
        self.validate_binding(source)?;
        Ok(bytes)
    }

    /// Reject oversized raw requests before parsing them, including the original
    /// envelope whitespace and framing, then bind the manifest to its source.
    pub fn decode_submit(frame: &[u8], source: JobSource) -> Result<Self, JobValidationError> {
        check_job_frame_size(frame.len())?;
        let JobMessage::JobSubmit { job } =
            serde_json::from_slice(frame).map_err(|_| JobValidationError::InvalidJob)?
        else {
            return Err(JobValidationError::InvalidJob);
        };
        job.validate_binding(source)?;
        Ok(job)
    }

    /// For an already parsed envelope (e.g. a cloud adapter), the caller supplies
    /// the authenticated source. This checks the same encoded frame as submission.
    pub fn validate(&self, source: JobSource) -> Result<(), JobValidationError> {
        self.encode_submit(source).map(|_| ())
    }

    fn validate_binding(&self, source: JobSource) -> Result<(), JobValidationError> {
        use JobValidationError::*;

        if self.job_id.trim().is_empty()
            || self.workflow_id.trim().is_empty()
            || [self.options.deadline_ms, self.options.step_rpc_grace_ms]
                .into_iter()
                .flatten()
                .any(|n| n > MAX_SAFE_INTEGER)
        {
            return Err(InvalidJob);
        }
        if !is_content_hash(&self.workflow_hash) {
            return Err(InvalidWorkflowHash);
        }
        match (source, &self.manifest) {
            (JobSource::Cloud, Some(_)) => Err(ManifestForbidden),
            (JobSource::Cloud, None) => Ok(()),
            (JobSource::Local, None) => Err(ManifestRequired),
            (JobSource::Local, Some(manifest)) => {
                if manifest.get("id").and_then(Value::as_str) != Some(self.workflow_id.as_str())
                    || manifest_content_hash(manifest) != self.workflow_hash
                {
                    return Err(ManifestMismatch);
                }
                Ok(())
            }
        }
    }
}

pub fn check_job_frame_size(bytes: usize) -> Result<(), JobValidationError> {
    if bytes > MAX_JOB_FRAME_BYTES {
        return Err(JobValidationError::JobTooLarge);
    }
    Ok(())
}

/// Recursively sort object keys by UTF-8 byte order, retain array order, and
/// serialize as compact JSON. This is the existing fleet catalog identity rule,
/// independent of serde_json's `preserve_order` feature.
pub fn canonical_json_bytes(value: &Value) -> Vec<u8> {
    fn sort_keys(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let mut entries: Vec<_> = map.iter().collect();
                entries.sort_unstable_by(|(a, _), (b, _)| a.cmp(b));
                Value::Object(
                    entries
                        .into_iter()
                        .map(|(k, v)| (k.clone(), sort_keys(v)))
                        .collect(),
                )
            }
            Value::Array(items) => Value::Array(items.iter().map(sort_keys).collect()),
            value => value.clone(),
        }
    }

    // Serializing a Value into bytes cannot fail; keep the cache's no-panic behavior.
    serde_json::to_vec(&sort_keys(value)).unwrap_or_default()
}

pub fn manifest_content_hash(value: &Value) -> String {
    format!("{:x}", Sha256::digest(canonical_json_bytes(value)))
}

pub fn is_content_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

/// Omission is permitted where marked. JSON null is a present value and must
/// still pass the field's type check (including on an otherwise forbidden field).
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(de: D) -> Result<Option<T>, D::Error> {
    T::deserialize(de).map(Some)
}

fn present_object<'de, D: Deserializer<'de>>(de: D) -> Result<Option<Value>, D::Error> {
    Map::<String, Value>::deserialize(de).map(|map| Some(Value::Object(map)))
}

fn present_uint<'de, D: Deserializer<'de>>(de: D) -> Result<Option<u64>, D::Error> {
    let number = serde_json::Number::deserialize(de)?;
    if let Some(n) = number.as_u64().filter(|&n| n <= MAX_SAFE_INTEGER) {
        return Ok(Some(n));
    }
    if let Some(n) = number.as_f64() {
        if n >= 0.0 && n <= MAX_SAFE_INTEGER as f64 && n.fract() == 0.0 {
            return Ok(Some(n as u64));
        }
    }
    Err(D::Error::custom("expected a nonnegative safe integer"))
}

#[cfg(test)]
mod tests;
