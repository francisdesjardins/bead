//! What a test takes from its platform: a task spawned, a turn yielded, a rest, a patience, a
//! monotonic instant, the wall clock's reading, natively tokio's and std's, and the platform's clock
//! (decisions 0044 and 0011). A test names no platform's spawn, yield or time of its own, and builds
//! no platform's clock but here, as clippy's `disallowed-methods` and `disallowed-types` hold it, so
//! a test reads the same wherever the core runs.
#![expect(
    clippy::disallowed_methods,
    clippy::disallowed_types,
    reason = "the test kit's funnel: a test's one way to tokio's spawn, yield and time, to std's, and to the platform's clock"
)]

use core::future::{Future, IntoFuture};
use core::time::Duration;
use std::time::SystemTime;

use tokio::task::JoinHandle;
use tokio::time::{Sleep, Timeout};

use crate::failures::errors::ProgrammerError;
use crate::runtime::clock::SystemClock;

/// Spawns `future` on the current runtime, as `tokio::spawn` does.
pub fn spawn<F>(future: F) -> JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    tokio::spawn(future)
}

// A native blocking witness lends its executor worker back while it waits. The router's owner
// still runs one job at a time: a listener called within that owner cannot take its answer.
#[cfg(test)]
pub(crate) fn blocking<F: FnOnce() -> R, R>(wait: F) -> R {
    tokio::task::block_in_place(wait)
}

// How many tasks the current runtime holds alive, as tokio's metrics count them: what a test
// finds left behind.
#[cfg(test)]
pub(crate) fn alive_tasks() -> usize {
    tokio::runtime::Handle::current()
        .metrics()
        .num_alive_tasks()
}

/// Hands the current task's turn back to its runtime, as `tokio::task::yield_now` does.
pub async fn yield_now() {
    tokio::task::yield_now().await;
}

/// Rests `duration` on the platform's timers, as `tokio::time::sleep` does.
pub fn rest(duration: Duration) -> Sleep {
    tokio::time::sleep(duration)
}

/// Waits for `future` at most `duration`, as `tokio::time::timeout` does: its output, or
/// `Elapsed`.
pub fn patience<F: IntoFuture>(duration: Duration, future: F) -> Timeout<F::IntoFuture> {
    tokio::time::timeout(duration, future)
}

/// The platform's clock on the current runtime, as [`SystemClock::current`] builds it: what a test
/// holds where no stack it starts built one.
///
/// # Errors
///
/// A [`ProgrammerError`] outside a tokio runtime, or on one without its time driver.
pub fn platform_clock() -> Result<SystemClock, ProgrammerError> {
    SystemClock::current()
}

/// The wall clock's reading, as `SystemTime::now` gives it.
#[must_use]
pub fn wall_now() -> SystemTime {
    SystemTime::now()
}

/// A monotonic instant a test measures with: std's natively, the kit's own type, so that a test
/// names no platform's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Instant(std::time::Instant);

impl Instant {
    /// Now.
    #[must_use]
    pub fn now() -> Self {
        Self(std::time::Instant::now())
    }

    /// The time since it.
    #[must_use]
    pub fn elapsed(&self) -> Duration {
        self.0.elapsed()
    }

    /// The time from `earlier` to it, none when `earlier` is later.
    #[must_use]
    pub fn duration_since(&self, earlier: Self) -> Duration {
        self.0.saturating_duration_since(earlier.0)
    }
}
