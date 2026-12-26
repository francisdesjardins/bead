//! The joined transport's tests (spec 15.14): one server transport over the in-memory one, a
//! broker's and a WebSocket-typed one of the tests' own, each handle its transport's, each flag,
//! send and close asked of it, their stops and gauges taken together, and one server serving an
//! in-memory client and a broker's. The other sides' twins hold the same sentences.

#![expect(
    clippy::too_many_lines,
    reason = "a twin plays its sentence whole, as the other sides' twins do"
)]

use crate::transport::ClientTransport as _;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::SystemTime;

use bytes::Bytes;

use super::JoinedTransportServer;
use crate::broker::adapter::BrokerAdapter;
use crate::broker::memory::{MemoryBroker, MemoryBrokerAdapterOptions, MemoryBrokerOptions};
use crate::broker::participant::{BrokerParticipant, BrokerParticipantOptions};
use crate::broker::transport_client::{
    BrokerTransportClient, BrokerTransportClientConnectOptions, BrokerTransportClientOptions,
};
use crate::broker::transport_server::{BrokerTransportServer, BrokerTransportServerOptions};
use crate::client::{Client, ClientOptions};
use crate::debug::DebugDirection;
use crate::envelope::payloads::TextCodec;
use crate::failures::failure::ProcedureAddress;
use crate::memory::{
    MemoryTransportClient, MemoryTransportClientConnectOptions, MemoryTransportClientOptions,
    MemoryTransportServer, MemoryTransportServerOptions,
};
use crate::router::types::{BoxFuture, ConnectionHandle, Gauges, RouterError, TransportMessage};
use crate::runtime::clock::SharedClock;
use crate::runtime::duration::NEVER;
use crate::server::{HealthStatus, Server, ServerOptions};
use crate::service::manager::{
    DebugEvent, RequestDependencies, RequestOptions, RequestResolverDependencies, Response,
    TracedError,
};
use crate::testing::acting::{ActingServer, settled};
use crate::testing::pair::echo;
use crate::testing::{SteppingClock, hexadecimal, platform_clock};
use crate::transport::{
    ClientListener, Listeners, ReadyState, RouterClientTransport, Sent, ServerListener,
    ServerTransport, TransportClientDisconnectOptions, TransportServerRefusal,
};

// a dispose made within another, kept for its test to wait on
type Made = Arc<Mutex<Option<BoxFuture<Result<(), RouterError>>>>>;

// the one connection of the WebSocket-typed transport
const SOCKET: &str = "type=WS;ip=127.0.0.1;port=50001;ordinal=1";

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn january_first() -> SystemTime {
    SystemTime::UNIX_EPOCH
}

// the words a join of `transports` is refused in
fn refusal_of(transports: Vec<Arc<dyn ServerTransport>>) -> String {
    JoinedTransportServer::new(transports)
        .expect_err("refused")
        .message()
        .to_owned()
}

// a WebSocket-typed transport of the tests' own: its flags as a test sets them, its events told
// when a test asks, and each of its calls recorded
struct Paired {
    kind: &'static str,
    handle: ConnectionHandle,
    clock: SharedClock,
    read_clock: Option<Box<dyn Fn() -> SharedClock + Send + Sync>>,
    read_kind: Option<Box<dyn Fn() -> Option<&'static str> + Send + Sync>>,
    is_secured: bool,
    is_carrying: bool,
    is_both_ways: bool,
    held: Option<Gauges>,
    // the procedures its connection takes, every one when none
    taking: Option<Vec<ProcedureAddress>>,
    calls: Mutex<Vec<String>>,
    listeners: Listeners<dyn ServerListener>,
}

impl core::fmt::Debug for Paired {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter
            .debug_struct("Paired")
            .field("kind", &self.kind)
            .finish_non_exhaustive()
    }
}

impl Default for Paired {
    fn default() -> Self {
        Self {
            kind: "WS",
            handle: Arc::from(SOCKET),
            clock: Arc::new(platform_clock().expect("a platform clock")),
            read_clock: None,
            read_kind: None,
            is_secured: true,
            is_carrying: false,
            is_both_ways: true,
            held: None,
            taking: None,
            calls: Mutex::default(),
            listeners: Listeners::default(),
        }
    }
}

impl Paired {
    fn tell<C: Fn(&dyn ServerListener)>(&self, call: C) {
        for listener in self.listeners.all() {
            call(&*listener);
        }
    }

    fn open(&self) {
        self.tell(|listener| listener.on_connection(&self.handle));
    }

    fn deliver(&self, data: &'static [u8]) {
        self.tell(|listener| {
            listener.on_message(
                TransportMessage {
                    data: Bytes::from_static(data),
                    ..TransportMessage::default()
                },
                &self.handle,
            );
        });
    }

    fn told(&self, is_held: bool) {
        self.tell(|listener| listener.on_listen(is_held, &self.handle));
    }

    fn refuse(&self, refusal: &TransportServerRefusal) {
        self.tell(|listener| listener.on_refusal(refusal));
    }

    fn fail(&self, message: &str) {
        let error = RouterError::Other(Arc::new(std::io::Error::other(message.to_owned())));

        self.tell(|listener| listener.on_error(&error, Some(&self.handle)));
    }

    fn closed(&self) {
        self.tell(|listener| listener.on_close(false, &self.handle));
    }

    fn calls(&self) -> Vec<String> {
        locked(&self.calls).clone()
    }
}

impl ServerTransport for Paired {
    fn send(
        &self,
        message: TransportMessage,
        _connection_handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        let bytes = hexadecimal::text_of(&message.data).replace(' ', "");

        locked(&self.calls).push(format!("send {bytes}"));

        Ok(Sent::Done)
    }

    fn close(&self, connection_handle: &ConnectionHandle) -> BoxFuture<bool> {
        locked(&self.calls).push(format!("close {connection_handle}"));

        Box::pin(async { true })
    }

