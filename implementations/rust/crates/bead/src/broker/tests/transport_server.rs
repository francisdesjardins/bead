//! A broker's server transport (spec 15.18, 15.22): its handles, drawn at the third leg, its
//! refusals told, what it reports of its own, the credential it never carries, and its names held
//! from its broker's word to its broker's word.

#![expect(
    clippy::too_many_lines,
    reason = "a twin plays its sentence whole, as the other sides' twins do"
)]

use crate::JoinedTransportServer;
use crate::transport::ClientTransport as _;
use core::time::Duration;
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};

use tokio::sync::oneshot;

use super::{
    AtPing, AtServer, BrokerPair, BrokerPairOptions, Calling, ServerTold, adapter_of, broker,
    locked, participant_of, peer_of, publish_to, until,
};
use crate::broker::adapter::{
    BrokerAdapter, BrokerCapabilities, BrokerDelivery, BrokerError, BrokerListener,
    BrokerPublication, BrokerPublished, BrokerStart, BrokerSubscription,
};
use crate::broker::memory::{MemoryBrokerAdapter, MemoryBrokerAdapterOptions, TRANSPORT_BROKER};
use crate::broker::parcel::{LAYOUT, Parcel, encode_parcel, kinds, write_parcel};
use crate::broker::participant::{BrokerParticipant, BrokerParticipantOptions, BrokerRefusedError};
use crate::broker::transport_client::{
    BrokerTransportClient, BrokerTransportClientConnectOptions, BrokerTransportClientOptions,
};
use crate::broker::transport_server::{BrokerTransportServer, BrokerTransportServerOptions};
use crate::credentials::call_session::{Carriage, uncarried_of};
use crate::envelope::Credential;
use crate::envelope::constants::{ProtocolCode, RouterSide};
use crate::failures::errors::{ProgrammerError, Refusal, TransportError};
use crate::failures::failure::ProcedureAddress;
use crate::failures::reports::{PartReport, ReportListener, attach_reporter};
use crate::router::types::{BoxFuture, ConnectionHandle, RouterError, TransportMessage};
use crate::server::{Server, ServerOptions};
use crate::service::identity::IdentityRefusal;
use crate::testing::acting::{ActingAdapter, settled};
use crate::transport::{
    ReadyState, RouterClientTransport, ServerListener, ServerTransport,
    TransportClientDisconnectOptions, TransportClientReconnectDelay,
    TransportClientReconnectOptions,
};

type Settled = oneshot::Sender<Result<(), BrokerError>>;

/// A stop called from a listener, awaited by the test once it is there.
type HeldStop = Arc<Mutex<Option<BoxFuture<Result<(), RouterError>>>>>;

// an adapter that holds each subscription and unsubscription of a server's name until the test
// settles it, and passes every other call on
#[derive(Debug)]
struct Holding {
    inner: MemoryBrokerAdapter,
    subscribing: Mutex<VecDeque<Settled>>,
    unsubscribing: Mutex<VecDeque<Settled>>,
}

impl Holding {
    fn of(inner: MemoryBrokerAdapter) -> Self {
        Self {
            inner,
            subscribing: Mutex::default(),
            unsubscribing: Mutex::default(),
        }
    }

    fn settle(queue: &Mutex<VecDeque<Settled>>, outcome: Result<(), BrokerError>) {
        let settling = locked(queue).pop_front().expect("one held");

        settling.send(outcome).expect("settled");
    }

    fn held(
        queue: &Mutex<VecDeque<Settled>>,
        then: BoxFuture<Result<(), BrokerError>>,
    ) -> BoxFuture<Result<(), BrokerError>> {
        let (settling, settled) = oneshot::channel();

        locked(queue).push_back(settling);

        Box::pin(async move {
            settled
                .await
                .unwrap_or_else(|_dropped| Err(BrokerError::failed("let go")))?;

            then.await
        })
    }
}

impl BrokerAdapter for Holding {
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
        if topic.get(1).is_some_and(|place| place == "s") {
            let inner = self.inner.clone();
            let topic = topic.to_vec();

            return Self::held(
                &self.subscribing,
                Box::pin(async move { inner.subscribe(&topic, options).await }),
            );
        }

        self.inner.subscribe(topic, options)
    }

    fn unsubscribe(&self, topic: &[String]) -> BoxFuture<Result<(), BrokerError>> {
        if topic.get(1).is_some_and(|place| place == "s") {
            let inner = self.inner.clone();
            let topic = topic.to_vec();

            return Self::held(
                &self.unsubscribing,
                Box::pin(async move { inner.unsubscribe(&topic).await }),
            );
        }

        self.inner.unsubscribe(topic)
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

fn names_of(server: &BrokerTransportServer) -> Option<u64> {
    server
        .gauges()
        .and_then(|gauges| gauges.counts.get("names").copied())
}

fn open_of(opener: u64) -> Vec<u8> {
    write_parcel(&Parcel {
        opener,
        sequence: 1,
        id: Some("peer".to_owned()),
        incarnation: Some(7),
        bound: Some(65_536),
        ..Parcel::of(kinds::OPEN)
    })
    .expect("written")
    .to_vec()
}

#[tokio::test]
async fn draws_a_handle_of_its_adapter_type_for_each_connection_at_its_third_leg_and_gives_none_twice()
 {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let (peer, heard) = peer_of(&pair.broker, ("peer", &[])).await;
    let taken = std::sync::atomic::AtomicUsize::new(0);
    let next = || async {
        let at = taken.fetch_add(1, std::sync::atomic::Ordering::SeqCst);

        until(|| heard.parcels().len() > at, "the next parcel").await;
        heard.parcels().remove(at)
    };
    let counted = |name: &str| {
        pair.server
            .gauges()
            .and_then(|gauges| gauges.counts.get(name).copied())
    };
    let opened = || {
        locked(&pair.told.opened)
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
    };

    // * accepted, half-open: nothing told, no handle drawn, until its third leg
    for opener in [1_u64, 2, 3] {
        publish_to(&peer, (["bead", "s", "interop"], open_of(opener))).await;

        let accept = next().await;

        assert_eq!(
            (accept.kind, accept.opener),
            (kinds::ACCEPT, opener),
            "its ACCEPT"
        );

        if opener == 1 {
            super::settle().await;
            assert!(opened().is_empty(), "nothing told");
            assert_eq!(
                (counted("connections"), counted("halfOpen")),
                (Some(0), Some(1)),
                "half-open"
            );
        }

        publish_to(
            &peer,
            (
                ["bead", "i", "server"],
                write_parcel(&Parcel {
                    opener,
                    acceptor: accept.acceptor,
                    sequence: 2,
                    ..Parcel::of(kinds::PING)
                })
                .expect("written")
                .to_vec(),
            ),
        )
        .await;
        next().await;

        if opener == 1 {
            assert_eq!(
                opened(),
                ["type=BROKER;participant=peer;ordinal=1"],
                "told at its third leg"
            );
        }

        // each its own, by its adapter's type, the peer's id and its rank, never given again
        if opener == 2 {
            let first: ConnectionHandle = Arc::from("type=BROKER;participant=peer;ordinal=1");

            assert!(pair.server.close(&first).await, "closed");

            let close = next().await;

            assert_eq!(
                (close.kind, close.code),
                (kinds::CLOSE, Some(1_000)),
                "its CLOSE"
            );
        }
    }

    assert_eq!(
        opened(),
        [
            "type=BROKER;participant=peer;ordinal=1",
            "type=BROKER;participant=peer;ordinal=2",
            "type=BROKER;participant=peer;ordinal=3"
        ],
        "each its own"
    );
    assert_eq!(pair.server.transport_type(), Some("BROKER"), "its type");
    assert!(
        !pair
            .server
            .is_secure(&Arc::from("type=BROKER;participant=nobody;ordinal=1")),
        "none of its"
    );
    assert!(
        !pair
            .server
            .close(&Arc::from("type=BROKER;participant=peer;ordinal=1"))
            .await,
        "none held by that handle"
    );
    assert_eq!(
        pair.server
            .clients()
            .into_iter()
            .map(|client| (
                client.connection_handle.to_string(),
                client.address,
                client.port,
                client.transport_type
            ))
            .collect::<Vec<_>>(),
        [
            (
                "type=BROKER;participant=peer;ordinal=2".to_owned(),
                "peer".to_owned(),
                None,
                TRANSPORT_BROKER
            ),
            (
                "type=BROKER;participant=peer;ordinal=3".to_owned(),
                "peer".to_owned(),
                None,
                TRANSPORT_BROKER
            )
        ],
        "its clients"
    );

    // its bounds held as it is built
    for options in [
        BrokerTransportServerOptions::new(Vec::<String>::new()),
        BrokerTransportServerOptions::new(["a.b"]),
        BrokerTransportServerOptions {
            accept_timeout: Some(crate::runtime::duration::NEVER),
            ..BrokerTransportServerOptions::new(["other"])
        },
        BrokerTransportServerOptions {
            maximum_connections: Some(0),
            ..BrokerTransportServerOptions::new(["other"])
        },
    ] {
        assert!(
            pair.server_participant.server(&options).is_err(),
            "{options:?} refused"
        );
    }

    let plain = BrokerParticipant::new(
        Arc::new(
            pair.broker
                .adapter(&MemoryBrokerAdapterOptions {
                    capabilities: Some(BrokerCapabilities::WILL),
                    ..MemoryBrokerAdapterOptions::new("plain")
                })
                .expect("an adapter"),
        ),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");

    assert_eq!(
        plain
            .server(&BrokerTransportServerOptions {
                is_in_group: Some(true),
                ..BrokerTransportServerOptions::new(["interop"])
            })
            .expect_err("refused")
            .message(),
        "a name served in a group needs an adapter that offers groups, and the adapter of plain does not",
        "a group refused"
    );
    pair.stop().await;
}

// an OPEN of `id` at `layout`, of the opener's half given, its bound 65,536: what a test's own peer
// writes, one that does not read among them
fn open_as((id, opener): (&str, u64), layout: u8) -> Vec<u8> {
    encode_parcel(&Parcel {
        layout,
        opener,
        sequence: 1,
        id: Some(id.to_owned()),
        incarnation: Some(7),
        bound: Some(65_536),
        ..Parcel::of(kinds::OPEN)
    })
    .expect("encoded")
}

// a PING of a pair, the sequence given: its third leg, or what its connection answers
fn ping_of((opener, acceptor): (u64, u64), sequence: u64) -> Vec<u8> {
    write_parcel(&Parcel {
        opener,
        acceptor,
        sequence,
        ..Parcel::of(kinds::PING)
    })
    .expect("written")
    .to_vec()
}

// an opener's half, the test's own
const fn half_of(index: u64) -> u64 {
    0x0100_0000_0000_0000 | index
}

const NAME: [&str; 3] = ["bead", "s", "interop"];

const INBOX: [&str; 3] = ["bead", "i", "server"];

fn kinds_of(parcels: &[Parcel]) -> Vec<u8> {
    parcels.iter().map(|parcel| parcel.kind).collect()
}

fn counts_of(server: &BrokerTransportServer) -> Option<(Option<u64>, Option<u64>)> {
    server.gauges().map(|gauges| {
        (
            gauges.counts.get("connections").copied(),
            gauges.counts.get("halfOpen").copied(),
        )
    })
}

#[tokio::test]
async fn drops_and_reports_an_open_to_its_name_whose_id_is_no_token_at_its_layout_and_at_one_to_come_naming_nothing_of_its_id_and_answering_nothing()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions::default(),
    );
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let (peer, heard) = peer_of(&broker, ("peer", &[])).await;
    let told = Arc::new(ServerTold::default());
    let longest: String = core::iter::repeat_n('A', 65).collect();

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");

    // * each at its layout, then one of a layout to come: none names a connection
    let mut opens: Vec<(&str, u8)> = [
        "",
        "a.b",
        "a/b",
        "+",
        "#",
        "a b",
        longest.as_str(),
        "\u{e9}",
        "\u{0}",
    ]
    .into_iter()
    .map(|id| (id, LAYOUT))
    .collect();

    opens.push(("+", LAYOUT + 1));

    for (index, (id, layout)) in (1_u64..).zip(&opens) {
        publish_to(&peer, (NAME, open_as((id, half_of(index)), *layout))).await;
    }

    // * then an OPEN of the same peer: its ACCEPT is the first parcel it reads, and a REFUSE tried
    // for an id that is no token would have been refused and reported before it
    publish_to(&peer, (NAME, open_of(half_of(11)))).await;
    until(|| !heard.parcels().is_empty(), "its ACCEPT").await;
    assert_eq!(
        kinds_of(&heard.parcels()),
        [kinds::ACCEPT],
        "its ACCEPT alone"
    );
    assert_eq!(
        *locked(&told.errors),
        vec![
            (
                "an OPEN to the name interop does not read, dropped: an id that is no token"
                    .to_owned(),
                None
            );
            opens.len()
        ],
        "each dropped, reported naming nothing of its id"
    );
    assert!(locked(&told.refusals).is_empty(), "nothing refused");
    assert_eq!(
        counts_of(&server),
        Some((Some(0), Some(1))),
        "the last half-open alone"
    );
    server.stop().await.expect("stopped");
    participant.stop().await;
}

