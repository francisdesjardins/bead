//! The core's in-memory broker (spec 15.24): every capability, each message handed on once, later,
//! in its publisher's order; and, as a test asks, copied, held, dropped, handed to another member,
//! its queues bounded and its links lost.

use core::time::Duration;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use super::locked;
use crate::broker::adapter::{
    BrokerAdapter, BrokerCapabilities, BrokerDown, BrokerError, BrokerListener, BrokerMessage,
    BrokerPublication, BrokerPublished, BrokerStart, BrokerSubscription,
};
use crate::broker::memory::{
    MemoryBroker, MemoryBrokerAdapter, MemoryBrokerAdapterOptions, MemoryBrokerFault,
    MemoryBrokerFaultOptions, MemoryBrokerOptions,
};
use crate::runtime::clock::SharedClock;
use crate::testing::SteppingClock;

const TOPIC: [&str; 3] = ["bead", "s", "interop"];

fn topic() -> Vec<String> {
    TOPIC.iter().map(|token| (*token).to_owned()).collect()
}

fn topic_of(tokens: [&str; 3]) -> Vec<String> {
    tokens.iter().map(|token| (*token).to_owned()).collect()
}

// a broker on a stepping clock, whose turns it settles on
fn broker_on(options: &MemoryBrokerOptions) -> (MemoryBroker, Arc<SteppingClock>) {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let mut options = options.clone();

    options.clock = Some(shared);

    (MemoryBroker::new(&options).expect("a broker"), clock)
}

type Heard = Arc<Mutex<Vec<String>>>;

// what an adapter hears, its acknowledgement given as it comes; and each down
struct Hearing {
    heard: Heard,
    downs: Arc<Mutex<Vec<bool>>>,
}

impl BrokerListener for Hearing {
    fn on_message(&self, message: &BrokerMessage) {
        let hexadecimal = crate::testing::hexadecimal::text_of(message.payload()).replace(' ', "");

        locked(&self.heard).push(format!(
            "{}{hexadecimal}",
            if message.is_retained() {
                "retained "
            } else {
                ""
            }
        ));
        message.settle();
    }

    fn on_down(&self, down: BrokerDown) {
        locked(&self.downs).push(down.is_taken_over);
    }
}

// an adapter of the broker, what reached it and its downs
fn heard_by(adapter: &MemoryBrokerAdapter) -> (Heard, Arc<Mutex<Vec<bool>>>) {
    let heard: Heard = Arc::default();
    let downs: Arc<Mutex<Vec<bool>>> = Arc::default();

    adapter.listen(Arc::new(Hearing {
        heard: Arc::clone(&heard),
        downs: Arc::clone(&downs),
    }));

    (heard, downs)
}

// a linked adapter of the broker and what reached it, its acknowledgement given as it comes
async fn linked_of((broker, id): (&MemoryBroker, &str)) -> (MemoryBrokerAdapter, Heard) {
    let adapter = broker
        .adapter(&MemoryBrokerAdapterOptions::new(id))
        .expect("an adapter");
    let (heard, _) = heard_by(&adapter);

    adapter
        .start(BrokerStart::default())
        .await
        .expect("started");

    (adapter, heard)
}

fn publication_of(payload: u8) -> BrokerPublication {
    BrokerPublication::new(TOPIC, Bytes::from(vec![payload]))
}

fn taken(heard: &Heard) -> Vec<String> {
    core::mem::take(&mut *locked(heard))
}