    fn listen(&self, listener: Arc<dyn ServerListener>) {
        self.listeners.add(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ServerListener>) {
        self.listeners.remove(listener);
    }

    fn pause(&self, connection_handle: &ConnectionHandle) {
        locked(&self.calls).push(format!("pause {connection_handle}"));
    }

    fn resume(&self, connection_handle: &ConnectionHandle) {
        locked(&self.calls).push(format!("resume {connection_handle}"));
    }

    fn clock(&self) -> SharedClock {
        self.read_clock
            .as_ref()
            .map_or_else(|| Arc::clone(&self.clock), |read_clock| read_clock())
    }

    fn is_two_way(&self, _connection_handle: &ConnectionHandle) -> bool {
        self.is_both_ways
    }

    fn is_secure(&self, _connection_handle: &ConnectionHandle) -> bool {
        self.is_secured
    }

    fn carries_credential(&self, _connection_handle: &ConnectionHandle) -> bool {
        self.is_carrying
    }

    fn names_procedures(&self) -> bool {
        self.taking.is_some()
    }

    fn takes_procedure(
        &self,
        connection_handle: &ConnectionHandle,
        address: ProcedureAddress,
    ) -> bool {
        locked(&self.calls).push(format!(
            "takes {}/{} {connection_handle}",
            address.service_id, address.procedure_id
        ));

        self.taking
            .as_ref()
            .is_none_or(|taking| taking.contains(&address))
    }

    fn stop(&self) -> BoxFuture<Result<(), RouterError>> {
        locked(&self.calls).push("shutdown".to_owned());

        Box::pin(async { Ok(()) })
    }

    fn gauges(&self) -> Option<Gauges> {
        self.held.clone()
    }

    fn transport_type(&self) -> Option<&str> {
        self.read_kind
            .as_ref()
            .map_or_else(|| Some(self.kind), |read_kind| read_kind())
    }
}

#[tokio::test]
async fn reads_each_type_once_in_order_then_each_clock_once_and_lets_a_read_throw() {
    for failure in [None, Some("type"), Some("clock")] {
        let reads = Arc::new(Mutex::new(Vec::new()));
        let reason = Arc::new(String::from("a read"));
        let transports: Vec<Arc<dyn ServerTransport>> = ["first", "second"]
            .into_iter()
            .map(|name| -> Arc<dyn ServerTransport> {
                let types = Arc::clone(&reads);
                let clocks = Arc::clone(&reads);
                let type_reason = Arc::clone(&reason);
                let clock_reason = Arc::clone(&reason);

                Arc::new(Paired {
                    read_kind: Some(Box::new(move || {
                        locked(&types).push(format!("{name} type"));
                        if name == "second" && failure == Some("type") {
                            std::panic::panic_any(Arc::clone(&type_reason));
                        }
                        Some(name)
                    })),
                    read_clock: Some(Box::new(move || {
                        locked(&clocks).push(format!("{name} clock"));
                        if name == "second" && failure == Some("clock") {
                            std::panic::panic_any(Arc::clone(&clock_reason));
                        }
                        Arc::new(platform_clock().expect("a platform clock"))
                    })),
                    ..Paired::default()
                })
            })
            .collect();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            JoinedTransportServer::new(transports)
        }));

        if failure.is_some() {
            let thrown = result.expect_err("a read panics");
            assert!(Arc::ptr_eq(
                thrown
                    .downcast_ref::<Arc<String>>()
                    .expect("the same panic"),
                &reason
            ));
        } else {
            result.expect("no panic").expect("a join");
        }
        let expected = if failure == Some("type") {
            vec!["first type", "second type"]
        } else {
            vec!["first type", "second type", "first clock", "second clock"]
        };
        assert_eq!(*locked(&reads), expected);
    }
}

// what a client hears, each envelope in hexadecimal
struct Hearing(Arc<Mutex<Vec<String>>>);

impl ClientListener for Hearing {
    fn on_message(&self, message: TransportMessage) {
        locked(&self.0).push(hexadecimal::text_of(&message.data).replace(' ', ""));
    }
}

// a transport that says nothing of a flag: none carried, none secure, two-way
#[derive(Debug)]
struct Silent {
    clock: SharedClock,
    calls: Mutex<Vec<String>>,
}

impl ServerTransport for Silent {
    fn send(
        &self,
        _message: TransportMessage,
        _connection_handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        locked(&self.calls).push("send".to_owned());

        Ok(Sent::Done)
    }

    fn close(&self, _connection_handle: &ConnectionHandle) -> BoxFuture<bool> {
        locked(&self.calls).push("close".to_owned());

        Box::pin(async { true })
    }

    fn listen(&self, _listener: Arc<dyn ServerListener>) {}

    fn unlisten(&self, _listener: &Arc<dyn ServerListener>) {}

    fn pause(&self, _connection_handle: &ConnectionHandle) {
        locked(&self.calls).push("pause".to_owned());
    }

    fn resume(&self, _connection_handle: &ConnectionHandle) {
        locked(&self.calls).push("resume".to_owned());
    }

    fn clock(&self) -> SharedClock {
        Arc::clone(&self.clock)
    }

    fn stop(&self) -> BoxFuture<Result<(), RouterError>> {
        Box::pin(async { Ok(()) })
    }

    fn transport_type(&self) -> Option<&str> {
        Some("HTTP")
    }
}

async fn memory_on(clock: &SharedClock) -> MemoryTransportServer {
    let server = MemoryTransportServer::new(&MemoryTransportServerOptions {
        clock: Some(Arc::clone(clock)),
        runtime: None,
        procedures: None,
    })
    .expect("a server");

    server.start().await.expect("started");

    server
}

fn memory_client_of(clock: &SharedClock) -> MemoryTransportClient {
    MemoryTransportClient::new(&MemoryTransportClientOptions {
        clock: Some(Arc::clone(clock)),
    })
    .expect("a client")
}

// a broker on `clock`, the server's participant serving `interop` and a client's participant
struct Brokered {
    server_participant: BrokerParticipant,
    client_participant: BrokerParticipant,
    server: BrokerTransportServer,
}

fn brokered(clock: &SharedClock) -> Brokered {
    let broker = MemoryBroker::new(&MemoryBrokerOptions {
        clock: Some(Arc::clone(clock)),
        ..MemoryBrokerOptions::default()
    })
    .expect("a broker");
    let participant_of = |id: &str| {
        let adapter: Arc<dyn BrokerAdapter> = Arc::new(
            broker
                .adapter(&MemoryBrokerAdapterOptions::new(id))
                .expect("an adapter"),
        );
        // * no heartbeat: its PINGs, on the platform's timer, would cross what a test counts
        let options = BrokerParticipantOptions {
            clock: Some(Arc::clone(clock)),
            heartbeat: Some(NEVER),
            ..BrokerParticipantOptions::default()
        };

        BrokerParticipant::new(adapter, &options).expect("a participant")
    };
    let server_participant = participant_of("server");
    let client_participant = participant_of("client");
    let server = server_participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");

    Brokered {
        server_participant,
        client_participant,
        server,
    }
}

