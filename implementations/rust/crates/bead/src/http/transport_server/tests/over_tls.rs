//! The HTTP transport server under TLS, HTTP/2 and HTTP/1.1 on one port: the twins of
//! `http-transport-server.test.ts` (`createHTTPTransportServer, over HTTP/2`, `over TLS`) and of
//! `HttpTransportServerTests`' over HTTP/2.

use core::fmt::Write as _;
use core::future::poll_fn;
use std::collections::BTreeMap;

use super::tls_wire::*;
use super::*;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;

use crate::runtime::platform::JoinHandle;
use crate::testing::slow_relay::SlowRelay;
use crate::testing::wire::ResponseReader;
use crate::testing::{Instant, no_host_forms};

// the options of a server under the fixture's TLS
fn under_tls(options: &HttpTransportServerOptions) -> HttpTransportServerOptions {
    HttpTransportServerOptions {
        tls: Some(crate::testing::tls::server_config().unwrap()),
        ..options.clone()
    }
}

// a server under TLS, started on the loopback
async fn started_secure(options: &HttpTransportServerOptions) -> Started {
    started(&under_tls(options)).await
}

// a `POST` of Bead's media type over HTTP/1.1, its head as `fields` say
fn post_head_over_tls(port: u16, (fields, body): (&[(&str, &str)], &[u8])) -> Vec<u8> {
    let mut head = format!(
        "POST /bead HTTP/1.1\r\nHost: {HOST}:{port}\r\nContent-Type: {BEAD_MEDIA_TYPE}\r\nContent-Length: {}\r\n",
        body.len()
    );

    for (name, value) in fields {
        write!(head, "{name}: {value}\r\n").unwrap();
    }

    head.push_str("\r\n");

    let mut request = head.into_bytes();

    request.extend_from_slice(body);
    request
}

#[tokio::test]
async fn draws_a_connection_pairs_an_answer_takes_a_same_origin_browser_s_exchange_by_its_authority_and_closes_on_a_stream_reset()
 {
    // HTTP/2 over TLS alone, as on the C# side: in clear it serves HTTP/1.1 alone
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let session = session_of(port).await;
    let own = format!("https://{HOST}:{port}");
    let (status, fields, _) = exchanged(
        &session,
        (
            request_of(
                ("POST", port),
                &[("content-type", BEAD_MEDIA_TYPE), ("origin", own.as_str())],
            ),
            None,
        ),
    )
    .await;
    let token = fields[CONNECTION_TOKEN_HEADER].clone();
    let handle = Arc::clone(&started.server.clients()[0].connection_handle);

    assert_eq!(status, 201, "a connection drawn");

    let ask = || {
        request_of(
            ("POST", port),
            &[
                ("content-type", BEAD_MEDIA_TYPE),
                (CONNECTION_TOKEN_HEADER, token.as_str()),
                ("content-length", "8"),
            ],
        )
    };
    let (asking, mut sending) = sent(&session, (ask(), false)).await;

    sending
        .send_data(Bytes::from(envelope_of(REQUEST, (1, 0))), true)
        .unwrap();

    let asked = patience(PATIENCE, asking).await.unwrap().unwrap();

    assert_eq!(asked.status().as_u16(), 200, "its head, as it is handed on");
    started
        .send(&envelope_of(RESULT, (1, 0)), &handle)
        .await
        .unwrap();
    assert_eq!(
        body_of(asked.into_body()).await,
        envelope_of(RESULT, (1, 0)),
        "its answer"
    );

    // a request waiting, its stream reset by its client: lost, and its connection with it
    let (waiting, mut sending) = sent(&session, (ask(), false)).await;

    sending
        .send_data(Bytes::from(envelope_of(REQUEST, (3, 0))), true)
        .unwrap();
    assert_eq!(
        patience(PATIENCE, waiting)
            .await
            .unwrap()
            .unwrap()
            .status()
            .as_u16(),
        200,
        "waiting"
    );
    sending.send_reset(h2::Reason::CANCEL);

    assert_eq!(
        started.recorder.closes(1).await,
        vec![(false, Arc::clone(&handle))],
        "lost, its connection closed"
    );
    // an answer after it goes nowhere, and never hangs
    assert!(
        started
            .send(&envelope_of(RESULT, (3, 0)), &handle)
            .await
            .is_ok(),
        "an answer that goes nowhere"
    );
    started.stop().await;
}

// spec 15.7; RFC 9113 §8.1
#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_handed_on_whose_connection_closes_before_its_answer_internal_error()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let session = session_of(port).await;
    let (_, fields, _) = exchanged(
        &session,
        (
            request_of(("POST", port), &[("content-type", BEAD_MEDIA_TYPE)]),
            None,
        ),
    )
    .await;
    let handle = Arc::clone(&started.server.clients()[0].connection_handle);
    let asking = request_of(
        ("POST", port),
        &[
            ("content-type", BEAD_MEDIA_TYPE),
            (
                CONNECTION_TOKEN_HEADER,
                fields[CONNECTION_TOKEN_HEADER].as_str(),
            ),
            ("content-length", "8"),
        ],
    );
    let (asked, mut sending) = sent(&session, (asking, false)).await;

    sending
        .send_data(Bytes::from(envelope_of(REQUEST, (1, 0))), true)
        .unwrap();

    let asked = patience(PATIENCE, asked).await.unwrap().unwrap();

    assert_eq!(asked.status().as_u16(), 200, "its head, as it is handed on");
    assert!(started.server.close(&handle).await, "closed");

    // * its read fails: `NO_ERROR` would end it as a whole answer does
    let mut body = asked.into_body();
    let ended = patience(PATIENCE, body.data())
        .await
        .expect("ended within patience")
        .map(|read| read.map_err(|error| error.reason()));

    assert_eq!(
        ended,
        Some(Err(Some(h2::Reason::INTERNAL_ERROR))),
        "its stream"
    );
    started.stop().await;
}

// spec 15.12
#[tokio::test]
async fn answers_a_preflight_over_http_2_as_over_http_1_1() {
    let started = started_secure(&HttpTransportServerOptions {
        origins: Some(vec![PAGE.to_owned()]),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let session = session_of(port).await;
    let cors = |fields: &BTreeMap<String, String>| {
        [
            "access-control-allow-credentials",
            "access-control-allow-headers",
            "access-control-allow-methods",
            "access-control-allow-origin",
            "access-control-expose-headers",
            "access-control-max-age",
            "cache-control",
            "vary",
            "x-content-type-options",
            REFUSAL_HEADER,
        ]
        .map(|name| fields.get(name).cloned())
    };

    for requested in [
        "authorization,content-type",
        "bead-listen,content-type,traceparent",
    ] {
        let preflight_fields = [
            ("origin", PAGE),
            ("access-control-request-method", "POST"),
            ("access-control-request-headers", requested),
        ];
        let connect_fields = [("content-type", BEAD_MEDIA_TYPE), ("origin", PAGE)];
        let (h2_preflight, h2_preflight_fields, h2_preflight_body) = exchanged(
            &session,
            (request_of(("OPTIONS", port), &preflight_fields), None),
        )
        .await;
        let (h2_connect, h2_connect_fields, h2_connect_body) = exchanged(
            &session,
            (request_of(("POST", port), &connect_fields), None),
        )
        .await;
        let preflight = https_of(
            port,
            format!(
                "OPTIONS /bead HTTP/1.1\r\nHost: {HOST}:{port}\r\nOrigin: {PAGE}\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: {requested}\r\n\r\n"
            )
            .as_bytes(),
        )
        .await;
        let connect = https_of(port, &post_head_over_tls(port, (&[("Origin", PAGE)], &[]))).await;
        let allowed = format!("authorization, {requested}, *");

        assert_eq!(
            (
                h2_preflight,
                h2_preflight_body.len(),
                cors(&h2_preflight_fields)
            ),
            (
                preflight.head.status,
                preflight.body.len(),
                cors(&preflight.head.fields)
            ),
            "a preflight over HTTP/2 as over HTTP/1.1"
        );
        assert_eq!(
            (h2_preflight, cors(&h2_preflight_fields)[1].as_deref()),
            (204, Some(allowed.as_str())),
            "a preflight answered"
        );
        assert_eq!(
            (h2_connect, h2_connect_body.len(), cors(&h2_connect_fields)),
            (
                connect.head.status,
                connect.body.len(),
                cors(&connect.head.fields)
            ),
            "a connect over HTTP/2 as over HTTP/1.1"
        );
        assert_eq!(
            (h2_connect, cors(&h2_connect_fields)[3].as_deref()),
            (201, Some(PAGE)),
            "a connect drawn, naming its origin"
        );
    }

    let told = started.recorder.told();

    assert_eq!(
        (told.connections.len(), started.server.clients().len()),
        (4, 4),
        "four connections drawn"
    );
    assert!(told.refusals.is_empty(), "no refusal");
    started.stop().await;
}

// spec 15.40; RFC 3986 §6.2.1; RFC 9113 §8.3.1
#[tokio::test]
async fn answers_over_http_2_at_the_path_its_pathname_writes_octet_for_octet() {
    for (pathname, target, (status, refusal)) in PATHS_ANSWERED {
        let started = started_secure(&HttpTransportServerOptions {
            pathname: Some(pathname.to_owned()),
            ..HttpTransportServerOptions::default()
        })
        .await;
        let port = started.port;
        let own = format!("{HOST}:{port}");

        assert_eq!(
            http2_of(
                port,
                &[
                    (":path", target),
                    (":authority", &own),
                    ("content-type", BEAD_MEDIA_TYPE)
                ]
            )
            .await,
            TlsAnswer::of(status, refusal),
            "{pathname:?}, {target:?}"
        );
        started.stop().await;
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "each request judged in turn, as the other sides' twins judge them"
)]
#[tokio::test]
async fn names_its_host_over_http_2_by_its_authority_a_host_beside_it_ignored_for_the_host_and_the_own_origin()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let own_text = format!("{HOST}:{port}");
    let own = own_text.as_str();
    let own_origin_text = format!("https://{own}");
    let own_origin = own_origin_text.as_str();
    let bead = ("content-type", BEAD_MEDIA_TYPE);
    let created = TlsAnswer::of(201, None);
    let host_refused = TlsAnswer::of(403, Some(HTTP_REFUSALS.host));
    let origin_refused = TlsAnswer::of(403, Some(HTTP_REFUSALS.origin));

    // :authority names the host and the own origin, a host beside it ignored; a host alone names
    // it where :authority is absent
    assert_eq!(
        [
            http2_of(port, &[(":authority", own), bead]).await,
            http2_of(
                port,
                &[(":authority", own), ("host", "rebind.example:8080"), bead]
            )
            .await,
            http2_of(
                port,
                &[(":authority", "rebind.example:8080"), ("host", own), bead]
            )
            .await,
            http2_of(
                port,
                &[
                    (":authority", own),
                    ("host", "rebind.example:8080"),
                    bead,
                    ("origin", own_origin)
                ]
            )
            .await,
            http2_of(
                port,
                &[
                    (":authority", own),
                    ("host", "rebind.example:8080"),
                    bead,
                    ("origin", "https://rebind.example:8080")
                ]
            )
            .await,
            http2_of(
                port,
                &[
                    (":authority", "Bead.LocalHost:443"),
                    bead,
                    ("origin", "https://bead.localhost:443")
                ]
            )
            .await,
            http2_of(port, &[("host", own), bead, ("origin", own_origin)]).await,
            http2_of(port, &[("host", "rebind.example:8080"), bead]).await,
            http2_of(port, &[(":authority", own), ("host", ""), bead]).await,
            http2_of(
                port,
                &[
                    (":authority", own),
                    ("host", own),
                    ("host", "rebind.example:8080"),
                    bead
                ]
            )
            .await,
        ],
        [
            created.clone(),
            created.clone(),
            host_refused.clone(),
            created.clone(),
            origin_refused.clone(),
            created.clone(),
            created.clone(),
            host_refused.clone(),
            created.clone(),
            created.clone(),
        ],
        "each request's host and origin, judged by its :authority, an empty host or one in two lines \
         beside it ignored"
    );

    // without either, the request is malformed over HTTP/2: its stream reset (RFC 9113 §8.1.1,
    // §8.3.1), nothing drawn
    let before = started.recorder.told().connections.len();

    assert_eq!(
        http2_of(port, &[bead]).await,
        TlsAnswer::reset(PROTOCOL_ERROR),
        "a request that names no authority"
    );
    assert_eq!(
        started.recorder.told().connections.len(),
        before,
        "nothing drawn"
    );
    started.stop().await;

    let named = started_secure(&HttpTransportServerOptions {
        hosts: Some(vec!["bead.test".to_owned()]),
        ..HttpTransportServerOptions::default()
    })
    .await;

    assert_eq!(
        [
            http2_of(
                named.port,
                &[
                    (":authority", "bead.test:8443"),
                    ("host", "rebind.example"),
                    bead
                ]
            )
            .await,
            http2_of(
                named.port,
                &[
                    (":authority", "rebind.example:8443"),
                    ("host", "bead.test"),
                    bead
                ]
            )
            .await,
            http2_of(
                named.port,
                &[
                    (":authority", "bead.test:8443"),
                    ("host", "rebind.example:8443"),
                    bead,
                    ("origin", "https://bead.test:8443")
                ]
            )
            .await,
            http2_of(
                named.port,
                &[
                    (":authority", "bead.test:8443"),
                    ("host", "rebind.example:8443"),
                    bead,
                    ("origin", "https://rebind.example:8443")
                ]
            )
            .await,
        ],
        [created.clone(), host_refused, created, origin_refused],
        "a host it names, by :authority"
    );
    named.stop().await;
}

// spec 15.12: a host beside :authority names no authority, but its value is judged as any field's;
// the Rust cell of docs/support.md's row "A `host` beside HTTP/2's `:authority` that a platform
// resets, drops or hides"
#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_whose_host_beside_its_authority_starts_or_ends_with_a_space_or_holds_a_character_past_ascii_protocol_error_nothing_written()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let own_text = format!("{HOST}:{}", started.port);
    let own = (":authority", own_text.as_str());
    let bead = ("content-type", BEAD_MEDIA_TYPE);
    let mut session = TlsWire::open(started.port).await;

    // é in UTF-8, each of its two octets one character
    for host in [" localhost", "localhost ", "b\u{C3}\u{A9}.test"] {
        assert_eq!(
            session.ask(&[own, ("host", host), bead]).await,
            TlsAnswer::reset(PROTOCOL_ERROR),
            "{host:?}"
        );
    }

    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    assert!(started.recorder.told().refusals.is_empty(), "nothing told");
    // then one it takes, on the same session
    assert_eq!(
        session.ask(&[own, bead]).await,
        TlsAnswer::of(201, None),
        "its own authority"
    );
    started.stop().await;
}

