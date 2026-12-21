//! BFL-T-0027 / 0028 tests: a device per browser profile, the machine's one job slot,
//! `browser_unavailable`, per-browser status and walls, and the site-account store.

use super::*;
use crate::supervisor_fleet::accounts::{
    canonical_handle, merge_whoami, whoami_outcome, AccountStore, BrowserAccounts, Whoami,
    WhoamiOutcome,
};
use crate::supervisor_fleet::browsers::{report_cleared_in, status_of};
use rzn_contracts::fleet::DeviceAccount;
use std::collections::HashSet;

/// Bridges connected now, by `browser_instance_id`, and those whose extension claims for itself.
struct Bridges(Mutex<HashSet<String>>, Mutex<HashSet<String>>);

impl Bridges {
    fn new(ids: &[&str]) -> Arc<Self> {
        Arc::new(Self(
            Mutex::new(ids.iter().map(|s| s.to_string()).collect()),
            Mutex::new(HashSet::new()),
        ))
    }
    fn close(&self, id: &str) {
        self.0.lock().unwrap().remove(id);
    }
    /// The browser's next hello carries `claims_fleet_jobs` (or no longer does).
    fn set_claims(&self, id: &str, claims: bool) {
        let mut claiming = self.1.lock().unwrap();
        if claims {
            claiming.insert(id.to_string());
        } else {
            claiming.remove(id);
        }
    }
}

#[async_trait]
impl HealthProbe for Bridges {
    async fn probe(&self, browser: &str) -> HealthSnapshot {
        let up = self.0.lock().unwrap().contains(browser);
        HealthSnapshot {
            browser_running: up,
            extension_bridge_up: up,
            readiness_cause: (!up).then(|| "bridge_down".to_string()),
            extension_version: None,
            claims_fleet_jobs: up && self.1.lock().unwrap().contains(browser),
        }
    }
}

struct Browser {
    api: Arc<MockApi>,
    executor: Arc<MockExecutor>,
    shared: Arc<FleetShared>,
    handle: JoinHandle<()>,
}

fn start(
    dir: &Path,
    id: &str,
    api: MockApi,
    behavior: ExecBehavior,
    bridges: &Arc<Bridges>,
    machine: &Arc<MachineSlot>,
) -> Browser {
    let sub = dir.join(id);
    let journal = Arc::new(Journal::open(sub.join("j.jsonl")).unwrap());
    let api = Arc::new(api);
    let executor = Arc::new(MockExecutor::new(behavior));
    let shared = Arc::new(FleetShared::new());
    let mut fleet = build_loop(&sub, api.clone(), executor.clone(), shared.clone(), journal);
    fleet.browser = id.to_string();
    fleet.health = bridges.clone();
    fleet.machine = machine.clone();
    Browser {
        api,
        executor,
        shared,
        handle: tokio::spawn(fleet.run()),
    }
}

async fn stop(browser: Browser) {
    browser.shared.request_disable();
    browser.handle.await.unwrap();
}

// A1: two browsers are two devices: each checks in with its own API (its own token) and its own
// health; a closed browser does not check in at all.
#[tokio::test]
async fn two_browsers_check_in_separately_and_a_closed_one_not_at_all() {
    let dir = temp_dir("two-browsers");
    let bridges = Bridges::new(&["browser-a", "browser-b"]);
    let machine = Arc::new(MachineSlot::default());
    let empty = || MockApi::new(Vec::new(), poll_active_empty());
    let a = start(
        &dir,
        "browser-a",
        empty(),
        ExecBehavior::Succeed,
        &bridges,
        &machine,
    );
    let b = start(
        &dir,
        "browser-b",
        empty(),
        ExecBehavior::Succeed,
        &bridges,
        &machine,
    );
    wait_until(
        || a.api.poll_count() >= 2 && b.api.poll_count() >= 2,
        "both check in",
    )
    .await;

    bridges.close("browser-b");
    wait_until(
        || b.shared.status_json()["state"] == "browser_closed",
        "b closed",
    )
    .await;
    let b_polls = b.api.poll_count();
    let a_polls = a.api.poll_count();
    wait_until(|| a.api.poll_count() >= a_polls + 3, "a keeps checking in").await;
    assert!(
        b.api.poll_count() <= b_polls + 1,
        "a closed browser does not check in"
    );
    assert!(a
        .api
        .requests()
        .iter()
        .all(|r| r.health.extension_bridge_up));
    stop(a).await;
    stop(b).await;
    let _ = fs::remove_dir_all(dir);
}

