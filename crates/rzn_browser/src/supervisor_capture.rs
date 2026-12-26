//! Capture of pages the owner opens (source-network design 6.1, BFL-T-0025).
//!
//! For a site the owner switched on (`Settings::capture_sites`, default none), the extension
//! reports a page it finished loading in an ordinary tab (`capture.page`, never a workflow tab).
//! The supervisor submits the site's read workflow as one local job: the extension binds the
//! owner's tab (`tab_ref`), keeps it open afterwards, and runs no navigation or scroll step, so
//! nothing happens on the page the owner did not do. The items it returns are queued and pushed in
//! batches through the backend push door (`POST /api/indexes/:id/sources/:key/items`) to the
//! pushed source named in `<app base>/capture.json`, which must be a source of the owner's own
//! private index: the door only takes the caller's own index, and capture sends nowhere else, so
//! a `restricted` item (a direct message, a private group) never leaves it (ruling 10).
//!
//! A capture read is a local run of the owner's device, never a fleet job, so it works in the
//! store build of the extension, which takes no jobs from us (ruling 22).
//!
//! Every page read and every batch sent is one line of `<app base>/capture/activity.jsonl`.
//!
//! The read workflow is the site's reader for an X post, a LinkedIn post or a Reddit thread
//! ([`reader_for`]), so the item has the key and shape that reader gives it in a job. An X or
//! LinkedIn page that lists posts (a timeline, a profile, a list, a search, the feed, a company
//! page) is read by the same reader from what it has rendered, one item per post; the extension
//! reports such a page again when the owner stops scrolling (`rendered`), and a post already
//! queued unchanged is not queued again. Another page of those sites is not read, and every
//! other site (a LinkedIn article included) is read with `web/page`. A `truncated` item
//! (comments the page did not load, text behind "more") and an item that fails the
//! `rzn.item/v2` rules are logged and not queued: the push door refuses a batch that holds one.
//!
//! What a read in place cannot give whole ([`to_read_whole`]: an X or LinkedIn post held back
//! for its collapsed text, an X post the owner opened, whose thread the page shows only as far as
//! it has drawn it) is read again by the same reader run whole, in a background tab of its own
//! (in the same browser, opened inactive and closed after), one post at a time, [`WHOLE_GAP`] apart,
//! each post at most once. The owner's tab is never touched.
//!
//! Stubbed this round: the push target and its bearer token are a hand-written file (no shared
//! login, design 8.4); an unsent batch lives in memory, so a supervisor restart loses at most one
//! minute of reads.

use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};

use anyhow::{anyhow, bail, Context, Result};
use async_trait::async_trait;
use rzn_contracts::job::{manifest_content_hash, JobEnvelope, JobOptions, JobSnapshot};
use rzn_contracts::listing::ProducingAccount;
use rzn_contracts::workflow::parse_tab_ref;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::time::Duration;
use uuid::Uuid;

use super::SupervisorState;
use crate::cli_jobs::{run_job, JobRpc, Stop};
use crate::settings::SettingsStore;
#[cfg(test)]
use rzn_runner::load_workflow_value_for_run;

/// A batch is sent when it holds this many items...
pub(super) const BATCH_MAX_ITEMS: usize = 25;
/// ...or when its first item has waited this long.
pub(super) const BATCH_MAX_AGE_MS: i64 = 60_000;
/// How often the supervisor looks for a batch that waited long enough.
const FLUSH_TICK: Duration = Duration::from_secs(5);
/// A page read again within this window (a reload) is not read twice.
const REREAD_AFTER_MS: i64 = 30_000;
/// A page of rendered posts is read again after this, when the owner scrolled.
const RENDERED_REREAD_AFTER_MS: i64 = 3_000;
/// Posts remembered as queued, to skip one read again unchanged; forgotten all at once beyond this.
const SEEN_MAX: usize = 50_000;
/// The read workflow of a site without a reader of its own.
pub(super) const WEB_PAGE_WORKFLOW: &str = "web/page";
const ACTIVITY_FILE: &str = "activity.jsonl";
const READ_DEADLINE: Duration = Duration::from_secs(60);
/// Background reads of whole posts run one at a time, this far apart...
const WHOLE_GAP: Duration = Duration::from_secs(5);
/// ...and at most this many wait; a post beyond it is asked for again when next seen.
const WHOLE_QUEUE_MAX: usize = 20;
/// Step kinds a read in place never runs, whatever they declare: the owner did not navigate,
/// scroll or close a popup, and the page is already loaded (no response left to capture).
const NOT_IN_PLACE: [&str; 7] = [
    "navigate_to_url",
    "open_new_tab",
    "infinite_scroll",
    "scroll_window_to",
    "dismiss_popups",
    "capture_responses",
    "wait_for_navigation",
];
/// Script steps; a read in place tells them so (`__rzn_params.in_place`) and gives them no
/// captured responses.
const SCRIPT_STEPS: [&str; 3] = [
    "execute_javascript",
    "eval_main_world",
    "eval_isolated_world",
];

/// Where batches go: a pushed source of the owner's own index.
#[derive(Debug, Clone)]
pub(super) struct CaptureTarget {
    pub browser: String,
    pub index_id: String,
    pub source_key: String,
    pub device: String,
}

/// Where the next batch goes, asked at each send; a seam for tests.
#[async_trait]
pub(super) trait Targets: Send + Sync {
    async fn target(&self, owner: &Owner) -> Result<CaptureTarget>;
}

