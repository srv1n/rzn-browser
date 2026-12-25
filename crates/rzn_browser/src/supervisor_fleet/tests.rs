//! The helper keeps the catalog in step and never asks for a job; what the claim loop before
//! WAS-T-0052 left on disk is posted or closed, once.
//!
//! The control-plane HTTP path is covered with a real axum mock server that records every
//! request, and with an in-memory `MockApi` where the loop's order matters.

use super::accounts::{canonical_handle, AccountStore};
use super::browsers::status_of;
use super::*;

use axum::body::Bytes;
use axum::http::{Method, StatusCode, Uri};
use axum::{Json, Router};

use rzn_contracts::fleet::FleetError;

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

fn temp_dir(tag: &str) -> PathBuf {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("rzn-fleet-loop-{tag}-{unique}"));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

/// A journal line as the claim loop wrote it.
fn journal_line(job_id: &str, state: &str, lease: i64) -> String {
    json!({
        "job_id": job_id, "state": state, "ts_ms": 1, "workflow_id": "linkedin/posts",
        "workflow_hash": "a".repeat(64), "single_delivery": true, "lease_expires_at_ms": lease,
    })
    .to_string()
}

fn stored_result(job_id: &str) -> FleetResultPost {
    FleetResultPost {
        job_id: job_id.to_string(),
        status: FleetJobTerminalStatus::Succeeded,
        run_result: RunResult {
            version: RUN_RESULT_CONTRACT.to_string(),
            run_id: format!("run-{job_id}"),
            workflow_id: "linkedin/posts".to_string(),
            status: RunStatus::Succeeded,
            output: Some(json!({ "ok": true })),
            artifacts: Vec::new(),
            warnings: Vec::new(),
            steps: Vec::new(),
            debug: None,
            error: None,
            failure_summary: None,
        },
        error: None,
        started_at_ms: 1,
        finished_at_ms: 2,
        lease_expires_at_ms: Some(7),
    }
}

async fn wait_until<F: Fn() -> bool>(pred: F, label: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        if pred() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for: {label}");
}

#[derive(Default)]
struct MockInner {
    posts: Vec<FleetResultPost>,
    fail_next_posts: usize,
    catalog_reads: usize,
    /// Answers, first to last, before the default empty catalog `h1`.
    script: Vec<FleetCallError>,
}

#[derive(Default)]
struct MockApi(Mutex<MockInner>);

impl MockApi {
    fn posts(&self) -> Vec<FleetResultPost> {
        self.0.lock().unwrap().posts.clone()
    }

    fn catalog_reads(&self) -> usize {
        self.0.lock().unwrap().catalog_reads
    }
}

#[async_trait]
impl FleetApi for MockApi {
    async fn post_result(
        &self,
        _job_id: &str,
        post: &FleetResultPost,
    ) -> Result<FleetResultAck, FleetCallError> {
        let mut inner = self.0.lock().unwrap();
        if inner.fail_next_posts > 0 {
            inner.fail_next_posts -= 1;
            return Err(FleetCallError::Network("mock post failure".to_string()));
        }
        inner.posts.push(post.clone());
        Ok(FleetResultAck {
            ok: true,
            job_status: "accepted".to_string(),
            deduped: true,
        })
    }

    async fn catalog(&self) -> Result<FleetCatalog, FleetCallError> {
        let mut inner = self.0.lock().unwrap();
        inner.catalog_reads += 1;
        if !inner.script.is_empty() {
            return Err(inner.script.remove(0));
        }
        Ok(FleetCatalog {
            catalog_hash: "h1".to_string(),
            workflows: Vec::new(),
        })
    }
}

