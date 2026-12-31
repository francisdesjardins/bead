//! What ends an MQTT 5 link by what its broker sends, and what refuses a packet with its link kept: a
//! DISCONNECT, a first byte its client does not read, a CONNACK it refuses, a PUBLISH of `QoS` 2.

use super::*;
use crate::testing::patience;

// The listener polls both operations on the adapter's owner, at the point it tells the loss.
struct PendingAtLoss {
    subscribing: BoxFuture<Result<(), BrokerError>>,
    publishing: BoxFuture<Result<BrokerPublished, BrokerError>>,
}

struct ObservedLoss {
    loss: BrokerDown,
    pending: PendingAtLoss,
    ready: [bool; 2],
}

struct WatchingLoss {
    pending: PendingAtLoss,
    told: tokio::sync::oneshot::Sender<ObservedLoss>,
}

struct LossOrder(Mutex<Option<WatchingLoss>>);

impl BrokerListener for LossOrder {
    fn on_down(&self, loss: BrokerDown) {
        let watching = self.0.lock().unwrap().take();
        if let Some(WatchingLoss { mut pending, told }) = watching {
            let mut cx = core::task::Context::from_waker(core::task::Waker::noop());
            let ready = [
                pending.subscribing.as_mut().poll(&mut cx).is_ready(),
                pending.publishing.as_mut().poll(&mut cx).is_ready(),
            ];
            told.send(ObservedLoss {
                loss,
                pending,
                ready,
            })
            .ok();
        }
    }
}

// spec 15.24
#[tokio::test]
async fn tells_its_mqtt_link_lost_before_it_fails_a_pending_subscription_and_publication() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    let subscribing = adapter.subscribe(&name(), BrokerSubscription::default());
    link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();
    let publishing = adapter.publish(publication(inbox(), &[1]));
    link.next(Some(Kind::Publish), PATIENCE).await.unwrap();

    let (told, down_event) = tokio::sync::oneshot::channel();
    let pending = PendingAtLoss {
        subscribing,
        publishing,
    };
    adapter.listen(Arc::new(LossOrder(Mutex::new(Some(WatchingLoss {
        pending,
        told,
    })))));

    link.cut();
    let observed = patience(PATIENCE, down_event)
        .await
        .expect("the link loss is told")
        .unwrap();
    assert_eq!(observed.loss, down(false));
    assert_eq!(observed.ready, [false, false]);
    let (subscribed, published) = patience(PATIENCE, async {
        tokio::join!(observed.pending.subscribing, observed.pending.publishing)
    })
    .await
    .unwrap();
    for error in [subscribed.unwrap_err(), published.unwrap_err()] {
        assert!(
            message_of(&error).contains("the link of ada went down"),
            "{error}"
        );
    }
    patience(PATIENCE, adapter.stop()).await.unwrap();
}

struct StopLossOrder(tokio::sync::mpsc::UnboundedSender<&'static str>);

impl BrokerListener for StopLossOrder {
    fn on_down(&self, _loss: BrokerDown) {
        self.0.send("down").ok();
    }
}

struct LossWitness {
    order: tokio::sync::mpsc::UnboundedSender<&'static str>,
    event: &'static str,
}

impl std::task::Wake for LossWitness {
    fn wake(self: Arc<Self>) {
        self.order.send(self.event).ok();
    }
}

fn watch_pending<T>(pending: &mut BoxFuture<T>, witness: LossWitness) {
    let waker = core::task::Waker::from(Arc::new(witness));
    let mut context = core::task::Context::from_waker(&waker);

    assert!(pending.as_mut().poll(&mut context).is_pending());
}

// spec 15.24
#[tokio::test]
async fn tells_its_mqtt_link_lost_while_stopping_before_pending_operations_fail_and_the_stop_settles()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    let mut subscribing = adapter.subscribe(&name(), BrokerSubscription::default());
    link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();
    let mut publishing = adapter.publish(publication(inbox(), &[1]));
    link.next(Some(Kind::Publish), PATIENCE).await.unwrap();

    let (order, mut observed) = tokio::sync::mpsc::unbounded_channel();
    adapter.listen(Arc::new(StopLossOrder(order.clone())));
    let mut stopping = adapter.stop();

    // The one-shot wakers record completion before the test polls the results again.
    watch_pending(
        &mut subscribing,
        LossWitness {
            order: order.clone(),
            event: "subscribe",
        },
    );
    watch_pending(
        &mut publishing,
        LossWitness {
            order: order.clone(),
            event: "publish",
        },
    );
    watch_pending(
        &mut stopping,
        LossWitness {
            order,
            event: "stop",
        },
    );

    link.cut();
    assert_eq!(
        patience(PATIENCE, observed.recv()).await.unwrap(),
        Some("down")
    );
    let mut failures = [
        patience(PATIENCE, observed.recv()).await.unwrap(),
        patience(PATIENCE, observed.recv()).await.unwrap(),
    ];
    failures.sort_unstable();
    assert_eq!(failures, [Some("publish"), Some("subscribe")]);
    assert_eq!(
        patience(PATIENCE, observed.recv()).await.unwrap(),
        Some("stop")
    );

    let subscribed = patience(PATIENCE, subscribing).await.unwrap().unwrap_err();
    let published = patience(PATIENCE, publishing).await.unwrap().unwrap_err();
    for failure in [subscribed, published] {
        assert!(message_of(&failure).contains("went down"), "{failure}");
    }
    patience(PATIENCE, stopping).await.unwrap();
}

