//! What every client does alike (spec 15.15, decision 0063), and what this one does where its clock
//! arms none of its waits, beside what [`client_life`] holds for the four.

use super::*;
use crate::http::peer::Started;
use crate::testing::client_life::{self, Clients, ConnectWith, REFUSAL, ToldClock, spun};
use crate::testing::platform_clock;
use crate::transport::ServerTransport;

// clients that do not listen, beside a server that takes as many as a test asks
#[derive(Clone)]
struct Kit {
    port: u16,
    server: Option<Arc<Started>>,
    clock: SharedClock,
}

impl Kit {
    async fn started() -> Self {
        let server = started(&HttpTransportServerOptions {
            maximum_connections: Some(100_000),
            maximum_connections_per_address: Some(100_000),
            ..HttpTransportServerOptions::default()
        })
        .await;

        Self {
            port: server.port,
            server: Some(Arc::new(server)),
            clock: Arc::new(platform_clock().expect("a clock")),
        }
    }

    fn closed_clean(&self) -> usize {
        self.server.as_ref().map_or(0, |server| {
            server
                .recorder
                .told()
                .closes
                .iter()
                .filter(|(was_clean, _)| *was_clean)
                .count()
        })
    }

    async fn stop(self) {
        if let Some(server) = &self.server {
            server.stop().await;
        }
    }
}

impl Clients for Kit {
    type Client = HttpTransportClient;

    fn client(&self) -> HttpTransportClient {
        client_of(&HttpTransportClientOptions {
            clock: Some(Arc::clone(&self.clock)),
            ..not_listening()
        })
    }

    fn connect(&self, client: &HttpTransportClient, with: ConnectWith) -> Connect {
        client.connect(&HttpTransportClientConnectOptions {
            signal: with.signal,
            timeout: with.timeout,
            ..to(self.port)
        })
    }

    fn held(&self) -> usize {
        self.server
            .as_ref()
            .map_or(0, |server| server.server.clients().len())
    }

    // past Node's check and Kestrel's heartbeat, a second each, as every side's twin waits
    fn rested(&self) -> BoxFuture<()> {
        Box::pin(rest(Duration::from_secs(2)))
    }
}

#[tokio::test]
async fn tells_reconnect_once_its_client_is_reconnecting_a_send_a_disconnect_a_connect_and_a_second_reconnect_its_listener_asks_are_refused_and_no_close_is_told()
 {
    let kit = Kit::started().await;

    client_life::is_reconnecting_as_reconnect_is_told(&kit).await;
    kit.stop().await;
}

#[tokio::test]
async fn a_dispose_made_by_a_listener_of_reconnect_leaves_its_client_closed_the_reconnection_cancelled()
 {
    let kit = Kit::started().await;

    client_life::is_disposed_as_reconnect_is_told(&kit).await;
    kit.stop().await;
}

#[tokio::test]
async fn closes_what_the_last_attempt_of_a_reconnection_opened_as_it_was_ended_and_nothing_its_client_opened_since()
 {
    let kit = Kit::started().await;

    client_life::closes_what_its_last_attempt_opened(&kit, (1, true)).await;
    kit.stop().await;
}

// a clock that arms no timer, over the platform's
fn refusing() -> SharedClock {
    let clock = ToldClock::over(Arc::new(platform_clock().expect("a clock")));

    clock.refuses();

    clock
}

#[tokio::test]
async fn fails_a_connect_whose_timeout_its_clock_cannot_arm_its_client_closed_its_server_never_reached()
 {
    let listener = TcpListener::bind((HOST, 0)).await.unwrap();
    let kit = Kit {
        port: listener.local_addr().unwrap().port(),
        server: None,
        clock: refusing(),
    };

    client_life::fails_where_its_clock_arms_no_timeout(&kit).await;
    assert!(
        patience(WHILE, listener.accept()).await.is_err(),
        "no socket reached it, two seconds past the connect's failure"
    );
}

// a server that draws a connection, answers each send busy, and each listen as `listened` says
fn waiting_on(listened: Option<Answer>) -> ScriptOptions {
    ScriptOptions {
        responder: Some(Arc::new(move |call: &Call| {
            let is_drawn = call.field(CONNECTION_TOKEN_HEADER).is_some();

            match call.method.as_str() {
                "GET" => listened.clone(),
                "POST" if is_drawn => {
                    Some(refusal(503, HTTP_REFUSALS.busy).with("retry-after", "1"))
                }
                "POST" => Some(drawn(call.field(LISTEN_HEADER).is_some())),
                _ => Some(Answer::of(204)),
            }
        })),
        ..ScriptOptions::default()
    }
}

