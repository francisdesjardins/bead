//! A transport server's life: the ready state and the guards around a start, a stop and a dispose,
//! as the other sides keep them, before any transport fills them (the twins of
//! `transport-server.test.ts`'s `createTransportServer` and of `TransportServerLifeTests`).

use std::sync::{Arc, Mutex, PoisonError};

use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::{ClientLife, Life};
use crate::failures::errors::{ProgrammerError, TransportError};
use crate::router::types::{BoxFuture, RouterError};
use crate::testing::spawn;
use crate::transport::{ReadyState, TransportClientReconnectOptions, TransportServerAddress};

type Calls = Arc<Mutex<Vec<&'static str>>>;

// the stops a stop caused, each as its caller holds it
type Stops = Arc<Mutex<Vec<BoxFuture<Result<(), RouterError>>>>>;

fn bound() -> TransportServerAddress {
    TransportServerAddress::new("127.0.0.1", 50_000)
}

fn life() -> Arc<Life> {
    Arc::new(Life::new(Box::new(|future| {
        drop(spawn(future));
    })))
}

fn calls() -> Calls {
    Arc::new(Mutex::new(Vec::new()))
}

fn taken(calls: &Calls) -> Vec<&'static str> {
    calls.lock().unwrap_or_else(PoisonError::into_inner).clone()
}

fn call(calls: &Calls, what: &'static str) {
    calls
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .push(what);
}

// a start that listens at once, counting each time it is reached
fn starting(
    calls: &Calls,
) -> impl FnOnce() -> BoxFuture<Result<TransportServerAddress, RouterError>> + use<> {
    let calls = Arc::clone(calls);

    move || {
        call(&calls, "start");

        Box::pin(async { Ok(bound()) })
    }
}

// a stop that ends at once, counting each time it is reached
fn stopping(calls: &Calls) -> impl FnOnce() -> BoxFuture<Result<(), RouterError>> + use<> {
    let calls = Arc::clone(calls);

    move || {
        call(&calls, "stop");

        Box::pin(async { Ok(()) })
    }
}

fn failed(message: &'static str) -> RouterError {
    RouterError::Other(Arc::new(ProgrammerError::new(message)))
}

#[tokio::test]
async fn starts_reporting_where_it_listens() {
    let life = life();

    assert_eq!(
        life.ready_state(),
        ReadyState::Uninitialized,
        "uninitialized before its first start"
    );

    let listening = life.start(starting(&calls())).await.expect("started");

    assert_eq!(listening, bound(), "where it listens, given back");
    assert_eq!(
        (listening.address.as_str(), listening.port),
        ("127.0.0.1", 50_000),
        "its address and its port"
    );
    assert_eq!(
        life.ready_state(),
        ReadyState::Open,
        "open once started, no stop begun"
    );
}

// decision 0003
#[tokio::test]
async fn refuses_a_start_once_disposed_its_state_kept_and_disposes_once_stopping_it_first() {
    let calls = calls();
    let life = life();

    life.start(starting(&calls)).await.expect("started");

    // * two disposes: one stop, shared
    let first = life.dispose(stopping(&calls));
    let second = life.dispose(stopping(&calls));

    first.await.expect("disposed");
    second.await.expect("disposed alike");
    assert_eq!(taken(&calls), ["start", "stop"], "stopped once");
    assert_eq!(
        life.ready_state(),
        ReadyState::Closed,
        "closed once disposed"
    );

    // * a start after it: its application's misuse, refused before the transport is reached
    let refused = life
        .start(starting(&calls))
        .await
        .expect_err("refused once disposed");

    assert_eq!(
        refused.to_string(),
        "the transport server is disposed",
        "its refusal"
    );
    assert_eq!(
        taken(&calls),
        ["start", "stop"],
        "the transport never reached"
    );
    assert_eq!(life.ready_state(), ReadyState::Closed, "its state kept");
}

