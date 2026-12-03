//! FLA-T-0003 tests: journal + reconciliation + poll-loop behavior.
//!
//! The control-plane HTTP path is covered both with a real axum mock server
//! (`HttpFleetApi` wire round-trip + 403 revoked parsing) and with an in-memory
//! `MockApi` so the loop tests are deterministic. Job execution uses a mock
//! runner so no browser is required.

use super::*;

use std::collections::VecDeque;
use std::sync::atomic::AtomicUsize;

use axum::extract::{Path as AxPath, State};
use axum::http::StatusCode;
use axum::routing::post;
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

fn assignment(job_id: &str) -> FleetJobAssignment {
    FleetJobAssignment {
        job_id: job_id.to_string(),
        workflow_id: "wf_demo".to_string(),
        workflow_hash: "a".repeat(64),
        params: json!({ "query": "shoes" }),
        priority: 0,
        single_delivery: true,
        execution_deadline_seconds: 30,
        lease_expires_at_ms: 0,
        lane: "mine".to_string(),
        contract: None,
    }
}

fn poll_active_empty() -> FleetPollResponse {
    FleetPollResponse {
        jobs: Vec::new(),
        cancellations: Vec::new(),
        poll_interval_seconds: 0,
        device_status: FleetDeviceStatus::Active,
        catalog_changed: false,
        sites_paused: Vec::new(),
        min_extension_version: None,
        extension_download_url: None,
    }
}

fn poll_with_job(a: FleetJobAssignment) -> FleetPollResponse {
    FleetPollResponse {
        jobs: vec![a],
        ..poll_active_empty()
    }
}

fn poll_with_cancel(job_id: &str) -> FleetPollResponse {
    FleetPollResponse {
        cancellations: vec![job_id.to_string()],
        ..poll_active_empty()
    }
}

fn poll_revoked() -> FleetPollResponse {
    FleetPollResponse {
        device_status: FleetDeviceStatus::Revoked,
        ..poll_active_empty()
    }
}

