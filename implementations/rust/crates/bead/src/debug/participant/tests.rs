//! A participant's parcel trace, by the other sides' sentences (debugging 13), and the parcels it
//! publishes, the same whether anyone listens or not (debugging 2.1).

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use bytes::Bytes;

use super::{ParcelVerdict, ParticipantDebugEvent, ParticipantDebugListener};
use crate::broker::adapter::{
    BrokerAdapter, BrokerCapabilities, BrokerDelivery, BrokerDown, BrokerError, BrokerListener,
    BrokerMessage, BrokerPublication, BrokerPublished, BrokerStart, BrokerSubscription,
};
use crate::broker::client::{
    BrokerTransportClient, BrokerTransportClientConnectOptions, BrokerTransportClientOptions,
};
use crate::broker::memory::{
    MemoryBroker, MemoryBrokerAdapter, MemoryBrokerAdapterOptions, MemoryBrokerOptions,
};
use crate::broker::parcel::{
    Parcel, ParcelRead, encode_parcel, flags, kinds, read_parcel, write_parcel,
};
use crate::broker::participant::{BrokerParticipant, BrokerParticipantOptions};
use crate::broker::server::{BrokerTransportServer, BrokerTransportServerOptions};
use crate::clock::SharedClock;
use crate::debug::DebugDirection;
use crate::duration::NEVER;
use crate::router::types::{BoxFuture, TransportMessage};
use crate::testing::SteppingClock;
use crate::transport::{
    RouterClientTransport, ServerTransport, TransportClientDisconnectOptions,
    TransportClientReconnectDelay, TransportClientReconnectOptions,
};

type Events = Arc<Mutex<Vec<ParticipantDebugEvent>>>;

#[derive(Debug, Default)]
struct NameControl {
    lose: AtomicBool,
    calls: AtomicUsize,
    refusal: Mutex<Option<tokio::sync::oneshot::Receiver<Result<(), BrokerError>>>>,
    holding: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    asked: AtomicBool,
    ordered: AtomicBool,
    joined: AtomicBool,
    joined_notice: tokio::sync::Notify,
}

#[derive(Debug)]
struct ControlledNames {
    inner: MemoryBrokerAdapter,
    control: Arc<NameControl>,
    at_once: bool,
}

impl BrokerAdapter for ControlledNames {
    fn transport_type(&self) -> &str {
        self.inner.transport_type()
    }
    fn id(&self) -> &str {
        self.inner.id()
    }
    fn capabilities(&self) -> BrokerCapabilities {
        self.inner.capabilities()
    }
    fn delivery(&self) -> BrokerDelivery {
        self.inner.delivery()
    }
    fn is_secure(&self) -> bool {
        self.inner.is_secure()
    }
    fn receive_bound(&self, topic: &[String]) -> u64 {
        self.inner.receive_bound(topic)
    }
    fn maximum_payload_bytes(&self, topic: &[String]) -> u64 {
        self.inner.maximum_payload_bytes(topic)
    }
    fn listen(&self, listener: Arc<dyn BrokerListener>) {
        self.inner.listen(listener);
    }
    fn unlisten(&self, listener: &Arc<dyn BrokerListener>) {
        self.inner.unlisten(listener);
    }
    fn start(&self, options: BrokerStart) -> BoxFuture<Result<(), BrokerError>> {
        self.inner.start(options)
    }
    fn subscribe(
        &self,
        topic: &[String],
        options: BrokerSubscription,
    ) -> BoxFuture<Result<(), BrokerError>> {
        let subscribing = self.inner.subscribe(topic, options);
        if topic.get(1).is_none_or(|part| part != "s") {
            return subscribing;
        }
        let Some(holding) = locked(&self.control.holding).take() else {
            return subscribing;
        };
        self.control.asked.store(true, Ordering::SeqCst);
        let control = Arc::clone(&self.control);
        Box::pin(async move {
            holding.await.ok();
            let result = subscribing.await;
            control.joined.store(true, Ordering::SeqCst);
            control.joined_notice.notify_waiters();
            result
        })
    }
    fn unsubscribe(&self, topic: &[String]) -> BoxFuture<Result<(), BrokerError>> {
        let leaving = self.inner.unsubscribe(topic);
        if topic.get(1).is_none_or(|part| part != "s") {
            return leaving;
        }
        self.control.calls.fetch_add(1, Ordering::SeqCst);
        if self.control.lose.swap(false, Ordering::SeqCst) {
            self.inner.lose();
        }
        let refusing = locked(&self.control.refusal).take();
        if let Some(refusing) = refusing {
            drop(leaving);
            return Box::pin(async move {
                refusing
                    .await
                    .unwrap_or_else(|_| Err(BrokerError::failed("the test releases its refusal")))
            });
        }
        if self.control.ordered.load(Ordering::SeqCst) {
            let control = Arc::clone(&self.control);
            return Box::pin(async move {
                while !control.joined.load(Ordering::SeqCst) {
                    let notice = control.joined_notice.notified();
                    if !control.joined.load(Ordering::SeqCst) {
                        notice.await;
                    }
                }
                leaving.await
            });
        }
        if self.at_once {
            drop(crate::testing::spawn(leaving));
            return Box::pin(async { Ok(()) });
        }
        leaving
    }
    fn publish(
        &self,
        publication: BrokerPublication,
    ) -> BoxFuture<Result<BrokerPublished, BrokerError>> {
        self.inner.publish(publication)
    }
    fn stop(&self) -> BoxFuture<()> {
        self.inner.stop()
    }
}

