//! A broker's client transport (spec 15.15, 15.18): its connect's ends, refused, timed out or
//! cancelled, its reconnection, a new connection through the same name, and its dispose, final.

use core::sync::atomic::{AtomicBool, Ordering};
use core::time::Duration;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use super::{
    AtClient, AtPing, AtServer, BrokerPair, BrokerPairOptions, Calling, ClientTold, Heard,
    PATIENCE, ServerTold, adapter_of, broker, locked, misuse_in, participant_of, peer_of,
    publish_to, settle, until,
};
use crate::broker::adapter::{BrokerAdapter, BrokerError, BrokerPublication, BrokerPublished};
use crate::broker::memory::{MemoryBroker, MemoryBrokerOptions};
use crate::broker::parcel::{Parcel, flags, kinds, write_parcel};
use crate::broker::participant::{BrokerParticipant, BrokerParticipantOptions, BrokerRefusedError};
use crate::broker::transport_client::{
    BrokerTransportClient, BrokerTransportClientConnectOptions, BrokerTransportClientOptions,
};
use crate::broker::transport_server::{BrokerTransportServer, BrokerTransportServerOptions};
use crate::debug::participant::ParticipantDebugEvent;
use crate::failures::errors::{ProgrammerError, Refusal, TransportError};
use crate::router::types::{BoxFuture, RouterError, TransportMessage};
use crate::runtime::clock::SharedClock;
use crate::runtime::duration::{DurationRefusal, NEVER};
use crate::testing::SteppingClock;
use crate::testing::client_life::{self, Clients, ConnectWith, ToldClock};
use crate::transport::{
    ClientListener, ClientTransport, Connect, ReadyState, RouterClientTransport, ServerTransport,
    TransportClientDisconnectOptions, TransportClientReconnectDelay,
    TransportClientReconnectOptions,
};

const INBOX: [&str; 3] = ["bead", "i", "ada"];

// the half of the test's own server
const HALF: u64 = 0xA100_0000_0000_0001;

fn data(bytes: &[u8]) -> TransportMessage {
    TransportMessage {
        data: Bytes::copy_from_slice(bytes),
        ..TransportMessage::default()
    }
}

// the half of the connect whose OPEN the test's own server read first
async fn opener_of(heard: &Heard) -> u64 {
    until(|| !heard.parcels().is_empty(), "its OPEN reaches the name").await;

    heard.parcels().first().map_or_default(|open| open.opener)
}

// the ACCEPT its server answers the OPEN of `opener` with, its own half `HALF`
fn accept_of(opener: u64) -> Vec<u8> {
    write_parcel(&Parcel {
        flags: Some(flags::SECURE),
        opener,
        acceptor: HALF,
        sequence: 1,
        id: Some("acceptor".to_owned()),
        incarnation: Some(0),
        bound: Some(65_536),
        ..Parcel::of(kinds::ACCEPT)
    })
    .expect("written")
    .to_vec()
}

// what a reconnection ended with: cancelled, saying so, and the source its cancel carries, by its
// words
fn cancel_of(outcome: &Result<(), TransportError>) -> Option<(String, Option<String>)> {
    match outcome {
        Err(error @ TransportError::Cancelled { message, .. }) => Some((
            message.clone(),
            std::error::Error::source(error).map(ToString::to_string),
        )),
        Ok(()) | Err(_) => None,
    }
}

fn error_of(outcome: Result<(), TransportError>) -> String {
    outcome.expect_err("refused").to_string()
}

fn refusal_of(outcome: &Result<(), TransportError>) -> Option<BrokerRefusedError> {
    match outcome {
        Err(TransportError::Connect(error)) => std::error::Error::source(error)
            .and_then(|source| source.downcast_ref::<BrokerRefusedError>())
            .cloned(),
        Ok(()) | Err(_) => None,
    }
}

#[tokio::test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test repeats its own string a bounded number of times"
)]
async fn fails_a_connect_refused_or_past_its_time_or_cancelled_and_refuses_what_it_cannot_take() {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let broker = MemoryBroker::new(&MemoryBrokerOptions {
        clock: Some(Arc::clone(&shared)),
        ..MemoryBrokerOptions::default()
    })
    .expect("a broker");
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions {
            clock: Some(Arc::clone(&shared)),
            ..BrokerParticipantOptions::default()
        },
    );
    let client = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    // nothing serves the name: its broker says so, and the connect fails at once, its refusal the
    // source
    let failed = client
        .connect(&BrokerTransportClientConnectOptions::new("nobody"))
        .await;
    let refused = refusal_of(&failed).expect("a refusal");

    assert_eq!(
        (refused.reason(), refused.status()),
        (BrokerRefusedError::NO_SUBSCRIBER, None),
        "no subscriber"
    );
    assert_eq!(
        refused.to_string(),
        "no participant serves the name: no-subscriber",
        "named"
    );

    // one that serves it and never answers: past its time, on the clock given
    let (_silent, heard) = peer_of(&broker, ("silent", &[&["bead", "s", "interop"]])).await;
    let timing = crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions {
        timeout: Some(Duration::from_secs(1)),
        ..BrokerTransportClientConnectOptions::new("interop")
    }));

    assert_eq!(clock.dues(), [Duration::from_secs(1)], "its time armed");
    until(|| heard.parcels().len() == 1, "its OPEN reaches the name").await;
    clock.advance(Duration::from_secs(1)).await;
    let timed_out = timing.await.expect("joined").expect_err("past its time");
    assert!(
        matches!(
            timed_out,
            TransportError::TimedOut(timeout) if timeout == Duration::from_secs(1)
        ),
        "timed out"
    );
    assert_eq!(timed_out.to_string(), "timed out after 1000ms");

    // then given up by its signal
    let cancelling = CancellationToken::new();
    let cancelled = crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions {
        signal: Some(cancelling.clone()),
        ..BrokerTransportClientConnectOptions::new("interop")
    }));

    until(|| heard.parcels().len() == 2, "its OPEN reaches the name").await;
    cancelling.cancel();
    assert!(
        matches!(
            cancelled.await.expect("joined"),
            Err(TransportError::Cancelled { .. })
        ),
        "cancelled"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");

    // what it cannot take, refused before anything moves
    let longest = "x".repeat(65);

    for server in ["", "a.b", &longest] {
        assert!(
            matches!(
                client
                    .connect(&BrokerTransportClientConnectOptions::new(server))
                    .await,
                Err(TransportError::Refused(_))
            ),
            "{server} refused"
        );
    }

    assert!(client.send(data(&[1])).is_err(), "nothing to send on");
    assert!(
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .is_err(),
        "nothing to close"
    );
    assert_eq!(
        (client.carries("Bearer token"), client.carries(" padded")),
        (true, false),
        "a field value carried"
    );
    assert_eq!(heard.parcels().len(), 2, "two OPENs went");
    ada.stop().await;
}

#[tokio::test]
async fn says_whether_it_is_open_through_its_connect_its_reconnection_and_its_close() {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair
        .client_participant
        .client(&BrokerTransportClientOptions::default())
        .unwrap();

    assert!(!client.is_open());
    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .unwrap();
    assert!(client.is_open());
    client
        .reconnect(&TransportClientReconnectOptions::default())
        .unwrap()
        .await
        .unwrap();
    assert!(client.is_open());
    client
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap()
        .await;
    assert!(!client.is_open());
    pair.stop().await;
}

#[tokio::test]
async fn reconnects_through_the_name_it_serves_a_pair_drawn_anew() {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair.connect().await;
    let before = client.pair().expect("a pair");
    let told = Arc::new(ClientTold::default());

    client.listen(Arc::new(AtClient(Arc::clone(&told))));
    client
        .reconnect(&TransportClientReconnectOptions::default())
        .expect("reconnecting")
        .await
        .expect("reconnected");
    until(
        || locked(&pair.told.opened).len() == 2 && locked(&pair.told.closed).len() == 1,
        "the server tells the new connection open, and the one it replaced closed",
    )
    .await;

    let after = client.pair().expect("a pair");

    // * a new connection through the same name, both its halves drawn anew
    assert_eq!(
        (client.ready_state(), *locked(&told.reconnects)),
        (ReadyState::Open, 1),
        "reconnected, told once"
    );
    assert_ne!(before.0, after.0, "its opener's half drawn anew");
    assert_ne!(before.1, after.1, "its acceptor's half drawn anew");
    assert_eq!(
        locked(&pair.told.opened)
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>(),
        [
            "type=BROKER;participant=client;ordinal=1",
            "type=BROKER;participant=client;ordinal=2"
        ],
        "each told open"
    );
    assert_eq!(
        locked(&pair.told.closed)
            .iter()
            .map(|(is_clean, handle)| (*is_clean, handle.to_string()))
            .collect::<Vec<_>>(),
        [(false, "type=BROKER;participant=client;ordinal=1".to_owned())],
        "the one replaced closed"
    );
    assert_eq!(
        pair.server
            .gauges()
            .and_then(|gauges| gauges.counts.get("connections").copied()),
        Some(1),
        "one held"
    );
    pair.stop().await;
}

