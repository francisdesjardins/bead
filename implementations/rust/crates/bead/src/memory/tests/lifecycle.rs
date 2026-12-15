//! A connect and a reconnection the client's signal, tap or dispose ends, its dispose final, and a
//! second start its server refuses, each through the in-memory transport.

use core::time::Duration;
use std::sync::{Arc, Mutex};

use tokio_util::sync::CancellationToken;

use super::{Ends, FIRST, OnConnection, OnReconnect, locked, never_started, reconnecting, taken};
use crate::errors::TransportError;
use crate::memory::{MemoryTransportClient, MemoryTransportClientConnectOptions};
use crate::router::types::{ConnectionHandle, RouterError};
use crate::transport::{
    ClientTransport, ReadyState, RouterClientTransport, ServerTransport,
    TransportClientDisconnectOptions, TransportClientReconnectDelay,
    TransportClientReconnectOptions,
};

// the connects a client made, its reconnection's attempts among them
fn attempts(client: &MemoryTransportClient) -> u64 {
    locked(&client.inner.state).serial
}

fn cancelled() -> CancellationToken {
    let token = CancellationToken::new();
    token.cancel();

    token
}

#[tokio::test]
async fn starts_uninitialized_with_no_protocol() {
    let ends = Ends::started().await;
    let (client, _) = ends.client();

    {
        let state = locked(&client.inner.state);

        assert_eq!(state.ready, ReadyState::Uninitialized, "uninitialized");
        assert!(state.current.is_none(), "no connection");
        assert!(state.last_connect.is_none(), "no target");
        assert_eq!(state.serial, 0, "no connect made");
    }

    assert!(ends.server.clients().is_empty(), "none drawn");
    ends.server.stop().await.expect("stopped");
}

#[tokio::test]
async fn connect_with_a_signal_already_aborted_rejects_with_a_cancel_error_never_reaching_the_transport()
 {
    let ends = Ends::started().await;
    let (client, _) = ends.client();
    let refused = client
        .connect(&MemoryTransportClientConnectOptions {
            signal: Some(cancelled()),
            ..MemoryTransportClientConnectOptions::new(ends.server.clone())
        })
        .await
        .expect_err("cancelled before it starts");
    ends.clock.settle().await;

    assert!(matches!(refused, TransportError::Cancelled { .. }));
    assert_eq!(ends.server_told(), Vec::<String>::new());
    assert!(ends.server.clients().is_empty(), "none drawn");
    assert_eq!(client.ready_state(), ReadyState::Uninitialized);
    ends.server.stop().await.expect("stopped");
}

#[tokio::test]
async fn passes_on_what_tap_throws_ending_closed_with_no_attempt_after_it_and_no_wait_left_armed() {
    let (clock, client) = never_started().await;
    let refused = client
        .reconnect(&TransportClientReconnectOptions {
            delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_millis(
                10,
            ))),
            tap: Some(Arc::new(|_, _| panic!("tap_error"))),
            ..TransportClientReconnectOptions::default()
        })
        .expect("a reconnection")
        .await
        .expect_err("its tap panics");

    assert!(matches!(&refused, TransportError::Refused(_)));
    assert_eq!(refused.to_string(), "tap_error");
    assert_eq!(client.ready_state(), ReadyState::Closed);
    assert_eq!(attempts(&client), 2, "its connect and one attempt");
    assert_eq!(clock.dues(), []);
}

#[tokio::test]
async fn rejects_with_a_cancel_error_without_waiting_out_the_delay_when_the_signal_aborts_mid_wait()
{
    let (clock, client) = never_started().await;
    let signal = CancellationToken::new();
    let aborting = signal.clone();
    let reconnecting = client
        .reconnect(&TransportClientReconnectOptions {
            delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_mins(1))),
            signal: Some(signal),
            // after tap, once the wait has begun
            tap: Some(Arc::new(move |_, _| {
                let aborting = aborting.clone();
                drop(crate::testing::spawn(async move { aborting.cancel() }));
            })),
            ..TransportClientReconnectOptions::default()
        })
        .expect("a reconnection");

    // * its clock never moves: the wait is cut short, not waited out
    let refused = reconnecting.await.expect_err("cancelled mid-wait");
    assert!(matches!(&refused, TransportError::Cancelled { .. }));
    assert_eq!(refused.to_string(), "the reconnection was cancelled");
    assert_eq!(attempts(&client), 2);
    assert_eq!(client.ready_state(), ReadyState::Closed);
    assert_eq!(clock.dues(), []);
}