#[tokio::test]
async fn past_maximum_connections_an_open_takes_the_place_of_the_oldest_half_open_connection_forgotten_with_a_reset_to_its_inbox_and_is_refused_503_once_every_place_holds_an_open_connection()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions::default(),
    );
    let server = participant
        .server(&BrokerTransportServerOptions {
            maximum_connections: Some(2),
            ..BrokerTransportServerOptions::new(["interop"])
        })
        .expect("a server");
    let (peer, heard) = peer_of(&broker, ("peer", &[])).await;
    let told = Arc::new(ServerTold::default());
    let heard_at = |count: usize| {
        let heard = Arc::clone(&heard);

        async move {
            until(|| heard.parcels().len() == count, "the next parcel").await;
            heard.parcels()
        }
    };
    let (first, second, third, fourth) = (half_of(1), half_of(2), half_of(3), half_of(4));

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");

    // * two half-open, the second's third leg come
    publish_to(&peer, (NAME, open_of(first))).await;

    let first_accept = heard_at(1).await[0].acceptor;

    publish_to(&peer, (NAME, open_of(second))).await;

    let second_accept = heard_at(2).await[1].acceptor;

    publish_to(&peer, (INBOX, ping_of((second, second_accept), 2))).await;
    heard_at(3).await;

    // * every place held: the third takes the first's, a RESET of its pair before its ACCEPT
    publish_to(&peer, (NAME, open_of(third))).await;

    let parcels = heard_at(5).await;

    assert_eq!(
        kinds_of(&parcels[3..]),
        [kinds::RESET, kinds::ACCEPT],
        "a RESET, then its ACCEPT"
    );
    assert_eq!(
        (parcels[3].opener, parcels[3].acceptor),
        (first, first_accept),
        "the first's pair"
    );
    assert_eq!(
        counts_of(&server),
        Some((Some(1), Some(1))),
        "its place taken"
    );

    let third_accept = parcels[4].acceptor;

    // ! forgotten: the first's late PING draws nothing, so the second's PONG comes next
    publish_to(&peer, (INBOX, ping_of((first, first_accept), 2))).await;
    publish_to(&peer, (INBOX, ping_of((second, second_accept), 3))).await;

    let parcels = heard_at(6).await;

    assert_eq!(
        (parcels[5].kind, parcels[5].acceptor, parcels[5].answers),
        (kinds::PONG, second_accept, Some(3)),
        "the second's PONG next"
    );

    // * every place open: the fourth refused 503, told
    publish_to(&peer, (INBOX, ping_of((third, third_accept), 2))).await;
    publish_to(&peer, (NAME, open_of(fourth))).await;

    let parcels = heard_at(8).await;

    assert_eq!(
        kinds_of(&parcels[6..]),
        [kinds::PONG, kinds::REFUSE],
        "its PONG, then the REFUSE"
    );
    assert_eq!(parcels[7].status, Some(503), "503");
    assert_eq!(locked(&told.opened).len(), 2, "two told");
    assert_eq!(
        locked(&told.refusals)
            .iter()
            .map(|refusal| (
                refusal.address.clone(),
                refusal.status,
                refusal.reason.clone()
            ))
            .collect::<Vec<_>>(),
        [(Some("peer".to_owned()), 503, "busy".to_owned())],
        "the fourth's refusal told"
    );
    assert!(locked(&told.errors).is_empty(), "nothing reported");
    assert!(locked(&told.closed).is_empty(), "nothing closed");
    assert_eq!(counts_of(&server), Some((Some(2), Some(0))), "two open");
    server.stop().await.expect("stopped");
    participant.stop().await;
}

#[tokio::test]
async fn past_maximum_connections_per_address_an_open_takes_the_place_of_its_id_s_oldest_half_open_connection_never_another_id_s()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions::default(),
    );
    // * every place held as well at its id's bound: the place its id's bound takes leaves the other
    let server = participant
        .server(&BrokerTransportServerOptions {
            maximum_connections: Some(3),
            maximum_connections_per_address: Some(2),
            ..BrokerTransportServerOptions::new(["interop"])
        })
        .expect("a server");
    let (peer, heard) = peer_of(&broker, ("peer", &[])).await;
    let (other, other_heard) = peer_of(&broker, ("other", &[])).await;
    let told = Arc::new(ServerTold::default());
    let (own, first, second, third) = (half_of(1), half_of(2), half_of(3), half_of(4));

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");

    // * the oldest half-open connection is another id's
    publish_to(&other, (NAME, open_as(("other", own), LAYOUT))).await;
    until(|| other_heard.parcels().len() == 1, "its ACCEPT").await;
    publish_to(&peer, (NAME, open_of(first))).await;
    until(|| heard.parcels().len() == 1, "its first ACCEPT").await;
    publish_to(&peer, (NAME, open_of(second))).await;
    until(|| heard.parcels().len() == 2, "its second ACCEPT").await;

    let own_accept = other_heard.parcels()[0].acceptor;
    let first_accept = heard.parcels()[0].acceptor;
    let second_accept = heard.parcels()[1].acceptor;

    // * its id's two places held: the third takes its first's, never the other id's
    publish_to(&peer, (NAME, open_of(third))).await;
    until(|| heard.parcels().len() == 4, "a RESET, then its ACCEPT").await;
    assert_eq!(
        kinds_of(&heard.parcels()),
        [kinds::ACCEPT, kinds::ACCEPT, kinds::RESET, kinds::ACCEPT],
        "its first's place taken"
    );
    assert_eq!(
        (heard.parcels()[2].opener, heard.parcels()[2].acceptor),
        (first, first_accept),
        "its first's pair"
    );

    // ! its first forgotten: its late PING draws nothing, so its second's PONG comes next; the
    // other id's connection answers its own
    publish_to(&peer, (INBOX, ping_of((first, first_accept), 2))).await;
    publish_to(&peer, (INBOX, ping_of((second, second_accept), 2))).await;
    publish_to(&other, (INBOX, ping_of((own, own_accept), 2))).await;
    until(
        || heard.parcels().len() == 5 && other_heard.parcels().len() == 2,
        "each PONG",
    )
    .await;
    assert_eq!(
        (heard.parcels()[4].kind, heard.parcels()[4].acceptor),
        (kinds::PONG, second_accept),
        "its second's PONG next"
    );
    assert_eq!(
        kinds_of(&other_heard.parcels()),
        [kinds::ACCEPT, kinds::PONG],
        "the other id's kept"
    );
    assert!(locked(&told.refusals).is_empty(), "nothing refused");
    assert!(locked(&told.errors).is_empty(), "nothing reported");
    assert!(locked(&told.closed).is_empty(), "nothing closed");
    assert_eq!(
        counts_of(&server),
        Some((Some(2), Some(1))),
        "two open, one half-open"
    );
    server.stop().await.expect("stopped");
    participant.stop().await;
}

#[tokio::test]
async fn in_a_group_lets_its_name_go_once_it_holds_maximum_connections_open_connections_never_counting_a_half_open_one()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions::default(),
    );
    let server = participant
        .server(&BrokerTransportServerOptions {
            is_in_group: Some(true),
            maximum_connections: Some(1),
            ..BrokerTransportServerOptions::new(["interop"])
        })
        .expect("a server");
    let (peer, heard) = peer_of(&broker, ("peer", &[])).await;
    let (first, second, third) = (half_of(1), half_of(2), half_of(3));

    server.start().await.expect("started");

    // * a half-open connection lets nothing go: the next OPEN reaches its server, takes its place
    publish_to(&peer, (NAME, open_of(first))).await;
    until(|| heard.parcels().len() == 1, "its ACCEPT").await;
    assert_eq!(names_of(&server), Some(1), "its name held");
    publish_to(&peer, (NAME, open_of(second))).await;
    until(|| heard.parcels().len() == 3, "a RESET, then its ACCEPT").await;
    assert_eq!(
        kinds_of(&heard.parcels()),
        [kinds::ACCEPT, kinds::RESET, kinds::ACCEPT],
        "the first's place taken"
    );

    let second_accept = heard.parcels()[2].acceptor;

    // * its third leg fills it: its name let go, so an OPEN after it finds no subscriber
    publish_to(&peer, (INBOX, ping_of((second, second_accept), 2))).await;
    until(|| names_of(&server) == Some(0), "its name let go").await;
    assert_eq!(
        publish_to(&peer, (NAME, open_of(third))).await,
        BrokerPublished::NoSubscriber,
        "no subscriber"
    );
    assert_eq!(counts_of(&server), Some((Some(1), Some(0))), "one open");
    server.stop().await.expect("stopped");
    participant.stop().await;
}

