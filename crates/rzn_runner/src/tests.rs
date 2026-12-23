//! Unit tests for the shared workflow run loop.
//!
//! The first block relocates the loader/param/response/output tests that used to
//! live in `native_runner` (they exercise code that moved here). The second block
//! is the `MockTransport` suite that drives `execute_workflow` end to end:
//! happy path, transient retry, external-write no-retry, stop_workflow early exit,
//! per-step watchdog timeout, and output selector.

use super::*;
use rzn_contracts::workflow::{
    RunStatus, SideEffectClass, WorkflowAction, WorkflowActionKind, WorkflowStep,
};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::future::pending;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

// The callers' side of the seam, as the CLI glue provides it: file reads, schema lint and
// tokio's timer.

fn load_workflow_value(path: &str) -> anyhow::Result<Value> {
    let value: Value = serde_json::from_str(&fs::read_to_string(path)?)?;
    validate_manifest_value(&value).map_err(|issues| {
        anyhow!(
            "Invalid workflow manifest: {}",
            format_contract_issues(issues)
        )
    })?;
    Ok(value)
}

fn load_workflow_for_run(
    path: &str,
    params: &HashMap<String, String>,
) -> anyhow::Result<LoadedWorkflow> {
    let value: Value = serde_json::from_str(&fs::read_to_string(path)?)?;
    load_manifest_value(value, params, path)
}

fn validate_steps(steps: &[RuntimeStep]) -> anyhow::Result<()> {
    for step in steps {
        rzn_core::dsl::validate_action_value(&step.executor_step()).map_err(|err| anyhow!(err))?;
    }
    Ok(())
}

async fn execute_workflow(
    transport: &dyn StepTransport,
    sink: &dyn RunEventSink,
    workflow: LoadedWorkflow,
    opts: RunOptions,
) -> RunResult {
    crate::execute_workflow(
        transport,
        sink,
        &timer::TokioTimer::default(),
        workflow,
        opts,
    )
    .await
}

// ---------------------------------------------------------------------------
// Relocated unit tests for moved helpers.
// ---------------------------------------------------------------------------

#[test]
fn local_wait_short_circuits_only_sleep_steps() {
    assert!(should_handle_step_locally("wait_for_timeout"));
    assert!(!should_handle_step_locally("wait_for_element"));
    assert!(!should_handle_step_locally("submit_input"));
}

#[test]
fn transient_step_errors_match_extension_bridge_failures() {
    assert!(is_transient_step_error(
        "Could not establish connection. Receiving end does not exist."
    ));
    assert!(is_transient_step_error("Native host timeout after 20000ms"));
    assert!(is_transient_step_error(
        "Extension timeout while waiting for step result"
    ));
    assert!(is_transient_step_error("native_host_disconnected"));
    assert!(is_transient_step_error(
        "Native-host bridge response channel closed"
    ));
    assert!(is_transient_step_error(
        "Native-host extension bridge timeout after 40000ms"
    ));
    assert!(!is_transient_step_error("Selector not found"));
}

#[test]
fn rate_limited_errors_are_never_retryable() {
    assert!(is_rate_limited_step_error(
        "Native host timeout: HTTP 429 Too Many Requests",
        None
    ));
    assert!(is_rate_limited_step_error(
        "request rejected",
        Some("RATE_LIMITED")
    ));
    assert!(!is_rate_limited_step_error("Native host timeout", None));
}

#[test]
fn external_write_steps_are_detected_for_no_retry() {
    // Manifest steps carry side_effects at the top level.
    assert!(step_has_external_write(&json!({
        "id": "s9",
        "type": "execute_javascript",
        "side_effects": ["browser_state", "external_write"],
    })));
    // Read-only / state-only steps must remain retriable.
    assert!(!step_has_external_write(&json!({
        "id": "s7",
        "type": "wait_for_element",
        "side_effects": ["read_only"],
    })));
    assert!(!step_has_external_write(&json!({ "id": "s1" })));
}

#[test]
fn step_payload_threads_manifest_identity_and_side_effect_policy() {
    let context = WorkflowRuntimeContext {
        workflow_id: "x.open".to_string(),
        workflow_version: "0.1.0".to_string(),
        system: "x".to_string(),
        capability: "x.read.unified".to_string(),
        declared_side_effects: vec!["read_only".to_string()],
        enforce_side_effects: true,
        is_item: false,
        is_listing: false,
        request_cursor: None,
        output_selector_step_id: None,
        output_selector_path: None,
    };

    let payload = step_execution_payload(
        Some("session-1"),
        &json!({ "id": "extract", "type": "extract_structured_data" }),
        true,
        Some(&context),
        &StepOverrides::default(),
    );

    assert_eq!(payload.get("workflow_id"), Some(&json!("x.open")));
    assert_eq!(payload.get("workflow_version"), Some(&json!("0.1.0")));
    assert_eq!(payload.get("system"), Some(&json!("x")));
    assert_eq!(payload.get("capability"), Some(&json!("x.read.unified")));
    assert_eq!(
        payload.pointer("/side_effect_policy/enforce"),
        Some(&json!(true))
    );
    assert_eq!(
        payload.pointer("/side_effect_policy/declared_side_effects/0"),
        Some(&json!("read_only"))
    );
    assert_eq!(payload.get("use_current_tab"), Some(&json!(true)));
}

#[test]
fn output_extraction_prefers_run_result_output() {
    let response = json!({
        "result": { "ignored": true },
        "run_result": {
            "version": "rzn.run_result",
            "run_id": "run-1",
            "workflow_id": "x.open",
            "status": "succeeded",
            "output": { "markdown": "# done" }
        }
    });

    assert_eq!(
        extract_payload_for_output(&response),
        Some(json!({ "markdown": "# done" }))
    );
}

#[test]
fn manifest_output_selector_picks_named_step_payload() {
    let context = WorkflowRuntimeContext {
        workflow_id: "pubmed/search".to_string(),
        workflow_version: "1.0.0".to_string(),
        system: "pubmed".to_string(),
        capability: "pubmed.search".to_string(),
        declared_side_effects: vec!["read_only".to_string()],
        enforce_side_effects: true,
        is_item: false,
        is_listing: false,
        request_cursor: None,
        output_selector_step_id: Some("extract".to_string()),
        output_selector_path: Some("$.items[0]".to_string()),
    };
    let mut outputs = HashMap::new();
    outputs.insert(
        "extract".to_string(),
        json!({ "items": [{ "title": "selected" }] }),
    );
    outputs.insert("count".to_string(), json!("42"));

    assert_eq!(
        select_workflow_output(Some(&context), &outputs, Some(json!("fallback"))),
        Some(json!({ "title": "selected" }))
    );
}