// spec 15.24, 15.27
#[tokio::test]
async fn tells_its_down_before_a_subscription_without_its_suback_fails_with_its_link_as_that_link_ends_at_its_stop_refused_by_no_disconnect_of_0x87()
 {
    for (end, said) in [
        (
            Some(0x87),
            "the link of ada was lost: DISCONNECT 0x87, Not authorized",
        ),
        (Some(0x8E), "the link of ada was taken over"),
        (None, "the link of ada went down"),
    ] {
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let heard = heard_of(&adapter);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let mut subscribing = adapter.subscribe(&name(), BrokerSubscription::default());

        link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();

        let (order, mut observed) = tokio::sync::mpsc::unbounded_channel();

        adapter.listen(Arc::new(StopLossOrder(order.clone())));
        watch_pending(
            &mut subscribing,
            LossWitness {
                order,
                event: "subscribe",
            },
        );

        let stopping = spawn(adapter.stop());

        // * its UNSUBACK withheld, whose coming would have its stop ask its DISCONNECT
        link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

        if let Some(code) = end {
            link.send(disconnect(code));
        } else {
            link.end();
        }

        for event in ["down", "subscribe"] {
            assert_eq!(
                patience(PATIENCE, observed.recv()).await.unwrap(),
                Some(event),
                "{said}"
            );
        }

        patience(PATIENCE, stopping).await.unwrap().unwrap();

        let failure = patience(PATIENCE, subscribing).await.unwrap().unwrap_err();

        assert!(
            matches!(failure, BrokerError::Failed { .. }),
            "not refused: {failure:?}"
        );
        assert!(message_of(&failure).starts_with(said), "{failure}");
        assert_eq!(heard.downs(), [down(end == Some(0x8E))], "{said}");
    }
}

// docs/support.md, Differences, "What is asked of an MQTT 5 adapter between its CONNACK and its
// start's end"; spec 15.24
#[tokio::test]
async fn sends_in_the_order_asked_what_it_is_asked_to_publish_as_soon_as_its_mqtt_link_says_it_is_up()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let starting = spawn(adapter.start(BrokerStart::default()));
    let link = script.link(PATIENCE).await.unwrap();

    link.send(connack(&Connack::default()));
    until(|| adapter.is_linked()).await;

    let publishing: Vec<_> = (0..8_u8)
        .map(|index| adapter.publish(publication(inbox(), &[index])))
        .collect();

    until(|| link.of(Kind::Publish).len() == 8).await;
    assert_eq!(
        payloads_of(&link.of(Kind::Publish)),
        [0, 1, 2, 3, 4, 5, 6, 7]
    );
    patience(PATIENCE, starting)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    drop(publishing);
}

// spec 15.26
#[tokio::test]
async fn fails_by_its_mqtt_link_s_loss_behind_its_down_an_unsubscription_without_its_unsuback_at_its_stop_beside_a_subscription_awaited_or_lets_it_go_at_an_unsuback_that_comes_by_then()
 {
    for is_answered in [false, true] {
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let subscribing = spawn(adapter.subscribe(&name(), BrokerSubscription::default()));

        link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();

        let mut leaving = adapter.unsubscribe(&inbox());
        let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();
        let (order, mut observed) = tokio::sync::mpsc::unbounded_channel();

        adapter.listen(Arc::new(StopLossOrder(order.clone())));

        let mut stopping = adapter.stop();

        // * its stop's own, that of the subscription
        link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();
        rest(QUIET).await;
        watch_pending(
            &mut leaving,
            LossWitness {
                order: order.clone(),
                event: "unsubscribe",
            },
        );
        watch_pending(
            &mut stopping,
            LossWitness {
                order,
                event: "stop",
            },
        );

        if is_answered {
            link.send(unsuback(unsubscribe.identifier(), 0));
            assert_eq!(
                patience(PATIENCE, observed.recv()).await.unwrap(),
                Some("unsubscribe")
            );
        }

        link.cut();

        let expected: &[&str] = if is_answered {
            &["down", "stop"]
        } else {
            &["down", "unsubscribe", "stop"]
        };

        for event in expected {
            assert_eq!(
                patience(PATIENCE, observed.recv()).await.unwrap(),
                Some(*event)
            );
        }

        patience(PATIENCE, stopping).await.unwrap();

        match patience(PATIENCE, leaving).await.unwrap() {
            Ok(()) => assert!(is_answered, "its UNSUBACK never came"),
            Err(failure) => {
                assert!(!is_answered, "{failure}");
                assert!(
                    message_of(&failure).starts_with("the link of ada went down"),
                    "{failure}"
                );
            }
        }

        let failure = patience(PATIENCE, subscribing)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();

        assert!(
            message_of(&failure).starts_with("the link of ada went down"),
            "{failure}"
        );
    }
}

