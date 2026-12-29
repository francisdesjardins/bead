//! The MQTT client's packet ordering, parser refusal, keep-alive and panic boundary. MQTT.js and
//! `MQTTnet` own these mechanisms on the other sides; these exercise Bead's Rust-native client.

use super::*;
use crate::testing::{hexadecimal, vectors};

#[tokio::test]
async fn prints_its_url_without_its_user_information_query_or_fragment() {
    let mut options = MqttBrokerAdapterOptions::new(
        "mqtt://broker.example:1883/mqtt?token=sentinel#sentinel",
        ID,
    );
    let shown = format!("{options:?}");

    assert!(shown.contains("broker.example"));
    assert!(!shown.contains("sentinel"));
    options.url = "mqtt://ada:sentinel@broker.example/".to_owned();
    let shown = format!("{options:?}");

    assert!(shown.contains("(holds user information)"));
    assert!(!shown.contains("sentinel"));
}

#[tokio::test]
async fn prints_no_password_nor_its_provider() {
    let script = script().await;
    let options = options_of(&script);
    let shown = format!("{options:?}");

    assert!(
        shown.contains("has_password: true"),
        "the presence of a password is visible"
    );
    assert!(!shown.contains(PASSWORD), "its password is not printed");
    assert!(!shown.contains("runtime:"), "its runtime stays opaque");

    let adapter = adapter_of(&options);
    let shown = format!("{adapter:?}");

    assert_eq!(
        shown, "MqttBrokerAdapter { id: \"ada\", url: \"127.0.0.1\", .. }",
        "its adapter identifies the link without its authentication"
    );
    adapter.stop().await;

    let mut options = options;

    options.password = None;
    options.password_provider = Some(provider_of(|_signal| {
        Box::pin(async { Ok(PASSWORD.to_owned()) })
    }));

    let shown = format!("{options:?}");

    assert!(
        shown.contains("has_password_provider: true"),
        "its provider is named by its presence"
    );
    assert!(
        !shown.contains(PASSWORD),
        "its provider's secret is not printed"
    );
    script.dispose();
}

#[tokio::test]
async fn fails_its_start_on_a_disconnect_or_another_packet_before_its_connack() {
    // * each with a CONNACK and a PUBLISH to its inbox right behind it, which put no link up
    for (packet, reason) in [
        (disconnect(0x87), "DISCONNECT 0x87, Not authorized"),
        // * a Property Length past its body, unread
        (
            vec![0xE0, 0x02, 0x8E, 0x05],
            "DISCONNECT 0x8E, Session taken over",
        ),
        (vec![0xE0, 0x00], "DISCONNECT 0x00, Normal disconnection"),
        (pingresp(), "its broker sent another packet first"),
        (inbox_publish(9), "its broker sent another packet first"),
    ] {
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let heard = heard_of(&adapter);
        let starting = adapter.start(BrokerStart::default());
        let link = script.link(PATIENCE).await.unwrap();

        link.send([packet, connack(&Connack::default()), inbox_publish(9)].concat());

        let failure = crate::testing::patience(PATIENCE, starting)
            .await
            .unwrap()
            .unwrap_err();

        assert_eq!(
            message_of(&failure),
            format!("the link of ada ended before its CONNACK: {reason}"),
            "the packet refuses its start"
        );
        assert!(!adapter.is_linked(), "it never links");
        assert!(link.closed(PATIENCE).await, "its connection ends");
        assert_eq!(link.kinds(), vec![Kind::Connect], "no DISCONNECT");
        rest(Duration::from_millis(100)).await;
        assert!(heard.downs().is_empty(), "an unopened link reports no loss");
        assert!(heard.messages().is_empty(), "nothing handed on");
        adapter.stop().await;
        script.dispose();
    }
}

// spec 15.29
#[tokio::test]
async fn loses_its_link_no_disconnect_on_a_packet_too_short_for_its_packet_identifier_or_of_a_packet_identifier_of_0()
 {
    let packets: Vec<serde_json::Value> = vectors::of("mqttMalformed").unwrap();
    let mut kept = Vec::new();

    for packet in packets {
        let bytes = hexadecimal::bytes_of(packet["bytes"].as_str().unwrap()).unwrap();
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let heard = heard_of(&adapter);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

        // * a PUBLISH to its inbox behind it in one write, never handed on
        link.send([&*bytes, b"\x30\x0e\x00\x0abead/i/ada\x00\x78"].concat());
        until(|| !heard.downs().is_empty() || !heard.messages().is_empty()).await;

        if heard.downs().len() != 1 || !heard.messages().is_empty() || adapter.is_linked() {
            kept.push(packet["name"].to_string());
        }

        assert!(link.of(Kind::Disconnect).is_empty(), "no DISCONNECT");
        adapter.stop().await;
        script.dispose();
    }

    assert_eq!(
        kept,
        Vec::<String>::new(),
        "the packets that left it a link"
    );
}

