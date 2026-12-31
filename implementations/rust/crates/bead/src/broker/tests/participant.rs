//! A broker's participant (spec 15.16, 15.19, 15.21): its link, its inbox, its incarnation, its
//! halves; its connections closed as its link goes down and its peers reset as it connects anew; a
//! GONE's; its acknowledgements; and the delivery it requires of its adapter.

#![expect(
    clippy::too_many_lines,
    reason = "a twin plays its sentence whole, as the other sides' twins do"
)]

use core::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use core::time::Duration;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use super::{
    ACCEPTOR_HALF, AtClient, AtPing, AtServer, BrokerPair, BrokerPairOptions, Calling, ClientTold,
    Heard, ServerTold, StopsAtLoss, accepted_of, adapter_of, broker, locked, misuse_in,
    participant_of, peer_of, publish_to, settle, until,
};
use crate::broker::adapter::{
    BrokerAdapter, BrokerCapabilities, BrokerDelivery, BrokerError, BrokerListener, BrokerMessage,
    BrokerPublication, BrokerPublished, BrokerStart, BrokerSubscription,
};
use crate::broker::memory::{
    MemoryBroker, MemoryBrokerAdapter, MemoryBrokerAdapterOptions, MemoryBrokerFault,
    MemoryBrokerFaultOptions, MemoryBrokerOptions,
};
use crate::broker::parcel::{Parcel, encode_parcel, flags, kinds, write_parcel};
use crate::broker::participant::{BrokerParticipant, BrokerParticipantOptions, ParticipantState};
use crate::broker::transport_client::{
    BrokerTransportClient, BrokerTransportClientConnectOptions, BrokerTransportClientOptions,
};
use crate::broker::transport_server::{BrokerTransportServer, BrokerTransportServerOptions};
use crate::client::{Client, ClientOptions};
use crate::credentials::authenticating::AccessTokenProvider;
use crate::credentials::{AccessTokenVerifier, Credentials};
use crate::debug::DebugDirection;
use crate::debug::participant::{ParcelVerdict, ParticipantDebugEvent};
use crate::envelope::payloads::TextCodec;
use crate::failures::errors::{ProgrammerError, Refusal, TransportError};
use crate::router::types::{
    ConnectionHandle, RequestCredential, ResolvedRequestOptions, RouterError, RouterLimitsOptions,
    RouterRequest, TransportMessage,
};
use crate::runtime::clock::SharedClock;
use crate::runtime::duration::{DurationRefusal, NEVER};
use crate::server::{Server, ServerOptions};
use crate::service::manager::RequestResolverDependencies;
use crate::testing::SteppingClock;
use crate::transport::{
    ClientListener, ClientTransport, ReadyState, RouterClientTransport, ServerListener,
    ServerTransport, TransportClientDisconnectOptions, TransportClientReconnectDelay,
    TransportClientReconnectOptions,
};

// what a case's acceptor publishes to its opener's inbox, each parcel's bytes, given the opener's
// half
type Sending = fn(u64) -> Vec<Vec<u8>>;

fn data(bytes: &[u8]) -> TransportMessage {
    TransportMessage {
        data: Bytes::copy_from_slice(bytes),
        ..TransportMessage::default()
    }
}

fn error_of(outcome: Result<(), TransportError>) -> String {
    outcome.expect_err("refused").to_string()
}

fn reporting(participant: &BrokerParticipant) -> Arc<Mutex<Vec<String>>> {
    let reported: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&reported);

    participant.on_error(Arc::new(move |error: &RouterError| {
        locked(&hearing).push(error.to_string());
    }));

    reported
}

// the transitions its trace tells of its link, in order (debugging 13.5)
fn linking(participant: &BrokerParticipant) -> Arc<Mutex<Vec<&'static str>>> {
    let told: Arc<Mutex<Vec<&'static str>>> = Arc::default();
    let hearing = Arc::clone(&told);

    participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
        if event.event == "link"
            && let Some(state) = event.state
        {
            locked(&hearing).push(state);
        }
    }));

    told
}

// what it reports, each kept whole, its source among it
fn hearing(participant: &BrokerParticipant) -> Arc<Mutex<Vec<RouterError>>> {
    let reported: Arc<Mutex<Vec<RouterError>>> = Arc::default();
    let hearing = Arc::clone(&reported);

    participant.on_error(Arc::new(move |error: &RouterError| {
        locked(&hearing).push(error.clone());
    }));

    reported
}

// the words of each source a walk from a report reaches, in order
fn sources_of(error: &RouterError) -> Vec<String> {
    let mut sources = Vec::new();
    let mut source = std::error::Error::source(error);

    while let Some(cause) = source {
        sources.push(cause.to_string());
        source = cause.source();
    }

    sources
}

// the misuse a report's sources carry, the first of them
fn misuse_of(error: &RouterError) -> Option<ProgrammerError> {
    let RouterError::Other(error) = error else {
        return None;
    };

    error.source().and_then(misuse_in)
}

// a participant of `inner`'s id, through an adapter that writes down each call: what it asks of its
// broker counted
fn calling_of(
    inner: &MemoryBrokerAdapter,
    reconnect: &TransportClientReconnectOptions,
) -> (BrokerParticipant, Arc<Calling>) {
    let recording = Arc::new(Calling::of(inner.clone()));
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&recording);
    let participant = BrokerParticipant::new(
        adapter,
        &BrokerParticipantOptions {
            reconnect: Some(reconnect.clone()),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");

    (participant, recording)
}

// the starts of its link asked of its broker, its first among them
fn starts_of(recording: &Calling) -> usize {
    recording
        .calls()
        .iter()
        .filter(|call| *call == "start")
        .count()
}

// its link lost, and its broker holding its id's link of another start already: each attempt is
// refused until the test lets it through
async fn lost_and_held(adapter: &MemoryBrokerAdapter) {
    adapter.lose();
    adapter
        .start(BrokerStart::default())
        .await
        .expect("started");
}

fn immediately() -> TransportClientReconnectOptions {
    TransportClientReconnectOptions {
        delay: Some(TransportClientReconnectDelay::Fixed(Duration::ZERO)),
        ..TransportClientReconnectOptions::default()
    }
}

fn shaped(parcels: &[Parcel]) -> Vec<(u8, u64, Option<u16>)> {
    parcels
        .iter()
        .map(|parcel| (parcel.kind, parcel.sequence, parcel.code))
        .collect()
}

// spec 15.24
#[tokio::test]
async fn subscribes_its_inbox_before_anything_goes_takes_its_id_from_its_adapter_and_draws_its_incarnation_and_each_half_from_a_cryptographic_source()
 {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let recording = Arc::new(Calling::of(adapter_of(&pair.broker, "ada")));
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&recording);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");

    // * its link started, its inbox subscribed, before its first publication
    assert_eq!(
        recording.calls().get(..3),
        Some(
            &[
                "start".to_owned(),
                "subscribe bead/i/ada".to_owned(),
                "publish bead/s/interop".to_owned()
            ][..]
        ),
        "its first calls"
    );

    // its id its adapter's, and none that is no token
    assert_eq!(participant.id(), "ada", "its id");
    assert!(
        BrokerParticipant::new(
            Arc::new(adapter_of(&pair.broker, "a/b")),
            &BrokerParticipantOptions::default()
        )
        .is_err(),
        "an id that is no token"
    );

    // an incarnation and halves of 16 and 8 bytes, never zero, none drawn twice
    let other = participant_of(
        &adapter_of(&pair.broker, "bob"),
        &BrokerParticipantOptions::default(),
    );

    other.start().await.expect("started");
    assert_ne!(participant.incarnation(), 0, "an incarnation drawn");
    assert_ne!(
        participant.incarnation(),
        other.incarnation(),
        "each its own"
    );

    let mut halves = HashSet::new();

    for _ in 0..1_000 {
        halves.insert(participant.draw_half().await.expect("a half"));
    }

    assert!(!halves.contains(&0), "no half zero");
    assert_eq!(halves.len(), 1_000, "none drawn twice");
    other.stop().await;
    participant.stop().await;
    pair.stop().await;
}

#[tokio::test]
async fn closes_each_connection_as_its_link_goes_down_and_connects_anew_as_another_incarnation_resetting_its_peers()
 {
    // ! no will: what closes the server's end is the RESET its participant sends once linked again
    let pair = BrokerPair::of(&BrokerPairOptions {
        client_capabilities: Some(BrokerCapabilities::GROUPS | BrokerCapabilities::NO_SUBSCRIBER),
        ..BrokerPairOptions::default()
    })
    .await;
    let first = pair.connect().await;
    let second = pair.connect().await;
    let before = pair.client_participant.incarnation();
    let told = Arc::new(ClientTold::default());

    first.listen(Arc::new(AtClient(Arc::clone(&told))));
    second.listen(Arc::new(AtClient(Arc::clone(&told))));

    // a connect its link goes down under, its OPEN to a name no one answers
    let (_silent, heard) = peer_of(&pair.broker, ("silent", &[&["bead", "s", "quiet"]])).await;
    let waiting = pair
        .client_participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let pending =
        crate::testing::spawn(waiting.connect(&BrokerTransportClientConnectOptions::new("quiet")));

    until(
        || heard.parcels().len() == 1,
        "the connect's OPEN reaches the name, unanswered",
    )
    .await;
    pair.client_adapter.lose();
    assert_eq!(
        error_of(pending.await.expect("joined")),
        "the link of client went down as it connected",
        "the connect fails"
    );

    // each told dropped, unclean and not quick, as a dropped socket's
    until(
        || locked(&told.closes).len() == 2,
        "each connection closes as its link goes down",
    )
    .await;
    assert_eq!(
        *locked(&told.closes),
        [(false, false), (false, false)],
        "each dropped"
    );
    assert_eq!(
        (first.ready_state(), second.ready_state()),
        (ReadyState::Closed, ReadyState::Closed),
        "each closed"
    );

    // linked again as another incarnation, its peer reset of each connection it held
    until(
        || pair.client_participant.is_linked() && locked(&pair.told.closed).len() == 2,
        "linked again, and the server's ends reset",
    )
    .await;
    assert_ne!(
        before,
        pair.client_participant.incarnation(),
        "another incarnation"
    );
    assert!(
        locked(&pair.told.closed)
            .iter()
            .all(|(is_clean, _)| !is_clean),
        "each reset, unclean"
    );
    assert_eq!(
        pair.server
            .gauges()
            .and_then(|gauges| gauges.counts.get("connections").copied()),
        Some(0),
        "none held"
    );

    // and it connects through its new incarnation
    let third = pair.connect().await;

    assert_eq!(third.ready_state(), ReadyState::Open, "connected anew");

    // without a reconnection, a link lost stays down, and says so
    let lone = adapter_of(&pair.broker, "bob");
    let alone = participant_of(
        &lone,
        &BrokerParticipantOptions {
            reconnects: Some(false),
            ..BrokerParticipantOptions::default()
        },
    );
    let reported = reporting(&alone);

    alone.start().await.expect("started");
    lone.lose();
    until(
        || !locked(&reported).is_empty(),
        "its link lost, and said so",
    )
    .await;
    assert!(!alone.is_linked(), "down");
    assert_eq!(*locked(&reported), ["the link of bob went down"], "said so");
    alone.stop().await;
    pair.stop().await;
}

#[tokio::test]
async fn a_parcel_that_would_pass_maximum_unsent_bytes_loses_its_connection_with_a_close_of_4000_whose_sequence_is_the_next_reported_naming_the_bound()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let client = participant
        .client(&BrokerTransportClientOptions {
            maximum_unsent_bytes: Some(2_048),
        })
        .expect("a client");
    let told = Arc::new(ClientTold::default());

    client.listen(Arc::new(AtClient(Arc::clone(&told))));

    let (_acceptor, heard, _) = accepted_of((&broker, &client), 1_024).await;

    // * an envelope in three parts of 1,024, 1,024 and 536 bytes, sent at once: each part held to
    // the bound, the third would pass it and goes not, and the CLOSE that loses the connection
    // takes its sequence, the next
    client.send(data(&[0; 2_500])).expect("sent");
    until(
        || heard.parcels().len() == 3 && locked(&told.errors).len() == 1,
        "its two parts and its CLOSE, reported",
    )
    .await;
    assert_eq!(
        shaped(&heard.parcels()),
        [
            (kinds::DATA, 3, None),
            (kinds::DATA, 4, None),
            (kinds::CLOSE, 5, Some(4_000))
        ],
        "two parts, then its CLOSE"
    );
    assert_eq!(
        *locked(&told.errors),
        [
            "the connection to acceptor is closed with 4000: what waits for its broker would pass maximumUnsentBytes, 2048 bytes"
        ],
        "reported"
    );
    participant.stop().await;
}

#[tokio::test]
async fn a_parcel_that_does_not_read_closes_its_connection_with_1002_at_once_but_a_kind_to_come_which_is_taken_in_its_order()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let told = Arc::new(ClientTold::default());

    client.listen(Arc::new(AtClient(Arc::clone(&told))));

    let (acceptor, heard, opener) = accepted_of((&broker, &client), 65_536).await;
    let inbox = ["bead", "i", "ada"];

    // * a kind to come below the next awaited is a copy, dropped in silence
    publish_to(
        &acceptor,
        (
            inbox,
            encode_parcel(&Parcel {
                opener,
                acceptor: ACCEPTOR_HALF,
                sequence: 1,
                ..Parcel::of(0x0A)
            })
            .expect("encoded"),
        ),
    )
    .await;

    // any other that does not read closes at once, whatever its sequence, a copy's among them
    let mut kept = encode_parcel(&Parcel {
        opener,
        acceptor: ACCEPTOR_HALF,
        sequence: 1,
        ..Parcel::of(kinds::PING)
    })
    .expect("encoded");

    if let Some(byte) = kept.get_mut(3) {
        *byte = 1;
    }

    publish_to(&acceptor, (inbox, kept)).await;
    until(
        || heard.parcels().len() == 1 && locked(&told.errors).len() == 1,
        "its CLOSE, reported",
    )
    .await;
    assert_eq!(
        shaped(&heard.parcels()),
        [(kinds::CLOSE, 3, Some(1_002))],
        "its CLOSE"
    );
    assert_eq!(
        *locked(&told.errors),
        [
            "the connection to acceptor is closed with 1002: a parcel that does not read: a kept byte that is not 0"
        ],
        "reported"
    );
    participant.stop().await;
}

#[tokio::test]
async fn refuses_a_send_whose_room_fits_no_part_and_keeps_the_connection_on_the_client_and_the_server_alike()
 {
    let broker = broker();
    // adapters whose broker publishes 28 bytes at most to a peer's inbox: a prefix, and no more
    let narrow = |id: &str| {
        let adapter: Arc<dyn BrokerAdapter> = Arc::new(Calling {
            room: Some(28),
            ..Calling::of(adapter_of(&broker, id))
        });

        BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
            .expect("a participant")
    };
    let serving = narrow("server");
    let connecting = narrow("ada");
    let server = serving
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let client = connecting
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let told = Arc::new(ServerTold::default());
    let refusal = "a parcel of 28 bytes leaves no byte of an envelope beside its credential";

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");
    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    until(
        || locked(&told.opened).len() == 1,
        "the server tells the connection open",
    )
    .await;

    let handle = locked(&told.opened).first().cloned().expect("a handle");

    assert_eq!(
        client.send(data(&[0])).expect_err("refused").to_string(),
        refusal,
        "the client's refused"
    );
    assert_eq!(
        server
            .send(data(&[0]), &handle)
            .expect_err("refused")
            .to_string(),
        refusal,
        "the server's refused"
    );
    assert_eq!(
        (
            client.ready_state(),
            server
                .gauges()
                .and_then(|gauges| gauges.counts.get("connections").copied())
        ),
        (ReadyState::Open, Some(1)),
        "the connection kept"
    );
    server.stop().await.expect("stopped");
    connecting.stop().await;
    serving.stop().await;
}

#[tokio::test]
async fn is_refused_as_built_over_an_adapter_whose_inbox_takes_a_parcel_under_1_024_bytes() {
    let narrow = MemoryBroker::new(&MemoryBrokerOptions {
        maximum_message_bytes: Some(1_023),
        ..MemoryBrokerOptions::default()
    })
    .expect("a broker");

    assert_eq!(
        BrokerParticipant::new(
            Arc::new(adapter_of(&narrow, "ada")),
            &BrokerParticipantOptions::default()
        )
        .expect_err("refused")
        .message(),
        "a participant's inbox takes a parcel of 1,024 bytes at least, and the adapter of ada takes 1023",
        "refused"
    );

    let enough = MemoryBroker::new(&MemoryBrokerOptions {
        maximum_message_bytes: Some(1_024),
        ..MemoryBrokerOptions::default()
    })
    .expect("a broker");

    assert_eq!(
        participant_of(
            &adapter_of(&enough, "ada"),
            &BrokerParticipantOptions::default()
        )
        .id(),
        "ada",
        "1,024 bytes taken"
    );
}

#[tokio::test]
async fn is_refused_as_built_with_a_minimum_body_bytes_per_second_of_0_as_an_http_server_is() {
    let broker = broker();
    let adapter = adapter_of(&broker, "ada");

    assert_eq!(
        BrokerParticipant::new(
            Arc::new(adapter.clone()),
            &BrokerParticipantOptions {
                minimum_body_bytes_per_second: Some(0),
                ..BrokerParticipantOptions::default()
            }
        )
        .expect_err("refused")
        .message(),
        "minimumBodyBytesPerSecond is a whole number above 0, not 0",
        "refused"
    );
    assert_eq!(
        participant_of(
            &adapter,
            &BrokerParticipantOptions {
                minimum_body_bytes_per_second: Some(1),
                ..BrokerParticipantOptions::default()
            }
        )
        .id(),
        "ada",
        "1 taken"
    );
}

#[tokio::test]
async fn refuses_a_server_transport_a_name_another_of_its_server_transports_serves() {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions::default(),
    );
    let _first = participant
        .server(&BrokerTransportServerOptions::new(["interop", "echo"]))
        .expect("a server");

    assert_eq!(
        participant
            .server(&BrokerTransportServerOptions::new(["other", "echo"]))
            .expect_err("refused")
            .message(),
        "the name echo is served already by a server transport of this participant",
        "refused"
    );

    // the one refused holds none of its names
    assert!(
        participant
            .server(&BrokerTransportServerOptions::new(["other"]))
            .is_ok(),
        "its names free"
    );
}

#[tokio::test]
async fn refuses_a_server_transport_whose_names_give_one_name_twice() {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions::default(),
    );

    assert_eq!(
        participant
            .server(&BrokerTransportServerOptions::new([
                "echo", "other", "echo"
            ]))
            .expect_err("refused")
            .message(),
        "the name echo is given twice",
        "refused"
    );

    // * the one refused reserved nothing
    assert!(
        participant
            .server(&BrokerTransportServerOptions::new(["echo"]))
            .is_ok(),
        "its names free"
    );
}

#[tokio::test]
async fn closes_each_connection_bound_to_the_incarnation_a_gone_names_and_none_bound_to_another() {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let _first = pair.connect().await;
    let _second = pair.connect().await;
    let bob = participant_of(
        &adapter_of(&pair.broker, "bob"),
        &BrokerParticipantOptions::default(),
    );
    let third = bob
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let publisher = adapter_of(&pair.broker, "will");
    let counted = |name: &str| {
        pair.server
            .gauges()
            .and_then(|gauges| gauges.counts.get(name).copied())
    };

    third
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    publisher
        .start(BrokerStart::default())
        .await
        .expect("started");
    until(
        || counted("departures") == Some(2),
        "the server subscribes each peer's departure",
    )
    .await;

    // a GONE of another incarnation of the client's closes none
    let departure = ["bead", "d", "client"];
    let gone = |incarnation: u128| {
        write_parcel(&Parcel {
            incarnation: Some(incarnation),
            id: Some("client".to_owned()),
            ..Parcel::of(kinds::GONE)
        })
        .expect("written")
        .to_vec()
    };
    let incarnation = pair.client_participant.incarnation();

    publish_to(&publisher, (departure, gone(incarnation.wrapping_add(1)))).await;
    settle().await;
    assert_eq!(counted("connections"), Some(3), "none closed");

    // * one of its incarnation closes each connection bound to it, unclean, and none of bob's
    publish_to(&publisher, (departure, gone(incarnation))).await;
    until(
        || locked(&pair.told.closed).len() == 2,
        "the client's two connections close",
    )
    .await;

    let mut closed: Vec<(bool, String)> = locked(&pair.told.closed)
        .iter()
        .map(|(is_clean, handle)| (*is_clean, handle.to_string()))
        .collect();

    closed.sort();
    assert_eq!(
        closed,
        [
            (false, "type=BROKER;participant=client;ordinal=1".to_owned()),
            (false, "type=BROKER;participant=client;ordinal=2".to_owned())
        ],
        "each of its incarnation's"
    );
    assert_eq!(
        (counted("connections"), counted("departures")),
        (Some(1), Some(1)),
        "bob's kept"
    );
    bob.stop().await;
    pair.stop().await;
}

#[tokio::test]
async fn acknowledges_a_message_once_taken_or_dropped_as_a_copy_never_after_its_router_is_done_with_it()
 {
    // a router that takes its time: told, and done much later
    struct Slow {
        adapter: MemoryBrokerAdapter,
        unsettled_as_told: Arc<Mutex<Vec<u64>>>,
    }

    impl ServerListener for Slow {
        fn on_message(&self, _message: TransportMessage, _connection_handle: &ConnectionHandle) {
            locked(&self.unsettled_as_told).push(self.adapter.unsettled());
        }
    }

    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair.connect().await;
    let unsettled_as_told: Arc<Mutex<Vec<u64>>> = Arc::default();

    pair.server.listen(Arc::new(Slow {
        adapter: pair.server_adapter.clone(),
        unsettled_as_told: Arc::clone(&unsettled_as_told),
    }));
    settle().await;
    client
        .send(data(&[0xA1, 0x16, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01]))
        .expect("sent");
    until(
        || locked(&unsettled_as_told).len() == 1 && pair.server_adapter.unsettled() == 0,
        "the envelope told, and its message acknowledged",
    )
    .await;

    // * taken before it was acknowledged
    assert_eq!(*locked(&unsettled_as_told), [1], "taken, then acknowledged");

    // a copy, dropped as one, told nothing and acknowledged all the same
    pair.broker.fault(
        MemoryBrokerFault::Copy,
        &MemoryBrokerFaultOptions {
            topic: Some(vec!["bead".to_owned(), "i".to_owned(), "server".to_owned()]),
        },
    );
    client
        .send(data(&[0xA1, 0x16, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03]))
        .expect("sent");
    until(
        || locked(&unsettled_as_told).len() == 2 && pair.server_adapter.unsettled() == 0,
        "the envelope told once, and both its messages acknowledged",
    )
    .await;
    settle().await;
    assert_eq!(locked(&unsettled_as_told).len(), 2, "told once");
    assert_eq!(pair.server_adapter.unsettled(), 0, "both acknowledged");
    pair.stop().await;
}

#[tokio::test]
async fn is_refused_as_built_when_its_application_requires_delivery_at_least_once_of_an_adapter_that_gives_it_at_most_once()
 {
    let broker = broker();
    let at_most_once = broker
        .adapter(&MemoryBrokerAdapterOptions {
            delivery: Some(BrokerDelivery::AtMostOnce),
            ..MemoryBrokerAdapterOptions::new("ada")
        })
        .expect("an adapter");
    let requiring = |delivery: Option<BrokerDelivery>| BrokerParticipantOptions {
        require_delivery: delivery,
        ..BrokerParticipantOptions::default()
    };

    assert_eq!(
        BrokerParticipant::new(
            Arc::new(at_most_once.clone()),
            &requiring(Some(BrokerDelivery::AtLeastOnce))
        )
        .expect_err("refused")
        .message(),
        "its application requires delivery at least once, and the adapter of ada gives it at most once",
        "refused"
    );

    // what it requires, or less where nothing is required, is taken
    participant_of(&at_most_once, &requiring(None));
    participant_of(&at_most_once, &requiring(Some(BrokerDelivery::AtMostOnce)));
    participant_of(
        &adapter_of(&broker, "bob"),
        &requiring(Some(BrokerDelivery::AtLeastOnce)),
    );
}

#[tokio::test]
async fn holds_a_connection_secure_only_while_both_its_legs_are() {
    for insecure in ["ada", "server"] {
        let broker = broker();
        let participant_of = |id: &str| {
            let adapter: Arc<dyn BrokerAdapter> = Arc::new(Calling {
                secure: (id == insecure).then_some(false),
                ..Calling::of(adapter_of(&broker, id))
            });

            BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
                .expect("a participant")
        };
        let serving = participant_of("server");
        // its application saying its own leg secure changes nothing of its peer's
        let server = serving
            .server(&BrokerTransportServerOptions {
                secure: (insecure == "ada").then_some(true),
                ..BrokerTransportServerOptions::new(["interop"])
            })
            .expect("a server");
        let connecting = participant_of("ada");
        let client = connecting
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let told = Arc::new(ServerTold::default());

        server.listen(Arc::new(AtServer(Arc::clone(&told))));
        server.start().await.expect("started");
        client
            .connect(&BrokerTransportClientConnectOptions::new("interop"))
            .await
            .expect("connected");
        until(
            || locked(&told.opened).len() == 1,
            "the server tells the connection open",
        )
        .await;

        let handle = locked(&told.opened).first().cloned().expect("a handle");

        // * one leg not secure, as its OPEN or its ACCEPT says: neither end holds it secure
        assert_eq!(
            (
                client.ready_state(),
                client.is_secure(),
                server.is_secure(&handle)
            ),
            (ReadyState::Open, false, false),
            "{insecure}'s leg not secure"
        );
        server.stop().await.expect("stopped");
        connecting.stop().await;
        serving.stop().await;
    }
}

#[tokio::test]
async fn starts_anew_once_a_start_failed() {
    let broker = broker();
    let adapter = adapter_of(&broker, "ada");
    let participant = participant_of(&adapter, &BrokerParticipantOptions::default());

    // its broker holds a link of its id already: its first start is refused
    adapter
        .start(BrokerStart::default())
        .await
        .expect("started");
    assert_eq!(
        participant.start().await.expect_err("refused").to_string(),
        "the link of ada is up already",
        "refused"
    );
    adapter.stop().await;

    // * the next starts another
    participant.start().await.expect("started");
    assert!(participant.is_linked(), "linked");
    participant.stop().await;
}

#[tokio::test]
async fn counts_its_connections_half_open_among_them_what_they_hold_in_parts_and_what_waits_for_its_broker_by_the_same_keys_on_its_own_face_and_its_server_transport_s()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions {
            held_bytes_budget: Some(4_096),
            maximum_envelope_parts_bytes: Some(2_048),
            ..BrokerParticipantOptions::default()
        },
    );
    let server = participant
        .server(&BrokerTransportServerOptions {
            maximum_connections: Some(8),
            maximum_unsent_bytes: Some(65_536),
            ..BrokerTransportServerOptions::new(["interop"])
        })
        .expect("a server");
    let (peer, heard) = peer_of(&broker, ("peer", &[])).await;
    let inbox = ["bead", "i", "server"];

    server.start().await.expect("started");
    publish_to(
        &peer,
        (
            ["bead", "s", "interop"],
            write_parcel(&Parcel {
                opener: ACCEPTOR_HALF,
                sequence: 1,
                id: Some("peer".to_owned()),
                incarnation: Some(0xC0),
                bound: Some(65_536),
                ..Parcel::of(kinds::OPEN)
            })
            .expect("written")
            .to_vec(),
        ),
    )
    .await;
    until(|| heard.parcels().len() == 1, "its ACCEPT").await;

    let acceptor = heard.parcels().remove(0).acceptor;
    let none = [
        ("connections", 0),
        ("departures", 0),
        ("halfOpen", 0),
        ("largestPartsBytes", 0),
        ("largestUnsentBytes", 0),
        ("partsBytes", 0),
        ("unsentBytes", 0),
    ];
    let counts_of = |changed: &[(&'static str, u64)]| {
        let mut counts: std::collections::BTreeMap<&'static str, u64> =
            none.iter().copied().collect();

        counts.extend(changed.iter().copied());

        counts
    };

    // half-open, its third leg awaited
    until(
        || participant.gauges().counts == counts_of(&[("halfOpen", 1)]),
        "half-open",
    )
    .await;

    // * open, and 100 bytes of an envelope held in parts
    publish_to(
        &peer,
        (
            inbox,
            write_parcel(&Parcel {
                opener: ACCEPTOR_HALF,
                acceptor,
                sequence: 2,
                ..Parcel::of(kinds::PING)
            })
            .expect("written")
            .to_vec(),
        ),
    )
    .await;
    publish_to(
        &peer,
        (
            inbox,
            write_parcel(&Parcel {
                flags: Some(flags::MORE),
                opener: ACCEPTOR_HALF,
                acceptor,
                sequence: 3,
                carried: Some(Bytes::from(vec![0; 100])),
                ..Parcel::of(kinds::DATA)
            })
            .expect("written")
            .to_vec(),
        ),
    )
    .await;

    let held = counts_of(&[
        ("connections", 1),
        ("departures", 1),
        ("largestPartsBytes", 100),
        ("partsBytes", 100),
    ]);

    until(
        || participant.gauges().counts == held,
        "open, its parts held",
    )
    .await;

    let mut counted = held.clone();

    counted.insert("names", 1);
    assert_eq!(
        server.gauges().expect("its gauges").counts,
        counted,
        "its server's, by the same keys"
    );
    assert_eq!(
        participant.gauges().ceilings,
        [
            ("largestPartsBytes", 2_048),
            ("largestUnsentBytes", 65_536),
            ("partsBytes", 4_096),
            ("unsentBytes", 65_536)
        ]
        .into_iter()
        .collect(),
        "its ceilings"
    );
    assert_eq!(
        server.gauges().expect("its gauges").ceilings,
        [
            ("connections", 8),
            ("halfOpen", 8),
            ("largestPartsBytes", 2_048),
            ("largestUnsentBytes", 65_536),
            ("partsBytes", 4_096)
        ]
        .into_iter()
        .collect(),
        "its server's ceilings"
    );
    server.stop().await.expect("stopped");
    participant.stop().await;

    // * a tie: the most unsent bytes against the smallest ceiling among the connections tied, the
    // larger held last
    let tied = participant_of(
        &adapter_of(&broker, "tied"),
        &BrokerParticipantOptions::default(),
    );
    let (opener, _heard) = peer_of(&broker, ("opener", &[])).await;
    let mut servers = Vec::new();

    for (name, maximum_unsent_bytes) in [("small", 1_000_000_u64), ("large", 2_000_000)] {
        let server = tied
            .server(&BrokerTransportServerOptions {
                maximum_unsent_bytes: Some(maximum_unsent_bytes),
                ..BrokerTransportServerOptions::new([name])
            })
            .expect("a server");

        server.start().await.expect("started");
        publish_to(
            &opener,
            (
                ["bead", "s", name],
                write_parcel(&Parcel {
                    opener: 0xA200_0000_0000_0000 | (maximum_unsent_bytes / 1_000_000),
                    sequence: 1,
                    id: Some("opener".to_owned()),
                    incarnation: Some(0xC0),
                    bound: Some(65_536),
                    ..Parcel::of(kinds::OPEN)
                })
                .expect("written")
                .to_vec(),
            ),
        )
        .await;
        servers.push(server);
    }

    assert_eq!(servers.len(), 2, "tied: two servers");
    until(
        || tied.gauges().counts.get("halfOpen") == Some(&2),
        "tied: two idle connections",
    )
    .await;
    assert_eq!(
        tied.gauges().counts.get("largestUnsentBytes"),
        Some(&0),
        "tied: nothing unsent"
    );

    let ceilings = tied.gauges().ceilings;

    assert_eq!(
        [
            ceilings.get("largestUnsentBytes"),
            ceilings.get("unsentBytes")
        ],
        [Some(&1_000_000), Some(&3_000_000)],
        "tied: the smallest ceiling"
    );
    tied.stop().await;
}

