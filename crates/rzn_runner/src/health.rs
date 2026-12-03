//! Failure classes and fingerprints for a run's `failure_summary` (the fleet groups failures
//! by fingerprint). Pure: shared by the CLI, the supervisor and the extension.

use rzn_contracts::workflow::FailureSummary;
use serde::Serialize;
use sha2::{Digest, Sha256};

/// A workflow marks a bot challenge with this text in its error message.
pub const CHALLENGE_MARKER: &str = "site_challenge";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorClass {
    SelectorNotFound,
    Timeout,
    Navigation,
    AuthWall,
    SiteChallenge,
    PopupBlocked,
    EngineError,
    Cancelled,
    /// The run's browser profile was not connected (closed mid-run, spec 14.3): the fleet
    /// returns the job without spending an attempt and does not pace the site.
    BrowserUnavailable,
    Unknown,
}

impl ErrorClass {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SelectorNotFound => "selector_not_found",
            Self::Timeout => "timeout",
            Self::Navigation => "navigation",
            Self::AuthWall => "auth_wall",
            Self::SiteChallenge => "site_challenge",
            Self::PopupBlocked => "popup_blocked",
            Self::EngineError => "engine_error",
            Self::Cancelled => "cancelled",
            Self::BrowserUnavailable => rzn_contracts::fleet::BROWSER_UNAVAILABLE,
            Self::Unknown => "unknown",
        }
    }
}

pub fn classify_error(code: &str, message: &str) -> ErrorClass {
    let text = format!("{code} {message}").to_ascii_lowercase();
    // A workflow marks a bot challenge with `CHALLENGE_MARKER` in its message;
    // the page text around it may mention navigation or timeouts, so it is read first.
    if text.contains(CHALLENGE_MARKER) {
        ErrorClass::SiteChallenge
    } else if text.contains("browser_instance_not_connected") {
        ErrorClass::BrowserUnavailable
    } else if (text.contains("selector") && (text.contains("not found") || text.contains("missing")))
        // A step that waits for an element and runs out of time found no element: the page
        // changed under the workflow, not a slow site (the fleet weighs a timeout half).
        || text.contains("wait_for_element")
    {
        ErrorClass::SelectorNotFound
    } else if text.contains("timeout") || text.contains("timed out") || text.contains("deadline") {
        ErrorClass::Timeout
    } else if text.contains("navigation") || text.contains("navigate") || text.contains("net::err")
    {
        ErrorClass::Navigation
    } else if text.contains("auth wall")
        || text.contains("login required")
        || text.contains("unauthorized")
    {
        ErrorClass::AuthWall
    } else if text.contains("popup") && text.contains("block") {
        ErrorClass::PopupBlocked
    } else if text.contains("cancel") || text.contains("abort") {
        ErrorClass::Cancelled
    } else if text.contains("engine") || text.contains("javascript") || text.contains("browser") {
        ErrorClass::EngineError
    } else {
        ErrorClass::Unknown
    }
}

pub fn fingerprint(workflow_hash: &str, step: Option<usize>, class: ErrorClass) -> String {
    let raw = format!(
        "{workflow_hash}:{}:{}",
        step.map(|v| v.to_string()).unwrap_or_default(),
        class.as_str()
    );
    hex::encode(Sha256::digest(raw.as_bytes()))[..16].to_string()
}

pub fn failure_summary(
    workflow_hash: &str,
    step: Option<usize>,
    code: &str,
    message: &str,
) -> FailureSummary {
    let class = classify_error(code, message);
    FailureSummary {
        error_class: class.as_str().into(),
        failing_step_index: step,
        fingerprint: fingerprint(workflow_hash, step, class),
        message: message.chars().take(2048).collect(),
    }
}