fn broker_client_of(brokered: &Brokered) -> BrokerTransportClient {
    brokered
        .client_participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client")
}

// what the join tells, each as a line
struct Telling {
    told: Arc<Mutex<Vec<String>>>,
    // the first message's listener panics, once
    has_panicked: Mutex<bool>,
    refusal: Arc<Mutex<Option<TransportServerRefusal>>>,
}

impl ServerListener for Telling {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        locked(&self.told).push(format!("connection {connection_handle}"));
    }

    fn on_message(&self, message: TransportMessage, connection_handle: &ConnectionHandle) {
        locked(&self.told).push(format!(
            "message {} {connection_handle}",
            message.data.first().copied().unwrap_or_default()
        ));

        let is_first = !core::mem::replace(&mut *locked(&self.has_panicked), true);

        assert!(!is_first, "a message listener that throws");
    }

    fn on_close(&self, was_clean: bool, connection_handle: &ConnectionHandle) {
        locked(&self.told).push(format!("close {was_clean} {connection_handle}"));
    }

    fn on_listen(&self, is_held: bool, connection_handle: &ConnectionHandle) {
        locked(&self.told).push(format!("listen {is_held} {connection_handle}"));
    }

    fn on_refusal(&self, refusal: &TransportServerRefusal) {
        *locked(&self.refusal) = Some(refusal.clone());
        locked(&self.told).push(format!("refusal {}", refusal.reason));
    }

    fn on_error(&self, error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
        let handle = connection_handle.map_or_default(ToString::to_string);

        locked(&self.told).push(format!("error {error} {handle}"));
    }
}

// * a listener that panics is reported with its connection, and the next is told all the same
struct Throwing;

impl ServerListener for Throwing {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        panic!("a listener of {connection_handle} throws");
    }
}

struct After(Arc<Mutex<Vec<String>>>);

impl ServerListener for After {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        locked(&self.0).push(format!("after {connection_handle}"));
    }
}

// spec 15.14
#[tokio::test]
async fn hands_on_each_transport_s_events_with_the_handle_it_drew() {
    let clock = SteppingClock::new(january_first());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let memory = memory_on(&shared).await;
    let brokered = brokered(&shared);
    let paired = Arc::new(Paired {
        clock: Arc::clone(&shared),
        ..Paired::default()
    });
    let joined = JoinedTransportServer::new(vec![
        Arc::new(memory.clone()),
        Arc::new(brokered.server.clone()),
        Arc::<Paired>::clone(&paired),
    ])
    .expect("a join");
    let told: Arc<Mutex<Vec<String>>> = Arc::default();
    let refusal = TransportServerRefusal {
        address: Some("203.0.113.7".to_owned()),
        authority: Some("example.com".to_owned()),
        origin: None,
        port: Some(50_002),
        reason: "host-refused".to_owned(),
        status: 403,
    };
    let forwarded: Arc<Mutex<Option<TransportServerRefusal>>> = Arc::default();

    joined.listen(Arc::new(Telling {
        told: Arc::clone(&told),
        has_panicked: Mutex::new(true),
        refusal: Arc::default(),
    }));
    joined.listen(Arc::new(Throwing));
    joined.listen(Arc::new(After(Arc::clone(&told))));
    // and one that panics on the first message alone, reported with its connection
    joined.listen(Arc::new(Telling {
        told: Arc::default(),
        has_panicked: Mutex::new(false),
        refusal: Arc::clone(&forwarded),
    }));
    brokered.server.start().await.expect("started");

    // the in-memory transport's
    let client = memory_client_of(&shared);

    client
        .connect(&MemoryTransportClientConnectOptions::new(memory.clone()))
        .await
        .expect("connected");
    clock.settle().await;

    let drawn = memory
        .clients()
        .first()
        .map(|client| Arc::clone(&client.connection_handle))
        .expect("drawn");

    client
        .send(TransportMessage {
            data: Bytes::from_static(&[1]),
            ..TransportMessage::default()
        })
        .expect("sent");
    clock.settle().await;
    drop(
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("closed"),
    );
    clock.settle().await;

    // the broker's, its handle drawn at its third leg
    let broker_client = broker_client_of(&brokered);

    broker_client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    clock.settle().await;

    let by_broker = brokered
        .server
        .clients()
        .first()
        .map(|client| Arc::clone(&client.connection_handle))
        .expect("drawn");

    broker_client
        .send(TransportMessage {
            data: Bytes::from_static(&[2]),
            ..TransportMessage::default()
        })
        .expect("sent");
    clock.settle().await;
    drop(
        broker_client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("closed"),
    );
    clock.settle().await;

    // the WebSocket-typed one's, its listen, its refusal and its error among them
    paired.open();
    paired.deliver(&[3]);
    paired.told(true);
    paired.refuse(&refusal);
    paired.fail("a socket broke");
    paired.closed();

    let panicked =
        |handle: &str| format!("error a listener panicked: a listener of {handle} throws {handle}");

    assert_eq!(
        *locked(&told),
        [
            format!("connection {drawn}"),
            panicked(&drawn),
            format!("after {drawn}"),
            format!("message 1 {drawn}"),
            format!("error a listener panicked: a message listener that throws {drawn}"),
            format!("close true {drawn}"),
            format!("connection {by_broker}"),
            panicked(&by_broker),
            format!("after {by_broker}"),
            format!("message 2 {by_broker}"),
            format!("close true {by_broker}"),
            format!("connection {SOCKET}"),
            panicked(SOCKET),
            format!("after {SOCKET}"),
            format!("message 3 {SOCKET}"),
            format!("listen true {SOCKET}"),
            "refusal host-refused".to_owned(),
            format!("error a socket broke {SOCKET}"),
            format!("close false {SOCKET}"),
        ],
        "each told on, with its handle, in its order"
    );

    // * a refusal is told whole, every field as its transport gave it
    assert_eq!(*locked(&forwarded), Some(refusal), "the refusal whole");
    brokered.client_participant.stop().await;
    brokered.server_participant.stop().await;
}