// spec 15.12.17: the twin of "paused before its connect opened, holds what its server sent, and
// hands it in order once resumed": a pause outlasts its connection, the one it opens paused as it
// is made
#[tokio::test]
async fn paused_before_its_connect_opened_holds_what_its_server_sent_and_hands_it_in_order_once_resumed()
 {
    struct Telling {
        told: Arc<Mutex<Vec<Vec<u8>>>>,
    }

    impl ClientListener for Telling {
        fn on_message(&self, message: TransportMessage) {
            locked(&self.told).push(message.data.to_vec());
        }
    }

    let broker = broker();
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let (peer, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
    let client = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let told: Arc<Mutex<Vec<Vec<u8>>>> = Arc::default();

    client.listen(Arc::new(Telling {
        told: Arc::clone(&told),
    }));
    client.pause();

    let connecting =
        crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));
    let opener = opener_of(&heard).await;

    publish_to(&peer, (INBOX, accept_of(opener))).await;
    connecting.await.expect("joined").expect("connected");

    for (sequence, byte) in [(2, 0x01), (3, 0x02)] {
        publish_to(
            &peer,
            (
                INBOX,
                write_parcel(&Parcel {
                    opener,
                    acceptor: HALF,
                    sequence,
                    carried: Some(Bytes::copy_from_slice(&[0xA1, byte])),
                    ..Parcel::of(kinds::DATA)
                })
                .expect("written")
                .to_vec(),
            ),
        )
        .await;
    }

    settle().await;

    assert!(locked(&told).is_empty(), "nothing told while paused");
    assert_eq!(client.ready_state(), ReadyState::Open, "open");

    client.resume();
    until(|| locked(&told).len() == 2, "what it held told").await;
    assert_eq!(
        *locked(&told),
        [vec![0xA1, 0x01], vec![0xA1, 0x02]],
        "in order"
    );
    ada.stop().await;
}

#[tokio::test]
async fn hands_on_an_envelope_its_server_sent_as_it_accepted_once_its_connect_opened() {
    // what it tells, and where it stood as it told it
    type Told = Arc<Mutex<Vec<(ReadyState, Vec<u8>)>>>;

    struct Standing {
        client: BrokerTransportClient,
        told: Told,
    }

    impl ClientListener for Standing {
        fn on_message(&self, message: TransportMessage) {
            locked(&self.told).push((self.client.ready_state(), message.data.to_vec()));
        }
    }

    let broker = broker();
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let (peer, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
    let client = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let told: Told = Arc::default();

    client.listen(Arc::new(Standing {
        client: client.clone(),
        told: Arc::clone(&told),
    }));

    let connecting =
        crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));
    let opener = opener_of(&heard).await;

    // * its ACCEPT and an envelope after it, published in one turn: the envelope comes before its
    // connect returned, and is told once it opened
    let accepting = publish_to(&peer, (INBOX, accept_of(opener)));
    let sending = publish_to(
        &peer,
        (
            INBOX,
            write_parcel(&Parcel {
                opener,
                acceptor: HALF,
                sequence: 2,
                carried: Some(Bytes::from_static(&[0xA1, 0x16])),
                ..Parcel::of(kinds::DATA)
            })
            .expect("written")
            .to_vec(),
        ),
    );

    accepting.await;
    sending.await;
    connecting.await.expect("joined").expect("connected");
    until(|| !locked(&told).is_empty(), "the envelope told").await;
    assert_eq!(
        *locked(&told),
        [(ReadyState::Open, vec![0xA1, 0x16])],
        "told once open"
    );
    ada.stop().await;
}

#[tokio::test]
async fn fails_a_connect_its_server_refused_as_malformed_or_closed_as_it_opened_telling_no_close_and_tells_one_once_it_opened()
 {
    let broker = broker();
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let (peer, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
    let client = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let told = Arc::new(ClientTold::default());

    client.listen(Arc::new(AtClient(Arc::clone(&told))));

    // refused 400: its refusal the source, named as section 15.6 names it
    let refusing =
        crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));
    let opener = opener_of(&heard).await;

    publish_to(
        &peer,
        (
            INBOX,
            write_parcel(&Parcel {
                opener,
                sequence: 1,
                status: Some(400),
                ..Parcel::of(kinds::REFUSE)
            })
            .expect("written")
            .to_vec(),
        ),
    )
    .await;

    let refused = refusal_of(&refusing.await.expect("joined")).expect("a refusal");

    assert_eq!(
        (refused.to_string(), refused.reason(), refused.status()),
        (
            "the server refused the connection: 400 malformed".to_owned(),
            "malformed",
            Some(400)
        ),
        "refused 400"
    );

    // * accepted, then closed in the same turn, before its connect returned: the connect fails, and
    // no close is told
    locked(&heard.messages).clear();

    let closing =
        crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));
    let opener = opener_of(&heard).await;
    // each publish takes effect as it is made: both go before either is awaited
    let accepting = peer.publish(BrokerPublication::new(
        INBOX,
        Bytes::from(accept_of(opener)),
    ));
    let closed = peer.publish(BrokerPublication::new(
        INBOX,
        write_parcel(&Parcel {
            opener,
            acceptor: HALF,
            sequence: 2,
            code: Some(1_000),
            ..Parcel::of(kinds::CLOSE)
        })
        .expect("written"),
    ));

    accepting.await.expect("published");
    closed.await.expect("published");
    assert_eq!(
        closing
            .await
            .expect("joined")
            .expect_err("failed")
            .to_string(),
        "the server closed the connection as it opened",
        "closed as it opened"
    );
    settle().await;
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert!(locked(&told.closes).is_empty(), "no close told");

    // once it opened, its server's close is told, unclean but for 1000
    locked(&heard.messages).clear();

    let opening =
        crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));
    let lasting = opener_of(&heard).await;

    publish_to(&peer, (INBOX, accept_of(lasting))).await;
    opening.await.expect("joined").expect("connected");
    publish_to(
        &peer,
        (
            INBOX,
            write_parcel(&Parcel {
                opener: lasting,
                acceptor: HALF,
                sequence: 2,
                code: Some(1_001),
                ..Parcel::of(kinds::CLOSE)
            })
            .expect("written")
            .to_vec(),
        ),
    )
    .await;
    until(|| !locked(&told.closes).is_empty(), "its close told").await;
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert_eq!(*locked(&told.closes), [(false, false)], "unclean");
    ada.stop().await;
}

#[tokio::test]
async fn refuses_to_send_a_credential_no_field_carries_or_what_is_no_envelope_keeping_its_connection_and_closes_it_by_a_reset_where_its_disconnect_is_not_clean()
 {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair.connect().await;

    assert_eq!(
        client
            .send(TransportMessage {
                credential: Some(" padded".to_owned()),
                ..data(&[0xA1])
            })
            .expect_err("refused")
            .to_string(),
        "a credential holds visible ASCII, spaces and tabs alone, none first or last",
        "refused"
    );
    assert_eq!(client.ready_state(), ReadyState::Open, "kept");

    // * a text is no envelope: refused before anything goes, ahead of its credential, its
    // connection kept (spec 15.2)
    let text = client
        .send(TransportMessage {
            credential: Some(" padded".to_owned()),
            is_text: true,
            ..data(b"hi")
        })
        .expect_err("a text");

    assert!(
        matches!(&text, RouterError::Other(error) if error.downcast_ref::<ProgrammerError>().is_some()),
        "a misuse: {text:?}"
    );
    assert_eq!(
        text.to_string(),
        "a broker connection carries envelopes, as bytes",
        "said why"
    );
    assert_eq!(client.ready_state(), ReadyState::Open, "kept");

    // * not clean: a RESET, its server told unclean
    drop(
        client
            .disconnect(&TransportClientDisconnectOptions {
                is_clean: Some(false),
                ..TransportClientDisconnectOptions::default()
            })
            .expect("closed"),
    );
    until(
        || locked(&pair.told.closed).len() == 1,
        "the server tells the connection closed",
    )
    .await;
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert_eq!(
        locked(&pair.told.closed)
            .iter()
            .map(|(is_clean, handle)| (*is_clean, handle.to_string()))
            .collect::<Vec<_>>(),
        [(false, "type=BROKER;participant=client;ordinal=1".to_owned())],
        "told unclean"
    );

    // * closed: its send a disconnection, its disconnect refused by its ready state (debugging 9.7)
    let unsent = client.send(data(&[0xA1])).expect_err("closed");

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
    pair.stop().await;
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
// * CLOSING is left out: its disconnect passes it within its call, closed as it returns, its CLOSE
// posted to its participant and never awaited
#[tokio::test]
async fn refuses_a_send_by_its_ready_state_before_the_open_and_as_a_disconnection_after_it_in_each_state_it_holds()
 {
    let broker = broker();
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let (peer, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
    let client = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let mut told = Vec::new();

    // never connected
    told.push(("UNINITIALIZED", sent_in(client.send(data(&[0xA1])))));

    // its OPEN unanswered
    let refusing =
        crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));
    let opener = opener_of(&heard).await;

    assert_eq!(client.ready_state(), ReadyState::Connecting);
    told.push(("CONNECTING", sent_in(client.send(data(&[0xA1])))));

    // a connect its server refused: closed
    publish_to(
        &peer,
        (
            INBOX,
            write_parcel(&Parcel {
                opener,
                sequence: 1,
                status: Some(400),
                ..Parcel::of(kinds::REFUSE)
            })
            .expect("written")
            .to_vec(),
        ),
    )
    .await;
    refusing
        .await
        .expect("joined")
        .expect_err("refused by its server");
    told.push(("CLOSED, failed", sent_in(client.send(data(&[0xA1])))));

    // a reconnection's attempt, its OPEN unanswered
    locked(&heard.messages).clear();

    let reconnecting = crate::testing::spawn(
        client
            .reconnect(&TransportClientReconnectOptions::default())
            .expect("reconnecting"),
    );
    let opener = opener_of(&heard).await;

    assert_eq!(client.ready_state(), ReadyState::Reconnecting);
    told.push(("RECONNECTING", sent_in(client.send(data(&[0xA1])))));
    publish_to(&peer, (INBOX, accept_of(opener))).await;
    reconnecting.await.expect("joined").expect("reconnected");
    told.push(("OPEN", sent_in(client.send(data(&[0xA1])))));

    // closed by its own disconnect
    drop(
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("open"),
    );
    told.push(("CLOSED", sent_in(client.send(data(&[0xA1])))));

    told.extend(dispose_state_cases().await);

    assert_eq!(
        told,
        [
            ("UNINITIALIZED", "ready state UNINITIALIZED".to_owned()),
            ("CONNECTING", "ready state CONNECTING".to_owned()),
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
    ada.stop().await;
}

#[tokio::test]
async fn fails_a_connect_under_way_once_disposed_its_link_up_or_not_yet() {
    let broker = broker();
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let (_peer, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
    let disposed = "the transport client was disposed as it connected";

    // * disposed before its link is up: no OPEN goes
    let early = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let linking = early.connect(&BrokerTransportClientConnectOptions::new("interop"));

    early.drop_all();
    assert_eq!(
        linking.await.expect_err("failed").to_string(),
        disposed,
        "disposed as its link came up"
    );

    // disposed as its OPEN awaits its answer, the one OPEN that went
    let client = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let connecting =
        crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));

    opener_of(&heard).await;
    assert_eq!(heard.parcels().len(), 1, "one OPEN went");
    client.drop_all();
    assert_eq!(
        connecting
            .await
            .expect("joined")
            .expect_err("failed")
            .to_string(),
        disposed,
        "disposed as it awaited its answer"
    );
    ada.stop().await;
}

#[tokio::test]
async fn reports_what_a_listener_of_its_events_threw_and_tells_the_listeners_after_it() {
    struct Throwing;

    impl ClientListener for Throwing {
        fn on_message(&self, _message: TransportMessage) {
            panic!("a message listener threw");
        }
    }

    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair.connect().await;
    let told = Arc::new(ClientTold::default());

    client.listen(Arc::new(Throwing));
    client.listen(Arc::new(AtClient(Arc::clone(&told))));

    let handle = locked(&pair.told.opened)
        .first()
        .cloned()
        .expect("a handle");

    pair.server
        .send(
            data(&[0xA1, 0x16, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01]),
            &handle,
        )
        .expect("sent");
    until(
        || locked(&told.messages).len() == 1 && locked(&told.errors).len() == 1,
        "the envelope told, and the throw reported",
    )
    .await;
    assert_eq!(
        *locked(&told.errors),
        ["a listener panicked: a message listener threw"],
        "reported"
    );
    assert_eq!(
        locked(&told.messages)
            .iter()
            .map(|message| message.data.len())
            .collect::<Vec<_>>(),
        [8],
        "told the listener after it"
    );
    assert_eq!(client.ready_state(), ReadyState::Open, "kept");
    pair.stop().await;
}

#[tokio::test]
async fn refuses_a_connect_while_one_is_under_way_or_one_given_up_already() {
    let broker = broker();
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let (_peer, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
    let client = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    // none held: not secure
    assert_eq!(
        (client.is_secure(), client.pair()),
        (false, None),
        "none held"
    );

    // given up already: refused, nothing sent
    let given_up = CancellationToken::new();

    given_up.cancel();
    assert!(
        matches!(
            client
                .connect(&BrokerTransportClientConnectOptions {
                    signal: Some(given_up),
                    ..BrokerTransportClientConnectOptions::new("interop")
                })
                .await,
            Err(TransportError::Cancelled { .. })
        ),
        "cancelled already"
    );
    assert_eq!(
        client.ready_state(),
        ReadyState::Uninitialized,
        "nothing moved"
    );
    // and its target kept nowhere: a client never connected still
    assert_eq!(
        client
            .reconnect(&TransportClientReconnectOptions::default())
            .map(drop)
            .expect_err("refused")
            .to_string(),
        "the transport client was never connected",
        "its target as it was"
    );

    let connecting =
        crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));

    // * one under way: a second is refused, and the first goes on
    assert_eq!(
        client
            .connect(&BrokerTransportClientConnectOptions::new("interop"))
            .await
            .expect_err("refused")
            .to_string(),
        "the transport client is already connecting",
        "refused"
    );
    opener_of(&heard).await;
    client.drop_all();
    assert!(
        matches!(
            connecting.await.expect("joined"),
            Err(TransportError::Connect(_))
        ),
        "the first fails once disposed"
    );
    ada.stop().await;
}

