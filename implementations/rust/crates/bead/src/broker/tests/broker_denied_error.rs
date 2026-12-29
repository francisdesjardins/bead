//! What a participant does with a name its broker refused by its own word (spec 15.21).

use core::sync::atomic::{AtomicUsize, Ordering};
use core::time::Duration;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use super::{
    Calling, Heard, PATIENCE, adapter_of, broker, locked, participant_of, peer_of, publish_to,
    until,
};
use crate::broker::adapter::{BrokerAdapter, BrokerError, BrokerPublished};
use crate::broker::memory::{MemoryBroker, MemoryBrokerAdapter};
use crate::broker::parcel::{Parcel, kinds, write_parcel};
use crate::broker::participant::{BrokerParticipant, BrokerParticipantOptions, ParticipantState};
use crate::broker::transport_client::{
    BrokerTransportClientConnectOptions, BrokerTransportClientOptions,
};
use crate::broker::transport_server::{BrokerTransportServer, BrokerTransportServerOptions};
use crate::debug::participant::ParticipantDebugEvent;
use crate::failures::errors::TransportError;
use crate::router::types::{ConnectionHandle, RouterError};
use crate::runtime::clock::SharedClock;
use crate::runtime::duration::NEVER;
use crate::testing::SteppingClock;
use crate::transport::{
    ClientTransport, RouterClientTransport, ServerListener, ServerTransport,
    TransportClientDisconnectOptions, TransportClientReconnectDelay,
    TransportClientReconnectOptions,
};

const REFUSED: &str = "its broker refused the subscription to bead/s/admin: 0x87";

const NOT_SERVED: &str =
    "the name admin is not served: its broker refused the subscription to bead/s/admin: 0x87";

// longer than a loss takes to be heard, so that what follows it is judged before the next link
const RECONNECTION_DELAY: Duration = Duration::from_millis(500);

// what a link lost too soon waits at the least before the next
const SOONEST: Duration = Duration::from_secs(1);

fn refusal() -> BrokerError {
    BrokerError::denied(REFUSED)
}

struct Reporting(Mutex<Vec<String>>);

impl ServerListener for Reporting {
    fn on_error(&self, error: &RouterError, _connection_handle: Option<&ConnectionHandle>) {
        locked(&self.0).push(error.to_string());
    }
}

fn reported_of(server: &BrokerTransportServer) -> Arc<Reporting> {
    let reported = Arc::new(Reporting(Mutex::default()));

    server.listen(Arc::<Reporting>::clone(&reported));
    reported
}

// a server's participant over the in-memory broker, each subscription of a name its test's to
// answer
struct Scripted {
    broker: MemoryBroker,
    calling: Arc<Calling>,
    participant: BrokerParticipant,
    told: Arc<Mutex<Vec<String>>>,
    read: Mutex<usize>,
}

impl Scripted {
    fn of() -> Self {
        Self::on(None)
    }

    fn on(clock: Option<SharedClock>) -> Self {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_names: true,
            ..Calling::of(adapter_of(&broker, "server"))
        });
        let participant = BrokerParticipant::new(
            Arc::<Calling>::clone(&calling),
            &BrokerParticipantOptions {
                clock,
                reconnect: Some(TransportClientReconnectOptions {
                    delay: Some(TransportClientReconnectDelay::Fixed(RECONNECTION_DELAY)),
                    ..TransportClientReconnectOptions::default()
                }),
                ..BrokerParticipantOptions::default()
            },
        )
        .expect("a participant");
        let told: Arc<Mutex<Vec<String>>> = Arc::default();
        let hearing = Arc::clone(&told);

        participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
            match event.event {
                "link" => {
                    locked(&hearing).push(format!("link {}", event.state.unwrap_or_default()));
                }
                "report" => locked(&hearing).push(format!(
                    "report {}",
                    event.report.as_deref().unwrap_or_default()
                )),
                _ => {}
            }
        }));

        Self {
            broker,
            calling,
            participant,
            told,
            read: Mutex::new(0),
        }
    }

    fn server(&self, names: &[&str]) -> BrokerTransportServer {
        self.participant
            .server(&BrokerTransportServerOptions::new(names.iter().copied()))
            .expect("a server")
    }

    // its names unanswered
    fn count(&self) -> usize {
        self.calling.naming()
    }

    // each of `names` asked, those alone since it was last read
    async fn asked(&self, names: &[&str]) {
        assert_eq!(self.taken(names.len()).await, names, "asked");
    }

    // the names asked since it was last read, once at least `count` are
    async fn taken(&self, count: usize) -> Vec<String> {
        until(|| self.count() >= count, "each name asked").await;

        let every = locked(&self.calling.name_subscriptions).clone();
        let from = core::mem::replace(&mut *locked(&self.read), every.len());

        every
            .get(from..)
            .unwrap_or_default()
            .iter()
            .map(|(name, _)| name.clone())
            .collect()
    }

    // grants or refuses each of `names`, once those alone are asked
    async fn answers(&self, names: &[&str], refusal: Option<BrokerError>) {
        self.asked(names).await;

        for name in names {
            match &refusal {
                Some(refusal) if *name == "admin" => {
                    assert!(self.calling.refuse_name(refusal.clone()), "refused");
                }
                _ => assert!(self.calling.grant_name(), "granted"),
            }
        }
    }

    fn names(&self) -> Vec<String> {
        self.participant.names().into_iter().collect()
    }
}

