//! The platform's clock: built on a runtime whose time driver is checked as it is built, the
//! current one or one given, never a panic inside a later timer (decision 0044).

use super::{SystemClock, SystemClockOptions};

mod twins;

#[test]
fn refuses_a_runtime_without_its_time_driver_as_it_is_built_the_current_one_or_one_given() {
    let timeless = tokio::runtime::Builder::new_current_thread()
        .build()
        .expect("a runtime without its time driver");
    let given = SystemClockOptions {
        runtime: Some(timeless.handle().clone()),
        ..SystemClockOptions::default()
    };

    assert_eq!(
        SystemClock::new(&given)
            .expect_err("a runtime given without its time driver")
            .message(),
        "a clock's runtime enables tokio's time driver",
        "one given refused as it is built"
    );

    let current = timeless.block_on(async { SystemClock::new(&SystemClockOptions::default()) });

    assert_eq!(
        current
            .expect_err("the current runtime without its time driver")
            .message(),
        "a clock's runtime enables tokio's time driver",
        "the current one refused alike"
    );
    assert_eq!(
        SystemClock::new(&SystemClockOptions::default())
            .expect_err("outside a runtime")
            .message(),
        "a clock is built within a tokio runtime, or given its handle",
        "none at all refused"
    );
}

#[test]
fn runs_on_a_runtime_given_with_its_time_driver() {
    let timed = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("a runtime with its time driver");
    let given = SystemClockOptions {
        runtime: Some(timed.handle().clone()),
        ..SystemClockOptions::default()
    };

    SystemClock::new(&given).expect("built on the runtime given, outside it");
}

#[test]
fn refuses_a_zero_period_and_an_overflowing_deadline_at_the_call_without_keeping_its_callback() {
    use crate::runtime::clock::{Clock, Schedule};
    use core::time::Duration;
    use std::sync::Arc;

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("a timed runtime");
    let clock = SystemClock::new(&SystemClockOptions {
        runtime: Some(runtime.handle().clone()),
    })
    .expect("the clock");
    let held = Arc::new(());
    for (schedule, words) in [
        (
            Schedule::Every(Duration::ZERO),
            "a clock's timer period is positive",
        ),
        (
            Schedule::Every(Duration::MAX),
            "a clock's timer deadline fits the platform's range",
        ),
        (
            Schedule::Once(Duration::MAX),
            "a clock's timer deadline fits the platform's range",
        ),
        (
            Schedule::Every(Duration::MAX.saturating_sub(Duration::from_secs(1))),
            "a clock's timer deadline fits the platform's range",
        ),
    ] {
        let captured = Arc::clone(&held);
        let refused = clock
            .arm(
                schedule,
                Box::new(move || {
                    drop(Arc::clone(&captured));
                    panic!("a refused timer never fires");
                }),
            )
            .expect_err("refused before any task runs");
        assert_eq!(refused.message(), words);
        assert_eq!(Arc::strong_count(&held), 1, "its callback released at once");
    }
}

#[tokio::test]
async fn arms_a_zero_due_and_a_positive_period_and_cancels_them() {
    use crate::runtime::clock::{Clock, Schedule};
    use crate::testing::{patience, platform_clock, rest};
    use core::sync::atomic::{AtomicUsize, Ordering};
    use core::time::Duration;
    use std::sync::Arc;

    let clock = platform_clock().expect("the clock");
    let (sent, received) = tokio::sync::oneshot::channel();
    let mut sent = Some(sent);
    let once = clock
        .arm(
            Schedule::Once(Duration::ZERO),
            Box::new(move || {
                if let Some(sent) = sent.take() {
                    sent.send(()).ok();
                }
            }),
        )
        .expect("a zero due fires at once");
    patience(Duration::from_secs(10), received)
        .await
        .expect("the once fires")
        .expect("the callback answers");
    once.cancel();
    once.cancel();

    let fired = Arc::new(AtomicUsize::new(0));
    let counting = Arc::clone(&fired);
    let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
    let every = clock
        .arm(
            Schedule::Every(Duration::from_millis(1)),
            Box::new(move || {
                counting.fetch_add(1, Ordering::SeqCst);
                sent.send(()).ok();
            }),
        )
        .expect("a positive period");
    assert_eq!(fired.load(Ordering::SeqCst), 0, "no callback at the call");
    for _ in 0..2 {
        patience(Duration::from_secs(10), received.recv())
            .await
            .expect("a period passes")
            .expect("the callback answers");
    }
    every.cancel();
    every.cancel();
    let stopped_at = fired.load(Ordering::SeqCst);
    rest(Duration::from_millis(5)).await;
    assert_eq!(
        fired.load(Ordering::SeqCst),
        stopped_at,
        "cancelled, it fires no more"
    );
}

// spec 13.10.2 and 13.11: a wall clock's reading in milliseconds rounded down, before the epoch too,
// as the other sides' Math.floor and ToUnixTimeMilliseconds read it
#[test]
fn reads_a_wall_clock_in_milliseconds_rounded_down_before_the_epoch_too() {
    use core::time::Duration;
    use std::time::SystemTime;

    use super::{instant_of_milliseconds, milliseconds_since_epoch};

    let epoch = SystemTime::UNIX_EPOCH;
    let after = |micros: u64| {
        epoch
            .checked_add(Duration::from_micros(micros))
            .expect("after the epoch")
    };
    let before = |micros: u64| {
        epoch
            .checked_sub(Duration::from_micros(micros))
            .expect("before the epoch")
    };

    for (at, milliseconds) in [
        (after(10_500), 10),
        (after(10_000), 10),
        (epoch, 0),
        (before(500), -1),
        (before(10_000), -10),
        (before(10_500), -11),
        (before(10_000_000), -10_000),
    ] {
        assert_eq!(milliseconds_since_epoch(at), milliseconds, "{at:?}");
    }

    for milliseconds in [-10_001, -11, -1, 0, 1, 10_001] {
        assert_eq!(
            milliseconds_since_epoch(instant_of_milliseconds(milliseconds)),
            milliseconds,
            "{milliseconds} there and back"
        );
    }
}

// decision 0011: the platform's clock is a runtime's, one origin read by every one of them
#[tokio::test]
async fn takes_two_platform_clocks_on_one_runtime_as_one_and_a_runtime_apart_as_another() {
    use std::sync::Arc;

    use super::{SharedClock, is_same};
    use crate::testing::SteppingClock;

    let current = SystemClockOptions::default();
    let first: SharedClock = Arc::new(SystemClock::new(&current).expect("a platform clock"));
    let second: SharedClock =
        Arc::new(SystemClock::new(&current).expect("another, on one runtime"));

    assert!(is_same(&first, &second), "one runtime, one clock");

    let before = first.monotonic();
    let between = second.monotonic();
    let after = first.monotonic();

    assert!(
        before <= between && between <= after,
        "one origin: {before:?}, {between:?}, {after:?}"
    );

    let apart = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("a second runtime");
    let elsewhere: SharedClock = Arc::new(
        SystemClock::new(&SystemClockOptions {
            runtime: Some(apart.handle().clone()),
            ..SystemClockOptions::default()
        })
        .expect("a platform clock on the second runtime"),
    );

    assert!(
        !is_same(&first, &elsewhere),
        "a runtime apart, another clock"
    );

    let stepping: SharedClock = SteppingClock::new(std::time::SystemTime::UNIX_EPOCH);

    assert!(!is_same(&first, &stepping), "a test's, another clock");
    assert!(is_same(&stepping, &stepping), "the same value");
    // ! a runtime dropped within another's task would block it
    apart.shutdown_background();
}