// spec 1.4
#[tokio::test]
async fn refuses_a_fixed_delay_out_of_bounds_as_reconnect_is_called_nothing_changed() {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair.connect().await;
    let told = Arc::new(ClientTold::default());
    let before = client.pair().expect("a pair");
    let cancelled = CancellationToken::new();
    let fixed = |delay: Duration| TransportClientReconnectOptions {
        delay: Some(TransportClientReconnectDelay::Fixed(delay)),
        signal: Some(cancelled.clone()),
        ..TransportClientReconnectOptions::default()
    };

    cancelled.cancel();
    client.listen(Arc::new(AtClient(Arc::clone(&told))));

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

    settle().await;

    // nothing changed: open, its connection kept, no reconnect told and no close
    assert_eq!(
        (
            client.ready_state(),
            client.pair(),
            *locked(&told.reconnects)
        ),
        (ReadyState::Open, Some(before), 0),
        "still open on its pair, no reconnect told"
    );
    assert!(locked(&told.closes).is_empty(), "no close told");
    assert!(
        locked(&pair.told.closed).is_empty(),
        "no close at its server"
    );

    // its state's guards first: a client never connected says so
    let never = pair
        .client_participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    assert_eq!(
        never
            .reconnect(&fixed(NEVER))
            .map(drop)
            .expect_err("refused")
            .to_string(),
        "the transport client was never connected",
        "its state first"
    );
    pair.stop().await;
}

#[tokio::test]
async fn refuses_a_reconnection_never_connected_under_way_while_it_connects_or_given_up_already_and_ends_closed_once_its_attempts_run_out()
 {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair
        .client_participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let (_silent, _heard) = peer_of(&pair.broker, ("silent", &[&["bead", "s", "quiet"]])).await;
    let refusal =
        |outcome: Result<_, TransportError>| outcome.map(drop).expect_err("refused").to_string();

    assert_eq!(
        refusal(client.reconnect(&TransportClientReconnectOptions::default())),
        "the transport client was never connected",
        "never connected"
    );

    // a connect to a name nobody answers, given up once refused its reconnection
    let giving = CancellationToken::new();
    let connecting = crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions {
        signal: Some(giving.clone()),
        ..BrokerTransportClientConnectOptions::new("quiet")
    }));

    crate::testing::yield_now().await;
    assert_eq!(
        refusal(client.reconnect(&TransportClientReconnectOptions::default())),
        "the transport client cannot reconnect while connecting",
        "while it connects"
    );
    giving.cancel();
    assert!(
        matches!(
            connecting.await.expect("joined"),
            Err(TransportError::Cancelled { .. })
        ),
        "cancelled"
    );

    // given up already: the open connection left alone
    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");

    let given_up = CancellationToken::new();

    given_up.cancel();
    assert!(
        matches!(
            client.reconnect(&TransportClientReconnectOptions {
                signal: Some(given_up),
                ..TransportClientReconnectOptions::default()
            }),
            Err(TransportError::Cancelled { .. })
        ),
        "given up already"
    );
    assert_eq!(client.ready_state(), ReadyState::Open, "left alone");

    // * nothing serves the name any more: a reconnection under way refuses another, and ends
    // closed once its attempts run out
    pair.server.stop().await.expect("stopped");
    until(
        || client.ready_state() == ReadyState::Closed,
        "its server's stop closes its connection",
    )
    .await;

    let reconnecting = client
        .reconnect(&TransportClientReconnectOptions {
            delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_millis(
                100,
            ))),
            maximum_attempts: Some(2),
            ..TransportClientReconnectOptions::default()
        })
        .expect("reconnecting");

    assert_eq!(
        refusal(client.reconnect(&TransportClientReconnectOptions::default())),
        "the transport client is already reconnecting",
        "under way"
    );
    assert_eq!(
        reconnecting.await.expect_err("ran out").to_string(),
        "attempt 2 reached",
        "its attempts ran out"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    pair.stop().await;
}

// the delays its reconnection told, each as it told it, at a delay of 60 s
fn tapping() -> (Arc<Mutex<Vec<Duration>>>, TransportClientReconnectOptions) {
    let tapped: Arc<Mutex<Vec<Duration>>> = Arc::default();
    let told = Arc::clone(&tapped);
    let options = TransportClientReconnectOptions {
        delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_secs(
            60,
        ))),
        tap: Some(Arc::new(move |delay, _attempt| {
            locked(&told).push(delay);
        })),
        ..TransportClientReconnectOptions::default()
    };

    (tapped, options)
}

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

// spec 15.21
#[tokio::test]
async fn refuses_a_connect_or_a_reconnect_once_its_participant_is_disposed_its_state_kept_no_reconnect_told()
 {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let never = pair
        .client_participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let connected = pair.connect().await;
    let told = Arc::new(ClientTold::default());
    let (tapped, options) = tapping();

    connected.listen(Arc::new(AtClient(Arc::clone(&told))));
    pair.client_participant.dispose().await;
    until(
        || connected.ready_state() == ReadyState::Closed,
        "closed as its participant is disposed",
    )
    .await;

    // * a client never connected: its connect a misuse, its state and its target kept
    let refused = never
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await;

    assert!(
        matches!(&refused, Err(TransportError::Refused(_))),
        "a misuse"
    );
    assert_eq!(
        refused.expect_err("refused").to_string(),
        "the participant client is disposed",
        "its words"
    );
    assert_eq!(
        never.ready_state(),
        ReadyState::Uninitialized,
        "its state kept"
    );
    assert_eq!(
        never
            .reconnect(&TransportClientReconnectOptions::default())
            .map(drop)
            .expect_err("refused")
            .to_string(),
        "the transport client was never connected",
        "no target kept"
    );

    // * a client its participant's dispose closed: its reconnect a misuse, no reconnect told
    let refused = connected.reconnect(&options).map(drop);

    assert!(
        matches!(&refused, Err(TransportError::Refused(_))),
        "a misuse"
    );
    assert_eq!(
        refused.expect_err("refused").to_string(),
        "the participant client is disposed",
        "its words"
    );
    settle().await;
    assert_eq!(
        (connected.ready_state(), *locked(&told.reconnects)),
        (ReadyState::Closed, 0),
        "closed still, no reconnect told"
    );
    assert!(locked(&tapped).is_empty(), "no wait told");
    pair.stop().await;
}