#[tokio::test]
async fn reports_a_half_open_connection_it_lost_of_its_own_by_its_opener_s_id_with_no_handle_telling_no_connection()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions::default(),
    );
    let server = participant
        .server(&BrokerTransportServerOptions {
            maximum_unsent_bytes: Some(1),
            ..BrokerTransportServerOptions::new(["interop"])
        })
        .expect("a server");
    let (peer, heard) = peer_of(&broker, ("peer", &[])).await;
    let told = Arc::new(ServerTold::default());

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");

    // * its ACCEPT would pass maximumUnsentBytes: the CLOSE that loses it goes alone
    publish_to(
        &peer,
        (["bead", "s", "interop"], open_of(0x0100_0000_0000_0001)),
    )
    .await;
    until(
        || heard.parcels().len() == 1 && locked(&told.errors).len() == 1,
        "its CLOSE, reported",
    )
    .await;
    assert_eq!(
        heard
            .parcels()
            .iter()
            .map(|parcel| (parcel.kind, parcel.sequence, parcel.code))
            .collect::<Vec<_>>(),
        [(kinds::CLOSE, 1, Some(4_000))],
        "its CLOSE alone"
    );
    assert_eq!(
        *locked(&told.errors),
        [(
            "a half-open connection of peer is closed with 4000: what waits for its broker would pass maximumUnsentBytes, 1 byte".to_owned(),
            None
        )],
        "reported with no handle"
    );
    assert!(locked(&told.opened).is_empty(), "no connection told");
    assert_eq!(
        server.gauges().map(|gauges| (
            gauges.counts.get("connections").copied(),
            gauges.counts.get("halfOpen").copied()
        )),
        Some((Some(0), Some(0))),
        "none held"
    );
    server.stop().await.expect("stopped");
    participant.stop().await;
}

#[tokio::test]
async fn reports_what_a_listener_of_its_events_threw_with_its_connection_s_handle_or_none_for_a_refusal()
 {
    struct Throwing;

    impl ServerListener for Throwing {
        fn on_connection(&self, _connection_handle: &ConnectionHandle) {
            panic!("a connection listener threw");
        }

        fn on_refusal(&self, _refusal: &crate::transport::TransportServerRefusal) {
            panic!("a refusal listener threw");
        }
    }

    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions::default(),
    );
    let server = participant
        .server(&BrokerTransportServerOptions {
            maximum_connections: Some(1),
            ..BrokerTransportServerOptions::new(["interop"])
        })
        .expect("a server");
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let first = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let second = ada
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let told = Arc::new(ServerTold::default());

    server.listen(Arc::new(Throwing));
    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");
    first
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    until(
        || locked(&told.errors).len() == 1,
        "the connection listener's panic reported",
    )
    .await;

    // * past maximumConnections: refused 503, its listener's panic reported with no handle
    let refused = second
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await;
    let refusal = match &refused {
        Err(TransportError::Connect(error)) => std::error::Error::source(error)
            .and_then(|source| source.downcast_ref::<BrokerRefusedError>())
            .cloned(),
        Ok(()) | Err(_) => None,
    }
    .expect("a refusal");

    assert_eq!(
        (refusal.reason(), refusal.status()),
        ("busy", Some(503)),
        "refused 503"
    );
    until(
        || locked(&told.errors).len() == 2,
        "the refusal listener's panic reported",
    )
    .await;
    assert_eq!(
        *locked(&told.errors),
        [
            (
                "a listener panicked: a connection listener threw".to_owned(),
                Some(Arc::from("type=BROKER;participant=ada;ordinal=1"))
            ),
            (
                "a listener panicked: a refusal listener threw".to_owned(),
                None
            )
        ],
        "each reported"
    );
    assert_eq!(first.ready_state(), ReadyState::Open, "kept");
    server.stop().await.expect("stopped");
    ada.stop().await;
    participant.stop().await;
}

#[tokio::test]
async fn refuses_to_send_what_is_no_envelope_keeping_the_connection_and_holds_a_connection_secure_as_its_application_says_where_it_says()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions::default(),
    );
    let server = participant
        .server(&BrokerTransportServerOptions {
            secure: Some(false),
            ..BrokerTransportServerOptions::new(["interop"])
        })
        .expect("a server");
    let ada = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let client = ada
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

    // * a text is no envelope: refused before anything goes (spec 15.2)
    let text = server
        .send(
            TransportMessage {
                data: bytes::Bytes::from_static(b"hi"),
                is_text: true,
                ..TransportMessage::default()
            },
            &handle,
        )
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

    // what it sends is an envelope's bytes, which its type holds alone: one goes, the connection kept
    server
        .send(
            TransportMessage {
                data: bytes::Bytes::from_static(&[0xA1]),
                ..TransportMessage::default()
            },
            &handle,
        )
        .expect("sent");

    // * both its legs in memory, secure; its application says its own is not, and its ACCEPT so
    assert_eq!(
        (
            client.ready_state(),
            server.is_secure(&handle),
            client.is_secure()
        ),
        (ReadyState::Open, false, false),
        "not secure"
    );
    server.stop().await.expect("stopped");
    ada.stop().await;
    participant.stop().await;
}

#[tokio::test]
async fn carries_no_credential_toward_its_client_and_its_command_presenting_elsewhere_fails_before_it_goes()
 {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let client = pair.connect().await;
    let handle = locked(&pair.told.opened)
        .first()
        .cloned()
        .expect("a handle");

    // ! secure, both legs in memory; yet nothing is carried toward a client (spec 15.22)
    assert_eq!(
        (
            pair.server.carries_credential(&handle),
            pair.server.is_secure(&handle)
        ),
        (false, true),
        "secure, carrying none"
    );

    let takes = |_: &str| pair.server.carries_credential(&handle);
    let uncarried = uncarried_of(
        Some(&Credential::Elsewhere),
        &Carriage {
            carried: None,
            takes: &takes,
            side: RouterSide::Server,
            is_secure: &|| pair.server.is_secure(&handle),
        },
    );

    assert_eq!(
        uncarried.and_then(|failure| failure.protocol_code()),
        Some(ProtocolCode::DESTINATION_UNREACHABLE),
        "its command fails before it goes"
    );

    // while a client carries any field value toward its server
    assert!(client.carries("Bearer token"), "a field value carried");
    assert!(!client.carries(" Bearer"), "none padded");
    pair.stop().await;
}

#[tokio::test]
async fn starts_once_its_broker_holds_each_name_it_serves_fails_its_start_on_a_name_refused_and_stops_once_it_let_each_go()
 {
    let broker = broker();
    let holding = Arc::new(Holding::of(adapter_of(&broker, "server")));
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Holding>::clone(&holding);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop", "echo"]))
        .expect("a server");
    let told = Arc::new(ServerTold::default());

    server.listen(Arc::new(AtServer(Arc::clone(&told))));

    // * its start asks each name at once and waits on each one's SUBACK, the gauge counting none
    // until its broker holds it
    let starting = crate::testing::spawn(server.start());

    until(
        || locked(&holding.subscribing).len() == 2,
        "each name asked of its broker",
    )
    .await;
    assert!(!starting.is_finished(), "not started");
    assert_eq!(names_of(&server), Some(0), "none held");
    Holding::settle(&holding.subscribing, Ok(()));
    until(|| names_of(&server) == Some(1), "the first name held").await;
    assert!(!starting.is_finished(), "not started");
    Holding::settle(&holding.subscribing, Ok(()));
    starting.await.expect("joined").expect("started");
    assert_eq!(names_of(&server), Some(2), "both held");

    // * its stop lets each go at once and waits on each one's UNSUBACK, the gauge counting it until
    // its broker let it go
    let stopping = crate::testing::spawn(server.stop());

    until(
        || locked(&holding.unsubscribing).len() == 2,
        "each name let go of",
    )
    .await;
    assert!(!stopping.is_finished(), "not stopped");
    assert_eq!(names_of(&server), Some(2), "both held");
    Holding::settle(&holding.unsubscribing, Ok(()));
    until(|| names_of(&server) == Some(1), "the first name let go").await;
    assert!(!stopping.is_finished(), "not stopped");

    // * one its broker refuses to let go is reported, and held still, and its stop settles all the
    // same
    Holding::settle(
        &holding.unsubscribing,
        Err(BrokerError::failed(
            "its broker refused to let bead/s/interop go: 0x80",
        )),
    );
    stopping.await.expect("joined").expect("stopped");
    assert_eq!(
        (server.ready_state(), names_of(&server)),
        (ReadyState::Closed, Some(1)),
        "stopped, the name its broker refused to let go held still"
    );
    assert_eq!(
        locked(&told.errors)
            .iter()
            .map(|(message, _)| message.clone())
            .collect::<Vec<_>>(),
        ["its broker refused to let bead/s/interop go: 0x80"],
        "reported"
    );

    // * at its next start, the name let go and the one its broker holds still are asked anew, a
    // grant of the second telling nothing; a name its broker refuses fails its start as it is
    // refused, and is counted none (spec 15.21)
    let refusing = crate::testing::spawn(server.start());

    until(
        || locked(&holding.subscribing).len() == 2,
        "each name asked anew",
    )
    .await;
    Holding::settle(&holding.subscribing, Ok(()));
    Holding::settle(
        &holding.subscribing,
        Err(BrokerError::failed("its broker refused bead/s/echo")),
    );
    assert_eq!(
        refusing
            .await
            .expect("joined")
            .map_err(|error: RouterError| error.to_string())
            .expect_err("refused"),
        "its broker refused bead/s/echo",
        "its start fails"
    );
    super::settle().await;
    assert!(
        locked(&holding.subscribing).is_empty(),
        "nothing more asked"
    );
    assert_eq!(names_of(&server), Some(1), "the one held still");
    assert_eq!(
        participant.names().into_iter().collect::<Vec<_>>(),
        ["interop"],
        "the name its broker held still"
    );
    assert_eq!(locked(&told.errors).len(), 1, "nothing more reported");
    assert_eq!(
        locked(&holding.unsubscribing).len(),
        1,
        "its let-go asked again as its start fails"
    );

    // its participant's stop awaits that let-go, asked once
    let stopping = crate::testing::spawn(participant.stop());

    super::settle().await;
    assert_eq!(locked(&holding.unsubscribing).len(), 1, "asked once");
    Holding::settle(&holding.unsubscribing, Ok(()));
    stopping.await.expect("joined");
    assert_eq!(names_of(&server), Some(0), "none held");
}

// what a start its stop or its dispose met fails with
const OVERTAKEN: &str = "the transport server stopped as it started";

// how long what must not come is waited for
const LATER: Duration = Duration::from_millis(2_500);

#[tokio::test]
async fn lets_go_of_its_names_as_it_stops_while_its_broker_has_them_to_grant_and_settles_once_each_let_go_is_answered_spec_15_21()
 {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_names: true,
        holds_unsubscribes: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&calling),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let sibling = participant
        .server(&BrokerTransportServerOptions::new(["echo"]))
        .expect("a sibling");
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let names = names_told(&participant);
    let opening = crate::testing::spawn(sibling.start());

    until(|| calling.naming() == 1, "its sibling's name asked").await;
    assert!(calling.grant_name(), "its sibling's name granted");
    opening.await.expect("joined").expect("its sibling started");

    let starting = crate::testing::spawn(server.start());

    until(|| calling.naming() == 1, "its name asked").await;

    let stopping = crate::testing::spawn(server.stop());

    until(|| calling.unsubscribing() == 1, "its name let go of").await;
    super::settle().await;
    assert!(!stopping.is_finished(), "awaiting its broker's word");
    assert!(calling.settle_unsubscribe(Ok(())), "let go");
    stopping.await.expect("joined").expect("stopped");
    assert_eq!(calling.naming(), 1, "its subscription unanswered still");
    assert_eq!(
        settled(async { starting.await.expect("joined") }).await,
        Err(OVERTAKEN.to_owned()),
        "its start failed"
    );

    // * answered once its server stopped: held by none
    assert!(calling.grant_name(), "its subscription answered");
    crate::testing::rest(LATER).await;
    assert_eq!(
        *locked(&names),
        [("echo".to_owned(), true)],
        "its name never told held"
    );
    assert_eq!(
        (server.ready_state(), names_of(&server)),
        (ReadyState::Closed, Some(0)),
        "stopped"
    );
    assert_eq!(calling.unsubscribing(), 0, "its let-go asked once");
    assert_eq!(sibling.ready_state(), ReadyState::Open, "its sibling kept");

    let ending = crate::testing::spawn(sibling.stop());

    until(|| calling.unsubscribing() == 1, "its sibling's name").await;
    assert!(calling.settle_unsubscribe(Ok(())), "let go");
    ending.await.expect("joined").expect("its sibling stopped");
    participant.stop().await;
}

