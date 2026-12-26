use core::future::{Future as _, poll_fn};
use core::task::Poll;
use core::time::Duration;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};

use super::{MqttBrokerAdapter, MqttBrokerAdapterOptions, Outgoing, State};
use crate::broker::adapter::{BrokerAdapter, BrokerPublication, BrokerStart, BrokerSubscription};
use crate::mqtt::tests::websocket::{closing_adapter_of, linked_over};
use crate::mqtt::tests::{RawLink, ReadEnd};
use crate::testing::mqtt_script::{
    Connack, MqttScript, MqttScriptOptions, Publish, connack, publish, suback, unsuback,
};
use crate::testing::{Instant, SteppingClock, patience, rest, spawn};

const PATIENCE: Duration = Duration::from_secs(5);

/// `work` run on `adapter`'s owner, in one turn: what it gives.
async fn turn<T: Send + 'static, W: FnOnce(&mut State) -> T + Send + 'static>(
    adapter: &MqttBrokerAdapter,
    work: W,
) -> T {
    adapter
        .asked((
            move |state: &mut State, reply: oneshot::Sender<Option<T>>| {
                reply.send(Some(work(state))).ok();
            },
            None,
        ))
        .await
        .unwrap()
}

/// What an owner queues for its link's writer, which it no longer reaches.
struct Queued(mpsc::UnboundedReceiver<Outgoing>);

impl Queued {
    /// `adapter`'s link's from now on, and what its writer reads.
    async fn of(adapter: &MqttBrokerAdapter) -> (Self, mpsc::UnboundedSender<Outgoing>) {
        let (hold, queued) = mpsc::unbounded_channel();
        let wire = turn(adapter, move |state| {
            core::mem::replace(&mut state.link.as_mut().unwrap().outgoing, hold)
        })
        .await;

        (Self(queued), wire)
    }

    /// Each since the last read, a packet by its fixed header's first byte.
    fn read(&mut self) -> Vec<String> {
        core::iter::from_fn(|| self.0.try_recv().ok())
            .map(|queued| match queued {
                Outgoing::Packet { packet, .. } | Outgoing::Last(packet) => {
                    format!("{:02X}", packet[0])
                }
                Outgoing::Pong(_) => "pong".to_owned(),
                Outgoing::Close(_) => "close".to_owned(),
                Outgoing::Shutdown => "end".to_owned(),
            })
            .collect()
    }
}

fn inbox() -> Vec<String> {
    ["bead", "i", "ada"].map(str::to_owned).to_vec()
}

fn message() -> Vec<u8> {
    publish(&Publish {
        topic: "bead/i/ada".to_owned(),
        identifier: Some(9),
        payload: vec![7],
        ..Publish::default()
    })
}

/// Polls until a turn of `adapter`'s owner queued something, for `queued`'s next read, or it had
/// the time to.
async fn queuing() {
    rest(Duration::from_millis(100)).await;
}

/// A link that holds its inbox, its stop asked and its UNSUBSCRIBE queued.
struct LettingGo {
    link: RawLink,
    queued: Queued,
    // its UNSUBSCRIBE's Packet Identifier
    identifier: u16,
}

impl LettingGo {
    async fn new() -> Self {
        let mut link = RawLink::up(false, |_| {}).await;
        let subscribing = spawn(
            link.adapter
                .subscribe(&inbox(), BrokerSubscription::default()),
        );
        let subscribe = link.peer.next().await;

        link.peer
            .write(&suback(u16::from_be_bytes([subscribe[2], subscribe[3]]), 1))
            .await;
        patience(PATIENCE, subscribing)
            .await
            .unwrap()
            .unwrap()
            .unwrap();

        let (mut queued, _wire) = Queued::of(&link.adapter).await;
        let (stopped, _) = oneshot::channel();

        turn(&link.adapter, move |state| state.stop(stopped)).await;

        let Outgoing::Packet { packet, .. } = queued.0.try_recv().unwrap() else {
            panic!("no UNSUBSCRIBE");
        };

        assert_eq!(packet[0], 0xA2, "its UNSUBSCRIBE");

        Self {
            link,
            queued,
            identifier: u16::from_be_bytes([packet[2], packet[3]]),
        }
    }
}