#[tokio::test]
async fn loses_its_link_on_a_second_connack_or_a_malformed_packet() {
    for packet in [connack(&Connack::default()), vec![0x41, 0x02, 0, 1]] {
        let script = script().await;
        let adapter = adapter_of(&options_of(&script));
        let heard = heard_of(&adapter);
        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;

        link.send(packet);
        until(|| !heard.downs().is_empty()).await;
        assert_eq!(
            heard.downs(),
            vec![down(false)],
            "the invalid packet loses its link once"
        );
        assert!(
            !adapter.is_linked(),
            "not linked after its protocol refusal"
        );
        assert!(link.closed(PATIENCE).await, "its connection ends");
        assert!(
            link.of(Kind::Disconnect).is_empty(),
            "no clean DISCONNECT on its failed connection"
        );
        adapter.stop().await;
        script.dispose();
    }
}

// spec 15.26
#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "each case of the sentence played on a link of its own, as the other sides play it"
)]
async fn loses_its_link_once_its_pingreq_has_no_pingresp_within_half_its_keep_alive_in_force() {
    use crate::testing::SteppingClock;

    // * its Keep Alive in force 2 seconds in each: its own, the shorter Server Keep Alive, its own
    // under 0, on the clock its timers run on
    for (keep_alive, server_keep_alive) in [(2, None), (30, Some(2)), (2, Some(0))] {
        let case =
            format!("a Keep Alive of {keep_alive}, a Server Keep Alive of {server_keep_alive:?}");
        let script = script().await;
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let mut options = options_of(&script);

        options.keep_alive = Some(Duration::from_secs(keep_alive));
        options.clock = Some(Arc::<SteppingClock>::clone(&clock));

        let adapter = adapter_of(&options);
        let heard = heard_of(&adapter);
        let link = link_up(
            (&adapter, &script),
            (
                &Connack {
                    server_keep_alive,
                    ..Connack::default()
                },
                None,
            ),
        )
        .await;

        until(|| clock.dues().contains(&Duration::from_secs(2))).await;
        clock.advance(Duration::from_secs(2)).await;
        link.next(Some(Kind::Pingreq), PATIENCE)
            .await
            .expect("its PINGREQ at its Keep Alive in force");

        // * its link lost at half its Keep Alive in force after its PINGREQ, not before
        clock.advance(Duration::from_millis(999)).await;
        assert!(
            heard.downs().is_empty(),
            "its unanswered PINGREQ waits half its Keep Alive in force: {case}"
        );
        assert!(adapter.is_linked(), "linked: {case}");
        clock.advance(Duration::from_millis(1)).await;
        until(|| !heard.downs().is_empty()).await;
        assert_eq!(
            heard.downs(),
            vec![down(false)],
            "an unanswered PINGREQ loses its link: {case}"
        );
        assert!(!adapter.is_linked(), "down: {case}");
        assert!(
            link.closed(PATIENCE).await,
            "the unanswered socket ends: {case}"
        );
        assert!(
            link.of(Kind::Disconnect).is_empty(),
            "no DISCONNECT after its keep-alive refusal: {case}"
        );
        assert_eq!(
            heard.downs(),
            vec![down(false)],
            "its down told once: {case}"
        );
        adapter.stop().await;
        script.dispose();
    }

    // * a SUBSCRIBE and two QoS 1 PUBLISHes awaiting, one each side of it: its link told down
    // first, then each failed in the loss's words, none in a refusal's
    {
        let script = script().await;
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let mut options = options_of(&script);

        options.keep_alive = Some(Duration::from_secs(2));
        options.clock = Some(Arc::<SteppingClock>::clone(&clock));

        let adapter = adapter_of(&options);
        let entries: Arc<Mutex<Vec<String>>> = Arc::default();

        adapter.listen(Arc::new(Logging(Arc::clone(&entries))));

        let link = link_up((&adapter, &script), (&Connack::default(), None)).await;
        let noted = |call: BoxFuture<Result<(), BrokerError>>| {
            let entries = Arc::clone(&entries);

            spawn(async move {
                let outcome = match call.await {
                    Ok(()) => "settled".to_owned(),
                    Err(failed) => format!("failed: {failed}"),
                };

                entries.lock().unwrap().push(outcome);
            })
        };
        let published = |payload: u8| -> BoxFuture<Result<(), BrokerError>> {
            let publishing = adapter.publish(publication(topic(&["bead", "i", "bob"]), &[payload]));

            Box::pin(async move { publishing.await.map(|_published| ()) })
        };
        let before = noted(published(1));

        link.next(Some(Kind::Publish), PATIENCE).await.unwrap();

        let subscribing = noted(adapter.subscribe(&name(), BrokerSubscription::default()));

        link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();

        let after = noted(published(2));

        link.next(Some(Kind::Publish), PATIENCE).await.unwrap();
        until(|| clock.dues().contains(&Duration::from_secs(2))).await;
        clock.advance(Duration::from_secs(2)).await;
        link.next(Some(Kind::Pingreq), PATIENCE)
            .await
            .expect("its PINGREQ");
        clock.advance(Duration::from_secs(1)).await;

        for call in [before, subscribing, after] {
            crate::testing::patience(Duration::from_secs(10), call)
                .await
                .expect("settled within ten seconds")
                .unwrap();
        }

        let entries = entries.lock().unwrap().clone();

        assert_eq!(entries.len(), 4, "its down and three failures: {entries:?}");
        assert_eq!(
            entries.first().map(String::as_str),
            Some("down"),
            "down first"
        );

        for line in entries.iter().skip(1) {
            assert!(
                line.starts_with("failed: ") && !line.contains("refused"),
                "failed in the loss's words: {line}"
            );
        }

        adapter.stop().await;
        script.dispose();
    }

    // * a server's start on an up link, its SUBACK withheld: told down, then started, nothing
    // reported
    {
        let script = script().await;
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let mut options = options_of(&script);

        options.keep_alive = Some(Duration::from_secs(2));
        options.clock = Some(Arc::<SteppingClock>::clone(&clock));

        let participant = BrokerParticipant::new(
            Arc::new(adapter_of(&options)),
            &BrokerParticipantOptions {
                heartbeat: Some(NEVER),
                ..BrokerParticipantOptions::default()
            },
        )
        .unwrap();
        let server = participant
            .server(&BrokerTransportServerOptions::new(["interop"]))
            .unwrap();
        let told = told_by(&participant);
        let reported: Arc<Mutex<Vec<String>>> = Arc::default();
        let hearing = Arc::clone(&reported);

        participant.on_error(Arc::new(move |error: &RouterError| {
            hearing.lock().unwrap().push(error.to_string());
        }));

        let linking = spawn(participant.start());
        let link = script.link(PATIENCE).await.unwrap();

        link.send(connack(&Connack::default()));
        suback_of(&link, 1).await;
        linking.await.unwrap().unwrap();

        let starting = spawn(server.start());

        link.next(Some(Kind::Subscribe), PATIENCE).await.unwrap();
        until(|| clock.dues().contains(&Duration::from_secs(2))).await;
        clock.advance(Duration::from_secs(2)).await;
        link.next(Some(Kind::Pingreq), PATIENCE)
            .await
            .expect("its PINGREQ");
        clock.advance(Duration::from_secs(1)).await;
        crate::testing::patience(Duration::from_secs(10), starting)
            .await
            .expect("settled within ten seconds")
            .unwrap()
            .expect("started");
        assert_eq!(
            *told.lock().unwrap(),
            ["link up", "link down"],
            "down, then started"
        );
        assert_eq!(
            *reported.lock().unwrap(),
            Vec::<String>::new(),
            "nothing reported"
        );
        participant.dispose().await;
        script.dispose();
    }
}