// spec 15.21, 1.4
#[tokio::test]
async fn refuses_a_reconnect_for_its_participant_disposed_before_a_fixed_delay_out_of_bounds_or_a_signal_cancelled()
 {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair.connect().await;
    let cancelled = CancellationToken::new();

    cancelled.cancel();
    drop(pair.client_participant.dispose());
    assert_eq!(
        client
            .reconnect(&TransportClientReconnectOptions {
                delay: Some(TransportClientReconnectDelay::Fixed(NEVER)),
                signal: Some(cancelled),
                ..TransportClientReconnectOptions::default()
            })
            .map(drop)
            .expect_err("refused")
            .to_string(),
        "the participant client is disposed",
        "its words"
    );
    pair.stop().await;
}

// spec 15.15, 1.4: each connect breaks one check and every one after it, and is refused in that
// check's words, moving nothing; a dispose made and not awaited leaves its state open meanwhile
#[tokio::test]
async fn refuses_what_a_connect_is_given_in_15_15_s_order_the_first_that_fails() {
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
            "a server's name is a token of base64url's alphabet, 1 to 64 characters, not \"a.b\"",
        ),
        (3, "the participant client is disposed"),
        (4, "the transport client is already open"),
    ] {
        let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
        let client = pair.connect().await;
        let options = BrokerTransportClientConnectOptions {
            timeout: (broken <= 1).then_some(Duration::ZERO),
            signal: Some(cancelled.clone()),
            ..BrokerTransportClientConnectOptions::new(if broken <= 2 { "a.b" } else { "echo" })
        };

        if broken == 0 {
            drop(client.dispose());
        }
        if broken <= 3 {
            drop(pair.client_participant.dispose());
        }

        let refused = client.connect(&options);

        if broken > 0 {
            assert_eq!(client.ready_state(), ReadyState::Open, "its state kept");
        }

        assert_eq!(error_of(refused.await), words, "check {broken}");
        pair.stop().await;
    }

    // * its signal alone: its state and the server a reconnection connects to kept
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair.connect().await;

    drop(
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("closed"),
    );
    until(|| client.ready_state() == ReadyState::Closed, "closed").await;
    assert_eq!(
        error_of(
            client
                .connect(&BrokerTransportClientConnectOptions {
                    signal: Some(cancelled),
                    ..BrokerTransportClientConnectOptions::new("echo")
                })
                .await
        ),
        "the connect was cancelled",
        "its signal last"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed still");
    client
        .reconnect(&TransportClientReconnectOptions::default())
        .expect("a target kept")
        .await
        .expect("connected again to the server it kept");
    pair.stop().await;
}

// spec 15.15, 15.21
#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "a twin plays its sentence whole, as the other sides' twins do"
)]
async fn ends_its_reconnection_as_its_participant_stops_in_a_wait_or_in_an_attempt_no_wait_told_after_it()
 {
    // in a wait: on the test's clock, its first attempt refused at once, nothing serving the name
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let broker = MemoryBroker::new(&MemoryBrokerOptions {
        clock: Some(Arc::clone(&shared)),
        ..MemoryBrokerOptions::default()
    })
    .expect("a broker");
    let (server_participant, server) = serving(&broker).await;
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions {
            clock: Some(Arc::clone(&shared)),
            ..BrokerParticipantOptions::default()
        },
    );
    let client = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    server.stop().await.expect("stopped");
    until(
        || client.ready_state() == ReadyState::Closed,
        "closed as its server stops",
    )
    .await;

    let (tapped, options) = tapping();
    let reconnecting = crate::testing::spawn(client.reconnect(&options).expect("reconnecting"));

    until(|| locked(&tapped).len() == 1, "its first wait told").await;

    let before = shared.monotonic();

    ada.stop().await;
    until(
        || reconnecting.is_finished(),
        "ended without the clock moved",
    )
    .await;

    // * ended at once, cancelled, its wait not waited out, the stop its source
    let ended = reconnecting.await.expect("joined");

    assert_eq!(
        cancel_of(&ended),
        Some((
            "the reconnection was cancelled".to_owned(),
            Some("the participant ada stopped".to_owned())
        )),
        "cancelled by its stop: {ended:?}"
    );
    assert_eq!(shared.monotonic(), before, "the clock not moved");
    assert_eq!(
        *locked(&tapped),
        [Duration::from_secs(60)],
        "no wait told after its stop"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert!(!ada.is_linked(), "not linked");
    server_participant.stop().await;

    // in an attempt: its link's start held as it connects again, its participant's own
    // reconnection off
    let broker = super::broker();
    let (server_participant, _server) = serving(&broker).await;
    let bob = adapter_of(&broker, "bob");
    let holding = Arc::new(Calling {
        holds: Some(1),
        ..Calling::of(bob.clone())
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&holding);
    let participant = BrokerParticipant::new(
        adapter,
        &BrokerParticipantOptions {
            reconnects: Some(false),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    bob.lose();
    until(
        || client.ready_state() == ReadyState::Closed,
        "closed as its link goes down",
    )
    .await;

    let (tapped, options) = tapping();
    let reconnecting = crate::testing::spawn(client.reconnect(&options).expect("reconnecting"));

    until(|| holding.holding() == 1, "its attempt's link held").await;

    let stopping = crate::testing::spawn(participant.stop());

    until(|| reconnecting.is_finished(), "its reconnection ended").await;

    // * its attempt fails, and its reconnection ends, cancelled, no wait told after its stop, the
    // stop its source
    let ended = reconnecting.await.expect("joined");

    assert_eq!(
        cancel_of(&ended),
        Some((
            "the reconnection was cancelled".to_owned(),
            Some("the participant bob stopped".to_owned())
        )),
        "cancelled by its stop: {ended:?}"
    );
    assert!(holding.release(), "released");
    stopping.await.expect("joined");
    settle().await;
    assert!(locked(&tapped).is_empty(), "no wait told");
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert!(
        !participant.is_linked() && !bob.is_linked(),
        "neither linked"
    );
    server_participant.stop().await;
}

// spec 15.21
// ! on two threads: its connect may run while the turn that tells the loss still does
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn connects_over_its_participant_s_next_link_where_it_connects_again_as_its_link_s_loss_closes_it_whether_or_not_that_participant_reconnects_by_itself()
 {
    struct Again {
        client: BrokerTransportClient,
        connects: Arc<Mutex<Vec<Connect>>>,
    }

    impl ClientListener for Again {
        fn on_close(&self, _was_clean: bool, _is_quick: bool) {
            locked(&self.connects).push(
                self.client
                    .connect(&BrokerTransportClientConnectOptions::new("interop")),
            );
            // ! a worker keeps the last task it spawned to itself: one more lets the other worker
            // take the connect while the loss is still told
            drop(crate::testing::spawn(async {}));
        }
    }

    for reconnects in [false, true] {
        let broker = broker();
        let (server_participant, _server) = serving(&broker).await;
        let ada = adapter_of(&broker, "ada");
        let calling = Arc::new(Calling::of(ada.clone()));
        let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&calling);
        let participant = BrokerParticipant::new(
            adapter,
            &BrokerParticipantOptions {
                reconnects: Some(reconnects),
                ..BrokerParticipantOptions::default()
            },
        )
        .expect("a participant");
        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let connects: Arc<Mutex<Vec<Connect>>> = Arc::default();

        client
            .connect(&BrokerTransportClientConnectOptions::new("interop"))
            .await
            .expect("connected");
        client.listen(Arc::new(Again {
            client: client.clone(),
            connects: Arc::clone(&connects),
        }));
        ada.lose();
        until(
            || !locked(&connects).is_empty(),
            "closed as its link goes down",
        )
        .await;

        let again = locked(&connects).pop().expect("its connect");

        crate::testing::patience(PATIENCE, again)
            .await
            .expect("settled within its patience")
            .expect("connected again");
        assert_eq!(client.ready_state(), ReadyState::Open, "open again");

        // * a start called now shares that link
        participant.start().await.expect("started");
        assert!(participant.is_linked(), "linked");
        assert_eq!(
            locked(&calling.calls)
                .iter()
                .filter(|call| *call == "start")
                .count(),
            2,
            "linked twice in all"
        );
        participant.stop().await;
        server_participant.stop().await;
    }
}

// spec 15.21
#[tokio::test]
async fn retries_its_connect_when_its_adapter_refuses_its_link_s_start_as_its_participant_s_own_reconnection_does()
 {
    let broker = broker();
    let (server_participant, server) = serving(&broker).await;
    let refusing = Arc::new(Calling {
        refuses: Some(2),
        ..Calling::of(adapter_of(&broker, "fli"))
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&refusing);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    // * its connect fails as a connect, the adapter's misuse its source
    let failed = client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await;

    assert!(
        matches!(&failed, Err(TransportError::Connect(_))),
        "a connect's failure: {failed:?}"
    );
    assert_eq!(
        failed
            .as_ref()
            .err()
            .and_then(|error| misuse_in(error))
            .map(|misuse| misuse.to_string())
            .as_deref(),
        Some("the link of fli is up already"),
        "its cause"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");

    // * then its reconnection tries again, and connects after one wait
    let (tapped, options) = tapping();
    let options = TransportClientReconnectOptions {
        delay: Some(TransportClientReconnectDelay::Fixed(Duration::ZERO)),
        ..options
    };

    client
        .reconnect(&options)
        .expect("reconnecting")
        .await
        .expect("connected");
    assert_eq!(locked(&tapped).len(), 1, "one wait");
    assert_eq!(client.ready_state(), ReadyState::Open, "open");
    participant.stop().await;
    server.stop().await.expect("stopped");
    server_participant.stop().await;
}

// spec 15.21
#[tokio::test]
async fn fails_a_connect_awaiting_its_participant_s_link_at_once_as_the_participant_stops_at_its_start_or_as_it_links_anew_stopped_as_it_connected()
 {
    // at its start: its link's first start held, on the test's clock, its connect's time never
    // passed
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let broker = broker();
    let holding = Arc::new(Calling {
        holds: Some(0),
        ..Calling::of(adapter_of(&broker, "ada"))
    });
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&holding),
        &BrokerParticipantOptions {
            clock: Some(Arc::clone(&shared)),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let connecting =
        crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));

    until(|| holding.holding() == 1, "its link's start held").await;

    let before = shared.monotonic();
    let stopping = crate::testing::spawn(participant.stop());

    // * it fails at once, its participant's start held still
    until(|| connecting.is_finished(), "its connect ended").await;

    let failed = connecting.await.expect("joined");

    assert!(
        matches!(&failed, Err(TransportError::Connect(_))),
        "a connect's failure: {failed:?}"
    );
    assert_eq!(
        failed.expect_err("failed").to_string(),
        "the participant ada stopped as it connected",
        "its words"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert!(holding.release(), "released");
    stopping.await.expect("joined");

    // as it links anew: its link lost, each attempt of its own reconnection refused, and a wait of
    // 60 s never passed on the test's clock
    let refusing = Arc::new(Calling {
        starts: Some(1),
        ..Calling::of(adapter_of(&broker, "bob"))
    });
    let (tapped, reconnect) = tapping();
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&refusing),
        &BrokerParticipantOptions {
            clock: Some(Arc::clone(&shared)),
            reconnect: Some(reconnect),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    participant.start().await.expect("started");
    refusing.inner.lose();
    until(
        || locked(&tapped).len() == 1,
        "its reconnection's wait told",
    )
    .await;

    let connecting =
        crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("interop")));

    settle().await;
    assert!(!connecting.is_finished(), "its connect awaits its link");
    participant.stop().await;
    until(|| connecting.is_finished(), "its connect ended").await;

    // * it fails at once, stopped as it connected, neither its time nor the wait passed
    assert_eq!(
        connecting
            .await
            .expect("joined")
            .expect_err("failed")
            .to_string(),
        "the participant bob stopped as it connected",
        "its words"
    );
    assert_eq!(shared.monotonic(), before, "the clock not moved");
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert!(!participant.is_linked(), "not linked");
}

// spec 15.21
#[tokio::test]
async fn ends_a_reconnection_called_while_its_participant_stops_and_links_its_participant_anew_by_one_called_once_that_stop_settled()
 {
    let broker = broker();
    let (server_participant, _server) = serving(&broker).await;
    let holding = Arc::new(Calling {
        holds_stops: true,
        ..Calling::of(adapter_of(&broker, "ada"))
    });
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&holding),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let told = Arc::new(ClientTold::default());

    client.listen(Arc::new(AtClient(Arc::clone(&told))));
    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");

    let former = participant.incarnation();

    // * called while its participant's stop is under way: it ends at once, cancelled, the stop its
    // source, no wait told
    let stopping = crate::testing::spawn(participant.stop());

    until(|| holding.stopping() == 1, "its adapter's stop held").await;
    until(
        || client.ready_state() == ReadyState::Closed,
        "closed as its participant stops",
    )
    .await;

    let (tapped, options) = tapping();
    let ended = client.reconnect(&options).expect("reconnecting").await;

    assert_eq!(
        cancel_of(&ended),
        Some((
            "the reconnection was cancelled".to_owned(),
            Some("the participant ada stopped".to_owned())
        )),
        "cancelled by its stop: {ended:?}"
    );
    assert!(locked(&tapped).is_empty(), "no wait told");
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert!(holding.release_stop(), "released");
    stopping.await.expect("joined");

    // * called once that stop settled: it links its participant anew, another incarnation
    client
        .reconnect(&options)
        .expect("reconnecting")
        .await
        .expect("reconnected");
    assert_eq!(client.ready_state(), ReadyState::Open, "open");
    assert!(participant.is_linked(), "linked anew");
    assert_ne!(participant.incarnation(), former, "another incarnation");
    assert!(locked(&tapped).is_empty(), "no wait told");
    assert_eq!(*locked(&told.reconnects), 2, "each reconnect told");

    let disposing = crate::testing::spawn(participant.dispose());

    until(|| holding.stopping() == 1, "its adapter's stop held").await;
    assert!(holding.release_stop(), "released");
    disposing.await.expect("joined");
    server_participant.stop().await;
}

