//! The WebSocket client's `tls` (spec 15.39), the twins of `websocket-transport-client.test.ts`'s
//! and `WebSocketTransportClientTests`': the test kit's TLS front before the transport's own server
//! in the clear, under Bead's test PKI.

use rustls::ProtocolVersion;

use super::*;
use crate::router::types::ConnectionHandle;
use crate::testing::tls::{PkiLeaf, PkiServerOptions, TlsFront, pki, pki_client};
use crate::transport::ServerListener;

// what the transport's own server heard: each message, and the connection it came on
#[derive(Default)]
struct Heard {
    messages: Mutex<Vec<(Bytes, ConnectionHandle)>>,
}

impl ServerListener for Heard {
    fn on_message(&self, message: TransportMessage, connection_handle: &ConnectionHandle) {
        self.messages
            .lock()
            .unwrap()
            .push((message.data, Arc::clone(connection_handle)));
    }
}

// the transport's own server, in the clear on the loopback, and what it heard
struct Served {
    server: WebSocketTransportServer,
    port: u16,
    heard: Arc<Heard>,
}

async fn served() -> Served {
    let server = WebSocketTransportServer::new(&WebSocketTransportServerOptions {
        close_timeout: Some(Duration::from_millis(100)),
        ..WebSocketTransportServerOptions::default()
    })
    .unwrap();
    let heard = Arc::new(Heard::default());

    server.listen(Arc::<Heard>::clone(&heard));

    let TransportServerAddress { port, .. } = patience(
        PATIENCE,
        server.start(&TransportServerStartOptions {
            address: Some(LOOPBACK.to_owned()),
            find_open_port: Some(true),
            ..TransportServerStartOptions::default()
        }),
    )
    .await
    .unwrap()
    .unwrap();

    Served {
        server,
        port,
        heard,
    }
}

async fn front_of(served: &Served, options: &PkiServerOptions) -> TlsFront {
    TlsFront::to(served.port, options).await.unwrap()
}

fn highest(version: ProtocolVersion) -> PkiServerOptions {
    PkiServerOptions {
        highest: Some(version),
        ..PkiServerOptions::default()
    }
}

fn secured_to(port: u16) -> WebSocketTransportClientConnectOptions {
    WebSocketTransportClientConnectOptions {
        secured: Some(true),
        ..to(port)
    }
}

fn tls_client(tls: &TlsOptions) -> WebSocketTransportClient {
    client_of(&WebSocketTransportClientOptions {
        tls: Some(tls.clone()),
        ..WebSocketTransportClientOptions::default()
    })
}

// the PKI's `certificate` and `key`, its authorities `authorities`, each a file of it where given
fn tls_of(
    (authorities, certificate): (Option<&str>, Option<&str>),
    key: Option<&str>,
) -> TlsOptions {
    TlsOptions {
        authorities: authorities.map(|name| pki(name).unwrap()),
        certificate: certificate.map(|name| pki(name).unwrap()),
        key: key.map(|name| pki(name).unwrap()),
    }
}

