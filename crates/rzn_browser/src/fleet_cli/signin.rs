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

pub(crate) fn retire_legacy(base: &Path) -> Result<bool> {
    retire_at(base, super::operator_configured())
}

fn retire_at(base: &Path, overridden: bool) -> Result<bool> {
    if overridden {
        return Ok(false);
    }
    let config = base.join(super::FLEET_CONFIG_FILENAME);
    let mut clean = true;
    for path in [config.with_file_name("account.json"), config.to_owned()] {
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(err.into()),
        };
        if !meta.is_file() || meta.len() > 1024 * 1024 {
            clean = false;
            continue;
        }
        let bytes = std::fs::read(&path)?;
        let old = if path == config {
            serde_json::from_slice::<super::FleetDeviceConfig>(&bytes).is_ok_and(|c| {
                c.version == super::FLEET_DEVICE_CONFIG_CONTRACT
                    && !c.server_url.is_empty()
                    && ((!c.device_id.is_empty() && !c.device_token.is_empty())
                        || c.browsers
                            .values()
                            .any(|d| !d.device_id.is_empty() && !d.device_token.is_empty()))
            })
        } else {
            let data: Value = serde_json::from_slice(&bytes).unwrap_or_default();
            data["version"] == "rzn.account.session"
                && data["refresh_token"]
                    .as_str()
                    .is_some_and(|v| !v.is_empty())
                && data["server_url"].as_str().is_some_and(|v| !v.is_empty())
        };
        if !old {
            clean = false;
            continue;
        }
        match std::fs::remove_file(path) {
            Ok(()) => (),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => (),
            Err(err) => return Err(err.into()),
        }
    }
    Ok(clean)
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
fn retirement_requires_legacy_content_in_selected_app_base() {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir(&dir).unwrap();
    let config = dir.join("fleet_config.json");
    let account = dir.join("account.json");
    let workflow = dir.join("workflow");
    for file in [&account, &config, &workflow] {
        std::fs::write(file, b"invalid").unwrap();
    }
    assert!(!retire_at(&dir, true).unwrap());
    assert!(!retire_at(&dir, false).unwrap());
    assert!(config.exists() && account.exists());
    std::fs::write(
        &account,
        br#"{"version":"rzn.account.session","server_url":"https://x","refresh_token":"fake"}"#,
    )
    .unwrap();
    assert!(!retire_at(&dir, false).unwrap());
    assert!(!account.exists() && config.exists());
    std::fs::write(&config, br#"{"version":"rzn.fleet.device_config","server_url":"https://x","device_id":"id","device_token":"fake"}"#).unwrap();
    assert!(retire_at(&dir, false).unwrap());
    assert!(retire_at(&dir, false).unwrap());
    assert!(!account.exists() && !config.exists() && workflow.exists());
    std::fs::remove_dir_all(dir).unwrap();
}