/// A batch can only be sent back to its original browser and enrollment.
type Owner = (String, String);
pub(super) struct SignedIn(pub SettingsStore);

#[async_trait]
impl Targets for SignedIn {
    async fn target(&self, owner: &Owner) -> Result<CaptureTarget> {
        let settings = self.0.get();
        if settings.capture_index.is_empty() || settings.capture_source.is_empty() {
            bail!("choose the index and pushed source for captured pages in Settings");
        }
        Ok(CaptureTarget {
            browser: owner.0.clone(),
            device: owner.1.clone(),
            index_id: settings.capture_index,
            source_key: settings.capture_source,
        })
    }
}

const MAX_HELD: usize = 200;

struct Batch {
    id: u64,
    owner: Owner,
    items: Vec<Value>,
    due: i64,
    sealed: bool,
}

/// What the push door answered.
pub(super) enum Pushed {
    Accepted(Value),
    /// The door refused the batch for its content (a 4xx other than 401, 408, 429): resending
    /// it cannot help, so it is dropped and logged.
    Refused(String),
}

/// The push door, a seam for tests.
#[async_trait]
pub(super) trait Door: Send + Sync {
    async fn push(&self, target: &CaptureTarget, items: &[Value]) -> Result<Pushed>;
}

struct ExtensionDoor;

#[async_trait]
impl Door for ExtensionDoor {
    async fn push(&self, target: &CaptureTarget, items: &[Value]) -> Result<Pushed> {
        let reply = crate::supervisor_fleet::request(
            &target.browser,
            json!({
                "op":"capture", "device":target.device, "index":target.index_id,
                "source":target.source_key, "items":items
            }),
        )
        .await?;
        if reply["retired"] == true {
            return Ok(Pushed::Refused("browser enrollment ended".into()));
        }
        save_outcome(reply["status"].as_u64().unwrap_or_default())
    }
}

#[test]
fn authentication_is_not_a_content_refusal() {
    assert!(save_outcome(401).is_err());
    assert!(matches!(save_outcome(422), Ok(Pushed::Refused(_))));
}

fn save_outcome(status: u64) -> Result<Pushed> {
    match status {
        200..=299 => Ok(Pushed::Accepted(Value::Null)),
        status @ (400 | 403 | 404 | 410 | 413 | 415 | 422) => {
            Ok(Pushed::Refused(format!("save refused (HTTP {status})")))
        }
        _ => bail!("save service unavailable"),
    }
}

/// The supervisor's capture state.
pub(super) struct Capture {
    dir: PathBuf,
    targets: Arc<dyn Targets>,
    batch: StdMutex<Vec<Batch>>,
    sending: tokio::sync::Mutex<()>,
    lost: StdMutex<usize>,
    next_id: std::sync::atomic::AtomicU64,
    /// When each page was last read, to skip a reload.
    recent: StdMutex<HashMap<(Owner, String), i64>>,
    /// The fingerprint of each item queued (its content without counts), to skip it unchanged.
    seen: StdMutex<HashMap<(Owner, String), u64>>,
    /// The account each site was first read as, for a site whose account is not known.
    accounts: StdMutex<HashMap<String, String>>,
    door: Arc<dyn Door>,
    ticker: OnceLock<()>,
    whole: StdMutex<WholeQueue>,
}

/// Posts waiting to be read whole in a background tab, every post asked for already, and
/// whether the background reader is running.
#[derive(Debug, Default)]
pub(super) struct WholeQueue {
    waiting: std::collections::VecDeque<(WholeReader, String)>,
    asked: std::collections::HashSet<(Owner, String)>,
    running: bool,
}

/// A fresh tab must still belong to the profile that supplied the original page.
#[derive(Debug, Clone, PartialEq, Eq)]
struct WholeReader {
    device: String,
    reader: Reader,
    browser: String,
}

impl Capture {
    pub(super) fn open(app_base: &Path, settings: SettingsStore) -> Self {
        Self::with_door(
            app_base,
            Arc::new(ExtensionDoor),
            Arc::new(SignedIn(settings)),
        )
    }

    pub(super) fn with_door(
        app_base: &Path,
        door: Arc<dyn Door>,
        targets: Arc<dyn Targets>,
    ) -> Self {
        Capture {
            dir: app_base.join("capture"),
            targets,
            batch: StdMutex::new(Vec::new()),
            sending: tokio::sync::Mutex::new(()),
            lost: StdMutex::new(0),
            next_id: Default::default(),
            recent: StdMutex::new(HashMap::new()),
            seen: StdMutex::new(HashMap::new()),
            accounts: StdMutex::new(HashMap::new()),
            door,
            ticker: OnceLock::new(),
            whole: StdMutex::new(WholeQueue::default()),
        }
    }

    #[cfg(test)]
    fn want_whole(&self, reader: Reader, urls: Vec<String>) -> bool {
        self.want_whole_in(reader, "test", "test", urls)
    }