#[tokio::test]
async fn is_refused_as_built_with_a_root_that_is_no_token_and_names_each_topic_by_the_root_it_is_given()
 {
    let broker = broker();

    assert_eq!(
        BrokerParticipant::new(
            Arc::new(adapter_of(&broker, "ada")),
            &BrokerParticipantOptions {
                root: Some("a.b".to_owned()),
                ..BrokerParticipantOptions::default()
            }
        )
        .expect_err("refused")
        .message(),
        "a participant's root is a token of base64url's alphabet, 1 to 64 characters, not \"a.b\"",
        "refused"
    );

    let recording = Arc::new(Calling::of(adapter_of(&broker, "bob")));
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&recording);
    let participant = BrokerParticipant::new(
        adapter,
        &BrokerParticipantOptions {
            root: Some("deploy".to_owned()),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");

    participant.start().await.expect("started");
    assert_eq!(participant.root(), "deploy", "its root");
    assert_eq!(
        recording.calls(),
        ["start", "subscribe deploy/i/bob"],
        "its inbox by its root"
    );
    participant.stop().await;
}

#[tokio::test]
async fn lets_a_listener_go_fails_a_connect_awaiting_its_answer_as_it_stops_and_stops_once() {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let (silent, heard) = peer_of(&broker, ("silent", &[&["bead", "s", "interop"]])).await;
    let reported: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&reported);
    let listener: crate::broker::participant::ParticipantErrorListener =
        Arc::new(move |error: &RouterError| {
            locked(&hearing).push(error.to_string());
        });
    let inbox = ["bead", "i", "ada"];

    let listening = participant.on_error(Arc::clone(&listener));

    // a connect whose OPEN reached a name nobody answers
    let waiting = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let pending = crate::testing::spawn(
        waiting.connect(&BrokerTransportClientConnectOptions::new("interop")),
    );

    until(|| heard.parcels().len() == 1, "its OPEN reaches the name").await;

    // a listener let go of hears no more
    publish_to(&silent, (inbox, vec![0xB1])).await;
    settle().await;
    participant.off(listening);
    publish_to(&silent, (inbox, vec![0xB1])).await;
    settle().await;
    assert_eq!(
        heard
            .parcels()
            .iter()
            .map(|parcel| parcel.kind)
            .collect::<Vec<_>>(),
        [kinds::OPEN],
        "its OPEN alone"
    );

    let counted = participant.gauges().counts;

    assert_eq!(
        (counted.get("connections"), counted.get("departures")),
        (Some(&0), Some(&0)),
        "nothing held"
    );

    participant.stop().await;

    // * the connect fails as its participant stops, and a second stop does nothing
    assert_eq!(
        error_of(pending.await.expect("joined")),
        "the participant ada stopped as it connected",
        "the connect fails"
    );
    participant.stop().await;
    assert!(!participant.is_linked(), "down");
    assert_eq!(
        *locked(&reported),
        ["a message to the inbox of ada is no parcel: 1 byte, under a parcel's 28"],
        "heard once"
    );

    // * taken over, then stopped: a stop leaves the fence, so a connect reads the takeover's words
    let cat = adapter_of(&broker, "cat");
    let fenced = participant_of(
        &cat,
        &BrokerParticipantOptions {
            reconnects: Some(false),
            ..BrokerParticipantOptions::default()
        },
    );
    let fencing = reporting(&fenced);

    fenced.start().await.expect("started");
    cat.take_over();
    until(|| !locked(&fencing).is_empty(), "its takeover reported").await;
    fenced.stop().await;

    let connected = fenced
        .client(&BrokerTransportClientOptions::default())
        .expect("a client")
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await;

    assert!(
        matches!(connected, Err(TransportError::Connect(_))),
        "a connect's failure"
    );
    assert_eq!(
        error_of(connected),
        "the link of cat was taken over by another link of its id, and connects no more until it is started again",
        "the takeover's words"
    );
    fenced.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn fails_a_start_its_stop_overtakes_what_its_adapter_s_start_failed_with_as_its_cause() {
    let broker = broker();
    let giving = Arc::new(Calling {
        gives_up: true,
        ..Calling::of(adapter_of(&broker, "ada"))
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&giving);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let starting = crate::testing::spawn(participant.start());

    until(|| giving.calls() == ["start"], "its start asked").await;
    participant.stop().await;

    // * its start fails as a link fails, its adapter's failure its cause, by its words
    let failed = starting.await.expect("joined").expect_err("failed");

    assert!(
        matches!(failed, BrokerError::Failed { .. }),
        "a link's failure"
    );
    assert_eq!(
        failed.to_string(),
        "the participant ada stopped as it started",
        "its words"
    );
    assert_eq!(
        std::error::Error::source(&failed)
            .and_then(|source| source.downcast_ref::<BrokerError>())
            .map(ToString::to_string)
            .as_deref(),
        Some("the adapter gave up its start"),
        "its cause"
    );
    assert_eq!(
        giving.calls(),
        ["start", "stop"],
        "its adapter stopped once"
    );
}

#[tokio::test]
async fn closes_a_connection_with_1002_for_a_parcel_of_a_layout_to_come_an_accept_on_it_open_or_another_kind_between_an_envelope_s_parts_and_with_4000_at_a_gap_a_kind_to_come_leaves()
 {
    let part = |opener: u64| {
        write_parcel(&Parcel {
            flags: Some(flags::MORE),
            opener,
            acceptor: ACCEPTOR_HALF,
            sequence: 2,
            carried: Some(Bytes::from_static(&[0xA1])),
            ..Parcel::of(kinds::DATA)
        })
        .expect("written")
        .to_vec()
    };
    let cases: [(u16, Sending, &str); 5] = [
        (
            1_002,
            |opener| {
                vec![
                    encode_parcel(&Parcel {
                        layout: 0xB2,
                        opener,
                        acceptor: ACCEPTOR_HALF,
                        sequence: 2,
                        ..Parcel::of(kinds::PING)
                    })
                    .expect("encoded"),
                ]
            },
            "a parcel of a layout to come, 0xB2",
        ),
        (
            1_002,
            |opener| {
                vec![
                    write_parcel(&Parcel {
                        opener,
                        acceptor: ACCEPTOR_HALF,
                        sequence: 2,
                        id: Some("acceptor".to_owned()),
                        incarnation: Some(0xC0),
                        bound: Some(65_536),
                        ..Parcel::of(kinds::ACCEPT)
                    })
                    .expect("written")
                    .to_vec(),
                ]
            },
            "an ACCEPT on a connection open",
        ),
        (
            1_002,
            |opener| {
                vec![
                    write_parcel(&Parcel {
                        flags: Some(flags::MORE),
                        opener,
                        acceptor: ACCEPTOR_HALF,
                        sequence: 2,
                        carried: Some(Bytes::from_static(&[0xA1])),
                        ..Parcel::of(kinds::DATA)
                    })
                    .expect("written")
                    .to_vec(),
                    write_parcel(&Parcel {
                        opener,
                        acceptor: ACCEPTOR_HALF,
                        sequence: 3,
                        answers: Some(2),
                        ..Parcel::of(kinds::PONG)
                    })
                    .expect("written")
                    .to_vec(),
                ]
            },
            "a PONG between an envelope's parts",
        ),
        (
            1_002,
            |opener| {
                vec![
                    write_parcel(&Parcel {
                        flags: Some(flags::MORE),
                        opener,
                        acceptor: ACCEPTOR_HALF,
                        sequence: 2,
                        carried: Some(Bytes::from_static(&[0xA1])),
                        ..Parcel::of(kinds::DATA)
                    })
                    .expect("written")
                    .to_vec(),
                    write_parcel(&Parcel {
                        opener,
                        acceptor: ACCEPTOR_HALF,
                        sequence: 3,
                        code: Some(1_000),
                        ..Parcel::of(kinds::CLOSE)
                    })
                    .expect("written")
                    .to_vec(),
                ]
            },
            "a CLOSE between an envelope's parts",
        ),
        (
            4_000,
            |opener| {
                vec![
                    encode_parcel(&Parcel {
                        opener,
                        acceptor: ACCEPTOR_HALF,
                        sequence: 5,
                        ..Parcel::of(0x0A)
                    })
                    .expect("encoded"),
                ]
            },
            "a parcel lost: 2 was awaited, and 5 came",
        ),
    ];

    assert_eq!(part(1).len(), 29, "a part of one byte");

    for (code, parcels, why) in cases {
        let broker = broker();
        let participant = participant_of(
            &adapter_of(&broker, "ada"),
            &BrokerParticipantOptions::default(),
        );
        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let told = Arc::new(ClientTold::default());

        client.listen(Arc::new(AtClient(Arc::clone(&told))));

        let (acceptor, heard, opener) = accepted_of((&broker, &client), 65_536).await;

        for payload in parcels(opener) {
            publish_to(&acceptor, (["bead", "i", "ada"], payload)).await;
        }

        // * its CLOSE the next of its sequence, after its OPEN and its third leg; reported, unclean
        until(
            || {
                heard.parcels().len() == 1
                    && locked(&told.errors).len() == 1
                    && locked(&told.closes).len() == 1
            },
            &format!("its CLOSE, reported: {why}"),
        )
        .await;
        assert_eq!(
            shaped(&heard.parcels()),
            [(kinds::CLOSE, 3, Some(code))],
            "{why}"
        );
        assert_eq!(
            *locked(&told.errors),
            [format!(
                "the connection to acceptor is closed with {code}: {why}"
            )],
            "{why}"
        );
        assert_eq!(*locked(&told.closes), [(false, false)], "{why}");
        participant.stop().await;
    }
}

#[tokio::test]
async fn ends_a_connection_unclean_once_its_broker_refuses_a_parcel_to_its_peer_s_inbox_reporting_the_refusal_or_says_no_subscriber_takes_it_reporting_nothing()
 {
    for is_refused in [false, true] {
        let broker = broker();
        let adapter = adapter_of(&broker, "ada");
        let participant = participant_of(&adapter, &BrokerParticipantOptions::default());
        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let told = Arc::new(ClientTold::default());

        client.listen(Arc::new(AtClient(Arc::clone(&told))));

        let (acceptor, _, _) = accepted_of((&broker, &client), 65_536).await;

        // * its own link refused by its broker under it, or its peer's inbox gone, as a dropped
        // socket's peer
        if is_refused {
            adapter.stop().await;
        } else {
            acceptor.stop().await;
        }

        client
            .send(data(&[0xA1, 0x16, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01]))
            .expect("sent");
        // ! its close is told once its state is Closed: awaited by the close, never the state
        until(
            || !locked(&told.closes).is_empty(),
            &format!("its connection ends: {is_refused}"),
        )
        .await;
        assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
        assert_eq!(*locked(&told.closes), [(false, false)], "unclean");

        // * its broker's refusal reported, naming it; no subscriber taking it, nothing (spec 15.21)
        let reported: Vec<String> = if is_refused {
            vec!["its broker refused a DATA: the link of ada is not up".to_owned()]
        } else {
            Vec::new()
        };

        assert_eq!(*locked(&told.errors), reported, "{is_refused}");
        participant.stop().await;
    }
}

#[tokio::test]
async fn reports_a_parcel_its_broker_refuses_naming_the_refusal_and_reports_nothing_of_one_no_subscriber_takes()
 {
    let broker = broker();
    // * the ACCEPT to ada refused, the one to bob taken by no subscriber
    let scripted = Arc::new(Calling {
        scripts_inboxes: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&scripted);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let (peer, _) = peer_of(&broker, ("peer", &[])).await;
    let told = Arc::new(ServerTold::default());
    let counted = |name: &str| {
        server
            .gauges()
            .and_then(|gauges| gauges.counts.get(name).copied())
    };
    let inboxes = || {
        scripted
            .calls()
            .into_iter()
            .filter_map(|call| call.strip_prefix("publish bead/i/").map(str::to_owned))
            .collect::<Vec<_>>()
    };

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");

    for (opener, id) in [
        (0xB000_0000_0000_0001_u64, "ada"),
        (0xB000_0000_0000_0002, "bob"),
    ] {
        let open = write_parcel(&Parcel {
            opener,
            sequence: 1,
            id: Some(id.to_owned()),
            incarnation: Some(7),
            bound: Some(65_536),
            ..Parcel::of(kinds::OPEN)
        })
        .expect("written");

        publish_to(&peer, (["bead", "s", "interop"], open.to_vec())).await;
    }

    // * both ACCEPTs' outcomes taken once each half-open connection ended, unclean, its handle none
    until(|| inboxes().len() == 2, "both ACCEPTs published").await;
    until(
        || counted("connections") == Some(0) && counted("halfOpen") == Some(0),
        "both half-open connections ended",
    )
    .await;
    assert_eq!(inboxes(), ["ada", "bob"], "both published");
    assert_eq!(
        *locked(&told.errors),
        [(
            "its broker refused an ACCEPT: a PUBACK of 0x87, Not authorized".to_owned(),
            None
        )],
        "the refused one alone, reported"
    );
    server.stop().await.expect("stopped");
    participant.stop().await;
}

// a report its trace tells, with the serial of the connection it names
type Traced = (String, Option<u64>);

// what its trace tells it reported, in order (debugging 13.6)
fn traced_of(participant: &BrokerParticipant) -> Arc<Mutex<Vec<Traced>>> {
    let traced: Arc<Mutex<Vec<Traced>>> = Arc::default();
    let tracing = Arc::clone(&traced);

    participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
        if event.event == "report" {
            locked(&tracing).push((event.report.clone().unwrap_or_default(), event.connection));
        }
    }));

    traced
}

// its participant idle: what a broker's word or a signal posted taken, then a turn of its own
// behind every turn queued
async fn idle(participant: &BrokerParticipant) {
    settle().await;
    participant
        .run(|_state: &mut ParticipantState| ())
        .await
        .ok();
}

// the ACCEPT of the connect `opener` names
fn accept_of(opener: u64) -> Vec<u8> {
    write_parcel(&Parcel {
        opener,
        acceptor: ACCEPTOR_HALF,
        sequence: 1,
        id: Some("acceptor".to_owned()),
        incarnation: Some(0xC0),
        bound: Some(65_536),
        ..Parcel::of(kinds::ACCEPT)
    })
    .expect("written")
    .to_vec()
}

// its client connected again through `acceptor`, which answers its OPEN with an ACCEPT
async fn connected_again(
    client: &BrokerTransportClient,
    (acceptor, heard): (&MemoryBrokerAdapter, &Heard),
) {
    locked(&heard.messages).clear();

    let connecting =
        crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));

    until(|| heard.parcels().len() == 1, "its next OPEN").await;
    publish_to(
        acceptor,
        (["bead", "i", "ada"], accept_of(heard.parcels()[0].opener)),
    )
    .await;
    connecting.await.expect("joined").expect("connected");
}

// what a client told, and its ready state as it told each error
struct ReadAsReported(
    Arc<ClientTold>,
    Arc<Mutex<Vec<ReadyState>>>,
    BrokerTransportClient,
);

impl ClientListener for ReadAsReported {
    fn on_message(&self, message: TransportMessage) {
        locked(&self.0.messages).push(message);
    }

    fn on_close(&self, was_clean: bool, is_quick: bool) {
        locked(&self.0.closes).push((was_clean, is_quick));
    }

    fn on_reconnect(&self) {}

    fn on_error(&self, error: &RouterError) {
        locked(&self.1).push(self.2.ready_state());
        locked(&self.0.errors).push(error.to_string());
    }
}

// what a client told, its first message's listener cancelling `signal`
struct CancelsAtMessage(Arc<ClientTold>, CancellationToken);

impl ClientListener for CancelsAtMessage {
    fn on_message(&self, message: TransportMessage) {
        locked(&self.0.messages).push(message);
        self.1.cancel();
    }

    fn on_close(&self, was_clean: bool, is_quick: bool) {
        locked(&self.0.closes).push((was_clean, is_quick));
    }

    fn on_reconnect(&self) {}

    fn on_error(&self, error: &RouterError) {
        locked(&self.0.errors).push(error.to_string());
    }
}

#[tokio::test]
async fn reports_a_close_its_broker_refuses_once_its_client_let_its_connection_go_and_nothing_where_no_subscriber_takes_it_its_stop_or_its_link_s_loss_fails_it_or_another_connection_took_its_place()
 {
    for outcome in [
        "refused",
        "no subscriber",
        "stopped",
        "link lost",
        "connected again",
        "connected again, let go too",
        "a later connect failed",
        "a later connect under way behind its ACCEPT",
    ] {
        let broker = broker();
        let holding = Arc::new(Calling::of(adapter_of(&broker, "ada")));
        let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&holding);
        let participant = BrokerParticipant::new(
            adapter,
            &BrokerParticipantOptions {
                reconnects: Some(false),
                ..BrokerParticipantOptions::default()
            },
        )
        .expect("a participant");
        let lost = reporting(&participant);
        let traced = traced_of(&participant);
        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let told = Arc::new(ClientTold::default());
        let read: Arc<Mutex<Vec<ReadyState>>> = Arc::default();
        let listener: Arc<dyn ClientListener> = Arc::new(ReadAsReported(
            Arc::clone(&told),
            Arc::clone(&read),
            client.clone(),
        ));

        client.listen(Arc::clone(&listener));

        let (acceptor, heard, opener) = accepted_of((&broker, &client), 65_536).await;

        // * its CLOSE held as its client lets its connection go, or as its participant stops
        *locked(&holding.holds_close) = Some(opener);

        let stopping = if outcome == "stopped" {
            Some(crate::testing::spawn(participant.stop()))
        } else {
            client
                .disconnect(&TransportClientDisconnectOptions::default())
                .expect("let go")
                .await;
            None
        };

        until(
            || holding.closing() == 1,
            &format!("its CLOSE held: {outcome}"),
        )
        .await;

        if outcome == "link lost" {
            holding.inner.lose();
            until(|| !locked(&lost).is_empty(), "its link lost").await;
        } else if outcome == "connected again" {
            // * its client connected anew, another connection in the place of the one let go
            connected_again(&client, (&acceptor, &heard)).await;
        } else if outcome == "connected again, let go too" {
            // * the connection in its place let go in turn: the last its connect returned open
            connected_again(&client, (&acceptor, &heard)).await;
            client
                .disconnect(&TransportClientDisconnectOptions::default())
                .expect("let go")
                .await;
        } else if outcome == "a later connect failed" {
            // * a later connect that never opened: the one let go is still the last returned open
            holding.refuse_kind(kinds::OPEN);
            assert_eq!(
                error_of(
                    client
                        .connect(&BrokerTransportClientConnectOptions::new("interop"))
                        .await
                ),
                "its broker refused an OPEN: a PUBACK of 0x87, Not authorized",
                "{outcome}"
            );
        } else if outcome == "a later connect under way behind its ACCEPT" {
            // * its CLOSE refused as a later connect's third leg goes, before that connect returns
            let refusing = Arc::clone(&holding);

            *locked(&holding.at_ping) = Some(AtPing(Box::new(move || {
                assert!(
                    refusing
                        .settle_close(Err(BrokerError::failed("a PUBACK of 0x87, Not authorized"))),
                    "settled as its third leg goes"
                );
            })));
            connected_again(&client, (&acceptor, &heard)).await;
        }

        if outcome != "a later connect under way behind its ACCEPT" {
            // ! its broker's own refusal as its stop is under way, which that stop silences too
            let settled = match outcome {
                "no subscriber" => Ok(BrokerPublished::NoSubscriber),
                "stopped" => Err(BrokerError::denied("a PUBACK of 0x87, Not authorized")),
                _ => Err(BrokerError::failed("a PUBACK of 0x87, Not authorized")),
            };

            assert!(holding.settle_close(settled), "settled: {outcome}");
        }

        if let Some(stopping) = stopping {
            stopping.await.expect("joined");
        }

        let is_reported = matches!(
            outcome,
            "refused" | "a later connect failed" | "a later connect under way behind its ACCEPT"
        );

        // * its broker's refusal reported, naming it, of the connection its connect returned open
        // last; nothing where none came, or where its stop, its link's loss or a connection in its
        // place failed it (spec 15.1, 15.21)
        if is_reported {
            until(|| !locked(&told.errors).is_empty(), "its refusal reported").await;
        }

        idle(&participant).await;

        let reported: Vec<String> = if is_reported {
            vec!["its broker refused a CLOSE: a PUBACK of 0x87, Not authorized".to_owned()]
        } else {
            Vec::new()
        };

        assert_eq!(*locked(&told.errors), reported, "{outcome}");
        // and its trace tells a connection's report where it told one alone (debugging 13.6)
        assert_eq!(
            locked(&traced)
                .iter()
                .filter(|(_, connection)| connection.is_some())
                .map(|(report, _)| report.clone())
                .collect::<Vec<_>>(),
            reported,
            "traced: {outcome}"
        );

        // * reported while the later connect was under way, which opens after
        if outcome == "a later connect under way behind its ACCEPT" {
            assert_eq!(
                (locked(&read).clone(), client.ready_state()),
                (vec![ReadyState::Connecting], ReadyState::Open),
                "{outcome}"
            );
        }

        client.unlisten(&listener);
        acceptor.stop().await;
        participant.stop().await;
    }
}

// what a connect failed with, by the kind 15.15 tells it apart by, its words and its cause's
fn failure_of(failed: &TransportError) -> (&'static str, String, Option<String>) {
    let kind = match failed {
        TransportError::TimedOut(_) => "timed out",
        TransportError::Cancelled { .. } => "cancelled",
        TransportError::Connect(_) => "connect",
        TransportError::Refused(_)
        | TransportError::ReadyState(_)
        | TransportError::Reconnect(_) => "other",
    };
    let cause = if let TransportError::Connect(error) = failed {
        std::error::Error::source(error).map(ToString::to_string)
    } else {
        None
    };

    (kind, failed.to_string(), cause)
}

#[tokio::test]
async fn lets_go_of_the_connection_its_connect_drew_once_that_connect_failed_and_reports_nothing_its_broker_refuses_of_that_connection_or_of_its_open_telling_no_close()
 {
    for path in [
        "timed out",
        "closed as it opened",
        "cancelled as it opened",
        "disposed as it opened",
    ] {
        let broker = broker();
        let (acceptor, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
        let cancelling = CancellationToken::new();
        // * its OPEN held past its connect's time; or the PING of the connection an ACCEPT drew,
        // with the RESET that lets that connection go once its connect is cancelled or disposed
        let held = match path {
            "timed out" => vec![kinds::OPEN],
            "closed as it opened" => vec![kinds::PING],
            _ => vec![kinds::PING, kinds::RESET],
        };
        let holding = Arc::new(Calling {
            holds_kinds: held.clone(),
            ..Calling::of(adapter_of(&broker, "ada"))
        });
        let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&holding);
        let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
            .expect("a participant");
        let told = reporting(&participant);
        let traced = traced_of(&participant);
        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let at_client = Arc::new(ClientTold::default());

        client.listen(Arc::new(AtClient(Arc::clone(&at_client))));

        let mut options = BrokerTransportClientConnectOptions::new("interop");

        if path == "timed out" {
            options.timeout = Some(Duration::from_millis(50));
        } else if path == "cancelled as it opened" {
            let cancelled = cancelling.clone();

            options.signal = Some(cancelling.clone());
            *locked(&holding.at_ping) = Some(AtPing(Box::new(move || cancelled.cancel())));
        } else if path == "disposed as it opened" {
            let disposing = client.clone();

            *locked(&holding.at_ping) = Some(AtPing(Box::new(move || drop(disposing.dispose()))));
        }

        let connecting = crate::testing::spawn(client.connect(&options));

        if path != "timed out" {
            until(|| heard.parcels().len() == 1, &format!("its OPEN: {path}")).await;

            let opener = heard.parcels()[0].opener;
            let accepting = publish_to(&acceptor, (["bead", "i", "ada"], accept_of(opener)));

            // * its ACCEPT, and, closing it as it opens, a RESET behind it
            if path == "closed as it opened" {
                let reset = write_parcel(&Parcel {
                    opener,
                    acceptor: ACCEPTOR_HALF,
                    ..Parcel::of(kinds::RESET)
                })
                .expect("written");

                tokio::join!(
                    accepting,
                    publish_to(&acceptor, (["bead", "i", "ada"], reset.to_vec()))
                );
            } else {
                accepting.await;
            }
        }

        // * its connect fails as 15.15 tells it apart: timed out, cancelled, disposed, or its
        // connection closed as it opened
        let failed = connecting
            .await
            .expect("joined")
            .expect_err("its connect failed");
        let (kind, words, _) = failure_of(&failed);

        match path {
            "timed out" => assert_eq!(kind, "timed out", "{path}"),
            "cancelled as it opened" => assert_eq!(kind, "cancelled", "{path}"),
            "disposed as it opened" => assert_eq!(
                (kind, words.as_str()),
                (
                    "connect",
                    "the transport client was disposed as it connected"
                ),
                "{path}"
            ),
            _ => assert_eq!(
                (kind, words.as_str()),
                ("connect", "the server closed the connection as it opened"),
                "{path}"
            ),
        }

        until(
            || locked(&holding.held_kinds).len() == held.len(),
            &format!("what it holds: {path}"),
        )
        .await;
        assert_eq!(*locked(&holding.held_kinds), held, "{path}");

        // * each refused once its connect failed: its OPEN's refusal a late failure of what its
        // connect awaited, and its connection's, one whose connect never opened, each reported
        // nowhere (spec 15.15, 15.21)
        for kind in &held {
            let is_awaited =
                holding.settle_parcel(Err(BrokerError::failed("a PUBACK of 0x87, Not authorized")));

            // ! its OPEN's word is awaited by nothing once its connect settled: settled all the same
            assert!(is_awaited || *kind == kinds::OPEN, "settled: {path}");
        }

        idle(&participant).await;
        assert!(locked(&at_client.errors).is_empty(), "{path}");
        assert!(
            locked(&told).is_empty(),
            "its participant told nothing: {path}"
        );

        // and a connection its connect never returned tells no close, and its trace no report
        assert!(locked(&at_client.closes).is_empty(), "no close: {path}");
        assert_eq!(client.ready_state(), ReadyState::Closed, "{path}");
        assert!(locked(&traced).is_empty(), "no report traced: {path}");
        acceptor.stop().await;
        participant.stop().await;
    }
}

#[tokio::test]
async fn reports_nothing_its_broker_refuses_of_a_connection_whose_connect_never_opened_whether_the_refusal_comes_before_that_connect_failed_or_as_a_dispose_gives_it_up()
 {
    for path in [
        "refused once it closed as it opened",
        "refused as a dispose gives it up",
    ] {
        let broker = broker();
        let (acceptor, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
        let is_closed = path == "refused once it closed as it opened";
        // * its PING refused at once, behind its server's RESET that closes its connection as it opens
        // and before its connect returns; or a dispose gives its connect up as its PING goes, refused
        // at once
        let holding = Arc::new(Calling {
            refuses_kinds: Mutex::new(vec![kinds::PING]),
            ..Calling::of(adapter_of(&broker, "ada"))
        });
        let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&holding);
        let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
            .expect("a participant");
        let told = reporting(&participant);
        let traced = traced_of(&participant);
        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let at_client = Arc::new(ClientTold::default());

        client.listen(Arc::new(AtClient(Arc::clone(&at_client))));

        if !is_closed {
            let disposing = client.clone();

            *locked(&holding.at_ping) = Some(AtPing(Box::new(move || drop(disposing.dispose()))));
        }

        let connecting = crate::testing::spawn(
            client.connect(&BrokerTransportClientConnectOptions::new("interop")),
        );

        until(|| heard.parcels().len() == 1, &format!("its OPEN: {path}")).await;

        let opener = heard.parcels()[0].opener;
        let accepting = publish_to(&acceptor, (["bead", "i", "ada"], accept_of(opener)));

        if is_closed {
            let reset = write_parcel(&Parcel {
                opener,
                acceptor: ACCEPTOR_HALF,
                ..Parcel::of(kinds::RESET)
            })
            .expect("written");

            tokio::join!(
                accepting,
                publish_to(&acceptor, (["bead", "i", "ada"], reset.to_vec()))
            );
        } else {
            accepting.await;
        }

        let failed = connecting
            .await
            .expect("joined")
            .expect_err("its connect failed");
        let (kind, words, _) = failure_of(&failed);

        assert_eq!(
            (kind, words.as_str()),
            (
                "connect",
                if is_closed {
                    "the server closed the connection as it opened"
                } else {
                    "the transport client was disposed as it connected"
                }
            ),
            "{path}"
        );
        idle(&participant).await;
        assert!(locked(&at_client.errors).is_empty(), "{path}");
        assert!(
            locked(&told).is_empty(),
            "its participant told nothing: {path}"
        );
        assert!(locked(&at_client.closes).is_empty(), "no close: {path}");
        assert_eq!(client.ready_state(), ReadyState::Closed, "{path}");
        // and its trace tells no report (debugging 13.6)
        assert!(locked(&traced).is_empty(), "no report traced: {path}");
        acceptor.stop().await;
        participant.stop().await;
    }
}

#[tokio::test]
async fn fails_a_connect_naming_what_ended_it_its_cause_where_its_broker_refuses_its_open_or_its_connection_ends_as_it_opens_and_reports_nothing()
 {
    for path in [
        "OPEN refused",
        "OPEN failed by its link loss",
        "PING refused",
        "PING taken by no subscriber",
        "lost to a gap",
        "closed with 1002",
        "lost its link as it opened",
        "stopped",
        "stopped as its opening waits",
        "closed by its server",
    ] {
        let broker = broker();
        let (acceptor, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
        let inner = adapter_of(&broker, "ada");
        let losing = inner.clone();
        // * its OPEN or its PING refused at once, its OPEN held, its PING taken by no subscriber,
        // or, as its PING goes, its link lost or its participant stopped, at once or two task hops
        // after its ACCEPT was taken
        let holding = Arc::new(Calling {
            refuses_kinds: Mutex::new(match path {
                "OPEN refused" => vec![kinds::OPEN],
                "PING refused" => vec![kinds::PING],
                _ => Vec::new(),
            }),
            holds_kinds: if path == "OPEN failed by its link loss" {
                vec![kinds::OPEN]
            } else {
                Vec::new()
            },
            unheard_kinds: if path == "PING taken by no subscriber" {
                vec![kinds::PING]
            } else {
                Vec::new()
            },
            ..Calling::of(inner)
        });
        let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&holding);
        let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
            .expect("a participant");
        let told = reporting(&participant);
        let traced = traced_of(&participant);
        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let at_client = Arc::new(ClientTold::default());
        // what its client read as its participant's stop was called, its opening turn asked
        let read: Arc<Mutex<Option<ReadyState>>> = Arc::default();

        client.listen(Arc::new(AtClient(Arc::clone(&at_client))));

        if path == "stopped" {
            let stopping = participant.clone();

            *locked(&holding.at_ping) = Some(AtPing(Box::new(move || drop(stopping.stop()))));
        } else if path == "stopped as its opening waits" {
            let (to_first, at_first) = tokio::sync::oneshot::channel::<()>();
            let (to_second, at_second) = tokio::sync::oneshot::channel::<()>();
            let stopping = participant.clone();
            let reading = client.clone();
            let seeing = Arc::clone(&read);

            *locked(&holding.at_ping) = Some(AtPing(Box::new(move || {
                to_first.send(()).ok();
            })));
            // * one hop, then another: the second runs once the connect's task asked its opening
            // turn, before that turn runs
            drop(crate::testing::spawn(async move {
                at_first.await.ok();
                to_second.send(()).ok();
            }));
            drop(crate::testing::spawn(async move {
                at_second.await.ok();
                *locked(&seeing) = Some(reading.ready_state());
                drop(stopping.stop());
            }));
        } else if path == "lost its link as it opened" {
            *locked(&holding.at_ping) = Some(AtPing(Box::new(move || losing.lose())));
        }

        let connecting = crate::testing::spawn(
            client.connect(&BrokerTransportClientConnectOptions::new("interop")),
        );

        if path == "OPEN failed by its link loss" {
            // * its link lost as its OPEN's word is held, then that word failed by that loss
            until(
                || locked(&holding.held_kinds).len() == 1,
                &format!("its OPEN held: {path}"),
            )
            .await;
            holding.inner.lose();
            // * a turn behind that loss's
            participant
                .run(|_state: &mut ParticipantState| {})
                .await
                .ok();
            assert!(
                holding.settle_parcel(Err(BrokerError::failed("its link was lost"))),
                "its word awaited: {path}"
            );
        } else if path != "OPEN refused" {
            until(|| heard.parcels().len() == 1, &format!("its OPEN: {path}")).await;

            let opener = heard.parcels()[0].opener;
            let accepting = publish_to(&acceptor, (["bead", "i", "ada"], accept_of(opener)));

            // * its ACCEPT, and behind it a parcel past the next awaited, a DATA carrying a
            // credential, or its server's RESET
            let behind = match path {
                "lost to a gap" => Some(Parcel {
                    opener,
                    acceptor: ACCEPTOR_HALF,
                    sequence: 3,
                    ..Parcel::of(kinds::PING)
                }),
                "closed with 1002" => Some(Parcel {
                    opener,
                    acceptor: ACCEPTOR_HALF,
                    sequence: 2,
                    credential: Some("Bearer token".to_owned()),
                    carried: Some(Bytes::from_static(&[1])),
                    ..Parcel::of(kinds::DATA)
                }),
                "closed by its server" => Some(Parcel {
                    opener,
                    acceptor: ACCEPTOR_HALF,
                    ..Parcel::of(kinds::RESET)
                }),
                _ => None,
            };

            if let Some(behind) = behind {
                let behind = write_parcel(&behind).expect("written");

                tokio::join!(
                    accepting,
                    publish_to(&acceptor, (["bead", "i", "ada"], behind.to_vec()))
                );
            } else {
                accepting.await;
            }
        }

        let failed = connecting
            .await
            .expect("joined")
            .expect_err("its connect failed");

        // * what ended it, named, its cause where it is a refusal or a loss of its own; its link's
        // loss as a connect awaiting its answer fails; its server's close or its participant's stop
        // in their own words, with no cause (spec 15.21)
        let cause = match path {
            "OPEN refused" => Some("a PUBACK of 0x87, Not authorized"),
            "PING refused" => Some("its broker refused a PING: a PUBACK of 0x87, Not authorized"),
            "lost to a gap" => Some(
                "the connection to acceptor is closed with 4000: a parcel lost: 2 was awaited, and 3 came",
            ),
            "closed with 1002" => Some(
                "the connection to acceptor is closed with 1002: a DATA toward its client carries a credential, which no server's does",
            ),
            _ => None,
        };
        let words = match path {
            "OPEN refused" => Some("its broker refused an OPEN: a PUBACK of 0x87, Not authorized"),
            "OPEN failed by its link loss" | "lost its link as it opened" => {
                Some("the link of ada went down as it connected")
            }
            "stopped" | "stopped as its opening waits" => {
                Some("the participant ada stopped as it connected")
            }
            "PING taken by no subscriber" | "closed by its server" => {
                Some("the server closed the connection as it opened")
            }
            _ => cause,
        };
        let (kind, said, caused) = failure_of(&failed);

        assert_eq!(
            (kind, Some(said.as_str()), caused.as_deref()),
            ("connect", words, cause),
            "{path}"
        );

        // * its PING's refusal carries its broker's word beneath it
        if path == "PING refused" {
            let beneath = std::error::Error::source(&failed)
                .and_then(std::error::Error::source)
                .map(ToString::to_string);

            assert_eq!(
                beneath.as_deref(),
                Some("a PUBACK of 0x87, Not authorized"),
                "{path}"
            );
        }

        // * its stop called once its opening turn was asked, before that turn ran
        if path == "stopped as its opening waits" {
            assert_eq!(*locked(&read), Some(ReadyState::Connecting), "{path}");
        }

        idle(&participant).await;
        assert!(locked(&at_client.errors).is_empty(), "{path}");
        assert!(
            locked(&told).is_empty(),
            "its participant told nothing: {path}"
        );
        assert!(locked(&at_client.closes).is_empty(), "no close: {path}");
        assert_eq!(client.ready_state(), ReadyState::Closed, "{path}");
        // and its trace tells no report (debugging 13.6)
        assert!(locked(&traced).is_empty(), "no report traced: {path}");
        acceptor.stop().await;
        participant.stop().await;
    }
}