// what an adapter tells of its link, written down beside each call's settlement
struct Logging(Arc<Mutex<Vec<String>>>);

impl BrokerListener for Logging {
    fn on_message(&self, _message: &BrokerMessage) {}

    fn on_down(&self, _down: BrokerDown) {
        self.0.lock().unwrap().push("down".to_owned());
    }
}

#[tokio::test]
async fn catches_a_password_provider_s_panic_as_it_is_called_or_polled_before_any_socket_opens() {
    let script = script().await;

    for provider in [
        provider_of(|_signal| panic!("the vault panics")),
        provider_of(|_signal| Box::pin(async { panic!("the vault panics") })),
    ] {
        let mut options = options_of(&script);

        options.password = None;
        options.password_provider = Some(provider);

        let adapter = adapter_of(&options);
        let failure = adapter.start(BrokerStart::default()).await.unwrap_err();

        assert_eq!(
            message_of(&failure),
            "the password provider failed",
            "the panic fails its start"
        );
        assert!(
            std::error::Error::source(&failure)
                .is_some_and(|cause| cause.to_string().contains("the vault panics")),
            "its panic is the cause: {failure:?}"
        );
        assert!(!adapter.is_linked(), "no link opens");
        adapter.stop().await;
    }

    assert!(
        script.link(Duration::from_millis(50)).await.is_err(),
        "no CONNECT reaches its broker"
    );
    script.dispose();
}