#[tokio::test]
async fn aborts_the_attempt_in_flight_when_the_signal_aborts() {
    let ends = Ends::unstarted();
    let (client, _) = ends.client();
    client
        .connect(&MemoryTransportClientConnectOptions::new(
            ends.server.clone(),
        ))
        .await
        .expect_err("its server not started yet");
    ends.server.start().await.expect("started");

    // * cancelled as its server draws the attempt's connection, before its client hears it open
    let signal = CancellationToken::new();
    let cancel = signal.clone();
    ends.server
        .listen(Arc::new(OnConnection(move |_: &ConnectionHandle| {
            cancel.cancel();
        })));
    let reconnecting = client
        .reconnect(&TransportClientReconnectOptions {
            delay: Some(TransportClientReconnectDelay::Fixed(Duration::ZERO)),
            signal: Some(signal),
            ..TransportClientReconnectOptions::default()
        })
        .expect("a reconnection");
    ends.clock.settle().await;

    let refused = reconnecting.await.expect_err("cancelled in flight");
    assert!(matches!(&refused, TransportError::Cancelled { .. }));
    assert_eq!(refused.to_string(), "the reconnection was cancelled");
    assert_eq!(attempts(&client), 2);
    assert_eq!(client.ready_state(), ReadyState::Closed);
    ends.clock.settle().await;
    assert!(ends.server.clients().is_empty(), "none held");
    ends.server.stop().await.expect("stopped");
}

#[tokio::test]
async fn rejects_a_second_start_with_a_programmer_error_without_reaching_the_transport() {
    let ends = Ends::started().await;
    let (_client, _) = ends.connected((None, None)).await;
    ends.server_told();
    let refused = ends.server.start().await.expect_err("started already");

    assert!(
        matches!(&refused, RouterError::Other(error) if error.to_string() == "the transport server is already open")
    );
    assert_eq!(ends.server.ready_state(), ReadyState::Open);
    assert_eq!(ends.server.clients().len(), 1, "its connection kept");
    assert_eq!(ends.server_told(), Vec::<String>::new());
    ends.server.stop().await.expect("stopped");
}

// ── Its dispose, final (spec 15.15, decision 0059) ────────────────────────────────────────────

// what a connect or a reconnect after a dispose is refused with
fn is_refused_as_disposed(outcome: &Result<(), TransportError>) -> bool {
    matches!(outcome, Err(TransportError::Refused(refusal)) if refusal.message() == "the transport client is disposed")
}

