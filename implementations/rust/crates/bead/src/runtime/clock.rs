//! The clock a side takes its time from (decision 0011): its monotonic reading, which a deadline of
//! Bead's own is compared on; its wall clock's, which an instant a side reports is; and its timers.
//! A stack has one clock, set where it starts and read upward.

use core::any::Any;
use core::fmt;
use core::time::Duration;
use std::sync::Arc;
use std::time::SystemTime;

use crate::failures::errors::ProgrammerError;
use crate::runtime::platform::Handle;

pub use native::SystemClock;
#[cfg(feature = "http")]
pub(crate) use native::{HeadTimer, HyperTimer};

#[cfg(test)]
mod tests;

/// How the platform's clock is built.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct SystemClockOptions {
    /// The runtime its timers run on: the current one when none.
    pub runtime: Option<Handle>,
}

/// When a timer fires: once, after its due, or every period, its first after one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum Schedule {
    /// Once, after this long.
    Once(Duration),
    /// Every this long, the first after one.
    Every(Duration),
}

/// What a timer calls each time it fires.
pub type TimerCallback = Box<dyn FnMut() + Send>;

/// A timer armed on a clock, which only it cancels.
pub trait Timer: Send + Sync + fmt::Debug {
    /// Cancels it: it fires no more.
    fn cancel(&self);
}

/// What Bead takes its time from: the platform's, [`SystemClock`], one per runtime, or a test's.
pub trait Clock: Any + Send + Sync + fmt::Debug {
    /// How a refusal names it: one of the application's own, or the platform's.
    fn description(&self) -> &'static str {
        "one of its own"
    }

    /// Its monotonic reading, since an origin of its own, the process's for the platform's clock:
    /// what a deadline of Bead's own is compared on.
    fn monotonic(&self) -> Duration;

    /// Its wall clock's reading: what an instant a side reports is.
    fn wall(&self) -> SystemTime;

    /// Arms a timer that calls `callback` as `schedule` says, never within this call: Bead arms
    /// some of its timers under a lock its callbacks take.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a zero period or a deadline outside the platform's range, and for
    /// any timer the clock cannot arm. Bead goes on without it: what the timer bounded ends, or keeps
    /// the one it had, and the error reaches the caller or the router's `error`.
    fn arm(
        &self,
        schedule: Schedule,
        callback: TimerCallback,
    ) -> Result<Arc<dyn Timer>, ProgrammerError>;

    /// What the side does on it, which a test's clock settles on: none for any other.
    #[cfg(any(test, feature = "testing"))]
    #[doc(hidden)]
    fn activity(&self) -> Option<Arc<crate::testing::Activity>> {
        None
    }
}

/// A clock as a stack shares it.
pub type SharedClock = Arc<dyn Clock>;

// * the platform's clock natively: the one place the core reads std's and tokio's time
#[expect(
    clippy::disallowed_methods,
    clippy::disallowed_types,
    reason = "the platform's clock: the one place the core reads std's and tokio's time"
)]
mod native {
    use core::time::Duration;
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::{Instant, SystemTime};

    use tokio::task::AbortHandle;

    use super::{Clock, Schedule, SystemClockOptions, Timer, TimerCallback};
    use crate::failures::errors::ProgrammerError;
    use crate::runtime::lock::locked;
    use crate::runtime::platform::{self, Handle};

    // the process's one monotonic origin, which every platform's clock reads from
    static ORIGIN: OnceLock<Instant> = OnceLock::new();

    /// The platform's clock of a runtime, on its timers and the system's wall clock: two on one
    /// runtime are one clock, read from one monotonic origin, the process's.
    #[derive(Debug, Clone)]
    pub struct SystemClock {
        handle: Handle,
    }

    impl SystemClock {
        /// The platform's clock, on the runtime its options give, or the current one, its time
        /// driver checked as it is built.
        ///
        /// # Errors
        ///
        /// A [`ProgrammerError`] outside a tokio runtime, given none, or on one without its time
        /// driver.
        pub fn new(options: &SystemClockOptions) -> Result<Self, ProgrammerError> {
            platform::runtime_of(options.runtime.as_ref(), "a clock").map(Self::on)
        }

