//! The client's tests: the layers it builds over its transport, on its transport's clock.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use super::{Client, ClientOptions};
use crate::envelope::constants::RouterSide;
use crate::failures::errors::TransportError;
use crate::memory::{
    MemoryTransportClient, MemoryTransportClientConnectOptions, MemoryTransportClientOptions,
    MemoryTransportServer, MemoryTransportServerOptions,
};
use crate::router::types::{BoxFuture, ConnectionHandle, RouterError, TransportMessage};
use crate::runtime::clock::SharedClock;
use crate::testing::SteppingClock;
use crate::testing::acting::{
    self, ActingClient, ITS_OWN, RefusingClock, UNANSWERED, UNCLEARED, call_of_client, settled,
};
use crate::testing::client_life::within;
use crate::testing::scripted::{Disposing, ScriptedClient, ScriptedConnectOptions, envelope_of};
use crate::transport::{
    ClientListener, ClientTransport, Connect, ReadyState, RouterClientTransport, ServerListener,
    ServerTransport, TransportClientDisconnectOptions, TransportClientReconnectOptions,
};

// a client's dispose, to wait for
type Disposed = BoxFuture<Result<(), RouterError>>;

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// no façade of a transport, nor a router a builder makes, on this side: its router is built on its
// transport, on that transport's clock
#[tokio::test]
async fn runs_its_router_on_its_transports_clock_which_a_facade_is_given_through_its_transports_options_and_refuses_a_router_on_another()
 {
    let clock: SharedClock = SteppingClock::new(crate::testing::instants::new_year());
    let transport = ScriptedClient::new(Arc::clone(&clock));
    let client = Client::new(
        Arc::<ScriptedClient>::clone(&transport),
        &ClientOptions::default(),
    )
    .expect("a client");
    assert!(Arc::ptr_eq(&client.router().clock(), &clock));
    client.dispose().await.expect("disposed");
}

// a pair's server answers echo with its payload
fn serve_echo(pair: &crate::testing::pair::Pair) {
    use crate::envelope::payloads::TextCodec;
    use crate::service::manager::{RequestResolverDependencies, Response};
    use crate::testing::pair::echo;

    pair.server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(|request, response: Response<TextCodec>| {
            response.answer(request.payload)
        }))
        .expect("echo registered");
}

