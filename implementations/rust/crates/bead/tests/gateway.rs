//! The Rust side's gateway, the twins of `http-gateway.test.ts` and `HttpGatewayTests.cs`: a gateway
//! of beadc's table of the `Transcoding` service, its server joined, called over a real socket on
//! its own listener or mounted by `answer`: its methods, its document, a stream's reconnection, a
//! command, what it reports, and the words of each refusal of its gates and its bounds (transcoding
//! 2 to 11, spec 9.0).

#![expect(
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "a twin's helpers fail it as its own lines do"
)]

use core::fmt::Write as _;
use core::future::poll_fn;
use core::pin::Pin;
use core::task::{Context, Poll};
use core::time::Duration;
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use bead::testing::slow_relay::SlowRelay;
use bead::testing::wire::{Exchange, ExchangeOptions, Response};
use bead::testing::{no_host_forms, patience, rest};
use bead::{
    ConnectionHandle, GatewayAuthorization, HttpGatewayBody, HttpGatewayOptions, ServerListener,
    ServerTransport,
};
use bead_interop::transcoding::generated::bead_http::OPENAPI_DOCUMENT;
use bead_interop::transcoding::generated::messages::bead::transcoding::v1::{
    Edges, Everything, Needs, Tick,
};
use bead_interop::transcoding::generated::services::bead::transcoding::v1::TranscodingProcedures;
use bead_interop::transcoding::{TranscodingFixture, TranscodingFixtureOptions, gateway_options};
use bead_protobuf::ProtoCodec;
use buffa_types::google::protobuf::Empty;
use bytes::Bytes;
use http_body::{Body, Frame};
use sha2::{Digest, Sha256};

// how long an exchange waits for what it expects
const PATIENCE: Duration = Duration::from_secs(5);

const HOST: &str = "127.0.0.1";

// the origin the file's defaults list
const ORIGIN: &str = "https://app.example";

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// ── Its fixture ───────────────────────────────────────────────────────────────

// a gateway of the file's defaults, `adjust`'s changes over them, listening or mounted
async fn started_with<F>((adjust, listens): (F, bool)) -> TranscodingFixture
where
    F: FnOnce(&mut HttpGatewayOptions),
{
    let mut gateway = gateway_options().expect("the gateway's options");

    gateway.origins = Some(vec![ORIGIN.to_owned()]);
    adjust(&mut gateway);

    let mut options = TranscodingFixtureOptions::new(&gateway);

    options.listens = Some(listens);

    TranscodingFixture::start(&options)
        .await
        .expect("the fixture")
}

async fn started() -> TranscodingFixture {
    started_with((|_: &mut HttpGatewayOptions| {}, true)).await
}

// what its gateway reported, in its order
fn reported_by(fixture: &TranscodingFixture) -> Arc<Mutex<Vec<String>>> {
    let reported = Arc::new(Mutex::new(Vec::new()));
    let reporting = Arc::clone(&reported);

    fixture.gateway.on_error(Arc::new(move |error| {
        locked(&reporting).push(error.to_string());
    }));

    reported
}

// the connections its in-memory transport draws, each by its client's address and port
#[derive(Debug, Default)]
struct Drawn {
    peers: Mutex<Vec<(String, u16)>>,
    count: AtomicUsize,
    memory: Mutex<Option<bead::MemoryTransportServer>>,
}

impl ServerListener for Drawn {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        self.count.fetch_add(1, Ordering::SeqCst);

        let memory = locked(&self.memory).clone();

        if let Some(memory) = memory {
            for client in memory.clients() {
                if &client.connection_handle == connection_handle {
                    locked(&self.peers).push((client.address, client.port.unwrap_or(0)));
                }
            }
        }
    }
}

fn drawn_by(fixture: &TranscodingFixture) -> Arc<Drawn> {
    let drawn = Arc::new(Drawn::default());

    *locked(&drawn.memory) = Some(fixture.memory.clone());

    let listener: Arc<dyn ServerListener> = Arc::<Drawn>::clone(&drawn);

    fixture.memory.listen(listener);

    drawn
}

async fn until<F: Fn() -> bool + Send + Sync>(holds: F) {
    patience(PATIENCE, async {
        while !holds() {
            rest(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("it held in time");
}

// ── Its exchanges ─────────────────────────────────────────────────────────────

// a refusal or a failure of the gateway's own, as a request meets it: its request's line and
// fields, its status, its words; its body, and its mark, none for a failure of its own
struct OwnCase<'a> {
    lines: &'a [&'a str],
    status: u16,
    words: &'a str,
    body: &'a str,
    reason: Option<&'a str>,
}

// a case's request: its host but where it gives one, its length but under a transfer-encoding,
// its socket closed after it
fn octets_of(port: u16, given: &OwnCase<'_>) -> Vec<u8> {
    let mut lines = vec![given.lines[0].to_owned()];
    let fields = &given.lines[1..];

    if !fields
        .iter()
        .any(|field| field.to_ascii_lowercase().starts_with("host:"))
    {
        lines.push(format!("host: {HOST}:{port}"));
    }

    lines.extend(fields.iter().map(|field| (*field).to_owned()));

    if !given.body.is_empty()
        && !fields
            .iter()
            .any(|field| field.to_ascii_lowercase().starts_with("transfer-encoding:"))
    {
        lines.push(format!("content-length: {}", given.body.len()));
    }

    lines.extend([
        "connection: close".to_owned(),
        String::new(),
        given.body.to_owned(),
    ]);
    lines.join("\r\n").into_bytes()
}

fn address_of(port: u16) -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], port))
}

async fn opened(port: u16, octets: &[u8]) -> Exchange {
    Exchange::open(octets, &ExchangeOptions::new(address_of(port)))
        .await
        .expect("a socket to the gateway")
}

async fn exchanged(port: u16, octets: &[u8]) -> Response {
    opened(port, octets)
        .await
        .response(PATIENCE)
        .await
        .expect("a response")
}

fn field<'a>(response: &'a Response, name: &str) -> Option<&'a str> {
    response.head.fields.get(name).map(String::as_str)
}

fn json_of(response: &Response) -> serde_json::Value {
    serde_json::from_slice(&response.body).expect("a JSON body")
}

// what a case's response parts from it: its status, its mark, and its problem's words exactly
fn parts_of(answered: &Response, expected: &OwnCase<'_>) -> Vec<String> {
    let mut parts = Vec::new();
    let detail = (!answered.body.is_empty())
        .then(|| json_of(answered))
        .and_then(|problem| {
            problem
                .get("detail")
                .and_then(|detail| detail.as_str().map(str::to_owned))
        });

    if answered.head.status != expected.status {
        parts.push(format!(
            "{}: status {}",
            expected.words, answered.head.status
        ));
    }

    if field(answered, "bead-refusal") != expected.reason {
        parts.push(format!(
            "{}: bead-refusal {:?}",
            expected.words,
            field(answered, "bead-refusal")
        ));
    }

    if detail.as_deref() != Some(expected.words) {
        parts.push(format!("{}: detail {detail:?}", expected.words));
    }

    parts
}

// ── Mounted ───────────────────────────────────────────────────────────────────

// a body handed to a mounted gateway: its frames, then its end
struct Handed(Vec<Bytes>);

impl Body for Handed {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        _context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, std::io::Error>>> {
        if self.0.is_empty() {
            Poll::Ready(None)
        } else {
            Poll::Ready(Some(Ok(Frame::data(self.0.remove(0)))))
        }
    }
}

// a response's body read whole
async fn body_of(response: http::Response<HttpGatewayBody>) -> Vec<u8> {
    let mut body = response.into_body();
    let mut read = Vec::new();

    while let Some(frame) = poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await {
        if let Ok(data) = frame.expect("a frame").into_data() {
            read.extend_from_slice(&data);
        }
    }

    read
}

// ── The twins ─────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_lowercase_methods_on_a_route_and_the_document_405_method_refused() {
    let fixture = started().await;
    let drawn = drawn_by(&fixture);

    for (method, path, allow) in [
        ("get", "/v1/books/2", "GET, HEAD"),
        ("head", "/v1/books/2", "GET, HEAD"),
        ("post", "/api/Transcoding/echo", "POST"),
        ("options", "/v1/books/2", "GET, HEAD"),
        ("get", "/openapi.json", "GET, HEAD"),
        ("head", "/openapi.json", "GET, HEAD"),
        ("options", "/openapi.json", "GET, HEAD"),
    ] {
        let line = format!("{method} {path} HTTP/1.1");
        let origin = format!("origin: {ORIGIN}");
        let lines = [
            line.as_str(),
            origin.as_str(),
            "access-control-request-method: GET",
        ];
        let answered = exchanged(
            fixture.port,
            &octets_of(
                fixture.port,
                &OwnCase {
                    lines: &lines,
                    status: 405,
                    words: "",
                    body: "",
                    reason: None,
                },
            ),
        )
        .await;

        assert_eq!(
            (answered.head.status, field(&answered, "bead-refusal")),
            (405, Some("method-refused")),
            "{line}"
        );
        assert_eq!(field(&answered, "allow"), Some(allow), "{line}");
        assert_eq!(
            field(&answered, "access-control-allow-origin"),
            Some(ORIGIN),
            "{line}"
        );
        assert_eq!(
            field(&answered, "access-control-allow-methods"),
            None,
            "{line}"
        );

        // * a HEAD's answer holds no content: its problem is its GET's, unwritten
        if method != "head" {
            let problem = json_of(&answered);

            assert_eq!(problem["status"], 405, "{line}");
            assert_eq!(problem["title"], "Method Not Allowed", "{line}");
        }
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0);

    fixture.dispose().await.expect("disposed");
}