#[tokio::test]
async fn resets_an_accept_that_comes_once_its_connect_timed_out_and_tells_no_close() {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let broker = MemoryBroker::new(&MemoryBrokerOptions {
        clock: Some(Arc::clone(&shared)),
        ..MemoryBrokerOptions::default()
    })
    .expect("a broker");
    let (acceptor, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
    // * the RESET of its pair refused, as any parcel of no connection may be
    let holding = Arc::new(Calling {
        refuses_kinds: Mutex::new(vec![kinds::RESET]),
        ..Calling::of(adapter_of(&broker, "ada"))
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&holding);
    let participant = BrokerParticipant::new(
        adapter,
        &BrokerParticipantOptions {
            clock: Some(Arc::clone(&shared)),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let told = reporting(&participant);
    let traced = traced_of(&participant);
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let at_client = Arc::new(ClientTold::default());

    client.listen(Arc::new(AtClient(Arc::clone(&at_client))));

    let mut options = BrokerTransportClientConnectOptions::new("interop");

    options.timeout = Some(Duration::from_secs(1));

    let connecting = crate::testing::spawn(client.connect(&options));

    until(|| heard.parcels().len() == 1, "its OPEN").await;

    let opener = heard.parcels()[0].opener;

    // * its time out as its ACCEPT comes, its time first: the ACCEPT finds no connect, and the
    // participant answers it with a RESET of its pair (spec 15.18)
    until(
        || clock.dues().contains(&Duration::from_secs(1)),
        "its time armed",
    )
    .await;
    clock.advance(Duration::from_secs(1)).await;

    let failed = connecting
        .await
        .expect("joined")
        .expect_err("its connect failed");

    assert_eq!(failure_of(&failed).0, "timed out", "timed out");
    publish_to(&acceptor, (["bead", "i", "ada"], accept_of(opener))).await;
    until(|| locked(&told).len() == 1, "its RESET refused").await;
    idle(&participant).await;
    assert_eq!(
        locked(&holding.refused)
            .iter()
            .map(|parcel| (parcel.kind, parcel.opener, parcel.acceptor))
            .collect::<Vec<_>>(),
        [(kinds::RESET, opener, ACCEPTOR_HALF)],
        "a RESET of its pair"
    );
    // * its refusal reported by its participant, of no connection, as any parcel of none; its
    // client tells nothing (spec 15.1, 15.21)
    assert!(
        locked(&at_client.errors).is_empty(),
        "its client reported nothing"
    );
    assert_eq!(
        *locked(&told),
        ["its broker refused a RESET: a PUBACK of 0x87, Not authorized"],
        "its participant reported its refusal"
    );
    assert!(locked(&at_client.closes).is_empty(), "no close");
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    // and its trace tells that report alone, naming no connection (debugging 13.6)
    assert_eq!(
        *locked(&traced),
        [(
            "its broker refused a RESET: a PUBACK of 0x87, Not authorized".to_owned(),
            None
        )],
        "its report traced"
    );
    acceptor.stop().await;
    participant.stop().await;
}

#[tokio::test]
async fn keeps_open_a_connect_whose_signal_the_listener_of_its_first_message_cancels_and_tells_no_close()
 {
    let broker = broker();
    let (acceptor, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
    // * a RESET refused, so that one sent would be reported
    let holding = Arc::new(Calling {
        refuses_kinds: Mutex::new(vec![kinds::RESET]),
        ..Calling::of(adapter_of(&broker, "ada"))
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&holding);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let told = reporting(&participant);
    let traced = traced_of(&participant);
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let at_client = Arc::new(ClientTold::default());
    let signal = CancellationToken::new();

    // * its first message's listener cancels the connect that opened it
    client.listen(Arc::new(CancelsAtMessage(
        Arc::clone(&at_client),
        signal.clone(),
    )));

    let mut options = BrokerTransportClientConnectOptions::new("interop");

    options.signal = Some(signal.clone());

    let connecting = crate::testing::spawn(client.connect(&options));

    until(|| heard.parcels().len() == 1, "its OPEN").await;

    let opener = heard.parcels()[0].opener;
    let data = write_parcel(&Parcel {
        opener,
        acceptor: ACCEPTOR_HALF,
        sequence: 2,
        carried: Some(Bytes::from_static(&[0xA1, 0x16, 0x00, 0x02, 0, 0, 0, 1])),
        ..Parcel::of(kinds::DATA)
    })
    .expect("written");

    // * its ACCEPT, and a DATA behind it, heard before its connect returns
    tokio::join!(
        publish_to(&acceptor, (["bead", "i", "ada"], accept_of(opener))),
        publish_to(&acceptor, (["bead", "i", "ada"], data.to_vec()))
    );
    connecting.await.expect("joined").expect("connected");
    until(
        || locked(&at_client.messages).len() == 1 && signal.is_cancelled(),
        "its first message heard, its signal cancelled",
    )
    .await;
    // * the watch of its signal runs, then each turn it would post
    crate::testing::yield_now().await;
    idle(&participant).await;

    // * its connect opened stays open: its signal ended at its return (spec 15.15)
    assert_eq!(
        (
            client.ready_state(),
            locked(&at_client.messages).len(),
            locked(&at_client.closes).clone(),
            locked(&at_client.errors).clone(),
            locked(&told).clone(),
            locked(&traced).len(),
            locked(&holding.refused).len(),
        ),
        (
            ReadyState::Open,
            1,
            Vec::new(),
            Vec::new(),
            Vec::new(),
            0,
            0
        ),
        "open, its message told, nothing else"
    );
    // and its peer hears no RESET
    assert_eq!(
        heard
            .parcels()
            .iter()
            .map(|parcel| parcel.kind)
            .collect::<Vec<_>>(),
        [kinds::OPEN, kinds::PING],
        "its OPEN and its third leg alone"
    );
    acceptor.stop().await;
    participant.stop().await;
}

#[tokio::test]
async fn reports_a_close_its_broker_refuses_once_its_server_let_its_connection_go_with_its_handle()
{
    const OPENER: u64 = 0xB000_0000_0000_0001;

    let broker = broker();
    let holding = Arc::new(Calling::of(adapter_of(&broker, "server")));
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&holding);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let (peer, heard) = peer_of(&broker, ("peer", &[])).await;
    let told = Arc::new(ServerTold::default());
    let traced: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
    let tracing = Arc::clone(&traced);

    participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
        if event.event == "report" {
            locked(&tracing).push((
                event.report.clone().unwrap_or_default(),
                event
                    .connection_handle
                    .as_deref()
                    .unwrap_or_default()
                    .to_owned(),
            ));
        }
    }));
    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");

    let open = write_parcel(&Parcel {
        opener: OPENER,
        sequence: 1,
        id: Some("peer".to_owned()),
        incarnation: Some(0xC0),
        bound: Some(65_536),
        ..Parcel::of(kinds::OPEN)
    })
    .expect("written");

    publish_to(&peer, (["bead", "s", "interop"], open.to_vec())).await;
    until(|| heard.parcels().len() == 1, "its ACCEPT").await;

    let ping = write_parcel(&Parcel {
        opener: OPENER,
        acceptor: heard.parcels()[0].acceptor,
        sequence: 2,
        ..Parcel::of(kinds::PING)
    })
    .expect("written");

    publish_to(&peer, (["bead", "i", "server"], ping.to_vec())).await;
    until(|| locked(&told.opened).len() == 1, "its connection open").await;

    // * its CLOSE held as its server lets the connection go, then refused: reported with its handle
    let handle = Arc::clone(&locked(&told.opened)[0]);

    *locked(&holding.holds_close) = Some(OPENER);
    assert!(server.close(&handle).await, "closed");
    until(|| holding.closing() == 1, "its CLOSE held").await;
    assert!(
        holding.settle_close(Err(BrokerError::failed("a PUBACK of 0x87, Not authorized"))),
        "refused"
    );
    // ! its trace follows its server's report in the same turn: both awaited, or the trace is read
    // before that turn ends
    until(
        || !locked(&told.errors).is_empty() && !locked(&traced).is_empty(),
        "its refusal reported and traced",
    )
    .await;
    assert_eq!(
        *locked(&told.errors),
        [(
            "its broker refused a CLOSE: a PUBACK of 0x87, Not authorized".to_owned(),
            Some(Arc::from("type=BROKER;participant=peer;ordinal=1"))
        )],
        "reported with its handle"
    );
    // and its trace tells the same report, of the same connection (debugging 13.6)
    assert_eq!(
        *locked(&traced),
        [(
            "its broker refused a CLOSE: a PUBACK of 0x87, Not authorized".to_owned(),
            "type=BROKER;participant=peer;ordinal=1".to_owned()
        )],
        "traced"
    );
    server.stop().await.expect("stopped");
    participant.stop().await;
    peer.stop().await;
}

#[tokio::test]
async fn reports_a_reset_of_no_connection_its_broker_refuses_on_its_participant_and_on_its_server_with_no_handle_and_nothing_of_one_no_subscriber_takes()
 {
    let broker = broker();
    // * the RESET to ada refused, the one to bob taken by no subscriber
    let scripted = Arc::new(Calling {
        scripts_inboxes: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&scripted);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let reported = reporting(&participant);
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let (peer, _) = peer_of(&broker, ("peer", &[])).await;
    let told = Arc::new(ServerTold::default());
    let inboxes = || {
        scripted
            .calls()
            .into_iter()
            .filter_map(|call| call.strip_prefix("publish bead/i/").map(str::to_owned))
            .collect::<Vec<_>>()
    };

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");

    // * an ACCEPT of a connect it never made, answered by a RESET to the inbox it names (spec 15.18)
    for (opener, id) in [
        (0xB000_0000_0000_0001_u64, "ada"),
        (0xB000_0000_0000_0002, "bob"),
    ] {
        let accept = write_parcel(&Parcel {
            opener,
            acceptor: ACCEPTOR_HALF,
            sequence: 1,
            id: Some(id.to_owned()),
            incarnation: Some(0xC0),
            bound: Some(65_536),
            ..Parcel::of(kinds::ACCEPT)
        })
        .expect("written");

        publish_to(&peer, (["bead", "i", "server"], accept.to_vec())).await;
    }

    until(
        || {
            inboxes().len() == 2
                && !locked(&reported).is_empty()
                && !locked(&told.errors).is_empty()
        },
        "both RESETs published, the refused one reported",
    )
    .await;
    settle().await;
    assert_eq!(inboxes(), ["ada", "bob"], "both published");
    assert_eq!(
        *locked(&reported),
        ["its broker refused a RESET: a PUBACK of 0x87, Not authorized"],
        "the refused one alone, reported by its participant"
    );
    assert_eq!(
        *locked(&told.errors),
        [(
            "its broker refused a RESET: a PUBACK of 0x87, Not authorized".to_owned(),
            None
        )],
        "and by its server, with no handle"
    );
    server.stop().await.expect("stopped");
    participant.stop().await;
    peer.stop().await;
}

#[tokio::test]
async fn keeps_a_connection_whose_parts_come_at_their_rate_past_the_grace_and_hands_their_envelope_on_whole()
 {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let broker = MemoryBroker::new(&MemoryBrokerOptions {
        clock: Some(Arc::clone(&shared)),
        ..MemoryBrokerOptions::default()
    })
    .expect("a broker");
    let participant = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions {
            clock: Some(Arc::clone(&shared)),
            ..BrokerParticipantOptions::default()
        },
    );
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let told = Arc::new(ClientTold::default());

    client.listen(Arc::new(AtClient(Arc::clone(&told))));

    let (acceptor, _, opener) = accepted_of((&broker, &client), 65_536).await;
    let part_of = |(sequence, length, is_last): (u64, usize, bool)| {
        write_parcel(&Parcel {
            flags: Some(if is_last { 0 } else { flags::MORE }),
            opener,
            acceptor: ACCEPTOR_HALF,
            sequence,
            carried: Some(Bytes::from(vec![0; length])),
            ..Parcel::of(kinds::DATA)
        })
        .expect("written")
        .to_vec()
    };
    let inbox = ["bead", "i", "ada"];

    // * 2,600 bytes by the grace's end, owed by 10,833 ms at 240 bytes a second: not late, held on
    publish_to(&acceptor, (inbox, part_of((2, 1_300, false)))).await;
    clock.settle().await;
    assert_eq!(clock.dues(), [Duration::from_secs(5)], "its grace armed");
    clock.advance(Duration::from_secs(4)).await;
    publish_to(&acceptor, (inbox, part_of((3, 1_300, false)))).await;
    clock.settle().await;
    assert_eq!(
        participant.gauges().counts.get("partsBytes"),
        Some(&2_600),
        "its second part held"
    );
    clock.advance(Duration::from_secs(1)).await;
    assert_eq!(
        clock.dues(),
        [Duration::from_millis(5_833)],
        "armed again at what its parts owe"
    );
    publish_to(&acceptor, (inbox, part_of((4, 1, true)))).await;
    clock.settle().await;
    assert_eq!(
        locked(&told.messages)
            .iter()
            .map(|message| message.data.len())
            .collect::<Vec<_>>(),
        [2_601],
        "its envelope told whole"
    );
    assert!(locked(&told.closes).is_empty(), "nothing closed");
    assert_eq!(client.ready_state(), ReadyState::Open, "open");
    participant.stop().await;
}

#[tokio::test]
async fn reports_its_link_given_up_on_once_its_reconnection_s_attempts_run_out() {
    let broker = broker();
    let adapter = adapter_of(&broker, "ada");
    let participant = participant_of(
        &adapter,
        &BrokerParticipantOptions {
            reconnect: Some(TransportClientReconnectOptions {
                maximum_attempts: Some(2),
                ..immediately()
            }),
            ..BrokerParticipantOptions::default()
        },
    );
    let reported = reporting(&participant);

    participant.start().await.expect("started");
    adapter.lose();

    // * its broker holds its id's link of another start already: each attempt is refused
    adapter
        .start(BrokerStart::default())
        .await
        .expect("started");
    until(|| !locked(&reported).is_empty(), "given up on").await;
    assert_eq!(
        *locked(&reported),
        ["the link of ada went down, and 2 attempts did not bring it back"],
        "reported"
    );
    assert!(!participant.is_linked(), "down");
    participant.stop().await;
}

#[tokio::test]
async fn reports_its_reconnection_ended_once_its_signal_is_aborted() {
    let broker = broker();
    let adapter = adapter_of(&broker, "ada");
    let cancelling = CancellationToken::new();
    let participant = participant_of(
        &adapter,
        &BrokerParticipantOptions {
            reconnect: Some(TransportClientReconnectOptions {
                delay: Some(TransportClientReconnectDelay::Resolver(Arc::new(
                    |_previous, _attempt| Duration::from_secs(60),
                ))),
                signal: Some(cancelling.clone()),
                ..TransportClientReconnectOptions::default()
            }),
            ..BrokerParticipantOptions::default()
        },
    );
    let reported = reporting(&participant);

    participant.start().await.expect("started");
    adapter.lose();

    // * each attempt is refused, and the wait before the next one is cut short
    adapter
        .start(BrokerStart::default())
        .await
        .expect("started");
    settle().await;
    cancelling.cancel();
    until(|| !locked(&reported).is_empty(), "its reconnection ended").await;
    assert_eq!(
        *locked(&reported),
        ["the link of ada went down, and its reconnection ended: the reconnection was cancelled"],
        "reported"
    );
    assert!(!participant.is_linked(), "down");
    participant.stop().await;
}

// spec 1.4, 15.21
#[tokio::test]
async fn refuses_a_fixed_reconnection_delay_out_of_bounds_as_it_is_built_and_ends_its_reconnection_reported_on_a_function_s_answer_out_of_bounds()
 {
    let broker = broker();
    let adapter = adapter_of(&broker, "ada");

    // * a fixed delay held as it is built, whether or not it reconnects
    for (delay, reconnects, reason) in [
        (
            Duration::from_micros(500),
            None,
            DurationRefusal::UnderTheFloor,
        ),
        (
            Duration::from_millis(2_147_483_648),
            Some(true),
            DurationRefusal::PastTheCeiling,
        ),
        (NEVER, Some(false), DurationRefusal::NeverRefused),
    ] {
        let refused = BrokerParticipant::new(
            Arc::new(adapter.clone()),
            &BrokerParticipantOptions {
                reconnect: Some(TransportClientReconnectOptions {
                    delay: Some(TransportClientReconnectDelay::Fixed(delay)),
                    ..TransportClientReconnectOptions::default()
                }),
                reconnects,
                ..BrokerParticipantOptions::default()
            },
        )
        .err();

        assert_eq!(
            refused.and_then(|refused| refused.reason()),
            Some(Refusal::Duration(reason)),
            "{delay:?} refused as it is built"
        );
    }

    // a function's answer held at each attempt: out of bounds, its reconnection ends, reported,
    // its refusal the report's source
    let participant = participant_of(
        &adapter,
        &BrokerParticipantOptions {
            reconnect: Some(TransportClientReconnectOptions {
                delay: Some(TransportClientReconnectDelay::Resolver(Arc::new(
                    |_previous, _attempt| NEVER,
                ))),
                ..TransportClientReconnectOptions::default()
            }),
            ..BrokerParticipantOptions::default()
        },
    );
    let reported = hearing(&participant);

    participant.start().await.expect("started");
    lost_and_held(&adapter).await;
    until(|| !locked(&reported).is_empty(), "its reconnection ended").await;
    settle().await;

    let reports = locked(&reported).clone();

    assert_eq!(
        reports.iter().map(ToString::to_string).collect::<Vec<_>>(),
        [
            "the link of ada went down, and its reconnection ended: a delay is 0 for at once, or a duration of whole milliseconds from 1 to 2147483647, not Duration::MAX"
        ],
        "reported once"
    );
    assert_eq!(
        reports
            .first()
            .and_then(misuse_of)
            .and_then(|misuse| misuse.reason()),
        Some(Refusal::Duration(DurationRefusal::NeverRefused)),
        "its refusal the report's source, by its code"
    );
    assert!(!participant.is_linked(), "down");
    participant.stop().await;
}

// spec 15.21
#[tokio::test]
async fn reconnects_without_end_when_given_a_delay_alone() {
    let broker = broker();
    let adapter = adapter_of(&broker, "ada");
    let (participant, recording) = calling_of(
        &adapter,
        &TransportClientReconnectOptions {
            delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_millis(
                1,
            ))),
            ..TransportClientReconnectOptions::default()
        },
    );
    let reported = reporting(&participant);

    participant.start().await.expect("started");
    lost_and_held(&adapter).await;

    // * past the 5 attempts a transport client's reconnection makes when it names none
    until(|| starts_of(&recording) > 8, "its attempts past five").await;
    assert!(locked(&reported).is_empty(), "nothing reported");
    assert!(!participant.is_linked(), "down");

    // its broker lets it through: linked again, by its own reconnection
    adapter.stop().await;
    until(|| participant.is_linked(), "linked again").await;
    assert!(locked(&reported).is_empty(), "nothing reported");
    participant.stop().await;
}

#[tokio::test]
async fn ends_its_reconnection_by_the_first_to_come_of_its_signal_and_its_stop_the_stop_its_cause_only_where_it_came_first()
 {
    for is_stop_first in [true, false] {
        let clock: SharedClock = SteppingClock::new(SystemTime::UNIX_EPOCH);
        let broker = broker();
        let adapter = adapter_of(&broker, "ada");
        let recording = Arc::new(Calling::of(adapter.clone()));
        let tapped: Arc<Mutex<Vec<Duration>>> = Arc::default();
        let tapping = Arc::clone(&tapped);
        let signal = CancellationToken::new();
        let participant = BrokerParticipant::new(
            Arc::<Calling>::clone(&recording),
            &BrokerParticipantOptions {
                clock: Some(clock),
                reconnect: Some(TransportClientReconnectOptions {
                    delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_secs(
                        10,
                    ))),
                    signal: Some(signal.clone()),
                    tap: Some(Arc::new(move |delay, _attempt| {
                        locked(&tapping).push(delay);
                    })),
                    ..TransportClientReconnectOptions::default()
                }),
                ..BrokerParticipantOptions::default()
            },
        )
        .expect("a participant");
        let reported = hearing(&participant);

        participant.start().await.expect("started");
        lost_and_held(&adapter).await;
        until(|| locked(&tapped).len() == 1, "its first wait told").await;

        let stopping = if is_stop_first {
            let stopping = participant.stop();

            signal.cancel();
            stopping
        } else {
            signal.cancel();
            participant.stop()
        };

        stopping.await;
        idle(&participant).await;
        let reports = locked(&reported);
        assert_eq!(
            reports.iter().map(ToString::to_string).collect::<Vec<_>>(),
            [
                "the link of ada went down, and its reconnection ended: the reconnection was cancelled"
            ]
        );
        let sources = sources_of(&reports[0]);
        drop(reports);
        assert_eq!(sources[0], "the reconnection was cancelled");
        assert_eq!(
            sources.get(1).map(String::as_str),
            is_stop_first.then_some("the participant ada stopped")
        );
        assert_eq!(*locked(&tapped), [Duration::from_secs(10)]);
    }
}

// spec 15.21
#[tokio::test]
async fn ends_its_reconnection_at_once_as_it_is_stopped_in_a_wait_or_in_an_attempt_told_so_the_stop_its_cause()
 {
    // in a wait: on the test's clock, a delay of 10 s never advanced, its first attempt refused
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let broker = broker();
    let adapter = adapter_of(&broker, "ada");
    let recording = Arc::new(Calling::of(adapter.clone()));
    let tapped: Arc<Mutex<Vec<Duration>>> = Arc::default();
    let tapping = Arc::clone(&tapped);
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&recording),
        &BrokerParticipantOptions {
            clock: Some(Arc::clone(&shared)),
            reconnect: Some(TransportClientReconnectOptions {
                delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_secs(
                    10,
                ))),
                tap: Some(Arc::new(move |delay, _attempt| {
                    locked(&tapping).push(delay);
                })),
                ..TransportClientReconnectOptions::default()
            }),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let reported = hearing(&participant);

    participant.start().await.expect("started");
    lost_and_held(&adapter).await;
    until(|| locked(&tapped).len() == 1, "its first wait told").await;

    let before = shared.monotonic();

    // * its stop ends its link, the test's own among it: its broker would let it through now
    participant.stop().await;
    until(|| !locked(&reported).is_empty(), "its reconnection ended").await;
    settle().await;

    // * ended at once, told once, the stop its cause, which a walk from its report reaches once
    let reports = locked(&reported).clone();

    assert_eq!(
        reports.iter().map(ToString::to_string).collect::<Vec<_>>(),
        ["the link of ada went down, and its reconnection ended: the reconnection was cancelled"],
        "told so, once"
    );
    assert_eq!(
        reports.first().map(sources_of),
        Some(vec![
            "the reconnection was cancelled".to_owned(),
            "the participant ada stopped".to_owned()
        ]),
        "the stop its cause"
    );
    assert_eq!(shared.monotonic(), before, "the clock not moved");
    assert_eq!(
        *locked(&tapped),
        [Duration::from_secs(10)],
        "no wait told after its stop"
    );
    assert_eq!(starts_of(&recording), 2, "no attempt after its stop");
    assert!(
        !participant.is_linked() && !adapter.is_linked(),
        "linked no more"
    );

    // in an attempt: its attempt's start held, then its stop
    let bob = adapter_of(&broker, "bob");
    let holding = Arc::new(Calling {
        holds: Some(1),
        ..Calling::of(bob.clone())
    });
    let tapped: Arc<Mutex<Vec<Duration>>> = Arc::default();
    let tapping = Arc::clone(&tapped);
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&holding),
        &BrokerParticipantOptions {
            clock: Some(Arc::clone(&shared)),
            reconnect: Some(TransportClientReconnectOptions {
                delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_secs(
                    10,
                ))),
                tap: Some(Arc::new(move |delay, _attempt| {
                    locked(&tapping).push(delay);
                })),
                ..TransportClientReconnectOptions::default()
            }),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let reported = hearing(&participant);

    participant.start().await.expect("started");
    bob.lose();
    until(|| holding.holding() == 1, "its attempt's start held").await;

    let stopping = crate::testing::spawn(participant.stop());

    settle().await;
    assert!(holding.release(), "released");
    stopping.await.expect("joined");
    until(|| !locked(&reported).is_empty(), "its reconnection ended").await;
    settle().await;

    // * its attempt fails, and its reconnection ends at once, no wait told after it, the stop its
    // cause
    let reports = locked(&reported).clone();

    assert_eq!(
        reports.iter().map(ToString::to_string).collect::<Vec<_>>(),
        ["the link of bob went down, and its reconnection ended: the reconnection was cancelled"],
        "told so, once"
    );
    assert_eq!(
        reports.first().map(sources_of),
        Some(vec![
            "the reconnection was cancelled".to_owned(),
            "the participant bob stopped".to_owned()
        ]),
        "the stop its cause"
    );
    assert!(locked(&tapped).is_empty(), "no wait told");
    assert_eq!(shared.monotonic(), before, "the clock not moved");
    assert!(
        !participant.is_linked() && !bob.is_linked(),
        "linked no more"
    );
}

// spec 15.21
#[tokio::test]
async fn ends_its_reconnection_before_any_attempt_once_its_signal_is_aborted() {
    let broker = broker();
    let adapter = adapter_of(&broker, "ada");
    let cancelling = CancellationToken::new();
    let (participant, recording) = calling_of(
        &adapter,
        &TransportClientReconnectOptions {
            signal: Some(cancelling.clone()),
            ..immediately()
        },
    );
    let reported = reporting(&participant);

    participant.start().await.expect("started");

    // * aborted before its link goes down, its broker letting it through
    cancelling.cancel();
    adapter.lose();
    until(|| !locked(&reported).is_empty(), "its reconnection ended").await;
    settle().await;
    assert_eq!(
        *locked(&reported),
        ["the link of ada went down, and its reconnection ended: the reconnection was cancelled"],
        "reported once"
    );
    assert_eq!(starts_of(&recording), 1, "no attempt, its start alone");
    assert!(!participant.is_linked(), "down");
    participant.stop().await;
}

// spec 15.21
#[tokio::test]
async fn links_anew_at_its_next_start_once_its_reconnection_ended() {
    let broker = broker();
    let adapter = adapter_of(&broker, "ada");
    let participant = participant_of(
        &adapter,
        &BrokerParticipantOptions {
            reconnect: Some(TransportClientReconnectOptions {
                maximum_attempts: Some(2),
                ..immediately()
            }),
            ..BrokerParticipantOptions::default()
        },
    );
    let reported = reporting(&participant);

    participant.start().await.expect("started");

    let former = participant.incarnation();

    lost_and_held(&adapter).await;
    until(|| !locked(&reported).is_empty(), "given up on").await;
    assert_eq!(
        *locked(&reported),
        ["the link of ada went down, and 2 attempts did not bring it back"],
        "reported"
    );

    // its broker lets it through: it stays down until it is started
    adapter.stop().await;
    settle().await;
    assert!(!participant.is_linked(), "down");

    // * its next start links it anew, another incarnation, not the first start's outcome
    participant.start().await.expect("started");
    assert!(participant.is_linked(), "linked anew");
    assert!(adapter.is_linked(), "its link up at its broker");
    assert_ne!(former, participant.incarnation(), "another incarnation");
    participant.stop().await;
}

// spec 15.21
#[tokio::test]
async fn reports_its_reconnection_ended_when_its_delay_function_or_its_tap_throws() {
    let broker = broker();
    let ada = adapter_of(&broker, "ada");
    let bob = adapter_of(&broker, "bob");
    let throwing = participant_of(
        &ada,
        &BrokerParticipantOptions {
            reconnect: Some(TransportClientReconnectOptions {
                delay: Some(TransportClientReconnectDelay::Resolver(Arc::new(
                    |_previous, _attempt| panic!("its delay broke"),
                ))),
                ..TransportClientReconnectOptions::default()
            }),
            ..BrokerParticipantOptions::default()
        },
    );
    let tapping = participant_of(
        &bob,
        &BrokerParticipantOptions {
            reconnect: Some(TransportClientReconnectOptions {
                tap: Some(Arc::new(|_delay, _attempt| panic!("its tap broke"))),
                ..immediately()
            }),
            ..BrokerParticipantOptions::default()
        },
    );
    let reported = [hearing(&throwing), hearing(&tapping)];

    throwing.start().await.expect("started");
    tapping.start().await.expect("started");
    lost_and_held(&ada).await;
    lost_and_held(&bob).await;
    until(
        || reported.iter().all(|reported| !locked(reported).is_empty()),
        "each reconnection ended",
    )
    .await;
    settle().await;

    let reports: Vec<Vec<RouterError>> = reported
        .iter()
        .map(|reported| locked(reported).clone())
        .collect();

    // * each told once, in the other sides' words, what it panicked with its source
    assert_eq!(
        reports
            .iter()
            .map(|reports| reports.iter().map(ToString::to_string).collect::<Vec<_>>())
            .collect::<Vec<_>>(),
        [
            ["the link of ada went down, and its reconnection ended: its delay broke"],
            ["the link of bob went down, and its reconnection ended: its tap broke"]
        ],
        "each reported once"
    );
    assert!(
        reports
            .iter()
            .flatten()
            .all(|report| misuse_of(report).is_some()),
        "what ended it, its source"
    );
    assert!(!throwing.is_linked() && !tapping.is_linked(), "each down");
    throwing.stop().await;
    tapping.stop().await;
}