#[tokio::test]
async fn rejects_a_second_start_with_a_programmer_error_without_reaching_the_transport() {
    let calls = calls();
    let life = life();

    life.start(starting(&calls)).await.expect("started");

    let refused = life
        .start(starting(&calls))
        .await
        .expect_err("a second start refused");

    assert!(
        matches!(&refused, RouterError::Other(error) if error.is::<ProgrammerError>()),
        "a programmer error: {refused:?}"
    );
    assert_eq!(
        refused.to_string(),
        "the transport server is already open",
        "its refusal"
    );
    assert_eq!(taken(&calls), ["start"], "the transport reached once");
}

#[tokio::test]
async fn ends_closed_when_the_transport_cannot_start_and_can_start_again() {
    let life = life();

    let refused = life
        .start(|| Box::pin(async { Err(failed("taken")) }))
        .await
        .expect_err("its start failed");

    assert_eq!(refused.to_string(), "taken", "the transport's failure");
    assert_eq!(life.ready_state(), ReadyState::Closed, "closed once failed");

    life.start(starting(&calls())).await.expect("started again");
    assert_eq!(life.ready_state(), ReadyState::Open, "open again");

    life.stop(stopping(&calls())).await.expect("stopped");
    life.start(starting(&calls())).await.expect("started anew");
    assert_eq!(life.ready_state(), ReadyState::Open, "open anew");
}

#[tokio::test]
async fn rejects_a_second_start_while_the_first_is_still_starting() {
    let calls = calls();
    let (open, gate) = oneshot::channel::<()>();
    let life = life();
    let first = Arc::clone(&calls);
    let starting_first = life.start(move || {
        call(&first, "start");

        Box::pin(async move {
            gate.await.ok();

            Ok(bound())
        })
    });

    let refused = life
        .start(starting(&calls))
        .await
        .expect_err("refused while starting");

    assert_eq!(
        refused.to_string(),
        "the transport server is already connecting",
        "its refusal"
    );

    open.send(()).ok();
    starting_first.await.expect("the first started");
    assert_eq!(taken(&calls), ["start"], "the transport reached once");
}

#[tokio::test]
async fn stops_at_once_when_never_started_or_already_stopped() {
    let calls = calls();
    let life = life();

    life.stop(stopping(&calls)).await.expect("stopped at once");
    life.start(starting(&calls)).await.expect("started");
    life.stop(stopping(&calls)).await.expect("stopped");
    life.stop(stopping(&calls)).await.expect("stopped at once");

    assert_eq!(taken(&calls), ["start", "stop"], "stopped once");
    assert_eq!(
        life.ready_state(),
        ReadyState::Closed,
        "closed, a stop ended"
    );
}

#[tokio::test]
async fn shares_a_stop_already_in_progress() {
    let calls = calls();
    let (open, gate) = oneshot::channel::<()>();
    let life = life();

    life.start(starting(&calls)).await.expect("started");

    let held = Arc::clone(&calls);
    let first = life.stop(move || {
        call(&held, "stop");

        Box::pin(async move {
            gate.await.ok();

            Ok(())
        })
    });
    let second = life.stop(stopping(&calls));

    assert_eq!(
        life.ready_state(),
        ReadyState::Closing,
        "closing, a stop begun"
    );

    open.send(()).ok();
    first.await.expect("stopped");
    second.await.expect("stopped with the first");
    assert_eq!(
        taken(&calls),
        ["start", "stop"],
        "the transport stopped once"
    );
    assert_eq!(life.ready_state(), ReadyState::Closed, "closed");
}

// what tells `calls` that the start's body holding it ended, its future dropped
struct Ending(Calls);

impl Drop for Ending {
    fn drop(&mut self) {
        call(&self.0, "the start's body ended");
    }
}

// what a start's body does until it is let go of
fn starting_forever(
    calls: &Calls,
) -> impl FnOnce() -> BoxFuture<Result<TransportServerAddress, RouterError>> + use<> {
    let ending = Ending(Arc::clone(calls));

    move || {
        Box::pin(async move {
            let _ending = ending;

            core::future::pending().await
        })
    }
}