    /// Ask for each URL once per browser. Start a worker only if the queue was idle.
    fn want_whole_in(
        &self,
        reader: Reader,
        browser: &str,
        device: &str,
        urls: Vec<String>,
    ) -> bool {
        let mut whole = lock(&self.whole);
        if whole.asked.len() > SEEN_MAX {
            whole.asked.clear();
        }
        for url in urls {
            if whole.waiting.len() >= WHOLE_QUEUE_MAX
                || !whole
                    .asked
                    .insert(((browser.to_owned(), device.to_owned()), url.clone()))
            {
                continue;
            }
            whole.waiting.push_back((
                WholeReader {
                    reader,
                    browser: browser.to_owned(),
                    device: device.to_owned(),
                },
                url,
            ));
        }
        let start = !whole.running && !whole.waiting.is_empty();
        whole.running |= start;
        start
    }

    /// The next post to read whole; `None` (and the reader stops) when none waits.
    fn next_whole(&self) -> Option<(WholeReader, String)> {
        let mut whole = lock(&self.whole);
        let next = whole.waiting.pop_front();
        whole.running = next.is_some();
        next
    }

    /// Note a read of `url`; `false` when it was read within `window` ms.
    fn fresh(&self, owner: &Owner, url: &str, now: i64, window: i64) -> bool {
        let mut recent = lock(&self.recent);
        recent.retain(|_, at| now - *at < REREAD_AFTER_MS);
        let key = (owner.clone(), url.to_owned());
        if recent.get(&key).is_some_and(|at| now - *at < window) {
            return false;
        }
        recent.insert(key, now);
        true
    }

    /// The items not queued before with the same content (counts aside); each is remembered.
    pub(super) fn unseen(&self, owner: &Owner, items: Vec<Value>) -> Vec<Value> {
        let mut seen = lock(&self.seen);
        if seen.len() > SEEN_MAX {
            seen.clear();
        }
        items
            .into_iter()
            .filter(|item| {
                let Some(key) = item.get("key").and_then(Value::as_str) else {
                    return true;
                };
                let print = fingerprint(item);
                seen.insert((owner.clone(), key.to_string()), print) != Some(print)
            })
            .collect()
    }

    /// Why a read of `system` by `account` is not delivered: the browser is checked as another
    /// account (`known`, from the Account page or whoami), or, with none known, the first read
    /// here came from another one. `None` lets it through; a page that does not say who is
    /// signed in is let through and never becomes the account later reads are held to.
    pub(super) fn account_drift(
        &self,
        system: &str,
        account: &ProducingAccount,
        known: &[String],
    ) -> Option<String> {
        if *account == ProducingAccount::Unknown {
            return None;
        }
        let found = account.label();
        let expected = if known.is_empty() {
            let mut first = lock(&self.accounts);
            vec![first
                .entry(system.to_string())
                .or_insert_with(|| found.to_string())
                .clone()]
        } else {
            known.to_vec()
        };
        (!expected.iter().any(|name| name == found)).then(|| {
            format!(
                "account changed: {system} was read as {found}, expected {}",
                expected.join(" or ")
            )
        })
    }

    pub(super) fn lost(&self) -> usize {
        *lock(&self.lost)
    }

    fn lost_batch(&self, n: usize, reason: &str) {
        *lock(&self.lost) += n;
        self.log(json!({"event":"batch_refused","items":n,"error":reason}));
    }

    pub(super) async fn offer(&self, owner: &Owner, items: Vec<Value>, now: i64) {
        // Queue the whole read before yielding to a send. Otherwise its tail
        // could resume after a newer read and overwrite that read's pages.
        let mut flush = false;
        {
            let mut queue = lock(&self.batch);
            for item in items {
                // Supersede even sealed retries, but never another enrollment's page.
                for batch in queue.iter_mut().filter(|b| &b.owner == owner) {
                    batch.items.retain(|old| old.get("key") != item.get("key"));
                }
                queue.retain(|b| !b.items.is_empty());
                let index = queue
                    .iter()
                    .rposition(|b| &b.owner == owner && !b.sealed)
                    .unwrap_or_else(|| {
                        queue.push(Batch {
                            id: self
                                .next_id
                                .fetch_add(1, std::sync::atomic::Ordering::Relaxed),
                            owner: owner.clone(),
                            items: vec![],
                            due: now + BATCH_MAX_AGE_MS,
                            sealed: false,
                        });
                        queue.len() - 1
                    });
                let batch = &mut queue[index];
                batch.items.push(item);
                if batch.items.len() == BATCH_MAX_ITEMS {
                    flush = true;
                    batch.sealed = true;
                    batch.due = now;
                }
                if queue.iter().map(|b| b.items.len()).sum::<usize>() > MAX_HELD {
                    self.lost_batch(queue.remove(0).items.len(), "save queue full");
                }
            }
        }
        if flush {
            self.tick(now, false).await;
        }
    }