        /// The platform's clock, on the current runtime.
        ///
        /// # Errors
        ///
        /// A [`ProgrammerError`] outside a tokio runtime, or on one without its time driver.
        pub fn current() -> Result<Self, ProgrammerError> {
            Self::new(&SystemClockOptions::default())
        }

        // the platform's clock on `handle`, a runtime its part checked as it was built
        pub(crate) fn on(handle: Handle) -> Self {
            ORIGIN.get_or_init(Instant::now);

            Self { handle }
        }

        /// Whether `other` is this clock: the platform's on the same runtime.
        pub(crate) fn is_one_with(&self, other: &Self) -> bool {
            // ! tokio's ids are unique among the runtimes running, an ended one's free for a later
            // one: two live clocks are compared, never one kept for later
            self.handle.id() == other.handle.id()
        }
    }

    /// A timer of [`SystemClock`]'s, a task of its runtime.
    #[derive(Debug)]
    struct SystemTimer {
        task: Mutex<Option<AbortHandle>>,
    }

    impl Timer for SystemTimer {
        fn cancel(&self) {
            let task = locked(&self.task).take();

            if let Some(task) = task {
                task.abort();
            }
        }
    }

    impl Clock for SystemClock {
        fn description(&self) -> &'static str {
            "the platform's"
        }

        fn monotonic(&self) -> Duration {
            ORIGIN.get_or_init(Instant::now).elapsed()
        }

        fn wall(&self) -> SystemTime {
            SystemTime::now()
        }