fn succeeded_run_result(run_id: &str, workflow_id: &str) -> RunResult {
    RunResult {
        version: RUN_RESULT_CONTRACT.to_string(),
        run_id: run_id.to_string(),
        workflow_id: workflow_id.to_string(),
        status: RunStatus::Succeeded,
        output: Some(json!({ "ok": true })),
        artifacts: Vec::new(),
        warnings: Vec::new(),
        steps: Vec::new(),
        debug: None,
        error: None,
        failure_summary: None,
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

// ---------------------------------------------------------------------------
// Mock control-plane API
// ---------------------------------------------------------------------------

enum MockPoll {
    Ok(FleetPollResponse),
    Stop(String),
    Network(String),
}

struct MockInner {
    script: VecDeque<MockPoll>,
    default: FleetPollResponse,
    posts: Vec<FleetResultPost>,
    poll_count: usize,
    ack_deduped: bool,
    fail_next_posts: usize,
    requests: Vec<FleetPollRequest>,
    catalog: Option<FleetCatalog>,
}

struct MockApi {
    inner: Mutex<MockInner>,
}

impl MockApi {
    fn new(script: Vec<MockPoll>, default: FleetPollResponse) -> Self {
        Self {
            inner: Mutex::new(MockInner {
                script: script.into_iter().collect(),
                default,
                posts: Vec::new(),
                poll_count: 0,
                ack_deduped: false,
                fail_next_posts: 0,
                requests: Vec::new(),
                catalog: None,
            }),
        }
    }

    fn with_deduped(self, deduped: bool) -> Self {
        self.inner.lock().unwrap().ack_deduped = deduped;
        self
    }

    fn with_failing_posts(self, n: usize) -> Self {
        self.inner.lock().unwrap().fail_next_posts = n;
        self
    }

    fn with_catalog(self, catalog: FleetCatalog) -> Self {
        self.inner.lock().unwrap().catalog = Some(catalog);
        self
    }

    fn requests(&self) -> Vec<FleetPollRequest> {
        self.inner.lock().unwrap().requests.clone()
    }

    fn posts(&self) -> Vec<FleetResultPost> {
        self.inner.lock().unwrap().posts.clone()
    }

    fn poll_count(&self) -> usize {
        self.inner.lock().unwrap().poll_count
    }
}

#[async_trait]
impl FleetApi for MockApi {
    async fn poll(&self, req: &FleetPollRequest) -> Result<FleetPollResponse, FleetCallError> {
        let mut inner = self.inner.lock().unwrap();
        inner.poll_count += 1;
        inner.requests.push(req.clone());
        match inner.script.pop_front() {
            Some(MockPoll::Ok(resp)) => Ok(resp),
            Some(MockPoll::Stop(code)) => Err(FleetCallError::Stop {
                code: code.clone(),
                message: format!("stop: {code}"),
            }),
            Some(MockPoll::Network(msg)) => Err(FleetCallError::Network(msg)),
            None => Ok(inner.default.clone()),
        }
    }

    async fn post_result(
        &self,
        _job_id: &str,
        post: &FleetResultPost,
    ) -> Result<FleetResultAck, FleetCallError> {
        let mut inner = self.inner.lock().unwrap();
        if inner.fail_next_posts > 0 {
            inner.fail_next_posts -= 1;
            return Err(FleetCallError::Network("mock post failure".to_string()));
        }
        inner.posts.push(post.clone());
        let deduped = inner.ack_deduped;
        Ok(FleetResultAck {
            ok: true,
            job_status: "accepted".to_string(),
            deduped,
        })
    }

    async fn catalog(&self) -> Result<FleetCatalog, FleetCallError> {
        self.inner
            .lock()
            .unwrap()
            .catalog
            .clone()
            .ok_or_else(|| FleetCallError::Network("no catalog".to_string()))
    }
}

// ---------------------------------------------------------------------------
// Mock executor + health
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum ExecBehavior {
    Succeed,
    RunUntilCancelled,
    Panic,
}

struct MockExecutor {
    behavior: ExecBehavior,
    executed: Mutex<Vec<String>>,
    observed_cancel: AtomicBool,
}

impl MockExecutor {
    fn new(behavior: ExecBehavior) -> Self {
        Self {
            behavior,
            executed: Mutex::new(Vec::new()),
            observed_cancel: AtomicBool::new(false),
        }
    }

    fn executed(&self) -> Vec<String> {
        self.executed.lock().unwrap().clone()
    }
}

#[async_trait]
impl FleetJobExecutor for MockExecutor {
    async fn execute(
        &self,
        a: &FleetJobAssignment,
        cancel: Arc<AtomicBool>,
        _shared: Arc<FleetShared>,
    ) -> RunResult {
        self.executed.lock().unwrap().push(a.job_id.clone());
        let run_id = format!("run-{}", a.job_id);
        match self.behavior {
            ExecBehavior::Succeed => succeeded_run_result(&run_id, &a.workflow_id),
            ExecBehavior::Panic => panic!("executor exploded"),
            ExecBehavior::RunUntilCancelled => {
                for _ in 0..500 {
                    if cancel.load(Ordering::SeqCst) {
                        self.observed_cancel.store(true, Ordering::SeqCst);
                        return succeeded_run_result(&run_id, &a.workflow_id);
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                succeeded_run_result(&run_id, &a.workflow_id)
            }
        }
    }
}

struct StubHealth;

#[async_trait]
impl HealthProbe for StubHealth {
    async fn probe(&self, _browser: &str) -> HealthSnapshot {
        HealthSnapshot {
            browser_running: true,
            extension_bridge_up: true,
            readiness_cause: None,
            extension_version: Some("test-ext".to_string()),
            claims_fleet_jobs: false,
        }
    }
}

fn build_loop(
    dir: &Path,
    api: Arc<dyn FleetApi>,
    executor: Arc<dyn FleetJobExecutor>,
    shared: Arc<FleetShared>,
    journal: Arc<Journal>,
) -> FleetLoop {
    FleetLoop {
        api,
        executor,
        health: Arc::new(StubHealth),
        shared,
        journal,
        results_dir: dir.join("results"),
        config_interval_secs: None,
        interval_ms_override: Some(15),
        started_at_ms: now_ms(),
        cli_version: "test".to_string(),
        state: Arc::new(crate::supervisor::SupervisorState::new(
            crate::supervisor::SupervisorConfig {
                app_base: Some(dir.to_path_buf()),
            },
        )),
        app_base: dir.to_path_buf(),
        catalog_sync: None,
        browser: "browser-a".to_string(),
        machine: Arc::new(MachineSlot::default()),
        accounts: None,
    }
}

fn journal_states(journal: &Journal, job_id: &str) -> Vec<JournalState> {
    journal
        .entries
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e.job_id == job_id)
        .map(|e| e.state)
        .collect()
}

#[test]
fn paused_fleet_loop_does_not_claim() {
    assert!(!should_claim_job(true, true, false));
    assert!(!should_claim_job(false, false, false));
    assert!(
        !should_claim_job(true, false, true),
        "a busy browser claims nothing"
    );
    assert!(should_claim_job(true, false, false));
}

// BFL-T-0022 A1: a retry keeps the job id under a new lease and must run again.
#[tokio::test]
async fn retried_job_runs_again_under_a_new_lease() {
    let dir = temp_dir("retry-lease");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let first = FleetJobAssignment {
        lease_expires_at_ms: 1_000,
        ..assignment("job_retry_lease")
    };
    let retry = FleetJobAssignment {
        lease_expires_at_ms: 2_000,
        ..first.clone()
    };
    let shared = Arc::new(FleetShared::new());
    let api = Arc::new(MockApi::new(
        vec![
            MockPoll::Ok(poll_with_job(first)),
            MockPoll::Ok(poll_active_empty()),
            MockPoll::Ok(poll_active_empty()),
            MockPoll::Ok(poll_with_job(retry.clone())),
        ],
        // The same claim delivered again is still deduped.
        poll_with_job(retry),
    ));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let fleet = build_loop(
        &dir,
        api.clone(),
        executor.clone(),
        shared.clone(),
        journal.clone(),
    );
    let handle = tokio::spawn(fleet.run());

    wait_until(|| api.posts().len() >= 2, "both attempts posted").await;
    wait_until(|| api.poll_count() >= 10, "re-deliveries of the retry").await;
    shared.request_disable();
    handle.await.unwrap();

    assert_eq!(
        executor.executed(),
        vec!["job_retry_lease", "job_retry_lease"],
        "each claim runs exactly once"
    );
    let _ = fs::remove_dir_all(dir);
}

// BFL-T-0022 A2: a local run holding the browser makes the check-in ask for no job.
#[tokio::test]
async fn busy_browser_asks_for_no_job_until_the_local_run_ends() {
    let dir = temp_dir("busy-claim");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let shared = Arc::new(FleetShared::new());
    let api = Arc::new(MockApi::new(Vec::new(), poll_active_empty()));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let fleet = build_loop(&dir, api.clone(), executor, shared.clone(), journal);
    let state = fleet.state.clone();
    state
        .control
        .try_begin_run("local-1".into(), "wf_local".into(), "cli".into(), 1)
        .unwrap();
    let handle = tokio::spawn(fleet.run());

    wait_until(|| api.poll_count() >= 3, "check-ins while busy").await;
    state.control.end_run_if(Some("local-1"));
    let busy_polls = api.poll_count();
    wait_until(|| api.poll_count() >= busy_polls + 3, "check-ins after").await;
    shared.request_disable();
    handle.await.unwrap();

    let asks: Vec<u32> = api.requests().iter().map(|r| r.max_jobs).collect();
    assert!(asks[..3].iter().all(|n| *n == 0), "busy: {asks:?}");
    assert_eq!(asks.last(), Some(&1), "idle again: {asks:?}");
    let _ = fs::remove_dir_all(dir);
}

// BFL-T-0022 A2: a job claimed just before a local run took the browser waits for it.
#[tokio::test]
async fn claimed_job_waits_for_the_local_run_then_takes_the_browser() {
    let dir = temp_dir("busy-wait");
    let control = Arc::new(crate::supervisor_control::SupervisorControl::open(&dir));
    control
        .try_begin_run("local-1".into(), "wf_local".into(), "cli".into(), 1)
        .unwrap();
    let release = control.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(700)).await;
        release.end_run_if(Some("local-1"));
    });
    let cancel = AtomicBool::new(false);
    let outcome = take_browser(
        &control,
        "fleet-j",
        "wf",
        1,
        &cancel,
        Duration::from_secs(30),
    )
    .await;
    match outcome {
        BrowserWait::Ready(waited) => assert!(waited >= Duration::from_millis(500)),
        other => panic!("expected the browser, got {other:?}"),
    }
    assert!(
        control.running_run("fleet-j").is_object(),
        "fleet job holds the slot"
    );

    // Held for the whole deadline: timed out, never a plain failure.
    let timed = take_browser(
        &control,
        "fleet-k",
        "wf",
        1,
        &cancel,
        Duration::from_millis(100),
    )
    .await;
    assert_eq!(timed, BrowserWait::TimedOut);

    cancel.store(true, Ordering::SeqCst);
    let cancelled = take_browser(
        &control,
        "fleet-l",
        "wf",
        1,
        &cancel,
        Duration::from_secs(30),
    )
    .await;
    assert_eq!(cancelled, BrowserWait::Cancelled);
    let _ = fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------------------
// Unit tests: journal, helpers
// ---------------------------------------------------------------------------

#[test]
fn journal_append_latest_and_compact() {
    let dir = temp_dir("journal");
    let journal = Journal::open(dir.join("j.jsonl")).unwrap();
    let a = assignment("job_1");
    journal
        .append(JournalEntry::from_assignment(
            &a,
            JournalState::Accepted,
            None,
        ))
        .unwrap();
    journal
        .append(JournalEntry::from_assignment(
            &a,
            JournalState::Running,
            None,
        ))
        .unwrap();
    let b = assignment("job_2");
    journal
        .append(JournalEntry::from_assignment(
            &b,
            JournalState::Accepted,
            None,
        ))
        .unwrap();
    journal
        .append(JournalEntry::from_assignment(
            &b,
            JournalState::Finished,
            Some(FleetJobTerminalStatus::Succeeded),
        ))
        .unwrap();
    journal
        .append(JournalEntry::marker(
            "job_2",
            "wf_demo",
            JournalState::Posted,
            Some(FleetJobTerminalStatus::Succeeded),
        ))
        .unwrap();

    assert_eq!(
        journal.latest("job_1").unwrap().state,
        JournalState::Running
    );
    assert_eq!(journal.latest("job_2").unwrap().state, JournalState::Posted);

    // Re-open from disk: entries survive.
    let reopened = Journal::open(dir.join("j.jsonl")).unwrap();
    assert_eq!(
        reopened.latest("job_2").unwrap().state,
        JournalState::Posted
    );

    // Compaction drops the posted job, keeps the in-flight one (latest only).
    reopened.compact().unwrap();
    let after: Vec<_> = reopened.latest_per_job();
    assert_eq!(after.len(), 1);
    assert_eq!(after[0].job_id, "job_1");
    assert_eq!(after[0].state, JournalState::Running);

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn params_conversion_passes_strings_and_serializes_others() {
    let params = json!({ "s": "text", "n": 7, "b": true, "arr": [1, 2] });
    let map = params_to_string_map(&params);
    assert_eq!(map.get("s").unwrap(), "text");
    assert_eq!(map.get("n").unwrap(), "7");
    assert_eq!(map.get("b").unwrap(), "true");
    assert_eq!(map.get("arr").unwrap(), "[1,2]");
}

#[test]
fn hash_prefix_is_stripped_and_lowercased() {
    let h = "A".repeat(64);
    assert_eq!(strip_hash_prefix(&format!("sha256:{h}")), "a".repeat(64));
    assert_eq!(strip_hash_prefix(&h), "a".repeat(64));
}

#[test]
fn terminal_status_and_backoff_and_jitter() {
    let ok = succeeded_run_result("r", "w");
    assert_eq!(
        terminal_status(&ok, false),
        FleetJobTerminalStatus::Succeeded
    );
    assert_eq!(
        terminal_status(&ok, true),
        FleetJobTerminalStatus::Cancelled
    );
    let failed = failed_result("r", "w", "boom".to_string());
    assert_eq!(
        terminal_status(&failed, false),
        FleetJobTerminalStatus::Failed
    );
    let timed = timed_out_result("r", "w");
    assert_eq!(
        terminal_status(&timed, false),
        FleetJobTerminalStatus::TimedOut
    );

    // Backoff grows then caps at 5 minutes.
    assert_eq!(backoff_ms(1_000, 1), 1_000);
    assert_eq!(backoff_ms(1_000, 2), 2_000);
    assert_eq!(backoff_ms(1_000, 3), 4_000);
    assert_eq!(backoff_ms(1_000, 30), MAX_BACKOFF_MS);

    // Jitter stays within ±33% of the base.
    for _ in 0..50 {
        let j = jittered_ms(1_000);
        assert!((670..=1_330).contains(&j), "jitter out of bounds: {j}");
    }
}

#[test]
fn fleet_status_json_shape() {
    let shared = FleetShared::new();
    shared.set_state(
        LoopState::StoppedRevoked,
        Some("device revoked".to_string()),
    );
    shared.set_last_poll(1_720_000_000_000);
    shared.set_active_job(Some("job_1".to_string()));

    let value = shared.status_json();
    assert_eq!(value["state"], json!("stopped_revoked"));
    assert_eq!(value["reason"], json!("device revoked"));
    assert_eq!(value["last_poll_ms"], json!(1_720_000_000_000i64));
    assert_eq!(value["active_job_id"], json!("job_1"));
    assert!(value["journal_tail"].is_array());
}

// ---------------------------------------------------------------------------
// A1: happy path
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a1_happy_path_journals_before_execution_and_posts() {
    let dir = temp_dir("a1");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let shared = Arc::new(FleetShared::new());
    let api = Arc::new(MockApi::new(
        vec![MockPoll::Ok(poll_with_job(assignment("job_a1")))],
        poll_active_empty(),
    ));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));

    let fleet = build_loop(
        &dir,
        api.clone(),
        executor.clone(),
        shared.clone(),
        journal.clone(),
    );
    let handle = tokio::spawn(fleet.run());

    wait_until(|| !api.posts().is_empty(), "result posted").await;
    // Heartbeats keep polling between/after jobs.
    wait_until(|| api.poll_count() >= 2, "poll heartbeats").await;
    shared.request_disable();
    handle.await.unwrap();

    // Exactly one succeeded result posted.
    let posts = api.posts();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].job_id, "job_a1");
    assert_eq!(posts[0].status, FleetJobTerminalStatus::Succeeded);
    assert_eq!(executor.executed(), vec!["job_a1".to_string()]);

    // accepted was journaled BEFORE execution (running/finished), and posted last.
    let states = journal_states(&journal, "job_a1");
    let accepted = states.iter().position(|s| *s == JournalState::Accepted);
    let running = states.iter().position(|s| *s == JournalState::Running);
    let finished = states.iter().position(|s| *s == JournalState::Finished);
    let posted = states.iter().position(|s| *s == JournalState::Posted);
    assert!(accepted.is_some() && running.is_some());
    assert!(accepted < running, "accepted must precede running");
    assert!(running < finished, "running must precede finished");
    assert!(finished < posted, "finished must precede posted");

    let _ = fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------------------