// spec 15.26
#[tokio::test]
async fn settles_its_mqtt_stop_behind_a_subscription_without_its_suback_and_an_unsubscription_without_its_unsuback_failed_as_stopped_as_its_broker_ends_its_side_on_the_disconnect()
 {
    for round in 0..20 {
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let heard = heard_of(&adapter);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let subscribing = adapter.subscribe(&name(), BrokerSubscription::default());

        link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();

        let leaving = adapter.unsubscribe(&inbox());

        link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

        let stopping = adapter.stop();

        // * its stop's own, that of the subscription
        let stops = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

        link.send(unsuback(stops.identifier(), 0));
        patience(PATIENCE, stopping).await.unwrap();

        for asked in [subscribing, leaving] {
            let Some(outcome) = futures_util::FutureExt::now_or_never(asked) else {
                panic!("settled behind its stop, round {round}");
            };

            assert_eq!(message_of(&outcome.unwrap_err()), "the link of ada stopped");
        }

        assert_eq!(heard.downs(), Vec::new());
    }
}

// spec 15.26, 15.27
#[tokio::test]
async fn sends_its_mqtt_stop_s_disconnect_ahead_of_an_unsuback_its_application_awaits_whose_unsubscription_fails_at_its_own_connect_timeout_or_as_stopped_where_its_link_ends_first()
 {
    // * its broker's UNSUBACK behind that DISCONNECT, no word of it taken: its connect timeout from
    // its UNSUBSCRIBE, or its link's end 5 seconds after its DISCONNECT
    for (connect_timeout, left, said) in [
        (
            2,
            1_500,
            "the subscription of ada to bead/s/interop had no UNSUBACK within 2000 ms, its connectTimeout",
        ),
        (30, 5_000, "the link of ada stopped"),
    ] {
        let script = half_open_script().await;
        let clock = SteppingClock::new(std::time::UNIX_EPOCH);
        let mut options = options_of(&script);

        options.connect_timeout = Some(Duration::from_secs(connect_timeout));
        options.clock = Some(Arc::<SteppingClock>::clone(&clock));

        let adapter = adapter_of(&options);
        let heard = heard_of(&adapter);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let leaving = spawn(adapter.unsubscribe(&name()));

        let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

        clock.advance(Duration::from_millis(500)).await;

        let stopping = spawn(adapter.stop());

        // * its clock standing: no wait of its stop's ended
        link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap();
        link.send(unsuback(unsubscribe.identifier(), 0));
        until(|| clock.dues().contains(&Duration::from_secs(5))).await;
        clock.advance(Duration::from_millis(left - 1)).await;
        rest(QUIET).await;
        assert!(!leaving.is_finished(), "{said}");
        clock.advance(Duration::from_millis(1)).await;

        let failure = patience(PATIENCE, leaving)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();

        assert_eq!(message_of(&failure), said);
        link.end();
        patience(LATE, stopping).await.unwrap().unwrap();
        assert_eq!(heard.downs(), Vec::new());
    }
}

// spec 15.26, 15.27
#[tokio::test]
async fn takes_at_its_mqtt_stop_the_word_of_an_unsuback_behind_a_message_its_application_has_not_settled_0x00_or_0x87()
 {
    for code in [0x00, 0x87] {
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let heard = heard_of(&adapter);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let leaving = spawn(adapter.unsubscribe(&name()));
        let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

        link.send(message_to_its_inbox(9));
        until(|| heard.messages().len() == 1).await;

        let stopping = spawn(adapter.stop());

        link.send(unsuback(unsubscribe.identifier(), code));

        match patience(PATIENCE, leaving).await.unwrap().unwrap() {
            Ok(()) => assert_eq!(code, 0x00),
            Err(failure) => {
                assert_eq!(code, 0x87);
                assert!(
                    message_of(&failure).starts_with(
                        "the broker of ada refused to let the subscription to bead/s/interop go: 0x87"
                    ),
                    "{failure}"
                );
            }
        }

        assert!(
            !stopping.is_finished(),
            "held by the message left unsettled"
        );
        heard.messages()[0].settle();
        patience(PATIENCE, stopping).await.unwrap().unwrap();
        assert_eq!(
            link.kinds(),
            [
                Kind::Connect,
                Kind::Unsubscribe,
                Kind::Puback,
                Kind::Disconnect
            ]
        );
    }
}

