//! What every client does alike (spec 15.15, decision 0063), beside what [`client_life`] holds for
//! the four.

use super::*;
use crate::testing::client_life::{self, Clients, ConnectWith, ToldClock};
use crate::testing::rest;
use crate::transport::ServerListener;

// how many of its connections a server heard end cleanly
#[derive(Default)]
struct CleanEnds(AtomicUsize);

impl ServerListener for CleanEnds {
    fn on_close(&self, was_clean: bool, _connection_handle: &crate::ConnectionHandle) {
        if was_clean {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }
}

// clients beside a server that takes as many as a test asks
#[derive(Clone)]
struct Kit {
    port: u16,
    server: WebSocketTransportServer,
    clean: Arc<CleanEnds>,
    clock: SharedClock,
}

impl Kit {
    async fn started() -> Self {
        let server = WebSocketTransportServer::new(&WebSocketTransportServerOptions {
            maximum_connections: Some(100_000),
            maximum_connections_per_address: Some(100_000),
            ..WebSocketTransportServerOptions::default()
        })
        .unwrap();
        let clean = Arc::new(CleanEnds::default());

        server.listen(Arc::<CleanEnds>::clone(&clean));

        let bound = server
            .start(&TransportServerStartOptions {
                address: Some("127.0.0.1".to_owned()),
                port: Some(0),
                ..TransportServerStartOptions::default()
            })
            .await
            .unwrap();

        Self {
            port: bound.port,
            server,
            clean,
            clock: Arc::new(platform_clock().unwrap()),
        }
    }

    async fn stop(self) {
        self.server.stop().await.unwrap();
    }
}

impl Clients for Kit {
    type Client = WebSocketTransportClient;

    fn client(&self) -> WebSocketTransportClient {
        client_of(&WebSocketTransportClientOptions {
            clock: Some(Arc::clone(&self.clock)),
            ..WebSocketTransportClientOptions::default()
        })
    }

    fn connect(&self, client: &WebSocketTransportClient, with: ConnectWith) -> Connect {
        client.connect(&WebSocketTransportClientConnectOptions {
            signal: with.signal,
            timeout: with.timeout,
            ..to(self.port)
        })
    }