// a participant over the in-memory broker on a test clock, each wait its reconnection took kept
struct Flapping {
    calling: Arc<Calling>,
    clock: Arc<SteppingClock>,
    participant: BrokerParticipant,
    waits: Arc<Mutex<Vec<(u64, u32)>>>,
    reported: Arc<Mutex<Vec<String>>>,
    ups: Arc<AtomicUsize>,
    seen: AtomicUsize,
    passed: AtomicUsize,
}

impl Flapping {
    async fn started(delay: TransportClientReconnectDelay, maximum_attempts: Option<u32>) -> Self {
        let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
        let calling = Arc::new(Calling::of(adapter_of(&broker(), "server")));
        let waits: Arc<Mutex<Vec<(u64, u32)>>> = Arc::default();
        let tapping = Arc::clone(&waits);
        let participant = BrokerParticipant::new(
            Arc::<Calling>::clone(&calling),
            &BrokerParticipantOptions {
                clock: Some(Arc::<SteppingClock>::clone(&clock)),
                heartbeat: Some(NEVER),
                reconnect: Some(TransportClientReconnectOptions {
                    delay: Some(delay),
                    maximum_attempts,
                    tap: Some(Arc::new(move |delay, attempt| {
                        let waited = u64::try_from(delay.as_millis()).unwrap_or(u64::MAX);

                        locked(&tapping).push((waited, attempt));
                    })),
                    ..TransportClientReconnectOptions::default()
                }),
                ..BrokerParticipantOptions::default()
            },
        )
        .expect("a participant");
        let reported: Arc<Mutex<Vec<String>>> = Arc::default();
        let hearing = Arc::clone(&reported);
        let ups = Arc::new(AtomicUsize::new(0));
        let counting = Arc::clone(&ups);

        participant.on_error(Arc::new(move |error: &RouterError| {
            locked(&hearing).push(error.to_string());
        }));
        participant.on_debug(Arc::new(move |event: &ParticipantDebugEvent| {
            if event.event == "link" && event.state == Some("up") {
                counting.fetch_add(1, Ordering::SeqCst);
            }
        }));
        participant.start().await.expect("linked");

        Self {
            calling,
            clock,
            participant,
            waits,
            reported,
            ups,
            seen: AtomicUsize::new(1),
            passed: AtomicUsize::new(0),
        }
    }

    fn lose(&self) {
        self.calling.inner.lose();
    }

    fn waited(&self) -> usize {
        locked(&self.waits).len()
    }

    // lets pass the next wait its reconnection takes, of `delay` milliseconds, never one sooner
    async fn passes(&self, delay: u64) {
        let count = self.passed.fetch_add(1, Ordering::SeqCst).saturating_add(1);

        until(|| self.waited() >= count, "its wait").await;
        self.clock
            .advance(Duration::from_millis(delay.saturating_sub(1)))
            .await;
        assert!(!self.participant.is_linked(), "within its wait");
        self.clock.advance(Duration::from_millis(1)).await;
    }

    // settles once another link than those it told already is up
    async fn linked(&self, what: &str) {
        until(
            || self.ups.load(Ordering::SeqCst) > self.seen.load(Ordering::SeqCst),
            what,
        )
        .await;
        self.seen
            .store(self.ups.load(Ordering::SeqCst), Ordering::SeqCst);
    }

    // loses its link, which comes back once `delay` milliseconds were waited, never one sooner
    async fn links_after(&self, delay: u64) {
        let count = self.waited();

        self.lose();
        until(|| self.waited() > count, "its wait").await;
        self.clock
            .advance(Duration::from_millis(delay.saturating_sub(1)))
            .await;
        assert!(!self.participant.is_linked(), "within its wait");
        self.clock.advance(Duration::from_millis(1)).await;
        self.linked("after its wait").await;
    }
}

// spec 15.21
#[tokio::test]
async fn asks_after_its_link_tells_up_the_names_of_each_start_that_links_its_participant_whichever_server_was_built_first_a_refusal_failing_its_own_start_alone()
 {
    for is_refused_first in [false, true] {
        let scripted = Scripted::of();
        let names = if is_refused_first {
            ["admin", "interop"]
        } else {
            ["interop", "admin"]
        };
        let built = names.map(|name| scripted.server(&[name]));
        let [permitted, refused] = if is_refused_first { [1, 0] } else { [0, 1] };
        let started = crate::testing::spawn(built[permitted].start());
        let failing = crate::testing::spawn(built[refused].start());
        let asked = scripted.taken(2).await;

        assert!(scripted.participant.is_linked(), "once up is told");
        assert_eq!(*locked(&scripted.told), ["link up"], "once up is told");

        for name in asked {
            if name == "admin" {
                assert!(scripted.calling.refuse_name(refusal()), "refused");
            } else {
                assert!(scripted.calling.grant_name(), "granted");
            }
        }

        assert_eq!(
            failing
                .await
                .expect("joined")
                .expect_err("its own start fails")
                .to_string(),
            REFUSED
        );
        started.await.expect("joined").expect("started");

        let echo = scripted.server(&["echo"]);
        let next = crate::testing::spawn(echo.start());

        scripted.answers(&["echo"], None).await;
        next.await.expect("joined").expect("started");
        assert!(scripted.participant.is_linked(), "its link kept");
        assert_eq!(scripted.names(), ["echo", "interop"], "the others served");
        assert_eq!(*locked(&scripted.told), ["link up"], "nothing else told");
        scripted.participant.dispose().await;
    }
}

