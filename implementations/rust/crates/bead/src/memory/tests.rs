//! The in-memory transport's tests (spec 15.13): what each end hands the other and when, the
//! credential it carries, the handles its server draws, how a close and a stop are told, a
//! transfer carried under its routers' credit, a connect given up, and a reconnection.

use core::time::Duration;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use super::{
    MemoryTransportClient, MemoryTransportClientConnectOptions, MemoryTransportClientOptions,
    MemoryTransportServer, MemoryTransportServerOptions, TRANSPORT_MEMORY,
};
use crate::client::ClientOptions;
use crate::envelope::payloads::{RawCodec, TextCodec};
use crate::envelope::{Credential, Envelope, RequestHeader};
use crate::failures::errors::{ProgrammerError, Refusal, TransportError};
use crate::failures::failure::ProcedureAddress;
use crate::router::types::{
    BoxFuture, BrokerClientAddress, ClientAddress, ConnectionHandle, IpClientAddress, RouterError,
    RouterLimitsOptions, TransportMessage,
};
use crate::runtime::clock::SharedClock;
use crate::runtime::duration::{DurationRefusal, NEVER};
use crate::server::ServerOptions;
use crate::service::identity::IdentityRefusal;
use crate::service::manager::{
    RequestDependencies, RequestOptions, RequestResolverDependencies, Response,
};
use crate::testing::SteppingClock;
use crate::testing::hexadecimal;
use crate::testing::pair::{Pair, PairOptions, echo};
use crate::transport::{
    ClientListener, ClientTransport, ReadyState, RouterClientTransport, ServerListener,
    ServerTransport, TransportClientDisconnectOptions, TransportClientReconnectDelay,
    TransportClientReconnectOptions, TransportServerClient,
};

mod lifecycle;
mod reconnection;
mod server_connections;

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// the client's address `text` says: an IP address, or a participant's id
fn known_as(text: &str) -> ClientAddress {
    text.parse().map_or_else(
        |_| ClientAddress::Broker(BrokerClientAddress::new(text, "BROKER")),
        |address| ClientAddress::Ip(IpClientAddress::new(address)),
    )
}

type Told = Arc<Mutex<Vec<String>>>;

// what a server's listener hears, each told as a line
struct AtServer {
    told: Told,
}

impl ServerListener for AtServer {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        locked(&self.told).push(format!("connection {connection_handle}"));
    }

    fn on_message(&self, message: TransportMessage, connection_handle: &ConnectionHandle) {
        locked(&self.told).push(format!(
            "heard {} on {connection_handle} carrying {:?} from {:?} {:?}",
            hexadecimal::text_of(&message.data),
            message.credential,
            message.client_address.as_ref().map(ClientAddress::text),
            message.port
        ));
    }

    fn on_close(&self, was_clean: bool, connection_handle: &ConnectionHandle) {
        locked(&self.told).push(format!("closed {connection_handle} {was_clean}"));
    }

    fn on_error(&self, error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
        locked(&self.told).push(format!("error {error} on {connection_handle:?}"));
    }
}

// what a client's listener hears, each told as a line
struct AtClient {
    told: Told,
}

impl ClientListener for AtClient {
    fn on_message(&self, message: TransportMessage) {
        locked(&self.told).push(format!(
            "heard {} carrying {:?}",
            hexadecimal::text_of(&message.data),
            message.credential
        ));
    }

    fn on_close(&self, was_clean: bool, is_quick: bool) {
        locked(&self.told).push(format!("closed {was_clean} {is_quick}"));
    }

    fn on_reconnect(&self) {
        locked(&self.told).push("reconnect".to_owned());
    }

    fn on_error(&self, error: &RouterError) {
        locked(&self.told).push(format!("error {error}"));
    }
}

// a server's listener that runs what a test gives it as each connection is drawn
struct OnConnection<F>(F);

impl<F: Fn(&ConnectionHandle) + Send + Sync> ServerListener for OnConnection<F> {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        (self.0)(connection_handle);
    }
}

// a client's listener that runs what a test gives it as each message comes
struct OnMessage<F>(F);

impl<F: Fn(&TransportMessage) + Send + Sync> ClientListener for OnMessage<F> {
    fn on_message(&self, message: TransportMessage) {
        (self.0)(&message);
    }
}

// a client's listener that runs what a test gives it as each reconnection starts
struct OnReconnect<F>(F);

impl<F: Fn() + Send + Sync> ClientListener for OnReconnect<F> {
    fn on_reconnect(&self) {
        (self.0)();
    }
}

/// A server started and a client of it, on one stepping clock, each told to a list of its own.
struct Ends {
    clock: Arc<SteppingClock>,
    shared: SharedClock,
    server: MemoryTransportServer,
    at_server: Told,
}

impl Ends {
    async fn started() -> Self {
        let ends = Self::unstarted();

        ends.server.start().await.expect("started");

        ends
    }

    // a server not started yet, its listener told
    fn unstarted() -> Self {
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
        let server = MemoryTransportServer::new(&MemoryTransportServerOptions {
            clock: Some(Arc::clone(&shared)),
            runtime: None,
            procedures: None,
        })
        .expect("a server");
        let at_server: Told = Arc::default();

        server.listen(Arc::new(AtServer {
            told: Arc::clone(&at_server),
        }));

        Self {
            clock,
            shared,
            server,
            at_server,
        }
    }

    fn client(&self) -> (MemoryTransportClient, Told) {
        let client = MemoryTransportClient::new(&MemoryTransportClientOptions {
            clock: Some(Arc::clone(&self.shared)),
        })
        .expect("a client");
        let told: Told = Arc::default();

        client.listen(Arc::new(AtClient {
            told: Arc::clone(&told),
        }));

        (client, told)
    }

    async fn connected(
        &self,
        (address, port): (Option<&str>, Option<u16>),
    ) -> (MemoryTransportClient, Told) {
        let (client, told) = self.client();
        let connecting = client.connect(&MemoryTransportClientConnectOptions {
            client_address: address.map(known_as),
            port,
            ..MemoryTransportClientConnectOptions::new(self.server.clone())
        });

        self.clock.settle().await;
        connecting.await.expect("connected");

        (client, told)
    }

    // what the server was told since the last time asked
    fn server_told(&self) -> Vec<String> {
        core::mem::take(&mut *locked(&self.at_server))
    }
}

fn taken(told: &Told) -> Vec<String> {
    core::mem::take(&mut *locked(told))
}

fn message_of(bytes: &'static [u8], credential: Option<&str>) -> TransportMessage {
    TransportMessage {
        data: Bytes::from_static(bytes),
        credential: credential.map(str::to_owned),
        ..TransportMessage::default()
    }
}

const FIRST: &str = "type=MEMORY;ip=local;ordinal=1";

// a platform's shape: a Rust `Bytes` is never changed once made, so a sender's buffer is its own
// once sent with no copy to show it
// spec 15.13, 15.15
#[tokio::test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test slices its own fixed payload at offsets within its length"
)]
async fn hands_each_envelope_on_whole_once_and_in_order_in_a_later_turn_than_its_send() {
    let ends = Ends::started().await;
    let (client, at_client) = ends.connected((None, None)).await;
    let handle: ConnectionHandle = Arc::from(FIRST);

    ends.server_told();

    for bytes in [&[1_u8, 2, 3][..], &[4], &[5, 6]] {
        client
            .send(TransportMessage {
                data: Bytes::copy_from_slice(bytes),
                ..TransportMessage::default()
            })
            .expect("sent");
    }

    // a view on a larger buffer crosses as its own bytes alone
    let pool = Bytes::from_static(&[9, 11, 12, 9]);

    client
        .send(TransportMessage {
            data: pool.slice(1..3),
            ..TransportMessage::default()
        })
        .expect("sent");

    for bytes in [&[7_u8][..], &[8, 9], &[10]] {
        ends.server
            .send(
                TransportMessage {
                    data: Bytes::copy_from_slice(bytes),
                    ..TransportMessage::default()
                },
                &handle,
            )
            .expect("sent");
    }

    // * nothing within the send
    assert!(
        locked(&ends.at_server).is_empty(),
        "the server heard nothing within the sends"
    );
    assert!(
        locked(&at_client).is_empty(),
        "the client heard nothing within the sends"
    );

    ends.clock.settle().await;

    assert_eq!(
        ends.server_told(),
        ["01 02 03", "04", "05 06", "0B 0C"]
            .map(|bytes| format!("heard {bytes} on {FIRST} carrying None from None None")),
        "each once, whole and in order"
    );
    assert_eq!(
        taken(&at_client),
        [
            "heard 07 carrying None",
            "heard 08 09 carrying None",
            "heard 0A carrying None"
        ],
        "each once, whole and in order"
    );
}

// a server's listener that runs what a test gives it as each message comes
struct OnServerMessage<F>(F);

impl<F: Fn(&TransportMessage, &ConnectionHandle) + Send + Sync> ServerListener
    for OnServerMessage<F>
{
    fn on_message(&self, message: TransportMessage, connection_handle: &ConnectionHandle) {
        (self.0)(&message, connection_handle);
    }
}

// spec 15.13: in the order it was sent, its close after what it sent before, whatever turn sends
// it; both other sides queue a later turn at the tail
#[tokio::test]
async fn an_envelope_or_a_close_a_listener_of_the_transport_sends_within_its_turn_comes_behind_what_was_sent_before_it()
 {
    for closes in [false, true] {
        let ends = Ends::started().await;
        let server = ends.server.clone();

        ends.server.listen(Arc::new(OnServerMessage(
            move |message: &TransportMessage, handle: &ConnectionHandle| {
                if message.data.as_ref() != [0xFF] {
                    return;
                }

                // * within the turn that hands the server its client's trigger
                if closes {
                    drop(server.close(handle));
                } else {
                    server.send(message_of(&[2], None), handle).expect("sent");
                }
            },
        )));

        let (client, at_client) = ends.connected((None, None)).await;
        let handle: ConnectionHandle = Arc::from(FIRST);

        // the trigger, then the server's first: both queued before either is handed on
        client.send(message_of(&[0xFF], None)).expect("sent");
        ends.server
            .send(message_of(&[1], None), &handle)
            .expect("sent");
        ends.clock.settle().await;

        assert_eq!(
            taken(&at_client),
            if closes {
                ["heard 01 carrying None", "closed false false"]
            } else {
                ["heard 01 carrying None", "heard 02 carrying None"]
            },
            "what was sent first heard first, closes {closes}"
        );
    }
}

