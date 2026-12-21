//! The runner's only clock: a monotonic millisecond reading and a sleep.
//!
//! Natively it is tokio's timer (so `tokio::time::pause` still drives tests); in the
//! browser it is a suspend-aware clock and `setTimeout`. Every wait in the run loop (step watchdog,
//! transient retry, run deadline, cancellation polling, session-close bound) goes through
//! it, so a step that outlives its budget is cut the same way on both targets.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

#[cfg(not(target_arch = "wasm32"))]
pub type SleepFuture = Pin<Box<dyn Future<Output = ()> + Send>>;
#[cfg(target_arch = "wasm32")]
pub type SleepFuture = Pin<Box<dyn Future<Output = ()>>>;

pub trait Timer: Send + Sync {
    /// Monotonic milliseconds since an arbitrary origin.
    fn now_ms(&self) -> u64;
    fn sleep(&self, duration: Duration) -> SleepFuture;

    /// A unit variate for one declared dwell. Deterministic clocks default to typical.
    fn dwell_sample(&self) -> f64 {
        0.5
    }
}

/// Races `fut` against `duration`; `None` when the time ran out first. The future is
/// polled before the timer, as `tokio::time::timeout` does.
pub async fn timeout<F: Future>(
    timer: &dyn Timer,
    duration: Duration,
    fut: F,
) -> Option<F::Output> {
    let fut = std::pin::pin!(fut);
    match futures_util::future::select(fut, timer.sleep(duration)).await {
        futures_util::future::Either::Left((output, _)) => Some(output),
        futures_util::future::Either::Right(_) => None,
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub struct TokioTimer {
    origin: tokio::time::Instant,
}

#[cfg(not(target_arch = "wasm32"))]
impl Default for TokioTimer {
    fn default() -> Self {
        Self {
            origin: tokio::time::Instant::now(),
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Timer for TokioTimer {
    fn now_ms(&self) -> u64 {
        self.origin.elapsed().as_millis() as u64
    }

    fn sleep(&self, duration: Duration) -> SleepFuture {
        Box::pin(tokio::time::sleep(duration))
    }
}

#[cfg(target_arch = "wasm32")]
pub use js::JsTimer;

// Keep monotonic progress even if wall time rolls back. A forward wall jump
// (including sleep on platforms that pause performance.now) can only shorten a lease.
#[cfg(any(target_arch = "wasm32", test))]
#[derive(Default)]
struct LeaseClock {
    offset: f64,
}

#[cfg(any(target_arch = "wasm32", test))]
impl LeaseClock {
    fn sample(&mut self, monotonic: f64, wall: f64) -> u64 {
        self.offset = self.offset.max(wall - monotonic);
        (monotonic + self.offset) as u64
    }
}

#[test]
fn suspended_clock_expires_lease_and_rollback_does_not_extend_it() {
    let mut clock = LeaseClock::default();
    let deadline = clock.sample(50.0, 1000.0) + 500;
    assert!(clock.sample(50.0, 2000.0) >= deadline);
    assert_eq!(clock.sample(100.0, 500.0), 2050);
}

#[cfg(target_arch = "wasm32")]
mod js {
    use super::{SleepFuture, Timer};
    use std::time::Duration;
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    extern "C" {
        // Global in both windows and service workers.
        #[wasm_bindgen(js_namespace = performance, js_name = now)]
        fn elapsed_ms() -> f64;
        #[wasm_bindgen(js_name = setTimeout)]
        fn set_timeout(callback: &js_sys::Function, ms: i32) -> JsValue;
    }

    #[derive(Default)]
    pub struct JsTimer;

    impl Timer for JsTimer {
        fn now_ms(&self) -> u64 {
            thread_local! {
                static CLOCK: std::cell::RefCell<super::LeaseClock> = Default::default();
            }
            CLOCK.with(|clock| clock.borrow_mut().sample(elapsed_ms(), js_sys::Date::now()))
        }

        fn dwell_sample(&self) -> f64 {
            js_sys::Math::random()
        }

        fn sleep(&self, duration: Duration) -> SleepFuture {
            let ms = duration.as_millis().min(i32::MAX as u128) as i32;
            let promise = js_sys::Promise::new(&mut |resolve, _reject| {
                set_timeout(&resolve, ms);
            });
            Box::pin(async move {
                let _ = wasm_bindgen_futures::JsFuture::from(promise).await;
            })
        }
    }
}