#[test]
fn manifest_with_steps_loads_as_executable_workflow() {
    let root = unique_temp_path("manifest-runtime").join("workflows");
    let workflow_dir = root.join("google");
    fs::create_dir_all(&workflow_dir).unwrap();
    let manifest_path = workflow_dir.join("google-search.json");
    fs::write(&manifest_path, MANIFEST_GOOGLE_SEARCH).unwrap();

    let workflow = load_workflow_value(&manifest_path.to_string_lossy()).unwrap();
    let steps = workflow
        .get("steps")
        .and_then(|value| value.as_array())
        .expect("steps");

    assert_eq!(steps.len(), 2);
    assert_eq!(
        steps[0].pointer("/action/kind"),
        Some(&json!("navigate_to_url"))
    );
    assert_eq!(
        steps[0].pointer("/action/inputs/url"),
        Some(&json!("https://www.google.com/search?q={search_query}"))
    );
    assert_eq!(
        steps[1].pointer("/action/inputs/item_selector"),
        Some(&json!(".result"))
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn manifest_run_loader_keeps_manifest_steps_and_params_authoritative() {
    let root = unique_temp_path("manifest-native-runtime").join("workflows");
    let workflow_dir = root.join("google");
    fs::create_dir_all(&workflow_dir).unwrap();
    let manifest_path = workflow_dir.join("google-search.json");
    fs::write(
        &manifest_path,
        r#"{
          "schema_version": "rzn.workflow_manifest",
          "id": "google/search",
          "name": "Google Search",
          "version": "1.0.0",
          "system": "google",
          "capability": "google.search",
          "params": {
            "properties": {
              "search_query": {
                "kind": "string",
                "required": true
              },
              "locale": {
                "kind": "string",
                "default": "en"
              }
            }
          },
          "side_effects": [{ "class": "browser_state" }],
          "runtime": { "actor": "supervisor" },
          "steps": [
            {
              "id": "open",
              "action": {
                "kind": "navigate_to_url",
                "inputs": { "url": "https://www.google.com/search?q={search_query}&hl={locale}" },
                "side_effects": ["browser_state"]
              }
            }
          ],
          "result": {
            "output_selector": { "step_id": "open", "path": "$" }
          }
        }"#,
    )
    .unwrap();

    let loaded = load_workflow_for_run(
        &manifest_path.to_string_lossy(),
        &HashMap::from([("search_query".to_string(), "rust".to_string())]),
    )
    .unwrap();

    assert!(loaded.report_workflow.get("steps").is_some());
    assert!(matches!(loaded.steps[0], RuntimeStep::Manifest { .. }));
    let executor_step = loaded.steps[0].executor_step();
    assert_eq!(executor_step.get("type"), Some(&json!("navigate_to_url")));
    assert_eq!(
        executor_step.get("url"),
        Some(&json!("https://www.google.com/search?q=rust&hl=en"))
    );

    let missing = load_workflow_for_run(&manifest_path.to_string_lossy(), &HashMap::new())
        .expect_err("manifest params must enforce required inputs");
    assert!(missing.to_string().contains("search_query"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn manifest_run_loader_accepts_cli_array_params() {
    let root = unique_temp_path("manifest-array-runtime").join("workflows");
    let workflow_dir = root.join("demo");
    fs::create_dir_all(&workflow_dir).unwrap();
    let manifest_path = workflow_dir.join("upload.json");
    fs::write(
        &manifest_path,
        r##"{
          "schema_version": "rzn.workflow_manifest",
          "id": "demo/upload",
          "name": "Upload",
          "version": "1.0.0",
          "system": "demo",
          "capability": "demo.upload",
          "params": {
            "properties": {
              "paths": {
                "kind": "array",
                "required": true
              }
            }
          },
          "side_effects": [{ "class": "file_write" }],
          "runtime": { "actor": "supervisor" },
          "steps": [
            {
              "id": "upload",
              "action": {
                "kind": "upload_file",
                "inputs": {
                  "selector": "#file",
                  "file_path": "{paths}"
                },
                "side_effects": ["file_write"]
              }
            }
          ],
          "result": {
            "output_selector": { "step_id": "upload", "path": "$" }
          }
        }"##,
    )
    .unwrap();

    let loaded = load_workflow_for_run(
        &manifest_path.to_string_lossy(),
        &HashMap::from([("paths".to_string(), "/tmp/a.txt,/tmp/b.txt".to_string())]),
    )
    .unwrap();
    let executor_step = loaded.steps[0].executor_step();
    assert_eq!(
        executor_step.get("file_path"),
        Some(&json!("[\"/tmp/a.txt\",\"/tmp/b.txt\"]"))
    );

    let loaded_json = load_workflow_for_run(
        &manifest_path.to_string_lossy(),
        &HashMap::from([("paths".to_string(), "[\"/tmp/with space.txt\"]".to_string())]),
    )
    .unwrap();
    let executor_step = loaded_json.steps[0].executor_step();
    assert_eq!(
        executor_step.get("file_path"),
        Some(&json!("[\"/tmp/with space.txt\"]"))
    );

    let bad = load_workflow_for_run(
        &manifest_path.to_string_lossy(),
        &HashMap::from([("paths".to_string(), "[not-json".to_string())]),
    )
    .expect_err("invalid JSON array should fail before runtime");
    assert!(bad
        .to_string()
        .contains("paths: invalid JSON array parameter"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn manifest_run_loader_rejects_unknown_output_selector_step() {
    let root = unique_temp_path("manifest-selector-runtime").join("workflows");
    let workflow_dir = root.join("x");
    fs::create_dir_all(&workflow_dir).unwrap();
    let manifest_path = workflow_dir.join("x-open.json");
    fs::write(
        &manifest_path,
        r#"{
          "schema_version": "rzn.workflow_manifest",
          "id": "x/open",
          "name": "Open X",
          "version": "1.0.0",
          "system": "x",
          "capability": "x.read",
          "side_effects": [{ "class": "read_only" }],
          "runtime": { "actor": "supervisor" },
          "steps": [
            {
              "id": "extract",
              "action": {
                "kind": "extract_structured_data",
                "side_effects": ["read_only"]
              }
            }
          ],
          "result": {
            "output_selector": { "step_id": "missing", "path": "$" }
          }
        }"#,
    )
    .unwrap();

    let err = load_workflow_for_run(&manifest_path.to_string_lossy(), &HashMap::new())
        .expect_err("selector must reference a manifest step");
    assert!(err.to_string().contains("output_selector"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn step_recording_preserves_supervisor_run_result_envelope() {
    let response = json!({
        "ok": true,
        "result": { "ignored": true },
        "run_result": {
            "version": "rzn.run_result",
            "run_id": "run-1",
            "workflow_id": "x.open",
            "status": "succeeded",
            "output": { "selected": true },
            "artifacts": [],
            "warnings": [],
            "steps": []
        }
    });
    let mut step_outputs = HashMap::new();
    let mut final_payload = None;

    record_step_output("extract", &response, &mut step_outputs, &mut final_payload);

    assert_eq!(
        step_outputs.get("extract"),
        Some(&json!({ "selected": true }))
    );
    let final_payload = final_payload.expect("run result");
    assert_eq!(
        final_payload
            .get("version")
            .and_then(|value| value.as_str()),
        Some("rzn.run_result")
    );
    assert_eq!(
        final_payload
            .get("workflow_id")
            .and_then(|value| value.as_str()),
        Some("x.open")
    );
}

#[test]
fn response_success_treats_error_shaped_response_as_failure() {
    assert!(!response_success(&json!({
        "error": "selector not found",
        "error_code": "SELECTOR_NOT_FOUND"
    })));
    assert!(!response_success(&json!({
        "run_result": {
            "version": "rzn.run_result",
            "run_id": "run-1",
            "workflow_id": "x.open",
            "status": "failed",
            "output": null,
            "artifacts": [],
            "warnings": [],
            "steps": []
        }
    })));
}

#[test]
fn browser_target_flags_are_added_to_session_and_step_payloads() {
    let target = json!({ "browser": "edge" });
    let payload = with_browser_target(json!({ "session_id": "s1" }), Some(&target));

    assert_eq!(
        payload
            .pointer("/browser_target/browser")
            .and_then(Value::as_str),
        Some("edge")
    );
}

// ---------------------------------------------------------------------------
// MockTransport suite driving execute_workflow end to end.
// ---------------------------------------------------------------------------

/// Scripts `browser.execute_step` responses in order; answers session/snapshot
/// calls automatically and records call counts.
struct MockTransport {
    session_id: Option<String>,
    step_responses: Mutex<VecDeque<Result<Value, TransportError>>>,
    execute_calls: Mutex<usize>,
    methods: Mutex<Vec<String>>,
    calls: Mutex<Vec<(String, Value)>>,
}

impl MockTransport {
    fn new(session_id: Option<&str>, steps: Vec<Result<Value, TransportError>>) -> Self {
        Self {
            session_id: session_id.map(str::to_string),
            step_responses: Mutex::new(steps.into_iter().collect()),
            execute_calls: Mutex::new(0),
            methods: Mutex::new(Vec::new()),
            calls: Mutex::new(Vec::new()),
        }
    }

    fn execute_count(&self) -> usize {
        *self.execute_calls.lock().unwrap()
    }

    fn methods_called(&self) -> Vec<String> {
        self.methods.lock().unwrap().clone()
    }

    fn call_params(&self, method: &str) -> Value {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .find(|(called, _)| called == method)
            .map(|(_, params)| params.clone())
            .expect("recorded transport call")
    }

    fn all_call_params(&self, method: &str) -> Vec<Value> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(called, _)| called == method)
            .map(|(_, params)| params.clone())
            .collect()
    }
}

#[async_trait::async_trait]
impl StepTransport for MockTransport {
    async fn call(
        &self,
        method: &str,
        params: Value,
        _timeout_ms: u64,
    ) -> Result<Value, TransportError> {
        self.methods.lock().unwrap().push(method.to_string());
        self.calls
            .lock()
            .unwrap()
            .push((method.to_string(), params));
        match method {
            "browser.session_open" => Ok(json!({ "session_id": self.session_id })),
            "browser.session_close" => Ok(json!({ "ok": true })),
            "browser.snapshot" => Ok(json!({
                "dom_hash": "cafebabe",
                "dom_snapshot": {"prompt": "button#checkout", "elements": [1, 2]}
            })),
            "browser.execute_step" => {
                *self.execute_calls.lock().unwrap() += 1;
                self.step_responses
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or_else(|| Ok(json!({ "success": true })))
            }
            _ => Ok(json!({ "ok": true })),
        }
    }
}

#[derive(Default)]
struct RecordingSink {
    stops: Mutex<Vec<String>>,
    sessions: Mutex<Vec<Option<String>>>,
    screenshots: Mutex<Vec<(String, String, Vec<u8>)>>,
    step_events: Mutex<Vec<Value>>,
}

impl RunEventSink for RecordingSink {
    fn on_session_open(&self, session_id: Option<&str>) {
        self.sessions
            .lock()
            .unwrap()
            .push(session_id.map(str::to_string));
    }
    fn on_step_start(&self, _idx: usize, _total: usize, step_id: &str, _step_type: &str) {
        self.step_events
            .lock()
            .unwrap()
            .push(json!({"type":"start","step_id":step_id}));
    }
    fn on_step_response(&self, step_id: &str, _step_type: &str, response: &Value) {
        self.step_events
            .lock()
            .unwrap()
            .push(json!({"type":"response","step_id":step_id,"response":response}));
    }
    fn on_snapshot(&self, dom_hash: Option<&str>) {
        self.step_events
            .lock()
            .unwrap()
            .push(json!({"type":"snapshot","dom_hash":dom_hash}));
    }
    fn on_stop(&self, _step_id: &str, _step_type: &str, reason: &str) {
        self.stops.lock().unwrap().push(reason.to_string());
    }
    fn on_screenshot(&self, step_id: &str, format: &str, bytes: &[u8]) -> anyhow::Result<String> {
        self.screenshots.lock().unwrap().push((
            step_id.to_string(),
            format.to_string(),
            bytes.to_vec(),
        ));
        Ok(format!("mem://{step_id}.{format}"))
    }
}

fn test_opts(snapshot_mode: SnapshotMode) -> RunOptions {
    RunOptions {
        run_id: "test-run".to_string(),
        workflow_hash: None,
        params: HashMap::new(),
        deadline: None,
        session: SessionSpec::default(),
        snapshot_mode,
        workflow_path: "test-workflow.json".to_string(),
        screenshots: false,
        step_rpc_grace_ms: DEFAULT_STEP_RPC_GRACE_MS,
        step_overrides: StepOverrides::default(),
    }
}

struct HangingStepTransport {
    cancelled: Arc<AtomicBool>,
    methods: Mutex<Vec<String>>,
    hang_close: bool,
}

#[async_trait::async_trait]
impl StepTransport for HangingStepTransport {
    fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    async fn call(
        &self,
        method: &str,
        _params: Value,
        _timeout_ms: u64,
    ) -> Result<Value, TransportError> {
        self.methods.lock().unwrap().push(method.to_string());
        match method {
            "browser.session_open" => Ok(json!({"session_id": "test-session"})),
            "browser.execute_step" => pending().await,
            "browser.session_close" if self.hang_close => pending().await,
            "browser.session_close" => Ok(json!({"ok": true})),
            _ => panic!("unexpected call: {method}"),
        }
    }
}

#[tokio::test]
async fn run_deadline_closes_session_after_inflight_step_hangs() {
    let transport = HangingStepTransport {
        cancelled: Arc::new(AtomicBool::new(false)),
        methods: Mutex::new(Vec::new()),
        hang_close: false,
    };
    let mut opts = test_opts(SnapshotMode::None);
    opts.deadline = Some(Duration::from_millis(20));

    let result = tokio::time::timeout(
        Duration::from_secs(1),
        execute_workflow(
            &transport,
            &RecordingSink::default(),
            single_manifest_step("step", false),
            opts,
        ),
    )
    .await
    .expect("deadline must stop hung step");

    assert_eq!(result.status, RunStatus::TimedOut);
    assert_eq!(
        result.error.as_ref().unwrap().code,
        "execution_deadline_exceeded"
    );
    assert_eq!(
        transport
            .methods
            .lock()
            .unwrap()
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        [
            "browser.session_open",
            "browser.execute_step",
            "browser.session_close"
        ]
    );
}

#[tokio::test]
async fn cancellation_stops_inflight_step_and_closes_session() {
    let cancelled = Arc::new(AtomicBool::new(false));
    let transport = HangingStepTransport {
        cancelled: cancelled.clone(),
        methods: Mutex::new(Vec::new()),
        hang_close: false,
    };
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(20)).await;
        cancelled.store(true, Ordering::SeqCst);
    });

    let result = tokio::time::timeout(
        Duration::from_secs(1),
        execute_workflow(
            &transport,
            &RecordingSink::default(),
            single_manifest_step("step", false),
            test_opts(SnapshotMode::None),
        ),
    )
    .await
    .expect("cancellation must stop hung step");

    assert_eq!(result.status, RunStatus::Cancelled);
    assert_eq!(result.error.as_ref().unwrap().code, "run_cancelled");
    assert_eq!(
        transport
            .methods
            .lock()
            .unwrap()
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        [
            "browser.session_open",
            "browser.execute_step",
            "browser.session_close"
        ]
    );
}

#[tokio::test]
async fn deadline_does_not_leave_hung_session_close_running_forever() {
    let transport = HangingStepTransport {
        cancelled: Arc::new(AtomicBool::new(false)),
        methods: Mutex::new(Vec::new()),
        hang_close: true,
    };
    let mut opts = test_opts(SnapshotMode::None);
    opts.deadline = Some(Duration::from_millis(20));

    let result = tokio::time::timeout(
        Duration::from_secs(6),
        execute_workflow(
            &transport,
            &RecordingSink::default(),
            single_manifest_step("step", false),
            opts,
        ),
    )
    .await
    .expect("session close must be bounded");

    assert_eq!(result.status, RunStatus::TimedOut);
    assert!(transport
        .methods
        .lock()
        .unwrap()
        .iter()
        .any(|method| method == "browser.session_close"));
}

#[tokio::test]
async fn fleet_session_lifecycle_payloads_include_run_metadata_and_outcome() {
    let transport = MockTransport::new(Some("fleet-session"), vec![Ok(json!({ "success": true }))]);
    let sink = RecordingSink::default();
    let mut opts = test_opts(SnapshotMode::None);
    opts.run_id = "fleet-run-1".to_string();
    opts.session = SessionSpec {
        origin: Some("fleet".to_string()),
        job_id: Some("job-1".to_string()),
        ..SessionSpec::default()
    };

    let result =
        execute_workflow(&transport, &sink, single_manifest_step("step", false), opts).await;

    assert_eq!(result.status, RunStatus::Succeeded);
    assert_eq!(
        transport.call_params("browser.session_open"),
        json!({ "origin": "fleet", "run_id": "fleet-run-1", "job_id": "job-1" }),
    );
    assert_eq!(
        transport
            .call_params("browser.session_close")
            .get("outcome"),
        Some(&json!("succeeded")),
    );
}

#[tokio::test]
async fn local_sessions_keep_lifecycle_payloads() {
    let transport = MockTransport::new(Some("local-session"), vec![Ok(json!({ "success": true }))]);
    let sink = RecordingSink::default();

    let result = execute_workflow(
        &transport,
        &sink,
        single_manifest_step("step", false),
        test_opts(SnapshotMode::None),
    )
    .await;

    assert_eq!(result.status, RunStatus::Succeeded);
    assert_eq!(transport.call_params("browser.session_open"), json!({}));
    assert_eq!(
        transport.call_params("browser.session_close"),
        json!({ "session_id": "local-session" })
    );
}

#[tokio::test]
async fn retained_tab_is_targeted_for_every_step_and_not_closed() {
    let transport = MockTransport::new(
        Some("retained-session"),
        vec![
            Ok(json!({ "success": true })),
            Ok(json!({ "success": true })),
        ],
    );
    let sink = RecordingSink::default();
    let mut opts = test_opts(SnapshotMode::AfterStep);
    opts.session = SessionSpec {
        tab_ref: Some("rzn://browser/chrome-one/tab/42".to_string()),
        retain_tab_on_close: true,
        ..SessionSpec::default()
    };

    let workflow = LoadedWorkflow {
        report_workflow: json!({ "id": "demo/test", "version": "1.0.0" }),
        steps: vec![
            manifest_step(
                "navigate",
                WorkflowActionKind::NavigateToUrl,
                json!({ "url": "https://example.test" }),
                &[],
            ),
            manifest_step(
                "extract",
                WorkflowActionKind::ExecuteJavascript,
                json!({ "script": "return 1;" }),
                &[],
            ),
        ],
        prefer_current_tab: false,
        runtime_context: None,
        account_check: None,
    };
    let result = execute_workflow(&transport, &sink, workflow, opts).await;

    assert_eq!(result.status, RunStatus::Succeeded);
    assert_eq!(
        transport.call_params("browser.session_open")["tab_ref"],
        json!("rzn://browser/chrome-one/tab/42")
    );
    assert_eq!(transport.execute_count(), 2);
    for payload in transport.all_call_params("browser.execute_step") {
        assert_eq!(payload["tab_ref"], json!("rzn://browser/chrome-one/tab/42"));
    }
    for payload in transport.all_call_params("browser.snapshot") {
        assert_eq!(payload["tab_ref"], json!("rzn://browser/chrome-one/tab/42"));
    }
    assert_eq!(
        transport.call_params("browser.session_close")["keep_tab"],
        json!(true)
    );
    assert_eq!(
        transport.call_params("browser.session_close")["tab_ref"],
        json!("rzn://browser/chrome-one/tab/42")
    );
}

#[tokio::test]
async fn tab_ref_close_step_is_forwarded_without_an_active_tab_fallback() {
    let transport = MockTransport::new(
        Some("close-session"),
        vec![Ok(json!({ "success": true, "result": { "closed": true } }))],
    );
    let sink = RecordingSink::default();
    let mut opts = test_opts(SnapshotMode::None);
    opts.session.tab_ref = Some("rzn://browser/chrome-one/tab/42".to_string());
    let workflow = LoadedWorkflow {
        report_workflow: json!({ "id": "chatgpt/close", "version": "1.0.0" }),
        steps: vec![manifest_step(
            "close",
            WorkflowActionKind::CloseCurrentTab,
            json!({}),
            &[],
        )],
        prefer_current_tab: false,
        runtime_context: None,
        account_check: None,
    };

    let result = execute_workflow(&transport, &sink, workflow, opts).await;

    assert_eq!(result.status, RunStatus::Succeeded);
    assert_eq!(transport.execute_count(), 1);
    assert_eq!(
        transport.call_params("browser.execute_step")["tab_ref"],
        json!("rzn://browser/chrome-one/tab/42")
    );
}

fn manifest_step(
    id: impl Into<String>,
    kind: WorkflowActionKind,
    inputs: Value,
    side_effects: &[SideEffectClass],
) -> RuntimeStep {
    let mut action = WorkflowAction::new(kind);
    action.inputs = inputs.as_object().cloned().unwrap_or_default();
    action.side_effects = side_effects.to_vec();
    RuntimeStep::Manifest {
        step: WorkflowStep {
            id: id.into(),
            name: None,
            action,
            timeout_ms: None,
            retry: Default::default(),
            continue_on_error: false,
        },
        params: HashMap::new(),
    }
}

fn single_manifest_step(id: &str, external_write: bool) -> LoadedWorkflow {
    let side_effects = if external_write {
        vec![SideEffectClass::ExternalWrite]
    } else {
        Vec::new()
    };
    LoadedWorkflow {
        report_workflow: json!({ "id": "demo/test", "version": "1.0.0" }),
        steps: vec![manifest_step(
            id,
            WorkflowActionKind::ExecuteJavascript,
            json!({ "script": "return 1;" }),
            &side_effects,
        )],
        prefer_current_tab: false,
        runtime_context: None,
        account_check: None,
    }
}

#[tokio::test]
async fn wasm_options_reach_run() {
    let tab_ref = "rzn://browser/chrome-one/tab/42";
    let opts = wasm_options::run_options(
        &json!({
            "runId":"options-run",
            "approvalMode":"auto-continue",
            "continueOnTimeout":false,
            "stepRpcGraceMs":321,
            "snapshotMode":"after_step",
            "session":{"tabRef":tab_ref,"retainTabOnClose":true}
        }),
        HashMap::new(),
        || "unused".to_owned(),
    );
    let mut workflow = single_manifest_step("unused", false);
    workflow.steps = vec![manifest_step(
        "approval",
        WorkflowActionKind::RequestUserIntervention,
        json!({ "message": "Review this step" }),
        &[],
    )];
    let step_timeout = workflow.steps[0].timeout_ms();
    let transport = MockTransport::new(Some("s"), vec![Ok(json!({"success":true}))]);
    let sink = RecordingSink::default();

    let result = execute_workflow(&transport, &sink, workflow, opts).await;

    assert_eq!(result.status, RunStatus::Succeeded);
    assert_eq!(result.run_id, "options-run");
    let step = transport.call_params("browser.execute_step");
    assert_eq!(step["step"]["approval_mode"], "auto_continue");
    assert_eq!(step["step"]["continue_on_timeout"], false);
    assert_eq!(step["timeout_ms"], step_timeout + 321);
    assert_eq!(step["tab_ref"], tab_ref);
    assert_eq!(
        transport.call_params("browser.session_open")["tab_ref"],
        tab_ref
    );
    assert_eq!(
        transport.call_params("browser.snapshot")["tab_ref"],
        tab_ref
    );
    assert_eq!(
        transport.call_params("browser.session_close")["tab_ref"],
        tab_ref
    );
    assert_eq!(
        transport.call_params("browser.session_close")["keep_tab"],
        true
    );
    let raw = result.debug.unwrap().raw.unwrap();
    assert_eq!(raw["snapshots"][0]["step_id"], "approval");
    assert_eq!(raw["snapshots"][0]["dom_hash"], "cafebabe");
    assert!(raw["snapshots"][0]["dom_excerpt"]
        .as_str()
        .unwrap()
        .contains("button#checkout"));
    let events = sink.step_events.lock().unwrap();
    assert_eq!(
        events
            .iter()
            .map(|event| event["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["start", "response", "snapshot"]
    );
}

#[tokio::test]
async fn hosted_failure_reports_platform_with_on_error_snapshot() {
    let transport = MockTransport::new(
        Some("s"),
        vec![Ok(
            json!({"success":false,"error_msg":"Selector not found"}),
        )],
    );
    let result = execute_workflow_with_platform(
        &transport,
        &RecordingSink::default(),
        &timer::TokioTimer::default(),
        single_manifest_step("read", false),
        wasm_options::run_options(&json!({"snapshotMode":"on_error"}), HashMap::new(), || {
            "test".to_owned()
        }),
        Some("macos"),
    )
    .await;
    assert_eq!(result.status, RunStatus::Failed);
    let raw = result.debug.unwrap().raw.unwrap();
    assert_eq!(raw["platform"], "macos");
    assert!(raw["dom_excerpt"]
        .as_str()
        .unwrap()
        .contains("button#checkout"));
    assert!(raw.get("snapshots").is_none());
}

#[tokio::test]
async fn execute_workflow_runs_manifest_and_selects_step_output() {
    let root = unique_temp_path("run-happy").join("workflows");
    let workflow_dir = root.join("google");
    fs::create_dir_all(&workflow_dir).unwrap();
    let manifest_path = workflow_dir.join("google-search.json");
    fs::write(&manifest_path, MANIFEST_GOOGLE_SEARCH).unwrap();

    let workflow = load_workflow_for_run(
        &manifest_path.to_string_lossy(),
        &HashMap::from([("search_query".to_string(), "rust".to_string())]),
    )
    .unwrap();

    let transport = MockTransport::new(
        Some("sess-happy"),
        vec![
            Ok(json!({ "success": true, "result": { "navigated": true } })),
            Ok(json!({ "success": true, "result": { "items": [ { "title": "hit" } ] } })),
        ],
    );
    let sink = RecordingSink::default();

    let result = execute_workflow(&transport, &sink, workflow, test_opts(SnapshotMode::None)).await;

    assert_eq!(result.status, RunStatus::Succeeded);
    assert_eq!(result.workflow_id, "google/search");
    assert_eq!(
        result.output,
        Some(json!({ "items": [ { "title": "hit" } ] }))
    );
    assert_eq!(transport.execute_count(), 2);
    assert_eq!(
        sink.sessions.lock().unwrap().as_slice(),
        &[Some("sess-happy".to_string())]
    );
    // Session was opened and closed through the transport.
    assert!(transport
        .methods_called()
        .contains(&"browser.session_close".to_string()));

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn execute_workflow_applies_output_selector_path() {
    let context = WorkflowRuntimeContext {
        workflow_id: "demo/x".to_string(),
        workflow_version: "1.0.0".to_string(),
        system: "demo".to_string(),
        capability: "demo.read".to_string(),
        declared_side_effects: vec!["read_only".to_string()],
        enforce_side_effects: true,
        is_item: false,
        is_listing: false,
        request_cursor: None,
        output_selector_step_id: Some("extract".to_string()),
        output_selector_path: Some("$.items[0].title".to_string()),
    };
    let workflow = LoadedWorkflow {
        report_workflow: json!({ "id": "demo/x", "version": "1.0.0" }),
        steps: vec![manifest_step(
            "extract",
            WorkflowActionKind::ExtractStructuredData,
            json!({}),
            &[],
        )],
        prefer_current_tab: false,
        runtime_context: Some(context),
        account_check: None,
    };

    let transport = MockTransport::new(
        Some("s"),
        vec![Ok(
            json!({ "success": true, "result": { "items": [ { "title": "picked" } ] } }),
        )],
    );
    let sink = RecordingSink::default();

    let result = execute_workflow(&transport, &sink, workflow, test_opts(SnapshotMode::None)).await;

    assert_eq!(result.status, RunStatus::Succeeded);
    assert_eq!(result.output, Some(json!("picked")));
}

#[tokio::test]
async fn execute_workflow_hands_screenshot_bytes_to_the_sink_beside_selected_output() {
    let context = WorkflowRuntimeContext {
        workflow_id: "x/screenshot".to_string(),
        workflow_version: "1.0.0".to_string(),
        system: "x".to_string(),
        capability: "x.screenshot".to_string(),
        declared_side_effects: vec!["read_only".to_string(), "file_write".to_string()],
        enforce_side_effects: true,
        is_item: false,
        is_listing: false,
        request_cursor: None,
        output_selector_step_id: Some("locate".to_string()),
        output_selector_path: None,
    };
    let workflow = LoadedWorkflow {
        report_workflow: json!({ "id": "x/screenshot", "version": "1.0.0" }),
        steps: vec![
            manifest_step(
                "locate",
                WorkflowActionKind::ExecuteJavascript,
                json!({ "script": "return 1;" }),
                &[],
            ),
            manifest_step(
                "shot",
                WorkflowActionKind::TakeScreenshot,
                json!({ "selector": "article" }),
                &[],
            ),
        ],
        prefer_current_tab: false,
        runtime_context: Some(context),
        account_check: None,
    };
    // "iVBORw0KGgo=" is the 8-byte PNG signature.
    let transport = MockTransport::new(
        Some("s"),
        vec![
            Ok(json!({ "success": true, "result": { "width": 598 } })),
            Ok(json!({ "success": true, "result": {
                "type": "screenshot",
                "data_url": "data:image/png;base64,iVBORw0KGgo="
            } })),
        ],
    );
    let mut opts = test_opts(SnapshotMode::None);
    opts.screenshots = true;
    let sink = RecordingSink::default();

    let result = execute_workflow(&transport, &sink, workflow, opts).await;

    assert_eq!(result.status, RunStatus::Succeeded);
    assert_eq!(result.run_id, "test-run");
    let output = result.output.expect("output");
    assert_eq!(output["width"], json!(598));
    let path = output
        .pointer("/artifacts/screenshots/0/path")
        .and_then(Value::as_str)
        .expect("screenshot path");
    assert_eq!(path, "mem://shot.png");
    assert_eq!(
        sink.screenshots.lock().unwrap().as_slice(),
        &[(
            "shot".to_string(),
            "png".to_string(),
            b"\x89PNG\r\n\x1a\n".to_vec()
        )]
    );
    assert_eq!(result.artifacts[0].uri, path);
    assert_eq!(result.artifacts[0].media_type.as_deref(), Some("image/png"));
}

#[tokio::test]
async fn execute_workflow_fails_when_screenshot_has_no_image() {
    let workflow = LoadedWorkflow {
        report_workflow: json!({ "id": "demo/x", "version": "1.0.0" }),
        steps: vec![manifest_step(
            "shot",
            WorkflowActionKind::TakeScreenshot,
            json!({}),
            &[],
        )],
        prefer_current_tab: false,
        runtime_context: None,
        account_check: None,
    };
    let transport = MockTransport::new(Some("s"), vec![Ok(json!({ "success": true }))]);
    let mut opts = test_opts(SnapshotMode::None);
    opts.screenshots = true;

    let result = execute_workflow(&transport, &RecordingSink::default(), workflow, opts).await;

    assert_eq!(result.status, RunStatus::Failed);
    assert!(result
        .error
        .expect("error")
        .message
        .contains("returned no image data"));
}

#[tokio::test]
async fn execute_workflow_stops_early_on_stop_workflow() {
    let workflow = LoadedWorkflow {
        report_workflow: json!({ "id": "demo/x", "version": "1.0.0" }),
        steps: vec![
            manifest_step(
                "one",
                WorkflowActionKind::ExecuteJavascript,
                json!({ "script": "return 1;" }),
                &[],
            ),
            manifest_step(
                "two",
                WorkflowActionKind::ExecuteJavascript,
                json!({ "script": "return 2;" }),
                &[],
            ),
        ],
        prefer_current_tab: false,
        runtime_context: None,
        account_check: None,
    };

    let transport = MockTransport::new(
        Some("s"),
        vec![
            Ok(
                json!({ "success": true, "result": { "stop_workflow": true, "stop_reason": "halt" } }),
            ),
            Ok(json!({ "success": true, "result": { "ran": "two" } })),
        ],
    );
    let sink = RecordingSink::default();

    let result = execute_workflow(&transport, &sink, workflow, test_opts(SnapshotMode::None)).await;

    assert_eq!(result.status, RunStatus::Succeeded);
    // Second step must never run.
    assert_eq!(transport.execute_count(), 1);
    assert_eq!(sink.stops.lock().unwrap().as_slice(), &["halt".to_string()]);
}

#[tokio::test]
async fn execute_workflow_retries_transient_step_error() {
    let workflow = single_manifest_step("retry-me", false);
    let transport = MockTransport::new(
        Some("s"),
        vec![
            Ok(json!({ "success": false, "error": "Native host timeout after 1000ms" })),
            Ok(json!({ "success": true, "result": { "ok": true } })),
        ],
    );
    let sink = RecordingSink::default();

    let result = execute_workflow(&transport, &sink, workflow, test_opts(SnapshotMode::None)).await;

    assert_eq!(result.status, RunStatus::Succeeded);
    // One transient failure then success => two execute_step calls.
    assert_eq!(transport.execute_count(), 2);
}

#[tokio::test]
async fn a_replaced_page_reruns_only_a_step_that_reads() {
    use SideEffectClass::{BrowserState, ReadOnly};
    for (effects, runs) in [
        (vec![ReadOnly], 2),
        (vec![ReadOnly, BrowserState], 1),
        (vec![], 1),
    ] {
        let mut workflow = single_manifest_step("read", false);
        workflow.steps = vec![manifest_step(
            "read",
            WorkflowActionKind::ExecuteJavascript,
            json!({ "script": "return 1;" }),
            &effects,
        )];
        let transport = MockTransport::new(
            Some("s"),
            vec![
                Ok(json!({"success": false, "error_code": "EVAL_ERROR",
                    "error_msg": "EXEC_CONTEXT_DESTROYED: page execution context died"})),
                Ok(json!({"success": true, "result": {"ok": true}})),
            ],
        );
        let sink = RecordingSink::default();
        execute_workflow(&transport, &sink, workflow, test_opts(SnapshotMode::None)).await;
        assert_eq!(transport.execute_count(), runs);
    }
}

#[tokio::test]
async fn execute_workflow_caps_transient_step_retries() {
    let workflow = single_manifest_step("retry-me", false);
    let transport = MockTransport::new(
        Some("s"),
        vec![
            Ok(json!({ "success": false, "error": "Native host timeout" })),
            Ok(json!({ "success": false, "error": "Native host timeout" })),
            Ok(json!({ "success": false, "error": "Native host timeout" })),
            // Would succeed if the runner kept looping until the deadline.
            Ok(json!({ "success": true, "result": { "ok": true } })),
        ],
    );
    let sink = RecordingSink::default();

    let result = execute_workflow(&transport, &sink, workflow, test_opts(SnapshotMode::None)).await;

    assert_eq!(result.status, RunStatus::Failed);
    assert_eq!(transport.execute_count(), MAX_TRANSIENT_STEP_RETRIES + 1);
}

#[tokio::test]
async fn execute_workflow_does_not_retry_rate_limited_transient_error() {
    let workflow = single_manifest_step("read", false);
    let transport = MockTransport::new(
        Some("s"),
        vec![
            Ok(json!({
                "success": false,
                "error": "Native host timeout: HTTP 429 Too Many Requests"
            })),
            // Would succeed if a rate-limited error were incorrectly retried.
            Ok(json!({ "success": true, "result": { "ok": true } })),
        ],
    );
    let sink = RecordingSink::default();

    let result = execute_workflow(&transport, &sink, workflow, test_opts(SnapshotMode::None)).await;

    assert_eq!(result.status, RunStatus::Failed);
    assert_eq!(transport.execute_count(), 1);
}

#[tokio::test]
async fn execute_workflow_does_not_retry_external_write_step() {
    let workflow = single_manifest_step("post", true);
    let transport = MockTransport::new(
        Some("s"),
        vec![
            Ok(json!({ "success": false, "error": "Native host timeout after 1000ms" })),
            // Would succeed if retried — proves no retry happens.
            Ok(json!({ "success": true, "result": { "ok": true } })),
        ],
    );
    let sink = RecordingSink::default();

    let result = execute_workflow(&transport, &sink, workflow, test_opts(SnapshotMode::None)).await;

    assert_eq!(result.status, RunStatus::Failed);
    assert_eq!(transport.execute_count(), 1);
}

#[tokio::test]
async fn execute_workflow_preserves_typed_tab_missing_error_code() {
    let transport = MockTransport::new(
        Some("s"),
        vec![Ok(json!({
            "success": false,
            "error_code": "TAB_MISSING",
            "error_msg": "Exact tab target 42 is missing."
        }))],
    );
    let sink = RecordingSink::default();

    let result = execute_workflow(
        &transport,
        &sink,
        single_manifest_step("read", false),
        test_opts(SnapshotMode::None),
    )
    .await;

    assert_eq!(result.status, RunStatus::Failed);
    let error = result.error.expect("typed bridge failure is preserved");
    assert_eq!(error.code, "TAB_MISSING");
    assert!(error.message.starts_with("TAB_MISSING:"));
    assert_eq!(transport.execute_count(), 1);
}

#[tokio::test]
async fn execute_workflow_surfaces_watchdog_timeout_as_failure() {
    let workflow = single_manifest_step("hang", false);
    let transport = MockTransport::new(Some("s"), vec![Err(TransportError::Timeout)]);
    let sink = RecordingSink::default();

    let result = execute_workflow(
        &transport,
        &sink,
        workflow,
        test_opts(SnapshotMode::OnError),
    )
    .await;

    assert_eq!(result.status, RunStatus::Failed);
    let summary = result.failure_summary.as_ref().expect("failure summary");
    assert_eq!(summary.failing_step_index, Some(0));
    assert_eq!(summary.error_class, "timeout");
    assert!(result
        .debug
        .as_ref()
        .and_then(|debug| debug.raw.as_ref())
        .and_then(|raw| raw.get("dom_excerpt"))
        .is_some());
    let error = result.error.expect("watchdog failure carries an error");
    assert!(
        error.message.contains("timed out after"),
        "unexpected message: {}",
        error.message
    );
    assert_eq!(transport.execute_count(), 1);
    // OnError mode takes a snapshot through the transport before failing.
    assert!(transport
        .methods_called()
        .iter()
        .any(|method| method == "browser.snapshot"));
}

#[tokio::test]
async fn execute_workflow_propagates_known_failing_step_into_fingerprint() {
    let workflow = LoadedWorkflow {
        report_workflow: json!({ "id": "demo/seven", "version": "1.0.0" }),
        steps: (0..7)
            .map(|index| {
                manifest_step(
                    format!("step-{index}"),
                    WorkflowActionKind::Click,
                    json!({}),
                    &[],
                )
            })
            .collect(),
        prefer_current_tab: false,
        runtime_context: None,
        account_check: None,
    };
    let mut responses = (0..6)
        .map(|_| Ok(json!({"success": true})))
        .collect::<Vec<_>>();
    responses.push(Ok(json!({
        "success": false,
        "error": "selector not found"
    })));
    let transport = MockTransport::new(Some("s"), responses);
    let sink = RecordingSink::default();
    let mut opts = test_opts(SnapshotMode::None);
    opts.workflow_hash = Some("h".into());

    let result = execute_workflow(&transport, &sink, workflow, opts).await;

    let summary = result.failure_summary.expect("failure summary");
    assert_eq!(summary.failing_step_index, Some(6));
    assert_eq!(summary.error_class, "selector_not_found");
    assert_eq!(summary.fingerprint, "333a6f8f918a2812");
}

fn unique_temp_path(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("{}-{}", Uuid::new_v4(), name))
}

const MANIFEST_GOOGLE_SEARCH: &str = r#"{
  "schema_version": "rzn.workflow_manifest",
  "id": "google/search",
  "name": "Google Search",
  "version": "1.0.0",
  "system": "google",
  "capability": "google.search",
  "params": {
    "properties": {
      "search_query": {
        "kind": "string",
        "required": true,
        "description": "Query text."
      }
    }
  },
  "side_effects": [
    { "class": "browser_state" },
    { "class": "read_only" }
  ],
  "runtime": { "actor": "supervisor" },
  "steps": [
    {
      "id": "open",
      "action": {
        "kind": "navigate_to_url",
        "inputs": { "url": "https://www.google.com/search?q={search_query}" },
        "side_effects": ["browser_state"]
      }
    },
    {
      "id": "extract",
      "action": {
        "kind": "extract_structured_data",
        "inputs": {
          "item_selector": ".result",
          "fields": [{ "name": "title", "selector": "h3" }]
        },
        "side_effects": ["read_only"]
      }
    }
  ],
  "result": {
    "output_schema": { "type": "array" },
    "output_selector": { "step_id": "extract", "path": "$" }
  }
}"#;

#[test]
fn x_read_workflows_capture_before_they_navigate_and_map_the_capture() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../workflows/x");
    for file in ["x_profile_posts.json", "x_search_posts.json"] {
        let path = root.join(file);
        let params = HashMap::from([("handle".to_string(), "jack".to_string())]);
        let loaded = load_workflow_for_run(&path.to_string_lossy(), &params).expect(file);
        validate_steps(&loaded.steps).expect("steps pass schema/actions.json");
        let steps = loaded
            .steps
            .iter()
            .map(RuntimeStep::executor_step)
            .collect::<Vec<_>>();
        assert_eq!(steps[0]["type"], "capture_responses", "{file}");
        assert!(steps[0]["url_pattern"]
            .as_str()
            .is_some_and(|p| !p.is_empty()));
        assert_eq!(steps[1]["type"], "navigate_to_url", "{file}");
        let last = steps.last().expect("steps");
        assert_eq!(last["captured_responses"], true, "{file}");
        assert!(!last["script"].as_str().unwrap_or("").contains("fetch("));
    }
}

// ---------------------------------------------------------------------------
// expect_account: the site's whoami steps run first, then the handles are compared.
// ---------------------------------------------------------------------------

fn list_timeline(expect_account: Option<&str>) -> LoadedWorkflow {
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../workflows/x/x_list_timeline.json");
    let mut params = HashMap::from([("list_id".to_string(), "1234567890".to_string())]);
    if let Some(account) = expect_account {
        params.insert("expect_account".to_string(), account.to_string());
    }
    load_workflow_for_run(&path.to_string_lossy(), &params).expect("x/list_timeline loads")
}

/// The extension's answer to an `execute_javascript` step that returned `value`.
fn script_returned(value: Value) -> Result<Value, TransportError> {
    Ok(json!({ "success": true, "result": { "success": true, "result": value } }))
}

#[test]
fn handles_compare_lowercase_without_at_or_u_prefix() {
    use super::expect_account::canonical_handle;
    assert_eq!(canonical_handle(" @Alice "), "alice");
    assert_eq!(canonical_handle("u/Some_User"), "some_user");
    assert_eq!(canonical_handle("/u/Some_User/"), "some_user");
    assert_eq!(canonical_handle("jane-doe-12ab"), "jane-doe-12ab");
}

#[test]
fn expect_account_puts_the_whoami_steps_first() {
    assert_eq!(list_timeline(None).steps[0].id(), "capture");
    let workflow = list_timeline(Some("@Alice"));
    assert!(workflow.account_check.is_some());
    let ids: Vec<&str> = workflow.steps.iter().map(RuntimeStep::id).collect();
    assert_eq!(
        &ids[..4],
        &[
            "expect_account.s1",
            "expect_account.s2",
            "expect_account.s3",
            "capture"
        ]
    );
    validate_steps(&workflow.steps).expect("steps pass schema/actions.json");
    assert_eq!(
        workflow.steps[0].executor_step()["url"],
        json!("https://x.com/home")
    );
}

#[tokio::test]
async fn expect_account_mismatch_ends_the_run_as_an_auth_wall() {
    // whoami: navigate, (local wait), read → another account.
    let transport = MockTransport::new(
        Some("sess-acct"),
        vec![
            Ok(json!({ "success": true })),
            script_returned(json!({ "account": "bob" })),
        ],
    );
    let sink = RecordingSink::default();
    let result = execute_workflow(
        &transport,
        &sink,
        list_timeline(Some("@Alice")),
        test_opts(SnapshotMode::None),
    )
    .await;

    assert_eq!(result.status, RunStatus::Failed);
    let error = result.error.expect("run error");
    assert_eq!(error.message, "auth wall: x account is bob, expected alice");
    let summary = result.failure_summary.expect("failure summary");
    assert_eq!(summary.error_class, "auth_wall");
    assert_eq!(
        summary.message,
        "auth wall: x account is bob, expected alice"
    );
    assert_eq!(summary.failing_step_index, Some(2));
    // The list's own steps never ran.
    assert_eq!(transport.execute_count(), 2);
}

#[tokio::test]
async fn expect_account_names_the_account_when_the_site_is_logged_out() {
    let transport = MockTransport::new(
        Some("sess-out"),
        vec![
            Ok(json!({ "success": true })),
            Ok(json!({
                "success": false,
                "error_code": "EVAL_ERROR",
                "error_msg": "login required: x is logged out in this browser"
            })),
        ],
    );
    let sink = RecordingSink::default();
    let result = execute_workflow(
        &transport,
        &sink,
        list_timeline(Some("alice")),
        test_opts(SnapshotMode::None),
    )
    .await;

    assert_eq!(result.status, RunStatus::Failed);
    assert_eq!(
        result.error.expect("run error").message,
        "auth wall: x is logged out, expected alice"
    );
    assert_eq!(
        result.failure_summary.expect("summary").error_class,
        "auth_wall"
    );
    assert_eq!(transport.execute_count(), 2);
}

#[tokio::test]
async fn expect_account_match_runs_the_workflow() {
    let items =
        json!({ "type": "rzn.items/v2", "items": [], "next_cursor": null, "listing": "feed" });
    let mut responses = vec![
        Ok(json!({ "success": true })),
        script_returned(json!({ "account": "Alice" })),
    ];
    // capture, s1 navigate, s3 dismiss, s5 scroll (s2 waits locally), then s6 maps.
    responses.extend((0..4).map(|_| Ok(json!({ "success": true }))));
    responses.push(script_returned(items.clone()));
    let transport = MockTransport::new(Some("sess-match"), responses);
    let sink = RecordingSink::default();
    let result = execute_workflow(
        &transport,
        &sink,
        list_timeline(Some("@alice")),
        test_opts(SnapshotMode::None),
    )
    .await;

    assert_eq!(result.status, RunStatus::Succeeded, "{:?}", result.error);
    assert_eq!(result.workflow_id, "x/list_timeline");
    // The page left out how it stopped and whose it is: partial, and the account just checked.
    let mut settled = items;
    settled["stop_reason"] = json!("limit");
    settled["account"] = json!({"context": "account", "ref": "x:alice"});
    assert_eq!(result.output, Some(settled));
    assert_eq!(transport.execute_count(), 7);
    let steps = transport.all_call_params("browser.execute_step");
    assert_eq!(steps[2]["step"]["type"], "capture_responses");
    assert_eq!(steps[3]["step"]["url"], "https://x.com/i/lists/1234567890");
}

// ---------------------------------------------------------------------------
// Typed listing stops (BAC-T-0001, BAC-T-0002): every carrier runs this loop. The fleet, the
// supervisor and the extension take `execute_workflow`'s result; the CLI takes `run_workflow`'s
// value, or `failure_page` when it failed.
// ---------------------------------------------------------------------------

fn reddit_listing(cursor: &str, expect_account: Option<&str>) -> LoadedWorkflow {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../workflows/reddit/reddit-listing.json");
    let mut params = HashMap::from([
        ("subreddit".to_string(), "rust".to_string()),
        ("cursor".to_string(), cursor.to_string()),
    ]);
    if let Some(account) = expect_account {
        params.insert("expect_account".to_string(), account.to_string());
    }
    load_workflow_for_run(&path.to_string_lossy(), &params).expect("reddit/listing loads")
}

fn listed(stop: &str, cursor: Value) -> Value {
    json!({"type": "rzn.items/v2", "listing": "feed", "stop_reason": stop, "next_cursor": cursor,
        "account": {"context": "public"},
        "items": [{"type": "rzn.item/v2", "key": "reddit:thread:a1", "kind": "thread",
            "url": "https://www.reddit.com/r/rust/comments/a1/"}]})
}

/// Runs reddit/listing (navigate, wait, read) with `last` as the answer to its read.
async fn read_listing(
    workflow: LoadedWorkflow,
    before: Vec<Result<Value, TransportError>>,
    last: Result<Value, TransportError>,
) -> RunResult {
    let mut responses = before;
    responses.extend([
        Ok(json!({"success": true})),
        Ok(json!({"success": true})),
        last,
    ]);
    let transport = MockTransport::new(Some("sess-list"), responses);
    execute_workflow(
        &transport,
        &RecordingSink::default(),
        workflow,
        test_opts(SnapshotMode::None),
    )
    .await
}

#[tokio::test]
async fn listing_pages_keep_their_stop_and_a_contradiction_is_refused() {
    for (stop, cursor) in [
        ("continue", json!("t3_a1")),
        ("exhausted", json!(null)),
        ("limit", json!(null)),
    ] {
        let page = listed(stop, cursor);
        let result = read_listing(
            reddit_listing("", None),
            vec![],
            script_returned(page.clone()),
        )
        .await;
        assert_eq!(result.status, RunStatus::Succeeded, "{stop}");
        assert_eq!(result.output, Some(page));
    }
    for page in [
        listed("continue", json!(null)),
        listed("exhausted", json!("t3_a1")),
        listed("error", json!(null)),
    ] {
        let result = read_listing(reddit_listing("", None), vec![], script_returned(page)).await;
        assert_eq!(result.status, RunStatus::Failed);
        let page = result.output.expect("typed page");
        assert_eq!(page["stop_reason"], "error");
        assert_eq!(page["error"]["class"], "permanent");
        assert_eq!(page["error"]["code"], "contradictory_page");
        assert_eq!(page["items"], json!([]));
    }
}

#[tokio::test]
async fn listing_that_hands_back_its_own_cursor_is_a_loop() {
    let page = listed("continue", json!("t3_a1"));
    let result = read_listing(reddit_listing("t3_a1", None), vec![], script_returned(page)).await;
    assert_eq!(result.status, RunStatus::Failed);
    assert_eq!(result.output.expect("page")["error"]["code"], "cursor_loop");
}

#[tokio::test]
async fn blocked_listing_fails_with_its_typed_page() {
    for (stop, class) in [("auth", "auth_wall"), ("challenge", "site_challenge")] {
        let mut page = listed(stop, json!(null));
        page["items"] = json!([]);
        let result = read_listing(
            reddit_listing("", None),
            vec![],
            script_returned(page.clone()),
        )
        .await;
        assert_eq!(result.status, RunStatus::Failed, "{stop}");
        assert_eq!(result.output, Some(page));
        assert_eq!(result.failure_summary.expect("summary").error_class, class);
        assert_eq!(result.error.expect("error").code, class);
        // What was read before the wall is delivered, still marked partial.
        let page = listed(stop, json!(null));
        let result = read_listing(
            reddit_listing("", None),
            vec![],
            script_returned(page.clone()),
        )
        .await;
        assert_eq!(result.status, RunStatus::Succeeded, "{stop}");
        assert_eq!(result.output, Some(page));
    }
}

#[tokio::test]
async fn a_step_that_stops_the_listing_gives_the_page() {
    // x/list_timeline: capture, navigate, dismiss, wait, then the guard finds the sign-in page.
    let mut responses: Vec<_> = (0..4).map(|_| Ok(json!({"success": true}))).collect();
    responses.push(script_returned(
        json!({"stop_workflow": true, "stop_reason": "auth",
        "account": {"context": "public"}}),
    ));
    let transport = MockTransport::new(Some("sess-guard"), responses);
    let result = execute_workflow(
        &transport,
        &RecordingSink::default(),
        list_timeline(None),
        test_opts(SnapshotMode::None),
    )
    .await;
    assert_eq!(result.status, RunStatus::Failed);
    let page = result.output.expect("page");
    assert_eq!(page["stop_reason"], "auth");
    assert_eq!(page["account"], json!({"context": "public"}));
    assert_eq!(transport.execute_count(), 5);
}

#[tokio::test]
async fn a_failed_step_keeps_its_retry_class_and_delay() {
    for (response, stop, error) in [
        (
            json!({"success": false, "error_code": "SITE_CHALLENGE", "error_msg": "bot check"}),
            "challenge",
            json!(null),
        ),
        (
            json!({"success": false, "error_code": "RATE_LIMITED", "error_msg": "slow down",
                "result": {"retry_after_s": 90}}),
            "error",
            json!({"class": "rate_limited", "code": "RATE_LIMITED", "retry_after_s": 90}),
        ),
        (
            json!({"success": false, "error_code": "RESTRICTED_URL", "error_msg": "no"}),
            "error",
            json!({"class": "permanent", "code": "RESTRICTED_URL"}),
        ),
        // Prose alone decides nothing: no code means another try may help.
        (
            json!({"success": false, "error_msg": "please sign in to the captcha"}),
            "error",
            json!({"class": "transient"}),
        ),
    ] {
        let result = read_listing(reddit_listing("", None), vec![], Ok(response)).await;
        assert_eq!(result.status, RunStatus::Failed);
        let mut page = result.output.expect("page");
        assert_eq!(page["stop_reason"], stop);
        if let Some(found) = page.get_mut("error").and_then(Value::as_object_mut) {
            found.remove("message");
        }
        assert_eq!(page["error"], error);
        rzn_core::item_contract::check_items_page(&json!({"type": "rzn.items/v2",
            "items": [], "listing": "feed", "stop_reason": stop,
            "error": page["error"], "account": page["account"]}))
        .expect("the page passes the contract");
    }
}

#[tokio::test]
async fn account_drift_during_the_run_delivers_nothing() {
    let whoami = || {
        vec![
            Ok(json!({"success": true})),
            script_returned(json!({"account": "alice"})),
        ]
    };
    let mut page = listed("continue", json!("t3_a1"));
    page["account"] = json!({"context": "account", "ref": "reddit:alice"});
    let result = read_listing(
        reddit_listing("", Some("u/Alice")),
        whoami(),
        script_returned(page.clone()),
    )
    .await;
    assert_eq!(result.status, RunStatus::Succeeded, "{:?}", result.error);
    assert_eq!(result.output, Some(page.clone()));

    for (account, found) in [
        (json!({"context": "account", "ref": "reddit:bob"}), "bob"),
        (json!({"context": "public"}), "public"),
    ] {
        page["account"] = account;
        let result = read_listing(
            reddit_listing("", Some("alice")),
            whoami(),
            script_returned(page.clone()),
        )
        .await;
        assert_eq!(result.status, RunStatus::Failed);
        let output = result.output.expect("page");
        assert_eq!(output["stop_reason"], "auth");
        assert_eq!(output["items"], json!([]));
        assert_eq!(
            result.error.expect("error").message,
            format!("auth wall: reddit account is {found}, expected alice")
        );
    }
}

#[tokio::test]
async fn local_and_fleet_carriers_give_the_same_page() {
    let blocked = {
        let mut page = listed("auth", json!(null));
        page["items"] = json!([]);
        page
    };
    for last in [
        script_returned(listed("continue", json!("t3_a1"))),
        script_returned(blocked),
    ] {
        let answers = || {
            vec![
                Ok(json!({"success": true})),
                Ok(json!({"success": true})),
                Ok(last.as_ref().expect("answer").clone()),
            ]
        };
        // The CLI's path.
        let workflow = reddit_listing("", None);
        let outcome = run_workflow(
            &MockTransport::new(Some("sess-cli"), answers()),
            &RecordingSink::default(),
            &timer::TokioTimer::default(),
            &workflow,
            &test_opts(SnapshotMode::None),
        )
        .await;
        let local = match &outcome {
            Ok(value) => value.as_ref().expect("result")["output"].clone(),
            Err(error) => failure_page(&workflow, error).expect("page"),
        };
        // The fleet's path, through the body it posts.
        let run_result = execute_workflow(
            &MockTransport::new(Some("sess-fleet"), answers()),
            &RecordingSink::default(),
            reddit_listing("", None),
            test_opts(SnapshotMode::None),
        )
        .await;
        let sent = serde_json::to_string(&run_result).expect("body");
        let received: RunResult = serde_json::from_str(&sent).expect("receiver reads it");
        assert_eq!(received.output, Some(local));
    }
}

fn wait_manifest(options: Value, timeout_ms: u64) -> Value {
    json!({
        "schema_version": "rzn.workflow_manifest",
        "id": "demo/read", "name":"Read", "version":"1.0.0",
        "system":"demo", "capability":"demo.read",
        "runtime": {"actor":"supervisor"}, "side_effects":[{"class":"read_only"}],
        "steps":[{"id":"view", "timeout_ms": timeout_ms, "action":{
            "kind":"wait", "options":options, "side_effects":["read_only"]
        }}],
        "result":{"output_selector":{"step_id":"view"}}
    })
}

fn probe_response(state: &str, token: &str) -> Result<Value, TransportError> {
    Ok(json!({"success":true, "result":{
        "state":state, "document_token":token, "href":"https://fixture.test/"
    }}))
}

#[test]
fn reject_invalid_wait_before_dispatch() {
    for options in [
        json!({"dwell":{"min_ms":15,"typical_ms":30,"max_ms":25}}),
        json!({"dwell":{"min_ms":21,"typical_ms":20,"max_ms":25}}),
        json!({"dwell":{"min_ms":-1,"typical_ms":20,"max_ms":25}}),
        json!({"dwell":null}),
        json!({"cooldown_ms":1.5}),
        json!({"readiness":{"result_selector":".stale"}}),
        json!({"dwell_ms":20}),
    ] {
        let error =
            load_workflow_value_for_run(wait_manifest(options, 1000), &HashMap::new()).unwrap_err();
        assert!(
            error.to_string().contains("invalid wait step view"),
            "{error}"
        );
    }
}

#[tokio::test]
async fn stale_to_fresh_or_empty() {
    let manifest = wait_manifest(
        json!({"readiness":{
            "context_selector":"#results","context_attribute":"data-query",
            "context_value":"new","result_selector":".row","empty_selector":".empty"
        }}),
        500,
    );
    for state in ["ready", "empty", "partial", "blocked", "unknown"] {
        let workflow = load_workflow_value_for_run(manifest.clone(), &HashMap::new()).unwrap();
        let transport = MockTransport::new(
            Some("s"),
            vec![
                probe_response("pending", "one"),
                probe_response(state, "one"),
            ],
        );
        let result = execute_workflow(
            &transport,
            &RecordingSink::default(),
            workflow,
            test_opts(SnapshotMode::None),
        )
        .await;
        match state {
            "ready" | "empty" => {
                assert_eq!(result.status, RunStatus::Succeeded);
                let trace = result.output.unwrap();
                assert_eq!(trace["readiness"], state);
                assert_eq!(trace["dwell_ms"], 0);
            }
            "blocked" => assert_eq!(result.error.unwrap().code, "readiness_blocked"),
            "partial" => assert_eq!(result.error.unwrap().code, "readiness_partial"),
            _ => assert_eq!(result.error.unwrap().code, "readiness_probe_failed"),
        }
        assert_eq!(transport.execute_count(), 2);
    }
    let mut short = manifest;
    short["steps"][0]["timeout_ms"] = json!(20);
    let workflow = load_workflow_value_for_run(short, &HashMap::new()).unwrap();
    let transport = MockTransport::new(Some("s"), vec![probe_response("pending", "one")]);
    let result = execute_workflow(
        &transport,
        &RecordingSink::default(),
        workflow,
        test_opts(SnapshotMode::None),
    )
    .await;
    assert_eq!(result.status, RunStatus::TimedOut);
    assert_eq!(result.error.unwrap().code, "readiness_timeout");
    assert_eq!(transport.execute_count(), 1);
}

struct DwellClock {
    now: Arc<std::sync::atomic::AtomicU64>,
    sample: f64,
    samples: std::sync::atomic::AtomicUsize,
    delay: u64,
}

impl DwellClock {
    fn new(sample: f64, delay: u64) -> Self {
        Self {
            now: Default::default(),
            sample,
            samples: Default::default(),
            delay,
        }
    }
}

impl Timer for DwellClock {
    fn now_ms(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }
    fn sleep(&self, duration: Duration) -> timer::SleepFuture {
        let now = self.now.clone();
        let elapsed = duration.as_millis() as u64 + self.delay;
        Box::pin(async move {
            now.fetch_add(elapsed, Ordering::SeqCst);
        })
    }
    fn dwell_sample(&self) -> f64 {
        self.samples.fetch_add(1, Ordering::SeqCst);
        self.sample
    }
}

#[tokio::test]
async fn worker_dwell_inactive_tab() {
    for (sample, expected) in [(0.0, 15000), (0.5, 20000), (1.0, 25000)] {
        let timer = DwellClock::new(sample, 250);
        let transport = MockTransport::new(
            Some("s"),
            (0..5)
                .map(|n| probe_response(if n == 0 { "pending" } else { "ready" }, "one"))
                .collect(),
        );
        let guard = timing::Guard {
            timer: &timer,
            transport: &transport,
            run_deadline: None,
        };
        let step: WorkflowStep = serde_json::from_value(
            wait_manifest(
                json!({
                    "readiness":{"context_selector":"#results","context_attribute":"data-query",
                        "context_value":"new","result_selector":".row"},
                    "dwell":{"min_ms":15000,"typical_ms":20000,"max_ms":25000},
                    "observation_ms":450,"cooldown_ms":3000
                }),
                1000,
            )["steps"][0]
                .clone(),
        )
        .unwrap();
        let trace = guard
            .wait(
                timing::Wait::parse(&step).unwrap(),
                json!({"step":manifest_step_to_executor_step(&step)}),
                1000,
            )
            .await
            .unwrap();
        assert_eq!(timer.samples.load(Ordering::SeqCst), 1);
        assert_eq!(trace["readiness_ms"], 350);
        assert_eq!(trace["selected_dwell_ms"], expected);
        assert_eq!(trace["dwell_ms"], expected + 250);
        assert_eq!(trace["dwell_overshoot_ms"], 250);
        assert_eq!(trace["observation_ms"], 700);
        assert_eq!(trace["cooldown_ms"], 3250);
        assert_eq!(transport.execute_count(), 5);
    }
}

#[tokio::test]
async fn worker_loss_ends_attempt() {
    // Drop during dwell, as on worker termination. There is no checkpoint:
    // a new authorized invocation must begin with its own first probe.
    let manifest = wait_manifest(
        json!({
            "dwell":{"min_ms":100,"typical_ms":100,"max_ms":100}
        }),
        1000,
    );
    let transport = MockTransport::new(
        Some("s"),
        vec![
            probe_response("ready", "first"),
            probe_response("ready", "second"),
            probe_response("ready", "changed"),
        ],
    );
    let sink = RecordingSink::default();
    let load = || load_workflow_value_for_run(manifest.clone(), &HashMap::new()).unwrap();
    {
        let mut run = std::pin::pin!(execute_workflow(
            &transport,
            &sink,
            load(),
            test_opts(SnapshotMode::None)
        ));
        assert!(futures_util::poll!(run.as_mut()).is_pending());
    }
    assert_eq!(transport.execute_count(), 1);
    let mut expired = test_opts(SnapshotMode::None);
    expired.deadline = Some(Duration::ZERO);
    let denied = execute_workflow(&transport, &sink, load(), expired).await;
    assert_eq!(denied.status, RunStatus::TimedOut);
    assert_eq!(transport.execute_count(), 1);
    let restarted =
        execute_workflow(&transport, &sink, load(), test_opts(SnapshotMode::None)).await;
    assert_eq!(restarted.error.unwrap().code, "document_changed");
    assert_eq!(transport.execute_count(), 3);
    assert!(transport
        .all_call_params("browser.execute_step")
        .iter()
        .all(|p| p["step"]["type"] == "probe_readiness"));
}

// Drive the run future explicitly to model a suspended worker. Every timer,
// including cancellation and the outer deadline, observes the same late wake.
#[derive(Default)]
struct ManualTimer(Arc<std::sync::atomic::AtomicU64>);

impl Timer for ManualTimer {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
    fn sleep(&self, duration: Duration) -> timer::SleepFuture {
        let now = self.0.clone();
        let due = self.now_ms() + duration.as_millis() as u64;
        Box::pin(std::future::poll_fn(move |_| {
            if now.load(Ordering::SeqCst) >= due {
                std::task::Poll::Ready(())
            } else {
                std::task::Poll::Pending
            }
        }))
    }
}

#[tokio::test]
async fn late_dwell_recorded_not_failed() {
    for (budget, wake) in [(500, 600), (2000, 350), (2000, 600)] {
        let clock = ManualTimer::default();
        let mut opts = test_opts(SnapshotMode::None);
        opts.deadline = Some(Duration::from_millis(budget));
        let mut workflow = single_manifest_step("write_once", true);
        let wait = wait_manifest(
            json!({
                "dwell":{"min_ms":100,"typical_ms":100,"max_ms":100},
                "cooldown_ms":200
            }),
            1000,
        );
        workflow.steps.extend(
            load_workflow_value_for_run(wait, &HashMap::new())
                .unwrap()
                .steps,
        );
        workflow.steps.push(manifest_step(
            "next_action",
            WorkflowActionKind::GetCurrentUrl,
            json!({}),
            &[],
        ));
        let transport = MockTransport::new(
            Some("s"),
            vec![
                Ok(json!({"success":true})),
                probe_response("ready", "one"),
                probe_response("ready", "one"),
                probe_response("ready", "one"),
                Ok(json!({"success":true})),
            ],
        );
        let sink = RecordingSink::default();
        let mut run = std::pin::pin!(crate::execute_workflow(
            &transport, &sink, &clock, workflow, opts
        ));
        assert!(futures_util::poll!(run.as_mut()).is_pending());
        assert_eq!(transport.execute_count(), 2);
        clock.0.store(wake, Ordering::SeqCst);
        if budget == 500 {
            let std::task::Poll::Ready(result) = futures_util::poll!(run.as_mut()) else {
                panic!("late deadline did not end run")
            };
            assert_eq!(result.status, RunStatus::TimedOut);
            assert_eq!(transport.execute_count(), 2);
        } else {
            assert!(futures_util::poll!(run.as_mut()).is_pending());
            clock.0.store(wake + 199, Ordering::SeqCst);
            assert!(futures_util::poll!(run.as_mut()).is_pending());
            assert_eq!(transport.execute_count(), 3);
            clock.0.store(wake + 200, Ordering::SeqCst);
            let std::task::Poll::Ready(result) = futures_util::poll!(run.as_mut()) else {
                panic!("cooldown did not finish")
            };
            assert_eq!(result.status, RunStatus::Succeeded);
            let events = sink.step_events.lock().unwrap();
            let wait = events
                .iter()
                .find(|event| event["response"]["result"]["selected_dwell_ms"] == 100)
                .unwrap();
            assert_eq!(wait["response"]["result"]["dwell_overshoot_ms"], wake - 100);
            assert_eq!(wait["response"]["result"]["cooldown_ms"], 200);
            let calls = transport.all_call_params("browser.execute_step");
            let actions = calls
                .iter()
                .map(|p| p["step"]["type"].as_str().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(
                actions,
                [
                    "execute_javascript",
                    "probe_readiness",
                    "probe_readiness",
                    "probe_readiness",
                    "get_current_url"
                ]
            );
        }
    }
}
