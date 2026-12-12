//! The browser entry point: one call that runs a manifest against a JS step function.
//!
//! ```js
//! const result = await runWorkflow(manifest, params, options, step, onEvent);
//! // step(method, params, timeoutMs) -> Promise<response>   ("browser.session_open", ...)
//! // onEvent({ type: "step_start", ... })                    (progress, never awaited)
//! // options: { runId, workflowHash, deadlineMs, snapshotMode, stepRpcGraceMs, source,
//! //            isCancelled: () => boolean }
//! ```
//!
//! The run loop is the same code the CLI and supervisor run; only the transport (a JS
//! function), the sink (a JS callback) and the timer (`setTimeout`) differ. The step watchdog
//! the native transports apply to every call is applied here with the same timer, so a step
//! that outlives its budget ends the run the same way on both targets.

use crate::timer::{self, JsTimer};
use crate::{
    execute_workflow, load_manifest_value, RunEventSink, RunOptions, SessionSpec, SnapshotMode,
    StepOverrides, StepTransport, TransportError, DEFAULT_STEP_RPC_GRACE_MS,
};
use anyhow::anyhow;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen(js_name = runWorkflow)]
pub async fn run_workflow(
    manifest: JsValue,
    params: JsValue,
    options: JsValue,
    step: js_sys::Function,
    on_event: js_sys::Function,
) -> Result<JsValue, JsValue> {
    let manifest = to_json(&manifest).map_err(js_error)?;
    let params = string_params(&to_json(&params).map_err(js_error)?);
    let options_json = to_json(&options).unwrap_or(Value::Null);
    let source = options_json
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("<extension>")
        .to_string();
    let workflow = load_manifest_value(manifest, &params, &source).map_err(js_error)?;
    let is_cancelled = js_sys::Reflect::get(&options, &JsValue::from_str("isCancelled"))
        .ok()
        .and_then(|value| value.dyn_into::<js_sys::Function>().ok());

    let session = &options_json["session"];
    let session_string = |field: &str| session.get(field).and_then(Value::as_str).map(str::to_string);
    let session_metadata = json!({
        "account": session_string("account"),
        "site": session_string("site"),
    });
    let opts = RunOptions {
        run_id: options_json
            .get("runId")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("ext-{}", js_sys::Date::now() as u64)),
        workflow_hash: options_json
            .get("workflowHash")
            .and_then(Value::as_str)
            .map(str::to_string),
        params,
        deadline: options_json
            .get("deadlineMs")
            .and_then(Value::as_u64)
            .map(Duration::from_millis),
        session: SessionSpec {
            origin: session_string("origin"),
            job_id: session_string("jobId"),
            retain_tab_on_close: session["retainTabOnClose"].as_bool().unwrap_or(false),
            ..SessionSpec::default()
        },
        snapshot_mode: match options_json.get("snapshotMode").and_then(Value::as_str) {
            Some("after_step") => SnapshotMode::AfterStep,
            Some("on_error") => SnapshotMode::OnError,
            _ => SnapshotMode::None,
        },
        workflow_path: source,
        screenshots: options_json
            .get("screenshots")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        step_rpc_grace_ms: options_json
            .get("stepRpcGraceMs")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_STEP_RPC_GRACE_MS),
        step_overrides: StepOverrides::default(),
    };
    let transport = JsTransport {
        step,
        is_cancelled,
        session_metadata,
    };
    let sink = JsSink { on_event };
    let result = execute_workflow(&transport, &sink, &JsTimer, workflow, opts).await;
    let text = serde_json::to_string(&result).map_err(|err| js_error(anyhow!(err)))?;
    js_sys::JSON::parse(&text)
}

struct JsTransport {
    step: js_sys::Function,
    is_cancelled: Option<js_sys::Function>,
    session_metadata: Value,
}

// wasm32-unknown-unknown runs on one thread: the JS handles never cross threads.
unsafe impl Send for JsTransport {}
unsafe impl Sync for JsTransport {}

impl JsTransport {
    async fn call_js(
        &self,
        method: &str,
        params: &Value,
        timeout_ms: u64,
    ) -> Result<Value, String> {
        let mut payload = params.clone();
        if method == "browser.session_open" {
            for key in ["account", "site"] {
                if let Some(value) = self.session_metadata[key].as_str() {
                    payload[key] = Value::String(value.to_string());
                }
            }
        }
        let params = js_sys::JSON::parse(&payload.to_string()).map_err(js_message)?;
        let returned = self
            .step
            .call3(
                &JsValue::NULL,
                &JsValue::from_str(method),
                &params,
                &JsValue::from_f64(timeout_ms as f64),
            )
            .map_err(js_message)?;
        let resolved = JsFuture::from(js_sys::Promise::resolve(&returned))
            .await
            .map_err(js_message)?;
        to_json(&resolved).map_err(|err| err.to_string())
    }
}