// spec 15.27
#[tokio::test]
async fn lets_a_subscription_go_over_mqtt_on_an_unsuback_behind_a_message_its_application_has_not_settled_and_holds_the_one_asked_again_behind_it()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let subscribing = adapter.subscribe(&name(), BrokerSubscription::default());

    suback_of(&link, 1).await;
    subscribing.await.unwrap();

    let leaving = adapter.unsubscribe(&name());
    let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    link.send(message_to_its_inbox(9));
    until(|| heard.messages().len() == 1).await;
    link.send(unsuback(unsubscribe.identifier(), 0));
    patience(PATIENCE, leaving).await.unwrap().unwrap();

    let other = adapter.unsubscribe(&inbox());
    let other_unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    link.send([pingresp(), unsuback(other_unsubscribe.identifier(), 0)].concat());
    patience(PATIENCE, other).await.unwrap().unwrap();
    assert!(link.of(Kind::Puback).is_empty(), "still unsettled");

    let again = adapter.subscribe(&name(), BrokerSubscription::default());

    suback_of(&link, 1).await;
    patience(PATIENCE, again).await.unwrap().unwrap();
    heard.messages()[0].settle();
    link.next(Some(Kind::Puback), PATIENCE).await.unwrap();

    // * the one asked again let go at its stop: that UNSUBACK took the first alone
    assert_eq!(
        unsubacked_of(&link, adapter.stop()).await,
        ["bead/s/interop"]
    );
}

// docs/support.md, Differences, "An UNSUBACK behind an MQTT 5 message not handed on yet"
#[tokio::test]
async fn lets_a_subscription_go_over_mqtt_on_an_unsuback_behind_two_messages_its_application_has_not_settled()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let leaving = adapter.unsubscribe(&name());
    let unsubscribe = link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();

    link.send(
        [
            message_to_its_inbox(9),
            message_to_its_inbox(10),
            unsuback(unsubscribe.identifier(), 0),
        ]
        .concat(),
    );
    patience(PATIENCE, leaving).await.unwrap().unwrap();
    assert_eq!(heard.messages().len(), 2);
    assert!(link.of(Kind::Puback).is_empty(), "neither settled");

    for message in heard.messages() {
        message.settle();
    }

    adapter.stop().await;
}

// spec 15.24, 15.26
#[tokio::test]
async fn fails_as_stopped_no_down_told_what_is_left_as_its_mqtt_link_is_lost_at_its_stop_with_no_suback_nor_puback_awaited_or_once_its_disconnect_is_asked()
 {
    // * an unsubscription without its UNSUBACK, its stop held by a message left unsettled
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let leaving = spawn(adapter.unsubscribe(&name()));

    link.next(Some(Kind::Unsubscribe), PATIENCE).await.unwrap();
    link.send(message_to_its_inbox(9));
    until(|| heard.messages().len() == 1).await;

    let stopping = spawn(adapter.stop());

    rest(QUIET).await;
    assert!(!stopping.is_finished(), "its settle awaited");
    link.cut();
    patience(PATIENCE, stopping).await.unwrap().unwrap();

    let failure = patience(PATIENCE, leaving)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();

    assert_eq!(message_of(&failure), "the link of ada stopped");
    assert_eq!(heard.downs(), Vec::new(), "its stop settled behind any");

    // * publications without their PUBACK, its DISCONNECT asked behind what its broker does not read
    let stalled = Stalled::new().await;
    let mut options = stalled.options();

    options.delivery = Some(BrokerDelivery::AtLeastOnce);
    options.connect_timeout = Some(Duration::from_secs(2));

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);

    adapter.start(BrokerStart::default()).await.unwrap();

    let mut publishing = mebibytes_of((&adapter, 64));

    until(|| adapter.is_linked()).await;

    let stopping = spawn(adapter.stop());

    // * past its first bound, within its DISCONNECT's
    rest(Duration::from_millis(2_500)).await;
    assert!(!stopping.is_finished(), "its DISCONNECT unwritten");
    stalled.peer.abort();
    patience(PATIENCE, stopping).await.unwrap().unwrap();
    assert_eq!(
        failure_of(publishing.pop().unwrap()).await,
        "the link of ada stopped"
    );
    assert_eq!(heard.downs(), Vec::new(), "its stop settled behind any");

    // * a publication at most once left unwritten, its stop held by a message left unsettled
    let mut link = RawLink::up(false, AT_MOST_ONCE).await;

    link.peer.write(&message_to_its_inbox(9)).await;
    until(|| link.heard.messages().len() == 1).await;

    let (_, unwritten) = link.stall().await;
    let stopping = spawn(link.adapter.stop());

    rest(QUIET).await;
    assert!(!stopping.is_finished(), "its settle awaited");
    link.peer.reset();
    patience(PATIENCE, stopping).await.unwrap().unwrap();
    assert_eq!(failure_of(unwritten).await, "the link of ada stopped");
    assert_eq!(
        link.heard.downs(),
        Vec::new(),
        "its stop settled behind any"
    );
}

