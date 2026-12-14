//! Authenticated local whole jobs. Queueing and execution belong to the extension.
//! The helper remembers only where to send controls and a bounded event replay.
use super::*;
use anyhow::ensure;
use rzn_contracts::job::{manifest_content_hash, JobEnvelope, JobMessage, JobSource};
use tokio::sync::Notify;

const HISTORY_LIMIT: usize = 128;
const RECONNECT_MS: u64 = 120_000;
const EVENT_LIMIT: usize = 64;
const FRAME_TIMEOUT: u64 = 5_000;

pub(crate) const WHOLE_JOBS_VERSION: u64 = 1;

pub(crate) struct JobVersionError {
    pub code: &'static str,
    pub message: String,
    update_extension: bool,
}

// Check the selected worker's ping, not cached queue identity or the generic
// bridge contract: both also exist on workers that predate whole jobs.
pub(crate) fn job_version_error(ready: &Value) -> Option<JobVersionError> {
    let ready = ready.get("readiness").unwrap_or(ready);
    let probe = &ready["native_host_bridge"]["probe"];
    if probe["target_match_ok"] == false
        || (probe["transport_ok"] != true && !readiness_value_ready(ready))
    {
        return None;
    }
    let result = &probe["response"]["result"];
    let version = result["whole_jobs"].as_u64();
    if version == Some(WHOLE_JOBS_VERSION) {
        return None;
    }
    let advertised = match version {
        Some(n) => n.to_string(),
        None if result["whole_jobs"].is_null() => "not advertised".into(),
        None => "invalid".into(),
    };
    let build = result["extension_build_signature"]
        .as_str()
        .unwrap_or("unknown");
    let update_extension = version.is_none_or(|n| n < WHOLE_JOBS_VERSION);
    let action = if update_extension {
        "Please update the extension, then retry."
    } else {
        "Please update rzn-browser and its native host, then retry."
    };
    Some(JobVersionError {
        code: if version.is_some() { "version_mismatch" } else { "whole_job_unsupported" },
        message: format!(
            "rzn-browser {} requires whole_jobs {WHOLE_JOBS_VERSION}; extension build {build}: whole_jobs {advertised}. {action}",
            env!("CARGO_PKG_VERSION")
        ),
        update_extension,
    })
}

enum JobBridge {
    Ready(String),
    Refused(JobVersionError),
}

#[derive(Default)]
pub(super) struct Routes(Mutex<HashMap<(String, String), Arc<Slot>>>);

#[derive(Default)]
struct Slot {
    // Commands and terminal notifications serialize route replacement and
    // finalization. Ordered progress runs on the bridge reader and takes
    // only the route lock: never hold it across a bridge round trip.
    commands: Mutex<()>,
    route: Mutex<Option<Route>>,
    changed: Notify,
}

#[derive(PartialEq, Eq)]
struct Owner {
    instance: String,
    origin: String,
    queue: Option<String>,
    worker: String,
}

impl Owner {
    // Queue metadata is filled asynchronously on worker startup. A missing
    // queue ID can only prove continuity within the same worker.
    fn matches(&self, candidate: &Self) -> bool {
        self.instance == candidate.instance
            && self.origin == candidate.origin
            && match (&self.queue, &candidate.queue) {
                (Some(a), Some(b)) => a == b,
                _ => self.worker == candidate.worker,
            }
    }

    fn read(bridge: &NativeHostBridge) -> Result<Self> {
        let meta = &bridge.metadata;
        ensure!(
            meta.identity_match != Some(false),
            "browser identity mismatch"
        );
        Ok(Self {
            instance: meta
                .browser_instance_id
                .clone()
                .context("missing browser instance")?,
            origin: meta
                .caller_origin
                .clone()
                .context("missing native launch origin")?,
            queue: meta.extension_queue_id.clone(),
            worker: meta
                .extension_worker_boot_id
                .clone()
                .context("missing extension worker")?,
        })
    }
}

struct Route {
    owner: Owner,
    bridge_id: String,
    selector: BridgeTarget,
    fingerprint: String,
    workflow: String,
    hash: String,
    params: Value,
    started: u64,
    forget_at: u64,
    status: String,
    step: u64,
    total: u64,
    cursor: u64,
    messages: VecDeque<Value>,
    terminal: bool,
}