fn transition_steps(events: &[ParticipantDebugEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(|event| {
            match event.event {
                "names" => Some(if event.is_held == Some(true) {
                    "held"
                } else {
                    "let-go"
                }),
                "link" => event.state,
                "report" => Some("report"),
                _ if is_close(event) => Some("close"),
                _ => None,
            }
            .map(str::to_owned)
        })
        .collect()
}

#[tokio::test]
async fn orders_a_served_name_against_link_up_on_a_server_start_and_a_participant_restart() {
    let pair = TracePair::of().await;
    assert_eq!(
        transition_steps(&locked(&pair.server_events)),
        ["held", "up"]
    );
    pair.server.stop().await.unwrap();
    pair.server_participant.stop().await;
    let from = locked(&pair.server_events).len();
    pair.server.start().await.unwrap();
    assert_eq!(
        transition_steps(&told_from(&pair.server_events, from)),
        ["held", "up"]
    );
    pair.server_participant.stop().await;
    let from = locked(&pair.server_events).len();
    pair.server_participant.start().await.unwrap();
    assert_eq!(
        transition_steps(&told_from(&pair.server_events, from)),
        ["held", "up"]
    );
    assert_eq!(
        pair.server_participant
            .names()
            .into_iter()
            .collect::<Vec<_>>(),
        ["interop"]
    );
    pair.stop().await;
}

#[tokio::test]
async fn orders_a_server_let_go_against_a_participant_link_lost_at_stop_and_at_capacity() {
    for at_once in [false, true] {
        for at_capacity in [false, true] {
            let control = Arc::new(NameControl::default());
            let pair = TracePair::with(&TracePairOptions {
                is_at_once: at_once,
                maximum_connections: at_capacity.then_some(1),
                control: Some(Arc::clone(&control)),
            })
            .await;
            if at_capacity {
                pair.client
                    .disconnect(&TransportClientDisconnectOptions::default())
                    .unwrap()
                    .await;
                settle(&pair.clock, &pair.server_clock).await;
                assert_eq!(
                    pair.server_participant
                        .names()
                        .into_iter()
                        .collect::<Vec<_>>(),
                    ["interop"]
                );
            }
            let from = locked(&pair.server_events).len();
            control.lose.store(true, Ordering::SeqCst);
            if at_capacity {
                pair.client
                    .connect(&BrokerTransportClientConnectOptions::new("interop"))
                    .await
                    .expect("the connection opens before its link is lost");
            } else {
                pair.server.stop().await.unwrap();
            }
            settle(&pair.clock, &pair.server_clock).await;
            let expected = if at_capacity {
                vec!["down", "let-go", "held", "up"]
            } else if at_once {
                vec!["close", "let-go", "down", "up"]
            } else {
                vec!["close", "down", "let-go", "up"]
            };
            assert_eq!(
                transition_steps(&told_from(&pair.server_events, from)),
                expected
            );
            assert_eq!(
                pair.server_participant
                    .names()
                    .into_iter()
                    .collect::<Vec<_>>(),
                if at_capacity { vec!["interop"] } else { vec![] }
            );
            pair.stop().await;
        }
    }
}

#[tokio::test]
async fn counts_a_name_let_go_by_a_server_stop_and_a_participant_stop_called_together() {
    for is_at_once in [false, true] {
        let pair = TracePair::with(&TracePairOptions {
            is_at_once,
            ..TracePairOptions::default()
        })
        .await;
        let from = locked(&pair.server_events).len();
        let server = pair.server.stop();
        let participant = pair.server_participant.stop();
        server.await.unwrap();
        participant.await;
        settle(&pair.clock, &pair.server_clock).await;
        assert_eq!(
            transition_steps(&told_from(&pair.server_events, from)),
            ["close", "let-go", "let-go", "stopped"]
        );
        assert!(pair.server_participant.names().is_empty());
        pair.stop().await;
    }
}

#[tokio::test]
async fn reports_a_refused_server_let_go_after_its_participant_loses_and_regains_its_link() {
    let control = Arc::new(NameControl::default());
    let pair = TracePair::with(&TracePairOptions {
        control: Some(Arc::clone(&control)),
        ..TracePairOptions::default()
    })
    .await;
    let (refuse, refusing) = tokio::sync::oneshot::channel();
    *locked(&control.refusal) = Some(refusing);
    control.lose.store(true, Ordering::SeqCst);
    let from = locked(&pair.server_events).len();
    let stopping = pair.server.stop();
    settle(&pair.clock, &pair.server_clock).await;
    assert!(pair.server_participant.is_linked());
    refuse
        .send(Err(BrokerError::failed(
            "the broker refuses to let the name go",
        )))
        .unwrap();
    stopping.await.unwrap();
    settle(&pair.clock, &pair.server_clock).await;
    assert_eq!(
        transition_steps(&told_from(&pair.server_events, from)),
        ["close", "down", "up", "report"]
    );
    assert!(pair.server_participant.names().is_empty());
    pair.stop().await;
}

#[tokio::test]
async fn counts_a_refused_server_let_go_and_its_names_with_and_without_an_open_connection() {
    for connected in [false, true] {
        let control = Arc::new(NameControl::default());
        let pair = TracePair::with(&TracePairOptions {
            control: Some(Arc::clone(&control)),
            ..TracePairOptions::default()
        })
        .await;
        if !connected {
            pair.client
                .disconnect(&TransportClientDisconnectOptions::default())
                .unwrap()
                .await;
            settle(&pair.clock, &pair.server_clock).await;
        }
        let before = control.calls.load(Ordering::SeqCst);
        let from = locked(&pair.server_events).len();
        let (refuse, refusing) = tokio::sync::oneshot::channel();
        *locked(&control.refusal) = Some(refusing);
        let stopping = pair.server.stop();
        settle(&pair.clock, &pair.server_clock).await;
        refuse
            .send(Err(BrokerError::failed(
                "the broker refuses to let the name go",
            )))
            .unwrap();
        stopping.await.unwrap();
        settle(&pair.clock, &pair.server_clock).await;
        assert_eq!(control.calls.load(Ordering::SeqCst) - before, 1);
        assert_eq!(
            pair.server_participant
                .names()
                .into_iter()
                .collect::<Vec<_>>(),
            ["interop"]
        );
        assert_eq!(
            transition_steps(&told_from(&pair.server_events, from)),
            if connected {
                vec!["close", "report"]
            } else {
                vec!["report"]
            }
        );
        pair.stop().await;
    }
}

#[tokio::test]
async fn orders_a_pending_capacity_rejoin_against_a_server_stop() {
    for in_order in [false, true] {
        let control = Arc::new(NameControl::default());
        let pair = TracePair::with(&TracePairOptions {
            maximum_connections: Some(1),
            control: Some(Arc::clone(&control)),
            ..TracePairOptions::default()
        })
        .await;
        assert!(pair.server_participant.names().is_empty());
        let (release, holding) = tokio::sync::oneshot::channel();
        *locked(&control.holding) = Some(holding);
        control.ordered.store(in_order, Ordering::SeqCst);
        pair.client_participant.stop().await;
        settle(&pair.clock, &pair.server_clock).await;
        assert!(control.asked.load(Ordering::SeqCst));
        let from = locked(&pair.server_events).len();
        let before = control.calls.load(Ordering::SeqCst);
        let stopping = pair.server.stop();
        settle(&pair.clock, &pair.server_clock).await;
        assert_eq!(control.calls.load(Ordering::SeqCst), before + 1);
        release.send(()).unwrap();
        stopping.await.unwrap();
        settle(&pair.clock, &pair.server_clock).await;
        assert_eq!(
            transition_steps(&told_from(&pair.server_events, from)),
            ["let-go"]
        );
        assert!(pair.server_participant.names().is_empty());
        pair.stop().await;
    }
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn hear(events: &Events) -> ParticipantDebugListener {
    let events = Arc::clone(events);

    Arc::new(move |event| locked(&events).push(event.clone()))
}

struct Accepting(Arc<Mutex<Option<Parcel>>>);

impl BrokerListener for Accepting {
    fn on_message(&self, message: &BrokerMessage) {
        if let ParcelRead::Parcel(parcel) = read_parcel(message.payload())
            && parcel.kind == kinds::ACCEPT
        {
            *locked(&self.0) = Some(parcel);
        }
    }

    fn on_down(&self, _down: BrokerDown) {}
}

/// A peer's ear: each OPEN it heard, in its order.
struct Opening(Arc<Mutex<Vec<Parcel>>>);

impl BrokerListener for Opening {
    fn on_message(&self, message: &BrokerMessage) {
        if let ParcelRead::Parcel(parcel) = read_parcel(message.payload())
            && parcel.kind == kinds::OPEN
        {
            locked(&self.0).push(parcel);
        }
    }

    fn on_down(&self, _down: BrokerDown) {}
}

struct TracePair {
    broker: MemoryBroker,
    clock: Arc<SteppingClock>,
    server_clock: Arc<SteppingClock>,
    client_adapter: MemoryBrokerAdapter,
    server_adapter: MemoryBrokerAdapter,
    client_participant: BrokerParticipant,
    server_participant: BrokerParticipant,
    client: BrokerTransportClient,
    server: BrokerTransportServer,
    events: Events,
    server_events: Events,
    listener: ParticipantDebugListener,
    listening: crate::transport::ListenerId,
    accept: Parcel,
}

/// How a pair is built beyond what every pair shares.
#[derive(Default)]
struct TracePairOptions {
    /// The server's participant over an adapter that says each name let go at once.
    is_at_once: bool,
    /// The server's transport in a group of this many connections at most.
    maximum_connections: Option<u64>,
    /// The subscription and unsubscription completions a matrix case controls.
    control: Option<Arc<NameControl>>,
}

impl TracePair {
    async fn of() -> Self {
        Self::with(&TracePairOptions::default()).await
    }

    async fn with(options: &TracePairOptions) -> Self {
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let server_clock = SteppingClock::new(crate::testing::instants::new_year());
        let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
        let broker = MemoryBroker::new(&MemoryBrokerOptions {
            clock: Some(Arc::<SteppingClock>::clone(&server_clock)),
            ..MemoryBrokerOptions::default()
        })
        .expect("a broker");
        let client_adapter = broker
            .adapter(&MemoryBrokerAdapterOptions::new("client"))
            .expect("an adapter");
        let server_adapter = broker
            .adapter(&MemoryBrokerAdapterOptions::new("server"))
            .expect("an adapter");
        let client_participant = BrokerParticipant::new(
            Arc::new(client_adapter.clone()),
            &BrokerParticipantOptions {
                clock: Some(Arc::clone(&shared)),
                heartbeat: Some(NEVER),
                reconnect: Some(TransportClientReconnectOptions {
                    delay: Some(TransportClientReconnectDelay::Fixed(Duration::ZERO)),
                    ..TransportClientReconnectOptions::default()
                }),
                ..BrokerParticipantOptions::default()
            },
        )
        .expect("a participant");
        let adapter: Arc<dyn BrokerAdapter> = if let Some(control) = &options.control {
            Arc::new(ControlledNames {
                inner: server_adapter.clone(),
                control: Arc::clone(control),
                at_once: options.is_at_once,
            })
        } else if options.is_at_once {
            Arc::new(AtOnce {
                inner: server_adapter.clone(),
            })
        } else {
            Arc::new(server_adapter.clone())
        };
        // * a separate clock: the client's reading counter measures its participant alone
        let server_participant = BrokerParticipant::new(
            adapter,
            &BrokerParticipantOptions {
                clock: Some(Arc::<SteppingClock>::clone(&server_clock)),
                heartbeat: Some(NEVER),
                ..BrokerParticipantOptions::default()
            },
        )
        .expect("a participant");
        let events = Events::default();
        let server_events = Events::default();
        let listener = hear(&events);
        let accepted = Arc::new(Mutex::new(None));

        client_adapter.listen(Arc::new(Accepting(Arc::clone(&accepted))));

        let listening = client_participant.on_debug(Arc::clone(&listener));

        server_participant.on_debug(hear(&server_events));

        let mut server_options = BrokerTransportServerOptions::new(["interop"]);

        if let Some(maximum_connections) = options.maximum_connections {
            server_options.is_in_group = Some(true);
            server_options.maximum_connections = Some(maximum_connections);
        }

        let server = server_participant
            .server(&server_options)
            .expect("a server");
        let client = client_participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");

        server.start().await.expect("started");
        client
            .connect(&BrokerTransportClientConnectOptions::new("interop"))
            .await
            .expect("connected");
        settle(&clock, &server_clock).await;

        // * the participant holds the exact pair it drew, without a test choosing either half
        let accept = locked(&accepted)
            .clone()
            .expect("the ACCEPT reaches the client");

        Self {
            broker,
            clock,
            server_clock,
            client_adapter,
            server_adapter,
            client_participant,
            server_participant,
            client,
            server,
            events,
            server_events,
            listener,
            listening,
            accept,
        }
    }

    async fn send(&self, payload: Bytes) {
        self.server_adapter
            .publish(BrokerPublication::new(["bead", "i", "client"], payload))
            .await
            .expect("published");
        settle(&self.clock, &self.server_clock).await;
    }

    async fn publish(&self, payload: Bytes, place: &str) {
        self.client_adapter
            .publish(BrokerPublication::new(
                [
                    "bead",
                    place,
                    if place == "s" { "interop" } else { "client" },
                ],
                payload,
            ))
            .await
            .expect("published");
        settle(&self.clock, &self.server_clock).await;
    }

    async fn stop(&self) {
        self.client_participant.stop().await;
        self.server_participant.stop().await;
    }
}

async fn settle(clock: &SteppingClock, server_clock: &SteppingClock) {
    // * the server's owner has its own clock: settle across both owners and the broker
    for _ in 0..50 {
        crate::testing::yield_now().await;
    }
    clock.settle().await;
    server_clock.settle().await;
    clock.settle().await;
    for _ in 0..50 {
        crate::testing::yield_now().await;
    }
}

fn written(parcel: &Parcel) -> Bytes {
    write_parcel(parcel).expect("written")
}

fn encoded(parcel: &Parcel) -> Bytes {
    encode_parcel(parcel).expect("encoded").into()
}

fn incoming(events: &Events) -> Vec<ParticipantDebugEvent> {
    locked(events)
        .iter()
        .filter(|event| event.direction == Some(DebugDirection::Rx))
        .cloned()
        .collect()
}

fn verdicts(events: &Events) -> Vec<Option<ParcelVerdict>> {
    incoming(events).iter().map(|event| event.verdict).collect()
}

// the events a participant told from a mark on
fn told_from(events: &Events, from: usize) -> Vec<ParticipantDebugEvent> {
    locked(events).get(from..).unwrap_or_default().to_vec()
}

// a CLOSE a participant sent as it stops
fn is_close(event: &ParticipantDebugEvent) -> bool {
    event.kind.as_deref() == Some("CLOSE")
        && event.direction == Some(DebugDirection::Tx)
        && event.code == Some(1001)
}

// each name told held or let go, by its name, its holding and its group
fn names_told(
    told: &[ParticipantDebugEvent],
) -> Vec<(Option<String>, Option<bool>, Option<String>)> {
    told.iter()
        .filter(|event| event.event == "names")
        .map(|event| (event.name.clone(), event.is_held, event.group.clone()))
        .collect()
}

// a server transport's stop: its CLOSE, then its name let go once, no link event, and its
// participant still linked, holding no name
fn assert_told_its_name_let_go_and_no_link_event(pair: &TracePair, from: usize) {
    let told = told_from(&pair.server_events, from);
    let close = told.iter().position(is_close).expect("its CLOSE");
    let names = told
        .iter()
        .position(|event| event.event == "names")
        .expect("its name let go");

    assert!(close < names, "its CLOSE, then its name let go");
    assert_eq!(
        names_told(&told),
        [(Some("interop".to_owned()), Some(false), None)],
        "its name let go, once"
    );
    assert!(
        told.iter().all(|event| event.event != "link"),
        "no link event of its own"
    );
    assert!(
        pair.server_participant.is_linked(),
        "its participant still linked"
    );
    assert!(
        pair.server_participant.names().is_empty(),
        "none held once its transport stopped"
    );
}

#[expect(
    clippy::too_many_lines,
    reason = "the twin plays every incoming verdict in one connection's history"
)]
// debugging 13.2, 13.4
#[tokio::test]
async fn traces_each_incoming_verdict_once_after_judgment_and_names_a_loss_by_its_awaited_and_received_sequences()
 {
    let pair = TracePair::of().await;

    locked(&pair.events).clear();

    let parcel = Parcel {
        kind: kinds::PONG,
        answers: Some(2),
        sequence: 3,
        flags: Some(0),
        ..pair.accept.clone()
    };

    pair.send(written(&parcel)).await;
    pair.send(written(&parcel)).await;
    pair.send(encoded(&Parcel {
        kind: 0x80,
        flags: Some(0xff),
        sequence: 4,
        ..parcel.clone()
    }))
    .await;
    pair.send(written(&Parcel {
        sequence: 6,
        ..parcel.clone()
    }))
    .await;
    assert_eq!(
        verdicts(&pair.events),
        [
            Some(ParcelVerdict::Taken),
            Some(ParcelVerdict::Copy),
            Some(ParcelVerdict::Advisory),
            Some(ParcelVerdict::Loss)
        ],
        "each judgment once"
    );
    let received = incoming(&pair.events);
    let advisory = received
        .iter()
        .find(|event| event.verdict == Some(ParcelVerdict::Advisory))
        .expect("an advisory");
    let loss = received
        .iter()
        .find(|event| event.verdict == Some(ParcelVerdict::Loss))
        .expect("a loss");

    assert_eq!(advisory.flags, Some(0xff), "the raw flags");
    assert_eq!(
        (
            loss.awaited,
            loss.came,
            loss.connection,
            loss.connection_handle.as_deref()
        ),
        (Some(5), Some(6), Some(1), Some("server")),
        "the lost sequence and connection"
    );
    assert!(
        locked(&pair.events).iter().any(|event| event
            .report
            .as_ref()
            .is_some_and(|report| report.contains("a parcel lost: 5 was awaited, and 6 came"))),
        "the loss reported"
    );
    let report = locked(&pair.events)
        .iter()
        .find(|event| event.event == "report")
        .expect("the loss report")
        .clone();

    assert_eq!(
        (report.connection, report.connection_handle.as_deref()),
        (Some(1), Some("server")),
        "the report names its connection"
    );
    pair.send(written(&Parcel {
        sequence: 6,
        ..parcel.clone()
    }))
    .await;
    pair.send(Bytes::from_static(&[0])).await;
    pair.send(encoded(&Parcel {
        kind: 0x0a,
        sequence: 7,
        ..parcel.clone()
    }))
    .await;
    pair.server_adapter
        .publish_retained(BrokerPublication::new(
            ["bead", "i", "client"],
            written(&parcel),
        ))
        .await
        .expect("published");
    pair.client_adapter
        .subscribe(
            &["other".to_owned(), "i".to_owned(), "client".to_owned()],
            BrokerSubscription::default(),
        )
        .await
        .expect("subscribed");
    pair.server_adapter
        .publish(BrokerPublication::new(
            ["other", "i", "client"],
            written(&parcel),
        ))
        .await
        .expect("published");
    settle(&pair.clock, &pair.server_clock).await;
    assert_eq!(
        verdicts(&pair.events),
        [
            ParcelVerdict::Taken,
            ParcelVerdict::Copy,
            ParcelVerdict::Advisory,
            ParcelVerdict::Loss,
            ParcelVerdict::PairNotHeld,
            ParcelVerdict::NoParcel,
            ParcelVerdict::DoesNotRead,
            ParcelVerdict::Retained,
            ParcelVerdict::OffTopic
        ]
        .map(Some),
        "all incoming verdicts"
    );
    for event in incoming(&pair.events).iter().filter(|event| {
        matches!(
            event.verdict,
            Some(ParcelVerdict::Retained | ParcelVerdict::OffTopic | ParcelVerdict::NoParcel)
        )
    }) {
        assert_eq!(
            (event.layout, event.opener.as_ref()),
            (None, None),
            "unread messages have no prefix"
        );
    }
    pair.stop().await;
}