// ── Its dispose, final (spec 15.15, decision 0059) ────────────────────────────────────────────

// what a connect or a reconnect after a dispose is refused with
fn is_refused_as_disposed(outcome: &Result<(), TransportError>) -> bool {
    matches!(outcome, Err(TransportError::Refused(refusal)) if refusal.message() == "the transport client is disposed")
}

// a connect to `interop`, waiting 100 ms at most
fn to_interop() -> BrokerTransportClientConnectOptions {
    BrokerTransportClientConnectOptions {
        timeout: Some(Duration::from_millis(100)),
        ..BrokerTransportClientConnectOptions::new("interop")
    }
}

#[tokio::test]
async fn a_dispose_disconnects_an_open_client_and_leaves_one_never_opened_closed() {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let connected = pair.connect().await;
    let told = Arc::new(ClientTold::default());

    connected.listen(Arc::new(AtClient(Arc::clone(&told))));
    connected.dispose().await.expect("disposed");
    until(|| !locked(&pair.told.closed).is_empty(), "its server told").await;

    assert_eq!(*locked(&told.closes), [(true, false)], "its clean close");
    assert!(
        locked(&pair.told.closed)
            .iter()
            .all(|(was_clean, _)| *was_clean),
        "closed cleanly at its server"
    );
    assert_eq!(connected.ready_state(), ReadyState::Closed, "closed");

    let fresh = pair
        .client_participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let fresh_told = Arc::new(ClientTold::default());

    fresh.listen(Arc::new(AtClient(Arc::clone(&fresh_told))));
    fresh.dispose().await.expect("disposed");

    assert!(locked(&fresh_told.closes).is_empty(), "nothing told");
    assert_eq!(fresh.ready_state(), ReadyState::Closed, "closed");
    pair.stop().await;
}

#[tokio::test]
async fn refuses_a_connect_or_a_reconnect_once_disposed_its_state_kept_no_reconnect_told() {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let connected = pair.connect().await;
    let told = Arc::new(ClientTold::default());
    let (tapped, options) = tapping();

    connected.listen(Arc::new(AtClient(Arc::clone(&told))));
    connected.dispose().await.expect("disposed");

    let opened = locked(&pair.told.opened).len();

    // * refused ahead of what else it would refuse: a timeout out of bounds, a name that is no
    // token, a client closed
    assert!(
        is_refused_as_disposed(
            &connected
                .connect(&BrokerTransportClientConnectOptions {
                    timeout: Some(Duration::ZERO),
                    ..to_interop()
                })
                .await
        ),
        "a timeout out of bounds"
    );
    assert!(
        is_refused_as_disposed(
            &connected
                .connect(&BrokerTransportClientConnectOptions::new("no token"))
                .await
        ),
        "a name that is no token"
    );
    assert!(
        is_refused_as_disposed(&connected.connect(&to_interop()).await),
        "a connect"
    );
    assert!(
        is_refused_as_disposed(&connected.reconnect(&options).map(drop)),
        "a reconnect"
    );

    // past a reconnection's first attempt, made at once, its connect's timeout, and 1 s
    crate::testing::rest(Duration::from_millis(100 + 1_000 + 1)).await;

    assert_eq!(*locked(&told.reconnects), 0, "no reconnect told");
    assert!(locked(&tapped).is_empty(), "no wait told");
    assert_eq!(locked(&pair.told.opened).len(), opened, "no connection");
    assert_eq!(connected.ready_state(), ReadyState::Closed, "closed still");

    // never connected: refused as disposed, not as never connected, closed still
    let never = pair
        .client_participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    never.dispose().await.expect("disposed");
    assert!(
        is_refused_as_disposed(&never.reconnect(&options).map(drop)),
        "a reconnect, never connected"
    );
    assert!(
        is_refused_as_disposed(&never.connect(&to_interop()).await),
        "a connect, never connected"
    );
    assert_eq!(never.ready_state(), ReadyState::Closed, "closed");
    pair.stop().await;
}

#[tokio::test]
async fn a_dispose_cancels_a_reconnection_under_way_which_reopens_no_connection() {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair
        .client_participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let (waited, mut waits) = tokio::sync::mpsc::unbounded_channel();

    client.connect(&to_interop()).await.expect("connected");

    // its first attempt refused: nothing serves the name
    pair.server.stop().await.expect("stopped");
    until(
        || client.ready_state() == ReadyState::Closed,
        "closed as its server stopped",
    )
    .await;

    let reconnection = client
        .reconnect(&TransportClientReconnectOptions {
            delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_millis(
                50,
            ))),
            maximum_attempts: Some(3),
            tap: Some(Arc::new(move |delay, attempt| {
                waited.send((delay, attempt)).ok();
            })),
            ..TransportClientReconnectOptions::default()
        })
        .expect("a reconnection");

    assert_eq!(
        crate::testing::patience(PATIENCE, waits.recv())
            .await
            .expect("in time"),
        Some((Duration::from_millis(50), 1)),
        "waiting after its first attempt"
    );

    // * the dispose between two attempts; the name is served again after it
    client.dispose().await.expect("disposed");

    let opened = locked(&pair.told.opened).len();

    pair.server.start().await.expect("started");
    // past the attempts left, each its delay and its connect's timeout, and 1 s
    crate::testing::rest(Duration::from_millis(1_500)).await;

    let refused = crate::testing::patience(PATIENCE, reconnection)
        .await
        .expect("in time");

    assert!(
        matches!(&refused, Err(TransportError::Cancelled { .. })),
        "cancelled: {refused:?}"
    );
    assert_eq!(locked(&pair.told.opened).len(), opened, "no connection");
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    pair.stop().await;
}