#[tokio::test]
async fn gives_up_its_own_wait_as_it_stops_while_its_participant_links_its_participant_s_link_and_its_sibling_s_start_kept_spec_15_21()
 {
    let broker = broker();
    let calling = Arc::new(Calling::of(adapter_of(&broker, "server")));

    calling
        .holding_starts
        .store(true, std::sync::atomic::Ordering::SeqCst);

    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&calling),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let sibling = participant
        .server(&BrokerTransportServerOptions::new(["echo"]))
        .expect("a sibling");
    let starting = crate::testing::spawn(server.start());
    let opening = crate::testing::spawn(sibling.start());

    until(|| calling.holding() == 1, "its adapter starting").await;

    assert_eq!(settled(server.stop()).await, Ok(()), "stopped");
    assert_eq!(
        settled(async { starting.await.expect("joined") }).await,
        Err(OVERTAKEN.to_owned()),
        "its start failed"
    );
    assert_eq!(calling.holding(), 1, "its adapter starting still");

    assert!(calling.release(), "its adapter released");
    opening.await.expect("joined").expect("its sibling started");
    crate::testing::rest(LATER).await;

    let calls = calling.calls();

    assert_eq!(
        sibling.ready_state(),
        ReadyState::Open,
        "its sibling serves"
    );
    assert_eq!(server.ready_state(), ReadyState::Closed, "stopped");
    assert_eq!(
        calls.iter().filter(|call| *call == "start").count(),
        1,
        "its adapter started once"
    );
    assert!(
        !calls.contains(&"subscribe bead/s/interop".to_owned()),
        "its name never asked: {calls:?}"
    );
    participant.stop().await;
}