impl Route {
    fn publish(&mut self, message: Value) {
        if self.messages.len() == EVENT_LIMIT {
            self.messages.pop_front();
        }
        self.cursor += 1;
        self.messages.push_back(message);
    }

    fn terminal_reply(&self, method: &str) -> Option<Value> {
        if !self.terminal {
            return None;
        }
        let mut reply = self.messages.back()?.clone();
        if reply["type"] != "job_error" {
            reply["type"] = json!(if method == "job.cancel" {
                "job_cancel_reply"
            } else {
                "job_status_reply"
            });
        }
        Some(reply)
    }
}

impl Routes {
    async fn slot(&self, requester: &str, id: &str, create: bool) -> Option<Arc<Slot>> {
        let mut slots = self.0.lock().await;
        let now = now_ms();
        slots.retain(|_, slot| {
            Arc::strong_count(slot) > 1
                || slot
                    .route
                    .try_lock()
                    .is_ok_and(|r| r.as_ref().is_some_and(|r| r.forget_at > now))
        });
        let key = (requester.to_owned(), id.to_owned());
        if let Some(slot) = slots.get(&key) {
            return Some(slot.clone());
        }
        (create && slots.len() < HISTORY_LIMIT).then(|| slots.entry(key).or_default().clone())
    }

    pub(super) async fn disconnected(&self, bridge_id: &str) {
        for ((_, id), slot) in self.0.lock().await.iter() {
            if let Ok(mut guard) = slot.route.try_lock() {
                if let Some(route) = guard
                    .as_mut()
                    .filter(|r| r.bridge_id == bridge_id && !r.terminal)
                {
                    route.publish(error(id, "browser_disconnected"));
                    slot.changed.notify_waiters();
                }
            }
        }
    }

    pub(super) async fn active(&self) -> Vec<Value> {
        let slots = self.0.lock().await;
        let mut jobs = Vec::new();
        for ((_, id), slot) in slots.iter() {
            let Ok(route) = slot.route.try_lock() else {
                continue;
            };
            if let Some(route) = route
                .as_ref()
                .filter(|r| !r.terminal && r.forget_at > now_ms())
            {
                jobs.push(
                    json!({"run_id":id, "workflow_id":route.workflow, "origin":"local_cli",
                    "status":route.status,"elapsed_ms":now_ms().saturating_sub(route.started),
                    "step_index":route.step, "step_total":route.total}),
                );
            }
        }
        jobs.sort_by_key(|j| {
            (
                j["status"] != "running",
                std::cmp::Reverse(j["elapsed_ms"].as_u64()),
            )
        });
        jobs
    }
}

fn error(id: &str, code: &str) -> Value {
    json!({"type":"job_error","job_id":id,"code":code,"message":code})
}