// spec 15.21
#[tokio::test]
async fn settles_a_start_that_links_its_participant_through_a_loss_heard_as_its_names_are_asked_asks_them_before_its_next_up_and_reports_one_refused_there()
 {
    let scripted = Scripted::of();
    let server = scripted.server(&["interop", "admin"]);
    let reported = reported_of(&server);
    let starting = crate::testing::spawn(server.start());

    scripted.asked(&["interop", "admin"]).await;
    scripted.calling.inner.lose();
    locked(&scripted.calling.names).clear();
    starting.await.expect("joined").expect("started");
    scripted
        .answers(&["interop", "admin"], Some(refusal()))
        .await;
    until(
        || scripted.participant.is_linked() && locked(&scripted.told).len() == 4,
        "linked anew",
    )
    .await;
    assert_eq!(scripted.names(), ["interop"], "the other served");
    assert_eq!(*locked(&reported.0), [NOT_SERVED], "reported once");
    assert_eq!(
        *locked(&scripted.told),
        [
            "link up".to_owned(),
            "link down".to_owned(),
            format!("report {NOT_SERVED}"),
            "link up".to_owned()
        ],
        "asked before its next up"
    );
    scripted.participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn fails_a_start_whose_name_its_broker_refused_before_its_link_was_lost_told_in_one_turn_or_apart_and_asks_that_name_at_no_later_link()
 {
    for is_apart in [false, true] {
        for is_refused_first in [false, true] {
            let what = format!("apart: {is_apart}, asked first: {is_refused_first}");
            let scripted = Scripted::of();
            let permitted = scripted.server(&["interop"]);
            let refused = scripted.server(&["admin"]);
            let reported = [reported_of(&permitted), reported_of(&refused)];

            scripted.participant.start().await.expect("linked");

            let (first, second) = if is_refused_first {
                (&refused, &permitted)
            } else {
                (&permitted, &refused)
            };
            let first = crate::testing::spawn(first.start());

            until(|| scripted.count() == 1, "the first asked").await;

            let second = crate::testing::spawn(second.start());

            until(|| scripted.count() == 2, "each name asked").await;
            scripted.taken(2).await;

            let (failing, started) = if is_refused_first {
                (first, second)
            } else {
                (second, first)
            };
            let mut asked = core::mem::take(&mut *locked(&scripted.calling.names));
            let admin = asked.remove(usize::from(!is_refused_first));

            if is_apart {
                admin.send(Err(refusal())).ok();
                until(|| failing.is_finished(), "its start failed").await;
                scripted.calling.inner.lose();
            } else {
                let calling = Arc::clone(&scripted.calling);

                scripted
                    .participant
                    .run(move |_state: &mut ParticipantState| {
                        admin.send(Err(refusal())).ok();
                        calling.inner.lose();
                    })
                    .await
                    .ok();
            }

            assert_eq!(
                failing
                    .await
                    .expect("joined")
                    .expect_err("its own start fails")
                    .to_string(),
                REFUSED,
                "{what}"
            );
            started.await.expect("joined").expect("started");
            drop(asked);
            scripted.answers(&["interop"], None).await;
            until(|| scripted.participant.is_linked(), "linked anew").await;
            assert_eq!(scripted.names(), ["interop"], "{what}");

            for reported in reported {
                assert!(locked(&reported.0).is_empty(), "{what}");
            }

            scripted.participant.dispose().await;
        }
    }
}

// spec 15.21
#[tokio::test]
async fn settles_a_start_whose_link_was_lost_before_its_broker_refused_its_name_that_late_refusal_telling_nothing()
 {
    let scripted = Scripted::of();
    let server = scripted.server(&["admin"]);
    let reported = reported_of(&server);
    let starting = crate::testing::spawn(server.start());

    scripted.asked(&["admin"]).await;

    let late = locked(&scripted.calling.names).remove(0);

    scripted.calling.inner.lose();
    starting.await.expect("joined").expect("started");
    late.send(Err(refusal())).ok();
    scripted.answers(&["admin"], None).await;
    until(|| scripted.participant.is_linked(), "linked anew").await;
    assert_eq!(scripted.names(), ["admin"], "served");
    assert!(locked(&reported.0).is_empty(), "nothing reported");
    scripted.participant.dispose().await;
}

fn refused_publication() -> BrokerError {
    BrokerError::denied("its broker refused a publication: 0x87")
}

// a participant whose OPENs' word is its test's to give, and its connect to `server`, its OPEN gone
async fn opening(
    timeout: Duration,
) -> (
    Arc<Calling>,
    BrokerParticipant,
    tokio::task::JoinHandle<Result<(), TransportError>>,
) {
    let calling = Arc::new(Calling {
        holds_kinds: vec![kinds::OPEN],
        ..Calling::of(adapter_of(&broker(), "ada"))
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&calling);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let client = participant
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");
    let mut options = BrokerTransportClientConnectOptions::new("interop");

    options.timeout = Some(timeout);

    let connecting = crate::testing::spawn(async move { client.connect(&options).await });

    until(|| !locked(&calling.parcels).is_empty(), "its OPEN").await;

    (calling, participant, connecting)
}

// spec 15.21, 15.24
#[tokio::test]
async fn fails_a_connect_by_its_brokers_word_on_its_open_given_before_its_link_was_lost_or_right_behind_it_and_by_that_loss_where_none_came()
 {
    const LOST: &str = "the link of ada went down as it connected";

    for (failure, word) in [
        (
            "its broker refused an OPEN: its broker refused a publication: 0x87",
            Err(refused_publication()),
        ),
        (
            "no participant serves the name: no-subscriber",
            Ok(BrokerPublished::NoSubscriber),
        ),
        (LOST, Ok(BrokerPublished::Taken)),
        (LOST, Err(BrokerError::failed("its link was lost"))),
    ] {
        // * what a loss fails is told behind it alone (spec 15.24)
        let is_before = !matches!(&word, Err(error) if !error.is_denied());

        for is_behind in [true, false].into_iter().take(1 + usize::from(is_before)) {
            let (calling, participant, connecting) = opening(PATIENCE).await;
            let said = locked(&calling.parcels).remove(0);
            let losing = calling.inner.clone();
            let word = word.clone();

            // * its word before its link's loss, in one turn, or a turn behind it
            if is_behind {
                losing.lose();
                participant
                    .run(|_state: &mut ParticipantState| {})
                    .await
                    .ok();
                assert!(said.send(word).is_ok(), "its word awaited");
            } else {
                participant
                    .run(move |_state: &mut ParticipantState| {
                        said.send(word).ok();
                        losing.lose();
                    })
                    .await
                    .ok();
            }

            assert_eq!(
                connecting
                    .await
                    .expect("joined")
                    .expect_err("it fails")
                    .to_string(),
                failure,
                "behind: {is_behind}"
            );
            participant.dispose().await;
        }
    }
}

// spec 15.21
#[tokio::test]
async fn fails_by_its_participants_stop_or_its_timeout_a_connect_whose_link_was_lost_before_its_opens_word_and_whose_word_never_comes()
 {
    for is_stopped in [true, false] {
        let (calling, participant, connecting) = opening(if is_stopped {
            PATIENCE
        } else {
            Duration::from_millis(500)
        })
        .await;

        calling.inner.lose();
        participant
            .run(|_state: &mut ParticipantState| {})
            .await
            .ok();

        if is_stopped {
            participant.stop().await;
        }

        assert_eq!(
            connecting
                .await
                .expect("joined")
                .expect_err("it fails")
                .to_string(),
            if is_stopped {
                "the participant ada stopped as it connected"
            } else {
                "timed out after 500ms"
            }
        );
        participant.dispose().await;
    }
}

// spec 15.21
#[tokio::test]
async fn reports_once_the_names_its_broker_refused_by_one_cause_its_adapter_gives_them() {
    let scripted = Scripted::of();
    let server = scripted.server(&["interop", "admin", "audit"]);
    let reported = reported_of(&server);
    let starting = crate::testing::spawn(server.start());
    let names = ["interop", "admin", "audit"];

    scripted.answers(&names, None).await;
    starting.await.expect("joined").expect("started");
    scripted.calling.inner.lose();
    scripted.asked(&names).await;

    let ending: Arc<dyn core::error::Error + Send + Sync> =
        Arc::new(std::io::Error::other("0x87 ended its link"));

    assert!(scripted.calling.grant_name(), "granted");

    for _ in 0..2 {
        let refused = BrokerError::denied_by(REFUSED, Arc::clone(&ending));

        assert!(scripted.calling.refuse_name(refused), "refused");
    }

    until(|| scripted.participant.is_linked(), "linked anew").await;
    assert_eq!(scripted.names(), ["interop"], "the others served by none");
    assert_eq!(*locked(&reported.0), [NOT_SERVED], "reported once");
    scripted.participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn reports_a_parcel_its_broker_refused_before_its_link_was_lost_told_in_one_turn() {
    let broker = broker();
    let calling = Arc::new(Calling {
        holds_kinds: vec![kinds::RESET],
        ..Calling::of(adapter_of(&broker, "ada"))
    });
    let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&calling);
    let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
        .expect("a participant");
    let reported = Arc::new(Mutex::new(Vec::new()));
    let told = Arc::clone(&reported);

    participant.on_error(Arc::new(move |error: &RouterError| {
        locked(&told).push(error.to_string());
    }));
    participant.start().await.expect("linked");

    let (peer, _heard) = peer_of(&broker, ("peer", &[])).await;
    let mut accept = Parcel::of(kinds::ACCEPT);

    accept.opener = 1;
    accept.acceptor = 2;
    accept.sequence = 1;
    accept.id = Some("peer".to_owned());
    accept.incarnation = Some(0);
    accept.bound = Some(65_536);
    publish_to(
        &peer,
        (
            ["bead", "i", "ada"],
            write_parcel(&accept).expect("an ACCEPT").to_vec(),
        ),
    )
    .await;
    until(|| !locked(&calling.parcels).is_empty(), "its RESET").await;

    let said = locked(&calling.parcels).remove(0);
    let losing = calling.inner.clone();

    participant
        .run(move |_state: &mut ParticipantState| {
            said.send(Err(refused_publication())).ok();
            losing.lose();
        })
        .await
        .ok();
    until(|| !locked(&reported).is_empty(), "its report").await;
    assert_eq!(
        *locked(&reported),
        ["its broker refused a RESET: its broker refused a publication: 0x87"]
    );
    participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn reports_no_parcel_its_broker_refuses_once_its_participants_stop_settled_started_again_or_not()
 {
    for is_started_again in [false, true] {
        let broker = broker();
        let calling = Arc::new(Calling {
            holds_kinds: vec![kinds::RESET],
            ..Calling::of(adapter_of(&broker, "ada"))
        });
        let adapter: Arc<dyn BrokerAdapter> = Arc::<Calling>::clone(&calling);
        let participant = BrokerParticipant::new(adapter, &BrokerParticipantOptions::default())
            .expect("a participant");
        let reported = Arc::new(Mutex::new(Vec::new()));
        let told = Arc::clone(&reported);

        participant.on_error(Arc::new(move |error: &RouterError| {
            locked(&told).push(error.to_string());
        }));
        participant.start().await.expect("linked");

        let (peer, _heard) = peer_of(&broker, ("peer", &[])).await;
        let mut accept = Parcel::of(kinds::ACCEPT);

        accept.opener = 1;
        accept.acceptor = 2;
        accept.sequence = 1;
        accept.id = Some("peer".to_owned());
        accept.incarnation = Some(0);
        accept.bound = Some(65_536);
        // an ACCEPT of no connection it holds, which it answers by a RESET its adapter holds
        let accept = write_parcel(&accept).expect("an ACCEPT").to_vec();

        publish_to(&peer, (["bead", "i", "ada"], accept.clone())).await;
        until(|| !locked(&calling.parcels).is_empty(), "its RESET").await;

        let said = locked(&calling.parcels).remove(0);

        participant.stop().await;

        if is_started_again {
            participant.start().await.expect("linked again");
        }

        said.send(Err(refused_publication())).ok();

        if !is_started_again {
            participant.start().await.expect("linked again");
        }

        // * one it refuses on the link that runs is reported behind it, and that one alone
        publish_to(&peer, (["bead", "i", "ada"], accept)).await;
        until(|| !locked(&calling.parcels).is_empty(), "its next RESET").await;
        locked(&calling.parcels)
            .remove(0)
            .send(Err(BrokerError::denied("the next one: 0x97")))
            .ok();
        until(|| !locked(&reported).is_empty(), "its refusal").await;
        assert_eq!(
            *locked(&reported),
            ["its broker refused a RESET: the next one: 0x97"],
            "started again {is_started_again}"
        );
        participant.dispose().await;
    }
}

// spec 15.21
#[tokio::test]
async fn asks_again_at_its_next_link_a_name_its_broker_refused_a_started_server_though_that_refusal_ended_its_link_and_serves_it_once_granted()
 {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let scripted = Scripted::on(Some(Arc::<SteppingClock>::clone(&clock)));
    let server = scripted.server(&["interop", "admin"]);
    let reported = reported_of(&server);
    let starting = crate::testing::spawn(server.start());

    scripted.answers(&["interop", "admin"], None).await;
    starting.await.expect("joined").expect("started");
    scripted.calling.inner.lose();
    scripted
        .answers(&["interop", "admin"], Some(refusal()))
        .await;
    until(|| scripted.participant.is_linked(), "linked without it").await;
    scripted.calling.inner.lose();
    until(
        || clock.dues().contains(&SOONEST),
        "its reconnection waiting",
    )
    .await;
    clock.advance(SOONEST).await;
    scripted.answers(&["interop", "admin"], None).await;
    until(|| scripted.participant.is_linked(), "linked with it").await;
    assert_eq!(scripted.names(), ["admin", "interop"], "each served");
    assert_eq!(*locked(&reported.0), [NOT_SERVED], "reported once");
    assert_eq!(
        *locked(&scripted.told),
        [
            "link up".to_owned(),
            "link down".to_owned(),
            format!("report {NOT_SERVED}"),
            "link up".to_owned(),
            "link down".to_owned(),
            "link up".to_owned()
        ],
        "each link"
    );
    scripted.participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn waits_before_it_links_again_after_a_link_its_reconnection_brought_was_lost_within_a_second_of_its_up_a_second_or_its_fixed_delay_where_longer_and_begins_its_attempts_and_their_delays_anew()
 {
    for (delay, due) in [
        (TransportClientReconnectDelay::Fixed(Duration::ZERO), 1_000),
        (
            TransportClientReconnectDelay::Fixed(Duration::from_secs(5)),
            5_000,
        ),
        (
            TransportClientReconnectDelay::Resolver(Arc::new(|_previous, _attempt| Duration::ZERO)),
            1_000,
        ),
    ] {
        let flapping = Flapping::started(delay, Some(1)).await;

        flapping.lose();
        flapping.linked("at once after its first link").await;

        // * more often than its attempts
        for _ in 0..3 {
            flapping.clock.advance(Duration::from_millis(999)).await;
            flapping.links_after(due).await;
        }

        assert_eq!(*locked(&flapping.waits), [(due, 0); 3]);
        assert!(locked(&flapping.reported).is_empty(), "nothing reported");
        flapping.participant.dispose().await;
    }

    // * its resolver not asked, then heard from its first attempt, with no delay before it
    let doubling = |previous: Option<Duration>, _attempt| {
        previous.map_or(Duration::from_secs(1), |last| last.saturating_mul(2))
    };
    let flapping = Flapping::started(
        TransportClientReconnectDelay::Resolver(Arc::new(doubling)),
        Some(3),
    )
    .await;
    let refusing = &flapping.calling.refusing_starts;

    refusing.store(true, Ordering::SeqCst);
    flapping.lose();
    flapping.passes(1_000).await;
    until(|| flapping.waited() == 2, "its second wait").await;
    refusing.store(false, Ordering::SeqCst);
    flapping.passes(2_000).await;
    flapping.linked("by its last attempt").await;
    refusing.store(true, Ordering::SeqCst);
    flapping.lose();

    for wait in [1_000, 1_000, 2_000] {
        flapping.passes(wait).await;
    }

    until(
        || !locked(&flapping.reported).is_empty(),
        "its attempts ran out",
    )
    .await;
    assert_eq!(
        *locked(&flapping.reported),
        ["the link of server went down, and 3 attempts did not bring it back"]
    );
    assert_eq!(
        *locked(&flapping.waits),
        [(1_000, 1), (2_000, 2), (1_000, 0), (1_000, 1), (2_000, 2)]
    );
    flapping.participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn links_again_at_once_after_a_link_that_lasted_a_second_however_long_the_delay_waited_before_it()
 {
    let flapping = Flapping::started(
        TransportClientReconnectDelay::Fixed(Duration::from_mins(10)),
        None,
    )
    .await;

    flapping
        .calling
        .refusing_starts
        .store(true, Ordering::SeqCst);
    flapping.lose();
    until(|| flapping.waited() == 1, "its wait after a failed attempt").await;
    flapping
        .calling
        .refusing_starts
        .store(false, Ordering::SeqCst);
    flapping.passes(600_000).await;
    flapping.linked("by its second attempt").await;

    for lasted in [1_000, 540_000] {
        flapping.clock.advance(Duration::from_millis(lasted)).await;
        flapping.lose();
        flapping.linked("at once").await;
    }

    assert_eq!(*locked(&flapping.waits), [(600_000, 1)], "no other wait");
    flapping.participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn asks_its_delay_function_for_no_attempt_that_brought_a_link_lost_at_once_or_a_day_later_whatever_its_maximum_attempts()
 {
    // * a table of the waits its attempts can ask for, three where nothing bounds them
    for maximum_attempts in [Some(1), Some(4), None] {
        let longest: u32 = maximum_attempts.map_or(3, |maximum| maximum - 1);
        let asked: Arc<Mutex<Vec<u32>>> = Arc::default();
        let asking = Arc::clone(&asked);
        let flapping = Flapping::started(
            TransportClientReconnectDelay::Resolver(Arc::new(move |_previous, attempt| {
                locked(&asking).push(attempt);

                if attempt <= longest {
                    RECONNECTION_DELAY
                } else {
                    NEVER
                }
            })),
            maximum_attempts,
        )
        .await;
        let refusing = &flapping.calling.refusing_starts;

        for (lasted, due) in [(0, None), (300, Some(1_000)), (86_400_000, None)] {
            flapping.clock.advance(Duration::from_millis(lasted)).await;
            refusing.store(longest > 0, Ordering::SeqCst);
            flapping.lose();

            if let Some(due) = due {
                flapping.passes(due).await;
            }

            for wait in 1..=longest {
                let passed = flapping.passed.load(Ordering::SeqCst);

                until(|| flapping.waited() > passed, "its wait").await;
                refusing.store(wait < longest, Ordering::SeqCst);
                flapping.passes(500).await;
            }

            flapping.linked("by its last attempt").await;
        }

        let attempts: Vec<u32> = (0..3).flat_map(|_| 1..=longest).collect();

        assert_eq!(*locked(&asked), attempts, "{maximum_attempts:?}");
        assert!(locked(&flapping.reported).is_empty(), "nothing reported");
        flapping.participant.dispose().await;
    }
}

// spec 15.21
#[tokio::test]
async fn counts_no_attempt_whose_link_was_lost_before_its_up_waiting_as_behind_one_lost_at_once_and_counts_one_whose_inbox_its_broker_refused()
 {
    let flapping = Flapping::started(
        TransportClientReconnectDelay::Fixed(Duration::ZERO),
        Some(2),
    )
    .await;

    *locked(&flapping.calling.cuts_inbox) = vec![BrokerError::failed("its link was lost"); 3];
    flapping.lose();

    for _ in 0..3 {
        flapping.passes(1_000).await;
    }

    flapping.linked("once its broker keeps it").await;
    flapping.clock.advance(SOONEST).await;
    *locked(&flapping.calling.cuts_inbox) = vec![refusal(), refusal()];
    flapping.lose();
    until(
        || !locked(&flapping.reported).is_empty(),
        "its attempts ran out",
    )
    .await;
    assert_eq!(
        *locked(&flapping.reported),
        ["the link of server went down, and 2 attempts did not bring it back"]
    );
    assert_eq!(
        *locked(&flapping.waits),
        [(1_000, 0), (1_000, 0), (1_000, 0), (0, 1)]
    );
    flapping.participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn serves_at_its_next_link_the_name_of_a_start_under_way_as_its_broker_refused_another_server_its_name_and_ended_the_link()
 {
    let scripted = Scripted::of();
    let permitted = scripted.server(&["interop"]);
    let refused = scripted.server(&["admin"]);

    scripted.participant.start().await.expect("linked");

    let started = crate::testing::spawn(permitted.start());

    until(|| scripted.count() == 1, "the first asked").await;

    let failing = crate::testing::spawn(refused.start());

    scripted.asked(&["interop", "admin"]).await;

    let interop = locked(&scripted.calling.names).remove(0);

    assert!(scripted.calling.refuse_name(refusal()), "refused");
    assert_eq!(
        failing
            .await
            .expect("joined")
            .expect_err("its own start alone fails")
            .to_string(),
        REFUSED
    );
    scripted.calling.inner.lose();
    started.await.expect("joined").expect("started");
    drop(interop);
    scripted.answers(&["interop"], None).await;
    until(
        || scripted.names() == ["interop"] && scripted.participant.is_linked(),
        "served at its next link",
    )
    .await;
    assert_eq!(
        (scripted.count(), scripted.participant.is_linked()),
        (0, true),
        "its link kept"
    );
    scripted.participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn reports_by_its_server_alone_and_traces_a_name_refused_as_its_group_returns_under_maximum_connections()
 {
    let scripted = Scripted::of();
    let server = scripted
        .participant
        .server(&BrokerTransportServerOptions {
            is_in_group: Some(true),
            maximum_connections: Some(1),
            ..BrokerTransportServerOptions::new(["interop", "admin"])
        })
        .expect("a server");
    let reported = reported_of(&server);
    let by_participant: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&by_participant);
    let clients = participant_of(
        &adapter_of(&scripted.broker, "client"),
        &BrokerParticipantOptions::default(),
    );
    let starting = crate::testing::spawn(server.start());

    scripted
        .participant
        .on_error(Arc::new(move |error: &RouterError| {
            locked(&hearing).push(error.to_string());
        }));
    scripted.answers(&["interop", "admin"], None).await;
    starting.await.expect("joined").expect("started");

    let client = clients
        .client(&BrokerTransportClientOptions::default())
        .expect("a client");

    client
        .connect(&BrokerTransportClientConnectOptions::new("interop"))
        .await
        .expect("connected");
    until(
        || scripted.names().is_empty(),
        "its names let go as it is full",
    )
    .await;

    let from = locked(&scripted.told).len();

    client
        .disconnect(&TransportClientDisconnectOptions::default())
        .expect("disconnected")
        .await;
    scripted
        .answers(&["interop", "admin"], Some(refusal()))
        .await;
    until(
        || scripted.names().len() == 1 && locked(&reported.0).len() == 1,
        "its refusal reported",
    )
    .await;
    assert_eq!(*locked(&reported.0), [NOT_SERVED], "by its server");
    assert!(locked(&by_participant).is_empty(), "by it alone");
    assert_eq!(
        locked(&scripted.told)[from..],
        [format!("report {NOT_SERVED}")],
        "traced"
    );
    scripted.participant.dispose().await;
    clients.dispose().await;
}

// a peer that holds a connection its server's participant, stopped since, could not close
async fn unclosed(scripted: &Scripted) -> (BrokerTransportServer, MemoryBrokerAdapter, Arc<Heard>) {
    let server = scripted.server(&["interop"]);
    let starting = crate::testing::spawn(server.start());

    scripted.answers(&["interop"], None).await;
    starting.await.expect("joined").expect("started");

    let (peer, heard) = peer_of(&scripted.broker, ("peer", &[])).await;

    publish_to(
        &peer,
        (
            ["bead", "s", "interop"],
            write_parcel(&Parcel {
                opener: 1,
                sequence: 1,
                id: Some("peer".to_owned()),
                incarnation: Some(7),
                bound: Some(65_536),
                ..Parcel::of(kinds::OPEN)
            })
            .expect("written")
            .to_vec(),
        ),
    )
    .await;
    until(|| kinds_of(&heard).len() == 1, "its ACCEPT").await;
    scripted.calling.refuse_kind(kinds::CLOSE);
    scripted.participant.stop().await;
    locked(&scripted.calling.refuses_kinds).clear();

    (server, peer, heard)
}

fn kinds_of(heard: &Heard) -> Vec<u8> {
    heard.parcels().iter().map(|parcel| parcel.kind).collect()
}

// settles once `peer` heard what was published to it before this call: its own last, told in order
async fn heard_last((peer, heard): (&MemoryBrokerAdapter, &Heard)) {
    let lasts = || {
        locked(&heard.messages)
            .iter()
            .filter(|(_, payload, _)| payload.len() == 1)
            .count()
    };
    let count = lasts();

    publish_to(peer, (["bead", "i", "peer"], vec![0])).await;
    until(|| lasts() > count, "its last").await;
}

// spec 15.21
#[tokio::test]
async fn resets_each_peer_its_last_stop_could_not_close_once_the_name_it_had_opened_to_is_held_its_server_started_again_or_built_again()
 {
    for is_built_again in [false, true] {
        let scripted = Scripted::of();
        let (server, peer, heard) = unclosed(&scripted).await;
        let server = if is_built_again {
            server.dispose().await.expect("disposed");
            drop(server);
            scripted.server(&["interop"])
        } else {
            server.stop().await.expect("stopped");
            server
        };
        let next = crate::testing::spawn(server.start());

        until(
            || scripted.participant.is_linked() && scripted.count() == 1,
            "linked, its name asked",
        )
        .await;
        heard_last((&peer, &heard)).await;
        assert_eq!(
            kinds_of(&heard),
            [kinds::ACCEPT],
            "built again: {is_built_again}, no RESET before its name is held"
        );
        scripted.answers(&["interop"], None).await;
        next.await.expect("joined").expect("started");
        until(|| kinds_of(&heard).len() == 2, "its RESET").await;
        assert_eq!(kinds_of(&heard), [kinds::ACCEPT, kinds::RESET]);
        scripted.participant.dispose().await;
    }
}

// spec 15.21
#[tokio::test]
async fn keeps_for_its_next_link_each_reset_its_broker_did_not_take_as_it_stopped_again_sent_once_there()
 {
    let scripted = Scripted::of();
    let (server, peer, heard) = unclosed(&scripted).await;

    server.stop().await.expect("stopped");

    let next = crate::testing::spawn(server.start());

    until(
        || scripted.participant.is_linked() && scripted.count() == 1,
        "linked, its name asked",
    )
    .await;
    scripted.calling.refuse_kind(kinds::RESET);
    scripted.participant.stop().await;
    locked(&scripted.calling.refuses_kinds).clear();
    next.await.expect("joined").expect("started");
    heard_last((&peer, &heard)).await;
    assert_eq!(kinds_of(&heard), [kinds::ACCEPT], "none taken at that stop");
    server.stop().await.expect("stopped");

    for what in ["its next link", "the link after"] {
        scripted.participant.start().await.expect("linked");
        heard_last((&peer, &heard)).await;
        assert_eq!(kinds_of(&heard), [kinds::ACCEPT, kinds::RESET], "{what}");
        scripted.participant.stop().await;
    }

    scripted.participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn resets_each_peer_its_last_stop_could_not_close_as_its_link_tells_up_whatever_another_server_that_starts_awaits()
 {
    let scripted = Scripted::of();
    let (_server, _peer, heard) = unclosed(&scripted).await;
    let slow = scripted.server(&["slow"]);
    let other = crate::testing::spawn(slow.start());

    scripted.answers(&["interop"], None).await;
    until(
        || scripted.count() == 1 && kinds_of(&heard).len() == 2,
        "its RESET, the other name unanswered",
    )
    .await;
    assert_eq!(kinds_of(&heard), [kinds::ACCEPT, kinds::RESET]);
    scripted.answers(&["slow"], None).await;
    other.await.expect("joined").expect("started");
    scripted.participant.dispose().await;
}

// spec 15.21
#[tokio::test]
async fn resets_each_peer_its_last_stop_could_not_close_before_its_link_ends_stopped_or_disposed_as_their_server_starts()
 {
    for is_disposed in [false, true] {
        let scripted = Scripted::of();
        let (server, _peer, heard) = unclosed(&scripted).await;

        server.stop().await.expect("stopped");

        let next = crate::testing::spawn(server.start());

        until(
            || scripted.participant.is_linked() && scripted.count() == 1,
            "linked, its name asked",
        )
        .await;

        if is_disposed {
            scripted.participant.dispose().await;
        } else {
            scripted.participant.stop().await;
        }

        next.await.expect("joined").expect("started");
        until(|| kinds_of(&heard).len() == 2, "its RESET").await;
        assert_eq!(
            kinds_of(&heard),
            [kinds::ACCEPT, kinds::RESET],
            "disposed: {is_disposed}"
        );
    }
}