// spec 15.26, MQTT 5.0 §4.6
#[tokio::test]
async fn acknowledges_before_its_stop_s_disconnect_the_messages_settled_behind_one_left_unsettled_in_the_order_they_came()
 {
    let script = script().await;
    let mut options = options_of(&script);

    options.connect_timeout = Some(Duration::from_secs(1));

    let adapter = adapter_of(&options);
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

    link.send([9, 10, 11, 12].map(message_to_its_inbox).concat());
    until(|| heard.messages().len() == 4).await;

    let messages = heard.messages();

    messages[3].settle();
    messages[1].settle();
    until(|| adapter.unsettled() == 2).await;
    rest(QUIET).await;
    assert!(link.of(Kind::Puback).is_empty(), "held behind the first");

    let stopping = spawn(adapter.stop());

    link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap();

    // * settled once its DISCONNECT went, never acknowledged
    messages[0].settle();
    link.end();
    patience(PATIENCE, stopping).await.unwrap().unwrap();
    assert_eq!(
        link.kinds(),
        [Kind::Connect, Kind::Puback, Kind::Puback, Kind::Disconnect]
    );
    assert_eq!(
        link.of(Kind::Puback)
            .iter()
            .map(Scripted::identifier)
            .collect::<Vec<_>>(),
        [10, 12]
    );
}

// a CONNACK of 0x00, its Session Present 1
const SESSION_PRESENT: [u8; 5] = [0x20, 0x03, 0x01, 0x00, 0x00];

/// Every payload `heard` was handed, in its order.
fn payloads_heard(heard: &Heard) -> Vec<Vec<u8>> {
    heard
        .messages()
        .iter()
        .map(|message| message.payload().to_vec())
        .collect()
}

/// What the start under way failed with.
async fn start_failure_of(starting: BoxFuture<Result<(), BrokerError>>) -> String {
    message_of(&patience(PATIENCE, starting).await.unwrap().unwrap_err())
}

/// A script whose links stay open once their client ended its writing.
async fn half_open_script() -> MqttScript {
    MqttScript::new(&MqttScriptOptions {
        is_half_open: Some(true),
        ..MqttScriptOptions::default()
    })
    .await
    .unwrap()
}

// spec 15.26; MQTT-3.2.2-4
#[tokio::test]
async fn fails_its_start_on_a_connack_whose_session_present_is_1_its_disconnect_of_0x82_sent_before_it_closes()
 {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let starting = adapter.start(BrokerStart::default());
    let link = script.link(PATIENCE).await.unwrap();

    // * a PUBLISH behind its CONNACK in one write, dropped
    link.send([SESSION_PRESENT.to_vec(), inbox_publish(9)].concat());

    let failed = start_failure_of(starting).await;

    assert!(failed.contains("Session Present 1"), "{failed}");
    assert!(!adapter.is_linked(), "down");
    assert_eq!(
        link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap(),
        Scripted::Disconnect { reason: 0x82 }
    );
    assert!(link.closed(PATIENCE).await, "closed behind it");
    assert_eq!(link.kinds(), vec![Kind::Connect, Kind::Disconnect]);
    assert!(heard.messages().is_empty(), "nothing handed on");

    link_up((&adapter, &script), (&Connack::default(), None)).await;
    assert!(adapter.is_linked(), "up");
    adapter.stop().await;
    assert_eq!(heard.downs(), Vec::new(), "no down");
    websocket::refuses_a_session_present(&SESSION_PRESENT).await;
}

// spec 15.26
#[tokio::test]
async fn ends_its_connection_five_seconds_after_its_start_failed_on_a_session_present_of_1_its_broker_silent_behind_its_disconnect()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let mut options = MqttBrokerAdapterOptions::new(format!("mqtt://127.0.0.1:{port}"), ID);

    options.clock = Some(Arc::<SteppingClock>::clone(&clock));

    let adapter = adapter_of(&options);
    let starting = adapter.start(BrokerStart::default());
    let (mut socket, _) = patience(PATIENCE, listener.accept())
        .await
        .unwrap()
        .unwrap();

    connect_bytes_on(&mut socket).await;
    socket.write_all(&SESSION_PRESENT).await.unwrap();
    start_failure_of(starting).await;

    let mut read = Vec::new();

    patience(PATIENCE, socket.read_to_end(&mut read))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(read, [0xE0, 0x01, 0x82], "its DISCONNECT, then its FIN");

    // * its broker's end still read, 1 ms before its bound
    let bound = Duration::from_secs(5);

    until(|| clock.dues().contains(&bound)).await;
    clock
        .advance(bound.saturating_sub(Duration::from_millis(1)))
        .await;

    for _ in 0..2 {
        socket.write_all(&pingresp()).await.unwrap();
        rest(Duration::from_millis(100)).await;
    }

    clock.advance(Duration::from_millis(1)).await;
    rest(Duration::from_millis(100)).await;

    // * its connection ended whole: what its broker writes meets a reset
    let started = Instant::now();

    while socket.write_all(&pingresp()).await.is_ok() {
        assert!(started.elapsed() < PATIENCE, "its connection still open");
        rest(Duration::from_millis(20)).await;
    }

    adapter.stop().await;
}