// spec 15.24
#[tokio::test]
async fn hands_each_message_on_once_in_a_later_turn_in_the_order_its_publisher_published_to_that_topic()
 {
    let (broker, clock) = broker_on(&MemoryBrokerOptions::default());
    let (publisher, _) = linked_of((&broker, "ada")).await;
    let (subscriber, heard) = linked_of((&broker, "bob")).await;

    subscriber
        .subscribe(&topic(), BrokerSubscription::default())
        .await
        .expect("subscribed");

    // * each published as it is called, none awaited before the next; never within the turn it
    // was published in
    let publishing = [1, 2, 3].map(|payload| publisher.publish(publication_of(payload)));

    assert!(locked(&heard).is_empty(), "nothing within the publish");

    for each in publishing {
        assert_eq!(
            each.await.expect("published"),
            BrokerPublished::Taken,
            "taken"
        );
    }

    clock.settle().await;
    assert_eq!(taken(&heard), ["01", "02", "03"], "each once, in order");
    assert_eq!(subscriber.unsettled(), 0, "each acknowledged");

    // what no subscription takes is refused so, and a topic is matched whole
    let mut other = publication_of(4);

    other.topic = topic_of(["bead", "s", "other"]);
    assert_eq!(
        publisher.publish(other).await.expect("published"),
        BrokerPublished::NoSubscriber,
        "no subscriber"
    );
    assert_eq!(
        publisher
            .publish(publication_of(5))
            .await
            .expect("published"),
        BrokerPublished::Taken,
        "taken"
    );
    clock.settle().await;
    assert_eq!(taken(&heard), ["05"], "the one taken");
}

// what a subscriber hears, each message with whether its unsubscription had settled as it came,
// read within the broker's turn that hands it on
struct Letting {
    heard: Heard,
    letting: Mutex<Option<crate::router::types::BoxFuture<Result<(), BrokerError>>>>,
}

impl BrokerListener for Letting {
    fn on_message(&self, message: &BrokerMessage) {
        let mut letting = locked(&self.letting);
        let is_settled = letting.as_mut().is_none_or(|future| {
            future
                .as_mut()
                .poll(&mut core::task::Context::from_waker(
                    core::task::Waker::noop(),
                ))
                .is_ready()
        });

        if is_settled {
            *letting = None;
        }

        drop(letting);

        let payload = message.payload().first().copied().unwrap_or_default();

        locked(&self.heard).push(format!(
            "{payload:02X} {}",
            if is_settled { "let go" } else { "held" }
        ));
        message.settle();
    }

    fn on_down(&self, _down: BrokerDown) {}
}

// spec 15.24
#[tokio::test]
async fn hands_on_what_it_queued_to_a_subscription_before_it_lets_it_go_then_routes_it_nothing() {
    let (broker, clock) = broker_on(&MemoryBrokerOptions::default());
    let (publisher, _) = linked_of((&broker, "ada")).await;
    let subscriber = broker
        .adapter(&MemoryBrokerAdapterOptions::new("bob"))
        .expect("an adapter");
    let listener = Arc::new(Letting {
        heard: Heard::default(),
        letting: Mutex::default(),
    });

    subscriber.listen(Arc::<Letting>::clone(&listener));
    subscriber
        .start(BrokerStart::default())
        .await
        .expect("started");
    subscriber
        .subscribe(&topic(), BrokerSubscription::default())
        .await
        .expect("subscribed");

    // * each queued before the unsubscription is made, none handed on yet: the unsubscription
    // settles once each was
    let publishing = [1, 2, 3].map(|payload| publisher.publish(publication_of(payload)));

    *locked(&listener.letting) = Some(subscriber.unsubscribe(&topic()));
    assert!(locked(&listener.heard).is_empty(), "nothing handed on yet");

    for each in publishing {
        assert_eq!(
            each.await.expect("published"),
            BrokerPublished::Taken,
            "taken"
        );
    }

    clock.settle().await;

    let letting = locked(&listener.letting).take();

    if let Some(letting) = letting {
        letting.await.expect("let go");
    }

    assert_eq!(
        taken(&listener.heard),
        ["01 held", "02 held", "03 held"],
        "each handed on before it settled"
    );

    // and from then on, it is routed nothing
    assert_eq!(
        publisher
            .publish(publication_of(4))
            .await
            .expect("published"),
        BrokerPublished::NoSubscriber,
        "no subscriber"
    );
    clock.settle().await;
    assert!(taken(&listener.heard).is_empty(), "nothing more");

    // * one let go with nothing queued settles as its turn runs
    subscriber
        .subscribe(&topic(), BrokerSubscription::default())
        .await
        .expect("subscribed");
    subscriber.unsubscribe(&topic()).await.expect("let go");
    assert!(taken(&listener.heard).is_empty(), "nothing handed on");
}