#[tokio::test]
async fn settles_a_dispose_its_participant_s_start_awaits() {
    let broker = broker();
    let adapter = ActingAdapter::new(adapter_of(&broker, "server"));
    let participant = BrokerParticipant::new(
        Arc::<ActingAdapter>::clone(&adapter),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let disposing = server.clone();
    let (tell, told) = oneshot::channel();

    // * its adapter's start, its application's code, disposes of the server and awaits it
    adapter.starts_after(Box::pin(async move {
        tell.send(disposing.dispose().await).ok();
    }));

    assert_eq!(
        settled(server.start()).await,
        Err(OVERTAKEN.to_owned()),
        "its start failed"
    );
    assert_eq!(
        settled(async { told.await.expect("told") }).await,
        Ok(()),
        "disposed"
    );
    assert_eq!(server.ready_state(), ReadyState::Closed, "closed");
    until(|| participant.is_linked(), "its participant linked").await;
    participant.stop().await;
}

// spec 15.16
#[tokio::test]
async fn gives_its_names_back_as_its_dispose_settles_and_none_at_its_stop() {
    let broker = broker();
    let adapter = Arc::new(Calling {
        holds_names: true,
        holds_unsubscribes: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&adapter),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let options = BrokerTransportServerOptions::new(["a"]);
    let unused = participant.server(&options).expect("an unstarted server");

    unused.dispose().await.expect("disposed");
    let server = participant
        .server(&options)
        .expect("its name was given back");
    let reserved = || {
        assert_eq!(
            participant
                .server(&options)
                .expect_err("reserved")
                .message(),
            "the name a is served already by a server transport of this participant",
        );
    };

    let starting = crate::testing::spawn(server.start());
    until(|| adapter.naming() == 1, "its subscription asked").await;
    assert!(adapter.grant_name());
    starting.await.expect("joined").expect("started");
    let stopping = crate::testing::spawn(server.stop());
    until(|| adapter.unsubscribing() == 1, "its stop asks the let-go").await;
    assert!(adapter.settle_unsubscribe(Ok(())));
    stopping.await.expect("joined").expect("stopped");
    reserved();

    let failing = crate::testing::spawn(server.start());
    until(|| adapter.naming() == 1, "its subscription asked again").await;
    assert!(adapter.refuse_name(BrokerError::failed("the broker refuses")));
    failing
        .await
        .expect("joined")
        .expect_err("the start failed");
    reserved();

    let starting = crate::testing::spawn(server.start());
    while !starting.is_finished() {
        adapter.settle_unsubscribe(Ok(()));
        adapter.grant_name();
        super::settle().await;
    }
    starting.await.expect("joined").expect("started again");
    let disposing = crate::testing::spawn(server.dispose());
    until(
        || adapter.unsubscribing() == 1,
        "its dispose asks the let-go",
    )
    .await;
    reserved();
    assert!(adapter.settle_unsubscribe(Ok(())));
    disposing.await.expect("joined").expect("disposed");

    let replacement = participant
        .server(&options)
        .expect("its name was given back");
    let starting = crate::testing::spawn(replacement.start());
    until(|| adapter.naming() == 1, "its new subscription asked").await;
    assert!(adapter.grant_name());
    starting.await.expect("joined").expect("started");
    let peer = participant_of(
        &adapter_of(&broker, "client"),
        &BrokerParticipantOptions::default(),
    );
    let client = peer
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    client
        .connect(&BrokerTransportClientConnectOptions::new("a"))
        .await
        .expect("connected");
    server.dispose().await.expect("disposed again");
    reserved();
    peer.dispose().await;
    let mark = adapter.calls().len();

    let disposing = crate::testing::spawn(participant.dispose());
    until(
        || adapter.unsubscribing() == 1,
        "its participant's last let-go",
    )
    .await;
    assert!(adapter.settle_unsubscribe(Ok(())));
    disposing.await.expect("joined");
    replacement
        .dispose()
        .await
        .expect("disposed after its participant");
    assert_eq!(
        adapter.calls()[mark..]
            .iter()
            .filter(|call| *call == "unsubscribe bead/s/a")
            .count(),
        1
    );

    let late = participant
        .server(&options)
        .expect("its name was given back");
    assert!(
        late.start()
            .await
            .expect_err("disposed")
            .to_string()
            .contains("the participant server is disposed")
    );
}

// spec 15.21
#[tokio::test]
async fn asks_a_name_again_once_what_a_disposed_transport_left_under_way_on_it_was_answered_the_let_go_of_a_failed_start_or_a_subscription_its_dispose_met()
 {
    for is_failed_start in [true, false] {
        let broker = broker();
        let adapter = Arc::new(Calling {
            holds_names: true,
            holds_unsubscribes: is_failed_start,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let participant = BrokerParticipant::new(
            Arc::<Calling>::clone(&adapter),
            &BrokerParticipantOptions::default(),
        )
        .expect("a participant");
        participant.start().await.expect("linked");
        let names = if is_failed_start {
            vec!["a", "b"]
        } else {
            vec!["a"]
        };
        let first = participant
            .server(&BrokerTransportServerOptions::new(names))
            .expect("a server");
        let opening = crate::testing::spawn(first.start());

        until(
            || adapter.naming() == if is_failed_start { 2 } else { 1 },
            "the subscriptions held",
        )
        .await;

        if is_failed_start {
            assert!(adapter.grant_name());
            until(|| participant.names().contains("a"), "its first name held").await;
            assert!(adapter.refuse_name(BrokerError::failed("the broker refuses")));
            until(|| opening.is_finished(), "its start fails").await;
            opening.await.expect("joined").expect_err("refused");
            until(
                || adapter.unsubscribing() > 0,
                "its failed start's let-go held",
            )
            .await;
        }

        first.dispose().await.expect("disposed");
        let mark = adapter.calls().len();
        let second = participant
            .server(&BrokerTransportServerOptions::new(["a"]))
            .expect("the name returned");
        let starting = crate::testing::spawn(second.start());

        crate::testing::rest(Duration::from_millis(2500)).await;
        assert!(!starting.is_finished());
        let no_calls: [String; 0] = [];
        assert_eq!(adapter.calls()[mark..], no_calls);
        if is_failed_start {
            while adapter.settle_unsubscribe(Ok(())) {}
        } else {
            assert!(adapter.grant_name());
        }

        until(|| adapter.naming() == 1, "the second subscription asked").await;
        assert!(adapter.grant_name());
        starting.await.expect("joined").expect("started");
        assert_eq!(second.ready_state(), ReadyState::Open);
        assert_eq!(adapter.calls()[mark..], ["subscribe bead/s/a"]);
        assert_eq!(
            adapter
                .calls()
                .iter()
                .filter(|call| *call == "unsubscribe bead/s/a")
                .count(),
            1
        );

        let peer = participant_of(
            &adapter_of(&broker, "client"),
            &BrokerParticipantOptions::default(),
        );
        let client = peer
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        client
            .connect(&BrokerTransportClientConnectOptions::new("a"))
            .await
            .expect("connected");
        peer.dispose().await;
        let disposing = crate::testing::spawn(participant.dispose());
        while !disposing.is_finished() {
            adapter.settle_unsubscribe(Ok(()));
            super::settle().await;
        }
        disposing.await.expect("joined");
    }
}

// spec 15.16
#[tokio::test]
async fn serves_a_name_taken_again_as_its_new_transport_says_alone_or_in_its_group_and_leaves_the_disposed_one_nothing_of_it()
 {
    for starts_in_group in [true, false] {
        let broker = broker();
        let adapter = Arc::new(Calling::of(adapter_of(&broker, "server")));
        let participant = BrokerParticipant::new(
            Arc::<Calling>::clone(&adapter),
            &BrokerParticipantOptions::default(),
        )
        .expect("a participant");
        let mut retired = Vec::new();

        for round in 0_u8..6 {
            let options = BrokerTransportServerOptions {
                is_in_group: Some(if round % 2 == 0 {
                    starts_in_group
                } else {
                    !starts_in_group
                }),
                ..BrokerTransportServerOptions::new(["a"])
            };
            let server = participant.server(&options).expect("a server");
            let told = Arc::new(ServerTold::default());

            server.listen(Arc::new(AtServer(Arc::clone(&told))));
            server.start().await.expect("started");
            assert_eq!(
                server
                    .gauges()
                    .and_then(|gauges| gauges.counts.get("names").copied()),
                Some(1)
            );
            if round < 5 {
                server.dispose().await.expect("disposed");
                assert_eq!(
                    server
                        .gauges()
                        .and_then(|gauges| gauges.counts.get("names").copied()),
                    Some(0)
                );
                retired.push((server, told));
            } else {
                let publisher = adapter_of(&broker, "publisher");

                publisher
                    .start(BrokerStart::default())
                    .await
                    .expect("linked");
                publish_to(&publisher, (["bead", "s", "a"], vec![0])).await;
                until(
                    || locked(&told.errors).len() == 1,
                    "the serving transport heard the report",
                )
                .await;
                assert!(
                    retired
                        .iter()
                        .all(|(_, told)| locked(&told.errors).is_empty())
                );
                publisher.stop().await;
                server.dispose().await.expect("disposed");
            }
        }

        {
            let names = locked(&adapter.name_subscriptions);
            assert_eq!(names[0].1.as_deref(), starts_in_group.then_some("a"));
            assert_eq!(names[1].1.as_deref(), (!starts_in_group).then_some("a"));
        }
        assert_eq!(
            adapter.calls()[2..5],
            [
                "subscribe bead/s/a",
                "unsubscribe bead/s/a",
                "subscribe bead/s/a"
            ]
        );
        participant.dispose().await;
    }
}

// spec 15.21
#[tokio::test]
async fn drops_an_open_to_a_name_its_broker_did_not_let_go_once_its_transport_is_disposed_or_stopped_or_another_was_built_and_never_started_and_asks_that_let_go_again()
 {
    use crate::debug::participant::{ParcelVerdict, ParticipantDebugEvent};

    for state in ["disposed", "disposed and dropped", "stopped", "unstarted"] {
        let broker = broker();
        let adapter = Arc::new(Calling::of(adapter_of(&broker, "server")));
        let participant = BrokerParticipant::new(
            Arc::<Calling>::clone(&adapter),
            &BrokerParticipantOptions::default(),
        )
        .expect("a participant");
        let (release, gate) = oneshot::channel();
        let receiving = Arc::new(Calling::of(adapter_of(&broker, "other")));
        *locked(&receiving.accept_gate) = Some(gate);
        let other = BrokerParticipant::new(receiving, &BrokerParticipantOptions::default())
            .expect("a participant");
        let peer = participant_of(
            &adapter_of(&broker, "client"),
            &BrokerParticipantOptions::default(),
        );
        let options = BrokerTransportServerOptions::new(["a"]);
        let first = participant.server(&options).expect("a server");
        let second = other.server(&options).expect("another server");
        let told = Arc::new(ServerTold::default());
        let reports = Arc::new(Mutex::new(Vec::new()));
        let reporting = Arc::clone(&reports);
        let off_topic = Arc::new(Mutex::new(Vec::new()));
        let tracing = Arc::clone(&off_topic);

        participant.on_error(Arc::new(move |error: &RouterError| {
            locked(&reporting).push(error.to_string());
        }));
        participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
            if event.verdict == Some(ParcelVerdict::OffTopic) {
                locked(&tracing).push(event.topic.as_ref().map(|topic| topic.join("/")));
            }
        }));
        first.listen(Arc::new(AtServer(Arc::clone(&told))));
        first.start().await.expect("started");
        *locked(&adapter.name_let_go_failure) = Some("the broker refuses".to_owned());
        let _first = if state == "stopped" {
            first.stop().await.expect("stopped");
            Some(first)
        } else {
            first.dispose().await.expect("disposed");
            (state != "disposed and dropped").then_some(first)
        };
        let _unstarted = (state == "unstarted").then(|| {
            let server = participant.server(&options).expect("the name returned");

            server.listen(Arc::new(AtServer(Arc::clone(&told))));
            server
        });

        second.start().await.expect("another server started");
        let client = peer
            .client(&BrokerTransportClientOptions::default())
            .expect("a client");
        let connecting =
            crate::testing::spawn(client.connect(&BrokerTransportClientConnectOptions::new("a")));
        let asked = || {
            adapter
                .calls()
                .iter()
                .filter(|call| *call == "unsubscribe bead/s/a")
                .count()
        };

        until(|| asked() == 2, "its let-go asked again").await;
        release.send(()).expect("the other server can answer");
        connecting.await.expect("joined").expect("connected");
        assert_eq!(client.ready_state(), ReadyState::Open);
        other.dispose().await;

        let alone = peer
            .client(&BrokerTransportClientOptions::default())
            .expect("another client");
        let timeout = Duration::from_millis(2500);
        let result = alone
            .connect(&BrokerTransportClientConnectOptions {
                timeout: Some(timeout),
                ..BrokerTransportClientConnectOptions::new("a")
            })
            .await;

        assert!(matches!(result, Err(TransportError::TimedOut(after)) if after == timeout));
        assert_eq!(asked(), 3);
        assert_eq!(*locked(&reports), ["the broker refuses"]);
        assert!(locked(&told.refusals).is_empty());
        assert_eq!(
            locked(&off_topic).len(),
            if state.starts_with("disposed") { 2 } else { 0 }
        );
        participant.stop().await;
        assert_eq!(asked(), 4);
        peer.dispose().await;
        participant.dispose().await;
    }
}

#[tokio::test]
async fn drops_an_open_to_a_name_whose_transport_was_dropped_undisposed_and_lets_it_go_before_it_is_served_otherwise()
 {
    for is_open_sent in [true, false] {
        let broker = broker();
        let adapter = Arc::new(Calling::of(adapter_of(&broker, "server")));
        let participant = BrokerParticipant::new(
            Arc::<Calling>::clone(&adapter),
            &BrokerParticipantOptions::default(),
        )
        .expect("a participant");
        let first = participant
            .server(&BrokerTransportServerOptions::new(["a"]))
            .expect("a server");

        first.start().await.expect("started");
        drop(first);

        if is_open_sent {
            let peer = participant_of(
                &adapter_of(&broker, "client"),
                &BrokerParticipantOptions::default(),
            );
            let client = peer
                .client(&BrokerTransportClientOptions::default())
                .expect("a client");
            let timeout = Duration::from_millis(2500);
            let outcome = client
                .connect(&BrokerTransportClientConnectOptions {
                    timeout: Some(timeout),
                    ..BrokerTransportClientConnectOptions::new("a")
                })
                .await;
            assert!(matches!(outcome, Err(TransportError::TimedOut(after)) if after == timeout));
            assert!(
                adapter
                    .calls()
                    .iter()
                    .any(|call| call == "unsubscribe bead/s/a")
            );
            peer.dispose().await;
        } else {
            let second = participant
                .server(&BrokerTransportServerOptions {
                    is_in_group: Some(true),
                    ..BrokerTransportServerOptions::new(["a"])
                })
                .expect("its name was given back");

            second.start().await.expect("started");
            assert_eq!(
                adapter.calls()[2..5],
                [
                    "subscribe bead/s/a",
                    "unsubscribe bead/s/a",
                    "subscribe bead/s/a"
                ]
            );
            assert_eq!(
                locked(&adapter.name_subscriptions)
                    .last()
                    .and_then(|subscription| subscription.1.as_deref()),
                Some("a")
            );
            second.dispose().await.expect("disposed");
        }

        participant.dispose().await;
    }
}

// spec 15.21
#[tokio::test]
async fn lets_go_again_of_a_name_its_broker_holds_otherwise_before_it_asks_it_alone_or_in_its_group_and_fails_its_start_where_its_broker_does_not()
 {
    for starts_in_group in [true, false] {
        for is_again_refused in [true, false] {
            let broker = broker();
            let adapter = Arc::new(Calling::of(adapter_of(&broker, "server")));
            let participant = BrokerParticipant::new(
                Arc::<Calling>::clone(&adapter),
                &BrokerParticipantOptions::default(),
            )
            .expect("a participant");
            let first = participant
                .server(&BrokerTransportServerOptions {
                    is_in_group: Some(starts_in_group),
                    ..BrokerTransportServerOptions::new(["a"])
                })
                .expect("a server");
            first.start().await.expect("started");
            *locked(&adapter.name_let_go_failure) = Some("the broker refuses".to_owned());
            first.dispose().await.expect("disposed");

            let second = participant
                .server(&BrokerTransportServerOptions {
                    is_in_group: Some(!starts_in_group),
                    ..BrokerTransportServerOptions::new(["a"])
                })
                .expect("the name returned");
            if is_again_refused {
                let how = if starts_in_group {
                    "in its group"
                } else {
                    "alone"
                };
                let failure = second
                    .start()
                    .await
                    .expect_err("its name is still held otherwise");
                assert!(failure.to_string().contains(&format!(
                    "the name a is still held {how}, its let-go having failed"
                )));
                assert_eq!(locked(&adapter.name_subscriptions).len(), 1);
                participant.stop().await;
                participant.start().await.expect("started again");
            } else {
                *locked(&adapter.name_let_go_failure) = None;
            }

            second.start().await.expect("started");
            assert_eq!(second.ready_state(), ReadyState::Open);
            assert_eq!(
                locked(&adapter.name_subscriptions)
                    .last()
                    .and_then(|subscription| subscription.1.as_deref()),
                (!starts_in_group).then_some("a")
            );
            let calls = adapter.calls();
            let changes: Vec<_> = calls
                .iter()
                .filter(|call| call.ends_with("bead/s/a"))
                .collect();
            assert_eq!(
                changes[changes.len() - 2..],
                ["unsubscribe bead/s/a", "subscribe bead/s/a"]
            );
            *locked(&adapter.name_let_go_failure) = None;
            participant.dispose().await;
        }
    }
}

// spec 15.21
#[tokio::test]
async fn a_server_s_transport_that_stops_hands_each_name_s_unsubscription_before_each_close_of_1001_and_settles_once_its_broker_let_each_go()
 {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_unsubscribes: true,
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
    let told = Arc::new(ServerTold::default());
    let clients = participant_of(
        &adapter_of(&broker, "client"),
        &BrokerParticipantOptions::default(),
    );

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");
    clients
        .client(&BrokerTransportClientOptions::default())
        .expect("a client")
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    until(|| locked(&told.opened).len() == 1, "told open").await;

    let before = calling.calls().len();
    let stopping = crate::testing::spawn(server.stop());

    // * in one turn, each name's unsubscription, then each CLOSE of 1001, its close told unclean
    until(|| calling.unsubscribing() == 2, "each name let go of").await;
    until(|| locked(&told.closed).len() == 1, "its close told").await;
    assert_eq!(
        calling
            .calls()
            .get(before..)
            .unwrap_or_default()
            .iter()
            .filter(|call| !call.contains("bead/d/"))
            .cloned()
            .collect::<Vec<_>>(),
        [
            "unsubscribe bead/s/echo",
            "unsubscribe bead/s/interop",
            "publish bead/i/client"
        ],
        "each unsubscription, then its CLOSE"
    );
    assert_eq!(
        locked(&told.closed)
            .iter()
            .map(|(is_clean, _)| *is_clean)
            .collect::<Vec<_>>(),
        [false],
        "unclean"
    );

    // * settled once its broker let each go, its participant's link kept
    super::settle().await;
    assert!(!stopping.is_finished(), "awaiting its broker's word");
    assert_eq!(names_of(&server), Some(2), "both held");
    assert!(calling.settle_unsubscribe(Ok(())), "the first let go");
    until(|| names_of(&server) == Some(1), "the first let go").await;
    assert!(!stopping.is_finished(), "awaiting its broker's word");
    assert!(calling.settle_unsubscribe(Ok(())), "the second let go");
    stopping.await.expect("joined").expect("stopped");
    assert_eq!(
        (server.ready_state(), names_of(&server)),
        (ReadyState::Closed, Some(0)),
        "stopped"
    );
    assert!(participant.is_linked(), "its participant's link kept");
    clients.stop().await;
    participant.stop().await;
}

// spec 15.21
#[tokio::test]
async fn refuses_its_start_once_its_participant_is_disposed_its_state_kept() {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");

    participant.start().await.expect("started");
    participant.dispose().await;

    // * a misuse, refused before anything moves: its state kept
    let refused = server.start().await.expect_err("refused");

    assert!(
        matches!(
            &refused,
            RouterError::Other(error) if error.downcast_ref::<ProgrammerError>().is_some()
        ),
        "a misuse"
    );
    assert_eq!(
        refused.to_string(),
        "the participant ada is disposed",
        "its words"
    );
    assert_eq!(
        server.ready_state(),
        ReadyState::Uninitialized,
        "its state kept"
    );
}

// spec 15.21
#[tokio::test]
async fn reports_a_name_its_broker_refuses_as_it_links_anew_leaves_it_unheld_and_keeps_its_link() {
    let broker = broker();
    let inner = adapter_of(&broker, "server");
    let holding = Arc::new(Holding::of(inner.clone()));
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Holding>::clone(&holding);
    let participant = BrokerParticipant::new(
        adapter,
        &BrokerParticipantOptions {
            reconnect: Some(TransportClientReconnectOptions {
                delay: Some(TransportClientReconnectDelay::Fixed(Duration::ZERO)),
                ..TransportClientReconnectOptions::default()
            }),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let told = Arc::new(ServerTold::default());

    server.listen(Arc::new(AtServer(Arc::clone(&told))));

    let starting = crate::testing::spawn(server.start());

    until(
        || locked(&holding.subscribing).len() == 1,
        "its name asked of its broker",
    )
    .await;
    Holding::settle(&holding.subscribing, Ok(()));
    starting.await.expect("joined").expect("started");
    assert_eq!(names_of(&server), Some(1), "served");

    // * its link lost: as it links anew, its broker refuses its name
    inner.lose();
    until(
        || locked(&holding.subscribing).len() == 1,
        "its name asked anew as it links anew",
    )
    .await;
    Holding::settle(
        &holding.subscribing,
        Err(BrokerError::failed(
            "its broker refused the subscription to bead/s/interop: 0x87",
        )),
    );
    until(|| !locked(&told.errors).is_empty(), "its refusal reported").await;
    assert_eq!(
        locked(&told.errors)
            .iter()
            .map(|(message, _)| message.clone())
            .collect::<Vec<_>>(),
        [
            "the name interop is not served: its broker refused the subscription to bead/s/interop: 0x87"
        ],
        "reported"
    );
    assert!(participant.is_linked(), "its link kept");
    assert_eq!(names_of(&server), Some(0), "unheld");
    participant.stop().await;
}

// spec 15.21
#[tokio::test]
async fn refuses_503_each_open_it_holds_when_its_stop_is_called_as_its_participant_s_link_tells_up()
{
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_names: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = BrokerParticipant::new(
        Arc::<Calling>::clone(&calling),
        &BrokerParticipantOptions {
            heartbeat: Some(crate::runtime::duration::NEVER),
            reconnect: Some(TransportClientReconnectOptions {
                delay: Some(TransportClientReconnectDelay::Fixed(Duration::ZERO)),
                ..TransportClientReconnectOptions::default()
            }),
            ..BrokerParticipantOptions::default()
        },
    )
    .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a server");
    let told = Arc::new(ServerTold::default());
    let (peer, heard) = peer_of(&broker, ("peer", &[])).await;
    let stopping: HeldStop = Arc::default();

    server.listen(Arc::new(AtServer(Arc::clone(&told))));

    let starting = crate::testing::spawn(server.start());

    until(|| calling.naming() == 1, "its name asked").await;
    assert!(calling.grant_name(), "granted");
    starting.await.expect("joined").expect("started");

    // * an OPEN held as its participant links anew
    calling.inner.lose();
    until(|| calling.naming() == 1, "its name asked anew").await;
    publish_to(
        &peer,
        (["bead", "s", "interop"], open_of(0xA200_0000_0000_0001)),
    )
    .await;
    until(
        || {
            server
                .gauges()
                .and_then(|gauges| gauges.counts.get("halfOpen").copied())
                == Some(1)
        },
        "held",
    )
    .await;
    assert!(heard.parcels().is_empty(), "held: unanswered");

    // * its stop called as its participant's link tells up
    let stopper = server.clone();
    let holding = Arc::clone(&stopping);

    participant.on_debug(Arc::new(
        move |event: &crate::debug::participant::ParticipantDebugEvent| {
            let mut held = locked(&holding);

            if event.event == "link" && event.state == Some("up") && held.is_none() {
                *held = Some(stopper.stop());
            }
        },
    ));
    assert!(calling.grant_name(), "granted anew");
    until(|| locked(&stopping).is_some(), "its stop called").await;

    let its_stop = locked(&stopping).take().expect("its stop");

    its_stop.await.expect("stopped");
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
    assert_eq!(
        locked(&told.refusals)
            .iter()
            .map(|refusal| refusal.status)
            .collect::<Vec<_>>(),
        [503],
        "told"
    );
    participant.stop().await;
}

#[tokio::test]
async fn serves_its_name_again_in_its_group_once_a_connection_closes_as_its_broker_lets_it_go_and_reports_a_name_its_broker_refuses_to_let_go_or_to_serve_again()
 {
    let broker = broker();
    let holding = Arc::new(Holding::of(adapter_of(&broker, "server")));
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Holding>::clone(&holding);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let server = participant
        .server(&BrokerTransportServerOptions {
            is_in_group: Some(true),
            maximum_connections: Some(1),
            ..BrokerTransportServerOptions::new(["interop"])
        })
        .expect("a server");
    let clients = participant_of(
        &adapter_of(&broker, "client"),
        &BrokerParticipantOptions::default(),
    );
    let told = Arc::new(ServerTold::default());
    let reported = || {
        locked(&told.errors)
            .iter()
            .map(|(message, _)| message.clone())
            .collect::<Vec<_>>()
    };

    server.listen(Arc::new(AtServer(Arc::clone(&told))));

    let starting = crate::testing::spawn(server.start());

    until(
        || locked(&holding.subscribing).len() == 1,
        "its name asked of its broker",
    )
    .await;
    Holding::settle(&holding.subscribing, Ok(()));
    starting.await.expect("joined").expect("started");
    clients.start().await.expect("started");

    // * full at its first connection: its name let go of, counted until its UNSUBACK came
    let first = clients
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    first
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    until(
        || locked(&holding.unsubscribing).len() == 1,
        "its name let go of as it is full",
    )
    .await;

    // a connection that closes meanwhile asks nothing of a name its broker still holds, and asks it
    // anew once its broker let it go
    drop(
        first
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("closed"),
    );
    until(|| !locked(&told.closed).is_empty(), "the connection closed").await;
    super::settle().await;
    assert!(locked(&holding.subscribing).is_empty(), "nothing asked");
    Holding::settle(&holding.unsubscribing, Ok(()));
    until(
        || locked(&holding.subscribing).len() == 1,
        "its name asked anew",
    )
    .await;
    Holding::settle(&holding.subscribing, Ok(()));
    until(|| names_of(&server) == Some(1), "its name served again").await;

    // * one its broker refuses to let go is reported, and held still: its subscription is asked
    // again once it holds fewer, a grant telling nothing (spec 15.18)
    let second = clients
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    second
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    until(
        || locked(&holding.unsubscribing).len() == 1,
        "its name let go of as it is full again",
    )
    .await;
    Holding::settle(
        &holding.unsubscribing,
        Err(BrokerError::failed(
            "its broker refused to let bead/s/interop go: 0x80",
        )),
    );
    until(|| !reported().is_empty(), "the refusal reported").await;
    assert_eq!(names_of(&server), Some(1), "held still");
    drop(
        second
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("closed"),
    );
    until(|| locked(&told.closed).len() == 2, "the connection closed").await;
    until(
        || locked(&holding.subscribing).len() == 1,
        "its subscription asked again",
    )
    .await;
    Holding::settle(&holding.subscribing, Ok(()));
    super::settle().await;
    assert_eq!(names_of(&server), Some(1), "held still, nothing told");

    // and one its broker refuses to serve again is reported, and left unheld
    let third = clients
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    third
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    until(
        || locked(&holding.unsubscribing).len() == 1,
        "its name let go of as it is full a third time",
    )
    .await;
    Holding::settle(&holding.unsubscribing, Ok(()));
    until(|| names_of(&server) == Some(0), "its name let go").await;
    drop(
        third
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("closed"),
    );
    until(
        || locked(&holding.subscribing).len() == 1,
        "its name asked anew once it holds fewer",
    )
    .await;
    Holding::settle(
        &holding.subscribing,
        Err(BrokerError::failed(
            "its broker refused the subscription to $share/interop/bead/s/interop: 0x87",
        )),
    );
    until(|| reported().len() == 2, "the second refusal reported").await;
    assert_eq!(
        reported(),
        [
            "its broker refused to let bead/s/interop go: 0x80",
            "the name interop is not served: its broker refused the subscription to $share/interop/bead/s/interop: 0x87"
        ],
        "each reported"
    );
    assert_eq!(names_of(&server), Some(0), "left unheld");
    clients.stop().await;
    participant.stop().await;
}

// ── A start that fails, and what its participant's stop frees (spec 15.18, 15.21) ─────────────

// past every window a test's "never" is held to: 15.12's 2 seconds and each platform's granularity
const NEVER_COMES: Duration = Duration::from_secs(3);

const ECHO_REFUSED: &str = "its broker refused the subscription to bead/s/echo: 0x87";

fn asked_of(calling: &Calling, call: &str) -> usize {
    calling
        .calls()
        .iter()
        .filter(|asked| *asked == call)
        .count()
}

// refuses the subscription `calling` holds at `index`, in the order asked
fn refuse_at(calling: &Calling, index: usize) {
    locked(&calling.names)
        .remove(index)
        .send(Err(BrokerError::failed(ECHO_REFUSED)))
        .expect("refused");
}

// the names its trace tells held or let go, in order (debugging 13.5)
fn names_told(participant: &BrokerParticipant) -> Arc<Mutex<Vec<(String, bool)>>> {
    let told: Arc<Mutex<Vec<(String, bool)>>> = Arc::default();
    let hearing = Arc::clone(&told);

    participant.on_debug(Arc::new(
        move |event: &crate::debug::participant::ParticipantDebugEvent| {
            if let (Some(name), Some(is_held)) = (&event.name, event.is_held) {
                locked(&hearing).push((name.clone(), is_held));
            }
        },
    ));

    told
}

fn over(calling: &Arc<Calling>) -> BrokerParticipant {
    BrokerParticipant::new(
        Arc::<Calling>::clone(calling),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant")
}

// what a start that failed says, awaited within a patience: one that awaits an answer the test
// withholds fails the test rather than hang it
async fn failure_of(
    starting: tokio::task::JoinHandle<
        Result<crate::transport::TransportServerAddress, RouterError>,
    >,
) -> String {
    until(|| starting.is_finished(), "its start settled").await;

    starting
        .await
        .expect("joined")
        .map_err(|error| error.to_string())
        .expect_err("its start fails")
}

// spec 15.18, 15.21: its group's name let go at its bound, then its last connection closed by its
// participant's stop, its adapter's stop held
#[tokio::test]
async fn asks_its_broker_for_no_name_again_once_its_stop_let_them_go_though_its_closes_bring_its_full_group_back_under_maximum_connections()
 {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_unsubscribes: true,
        holds_stops: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = over(&calling);
    let server = participant
        .server(&BrokerTransportServerOptions {
            is_in_group: Some(true),
            maximum_connections: Some(1),
            ..BrokerTransportServerOptions::new(["interop"])
        })
        .expect("a server");
    let told = Arc::new(ServerTold::default());
    let clients = participant_of(
        &adapter_of(&broker, "client"),
        &BrokerParticipantOptions::default(),
    );

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");
    clients
        .client(&BrokerTransportClientOptions::default())
        .expect("a client")
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    until(|| calling.unsubscribing() == 1, "let go of as it is full").await;
    assert!(calling.settle_unsubscribe(Ok(())), "let go");
    until(|| names_of(&server) == Some(0), "none held").await;
    assert_eq!(asked_of(&calling, "subscribe bead/s/interop"), 1, "asked");

    let stopping = crate::testing::spawn(participant.stop());

    until(|| locked(&told.closed).len() == 1, "its connection closed").await;
    until(|| calling.stopping() == 1, "its adapter's stop called").await;
    crate::testing::rest(NEVER_COMES).await;
    assert_eq!(
        asked_of(&calling, "subscribe bead/s/interop"),
        1,
        "not asked again as it stops"
    );
    assert!(!stopping.is_finished(), "stopping still");
    assert!(calling.release_stop(), "its adapter's stop released");
    stopping.await.expect("joined");

    // * its next link serves the name again, the room its CLOSEs left counted
    participant.start().await.expect("linked anew");
    until(|| names_of(&server) == Some(1), "held again").await;
    super::settle().await;
    assert_eq!(
        asked_of(&calling, "subscribe bead/s/interop"),
        2,
        "asked once at its next link"
    );
    clients.stop().await;

    let stopping = crate::testing::spawn(participant.stop());

    until(|| calling.unsubscribing() == 1, "its name let go of").await;
    assert!(calling.settle_unsubscribe(Ok(())), "let go");
    until(|| calling.stopping() == 1, "its adapter's stop called").await;
    assert!(calling.release_stop(), "its adapter's stop released");
    stopping.await.expect("joined");
}

// spec 15.21
#[tokio::test]
async fn fails_its_start_at_the_first_name_refused_another_s_answer_still_awaited_and_lets_go_of_each_name_granted_it_before_or_after()
 {
    for is_granted_before in [false, true] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_names: true,
            holds_unsubscribes: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let participant = over(&calling);
        let server = participant
            .server(&BrokerTransportServerOptions::new(["interop", "echo"]))
            .expect("a server");
        let names = names_told(&participant);
        let (peer, _heard) = peer_of(&broker, ("peer", &[])).await;

        participant.start().await.expect("linked");

        let starting = crate::testing::spawn(server.start());

        until(|| calling.naming() == 2, "each name asked").await;

        if is_granted_before {
            assert!(calling.grant_name(), "the first granted");
            until(|| names_of(&server) == Some(1), "the first held").await;
            refuse_at(&calling, 0);
        } else {
            refuse_at(&calling, 1);
        }

        assert_eq!(
            failure_of(starting).await,
            ECHO_REFUSED,
            "its start fails at that refusal"
        );
        assert_eq!(server.ready_state(), ReadyState::Closed, "closed");
        assert_eq!(
            (
                asked_of(&calling, "unsubscribe bead/s/interop"),
                asked_of(&calling, "unsubscribe bead/s/echo")
            ),
            (1, 0),
            "the first let go of before its start fails, the refused one held by nobody"
        );

        if !is_granted_before {
            assert!(calling.grant_name(), "the first granted once it failed");
            crate::testing::rest(NEVER_COMES).await;
            assert!(locked(&names).is_empty(), "never told held");
            assert_eq!(names_of(&server), Some(0), "never counted");
        }

        assert!(calling.settle_unsubscribe(Ok(())), "let go");
        until(|| names_of(&server) == Some(0), "none held").await;
        super::settle().await;
        assert_eq!(
            *locked(&names),
            if is_granted_before {
                vec![("interop".to_owned(), true), ("interop".to_owned(), false)]
            } else {
                Vec::new()
            },
            "told held and let go, or neither"
        );
        assert_eq!(
            publish_to(&peer, (NAME, open_of(half_of(1)))).await,
            BrokerPublished::NoSubscriber,
            "its broker hands it no OPEN"
        );
        participant.stop().await;
    }
}

// spec 15.21: two servers that start their participant share its start, and a name refused fails its
// own server's alone
#[tokio::test]
async fn fails_a_server_s_start_at_its_name_s_refusal_as_another_server_s_name_awaits_its_answer_both_asked_at_once()
 {
    for is_linked_first in [false, true] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let participant = over(&calling);
        let first = participant
            .server(&BrokerTransportServerOptions::new(["interop"]))
            .expect("a server");
        let second = participant
            .server(&BrokerTransportServerOptions::new(["echo"]))
            .expect("a second server");

        if is_linked_first {
            participant.start().await.expect("linked");
        }

        let starting = crate::testing::spawn(first.start());
        let failing = crate::testing::spawn(second.start());

        until(
            || calling.naming() == 2,
            "both names asked before any answer",
        )
        .await;

        // * no order holds between the names of starts that joined one link (spec 15.21)
        let echo = locked(&calling.name_subscriptions)
            .iter()
            .position(|(name, _)| name == "echo")
            .expect("asked");

        refuse_at(&calling, echo);
        assert_eq!(
            failure_of(failing).await,
            ECHO_REFUSED,
            "its start fails, the other name unanswered"
        );
        assert_eq!(calling.naming(), 1, "unanswered still");

        assert!(!starting.is_finished(), "the other start goes on");
        assert!(calling.grant_name(), "its name granted");
        starting.await.expect("joined").expect("started");
        assert_eq!(
            (names_of(&first), names_of(&second)),
            (Some(1), Some(0)),
            "the first alone serves its name"
        );
        assert!(participant.is_linked(), "its link kept");

        participant.stop().await;
    }
}

// spec 15.18: a name granted before its server's start settled, its participant's link up or not
#[tokio::test]
async fn refuses_503_an_open_to_a_name_its_broker_granted_while_its_server_s_start_awaits_another()
{
    for is_linked_first in [true, false] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let participant = over(&calling);
        let server = participant
            .server(&BrokerTransportServerOptions::new(["interop", "echo"]))
            .expect("a server");
        let (peer, heard) = peer_of(&broker, ("peer", &[])).await;

        if is_linked_first {
            participant.start().await.expect("linked");
        }

        let starting = crate::testing::spawn(server.start());

        until(|| calling.naming() == 2, "each name asked").await;
        assert!(calling.grant_name(), "the first granted");
        until(|| names_of(&server) == Some(1), "the first held").await;
        assert!(participant.is_linked(), "its link up, whoever started it");
        publish_to(&peer, (NAME, open_of(half_of(1)))).await;
        until(|| !heard.parcels().is_empty(), "its OPEN answered").await;
        assert!(!starting.is_finished(), "starting still");
        assert_eq!(
            heard
                .parcels()
                .iter()
                .map(|parcel| (parcel.kind, parcel.status))
                .collect::<Vec<_>>(),
            [(kinds::REFUSE, Some(503))],
            "refused 503 as its start awaits the second"
        );

        // * started, it takes an OPEN
        assert!(calling.grant_name(), "the second granted");
        starting.await.expect("joined").expect("started");
        publish_to(&peer, (NAME, open_of(half_of(2)))).await;
        until(|| heard.parcels().len() == 2, "its next OPEN answered").await;
        assert_eq!(
            kinds_of(&heard.parcels()),
            [kinds::REFUSE, kinds::ACCEPT],
            "accepted once it started"
        );
        participant.stop().await;
    }
}

// ! between the turn where a failed start lets its names go and the one where its server reads
// closed, a link anew asks what its servers want: it wants none by then (spec 15.21)
#[tokio::test]
async fn wants_no_name_from_the_turn_its_failed_start_lets_them_go_in_though_its_participant_links_anew_right_behind_it()
 {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_names: true,
        ..Calling::of(adapter_of(&broker, "server"))
    });
    let participant = over(&calling);
    let server = participant
        .server(&BrokerTransportServerOptions::new(["interop", "echo"]))
        .expect("a server");

    participant.start().await.expect("linked");

    let relinking = Arc::downgrade(
        participant
            .inner
            .config
            .servers()
            .first()
            .expect("its server"),
    );

    *locked(&calling.at_let_go) = Some(AtPing(Box::new(move || {
        if let Some(server) = relinking.upgrade() {
            drop(server.relink());
        }
    })));

    let starting = crate::testing::spawn(server.start());

    until(|| calling.naming() == 2, "each name asked").await;
    refuse_at(&calling, 1);
    assert_eq!(failure_of(starting).await, ECHO_REFUSED, "its start fails");
    crate::testing::rest(NEVER_COMES).await;
    assert!(
        locked(&calling.at_let_go).is_none(),
        "linked anew as it lets its names go"
    );
    assert_eq!(
        (
            asked_of(&calling, "subscribe bead/s/interop"),
            asked_of(&calling, "subscribe bead/s/echo")
        ),
        (1, 1),
        "neither asked again"
    );
    participant.stop().await;
}

