//! A connect and a reconnection the client's signal, tap or dispose ends, its dispose final, and a
//! second start its server refuses, each through the in-memory transport.

use core::sync::atomic::{AtomicBool, Ordering};
use core::time::Duration;
use std::sync::{Arc, Mutex};

use tokio_util::sync::CancellationToken;

use super::{
    Ends, FIRST, OnConnection, OnMessage, OnReconnect, locked, message_of, never_started,
    reconnecting, taken,
};
use crate::failures::errors::TransportError;
use crate::memory::{
    MemoryTransportClient, MemoryTransportClientConnectOptions, MemoryTransportClientOptions,
};
use crate::router::types::{BoxFuture, ConnectionHandle, RouterError, TransportMessage};
use crate::runtime::clock::SharedClock;
use crate::testing::client_life::{self, Clients, ConnectWith, REFUSAL, TIMEOUT, ToldClock};
use crate::transport::{
    ClientTransport, Connect, ReadyState, RouterClientTransport, ServerListener, ServerTransport,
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
            let outcome = crate::testing::patience(
                Duration::from_secs(10),
                reconnecting.expect("let through"),
            )
            .await
            .expect("within patience");
            assert!(
                matches!(&outcome, Err(TransportError::Cancelled { message, .. }) if message == "the reconnection was cancelled"),
                "{outcome:?}"
            );
            crate::testing::yield_now().await;
            assert_eq!(at_settle, ReadyState::Closed, "was open: {was_open}");
            assert_eq!(client.ready_state(), ReadyState::Closed);
            let closes = locked(&heard)
                .iter()
                .filter(|event| event.starts_with("closed "))
                .cloned()
                .collect::<Vec<_>>();
            assert_eq!(closes, Vec::<String>::new(), "no close, open or not");
            ends.server.stop().await.expect("stopped");
        }
    }
}

// ── What every client does alike (spec 15.15, decision 0063) ─────────────────────────────────

// clients of a server started, on a clock of their own
#[derive(Clone)]
struct Kit {
    ends: Arc<Ends>,
    clock: SharedClock,
}

impl Kit {
    async fn started() -> Self {
        let ends = Ends::started().await;
        let clock = Arc::clone(&ends.shared);

        Self {
            ends: Arc::new(ends),
            clock,
        }
    }

    // on a clock over the stepping one, which its test tells what to do
    async fn told() -> (Self, Arc<ToldClock>) {
        let kit = Self::started().await;
        let clock = ToldClock::over(Arc::clone(&kit.clock));
        let shared: SharedClock = Arc::<ToldClock>::clone(&clock);

        (
            Self {
                clock: shared,
                ..kit
            },
            clock,
        )
    }
}

impl Clients for Kit {
    type Client = MemoryTransportClient;

    fn client(&self) -> MemoryTransportClient {
        MemoryTransportClient::new(&MemoryTransportClientOptions {
            clock: Some(Arc::clone(&self.clock)),
        })
        .expect("a client")
    }

    fn connect(&self, client: &MemoryTransportClient, with: ConnectWith) -> Connect {
        client.connect(&MemoryTransportClientConnectOptions {
            signal: with.signal,
            timeout: with.timeout,
            ..MemoryTransportClientConnectOptions::new(self.ends.server.clone())
        })
    }

    fn held(&self) -> usize {
        self.ends.server.clients().len()
    }

    // two turns past what its server was told last
    fn rested(&self) -> BoxFuture<()> {
        let ends = Arc::clone(&self.ends);

        Box::pin(async move {
            for _ in 0..2 {
                ends.clock.settle().await;
                crate::testing::yield_now().await;
            }
        })
    }
}

#[tokio::test]
async fn tells_reconnect_once_its_client_is_reconnecting_a_send_a_disconnect_a_connect_and_a_second_reconnect_its_listener_asks_are_refused_and_no_close_is_told()
 {
    client_life::is_reconnecting_as_reconnect_is_told(&Kit::started().await).await;
}

#[tokio::test]
async fn closes_what_the_last_attempt_of_a_reconnection_opened_as_it_was_ended_and_nothing_its_client_opened_since()
 {
    client_life::closes_what_its_last_attempt_opened(&Kit::started().await, (1, true)).await;
}

// a listener that closes its client's connection at the first message of the one its reconnection
// opened, cancels that reconnection and connects again, then holds its thread as the reconnection
// goes on
struct ConnectsAgain {
    kit: Kit,
    client: MemoryTransportClient,
    signal: CancellationToken,
    is_told: AtomicBool,
    again: Mutex<Option<Connect>>,
}