const STOPPED: &str = "the transport server stopped as it started";

fn failure_of<T: core::fmt::Debug>(settled: Result<T, RouterError>) -> String {
    settled.expect_err("failed").to_string()
}

// decision 0003
#[tokio::test]
async fn ends_a_start_its_stop_or_its_dispose_meets_and_settles_once_it_let_go_of_what_that_start_bound()
 {
    for is_dispose in [false, true] {
        let calls = calls();
        let life = life();
        let begun = life.start(starting_forever(&calls));
        let (told, observed) = (Arc::clone(&calls), Arc::clone(&life));
        let starting_first = spawn(async move {
            let outcome = begun.await;

            call(&told, "the start failed");

            (outcome, observed.ready_state())
        });

        // * its body under way, held
        crate::testing::yield_now().await;
        crate::testing::yield_now().await;
        assert_eq!(life.ready_state(), ReadyState::Connecting);

        let ran = Arc::clone(&calls);
        let ending = move || -> BoxFuture<Result<(), RouterError>> {
            call(&ran, "the stop's body ran");

            Box::pin(async { Ok(()) })
        };
        let ended = if is_dispose {
            life.dispose(ending)
        } else {
            life.stop(ending)
        };

        assert_eq!(
            life.ready_state(),
            ReadyState::Closing,
            "closing at the call"
        );

        let told = Arc::clone(&calls);
        let ended = spawn(async move {
            let outcome = ended.await;

            call(&told, "the stop settled");

            outcome
        });

        within(ended).await.expect("joined").expect("stopped");

        let (outcome, ready) = within(starting_first).await.expect("joined");
        let failure = outcome.expect_err("ended by its stop");

        assert!(
            matches!(&failure, RouterError::Other(error) if error.is::<std::io::Error>()),
            "as its participant's start fails: {failure:?}"
        );
        assert_eq!(failure.to_string(), STOPPED);
        assert_eq!(ready, ReadyState::Closed, "closed as its start fails");
        assert_eq!(
            taken(&calls),
            [
                "the start's body ended",
                "the stop's body ran",
                "the stop settled",
                "the start failed"
            ],
            "dispose {is_dispose}"
        );

        let again = life.start(starting(&calls)).await;

        if is_dispose {
            assert_eq!(failure_of(again), "the transport server is disposed");
        } else {
            again.expect("started again");
            assert_eq!(life.ready_state(), ReadyState::Open);
        }
    }
}

#[tokio::test]
async fn runs_its_stop_over_a_start_that_failed_as_its_stop_met_it() {
    let calls = calls();
    let life = life();
    let (fail, failing) = oneshot::channel::<()>();
    let begun = life.start(move || {
        Box::pin(async move {
            failing.await.ok();

            Err(failed("taken"))
        })
    });

    // * its body polled, waiting
    crate::testing::yield_now().await;

    let stopped = life.stop(stopping(&calls));

    // * it fails in the very turn its stop would end it in
    fail.send(()).expect("its body under way");
    within(stopped).await.expect("stopped");
    assert_eq!(taken(&calls), ["stop"], "its stop ran once");
    assert_eq!(failure_of(within(begun).await), STOPPED);
    assert_eq!(life.ready_state(), ReadyState::Closed);
}

// a life whose cover runs on `runtime`, which its test lets go
fn life_on(runtime: &tokio::runtime::Runtime) -> Arc<Life> {
    let handle = runtime.handle().clone();

    Arc::new(Life::new(Box::new(move |future| {
        drop(crate::runtime::platform::spawn(&handle, future));
    })))
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .build()
        .expect("a runtime")
}