// spec 15.12: each field read as over HTTP/1.1, its lines joined, a type in one line alone
#[tokio::test]
async fn refuses_over_http_2_a_connect_whose_origin_or_content_encoding_comes_in_two_lines_403_and_415()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let own_text = format!("{HOST}:{port}");
    let own = own_text.as_str();
    let own_origin_text = format!("https://{own}");
    let own_origin = own_origin_text.as_str();
    let bead = ("content-type", BEAD_MEDIA_TYPE);
    let type_refused = TlsAnswer::of(415, Some(HTTP_REFUSALS.type_refused));

    assert_eq!(
        [
            http2_of(
                port,
                &[
                    (":authority", own),
                    bead,
                    ("origin", own_origin),
                    ("origin", "https://elsewhere.test")
                ]
            )
            .await,
            http2_of(
                port,
                &[
                    (":authority", own),
                    bead,
                    ("content-encoding", "identity"),
                    ("content-encoding", "identity")
                ]
            )
            .await,
            http2_of(
                port,
                &[
                    (":authority", own),
                    bead,
                    ("content-encoding", "identity"),
                    ("content-encoding", "gzip")
                ]
            )
            .await,
            http2_of(
                port,
                &[
                    (":authority", own),
                    bead,
                    ("origin", own_origin),
                    ("content-encoding", "identity")
                ]
            )
            .await,
        ],
        [
            TlsAnswer::of(403, Some(HTTP_REFUSALS.origin)),
            type_refused.clone(),
            type_refused,
            TlsAnswer::of(201, None),
        ],
        "two Origin lines, own first; identity twice; identity then gzip; one line of each"
    );
    started.stop().await;
}

// ! hyper's HTTP/2 takes `max_header_list_size` alone, 16 KiB as RFC 9113 §6.5.2 counts it, 32
// bytes more a field: the 100 fields HTTP/1.1 is held to bound no HTTP/2 head, a row of
// docs/support.md
#[tokio::test]
async fn takes_over_http_2_a_head_of_300_fields_its_size_its_one_bound() {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let own = format!("{HOST}:{port}");
    let names = (0..300)
        .map(|number| format!("x-{number}"))
        .collect::<Vec<_>>();
    let mut session = TlsWire::open(port).await;

    for count in [101, 300] {
        let mut fields = vec![
            (":authority", own.as_str()),
            ("content-type", BEAD_MEDIA_TYPE),
        ];

        fields.extend(names.iter().take(count).map(|name| (name.as_str(), "x")));
        assert_eq!(
            session.ask(&fields).await,
            TlsAnswer::of(201, None),
            "{count} fields"
        );
    }
    assert_eq!(started.recorder.told().connections.len(), 2, "each drawn");
    started.stop().await;
}

#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_whose_authority_is_no_host_protocol_error_nothing_written()
 {
    let forms: Vec<Vec<(&str, &str)>> = no_host_forms()
        .into_iter()
        .map(|form| {
            form.into_iter()
                .map(|field| (field.name, field.value))
                .collect()
        })
        .collect();

    assert_eq!(forms.len(), 23, "the twins' 23 forms");

    // whatever its hosts, * among them
    for hosts in ["*", "localhost"] {
        let started = started_secure(&HttpTransportServerOptions {
            hosts: Some(vec![hosts.to_owned()]),
            ..HttpTransportServerOptions::default()
        })
        .await;
        let bead = ("content-type", BEAD_MEDIA_TYPE);
        let mut session = TlsWire::open(started.port).await;

        // on one session, each reset before anything is drawn, told or written
        for form in &forms {
            let mut fields = form.clone();

            fields.push(bead);
            assert_eq!(
                session.ask(&fields).await,
                TlsAnswer::reset(PROTOCOL_ERROR),
                "{form:?} under {hosts}"
            );
        }

        assert!(
            started.recorder.told().connections.is_empty(),
            "nothing drawn under {hosts}"
        );
        // then one it takes, on the same session
        assert_eq!(
            session.ask(&[(":authority", "localhost"), bead]).await,
            TlsAnswer::of(201, None),
            "an authority it takes under {hosts}"
        );
        assert_eq!(
            started.recorder.told().connections.len(),
            1,
            "one drawn under {hosts}"
        );
        assert!(
            started.recorder.told().refusals.is_empty(),
            "nothing told under {hosts}"
        );
        started.stop().await;
    }
}

// docs/support.md
#[tokio::test]
async fn answers_over_http_2_what_its_platform_s_parser_reads_its_own_way_as_that_platform_does() {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let bead = ("content-type", BEAD_MEDIA_TYPE);
    let own = (":authority", "localhost");
    let mut session = TlsWire::open(started.port).await;

    for (fields, answer) in [
        (vec![(":authority", "[::]"), bead], TlsAnswer::of(201, None)),
        (
            vec![(":scheme", "http"), own, bead],
            TlsAnswer::of(201, None),
        ),
        (
            vec![(":scheme", "ftp"), own, bead],
            TlsAnswer::of(201, None),
        ),
        (vec![(":scheme", "ws"), own, bead], TlsAnswer::of(201, None)),
        (
            vec![(":path", "*"), own, bead],
            TlsAnswer::of(404, Some(HTTP_REFUSALS.path)),
        ),
        // a CONNECT, which names no path
        (
            vec![(":method", "CONNECT"), own],
            TlsAnswer::of(404, Some(HTTP_REFUSALS.path)),
        ),
        // ! h2 hands on no :scheme where no :authority comes, an empty one lost with it
        (
            vec![(":scheme", ""), ("host", "localhost"), bead],
            TlsAnswer::of(201, None),
        ),
    ] {
        assert_eq!(session.ask(&fields).await, answer, "{fields:?}");
    }

    started.stop().await;
}

// RFC 9113 §8.3.1, §8.1.1
#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_whose_scheme_is_empty_protocol_error_nothing_written()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let own = format!("{HOST}:{}", started.port);
    let own = [
        (":authority", own.as_str()),
        ("content-type", BEAD_MEDIA_TYPE),
    ];
    let mut session = TlsWire::open(started.port).await;

    assert_eq!(
        session.ask(&[&[(":scheme", "")], &own[..]].concat()).await,
        TlsAnswer::reset(PROTOCOL_ERROR),
        "an empty one"
    );
    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    assert!(started.recorder.told().refusals.is_empty(), "nothing told");
    assert_eq!(
        session.ask(&own).await,
        TlsAnswer::of(201, None),
        "https, on the same session"
    );
    started.stop().await;
}

// the Rust cell of docs/support.md's row "An empty `:authority` beside a `host`, over HTTP/2": h2
// resets it before the transport reads the request, as Node does
#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_whose_empty_authority_comes_beside_a_host_protocol_error_nothing_written()
 {
    for hosts in ["*", "localhost"] {
        let started = started_secure(&HttpTransportServerOptions {
            hosts: Some(vec![hosts.to_owned()]),
            ..HttpTransportServerOptions::default()
        })
        .await;
        let bead = ("content-type", BEAD_MEDIA_TYPE);
        let mut session = TlsWire::open(started.port).await;

        assert_eq!(
            session
                .ask(&[(":authority", ""), ("host", "localhost"), bead])
                .await,
            TlsAnswer::reset(PROTOCOL_ERROR),
            "under {hosts}"
        );
        assert!(
            started.recorder.told().connections.is_empty(),
            "nothing drawn under {hosts}"
        );
        assert_eq!(
            session.ask(&[(":authority", "localhost"), bead]).await,
            TlsAnswer::of(201, None),
            "an authority it takes under {hosts}"
        );
        assert!(
            started.recorder.told().refusals.is_empty(),
            "nothing told under {hosts}"
        );
        started.stop().await;
    }
}