// spec 15.14
#[tokio::test]
async fn asks_each_connection_s_flags_of_the_transport_that_drew_it_and_sends_and_closes_through_it()
 {
    let clock = SteppingClock::new(january_first());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let memory = memory_on(&shared).await;
    let brokered = brokered(&shared);
    let paired = Arc::new(Paired {
        is_secured: false,
        is_carrying: true,
        is_both_ways: false,
        clock: Arc::clone(&shared),
        ..Paired::default()
    });
    // a transport that says nothing of a flag: none carried, none secure, two-way
    let silent = Arc::new(Silent {
        clock: Arc::clone(&shared),
        calls: Mutex::default(),
    });
    let joined = JoinedTransportServer::new(vec![
        Arc::new(memory.clone()),
        Arc::new(brokered.server.clone()),
        Arc::<Paired>::clone(&paired),
        Arc::<Silent>::clone(&silent),
    ])
    .expect("a join");
    let heard: Arc<Mutex<Vec<String>>> = Arc::default();

    brokered.server.start().await.expect("started");

    let client = memory_client_of(&shared);
    let broker_client = broker_client_of(&brokered);

    client.listen(Arc::new(Hearing(Arc::clone(&heard))));
    broker_client.listen(Arc::new(Hearing(Arc::clone(&heard))));
    client
        .connect(&MemoryTransportClientConnectOptions::new(memory.clone()))
        .await
        .expect("connected");
    broker_client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    clock.settle().await;
    paired.open();

    let drawn = memory
        .clients()
        .first()
        .map(|client| Arc::clone(&client.connection_handle))
        .expect("drawn");
    let by_broker = brokered
        .server
        .clients()
        .first()
        .map(|client| Arc::clone(&client.connection_handle))
        .expect("drawn");
    let socket: ConnectionHandle = Arc::from(SOCKET);
    let silent_handle: ConnectionHandle = Arc::from("type=HTTP;ip=127.0.0.1;ordinal=1");
    let flags = |handle: &ConnectionHandle| {
        (
            joined.is_secure(handle),
            joined.carries_credential(handle),
            joined.is_two_way(handle),
        )
    };

    assert_eq!(flags(&drawn), (true, false, true), "the in-memory one's");
    assert_eq!(flags(&by_broker), (true, false, true), "the broker's");
    assert_eq!(flags(&socket), (false, true, false), "the paired one's");
    assert_eq!(
        flags(&silent_handle),
        (false, false, true),
        "the silent one's"
    );

    // a handle none of them drew is none of theirs, nor one no handle's form holds: neither secure,
    // nor carrying, nor two-way, and closes nothing
    let elsewhere: ConnectionHandle = Arc::from("type=AMQP;participant=x;ordinal=1");
    let formless: ConnectionHandle = Arc::from("nothing");

    assert_eq!(
        flags(&elsewhere),
        (false, false, false),
        "a handle of no type joined"
    );
    assert_eq!(
        flags(&formless),
        (false, false, false),
        "a handle of no form"
    );

    for (handle, byte) in [
        (&drawn, 1_u8),
        (&by_broker, 2),
        (&socket, 3),
        (&elsewhere, 4),
    ] {
        joined
            .send(
                TransportMessage {
                    data: Bytes::from(vec![byte]),
                    ..TransportMessage::default()
                },
                handle,
            )
            .expect("sent");
    }

    clock.settle().await;
    heard
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .sort_unstable();
    assert_eq!(
        *locked(&heard),
        ["01", "02"],
        "each through the transport that drew it"
    );
    assert_eq!(paired.calls(), ["send 03"], "the paired one's send");

    assert!(joined.close(&drawn).await, "closed in memory");
    assert!(joined.close(&by_broker).await, "closed over the broker");
    assert!(joined.close(&socket).await, "closed by the paired one");
    assert!(!joined.close(&elsewhere).await, "none closed elsewhere");
    clock.settle().await;

    assert_eq!(
        (
            client.ready_state(),
            broker_client.ready_state(),
            memory.clients().len()
        ),
        (ReadyState::Closed, ReadyState::Closed, 0),
        "each closed"
    );
    assert_eq!(
        paired.calls(),
        ["send 03".to_owned(), format!("close {SOCKET}")],
        "the paired one's"
    );
    assert!(
        locked(&silent.calls).is_empty(),
        "nothing of the silent one's"
    );
    brokered.client_participant.stop().await;
    brokered.server_participant.stop().await;
}

#[tokio::test]
async fn keeps_the_clock_its_first_transport_named_as_it_was_joined() {
    let clock: SharedClock = SteppingClock::new(january_first());
    let other: SharedClock = SteppingClock::new(january_first());
    let reads = Arc::new(AtomicUsize::new(0));
    let first = Arc::new(Paired {
        read_clock: Some(Box::new({
            let reads = Arc::clone(&reads);
            let clock = Arc::clone(&clock);
            let other = Arc::clone(&other);

            move || {
                let count = reads.fetch_add(1, Ordering::Relaxed);

                Arc::clone(if count == 0 { &clock } else { &other })
            }
        })),
        ..Paired::default()
    });
    let second = Arc::new(Paired {
        kind: "HTTP",
        clock: Arc::clone(&clock),
        ..Paired::default()
    });
    let joined =
        JoinedTransportServer::new(vec![Arc::<Paired>::clone(&first), second]).expect("a join");

    assert_eq!(
        reads.load(Ordering::Relaxed),
        1,
        "read once as it is joined"
    );
    assert!(Arc::ptr_eq(&joined.clock(), &clock), "its first clock");
    assert!(
        Arc::ptr_eq(&joined.clock(), &clock),
        "its first clock again"
    );
    assert_eq!(
        reads.load(Ordering::Relaxed),
        1,
        "no further read through the join"
    );
    assert!(
        Arc::ptr_eq(&first.clock(), &other),
        "another clock on a later read"
    );
    assert_eq!(
        reads.load(Ordering::Relaxed),
        2,
        "the transport read directly"
    );
}