// debugging 13.4
#[tokio::test]
async fn traces_a_refuse_its_connect_awaited_as_taken_and_an_accept_no_connect_awaits_as_no_pair_held_the_reset_it_draws_with_its_parcel()
 {
    let pair = TracePair::of().await;
    let peer = pair
        .broker
        .adapter(&MemoryBrokerAdapterOptions::new("peer"))
        .expect("an adapter");
    let opens = Arc::new(Mutex::new(Vec::new()));

    // * a peer that holds a name and refuses each OPEN to it
    peer.listen(Arc::new(Opening(Arc::clone(&opens))));
    peer.start(BrokerStart::default()).await.expect("started");
    peer.subscribe(
        &["bead".to_owned(), "s".to_owned(), "refusing".to_owned()],
        BrokerSubscription::default(),
    )
    .await
    .expect("subscribed");
    locked(&pair.events).clear();

    let client = pair
        .client_participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let connecting = client.connect(&BrokerTransportClientConnectOptions::new("refusing"));

    settle(&pair.clock, &pair.server_clock).await;

    let open = locked(&opens).first().cloned().expect("its OPEN heard");

    peer.publish(BrokerPublication::new(
        ["bead", "i", "client"],
        written(&Parcel {
            opener: open.opener,
            sequence: 1,
            status: Some(503),
            ..Parcel::of(kinds::REFUSE)
        }),
    ))
    .await
    .expect("published");
    assert!(connecting.await.is_err(), "its connect refused");
    pair.send(written(&Parcel {
        opener: 0xa100_0000_0000_0009,
        ..pair.accept.clone()
    }))
    .await;
    assert_eq!(
        incoming(&pair.events)
            .iter()
            .map(|event| (event.kind.clone(), event.verdict))
            .collect::<Vec<_>>(),
        [
            (Some("REFUSE".to_owned()), Some(ParcelVerdict::Taken)),
            (Some("ACCEPT".to_owned()), Some(ParcelVerdict::PairNotHeld)),
        ],
        "each verdict"
    );
    assert_eq!(
        locked(&pair.events)
            .iter()
            .filter(|event| event.direction == Some(DebugDirection::Tx)
                && event.kind.as_deref() == Some("RESET"))
            .count(),
        1,
        "the RESET it draws"
    );
    peer.stop().await;
    pair.stop().await;
}