    /// Keep a failed batch sealed in its original position. A flush attempts it once.
    pub(super) async fn tick(&self, now: i64, force: bool) -> usize {
        let _sender = self.sending.lock().await;
        let mut count = 0;
        let due: Vec<_> = lock(&self.batch)
            .iter()
            .filter(|b| force || b.due <= now)
            .map(|b| b.id)
            .collect();
        for id in due {
            let mut batch = {
                let mut queue = lock(&self.batch);
                let Some(i) = queue.iter().position(|b| b.id == id) else {
                    continue;
                };
                queue.remove(i)
            };
            let n = batch.items.len();
            count += n;
            let mut place = Value::Null;
            let result = match self.targets.target(&batch.owner).await {
                Ok(target) => {
                    place = json!({"index_id":target.index_id,"source_key":target.source_key});
                    self.door.push(&target, &batch.items).await
                }
                Err(error) => Err(error),
            };
            match result {
                Ok(Pushed::Accepted(answer)) => {
                    let keys: Vec<_> = batch.items.iter().filter_map(|i| i.get("key")).collect();
                    self.log(json!({"event":"batch_sent","to":place,"items":n,"keys":keys,"job_id":answer.get("job_id")}));
                }
                Ok(Pushed::Refused(reason)) => self.lost_batch(n, &reason),
                Err(_) => {
                    self.log(json!({"event":"batch_held","to":place,"items":n}));
                    let mut queue = lock(&self.batch);
                    // The sender is serialized, and offer removes older copies
                    // atomically. Any matching page still queued must be newer.
                    batch.items.retain(|old| {
                        !queue.iter().any(|b| {
                            b.owner == batch.owner
                                && b.items.iter().any(|new| new.get("key") == old.get("key"))
                        })
                    });
                    if batch.items.is_empty() {
                        continue;
                    }
                    let pos = queue.partition_point(|b| b.id < id);
                    queue.insert(
                        pos,
                        Batch {
                            sealed: true,
                            due: now + BATCH_MAX_AGE_MS,
                            ..batch
                        },
                    );
                    while queue.iter().map(|b| b.items.len()).sum::<usize>() > MAX_HELD {
                        self.lost_batch(queue.remove(0).items.len(), "save queue full");
                    }
                }
            }
        }
        count
    }

    /// Whether to read `url`: its site and reader, or why not (one `page_skipped` line each).
    /// A `rendered` report (the owner scrolled a page already read) of a page that is not a list
    /// of rendered posts, or within [`RENDERED_REREAD_AFTER_MS`] of its last read, is dropped
    /// with no line: it is no new page, and its load left its line.
    pub(super) fn admit(
        &self,
        owner: &Owner,
        sites: &[String],
        paused: bool,
        url: &str,
        from: Option<&str>,
        rendered: bool,
        now: i64,
    ) -> std::result::Result<(String, Reader), &'static str> {
        let refuse = |reason: &'static str, extra: Value| {
            self.skipped(url, reason, extra);
            Err(reason)
        };
        let Some(site) = site_of(url) else {
            return refuse("not_a_web_page", json!({}));
        };
        if !switched_on(sites, &site) {
            return refuse("site_off", json!({"site": site, "from": from}));
        }
        if paused {
            return refuse("automation_paused", json!({}));
        }
        if rendered {
            return match reader_for(url) {
                Some(reader)
                    if reader.rendered && self.fresh(owner, url, now, RENDERED_REREAD_AFTER_MS) =>
                {
                    Ok((site, reader))
                }
                _ => Err("not_new"),
            };
        }
        let Some(reader) = reader_for(url) else {
            return refuse("not_an_item_page", json!({}));
        };
        let window = if reader.rendered {
            RENDERED_REREAD_AFTER_MS
        } else {
            REREAD_AFTER_MS
        };
        if !self.fresh(owner, url, now, window) {
            return refuse("read_recently", json!({}));
        }
        Ok((site, reader))
    }

    /// One `page_skipped` line: a page reported to capture and not read, and why.
    fn skipped(&self, url: &str, reason: &str, extra: Value) {
        let mut entry = json!({"event": "page_skipped", "url": url, "reason": reason});
        if let Value::Object(extra) = extra {
            for (key, value) in extra.into_iter().filter(|(_, v)| !v.is_null()) {
                entry[key] = value;
            }
        }
        self.log(entry);
    }

    /// One activity line: what was read or sent, when. Never the token.
    fn log(&self, mut entry: Value) {
        entry["at_ms"] = json!(now_ms());
        let write = || -> std::io::Result<()> {
            std::fs::create_dir_all(&self.dir)?;
            let mut file = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.dir.join(ACTIVITY_FILE))?;
            writeln!(file, "{entry}")
        };
        if let Err(error) = write() {
            log::warn!("capture activity log write failed: {error}");
        }
    }
}