// A1/A2 + one job per machine: browser B's job runs in B's loop while A is connected; while B
// holds it, A's check-ins ask for no job, and B lists the job it runs.
#[tokio::test]
async fn a_job_runs_in_its_browser_and_holds_the_machine() {
    let dir = temp_dir("job-in-b");
    let bridges = Bridges::new(&["browser-a", "browser-b"]);
    let machine = Arc::new(MachineSlot::default());
    let b_api = MockApi::new(
        vec![MockPoll::Ok(poll_with_job(assignment("job_b")))],
        poll_active_empty(),
    );
    let b = start(
        &dir,
        "browser-b",
        b_api,
        ExecBehavior::RunUntilCancelled,
        &bridges,
        &machine,
    );
    wait_until(|| b.executor.executed() == vec!["job_b"], "b runs its job").await;
    let a = start(
        &dir,
        "browser-a",
        MockApi::new(Vec::new(), poll_active_empty()),
        ExecBehavior::Succeed,
        &bridges,
        &machine,
    );
    let seen = 0;
    wait_until(|| a.api.poll_count() >= seen + 3, "a checks in meanwhile").await;
    assert!(a.executor.executed().is_empty(), "the job never runs in a");
    let late: Vec<u32> = a.api.requests()[seen..]
        .iter()
        .map(|r| r.max_jobs)
        .collect();
    assert!(
        late.iter().all(|n| *n == 0),
        "a asks for nothing while b runs: {late:?}"
    );
    wait_until(
        || {
            b.api
                .requests()
                .iter()
                .any(|r| r.health.running_job_ids == vec!["job_b"])
        },
        "b lists its running job",
    )
    .await;
    stop(b).await;
    stop(a).await;
    let _ = fs::remove_dir_all(dir);
}

// BFL-T-0037 A2: a browser whose extension claims fleet jobs itself is not polled for, so no job
// is claimed twice; the loop comes back when a later hello drops the capability. A job the loop
// already holds when the capability appears still finishes and posts.
#[tokio::test]
async fn an_extension_that_claims_fleet_jobs_stops_the_loop_for_its_browser() {
    let dir = temp_dir("claims-fleet-jobs");
    let bridges = Bridges::new(&["browser-a", "browser-b"]);
    let machine = Arc::new(MachineSlot::default());
    bridges.set_claims("browser-b", true);
    let empty = || MockApi::new(Vec::new(), poll_active_empty());
    let a = start(
        &dir,
        "browser-a",
        empty(),
        ExecBehavior::Succeed,
        &bridges,
        &machine,
    );
    let b = start(
        &dir,
        "browser-b",
        empty(),
        ExecBehavior::Succeed,
        &bridges,
        &machine,
    );
    wait_until(|| a.api.poll_count() >= 3, "a checks in").await;
    wait_until(
        || b.shared.status_json()["state"] == "extension_claims",
        "b defers",
    )
    .await;
    assert_eq!(
        b.api.poll_count(),
        0,
        "the loop never checks in for a claiming extension"
    );

    bridges.set_claims("browser-b", false);
    wait_until(
        || b.api.poll_count() >= 1,
        "b back after a hello without the capability",
    )
    .await;
    stop(a).await;
    stop(b).await;

    // A job the loop holds when the capability appears keeps its check-ins (so it can post).
    let c_bridges = Bridges::new(&["browser-c"]);
    let c_api = MockApi::new(
        vec![MockPoll::Ok(poll_with_job(assignment("job_c")))],
        poll_active_empty(),
    );
    let c = start(
        &dir,
        "browser-c",
        c_api,
        ExecBehavior::RunUntilCancelled,
        &c_bridges,
        &machine,
    );
    wait_until(|| c.executor.executed() == vec!["job_c"], "c runs its job").await;
    c_bridges.set_claims("browser-c", true);
    let polls = c.api.poll_count();
    wait_until(
        || c.api.poll_count() >= polls + 2,
        "c keeps checking in while it holds a job",
    )
    .await;
    assert!(c.api.requests()[polls..]
        .iter()
        .all(|r| r.active_job_ids == vec!["job_c"]));
    stop(c).await;
    let _ = fs::remove_dir_all(dir);
}