#[tokio::test]
async fn loses_its_connection_when_its_clock_arms_none_of_its_waits_what_the_clock_refused_told_before_its_close()
 {
    let mut lost = Vec::new();

    for (wait, is_listening, listened) in [
        ("its pause after a listen", true, Some(Answer::of(204))),
        ("its inactivity timeout", true, None),
        ("its wait after a busy", false, None),
    ] {
        let fake = fake_of(&waiting_on(listened)).await;
        let client = client_of(&HttpTransportClientOptions {
            clock: Some(refusing()),
            is_listening: Some(is_listening),
            pause: Some(Duration::from_millis(50)),
            ..HttpTransportClientOptions::default()
        });
        let told = recorded(&client);

        settled(client.connect(&HttpTransportClientConnectOptions {
            timeout: Some(NEVER),
            ..to(fake.port)
        }))
        .await
        .expect("its connect arms nothing");

        if !is_listening {
            within(sending(&client, cancel(1)))
                .await
                .expect("settled, as any whose connection drops");
        }

        told.closed(1).await;
        lost.push((wait, client, told, fake));
    }

    rest(Duration::from_secs(2)).await;

    for (wait, client, told, fake) in lost {
        assert_eq!(
            told.events(),
            [format!("error {REFUSAL}"), "close false false".to_owned()],
            "{wait}"
        );
        assert_eq!(client.ready_state(), ReadyState::Closed, "{wait}");
        assert_eq!(
            fake.methods()
                .iter()
                .filter(|method| *method != "DELETE")
                .count(),
            2,
            "no listen nor send after it, {wait}"
        );
    }
}

#[tokio::test]
async fn fails_a_connect_by_the_first_of_its_ends_to_come_cancelled_disposed_or_timed_out() {
    let stepping = stepping();
    let kit = Kit {
        clock: on_clock(&stepping),
        ..Kit::started().await
    };

    client_life::fails_by_the_first_of_its_ends(&kit, &stepping).await;

    let told = ToldClock::over(Arc::clone(&kit.clock));
    let kit = Kit {
        clock: Arc::<ToldClock>::clone(&told),
        ..kit
    };

    client_life::fails_disposed_by_its_clock(&kit, &told).await;
    kit.stop().await;
}

#[tokio::test]
async fn fails_a_connect_cancelled_as_it_opens_its_client_closed_and_never_opens_past_its_cancel() {
    let kit = Kit::started().await;
    let signal = CancellationToken::new();

    kit.server
        .as_ref()
        .expect("a server")
        .server
        .listen(Arc::new(client_life::CancelAsDrawn(signal.clone())));
    client_life::is_cancelled_as_it_opens(&kit, signal).await;
    kit.stop().await;
}

// ! met by chance alone, where the client's lock is held as both reach it: none may fail
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dispose_as_its_connect_opens_leaves_no_connection_open_behind_it() {
    let kit = Kit::started().await;
    let crossing = |round: usize, client: HttpTransportClient| {
        let held = client.clone();
        let holding = spawn(async move {
            let state = locked(&held.inner.state);

            spun(Duration::from_millis(6));
            drop(state);
        });
        // * queued on the lock before the connect's answer in every other round
        let disposing = spawn(async move {
            if round.is_multiple_of(2) {
                spun(Duration::from_millis(3));
            }

            client.dispose().await
        });

        async move {
            holding.await.expect("joined");
            disposing.await.expect("joined").expect("disposed");
        }
    };
    let opened = client_life::is_crossed_by_its_dispose(&kit, (100, crossing)).await;
    let clean = kit.closed_clean();

    assert!(clean >= opened, "{clean} clean ends for {opened} opened");
    assert_eq!(kit.held(), 0, "none held");
    kit.stop().await;
}

#[tokio::test]
async fn refuses_a_text_message_before_it_goes_its_connection_kept() {
    let faked = connected(fake().await, &not_listening()).await;
    // the text judged ahead of its credential
    let text = || TransportMessage {
        credential: Some(" padded".to_owned()),
        is_text: true,
        ..request(1)
    };
    let words_of =
        |refused: Result<Sent, RouterError>| refused.err().map(|refused| refused.to_string());

    assert_eq!(
        words_of(faked.client.send(text())).as_deref(),
        Some("an HTTP exchange carries one envelope, as bytes")
    );
    assert_eq!(faked.client.ready_state(), ReadyState::Open, "kept");

    let bytes = sending(&faked.client, request(2));
    let call = faked.fake.call_of(1).await;

    assert_eq!(call.body, envelope_of(REQUEST, (2, 0)), "the first to go");
    call.answer(&Answer::of(204));
    within(bytes).await.expect("handed over");
    assert_eq!(faked.fake.count(), 2, "and alone");

    // * its state judged first
    disconnected(&faked.client, &quick()).await;
    assert_eq!(
        words_of(faked.client.send(text())).as_deref(),
        Some("the transport client is closed, not open")
    );
}
