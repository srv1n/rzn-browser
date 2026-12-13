//! A wait owns no tab or checkpoint. Its read probes use the same session,
//! authorization and deadline as the enclosing run.
use super::{
    response_success, RunDeadlineExceeded, StepTransport, Timer, TransportError, WorkflowStep,
};
use anyhow::{anyhow, ensure, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, fmt, time::Duration};

#[derive(Debug)]
pub(super) struct WaitFailure(pub &'static str);

impl fmt::Display for WaitFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for WaitFailure {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Dwell {
    min_ms: u32,
    typical_ms: u32,
    max_ms: u32,
}

impl Dwell {
    fn sample(&self, clock: &dyn Timer) -> u64 {
        if self.min_ms == self.max_ms {
            return self.min_ms.into();
        }
        // Piecewise linear quantile: 0, 0.5 and 1 select min, typical and max.
        let u = clock.dwell_sample().clamp(0.0, 1.0);
        let (a, b, t) = if u < 0.5 {
            (self.min_ms, self.typical_ms, 2.0 * u)
        } else {
            (self.typical_ms, self.max_ms, 2.0 * u - 1.0)
        };
        u64::from(a) + (f64::from(b - a) * t).round() as u64
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Readiness {
    result_selector: String,
    context_selector: String,
    context_attribute: String,
    context_value: String,
    empty_selector: Option<String>,
    blocked_selector: Option<String>,
    partial_selector: Option<String>,
    loading_selector: Option<String>,
    route_path: Option<String>,
    route_query: Option<HashMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Wait {
    readiness: Option<Readiness>,
    dwell: Option<Dwell>,
    #[serde(default)]
    observation_ms: u32,
    #[serde(default)]
    cooldown_ms: u32,
}

impl Wait {
    pub(super) fn parse(step: &WorkflowStep) -> Result<Self> {
        let options = &step.action.options;
        ensure!(
            step.action.inputs.is_empty() && step.action.target.is_none(),
            "wait uses only options"
        );
        ensure!(
            !options.is_empty() && options.values().all(|v| !v.is_null()),
            "missing wait option"
        );
        ensure!(step.timeout_ms != Some(0), "wait timeout must be positive");
        let spec: Self = serde_json::from_value(Value::Object(options.clone()))?;
        if let Some(d) = &spec.dwell {
            ensure!(
                d.min_ms <= d.typical_ms && d.typical_ms <= d.max_ms,
                "dwell requires min_ms <= typical_ms <= max_ms"
            );
        }
        if let Some(r) = &spec.readiness {
            for field in [
                Some(&r.result_selector),
                Some(&r.context_selector),
                Some(&r.context_attribute),
                Some(&r.context_value),
                r.empty_selector.as_ref(),
                r.blocked_selector.as_ref(),
                r.partial_selector.as_ref(),
                r.loading_selector.as_ref(),
            ]
            .into_iter()
            .flatten()
            {
                ensure!(!field.trim().is_empty(), "blank readiness field");
            }
            if r.route_path.is_some() || r.route_query.is_some() {
                ensure!(
                    r.route_path.as_ref().is_some_and(|s| s.starts_with('/'))
                        && r.route_query.as_ref().is_some_and(|query| !query.is_empty()
                            && query
                                .iter()
                                .all(|(k, v)| !k.trim().is_empty() && !v.trim().is_empty())),
                    "a navigation requires both route_path and route_query"
                );
            }
        }
        Ok(spec)
    }
}

pub(super) struct Guard<'a> {
    pub timer: &'a dyn Timer,
    pub transport: &'a dyn StepTransport,
    pub run_deadline: Option<u64>,
}

#[derive(Deserialize)]
struct Observation {
    state: String,
    document_token: String,
    href: String,
}

impl Guard<'_> {
    pub fn check(&self) -> Result<()> {
        ensure!(!self.transport.cancelled(), "run cancelled");
        if self
            .run_deadline
            .is_some_and(|at| self.timer.now_ms() >= at)
        {
            return Err(anyhow!(RunDeadlineExceeded));
        }
        Ok(())
    }

    pub async fn pause(&self, ms: u64) -> Result<u64> {
        let start = self.timer.now_ms();
        loop {
            self.check()?;
            let elapsed = self.timer.now_ms().saturating_sub(start);
            if elapsed >= ms {
                return Ok(elapsed);
            }
            // The surrounding run already races this sleep against cancellation
            // and its deadline. A slow wake cannot consume the NEXT interval.
            self.timer.sleep(Duration::from_millis(ms - elapsed)).await;
        }
    }

    async fn probe(&self, payload: &Value, deadline: u64) -> Result<Observation> {
        self.check()?;
        let remaining = deadline.saturating_sub(self.timer.now_ms());
        if remaining == 0 {
            return Err(anyhow!(WaitFailure("readiness_timeout")));
        }
        let mut request = payload.clone();
        request["timeout_ms"] = json!(remaining);
        request["step"]["timeout_ms"] = json!(remaining);
        let reply = self
            .transport
            .call("browser.execute_step", request, remaining)
            .await;
        self.check()?;
        if self.timer.now_ms() >= deadline || matches!(reply, Err(TransportError::Timeout)) {
            return Err(anyhow!(WaitFailure("readiness_timeout")));
        }
        let reply = reply.map_err(|_| WaitFailure("readiness_probe_failed"))?;
        if !response_success(&reply) || reply["success"] != true {
            return Err(anyhow!(WaitFailure("readiness_probe_failed")));
        }
        let observed: Observation = serde_json::from_value(reply["result"].clone())
            .map_err(|_| WaitFailure("readiness_probe_failed"))?;
        if observed.document_token.is_empty() || observed.href.is_empty() {
            return Err(anyhow!(WaitFailure("readiness_probe_failed")));
        }
        match observed.state.as_str() {
            "pending" | "ready" | "empty" => Ok(observed),
            "blocked" => Err(anyhow!(WaitFailure("readiness_blocked"))),
            "partial" => Err(anyhow!(WaitFailure("readiness_partial"))),
            _ => Err(anyhow!(WaitFailure("readiness_probe_failed"))),
        }
    }

    pub async fn wait(&self, spec: Wait, mut payload: Value, timeout_ms: u64) -> Result<Value> {
        let start = self.timer.now_ms();
        let mut deadline = start.saturating_add(timeout_ms);
        let step = &mut payload["step"];
        step["type"] = json!("probe_readiness");
        let mut observed = self.probe(&payload, deadline).await?;
        while observed.state == "pending" {
            let remaining = deadline.saturating_sub(self.timer.now_ms());
            self.pause(remaining.min(100)).await?;
            let next = self.probe(&payload, deadline).await?;
            if next.document_token != observed.document_token {
                return Err(anyhow!(WaitFailure("document_changed")));
            }
            observed = next;
        }

        let ready_ms = self.timer.now_ms().saturating_sub(start);
        let dwell = spec.dwell.map_or(0, |d| d.sample(self.timer));
        let mut trace = json!({
            "readiness": observed.state,
            "readiness_ms": ready_ms,
            "selected_dwell_ms": dwell,
        });
        for (key, duration) in [
            ("dwell_ms", dwell),
            ("observation_ms", u64::from(spec.observation_ms)),
            ("cooldown_ms", u64::from(spec.cooldown_ms)),
        ] {
            let elapsed = self.pause(duration).await?;
            trace[key] = json!(elapsed);
            if duration != 0 {
                // A late wake cannot be undone. Reject it before another page operation.
                if key == "dwell_ms" && elapsed > duration.saturating_add(250) {
                    self.pause(u64::from(spec.cooldown_ms)).await?;
                    return Err(anyhow!(WaitFailure("dwell_overshoot")));
                }
                // Only the declared pauses suspend the shared readiness/probe budget.
                deadline = deadline.saturating_add(elapsed);
                let current = self.probe(&payload, deadline).await?;
                if current.document_token != observed.document_token
                    || current.href != observed.href
                    || current.state != observed.state
                {
                    return Err(anyhow!(WaitFailure("document_changed")));
                }
            }
        }
        Ok(trace)
    }
}