/// `capture.page {url, tab_ref, from?, error?, rendered?}`: read a page the owner opened, when its
/// site is switched on. `from` is where the navigation started, sent when a switched-on site sent
/// the tab to a site that is off; `error` is an extension that could not report the page;
/// `rendered` is a page reported again because the owner scrolled it. Every page not read
/// leaves one `page_skipped` line saying why. The answer's `rendered` tells the extension to
/// report the page again on scroll.
pub(super) async fn page(state: &Arc<SupervisorState>, params: Value) -> Result<Value> {
    let url = params
        .get("url")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("capture.page needs url"))?
        .to_string();
    if let Some(error) = params.get("error").and_then(Value::as_str) {
        let reason = "extension_error";
        state.capture.skipped(&url, reason, json!({"error": error}));
        return Ok(json!({"read": false, "reason": reason}));
    }
    let Some(tab_ref) = params.get("tab_ref").and_then(Value::as_str) else {
        let reason = "no_tab_ref";
        state.capture.skipped(&url, reason, json!({}));
        return Ok(json!({"read": false, "reason": reason}));
    };
    let Ok(tab) = parse_tab_ref(tab_ref) else {
        let reason = "invalid_tab_ref";
        state.capture.skipped(&url, reason, json!({}));
        return Ok(json!({"read": false, "reason": reason}));
    };
    let Some(device) = params["device_id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
    else {
        return Ok(json!({"read":false,"reason":"Update the RZN extension to save pages"}));
    };
    let tab_ref = tab_ref.to_string();
    let from = params.get("from").and_then(Value::as_str);
    let rendered = params.get("rendered").and_then(Value::as_bool) == Some(true);
    let sites = state.settings.get().capture_sites;
    let (site, reader) = match state.capture.admit(
        &(tab.browser_instance_id.clone(), device.clone()),
        &sites,
        state.control.paused(),
        &url,
        from,
        rendered,
        now_ms(),
    ) {
        Ok(admitted) => admitted,
        Err(reason) => return Ok(json!({"read": false, "reason": reason})),
    };
    ensure_ticker(state);
    let owned = state.clone();
    let workflow_id = reader.workflow;
    tokio::spawn(async move {
        let started = now_ms();
        let entry = json!({"event": "page_read", "url": url, "workflow_id": workflow_id});
        let browser = &tab.browser_instance_id;
        match read(&owned, reader, &url, browser, Some(&tab_ref)).await {
            Ok(items) => {
                let (whole, held) = whole_items(items);
                let again = to_read_whole(reader, &whole, &held);
                // A scroll that found nothing new leaves no line; the page's load left one.
                keep(
                    &owned,
                    &(browser.clone(), device.clone()),
                    entry,
                    whole,
                    held,
                    started,
                    rendered,
                )
                .await;
                if owned.capture.want_whole_in(reader, browser, &device, again) {
                    read_whole_in_background(owned);
                }
            }
            Err(error) => owned.capture.log(read_failed(entry, &error, started)),
        }
    });
    Ok(json!({"read": true, "workflow_id": workflow_id, "site": site, "rendered": reader.rendered}))
}

/// Queue the whole, valid items of one read not queued before unchanged, with one `page_read`
/// line naming them and what was held back (none when `quiet` and nothing came of it).
async fn keep(
    state: &Arc<SupervisorState>,
    owner: &Owner,
    mut entry: Value,
    whole: Vec<Value>,
    mut held: Vec<Value>,
    started: i64,
    quiet: bool,
) {
    let (fresh, invalid) = valid_items(state.capture.unseen(owner, whole));
    held.extend(invalid);
    if quiet && fresh.is_empty() && held.is_empty() {
        return;
    }
    let keys: Vec<Value> = fresh.iter().filter_map(|i| i.get("key").cloned()).collect();
    entry["items"] = json!(keys.len());
    entry["keys"] = Value::Array(keys);
    entry["ms"] = json!(now_ms() - started);
    if quiet {
        entry["rendered"] = Value::Bool(true);
    }
    if !held.is_empty() {
        entry["truncated"] = Value::Array(held);
    }
    state.capture.log(entry);
    state.capture.offer(owner, fresh, now_ms()).await;
}

fn read_failed(mut entry: Value, error: &anyhow::Error, started: i64) -> Value {
    entry["items"] = json!(0);
    entry["error"] = json!(format!("{error:#}"));
    entry["ms"] = json!(now_ms() - started);
    entry
}

/// Read the posts waiting in [`Capture::want_whole_in`], one at a time, each with its site's
/// reader run whole in a background tab; [`WHOLE_GAP`] between reads. Nothing is read while
/// automation is paused (the posts waiting are dropped).
fn read_whole_in_background(state: Arc<SupervisorState>) {
    tokio::spawn(async move {
        while let Some((
            WholeReader {
                reader,
                browser,
                device,
            },
            url,
        )) = state.capture.next_whole()
        {
            if state.control.paused() {
                continue;
            }
            let started = now_ms();
            let entry = json!({"event": "page_read", "url": url, "workflow_id": reader.workflow,
                "in_background": true});
            match read(&state, reader, &url, &browser, None).await {
                Ok(items) => {
                    let (whole, held) = whole_items(items);
                    keep(
                        &state,
                        &(browser, device),
                        entry,
                        whole,
                        held,
                        started,
                        false,
                    )
                    .await;
                }
                Err(error) => state.capture.log(read_failed(entry, &error, started)),
            }
            tokio::time::sleep(WHOLE_GAP).await;
        }
    });
}

/// The posts of one read in place to read again whole ([`read_whole_in_background`]), for the
/// X and LinkedIn readers: a post held back because its text is collapsed ("Show more",
/// "… more"); on an X post page, the post (the page shows its thread only as far as it has
/// drawn it, and long posts of the thread collapsed; read whole, X's own responses give the
/// thread and every text whole). An X Article is read whole in place.
pub(super) fn to_read_whole(reader: Reader, whole: &[Value], held: &[Value]) -> Vec<String> {
    if !matches!(reader.workflow, "x/open" | "linkedin/open") {
        return Vec::new();
    }
    let url = |item: &Value| item.get("url").and_then(Value::as_str).map(str::to_string);
    let collapsed = held
        .iter()
        .filter(|h| h.get("reason").and_then(Value::as_str) == Some("text_collapsed"))
        .filter_map(url);
    let opened = whole
        .iter()
        .filter(|item| {
            reader.workflow == "x/open"
                && !reader.rendered
                && item.pointer("/fields/is_article").and_then(Value::as_bool) != Some(true)
        })
        .filter_map(url);
    collapsed.chain(opened).collect()
}

