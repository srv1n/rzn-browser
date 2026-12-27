use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Settings {
    pub run_retention_count: usize,
    pub run_retention_days: i64,
    pub notifications_enabled: bool,
    pub notify_on: String,
    pub fleet_keep_window_on_failure: bool,
    /// The sites whose pages an older version saved. The extension keeps this list itself now
    /// (WAS-T-0060) and copies this one once; nothing here saves a page.
    pub capture_sites: Vec<String>,
    /// The RZN server this browser signs in to; empty, the default, is `https://app.rzn.ai`.
    /// Set for build1 or a local server.
    #[serde(default)]
    pub server_url: String,
    /// Written by an older version, which sent the pages itself. Accepted and not used.
    #[serde(skip_serializing)]
    capture_index: serde::de::IgnoredAny,
    #[serde(skip_serializing)]
    capture_source: serde::de::IgnoredAny,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            run_retention_count: 500,
            run_retention_days: 30,
            notifications_enabled: true,
            notify_on: "all".into(),
            fleet_keep_window_on_failure: false,
            capture_sites: Vec::new(),
            server_url: String::new(),
            capture_index: Default::default(),
            capture_source: Default::default(),
        }
    }
}
#[derive(Clone)]
pub struct SettingsStore {
    path: PathBuf,
    /// `Err`: the file is there and could not be read.
    value: Arc<Mutex<Result<Settings, String>>>,
}
impl SettingsStore {
    pub fn open(base: PathBuf) -> Self {
        let path = base.join("settings.json");
        let value = load(&path);
        if let Err(error) = &value {
            tracing::warn!("{error}; using defaults until it can be read");
        }
        Self {
            path,
            value: Arc::new(Mutex::new(value)),
        }
    }
    /// The person's settings. Fails while the file is there and can't be read: the defaults are
    /// not what the person chose. The file is read again at each call until it is repaired.
    pub fn read(&self) -> Result<Settings> {
        let mut value = self.value.lock().unwrap();
        if value.is_err() {
            *value = load(&self.path);
        }
        value.clone().map_err(anyhow::Error::msg)
    }
    /// The same, with the defaults while the file can't be read.
    pub fn get(&self) -> Settings {
        self.read().unwrap_or_default()
    }
    pub fn patch(&self, patch: Value) -> Result<Settings> {
        let o = patch
            .as_object()
            .ok_or_else(|| anyhow::anyhow!("patch must be an object"))?;
        for k in o.keys() {
            if !matches!(
                k.as_str(),
                "run_retention_count"
                    | "run_retention_days"
                    | "notifications_enabled"
                    | "notify_on"
                    | "fleet_keep_window_on_failure"
                    | "capture_sites"
                    | "server_url"
            ) {
                bail!("unknown setting: {k}")
            }
        }
        let mut next = serde_json::to_value(self.read()?)?;
        for (k, v) in o {
            next[k] = v.clone()
        }
        let mut next: Settings = serde_json::from_value(next)?;
        next.capture_sites = capture_sites(&next.capture_sites)?;
        next.server_url = next.server_url.trim().trim_end_matches('/').to_string();
        if !next.server_url.is_empty() && url::Url::parse(&next.server_url).is_err() {
            bail!("server_url must be a URL such as https://app.rzn.ai")
        }
        if !(10..=10000).contains(&next.run_retention_count) {
            bail!("run_retention_count must be 10..10000")
        }
        if !(1..=365).contains(&next.run_retention_days) {
            bail!("run_retention_days must be 1..365")
        }
        if !matches!(next.notify_on.as_str(), "all" | "failures_only") {
            bail!("notify_on must be all or failures_only")
        }
        if let Some(p) = self.path.parent() {
            fs::create_dir_all(p)?
        }
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp =
            self.path
                .with_file_name(format!(".settings.json.{}.{}.tmp", std::process::id(), seq));
        fs::write(&tmp, serde_json::to_vec_pretty(&next)?)?;
        if let Err(err) = fs::rename(&tmp, &self.path) {
            let _ = fs::remove_file(&tmp);
            return Err(err.into());
        }
        *self.value.lock().unwrap() = Ok(next.clone());
        Ok(next)
    }
}
fn load(path: &Path) -> Result<Settings, String> {
    let unreadable = |error: String| format!("{} can't be read: {error}", path.display());
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| unreadable(error.to_string())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Settings::default()),
        Err(error) => Err(unreadable(error.to_string())),
    }
}
/// The capture site list as stored: hosts, lowercase, without `www.`, sorted, no repeats.
fn capture_sites(sites: &[String]) -> Result<Vec<String>> {
    let mut out = Vec::new();
    for site in sites {
        let host = site.trim().to_ascii_lowercase();
        let host = host.strip_prefix("www.").unwrap_or(&host).to_string();
        if host.is_empty() {
            continue;
        }
        let host_chars = host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
        if !host_chars || !(host.contains('.') || host == "localhost") {
            bail!("capture_sites takes hosts such as example.com, not {site:?}")
        }
        out.push(host);
    }
    out.sort();
    out.dedup();
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rzn-settings-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_file_of_an_older_version_is_read_whole() {
        let d = dir("old");
        fs::write(
            d.join("settings.json"),
            r#"{"run_retention_count":77,"run_retention_days":9,"notifications_enabled":false,
                "notify_on":"failures_only","fleet_keep_window_on_failure":true,
                "capture_sites":["example.com"],"server_url":"https://build1-api.rzn.ai",
                "capture_index":"x-push-1","capture_source":"capture"}"#,
        )
        .unwrap();
        let s = SettingsStore::open(d.clone());
        let read = s.read().unwrap();
        assert_eq!(read.capture_sites, vec!["example.com"]);
        assert_eq!(read.server_url, "https://build1-api.rzn.ai");
        assert_eq!((read.run_retention_count, read.run_retention_days), (77, 9));
        assert!(!read.notifications_enabled && read.fleet_keep_window_on_failure);
        assert_eq!(read.notify_on, "failures_only");
        s.patch(serde_json::json!({"notify_on":"all"})).unwrap();
        let written = fs::read_to_string(d.join("settings.json")).unwrap();
        assert!(!written.contains("capture_index"), "{written}");
        assert_eq!(SettingsStore::open(d).get().run_retention_count, 77);
    }

    #[test]
    fn an_unreadable_file_is_an_error_and_is_never_written_over() {
        let d = dir("broken");
        let file = d.join("settings.json");
        fs::write(&file, "{\"capture_sites\":[").unwrap();
        let s = SettingsStore::open(d);
        assert!(s.read().is_err());
        assert!(s.patch(serde_json::json!({"notify_on":"all"})).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"capture_sites\":[");
        assert_eq!(s.get().run_retention_count, 500);
        fs::write(&file, r#"{"capture_sites":["example.com"]}"#).unwrap();
        assert_eq!(s.read().unwrap().capture_sites, vec!["example.com"]);
    }
    #[test]
    fn validates_and_persists() {
        let d = std::env::temp_dir().join(format!("rzn-settings-{}", std::process::id()));
        let s = SettingsStore::open(d.clone());
        assert!(s
            .patch(serde_json::json!({"run_retention_count":9}))
            .is_err());
        s.patch(serde_json::json!({"notifications_enabled":false}))
            .unwrap();
        assert!(!SettingsStore::open(d.clone()).get().notifications_enabled);
        assert!(s.get().capture_sites.is_empty(), "no site by default");
        let saved = s
            .patch(serde_json::json!({"capture_sites":["WWW.Example.com"," lambda.ai ","example.com",""]}))
            .unwrap();
        assert_eq!(saved.capture_sites, vec!["example.com", "lambda.ai"]);
        let saved = s
            .patch(serde_json::json!({"server_url":" https://build1-api.rzn.ai/ "}))
            .unwrap();
        assert_eq!(saved.server_url, "https://build1-api.rzn.ai");
        assert!(s
            .patch(serde_json::json!({"server_url":"not a url"}))
            .is_err());
        assert!(s
            .patch(serde_json::json!({"capture_sites":["https://example.com/a"]}))
            .is_err());
    }
}