        fn arm(
            &self,
            schedule: Schedule,
            mut callback: TimerCallback,
        ) -> Result<Arc<dyn Timer>, ProgrammerError> {
            let due = match schedule {
                Schedule::Every(period) if period.is_zero() => {
                    return Err(ProgrammerError::new("a clock's timer period is positive"));
                }
                Schedule::Once(due) | Schedule::Every(due) => due,
            };
            let _entered = self.handle.enter();
            let start = tokio::time::Instant::now()
                .checked_add(due)
                .ok_or_else(|| {
                    ProgrammerError::new("a clock's timer deadline fits the platform's range")
                })?;
            let task = match schedule {
                Schedule::Once(_) => platform::spawn(&self.handle, async move {
                    tokio::time::sleep_until(start).await;
                    callback();
                }),
                Schedule::Every(period) => platform::spawn(&self.handle, async move {
                    let mut interval = tokio::time::interval_at(start, period);

                    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

                    loop {
                        interval.tick().await;
                        callback();
                    }
                }),
            };

            Ok(Arc::new(SystemTimer {
                task: Mutex::new(Some(task.abort_handle())),
            }))
        }
    }

    /// hyper's timer over the platform's clock (decision 0011): a connection's head bounded on the
    /// runtime the transport runs on, by tokio's timers, as [`SystemClock`]'s are, whatever clock
    /// the transport is given; never hyper-util's, which finds its runtime by itself.
    #[cfg(feature = "http")]
    #[derive(Debug, Clone)]
    pub(crate) struct HyperTimer {
        handle: Handle,
    }

    #[cfg(feature = "http")]
    impl HyperTimer {
        /// The timer of the runtime `handle` names, its time driver checked as the transport was
        /// built.
        pub(crate) const fn on(handle: Handle) -> Self {
            Self { handle }
        }
    }

    /// A sleep of [`HyperTimer`]'s: tokio's.
    #[cfg(feature = "http")]
    struct HyperSleep(core::pin::Pin<Box<tokio::time::Sleep>>);

    #[cfg(feature = "http")]
    impl Future for HyperSleep {
        type Output = ();

        fn poll(
            self: core::pin::Pin<&mut Self>,
            context: &mut core::task::Context<'_>,
        ) -> core::task::Poll<()> {
            self.get_mut().0.as_mut().poll(context)
        }
    }

    #[cfg(feature = "http")]
    impl hyper::rt::Sleep for HyperSleep {}

    #[cfg(feature = "http")]
    impl hyper::rt::Timer for HyperTimer {
        fn sleep(&self, duration: Duration) -> core::pin::Pin<Box<dyn hyper::rt::Sleep>> {
            let _entered = self.handle.enter();

            Box::pin(HyperSleep(Box::pin(tokio::time::sleep(duration))))
        }

        fn sleep_until(&self, deadline: Instant) -> core::pin::Pin<Box<dyn hyper::rt::Sleep>> {
            let _entered = self.handle.enter();

            Box::pin(HyperSleep(Box::pin(tokio::time::sleep_until(
                tokio::time::Instant::from_std(deadline),
            ))))
        }
    }

    /// The two times an HTTP/1.1 connection waits for a head, over hyper's one (spec 15.12): the
    /// headers timeout from its open and from a head's first byte, the keep-alive timeout from an
    /// answer's end. hyper arms its sleep each time it starts to wait for a head, and tells no first
    /// byte, so the connection's reads tell it and the sleep moves.
    #[cfg(feature = "http")]
    #[derive(Debug, Clone)]
    pub(crate) struct HeadTimer {
        timer: HyperTimer,
        headers_timeout: Duration,
        keep_alive_timeout: Duration,
        waiting: Arc<Mutex<Waiting>>,
    }

    // where a connection stands between two heads: `deadline` once hyper waits for one
    #[cfg(feature = "http")]
    #[derive(Debug, Default)]
    struct Waiting {
        deadline: Option<Instant>,
        // hyper waited for a head already
        is_kept: bool,
        // no byte of the next head came
        is_silent: bool,
        // the request read last is whole, so what the socket reads is the next head's
        is_past_request: bool,
    }

    #[cfg(feature = "http")]
    impl HeadTimer {
        /// The timer of a connection just open on the runtime `handle` names: its headers timeout,
        /// then its keep-alive timeout.
        pub(crate) fn on(
            handle: Handle,
            (headers_timeout, keep_alive_timeout): (Duration, Duration),
        ) -> Self {
            Self {
                timer: HyperTimer::on(handle),
                headers_timeout,
                keep_alive_timeout,
                waiting: Arc::default(),
            }
        }

        /// A head was read, its request whole with it when it has no body: a byte of the next one
        /// may come before its answer ends.
        pub(crate) fn head_read(&self, is_whole: bool) {
            let mut waiting = locked(&self.waiting);

            waiting.deadline = None;
            waiting.is_silent = true;
            waiting.is_past_request = is_whole;
        }

        /// The body of the request read last came whole: what the socket reads next is a head's.
        pub(crate) fn body_read(&self) {
            locked(&self.waiting).is_past_request = true;
        }

        /// The socket read a byte that may begin a head.
        pub(crate) fn byte_read(&self) {
            let mut waiting = locked(&self.waiting);

            if waiting.deadline.is_none() {
                waiting.is_silent &= !waiting.is_past_request;
            } else if waiting.is_silent {
                waiting.is_silent = false;
                waiting.deadline = Instant::now()
                    .checked_add(self.headers_timeout)
                    .or(waiting.deadline);
            }
        }
    }

    /// A sleep of [`HeadTimer`]'s: to its connection's deadline, wherever a read moved it.
    #[cfg(feature = "http")]
    struct HeadSleep {
        head: HeadTimer,
        armed: Option<Instant>,
        sleep: core::pin::Pin<Box<dyn hyper::rt::Sleep>>,
    }

    #[cfg(feature = "http")]
    impl Future for HeadSleep {
        type Output = ();

        fn poll(
            self: core::pin::Pin<&mut Self>,
            context: &mut core::task::Context<'_>,
        ) -> core::task::Poll<()> {
            let this = self.get_mut();
            let deadline = locked(&this.head.waiting).deadline;

            if let Some(deadline) = deadline
                && this.armed != Some(deadline)
            {
                this.armed = Some(deadline);
                hyper::rt::Timer::reset(&this.head.timer, &mut this.sleep, deadline);
            }

            this.sleep.as_mut().poll(context)
        }
    }

    #[cfg(feature = "http")]
    impl hyper::rt::Sleep for HeadSleep {}

    #[cfg(feature = "http")]
    impl hyper::rt::Timer for HeadTimer {
        fn sleep(&self, duration: Duration) -> core::pin::Pin<Box<dyn hyper::rt::Sleep>> {
            hyper::rt::Timer::sleep(&self.timer, duration)
        }

        // ! hyper asks for a head's sleep exactly as it starts to wait for that head: `deadline`,
        // its one time past now, holds a first head's, or one a byte came of already
        fn sleep_until(&self, deadline: Instant) -> core::pin::Pin<Box<dyn hyper::rt::Sleep>> {
            let mut waiting = locked(&self.waiting);
            let deadline = if waiting.is_kept && waiting.is_silent {
                Instant::now()
                    .checked_add(self.keep_alive_timeout)
                    .unwrap_or(deadline)
            } else {
                deadline
            };

            // a first head's silence, too, gives its first byte the whole headers timeout
            waiting.is_silent |= !waiting.is_kept;
            waiting.is_kept = true;
            waiting.deadline = Some(deadline);
            drop(waiting);

            Box::pin(HeadSleep {
                head: self.clone(),
                armed: Some(deadline),
                sleep: hyper::rt::Timer::sleep_until(&self.timer, deadline),
            })
        }
    }
}