/// `capture.flush`: send whatever is waiting now.
pub(super) async fn flush(state: &Arc<SupervisorState>) -> Result<Value> {
    let sent = state.capture.tick(now_ms(), true).await;
    Ok(json!({"items": sent}))
}

fn ensure_ticker(state: &Arc<SupervisorState>) {
    if state.capture.ticker.set(()).is_err() {
        return;
    }
    let weak = Arc::downgrade(state);
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(FLUSH_TICK);
        loop {
            ticker.tick().await;
            let Some(state) = weak.upgrade() else { return };
            state.capture.tick(now_ms(), false).await;
        }
    });
}

/// How a page is read: the workflow, the parameter its URL goes in, and whether the page lists
/// posts read from what it has rendered (read again when the owner scrolls).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Reader {
    pub workflow: &'static str,
    pub param: &'static str,
    pub rendered: bool,
}

const fn reader(workflow: &'static str, param: &'static str, rendered: bool) -> Option<Reader> {
    Some(Reader {
        workflow,
        param,
        rendered,
    })
}

/// X pages under these first path segments are not lists of posts to capture (messages,
/// settings, notifications and the like); `i` is allowed only for lists.
const X_NOT_LISTS: [&str; 14] = [
    "messages",
    "settings",
    "notifications",
    "compose",
    "login",
    "logout",
    "signup",
    "account",
    "i",
    "explore",
    "jobs",
    "tos",
    "privacy",
    "intent",
];

/// The reader of a page: the site's reader for an X post or article, a LinkedIn post or a Reddit
/// thread; the same X or LinkedIn reader, from what is rendered, for a page listing posts (the
/// X home timeline, a profile, a list, a search; the LinkedIn feed, an activity list, a company
/// page); `None` for another page of those sites; `web/page` for every other site, LinkedIn
/// articles (`/pulse/`) included.
pub(super) fn reader_for(url: &str) -> Option<Reader> {
    let parsed = url::Url::parse(url).ok()?;
    let site = site_of(url)?;
    let segments: Vec<&str> = parsed
        .path_segments()
        .map(|s| s.filter(|seg| !seg.is_empty()).collect())
        .unwrap_or_default();
    let on = |domain: &str| site == domain || site.ends_with(&format!(".{domain}"));
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if on("x.com") || on("twitter.com") {
        // /<handle>/status/<id>, /<handle>/article/<id>, /i/web/status/<id>
        let post = segments
            .windows(2)
            .any(|w| matches!(w[0], "status" | "article") && digits(w[1]));
        if post {
            return reader("x/open", "url", false);
        }
        let list = match segments.as_slice() {
            ["home"] | ["search"] => true,
            ["i", "lists", id] => digits(id),
            [handle] | [handle, "with_replies" | "highlights" | "articles"] => {
                !X_NOT_LISTS.contains(handle)
            }
            _ => false,
        };
        return if list {
            reader("x/open", "url", true)
        } else {
            None
        };
    }
    if on("linkedin.com") {
        let path = parsed.path();
        let post = ["urn:li:activity:", "urn:li:share:", "urn:li:ugcPost:"]
            .iter()
            .any(|urn| path.contains(urn))
            || (segments.first() == Some(&"posts") && path.contains("-activity-"));
        if post {
            return reader("linkedin/open", "url", false);
        }
        if segments.first() == Some(&"pulse") && segments.len() == 2 {
            return reader(WEB_PAGE_WORKFLOW, "url", false);
        }
        let list = matches!(
            segments.as_slice(),
            ["feed"]
                | ["in", _]
                | ["in", _, "recent-activity", ..]
                | ["company" | "showcase", _]
                | ["company" | "showcase", _, "posts"]
        );
        return if list {
            reader("linkedin/open", "url", true)
        } else {
            None
        };
    }
    if on("reddit.com") {
        let thread = segments
            .windows(2)
            .any(|w| w[0] == "comments" && w[1].bytes().all(|b| b.is_ascii_alphanumeric()));
        return if thread {
            reader("reddit/thread", "post", false)
        } else {
            None
        };
    }
    reader(WEB_PAGE_WORKFLOW, "url", false)
}

/// The items that pass the `rzn.item/v2` rules, and the keys and first errors of those that do
/// not (one bad item would make the push door refuse the whole batch).
pub(super) fn valid_items(items: Vec<Value>) -> (Vec<Value>, Vec<Value>) {
    let mut held = Vec::new();
    let valid = items
        .into_iter()
        .filter(|item| match rzn_core::item_contract::check_item(item) {
            Ok(()) => true,
            Err(errors) => {
                let error = errors.into_iter().next().unwrap_or_default();
                held.push(json!({"key": item.get("key"), "reason": "invalid", "error": error}));
                false
            }
        })
        .collect();
    (valid, held)
}

/// An item's content without its counts (they change on every read), for [`Capture::unseen`].
fn fingerprint(item: &Value) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut item = item.clone();
    if let Some(item) = item.as_object_mut() {
        item.remove("counts");
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    item.to_string().hash(&mut hasher);
    hasher.finish()
}

/// The items to queue, and the keys and reasons of those held back as `truncated`.
pub(super) fn whole_items(items: Vec<Value>) -> (Vec<Value>, Vec<Value>) {
    let mut held = Vec::new();
    let whole = items
        .into_iter()
        .filter(
            |item| match item.get("truncated").filter(|t| !t.is_null()) {
                Some(truncated) => {
                    held.push(
                        json!({"key": item.get("key"), "reason": truncated.get("reason"),
                        "url": item.get("url")}),
                    );
                    false
                }
                None => true,
            },
        )
        .collect();
    (whole, held)
}