#[tokio::test]
async fn ends_closed_a_start_or_a_stop_its_runtime_let_go() {
    const LET_GO: &str = "the transport server's runtime let its start go";

    // as it starts
    let calls = calls();
    let own = runtime();
    let life = life_on(&own);
    let begun = life.start(starting_forever(&calls));

    own.shutdown_background();
    assert_eq!(failure_of(within(begun).await), LET_GO);
    assert_eq!(life.ready_state(), ReadyState::Closed);
    within(life.dispose(stopping(&calls)))
        .await
        .expect("disposed");

    // as its stop, which met a start, is under way
    let own = runtime();
    let life = life_on(&own);
    let begun = life.start(starting_forever(&calls));
    let stopped = life.stop(|| Box::pin(core::future::pending()));

    own.shutdown_background();
    within(stopped).await.expect("let go, nothing to tell");
    failure_of(within(begun).await);
    assert_eq!(life.ready_state(), ReadyState::Closed);
    within(life.dispose(stopping(&calls)))
        .await
        .expect("disposed");
}

async fn within<F: Future>(future: F) -> F::Output {
    crate::testing::patience(core::time::Duration::from_secs(10), future)
        .await
        .expect("settled in time")
}

// decision 0003
// ! on several threads: a bind may block its own, and end after its stop is asked
#[expect(
    clippy::disallowed_methods,
    reason = "a bind that blocks its thread, as the platform's may"
)]
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn lets_go_of_what_the_start_it_met_bound_once_that_start_s_body_ended() {
    let calls = calls();
    let life = life();
    let (entered, under_way) = oneshot::channel::<()>();
    let binding = Arc::clone(&calls);
    let begun = life.start(move || {
        Box::pin(async move {
            entered.send(()).ok();
            std::thread::sleep(core::time::Duration::from_millis(150));
            call(&binding, "bound");

            Ok(bound())
        })
    });

    within(under_way).await.expect("under way");
    within(life.stop(stopping(&calls))).await.expect("stopped");
    assert_eq!(taken(&calls), ["bound", "stop"]);
    assert_eq!(failure_of(within(begun).await), STOPPED);
}

// decision 0003
#[tokio::test]
async fn a_start_its_stop_met_fails_once_that_stop_settled() {
    let calls = calls();
    let life = life();
    let begun = life.start(starting_forever(&calls));

    crate::testing::yield_now().await;

    let observed = Arc::clone(&life);
    let told = spawn(async move {
        let outcome = begun.await;

        (failure_of(outcome), observed.ready_state())
    });
    // a stop that takes a few turns to let go
    let stopped = life.stop(|| {
        Box::pin(async {
            for _ in 0..5 {
                crate::testing::yield_now().await;
            }

            Ok(())
        })
    });

    assert_eq!(
        within(told).await.expect("joined"),
        (STOPPED.to_owned(), ReadyState::Closed)
    );
    within(stopped).await.expect("stopped");
}

// ! on several threads: the start its stop met may still hold its guard as the next one begins
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn starts_again_as_soon_as_its_stop_settled() {
    let calls = calls();
    let life = life();

    for round in 0..200 {
        let met = life.start(starting_forever(&calls));

        within(life.stop(stopping(&calls))).await.expect("stopped");
        within(life.start(starting(&calls)))
            .await
            .unwrap_or_else(|error| panic!("round {round}: {error}"));
        assert_eq!(failure_of(within(met).await), STOPPED);
        // * the first start told: its guard is gone by now, whatever it did
        assert_eq!(life.ready_state(), ReadyState::Open, "round {round}");
        within(life.stop(stopping(&calls))).await.expect("stopped");
    }
}

#[tokio::test]
async fn reports_a_stop_failure_from_dispose_and_shares_that_failure() {
    let life = life();
    life.start(starting(&calls())).await.expect("started");
    let first = life.dispose(|| Box::pin(async { Err(failed("stop failed")) }));
    let again = life.dispose(stopping(&calls()));

    for disposed in [first, again] {
        assert_eq!(failure_of(within(disposed).await), "stop failed");
    }

    // * once it settled too
    assert_eq!(
        failure_of(within(life.dispose(stopping(&calls()))).await),
        "stop failed"
    );

    assert_eq!(life.ready_state(), ReadyState::Closed);
}