fn build_loop(dir: &Path, api: Arc<dyn FleetApi>, server: &str) -> FleetLoop {
    FleetLoop {
        api,
        shared: Arc::new(FleetShared::new()),
        journal: Arc::new(Journal::open(dir.join(JOURNAL_FILENAME)).unwrap()),
        results_dir: dir.join(RESULTS_DIRNAME),
        interval_ms_override: Some(15),
        app_base: dir.to_path_buf(),
        catalog_sync: CatalogSync {
            cache: Arc::new(WorkflowCache::new(dir.join("cache"))),
            fetcher: Arc::new(HttpManifestFetcher::new(server, "fld_secret")),
            held_path: dir.join(HELD_CATALOG_FILENAME),
            workflows_dir: dir.join("fleet"),
            forks: crate::fleet_cli::repair::Dirs {
                user: dir.join("user"),
                fleet: dir.join("fleet"),
                builtin: dir.join("builtin"),
                trash: dir.join("trash"),
            },
        },
    }
}

/// A fleet server that records every request and answers `answer(method, path)`.
async fn spawn_http_mock(
    answer: impl Fn(&Method, &str) -> (StatusCode, Value) + Clone + Send + Sync + 'static,
) -> (String, Arc<Mutex<Vec<String>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let router = Router::new().fallback(move |method: Method, uri: Uri, _body: Bytes| {
        record
            .lock()
            .unwrap()
            .push(format!("{method} {}", uri.path()));
        let (status, body) = answer(&method, uri.path());
        async move { (status, Json(body)) }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (format!("http://{addr}"), seen)
}

// ---------------------------------------------------------------------------
// WAS-T-0052 A1: the catalog without a check-in
// ---------------------------------------------------------------------------

#[tokio::test]
async fn helper_never_claims_and_still_syncs_the_catalog() {
    let dir = temp_dir("never-claims");
    let mut manifest: Value = serde_json::from_str(include_str!(
        "../../../../workflows/_smoke/fleet-tier1.json"
    ))
    .unwrap();
    manifest["id"] = json!("s/a");
    manifest["system"] = json!("s");
    let hash = crate::workflow_cache::manifest_content_hash(&manifest);
    let (base, seen) = spawn_http_mock(move |_, path| match path {
        "/v1/fleet/catalog" => (
            StatusCode::OK,
            json!({ "catalog_hash": "h1", "workflows": [
                { "workflow_id": "s/a", "content_hash": hash, "status": "active", "system": "s" }
            ] }),
        ),
        // A server that would hand a job to anyone who asked.
        "/v1/fleet/poll" => (
            StatusCode::OK,
            json!({ "device_status": "active", "jobs": [{
                "job_id": "job_1", "workflow_id": "s/a", "workflow_hash": hash, "params": {}
            }] }),
        ),
        _ => (
            StatusCode::OK,
            json!({ "workflow_id": "s/a", "content_hash": hash, "manifest": manifest }),
        ),
    })
    .await;
    let api = Arc::new(HttpFleetApi::new(base.clone(), "fld_secret"));
    let fleet = build_loop(&dir, api, &base);
    let shared = fleet.shared.clone();
    let handle = tokio::spawn(fleet.run());
    let reads = || {
        let seen = seen.lock().unwrap();
        seen.iter()
            .filter(|r| *r == "GET /v1/fleet/catalog")
            .count()
    };
    wait_until(|| reads() >= 5, "five catalog reads").await;
    assert_eq!(shared.status_json()["state"], "catalog_sync");
    assert!(shared.status_json()["last_sync_ms"].is_i64());
    shared.request_stop("test over");
    handle.await.unwrap();

    assert!(dir.join("fleet/s/a.json").is_file(), "local runs have it");
    let seen = seen.lock().unwrap();
    let rest: Vec<_> = seen
        .iter()
        .filter(|r| *r != "GET /v1/fleet/catalog")
        .collect();
    assert_eq!(rest.len(), 1, "one manifest and nothing else: {rest:?}");
    assert!(rest[0].starts_with("GET /v1/fleet/workflows/"), "{rest:?}");
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn only_an_answer_that_names_device_revoked_is_a_stop() {
    let coded = |code: &str| json!({ "error": { "code": code, "message": "no" } });
    let bare = json!({ "code": error_codes::DEVICE_REVOKED, "message": "no" });
    let revoked = coded(error_codes::DEVICE_REVOKED);
    let dormant = coded(error_codes::DEVICE_DORMANT);
    let plain = coded("unauthorized");
    let (no, forbidden) = (StatusCode::UNAUTHORIZED, StatusCode::FORBIDDEN);
    // The catalog's answer, the device page's answer, and whether the loop must stop.
    for (what, catalog, device, stops) in [
        (
            "401, dormant",
            (no, plain.clone()),
            (forbidden, dormant.clone()),
            false,
        ),
        (
            "403, no reason",
            (forbidden, json!("no")),
            (forbidden, json!("no")),
            false,
        ),
        (
            "403, dormant",
            (forbidden, dormant.clone()),
            (forbidden, dormant),
            false,
        ),
        (
            "401, no reason at all",
            (no, json!(null)),
            (no, plain.clone()),
            false,
        ),
        (
            "403, revoked",
            (forbidden, revoked.clone()),
            (no, plain.clone()),
            true,
        ),
        (
            "403, revoked, no envelope",
            (forbidden, bare),
            (no, plain.clone()),
            true,
        ),
        // Today's server: the catalog hides the reason, the device page gives it.
        ("401, revoked", (no, plain), (forbidden, revoked), true),
    ] {
        let (base, _) = spawn_http_mock(move |_, path| match path {
            "/v1/fleet/catalog" => catalog.clone(),
            _ => device.clone(),
        })
        .await;
        match HttpFleetApi::new(base, "fld_secret").catalog().await {
            Err(FleetCallError::Revoked { .. }) => assert!(stops, "{what}"),
            Err(FleetCallError::Refused(_)) => assert!(!stops, "{what}"),
            other => panic!("{what}: {other:?}"),
        }
    }
    assert!(fleet_error("not json").is_none());
}

#[tokio::test]
async fn a_network_error_and_a_refusal_retry_and_revoked_ends_the_loop() {
    let dir = temp_dir("stops");
    let api = Arc::new(MockApi::default());
    api.0.lock().unwrap().script = vec![
        FleetCallError::Network("boom".to_string()),
        FleetCallError::Refused("catalog status 401".to_string()),
        FleetCallError::Revoked {
            message: "device token revoked".to_string(),
        },
    ];
    let fleet = build_loop(&dir, api.clone(), "http://127.0.0.1:9");
    let shared = fleet.shared.clone();
    fleet.run().await;
    assert_eq!(api.catalog_reads(), 3);
    assert_eq!(shared.status_json()["state"], json!("stopped_revoked"));
    let _ = fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------------------
// WAS-T-0052 A6: what the claim loop left on disk
// ---------------------------------------------------------------------------

#[tokio::test]
async fn leftovers_of_the_claim_loop_are_posted_or_closed_once() {
    let dir = temp_dir("leftovers");
    fs::create_dir_all(dir.join(RESULTS_DIRNAME)).unwrap();
    fs::write(
        dir.join(JOURNAL_FILENAME),
        [
            journal_line("job_accepted", "accepted", 5),
            journal_line("job_running", "accepted", 6),
            journal_line("job_running", "running", 6),
            // Ran to the end; the helper stopped before it journaled that.
            journal_line("job_stored", "running", 7),
            journal_line("job_finished", "finished", 7),
            journal_line("job_posted", "posted", 0),
            "{\"torn".to_string(),
        ]
        .join("\n"),
    )
    .unwrap();
    for job in ["job_stored", "job_finished", "job_posted"] {
        persist_result(&dir.join(RESULTS_DIRNAME), job, &stored_result(job)).unwrap();
    }

    let api = Arc::new(MockApi::default());
    // The first post is lost on the way: that result is kept and sent again.
    api.0.lock().unwrap().fail_next_posts = 1;
    let fleet = build_loop(&dir, api.clone(), "http://127.0.0.1:9");
    let (shared, journal) = (fleet.shared.clone(), fleet.journal.clone());
    let handle = tokio::spawn(fleet.run());
    wait_until(|| api.posts().len() >= 4, "every leftover posted").await;
    let reads = api.catalog_reads();
    wait_until(|| api.catalog_reads() >= reads + 3, "later rounds").await;
    shared.request_stop("test over");
    handle.await.unwrap();

    let mut posts = api.posts();
    posts.sort_by(|a, b| a.job_id.cmp(&b.job_id));
    let sent: Vec<_> = posts
        .iter()
        .map(|p| (p.job_id.as_str(), p.status.clone(), p.lease_expires_at_ms))
        .collect();
    use FleetJobTerminalStatus::{Aborted, Succeeded};
    assert_eq!(
        sent,
        vec![
            ("job_accepted", Aborted, Some(5)),
            ("job_finished", Succeeded, Some(7)),
            ("job_running", Aborted, Some(6)),
            ("job_stored", Succeeded, Some(7)),
        ],
        "each once, a stored result as it was, and nothing already posted"
    );
    // The run ended with the supervisor, not on the site: the server gives the job back
    // without spending its attempt (spec 14.6), as for a browser that closed mid-run.
    let summary = posts[0].run_result.failure_summary.as_ref().unwrap();
    assert_eq!(summary.error_class, "browser_unavailable");
    assert!(journal
        .latest_per_job()
        .iter()
        .all(|e| e.state == JournalState::Posted));
    assert_eq!(
        fs::read_dir(dir.join(RESULTS_DIRNAME)).unwrap().count(),
        0,
        "no result file left"
    );

    // The next start has nothing to do.
    let again = Arc::new(MockApi::default());
    let fleet = build_loop(&dir, again.clone(), "http://127.0.0.1:9");
    let shared = fleet.shared.clone();
    let handle = tokio::spawn(fleet.run());
    wait_until(|| again.catalog_reads() >= 2, "a second start").await;
    shared.request_stop("test over");
    handle.await.unwrap();
    assert!(again.posts().is_empty());
    let _ = fs::remove_dir_all(dir);
}

/// A stored result the server refuses: `answer` for the post, an empty catalog otherwise. Gives
/// how many times it was posted over five rounds and whether its file is still there.
async fn refused_result(tag: &str, status: StatusCode, body: Value) -> (usize, bool) {
    let dir = temp_dir(tag);
    persist_result(&dir.join(RESULTS_DIRNAME), "job_1", &stored_result("job_1")).unwrap();
    let (base, seen) = spawn_http_mock(move |_, path| match path {
        "/v1/fleet/catalog" => (
            StatusCode::OK,
            json!({ "catalog_hash": "h1", "workflows": [] }),
        ),
        _ => (status, body.clone()),
    })
    .await;
    let count = |what: &str| seen.lock().unwrap().iter().filter(|r| *r == what).count();
    let api = Arc::new(HttpFleetApi::new(base.clone(), "fld_secret"));
    let fleet = build_loop(&dir, api, &base);
    let shared = fleet.shared.clone();
    let handle = tokio::spawn(fleet.run());
    wait_until(|| count("GET /v1/fleet/catalog") >= 5, "five rounds").await;
    // The refused post says nothing about the catalog.
    assert_eq!(shared.status_json().get("reason"), None);
    shared.request_stop("test over");
    handle.await.unwrap();
    let kept = dir.join(RESULTS_DIRNAME).join("job_1.json").exists();
    let _ = fs::remove_dir_all(dir);
    (count("POST /v1/fleet/jobs/job_1/result"), kept)
}

#[tokio::test]
async fn a_result_the_server_will_never_take_is_dropped_and_others_are_kept() {
    let error = |code: &str| json!({ "error": { "code": code, "message": "no" } });
    let gone = refused_result("404", StatusCode::NOT_FOUND, error("not_found")).await;
    assert_eq!(gone, (1, false), "404: the job is gone");
    let lost = refused_result(
        "409",
        StatusCode::CONFLICT,
        error(error_codes::JOB_NOT_CLAIMED_BY_DEVICE),
    )
    .await;
    assert_eq!(lost, (1, false), "409: the claim is gone");
    for (tag, status, body) in [
        (
            "403",
            StatusCode::FORBIDDEN,
            error(error_codes::DEVICE_DORMANT),
        ),
        ("404-bare", StatusCode::NOT_FOUND, json!("not found")),
    ] {
        let (posts, kept) = refused_result(tag, status, body).await;
        assert!(posts >= 2 && kept, "{tag}: kept and tried again ({posts})");
    }
}

#[tokio::test]
async fn a_failed_post_leaves_the_catalog_interval_alone() {
    let dir = temp_dir("post-interval");
    persist_result(&dir.join(RESULTS_DIRNAME), "job_1", &stored_result("job_1")).unwrap();
    let api = Arc::new(MockApi::default());
    api.0.lock().unwrap().fail_next_posts = usize::MAX;
    let fleet = build_loop(&dir, api.clone(), "http://127.0.0.1:9");
    let shared = fleet.shared.clone();
    let handle = tokio::spawn(fleet.run());
    // At 15 ms a round this takes well under a second; doubling from 15 ms it would take 15 s.
    wait_until(|| api.catalog_reads() >= 11, "eleven rounds").await;
    shared.request_stop("test over");
    handle.await.unwrap();
    assert!(dir.join(RESULTS_DIRNAME).join("job_1.json").exists());
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn a_failing_catalog_says_so_and_keeps_the_last_good_time() {
    let dir = temp_dir("catalog-reason");
    let api = Arc::new(MockApi::default());
    let mut fleet = build_loop(&dir, api.clone(), "http://127.0.0.1:9");
    fleet.interval_ms_override = Some(40);
    let shared = fleet.shared.clone();
    let reason = |shared: &FleetShared| {
        shared.status_json()["reason"]
            .as_str()
            .unwrap_or_default()
            .to_string()
    };
    let handle = tokio::spawn(fleet.run());
    wait_until(|| api.catalog_reads() >= 1, "a good read").await;
    api.0.lock().unwrap().script = vec![FleetCallError::Network("catalog status 503".to_string())];
    wait_until(
        || reason(&shared) == "not updating: catalog status 503",
        "the failure as the reason",
    )
    .await;
    assert!(shared.status_json()["last_sync_ms"].is_i64());
    wait_until(|| reason(&shared).is_empty(), "cleared by a good read").await;
    shared.request_stop("test over");
    handle.await.unwrap();
    let _ = fs::remove_dir_all(dir);
}

/// The catalog, then a refusal of `refused` (the catalog, or a manifest it lists), then a newer
/// catalog: nothing is lost in between and the sync resumes in the same loop.
async fn refusal_and_recovery(tag: &str, status: StatusCode, refused: &'static str) {
    let dir = temp_dir(tag);
    let manifest_of = |id: &str| {
        let mut manifest: Value = serde_json::from_str(include_str!(
            "../../../../workflows/_smoke/fleet-tier1.json"
        ))
        .unwrap();
        manifest["id"] = json!(id);
        manifest["system"] = json!("s");
        let hash = crate::workflow_cache::manifest_content_hash(&manifest);
        (hash, manifest)
    };
    let (a, b) = (manifest_of("s/a"), manifest_of("s/b"));
    let phase = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let served = phase.clone();
    let (base, seen) = spawn_http_mock(move |_, path| {
        let entry = |id: &str, hash: &str| json!({ "workflow_id": id, "content_hash": hash, "status": "active", "system": "s" });
        let phase = served.load(Ordering::SeqCst);
        if phase == 1 && path.contains(refused) || path.ends_with("/device/self") {
            return (status, json!({ "error": { "code": "unauthorized", "message": "no" } }));
        }
        let body = match (path, phase) {
            ("/v1/fleet/catalog", 0) => {
                json!({ "catalog_hash": "h1", "workflows": [entry("s/a", &a.0)] })
            }
            ("/v1/fleet/catalog", _) => {
                json!({ "catalog_hash": "h2", "workflows": [entry("s/b", &b.0)] })
            }
            (path, _) => {
                let (id, (hash, manifest)) = if path.contains("s%2Fa") {
                    ("s/a", &a)
                } else {
                    ("s/b", &b)
                };
                json!({ "workflow_id": id, "content_hash": hash, "manifest": manifest })
            }
        };
        (StatusCode::OK, body)
    })
    .await;
    let fleet = build_loop(&dir, Arc::new(HttpFleetApi::new(base.clone(), "t")), &base);
    let shared = fleet.shared.clone();
    let handle = tokio::spawn(fleet.run());
    let file = |id: &str| dir.join("fleet").join(format!("{id}.json"));
    let held = || {
        HeldCatalog::load(&dir.join(HELD_CATALOG_FILENAME))
            .catalog_hash
            .unwrap_or_default()
    };
    wait_until(
        || held() == "h1" && file("s/a").is_file(),
        "the first catalog",
    )
    .await;

    phase.store(1, Ordering::SeqCst);
    let state = || shared.status_json()["state"].clone();
    wait_until(|| state() == "catalog_refused", "the refusal").await;
    let catalogs = || {
        let seen = seen.lock().unwrap();
        seen.iter()
            .filter(|r| *r == "GET /v1/fleet/catalog")
            .count()
    };
    let reads = catalogs();
    // At 15 ms a round; a loop that backed off would not get here in time.
    wait_until(|| catalogs() >= reads + 11, "more rounds").await;
    let status_json = shared.status_json();
    let reason = status_json["reason"].as_str().unwrap();
    assert!(reason.starts_with(REFUSED_REASON), "{reason}");
    assert!(reason.contains(&status.as_u16().to_string()), "{reason}");
    assert!(status_json["last_sync_ms"].is_i64());
    assert!(file("s/a").is_file(), "local runs keep their workflows");
    assert_eq!(held(), "h1", "a refused round is not a sync");
    assert!(
        !shared.set_state(LoopState::CatalogRefused, Some(reason.to_string())),
        "the same answer again is no change, so it is not logged again"
    );

    phase.store(2, Ordering::SeqCst);
    wait_until(
        || held() == "h2" && file("s/b").is_file(),
        "the newer catalog",
    )
    .await;
    wait_until(|| state() == "catalog_sync", "healthy again").await;
    assert_eq!(shared.status_json().get("reason"), None);
    assert!(!file("s/a").exists(), "h2 drops it, once h2 is read whole");
    shared.request_stop("test over");
    handle.await.unwrap();
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn a_refused_catalog_or_manifest_loses_nothing_and_resumes_by_itself() {
    refusal_and_recovery("401", StatusCode::UNAUTHORIZED, "/catalog").await;
    refusal_and_recovery("403", StatusCode::FORBIDDEN, "/catalog").await;
    refusal_and_recovery("manifest-401", StatusCode::UNAUTHORIZED, "/workflows/").await;
    refusal_and_recovery("manifest-403", StatusCode::FORBIDDEN, "/workflows/").await;
}

// ---------------------------------------------------------------------------
// Loop control, status, helpers
// ---------------------------------------------------------------------------

struct PanicApi;

#[async_trait]
impl FleetApi for PanicApi {
    async fn post_result(
        &self,
        _job_id: &str,
        _post: &FleetResultPost,
    ) -> Result<FleetResultAck, FleetCallError> {
        Err(FleetCallError::Network("unused".to_string()))
    }
    async fn catalog(&self) -> Result<FleetCatalog, FleetCallError> {
        panic!("catalog exploded")
    }
}

#[tokio::test]
async fn loop_panic_marks_status_crashed() {
    let dir = temp_dir("loop-panic");
    let fleet = build_loop(&dir, Arc::new(PanicApi), "http://127.0.0.1:9");
    let shared = fleet.shared.clone();
    spawn_supervised(fleet, None).await.unwrap();

    let status = shared.status_json();
    assert_eq!(status["state"], json!("crashed"));
    assert!(status["reason"]
        .as_str()
        .unwrap()
        .contains("catalog exploded"));
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn stop_wakes_sleeping_loop_and_status_stays_disabled() {
    let dir = temp_dir("stop");
    let api = Arc::new(MockApi::default());
    let mut fleet = build_loop(&dir, api.clone(), "http://127.0.0.1:9");
    fleet.interval_ms_override = Some(60_000); // would sleep a minute without the wake
    let shared = fleet.shared.clone();
    let handle = spawn_supervised(fleet, None);

    wait_until(|| api.catalog_reads() >= 1, "first read").await;
    shared.request_stop("fleet unenrolled");
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("stopped loop exits promptly")
        .unwrap();

    // The exiting loop cannot flip status back to running.
    shared.set_state(LoopState::CatalogSync, None);
    let status = shared.status_json();
    assert_eq!(status["state"], json!("disabled"));
    assert_eq!(status["reason"], json!("fleet unenrolled"));
    assert_eq!(api.catalog_reads(), 1, "no read after stop");
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn status_is_per_browser() {
    let a = FleetShared::new();
    let b = FleetShared::new();
    b.set_state(LoopState::CatalogRefused, Some("refused".to_string()));
    let loops = || [("browser-b", &b), ("browser-a", &a)].into_iter();
    assert_eq!(
        status_of(loops(), Some("browser-b"))["state"],
        json!("catalog_refused")
    );
    assert_eq!(
        status_of(loops(), Some("browser-c"))["state"],
        json!("disabled")
    );
    let all = status_of(loops(), None);
    assert_eq!(all["state"], json!("catalog_sync"));
    assert_eq!(all["browsers"]["browser-b"]["reason"], json!("refused"));
}

#[test]
fn backoff_and_jitter() {
    // Backoff grows then caps at 5 minutes.
    assert_eq!(backoff_ms(1_000, 1), 1_000);
    assert_eq!(backoff_ms(1_000, 3), 4_000);
    assert_eq!(backoff_ms(1_000, 30), MAX_BACKOFF_MS);

    // Jitter stays within ±33% of the base.
    for _ in 0..50 {
        let j = jittered_ms(1_000);
        assert!((670..=1_330).contains(&j), "jitter out of bounds: {j}");
    }
}

#[test]
fn handles_are_canonical() {
    for (system, raw, expected) in [
        ("x", " @SaravN ", Some("saravn")),
        ("reddit", "u/Some_User", Some("some_user")),
        ("reddit", "/u/Some_User", Some("some_user")),
        (
            "linkedin",
            "https://www.linkedin.com/in/Sarav-N-123/?trk=x",
            Some("sarav-n-123"),
        ),
        ("linkedin", "sarav-n-123", Some("sarav-n-123")),
        ("x", "@", None),
        ("x", "two words", None),
    ] {
        assert_eq!(canonical_handle(system, raw).as_deref(), expected, "{raw}");
    }
}

// A handle the old helper read is never refreshed now, so it must not hold a capture back.
#[test]
fn only_typed_accounts_count() {
    let dir = temp_dir("accounts");
    let path = dir.join("fleet_accounts.json");
    fs::write(
        &path,
        json!({ "browser-a": [
            { "system": "reddit", "account": "old", "source": "whoami", "checked_at_ms": 1 }
        ] })
        .to_string(),
    )
    .unwrap();
    let store = AccountStore::at(path);
    store.set_typed("browser-a", "x", Some("me"), 5);
    let held = store.accounts("browser-a");
    assert_eq!(held.len(), 1);
    assert_eq!(
        (held[0].system.as_str(), held[0].account.as_str()),
        ("x", "me")
    );
    store.set_typed("browser-a", "x", None, 6);
    assert!(store.accounts("browser-a").is_empty());
    let _ = fs::remove_dir_all(dir);
}
