//! The extension alone signs in. No helper credential is read, refreshed or migrated.
use anyhow::{bail, Result};
use serde_json::{json, Value};
use std::path::Path;

pub(crate) fn browser_param(params: &Value) -> Option<&str> {
    params
        .get("browser_instance_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

pub(crate) fn retire_legacy() -> Result<bool> {
    retire_at(
        &super::default_app_base_dir(),
        std::env::var_os(super::FLEET_CONFIG_PATH_ENV).is_some(),
    )
}

fn retire_at(base: &Path, overridden: bool) -> Result<bool> {
    if overridden {
        return Ok(false);
    }
    let config = base.join(super::FLEET_CONFIG_FILENAME);
    for path in [config.with_file_name("account.json"), config.to_owned()] {
        match std::fs::remove_file(path) {
            Ok(true) => (),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => (),
            Err(err) => return Err(err.into()),
        }
    }
    Ok(true)
}

pub(crate) async fn account_rpc(method: &str, params: &Value) -> Result<Value> {
    match method {
        "account.status" => {
            let browser = browser_param(params);
            let mut state = crate::supervisor_fleet::extension_status(browser, false).await;
            state["extension_account"] = json!(true);
            state["understands_claims_fleet_jobs"] = json!(true);
            state["fleet"] = crate::supervisor_fleet::fleet_status_rpc(params);
            state["accounts"] = json!(crate::supervisor_fleet::site_accounts(browser));
            Ok(state)
        }
        "account.set_site_account" => crate::supervisor_fleet::set_site_account_rpc(params),
        _ => bail!("Update the RZN extension and use its Account page to sign in or out"),
    }
}

#[test]
fn retirement_discards_even_unreadable_sessions_and_preserves_workflows() {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir(&dir).unwrap();
    let config = dir.join("fleet_config.json");
    let account = dir.join("account.json");
    let workflow = dir.join("workflow");
    for file in [&account, &config, &workflow] {
        std::fs::write(file, b"invalid").unwrap();
    }
    assert!(!retire_at(&dir, true).unwrap());
    assert!(config.exists() && account.exists());
    assert!(retire_at(&dir, false).unwrap());
    assert!(retire_at(&dir, false).unwrap());
    assert!(!account.exists() && !config.exists() && workflow.exists());
    std::fs::remove_dir_all(dir).unwrap();
}