#[tokio::test]
async fn a_transport_stop_that_throws_still_ends_closed_as_a_rejection() {
    let life = life();

    life.start(starting(&calls())).await.expect("started");

    let refused = life
        .stop(|| Box::pin(async { Err(failed("stop failed")) }))
        .await
        .expect_err("its stop failed");

    assert_eq!(
        refused.to_string(),
        "stop failed",
        "the transport's failure"
    );
    assert_eq!(
        life.ready_state(),
        ReadyState::Closed,
        "closed all the same"
    );
}

#[tokio::test]
async fn a_stop_re_entered_from_a_close_listener_shares_the_stop_in_progress() {
    let calls = calls();
    let stops: Stops = Arc::new(Mutex::new(Vec::new()));
    let life = life();

    life.start(starting(&calls)).await.expect("started");

    let (held, again, within) = (Arc::clone(&calls), Arc::clone(&life), Arc::clone(&stops));
    let stopped = life.stop(move || {
        call(&held, "stop");

        // what the stop causes, a close, stops it again
        let shared = again.stop(stopping(&held));

        within
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(shared);

        Box::pin(async { Ok(()) })
    });

    stopped.await.expect("stopped");

    let shared: Vec<_> = stops
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .drain(..)
        .collect();

    assert_eq!(shared.len(), 1, "one stop re-entered");

    for stop in shared {
        stop.await.expect("the stop in progress, shared");
    }

    assert_eq!(
        taken(&calls),
        ["start", "stop"],
        "the transport stopped once"
    );
}

#[test]
fn an_object_never_given_a_state_is_uninitialized() {
    assert_eq!(life().ready_state(), ReadyState::Uninitialized);
}

#[tokio::test]
#[expect(
    clippy::as_conversions,
    reason = "the source twin checks Connecting's numeric value; this fieldless enum has no numeric accessor"
)]
async fn connecting_0_is_a_state_like_any_other() {
    let life = life();
    let (finish, finished) = oneshot::channel();
    let begun =
        life.start(move || Box::pin(async move { finished.await.expect("the start released") }));
    assert_eq!(life.ready_state(), ReadyState::Connecting);
    assert_eq!(life.ready_state() as u8, 0);
    finish.send(Ok(bound())).expect("the start awaited");
    assert_eq!(begun.await.expect("started"), bound());
    assert_eq!(life.ready_state(), ReadyState::Open);
    life.dispose(stopping(&calls())).await.expect("disposed");
}

#[tokio::test]
async fn is_kept_per_object() {
    let opened = life();
    let untouched = life();
    opened.start(starting(&calls())).await.expect("started");
    assert_eq!(opened.ready_state(), ReadyState::Open);
    assert_eq!(untouched.ready_state(), ReadyState::Uninitialized);
    opened.dispose(stopping(&calls())).await.expect("disposed");
    untouched
        .dispose(stopping(&calls()))
        .await
        .expect("disposed");
}

#[tokio::test]
async fn lifecycle_diagnostics_name_the_ready_state_and_follow_its_start_and_stop() {
    let life = life();
    assert_eq!(format!("{life:?}"), "Life { ready: Uninitialized, .. }");
    life.start(|| Box::pin(async { Ok(bound()) }))
        .await
        .expect("started");
    assert_eq!(format!("{life:?}"), "Life { ready: Open, .. }");
    life.stop(|| Box::pin(async { Ok(()) }))
        .await
        .expect("stopped");
    assert_eq!(format!("{life:?}"), "Life { ready: Closed, .. }");
}

// ── A transport client's guards ──────────────────────────────────────────────────────────────

fn client_life() -> ClientLife {
    ClientLife::new(Box::new(|future| {
        drop(spawn(future));
    }))
}

// what each guard refuses with, by its words
fn words_of<T>(outcome: Result<T, TransportError>) -> Option<String> {
    outcome.err().map(|refused| refused.to_string())
}