// spec 1.4
#[tokio::test]
async fn takes_a_turn_of_its_platform_between_two_attempts_at_a_delay_of_0_over_an_adapter_that_refuses_its_start_at_once()
 {
    let broker = broker();
    let inner = adapter_of(&broker, "ada");
    let refusing = Arc::new(Calling {
        starts: Some(1),
        ..Calling::of(inner.clone())
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&refusing);
    // the starts asked of its broker as a task queued at its first wait ran
    let ran_at: Arc<Mutex<Option<usize>>> = Arc::default();
    let queuing = (Arc::clone(&refusing), Arc::clone(&ran_at));
    let participant = BrokerParticipant::new(
        adapter,
        &BrokerParticipantOptions {
            reconnect: Some(TransportClientReconnectOptions {
                maximum_attempts: Some(3),
                tap: Some(Arc::new(move |_delay, attempt| {
                    // * a task queued on its runtime as its first wait is told
                    if attempt == 1 {
                        let (refusing, ran_at) = (Arc::clone(&queuing.0), Arc::clone(&queuing.1));

                        drop(crate::testing::spawn(async move {
                            *locked(&ran_at) = Some(starts_of(&refusing));
                        }));
                    }
                })),
                ..immediately()
            }),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let reported = reporting(&participant);

    participant.start().await.expect("started");
    inner.lose();
    until(|| !locked(&reported).is_empty(), "its attempts spent").await;
    assert_eq!(
        *locked(&ran_at),
        Some(2),
        "that task runs before its second attempt"
    );
    assert_eq!(
        *locked(&reported),
        ["the link of ada went down, and 3 attempts did not bring it back"],
        "reported"
    );
    participant.stop().await;
}

// spec 15.21
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fails_a_link_its_stop_meets_as_it_connects_at_its_start_or_as_it_links_anew_and_stops_its_adapter_once_that_start_settles_nothing_left_subscribed()
 {
    let broker = broker();
    let (peer, _heard) = peer_of(&broker, ("peer", &[])).await;

    // at its start: held, then two stops, neither settled while it runs
    let ada = adapter_of(&broker, "ada");
    let holding = Arc::new(Calling {
        holds: Some(0),
        ..Calling::of(ada.clone())
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&holding);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let links = linking(&participant);
    let starting = crate::testing::spawn(participant.start());

    until(|| holding.holding() == 1, "its start held").await;

    let stops = [
        crate::testing::spawn(participant.stop()),
        crate::testing::spawn(participant.stop()),
    ];

    settle().await;
    assert!(
        stops.iter().all(|stop| !stop.is_finished()),
        "neither stop settled"
    );
    assert_eq!(holding.calls(), ["start"], "its adapter not stopped yet");
    assert!(holding.release(), "released");

    for stop in stops {
        stop.await.expect("joined");
    }

    // * its start fails, stopped as it started, and its adapter stops once that start settled
    assert_eq!(
        starting
            .await
            .expect("joined")
            .expect_err("failed")
            .to_string(),
        "the participant ada stopped as it started",
        "its start fails"
    );
    assert_eq!(
        holding.calls(),
        ["start", "stop"],
        "its inbox never subscribed, its adapter stopped once"
    );
    assert!(
        !participant.is_linked() && !ada.is_linked(),
        "neither linked"
    );
    assert_eq!(*locked(&links), ["stopped"], "its stop alone told");
    assert_eq!(
        publish_to(&peer, (["bead", "i", "ada"], vec![0xB1])).await,
        BrokerPublished::NoSubscriber,
        "nothing subscribed"
    );

    // * with no turn between them, on a runtime of two threads: its start may link whole before its
    // stop is marked, so its outcome is not pinned, but nothing outlives its stop
    for _ in 0..100 {
        let fresh = super::broker();
        let (peer, _heard) = peer_of(&fresh, ("peer", &[])).await;
        let cy = adapter_of(&fresh, "cy");
        let participant = participant_of(&cy, &BrokerParticipantOptions::default());
        let links = linking(&participant);
        let starting = participant.start();
        let stopping = participant.stop();

        stopping.await;
        starting.await.ok();

        let links = locked(&links).clone();

        assert!(
            !participant.is_linked() && !cy.is_linked(),
            "neither linked"
        );
        assert_eq!(
            publish_to(&peer, (["bead", "i", "cy"], vec![0xB1])).await,
            BrokerPublished::NoSubscriber,
            "nothing subscribed"
        );
        assert_eq!(
            links
                .iter()
                .skip_while(|state| **state != "stopped")
                .count(),
            1,
            "its stop told, none after it: {links:?}"
        );
    }

    // as it links anew, at a delay of 0 with a tap: its attempt's start held, then its stop
    let bob = adapter_of(&broker, "bob");
    let holding = Arc::new(Calling {
        holds: Some(1),
        ..Calling::of(bob.clone())
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&holding);
    let tapped: Arc<Mutex<Vec<Duration>>> = Arc::default();
    let tapping = Arc::clone(&tapped);
    let participant = BrokerParticipant::new(
        adapter,
        &BrokerParticipantOptions {
            reconnect: Some(TransportClientReconnectOptions {
                tap: Some(Arc::new(move |delay, _attempt| {
                    locked(&tapping).push(delay);
                })),
                ..immediately()
            }),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let reported = reporting(&participant);

    participant.start().await.expect("started");
    bob.lose();
    until(|| holding.holding() == 1, "its attempt's start held").await;

    let stopping = crate::testing::spawn(participant.stop());

    settle().await;
    assert!(!stopping.is_finished(), "its stop not settled");
    assert_eq!(
        holding.calls(),
        ["start", "subscribe bead/i/bob", "start"],
        "its adapter not stopped yet"
    );
    assert!(holding.release(), "released");
    stopping.await.expect("joined");
    until(|| !locked(&reported).is_empty(), "its reconnection ended").await;
    settle().await;

    // * its attempt fails, and its reconnection ends at once, no wait told after it
    assert_eq!(
        *locked(&reported),
        ["the link of bob went down, and its reconnection ended: the reconnection was cancelled"],
        "told so, once"
    );
    assert!(locked(&tapped).is_empty(), "no wait told");
    assert_eq!(
        holding.calls(),
        ["start", "subscribe bead/i/bob", "start", "stop"],
        "its inbox not subscribed anew, its adapter stopped once"
    );
    assert!(
        !participant.is_linked() && !bob.is_linked(),
        "neither linked"
    );
    assert_eq!(
        publish_to(&peer, (["bead", "i", "bob"], vec![0xB1])).await,
        BrokerPublished::NoSubscriber,
        "nothing subscribed"
    );
}

#[tokio::test]
async fn serves_its_names_again_once_its_link_connects_anew_its_former_peers_reset() {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let first = pair.connect().await;
    let former = pair.server_participant.incarnation();

    pair.server_adapter.lose();

    // * its connection closed, unclean; its name held again, by another incarnation
    until(
        || {
            first.ready_state() == ReadyState::Closed
                && pair.server_participant.is_linked()
                && pair
                    .server
                    .gauges()
                    .and_then(|gauges| gauges.counts.get("names").copied())
                    == Some(1)
        },
        "its connection closed, and its name held again",
    )
    .await;
    assert_ne!(
        former,
        pair.server_participant.incarnation(),
        "another incarnation"
    );

    let _second = pair.connect().await;

    assert_eq!(
        pair.server
            .clients()
            .into_iter()
            .map(|client| client.connection_handle.to_string())
            .collect::<Vec<_>>(),
        ["type=BROKER;participant=client;ordinal=2"],
        "served anew"
    );
    pair.stop().await;
}

#[tokio::test]
async fn reports_what_reaches_a_name_but_a_parcel_and_an_open_that_does_not_read_and_drops_in_silence_any_other_parcel_there_a_parcel_at_its_inbox_that_names_no_connection_and_anything_but_a_gone_at_a_departure()
 {
    const HALF: u64 = 0xA100_0000_0000_0001;
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair.connect().await;
    let (tester, heard) = peer_of(&pair.broker, ("tester", &[])).await;
    let reported = reporting(&pair.server_participant);

    // an OPEN of a layout to come whose id runs past its bytes, and one whose kept byte is not 0
    let mut cut = encode_parcel(&Parcel {
        layout: 0xB2,
        opener: HALF,
        sequence: 1,
        id: Some("tester".to_owned()),
        bound: Some(65_536),
        ..Parcel::of(kinds::OPEN)
    })
    .expect("encoded");

    cut.truncate(31);

    let mut kept = write_parcel(&Parcel {
        opener: HALF,
        sequence: 1,
        id: Some("tester".to_owned()),
        incarnation: Some(0xC0),
        bound: Some(65_536),
        ..Parcel::of(kinds::OPEN)
    })
    .expect("written")
    .to_vec();
    let ping = write_parcel(&Parcel {
        opener: HALF,
        acceptor: HALF,
        sequence: 2,
        ..Parcel::of(kinds::PING)
    })
    .expect("written")
    .to_vec();
    let mut unread = ping.clone();

    for bytes in [&mut kept, &mut unread] {
        if let Some(byte) = bytes.get_mut(3) {
            *byte = 1;
        }
    }

    for payload in [vec![0xB1], cut, kept, ping.clone(), unread.clone()] {
        publish_to(&tester, (["bead", "s", "interop"], payload)).await;
    }

    // at its inbox, an ACCEPT of a layout to come and a parcel that does not read, naming no pair
    for payload in [
        encode_parcel(&Parcel {
            layout: 0xB2,
            opener: HALF,
            acceptor: HALF,
            sequence: 1,
            ..Parcel::of(kinds::ACCEPT)
        })
        .expect("encoded"),
        unread,
    ] {
        publish_to(&tester, (["bead", "i", "server"], payload)).await;
    }

    // at a departure it subscribes, no parcel and a parcel but a GONE
    for payload in [vec![0xB1], ping] {
        publish_to(&tester, (["bead", "d", "client"], payload)).await;
    }

    let reports = [
        "a message to the name interop is no parcel: 1 byte, under a parcel's 28",
        "an OPEN to the name interop does not read, dropped: an OPEN whose id runs past its bytes",
        "an OPEN to the name interop does not read, dropped: a kept byte that is not 0",
    ];

    until(|| locked(&reported).len() == 3, "each reported").await;
    settle().await;

    // * each reported by its participant, and by its server transport with no handle
    assert_eq!(*locked(&reported), reports, "reported by its participant");
    assert_eq!(
        *locked(&pair.told.errors),
        reports.map(|report| (report.to_owned(), None)),
        "and by its server transport, with no handle"
    );
    assert_eq!(
        (
            heard.parcels().len(),
            client.ready_state(),
            pair.server.clients().len()
        ),
        (0, ReadyState::Open, 1),
        "nothing else"
    );
    pair.stop().await;
}

// spec 15.22
#[tokio::test]
async fn gives_every_part_of_an_authentication_the_life_of_a_credential_and_none_to_a_call_that_carries_none()
 {
    for (size, parts) in [(100, 1), (1_800, 2), (9_000, 13)] {
        let broker = MemoryBroker::new(&MemoryBrokerOptions {
            maximum_message_bytes: Some(1_024),
            ..MemoryBrokerOptions::default()
        })
        .expect("a broker");
        let recording = Arc::new(Calling::of(adapter_of(&broker, "client")));
        let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&recording);
        let start = crate::testing::instants::new_year();
        let clock: SharedClock = SteppingClock::new(start);
        let options = BrokerParticipantOptions {
            clock: Some(clock),
            heartbeat: Some(Duration::from_secs(30)),
            ..BrokerParticipantOptions::default()
        };
        let participant = BrokerParticipant::new(adapter, &options).expect("the participant");
        let serving = BrokerParticipant::new(Arc::new(adapter_of(&broker, "server")), &options)
            .expect("the serving participant");
        let transport = serving
            .server(&BrokerTransportServerOptions::new(["interop"]))
            .expect("the transport");
        let limits = RouterLimitsOptions {
            chunk_bytes: Some(2_048),
            ..RouterLimitsOptions::default()
        };
        let verified = Arc::new(AtomicUsize::new(0));
        let verifying = Arc::clone(&verified);
        let end = crate::runtime::clock::milliseconds_since_epoch(start) / 1000 + 600;
        let credentials = Credentials {
            audiences: vec!["api".to_owned()],
            verify_access_token: Some(AccessTokenVerifier::new(move |request, _| {
                let token = request.token;
                verifying.store(token.len(), Ordering::Relaxed);

                async move {
                    Ok(Some(serde_json::json!({
                        "aud": "api", "exp": end, "iss": "https://issuer.example", "sub": "ada"
                    })))
                }
            })),
            ..Credentials::default()
        };
        let server = Server::new(
            Arc::new(transport.clone()),
            &ServerOptions {
                credentials: Some(credentials),
                limits: Some(limits.clone()),
                ..ServerOptions::default()
            },
        )
        .expect("the server");
        let procedure = crate::testing::pair::echo();
        server
            .services()
            .get_request_resolver(
                &procedure,
                RequestResolverDependencies::new(TextCodec, TextCodec),
            )
            .expect("the resolver")
            .on(Arc::new(|request, response| {
                response.answer(request.payload)
            }))
            .expect("the procedure");
        transport.start().await.expect("started");

        let client = Client::new(
            Arc::new(
                participant
                    .client(&BrokerTransportClientOptions::default())
                    .expect("the client transport"),
            ),
            &ClientOptions {
                access_token: Some(AccessTokenProvider::new(move |_| async move {
                    Ok(core::iter::repeat_n('a', size).collect::<String>())
                })),
                limits: Some(limits),
                ..ClientOptions::default()
            },
        )
        .expect("the client");
        client
            .connect(&BrokerTransportClientConnectOptions::new("interop"))
            .await
            .expect("connected");
        let data_lives = || {
            locked(&recording.lives)
                .iter()
                .filter(|(kind, _)| matches!(*kind, "data" | "credential"))
                .map(|(_, life)| *life)
                .collect::<Vec<_>>()
        };
        let request = |credential| {
            let options = ResolvedRequestOptions {
                credential,
                ..ResolvedRequestOptions::new(Duration::from_secs(5))
            };
            client
                .router()
                .request(
                    Bytes::from_static(b"x"),
                    RouterRequest::new(procedure.clone(), &options),
                )
                .expect("sent")
        };

        let before = data_lives().len();
        assert_eq!(request(None).await.expect("answered").payload, "x");
        assert_eq!(verified.load(Ordering::Relaxed), size);
        let measured = data_lives();
        let mut expected = vec![Some(Duration::from_secs(60)); parts];

        expected.push(None);
        assert_eq!(measured[before..], expected);

        assert_eq!(
            request(Some(RequestCredential::None))
                .await
                .expect("answered")
                .payload,
            "x"
        );
        assert_eq!(data_lives()[measured.len()..], [None]);

        client.dispose().await.expect("client disposed");
        server.dispose().await.expect("server disposed");
        participant.stop().await;
        serving.stop().await;
    }
}

#[tokio::test]
async fn gives_no_life_to_a_publication_of_an_adapter_that_offers_none() {
    let broker = broker();
    let serving = Arc::new(Calling::of(adapter_of(&broker, "server")));
    let recording = Arc::new(Calling::of(
        broker
            .adapter(&MemoryBrokerAdapterOptions {
                capabilities: Some(
                    BrokerCapabilities::GROUPS
                        | BrokerCapabilities::WILL
                        | BrokerCapabilities::NO_SUBSCRIBER,
                ),
                ..MemoryBrokerAdapterOptions::new("client")
            })
            .expect("an adapter"),
    ));
    let server_adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&serving);
    let client_adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&recording);
    let server = BrokerParticipant::new(server_adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let participant = BrokerParticipant::new(client_adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let transport = server
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let told = Arc::new(ServerTold::default());

    transport.listen(Arc::new(AtServer(Arc::clone(&told))));
    transport.start().await.expect("started");

    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    client
        .send(TransportMessage {
            credential: Some("Interop sub=ada".to_owned()),
            ..data(&[
                0xA1, 0x10, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x01, 0x22, 0x78,
                0x22,
            ])
        })
        .expect("sent");
    until(|| !locked(&told.messages).is_empty(), "heard").await;

    // * its OPEN, its credential's DATA and every other parcel asked no life of an adapter that
    // offers none; its server's, which offers one, gave none to its own parcels
    let lives = locked(&recording.lives).clone();

    assert!(lives.iter().any(|(kind, _)| *kind == "open"), "an OPEN");
    assert!(
        lives.iter().any(|(kind, _)| *kind == "credential"),
        "a credential's DATA"
    );
    assert!(
        lives
            .iter()
            .chain(locked(&serving.lives).iter())
            .all(|(_, life)| life.is_none()),
        "no life asked"
    );
    transport.stop().await.expect("stopped");
    participant.stop().await;
    server.stop().await;
}

// spec 15.21
#[tokio::test]
async fn a_participant_taken_over_reports_it_connects_no_more_and_fails_each_connect_naming_it_until_it_is_started_again()
 {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair.connect().await;
    let told = Arc::new(ClientTold::default());
    let reported = reporting(&pair.client_participant);
    let former = pair.client_participant.incarnation();

    client.listen(Arc::new(AtClient(Arc::clone(&told))));

    // a connect its link is taken over under fails, naming it
    let (_silent, heard) = peer_of(&pair.broker, ("silent", &[&["bead", "s", "silent"]])).await;
    let waiting = pair
        .client_participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let pending =
        crate::testing::spawn(waiting.connect(&BrokerTransportClientConnectOptions::new("silent")));

    until(|| heard.parcels().len() == 1, "its OPEN reaches the name").await;
    pair.client_adapter.take_over();
    assert_eq!(
        error_of(pending.await.expect("joined")),
        "the link of client was taken over by another link of its id as it connected",
        "the connect fails"
    );

    // * its connection closed, unclean, as at any down, and the takeover reported, once
    until(|| !locked(&told.closes).is_empty(), "its connection closed").await;
    assert_eq!(*locked(&told.closes), [(false, false)], "unclean");
    until(|| !locked(&reported).is_empty(), "the takeover reported").await;
    settle().await;
    assert_eq!(
        *locked(&reported),
        ["the link of client was taken over by another link of its id"],
        "reported once"
    );

    // * it connects no more: no link anew, and a connect fails at once naming the takeover
    assert!(!pair.client_adapter.is_linked(), "no link anew");
    assert!(!pair.client_participant.is_linked(), "not linked");
    assert_eq!(
        error_of(
            pair.client_participant
                .client(&BrokerTransportClientOptions::default())
                .expect("a client")
                .connect(&BrokerTransportClientConnectOptions::new("interop"))
                .await
        ),
        "the link of client was taken over by another link of its id, and connects no more until it is started again",
        "a connect refused"
    );
    assert!(!pair.client_adapter.is_linked(), "no link anew");

    // * its application's start links it anew, another incarnation, and a connect then opens
    pair.client_participant.start().await.expect("started");
    assert!(pair.client_participant.is_linked(), "linked anew");
    assert_ne!(
        former,
        pair.client_participant.incarnation(),
        "another incarnation"
    );

    let again = pair.connect().await;

    assert_eq!(again.ready_state(), ReadyState::Open, "open");
    assert_eq!(locked(&reported).len(), 1, "reported once");
    pair.stop().await;
}

// spec 15.21
#[tokio::test]
async fn fails_a_link_that_goes_down_as_it_connects_at_its_start_or_as_it_links_anew_and_fences_it_where_another_link_of_its_id_took_it_over_then()
 {
    // what hears the link's loss, after its participant: its participant's turn is posted by then
    struct Losing(Arc<AtomicUsize>);

    impl BrokerListener for Losing {
        fn on_down(&self, _down: crate::broker::adapter::BrokerDown) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }

        fn on_message(&self, _message: &BrokerMessage) {}
    }

    let broker = broker();
    let inner = adapter_of(&broker, "ada");
    let granting = Arc::new(Calling {
        grants: true,
        ..Calling::of(inner.clone())
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&granting);
    let participant = BrokerParticipant::new(
        adapter,
        &BrokerParticipantOptions {
            reconnect: Some(TransportClientReconnectOptions {
                maximum_attempts: Some(5),
                ..immediately()
            }),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let reported = reporting(&participant);
    let transitions = transitions_of(&participant);
    let lost = Arc::new(AtomicUsize::new(0));

    inner.listen(Arc::new(Losing(Arc::clone(&lost))));

    // a loss as it subscribes its inbox fails its start, though its SUBACK came
    let starting = participant.start();

    until(|| granting.asked() > 0, "its inbox asked of its broker").await;
    inner.lose();
    until(|| lost.load(Ordering::SeqCst) == 1, "its loss heard").await;
    settle().await;
    assert!(granting.grant(), "granted");
    assert_eq!(
        starting.await.expect_err("failed").to_string(),
        "the link of ada went down as it connected",
        "its start fails"
    );
    assert!(!participant.is_linked(), "down");
    assert!(locked(&reported).is_empty(), "nothing reported");
    assert!(
        locked(&transitions).is_empty(),
        "nothing told of a loss as it connects"
    );

    // * the next start links anew
    let again = participant.start();

    until(|| granting.asked() > 0, "its inbox asked of its broker").await;
    assert!(granting.grant(), "granted");
    again.await.expect("linked");
    assert!(participant.is_linked(), "linked");

    // a takeover as it links anew fences it: reported once, and no attempt after it
    inner.lose();
    until(
        || granting.asked() > 0,
        "its inbox asked anew of its broker",
    )
    .await;

    let incarnation = incarnation_of(&participant);

    inner.take_over();
    until(|| !locked(&reported).is_empty(), "the takeover reported").await;
    assert!(granting.grant(), "granted");
    settle().await;
    assert_eq!(
        *locked(&reported),
        ["the link of ada was taken over by another link of its id"],
        "reported once"
    );
    assert_eq!(
        states_of(&transitions),
        ["up", "down", "taken-over"],
        "down, then taken over once"
    );
    assert_eq!(
        locked(&transitions)[2].1,
        incarnation,
        "taken over names the link it fenced"
    );
    assert_eq!(granting.asked(), 0, "no attempt after it");
    assert!(!participant.is_linked(), "fenced");
    assert_eq!(
        error_of(
            participant
                .client(&BrokerTransportClientOptions::default())
                .expect("a client")
                .connect(&BrokerTransportClientConnectOptions::new("interop"))
                .await
        ),
        "the link of ada was taken over by another link of its id, and connects no more until it is started again",
        "a connect refused"
    );
    participant.stop().await;
}

// ── A stop in place, its next link, and a dispose (spec 15.21) ────────────────────────────────

// a server's transport serving `interop` over `broker`, started, and its participant
async fn serving(broker: &MemoryBroker) -> (BrokerParticipant, BrokerTransportServer) {
    let participant = participant_of(
        &adapter_of(broker, "server"),
        &BrokerParticipantOptions::default(),
    );
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");

    server.start().await.expect("started");

    (participant, server)
}

// stops `participant`, whose adapter `holding` holds each stop, once that stop is held
async fn stopped(participant: &BrokerParticipant, holding: &Calling) {
    let stopping = crate::testing::spawn(participant.stop());

    until(|| holding.stopping() == 1, "its adapter's stop held").await;
    assert!(holding.release_stop(), "released");
    stopping.await.expect("joined");
}

// spec 15.21
#[tokio::test]
async fn stops_in_place_and_starts_again_as_another_incarnation_its_server_transports_names_served_again_and_its_listeners_kept_no_will_gone()
 {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let (_watching, departed) =
        peer_of(&pair.broker, ("watching", &[&["bead", "d", "server"]])).await;
    let client = pair.connect().await;
    let told = Arc::new(ClientTold::default());
    let links = linking(&pair.server_participant);
    let reported = reporting(&pair.server_participant);
    let former = pair.server_participant.incarnation();
    let names = || {
        pair.server
            .gauges()
            .and_then(|gauges| gauges.counts.get("names").copied())
    };

    client.listen(Arc::new(AtClient(Arc::clone(&told))));
    pair.server_participant.stop().await;

    // * each connection closed with a CLOSE of 1001, unclean at both ends, its link ended, its name
    // held no more, its server's transport kept
    until(
        || locked(&told.closes).len() == 1,
        "its client told its close",
    )
    .await;
    assert_eq!(*locked(&told.closes), [(false, false)], "closed with 1001");
    assert_eq!(
        locked(&pair.told.closed)
            .iter()
            .map(|(is_clean, _)| *is_clean)
            .collect::<Vec<_>>(),
        [false],
        "its server's end told closed, unclean"
    );
    assert!(
        !pair.server_participant.is_linked() && !pair.server_adapter.is_linked(),
        "its link ended"
    );
    assert_eq!(names(), Some(0), "its name held no more");
    assert!(pair.server_participant.names().is_empty(), "none held");
    assert_eq!(
        pair.server.ready_state(),
        ReadyState::Open,
        "its server's transport kept"
    );

    // * its next start: another incarnation, its name served again, each listener kept
    pair.server_participant.start().await.expect("started");
    assert!(pair.server_participant.is_linked(), "linked anew");
    assert_ne!(
        pair.server_participant.incarnation(),
        former,
        "another incarnation"
    );
    until(|| names() == Some(1), "its name served again").await;

    let again = pair.connect().await;

    assert_eq!(again.ready_state(), ReadyState::Open, "served anew");
    assert_eq!(*locked(&links), ["stopped", "up"], "its trace heard on");
    assert!(locked(&reported).is_empty(), "nothing reported");
    settle().await;
    assert!(departed.parcels().is_empty(), "no will gone");
    pair.stop().await;
}

// spec 15.21
#[tokio::test]
async fn refuses_a_start_while_its_stop_is_under_way_and_links_anew_at_a_start_a_connect_or_a_server_s_start_once_that_stop_settled()
 {
    let broker = broker();
    let (serving, _server) = serving(&broker).await;
    let ada = adapter_of(&broker, "ada");
    let holding = Arc::new(Calling {
        holds_stops: true,
        ..Calling::of(ada.clone())
    });
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&holding),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");

    participant.start().await.expect("started");

    let mut incarnations = vec![participant.incarnation()];

    // * a start while its stop is under way: its application's misuse, refused
    let stopping = crate::testing::spawn(participant.stop());

    until(|| holding.stopping() == 1, "its adapter's stop held").await;

    let refused = participant.start().await.expect_err("refused");

    assert!(matches!(refused, BrokerError::Refused(_)), "a misuse");
    assert_eq!(
        refused.to_string(),
        "the participant ada is stopping",
        "its words"
    );

    // * a connect while its stop is under way fails, as one that stop overtook does
    assert_eq!(
        error_of(
            participant
                .client(&BrokerTransportClientOptions::default())
                .expect("a client")
                .connect(&BrokerTransportClientConnectOptions::new("interop"))
                .await
        ),
        "the participant ada stopped as it connected",
        "a connect as it stops"
    );
    assert!(holding.release_stop(), "released");
    stopping.await.expect("joined");
    assert!(!participant.is_linked(), "down");

    // * a connect once that stop settled, then a stop with no turn between them: that stop ends
    // what the connect would link
    let connecting = crate::testing::spawn(
        participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client")
            .connect(&BrokerTransportClientConnectOptions::new("interop")),
    );

    stopped(&participant, &holding).await;
    // * the stop's failure, with no cause, as on every side
    assert_eq!(
        failure_of(&connecting.await.expect("joined").expect_err("refused")),
        (
            "connect",
            "the participant ada stopped as it connected".to_owned(),
            None
        ),
        "the connect fails"
    );
    settle().await;
    assert!(!participant.is_linked(), "linked by none");

    // * once that stop settled, a start links it anew
    participant.start().await.expect("started");
    assert!(participant.is_linked(), "linked anew by a start");
    incarnations.push(participant.incarnation());

    // * so does a client's connect over it
    stopped(&participant, &holding).await;
    participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client")
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    assert!(participant.is_linked(), "linked anew by a connect");
    incarnations.push(participant.incarnation());

    // * and a server's start over it
    stopped(&participant, &holding).await;

    let own = participant
        .server(&BrokerTransportServerOptions::new(["own"]))
        .expect("a server");

    own.start().await.expect("started");
    assert!(participant.is_linked(), "linked anew by a server's start");
    assert_eq!(
        participant.names(),
        std::iter::once("own".to_owned()).collect(),
        "its name served"
    );
    incarnations.push(participant.incarnation());
    assert_eq!(
        incarnations.iter().collect::<HashSet<_>>().len(),
        4,
        "each link another incarnation"
    );
    stopped(&participant, &holding).await;
    serving.stop().await;
}

// spec 15.21
#[tokio::test]
async fn refuses_a_start_once_disposed_lets_its_adapter_go_and_disposes_once_stopping_it_first() {
    let broker = broker();
    let ada = adapter_of(&broker, "ada");
    let recording = Arc::new(Calling::of(ada.clone()));
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&recording),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let links = linking(&participant);

    participant.start().await.expect("started");
    assert_eq!(recording.listening(), 1, "its adapter heard");

    // * two disposes: one stop of its adapter, then its listener let go of, once
    let disposing = [
        crate::testing::spawn(participant.dispose()),
        crate::testing::spawn(participant.dispose()),
    ];

    for disposed in disposing {
        disposed.await.expect("joined");
    }

    assert_eq!(
        recording.calls(),
        ["start", "subscribe bead/i/ada", "stop", "unlisten"],
        "stopped first, then let go of, once"
    );
    assert_eq!(recording.listening(), 0, "its adapter heard no more");
    assert!(
        !participant.is_linked() && !ada.is_linked(),
        "neither linked"
    );

    // * a start once disposed: its application's misuse, refused before anything moves
    let refused = participant.start().await.expect_err("refused");

    assert!(matches!(refused, BrokerError::Refused(_)), "a misuse");
    assert_eq!(
        refused.to_string(),
        "the participant ada is disposed",
        "its words"
    );

    // * a stop or a dispose after it settles with it, nothing asked of its adapter, nothing told
    participant.stop().await;
    participant.dispose().await;
    settle().await;
    assert_eq!(recording.calls().len(), 4, "nothing more asked");
    assert_eq!(*locked(&links), ["up", "stopped"], "its stop told once");
}

// spec 15.21
#[tokio::test]
async fn attributes_to_its_stop_what_that_stop_ended_though_a_start_follows_it_at_once_and_lets_the_next_link_stand()
 {
    let broker = broker();
    let (serving, _server) = serving(&broker).await;
    let ada = adapter_of(&broker, "ada");
    let holding = Arc::new(Calling {
        holds: Some(1),
        ..Calling::of(ada.clone())
    });
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&holding),
        &BrokerParticipantOptions {
            reconnects: Some(false),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let reported = hearing(&participant);
    let waiting = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let again = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    again
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    ada.lose();
    until(|| !locked(&reported).is_empty(), "its link down").await;
    until(
        || again.ready_state() == ReadyState::Closed,
        "closed as its link goes down",
    )
    .await;

    // a link's start, a connect awaiting it and a client's reconnection in flight, its start held
    let starting = crate::testing::spawn(participant.start());

    until(|| holding.holding() == 1, "its start held").await;

    let connecting = crate::testing::spawn(
        waiting.connect(&BrokerTransportClientConnectOptions::new("interop")),
    );
    let reconnecting = crate::testing::spawn(
        again
            .reconnect(&TransportClientReconnectOptions {
                delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_secs(
                    60,
                ))),
                ..TransportClientReconnectOptions::default()
            })
            .expect("reconnecting"),
    );

    settle().await;

    let stopping = crate::testing::spawn(participant.stop());

    // * the connect and the reconnection end at once, its start held still
    until(
        || connecting.is_finished() && reconnecting.is_finished(),
        "each ended",
    )
    .await;
    assert!(holding.release(), "released");
    stopping.await.expect("joined");

    // ! a start, with no turn between it and the stop's end
    let restarting = crate::testing::spawn(participant.start());

    until(|| holding.holding() == 1, "its next start held").await;
    assert!(holding.release(), "released");
    restarting.await.expect("joined").expect("started");

    // * each told as the stop's, though a start followed it at once
    assert_eq!(
        starting
            .await
            .expect("joined")
            .expect_err("failed")
            .to_string(),
        "the participant ada stopped as it started",
        "its start"
    );
    assert_eq!(
        error_of(connecting.await.expect("joined")),
        "the participant ada stopped as it connected",
        "the connect"
    );

    let reconnected = reconnecting.await.expect("joined");

    assert!(
        matches!(&reconnected, Err(TransportError::Cancelled { message, .. }) if message == "the reconnection was cancelled"),
        "the reconnection cancelled: {reconnected:?}"
    );
    assert_eq!(
        reconnected
            .as_ref()
            .err()
            .and_then(std::error::Error::source)
            .map(ToString::to_string)
            .as_deref(),
        Some("the participant ada stopped"),
        "its stop its source"
    );

    // * the next link stands: linked, and a connect goes through it
    settle().await;
    assert!(participant.is_linked(), "linked");
    waiting
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    assert_eq!(waiting.ready_state(), ReadyState::Open, "open");
    assert_eq!(
        locked(&reported)
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>(),
        ["the link of ada went down"],
        "its loss alone reported"
    );
    participant.dispose().await;
    serving.stop().await;
}

// 200 ms, the wait each side's twin takes before it reads that something did not come; the spec
// gives this no bound
async fn quiet() {
    crate::testing::rest(Duration::from_millis(200)).await;
}

// spec 15.21
#[tokio::test]
async fn resets_at_its_next_link_each_peer_whose_close_its_broker_did_not_take_as_it_stopped() {
    const FIRST: u64 = 0xB000_0000_0000_0001;
    const SECOND: u64 = 0xB000_0000_0000_0002;
    const NEW: u64 = 0xB000_0000_0000_0012;

    let broker = broker();
    let (serving, server) = serving(&broker).await;
    let told = Arc::new(ServerTold::default());
    let (_spy, heard) = peer_of(&broker, ("spy", &[&["bead", "i", "server"]])).await;
    let dropping = Arc::new(Calling::of(adapter_of(&broker, "ada")));
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&dropping),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let clients = [
        participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client"),
        participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client"),
    ];

    server.listen(Arc::new(AtServer(Arc::clone(&told))));

    for client in &clients {
        client
            .connect(&BrokerTransportClientConnectOptions::new("interop"))
            .await
            .expect("connected");
    }

    until(|| locked(&told.opened).len() == 2, "each told open").await;

    let pairs: Vec<_> = clients
        .iter()
        .map(|client| client.pair().expect("a pair"))
        .collect();
    let (dropped, taken) = (pairs[0], pairs[1]);

    // * the CLOSE of the first its broker does not take; the second's goes
    *locked(&dropping.drops_close) = Some(dropped.0);
    locked(&heard.messages).clear();
    participant.stop().await;
    until(|| locked(&told.closed).len() == 1, "one told closed").await;
    quiet().await;

    let closes: Vec<_> = heard
        .parcels()
        .into_iter()
        .filter(|parcel| parcel.kind == kinds::CLOSE)
        .map(|parcel| (parcel.opener, parcel.acceptor))
        .collect();

    assert_eq!(closes, [taken], "the second's CLOSE alone reached its peer");
    assert_eq!(locked(&told.closed).len(), 1, "the first held still");

    // * its next link resets the first, whose CLOSE did not go, and no other
    locked(&heard.messages).clear();
    participant.start().await.expect("started");
    until(|| locked(&told.closed).len() == 2, "the first reset").await;
    quiet().await;

    let resets: Vec<_> = heard
        .parcels()
        .into_iter()
        .filter(|parcel| parcel.kind == kinds::RESET)
        .map(|parcel| (parcel.opener, parcel.acceptor))
        .collect();

    assert_eq!(resets, [dropped], "a RESET of the first alone");
    assert!(
        locked(&told.closed).iter().all(|(is_clean, _)| !is_clean),
        "each closed, unclean"
    );

    // * a stop and a start again: none left to reset
    participant.stop().await;
    locked(&heard.messages).clear();
    participant.start().await.expect("started");
    quiet().await;
    assert!(
        heard
            .parcels()
            .iter()
            .all(|parcel| parcel.kind != kinds::RESET),
        "no RESET again"
    );
    participant.dispose().await;
    serving.stop().await;

    // * served as the other sides' twins serve: it serves `interop`, two peers connect, and its
    // broker takes the first's CLOSE and not the second's
    let holding = Arc::new(Calling {
        holds_names: true,
        ..Calling::of(adapter_of(&broker, "srv"))
    });
    let srv = BrokerParticipant::new(
        Arc::<Calling>::clone(&holding),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let interop = srv
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let interop_told = Arc::new(ServerTold::default());
    let opens = Arc::new(AtomicUsize::new(0));
    let counting = Arc::clone(&opens);

    srv.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
        if event.event == "parcel"
            && event.direction == Some(DebugDirection::Rx)
            && event.kind.as_deref() == Some("OPEN")
        {
            counting.fetch_add(1, Ordering::SeqCst);
        }
    }));
    interop.listen(Arc::new(AtServer(Arc::clone(&interop_told))));

    let starting = crate::testing::spawn(interop.start());

    until(|| holding.naming() == 1, "its name asked").await;
    assert!(holding.grant_name(), "granted");
    starting.await.expect("joined").expect("started");

    let (first_peer, first_heard) = peer_of(&broker, ("c1", &[])).await;
    let (second_peer, second_heard) = peer_of(&broker, ("c2", &[])).await;
    let open_of = |(id, opener): (&str, u64)| {
        write_parcel(&Parcel {
            opener,
            sequence: 1,
            id: Some(id.to_owned()),
            incarnation: Some(0xC0),
            bound: Some(65_536),
            ..Parcel::of(kinds::OPEN)
        })
        .expect("written")
        .to_vec()
    };

    for (peer, heard, id, opener) in [
        (&first_peer, &first_heard, "c1", FIRST),
        (&second_peer, &second_heard, "c2", SECOND),
    ] {
        publish_to(peer, (["bead", "s", "interop"], open_of((id, opener)))).await;
        until(|| heard.parcels().len() == 1, "its ACCEPT").await;

        let ping = write_parcel(&Parcel {
            opener,
            acceptor: heard.parcels()[0].acceptor,
            sequence: 2,
            ..Parcel::of(kinds::PING)
        })
        .expect("written");

        publish_to(peer, (["bead", "i", "srv"], ping.to_vec())).await;
    }

    until(|| locked(&interop_told.opened).len() == 2, "each open").await;

    let former = (SECOND, second_heard.parcels()[0].acceptor);

    *locked(&holding.drops_close) = Some(SECOND);
    locked(&first_heard.messages).clear();
    locked(&second_heard.messages).clear();
    srv.stop().await;
    quiet().await;
    assert_eq!(
        first_heard
            .parcels()
            .iter()
            .map(|parcel| (parcel.kind, parcel.code))
            .collect::<Vec<_>>(),
        [(kinds::CLOSE, Some(1001))],
        "the first's CLOSE taken"
    );
    assert!(
        second_heard.parcels().is_empty(),
        "the second's CLOSE not taken"
    );

    // * an attempt that fails before its up, its inbox refused: no RESET goes, each kept for the next
    // link that tells up
    holding.refuses_inbox.store(1, Ordering::SeqCst);

    let before = holding.calls().len();

    // its start fails once its adapter's stop settled, which follows all that link was handed
    assert!(srv.start().await.is_err(), "its start failed");
    assert!(
        calls_since(&holding, before)
            .iter()
            .any(|call| call == "stop"),
        "its adapter stopped"
    );
    quiet().await;
    assert_eq!(holding.naming(), 0, "its name never asked");
    assert!(second_heard.parcels().is_empty(), "no RESET");

    // * its next link, its name's answer held while the second opens a new pair: its ACCEPT, then the
    // RESET of its old pair, on its inbox, nothing before them nor between them
    let restarting = crate::testing::spawn(srv.start());

    until(|| holding.naming() == 1, "its name's answer held").await;
    publish_to(
        &second_peer,
        (["bead", "s", "interop"], open_of(("c2", NEW))),
    )
    .await;
    until(|| opens.load(Ordering::SeqCst) == 3, "its OPEN read").await;
    assert!(holding.grant_name(), "granted");
    restarting.await.expect("joined").expect("started");
    until(
        || second_heard.parcels().len() >= 2,
        "two parcels on its inbox",
    )
    .await;
    quiet().await;
    assert_eq!(
        second_heard
            .parcels()
            .iter()
            .take(2)
            .map(|parcel| {
                let acceptor = if parcel.kind == kinds::RESET {
                    parcel.acceptor
                } else {
                    0
                };

                (parcel.kind, parcel.opener, acceptor)
            })
            .collect::<Vec<_>>(),
        [(kinds::ACCEPT, NEW, 0), (kinds::RESET, former.0, former.1)],
        "the ACCEPT of its new pair, then the RESET of its old one"
    );

    // * a stop and a start again: none left to reset
    srv.stop().await;
    locked(&first_heard.messages).clear();
    locked(&second_heard.messages).clear();

    let again = crate::testing::spawn(srv.start());

    until(|| holding.naming() == 1, "its name asked again").await;
    assert!(holding.grant_name(), "granted");
    again.await.expect("joined").expect("started");
    quiet().await;
    assert!(
        first_heard
            .parcels()
            .iter()
            .chain(second_heard.parcels().iter())
            .all(|parcel| parcel.kind != kinds::RESET),
        "no RESET again"
    );
    srv.dispose().await;
    first_peer.stop().await;
    second_peer.stop().await;
}

// ── A stop that lets each name go first (spec 15.18, 15.21) ───────────────────────────────────

// a participant of the id `server` over `calling`, serving `interop`, started, what its server's
// transport tells written down; and a client of `client`'s, connected, its close written down
async fn letting(
    (broker, calling): (&MemoryBroker, &Arc<Calling>),
) -> (
    BrokerParticipant,
    BrokerTransportServer,
    Arc<ServerTold>,
    Arc<ClientTold>,
) {
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(calling),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let told = Arc::new(ServerTold::default());
    let clients = participant_of(
        &adapter_of(broker, "client"),
        &BrokerParticipantOptions::default(),
    );
    let client = clients
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let client_told = Arc::new(ClientTold::default());

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");
    client.listen(Arc::new(AtClient(Arc::clone(&client_told))));
    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    until(|| locked(&told.opened).len() == 1, "told open").await;

    (participant, server, told, client_told)
}

// the `names` events its trace tells, each its name and whether held (debugging 13.5)
fn naming(participant: &BrokerParticipant) -> Arc<Mutex<Vec<(String, bool)>>> {
    let told: Arc<Mutex<Vec<(String, bool)>>> = Arc::default();
    let hearing = Arc::clone(&told);

    participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
        if event.event == "names"
            && let (Some(name), Some(is_held)) = (&event.name, event.is_held)
        {
            locked(&hearing).push((name.clone(), is_held));
        }
    }));

    told
}

