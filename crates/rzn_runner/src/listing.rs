//! How a listing run ends (`result.contract: rzn.items/v2`). Every carrier (CLI, supervisor,
//! fleet, extension) goes through this run loop, so each returns the same typed page.
//!
//! A workflow says how its listing stopped in `stop_reason` on the page it returns, or in the
//! `stop_reason` of a step that stops the run (`stop_workflow`). A listing a login wall, a bot
//! check or an error stopped before any item fails the run, and the failed run still carries the
//! typed page as its output. One that read some items first succeeds with them and the same
//! `stop_reason`. Nothing here reads error prose: only workflow output and typed error codes.

use crate::expect_account::{AccountCheck, AccountWall};
use crate::failure::WorkflowRunFailure;
use crate::health::{fingerprint, ErrorClass, CHALLENGE_MARKER};
use crate::{find_field, LoadedWorkflow, RunDeadlineExceeded};
use anyhow::{anyhow, Result};
use rzn_contracts::listing::{
    check_page, empty_page, ListError, ListErrorClass, ProducingAccount, StopReason,
};
use rzn_contracts::workflow::FailureSummary;
use serde_json::{json, Value};
use std::fmt;

/// The input that asks a listing for its next page.
pub(crate) const CURSOR_PARAM: &str = "cursor";

/// Browser error codes that another try cannot change.
const PERMANENT_CODES: [&str; 8] = [
    "INVALID_WORKFLOW",
    "INVALID_TASK",
    "INVALID_REQUEST",
    "INVALID_TAB_REF",
    "UNKNOWN_COMMAND",
    "RESTRICTED_URL",
    "FORBIDDEN_SENDER",
    "CDP_DISABLED",
];

/// A listing that ended without an item to deliver.
#[derive(Debug)]
pub(crate) struct ListingStop {
    page: Value,
    class: ErrorClass,
    message: String,
}

impl fmt::Display for ListingStop {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ListingStop {}

impl ListingStop {
    pub(crate) fn code(&self) -> &'static str {
        self.class.as_str()
    }

    pub(crate) fn failure_summary(&self, workflow_hash: &str) -> FailureSummary {
        FailureSummary {
            error_class: self.class.as_str().into(),
            failing_step_index: None,
            fingerprint: fingerprint(workflow_hash, None, self.class),
            message: self.message.chars().take(2048).collect(),
        }
    }

    /// The page broke the contract: what it carried is not delivered.
    fn refused(code: &str, message: String) -> Self {
        let error = ListError {
            class: ListErrorClass::Permanent,
            retry_after_s: None,
            code: Some(code.to_string()),
            message: Some(message.clone()),
        };
        ListingStop {
            page: empty_page(StopReason::Error, Some(error), ProducingAccount::Unknown),
            class: ErrorClass::EngineError,
            message: format!("listing refused ({code}): {message}"),
        }
    }
}

/// The page of a listing a step stopped (`stop_workflow: true` with a contract `stop_reason`);
/// `None` when the reason is a workflow's own word. The step may name its `account` and `error`.
pub(crate) fn stopped_page(response: &Value, reason: &str) -> Option<Value> {
    let stop = StopReason::parse(reason)?;
    let mut page = empty_page(stop, None, ProducingAccount::Unknown);
    let step = ["/result/result", "/result"]
        .iter()
        .filter_map(|at| response.pointer(at))
        .find(|value| value.get("stop_reason").is_some())?;
    for name in ["account", "error"] {
        if let Some(value) = step.get(name).filter(|value| !value.is_null()) {
            page[name] = value.clone();
        }
    }
    Some(page)
}