/// A wall clock's reading in milliseconds since the epoch, rounded down, before the epoch too, as
/// the other sides read it: 10.5 ms before it is −11, never −10 nor 0.
pub(crate) fn milliseconds_since_epoch(at: SystemTime) -> i64 {
    match at.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(since) => i64::try_from(since.as_millis()).unwrap_or(i64::MAX),
        Err(before) => i64::try_from(before.duration().as_nanos().div_ceil(1_000_000))
            .map_or(i64::MIN, i64::saturating_neg),
    }
}

/// The instant `milliseconds` after the epoch, or before it when below 0; the epoch itself for one
/// past the platform's range.
pub(crate) fn instant_of_milliseconds(milliseconds: i64) -> SystemTime {
    let span = Duration::from_millis(milliseconds.unsigned_abs());
    let instant = if milliseconds < 0 {
        SystemTime::UNIX_EPOCH.checked_sub(span)
    } else {
        SystemTime::UNIX_EPOCH.checked_add(span)
    };

    instant.unwrap_or(SystemTime::UNIX_EPOCH)
}

/// Whether two clocks are one: the same value, or the platform's on one runtime.
pub(crate) fn is_same(first: &SharedClock, second: &SharedClock) -> bool {
    if Arc::ptr_eq(first, second) {
        return true;
    }

    let first: &dyn Any = &**first;
    let second: &dyn Any = &**second;

    match (
        first.downcast_ref::<SystemClock>(),
        second.downcast_ref::<SystemClock>(),
    ) {
        (Some(first), Some(second)) => first.is_one_with(second),
        _ => false,
    }
}

/// A layer built on another, as its clock is chosen: the clock beneath it and the one it was given,
/// each by its name, and the two layers' names.
pub(crate) struct LayeredClocks<'clocks> {
    /// The clock of the layer beneath.
    pub(crate) beneath: &'clocks SharedClock,
    /// The clock the layer was given, when it was.
    pub(crate) given: Option<&'clocks SharedClock>,
    /// The layer's name, as a refusal names it: in the singular, which the refusal's verbs agree
    /// with.
    pub(crate) layer: &'clocks str,
    /// The layer beneath's name, as a refusal names it.
    pub(crate) below: &'clocks str,
}

/// The clock of a layer built on another: the one beneath it, which one it was given must be.
///
/// # Errors
///
/// A [`ProgrammerError`] naming both layers and describing each clock when one given differs from
/// the one beneath.
pub(crate) fn clock_of(layered: &LayeredClocks<'_>) -> Result<SharedClock, ProgrammerError> {
    let LayeredClocks {
        beneath,
        given,
        layer,
        below,
    } = *layered;

    match given {
        Some(given) if !is_same(beneath, given) => Err(ProgrammerError::new(format!(
            "{layer} runs on the clock of {below}, {}, and was given another, {}",
            beneath.description(),
            given.description()
        ))),
        _ => Ok(Arc::clone(beneath)),
    }
}