#[tokio::test]
async fn cancels_a_reconnection_before_its_first_attempt_when_its_start_listener_cancels() {
    struct Cancelling(CancellationToken);

    impl ClientListener for Cancelling {
        fn on_reconnect(&self) {
            self.0.cancel();
        }
    }

    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair.connect().await;
    let told = Arc::new(ClientTold::default());
    let signal = CancellationToken::new();

    client.listen(Arc::new(AtClient(Arc::clone(&told))));
    client.listen(Arc::new(Cancelling(signal.clone())));

    let cancelled = client
        .reconnect(&TransportClientReconnectOptions {
            maximum_attempts: Some(1),
            signal: Some(signal),
            ..TransportClientReconnectOptions::default()
        })
        .expect("a reconnection")
        .await;

    settle().await;
    assert_eq!(
        cancel_of(&cancelled).map(|(message, _)| message).as_deref(),
        Some("the reconnection was cancelled"),
        "cancelled: {cancelled:?}"
    );
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    assert_eq!(locked(&pair.told.opened).len(), 1, "no attempt");
    assert_eq!(*locked(&told.reconnects), 1, "its start told");
    assert!(locked(&told.closes).is_empty(), "no close told");
    pair.stop().await;
}

// ! the dispose comes in the turn its wait ends, before the watch of its signal ran: the attempt
// its wait wakes finds a client closed (spec 15.15)
#[tokio::test]
async fn a_dispose_made_as_the_wait_of_a_reconnection_ends_reopens_no_connection() {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let watched = ToldClock::over(Arc::<SteppingClock>::clone(&clock));
    let broker = broker();
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions {
            clock: Some(Arc::<ToldClock>::clone(&watched)),
            ..BrokerParticipantOptions::default()
        },
    );
    let client = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    // its first attempt refused: nothing serves the name yet
    client
        .connect(&BrokerTransportClientConnectOptions {
            timeout: Some(client_life::TIMEOUT),
            ..BrokerTransportClientConnectOptions::new("interop")
        })
        .await
        .expect_err("nothing serves it");

    let (tapped, options) = tapping();
    let reconnection = client.reconnect(&options).expect("a reconnection");

    until(|| locked(&tapped).len() == 1, "waiting").await;

    let (_peer, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;

    let is_begun = Arc::new(AtomicBool::new(false));
    let beginning = Arc::clone(&is_begun);

    watched.runs_at_timeout(move || beginning.store(true, Ordering::SeqCst));
    clock.tick(Duration::from_secs(60));
    client.dispose().await.expect("disposed");

    let cancelled = reconnection.await;

    assert_eq!(
        cancel_of(&cancelled).map(|(message, _)| message).as_deref(),
        Some("the reconnection was cancelled"),
        "cancelled: {cancelled:?}"
    );
    settle().await;
    // * its signal ends a turn after its dispose: the state alone refuses the attempt until then
    assert!(!is_begun.load(Ordering::SeqCst), "no connect begun");
    assert!(heard.parcels().is_empty(), "no OPEN went");
    assert_eq!(client.ready_state(), ReadyState::Closed, "closed");
    ada.stop().await;
}

// its close hands its CLOSE to its participant and waits on nothing (spec 15.21): the second comes
// in the same turn
#[tokio::test]
async fn a_later_dispose_settles_with_the_first_telling_no_second_close() {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let connected = pair.connect().await;
    let told = Arc::new(ClientTold::default());

    connected.listen(Arc::new(AtClient(Arc::clone(&told))));

    let first = connected.dispose();
    let second = connected.dispose();

    first.await.expect("the first disposed");
    second.await.expect("the second disposed, alike");
    // past 1 s
    crate::testing::rest(Duration::from_millis(1_001)).await;

    assert_eq!(*locked(&told.closes), [(true, false)], "one close told");
    assert_eq!(
        locked(&pair.told.closed).len(),
        1,
        "one close at its server"
    );

    // a third, after both, settles with them
    connected.dispose().await.expect("disposed");
    settle().await;
    assert_eq!(locked(&told.closes).len(), 1, "no other close");
    pair.stop().await;
}