// what a publisher's application does as it hears "go" within the broker's turn: it says so, waits
// until its own publish made from another thread is queued, then publishes again, still within that
// turn
struct Reacting {
    adapter: Mutex<Option<MemoryBrokerAdapter>>,
    entered: Mutex<std::sync::mpsc::Sender<()>>,
    released: Mutex<std::sync::mpsc::Receiver<()>>,
}

impl BrokerListener for Reacting {
    fn on_message(&self, message: &BrokerMessage) {
        message.settle();

        if message.payload().as_ref() != [0x60] {
            return;
        }

        let adapter = locked(&self.adapter).clone().expect("its adapter");

        locked(&self.entered).send(()).expect("told it entered");
        locked(&self.released)
            .recv()
            .expect("released once the other publish is queued");
        drop(adapter.publish(publication_of(2)));
    }
}

// spec 15.24; decision 0045: one queue of turns, a publish made within the broker's turn at its
// tail, behind the one its publisher queued from another thread while that turn ran
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_publish_a_listener_makes_within_the_broker_s_turn_comes_behind_one_its_publisher_made_before_it()
 {
    let (broker, clock) = broker_on(&MemoryBrokerOptions::default());
    let (entered, entering) = std::sync::mpsc::channel();
    let (releasing, released) = std::sync::mpsc::channel();
    let publisher = broker
        .adapter(&MemoryBrokerAdapterOptions::new("ada"))
        .expect("an adapter");
    let inbox = topic_of(["bead", "i", "ada"]);

    publisher.listen(Arc::new(Reacting {
        adapter: Mutex::new(Some(publisher.clone())),
        entered: Mutex::new(entered),
        released: Mutex::new(released),
    }));
    publisher
        .start(BrokerStart::default())
        .await
        .expect("started");
    publisher
        .subscribe(&inbox, BrokerSubscription::default())
        .await
        .expect("subscribed");

    let (subscriber, heard) = linked_of((&broker, "bob")).await;
    let (other, _) = linked_of((&broker, "cid")).await;

    subscriber
        .subscribe(&topic(), BrokerSubscription::default())
        .await
        .expect("subscribed");

    // its "go" reaches the publisher's application within a turn of the broker's
    drop(other.publish(BrokerPublication::new(inbox, Bytes::from_static(&[0x60]))));
    entering
        .recv_timeout(Duration::from_secs(10))
        .expect("the publisher's application within the broker's turn");

    // * meanwhile, from this thread, the publisher publishes: queued while that turn runs
    drop(publisher.publish(publication_of(1)));
    releasing.send(()).expect("released");
    clock.settle().await;

    assert_eq!(
        taken(&heard),
        ["01", "02"],
        "in the order its publisher published, the one made within the turn behind"
    );
}

// spec 15.24
#[tokio::test]
async fn hands_a_group_message_to_one_member_in_turn_and_again_to_another_when_a_test_asks() {
    let (broker, clock) = broker_on(&MemoryBrokerOptions::default());
    let (publisher, _) = linked_of((&broker, "ada")).await;
    let (first, first_heard) = linked_of((&broker, "bob")).await;
    let (second, second_heard) = linked_of((&broker, "cid")).await;
    let (alone, alone_heard) = linked_of((&broker, "dee")).await;
    let group = BrokerSubscription {
        group: Some("interop".to_owned()),
        ..BrokerSubscription::default()
    };

    first
        .subscribe(&topic(), group.clone())
        .await
        .expect("subscribed");
    second
        .subscribe(&topic(), group.clone())
        .await
        .expect("subscribed");
    alone
        .subscribe(&topic(), BrokerSubscription::default())
        .await
        .expect("subscribed");

    for payload in [1, 2, 3, 4] {
        publisher
            .publish(publication_of(payload))
            .await
            .expect("published");
    }

    clock.settle().await;

    // * one member in turn; one held alone takes every one
    assert_eq!(*locked(&first_heard), ["01", "03"], "the first member's");
    assert_eq!(*locked(&second_heard), ["02", "04"], "the second member's");
    assert_eq!(*locked(&alone_heard), ["01", "02", "03", "04"], "every one");

    // again to another member, as a broker whose member's session ended unacknowledged does
    broker.fault(
        MemoryBrokerFault::Redeliver,
        &MemoryBrokerFaultOptions {
            topic: Some(topic()),
        },
    );
    publisher
        .publish(publication_of(5))
        .await
        .expect("published");
    clock.settle().await;
    assert_eq!(
        *locked(&first_heard),
        ["01", "03", "05"],
        "the first member's"
    );
    assert_eq!(
        *locked(&second_heard),
        ["02", "04", "05"],
        "the second member's"
    );
    assert_eq!(
        *locked(&alone_heard),
        ["01", "02", "03", "04", "05"],
        "every one"
    );

    // a group needs its adapter to offer one
    let mut options = MemoryBrokerAdapterOptions::new("plain");

    options.capabilities = Some(BrokerCapabilities::NONE);

    let plain = broker.adapter(&options).expect("an adapter");

    plain.start(BrokerStart::default()).await.expect("started");
    assert!(
        matches!(
            plain.subscribe(&topic(), group).await,
            Err(BrokerError::Refused(refused)) if refused.message() == "the adapter of plain offers no groups"
        ),
        "a group refused"
    );
}

