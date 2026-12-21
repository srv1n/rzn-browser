//! What a failed run reports about itself: the typed step failure and the report context
//! (system, workflow, version, step, normalized error). Pure: no file, env or network use.

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::error::Error;
use std::fmt;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowFailureReportContext {
    pub product: String,
    pub flow_kind: String,
    pub system: String,
    pub workflow: String,
    pub version: String,
    pub step: String,
    pub error: String,
    pub app_version: String,
    pub platform: String,
}

#[derive(Debug, Clone)]
pub struct WorkflowRunFailure {
    pub message: String,
    /// Stable machine-readable error code returned by the browser bridge, when
    /// one exists. Keep this separate from the prose report classification.
    pub error_code: Option<String>,
    /// How long the site asked to wait, when the failed step said so.
    pub retry_after_s: Option<u64>,
    pub report_context: WorkflowFailureReportContext,
    pub failing_step_index: usize,
    pub failure_capture: Option<Value>,
    pub classification_message: String,
}

impl fmt::Display for WorkflowRunFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(code) = self.error_code.as_deref() {
            write!(f, "{}: {}", code, self.message)
        } else {
            f.write_str(&self.message)
        }
    }
}

impl Error for WorkflowRunFailure {}

pub fn platform_family() -> &'static str {
    if cfg!(target_arch = "wasm32") {
        "unknown"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

pub fn build_failure_context(
    workflow: &Value,
    workflow_path: &Path,
    step: &Value,
    step_index: usize,
    raw_error: &str,
) -> WorkflowFailureReportContext {
    build_failure_context_for_platform(
        workflow,
        workflow_path,
        step,
        step_index,
        raw_error,
        platform_family(),
    )
}

pub(super) fn build_failure_context_for_platform(
    workflow: &Value,
    workflow_path: &Path,
    step: &Value,
    step_index: usize,
    raw_error: &str,
    platform: &str,
) -> WorkflowFailureReportContext {
    let step_type = step.get("type").and_then(Value::as_str).unwrap_or("step");
    let system = derive_system(workflow, workflow_path);
    let workflow_id = derive_workflow_id(workflow, &system, workflow_path);
    let version = workflow
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("sha256:{}", sha256_short(workflow)));
    let step = step
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(safe_slug)
        .unwrap_or_else(|| format!("step_{}_{}", step_index + 1, safe_slug(step_type)));

    WorkflowFailureReportContext {
        product: "rzn-browser".to_string(),
        flow_kind: "workflow".to_string(),
        system,
        workflow: workflow_id,
        version,
        step,
        error: normalize_workflow_error(raw_error, step_type),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: platform.to_owned(),
    }
}

pub fn normalize_workflow_error(raw_error: &str, step_type: &str) -> String {
    let raw = raw_error.to_lowercase();
    let step = step_type.to_lowercase();

    if raw.contains("captcha") || raw.contains("anti-bot") || raw.contains("anti bot") {
        return "blocked_by_captcha".to_string();
    }
    if raw.contains("login")
        || raw.contains("sign in")
        || raw.contains("signin")
        || raw.contains("authentication required")
        || raw.contains("auth required")
    {
        return "auth_required".to_string();
    }
    if raw.contains("native-host bridge is not connected")
        || raw.contains("native host is not connected")
        || raw.contains("no native host")
    {
        return "native_host_disconnected".to_string();
    }
    if raw.contains("timeout") || raw.contains("timed out") {
        return "timeout".to_string();
    }
    if raw.contains("native host") || raw.contains("native-host") {
        return "native_host_disconnected".to_string();
    }
    if raw.contains("extension")
        || raw.contains("receiving end does not exist")
        || raw.contains("could not establish connection")
    {
        return "extension_disconnected".to_string();
    }
    if raw.contains("not clickable")
        || raw.contains("not actionable")
        || raw.contains("not interactable")
        || raw.contains("disabled")
    {
        return "element_not_clickable".to_string();
    }
    if raw.contains("navigation")
        || raw.contains("navigate")
        || raw.contains("page load")
        || raw.contains("net::")
    {
        return "navigation_failed".to_string();
    }
    if raw.contains("not found")
        || raw.contains("missing")
        || raw.contains("no element")
        || raw.contains("selector")
        || raw.contains("target")
    {
        if raw.contains("button") || step.contains("button") || step.contains("click") {
            return "button_not_found".to_string();
        }
        if raw.contains("input")
            || step.contains("input")
            || step.contains("fill")
            || step.contains("type")
        {
            return "input_not_found".to_string();
        }
        return "element_not_found".to_string();
    }

    "unknown_failure".to_string()
}

pub fn derive_system(workflow: &Value, path: &Path) -> String {
    if let Some(id) = workflow.get("id").and_then(Value::as_str) {
        if let Some((system, _)) = id.split_once('/') {
            let slug = safe_slug(system);
            if !slug.is_empty() {
                return slug;
            }
        }
    }
    path.parent()
        .and_then(Path::file_name)
        .and_then(|value| value.to_str())
        .map(safe_slug)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

pub fn derive_workflow_id(workflow: &Value, system: &str, path: &Path) -> String {
    if let Some(id) = workflow.get("id").and_then(Value::as_str) {
        let trimmed = id.trim();
        if !trimmed.is_empty() {
            let cleaned = trimmed
                .split('/')
                .map(safe_slug)
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join("/");
            if cleaned.contains('/') {
                return cleaned;
            }
            if !cleaned.is_empty() {
                return format!("{system}/{cleaned}");
            }
        }
    }

    let name = path
        .file_stem()
        .and_then(|value| value.to_str())
        .map(safe_slug)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "workflow".to_string());
    format!("{system}/{name}")
}

pub fn safe_slug(value: &str) -> String {
    let mut out = String::new();
    let mut last_sep = false;
    for ch in value.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            last_sep = false;
        } else if (ch == '-' || ch == '_') && !last_sep {
            out.push(ch);
            last_sep = true;
        } else if !last_sep {
            out.push('_');
            last_sep = true;
        }
    }
    out.trim_matches('_').trim_matches('-').to_string()
}

pub fn sha256_short(workflow: &Value) -> String {
    let bytes = serde_json::to_vec(workflow).unwrap_or_default();
    let digest = Sha256::digest(bytes);
    hex::encode(&digest[..8])
}