fn gauge_of(server: &BrokerTransportServer, name: &str) -> Option<u64> {
    server
        .gauges()
        .and_then(|gauges| gauges.counts.get(name).copied())
}

// what it asked of its adapter since `before` but its peers' departures, which each connection's
// end lets go
fn calls_since(calling: &Calling, before: usize) -> Vec<String> {
    calling
        .calls()
        .get(before..)
        .unwrap_or_default()
        .iter()
        .filter(|call| !call.contains("bead/d/"))
        .cloned()
        .collect()
}

// spec 15.21
#[tokio::test]
async fn a_participant_s_stop_lets_each_name_go_and_closes_each_connection_with_1001_at_its_call_then_stops_its_adapter_once_its_broker_let_each_go_each_served_again_at_its_next_link()
 {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_unsubscribes: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let (participant, server, told, client_told) = letting((&broker, &calling)).await;
    let before = calling.calls().len();
    let stopping = crate::testing::spawn(participant.stop());

    // * in its turn, its name's unsubscription, then its CLOSE: its link down, its connection
    // forgotten, nothing handed on after its call, its adapter up
    until(|| calling.unsubscribing() == 1, "its name let go of").await;
    until(
        || locked(&client_told.closes).len() == 1,
        "its client told its close",
    )
    .await;
    assert_eq!(
        calls_since(&calling, before),
        ["unsubscribe bead/s/interop", "publish bead/i/client"],
        "its name's unsubscription, then its CLOSE"
    );
    assert_eq!(*locked(&client_told.closes), [(false, false)], "with 1001");
    assert!(!participant.is_linked(), "down from its call");
    assert_eq!(
        gauge_of(&server, "connections"),
        Some(0),
        "its connection forgotten"
    );
    assert!(locked(&told.messages).is_empty(), "nothing handed on");
    settle().await;
    assert!(!stopping.is_finished(), "awaiting its broker's word");

    // * its adapter stopped once its broker let its name go
    assert!(calling.settle_unsubscribe(Ok(())), "let go");
    stopping.await.expect("joined");
    assert_eq!(
        calls_since(&calling, before),
        [
            "unsubscribe bead/s/interop",
            "publish bead/i/client",
            "stop"
        ],
        "then its adapter's stop"
    );
    assert!(participant.names().is_empty(), "none held");

    // * served again at its next link
    participant.start().await.expect("started");
    until(|| gauge_of(&server, "names") == Some(1), "served again").await;

    let disposing = crate::testing::spawn(participant.dispose());

    until(|| calling.unsubscribing() == 1, "let go of again").await;
    assert!(calling.settle_unsubscribe(Ok(())), "let go");
    disposing.await.expect("joined");
}

// decision 0003
#[tokio::test]
async fn asks_its_adapter_once_for_a_stop_or_a_dispose_its_adapter_makes_of_it_meanwhile_every_one_settling()
 {
    for (is_dispose, asked) in [
        (false, &["unsubscribe bead/s/interop", "stop"][..]),
        (true, &["unsubscribe bead/s/interop", "stop", "unlisten"]),
    ] {
        let broker = broker();
        let calling = Arc::new(Calling::of(adapter_of(&broker, "ada")));
        let participant = BrokerParticipant::new(
            Arc::<Calling>::clone(&calling),
            &BrokerParticipantOptions::default(),
        )
        .expect("a participant");
        let server = participant
            .server(&BrokerTransportServerOptions::new(["interop"]))
            .expect("a server");
        let ended = move |participant: &BrokerParticipant| {
            if is_dispose {
                participant.dispose()
            } else {
                participant.stop()
            }
        };

        server.start().await.expect("started");

        let before = calling.calls().len();
        let within = Arc::new(Mutex::new(None));
        let (kept, again) = (Arc::clone(&within), participant.clone());

        *locked(&calling.at_let_go) = Some(AtPing(Box::new(move || {
            let made = ended(&again);

            *locked(&kept) = Some(made);
        })));
        crate::testing::patience(super::PATIENCE, ended(&participant))
            .await
            .expect("settled in time");

        let made = locked(&within).take().expect("made within");

        crate::testing::patience(super::PATIENCE, made)
            .await
            .expect("settled in time");
        assert_eq!(calls_since(&calling, before), asked, "dispose {is_dispose}");
        participant.dispose().await;
    }
}

type Started = Arc<Mutex<Option<crate::router::types::BoxFuture<Result<(), BrokerError>>>>>;

// a listener of a server's transport that starts its participant as a connection of it closes
struct StartsAtClose {
    participant: BrokerParticipant,
    made: Started,
}

impl ServerListener for StartsAtClose {
    fn on_close(&self, _was_clean: bool, _connection_handle: &ConnectionHandle) {
        locked(&self.made).get_or_insert_with(|| self.participant.start());
    }
}

// spec 15.21
#[tokio::test]
async fn refuses_a_start_made_within_its_stop_by_its_adapter_as_a_name_is_let_go_or_by_a_listener_told_of_a_close()
 {
    for is_close in [false, true] {
        let broker = broker();
        let calling = Arc::new(Calling::of(adapter_of(&broker, "ada")));
        let participant = BrokerParticipant::new(
            Arc::<Calling>::clone(&calling),
            &BrokerParticipantOptions::default(),
        )
        .expect("a participant");
        let server = participant
            .server(&BrokerTransportServerOptions::new(["interop"]))
            .expect("a server");
        let peer = BrokerParticipant::new(
            Arc::new(adapter_of(&broker, "bob")),
            &BrokerParticipantOptions::default(),
        )
        .expect("a peer");
        let client = peer
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let made = Started::default();

        server.start().await.expect("started");
        client
            .connect(&BrokerTransportClientConnectOptions::new("interop"))
            .await
            .expect("connected");
        until(
            || gauge_of(&server, "connections") == Some(1),
            "its connection open",
        )
        .await;

        let before = calling.calls().len();

        if is_close {
            server.listen(Arc::new(StartsAtClose {
                participant: participant.clone(),
                made: Arc::clone(&made),
            }));
        } else {
            let (kept, again) = (Arc::clone(&made), participant.clone());

            *locked(&calling.at_let_go) = Some(AtPing(Box::new(move || {
                locked(&kept).get_or_insert_with(|| again.start());
            })));
        }

        crate::testing::patience(super::PATIENCE, participant.stop())
            .await
            .expect("stopped in time");

        let started = locked(&made).take().expect("made within");
        let refused = crate::testing::patience(super::PATIENCE, started)
            .await
            .expect("settled in time")
            .expect_err("refused");

        assert!(matches!(refused, BrokerError::Refused(_)), "a misuse");
        assert_eq!(
            refused.to_string(),
            "the participant ada is stopping",
            "at a close {is_close}"
        );
        assert!(
            !calls_since(&calling, before)
                .iter()
                .any(|call| call == "start"),
            "at a close {is_close}"
        );
        participant.dispose().await;
        peer.dispose().await;
    }
}

// spec 15.18, 15.21
#[tokio::test]
async fn refuses_503_an_open_that_comes_while_its_stop_lets_its_names_go_its_adapter_up() {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_unsubscribes: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let (participant, _server, told, _client_told) = letting((&broker, &calling)).await;
    let (late, heard) = peer_of(&broker, ("late", &[])).await;
    let stopping = crate::testing::spawn(participant.stop());

    until(|| calling.unsubscribing() == 1, "its name let go of").await;

    // * its broker holds its name still: the OPEN reaches it, and is refused 503, its adapter up
    let open = write_parcel(&Parcel {
        opener: 0xA400_0000_0000_0004,
        sequence: 1,
        id: Some("late".to_owned()),
        incarnation: Some(0xC0),
        bound: Some(65_536),
        ..Parcel::of(kinds::OPEN)
    })
    .expect("written")
    .to_vec();

    assert_eq!(
        publish_to(&late, (["bead", "s", "interop"], open)).await,
        BrokerPublished::Taken,
        "its broker holds its name"
    );
    until(|| !heard.parcels().is_empty(), "the OPEN answered").await;
    assert_eq!(
        heard
            .parcels()
            .iter()
            .map(|parcel| (parcel.kind, parcel.opener, parcel.status))
            .collect::<Vec<_>>(),
        [(kinds::REFUSE, 0xA400_0000_0000_0004, Some(503))],
        "refused 503"
    );
    assert_eq!(
        locked(&told.refusals)
            .iter()
            .map(|refusal| (
                refusal.status,
                refusal.reason.clone(),
                refusal.address.clone()
            ))
            .collect::<Vec<_>>(),
        [(503, "busy".to_owned(), Some("late".to_owned()))],
        "told"
    );
    assert_eq!(locked(&told.opened).len(), 1, "no connection told");
    assert!(calling.settle_unsubscribe(Ok(())), "let go");
    stopping.await.expect("joined");
    participant.dispose().await;
}

// spec 15.18, 15.21
#[tokio::test]
async fn refuses_503_an_open_to_a_name_whose_server_has_not_started() {
    let broker = broker();
    let adapter = adapter_of(&broker, "server");
    let participant = participant_of(&adapter, &BrokerParticipantOptions::default());
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let told = Arc::new(ServerTold::default());

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    participant.start().await.expect("started");
    // * its broker holds the name, as one its last run left there
    adapter
        .subscribe(
            &["bead", "s", "interop"].map(str::to_owned),
            BrokerSubscription::default(),
        )
        .await
        .expect("held");
    refused_503(&broker, ("late", 0xA400_0000_0000_0004)).await;
    assert!(locked(&told.opened).is_empty(), "no connection told");
    participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn lets_go_at_its_stop_a_name_whose_subscription_is_under_way() {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_names: true,
        holds_stops: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&calling),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let names = naming(&participant);
    let (asking, _heard) = peer_of(&broker, ("asking", &[])).await;

    participant.start().await.expect("started");

    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let starting = crate::testing::spawn(server.start());

    until(|| calling.naming() == 1, "its name asked of its broker").await;

    // * asked, unanswered: its stop lets it go all the same, its broker's word on it coming after
    let stopping = crate::testing::spawn(participant.stop());

    until(
        || {
            calling
                .calls()
                .contains(&"unsubscribe bead/s/interop".to_owned())
        },
        "its name let go of",
    )
    .await;
    assert!(calling.grant_name(), "its broker's word on it");
    until(|| calling.stopping() == 1, "its adapter's stop held").await;
    assert_eq!(
        publish_to(&asking, (["bead", "s", "interop"], vec![0])).await,
        BrokerPublished::NoSubscriber,
        "let go before its adapter's stop"
    );
    assert!(participant.names().is_empty(), "never held");
    assert!(
        !locked(&names).iter().any(|(_, is_held)| *is_held),
        "never told held"
    );
    assert!(calling.release_stop(), "released");
    stopping.await.expect("joined");
    starting.await.expect("joined").ok();
    participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn reports_a_name_its_broker_refuses_to_let_go_at_its_stop_keeps_it_held_and_stops_all_the_same()
 {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_unsubscribes: true,
        holds_stops: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let (participant, server, _told, _client_told) = letting((&broker, &calling)).await;
    let reported = reporting(&participant);
    let names = naming(&participant);
    let stopping = crate::testing::spawn(participant.stop());

    until(|| calling.unsubscribing() == 1, "its name let go of").await;
    assert!(
        calling.settle_unsubscribe(Err(BrokerError::failed(
            "its broker refused to let bead/s/interop go: 0x80"
        ))),
        "refused"
    );

    // * reported, held still, and its adapter stopped all the same
    until(|| calling.stopping() == 1, "its adapter's stop held").await;
    assert_eq!(
        *locked(&reported),
        ["its broker refused to let bead/s/interop go: 0x80"],
        "reported"
    );
    assert_eq!(
        participant.names(),
        std::iter::once("interop".to_owned()).collect(),
        "held still"
    );
    assert_eq!(gauge_of(&server, "names"), Some(1), "counted");
    assert!(locked(&names).is_empty(), "told nothing");
    assert!(calling.release_stop(), "released");
    stopping.await.expect("joined");

    // * its stopped clears it
    assert!(participant.names().is_empty(), "none held once stopped");
    assert_eq!(gauge_of(&server, "names"), Some(0), "none counted");
    participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn tells_nothing_of_a_name_its_link_lost_as_it_stopped() {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_unsubscribes: true,
        holds_stops: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let (participant, _server, _told, _client_told) = letting((&broker, &calling)).await;
    let reported = reporting(&participant);
    let names = naming(&participant);
    let stopping = crate::testing::spawn(participant.stop());

    until(|| calling.unsubscribing() == 1, "its name let go of").await;

    // * its link lost as it lets its name go: what fails then is that loss, reported by none
    calling.inner.lose();
    until(|| !calling.inner.is_linked(), "its link lost").await;
    settle().await;
    assert!(
        calling.settle_unsubscribe(Err(BrokerError::failed("the link of server is not up"))),
        "failed"
    );
    until(|| calling.stopping() == 1, "its adapter's stop held").await;
    assert!(locked(&reported).is_empty(), "nothing reported");
    assert!(locked(&names).is_empty(), "told nothing");
    assert!(calling.release_stop(), "released");
    stopping.await.expect("joined");
    assert!(participant.names().is_empty(), "none held once stopped");
    assert!(
        locked(&reported).is_empty(),
        "nothing reported once stopped"
    );

    // * its link lost as it lets its name go, its broker letting it go after: told nothing all the
    // same, and held until its stop settles
    participant.start().await.expect("started");
    until(
        || participant.names().len() == 1,
        "its name held at its next link",
    )
    .await;
    locked(&names).clear();

    let restopping = crate::testing::spawn(participant.stop());

    until(|| calling.unsubscribing() == 1, "its name let go of again").await;
    calling.inner.lose();
    until(|| !calling.inner.is_linked(), "its link lost again").await;
    settle().await;
    assert!(calling.settle_unsubscribe(Ok(())), "let go");
    until(|| calling.stopping() == 1, "its adapter's stop held again").await;
    assert!(locked(&names).is_empty(), "told nothing, let go");
    assert_eq!(participant.names().len(), 1, "held until its stop settles");
    assert!(calling.release_stop(), "released again");
    restopping.await.expect("joined");
    assert!(
        participant.names().is_empty(),
        "none held once stopped again"
    );
    assert!(locked(&reported).is_empty(), "nothing reported, let go");
    participant.dispose().await;
}

// spec 15.1
// * an error listener that panics is caught as it is told and its panic dropped: the listeners
// after it are told the report alone, the panic told to none, and the participant goes on
#[tokio::test]
async fn drops_what_an_error_listener_throws_the_next_error_listener_told_and_the_participant_goes_on()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let (other, _) = peer_of(&broker, ("other", &[])).await;

    participant.on_error(Arc::new(|_: &RouterError| {
        panic!("an error listener that throws")
    }));

    let reported = reporting(&participant);

    participant.start().await.expect("started");

    // a report of its own: a message that is no parcel
    publish_to(&other, (["bead", "i", "ada"], vec![0xB1])).await;
    until(|| !locked(&reported).is_empty(), "its report").await;

    // * it takes the next parcel: the ACCEPT that opens its connection
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    accepted_of((&broker, &client), 1_024).await;
    settle().await;

    // the report told the next listener once, the panic of the first told to none
    assert_eq!(client.ready_state(), ReadyState::Open, "open");
    assert_eq!(
        *locked(&reported),
        ["a message to the inbox of ada is no parcel: 1 byte, under a parcel's 28"],
        "the report alone, once"
    );
    participant.stop().await;
}

// what a server's transport reports, beside what its participant does
struct ByServer(Arc<Mutex<Vec<String>>>);

impl ServerListener for ByServer {
    fn on_error(&self, error: &RouterError, _connection_handle: Option<&ConnectionHandle>) {
        locked(&self.0).push(format!("server: {error}"));
    }
}

// debugging 13.6
#[tokio::test]
async fn tells_what_a_debug_listener_throws_by_its_own_error_alone_and_what_it_reports_by_its_servers_transport_after_it()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let (other, _) = peer_of(&broker, ("other", &[])).await;
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let heard: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&heard);
    let has_thrown = AtomicBool::new(false);

    server.listen(Arc::new(ByServer(Arc::clone(&heard))));
    participant.on_error(Arc::new(move |error: &RouterError| {
        locked(&hearing).push(format!("participant: {error}"));
    }));
    participant.on_debug(Arc::new(move |_: &ParticipantDebugEvent| {
        assert!(
            has_thrown.swap(true, Ordering::Relaxed),
            "a debug listener that throws"
        );
    }));
    server.start().await.expect("started");
    publish_to(&other, (["bead", "i", "ada"], vec![0xB1])).await;
    until(
        || {
            locked(&heard)
                .iter()
                .any(|line| line.starts_with("server: a message"))
        },
        "its report, by its server's transport",
    )
    .await;
    settle().await;

    assert_eq!(
        *locked(&heard),
        [
            "participant: a listener panicked: a debug listener that throws",
            "participant: a message to the inbox of ada is no parcel: 1 byte, under a parcel's 28",
            "server: a message to the inbox of ada is no parcel: 1 byte, under a parcel's 28",
        ]
    );
    server.stop().await.expect("stopped");
    participant.stop().await;
}

// ── A name a server's transport could not let go (spec 15.18, 15.21) ─────────────────────────

// what its trace tells of its names, its reports and its link, in order: `held` or `let-go`,
// `report`, and each link transition (debugging 13.5)
fn stepping(participant: &BrokerParticipant) -> Arc<Mutex<Vec<String>>> {
    let told: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&told);

    participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
        let step = match event.event {
            "names" if event.is_held == Some(true) => Some("held"),
            "names" => Some("let-go"),
            "report" => Some("report"),
            "link" => event.state,
            _ => None,
        };

        if let Some(step) = step {
            locked(&hearing).push(step.to_owned());
        }
    }));

    told
}

// a participant of the id `server` over `calling`, reconnecting at once, serving `interop`, in a
// group of at most `maximum_connections` connections where given, started, what its server's
// transport tells written down; a name `calling` holds granted as it starts
async fn served(
    calling: &Arc<Calling>,
    maximum_connections: Option<u64>,
) -> (BrokerParticipant, BrokerTransportServer, Arc<ServerTold>) {
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(calling),
        &BrokerParticipantOptions {
            reconnect: Some(immediately()),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions {
            is_in_group: maximum_connections.map(|_| true),
            maximum_connections,
            ..BrokerTransportServerOptions::new(["interop"])
        })
        .expect("a server");
    let told = Arc::new(ServerTold::default());

    server.listen(Arc::new(AtServer(Arc::clone(&told))));

    let starting = crate::testing::spawn(server.start());

    if calling.holds_names {
        until(|| calling.naming() == 1, "its name asked").await;
        assert!(calling.grant_name(), "granted");
    }

    starting.await.expect("joined").expect("started");

    (participant, server, told)
}

// a client of a participant of `id`'s, connected to `interop`, its close written down
async fn client_to(
    broker: &MemoryBroker,
    id: &str,
) -> (BrokerParticipant, BrokerTransportClient, Arc<ClientTold>) {
    let participant = participant_of(
        &adapter_of(broker, id),
        &BrokerParticipantOptions::default(),
    );
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let told = Arc::new(ClientTold::default());

    client.listen(Arc::new(AtClient(Arc::clone(&told))));
    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");

    (participant, client, told)
}

// an OPEN of `id`'s, a peer of the test's own, to `interop`
async fn opening_peer(
    broker: &MemoryBroker,
    (id, opener): (&str, u64),
) -> (MemoryBrokerAdapter, Arc<Heard>) {
    let (peer, heard) = peer_of(broker, (id, &[])).await;
    let open = write_parcel(&Parcel {
        opener,
        sequence: 1,
        id: Some(id.to_owned()),
        incarnation: Some(0xC0),
        bound: Some(65_536),
        ..Parcel::of(kinds::OPEN)
    })
    .expect("written")
    .to_vec();

    assert_eq!(
        publish_to(&peer, (["bead", "s", "interop"], open)).await,
        BrokerPublished::Taken,
        "its broker hands the name the OPEN"
    );
    (peer, heard)
}

async fn refused_503(broker: &MemoryBroker, opening: (&str, u64)) {
    let (_peer, heard) = opening_peer(broker, opening).await;

    until(|| !heard.parcels().is_empty(), "the OPEN answered").await;
    assert_eq!(
        heard
            .parcels()
            .iter()
            .map(|parcel| (parcel.kind, parcel.status))
            .collect::<Vec<_>>(),
        [(kinds::REFUSE, Some(503))],
        "refused 503"
    );
}

fn asked_of(calling: &Calling, call: &str) -> usize {
    calling
        .calls()
        .iter()
        .filter(|asked| *asked == call)
        .count()
}

// how many times `calling` was asked a subscription to a server's name, whichever it is
fn asked_of_names(calling: &Calling) -> usize {
    calling
        .calls()
        .iter()
        .filter(|asked| asked.starts_with("subscribe bead/s/"))
        .count()
}

const SUBSCRIBE_NAME: &str = "subscribe bead/s/interop";
const UNSUBSCRIBE_NAME: &str = "unsubscribe bead/s/interop";
const LET_GO_REFUSED: &str = "its broker refused to let bead/s/interop go: 0x80";
const LET_GO_LATE: &str =
    "its broker did not let bead/s/interop go within 10000 ms, its connectTimeout";

fn interop() -> std::collections::BTreeSet<String> {
    std::iter::once("interop".to_owned()).collect()
}

// disposes of `participant`, each let-go `calling` holds granted as it comes
async fn let_go_and_dispose(participant: &BrokerParticipant, calling: &Calling) {
    let disposing = crate::testing::spawn(participant.dispose());

    while !disposing.is_finished() {
        calling.settle_unsubscribe(Ok(()));
        settle().await;
    }

    disposing.await.expect("joined");
}