// spec 15.14
#[tokio::test]
async fn refuses_to_join_two_transports_of_one_type() {
    let first =
        MemoryTransportServer::new(&MemoryTransportServerOptions::default()).expect("a server");
    let second =
        MemoryTransportServer::new(&MemoryTransportServerOptions::default()).expect("a server");
    let paired = Arc::new(Paired::default());

    assert_eq!(
        refusal_of(vec![
            Arc::new(first.clone()),
            Arc::<Paired>::clone(&paired),
            Arc::new(second),
        ]),
        "a join takes one transport of each type: two are MEMORY, whose handles might be one",
        "two of one type"
    );

    // a join names no type of its own, so no join takes it; nor is none taken, nor one on another
    // clock than the others
    let joined = JoinedTransportServer::new(vec![Arc::new(first)]).expect("a join");

    assert_eq!(joined.transport_type(), None, "no type of its own");
    assert_eq!(
        refusal_of(vec![Arc::new(joined), Arc::<Paired>::clone(&paired)]),
        "a join takes transports that name the type of their handles, never a join",
        "a join among them"
    );
    assert_eq!(
        refusal_of(Vec::new()),
        "a join takes one transport at least",
        "none"
    );

    let clock = SteppingClock::new(january_first());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let elsewhere = MemoryTransportServer::new(&MemoryTransportServerOptions {
        clock: Some(Arc::clone(&shared)),
        runtime: None,
        procedures: None,
    })
    .expect("a server");
    let other: SharedClock = SteppingClock::new(january_first());

    assert_eq!(
        refusal_of(vec![
            Arc::new(Paired {
                clock: other,
                ..Paired::default()
            }),
            Arc::new(elsewhere.clone()),
        ]),
        "a join's transports run on one clock",
        "two clocks"
    );

    // * one clock is the join's
    let together = JoinedTransportServer::new(vec![
        Arc::new(elsewhere),
        Arc::new(Paired {
            clock: Arc::clone(&shared),
            ..Paired::default()
        }),
    ])
    .expect("a join");

    assert!(Arc::ptr_eq(&together.clock(), &shared), "its one clock");
}

// spec 15.14
#[tokio::test]
async fn refuses_a_join_for_the_first_of_its_rules_any_transport_breaks_in_the_order_the_rules_are_stated()
 {
    let first: SharedClock = SteppingClock::new(january_first());
    let second: SharedClock = SteppingClock::new(january_first());
    let of = |kind: &'static str, clock: &SharedClock| -> Arc<dyn ServerTransport> {
        Arc::new(Paired {
            kind,
            clock: Arc::clone(clock),
            ..Paired::default()
        })
    };
    let a = of("A", &first);
    let b = of("B", &second);
    let join: Arc<dyn ServerTransport> =
        Arc::new(JoinedTransportServer::new(vec![of("C", &first)]).expect("a join"));

    // * each rule is judged over every transport before the next: a later rule's refusal means
    // every earlier one holds
    assert_eq!(
        [
            refusal_of(vec![Arc::clone(&a), Arc::clone(&b), Arc::clone(&a)]),
            refusal_of(vec![Arc::clone(&a), Arc::clone(&a), Arc::clone(&join)]),
            refusal_of(vec![Arc::clone(&a), Arc::clone(&b), Arc::clone(&join)]),
            refusal_of(vec![Arc::clone(&a), of("A", &second)]),
            refusal_of(vec![
                Arc::clone(&a),
                Arc::clone(&b),
                Arc::clone(&b),
                Arc::clone(&a),
            ]),
            refusal_of(Vec::new()),
        ],
        [
            "a join takes one transport of each type: two are A, whose handles might be one",
            "a join takes transports that name the type of their handles, never a join",
            "a join takes transports that name the type of their handles, never a join",
            "a join takes one transport of each type: two are A, whose handles might be one",
            "a join takes one transport of each type: two are B, whose handles might be one",
            "a join takes one transport at least",
        ]
    );
}