// spec 15.24
#[tokio::test]
async fn copies_reorders_and_drops_a_message_as_a_test_asks_drops_past_a_subscriber_s_queue_bound_and_publishes_a_will_as_a_link_is_lost()
 {
    let (broker, clock) = broker_on(&MemoryBrokerOptions {
        maximum_queued_messages: Some(2),
        ..MemoryBrokerOptions::default()
    });
    let (publisher, _) = linked_of((&broker, "ada")).await;
    let (subscriber, heard) = linked_of((&broker, "bob")).await;

    subscriber
        .subscribe(&topic(), BrokerSubscription::default())
        .await
        .expect("subscribed");

    // copied, held behind the next, dropped: each fault befalls one message, in turn
    for fault in [
        MemoryBrokerFault::Copy,
        MemoryBrokerFault::Hold,
        MemoryBrokerFault::Drop,
    ] {
        broker.fault(fault, &MemoryBrokerFaultOptions::default());
    }

    for payload in [1, 2, 3, 4, 5] {
        let mut publication = publication_of(payload);

        publication.expires_after = Some(Duration::from_secs(60));
        publisher.publish(publication).await.expect("published");
        clock.settle().await;
    }

    assert_eq!(
        taken(&heard),
        ["01", "01", "04", "02", "05"],
        "copied, held behind the next, dropped"
    );

    // past a subscriber's queue bound, the one published is dropped
    let publishing = [6, 7, 8].map(|payload| publisher.publish(publication_of(payload)));

    for each in publishing {
        each.await.expect("published");
    }

    clock.settle().await;
    assert_eq!(taken(&heard), ["06", "07"], "the third dropped");

    // retained, as a test asks; and a message whose life passed before it was handed on, deleted
    publisher
        .publish_retained(publication_of(9))
        .await
        .expect("published");

    let mut short = publication_of(10);

    short.expires_after = Some(Duration::from_secs(1));

    let expiring = publisher.publish(short);

    clock.wall_by(2_000);
    expiring.await.expect("published");
    clock.settle().await;
    assert_eq!(
        taken(&heard),
        ["retained 09"],
        "retained, and the expired deleted"
    );

    // a will, published as a link is lost, never at a stop; its loss told
    let departure = topic_of(["bead", "d", "cid"]);
    let (lost, _) = linked_of((&broker, "cid-link")).await;
    let will = BrokerStart {
        will: Some(BrokerPublication::new(
            departure.clone(),
            Bytes::from_static(&[0x0A]),
        )),
        ..BrokerStart::default()
    };
    let leaving = broker
        .adapter(&MemoryBrokerAdapterOptions::new("cid"))
        .expect("an adapter");
    let (_, downs) = heard_by(&leaving);

    subscriber
        .subscribe(&departure, BrokerSubscription::default())
        .await
        .expect("subscribed");
    leaving.start(will.clone()).await.expect("started");
    leaving.stop().await;
    clock.settle().await;
    assert!(locked(&heard).is_empty(), "no will at a stop");

    leaving.start(will).await.expect("started");
    leaving.lose();
    clock.settle().await;
    assert_eq!(taken(&heard), ["0A"], "its will at its loss");
    assert_eq!(
        (locked(&downs).len(), leaving.is_linked()),
        (1, false),
        "its loss told"
    );
    assert!(lost.is_linked(), "another link kept");
}