#[expect(
    clippy::too_many_lines,
    reason = "the twin plays every leg's trace in one connection's history"
)]
// debugging 13.3, 13.7
#[tokio::test]
async fn traces_parcel_attempts_and_third_leg_handles_without_carried_bytes_credentials_or_an_acceptor_s_half()
 {
    let pair = TracePair::of().await;

    pair.client
        .send(TransportMessage {
            credential: Some("trace-secret".to_owned()),
            data: Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
            ..TransportMessage::default()
        })
        .expect("sent");
    settle(&pair.clock, &pair.server_clock).await;
    let events = locked(&pair.events).clone();
    let server_events = locked(&pair.server_events).clone();
    let tx = events
        .iter()
        .find(|event| {
            event.direction == Some(DebugDirection::Tx) && event.kind.as_deref() == Some("DATA")
        })
        .expect("a DATA attempt");
    let rx = server_events
        .iter()
        .find(|event| {
            event.direction == Some(DebugDirection::Rx) && event.kind.as_deref() == Some("DATA")
        })
        .expect("a DATA taken");
    let handle = Arc::clone(
        &pair
            .server
            .clients()
            .first()
            .expect("a client")
            .connection_handle,
    );

    assert_eq!(
        (
            tx.carried_bytes,
            tx.connection,
            tx.connection_handle.as_deref(),
            tx.has_credential,
            tx.more
        ),
        (Some(4), Some(1), Some("server"), Some(true), Some(false)),
        "the attempted DATA"
    );
    assert_eq!(
        (
            rx.carried_bytes,
            rx.connection,
            rx.connection_handle.as_deref(),
            rx.has_credential,
            rx.verdict
        ),
        (
            Some(4),
            Some(1),
            Some(handle.as_ref()),
            Some(true),
            Some(ParcelVerdict::Taken)
        ),
        "the taken DATA"
    );
    assert_eq!(
        server_events
            .iter()
            .find(|event| event.kind.as_deref() == Some("ACCEPT")
                && event.direction == Some(DebugDirection::Tx))
            .expect("an ACCEPT")
            .connection_handle,
        None,
        "no handle before the third leg"
    );
    assert_eq!(
        server_events
            .iter()
            .find(|event| event.kind.as_deref() == Some("PING")
                && event.direction == Some(DebugDirection::Rx))
            .expect("the third leg")
            .connection_handle
            .as_deref(),
        Some(handle.as_ref()),
        "the third leg's handle"
    );
    let printed = format!("{events:?}{server_events:?}");

    for secret in [
        format!("{:016x}", pair.accept.acceptor),
        "trace-secret".to_owned(),
        "deadbeef".to_owned(),
        "acceptor".to_owned(),
    ] {
        assert!(!printed.contains(&secret), "the trace contains no {secret}");
    }
    let fields = ParticipantDebugEvent::parcel(&Parcel {
        kind: kinds::DATA,
        flags: Some(flags::CREDENTIAL | flags::MORE),
        carried: Some(Bytes::from_static(&[0; 4])),
        credential: Some("trace-secret".to_owned()),
        ..pair.accept.clone()
    });

    assert_eq!(
        (fields.carried_bytes, fields.has_credential, fields.more),
        (Some(4), Some(true), Some(true)),
        "the allowlist's DATA fields"
    );
    pair.stop().await;
}

