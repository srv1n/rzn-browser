use rzn_contracts::workflow::*;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

#[test]
fn manifest_roundtrips_and_validates_side_effects() {
    let manifest = fixture_manifest();

    let raw = serde_json::to_string(&manifest).expect("serialize manifest");
    let back: WorkflowManifest = serde_json::from_str(&raw).expect("deserialize manifest");

    assert_eq!(manifest, back);
    back.validate().expect("manifest validates");
}

#[test]
fn manifest_rejects_unknown_fields() {
    let mut value = serde_json::to_value(fixture_manifest()).expect("manifest json");
    value["unknown_field"] = json!(true);

    let err = validate_manifest_value(&value).expect_err("unknown fields fail");
    assert!(
        err[0].message.contains("unknown field"),
        "unexpected error: {err:?}"
    );
}

#[test]
fn manifest_rejects_undeclared_step_side_effects() {
    let mut manifest = fixture_manifest();
    manifest.steps[0]
        .action
        .side_effects
        .push(SideEffectClass::ExternalWrite);

    let errors = manifest
        .validate()
        .expect_err("undeclared side effect fails");
    assert!(errors.iter().any(|error| {
        error.field == "steps[0].action.side_effects" && error.message.contains("external_write")
    }));
}

#[test]
fn manifest_rejects_zero_retry_attempts() {
    let mut manifest = fixture_manifest();
    manifest.steps[0].retry.max_attempts = 0;

    let errors = manifest.validate().expect_err("zero total attempts fails");

    assert!(errors.iter().any(|error| {
        error.field == "steps[0].retry.max_attempts"
            && error
                .message
                .contains("total attempts including the initial try")
    }));
}

#[test]
fn capture_responses_needs_a_url_pattern_or_stop() {
    let mut manifest = fixture_manifest();
    manifest.steps[0].action = WorkflowAction::new(WorkflowActionKind::CaptureResponses);
    let errors = manifest.validate().expect_err("missing url_pattern fails");
    assert!(errors
        .iter()
        .any(|error| error.field == "steps[0].action.inputs.url_pattern"));

    let inputs = &mut manifest.steps[0].action.inputs;
    inputs.insert("url_pattern".into(), json!("/graphql/[^/]+/UserTweets"));
    inputs.insert("methods".into(), json!("GET"));
    let errors = manifest.validate().expect_err("methods must be an array");
    assert!(errors
        .iter()
        .any(|error| error.field == "steps[0].action.inputs.methods"));

    let inputs = &mut manifest.steps[0].action.inputs;
    inputs.insert("methods".into(), json!(["GET"]));
    manifest
        .validate()
        .expect("a pattern with string filters validates");

    let mut stop = Map::new();
    stop.insert("stop".into(), Value::Bool(true));
    manifest.steps[0].action.inputs = stop;
    manifest.validate().expect("stop needs no pattern");
}

#[test]
fn retry_policy_max_attempts_is_total_attempts() {
    let retry = RetryPolicy {
        max_attempts: 3,
        backoff_ms: Some(250),
    };

    assert_eq!(retry.retry_budget(), 2);
}

#[test]
fn side_effect_classes_include_external_read_and_network_access() {
    assert_eq!(
        serde_json::to_value(SideEffectClass::ExternalRead).expect("serialize"),
        json!("external_read")
    );
    assert_eq!(
        serde_json::to_value(SideEffectClass::NetworkAccess).expect("serialize"),
        json!("network_access")
    );
}

#[test]
fn registered_engine_action_kinds_roundtrip() {
    let action_kinds = [
        "apply_filter_by_text",
        "assert_selector_state",
        "assert_text_in_element",
        "assert_url_matches",
        "capture_responses",
        "capture_ui_bundle",
        "clear_cookies",
        "clear_enhanced_caches",
        "clear_local_storage",
        "click",
        "click_element",
        "close_current_tab",
        "configure_captcha_solver",
        "date_set_range",
        "dbl_click_element",
        "detect_popups",
        "dismiss_popups",
        "download",
        "download_file",
        "download_images",
        "drag_and_drop",
        "eval_isolated_world",
        "eval_main_world",
        "execute_extraction_plan",
        "execute_javascript",
        "extract",
        "extract_page_assets",
        "extract_structured_data",
        "fill_and_submit",
        "fill_input_field",
        "get_cookies",
        "get_current_url",
        "get_element_attribute",
        "get_element_count",
        "get_element_text",
        "get_element_value",
        "get_local_storage_item",
        "get_page_source",
        "get_performance_stats",
        "handle_captcha",
        "hover_element",
        "infinite_scroll",
        "inspect_click_surface",
        "inspect_element",
        "navigate",
        "navigate_to_url",
        "observe",
        "open_new_tab",
        "press_key",
        "press_special_key",
        "read_field_value",
        "request_user_intervention",
        "same_origin_request",
        "scroll",
        "scroll_element_into_view",
        "scroll_window_to",
        "select_option",
        "select_option_in_dropdown",
        "select_result",
        "semantic_action",
        "set_cookie",
        "set_local_storage_item",
        "simulate_human_behavior",
        "submit_input",
        "submit_text_query",
        "switch_to_tab",
        "take_screenshot",
        "type_text",
        "upload_file",
        "verify_ui_change",
        "wait",
        "wait_for_auth",
        "wait_for_element",
        "wait_for_navigation",
        "wait_for_network_idle",
        "wait_for_no_popups",
        "wait_for_timeout",
        "wait_for_totp",
        "wait_for_verification",
    ];

    for kind in action_kinds {
        let decoded: WorkflowActionKind =
            serde_json::from_value(json!(kind)).unwrap_or_else(|error| panic!("{kind}: {error}"));
        assert_eq!(decoded.engine_step_type(), Some(kind), "{kind}");
    }
}