// spec 15.21
#[tokio::test]
async fn reports_no_name_its_broker_refuses_to_let_go_as_its_server_s_transport_stops_once_its_link_was_lost()
 {
    for (is_lost, failure) in [
        (true, LET_GO_REFUSED),
        (true, LET_GO_LATE),
        (false, LET_GO_REFUSED),
        (false, LET_GO_LATE),
    ] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_unsubscribes: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, told) = served(&calling, None).await;
        let reported = reporting(&participant);
        let steps = stepping(&participant);
        let stopping = crate::testing::spawn(server.stop());

        until(|| calling.unsubscribing() == 1, "its name let go of").await;

        if is_lost {
            calling.inner.lose();
            until(
                || locked(&steps).ends_with(&["down".to_owned(), "up".to_owned()]),
                "its link lost and up again",
            )
            .await;
        }

        assert!(
            calling.settle_unsubscribe(Err(BrokerError::failed(failure))),
            "failed"
        );
        stopping.await.expect("joined").expect("stopped");
        settle().await;

        if is_lost {
            assert!(locked(&reported).is_empty(), "nothing reported: {failure}");
            assert!(
                locked(&told.errors).is_empty(),
                "nothing reported by its server"
            );
            assert_eq!(
                *locked(&steps),
                ["down", "up"],
                "its link lost and up, no report: {failure}"
            );
            assert!(participant.is_linked(), "up");
        } else {
            assert_eq!(*locked(&reported), [failure], "reported once");
            assert_eq!(
                locked(&told.errors)
                    .iter()
                    .map(|(error, _)| error.clone())
                    .collect::<Vec<_>>(),
                [failure],
                "reported once by its server"
            );
            assert_eq!(*locked(&steps), ["report"], "its report, once");
        }

        let_go_and_dispose(&participant, &calling).await;
    }
}

// spec 15.21
#[tokio::test]
async fn reports_once_a_name_its_broker_refuses_to_let_go_as_its_server_s_transport_stops_keeps_it_held_as_its_connections_end_and_lets_it_go_at_its_participant_s_stop()
 {
    for (is_connected, is_in_group) in [(false, false), (true, false), (true, true)] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_unsubscribes: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, _told) =
            served(&calling, is_in_group.then_some(u64::from(u16::MAX))).await;
        let client = if is_connected {
            Some(client_to(&broker, "client").await)
        } else {
            None
        };
        let reported = reporting(&participant);
        let steps = stepping(&participant);
        let stopping = crate::testing::spawn(server.stop());

        until(|| calling.unsubscribing() == 1, "its name let go of").await;
        assert!(
            calling.settle_unsubscribe(Err(BrokerError::failed(LET_GO_REFUSED))),
            "refused"
        );
        stopping.await.expect("joined").expect("stopped");
        settle().await;
        assert_eq!(*locked(&reported), [LET_GO_REFUSED], "reported once");
        assert_eq!(participant.names(), interop(), "held still");
        assert_eq!(gauge_of(&server, "names"), Some(1), "counted");

        if let Some((_, _, client_told)) = &client {
            until(
                || locked(&client_told.closes).len() == 1,
                "its connection's end",
            )
            .await;
            settle().await;
            assert_eq!(
                participant.names(),
                interop(),
                "held as its connection ends"
            );
            assert_eq!(gauge_of(&server, "names"), Some(1), "counted as it ends");
        }

        if is_in_group {
            // * an OPEN its broker hands the name is dropped and asks its let-go again
            let (late, heard) = opening_peer(&broker, ("late", 0xA400_0000_0000_0004)).await;

            until(|| calling.unsubscribing() == 1, "its let-go asked again").await;
            assert_eq!(heard.parcels(), Vec::<Parcel>::new());
            late.stop().await;
            assert!(
                calling.settle_unsubscribe(Err(BrokerError::failed(LET_GO_REFUSED))),
                "refused again"
            );
            settle().await;
        }

        assert_eq!(
            asked_of(&calling, UNSUBSCRIBE_NAME),
            if is_in_group { 2 } else { 1 },
            "its let-go asked"
        );
        assert_eq!(*locked(&reported), [LET_GO_REFUSED], "reported once");
        assert_eq!(participant.names(), interop(), "held still");
        assert_eq!(gauge_of(&server, "names"), Some(1), "counted still");
        assert_eq!(*locked(&steps), ["report"], "no names event");

        // * its participant's stop asks once more, and lets it go
        let restopping = crate::testing::spawn(participant.stop());

        until(
            || calling.unsubscribing() == 1,
            "its let-go asked once more",
        )
        .await;
        assert!(calling.settle_unsubscribe(Ok(())), "let go");
        restopping.await.expect("joined");
        assert_eq!(
            asked_of(&calling, UNSUBSCRIBE_NAME),
            if is_in_group { 3 } else { 2 },
            "asked once more"
        );
        assert_eq!(
            *locked(&steps),
            ["report", "let-go", "stopped"],
            "let go once, then stopped"
        );
        assert!(participant.names().is_empty(), "none held once stopped");

        if let Some((client_participant, _, _)) = client {
            client_participant.dispose().await;
        }

        let_go_and_dispose(&participant, &calling).await;
    }
}

// spec 15.21
#[tokio::test]
async fn serves_at_its_next_start_a_name_its_stop_could_not_let_go_asking_its_broker_for_it_again_and_lets_it_go_at_the_stop_after()
 {
    for is_granted in [true, false] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_names: true,
            holds_unsubscribes: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, told) = served(&calling, None).await;
        let reported = reporting(&participant);
        let steps = stepping(&participant);
        let stopping = crate::testing::spawn(server.stop());

        until(|| calling.unsubscribing() == 1, "its name let go of").await;
        assert!(
            calling.settle_unsubscribe(Err(BrokerError::failed(LET_GO_REFUSED))),
            "refused"
        );
        stopping.await.expect("joined").expect("stopped");

        // * its next start asks its broker for it again, a grant telling nothing
        let subscriptions = asked_of(&calling, SUBSCRIBE_NAME);
        let starting = crate::testing::spawn(server.start());

        until(|| calling.naming() == 1, "asked again").await;

        if !is_granted {
            assert!(
                calling.refuse_name(BrokerError::failed(
                    "its broker refused bead/s/interop: 0x80"
                )),
                "refused"
            );
            assert!(starting.await.expect("joined").is_err(), "its start failed");
            assert_eq!(participant.names(), interop(), "held still");
            assert_eq!(
                calling.unsubscribing(),
                1,
                "its let-go asked again as its start fails"
            );
            let_go_and_dispose(&participant, &calling).await;

            continue;
        }

        assert!(calling.grant_name(), "granted");
        starting.await.expect("joined").expect("started");
        settle().await;
        assert_eq!(
            asked_of(&calling, SUBSCRIBE_NAME),
            subscriptions + 1,
            "asked once at its start"
        );
        assert_eq!(*locked(&steps), ["report"], "its grant tells nothing");

        // * served: an OPEN accepted
        let (client_participant, _client, _client_told) = client_to(&broker, "client").await;

        until(|| locked(&told.opened).len() == 1, "told open").await;

        // * the stop after lets it go, after its CLOSE
        let before = calling.calls().len();
        let restopping = crate::testing::spawn(server.stop());

        until(|| calling.unsubscribing() == 1, "let go of again").await;
        assert!(calling.settle_unsubscribe(Ok(())), "let go");
        restopping.await.expect("joined").expect("stopped");
        settle().await;
        assert_eq!(
            calls_since(&calling, before)
                .iter()
                .filter(|call| !call.starts_with("publish") || call.contains("bead/i/client"))
                .take(2)
                .cloned()
                .collect::<Vec<_>>(),
            [UNSUBSCRIBE_NAME, "publish bead/i/client"],
            "its unsubscription, then its CLOSE"
        );
        assert_eq!(
            *locked(&steps),
            ["report", "let-go"],
            "let go once, after its CLOSE"
        );
        assert!(locked(&reported).len() == 1, "reported once in all");
        assert!(participant.names().is_empty(), "none held");
        assert_eq!(gauge_of(&server, "names"), Some(0), "none counted");
        client_participant.dispose().await;
        let_go_and_dispose(&participant, &calling).await;
    }
}

// spec 15.21: the name its broker granted let go of as that start fails, its participant's link kept
#[tokio::test]
async fn asks_no_name_of_a_server_whose_start_failed_as_its_participant_links_anew_and_serves_them_all_at_its_next_start()
 {
    for is_linked_first in [true, false] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let participant = BrokerParticipant::new(
            Arc::<Calling>::clone(&calling),
            &BrokerParticipantOptions::default(),
        )
        .expect("a participant");
        let server = participant
            .server(&BrokerTransportServerOptions::new(["interop", "echo"]))
            .expect("a server");

        if is_linked_first {
            participant.start().await.expect("linked");
        }

        let failing = crate::testing::spawn(server.start());

        until(|| calling.naming() == 2, "each name asked").await;
        assert!(calling.grant_name(), "the first granted");
        until(|| gauge_of(&server, "names") == Some(1), "the first held").await;
        assert!(
            calling.refuse_name(BrokerError::failed("its broker refused bead/s/echo: 0x87")),
            "the second refused"
        );
        assert!(failing.await.expect("joined").is_err(), "its start failed");
        until(|| participant.names().is_empty(), "none held").await;
        assert!(participant.is_linked(), "its participant's link kept");

        // * its participant linked anew: it asks none
        participant.stop().await;

        let asked = asked_of_names(&calling);

        participant.start().await.expect("linked anew");
        crate::testing::rest(Duration::from_secs(3)).await;
        assert_eq!(asked_of_names(&calling), asked, "no name asked");

        // * its own next start: every one
        let starting = crate::testing::spawn(server.start());

        until(|| calling.naming() == 2, "each name asked again").await;
        assert!(calling.grant_name() && calling.grant_name(), "granted");
        starting.await.expect("joined").expect("started");
        assert_eq!(asked_of_names(&calling), asked + 2, "each asked once");
        assert_eq!(gauge_of(&server, "names"), Some(2), "each held");
        participant.dispose().await;
    }
}

// spec 15.21
#[tokio::test]
async fn waits_at_its_start_for_a_name_s_subscription_its_stop_met_then_asks_that_name_again() {
    for is_granted in [true, false] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_names: true,
            holds_unsubscribes: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, _told) = served(&calling, Some(1)).await;
        let (client_participant, _client, _client_told) = client_to(&broker, "client").await;

        // * full: let go; then its client gone, its rejoin's subscription held
        until(|| calling.unsubscribing() == 1, "let go at the fill").await;
        assert!(calling.settle_unsubscribe(Ok(())), "let go");
        until(|| participant.names().is_empty(), "none held").await;

        let subscriptions = asked_of(&calling, SUBSCRIBE_NAME);

        client_participant.stop().await;
        until(|| calling.naming() == 1, "its rejoin's subscription held").await;

        // * its stop meets it, its let-go refused first, and settles
        let reported = reporting(&participant);
        let steps = stepping(&participant);
        let stopping = crate::testing::spawn(server.stop());

        until(|| calling.unsubscribing() == 1, "its name let go of").await;
        assert!(
            calling.settle_unsubscribe(Err(BrokerError::failed(LET_GO_REFUSED))),
            "refused"
        );
        stopping.await.expect("joined").expect("stopped");

        // * its start waits for that subscription's answer
        let starting = crate::testing::spawn(server.start());

        settle().await;
        assert_eq!(
            asked_of(&calling, SUBSCRIBE_NAME),
            subscriptions + 1,
            "nothing asked before its answer"
        );

        if is_granted {
            assert!(calling.grant_name(), "granted");
        } else {
            assert!(
                calling.refuse_name(BrokerError::failed(
                    "its broker refused bead/s/interop: 0x80"
                )),
                "refused"
            );
        }

        until(|| calling.naming() == 1, "asked again at its start").await;
        assert!(calling.grant_name(), "granted at its start");
        starting.await.expect("joined").expect("started");
        settle().await;
        assert_eq!(
            asked_of(&calling, SUBSCRIBE_NAME),
            subscriptions + 2,
            "two subscriptions asked in all"
        );
        assert_eq!(*locked(&reported), [LET_GO_REFUSED], "its let-go reported");
        assert_eq!(*locked(&steps), ["report", "held"], "held, told once");
        assert_eq!(participant.names(), interop(), "held");
        assert_eq!(gauge_of(&server, "names"), Some(1), "counted");
        let_go_and_dispose(&participant, &calling).await;
    }
}

// spec 15.21
#[tokio::test]
async fn reports_once_a_name_its_broker_refuses_to_let_go_as_its_server_s_transport_stops_while_its_participant_links_anew()
 {
    for is_granted in [true, false] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_names: true,
            holds_unsubscribes: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, told) = served(&calling, None).await;
        let reported = reporting(&participant);
        let steps = stepping(&participant);

        // * its link lost: the relink's subscription of its name held
        calling.inner.lose();
        until(|| calling.naming() == 1, "its relink's subscription held").await;

        // * its stop meets it, its let-go asked on the new link and refused before the SUBACK
        let stopping = crate::testing::spawn(server.stop());

        until(|| calling.unsubscribing() == 1, "its name let go of").await;
        assert!(
            calling.settle_unsubscribe(Err(BrokerError::failed(LET_GO_REFUSED))),
            "refused"
        );
        stopping.await.expect("joined").expect("stopped");

        if is_granted {
            assert!(calling.grant_name(), "granted");
        } else {
            assert!(
                calling.refuse_name(BrokerError::failed(
                    "its broker refused bead/s/interop: 0x80"
                )),
                "refused"
            );
        }

        until(|| participant.is_linked(), "up").await;
        settle().await;
        assert_eq!(*locked(&reported), [LET_GO_REFUSED], "reported once");
        assert_eq!(locked(&told.errors).len(), 1, "reported once by its server");

        if is_granted {
            assert_eq!(
                *locked(&steps),
                ["down", "report", "held", "up"],
                "reported, then held once"
            );
            assert_eq!(participant.names(), interop(), "held");
            assert_eq!(gauge_of(&server, "names"), Some(1), "counted");
        } else {
            assert_eq!(
                *locked(&steps),
                ["down", "report", "up"],
                "reported, no names event"
            );
            assert!(participant.names().is_empty(), "none held");
            assert_eq!(gauge_of(&server, "names"), Some(0), "none counted");
        }

        let_go_and_dispose(&participant, &calling).await;
    }
}

// spec 15.21
#[tokio::test]
async fn asks_again_the_let_go_of_a_name_its_stopped_server_s_transport_drops_an_open_to_and_tells_it_once_let_go()
 {
    for is_granted in [true, false] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_unsubscribes: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, _told) = served(&calling, Some(u64::from(u16::MAX))).await;
        let reported = reporting(&participant);
        let steps = stepping(&participant);
        let stopping = crate::testing::spawn(server.stop());

        until(|| calling.unsubscribing() == 1, "its name let go of").await;
        assert!(
            calling.settle_unsubscribe(Err(BrokerError::failed(LET_GO_REFUSED))),
            "refused"
        );
        stopping.await.expect("joined").expect("stopped");

        let received = Arc::new(AtomicUsize::new(0));
        let receiving = Arc::clone(&received);

        participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
            if event.direction == Some(DebugDirection::Rx) && event.kind.as_deref() == Some("OPEN")
            {
                receiving.fetch_add(1, Ordering::SeqCst);
            }
        }));

        // * the first OPEN asks the let-go and the next one asks nothing while it is under way
        let (first, first_heard) = opening_peer(&broker, ("first", 0xA400_0000_0000_0004)).await;

        until(|| calling.unsubscribing() == 1, "its let-go asked again").await;

        let (second, second_heard) = opening_peer(&broker, ("second", 0xA400_0000_0000_0005)).await;

        until(|| received.load(Ordering::SeqCst) == 2, "both OPENs taken").await;
        idle(&participant).await;
        assert_eq!(first_heard.parcels(), Vec::<Parcel>::new());
        assert_eq!(second_heard.parcels(), Vec::<Parcel>::new());
        first.stop().await;
        second.stop().await;
        assert_eq!(asked_of(&calling, UNSUBSCRIBE_NAME), 2, "two let-gos asked");

        if is_granted {
            assert!(calling.settle_unsubscribe(Ok(())), "let go");
            settle().await;
            assert_eq!(*locked(&steps), ["report", "let-go"], "let go once");
            assert!(participant.names().is_empty(), "none held");
            assert_eq!(gauge_of(&server, "names"), Some(0), "none counted");
        } else {
            assert!(
                calling.settle_unsubscribe(Err(BrokerError::failed(LET_GO_REFUSED))),
                "refused again"
            );
            settle().await;
            assert_eq!(*locked(&steps), ["report"], "nothing told");
            assert_eq!(participant.names(), interop(), "held still");
        }

        assert_eq!(*locked(&reported), [LET_GO_REFUSED], "reported once");
        let_go_and_dispose(&participant, &calling).await;
    }
}

// spec 15.18
#[tokio::test]
async fn asks_again_at_its_group_s_next_fill_the_let_go_of_a_name_its_broker_refused_to_let_go_at_maximum_connections()
 {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_unsubscribes: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let (participant, server, _told) = served(&calling, Some(1)).await;
    let reported = reporting(&participant);
    let steps = stepping(&participant);
    let subscriptions = asked_of(&calling, SUBSCRIBE_NAME);

    // * full: its let-go refused, reported, the name held
    let (first, _client, _first_told) = client_to(&broker, "first").await;

    until(|| calling.unsubscribing() == 1, "let go at the fill").await;
    assert!(
        calling.settle_unsubscribe(Err(BrokerError::failed(LET_GO_REFUSED))),
        "refused"
    );
    until(|| locked(&reported).len() == 1, "reported").await;
    assert_eq!(participant.names(), interop(), "held");

    // * still full: an OPEN refused 503 asks its let-go again, refused, not reported again
    refused_503(&broker, ("second", 0xA400_0000_0000_0005)).await;
    until(|| calling.unsubscribing() == 1, "its let-go asked again").await;
    assert!(
        calling.settle_unsubscribe(Err(BrokerError::failed(LET_GO_REFUSED))),
        "refused again"
    );
    settle().await;

    // * its first client gone: its subscription asked again, a grant telling nothing
    first.stop().await;
    until(
        || asked_of(&calling, SUBSCRIBE_NAME) == subscriptions + 1,
        "asked again below the bound",
    )
    .await;
    settle().await;

    // * a third client fills it again: its let-go asked, granted, and told once
    let (third, _client, _third_told) = client_to(&broker, "third").await;

    until(|| calling.unsubscribing() == 1, "let go at the next fill").await;
    assert!(calling.settle_unsubscribe(Ok(())), "let go");
    until(|| participant.names().is_empty(), "none held").await;
    settle().await;
    assert_eq!(
        asked_of(&calling, UNSUBSCRIBE_NAME),
        3,
        "three let-gos asked"
    );
    assert_eq!(
        asked_of(&calling, SUBSCRIBE_NAME),
        subscriptions + 1,
        "one subscription asked"
    );
    assert_eq!(*locked(&reported), [LET_GO_REFUSED], "reported once");
    assert_eq!(*locked(&steps), ["report", "let-go"], "let go once");
    assert_eq!(gauge_of(&server, "names"), Some(0), "none counted");
    third.dispose().await;
    let_go_and_dispose(&participant, &calling).await;
}

// ── What a link was asked, settled as its participant hears it end (spec 15.21) ───────────────

// grants the subscription to a server's name its participant asked last, its broker's word: its
// next link's, what a lost link asked held still
fn grant_last_name(calling: &Calling) -> bool {
    let grant = locked(&calling.names).pop();

    grant.is_some_and(|grant| grant.send(Ok(())).is_ok())
}

// spec 15.21
#[tokio::test]
async fn settles_its_server_s_transport_s_stop_once_its_participant_hears_the_link_that_asked_its_let_go_lost_and_starts_it_again_before_that_answer_comes()
 {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_unsubscribes: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let (participant, server, _told) = served(&calling, None).await;
    let reported = reporting(&participant);
    let steps = stepping(&participant);
    let stopping = crate::testing::spawn(server.stop());

    until(|| calling.unsubscribing() == 1, "its let-go held").await;
    calling.inner.lose();
    until(
        || locked(&steps).ends_with(&["down".to_owned(), "up".to_owned()]),
        "its link lost and up again",
    )
    .await;

    // * settled by the loss, its let-go's answer still held
    until(|| stopping.is_finished(), "its stop settled").await;
    stopping.await.expect("joined").expect("stopped");

    let starting = crate::testing::spawn(server.start());

    until(|| starting.is_finished(), "its start settled").await;
    starting.await.expect("joined").expect("started");
    assert_eq!(participant.names(), interop(), "held on its next link");
    assert_eq!(
        gauge_of(&server, "names"),
        Some(1),
        "counted on its next link"
    );

    // ! the lost link's word: it holds, tells and reports nothing
    assert!(calling.settle_unsubscribe(Ok(())), "its lost link's let-go");
    idle(&participant).await;
    assert!(locked(&reported).is_empty(), "nothing reported");
    assert_eq!(*locked(&steps), ["down", "up", "held"], "told");
    assert_eq!(participant.names(), interop(), "held still");
    assert_eq!(gauge_of(&server, "names"), Some(1), "counted still");

    // * served on its next link: its broker still routes the name to it
    let (client_participant, _client, _client_told) = client_to(&broker, "client").await;

    client_participant.dispose().await;
    let_go_and_dispose(&participant, &calling).await;
}

// spec 15.21
#[tokio::test]
async fn settles_started_a_server_s_start_made_as_its_participant_connects_anew_and_serves_its_names_at_that_link()
 {
    for is_granted in [true, false] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds: Some(1),
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, told) = served(&calling, None).await;

        server.stop().await.expect("stopped");

        let reported = reporting(&participant);
        let steps = stepping(&participant);
        let mark = locked(&calling.calls).len();

        calling.inner.lose();
        until(|| calling.holding() == 1, "its next start held").await;
        let starting = crate::testing::spawn(server.start());

        until(|| starting.is_finished(), "started before the link").await;
        starting.await.expect("joined").expect("started");
        assert_eq!(server.ready_state(), ReadyState::Open);
        assert_eq!(locked(&calling.calls)[mark..], ["start"]);
        assert!(participant.names().is_empty());

        assert!(calling.release(), "its next start released");
        until(|| calling.naming() == 1, "the next link asks the name").await;
        assert_eq!(
            locked(&calling.calls)[mark..],
            [
                "start",
                "subscribe bead/i/server",
                "subscribe bead/s/interop"
            ]
        );
        assert!(!participant.is_linked(), "up waits for the name");

        if is_granted {
            assert!(calling.grant_name(), "the name granted");
        } else {
            assert!(calling.refuse_name(BrokerError::failed("the broker refuses")));
        }
        until(|| participant.is_linked(), "its link up again").await;
        idle(&participant).await;

        assert_eq!(server.ready_state(), ReadyState::Open);
        assert!(locked(&reported).is_empty());
        if is_granted {
            assert_eq!(participant.names(), interop());
            assert!(locked(&told.errors).is_empty());
            assert_eq!(*locked(&steps), ["down", "held", "up"]);
            let (client, _, _) = client_to(&broker, "client").await;

            client.dispose().await;
        } else {
            assert!(participant.names().is_empty());
            assert_eq!(locked(&told.errors).len(), 1);
            assert_eq!(*locked(&steps), ["down", "report", "up"]);
        }
        participant.dispose().await;
    }

    let broker = broker();
    let calling = Arc::new(Calling {
        holds: Some(1),
        holds_unsubscribes: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let (participant, server, _told) = served(&calling, None).await;
    let disposing = crate::testing::spawn(server.dispose());

    until(|| calling.unsubscribing() == 1, "the let-go held").await;
    calling.inner.lose();
    until(|| calling.holding() == 1, "the next link's start held").await;
    disposing.await.expect("joined").expect("disposed");

    let replacement = participant
        .server(&BrokerTransportServerOptions {
            is_in_group: Some(true),
            ..BrokerTransportServerOptions::new(["interop"])
        })
        .expect("the name was given back");
    let starting = crate::testing::spawn(replacement.start());
    until(|| starting.is_finished(), "started before the link").await;
    starting.await.expect("joined").expect("started");
    assert_eq!(replacement.ready_state(), ReadyState::Open);
    assert_eq!(locked(&calling.name_subscriptions).len(), 1);
    assert!(calling.release());
    until(|| participant.is_linked(), "the next link up").await;
    assert_eq!(
        *locked(&calling.name_subscriptions),
        [
            ("interop".to_owned(), None),
            ("interop".to_owned(), Some("interop".to_owned()))
        ]
    );
    assert_eq!(participant.names(), interop());
    let_go_and_dispose(&participant, &calling).await;
}

// spec 15.21
#[tokio::test]
async fn settles_started_its_server_s_transport_s_start_once_its_participant_hears_the_link_that_asked_its_subscription_lost_and_stops_it_before_that_answer_comes()
 {
    // * a late grant: its start settled started by the loss, its name held on the next link
    {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, _told) = served(&calling, None).await;

        server.stop().await.expect("stopped");

        let reported = reporting(&participant);
        let steps = stepping(&participant);
        let starting = crate::testing::spawn(server.start());

        until(|| calling.naming() == 1, "its subscription held").await;
        calling.inner.lose();
        until(
            || calling.naming() == 2,
            "its next link's subscription held",
        )
        .await;
        assert!(grant_last_name(&calling), "granted on its next link");
        until(
            || locked(&steps).ends_with(&["up".to_owned()]),
            "its link up again",
        )
        .await;
        until(|| starting.is_finished(), "a late grant: its start settled").await;
        starting.await.expect("joined").expect("started");
        assert_eq!(participant.names(), interop(), "a late grant: held");
        assert_eq!(gauge_of(&server, "names"), Some(1), "a late grant: counted");

        let stopping = crate::testing::spawn(server.stop());

        until(|| stopping.is_finished(), "a late grant: its stop settled").await;
        stopping.await.expect("joined").expect("stopped");

        // ! the lost link's word: it holds, tells and reports nothing
        assert!(calling.grant_name(), "its lost link's grant");
        idle(&participant).await;
        assert!(
            locked(&reported).is_empty(),
            "a late grant: nothing reported"
        );
        assert_eq!(
            *locked(&steps),
            ["down", "held", "up", "let-go"],
            "a late grant: told"
        );
        assert!(participant.names().is_empty(), "a late grant: let go");
        assert_eq!(
            gauge_of(&server, "names"),
            Some(0),
            "a late grant: none counted"
        );
        participant.dispose().await;
    }

    // * the loss's own failure, as an adapter gives it once it told its link down
    {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, _told) = served(&calling, None).await;

        server.stop().await.expect("stopped");

        let reported = reporting(&participant);
        let steps = stepping(&participant);
        let starting = crate::testing::spawn(server.start());

        until(|| calling.naming() == 1, "its subscription held").await;
        calling.inner.lose();
        until(
            || locked(&steps).contains(&"down".to_owned()),
            "its link lost",
        )
        .await;
        assert!(
            calling.refuse_name(BrokerError::failed("the link of server is not up")),
            "failed with its loss"
        );
        until(|| starting.is_finished(), "its loss: its start settled").await;
        starting.await.expect("joined").expect("started");
        until(
            || calling.naming() == 1,
            "its next link's subscription held",
        )
        .await;
        assert!(calling.grant_name(), "granted on its next link");
        until(
            || locked(&steps).ends_with(&["up".to_owned()]),
            "its link up again",
        )
        .await;
        idle(&participant).await;
        assert!(locked(&reported).is_empty(), "its loss: nothing reported");
        assert_eq!(*locked(&steps), ["down", "held", "up"], "its loss: told");
        assert_eq!(
            participant.names(),
            interop(),
            "its loss: held on its next link"
        );
        participant.dispose().await;
    }

    // * linking: its relink's subscription held, and its link lost again before up
    {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, _told) = served(&calling, None).await;
        let reported = reporting(&participant);
        let steps = stepping(&participant);

        calling.inner.lose();
        until(|| calling.naming() == 1, "its relink's subscription held").await;
        calling.inner.lose();
        until(
            || calling.naming() == 2,
            "its next relink's subscription held",
        )
        .await;
        assert!(grant_last_name(&calling), "granted on its last link");
        until(
            || locked(&steps).ends_with(&["up".to_owned()]),
            "linking: up while the lost link's answer is held",
        )
        .await;
        assert_eq!(
            calling.naming(),
            1,
            "linking: the lost link's answer held still"
        );

        let stopping = crate::testing::spawn(server.stop());

        until(|| stopping.is_finished(), "linking: its stop settled").await;
        stopping.await.expect("joined").expect("stopped");

        // ! the lost link's word: it holds, tells and reports nothing
        assert!(calling.grant_name(), "its lost link's grant");
        idle(&participant).await;
        assert!(locked(&reported).is_empty(), "linking: nothing reported");
        assert_eq!(
            *locked(&steps),
            ["down", "held", "up", "let-go"],
            "linking: told"
        );
        assert!(participant.names().is_empty(), "linking: let go");
        participant.dispose().await;
    }
}

// spec 15.21
#[tokio::test]
async fn settles_its_stop_once_it_hears_its_link_lost_as_it_awaits_its_broker_s_word_on_a_name() {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_unsubscribes: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let (participant, _server, _told) = served(&calling, None).await;
    let reported = reporting(&participant);
    let steps = stepping(&participant);
    let stopping = crate::testing::spawn(participant.stop());

    until(|| calling.unsubscribing() == 1, "its let-go held").await;
    calling.inner.lose();

    // * settled by the loss, its let-go's answer still held
    until(|| stopping.is_finished(), "its stop settled").await;
    stopping.await.expect("joined");
    assert_eq!(*locked(&steps), ["stopped"], "stopped");

    // ! the lost link's word: it holds, tells and reports nothing
    assert!(calling.settle_unsubscribe(Ok(())), "its lost link's let-go");
    idle(&participant).await;
    assert!(locked(&reported).is_empty(), "nothing reported");
    assert_eq!(*locked(&steps), ["stopped"], "told");
    assert!(participant.names().is_empty(), "none held");
    participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn settles_started_a_server_s_start_whose_subscription_its_stop_met_once_that_stop_ended_its_link_though_its_adapter_never_answered()
 {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_names: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let (participant, server, _told) = served(&calling, None).await;

    server.stop().await.expect("stopped");

    let reported = reporting(&participant);
    let steps = stepping(&participant);
    let starting = crate::testing::spawn(server.start());

    until(|| calling.naming() == 1, "its subscription held").await;

    // * its let-go answers: its stop ends its link, its subscription's answer still held
    let stopping = crate::testing::spawn(participant.stop());

    until(|| stopping.is_finished(), "its stop settled").await;
    stopping.await.expect("joined");
    until(
        || starting.is_finished(),
        "its start settled once its stop ended its link",
    )
    .await;
    starting.await.expect("joined").expect("started");
    assert!(locked(&reported).is_empty(), "nothing reported");
    assert_eq!(*locked(&steps), ["stopped"], "stopped");

    // ! the ended link's word: it holds, tells and reports nothing
    assert!(calling.grant_name(), "its ended link's grant");
    idle(&participant).await;
    assert!(
        locked(&reported).is_empty(),
        "nothing reported once answered"
    );
    assert_eq!(*locked(&steps), ["stopped"], "told");
    assert!(participant.names().is_empty(), "none held");
    participant.dispose().await;
}

// ── A link that connects until up (spec 15.18, 15.21) ─────────────────────────────────────────

// a broker on a clock the test steps, and that clock
fn stepped() -> (Arc<SteppingClock>, MemoryBroker) {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let broker = MemoryBroker::new(&MemoryBrokerOptions {
        clock: Some(shared),
        ..MemoryBrokerOptions::default()
    })
    .expect("a broker");

    (clock, broker)
}

// what its trace tells, a line each, in order: its link's transitions, its names, its reports, each
// OPEN it hears, by its id and its verdict, and each ACCEPT, REFUSE or RESET it sends, by the id of
// the inbox it goes to (debugging 13.5, 13.6)
fn told_of(participant: &BrokerParticipant) -> Arc<Mutex<Vec<String>>> {
    let told: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&told);

    participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
        let line = match (event.event, event.direction, event.kind.as_deref()) {
            ("link", ..) => event.state.map(|state| format!("link {state}")),
            ("names", ..) => event.name.as_ref().map(|name| {
                format!(
                    "{name} {}",
                    if event.is_held == Some(true) {
                        "held"
                    } else {
                        "let go"
                    }
                )
            }),
            ("report", ..) => event
                .report
                .as_ref()
                .map(|report| format!("report {report}")),
            ("parcel", Some(DebugDirection::Rx), Some("OPEN")) => Some(format!(
                "rx OPEN {} {}",
                event.id.as_deref().unwrap_or_default(),
                event.verdict.map_or("", ParcelVerdict::as_str)
            )),
            ("parcel", Some(DebugDirection::Tx), Some(kind @ ("ACCEPT" | "REFUSE" | "RESET"))) => {
                Some(format!(
                    "tx {kind} {}",
                    event
                        .topic
                        .as_ref()
                        .and_then(|topic| topic.get(2))
                        .map_or("", String::as_str)
                ))
            }
            _ => None,
        };

        if let Some(line) = line {
            locked(&hearing).push(line);
        }
    }));

    told
}