#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_with_an_octet_past_ascii_in_a_field_it_reads_protocol_error_and_tells_nothing()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let own = format!("{HOST}:{port}");
    let own = (":authority", own.as_str());
    let bead = ("content-type", BEAD_MEDIA_TYPE);
    // é as its one octet of Latin-1, and in UTF-8, each of its two octets one character
    let utf8 = "caf\u{C3}\u{A9}";

    assert_eq!(utf8.chars().count(), 5, "é's two octets of UTF-8");

    for value in ["café", utf8] {
        assert_eq!(
            [
                http2_of(port, &[own, bead, ("accept", value)]).await,
                http2_of(
                    port,
                    &[
                        own,
                        bead,
                        ("origin", format!("http://{value}.example").as_str())
                    ]
                )
                .await,
            ],
            [
                TlsAnswer::reset(PROTOCOL_ERROR),
                TlsAnswer::reset(PROTOCOL_ERROR)
            ],
            "{value:?}"
        );
    }

    assert_eq!(
        http2_of(port, &[own, bead, ("content-length", "0é")]).await,
        TlsAnswer::reset(PROTOCOL_ERROR),
        "a content-length"
    );
    assert!(started.recorder.told().refusals.is_empty(), "nothing told");
    // a tab is taken
    assert_eq!(
        http2_of(port, &[own, bead, ("x-other", "a\tb")]).await,
        TlsAnswer::of(201, None),
        "a tab"
    );
    started.stop().await;
}

#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_whose_content_length_names_one_number_twice() {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let own = format!("{HOST}:{port}");
    let own = (":authority", own.as_str());
    let bead = ("content-type", BEAD_MEDIA_TYPE);

    // * h2 keeps every line of one number, and the transport resets the stream (spec 15.12); h2
    // resets that of a list in one line itself, and two numbers are reset alike, PROTOCOL_ERROR,
    // nothing written
    for lengths in [&["0", "0"][..], &["0", "00"], &["0, 0"], &["0", "1"]] {
        let mut fields = vec![own, bead];

        fields.extend(lengths.iter().map(|length| ("content-length", *length)));
        assert_eq!(
            http2_of(port, &fields).await,
            TlsAnswer::reset(PROTOCOL_ERROR),
            "{lengths:?}"
        );
    }

    assert!(started.recorder.told().refusals.is_empty(), "nothing told");
    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    // one line is a length
    assert_eq!(
        http2_of(port, &[own, bead, ("content-length", "0")]).await,
        TlsAnswer::of(201, None),
        "one line"
    );
    started.stop().await;
}

// what a `POST` of Bead's type whose `Content-Length` is `length` is answered over `session` of
// h2's, its stream left open behind its head, so that h2 resets no length it counts for content
// not yet come: its status, or the code its stream was reset with
async fn opened_answer_of(
    session: &h2::client::SendRequest<Bytes>,
    (port, length): (u16, &str),
) -> Result<u16, Option<h2::Reason>> {
    let fields = [
        ("content-type", BEAD_MEDIA_TYPE),
        ("content-length", length),
    ];
    let (response, _sending) = sent(session, (request_of(("POST", port), &fields), false)).await;

    match patience(PATIENCE, response)
        .await
        .expect("answered within patience")
    {
        Ok(response) => Ok(response.status().as_u16()),
        Err(error) => Err(error.reason()),
    }
}

// spec 15.12; RFC 9110 §8.6
#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_whose_content_length_passes_2_63_1() {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let session = session_of(port).await;
    let nineteen = core::iter::repeat_n('9', 19).collect::<String>();

    // * 2⁶³ and 19 nines h2 hands on, and the transport resets their stream (spec 15.12); 2⁶³ in
    // 23 digits h2 resets itself; PROTOCOL_ERROR, from a host it takes, nothing drawn
    for length in [
        "9223372036854775808",
        nineteen.as_str(),
        "00009223372036854775808",
    ] {
        assert_eq!(
            opened_answer_of(&session, (port, length)).await,
            Err(Some(h2::Reason::PROTOCOL_ERROR)),
            "{length}"
        );
    }

    assert!(started.recorder.told().refusals.is_empty(), "nothing told");
    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    started.stop().await;
}

// docs/support.md; RFC 9110 §8.6
#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_whose_content_length_is_more_than_nineteen_digits_whatever_its_number_as_h2_does()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let session = session_of(port).await;
    let one = format!("{}1", core::iter::repeat_n('0', 19).collect::<String>());

    // * h2 parses 19 digits at most, and resets the stream of more before the transport reads the
    // request, whatever their number: 1 in 20 digits, and 2⁶³ − 1 in 23
    for length in [one.as_str(), "00009223372036854775807"] {
        assert_eq!(
            opened_answer_of(&session, (port, length)).await,
            Err(Some(h2::Reason::PROTOCOL_ERROR)),
            "{length}"
        );
    }

    assert!(started.recorder.told().refusals.is_empty(), "nothing told");
    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    started.stop().await;
}

// spec 15.12
#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_carrying_a_connection_specific_field_a_transfer_encoding_with_a_content_length_beside_it_or_none_a_keep_alive_a_proxy_connection_or_an_upgrade()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let own = format!("{HOST}:{port}");
    let own = (":authority", own.as_str());
    let bead = ("content-type", BEAD_MEDIA_TYPE);

    // * h2 resets each before the transport reads the request (RFC 9113 §8.2.2), PROTOCOL_ERROR,
    // nothing written
    for carried in [
        &[("transfer-encoding", "chunked")][..],
        &[("transfer-encoding", "chunked"), ("content-length", "0")],
        &[("content-length", "0"), ("transfer-encoding", "chunked")],
        &[("transfer-encoding", "identity")],
        &[("keep-alive", "timeout=5")],
        &[("proxy-connection", "keep-alive")],
        &[("upgrade", "websocket")],
    ] {
        let mut fields = vec![own, bead];

        fields.extend_from_slice(carried);
        assert_eq!(
            http2_of(port, &fields).await,
            TlsAnswer::reset(PROTOCOL_ERROR),
            "{carried:?}"
        );
    }

    assert!(started.recorder.told().refusals.is_empty(), "nothing told");
    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    // none of them, a connect drawn
    assert_eq!(
        http2_of(port, &[own, bead]).await,
        TlsAnswer::of(201, None),
        "none"
    );
    started.stop().await;
}

// spec 15.12
#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_carrying_a_connection_or_a_te_other_than_trailers_in_lower_case_and_serves_one_whose_te_is_trailers()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let own = format!("{HOST}:{port}");
    let own = (":authority", own.as_str());
    let bead = ("content-type", BEAD_MEDIA_TYPE);

    // * h2 resets each before the transport reads the request (RFC 9113 §8.2.2), comparing a `te`
    // byte for byte, PROTOCOL_ERROR, nothing written
    for carried in [
        ("connection", "keep-alive"),
        ("connection", "close"),
        ("te", "gzip"),
        ("te", "trailers, gzip"),
        ("te", "Trailers"),
    ] {
        assert_eq!(
            http2_of(port, &[own, bead, carried]).await,
            TlsAnswer::reset(PROTOCOL_ERROR),
            "{carried:?}"
        );
    }

    assert!(started.recorder.told().refusals.is_empty(), "nothing told");
    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    // a te of trailers, a connect drawn
    assert_eq!(
        http2_of(port, &[own, bead, ("te", "trailers")]).await,
        TlsAnswer::of(201, None),
        "trailers"
    );
    started.stop().await;
}

// spec 15.12
#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_whose_content_length_is_signed_a_plus_or_a_minus_before_its_0()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let own = format!("{HOST}:{port}");
    let own = (":authority", own.as_str());
    let bead = ("content-type", BEAD_MEDIA_TYPE);

    // * a sign is no digit (RFC 9110 §8.6): h2 resets the stream before the transport reads the
    // request, PROTOCOL_ERROR, nothing written
    for length in ["+0", "-0"] {
        assert_eq!(
            http2_of(port, &[own, bead, ("content-length", length)]).await,
            TlsAnswer::reset(PROTOCOL_ERROR),
            "{length}"
        );
    }

    assert!(started.recorder.told().refusals.is_empty(), "nothing told");
    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    // its digits alone, a connect drawn
    assert_eq!(
        http2_of(port, &[own, bead, ("content-length", "0")]).await,
        TlsAnswer::of(201, None),
        "0"
    );
    started.stop().await;
}

#[tokio::test]
async fn takes_over_http_2_a_request_with_an_octet_past_ascii_in_a_field_it_does_not_read_its_session_kept()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let own = format!("{HOST}:{}", started.port);
    let own = (":authority", own.as_str());
    let bead = ("content-type", BEAD_MEDIA_TYPE);
    let mut session = TlsWire::open(started.port).await;

    // one refused resets its stream alone, so both come on the one session
    assert_eq!(
        session.ask(&[own, bead, ("accept", "é")]).await,
        TlsAnswer::reset(PROTOCOL_ERROR),
        "in a field it reads"
    );
    assert_eq!(
        session.ask(&[own, bead, ("cookie", "city=Montréal")]).await,
        TlsAnswer::of(201, None),
        "in a cookie"
    );
    started.stop().await;
}

// h2's own (docs/support.md, "Differences")
#[tokio::test]
async fn ends_over_http_2_the_session_of_an_exchange_whose_trailer_holds_a_control_character_goaway_protocol_error_as_h2_does_and_answers_one_whose_trailer_holds_an_octet_past_ascii()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let own = format!("{HOST}:{port}");
    let cancel = envelope_of(CANCEL, (5, 0));

    let ended = TlsAnswer {
        ended: Some(PROTOCOL_ERROR),
        ..TlsAnswer::default()
    };

    for (value, answer) in [
        ("é", TlsAnswer::of(204, None)),
        ("a\0b", ended.clone()),
        ("a\u{1}b", ended.clone()),
        ("a\u{7F}b", ended),
    ] {
        // its own connection: one that lost an exchange closes
        let token = drawn_over_http_2(&session_of(port).await, port).await;
        let fields = [
            (":authority", own.as_str()),
            ("content-type", BEAD_MEDIA_TYPE),
            (CONNECTION_TOKEN_HEADER, token.as_str()),
        ];

        assert_eq!(
            TlsWire::open(port)
                .await
                .ask_trailed(&fields, (&cancel, &[("x-other", value)]))
                .await,
            answer,
            "{value:?}"
        );
    }

    started.stop().await;
}

#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_whose_target_holds_a_control_character_a_space_del_or_an_octet_past_ascii_protocol_error_and_tells_nothing()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let own = format!("{HOST}:{port}");
    let own = (":authority", own.as_str());
    let bead = ("content-type", BEAD_MEDIA_TYPE);

    // a control character, a space, DEL, é in UTF-8, each of its two octets one character, a NUL,
    // and a NUL percent-encoded in its path: h2 resets the stream of what no target holds, and the
    // transport of the rest, PROTOCOL_ERROR (RFC 9113 §8.1.1), nothing written
    for path in [
        "/be\u{1}ad",
        "/bead?a\u{1}b",
        "/bead?a\tb",
        "/bead?a b",
        "/bead?a\u{7F}b",
        "/bead?\u{C3}\u{A9}",
        "/be%00ad",
        "/be\u{0}ad",
    ] {
        assert_eq!(
            http2_of(port, &[(":path", path), own, bead]).await,
            TlsAnswer::reset(PROTOCOL_ERROR),
            "{path:?}"
        );
    }

    // ! a lone 0xE9, no UTF-8, h2 refuses of its own, ending the session, PROTOCOL_ERROR
    assert_eq!(
        http2_of(port, &[(":path", "/bead?é"), own, bead]).await,
        TlsAnswer {
            ended: Some(PROTOCOL_ERROR),
            ..TlsAnswer::default()
        },
        "a :path that is no UTF-8"
    );

    let told = started.recorder.told();

    assert!(
        told.refusals.is_empty() && told.connections.is_empty(),
        "nothing told"
    );
    // what its target percent-encodes is no octet of it, NUL in a query among them
    assert_eq!(
        http2_of(port, &[(":path", "/bead?a%01b%7F%00"), own, bead]).await,
        TlsAnswer::of(201, None),
        "what a target percent-encodes"
    );
    started.stop().await;
}