// A4: cancel is per device: a cancellation in A's check-in names nothing B runs.
#[tokio::test]
async fn a_cancel_reaches_only_its_own_browser() {
    let dir = temp_dir("cancel-per-browser");
    let bridges = Bridges::new(&["browser-a", "browser-b"]);
    let machine = Arc::new(MachineSlot::default());
    let b_api = MockApi::new(
        vec![MockPoll::Ok(poll_with_job(assignment("job_b")))],
        poll_active_empty(),
    );
    let b = start(
        &dir,
        "browser-b",
        b_api,
        ExecBehavior::RunUntilCancelled,
        &bridges,
        &machine,
    );
    wait_until(|| b.executor.executed() == vec!["job_b"], "b runs").await;
    let a = start(
        &dir,
        "browser-a",
        MockApi::new(Vec::new(), poll_with_cancel("job_b")),
        ExecBehavior::Succeed,
        &bridges,
        &machine,
    );
    wait_until(|| a.api.poll_count() >= 3, "a hears a cancel").await;
    assert!(!b.executor.observed_cancel.load(Ordering::SeqCst));
    stop(a).await;
    stop(b).await;
    let _ = fs::remove_dir_all(dir);
}

// A4: status and "I've logged in" are per browser.
#[test]
fn status_and_cleared_walls_are_per_browser() {
    let a = FleetShared::new();
    let b = FleetShared::new();
    a.set_login_walls(vec!["x".to_string()]);
    b.set_state(LoopState::BrowserClosed, None);
    let loops = || [("browser-a", &a), ("browser-b", &b)].into_iter();

    assert_eq!(
        status_of(loops(), Some("browser-a"))["login_walls"],
        json!(["x"])
    );
    assert_eq!(
        status_of(loops(), Some("browser-b"))["state"],
        json!("browser_closed")
    );
    assert_eq!(
        status_of(loops(), Some("browser-c"))["state"],
        json!("disabled")
    );
    let all = status_of(loops(), None);
    assert_eq!(all["state"], json!("polling"));
    assert_eq!(all["login_walls"], json!(["x"]));
    assert!(all["browsers"]["browser-b"].is_object());

    assert_eq!(report_cleared_in(loops(), Some("browser-a"), "x"), 1);
    assert_eq!(a.pending_cleared(), vec!["x".to_string()]);
    assert!(b.pending_cleared().is_empty(), "b did not clear anything");
    assert_eq!(
        report_cleared_in(loops(), None, "reddit"),
        2,
        "the CLI clears everywhere"
    );
}

