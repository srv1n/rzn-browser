//! `expect_account`: an account-bound run checks which account the browser holds before its
//! own steps run (backend spec `browser-fleet/spec.md` 14.5).
//!
//! When a workflow's params carry `expect_account`, the loader puts the site family's
//! `<system>/whoami` steps in front of the workflow's steps: they run in the same session and
//! tab, and right after them the runner compares the handle they read with the expected one
//! (lowercase, no leading `@` or `u/`). Another account, or a logged-out site, ends the run as
//! an auth wall whose message names the site and the account found, e.g.
//! `auth wall: x account is bob, expected alice` (the server keeps that text as the wall's
//! account). The whoami manifests are compiled in, so a run needs no catalog lookup.

use crate::failure::WorkflowRunFailure;
use crate::health::{classify_error, fingerprint, ErrorClass};
use crate::{find_string_field, load_workflow_value_for_run, RuntimeStep};
use anyhow::{anyhow, Result};
use rzn_contracts::workflow::FailureSummary;
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;

pub(crate) const PARAM: &str = "expect_account";
const STEP_PREFIX: &str = "expect_account.";

fn whoami_manifest(system: &str) -> Option<&'static str> {
    match system {
        "x" => Some(include_str!("../../../workflows/x/x_whoami.json")),
        "reddit" => Some(include_str!("../../../workflows/reddit/reddit-whoami.json")),
        "linkedin" => Some(include_str!(
            "../../../workflows/linkedin/linkedin_whoami.json"
        )),
        _ => None,
    }
}

/// A handle as the fleet compares it: trimmed, lowercase, without a leading `@`, `u/` or `/u/`.
pub(crate) fn canonical_handle(raw: &str) -> String {
    let lower = raw.trim().to_lowercase();
    let bare = lower.trim_start_matches('@');
    let bare = bare
        .strip_prefix("/u/")
        .or_else(|| bare.strip_prefix("u/"))
        .unwrap_or(bare);
    bare.trim_end_matches('/').to_string()
}

#[derive(Debug, Clone)]
pub(crate) struct AccountCheck {
    system: String,
    expected: String,
    /// The whoami steps run first; the check follows the last of them.
    whoami_steps: usize,
    output_step_id: String,
}

/// Puts the `<system>/whoami` steps in front of `steps` when `params` carry `expect_account`.
pub(crate) fn plan(
    system: &str,
    params: &HashMap<String, String>,
    steps: &mut Vec<RuntimeStep>,
) -> Result<Option<AccountCheck>> {
    let Some(expected) = params
        .get(PARAM)
        .map(|value| canonical_handle(value))
        .filter(|value| !value.is_empty())
    else {
        return Ok(None);
    };
    let manifest = whoami_manifest(system)
        .ok_or_else(|| anyhow!("{PARAM} is not supported for {system}: no {system}/whoami"))?;
    let whoami = load_workflow_value_for_run(serde_json::from_str(manifest)?, &HashMap::new())?;
    let output_step_id = whoami
        .runtime_context
        .and_then(|context| context.output_selector_step_id)
        .ok_or_else(|| anyhow!("{system}/whoami names no output step"))?;
    let mut prefixed: Vec<RuntimeStep> = whoami
        .steps
        .into_iter()
        .map(|step| match step {
            RuntimeStep::Manifest { mut step, params } => {
                step.id = format!("{STEP_PREFIX}{}", step.id);
                RuntimeStep::Manifest { step, params }
            }
        })
        .collect();
    let whoami_steps = prefixed.len();
    prefixed.append(steps);
    *steps = prefixed;
    Ok(Some(AccountCheck {
        system: system.to_string(),
        expected,
        whoami_steps,
        output_step_id: format!("{STEP_PREFIX}{output_step_id}"),
    }))
}

impl AccountCheck {
    /// After the last whoami step (`idx`), compares the account it read with the expected one.
    pub(crate) fn verify_after(&self, idx: usize, outputs: &HashMap<String, Value>) -> Result<()> {
        if idx + 1 != self.whoami_steps {
            return Ok(());
        }
        let found = outputs
            .get(&self.output_step_id)
            .and_then(|output| find_string_field(output, "account"))
            .map(canonical_handle)
            .unwrap_or_default();
        if found == self.expected {
            return Ok(());
        }
        let found = if found.is_empty() { "unknown" } else { &found };
        Err(anyhow!(self.wall(found, idx)))
    }

    /// `<system>:<handle>` of the expected account.
    pub(crate) fn reference(&self) -> String {
        format!("{}:{}", self.system, self.expected)
    }

    /// The browser holds `found`, not the expected account.
    pub(crate) fn wall(&self, found: &str, step_index: usize) -> AccountWall {
        AccountWall {
            message: format!(
                "auth wall: {} account is {found}, expected {}",
                self.system, self.expected
            ),
            step_index,
        }
    }

    /// A whoami step that found the site logged out names the expected account in its wall.
    pub(crate) fn map_failure(&self, err: anyhow::Error) -> anyhow::Error {
        let Some(failure) = err.downcast_ref::<WorkflowRunFailure>() else {
            return err;
        };
        if failure.failing_step_index >= self.whoami_steps
            || classify_error("step_failed", &failure.classification_message)
                != ErrorClass::AuthWall
        {
            return err;
        }
        anyhow!(AccountWall {
            message: format!(
                "auth wall: {} is logged out, expected {}",
                self.system, self.expected
            ),
            step_index: failure.failing_step_index,
        })
    }
}

/// The run ended because the browser holds another account (or none) on the site.
#[derive(Debug)]
pub(crate) struct AccountWall {
    message: String,
    step_index: usize,
}

impl fmt::Display for AccountWall {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AccountWall {}

/// The failure summary of an [`AccountWall`]: always `auth_wall`, whatever the handles spell.
pub(crate) fn failure_summary(err: &anyhow::Error, workflow_hash: &str) -> Option<FailureSummary> {
    let wall = err.downcast_ref::<AccountWall>()?;
    Some(FailureSummary {
        error_class: ErrorClass::AuthWall.as_str().into(),
        failing_step_index: Some(wall.step_index),
        fingerprint: fingerprint(workflow_hash, Some(wall.step_index), ErrorClass::AuthWall),
        message: wall.message.clone(),
    })
}