#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_with_a_field_whose_value_starts_or_ends_with_a_space_or_a_tab_or_holds_an_octet_that_is_no_utf_8_and_h2_ends_the_session_of_a_control_character_but_a_tab()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let own = format!("{HOST}:{port}");
    let own = (":authority", own.as_str());
    let bead = ("content-type", BEAD_MEDIA_TYPE);

    // a value with a space or a tab at either end (RFC 9113 §8.2.1), which Node's parser drops
    // under its default; and a lone 0xE9, no UTF-8, in a field it reads: the transport resets the
    // stream of each, PROTOCOL_ERROR
    for (name, value) in [("x-other", " a"), ("x-other", "a\t"), ("accept", "café")] {
        assert_eq!(
            http2_of(port, &[own, bead, (name, value)]).await,
            TlsAnswer::reset(PROTOCOL_ERROR),
            "{name}: {value:?}"
        );
    }

    // ! a control character, DEL among them, h2 refuses of its own as it decodes the head, ending
    // the session, PROTOCOL_ERROR, where the C# side's transport resets the stream and Node's
    // parser drops the field
    for (name, value) in [
        ("origin", "http://a.example\u{1B}[2J"),
        ("x-other", "a\u{7}b"),
        ("x-other", "a\u{7F}b"),
    ] {
        assert_eq!(
            http2_of(port, &[own, bead, (name, value)]).await,
            TlsAnswer {
                ended: Some(PROTOCOL_ERROR),
                ..TlsAnswer::default()
            },
            "{name}: {value:?}"
        );
    }

    let told = started.recorder.told();

    assert!(
        told.refusals.is_empty() && told.connections.is_empty(),
        "nothing told"
    );
    started.stop().await;
}

#[tokio::test]
async fn resets_over_http_2_the_stream_of_a_request_with_a_field_whose_value_starts_or_ends_with_a_space_or_a_tab_protocol_error_and_tells_nothing()
 {
    let started = started_secure(&HttpTransportServerOptions {
        origins: Some(vec![PAGE.to_owned()]),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let own = format!("{HOST}:{port}");
    let own = (":authority", own.as_str());
    let bead = ("content-type", BEAD_MEDIA_TYPE);
    let padded_bead = format!("{BEAD_MEDIA_TYPE} ");
    let leading = format!(" {BEARER}");
    let trailing = format!("{BEARER}\t");
    let spaced_page = format!(" {PAGE}");
    let tabbed_page = format!("\t{PAGE}");

    // each field the transport reads, padded: h2 hands it on as it came, and the transport resets
    // its stream before it reads any, PROTOCOL_ERROR (RFC 9113 §8.1.1), nothing written — a
    // credential never presented, a body never taken, an origin never judged, a count never read
    for (name, value) in [
        ("authorization", "  Bearer x "),
        ("authorization", leading.as_str()),
        ("authorization", trailing.as_str()),
        ("content-type", padded_bead.as_str()),
        ("origin", spaced_page.as_str()),
        ("origin", tabbed_page.as_str()),
        (AFTER_HEADER, "\t0"),
        (AFTER_HEADER, " 0"),
        (AFTER_HEADER, "0 "),
    ] {
        let fields: Vec<(&str, &str)> = if name == "content-type" {
            vec![own, (name, value)]
        } else {
            vec![own, bead, (name, value)]
        };

        assert_eq!(
            http2_of(port, &fields).await,
            TlsAnswer::reset(PROTOCOL_ERROR),
            "{name}: {value:?}"
        );
    }

    let told = started.recorder.told();

    assert!(
        told.refusals.is_empty() && told.connections.is_empty(),
        "nothing told"
    );
    // a space within a value is taken
    assert_eq!(
        http2_of(port, &[own, bead, ("x-other", "a b")]).await,
        TlsAnswer::of(201, None),
        "a space within"
    );
    started.stop().await;
}

// spec 15.12; RFC 9113 §8.2.2
#[tokio::test]
async fn ends_an_http_2_exchange_that_closes_with_no_connection_field_its_socket_left_to_its_stream()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let session = session_of(port).await;
    // * a body the server never reads, whose refusal closes the socket over HTTP/1.1
    let (refused, fields, _) = exchanged(
        &session,
        (
            request_of(("POST", port), &[("content-type", "text/plain")]),
            Some(vec![0; 64]),
        ),
    )
    .await;

    assert_eq!((refused, fields.get("connection")), (415, None));

    let (drew, _, _) = exchanged(
        &session,
        (
            request_of(("POST", port), &[("content-type", BEAD_MEDIA_TYPE)]),
            None,
        ),
    )
    .await;

    assert_eq!(drew, 201, "the session serves its next stream");
    started.stop().await;
}

#[expect(
    clippy::too_many_lines,
    reason = "each request judged in turn, as the other sides' twins judge them"
)]
#[tokio::test]
async fn serves_http_2_and_http_1_1_on_one_port_a_call_over_each_and_closes_its_sessions_as_it_stops()
 {
    let server =
        HttpTransportServer::new(&under_tls(&HttpTransportServerOptions::default())).unwrap();
    let recorder = Arc::new(Recorder::default());

    // each request answered by its result, as a router would
    server.listen(Arc::new(Hearing {
        server: server.clone(),
        heard: |server: &HttpTransportServer,
                message: &TransportMessage,
                handle: &ConnectionHandle| {
            let call_id = u32::from_be_bytes(message.data[4..8].try_into().unwrap());

            drop(server.send(
                TransportMessage {
                    caller_address: None,
                    data: Bytes::from(envelope_of(RESULT, (call_id, 0))),
                    credential: None,
                    address: None,
                    port: None,
                    is_credential: false,
                    may_overtake: false,
                    is_text: false,
                },
                handle,
            ));
        },
    }));
    server.listen(Arc::<Recorder>::clone(&recorder));

    let port = server
        .start(&TransportServerStartOptions {
            address: Some(HOST.to_owned()),
            find_open_port: Some(true),
            ..TransportServerStartOptions::default()
        })
        .await
        .unwrap()
        .port;
    let session = session_of(port).await;
    let (drew, fields, _) = exchanged(
        &session,
        (
            request_of(("POST", port), &[("content-type", BEAD_MEDIA_TYPE)]),
            None,
        ),
    )
    .await;
    let (asked, _, answer) = exchanged(
        &session,
        (
            request_of(
                ("POST", port),
                &[
                    ("content-type", BEAD_MEDIA_TYPE),
                    (
                        CONNECTION_TOKEN_HEADER,
                        fields[CONNECTION_TOKEN_HEADER].as_str(),
                    ),
                ],
            ),
            Some(envelope_of(REQUEST, (1, 0))),
        ),
    )
    .await;

    assert_eq!(
        (drew, asked, answer),
        (201, 200, envelope_of(RESULT, (1, 0))),
        "a call over HTTP/2"
    );
    assert_eq!(gauge(&server, "http2Sessions"), 1, "its HTTP/2 session");

    let drawn = https_of(port, &post_head_over_tls(port, (&[], &[]))).await;
    let called = https_of(
        port,
        &post_head_over_tls(
            port,
            (
                &[(
                    CONNECTION_TOKEN_HEADER,
                    drawn.head.fields[CONNECTION_TOKEN_HEADER].as_str(),
                )],
                &envelope_of(REQUEST, (3, 0)),
            ),
        ),
    )
    .await;

    assert_eq!(
        (drawn.head.status, called.head.status, called.body),
        (201, 200, envelope_of(RESULT, (3, 0))),
        "a call over HTTP/1.1"
    );
    assert_eq!(
        server
            .clients()
            .iter()
            .map(|client| client.connection_handle.to_string())
            .collect::<Vec<_>>(),
        [
            "type=HTTP;ip=127.0.0.1;ordinal=1",
            "type=HTTP;ip=127.0.0.1;ordinal=2"
        ],
        "a connection over each"
    );

    // an authority that is no host, a colon with no port: its stream reset over HTTP/2, 400 over
    // HTTP/1.1
    assert_eq!(
        http2_of(
            port,
            &[
                (":authority", "localhost:"),
                ("content-type", BEAD_MEDIA_TYPE)
            ]
        )
        .await,
        TlsAnswer::reset(PROTOCOL_ERROR),
        "over HTTP/2"
    );
    assert_eq!(
        https_of(
            port,
            format!("POST /bead HTTP/1.1\r\nHost: localhost:\r\nContent-Type: {BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n").as_bytes(),
        )
        .await
        .head
        .status,
        400,
        "over HTTP/1.1"
    );

    // the HTTP/2 session the client keeps open holds no stop back, and is closed with it
    let before = Instant::now();

    patience(PATIENCE, server.stop()).await.unwrap().unwrap();
    assert!(
        before.elapsed() < Duration::from_secs(5),
        "a stop within 5 seconds"
    );
    until(|| gauge(&server, "http2Sessions") == 0).await;

    let is_closed = match patience(PATIENCE, session.clone().ready()).await.unwrap() {
        Err(_) => true,
        Ok(mut ready) => match ready.send_request(
            request_of(("POST", port), &[("content-type", BEAD_MEDIA_TYPE)]),
            true,
        ) {
            Err(_) => true,
            Ok((response, _)) => patience(PATIENCE, response).await.unwrap().is_err(),
        },
    };

    assert!(is_closed, "its session closed");
}

// HTTP/2's connection preface, and an empty SETTINGS frame (RFC 9113 §3.4, §6.5)
const PREFACE: &[u8] = b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n";
const SETTINGS: &[u8] = &[0, 0, 0, 0x4, 0, 0, 0, 0, 0];

// a PING frame of 8 octets of its own (RFC 9113 §6.7)
const PING: &[u8] = &[0, 0, 8, 0x6, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8];

// a socket under TLS to `port` offering h2, `written` written on it once secured, read until its
// end: how long that end took from its secure connect
fn watched(port: u16, written: &'static [&'static [u8]]) -> JoinHandle<Option<Duration>> {
    crate::testing::spawn(async move {
        let mut stream = secured(port, H2).await;
        let from = Instant::now();

        for bytes in written {
            stream.write_all(bytes).await.unwrap();
        }

        end_of(&mut stream, from).await.0
    })
}

// spec 15.12
#[tokio::test]
async fn holds_an_http_1_1_socket_to_both_timeouts_as_one_in_clear_a_first_head_begun_late_among_them()
 {
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(Duration::from_secs(5)),
        keep_alive_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let mut stream = secured(started.port, HTTP_1_1).await;
    let head = Post::default().request(started.port);

    rest(Duration::from_secs(4)).await;

    for what in ["a first head", "its next"] {
        assert_eq!(
            status_in_two(&mut stream, (&head, Duration::from_secs(2))).await,
            201,
            "{what}"
        );
    }

    let (took, came) = end_of(&mut stream, Instant::now()).await;

    assert_idle_end(took, "past its last answer");
    assert!(came.is_empty(), "no other response");
    started.stop().await;
}