#[tokio::test]
async fn ends_its_mqtt_websocket_without_a_reset_when_its_stop_times_out_after_its_disconnect_is_written()
 {
    let timeout = Duration::from_millis(500);
    let patience_limit = Duration::from_secs(5);
    let clock = Arc::new(SteppingClock::new(crate::testing::instants::new_year()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (Some(&clock), Some(timeout)));
    let mut broker = linked_over(&adapter, &listener).await;

    let (stopped, stopping) = oneshot::channel();
    // Keep the Close out of the writer while it sends the DISCONNECT on the real connection.
    let (close_held, written, aborted, resetter) = turn(&adapter, |state| {
        let (hold, mut queued) = mpsc::unbounded_channel();
        let wire = core::mem::replace(&mut state.link.as_mut().unwrap().outgoing, hold);
        state.stop(stopped);
        let link = state.link.as_mut().unwrap();
        link.outgoing = wire.clone();

        let disconnect = queued.try_recv().unwrap();
        wire.send(disconnect).ok().unwrap();
        let close_held = matches!(queued.try_recv(), Ok(Outgoing::Close(_)));

        (
            close_held,
            Arc::clone(&link.disconnect_written),
            link.aborted.clone(),
            link.resetter.clone(),
        )
    })
    .await;
    assert!(close_held);
    assert_eq!(broker.binary().await, [0xE0, 0]);
    clock.advance(timeout).await;
    patience(patience_limit, stopping).await.unwrap().unwrap();

    let end = patience(patience_limit, broker.frame()).await.unwrap();
    assert!(
        matches!(end, Ok(None)),
        "a FIN after DISCONNECT, got {end:?}, its DISCONNECT written: {}, its connection aborted: \
         {}, its reset asked: {}",
        written.load(Ordering::SeqCst),
        aborted.is_cancelled(),
        resetter.is_ready()
    );
    assert!(!adapter.is_linked());
}

#[tokio::test]
async fn arms_its_close_bound_once_its_disconnect_is_written_over_a_websocket() {
    let bound = Duration::from_secs(5);
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (Some(&clock), None));
    let mut broker = linked_over(&adapter, &listener).await;
    let (mut queued, wire) = Queued::of(&adapter).await;
    let (stopped, stopping) = oneshot::channel();

    turn(&adapter, move |state| state.stop(stopped)).await;
    assert!(!clock.dues().contains(&bound), "not as it is asked");
    wire.send(queued.0.try_recv().unwrap()).ok().unwrap();
    assert_eq!(broker.binary().await, [0xE0, 0], "its DISCONNECT");

    let started = Instant::now();

    while !clock.dues().contains(&bound) && started.elapsed() < PATIENCE {
        rest(Duration::from_millis(5)).await;
    }

    assert!(clock.dues().contains(&bound), "its close not written");
    clock.advance(bound).await;
    patience(PATIENCE, stopping).await.unwrap().unwrap();
    assert!(
        matches!(patience(PATIENCE, broker.frame()).await, Ok(Ok(None))),
        "its connection ended with no close"
    );
}

#[tokio::test]
async fn drops_an_mqtt_publication_read_before_its_disconnect_is_asked_and_not_handed_on_by_then() {
    let link = RawLink::up(false, |_| {}).await;
    let (mut queued, _wire) = Queued::of(&link.adapter).await;
    let (stopped, _stopping) = oneshot::channel();

    turn(&link.adapter, move |state| {
        let serial = state.link.as_ref().unwrap().serial;

        state.stop(stopped);
        state.read((serial, message().into()));
    })
    .await;
    queuing().await;
    assert_eq!(link.adapter.unsettled(), 0, "not handed on");
    assert_eq!(queued.read(), ["E0", "end"], "no PUBACK");
}

#[tokio::test]
async fn hands_on_a_publish_decoded_with_its_stop_s_last_unsuback_before_its_disconnect() {
    let LettingGo {
        link,
        mut queued,
        identifier,
    } = LettingGo::new().await;

    turn(&link.adapter, move |state| {
        let serial = state.link.as_ref().unwrap().serial;

        state.read((serial, [unsuback(identifier, 0), message()].concat().into()));
    })
    .await;
    queuing().await;
    assert_eq!(link.heard.messages().len(), 1, "handed on");
    assert_eq!(queued.read(), [""; 0], "no DISCONNECT, its settle awaited");
    link.heard.messages()[0].settle();
    queuing().await;
    assert_eq!(queued.read(), ["40", "E0", "end"]);
}