// A2: crash recovery + dedupe
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a2_reconcile_running_entry_posts_aborted() {
    let dir = temp_dir("a2-abort");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    // Synthetic crash: a job left at `running` with no finished, no result file.
    let a = assignment("job_crash");
    journal
        .append(JournalEntry::from_assignment(
            &a,
            JournalState::Accepted,
            None,
        ))
        .unwrap();
    journal
        .append(JournalEntry::from_assignment(
            &a,
            JournalState::Running,
            None,
        ))
        .unwrap();

    let api = Arc::new(MockApi::new(vec![], poll_active_empty()));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let shared = Arc::new(FleetShared::new());
    let fleet = build_loop(&dir, api.clone(), executor.clone(), shared, journal.clone());

    fleet.reconcile_startup().await;
    fleet.flush_pending().await;

    let posts = api.posts();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].job_id, "job_crash");
    assert_eq!(posts[0].status, FleetJobTerminalStatus::Aborted);
    // The run ended with the supervisor, not on the site: the server gives the job back
    // without spending its attempt (spec 14.6), as for a browser that closed mid-run.
    let summary = posts[0]
        .run_result
        .failure_summary
        .as_ref()
        .expect("a failure class");
    assert_eq!(summary.error_class, "browser_unavailable");
    // Never executed; journaled through to posted.
    assert!(executor.executed().is_empty());
    assert_eq!(
        journal.latest("job_crash").unwrap().state,
        JournalState::Posted
    );

    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn a2_finished_not_posted_reposts_stored_result() {
    let dir = temp_dir("a2-repost");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let a = assignment("job_stored");
    journal
        .append(JournalEntry::from_assignment(
            &a,
            JournalState::Finished,
            Some(FleetJobTerminalStatus::Succeeded),
        ))
        .unwrap();
    // A persisted result awaiting post.
    let stored = FleetResultPost {
        job_id: "job_stored".to_string(),
        status: FleetJobTerminalStatus::Succeeded,
        run_result: succeeded_run_result("run-job_stored", "wf_demo"),
        error: None,
        started_at_ms: 1,
        finished_at_ms: 2,
        lease_expires_at_ms: None,
    };
    persist_result(&dir.join("results"), "job_stored", &stored).unwrap();

    let api = Arc::new(MockApi::new(vec![], poll_active_empty()).with_deduped(true));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let shared = Arc::new(FleetShared::new());
    let fleet = build_loop(&dir, api.clone(), executor.clone(), shared, journal.clone());

    fleet.reconcile_startup().await;
    fleet.flush_pending().await;

    let posts = api.posts();
    assert_eq!(posts.len(), 1, "stored result re-posted exactly once");
    assert_eq!(posts[0].job_id, "job_stored");
    assert!(executor.executed().is_empty(), "must not execute");
    assert_eq!(
        journal.latest("job_stored").unwrap().state,
        JournalState::Posted
    );
    // Result file cleaned up after posting.
    assert!(!dir.join("results").join("job_stored.json").exists());

    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn a2_already_completed_redelivery_is_deduped_not_reexecuted() {
    let dir = temp_dir("a2-dedupe");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let a = assignment("job_done");
    // Already finished with a persisted result (completed on a prior run).
    journal
        .append(JournalEntry::from_assignment(
            &a,
            JournalState::Finished,
            Some(FleetJobTerminalStatus::Succeeded),
        ))
        .unwrap();
    let stored = FleetResultPost {
        job_id: "job_done".to_string(),
        status: FleetJobTerminalStatus::Succeeded,
        run_result: succeeded_run_result("run-job_done", "wf_demo"),
        error: None,
        started_at_ms: 1,
        finished_at_ms: 2,
        lease_expires_at_ms: None,
    };
    persist_result(&dir.join("results"), "job_done", &stored).unwrap();

    let shared = Arc::new(FleetShared::new());
    // Server re-delivers the already-completed job on every poll.
    let api = Arc::new(
        MockApi::new(
            vec![MockPoll::Ok(poll_with_job(a.clone()))],
            poll_with_job(a),
        )
        .with_deduped(true),
    );
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let fleet = build_loop(
        &dir,
        api.clone(),
        executor.clone(),
        shared.clone(),
        journal.clone(),
    );
    let handle = tokio::spawn(fleet.run());

    wait_until(|| !api.posts().is_empty(), "deduped re-post").await;
    shared.request_disable();
    handle.await.unwrap();

    // Deduped, never re-executed.
    assert!(
        executor.executed().is_empty(),
        "completed job must not re-execute"
    );
    assert!(api.posts().iter().all(|p| p.job_id == "job_done"));
    assert_eq!(
        journal.latest("job_done").unwrap().state,
        JournalState::Posted
    );

    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn a2_result_reposts_after_failed_post() {
    let dir = temp_dir("a2-retry");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let stored = FleetResultPost {
        job_id: "job_retry".to_string(),
        status: FleetJobTerminalStatus::Succeeded,
        run_result: succeeded_run_result("run-job_retry", "wf_demo"),
        error: None,
        started_at_ms: 1,
        finished_at_ms: 2,
        lease_expires_at_ms: None,
    };
    persist_result(&dir.join("results"), "job_retry", &stored).unwrap();

    // First post attempt fails (network); second succeeds.
    let api = Arc::new(MockApi::new(vec![], poll_active_empty()).with_failing_posts(1));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let shared = Arc::new(FleetShared::new());
    let fleet = build_loop(&dir, api.clone(), executor.clone(), shared, journal.clone());

    fleet.flush_pending().await; // fails; result file stays
    assert!(api.posts().is_empty());
    assert!(dir.join("results").join("job_retry.json").exists());

    fleet.flush_pending().await; // succeeds
    assert_eq!(api.posts().len(), 1);
    assert!(!dir.join("results").join("job_retry.json").exists());

    let _ = fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------------------
// A3: revoked stop + network backoff recovery
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a3_network_error_recovers_then_revoked_stops() {
    let dir = temp_dir("a3");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let shared = Arc::new(FleetShared::new());
    // Network failure (must NOT exit), then healthy, then revoked (must stop).
    let api = Arc::new(MockApi::new(
        vec![
            MockPoll::Network("boom".to_string()),
            MockPoll::Ok(poll_active_empty()),
            MockPoll::Ok(poll_revoked()),
        ],
        poll_active_empty(),
    ));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let fleet = build_loop(&dir, api.clone(), executor, shared.clone(), journal);
    let handle = tokio::spawn(fleet.run());

    handle.await.unwrap();

    // Survived the network error (polled past it) and stopped on revoked.
    assert!(
        api.poll_count() >= 3,
        "loop must poll past the network error"
    );
    let status = shared.status_json();
    assert_eq!(status["state"], json!("stopped_revoked"));

    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn a3_403_dormant_stop_error_path() {
    let dir = temp_dir("a3-dormant");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let shared = Arc::new(FleetShared::new());
    let api = Arc::new(MockApi::new(
        vec![MockPoll::Stop(error_codes::DEVICE_DORMANT.to_string())],
        poll_active_empty(),
    ));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let fleet = build_loop(&dir, api, executor, shared.clone(), journal);
    tokio::spawn(fleet.run()).await.unwrap();

    assert_eq!(shared.status_json()["state"], json!("stopped_dormant"));

    let _ = fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------------------
// A4: cancellation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a4_cancellation_produces_cancelled_result() {
    let dir = temp_dir("a4");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let shared = Arc::new(FleetShared::new());
    let executor = Arc::new(MockExecutor::new(ExecBehavior::RunUntilCancelled));
    // Poll #1 assigns a long-running job; every later poll cancels it.
    let api = Arc::new(MockApi::new(
        vec![MockPoll::Ok(poll_with_job(assignment("job_cancel")))],
        poll_with_cancel("job_cancel"),
    ));

    let fleet = build_loop(
        &dir,
        api.clone(),
        executor.clone(),
        shared.clone(),
        journal.clone(),
    );
    let handle = tokio::spawn(fleet.run());

    wait_until(|| !api.posts().is_empty(), "cancelled result posted").await;
    shared.request_disable();
    handle.await.unwrap();

    let posts = api.posts();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].job_id, "job_cancel");
    assert_eq!(posts[0].status, FleetJobTerminalStatus::Cancelled);
    assert!(
        executor.observed_cancel.load(Ordering::SeqCst),
        "executor must observe the cooperative cancel"
    );
    assert_eq!(
        journal.latest("job_cancel").unwrap().state,
        JournalState::Posted
    );

    let _ = fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------------------
// HttpFleetApi wire round-trip against an axum mock server
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct HttpMockState {
    result_posts: Arc<AtomicUsize>,
}

async fn spawn_http_mock(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn http_poll_and_result_round_trip() {
    async fn poll_ok() -> Json<FleetPollResponse> {
        Json(poll_with_job(assignment("job_http")))
    }
    async fn result_ok(
        State(state): State<HttpMockState>,
        AxPath(_job_id): AxPath<String>,
        Json(_post): Json<FleetResultPost>,
    ) -> Json<FleetResultAck> {
        state.result_posts.fetch_add(1, Ordering::SeqCst);
        Json(FleetResultAck {
            ok: true,
            job_status: "accepted".to_string(),
            deduped: false,
        })
    }

    let state = HttpMockState::default();
    let router = Router::new()
        .route("/v1/fleet/poll", post(poll_ok))
        .route("/v1/fleet/jobs/:job_id/result", post(result_ok))
        .with_state(state.clone());
    let base = spawn_http_mock(router).await;

    let api = HttpFleetApi::new(base, "fld_secret");
    let req = FleetPollRequest {
        health: DeviceHealth {
            browser_running: true,
            extension_bridge_up: true,
            readiness_cause: None,
            cli_version: "test".to_string(),
            extension_version: None,
            uptime_seconds: 1,
            running_job_ids: Vec::new(),
            accounts: Vec::new(),
        },
        active_job_ids: Vec::new(),
        max_jobs: 1,
        catalog_hash: None,
        sites_cleared: Vec::new(),
    };
    let resp = api.poll(&req).await.expect("poll ok");
    assert_eq!(resp.jobs.len(), 1);
    assert_eq!(resp.jobs[0].job_id, "job_http");

    let post = FleetResultPost {
        job_id: "job_http".to_string(),
        status: FleetJobTerminalStatus::Succeeded,
        run_result: succeeded_run_result("run-job_http", "wf_demo"),
        error: None,
        started_at_ms: 1,
        finished_at_ms: 2,
        lease_expires_at_ms: None,
    };
    let ack = api.post_result("job_http", &post).await.expect("result ok");
    assert!(ack.ok);
    assert_eq!(state.result_posts.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn http_poll_403_revoked_maps_to_stop() {
    // The backend's own error envelope (`FleetError::into_response` in rzn-fleet).
    async fn poll_revoked_handler() -> (StatusCode, Json<serde_json::Value>) {
        (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({"error": {
                "code": error_codes::DEVICE_REVOKED,
                "message": "device token revoked",
            }})),
        )
    }
    // A bare error reads the same.
    let bare = serde_json::to_string(&FleetError {
        code: error_codes::DEVICE_DORMANT.to_string(),
        message: "dormant".to_string(),
    })
    .unwrap();
    assert_eq!(
        fleet_error(&bare).map(|e| e.code).as_deref(),
        Some(error_codes::DEVICE_DORMANT)
    );
    assert!(fleet_error("not json").is_none());
    let router = Router::new().route("/v1/fleet/poll", post(poll_revoked_handler));
    let base = spawn_http_mock(router).await;

    let api = HttpFleetApi::new(base, "fld_secret");
    let req = FleetPollRequest {
        health: DeviceHealth {
            browser_running: false,
            extension_bridge_up: false,
            readiness_cause: Some("bridge_down".to_string()),
            cli_version: "test".to_string(),
            extension_version: None,
            uptime_seconds: 0,
            running_job_ids: Vec::new(),
            accounts: Vec::new(),
        },
        active_job_ids: Vec::new(),
        max_jobs: 1,
        catalog_hash: None,
        sites_cleared: Vec::new(),
    };
    match api.poll(&req).await {
        Err(FleetCallError::Stop { code, .. }) => {
            assert_eq!(code, error_codes::DEVICE_REVOKED);
        }
        other => panic!("expected Stop, got {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// SUP-10 / SUP-11: stop/restart state + panic handling
// ---------------------------------------------------------------------------

#[tokio::test]
async fn job_panic_posts_aborted_result_without_restart() {
    let dir = temp_dir("job-panic");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let shared = Arc::new(FleetShared::new());
    let api = Arc::new(MockApi::new(
        vec![MockPoll::Ok(poll_with_job(assignment("job_boom")))],
        poll_active_empty(),
    ));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Panic));
    let fleet = build_loop(&dir, api.clone(), executor, shared.clone(), journal.clone());
    let handle = tokio::spawn(fleet.run());

    wait_until(|| !api.posts().is_empty(), "aborted result posted").await;
    shared.request_disable();
    handle.await.unwrap();

    let posts = api.posts();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].job_id, "job_boom");
    assert_eq!(posts[0].status, FleetJobTerminalStatus::Aborted);
    assert!(posts[0]
        .error
        .as_deref()
        .unwrap()
        .contains("executor exploded"));
    let states = journal_states(&journal, "job_boom");
    assert_eq!(states.last(), Some(&JournalState::Posted));
    let _ = fs::remove_dir_all(dir);
}

struct PanicApi;

#[async_trait]
impl FleetApi for PanicApi {
    async fn poll(&self, _req: &FleetPollRequest) -> Result<FleetPollResponse, FleetCallError> {
        panic!("poll exploded")
    }
    async fn post_result(
        &self,
        _job_id: &str,
        _post: &FleetResultPost,
    ) -> Result<FleetResultAck, FleetCallError> {
        Err(FleetCallError::Network("unused".to_string()))
    }
}

#[tokio::test]
async fn loop_panic_marks_status_crashed() {
    let dir = temp_dir("loop-panic");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let shared = Arc::new(FleetShared::new());
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let fleet = build_loop(&dir, Arc::new(PanicApi), executor, shared.clone(), journal);

    spawn_supervised(fleet, None).await.unwrap();

    let status = shared.status_json();
    assert_eq!(status["state"], json!("crashed"));
    assert!(status["reason"].as_str().unwrap().contains("poll exploded"));
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn stop_wakes_sleeping_loop_and_status_stays_disabled() {
    let dir = temp_dir("stop");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let shared = Arc::new(FleetShared::new());
    let api = Arc::new(MockApi::new(vec![], poll_active_empty()));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let mut fleet = build_loop(&dir, api.clone(), executor, shared.clone(), journal);
    fleet.interval_ms_override = Some(60_000); // would sleep a minute without the wake
    let handle = spawn_supervised(fleet, None);

    wait_until(|| api.poll_count() >= 1, "first poll").await;
    shared.request_stop("fleet unenrolled");
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("stopped loop exits promptly")
        .unwrap();

    // The exiting loop cannot flip status back to polling.
    shared.set_state(LoopState::Polling, None);
    let status = shared.status_json();
    assert_eq!(status["state"], json!("disabled"));
    assert_eq!(status["reason"], json!("fleet unenrolled"));
    assert_eq!(api.poll_count(), 1, "no poll after stop");
    let _ = fs::remove_dir_all(dir);
}

// ---------------------------------------------------------------------------
// BFL-T-0021: results post at once; catalog hash, site pauses, cleared login walls
// ---------------------------------------------------------------------------

#[tokio::test]
async fn result_posts_when_the_run_ends_not_at_the_next_check_in() {
    let dir = temp_dir("post-now");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let shared = Arc::new(FleetShared::new());
    let api = Arc::new(MockApi::new(
        vec![MockPoll::Ok(poll_with_job(assignment("job_now")))],
        poll_active_empty(),
    ));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let mut fleet = build_loop(&dir, api.clone(), executor, shared.clone(), journal);
    // The next tick is at least 40 s away; wait_until gives up after 5 s.
    fleet.interval_ms_override = Some(60_000);
    let handle = tokio::spawn(fleet.run());
    wait_until(|| !api.posts().is_empty(), "result posted as the run ended").await;
    shared.request_disable();
    handle.await.unwrap();
    let _ = fs::remove_dir_all(dir);
}

#[tokio::test]
async fn check_in_carries_the_held_catalog_hash_pauses_and_cleared_walls() {
    let dir = temp_dir("catalog");
    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let shared = Arc::new(FleetShared::new());
    let until = now_ms() + 60_000;
    let first = FleetPollResponse {
        catalog_changed: true,
        sites_paused: vec![
            rzn_contracts::fleet::FleetSitePause {
                system: "s".to_string(),
                until_ms: Some(until),
                reason: "site_challenge".to_string(),
            },
            rzn_contracts::fleet::FleetSitePause {
                system: "t".to_string(),
                until_ms: None,
                reason: "auth_wall".to_string(),
            },
        ],
        ..poll_active_empty()
    };
    let api = Arc::new(MockApi::new(Vec::new(), first).with_catalog(FleetCatalog {
        catalog_hash: "h1".to_string(),
        workflows: Vec::new(),
    }));
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let mut fleet = build_loop(&dir, api.clone(), executor, shared.clone(), journal);
    fleet.catalog_sync = Some(CatalogSync {
        cache: Arc::new(WorkflowCache::new(dir.join("cache"))),
        fetcher: Arc::new(HttpManifestFetcher::new("http://127.0.0.1:9", "unused")),
        held_path: dir.join(HELD_CATALOG_FILENAME),
        workflows_dir: dir.join("fleet"),
        forks: crate::fleet_cli::repair::Dirs {
            user: dir.join("user"),
            fleet: dir.join("fleet"),
            builtin: dir.join("builtin"),
            trash: dir.join("trash"),
        },
    });
    shared.report_cleared("t");
    let handle = tokio::spawn(fleet.run());
    wait_until(
        || {
            api.requests()
                .iter()
                .any(|r| r.catalog_hash.as_deref() == Some("h1"))
        },
        "a check-in after the sync sends the held hash",
    )
    .await;
    assert_eq!(shared.status_json()["login_walls"], json!(["t"]));
    shared.request_disable();
    handle.await.unwrap();

    let requests = api.requests();
    assert_eq!(requests[0].catalog_hash, None, "nothing held at first");
    assert_eq!(requests[0].sites_cleared, vec!["t".to_string()]);
    assert!(requests[1].sites_cleared.is_empty(), "sent once");
    let pause: Value =
        serde_json::from_slice(&fs::read(dir.join("site-queue/s.json")).unwrap()).unwrap();
    assert_eq!(pause["blocked_until_ms"], json!(until));
    let _ = fs::remove_dir_all(dir);
}

#[path = "browser_tests.rs"]
mod browser_tests;