impl ConnectsAgain {
    fn heard(&self) {
        if self.is_told.swap(true, Ordering::SeqCst) {
            return;
        }

        drop(
            self.client
                .disconnect(&TransportClientDisconnectOptions::default())
                .expect("open"),
        );
        self.signal.cancel();
        *locked(&self.again) = Some(self.kit.connect(&self.client, ConnectWith::default()));
        client_life::spun(Duration::from_millis(5));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reconnection_ended_by_a_listener_that_connects_again_leaves_that_connection_open() {
    for round in 0..50 {
        let kit = Kit::started().await;
        let client = kit.client();
        let signal = CancellationToken::new();

        client_life::within(kit.connect(&client, ConnectWith::default()))
            .await
            .expect("connected");
        kit.rested().await;

        let greeting = kit.ends.server.clone();

        kit.ends
            .server
            .listen(Arc::new(OnConnection(move |handle: &ConnectionHandle| {
                greeting.send(message_of(&[1], None), handle).expect("sent");
            })));

        let listening = Arc::new(ConnectsAgain {
            kit: kit.clone(),
            client: client.clone(),
            signal: signal.clone(),
            is_told: AtomicBool::new(false),
            again: Mutex::default(),
        });
        let hearing = Arc::clone(&listening);

        client.listen(Arc::new(OnMessage(move |_: &TransportMessage| {
            hearing.heard();
        })));

        let settled = client_life::within(
            client
                .reconnect(&TransportClientReconnectOptions {
                    signal: Some(signal),
                    ..reconnecting((Duration::ZERO, 1))
                })
                .expect("let through"),
        )
        .await;
        let again = client_life::within(async {
            loop {
                let again = locked(&listening.again).take();

                if let Some(again) = again {
                    return again.await;
                }

                crate::testing::yield_now().await;
            }
        })
        .await;

        again.expect("connected again");
        assert!(
            matches!(&settled, Ok(()) | Err(TransportError::Cancelled { .. })),
            "round {round}: {settled:?}"
        );
        assert_eq!(client.ready_state(), ReadyState::Open, "round {round}");
        kit.ends.server_told();
        client.send(message_of(&[7], None)).expect("open");
        kit.rested().await;
        assert!(
            kit.ends
                .server_told()
                .iter()
                .any(|told| told.starts_with("heard 07")),
            "round {round}: it reaches its server"
        );
        client.dispose().await.expect("disposed");
    }
}

#[tokio::test]
async fn fails_a_connect_whose_timeout_its_clock_cannot_arm_its_client_closed_its_server_never_reached()
 {
    let (kit, clock) = Kit::told().await;

    clock.refuses();
    client_life::fails_where_its_clock_arms_no_timeout(&kit).await;
    assert_eq!(
        kit.ends.server_told(),
        Vec::<String>::new(),
        "never reached"
    );
}

#[tokio::test]
async fn ends_a_reconnection_at_the_attempt_whose_timeout_its_clock_cannot_arm_whatever_its_delay()
{
    for delay in [Duration::ZERO, Duration::from_secs(1)] {
        let (kit, clock) = Kit::told().await;
        let client = kit.client();

        client_life::within(kit.connect(&client, ConnectWith::default()))
            .await
            .expect("connected");
        clock.refuses();

        let refused = client_life::within(
            client
                .reconnect(&reconnecting((delay, 3)))
                .expect("let through"),
        )
        .await;

        assert!(
            matches!(&refused, Err(TransportError::Refused(refusal)) if refusal.message() == REFUSAL),
            "{delay:?}: {refused:?}"
        );
        assert_eq!(attempts(&client), 2, "one attempt, {delay:?}");
        assert_eq!(client.ready_state(), ReadyState::Closed, "{delay:?}");
    }
}

#[tokio::test]
async fn fails_a_connect_by_the_first_of_its_ends_to_come_cancelled_disposed_or_timed_out() {
    let (kit, clock) = Kit::told().await;

    client_life::fails_by_the_first_of_its_ends(&kit, &kit.ends.clock).await;
    client_life::fails_disposed_by_its_clock(&kit, &clock).await;
    assert_eq!(kit.ends.clock.dues(), [], "no timer left");
}

#[tokio::test]
async fn keeps_the_refusal_a_connect_already_read_when_its_client_is_disposed_after_it() {
    let ends = Ends::unstarted();
    let (client, _) = ends.client();
    let connecting = client.connect(&MemoryTransportClientConnectOptions {
        timeout: Some(TIMEOUT),
        ..MemoryTransportClientConnectOptions::new(ends.server.clone())
    });

    // * its refusal read, its caller not told yet
    ends.clock.settle().await;

    let disposed = client.dispose();
    let refused = connecting.await.expect_err("its server not started");

    disposed.await.expect("disposed");
    assert_eq!(
        refused.to_string(),
        "the in-memory transport server is uninitialized, not open"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
}

#[tokio::test]
async fn fails_a_connect_cancelled_as_it_opens_its_client_closed_and_never_opens_past_its_cancel() {
    let kit = Kit::started().await;
    let signal = CancellationToken::new();

    kit.ends
        .server
        .listen(Arc::new(client_life::CancelAsDrawn(signal.clone())));
    client_life::is_cancelled_as_it_opens(&kit, signal).await;
    kit.ends.server.stop().await.expect("stopped");

    for end in ["cancel", "dispose", "server"] {
        let kit = Kit::started().await;
        let client = kit.client();
        let heard = client_life::Heard::of(&client);
        let signal = CancellationToken::new();

        kit.ends
            .server
            .listen(Arc::new(ClosesAtOnce(kit.ends.server.clone())));
        kit.ends.server.listen(Arc::new(EndsAtClose {
            client: client.clone(),
            signal: signal.clone(),
            end,
        }));

        let outcome = client_life::within(kit.connect(
            &client,
            ConnectWith {
                signal: Some(signal),
                ..ConnectWith::default()
            },
        ))
        .await;

        kit.rested().await;
        assert_eq!(client.ready_state(), ReadyState::Closed);
        assert_eq!(heard.events(), Vec::<String>::new());
        assert_eq!(kit.held(), 0);
        let failed = outcome.expect_err("the connection did not open");

        match end {
            "cancel" => assert!(matches!(failed, TransportError::Cancelled { .. })),
            "dispose" => assert_eq!(
                failed.to_string(),
                "the transport client was disposed as it connected"
            ),
            _ => assert_eq!(
                failed.to_string(),
                "the in-memory transport server closed the connection as it opened"
            ),
        }
        kit.ends.server.stop().await.expect("stopped");
    }
}

// ! met by chance alone: a round's dispose crosses the opening or it does not, and none may fail
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dispose_as_its_connect_opens_leaves_no_connection_open_behind_it() {
    let kit = Kit::started().await;
    let crossing = client_life::from_another_worker(&kit).await;

    kit.rested().await;
    kit.ends.server_told();

    let opened = client_life::is_crossed_by_its_dispose(&kit, (5_000, crossing)).await;
    let clean = kit
        .ends
        .server_told()
        .iter()
        .filter(|told| told.starts_with("closed") && told.ends_with("true"))
        .count();

    assert!(clean >= opened, "{clean} clean ends for {opened} opened");
    assert_eq!(kit.held(), 0, "none held");
}

// what its client reads as its server hears its close
struct ReadsAtClose {
    client: MemoryTransportClient,
    read: Arc<Mutex<Vec<ReadyState>>>,
}

impl ServerListener for ReadsAtClose {
    fn on_close(&self, _was_clean: bool, _connection_handle: &ConnectionHandle) {
        locked(&self.read).push(self.client.ready_state());
    }
}

#[tokio::test]
async fn reads_closed_as_its_server_hears_its_close_never_closing() {
    let ends = Ends::started().await;
    let (client, _) = ends.connected((None, None)).await;
    let read: Arc<Mutex<Vec<ReadyState>>> = Arc::default();

    ends.server.listen(Arc::new(ReadsAtClose {
        client: client.clone(),
        read: Arc::clone(&read),
    }));

    let closing = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .expect("open");

    assert_eq!(client.ready_state(), ReadyState::Closed, "at once");
    closing.await;
    ends.clock.settle().await;
    assert_eq!(*locked(&read), [ReadyState::Closed], "as its server heard");
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed still");
}

struct EndsAtClose {
    client: MemoryTransportClient,
    signal: CancellationToken,
    end: &'static str,
}

impl ServerListener for EndsAtClose {
    fn on_close(&self, _clean: bool, _handle: &ConnectionHandle) {
        match self.end {
            "cancel" => self.signal.cancel(),
            "dispose" => drop(self.client.dispose()),
            _ => {}
        }
    }
}

// closes each connection as it comes
struct ClosesAtOnce(crate::memory::MemoryTransportServer);

impl ServerListener for ClosesAtOnce {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        drop(self.0.send(message_of(b"early", None), connection_handle));
        drop(self.0.close(connection_handle));
    }
}

// ! met by chance alone: a round's close crosses the opening or it does not, and none may be lost
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_of_its_server_s_as_its_connect_opens_leaves_no_client_open_behind_it() {
    let kit = Kit::started().await;

    kit.ends
        .server
        .listen(Arc::new(ClosesAtOnce(kit.ends.server.clone())));

    let mut open = 0_usize;
    let mut opened = 0_usize;

    for _round in 0..20_000 {
        let client = kit.client();
        let connecting = kit.connect(
            &client,
            ConnectWith {
                signal: None,
                timeout: Some(TIMEOUT),
            },
        );

        if client_life::within(connecting).await.is_ok() {
            opened = opened.saturating_add(1);
            kit.rested().await;

            if client.ready_state() == ReadyState::Open {
                open = open.saturating_add(1);
            }
        }
    }

    assert_eq!((open, opened > 0), (0, true), "{opened} opened");
}