#[tokio::test]
async fn a_dispose_disconnects_an_open_client_and_leaves_one_never_opened_closed() {
    let ends = Ends::started().await;
    let (client, at_client) = ends.connected((None, None)).await;

    ends.server_told();
    client.dispose().await.expect("disposed");
    ends.clock.settle().await;

    assert_eq!(taken(&at_client), ["closed true false"], "its clean close");
    assert_eq!(
        ends.server_told(),
        [format!("closed {FIRST} true")],
        "closed cleanly at its server"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");

    let (fresh, at_fresh) = ends.client();

    fresh.dispose().await.expect("disposed");
    ends.clock.settle().await;

    assert!(taken(&at_fresh).is_empty(), "nothing told");
    assert_eq!(fresh.ready_state(), ReadyState::Closed, "closed");
    ends.server.stop().await.expect("stopped");
}

#[tokio::test]
async fn refuses_a_connect_or_a_reconnect_once_disposed_its_state_kept_no_reconnect_told() {
    let ends = Ends::started().await;
    let (client, at_client) = ends.connected((None, None)).await;
    let timed = MemoryTransportClientConnectOptions {
        timeout: Some(Duration::from_millis(100)),
        ..MemoryTransportClientConnectOptions::new(ends.server.clone())
    };

    client.dispose().await.expect("disposed");
    ends.clock.settle().await;
    taken(&at_client);
    ends.server_told();

    // * refused ahead of what else it would refuse: a timeout out of bounds, a client closed
    let out_of_bounds = MemoryTransportClientConnectOptions {
        timeout: Some(Duration::ZERO),
        ..timed.clone()
    };

    assert!(
        is_refused_as_disposed(&client.connect(&out_of_bounds).await),
        "a timeout out of bounds"
    );
    assert!(
        is_refused_as_disposed(&client.connect(&timed).await),
        "a connect"
    );
    assert!(
        is_refused_as_disposed(
            &client
                .reconnect(&reconnecting((Duration::ZERO, 1)))
                .map(drop)
        ),
        "a reconnect"
    );

    // past a reconnection's first attempt, made at once, its connect's timeout, and 1 s
    ends.clock
        .advance(Duration::from_millis(100 + 1_000 + 1))
        .await;
    ends.clock.settle().await;

    assert!(taken(&at_client).is_empty(), "no reconnect told");
    assert!(ends.server_told().is_empty(), "no connection");
    assert!(ends.server.clients().is_empty(), "none held");
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed still");

    // never connected: refused as disposed, not as never connected, closed still
    let (fresh, _) = ends.client();

    fresh.dispose().await.expect("disposed");
    assert!(
        is_refused_as_disposed(
            &fresh
                .reconnect(&reconnecting((Duration::ZERO, 1)))
                .map(drop)
        ),
        "a reconnect, never connected"
    );
    assert!(
        is_refused_as_disposed(&fresh.connect(&timed).await),
        "a connect, never connected"
    );
    assert_eq!(fresh.ready_state(), ReadyState::Closed, "closed");
    ends.server.stop().await.expect("stopped");
}

#[tokio::test]
async fn a_dispose_cancels_a_reconnection_under_way_which_reopens_no_connection() {
    let ends = Ends::unstarted();
    let (client, _) = ends.client();
    let (waited, mut waits) = tokio::sync::mpsc::unbounded_channel();

    // its first attempt refused: its server not started
    client
        .connect(&MemoryTransportClientConnectOptions {
            timeout: Some(Duration::from_millis(100)),
            ..MemoryTransportClientConnectOptions::new(ends.server.clone())
        })
        .await
        .expect_err("its server not started yet");

    let reconnection = client
        .reconnect(&TransportClientReconnectOptions {
            tap: Some(Arc::new(move |delay, attempt| {
                waited.send((delay, attempt)).ok();
            })),
            ..reconnecting((Duration::from_millis(50), 3))
        })
        .expect("a reconnection");

    ends.clock.settle().await;
    assert_eq!(
        waits.recv().await,
        Some((Duration::from_millis(50), 1)),
        "waiting after its first attempt"
    );

    // * the dispose between two attempts; the server takes connections again after it
    client.dispose().await.expect("disposed");
    ends.server.start().await.expect("started");
    // past the attempts left, each its delay and its connect's timeout, and 1 s
    ends.clock.advance(Duration::from_millis(1_500)).await;
    ends.clock.settle().await;

    let refused = crate::testing::patience(Duration::from_secs(10), reconnection)
        .await
        .expect("settled in time")
        .expect_err("cancelled");

    assert!(
        matches!(&refused, TransportError::Cancelled { .. }),
        "{refused:?}"
    );
    assert_eq!(refused.to_string(), "the reconnection was cancelled");
    assert_eq!(attempts(&client), 2, "no attempt after the dispose");
    assert!(ends.server_told().is_empty(), "no connection");
    assert!(ends.server.clients().is_empty(), "none held");
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    ends.server.stop().await.expect("stopped");
}

// its close hands its end over and waits on nothing: the second comes in the same turn
#[tokio::test]
async fn a_later_dispose_settles_with_the_first_telling_no_second_close() {
    let ends = Ends::started().await;
    let (client, at_client) = ends.connected((None, None)).await;

    ends.server_told();

    let first = client.dispose();
    let second = client.dispose();

    first.await.expect("the first disposed");
    second.await.expect("the second disposed, alike");
    // past 1 s on its clock
    ends.clock.advance(Duration::from_millis(1_001)).await;
    ends.clock.settle().await;

    assert_eq!(taken(&at_client), ["closed true false"], "one close told");
    assert_eq!(
        ends.server_told(),
        [format!("closed {FIRST} true")],
        "one close at its server"
    );

    // a third, after both, settles with them
    client.dispose().await.expect("disposed");
    ends.clock.settle().await;
    assert!(taken(&at_client).is_empty(), "no other close");
    ends.server.stop().await.expect("stopped");
}

// ! two threads, so the reconnection's own step can race the dispose its listener made: on one
// thread the race never shows (spec 15.15)
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_dispose_made_by_a_listener_of_reconnect_leaves_its_client_closed_the_reconnection_cancelled()
 {
    for was_open in [true, false] {
        for _ in 0..50 {
            let ends = Ends::started().await;
            let (client, heard) = ends.connected((None, None)).await;
            if !was_open {
                drop(
                    client
                        .disconnect(&TransportClientDisconnectOptions::default())
                        .expect("open"),
                );
            }
            locked(&heard).clear();
            let disposal = Arc::new(Mutex::new(None));
            let disposing = Arc::clone(&disposal);
            let owned = client.clone();
            client.listen(Arc::new(OnReconnect(move || {
                *locked(&disposing) = Some(owned.dispose());
            })));
            let reconnecting = client.reconnect(&TransportClientReconnectOptions::default());
            let disposed = locked(&disposal).take().expect("listener disposes");
            disposed.await.expect("disposed");
            let at_settle = client.ready_state();
            let outcome = match reconnecting {
                Ok(reconnecting) => crate::testing::patience(Duration::from_secs(10), reconnecting)
                    .await
                    .expect("within patience"),
                Err(reason) => Err(reason),
            };
            let reason = outcome.expect_err("cancelled").to_string();
            assert!(reason.contains("cancelled"), "{reason}");
            crate::testing::yield_now().await;
            assert_eq!(at_settle, ReadyState::Closed, "was open: {was_open}");
            assert_eq!(client.ready_state(), ReadyState::Closed);
            let closes = locked(&heard)
                .iter()
                .filter(|event| event.starts_with("closed "))
                .cloned()
                .collect::<Vec<_>>();
            assert_eq!(
                closes,
                if was_open {
                    vec!["closed true false".to_owned()]
                } else {
                    Vec::new()
                }
            );
            ends.server.stop().await.expect("stopped");
        }
    }
}