// spec 15.24
#[tokio::test]
async fn takes_a_link_over_as_a_test_asks_as_a_second_link_of_its_id_would_its_subscriptions_dropped_its_will_published_its_down_told_taken_over()
 {
    let (broker, clock) = broker_on(&MemoryBrokerOptions::default());
    let (ada, heard) = linked_of((&broker, "ada")).await;
    let bob = broker
        .adapter(&MemoryBrokerAdapterOptions::new("bob"))
        .expect("an adapter");
    let departure = topic_of(["bead", "d", "bob"]);
    let inbox = topic_of(["bead", "i", "bob"]);
    let (_, downs) = heard_by(&bob);

    ada.subscribe(&departure, BrokerSubscription::default())
        .await
        .expect("subscribed");
    bob.start(BrokerStart {
        will: Some(BrokerPublication::new(
            departure.clone(),
            Bytes::from_static(&[0x0A]),
        )),
        ..BrokerStart::default()
    })
    .await
    .expect("started");
    bob.subscribe(&inbox, BrokerSubscription::default())
        .await
        .expect("subscribed");
    bob.take_over();
    clock.settle().await;

    assert!(!bob.is_linked(), "taken over");
    assert_eq!(*locked(&downs), [true], "its down told taken over");
    assert_eq!(taken(&heard), ["0A"], "its will published");

    // * no link of its id holds its inbox now
    assert_eq!(
        ada.publish(BrokerPublication::new(inbox, Bytes::from_static(&[1])))
            .await
            .expect("published"),
        BrokerPublished::NoSubscriber,
        "no subscriber"
    );

    // a loss tells its down otherwise, and a takeover of a link not up does nothing
    bob.start(BrokerStart::default()).await.expect("started");
    bob.lose();
    bob.take_over();
    clock.settle().await;
    assert_eq!(*locked(&downs), [true, false], "a loss told");
}

struct Throwing;

impl BrokerListener for Throwing {
    fn on_down(&self, _down: BrokerDown) {
        panic!("a listener that throws");
    }
}

// spec 15.24
#[tokio::test]
async fn tells_a_down_in_memory_to_each_listener_though_one_throws() {
    let (broker, clock) = broker_on(&MemoryBrokerOptions::default());
    let ada = broker
        .adapter(&MemoryBrokerAdapterOptions::new("ada"))
        .expect("an adapter");

    ada.listen(Arc::new(Throwing));

    let (_, downs) = heard_by(&ada);

    ada.start(BrokerStart::default()).await.expect("started");
    ada.lose();
    clock.settle().await;

    assert_eq!(*locked(&downs), [false], "told to the one behind it");
}

#[tokio::test]
async fn refuses_a_second_adapter_of_one_id_and_a_will_asked_of_an_adapter_that_takes_none() {
    let (broker, _clock) = broker_on(&MemoryBrokerOptions::default());
    let mut options = MemoryBrokerAdapterOptions::new("ada");

    options.capabilities = Some(BrokerCapabilities::NONE);

    let plain = broker.adapter(&options).expect("an adapter");

    assert_eq!(
        broker
            .adapter(&MemoryBrokerAdapterOptions::new("ada"))
            .expect_err("refused")
            .message(),
        "an adapter of this broker is ada already",
        "a second adapter of one id"
    );
    assert!(
        matches!(
            plain
                .start(BrokerStart {
                    will: Some(BrokerPublication::new(
                        ["bead", "d", "ada"],
                        Bytes::from_static(b"gone"),
                    )),
                    ..BrokerStart::default()
                })
                .await,
            Err(BrokerError::Refused(refused)) if refused.message() == "the adapter of ada takes no will"
        ),
        "a will refused"
    );
    assert!(!plain.is_linked(), "not linked");
}