// spec 15.15: a dispose made after its ACCEPT is published, at each depth of the runtime's turns,
// before or after its connect's own continuation, on fresh clients
#[tokio::test]
async fn a_dispose_between_the_open_and_the_end_of_connect_is_not_undone() {
    let broker = broker();
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let (peer, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;

    for depth in 0..=16 {
        locked(&heard.messages).clear();

        let client = ada
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let told = Arc::new(ClientTold::default());

        client.listen(Arc::new(AtClient(Arc::clone(&told))));

        let connecting = crate::testing::spawn(
            client.connect(&BrokerTransportClientConnectOptions::new("interop")),
        );
        // its own OPEN, past what the round before let go
        let open_of = || {
            heard
                .parcels()
                .into_iter()
                .find(|parcel| parcel.kind == kinds::OPEN)
        };

        until(|| open_of().is_some(), "its OPEN reaches the name").await;

        let opener = open_of().map_or_default(|open| open.opener);

        // * its publish takes effect as it is made: the dispose comes before its word is awaited
        let accepting = peer.publish(BrokerPublication::new(
            INBOX,
            Bytes::from(accept_of(opener)),
        ));

        for _ in 0..depth {
            crate::testing::yield_now().await;
        }

        client.dispose().await.expect("disposed");
        accepting.await.expect("published");

        let connected = crate::testing::patience(PATIENCE, connecting)
            .await
            .expect("in time")
            .expect("joined");

        crate::testing::yield_now().await;

        assert_eq!(
            client.ready_state(),
            ReadyState::Closed,
            "closed at {depth}"
        );
        assert!(
            matches!(client.send(data(&[0xA1])), Err(RouterError::Disconnected(reason)) if reason == "the transport client is closed, not open"),
            "refused at {depth}"
        );

        // * what its connect drew let go: its pair reset where the connect failed, closed cleanly
        // by the dispose where it opened first
        let ending = match &connected {
            Ok(()) => kinds::CLOSE,
            Err(error) => {
                assert_eq!(
                    error.to_string(),
                    "the transport client was disposed as it connected",
                    "disposed as it connected at {depth}"
                );

                kinds::RESET
            }
        };

        until(
            || {
                heard
                    .parcels()
                    .iter()
                    .any(|parcel| parcel.kind == ending && parcel.opener == opener)
            },
            "its pair let go",
        )
        .await;

        let closes = if connected.is_ok() {
            vec![(true, false)]
        } else {
            Vec::new()
        };

        assert_eq!(*locked(&told.closes), closes, "its closes at {depth}");
        assert_eq!(
            client.ready_state(),
            ReadyState::Closed,
            "closed still at {depth}"
        );
    }

    ada.stop().await;
}

async fn dispose_state_cases() -> Vec<(&'static str, String)> {
    let mut refusals = Vec::new();
    let mut states = Vec::new();
    for phase in ["fresh", "connecting", "reconnecting"] {
        let broker = broker();
        let ada = participant_of(
            &adapter_of(&broker, "ada"),
            &BrokerParticipantOptions::default(),
        );
        let (peer, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
        let client = ada
            .client(&BrokerTransportClientOptions::default())
            .expect("client");
        let observed = Arc::new(ClientTold::default());
        client.listen(Arc::new(AtClient(Arc::clone(&observed))));
        if phase == "reconnecting" {
            let opened = client.connect(&BrokerTransportClientConnectOptions::new("interop"));
            publish_to(&peer, (INBOX, accept_of(opener_of(&heard).await))).await;
            opened.await.expect("opened");
            locked(&heard.messages).clear();
        }
        let interrupted: Option<BoxFuture<Result<(), TransportError>>> = match phase {
            "connecting" => Some(Box::pin(
                client.connect(&BrokerTransportClientConnectOptions::new("interop")),
            )),
            "reconnecting" => Some(
                client
                    .reconnect(&TransportClientReconnectOptions::default())
                    .expect("reconnecting"),
            ),
            _ => None,
        };
        if interrupted.is_some() {
            opener_of(&heard).await;
        }
        client.dispose().await.expect("disposed");
        states.push((phase, client.ready_state()));
        refusals.push((phase, sent_in(client.send(data(&[0xA1])))));
        if let Some(interrupted) = interrupted {
            let reason = crate::testing::patience(PATIENCE, interrupted)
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
            locked(&observed.closes).is_empty(),
            "no close after dispose"
        );
        ada.stop().await;
    }
    assert!(
        states.iter().all(|(_, state)| *state == ReadyState::Closed),
        "{states:?}"
    );
    refusals
}

// ── What every client does alike (spec 15.15, decision 0063) ─────────────────────────────────

// clients of a participant beside a server of `interop`
#[derive(Clone)]
struct Kit {
    broker: MemoryBroker,
    serving: BrokerParticipant,
    server: BrokerTransportServer,
    ada: BrokerParticipant,
    told: Arc<ServerTold>,
}

impl Kit {
    async fn on(clock: Option<SharedClock>) -> Self {
        let broker = broker();
        let serving = participant_of(
            &adapter_of(&broker, "server"),
            &BrokerParticipantOptions::default(),
        );
        let server = serving
            .server(&BrokerTransportServerOptions {
                maximum_connections: Some(100_000),
                maximum_connections_per_address: Some(100_000),
                ..BrokerTransportServerOptions::new(["interop"])
            })
            .expect("a server");
        let told = Arc::new(ServerTold::default());

        server.listen(Arc::new(AtServer(Arc::clone(&told))));
        server.start().await.expect("started");

        let ada = participant_of(
            &adapter_of(&broker, "ada"),
            &BrokerParticipantOptions {
                clock,
                ..BrokerParticipantOptions::default()
            },
        );

        ada.start().await.expect("linked");

        Self {
            broker,
            serving,
            server,
            ada,
            told,
        }
    }

    // its clients on a clock over a stepping one, which its test tells what to do
    async fn told() -> (Self, Arc<SteppingClock>, Arc<ToldClock>) {
        let stepping = SteppingClock::new(SystemTime::UNIX_EPOCH);
        let clock = ToldClock::over(Arc::<SteppingClock>::clone(&stepping));
        let kit = Self::on(Some(Arc::<ToldClock>::clone(&clock))).await;

        (kit, stepping, clock)
    }

    async fn stop(self) {
        self.server.stop().await.expect("stopped");
        self.ada.stop().await;
        self.serving.stop().await;
        drop(self.broker);
    }
}

impl Clients for Kit {
    type Client = BrokerTransportClient;

    fn client(&self) -> BrokerTransportClient {
        self.ada
            .client(&BrokerTransportClientOptions::default())
            .expect("a client")
    }

    fn connect(&self, client: &BrokerTransportClient, with: ConnectWith) -> Connect {
        client.connect(&BrokerTransportClientConnectOptions {
            signal: with.signal,
            timeout: with.timeout,
            ..BrokerTransportClientConnectOptions::new("interop")
        })
    }

    fn held(&self) -> usize {
        self.server.clients().len()
    }

    fn rested(&self) -> BoxFuture<()> {
        Box::pin(settle())
    }
}

#[tokio::test]
async fn tells_reconnect_once_its_client_is_reconnecting_a_send_a_disconnect_a_connect_and_a_second_reconnect_its_listener_asks_are_refused_and_no_close_is_told()
 {
    let kit = Kit::on(None).await;

    client_life::is_reconnecting_as_reconnect_is_told(&kit).await;
    kit.stop().await;
}

#[tokio::test]
async fn a_dispose_made_by_a_listener_of_reconnect_leaves_its_client_closed_the_reconnection_cancelled()
 {
    let kit = Kit::on(None).await;

    client_life::is_disposed_as_reconnect_is_told(&kit).await;
    kit.stop().await;
}

#[tokio::test]
async fn closes_what_the_last_attempt_of_a_reconnection_opened_as_it_was_ended_and_nothing_its_client_opened_since()
 {
    let kit = Kit::on(None).await;

    client_life::closes_what_its_last_attempt_opened(&kit, (1, true)).await;
    kit.stop().await;
}

// ! its participant's turns and its client's on two threads: an end may come once its reconnection
// read its signal
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reconnection_ended_from_another_thread_as_its_attempt_opened_closes_it_or_settles_with_it()
 {
    let kit = Kit::on(None).await;

    client_life::closes_what_its_last_attempt_opened(&kit, (200, false)).await;
    kit.stop().await;
}

#[tokio::test]
async fn fails_a_connect_whose_timeout_its_clock_cannot_arm_its_client_closed_its_server_never_reached()
 {
    let (kit, _, clock) = Kit::told().await;

    clock.refuses();
    client_life::fails_where_its_clock_arms_no_timeout(&kit).await;
    assert!(locked(&kit.told.opened).is_empty(), "never reached");
    kit.stop().await;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WaitingFor {
    Link,
    Answer,
    Publication,
    Opening,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum End {
    Cancel,
    Dispose,
    Timeout,
    Stop,
    Reset,
    Refuse,
    NoSubscriber,
    BrokerRefusal,
}

const ONE_SECOND: Duration = Duration::from_secs(1);

struct Ending {
    waiting: WaitingFor,
    first: End,
    second: Option<End>,
}

#[derive(Clone)]
struct EndingConnect {
    participant: BrokerParticipant,
    client: BrokerTransportClient,
    signal: CancellationToken,
    clock: Arc<SteppingClock>,
}

impl EndingConnect {
    fn end(&self, end: End) {
        match end {
            End::Cancel => self.signal.cancel(),
            End::Dispose => drop(self.client.dispose()),
            End::Timeout => self.clock.tick(ONE_SECOND),
            End::Stop => drop(self.participant.stop()),
            End::Reset | End::Refuse | End::NoSubscriber | End::BrokerRefusal => {}
        }
    }

    fn both(&self, ending: &Ending) {
        self.end(ending.first);
        if let Some(second) = ending.second {
            self.end(second);
        }
    }
}

#[tokio::test]
async fn fails_a_connect_by_the_first_end_to_come_its_participant_s_stop_and_what_its_server_answered_among_them_whatever_it_awaits()
 {
    for waiting in [WaitingFor::Link, WaitingFor::Answer, WaitingFor::Opening] {
        for end in [End::Cancel, End::Dispose, End::Timeout] {
            play_ending(Ending {
                waiting,
                first: end,
                second: Some(End::Stop),
            })
            .await;
            play_ending(Ending {
                waiting,
                first: End::Stop,
                second: Some(end),
            })
            .await;
        }
    }
    play_ending(Ending {
        waiting: WaitingFor::Opening,
        first: End::Cancel,
        second: None,
    })
    .await;

    for end in [End::Cancel, End::Dispose, End::Timeout, End::Stop] {
        play_ending(Ending {
            waiting: WaitingFor::Answer,
            first: End::Refuse,
            second: Some(end),
        })
        .await;
        for publication in [End::NoSubscriber, End::BrokerRefusal] {
            play_ending(Ending {
                waiting: WaitingFor::Publication,
                first: publication,
                second: Some(end),
            })
            .await;
            play_ending(Ending {
                waiting: WaitingFor::Publication,
                first: end,
                second: Some(publication),
            })
            .await;
        }
        if end != End::Timeout {
            play_ending(Ending {
                waiting: WaitingFor::Opening,
                first: End::Reset,
                second: Some(end),
            })
            .await;
            play_ending(Ending {
                waiting: WaitingFor::Opening,
                first: end,
                second: Some(End::Reset),
            })
            .await;
        }
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "each wait shares the same fixture and outcome assertions"
)]
async fn play_ending(ending: Ending) {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let broker = broker();
    let (peer, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
    let adapter = Arc::new(Calling {
        holds: (ending.waiting == WaitingFor::Link).then_some(0),
        holds_kinds: if ending.waiting == WaitingFor::Publication {
            vec![kinds::OPEN]
        } else {
            Vec::new()
        },
        ..Calling::of(adapter_of(&broker, "ada"))
    });
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&adapter),
        &BrokerParticipantOptions {
            clock: Some(shared),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let told = Arc::new(ClientTold::default());
    let signal = CancellationToken::new();
    let world = EndingConnect {
        participant: participant.clone(),
        client: client.clone(),
        signal: signal.clone(),
        clock,
    };
    let ending = Arc::new(ending);

    client.listen(Arc::new(AtClient(Arc::clone(&told))));
    let connecting = crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions {
        signal: Some(signal),
        timeout: Some(ONE_SECOND),
        ..BrokerTransportClientConnectOptions::new("interop")
    }));

    match ending.waiting {
        WaitingFor::Link => {
            until(|| adapter.holding() == 1, "its start held").await;
            world.both(&ending);
            assert!(adapter.release());
        }
        WaitingFor::Publication => {
            until(|| !locked(&adapter.held_kinds).is_empty(), "the OPEN held").await;
            let (reply, other, replies_first) =
                if ending.first == End::NoSubscriber || ending.first == End::BrokerRefusal {
                    (ending.first, ending.second, true)
                } else {
                    (
                        ending.second.expect("the broker's answer"),
                        Some(ending.first),
                        false,
                    )
                };
            if !replies_first {
                world.end(other.expect("an end"));
            }
            let answer = if reply == End::NoSubscriber {
                Ok(BrokerPublished::NoSubscriber)
            } else {
                Err(BrokerError::failed("the broker refused"))
            };

            assert!(adapter.settle_parcel(answer));

            if replies_first {
                world.end(other.expect("an end"));
            }
        }
        WaitingFor::Answer if ending.first == End::Refuse => {
            let opener = opener_of(&heard).await;
            let end = ending.second.expect("an end after the REFUSE");

            end_after_parcel(&world, ("REFUSE", end));
            let refusal = write_parcel(&Parcel {
                opener,
                sequence: 1,
                status: Some(503),
                ..Parcel::of(kinds::REFUSE)
            })
            .expect("the REFUSE")
            .to_vec();

            publish_to(&peer, (INBOX, refusal)).await;
        }
        WaitingFor::Answer => {
            opener_of(&heard).await;
            world.both(&ending);
        }
        WaitingFor::Opening if ending.first == End::Reset => {
            let opener = opener_of(&heard).await;
            let end = ending.second.expect("an end after RESET");

            end_after_parcel(&world, ("RESET", end));
            let accepted = peer.publish(BrokerPublication::new(
                INBOX,
                Bytes::from(accept_of(opener)),
            ));
            let reset = peer.publish(BrokerPublication::new(INBOX, Bytes::from(reset_of(opener))));

            accepted.await.expect("the ACCEPT");
            reset.await.expect("the RESET");
        }
        WaitingFor::Opening => {
            let opener = opener_of(&heard).await;
            let ends = Arc::clone(&ending);
            let peer_at_ping = peer.clone();
            let ending_world = world.clone();

            let (pinged, at_ping) = tokio::sync::oneshot::channel::<()>();
            let (queued, at_opening) = tokio::sync::oneshot::channel::<()>();

            *locked(&adapter.at_ping) = Some(AtPing(Box::new(move || {
                pinged.send(()).ok();
            })));

            // * the second hop runs after the connect asks to open, before its opening turn
            drop(crate::testing::spawn(async move {
                if at_ping.await.is_ok() {
                    queued.send(()).ok();
                }
            }));
            drop(crate::testing::spawn(async move {
                if at_opening.await.is_ok() {
                    ending_world.both(&ends);
                    if ends.second == Some(End::Reset) {
                        drop(
                            peer_at_ping.publish(BrokerPublication::new(
                                INBOX,
                                Bytes::from(reset_of(opener)),
                            )),
                        );
                    }
                }
            }));

            publish_to(&peer, (INBOX, accept_of(opener))).await;
        }
    }

    let outcome = client_life::within(connecting).await.expect("joined");
    let named = if matches!(ending.first, End::NoSubscriber | End::BrokerRefusal) {
        ending.second.expect("the connect's end")
    } else {
        ending.first
    };
    assert_ending(named, &outcome);
    assert_eq!(client.ready_state(), ReadyState::Closed);
    participant.stop().await;
    settle().await;
    assert!(locked(&told.closes).is_empty());
    peer.stop().await;
}

fn reset_of(opener: u64) -> Vec<u8> {
    write_parcel(&Parcel {
        opener,
        acceptor: HALF,
        ..Parcel::of(kinds::RESET)
    })
    .expect("a RESET")
    .to_vec()
}

fn end_after_parcel(world: &EndingConnect, (kind, end): (&'static str, End)) {
    let by = world.clone();

    world
        .participant
        .on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
            if event.kind.as_deref() == Some(kind) {
                let ending = by.clone();

                by.participant.post(move |_| ending.end(end));
            }
        }));
}

fn assert_ending(end: End, outcome: &Result<(), TransportError>) {
    let error = outcome.as_ref().expect_err("the connect failed");

    match end {
        End::Cancel => assert_eq!(
            cancel_of(outcome),
            Some(("the connect was cancelled".to_owned(), None))
        ),
        End::Timeout => {
            assert!(matches!(error, TransportError::TimedOut(time) if *time == ONE_SECOND));
        }
        End::Refuse => assert_eq!(refusal_of(outcome).expect("the REFUSE").status(), Some(503)),
        End::Stop => assert_connect_end(error, "the participant ada stopped as it connected"),
        End::Reset => assert_connect_end(error, "the server closed the connection as it opened"),
        End::Dispose => {
            assert_connect_end(error, "the transport client was disposed as it connected");
        }
        End::NoSubscriber | End::BrokerRefusal => {
            panic!("the application's end precedes that answer");
        }
    }
}

fn assert_connect_end(error: &TransportError, words: &str) {
    assert!(matches!(error, TransportError::Connect(_)));
    assert_eq!(error.to_string(), words);
    assert!(std::error::Error::source(error).is_none());
}

#[tokio::test]
async fn ends_a_reconnection_by_the_first_to_come_of_its_signal_and_its_participant_s_stop_the_stop_its_cause_only_where_it_came_first()
 {
    for (is_stop_first, is_cancelled) in
        [(true, true), (true, false), (false, true), (false, false)]
    {
        for is_waiting in [false, true] {
            let clock: SharedClock = SteppingClock::new(SystemTime::UNIX_EPOCH);
            let broker = broker();
            let (server_participant, server) = serving(&broker).await;
            let ada = participant_of(
                &adapter_of(&broker, "ada"),
                &BrokerParticipantOptions {
                    clock: Some(clock),
                    ..BrokerParticipantOptions::default()
                },
            );
            let client = ada
                .client(&BrokerTransportClientOptions::default())
                .expect("a client");

            client
                .connect(&BrokerTransportClientConnectOptions::new("interop"))
                .await
                .expect("connected");
            server.stop().await.expect("stopped");
            until(
                || client.ready_state() == ReadyState::Closed,
                "closed as its server stops",
            )
            .await;

            let signal = CancellationToken::new();
            let (tapped, mut options) = tapping();
            options.signal = Some(signal.clone());
            let reconnecting =
                crate::testing::spawn(client.reconnect(&options).expect("reconnecting"));
            if is_waiting {
                until(|| locked(&tapped).len() == 1, "its wait told").await;
            }

            let end = || {
                if is_cancelled {
                    signal.cancel();
                } else {
                    drop(client.dispose());
                }
            };
            let stopping = if is_stop_first {
                let stopping = ada.stop();

                end();
                stopping
            } else {
                end();
                ada.stop()
            };
            let result = reconnecting.await.expect("joined");
            let (words, source) = cancel_of(&result).expect("cancelled");

            assert_eq!(words, "the reconnection was cancelled");
            if is_stop_first {
                assert_eq!(source.as_deref(), Some("the participant ada stopped"));
            } else {
                assert!(source.is_none());
            }
            stopping.await;
            server_participant.stop().await;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opens_a_connect_made_as_the_one_before_it_is_given_up_on_that_one_s_accept_waiting_its_turn()
 {
    for past_timeout in [false, true] {
        let broker = broker();
        let (peer, heard) = peer_of(&broker, ("acceptor", &[&["bead", "s", "interop"]])).await;
        let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
        let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
        let participant = participant_of(
            &adapter_of(&broker, "ada"),
            &BrokerParticipantOptions {
                clock: Some(shared),
                ..BrokerParticipantOptions::default()
            },
        );
        let client = participant
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let told = Arc::new(ClientTold::default());
        client.listen(Arc::new(AtClient(Arc::clone(&told))));
        let signal = CancellationToken::new();
        let first = crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions {
            signal: Some(signal.clone()),
            timeout: Some(ONE_SECOND),
            ..BrokerTransportClientConnectOptions::new("interop")
        }));
        let opener = opener_of(&heard).await;
        let (entered, is_busy) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();

        participant.post(move |_| {
            entered.send(()).ok();
            wait.recv_timeout(PATIENCE).ok();
        });
        client_life::within(is_busy).await.expect("its turn held");
        publish_to(&peer, (INBOX, accept_of(opener))).await;
        if past_timeout {
            clock.tick(ONE_SECOND);
        } else {
            signal.cancel();
        }

        let first = client_life::within(first).await.expect("joined");

        if past_timeout {
            assert!(matches!(first, Err(TransportError::TimedOut(time)) if time == ONE_SECOND));
        } else {
            assert_eq!(
                cancel_of(&first),
                Some(("the connect was cancelled".to_owned(), None))
            );
        }
        let second = client.connect(&BrokerTransportClientConnectOptions::new("interop"));

        release.send(()).expect("let that turn go");
        let opens = || {
            heard
                .parcels()
                .into_iter()
                .filter(|parcel| parcel.kind == kinds::OPEN)
                .collect::<Vec<_>>()
        };
        until(|| opens().len() == 2, "its second OPEN").await;

        let accepted = write_parcel(&Parcel {
            flags: Some(flags::SECURE),
            opener: opens()[1].opener,
            acceptor: HALF + 1,
            sequence: 1,
            id: Some("acceptor".to_owned()),
            incarnation: Some(0),
            bound: Some(65_536),
            ..Parcel::of(kinds::ACCEPT)
        })
        .expect("the second ACCEPT");
        publish_to(&peer, (INBOX, accepted.to_vec())).await;

        client_life::within(second).await.expect("connected");
        until(
            || {
                heard
                    .parcels()
                    .iter()
                    .any(|parcel| parcel.kind == kinds::RESET)
            },
            "the first pair was reset",
        )
        .await;
        settle().await;
        assert_eq!(client.ready_state(), ReadyState::Open);
        assert!(locked(&told.closes).is_empty());
        assert_eq!(
            heard
                .parcels()
                .iter()
                .filter(|parcel| parcel.kind == kinds::RESET)
                .map(|parcel| parcel.opener)
                .collect::<Vec<_>>(),
            [opener]
        );
        participant.stop().await;
        peer.stop().await;
    }
}

#[tokio::test]
async fn fails_a_connect_by_the_first_of_its_ends_to_come_cancelled_disposed_or_timed_out() {
    let (kit, stepping, clock) = Kit::told().await;

    client_life::fails_by_the_first_of_its_ends(&kit, &stepping).await;
    client_life::fails_disposed_by_its_clock(&kit, &clock).await;
    kit.stop().await;
}

// ! met by chance alone: a round's dispose crosses the opening or it does not, and none may fail
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dispose_as_its_connect_opens_leaves_no_connection_open_behind_it() {
    let kit = Kit::on(None).await;
    let crossing = client_life::from_another_worker(&kit).await;

    settle().await;
    locked(&kit.told.closed).clear();

    let opened = client_life::is_crossed_by_its_dispose(&kit, (5_000, crossing)).await;
    let clean = locked(&kit.told.closed)
        .iter()
        .filter(|(was_clean, _)| *was_clean)
        .count();

    assert!(clean >= opened, "{clean} clean ends for {opened} opened");
    until(|| kit.held() == 0, "none held").await;
    kit.stop().await;
}

#[tokio::test]
async fn gives_up_its_own_wait_as_its_connect_is_given_up_while_its_participant_links_a_sibling_server_s_start_kept_spec_15_21()
 {
    let broker = broker();
    let calling = Arc::new(Calling::of(adapter_of(&broker, "ada")));

    calling.holding_starts.store(true, Ordering::SeqCst);

    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&calling),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let server = participant
        .server(&BrokerTransportServerOptions::new(["echo"]))
        .expect("a sibling server");
    let cancelling = CancellationToken::new();
    let connecting = crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions {
        signal: Some(cancelling.clone()),
        ..BrokerTransportClientConnectOptions::new("interop")
    }));
    let starting = crate::testing::spawn(server.start());

    until(|| calling.holding() == 1, "its adapter starting").await;
    cancelling.cancel();
    assert!(
        matches!(
            crate::testing::patience(PATIENCE, connecting)
                .await
                .expect("in time")
                .expect("joined"),
            Err(TransportError::Cancelled { .. })
        ),
        "cancelled"
    );
    assert_eq!(calling.holding(), 1, "its adapter starting still");

    assert!(calling.release(), "its adapter released");
    starting
        .await
        .expect("joined")
        .expect("its sibling started");
    // * how long an OPEN that must not come is waited for
    crate::testing::rest(Duration::from_millis(2_500)).await;

    let calls = calling.calls();

    assert_eq!(server.ready_state(), ReadyState::Open, "its sibling serves");
    assert_eq!(
        calls.iter().filter(|call| *call == "start").count(),
        1,
        "its adapter started once"
    );
    assert!(
        !calls.contains(&"publish bead/s/interop".to_owned()),
        "no OPEN went: {calls:?}"
    );
    participant.stop().await;
}