/// Checks the output of a finished run before it is delivered: the producing account of any item
/// output, and for a listing the page rules. Fills in what the page left out: no `stop_reason`
/// never means the end (`continue` with a cursor, else `limit`), no account is `unknown`, or the
/// account the run checked.
pub(crate) fn settle(workflow: &LoadedWorkflow, output: &mut Value) -> Result<()> {
    let Some(context) = workflow.runtime_context.as_ref() else {
        return Ok(());
    };
    if !context.is_item || !output.is_object() {
        return Ok(());
    }
    let refuse = |code: &str, message: String| -> Result<()> {
        Err(anyhow!(ListingStop::refused(code, message)))
    };
    let mut account = match ProducingAccount::of(output) {
        Ok(account) => account,
        Err(message) => return refuse("bad_account", message),
    };
    if let Some(check) = workflow.account_check.as_ref() {
        match &account {
            None | Some(ProducingAccount::Unknown) => account = Some(expected_account(check)),
            Some(found) if *found != expected_account(check) => {
                let found = found.label();
                let found = found.split_once(':').map_or(found, |(_, handle)| handle);
                return Err(anyhow!(
                    check.wall(found, workflow.steps.len().saturating_sub(1))
                ));
            }
            Some(_) => {}
        }
    }
    if !context.is_listing {
        if let Some(account) = account {
            output["account"] = json!(account);
        }
        return Ok(());
    }
    output["account"] = json!(account.unwrap_or(ProducingAccount::Unknown));
    let cursor = output
        .get("next_cursor")
        .and_then(Value::as_str)
        .map(str::to_string);
    if output.get("stop_reason").is_none_or(Value::is_null) {
        let stop = if cursor.is_some() {
            StopReason::Continue
        } else {
            StopReason::Limit
        };
        output["stop_reason"] = json!(stop);
    }
    let stop = match check_page(output) {
        Ok(stop) => stop,
        Err(message) => return refuse("contradictory_page", message),
    };
    if cursor.is_some() && cursor == context.request_cursor {
        return refuse(
            "cursor_loop",
            "next_cursor is the cursor this page was asked for".into(),
        );
    }
    let empty = output["items"].as_array().is_none_or(Vec::is_empty);
    if !stop.is_blocked() || !empty {
        return Ok(());
    }
    let system = &context.system;
    let (class, message) = match stop {
        StopReason::Auth => (
            ErrorClass::AuthWall,
            format!("auth wall: {system} asked for a sign-in"),
        ),
        StopReason::Challenge => (
            ErrorClass::SiteChallenge,
            format!("{CHALLENGE_MARKER}: {system} showed a bot check"),
        ),
        _ => (
            ErrorClass::Unknown,
            format!("{system} listing failed: {}", output["error"]),
        ),
    };
    Err(anyhow!(ListingStop {
        page: output.clone(),
        class,
        message,
    }))
}

fn expected_account(check: &AccountCheck) -> ProducingAccount {
    ProducingAccount::Account {
        reference: check.reference(),
    }
}

/// The typed page of a listing run that failed, for its result's `output`; `None` when the
/// workflow is not a listing.
pub fn failure_page(workflow: &LoadedWorkflow, error: &anyhow::Error) -> Option<Value> {
    if !workflow.runtime_context.as_ref()?.is_listing {
        return None;
    }
    if let Some(stop) = error.downcast_ref::<ListingStop>() {
        return Some(stop.page.clone());
    }
    let unknown = ProducingAccount::Unknown;
    if error.is::<AccountWall>() {
        return Some(empty_page(StopReason::Auth, None, unknown));
    }
    let failure = error.downcast_ref::<WorkflowRunFailure>();
    let code = failure.and_then(|failure| failure.error_code.clone());
    if code.as_deref() == Some("SITE_CHALLENGE") {
        return Some(empty_page(StopReason::Challenge, None, unknown));
    }
    let retry_after_s = failure.and_then(|failure| failure.retry_after_s);
    let class = match code.as_deref() {
        Some(code) if is_rate_limit_code(code) => ListErrorClass::RateLimited,
        Some(code) if PERMANENT_CODES.contains(&code) => ListErrorClass::Permanent,
        _ => ListErrorClass::Transient,
    };
    let code = code.or_else(|| {
        error
            .is::<RunDeadlineExceeded>()
            .then(|| "execution_deadline_exceeded".to_string())
    });
    let error = ListError {
        class,
        retry_after_s,
        code,
        message: Some(error.to_string().chars().take(300).collect()),
    };
    Some(empty_page(StopReason::Error, Some(error), unknown))
}

fn is_rate_limit_code(code: &str) -> bool {
    matches!(
        code.to_ascii_uppercase().as_str(),
        "RATE_LIMITED"
            | "RATE_LIMIT"
            | "RATE_LIMIT_EXCEEDED"
            | "TOO_MANY_REQUESTS"
            | "HTTP_429"
            | "429"
    )
}

/// The wait a failed step's response asks for, in seconds.
pub(crate) fn retry_after_s(response: &Value) -> Option<u64> {
    find_field(response, "retry_after_s").and_then(Value::as_u64)
}