// A3: a run that failed after its browser's bridge went away ends `browser_unavailable`.
#[test]
fn a_run_without_its_browser_ends_browser_unavailable() {
    let mut failed = failed_result("r", "wf", "BROWSER_INSTANCE_NOT_CONNECTED".into());
    browsers::mark_browser_unavailable(&mut failed, "h", false);
    let summary = failed.failure_summary.clone().unwrap();
    assert_eq!(
        summary.error_class,
        rzn_contracts::fleet::BROWSER_UNAVAILABLE
    );

    let mut other = failed_result("r", "wf", "selector not found".into());
    browsers::mark_browser_unavailable(&mut other, "h", true);
    assert!(
        other.failure_summary.is_none(),
        "connected: left to the usual classing"
    );
    let mut ok = succeeded_run_result("r", "wf");
    browsers::mark_browser_unavailable(&mut ok, "h", false);
    assert!(ok.failure_summary.is_none());

    let class = crate::workflow_health::classify_error(
        "step_failed",
        "BROWSER_INSTANCE_NOT_CONNECTED: Browser instance `b` is not connected.",
    );
    assert_eq!(class.as_str(), rzn_contracts::fleet::BROWSER_UNAVAILABLE);
}

// A2: a fleet run names its browser and nothing else.
#[test]
fn a_job_session_targets_its_browser_only() {
    let session = browsers::browser_session("browser-b", "fleet", Some("job_b"));
    assert_eq!(
        session.browser_target,
        Some(json!({ "browser_instance_id": "browser-b" }))
    );
    assert_eq!(session.job_id.as_deref(), Some("job_b"));
}

#[test]
fn no_backoff_past_one_interval_while_holding_a_job() {
    assert_eq!(retry_delay_ms(1_000, 6, true), 1_000);
    assert_eq!(retry_delay_ms(1_000, 3, false), 4_000);
}

#[test]
fn the_machine_slot_holds_one_browser() {
    let slot = MachineSlot::default();
    assert!(slot.try_reserve("a"));
    assert!(slot.try_reserve("a"), "its holder keeps it");
    assert!(!slot.try_reserve("b"));
    slot.release("b");
    assert!(!slot.try_reserve("b"), "only the holder releases");
    slot.release("a");
    assert!(slot.try_reserve("b"));
}

#[test]
fn handles_are_canonical() {
    assert_eq!(
        canonical_handle("x", " @SaravN ").as_deref(),
        Some("saravn")
    );
    assert_eq!(
        canonical_handle("reddit", "u/Some_User").as_deref(),
        Some("some_user")
    );
    assert_eq!(
        canonical_handle("reddit", "/u/Some_User").as_deref(),
        Some("some_user")
    );
    assert_eq!(
        canonical_handle("linkedin", "https://www.linkedin.com/in/Sarav-N-123/?trk=x").as_deref(),
        Some("sarav-n-123")
    );
    assert_eq!(
        canonical_handle("linkedin", "sarav-n-123").as_deref(),
        Some("sarav-n-123")
    );
    assert_eq!(canonical_handle("x", "@"), None);
    assert_eq!(canonical_handle("x", "two words"), None);
}

fn held(system: &str, account: &str, source: &str) -> DeviceAccount {
    DeviceAccount {
        system: system.to_string(),
        account: account.to_string(),
        source: source.to_string(),
        checked_at_ms: 1,
    }
}

#[test]
fn whoami_replaces_typed_login_required_removes_failure_keeps() {
    let mut accounts = vec![
        held("x", "typed_one", "typed"),
        held("reddit", "r1", "whoami"),
    ];
    merge_whoami(&mut accounts, "x", &WhoamiOutcome::Found("found".into()), 5);
    assert_eq!(
        accounts.iter().find(|a| a.system == "x").unwrap().account,
        "found"
    );
    assert_eq!(
        accounts.iter().find(|a| a.system == "x").unwrap().source,
        "whoami"
    );
    merge_whoami(&mut accounts, "reddit", &WhoamiOutcome::Failed, 6);
    assert_eq!(
        accounts
            .iter()
            .find(|a| a.system == "reddit")
            .unwrap()
            .account,
        "r1"
    );
    merge_whoami(&mut accounts, "reddit", &WhoamiOutcome::LoginRequired, 7);
    assert!(accounts.iter().all(|a| a.system != "reddit"));
}