// the ELSEWHERE that stands for it, through both routers, the conversations play in memory
// spec 15.13
#[tokio::test]
async fn carries_the_credential_a_request_presents_beside_it_and_none_toward_its_client() {
    const CARRIED: &str = "Interop sub=ada";

    let ends = Ends::started().await;
    let (client, at_client) = ends.connected((None, None)).await;
    let handle: ConnectionHandle = Arc::from(FIRST);

    ends.server_told();

    // any field value, as POST /bead carries one; none toward a client, whatever it is given
    assert!(client.carries(CARRIED), "a field value carried");
    assert!(client.carries("Bearer mF_9.B5f-4.1JqM"), "a bearer carried");
    assert!(
        !client.carries(" Bearer x"),
        "a field that starts with a space not"
    );
    assert!(
        !ends.server.carries_credential(&handle),
        "none toward its client"
    );
    assert!(client.is_secure(), "the client off the clear");
    assert!(ends.server.is_secure(&handle), "the server off the clear");

    client.send(message_of(&[1], Some(CARRIED))).expect("sent");
    client.send(message_of(&[2], None)).expect("sent");

    // an empty field carries none
    client.send(message_of(&[3], Some(""))).expect("sent");
    ends.server
        .send(message_of(&[4], Some(CARRIED)), &handle)
        .expect("sent");

    // one no field carries is refused before it goes, the connection kept
    let refused = client
        .send(message_of(&[5], Some("Interop\nsub=ada")))
        .err()
        .map(|error| error.to_string());

    assert!(
        refused.as_deref().is_some_and(|refusal| refusal
            .starts_with("a credential holds visible ASCII, spaces and tabs alone")),
        "refused: {refused:?}"
    );

    ends.clock.settle().await;

    assert_eq!(
        ends.server_told(),
        [
            format!("heard 01 on {FIRST} carrying Some(\"{CARRIED}\") from None None"),
            format!("heard 02 on {FIRST} carrying None from None None"),
            format!("heard 03 on {FIRST} carrying None from None None"),
        ],
        "carried beside its request"
    );
    assert_eq!(
        taken(&at_client),
        ["heard 04 carrying None"],
        "none toward its client"
    );
    assert_eq!(
        client.ready_state(),
        ReadyState::Open,
        "the connection kept"
    );
}

// spec 15.13
#[tokio::test]
async fn hands_its_router_the_address_and_the_port_its_client_gave_as_it_connected() {
    let ends = Ends::started().await;
    let (given, _) = ends
        .connected((Some("2001:0DB8:0:0:0:0:0:7"), Some(50_123)))
        .await;
    let (none, _) = ends.connected((None, None)).await;

    ends.server_told();
    given.send(message_of(&[1], None)).expect("sent");
    none.send(message_of(&[2], None)).expect("sent");
    ends.clock.settle().await;

    assert_eq!(
        ends.server_told(),
        [
            "heard 01 on type=MEMORY;ip=2001:db8::7;ordinal=1 carrying None from Some(\"2001:db8::7\") Some(50123)",
            "heard 02 on type=MEMORY;ip=local;ordinal=2 carrying None from None None",
        ],
        "each with what its client gave"
    );

    // each read by its fields, its activity the instant its envelope came on the server's clock
    let delivered = Some(crate::testing::instants::new_year());

    assert_eq!(
        ends.server.clients(),
        [
            TransportServerClient {
                connection_handle: Arc::from("type=MEMORY;ip=2001:db8::7;ordinal=1"),
                address: "2001:db8::7".to_owned(),
                port: Some(50_123),
                last_activity: delivered,
                transport_type: TRANSPORT_MEMORY,
            },
            TransportServerClient {
                connection_handle: Arc::from("type=MEMORY;ip=local;ordinal=2"),
                address: "local".to_owned(),
                port: None,
                last_activity: delivered,
                transport_type: TRANSPORT_MEMORY,
            },
        ],
        "its clients, as they connected"
    );

    // * and its router tells an access it refuses by them (spec 13.12): one with no verifier
    // refuses the ELSEWHERE it was handed, and tells who asked, and nothing of who gave none
    let routed = Ends::started().await;
    let server =
        crate::server::Server::new(Arc::new(routed.server.clone()), &ServerOptions::default())
            .expect("a server");
    let told = Arc::new(Mutex::new(Vec::new()));
    let telling = Arc::clone(&told);

    server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(|_, response: Response<TextCodec>| {
            response.answer("ran".to_owned())
        }))
        .expect("echo registered");
    server.router().on_access_refused(Arc::new(move |refusal| {
        locked(&telling).push((refusal.address.clone(), refusal.port));
    }));

    let (given, _) = routed.connected((Some("198.51.100.4"), Some(61_000))).await;
    let (none, _) = routed.connected((None, None)).await;
    let asked = crate::testing::scripted::bytes_of(&Envelope::Request {
        header: RequestHeader {
            call_id: 1,
            service_id: 2,
            procedure_id: 1,
            destination_id: None,
            opens_subscription: false,
            paced: false,
            total: None,
            credential: Some(Credential::Elsewhere),
        },
        payload: Bytes::new(),
    });

    for client in [&given, &none] {
        client
            .send(TransportMessage {
                data: asked.clone(),
                ..TransportMessage::default()
            })
            .expect("sent");
    }
    routed.clock.settle().await;

    assert_eq!(
        *locked(&told),
        [
            (Some("198.51.100.4".to_owned()), Some(61_000)),
            (None, None)
        ],
        "each refusal with what its client gave"
    );
}

// spec 15.13
#[tokio::test]
async fn draws_a_handle_of_type_memory_for_each_connect_and_gives_none_twice() {
    let ends = Ends::started().await;
    let (first, _) = ends.connected((Some("127.0.0.1"), Some(50_001))).await;
    let (_second, _) = ends.connected((None, None)).await;
    let (third, _) = ends.connected((Some("::1"), None)).await;

    // a client connected again is a new connection, drawn at the next rank; so is one after a stop
    // and a start, which reset no rank
    drop(
        first
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("closed"),
    );
    ends.clock.settle().await;

    let again = first.connect(&MemoryTransportClientConnectOptions {
        client_address: Some(known_as("127.0.0.1")),
        port: Some(50_001),
        ..MemoryTransportClientConnectOptions::new(ends.server.clone())
    });

    ends.clock.settle().await;
    again.await.expect("connected again");
    ends.server.stop().await.expect("stopped");
    ends.clock.settle().await;
    ends.server.start().await.expect("started again");

    let after = third.connect(&MemoryTransportClientConnectOptions::new(
        ends.server.clone(),
    ));

    ends.clock.settle().await;
    after.await.expect("connected after a start");

    let drawn: Vec<String> = ends
        .server_told()
        .into_iter()
        .filter_map(|line| line.strip_prefix("connection ").map(str::to_owned))
        .collect();

    assert_eq!(
        drawn,
        [
            "type=MEMORY;ip=127.0.0.1;ordinal=1",
            "type=MEMORY;ip=local;ordinal=2",
            "type=MEMORY;ip=::1;ordinal=3",
            "type=MEMORY;ip=127.0.0.1;ordinal=4",
            "type=MEMORY;ip=local;ordinal=5",
        ],
        "each drawn once, at the next rank"
    );

    // * an address names the connection: what no handle could name is refused before anything
    // moves
    let (named, _) = ends.client();

    for address in ["", "a;ordinal=1", "a b"] {
        let refused = named
            .connect(&MemoryTransportClientConnectOptions {
                client_address: Some(known_as(address)),
                ..MemoryTransportClientConnectOptions::new(ends.server.clone())
            })
            .await
            .expect_err("an address no handle names");

        assert!(
            refused
                .to_string()
                .starts_with("an in-memory connect's client address"),
            "refused for its address: {refused}"
        );
    }

    assert_eq!(
        named.ready_state(),
        ReadyState::Uninitialized,
        "nothing moved"
    );
}