// spec 15.14
#[tokio::test]
async fn joins_two_transports_given_no_clock_on_the_platform_s() {
    let memory =
        MemoryTransportServer::new(&MemoryTransportServerOptions::default()).expect("a server");
    let broker = MemoryBroker::new(&MemoryBrokerOptions::default()).expect("a broker");
    let adapter: Arc<dyn BrokerAdapter> = Arc::new(
        broker
            .adapter(&MemoryBrokerAdapterOptions::new("server"))
            .expect("an adapter"),
    );
    // * no heartbeat: its PINGs, on the platform's timer, have nothing to reach
    let participant = BrokerParticipant::new(
        adapter,
        &BrokerParticipantOptions {
            heartbeat: Some(NEVER),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let brokered = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let clocks = [memory.clock(), brokered.clock()];
    let joined = JoinedTransportServer::new(vec![Arc::new(memory), Arc::new(brokered)])
        .expect("one clock, the platform's");
    let clock = joined.clock();

    assert_eq!(clock.description(), "the platform's", "the platform's");

    for each in &clocks {
        assert!(
            crate::runtime::clock::is_same(&clock, each),
            "each transport's"
        );
    }

    let server =
        Server::new(Arc::new(joined), &ServerOptions::default()).expect("a server on the join");

    assert!(
        crate::runtime::clock::is_same(&server.router().clock(), &clock),
        "a server over the join runs on it"
    );
    server.dispose().await.expect("disposed");
    participant.stop().await;
}

// spec 15.14
#[tokio::test]
async fn stops_every_transport_it_joined_and_sums_their_gauges() {
    let clock = SteppingClock::new(january_first());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let memory = memory_on(&shared).await;
    let held = Gauges {
        anomalies: vec!["a socket held twice".to_owned()],
        ceilings: BTreeMap::from([("connections", 10_000), ("largestAddressConnections", 64)]),
        connection_handles: core::iter::once(Arc::from(SOCKET)).collect(),
        counts: BTreeMap::from([("connections", 1), ("largestAddressConnections", 1)]),
    };

    let paired = Arc::new(Paired {
        held: Some(held),
        clock: Arc::clone(&shared),
        ..Paired::default()
    });
    // what counts nothing: its connections as its events told them
    let uncounted = Arc::new(Paired {
        kind: "HTTP",
        handle: Arc::from("type=HTTP;ip=127.0.0.1;port=50002;ordinal=1"),
        clock: Arc::clone(&shared),
        ..Paired::default()
    });
    let joined = JoinedTransportServer::new(vec![
        Arc::new(memory.clone()),
        Arc::<Paired>::clone(&paired),
        Arc::<Paired>::clone(&uncounted),
    ])
    .expect("a join");
    let first = memory_client_of(&shared);
    let second = memory_client_of(&shared);

    first
        .connect(&MemoryTransportClientConnectOptions::new(memory.clone()))
        .await
        .expect("connected");
    second
        .connect(&MemoryTransportClientConnectOptions::new(memory.clone()))
        .await
        .expect("connected");
    clock.settle().await;
    uncounted.open();

    let gauges = joined.gauges().expect("its gauges");
    let mut handles: Vec<ConnectionHandle> = memory
        .clients()
        .into_iter()
        .map(|client| client.connection_handle)
        .collect();

    handles.push(Arc::from(SOCKET));
    handles.push(Arc::clone(&uncounted.handle));
    handles.sort();

    assert_eq!(
        gauges.counts,
        BTreeMap::from([("connections", 4), ("largestAddressConnections", 1)]),
        "their counts summed"
    );
    assert_eq!(
        gauges.ceilings,
        BTreeMap::from([("connections", 10_000), ("largestAddressConnections", 64)]),
        "their ceilings summed"
    );
    assert_eq!(
        gauges.connection_handles.into_iter().collect::<Vec<_>>(),
        handles,
        "every connection"
    );
    assert_eq!(gauges.anomalies, ["a socket held twice"], "every anomaly");

    uncounted.closed();
    assert_eq!(
        joined
            .gauges()
            .expect("its gauges")
            .counts
            .get("connections"),
        Some(&3),
        "one closed, counted by its events"
    );

    joined.stop().await.expect("stopped");
    clock.settle().await;

    assert_eq!(
        (
            memory.ready_state(),
            first.ready_state(),
            second.ready_state()
        ),
        (ReadyState::Closed, ReadyState::Closed, ReadyState::Closed),
        "each stopped"
    );
    assert_eq!(paired.calls(), ["shutdown"], "the paired one stopped");
    assert_eq!(uncounted.calls(), ["shutdown"], "the uncounted one stopped");

    // what each counts once stopped: none of the memory's left, the paired one's as it says
    assert_eq!(
        joined.gauges().expect("its gauges").counts,
        BTreeMap::from([("connections", 1), ("largestAddressConnections", 1)]),
        "what each counts once stopped"
    );
}

// spec 15.14
#[tokio::test]
async fn serves_one_service_offered_once_to_a_client_of_each_transport() {
    let clock = SteppingClock::new(january_first());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let memory = memory_on(&shared).await;
    let brokered = brokered(&shared);
    let joined: Arc<dyn ServerTransport> = Arc::new(
        JoinedTransportServer::new(vec![
            Arc::new(memory.clone()),
            Arc::new(brokered.server.clone()),
        ])
        .expect("a join"),
    );
    let options = ServerOptions {
        clock: Some(Arc::clone(&shared)),
        ..ServerOptions::default()
    };
    let server = Server::new(Arc::clone(&joined), &options).expect("a server");
    let callers: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&callers);

    // * offered once, on the one server: each transport's client reaches it, both at once
    server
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
    server.services().on_debug(Arc::new(
        move |_error: Option<&TracedError>, step: &DebugEvent| {
            if step.direction == DebugDirection::Rx
                && let Some(handle) = &step.connection_handle
            {
                locked(&hearing).push(handle.to_string());
            }
        },
    ));
    brokered.server.start().await.expect("started");

    let in_memory = memory_client_of(&shared);
    let by_broker = broker_client_of(&brokered);
    let by_memory =
        Client::new(Arc::new(in_memory.clone()), &ClientOptions::default()).expect("a client");
    let over_broker =
        Client::new(Arc::new(by_broker.clone()), &ClientOptions::default()).expect("a client");

    by_memory
        .connect(&MemoryTransportClientConnectOptions::new(memory.clone()))
        .await
        .expect("connected");
    over_broker
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    clock.settle().await;

    let call = |client: &Client, text: &str| {
        client
            .services()
            .get_request(&echo(), RequestDependencies::new(TextCodec, TextCodec))
            .expect("echo asked")
            .call(text.to_owned(), &RequestOptions::default())
            .expect("echo called")
    };
    let from_memory = call(&by_memory.clone().into(), "from memory");
    let from_broker = call(&over_broker.clone().into(), "from a broker");

    clock.settle().await;
    assert_eq!(
        (
            from_memory.await.expect("echoed"),
            from_broker.await.expect("echoed")
        ),
        ("from memory".to_owned(), "from a broker".to_owned()),
        "each echoed"
    );

    let mut heard = locked(&callers).clone();

    heard.sort_unstable();
    assert_eq!(
        heard,
        [
            "type=BROKER;participant=client;ordinal=1",
            "type=MEMORY;ip=local;ordinal=1"
        ],
        "each through its transport"
    );
    assert!(
        Arc::ptr_eq(&server.transport(), &joined),
        "the join its transport"
    );
    assert_eq!(
        server.health().await.expect("distinct counts").status,
        HealthStatus::Pass,
        "healthy"
    );

    let gauges = server.gauges().await.expect("distinct counts");

    // both transports' connections counted as one transport's, and none of the router's left out
    assert_eq!(
        (
            gauges.transport.counts.get("connections").copied(),
            gauges.router.orphans
        ),
        (Some(2), 0),
        "both counted"
    );
    brokered.client_participant.stop().await;
    brokered.server_participant.stop().await;
}

// what the join tells of each message, its first byte and its connection, as a line
struct Messages(Arc<Mutex<Vec<String>>>);

impl ServerListener for Messages {
    fn on_message(&self, message: TransportMessage, connection_handle: &ConnectionHandle) {
        locked(&self.0).push(format!(
            "message {} {connection_handle}",
            message.data.first().copied().unwrap_or_default()
        ));
    }
}

// spec 15.12.17, 15.14: the twin of "a joined transport pauses the connection on the transport
// that drew it"
#[tokio::test]
async fn a_joined_transport_pauses_the_connection_on_the_transport_that_drew_it() {
    let clock = SteppingClock::new(january_first());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let memory = memory_on(&shared).await;
    let paired = Arc::new(Paired {
        clock: Arc::clone(&shared),
        ..Paired::default()
    });
    let joined = JoinedTransportServer::new(vec![
        Arc::new(memory.clone()),
        Arc::<Paired>::clone(&paired),
    ])
    .expect("a join");
    let told: Arc<Mutex<Vec<String>>> = Arc::default();

    joined.listen(Arc::new(Messages(Arc::clone(&told))));

    let client = memory_client_of(&shared);
    let connecting = client.connect(&MemoryTransportClientConnectOptions::new(memory.clone()));

    clock.settle().await;
    connecting.await.expect("connected");
    paired.open();

    let local: ConnectionHandle = Arc::from("type=MEMORY;ip=local;ordinal=1");
    let socket: ConnectionHandle = Arc::from(SOCKET);

    // * the WebSocket-typed one's pause and resume asked of it alone
    joined.pause(&socket);
    joined.resume(&socket);

    assert_eq!(
        paired.calls(),
        [format!("pause {SOCKET}"), format!("resume {SOCKET}")],
        "asked of the transport that drew it"
    );

    // the in-memory one's held by it, in order, until resumed
    joined.pause(&local);

    for byte in [1_u8, 2] {
        client
            .send(TransportMessage {
                data: Bytes::copy_from_slice(&[byte]),
                ..TransportMessage::default()
            })
            .expect("sent");
    }

    clock.settle().await;

    assert!(locked(&told).is_empty(), "nothing told while paused");

    joined.resume(&local);
    clock.settle().await;

    assert_eq!(
        *locked(&told),
        [
            "message 1 type=MEMORY;ip=local;ordinal=1",
            "message 2 type=MEMORY;ip=local;ordinal=1"
        ],
        "each told, in order, once resumed"
    );
    assert_eq!(
        paired.calls(),
        [format!("pause {SOCKET}"), format!("resume {SOCKET}")],
        "nothing more asked of the other"
    );

    // a handle no transport of it drew is asked of none
    joined.pause(&Arc::from("type=HTTP;ip=127.0.0.1;port=50003;ordinal=1"));

    assert_eq!(paired.calls().len(), 2, "none asked");
}

const fn address_of(service_id: u16, procedure_id: u16) -> ProcedureAddress {
    ProcedureAddress {
        service_id,
        procedure_id,
    }
}

// spec 9.11, 15.14: the twin of "a joined transport answers whether a connection takes a procedure
// by the transport that drew its handle"
#[tokio::test]
async fn a_joined_transport_answers_whether_a_connection_takes_a_procedure_by_the_transport_that_drew_its_handle()
 {
    let clock = SteppingClock::new(january_first());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let memory = MemoryTransportServer::new(&MemoryTransportServerOptions {
        clock: Some(Arc::clone(&shared)),
        runtime: None,
        procedures: Some(vec![address_of(1, 1)]),
    })
    .expect("a server");
    let paired = Arc::new(Paired {
        taking: Some(vec![address_of(1, 2)]),
        clock: Arc::clone(&shared),
        ..Paired::default()
    });
    let joined = JoinedTransportServer::new(vec![Arc::new(memory), Arc::<Paired>::clone(&paired)])
        .expect("a join");
    let local: ConnectionHandle = Arc::from("type=MEMORY;ip=local;ordinal=1");
    let socket: ConnectionHandle = Arc::from(SOCKET);

    // * each asked of the transport that drew it, by its handle's type
    assert!(
        joined.takes_procedure(&local, address_of(1, 1)),
        "the in-memory one takes 1/1"
    );
    assert!(
        !joined.takes_procedure(&local, address_of(1, 2)),
        "the in-memory one does not take 1/2"
    );
    assert!(
        joined.takes_procedure(&socket, address_of(1, 2)),
        "the WebSocket-typed one takes 1/2"
    );
    assert!(
        !joined.takes_procedure(&socket, address_of(1, 1)),
        "the WebSocket-typed one does not take 1/1"
    );
    assert_eq!(
        paired.calls(),
        [format!("takes 1/2 {SOCKET}"), format!("takes 1/1 {SOCKET}")],
        "the other asked of its own connection alone"
    );

    // a handle no transport of it drew takes none, and is asked of none
    assert!(
        !joined.takes_procedure(
            &Arc::from("type=HTTP;ip=127.0.0.1;port=50003;ordinal=1"),
            address_of(1, 1)
        ),
        "a handle of no transport of it takes nothing"
    );
    assert_eq!(paired.calls().len(), 2, "none asked");
}

// spec 9.11, 15.14: the twin of "a joined transport asks of procedures only when one of its
// transports names them"
#[tokio::test]
async fn a_joined_transport_asks_of_procedures_only_when_one_of_its_transports_names_them() {
    let clock = SteppingClock::new(january_first());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let memory = memory_on(&shared).await;
    let unnamed = JoinedTransportServer::new(vec![
        Arc::new(memory.clone()),
        Arc::new(Paired {
            clock: Arc::clone(&shared),
            ..Paired::default()
        }),
    ])
    .expect("a join");

    assert!(
        !unnamed.names_procedures(),
        "none of its transports names procedures"
    );

    let named = JoinedTransportServer::new(vec![
        Arc::new(memory),
        Arc::new(Paired {
            taking: Some(Vec::new()),
            clock: Arc::clone(&shared),
            ..Paired::default()
        }),
    ])
    .expect("a join");

    assert!(
        named.names_procedures(),
        "one of its transports names procedures"
    );
    // * the one that names none takes every procedure, as it would alone
    assert!(
        named.takes_procedure(
            &Arc::from("type=MEMORY;ip=local;ordinal=1"),
            address_of(9, 9)
        ),
        "the in-memory one takes every procedure"
    );
    assert!(
        !named.takes_procedure(&Arc::from(SOCKET), address_of(9, 9)),
        "the WebSocket-typed one, given none, takes none"
    );
}

// a transport of `kind` whose stop waits for its gate, when it has one, then ends as `ending` says
struct Stopping {
    kind: &'static str,
    gate: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    ending: Option<&'static str>,
    calls: Mutex<Vec<String>>,
}

impl core::fmt::Debug for Stopping {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter
            .debug_struct("Stopping")
            .field("kind", &self.kind)
            .finish_non_exhaustive()
    }
}