// debugging 13.1, 13.5, 13.8
#[tokio::test]
async fn tells_completed_link_transitions_and_held_names_by_push_and_keeps_levels_available_by_pull()
 {
    let pair = TracePair::of().await;

    assert_eq!(
        pair.server_participant.names(),
        std::iter::once("interop".to_owned()).collect(),
        "the broker holds its name"
    );
    assert!(
        locked(&pair.server_events)
            .iter()
            .any(|event| event.event == "names"
                && event.name.as_deref() == Some("interop")
                && event.is_held == Some(true)
                && event.group.is_none()),
        "the held name pushed"
    );
    let before = pair.client_participant.incarnation();

    pair.client_adapter.lose();
    for _ in 0..100 {
        settle(&pair.clock, &pair.server_clock).await;
        if locked(&pair.events)
            .iter()
            .filter(|event| event.state == Some("up"))
            .count()
            == 2
        {
            break;
        }
    }
    let links: Vec<_> = locked(&pair.events)
        .iter()
        .filter(|event| event.event == "link")
        .cloned()
        .collect();

    assert_eq!(
        links.iter().map(|event| event.state).collect::<Vec<_>>(),
        [Some("up"), Some("down"), Some("up")],
        "completed transitions"
    );
    assert_eq!(
        links.get(1).expect("down").ended,
        Some(vec![1]),
        "the ended connection"
    );
    assert_ne!(
        pair.client_participant.incarnation(),
        before,
        "a new incarnation"
    );
    assert_eq!(
        pair.client_participant.gauges().counts.get("connections"),
        Some(&0),
        "levels by pull"
    );
    pair.client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    settle(&pair.clock, &pair.server_clock).await;
    assert_eq!(
        locked(&pair.events)
            .iter()
            .rev()
            .find(|event| event.kind.as_deref() == Some("PING")
                && event.direction == Some(DebugDirection::Tx))
            .expect("a PING")
            .connection,
        Some(2),
        "ordinals never repeat"
    );
    pair.client_participant.stop().await;
    pair.server.stop().await.expect("stopped");
    assert!(
        pair.server_participant.names().is_empty(),
        "the name let go"
    );
    assert_eq!(
        locked(&pair.server_events)
            .iter()
            .rev()
            .find(|event| event.event == "names")
            .expect("a name")
            .is_held,
        Some(false),
        "the name's release pushed"
    );
    let stopped = locked(&pair.events)
        .iter()
        .rev()
        .find(|event| event.event == "link")
        .expect("a link")
        .clone();

    assert_eq!(
        (stopped.state, stopped.ended),
        (Some("stopped"), Some(vec![2])),
        "stop completed"
    );
    pair.stop().await;
}

// debugging 13.5
#[tokio::test]
async fn tells_each_name_its_stop_lets_go_once_its_broker_let_it_go_after_its_closes_and_before_its_stopped()
 {
    let pair = TracePair::of().await;
    let from = locked(&pair.server_events).len();

    pair.server_participant.stop().await;

    let told: Vec<ParticipantDebugEvent> = locked(&pair.server_events)
        .get(from..)
        .unwrap_or_default()
        .to_vec();
    let at = |found: &dyn Fn(&ParticipantDebugEvent) -> bool| told.iter().position(found);
    let close = at(&|event| {
        event.kind.as_deref() == Some("CLOSE") && event.direction == Some(DebugDirection::Tx)
    })
    .expect("its CLOSE");
    let names = at(&|event| event.event == "names").expect("its name let go");
    let stopped =
        at(&|event| event.event == "link" && event.state == Some("stopped")).expect("its stopped");

    assert!(
        close < names && names < stopped,
        "its CLOSE, then its name let go, then its stopped"
    );
    assert_eq!(
        told.iter()
            .filter(|event| event.event == "names")
            .map(|event| (event.name.clone(), event.is_held, event.group.clone()))
            .collect::<Vec<_>>(),
        [(Some("interop".to_owned()), Some(false), None)],
        "its name let go, once"
    );
    assert!(
        pair.server_participant.names().is_empty(),
        "none held once stopped"
    );
    pair.stop().await;
}

// debugging 13.5
#[tokio::test]
async fn tells_each_name_its_stop_lets_go_once_its_adapter_let_it_go_at_once_after_its_closes_and_before_its_stopped()
 {
    let pair = TracePair::with(&TracePairOptions {
        is_at_once: true,
        ..TracePairOptions::default()
    })
    .await;
    let from = locked(&pair.server_events).len();

    pair.server_participant.stop().await;

    let told = told_from(&pair.server_events, from);
    let at = |found: &dyn Fn(&ParticipantDebugEvent) -> bool| told.iter().position(found);
    let close = at(&is_close).expect("its CLOSE");
    let names = at(&|event| event.event == "names").expect("its name let go");
    let stopped =
        at(&|event| event.event == "link" && event.state == Some("stopped")).expect("its stopped");

    assert!(
        close < names && names < stopped,
        "its CLOSE, then its name let go, then its stopped"
    );
    assert_eq!(
        names_told(&told),
        [(Some("interop".to_owned()), Some(false), None)],
        "its name let go, once"
    );
    assert!(
        pair.server_participant.names().is_empty(),
        "none held once stopped"
    );
    pair.stop().await;
}

// debugging 13.5
#[tokio::test]
async fn tells_each_name_its_server_s_transport_lets_go_as_it_stops_once_its_adapter_let_it_go_at_once_after_its_closes_and_tells_no_link_event()
 {
    let pair = TracePair::with(&TracePairOptions {
        is_at_once: true,
        ..TracePairOptions::default()
    })
    .await;
    let from = locked(&pair.server_events).len();

    assert!(pair.server.stop().await.is_ok(), "its transport stopped");
    // * the stop's own effects are told in its turns: once they settled, no link event can follow
    settle(&pair.clock, &pair.server_clock).await;
    assert_told_its_name_let_go_and_no_link_event(&pair, from);
    pair.stop().await;
}

// debugging 13.5
#[tokio::test]
async fn tells_each_name_its_server_s_transport_lets_go_as_it_stops_once_its_broker_let_it_go_after_its_closes_and_tells_no_link_event()
 {
    let pair = TracePair::of().await;
    let from = locked(&pair.server_events).len();

    assert!(pair.server.stop().await.is_ok(), "its transport stopped");
    // * the stop's own effects are told in its turns: once they settled, no link event can follow
    settle(&pair.clock, &pair.server_clock).await;
    assert_told_its_name_let_go_and_no_link_event(&pair, from);
    pair.stop().await;
}

// debugging 13.5
#[tokio::test]
async fn tells_a_name_its_server_s_transport_lets_go_at_maximum_connections_while_its_participant_stays_linked_then_tells_it_held_again_below_it()
 {
    // * the pair's client fills the group as the pair is built: its events are read from the first
    let pair = TracePair::with(&TracePairOptions {
        maximum_connections: Some(1),
        ..TracePairOptions::default()
    })
    .await;
    let held = |is_held: bool| {
        (
            Some("interop".to_owned()),
            Some(is_held),
            Some("interop".to_owned()),
        )
    };

    assert_eq!(
        names_told(&locked(&pair.server_events)),
        [held(true), held(false)],
        "its name held, then let go at maximumConnections"
    );
    assert!(
        pair.server_participant.is_linked(),
        "its participant linked"
    );
    assert!(
        pair.server_participant.names().is_empty(),
        "none held at maximumConnections"
    );

    // * one settle reaches the read: the connection's end frees the group, which takes the name again
    pair.client_participant.stop().await;
    settle(&pair.clock, &pair.server_clock).await;
    assert_eq!(
        names_told(&locked(&pair.server_events)).last(),
        Some(&held(true)),
        "its name held again below maximumConnections"
    );
    assert!(
        pair.server_participant.is_linked(),
        "its participant still linked"
    );
    assert_eq!(
        pair.server_participant.names(),
        std::iter::once("interop".to_owned()).collect(),
        "its name held again"
    );
    pair.stop().await;
}