// spec 15.26; MQTT-3.14.4-2
#[tokio::test]
async fn ends_its_link_as_it_reads_its_broker_s_disconnect_its_network_connection_kept_open() {
    for (code, told) in [
        (0x00, "was lost: DISCONNECT 0x00, Normal disconnection"),
        (0x8B, "was lost: DISCONNECT 0x8B, Server shutting down"),
        (0x8E, "was taken over"),
        // * a code its table does not name, by its code alone
        (0x7F, "was lost: DISCONNECT 0x7F"),
    ] {
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let heard = heard_of(&adapter);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let publishing = spawn(adapter.publish(publication(name(), &[1])));

        link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
        // * a PUBLISH to its inbox behind it in one write, never handed on
        link.send([vec![0xE0, 0x01, code], inbox_publish(9)].concat());
        until(|| !heard.downs().is_empty()).await;
        assert_eq!(heard.downs(), vec![down(code == 0x8E)], "{told}");

        let lost = publishing.await.unwrap().unwrap_err();

        assert_eq!(message_of(&lost), format!("the link of ada {told}"));
        assert!(!adapter.is_linked(), "{told}: down");
        assert!(link.closed(PATIENCE).await, "{told}: closed");
        rest(Duration::from_millis(100)).await;
        assert_eq!(link.kinds(), vec![Kind::Connect, Kind::Publish], "{told}");
        assert_eq!(heard.downs().len(), 1, "{told}: one down");
        assert!(heard.messages().is_empty(), "{told}: nothing handed on");
        adapter.stop().await;
    }
}

// spec 15.21
#[tokio::test]
async fn tells_its_link_taken_over_on_a_disconnect_of_0x8e_behind_a_message_its_application_has_not_settled()
 {
    // * its connection closed behind it, kept open, and a packet no client reads behind it
    for behind in ["end", "open", "unreadable"] {
        let script = half_open_script().await;
        let adapter = adapter_of(&options_of(&script));
        let heard = heard_of(&adapter);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

        link.send(message_to_its_inbox(9));
        until(|| !heard.messages().is_empty()).await;

        let mut bytes = disconnect(0x8E);

        if behind == "unreadable" {
            bytes.extend(unreadable_publish());
        }

        link.send(bytes);

        if behind == "end" {
            link.end();
        }

        until(|| !heard.downs().is_empty()).await;
        assert_eq!(heard.downs(), vec![down(true)], "{behind}");
        assert!(!adapter.is_linked(), "{behind}: down");
        assert_eq!(adapter.unsettled(), 0, "{behind}: none unsettled");
        heard.messages()[0].settle();
        rest(Duration::from_millis(100)).await;
        assert_eq!(link.kinds(), vec![Kind::Connect], "{behind}: no PUBACK");
        adapter.stop().await;
    }
}

// spec 15.26
#[tokio::test]
async fn hands_on_what_came_before_its_broker_s_disconnect_in_one_read_and_nothing_behind_it() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);

    adapter.listen(Arc::new(Settling::default()));

    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let publishing = spawn(adapter.publish(publication(name(), &[1])));
    let sent = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();

    // * two messages and a PUBACK, then the DISCONNECT, a third message behind it
    link.send(
        [
            inbox_publish(1),
            inbox_publish(2),
            puback(sent.identifier(), 0),
            disconnect(0x8E),
            inbox_publish(3),
        ]
        .concat(),
    );
    assert_eq!(
        publishing.await.unwrap().unwrap(),
        BrokerPublished::Taken,
        "its PUBACK before it taken"
    );
    until(|| !heard.downs().is_empty()).await;
    rest(Duration::from_millis(100)).await;
    assert_eq!(heard.downs(), vec![down(true)], "taken over, once");
    assert_eq!(payloads_heard(&heard), vec![vec![1], vec![2]]);
    // * its owner hears a settle in a later turn, its link over then (docs/support.md)
    assert!(!link.kinds().contains(&Kind::Puback), "no PUBACK");
    adapter.stop().await;
}