    fn held(&self) -> usize {
        self.server.clients().len()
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
    leaves_a_close_its_server_withholds_to_its_disconnect().await;
}

// the next upgrade of `listener`, answered, and nothing read of it
async fn upgraded(listener: &TcpListener) -> WebSocketStream<TcpStream> {
    patience(PATIENCE, async {
        let (socket, _) = listener.accept().await.unwrap();

        tokio_tungstenite::accept_hdr_async(socket, Heard(Arc::default()))
            .await
            .unwrap()
    })
    .await
    .unwrap()
}

// a reconnection cancelled while a disconnect of the connection it opened waits for its server
async fn leaves_a_close_its_server_withholds_to_its_disconnect() {
    let listener = TcpListener::bind((LOOPBACK, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let client = client();
    let connecting = spawn(settled(client.connect(&to(port))));
    let replaced = upgraded(&listener).await;

    connecting.await.unwrap().unwrap();

    let told = recorded(&client);
    let signal = CancellationToken::new();
    let reconnection = client
        .reconnect(&TransportClientReconnectOptions {
            maximum_attempts: Some(1),
            signal: Some(signal.clone()),
            ..TransportClientReconnectOptions::default()
        })
        .unwrap();
    let owned = client.clone();
    let closing = spawn(async move {
        client_life::opened(&owned).await;

        let closing = owned
            .disconnect(&TransportClientDisconnectOptions::default())
            .unwrap();

        signal.cancel();
        closing.await;
    });
    let mut withheld = upgraded(&listener).await;
    let cancelled = patience(PATIENCE, reconnection).await.unwrap();

    assert!(is_cancelled(&cancelled), "{cancelled:?}");
    assert!(is_state(&client, ReadyState::Closing), "closing still");
    assert!(told.closes().is_empty(), "no close told yet");
    assert_eq!(
        settled(client.connect(&to(port)))
            .await
            .unwrap_err()
            .to_string(),
        "the transport client is already closing"
    );

    // * its server reads on, which answers its Close
    let reading = spawn(async move { while let Some(Ok(_)) = withheld.next().await {} });

    patience(PATIENCE, closing).await.unwrap().unwrap();
    reading.await.unwrap();
    assert_eq!(told.closes(), [(true, false)], "one close");

    let again = spawn(settled(client.connect(&to(port))));
    let kept = upgraded(&listener).await;

    again.await.unwrap().unwrap();
    rest(Duration::from_secs(2)).await;
    assert!(is_state(&client, ReadyState::Open), "open, and stays so");
    assert_eq!(told.closes(), [(true, false)], "one close still");
    client.inner.drop_all();
    drop((replaced, kept));
}

#[tokio::test]
async fn fails_a_connect_whose_timeout_its_clock_cannot_arm_its_client_closed_its_server_never_reached()
 {
    let listener = TcpListener::bind((LOOPBACK, 0)).await.unwrap();
    let clock = ToldClock::over(Arc::new(platform_clock().unwrap()));

    clock.refuses();

    let kit = Kit {
        port: listener.local_addr().unwrap().port(),
        server: WebSocketTransportServer::new(&WebSocketTransportServerOptions::default()).unwrap(),
        clean: Arc::default(),
        clock,
    };

    client_life::fails_where_its_clock_arms_no_timeout(&kit).await;
    assert!(
        patience(Duration::from_millis(60), listener.accept())
            .await
            .is_err(),
        "no socket reached it, two seconds past the connect's failure"
    );
}

#[tokio::test]
async fn fails_a_connect_by_the_first_of_its_ends_to_come_cancelled_disposed_or_timed_out() {
    let stepping = stepping();
    let kit = Kit {
        clock: Arc::<SteppingClock>::clone(&stepping),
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
        .listen(Arc::new(client_life::CancelAsDrawn(signal.clone())));
    client_life::is_cancelled_as_it_opens(&kit, signal).await;
    kit.stop().await;
}

// ! met by chance alone: a round's dispose crosses the opening or it does not, and none may fail
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dispose_as_its_connect_opens_leaves_no_connection_open_behind_it() {
    let kit = Kit::started().await;
    let crossing = client_life::from_another_worker(&kit).await;

    // the ends of what measured a connect, heard before the rounds count theirs
    patience(PATIENCE, async {
        while kit.held() > 0 {
            rest(Duration::from_millis(2)).await;
        }
    })
    .await
    .unwrap();
    kit.clean.0.store(0, Ordering::SeqCst);

    let opened = client_life::is_crossed_by_its_dispose(&kit, (5_000, crossing)).await;
    let clean = kit.clean.0.load(Ordering::SeqCst);

    assert!(clean >= opened, "{clean} clean ends for {opened} opened");
    assert_eq!(kit.held(), 0, "none held");
    kit.stop().await;
}

#[tokio::test]
async fn refuses_a_text_message_before_it_goes_its_connection_kept() {
    let server = hearing(None).await;
    let client = client();
    let text = || TransportMessage {
        data: Bytes::from_static(b"text"),
        is_text: true,
        ..TransportMessage::default()
    };
    let words_of =
        |refused: Result<Sent, RouterError>| refused.err().map(|refused| refused.to_string());

    settled(client.connect(&to(server.port))).await.unwrap();

    let mut peer = server.next_upgraded().await;

    assert_eq!(
        words_of(client.send(text())).as_deref(),
        Some("a WebSocket connection carries envelopes, as bytes")
    );
    assert!(is_state(&client, ReadyState::Open), "kept");
    client
        .send(TransportMessage {
            data: Bytes::from_static(&[7]),
            ..TransportMessage::default()
        })
        .unwrap();
    assert_eq!(
        peer.next().await,
        Some(Message::Binary(Bytes::from_static(&[7]))),
        "the first to go"
    );
    drop(
        client
            .disconnect(&TransportClientDisconnectOptions {
                is_quick: Some(true),
                ..TransportClientDisconnectOptions::default()
            })
            .unwrap(),
    );
    assert!(
        !matches!(
            peer.next().await,
            Some(Message::Text(_) | Message::Binary(_))
        ),
        "and alone"
    );

    // * its state judged first
    assert_eq!(
        words_of(client.send(text())).as_deref(),
        Some("the transport client is closed, not open")
    );
}