// ── The procedures its connections take (spec 9.11, 9.12, 15.18) ──────────────────────────────

const fn address_of(service_id: u16, procedure_id: u16) -> ProcedureAddress {
    ProcedureAddress {
        service_id,
        procedure_id,
    }
}

// a server's transport serving `alpha` and `beta` on the pair's server participant, given
// `options`' procedures, started, and a client of the pair's connected to each name, with the
// handle the server drew for it
struct ServedByName {
    server: BrokerTransportServer,
    clients: Vec<BrokerTransportClient>,
    handles: BTreeMap<&'static str, ConnectionHandle>,
}

impl ServedByName {
    async fn of(pair: &BrokerPair, options: &BrokerTransportServerOptions) -> Self {
        let server = pair
            .server_participant
            .server(&BrokerTransportServerOptions {
                names: vec!["alpha".to_owned(), "beta".to_owned()],
                ..options.clone()
            })
            .expect("a server");
        let told = Arc::new(ServerTold::default());
        let mut clients = Vec::new();
        let mut handles = BTreeMap::new();

        server.listen(Arc::new(AtServer(Arc::clone(&told))));
        server.start().await.expect("started");

        for name in ["alpha", "beta"] {
            let client = pair
                .client_participant
                .client(&BrokerTransportClientOptions::default())
                .expect("a client");
            let before = clients.len();

            client
                .connect(&BrokerTransportClientConnectOptions::new(name))
                .await
                .expect("connected");
            until(
                || locked(&told.opened).len() > before,
                "the server tells the connection open",
            )
            .await;

            let handle = locked(&told.opened).last().cloned().expect("told");

            handles.insert(name, handle);
            clients.push(client);
        }

        Self {
            server,
            clients,
            handles,
        }
    }