// spec 15.26
#[tokio::test]
async fn hands_on_each_message_its_broker_s_disconnect_comes_behind_none_of_them_settled() {
    let script = script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    let publishing = spawn(adapter.publish(publication(name(), &[1])));
    let sent = link.next(Some(Kind::Publish), PATIENCE).await.unwrap();

    link.send(
        [
            inbox_publish(1),
            inbox_publish(2),
            puback(sent.identifier(), 0),
            disconnect(0x8E),
            inbox_publish(3),
        ]
        .concat(),
    );
    assert_eq!(
        publishing.await.unwrap().unwrap(),
        BrokerPublished::Taken,
        "its PUBACK before it taken"
    );
    until(|| !heard.downs().is_empty()).await;

    for message in heard.messages() {
        message.settle();
    }

    rest(Duration::from_millis(100)).await;
    assert_eq!(heard.downs(), vec![down(true)], "taken over, once");
    assert_eq!(payloads_heard(&heard), vec![vec![1], vec![2]]);
    assert_eq!(
        link.kinds(),
        vec![Kind::Connect, Kind::Publish],
        "none acknowledged"
    );
    assert_eq!(adapter.unsettled(), 0, "none unsettled");
    adapter.stop().await;
}

// spec 15.26, 15.29
#[tokio::test]
async fn loses_its_link_no_disconnect_on_a_packet_of_a_first_byte_its_client_does_not_read_its_start_failed_before_its_connack()
 {
    // * each that byte alone, its Remaining Length unread
    for (first, packet) in [
        (0x00, "a packet of the reserved type 0"),
        (0x22, "a CONNACK"),
        (0x36, "a PUBLISH"),
        (0x38, "a PUBLISH"),
        (0x41, "a PUBACK"),
        (0x60, "a PUBREL"),
        (0xC0, "a PINGREQ"),
        (0xF0, "an AUTH"),
    ] {
        let message = format!(
            "the link of ada went down: its broker sent {packet} (first byte 0x{first:02X}), which \
             its client does not read"
        );
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let heard = heard_of(&adapter);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let publishing = spawn(adapter.publish(publication(name(), &[1])));

        link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
        link.send(vec![first]);
        assert_eq!(failure_of(publishing).await, message);
        assert!(link.closed(PATIENCE).await, "{packet}: closed");
        until(|| !heard.downs().is_empty()).await;
        assert_eq!(heard.downs(), vec![down(false)], "{packet}: lost once");
        assert_eq!(link.kinds(), vec![Kind::Connect, Kind::Publish], "{packet}");

        let starting = adapter.start(BrokerStart::default());
        let refused = script.link(PATIENCE).await.unwrap();

        refused.send(vec![first]);
        assert_eq!(start_failure_of(starting).await, message);
        assert!(refused.closed(PATIENCE).await, "{packet}: closed");
        assert_eq!(refused.kinds(), vec![Kind::Connect], "{packet}");
        assert_eq!(heard.downs().len(), 1, "{packet}: no down for its start");
        assert!(heard.messages().is_empty(), "{packet}: nothing handed on");
        adapter.stop().await;
    }
}

// spec 15.26; MQTT-3.2.2-1
#[tokio::test]
async fn fails_its_start_on_a_connack_whose_reserved_flags_are_set_no_disconnect() {
    // * beside a Session Present of 1, and a code that refuses, all the same
    for (flags, code) in [(0x02, 0x00), (0x81, 0x00), (0x02, 0x87)] {
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let heard = heard_of(&adapter);
        let starting = adapter.start(BrokerStart::default());
        let link = script.link(PATIENCE).await.unwrap();

        link.send(vec![0x20, 0x03, flags, code, 0x00]);
        assert_eq!(
            start_failure_of(starting).await,
            "the link of ada went down: its broker sent a malformed packet: a CONNACK's reserved \
             flags set"
        );
        assert!(link.closed(PATIENCE).await, "closed");
        assert_eq!(link.kinds(), vec![Kind::Connect], "no DISCONNECT");
        assert_eq!(heard.downs(), Vec::new(), "no down");
        adapter.stop().await;
    }
}

// spec 15.29; MQTT-4.3.3-8
#[tokio::test]
async fn completes_a_qos_2_message_s_exchange_handed_on_to_nobody_its_link_kept() {
    let script = half_open_script().await;
    let adapter = adapter_of(&options_of(&script));
    let heard = heard_of(&adapter);
    let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
    // its identifier 7, and the same sent again, its DUP set
    let sent = |first: u8| {
        let mut bytes = message_to_its_inbox(7);

        bytes[0] = first;

        bytes
    };

    // * as sent, then as sent again, each answered, its PUBREL too; one of QoS 1 behind them handed on
    link.send(
        [
            sent(0x34),
            sent(0x3C),
            vec![0x62, 0x02, 0x00, 0x07],
            message_to_its_inbox(9),
        ]
        .concat(),
    );

    for first in [0x50, 0x50, 0x70] {
        assert_eq!(
            link.next(Some(Kind::Other(first)), PATIENCE).await.unwrap(),
            Scripted::Other {
                first,
                body: vec![0x00, 0x07],
            }
        );
    }

    until(|| !heard.messages().is_empty()).await;
    heard.messages()[0].settle();
    assert_eq!(
        link.next(Some(Kind::Puback), PATIENCE)
            .await
            .unwrap()
            .identifier(),
        9
    );
    until(|| adapter.unsettled() == 0).await;
    assert_eq!(heard.messages().len(), 1, "the one of QoS 1 alone");
    assert_eq!(adapter.unsettled(), 0, "none unsettled");
    assert!(adapter.is_linked(), "its link kept");
    assert_eq!(heard.downs(), Vec::new(), "no down");

    // * its stop's DISCONNECT asked, one more is dropped, no PUBREC sent
    let stopping = spawn(adapter.stop());

    link.next(Some(Kind::Disconnect), PATIENCE).await.unwrap();
    link.send(sent(0x34));
    rest(Duration::from_millis(100)).await;
    link.end();
    patience(PATIENCE, stopping).await.unwrap().unwrap();
    assert_eq!(
        link.kinds(),
        vec![
            Kind::Connect,
            Kind::Other(0x50),
            Kind::Other(0x50),
            Kind::Other(0x70),
            Kind::Puback,
            Kind::Disconnect
        ]
    );
}