// what echo answers `text` through `client`'s services, or the failure's detail
async fn echoed<T: ClientTransport>(client: &Client<T>, text: &str) -> Result<String, String> {
    use crate::envelope::payloads::TextCodec;
    use crate::failures::errors::CallError;
    use crate::service::manager::{RequestDependencies, RequestOptions};
    use crate::testing::pair::echo;

    let call = client
        .services()
        .get_request(&echo(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("echo asked")
        .call(text.to_owned(), &RequestOptions::default())
        .expect("a call");

    match crate::testing::patience(core::time::Duration::from_secs(10), call)
        .await
        .expect("answered in time")
    {
        Ok(answer) => Ok(answer),
        Err(CallError::Failure(failure)) => Err(failure.detail().to_owned()),
        Err(other) => Err(other.to_string()),
    }
}

// no factory of a layer on this side: its router is built on its transport, its services on its
// router
#[tokio::test]
async fn builds_its_router_on_its_transport_and_its_services_on_its_router() {
    use crate::testing::pair::{Pair, PairOptions};

    let pair = Pair::connected(
        crate::testing::instants::new_year(),
        &PairOptions::default(),
    )
    .await
    .expect("a pair connected");
    serve_echo(&pair);
    let transport = pair.client.router().transport();

    assert!(
        core::ptr::addr_eq(Arc::as_ptr(&transport), pair.client.transport()),
        "its router's transport is its own"
    );
    assert_eq!(echoed(&pair.client, "hello").await, Ok("hello".to_owned()));
    pair.client.dispose().await.expect("disposed");
}

// no factory of a router on this side: the limits its options give are its router's own
#[tokio::test]
async fn builds_its_router_with_the_limits_given_its_own_or_the_factory_given_for_it() {
    use crate::router::types::RouterLimitsOptions;
    use crate::testing::pair::{Pair, PairOptions};

    let pair = Pair::connected(
        crate::testing::instants::new_year(),
        &PairOptions {
            client: Some(ClientOptions {
                limits: Some(RouterLimitsOptions {
                    maximum_payload_bytes: Some(8),
                    ..RouterLimitsOptions::default()
                }),
                ..ClientOptions::default()
            }),
            ..PairOptions::default()
        },
    )
    .await
    .expect("a pair connected");
    serve_echo(&pair);
    assert_eq!(pair.client.router().limits().maximum_payload_bytes, 8);
    assert_eq!(
        echoed(&pair.client, "much too long").await,
        Err("a payload is 8 bytes at most, not 13".to_owned())
    );
    pair.client.dispose().await.expect("disposed");
}

// ── Its dispose (spec 9.0, 9.1, 15.15; decision 0059) ─────────────────────────────────────────

// a client over a scripted transport, on a stepping clock
fn scripted() -> (
    Arc<SteppingClock>,
    Arc<ScriptedClient>,
    Client<ScriptedClient>,
) {
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let transport = ScriptedClient::new(shared);
    let client = Client::new(
        Arc::<ScriptedClient>::clone(&transport),
        &ClientOptions::default(),
    )
    .expect("a client");

    (clock, transport, client)
}

// what a call made through `client`'s services settles with, or its failure in words
fn echo_call<T: ClientTransport>(
    client: &Client<T>,
    text: &str,
) -> crate::service::manager::ServiceCall<String> {
    use crate::envelope::payloads::TextCodec;
    use crate::service::manager::{RequestDependencies, RequestOptions};
    use crate::testing::pair::echo;

    client
        .services()
        .get_request(&echo(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("echo asked")
        .call(text.to_owned(), &RequestOptions::default())
        .expect("a call")
}

async fn outcome_of(call: crate::service::manager::ServiceCall<String>) -> Result<String, String> {
    crate::testing::patience(core::time::Duration::from_secs(10), call)
        .await
        .expect("settled in time")
        .map_err(|error| error.to_string())
}

// what a server's in-memory transport heard of its one client: each envelope's kind, and its close
#[derive(Default)]
struct Heard {
    heard: Mutex<Vec<String>>,
    handle: Mutex<Option<ConnectionHandle>>,
}

impl ServerListener for Heard {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        *locked(&self.handle) = Some(Arc::clone(connection_handle));
    }

    fn on_message(&self, message: TransportMessage, _connection_handle: &ConnectionHandle) {
        let kind = envelope_of(&message.data, RouterSide::Server).kind();

        locked(&self.heard).push(format!("{kind:?}").to_lowercase());
    }

    fn on_close(&self, _was_clean: bool, _connection_handle: &ConnectionHandle) {
        locked(&self.heard).push("close".to_owned());
    }
}

// what a client's transport told of its closes
#[derive(Default)]
struct Closes(Mutex<Vec<(bool, bool)>>);

impl ClientListener for Closes {
    fn on_close(&self, was_clean: bool, is_quick: bool) {
        locked(&self.0).push((was_clean, is_quick));
    }
}

// a client connected over the in-memory transport to a server's transport, which answers nothing
// and hears each envelope's kind and its close
struct Served {
    clock: Arc<SteppingClock>,
    server: MemoryTransportServer,
    heard: Arc<Heard>,
    client: Client<MemoryTransportClient>,
    transport: MemoryTransportClient,
}

impl Served {
    async fn connected() -> Self {
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
        let server = MemoryTransportServer::new(&MemoryTransportServerOptions {
            clock: Some(Arc::clone(&shared)),
            runtime: None,
            procedures: None,
        })
        .expect("a server");
        let heard = Arc::new(Heard::default());

        server.listen(Arc::<Heard>::clone(&heard));
        server.start().await.expect("started");

        let transport = MemoryTransportClient::new(&MemoryTransportClientOptions {
            clock: Some(shared),
        })
        .expect("a transport");
        let client =
            Client::new(Arc::new(transport.clone()), &ClientOptions::default()).expect("a client");
        let connecting = client.connect(&MemoryTransportClientConnectOptions::new(server.clone()));

        clock.settle().await;
        connecting.await.expect("connected");

        Self {
            clock,
            server,
            heard,
            client,
            transport,
        }
    }

    fn heard(&self) -> Vec<String> {
        locked(&self.heard.heard).clone()
    }

    // hands the client bytes that are no envelope, which its router reports
    fn send_no_envelope(&self) {
        let handle = locked(&self.heard.handle)
            .clone()
            .expect("a connection drawn");

        drop(
            ServerTransport::send(
                &self.server,
                TransportMessage {
                    data: Bytes::from_static(&[0xff, 0xff, 0xff]),
                    ..TransportMessage::default()
                },
                &handle,
            )
            .expect("sent"),
        );
    }
}

// spec 9.0, 9.1; decision 0059: its router lets go first, then its transport is disposed, even
// while its router's turn is held up, on a runtime whose other worker is free to run ahead
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_dispose_takes_the_layers_apart_in_reverse_the_router_lets_go_then_the_transport_closes()
{
    let (_clock, transport, client) = scripted();
    let errors: Arc<Mutex<Vec<String>>> = Arc::default();
    let erring = Arc::clone(&errors);

    client
        .router()
        .on_error(Arc::new(move |error: &RouterError| {
            locked(&erring).push(error.to_string());
        }));
    assert_eq!(transport.listener_count(), 1, "its router listens");
    crate::testing::patience(core::time::Duration::from_secs(10), client.dispose())
        .await
        .expect("disposed in time")
        .expect("disposed");

    assert_eq!(
        transport.disposes(),
        [0],
        "its transport disposed once, its router no longer listening"
    );
    assert!(locked(&errors).is_empty(), "{:?}", locked(&errors));

    // * disposed within a turn of its router's, which then holds its worker: its transport waits
    // for its router's own dispose, which runs once that turn ended
    let (_clock, transport, client) = scripted();
    let disposing: Arc<Mutex<Vec<(Disposed, usize)>>> = Arc::default();
    let made = Arc::clone(&disposing);
    let (_held, holding) = std::sync::mpsc::channel::<()>();
    let holding = Mutex::new(holding);
    let (held_client, held_transport) = (client.clone(), Arc::clone(&transport));

    client
        .router()
        .on_error(Arc::new(move |_error: &RouterError| {
            let mut made = locked(&made);

            if made.is_empty() {
                let disposed = held_client.dispose();

                // ! a task spawned after the dispose's own moves that one out of this worker's
                // LIFO slot, where no other worker could take it, to its queue, where one can
                drop(crate::testing::spawn(async {}));
                // ! its turn held 300 ms, nothing ever sent: a dispose that did not wait for its
                // router's would reach its transport meanwhile, from the other worker
                locked(&holding)
                    .recv_timeout(core::time::Duration::from_millis(300))
                    .ok();
                made.push((disposed, held_transport.disposes().len()));
            }
        }));
    transport.deliver_message(&TransportMessage {
        data: Bytes::from_static(&[0xff, 0xff, 0xff]),
        ..TransportMessage::default()
    });

    let (disposed, disposed_within) =
        crate::testing::patience(core::time::Duration::from_secs(10), async {
            loop {
                let popped = locked(&disposing).pop();

                if let Some(popped) = popped {
                    break popped;
                }

                crate::testing::yield_now().await;
            }
        })
        .await
        .expect("told in time");

    assert_eq!(
        disposed_within, 0,
        "its transport not disposed within its router's turn"
    );
    disposed.await.expect("disposed");
    assert_eq!(
        transport.disposes(),
        [0],
        "then disposed, its router let go"
    );
}

// spec 9.1
#[tokio::test]
async fn a_call_made_just_before_a_client_s_dispose_goes_then_its_transport_closes() {
    let served = Served::connected().await;
    let calling = echo_call(&served.client, "made");
    let disposing = served.client.dispose();

    served.clock.settle().await;
    disposing.await.expect("disposed");
    served.clock.settle().await;

    assert_eq!(
        served.heard(),
        ["request", "close"],
        "the call went, then the close"
    );
    assert_eq!(
        outcome_of(calling).await,
        Err("the router was disposed before the answer".to_owned()),
        "rejected as disposed, never as closed"
    );
    served.server.stop().await.expect("stopped");
}

// spec 9.0, 9.1: what its router's error listener makes is taken in a later turn, the call before
// the dispose, whose transport closes once the call went
#[tokio::test]
async fn a_call_made_just_before_a_client_s_dispose_within_a_telling_goes_then_its_transport_closes()
 {
    // * the control: the same bytes, a call and no dispose, the connection kept
    let control = Served::connected().await;
    let calls: Arc<Mutex<Vec<crate::service::manager::ServiceCall<String>>>> = Arc::default();
    let calling = Arc::clone(&calls);
    let caller = control.client.clone();

    control
        .client
        .router()
        .on_error(Arc::new(move |_error: &RouterError| {
            let mut calling = locked(&calling);

            if calling.is_empty() {
                calling.push(echo_call(&caller, "made"));
            }
        }));
    control.send_no_envelope();
    control.clock.settle().await;

    assert_eq!(locked(&calls).len(), 1, "told, and its call made");
    assert_eq!(control.heard(), ["request"], "the call went");
    assert_eq!(
        control.transport.ready_state(),
        ReadyState::Open,
        "its connection kept"
    );
    control.client.dispose().await.expect("disposed");
    control.server.stop().await.expect("stopped");

    // the same, the client disposed within the telling after its call
    let served = Served::connected().await;
    let made: Arc<Mutex<Vec<crate::service::manager::ServiceCall<String>>>> = Arc::default();
    let making = Arc::clone(&made);
    let disposings: Arc<Mutex<Vec<Disposed>>> = Arc::default();
    let disposing = Arc::clone(&disposings);
    let client = served.client.clone();

    served
        .client
        .router()
        .on_error(Arc::new(move |_error: &RouterError| {
            let mut making = locked(&making);

            if making.is_empty() {
                making.push(echo_call(&client, "made"));
                drop(making);
                locked(&disposing).push(client.dispose());
            }
        }));
    served.send_no_envelope();
    served.clock.settle().await;

    let disposed = locked(&disposings)
        .pop()
        .expect("disposed within the telling");

    disposed.await.expect("disposed");
    served.clock.settle().await;

    assert_eq!(
        served.heard(),
        ["request", "close"],
        "the call went, then the close"
    );

    let call = locked(&made).pop().expect("its call made");

    assert_eq!(
        outcome_of(call).await,
        Err("the router was disposed before the answer".to_owned()),
        "rejected as disposed, never as closed"
    );
    served.server.stop().await.expect("stopped");
}

// spec 15.15: the memory transport's close waits on nothing, so the second comes in the same turn
#[tokio::test]
async fn a_client_s_second_dispose_settles_with_the_first_its_transport_closing_once() {
    let served = Served::connected().await;
    let closes = Arc::new(Closes::default());

    served.transport.listen(Arc::<Closes>::clone(&closes));

    let first = served.client.dispose();
    let second = served.client.dispose();

    served.clock.settle().await;
    first.await.expect("the first disposed");
    second.await.expect("the second disposed");
    // * past a second on its clock, which a later close would be told within
    served
        .clock
        .advance(core::time::Duration::from_millis(1001))
        .await;
    served.clock.settle().await;

    assert_eq!(served.heard(), ["close"], "one close at its server");
    assert_eq!(
        *locked(&closes.0),
        [(true, false)],
        "one close at its client"
    );
    served.server.stop().await.expect("stopped");
}

// a transport whose dispose panics as it is called, a scripted one's otherwise
#[derive(Debug)]
struct PanickingDispose(Arc<ScriptedClient>);

impl RouterClientTransport for PanickingDispose {
    fn send(&self, message: TransportMessage) -> Result<crate::transport::Sent, RouterError> {
        self.0.send(message)
    }

    fn listen(&self, listener: Arc<dyn ClientListener>) {
        self.0.listen(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ClientListener>) {
        self.0.unlisten(listener);
    }

    fn pause(&self) {
        self.0.pause();
    }

    fn resume(&self) {
        self.0.resume();
    }

    fn clock(&self) -> SharedClock {
        self.0.clock()
    }

    fn ready_state(&self) -> ReadyState {
        self.0.ready_state()
    }
}

impl ClientTransport for PanickingDispose {
    type ConnectOptions = ScriptedConnectOptions;

    fn connect(&self, options: &ScriptedConnectOptions) -> Connect {
        self.0.connect(options)
    }

    fn reconnect(
        &self,
        options: &TransportClientReconnectOptions,
    ) -> Result<BoxFuture<Result<(), TransportError>>, TransportError> {
        self.0.reconnect(options)
    }

    fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        panic!("the transport would not dispose");
    }
}

// decision 0059: what its transport's dispose failed or panicked with, its router disposed all the
// same; a second dispose settles with the first, its transport's dispose called once
#[tokio::test]
async fn a_client_s_dispose_gives_what_its_transport_s_dispose_failed_with_its_router_disposed_all_the_same()
 {
    let (_clock, transport, client) = scripted();

    transport.dispose_as(Disposing::Failing(RouterError::Disconnected(
        "the transport would not close".to_owned(),
    )));

    let first = client.dispose();
    let second = client.dispose();

    for disposed in [first.await, second.await] {
        assert_eq!(
            disposed.map_err(|error| error.to_string()),
            Err("the transport would not close".to_owned()),
            "its transport's failure"
        );
    }
    assert_eq!(transport.disposes().len(), 1, "its transport disposed once");
    assert_eq!(
        outcome_of(echo_call(&client, "after")).await,
        Err("the router was disposed".to_owned()),
        "its router disposed all the same"
    );

    // * a transport's dispose that panics, as the application's code may
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let panicking = Arc::new(PanickingDispose(ScriptedClient::new(shared)));
    let client = Client::new(panicking, &ClientOptions::default()).expect("a client");
    let disposed = client.dispose().await.map_err(|error| error.to_string());

    assert_eq!(
        disposed,
        Err("a transport panicked: the transport would not dispose".to_owned()),
        "its transport's panic"
    );
    assert_eq!(
        outcome_of(echo_call(&client, "after")).await,
        Err("the router was disposed".to_owned()),
        "its router disposed all the same"
    );
}

// TypeScript's and C#'s are their façades'; the connect goes through the concrete transport, the
// scripted one's own open
#[tokio::test]
async fn connects_disconnects_and_reconnects_through_its_transport_with_the_options_given() {
    let (_clock, transport, client) = scripted();
    let unclean = TransportClientDisconnectOptions {
        is_clean: Some(false),
        ..TransportClientDisconnectOptions::default()
    };

    let host = ScriptedConnectOptions {
        host: Some("h".to_owned()),
    };

    client.connect(&host).await.expect("connected");
    assert_eq!(transport.connects(), [host], "the options given");
    transport.ready_as(ReadyState::Open);
    client.disconnect(&unclean).expect("disconnected").await;
    assert_eq!(transport.disconnections(), [unclean], "the options given");

    // the signal given reaches the transport, which refuses to start
    let cancelled = CancellationToken::new();

    cancelled.cancel();
    assert!(
        matches!(
            client.reconnect(&TransportClientReconnectOptions {
                signal: Some(cancelled),
                ..TransportClientReconnectOptions::default()
            }),
            Err(TransportError::Cancelled { .. })
        ),
        "refused, its signal cancelled already"
    );
    client
        .reconnect(&TransportClientReconnectOptions {
            maximum_attempts: Some(1),
            ..TransportClientReconnectOptions::default()
        })
        .expect("reconnecting")
        .await
        .expect("reconnected");

    let reconnections = transport.reconnections();

    assert_eq!(
        reconnections
            .iter()
            .map(|reconnection| reconnection.maximum_attempts)
            .collect::<Vec<_>>(),
        [None, Some(1)],
        "the options given"
    );
    assert!(
        reconnections
            .iter()
            .all(|reconnection| reconnection.signal.is_some()),
        "each with a signal its dispose cancels"
    );
    client.dispose().await.expect("disposed");
}

// spec 15.15: its application's misuse, refused by the client itself whatever its transport holds
#[tokio::test]
async fn refuses_a_connect_or_a_reconnect_made_once_its_dispose_was_called_its_transport_never_asked()
 {
    for ready in [ReadyState::Closed, ReadyState::Open] {
        let (_clock, transport, client) = scripted();

        transport.ready_as(ready);

        let refused = async || {
            let connected = client.connect(&ScriptedConnectOptions::default()).await;
            let reconnected = client
                .reconnect(&TransportClientReconnectOptions::default())
                .map(drop);

            for refused in [connected, reconnected] {
                assert!(
                    matches!(&refused, Err(TransportError::Refused(refusal)) if refusal.to_string() == "the client is disposed"),
                    "{refused:?}"
                );
            }
        };
        let disposing = client.dispose();

        refused().await;
        disposing.await.expect("disposed");
        refused().await;
        assert_eq!(transport.connects(), [], "its transport never asked");
        assert_eq!(
            transport.reconnections().len(),
            0,
            "its transport never asked"
        );
    }
}

// spec 15.15: nothing opens once its dispose was called
#[tokio::test]
async fn a_dispose_ends_a_transport_that_holds_no_connection_within_its_call_a_connect_under_way_with_it()
 {
    for ready in [
        ReadyState::Uninitialized,
        ReadyState::Connecting,
        ReadyState::Reconnecting,
        ReadyState::Closed,
    ] {
        let (_clock, transport, client) = scripted();

        transport.ready_as(ready);

        let disposing = client.dispose();

        assert_eq!(transport.disposes().len(), 1, "{ready:?}, within the call");
        disposing.await.expect("disposed");
        assert_eq!(transport.disposes().len(), 1, "{ready:?}, once");
    }

    let server =
        MemoryTransportServer::new(&MemoryTransportServerOptions::default()).expect("a server");

    server.start().await.expect("started");

    let transport =
        MemoryTransportClient::new(&MemoryTransportClientOptions::default()).expect("a transport");
    let client = Client::new(Arc::new(transport), &ClientOptions::default()).expect("a client");
    let connecting = client.connect(&MemoryTransportClientConnectOptions::new(server.clone()));
    let disposing = client.dispose();

    assert_ne!(client.transport().ready_state(), ReadyState::Connecting);
    disposing.await.expect("disposed");

    // * it opened before the call, or never does
    if let Err(failed) = connecting.await {
        assert_eq!(
            failed.to_string(),
            "the transport client was disposed as it connected"
        );
    }

    assert_eq!(client.transport().ready_state(), ReadyState::Closed);
    server.stop().await.expect("stopped");
}

// an application's transport, whose connect is a future that starts nothing until it is polled
#[tokio::test]
async fn a_connect_dropped_as_it_is_made_goes_on_over_a_transport_its_application_writes() {
    let (_clock, transport, client) = scripted();

    drop(client.connect(&ScriptedConnectOptions::default()));
    within(async {
        while transport.opened() == 0 {
            crate::runtime::platform::yield_now().await;
        }
    })
    .await;
    client.dispose().await.expect("disposed");
}

// decision 0059: one type for the clients of several transports, which does all but connect
#[tokio::test]
async fn is_held_as_a_client_of_any_transport_which_disposes_of_its_own() {
    let (_clock, transport, client) = scripted();
    let held: Client = client.clone().into();

    held.dispose().await.expect("disposed");
    assert_eq!(transport.disposes().len(), 1, "its transport's, once");
    client.dispose().await.expect("settled with the first");
    assert_eq!(transport.disposes().len(), 1, "one life for both");
}

// decision 0059
#[tokio::test]
async fn a_dispose_cancels_a_reconnection_under_way_and_a_token_given_still_cancels_it_too() {
    let (_clock, transport, client) = scripted();
    let (_other_clock, other_transport, other) = scripted();
    let signal = CancellationToken::new();

    transport.hold_reconnections(true);
    other_transport.hold_reconnections(true);

    // its own token never cancelled: the dispose cancels it all the same
    let kept = CancellationToken::new();
    let by_dispose = client
        .reconnect(&TransportClientReconnectOptions::default())
        .expect("reconnecting");
    let by_dispose_given_a_token = client
        .reconnect(&TransportClientReconnectOptions {
            signal: Some(kept.clone()),
            ..TransportClientReconnectOptions::default()
        })
        .expect("reconnecting");
    let by_signal = other
        .reconnect(&TransportClientReconnectOptions {
            signal: Some(signal.clone()),
            ..TransportClientReconnectOptions::default()
        })
        .expect("reconnecting");

    client.dispose().await.expect("disposed");
    signal.cancel();

    for (reconnecting, why) in [
        (by_dispose, "cancelled by its dispose"),
        (
            by_dispose_given_a_token,
            "cancelled by its dispose, its own token kept",
        ),
        (by_signal, "cancelled by its signal"),
    ] {
        let reconnected =
            crate::testing::patience(core::time::Duration::from_secs(10), reconnecting)
                .await
                .expect("settled in time");

        assert!(
            matches!(reconnected, Err(TransportError::Cancelled { .. })),
            "{why}: {reconnected:?}"
        );
    }
    assert!(!kept.is_cancelled(), "the token given left as it was");
    assert!(
        other_transport.disposes().is_empty(),
        "the other not disposed"
    );
    other.dispose().await.expect("disposed");
}

// spec 15.15, decision 0059
#[tokio::test]
async fn a_dispose_ends_a_reconnection_under_way_as_it_is_made() {
    let (_clock, transport, client) = scripted();

    transport.hold_reconnections(true);

    let reconnecting = client
        .reconnect(&TransportClientReconnectOptions::default())
        .expect("reconnecting");
    let handed = transport
        .reconnections()
        .pop()
        .and_then(|reconnection| reconnection.signal)
        .expect("the signal handed to its transport");

    let disposing = client.dispose();

    // * its signal cancelled before the dispose settles, so its transport starts no attempt after it
    assert!(handed.is_cancelled(), "cancelled as the dispose is made");
    disposing.await.expect("disposed");

    let reconnected = crate::testing::patience(core::time::Duration::from_secs(10), reconnecting)
        .await
        .expect("settled in time");

    assert!(
        matches!(reconnected, Err(TransportError::Cancelled { .. })),
        "cancelled by its dispose: {reconnected:?}"
    );
}

#[tokio::test]
async fn client_diagnostics_name_its_limits_without_its_credentials_or_transport() {
    let mut options = ClientOptions {
        credential: Some(crate::router::types::RequestCredential::Elsewhere(
            "private bearer".to_owned(),
        )),
        ..ClientOptions::default()
    };
    assert_eq!(format!("{options:?}"), "ClientOptions { limits: None, .. }");
    options.limits = Some(crate::router::types::RouterLimitsOptions::default());
    assert_eq!(
        format!("{options:?}"),
        format!("ClientOptions {{ limits: {:?}, .. }}", options.limits)
    );
    let clock: SharedClock = SteppingClock::new(crate::testing::instants::new_year());
    let client = Client::new(ScriptedClient::new(clock), &options).expect("a client");
    assert_eq!(format!("{client:?}"), "Client { .. }");
    client.dispose().await.expect("disposed");
}

// decision 0003
#[tokio::test]
async fn a_client_disposes_of_all_it_holds_though_its_transport_throws_as_it_is_let_go_of_and_fails_with_it()
 {
    // its transport's own dispose failing too, or its clock's cancels panicking: the first failure
    // is the one given
    for (does_its_close_fail, is_refusing) in [(false, false), (true, false), (false, true)] {
        let said = format!("its close failing {does_its_close_fail}, refusing {is_refusing}");
        let clock = RefusingClock::new();
        let transport = ActingClient::new(Arc::<RefusingClock>::clone(&clock));
        let client = Client::new(
            Arc::<ActingClient>::clone(&transport),
            &ClientOptions::default(),
        )
        .expect("a client");
        let heard = acting::Heard::of_client(client.router());
        let waiting = call_of_client(client.router());

        clock.stepping.settle().await;
        transport.unlistening.panics("its own");
        clock.refuse(is_refusing);

        if does_its_close_fail {
            transport.disposed.gives(|| {
                Box::pin(async { Err(RouterError::Disconnected("the close".to_owned())) })
            });
        }

        for _ in 0..2 {
            assert_eq!(
                settled(client.dispose()).await,
                Err(ITS_OWN.to_owned()),
                "{said}"
            );
        }

        clock.stepping.settle().await;

        let failed = settled(waiting).await;

        if is_refusing {
            failed.expect_err("failed as its router ended");
            assert_eq!(heard.words(), [UNCLEARED], "{said}");
        } else {
            assert_eq!(failed, Err(UNANSWERED.to_owned()), "{said}");
            assert!(heard.words().is_empty(), "{said}: {heard:?}");
        }

        assert_eq!(transport.disposed.asked(), 1, "disposed once, {said}");
    }
}

#[test]
fn takes_its_own_transport_s_connect_options_alone() {
    let consumer = crate::testing::surface::Consumer::new();
    consumer.accepts("pub fn check(client: &bead::Client<bead::MemoryTransportClient>, options: &bead::MemoryTransportClientConnectOptions) { drop(client.connect(options)); }");
    consumer.refuses(
        "pub fn check(client: &bead::Client<bead::MemoryTransportClient>, options: &bead::BrokerTransportClientConnectOptions) { drop(client.connect(options)); }",
        ("E0308", "mismatched types"),
    );
    consumer.refuses(
        "pub fn check(client: &bead::Client, options: &bead::MemoryTransportClientConnectOptions) { drop(client.connect(options)); }",
        ("E0599", "method"),
    );
}