#[test]
fn whoami_results_are_read_from_output_or_login_required() {
    let mut found = succeeded_run_result("r", "x/whoami");
    found.output = Some(json!({ "account": "@Sarav" }));
    assert_eq!(
        whoami_outcome("x", &found),
        WhoamiOutcome::Found("sarav".into())
    );
    let wall = failed_result("r", "x/whoami", "login_required: sign in to X".into());
    assert_eq!(whoami_outcome("x", &wall), WhoamiOutcome::LoginRequired);
    let broken = failed_result("r", "x/whoami", "selector not found".into());
    assert_eq!(whoami_outcome("x", &broken), WhoamiOutcome::Failed);
    let empty = succeeded_run_result("r", "x/whoami");
    assert_eq!(whoami_outcome("x", &empty), WhoamiOutcome::Failed);
}

/// Answers every `whoami` with a fixed account per site, counting runs.
struct FixedWhoami(Mutex<Vec<String>>);

#[async_trait]
impl Whoami for FixedWhoami {
    async fn whoami(&self, browser: &str, system: &str) -> Option<WhoamiOutcome> {
        self.0.lock().unwrap().push(format!("{browser}:{system}"));
        Some(WhoamiOutcome::Found(format!("{system}_user")))
    }
}

// 14.4: whoami runs in the browser at start, its finds ride every check-in, and a site that newly
// shows a login wall or is reported cleared is read again.
#[tokio::test]
async fn whoami_fills_the_check_in_accounts_and_reruns_after_a_wall() {
    let dir = temp_dir("whoami");
    let whoami = Arc::new(FixedWhoami(Mutex::new(Vec::new())));
    let accounts = Arc::new(BrowserAccounts::new(
        AccountStore::at(dir.join("fleet_accounts.json")),
        whoami.clone(),
    ));
    let machine = MachineSlot::default();
    for _ in 0..3 {
        accounts.refresh_one("browser-a", &machine, false).await;
    }
    assert_eq!(whoami.0.lock().unwrap().len(), 3, "each site once at start");
    accounts.refresh_one("browser-a", &machine, false).await;
    assert_eq!(
        whoami.0.lock().unwrap().len(),
        3,
        "then not again within the day"
    );

    accounts.walls_changed(&[], &["reddit".to_string()]);
    accounts.refresh_one("browser-a", &machine, true).await;
    assert_eq!(
        whoami.0.lock().unwrap().len(),
        3,
        "never while the machine is busy"
    );
    assert!(machine.try_reserve("browser-b"));
    accounts.refresh_one("browser-a", &machine, false).await;
    assert_eq!(
        whoami.0.lock().unwrap().len(),
        3,
        "nor while another browser holds it"
    );
    machine.release("browser-b");
    accounts.refresh_one("browser-a", &machine, false).await;
    assert_eq!(whoami.0.lock().unwrap().last().unwrap(), "browser-a:reddit");

    let journal = Arc::new(Journal::open(dir.join("j.jsonl")).unwrap());
    let api = Arc::new(MockApi::new(Vec::new(), poll_active_empty()));
    let shared = Arc::new(FleetShared::new());
    let executor = Arc::new(MockExecutor::new(ExecBehavior::Succeed));
    let mut fleet = build_loop(&dir, api.clone(), executor, shared.clone(), journal);
    fleet.accounts = Some(accounts);
    let handle = tokio::spawn(fleet.run());
    wait_until(|| api.poll_count() >= 1, "a check-in").await;
    shared.request_disable();
    handle.await.unwrap();
    let sent = &api.requests()[0].health.accounts;
    let names: Vec<(&str, &str)> = sent
        .iter()
        .map(|a| (a.system.as_str(), a.account.as_str()))
        .collect();
    assert_eq!(
        names,
        vec![
            ("linkedin", "linkedin_user"),
            ("reddit", "reddit_user"),
            ("x", "x_user")
        ]
    );
    assert!(AccountStore::at(dir.join("fleet_accounts.json"))
        .accounts("browser-b")
        .is_empty());
    let _ = fs::remove_dir_all(dir);
}