#[tokio::test]
async fn refuses_a_publication_given_up_on_before_it_goes() {
    let (broker, clock) = broker_on(&MemoryBrokerOptions::default());
    let (publisher, _) = linked_of((&broker, "ada")).await;
    let (subscriber, heard) = linked_of((&broker, "bob")).await;
    let given_up = CancellationToken::new();
    let mut publication = publication_of(1);

    given_up.cancel();
    publication.signal = Some(given_up);
    subscriber
        .subscribe(&topic(), BrokerSubscription::default())
        .await
        .expect("subscribed");
    assert_eq!(
        publisher
            .publish(publication)
            .await
            .expect_err("refused")
            .to_string(),
        "the publication was given up on",
        "given up on"
    );
    clock.settle().await;
    assert!(locked(&heard).is_empty(), "nothing handed on");
}

#[tokio::test]
async fn refuses_a_maximum_message_bytes_or_a_maximum_queued_messages_of_0_in_its_bound_s_words() {
    for (name, options) in [
        (
            "maximumMessageBytes",
            MemoryBrokerOptions {
                maximum_message_bytes: Some(0),
                ..MemoryBrokerOptions::default()
            },
        ),
        (
            "maximumQueuedMessages",
            MemoryBrokerOptions {
                maximum_queued_messages: Some(0),
                ..MemoryBrokerOptions::default()
            },
        ),
    ] {
        assert_eq!(
            MemoryBroker::new(&options)
                .err()
                .map(|error| error.to_string()),
            Some(format!("{name} is a whole number above 0, not 0")),
            "{name}"
        );
    }
}

#[tokio::test]
async fn writes_1_byte_for_a_maximum_message_bytes_of_1() {
    let (broker, _clock) = broker_on(&MemoryBrokerOptions {
        maximum_message_bytes: Some(1),
        ..MemoryBrokerOptions::default()
    });
    let (bob, _) = linked_of((&broker, "bob")).await;

    assert_eq!(
        bob.publish(BrokerPublication::new(topic(), Bytes::from_static(b"xy")))
            .await
            .expect_err("refused")
            .to_string(),
        "a payload of 2 bytes, past the broker's maximumMessageBytes, 1 byte",
        "past its bound"
    );
}

#[tokio::test]
async fn refuses_a_start_of_a_link_up_already_and_a_publication_past_maximum_message_bytes_or_of_a_link_not_up_drops_what_a_link_lost_held_and_a_loss_of_a_link_not_up_does_nothing()
 {
    let (broker, clock) = broker_on(&MemoryBrokerOptions {
        maximum_message_bytes: Some(4),
        ..MemoryBrokerOptions::default()
    });
    let ada = broker
        .adapter(&MemoryBrokerAdapterOptions::new("ada"))
        .expect("an adapter");
    let (heard, downs) = heard_by(&ada);
    let inbox = topic_of(["bead", "i", "ada"]);

    // a link never up is lost of nothing: no down told
    ada.lose();
    clock.settle().await;
    assert!(locked(&downs).is_empty(), "no down");

    ada.start(BrokerStart::default()).await.expect("started");
    ada.subscribe(&inbox, BrokerSubscription::default())
        .await
        .expect("subscribed");

    let (bob, _) = linked_of((&broker, "bob")).await;

    assert_eq!(
        ada.start(BrokerStart::default())
            .await
            .expect_err("refused")
            .to_string(),
        "the link of ada is up already",
        "up already"
    );
    assert_eq!(
        bob.publish(BrokerPublication::new(
            inbox.clone(),
            Bytes::from_static(b"fives")
        ))
        .await
        .expect_err("refused")
        .to_string(),
        "a payload of 5 bytes, past the broker's maximumMessageBytes, 4 bytes",
        "past its bound"
    );

    // * published, then its subscriber's link lost in the same turn: what it held goes with it
    let published = bob.publish(BrokerPublication::new(
        inbox.clone(),
        Bytes::from_static(b"lost"),
    ));

    ada.lose();
    clock.settle().await;
    assert_eq!(
        (
            published.await.expect("published"),
            locked(&heard).len(),
            locked(&downs).len()
        ),
        (BrokerPublished::Taken, 0, 1),
        "what it held goes with it"
    );
    assert_eq!(
        ada.publish(publication_of(1))
            .await
            .expect_err("refused")
            .to_string(),
        "the link of ada is not up",
        "not up"
    );

    // an adapter no listener hears: handed a message, then lost, telling no one
    let cid = broker
        .adapter(&MemoryBrokerAdapterOptions::new("cid"))
        .expect("an adapter");
    let cid_inbox = topic_of(["bead", "i", "cid"]);

    cid.start(BrokerStart::default()).await.expect("started");
    cid.subscribe(&cid_inbox, BrokerSubscription::default())
        .await
        .expect("subscribed");
    bob.publish(BrokerPublication::new(cid_inbox, Bytes::from_static(&[1])))
        .await
        .expect("published");
    clock.settle().await;
    cid.lose();
    clock.settle().await;
    assert!(!cid.is_linked(), "lost");
}