// spec 15.13
#[tokio::test]
async fn tells_the_other_end_of_a_close_in_a_later_turn_the_closer_s_clean() {
    let ends = Ends::started().await;
    let (client, at_client) = ends.connected((None, None)).await;

    ends.server_told();

    // the client closes: its own close in its call, clean as told; its server's in a later turn,
    // after what it sent before, clean as the closer's
    client.send(message_of(&[1], None)).expect("sent");
    drop(
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("closed"),
    );

    assert_eq!(
        taken(&at_client),
        ["closed true false"],
        "its own close within its call"
    );
    assert!(
        locked(&ends.at_server).is_empty(),
        "its server's in a later turn"
    );

    ends.clock.settle().await;

    assert_eq!(
        ends.server_told(),
        [
            format!("heard 01 on {FIRST} carrying None from None None"),
            format!("closed {FIRST} true"),
        ],
        "after what it sent, clean as the closer's"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");

    // the server closes: its client's close in a later turn, after what it sent before, unclean,
    // as a close of the peer's
    let (closed, at_closed) = ends.connected((None, None)).await;
    let handle: ConnectionHandle = Arc::from("type=MEMORY;ip=local;ordinal=2");

    ends.server_told();
    ends.server
        .send(message_of(&[2], None), &handle)
        .expect("sent");

    let closing = ends.server.close(&handle);

    assert!(
        locked(&at_closed).is_empty(),
        "its client told nothing within the close"
    );

    ends.clock.settle().await;

    assert!(closing.await, "it held the connection");
    assert_eq!(
        taken(&at_closed),
        ["heard 02 carrying None", "closed false false"],
        "after what it sent, unclean"
    );
    assert_eq!(
        ends.server_told(),
        [format!("closed {handle} true")],
        "its own close, clean"
    );
    assert_eq!(
        closed.ready_state(),
        ReadyState::Closed,
        "the client closed"
    );
    assert!(
        !ends.server.close(&handle).await,
        "a close of what it no longer holds"
    );

    // a close told unclean is told so at its server
    let (unclean, at_unclean) = ends.connected((None, None)).await;

    ends.server_told();
    drop(
        unclean
            .disconnect(&TransportClientDisconnectOptions {
                is_clean: Some(false),
                is_quick: None,
            })
            .expect("closed"),
    );

    assert_eq!(
        taken(&at_unclean),
        ["closed false false"],
        "unclean at its own end"
    );

    ends.clock.settle().await;

    assert_eq!(
        ends.server_told(),
        ["closed type=MEMORY;ip=local;ordinal=3 false"],
        "unclean at its server"
    );
}

// spec 15.13
#[tokio::test]
async fn closes_each_connection_as_it_stops_and_takes_no_connect_after() {
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let server = MemoryTransportServer::new(&MemoryTransportServerOptions {
        clock: Some(Arc::clone(&shared)),
        runtime: None,
        procedures: None,
    })
    .expect("a server");
    let client_of = || {
        MemoryTransportClient::new(&MemoryTransportClientOptions {
            clock: Some(Arc::clone(&shared)),
        })
        .expect("a client")
    };
    let (first, second) = (client_of(), client_of());

    // a connect before its start fails before anything goes
    let early = first
        .connect(&MemoryTransportClientConnectOptions::new(server.clone()))
        .await
        .expect_err("refused before its start");

    assert_eq!(
        early.to_string(),
        "the in-memory transport server is uninitialized, not open",
        "said why"
    );

    let told: Told = Arc::default();

    server.listen(Arc::new(AtServer {
        told: Arc::clone(&told),
    }));
    first.listen(Arc::new(AtClient {
        told: Arc::clone(&told),
    }));
    second.listen(Arc::new(AtClient {
        told: Arc::clone(&told),
    }));
    server.start().await.expect("started");

    for client in [&first, &second] {
        let connecting = client.connect(&MemoryTransportClientConnectOptions::new(server.clone()));

        clock.settle().await;
        connecting.await.expect("connected");
    }

    locked(&told).clear();
    server.stop().await.expect("stopped");
    clock.settle().await;

    assert_eq!(
        taken(&told),
        [
            "closed type=MEMORY;ip=local;ordinal=1 true",
            "closed type=MEMORY;ip=local;ordinal=2 true",
            "closed false false",
            "closed false false",
        ],
        "each closed as it stops"
    );
    assert_eq!(
        (
            server.ready_state(),
            first.ready_state(),
            second.ready_state()
        ),
        (ReadyState::Closed, ReadyState::Closed, ReadyState::Closed),
        "all closed"
    );
    assert!(server.clients().is_empty(), "no connection held");

    let late = first
        .connect(&MemoryTransportClientConnectOptions::new(server.clone()))
        .await
        .expect_err("refused once stopped");

    assert_eq!(
        late.to_string(),
        "the in-memory transport server is closed, not open",
        "said why"
    );
    assert_eq!(first.ready_state(), ReadyState::Closed, "the client closed");
}

// spec 15.13
#[tokio::test]
async fn carries_a_transfer_under_its_routers_credit() {
    // an envelope of 64 bytes at most at both ends: 300 bytes cross as a transfer each way
    let limits = RouterLimitsOptions {
        chunk_bytes: Some(64),
        maximum_envelope_bytes: Some(64),
        window_bytes: Some(128),
        ..RouterLimitsOptions::default()
    };
    let mut server = ServerOptions::default();
    let mut client = ClientOptions::default();

    server.limits = Some(limits.clone());
    client.limits = Some(limits);

    let options = PairOptions {
        server: Some(server),
        client: Some(client),
        ..PairOptions::default()
    };

    let pair = Pair::connected(crate::testing::instants::new_year(), &options)
        .await
        .expect("a pair connected");
    let kinds: Arc<Mutex<Vec<String>>> = Arc::default();
    let seeing = Arc::clone(&kinds);

    pair.server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(RawCodec, RawCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(|request, response: Response<RawCodec>| {
            response.answer(request.payload)
        }))
        .expect("echo registered");
    pair.client.router().on_debug(Arc::new(
        move |direction: crate::debug::DebugDirection, traced: &crate::debug::TracedEnvelope| {
            locked(&seeing).push(format!("{} {:?}", direction.as_str(), traced.header.kind()));
        },
    ));

    let payload = Bytes::from(
        (0..300_u16)
            .map(|index| u8::try_from(index % 251).unwrap_or(0))
            .collect::<Vec<u8>>(),
    );
    let call = pair
        .client
        .services()
        .get_request(&echo(), RequestDependencies::new(RawCodec, RawCodec))
        .expect("echo asked")
        .call(payload.clone(), &RequestOptions::default())
        .expect("echo called");

    pair.settle().await;

    let echoed = crate::testing::patience(Duration::from_secs(10), call)
        .await
        .expect("answered within its patience")
        .expect("echo answered");

    assert_eq!(echoed, payload, "its payload, whole, both ways");

    let kinds = locked(&kinds).clone();

    for kind in ["tx Chunk", "rx Credit", "rx Chunk", "tx Credit"] {
        assert!(
            kinds.iter().any(|seen| seen == kind),
            "{kind} crossed: {kinds:?}"
        );
    }

    assert!(
        locked(&pair.server_reports).is_empty() && locked(&pair.client_reports).is_empty(),
        "nothing reported"
    );
}

// spec 15.15
#[tokio::test]
async fn gives_up_a_connect_its_dispose_its_token_or_its_clock_ends_before_its_server_drew_it() {
    let ends = Ends::started().await;

    let (timed, _) = ends.client();
    let timeout = Duration::from_secs(1);
    let connecting = timed.connect(&MemoryTransportClientConnectOptions {
        timeout: Some(timeout),
        ..MemoryTransportClientConnectOptions::new(ends.server.clone())
    });
    ends.clock.tick(timeout);
    ends.clock.settle().await;
    assert!(
        matches!(connecting.await, Err(TransportError::TimedOut(duration)) if duration == timeout)
    );
    assert_eq!(timed.ready_state(), ReadyState::Closed);
    assert!(ends.server.clients().is_empty(), "no connection is held");

    // its token cancelled before its server drew it
    let (cancelled, _) = ends.client();
    let token = CancellationToken::new();
    let connecting = cancelled.connect(&MemoryTransportClientConnectOptions {
        signal: Some(token.clone()),
        ..MemoryTransportClientConnectOptions::new(ends.server.clone())
    });

    token.cancel();
    ends.clock.settle().await;

    assert!(connecting.await.is_err(), "given up by its token");

    // disposed before its server drew it
    let (disposed, _) = ends.client();
    let connecting = disposed.connect(&MemoryTransportClientConnectOptions::new(
        ends.server.clone(),
    ));

    disposed.drop_all();
    ends.clock.settle().await;

    let refused = connecting.await.expect_err("given up by its dispose");

    assert_eq!(
        refused.to_string(),
        "the transport client was disposed as it connected",
        "said why"
    );
    ends.clock.settle().await;

    // what its server drew of either is closed at once, and none is held
    assert!(ends.server.clients().is_empty(), "no connection held");
    assert_ne!(
        cancelled.ready_state(),
        ReadyState::Open,
        "the cancelled one not open"
    );
    assert_ne!(
        disposed.ready_state(),
        ReadyState::Open,
        "the disposed one not open"
    );
}

// a client of a server never started, its first connect failed and kept for its reconnection
async fn never_started() -> (Arc<SteppingClock>, MemoryTransportClient) {
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let server = MemoryTransportServer::new(&MemoryTransportServerOptions {
        clock: Some(Arc::clone(&shared)),
        runtime: None,
        procedures: None,
    })
    .expect("a server");
    let client = MemoryTransportClient::new(&MemoryTransportClientOptions {
        clock: Some(shared),
    })
    .expect("a client");

    assert!(
        client
            .connect(&MemoryTransportClientConnectOptions::new(server.clone()))
            .await
            .is_err(),
        "its server never started"
    );

    (clock, client)
}

fn reconnecting((delay, maximum_attempts): (Duration, u32)) -> TransportClientReconnectOptions {
    TransportClientReconnectOptions {
        delay: Some(TransportClientReconnectDelay::Fixed(delay)),
        maximum_attempts: Some(maximum_attempts),
        ..TransportClientReconnectOptions::default()
    }
}

#[tokio::test]
async fn rejects_with_a_reconnect_error_carrying_the_last_failure_as_cause_ending_closed() {
    let (clock, client) = never_started().await;
    let reconnection = client
        .reconnect(&reconnecting((Duration::from_secs(1), 2)))
        .expect("a reconnection");

    assert_eq!(
        client.ready_state(),
        ReadyState::Reconnecting,
        "reconnecting as it is asked"
    );

    let reconnected = crate::testing::spawn(reconnection);

    clock.settle().await;
    clock.advance(Duration::from_secs(1)).await;

    let refused = reconnected.await.expect("its reconnection ended");

    assert!(
        matches!(
            &refused,
            Err(TransportError::Reconnect(error))
                if error.attempts() == 2 && std::error::Error::source(error).is_some()
        ),
        "out of its two attempts, the last one's failure its cause: {refused:?}"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
}

#[tokio::test]
async fn refuses_a_second_reconnection_leaving_the_first_alone() {
    let (clock, client) = never_started().await;
    let first = crate::testing::spawn(
        client
            .reconnect(&reconnecting((Duration::from_secs(1), 2)))
            .expect("a reconnection"),
    );

    clock.settle().await;

    assert!(
        matches!(
            client.reconnect(&TransportClientReconnectOptions::default()),
            Err(TransportError::Refused(_))
        ),
        "a second refused"
    );
    assert_eq!(
        client.ready_state(),
        ReadyState::Reconnecting,
        "the first goes on"
    );

    clock.advance(Duration::from_secs(1)).await;

    assert!(
        matches!(
            first.await.expect("its reconnection ended"),
            Err(TransportError::Reconnect(_))
        ),
        "the first ran its course"
    );
}

// a listener that panics at each event it is told, at either end
struct Breaking;

impl ServerListener for Breaking {
    fn on_connection(&self, _connection_handle: &ConnectionHandle) {
        panic!("a listener broke");
    }

    fn on_message(&self, _message: TransportMessage, _connection_handle: &ConnectionHandle) {
        panic!("a listener broke");
    }

    fn on_close(&self, _was_clean: bool, _connection_handle: &ConnectionHandle) {
        panic!("a listener broke");
    }
}

impl ClientListener for Breaking {
    fn on_close(&self, _was_clean: bool, _is_quick: bool) {
        panic!("a listener broke");
    }

    fn on_reconnect(&self) {
        panic!("a listener broke");
    }
}

const SECOND: &str = "type=MEMORY;ip=local;ordinal=2";

const BROKE: &str = "error a listener panicked: a listener broke";

type Reconnection = Result<BoxFuture<Result<(), TransportError>>, TransportError>;

// what a reconnection's refusal says, or none when it was made
fn refusal_of(reconnection: Reconnection) -> Option<String> {
    reconnection.err().map(|refused| refused.to_string())
}

// spec 15.13
#[tokio::test]
async fn hears_what_its_server_sent_before_the_connection_opened_once_it_has_in_its_order() {
    let ends = Ends::started().await;
    let server = ends.server.clone();

    // * sent in the turn its server draws it, before its client opened: heard once it has, in
    // order
    ends.server
        .listen(Arc::new(OnConnection(move |handle: &ConnectionHandle| {
            server.send(message_of(&[1], None), handle).expect("sent");
            server.send(message_of(&[2], None), handle).expect("sent");
        })));

    let (client, at_client) = ends.connected((None, None)).await;

    ends.clock.settle().await;

    assert_eq!(
        taken(&at_client),
        ["heard 01 carrying None", "heard 02 carrying None"],
        "heard once open, in its order"
    );
    assert_eq!(client.ready_state(), ReadyState::Open, "open");
}

// spec 15.13, 15.15
#[tokio::test]
async fn fails_a_connect_its_server_closed_as_it_opened_what_it_sent_before_unheard() {
    let ends = Ends::started().await;
    let server = ends.server.clone();

    // * sent and closed in the turn its server draws it, before its client opened
    ends.server
        .listen(Arc::new(OnConnection(move |handle: &ConnectionHandle| {
            server.send(message_of(&[1], None), handle).expect("sent");
            drop(server.close(handle));
        })));

    let (client, at_client) = ends.client();
    let connecting = client.connect(&MemoryTransportClientConnectOptions::new(
        ends.server.clone(),
    ));

    ends.clock.settle().await;

    let refused = connecting.await.expect_err("closed as it opened");

    assert!(
        matches!(refused, TransportError::Connect(_)),
        "a connect's error: {refused:?}"
    );
    assert_eq!(
        refused.to_string(),
        "the in-memory transport server closed the connection as it opened",
        "said why"
    );

    ends.clock.settle().await;

    assert!(taken(&at_client).is_empty(), "nothing heard, no close told");
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert!(ends.server.clients().is_empty(), "no connection held");
}

// spec 15.13, 15.15
#[tokio::test]
async fn closes_at_once_unclean_a_connection_its_server_draws_once_a_dispose_gave_up_on_its_connect()
 {
    let ends = Ends::started().await;
    let (client, at_client) = ends.client();
    let (server, disposed) = (ends.server.clone(), client.clone());

    // * its dispose in the turn its server draws the connection, before its client opened; what
    // its server sends after goes unheard
    ends.server
        .listen(Arc::new(OnConnection(move |handle: &ConnectionHandle| {
            disposed.drop_all();
            server.send(message_of(&[1], None), handle).expect("sent");
        })));

    let connecting = client.connect(&MemoryTransportClientConnectOptions::new(
        ends.server.clone(),
    ));

    ends.clock.settle().await;

    let refused = connecting.await.expect_err("disposed as it connected");

    assert_eq!(
        refused.to_string(),
        "the transport client was disposed as it connected",
        "said why"
    );

    ends.clock.settle().await;

    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert_eq!(
        ends.server_told(),
        [
            format!("connection {FIRST}"),
            format!("closed {FIRST} false")
        ],
        "closed at once, unclean"
    );
    assert!(taken(&at_client).is_empty(), "nothing heard");
    assert!(ends.server.clients().is_empty(), "no connection held");
}

// spec 15.15: what a connect draws as it ends is let go, its server told the close of its
// connection, its client's last handle let go within that turn too
#[tokio::test]
async fn a_connect_given_up_its_client_let_go_as_its_server_draws_it_leaves_no_connection_held() {
    let ends = Ends::started().await;
    let (client, at_client) = ends.client();
    let held = Arc::new(Mutex::new(Some(client.clone())));
    let giving_up = Arc::clone(&held);

    // * its dispose in the turn its server draws the connection, then its last handle let go
    ends.server
        .listen(Arc::new(OnConnection(move |_handle: &ConnectionHandle| {
            let client = locked(&giving_up).take();

            if let Some(client) = client {
                client.drop_all();
            }
        })));

    let connecting = client.connect(&MemoryTransportClientConnectOptions::new(
        ends.server.clone(),
    ));

    drop(client);
    ends.clock.settle().await;

    assert!(locked(&held).is_none(), "its last handle let go");
    assert_eq!(
        connecting
            .await
            .expect_err("disposed as it connected")
            .to_string(),
        "the transport client was disposed as it connected",
        "said why"
    );

    ends.clock.settle().await;

    assert_eq!(
        ends.server_told(),
        [
            format!("connection {FIRST}"),
            format!("closed {FIRST} false")
        ],
        "closed at once, unclean"
    );
    assert!(taken(&at_client).is_empty(), "nothing heard");
    assert!(ends.server.clients().is_empty(), "no connection held");
}

// a platform's shape: a message's data is bytes, so what is no bytes is no message to send; a
// text message is no envelope, refused as it is sent (spec 15.2)
// debugging 9.7
#[tokio::test]
async fn refuses_a_send_or_a_disconnect_unless_open_and_a_send_of_what_is_no_bytes() {
    let ends = Ends::started().await;
    let (client, _) = ends.client();

    // * never connected: nothing to send on, nor to close; its send refused by its ready state
    let unsent = client
        .send(message_of(&[1], None))
        .expect_err("never connected");

    assert!(
        matches!(&unsent, RouterError::ReadyState(refusal) if refusal.got() == ReadyState::Uninitialized),
        "its ready state's refusal: {unsent:?}"
    );
    assert_eq!(
        unsent.to_string(),
        "the transport client is uninitialized, not open",
        "said why"
    );

    let unclosed = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .map(drop)
        .expect_err("never connected");

    assert!(
        matches!(unclosed, TransportError::ReadyState(_)),
        "a ready state's error: {unclosed:?}"
    );
    assert_eq!(
        unclosed.to_string(),
        "the transport client is uninitialized, not open",
        "said why"
    );

    ends.clock.settle().await;

    assert!(ends.server_told().is_empty(), "nothing reached its server");
    assert_eq!(
        client.ready_state(),
        ReadyState::Uninitialized,
        "nothing moved"
    );

    // * open: a text refused before anything goes, ahead of its credential, its connection kept
    let connecting = client.connect(&MemoryTransportClientConnectOptions::new(
        ends.server.clone(),
    ));

    ends.clock.settle().await;
    connecting.await.expect("connected");
    ends.server_told();

    let text = client
        .send(TransportMessage {
            data: Bytes::from_static(b"hi"),
            credential: Some(" padded".to_owned()),
            is_text: true,
            ..TransportMessage::default()
        })
        .expect_err("a text");

    assert_eq!(
        misuse_of(&text).as_deref(),
        Some("an in-memory connection carries envelopes, as bytes"),
        "a misuse: {text:?}"
    );
    client.send(message_of(&[2], None)).expect("kept");
    ends.clock.settle().await;
    assert_eq!(
        ends.server_told(),
        [format!("heard 02 on {FIRST} carrying None from None None")],
        "the bytes alone heard"
    );

    // * closed: its send a disconnection, its disconnect refused by its ready state
    drop(
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("open"),
    );

    let unsent = client.send(message_of(&[3], None)).expect_err("closed");

    assert!(
        matches!(&unsent, RouterError::Disconnected(reason) if reason == "the transport client is closed, not open"),
        "a disconnection: {unsent:?}"
    );

    let unclosed = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .map(drop)
        .expect_err("closed");

    assert!(
        matches!(&unclosed, TransportError::ReadyState(refusal) if refusal.got() == ReadyState::Closed),
        "a ready state's error: {unclosed:?}"
    );
}

// the misuse a send's refusal stands for, by its words
fn misuse_of(error: &RouterError) -> Option<String> {
    let RouterError::Other(error) = error else {
        return None;
    };

    error
        .downcast_ref::<ProgrammerError>()
        .map(ToString::to_string)
}

// what a send in a state gives: sent, its ready state's refusal or a disconnection
fn sent_in(sent: Result<crate::transport::Sent, RouterError>) -> String {
    match sent {
        Ok(_) => "sent".to_owned(),
        Err(RouterError::ReadyState(refusal)) => format!("ready state {}", refusal.got().name()),
        Err(RouterError::Disconnected(reason)) => format!("disconnected: {reason}"),
        Err(other) => format!("other: {other}"),
    }
}

// debugging 9.7
// * CLOSING is left out: its disconnect passes it within its call, closed as it returns
#[tokio::test]
async fn refuses_a_send_by_its_ready_state_before_the_open_and_as_a_disconnection_after_it_in_each_state_it_holds()
 {
    let ends = Ends::unstarted();
    let (client, _) = ends.client();
    let mut told = Vec::new();

    // never connected
    told.push((
        "UNINITIALIZED",
        sent_in(client.send(message_of(&[1], None))),
    ));

    // a connect its server, not started, refuses: closed
    client
        .connect(&MemoryTransportClientConnectOptions::new(
            ends.server.clone(),
        ))
        .await
        .expect_err("its server not started");
    told.push((
        "CLOSED, failed",
        sent_in(client.send(message_of(&[1], None))),
    ));

    // a reconnection's wait held on the clock
    let reconnecting = crate::testing::spawn(
        client
            .reconnect(&TransportClientReconnectOptions {
                delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_millis(
                    60,
                ))),
                ..TransportClientReconnectOptions::default()
            })
            .expect("reconnecting"),
    );

    ends.clock.settle().await;
    assert_eq!(client.ready_state(), ReadyState::Reconnecting);
    told.push(("RECONNECTING", sent_in(client.send(message_of(&[1], None)))));
    ends.server.start().await.expect("started");
    ends.clock.advance(Duration::from_millis(60)).await;
    reconnecting.await.expect("joined").expect("reconnected");
    told.push(("OPEN", sent_in(client.send(message_of(&[1], None)))));

    // closed by its own disconnect
    drop(
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("open"),
    );
    told.push(("CLOSED", sent_in(client.send(message_of(&[1], None)))));

    // a connect its server holds until a later turn of its pipe
    let connecting = client.connect(&MemoryTransportClientConnectOptions::new(
        ends.server.clone(),
    ));

    assert_eq!(client.ready_state(), ReadyState::Connecting);
    told.push(("CONNECTING", sent_in(client.send(message_of(&[1], None)))));
    ends.clock.settle().await;
    connecting.await.expect("connected");

    told.extend(dispose_state_cases().await);

    assert_eq!(
        told,
        [
            ("UNINITIALIZED", "ready state UNINITIALIZED".to_owned()),
            (
                "CLOSED, failed",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
            (
                "RECONNECTING",
                "disconnected: the transport client is reconnecting, not open".to_owned()
            ),
            ("OPEN", "sent".to_owned()),
            (
                "CLOSED",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
            ("CONNECTING", "ready state CONNECTING".to_owned()),
            (
                "fresh",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
            (
                "connecting",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
            (
                "reconnecting",
                "disconnected: the transport client is closed, not open".to_owned()
            ),
        ],
        "each state's"
    );
    client.drop_all();
    ends.server.stop().await.expect("stopped");
}

// spec 15.15, 1.4: each connect breaks one check and every one after it, and is refused in that
// check's words, moving nothing; its server is a handle and its port a `u16`, which nothing breaks
#[tokio::test]
async fn refuses_what_a_connect_is_given_in_15_15_s_order_the_first_that_fails() {
    let ends = Ends::started().await;
    let cancelled = CancellationToken::new();

    cancelled.cancel();

    for (broken, words) in [
        (0, "the transport client is disposed"),
        (
            1,
            "a connect's timeout is a duration of whole milliseconds from 1 to 2147483647, or Duration::MAX for never, not 0 milliseconds",
        ),
        (
            2,
            "an in-memory connect's client address is visible ASCII but ';', at least one character",
        ),
        (3, "the transport client is already open"),
    ] {
        let (client, _) = ends.connected((None, None)).await;

        if broken == 0 {
            drop(client.dispose());
        }

        let refused = client.connect(&MemoryTransportClientConnectOptions {
            timeout: (broken <= 1).then_some(Duration::ZERO),
            client_address: (broken <= 2).then(|| known_as(";")),
            signal: Some(cancelled.clone()),
            ..MemoryTransportClientConnectOptions::new(ends.server.clone())
        });

        if broken > 0 {
            assert_eq!(client.ready_state(), ReadyState::Open, "its state kept");
        }

        assert_eq!(
            refused.await.expect_err("refused").to_string(),
            words,
            "check {broken}"
        );
    }

    // * its signal alone: its state and the server a reconnection connects to kept
    let (client, _) = ends.connected((Some("kept"), None)).await;

    drop(
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("closed"),
    );
    ends.clock.settle().await;
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert_eq!(
        client
            .connect(&MemoryTransportClientConnectOptions {
                client_address: Some(known_as("other")),
                signal: Some(cancelled),
                ..MemoryTransportClientConnectOptions::new(ends.server.clone())
            })
            .await
            .expect_err("cancelled")
            .to_string(),
        "the connect was cancelled",
        "its signal last"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed still");

    let reconnecting = client
        .reconnect(&TransportClientReconnectOptions::default())
        .expect("a target kept");

    ends.clock.settle().await;
    reconnecting.await.expect("connected again");
    assert_eq!(
        ends.server
            .clients()
            .last()
            .map(|client| client.address.clone()),
        Some("kept".to_owned()),
        "to the address it kept"
    );
    ends.server.stop().await.expect("stopped");
}

// spec 15.13
#[tokio::test]
async fn refuses_a_reconnect_never_connected_and_a_connect_unless_closed_nothing_changed() {
    let ends = Ends::unstarted();
    let (client, _) = ends.client();
    let cancelled = CancellationToken::new();

    cancelled.cancel();

    // * never connected: nothing to connect again to
    assert_eq!(
        refusal_of(client.reconnect(&TransportClientReconnectOptions::default())).as_deref(),
        Some("the transport client was never connected"),
        "said why"
    );
    assert_eq!(client.ready_state(), ReadyState::Uninitialized);

    // its token cancelled already, and a server not started: refused, the first leaving its state
    // and its target as they were
    let refused = client
        .connect(&MemoryTransportClientConnectOptions {
            signal: Some(cancelled.clone()),
            ..MemoryTransportClientConnectOptions::new(ends.server.clone())
        })
        .await
        .expect_err("cancelled already");

    assert!(
        matches!(refused, TransportError::Cancelled { .. }),
        "cancelled: {refused:?}"
    );
    assert_eq!(client.ready_state(), ReadyState::Uninitialized, "as it was");
    assert_eq!(
        refusal_of(client.reconnect(&TransportClientReconnectOptions::default())).as_deref(),
        Some("the transport client was never connected"),
        "its target as it was"
    );

    let refused = client
        .connect(&MemoryTransportClientConnectOptions::new(
            ends.server.clone(),
        ))
        .await
        .expect_err("its server not started");

    assert_eq!(
        refused.to_string(),
        "the in-memory transport server is uninitialized, not open",
        "said why"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");

    // open: a second connect refused, and a reconnection whose token is cancelled already leaves
    // it open
    ends.server.start().await.expect("started");

    let connecting = client.connect(&MemoryTransportClientConnectOptions::new(
        ends.server.clone(),
    ));

    ends.clock.settle().await;
    connecting.await.expect("connected");

    let again = client
        .connect(&MemoryTransportClientConnectOptions::new(
            ends.server.clone(),
        ))
        .await
        .expect_err("open already");

    assert_eq!(
        again.to_string(),
        "the transport client is already open",
        "said why"
    );
    assert!(
        matches!(
            client
                .reconnect(&TransportClientReconnectOptions {
                    signal: Some(cancelled),
                    ..TransportClientReconnectOptions::default()
                })
                .err(),
            Some(TransportError::Cancelled { .. })
        ),
        "a reconnection cancelled already refused"
    );
    assert_eq!(client.ready_state(), ReadyState::Open, "still open");
    assert_eq!(ends.server.clients().len(), 1, "one connection held");
}

// spec 1.4
#[tokio::test]
async fn refuses_a_fixed_delay_out_of_bounds_as_reconnect_is_called_nothing_changed() {
    let ends = Ends::started().await;
    let (client, told) = ends.connected((None, None)).await;
    let cancelled = CancellationToken::new();
    let fixed = |delay: Duration| TransportClientReconnectOptions {
        delay: Some(TransportClientReconnectDelay::Fixed(delay)),
        signal: Some(cancelled.clone()),
        ..TransportClientReconnectOptions::default()
    };

    cancelled.cancel();
    ends.server_told();
    taken(&told);

    // * refused as it is called, by its reason's code: after its state's guards, before its signal
    for (delay, reason) in [
        (Duration::from_micros(500), DurationRefusal::UnderTheFloor),
        (
            Duration::from_millis(2_147_483_648),
            DurationRefusal::PastTheCeiling,
        ),
        (NEVER, DurationRefusal::NeverRefused),
    ] {
        let refused = client.reconnect(&fixed(delay)).err();

        assert!(
            matches!(
                &refused,
                Some(TransportError::Refused(misuse))
                    if misuse.reason() == Some(Refusal::Duration(reason))
            ),
            "{delay:?} refused: {refused:?}"
        );
    }

    // nothing changed: open, its connection kept, no reconnect told and no close
    assert_eq!(client.ready_state(), ReadyState::Open, "still open");
    assert_eq!(ends.server.clients().len(), 1, "its connection kept");
    assert!(taken(&told).is_empty(), "nothing told");
    assert!(ends.server_told().is_empty(), "nothing told its server");

    // its state's guards first: a client never connected says so
    let (never, _) = ends.client();

    assert_eq!(
        refusal_of(never.reconnect(&fixed(NEVER))).as_deref(),
        Some("the transport client was never connected"),
        "its state first"
    );
}

// pending from its call to a later turn: what the other sides hold behind an accept, this side
// asks within the call's own turn, before any later one runs
#[expect(
    clippy::too_many_lines,
    reason = "the twin plays a connect and a reconnect alike, as the other sides' twins do"
)]
#[tokio::test]
async fn refuses_a_second_connect_or_reconnect_while_one_is_pending() {
    for is_reconnect in [false, true] {
        let ends = Ends::started().await;
        let (client, at_client) = ends.client();

        if is_reconnect {
            let connecting = client.connect(&MemoryTransportClientConnectOptions::new(
                ends.server.clone(),
            ));

            ends.clock.settle().await;
            connecting.await.expect("connected");
            ends.server_told();
        }

        let pending: BoxFuture<Result<(), TransportError>> = if is_reconnect {
            client
                .reconnect(&TransportClientReconnectOptions {
                    maximum_attempts: Some(1),
                    ..TransportClientReconnectOptions::default()
                })
                .expect("a reconnection")
        } else {
            Box::pin(client.connect(&MemoryTransportClientConnectOptions::new(
                ends.server.clone(),
            )))
        };
        let state = if is_reconnect {
            "reconnecting"
        } else {
            "connecting"
        };

        assert_eq!(
            client
                .connect(&MemoryTransportClientConnectOptions::new(
                    ends.server.clone()
                ))
                .await
                .err()
                .map(|refused| refused.to_string()),
            Some(format!("the transport client is already {state}")),
            "a second connect refused"
        );
        assert_eq!(
            refusal_of(client.reconnect(&TransportClientReconnectOptions::default())).as_deref(),
            Some(if is_reconnect {
                "the transport client is already reconnecting"
            } else {
                "the transport client cannot reconnect while connecting"
            }),
            "a reconnection refused"
        );
        assert_eq!(
            client.ready_state(),
            if is_reconnect {
                ReadyState::Reconnecting
            } else {
                ReadyState::Connecting
            },
            "still pending"
        );
        assert_eq!(
            taken(&at_client),
            if is_reconnect {
                vec!["reconnect"]
            } else {
                vec![]
            },
            "its one start told, no close, no error"
        );
        assert!(
            ends.server_told().is_empty(),
            "nothing drawn nor closed within it"
        );

        ends.clock.settle().await;
        pending.await.expect("the first goes on");

        assert_eq!(client.ready_state(), ReadyState::Open, "open");
        assert_eq!(ends.server.clients().len(), 1, "one connection held");

        drop(
            client
                .disconnect(&TransportClientDisconnectOptions::default())
                .expect("closed"),
        );
        ends.clock.settle().await;

        assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
        assert!(ends.server.clients().is_empty(), "none held");
        assert_eq!(
            taken(&at_client),
            ["closed true false"],
            "its own close alone"
        );
        assert_eq!(
            ends.server_told(),
            if is_reconnect {
                vec![
                    format!("closed {FIRST} false"),
                    format!("connection {SECOND}"),
                    format!("closed {SECOND} true"),
                ]
            } else {
                vec![
                    format!("connection {FIRST}"),
                    format!("closed {FIRST} true"),
                ]
            },
            "the one it replaced dropped, its own closed clean"
        );
    }
}

#[tokio::test]
async fn says_whether_it_is_open_through_its_connect_its_reconnection_and_its_close() {
    let ends = Ends::started().await;
    let (client, _) = ends.client();

    assert!(!client.is_open());
    let connected = client.connect(&MemoryTransportClientConnectOptions::new(
        ends.server.clone(),
    ));
    ends.clock.settle().await;
    connected.await.unwrap();
    assert!(client.is_open());
    let reconnect = client
        .reconnect(&TransportClientReconnectOptions::default())
        .unwrap();
    ends.clock.settle().await;
    reconnect.await.unwrap();
    assert!(client.is_open());
    let close = client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();
    ends.clock.settle().await;
    close.await;
    assert!(!client.is_open());
    ends.server.stop().await.unwrap();
}

// spec 15.13
#[tokio::test]
async fn reconnects_with_its_last_connect_s_options_replacing_its_connection_without_a_close() {
    const ONE: &str = "type=MEMORY;ip=10.0.0.1;ordinal=1";
    const TWO: &str = "type=MEMORY;ip=10.0.0.1;ordinal=2";

    let ends = Ends::started().await;
    let (client, at_client) = ends.client();

    // * each listener of its start told, the one that panics reported, and the reconnection goes on
    client.listen(Arc::new(Breaking));

    let connecting = client.connect(&MemoryTransportClientConnectOptions {
        client_address: Some(known_as("10.0.0.1")),
        port: Some(4_000),
        ..MemoryTransportClientConnectOptions::new(ends.server.clone())
    });

    ends.clock.settle().await;
    connecting.await.expect("connected");

    let reconnection = client
        .reconnect(&TransportClientReconnectOptions::default())
        .expect("a reconnection");

    ends.clock.settle().await;
    reconnection.await.expect("reconnected");

    assert_eq!(client.ready_state(), ReadyState::Open, "open");
    assert_eq!(
        ends.server_told(),
        [
            format!("connection {ONE}"),
            format!("closed {ONE} false"),
            format!("connection {TWO}"),
        ],
        "drawn again with its last connect's options, the one it replaced dropped"
    );
    assert_eq!(
        taken(&at_client),
        ["reconnect", BROKE],
        "its start told once, the listener that broke reported, no close"
    );

    // its server gone: each attempt refused until they run out, closed with no close of its own
    ends.server.stop().await.expect("stopped");
    ends.clock.settle().await;

    assert_eq!(
        taken(&at_client),
        ["closed false false", BROKE],
        "its server's close"
    );

    let reconnection = client
        .reconnect(&TransportClientReconnectOptions {
            maximum_attempts: Some(1),
            ..TransportClientReconnectOptions::default()
        })
        .expect("a reconnection");

    ends.clock.settle().await;

    let gave_up = reconnection.await;

    assert!(
        matches!(
            &gave_up,
            Err(TransportError::Reconnect(error)) if std::error::Error::source(error)
                .and_then(|cause| cause.downcast_ref::<TransportError>())
                .is_some_and(|cause| matches!(cause, TransportError::Connect(_)))
        ),
        "a reconnection's error, its connect's its cause: {gave_up:?}"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert_eq!(
        taken(&at_client),
        ["reconnect", BROKE],
        "no close of its own"
    );
}

#[tokio::test]
async fn cancels_a_reconnection_before_its_first_attempt_when_its_start_listener_cancels() {
    let ends = Ends::started().await;
    let (client, at_client) = ends.connected((None, None)).await;
    let cancelling = CancellationToken::new();
    let cancel = cancelling.clone();

    client.listen(Arc::new(OnReconnect(move || cancel.cancel())));
    ends.server_told();

    let reconnection = client
        .reconnect(&TransportClientReconnectOptions {
            maximum_attempts: Some(1),
            signal: Some(cancelling),
            ..TransportClientReconnectOptions::default()
        })
        .expect("a reconnection");

    ends.clock.settle().await;

    let cancelled = reconnection.await.expect_err("cancelled");

    ends.clock.settle().await;

    assert!(
        matches!(cancelled, TransportError::Cancelled { .. }),
        "cancelled: {cancelled:?}"
    );
    assert_eq!(
        cancelled.to_string(),
        "the reconnection was cancelled",
        "said why"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert!(ends.server.clients().is_empty(), "none held");
    assert_eq!(
        ends.server_told(),
        [format!("closed {FIRST} false")],
        "the one it replaced dropped, none drawn"
    );
    assert_eq!(
        taken(&at_client),
        ["reconnect"],
        "its start told, no close, no error"
    );
}

// the seam after its attempt opened and before its reconnection hears so, as the C# side's
// timeout's release is: a message its server sent as it drew the connection, told as it opens
// spec 15.13
#[tokio::test]
async fn closes_a_successful_last_attempt_when_its_reconnection_is_cancelled_after_it_opens() {
    for is_closed_before_cancel in [false, true] {
        let ends = Ends::started().await;
        let (client, at_client) = ends.connected((None, None)).await;
        let cancelling = CancellationToken::new();
        let opened: Arc<Mutex<Vec<ReadyState>>> = Arc::default();
        let server = ends.server.clone();
        let (seam, cancel, seen) = (client.clone(), cancelling.clone(), Arc::clone(&opened));

        ends.server
            .listen(Arc::new(OnConnection(move |handle: &ConnectionHandle| {
                server.send(message_of(&[1], None), handle).expect("sent");
            })));
        client.listen(Arc::new(OnMessage(move |_: &TransportMessage| {
            locked(&seen).push(seam.ready_state());

            if is_closed_before_cancel {
                drop(
                    seam.disconnect(&TransportClientDisconnectOptions::default())
                        .expect("closed"),
                );
            }

            cancel.cancel();
        })));
        ends.server_told();

        let reconnection = client
            .reconnect(&TransportClientReconnectOptions {
                maximum_attempts: Some(1),
                signal: Some(cancelling),
                ..TransportClientReconnectOptions::default()
            })
            .expect("a reconnection");

        ends.clock.settle().await;

        let cancelled = reconnection.await.expect_err("cancelled");

        ends.clock.settle().await;

        assert_eq!(
            cancelled.to_string(),
            "the reconnection was cancelled",
            "said why"
        );
        assert_eq!(
            *locked(&opened),
            [ReadyState::Open],
            "open as it was cancelled"
        );
        assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
        assert_eq!(
            taken(&at_client),
            ["reconnect", "heard 01 carrying None", "closed true false"],
            "one close, clean, and no error"
        );
        assert_eq!(
            ends.server_told(),
            [
                format!("closed {FIRST} false"),
                format!("connection {SECOND}"),
                format!("closed {SECOND} true"),
            ],
            "what its last attempt opened closed clean"
        );
        assert!(ends.server.clients().is_empty(), "none held");
    }
}

#[tokio::test]
async fn closes_what_its_last_attempt_opened_as_its_reconnection_was_cancelled() {
    let ends = Ends::started().await;
    let (client, at_client) = ends.connected((None, None)).await;
    let cancelling = CancellationToken::new();
    let cancel = cancelling.clone();

    // * the reconnection cancelled in the very turn its server draws the connection: the cancel
    // holds until its attempt's connect settles, which fails, what was drawn closed unclean and no
    // close told here
    ends.server
        .listen(Arc::new(OnConnection(move |_: &ConnectionHandle| {
            cancel.cancel();
        })));
    ends.server_told();

    let reconnection = client
        .reconnect(&TransportClientReconnectOptions {
            signal: Some(cancelling),
            ..TransportClientReconnectOptions::default()
        })
        .expect("a reconnection");

    ends.clock.settle().await;

    let cancelled = reconnection.await.expect_err("cancelled");

    ends.clock.settle().await;

    assert_eq!(
        cancelled.to_string(),
        "the reconnection was cancelled",
        "said why"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert_eq!(taken(&at_client), ["reconnect"], "no close told here");
    assert_eq!(
        ends.server_told(),
        [
            format!("closed {FIRST} false"),
            format!("connection {SECOND}"),
            format!("closed {SECOND} false"),
        ],
        "what was drawn closed unclean"
    );
    assert!(ends.server.clients().is_empty(), "none held");
}

// spec 15.13
#[tokio::test]
async fn hears_nothing_once_it_let_go_of_its_connection_and_tells_one_close_at_each_end() {
    let ends = Ends::started().await;
    let (client, at_client) = ends.connected((None, None)).await;
    let handle: ConnectionHandle = Arc::from(FIRST);

    ends.server_told();

    // * its server sends and ends it as its client closes it, in one turn: none of it heard, one
    // close told at each end
    ends.server
        .send(message_of(&[8], None), &handle)
        .expect("sent");

    let ending = ends.server.close(&handle);

    drop(
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("closed"),
    );
    ends.clock.settle().await;

    assert!(ending.await, "it held the connection");
    assert_eq!(
        taken(&at_client),
        ["closed true false"],
        "its own close alone"
    );
    assert_eq!(
        ends.server_told(),
        [format!("closed {FIRST} true")],
        "its server's close alone"
    );
}

// a platform's shape: a message's data is bytes, so what is no bytes is no message to send
// spec 15.13
#[tokio::test]
async fn drops_what_an_end_it_no_longer_holds_receives_and_refuses_to_send_what_is_no_bytes() {
    let ends = Ends::started().await;
    let (client, at_client) = ends.connected((None, None)).await;
    let handle: ConnectionHandle = Arc::from(FIRST);

    // * a text is no envelope: refused before anything goes, its connection kept (spec 15.2)
    let text = ends
        .server
        .send(
            TransportMessage {
                data: Bytes::from_static(b"hi"),
                is_text: true,
                ..TransportMessage::default()
            },
            &handle,
        )
        .expect_err("a text");

    assert_eq!(
        misuse_of(&text).as_deref(),
        Some("an in-memory connection carries envelopes, as bytes"),
        "a misuse: {text:?}"
    );

    client.send(message_of(&[1], None)).expect("sent");
    ends.clock.settle().await;

    assert_eq!(
        ends.server_told(),
        [
            format!("connection {FIRST}"),
            format!("heard 01 on {FIRST} carrying None from None None"),
        ],
        "heard while held"
    );

    // * ended twice, then a send its client made before it heard so, in one turn: neither heard
    // nor ended again
    let ending = ends.server.close(&handle);
    let again = ends.server.close(&handle);

    client.send(message_of(&[2], None)).expect("sent");
    ends.clock.settle().await;

    assert_eq!((ending.await, again.await), (true, true), "both held it");
    assert_eq!(
        ends.server_told(),
        [format!("closed {FIRST} true")],
        "ended once, nothing heard after"
    );
    assert_eq!(
        taken(&at_client),
        ["closed false false"],
        "its client told once"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert!(ends.server.clients().is_empty(), "none held");
}

// spec 15.13
#[tokio::test]
async fn draws_no_connection_for_a_connect_cancelled_as_it_held_it_and_reports_what_a_listener_throws()
 {
    let ends = Ends::started().await;
    let (client, _) = ends.client();

    ends.server.listen(Arc::new(Breaking));

    // * a connect whose token is cancelled as its server holds it, before the turn it would be
    // drawn in: no connection drawn
    let cancelling = CancellationToken::new();
    let connecting = client.connect(&MemoryTransportClientConnectOptions {
        signal: Some(cancelling.clone()),
        ..MemoryTransportClientConnectOptions::new(ends.server.clone())
    });

    cancelling.cancel();

    let refused = connecting.await.expect_err("cancelled");

    ends.clock.settle().await;

    assert!(
        matches!(refused, TransportError::Cancelled { .. }),
        "cancelled: {refused:?}"
    );
    assert!(ends.server_told().is_empty(), "none drawn");
    assert!(ends.server.clients().is_empty(), "none held");

    // a listener's panic reported with its connection, the transport going on
    let connecting = client.connect(&MemoryTransportClientConnectOptions::new(
        ends.server.clone(),
    ));

    ends.clock.settle().await;
    connecting.await.expect("connected");
    client.send(message_of(&[1], None)).expect("sent");
    client.send(message_of(&[2], None)).expect("sent");
    ends.clock.settle().await;

    let on = format!("on Some({FIRST:?})");

    assert_eq!(
        ends.server_told(),
        [
            format!("connection {FIRST}"),
            format!("{BROKE} {on}"),
            format!("heard 01 on {FIRST} carrying None from None None"),
            format!("{BROKE} {on}"),
            format!("heard 02 on {FIRST} carrying None from None None"),
            format!("{BROKE} {on}"),
        ],
        "each panic reported with its connection"
    );
}

#[tokio::test]
async fn calls_each_listener_though_one_throws_reporting_a_client_s_throw_with_no_connection() {
    struct Throwing;

    impl ClientListener for Throwing {
        fn on_close(&self, _was_clean: bool, _is_quick: bool) {
            panic!("a listener that throws");
        }

        fn on_reconnect(&self) {
            panic!("a listener that throws");
        }
    }

    let ends = Ends::started().await;
    let client = MemoryTransportClient::new(&MemoryTransportClientOptions {
        clock: Some(Arc::clone(&ends.shared)),
    })
    .expect("a client");
    let connecting = client.connect(&MemoryTransportClientConnectOptions::new(
        ends.server.clone(),
    ));

    ends.clock.settle().await;
    connecting.await.expect("connected");

    let told: Told = Arc::default();

    // * the throwing listener comes first, as in the source fixture
    client.listen(Arc::new(Throwing));
    client.listen(Arc::new(AtClient {
        told: Arc::clone(&told),
    }));
    client.inner.tell(|listener| listener.on_close(true, false));

    let reconnecting = client
        .reconnect(&TransportClientReconnectOptions::default())
        .expect("a reconnection");

    ends.clock.settle().await;
    reconnecting.await.expect("reconnected");

    assert_eq!(
        taken(&told),
        [
            "error a listener panicked: a listener that throws",
            "closed true false",
            "error a listener panicked: a listener that throws",
            "reconnect",
        ],
        "both events reach the next listener; each panic is reported once without a handle"
    );
    drop(
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("disconnected"),
    );
}

#[tokio::test]
async fn calls_each_listener_though_one_throws_reporting_the_throw_with_its_connection() {
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let server = MemoryTransportServer::new(&MemoryTransportServerOptions {
        clock: Some(Arc::clone(&shared)),
        runtime: None,
        procedures: None,
    })
    .expect("a server");
    let client = MemoryTransportClient::new(&MemoryTransportClientOptions {
        clock: Some(shared),
    })
    .expect("a client");
    let told: Told = Arc::default();

    // * the one that panics first: each after it told all the same
    server.listen(Arc::new(Breaking));
    server.listen(Arc::new(AtServer {
        told: Arc::clone(&told),
    }));
    client.listen(Arc::new(Breaking));
    client.listen(Arc::new(AtClient {
        told: Arc::clone(&told),
    }));
    server.start().await.expect("started");

    let connecting = client.connect(&MemoryTransportClientConnectOptions::new(server.clone()));

    clock.settle().await;
    connecting.await.expect("connected");
    client.send(message_of(&[1], None)).expect("sent");
    clock.settle().await;

    // a client's events carry no connection: its panics are reported with none
    let reconnection = client
        .reconnect(&TransportClientReconnectOptions::default())
        .expect("a reconnection");

    clock.settle().await;
    reconnection.await.expect("reconnected");

    let closing = server.close(&Arc::from(SECOND));

    clock.settle().await;

    assert!(closing.await, "it held the connection");

    let (first, second) = (
        format!("on Some({FIRST:?})"),
        format!("on Some({SECOND:?})"),
    );

    assert_eq!(
        taken(&told),
        [
            format!("{BROKE} {first}"),
            format!("connection {FIRST}"),
            format!("{BROKE} {first}"),
            format!("heard 01 on {FIRST} carrying None from None None"),
            BROKE.to_owned(),
            "reconnect".to_owned(),
            format!("{BROKE} {first}"),
            format!("closed {FIRST} false"),
            format!("{BROKE} {second}"),
            format!("connection {SECOND}"),
            format!("{BROKE} {second}"),
            format!("closed {SECOND} true"),
            BROKE.to_owned(),
            "closed false false".to_owned(),
        ],
        "every listener told, each panic reported, with its connection where there is one"
    );
}

// spec 15.12.17, 15.12.18: the twin of "a paused in-memory transport holds what it is sent, in
// order, and hands it on once resumed", each end; what comes as it hands what it held waits behind
// it, and a pause again stops it at once
#[tokio::test]
async fn a_paused_in_memory_transport_holds_what_it_is_sent_in_order_and_hands_it_on_once_resumed()
{
    let ends = Ends::started().await;
    let (client, at_client) = ends.connected((None, None)).await;
    let handle: ConnectionHandle = Arc::from(FIRST);
    let heard = |bytes: &str| format!("heard {bytes} on {FIRST} carrying None from None None");

    ends.server_told();

    // * its server's end: paused, it holds what its client sends, in order
    ends.server.pause(&handle);
    ends.server.pause(&handle);

    for bytes in [&[1_u8][..], &[2], &[3]] {
        client.send(message_of_bytes(bytes)).expect("sent");
    }

    ends.clock.settle().await;

    assert!(ends.server_told().is_empty(), "nothing told while paused");

    // resumed: what it held handed on in a later turn, never within the call; what comes meanwhile
    // waits behind it
    ends.server.resume(&handle);
    client.send(message_of_bytes(&[4])).expect("sent");

    assert!(
        ends.server_told().is_empty(),
        "nothing told within the resume"
    );

    ends.clock.settle().await;

    assert_eq!(
        ends.server_told(),
        ["01", "02", "03", "04"].map(heard),
        "each once, in the order sent"
    );

    // * a pause again, told as it hands what it held, stops it at once: the rest stays held
    ends.server.pause(&handle);

    for bytes in [&[5_u8][..], &[6], &[7]] {
        client.send(message_of_bytes(bytes)).expect("sent");
    }

    ends.clock.settle().await;

    let server = ends.server.clone();
    let pausing = Arc::clone(&handle);

    ends.server.listen(Arc::new(OnServerMessage(
        move |message: &TransportMessage, _: &ConnectionHandle| {
            if message.data.as_ref() == [5] {
                server.pause(&pausing);
            }
        },
    )));
    ends.server.resume(&handle);
    ends.clock.settle().await;

    assert_eq!(
        ends.server_told(),
        [heard("05")],
        "the one handed as it paused again, the rest held"
    );

    ends.server.resume(&handle);
    ends.clock.settle().await;

    assert_eq!(
        ends.server_told(),
        ["06", "07"].map(heard),
        "the rest, in order, once resumed"
    );

    // * its client's end alike, whole
    client.pause();

    for bytes in [&[8_u8][..], &[9]] {
        ends.server
            .send(message_of_bytes(bytes), &handle)
            .expect("sent");
    }

    ends.clock.settle().await;

    assert!(taken(&at_client).is_empty(), "nothing told while paused");

    client.resume();
    ends.server
        .send(message_of_bytes(&[10]), &handle)
        .expect("sent");
    ends.clock.settle().await;

    assert_eq!(
        taken(&at_client),
        [
            "heard 08 carrying None",
            "heard 09 carrying None",
            "heard 0A carrying None"
        ],
        "each once, in the order sent"
    );

    // what a connection held is dropped with it
    ends.server.pause(&handle);
    client.send(message_of_bytes(&[11])).expect("sent");
    ends.clock.settle().await;
    drop(
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("disconnected"),
    );
    ends.clock.settle().await;
    ends.server.resume(&handle);
    ends.clock.settle().await;

    assert_eq!(
        ends.server_told(),
        [format!("closed {FIRST} true")],
        "its close, and nothing of what it held"
    );
}

fn message_of_bytes(bytes: &[u8]) -> TransportMessage {
    TransportMessage {
        data: Bytes::copy_from_slice(bytes),
        ..TransportMessage::default()
    }
}

// ── The procedures its connections take (spec 9.11, 9.12) ────────────────────────────────────

const fn address_of(service_id: u16, procedure_id: u16) -> ProcedureAddress {
    ProcedureAddress {
        service_id,
        procedure_id,
    }
}

// a server not started, on a clock of its own, given `procedures`
fn taking(
    procedures: Option<Vec<ProcedureAddress>>,
) -> Result<MemoryTransportServer, ProgrammerError> {
    let clock: SharedClock = SteppingClock::new(crate::testing::instants::new_year());

    MemoryTransportServer::new(&MemoryTransportServerOptions {
        clock: Some(clock),
        runtime: None,
        procedures,
    })
}

// spec 9.12: the twin of "refuses procedures that name an id out of its range or service 0, as the
// transport is built (spec 9.12)"
#[tokio::test]
async fn refuses_procedures_that_name_an_id_out_of_its_range_or_service_0_as_the_transport_is_built()
 {
    for (address, said) in [
        (address_of(0, 1), "0/1"),
        (address_of(1, 0), "1/0"),
        (address_of(0, 0), "0/0"),
    ] {
        let refused =
            taking(Some(vec![address_of(1, 1), address])).expect_err("refused as it is built");

        assert_eq!(
            (refused.reason(), refused.message()),
            (
                Some(Refusal::Identity(IdentityRefusal::OutOfItsRange)),
                format!(
                    "an in-memory transport server takes {said}, out of its range: a service and a procedure are from 1 to 65535, service 0 the protocol's (spec 9.12, 16.2, 16.3)"
                )
                .as_str()
            ),
            "{said} refused, as a declaration out of its range is"
        );
    }

    let bounds = taking(Some(vec![address_of(1, 1), address_of(65_535, 65_535)]))
        .expect("each id from 1 to 65535 taken");

    assert!(
        bounds.takes_procedure(&Arc::from(FIRST), address_of(65_535, 65_535)),
        "the last address taken"
    );
}

// spec 9.12: the twin of "takes an address named twice as one (spec 9.12)"
#[tokio::test]
async fn takes_an_address_named_twice_as_one() {
    let server = taking(Some(vec![address_of(1, 1), address_of(1, 1)])).expect("built");
    let handle: ConnectionHandle = Arc::from(FIRST);

    assert!(server.names_procedures(), "it names procedures");
    assert!(
        server.takes_procedure(&handle, address_of(1, 1)),
        "the address named twice taken"
    );
    assert!(
        !server.takes_procedure(&handle, address_of(1, 2)),
        "no other taken"
    );
}

// spec 9.11: the twin of "a transport given no list takes every procedure, and one given an empty
// list takes none (spec 9.11)"
#[tokio::test]
async fn a_transport_given_no_list_takes_every_procedure_and_one_given_an_empty_list_takes_none() {
    let handle: ConnectionHandle = Arc::from(FIRST);
    let every = taking(None).expect("built");
    let none = taking(Some(Vec::new())).expect("built");

    // * given no list, it names none, and its router never asks
    assert!(!every.names_procedures(), "given no list, it names none");
    assert!(
        [address_of(1, 1), address_of(9, 99)]
            .into_iter()
            .all(|address| every.takes_procedure(&handle, address)),
        "given no list, every procedure taken"
    );
    assert!(none.names_procedures(), "given an empty list, it names it");
    assert!(
        [address_of(1, 1), address_of(9, 99)]
            .into_iter()
            .all(|address| !none.takes_procedure(&handle, address)),
        "given an empty list, none taken"
    );
}

#[tokio::test]
async fn gives_nothing_for_no_list_and_for_a_list_what_it_names_each_address_once() {
    assert!(taking(None).expect("built").inner.procedures.is_none());

    let server = taking(Some(vec![
        address_of(2, 1),
        address_of(2, 1),
        address_of(65_535, 65_535),
    ]))
    .expect("built");
    let taken = server.inner.procedures.as_ref().expect("a list given");

    assert_eq!(taken.len(), 2, "each address once");
    assert_eq!(
        [
            address_of(2, 1),
            address_of(65_535, 65_535),
            address_of(1, 2),
            address_of(2, 2),
        ]
        .map(|address| taken.contains(&address)),
        [true, true, false, false]
    );
    assert!(
        !taking(Some(Vec::new()))
            .expect("built")
            .inner
            .procedures
            .as_ref()
            .expect("an empty list given")
            .contains(&address_of(1, 1))
    );
}

// The flag names whether the trait's method has a list to ask: no optional function on this side.
#[tokio::test]
async fn gives_a_takes_procedure_by_its_one_list_whatever_the_connection_and_none_for_no_list() {
    let server = taking(Some(vec![address_of(2, 1)])).expect("built");
    let first = Arc::from("type=WS;ip=127.0.0.1;port=1;ordinal=1");
    let second = Arc::from("type=HTTP;ip=127.0.0.1;ordinal=9");

    assert!(!taking(None).expect("built").names_procedures());
    assert!(server.names_procedures());
    assert_eq!(
        [
            server.takes_procedure(&first, address_of(2, 1)),
            server.takes_procedure(&second, address_of(2, 1)),
            server.takes_procedure(&first, address_of(2, 2)),
        ],
        [true, true, false]
    );
}

#[tokio::test]
async fn memory_transport_diagnostics_hide_their_connections_and_held_payloads() {
    let ends = Ends::started().await;
    let (client, _) = ends.client();
    assert_eq!(format!("{:?}", ends.server), "MemoryTransportServer { .. }");
    assert_eq!(format!("{client:?}"), "MemoryTransportClient { .. }");
    client.dispose().await.expect("disposed");
    ends.server.stop().await.expect("stopped");
}

async fn dispose_state_cases() -> Vec<(&'static str, String)> {
    let mut refusals = Vec::new();
    let mut states = Vec::new();
    for phase in ["fresh", "connecting", "reconnecting"] {
        let ends = Ends::started().await;
        let (client, heard) = ends.client();
        if phase == "reconnecting" {
            let opened = client.connect(&MemoryTransportClientConnectOptions::new(
                ends.server.clone(),
            ));
            ends.clock.settle().await;
            opened.await.expect("opened");
        }
        let disposal = Arc::new(Mutex::new(None));
        let disposing = Arc::clone(&disposal);
        let reached = Arc::new(tokio::sync::Notify::new());
        let ready = Arc::clone(&reached);
        let owned = client.clone();
        // ! disposed from within the accept, its connect held there until its listener returns:
        // the unsettled clock holds a connect, but a reconnection's attempt runs past it
        ends.server
            .listen(Arc::new(OnConnection(move |_: &ConnectionHandle| {
                *locked(&disposing) = Some(owned.dispose());
                ready.notify_one();
            })));
        locked(&heard).clear();
        let interrupted: Option<BoxFuture<Result<(), TransportError>>> = match phase {
            "connecting" => Some(Box::pin(client.connect(
                &MemoryTransportClientConnectOptions::new(ends.server.clone()),
            ))),
            "reconnecting" => Some(
                client
                    .reconnect(&TransportClientReconnectOptions::default())
                    .expect("reconnecting"),
            ),
            _ => None,
        };
        if interrupted.is_some() {
            reached.notified().await;
            let disposing = locked(&disposal)
                .take()
                .expect("dispose in the held accept");
            disposing.await.expect("disposed");
        } else {
            client.dispose().await.expect("disposed");
        }
        states.push((phase, client.ready_state()));
        refusals.push((phase, sent_in(client.send(message_of(&[1], None)))));
        if let Some(interrupted) = interrupted {
            let reason = crate::testing::patience(Duration::from_secs(10), interrupted)
                .await
                .expect("within patience")
                .expect_err("interrupted")
                .to_string();
            assert!(
                reason.contains(if phase == "connecting" {
                    "disposed"
                } else {
                    "cancelled"
                }),
                "{phase}: {reason}"
            );
        }
        crate::testing::yield_now().await;
        states.push((phase, client.ready_state()));
        assert!(
            locked(&heard)
                .iter()
                .all(|event| !event.starts_with("closed ")),
            "no close after dispose"
        );
        ends.server.stop().await.expect("stopped");
    }
    assert!(
        states.iter().all(|(_, state)| *state == ReadyState::Closed),
        "{states:?}"
    );
    refusals
}