#[tokio::test]
async fn tells_a_takeover_once_after_clearing_names_and_connections_and_tells_no_later_link_transition()
 {
    let pair = TracePair::of().await;
    let completed = Arc::new(Mutex::new(false));
    let heard = Arc::clone(&completed);
    let participant = pair.server_participant.clone();

    pair.server_participant.on_debug(Arc::new(move |event| {
        if event.state == Some("taken-over") {
            *locked(&heard) = participant.names().is_empty()
                && participant.gauges().counts.get("connections") == Some(&0);
        }
    }));
    pair.server_adapter.take_over();
    settle(&pair.clock, &pair.server_clock).await;
    pair.server_participant.stop().await;
    assert!(*locked(&completed), "the takeover follows clearing");
    assert_eq!(
        locked(&pair.server_events)
            .iter()
            .filter(|event| event.event == "link")
            .map(|event| event.state)
            .collect::<Vec<_>>(),
        [Some("up"), Some("taken-over")],
        "takeover told once and no later transition"
    );
    pair.stop().await;
}

// debugging 13.5
#[tokio::test]
async fn tells_a_stop_once_then_its_next_link_s_up_as_another_incarnation_and_nothing_after_a_dispose()
 {
    let pair = TracePair::of().await;
    let participant = &pair.client_participant;

    // * a stop, then another with no link between, which tells nothing
    participant.stop().await;
    participant.stop().await;
    settle(&pair.clock, &pair.server_clock).await;

    // * its next link, then its dispose, then nothing more: a stop, a dispose, a start refused
    participant.start().await.expect("started");
    settle(&pair.clock, &pair.server_clock).await;
    participant.dispose().await;
    participant.stop().await;
    participant.dispose().await;
    assert!(participant.start().await.is_err(), "a start refused");
    settle(&pair.clock, &pair.server_clock).await;

    let links: Vec<ParticipantDebugEvent> = locked(&pair.events)
        .iter()
        .filter(|event| event.event == "link")
        .cloned()
        .collect();
    let incarnation_of = |at: usize| links.get(at).and_then(|event| event.incarnation.clone());

    assert_eq!(
        links.iter().map(|event| event.state).collect::<Vec<_>>(),
        [Some("up"), Some("stopped"), Some("up"), Some("stopped")],
        "each stop told once, its next link's up between them, and nothing after its dispose"
    );
    assert_eq!(
        links.get(1).and_then(|event| event.ended.clone()),
        Some(vec![1]),
        "the connection its stop ended"
    );
    assert_eq!(
        incarnation_of(0),
        incarnation_of(1),
        "its stop names the link it ended"
    );
    assert_ne!(
        incarnation_of(1),
        incarnation_of(2),
        "its next link another incarnation"
    );
    assert_eq!(
        incarnation_of(2),
        incarnation_of(3),
        "its dispose stops that link"
    );
    pair.stop().await;
}

// debugging 13.6, 13.9
#[tokio::test]
async fn reports_a_debug_listener_s_throw_and_calls_later_listeners_while_the_participant_carries_on()
 {
    let broker = MemoryBroker::new(&MemoryBrokerOptions::default()).expect("a broker");
    let adapter = broker
        .adapter(&MemoryBrokerAdapterOptions::new("client"))
        .expect("an adapter");
    let participant =
        BrokerParticipant::new(Arc::new(adapter), &BrokerParticipantOptions::default())
            .expect("a participant");
    let errors = Arc::new(Mutex::new(Vec::new()));
    let heard = Arc::clone(&errors);
    let events = Events::default();
    let throwing: ParticipantDebugListener = Arc::new(|_| panic!("debug listener"));

    participant.on_error(Arc::new(move |error| {
        locked(&heard).push(error.to_string());
    }));
    assert!(!participant.is_debugging(), "unwatched");
    let throws = participant.on_debug(Arc::clone(&throwing));

    participant.on_debug(hear(&events));
    assert!(participant.is_debugging(), "watched");
    participant.start().await.expect("started");
    assert!(participant.is_linked(), "the participant carries on");
    assert_eq!(
        locked(&events)
            .iter()
            .map(|event| event.event)
            .collect::<Vec<_>>(),
        ["link"],
        "later listeners hear it and no recursive report"
    );
    assert_eq!(
        *locked(&errors),
        ["a listener panicked: debug listener"],
        "the panic reported in the Rust idiom"
    );
    participant.off(throws);
    participant.stop().await;
    assert_eq!(
        locked(&events)
            .iter()
            .map(|event| event.state)
            .collect::<Vec<_>>(),
        [Some("up"), Some("stopped")],
        "the participant stops"
    );
}

// debugging 13.10
#[tokio::test]
async fn reads_no_clock_and_builds_no_trace_while_nobody_watches_a_parcel_taken_or_sent() {
    let pair = TracePair::of().await;

    pair.client_participant.off(pair.listening);
    assert!(!pair.client_participant.is_debugging(), "unwatched");
    let before = pair.clock.readings();
    let held = locked(&pair.events).len();

    pair.send(written(&Parcel {
        kind: kinds::PONG,
        answers: Some(2),
        sequence: 3,
        flags: Some(0),
        ..pair.accept.clone()
    }))
    .await;
    pair.client
        .send(TransportMessage {
            data: Bytes::from_static(&[1]),
            ..TransportMessage::default()
        })
        .expect("sent");
    settle(&pair.clock, &pair.server_clock).await;
    assert_eq!(locked(&pair.events).len(), held, "no trace built");
    assert_eq!(pair.clock.readings(), before, "no clock read");
    // * a closure that panics proves that the construction gate itself stays closed
    pair.client_participant
        .config()
        .debug(|| panic!("an unwatched trace is never built"));
    pair.client_participant.on_debug(Arc::clone(&pair.listener));
    pair.send(written(&Parcel {
        kind: kinds::PONG,
        answers: Some(2),
        sequence: 4,
        flags: Some(0),
        ..pair.accept.clone()
    }))
    .await;
    pair.client
        .send(TransportMessage {
            data: Bytes::from_static(&[2]),
            ..TransportMessage::default()
        })
        .expect("sent");
    settle(&pair.clock, &pair.server_clock).await;
    assert_eq!(
        locked(&pair.events)
            .iter()
            .skip(held)
            .map(|event| event.direction)
            .collect::<Vec<_>>(),
        [Some(DebugDirection::Rx), Some(DebugDirection::Tx)],
        "watched again"
    );
    pair.stop().await;
}

// what an adapter's participant published, each by its topic and its payload
type Published = Arc<Mutex<Vec<(Vec<String>, Bytes)>>>;

/// An in-memory adapter that keeps each publication its participant asks of it, in its order.
#[derive(Debug)]
struct Recording {
    inner: MemoryBrokerAdapter,
    published: Published,
}

impl BrokerAdapter for Recording {
    fn transport_type(&self) -> &str {
        self.inner.transport_type()
    }

    fn id(&self) -> &str {
        self.inner.id()
    }

    fn capabilities(&self) -> BrokerCapabilities {
        self.inner.capabilities()
    }

    fn delivery(&self) -> BrokerDelivery {
        self.inner.delivery()
    }

    fn is_secure(&self) -> bool {
        self.inner.is_secure()
    }

    fn receive_bound(&self, topic: &[String]) -> u64 {
        self.inner.receive_bound(topic)
    }

    fn maximum_payload_bytes(&self, topic: &[String]) -> u64 {
        self.inner.maximum_payload_bytes(topic)
    }

    fn listen(&self, listener: Arc<dyn BrokerListener>) {
        self.inner.listen(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn BrokerListener>) {
        self.inner.unlisten(listener);
    }

    fn start(&self, options: BrokerStart) -> BoxFuture<Result<(), BrokerError>> {
        self.inner.start(options)
    }

    fn subscribe(
        &self,
        topic: &[String],
        options: BrokerSubscription,
    ) -> BoxFuture<Result<(), BrokerError>> {
        self.inner.subscribe(topic, options)
    }

    fn unsubscribe(&self, topic: &[String]) -> BoxFuture<Result<(), BrokerError>> {
        self.inner.unsubscribe(topic)
    }

    fn publish(
        &self,
        publication: BrokerPublication,
    ) -> BoxFuture<Result<BrokerPublished, BrokerError>> {
        locked(&self.published).push((publication.topic.clone(), publication.payload.clone()));
        self.inner.publish(publication)
    }

    fn stop(&self) -> BoxFuture<()> {
        self.inner.stop()
    }
}

/// An in-memory adapter that says each name let go at once, as an AMQP 1.0 adapter does for a name
/// whose receiver it attaches again (spec 15.24, 15.33). It still asks the broker beneath.
#[derive(Debug)]
struct AtOnce {
    inner: MemoryBrokerAdapter,
}

impl BrokerAdapter for AtOnce {
    fn transport_type(&self) -> &str {
        self.inner.transport_type()
    }