    // whether the connection reached by `name` takes each of `addresses`
    fn takes(&self, (name, addresses): (&str, &[ProcedureAddress])) -> Vec<bool> {
        let handle = self.handles.get(name).expect("a connection by that name");

        addresses
            .iter()
            .map(|&address| self.server.takes_procedure(handle, address))
            .collect()
    }

    async fn stop(&self) {
        for client in &self.clients {
            client
                .disconnect(&TransportClientDisconnectOptions::default())
                .ok();
        }

        self.server.stop().await.expect("stopped");
    }
}

// spec 9.11, 15.18: the twin of "a broker's server transport takes the procedures it is given on
// every name it serves"
#[tokio::test]
async fn a_broker_s_server_transport_takes_the_procedures_it_is_given_on_every_name_it_serves() {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let served = ServedByName::of(
        &pair,
        &BrokerTransportServerOptions {
            procedures: Some(vec![address_of(1, 1), address_of(1, 2)]),
            ..BrokerTransportServerOptions::new(["unused"])
        },
    )
    .await;
    let asked = [address_of(1, 1), address_of(1, 2), address_of(1, 3)];

    assert!(served.server.names_procedures(), "it names procedures");

    for name in ["alpha", "beta"] {
        assert_eq!(
            served.takes((name, &asked)),
            [true, true, false],
            "a connection by {name} takes what it was given"
        );
    }

    // * a handle it does not hold takes none
    assert!(
        !served.server.takes_procedure(
            &Arc::from(format!(
                "type={TRANSPORT_BROKER};participant=nobody;ordinal=9"
            )),
            address_of(1, 1)
        ),
        "a handle it does not hold takes nothing"
    );

    // given none, it names none, and each of its connections takes every procedure
    assert!(!pair.server.names_procedures(), "given none, it names none");

    served.stop().await;
    pair.stop().await;
}