// what `future` gives as it is first polled, none where it waits: a refusal as it is asked
fn at_once<T>(mut future: crate::router::types::BoxFuture<T>) -> Option<T> {
    match future.as_mut().poll(&mut core::task::Context::from_waker(
        core::task::Waker::noop(),
    )) {
        core::task::Poll::Ready(given) => Some(given),
        core::task::Poll::Pending => None,
    }
}

fn tokens_of(tokens: &[&str]) -> Vec<String> {
    tokens.iter().map(|token| (*token).to_owned()).collect()
}

// what a call refused as it is asked said
fn refused_at_once<T: core::fmt::Debug>(
    asked: crate::router::types::BoxFuture<Result<T, BrokerError>>,
) -> String {
    match at_once(asked) {
        Some(Err(refused)) => refused.to_string(),
        other => panic!("refused as it is asked: {other:?}"),
    }
}

// spec 15.16, 15.24
#[tokio::test]
async fn refuses_as_it_is_asked_and_never_hands_on_a_publication_or_a_subscription_to_a_topic_that_is_not_of_tokens()
 {
    let (broker, clock) = broker_on(&MemoryBrokerOptions::default());
    let ada = broker
        .adapter(&MemoryBrokerAdapterOptions::new("ada"))
        .expect("an adapter");
    let bob = broker
        .adapter(&MemoryBrokerAdapterOptions::new("bob"))
        .expect("an adapter");
    let (heard, _) = heard_by(&ada);
    // * a topic of tokens that one segment holding a `/` would stand for, were it taken
    let split = tokens_of(&["bead", "i", "a", "b"]);
    let joined = tokens_of(&["bead", "i", "a/b"]);
    let publication = |topic: &[String], payload: u8| {
        BrokerPublication::new(topic.to_vec(), Bytes::from(vec![payload]))
    };

    // * refused first, its link not up: no word of its topic
    assert_eq!(
        refused_at_once(bob.publish(publication(&joined, 1))),
        "a publication to a topic that is not of tokens",
        "refused before its link"
    );

    for adapter in [&ada, &bob] {
        adapter
            .start(BrokerStart::default())
            .await
            .expect("started");
    }

    // * a subscription refused holds nothing: a publication to the topic it stands for finds none
    for topic in [&joined, &tokens_of(&["bead", "i", "+"])] {
        assert_eq!(
            refused_at_once(ada.subscribe(topic, BrokerSubscription::default())),
            "a subscription to a topic that is not of tokens",
            "{topic:?}"
        );
    }

    assert_eq!(
        bob.publish(publication(&split, 2))
            .await
            .expect("published"),
        BrokerPublished::NoSubscriber,
        "none held"
    );

    // * a publication refused goes nowhere: the subscriber's first message is the one after it
    ada.subscribe(&split, BrokerSubscription::default())
        .await
        .expect("subscribed");

    for topic in [&joined, &tokens_of(&["bead", "i", ""])] {
        assert_eq!(
            refused_at_once(bob.publish(publication(topic, 3))),
            "a publication to a topic that is not of tokens",
            "{topic:?}"
        );
    }

    assert_eq!(
        bob.publish(publication(&split, 4))
            .await
            .expect("published"),
        BrokerPublished::Taken,
        "taken"
    );
    clock.settle().await;
    assert_eq!(taken(&heard), ["04"], "the one after them alone");
}