#[async_trait::async_trait(?Send)]
impl StepTransport for JsTransport {
    fn cancelled(&self) -> bool {
        self.is_cancelled
            .as_ref()
            .is_some_and(|check| match check.call0(&JsValue::NULL) {
                Ok(value) => value.as_bool() != Some(false),
                Err(_) => true,
            })
    }

    async fn call(
        &self,
        method: &str,
        params: Value,
        timeout_ms: u64,
    ) -> Result<Value, TransportError> {
        let call = self.call_js(method, &params, timeout_ms);
        let outcome = if timeout_ms == 0 {
            Some(call.await)
        } else {
            timer::timeout(&JsTimer, Duration::from_millis(timeout_ms), call).await
        };
        match outcome {
            None => Err(TransportError::Timeout),
            Some(Ok(value)) => Ok(value),
            Some(Err(message)) => Err(TransportError::Call(anyhow!(message))),
        }
    }
}

struct JsSink {
    on_event: js_sys::Function,
}

unsafe impl Send for JsSink {}
unsafe impl Sync for JsSink {}

impl JsSink {
    fn emit(&self, event: Value) {
        if let Ok(event) = js_sys::JSON::parse(&event.to_string()) {
            let _ = self.on_event.call1(&JsValue::NULL, &event);
        }
    }
}

impl RunEventSink for JsSink {
    fn on_session_open(&self, session_id: Option<&str>) {
        self.emit(json!({ "type": "session_open", "session_id": session_id }));
    }
    fn on_step_start(&self, idx: usize, total: usize, step_id: &str, step_type: &str) {
        self.emit(json!({ "type": "step_start", "index": idx, "total": total, "step_id": step_id, "step_type": step_type }));
    }
    fn on_step_response(&self, step_id: &str, step_type: &str, response: &Value) {
        self.emit(json!({ "type": "step_response", "step_id": step_id, "step_type": step_type, "response": response }));
    }
    fn on_snapshot(&self, dom_hash: Option<&str>) {
        self.emit(json!({ "type": "snapshot", "dom_hash": dom_hash }));
    }
    fn on_screenshot(&self, step_id: &str, format: &str, bytes: &[u8]) -> anyhow::Result<String> {
        // The caller stores the bytes and answers with the reference the result lists.
        let event = js_sys::JSON::parse(
            &json!({ "type": "screenshot", "step_id": step_id, "format": format }).to_string(),
        )
        .map_err(|err| anyhow!(js_message(err)))?;
        js_sys::Reflect::set(
            &event,
            &JsValue::from_str("bytes"),
            &js_sys::Uint8Array::from(bytes),
        )
        .map_err(|err| anyhow!(js_message(err)))?;
        let reply = self
            .on_event
            .call1(&JsValue::NULL, &event)
            .map_err(|err| anyhow!(js_message(err)))?;
        reply
            .as_string()
            .ok_or_else(|| anyhow!("screenshot step {step_id}: this caller keeps no screenshots"))
    }
    fn on_session_close(&self) {
        self.emit(json!({ "type": "session_close" }));
    }
    fn on_stop(&self, step_id: &str, step_type: &str, reason: &str) {
        self.emit(
            json!({ "type": "stop", "step_id": step_id, "step_type": step_type, "reason": reason }),
        );
    }
    fn on_result(&self, run_result: &Value) {
        self.emit(json!({ "type": "result", "run_result": run_result }));
    }
}

fn to_json(value: &JsValue) -> anyhow::Result<Value> {
    if value.is_undefined() || value.is_null() {
        return Ok(Value::Null);
    }
    let text = js_sys::JSON::stringify(value)
        .map_err(|err| anyhow!(js_message(err)))?
        .as_string()
        .unwrap_or_default();
    Ok(serde_json::from_str(&text)?)
}

/// Params arrive as a JSON object; the loader takes the CLI's `name=value` strings.
fn string_params(value: &Value) -> HashMap<String, String> {
    value
        .as_object()
        .map(|map| {
            map.iter()
                .map(|(key, value)| {
                    let text = match value {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    };
                    (key.clone(), text)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn js_message(value: JsValue) -> String {
    value
        .dyn_ref::<js_sys::Error>()
        .map(|err| String::from(err.message()))
        .or_else(|| value.as_string())
        .unwrap_or_else(|| format!("{value:?}"))
}

fn js_error(err: anyhow::Error) -> JsValue {
    js_sys::Error::new(&format!("{err:#}")).into()
}