#[async_trait]
impl JobRpc for SupervisorState {
    async fn call(&self, method: &'static str, params: Value) -> Result<Value> {
        self.dispatch_job(method, params).await
    }
}

/// Bind the owner's tab only for a filtered in-place read. A whole read uses
/// an extension-owned background tab in the same browser.
async fn read(
    state: &SupervisorState,
    reader: Reader,
    url: &str,
    browser: &str,
    tab_ref: Option<&str>,
) -> Result<Vec<Value>> {
    let path = state.resolve_local_workflow(reader.workflow)?;
    let mut manifest: Value = serde_json::from_slice(&std::fs::read(&path)?)
        .with_context(|| format!("read workflow {}", path.display()))?;
    if tab_ref.is_some() {
        in_place(&mut manifest)?;
    }
    let mut job = JobEnvelope {
        job_id: format!("capture-{}", Uuid::new_v4()),
        workflow_id: reader.workflow.to_owned(),
        workflow_hash: manifest_content_hash(&manifest),
        manifest: Some(manifest),
        params: [(reader.param.to_owned(), json!(url))]
            .into_iter()
            .collect(),
        options: JobOptions {
            tab_ref: tab_ref.map(str::to_owned),
            keep_tab_open: Some(tab_ref.is_some()),
            deadline_ms: Some(now_ms() as u64 + READ_DEADLINE.as_millis() as u64),
            snapshot: Some(JobSnapshot::None),
            screenshots: Some(false),
            ..JobOptions::default()
        },
    };
    let target = json!({"browser_instance_id": browser});
    let deadline = async {
        tokio::time::sleep(READ_DEADLINE).await;
        Stop::Deadline
    };
    // Do not replay a read after interruption: the owner's tab may have navigated.
    run_job(state, &mut job, Some(&target), false, deadline, |_| {}).await?;
    // The supervisor records the complete result before publishing its terminal
    // event, including outputs that were too large to fit in that event.
    let (_, result) = state
        .run_store
        .get(&job.job_id)?
        .context("missing capture result")?;
    if result.status != rzn_contracts::workflow::RunStatus::Succeeded {
        return Err(anyhow!("read failed: {}", failure_of(&result)));
    }
    let mut output = result.output;
    let account = take_account(&mut output)?;
    let held = reader_site(reader).and_then(|system| {
        let known = crate::supervisor_fleet::known_accounts(tab_ref, system);
        state.capture.account_drift(system, &account, &known)
    });
    if let Some(drift) = held {
        bail!("{drift}");
    }
    items_of(output)
}

/// The site whose account a read is bound to; a page of any other site has none.
fn reader_site(reader: Reader) -> Option<&'static str> {
    let (system, _) = reader.workflow.split_once('/')?;
    (system != "web").then_some(system)
}

/// Takes the producing account off a read's output: it describes the read and is not part of the
/// item the door gets.
pub(super) fn take_account(output: &mut Option<Value>) -> Result<ProducingAccount> {
    let Some(Value::Object(read)) = output else {
        return Ok(ProducingAccount::Unknown);
    };
    let account = ProducingAccount::of(&Value::Object(read.clone())).map_err(|e| anyhow!(e))?;
    read.remove("account");
    Ok(account.unwrap_or(ProducingAccount::Unknown))
}

/// Why a read failed: the run's error and, when a step failed, what that step said (a script's
/// own error message, which the run's error alone does not carry).
pub(super) fn failure_of(result: &rzn_contracts::workflow::RunResult) -> String {
    let error = result
        .error
        .as_ref()
        .map(|e| e.message.clone())
        .unwrap_or_else(|| format!("{:?}", result.status));
    match &result.failure_summary {
        Some(step) if !step.message.is_empty() => format!("{error}: {}", step.message),
        _ => error,
    }
}

/// Keep only the steps a read in place runs: those that declare nothing but `read_only` and
/// are not of a kind in [`NOT_IN_PLACE`]. Script steps are told they run in place and get no
/// captured responses. A workflow that writes to the site is refused.
pub(super) fn in_place(manifest: &mut Value) -> Result<()> {
    let writes = manifest
        .get("side_effects")
        .and_then(Value::as_array)
        .is_some_and(|effects| {
            effects
                .iter()
                .any(|e| e.get("class").and_then(Value::as_str) == Some("external_write"))
        });
    if writes {
        return Err(anyhow!("a capture read never runs a workflow that writes"));
    }
    let steps = manifest
        .get_mut("steps")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| anyhow!("workflow has no steps"))?;
    steps.retain(|step| {
        let kind = step
            .pointer("/action/kind")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let read_only = step
            .pointer("/action/side_effects")
            .and_then(Value::as_array)
            .is_some_and(|effects| {
                !effects.is_empty() && effects.iter().all(|e| e.as_str() == Some("read_only"))
            });
        read_only && !NOT_IN_PLACE.contains(&kind) && !kind.starts_with("scroll")
    });
    if steps.is_empty() {
        return Err(anyhow!("nothing of the workflow runs in place"));
    }
    for step in steps.iter_mut() {
        let kind = step.pointer("/action/kind").and_then(Value::as_str);
        if !kind.is_some_and(|k| SCRIPT_STEPS.contains(&k)) {
            continue;
        }
        if let Some(inputs) = step
            .pointer_mut("/action/inputs")
            .and_then(Value::as_object_mut)
        {
            inputs.remove("captured_responses");
            let params = inputs.entry("params").or_insert_with(|| json!({}));
            if let Some(params) = params.as_object_mut() {
                params.insert("in_place".into(), Value::Bool(true));
            }
        }
    }
    Ok(())
}