#[tokio::test]
async fn asks_its_disconnect_once_where_its_stop_s_first_bound_passes_before_the_turn_its_last_unsuback_posted()
 {
    let LettingGo {
        link,
        mut queued,
        identifier,
    } = LettingGo::new().await;

    turn(&link.adapter, move |state| {
        let serial = state.link.as_ref().unwrap().serial;

        state.read((serial, [message(), unsuback(identifier, 0)].concat().into()));
        state.stop_timed_out(serial);
    })
    .await;
    queuing().await;
    link.heard.messages()[0].settle();
    queuing().await;
    assert_eq!(queued.read(), ["E0", "end"], "one DISCONNECT, no PUBACK");
}

#[tokio::test]
async fn leaves_its_link_down_where_its_connack_comes_after_its_stop_s_call() {
    let script = MqttScript::new(&MqttScriptOptions::default())
        .await
        .unwrap();
    let adapter =
        MqttBrokerAdapter::new(&MqttBrokerAdapterOptions::new(script.url(), "ada")).unwrap();
    let starting = spawn(adapter.start(BrokerStart::default()));
    let _link = script.link(PATIENCE).await.unwrap();
    // * posted, and run once this test awaits, on its one thread: after its stop's call, before the
    // stop's own turn
    let connacked = turn(&adapter, |state| {
        let serial = state.link.as_ref().unwrap().serial;

        state.read((serial, connack(&Connack::default()).into()));

        (
            state.link.as_ref().unwrap().is_up(),
            state.shared.linked.load(Ordering::SeqCst) & 1,
        )
    });
    let mut connacked = core::pin::pin!(connacked);

    let is_pending =
        poll_fn(|context| Poll::Ready(connacked.as_mut().poll(context).is_pending())).await;

    assert!(is_pending, "posted alone");

    let stopping = adapter.stop();

    assert_eq!(
        connacked.await,
        (true, 0),
        "its CONNACK read, its link down"
    );
    patience(PATIENCE, stopping).await.unwrap();
    assert!(!adapter.is_linked(), "down");
    patience(PATIENCE, starting).await.unwrap().unwrap().ok();
}

// what loses a link in one turn, as its owner meets it
#[derive(Debug, Clone, Copy)]
enum Loss {
    KeepAlive,
    Unreadable,
    End,
}

#[tokio::test]
async fn writes_nothing_it_queued_once_its_link_over_mqtt_over_tcp_is_lost() {
    for loss in [Loss::KeepAlive, Loss::Unreadable, Loss::End] {
        for round in 0..20 {
            let mut link = RawLink::up(false, |_| {}).await;
            let replies = turn(&link.adapter, move |state| {
                let replies: Vec<_> = (0..4)
                    .map(|index| {
                        let (reply, published) = oneshot::channel();

                        state.publish(BrokerPublication::new(inbox(), vec![index].into()), reply);

                        published
                    })
                    .collect();
                let held = state.link.as_mut().unwrap();
                let serial = held.serial;

                match loss {
                    Loss::KeepAlive => {
                        held.is_pinged = true;
                        state.keep_alive(serial);
                    }
                    Loss::Unreadable => state.read((serial, vec![0, 0].into())),
                    Loss::End => state.lost((serial, "its broker ended".to_owned())),
                }

                replies
            })
            .await;
            let read = link.peer.read_on().await;

            assert!(read.packets.is_empty(), "{loss:?}, round {round}: none");
            assert_eq!(read.end, ReadEnd::Fin, "{loss:?}, round {round}: its end");

            for reply in replies {
                assert!(reply.await.unwrap().is_err(), "{loss:?}: each failed");
            }

            assert_eq!(link.heard.downs().len(), 1, "{loss:?}: one down");
        }
    }
}

#[tokio::test]
async fn ends_its_connection_with_no_reset_where_a_write_over_mqtt_fails_its_link_down_once() {
    let fail = |state: &mut State| {
        let serial = state.link.as_ref().unwrap().serial;

        state.write_failed((serial, "its write failed".to_owned()));
        state.lost((serial, "its broker ended".to_owned()));
    };
    let mut link = RawLink::up(false, |_| {}).await;

    turn(&link.adapter, fail).await;
    assert_eq!(link.peer.read_on().await.end, ReadEnd::Fin, "over TCP");
    assert_eq!(link.heard.downs().len(), 1, "one down");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter = closing_adapter_of(&listener, (None, None));
    let mut broker = linked_over(&adapter, &listener).await;

    turn(&adapter, fail).await;
    assert!(
        matches!(patience(PATIENCE, broker.frame()).await, Ok(Ok(None))),
        "no close and no reset over a WebSocket"
    );
    assert!(!adapter.is_linked(), "its link down");
}