#[tokio::test]
async fn tells_its_participants_reports_once_it_is_disposed_too_while_no_other_server_transport_of_that_participant_stands()
 {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions::default(),
    );
    let (sender, _) = peer_of(&broker, ("sender", &[])).await;
    let server_of = |name: &str| {
        let server = participant
            .server(&BrokerTransportServerOptions::new([name]))
            .expect("a server");
        let told = Arc::new(ServerTold::default());

        server.listen(Arc::new(AtServer(Arc::clone(&told))));

        (server, told)
    };
    // a message that is no parcel, which its participant reports
    let reported = async |told: &ServerTold, count: usize| {
        publish_to(&sender, (["bead", "i", "server"], vec![0])).await;
        until(|| locked(&told.errors).len() >= count, "its report").await;
    };
    let (first, at_first) = server_of("a");

    first.start().await.expect("started");
    first.dispose().await.expect("disposed");
    reported(&at_first, 1).await;

    let (second, at_second) = server_of("b");

    reported(&at_second, 1).await;
    second.dispose().await.expect("disposed");
    // * a later dispose gives nothing back
    first.dispose().await.expect("disposed");
    reported(&at_second, 2).await;
    participant.dispose().await;

    assert_eq!(
        [&at_first, &at_second].map(|told| locked(&told.errors).len()),
        [1, 2]
    );
}

#[tokio::test]
async fn tells_nothing_of_its_participants_reports_once_it_is_disposed_and_dropped() {
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "server"),
        &BrokerParticipantOptions::default(),
    );
    let (sender, _) = peer_of(&broker, ("sender", &[])).await;
    let reported: Arc<Mutex<Vec<String>>> = Arc::default();
    let told = Arc::new(ServerTold::default());

    participant.on_error({
        let reported = Arc::clone(&reported);

        Arc::new(move |error| {
            locked(&reported).push(error.to_string());
        })
    });

    // * a join's listeners go with the join, though the transport it joined is kept
    let kept = participant
        .server(&BrokerTransportServerOptions::new(["a"]))
        .expect("a server");
    let join = JoinedTransportServer::new(vec![Arc::new(kept.clone())]).expect("a join");

    join.listen(Arc::new(AtServer(Arc::clone(&told))));
    kept.start().await.expect("started");
    join.dispose().await.expect("disposed");
    drop(join);
    publish_to(&sender, (["bead", "i", "server"], vec![0])).await;
    until(|| !locked(&reported).is_empty(), "its report").await;

    let server = participant
        .server(&BrokerTransportServerOptions::new(["a"]))
        .expect("a server");

    server.listen(Arc::new(AtServer(Arc::clone(&told))));
    server.start().await.expect("started");
    server.dispose().await.expect("disposed");
    drop(server);
    publish_to(&sender, (["bead", "i", "server"], vec![0])).await;
    until(|| locked(&reported).len() > 1, "its second report").await;
    participant.dispose().await;
    drop(kept);

    assert!(locked(&told.errors).is_empty(), "the dropped one hears it");
}

// spec 9.11, 15.18: the twin of "a broker's server transport takes a name's own procedures on a
// connection its OPEN reached by that name"
#[tokio::test]
async fn a_broker_s_server_transport_takes_a_name_s_own_procedures_on_a_connection_its_open_reached_by_that_name()
 {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let served = ServedByName::of(
        &pair,
        &BrokerTransportServerOptions {
            procedures: Some(vec![address_of(1, 1)]),
            procedures_by_name: Some(BTreeMap::from([(
                "beta".to_owned(),
                vec![address_of(2, 1)],
            )])),
            ..BrokerTransportServerOptions::new(["unused"])
        },
    )
    .await;
    let asked = [address_of(1, 1), address_of(2, 1)];

    assert_eq!(
        served.takes(("alpha", &asked)),
        [true, false],
        "a name without its own takes those given every name"
    );
    assert_eq!(
        served.takes(("beta", &asked)),
        [false, true],
        "a name with its own takes them in their place"
    );

    served.stop().await;
    pair.stop().await;

    // a name's own, none given for every name: the other names take every procedure
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let only = ServedByName::of(
        &pair,
        &BrokerTransportServerOptions {
            procedures_by_name: Some(BTreeMap::from([("alpha".to_owned(), Vec::new())])),
            ..BrokerTransportServerOptions::new(["unused"])
        },
    )
    .await;

    assert!(only.server.names_procedures(), "it names procedures");
    assert_eq!(
        only.takes(("alpha", &asked)),
        [false, false],
        "a name given none takes none"
    );
    assert_eq!(
        only.takes(("beta", &asked)),
        [true, true],
        "a name given nothing of its own takes every procedure"
    );

    only.stop().await;
    pair.stop().await;
}

// spec 9.12: the twin of "refuses procedures given for a name it does not serve, as the transport
// is built (spec 9.12)"
#[tokio::test]
async fn refuses_procedures_given_for_a_name_it_does_not_serve_as_the_transport_is_built() {
    let pair = BrokerPair::of(&BrokerPairOptions::default()).await;
    let refused = pair
        .server_participant
        .server(&BrokerTransportServerOptions {
            procedures_by_name: Some(BTreeMap::from([(
                "gamma".to_owned(),
                vec![address_of(1, 1)],
            )])),
            ..BrokerTransportServerOptions::new(["alpha"])
        })
        .expect_err("refused as it is built");

    assert_eq!(
        refused.message(),
        "a broker's server transport takes procedures for gamma, a name it does not serve (spec 9.12)",
        "said why"
    );

    // an address out of its range, for every name or for one, refused as a declaration's is
    for options in [
        BrokerTransportServerOptions {
            procedures: Some(vec![address_of(0, 1)]),
            ..BrokerTransportServerOptions::new(["alpha"])
        },
        BrokerTransportServerOptions {
            procedures_by_name: Some(BTreeMap::from([(
                "alpha".to_owned(),
                vec![address_of(1, 0)],
            )])),
            ..BrokerTransportServerOptions::new(["alpha"])
        },
    ] {
        let refused = pair
            .server_participant
            .server(&options)
            .expect_err("refused as it is built");

        assert_eq!(
            refused.reason(),
            Some(Refusal::Identity(IdentityRefusal::OutOfItsRange)),
            "{options:?} refused, out of its range"
        );
    }

    // a name it serves takes its own
    pair.server_participant
        .server(&BrokerTransportServerOptions {
            procedures_by_name: Some(BTreeMap::from([(
                "alpha".to_owned(),
                vec![address_of(1, 1)],
            )])),
            ..BrokerTransportServerOptions::new(["alpha"])
        })
        .expect("a server");

    pair.stop().await;
}

// spec 15.1: a wiring listens to no server's participant of its own
#[tokio::test]
async fn hears_once_through_its_servers_transport_what_a_brokers_participant_reports() {
    let told: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
    let broker = broker();
    let participant = participant_of(
        &adapter_of(&broker, "ada"),
        &BrokerParticipantOptions::default(),
    );
    let (peer, _) = peer_of(&broker, ("peer", &[])).await;
    let transport = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a transport");
    let server =
        Server::new(Arc::new(transport.clone()), &ServerOptions::default()).expect("a server");
    let report: ReportListener = {
        let told = Arc::clone(&told);

        Arc::new(move |report: &PartReport<'_>| {
            locked(&told).push((report.line.to_owned(), report.part.to_owned()));
        })
    };

    attach_reporter(&server, &report);
    transport.start().await.expect("started");
    // * a message that is no parcel
    publish_to(&peer, (["bead", "i", "ada"], vec![0xB1])).await;
    until(|| !locked(&told).is_empty(), "its report").await;
    server.dispose().await.expect("disposed");
    participant.stop().await;

    assert_eq!(
        *locked(&told),
        [(
            "no connection: a message to the inbox of ada is no parcel: 1 byte, under a parcel's 28"
                .to_owned(),
            "server".to_owned()
        )]
    );
}

// spec 15.21
#[tokio::test]
async fn hears_through_its_servers_transport_disposed_first_the_reconnection_a_brokers_participants_stop_ends()
 {
    let told: Arc<Mutex<Vec<String>>> = Arc::default();
    let broker = broker();
    let adapter = adapter_of(&broker, "ada");
    let participant = participant_of(
        &adapter,
        &BrokerParticipantOptions {
            reconnect: Some(TransportClientReconnectOptions {
                delay: Some(TransportClientReconnectDelay::Resolver(Arc::new(
                    |_previous, _attempt| Duration::from_secs(60),
                ))),
                ..TransportClientReconnectOptions::default()
            }),
            ..BrokerParticipantOptions::default()
        },
    );
    let transport = participant
        .server(&BrokerTransportServerOptions::new(["interop"]))
        .expect("a transport");
    let server =
        Server::new(Arc::new(transport.clone()), &ServerOptions::default()).expect("a server");
    let report: ReportListener = {
        let told = Arc::clone(&told);

        Arc::new(move |report: &PartReport<'_>| {
            locked(&told).push(report.line.to_owned());
        })
    };

    attach_reporter(&server, &report);
    transport.start().await.expect("started");
    // * its link lost, each attempt refused until its stop
    adapter.lose();
    adapter
        .start(BrokerStart::default())
        .await
        .expect("started");
    super::settle().await;
    server.dispose().await.expect("disposed");
    assert!(locked(&told).is_empty(), "nothing told before its stop");
    participant.dispose().await;

    assert_eq!(
        *locked(&told),
        [
            "no connection: the link of ada went down, and its reconnection ended: the reconnection was cancelled"
        ]
    );
}
