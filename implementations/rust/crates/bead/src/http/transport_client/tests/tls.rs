//! Its `tls` (spec 15.39), the twins of `http-transport-client.test.ts`'s and
//! `HttpTransportClientTests`': the test kit's TLS front before the transport's own server in the
//! clear, under Bead's test PKI.

use rustls::ProtocolVersion;
use tokio::io::AsyncBufReadExt;

use super::*;
use crate::http::peer::Started;
use crate::http::transport_server::HttpTransportServer;
use crate::router::types::ConnectionHandle;
use crate::testing::tls::{PkiLeaf, PkiServerOptions, TlsFront, pki, pki_client};

#[tokio::test]
async fn uses_http_1_1_against_a_tls_server_that_offers_http_2_too() {
    let listener = TcpListener::bind((HOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut config = (*crate::testing::tls::pki_server_config(&PkiServerOptions {
        requires_certificate: Some(false),
        ..PkiServerOptions::default()
    })
    .unwrap())
    .clone();
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let serving = spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let secure = acceptor.accept(socket).await.unwrap();
        let negotiated = secure.get_ref().1.alpn_protocol().unwrap().to_vec();
        let mut reader = tokio::io::BufReader::new(secure);
        let mut requests = Vec::new();
        for index in 0..2 {
            let mut line = String::new();
            assert_ne!(
                reader.read_line(&mut line).await.unwrap(),
                0,
                "the request line"
            );
            requests.push(line.trim_end().to_owned());
            loop {
                line.clear();
                assert_ne!(
                    reader.read_line(&mut line).await.unwrap(),
                    0,
                    "the request head"
                );
                if line == "\r\n" {
                    break;
                }
            }
            let answer = if index == 0 {
                format!(
                    "HTTP/1.1 201 Created\r\nBead-Connection-Token: {TOKEN}\r\nContent-Length: 0\r\n\r\n"
                )
            } else {
                "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n".to_owned()
            };
            reader.get_mut().write_all(answer.as_bytes()).await.unwrap();
        }
        (negotiated, requests)
    });
    let client = tls_client(&TlsOptions {
        authorities: Some(pki("root.pem").unwrap()),
        ..TlsOptions::default()
    });
    settled(client.connect(&secured_to(port))).await.unwrap();
    client
        .disconnect(&TransportClientDisconnectOptions::default())
        .expect("an open client")
        .await;
    let (negotiated, requests) = patience(PATIENCE, serving)
        .await
        .expect("both requests read in time")
        .unwrap();
    assert_eq!(negotiated, b"http/1.1");
    assert_eq!(requests, ["POST /bead HTTP/1.1", "DELETE /bead HTTP/1.1"]);
    client.dispose().await.unwrap();
}

fn handle_of(server: &HttpTransportServer) -> ConnectionHandle {
    Arc::clone(
        &server
            .clients()
            .last()
            .expect("a connection drawn")
            .connection_handle,
    )
}

async fn front_of(served: &Started, options: &PkiServerOptions) -> TlsFront {
    TlsFront::to(served.port, options).await.unwrap()
}

fn highest(version: ProtocolVersion) -> PkiServerOptions {
    PkiServerOptions {
        highest: Some(version),
        ..PkiServerOptions::default()
    }
}

fn secured_to(port: u16) -> HttpTransportClientConnectOptions {
    HttpTransportClientConnectOptions {
        secured: Some(true),
        ..to(port)
    }
}

fn tls_client(tls: &TlsOptions) -> HttpTransportClient {
    client_of(&HttpTransportClientOptions {
        tls: Some(tls.clone()),
        ..not_listening()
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
async fn round_trip(client: &HttpTransportClient, served: &Started) {
    let told = recorded(client);
    let request = envelope_of(REQUEST, (1, 0));
    let result = envelope_of(crate::http::server_fields::RESULT, (1, 2));

    sent(client, envelope(request.clone())).await.unwrap();
    assert_eq!(
        served.recorder.messages(1).await[0].0.data,
        Bytes::from(request),
        "heard by its server"
    );
    served
        .send(&result, &handle_of(&served.server))
        .await
        .unwrap();
    until(|| told.messages().len() == 1).await;
    assert_eq!(
        told.messages()[0].data,
        Bytes::from(result),
        "heard by its client"
    );
}

// spec 15.39
#[tokio::test]
async fn connects_presenting_a_client_certificate_under_an_intermediate_to_a_server_that_requires_one_trusting_the_server_by_the_authorities_it_is_given_over_tls_1_2_and_tls_1_3()
 {
    for version in [ProtocolVersion::TLSv1_2, ProtocolVersion::TLSv1_3] {
        let served = started(&HttpTransportServerOptions::default()).await;
        let front = front_of(&served, &highest(version)).await;
        // * root.pem its authorities, client-chain.pem its certificate and its intermediate
        let client = tls_client(&pki_client().unwrap());

        settled(client.connect(&secured_to(front.port())))
            .await
            .unwrap();
        assert!(client.is_secure(), "{version:?}: secure");
        round_trip(&client, &served).await;
        assert_eq!(front.versions(), vec![version], "{version:?}: its version");
        disconnected(&client, &quick()).await;
        served.stop().await;
    }
}

// spec 15.39
#[tokio::test]
async fn fails_its_connect_presenting_a_client_certificate_its_server_does_not_trust_or_none_over_tls_1_2_and_tls_1_3()
 {
    for version in [ProtocolVersion::TLSv1_2, ProtocolVersion::TLSv1_3] {
        let served = started(&HttpTransportServerOptions::default()).await;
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

            // * a connect's failure, under TLS 1.3 too, where its request was written before the
            // refusal came: never a connection drawn, then lost
            assert!(
                matches!(&outcome, Err(TransportError::Connect(_))),
                "{version:?}: failed, {outcome:?}"
            );
            assert_ne!(
                client.ready_state(),
                ReadyState::Open,
                "{version:?}: not open"
            );
        }

        assert!(
            served.server.clients().is_empty(),
            "{version:?}: none drawn"
        );
        served.stop().await;
    }
}

// spec 15.39
#[tokio::test]
async fn fails_its_connect_to_a_server_under_no_authority_it_trusts_given_or_of_its_platform() {
    let served = started(&HttpTransportServerOptions::default()).await;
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

    // a server under the root, judged by the platform's roots, which know no root of Bead's
    let front = front_of(&served, &PkiServerOptions::default()).await;
    let client = tls_client(&tls_of(
        (None, Some("client-chain.pem")),
        Some("client.key"),
    ));
    let outcome = settled(client.connect(&secured_to(front.port()))).await;

    assert!(outcome.is_err(), "of its platform: {outcome:?}");
    served.stop().await;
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
            (PkiLeaf::Named, "localhost", HOST),
            (PkiLeaf::Addressed, HOST, "localhost"),
        ] {
            let served = started(&HttpTransportServerOptions::default()).await;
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

            settled(taken.connect(&HttpTransportClientConnectOptions {
                secured: Some(true),
                ..HttpTransportClientConnectOptions::new(named, front.port())
            }))
            .await
            .unwrap();
            assert!(taken.is_secure(), "{version:?} {named}: secure");
            disconnected(&taken, &quick()).await;
            until(|| served.server.clients().is_empty()).await;

            let refused = tls_client(&trusting);
            let outcome = settled(refused.connect(&HttpTransportClientConnectOptions {
                secured: Some(true),
                ..HttpTransportClientConnectOptions::new(other, front.port())
            }))
            .await;

            // * a connect's failure: never a connection drawn, then lost
            assert!(
                matches!(&outcome, Err(TransportError::Connect(_))),
                "{version:?} {other}: failed, {outcome:?}"
            );
            assert_ne!(
                refused.ready_state(),
                ReadyState::Open,
                "{version:?} {other}: not open"
            );
            assert!(
                served.server.clients().is_empty(),
                "{version:?} {other}: none drawn"
            );
            served.stop().await;
        }
    }
}