    fn id(&self) -> &str {
        self.inner.id()
    }

    fn capabilities(&self) -> BrokerCapabilities {
        self.inner.capabilities()
    }

    fn delivery(&self) -> BrokerDelivery {
        self.inner.delivery()
    }

    fn is_secure(&self) -> bool {
        self.inner.is_secure()
    }

    fn receive_bound(&self, topic: &[String]) -> u64 {
        self.inner.receive_bound(topic)
    }

    fn maximum_payload_bytes(&self, topic: &[String]) -> u64 {
        self.inner.maximum_payload_bytes(topic)
    }

    fn listen(&self, listener: Arc<dyn BrokerListener>) {
        self.inner.listen(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn BrokerListener>) {
        self.inner.unlisten(listener);
    }

    fn start(&self, options: BrokerStart) -> BoxFuture<Result<(), BrokerError>> {
        self.inner.start(options)
    }

    fn subscribe(
        &self,
        topic: &[String],
        options: BrokerSubscription,
    ) -> BoxFuture<Result<(), BrokerError>> {
        self.inner.subscribe(topic, options)
    }

    fn unsubscribe(&self, topic: &[String]) -> BoxFuture<Result<(), BrokerError>> {
        // * the broker beneath acts as it is asked, so dropping its future cancels nothing
        drop(self.inner.unsubscribe(topic));

        Box::pin(std::future::ready(Ok(())))
    }

    fn publish(
        &self,
        publication: BrokerPublication,
    ) -> BoxFuture<Result<BrokerPublished, BrokerError>> {
        self.inner.publish(publication)
    }

    fn stop(&self) -> BoxFuture<()> {
        self.inner.stop()
    }
}

/// What a pair of participants played: what the client's and the server's published, and how many
/// events they told their listener.
struct Played {
    client: Vec<(Vec<String>, Bytes)>,
    server: Vec<(Vec<String>, Bytes)>,
    told: usize,
}

// a pair of participants over a broker of its own, which plays an OPEN, a DATA and a CLOSE, a
// listener on each when watched
async fn played(watched: bool) -> Played {
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let broker = MemoryBroker::new(&MemoryBrokerOptions {
        clock: Some(Arc::clone(&shared)),
        ..MemoryBrokerOptions::default()
    })
    .expect("a broker");
    let (client_published, server_published) = (Published::default(), Published::default());
    let participant_of = |id: &str, published: &Published| {
        let inner = broker
            .adapter(&MemoryBrokerAdapterOptions::new(id))
            .expect("an adapter");

        BrokerParticipant::new(
            Arc::new(Recording {
                inner,
                published: Arc::clone(published),
            }),
            &BrokerParticipantOptions {
                clock: Some(Arc::clone(&shared)),
                heartbeat: Some(NEVER),
                ..BrokerParticipantOptions::default()
            },
        )
        .expect("a participant")
    };
    let client_participant = participant_of("client", &client_published);
    let server_participant = participant_of("server", &server_published);
    let events = Events::default();

    if watched {
        client_participant.on_debug(hear(&events));
        server_participant.on_debug(hear(&events));
    }
    assert_eq!(
        (
            client_participant.is_debugging(),
            server_participant.is_debugging()
        ),
        (watched, watched),
        "each participant watched or not"
    );

    let server = server_participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let client = client_participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    server.start().await.expect("started");
    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    settle(&clock, &clock).await;
    client
        .send(TransportMessage {
            data: Bytes::from_static(&[1, 2, 3]),
            ..TransportMessage::default()
        })
        .expect("sent");
    settle(&clock, &clock).await;
    client
        .disconnect(&TransportClientDisconnectOptions::default())
        .expect("open")
        .await;
    settle(&clock, &clock).await;
    client_participant.stop().await;
    server_participant.stop().await;

    let told = locked(&events).len();
    let client = locked(&client_published).clone();
    let server = locked(&server_published).clone();

    Played {
        client,
        server,
        told,
    }
}

// a parcel's bytes, the values its participant draws zeroed at their places (spec 15.17): its
// opener's and its acceptor's halves, and an OPEN's or an ACCEPT's incarnation, after its id
fn undrawn(payload: &Bytes) -> Vec<u8> {
    let mut bytes = payload.to_vec();

    if let Some(halves) = bytes.get_mut(4..20) {
        halves.fill(0);
    }
    if matches!(bytes.get(1), Some(&kinds::OPEN | &kinds::ACCEPT))
        && let Some(&length) = bytes.get(28)
    {
        let from = usize::from(length).saturating_add(29);

        if let Some(incarnation) = bytes.get_mut(from..from.saturating_add(16)) {
            incarnation.fill(0);
        }
    }
    bytes
}

fn undrawn_of(published: &[(Vec<String>, Bytes)]) -> Vec<(Vec<String>, Vec<u8>)> {
    published
        .iter()
        .map(|(topic, payload)| (topic.clone(), undrawn(payload)))
        .collect()
}

fn kinds_of(published: &[(Vec<String>, Bytes)]) -> Vec<u8> {
    published
        .iter()
        .filter_map(|(_topic, payload)| payload.get(1).copied())
        .collect()
}

// debugging 2.1
#[tokio::test]
async fn publishes_the_same_parcels_whether_it_is_traced_or_nobody_listens() {
    let plain = played(false).await;
    let watched = played(true).await;

    assert_eq!(plain.told, 0, "nobody listens to the plain pair");
    assert!(watched.told > 0, "the watched pair traced");
    assert_eq!(
        kinds_of(&plain.client),
        [kinds::OPEN, kinds::PING, kinds::DATA, kinds::CLOSE],
        "the client's OPEN, PING, DATA and CLOSE"
    );
    assert_eq!(
        kinds_of(&plain.server),
        [kinds::ACCEPT, kinds::PONG],
        "the server's ACCEPT and PONG"
    );
    assert_eq!(
        undrawn_of(&watched.client),
        undrawn_of(&plain.client),
        "the client's parcels, but what it draws"
    );
    assert_eq!(
        undrawn_of(&watched.server),
        undrawn_of(&plain.server),
        "the server's parcels, but what it draws"
    );
}

#[tokio::test]
async fn traces_malformed_held_parcels_copies_and_gaps_of_a_kind_to_come_and_a_layout_to_come_before_their_connection_ends()
 {
    for scenario in [
        "malformed",
        "kind-zero",
        "next-kind",
        "gap-kind",
        "next-layout",
    ] {
        let pair = TracePair::of().await;

        locked(&pair.events).clear();
        let parcel = Parcel {
            kind: kinds::PING,
            flags: Some(0),
            sequence: 3,
            ..pair.accept.clone()
        };

        if scenario == "next-kind" {
            pair.send(encoded(&Parcel {
                kind: 0x0a,
                sequence: 1,
                ..parcel.clone()
            }))
            .await;
        }
        let mut payload = encode_parcel(&Parcel {
            kind: if matches!(scenario, "next-kind" | "gap-kind") {
                0x0a
            } else {
                kinds::PING
            },
            sequence: if scenario == "gap-kind" { 5 } else { 3 },
            layout: if scenario == "next-layout" {
                0xb2
            } else {
                0xb1
            },
            flags: Some(if scenario == "next-layout" { 0xff } else { 0 }),
            ..parcel
        })
        .expect("encoded");

        if scenario == "malformed" {
            *payload.get_mut(3).expect("the kept byte") = 1;
        }
        if scenario == "kind-zero" {
            *payload.get_mut(1).expect("the kind") = 0;
        }
        pair.send(payload.into()).await;
        let expected = match scenario {
            "next-kind" => vec![Some(ParcelVerdict::Copy), Some(ParcelVerdict::DoesNotRead)],
            "gap-kind" => vec![Some(ParcelVerdict::Loss)],
            "next-layout" => vec![Some(ParcelVerdict::Taken)],
            _ => vec![Some(ParcelVerdict::DoesNotRead)],
        };

        assert_eq!(verdicts(&pair.events), expected, "{scenario}'s verdicts");
        let rx = incoming(&pair.events).pop().expect("an incoming parcel");

        assert_eq!(
            (rx.flags, rx.connection),
            (
                Some(if scenario == "next-layout" { 0xff } else { 0 }),
                Some(1)
            ),
            "raw flags and held connection"
        );
        assert_eq!(
            locked(&pair.events)
                .iter()
                .find(|event| event.direction == Some(DebugDirection::Tx)
                    && event.kind.as_deref() == Some("CLOSE"))
                .expect("a CLOSE")
                .code,
            Some(if scenario == "gap-kind" { 4000 } else { 1002 }),
            "the connection's close"
        );
        assert_eq!(
            locked(&pair.events)
                .iter()
                .filter(|event| event.event == "report")
                .count(),
            1,
            "one report"
        );
        assert!(!pair.client.is_open(), "its connection ends");
        if let Some(kind) = match scenario {
            "kind-zero" => Some("0x00"),
            "next-kind" => Some("0x0A"),
            _ => None,
        } {
            assert_eq!(rx.kind.as_deref(), Some(kind), "{scenario}'s kind");
        }
        pair.stop().await;
    }
}

#[tokio::test]
async fn traces_held_names_and_departures_by_their_verdict_without_inventing_a_connection() {
    let pair = TracePair::of().await;

    locked(&pair.server_events).clear();
    pair.publish(Bytes::from_static(&[0]), "s").await;
    let open = Parcel {
        opener: pair.accept.opener,
        sequence: 1,
        flags: Some(0),
        id: Some("client".to_owned()),
        incarnation: Some(pair.client_participant.incarnation()),
        bound: Some(1024),
        ..Parcel::of(kinds::OPEN)
    };
    let mut malformed = encode_parcel(&open).expect("encoded");

    *malformed.get_mut(3).expect("the kept byte") = 1;
    pair.publish(malformed.into(), "s").await;
    pair.publish(
        encoded(&Parcel {
            kind: 0x80,
            flags: Some(0xff),
            ..open.clone()
        }),
        "s",
    )
    .await;
    pair.publish(
        encoded(&Parcel {
            layout: 0xb2,
            flags: Some(0xff),
            ..open
        }),
        "s",
    )
    .await;
    pair.publish(Bytes::from_static(&[0]), "d").await;
    pair.publish(
        written(&Parcel {
            id: Some("client".to_owned()),
            incarnation: Some(u128::from_be_bytes([1; 16])),
            ..Parcel::of(kinds::GONE)
        }),
        "d",
    )
    .await;
    let rx = incoming(&pair.server_events);

    assert_eq!(
        verdicts(&pair.server_events),
        [
            ParcelVerdict::NoParcel,
            ParcelVerdict::DoesNotRead,
            ParcelVerdict::Advisory,
            ParcelVerdict::Taken,
            ParcelVerdict::NoParcel,
            ParcelVerdict::Taken
        ]
        .map(Some),
        "names and departures judged"
    );
    assert_eq!(
        (
            rx.get(2).expect("an advisory").flags,
            rx.get(3).expect("a layout to come").flags
        ),
        (Some(0xff), Some(0xff)),
        "raw flags"
    );
    assert!(
        rx.iter().all(|event| event.connection.is_none()),
        "no connection invented"
    );
    assert_eq!(
        locked(&pair.server_events)
            .iter()
            .filter(|event| event.event == "report")
            .count(),
        2,
        "the malformed name messages reported"
    );
    assert_eq!(
        locked(&pair.server_events)
            .iter()
            .find(|event| event.kind.as_deref() == Some("REFUSE"))
            .expect("a REFUSE")
            .status,
        Some(426),
        "the layout refused"
    );
    assert_eq!(
        pair.server
            .gauges()
            .expect("gauges")
            .counts
            .get("connections"),
        Some(&1),
        "the held connection stands"
    );
    pair.stop().await;
}

fn check_verdict_names() {
    for (verdict, name) in [
        (ParcelVerdict::Taken, "taken"),
        (ParcelVerdict::Copy, "copy"),
        (ParcelVerdict::Loss, "loss"),
        (ParcelVerdict::Advisory, "advisory"),
        (ParcelVerdict::PairNotHeld, "pair-not-held"),
        (ParcelVerdict::DoesNotRead, "does-not-read"),
        (ParcelVerdict::NoParcel, "no-parcel"),
        (ParcelVerdict::OffTopic, "off-topic"),
        (ParcelVerdict::Retained, "retained"),
    ] {
        assert_eq!(verdict.as_str(), name, "the companion's verdict names");
    }
}

#[test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test repeats its own string a bounded number of times"
)]
fn keeps_only_each_parcel_kind_s_body_fields_and_the_prefix_when_no_body_reads() {
    check_verdict_names();

    let sample = Parcel {
        flags: Some(7),
        opener: 0x0a0b_0c0d_0e0f_1011,
        acceptor: 0x0807_0605_0403_0201,
        sequence: 3,
        id: Some("ada".to_owned()),
        incarnation: Some(u128::from_be_bytes([1; 16])),
        bound: Some(1024),
        status: Some(503),
        carried: Some(Bytes::from_static(&[1, 2])),
        credential: Some("trace-secret".to_owned()),
        answers: Some(2),
        code: Some(1000),
        ..Parcel::of(kinds::OPEN)
    };

    for kind in [0x00, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0x0a, 0x7f, 0x80, 0xff] {
        let event = ParticipantDebugEvent::parcel(&Parcel {
            kind,
            ..sample.clone()
        });
        let mut expected = ParticipantDebugEvent {
            event: "parcel",
            layout: Some(0xb1),
            flags: Some(7),
            opener: Some("0a0b0c0d0e0f1011".to_owned()),
            sequence: Some(3),
            kind: Some(
                match kind {
                    1 => "OPEN",
                    2 => "ACCEPT",
                    3 => "REFUSE",
                    4 => "DATA",
                    5 => "PING",
                    6 => "PONG",
                    7 => "CLOSE",
                    8 => "RESET",
                    9 => "GONE",
                    0x00 => "0x00",
                    0x0a => "0x0A",
                    0x7f => "0x7F",
                    0x80 => "advisory 128",
                    0xff => "advisory 255",
                    _ => "a kind the sample does not hold",
                }
                .to_owned(),
            ),
            ..ParticipantDebugEvent::default()
        };

        match kind {
            1 | 2 => {
                expected.id = Some("ada".to_owned());
                expected.incarnation = Some("01".repeat(16));
                expected.bound = Some(1024);
                expected.secure = Some(true);
            }
            3 => expected.status = Some(503),
            4 => {
                expected.carried_bytes = Some(2);
                expected.more = Some(true);
                expected.has_credential = Some(true);
            }
            6 => expected.answers = Some(2),
            7 => expected.code = Some(1000),
            9 => {
                expected.id = Some("ada".to_owned());
                expected.incarnation = Some("01".repeat(16));
            }
            _ => {}
        }
        assert_eq!(event, expected, "the allowlist for {kind}");
    }
    for kind in [kinds::OPEN, kinds::DATA] {
        let prefix = Parcel {
            opener: sample.opener,
            sequence: sample.sequence,
            acceptor: sample.acceptor,
            ..Parcel::of(kind)
        };
        let event = ParticipantDebugEvent::parcel(&prefix);

        assert_eq!(
            (
                event.id,
                event.incarnation,
                event.secure,
                event.carried_bytes,
                event.has_credential,
                event.more
            ),
            (None, None, None, None, None, None),
            "a prefix has no body fields"
        );
    }
}