/// The items a read returned: one `rzn.item/v2`, or a page of them.
pub(super) fn items_of(output: Option<Value>) -> Result<Vec<Value>> {
    let output = output.ok_or_else(|| anyhow!("the read returned nothing"))?;
    match output.get("type").and_then(Value::as_str) {
        Some("rzn.item/v2") => Ok(vec![output]),
        Some("rzn.items/v2") => Ok(output
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()),
        other => Err(anyhow!("the read returned {other:?}, not rzn.item/v2")),
    }
}

/// The site of a web page: its host, lowercase, without `www.`; `None` for anything else.
pub(super) fn site_of(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    Some(host.strip_prefix("www.").unwrap_or(&host).to_string())
}

/// A site is on when it, or a domain it belongs to, is in the owner's list.
pub(super) fn switched_on(sites: &[String], site: &str) -> bool {
    sites.iter().any(|on| {
        let on = on.trim().to_ascii_lowercase();
        let on = on.strip_prefix("www.").unwrap_or(&on);
        !on.is_empty() && (site == on || site.ends_with(&format!(".{on}")))
    })
}

fn lock<T>(m: &StdMutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
#[tokio::test]
async fn dashboard_and_capture_use_whole_jobs_capture() {
    use super::tests::whole_jobs::{acknowledge, connect, state};
    use rzn_contracts::workflow::RUN_RESULT_CONTRACT;

    let state = Arc::new(state());
    let mut edge = connect(&state, "edge").await;
    let mut chrome = connect(&state, "chrome").await;
    let epoch = state.native_bridges.lock().await["chrome"].epoch;
    let dir = state.paths.app_base.join("workflow_cache/x/open");
    std::fs::create_dir_all(&dir).unwrap();
    let manifest = json!({"id":"x/open","steps":[
        {"action":{"kind":"navigate_to_url","side_effects":["browser_state"]}},
        {"action":{"kind":"execute_javascript","side_effects":["read_only"],
            "inputs":{"captured_responses":true}}}
    ]});
    std::fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
    state
        .settings
        .patch(json!({"capture_sites":["x.com"]}))
        .unwrap();
    let url = "https://x.com/ada/status/1";
    let tab = "rzn://browser/profile-chrome/tab/42";
    let reply = state
        .dispatch_shared(
            "capture.page",
            json!({"url":url,"tab_ref":tab,"device_id":"device"}),
        )
        .await
        .unwrap();
    assert_eq!(reply["read"], true);
    let item = json!({"type":"rzn.item/v2","key":"x:post:1","kind":"post","url":url,
        "author":{"name":"Ada","id":"ada"},"published_in":{"name":"X","id":"x.com"},
        "published_at":"2026-11-20T09:00:00Z","blocks":[{"id":"1","kind":"post","text":"hi"}]});

    // An opened post causes a second, whole read. The bridge fixture accepts only
    // readiness pings and one job_submit per read, never native step commands.
    for in_owner_tab in [true, false] {
        let payload = acknowledge(&state, "chrome", &mut chrome).await;
        let job = &payload["job"];
        assert_eq!(job["params"], json!({"url":url}));
        assert_eq!(job["options"]["keep_tab_open"], in_owner_tab);
        assert_eq!(job["options"]["snapshot"], "none");
        assert_eq!(job["options"]["screenshots"], false);
        assert_eq!(
            job["workflow_hash"],
            manifest_content_hash(&job["manifest"])
        );
        if in_owner_tab {
            assert_eq!(job["options"]["tab_ref"], tab);
            let steps = job["manifest"]["steps"].as_array().unwrap();
            assert_eq!(steps.len(), 1);
            let inputs = &steps[0]["action"]["inputs"];
            assert_eq!(inputs["params"]["in_place"], true);
            assert!(inputs.get("captured_responses").is_none());
        } else {
            assert!(job["options"].get("tab_ref").is_none());
            assert_eq!(job["manifest"], manifest);
            assert_eq!(lock(&state.capture.batch)[0].items, vec![item.clone()]);
        }
        let run = json!({"version":RUN_RESULT_CONTRACT,"run_id":job["job_id"],
            "workflow_id":"x/open","status":"succeeded","output":item});
        state
            .receive_job_message(
                "chrome",
                epoch,
                &json!({
                    "requester":payload["requester"],"message":{"type":"job_status_reply",
                        "job_id":job["job_id"],"status":"succeeded","result":{
                            "run_result":run,"artifacts":[],"workflow_hash":job["workflow_hash"],
                            "result_hash":manifest_content_hash(&run)}}
                }),
            )
            .await
            .unwrap();
    }
    assert!(chrome.try_recv().is_err());
    assert!(edge.try_recv().is_err());
}

#[cfg(test)]
#[path = "supervisor_capture_tests.rs"]
mod tests;
