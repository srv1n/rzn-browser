//! Scope the extension's in-memory queue to the worker that accepted each job.
//! A native-port reconnect changes bridge ID, but not the worker or its queue.
use super::*;
use crate::demo_job;

const ROUTE_LIMIT: usize = 128;
const RECONNECT_MS: u64 = 120_000;

type JobKey = (String, String); // authenticated requester, job ID
type Slot = Arc<Mutex<Option<Route>>>;

#[derive(Default)]
pub(super) struct Routes(Mutex<HashMap<JobKey, Slot>>);

#[derive(PartialEq, Eq)]
struct Owner {
    instance: String,
    origin: String,
    worker: String,
}

impl Owner {
    fn from_bridge(bridge: &NativeHostBridge) -> Option<Self> {
        let metadata = &bridge.metadata;
        if metadata.identity_match == Some(false) {
            return None;
        }
        Some(Self {
            instance: metadata.browser_instance_id.clone()?,
            origin: metadata.caller_origin.clone()?,
            worker: metadata.extension_worker_boot_id.clone()?,
        })
    }
}

struct Route {
    owner: Owner,
    forget_at: u64,
}

impl SupervisorState {
    async fn demo_bridge(&self, route: Option<&Route>) -> Result<Option<NativeHostBridge>> {
        // Hello carries only the launch origin. Probe newly connected hosts now
        // instead of waiting for the supervisor's periodic identity ping.
        let unknown: Vec<_> = {
            let bridges = self.native_bridges.lock().await;
            let known = route.is_some_and(|route| {
                bridges
                    .values()
                    .any(|b| Owner::from_bridge(b).as_ref() == Some(&route.owner))
            });
            bridges
                .values()
                .filter(|b| !known && b.metadata.browser_instance_id.is_none())
                .map(|b| BridgeTarget::BridgeId(b.id.clone()))
                .collect()
        };
        futures_util::future::join_all(unknown.into_iter().map(|target| {
            self.probe_native_bridge_target(target, DEFAULT_BRIDGE_PROBE_TIMEOUT_MS)
        }))
        .await;
        let Some(route) = route else {
            return Ok(Some(self
                .resolve_native_bridge_target(&BridgeTarget::Default, false)
                .await?
                .context("demo job requires a connected native host")?
                .bridge));
        };
        let target = BridgeTarget::BrowserInstanceId(route.owner.instance.clone());
        let bridge = self
            .resolve_native_bridge_target(&target, false)
            .await?
            .context("demo job requires a connected native host")?
            .bridge;
        let owner = Owner::from_bridge(&bridge).context("missing browser identity")?;
        if owner.instance != route.owner.instance || owner.origin != route.owner.origin {
            bail!("demo job browser identity mismatch");
        }
        Ok((owner.worker == route.owner.worker).then_some(bridge))
    }

    pub(super) async fn dispatch_demo_job(&self, cmd: &str, payload: Value) -> Result<Value> {
        let submit = payload.get("job").is_some();
        let id = payload
            .get("job_id")
            .unwrap_or(&payload["job"]["job_id"])
            .as_str()
            .context("missing job ID")?;
        let requester = payload["requester"].as_str().context("missing pairing")?;
        let key = (requester.to_owned(), id.to_owned());
        let missing = || json!({"job_id":id,"status":"not_found"});
        let pressure = || json!({"job_id":id,"status":"backpressure"});
        let slot = {
            let mut routes = self.demo_routes.0.lock().await;
            let now = now_ms();
            routes.retain(|_, slot| {
                // A caller may already hold a slot but not yet have locked it.
                Arc::strong_count(slot) > 1
                    || slot
                        .try_lock()
                        .is_ok_and(|route| route.as_ref().is_some_and(|r| r.forget_at > now))
            });
            if let Some(slot) = routes.get(&key) {
                slot.clone()
            } else if !submit {
                return Ok(missing());
            } else if routes.len() >= ROUTE_LIMIT {
                return Ok(pressure());
            } else {
                routes.entry(key).or_default().clone()
            }
        };
        // Serialize only this job's short admission/control frames. A queued
        // job never holds a lock between polls or while the workflow runs.
        let mut route = slot.lock().await;
        if route.is_none() && !submit {
            return Ok(missing());
        }
        let Some(bridge) = self.demo_bridge(route.as_ref()).await? else {
            // The replacement worker cannot attest to the previous outcome.
            // Preserve the pin and never forward a retry, status or cancel to it.
            return Ok(json!({"job_id": id, "status": "failed",
                "error_code": "worker_interrupted", "outcome": "unknown"}));
        };
        let first = route.is_none();
        if first {
            if bridge.metadata.identity_match == Some(false) {
                bail!("demo job browser identity mismatch");
            }
            let Some(owner) = Owner::from_bridge(&bridge) else {
                return Ok(pressure());
            };
            let deadline = payload["deadline_ms"]
                .as_u64()
                .context("missing deadline")?;
            // Pin before sending: losing the reply cannot prove non-admission.
            *route = Some(Route {
                owner,
                forget_at: deadline.saturating_add(RECONNECT_MS),
            });
        }
        let reply = self
            .try_call_native_bridge_raw_inner(
                cmd,
                payload.clone(),
                None,
                Some(demo_job::TIMEOUT_MS),
                None,
                false,
                BridgeTarget::BridgeId(bridge.id),
            )
            .await?
            .context("demo job requires a connected native host")?;
        let outcome = demo_job::response(&payload, reply)?;
        if first && outcome["status"] == "backpressure" {
            *route = None;
        }
        Ok(outcome)
    }
}