// spec 15.12
#[tokio::test]
async fn holds_an_http_2_session_to_keep_alive_timeout_whatever_its_headers_timeout() {
    let held = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(OTHER_TIMEOUT),
        keep_alive_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let kept = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(IDLE_TIMEOUT),
        keep_alive_timeout: Some(OTHER_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let session = session_of(kept.port).await;

    // * from its handshake's end, no head read yet
    assert_idle_end(
        watched(held.port, &[PREFACE, SETTINGS]).await.unwrap(),
        "no head",
    );
    rest(PAST_IDLE_TIMEOUT).await;
    drawn_over_http_2(&session, kept.port).await;
    held.stop().await;
    kept.stop().await;
}

#[tokio::test]
async fn ends_an_http_2_session_that_reads_no_request_s_head_within_headers_timeout_its_preface_its_settings_or_its_head_never_whole()
 {
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    // * each watched from its own secure connect, all at once
    let silent = watched(started.port, &[]);
    let settled = watched(started.port, &[PREFACE, SETTINGS]);
    // a HEADERS of stream 1 that ends its stream but not its head, `:method: GET` alone
    let halfway = watched(
        started.port,
        &[PREFACE, SETTINGS, &[0, 0, 1, 0x1, 0x1, 0, 0, 0, 1, 0x82]],
    );

    assert_idle_end(silent.await.unwrap(), "no preface");
    assert_idle_end(settled.await.unwrap(), "no head");
    assert_idle_end(halfway.await.unwrap(), "a head never whole");
    started.stop().await;
}

#[tokio::test]
async fn ends_an_http_2_session_that_only_pings_within_headers_timeout() {
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let stream = secured(started.port, H2).await;
    let from = Instant::now();
    let (mut reading, mut writing) = tokio::io::split(stream);

    writing.write_all(PREFACE).await.unwrap();
    writing.write_all(SETTINGS).await.unwrap();

    // * a PING each 100 ms, written on whatever the server made of them
    let pinging = crate::testing::spawn(async move {
        loop {
            writing.write_all(PING).await.ok();
            rest(Duration::from_millis(100)).await;
        }
    });
    let (took, _) = end_of(&mut reading, from).await;

    pinging.abort();
    assert_idle_end(took, "only pings");
    started.stop().await;
}

#[tokio::test]
async fn keeps_an_http_2_session_for_headers_timeout_past_its_last_answer() {
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let stream = secured(port, H2).await;
    let (session, connection) = h2::client::handshake(stream).await.unwrap();
    let driven = crate::testing::spawn(async move { connection.await.is_ok() });
    let connect = || request_of(("POST", port), &[("content-type", BEAD_MEDIA_TYPE)]);
    let (_, fields, _) = exchanged(&session, (connect(), None)).await;
    let token = fields[CONNECTION_TOKEN_HEADER].clone();
    let handle = Arc::clone(&started.server.clients()[0].connection_handle);
    let (asking, mut sending) = sent(
        &session,
        (
            request_of(
                ("POST", port),
                &[
                    ("content-type", BEAD_MEDIA_TYPE),
                    (CONNECTION_TOKEN_HEADER, token.as_str()),
                    ("content-length", "8"),
                ],
            ),
            false,
        ),
    )
    .await;

    sending
        .send_data(Bytes::from(envelope_of(REQUEST, (1, 0))), true)
        .unwrap();

    let asked = patience(PATIENCE, asking).await.unwrap().unwrap();

    // * its answer sent 1500 ms after its head, past its timeout
    rest(Duration::from_millis(1_500)).await;
    started
        .send(&envelope_of(RESULT, (1, 0)), &handle)
        .await
        .unwrap();
    assert_eq!(
        body_of(asked.into_body()).await,
        envelope_of(RESULT, (1, 0)),
        "its answer"
    );

    // * 800 ms past that answer, another exchange on the same session
    rest(Duration::from_millis(800)).await;
    assert!(!driven.is_finished(), "its session kept past its answer");

    let (status, _, _) = exchanged(&session, (connect(), None)).await;
    let last = Instant::now();

    assert_eq!(status, 201, "answered on the same session");

    let ended = patience(PATIENCE, driven).await;

    assert_idle_end(
        ended.is_ok().then(|| last.elapsed()),
        "past its last answer",
    );
    drop(session);
    started.stop().await;
}

#[tokio::test]
async fn keeps_an_http_2_session_past_headers_timeout_while_an_answer_is_under_way() {
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let stream = secured(port, H2).await;
    let (session, connection) = h2::client::handshake(stream).await.unwrap();
    let driven = crate::testing::spawn(async move { connection.await.is_ok() });
    let (_, fields, _) = exchanged(
        &session,
        (
            request_of(("POST", port), &[("content-type", BEAD_MEDIA_TYPE)]),
            None,
        ),
    )
    .await;
    let token = fields[CONNECTION_TOKEN_HEADER].clone();
    let handle = Arc::clone(&started.server.clients()[0].connection_handle);
    let (asking, mut sending) = sent(
        &session,
        (
            request_of(
                ("POST", port),
                &[
                    ("content-type", BEAD_MEDIA_TYPE),
                    (CONNECTION_TOKEN_HEADER, token.as_str()),
                    ("content-length", "8"),
                ],
            ),
            false,
        ),
    )
    .await;

    sending
        .send_data(Bytes::from(envelope_of(REQUEST, (1, 0))), true)
        .unwrap();

    let asked = patience(PATIENCE, asking).await.unwrap().unwrap();

    // * its answer waits past its timeout three times over, and the linger after it
    rest(Duration::from_millis(3_500)).await;
    assert!(!driven.is_finished(), "its session kept");
    started
        .send(&envelope_of(RESULT, (1, 0)), &handle)
        .await
        .unwrap();
    assert_eq!(
        body_of(asked.into_body()).await,
        envelope_of(RESULT, (1, 0)),
        "its answer"
    );
    drop(session);
    started.stop().await;
}

#[tokio::test]
async fn closes_a_tls_socket_whose_handshake_does_not_end_within_headers_timeout_without_a_word() {
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    // * a socket that writes no ClientHello
    let mut socket = TcpStream::connect((HOST, started.port)).await.unwrap();
    let (took, came) = end_of(&mut socket, Instant::now()).await;

    assert_idle_end(took, "no handshake");
    assert!(came.is_empty(), "nothing written");
    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    started.stop().await;
}

#[tokio::test]
async fn draws_a_connection_over_http_2_before_its_empty_body_ends() {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let session = session_of(port).await;

    // its head says its body is empty, and its stream ends later: whether a connect has a body is
    // read from its head, never from an end of stream still to come
    let (drawing, mut sending) = sent(
        &session,
        (
            request_of(
                ("POST", port),
                &[("content-type", BEAD_MEDIA_TYPE), ("content-length", "0")],
            ),
            false,
        ),
    )
    .await;
    let drew = patience(PATIENCE, drawing).await.unwrap().unwrap();

    assert_eq!(drew.status().as_u16(), 201, "drawn before its stream ends");
    sending.send_data(Bytes::new(), true).ok();
    started.stop().await;
}

// spec 15.12; RFC 9110 §10.1.1: hyper's HTTP/2 server writes no interim response, a Platform row
#[tokio::test]
async fn sends_no_100_over_http_2_hyper_s_server_having_no_interim_response_and_answers_the_body_once_it_comes()
 {
    let started = started_secure(&waiting_for_bodies()).await;
    let port = started.port;
    let session = session_of(port).await;
    let (drew, fields, _) = exchanged(
        &session,
        (
            request_of(("POST", port), &[("content-type", BEAD_MEDIA_TYPE)]),
            None,
        ),
    )
    .await;

    assert_eq!(drew, 201, "drawn");

    let token = fields[CONNECTION_TOKEN_HEADER].as_str();
    let length = envelope_of(CANCEL, (1, 0)).len().to_string();

    for (expect, call_id) in [("100-continue", 1), ("100-Continue", 3)] {
        let request = request_of(
            ("POST", port),
            &[
                ("content-type", BEAD_MEDIA_TYPE),
                (CONNECTION_TOKEN_HEADER, token),
                ("content-length", length.as_str()),
                ("expect", expect),
            ],
        );
        // ! its informational heads polled alone: a response awaited whole skips them, and the test
        // could not fail
        let (mut response, mut sending) = sent(&session, (request, false)).await;
        let early = patience(
            NO_CONTINUE,
            poll_fn(|context| response.poll_informational(context)),
        )
        .await;

        // a 100, or a final answer before the body, fails it alike
        assert!(
            early.is_err(),
            "{expect}: nothing before its body, {early:?}"
        );
        sending
            .send_data(Bytes::from(envelope_of(CANCEL, (call_id, 0))), true)
            .unwrap();

        let interim = patience(
            PATIENCE,
            poll_fn(|context| response.poll_informational(context)),
        )
        .await
        .expect("its stream answered within patience");

        assert!(interim.is_none(), "{expect}: no 100 at all, {interim:?}");

        let answer = patience(PATIENCE, response)
            .await
            .expect("its answer within patience")
            .unwrap();

        assert_eq!(answer.status().as_u16(), 204, "{expect}: its answer");
    }

    started.stop().await;
}

// a stream's reset by its server before its client ends it, within LINGER of its answer: its
// reason, or none
async fn reset_of(sending: &mut h2::SendStream<Bytes>) -> Option<h2::Reason> {
    patience(
        crate::transport::server_bounds::LINGER,
        poll_fn(|context| sending.poll_reset(context)),
    )
    .await
    .ok()
    .and_then(Result::ok)
}

// a session's connection drawn: its token
async fn drawn_over_http_2(session: &h2::client::SendRequest<Bytes>, port: u16) -> String {
    let (drew, fields, _) = exchanged(
        session,
        (
            request_of(("POST", port), &[("content-type", BEAD_MEDIA_TYPE)]),
            None,
        ),
    )
    .await;

    assert_eq!(drew, 201, "drawn");

    fields[CONNECTION_TOKEN_HEADER].clone()
}

// a cancel on `token` over `session`: its status
async fn cancelled_over_http_2(
    session: &h2::client::SendRequest<Bytes>,
    (port, token): (u16, &str),
) -> u16 {
    let cancel = envelope_of(CANCEL, (9, 0));
    let length = cancel.len().to_string();
    let (status, _, _) = exchanged(
        session,
        (
            request_of(
                ("POST", port),
                &[
                    ("content-type", BEAD_MEDIA_TYPE),
                    (CONNECTION_TOKEN_HEADER, token),
                    ("content-length", length.as_str()),
                ],
            ),
            Some(cancel),
        ),
    )
    .await;

    status
}

/// The half over HTTP/2 of the test of HTTP's own 417 in `tests.rs`: `foo` with a length of 8 and
/// its stream left open is answered 417 whole, its stream then reset `NO_ERROR` before its client
/// ends it, and its session serves on (spec 15.12; RFC 9113 §8.1).
pub(super) async fn answers_417_over_http_2_then_resets_its_stream_no_error() {
    let started = started_secure(&waiting_for_bodies()).await;
    let port = started.port;
    let session = session_of(port).await;
    let token = drawn_over_http_2(&session, port).await;
    let (response, mut sending) = sent(
        &session,
        (
            request_of(
                ("POST", port),
                &[
                    ("content-type", BEAD_MEDIA_TYPE),
                    (CONNECTION_TOKEN_HEADER, token.as_str()),
                    ("content-length", "8"),
                    ("expect", "foo"),
                ],
            ),
            false,
        ),
    )
    .await;
    let response = patience(PATIENCE, response)
        .await
        .expect("its answer within patience")
        .unwrap();
    let fields = fields_of(&response);

    assert_eq!(response.status().as_u16(), 417, "HTTP/2: its 417");

    for name in [
        "cache-control",
        "x-content-type-options",
        "vary",
        REFUSAL_HEADER,
    ] {
        assert!(!fields.contains_key(name), "HTTP/2: no {name}, {fields:?}");
    }

    // * its body read to its END_STREAM: a reset before it would fail the read
    assert!(
        body_of(response.into_body()).await.is_empty(),
        "HTTP/2: its body empty, its stream ended"
    );
    assert_eq!(
        reset_of(&mut sending).await,
        Some(h2::Reason::NO_ERROR),
        "HTTP/2: its stream reset NO_ERROR before its client ended it"
    );
    assert_eq!(
        cancelled_over_http_2(&session, (port, &token)).await,
        204,
        "HTTP/2: its session kept"
    );
    started.stop().await;
}

// spec 15.12; RFC 9113 §8.1
#[tokio::test]
async fn resets_over_http_2_no_error_the_stream_of_a_body_refused_408_as_it_stops_after_its_answer_its_session_kept()
 {
    let started = started_secure(&HttpTransportServerOptions {
        body_grace_period: Some(Duration::from_millis(100)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let session = session_of(port).await;
    let token = drawn_over_http_2(&session, port).await;
    let (response, mut sending) = sent(
        &session,
        (
            request_of(
                ("POST", port),
                &[
                    ("content-type", BEAD_MEDIA_TYPE),
                    (CONNECTION_TOKEN_HEADER, token.as_str()),
                    ("content-length", "8"),
                ],
            ),
            false,
        ),
    )
    .await;

    // half its body, then nothing
    sending
        .send_data(
            Bytes::copy_from_slice(&envelope_of(CANCEL, (1, 0))[..4]),
            false,
        )
        .unwrap();

    let response = patience(PATIENCE, response)
        .await
        .expect("its answer within patience")
        .unwrap();

    assert_eq!(
        (
            response.status().as_u16(),
            fields_of(&response).get(REFUSAL_HEADER).cloned()
        ),
        (408, Some(HTTP_REFUSALS.too_slow.to_owned())),
        "too slow"
    );
    body_of(response.into_body()).await;
    assert_eq!(
        reset_of(&mut sending).await,
        Some(h2::Reason::NO_ERROR),
        "its stream reset NO_ERROR before its client ended it"
    );
    assert_eq!(
        cancelled_over_http_2(&session, (port, &token)).await,
        204,
        "its session kept"
    );
    started.stop().await;
}

#[tokio::test]
async fn is_secure_under_tls_whatever_it_listens_on_or_on_a_loopback_host_alone_and_carries_no_credential_toward_a_connection()
 {
    // whether a connection drawn on a server listening on `address`, under TLS or not, carries a
    // credential, and whether it is secure
    async fn secured_by((address, is_tls): (&str, bool)) -> (bool, bool) {
        let options = HttpTransportServerOptions::default();
        let server =
            HttpTransportServer::new(&if is_tls { under_tls(&options) } else { options }).unwrap();
        let port = server
            .start(&TransportServerStartOptions {
                address: Some(address.to_owned()),
                find_open_port: Some(true),
                ..TransportServerStartOptions::default()
            })
            .await
            .unwrap()
            .port;

        if is_tls {
            let session = session_of(port).await;

            exchanged(
                &session,
                (
                    request_of(("POST", port), &[("content-type", BEAD_MEDIA_TYPE)]),
                    None,
                ),
            )
            .await;
        } else {
            posted(port, &Post::default()).await;
        }

        let handle = Arc::clone(&server.clients()[0].connection_handle);
        let secured = (
            server.carries_credential(&handle),
            server.is_secure(&handle),
        );

        server.stop().await.unwrap();

        secured
    }

    assert_eq!(
        [
            secured_by(("0.0.0.0", true)).await,
            secured_by(("0.0.0.0", false)).await,
            secured_by((HOST, true)).await,
            secured_by((HOST, false)).await,
        ],
        [(false, true), (false, false), (false, true), (false, true)],
        "under TLS wherever it listens, or on the loopback"
    );

    // its application's word over TLS: TLS terminated on a server of its own that serves the
    // network in the clear
    let started = started_secure(&HttpTransportServerOptions {
        secure: Some(false),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let session = session_of(started.port).await;

    exchanged(
        &session,
        (
            request_of(("POST", started.port), &[("content-type", BEAD_MEDIA_TYPE)]),
            None,
        ),
    )
    .await;

    let handle = Arc::clone(&started.server.clients()[0].connection_handle);

    assert!(!started.server.is_secure(&handle), "told it is not");
    started.stop().await;
}

// a small answer's bytes past its header, and a large one's
const SMALL: usize = 92;
const LARGE: usize = 16_777_216;

// an exchange to come: its connection, and how many bytes its answer holds past its header
struct Ask {
    handle: ConnectionHandle,
    token: String,
    extra: usize,
}

// what draws the connection of each answer of `extras`, over sockets of their own
async fn asks_of(started: &Started, extras: [usize; 2]) -> [Ask; 2] {
    let mut asks = Vec::new();

    for extra in extras {
        let answered = https_of(started.port, &Post::default().request(started.port)).await;
        let drawn = started.recorder.told().connections;

        asks.push(Ask {
            handle: Arc::clone(drawn.last().unwrap()),
            token: answered.head.fields[CONNECTION_TOKEN_HEADER].clone(),
            extra,
        });
    }

    asks.try_into().ok().unwrap()
}

// `ask`'s answer sent once its request is heard
async fn answered(started: &Started, ask: &Ask) {
    patience(PATIENCE, async {
        while !started
            .recorder
            .told()
            .messages
            .iter()
            .any(|(_, handle)| *handle == ask.handle)
        {
            rest(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let message = TransportMessage {
        caller_address: None,
        is_credential: false,
        data: Bytes::from(envelope_of(RESULT, (1, ask.extra))),
        credential: None,
        address: None,
        port: None,
        may_overtake: false,
        is_text: false,
    };

    drop(started.server.send(message, &ask.handle).unwrap());
}

// the lengths of two answers one after the other on one HTTP/1.1 socket
async fn read_in_turn(started: &Started, (port, asks): (u16, [Ask; 2])) -> Vec<usize> {
    let mut stream = secured(port, HTTP_1_1).await;
    let mut read = vec![0_u8; 65_536];
    let mut lengths = Vec::new();

    for ask in &asks {
        let mut reader = ResponseReader::new();
        let request = Post {
            token: Some(&ask.token),
            body: envelope_of(REQUEST, (1, 0)),
            ..Post::default()
        };

        rest(Duration::from_millis(200)).await;
        stream.write_all(&request.request(port)).await.unwrap();
        answered(started, ask).await;

        while reader.response().is_none() && reader.failed().is_none() {
            match stream.read(&mut read).await {
                Ok(0) | Err(_) => reader.end(),
                Ok(count) => reader.feed(&read[..count]),
            }
        }

        lengths.push(reader.response().map_or(0, |response| response.body.len()));
    }

    lengths
}

// the length of an answer of h2's, what came of it where it did not come whole
async fn length_of(response: h2::client::ResponseFuture) -> usize {
    let Ok(response) = response.await else {
        return 0;
    };
    let mut body = response.into_body();
    let mut length = 0_usize;

    while let Some(Ok(data)) = body.data().await {
        length = length.saturating_add(data.len());
        body.flow_control().release_capacity(data.len()).ok();
    }

    length
}

// the lengths of two answers of one HTTP/2 session, a small first one read before the second goes
async fn read_at_once(started: &Started, (port, asks): (u16, [Ask; 2])) -> Vec<usize> {
    let (session, connection) = h2::client::Builder::new()
        .initial_window_size(16_777_216)
        .initial_connection_window_size(67_108_864)
        .handshake::<_, Bytes>(secured(port, H2).await)
        .await
        .unwrap();

    drop(crate::testing::spawn(async move {
        connection.await.ok();
    }));

    let mut lengths = Vec::new();
    let mut reads = Vec::new();

    for ask in &asks {
        let request = request_of(
            ("POST", port),
            &[
                ("content-type", BEAD_MEDIA_TYPE),
                (CONNECTION_TOKEN_HEADER, &ask.token),
            ],
        );
        let (response, mut stream) = sent(&session, (request, false)).await;

        stream
            .send_data(Bytes::from(envelope_of(REQUEST, (1, 0))), true)
            .unwrap();
        answered(started, ask).await;

        if ask.extra == SMALL && reads.is_empty() {
            lengths.push(length_of(response).await);
        } else {
            reads.push(crate::testing::spawn(length_of(response)));
        }

        rest(Duration::from_millis(200)).await;
    }

    for reading in reads {
        lengths.push(reading.await.unwrap());
    }

    lengths
}

// spec 15.12
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keeps_a_client_that_reads_all_along_through_a_small_answer_and_a_large_one_over_http_1_1_and_http_2_whichever_goes_first()
 {
    let started = started_secure(&HttpTransportServerOptions {
        minimum_send_bytes_per_second: Some(100_000),
        send_grace_period: Some(Duration::from_secs(1)),
        ..HttpTransportServerOptions::default()
    })
    .await;

    // 100 bytes have 1 s, and 16 MiB 168 s. The client reads 300,000 bytes a second for 5 s, then
    // freely: the grace, a second of check, one of a platform's heartbeat and the 2 s of 15.12
    let mut relays = Vec::new();

    for _ in 0..3 {
        relays.push(SlowRelay::to(started.port, 300_000).await.unwrap());
    }

    // * drawn one after another, since a connection is told by its handle alone, then read at once
    let first = asks_of(&started, [SMALL, LARGE]).await;
    let second = asks_of(&started, [SMALL, LARGE]).await;
    let third = asks_of(&started, [LARGE, SMALL]).await;
    let (in_turn, small_first, large_first, ()) = tokio::join!(
        read_in_turn(&started, (relays[0].port(), first)),
        read_at_once(&started, (relays[1].port(), second)),
        read_at_once(&started, (relays[2].port(), third)),
        async {
            rest(Duration::from_secs(5)).await;

            for relay in &relays {
                relay.free();
            }
        },
    );

    assert_eq!(
        (in_turn, small_first, large_first),
        (
            vec![SMALL + 8, LARGE + 8],
            vec![SMALL + 8, LARGE + 8],
            vec![LARGE + 8, SMALL + 8]
        ),
        "each read whole"
    );

    let told = started.recorder.told();

    assert_eq!(told.errors, vec![], "nothing reported");
    assert_eq!(told.closes, vec![], "no connection lost");
    drop(relays);
    started.stop().await;
}

// the reason a body of h2's was reset for, its bytes dropped as they come and never released
async fn reason_of(response: h2::client::ResponseFuture) -> Option<h2::Reason> {
    let mut body = match response.await {
        Ok(response) => response.into_body(),
        Err(error) => return error.reason(),
    };

    while let Some(data) = body.data().await {
        if let Err(error) = data {
            return error.reason();
        }
    }

    None
}

// a request of `ask`'s connection over `session` of h2's, heard by the server
async fn request_heard(
    started: &Started,
    (session, ask): (&h2::client::SendRequest<Bytes>, &Ask),
) -> h2::client::ResponseFuture {
    let before = started.recorder.told().messages.len();
    let request = request_of(
        ("POST", started.port),
        &[
            ("content-type", BEAD_MEDIA_TYPE),
            (CONNECTION_TOKEN_HEADER, &ask.token),
        ],
    );
    let (response, mut stream) = sent(session, (request, false)).await;

    stream
        .send_data(Bytes::from(envelope_of(REQUEST, (1, 0))), true)
        .unwrap();
    started.recorder.messages(before.saturating_add(1)).await;

    response
}

// `envelope` sent to `ask`'s connection, its send's outcome to come
fn send_of(started: &Started, (ask, envelope): (&Ask, Vec<u8>)) -> JoinHandle<bool> {
    let message = TransportMessage {
        caller_address: None,
        is_credential: false,
        data: Bytes::from(envelope),
        credential: None,
        address: None,
        port: None,
        may_overtake: false,
        is_text: false,
    };
    let sent = started.server.send(message, &ask.handle).unwrap();

    crate::testing::spawn(async move {
        match sent {
            Sent::Done => true,
            Sent::Later(later) => later.await.is_ok(),
        }
    })
}

// a session of h2's, its streams' windows and its own as given, driven until `held` is told: its
// socket is then read no more, and kept
async fn session_held(
    port: u16,
    ((of_streams, own), held): ((u32, u32), Arc<tokio::sync::Notify>),
) -> h2::client::SendRequest<Bytes> {
    let (session, mut connection) = h2::client::Builder::new()
        .initial_window_size(of_streams)
        .initial_connection_window_size(own)
        .handshake::<_, Bytes>(secured(port, H2).await)
        .await
        .unwrap();

    drop(crate::testing::spawn(async move {
        tokio::select! {
            _ended = &mut connection => {}
            () = held.notified() => core::future::pending::<()>().await,
        }
    }));

    session
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resets_over_http_2_the_stream_of_an_answer_and_of_a_listen_s_batch_that_its_client_takes_too_slowly_internal_error()
 {
    for kind in ["answer", "batch"] {
        let started = started_secure(&HttpTransportServerOptions {
            minimum_send_bytes_per_second: Some(1_000),
            send_grace_period: Some(Duration::from_millis(200)),
            ..HttpTransportServerOptions::default()
        })
        .await;
        // ! a window of 1: at 0, hyper holds the piece it was given and hears no body fail, a row
        // of docs/support.md
        let session = session_held(started.port, ((1, 65_535), Arc::default())).await;
        let (_, fields, _) = exchanged(
            &session,
            (
                request_of(
                    ("POST", started.port),
                    &[("content-type", BEAD_MEDIA_TYPE), (LISTEN_HEADER, "?1")],
                ),
                None,
            ),
        )
        .await;
        let ask = Ask {
            handle: Arc::clone(started.recorder.told().connections.last().unwrap()),
            token: fields[CONNECTION_TOKEN_HEADER].clone(),
            extra: SMALL,
        };
        let (response, envelope) = if kind == "answer" {
            (
                request_heard(&started, (&session, &ask)).await,
                envelope_of(RESULT, (1, SMALL)),
            )
        } else {
            let request = request_of(
                ("GET", started.port),
                &[
                    (CONNECTION_TOKEN_HEADER, &ask.token),
                    ("bead-after", "0"),
                    ("bead-wait", "20000"),
                ],
            );
            let (response, _) = sent(&session, (request, true)).await;

            (
                response,
                envelope_of(EnvelopeKind::Notification.byte(), (2, 40)),
            )
        };

        let has_gone = send_of(&started, (&ask, envelope));

        assert_eq!(
            patience(PATIENCE, reason_of(response)).await.unwrap(),
            Some(h2::Reason::INTERNAL_ERROR),
            "{kind}"
        );
        assert_eq!(
            started.recorder.closes(1).await,
            vec![(false, Arc::clone(&ask.handle))],
            "{kind}: its connection"
        );
        assert_eq!(
            gauge(&started.server, "http2Sessions"),
            1,
            "{kind}: its session kept"
        );
        // an answer's send fails with it, and a batch's settled as its outbox took it
        assert_eq!(
            patience(PATIENCE, has_gone).await.unwrap().unwrap(),
            kind == "batch",
            "{kind}: its send"
        );
        started.stop().await;
    }
}

// at a window of 0 hyper holds the piece it was given and hears no body fail, a row of
// docs/support.md
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fails_over_http_2_the_send_of_an_answer_whose_window_is_exactly_0_past_its_deadline_and_keeps_its_session()
 {
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(Duration::from_secs(1)),
        minimum_send_bytes_per_second: Some(1_000),
        send_grace_period: Some(Duration::from_millis(200)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    // ! its connections drawn first: a session idle past headers timeout ends
    let asks = asks_of(&started, [SMALL, SMALL]).await;
    let session = session_held(started.port, ((0, 65_535), Arc::default())).await;
    let response = request_heard(&started, (&session, &asks[0])).await;
    // ! an exchange its router never answers, which keeps the session from its idle span
    let held = request_heard(&started, (&session, &asks[1])).await;

    assert!(
        !patience(
            PATIENCE,
            send_of(&started, (&asks[0], envelope_of(RESULT, (1, SMALL))))
        )
        .await
        .unwrap()
        .unwrap(),
        "its send"
    );

    assert_eq!(
        started.recorder.closes(1).await,
        vec![(false, Arc::clone(&asks[0].handle))],
        "its connection"
    );
    // headers timeout, the 2 s of 15.12, a second of a platform's check and a margin: the other
    // exchange is under way still
    rest(Duration::from_millis(4_500)).await;
    assert_eq!(gauge(&started.server, "http2Sessions"), 1, "its session");
    drop((response, held));
    started.stop().await;
}

// spec 15.12; RFC 9113 §6.9.1
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resets_over_http_2_the_answer_left_unread_past_its_deadline_and_keeps_one_that_waits_behind_it_for_their_session_s_window()
 {
    // 1 MiB takes 2.1 s at the rate, and 20,000 bytes have the grace alone
    let started = started_secure(&HttpTransportServerOptions {
        minimum_send_bytes_per_second: Some(500_000),
        send_grace_period: Some(Duration::from_millis(200)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    // ! its streams' windows are wide, so what holds an answer is its session's, 65,535 octets
    let session = session_held(started.port, ((8_388_608, 65_535), Arc::default())).await;
    let asks = asks_of(&started, [1_048_576, 20_000]).await;
    let first = request_heard(&started, (&session, &asks[0])).await;
    let first_sent = send_of(&started, (&asks[0], envelope_of(RESULT, (1, 1_048_576))));

    // the first fills the session's window before the second is handed
    rest(Duration::from_millis(300)).await;

    let second = request_heard(&started, (&session, &asks[1])).await;
    let second_sent = send_of(&started, (&asks[1], envelope_of(RESULT, (1, 20_000))));
    // its client lets the first go at its reset, which gives the session's window back
    let (reason, length) = tokio::join!(
        patience(PATIENCE, reason_of(first)),
        patience(Duration::from_secs(10), length_of(second))
    );

    assert_eq!(
        (reason.unwrap(), length.unwrap()),
        (Some(h2::Reason::INTERNAL_ERROR), 20_008),
        "the first reset, the second read whole"
    );
    assert_eq!(
        (first_sent.await.unwrap(), second_sent.await.unwrap()),
        (false, true),
        "their sends"
    );
    assert_eq!(
        started.recorder.told().closes,
        vec![(false, Arc::clone(&asks[0].handle))],
        "the first's connection alone"
    );
    assert_eq!(gauge(&started.server, "http2Sessions"), 1, "its session");
    started.stop().await;
}

// spec 15.12; RFC 9113 §5.4.2
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn drops_over_http_2_each_at_its_own_deadline_the_answers_of_connections_whose_session_s_window_another_answer_filled()
 {
    // its session is not idle within the test
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(Duration::from_secs(20)),
        minimum_send_bytes_per_second: Some(1_000_000_000),
        send_grace_period: Some(Duration::from_millis(200)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let session = session_held(started.port, ((65_535, 65_535), Arc::default())).await;
    let mut asks = Vec::from(asks_of(&started, [65_527, SMALL]).await);

    asks.extend(asks_of(&started, [SMALL, SMALL]).await);

    let mut responses = Vec::new();
    let mut sends = Vec::new();

    // the first fills its session's window, 65,535 octets, which its client never gives back
    for ask in &asks {
        responses.push(request_heard(&started, (&session, ask)).await);
        sends.push(send_of(
            &started,
            (ask, envelope_of(RESULT, (1, ask.extra))),
        ));
        rest(Duration::from_millis(100)).await;
    }

    let mut has_gone = Vec::new();

    for sent in sends {
        has_gone.push(patience(PATIENCE, sent).await.unwrap().unwrap());
    }

    assert_eq!(has_gone, vec![true, false, false, false], "their sends");
    assert_eq!(
        started.recorder.closes(3).await,
        asks.iter()
            .skip(1)
            .map(|ask| (false, Arc::clone(&ask.handle)))
            .collect::<Vec<_>>(),
        "each late one's connection"
    );
    assert_eq!(gauge(&started.server, "http2Sessions"), 1, "its session");
    drop(responses);
    drop(session);
    started.stop().await;
}

// the exchanges asked on `ask`'s connection over `session` for each call id, heard
async fn asked_at_once(
    started: &Started,
    (session, (ask, call_ids)): (&h2::client::SendRequest<Bytes>, (&Ask, &[u32])),
) -> Vec<h2::client::ResponseFuture> {
    let mut responses = Vec::new();

    for call_id in call_ids {
        let before = started.recorder.told().messages.len();

        responses.push(asked_on(session, (asking(started, ask), *call_id)).await);
        started.recorder.messages(before.saturating_add(1)).await;
    }

    responses
}

// the head of a request on the connection of `ask`
fn asking(started: &Started, ask: &Ask) -> ::http::Request<()> {
    request_of(
        ("POST", started.port),
        &[
            ("content-type", BEAD_MEDIA_TYPE),
            (CONNECTION_TOKEN_HEADER, &ask.token),
        ],
    )
}

// the request of `call_id` over `session`, its head `request`
async fn asked_on(
    session: &h2::client::SendRequest<Bytes>,
    (request, call_id): (::http::Request<()>, u32),
) -> h2::client::ResponseFuture {
    let (response, mut stream) = sent(session, (request, false)).await;

    stream
        .send_data(Bytes::from(envelope_of(REQUEST, (call_id, 0))), true)
        .unwrap();

    response
}

// the answer to `call_id` sent to the connection of `ask`, its send's outcome to come
fn answer_of(started: &Started, (ask, call_id): (&Ask, u32)) -> JoinHandle<bool> {
    send_of(started, (ask, envelope_of(RESULT, (call_id, ask.extra))))
}

// spec 15.7, 15.12; RFC 9113 §6.9.1, §9.1
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn loses_with_an_http_2_answer_past_its_deadline_each_other_its_connection_still_writes_reported_once_and_ends_their_session_within_2_seconds_of_headers_timeout_past_it()
 {
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(Duration::from_secs(2)),
        minimum_send_bytes_per_second: Some(1_000_000_000),
        send_grace_period: Some(Duration::from_millis(200)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    // ! its connection drawn first: a session idle past headers timeout ends
    let [stuck, _] = asks_of(&started, [100_000, 0]).await;
    // a session's window is 65,535 octets, which the first answer fills and its client never gives back
    let session = session_held(started.port, ((65_535, 65_535), Arc::default())).await;
    let call_ids = [1, 3, 5, 7, 9, 11, 13, 15];
    let responses = asked_at_once(&started, (&session, (&stuck, &call_ids))).await;
    let sends = call_ids.map(|call_id| answer_of(&started, (&stuck, call_id)));
    let mut dropped = Vec::new();

    for sent in sends {
        assert!(
            !patience(PATIENCE, sent).await.unwrap().unwrap(),
            "its send"
        );
        dropped.push(Instant::now());
    }

    // one after another, a second's check would part each from the next
    assert!(
        dropped[7].duration_since(dropped[0]) < Duration::from_millis(900),
        "all with the first"
    );
    patience(Duration::from_secs(10), async {
        while gauge(&started.server, "http2Sessions") > 0 {
            rest(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("its session ended");

    let took = dropped[0].elapsed();

    assert!(
        took > Duration::from_millis(1_900) && took < Duration::from_secs(7),
        "headers timeout, the 2 s of 15.12 and those of its close: {took:?}"
    );

    let told = started.recorder.told();

    assert_eq!(
        (told.closes, told.errors.len()),
        (vec![(false, stuck.handle)], 1),
        "reported once"
    );
    drop(responses);
    started.stop().await;
}

// spec 15.7, 15.12; RFC 9113 §5.4.2
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keeps_an_http_2_session_past_another_connection_s_drop_headers_timeout_and_2_seconds_each_answer_its_client_reads_told_as_sent()
 {
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(Duration::from_secs(1)),
        minimum_send_bytes_per_second: Some(1_000_000_000),
        send_grace_period: Some(Duration::from_millis(200)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    // ! its connections drawn first: a session idle past headers timeout ends
    let [stuck, read] = asks_of(&started, [100_000, 1_000]).await;
    // the windows of its streams alone hold an answer, 65,535 octets never given back
    let session = session_held(started.port, ((65_535, 8_388_608), Arc::default())).await;
    let responses = asked_at_once(&started, (&session, (&stuck, &[1, 3]))).await;

    for sent in [1, 3].map(|call_id| answer_of(&started, (&stuck, call_id))) {
        assert!(
            !patience(PATIENCE, sent).await.unwrap().unwrap(),
            "its send"
        );
    }

    for response in responses {
        assert_eq!(
            patience(PATIENCE, reason_of(response)).await.unwrap(),
            Some(h2::Reason::INTERNAL_ERROR),
            "its stream"
        );
    }

    let dropped = Instant::now();
    let mut call_id = 1;

    // headers timeout, the 2 s of 15.12, the 2 s of a close and a second of a platform's check
    while dropped.elapsed() < Duration::from_secs(6) {
        let before = started.recorder.told().messages.len();
        let response = asked_on(&session, (asking(&started, &read), call_id)).await;

        started.recorder.messages(before.saturating_add(1)).await;

        let sent = answer_of(&started, (&read, call_id));

        assert_eq!(
            patience(PATIENCE, length_of(response)).await.unwrap(),
            1_008,
            "read whole"
        );
        assert!(patience(PATIENCE, sent).await.unwrap().unwrap(), "its send");
        call_id += 2;
        rest(Duration::from_millis(250)).await;
    }

    assert_eq!(
        (
            started.recorder.told().closes,
            gauge(&started.server, "http2Sessions")
        ),
        (vec![(false, stuck.handle)], 1),
        "the stuck one's connection alone, its session kept"
    );
    started.stop().await;
}

// spec 15.12; RFC 9113 §6.9.1, §9.1
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ends_an_http_2_session_whose_client_never_gives_its_window_back_within_2_seconds_of_headers_timeout_past_its_last_answer_s_drop_an_answer_it_read_whole_told_as_sent()
 {
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(Duration::from_secs(2)),
        minimum_send_bytes_per_second: Some(1_000_000_000),
        send_grace_period: Some(Duration::from_millis(200)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    // ! a session's window is 65,535 octets, which the second answer fills and its client never
    // gives back: h2 gives back what is released alone
    let session = session_held(started.port, ((65_535, 65_535), Arc::default())).await;
    let asks = asks_of(&started, [1_000, 100_000]).await;
    let mut bodies = Vec::new();

    for ask in &asks {
        let response = request_heard(&started, (&session, ask)).await;

        assert_eq!(
            patience(
                PATIENCE,
                send_of(&started, (ask, envelope_of(RESULT, (1, ask.extra))))
            )
            .await
            .unwrap()
            .unwrap(),
            ask.extra == 1_000,
            "the send of {} octets, its session open: {}",
            ask.extra,
            gauge(&started.server, "http2Sessions")
        );
        bodies.push(response.await.unwrap().into_body());
    }

    let dropped = Instant::now();

    assert_eq!(gauge(&started.server, "http2Sessions"), 1, "its session");

    let mut octets = 0;

    while let Some(data) = bodies[0].data().await {
        octets += data.unwrap().len();

        if octets == 1_008 {
            break;
        }
    }

    assert_eq!(octets, 1_008, "the first read whole");
    patience(Duration::from_secs(10), async {
        while gauge(&started.server, "http2Sessions") > 0 {
            rest(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("its session ended");

    let took = dropped.elapsed();

    assert!(
        took > Duration::from_millis(1_900) && took < Duration::from_millis(7_000),
        "headers timeout, the 2 s of 15.12 and those of its close: {took:?}"
    );
    assert_eq!(
        started.recorder.told().closes,
        vec![(false, Arc::clone(&asks[1].handle))],
        "the second's connection alone"
    );
    drop(bodies);
    started.stop().await;
}

// RFC 9113 §6.9.1; a row of docs/support.md
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tells_the_end_of_an_http_2_answer_that_fills_its_session_s_window_or_its_stream_s_that_window_never_given_back()
 {
    let started = started_secure(&HttpTransportServerOptions::default()).await;
    let asks = asks_of(&started, [65_527, 65_527]).await;

    // the window its answer fills, at 65,535 octets, the other wide: h2 gives back what is released
    // alone
    for (ask, windows) in asks.iter().zip([(1_048_576, 65_535), (65_535, 1_048_576)]) {
        let session = session_held(started.port, (windows, Arc::default())).await;
        let response = request_heard(&started, (&session, ask)).await;

        assert!(
            patience(
                PATIENCE,
                send_of(&started, (ask, envelope_of(RESULT, (1, ask.extra))))
            )
            .await
            .unwrap()
            .unwrap(),
            "its send, {windows:?}"
        );

        let mut body = response.await.unwrap().into_body();
        let mut octets = 0;

        while let Some(data) = patience(PATIENCE, body.data()).await.expect("its end told") {
            octets += data.unwrap().len();
        }

        assert_eq!(octets, 65_535, "read whole, {windows:?}");
    }

    started.stop().await;
}

// spec 15.7, 15.12; RFC 9113 §9.1
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ends_an_http_2_session_whose_socket_takes_nothing_more_within_2_seconds_of_headers_timeout_past_its_last_answer_s_drop_each_send_failed_at_its_deadline()
 {
    let started = started_secure(&HttpTransportServerOptions {
        headers_timeout: Some(Duration::from_secs(2)),
        minimum_send_bytes_per_second: Some(1_000_000_000),
        send_grace_period: Some(Duration::from_millis(200)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let held = Arc::new(tokio::sync::Notify::new());
    let session = session_held(
        started.port,
        ((134_217_728, 134_217_728), Arc::clone(&held)),
    )
    .await;
    let asks = asks_of(&started, [67_108_864, 16_777_216]).await;
    let responses = [
        request_heard(&started, (&session, &asks[0])).await,
        request_heard(&started, (&session, &asks[1])).await,
    ];

    // * its client reads its socket no more
    held.notify_one();
    rest(Duration::from_millis(50)).await;

    let sends = asks
        .each_ref()
        .map(|ask| send_of(&started, (ask, envelope_of(RESULT, (1, ask.extra)))));

    // each at its deadline, a second of check and the 2 s of 15.12 past the one ahead of it: its
    // connection alone, its session kept
    for count in 1..=asks.len() {
        let begun = Instant::now();
        let closes = started.recorder.closes(count).await;

        assert!(
            begun.elapsed() < Duration::from_millis(3_200),
            "answer {count}: {:?}",
            begun.elapsed()
        );
        assert_eq!(
            (closes, gauge(&started.server, "http2Sessions")),
            (
                asks.iter()
                    .take(count)
                    .map(|ask| (false, Arc::clone(&ask.handle)))
                    .collect(),
                1
            )
        );
    }

    let dropped = Instant::now();

    patience(Duration::from_secs(10), async {
        while gauge(&started.server, "http2Sessions") > 0 {
            rest(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("its session ended");

    let took = dropped.elapsed();

    assert!(
        took > Duration::from_millis(1_900) && took < Duration::from_millis(7_000),
        "headers timeout, the 2 s of 15.12 and those of its close: {took:?}"
    );

    for (index, sent) in sends.into_iter().enumerate() {
        assert!(
            !patience(PATIENCE, sent).await.unwrap().unwrap(),
            "answer {index} lost"
        );
    }

    drop(responses);
    started.stop().await;
}

// spec 15.7, 15.12: a stop ends each socket once what it answers went, or is lost
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ends_after_its_stop_an_http_2_session_whose_last_answer_is_lost_at_a_window_of_0_within_2_seconds_of_its_drop()
 {
    let started = started_secure(&HttpTransportServerOptions {
        minimum_send_bytes_per_second: Some(1_000_000),
        send_grace_period: Some(Duration::from_millis(500)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let asks = asks_of(&started, [SMALL, SMALL]).await;
    let session = session_held(started.port, ((0, 65_535), Arc::default())).await;
    let response = request_heard(&started, (&session, &asks[0])).await;
    let sent = send_of(&started, (&asks[0], envelope_of(RESULT, (1, SMALL))));

    rest(Duration::from_millis(100)).await;
    // ! its stop comes while the answer is under way, before its deadline
    started.stop().await;
    assert!(
        !patience(PATIENCE, sent).await.unwrap().unwrap(),
        "its send"
    );

    let lost = Instant::now();

    // the 2 s of a close, a second of a platform's check and a margin
    while gauge(&started.server, "http2Sessions") > 0 {
        assert!(
            lost.elapsed() < Duration::from_secs(8),
            "its session, {:?} past the drop, its server stopped",
            lost.elapsed()
        );
        rest(Duration::from_millis(20)).await;
    }

    drop(response);
}

// spec 15.12: at a window of 0 hyper holds each piece, which its window lets h2 take before its reset
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn writes_over_http_2_no_byte_of_an_answer_lost_at_a_session_s_window_of_0_before_its_reset_once_it_opens()
 {
    // * which of h2's writes and hyper's reset comes first is a race: 60 answers, 5 times
    for _ in 0..5 {
        let started = started_secure(&HttpTransportServerOptions {
            minimum_send_bytes_per_second: Some(1_000_000_000),
            send_grace_period: Some(Duration::from_millis(200)),
            ..HttpTransportServerOptions::default()
        })
        .await;
        let [first, stuck] = asks_of(&started, [65_527, 992]).await;
        // the first answer fills its session's window, 65,535 octets
        let session = session_held(started.port, ((8_388_608, 65_535), Arc::default())).await;
        let response = request_heard(&started, (&session, &first)).await;
        let has_gone = send_of(&started, (&first, envelope_of(RESULT, (1, first.extra))));
        let mut reading = patience(PATIENCE, response)
            .await
            .unwrap()
            .unwrap()
            .into_body();
        let mut came = 0_usize;

        while came < 65_535 {
            let data = patience(PATIENCE, reading.data()).await.unwrap();

            came = came.saturating_add(data.unwrap().unwrap().len());
        }

        assert!(has_gone.await.unwrap(), "the first told as sent");

        let call_ids: Vec<u32> = (0..60_u32).map(|ordinal| ordinal * 2 + 1).collect();
        let responses = asked_at_once(&started, (&session, (&stuck, &call_ids))).await;
        let sends: Vec<_> = call_ids
            .iter()
            .map(|call_id| answer_of(&started, (&stuck, *call_id)))
            .collect();

        for sent in sends {
            assert!(!patience(PATIENCE, sent).await.unwrap().unwrap(), "lost");
        }

        reading.flow_control().release_capacity(came).unwrap();

        let lengths = responses
            .into_iter()
            .map(|response| crate::testing::spawn(length_of(response)))
            .collect::<Vec<_>>();

        for length in lengths {
            assert_eq!(
                patience(PATIENCE, length).await.unwrap().unwrap(),
                0,
                "nothing before its reset"
            );
        }

        started.stop().await;
    }
}