fn validate_id(id: &str) -> Result<()> {
    // RunStore uses this spelling for both the history and artifact paths.
    ensure!(
        (1..=200).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
        "invalid job ID"
    );
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Submit {
    job: JobEnvelope,
    #[serde(default)]
    browser_target: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Control {
    job_id: String,
    #[serde(default)]
    after: Option<u64>,
}

impl SupervisorState {
    fn job_requester(&self) -> Result<String> {
        let token = self
            .token
            .get()
            .filter(|t| !t.is_empty())
            .context("no authenticated desktop pairing")?;
        let digest = Sha256::new()
            .chain_update(b"rzn.desktop.whole-job.v1\0")
            .chain_update(token.as_bytes())
            .finalize();
        Ok(format!("desktop:{digest:x}"))
    }

    async fn probe_job_instances(&self) {
        // Hello has the origin but the first ping supplies the profile/worker.
        let unknown = self
            .native_bridges
            .lock()
            .await
            .values()
            .filter(|b| b.metadata.browser_instance_id.is_none())
            .map(|b| BridgeTarget::BridgeId(b.id.clone()))
            .collect::<Vec<_>>();
        futures_util::future::join_all(unknown.into_iter().map(|target| {
            self.probe_native_bridge_target(target, DEFAULT_BRIDGE_PROBE_TIMEOUT_MS)
        }))
        .await;
    }

    pub(super) async fn check_job_version(&self, ready: &Value) -> Option<JobVersionError> {
        let issue = job_version_error(ready)?;
        let ready = ready.get("readiness").unwrap_or(ready);
        if issue.update_extension {
            if let Some(id) = ready
                .pointer("/native_host_bridge/probe/response/resolved_browser_target/bridge_id")
                .and_then(Value::as_str)
            {
                // Older workers may not recognize the update command. Never
                // wait for a reconnect or replace the diagnostic on failure.
                let _ = self
                    .try_call_native_bridge_raw_inner(
                        "check_for_update",
                        json!({}),
                        None,
                        Some(350),
                        None,
                        false,
                        BridgeTarget::BridgeId(id.to_owned()),
                    )
                    .await;
            }
        }
        Some(issue)
    }

    async fn ready_job_bridge(&self, target: &Value) -> Result<JobBridge> {
        if target.get("browser_instance_id").is_some() || target.get("preferred").is_some() {
            self.probe_job_instances().await;
        }
        let params = json!({"browser_target":target});
        let mut ready = self.ensure_ready(params.clone()).await?;
        if !readiness_value_ready(&ready)
            && ready["native_host_bridge"]["connected"] == true
            && !matches!(
                ready["diagnostic"]["cause"].as_str(),
                Some(
                    READINESS_CAUSE_STALE_EXTENSION_BUNDLE
                        | READINESS_CAUSE_BROWSER_TARGET_UNRESOLVED
                        | READINESS_CAUSE_BROWSER_TARGET_MISMATCH
                )
            )
        {
            ready = self.runtime_heal(params).await?["readiness"].take();
        }
        if let Some(issue) = self.check_job_version(&ready).await {
            return Ok(JobBridge::Refused(issue));
        }
        ensure!(readiness_value_ready(&ready), "{}", ready["error"]);
        // Use the exact port just checked; resolving a default again could
        // select another browser between readiness and admission.
        let id = ready
            .pointer("/native_host_bridge/probe/response/resolved_browser_target/bridge_id")
            .and_then(Value::as_str)
            .context("readiness missing bridge ID")?;
        Ok(JobBridge::Ready(id.to_owned()))
    }

    pub(crate) async fn dispatch_job(&self, method: &str, params: Value) -> Result<Value> {
        let requester = self.job_requester()?;
        let mut submit = None;
        let mut after = None;
        let id = if method == "job.submit" {
            ensure!(!self.control.paused(), AUTOMATION_PAUSED_MESSAGE);
            let input: Submit = serde_json::from_value(params)?;
            input.job.validate(JobSource::Local)?;
            let id = input.job.job_id.clone();
            submit = Some(input);
            id
        } else {
            ensure!(
                matches!(method, "job.cancel" | "job.events" | "job.status"),
                "invalid job operation"
            );
            let input: Control = serde_json::from_value(params)?;
            ensure!(
                input.after.is_none() || method == "job.events",
                "unexpected cursor"
            );
            after = input.after;
            input.job_id
        };
        validate_id(&id)?;
        let Some(slot) = self
            .job_routes
            .slot(&requester, &id, submit.is_some())
            .await
        else {
            return Ok(error(
                &id,
                if submit.is_some() {
                    "backpressure"
                } else {
                    "job_not_found"
                },
            ));
        };
        if method == "job.events" {
            return self.job_events(&slot, &id, after.unwrap_or(0)).await;
        }
        let _serial = slot.commands.lock().await;
        let mut route = slot.route.lock().await;
        let (cmd, payload, bridge_id) = if let Some(Submit {
            job,
            browser_target,
        }) = submit
        {
            let fingerprint = manifest_content_hash(&serde_json::to_value(&job)?);
            let tab_instance = job
                .options
                .tab_ref
                .as_deref()
                .map(parse_tab_ref)
                .transpose()
                .map_err(anyhow::Error::msg)?
                .map(|t| t.browser_instance_id);
            let mut target = browser_target.unwrap_or(Value::Null);
            if (target.is_null() || target.get("preferred").is_some()) && tab_instance.is_some() {
                target = json!({"browser_instance_id":tab_instance});
            } else if target.is_null() {
                if let Some(default) = crate::read_browser_default_target(&self.config)? {
                    target = crate::browser_target_preference(default);
                }
            }
            let selector = BridgeTarget::from_params(&target);
            ensure!(
                target.is_null() || selector != BridgeTarget::Default,
                "invalid browser target"
            );
            if let Some(existing) = route.as_ref() {
                if existing.fingerprint != fingerprint || existing.selector != selector {
                    return Ok(error(&id, "job_conflict"));
                }
                // Even if the original acknowledgement was lost, never resend
                // a possibly admitted job. Reconnect through status instead.
                return Ok(json!({"type":"job_submit_reply","job_id":id,"status":existing.status}));
            }
            ensure!(
                self.run_store.get(&id)?.is_none(),
                "job ID already in run history"
            );
            drop(route);
            let bridge = match self.ready_job_bridge(&target).await? {
                JobBridge::Ready(id) => self
                    .native_bridges
                    .lock()
                    .await
                    .get(&id)
                    .cloned()
                    .context("browser disconnected before submit")?,
                JobBridge::Refused(issue) => {
                    return Ok(json!({"type":"job_error","job_id":id,
                        "code":issue.code,"message":issue.message}));
                }
            };
            let owner = Owner::read(&bridge)?;
            ensure!(
                tab_instance.is_none_or(|instance| instance == owner.instance),
                "tab target mismatch"
            );
            ensure!(!self.control.paused(), AUTOMATION_PAUSED_MESSAGE);
            *slot.route.lock().await = Some(Route {
                owner,
                bridge_id: bridge.id.clone(),
                selector,
                fingerprint,
                workflow: job.workflow_id.clone(),
                hash: job.workflow_hash.clone(),
                params: Value::Object(job.params.clone()),
                started: now_ms(),
                forget_at: job
                    .options
                    .deadline_ms
                    .unwrap_or(u64::MAX)
                    .saturating_add(RECONNECT_MS),
                status: "queued".into(),
                step: 0,
                total: job
                    .manifest
                    .as_ref()
                    .and_then(|m| m["steps"].as_array())
                    .map_or(0, |steps| steps.len() as u64),
                cursor: 0,
                messages: VecDeque::new(),
                terminal: false,
            });
            (
                "job_submit",
                json!({"requester":requester,"job":job}),
                bridge.id,
            )
        } else {
            let Some(bound) = route.as_mut() else {
                return Ok(error(&id, "job_not_found"));
            };
            if let Some(reply) = bound.terminal_reply(method) {
                return Ok(reply);
            }
            let instance = bound.owner.instance.clone();
            drop(route);
            self.probe_job_instances().await;
            let Ok(Some(target)) = self
                .resolve_native_bridge_target(&BridgeTarget::BrowserInstanceId(instance), false)
                .await
            else {
                return Ok(error(&id, "browser_disconnected"));
            };
            let owner = Owner::read(&target.bridge)?;
            let mut guard = slot.route.lock().await;
            let bound = guard.as_mut().context("missing job route")?;
            if let Some(reply) = bound.terminal_reply(method) {
                return Ok(reply);
            }
            ensure!(
                bound.owner.origin == owner.origin,
                "browser identity mismatch"
            );
            if !bound.owner.matches(&owner) {
                let reply = json!({"type":"job_status_reply","job_id":id,"status":"interrupted"});
                self.record_terminal(bound, &id, reply)?;
                slot.changed.notify_waiters();
                return Ok(bound.terminal_reply(method).unwrap());
            }
            if owner.queue.is_some() {
                bound.owner = owner;
            }
            bound.bridge_id = target.bridge.id.clone();
            (
                if method == "job.cancel" {
                    "job_cancel"
                } else {
                    "job_status"
                },
                json!({"requester":requester,"job_id":id}),
                target.bridge.id,
            )
        };
        let raw = self
            .try_call_native_bridge_raw_inner(
                cmd,
                payload,
                None,
                Some(FRAME_TIMEOUT),
                None,
                false,
                BridgeTarget::BridgeId(bridge_id.clone()),
            )
            .await?
            .context("native host disconnected")?;
        let mut reply = if raw["error_code"] == "NATIVE_BRIDGE_QUEUE_FULL" {
            error(&id, "backpressure")
        } else if raw["error_code"] == "UNKNOWN_COMMAND" {
            error(&id, "unsupported_command")
        } else {
            ensure!(raw["success"] == true, "whole-job bridge rejected {cmd}");
            raw["result"].clone()
        };
        if reply["type"] == "job_error" && reply.get("job_id").is_none() {
            reply["job_id"] = json!(id);
        }
        ensure!(
            reply["job_id"] == id
                && (reply["type"] == format!("{cmd}_reply") || reply["type"] == "job_error"),
            "mismatched job reply"
        );
        if reply["type"] == "job_error" {
            serde_json::from_value::<JobMessage>(reply.clone())?;
            if method == "job.submit" {
                *slot.route.lock().await = None;
            }
            return Ok(reply);
        }
        self.accept_message(&slot, &bridge_id, &requester, None, reply)
            .await
    }

    pub(super) async fn receive_job_message(
        &self,
        bridge_id: &str,
        epoch: u64,
        params: &Value,
    ) -> Result<()> {
        let requester = self.job_requester()?;
        ensure!(params["requester"] == requester, "wrong job requester");
        let message = &params["message"];
        let id = message["job_id"].as_str().context("missing job ID")?;
        let slot = self
            .job_routes
            .slot(&requester, id, false)
            .await
            .context("unknown job")?;
        let owner = {
            let bridges = self.native_bridges.lock().await;
            let bridge = bridges
                .get(bridge_id)
                .filter(|b| b.epoch == epoch)
                .context("stale job bridge")?;
            Owner::read(bridge)?
        };
        let event = message["type"] == "job_event";
        ensure!(
            event
                || matches!(
                    message["type"].as_str(),
                    Some("job_status_reply" | "job_cancel_reply" | "job_error")
                ),
            "invalid job notification"
        );
        let _serial = if event {
            None
        } else {
            Some(slot.commands.lock().await)
        };
        self.accept_message(&slot, bridge_id, &requester, Some(&owner), message.clone())
            .await?;
        Ok(())
    }

    async fn accept_message(
        &self,
        slot: &Slot,
        bridge_id: &str,
        requester: &str,
        owner: Option<&Owner>,
        mut message: Value,
    ) -> Result<Value> {
        let id = message["job_id"]
            .as_str()
            .context("missing job ID")?
            .to_owned();
        let event = message["type"] == "job_event";
        if event {
            ensure!(
                serde_json::to_vec(&message)?.len() <= 8192,
                "oversize progress event"
            );
        }
        serde_json::from_value::<JobMessage>(message.clone()).context("invalid job message")?;
        // A concurrent subscription read or admission acknowledgement is
        // not backpressure. Wait for its short critical section so even the
        // first step immediately following session_open reaches the cursor.
        let mut guard = slot.route.lock().await;
        let route = guard.as_mut().context("missing job route")?;
        if let Some(owner) = owner {
            ensure!(route.owner.matches(owner), "wrong job owner");
        }
        if route.terminal {
            return Ok(if message["type"] == "job_submit_reply" {
                message
            } else {
                route
                    .terminal_reply(if message["type"] == "job_cancel_reply" {
                        "job.cancel"
                    } else {
                        "job.status"
                    })
                    .unwrap()
            });
        }
        let status = message["status"].as_str().unwrap_or("failed");
        if event {
            let progress = &message["event"];
            if status == "running" {
                route.status = "running".into();
            }
            if let Some(step) = progress["index"].as_u64() {
                route.step = step + 1;
            }
            if let Some(total) = progress["total"].as_u64() {
                route.total = total;
            }
            route.publish(message.clone());
            slot.changed.notify_waiters();
        } else if matches!(status, "queued" | "running") {
            ensure!(message.get("result").is_none(), "premature job result");
            if route.status != "running" {
                route.status = status.to_owned();
            }
        } else {
            if let Some(result) = message.get("result") {
                let run = &result["run_result"];
                ensure!(
                    run["version"] == RUN_RESULT_CONTRACT
                        && run["run_id"] == id
                        && run["workflow_id"] == route.workflow
                        && result["workflow_hash"] == route.hash,
                    "wrong job result identity"
                );
                let expected = match run["status"].as_str() {
                    Some("succeeded") => "succeeded",
                    Some("cancelled") => "cancelled",
                    Some("timed_out") => "expired",
                    _ => "failed",
                };
                ensure!(status == expected, "job result status mismatch");
                let refs = result["artifacts"]
                    .as_array()
                    .context("missing artifact list")?;
                if !refs.iter().any(|a| a["kind"] == "oversize_output") {
                    ensure!(
                        result["result_hash"] == manifest_content_hash(run),
                        "job result digest mismatch"
                    );
                }
                if !refs.is_empty() {
                    // The command guard keeps this route stable. Release the
                    // event lock so the reader can reach artifact replies
                    // even when another progress frame arrives first.
                    drop(guard);
                    if let Err(e) =
                        job_artifacts::materialize(self, bridge_id, requester, &mut message).await
                    {
                        log::warn!("job artifact retrieval failed: {e}");
                        let code = if e.to_string() == "result_too_large" {
                            "result_too_large"
                        } else {
                            "artifact_unavailable"
                        };
                        message = error(&id, code);
                    }
                    guard = slot.route.lock().await;
                }
            } else if message["type"] == "job_submit_reply" && status != "expired" {
                // Admission carries no result. The terminal notification or
                // reconnect status carries the authenticated result payload.
                return Ok(message);
            } else {
                ensure!(status != "succeeded", "successful job missing result");
            }
            let mut terminal = message.clone();
            if terminal["type"] != "job_error" {
                terminal["type"] = json!("job_status_reply");
            }
            let route = guard.as_mut().context("missing job route")?;
            self.record_terminal(route, &id, terminal)?;
            slot.changed.notify_waiters();
        }
        Ok(message)
    }

    fn record_terminal(&self, route: &mut Route, id: &str, message: Value) -> Result<()> {
        let status = message["status"].as_str().unwrap_or("failed");
        let mut result: RunResult = if let Some(result) = message.get("result") {
            if let Some(spill) = result["artifacts"]
                .as_array()
                .and_then(|items| items.iter().find(|a| a["kind"] == "oversize_output"))
            {
                // Only materialized local paths reach this branch. Preserve the
                // complete result in RunStore, never just the transport shell.
                let path = Path::new(spill["uri"].as_str().context("missing result file")?);
                ensure!(
                    path.parent() == Some(self.run_store.artifacts_dir(id).as_path()),
                    "unexpected result file location"
                );
                let full: Value = serde_json::from_slice(&std::fs::read(path)?)?;
                ensure!(
                    result["result_hash"] == manifest_content_hash(&full),
                    "result file digest mismatch"
                );
                serde_json::from_value(full)?
            } else {
                serde_json::from_value(result["run_result"].clone())?
            }
        } else {
            let run_status = match status {
                "expired" => "timed_out",
                "cancelled" => "cancelled",
                _ => "failed",
            };
            let code = message["code"].as_str().unwrap_or(status);
            serde_json::from_value(
                json!({"version":RUN_RESULT_CONTRACT,"run_id":id,"workflow_id":route.workflow,
                "status":run_status,"error":{"code":code,"message":code}}),
            )?
        };
        if result.status != RunStatus::Succeeded && result.failure_summary.is_none() {
            let failure = result.error.as_ref();
            result.failure_summary = Some(crate::workflow_health::failure_summary(
                &route.hash,
                None,
                failure.map_or(status, |e| e.code.as_str()),
                failure.map_or(status, |e| e.message.as_str()),
            ));
        }
        self.run_store.append(crate::run_store::AppendRun {
            origin: "local_cli",
            workflow_hash: Some(&route.hash),
            started_at: route.started as i64,
            ended_at: now_ms() as i64,
            params: &route.params,
            result: &result,
        })?;
        route.status = status.to_string();
        route.terminal = true;
        route.forget_at = now_ms() + RECONNECT_MS;
        route.params = Value::Null;
        route.publish(message);
        if let Err(e) = self.control.refresh_snapshot_cache(&self.run_store) {
            log::warn!("could not refresh completed job history: {e}");
        }
        Ok(())
    }

    async fn job_events(&self, slot: &Slot, id: &str, after: u64) -> Result<Value> {
        let mut heartbeat = false;
        loop {
            let changed = slot.changed.notified();
            {
                let guard = slot.route.lock().await;
                let Some(route) = guard.as_ref() else {
                    return Ok(error(id, "job_not_found"));
                };
                ensure!(after <= route.cursor, "invalid event cursor");
                if heartbeat || route.cursor > after || route.terminal {
                    let count = (route.cursor - after) as usize;
                    let skip = route.messages.len().saturating_sub(count);
                    return Ok(
                        json!({"cursor":route.cursor,"messages":route.messages.iter().skip(skip).collect::<Vec<_>>()}),
                    );
                }
            }
            heartbeat = timeout(Duration::from_secs(25), changed).await.is_err();
        }
    }

    pub(super) async fn start_local_run(
        &self,
        workflow_id: &str,
        params: Value,
        browser_target: Option<Value>,
    ) -> Result<Value> {
        ensure!(!self.control.paused(), AUTOMATION_PAUSED_MESSAGE);
        let path = self.resolve_local_workflow(workflow_id)?;
        if let Some(note) = crate::fleet_catalog::paused_note(&path) {
            tracing::warn!("{note}");
        }
        let manifest: Value = serde_json::from_slice(&std::fs::read(path)?)?;
        let id = format!("local-{}", Uuid::new_v4());
        let request = json!({"browser_target":browser_target,"job":{
            "job_id":id,"workflow_id":manifest["id"],"workflow_hash":manifest_content_hash(&manifest),
            "params":params,"manifest":manifest,
            "options":{"snapshot":"on-error","deadline_ms":now_ms()+LOCAL_RUN_DEADLINE.as_millis() as u64},
        }});
        let response = self.dispatch_job("job.submit", request).await?;
        ensure!(
            response["type"] == "job_submit_reply",
            "{}",
            response["message"]
        );
        Ok(json!({"run_id":id,"status":response["status"]}))
    }

    pub(super) async fn cancel_whole_job(&self, params: &Value) -> Result<Option<Value>> {
        let active = self.job_routes.active().await;
        if active.is_empty() {
            return Ok(None);
        }
        let id = if let Some(id) = params["run_id"].as_str() {
            if !active.iter().any(|run| run["run_id"] == id) {
                return Ok(None);
            }
            id
        } else if active.len() == 1 && self.control.active_runs().is_empty() {
            active[0]["run_id"].as_str().context("missing job ID")?
        } else {
            return Ok(Some(
                json!({"ok":false,"error":"multiple runs are in progress; specify run_id"}),
            ));
        };
        let reply = self
            .dispatch_job("job.cancel", json!({"job_id":id}))
            .await?;
        if reply["type"] == "job_error" {
            return Ok(Some(
                json!({"ok":false,"error":reply["message"],"error_code":reply["code"]}),
            ));
        }
        Ok(Some(
            json!({"ok":true,"cancel_requested":true,"run_id":id,"status":reply["status"]}),
        ))
    }

    pub(super) async fn add_job_snapshot(&self, snapshot: &mut Value) {
        let mut active = self.job_routes.active().await;
        if active.is_empty() {
            return;
        }
        let scrubber = crate::supervisor_control::DiagnosticScrubber::open(&self.paths.app_base);
        for run in &mut active {
            for key in ["run_id", "workflow_id"] {
                if let Some(text) = run[key].as_str() {
                    run[key] = json!(scrubber.text(text));
                }
            }
        }
        if let Some(run) = active.iter().find(|j| j["status"] == "running") {
            snapshot["now_running"] = run.clone();
        }
        if let Some(runs) = snapshot["active_runs"].as_array_mut() {
            runs.append(&mut active);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::tests::whole_jobs::{connect, state, submit};

    #[tokio::test]
    async fn step_start_waits_for_subscription_reader() {
        let state = state();
        let mut chrome = connect(&state, "chrome").await;
        let payload = submit(
            &state,
            "job",
            "chrome",
            json!({"bridge_id":"chrome"}),
            &mut chrome,
        )
        .await;
        let epoch = state.native_bridges.lock().await["chrome"].epoch;
        let requester = payload["requester"].as_str().unwrap();
        let slot = state
            .job_routes
            .slot(requester, "job", false)
            .await
            .unwrap();
        let params = json!({"requester":requester,"message":{
            "type":"job_event","job_id":"job","status":"running",
            "event":{"type":"step_start","index":0,"total":2,"step_id":"open","step_type":"navigate_to_url"}
        }});

        // Poll the event while a subscription holds the route, then release
        // that lock. The reader must wait instead of dropping this frame.
        let reader = slot.route.lock().await;
        let delivery = state.receive_job_message("chrome", epoch, &params);
        tokio::pin!(delivery);
        tokio::select! {
            biased;
            result = &mut delivery => panic!("event did not wait for the reader: {result:?}"),
            _ = std::future::ready(()) => {}
        }
        drop(reader);
        delivery.await.unwrap();
        let batch = state
            .dispatch("job.events", json!({"job_id":"job","after":0}))
            .await
            .unwrap();
        assert_eq!(batch["cursor"], 1);
        assert_eq!(batch["messages"][0], params["message"]);
    }

    #[tokio::test]
    async fn progress_does_not_block_artifact_reply_on_same_bridge() {
        let state = state();
        let mut chrome = connect(&state, "chrome").await;
        let payload = submit(
            &state,
            "job",
            "chrome",
            json!({"bridge_id":"chrome"}),
            &mut chrome,
        )
        .await;
        let epoch = state.native_bridges.lock().await["chrome"].epoch;
        let requester = &payload["requester"];
        let run = json!({"version":RUN_RESULT_CONTRACT,"run_id":"job","workflow_id":"example/read",
            "status":"succeeded","output":{"artifacts":{"screenshots":[{"path":"rzn-artifact:shot"}]}}});
        let artifact = json!({"id":"shot","uri":"rzn-artifact:shot","kind":"screenshot",
            "media_type":"image/png","byte_count":8,"sha256":hex::encode(Sha256::digest(b"\x89PNG\r\n\x1a\n"))});
        let terminal = json!({"requester":requester,"message":{
            "type":"job_status_reply","job_id":"job","status":"succeeded",
            "result":{"run_result":run,"artifacts":[artifact],"workflow_hash":payload["job"]["workflow_hash"],
                "result_hash":manifest_content_hash(&run)}
        }});
        let reader = async {
            let frame: Value = serde_json::from_slice(&chrome.recv().await.unwrap()).unwrap();
            assert_eq!(frame["params"]["cmd"], "job_artifact_read");
            let event = json!({"requester":requester,"message":{"type":"job_event","job_id":"job",
                "status":"running","event":{"type":"session_close"}}});
            state
                .receive_job_message("chrome", epoch, &event)
                .await
                .unwrap();
            let reply = json!({"id":frame["id"],"result":{"success":true,"result":{
                "artifact":artifact,"offset":0,"bytes_b64":"iVBORw0KGgo=","done":true
            }}});
            assert!(
                state
                    .complete_native_bridge_response("chrome", epoch, &reply)
                    .await
            );
        };
        let (result, ()) = timeout(Duration::from_secs(2), async {
            tokio::join!(
                state.receive_job_message("chrome", epoch, &terminal),
                reader
            )
        })
        .await
        .expect("reader stalled before the artifact reply");
        result.unwrap();
        let batch = state
            .dispatch("job.events", json!({"job_id":"job","after":0}))
            .await
            .unwrap();
        assert_eq!(batch["messages"][0]["event"]["type"], "session_close");
        assert_eq!(batch["messages"][1]["status"], "succeeded");
    }
}