// spec 15.26; MQTT-3.14.4-1
#[tokio::test]
async fn answers_no_pubrel_read_once_its_stop_asked_its_disconnect() {
    let mut link = RawLink::up(false, AT_MOST_ONCE).await;
    let mut exactly_once = message_to_its_inbox(7);

    exactly_once[0] = 0x34;
    link.peer.write(&exactly_once).await;
    rest(QUIET).await;

    // * its DISCONNECT asked and held behind what its broker does not read yet, that message's PUBREL
    // read then, and one of no message
    let (_, unwritten) = link.stall().await;
    let stopping = spawn(link.adapter.stop());

    rest(QUIET).await;
    assert!(!stopping.is_finished(), "its DISCONNECT unwritten");
    link.peer
        .write(&[0x62, 0x02, 0x00, 0x07, 0x62, 0x02, 0x00, 0x08])
        .await;
    rest(QUIET).await;

    let read = link.peer.read_on().await;

    link.peer.end().await;
    settled(stopping).await;
    patience(PATIENCE, unwritten).await.unwrap().ok();
    assert_eq!(read.end, ReadEnd::Fin, "its writing ended");
    assert_eq!(read.packets[0], [0x50, 0x02, 0x00, 0x07], "its PUBREC");
    assert_eq!(read.packets.last().unwrap(), &[0xE0, 0x00]);
    assert!(
        read.packets.iter().all(|packet| packet[0] != 0x70),
        "no PUBCOMP"
    );
    assert!(link.heard.messages().is_empty(), "nothing handed on");
    link.assert_no_down().await;
}

// spec 15.26
#[tokio::test]
async fn tells_its_link_taken_over_on_a_disconnect_of_0x8e_behind_a_pubrel_whose_pubcomp_its_broker_does_not_read()
 {
    let mut link = RawLink::up(false, AT_MOST_ONCE).await;
    let (_, unwritten) = link.stall().await;

    link.peer
        .write(&[0x62, 0x02, 0x00, 0x07, 0xE0, 0x01, 0x8E])
        .await;
    until(|| !link.heard.downs().is_empty()).await;
    assert_eq!(link.heard.downs(), vec![down(true)]);
    assert!(!link.adapter.is_linked(), "down");
    patience(PATIENCE, unwritten).await.unwrap().ok();
}

// spec 15.21
#[tokio::test]
async fn tells_its_link_taken_over_on_a_disconnect_of_0x8e_whatever_else_it_carries_a_session_expiry_interval_among_it()
 {
    // * judged by its code alone, which its broker closes behind ([MQTT-3.14.4-2]): a Session Expiry
    // Interval, which a broker never sends ([MQTT-3.14.2-2]), and a Reason String; a Property Length
    // past its body; a property no DISCONNECT has; one twice; a Reason String that is no UTF-8
    let cases: [&[u8]; 5] = [
        &[0x09, 0x11, 0, 0, 0, 0, 0x1F, 0x00, 0x01, b'n'],
        &[0x05],
        &[0x02, 0x24, 0x01],
        &[0x0A, 0x11, 0, 0, 0, 0, 0x11, 0, 0, 0, 0],
        &[0x05, 0x1F, 0x00, 0x02, 0xC3, 0x28],
    ];

    for behind in cases {
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let heard = heard_of(&adapter);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let mut bytes = vec![0xE0, u8::try_from(behind.len() + 1).unwrap(), 0x8E];

        bytes.extend_from_slice(behind);
        link.send(bytes);
        until(|| !heard.downs().is_empty()).await;
        assert_eq!(heard.downs(), vec![down(true)], "{behind:02X?}");
        assert!(!adapter.is_linked(), "{behind:02X?}: down");
        assert!(link.closed(PATIENCE).await, "{behind:02X?}: closed");
        assert_eq!(link.kinds(), vec![Kind::Connect], "{behind:02X?}");
        adapter.stop().await;
    }
}