impl ServerTransport for Stopping {
    fn send(
        &self,
        _message: TransportMessage,
        _connection_handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        Ok(Sent::Done)
    }

    fn close(&self, _connection_handle: &ConnectionHandle) -> BoxFuture<bool> {
        Box::pin(async { true })
    }

    fn listen(&self, _listener: Arc<dyn ServerListener>) {}

    fn unlisten(&self, _listener: &Arc<dyn ServerListener>) {}

    fn pause(&self, _connection_handle: &ConnectionHandle) {}

    fn resume(&self, _connection_handle: &ConnectionHandle) {}

    fn clock(&self) -> SharedClock {
        Arc::new(platform_clock().expect("a platform clock"))
    }

    fn stop(&self) -> BoxFuture<Result<(), RouterError>> {
        let gate = locked(&self.gate).take();
        let ending = self.ending;

        locked(&self.calls).push("stop".to_owned());

        Box::pin(async move {
            if let Some(gate) = gate {
                drop(gate.await);
            }

            ending.map_or(Ok(()), |message| {
                Err(RouterError::Other(Arc::new(std::io::Error::other(message))))
            })
        })
    }

    fn transport_type(&self) -> Option<&str> {
        Some(self.kind)
    }
}

#[tokio::test]
async fn fails_its_dispose_with_what_a_transport_it_joined_failed_to_stop_with_once_every_other_settled()
 {
    let (release, gate) = tokio::sync::oneshot::channel();
    let failing = Arc::new(Stopping {
        kind: "HTTP",
        gate: Mutex::new(None),
        ending: Some("a stop that fails"),
        calls: Mutex::default(),
    });
    let other = Arc::new(Stopping {
        kind: "WS",
        gate: Mutex::new(Some(gate)),
        ending: None,
        calls: Mutex::default(),
    });
    let joined = JoinedTransportServer::new(vec![
        Arc::<Stopping>::clone(&failing),
        Arc::<Stopping>::clone(&other),
    ])
    .expect("a join");
    let disposing = crate::testing::spawn(joined.dispose());

    crate::testing::yield_now().await;

    // * the failing one failed already: its join waits on the other
    assert!(!disposing.is_finished(), "not settled before the other");
    assert_eq!(
        (locked(&failing.calls).clone(), locked(&other.calls).clone()),
        (vec!["stop".to_owned()], vec!["stop".to_owned()]),
        "each stopped, neither having a dispose of its own"
    );

    release.send(()).expect("released");

    let refused = disposing.await.expect("settled").expect_err("its failure");

    assert_eq!(
        refused.to_string(),
        "a stop that fails",
        "what it failed with"
    );
}

