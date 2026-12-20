//! How a listing page (`rzn.items/v2`) ends and whose session produced it.
//!
//! The wire is the frozen source acquisition contract (backend
//! `docs/system/source-lifecycle/source-acquisition-standard.md`); `stop_reason` and `error` have
//! the names and values rzn-tools `ItemsPage` uses. `account` is added by the browser: a page read
//! in someone's browser depends on who is signed in there. Pure: shared by the runner (native and
//! WebAssembly), the CLI, the supervisor and the fleet server.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

pub const ITEMS_TYPE: &str = "rzn.items/v2";

/// Why this page is the last one of a list call, or `continue`. Only `exhausted` says the declared
/// listing ended, and an exhausted `feed` still says nothing about removal.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    Continue,
    Exhausted,
    Limit,
    Budget,
    Auth,
    Challenge,
    Error,
}

impl StopReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Continue => "continue",
            Self::Exhausted => "exhausted",
            Self::Limit => "limit",
            Self::Budget => "budget",
            Self::Auth => "auth",
            Self::Challenge => "challenge",
            Self::Error => "error",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        serde_json::from_value(Value::String(value.to_string())).ok()
    }

    /// The site or the run stopped the listing; nothing more was readable.
    pub fn is_blocked(self) -> bool {
        matches!(self, Self::Auth | Self::Challenge | Self::Error)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ListErrorClass {
    Transient,
    RateLimited,
    Permanent,
}

/// The failure of a page whose `stop_reason` is `error`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ListError {
    pub class: ListErrorClass,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_s: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Whose session produced a page. `ref` is `<system>:<handle>`, lowercase: the public handle the
/// fleet already compares, never a cookie or token.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "context", rename_all = "snake_case")]
pub enum ProducingAccount {
    /// The site showed the page to a signed-out visitor.
    Public,
    /// A signed-in account.
    Account {
        #[serde(rename = "ref")]
        reference: String,
    },
    /// The page does not say who is signed in. A receiver bound to an account refuses it.
    Unknown,
}

impl ProducingAccount {
    /// The `account` of a page; `None` when it is absent.
    pub fn of(page: &Value) -> Result<Option<Self>, String> {
        let Some(value) = page.get("account").filter(|value| !value.is_null()) else {
            return Ok(None);
        };
        let account: Self =
            serde_json::from_value(value.clone()).map_err(|error| format!("account: {error}"))?;
        if let Self::Account { reference } = &account {
            let valid = reference.split_once(':').is_some_and(|(system, handle)| {
                !system.is_empty() && !handle.is_empty() && !handle.starts_with('@')
            });
            if !valid
                || reference.contains(char::is_whitespace)
                || *reference != reference.to_lowercase()
            {
                return Err(format!(
                    "account ref {reference:?} is not <system>:<handle>"
                ));
            }
        }
        Ok(Some(account))
    }

    /// What a message may call this account.
    pub fn label(&self) -> &str {
        match self {
            Self::Public => "public",
            Self::Account { reference } => reference,
            Self::Unknown => "unknown",
        }
    }
}

/// The page rules: a stop reason on every page, a cursor exactly on `continue`, an error exactly
/// on `error`, a well-formed account when one is named.
pub fn check_page(page: &Value) -> Result<StopReason, String> {
    let stop = page
        .get("stop_reason")
        .and_then(Value::as_str)
        .ok_or("stop_reason is missing")?;
    let stop = StopReason::parse(stop).ok_or_else(|| format!("stop_reason {stop:?} is unknown"))?;
    let cursor = page.get("next_cursor").filter(|value| !value.is_null());
    let usable = cursor
        .and_then(Value::as_str)
        .is_some_and(|cursor| !cursor.trim().is_empty());
    if stop == StopReason::Continue && !usable {
        return Err("stop_reason is continue but next_cursor is missing or empty".into());
    }
    if stop != StopReason::Continue && cursor.is_some() {
        return Err(format!(
            "stop_reason is {} but the page carries a next_cursor",
            stop.as_str()
        ));
    }
    let error = page.get("error").filter(|value| !value.is_null());
    match (stop == StopReason::Error, error) {
        (true, None) => return Err("stop_reason is error but the page names no error".into()),
        (false, Some(_)) => {
            return Err(format!(
                "the page names an error but stop_reason is {}",
                stop.as_str()
            ))
        }
        (true, Some(error)) => {
            serde_json::from_value::<ListError>(error.clone())
                .map_err(|error| format!("error: {error}"))?;
        }
        (false, None) => {}
    }
    ProducingAccount::of(page)?;
    Ok(stop)
}

/// A page with no items, for a listing that was stopped before it could read any.
pub fn empty_page(stop: StopReason, error: Option<ListError>, account: ProducingAccount) -> Value {
    let mut page = json!({
        "type": ITEMS_TYPE, "items": [], "next_cursor": null, "listing": "feed",
        "stop_reason": stop, "account": account,
    });
    if let Some(error) = error {
        page["error"] = json!(error);
    }
    page
}

/// Walks the pages of one list call: each must pass [`check_page`], come from the same account
/// and kind of listing as the first, follow a `continue`, and never repeat a cursor. A page that
/// is refused adds nothing, and the walk is over.
#[derive(Debug, Default)]
pub struct PageWalk {
    first: Option<(Value, Option<ProducingAccount>)>,
    cursors: HashSet<String>,
    ended: bool,
}

impl PageWalk {
    /// Takes the next page; `Ok` is its stop reason.
    pub fn accept(&mut self, page: &Value) -> Result<StopReason, String> {
        let result = self.check(page);
        self.ended = !matches!(result, Ok(StopReason::Continue));
        result
    }

    fn check(&mut self, page: &Value) -> Result<StopReason, String> {
        if self.ended {
            return Err("the listing already stopped".into());
        }
        let stop = check_page(page)?;
        let account = ProducingAccount::of(page)?;
        let listing = page.get("listing").cloned().unwrap_or(Value::Null);
        if let Some((first_listing, first_account)) = &self.first {
            if *first_account != account {
                let label = |a: &Option<ProducingAccount>| {
                    a.as_ref()
                        .map_or("unknown", ProducingAccount::label)
                        .to_string()
                };
                return Err(format!(
                    "the account changed between pages: {} then {}",
                    label(first_account),
                    label(&account)
                ));
            }
            if *first_listing != listing {
                return Err("the listing changed between full and feed".into());
            }
        } else {
            self.first = Some((listing, account));
        }
        if let Some(cursor) = page.get("next_cursor").and_then(Value::as_str) {
            if !self.cursors.insert(cursor.to_string()) {
                return Err(format!("next_cursor {cursor:?} repeats"));
            }
        }
        Ok(stop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(stop: &str, cursor: Value) -> Value {
        json!({"type": ITEMS_TYPE, "items": [], "listing": "feed", "stop_reason": stop,
            "next_cursor": cursor, "account": {"context": "public"}})
    }

    #[test]
    fn a_cursor_exists_exactly_for_continue() {
        assert_eq!(
            check_page(&page("continue", json!("c1"))),
            Ok(StopReason::Continue)
        );
        for cursor in [json!(null), json!(""), json!(" ")] {
            assert!(check_page(&page("continue", cursor)).is_err());
        }
        for stop in ["exhausted", "limit", "budget", "auth", "challenge"] {
            assert_eq!(
                check_page(&page(stop, json!(null))).map(StopReason::as_str),
                Ok(stop)
            );
            assert!(check_page(&page(stop, json!("c1"))).is_err(), "{stop}");
        }
        let mut missing = page("limit", json!(null));
        missing
            .as_object_mut()
            .expect("object")
            .remove("stop_reason");
        assert!(check_page(&missing).is_err());
        assert!(check_page(&page("done", json!(null))).is_err());
    }

    #[test]
    fn an_error_is_typed_and_only_on_error() {
        let mut failed = page("error", json!(null));
        assert!(check_page(&failed).is_err());
        failed["error"] = json!({"class": "rate_limited", "retry_after_s": 60});
        assert_eq!(check_page(&failed), Ok(StopReason::Error));
        failed["error"] = json!({"class": "odd"});
        assert!(check_page(&failed).is_err());
        let mut limit = page("limit", json!(null));
        limit["error"] = json!({"class": "transient"});
        assert!(check_page(&limit).is_err());
    }

    #[test]
    fn an_account_is_public_named_or_unknown() {
        let mut named = page("limit", json!(null));
        named["account"] = json!({"context": "account", "ref": "x:alice"});
        assert!(check_page(&named).is_ok());
        named["account"] = json!({"context": "unknown"});
        assert!(check_page(&named).is_ok());
        for bad in [
            json!("alice"),
            json!({"context": "account"}),
            json!({"context": "account", "ref": "alice"}),
            json!({"context": "account", "ref": "x:@alice"}),
            json!({"context": "account", "ref": "x:Alice"}),
        ] {
            named["account"] = bad;
            assert!(check_page(&named).is_err(), "{}", named["account"]);
        }
    }

    #[test]
    fn a_walk_refuses_cursor_loops_account_drift_and_pages_after_the_end() {
        let mut walk = PageWalk::default();
        assert_eq!(
            walk.accept(&page("continue", json!("a"))),
            Ok(StopReason::Continue)
        );
        assert_eq!(
            walk.accept(&page("continue", json!("b"))),
            Ok(StopReason::Continue)
        );
        assert!(walk
            .accept(&page("continue", json!("a")))
            .unwrap_err()
            .contains("repeats"));
        assert!(
            walk.accept(&page("exhausted", json!(null))).is_err(),
            "the walk is over"
        );

        let mut walk = PageWalk::default();
        walk.accept(&page("continue", json!("a")))
            .expect("first page");
        let mut other = page("exhausted", json!(null));
        other["account"] = json!({"context": "account", "ref": "reddit:bob"});
        let error = walk.accept(&other).unwrap_err();
        assert!(error.contains("public then reddit:bob"), "{error}");
    }
}