// a transition of its link its trace tells: its state, the incarnation it names, and the ordinals
// of the connections it ended
type Transition = (&'static str, String, Option<Vec<u64>>);

fn transitions_of(participant: &BrokerParticipant) -> Arc<Mutex<Vec<Transition>>> {
    let told: Arc<Mutex<Vec<Transition>>> = Arc::default();
    let hearing = Arc::clone(&told);

    participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
        if event.event == "link"
            && let Some(state) = event.state
        {
            locked(&hearing).push((
                state,
                event.incarnation.clone().unwrap_or_default(),
                event.ended.clone(),
            ));
        }
    }));

    told
}

fn states_of(transitions: &Mutex<Vec<Transition>>) -> Vec<&'static str> {
    locked(transitions)
        .iter()
        .map(|(state, ..)| *state)
        .collect()
}

// its incarnation, as its trace names it
fn incarnation_of(participant: &BrokerParticipant) -> String {
    format!("{:032x}", participant.incarnation())
}

// a participant of the id `server` over `calling`, on `clock`, reconnecting at once, `attempts`
// times at most where given
fn server_over(
    calling: &Arc<Calling>,
    (clock, attempts): (&Arc<SteppingClock>, Option<u32>),
) -> BrokerParticipant {
    let clock: SharedClock = Arc::<SteppingClock>::clone(clock);

    BrokerParticipant::new(
        Arc::<Calling>::clone(calling),
        &BrokerParticipantOptions {
            clock: Some(clock),
            reconnect: Some(TransportClientReconnectOptions {
                maximum_attempts: attempts,
                ..immediately()
            }),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant")
}

// starts `server`, its `names` names, each `calling` holds granted once all are asked
async fn started_holding(server: &BrokerTransportServer, (calling, names): (&Calling, usize)) {
    let starting = crate::testing::spawn(server.start());

    until(|| calling.naming() == names, "its names asked").await;

    for _ in 0..names {
        assert!(calling.grant_name(), "granted");
    }

    starting.await.expect("joined").expect("started");
}

// a client's transport of a participant of `id`'s, on `clock`
fn client_on(
    broker: &MemoryBroker,
    (id, clock): (&str, &Arc<SteppingClock>),
) -> (BrokerParticipant, BrokerTransportClient) {
    let clock: SharedClock = Arc::<SteppingClock>::clone(clock);
    let participant = participant_of(
        &adapter_of(broker, id),
        &BrokerParticipantOptions {
            clock: Some(clock),
            ..BrokerParticipantOptions::default()
        },
    );
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    (participant, client)
}

// a connect to `name`, given `seconds` to open
fn within(name: &str, seconds: u64) -> BrokerTransportClientConnectOptions {
    let mut options = BrokerTransportClientConnectOptions::new(name);

    options.timeout = Some(Duration::from_secs(seconds));
    options
}

// a server's transport serving as `options` says over `calling`, which holds each name's
// subscription, on `clock`, reconnecting `attempts` times at most where given; started, then its
// link lost, its relink's subscription of its one name held: its participant, its transport, and
// what its trace tells from that loss on
async fn relinking_server(
    (calling, clock): (&Arc<Calling>, &Arc<SteppingClock>),
    (options, attempts): (&BrokerTransportServerOptions, Option<u32>),
) -> (
    BrokerParticipant,
    BrokerTransportServer,
    Arc<Mutex<Vec<String>>>,
) {
    let participant = server_over(calling, (clock, attempts));
    let server = participant.server(options).expect("a server");

    started_holding(&server, (calling, 1)).await;

    let told = told_of(&participant);

    calling.inner.lose();
    until(|| calling.naming() == 1, "its relink's subscription held").await;
    idle(&participant).await;

    (participant, server, told)
}

// lets pass the second a participant waits behind a link lost before its up
async fn passed(clock: &SteppingClock) {
    until(
        || clock.dues().contains(&Duration::from_secs(1)),
        "its wait behind a link lost before its up",
    )
    .await;
    clock.advance(Duration::from_secs(1)).await;
}

fn has_told(told: &Mutex<Vec<String>>, line: &str) -> bool {
    locked(told).iter().any(|told| told == line)
}

fn count_told(told: &Mutex<Vec<String>>, line: &str) -> usize {
    locked(told).iter().filter(|told| *told == line).count()
}

const SERVER_TAKEN_OVER: &str = "the link of server was taken over by another link of its id";
const RECONNECTION_CANCELLED: &str =
    "the link of server went down, and its reconnection ended: the reconnection was cancelled";
const REFUSED_BUSY: &str = "the server refused the connection: 503 busy";

// spec 15.21
#[tokio::test]
async fn ends_a_reconnection_bounded_to_one_attempt_by_one_that_brings_no_link_after_a_link_lost_again_as_it_subscribes_its_names_telling_its_link_down_once_and_holding_no_name()
 {
    let (clock, broker) = stepped();
    let calling = Arc::new(Calling {
        holds_names: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = server_over(&calling, (&clock, Some(1)));
    let server = participant
        .server(&BrokerTransportServerOptions::new(["alpha", "beta"]))
        .expect("a server");
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    started_holding(&server, (&calling, 2)).await;

    let reported = reporting(&participant);
    let told = told_of(&participant);

    // * alpha granted on its relink, beta held, and a connect that awaits its link
    calling.inner.lose();
    until(|| calling.naming() == 2, "its relink's names asked").await;
    assert!(calling.grant_name(), "alpha granted");

    let connecting = crate::testing::spawn(client.connect(&within("alpha", 60)));

    idle(&participant).await;
    assert!(!connecting.is_finished(), "its connect awaits its link");

    // its link lost again, then its broker takes none: its one attempt fails, and its reconnection ends
    calling.refusing_starts.store(true, Ordering::SeqCst);
    calling.inner.lose();
    passed(&clock).await;
    until(
        || !locked(&reported).is_empty(),
        "its reconnection's end reported",
    )
    .await;
    idle(&participant).await;

    let ended = "the link of server went down, and 1 attempts did not bring it back";

    assert_eq!(*locked(&reported), [ended], "reported once");
    assert!(connecting.is_finished(), "its connect failed at once");
    let connected = connecting.await.expect("joined");
    assert!(
        matches!(connected, Err(TransportError::Connect(_))),
        "its connect fails as a connect error"
    );
    assert_eq!(
        error_of(connected),
        ended,
        "its connect fails in the report's words"
    );
    assert_eq!(
        *locked(&told),
        ["link down".to_owned(), format!("report {ended}")],
        "its link told down once, and no name"
    );
    assert!(!participant.is_linked(), "down");
    assert!(participant.names().is_empty(), "no name held");
    assert_eq!(gauge_of(&server, "names"), Some(0), "none counted");

    // ! beta's answer, of a lost link: nothing more
    assert!(calling.grant_name(), "beta answered");
    idle(&participant).await;
    assert_eq!(locked(&told).len(), 2, "nothing more told");
    participant.dispose().await;
}

// spec 15.18, 15.21
#[tokio::test]
async fn holds_an_open_its_broker_hands_it_as_its_participant_subscribes_its_names_anew_and_answers_it_once_its_link_is_up_though_that_link_was_lost_first()
 {
    let options = BrokerTransportServerOptions::new(["interop"]);

    // a: one OPEN held, then answered once its link is up
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, told) =
            relinking_server((&calling, &clock), (&options, None)).await;
        let (client_participant, client) = client_on(&broker, ("client", &clock));
        let connecting = crate::testing::spawn(client.connect(&within("interop", 60)));

        until(
            || has_told(&told, "rx OPEN client taken"),
            "a: its OPEN heard",
        )
        .await;
        idle(&participant).await;
        assert!(!connecting.is_finished(), "a: its connect under way");
        assert_eq!(
            *locked(&told),
            ["link down", "rx OPEN client taken"],
            "a: neither accepted nor refused"
        );
        assert_eq!(
            gauge_of(&server, "connections"),
            Some(0),
            "a: no connection"
        );
        assert_eq!(gauge_of(&server, "halfOpen"), Some(1), "a: one half-open");
        assert!(calling.grant_name(), "a: granted");
        connecting
            .await
            .expect("joined")
            .expect("a: its connect opens");
        assert_eq!(
            *locked(&told),
            [
                "link down",
                "rx OPEN client taken",
                "interop held",
                "link up",
                "tx ACCEPT client"
            ],
            "a: answered once its link is up"
        );
        client_participant.dispose().await;
        participant.dispose().await;
    }

    // b: its link lost again before up keeps the OPEN for its next link
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, told) =
            relinking_server((&calling, &clock), (&options, None)).await;
        let (client_participant, client) = client_on(&broker, ("client", &clock));
        let connecting = crate::testing::spawn(client.connect(&within("interop", 60)));

        until(
            || has_told(&told, "rx OPEN client taken"),
            "b: its OPEN heard",
        )
        .await;
        calling.inner.lose();
        passed(&clock).await;
        until(
            || calling.naming() == 2,
            "b: its next relink's subscription held",
        )
        .await;
        idle(&participant).await;
        assert!(!connecting.is_finished(), "b: its connect under way");
        assert_eq!(
            *locked(&told),
            ["link down", "rx OPEN client taken"],
            "b: one down only"
        );
        assert_eq!(
            gauge_of(&server, "halfOpen"),
            Some(1),
            "b: one half-open still"
        );
        assert!(grant_last_name(&calling), "b: granted on its next link");
        connecting
            .await
            .expect("joined")
            .expect("b: its connect opens");
        assert_eq!(
            *locked(&told),
            [
                "link down",
                "rx OPEN client taken",
                "interop held",
                "link up",
                "tx ACCEPT client"
            ],
            "b: answered once its next link is up"
        );
        assert!(calling.grant_name(), "b: its lost link's answer");
        client_participant.dispose().await;
        participant.dispose().await;
    }

    // c: the OPENs held answered in the order they came, before one that comes after up
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, _server, told) =
            relinking_server((&calling, &clock), (&options, None)).await;
        let (first_participant, first) = client_on(&broker, ("first", &clock));
        let (second_participant, second) = client_on(&broker, ("second", &clock));
        let (third_participant, third) = client_on(&broker, ("third", &clock));
        let first_connecting = crate::testing::spawn(first.connect(&within("interop", 60)));

        until(
            || has_told(&told, "rx OPEN first taken"),
            "c: the first OPEN heard",
        )
        .await;

        let second_connecting = crate::testing::spawn(second.connect(&within("interop", 60)));

        until(
            || has_told(&told, "rx OPEN second taken"),
            "c: the second OPEN heard",
        )
        .await;
        assert!(calling.grant_name(), "c: granted");
        first_connecting
            .await
            .expect("joined")
            .expect("c: the first opens");
        second_connecting
            .await
            .expect("joined")
            .expect("c: the second opens");
        third
            .connect(&within("interop", 60))
            .await
            .expect("c: the third opens");
        assert_eq!(
            *locked(&told),
            [
                "link down",
                "rx OPEN first taken",
                "rx OPEN second taken",
                "interop held",
                "link up",
                "tx ACCEPT first",
                "tx ACCEPT second",
                "rx OPEN third taken",
                "tx ACCEPT third"
            ],
            "c: in the order they came"
        );
        first_participant.dispose().await;
        second_participant.dispose().await;
        third_participant.dispose().await;
        participant.dispose().await;
    }

    // d: an OPEN held past its connect's time and its accept timeout, answered all the same
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, told) =
            relinking_server((&calling, &clock), (&options, None)).await;
        let (client_participant, client) = client_on(&broker, ("client", &clock));
        let client_told = told_of(&client_participant);
        let connecting = crate::testing::spawn(client.connect(&within("interop", 1)));

        until(
            || has_told(&told, "rx OPEN client taken"),
            "d: its OPEN heard",
        )
        .await;
        until(
            || clock.dues().contains(&Duration::from_secs(1)),
            "d: its connect's time armed",
        )
        .await;
        clock.advance(Duration::from_secs(1)).await;

        let failed = connecting
            .await
            .expect("joined")
            .expect_err("d: its connect failed");

        assert_eq!(failure_of(&failed).0, "timed out", "d: timed out");

        // * past its accept timeout and a second: a held OPEN is never forgotten by time
        clock
            .advance(crate::broker::transport_server::ACCEPT_TIMEOUT + Duration::from_secs(1))
            .await;
        idle(&participant).await;
        assert_eq!(gauge_of(&server, "halfOpen"), Some(1), "d: held still");
        assert!(calling.grant_name(), "d: granted");
        until(
            || has_told(&client_told, "tx RESET server"),
            "d: its client's participant resets its pair",
        )
        .await;
        until(
            || gauge_of(&server, "halfOpen") == Some(0),
            "d: its half-open connection let go",
        )
        .await;
        assert_eq!(
            *locked(&told),
            [
                "link down",
                "rx OPEN client taken",
                "interop held",
                "link up",
                "tx ACCEPT client"
            ],
            "d: answered once its link is up"
        );
        client_participant.dispose().await;
        participant.dispose().await;
    }
}

// spec 15.21
#[tokio::test]
async fn lets_go_of_no_name_at_its_stop_before_its_link_is_up_one_name_granted_and_one_awaiting_its_answer_its_adapter_s_stop_ending_them()
 {
    let (clock, broker) = stepped();
    let calling = Arc::new(Calling {
        holds_names: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = server_over(&calling, (&clock, None));
    let server = participant
        .server(&BrokerTransportServerOptions::new(["alpha", "beta"]))
        .expect("a server");

    started_holding(&server, (&calling, 2)).await;

    let reported = reporting(&participant);
    let told = told_of(&participant);
    let transitions = transitions_of(&participant);

    // * alpha granted on its relink, beta awaiting its answer
    calling.inner.lose();
    until(|| calling.naming() == 2, "its relink's names asked").await;
    assert!(calling.grant_name(), "alpha granted");
    idle(&participant).await;

    let incarnation = incarnation_of(&participant);
    let before = calling.calls().len();

    // * its reconnection's end reported before its stopped, the stop settled after both
    participant.stop().await;
    assert_eq!(
        locked(&reported).len(),
        1,
        "its reconnection's end reported"
    );
    idle(&participant).await;
    assert_eq!(
        *locked(&told),
        [
            "link down".to_owned(),
            format!("report {RECONNECTION_CANCELLED}"),
            "link stopped".to_owned()
        ],
        "its reconnection's end, then stopped, and no name"
    );
    assert_eq!(
        states_of(&transitions),
        ["down", "stopped"],
        "down, then stopped"
    );

    let transitions = locked(&transitions).clone();

    assert_eq!(
        transitions[1].1, incarnation,
        "stopped names the link it stopped"
    );
    assert_ne!(transitions[0].1, incarnation, "down names the link it lost");
    assert_eq!(
        calls_since(&calling, before),
        ["stop"],
        "no unsubscription, only its adapter's stop"
    );

    // ! beta's answer, of a link ended: nothing more
    assert!(calling.grant_name(), "beta answered");
    idle(&participant).await;
    assert_eq!(locked(&told).len(), 3, "nothing more told");
    participant.dispose().await;
}

// a takeover heard once its stop is called, as its relink's subscription of `interop` is held, or
// its inbox's where `calling` grants it, its adapter's stop held until that takeover came: told
// stopped, and never taken over
async fn taken_over_as_it_stops(calling: &Arc<Calling>, clock: &Arc<SteppingClock>) {
    let participant = server_over(calling, (clock, None));
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let starting = crate::testing::spawn(server.start());

    if calling.grants {
        until(|| calling.asked() == 1, "its inbox asked").await;
        assert!(calling.grant(), "granted");
    } else {
        until(|| calling.naming() == 1, "its name asked").await;
        assert!(calling.grant_name(), "granted");
    }

    starting.await.expect("joined").expect("started");

    let reported = reporting(&participant);
    let transitions = transitions_of(&participant);

    calling.inner.lose();

    if calling.grants {
        until(|| calling.asked() == 1, "its relink's inbox held").await;
    } else {
        until(|| calling.naming() == 1, "its relink's subscription held").await;
    }

    let stopping = crate::testing::spawn(participant.stop());

    until(|| calling.stopping() == 1, "its adapter's stop held").await;
    calling.inner.take_over();
    idle(&participant).await;
    assert!(calling.release_stop(), "released");
    stopping.await.expect("joined");

    // * the held answer, once its stop settled: what its attempt awaited goes on; its inbox's its
    // adapter's stop failed
    if !calling.grants {
        assert!(calling.grant_name(), "its relink's name answered");
    }

    until(
        || !locked(&reported).is_empty(),
        "its reconnection's end reported",
    )
    .await;
    idle(&participant).await;
    assert_eq!(
        states_of(&transitions),
        ["down", "stopped"],
        "stopped, never taken over"
    );
    assert_eq!(
        *locked(&reported),
        [RECONNECTION_CANCELLED],
        "its reconnection's end reported, and no takeover"
    );
    participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn tells_its_link_taken_over_once_for_a_takeover_heard_as_it_subscribes_its_names_anew_failing_at_once_a_connect_that_awaits_its_link_and_tells_it_stopped_for_one_heard_as_it_stops()
 {
    // a: a takeover as its relink subscribes its name fences it, and fails a connect at once
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let participant = server_over(&calling, (&clock, None));
        let server = participant
            .server(&BrokerTransportServerOptions::new(["interop"]))
            .expect("a server");
        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");

        started_holding(&server, (&calling, 1)).await;

        let reported = reporting(&participant);
        let transitions = transitions_of(&participant);

        calling.inner.lose();
        until(
            || calling.naming() == 1,
            "a: its relink's subscription held",
        )
        .await;

        let incarnation = incarnation_of(&participant);
        let connecting = crate::testing::spawn(client.connect(&within("interop", 60)));

        idle(&participant).await;
        assert!(!connecting.is_finished(), "a: its connect awaits its link");
        calling.inner.take_over();
        until(|| !locked(&reported).is_empty(), "a: the takeover reported").await;
        idle(&participant).await;
        assert!(connecting.is_finished(), "a: its connect failed at once");
        assert_eq!(
            error_of(connecting.await.expect("joined")),
            format!("{SERVER_TAKEN_OVER} as it connected"),
            "a: in the words of a connect awaiting its answer"
        );
        assert_eq!(*locked(&reported), [SERVER_TAKEN_OVER], "a: reported once");
        assert_eq!(
            states_of(&transitions),
            ["down", "taken-over"],
            "a: down, then taken over once"
        );

        let transitions = locked(&transitions).clone();

        assert_eq!(
            transitions[1].1, incarnation,
            "a: taken over names the link it fenced"
        );
        assert_eq!(transitions[1].2, Some(Vec::new()), "a: no connection ended");
        assert_eq!(
            error_of(client.connect(&within("interop", 60)).await),
            format!("{SERVER_TAKEN_OVER}, and connects no more until it is started again"),
            "a: a connect after it refused"
        );
        assert!(calling.grant_name(), "a: its relink's answer");
        participant.dispose().await;
    }

    // b: a takeover as it stops, its relink's subscription held, is its stop's
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            holds_stops: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });

        taken_over_as_it_stops(&calling, &clock).await;
    }

    // c: a takeover as it stops, its relink's inbox held, is its stop's
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            grants: true,
            holds_stops: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });

        taken_over_as_it_stops(&calling, &clock).await;
    }
}