// spec 15.39
#[tokio::test]
async fn connects_in_the_clear_with_tls_given_which_a_secured_connect_alone_uses() {
    let served = started(&HttpTransportServerOptions::default()).await;
    let client = tls_client(&pki_client().unwrap());

    settled(client.connect(&to(served.port))).await.unwrap();
    assert_eq!(client.ready_state(), ReadyState::Open, "open");
    round_trip(&client, &served).await;
    disconnected(&client, &quick()).await;
    served.stop().await;
}

// spec 15.39
#[tokio::test]
async fn refuses_tls_beside_what_it_is_given_that_keeps_a_tls_of_its_own() {
    let refused = HttpTransportClient::new(&HttpTransportClientOptions {
        client_config: Some(crate::testing::tls::client_config().unwrap()),
        tls: Some(pki_client().unwrap()),
        ..HttpTransportClientOptions::default()
    })
    .unwrap_err();

    assert_eq!(
        refused.message(),
        "tls is refused beside a client_config, which keeps a TLS of its own",
        "refused"
    );

    // * and one that does not read, as it is built
    let refused = HttpTransportClient::new(&HttpTransportClientOptions {
        tls: Some(tls_of((None, Some("client-chain.pem")), None)),
        ..HttpTransportClientOptions::default()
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
    options: &HttpTransportClientOptions,
) -> HttpTransportClient {
    let runtime = platform::socket_runtime_of(None, "a test's client").unwrap();
    let platform: SharedClock = Arc::new(crate::testing::platform_clock().unwrap());

    HttpTransportClient::resolving(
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
    let fake = fake().await;
    let trusting = HttpTransportClientOptions {
        tls: Some(tls_of((Some("root.pem"), None), None)),
        ..not_listening()
    };
    let dotted = |host: &str, port| HttpTransportClientConnectOptions {
        secured: Some(true),
        ..HttpTransportClientConnectOptions::new(host, port)
    };

    // * `localhost.` is off the loopback, so a resolver is asked, which answers the loopback; the
    // leaf names `localhost` alone, which the handshake checked
    {
        let front = named_front_to(fake.port).await;
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let client = loopback_resolving(&asked, &trusting);
        let connecting = client.connect(&dotted("localhost.", front.port()));
        let call = fake.call_of(0).await;

        call.answer(&drawn(false));
        settled(connecting).await.unwrap();
        assert_eq!(
            (
                client.is_secure(),
                locked(&asked).clone(),
                front.server_names(),
                front.piped(),
                call.field("host").map(str::to_owned),
            ),
            (
                true,
                vec!["localhost.".to_owned()],
                vec!["localhost".to_owned()],
                1,
                Some(format!("localhost.:{}", front.port())),
            ),
            "named localhost, its Host as read"
        );
        client.inner.drop_all();
    }

    // * a name the leaf does not hold refused on it, the front reading no request
    {
        let front = named_front_to(fake.port).await;
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let client = loopback_resolving(&asked, &trusting);
        let refused = settled(client.connect(&dotted("other.localhost.", front.port()))).await;

        within(front.ended(1)).await;
        assert!(
            matches!(&refused, Err(error) if crate::testing::tls::is_refused_for_its_name(error)),
            "refused for its name: {refused:?}"
        );
        assert_eq!(
            (front.server_names(), front.piped(), fake.count()),
            (vec!["other.localhost".to_owned()], 0, 1),
            "no request read"
        );
        client.inner.drop_all();
    }
}