#[tokio::test]
async fn asks_every_transport_it_joined_though_one_throws_as_it_is_asked_its_stop_and_its_dispose_failing_with_it()
 {
    for is_disposed in [false, true] {
        let breaking = ActingServer::new(Arc::new(platform_clock().expect("a platform clock")));

        breaking.stopping.panics("asked");
        breaking.disposed.gives(|| panic!("asked"));

        let memory = MemoryTransportServer::new(&MemoryTransportServerOptions::default())
            .expect("a memory transport");

        memory.start().await.expect("started");

        let joined = JoinedTransportServer::new(vec![
            Arc::<ActingServer>::clone(&breaking),
            Arc::new(memory.clone()),
        ])
        .expect("a join");
        let ending = if is_disposed {
            joined.dispose()
        } else {
            joined.stop()
        };

        assert_eq!(
            settled(ending).await,
            Err("a transport panicked: asked".to_owned()),
            "its failure, disposed {is_disposed}"
        );
        assert_eq!(
            memory.ready_state(),
            ReadyState::Closed,
            "the other ended, disposed {is_disposed}"
        );
    }
}

// decision 0003
#[tokio::test]
async fn asks_once_a_transport_that_disposes_of_its_join_within_its_own_dispose_every_dispose_settling()
 {
    let acting = ActingServer::new(Arc::new(platform_clock().expect("a platform clock")));
    let stopped = Arc::new(Stopping {
        kind: "HTTP",
        gate: Mutex::new(None),
        ending: None,
        calls: Mutex::default(),
    });
    let joined = Arc::new(
        JoinedTransportServer::new(vec![
            Arc::<ActingServer>::clone(&acting),
            Arc::<Stopping>::clone(&stopped),
        ])
        .expect("a join"),
    );
    let within: Made = Arc::default();
    let (kept, again) = (Arc::clone(&within), Arc::downgrade(&joined));
    let is_within = AtomicBool::new(false);

    acting.disposed.gives(move || {
        // ! once alone, and set first: with nothing kept, each would make another
        if !is_within.swap(true, Ordering::SeqCst)
            && let Some(joined) = again.upgrade()
        {
            let made = joined.dispose();

            *locked(&kept) = Some(made);
        }

        Box::pin(async { Ok(()) })
    });

    assert_eq!(settled(joined.dispose()).await, Ok(()));

    let made = locked(&within).take().expect("made within");

    assert_eq!(settled(made).await, Ok(()));
    assert_eq!(
        (acting.disposed.asked(), locked(&stopped.calls).clone()),
        (1, vec!["stop".to_owned()])
    );
}

#[tokio::test]
async fn refuses_a_start_once_disposed_its_state_kept_and_disposes_once_stopping_it_first() {
    let memory = MemoryTransportServer::new(&MemoryTransportServerOptions::default())
        .expect("a memory transport");
    // what gives no dispose of its own: stopped alone
    let stopped = Arc::new(Stopping {
        kind: "HTTP",
        gate: Mutex::new(None),
        ending: None,
        calls: Mutex::default(),
    });
    let joined = JoinedTransportServer::new(vec![
        Arc::new(memory.clone()),
        Arc::<Stopping>::clone(&stopped),
    ])
    .expect("a join");

    memory.start().await.expect("started");

    // * two disposes: each transport it joined disposed once, stopped first, which both settle with,
    // the second though the first's future is dropped
    let (first, second) = (joined.dispose(), joined.dispose());

    drop(first);
    assert_eq!(settled(second).await, Ok(()), "disposed");
    assert_eq!(memory.ready_state(), ReadyState::Closed, "stopped first");
    assert_eq!(*locked(&stopped.calls), ["stop"], "the other stopped, once");
    assert_eq!(
        settled(memory.start()).await,
        Err("the transport server is disposed".to_owned()),
        "a start refused"
    );
    assert_eq!(memory.ready_state(), ReadyState::Closed, "its state kept");
    joined.dispose().await.expect("a later one too");
    assert_eq!(*locked(&stopped.calls), ["stop"], "nothing asked again");
}

#[tokio::test]
async fn joined_transport_diagnostics_name_their_transport_parts() {
    let memory = MemoryTransportServer::new(&MemoryTransportServerOptions::default())
        .expect("a memory transport");
    let expected = format!("JoinedTransportServer {{ transports: [{memory:?}], .. }}");
    let transport: Arc<dyn ServerTransport> = Arc::new(memory);
    let joined = JoinedTransportServer::new(vec![transport]).expect("joined");
    assert_eq!(format!("{joined:?}"), expected);
    joined.stop().await.expect("stopped");
}