#[test]
fn params_apply_defaults_coerce_and_reject_unknowns() {
    let manifest = fixture_manifest();
    let params = manifest
        .normalize_params(&json!({
            "query": 42,
            "limit": "5",
            "dry_run": "yes"
        }))
        .expect("params normalize");

    assert_eq!(params.get("query"), Some(&json!("42")));
    assert_eq!(params.get("limit"), Some(&json!(5)));
    assert_eq!(params.get("dry_run"), Some(&json!(true)));
    assert_eq!(params.get("locale"), Some(&json!("en-US")));

    let errors = manifest
        .normalize_params(&json!({
            "query": "rust",
            "unknown": true
        }))
        .expect_err("unknown param fails");
    assert_eq!(errors[0].field, "unknown");
}

#[test]
fn run_request_validates_against_manifest_identity_and_params() {
    let manifest = fixture_manifest();
    let mut params = Map::new();
    params.insert("query".to_string(), json!("rust"));
    params.insert("limit".to_string(), json!(3));

    let envelope = RunRequest {
        version: RUN_REQUEST_CONTRACT.to_string(),
        run_id: "run_123".to_string(),
        workflow_id: manifest.id.clone(),
        workflow_version: manifest.version.clone(),
        system: manifest.system.clone(),
        capability: manifest.capability.clone(),
        actor_id: Some("actor_1".to_string()),
        trace_id: Some("trace_1".to_string()),
        deadline_ms: Some(1_710_000_000_000),
        params,
        policy: RunPolicy {
            allow_side_effects: vec![SideEffectClass::BrowserState],
            dry_run: false,
        },
    };

    envelope
        .validate_for_manifest(&manifest)
        .expect("envelope validates");

    let mut wrong = envelope.clone();
    wrong.system = "other".to_string();
    let errors = wrong
        .validate_for_manifest(&manifest)
        .expect_err("system mismatch fails");
    assert!(errors.iter().any(|error| error.field == "system"));
}