// transcoding 2.3
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serves_a_mounted_route_without_a_remote_endpoint() {
    // * mounted, `answer(request, None)`: no remote endpoint, its caller read as local
    let fixture = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
    let reported = reported_by(&fixture);
    let drawn = drawn_by(&fixture);
    let mut request = http::Request::new(Handed(Vec::new()));

    *request.uri_mut() = "/v1/books/2".parse().expect("a target");
    request
        .headers_mut()
        .insert("host", http::HeaderValue::from_static("127.0.0.1"));

    let response = patience(PATIENCE, fixture.gateway.answer(request, None))
        .await
        .expect("answered in time");
    let status = response.status();
    let content_type = response
        .headers()
        .get("content-type")
        .map(|value| value.to_str().expect("a field value").to_owned());

    assert_eq!(status, 200);
    assert_eq!(content_type.as_deref(), Some("application/json"));
    assert_eq!(
        String::from_utf8(body_of(response).await).expect("UTF-8"),
        "{\"name\":\"2\",\"title\":\"A tale\"}"
    );
    assert_eq!(*locked(&drawn.peers), [("local".to_owned(), 0)]);
    until(|| fixture.memory.clients().is_empty()).await;
    assert_eq!(*locked(&reported), Vec::<String>::new());

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_a_stream_s_request_that_carries_last_event_id_with_204_and_no_call() {
    let fixture = started().await;
    let drawn = drawn_by(&fixture);
    let reconnection = exchanged(
        fixture.port,
        &octets_of(
            fixture.port,
            &OwnCase {
                lines: &[
                    "POST /api/Transcoding/ticks HTTP/1.1",
                    "content-type: application/json",
                    "accept: text/event-stream",
                    "last-event-id: 3",
                ],
                status: 204,
                words: "",
                body: "{\"from\":2}",
                reason: None,
            },
        ),
    )
    .await;

    assert_eq!(reconnection.head.status, 204);
    assert_eq!(reconnection.body, Vec::<u8>::new());
    assert_eq!(field(&reconnection, "content-type"), None);
    assert_eq!(drawn.count.load(Ordering::SeqCst), 0);

    // the same request, no stream asked: a call, which subscribes nothing
    let call = exchanged(
        fixture.port,
        &octets_of(
            fixture.port,
            &OwnCase {
                lines: &[
                    "POST /api/Transcoding/ticks HTTP/1.1",
                    "content-type: application/json",
                    "last-event-id: 3",
                ],
                status: 200,
                words: "",
                body: "{\"from\":2}",
                reason: None,
            },
        ),
    )
    .await;

    assert_eq!(
        (
            call.head.status,
            String::from_utf8_lossy(&call.body).into_owned()
        ),
        (200, "{\"ticks\":2}".to_owned())
    );

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_a_head_that_asks_a_stream_as_its_get_begins_and_ends_at_its_head_its_subscription_with_it()
 {
    use tokio::io::AsyncWriteExt as _;

    // * on its own listener, and mounted on an application's server: each holds one stream an address
    for listens in [true, false] {
        let fixture = started_with((
            |options: &mut HttpGatewayOptions| {
                options.maximum_connections_per_address = Some(1);
            },
            listens,
        ))
        .await;
        let watched = watched_on(&fixture.memory);
        let (place, port) = if listens {
            ("its own listener", fixture.port)
        } else {
            (
                "mounted",
                mounted_behind_reader(fixture.gateway.clone()).await,
            )
        };
        let asked = |method: &str| {
            format!(
                "{method} /v1/watch HTTP/1.1\r\nhost: {HOST}:{port}\r\naccept: text/event-stream\r\n\r\n"
            )
        };

        // * one socket, kept alive: every byte it takes, in order
        let mut socket = sent(port, asked("HEAD").as_bytes()).await;
        let read = read_until(&mut socket, "\r\n\r\n").await;
        let (head, rest) = read.split_once("\r\n\r\n").expect("its head");
        let mut lines = head.split("\r\n");
        let status = lines.next().unwrap_or_default();
        let fields: Vec<(String, String)> = lines
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
            .collect();
        let field_of = |name: &str| {
            fields
                .iter()
                .find(|(each, _)| each == name)
                .map(|(_, value)| value.as_str())
        };

        // its GET's head, its call made: 200 text/event-stream and 6.2's fields, with no content
        assert_eq!(status, "HTTP/1.1 200 OK", "{place}");
        assert_eq!(
            [
                "content-type",
                "cache-control",
                "x-content-type-options",
                "vary"
            ]
            .map(field_of),
            [
                Some("text/event-stream"),
                Some("no-store"),
                Some("nosniff"),
                Some("Origin")
            ],
            "{place}"
        );
        assert_eq!(field_of("content-length"), None, "{place}");
        assert_eq!(field_of("transfer-encoding"), None, "{place}");
        assert_eq!(rest, "", "{place}");
        assert_eq!(locked(&watched.drawn).len(), 1, "{place}");

        // * its exchange's connection closed with its response, and its subscription with it
        until(|| locked(&watched.closed).len() == 1).await;
        assert_eq!(*locked(&watched.closed), *locked(&watched.drawn), "{place}");

        // its response ended at its head, and its place freed: the next request on its socket, a GET
        // that opens the same stream, answered
        socket
            .write_all(asked("GET").as_bytes())
            .await
            .expect("its GET written");

        let stream = read_until(&mut socket, "event: result\nid: 1\ndata: {}\n\n").await;

        assert!(
            stream.starts_with("HTTP/1.1 200 OK\r\n"),
            "{place}: {stream}"
        );
        assert!(
            stream
                .to_ascii_lowercase()
                .contains("content-type: text/event-stream"),
            "{place}: {stream}"
        );
        assert_eq!(locked(&watched.drawn).len(), 2, "{place}");
        drop(socket);

        fixture.dispose().await.expect("disposed");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_a_command_to_an_exchange_s_connection_service_unknown() {
    let fixture = started().await;
    let asked = exchanged(
        fixture.port,
        &octets_of(
            fixture.port,
            &OwnCase {
                lines: &[
                    "POST /api/Transcoding/ask HTTP/1.1",
                    "content-type: application/json",
                ],
                status: 200,
                words: "",
                body: "{}",
                reason: None,
            },
        ),
    )
    .await;

    assert_eq!(
        (
            asked.head.status,
            String::from_utf8_lossy(&asked.body).into_owned()
        ),
        (200, "{\"code\":18}".to_owned())
    );
    assert_eq!(*locked(&fixture.refused), ["no service 1"]);

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serves_the_document_beadc_wrote_byte_for_byte() {
    let fixture = started().await;
    let get = |extra: &'static [&'static str]| {
        let mut lines = vec!["GET /openapi.json HTTP/1.1"];

        lines.extend(extra);
        lines
    };
    let served = exchanged(
        fixture.port,
        &octets_of(
            fixture.port,
            &OwnCase {
                lines: &get(&[]),
                status: 200,
                words: "",
                body: "",
                reason: None,
            },
        ),
    )
    .await;
    let digest = Sha256::digest(OPENAPI_DOCUMENT.as_bytes());
    let tag = format!(
        "\"{}\"",
        digest.iter().fold(String::new(), |mut text, byte| {
            write!(text, "{byte:02x}").ok();
            text
        })
    );

    // * the document beadc wrote, which its route table embeds as it is
    assert_eq!(served.body, OPENAPI_DOCUMENT.as_bytes());
    assert_eq!(field(&served, "cache-control"), Some("no-cache"));
    assert_eq!(field(&served, "content-type"), Some("application/json"));
    assert_eq!(field(&served, "etag"), Some(tag.as_str()));

    let matched = format!("if-none-match: {tag}");
    let held = exchanged(
        fixture.port,
        &octets_of(
            fixture.port,
            &OwnCase {
                lines: &["GET /openapi.json HTTP/1.1", matched.as_str()],
                status: 304,
                words: "",
                body: "",
                reason: None,
            },
        ),
    )
    .await;

    assert_eq!(held.head.status, 304);

    let posted = exchanged(
        fixture.port,
        &octets_of(
            fixture.port,
            &OwnCase {
                lines: &[
                    "POST /openapi.json HTTP/1.1",
                    "content-type: application/json",
                ],
                status: 405,
                words: "",
                body: "{}",
                reason: None,
            },
        ),
    )
    .await;

    assert_eq!(field(&posted, "allow"), Some("GET, HEAD"));

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_an_authorization_but_elsewhere_or_bearer_jwt_and_a_bound_that_is_no_whole_number_above_0()
 {
    // * an authorization but the two is no value of `GatewayAuthorization`, and a stream window of
    // 1.5 none of a `u64`: their types hold them (row `A gateway's stream window that is no whole
    // number`); each bound of 0 is refused as the gateway is built, but the rate an answer is taken at,
    // which holds none
    let fixture = started().await;
    let options_of = |change: &dyn Fn(&mut HttpGatewayOptions)| {
        let mut options = HttpGatewayOptions::new(fixture.memory.clone(), Vec::new());

        options.authorization = Some(GatewayAuthorization::BearerJwt);
        change(&mut options);
        options
    };
    let bounds = [
        (
            "bodyBytesBudget",
            options_of(&|options| {
                options.body_bytes_budget = Some(0);
            }),
        ),
        (
            "maximumBodyBytes",
            options_of(&|options| {
                options.maximum_body_bytes = Some(0);
            }),
        ),
        (
            "maximumConnections",
            options_of(&|options| {
                options.maximum_connections = Some(0);
            }),
        ),
        (
            "maximumConnectionsPerAddress",
            options_of(&|options| {
                options.maximum_connections_per_address = Some(0);
            }),
        ),
        (
            "maximumExchanges",
            options_of(&|options| {
                options.maximum_exchanges = Some(0);
            }),
        ),
        (
            "maximumExchangesPerAddress",
            options_of(&|options| {
                options.maximum_exchanges_per_address = Some(0);
            }),
        ),
        (
            "maximumUnsentBytes",
            options_of(&|options| {
                options.maximum_unsent_bytes = Some(0);
            }),
        ),
        (
            "minimumBodyBytesPerSecond",
            options_of(&|options| {
                options.minimum_body_bytes_per_second = Some(0);
            }),
        ),
        (
            "window",
            options_of(&|options| {
                options.window = Some(0);
            }),
        ),
    ];

    for (name, options) in bounds {
        assert_eq!(
            bead::HttpGateway::new(&options)
                .expect_err(name)
                .to_string(),
            format!("{name} is a whole number above 0, not 0")
        );
    }

    let unpaced = bead::HttpGateway::new(&options_of(&|options| {
        options.minimum_send_bytes_per_second = Some(0);
    }))
    .expect("a rate of 0 taken");

    unpaced.dispose().await.expect("disposed");
    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reports_to_a_handler_until_it_is_off() {
    let fixture = started().await;
    let reported = reported_by(&fixture);
    let off = Arc::new(Mutex::new(Vec::new()));
    let offed = Arc::clone(&off);
    let id = fixture.gateway.on_error(Arc::new(move |error| {
        locked(&offed).push(error.to_string());
    }));

    fixture.gateway.off(id);
    fixture.memory.stop().await.expect("its transport stopped");

    let answered = exchanged(
        fixture.port,
        &octets_of(
            fixture.port,
            &OwnCase {
                lines: &[
                    "POST /api/Transcoding/echo HTTP/1.1",
                    "content-type: application/json",
                ],
                status: 503,
                words: "",
                body: "{}",
                reason: None,
            },
        ),
    )
    .await;

    assert_eq!(answered.head.status, 503);
    assert_eq!((locked(&reported).len(), locked(&off).len()), (1, 0));

    fixture.dispose().await.expect("disposed");
}

#[expect(
    clippy::too_many_lines,
    reason = "the other sides' cases, one a line, in their order"
)]
// transcoding 10.2
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn words_each_refusal_of_its_gates_exactly_none_of_them_what_its_request_carried() {
    const JSON_TYPE: &str = "content-type: application/json";
    const BOOK: &str = "{\"aString\":\"0123456789\"}";

    let plain = started().await;
    let jwt = started_with((
        |options: &mut HttpGatewayOptions| {
            options.authorization = Some(GatewayAuthorization::BearerJwt);
        },
        true,
    ))
    .await;
    let small = started_with((
        |options: &mut HttpGatewayOptions| {
            options.maximum_body_bytes = Some(16);
        },
        true,
    ))
    .await;
    let long_token = format!(
        "authorization: Bearer {}",
        core::iter::repeat_n('a', 1_005).collect::<String>()
    );
    let chunked_book = format!("18\r\n{BOOK}\r\n0\r\n\r\n");
    let long_lines = [
        "POST /api/Transcoding/whoAmI HTTP/1.1",
        JSON_TYPE,
        long_token.as_str(),
    ];
    let cases: Vec<(&TranscodingFixture, OwnCase<'_>)> = vec![
        (
            &plain,
            OwnCase {
                lines: &["GET /v1/books/2 HTTP/1.1", "host: evil.example"],
                status: 403,
                words: "a host it does not take",
                body: "",
                reason: Some("host-refused"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &["GET /nope HTTP/1.1"],
                status: 404,
                words: "a path no route matches",
                body: "",
                reason: Some("path-unknown"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &["GET /v1/books/2 HTTP/1.1", "origin: https://other.example"],
                status: 403,
                words: "an origin neither its own nor listed",
                body: "",
                reason: Some("origin-refused"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &[
                    "GET /v1/books/2 HTTP/1.1",
                    "sec-fetch-site: cross-site",
                    "sec-fetch-mode: no-cors",
                ],
                status: 403,
                words: "a request from a page of another site that shows no origin",
                body: "",
                reason: Some("origin-refused"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &["PUT /v1/shelves/1/books/2 HTTP/1.1", JSON_TYPE],
                status: 405,
                words: "a method no route of its path takes",
                body: "{}",
                reason: Some("method-refused"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &["POST /openapi.json HTTP/1.1", JSON_TYPE],
                status: 405,
                words: "a method the document takes none of",
                body: "{}",
                reason: Some("method-refused"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &["GET /openapi.json HTTP/1.1", JSON_TYPE],
                status: 400,
                words: "content to the document",
                body: "{}",
                reason: Some("malformed"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &[
                    "POST /api/Transcoding/echo HTTP/1.1",
                    "content-type: text/plain",
                ],
                status: 415,
                words: "this route's body is application/json, unencoded",
                body: "{}",
                reason: Some("type-refused"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &["GET /v1/books/2 HTTP/1.1", JSON_TYPE],
                status: 400,
                words: "content to a route that takes none",
                body: "{}",
                reason: Some("malformed"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &[
                    "POST /api/Transcoding/whoAmI HTTP/1.1",
                    JSON_TYPE,
                    "authorization: Bearer good",
                    "authorization: Bearer good",
                ],
                status: 400,
                words: "two authorization fields",
                body: "{}",
                reason: Some("malformed"),
            },
        ),
        (
            &jwt,
            OwnCase {
                lines: &[
                    "POST /api/Transcoding/whoAmI HTTP/1.1",
                    JSON_TYPE,
                    "authorization: Bearer\ta.b.c",
                ],
                status: 400,
                words: "Bearer followed by neither a space nor the field's end",
                body: "{}",
                reason: Some("malformed"),
            },
        ),
        (
            &jwt,
            OwnCase {
                lines: &long_lines,
                status: 431,
                words: "a token past 1004 bytes",
                body: "{}",
                reason: None,
            },
        ),
        (
            &small,
            OwnCase {
                lines: &["POST /api/Transcoding/echo HTTP/1.1", JSON_TYPE],
                status: 413,
                words: "a body declared past maximumBodyBytes 16",
                body: BOOK,
                reason: Some("too-large"),
            },
        ),
        (
            &small,
            OwnCase {
                lines: &[
                    "POST /api/Transcoding/echo HTTP/1.1",
                    JSON_TYPE,
                    "transfer-encoding: chunked",
                ],
                status: 413,
                words: "a body past maximumBodyBytes 16",
                body: chunked_book.as_str(),
                reason: Some("too-large"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &["POST /api/Transcoding/echo HTTP/1.1", JSON_TYPE, JSON_TYPE],
                status: 415,
                words: "this route's body is application/json, unencoded",
                body: "{}",
                reason: Some("type-refused"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &[
                    "POST /api/Transcoding/echo HTTP/1.1",
                    "content-type: application/json; boundary=x",
                ],
                status: 415,
                words: "this route's body is application/json, unencoded",
                body: "{}",
                reason: Some("type-refused"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &[
                    "POST /api/Transcoding/echo HTTP/1.1",
                    "content-type: application/json; charset",
                ],
                status: 415,
                words: "this route's body is application/json, unencoded",
                body: "{}",
                reason: Some("type-refused"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &[
                    "POST /api/Transcoding/echo HTTP/1.1",
                    "content-type: text/plain",
                ],
                status: 415,
                words: "this route's body is application/json, unencoded",
                body: "",
                reason: Some("type-refused"),
            },
        ),
        (
            &plain,
            OwnCase {
                lines: &[
                    "POST /api/Transcoding/echo HTTP/1.1",
                    JSON_TYPE,
                    "sec-fetch-site: cross-site",
                    "sec-fetch-mode: navigate",
                ],
                status: 403,
                words: "a request from a page of another site that shows no origin",
                body: "{}",
                reason: Some("origin-refused"),
            },
        ),
    ];
    let mut parted = Vec::new();

    for (fixture, expected) in &cases {
        let answered = exchanged(fixture.port, &octets_of(fixture.port, expected)).await;

        parted.extend(parts_of(&answered, expected));
    }

    assert_eq!(parted, Vec::<String>::new());

    drop(cases);

    for fixture in [plain, jwt, small] {
        fixture.dispose().await.expect("disposed");
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "the other sides' cases, in their order"
)]
// transcoding 7.7.6
// transcoding 10.2
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn words_each_refusal_of_its_bounds_exactly() {
    const ECHO: &[&str] = &[
        "POST /api/Transcoding/echo HTTP/1.1",
        "content-type: application/json",
    ];
    const HANG: &[&str] = &[
        "POST /api/Transcoding/hang HTTP/1.1",
        "content-type: application/json",
    ];
    const WATCH: &[&str] = &[
        "POST /api/Transcoding/watch HTTP/1.1",
        "content-type: application/json",
        "accept: text/event-stream",
    ];

    // what changes the file's defaults, a bound of its own
    trait Changing: Fn(&mut HttpGatewayOptions) + Sync {}

    impl<F: Fn(&mut HttpGatewayOptions) + Sync> Changing for F {}

    type Change = &'static dyn Changing;

    let mut parted = Vec::new();

    // * a call that hangs holds its bound; a second is refused past it, every caller's or its
    // address's
    let calls: [(Change, &str); 2] = [
        (
            &|options: &mut HttpGatewayOptions| options.maximum_exchanges = Some(1),
            "the calls under way hold maximumExchanges",
        ),
        (
            &|options: &mut HttpGatewayOptions| options.maximum_exchanges_per_address = Some(1),
            "the calls of its address hold maximumExchangesPerAddress",
        ),
    ];

    for (change, words) in calls {
        let fixture = started_with((change, true)).await;
        let held = OwnCase {
            lines: HANG,
            status: 0,
            words: "",
            body: "{}",
            reason: None,
        };
        let _holding = opened(fixture.port, &octets_of(fixture.port, &held)).await;

        until(|| fixture.counts.by_name("hanging") == Some(1)).await;

        let expected = OwnCase {
            lines: ECHO,
            status: 503,
            words,
            body: "{}",
            reason: Some("busy"),
        };

        parted.extend(parts_of(
            &exchanged(fixture.port, &octets_of(fixture.port, &expected)).await,
            &expected,
        ));
        fixture.dispose().await.expect("disposed");
    }

    // a stream that stays holds its own, apart from the calls
    let streams: [(Change, &str); 2] = [
        (
            &|options: &mut HttpGatewayOptions| options.maximum_connections = Some(1),
            "the streams under way hold maximumConnections",
        ),
        (
            &|options: &mut HttpGatewayOptions| options.maximum_connections_per_address = Some(1),
            "the streams of its address hold maximumConnectionsPerAddress",
        ),
    ];

    for (change, words) in streams {
        let fixture = started_with((change, true)).await;
        let held = OwnCase {
            lines: WATCH,
            status: 0,
            words: "",
            body: "{}",
            reason: None,
        };
        let holding = opened(fixture.port, &octets_of(fixture.port, &held)).await;

        holding.head(PATIENCE).await.expect("its stream's head");

        let expected = OwnCase {
            lines: WATCH,
            status: 503,
            words,
            body: "{}",
            reason: Some("busy"),
        };

        parted.extend(parts_of(
            &exchanged(fixture.port, &octets_of(fixture.port, &expected)).await,
            &expected,
        ));
        drop(holding);
        fixture.dispose().await.expect("disposed");
    }

    let echo_slow: &[&str] = &[ECHO[0], ECHO[1], "content-length: 10"];
    let bounds: [(Change, OwnCase<'_>); 3] = [
        (
            &|options: &mut HttpGatewayOptions| options.body_bytes_budget = Some(4),
            OwnCase {
                lines: ECHO,
                status: 503,
                words: "the bodies under way hold bodyBytesBudget",
                body: "{\"anInt32\":1}",
                reason: Some("busy"),
            },
        ),
        (
            &|options: &mut HttpGatewayOptions| {
                options.body_grace_period = Some(Duration::from_millis(100));
            },
            OwnCase {
                lines: echo_slow,
                status: 408,
                words: "a body slower than minimumBodyBytesPerSecond",
                body: "",
                reason: Some("too-slow"),
            },
        ),
        (
            &|options: &mut HttpGatewayOptions| options.timeout = Some(Duration::from_millis(50)),
            OwnCase {
                lines: HANG,
                status: 504,
                words: "no answer within 50 ms",
                body: "{}",
                reason: None,
            },
        ),
    ];

    for (change, expected) in &bounds {
        let fixture = started_with((*change, true)).await;

        parted.extend(parts_of(
            &exchanged(fixture.port, &octets_of(fixture.port, expected)).await,
            expected,
        ));
        fixture.dispose().await.expect("disposed");
    }

    assert_eq!(parted, Vec::<String>::new());
}

// ── Mounted under hyper ───────────────────────────────────────────────────────

// a body a reader before the gateway left: ended, or a stream of nothing that ends, which shows no
// hint of either
struct Left {
    is_end_stream: bool,
}

impl Body for Left {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        _context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, std::io::Error>>> {
        Poll::Ready(None)
    }

    fn is_end_stream(&self) -> bool {
        self.is_end_stream
    }
}

// a stream of an application's own in the body's place, which fails once it is read
struct Failing;

impl Body for Failing {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        _context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, std::io::Error>>> {
        Poll::Ready(Some(Err(std::io::Error::other("the disk is full"))))
    }
}

// hyper's body under an application's own, its errors wrapped in the application's
struct Wrapped {
    body: hyper::body::Incoming,
}

impl Body for Wrapped {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, std::io::Error>>> {
        Pin::new(&mut self.body)
            .poll_frame(context)
            .map_err(std::io::Error::other)
    }
}

// the gateway mounted by hyper's `service_fn` on each socket a listener accepts over HTTP/1.1,
// behind a reader its request's `x-reader` names: `taken`, its body read whole and the same request
// handed on; `replaced`, an ended body in its place; `nothing`, a stream of nothing that shows no
// hint; `failing`, a stream that fails; `wrapped`, its body under one of the application's own;
// none, the request as it came
async fn mounted_behind_reader(gateway: bead::HttpGateway) -> u16 {
    let listener = tokio::net::TcpListener::bind((HOST, 0))
        .await
        .expect("bound");
    let port = listener.local_addr().expect("its address").port();

    drop(bead::testing::spawn(async move {
        while let Ok((socket, peer)) = listener.accept().await {
            let gateway = gateway.clone();
            let service =
                hyper::service::service_fn(move |request: http::Request<hyper::body::Incoming>| {
                    let gateway = gateway.clone();

                    async move {
                        let reader = request
                            .headers()
                            .get("x-reader")
                            .and_then(|value| value.to_str().ok())
                            .map(str::to_owned);
                        let (parts, mut body) = request.into_parts();
                        let response = match reader.as_deref() {
                            Some("taken") => {
                                while let Some(frame) =
                                    poll_fn(|context| Pin::new(&mut body).poll_frame(context)).await
                                {
                                    drop(frame);
                                }

                                gateway
                                    .answer(http::Request::from_parts(parts, body), Some(peer))
                                    .await
                            }
                            Some("replaced") => {
                                gateway
                                    .answer(
                                        http::Request::from_parts(
                                            parts,
                                            Left {
                                                is_end_stream: true,
                                            },
                                        ),
                                        Some(peer),
                                    )
                                    .await
                            }
                            Some("nothing") => {
                                gateway
                                    .answer(
                                        http::Request::from_parts(
                                            parts,
                                            Left {
                                                is_end_stream: false,
                                            },
                                        ),
                                        Some(peer),
                                    )
                                    .await
                            }
                            Some("failing") => {
                                gateway
                                    .answer(http::Request::from_parts(parts, Failing), Some(peer))
                                    .await
                            }
                            Some("wrapped") => {
                                gateway
                                    .answer(
                                        http::Request::from_parts(parts, Wrapped { body }),
                                        Some(peer),
                                    )
                                    .await
                            }
                            _ => {
                                gateway
                                    .answer(http::Request::from_parts(parts, body), Some(peer))
                                    .await
                            }
                        };

                        Ok::<_, std::convert::Infallible>(response)
                    }
                });

            drop(bead::testing::spawn(async move {
                drop(
                    hyper::server::conn::http1::Builder::new()
                        .serve_connection(hyper_util::rt::TokioIo::new(socket), service)
                        .await,
                );
            }));
        }
    }));

    port
}

// transcoding 7.6.26
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_500_a_body_read_before_it_by_the_server_it_is_mounted_on_reported_its_call_never_made()
 {
    // * the Rust form: hyper's request shows a body read before the gateway by its hints before
    // its first byte, and by its count at its end (clauses a, b and d); its call never made
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.body_grace_period = Some(Duration::from_millis(100));
            options.maximum_exchanges_per_address = Some(1);
        },
        false,
    ))
    .await;
    let reported = reported_by(&fixture);
    let drawn = drawn_by(&fixture);
    let port = mounted_behind_reader(fixture.gateway.clone()).await;
    let echo = |(fields, body): (&[&str], &str)| {
        let mut lines = vec![
            "POST /api/Transcoding/echo HTTP/1.1".to_owned(),
            format!("host: {HOST}:{port}"),
            "content-type: application/json".to_owned(),
        ];

        lines.extend(fields.iter().map(|field| (*field).to_owned()));
        lines.extend([String::new(), body.to_owned()]);
        lines.join("\r\n").into_bytes()
    };
    let mut parted = Vec::new();

    for (reader, framing, fields, body) in [
        (
            "taken",
            "JSON, content-length",
            &["content-length: 13"][..],
            "{\"anInt32\":1}",
        ),
        (
            "replaced",
            "JSON, content-length",
            &["content-length: 13"][..],
            "{\"anInt32\":1}",
        ),
        (
            "replaced",
            "JSON, chunked",
            &["transfer-encoding: chunked"][..],
            "d\r\n{\"anInt32\":1}\r\n0\r\n\r\n",
        ),
        (
            "replaced",
            "chunked, empty",
            &["transfer-encoding: chunked"][..],
            "0\r\n\r\n",
        ),
        (
            "nothing",
            "JSON, content-length",
            &["content-length: 13"][..],
            "{\"anInt32\":1}",
        ),
    ] {
        let cell = format!("{reader}, {framing}");
        let before = (drawn.count.load(Ordering::SeqCst), locked(&reported).len());
        let marked = format!("x-reader: {reader}");
        let mut given: Vec<&str> = fields.to_vec();

        given.push(marked.as_str());

        let answered = exchanged(port, &echo((&given, body))).await;
        let made = drawn.count.load(Ordering::SeqCst) - before.0;
        let told: Vec<String> = locked(&reported)[before.1..].to_vec();
        // * its place released: the address's one call answers
        let next = exchanged(
            port,
            &echo((&["content-length: 2", "connection: close"], "{}")),
        )
        .await;

        for part in [
            (answered.head.status != 500).then(|| format!("status {}", answered.head.status)),
            field(&answered, "bead-refusal").map(|reason| format!("bead-refusal {reason}")),
            (answered.body
                != b"{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}")
                .then(|| format!("body {}", String::from_utf8_lossy(&answered.body))),
            (told != ["a body read before the gateway took its request"])
                .then(|| format!("reported {told:?}")),
            (made != 0).then(|| format!("{made} call(s)")),
            (next.head.status != 200).then(|| format!("next {}", next.head.status)),
        ]
        .into_iter()
        .flatten()
        {
            parted.push(format!("{cell}: {part}"));
        }
    }

    assert_eq!(parted, Vec::<String>::new());

    fixture.dispose().await.expect("disposed");
}

// a mounted echo's octets, behind the reader `reader` names, its body framed by `framing`
fn echoed_behind((port, reader): (u16, &str), (framing, body): (&str, &str)) -> Vec<u8> {
    format!(
        "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {HOST}:{port}\r\ncontent-type: application/json\r\nx-reader: {reader}\r\n{framing}\r\n\r\n{body}"
    )
    .into_bytes()
}

// transcoding 7.6
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_500_and_reports_a_fault_of_the_stream_a_middleware_puts_in_the_body_s_place_never_400()
 {
    let fixture = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
    let reported = reported_by(&fixture);
    let port = mounted_behind_reader(fixture.gateway.clone()).await;

    for (framing, body) in [
        ("content-length: 2", "{}"),
        ("transfer-encoding: chunked", "2\r\n{}\r\n0\r\n\r\n"),
    ] {
        let answered = exchanged(port, &echoed_behind((port, "failing"), (framing, body))).await;

        assert_eq!(answered.head.status, 500, "{framing}");
        assert_eq!(
            String::from_utf8_lossy(&answered.body),
            "{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}",
            "{framing}: the stream's own words kept from the client"
        );
        assert_eq!(
            std::mem::take(&mut *locked(&reported)),
            ["the disk is full"],
            "{framing}"
        );
    }

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reads_hyper_s_own_error_under_a_body_of_the_application_s_as_hyper_s() {
    let fixture = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
    let reported = reported_by(&fixture);
    let port = mounted_behind_reader(fixture.gateway.clone()).await;
    let malformed = exchanged(
        port,
        &echoed_behind((port, "wrapped"), ("transfer-encoding: chunked", "zz\r\n")),
    )
    .await;

    assert_eq!(malformed.head.status, 400, "a chunk HTTP cannot frame");
    assert_eq!(field(&malformed, "bead-refusal"), None, "unmarked");

    // * a client gone halfway through its body: no fault to report
    let mut gone = tokio::net::TcpStream::connect((HOST, port))
        .await
        .expect("connected");

    tokio::io::AsyncWriteExt::write_all(
        &mut gone,
        &echoed_behind((port, "wrapped"), ("content-length: 13", "{")),
    )
    .await
    .expect("written");
    tokio::io::AsyncWriteExt::shutdown(&mut gone)
        .await
        .expect("its side ended");

    let mut left = Vec::new();

    patience(
        PATIENCE,
        tokio::io::AsyncReadExt::read_to_end(&mut gone, &mut left),
    )
    .await
    .expect("its socket closed in time")
    .ok();
    assert!(
        !String::from_utf8_lossy(&left).contains("500"),
        "{}",
        String::from_utf8_lossy(&left)
    );
    assert_eq!(*locked(&reported), Vec::<String>::new());

    fixture.dispose().await.expect("disposed");
}

// ── Its exchanges, whole ──────────────────────────────────────────────────────

const JSON: &str = "content-type: application/json";

// a request of its line and fields, then its body, as a case's; a HEAD's response its head alone
async fn asked(port: u16, (lines, body): (&[&str], &str)) -> Response {
    let octets = octets_of(
        port,
        &OwnCase {
            lines,
            status: 0,
            words: "",
            body,
            reason: None,
        },
    );

    if lines[0].starts_with("HEAD ") {
        Response {
            head: opened(port, &octets)
                .await
                .head(PATIENCE)
                .await
                .expect("a head"),
            body: Vec::new(),
        }
    } else {
        exchanged(port, &octets).await
    }
}

// a POST of a JSON body to `path`, its fields beside it
// a POST's path, its fields beside its media type, and its body
struct Post<'a> {
    path: &'a str,
    fields: &'a [&'a str],
    body: &'a str,
}

async fn posted(port: u16, &Post { path, fields, body }: &Post<'_>) -> Response {
    let line = format!("POST {path} HTTP/1.1");
    let mut lines = vec![line.as_str(), JSON];

    lines.extend(fields);

    asked(port, (&lines, body)).await
}

fn text_of(response: &Response) -> String {
    String::from_utf8_lossy(&response.body).into_owned()
}

// `count` of `letter`, a test's own text
fn letters(letter: char, count: usize) -> String {
    core::iter::repeat_n(letter, count).collect()
}

// the connections its in-memory transport draws and closes, each by its handle; given the
// transport, it closes each connection a request comes on
#[derive(Debug, Default)]
struct Watched {
    drawn: Mutex<Vec<String>>,
    closed: Mutex<Vec<String>>,
    requests: AtomicUsize,
    closing: Mutex<Option<bead::MemoryTransportServer>>,
}

impl ServerListener for Watched {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        locked(&self.drawn).push(connection_handle.to_string());
    }

    fn on_message(&self, message: bead::TransportMessage, connection_handle: &ConnectionHandle) {
        let closing = locked(&self.closing).clone();

        if let Some(memory) = closing {
            let envelope =
                bead::testing::scripted::envelope_of(&message.data, bead::RouterSide::Server);

            if envelope.header().kind() == bead::EnvelopeKind::Request {
                self.requests.fetch_add(1, Ordering::SeqCst);

                let closed = memory.close(connection_handle);

                drop(bead::testing::spawn(async move {
                    closed.await;
                }));
            }
        }
    }

    fn on_close(&self, _was_clean: bool, connection_handle: &ConnectionHandle) {
        locked(&self.closed).push(connection_handle.to_string());
    }
}

fn watched_on(memory: &bead::MemoryTransportServer) -> Arc<Watched> {
    let watched = Arc::new(Watched::default());
    let listener: Arc<dyn ServerListener> = Arc::<Watched>::clone(&watched);

    memory.listen(listener);

    watched
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hands_each_exchange_s_client_address_and_socket_port_to_its_transport_after_its_proxy_policy()
 {
    for (address, trusted_proxies, unnamed_proxies) in [
        ("127.0.0.1", Vec::<String>::new(), 0),
        ("203.0.113.9", vec!["127.0.0.1".to_owned()], 0),
        ("203.0.113.9", Vec::new(), 1),
    ] {
        let fixture = started_with((
            |options: &mut HttpGatewayOptions| {
                options.trusted_proxies = Some(trusted_proxies);
                options.unnamed_proxies = Some(unnamed_proxies);
            },
            false,
        ))
        .await;
        let drawn = drawn_by(&fixture);
        let mut request = http::Request::new(Handed(Vec::new()));

        *request.uri_mut() = "/v1/books/2".parse().expect("a target");
        request
            .headers_mut()
            .insert("host", http::HeaderValue::from_static("127.0.0.1"));
        request.headers_mut().insert(
            "x-forwarded-for",
            http::HeaderValue::from_static("203.0.113.9:54321"),
        );

        let response = patience(
            PATIENCE,
            fixture
                .gateway
                .answer(request, Some(SocketAddr::from(([127, 0, 0, 1], 43210)))),
        )
        .await
        .expect("answered in time");

        // * a forwarded port never replaces the exchange's socket port
        assert_eq!(response.status(), 200, "{address}");
        assert_eq!(
            String::from_utf8(body_of(response).await).expect("UTF-8"),
            "{\"name\":\"2\",\"title\":\"A tale\"}"
        );
        assert_eq!(
            *locked(&drawn.peers),
            [(address.to_owned(), 43210)],
            "{address}"
        );
        until(|| fixture.memory.clients().is_empty()).await;

        fixture.dispose().await.expect("disposed");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn draws_one_bead_connection_per_exchange_and_closes_it_as_its_response_ends() {
    let fixture = started().await;
    let watched = watched_on(&fixture.memory);
    let port = fixture.port;
    let (one, two) = tokio::join!(
        posted(
            port,
            &Post {
                path: "/api/Transcoding/echo",
                fields: &[],
                body: "{\"anInt32\":1}"
            }
        ),
        posted(
            port,
            &Post {
                path: "/api/Transcoding/echo",
                fields: &[],
                body: "{\"anInt32\":2}"
            }
        ),
    );

    assert_eq!(
        (text_of(&one), text_of(&two)),
        ("{\"anInt32\":1}".to_owned(), "{\"anInt32\":2}".to_owned())
    );
    until(|| locked(&watched.closed).len() == 2).await;

    // * two exchanges, two connections, each of its caller's address, each closed
    let mut drawn = locked(&watched.drawn).clone();
    let mut closed = locked(&watched.closed).clone();

    drawn.sort();
    closed.sort();
    assert_eq!(drawn.len(), 2);
    assert_ne!(drawn[0], drawn[1]);
    assert!(
        drawn
            .iter()
            .all(|handle| handle.starts_with("type=MEMORY;ip=127.0.0.1;")),
        "{drawn:?}"
    );
    assert_eq!(drawn, closed);

    // a refusal of its own, or a body its reading refuses, draws none
    let unread = posted(
        port,
        &Post {
            path: "/api/Transcoding/echo",
            fields: &[],
            body: "{\"nope\":1}",
        },
    )
    .await;
    let unknown = asked(port, (&["GET /nope HTTP/1.1"], "")).await;

    assert_eq!((unread.head.status, unknown.head.status), (400, 404));
    assert_eq!(locked(&watched.drawn).len(), 2);

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gives_each_exchange_s_client_the_router_limits_it_is_given() {
    let limited = started_with((
        |options: &mut HttpGatewayOptions| {
            let mut limits = bead::RouterLimitsOptions::default();

            limits.maximum_payload_bytes = Some(16);
            options.limits = Some(limits);
        },
        true,
    ))
    .await;
    let unlimited = started().await;
    let past = format!("{{\"aString\":\"{}\"}}", letters('a', 40));

    // a request within its client's bound goes
    let within = posted(
        limited.port,
        &Post {
            path: "/api/Transcoding/echo",
            fields: &[],
            body: "{\"aString\":\"a\"}",
        },
    )
    .await;

    assert_eq!(
        (within.head.status, text_of(&within)),
        (200, "{\"aString\":\"a\"}".to_owned())
    );

    // * one past it refused by its exchange's own client before it goes, each exchange alike
    for _ in 1..=2 {
        let refused = posted(
            limited.port,
            &Post {
                path: "/api/Transcoding/echo",
                fields: &[],
                body: &past,
            },
        )
        .await;
        let problem = json_of(&refused);

        assert_eq!(refused.head.status, 413);
        assert_eq!(
            (&problem["code"], &problem["title"], &problem["detail"]),
            (
                &serde_json::json!(34),
                &serde_json::json!("PAYLOAD_TOO_LARGE"),
                &serde_json::json!("a payload is 16 bytes at most, not 42")
            )
        );
    }

    // a gateway given none holds by the defaults
    let echoed = posted(
        unlimited.port,
        &Post {
            path: "/api/Transcoding/echo",
            fields: &[],
            body: &past,
        },
    )
    .await;

    assert_eq!((echoed.head.status, text_of(&echoed)), (200, past.clone()));

    limited.dispose().await.expect("disposed");
    unlimited.dispose().await.expect("disposed");
}

// a POST to `whoAmI`, its authorization where it holds one
async fn who_am_i(port: u16, authorization: Option<String>) -> Response {
    let fields: Vec<String> = authorization
        .map(|value| format!("authorization: {value}"))
        .into_iter()
        .collect();
    let fields: Vec<&str> = fields.iter().map(String::as_str).collect();

    posted(
        port,
        &Post {
            path: "/api/Transcoding/whoAmI",
            fields: &fields,
            body: "{}",
        },
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn presents_the_authorization_field_elsewhere_or_as_a_jwt_under_bearer_jwt() {
    let elsewhere = started().await;
    let jwt = started_with((
        |options: &mut HttpGatewayOptions| {
            options.authorization = Some(GatewayAuthorization::BearerJwt);
        },
        true,
    ))
    .await;
    let who = who_am_i(elsewhere.port, Some(" Bearer good ".to_owned())).await;

    assert_eq!(
        (who.head.status, text_of(&who)),
        (200, "{\"session\":\"ada\"}".to_owned())
    );

    let none = who_am_i(elsewhere.port, None).await;
    let bad = who_am_i(elsewhere.port, Some("Bearer bad".to_owned())).await;

    assert_eq!(
        (none.head.status, field(&none, "www-authenticate")),
        (401, Some("Bearer"))
    );
    assert_eq!(
        (bad.head.status, field(&bad, "www-authenticate")),
        (401, Some("Bearer error=\"invalid_token\""))
    );

    // under bearer-jwt, a token presented as a JWT, which a server with no JWT verifier refuses
    let reported = reported_by(&jwt);
    let unsupported = who_am_i(jwt.port, Some("bearer a.b.c".to_owned())).await;
    let problem = json_of(&unsupported);

    assert_eq!(unsupported.head.status, 500);
    assert_eq!(
        (&problem["code"], &problem["title"]),
        (
            &serde_json::json!(36),
            &serde_json::json!("CREDENTIAL_UNSUPPORTED")
        )
    );

    let reported = locked(&reported).clone();

    assert_eq!(reported.len(), 1, "{reported:?}");
    assert!(
        reported[0].starts_with("the server takes none of the scheme this gateway presents: "),
        "{reported:?}"
    );

    // another auth-scheme presents none, as an empty field does
    let scheme = who_am_i(jwt.port, Some("Basic YTpi".to_owned())).await;
    let problem = json_of(&scheme);

    assert_eq!(
        (
            scheme.head.status,
            field(&scheme, "www-authenticate"),
            &problem["code"],
            &problem["detail"]
        ),
        (
            401,
            Some("Bearer"),
            &serde_json::json!(32),
            &serde_json::json!("the call runs in no session")
        )
    );

    // a token its request's block holds, 1,004 bytes, and one past it
    let held = who_am_i(jwt.port, Some(format!("Bearer {}", letters('a', 1_004)))).await;
    let past = who_am_i(jwt.port, Some(format!("Bearer {}", letters('a', 1_005)))).await;

    assert_eq!((held.head.status, past.head.status), (500, 431));

    elsewhere.dispose().await.expect("disposed");
    jwt.dispose().await.expect("disposed");
}

// a gateway under `bearer-jwt`, its challenge where one is given
async fn started_bearer_jwt(challenge: Option<&str>) -> TranscodingFixture {
    let challenge = challenge.map(str::to_owned);

    started_with((
        |options: &mut HttpGatewayOptions| {
            options.authorization = Some(GatewayAuthorization::BearerJwt);
            options.challenge = challenge;
        },
        true,
    ))
    .await
}

// a POST to `echo`, its authorization where it holds one
async fn echoed(port: u16, authorization: Option<&str>) -> Response {
    let fields: Vec<String> = authorization
        .map(|value| format!("authorization: {value}"))
        .into_iter()
        .collect();
    let fields: Vec<&str> = fields.iter().map(String::as_str).collect();

    posted(
        port,
        &Post {
            path: "/api/Transcoding/echo",
            fields: &fields,
            body: "{}",
        },
    )
    .await
}

// what a refusal is told by: its status, its mark, its challenge and its problem's words
fn refusal_of(response: &Response) -> (u16, Option<&str>, Option<&str>, serde_json::Value) {
    (
        response.head.status,
        field(response, "bead-refusal"),
        field(response, "www-authenticate"),
        json_of(response)["detail"].clone(),
    )
}

// transcoding 2.4, 10.1's step 9; RFC 9110 §11.4; RFC 6750 §3.1
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_400_bearer_followed_by_neither_a_space_nor_its_end_under_bearer_jwt_before_its_body_with_invalid_request()
 {
    use tokio::io::AsyncWriteExt as _;

    const WORDS: &str = "Bearer followed by neither a space nor the field's end";

    let jwt = started_bearer_jwt(None).await;
    let realm = started_bearer_jwt(Some("Bearer realm=\"bead\"")).await;
    let elsewhere = started().await;

    // a tab, a slash or a comma right after Bearer
    for authorization in ["Bearer\ta.b.c", "Bearer/abc", "Bearer,abc"] {
        let refused = who_am_i(jwt.port, Some(authorization.to_owned())).await;

        assert_eq!(
            refusal_of(&refused),
            (
                400,
                Some("malformed"),
                Some("Bearer error=\"invalid_request\""),
                serde_json::json!(WORDS)
            ),
            "{authorization:?}"
        );
    }

    // * before its body: 100,000 bytes declared, one sent, answered within a second
    let port = jwt.port;
    let mut socket = sent(
        port,
        format!(
            "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {HOST}:{port}\r\n{JSON}\r\nauthorization: Bearer/abc\r\ncontent-length: 100000\r\n\r\n{{"
        )
        .as_bytes(),
    )
    .await;
    let came = patience(Duration::from_secs(1), read_until(&mut socket, WORDS))
        .await
        .expect("its refusal within a second");

    assert!(came.starts_with("HTTP/1.1 400 "), "{came}");
    socket.shutdown().await.ok();

    // two authorization fields: told invalid_request under bearer-jwt, and under elsewhere not
    let two = [
        "POST /api/Transcoding/whoAmI HTTP/1.1",
        JSON,
        "authorization: Bearer good",
        "authorization: Bearer good",
    ];
    let twice = asked(jwt.port, (&two, "{}")).await;
    let twice_elsewhere = asked(elsewhere.port, (&two, "{}")).await;

    assert_eq!(
        refusal_of(&twice),
        (
            400,
            Some("malformed"),
            Some("Bearer error=\"invalid_request\""),
            serde_json::json!("two authorization fields")
        )
    );
    assert_eq!(
        refusal_of(&twice_elsewhere),
        (
            400,
            Some("malformed"),
            None,
            serde_json::json!("two authorization fields")
        )
    );

    // its challenge's parameters, then `, ` and the error
    let challenged = who_am_i(realm.port, Some("Bearer\ta.b.c".to_owned())).await;

    assert_eq!(
        (
            challenged.head.status,
            field(&challenged, "www-authenticate")
        ),
        (
            400,
            Some("Bearer realm=\"bead\", error=\"invalid_request\"")
        )
    );

    // what follows Bearer's spaces, a tab first among it, its token, which a server with no JWT
    // verifier refuses
    for authorization in ["Bearer \ta.b.c", "Bearer  a.b.c"] {
        let presented = who_am_i(jwt.port, Some(authorization.to_owned())).await;

        assert_eq!(
            (presented.head.status, &json_of(&presented)["title"]),
            (500, &serde_json::json!("CREDENTIAL_UNSUPPORTED")),
            "{authorization:?}"
        );
    }

    jwt.dispose().await.expect("disposed");
    realm.dispose().await.expect("disposed");
    elsewhere.dispose().await.expect("disposed");
}

// transcoding 2.4; RFC 6750 §3.1
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn presents_no_credential_under_bearer_jwt_for_another_auth_scheme_or_bearer_alone_so_a_procedure_that_needs_none_runs()
 {
    let jwt = started_bearer_jwt(None).await;

    for authorization in [
        "Basic YTpi",
        "Basic\tYTpi",
        "Bearerabc",
        "Bearer.abc",
        "=abc",
        "Bearer",
        "Bearer   ",
    ] {
        let echo = echoed(jwt.port, Some(authorization)).await;

        assert_eq!(
            (echo.head.status, text_of(&echo)),
            (200, "{}".to_owned()),
            "{authorization:?}"
        );

        let who = who_am_i(jwt.port, Some(authorization.to_owned())).await;
        let problem = json_of(&who);

        assert_eq!(
            (
                who.head.status,
                field(&who, "www-authenticate"),
                &problem["code"],
                &problem["detail"]
            ),
            (
                401,
                Some("Bearer"),
                &serde_json::json!(32),
                &serde_json::json!("the call runs in no session")
            ),
            "{authorization:?}"
        );
    }

    jwt.dispose().await.expect("disposed");
}

// transcoding 7.6.8; RFC 9110 §11.1; RFC 6750 §3.1
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tells_invalid_token_only_to_a_credential_of_the_auth_scheme_its_challenge_names() {
    let elsewhere = started().await;
    let realm = started_with((
        |options: &mut HttpGatewayOptions| {
            options.challenge = Some("Bearer realm=\"bead\"".to_owned());
        },
        true,
    ))
    .await;
    let cases = [
        (&elsewhere, "Bearer bad", "Bearer error=\"invalid_token\""),
        (&elsewhere, "bearer bad", "Bearer error=\"invalid_token\""),
        (&elsewhere, "Basic YTpi", "Bearer"),
        (&elsewhere, "Bearerabc", "Bearer"),
        (&realm, "Basic YTpi", "Bearer realm=\"bead\""),
        (
            &realm,
            "Bearer bad",
            "Bearer realm=\"bead\", error=\"invalid_token\"",
        ),
    ];

    for (fixture, authorization, challenge) in cases {
        let who = who_am_i(fixture.port, Some(authorization.to_owned())).await;

        assert_eq!(
            (who.head.status, field(&who, "www-authenticate")),
            (401, Some(challenge)),
            "{authorization:?}"
        );
    }

    elsewhere.dispose().await.expect("disposed");
    realm.dispose().await.expect("disposed");
}

// a request of `method` to `path` with the fetch metadata given, each field where it holds a value
// a request's method, its path, and its fetch metadata, each field where it holds a value
struct Fetch<'a> {
    method: &'a str,
    path: &'a str,
    metadata: &'a [(&'a str, Option<&'a str>)],
}

async fn fetched(
    port: u16,
    &Fetch {
        method,
        path,
        metadata,
    }: &Fetch<'_>,
) -> Response {
    let line = format!("{method} {path} HTTP/1.1");
    let fields: Vec<String> = metadata
        .iter()
        .filter_map(|(name, value)| value.map(|value| format!("{name}: {value}")))
        .collect();
    let mut lines = vec![line.as_str()];

    lines.extend(fields.iter().map(String::as_str));

    asked(port, (&lines, "")).await
}

// a request's site, its mode and its origin, each where it holds one
struct Metadata<'a> {
    site: Option<&'a str>,
    mode: Option<&'a str>,
    origin: Option<&'a str>,
}

// a GET's path, and its fetch metadata
struct Got<'a> {
    path: &'a str,
    metadata: Metadata<'a>,
}

// a GET of `path` from a site, in a mode, from an origin, each where it holds one
async fn got(port: u16, got: &Got<'_>) -> Response {
    let Got {
        path,
        metadata: Metadata { site, mode, origin },
    } = *got;

    fetched(
        port,
        &Fetch {
            method: "GET",
            path,
            metadata: &[
                ("sec-fetch-site", site),
                ("sec-fetch-mode", mode),
                ("origin", origin),
            ],
        },
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_a_request_with_no_origin_from_a_page_of_another_site_and_a_navigation_to_an_unmarked_get_rule()
 {
    let fixture = started().await;
    let port = fixture.port;

    // a navigation to what reads alone: the document, and a GET on a method marked NO_SIDE_EFFECTS
    let document = got(
        port,
        &Got {
            path: "/openapi.json",
            metadata: Metadata {
                site: Some("cross-site"),
                mode: Some("navigate"),
                origin: None,
            },
        },
    )
    .await;
    let marked = got(
        port,
        &Got {
            path: "/v1/books/2",
            metadata: Metadata {
                site: Some("cross-site"),
                mode: Some("navigate"),
                origin: None,
            },
        },
    )
    .await;

    assert_eq!((document.head.status, marked.head.status), (200, 200));

    // * an <img> of another site: no Origin, refused; a navigation to a get rule of a method not
    // marked NO_SIDE_EFFECTS: refused
    for (path, site, mode) in [
        ("/v1/books/2", "cross-site", "no-cors"),
        ("/v1/shelves/s/books", "cross-site", "navigate"),
        ("/v1/shelves/s/books", "same-site", "navigate"),
        ("/v1/operations", "same-site", "navigate"),
    ] {
        let refused = got(
            port,
            &Got {
                path,
                metadata: Metadata {
                    site: Some(site),
                    mode: Some(mode),
                    origin: None,
                },
            },
        )
        .await;

        assert_eq!(
            (refused.head.status, field(&refused, "bead-refusal")),
            (403, Some("origin-refused")),
            "{path} {site} {mode}"
        );
    }

    // its own origin's, and one from no browser, taken; an origin shown is judged by its own gate
    let own = got(
        port,
        &Got {
            path: "/v1/shelves/s/books",
            metadata: Metadata {
                site: Some("same-origin"),
                mode: Some("no-cors"),
                origin: None,
            },
        },
    )
    .await;
    let browserless = got(
        port,
        &Got {
            path: "/v1/shelves/s/books",
            metadata: Metadata {
                site: None,
                mode: None,
                origin: None,
            },
        },
    )
    .await;
    let shown = got(
        port,
        &Got {
            path: "/v1/shelves/s/books",
            metadata: Metadata {
                site: Some("cross-site"),
                mode: Some("no-cors"),
                origin: Some(ORIGIN),
            },
        },
    )
    .await;

    assert_eq!(
        (own.head.status, browserless.head.status, shown.head.status),
        (200, 200, 200)
    );

    fixture.dispose().await.expect("disposed");
}

// a navigation from another site, to `destination` where it names one
// a navigation's method, its path, and its destination where it names one
struct Navigation<'a> {
    method: &'a str,
    path: &'a str,
    destination: Option<&'a str>,
}

async fn navigated(
    port: u16,
    &Navigation {
        method,
        path,
        destination,
    }: &Navigation<'_>,
) -> Response {
    fetched(
        port,
        &Fetch {
            method,
            path,
            metadata: &[
                ("sec-fetch-site", Some("cross-site")),
                ("sec-fetch-mode", Some("navigate")),
                ("sec-fetch-dest", destination),
            ],
        },
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_a_head_navigation_and_one_an_object_or_an_embed_makes_from_another_site_to_a_route_and_to_the_document()
 {
    let fixture = started().await;
    let port = fixture.port;

    // a GET of a method marked NO_SIDE_EFFECTS, and the document
    for path in ["/v1/books/2", "/openapi.json"] {
        // * a GET a page or a frame navigates to, taken, as web.dev's resource isolation policy
        // takes one
        for destination in [None, Some("document"), Some("iframe")] {
            let taken = navigated(
                port,
                &Navigation {
                    method: "GET",
                    path,
                    destination,
                },
            )
            .await;

            assert_eq!(taken.head.status, 200, "{path} {destination:?}");
        }

        // a HEAD navigation, and a GET an object or an embed makes, refused
        for (method, destination) in [
            ("HEAD", None),
            ("HEAD", Some("document")),
            ("GET", Some("object")),
            ("GET", Some("embed")),
        ] {
            let refused = navigated(
                port,
                &Navigation {
                    method,
                    path,
                    destination,
                },
            )
            .await;

            assert_eq!(
                (refused.head.status, field(&refused, "bead-refusal")),
                (403, Some("origin-refused")),
                "{path} {method} {destination:?}"
            );
        }

        // a HEAD from no page of another site, taken
        let own = fetched(
            port,
            &Fetch {
                method: "HEAD",
                path,
                metadata: &[],
            },
        )
        .await;

        assert_eq!(own.head.status, 200, "{path}");
    }

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_a_call_whose_peer_closes_before_its_result_with_502_and_releases_its_place() {
    let mut options = gateway_options().expect("the gateway's options");
    let memory = options.transport.clone();

    options.maximum_exchanges = Some(1);
    memory.start().await.expect("started");

    let watched = watched_on(&memory);

    *locked(&watched.closing) = Some(memory.clone());

    let gateway = bead::HttpGateway::new(&options).expect("a gateway");
    let reported = Arc::new(Mutex::new(Vec::new()));
    let reporting = Arc::clone(&reported);

    gateway.on_error(Arc::new(move |error| {
        locked(&reporting).push(error.to_string());
    }));

    let mut start = bead::HttpGatewayStartOptions::default();

    start.address = Some(HOST.to_owned());
    start.port = Some(0);

    let port = gateway.start(&start).await.expect("listening").port;

    for _ in 0..2 {
        let answered = posted(
            port,
            &Post {
                path: "/api/Transcoding/echo",
                fields: &[],
                body: "{}",
            },
        )
        .await;

        assert_eq!(answered.head.status, 502);
        assert_eq!(
            field(&answered, "content-type"),
            Some("application/problem+json")
        );
        assert_eq!(
            text_of(&answered),
            "{\"detail\":\"the connection closed\",\"status\":502,\"title\":\"Bad Gateway\",\"type\":\"about:blank\"}"
        );
        assert_eq!(field(&answered, "bead-refusal"), None);
        until(|| memory.clients().is_empty()).await;
    }

    assert_eq!(watched.requests.load(Ordering::SeqCst), 2);
    assert_eq!(locked(&reported).len(), 2);

    gateway.dispose().await.expect("disposed");
    memory.dispose().await.expect("disposed");
}

// `watch`'s route, its procedure one its server does not know, 99
fn unknown_watch(route: &bead::HttpRoute) -> bead::HttpRoute {
    let mut procedure = route.procedure().procedure().clone();

    procedure.procedure_id = 99;

    let descriptor = bead::notifying_of(
        bead::DescriptorInit {
            procedure,
            admission: bead::AdmissionRule::None,
            failures: Vec::new(),
            request: ProtoCodec::<Empty>::new().expect("a codec"),
            result: ProtoCodec::<Empty>::new().expect("a codec"),
            validate: None,
        },
        ProtoCodec::<Tick>::new().expect("a codec"),
    )
    .expect("a descriptor");

    bead::route_of(bead::HttpRouteInit {
        procedure: bead::ServiceProcedure::from(&descriptor),
        request: route.request().clone(),
        result: route.result().clone(),
        notification: route.notification().cloned(),
        failures: route.failures().to_vec(),
        no_side_effects: route.no_side_effects(),
        routes: route.routes().to_vec(),
    })
    .expect("a route")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_a_failed_stream_request_as_a_problem_before_writing_any_event() {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            let watch = TranscodingProcedures::get()
                .expect("its procedures")
                .watch
                .descriptor()
                .procedure()
                .procedure_id;

            options.maximum_connections = Some(1);
            options.routes = options
                .routes
                .iter()
                .map(|route| {
                    if route.procedure().procedure().procedure_id == watch {
                        unknown_watch(route)
                    } else {
                        route.clone()
                    }
                })
                .collect();
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let watched = watched_on(&fixture.memory);

    for count in 1..=2 {
        let answered = posted(
            fixture.port,
            &Post {
                path: "/api/Transcoding/watch",
                fields: &["accept: text/event-stream"],
                body: "{}",
            },
        )
        .await;

        assert_eq!(answered.head.status, 501);
        assert_eq!(
            field(&answered, "content-type"),
            Some("application/problem+json")
        );
        assert_eq!(
            text_of(&answered),
            "{\"code\":19,\"detail\":\"no procedure 99 in service 1\",\"scope\":\"protocol\",\"status\":501,\"title\":\"PROCEDURE_UNKNOWN\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PROCEDURE_UNKNOWN\"}"
        );
        assert_eq!(field(&answered, "bead-refusal"), None);
        until(|| locked(&watched.closed).len() == count).await;
        assert_eq!(locked(&watched.drawn).len(), count);
        assert_eq!(locked(&reported).len(), count);
    }

    fixture.dispose().await.expect("disposed");
}

// a preflight of `path` from the origin the file's defaults list, asking `method`
async fn preflight(port: u16, (path, method): (&str, &str)) -> Response {
    let line = format!("OPTIONS {path} HTTP/1.1");
    let origin = format!("origin: {ORIGIN}");
    let asks = format!("access-control-request-method: {method}");

    asked(
        port,
        (
            &[
                line.as_str(),
                origin.as_str(),
                asks.as_str(),
                "access-control-request-headers: content-type",
            ],
            "",
        ),
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_a_preflight_with_the_methods_its_url_s_routes_take() {
    let fixture = started().await;
    let port = fixture.port;
    let book = preflight(port, ("/v1/shelves/1/books/2", "PATCH")).await;
    let echo = preflight(port, ("/api/Transcoding/echo", "PATCH")).await;

    assert_eq!(book.head.status, 204);
    assert_eq!(
        field(&book, "access-control-allow-methods"),
        Some("GET, HEAD, PATCH")
    );
    assert_eq!(
        field(&book, "access-control-allow-headers"),
        Some("authorization, content-type, *")
    );
    assert_eq!(field(&book, "access-control-allow-origin"), Some(ORIGIN));
    assert_eq!(field(&book, "access-control-max-age"), Some("7200"));
    assert_eq!(field(&echo, "access-control-allow-methods"), Some("POST"));

    for (path, methods) in [
        ("/v1/shelves/1/books/2:archive", "POST"),
        ("/api/Transcoding/getOperation", "GET, HEAD, POST"),
        ("/openapi.json", "GET, HEAD"),
    ] {
        let answered = preflight(port, (path, "PATCH")).await;

        assert_eq!(
            field(&answered, "access-control-allow-methods"),
            Some(methods),
            "{path}"
        );
    }

    // from an origin it does not name, refused before any preflight
    let refused = asked(
        port,
        (
            &[
                "OPTIONS /api/Transcoding/echo HTTP/1.1",
                "origin: https://other.example",
                "access-control-request-method: POST",
            ],
            "",
        ),
    )
    .await;

    assert_eq!(refused.head.status, 403);

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancels_the_call_of_a_request_aborted() {
    let fixture = started().await;
    let port = fixture.port;
    let hanging = opened(
        port,
        &octets_of(
            port,
            &OwnCase {
                lines: &["POST /api/Transcoding/hang HTTP/1.1", JSON],
                status: 0,
                words: "",
                body: "{}",
                reason: None,
            },
        ),
    )
    .await;

    until(|| fixture.counts.hanging.load(Ordering::SeqCst) == 1).await;
    hanging.destroy();

    // * its connection closed, its server ended its call as cancelled, its resolver told
    let cancels = asked(
        port,
        (&["GET /api/Transcoding/cancels?atLeast=1 HTTP/1.1"], ""),
    )
    .await;

    assert_eq!(text_of(&cancels), "{\"count\":1}");

    fixture.dispose().await.expect("disposed");

    // and a call past its timeout ends cancelled too, answered 504
    let timed = started_with((
        |options: &mut HttpGatewayOptions| {
            options.timeout = Some(Duration::from_millis(50));
        },
        true,
    ))
    .await;
    let answered = posted(
        timed.port,
        &Post {
            path: "/api/Transcoding/hang",
            fields: &[],
            body: "{}",
        },
    )
    .await;

    assert_eq!(answered.head.status, 504);
    until(|| timed.counts.cancelled.load(Ordering::SeqCst) == 1).await;

    timed.dispose().await.expect("disposed");
}

// ── Its routes, changed ───────────────────────────────────────────────────────

// a route of the table, its procedure, its result, or both given in their place
fn rebuilt(
    route: &bead::HttpRoute,
    (procedure, result): (Option<bead::ServiceProcedure>, Option<bead::HttpPayload>),
) -> bead::HttpRoute {
    bead::route_of(bead::HttpRouteInit {
        procedure: procedure.unwrap_or_else(|| route.procedure().clone()),
        request: route.request().clone(),
        result: result.unwrap_or_else(|| route.result().clone()),
        notification: route.notification().cloned(),
        failures: route.failures().to_vec(),
        no_side_effects: route.no_side_effects(),
        routes: route.routes().to_vec(),
    })
    .expect("a route")
}

// the table, the route of the procedure named changed as `change` says
fn changed_routes(
    routes: &[bead::HttpRoute],
    (name, change): (&str, &dyn Fn(&bead::HttpRoute) -> bead::HttpRoute),
) -> Vec<bead::HttpRoute> {
    routes
        .iter()
        .map(|route| {
            if route.procedure().procedure().procedure_name == name {
                change(route)
            } else {
                route.clone()
            }
        })
        .collect()
}

// `raw`'s procedure, its id one its server does not know, 99
fn unknown_raw(route: &bead::HttpRoute) -> bead::ServiceProcedure {
    let mut procedure = route.procedure().procedure().clone();

    procedure.procedure_id = 99;

    let descriptor = bead::request_of(bead::DescriptorInit {
        procedure,
        admission: bead::AdmissionRule::None,
        failures: Vec::new(),
        request: bead::RawCodec,
        result: bead::RawCodec,
        validate: None,
    })
    .expect("a descriptor");

    bead::ServiceProcedure::from(&descriptor)
}

// a POST of `bytes` to `raw`
async fn raw_of(port: u16, bytes: &[u8]) -> Response {
    let mut octets = format!(
        "POST /api/Transcoding/raw HTTP/1.1\r\nhost: {HOST}:{port}\r\ncontent-type: application/octet-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        bytes.len()
    )
    .into_bytes();

    octets.extend_from_slice(bytes);
    exchanged(port, &octets).await
}

// ── A clock that breaks ───────────────────────────────────────────────────────

// the platform's clock, which refuses to arm each timer `breaks` names, in its words, and counts
// each it refused
#[derive(Debug)]
struct Breaking {
    platform: bead::SystemClock,
    breaks: fn(&bead::Schedule) -> Option<&'static str>,
    attempts: AtomicUsize,
}

impl Breaking {
    fn shared(breaks: fn(&bead::Schedule) -> Option<&'static str>) -> Arc<Self> {
        Arc::new(Self {
            platform: bead::testing::platform_clock().expect("the platform's clock"),
            breaks,
            attempts: AtomicUsize::new(0),
        })
    }
}

impl bead::Clock for Breaking {
    fn monotonic(&self) -> Duration {
        self.platform.monotonic()
    }

    fn wall(&self) -> std::time::SystemTime {
        self.platform.wall()
    }

    fn arm(
        &self,
        schedule: bead::Schedule,
        callback: bead::TimerCallback,
    ) -> Result<Arc<dyn bead::Timer>, bead::ProgrammerError> {
        if let Some(words) = (self.breaks)(&schedule) {
            self.attempts.fetch_add(1, Ordering::SeqCst);

            return Err(bead::ProgrammerError::new(words));
        }

        self.platform.arm(schedule, callback)
    }
}

// the platform's clock, but for each timer of `held` it holds until the test fires it: a call's
// timeout that passes as the test moves it, and no sooner
struct Holding {
    platform: bead::SystemClock,
    held: Duration,
    callbacks: Mutex<Vec<bead::TimerCallback>>,
}

// a timer the test fires, which nothing cancels
#[derive(Debug)]
struct HeldTimer;

impl bead::Timer for HeldTimer {
    fn cancel(&self) {}
}

impl core::fmt::Debug for Holding {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter
            .debug_struct("Holding")
            .field("held", &self.held)
            .finish_non_exhaustive()
    }
}

impl Holding {
    // fires each timer it holds, once
    fn fire(&self) {
        let callbacks: Vec<bead::TimerCallback> = core::mem::take(&mut *locked(&self.callbacks));

        for mut callback in callbacks {
            callback();
        }
    }
}

impl bead::Clock for Holding {
    fn monotonic(&self) -> Duration {
        self.platform.monotonic()
    }

    fn wall(&self) -> std::time::SystemTime {
        self.platform.wall()
    }

    fn arm(
        &self,
        schedule: bead::Schedule,
        callback: bead::TimerCallback,
    ) -> Result<Arc<dyn bead::Timer>, bead::ProgrammerError> {
        if matches!(schedule, bead::Schedule::Once(after) if after == self.held) {
            locked(&self.callbacks).push(callback);

            return Ok(Arc::new(HeldTimer));
        }

        self.platform.arm(schedule, callback)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn holds_each_caller_s_calls_and_streams_to_bounds_of_their_own() {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.maximum_exchanges_per_address = Some(1);
            options.maximum_connections_per_address = Some(1);
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let watch = octets_of(
        port,
        &OwnCase {
            lines: &[
                "POST /api/Transcoding/watch HTTP/1.1",
                JSON,
                "accept: text/event-stream",
            ],
            status: 0,
            words: "",
            body: "{}",
            reason: None,
        },
    );

    // * a stream holds one of its address's streams, and none of its calls
    let stream = opened(port, &watch).await;
    let head = stream.head(PATIENCE).await.expect("its head");
    let second = exchanged(port, &watch).await;
    let call = posted(
        port,
        &Post {
            path: "/api/Transcoding/echo",
            fields: &[],
            body: "{}",
        },
    )
    .await;

    assert_eq!(
        (head.status, second.head.status, call.head.status),
        (200, 503, 200)
    );
    assert_eq!(
        (
            field(&second, "bead-refusal"),
            field(&second, "retry-after")
        ),
        (Some("busy"), Some("1"))
    );

    // a call that hangs holds its address's one call, and a stream still opens beside none
    let hanging = opened(
        port,
        &octets_of(
            port,
            &OwnCase {
                lines: &["POST /api/Transcoding/hang HTTP/1.1", JSON],
                status: 0,
                words: "",
                body: "{}",
                reason: None,
            },
        ),
    )
    .await;

    until(|| fixture.counts.hanging.load(Ordering::SeqCst) == 1).await;

    let refused = posted(
        port,
        &Post {
            path: "/api/Transcoding/echo",
            fields: &[],
            body: "{}",
        },
    )
    .await;

    assert_eq!(refused.head.status, 503);
    assert_eq!(
        (
            field(&refused, "bead-refusal"),
            field(&refused, "retry-after")
        ),
        (Some("busy"), Some("1"))
    );

    // both freed as their exchanges end
    hanging.destroy();
    stream.destroy();
    until(|| fixture.counts.cancelled.load(Ordering::SeqCst) == 1).await;

    let mut freed = 503;

    patience(PATIENCE, async {
        while freed != 200 {
            freed = posted(
                port,
                &Post {
                    path: "/api/Transcoding/echo",
                    fields: &[],
                    body: "{}",
                },
            )
            .await
            .head
            .status;
        }
    })
    .await
    .expect("freed in time");

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_a_result_the_stock_library_refuses_502_reported_none_of_its_words_in_the_problem()
{
    // * raw's route told its result is an Edges: the bytes its server echoes, `x`, a varint cut
    // short
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            let form = bead_protobuf::JsonForm::new(Arc::clone(
                bead_protobuf::ProtoSchema::of::<Everything>().pool(),
            ));
            let edges =
                bead::HttpPayload::Message(form.form_of(bead_protobuf::ProtoSchema::of::<Edges>()));

            options.routes = changed_routes(
                &options.routes,
                ("raw", &|route| rebuilt(route, (None, Some(edges.clone())))),
            );
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let answered = raw_of(fixture.port, b"x").await;
    let body = text_of(&answered);

    assert_eq!(answered.head.status, 502);
    assert_eq!(
        body,
        "{\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}"
    );

    let told = locked(&reported).clone();

    assert_eq!(told.len(), 1, "{told:?}");
    assert!(!body.contains(told[0].as_str()), "{told:?}");

    // and one whose records its codec refuses first (spec 17.9.5): `at`, a message, as a varint
    let refused = raw_of(fixture.port, &[0x08, 0x00]).await;

    assert_eq!((refused.head.status, text_of(&refused)), (502, body));
    assert_eq!(locked(&reported).len(), 2);

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_503_destination_unreachable_when_its_connection_cannot_be_drawn_reported_none_of_its_words_in_the_problem()
 {
    let fixture = started().await;
    let reported = reported_by(&fixture);

    fixture.memory.dispose().await.expect("disposed");

    let answered = posted(
        fixture.port,
        &Post {
            path: "/api/Transcoding/echo",
            fields: &[],
            body: "{}",
        },
    )
    .await;

    assert_eq!(answered.head.status, 503);
    assert_eq!(field(&answered, "retry-after"), Some("1"));
    assert_eq!(
        text_of(&answered),
        "{\"code\":17,\"scope\":\"protocol\",\"status\":503,\"title\":\"DESTINATION_UNREACHABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/DESTINATION_UNREACHABLE\"}"
    );

    let reported = locked(&reported).clone();

    assert_eq!(reported.len(), 1, "{reported:?}");
    assert!(reported[0].ends_with(", not open"), "{reported:?}");

    fixture.dispose().await.expect("disposed");
}

// transcoding 7.6.27
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_what_no_gate_foresaw_500_reported_none_of_its_words_in_the_problem() {
    // * a clock that breaks as a body is read, past every gate: the Rust form, a clock that arms
    // no timer, its reading the platform's
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.clock = Some(Breaking::shared(|_| Some("the clock broke")));
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let drawn = drawn_by(&fixture);
    let answered = posted(
        fixture.port,
        &Post {
            path: "/api/Transcoding/echo",
            fields: &[],
            body: "{}",
        },
    )
    .await;

    assert_eq!(answered.head.status, 500);
    assert_eq!(drawn.count.load(Ordering::SeqCst), 0);
    assert_eq!(
        text_of(&answered),
        "{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}"
    );
    assert_eq!(*locked(&reported), ["the clock broke"]);

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_a_route_s_variable_that_names_no_field_500_reported_none_of_its_words_in_the_problem()
 {
    // * getBook's route told its path is /v1/{nope}, which no field of its request names: a
    // programmer's error its binding meets, past every gate, before any connection is drawn
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.routes = changed_routes(
                &options.routes,
                ("getBook", &|route| {
                    bead::route_of(bead::HttpRouteInit {
                        procedure: route.procedure().clone(),
                        request: route.request().clone(),
                        result: route.result().clone(),
                        notification: route.notification().cloned(),
                        failures: route.failures().to_vec(),
                        no_side_effects: route.no_side_effects(),
                        routes: vec![bead::HttpRouteTemplate {
                            method: bead::HttpMethod::Get,
                            template: "/v1/{nope}".to_owned(),
                            body: None,
                            response_body: None,
                        }],
                    })
                    .expect("a route")
                }),
            );
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let drawn = drawn_by(&fixture);
    let answered = asked(fixture.port, (&["GET /v1/x HTTP/1.1"], "")).await;

    assert_eq!(answered.head.status, 500);
    assert_eq!(
        text_of(&answered),
        "{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}"
    );
    assert_eq!(drawn.count.load(Ordering::SeqCst), 0);

    let reported = locked(&reported).clone();

    assert_eq!(reported.len(), 1, "{reported:?}");
    assert!(reported[0].contains("nope"), "{reported:?}");

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_500_a_connection_its_server_failed_to_draw_but_by_refusing_it_reported_with_no_detail()
 {
    // * the Rust form: its in-memory connect refused as it is made, its timer one its clock will
    // not arm; no socket port is past 65535, and its transport is the in-memory one, no stand-in
    let clock = Breaking::shared(|schedule| {
        matches!(schedule, bead::Schedule::Once(after) if *after == bead::CONNECT_TIMEOUT)
            .then_some("the transport broke")
    });
    let shared: bead::SharedClock = Arc::<Breaking>::clone(&clock);
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.clock = Some(shared);
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let answered = asked(fixture.port, (&["GET /v1/books/2 HTTP/1.1"], "")).await;

    assert_eq!(answered.head.status, 500);
    assert_eq!(
        text_of(&answered),
        "{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}"
    );
    assert_eq!(clock.attempts.load(Ordering::SeqCst), 1);

    let reported = locked(&reported).clone();

    assert_eq!(reported.len(), 1, "{reported:?}");
    assert!(
        reported[0].starts_with("the transport broke"),
        "{reported:?}"
    );

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_500_without_detail_when_its_call_timer_fails() {
    let clock = Breaking::shared(|schedule| {
        matches!(schedule, bead::Schedule::Once(after) if *after == Duration::from_millis(54_321))
            .then_some("the call timer broke")
    });
    let shared: bead::SharedClock = Arc::<Breaking>::clone(&clock);
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.clock = Some(shared);
            options.timeout = Some(Duration::from_millis(54_321));
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let answered = asked(fixture.port, (&["GET /v1/books/2 HTTP/1.1"], "")).await;

    assert_eq!(answered.head.status, 500);
    assert_eq!(
        text_of(&answered),
        "{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}"
    );
    assert_eq!(field(&answered, "bead-refusal"), None);
    assert_eq!(*locked(&reported), ["the call timer broke"]);
    assert_eq!(clock.attempts.load(Ordering::SeqCst), 1);
    until(|| fixture.memory.clients().is_empty()).await;

    fixture.dispose().await.expect("disposed");
}

/// The table, every route's failures given `statuses`.
fn with_statuses(
    routes: &[bead::HttpRoute],
    statuses: &BTreeMap<u16, u16>,
) -> Result<Vec<bead::HttpRoute>, bead::ProgrammerError> {
    routes
        .iter()
        .map(|route| route.clone().with_failure_statuses(statuses.clone()))
        .collect()
}

// transcoding 7.8
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_an_application_failure_the_status_its_definitions_give_it_on_a_call_and_in_a_stream()
 {
    // * a status the builder's list lacks, 451: the gateway takes any 7.8 does not refuse
    for status in [403, 451, 503] {
        let fixture = started_with((
            |options: &mut HttpGatewayOptions| {
                options.routes =
                    with_statuses(&options.routes, &BTreeMap::from([(1, status), (2, status)]))
                        .expect("the statuses");
            },
            true,
        ))
        .await;
        let failed = posted(
            fixture.port,
            &Post {
                path: "/api/Transcoding/fail",
                fields: &[],
                body: r#"{"detail":"no"}"#,
            },
        )
        .await;
        let problem: serde_json::Value = serde_json::from_slice(&failed.body).expect("a problem");

        assert_eq!(failed.head.status, status);
        assert_eq!(problem["status"], status);
        assert_eq!(problem["code"], 1);
        assert_eq!(problem["scope"], "application");
        assert_eq!(problem["detail"], "no");
        assert_eq!(field(&failed, "cache-control"), Some("no-store"));

        let stream = posted(
            fixture.port,
            &Post {
                path: "/api/Transcoding/ticks",
                fields: &["Accept: text/event-stream"],
                body: r#"{"from":2}"#,
            },
        )
        .await;
        let text = text_of(&stream);
        let (_, terminal) = text
            .split_once("event: failure\n")
            .expect("a failure event");
        let (_, data) = terminal.split_once("\ndata: ").expect("event data");
        let ended: serde_json::Value = serde_json::from_str(data.trim()).expect("a problem");

        assert_eq!(stream.head.status, 200);
        assert_eq!(ended["status"], status);
        assert_eq!(ended["code"], 2);
        assert_eq!(ended["scope"], "application");

        fixture.dispose().await.expect("disposed");
    }
}

// transcoding 7.8
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_as_it_is_built_a_failure_status_its_response_cannot_keep_or_of_a_code_its_catalogue_lacks()
 {
    let routes = gateway_options().expect("the gateway's options").routes;
    let refused = [200, 399, 401, 405, 407, 408, 417, 421, 425, 426, 600, 999]
        .map(|status| BTreeMap::from([(1, status)]))
        .into_iter()
        .chain([BTreeMap::from([(99, 409)])]);

    for statuses in refused {
        let error = with_statuses(&routes, &statuses).expect_err("refused");

        assert!(
            error
                .to_string()
                .contains("failure statuses take a code of its catalogue"),
            "{statuses:?}: {error}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reports_each_failure_it_answers_a_call_with_500_or_above_and_none_below() {
    // * a route of a procedure its server does not offer, 501; a call past its timeout, 504, on a
    // clock that moves only as the test moves it, so no call races its deadline
    let clock = Arc::new(Holding {
        platform: bead::testing::platform_clock().expect("the platform's clock"),
        held: Duration::from_millis(50),
        callbacks: Mutex::new(Vec::new()),
    });
    let shared: bead::SharedClock = Arc::<Holding>::clone(&clock);
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.clock = Some(shared);
            options.timeout = Some(Duration::from_millis(50));
            options.routes = changed_routes(
                &options.routes,
                ("raw", &|route| {
                    rebuilt(route, (Some(unknown_raw(route)), None))
                }),
            );
            options.routes =
                with_statuses(&options.routes, &BTreeMap::from([(1, 503)])).expect("the statuses");
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let port = fixture.port;
    let unknown = raw_of(port, b"x").await;

    assert_eq!(unknown.head.status, 501);
    assert_eq!(locked(&reported).len(), 1);

    // its resolver holds it: its timeout passes as the clock moves
    let hanging = opened(
        port,
        &octets_of(
            port,
            &OwnCase {
                lines: &["POST /api/Transcoding/hang HTTP/1.1", JSON],
                status: 0,
                words: "",
                body: "{}",
                reason: None,
            },
        ),
    )
    .await;

    until(|| fixture.counts.hanging.load(Ordering::SeqCst) == 1).await;
    clock.fire();

    let hung = hanging.response(PATIENCE).await.expect("a response");

    assert_eq!(hung.head.status, 504);
    assert_eq!(locked(&reported).len(), 2);

    // an application failure, 503 as its definitions have it, and no session one, 401: reported none
    let failed = posted(
        port,
        &Post {
            path: "/api/Transcoding/fail",
            fields: &[],
            body: "{\"detail\":\"no\"}",
        },
    )
    .await;
    let unknown_session = posted(
        port,
        &Post {
            path: "/api/Transcoding/whoAmI",
            fields: &[],
            body: "{}",
        },
    )
    .await;

    assert_eq!(
        (failed.head.status, unknown_session.head.status),
        (503, 401)
    );

    // * reports come in order: the next failure reported is the third, none of the two before it
    raw_of(port, b"x").await;
    assert_eq!(locked(&reported).len(), 3);

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_502_a_text_result_that_is_no_utf_8_reported_none_of_its_words_in_the_problem() {
    // * raw's route told its result is a text: the bytes its server echoes, FF, no UTF-8
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.routes = changed_routes(
                &options.routes,
                ("raw", &|route| {
                    rebuilt(route, (None, Some(bead::HttpPayload::Text)))
                }),
            );
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let answered = raw_of(fixture.port, &[0xFF]).await;

    assert_eq!(answered.head.status, 502);
    assert_eq!(
        text_of(&answered),
        "{\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}"
    );
    assert_eq!(locked(&reported).len(), 1);

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_304_a_request_for_the_document_under_an_if_none_match_of_any_entity_tag() {
    let fixture = started().await;
    let port = fixture.port;
    let served = asked(port, (&["GET /openapi.json HTTP/1.1"], "")).await;
    let etag = field(&served, "etag").expect("its tag").to_owned();

    // * any tag, among others or alone, and a weak tag of its own compared as its strong one
    for tag in [
        " * ".to_owned(),
        "\"other\", *".to_owned(),
        format!("W/{etag}"),
    ] {
        let matching = format!("if-none-match: {tag}");
        let held = asked(
            port,
            (&["GET /openapi.json HTTP/1.1", matching.as_str()], ""),
        )
        .await;

        assert_eq!(held.head.status, 304, "{tag}");
    }

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serves_its_document_to_a_head_and_to_a_preflight_that_asks_for_no_field() {
    let fixture = started().await;
    let port = fixture.port;
    let head = asked(port, (&["HEAD /openapi.json HTTP/1.1"], "")).await;
    let length = OPENAPI_DOCUMENT.len().to_string();

    assert_eq!(
        (head.head.status, field(&head, "content-length")),
        (200, Some(length.as_str()))
    );
    assert_eq!(head.body, Vec::<u8>::new());

    // a preflight from an origin it lists that asks for no field: GET and HEAD, authorization and
    // any other
    let origin = format!("origin: {ORIGIN}");
    let answered = asked(
        port,
        (
            &[
                "OPTIONS /openapi.json HTTP/1.1",
                origin.as_str(),
                "access-control-request-method: GET",
            ],
            "",
        ),
    )
    .await;

    assert_eq!(answered.head.status, 204);
    assert_eq!(
        field(&answered, "access-control-allow-methods"),
        Some("GET, HEAD")
    );
    assert_eq!(
        field(&answered, "access-control-allow-headers"),
        Some("authorization, *")
    );

    fixture.dispose().await.expect("disposed");
}

// a protocol refusal of PAYLOAD_UNDECODABLE, 400, in `detail`'s words
fn undecodable(detail: &str) -> String {
    format!(
        "{{\"code\":50,\"detail\":\"{detail}\",\"scope\":\"protocol\",\"status\":400,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}}"
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_a_query_beside_a_body_of_a_json_text_or_raw_route_and_a_variable_that_does_not_decode_400()
 {
    let fixture = started().await;
    let port = fixture.port;

    for (path, media_type, body) in [
        ("raw", "application/octet-stream", "x"),
        ("text", "text/plain", "x"),
        ("json", "application/json", "1"),
    ] {
        let line = format!("POST /api/Transcoding/{path}?a=1 HTTP/1.1");
        let typed = format!("content-type: {media_type}");
        let queried = asked(port, (&[line.as_str(), typed.as_str()], body)).await;

        assert_eq!(
            (queried.head.status, text_of(&queried)),
            (
                400,
                undecodable("a query beside a body of the whole request")
            ),
            "{path}"
        );
    }

    let undecoded = asked(port, (&["GET /v1/shelves/%FF/books/2 HTTP/1.1"], "")).await;

    assert_eq!(
        (undecoded.head.status, text_of(&undecoded)),
        (
            400,
            undecodable("a value whose bytes are not UTF-8")
                .replace("\"scope\"", "\"parameter\":\"name\",\"scope\"")
        )
    );

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn takes_its_hosts_and_proxies_from_its_policy_or_beside_it_and_refuses_one_given_in_both() {
    let policy_of = |unnamed_proxies: u64, with_hosts: bool| {
        let mut options = bead::HttpPolicyOptions::default();

        if with_hosts {
            options.hosts = Some(vec!["api.example".to_owned()]);
            options.trusted_proxies = Some(vec!["127.0.0.1".to_owned()]);
        }

        options.unnamed_proxies = Some(unnamed_proxies);

        bead::HttpPolicy::of(&options).expect("a policy")
    };
    let policy = policy_of(0, true);
    let from_policy = started_with((
        |options: &mut HttpGatewayOptions| {
            options.policy = Some(policy.clone());
        },
        true,
    ))
    .await;
    let beside = started_with((
        |options: &mut HttpGatewayOptions| {
            options.hosts = Some(vec!["api.example".to_owned()]);
            options.trusted_proxies = Some(vec!["127.0.0.1".to_owned()]);
            options.unnamed_proxies = Some(0);
        },
        true,
    ))
    .await;

    for fixture in [&from_policy, &beside] {
        let watched = watched_on(&fixture.memory);

        // * a host it takes, and its caller's address as the proxy it trusts forwards it
        let taken = asked(
            fixture.port,
            (
                &[
                    "GET /v1/books/2 HTTP/1.1",
                    "host: api.example",
                    "x-forwarded-for: 203.0.113.9",
                ],
                "",
            ),
        )
        .await;
        let refused = asked(
            fixture.port,
            (&["GET /v1/books/2 HTTP/1.1", "host: evil.example"], ""),
        )
        .await;

        assert_eq!((taken.head.status, refused.head.status), (200, 403));

        let drawn = locked(&watched.drawn).clone();

        assert_eq!(drawn.len(), 1, "{drawn:?}");
        assert!(
            drawn[0].starts_with("type=MEMORY;ip=203.0.113.9;"),
            "{drawn:?}"
        );
    }

    // a member given in its policy and beside it, whatever its value
    let mut options = gateway_options().expect("the gateway's options");

    options.hosts = Some(vec!["api.example".to_owned()]);
    options.policy = Some(policy.clone());

    assert_eq!(
        bead::HttpGateway::new(&options)
            .expect_err("refused")
            .to_string(),
        "hosts is given in the policy and beside it: give it once"
    );

    let mut options = gateway_options().expect("the gateway's options");

    options.unnamed_proxies = Some(0);
    options.policy = Some(policy_of(1, false));

    assert_eq!(
        bead::HttpGateway::new(&options)
            .expect_err("refused")
            .to_string(),
        "unnamedProxies is given in the policy and beside it: give it once"
    );

    from_policy.dispose().await.expect("disposed");
    beside.dispose().await.expect("disposed");
}

// the route of the table of the procedure named
fn route_named(name: &str) -> bead::HttpRoute {
    gateway_options()
        .expect("the gateway's options")
        .routes
        .into_iter()
        .find(|route| route.procedure().procedure().procedure_name == name)
        .expect("its route")
}

// a route of `route`'s procedure, at `templates` alone
fn templated(route: &bead::HttpRoute, templates: Vec<bead::HttpRouteTemplate>) -> bead::HttpRoute {
    bead::route_of(bead::HttpRouteInit {
        procedure: route.procedure().clone(),
        request: route.request().clone(),
        result: route.result().clone(),
        notification: route.notification().cloned(),
        failures: route.failures().to_vec(),
        no_side_effects: route.no_side_effects(),
        routes: templates,
    })
    .expect("a route")
}

fn template_of(
    (method, template): (bead::HttpMethod, &str),
    body: Option<&str>,
) -> bead::HttpRouteTemplate {
    bead::HttpRouteTemplate {
        method,
        template: template.to_owned(),
        body: body.map(str::to_owned),
        response_body: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_a_route_off_its_template_s_grammar_and_listens_once() {
    let options = gateway_options().expect("the gateway's options");
    let echo = route_named("echo");
    let crooked = templated(
        &echo,
        vec![template_of((bead::HttpMethod::Get, "/v1/{name"), None)],
    );
    let mut refused = options.clone();

    refused.routes = vec![crooked];

    // * a template off http.proto's grammar is refused as the gateway is built, naming its route
    let words = bead::HttpGateway::new(&refused)
        .expect_err("refused")
        .to_string();

    assert!(
        words.starts_with("echo's route GET /v1/{name: a variable that does not close"),
        "{words}"
    );

    // one that listens on localhost, its loopbacks, listens once; one that listens on none stops at
    // once
    let fixture = TranscodingFixture::start(&TranscodingFixtureOptions::new(&options))
        .await
        .expect("the fixture");
    let gateway = bead::HttpGateway::new(&options).expect("a gateway");
    let mut start = bead::HttpGatewayStartOptions::default();

    start.find_open_port = Some(true);

    let address = gateway.start(&start).await.expect("listening");

    assert_eq!(address.address, "localhost");
    assert_eq!(
        gateway
            .start(&start)
            .await
            .expect_err("refused")
            .to_string(),
        "a gateway listens once"
    );

    let book = asked(
        address.port,
        (&["GET /v1/books/2 HTTP/1.1", "host: localhost"], ""),
    )
    .await;

    assert_eq!(book.head.status, 200);

    // a port another listener holds: its listen fails, and it listens on none
    let mut taken = bead::HttpGatewayStartOptions::default();

    taken.address = Some(HOST.to_owned());
    taken.port = Some(fixture.port);

    let second = bead::HttpGateway::new(&options).expect("a gateway");

    second.start(&taken).await.expect_err("its port held");
    second.stop().await.expect("stopped");

    let never = bead::HttpGateway::new(&options).expect("a gateway");

    never.stop().await.expect("stopped");
    gateway.dispose().await.expect("disposed");
    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_a_route_table_of_two_routes_of_one_method_that_tie_naming_both() {
    let options = gateway_options().expect("the gateway's options");
    let echo = route_named("echo");
    let tying = templated(
        &echo,
        vec![template_of((bead::HttpMethod::Get, "/v1/books/{id}"), None)],
    );
    let beside = templated(
        &echo,
        vec![template_of(
            (bead::HttpMethod::Post, "/v1/books/{id}"),
            Some("*"),
        )],
    );
    let mut tied = options.clone();

    tied.routes.push(tying);

    // * two tables built apart and joined: the tie no builder saw is refused as the gateway is built
    assert_eq!(
        bead::HttpGateway::new(&tied)
            .expect_err("refused")
            .to_string(),
        "echo's route GET /v1/books/{id} ties getBook's route GET /v1/books/{name}"
    );

    // a route of another method at that template ties none
    let mut untied = options.clone();

    untied.routes.push(beside);

    let gateway = bead::HttpGateway::new(&untied).expect("a gateway");

    gateway.stop().await.expect("stopped");
}

// a transport that answers each request `ok` and keeps its payload, standing for a server
#[derive(Debug, Default)]
struct Answering {
    connections: AtomicUsize,
    requests: Mutex<Vec<Vec<u8>>>,
    memory: Mutex<Option<bead::MemoryTransportServer>>,
}

impl ServerListener for Answering {
    fn on_connection(&self, _connection_handle: &ConnectionHandle) {
        self.connections.fetch_add(1, Ordering::SeqCst);
    }

    fn on_message(&self, message: bead::TransportMessage, connection_handle: &ConnectionHandle) {
        let Some(memory) = locked(&self.memory).clone() else {
            return;
        };
        let bead::internal::Envelope::Request { header, payload } =
            bead::testing::scripted::envelope_of(&message.data, bead::RouterSide::Server)
        else {
            return;
        };

        locked(&self.requests).push(payload.to_vec());

        let result = bead::internal::Envelope::Result {
            header: bead::ResultHeader {
                call_id: header.call_id,
                total: None,
                credential: None,
            },
            payload: Bytes::from_static(b"ok"),
        };
        let mut reply = bead::TransportMessage::default();

        reply.data = bead::internal::write_envelope(&result, 1024).expect("an envelope");
        drop(memory.send(reply, connection_handle));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_a_message_that_leaves_a_proto2_required_field_unset_before_calling_its_peer_and_binds_one_set_at_its_default()
 {
    // * the Rust form: `Needs`, a proto2 message of the file's own, its first field required, in
    // place of the C# side's `NamePart`, which writes alike
    let mut options = gateway_options().expect("the gateway's options");
    let memory = options.transport.clone();
    let form = bead_protobuf::JsonForm::new(Arc::clone(
        bead_protobuf::ProtoSchema::of::<Everything>().pool(),
    ));
    let raw = route_named("raw");

    options.routes = vec![
        bead::route_of(bead::HttpRouteInit {
            procedure: raw.procedure().clone(),
            request: bead::HttpPayload::Message(
                form.form_of(bead_protobuf::ProtoSchema::of::<Needs>()),
            ),
            result: raw.result().clone(),
            notification: None,
            failures: raw.failures().to_vec(),
            no_side_effects: raw.no_side_effects(),
            routes: raw.routes().to_vec(),
        })
        .expect("a route"),
    ];
    memory.start().await.expect("started");

    let answering = Arc::new(Answering::default());

    *locked(&answering.memory) = Some(memory.clone());
    memory.listen(Arc::<Answering>::clone(&answering));

    let gateway = bead::HttpGateway::new(&options).expect("a gateway");
    let reported = Arc::new(Mutex::new(Vec::<String>::new()));
    let reporting = Arc::clone(&reported);

    gateway.on_error(Arc::new(move |error| {
        locked(&reporting).push(error.to_string());
    }));

    let mut start = bead::HttpGatewayStartOptions::default();

    start.address = Some(HOST.to_owned());
    start.port = Some(0);

    let port = gateway.start(&start).await.expect("listening").port;

    // * step 4 of transcoding 5.2: the client's own request, 400, at the first field unset by number
    let missing = posted(
        port,
        &Post {
            path: "/api/Transcoding/raw",
            fields: &[],
            body: "{}",
        },
    )
    .await;

    assert_eq!(missing.head.status, 400);
    assert_eq!(
        field(&missing, "content-type"),
        Some("application/problem+json")
    );
    assert_eq!(field(&missing, "bead-refusal"), None);
    assert_eq!(
        text_of(&missing),
        "{\"code\":50,\"detail\":\"a required field unset\",\"pointer\":\"#/name\",\"scope\":\"protocol\",\"status\":400,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}"
    );
    assert_eq!(*locked(&reported), Vec::<String>::new());
    assert_eq!(answering.connections.load(Ordering::SeqCst), 0);
    assert_eq!(*locked(&answering.requests), Vec::<Vec<u8>>::new());

    for body in [
        "{\"name\":\"Ada\",\"count\":0}",
        "{\"name\":\"\",\"count\":0}",
    ] {
        let answered = posted(
            port,
            &Post {
                path: "/api/Transcoding/raw",
                fields: &[],
                body,
            },
        )
        .await;

        assert_eq!(answered.head.status, 200, "{body}");
        assert_eq!(
            field(&answered, "content-type"),
            Some("application/octet-stream")
        );
        assert_eq!(field(&answered, "bead-refusal"), None);
        assert_eq!(text_of(&answered), "ok");
    }

    assert_eq!(
        *locked(&answering.requests),
        [vec![10, 3, 65, 100, 97, 16, 0], vec![10, 0, 16, 0]]
    );
    assert_eq!(answering.connections.load(Ordering::SeqCst), 2);
    assert_eq!(*locked(&reported), Vec::<String>::new());
    until(|| memory.clients().is_empty()).await;

    gateway.dispose().await.expect("disposed");
    memory.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_502_to_a_result_that_leaves_a_required_field_unset_and_reports_it() {
    // * the bytes its server echoes, `10 01`, a Needs of a count and no name (spec 17.9.7)
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            let form = bead_protobuf::JsonForm::new(Arc::clone(
                bead_protobuf::ProtoSchema::of::<Everything>().pool(),
            ));
            let needs =
                bead::HttpPayload::Message(form.form_of(bead_protobuf::ProtoSchema::of::<Needs>()));

            options.routes = changed_routes(
                &options.routes,
                ("raw", &|route| rebuilt(route, (None, Some(needs.clone())))),
            );
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let answered = raw_of(fixture.port, &[0x10, 0x01]).await;

    assert_eq!(answered.head.status, 502);
    assert_eq!(
        text_of(&answered),
        "{\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}"
    );
    assert_eq!(*locked(&reported), ["a required field unset"]);

    fixture.dispose().await.expect("disposed");
}

// ── Mounted under hyper, read before ──────────────────────────────────────────

// a body put back whole, its length exact, as a server that buffered it hands it on
struct PutBack(Option<Bytes>);

impl Body for PutBack {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        _context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, std::io::Error>>> {
        Poll::Ready(self.0.take().map(|bytes| Ok(Frame::data(bytes))))
    }

    fn is_end_stream(&self) -> bool {
        self.0.is_none()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        http_body::SizeHint::with_exact(
            self.0
                .as_ref()
                .map_or(0, |bytes| u64::try_from(bytes.len()).unwrap_or(u64::MAX)),
        )
    }
}

// what a body gives, to its end
async fn drained<B: Body<Data = Bytes> + Unpin>(body: &mut B) -> Vec<u8> {
    let mut read = Vec::new();

    while let Some(frame) = poll_fn(|context| Pin::new(&mut *body).poll_frame(context)).await {
        if let Ok(frame) = frame
            && let Ok(data) = frame.into_data()
        {
            read.extend_from_slice(&data);
        }
    }

    read
}

// the gateway mounted by hyper's `service_fn` on each socket a listener accepts, over HTTP/1.1 or
// HTTP/2 with no TLS, behind a reader its request's `x-reader` names: `put-back`, its body read
// whole and put back with its exact length; `partial`, one frame of it read and the same request
// handed on; `emptied`, read whole and an empty one of an exact length of 0 handed in its place;
// `taken` and `replaced`
// as `mounted_behind_reader`'s; none, the request as it came
async fn mounted_on(gateway: bead::HttpGateway, is_http2: bool) -> u16 {
    let listener = tokio::net::TcpListener::bind((HOST, 0))
        .await
        .expect("bound");
    let port = listener.local_addr().expect("its address").port();

    drop(bead::testing::spawn(async move {
        while let Ok((socket, peer)) = listener.accept().await {
            let gateway = gateway.clone();
            let service =
                hyper::service::service_fn(move |request: http::Request<hyper::body::Incoming>| {
                    let gateway = gateway.clone();

                    async move {
                        let reader = request
                            .headers()
                            .get("x-reader")
                            .and_then(|value| value.to_str().ok())
                            .map(str::to_owned);
                        let (parts, mut body) = request.into_parts();
                        let peer = Some(peer);
                        let response = match reader.as_deref() {
                            Some("put-back") => {
                                let read = drained(&mut body).await;

                                gateway
                                    .answer(
                                        http::Request::from_parts(
                                            parts,
                                            PutBack(Some(Bytes::from(read))),
                                        ),
                                        peer,
                                    )
                                    .await
                            }
                            Some("partial") => {
                                drop(
                                    poll_fn(|context| Pin::new(&mut body).poll_frame(context))
                                        .await,
                                );

                                gateway
                                    .answer(http::Request::from_parts(parts, body), peer)
                                    .await
                            }
                            Some("taken") => {
                                drained(&mut body).await;

                                gateway
                                    .answer(http::Request::from_parts(parts, body), peer)
                                    .await
                            }
                            Some("emptied") => {
                                drained(&mut body).await;

                                gateway
                                    .answer(http::Request::from_parts(parts, PutBack(None)), peer)
                                    .await
                            }
                            Some("replaced") => {
                                gateway
                                    .answer(
                                        http::Request::from_parts(
                                            parts,
                                            Left {
                                                is_end_stream: true,
                                            },
                                        ),
                                        peer,
                                    )
                                    .await
                            }
                            _ => {
                                gateway
                                    .answer(http::Request::from_parts(parts, body), peer)
                                    .await
                            }
                        };

                        Ok::<_, std::convert::Infallible>(response)
                    }
                });

            drop(bead::testing::spawn(async move {
                let io = hyper_util::rt::TokioIo::new(socket);

                if is_http2 {
                    drop(
                        hyper::server::conn::http2::Builder::new(
                            hyper_util::rt::TokioExecutor::new(),
                        )
                        .serve_connection(io, service)
                        .await,
                    );
                } else {
                    drop(
                        hyper::server::conn::http1::Builder::new()
                            .serve_connection(io, service)
                            .await,
                    );
                }
            }));
        }
    }));

    port
}

// a POST over HTTP/1.1 to a mounted gateway, its fields and its body as given, its socket closed
// after it
fn mounted_octets(port: u16, &Post { path, fields, body }: &Post<'_>) -> Vec<u8> {
    let mut lines = vec![
        format!("POST {path} HTTP/1.1"),
        format!("host: {HOST}:{port}"),
    ];

    lines.extend(fields.iter().map(|field| (*field).to_owned()));
    lines.extend([
        "connection: close".to_owned(),
        String::new(),
        body.to_owned(),
    ]);
    lines.join("\r\n").into_bytes()
}

// a POST over HTTP/2 with no TLS to a mounted gateway: its body `chunks`, with no content-length,
// its reader named; its status and its body
// a POST over HTTP/2: its path, its media type, its reader, and its body's chunks
struct Http2Post<'a> {
    path: &'a str,
    media_type: &'a str,
    reader: &'a str,
    chunks: Vec<Bytes>,
}

async fn posted_over_http2(port: u16, given: &Http2Post<'_>) -> (u16, Vec<u8>) {
    let Http2Post {
        path,
        media_type,
        reader,
        ref chunks,
    } = *given;

    let socket = tokio::net::TcpStream::connect(address_of(port))
        .await
        .expect("a socket to the server");
    let (mut sender, connection) = hyper::client::conn::http2::handshake(
        hyper_util::rt::TokioExecutor::new(),
        hyper_util::rt::TokioIo::new(socket),
    )
    .await
    .expect("its handshake");

    drop(bead::testing::spawn(async move {
        drop(connection.await);
    }));

    let request = http::Request::builder()
        .method("POST")
        .uri(format!("http://{HOST}:{port}{path}"))
        .header("content-type", media_type)
        .header("x-reader", reader)
        .body(Handed(chunks.clone()))
        .expect("a request");
    let response = patience(PATIENCE, sender.send_request(request))
        .await
        .expect("answered in time")
        .expect("a response");
    let status = response.status().as_u16();
    let mut body = response.into_body();

    (status, drained(&mut body).await)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serves_a_route_whose_target_holds_a_hash_cut_at_it_as_hyper_hands_it_on() {
    // * hyper's `http::Uri` cuts a target at its `#`: the route of the cut path answers, its
    // variables bound from it, on its own listener and mounted
    let fixture = started().await;
    let mounted = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
    let port = mounted_on(mounted.gateway.clone(), false).await;

    for (at, where_) in [(fixture.port, "its own listener"), (port, "mounted")] {
        let answered = asked(at, (&["GET /v1/books/a#b HTTP/1.1"], "")).await;

        assert_eq!(
            (answered.head.status, text_of(&answered)),
            (200, "{\"name\":\"a\",\"title\":\"A tale\"}".to_owned()),
            "{where_}"
        );
    }

    fixture.dispose().await.expect("disposed");
    mounted.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reads_from_its_start_a_body_the_server_it_is_mounted_on_buffered() {
    let fixture = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
    let reported = reported_by(&fixture);
    let drawn = drawn_by(&fixture);
    let port = mounted_on(fixture.gateway.clone(), false).await;
    let mut parted = Vec::new();

    for (framing, fields, body) in [
        ("content-length", "content-length: 13", "{\"anInt32\":1}"),
        (
            "chunked",
            "transfer-encoding: chunked",
            "d\r\n{\"anInt32\":1}\r\n0\r\n\r\n",
        ),
    ] {
        let before = drawn.count.load(Ordering::SeqCst);
        let answered = exchanged(
            port,
            &mounted_octets(
                port,
                &Post {
                    path: "/api/Transcoding/echo",
                    fields: &[JSON, fields, "x-reader: put-back"],
                    body,
                },
            ),
        )
        .await;
        let made = drawn.count.load(Ordering::SeqCst) - before;

        // * a body put back whole with its exact length is read from its start, its call made
        if (answered.head.status, text_of(&answered).as_str(), made) != (200, "{\"anInt32\":1}", 1)
        {
            parted.push(format!(
                "{framing}: {} {}, {made} call(s)",
                answered.head.status,
                text_of(&answered)
            ));
        }
    }

    assert_eq!(parted, Vec::<String>::new());
    assert_eq!(*locked(&reported), Vec::<String>::new());

    fixture.dispose().await.expect("disposed");
}

// transcoding 10.1.10
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reads_a_body_that_came_empty_as_empty_whatever_read_it_before() {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.body_grace_period = Some(Duration::from_millis(100));
            options.maximum_exchanges_per_address = Some(1);
        },
        false,
    ))
    .await;
    let reported = reported_by(&fixture);
    let port = mounted_on(fixture.gateway.clone(), false).await;
    let untouched = exchanged(
        port,
        &mounted_octets(
            port,
            &Post {
                path: "/api/Transcoding/echo",
                fields: &[JSON, "content-length: 0"],
                body: "",
            },
        ),
    )
    .await;

    assert_eq!(
        (untouched.head.status, field(&untouched, "content-type")),
        (400, Some("application/problem+json"))
    );

    let mut parted = Vec::new();

    // * a `content-length: 0` body, read to its end, put back or replaced by an ended body, is read
    // as the empty body it came as
    for reader in ["taken", "put-back", "replaced"] {
        let marked = format!("x-reader: {reader}");
        let answered = exchanged(
            port,
            &mounted_octets(
                port,
                &Post {
                    path: "/api/Transcoding/echo",
                    fields: &[JSON, "content-length: 0", marked.as_str()],
                    body: "",
                },
            ),
        )
        .await;

        if (
            answered.head.status,
            field(&answered, "bead-refusal"),
            &answered.body,
        ) != (untouched.head.status, None, &untouched.body)
        {
            parted.push(format!(
                "{reader}, content-length: 0: {} {:?} {}",
                answered.head.status,
                field(&answered, "bead-refusal"),
                text_of(&answered)
            ));
        }
    }

    assert_eq!(parted, Vec::<String>::new());
    assert_eq!(*locked(&reported), Vec::<String>::new());

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_500_an_untouched_chunked_body_that_came_empty_over_http_1_1_as_one_read_before_it()
{
    // * over HTTP/1.1, an untouched chunked body that came empty shows hyper what one read to its
    // end before it shows: refused alike, failing closed, its call never made
    let fixture = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
    let reported = reported_by(&fixture);
    let drawn = drawn_by(&fixture);
    let port = mounted_on(fixture.gateway.clone(), false).await;
    let answered = exchanged(
        port,
        &mounted_octets(
            port,
            &Post {
                path: "/api/Transcoding/echo",
                fields: &[JSON, "transfer-encoding: chunked"],
                body: "0\r\n\r\n",
            },
        ),
    )
    .await;

    assert_eq!(answered.head.status, 500);
    assert_eq!(field(&answered, "bead-refusal"), None);
    assert_eq!(
        text_of(&answered),
        "{\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}"
    );
    assert_eq!(
        *locked(&reported),
        ["a body read before the gateway took its request"]
    );
    assert_eq!(drawn.count.load(Ordering::SeqCst), 0);

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reads_what_is_left_of_a_body_hyper_shows_unread_a_chunked_one_read_in_part_and_an_empty_one_handed_in_its_place()
 {
    let fixture = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
    let reported = reported_by(&fixture);
    let over_http1 = mounted_on(fixture.gateway.clone(), false).await;
    let over_http2 = mounted_on(fixture.gateway.clone(), true).await;

    // * over HTTP/1.1, a chunked body read in part and the same request handed on: read as what is
    // left, its call made with it
    let partial = exchanged(
        over_http1,
        &mounted_octets(
            over_http1,
            &Post {
                path: "/api/Transcoding/raw",
                fields: &[
                    "content-type: application/octet-stream",
                    "transfer-encoding: chunked",
                    "x-reader: partial",
                ],
                body: "2\r\nab\r\n2\r\ncd\r\n0\r\n\r\n",
            },
        ),
    )
    .await;

    assert_eq!(
        (partial.head.status, text_of(&partial)),
        (200, "cd".to_owned())
    );

    // over HTTP/2 with no content-length, a body read whole and an ended one handed in its place:
    // read as empty, a raw route called with an empty payload
    let emptied = posted_over_http2(
        over_http2,
        &Http2Post {
            path: "/api/Transcoding/raw",
            media_type: "application/octet-stream",
            reader: "emptied",
            chunks: vec![Bytes::from_static(b"ab"), Bytes::from_static(b"cd")],
        },
    )
    .await;

    assert_eq!(emptied, (200, Vec::new()));

    // and a JSON route, refused 400 as an empty body
    let json = posted_over_http2(
        over_http2,
        &Http2Post {
            path: "/api/Transcoding/echo",
            media_type: "application/json",
            reader: "emptied",
            chunks: vec![Bytes::from_static(b"{}")],
        },
    )
    .await;

    assert_eq!(json.0, 400);
    assert_eq!(*locked(&reported), Vec::<String>::new());

    fixture.dispose().await.expect("disposed");
}

// ── Its edges, its events and its pace ────────────────────────────────────────

// a socket to `port` that sent `octets`, read as the test reads it
async fn sent(port: u16, octets: &[u8]) -> tokio::net::TcpStream {
    use tokio::io::AsyncWriteExt as _;

    let mut socket = tokio::net::TcpStream::connect(address_of(port))
        .await
        .expect("a socket to the gateway");

    socket.write_all(octets).await.expect("its request written");
    socket
}

// what comes on `socket` until `text` is among it, as it comes, chunks and all
async fn read_until(socket: &mut tokio::net::TcpStream, text: &str) -> String {
    use tokio::io::AsyncReadExt as _;

    let mut read = Vec::new();
    let mut buffer = vec![0_u8; 16_384];

    patience(PATIENCE, async {
        while !String::from_utf8_lossy(&read).contains(text) {
            let count = socket.read(&mut buffer).await.expect("its bytes");

            assert_ne!(count, 0, "its socket ended before {text:?}");
            read.extend_from_slice(&buffer[..count]);
        }
    })
    .await
    .expect("read in time");

    String::from_utf8_lossy(&read).into_owned()
}

// how many bytes come on `socket` before it ends
async fn received_on(mut socket: tokio::net::TcpStream) -> usize {
    use tokio::io::AsyncReadExt as _;

    let mut buffer = vec![0_u8; 16_384];
    let mut received = 0_usize;

    patience(PATIENCE, async {
        while let Ok(count) = socket.read(&mut buffer).await
            && count > 0
        {
            received = received.saturating_add(count);
        }
    })
    .await
    .expect("ended in time");

    received
}

// a request of its line alone, its socket closed after it
fn line_octets(port: u16, line: &str) -> Vec<u8> {
    octets_of(
        port,
        &OwnCase {
            lines: &[line],
            status: 0,
            words: "",
            body: "",
            reason: None,
        },
    )
}

// a stream's request to `watch`, its socket closed after it
fn watch_octets(port: u16) -> Vec<u8> {
    octets_of(
        port,
        &OwnCase {
            lines: &[
                "POST /api/Transcoding/watch HTTP/1.1",
                JSON,
                "accept: text/event-stream",
            ],
            status: 0,
            words: "",
            body: "{}",
            reason: None,
        },
    )
}

// a route of the table, its notification given in its place
fn notifying(route: &bead::HttpRoute, notification: bead::HttpPayload) -> bead::HttpRoute {
    bead::route_of(bead::HttpRouteInit {
        procedure: route.procedure().clone(),
        request: route.request().clone(),
        result: route.result().clone(),
        notification: Some(notification),
        failures: route.failures().to_vec(),
        no_side_effects: route.no_side_effects(),
        routes: route.routes().to_vec(),
    })
    .expect("a route")
}

// the application's own answer or its gateway's, one body for both
enum Mounted {
    Own(Option<Bytes>),
    Gateway(HttpGatewayBody),
}

impl Body for Mounted {
    type Data = Bytes;
    type Error = Box<dyn std::error::Error + Send + Sync>;

    fn poll_frame(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        match self.get_mut() {
            Self::Own(bytes) => Poll::Ready(bytes.take().map(|bytes| Ok(Frame::data(bytes)))),
            Self::Gateway(body) => Pin::new(body).poll_frame(context),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_as_the_endpoint_an_application_maps_and_a_caller_of_no_address_as_local() {
    // * the Rust form: `answer` mounted by hyper's `service_fn` on each socket its application
    // accepts, which answers its own path first; a path no route matches is 404 `path-unknown`, as
    // the endpoint the C# side maps answers it, and a request handed on with no peer, as a test
    // host's, is local
    let fixture = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
    let drawn = drawn_by(&fixture);
    let listener = tokio::net::TcpListener::bind((HOST, 0))
        .await
        .expect("bound");
    let port = listener.local_addr().expect("its address").port();
    let gateway = fixture.gateway.clone();
    let application = bead::testing::spawn(async move {
        while let Ok((socket, peer)) = listener.accept().await {
            let gateway = gateway.clone();
            let service =
                hyper::service::service_fn(move |request: http::Request<hyper::body::Incoming>| {
                    let gateway = gateway.clone();

                    async move {
                        if request.uri().path() == "/own" {
                            return Ok::<_, core::convert::Infallible>(http::Response::new(
                                Mounted::Own(Some(Bytes::from_static(b"its own"))),
                            ));
                        }

                        let peer = (!request.headers().contains_key("x-handed")).then_some(peer);

                        Ok(gateway.answer(request, peer).await.map(Mounted::Gateway))
                    }
                });

            drop(bead::testing::spawn(async move {
                drop(
                    hyper::server::conn::http1::Builder::new()
                        .serve_connection(hyper_util::rt::TokioIo::new(socket), service)
                        .await,
                );
            }));
        }
    });
    let own = asked(port, (&["GET /own HTTP/1.1"], "")).await;
    let book = asked(port, (&["GET /v1/books/2 HTTP/1.1"], "")).await;
    let none = asked(port, (&["GET /nope HTTP/1.1"], "")).await;

    assert_eq!(text_of(&own), "its own");
    assert_eq!(
        (book.head.status, text_of(&book)),
        (200, "{\"name\":\"2\",\"title\":\"A tale\"}".to_owned())
    );
    assert_eq!(
        (none.head.status, field(&none, "bead-refusal")),
        (404, Some("path-unknown"))
    );

    // an exchange handed on with no peer, as a test host's: its caller is local
    let handed = asked(port, (&["GET /v1/books/2 HTTP/1.1", "x-handed: local"], "")).await;

    assert_eq!(handed.head.status, 200);
    assert_eq!(
        locked(&drawn.peers)
            .last()
            .map(|(address, _)| address.clone()),
        Some("local".to_owned())
    );

    application.abort();
    fixture.dispose().await.expect("disposed");
}

// transcoding 10.1, step 10; spec 15.12; RFC 9110 §10.1.1: hyper sends 100 as the body is first
// read, which the gateway mounted on it does once every gate before it passed
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sends_100_as_a_mounted_gateway_reads_the_body_only_once_its_head_is_judged() {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.maximum_body_bytes = Some(16);
        },
        false,
    ))
    .await;
    let listener = tokio::net::TcpListener::bind((HOST, 0))
        .await
        .expect("bound");
    let port = listener.local_addr().expect("its address").port();
    let gateway = fixture.gateway.clone();
    let application = bead::testing::spawn(async move {
        while let Ok((socket, peer)) = listener.accept().await {
            let gateway = gateway.clone();
            let service =
                hyper::service::service_fn(move |request: http::Request<hyper::body::Incoming>| {
                    let gateway = gateway.clone();

                    async move {
                        Ok::<_, core::convert::Infallible>(
                            gateway.answer(request, Some(peer)).await,
                        )
                    }
                });

            drop(bead::testing::spawn(async move {
                drop(
                    hyper::server::conn::http1::Builder::new()
                        .serve_connection(hyper_util::rt::TokioIo::new(socket), service)
                        .await,
                );
            }));
        }
    });
    let head_of = |length: usize| {
        format!(
            "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {HOST}:{port}\r\n{JSON}\r\nexpect: 100-continue\r\ncontent-length: {length}\r\nconnection: close\r\n\r\n"
        )
    };

    // a length past maximumBodyBytes: its 413 the first response, no 100 before it
    let large = exchanged(port, head_of(5_000).as_bytes()).await;

    assert_eq!(
        (large.head.status, field(&large, "bead-refusal")),
        (413, Some("too-large"))
    );

    // an admitted head: 100, then its body, then its answer
    let admitted = opened(port, head_of(2).as_bytes()).await;
    let interim = admitted.response(PATIENCE).await.expect("its 100");

    assert_eq!((interim.head.status, interim.body), (100, Vec::new()));
    admitted.pass();
    admitted.write(b"{}").await.expect("its body written");

    let answer = admitted.response(PATIENCE).await.expect("its answer");

    assert_eq!(
        (answer.head.status, text_of(&answer)),
        (200, "{}".to_owned())
    );

    application.abort();
    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_each_request_at_the_edges_of_its_gates() {
    let fixture = started().await;
    let port = fixture.port;

    // * a field of a control character: what HTTP refuses of its own, unmarked, its body empty
    let bell = asked(
        port,
        (&["GET /v1/books/2 HTTP/1.1", "x-other: a\u{7}b"], ""),
    )
    .await;

    assert_eq!(
        (
            bell.head.status,
            field(&bell, "bead-refusal"),
            text_of(&bell)
        ),
        (400, None, String::new())
    );

    // an absolute-form target: its path and query, its authority aside
    let line = format!("GET http://{HOST}:{port}/v1/books/2?revision=3 HTTP/1.1");
    let absolute = asked(port, (&[line.as_str()], "")).await;

    assert_eq!(
        (absolute.head.status, text_of(&absolute)),
        (
            200,
            "{\"name\":\"2\",\"title\":\"A tale\",\"pages\":\"3\"}".to_owned()
        )
    );

    // a range of application/* weighed below text/event-stream: a stream; a weight it cannot read
    // is 1
    for accept in [
        "application/*;q=0.5, text/event-stream",
        "text/event-stream;q=x;level, application/json",
        "text/event-stream;q=;q=0.0001;q=2, application/json",
    ] {
        let field = format!("accept: {accept}");
        let octets = octets_of(
            port,
            &OwnCase {
                lines: &["POST /api/Transcoding/watch HTTP/1.1", JSON, &field],
                status: 0,
                words: "",
                body: "{}",
                reason: None,
            },
        );
        let mut stream = sent(port, &octets).await;

        assert!(
            read_until(&mut stream, "data: {}\n\n")
                .await
                .contains("event: result\nid: 1\ndata: {}\n\n"),
            "{accept}"
        );
    }

    // a raw route's query of empty parameters alone binds nothing, a charset quoted and an
    // identity encoding are taken
    for lines in [
        &[
            "POST /api/Transcoding/raw?& HTTP/1.1",
            "content-type: application/octet-stream",
        ][..],
        &[
            "POST /api/Transcoding/raw HTTP/1.1",
            "content-type: application/octet-stream; charset=\"UTF-8\"",
            "content-encoding: identity",
        ][..],
    ] {
        let answered = asked(port, (lines, "hi")).await;

        assert_eq!(
            (answered.head.status, text_of(&answered)),
            (200, "hi".to_owned()),
            "{lines:?}"
        );
    }

    // a call that hangs and one beside it of the same address: each held, then each let go
    let hanging = opened(
        port,
        &octets_of(
            port,
            &OwnCase {
                lines: &["POST /api/Transcoding/hang HTTP/1.1", JSON],
                status: 0,
                words: "",
                body: "{}",
                reason: None,
            },
        ),
    )
    .await;

    until(|| fixture.counts.hanging.load(Ordering::SeqCst) == 1).await;

    let echoed = posted(
        port,
        &Post {
            path: "/api/Transcoding/echo",
            fields: &[],
            body: "{\"anInt32\":2}",
        },
    )
    .await;

    assert_eq!(text_of(&echoed), "{\"anInt32\":2}");
    hanging.destroy();
    until(|| fixture.counts.cancelled.load(Ordering::SeqCst) == 1).await;

    fixture.dispose().await.expect("disposed");
}

// a transport that answers each request a result of nothing, then a notification of each of its
// payloads, standing for a server
#[derive(Debug, Default)]
struct Notifying {
    payloads: Vec<Bytes>,
    memory: Mutex<Option<bead::MemoryTransportServer>>,
}

impl ServerListener for Notifying {
    fn on_message(&self, message: bead::TransportMessage, connection_handle: &ConnectionHandle) {
        let Some(memory) = locked(&self.memory).clone() else {
            return;
        };
        let bead::internal::Envelope::Request { header, .. } =
            bead::testing::scripted::envelope_of(&message.data, bead::RouterSide::Server)
        else {
            return;
        };
        let call_id = header.call_id;
        let result = bead::internal::Envelope::Result {
            header: bead::ResultHeader {
                call_id,
                total: None,
                credential: None,
            },
            payload: Bytes::new(),
        };
        let notifications =
            self.payloads
                .iter()
                .map(|payload| bead::internal::Envelope::Notification {
                    header: bead::NotificationHeader { call_id },
                    payload: payload.clone(),
                });

        for envelope in core::iter::once(result).chain(notifications) {
            let mut reply = bead::TransportMessage::default();

            reply.data = bead::internal::write_envelope(&envelope, 1024).expect("an envelope");
            drop(memory.send(reply, connection_handle));
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn writes_an_event_s_data_through_the_runtime_reader_its_records_checked() {
    // * `at`, a message, as a varint: no reader of Edges takes it (spec 17.9.5); `ints`, its field
    // 14, read
    let mut options = gateway_options().expect("the gateway's options");
    let memory = options.transport.clone();
    let edges = route_named("echoEdges").result().clone();

    options.routes = changed_routes(
        &options.routes,
        ("watch", &|route| notifying(route, edges.clone())),
    );
    memory.start().await.expect("started");

    let scripted = Arc::new(Notifying {
        payloads: vec![Bytes::from_static(&[0x70, 1]), Bytes::from_static(&[8, 0])],
        memory: Mutex::new(Some(memory.clone())),
    });

    memory.listen(Arc::<Notifying>::clone(&scripted));

    let gateway = bead::HttpGateway::new(&options).expect("a gateway");
    let reported = Arc::new(Mutex::new(Vec::<String>::new()));
    let reporting = Arc::clone(&reported);

    gateway.on_error(Arc::new(move |error| {
        locked(&reporting).push(error.to_string());
    }));

    let mut start = bead::HttpGatewayStartOptions::default();

    start.address = Some(HOST.to_owned());
    start.port = Some(0);

    let port = gateway.start(&start).await.expect("listening").port;
    let answered = exchanged(port, &watch_octets(port)).await;

    assert_eq!(answered.head.status, 200);
    assert_eq!(
        text_of(&answered),
        "event: result\nid: 1\ndata: {}\n\nid: 2\ndata: {\"ints\":[1]}\n\nevent: failure\nid: 3\ndata: {\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}\n\n"
    );
    assert_eq!(locked(&reported).len(), 1);
    until(|| memory.clients().is_empty()).await;

    gateway.dispose().await.expect("disposed");
    memory.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ends_a_stream_whose_notification_its_stock_library_refuses_with_502_as_its_last_event() {
    // * ticks' notification told it is an Edges: a Tick's remaining, field 1 a varint, where an
    // Edges' at is a message
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            let edges = route_named("echoEdges").result().clone();

            options.routes = changed_routes(
                &options.routes,
                ("ticks", &|route| notifying(route, edges.clone())),
            );
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let ticks = posted(
        fixture.port,
        &Post {
            path: "/api/Transcoding/ticks",
            fields: &["accept: text/event-stream"],
            body: "{\"from\":2}",
        },
    )
    .await;
    let begun = "event: result\nid: 1\ndata: {\"ticks\":2}\n\nevent: failure\nid: 2\ndata: {\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}\n\n";

    assert_eq!(ticks.head.status, 200);
    assert!(
        text_of(&ticks).starts_with(begun),
        "{}\nreported: {:?}",
        text_of(&ticks),
        locked(&reported)
    );
    assert_eq!(locked(&reported).len(), 1);

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn writes_a_comment_on_a_quiet_stream_each_heartbeat_on_its_clock_and_drops_one_past_maximum_unsent_bytes()
 {
    // * the Rust form: on its own listener, where the pace is its socket's
    let clock = Arc::new(Holding {
        platform: bead::testing::platform_clock().expect("the platform's clock"),
        held: Duration::from_secs(1),
        callbacks: Mutex::new(Vec::new()),
    });
    let shared: bead::SharedClock = Arc::<Holding>::clone(&clock);
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.clock = Some(shared);
            options.heartbeat = Some(Duration::from_secs(1));
        },
        true,
    ))
    .await;
    let mut stream = sent(fixture.port, &watch_octets(fixture.port)).await;

    read_until(&mut stream, "data: {}\n\n").await;

    // nothing written for a heartbeat: a comment, which no EventSource dispatches
    until(|| !locked(&clock.callbacks).is_empty()).await;
    clock.fire();
    assert!(
        read_until(&mut stream, ":\n\r\n")
            .await
            .ends_with(":\n\r\n")
    );
    drop(stream);
    fixture.dispose().await.expect("disposed");

    // a stream's write past what its response may hold unsent: dropped, its socket aborted,
    // nothing written
    let bounded = started_with((
        |options: &mut HttpGatewayOptions| {
            options.maximum_unsent_bytes = Some(1);
        },
        true,
    ))
    .await;
    let reported = reported_by(&bounded);

    assert_eq!(
        received_on(sent(bounded.port, &watch_octets(bounded.port)).await).await,
        0
    );
    until(|| !locked(&reported).is_empty()).await;
    assert_eq!(
        *locked(&reported),
        ["the response is dropped: maximumUnsentBytes 1 byte"]
    );

    bounded.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn counts_pending_bytes_with_the_write_at_the_maximum_unsent_bytes_edge() {
    // * the Rust form: on its own listener, where the pace is its socket's: what it holds, none
    // here, and the write it would add, the document's 2 bytes
    for bound in [1, 2] {
        let fixture = started_with((
            |options: &mut HttpGatewayOptions| {
                options.document = Some(Bytes::from_static(b"{}"));
                options.maximum_unsent_bytes = Some(bound);
            },
            true,
        ))
        .await;
        let reported = reported_by(&fixture);
        let octets = line_octets(fixture.port, "GET /openapi.json HTTP/1.1");
        let received = received_on(sent(fixture.port, &octets).await).await;

        if bound == 1 {
            assert_eq!(received, 0);
            until(|| !locked(&reported).is_empty()).await;
            assert_eq!(
                *locked(&reported),
                ["the response is dropped: maximumUnsentBytes 1 byte"]
            );
        } else {
            assert!(received > 0, "written");
            assert_eq!(*locked(&reported), Vec::<String>::new());
        }

        fixture.dispose().await.expect("disposed");
    }
}

// the receive buffer of a reader that reads nothing, so its socket holds little
const STALLED_RECEIVE_BYTES: u32 = 4_096;

// a socket to `port` whose reader holds little and reads nothing until the test reads it
async fn stalled_on(port: u16) -> tokio::net::TcpStream {
    let socket = tokio::net::TcpSocket::new_v4().expect("a socket");

    socket
        .set_recv_buffer_size(STALLED_RECEIVE_BYTES)
        .expect("its receive buffer");
    socket
        .connect(address_of(port))
        .await
        .expect("a socket to the server")
}

// how many bytes a loopback socket takes toward a stalled reader before it blocks: its send
// buffer and its reader's, which differ by platform
async fn held_by_loopback() -> usize {
    let listener = tokio::net::TcpListener::bind((HOST, 0))
        .await
        .expect("bound");
    let port = listener.local_addr().expect("its address").port();
    let reader = stalled_on(port).await;
    let (writer, _) = listener.accept().await.expect("accepted");
    let chunk = vec![0_u8; 65_536];
    let mut held = 0_usize;
    let mut blocked = 0_u32;

    while blocked < 3 {
        match writer.try_write(&chunk) {
            Ok(count) => {
                held = held.saturating_add(count);
                blocked = 0;
            }
            Err(error) => {
                assert_eq!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock,
                    "the loopback refused a write: {error}"
                );
                blocked = blocked.saturating_add(1);
                rest(Duration::from_millis(50)).await;
            }
        }
    }

    drop(reader);

    held
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn drops_a_stalled_reader_s_body_at_its_deadline_on_its_own_listener_and_ends_it_whole_mounted_over_http_1_1()
 {
    use tokio::io::AsyncWriteExt as _;

    // * a document past what the loopback holds, within what hyper's write queue takes beside it:
    // on its own listener the pace judges its socket, which its reader stalls past its deadline,
    // and drops it; mounted, every frame is polled at once, hyper's queue and its socket taking
    // it, and hyper arms no write deadline: its reader takes it whole once it reads
    let document = Bytes::from(vec![b' '; held_by_loopback().await + 131_072]);
    let paced = |options: &mut HttpGatewayOptions| {
        options.document = Some(document.clone());
        options.minimum_send_bytes_per_second = Some(100_000_000);
        options.send_grace_period = Some(Duration::from_millis(1));
    };
    let own = started_with((paced, true)).await;
    let reported = reported_by(&own);
    let mut stalled = stalled_on(own.port).await;

    stalled
        .write_all(&line_octets(own.port, "GET /openapi.json HTTP/1.1"))
        .await
        .expect("its request");
    until(|| !locked(&reported).is_empty()).await;
    assert_eq!(
        *locked(&reported),
        ["the response is dropped: minimumSendBytesPerSecond 100000000 after sendGracePeriod 1ms"]
    );
    assert!(received_on(stalled).await < document.len(), "its body cut");

    own.dispose().await.expect("disposed");

    let mounted = started_with((paced, false)).await;
    let reported = reported_by(&mounted);
    let port = mounted_on(mounted.gateway.clone(), false).await;
    let mut stalled = stalled_on(port).await;

    stalled
        .write_all(&line_octets(port, "GET /openapi.json HTTP/1.1"))
        .await
        .expect("its request");
    rest(Duration::from_millis(300)).await;

    let head = read_until(&mut stalled, "\r\n\r\n").await;
    let begun = head.find("\r\n\r\n").expect("its head") + 4;

    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    assert_eq!(
        head.len() - begun + received_on(stalled).await,
        document.len(),
        "its body whole"
    );
    assert_eq!(*locked(&reported), Vec::<String>::new());

    mounted.dispose().await.expect("disposed");
}

// a session over HTTP/2 to a gateway under the fixture's TLS, by ALPN, its connection driven apart
async fn http2_session(port: u16) -> h2::client::SendRequest<Bytes> {
    http2_session_of(port, (65_535, 65_535)).await
}

// a session whose streams' windows and its own are as given
async fn http2_session_of(port: u16, windows: (u32, u32)) -> h2::client::SendRequest<Bytes> {
    http2_session_watched(port, windows).await.0
}

// a session as `http2_session_of` gives, and what settles once its socket ends
async fn http2_session_watched(
    port: u16,
    (of_streams, own): (u32, u32),
) -> (
    h2::client::SendRequest<Bytes>,
    tokio::sync::oneshot::Receiver<()>,
) {
    let mut config = rustls::ClientConfig::clone(
        &bead::testing::tls::client_config().expect("the client's config"),
    );

    config.alpn_protocols = vec![b"h2".to_vec()];

    let socket = tokio::net::TcpStream::connect(address_of(port))
        .await
        .expect("a socket to the gateway");
    let secured = tokio_rustls::TlsConnector::from(Arc::new(config))
        .connect(
            rustls::pki_types::ServerName::try_from(HOST.to_owned()).expect("a name"),
            socket,
        )
        .await
        .expect("its handshake");
    let (session, connection) = h2::client::Builder::new()
        .initial_window_size(of_streams)
        .initial_connection_window_size(own)
        .handshake::<_, Bytes>(secured)
        .await
        .expect("its session");
    let (ending, ended) = tokio::sync::oneshot::channel();

    drop(bead::testing::spawn(async move {
        drop(connection.await);
        ending.send(()).ok();
    }));

    (session, ended)
}

// spec 15.12; RFC 9113 §8.1.1
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sends_no_100_over_http_2_to_a_request_whose_content_length_is_0_answers_it_once_its_stream_ends_and_makes_no_call_for_one_whose_octets_come()
 {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
            options.body_grace_period = Some(Duration::from_secs(5));
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let silence = Duration::from_millis(1_500);

    for body in [Bytes::new(), Bytes::from_static(b"hello")] {
        let session = http2_session(port).await;
        let request = http::Request::builder()
            .method("POST")
            .uri(format!("https://{HOST}:{port}/api/Transcoding/raw"))
            .header("content-type", "application/octet-stream")
            .header("content-length", "0")
            .header("expect", "100-continue")
            .body(())
            .expect("a request");
        let mut ready = session.ready().await.expect("a ready session");
        let (mut response, mut sending) = ready.send_request(request, false).expect("sent");
        let is_empty = body.is_empty();

        if is_empty {
            let heard = poll_fn(|cx| response.poll_informational(cx));
            assert!(
                patience(silence, heard).await.is_err(),
                "silence with the stream open"
            );
            assert_eq!(drawn.count.load(Ordering::SeqCst), 0);
        }

        sending.send_data(body, true).expect("the stream ends");
        let answered = patience(PATIENCE, response)
            .await
            .expect("the stream settles");

        if is_empty {
            let response = answered.expect("an answer");
            assert_eq!(response.status().as_u16(), 200);
            assert_eq!(http2_body_of(response.into_body()).await, Vec::<u8>::new());
        } else {
            assert_eq!(
                answered.expect_err("reset").reason(),
                Some(h2::Reason::PROTOCOL_ERROR)
            );
            rest(silence).await;
        }

        assert_eq!(drawn.count.load(Ordering::SeqCst), 1);
    }

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_the_stream_of_a_request_whose_content_length_names_one_number_twice() {
    // * h2 keeps every line of one number, and the gateway resets the stream (spec 15.12) before
    // its path is matched, nothing drawn; one line is a length
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let session = http2_session(port).await;
    let answer_of = |lengths: &'static [&'static str]| {
        let session = session.clone();

        async move {
            let mut request = http::Request::builder()
                .method("GET")
                .uri(format!("https://{HOST}:{port}/v1/books/2"))
                .body(())
                .expect("a request");

            for length in lengths {
                request.headers_mut().append(
                    http::header::CONTENT_LENGTH,
                    http::HeaderValue::from_static(length),
                );
            }

            let mut session = session.ready().await.expect("ready");
            let (response, _) = session.send_request(request, true).expect("sent");

            match patience(PATIENCE, response)
                .await
                .expect("answered in time")
            {
                Ok(response) => Ok(response.status().as_u16()),
                Err(error) => Err(error.reason()),
            }
        }
    };

    for lengths in [&["0", "0"][..], &["0", "00"][..]] {
        assert_eq!(
            answer_of(lengths).await,
            Err(Some(h2::Reason::PROTOCOL_ERROR)),
            "{lengths:?}"
        );
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "nothing drawn");
    assert_eq!(answer_of(&["0"]).await, Ok(200), "one line");

    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.1; RFC 9110 §8.6
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_the_stream_of_a_request_whose_content_length_passes_2_63_1() {
    // * 2⁶³ and 19 nines h2 hands on, and the gateway resets their stream (spec 15.12) before its
    // path is matched; 2⁶³ in 23 digits h2 resets itself; PROTOCOL_ERROR, nothing drawn
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let session = http2_session(port).await;
    let nineteen = core::iter::repeat_n('9', 19).collect::<String>();

    for length in [
        "9223372036854775808",
        nineteen.as_str(),
        "00009223372036854775808",
    ] {
        let request = http::Request::builder()
            .method("POST")
            .uri(format!("https://{HOST}:{port}/api/Transcoding/echo"))
            .header(http::header::CONTENT_TYPE, "application/json")
            .header(http::header::CONTENT_LENGTH, length)
            .body(())
            .expect("a request");
        let mut ready = session.clone().ready().await.expect("ready");
        // ! its stream left open behind its head: h2 resets a length it counts for no content
        let (response, _sending) = ready.send_request(request, false).expect("sent");
        let answer = match patience(PATIENCE, response)
            .await
            .expect("answered in time")
        {
            Ok(response) => Ok(response.status().as_u16()),
            Err(error) => Err(error.reason()),
        };

        assert_eq!(answer, Err(Some(h2::Reason::PROTOCOL_ERROR)), "{length}");
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "nothing drawn");
    fixture.dispose().await.expect("disposed");
}

// an HTTP/2 frame's type, its flags and its stream (RFC 9113 §4.1)
struct FrameHead {
    kind: u8,
    flags: u8,
    stream: u32,
}

// an HTTP/2 frame: its head, then its payload
fn framed(head: &FrameHead, payload: &[u8]) -> Vec<u8> {
    let length = u32::try_from(payload.len())
        .expect("a short frame")
        .to_be_bytes();
    let mut frame = vec![length[1], length[2], length[3], head.kind, head.flags];

    frame.extend_from_slice(&head.stream.to_be_bytes());
    frame.extend_from_slice(payload);
    frame
}

// how the gateway on `port`, under the fixture's TLS, ends a GET over HTTP/2 of the fields given,
// each written as it is, where h2's client refuses to send a connection-specific one: the code its
// stream was reset with, or none when it answered. Its `:authority` is its own, `{HOST}:{port}`,
// unless `fields` carries one, which takes its place among the pseudo-fields, before every other
// field
async fn reset_over_http_2_of(port: u16, fields: &[(&str, &str)]) -> Option<u32> {
    let own = format!("{HOST}:{port}");
    let authority = fields
        .iter()
        .find(|(name, _)| *name == ":authority")
        .map_or(own.as_str(), |(_, value)| value);
    let mut written = vec![(":authority", authority)];

    written.extend(fields.iter().filter(|(name, _)| *name != ":authority"));
    reset_over_http_2_written(port, &written).await
}

// as `reset_over_http_2_of`, with no `:authority` but one `fields` carries
async fn reset_over_http_2_without_authority_of(port: u16, fields: &[(&str, &str)]) -> Option<u32> {
    reset_over_http_2_written(port, fields).await
}

// how the gateway on `port` ends a GET over HTTP/2 of `:method`, `:scheme` and `:path`, each but one
// the fields given name, then those fields, in their order, a pseudo-field among them first (RFC 9113 §8.3)
async fn reset_over_http_2_written(port: u16, fields: &[(&str, &str)]) -> Option<u32> {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let mut config = rustls::ClientConfig::clone(
        &bead::testing::tls::client_config().expect("the client's config"),
    );

    config.alpn_protocols = vec![b"h2".to_vec()];

    let socket = tokio::net::TcpStream::connect(address_of(port))
        .await
        .expect("a socket to the gateway");
    let mut secured = tokio_rustls::TlsConnector::from(Arc::new(config))
        .connect(
            rustls::pki_types::ServerName::try_from(HOST.to_owned()).expect("a name"),
            socket,
        )
        .await
        .expect("its handshake");
    let mut block = Vec::new();

    // each field a literal never indexed nor Huffman-coded (RFC 7541 §6.2.2), shorter than 127
    // octets
    for (name, value) in [
        (":method", "GET"),
        (":scheme", "https"),
        (":path", "/v1/books/2"),
    ]
    .iter()
    .filter(|(name, _)| !fields.iter().any(|(given, _)| given == name))
    .chain(fields)
    {
        block.push(0x10);
        block.push(u8::try_from(name.len()).expect("a short name"));
        block.extend_from_slice(name.as_bytes());
        block.push(u8::try_from(value.len()).expect("a short value"));
        block.extend_from_slice(value.as_bytes());
    }

    // its preface, its SETTINGS, then its HEADERS, END_STREAM and END_HEADERS (RFC 9113 §3.4)
    let mut sent = b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n".to_vec();

    sent.extend(framed(
        &FrameHead {
            kind: 0x4,
            flags: 0,
            stream: 0,
        },
        &[],
    ));
    sent.extend(framed(
        &FrameHead {
            kind: 0x1,
            flags: 0x5,
            stream: 1,
        },
        &block,
    ));
    secured.write_all(&sent).await.expect("its request written");

    patience(PATIENCE, async {
        let mut read = Vec::new();
        let mut buffer = [0_u8; 4_096];

        loop {
            while let Some(head) = read.get(..9) {
                let length = u32::from_be_bytes([0, head[0], head[1], head[2]]);
                let end = usize::try_from(length).expect("a length").saturating_add(9);
                let (kind, flags) = (head[3], head[4]);
                let Some(payload) = read.get(9..end).map(<[u8]>::to_vec) else {
                    break;
                };

                read.drain(..end);

                match (kind, flags) {
                    (0x4, 0) => secured
                        .write_all(&framed(
                            &FrameHead {
                                kind: 0x4,
                                flags: 0x1,
                                stream: 0,
                            },
                            &[],
                        ))
                        .await
                        .expect("its SETTINGS acknowledged"),
                    (0x3, _) => {
                        return Some(u32::from_be_bytes(payload[..4].try_into().expect("a code")));
                    }
                    (0x1 | 0x7, _) => return None,
                    _ => {}
                }
            }

            let count = secured.read(&mut buffer).await.expect("its frames");

            if count == 0 {
                return None;
            }

            read.extend_from_slice(&buffer[..count]);
        }
    })
    .await
    .expect("ended in time")
}

// spec 15.12
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_the_stream_of_a_request_carrying_a_connection_specific_field_a_transfer_encoding_with_a_content_length_beside_it_or_none_a_keep_alive_a_proxy_connection_or_an_upgrade()
 {
    // * h2 resets each before the gateway reads the request (RFC 9113 §8.2.2), nothing drawn
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);

    for carried in [
        &[("transfer-encoding", "chunked")][..],
        &[("transfer-encoding", "chunked"), ("content-length", "0")],
        &[("transfer-encoding", "identity")],
        &[("keep-alive", "timeout=5")],
        &[("proxy-connection", "keep-alive")],
        &[("upgrade", "websocket")],
    ] {
        assert_eq!(
            reset_over_http_2_of(port, carried).await,
            Some(u32::from(h2::Reason::PROTOCOL_ERROR)),
            "{carried:?}"
        );
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "nothing drawn");
    // none of them, a route served
    assert_eq!(reset_over_http_2_of(port, &[]).await, None, "none");

    fixture.dispose().await.expect("disposed");
}

// spec 15.12
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_the_stream_of_a_request_carrying_a_connection_or_a_te_other_than_trailers_in_lower_case_and_serves_one_whose_te_is_trailers()
 {
    // * h2 resets each before the gateway reads the request (RFC 9113 §8.2.2), comparing a `te`
    // byte for byte, nothing drawn
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);

    for carried in [
        ("connection", "keep-alive"),
        ("connection", "close"),
        ("te", "gzip"),
        ("te", "trailers, gzip"),
        ("te", "Trailers"),
    ] {
        assert_eq!(
            reset_over_http_2_of(port, &[carried]).await,
            Some(u32::from(h2::Reason::PROTOCOL_ERROR)),
            "{carried:?}"
        );
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "nothing drawn");
    // a te of trailers, a route served
    assert_eq!(
        reset_over_http_2_of(port, &[("te", "trailers")]).await,
        None,
        "trailers"
    );

    fixture.dispose().await.expect("disposed");
}

// what comes on `socket` until it ends, its octets as text
async fn text_on(mut socket: tokio::net::TcpStream) -> String {
    use tokio::io::AsyncReadExt as _;

    let mut read = Vec::new();

    patience(PATIENCE, socket.read_to_end(&mut read))
        .await
        .expect("ended in time")
        .expect("its bytes");
    String::from_utf8_lossy(&read).into_owned()
}

// spec 15.12: hyper drops a Content-Length beside a Transfer-Encoding in either order, reads the
// body by its Transfer-Encoding alone, and closes the connection once answered
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serves_over_http_1_1_a_route_whose_request_carries_a_content_length_beside_a_transfer_encoding_by_its_transfer_encoding_alone_its_connection_closed_as_hyper_hands_it_on()
 {
    let fixture = started().await;
    let port = fixture.port;

    // * a GET behind the chunked body, which the Content-Length covers and the Transfer-Encoding
    // leaves to be read as the next request (RFC 9112 §11.2)
    let body =
        format!("2\r\n{{}}\r\n0\r\n\r\nGET /v1/books/2 HTTP/1.1\r\nhost: {HOST}:{port}\r\n\r\n");
    let length = format!("content-length: {}", body.len());

    for framing in [
        format!("transfer-encoding: chunked\r\n{length}"),
        format!("{length}\r\ntransfer-encoding: chunked"),
    ] {
        let octets = format!(
            "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {HOST}:{port}\r\ncontent-type: application/json\r\n{framing}\r\n\r\n{body}"
        );
        let came = text_on(sent(port, octets.as_bytes()).await).await;

        // its body echoed, one answer, its socket closed behind it
        assert!(came.starts_with("HTTP/1.1 200 "), "{came}");
        assert!(came.contains("{}"), "{came}");
        assert_eq!(came.matches("HTTP/1.1 ").count(), 1, "one answer: {came}");
    }

    fixture.dispose().await.expect("disposed");
}

// spec 15.12: a target that holds a `#`, and a Content-Length beside a Transfer-Encoding, which
// hyper hands on cut or dropped, come to no refusal of HTTP's own before an unmet `Expect`; each is
// answered its 417, as on the sides whose HTTP refuses them first
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_417_at_a_gateway_to_an_unmet_expect_beside_a_target_that_holds_a_hash_or_a_content_length_beside_a_transfer_encoding_as_hyper_hands_them_on()
 {
    let fixture = started().await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let hashed =
        format!("GET /v1/books/2#x HTTP/1.1\r\nhost: {HOST}:{port}\r\nexpect: foo\r\n\r\n");
    // its chunked body, which the Content-Length covers too
    let body = "2\r\n{}\r\n0\r\n\r\n";
    let framed = format!(
        "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {HOST}:{port}\r\n{JSON}\r\nexpect: foo\r\ncontent-length: {}\r\ntransfer-encoding: chunked\r\n\r\n{body}",
        body.len()
    );

    for (octets, what) in [(hashed, "a # in its target"), (framed, "both framings")] {
        assert_expectation_failed(&exchanged(port, octets.as_bytes()).await, what);
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "no route served");
    fixture.dispose().await.expect("disposed");
}

// what the gateway answers an echo of the version and the fields given, its host and its
// Transfer-Encoding, on a socket it asks kept alive, a GET pipelined behind its chunked body:
// everything that came, to the socket's close
async fn pipelined_on(port: u16, (version, fields): (&str, &str)) -> String {
    let octets = format!(
        "POST /api/Transcoding/echo {version}\r\n{fields}\r\ncontent-type: application/json\r\nconnection: keep-alive\r\n\r\n2\r\n{{}}\r\n0\r\n\r\nGET /v1/books/2 HTTP/1.1\r\nhost: {HOST}:{port}\r\n\r\n"
    );

    text_on(sent(port, octets.as_bytes()).await).await
}

// spec 15.12; transcoding 10.1: hyper refuses an HTTP/1.0 request carrying a Transfer-Encoding
// 400, unmarked, and closes its connection before the gateway reads it (`proto/h1/role.rs`,
// 280-283)
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_400_unmarked_an_http_1_0_request_carrying_a_transfer_encoding_under_keep_alive_before_its_host_is_judged_and_closes_its_connection_before_a_request_pipelined_behind_it_is_read()
 {
    let fixture = started().await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);

    for authority in [format!("{HOST}:{port}"), "elsewhere.test".to_owned()] {
        let came = pipelined_on(
            port,
            (
                "HTTP/1.0",
                &format!("host: {authority}\r\ntransfer-encoding: chunked"),
            ),
        )
        .await;

        // one answer, unmarked, its socket closed behind it
        assert!(came.starts_with("HTTP/1.1 400 "), "{came}");
        assert_eq!(came.matches("HTTP/1.1 ").count(), 1, "one answer: {came}");
        assert!(
            !came.to_ascii_lowercase().contains("bead-refusal"),
            "{came}"
        );
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "no route served");
    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.1: hyper hands each on, the body read by its final chunked, which the
// gateway refuses but `chunked,` and `chunked ,  `, which hyper refuses itself
// (`headers.rs:159`, `is_chunked_`)
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_400_unmarked_a_request_whose_transfer_encoding_lists_anything_after_its_first_chunked_in_one_line_or_two_an_empty_element_among_it_before_its_host_is_judged_and_closes_its_connection_before_a_request_pipelined_behind_it_is_read()
 {
    let fixture = started().await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let own = format!("{HOST}:{port}");

    for (authority, codings) in [
        (own.as_str(), "transfer-encoding: chunked, chunked"),
        (
            own.as_str(),
            "transfer-encoding: chunked\r\ntransfer-encoding: chunked",
        ),
        (own.as_str(), "transfer-encoding: Chunked, CHUNKED"),
        (own.as_str(), "transfer-encoding: chunked, gzip, chunked"),
        (own.as_str(), "transfer-encoding: chunked,"),
        ("elsewhere.test", "transfer-encoding: chunked, chunked"),
        ("elsewhere.test", "transfer-encoding: chunked ,  "),
    ] {
        let came = pipelined_on(
            port,
            ("HTTP/1.1", &format!("host: {authority}\r\n{codings}")),
        )
        .await;

        // one answer, unmarked, its socket closed behind it
        assert!(came.starts_with("HTTP/1.1 400 "), "{codings}: {came}");
        assert_eq!(came.matches("HTTP/1.1 ").count(), 1, "one answer: {came}");
        assert!(
            !came.to_ascii_lowercase().contains("bead-refusal"),
            "{came}"
        );
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "no route served");
    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.1: hyper hands each on, the body read by its final chunked, a
// Content-Length after it dropped (`proto/h1/role.rs`, 285-287, 297-299), which the gateway refuses
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_400_unmarked_a_request_whose_transfer_encoding_lists_a_coding_before_its_chunked_in_one_line_or_two_before_its_host_is_judged_and_closes_its_connection_before_a_request_pipelined_behind_it_is_read()
 {
    let fixture = started().await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let own = format!("{HOST}:{port}");

    for (authority, codings) in [
        (own.as_str(), "transfer-encoding: gzip, chunked"),
        (own.as_str(), "transfer-encoding: x-unknown, chunked"),
        (
            own.as_str(),
            "transfer-encoding: gzip\r\ntransfer-encoding: chunked",
        ),
        (
            own.as_str(),
            "transfer-encoding: gzip, chunked\r\ncontent-length: 5",
        ),
        ("elsewhere.test", "transfer-encoding: gzip, chunked"),
    ] {
        let came = pipelined_on(
            port,
            ("HTTP/1.1", &format!("host: {authority}\r\n{codings}")),
        )
        .await;
        let lowered = came.to_ascii_lowercase();

        // one answer, unmarked, with none of the fields every response on the path carries, its
        // socket closed behind it
        assert!(came.starts_with("HTTP/1.1 400 "), "{codings}: {came}");
        assert_eq!(came.matches("HTTP/1.1 ").count(), 1, "one answer: {came}");
        assert!(!lowered.contains("bead-refusal"), "{came}");
        assert!(!lowered.contains("cache-control"), "{came}");
        assert!(!lowered.contains("vary"), "{came}");
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "no route served");
    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.1: hyper refuses a final coding other than chunked itself, 400, and
// closes the connection before the gateway reads the request (`proto/h1/role.rs:355`)
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_400_unmarked_a_transfer_encoding_whose_final_coding_is_not_chunked_gzip_or_identity_and_closes_its_connection_before_a_request_pipelined_behind_it_is_read()
 {
    let fixture = started().await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let own = format!("{HOST}:{port}");

    for coding in ["gzip", "identity"] {
        let came = pipelined_on(
            port,
            (
                "HTTP/1.1",
                &format!("host: {own}\r\ntransfer-encoding: {coding}"),
            ),
        )
        .await;
        let lowered = came.to_ascii_lowercase();

        // one answer, unmarked, which closes its connection, its socket closed behind it
        assert!(came.starts_with("HTTP/1.1 400 "), "{coding}: {came}");
        assert_eq!(came.matches("HTTP/1.1 ").count(), 1, "one answer: {came}");
        assert!(lowered.contains("\r\nconnection: close\r\n"), "{came}");
        assert!(!lowered.contains("bead-refusal"), "{came}");
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "no route served");
    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.1, 10.2; RFC 9112 §9.6
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serves_no_request_pipelined_behind_an_answer_that_closes_its_connection_whatever_closes_it_and_closes_that_connection()
 {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.maximum_body_bytes = Some(16);
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let own = format!("{HOST}:{port}");
    let echo = format!(
        "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {own}\r\ncontent-type: application/json\r\n"
    );
    let body = r#"{"aString":"0123"}"#;

    for (first, status) in [
        // a refusal of a request that declares a body, whatever of it came, its connection closed
        // in stages
        (
            "POST /api/Transcoding/echo HTTP/1.1\r\nhost: elsewhere.test\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}".to_owned(),
            403,
        ),
        // a body declared past maximum_body_bytes, then one past it as it comes
        (
            format!("{echo}content-length: {}\r\n\r\n{body}", body.len()),
            413,
        ),
        (
            format!("{echo}transfer-encoding: chunked\r\n\r\n12\r\n{body}\r\n0\r\n\r\n"),
            413,
        ),
    ] {
        let octets = format!("{first}GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n");
        let came = text_on(sent(port, octets.as_bytes()).await).await;

        // one answer, which closes its connection
        assert!(came.starts_with(&format!("HTTP/1.1 {status} ")), "{came}");
        assert_eq!(came.matches("HTTP/1.1 ").count(), 1, "one answer: {came}");
        assert!(
            came.to_ascii_lowercase().contains("\r\nconnection: close\r\n"),
            "{came}"
        );
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "no route served");
    fixture.dispose().await.expect("disposed");
}

// RFC 9112 §9.3
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serves_a_request_pipelined_behind_an_answer_that_keeps_its_connection_in_its_turn() {
    let fixture = started().await;
    let port = fixture.port;
    let asked = format!("GET /v1/books/2 HTTP/1.1\r\nhost: {HOST}:{port}\r\n\r\n");
    let mut socket = sent(port, format!("{asked}{asked}").as_bytes()).await;
    let mut came = read_until(&mut socket, "A tale").await;

    if came.matches("A tale").count() < 2 {
        came.push_str(&read_until(&mut socket, "A tale").await);
    }

    // the book, twice, each kept alive
    assert!(came.starts_with("HTTP/1.1 200 "), "{came}");
    assert_eq!(came.matches("HTTP/1.1 200 ").count(), 2, "{came}");
    assert!(
        !came.to_ascii_lowercase().contains("connection: close"),
        "{came}"
    );

    fixture.dispose().await.expect("disposed");
}

// what a request written raw on `port` is answered, read to its socket's close: its status, and
// its mark
async fn closed_answer_of(port: u16, request: &str) -> (String, Option<String>) {
    use tokio::io::AsyncReadExt as _;

    let mut socket = sent(port, request.as_bytes()).await;
    let mut came = Vec::new();

    patience(PATIENCE, socket.read_to_end(&mut came))
        .await
        .expect("its socket closed")
        .expect("its answer");

    let came = String::from_utf8_lossy(&came).into_owned();
    let refusal = came
        .split("\r\n")
        .find_map(|line| line.strip_prefix("bead-refusal: "))
        .map(str::to_owned);

    (came.get(9..12).unwrap_or_default().to_owned(), refusal)
}

// spec 15.12; transcoding 10.1; RFC 9112 §3.2; RFC 3986 §3.2.2
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_400_unmarked_a_host_whose_brackets_hold_no_ipv6_address_and_closes_its_connection_whatever_its_hosts()
 {
    let book_of = |authority: &str, fields: &str| {
        format!("GET /v1/books/2 HTTP/1.1\r\nhost: {authority}\r\n{fields}\r\n")
    };

    for hosts in ["*", "api.example"] {
        let fixture = started_with((
            move |options: &mut HttpGatewayOptions| {
                options.hosts = Some(vec![hosts.to_owned()]);
            },
            true,
        ))
        .await;

        for authority in [
            "[abcd]",
            "[1234]",
            "[:::::]",
            "[::1::2]",
            "[12345::1]",
            "[::1.2.3]",
            "[::1.2.3.04]",
            "[ffff]:0",
        ] {
            assert_eq!(
                closed_answer_of(fixture.port, &book_of(authority, "")).await,
                ("400".to_owned(), None),
                "{hosts} {authority}"
            );
        }

        // brackets that hold one are a host
        assert_eq!(
            closed_answer_of(
                fixture.port,
                &book_of("[::1.2.3.4]", "connection: close\r\n")
            )
            .await,
            ("200".to_owned(), None),
            "{hosts}"
        );
        fixture.dispose().await.expect("disposed");
    }
}

// RFC 9112 §3.2; spec 15.12; transcoding 10.1
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serves_at_a_gateway_no_request_whose_target_is_in_none_of_http_s_four_forms() {
    let fixture = started().await;
    let port = fixture.port;
    let line_of =
        |line: &str| format!("{line} HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n");

    for target in [
        "http:localhost/",
        "localhost/",
        "?x",
        "localhost:80",
        "x:y",
        "mailto:a@b",
        "a",
    ] {
        assert_eq!(
            closed_answer_of(port, &line_of(&format!("GET {target}"))).await,
            ("400".to_owned(), None),
            "{target}"
        );
    }

    assert_eq!(
        closed_answer_of(port, &line_of("GET http://localhost/v1/books/2")).await,
        ("200".to_owned(), None),
        "absolute-form"
    );

    // asterisk-form, and authority-form under CONNECT alone, are forms HTTP has
    for line in ["GET *", "CONNECT localhost:80"] {
        assert_eq!(
            closed_answer_of(port, &line_of(line)).await.0,
            "404",
            "{line}"
        );
    }

    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.1; RFC 9110 §8.6
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_400_unmarked_a_content_length_past_2_63_1_before_its_host_is_judged_and_closes_its_connection()
 {
    let fixture = started().await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let nineteen = core::iter::repeat_n('9', 19).collect::<String>();
    let twenty_three = core::iter::repeat_n('9', 23).collect::<String>();
    // a route, from a host it does not take
    let asked = |length: &str, close: bool| {
        let close = if close { "connection: close\r\n" } else { "" };

        format!(
            "POST /api/Transcoding/echo HTTP/1.1\r\nhost: elsewhere.test\r\n{JSON}\r\n{close}content-length: {length}\r\n\r\n"
        )
    };

    // 2⁶³ − 1 is a length: its host is judged
    assert_eq!(
        closed_answer_of(port, &asked("9223372036854775807", true)).await,
        ("403".to_owned(), Some("host-refused".to_owned())),
        "2⁶³ − 1"
    );

    // 2⁶³ in 19 digits and in 23 and 19 nines, which hyper hands on, then 2⁶⁴ and 23 nines, which
    // it answers 400 itself, each read to its socket's close; hyper answers 2⁶⁴ − 2 and 2⁶⁴ − 1 431
    // itself, the next test's
    for length in [
        "9223372036854775808",
        "00009223372036854775808",
        nineteen.as_str(),
        "18446744073709551616",
        twenty_three.as_str(),
    ] {
        assert_eq!(
            closed_answer_of(port, &asked(length, false)).await,
            ("400".to_owned(), None),
            "{length}"
        );
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "no route served");
    fixture.dispose().await.expect("disposed");
}

// RFC 9112 §11.2; docs/support.md
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_431_unmarked_a_content_length_of_2_64_2_or_2_64_1_by_its_number_as_hyper_does_and_closes_its_connection()
 {
    let fixture = started().await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);

    // * hyper counts to 2⁶⁴ − 3 and answers the two values past it 431, by their number, before
    // the gateway reads the request: 2⁶⁴ − 2, 2⁶⁴ − 1, 2⁶⁴ − 2 led by a zero, and 2⁶⁴ − 2 before
    // a Transfer-Encoding
    for fields in [
        "content-length: 18446744073709551614\r\n",
        "content-length: 18446744073709551615\r\n",
        "content-length: 018446744073709551614\r\n",
        "content-length: 18446744073709551614\r\ntransfer-encoding: chunked\r\n",
    ] {
        assert_eq!(
            closed_answer_of(
                port,
                &format!(
                    "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {HOST}:{port}\r\n{JSON}\r\n{fields}\r\n"
                ),
            )
            .await,
            ("431".to_owned(), None),
            "{fields:?}"
        );
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "no route served");
    fixture.dispose().await.expect("disposed");
}

// what a server that stops reading takes at most of what one socket pipelines: its platform's
// buffers and the loopback's are far below it
const MOST_TAKEN: usize = 64 * 1024 * 1024;

// the octets `socket` takes of `batch`, written again and again until a write waits a second or
// fails, or MOST_TAKEN went
async fn taken(socket: &mut tokio::net::TcpStream, batch: &[u8]) -> usize {
    use tokio::io::AsyncWriteExt as _;

    let mut taken = 0;

    while taken < MOST_TAKEN {
        match patience(Duration::from_secs(1), socket.write_all(batch)).await {
            Ok(Ok(())) => taken = taken.saturating_add(batch.len()),
            _ => break,
        }
    }

    taken
}

// whether `socket` is neither ended nor reset a second on, whatever comes on it
async fn is_kept(socket: &mut tokio::net::TcpStream) -> bool {
    use tokio::io::AsyncReadExt as _;

    let mut buffer = vec![0_u8; 16_384];

    patience(Duration::from_secs(1), async {
        loop {
            if matches!(socket.read(&mut buffer).await, Ok(0) | Err(_)) {
                return false;
            }
        }
    })
    .await
    .unwrap_or(true)
}

// the requests pipelined behind a call held, past one read of any platform's
const PIPELINED: usize = 6_000;

// spec 15.12; transcoding 10.2; RFC 9112 §9.3
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stops_reading_requests_pipelined_behind_a_stream_and_keeps_its_socket() {
    let fixture = started().await;
    let port = fixture.port;
    let own = format!("{HOST}:{port}");
    // * a stream that never ends, then requests pipelined behind it, a thousand a write
    let mut socket = sent(
        port,
        format!("GET /v1/watch HTTP/1.1\r\nhost: {own}\r\naccept: text/event-stream\r\n\r\n")
            .as_bytes(),
    )
    .await;
    let batch = core::iter::repeat_n(
        format!("GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n"),
        1_000,
    )
    .collect::<String>();
    let octets = taken(&mut socket, batch.as_bytes()).await;

    // what it took bounded, its socket neither ended nor reset, and the gateway still serves
    assert!(octets < MOST_TAKEN, "{octets} octets taken");
    assert!(is_kept(&mut socket).await, "its socket kept");
    assert_eq!(
        exchanged(
            port,
            format!("GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\nconnection: close\r\n\r\n")
                .as_bytes()
        )
        .await
        .head
        .status,
        200,
        "the gateway serves"
    );

    drop(socket);
    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.2; RFC 9112 §9.3
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_every_request_pipelined_behind_a_call_in_its_turn_once_its_timeout_ends_it_and_keeps_its_socket()
 {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| options.timeout = Some(Duration::from_millis(500)),
        true,
    ))
    .await;
    let port = fixture.port;
    let own = format!("{HOST}:{port}");
    let book = |fields: &str| format!("GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n{fields}\r\n");
    let call = opened(
        port,
        format!(
            "POST /api/Transcoding/hang HTTP/1.1\r\nhost: {own}\r\n{JSON}\r\ncontent-length: 2\r\n\r\n{{}}"
        )
        .as_bytes(),
    )
    .await;

    // * a call held until its timeout, then requests pipelined behind it in one write, written by a
    // task of their own while the test reads
    until(|| fixture.counts.hanging.load(Ordering::SeqCst) == 1).await;
    call.write_behind(
        core::iter::repeat_n(book(""), PIPELINED)
            .collect::<String>()
            .into_bytes(),
    );

    let mut statuses = Vec::with_capacity(PIPELINED.saturating_add(1));

    for _ in 0..=PIPELINED {
        statuses.push(
            call.response(PATIENCE)
                .await
                .expect("its answer")
                .head
                .status,
        );
        call.pass();
    }

    // the call's 504 once its timeout ends it, then each request's 200 in its turn
    let wrong: Vec<(usize, u16)> = statuses
        .iter()
        .enumerate()
        .filter(|(index, status)| **status != if *index == 0 { 504 } else { 200 })
        .map(|(index, status)| (index, *status))
        .take(8)
        .collect();

    assert_eq!(wrong, [], "answered out of turn");

    // * one more on the same socket, answered: the socket kept
    call.write_behind(book("connection: close\r\n").into_bytes());
    assert_eq!(
        call.response(PATIENCE)
            .await
            .expect("its answer")
            .head
            .status,
        200
    );

    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 8.6
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn frees_the_place_of_a_stream_within_two_heartbeats_once_its_client_leaves_with_a_request_pipelined_behind_it()
 {
    const HEARTBEAT: Duration = Duration::from_millis(250);

    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.maximum_connections_per_address = Some(1);
            options.heartbeat = Some(HEARTBEAT);
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let own = format!("{HOST}:{port}");
    let watch = |fields: &str| {
        format!(
            "GET /v1/watch HTTP/1.1\r\nhost: {own}\r\naccept: text/event-stream\r\n{fields}\r\n"
        )
    };
    // * a stream, then a request pipelined behind it in the same write
    let mut socket = sent(
        port,
        format!(
            "{}GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n",
            watch("")
        )
        .as_bytes(),
    )
    .await;

    read_until(&mut socket, "\r\n\r\n").await;

    // * its client leaves: the gateway, which reads its socket no further, learns it by a write
    // that fails, a heartbeat's
    drop(socket);

    let left = bead::testing::Instant::now();
    let most = HEARTBEAT
        .saturating_mul(2)
        .saturating_add(Duration::from_secs(1));

    loop {
        let second = opened(port, watch("connection: close\r\n").as_bytes()).await;
        let status = second.head(PATIENCE).await.expect("its head").status;

        if status == 200 {
            break;
        }

        assert_eq!(status, 503, "a second stream of its address refused busy");
        assert!(left.elapsed() <= most, "its place held past {most:?}");
        drop(second);
        rest(Duration::from_millis(25)).await;
    }

    // a second stream of its address taken within two heartbeats and a second
    assert!(
        left.elapsed() <= most,
        "taken {:?} after its client left",
        left.elapsed()
    );
    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.2; RFC 9112 §9.5
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn keeps_its_connection_behind_a_refusal_of_a_request_that_declares_no_body_first_on_its_socket_and_serves_the_request_behind_it()
 {
    let fixture = started().await;
    let port = fixture.port;
    let own = format!("{HOST}:{port}");

    for (first, status) in [
        (
            "GET /v1/books/2 HTTP/1.1\r\nhost: elsewhere.test\r\n\r\n".to_owned(),
            "403",
        ),
        (
            format!("GET /v1/nowhere HTTP/1.1\r\nhost: {own}\r\n\r\n"),
            "404",
        ),
        (
            format!("DELETE /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n"),
            "405",
        ),
        (
            format!(
                "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {own}\r\ncontent-length: 0\r\n\r\n"
            ),
            "415",
        ),
    ] {
        let octets = format!("{first}GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n");
        let mut socket = sent(port, octets.as_bytes()).await;
        let came = read_until(&mut socket, "A tale").await;
        let statuses = came
            .split("HTTP/1.1 ")
            .skip(1)
            .map(|answer| answer.get(..3).unwrap_or_default())
            .collect::<Vec<_>>();

        // the refusal, kept alive, then the book
        assert_eq!(statuses, [status, "200"], "{came}");
        assert!(
            !came.to_ascii_lowercase().contains("connection: close"),
            "{came}"
        );
    }

    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.2; RFC 9112 §9.6
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closes_in_stages_a_refusal_of_a_body_still_coming_its_client_reading_the_refusal_as_it_goes_on_sending()
 {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.maximum_body_bytes = Some(16);
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let echo = format!(
        "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {HOST}:{port}\r\ncontent-type: application/json\r\n"
    );
    let more = core::iter::repeat_n('a', 64).collect::<String>();

    for (head, each, status) in [
        // a refusal of its own before the body, a body declared past maximum_body_bytes, then one
        // past it as it comes
        (
            "POST /api/Transcoding/echo HTTP/1.1\r\nhost: elsewhere.test\r\ncontent-type: application/json\r\ncontent-length: 1000000\r\n\r\n".to_owned(),
            more.clone(),
            "403",
        ),
        (
            format!("{echo}content-length: 1000000\r\n\r\n"),
            more.clone(),
            "413",
        ),
        (
            format!("{echo}transfer-encoding: chunked\r\n\r\n"),
            format!("40\r\n{more}\r\n"),
            "413",
        ),
    ] {
        let (came, closed_within) = refused_as_it_sends(port, (&head, &each)).await;

        // the refusal whole, which closes its connection, then its close within the linger's 2 s
        assert!(came.starts_with(&format!("HTTP/1.1 {status} ")), "{came}");
        assert!(
            came.to_ascii_lowercase().contains("\r\nconnection: close\r\n"),
            "{came}"
        );
        assert!(
            closed_within < Duration::from_secs(4),
            "{status} closed past 4 s: {closed_within:?}"
        );
    }

    fixture.dispose().await.expect("disposed");
}

// a request's head and a part of its body written on a socket of its own, that part sent again each
// 20 ms while the socket lasts: what came to the end of its answer, a problem's closing brace, and
// how long its socket took to close once that came
async fn refused_as_it_sends(port: u16, (head, each): (&str, &str)) -> (String, Duration) {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let socket = sent(port, format!("{head}{each}").as_bytes()).await;
    let (mut reading, mut writing) = socket.into_split();
    let again = each.as_bytes().to_vec();
    // * its client sends on as it reads, until its socket closes
    let sending = bead::testing::spawn(async move {
        while writing.write_all(&again).await.is_ok() {
            rest(Duration::from_millis(20)).await;
        }
    });
    let mut read = Vec::new();
    let mut buffer = vec![0_u8; 16_384];

    patience(PATIENCE, async {
        while !String::from_utf8_lossy(&read).ends_with('}') {
            let count = reading.read(&mut buffer).await.expect("its bytes");

            assert_ne!(count, 0, "its socket ended before its answer");
            read.extend_from_slice(&buffer[..count]);
        }
    })
    .await
    .expect("answered in time");

    let answered = bead::testing::Instant::now();

    patience(Duration::from_secs(10), async {
        // what follows its answer: nothing, then its end or its reset once its client sends on
        while matches!(reading.read(&mut buffer).await, Ok(count) if count > 0) {}
    })
    .await
    .expect("closed in time");

    let closed_within = answered.elapsed();

    sending.abort();

    (String::from_utf8_lossy(&read).into_owned(), closed_within)
}

// spec 15.12; transcoding 10.2; RFC 9112 §9.3, §9.6
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serves_no_request_pipelined_behind_a_stream_asked_over_http_1_0_kept_alive_whose_head_closes_its_connection_for_want_of_a_length()
 {
    let fixture = started().await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let own = format!("{HOST}:{port}");
    let octets = format!(
        "GET /v1/watch HTTP/1.0\r\nhost: {own}\r\naccept: text/event-stream\r\nconnection: keep-alive\r\n\r\nGET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n"
    );
    let mut socket = sent(port, octets.as_bytes()).await;
    let came = read_until(&mut socket, "\r\n\r\n").await;

    // * the request behind given its time
    rest(Duration::from_millis(200)).await;

    // the stream's head, which closes its connection, and its call alone
    assert!(
        came.starts_with("HTTP/1.1 200 ") || came.starts_with("HTTP/1.0 200 "),
        "{came}"
    );
    assert!(
        came.to_ascii_lowercase().contains("connection: close"),
        "{came}"
    );
    assert!(!came.to_ascii_lowercase().contains("keep-alive"), "{came}");
    assert_eq!(drawn.count.load(Ordering::SeqCst), 1, "its call alone");

    drop(socket);
    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 8.1, 8.3, 11.1; RFC 9110 §8.6; RFC 9112 §9.3
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn keeps_an_http_1_0_connection_kept_alive_behind_an_answer_of_no_length_a_head_of_a_stream_a_204_or_a_304_and_serves_the_request_behind_it()
 {
    let fixture = started().await;
    let port = fixture.port;
    let own = format!("{HOST}:{port}");
    let behind = format!("GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n");
    let kept = format!("HTTP/1.0\r\nhost: {own}\r\nconnection: keep-alive\r\n");
    let stream = "accept: text/event-stream\r\n";
    let statuses_of = |came: &str| {
        came.match_indices("HTTP/1.")
            .filter_map(|(at, _)| came.get(at + 9..at + 12))
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };

    for (first, status) in [
        (format!("HEAD /v1/watch {kept}{stream}\r\n"), "200"),
        (
            format!("GET /v1/watch {kept}{stream}last-event-id: 3\r\n\r\n"),
            "204",
        ),
        (
            format!("GET /openapi.json {kept}if-none-match: *\r\n\r\n"),
            "304",
        ),
    ] {
        let mut socket = sent(port, format!("{first}{behind}").as_bytes()).await;
        let came = read_until(&mut socket, "A tale").await;

        // the answer of no length, kept alive, then the book
        assert_eq!(statuses_of(&came), [status, "200"], "{came}");
        assert!(
            !came.to_ascii_lowercase().contains("connection: close"),
            "{came}"
        );
    }

    // one that does not ask it kept alive, closed behind its head
    let octets = format!(
        "HEAD /v1/watch HTTP/1.0\r\nhost: {own}\r\naccept: text/event-stream\r\n\r\n{behind}"
    );
    let alone = text_on(sent(port, octets.as_bytes()).await).await;

    assert_eq!(statuses_of(&alone), ["200"], "{alone}");
    assert!(
        !alone.to_ascii_lowercase().contains("keep-alive"),
        "{alone}"
    );

    fixture.dispose().await.expect("disposed");
}

// spec 15.12; RFC 9112 §9.6
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_a_request_that_carries_close_with_its_own_answer_and_reads_nothing_behind_it() {
    let fixture = started().await;
    let port = fixture.port;
    let own = format!("{HOST}:{port}");

    for (first, status) in [
        (
            format!("GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\nconnection: close\r\n\r\n"),
            "200",
        ),
        (
            format!(
                "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {own}\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}"
            ),
            "200",
        ),
        (
            "GET /v1/books/2 HTTP/1.1\r\nhost: elsewhere.test\r\nconnection: close\r\n\r\n"
                .to_owned(),
            "403",
        ),
    ] {
        let octets = format!("{first}GET /v1/books/2 HTTP/1.1\r\nhost: {own}\r\n\r\n");
        let came = text_on(sent(port, octets.as_bytes()).await).await;

        // its own answer alone, which closes its connection
        assert!(came.starts_with(&format!("HTTP/1.1 {status} ")), "{came}");
        assert_eq!(came.matches("HTTP/1.1 ").count(), 1, "one answer: {came}");
        assert!(
            came.to_ascii_lowercase()
                .contains("\r\nconnection: close\r\n"),
            "{came}"
        );
    }

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_the_stream_of_a_request_whose_target_or_a_field_it_reads_holds_an_octet_past_visible_ascii_protocol_error_nothing_written()
 {
    // * its own listener under TLS, HTTP/2 by ALPN: a NUL percent-encoded in its path, a path no
    // route matches among them, and a field it reads past ASCII, each reset before its path is matched,
    // nothing drawn; what its target percent-encodes is no octet of it. A raw octet past ASCII in
    // its `:path` is the HTTP transport's wire's, which h2's client cannot send through
    // `http::Uri`: `http/transport_server/tests/over_tls.rs` writes its frames by hand
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let session = http2_session(port).await;

    // its status and body, or the reason its stream was reset with when none came
    let answer_of = |(path, field): (&'static [u8], Option<(&'static str, &'static [u8])>)| {
        let session = session.clone();

        async move {
            let mut request = http::Request::builder()
                .method("GET")
                .uri(
                    http::Uri::builder()
                        .scheme("https")
                        .authority(format!("{HOST}:{port}"))
                        .path_and_query(
                            http::uri::PathAndQuery::from_maybe_shared(Bytes::from_static(path))
                                .expect("a path"),
                        )
                        .build()
                        .expect("a target"),
                )
                .body(())
                .expect("a request");

            if let Some((name, value)) = field {
                request.headers_mut().insert(
                    name,
                    http::HeaderValue::from_bytes(value).expect("a field value"),
                );
            }

            let mut session = session.ready().await.expect("ready");
            let (response, _) = session.send_request(request, true).expect("sent");

            match patience(PATIENCE, response)
                .await
                .expect("answered in time")
            {
                Ok(response) => {
                    let status = response.status().as_u16();
                    let mut body = response.into_body();
                    let mut read = Vec::new();

                    while let Some(data) = body.data().await {
                        read.extend_from_slice(&data.expect("its data"));
                    }

                    Ok((status, String::from_utf8(read).expect("UTF-8")))
                }
                Err(error) => Err(error.reason()),
            }
        }
    };

    for asked in [
        (&b"/v1/books/a%00b"[..], None),
        (&b"/nowhere%00"[..], None),
        (&b"/v1/books/2"[..], Some(("accept", &b"caf\xC3\xA9"[..]))),
    ] {
        assert_eq!(
            answer_of(asked).await,
            Err(Some(h2::Reason::PROTOCOL_ERROR)),
            "{asked:?}"
        );
    }

    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "nothing drawn");
    assert_eq!(
        answer_of((b"/v1/books/2", Some(("cookie", b"city=Montr\xE9al")))).await,
        Ok((200, "{\"name\":\"2\",\"title\":\"A tale\"}".to_owned())),
        "a field it does not read holds opaque data"
    );
    assert_eq!(
        answer_of((b"/v1/books/a%01b", None)).await,
        Ok((
            200,
            "{\"name\":\"a\\u0001b\",\"title\":\"A tale\"}".to_owned()
        ))
    );

    fixture.dispose().await.expect("disposed");
}

// the gateway's own answer over HTTP/2 to `GET /v1/books/2` on `port`, its own authority: its
// status and its body
async fn own_book_over_http_2(port: u16) -> (u16, String) {
    let mut session = http2_session(port).await.ready().await.expect("ready");
    let request = http::Request::builder()
        .method("GET")
        .uri(format!("https://{HOST}:{port}/v1/books/2"))
        .body(())
        .expect("a request");
    let (response, _) = session.send_request(request, true).expect("sent");
    let response = patience(PATIENCE, response)
        .await
        .expect("answered in time")
        .expect("its answer");
    let status = response.status().as_u16();
    let mut body = response.into_body();
    let mut read = Vec::new();

    while let Some(data) = body.data().await {
        read.extend_from_slice(&data.expect("its data"));
    }

    (status, String::from_utf8(read).expect("UTF-8"))
}

// spec 15.12
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_at_a_gateway_the_stream_of_a_request_whose_authority_is_no_host_protocol_error_nothing_written()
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

    // * its own listener under TLS, HTTP/2 by ALPN, whatever its hosts, * among them: each form
    // reset before its hosts are read, nothing drawn, no 417; then its own authority, an IP
    // literal every `hosts` takes, answered
    for hosts in ["bead.test", "*"] {
        let fixture = started_with((
            move |options: &mut HttpGatewayOptions| {
                options.tls =
                    Some(bead::testing::tls::server_config().expect("the server's config"));
                options.hosts = Some(vec![hosts.to_owned()]);
            },
            true,
        ))
        .await;
        let port = fixture.port;
        let drawn = drawn_by(&fixture);

        for form in &forms {
            let reset = if form.iter().any(|(name, _)| *name == ":authority") {
                reset_over_http_2_of(port, form).await
            } else {
                reset_over_http_2_without_authority_of(port, form).await
            };

            assert_eq!(
                reset,
                Some(u32::from(h2::Reason::PROTOCOL_ERROR)),
                "{form:?} under {hosts}"
            );
        }

        assert_eq!(
            drawn.count.load(Ordering::SeqCst),
            0,
            "nothing drawn under {hosts}"
        );
        assert_eq!(
            own_book_over_http_2(port).await,
            (200, "{\"name\":\"2\",\"title\":\"A tale\"}".to_owned()),
            "its own authority under {hosts}"
        );
        assert_eq!(
            drawn.count.load(Ordering::SeqCst),
            1,
            "one drawn under {hosts}"
        );

        fixture.dispose().await.expect("disposed");
    }
}

// RFC 9113 §8.3.1, §8.1.1
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_at_a_gateway_the_stream_of_a_request_whose_scheme_is_empty_protocol_error_nothing_written()
 {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let drawn = drawn_by(&fixture);
    let own = format!("{HOST}:{port}");

    assert_eq!(
        reset_over_http_2_written(port, &[(":scheme", ""), (":authority", &own)]).await,
        Some(u32::from(h2::Reason::PROTOCOL_ERROR)),
        "an empty one"
    );
    assert_eq!(drawn.count.load(Ordering::SeqCst), 0, "nothing drawn");
    assert_eq!(own_book_over_http_2(port).await.0, 200, "https");
    fixture.dispose().await.expect("disposed");
}

// the Rust cell of docs/support.md's row "An empty `:authority` beside a `host`, over HTTP/2": h2
// resets it before the gateway reads the request, as Node does
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_at_a_gateway_the_stream_of_a_request_whose_empty_authority_comes_beside_a_host_protocol_error_nothing_written()
 {
    for hosts in ["bead.test", "*"] {
        let fixture = started_with((
            move |options: &mut HttpGatewayOptions| {
                options.tls =
                    Some(bead::testing::tls::server_config().expect("the server's config"));
                options.hosts = Some(vec![hosts.to_owned()]);
            },
            true,
        ))
        .await;
        let port = fixture.port;
        let drawn = drawn_by(&fixture);

        assert_eq!(
            reset_over_http_2_of(port, &[(":authority", ""), ("host", "bead.test")]).await,
            Some(u32::from(h2::Reason::PROTOCOL_ERROR)),
            "under {hosts}"
        );
        assert_eq!(
            drawn.count.load(Ordering::SeqCst),
            0,
            "nothing drawn under {hosts}"
        );
        assert_eq!(
            own_book_over_http_2(port).await.0,
            200,
            "its own authority under {hosts}"
        );

        fixture.dispose().await.expect("disposed");
    }
}

// ── An Expect ─────────────────────────────────────────────────────────────────

// a POST to the echo from `host`, a line of `expect` for each of `expects`, its body of 2 bytes
// declared, then sent where given and withheld otherwise
fn expecting_octets(host: &str, (expects, body): (&[&str], Option<&str>)) -> Vec<u8> {
    let mut lines = vec![
        "POST /api/Transcoding/echo HTTP/1.1".to_owned(),
        format!("host: {host}"),
        JSON.to_owned(),
    ];

    lines.extend(expects.iter().map(|expect| format!("expect: {expect}")));
    lines.extend([
        "content-length: 2".to_owned(),
        String::new(),
        body.unwrap_or_default().to_owned(),
    ]);
    lines.join("\r\n").into_bytes()
}

// HTTP's own 417 (spec 15.12), read first: unmarked, its body empty, with none of the fields a
// response on the path carries, its connection closed
fn assert_expectation_failed(answer: &Response, what: &str) {
    assert_eq!(answer.head.status, 417, "{what}: its 417 first, {answer:?}");
    assert_eq!(
        field(answer, "connection"),
        Some("close"),
        "{what}: its connection closed"
    );

    for name in [
        "cache-control",
        "x-content-type-options",
        "vary",
        "bead-refusal",
    ] {
        assert_eq!(field(answer, name), None, "{what}: no {name}");
    }

    assert!(answer.body.is_empty(), "{what}: its body empty");
}

// the steps over HTTP/1.1 of a gateway's `Expect` on `port`, its own listener or the server it is
// mounted on: each other than 100-continue alone answered 417 before any 100 and before its host,
// then its socket's end; one that holds no member served; HTTP's own 400 before it
async fn plays_expect_over_http_1_1(fixture: &TranscodingFixture, (port, what): (u16, &str)) {
    let own = format!("{HOST}:{port}");
    let drawn = drawn_by(fixture);

    for (host, expects) in [
        (own.as_str(), &["200-ok"][..]),
        (own.as_str(), &["100-continue, foo"]),
        (own.as_str(), &["foo", "100-continue"]),
        (own.as_str(), &["100-continue", "foo"]),
        (own.as_str(), &["100-continue", "100-continue"]),
        (own.as_str(), &["100-continue,"]),
        (own.as_str(), &["100-continue", ""]),
        (own.as_str(), &["", "100-continue"]),
        ("elsewhere.test", &["foo"]),
    ] {
        let step = format!("{what}, {host}, {expects:?}");
        let exchange = opened(port, &expecting_octets(host, (expects, None))).await;
        let answer = exchange
            .response(PATIENCE)
            .await
            .map_err(|failed| format!("{step}: {failed}"))
            .expect("its answer");

        assert_expectation_failed(&answer, &step);
        assert_eq!(
            exchange.next(PATIENCE).await,
            Some(bead::testing::wire::Heard::End),
            "{step}: then its socket's end"
        );
    }

    assert_eq!(
        drawn.count.load(Ordering::SeqCst),
        0,
        "{what}: no call made"
    );

    // one that holds no member, its body sent whole: served as one that carries none
    for expect in ["", ","] {
        let answer = exchanged(port, &expecting_octets(&own, (&[expect], Some("{}")))).await;

        assert_eq!(
            (answer.head.status, text_of(&answer)),
            (200, "{}".to_owned()),
            "{what}, {expect:?}: served, its answer first"
        );
    }

    // 100-continue in any case: its 100, its body, then its answer
    let cased = opened(port, &expecting_octets(&own, (&["100-Continue"], None))).await;
    let interim = cased.response(PATIENCE).await.expect("its 100");

    assert_eq!(interim.head.status, 100, "{what}, 100-Continue: its 100");
    cased.pass();
    cased.write(b"{}").await.expect("its body written");

    let answer = cased.response(PATIENCE).await.expect("its answer");

    assert_eq!(
        (answer.head.status, text_of(&answer)),
        (200, "{}".to_owned()),
        "{what}, 100-Continue: its answer"
    );

    // HTTP's own 400 before the 417; the lone token from a host it does not take, its 403 with no
    // 100 before it
    let malformed = exchanged(port, &expecting_octets("a@b", (&["foo"], None))).await;

    assert_eq!(
        (
            malformed.head.status,
            field(&malformed, "bead-refusal"),
            malformed.body.is_empty()
        ),
        (400, None, true),
        "{what}: foo beside host: a@b, HTTP's own 400 first"
    );

    let refused = exchanged(
        port,
        &expecting_octets("elsewhere.test", (&["100-continue"], None)),
    )
    .await;

    assert_eq!(
        (refused.head.status, field(&refused, "bead-refusal")),
        (403, Some("host-refused")),
        "{what}: the lone token from a host it does not take, its 403 first"
    );
}

// a session over HTTP/2 with no TLS, by prior knowledge, its connection driven apart
async fn plain_http2_session(port: u16) -> h2::client::SendRequest<Bytes> {
    let socket = tokio::net::TcpStream::connect(address_of(port))
        .await
        .expect("a socket to the server");
    let (session, connection) = h2::client::handshake(socket).await.expect("its session");

    drop(bead::testing::spawn(async move {
        drop(connection.await);
    }));

    session
}

// an HTTP/2 response's body read to its END_STREAM; a reset before it fails the read
async fn http2_body_of(mut received: h2::RecvStream) -> Vec<u8> {
    let mut bytes = Vec::new();

    while let Some(data) = patience(PATIENCE, received.data())
        .await
        .expect("its body in time")
    {
        let data = data.expect("its body, its stream not reset before its end");

        received.flow_control().release_capacity(data.len()).ok();
        bytes.extend_from_slice(&data);
    }

    bytes
}

// a stream's reset by its server before its client ends it, within LINGER's 2 seconds of its
// answer: its reason, or none
async fn http2_reset_of(sending: &mut h2::SendStream<Bytes>) -> Option<h2::Reason> {
    patience(
        Duration::from_secs(2),
        poll_fn(|context| sending.poll_reset(context)),
    )
    .await
    .ok()
    .and_then(Result::ok)
}

// a POST over `session` to the echo at `origin`, its fields besides its type `fields`, its stream
// left open behind its head: its response to come, and its stream to send on
async fn http2_posted(
    session: &h2::client::SendRequest<Bytes>,
    (origin, fields): (&str, &[(&str, &str)]),
) -> (h2::client::ResponseFuture, h2::SendStream<Bytes>) {
    let mut request = http::Request::builder()
        .method("POST")
        .uri(format!("{origin}/api/Transcoding/echo"))
        .header("content-type", "application/json");

    for (name, value) in fields {
        request = request.header(*name, *value);
    }

    let mut ready = patience(PATIENCE, session.clone().ready())
        .await
        .expect("ready in time")
        .expect("ready");

    ready
        .send_request(request.body(()).expect("a request"), false)
        .expect("sent")
}

// an echo over `session` to `origin`, whole: its status
async fn http2_echoed(session: &h2::client::SendRequest<Bytes>, origin: &str) -> u16 {
    let (response, mut sending) = http2_posted(session, (origin, &[])).await;

    sending
        .send_data(Bytes::from_static(b"{}"), true)
        .expect("its body sent");

    let response = patience(PATIENCE, response)
        .await
        .expect("answered in time")
        .expect("a response");
    let status = response.status().as_u16();

    http2_body_of(response.into_body()).await;

    status
}

// `foo` over HTTP/2, a length of 8 and its stream left open: its 417 whole, then its stream reset
// `NO_ERROR` before its client ends it, then its session serving on (RFC 9113 §8.1)
async fn plays_expect_over_http_2(session: &h2::client::SendRequest<Bytes>, origin: &str) {
    let (response, mut sending) = http2_posted(
        session,
        (origin, &[("content-length", "8"), ("expect", "foo")]),
    )
    .await;
    let response = patience(PATIENCE, response)
        .await
        .expect("answered in time")
        .expect("a response");

    assert_eq!(response.status().as_u16(), 417, "{origin}: its 417");

    for name in [
        "cache-control",
        "x-content-type-options",
        "vary",
        "bead-refusal",
    ] {
        assert!(
            !response.headers().contains_key(name),
            "{origin}: no {name}"
        );
    }

    assert!(
        http2_body_of(response.into_body()).await.is_empty(),
        "{origin}: its body empty, its stream ended"
    );
    assert_eq!(
        http2_reset_of(&mut sending).await,
        Some(h2::Reason::NO_ERROR),
        "{origin}: its stream reset NO_ERROR before its client ended it"
    );
    assert_eq!(
        http2_echoed(session, origin).await,
        200,
        "{origin}: its session kept"
    );
}

// transcoding 10.1, step 1; spec 15.6, 15.12; RFC 9110 §5.6.1.2, §10.1.1, §15.5.18; RFC 9113 §8.1
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_417_on_its_own_server_and_mounted_to_an_expect_other_than_100_continue_alone_after_http_s_own_refusals_and_before_its_host_serves_one_that_holds_no_member_and_over_http_2_resets_its_stream_no_error_after_the_417_its_session_kept()
 {
    let own = started().await;
    let reported = reported_by(&own);

    plays_expect_over_http_1_1(&own, (own.port, "its own server")).await;
    assert_eq!(*locked(&reported), Vec::<String>::new(), "nothing reported");
    own.dispose().await.expect("disposed");

    let secure = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
        },
        true,
    ))
    .await;

    plays_expect_over_http_2(
        &http2_session(secure.port).await,
        &format!("https://{HOST}:{}", secure.port),
    )
    .await;
    secure.dispose().await.expect("disposed");

    let mounted = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
    let reported = reported_by(&mounted);
    let over_http_1_1 = mounted_on(mounted.gateway.clone(), false).await;
    let over_http_2 = mounted_on(mounted.gateway.clone(), true).await;

    plays_expect_over_http_1_1(&mounted, (over_http_1_1, "mounted")).await;
    plays_expect_over_http_2(
        &plain_http2_session(over_http_2).await,
        &format!("http://{HOST}:{over_http_2}"),
    )
    .await;
    assert_eq!(*locked(&reported), Vec::<String>::new(), "nothing reported");
    mounted.dispose().await.expect("disposed");
}

// `head` and a body of `length` bytes written at once on a socket of its own, while what comes is
// read: the head of its response, and whether its socket then ended, closed or reset
async fn answered_behind(
    port: u16,
    (head, length): (&[u8], usize),
) -> (Option<bead::testing::wire::ResponseHead>, bool) {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let (mut reading, mut writing) = tokio::net::TcpStream::connect(address_of(port))
        .await
        .expect("a socket to the gateway")
        .into_split();
    let mut request = head.to_vec();

    request.resize(head.len().saturating_add(length), 0);

    // * a write refused is no failure: its server may close behind its answer; its socket held
    // open past it, as a client still sending holds it
    let sending = bead::testing::spawn(async move {
        writing.write_all(&request).await.ok();
        core::future::pending::<()>().await;
    });
    let mut reader = bead::testing::wire::ResponseReader::new();
    let mut chunk = vec![0_u8; 65_536];
    let ended = patience(PATIENCE, async {
        loop {
            match reading.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(count) => reader.feed(&chunk[..count]),
            }
        }
    })
    .await
    .is_ok();

    sending.abort();
    reader.end();

    (reader.head().cloned(), ended)
}

// transcoding 10.1, step 1; spec 15.12; RFC 9112 §9.6: its socket closes in stages behind the 417,
// so a body sent at once behind its head does not reset what its client has still to read; a reset
// once it read the 417 counts as its end
// ! on one thread, as the transport's twin runs: a client read on a thread of its own takes the 417
// before a reset of a socket closed at once comes, and would pass without the stages
#[tokio::test]
async fn reads_on_behind_its_417_to_an_expect_whose_request_to_the_gateway_sends_a_large_body_at_once_its_client_reading_the_417()
 {
    const LARGE: usize = 8_000_000;

    let fixture = started().await;
    let port = fixture.port;
    let head = format!(
        "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {HOST}:{port}\r\n{JSON}\r\nexpect: foo\r\ncontent-length: {LARGE}\r\n\r\n"
    );

    for run in 1..=5 {
        let (answered, ended) = answered_behind(port, (head.as_bytes(), LARGE)).await;

        assert_eq!(
            answered.as_ref().map(|answered| (
                answered.status,
                answered.fields.get("connection").map(String::as_str)
            )),
            Some((417, Some("close"))),
            "run {run}: its 417 read whole"
        );
        assert!(ended, "run {run}: then its socket's end");
    }

    fixture.dispose().await.expect("disposed");
}

// transcoding 10.1, 10.3; spec 15.12; RFC 9110 §10.1.1: its bounds are judged before any 100 hyper
// would send as the body is first read
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_503_past_its_bounds_before_any_100_its_request_expects() {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| options.maximum_exchanges = Some(1),
        true,
    ))
    .await;
    let port = fixture.port;
    // a call that hangs holds its bound, its body sent once its 100 is read
    let holding = opened(
        port,
        format!(
            "POST /api/Transcoding/hang HTTP/1.1\r\nhost: {HOST}:{port}\r\n{JSON}\r\nexpect: 100-continue\r\ncontent-length: 2\r\n\r\n"
        )
        .as_bytes(),
    )
    .await;

    assert_eq!(
        holding
            .response(PATIENCE)
            .await
            .expect("its 100")
            .head
            .status,
        100,
        "the held call's 100"
    );
    holding.pass();
    holding.write(b"{}").await.expect("its body written");
    until(|| fixture.counts.by_name("hanging") == Some(1)).await;

    let busy = exchanged(
        port,
        &expecting_octets(&format!("{HOST}:{port}"), (&["100-continue"], None)),
    )
    .await;

    assert_eq!(
        (
            busy.head.status,
            field(&busy, "bead-refusal"),
            field(&busy, "retry-after")
        ),
        (503, Some("busy"), Some("1")),
        "its 503 first"
    );
    fixture.dispose().await.expect("disposed");
}

// transcoding 10.2; spec 15.12; RFC 9113 §8.1
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_no_error_the_stream_of_a_body_refused_413_as_it_is_read_after_its_answer_its_session_kept()
 {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
            options.maximum_body_bytes = Some(1_024);
        },
        true,
    ))
    .await;
    let origin = format!("https://{HOST}:{}", fixture.port);
    let session = http2_session(fixture.port).await;
    let (response, mut sending) = http2_posted(&session, (&origin, &[])).await;

    // 2,000 bytes of no length, past its 1,024, its stream left open
    sending
        .send_data(Bytes::from(vec![b' '; 2_000]), false)
        .expect("its body sent");

    let response = patience(PATIENCE, response)
        .await
        .expect("answered in time")
        .expect("a response");

    assert_eq!(
        (
            response.status().as_u16(),
            response
                .headers()
                .get("bead-refusal")
                .and_then(|value| value.to_str().ok())
        ),
        (413, Some("too-large")),
        "too large"
    );
    http2_body_of(response.into_body()).await;
    assert_eq!(
        http2_reset_of(&mut sending).await,
        Some(h2::Reason::NO_ERROR),
        "its stream reset NO_ERROR before its client ended it"
    );
    assert_eq!(
        http2_echoed(&session, &origin).await,
        200,
        "its session kept"
    );
    fixture.dispose().await.expect("disposed");
}

// what an application's server answers with: a route's own bytes, or the gateway's body
enum Routed {
    Own(Option<Bytes>),
    Gateway(HttpGatewayBody),
}

impl Body for Routed {
    type Data = Bytes;
    type Error = Box<dyn core::error::Error + Send + Sync>;

    fn poll_frame(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        match self.get_mut() {
            Self::Own(bytes) => Poll::Ready(bytes.take().map(|bytes| Ok(Frame::data(bytes)))),
            Self::Gateway(body) => Pin::new(body).poll_frame(context),
        }
    }
}

// docs/support.md, "A 100 over HTTP/2": over HTTP/1.1 alone, since hyper's HTTP/2 server sends no
// 100; spec 15.12; RFC 9110 §10.1.1: hyper sends an application's route its 100 as it first reads
// its body, and none once its answer began, the request it no longer reads closing its socket
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sends_100_as_an_application_route_first_reads_its_body_and_none_after_a_final_response() {
    let fixture = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
    let listener = tokio::net::TcpListener::bind((HOST, 0))
        .await
        .expect("bound");
    let port = listener.local_addr().expect("its address").port();
    let gateway = fixture.gateway.clone();
    let application = bead::testing::spawn(async move {
        while let Ok((socket, peer)) = listener.accept().await {
            let gateway = gateway.clone();
            let service =
                hyper::service::service_fn(move |request: http::Request<hyper::body::Incoming>| {
                    let gateway = gateway.clone();

                    async move {
                        let response = match request.uri().path() {
                            // a route that reads its body, then answers it back
                            "/app/read" => {
                                let mut body = request.into_body();
                                let read = drained(&mut body).await;

                                http::Response::new(Routed::Own(Some(Bytes::from(read))))
                            }
                            // a route that answers from its head, its request no longer read
                            "/app/early" => {
                                drop(request);

                                http::Response::new(Routed::Own(Some(Bytes::from_static(b"early"))))
                            }
                            _ => gateway
                                .answer(request, Some(peer))
                                .await
                                .map(Routed::Gateway),
                        };

                        Ok::<_, core::convert::Infallible>(response)
                    }
                });

            drop(bead::testing::spawn(async move {
                drop(
                    hyper::server::conn::http1::Builder::new()
                        .serve_connection(hyper_util::rt::TokioIo::new(socket), service)
                        .await,
                );
            }));
        }
    });
    let head_of = |path: &str| {
        format!(
            "POST {path} HTTP/1.1\r\nhost: {HOST}:{port}\r\n{JSON}\r\nexpect: 100-continue\r\ncontent-length: 2\r\n\r\n"
        )
    };

    // a route that reads: its 100, then its body, then its answer
    let read = opened(port, head_of("/app/read").as_bytes()).await;
    let interim = read.response(PATIENCE).await.expect("its 100");

    assert_eq!((interim.head.status, interim.body), (100, Vec::new()));
    read.pass();
    read.write(b"{}").await.expect("its body written");

    let answer = read.response(PATIENCE).await.expect("its answer");

    assert_eq!(
        (answer.head.status, text_of(&answer)),
        (200, "{}".to_owned())
    );

    // a route that answers from its head: its answer first, no 100 before it, then its socket's
    // end
    let early = opened(port, head_of("/app/early").as_bytes()).await;
    let answer = early.response(PATIENCE).await.expect("its answer");

    assert_eq!(
        (answer.head.status, text_of(&answer)),
        (200, "early".to_owned()),
        "its answer first"
    );
    assert_eq!(
        early.next(PATIENCE).await,
        Some(bead::testing::wire::Heard::End),
        "then its socket's end"
    );

    application.abort();
    fixture.dispose().await.expect("disposed");
}

// ── Its streams, scripted ─────────────────────────────────────────────────────

// a transport that answers each request the envelopes `replies` writes of its call, standing for
// a server, and counts the requests
#[derive(Debug)]
struct Replying {
    replies: fn(u32) -> Vec<bead::internal::Envelope>,
    requests: AtomicUsize,
    memory: Mutex<Option<bead::MemoryTransportServer>>,
}

impl ServerListener for Replying {
    fn on_message(&self, message: bead::TransportMessage, connection_handle: &ConnectionHandle) {
        let Some(memory) = locked(&self.memory).clone() else {
            return;
        };
        let bead::internal::Envelope::Request { header, .. } =
            bead::testing::scripted::envelope_of(&message.data, bead::RouterSide::Server)
        else {
            return;
        };

        self.requests.fetch_add(1, Ordering::SeqCst);

        for envelope in (self.replies)(header.call_id) {
            let mut reply = bead::TransportMessage::default();

            reply.data = bead::internal::write_envelope(&envelope, 1024).expect("an envelope");
            drop(memory.send(reply, connection_handle));
        }
    }
}

fn result_envelope((call_id, payload): (u32, &'static [u8])) -> bead::internal::Envelope {
    bead::internal::Envelope::Result {
        header: bead::ResultHeader {
            call_id,
            total: None,
            credential: None,
        },
        payload: Bytes::from_static(payload),
    }
}

fn notification_envelope((call_id, payload): (u32, &'static [u8])) -> bead::internal::Envelope {
    bead::internal::Envelope::Notification {
        header: bead::NotificationHeader { call_id },
        payload: Bytes::from_static(payload),
    }
}

// a failure of SESSION_REQUIRED, ending a call
fn session_required(call_id: u32) -> bead::internal::Envelope {
    bead::internal::Envelope::Failure {
        header: bead::FailureHeader {
            call_id,
            credential: None,
        },
        failure: bead::FailureRecord {
            code: bead::ProtocolCode::SESSION_REQUIRED.get(),
            scope: bead::FailureScope::Protocol,
            detail: String::new(),
            relays: 0,
        },
    }
}

// a gateway on its own listener in front of a transport `replies` answers, its options `adjust`'s
// changes over the file's defaults; what it reported, and the port it listens on
struct Scripted {
    gateway: bead::HttpGateway,
    memory: bead::MemoryTransportServer,
    replying: Arc<Replying>,
    reported: Arc<Mutex<Vec<String>>>,
    port: u16,
}

impl Scripted {
    async fn new<F: FnOnce(&mut HttpGatewayOptions)>(
        replies: fn(u32) -> Vec<bead::internal::Envelope>,
        adjust: F,
    ) -> Self {
        let mut options = gateway_options().expect("the gateway's options");
        let memory = options.transport.clone();

        adjust(&mut options);
        memory.start().await.expect("started");

        let replying = Arc::new(Replying {
            replies,
            requests: AtomicUsize::new(0),
            memory: Mutex::new(Some(memory.clone())),
        });

        memory.listen(Arc::<Replying>::clone(&replying));

        let gateway = bead::HttpGateway::new(&options).expect("a gateway");
        let reported = Arc::new(Mutex::new(Vec::<String>::new()));
        let reporting = Arc::clone(&reported);

        gateway.on_error(Arc::new(move |error| {
            locked(&reporting).push(error.to_string());
        }));

        let mut start = bead::HttpGatewayStartOptions::default();

        start.address = Some(HOST.to_owned());
        start.port = Some(0);

        let port = gateway.start(&start).await.expect("listening").port;

        Self {
            gateway,
            memory,
            replying,
            reported,
            port,
        }
    }

    fn requests(&self) -> usize {
        self.replying.requests.load(Ordering::SeqCst)
    }

    fn reported(&self) -> Vec<String> {
        locked(&self.reported).clone()
    }

    async fn dispose(self) {
        until(|| self.memory.clients().is_empty()).await;
        self.gateway.dispose().await.expect("disposed");
        self.memory.dispose().await.expect("disposed");
    }
}

// `watch`'s route, its result and its notification native JSON
fn watch_of_json(route: &bead::HttpRoute) -> bead::HttpRoute {
    bead::route_of(bead::HttpRouteInit {
        procedure: route.procedure().clone(),
        request: route.request().clone(),
        result: bead::HttpPayload::Json,
        notification: Some(bead::HttpPayload::Json),
        failures: route.failures().to_vec(),
        no_side_effects: route.no_side_effects(),
        routes: route.routes().to_vec(),
    })
    .expect("a route")
}

const UNDECODABLE_502: &str = "{\"code\":50,\"scope\":\"protocol\",\"status\":502,\"title\":\"PAYLOAD_UNDECODABLE\",\"type\":\"tag:francisdesjardins.ca,2026:bead/PAYLOAD_UNDECODABLE\"}";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reports_one_send_bound_drop_when_consecutive_stream_frames_exceed_the_bound() {
    let scripted = Scripted::new(
        |call_id| {
            vec![
                result_envelope((call_id, b"{}")),
                notification_envelope((call_id, b"{\"value\":1}")),
                notification_envelope((call_id, b"{\"value\":1}")),
                notification_envelope((call_id, b"{\"value\":1}")),
                session_required(call_id),
            ]
        },
        |options| {
            options.heartbeat = Some(bead::NEVER);
            options.maximum_unsent_bytes = Some(1);
            options.routes = changed_routes(&options.routes, ("watch", &watch_of_json));
        },
    )
    .await;
    let received = received_on(sent(scripted.port, &watch_octets(scripted.port)).await).await;

    until(|| scripted.memory.clients().is_empty()).await;
    assert_eq!(received, 0, "nothing written");
    assert_eq!(scripted.requests(), 1, "one call");
    assert_eq!(
        scripted.reported(),
        ["the response is dropped: maximumUnsentBytes 1 byte"],
        "one drop, reported once"
    );

    scripted.dispose().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn writes_native_json_results_and_notifications_in_stream_order() {
    const RESULT: &[u8] = "{\"label\":\"Été\",\"count\":1.00}".as_bytes();
    const NOTIFICATION: &[u8] = "[\"雪\",null,true]".as_bytes();

    let scripted = Scripted::new(
        |call_id| {
            vec![
                result_envelope((call_id, RESULT)),
                notification_envelope((call_id, NOTIFICATION)),
                session_required(call_id),
            ]
        },
        |options| {
            options.heartbeat = Some(bead::NEVER);
            options.routes = changed_routes(&options.routes, ("watch", &watch_of_json));
        },
    )
    .await;
    let answered = exchanged(scripted.port, &watch_octets(scripted.port)).await;
    let body = text_of(&answered);
    let prefix = format!(
        "event: result\nid: 1\ndata: {}\n\nid: 2\ndata: {}\n\nevent: failure\nid: 3\ndata: ",
        String::from_utf8_lossy(RESULT),
        String::from_utf8_lossy(NOTIFICATION)
    );

    assert_eq!(answered.head.status, 200);
    assert_eq!(field(&answered, "content-type"), Some("text/event-stream"));
    assert_eq!(field(&answered, "bead-refusal"), None);
    let failure: serde_json::Value = serde_json::from_str(
        body.strip_prefix(&prefix)
            .unwrap_or_else(|| panic!("its events in their order: {body}"))
            .trim(),
    )
    .expect("its failure's problem");

    assert_eq!(
        (&failure["scope"], &failure["status"], &failure["title"]),
        (
            &serde_json::json!("protocol"),
            &serde_json::json!(401),
            &serde_json::json!("SESSION_REQUIRED")
        ),
        "{failure}"
    );
    assert_eq!(scripted.requests(), 1, "one call");
    assert_eq!(
        scripted.reported(),
        Vec::<String>::new(),
        "nothing reported"
    );

    scripted.dispose().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn drops_a_notification_while_an_unreadable_notification_holds_its_streams_end_before_the_result()
 {
    let scripted = Scripted::new(
        |call_id| {
            // * both notifications precede the result: the first holds the end, the second drops
            vec![
                notification_envelope((call_id, &[8, 1])),
                notification_envelope((call_id, b"")),
                result_envelope((call_id, b"")),
            ]
        },
        |options| {
            let edges = route_named("echoEdges").result().clone();

            options.window = Some(2);
            options.routes = changed_routes(
                &options.routes,
                ("watch", &|route| notifying(route, edges.clone())),
            );
        },
    )
    .await;
    let answered = exchanged(scripted.port, &watch_octets(scripted.port)).await;

    assert_eq!(answered.head.status, 200);
    assert_eq!(field(&answered, "content-type"), Some("text/event-stream"));
    assert_eq!(
        text_of(&answered),
        format!(
            "event: result\nid: 1\ndata: {{}}\n\nevent: failure\nid: 2\ndata: {UNDECODABLE_502}\n\n"
        )
    );
    assert_eq!(scripted.requests(), 1, "one call");
    assert_eq!(scripted.reported().len(), 1, "{:?}", scripted.reported());

    scripted.dispose().await;
}

// ── Its streams, their writes and their results ───────────────────────────────

// `ticks`' route, at `template` alone, its result and its notification told they are `told`'s
fn ticks_told(
    template: &str,
    (result, notification): (bead::HttpPayload, bead::HttpPayload),
) -> bead::HttpRoute {
    let ticks = route_named("ticks");

    bead::route_of(bead::HttpRouteInit {
        procedure: ticks.procedure().clone(),
        request: ticks.request().clone(),
        result,
        notification: Some(notification),
        failures: ticks.failures().to_vec(),
        no_side_effects: ticks.no_side_effects(),
        routes: vec![bead::HttpRouteTemplate {
            method: bead::HttpMethod::Post,
            template: template.to_owned(),
            body: Some("*".to_owned()),
            response_body: None,
        }],
    })
    .expect("a route")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn writes_a_text_or_a_raw_stream_s_data_as_a_json_string_and_a_result_it_cannot_read_as_a_call_s_failure()
 {
    // * ticks served thrice more, its result and its notifications told they are raw, text, or an
    // Edges
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            let edges = route_named("echoEdges").result().clone();
            let tick = route_named("ticks")
                .notification()
                .cloned()
                .expect("ticks notifies");
            let (raw, text) = (bead::HttpPayload::Raw, bead::HttpPayload::Text);

            options.routes.extend([
                ticks_told("/raw-ticks", (raw.clone(), raw)),
                ticks_told("/text-ticks", (text.clone(), text)),
                ticks_told("/edges-ticks", (edges, tick)),
            ]);
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let heard = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&heard);

    // * a listener that panics: what it panicked with dropped, the listener after it told, the
    // exchange answering on (spec 15.1)
    fixture
        .gateway
        .on_error(Arc::new(|_error| panic!("a listener broke")));
    fixture.gateway.on_error(Arc::new(move |error| {
        locked(&hearing).push(error.to_string());
    }));

    let ticked = |path: &'static str, from: i32| {
        let port = fixture.port;

        async move {
            let body = format!("{{\"from\":{from}}}");

            posted(
                port,
                &Post {
                    path,
                    fields: &["accept: text/event-stream"],
                    body: &body,
                },
            )
            .await
        }
    };

    // its result, each notification and the failure that ends them, in their order, none overtaken
    for (path, from, begun) in [
        (
            "/raw-ticks",
            2,
            "event: result\nid: 1\ndata: \"CAI=\"\n\nid: 2\ndata: \"CAE=\"\n\nid: 3\ndata: \"\"\n\nevent: failure\nid: 4\n",
        ),
        (
            "/text-ticks",
            2,
            "event: result\nid: 1\ndata: \"\\b\\u0002\"\n\nid: 2\ndata: \"\\b\\u0001\"\n\nid: 3\ndata: \"\"\n\nevent: failure\nid: 4\n",
        ),
        // a subscription its server drops right behind its result: the result first, then the
        // failure
        (
            "/text-ticks",
            0,
            "event: result\nid: 1\ndata: \"\"\n\nevent: failure\nid: 2\n",
        ),
    ] {
        let body = text_of(&ticked(path, from).await);

        assert!(body.starts_with(begun), "{path} from {from}: {body}");
    }

    assert_eq!(*locked(&reported), Vec::<String>::new());

    // a result its stock library refuses, or a text one not UTF-8: 502, nothing of the stream
    // written, reported
    for (path, from) in [("/edges-ticks", 2), ("/text-ticks", -1)] {
        let answered = ticked(path, from).await;

        assert_eq!(
            (answered.head.status, text_of(&answered)),
            (502, UNDECODABLE_502.to_owned()),
            "{path} from {from}"
        );
    }

    assert_eq!(locked(&reported).len(), 2);
    assert_eq!(*locked(&heard), *locked(&reported));

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn answers_500_a_result_its_mapping_holds_no_form_of_reported_in_the_mapping_s_words() {
    // * raw's route told its result is an Edges: the bytes its server echoes, a Value of NaN, a
    // mask of foo_
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            let edges = route_named("echoEdges").result().clone();

            options.routes = changed_routes(
                &options.routes,
                ("raw", &|route| rebuilt(route, (None, Some(edges.clone())))),
            );
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    // an Edges whose value, field 5, is a Value whose number, field 2, is NaN
    let nan = [0x2A, 0x09, 0x11, 0, 0, 0, 0, 0, 0, 0xF8, 0x7F];
    let answered = raw_of(fixture.port, &nan).await;

    assert_eq!(
        (answered.head.status, text_of(&answered)),
        (
            500,
            "{\"detail\":\"a Value whose number is not finite\",\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}".to_owned()
        )
    );
    assert_eq!(*locked(&reported), ["a Value whose number is not finite"]);

    // an Edges whose mask, field 3, holds the path foo_
    let mask = [0x1A, 0x06, 0x0A, 0x04, b'f', b'o', b'o', b'_'];
    let unwritable = raw_of(fixture.port, &mask).await;

    assert_eq!(
        (unwritable.head.status, text_of(&unwritable)),
        (
            500,
            "{\"detail\":\"a FieldMask path whose lowerCamelCase does not read back\",\"status\":500,\"title\":\"Internal Server Error\",\"type\":\"about:blank\"}".to_owned()
        )
    );
    assert_eq!(
        *locked(&reported),
        [
            "a Value whose number is not finite",
            "a FieldMask path whose lowerCamelCase does not read back"
        ]
    );

    fixture.dispose().await.expect("disposed");
}

// transcoding 10.2
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reads_a_held_body_past_its_grace_while_its_bytes_keep_its_minimum_rate() {
    use tokio::io::AsyncWriteExt as _;

    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.body_grace_period = Some(Duration::from_millis(50));
            options.minimum_body_bytes_per_second = Some(1);
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let mut octets = format!(
        "POST /api/Transcoding/echo HTTP/1.1\r\nhost: {HOST}:{}\r\n{JSON}\r\ncontent-length: 9\r\nconnection: close\r\n\r\n",
        fixture.port
    )
    .into_bytes();

    // * at a byte a second, its first eight give the last one eight seconds to come in
    octets.extend(b"{       ");

    let mut socket = sent(fixture.port, &octets).await;

    // * well past its grace on the platform's clock, its body held: no connection drawn, none dropped
    rest(Duration::from_secs(2)).await;
    assert!(fixture.memory.clients().is_empty(), "no call yet");
    socket.write_all(b"}").await.expect("the rest of its body");

    let answered = read_until(&mut socket, "\r\n\r\n{}").await;

    assert!(answered.starts_with("HTTP/1.1 200 "), "{answered}");
    assert!(
        answered.contains("content-type: application/json\r\n"),
        "{answered}"
    );
    assert!(answered.ends_with("\r\n\r\n{}"), "{answered}");
    assert_eq!(*locked(&reported), Vec::<String>::new());
    until(|| fixture.memory.clients().is_empty()).await;

    fixture.dispose().await.expect("disposed");
}

// a request of `kind`, an answer, a problem, the document or an event, its socket closed after it
fn kind_octets(port: u16, kind: &str) -> Vec<u8> {
    match kind {
        "problem" => line_octets(port, "GET /missing HTTP/1.1"),
        "document" => line_octets(port, "GET /openapi.json HTTP/1.1"),
        "event" => watch_octets(port),
        _ => octets_of(
            port,
            &OwnCase {
                lines: &["POST /api/Transcoding/echo HTTP/1.1", JSON],
                status: 0,
                words: "",
                body: "{}",
                reason: None,
            },
        ),
    }
}

// transcoding 10.2
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bounds_every_response_body_by_maximum_unsent_bytes_before_writing() {
    for kind in ["answer", "problem", "document", "event"] {
        let fixture = started_with((
            |options: &mut HttpGatewayOptions| {
                options.maximum_unsent_bytes = Some(1);
                options.heartbeat = Some(bead::NEVER);
            },
            true,
        ))
        .await;
        let reported = reported_by(&fixture);
        let received =
            received_on(sent(fixture.port, &kind_octets(fixture.port, kind)).await).await;

        assert_eq!(received, 0, "{kind}: nothing written");
        until(|| fixture.memory.clients().is_empty()).await;
        fixture.watched(2).await;
        until(|| !locked(&reported).is_empty()).await;
        assert_eq!(
            *locked(&reported),
            ["the response is dropped: maximumUnsentBytes 1 byte"],
            "{kind}"
        );

        fixture.dispose().await.expect("disposed");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn abandons_a_held_connection_when_its_response_closes() {
    // * the Rust form: its in-memory transport takes no hook that holds its accept, so the
    // exchange holds its Bead connection by a call of `hang`, which its server never answers, and
    // its response closes as its socket does
    let fixture = started().await;
    let reported = reported_by(&fixture);
    let socket = sent(
        fixture.port,
        &octets_of(
            fixture.port,
            &OwnCase {
                lines: &["POST /api/Transcoding/hang HTTP/1.1", JSON],
                status: 0,
                words: "",
                body: "{}",
                reason: None,
            },
        ),
    )
    .await;

    until(|| fixture.counts.hanging.load(Ordering::SeqCst) == 1).await;
    assert_eq!(fixture.memory.clients().len(), 1, "its connection held");
    drop(socket);

    // its connection abandoned, its call given up, nothing written, nothing reported
    until(|| fixture.memory.clients().is_empty()).await;
    until(|| fixture.counts.cancelled.load(Ordering::SeqCst) == 1).await;
    assert_eq!(*locked(&reported), Vec::<String>::new());

    fixture.dispose().await.expect("disposed");
}

// ── Its writes, mounted ───────────────────────────────────────────────────────
//
// * mounted, its host takes each slice as it polls the body: a body the test does not poll is a
// response that does not drain, and a body it drops is a response lost

// a request a host hands on: its method and target, its fields, its body
fn handed(
    (method, target): (&str, &str),
    (fields, body): (&[&str], Bytes),
) -> http::Request<Handed> {
    let mut request = http::Request::new(Handed(if body.is_empty() {
        Vec::new()
    } else {
        vec![body.clone()]
    }));

    *request.method_mut() = method.parse().expect("a method");
    *request.uri_mut() = target.parse().expect("a target");

    let headers = request.headers_mut();

    headers.insert("host", http::HeaderValue::from_static("127.0.0.1"));

    if !body.is_empty() {
        headers.insert("content-length", http::HeaderValue::from(body.len()));
    }

    for line in fields {
        let (name, value) = line.split_once(": ").expect("a field");

        headers.insert(
            http::header::HeaderName::from_bytes(name.as_bytes()).expect("a name"),
            http::HeaderValue::from_str(value).expect("a value"),
        );
    }

    request
}

// a stream's request to `watch`, handed on
fn watch_handed() -> http::Request<Handed> {
    handed(
        ("POST", "/api/Transcoding/watch"),
        (
            &[JSON, "accept: text/event-stream"],
            Bytes::from_static(b"{}"),
        ),
    )
}

// a request of `kind`, an answer, a problem, the document or an event, handed on
fn kind_handed(kind: &str) -> http::Request<Handed> {
    match kind {
        "problem" => handed(("GET", "/missing"), (&[], Bytes::new())),
        "document" => handed(("GET", "/openapi.json"), (&[], Bytes::new())),
        "event" => watch_handed(),
        _ => handed(
            ("POST", "/api/Transcoding/echo"),
            (&[JSON], Bytes::from_static(b"{}")),
        ),
    }
}

// what a frame polled of a response's body is
#[derive(Debug, PartialEq, Eq)]
enum Framed {
    Slice(Bytes),
    Ended,
    Cut,
}

fn framed_of<E>(polled: Option<Result<Frame<Bytes>, E>>) -> Framed {
    match polled {
        Some(Ok(frame)) => Framed::Slice(frame.into_data().expect("a data frame")),
        Some(Err(_cut)) => Framed::Cut,
        None => Framed::Ended,
    }
}

// the next frame of `body`, as its host would take it
async fn frame_of(body: &mut HttpGatewayBody) -> Framed {
    let polled = patience(
        PATIENCE,
        poll_fn(|context| Pin::new(&mut *body).poll_frame(context)),
    )
    .await
    .expect("a frame in time");

    framed_of(polled)
}

// the frame `body` holds now, polled once; none where none came yet
fn frame_now(body: &mut HttpGatewayBody) -> Option<Framed> {
    let mut context = Context::from_waker(core::task::Waker::noop());

    match Pin::new(body).poll_frame(&mut context) {
        Poll::Ready(polled) => Some(framed_of(polled)),
        Poll::Pending => None,
    }
}

// a slice's text, or what came in its place
fn text_of_slice(framed: &Framed) -> String {
    match framed {
        Framed::Slice(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        Framed::Ended | Framed::Cut => format!("{framed:?}"),
    }
}

// a response the mounted gateway of `fixture` answers to `request`
async fn mounted_answer(
    fixture: &TranscodingFixture,
    request: http::Request<Handed>,
) -> http::Response<HttpGatewayBody> {
    patience(PATIENCE, fixture.gateway.answer(request, None))
        .await
        .expect("answered in time")
}

// the paced credits its server's router hears, each one's end, in their order
fn credits_of(fixture: &TranscodingFixture) -> Arc<Mutex<Vec<u64>>> {
    let credits = Arc::new(Mutex::new(Vec::new()));
    let crediting = Arc::clone(&credits);

    let _listening = fixture.server.router().on_debug(Arc::new(
        move |direction: bead::DebugDirection, traced: &bead::TracedEnvelope| {
            if let bead::EnvelopeHeader::Credit(credit) = &traced.header
                && direction == bead::DebugDirection::Rx
                && credit.paced
            {
                locked(&crediting).push(credit.credit_end);
            }
        },
    ));

    credits
}

// the platform's clock, but for each timer of `held` it holds until the test fires it, which a
// cancel takes away: a heartbeat that beats as the test moves it
struct Beating {
    platform: bead::SystemClock,
    held: Duration,
    live: Arc<Mutex<Vec<(usize, bead::TimerCallback)>>>,
    armed: AtomicUsize,
}

impl core::fmt::Debug for Beating {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter
            .debug_struct("Beating")
            .field("held", &self.held)
            .finish_non_exhaustive()
    }
}

// a timer of a beating clock, taken away as it is cancelled
#[derive(Debug)]
struct BeatingTimer {
    number: usize,
    live: std::sync::Weak<Mutex<Vec<(usize, bead::TimerCallback)>>>,
}

impl bead::Timer for BeatingTimer {
    fn cancel(&self) {
        if let Some(live) = self.live.upgrade() {
            locked(&live).retain(|(number, _callback)| *number != self.number);
        }
    }
}

impl Beating {
    fn shared(held: Duration) -> Arc<Self> {
        Arc::new(Self {
            platform: bead::testing::platform_clock().expect("the platform's clock"),
            held,
            live: Arc::new(Mutex::new(Vec::new())),
            armed: AtomicUsize::new(0),
        })
    }

    // how many of its timers are live
    fn live(&self) -> usize {
        locked(&self.live).len()
    }

    // whether the heartbeat live is the one its `writes`th write armed
    fn beats_since(&self, writes: usize) -> bool {
        self.armed.load(Ordering::SeqCst) == writes && self.live() == 1
    }

    // fires each timer live, once
    fn fire(&self) {
        let live: Vec<(usize, bead::TimerCallback)> = core::mem::take(&mut *locked(&self.live));

        for (_number, mut callback) in live {
            callback();
        }
    }
}

impl bead::Clock for Beating {
    fn monotonic(&self) -> Duration {
        self.platform.monotonic()
    }

    fn wall(&self) -> std::time::SystemTime {
        self.platform.wall()
    }

    fn arm(
        &self,
        schedule: bead::Schedule,
        callback: bead::TimerCallback,
    ) -> Result<Arc<dyn bead::Timer>, bead::ProgrammerError> {
        if matches!(schedule, bead::Schedule::Once(after) if after == self.held) {
            let number = self.armed.fetch_add(1, Ordering::SeqCst);

            locked(&self.live).push((number, callback));

            return Ok(Arc::new(BeatingTimer {
                number,
                live: Arc::downgrade(&self.live),
            }));
        }

        self.platform.arm(schedule, callback)
    }
}

// a mounted fixture whose heartbeat beats on `clock`, each second
async fn beating_on(clock: &Arc<Beating>) -> TranscodingFixture {
    let shared: bead::SharedClock = Arc::<Beating>::clone(clock);

    started_with((
        |options: &mut HttpGatewayOptions| {
            options.clock = Some(shared);
            options.heartbeat = Some(Duration::from_secs(1));
        },
        false,
    ))
    .await
}

const RESULT_EVENT: &str = "event: result\nid: 1\ndata: {}\n\n";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn waits_for_a_stream_response_to_drain_before_writing_its_next_event() {
    // * a window of one, so that each notification taken is credited at once
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.window = Some(1);
        },
        false,
    ))
    .await;
    let reported = reported_by(&fixture);
    let credits = credits_of(&fixture);
    let mut body = mounted_answer(&fixture, watch_handed()).await.into_body();

    fixture.watched(2).await;
    rest(Duration::from_millis(50)).await;

    // * each event its own write, its credit held until its response took it
    assert_eq!(text_of_slice(&frame_of(&mut body).await), RESULT_EVENT);
    assert!(
        locked(&credits).iter().all(|end| *end < 2),
        "nothing credited before it was taken: {:?}",
        locked(&credits)
    );
    assert_eq!(
        text_of_slice(&frame_of(&mut body).await),
        "id: 2
data: {\"remaining\":2}

"
    );
    until(|| locked(&credits).iter().any(|end| *end >= 2)).await;
    assert_eq!(*locked(&reported), Vec::<String>::new());

    drop(body);
    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settles_every_held_write_once_its_response_drains() {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.window = Some(2);
            options.heartbeat = Some(bead::NEVER);
        },
        false,
    ))
    .await;
    let reported = reported_by(&fixture);
    let credits = credits_of(&fixture);
    let mut body = mounted_answer(&fixture, watch_handed()).await.into_body();

    fixture.watched(2).await;
    fixture.watched(1).await;
    rest(Duration::from_millis(50)).await;

    // nothing taken, nothing credited
    assert!(
        locked(&credits).iter().all(|end| *end < 4),
        "{:?}",
        locked(&credits)
    );

    let mut written = String::new();

    for _ in 0..3 {
        written.push_str(&text_of_slice(&frame_of(&mut body).await));
    }

    assert_eq!(
        written,
        "event: result\nid: 1\ndata: {}\n\nid: 2\ndata: {\"remaining\":2}\n\nid: 3\ndata: {\"remaining\":1}\n\n"
    );
    // * the response drained: each held write settled, its credit given
    until(|| locked(&credits).iter().any(|end| *end >= 4)).await;
    assert_eq!(*locked(&reported), Vec::<String>::new());

    drop(body);
    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn releases_a_stream_closed_while_its_response_waits_for_drainage() {
    let clock = Beating::shared(Duration::from_secs(1));
    let fixture = beating_on(&clock).await;
    let reported = reported_by(&fixture);
    let body = mounted_answer(&fixture, watch_handed()).await.into_body();

    // * its result unread, the response closes: its subscription and its heartbeat let go
    drop(body);
    until(|| fixture.memory.clients().is_empty()).await;
    until(|| clock.live() == 0).await;
    fixture.watched(2).await;
    clock.fire();
    assert_eq!(*locked(&reported), Vec::<String>::new());

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn drops_a_late_notification_after_an_unreadable_notification_starts_ending_its_stream() {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            let edges = route_named("echoEdges").result().clone();

            options.window = Some(1);
            options.routes = changed_routes(
                &options.routes,
                ("watch", &|route| notifying(route, edges.clone())),
            );
        },
        false,
    ))
    .await;
    let reported = reported_by(&fixture);
    let mut body = mounted_answer(&fixture, watch_handed()).await.into_body();
    let first = frame_of(&mut body).await;

    // a Tick of 1, 08 01, which no reader of Edges takes: its failure written, and held unread
    fixture.watched(1).await;
    until(|| !locked(&reported).is_empty()).await;
    // then a Tick of 0, no byte, which one takes: late, dropped
    fixture.watched(0).await;
    rest(Duration::from_millis(50)).await;

    let mut written = text_of_slice(&first);

    loop {
        match frame_of(&mut body).await {
            Framed::Slice(bytes) => written.push_str(&String::from_utf8_lossy(&bytes)),
            Framed::Ended => break,
            Framed::Cut => panic!("its body cut"),
        }
    }

    assert_eq!(
        written,
        format!("{RESULT_EVENT}event: failure\nid: 2\ndata: {UNDECODABLE_502}\n\n")
    );
    assert_eq!(locked(&reported).len(), 1, "{:?}", locked(&reported));
    until(|| fixture.memory.clients().is_empty()).await;

    fixture.dispose().await.expect("disposed");
}

// transcoding 10.2
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paces_every_response_body_and_reports_its_send_bound() {
    for kind in ["answer", "problem", "document", "event"] {
        let fixture = started_with((
            |options: &mut HttpGatewayOptions| {
                options.heartbeat = Some(bead::NEVER);
                options.maximum_exchanges = Some(1);
                options.maximum_connections = Some(1);
                options.minimum_send_bytes_per_second = Some(1_000_000);
                options.send_grace_period = Some(Duration::from_millis(1));
            },
            false,
        ))
        .await;
        let reported = reported_by(&fixture);
        let response = mounted_answer(&fixture, kind_handed(kind)).await;

        assert_eq!(
            response.status(),
            if kind == "problem" { 404 } else { 200 },
            "{kind}"
        );

        // * its first slice handed, never taken: past its deadline, its body is cut
        let mut body = response.into_body();

        until(|| !locked(&reported).is_empty()).await;
        assert_eq!(frame_of(&mut body).await, Framed::Cut, "{kind}");
        drop(body);
        until(|| fixture.memory.clients().is_empty()).await;
        fixture.watched(2).await;

        // its place freed: the next exchange of its kind is answered
        let probe = mounted_answer(
            &fixture,
            kind_handed(if kind == "event" { "event" } else { "answer" }),
        )
        .await;

        assert_eq!(probe.status(), 200, "{kind}");

        let mut probed = probe.into_body();

        assert!(
            matches!(frame_of(&mut probed).await, Framed::Slice(_)),
            "{kind}: its first slice"
        );
        drop(probed);
        until(|| fixture.memory.clients().is_empty()).await;
        assert_eq!(
            *locked(&reported),
            [
                "the response is dropped: minimumSendBytesPerSecond 1000000 after sendGracePeriod 1ms"
            ],
            "{kind}"
        );

        fixture.dispose().await.expect("disposed");
    }
}

// the reason a response over HTTP/2 was reset for, its bytes read and their window never given back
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

// a `POST` of `json` to the procedure `path` over `session`, an event stream asked of `watch`
async fn http2_json(
    session: &h2::client::SendRequest<Bytes>,
    (path, json): (&str, String),
) -> h2::client::ResponseFuture {
    let mut ready = patience(PATIENCE, session.clone().ready())
        .await
        .expect("ready in time")
        .expect("a session");
    let mut request = http::Request::builder()
        .method("POST")
        .uri(format!("https://{HOST}/api/Transcoding/{path}"))
        .header("content-type", "application/json");

    if path == "watch" {
        request = request.header("accept", "text/event-stream");
    }

    let (response, mut sending) = ready
        .send_request(request.body(()).expect("a request"), false)
        .expect("sent");

    sending
        .send_data(Bytes::from(json), true)
        .expect("its body sent");

    response
}

// spec 15.12; transcoding 10.2
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_the_stream_of_an_answer_and_of_an_event_its_reader_leaves_unread_past_its_deadline_internal_error()
 {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
            options.minimum_send_bytes_per_second = Some(1_000_000);
            options.send_grace_period = Some(Duration::from_millis(200));
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    // ! a window of 1: at 0, hyper holds the piece it was given and hears no body fail, a row of
    // docs/support.md
    let session = http2_session_of(fixture.port, (1, 65_535)).await;

    for path in ["echo", "watch"] {
        let response = http2_json(&session, (path, "{}".to_owned())).await;

        assert_eq!(
            patience(PATIENCE, reason_of(response))
                .await
                .expect("reset in time"),
            Some(h2::Reason::INTERNAL_ERROR),
            "{path}"
        );
    }

    until(|| locked(&reported).len() == 2).await;
    assert_eq!(
        *locked(&reported),
        ["the response is dropped: minimumSendBytesPerSecond 1000000 after sendGracePeriod 200ms";
            2]
    );
    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.2: at a window of 0 hyper holds the slice it was given, and lets no body go
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn releases_over_http_2_the_place_and_the_connection_of_an_answer_and_of_an_event_lost_at_a_window_of_0_its_session_kept()
 {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
            options.minimum_send_bytes_per_second = Some(1_000_000);
            options.send_grace_period = Some(Duration::from_millis(200));
            options.maximum_exchanges_per_address = Some(1);
            options.maximum_connections_per_address = Some(1);
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let session = http2_session_of(fixture.port, (0, 65_535)).await;

    for (index, path) in ["echo", "watch"].into_iter().enumerate() {
        // ! kept: its client never opens its window, nor resets it
        let held = patience(
            PATIENCE,
            http2_json(&session, (path, "{}".to_owned())).await,
        )
        .await
        .expect("its head in time")
        .expect("its head");

        until(|| locked(&reported).len() == index.saturating_add(1)).await;

        // its Bead connection closed
        until(|| fixture.memory.clients().is_empty()).await;

        // its place freed: the next of its kind, on a session of its own, is answered
        let other = http2_session_of(fixture.port, (65_535, 65_535)).await;
        let next = patience(PATIENCE, http2_json(&other, (path, "{}".to_owned())).await)
            .await
            .expect("answered in time")
            .expect("answered");

        assert_eq!(next.status(), 200, "{path}: its place");
        drop((next, other));
        until(|| fixture.memory.clients().is_empty()).await;
        drop(held);
    }

    let last = patience(
        PATIENCE,
        http2_json(&session, ("echo", "{}".to_owned())).await,
    )
    .await
    .expect("answered in time")
    .expect("answered");

    assert_eq!(last.status(), 200, "its session kept past both");
    drop(last);
    fixture.dispose().await.expect("disposed");
}

// transcoding 10.2: at a window of 0 hyper holds the slice it was given, and hears no body fail
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn releases_over_http_2_the_place_of_a_stream_dropped_past_maximum_unsent_bytes_at_a_window_of_0()
 {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
            options.maximum_unsent_bytes = Some(200);
            options.heartbeat = Some(Duration::from_millis(20));
            options.maximum_connections_per_address = Some(1);
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    let session = http2_session_of(fixture.port, (0, 65_535)).await;
    // ! kept: its client never opens its window, nor resets it
    let held = patience(
        PATIENCE,
        http2_json(&session, ("watch", "{}".to_owned())).await,
    )
    .await
    .expect("its head in time")
    .expect("its head");

    until(|| !locked(&reported).is_empty()).await;
    assert_eq!(
        *locked(&reported),
        ["the response is dropped: maximumUnsentBytes 200 bytes"]
    );
    until(|| fixture.memory.clients().is_empty()).await;

    let other = http2_session_of(fixture.port, (65_535, 65_535)).await;
    let next = patience(
        PATIENCE,
        http2_json(&other, ("watch", "{}".to_owned())).await,
    )
    .await
    .expect("answered in time")
    .expect("answered");

    assert_eq!(next.status(), 200, "its place");
    drop((next, other, held));
    fixture.dispose().await.expect("disposed");
}

// spec 15.7; transcoding 10.2
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ends_at_its_stop_within_its_linger_an_http_2_session_whose_event_waits_at_a_window_of_0() {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
        },
        true,
    ))
    .await;
    let (session, session_ended) = http2_session_watched(fixture.port, (0, 65_535)).await;
    let held = patience(
        PATIENCE,
        http2_json(&session, ("watch", "{}".to_owned())).await,
    )
    .await
    .expect("its head in time")
    .expect("its head");

    rest(Duration::from_millis(200)).await;
    ended((&fixture.gateway, false)).await;
    // the 2 s of its close, a second of a platform's check and a margin
    patience(Duration::from_secs(4), session_ended)
        .await
        .expect("its session ended with its gateway's stop")
        .expect("watched");
    drop(held);
    fixture.dispose().await.expect("disposed");
}

// spec 15.7; transcoding 10.2: hyper holds what its client leaves unread, and hears no body fail
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ends_at_its_stop_an_http_1_1_connection_whose_client_reads_nothing_of_its_answer() {
    use tokio::io::AsyncWriteExt as _;

    // * at its default pace this document has days to be taken
    let document = Bytes::from(vec![b' '; held_by_loopback().await + 1_048_576]);
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.document = Some(document);
        },
        true,
    ))
    .await;
    let mut stalled = stalled_on(fixture.port).await;

    stalled
        .write_all(&line_octets(fixture.port, "GET /openapi.json HTTP/1.1"))
        .await
        .expect("its request");
    rest(Duration::from_millis(300)).await;
    ended((&fixture.gateway, false)).await;

    // * reading would free the socket: a write fails once its server let it go
    patience(Duration::from_secs(4), async {
        while stalled.write_all(b"x").await.is_ok() {
            rest(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("its connection ended with its gateway's stop");
    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.2; RFC 9113 §6.9.1
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_the_response_left_unread_past_its_deadline_and_keeps_one_that_waits_behind_it_for_their_session_s_window()
 {
    // a slice of the document takes 2.2 s at the rate, and the echo of 20,000 characters 0.7 s
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.tls = Some(bead::testing::tls::server_config().expect("the server's config"));
            options.document = Some(Bytes::from(vec![b' '; 1_048_576]));
            options.minimum_send_bytes_per_second = Some(30_000);
            options.send_grace_period = Some(Duration::from_millis(200));
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);
    // ! its streams' windows are wide, so what holds a response is its session's, 65,535 octets
    let session = http2_session_of(fixture.port, (8_388_608, 65_535)).await;
    let mut ready = patience(PATIENCE, session.clone().ready())
        .await
        .expect("ready in time")
        .expect("a session");
    let (first, _) = ready
        .send_request(
            http::Request::builder()
                .uri(format!("https://{HOST}/openapi.json"))
                .body(())
                .expect("a request"),
            true,
        )
        .expect("sent");

    // the first fills the session's window before the second is asked
    rest(Duration::from_millis(300)).await;

    let json = format!(r#"{{"aString":"{}"}}"#, letters('a', 20_000));
    let second = http2_json(&session, ("echo", json)).await;
    // its client lets the first go at its reset, which gives the session's window back
    let (reason, echoed) = tokio::join!(
        patience(Duration::from_secs(8), reason_of(first)),
        patience(Duration::from_secs(12), async {
            let response = second.await.expect("a response, its stream not reset");
            let mut body = response.into_body();
            let mut length = 0_usize;

            while let Some(data) = body.data().await {
                length = length.saturating_add(data.expect("its stream not reset").len());
            }

            length
        })
    );

    assert_eq!(
        reason.expect("reset in time"),
        Some(h2::Reason::INTERNAL_ERROR),
        "the first"
    );
    assert!(
        echoed.expect("read in time") > 20_000,
        "the second read whole"
    );
    assert_eq!(
        *locked(&reported),
        ["the response is dropped: minimumSendBytesPerSecond 30000 after sendGracePeriod 200ms"]
    );
    fixture.dispose().await.expect("disposed");
}

// spec 15.12; transcoding 10.2
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn keeps_a_client_that_reads_all_along_through_a_small_response_then_a_large_one_on_one_socket()
 {
    let document = Bytes::from(vec![b' '; 16_777_216]);
    let length = document.len();
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.document = Some(document);
            options.minimum_send_bytes_per_second = Some(5_000);
            options.send_grace_period = Some(Duration::from_secs(1));
        },
        true,
    ))
    .await;
    let reported = reported_by(&fixture);

    // the small one has 1 s, and a slice of the document 13 s. The client reads 300,000 bytes a
    // second for 5 s, then freely: the grace, a second of check, one of a platform's heartbeat and
    // the 2 s of 15.12
    let relay = SlowRelay::to(fixture.port, 300_000).await.expect("a relay");
    let exchange = opened(
        relay.port(),
        format!("POST /api/Transcoding/echo HTTP/1.1\r\nhost: {HOST}\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{{}}").as_bytes(),
    )
    .await;
    let small = exchange.response(PATIENCE).await.expect("the small one");

    assert_eq!(small.head.status, 200, "the small one");
    exchange.pass();
    exchange
        .write(format!("GET /openapi.json HTTP/1.1\r\nhost: {HOST}\r\n\r\n").as_bytes())
        .await
        .expect("the document asked");

    let (large, ()) = tokio::join!(exchange.response(Duration::from_secs(40)), async {
        rest(Duration::from_secs(5)).await;
        relay.free();
    });

    assert_eq!(
        large.map(|response| response.body.len()),
        Ok(length),
        "the document whole"
    );
    assert_eq!(*locked(&reported), Vec::<String>::new());

    drop(exchange);
    fixture.dispose().await.expect("disposed");
}

// transcoding 10.2
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bounds_an_accepted_slice_until_its_pending_bytes_are_flushed() {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.minimum_send_bytes_per_second = Some(1_000_000);
            options.send_grace_period = Some(Duration::from_millis(1));
        },
        false,
    ))
    .await;
    let reported = reported_by(&fixture);
    let bytes = Bytes::from(vec![b'a'; 3 * 65_536 + 7]);
    let mut body = mounted_answer(
        &fixture,
        handed(
            ("POST", "/api/Transcoding/raw"),
            (&["content-type: application/octet-stream"], bytes),
        ),
    )
    .await
    .into_body();
    let first = frame_of(&mut body).await;

    // * its first slice taken, the next one handed and never taken: past its deadline, cut
    assert!(
        matches!(&first, Framed::Slice(slice) if slice.len() == 65_521),
        "{first:?}"
    );
    until(|| !locked(&reported).is_empty()).await;
    assert_eq!(frame_of(&mut body).await, Framed::Cut);
    drop(body);
    until(|| fixture.memory.clients().is_empty()).await;
    assert_eq!(
        *locked(&reported),
        ["the response is dropped: minimumSendBytesPerSecond 1000000 after sendGracePeriod 1ms"]
    );

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stops_a_document_silently_when_its_client_goes_during_a_write() {
    // * hyper drops the body without saying why, so the gateway cannot tell a host's bug from its
    // client going, and reports none
    let document = Bytes::from(vec![b'a'; 2 * 65_536 + 7]);
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.document = Some(document);
        },
        false,
    ))
    .await;
    let reported = reported_by(&fixture);
    let mut body = mounted_answer(&fixture, kind_handed("document"))
        .await
        .into_body();
    let first = frame_of(&mut body).await;

    assert!(
        matches!(&first, Framed::Slice(slice) if slice.len() == 65_521),
        "{first:?}"
    );
    drop(body);
    rest(Duration::from_millis(50)).await;
    assert_eq!(*locked(&reported), Vec::<String>::new());

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn writes_whole_answers_and_documents_in_slices_of_at_most_64_kib() {
    let bytes = Bytes::from(vec![b'a'; 3 * 64 * 1_024 + 7]);

    for kind in ["answer", "document"] {
        let document = bytes.clone();
        let fixture = started_with((
            |options: &mut HttpGatewayOptions| {
                options.document = Some(document);
            },
            false,
        ))
        .await;
        let reported = reported_by(&fixture);
        let request = if kind == "document" {
            kind_handed("document")
        } else {
            handed(
                ("POST", "/api/Transcoding/raw"),
                (&["content-type: application/octet-stream"], bytes.clone()),
            )
        };
        let response = mounted_answer(&fixture, request).await;

        assert_eq!(response.status(), 200, "{kind}");

        let mut body = response.into_body();
        let mut written = Vec::new();
        let mut sizes = Vec::new();

        while let Framed::Slice(slice) = frame_of(&mut body).await {
            sizes.push(slice.len());
            written.extend_from_slice(&slice);
        }

        assert_eq!(written, bytes, "{kind}");
        assert_eq!(sizes, [65_521, 65_521, 65_521, 52], "{kind}");
        assert_eq!(*locked(&reported), Vec::<String>::new(), "{kind}");

        fixture.dispose().await.expect("disposed");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stops_heartbeats_after_their_write_loses_its_response() {
    let clock = Beating::shared(Duration::from_secs(1));
    let fixture = beating_on(&clock).await;
    let reported = reported_by(&fixture);
    let mut body = mounted_answer(&fixture, watch_handed()).await.into_body();

    assert_eq!(text_of_slice(&frame_of(&mut body).await), RESULT_EVENT);

    // * its heartbeat writes its comment, and its host lets the response go before it takes it
    until(|| clock.live() == 1).await;
    clock.fire();
    drop(body);
    until(|| fixture.memory.clients().is_empty()).await;

    // its heartbeat stopped: no timer live, nothing more written
    until(|| clock.live() == 0).await;
    clock.fire();
    fixture.watched(2).await;
    assert_eq!(*locked(&reported), Vec::<String>::new());

    fixture.dispose().await.expect("disposed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn writes_its_comment_a_heartbeat_after_its_last_write_and_none_while_writes_go() {
    let clock = Beating::shared(Duration::from_secs(1));
    let fixture = beating_on(&clock).await;
    let mut body = mounted_answer(&fixture, watch_handed()).await.into_body();

    assert_eq!(text_of_slice(&frame_of(&mut body).await), RESULT_EVENT);

    // * each write arms its heartbeat again, the one before it taken away: one live at a time,
    // a heartbeat after the last write. ! A write is read before it arms: until then, the one live is
    // the one before it, about to be taken away
    for (written, remaining) in [(1, 2), (2, 1)] {
        until(|| clock.beats_since(written)).await;
        fixture.watched(remaining).await;
        assert_eq!(
            text_of_slice(&frame_of(&mut body).await),
            format!(
                "id: {}\ndata: {{\"remaining\":{remaining}}}\n\n",
                4 - remaining
            )
        );
    }

    until(|| clock.beats_since(3)).await;
    assert_eq!(frame_now(&mut body), None, "no comment while writes go");
    clock.fire();
    assert_eq!(text_of_slice(&frame_of(&mut body).await), ":\n");

    drop(body);
    fixture.dispose().await.expect("disposed");
}

// ── Its idle sockets ──────────────────────────────────────────────────────────

// the headers timeout the tests of an idle socket's end run, and where that end falls from where
// its count starts: none before its floor, one within its ceiling (spec 15.12)
const IDLE_TIMEOUT: Duration = Duration::from_millis(1_000);
const IDLE_FLOOR: Duration = Duration::from_millis(900);
const IDLE_CEILING: Duration = Duration::from_millis(5_000);

// a gateway of the file's defaults on its own listener, its headers timeout the idle tests', under
// the fixture's TLS where `is_tls`
async fn idle_gateway(is_tls: bool) -> TranscodingFixture {
    started_with((
        move |options: &mut HttpGatewayOptions| {
            options.headers_timeout = Some(IDLE_TIMEOUT);

            if is_tls {
                options.tls =
                    Some(bead::testing::tls::server_config().expect("the server's config"));
            }
        },
        true,
    ))
    .await
}

// reads `stream` until its end, within twice the patience: how long that end took from `from`,
// none when it never came, and what was read before it
async fn idle_end_of<S: tokio::io::AsyncRead + Unpin>(
    stream: &mut S,
    from: bead::testing::Instant,
) -> (Option<Duration>, Vec<u8>) {
    use tokio::io::AsyncReadExt as _;

    let mut came = Vec::new();
    let mut buffer = vec![0_u8; 16_384];
    let ended = patience(PATIENCE.saturating_mul(2), async {
        while let Ok(count) = stream.read(&mut buffer).await
            && count > 0
        {
            came.extend_from_slice(&buffer[..count]);
        }
    })
    .await;

    (ended.ok().map(|()| from.elapsed()), came)
}

// an idle socket's end, `took` past where its count started: none before its floor, one within
// its ceiling
fn assert_idle_end(took: Option<Duration>, what: &str) {
    assert!(took.is_some(), "{what}: no end within patience");

    let took = took.unwrap_or_default();

    assert!(
        took >= IDLE_FLOOR,
        "{what}: ended {took:?} in, before {IDLE_FLOOR:?}"
    );
    assert!(
        took <= IDLE_CEILING,
        "{what}: ended {took:?} in, past {IDLE_CEILING:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closes_a_kept_alive_socket_idle_past_headers_timeout_at_its_own_listener_without_another_response()
 {
    use tokio::io::AsyncReadExt as _;

    let fixture = idle_gateway(false).await;
    let port = fixture.port;
    // * a request that keeps its socket, the document's
    let mut socket = sent(
        port,
        format!("GET /openapi.json HTTP/1.1\r\nhost: {HOST}:{port}\r\n\r\n").as_bytes(),
    )
    .await;
    let mut reader = bead::testing::wire::ResponseReader::new();
    let mut buffer = vec![0_u8; 16_384];

    patience(PATIENCE, async {
        while reader.response().is_none() && reader.failed().is_none() {
            match socket.read(&mut buffer).await {
                Ok(0) | Err(_) => reader.end(),
                Ok(count) => reader.feed(&buffer[..count]),
            }
        }
    })
    .await
    .expect("answered in time");
    assert_eq!(
        reader.response().map(|response| response.head.status),
        Some(200),
        "its document"
    );

    let mut came = reader.take_rest();
    let (took, rest) = idle_end_of(&mut socket, bead::testing::Instant::now()).await;

    came.extend_from_slice(&rest);
    assert_idle_end(took, "kept alive, idle");
    assert!(came.is_empty(), "no second response");

    fixture.dispose().await.expect("disposed");
}

// spec 15.12
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn holds_a_kept_alive_socket_at_its_own_listener_to_keep_alive_timeout_and_one_silent_from_its_open_to_headers_timeout()
 {
    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.headers_timeout = Some(Duration::from_secs(10));
            options.keep_alive_timeout = Some(IDLE_TIMEOUT);
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let mut silent = sent(port, b"").await;
    let mut kept = sent(
        port,
        format!("GET /openapi.json HTTP/1.1\r\nhost: {HOST}:{port}\r\n\r\n").as_bytes(),
    )
    .await;
    let (took, came) = idle_end_of(&mut kept, bead::testing::Instant::now()).await;

    assert_idle_end(took, "kept alive");
    assert_eq!(
        String::from_utf8_lossy(&came).matches("HTTP/1.1 ").count(),
        1,
        "its document alone"
    );
    rest(Duration::from_millis(4_500)).await;

    // the other, open past its keep-alive timeout, takes its first request
    let ended = {
        use tokio::io::AsyncWriteExt as _;

        silent
            .write_all(
                format!(
                    "GET /openapi.json HTTP/1.1\r\nhost: {HOST}:{port}\r\nconnection: close\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .expect("written");
        idle_end_of(&mut silent, bead::testing::Instant::now())
            .await
            .1
    };

    assert!(ended.starts_with(b"HTTP/1.1 200"), "still open");
    fixture.dispose().await.expect("disposed");
}

// spec 15.12
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gives_a_head_begun_behind_the_answer_to_a_call_with_a_body_its_headers_timeout_at_its_own_listener()
 {
    use tokio::io::AsyncWriteExt as _;

    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.headers_timeout = Some(Duration::from_secs(6));
            options.keep_alive_timeout = Some(IDLE_TIMEOUT);
            options.timeout = Some(Duration::from_secs(1));
        },
        true,
    ))
    .await;
    let port = fixture.port;
    let mut socket = sent(
        port,
        format!(
            "POST /api/Transcoding/hang HTTP/1.1\r\nhost: {HOST}:{port}\r\n{JSON}\r\ncontent-length: 2\r\n\r\n{{}}"
        )
        .as_bytes(),
    )
    .await;

    until(|| fixture.counts.hanging.load(Ordering::SeqCst) == 1).await;
    socket
        .write_all(b"GET /v1/books/2 HTTP")
        .await
        .expect("written");
    read_until(&mut socket, "HTTP/1.1 504").await;

    let (took, came) = idle_end_of(&mut socket, bead::testing::Instant::now()).await;

    assert!(
        String::from_utf8_lossy(&came).contains("HTTP/1.1 408"),
        "its head never whole: {:?}",
        String::from_utf8_lossy(&came)
    );
    // past its keep-alive timeout, 15.12's 2 seconds, a platform's check and a second more
    assert!(
        took.is_some_and(|took| took > Duration::from_secs(5)),
        "{took:?} in"
    );
    fixture.dispose().await.expect("disposed");
}

// HTTP/2's connection preface, and an empty SETTINGS frame (RFC 9113 §3.4, §6.5)
const PREFACE: &[u8] = b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n";
const SETTINGS: &[u8] = &[0, 0, 0, 0x4, 0, 0, 0, 0, 0];

// a socket under the fixture's TLS to the gateway on `port` offering h2, `written` written on it
// once secured, read until its end: how long that end took from its secure connect
async fn secure_end_on(port: u16, written: &'static [&'static [u8]]) -> Option<Duration> {
    use tokio::io::AsyncWriteExt as _;

    let mut config = rustls::ClientConfig::clone(
        &bead::testing::tls::client_config().expect("the client's config"),
    );

    config.alpn_protocols = vec![b"h2".to_vec()];

    let socket = tokio::net::TcpStream::connect(address_of(port))
        .await
        .expect("a socket to the gateway");
    let mut secured = tokio_rustls::TlsConnector::from(Arc::new(config))
        .connect(
            rustls::pki_types::ServerName::try_from(HOST.to_owned()).expect("a name"),
            socket,
        )
        .await
        .expect("its handshake");
    let from = bead::testing::Instant::now();

    for bytes in written {
        secured.write_all(bytes).await.expect("written");
    }

    idle_end_of(&mut secured, from).await.0
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ends_an_http_2_session_at_its_own_listener_that_reads_no_request_s_head_within_headers_timeout()
 {
    let fixture = idle_gateway(true).await;
    // * each watched from its own secure connect, both at once
    let silent = bead::testing::spawn(secure_end_on(fixture.port, &[]));
    let settled = bead::testing::spawn(secure_end_on(fixture.port, &[PREFACE, SETTINGS]));

    assert_idle_end(silent.await.expect("watched"), "no preface");
    assert_idle_end(settled.await.expect("watched"), "no head");

    fixture.dispose().await.expect("disposed");
}

// ── Its stop ──────────────────────────────────────────────────────────────────

// three exchanges under way at a gateway, each on a socket of its own: a call that waits, a stream
// with one event sent, and a request whose body has one byte to come, its 100 read
struct UnderWay {
    call: tokio::net::TcpStream,
    stream: tokio::net::TcpStream,
    late: tokio::net::TcpStream,
}

async fn under_way_on((fixture, port): (&TranscodingFixture, u16)) -> UnderWay {
    use tokio::io::AsyncWriteExt as _;

    let asked = |path: &str, (field, body): (&str, &str)| {
        format!(
            "POST /api/Transcoding/{path} HTTP/1.1\r\nhost: {HOST}:{port}\r\n{JSON}\r\ncontent-length: 2\r\n{field}\r\n{body}"
        )
        .into_bytes()
    };
    let call = sent(port, &asked("hang", ("", "{}"))).await;
    let mut stream = sent(
        port,
        &asked("watch", ("accept: text/event-stream\r\n", "{}")),
    )
    .await;
    let mut late = sent(port, &asked("echo", ("expect: 100-continue\r\n", ""))).await;

    read_until(&mut stream, "event: result\nid: 1\n").await;
    read_until(&mut late, "HTTP/1.1 100 Continue\r\n\r\n").await;
    late.write_all(b"{").await.expect("its first byte written");
    until(|| fixture.counts.hanging.load(Ordering::SeqCst) == 1).await;

    UnderWay { call, stream, late }
}

// what `socket` still brings, to its close or its reset
async fn read_to_cut(socket: &mut tokio::net::TcpStream) -> String {
    use tokio::io::AsyncReadExt as _;

    let mut buffer = vec![0_u8; 4_096];
    let mut read = Vec::new();

    patience(PATIENCE, async {
        while let Ok(count) = socket.read(&mut buffer).await
            && count > 0
        {
            read.extend_from_slice(&buffer[..count]);
        }
    })
    .await
    .expect("its connection closed in time");

    String::from_utf8_lossy(&read).into_owned()
}

// each exchange of `under_way_on` ended unanswered, its connection closed: no last chunk of the
// stream's, and no event of a failure
async fn assert_cut(mut under_way: UnderWay) {
    assert_eq!(read_to_cut(&mut under_way.call).await, "", "the call");
    assert_eq!(read_to_cut(&mut under_way.late).await, "", "the late body");

    let stream = read_to_cut(&mut under_way.stream).await;

    assert!(
        !stream.contains("event: failure") && !stream.ends_with("0\r\n\r\n"),
        "the stream: {stream}"
    );
}

async fn ended((gateway, is_disposing): (&bead::HttpGateway, bool)) {
    let ending = if is_disposing {
        gateway.dispose()
    } else {
        gateway.stop()
    };

    patience(PATIENCE, ending)
        .await
        .expect("ended in time")
        .expect("ended");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ends_at_its_stop_each_exchange_its_application_routes_to_it_its_listener_never_started() {
    use tokio::io::AsyncWriteExt as _;

    for is_disposing in [false, true] {
        let fixture = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
        // one connection a call
        let drawn = drawn_by(&fixture);
        let port = mounted_on(fixture.gateway.clone(), false).await;
        let mut under_way = under_way_on((&fixture, port)).await;

        ended((&fixture.gateway, is_disposing)).await;
        rest(Duration::from_millis(900)).await;
        // * its connection was cut: a write it refuses says so too
        under_way.late.write_all(b"}").await.ok();
        assert_cut(under_way).await;
        until(|| fixture.counts.cancelled.load(Ordering::SeqCst) == 1).await;
        // * past every platform's one-second check: a call of the late body would be made by now
        rest(Duration::from_millis(2_500)).await;
        assert_eq!(drawn.count.load(Ordering::SeqCst), 2, "{is_disposing}");

        // its application's listener goes on, and what it routes to the gateway is answered
        let after = posted(
            port,
            &Post {
                path: "/api/Transcoding/echo",
                fields: &[],
                body: "{}",
            },
        )
        .await;

        assert_eq!((after.head.status, text_of(&after)), (200, "{}".to_owned()));
        fixture.dispose().await.expect("disposed");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resets_over_http_2_at_its_stop_the_stream_of_each_exchange_its_application_routes_to_it_internal_error()
 {
    let fixture = started_with((|_: &mut HttpGatewayOptions| {}, false)).await;
    let port = mounted_on(fixture.gateway.clone(), true).await;
    let session = plain_http2_session(port).await;
    let mut asked = Vec::new();

    for (path, accept) in [("hang", "application/json"), ("watch", "text/event-stream")] {
        let request = http::Request::builder()
            .method("POST")
            .uri(format!("http://{HOST}:{port}/api/Transcoding/{path}"))
            .header("content-type", "application/json")
            .header("accept", accept)
            .body(())
            .expect("a request");
        let mut ready = session.clone().ready().await.expect("its session");
        let (response, mut sending) = ready.send_request(request, false).expect("sent");

        sending
            .send_data(Bytes::from_static(b"{}"), true)
            .expect("its body sent");
        asked.push(response);
    }

    let stream = asked.pop().expect("the stream");
    let call = asked.pop().expect("the call");
    let mut events = patience(PATIENCE, stream)
        .await
        .expect("its head in time")
        .expect("its head")
        .into_body();
    let first = patience(PATIENCE, events.data())
        .await
        .expect("its first event in time")
        .expect("its first event")
        .expect("read");

    assert!(first.starts_with(b"event: result\nid: 1\n"));
    until(|| fixture.counts.hanging.load(Ordering::SeqCst) == 1).await;
    ended((&fixture.gateway, false)).await;

    // * each read fails: `NO_ERROR` would end it as a whole answer does
    assert_eq!(
        cut_of(&mut events).await,
        Some(h2::Reason::INTERNAL_ERROR),
        "the stream"
    );

    let reason = match patience(PATIENCE, call).await.expect("ended in time") {
        Ok(response) => cut_of(&mut response.into_body()).await,
        Err(error) => error.reason(),
    };

    assert_eq!(reason, Some(h2::Reason::INTERNAL_ERROR), "the call");
    fixture.dispose().await.expect("disposed");
}

// what a body's read fails by; none where it ends whole
async fn cut_of(received: &mut h2::RecvStream) -> Option<h2::Reason> {
    patience(PATIENCE, async {
        while let Some(data) = received.data().await {
            if let Err(error) = data {
                return error.reason();
            }
        }

        None
    })
    .await
    .expect("ended in time")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ends_at_its_stop_each_exchange_under_way_on_its_own_listener_and_half_a_head_an_answer_already_whole_still_read_whole()
 {
    for is_disposing in [false, true] {
        let document = letters('a', 200);
        let given = Bytes::from(document.clone());
        let fixture = started_with((
            |options: &mut HttpGatewayOptions| {
                options.document = Some(given);
            },
            true,
        ))
        .await;
        let port = fixture.port;
        let under_way = under_way_on((&fixture, port)).await;
        let mut half = sent(port, b"POST /api/Transcoding/echo HTTP/1.1\r\nhost: 127").await;
        let mut whole = sent(
            port,
            format!("GET /openapi.json HTTP/1.1\r\nhost: {HOST}:{port}\r\n\r\n").as_bytes(),
        )
        .await;

        // its answer waits in its client's socket, unread
        patience(PATIENCE, whole.readable())
            .await
            .expect("answered in time")
            .expect("its socket");
        // * within `PATIENCE`, 5 s
        ended((&fixture.gateway, is_disposing)).await;
        assert_cut(under_way).await;
        assert_eq!(read_to_cut(&mut half).await, "", "half a head");
        rest(Duration::from_millis(200)).await;

        let read = read_to_cut(&mut whole).await;
        let (head, body) = read.split_once("\r\n\r\n").expect("its head");

        assert!(head.starts_with("HTTP/1.1 200 OK\r\n"), "{head}");
        assert_eq!(body, document, "{is_disposing}");
        fixture.dispose().await.expect("disposed");
    }
}

// transcoding 10.2: a stop cuts a response its gateway still writes, and lets one given whole be read
// ! on one thread: no turn runs between the last slice taken and what is read of it
#[tokio::test]
async fn ends_an_answer_of_several_slices_with_its_last_one_so_that_no_stop_cuts_it_once_it_is_taken_whole()
 {
    const LENGTH: usize = 200_000;

    let fixture = started_with((
        |options: &mut HttpGatewayOptions| {
            options.document = Some(Bytes::from(vec![b' '; LENGTH]));
        },
        false,
    ))
    .await;
    let mut request = http::Request::new(Handed(Vec::new()));

    *request.uri_mut() = "/openapi.json".parse().expect("a target");
    request
        .headers_mut()
        .insert("host", http::HeaderValue::from_static("127.0.0.1"));

    let mut body = patience(PATIENCE, fixture.gateway.answer(request, None))
        .await
        .expect("answered in time")
        .into_body();
    let mut taken = 0_usize;

    while taken < LENGTH {
        let next = poll_fn(|context| Pin::new(&mut body).poll_frame(context));
        let frame = patience(PATIENCE, next)
            .await
            .expect("its slice in time")
            .expect("a slice")
            .expect("no cut");

        taken = taken.saturating_add(frame.into_data().expect("its bytes").len());
    }

    assert!(body.is_end_stream(), "ended as its last slice is taken");
    drop(body);
    fixture.dispose().await.expect("disposed");
}