// one envelope each way on `client`'s open connection, through whatever is before `served`
async fn round_trip(client: &WebSocketTransportClient, served: &Served) {
    let recorder = recorded(client);

    client.send(binary(b"hello")).unwrap();

    let (data, handle) = patience(PATIENCE, async {
        loop {
            let first = served.heard.messages.lock().unwrap().first().cloned();

            if let Some(first) = first {
                return first;
            }

            crate::testing::rest(Duration::from_millis(2)).await;
        }
    })
    .await
    .unwrap();

    assert_eq!(data, Bytes::from_static(b"hello"), "heard by its server");
    served.server.send(binary(b"again"), &handle).unwrap();
    patience(PATIENCE, async {
        while recorder.messages().is_empty() {
            crate::testing::rest(Duration::from_millis(2)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        recorder.messages(),
        vec![Bytes::from_static(b"again")],
        "heard by its client"
    );
}

// spec 15.39
#[tokio::test]
async fn connects_presenting_a_client_certificate_under_an_intermediate_to_a_server_that_requires_one_trusting_the_server_by_the_authorities_it_is_given_over_tls_1_2_and_tls_1_3()
 {
    for version in [ProtocolVersion::TLSv1_2, ProtocolVersion::TLSv1_3] {
        let served = served().await;
        let front = front_of(&served, &highest(version)).await;
        // * root.pem its authorities, client-chain.pem its certificate and its intermediate
        let client = tls_client(&pki_client().unwrap());

        settled(client.connect(&secured_to(front.port())))
            .await
            .unwrap();
        assert!(client.is_secure(), "{version:?}: secure");
        round_trip(&client, &served).await;
        assert_eq!(front.versions(), vec![version], "{version:?}: its version");
        client.inner.drop_all();
        patience(PATIENCE, served.server.stop())
            .await
            .unwrap()
            .unwrap();
    }
}

// spec 15.39
#[tokio::test]
async fn fails_its_connect_presenting_a_client_certificate_its_server_does_not_trust_or_none_over_tls_1_2_and_tls_1_3()
 {
    for version in [ProtocolVersion::TLSv1_2, ProtocolVersion::TLSv1_3] {
        let served = served().await;
        let front = front_of(&served, &highest(version)).await;

        for tls in [
            tls_of(
                (Some("root.pem"), Some("stranger-client.pem")),
                Some("stranger-client.key"),
            ),
            tls_of((Some("root.pem"), None), None),
        ] {
            let client = tls_client(&tls);
            let outcome = settled(client.connect(&secured_to(front.port()))).await;

            assert!(outcome.is_err(), "{version:?}: failed, {outcome:?}");
            assert!(
                !is_state(&client, ReadyState::Open),
                "{version:?}: not open"
            );
            client.inner.drop_all();
        }

        assert!(
            served.heard.messages.lock().unwrap().is_empty(),
            "nothing heard"
        );
        patience(PATIENCE, served.server.stop())
            .await
            .unwrap()
            .unwrap();
    }
}

// spec 15.39
#[tokio::test]
async fn fails_its_connect_to_a_server_under_no_authority_it_trusts_given_or_of_its_platform() {
    let served = served().await;
    // a server under the stranger root, judged by the root alone
    let stranger = front_of(
        &served,
        &PkiServerOptions {
            is_stranger: Some(true),
            ..PkiServerOptions::default()
        },
    )
    .await;
    let client = tls_client(&pki_client().unwrap());
    let outcome = settled(client.connect(&secured_to(stranger.port()))).await;

    assert!(outcome.is_err(), "given: {outcome:?}");
    client.inner.drop_all();

    // a server under the root, judged by the platform's roots, which know no root of Bead's
    let front = front_of(&served, &PkiServerOptions::default()).await;
    let client = tls_client(&tls_of(
        (None, Some("client-chain.pem")),
        Some("client.key"),
    ));
    let outcome = settled(client.connect(&secured_to(front.port()))).await;

    assert!(outcome.is_err(), "of its platform: {outcome:?}");
    client.inner.drop_all();
    patience(PATIENCE, served.server.stop())
        .await
        .unwrap()
        .unwrap();
}

// spec 15.39
#[tokio::test]
async fn connects_to_a_server_by_a_host_its_certificate_names_and_fails_its_connect_by_one_it_does_not()
 {
    let trusting = tls_of((Some("root.pem"), None), None);

    for version in [ProtocolVersion::TLSv1_2, ProtocolVersion::TLSv1_3] {
        // * each leaf names one host alone, which takes it, and the other host of the same front
        // refuses it
        for (leaf, named, other) in [
            (PkiLeaf::Named, "localhost", LOOPBACK),
            (PkiLeaf::Addressed, LOOPBACK, "localhost"),
        ] {
            let served = served().await;
            let front = front_of(
                &served,
                &PkiServerOptions {
                    leaf: Some(leaf),
                    requires_certificate: Some(false),
                    ..highest(version)
                },
            )
            .await;
            let taken = tls_client(&trusting);

            settled(taken.connect(&WebSocketTransportClientConnectOptions {
                secured: Some(true),
                ..WebSocketTransportClientConnectOptions::new(named, front.port())
            }))
            .await
            .unwrap();
            assert!(taken.is_secure(), "{version:?} {named}: secure");
            taken.inner.drop_all();

            let refused = tls_client(&trusting);
            let outcome = settled(refused.connect(&WebSocketTransportClientConnectOptions {
                secured: Some(true),
                ..WebSocketTransportClientConnectOptions::new(other, front.port())
            }))
            .await;

            assert!(outcome.is_err(), "{version:?} {other}: failed, {outcome:?}");
            assert!(
                !is_state(&refused, ReadyState::Open),
                "{version:?} {other}: not open"
            );
            refused.inner.drop_all();
            patience(PATIENCE, served.server.stop())
                .await
                .unwrap()
                .unwrap();
        }
    }
}

// spec 15.39
#[tokio::test]
async fn connects_in_the_clear_with_tls_given_which_a_secured_connect_alone_uses() {
    let served = served().await;
    let client = tls_client(&pki_client().unwrap());

    settled(client.connect(&to(served.port))).await.unwrap();
    assert!(is_state(&client, ReadyState::Open), "open");
    round_trip(&client, &served).await;
    client.inner.drop_all();
    patience(PATIENCE, served.server.stop())
        .await
        .unwrap()
        .unwrap();
}

// spec 15.39
#[tokio::test]
async fn refuses_tls_beside_what_it_is_given_that_keeps_a_tls_of_its_own() {
    let refused = WebSocketTransportClient::new(&WebSocketTransportClientOptions {
        client_config: Some(crate::testing::tls::client_config().unwrap()),
        tls: Some(pki_client().unwrap()),
        ..WebSocketTransportClientOptions::default()
    })
    .unwrap_err();

    assert_eq!(
        refused.message(),
        "tls is refused beside a client_config, which keeps a TLS of its own",
        "refused"
    );

    // * and one that does not read, as it is built
    let refused = WebSocketTransportClient::new(&WebSocketTransportClientOptions {
        tls: Some(tls_of((None, Some("client-chain.pem")), None)),
        ..WebSocketTransportClientOptions::default()
    })
    .unwrap_err();

    assert_eq!(
        refused.message(),
        "a TLS client certificate is given with its key, and a key with its certificate",
        "unpaired"
    );
}

// a client of `options` whose resolver answers 127.0.0.1 and records each name it is asked
fn loopback_resolving(
    asked: &Arc<Mutex<Vec<String>>>,
    options: &WebSocketTransportClientOptions,
) -> WebSocketTransportClient {
    let runtime = platform::socket_runtime_of(None, "a test's client").unwrap();
    let platform: SharedClock = Arc::new(platform_clock().unwrap());

    WebSocketTransportClient::resolving(
        (runtime, platform),
        Some(crate::net::racing::recording_loopback(asked)),
        options,
    )
    .unwrap()
}

// a front under the leaf that names `localhost` alone, asking no client certificate
async fn named_front_to(port: u16) -> TlsFront {
    TlsFront::to(
        port,
        &PkiServerOptions {
            leaf: Some(PkiLeaf::Named),
            requires_certificate: Some(false),
            ..PkiServerOptions::default()
        },
    )
    .await
    .unwrap()
}

// spec 13.4, 15.39; RFC 6066 §3
#[tokio::test]
async fn connects_over_tls_naming_its_host_without_its_final_dot() {
    let server = hearing(None).await;
    let trusting = WebSocketTransportClientOptions {
        tls: Some(tls_of((Some("root.pem"), None), None)),
        ..WebSocketTransportClientOptions::default()
    };
    let dotted = |host: &str, port| WebSocketTransportClientConnectOptions {
        secured: Some(true),
        ..WebSocketTransportClientConnectOptions::new(host, port)
    };

    // * `localhost.` is off the loopback, so a resolver is asked, which answers the loopback; the
    // leaf names `localhost` alone, which the handshake checked
    {
        let front = named_front_to(server.port).await;
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let client = loopback_resolving(&asked, &trusting);

        settled(client.connect(&dotted("localhost.", front.port())))
            .await
            .unwrap();

        let hosts: Vec<Option<String>> = server
            .heard
            .lock()
            .unwrap()
            .iter()
            .map(|request| {
                request
                    .headers()
                    .get("host")
                    .and_then(|host| host.to_str().ok())
                    .map(str::to_owned)
            })
            .collect();

        assert_eq!(
            (
                client.is_secure(),
                asked.lock().unwrap().clone(),
                front.server_names(),
                front.piped(),
                hosts,
            ),
            (
                true,
                vec!["localhost.".to_owned()],
                vec!["localhost".to_owned()],
                1,
                vec![Some(format!("localhost.:{}", front.port()))],
            ),
            "named localhost, its Host as read"
        );
        client.inner.drop_all();
    }

    // * a name the leaf does not hold refused on it, the front reading no upgrade
    {
        let front = named_front_to(server.port).await;
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let client = loopback_resolving(&asked, &trusting);
        let refused = settled(client.connect(&dotted("other.localhost.", front.port()))).await;

        patience(PATIENCE, front.ended(1)).await.unwrap();
        assert!(
            matches!(&refused, Err(error) if crate::testing::tls::is_refused_for_its_name(error)),
            "refused for its name: {refused:?}"
        );
        assert_eq!(
            (
                front.server_names(),
                front.piped(),
                server.heard.lock().unwrap().len()
            ),
            (vec!["other.localhost".to_owned()], 0, 1),
            "no upgrade read"
        );
        client.inner.drop_all();
    }

    // * its defaults, the platform's roots, which hold no test root: the leaf names `localhost`, so
    // its connect fails on the chain, never the name
    {
        let front = named_front_to(server.port).await;
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let client = loopback_resolving(&asked, &WebSocketTransportClientOptions::default());
        let refused = settled(client.connect(&dotted("localhost.", front.port()))).await;

        patience(PATIENCE, front.ended(1)).await.unwrap();
        assert!(
            matches!(&refused, Err(error) if !crate::testing::tls::is_refused_for_its_name(error)),
            "refused on its chain: {refused:?}"
        );
        assert_eq!(
            (
                asked.lock().unwrap().clone(),
                front.server_names(),
                front.piped(),
                server.heard.lock().unwrap().len()
            ),
            (
                vec!["localhost.".to_owned()],
                vec!["localhost".to_owned()],
                0,
                1
            ),
            "named localhost by its defaults"
        );
        client.inner.drop_all();
    }
}

// spec 13.4, 15.2
#[tokio::test]
async fn opens_over_wss_on_the_loopback_behind_a_server_that_prefers_http_2_and_upgrades_over_http_1_1()
 {
    let mut config = rustls::ServerConfig::clone(
        &crate::testing::tls::pki_server_config(&PkiServerOptions {
            requires_certificate: Some(false),
            ..PkiServerOptions::default()
        })
        .unwrap(),
    );

    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];

    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let listener = TcpListener::bind((LOOPBACK, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();

    for host in ["localhost", LOOPBACK] {
        let client = tls_client(&tls_of((Some("root.pem"), None), None));
        let options = WebSocketTransportClientConnectOptions {
            secured: Some(true),
            ..WebSocketTransportClientConnectOptions::new(host, port)
        };
        let serving = async {
            let (socket, _) = listener.accept().await.unwrap();
            let secured = acceptor.accept(socket).await.unwrap();
            let negotiated = secured.get_ref().1.alpn_protocol().map(<[u8]>::to_vec);

            (
                tokio_tungstenite::accept_async(secured).await.unwrap(),
                negotiated,
            )
        };
        let (connected, (_upgraded, negotiated)) = Box::pin(patience(PATIENCE, async {
            tokio::join!(client.connect(&options), serving)
        }))
        .await
        .unwrap();

        connected.unwrap();
        assert_eq!(
            (client.is_secure(), negotiated),
            (true, Some(b"http/1.1".to_vec())),
            "{host}: HTTP/1.1 alone offered"
        );
        client.inner.drop_all();
    }
}