fn fixture_manifest() -> WorkflowManifest {
    let mut properties = BTreeMap::new();
    properties.insert(
        "query".to_string(),
        ParamDef {
            kind: ParamKind::String,
            required: true,
            sensitive: false,
            description: Some("Search query".to_string()),
            default: None,
            enum_values: Vec::new(),
            min: None,
            max: None,
            min_length: Some(1),
            max_length: Some(200),
        },
    );
    properties.insert(
        "limit".to_string(),
        ParamDef {
            kind: ParamKind::Integer,
            required: false,
            sensitive: false,
            description: None,
            default: Some(json!(10)),
            enum_values: Vec::new(),
            min: Some(1),
            max: Some(20),
            min_length: None,
            max_length: None,
        },
    );
    properties.insert(
        "dry_run".to_string(),
        ParamDef {
            kind: ParamKind::Boolean,
            required: false,
            sensitive: false,
            description: None,
            default: Some(json!(false)),
            enum_values: Vec::new(),
            min: None,
            max: None,
            min_length: None,
            max_length: None,
        },
    );
    properties.insert(
        "locale".to_string(),
        ParamDef {
            kind: ParamKind::String,
            required: false,
            sensitive: false,
            description: None,
            default: Some(json!("en-US")),
            enum_values: vec![json!("en-US"), json!("fr-FR")],
            min: None,
            max: None,
            min_length: None,
            max_length: None,
        },
    );

    WorkflowManifest {
        schema_version: WORKFLOW_CONTRACT.to_string(),
        id: "google.search".to_string(),
        name: "Google Search".to_string(),
        version: "2.0.0".to_string(),
        system: "google".to_string(),
        capability: "search".to_string(),
        summary: Some("Search Google and return structured results.".to_string()),
        description: None,
        params: ParamSchema {
            properties,
            additional_params: false,
        },
        side_effects: vec![SideEffectDeclaration {
            class: SideEffectClass::BrowserState,
            idempotency: IdempotencyPolicy::SafeRetry,
            confirmation_required: false,
            scopes: vec!["tab".to_string()],
        }],
        runtime: RuntimeRequirements::default(),
        steps: vec![WorkflowStep {
            id: "open_search".to_string(),
            name: Some("Open search URL".to_string()),
            action: WorkflowAction {
                kind: WorkflowActionKind::Navigate,
                custom_kind: None,
                target: None,
                inputs: Map::from_iter([(
                    "url".to_string(),
                    Value::String("https://www.google.com/search?q={query}".to_string()),
                )]),
                options: Map::new(),
                side_effects: vec![SideEffectClass::BrowserState],
            },
            timeout_ms: Some(10_000),
            retry: RetryPolicy::default(),
            continue_on_error: false,
        }],
        result: ResultContract {
            contract: Some(OutputContract::None),
            output_schema: Some(json!({"type": "array"})),
            output_selector: Some(OutputSelector {
                step_id: "open_search".to_string(),
                path: Some("$.results".to_string()),
            }),
            artifact_policy: ArtifactPolicy {
                max_inline_bytes: Some(16_384),
                prefer_downloads: false,
            },
            include_debug: false,
        },
        help: Some(HelpBlock {
            summary: "Run a Google search.".to_string(),
            parameters: BTreeMap::from([("query".to_string(), "Search query.".to_string())]),
            examples: vec![json!({"query": "rust"})],
            returns: vec!["Structured search results.".to_string()],
            notes: Vec::new(),
        }),
        metadata: None,
    }
}

#[test]
fn result_contract_accepts_only_known_values_and_needs_a_selector() {
    let mut value = serde_json::to_value(fixture_manifest()).expect("manifest json");
    for (raw, expected) in [
        ("rzn.item/v2", OutputContract::ItemV2),
        ("rzn.items/v2", OutputContract::ItemsV2),
        ("none", OutputContract::None),
    ] {
        value["result"]["contract"] = json!(raw);
        let manifest = validate_manifest_value(&value).expect("known contract validates");
        assert_eq!(manifest.result.contract, Some(expected));
    }

    value["result"]["contract"] = json!("rzn.item/v1");
    assert!(validate_manifest_value(&value).is_err());

    value["result"]["contract"] = json!("rzn.items/v2");
    value["result"]
        .as_object_mut()
        .expect("result object")
        .remove("output_selector");
    let issues = validate_manifest_value(&value).expect_err("item contract needs a selector");
    assert!(issues
        .iter()
        .any(|issue| issue.field == "result.output_selector"));
}

/// BAC-T-0004 A2: a result post of a stopped listing reaches the fleet receiver with its partial
/// outcome, next to the failure the retry table reads.
#[test]
fn a_fleet_result_keeps_the_typed_page_of_a_stopped_listing() {
    use rzn_contracts::fleet::FleetResultPost;
    use rzn_contracts::listing::{check_page, PageWalk, StopReason};

    for (stop, error, class) in [
        ("auth", json!(null), "auth_wall"),
        ("challenge", json!(null), "site_challenge"),
        (
            "error",
            json!({"class": "rate_limited", "retry_after_s": 90}),
            "unknown",
        ),
    ] {
        let page = json!({"type": "rzn.items/v2", "items": [], "listing": "feed",
            "next_cursor": null, "stop_reason": stop, "error": error,
            "account": {"context": "public"}});
        let body = json!({
            "job_id": "job_1", "status": "failed", "error": stop,
            "started_at_ms": 1, "finished_at_ms": 2,
            "run_result": {"version": RUN_RESULT_CONTRACT, "run_id": "fleet-job_1",
                "workflow_id": "reddit/listing", "status": "failed", "output": page,
                "failure_summary": {"error_class": class, "fingerprint": "f", "message": "m"}}
        });
        let received: FleetResultPost =
            serde_json::from_str(&body.to_string()).expect("the receiver reads the post");
        let output = received.run_result.output.expect("output");
        assert_eq!(output, page);
        assert_eq!(check_page(&output).map(StopReason::as_str), Ok(stop));
        assert_eq!(
            PageWalk::default().accept(&output).map(StopReason::as_str),
            Ok(stop)
        );
    }
}