// spec 15.15: the dispose is read again as the transport holds its lock, first
#[tokio::test]
async fn refuses_a_connect_once_disposed_then_for_its_state_then_for_its_signal_an_attempt_for_its_signal_alone()
 {
    let life = client_life();
    let cancelled = CancellationToken::new();
    let connect = |ready, signal| words_of(life.admit_connect((ready, false), signal));
    let attempt = |ready, signal| words_of(life.admit_connect((ready, true), signal));

    cancelled.cancel();

    for (ready, words) in [
        (ReadyState::Uninitialized, "the connect was cancelled"),
        (ReadyState::Closed, "the connect was cancelled"),
        (
            ReadyState::Connecting,
            "the transport client is already connecting",
        ),
        (ReadyState::Open, "the transport client is already open"),
        (
            ReadyState::Closing,
            "the transport client is already closing",
        ),
        (
            ReadyState::Reconnecting,
            "the transport client is already reconnecting",
        ),
    ] {
        assert_eq!(connect(ready, Some(&cancelled)).as_deref(), Some(words));
    }

    assert_eq!(connect(ReadyState::Closed, None), None, "let through");
    assert_eq!(attempt(ReadyState::Reconnecting, None), None, "attempted");

    life.dispose(|| Box::pin(async { Ok(()) }))
        .await
        .expect("disposed");

    assert_eq!(
        connect(ReadyState::Open, Some(&cancelled)).as_deref(),
        Some("the transport client is disposed"),
        "its dispose first"
    );
    assert_eq!(
        attempt(ReadyState::Closed, Some(&cancelled)).as_deref(),
        Some("the connect was cancelled"),
        "its signal alone"
    );
}

#[tokio::test]
async fn refuses_a_reconnect_once_disposed_then_under_way_then_never_connected_then_while_it_connects_or_closes()
 {
    let life = client_life();
    let reconnect = |ready, target: Option<&u8>| words_of(life.admit_reconnect((ready, target)));

    for (ready, target, words) in [
        (
            ReadyState::Reconnecting,
            None,
            "the transport client is already reconnecting",
        ),
        (
            ReadyState::Connecting,
            None,
            "the transport client was never connected",
        ),
        (
            ReadyState::Connecting,
            Some(&1),
            "the transport client cannot reconnect while connecting",
        ),
        (
            ReadyState::Closing,
            Some(&1),
            "the transport client cannot reconnect while closing",
        ),
    ] {
        assert_eq!(reconnect(ready, target).as_deref(), Some(words));
    }

    for ready in [ReadyState::Open, ReadyState::Closed] {
        assert_eq!(
            life.admit_reconnect((ready, Some(&1))).expect("admitted"),
            1,
            "its target"
        );
    }

    life.dispose(|| Box::pin(async { Ok(()) }))
        .await
        .expect("disposed");

    assert_eq!(
        reconnect(ReadyState::Reconnecting, None).as_deref(),
        Some("the transport client is disposed"),
        "its dispose first"
    );
}

#[tokio::test]
async fn cancels_the_own_signal_of_a_reconnection_as_it_ends_never_the_one_it_was_given() {
    let life = client_life();
    let given = CancellationToken::new();
    let heard = Arc::new(Mutex::new(None));
    let hearing = Arc::clone(&heard);
    let options = TransportClientReconnectOptions {
        signal: Some(given.clone()),
        ..TransportClientReconnectOptions::default()
    };

    let failed = life
        .reconnect(
            move |joined| {
                super::locked(&hearing).clone_from(&joined.signal);

                async { Err(TransportError::cancelled("its attempts failed")) }
            },
            &options,
        )
        .await;

    assert_eq!(words_of(failed).as_deref(), Some("its attempts failed"));

    let own = super::locked(&heard)
        .take()
        .expect("a signal of its own is given its course");

    // cancelled behind what its caller hears, by the task that runs it
    crate::testing::patience(core::time::Duration::from_secs(10), own.cancelled())
        .await
        .expect("cancelled as it ended");
    assert!(
        !given.is_cancelled(),
        "the signal given is its application's"
    );
}