// spec 15.21
#[tokio::test]
async fn fails_its_start_stopped_as_it_started_when_its_stop_follows_a_loss_heard_as_it_subscribes_its_names()
 {
    let (clock, broker) = stepped();
    let calling = Arc::new(Calling {
        holds_names: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = server_over(&calling, (&clock, None));
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");

    started_holding(&server, (&calling, 1)).await;

    let steps = linking(&participant);

    participant.stop().await;

    // * started again: its server's name asked before up, and held
    let starting = crate::testing::spawn(participant.start());

    until(|| calling.naming() == 1, "its name asked before up").await;

    // ! its stop called in the turn right behind the one that hears its loss
    calling
        .inner
        .listen(Arc::new(StopsAtLoss(Mutex::new(Some(participant.clone())))));
    calling.inner.lose();
    assert_eq!(
        starting
            .await
            .expect("joined")
            .expect_err("its start failed")
            .to_string(),
        "the participant server stopped as it started",
        "its stop first"
    );
    participant.stop().await;
    idle(&participant).await;
    assert_eq!(
        *locked(&steps),
        ["stopped", "stopped"],
        "stopped alone told"
    );
    assert!(calling.grant_name(), "its lost link's answer");
    participant.dispose().await;
}

// spec 15.21, 15.24
#[tokio::test]
async fn tells_its_link_down_before_a_server_s_start_settles_whose_subscription_its_adapter_failed_after_telling_that_loss()
 {
    // what hears its link's loss, after its participant: it fails the subscription its adapter
    // holds in the loss's words, in the call that tells that loss, and counts what it failed
    struct FailsAtLoss(std::sync::Weak<Calling>, Arc<AtomicUsize>);

    impl BrokerListener for FailsAtLoss {
        fn on_message(&self, _message: &BrokerMessage) {}

        fn on_down(&self, _down: crate::broker::adapter::BrokerDown) {
            if self.0.upgrade().is_some_and(|calling| {
                calling.refuse_name(BrokerError::failed("the link of server was lost"))
            }) {
                self.1.fetch_add(1, Ordering::SeqCst);
            }
        }
    }

    let (clock, broker) = stepped();
    let calling = Arc::new(Calling {
        holds_names: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = server_over(&calling, (&clock, None));
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");

    started_holding(&server, (&calling, 1)).await;

    // * its server stopped, then started again, its name's subscription held
    server.stop().await.expect("stopped");

    let reported = reporting(&participant);
    let transitions = transitions_of(&participant);
    let starting = crate::testing::spawn({
        let starting = server.start();
        let transitions = Arc::clone(&transitions);

        async move {
            let started = starting.await;

            // ! read as the start settles, before anything else of its task's
            (started, states_of(&transitions))
        }
    });

    until(|| calling.naming() == 1, "its start's subscription asked").await;

    // ! its adapter tells the loss, then fails that subscription in the loss's words, in one call:
    // its participant's turn on that loss is offered before that failure is read
    let failed = Arc::new(AtomicUsize::new(0));

    calling.inner.listen(Arc::new(FailsAtLoss(
        Arc::downgrade(&calling),
        Arc::clone(&failed),
    )));
    calling.inner.lose();
    until(|| starting.is_finished(), "its start settled").await;
    assert_eq!(
        failed.load(Ordering::SeqCst),
        1,
        "its start's subscription failed"
    );

    let (started, told) = starting.await.expect("joined");

    started.expect("started");
    assert_eq!(told, ["down"], "its link told down as its start settled");
    idle(&participant).await;
    assert!(locked(&reported).is_empty(), "nothing reported");
    participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn subscribes_again_at_its_next_link_a_name_its_broker_granted_on_a_link_lost_before_it_was_up()
 {
    let (clock, broker) = stepped();
    let calling = Arc::new(Calling {
        holds_names: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = server_over(&calling, (&clock, None));
    let server = participant
        .server(&BrokerTransportServerOptions::new(["alpha", "beta"]))
        .expect("a server");

    started_holding(&server, (&calling, 2)).await;

    let told = told_of(&participant);

    // * alpha granted on a link lost before up, beta held
    calling.inner.lose();
    until(|| calling.naming() == 2, "its relink's names asked").await;
    assert!(calling.grant_name(), "alpha granted");
    idle(&participant).await;
    calling.inner.lose();
    passed(&clock).await;
    until(|| calling.naming() == 3, "its next relink's names asked").await;

    // * the lost link's answer of beta first, then both on its next link, in order
    assert!(calling.grant_name(), "beta answered on the lost link");
    assert!(calling.grant_name(), "alpha granted again");
    assert!(calling.grant_name(), "beta granted");
    until(|| has_told(&told, "link up"), "its link up").await;
    idle(&participant).await;
    assert_eq!(
        asked_of(&calling, "subscribe bead/s/alpha"),
        3,
        "alpha asked again at its next link"
    );
    assert_eq!(
        *locked(&told),
        ["link down", "alpha held", "beta held", "link up"],
        "each name told held once, as its link is up"
    );
    assert_eq!(
        participant.names(),
        ["alpha".to_owned(), "beta".to_owned()]
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>(),
        "both held"
    );

    let (client_participant, client) = client_on(&broker, ("client", &clock));

    client
        .connect(&within("alpha", 60))
        .await
        .expect("a connect to alpha opens");
    client_participant.dispose().await;
    participant.dispose().await;
}

// spec 15.18, 15.21
#[tokio::test]
async fn bounds_the_opens_it_holds_before_its_participant_s_link_is_up_as_half_open_connections_and_refuses_or_forgets_them_at_a_stop_a_takeover_or_its_reconnection_s_end()
 {
    // a: past maximumConnectionsPerAddress, the id's oldest held OPEN refused at once
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let options = BrokerTransportServerOptions {
            maximum_connections_per_address: Some(1),
            ..BrokerTransportServerOptions::new(["interop"])
        };
        let (participant, server, told) =
            relinking_server((&calling, &clock), (&options, None)).await;
        let (client_participant, first) = client_on(&broker, ("client", &clock));
        let second = client_participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let first_connecting = crate::testing::spawn(first.connect(&within("interop", 60)));

        until(
            || count_told(&told, "rx OPEN client taken") == 1,
            "a: the first OPEN heard",
        )
        .await;

        let second_connecting = crate::testing::spawn(second.connect(&within("interop", 60)));

        until(
            || count_told(&told, "rx OPEN client taken") == 2,
            "a: the second OPEN heard",
        )
        .await;
        idle(&participant).await;
        idle(&client_participant).await;
        assert!(
            first_connecting.is_finished(),
            "a: the first refused at once"
        );
        assert_eq!(
            error_of(first_connecting.await.expect("joined")),
            REFUSED_BUSY,
            "a: refused 503 busy"
        );
        assert_eq!(gauge_of(&server, "halfOpen"), Some(1), "a: one held");
        assert!(calling.grant_name(), "a: granted");
        second_connecting
            .await
            .expect("joined")
            .expect("a: the second opens");
        assert_eq!(
            *locked(&told),
            [
                "link down",
                "rx OPEN client taken",
                "rx OPEN client taken",
                "tx REFUSE client",
                "interop held",
                "link up",
                "tx ACCEPT client"
            ],
            "a: the oldest refused, the other answered at up"
        );
        assert_eq!(
            asked_of(&calling, UNSUBSCRIBE_NAME),
            0,
            "a: no let-go asked"
        );
        client_participant.dispose().await;
        participant.dispose().await;
    }

    // b: past maximumConnections, the oldest held OPEN refused at once
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let options = BrokerTransportServerOptions {
            maximum_connections: Some(2),
            ..BrokerTransportServerOptions::new(["interop"])
        };
        let (participant, server, told) =
            relinking_server((&calling, &clock), (&options, None)).await;
        let mut clients = Vec::new();
        let mut connecting = Vec::new();

        for id in ["first", "second", "third"] {
            let (client_participant, client) = client_on(&broker, (id, &clock));
            let line = format!("rx OPEN {id} taken");

            connecting.push(crate::testing::spawn(
                client.connect(&within("interop", 60)),
            ));
            until(|| has_told(&told, &line), "b: its OPEN heard").await;
            clients.push((client_participant, client));
        }

        idle(&participant).await;

        for (client_participant, _client) in &clients {
            idle(client_participant).await;
        }

        assert_eq!(gauge_of(&server, "halfOpen"), Some(2), "b: two held");

        let mut connecting = connecting.into_iter();
        let first = connecting.next().expect("the first");

        assert!(first.is_finished(), "b: the first refused at once");
        assert_eq!(
            error_of(first.await.expect("joined")),
            REFUSED_BUSY,
            "b: refused 503 busy"
        );
        assert!(calling.grant_name(), "b: granted");

        for connect in connecting {
            connect.await.expect("joined").expect("b: the others open");
        }

        assert_eq!(
            *locked(&told),
            [
                "link down",
                "rx OPEN first taken",
                "rx OPEN second taken",
                "rx OPEN third taken",
                "tx REFUSE first",
                "interop held",
                "link up",
                "tx ACCEPT second",
                "tx ACCEPT third"
            ],
            "b: the oldest refused, the others answered at up in their order"
        );

        for (client_participant, _client) in clients {
            client_participant.dispose().await;
        }

        participant.dispose().await;
    }

    // c: a stop refuses each held OPEN, handed to its adapter before its stop
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, _server, told) = relinking_server(
            (&calling, &clock),
            (&BrokerTransportServerOptions::new(["interop"]), None),
        )
        .await;
        let (client_participant, client) = client_on(&broker, ("client", &clock));
        let connecting = crate::testing::spawn(client.connect(&within("interop", 60)));

        until(
            || has_told(&told, "rx OPEN client taken"),
            "c: its OPEN heard",
        )
        .await;
        idle(&participant).await;

        let before = calling.calls().len();

        participant.stop().await;
        assert_eq!(
            error_of(connecting.await.expect("joined")),
            REFUSED_BUSY,
            "c: refused 503 busy"
        );
        assert_eq!(
            calls_since(&calling, before),
            ["publish bead/i/client", "stop"],
            "c: its REFUSE handed before its adapter's stop"
        );
        assert!(calling.grant_name(), "c: its relink's answer");
        client_participant.dispose().await;
        participant.dispose().await;
    }

    // d and e: a takeover, or its reconnection's end, forgets each held OPEN, telling nothing
    for is_taken_over in [true, false] {
        let leg = if is_taken_over { "d" } else { "e" };
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let (participant, server, told) = relinking_server(
            (&calling, &clock),
            (
                &BrokerTransportServerOptions::new(["interop"]),
                (!is_taken_over).then_some(1),
            ),
        )
        .await;
        let reported = reporting(&participant);
        let (client_participant, client) = client_on(&broker, ("client", &clock));
        let connecting = crate::testing::spawn(client.connect(&within("interop", 3)));

        until(|| has_told(&told, "rx OPEN client taken"), "its OPEN heard").await;

        if is_taken_over {
            calling.inner.take_over();
        } else {
            calling.refusing_starts.store(true, Ordering::SeqCst);
            calling.inner.lose();
            passed(&clock).await;
        }

        until(|| !locked(&reported).is_empty(), "its end reported").await;
        idle(&participant).await;
        assert!(
            !locked(&told).iter().any(|told| told.starts_with("tx ")),
            "{leg}: neither accepted nor refused"
        );
        assert_eq!(gauge_of(&server, "halfOpen"), Some(0), "{leg}: none held");
        assert!(
            !connecting.is_finished(),
            "{leg}: its connect awaits its own time"
        );
        until(|| !clock.dues().is_empty(), "its connect's time armed").await;
        clock.advance(Duration::from_secs(3)).await;

        let failed = connecting
            .await
            .expect("joined")
            .expect_err("its connect failed");

        assert_eq!(failure_of(&failed).0, "timed out", "{leg}: timed out");
        assert!(calling.grant_name(), "{leg}: its relink's answer");
        client_participant.dispose().await;
        participant.dispose().await;
    }
}

// spec 15.21
#[tokio::test]
async fn answers_a_start_called_as_its_participant_subscribes_its_names_anew_before_its_link_is_up()
{
    let (clock, broker) = stepped();
    let calling = Arc::new(Calling {
        holds_names: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = server_over(&calling, (&clock, None));
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");

    started_holding(&server, (&calling, 1)).await;

    let told = told_of(&participant);

    calling.inner.lose();
    until(|| calling.naming() == 1, "its relink's subscription held").await;

    let starting = crate::testing::spawn(participant.start());

    idle(&participant).await;
    assert!(starting.is_finished(), "its start settled");
    starting.await.expect("joined").expect("started");
    assert!(!participant.is_linked(), "not linked yet");
    assert!(calling.grant_name(), "granted");
    until(|| has_told(&told, "link up"), "its link up").await;
    assert!(participant.is_linked(), "linked");
    participant.dispose().await;
}

// ── What a stage of review 0.19.0 left to every side (spec 15.21; debugging 13.5, 13.8) ─────

// spec 15.21
#[tokio::test]
async fn keeps_an_open_held_as_its_link_connects_when_its_adapter_fails_a_name_s_subscription_after_telling_its_loss_reports_nothing_and_answers_that_open_at_the_next_link_s_up()
 {
    let lost = || BrokerError::failed("the link of server went down");

    // * its loss told, then its name's subscription failed: the next link's up answers the OPEN
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let participant = server_over(&calling, (&clock, None));
        let server = participant
            .server(&BrokerTransportServerOptions::new(["interop"]))
            .expect("a server");

        started_holding(&server, (&calling, 1)).await;

        let reported = reporting(&participant);
        let told = told_of(&participant);
        let (clients, client) = client_on(&broker, ("client", &clock));

        calling.inner.lose();
        until(|| calling.naming() == 1, "lost: its name asked anew").await;

        let connecting = crate::testing::spawn(client.connect(&within("interop", 60)));

        until(
            || has_told(&told, "rx OPEN client taken"),
            "lost: the OPEN taken",
        )
        .await;
        calling.inner.lose();
        idle(&participant).await;
        assert!(calling.refuse_name(lost()), "lost: its name failed");
        passed(&clock).await;
        until(
            || calling.naming() == 1,
            "lost: its name asked on its next attempt",
        )
        .await;
        idle(&participant).await;
        assert_eq!(gauge_of(&server, "halfOpen"), Some(1), "lost: held still");
        assert!(calling.grant_name(), "lost: granted");
        connecting
            .await
            .expect("joined")
            .expect("lost: its connect opened");
        idle(&participant).await;
        assert_eq!(
            *locked(&told),
            [
                "link down",
                "rx OPEN client taken",
                "interop held",
                "link up",
                "tx ACCEPT client"
            ],
            "lost: answered at the next up, nothing reported"
        );
        assert!(locked(&reported).is_empty(), "lost: nothing reported");
        clients.stop().await;
        participant.stop().await;
    }

    // * taken over, then its name's subscription failed: told taken over, never up, nothing more
    {
        let (clock, broker) = stepped();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let participant = server_over(&calling, (&clock, None));
        let server = participant
            .server(&BrokerTransportServerOptions::new(["interop"]))
            .expect("a server");

        started_holding(&server, (&calling, 1)).await;

        let reported = reporting(&participant);
        let transitions = transitions_of(&participant);

        calling.inner.lose();
        until(|| calling.naming() == 1, "taken: its name asked anew").await;

        let asked = asked_of(&calling, SUBSCRIBE_NAME);

        calling.inner.take_over();
        idle(&participant).await;
        assert!(calling.refuse_name(lost()), "taken: its name failed");
        idle(&participant).await;
        assert_eq!(
            states_of(&transitions),
            ["down", "taken-over"],
            "taken: no up"
        );
        assert_eq!(
            *locked(&reported),
            [SERVER_TAKEN_OVER],
            "taken: its takeover alone reported"
        );
        assert_eq!(
            asked_of(&calling, SUBSCRIBE_NAME),
            asked,
            "taken: nothing asked again"
        );
        participant.stop().await;
    }
}

// spec 15.21
#[tokio::test]
async fn ends_its_adapter_s_link_before_an_attempt_fails_on_its_inbox_s_subscription_so_that_its_next_start_and_its_next_attempt_link_anew()
 {
    let broker = broker();
    let calling = Arc::new(Calling::of(adapter_of(&broker, "ada")));
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&calling),
        &BrokerParticipantOptions {
            heartbeat: Some(NEVER),
            reconnect: Some(immediately()),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let reported = reporting(&participant);
    let states = linking(&participant);
    let refusal = "the broker of ada refused the subscription to bead/i/ada: 0x87";

    // * at its start: its adapter stopped before that start fails, and the next links anew
    calling.refuses_inbox.store(1, Ordering::SeqCst);

    let failed = participant.start().await.expect_err("start: failed");

    assert_eq!(failed.to_string(), refusal, "start: its refusal");
    assert_eq!(
        calling.calls(),
        ["start", "subscribe bead/i/ada", "stop"],
        "start: its adapter stopped"
    );
    participant.start().await.expect("start: linked anew");
    assert!(participant.is_linked(), "start: linked");
    assert_eq!(
        calling.calls().get(3..).unwrap_or_default(),
        ["start", "subscribe bead/i/ada"],
        "start: linked anew"
    );

    // * as it links anew: its attempt's adapter stopped, and its next attempt links
    let from = calling.calls().len();

    calling.refuses_inbox.store(1, Ordering::SeqCst);
    calling.inner.lose();
    until(
        || locked(&states).contains(&"down") && participant.is_linked(),
        "relink: up again",
    )
    .await;
    assert_eq!(
        calling.calls().get(from..).unwrap_or_default(),
        [
            "start",
            "subscribe bead/i/ada",
            "stop",
            "start",
            "subscribe bead/i/ada"
        ],
        "relink: its adapter stopped between its attempts"
    );
    assert_eq!(
        *locked(&states),
        ["up", "down", "up"],
        "relink: down once, then up"
    );
    assert!(locked(&reported).is_empty(), "nothing reported");
    participant.stop().await;
}

const PAST_ITS_BOUND: &str =
    "the subscription of server to bead/s/beta had no SUBACK within 1000 ms, its connectTimeout";

// spec 15.21
#[tokio::test]
async fn reports_a_name_whose_subscription_its_adapter_fails_past_its_bound_as_it_links_anew_leaves_it_unheld_tells_up_without_it_and_asks_nothing_of_it_as_a_connection_of_its_server_opens_or_ends()
 {
    let broker = broker();
    let calling = Arc::new(Calling::of(adapter_of(&broker, "server")));
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&calling),
        &BrokerParticipantOptions {
            heartbeat: Some(NEVER),
            reconnect: Some(immediately()),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let told = told_of(&participant);
    let server = participant
        .server(&BrokerTransportServerOptions::new(["alpha", "beta"]))
        .expect("a server");
    let reported = Arc::new(ServerTold::default());
    let clients = participant_of(
        &adapter_of(&broker, "client"),
        &BrokerParticipantOptions {
            heartbeat: Some(NEVER),
            ..BrokerParticipantOptions::default()
        },
    );
    // what it asked of its names, in order
    let names_asked = |from: usize| -> Vec<String> {
        calling
            .calls()
            .get(from..)
            .unwrap_or_default()
            .iter()
            .filter(|call| call.contains("bead/s/"))
            .cloned()
            .collect()
    };

    server.listen(Arc::new(AtServer(Arc::clone(&reported))));
    server.start().await.expect("started");

    // * its link anew: `beta` reported in its adapter's words, unheld, and `up` told without it
    let from = locked(&told).len();
    let asked_from = calling.calls().len();

    locked(&calling.fails_names).push(("beta".to_owned(), PAST_ITS_BOUND.to_owned()));
    calling.inner.lose();
    until(
        || {
            locked(&told)
                .get(from..)
                .is_some_and(|told| told.iter().any(|line| line == "link up"))
        },
        "up again",
    )
    .await;
    idle(&participant).await;
    assert_eq!(
        locked(&reported.errors)
            .iter()
            .map(|(message, _)| message.clone())
            .collect::<Vec<_>>(),
        [format!("the name beta is not served: {PAST_ITS_BOUND}")],
        "reported in its adapter's words"
    );
    assert_eq!(
        locked(&told).get(from..).unwrap_or_default(),
        [
            "link down".to_owned(),
            format!("report the name beta is not served: {PAST_ITS_BOUND}"),
            "alpha held".to_owned(),
            "link up".to_owned()
        ],
        "up without it"
    );
    assert_eq!(
        participant.names(),
        std::iter::once("alpha".to_owned()).collect(),
        "unheld"
    );
    assert_eq!(
        names_asked(asked_from),
        ["subscribe bead/s/alpha", "subscribe bead/s/beta"],
        "each asked once"
    );

    // * a connection of its server that opens and ends asks nothing of it
    let leg = calling.calls().len();
    let client = clients
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    client
        .connect(&BrokerTransportClientConnectOptions::new("alpha"))
        .await
        .expect("connected");
    client
        .disconnect(&TransportClientDisconnectOptions::default())
        .expect("disconnecting")
        .await;
    idle(&participant).await;

    // ! an ask of `beta` from that end would reach its adapter before `gamma`'s
    participant
        .server(&BrokerTransportServerOptions::new(["gamma"]))
        .expect("a server")
        .start()
        .await
        .expect("started");
    assert_eq!(
        names_asked(leg),
        ["subscribe bead/s/gamma"],
        "nothing asked of it"
    );
    assert_eq!(
        participant.names(),
        ["alpha".to_owned(), "gamma".to_owned()]
            .into_iter()
            .collect(),
        "still unheld"
    );
    clients.stop().await;
    participant.stop().await;
}

// an adapter around a memory broker's that writes `handed <name>` into `log` for each name its
// participant hands it, in their order; that holds each name's answer, by name, while `holds_names`
// says so, until the test answers it; that admits `capacity` names of a link and refuses each
// further one as it is handed, as an AMQP 1.0 broker's channel-max makes its adapter do (spec
// 15.34), its inbox not counted; and that holds its inbox's answer while `holds_inbox` says so
#[derive(Debug)]
struct Handing {
    inner: MemoryBrokerAdapter,
    log: Arc<Mutex<Vec<String>>>,
    holds_inbox: AtomicBool,
    holds_names: AtomicBool,
    capacity: AtomicUsize,
    // the names its link admitted, counted anew at each start
    admitted: AtomicUsize,
    // the starts it was called for
    starts: AtomicUsize,
    inbox: Mutex<Vec<tokio::sync::oneshot::Sender<()>>>,
    answers: Mutex<Vec<(String, tokio::sync::oneshot::Sender<()>)>>,
}

impl Handing {
    fn of(inner: MemoryBrokerAdapter, log: &Arc<Mutex<Vec<String>>>) -> Self {
        Self {
            inner,
            log: Arc::clone(log),
            holds_inbox: AtomicBool::new(false),
            holds_names: AtomicBool::new(false),
            capacity: AtomicUsize::new(usize::MAX),
            admitted: AtomicUsize::new(0),
            starts: AtomicUsize::new(0),
            inbox: Mutex::default(),
            answers: Mutex::default(),
        }
    }

    // grants the inbox subscription it holds first
    fn grant_inbox(&self) -> bool {
        let grant = {
            let mut inbox = locked(&self.inbox);

            (!inbox.is_empty()).then(|| inbox.remove(0))
        };

        grant.is_some_and(|grant| grant.send(()).is_ok())
    }

    // the inbox subscriptions it holds, ungranted
    fn inbox_asked(&self) -> usize {
        locked(&self.inbox).len()
    }

    // the names whose answer it holds
    fn holding(&self) -> usize {
        locked(&self.answers).len()
    }

    // answers each name of `names` whose answer it holds, in their order
    fn answer_each(&self, names: &[&str]) {
        for name in names {
            let answer = {
                let mut answers = locked(&self.answers);

                answers
                    .iter()
                    .position(|(held, _)| held == name)
                    .map(|at| answers.remove(at).1)
            };

            if let Some(answer) = answer {
                answer.send(()).ok();
            }
        }
    }

    // refuses each name of `names` whose answer it holds: its answer let go, a refusal
    fn refuse_each(&self, names: &[&str]) {
        let mut answers = locked(&self.answers);

        answers.retain(|(held, _)| !names.contains(&held.as_str()));
    }
}

impl BrokerAdapter for Handing {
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

    fn start(
        &self,
        options: BrokerStart,
    ) -> crate::router::types::BoxFuture<Result<(), BrokerError>> {
        self.admitted.store(0, Ordering::SeqCst);
        self.starts.fetch_add(1, Ordering::SeqCst);
        self.inner.start(options)
    }

    fn subscribe(
        &self,
        topic: &[String],
        options: BrokerSubscription,
    ) -> crate::router::types::BoxFuture<Result<(), BrokerError>> {
        let place = topic.get(1).map(String::as_str);

        if place == Some("i") && self.holds_inbox.load(Ordering::SeqCst) {
            let (grant, granted) = tokio::sync::oneshot::channel();
            let inner = self.inner.clone();
            let topic = topic.to_vec();

            locked(&self.inbox).push(grant);

            return Box::pin(async move {
                granted
                    .await
                    .map_err(|_dropped| BrokerError::failed("let go"))?;
                inner.subscribe(&topic, options).await
            });
        }

        if place != Some("s") {
            return self.inner.subscribe(topic, options);
        }

        let name = topic.get(2).cloned().unwrap_or_default();

        locked(&self.log).push(format!("handed {name}"));

        if self.admitted.load(Ordering::SeqCst) >= self.capacity.load(Ordering::SeqCst) {
            let refused = format!(
                "its broker refused the subscription to bead/s/{name}: no channel left under its channel-max"
            );

            return Box::pin(async move { Err(BrokerError::failed(refused)) });
        }

        self.admitted.fetch_add(1, Ordering::SeqCst);

        if !self.holds_names.load(Ordering::SeqCst) {
            return self.inner.subscribe(topic, options);
        }

        let (answer, answered) = tokio::sync::oneshot::channel();
        let inner = self.inner.clone();
        let topic = topic.to_vec();

        locked(&self.answers).push((name, answer));

        // * its broker asked once the test answered
        Box::pin(async move {
            answered
                .await
                .map_err(|_dropped| BrokerError::failed("let go"))?;
            inner.subscribe(&topic, options).await
        })
    }

    fn unsubscribe(
        &self,
        topic: &[String],
    ) -> crate::router::types::BoxFuture<Result<(), BrokerError>> {
        self.inner.unsubscribe(topic)
    }

    fn publish(
        &self,
        publication: BrokerPublication,
    ) -> crate::router::types::BoxFuture<Result<BrokerPublished, BrokerError>> {
        self.inner.publish(publication)
    }

    fn stop(&self) -> crate::router::types::BoxFuture<()> {
        self.inner.stop()
    }
}

// what a server's transport reports, written into its list behind its label
struct Labelled(&'static str, Arc<Mutex<Vec<String>>>);

impl ServerListener for Labelled {
    fn on_error(&self, error: &RouterError, _connection_handle: Option<&ConnectionHandle>) {
        locked(&self.1).push(format!("{} {error}", self.0));
    }
}

fn since(log: &Mutex<Vec<String>>, from: usize) -> Vec<String> {
    locked(log).get(from..).unwrap_or_default().to_vec()
}

// the names `log` tells handed from `from` on, in their order
fn handed_since(log: &Mutex<Vec<String>>, from: usize) -> Vec<String> {
    since(log, from)
        .into_iter()
        .filter(|line| line.starts_with("handed "))
        .collect()
}

// one round trip through its participant's owner: each job posted before it has run
async fn turned(participant: &BrokerParticipant) {
    participant
        .run(|_state: &mut ParticipantState| ())
        .await
        .ok();
}

fn names_of(names: &[&str]) -> std::collections::BTreeSet<String> {
    names.iter().map(|name| (*name).to_owned()).collect()
}

// spec 15.21
#[tokio::test]
async fn asks_every_name_of_its_started_servers_transports_before_awaiting_any_answer_in_the_order_they_were_made_and_tells_up_once_each_is_answered_as_it_links_anew()
 {
    const REFUSAL: &str = "the name b is not served: its broker refused the subscription to bead/s/b: no channel left under its channel-max";

    let broker = broker();
    let inner = adapter_of(&broker, "server");
    // * what its adapter is handed and what its participant tells, in one order
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let handing = Arc::new(Handing::of(inner.clone(), &log));
    let participant = BrokerParticipant::new(
        Arc::<Handing>::clone(&handing),
        &BrokerParticipantOptions {
            heartbeat: Some(NEVER),
            reconnect: Some(immediately()),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let tracing = Arc::clone(&log);

    participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
        let line = match (event.event, event.state, &event.name, event.is_held) {
            ("link", Some(state), _, _) => format!("link {state}"),
            ("names", _, Some(name), Some(true)) => format!("{name} held"),
            ("names", _, Some(name), Some(false)) => format!("{name} let go"),
            ("report", ..) => "report".to_owned(),
            _ => return,
        };

        locked(&tracing).push(line);
    }));

    let reported: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&reported);

    participant.on_error(Arc::new(move |error: &RouterError| {
        locked(&hearing).push(format!("participant {error}"));
    }));

    // * made A, then S, then B: their creation order, which their names are asked in
    let first = participant
        .server(&BrokerTransportServerOptions::new(["a1", "a2"]))
        .expect("a server");
    let under_way = participant
        .server(&BrokerTransportServerOptions::new(["s"]))
        .expect("a server");
    let third = participant
        .server(&BrokerTransportServerOptions::new(["b"]))
        .expect("a server");

    for (label, server) in [("A", &first), ("S", &under_way), ("B", &third)] {
        server.listen(Arc::new(Labelled(label, Arc::clone(&reported))));
    }

    // * B started before A: its first-start order is not its creation order
    third.start().await.expect("started");
    first.start().await.expect("started");

    // * leg 1: no name asked before its inbox is held, then every one at once, in their order
    let mut from = locked(&log).len();

    handing.holds_inbox.store(true, Ordering::SeqCst);
    handing.holds_names.store(true, Ordering::SeqCst);
    inner.lose();
    until(|| handing.inbox_asked() == 1, "its inbox asked anew").await;
    turned(&participant).await;
    assert!(
        handed_since(&log, from).is_empty(),
        "no name before its inbox"
    );
    handing.holds_inbox.store(false, Ordering::SeqCst);
    assert!(handing.grant_inbox(), "its inbox granted");
    until(|| handed_since(&log, from).len() == 3, "three names handed").await;
    assert_eq!(
        handed_since(&log, from),
        ["handed a1", "handed a2", "handed b"],
        "each once, in their order"
    );
    assert_eq!(handing.holding(), 3, "none answered");
    assert!(
        !since(&log, from).iter().any(|line| line == "link up"),
        "up not told"
    );

    // * b answered first, then a2, each held before the next answer goes, so that the order its
    // broker acknowledged them in is the test's
    handing.answer_each(&["b"]);
    until(|| participant.names().contains("b"), "b held").await;
    handing.answer_each(&["a2"]);
    until(|| participant.names().contains("a2"), "a2 held").await;
    turned(&participant).await;
    assert!(
        !since(&log, from).iter().any(|line| line == "link up"),
        "up awaits a1"
    );
    handing.answer_each(&["a1"]);
    until(
        || since(&log, from).iter().any(|line| line == "link up"),
        "up again",
    )
    .await;
    assert_eq!(
        since(&log, from),
        [
            "link down",
            "handed a1",
            "handed a2",
            "handed b",
            "b held",
            "a2 held",
            "a1 held",
            "link up"
        ],
        "its names in its broker's order, then up"
    );

    // * leg 2: a capacity of two refuses the last name in that order, reported on B alone, and up
    // goes without it
    from = locked(&log).len();
    handing.holds_names.store(false, Ordering::SeqCst);
    handing.capacity.store(2, Ordering::SeqCst);
    inner.lose();
    until(
        || since(&log, from).iter().any(|line| line == "link up"),
        "up without b",
    )
    .await;
    turned(&participant).await;
    assert_eq!(
        *locked(&reported),
        [format!("B {REFUSAL}")],
        "b reported once, on B alone"
    );
    assert_eq!(
        since(&log, from),
        [
            "link down",
            "handed a1",
            "handed a2",
            "handed b",
            "report",
            "a1 held",
            "a2 held",
            "link up"
        ],
        "up without it"
    );
    assert_eq!(
        participant.names(),
        names_of(&["a1", "a2"]),
        "a1 and a2 held"
    );

    // * leg 3: a start under way's name asked after up, A's and B's before it
    handing.capacity.store(usize::MAX, Ordering::SeqCst);
    participant.stop().await;
    from = locked(&log).len();
    handing.holds_names.store(true, Ordering::SeqCst);

    let starting = crate::testing::spawn(under_way.start());

    until(|| handed_since(&log, from).len() == 3, "three names handed").await;
    turned(&participant).await;
    assert_eq!(
        handed_since(&log, from),
        ["handed a1", "handed a2", "handed b"],
        "A's and B's, in their order, and no s"
    );

    for name in ["a1", "a2", "b"] {
        handing.answer_each(&[name]);
        until(|| participant.names().contains(name), "held").await;
    }

    until(|| handed_since(&log, from).len() == 4, "s handed").await;
    assert_eq!(
        since(&log, from),
        [
            "handed a1",
            "handed a2",
            "handed b",
            "a1 held",
            "a2 held",
            "b held",
            "link up",
            "handed s"
        ],
        "s once up is told"
    );
    handing.answer_each(&["s"]);
    starting.await.expect("joined").expect("S started");
    assert_eq!(
        participant.names(),
        names_of(&["a1", "a2", "b", "s"]),
        "every name held"
    );
    assert_eq!(*locked(&reported), [format!("B {REFUSAL}")], "no report");

    // * leg 4: a capacity of three refuses s, after up, and fails S's start alone, its link and
    // A's and B's names kept
    under_way.stop().await.expect("stopped");
    participant.stop().await;
    handing.holds_names.store(false, Ordering::SeqCst);
    handing.capacity.store(3, Ordering::SeqCst);
    under_way.start().await.expect_err("s refused");
    turned(&participant).await;
    assert_eq!(*locked(&reported), [format!("B {REFUSAL}")], "no report");
    assert_eq!(under_way.ready_state(), ReadyState::Closed, "S failed");
    assert!(participant.is_linked(), "its link kept");
    assert_eq!(
        participant.names(),
        names_of(&["a1", "a2", "b"]),
        "a1, a2 and b held"
    );
    participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn links_anew_past_the_refusal_of_a_name_whose_started_server_stopped_as_its_answer_was_awaited_reporting_nothing()
 {
    let broker = broker();
    let inner = adapter_of(&broker, "server");
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let handing = Arc::new(Handing::of(inner.clone(), &log));
    let participant = BrokerParticipant::new(
        Arc::<Handing>::clone(&handing),
        &BrokerParticipantOptions {
            heartbeat: Some(NEVER),
            reconnect: Some(immediately()),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let links: Arc<Mutex<Vec<String>>> = Arc::default();
    let tracing = Arc::clone(&links);

    participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
        if let ("link", Some(state)) = (event.event, event.state) {
            locked(&tracing).push(format!("link {state}"));
        }
    }));

    let reported: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&reported);

    participant.on_error(Arc::new(move |error: &RouterError| {
        locked(&hearing).push(format!("participant {error}"));
    }));

    let server = participant
        .server(&BrokerTransportServerOptions::new(["a"]))
        .expect("a server");

    server.listen(Arc::new(Labelled("server", Arc::clone(&reported))));
    server.start().await.expect("started");

    let starts = handing.starts.load(Ordering::SeqCst);
    let from = locked(&links).len();

    handing.holds_names.store(true, Ordering::SeqCst);
    inner.lose();
    until(|| handing.holding() == 1, "its name asked anew").await;

    // * its server stopped as its name's answer is awaited, then that name refused
    let stopping = server.stop();

    handing.refuse_each(&["a"]);
    stopping.await.expect("stopped");
    until(
        || since(&links, from).iter().any(|line| line == "link up"),
        "up again",
    )
    .await;
    turned(&participant).await;

    // * that attempt went on: one start, up told, and nothing reported
    assert_eq!(
        handing.starts.load(Ordering::SeqCst) - starts,
        1,
        "one start"
    );
    assert_eq!(
        since(&links, from),
        ["link down", "link up"],
        "down, then up"
    );
    assert!(locked(&reported).is_empty(), "nothing reported");
    assert!(participant.is_linked(), "linked");
    participant.stop().await;
}

// spec 15.21
#[tokio::test]
async fn reports_nothing_of_a_name_whose_subscription_its_adapter_s_stop_fails_at_a_stop_as_its_link_connects()
 {
    let (clock, broker) = stepped();
    let calling = Arc::new(Calling {
        holds_names: true,
        fails_at_stop: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let (participant, _server, told) = relinking_server(
        (&calling, &clock),
        (&BrokerTransportServerOptions::new(["interop"]), None),
    )
    .await;
    let reported = reporting(&participant);

    participant.stop().await;

    // * whatever its failure told would ride it before its `stopped`: the next `up` is past it
    let starting = crate::testing::spawn(participant.start());

    until(|| calling.naming() == 1, "its name asked at its next link").await;
    assert!(calling.grant_name(), "granted");
    starting.await.expect("joined").expect("started");
    assert_eq!(
        *locked(&reported),
        [RECONNECTION_CANCELLED],
        "its reconnection's end alone reported"
    );
    assert_eq!(
        *locked(&told),
        [
            "link down".to_owned(),
            format!("report {RECONNECTION_CANCELLED}"),
            "link stopped".to_owned(),
            "interop held".to_owned(),
            "link up".to_owned()
        ],
        "told"
    );
    participant.stop().await;
}

// a participant `ada`'s over its own memory broker on the test's clock, through a test's adapter,
// reconnecting as `reconnect` says: its participant, its adapter, and what its trace tells
fn reconnecting_of(
    reconnect: &TransportClientReconnectOptions,
) -> (BrokerParticipant, Arc<Calling>, Arc<Mutex<Vec<String>>>) {
    let (clock, broker) = stepped();
    let shared: SharedClock = clock;
    let calling = Arc::new(Calling::of(adapter_of(&broker, "ada")));
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&calling),
        &BrokerParticipantOptions {
            clock: Some(shared),
            heartbeat: Some(NEVER),
            reconnect: Some(reconnect.clone()),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let told = told_of(&participant);

    participant.on_error(Arc::new(|_error: &RouterError| {}));

    (participant, calling, told)
}

// spec 15.21; debugging 13.5
#[tokio::test]
async fn reports_its_reconnection_s_end_before_its_stopped_at_a_stop_in_a_reconnection_s_wait_and_at_one_as_an_attempt_s_start_is_under_way_spec_15_21_debugging_13_5()
 {
    let cancelled = "report the link of ada went down, and its reconnection ended: the reconnection was cancelled";
    let waiting = || TransportClientReconnectOptions {
        delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_secs(
            10,
        ))),
        ..TransportClientReconnectOptions::default()
    };

    // * in its wait: told ended before its stopped, the stop settled after both
    {
        let tapped: Arc<AtomicUsize> = Arc::default();
        let tapping = Arc::clone(&tapped);
        let (participant, calling, told) = reconnecting_of(&TransportClientReconnectOptions {
            tap: Some(Arc::new(move |_delay, _attempt| {
                tapping.fetch_add(1, Ordering::SeqCst);
            })),
            ..waiting()
        });

        participant.start().await.expect("started");
        calling.refusing_starts.store(true, Ordering::SeqCst);
        calling.inner.lose();
        until(
            || tapped.load(Ordering::SeqCst) == 1,
            "wait: its first wait told",
        )
        .await;
        participant.stop().await;
        assert_eq!(
            *locked(&told),
            ["link up", "link down", cancelled, "link stopped"],
            "wait: its end, then its stopped"
        );
        participant.dispose().await;
    }

    // * as an attempt's start is under way: the same order
    {
        let (participant, calling, told) = reconnecting_of(&waiting());

        participant.start().await.expect("started");
        calling.holding_starts.store(true, Ordering::SeqCst);
        calling.inner.lose();
        until(
            || calling.holding() == 1,
            "attempt: its attempt's start held",
        )
        .await;

        let stopping = crate::testing::spawn(participant.stop());

        assert!(calling.release(), "attempt: released");
        stopping.await.expect("joined");
        assert_eq!(
            *locked(&told),
            ["link up", "link down", cancelled, "link stopped"],
            "attempt: its end, then its stopped"
        );
        participant.dispose().await;
    }

    // * once its reconnection ran out: a stop as a start is under way awaits none, stopped once
    {
        let (participant, calling, told) = reconnecting_of(&TransportClientReconnectOptions {
            maximum_attempts: Some(1),
            ..immediately()
        });

        participant.start().await.expect("started");
        calling.refusing_starts.store(true, Ordering::SeqCst);
        calling.inner.lose();
        until(|| locked(&told).len() == 3, "ran out: its end reported").await;
        calling.refusing_starts.store(false, Ordering::SeqCst);
        calling.holding_starts.store(true, Ordering::SeqCst);

        let starting = crate::testing::spawn(participant.start());

        until(|| calling.holding() == 1, "ran out: its start held").await;

        let stopping = crate::testing::spawn(participant.stop());

        assert!(calling.release(), "ran out: released");
        stopping.await.expect("joined");
        idle(&participant).await;
        assert_eq!(
            starting
                .await
                .expect("joined")
                .expect_err("ran out: its start failed")
                .to_string(),
            "the participant ada stopped as it started",
            "ran out: stopped"
        );
        assert_eq!(
            *locked(&told),
            [
                "link up",
                "link down",
                "report the link of ada went down, and 1 attempts did not bring it back",
                "link stopped"
            ],
            "ran out: stopped once"
        );
        participant.dispose().await;
    }
}

// debugging 13.8
#[tokio::test]
async fn counts_a_peer_s_departure_once_its_broker_holds_that_subscription_never_while_it_is_asked_nor_once_it_is_refused_debugging_13_8()
 {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_departures: true,
        refuses_departures: vec!["other".to_owned()],
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&calling),
        &BrokerParticipantOptions {
            heartbeat: Some(NEVER),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let peers = ["peer", "other"].map(|id| {
        participant_of(
            &adapter_of(&broker, id),
            &BrokerParticipantOptions {
                heartbeat: Some(NEVER),
                ..BrokerParticipantOptions::default()
            },
        )
    });
    let clients = peers.each_ref().map(|peer| {
        peer.client(&BrokerTransportClientOptions::default())
            .expect("a client")
    });
    let departures = || participant.gauges().counts.get("departures").copied();
    let connect = |client: &BrokerTransportClient| {
        client.connect(&BrokerTransportClientConnectOptions::new("interop"))
    };

    server.start().await.expect("started");
    connect(&clients[0]).await.expect("connected");
    until(|| calling.departing() == 1, "its departure asked").await;
    idle(&participant).await;
    assert_eq!(departures(), Some(0), "asked: none");
    assert!(calling.grant_departure(), "granted");
    idle(&participant).await;
    assert_eq!(departures(), Some(1), "held: one");
    connect(&clients[1]).await.expect("connected");
    idle(&participant).await;
    assert_eq!(
        [
            departures(),
            participant.gauges().counts.get("connections").copied()
        ],
        [Some(1), Some(2)],
        "refused: still one, beside two connections"
    );

    for peer in &peers {
        peer.stop().await;
    }

    participant.stop().await;
}

#[tokio::test]
async fn gives_the_broker_client_address_to_its_admission_and_resolver_its_request_whole_or_split()
{
    use crate::credentials::admissions::BeforeRequest;
    use crate::router::types::{BrokerClientAddress, ClientAddress};

    let broker = broker();
    let options = BrokerParticipantOptions::default();
    let serving = BrokerParticipant::new(Arc::new(adapter_of(&broker, "server")), &options)
        .expect("the serving participant");
    let ada = BrokerParticipant::new(Arc::new(adapter_of(&broker, "ada")), &options)
        .expect("the participant");
    let transport = serving
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("the transport");
    let server =
        Server::new(Arc::new(transport.clone()), &ServerOptions::default()).expect("the server");
    let procedure = crate::testing::pair::echo();
    let caller = Some(ClientAddress::Broker(BrokerClientAddress::new(
        "ada", "BROKER",
    )));
    let admitted: Arc<Mutex<Vec<Option<ClientAddress>>>> = Arc::default();
    let resolved: Arc<Mutex<Vec<Option<ClientAddress>>>> = Arc::default();
    let (admitting, resolving) = (Arc::clone(&admitted), Arc::clone(&resolved));

    server
        .services()
        .get_request_resolver(
            &procedure,
            RequestResolverDependencies {
                before_request: Some(BeforeRequest::new(
                    move |request| {
                        locked(&admitting).push(request.client_address.clone());
                        true
                    },
                    None,
                )),
                ..RequestResolverDependencies::new(TextCodec, TextCodec)
            },
        )
        .expect("the resolver")
        .on(Arc::new(move |request, response| {
            locked(&resolving).push(request.client_address.clone());
            response.answer(request.payload)
        }))
        .expect("the procedure");
    transport.start().await.expect("started");

    let client = Client::new(
        Arc::new(
            ada.client(&BrokerTransportClientOptions::default())
                .expect("the client transport"),
        ),
        &ClientOptions::default(),
    )
    .expect("the client");
    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");

    for length in [1, 300_000] {
        let asked = core::iter::repeat_n('x', length).collect::<String>();
        let answered = client
            .router()
            .request(
                Bytes::from(asked.clone()),
                RouterRequest::new(
                    procedure.clone(),
                    &ResolvedRequestOptions::new(Duration::from_secs(5)),
                ),
            )
            .expect("sent")
            .await
            .expect("answered");

        assert_eq!(answered.payload, asked);
    }

    assert_eq!(*locked(&admitted), [caller.clone(), caller.clone()]);
    assert_eq!(*locked(&resolved), [caller.clone(), caller]);
    client.dispose().await.expect("disposed");
    server.dispose().await.expect("stopped");
}
