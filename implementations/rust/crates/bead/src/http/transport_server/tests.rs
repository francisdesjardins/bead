//! The HTTP transport server, the twin of `http-transport-server.test.ts` and
//! `HttpTransportServerTests`: its connections, its exchanges and their ends, its refusals, its
//! bounds and its options.

use core::sync::atomic::Ordering;
use core::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use super::*;
use crate::envelope::constants::{EnvelopeKind, RESERVATION};
use crate::http::peer::Told as Heard;
use crate::http::peer::*;
use crate::http::server_fields::{AFTER_HEADER, WAIT_HEADER};
use crate::router::types::LIMIT_DEFAULTS;
use crate::testing::wire::{ResponseReader, text_of_latin1};
use crate::testing::{Instant, SteppingClock, patience, rest};

mod life;
mod listens;
mod over_tls;
mod tls_wire;

// what a server answers: its status, and its refusal where it is one
type Answered = (u16, Option<&'static str>);

const PATH_UNKNOWN: Answered = (404, Some(HTTP_REFUSALS.path));

// a pathname, a target's path, and what its server answers there, as every side's twin plays it
const PATHS_ANSWERED: [(&str, &str, Answered); 18] = [
    ("/bead path", "/bead%20path", (201, None)),
    ("a/../bead", "/bead", (201, None)),
    ("bead|path", "/bead%7Cpath", (201, None)),
    ("bead|path", "/bead|path", PATH_UNKNOWN),
    ("bead[path]", "/bead%5Bpath%5D", (201, None)),
    ("bead[path]", "/bead[path]", PATH_UNKNOWN),
    ("bead[path]", "/bead%5bpath%5d", PATH_UNKNOWN),
    ("bead%", "/bead%25", (201, None)),
    ("bead%", "/bead%", PATH_UNKNOWN),
    ("bead%", "/bead%2525", PATH_UNKNOWN),
    ("bead%zz", "/bead%zz", PATH_UNKNOWN),
    ("/bead", "/b%65ad", PATH_UNKNOWN),
    ("/bead%41path", "/bead%41path", (201, None)),
    ("/bead%41path", "/beadApath", PATH_UNKNOWN),
    ("/bead%7cpath", "/bead%7cpath", (201, None)),
    ("/bead%7cpath", "/bead%7Cpath", PATH_UNKNOWN),
    ("/a%2fb", "/a/b", PATH_UNKNOWN),
    ("/b", "/a/%2e%2e/b", PATH_UNKNOWN),
];

// * hyper cuts a target at its #, so a raw one never reaches a path that writes %23
const FRAGMENTS_ANSWERED: [(&str, &str, Answered); 2] = [
    ("/a#b", "/a%23b", (201, None)),
    ("/a#b", "/a#b", PATH_UNKNOWN),
];

// spec 15.40; RFC 3986 §6.2.1
#[tokio::test]
async fn answers_at_the_path_its_pathname_writes_octet_for_octet() {
    for (pathname, target, answer) in PATHS_ANSWERED.into_iter().chain(FRAGMENTS_ANSWERED) {
        let started = started(&HttpTransportServerOptions {
            pathname: Some(pathname.to_owned()),
            ..HttpTransportServerOptions::default()
        })
        .await;
        let request = head_of(
            ("POST", target),
            (
                started.port,
                &[
                    &format!("Content-Type: {BEAD_MEDIA_TYPE}"),
                    "Content-Length: 0",
                ],
            ),
        );
        let answered = raw_answer_of(started.port, request.as_bytes()).await;

        assert_eq!(
            (answered.status, answered.refusal.as_deref()),
            answer,
            "{pathname:?}, {target:?}"
        );
        started.stop().await;
    }
}

// spec 15.40 and 7.7
#[tokio::test]
async fn refuses_as_it_is_built_a_pathname_whose_path_holds_00_naming_it_escaped() {
    for (pathname, words) in [
        (
            "/a\u{0}b",
            "the pathname \"/a\\u0000b\" writes a path that holds %00, which no Bead server takes",
        ),
        (
            "/a%00b",
            "the pathname \"/a%00b\" writes a path that holds %00, which no Bead server takes",
        ),
    ] {
        let refused = HttpTransportServer::new(&HttpTransportServerOptions {
            pathname: Some(pathname.to_owned()),
            ..HttpTransportServerOptions::default()
        })
        .expect_err(pathname);

        assert_eq!(refused.message(), words, "{pathname:?}");
    }
}

#[tokio::test]
async fn refuses_431_a_head_past_16_kib_its_request_line_among_it_or_past_100_fields_over_http() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let padding = core::iter::repeat_n('x', 16_384).collect::<String>();
    let large = format!("X-Large: {padding}");
    let long_target = format!("/{padding}");
    let fields = (0..101)
        .map(|number| format!("X-{number}: x"))
        .collect::<Vec<_>>();
    let counted = fields.iter().map(String::as_str).collect::<Vec<_>>();

    for request in [
        head_of(("POST", "/bead"), (port, &[&large])),
        head_of(("POST", &long_target), (port, &[])),
        head_of(("POST", "/bead"), (port, &counted)),
    ] {
        let answer = raw_answer_of(port, request.as_bytes()).await;

        assert_eq!((answer.status, answer.refusal), (431, None), "unmarked");
    }
    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    assert!(
        started.recorder.told().refusals.is_empty(),
        "the parser's alone"
    );
    started.stop().await;
}

#[tokio::test]
async fn refuses_an_extension_method_on_the_wire_405_method_refused() {
    let started = started(&HttpTransportServerOptions::default()).await;

    for method in ["BEAD", "get"] {
        let request = head_of((method, "/bead"), (started.port, &[]));
        let answer = raw_answer_of(started.port, request.as_bytes()).await;

        assert_eq!(
            (answer.status, answer.refusal),
            (405, Some(HTTP_REFUSALS.method.to_owned())),
            "{method}"
        );
    }
    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    started.stop().await;
}

// a method is a case-sensitive token (RFC 9110 §9.1): `get` is none of the methods it takes
#[tokio::test]
async fn refuses_lowercase_methods_on_the_wire_405_method_refused() {
    let started = started(&HttpTransportServerOptions {
        origins: Some(vec![PAGE.to_owned()]),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let fields = [
        format!("Origin: {PAGE}"),
        "Access-Control-Request-Method: POST".to_owned(),
        "Content-Length: 0".to_owned(),
    ];
    let fields: Vec<&str> = fields.iter().map(String::as_str).collect();

    for method in ["get", "post", "delete", "head", "options"] {
        let request = head_of((method, "/bead"), (started.port, &fields));
        let answer = raw_answer_of(started.port, request.as_bytes()).await;

        assert_eq!(
            (answer.status, answer.refusal),
            (405, Some(HTTP_REFUSALS.method.to_owned())),
            "{method}"
        );
        assert_eq!(
            answer.fields.get("allow").map(String::as_str),
            Some("GET, POST, DELETE"),
            "{method}: what it takes"
        );
    }

    let refusals = started.recorder.refusals(5).await;

    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    assert_eq!(
        refusals
            .iter()
            .map(|refusal| (refusal.status, refusal.reason.as_str()))
            .collect::<Vec<_>>(),
        [(405, HTTP_REFUSALS.method); 5],
        "each refusal told"
    );
    started.stop().await;
}

#[tokio::test]
async fn closes_without_a_response_an_http_2_preface_where_http_1_1_alone_is_served() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let mut socket = RawSocket::on(started.port).await;

    socket
        .write(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n")
        .await
        .unwrap();
    assert!(socket.ended(PATIENCE).await, "its socket closed");
    assert!(socket.reader.head().is_none(), "nothing answered");
    assert!(
        started.recorder.told().connections.is_empty(),
        "nothing drawn"
    );
    started.stop().await;
}

// the headers timeout the tests of an idle socket's end run, and where that end falls from where
// its count starts: none before its floor, one within its ceiling
const IDLE_TIMEOUT: Duration = Duration::from_millis(1_000);
const IDLE_FLOOR: Duration = Duration::from_millis(900);
const IDLE_CEILING: Duration = Duration::from_millis(5_000);
// a kept-alive socket's idle close, from its answer: within spec 15.12's 2 seconds past
// `IDLE_TIMEOUT`
const KEPT_ALIVE_CEILING: Duration = Duration::from_millis(3_000);

// reads `stream` until its end, within the patience: how long that end took from `from`, none
// when it never came, and what was read before it
async fn end_of<S: AsyncRead + Unpin>(
    stream: &mut S,
    from: Instant,
) -> (Option<Duration>, Vec<u8>) {
    let mut came = Vec::new();
    let mut chunk = [0_u8; 4_096];
    let ended = patience(PATIENCE, async {
        loop {
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(count) => came.extend_from_slice(&chunk[..count]),
            }
        }
    })
    .await;

    (ended.ok().map(|()| from.elapsed()), came)
}

// an idle socket's end, `took` past where its count started: none before its floor, one within
// its ceiling
fn assert_idle_end(took: Option<Duration>, what: &str) {
    let took = took.unwrap_or_else(|| panic!("{what}: no end within patience"));

    assert!(
        took >= IDLE_FLOOR,
        "{what}: ended {took:?} in, before {IDLE_FLOOR:?}"
    );
    assert!(
        took <= IDLE_CEILING,
        "{what}: ended {took:?} in, past {IDLE_CEILING:?}"
    );
}

// reads `stream` into `reader` until its response is whole, within the patience
async fn read_answer<S: AsyncRead + Unpin>(
    stream: &mut S,
    reader: &mut ResponseReader,
) -> crate::testing::wire::Response {
    let mut chunk = [0_u8; 4_096];

    patience(PATIENCE, async {
        while reader.response().is_none() && reader.failed().is_none() {
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => reader.end(),
                Ok(count) => reader.feed(&chunk[..count]),
            }
        }
    })
    .await
    .expect("a response within patience");

    reader.response().cloned().expect("a response read whole")
}

// writes a connect on `stream`, reads its 201, then on until its end: how long that end took from
// the answer, and what came after it
async fn idle_past_answer<S: AsyncRead + AsyncWrite + Unpin>(
    (stream, port): (&mut S, u16),
) -> (Option<Duration>, Vec<u8>) {
    let mut reader = ResponseReader::new();

    stream
        .write_all(&Post::default().request(port))
        .await
        .unwrap();
    assert_eq!(
        read_answer(stream, &mut reader).await.head.status,
        201,
        "drawn"
    );

    let mut came = reader.take_rest();
    let (took, rest) = end_of(stream, Instant::now()).await;

    came.extend_from_slice(&rest);

    (took, came)
}

#[tokio::test]
async fn closes_a_kept_alive_socket_idle_past_headers_timeout_without_another_response() {
    for is_tls in [false, true] {
        let what = if is_tls { "under TLS" } else { "in clear" };
        let started = started(&HttpTransportServerOptions {
            headers_timeout: Some(IDLE_TIMEOUT),
            tls: is_tls.then(|| crate::testing::tls::server_config().unwrap()),
            ..HttpTransportServerOptions::default()
        })
        .await;
        let (took, came) = if is_tls {
            let mut stream = tls_wire::secured(started.port, tls_wire::HTTP_1_1).await;

            idle_past_answer((&mut stream, started.port)).await
        } else {
            let mut socket = TcpStream::connect((HOST, started.port)).await.unwrap();

            idle_past_answer((&mut socket, started.port)).await
        };

        assert_idle_end(took, what);
        assert!(
            took.is_some_and(|took| took <= KEPT_ALIVE_CEILING),
            "{what}: ended {took:?} in, past {KEPT_ALIVE_CEILING:?}"
        );
        assert!(came.is_empty(), "{what}: no second response");
        started.stop().await;
    }
}

#[tokio::test]
async fn answers_408_a_head_begun_late_in_a_kept_alive_socket_s_idle_span_that_does_not_come_whole_within_headers_timeout()
 {
    let started = started(&HttpTransportServerOptions {
        headers_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let (mut reading, mut writing) = TcpStream::connect((HOST, port)).await.unwrap().into_split();
    let mut reader = ResponseReader::new();

    writing
        .write_all(&Post::default().request(port))
        .await
        .unwrap();
    assert_eq!(
        read_answer(&mut reading, &mut reader).await.head.status,
        201,
        "drawn"
    );

    let mut next = ResponseReader::new();

    next.feed(&reader.take_rest());
    rest(Duration::from_millis(800)).await;

    // * its next head's first byte 800 ms past the answer, then a byte each 300 ms, written on
    // whatever the server made of them
    let head = format!(
        "POST /bead HTTP/1.1\r\nHost: {HOST}:{port}\r\nContent-Type: {BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n"
    );
    let begun = Instant::now();
    let dripping = crate::testing::spawn(async move {
        for byte in head.into_bytes() {
            writing.write_all(&[byte]).await.ok();
            rest(Duration::from_millis(300)).await;
        }
    });
    let answer = read_answer(&mut reading, &mut next).await;
    let took = begun.elapsed();

    dripping.abort();
    assert_eq!(answer.head.status, 408, "its head late");
    assert!(took <= IDLE_CEILING, "408 {took:?} past its first byte");

    let told = started.recorder.told();

    assert_eq!(told.connections.len(), 1, "the one drawn");
    assert!(told.messages.is_empty(), "nothing handed on");
    assert!(told.refusals.is_empty(), "nothing told");
    started.stop().await;
}

// how long a test waits past a bound of a second: spec 15.12's 2 seconds, a platform's second and
// half a second more, a bound of another side's 10 seconds never near
const PAST_IDLE_TIMEOUT: Duration = Duration::from_millis(4_500);
const OTHER_TIMEOUT: Duration = Duration::from_secs(10);

// writes `head` on `stream`, its first 20 bytes then, `past` later, the others, and reads its status
async fn status_in_two<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    (head, past): (&[u8], Duration),
) -> u16 {
    let (first, others) = head.split_at(20);

    stream.write_all(first).await.unwrap();
    rest(past).await;
    // * a server that closed meanwhile is told by the answer read
    stream.write_all(others).await.ok();

    read_answer(stream, &mut ResponseReader::new())
        .await
        .head
        .status
}

// spec 15.12
#[tokio::test]
async fn answers_a_head_begun_within_keep_alive_timeout_and_whole_past_it_within_headers_timeout() {
    let started = started(&HttpTransportServerOptions {
        headers_timeout: Some(OTHER_TIMEOUT),
        keep_alive_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let head = Post::default().request(started.port);
    let mut socket = TcpStream::connect((HOST, started.port)).await.unwrap();

    assert_eq!(
        status_in_two(&mut socket, (&head, Duration::ZERO)).await,
        201,
        "drawn"
    );
    assert_eq!(
        status_in_two(&mut socket, (&head, PAST_IDLE_TIMEOUT)).await,
        201,
        "a head within its own time"
    );
    started.stop().await;
}

// spec 15.12
#[tokio::test]
async fn answers_408_a_head_begun_behind_the_answer_under_way_that_does_not_come_whole() {
    let started = started(&HttpTransportServerOptions {
        headers_timeout: Some(Duration::from_secs(3)),
        keep_alive_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let drawn = posted(
        port,
        &Post {
            fields: vec![format!("{LISTEN_HEADER}: ?1")],
            ..Post::default()
        },
    )
    .await;
    let token = &drawn.head.fields[CONNECTION_TOKEN_HEADER];
    let mut socket = TcpStream::connect((HOST, port)).await.unwrap();
    let mut reader = ResponseReader::new();

    socket
        .write_all(
            head_of(
                ("GET", "/bead"),
                (
                    port,
                    &[
                        &format!("{CONNECTION_TOKEN_HEADER}: {token}"),
                        &format!("{AFTER_HEADER}: 0"),
                        &format!("{WAIT_HEADER}: 1000"),
                    ],
                ),
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    rest(Duration::from_millis(500)).await;
    socket
        .write_all(&Post::default().request(port)[..20])
        .await
        .unwrap();
    assert_eq!(
        read_answer(&mut socket, &mut reader).await.head.status,
        204,
        "its listen's end"
    );

    let answered = Instant::now();
    let answer = read_answer(&mut socket, &mut ResponseReader::new()).await;

    assert_eq!(answer.head.status, 408, "its head never whole");
    // the whole headers timeout from that answer's end, where the keep-alive one would end it first
    assert!(
        answered.elapsed() > Duration::from_millis(2_500),
        "{:?} in",
        answered.elapsed()
    );
    started.stop().await;
}

// spec 15.12
#[tokio::test]
async fn gives_a_head_begun_behind_the_answer_to_a_request_with_a_body_its_headers_timeout() {
    let started = started(&HttpTransportServerOptions {
        headers_timeout: Some(Duration::from_secs(6)),
        keep_alive_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let (handle, token) = connect(&started).await;
    let mut socket = TcpStream::connect((HOST, port)).await.unwrap();
    let asked = Post {
        token: Some(&token),
        body: envelope_of(REQUEST, (1, 0)),
        ..Post::default()
    };

    socket.write_all(&asked.request(port)).await.unwrap();
    started.recorder.messages(1).await;
    // its request is whole, its answer under way
    rest(Duration::from_millis(200)).await;
    socket
        .write_all(&Post::default().request(port)[..20])
        .await
        .unwrap();
    rest(Duration::from_millis(200)).await;
    started
        .send(&envelope_of(RESULT, (1, 0)), &handle)
        .await
        .unwrap();
    assert_eq!(
        read_answer(&mut socket, &mut ResponseReader::new())
            .await
            .head
            .status,
        200,
        "its call's answer"
    );

    let answered = Instant::now();
    let answer = read_answer(&mut socket, &mut ResponseReader::new()).await;

    assert_eq!(answer.head.status, 408, "its head never whole");
    // past its keep-alive timeout, 15.12's 2 seconds, a platform's check and a second more
    assert!(
        answered.elapsed() > Duration::from_secs(5),
        "{:?} in",
        answered.elapsed()
    );
    started.stop().await;
}

// spec 15.12, RFC 9112 §2.2: an empty line before a request line begins no head
#[tokio::test]
async fn closes_a_kept_alive_socket_that_sends_empty_lines_alone_without_another_response() {
    let started = started(&HttpTransportServerOptions {
        headers_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let (mut reading, mut writing) = TcpStream::connect((HOST, port)).await.unwrap().into_split();
    let mut reader = ResponseReader::new();

    writing
        .write_all(&Post::default().request(port))
        .await
        .unwrap();
    assert_eq!(
        read_answer(&mut reading, &mut reader).await.head.status,
        201,
        "drawn"
    );

    let from = Instant::now();
    let dripping = crate::testing::spawn(async move {
        loop {
            writing.write_all(b"\r\n").await.ok();
            rest(Duration::from_millis(300)).await;
        }
    });
    let mut came = reader.take_rest();
    let (took, rest) = end_of(&mut reading, from).await;

    dripping.abort();
    came.extend_from_slice(&rest);
    assert_idle_end(took, "empty lines alone");
    assert_eq!(String::from_utf8_lossy(&came), "", "no second response");
    started.stop().await;
}

// spec 15.12
#[tokio::test]
async fn holds_a_socket_silent_from_its_open_to_headers_timeout_whatever_its_keep_alive_timeout() {
    let held = started(&HttpTransportServerOptions {
        headers_timeout: Some(IDLE_TIMEOUT),
        keep_alive_timeout: Some(OTHER_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let kept = started(&HttpTransportServerOptions {
        headers_timeout: Some(OTHER_TIMEOUT),
        keep_alive_timeout: Some(IDLE_TIMEOUT),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let mut ended = TcpStream::connect((HOST, held.port)).await.unwrap();
    let mut open = TcpStream::connect((HOST, kept.port)).await.unwrap();
    let (took, _) = end_of(&mut ended, Instant::now()).await;

    assert_idle_end(took, "silent from its open");
    rest(PAST_IDLE_TIMEOUT).await;
    open.write_all(&Post::default().request(kept.port))
        .await
        .unwrap();
    assert_eq!(
        read_answer(&mut open, &mut ResponseReader::new())
            .await
            .head
            .status,
        201,
        "kept past its keep-alive timeout"
    );
    held.stop().await;
    kept.stop().await;
}

// spec 15.12
#[tokio::test]
async fn reads_whole_at_its_address_and_its_web_socket_s_a_first_head_begun_late_in_its_socket_s_silence_within_headers_timeout_of_its_first_byte()
 {
    let headers_timeout = Some(Duration::from_secs(3));
    let started = started(&HttpTransportServerOptions {
        headers_timeout,
        ..HttpTransportServerOptions::default()
    })
    .await;
    let web_socket = crate::websocket::transport_server::WebSocketTransportServer::new(
        &crate::WebSocketTransportServerOptions {
            headers_timeout,
            ..crate::WebSocketTransportServerOptions::default()
        },
    )
    .unwrap();
    let web_socket_port = web_socket
        .start(&TransportServerStartOptions {
            address: Some(HOST.to_owned()),
            find_open_port: Some(true),
            ..TransportServerStartOptions::default()
        })
        .await
        .unwrap()
        .port;
    let status_of = async |port: u16, head: Vec<u8>| {
        let mut socket = TcpStream::connect((HOST, port)).await.unwrap();

        rest(Duration::from_secs(2)).await;
        status_in_two(&mut socket, (&head, Duration::from_secs(2))).await
    };
    // * at the WebSocket's address no upgrade, refused once its head is whole
    let answered = tokio::join!(
        status_of(started.port, Post::default().request(started.port)),
        status_of(
            web_socket_port,
            format!("GET / HTTP/1.1\r\nHost: {HOST}\r\n\r\n").into_bytes()
        )
    );

    assert_eq!(answered, (201, 426), "each head whole within its time");
    web_socket.stop().await.unwrap();
    started.stop().await;
}

// spec 15.12
#[tokio::test]
async fn takes_its_policy_s_headers_timeout_for_a_keep_alive_timeout_neither_gives() {
    let policy = HttpPolicy::of(&crate::HttpPolicyOptions {
        headers_timeout: Some(IDLE_TIMEOUT),
        ..crate::HttpPolicyOptions::default()
    })
    .unwrap();
    let started = started(&HttpTransportServerOptions {
        policy: Some(policy),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let mut socket = TcpStream::connect((HOST, started.port)).await.unwrap();
    let (took, came) = idle_past_answer((&mut socket, started.port)).await;

    assert_idle_end(took, "its policy's");
    assert!(came.is_empty(), "no second response");
    started.stop().await;
}

// a refusal's status and mark, and what it tells of its request: its authority and its origin
type Mark<'a> = (u16, &'a str);
type Told<'a> = (Option<&'a str>, Option<&'a str>);

// a token of the form the server draws, which no connection holds
const UNKNOWN_TOKEN: &str = "AAAAAAAAAAAAAAAAAAAAAA";

// a listener that does what `on_message` says with each message, the server at hand
struct Hearing<F: Fn(&HttpTransportServer, &TransportMessage, &ConnectionHandle) + Send + Sync> {
    server: HttpTransportServer,
    heard: F,
}

impl<F: Fn(&HttpTransportServer, &TransportMessage, &ConnectionHandle) + Send + Sync> ServerListener
    for Hearing<F>
{
    fn on_message(&self, message: TransportMessage, connection_handle: &ConnectionHandle) {
        (self.heard)(&self.server, &message, connection_handle);
    }
}

// a listener of each event that panics, as one that throws
#[derive(Default)]
struct Throwing {
    on_connection: bool,
    on_message: bool,
    on_refusal: bool,
}

impl ServerListener for Throwing {
    fn on_connection(&self, _connection_handle: &ConnectionHandle) {
        assert!(!self.on_connection, "a connection listener that throws");
    }

    fn on_message(&self, _message: TransportMessage, _connection_handle: &ConnectionHandle) {
        assert!(!self.on_message, "a message listener that throws");
    }

    fn on_refusal(&self, _refusal: &TransportServerRefusal) {
        assert!(!self.on_refusal, "a refusal listener that throws");
    }
}

// a server whose listeners are `first`, then a recorder
async fn started_behind(
    first: Arc<dyn ServerListener>,
    options: &HttpTransportServerOptions,
) -> Started {
    let server = HttpTransportServer::new(options).unwrap();
    let recorder = Arc::new(Recorder::default());

    server.listen(first);
    server.listen(Arc::<Recorder>::clone(&recorder));

    let bound = server
        .start(&TransportServerStartOptions {
            address: Some(HOST.to_owned()),
            find_open_port: Some(true),
            ..TransportServerStartOptions::default()
        })
        .await
        .unwrap();

    Started {
        server,
        recorder,
        port: bound.port,
    }
}

// a request on `token`, its body `envelope`, its exchange to read
async fn asking(
    started: &Started,
    (token, envelope): (&str, Vec<u8>),
) -> crate::testing::wire::Exchange {
    posting(
        started.port,
        &Post {
            token: Some(token),
            body: envelope,
            ..Post::default()
        },
    )
    .await
}

// what a `POST` on `token` of `envelope` is answered, whole
async fn posted_on(
    started: &Started,
    (token, envelope): (&str, Vec<u8>),
) -> crate::testing::wire::Response {
    posted(
        started.port,
        &Post {
            token: Some(token),
            body: envelope,
            ..Post::default()
        },
    )
    .await
}

// the kinds of what was handed on
fn kinds_of(told: &Heard) -> Vec<u8> {
    told.messages
        .iter()
        .map(|(message, _)| message.data[1])
        .collect()
}

// spec 15.12.4
#[test]
fn keeps_its_constants_in_step_with_the_router_s() {
    assert_eq!(
        [REQUEST, RESULT, FAILURE, CANCEL],
        [
            EnvelopeKind::Request.byte(),
            EnvelopeKind::Result.byte(),
            EnvelopeKind::Failure.byte(),
            EnvelopeKind::Cancel.byte()
        ],
        "the kinds it tells apart"
    );
    assert_eq!(
        [REQUEST, RESULT, FAILURE, CANCEL],
        [0x10, 0x11, 0x12, 0x16],
        "their bytes"
    );
    assert_eq!(BURIAL, RESERVATION, "a burial lasts a reservation");
    assert_eq!(
        MAXIMUM_BODY_BYTES, LIMIT_DEFAULTS.maximum_envelope_bytes,
        "a body is a router's largest envelope"
    );
    assert_eq!(BODY_BYTES_BUDGET, 268_435_456, "its budget");
    assert_eq!(
        [
            MAXIMUM_CONNECTIONS,
            MAXIMUM_CONNECTIONS_PER_ADDRESS,
            MAXIMUM_WAITING_EXCHANGES
        ],
        [10_000, 64, 64],
        "its bounds"
    );
    assert_eq!(PATHNAME, "/bead", "its path");
    assert_eq!(
        MAXIMUM_OUTBOX_BYTES,
        2 * LIMIT_DEFAULTS.maximum_envelope_bytes,
        "two of a router's largest envelopes"
    );
    assert_eq!(
        [EXCHANGE_TIMEOUT, INACTIVITY_TIMEOUT, MAXIMUM_WAIT],
        [
            Duration::from_secs(300),
            Duration::from_secs(300),
            Duration::from_secs(30)
        ],
        "its timers"
    );
}

// spec 9.11
#[tokio::test]
async fn draws_a_connection_on_a_connect_a_token_of_16_bytes_a_201_and_connection_first_showing_neither()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let response = posted(started.port, &Post::default()).await;
    let token = response.head.fields[CONNECTION_TOKEN_HEADER].clone();
    let told = started.recorder.told();
    let handle = Arc::clone(&told.connections[0]);

    assert_eq!(
        (
            response.head.status,
            response.head.fields.get("cache-control").cloned(),
            response.head.fields.get("x-content-type-options").cloned()
        ),
        (201, Some("no-store".to_owned()), Some("nosniff".to_owned())),
        "its 201"
    );
    assert!(is_token(&token), "a token of 22 characters: {token}");
    assert_eq!(
        base64url::decode(token.as_bytes()).map(|bytes| bytes.len()),
        Some(16),
        "of 16 bytes"
    );
    assert_eq!(
        &*handle, "type=HTTP;ip=127.0.0.1;ordinal=1",
        "its handle, showing no token"
    );
    assert_eq!(
        told.order,
        vec!["connection"],
        "told before its 201 was read"
    );
    assert!(
        !started.server.is_two_way(&handle),
        "its client does not listen"
    );

    let clients = started.server.clients();

    assert_eq!(
        clients
            .iter()
            .map(|client| (
                client.address.clone(),
                Arc::clone(&client.connection_handle),
                client.transport_type
            ))
            .collect::<Vec<_>>(),
        vec![(HOST.to_owned(), Arc::clone(&handle), TRANSPORT_HTTP)],
        "the connection it holds"
    );
    assert_eq!(
        started
            .server
            .gauges()
            .unwrap()
            .connection_handles
            .into_iter()
            .collect::<Vec<_>>(),
        vec![Arc::clone(&handle)],
        "its gauges"
    );
    // the token reaches no event, and no client listed
    assert!(
        !format!("{told:?}{clients:?}").contains(&token),
        "the token shown nowhere"
    );

    let (second, second_token) = connect(&started).await;

    assert_eq!(
        &*second, "type=HTTP;ip=127.0.0.1;ordinal=2",
        "the second's handle"
    );
    assert_ne!(second_token, token, "the second's token");
    started.stop().await;
}

#[tokio::test]
async fn pairs_each_answer_with_the_exchange_of_its_request_whatever_the_order_the_head_going_40_ms_after_the_request_is_handed_on()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (handle, token) = connect(&started).await;
    let first = asking(&started, (&token, envelope_of(REQUEST, (1, 0)))).await;
    let second = asking(&started, (&token, envelope_of(REQUEST, (3, 2)))).await;

    // both heads arrive before any answer: the router has both
    let (first_head, second_head) = (
        first.head(PATIENCE).await.unwrap(),
        second.head(PATIENCE).await.unwrap(),
    );

    assert_eq!(
        (first_head.status, second_head.status),
        (200, 200),
        "both heads"
    );
    assert_eq!(
        first_head.fields.get("content-type").map(String::as_str),
        Some(BEAD_MEDIA_TYPE),
        "of Bead's type"
    );
    assert_eq!(
        started.recorder.messages(2).await.len(),
        2,
        "both handed on"
    );

    started
        .send(&envelope_of(RESULT, (3, 1)), &handle)
        .await
        .unwrap();
    started
        .send(&envelope_of(FAILURE, (1, 0)), &handle)
        .await
        .unwrap();

    assert_eq!(
        second.response(PATIENCE).await.unwrap().body,
        envelope_of(RESULT, (3, 1)),
        "the second's answer"
    );
    assert_eq!(
        first.response(PATIENCE).await.unwrap().body,
        envelope_of(FAILURE, (1, 0)),
        "the first's"
    );
    // an answer whose exchange ended is dropped, as one to a connection gone
    started
        .send(&envelope_of(RESULT, (1, 0)), &handle)
        .await
        .expect("dropped");
    started.stop().await;
}

#[tokio::test]
async fn answers_an_answer_sent_as_its_request_is_handed_on_in_one_go() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (_, token) = connect(&started).await;

    started.server.listen(Arc::new(Hearing {
        server: started.server.clone(),
        heard: |server: &HttpTransportServer, _: &TransportMessage, handle: &ConnectionHandle| {
            let message = TransportMessage {
                caller_address: None,
                data: Bytes::from(envelope_of(FAILURE, (5, 0))),
                credential: None,
                address: None,
                port: None,
                is_credential: false,
                may_overtake: false,
                is_text: false,
            };

            drop(server.send(message, handle));
        },
    }));

    let response = posted_on(&started, (&token, envelope_of(REQUEST, (5, 0)))).await;

    assert_eq!(
        (
            response.head.fields.get("content-length").cloned(),
            response.body
        ),
        (Some("8".to_owned()), envelope_of(FAILURE, (5, 0))),
        "answered in one go"
    );
    started.stop().await;
}

#[tokio::test]
async fn hands_on_any_other_envelope_and_ends_its_exchange_204_at_once() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (handle, token) = connect(&started).await;

    for kind in [RESULT, 0x80] {
        assert_eq!(
            posted_on(&started, (&token, envelope_of(kind, (2, 0))))
                .await
                .head
                .status,
            204,
            "{kind}"
        );
    }

    assert_eq!(
        started
            .recorder
            .messages(2)
            .await
            .into_iter()
            .map(|(message, connection)| (message.data.to_vec(), connection))
            .collect::<Vec<_>>(),
        vec![
            (envelope_of(RESULT, (2, 0)), Arc::clone(&handle)),
            (envelope_of(0x80, (2, 0)), handle)
        ],
        "each handed on"
    );
    started.stop().await;
}

#[tokio::test]
async fn hands_a_request_on_with_its_authorization_whole_and_any_other_envelope_with_none() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (_, token) = connect(&started).await;

    started.server.listen(Arc::new(Hearing {
        server: started.server.clone(),
        heard: |server: &HttpTransportServer,
                message: &TransportMessage,
                handle: &ConnectionHandle| {
            if message.data[1] == REQUEST {
                let answer = TransportMessage {
                    caller_address: None,
                    data: Bytes::from(envelope_of(RESULT, (1, 0))),
                    credential: Some(BEARER.to_owned()),
                    address: None,
                    port: None,
                    is_credential: false,
                    may_overtake: false,
                    is_text: false,
                };

                drop(server.send(answer, handle));
            }
        },
    }));

    let with = |envelope: Vec<u8>| Post {
        token: Some(&token),
        fields: vec![format!("Authorization: {BEARER}")],
        body: envelope,
        ..Post::default()
    };
    let answered = posted(started.port, &with(envelope_of(REQUEST, (1, 0)))).await;
    let cancelled = posted(started.port, &with(envelope_of(CANCEL, (1, 0)))).await;

    // an answer carries none
    assert_eq!(
        (
            answered.head.status,
            answered.head.fields.get("authorization").cloned(),
            cancelled.head.status
        ),
        (200, None, 204),
        "answered, and cancelled"
    );
    assert_eq!(
        started
            .recorder
            .told()
            .messages
            .iter()
            .map(|(message, _)| (message.data[1], message.credential.clone()))
            .collect::<Vec<_>>(),
        vec![(REQUEST, Some(BEARER.to_owned())), (CANCEL, None)],
        "the request's credential alone"
    );
    started.stop().await;
}

#[tokio::test]
async fn takes_an_authorization_as_it_came_an_empty_one_carrying_none() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (_, token) = connect(&started).await;

    let mut waiting = Vec::new();

    for (call_id, authorization) in [
        (1, Some("Bearer  mF_9.B5f-4.1JqM")),
        (3, Some("basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==")),
        (5, Some("")),
        (7, None),
    ] {
        waiting.push(
            posting(
                started.port,
                &Post {
                    token: Some(&token),
                    fields: authorization
                        .map(|authorization| format!("Authorization: {authorization}"))
                        .into_iter()
                        .collect(),
                    body: envelope_of(REQUEST, (call_id, 0)),
                    ..Post::default()
                },
            )
            .await,
        );
        started
            .recorder
            .messages(usize::try_from(call_id / 2 + 1).unwrap())
            .await;
    }

    assert_eq!(
        started
            .recorder
            .told()
            .messages
            .iter()
            .map(|(message, _)| message.credential.clone())
            .collect::<Vec<_>>(),
        vec![
            Some("Bearer  mF_9.B5f-4.1JqM".to_owned()),
            Some("basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==".to_owned()),
            None,
            None
        ],
        "each as it came"
    );
    drop(waiting);
    started.stop().await;
}

#[tokio::test]
async fn ends_the_exchange_a_cancel_names_empty_and_drops_a_request_its_cancel_came_before() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (handle, token) = connect(&started).await;
    let head = asking(&started, (&token, envelope_of(REQUEST, (1, 0)))).await;

    assert_eq!(head.head(PATIENCE).await.unwrap().status, 200, "its head");

    let cancel = posted_on(&started, (&token, envelope_of(CANCEL, (1, 0)))).await;

    // its head gone already: a 200 that ends with no body
    assert_eq!(
        (
            cancel.head.status,
            head.response(PATIENCE).await.unwrap().body
        ),
        (204, Vec::new()),
        "ended empty"
    );

    // its cancel first, then the request: buried, never handed on
    let early = posted_on(&started, (&token, envelope_of(CANCEL, (3, 0)))).await;
    let late = posted_on(&started, (&token, envelope_of(REQUEST, (3, 0)))).await;

    assert_eq!((early.head.status, late.head.status), (204, 204), "buried");
    assert_eq!(
        kinds_of(&started.recorder.told()),
        vec![REQUEST, CANCEL, CANCEL],
        "the late request never handed on"
    );

    // the burial is spent: the call id may come again
    let again = asking(&started, (&token, envelope_of(REQUEST, (3, 0)))).await;

    assert_eq!(again.head(PATIENCE).await.unwrap().status, 200, "again");
    started
        .send(&envelope_of(RESULT, (3, 0)), &handle)
        .await
        .unwrap();
    again.response(PATIENCE).await.unwrap();
    started.stop().await;
}

#[expect(
    clippy::too_many_lines,
    reason = "each of its fourteen refusals written whole, as the other sides' twins write them"
)]
#[tokio::test]
async fn refuses_what_is_not_a_bead_exchange_with_a_status_of_its_own_marked_and_hands_the_router_nothing()
 {
    let started = started(&HttpTransportServerOptions {
        origins: Some(vec!["https://app.example".to_owned()]),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let raw = |method: &str, (target, fields): (&str, &[&str])| {
        let mut lines: Vec<&str> = fields.to_vec();

        lines.push("Content-Length: 0");
        head_of((method, target), (port, &lines)).into_bytes()
    };
    let token_field = format!("{CONNECTION_TOKEN_HEADER}: {token}");
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");
    let with = |fields: Vec<String>, body: Vec<u8>| {
        Post {
            token: None,
            fields,
            body,
            untyped: true,
        }
        .request(port)
    };
    let cases: Vec<(Vec<u8>, (u16, &str))> = vec![
        (raw("POST", ("/bead/else", &[])), (404, HTTP_REFUSALS.path)),
        (raw("PUT", ("/bead", &[])), (405, HTTP_REFUSALS.method)),
        (
            with(
                vec![
                    bead.clone(),
                    token_field.clone(),
                    "Origin: https://elsewhere.example".to_owned(),
                ],
                vec![],
            ),
            (403, HTTP_REFUSALS.origin),
        ),
        (
            with(
                vec![
                    "Content-Type: application/octet-stream".to_owned(),
                    token_field.clone(),
                ],
                vec![],
            ),
            (415, HTTP_REFUSALS.type_refused),
        ),
        (
            with(vec!["Content-Type: text/plain".to_owned()], vec![]),
            (415, HTTP_REFUSALS.type_refused),
        ),
        (
            with(
                vec![
                    bead.clone(),
                    token_field.clone(),
                    "Content-Encoding: gzip".to_owned(),
                ],
                vec![],
            ),
            (415, HTTP_REFUSALS.type_refused),
        ),
        (
            with(vec![bead.clone()], envelope_of(REQUEST, (1, 0))),
            (400, HTTP_REFUSALS.malformed),
        ),
        (
            with(
                vec![
                    bead.clone(),
                    format!("{CONNECTION_TOKEN_HEADER}: not-a-token"),
                ],
                vec![],
            ),
            (400, HTTP_REFUSALS.malformed),
        ),
        (
            with(
                vec![
                    bead.clone(),
                    format!("{CONNECTION_TOKEN_HEADER}: {UNKNOWN_TOKEN}"),
                ],
                vec![],
            ),
            (404, HTTP_REFUSALS.connection_unknown),
        ),
        (
            raw("DELETE", ("/bead", &[])),
            (400, HTTP_REFUSALS.malformed),
        ),
        (
            with(vec![bead.clone(), token_field.clone()], vec![0xA1, 0x10]),
            (400, HTTP_REFUSALS.malformed),
        ),
        (
            with(
                vec![bead.clone(), token_field.clone()],
                layout_of((0x20, REQUEST), (1, 0)),
            ),
            (400, HTTP_REFUSALS.malformed),
        ),
        (
            with(
                vec![bead.clone(), token_field.clone()],
                envelope_of(REQUEST, (2, 0)),
            ),
            (400, HTTP_REFUSALS.malformed),
        ),
        (
            with(
                vec![bead.clone(), token_field.clone()],
                envelope_of(REQUEST, (0, 0)),
            ),
            (400, HTTP_REFUSALS.malformed),
        ),
    ];

    for (request, (status, reason)) in cases {
        let response = exchange_of(port, &request)
            .await
            .response(PATIENCE)
            .await
            .unwrap();

        assert_eq!(
            refusal_of(&response.head),
            (status, Some(reason.to_owned())),
            "{}",
            String::from_utf8_lossy(&request)
        );
    }

    let method = raw_answer_of(port, &raw("PUT", ("/bead", &[]))).await;

    assert_eq!(
        method.fields.get("allow").map(String::as_str),
        Some("GET, POST, DELETE"),
        "what it takes"
    );

    // its own origin, and one it was told of, pass
    for origin in [
        format!("http://{HOST}:{port}"),
        "https://app.example".to_owned(),
    ] {
        let response = posted(
            port,
            &Post {
                token: Some(&token),
                fields: vec![format!("Origin: {origin}")],
                body: envelope_of(CANCEL, (1, 0)),
                ..Post::default()
            },
        )
        .await;

        assert_eq!(response.head.status, 204, "{origin}");
    }

    let told = started.recorder.told();

    assert_eq!(told.messages.len(), 2, "the two cancels alone");
    // the connection stays: a refusal ends its exchange alone
    assert!(told.closes.is_empty(), "no close");
    started.stop().await;
}

#[tokio::test]
async fn reads_the_host_as_it_came_an_idn_page_s_own_in_punycode_and_one_of_invalid_punycode_taken_or_refused_host_refused_never_a_500()
 {
    // the status and the mark of a connect from each `[Host, Origin]`, on a server given `hosts`
    let answers_of = async |hosts: &[&str], connects: &[(&str, Option<&str>)]| {
        let started = started(&HttpTransportServerOptions {
            hosts: Some(hosts.iter().map(|host| (*host).to_owned()).collect()),
            ..HttpTransportServerOptions::default()
        })
        .await;
        let mut answers = Vec::new();

        for (authority, origin) in connects {
            let origin = origin.map_or_else(String::new, |origin| format!("Origin: {origin}\r\n"));
            let answer = raw_answer_of(
                started.port,
                format!(
                    "POST /bead HTTP/1.1\r\nHost: {authority}\r\n{origin}Content-Type: {BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n"
                )
                .as_bytes(),
            )
            .await;

            answers.push((answer.status, answer.refusal));
        }

        started.stop().await;
        answers
    };
    let page = (
        "xn--bad-bma.test:8080",
        Some("http://xn--bad-bma.test:8080"),
    );
    let refused = |status: u16, reason: &str| (status, Some(reason.to_owned()));

    // a page on an IDN host, its Host and its Origin in punycode as a browser writes them both,
    // and a Host of punycode that decodes to none, taken where every host is; under *, no page is
    // the server's own by a host * alone takes (spec 15.12)
    assert_eq!(
        answers_of(
            &["*"],
            &[
                page,
                ("xn--a", Some("http://xn--a")),
                ("xn--a", None),
                ("xn--a.test", None),
                ("xn---bad-cpa.test", None)
            ]
        )
        .await,
        vec![
            refused(403, HTTP_REFUSALS.origin),
            refused(403, HTTP_REFUSALS.origin),
            (201, None),
            (201, None),
            (201, None)
        ],
        "under *"
    );
    // hosts name an IDN host as the field carries it, in punycode, and none past them is taken
    assert_eq!(
        answers_of(
            &["xn--bad-bma.test"],
            &[
                page,
                ("XN--BAD-BMA.test:8080", None),
                ("xn--a.test", None),
                ("xn---bad-cpa.test", None),
                ("xn--a", None)
            ]
        )
        .await,
        vec![
            (201, None),
            (201, None),
            refused(403, HTTP_REFUSALS.host),
            refused(403, HTTP_REFUSALS.host),
            refused(403, HTTP_REFUSALS.host)
        ],
        "named"
    );
}

// this side's own, the Rust cell of the matrix's row "A # in a target": hyper's `Uri` drops a `#`
// and what follows before the transport reads the target, so a target that holds one, which spec
// 15.12 refuses, is served cut at it; a control character past it is httparse's to refuse
#[tokio::test]
async fn serves_a_target_that_holds_a_hash_cut_at_it_as_hyper_hands_it_on() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let absolute = format!("http://{HOST}:{port}/bead#x");
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");
    let mut answers = Vec::new();

    for target in [
        "/bead#x",
        "/bead#<\"",
        "/bead#%00",
        "/bead#caf\u{e9}",
        "/bead?x#y",
        &absolute,
        "/a#%00?x",
        "/bead#a\u{1}b",
    ] {
        let head = head_of(("POST", target), (port, &[&bead, "Content-Length: 0"]));
        let answer = raw_answer_of(port, head.as_bytes()).await;

        answers.push((answer.status, answer.refusal));
    }

    assert_eq!(
        answers,
        [
            (201, None),
            (201, None),
            (201, None),
            (201, None),
            (201, None),
            (201, None),
            // served as `/a`, its query gone with the rest
            (404, Some(HTTP_REFUSALS.path.to_owned())),
            (400, None),
        ],
        "served cut"
    );
    started.stop().await;
}

// ! the row "A `Content-Length` naming one number in several lines, over HTTP/1.1" of
// docs/support.md: hyper keeps the first of the lines that name one number, drops the others
// before the transport reads the request, and refuses the rest of what spec 15.12 refuses
#[tokio::test]
async fn serves_over_http_1_1_a_request_whose_content_length_names_one_number_in_two_lines_read_as_that_number_as_hyper_hands_it_on()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");
    let mut answers = Vec::new();

    for lengths in [["0", "0"], ["0", "00"], ["0", "1"]] {
        let (first, second) = (
            format!("Content-Length: {}", lengths[0]),
            format!("Content-Length: {}", lengths[1]),
        );
        let head = head_of(("POST", "/bead"), (port, &[&bead, &first, &second]));
        let answer = raw_answer_of(port, head.as_bytes()).await;

        answers.push((answer.status, answer.refusal));
    }

    assert_eq!(
        answers,
        [(201, None), (201, None), (400, None)],
        "one number drawn, two refused"
    );

    // an exchange's body read by that number, a cancel handed on
    let (_, token) = connect(&started).await;
    let cancel = envelope_of(CANCEL, (1, 0));
    let length = format!("Content-Length: {}", cancel.len());
    let presented = format!("{CONNECTION_TOKEN_HEADER}: {token}");
    let mut request = head_of(
        ("POST", "/bead"),
        (port, &[&bead, &presented, &length, &length]),
    )
    .into_bytes();

    request.extend_from_slice(&cancel);
    assert_eq!(
        raw_answer_of(port, &request).await.status,
        204,
        "read as {} bytes",
        cancel.len()
    );
    started.stop().await;
}

// what `request` written raw on `port` is answered, read to its socket's end, its octets as text
async fn read_to_end_of(port: u16, request: &[u8]) -> String {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let mut socket = TcpStream::connect((HOST, port)).await.unwrap();
    let mut read = Vec::new();

    socket.write_all(request).await.unwrap();
    patience(PATIENCE, socket.read_to_end(&mut read))
        .await
        .expect("its socket ended within patience")
        .unwrap();
    text_of_latin1(&read)
}

// spec 15.12: hyper drops a Content-Length beside a Transfer-Encoding in either order, reads the
// body by its Transfer-Encoding alone (`proto/h1/role.rs`, 286 and 296-297), and closes the
// connection once answered (359)
#[tokio::test]
async fn serves_over_http_1_1_a_request_carrying_a_content_length_beside_a_transfer_encoding_by_its_transfer_encoding_alone_its_connection_closed_as_hyper_hands_it_on()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");
    let presented = format!("{CONNECTION_TOKEN_HEADER}: {token}");
    let cancel = envelope_of(CANCEL, (5, 0));

    // * a connect behind the chunked body, which the Content-Length covers and the
    // Transfer-Encoding leaves to be read as the next request (RFC 9112 §11.2)
    let mut body = format!("{:x}\r\n", cancel.len()).into_bytes();

    body.extend_from_slice(&cancel);
    body.extend_from_slice(b"\r\n0\r\n\r\n");
    body.extend_from_slice(
        head_of(("POST", "/bead"), (port, &[&bead, "Content-Length: 0"])).as_bytes(),
    );

    let length = format!("Content-Length: {}", body.len());
    let mut answers = Vec::new();

    for framing in [
        ["Transfer-Encoding: chunked", length.as_str()],
        [length.as_str(), "Transfer-Encoding: chunked"],
    ] {
        let mut request = head_of(
            ("POST", "/bead"),
            (port, &[&bead, &presented, framing[0], framing[1]]),
        )
        .into_bytes();

        request.extend_from_slice(&body);
        answers.push(read_to_end_of(port, &request).await);
    }

    // its cancel handed on, 204, one answer, its socket closed behind it
    for answer in &answers {
        assert!(answer.starts_with("HTTP/1.1 204 "), "{answer}");
        assert_eq!(
            answer.matches("HTTP/1.1 ").count(),
            1,
            "one answer: {answer}"
        );
    }

    assert_eq!(started.server.clients().len(), 1, "no connect smuggled");

    // a connect, which no Transfer-Encoding is, its own 400 malformed
    let connect = head_of(
        ("POST", "/bead"),
        (
            port,
            &[&bead, "Transfer-Encoding: chunked", "Content-Length: 0"],
        ),
    );
    let answer = read_to_end_of(port, format!("{connect}0\r\n\r\n").as_bytes()).await;

    assert!(answer.starts_with("HTTP/1.1 400 "), "{answer}");
    assert!(
        answer
            .to_ascii_lowercase()
            .contains(&format!("{REFUSAL_HEADER}: malformed")),
        "{answer}"
    );
    started.stop().await;
}

// spec 15.12: a target that holds a `#`, and a Content-Length beside a Transfer-Encoding, which
// hyper hands on cut or dropped, come to no refusal of HTTP's own before an unmet `Expect`; each is
// answered its 417, as on the sides whose HTTP refuses them first
#[tokio::test]
async fn answers_417_to_an_unmet_expect_beside_a_target_that_holds_a_hash_or_a_content_length_beside_a_transfer_encoding_as_hyper_hands_them_on()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");
    let hashed = head_of(
        ("POST", "/bead#x"),
        (port, &[&bead, "Expect: foo", "Content-Length: 0"]),
    );
    // its chunked body's end, which the Content-Length covers too
    let framed = format!(
        "{}0\r\n\r\n",
        head_of(
            ("POST", "/bead"),
            (
                port,
                &[
                    &bead,
                    "Expect: foo",
                    "Content-Length: 5",
                    "Transfer-Encoding: chunked"
                ]
            ),
        )
    );

    for (request, what) in [(hashed, "a # in its target"), (framed, "both framings")] {
        let answer = exchange_of(port, request.as_bytes())
            .await
            .response(PATIENCE)
            .await
            .unwrap_or_else(|failed| panic!("{what}: {failed}"));

        assert_expectation_failed(&answer, what);
    }

    assert!(started.server.clients().is_empty(), "nothing drawn");
    started.stop().await;
}

// spec 15.12: hyper refuses an HTTP/1.0 request carrying a Transfer-Encoding 400, unmarked, and
// closes its connection before the transport reads it (`proto/h1/role.rs`, 280-283)
#[tokio::test]
async fn refuses_400_unmarked_an_http_1_0_request_carrying_a_transfer_encoding_under_keep_alive_before_its_host_is_judged_and_closes_its_connection_before_a_request_pipelined_behind_it_is_read()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");
    let cancel = envelope_of(CANCEL, (5, 0));
    // * a connect pipelined behind the chunked body, on a socket the request asks kept alive
    let pipelined = head_of(("POST", "/bead"), (port, &[&bead, "Content-Length: 0"]));
    // an exchange that cancels on its connection, then a connect from a host not taken
    for (authority, is_exchange) in [
        (format!("{HOST}:{port}"), true),
        ("elsewhere.test".to_owned(), false),
    ] {
        let presented = if is_exchange {
            format!("{CONNECTION_TOKEN_HEADER}: {token}\r\n")
        } else {
            String::new()
        };
        let mut request = format!(
            "POST /bead HTTP/1.0\r\nHost: {authority}\r\n{bead}\r\n{presented}Connection: keep-alive\r\nTransfer-Encoding: chunked\r\n\r\n"
        )
        .into_bytes();

        if is_exchange {
            request.extend_from_slice(format!("{:x}\r\n", cancel.len()).as_bytes());
            request.extend_from_slice(&cancel);
            request.extend_from_slice(b"\r\n");
        }

        request.extend_from_slice(b"0\r\n\r\n");
        request.extend_from_slice(pipelined.as_bytes());

        let answer = read_to_end_of(port, &request).await;

        // one answer, unmarked, its socket closed behind it
        assert!(answer.starts_with("HTTP/1.1 400 "), "{answer}");
        assert_eq!(
            answer.matches("HTTP/1.1 ").count(),
            1,
            "one answer: {answer}"
        );
        assert!(
            !answer.to_ascii_lowercase().contains(REFUSAL_HEADER),
            "{answer}"
        );
    }

    assert_eq!(started.server.clients().len(), 1, "no connect pipelined");
    assert!(
        started.recorder.told().refusals.is_empty(),
        "the parser's alone"
    );
    started.stop().await;
}

// spec 15.12: hyper hands each on, the body read by its final chunked, which the transport refuses
// but `chunked,` and `chunked ,  `, which hyper refuses itself (`headers.rs:159`, `is_chunked_`)
#[tokio::test]
async fn refuses_400_unmarked_a_request_whose_transfer_encoding_lists_anything_after_its_first_chunked_in_one_line_or_two_an_empty_element_among_it_before_its_host_is_judged_and_closes_its_connection_before_a_request_pipelined_behind_it_is_read()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");
    let cancel = envelope_of(CANCEL, (5, 0));
    let own = format!("{HOST}:{port}");
    let mut body = format!("{:x}\r\n", cancel.len()).into_bytes();

    body.extend_from_slice(&cancel);
    body.extend_from_slice(b"\r\n0\r\n\r\n");
    body.extend_from_slice(
        head_of(("POST", "/bead"), (port, &[&bead, "Content-Length: 0"])).as_bytes(),
    );

    for (authority, codings) in [
        (own.as_str(), "Transfer-Encoding: chunked, chunked"),
        (
            own.as_str(),
            "Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked",
        ),
        (own.as_str(), "Transfer-Encoding: Chunked, CHUNKED"),
        (own.as_str(), "Transfer-Encoding: chunked, gzip, chunked"),
        (own.as_str(), "Transfer-Encoding: chunked,"),
        ("elsewhere.test", "Transfer-Encoding: chunked, chunked"),
        ("elsewhere.test", "Transfer-Encoding: chunked ,  "),
    ] {
        let mut request = format!(
            "POST /bead HTTP/1.1\r\nHost: {authority}\r\n{bead}\r\n{CONNECTION_TOKEN_HEADER}: {token}\r\n{codings}\r\n\r\n"
        )
        .into_bytes();

        request.extend_from_slice(&body);

        let answer = read_to_end_of(port, &request).await;

        // one answer, unmarked, its socket closed behind it
        assert!(answer.starts_with("HTTP/1.1 400 "), "{codings}: {answer}");
        assert_eq!(
            answer.matches("HTTP/1.1 ").count(),
            1,
            "one answer: {answer}"
        );
        assert!(
            !answer.to_ascii_lowercase().contains(REFUSAL_HEADER),
            "{answer}"
        );
    }

    assert_eq!(started.server.clients().len(), 1, "no connect pipelined");
    assert!(started.recorder.told().refusals.is_empty(), "none told");
    started.stop().await;
}

// spec 15.12: hyper hands each on, the body read by its final chunked, a Content-Length after it
// dropped (`proto/h1/role.rs`, 285-287, 297-299), which the transport refuses
#[tokio::test]
async fn refuses_400_unmarked_a_request_whose_transfer_encoding_lists_a_coding_before_its_chunked_in_one_line_or_two_before_its_host_is_judged_and_closes_its_connection_before_a_request_pipelined_behind_it_is_read()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");
    let cancel = envelope_of(CANCEL, (5, 0));
    let own = format!("{HOST}:{port}");
    let mut body = format!("{:x}\r\n", cancel.len()).into_bytes();

    body.extend_from_slice(&cancel);
    body.extend_from_slice(b"\r\n0\r\n\r\n");
    body.extend_from_slice(
        head_of(("POST", "/bead"), (port, &[&bead, "Content-Length: 0"])).as_bytes(),
    );

    for (authority, codings) in [
        (own.as_str(), "Transfer-Encoding: gzip, chunked"),
        (own.as_str(), "Transfer-Encoding: x-unknown, chunked"),
        (
            own.as_str(),
            "Transfer-Encoding: gzip\r\nTransfer-Encoding: chunked",
        ),
        (
            own.as_str(),
            "Transfer-Encoding: gzip, chunked\r\nContent-Length: 5",
        ),
        ("elsewhere.test", "Transfer-Encoding: gzip, chunked"),
    ] {
        let mut request = format!(
            "POST /bead HTTP/1.1\r\nHost: {authority}\r\n{bead}\r\n{CONNECTION_TOKEN_HEADER}: {token}\r\n{codings}\r\n\r\n"
        )
        .into_bytes();

        request.extend_from_slice(&body);

        let answer = read_to_end_of(port, &request).await;
        let lowered = answer.to_ascii_lowercase();

        // one answer, unmarked, with none of the fields every response on the path carries, its
        // socket closed behind it
        assert!(answer.starts_with("HTTP/1.1 400 "), "{codings}: {answer}");
        assert_eq!(
            answer.matches("HTTP/1.1 ").count(),
            1,
            "one answer: {answer}"
        );
        assert!(!lowered.contains(REFUSAL_HEADER), "{answer}");
        assert!(!lowered.contains("cache-control"), "{answer}");
        assert!(!lowered.contains("vary"), "{answer}");
    }

    assert_eq!(started.server.clients().len(), 1, "no connect pipelined");
    assert!(started.recorder.told().refusals.is_empty(), "none told");
    started.stop().await;
}

// spec 15.12; RFC 9112 §9.6: hyper reads no request behind an answer that closes
#[tokio::test]
async fn serves_no_request_pipelined_behind_an_answer_that_closes_its_connection_whatever_closes_it_and_closes_that_connection()
 {
    let started = started(&HttpTransportServerOptions {
        exchange_timeout: Some(Duration::from_millis(300)),
        maximum_body_bytes: Some(16),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let (_, dropped) = connect(&started).await;
    let drawn = started.recorder.told().connections.len();
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");
    let send_on = |token: &str, version: &str| {
        format!(
            "POST /bead {version}\r\nHost: {HOST}:{port}\r\n{bead}\r\n{CONNECTION_TOKEN_HEADER}: {token}\r\n"
        )
    };
    let call = envelope_of(REQUEST, (7, 0));
    // * a connect pipelined behind each, in the same write
    let pipelined = head_of(("POST", "/bead"), (port, &[&bead, "Content-Length: 0"]));
    let filler = core::iter::repeat_n('a', 17).collect::<String>();
    let mut called = format!(
        "{}Connection: keep-alive\r\nContent-Length: {}\r\n\r\n",
        send_on(&dropped, "HTTP/1.0"),
        call.len()
    )
    .into_bytes();

    called.extend_from_slice(&call);

    for (first, status) in [
        // a refusal of a body that still comes
        (
            format!("POST /other HTTP/1.1\r\nHost: {HOST}:{port}\r\nContent-Length: 4\r\n\r\nabcd")
                .into_bytes(),
            "404",
        ),
        // a body declared past maximum_body_bytes, then one past it as it comes
        (
            format!(
                "{}Content-Length: 17\r\n\r\n{filler}",
                send_on(&token, "HTTP/1.1")
            )
            .into_bytes(),
            "413",
        ),
        (
            format!(
                "{}Transfer-Encoding: chunked\r\n\r\n11\r\n{filler}\r\n0\r\n\r\n",
                send_on(&token, "HTTP/1.1")
            )
            .into_bytes(),
            "413",
        ),
        // an HTTP/1.0 call kept alive, dropped past its exchange timeout
        (called, "200"),
    ] {
        let mut request = first;

        request.extend_from_slice(pipelined.as_bytes());

        let answer = read_to_end_of(port, &request).await;

        // one answer, which closes its connection
        assert!(
            answer.starts_with(&format!("HTTP/1.1 {status} "))
                || answer.starts_with(&format!("HTTP/1.0 {status} ")),
            "{answer}"
        );
        assert_eq!(answer.matches("HTTP/1.").count(), 1, "one answer: {answer}");
    }

    assert_eq!(
        started.recorder.told().connections.len(),
        drawn,
        "no connect pipelined"
    );
    started.stop().await;
}

// RFC 9112 §9.3
#[tokio::test]
async fn serves_a_request_pipelined_behind_an_answer_that_keeps_its_connection_in_its_turn() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");
    let mut socket = TcpStream::connect((HOST, port)).await.unwrap();
    let mut request =
        format!("POST /other HTTP/1.1\r\nHost: {HOST}:{port}\r\nContent-Length: 0\r\n\r\n");

    request.push_str(&head_of(
        ("POST", "/bead"),
        (port, &[&bead, "Content-Length: 0"]),
    ));
    socket.write_all(request.as_bytes()).await.unwrap();

    let mut read = Vec::new();
    let mut buffer = [0_u8; 4_096];

    while text_of_latin1(&read).matches("HTTP/1.1 ").count() < 2 {
        let count = patience(PATIENCE, socket.read(&mut buffer))
            .await
            .expect("read within patience")
            .unwrap();

        assert_ne!(count, 0, "kept: {}", text_of_latin1(&read));
        read.extend_from_slice(&buffer[..count]);
    }

    let answer = text_of_latin1(&read);
    let statuses = answer
        .split("HTTP/1.1 ")
        .skip(1)
        .map(|each| each.get(..3).unwrap_or_default())
        .collect::<Vec<_>>();

    // the refusal, then the connect it drew
    assert_eq!(statuses, ["404", "201"], "{answer}");
    assert_eq!(started.server.clients().len(), 1, "the connect drawn");
    started.stop().await;
}

// spec 15.12; RFC 9112 §3.2; RFC 3986 §3.2.2
#[tokio::test]
async fn answers_400_unmarked_a_host_whose_brackets_hold_no_ipv6_address_and_closes_its_connection_whatever_its_hosts()
 {
    // a connect naming `authority`, its status, its mark, and whether its connection closed
    let answer_of = async |port: u16, authority: &str| {
        let mut socket = RawSocket::on(port).await;

        socket
            .write(
                format!(
                    "POST /bead HTTP/1.1\r\nHost: {authority}\r\nContent-Type: {BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();

        let head = socket.head(PATIENCE).await.expect("its answer");
        let closed = head.status == 400 && socket.ended(PATIENCE).await;

        (refusal_of(&head), closed)
    };

    for hosts in ["*", "bead.test"] {
        let started = started(&HttpTransportServerOptions {
            hosts: Some(vec![hosts.to_owned()]),
            ..HttpTransportServerOptions::default()
        })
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
                answer_of(started.port, authority).await,
                ((400, None), true),
                "{hosts} {authority}"
            );
        }

        // brackets that hold one are a host
        assert_eq!(
            answer_of(started.port, "[::1.2.3.4]").await,
            ((201, None), false),
            "{hosts}"
        );
        started.stop().await;
    }
}

// docs/support.md
#[tokio::test]
async fn answers_over_http_1_1_what_its_platform_s_parser_reads_its_own_way_as_that_platform_does()
{
    let started = started(&HttpTransportServerOptions::default()).await;

    for (line, authority, answer) in [
        ("POST /bead HTTP/1.1", "[::]", (201, None)),
        (
            "POST http://localhost:65536/bead HTTP/1.1",
            "localhost",
            (201, None),
        ),
        (
            "POST http://~/bead HTTP/1.1",
            "localhost",
            (403, Some(HTTP_REFUSALS.host)),
        ),
        (
            "POST * HTTP/1.1",
            "localhost",
            (404, Some(HTTP_REFUSALS.path)),
        ),
        ("POST /bead  HTTP/1.1", "localhost", (400, None)),
        ("POST /bead HTTP/2.0", "localhost", (400, None)),
        ("POST /bead HTTP/1.2", "localhost", (400, None)),
    ] {
        let mut socket = RawSocket::on(started.port).await;

        socket
            .write(
                format!(
                    "{line}\r\nHost: {authority}\r\nContent-Type: {BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();

        let head = socket.head(PATIENCE).await.expect("its answer");

        assert_eq!(
            refusal_of(&head),
            (answer.0, answer.1.map(str::to_owned)),
            "{line} of {authority}"
        );
    }

    started.stop().await;
}

// docs/support.md
#[tokio::test]
async fn answers_a_connect_at_an_http_address_as_its_platform_hands_it_on() {
    let started = started(&HttpTransportServerOptions::default()).await;

    for (target, authority, answer) in [
        ("/bead", "localhost:80", (405, HTTP_REFUSALS.method)),
        ("localhost:80", "localhost:80", (404, HTTP_REFUSALS.path)),
        ("localhost:80", "localhost:81", (404, HTTP_REFUSALS.path)),
    ] {
        let mut socket = RawSocket::on(started.port).await;

        socket
            .write(format!("CONNECT {target} HTTP/1.1\r\nHost: {authority}\r\n\r\n").as_bytes())
            .await
            .unwrap();

        let head = socket.head(PATIENCE).await.expect("its answer");

        assert_eq!(
            refusal_of(&head),
            (answer.0, Some(answer.1.to_owned())),
            "{target} of {authority}"
        );
    }

    started.stop().await;
}

// RFC 9112 §3.2; spec 15.12
#[tokio::test]
async fn serves_no_request_whose_target_is_in_none_of_http_s_four_forms() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let answer_of = async |line: &str| {
        let mut socket = RawSocket::on(started.port).await;

        socket
            .write(
                format!(
                    "{line} HTTP/1.1\r\nHost: localhost\r\nContent-Type: {BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        refusal_of(&socket.head(PATIENCE).await.expect("its answer"))
    };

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
            answer_of(&format!("POST {target}")).await,
            (400, None),
            "{target}"
        );
    }

    assert!(started.server.clients().is_empty(), "none drawn");
    assert!(started.recorder.told().refusals.is_empty(), "nothing told");
    assert_eq!(
        answer_of("POST http://localhost/bead").await,
        (201, None),
        "absolute-form"
    );
    // asterisk-form, and authority-form under CONNECT alone, are forms HTTP has
    for line in ["POST *", "CONNECT localhost:80"] {
        assert_eq!(
            answer_of(line).await,
            (404, Some(HTTP_REFUSALS.path.to_owned())),
            "{line}"
        );
    }

    started.stop().await;
}

// spec 15.12; RFC 9110 §8.6
#[tokio::test]
async fn answers_400_unmarked_a_content_length_past_2_63_1_before_its_host_is_judged_and_closes_its_connection()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let nineteen = core::iter::repeat_n('9', 19).collect::<String>();
    let twenty_three = core::iter::repeat_n('9', 23).collect::<String>();
    // a connect from a host it does not take
    let asked = |length: &str, close: bool| {
        let close = if close { "Connection: close\r\n" } else { "" };

        format!(
            "POST /bead HTTP/1.1\r\nHost: elsewhere.test\r\nContent-Type: {BEAD_MEDIA_TYPE}\r\n{close}Content-Length: {length}\r\n\r\n"
        )
    };

    // 2⁶³ − 1 is a length: its host is judged
    let mut socket = RawSocket::on(port).await;

    socket
        .write(asked("9223372036854775807", true).as_bytes())
        .await
        .unwrap();

    let head = socket.head(PATIENCE).await.expect("its answer");

    assert_eq!(
        refusal_of(&head),
        (403, Some(HTTP_REFUSALS.host.to_owned())),
        "2⁶³ − 1"
    );

    // 2⁶³ in 19 digits and in 23 and 19 nines, which hyper hands on, then 2⁶⁴ and 23 nines, which
    // it answers 400 itself, each on a socket of its own; hyper answers 2⁶⁴ − 2 and 2⁶⁴ − 1 431
    // itself, the next test's
    for length in [
        "9223372036854775808",
        "00009223372036854775808",
        nineteen.as_str(),
        "18446744073709551616",
        twenty_three.as_str(),
    ] {
        let mut socket = RawSocket::on(port).await;

        socket.write(asked(length, false).as_bytes()).await.unwrap();

        let head = socket.head(PATIENCE).await.expect("its answer");

        assert_eq!(
            (refusal_of(&head), socket.ended(PATIENCE).await),
            ((400, None), true),
            "{length}"
        );
    }

    started.stop().await;
}

// RFC 9112 §11.2; docs/support.md
#[tokio::test]
async fn answers_431_unmarked_a_content_length_of_2_64_2_or_2_64_1_by_its_number_as_hyper_does_and_closes_its_connection()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");

    // * hyper counts to 2⁶⁴ − 3 and answers the two values past it 431, by their number, before
    // the transport reads the request: 2⁶⁴ − 2, 2⁶⁴ − 1, 2⁶⁴ − 2 led by a zero, and 2⁶⁴ − 2 before
    // a Transfer-Encoding
    for fields in [
        &["Content-Length: 18446744073709551614"][..],
        &["Content-Length: 18446744073709551615"],
        &["Content-Length: 018446744073709551614"],
        &[
            "Content-Length: 18446744073709551614",
            "Transfer-Encoding: chunked",
        ],
    ] {
        let mut socket = RawSocket::on(port).await;
        let mut lines = vec![bead.as_str()];

        lines.extend_from_slice(fields);
        socket
            .write(head_of(("POST", "/bead"), (port, &lines)).as_bytes())
            .await
            .unwrap();

        let head = socket.head(PATIENCE).await.expect("its answer");

        assert_eq!(
            (refusal_of(&head), socket.ended(PATIENCE).await),
            ((431, None), true),
            "{fields:?}"
        );
    }

    assert!(started.recorder.told().refusals.is_empty(), "nothing told");
    started.stop().await;
}

// the field value, chunk size line and head line ending of a platform framing probe
struct PlatformFraming<'a> {
    coding: &'a str,
    size: &'a str,
    ending: &'a str,
}

// A CANCEL in one chunk, followed by a canary: hyper takes each framing variant as one body.
async fn platform_framing_of(
    PlatformFraming {
        coding,
        size,
        ending,
    }: PlatformFraming<'_>,
) {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let cancel = envelope_of(CANCEL, (5, 0));
    let head = [
        "POST /bead HTTP/1.1".to_owned(),
        format!("Host: {HOST}:{port}"),
        format!("Content-Type: {BEAD_MEDIA_TYPE}"),
        format!("{CONNECTION_TOKEN_HEADER}: {token}"),
        format!("Transfer-Encoding: {coding}"),
        String::new(),
        String::new(),
    ]
    .join(ending);
    let mut octets = format!("{head}{size}\r\n").into_bytes();

    octets.extend_from_slice(&cancel);
    octets.extend_from_slice(b"\r\n0\r\n\r\n");
    octets.extend_from_slice(head_of(("GET", "/other"), (port, &["Connection: close"])).as_bytes());
    let mut socket = RawSocket::on(port).await;

    socket.write(&octets).await.unwrap();
    let first = socket.response(PATIENCE).await.unwrap();

    assert_eq!(first.head.status, 204);
    assert_eq!(first.body, Vec::<u8>::new());
    assert!(!first.head.fields.contains_key(REFUSAL_HEADER));
    socket.next();
    let canary = socket.response(PATIENCE).await.unwrap();

    assert_eq!(canary.head.status, 404);
    assert_eq!(canary.head.fields[REFUSAL_HEADER], HTTP_REFUSALS.path);
    assert!(socket.ended(PATIENCE).await);
    let messages = started.recorder.messages(1).await;

    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].0.data.as_ref(), cancel);
    started.stop().await;
}

#[tokio::test]
async fn shows_how_the_platform_reads_chunked_with_trailing_space_and_tab() {
    platform_framing_of(PlatformFraming {
        coding: "chunked \t",
        size: "8",
        ending: "\r\n",
    })
    .await;
}

#[tokio::test]
async fn shows_how_the_platform_reads_a_chunk_extension_after_whitespace() {
    platform_framing_of(PlatformFraming {
        coding: "chunked",
        size: "8 ;name",
        ending: "\r\n",
    })
    .await;
}

#[tokio::test]
async fn shows_how_the_platform_reads_leading_zeros_in_a_nine_digit_chunk_size() {
    for size in [
        "00000008",
        "000000008",
        "0000000008",
        "0000000000000000000008",
    ] {
        platform_framing_of(PlatformFraming {
            coding: "chunked",
            size,
            ending: "\r\n",
        })
        .await;
    }
}

#[tokio::test]
async fn shows_how_the_platform_reads_bare_lf_head_lines() {
    platform_framing_of(PlatformFraming {
        coding: "chunked",
        size: "8",
        ending: "\n",
    })
    .await;
}

// what a server that stops reading takes at most of what one socket pipelines: its platform's
// buffers and the loopback's are far below it
const MOST_TAKEN: usize = 64 * 1024 * 1024;

// the octets `socket` takes of `batch`, written again and again until a write waits a second or
// fails, or MOST_TAKEN went
async fn taken(socket: &mut TcpStream, batch: &[u8]) -> usize {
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
async fn is_kept(socket: &mut TcpStream) -> bool {
    use tokio::io::AsyncReadExt as _;

    let mut buffer = [0_u8; 4_096];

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

// the requests pipelined behind an answer held, past one read of any platform's
const PIPELINED: usize = 6_000;

// spec 15.12; RFC 9112 §9.3
#[tokio::test]
async fn stops_reading_requests_pipelined_behind_a_held_listen_and_keeps_its_socket() {
    use tokio::io::AsyncWriteExt as _;

    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let drawn = posted(
        port,
        &Post {
            fields: vec![format!("{LISTEN_HEADER}: ?1")],
            ..Post::default()
        },
    )
    .await;
    let token = &drawn.head.fields[CONNECTION_TOKEN_HEADER];
    let mut socket = TcpStream::connect((HOST, port)).await.unwrap();

    // * a listen held 30 s, then requests pipelined behind it, a thousand a write
    socket
        .write_all(
            head_of(
                ("GET", "/bead"),
                (
                    port,
                    &[
                        &format!("{CONNECTION_TOKEN_HEADER}: {token}"),
                        &format!("{AFTER_HEADER}: 0"),
                        &format!("{WAIT_HEADER}: 30000"),
                    ],
                ),
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    let batch =
        core::iter::repeat_n(head_of(("GET", "/other"), (port, &[])), 1_000).collect::<String>();
    let octets = taken(&mut socket, batch.as_bytes()).await;

    // what it took bounded, its socket neither ended nor reset, and the transport still serves
    assert!(octets < MOST_TAKEN, "{octets} octets taken");
    assert!(is_kept(&mut socket).await, "its socket kept");
    connect(&started).await;
    started.stop().await;
}

// spec 15.12: a listen's answer frees its place even when the read stop hides its client's close
#[tokio::test]
async fn frees_a_listen_within_maximum_wait_once_its_client_leaves_with_requests_pipelined_past_the_read_stop()
 {
    use tokio::io::AsyncWriteExt as _;

    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let started = started(&HttpTransportServerOptions {
        clock: Some(Arc::<SteppingClock>::clone(&clock)),
        maximum_wait: Some(Duration::from_secs(1)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let drawn = posted(
        port,
        &Post {
            fields: vec![format!("{LISTEN_HEADER}: ?1")],
            ..Post::default()
        },
    )
    .await;
    let token = &drawn.head.fields[CONNECTION_TOKEN_HEADER];
    let mut socket = TcpStream::connect((HOST, port)).await.unwrap();

    socket
        .write_all(
            head_of(
                ("GET", "/bead"),
                (
                    port,
                    &[
                        &format!("{CONNECTION_TOKEN_HEADER}: {token}"),
                        &format!("{AFTER_HEADER}: 0"),
                        &format!("{WAIT_HEADER}: 60000"),
                    ],
                ),
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    until(|| started.server.gauges().unwrap().counts["listens"] == 1).await;
    assert!(
        clock.dues().contains(&Duration::from_secs(1)),
        "maximumWait bounds its wait"
    );
    let batch =
        core::iter::repeat_n(head_of(("GET", "/other"), (port, &[])), 1_000).collect::<String>();
    let octets = taken(&mut socket, batch.as_bytes()).await;

    assert!(
        octets < MOST_TAKEN,
        "{octets} octets taken before the read stop"
    );
    assert!(
        is_kept(&mut socket).await,
        "the held listen keeps its socket"
    );
    drop(socket);
    clock.advance(Duration::from_secs(1)).await;
    until(|| started.server.gauges().unwrap().counts["listens"] == 0).await;

    let gauges = started.server.gauges().unwrap();

    assert_eq!(
        (
            gauges.counts["connections"],
            gauges.counts["waitingExchanges"],
            gauges.counts["bodyBytes"]
        ),
        (1, 0, 0)
    );
    assert_eq!(gauges.anomalies, Vec::<String>::new());
    assert_eq!(
        listen_of(port, (token, (Some("0"), Some("0"))))
            .await
            .response(PATIENCE)
            .await
            .unwrap()
            .head
            .status,
        204,
        "a listen's place is available on the kept Bead connection"
    );
    started.stop().await;
    assert_eq!(started.server.gauges().unwrap().counts["connections"], 0);
}

// spec 15.12; RFC 9112 §9.3
#[tokio::test]
async fn answers_every_request_pipelined_behind_a_held_listen_in_its_turn_once_the_listen_ends_and_keeps_its_socket()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let drawn = posted(
        port,
        &Post {
            fields: vec![format!("{LISTEN_HEADER}: ?1")],
            ..Post::default()
        },
    )
    .await;
    let token = &drawn.head.fields[CONNECTION_TOKEN_HEADER];
    let listen = exchange_of(
        port,
        head_of(
            ("GET", "/bead"),
            (
                port,
                &[
                    &format!("{CONNECTION_TOKEN_HEADER}: {token}"),
                    &format!("{AFTER_HEADER}: 0"),
                    &format!("{WAIT_HEADER}: 1000"),
                ],
            ),
        )
        .as_bytes(),
    )
    .await;

    // * a listen held 1 s, then requests pipelined behind it in one write, written by a task of
    // their own while the test reads
    listen.write_behind(
        core::iter::repeat_n(head_of(("GET", "/other"), (port, &[])), PIPELINED)
            .collect::<String>()
            .into_bytes(),
    );

    let mut statuses = Vec::with_capacity(PIPELINED.saturating_add(1));

    for _ in 0..=PIPELINED {
        statuses.push(listen.response(PATIENCE).await.unwrap().head.status);
        listen.pass();
    }

    // the listen's 204 once it ends, then each request's 404 in its turn
    let wrong: Vec<(usize, u16)> = statuses
        .iter()
        .enumerate()
        .filter(|(index, status)| **status != if *index == 0 { 204 } else { 404 })
        .map(|(index, status)| (index, *status))
        .take(8)
        .collect();

    assert_eq!(wrong, [], "answered out of turn");

    // * one more on the same socket, answered: the socket kept
    listen.write_behind(head_of(("GET", "/other"), (port, &["Connection: close"])).into_bytes());
    assert_eq!(listen.response(PATIENCE).await.unwrap().head.status, 404);
    started.stop().await;
}

// spec 15.12; RFC 9110 §8.6; RFC 9112 §9.3
#[tokio::test]
async fn writes_content_length_0_on_an_empty_answer_but_a_204_or_a_head_s_and_keeps_an_http_1_0_connection_kept_alive_behind_each()
 {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}\r\n");
    let pipelined = head_of(
        ("POST", "/bead"),
        (port, &[bead.trim_end(), "Content-Length: 0"]),
    );
    let kept = "Connection: keep-alive\r\n";
    let statuses_of = |came: &str| {
        came.match_indices("HTTP/1.")
            .filter_map(|(at, _)| came.get(at + 9..at + 12))
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };

    let cancel = envelope_of(CANCEL, (5, 0));
    let mut cancelled = format!(
        "POST /bead HTTP/1.0\r\nHost: {HOST}:{port}\r\n{bead}{kept}{CONNECTION_TOKEN_HEADER}: {token}\r\nContent-Length: {}\r\n\r\n",
        cancel.len()
    )
    .into_bytes();

    cancelled.extend_from_slice(&cancel);

    // each answer's length: 0, none on a 204 or a HEAD's
    for (first, status, lengths) in [
        (
            format!("POST /bead HTTP/1.0\r\nHost: {HOST}:{port}\r\n{bead}{kept}Content-Length: 0\r\n\r\n")
                .into_bytes(),
            "201",
            &[Some("0")][..],
        ),
        (
            format!("HEAD /bead HTTP/1.0\r\nHost: {HOST}:{port}\r\n{kept}\r\n").into_bytes(),
            "405",
            &[None][..],
        ),
        (
            format!("GET /other HTTP/1.0\r\nHost: {HOST}:{port}\r\n{kept}\r\n").into_bytes(),
            "404",
            &[Some("0")][..],
        ),
        (cancelled, "204", &[None][..]),
    ] {
        let mut socket = TcpStream::connect((HOST, port)).await.unwrap();
        let mut read = Vec::new();
        let mut buffer = [0_u8; 4_096];

        let mut request = first;

        request.extend_from_slice(pipelined.as_bytes());
        socket.write_all(&request).await.unwrap();

        while statuses_of(&text_of_latin1(&read)).len() < 2 {
            let count = patience(PATIENCE, socket.read(&mut buffer))
                .await
                .expect("read within patience")
                .unwrap();

            assert_ne!(count, 0, "kept: {}", text_of_latin1(&read));
            read.extend_from_slice(&buffer[..count]);
        }

        // the empty answer, kept alive, then the connect behind it
        let came = text_of_latin1(&read).to_ascii_lowercase();
        let answer = came.get(..came.find("\r\n\r\n").unwrap_or(came.len())).unwrap_or_default();
        let length = answer
            .split("\r\n")
            .find_map(|line| line.strip_prefix("content-length: "));

        assert_eq!(
            statuses_of(&text_of_latin1(&read)),
            [status, "201"],
            "{came}"
        );
        assert!(lengths.contains(&length), "{came}");
        assert!(!answer.contains("transfer-encoding"), "{came}");
        assert!(!came.contains("connection: close"), "{came}");
    }

    started.stop().await;
}

// spec 15.12; RFC 9112 §9.6
#[tokio::test]
async fn answers_a_request_that_carries_close_with_its_own_answer_and_reads_nothing_behind_it() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let drawn = started.recorder.told().connections.len();
    let bead = format!("Content-Type: {BEAD_MEDIA_TYPE}");
    let send_on = format!(
        "POST /bead HTTP/1.1\r\nHost: {HOST}:{port}\r\n{bead}\r\n{CONNECTION_TOKEN_HEADER}: {token}\r\nConnection: close\r\n"
    );
    let cancel = envelope_of(CANCEL, (5, 0));
    // * a connect pipelined behind each, in the same write
    let pipelined = head_of(("POST", "/bead"), (port, &[&bead, "Content-Length: 0"]));
    let mut cancelled = format!("{send_on}Content-Length: {}\r\n\r\n", cancel.len()).into_bytes();

    cancelled.extend_from_slice(&cancel);

    for (first, status) in [
        (cancelled, "204"),
        (
            format!("{send_on}Content-Length: 5\r\n\r\nabcde").into_bytes(),
            "400",
        ),
        (
            format!("GET /other HTTP/1.1\r\nHost: {HOST}:{port}\r\nConnection: close\r\n\r\n")
                .into_bytes(),
            "404",
        ),
    ] {
        let mut request = first;

        request.extend_from_slice(pipelined.as_bytes());

        let answer = read_to_end_of(port, &request).await;

        // its own answer alone, which closes its connection
        assert!(
            answer.starts_with(&format!("HTTP/1.1 {status} ")),
            "{answer}"
        );
        assert_eq!(answer.matches("HTTP/1.").count(), 1, "one answer: {answer}");
        assert!(
            answer
                .to_ascii_lowercase()
                .contains("\r\nconnection: close\r\n"),
            "{answer}"
        );
    }

    assert_eq!(
        started.recorder.told().connections.len(),
        drawn,
        "no connect pipelined"
    );
    started.stop().await;
}

// how long a test that sees no 100 waits for one, on the real clock: past every platform's
// one-second granularity, and under the 5 seconds of `body_grace_period` its server sets, so that a
// 100 owed would come and no 408 comes first
const NO_CONTINUE: Duration = Duration::from_secs(2);

// the options of a server that waits 5 seconds for a body withheld, whatever the default
fn waiting_for_bodies() -> HttpTransportServerOptions {
    HttpTransportServerOptions {
        body_grace_period: Some(Duration::from_secs(5)),
        ..HttpTransportServerOptions::default()
    }
}

// a `POST` on `token` whose head declares a cancel's length and carries a line of `Expect` for each
// of `expects`, its body left to come
fn expecting_head_of(port: u16, (token, expects): (&str, &[&str])) -> Vec<u8> {
    expecting_from(&format!("{HOST}:{port}"), (token, expects))
}

// spec 15.12; RFC 9110 §10.1.1: hyper sends 100 as the body is first read, even one that came with
// its head
#[tokio::test]
async fn sends_100_to_an_admitted_request_that_expects_it_and_sent_its_body_with_its_head_then_answers_it()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let mut request = expecting_head_of(port, (&token, &["100-continue"]));

    request.extend_from_slice(&envelope_of(CANCEL, (1, 0)));

    let exchange = exchange_of(port, &request).await;
    let interim = exchange.response(PATIENCE).await.unwrap();

    assert_eq!(
        (interim.head.status, interim.body),
        (100, Vec::new()),
        "its 100 first"
    );
    exchange.pass();

    let answer = exchange.response(PATIENCE).await.unwrap();

    assert_eq!(refusal_of(&answer.head), (204, None), "then its answer");
    started.stop().await;
}

// a `POST` on `token` from `host`, its head carrying a line of `Expect` for each of `expects` and
// declaring a cancel's length, its body left to come
fn expecting_from(host: &str, (token, expects): (&str, &[&str])) -> Vec<u8> {
    let mut lines = vec![
        "POST /bead HTTP/1.1".to_owned(),
        format!("Host: {host}"),
        format!("Content-Type: {BEAD_MEDIA_TYPE}"),
        format!("{CONNECTION_TOKEN_HEADER}: {token}"),
    ];

    lines.extend(expects.iter().map(|expect| format!("Expect: {expect}")));
    lines.push(format!(
        "Content-Length: {}",
        envelope_of(CANCEL, (1, 0)).len()
    ));
    lines.extend([String::new(), String::new()]);

    lines.join("\r\n").into_bytes()
}

// HTTP's own 417 (spec 15.12), read first: unmarked, its body empty, with none of the fields a
// response on the path carries, its connection closed
fn assert_expectation_failed(answer: &crate::testing::wire::Response, what: &str) {
    let fields = &answer.head.fields;

    assert_eq!(answer.head.status, 417, "{what}: its 417 first, {answer:?}");
    assert_eq!(
        fields.get("connection").map(String::as_str),
        Some("close"),
        "{what}: its connection closed"
    );

    for name in [
        "cache-control",
        "x-content-type-options",
        "vary",
        REFUSAL_HEADER,
    ] {
        assert!(!fields.contains_key(name), "{what}: no {name}, {fields:?}");
    }

    assert!(answer.body.is_empty(), "{what}: its body empty");
}

// spec 15.6, 15.12; RFC 9110 §5.6.1.2, §10.1.1, §15.5.18: an `Expect` other than `100-continue`
// alone is answered 417 as HTTP refuses of its own, the last of those refusals, before the host;
// its half over HTTP/2 is `over_tls`'s
#[tokio::test]
async fn answers_417_to_an_expect_other_than_100_continue_alone_after_http_s_own_refusals_and_before_its_host_serves_one_that_holds_no_member_and_over_http_2_resets_its_stream_no_error_after_the_417_its_session_kept()
 {
    let started = started(&waiting_for_bodies()).await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let own = format!("{HOST}:{port}");

    // each body declared and withheld: its 417 first, no 100 before it, then its socket's end; from
    // a host the server does not take too, the 417 coming before the host is judged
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
        let what = format!("{host}, {expects:?}");
        let exchange = exchange_of(port, &expecting_from(host, (&token, expects))).await;
        let answer = exchange
            .response(PATIENCE)
            .await
            .unwrap_or_else(|failed| panic!("{what}: {failed}"));

        assert_expectation_failed(&answer, &what);
        assert_eq!(
            exchange.next(PATIENCE).await,
            Some(crate::testing::wire::Heard::End),
            "{what}: then its socket's end"
        );
    }

    // one that holds no member, its body sent whole: served as one that carries none
    for (expect, call_id) in [("", 1), (",", 3)] {
        let mut request = expecting_head_of(port, (&token, &[expect]));

        request.extend_from_slice(&envelope_of(CANCEL, (call_id, 0)));

        let answer = exchange_of(port, &request)
            .await
            .response(PATIENCE)
            .await
            .unwrap();

        assert_eq!(
            refusal_of(&answer.head),
            (204, None),
            "{expect:?}: served, its answer first"
        );
    }

    // 100-continue in any case: its 100, its body, then its answer
    let cased = exchange_of(port, &expecting_head_of(port, (&token, &["100-Continue"]))).await;
    let interim = cased.response(PATIENCE).await.unwrap();

    assert_eq!(interim.head.status, 100, "100-Continue: its 100");
    cased.pass();
    cased.write(&envelope_of(CANCEL, (5, 0))).await.unwrap();
    assert_eq!(
        refusal_of(&cased.response(PATIENCE).await.unwrap().head),
        (204, None),
        "100-Continue: its answer"
    );

    // HTTP's own 400 before the 417; the lone token from a host it does not take, its 403 with no
    // 100 before it
    let malformed = exchange_of(port, &expecting_from("a@b", (&token, &["foo"])))
        .await
        .response(PATIENCE)
        .await
        .unwrap();

    assert_eq!(
        (refusal_of(&malformed.head), malformed.body.is_empty()),
        ((400, None), true),
        "foo beside Host: a@b, HTTP's own 400 first"
    );

    let elsewhere = exchange_of(
        port,
        &expecting_from("elsewhere.test", (&token, &["100-continue"])),
    )
    .await;
    let refused = elsewhere.response(PATIENCE).await.unwrap();

    assert_eq!(
        refusal_of(&refused.head),
        (403, Some(HTTP_REFUSALS.host.to_owned())),
        "the lone token from a host it does not take: its 403 first"
    );
    assert_eq!(
        elsewhere.next(PATIENCE).await,
        Some(crate::testing::wire::Heard::End),
        "its 403's socket's end"
    );

    // * the 403 alone told: a server tells a refusal in the turn that writes it
    assert_eq!(
        started
            .recorder
            .told()
            .refusals
            .iter()
            .map(|refusal| (refusal.status, refusal.reason.as_str()))
            .collect::<Vec<_>>(),
        [(403, HTTP_REFUSALS.host)],
        "no 417 told, nor HTTP's own 400"
    );
    started.stop().await;

    over_tls::answers_417_over_http_2_then_resets_its_stream_no_error().await;
}

// `head` and a body of `length` bytes written at once on a socket of its own, while what comes is
// read: the head of its response, and whether its socket then ended, closed or reset
async fn answered_behind(
    port: u16,
    (head, length): (&[u8], usize),
) -> (Option<crate::testing::wire::ResponseHead>, bool) {
    let (mut reading, mut writing) = TcpStream::connect((HOST, port)).await.unwrap().into_split();
    let mut request = head.to_vec();

    request.resize(head.len().saturating_add(length), 0);

    // * a write refused is no failure: its server may close behind its answer; its socket held
    // open past it, as a client still sending holds it
    let sending = crate::testing::spawn(async move {
        writing.write_all(&request).await.ok();
        core::future::pending::<()>().await;
    });
    let mut reader = ResponseReader::new();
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

// spec 15.12; RFC 9112 §9.6: its socket closes in stages behind the 417, so a body sent at once
// behind its head does not reset what its client has still to read; a reset once it read the 417
// counts as its end
#[tokio::test]
async fn reads_on_behind_a_417_to_an_expect_whose_request_sends_a_large_body_at_once_its_client_reading_the_417()
 {
    const LARGE: usize = 8_000_000;

    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let head = head_of(
        ("POST", "/bead"),
        (
            port,
            &[
                &format!("Content-Type: {BEAD_MEDIA_TYPE}"),
                &format!("{CONNECTION_TOKEN_HEADER}: {token}"),
                "Expect: foo",
                &format!("Content-Length: {LARGE}"),
            ],
        ),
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

    started.stop().await;
}

// a listener of closes whose first holds the stop under way until its test lets it go, so that an
// exchange comes as it stops
struct HoldingStop {
    reached: tokio::sync::mpsc::UnboundedSender<()>,
    go: Mutex<std::sync::mpsc::Receiver<()>>,
    is_held: AtomicBool,
}

impl ServerListener for HoldingStop {
    fn on_close(&self, _was_clean: bool, _connection_handle: &ConnectionHandle) {
        if self.is_held.swap(true, Ordering::SeqCst) {
            return;
        }

        self.reached.send(()).ok();

        // ! its stop's thread held, as no turn of Bead's is: the exchange is served on another of
        // its runtime's, which its test gives it
        let go = self.go.lock().unwrap();

        go.recv_timeout(PATIENCE).ok();
    }
}

// spec 15.9, 15.12; RFC 9110 §10.1.1: each gate before the body is judged before any 100 hyper
// would send as the body is first read
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn judges_a_stop_under_way_and_a_listen_before_any_100_its_request_expects() {
    let started = started(&waiting_for_bodies()).await;
    let port = started.port;
    let (_, token) = connect(&started).await;
    let (_, listening) = connect_listening(&started).await;

    // a listen that declares a body: 400 on a connection that said it listens, 409 on one that
    // did not, each first
    for (on, refused) in [
        (listening.as_str(), (400, HTTP_REFUSALS.malformed)),
        (token.as_str(), (409, HTTP_REFUSALS.listen_undeclared)),
    ] {
        let listen = head_of(
            ("GET", "/bead"),
            (
                port,
                &[
                    &format!("{CONNECTION_TOKEN_HEADER}: {on}"),
                    "bead-after: 0",
                    "Expect: 100-continue",
                    "Content-Length: 8",
                ],
            ),
        );
        let answer = exchange_of(port, listen.as_bytes())
            .await
            .response(PATIENCE)
            .await
            .unwrap();

        assert_eq!(
            refusal_of(&answer.head),
            (refused.0, Some(refused.1.to_owned())),
            "a listen with a body: {refused:?} first"
        );
    }

    // a socket served a connect and kept alive, on which a POST comes as the server stops
    let kept = posting(port, &Post::default()).await;

    assert_eq!(
        kept.response(PATIENCE).await.unwrap().head.status,
        201,
        "served, its socket kept"
    );
    kept.pass();

    let (reached, mut reaching) = tokio::sync::mpsc::unbounded_channel();
    let (going, go) = std::sync::mpsc::channel();

    started.server.listen(Arc::new(HoldingStop {
        reached,
        go: Mutex::new(go),
        is_held: AtomicBool::new(false),
    }));

    let server = started.server.clone();
    let stopping = crate::testing::spawn(async move { server.stop().await });

    patience(PATIENCE, reaching.recv())
        .await
        .expect("its stop under way");
    kept.write(&expecting_head_of(port, (&token, &["100-continue"])))
        .await
        .unwrap();

    let answer = kept.response(PATIENCE).await;

    going.send(()).ok();
    assert_eq!(
        answer.map(|answer| refusal_of(&answer.head)),
        Ok((404, Some(HTTP_REFUSALS.connection_unknown.to_owned()))),
        "a POST as it stops: its 404 first"
    );
    patience(PATIENCE, stopping)
        .await
        .expect("a stop within patience")
        .unwrap()
        .expect("a stop");
}

#[tokio::test]
async fn refuses_a_request_on_a_call_id_already_waiting_409() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (handle, token) = connect(&started).await;
    let first = asking(&started, (&token, envelope_of(REQUEST, (7, 0)))).await;

    assert_eq!(first.head(PATIENCE).await.unwrap().status, 200, "the first");

    let again = posted_on(&started, (&token, envelope_of(REQUEST, (7, 0)))).await;

    assert_eq!(
        refusal_of(&again.head),
        (409, Some(HTTP_REFUSALS.call_waiting.to_owned())),
        "again"
    );
    started
        .send(&envelope_of(RESULT, (7, 0)), &handle)
        .await
        .unwrap();
    assert_eq!(
        first.response(PATIENCE).await.unwrap().body,
        envelope_of(RESULT, (7, 0)),
        "the first answered"
    );
    started.stop().await;
}

// spec 15.12.4
#[tokio::test]
async fn bounds_its_connections_and_those_of_one_address_the_requests_one_waits_on_and_the_bytes_of_body_under_way()
 {
    let started = started(&HttpTransportServerOptions {
        body_bytes_budget: Some(32),
        maximum_connections: Some(2),
        maximum_connections_per_address: Some(1),
        maximum_waiting_exchanges: Some(1),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let (handle, token) = connect(&started).await;
    let response = posted(started.port, &Post::default()).await;

    // one address, one connection: busy, and told when to come back
    assert_eq!(
        (
            refusal_of(&response.head),
            response.head.fields.get("retry-after").cloned()
        ),
        (
            (503, Some(HTTP_REFUSALS.busy.to_owned())),
            Some("1".to_owned())
        ),
        "a second connection of its address"
    );

    let waiting = asking(&started, (&token, envelope_of(REQUEST, (1, 0)))).await;

    assert_eq!(waiting.head(PATIENCE).await.unwrap().status, 200, "waiting");

    let crowded = posted_on(&started, (&token, envelope_of(REQUEST, (3, 0)))).await;
    // a cancel takes no place: it is never refused for the requests waiting
    let cancel = posted_on(&started, (&token, envelope_of(CANCEL, (9, 0)))).await;

    assert_eq!(
        (refusal_of(&crowded.head), cancel.head.status),
        ((429, Some(HTTP_REFUSALS.busy.to_owned())), 204),
        "crowded, and a cancel"
    );
    started
        .send(&envelope_of(RESULT, (1, 0)), &handle)
        .await
        .unwrap();
    waiting.response(PATIENCE).await.unwrap();

    let heavy = posted_on(&started, (&token, envelope_of(REQUEST, (5, 32)))).await;

    assert_eq!(
        refusal_of(&heavy.head),
        (503, Some(HTTP_REFUSALS.busy.to_owned())),
        "past the bytes under way"
    );
    started.stop().await;
}

// spec 15.12
#[tokio::test]
async fn gauges_the_connections_its_busiest_address_holds_against_maximum_connections_per_address_which_its_health_warns_on_at_80()
 {
    // the clients behind a proxy it names, each its address, as a proxy it does not name holds
    // every client behind it as its own
    let started = started(&HttpTransportServerOptions {
        maximum_connections_per_address: Some(5),
        trusted_proxies: Some(vec![HOST.to_owned()]),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let draw = |address: &'static str| {
        let port = started.port;

        async move {
            posted(
                port,
                &Post {
                    fields: vec![format!("X-Forwarded-For: {address}")],
                    ..Post::default()
                },
            )
            .await
        }
    };
    let check_of = || {
        let gauges = started.server.gauges().unwrap();
        let held = gauges.connection_handles.clone();
        let health = crate::server::health_of(&crate::server::ServerGauges {
            router: crate::server::LayerGauges::default(),
            server: crate::server::LayerGauges::default(),
            sessions: crate::server::LayerGauges::default(),
            transport: crate::server::layer_gauges_of(gauges, &held),
        });
        let check = &health.checks["transport:largestAddressConnections"][0];

        (
            check.observed_value,
            check.output.clone().unwrap_or_default(),
            check.status,
        )
    };
    let gauges = started.server.gauges().unwrap();

    assert_eq!(
        (
            gauges.counts.get("largestAddressConnections"),
            gauges.ceilings.get("largestAddressConnections")
        ),
        (Some(&0), Some(&5)),
        "none yet, under its ceiling"
    );

    for address in ["10.0.0.3", "10.0.0.3", "10.0.0.3", "10.0.0.4"] {
        assert_eq!(draw(address).await.head.status, 201, "drawn");
    }

    assert_eq!(
        check_of(),
        (3, "3 of 5".to_owned(), crate::server::HealthStatus::Pass),
        "the busiest address"
    );
    // the busiest address at 80% of its ceiling warns, before its first 503
    draw("10.0.0.3").await;
    assert_eq!(
        check_of(),
        (4, "4 of 5".to_owned(), crate::server::HealthStatus::Warn),
        "at 80%"
    );
    draw("10.0.0.3").await;

    let refused = draw("10.0.0.3").await;

    assert_eq!(
        (refusal_of(&refused.head), check_of()),
        (
            (503, Some(HTTP_REFUSALS.busy.to_owned())),
            (5, "5 of 5".to_owned(), crate::server::HealthStatus::Warn)
        ),
        "past its ceiling"
    );
    started.stop().await;
    assert_eq!(
        started
            .server
            .gauges()
            .unwrap()
            .counts
            .get("largestAddressConnections"),
        Some(&0),
        "none once stopped"
    );
}

#[tokio::test]
async fn closes_a_connection_on_its_delete_a_request_handed_on_learns_it_by_its_exchange_cut() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (handle, token) = connect(&started).await;
    let waiting = asking(&started, (&token, envelope_of(REQUEST, (1, 0)))).await;

    assert_eq!(
        waiting.head(PATIENCE).await.unwrap().status,
        200,
        "its head"
    );

    let deleted = raw_answer_of(
        started.port,
        head_of(
            ("DELETE", "/bead"),
            (
                started.port,
                &[&format!("{CONNECTION_TOKEN_HEADER}: {token}")],
            ),
        )
        .as_bytes(),
    )
    .await;

    assert_eq!(deleted.status, 204, "its DELETE");
    // its head was out: nothing of a 404 can follow, so its body is cut, as a lost one's is
    assert!(
        waiting.response(PATIENCE).await.is_err(),
        "its exchange cut"
    );

    let told = started.recorder.told();

    assert_eq!(
        told.closes,
        vec![(true, Arc::clone(&handle))],
        "its close, clean"
    );
    assert!(started.server.clients().is_empty(), "no client left");
    assert!(
        started
            .server
            .gauges()
            .unwrap()
            .connection_handles
            .is_empty(),
        "none gauged"
    );
    assert!(
        !format!("{told:?}").contains(&token),
        "the token shown nowhere"
    );

    let after = posted_on(&started, (&token, envelope_of(REQUEST, (3, 0)))).await;

    assert_eq!(
        refusal_of(&after.head),
        (404, Some(HTTP_REFUSALS.connection_unknown.to_owned())),
        "after it"
    );
    // an answer for it goes nowhere
    started
        .send(&envelope_of(RESULT, (1, 0)), &handle)
        .await
        .expect("nowhere");
    started.stop().await;
}

#[tokio::test]
async fn closes_a_connection_the_server_closes_cutting_the_exchange_of_a_request_it_handed_on() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (handle, token) = connect(&started).await;
    let waiting = asking(&started, (&token, envelope_of(REQUEST, (1, 0)))).await;

    assert_eq!(
        waiting.head(PATIENCE).await.unwrap().status,
        200,
        "its head"
    );
    assert!(started.server.close(&handle).await, "it held it");
    assert!(
        waiting.response(PATIENCE).await.is_err(),
        "its exchange cut"
    );

    let told = started.recorder.told();

    assert_eq!(
        (told.messages.len(), told.closes),
        (1, vec![(true, handle)]),
        "its close, clean"
    );
    started.stop().await;
}

#[tokio::test]
async fn closes_a_connection_the_server_closes_as_the_request_is_handed_on_cutting_its_exchange_after_its_head()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (handle, token) = connect(&started).await;

    started.server.listen(Arc::new(Hearing {
        server: started.server.clone(),
        heard: |server: &HttpTransportServer, _: &TransportMessage, handle: &ConnectionHandle| {
            drop(server.close(handle));
        },
    }));

    let waiting = asking(&started, (&token, envelope_of(REQUEST, (1, 0)))).await;

    // the router had it, so never a refusal, which says nothing was tried: a 200 whose body is
    // cut, or, the cut overtaking its head, an exchange lost before any status
    if let Ok(head) = waiting.head(PATIENCE).await {
        assert_eq!(
            (
                head.status,
                head.fields.get("content-type").map(String::as_str),
                head.fields.get("cache-control").map(String::as_str),
                head.fields.get(REFUSAL_HEADER)
            ),
            (200, Some(BEAD_MEDIA_TYPE), Some("no-store"), None),
            "its head"
        );
        assert!(waiting.response(PATIENCE).await.is_err(), "its body cut");
    }

    let told = started.recorder.told();

    assert_eq!(
        (told.messages.len(), told.closes),
        (1, vec![(true, handle)]),
        "its close, clean"
    );
    started.stop().await;
}

#[tokio::test]
async fn closes_a_connection_whose_exchange_was_lost_before_its_answer() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (handle, token) = connect(&started).await;
    let head = asking(&started, (&token, envelope_of(REQUEST, (1, 0)))).await;

    assert_eq!(head.head(PATIENCE).await.unwrap().status, 200, "its head");

    head.destroy();

    assert_eq!(
        started.recorder.closes(1).await,
        vec![(false, handle)],
        "its close, unclean"
    );
    // nor does a connection's end show its token: no event, message, close or error
    assert!(
        !format!(
            "{:?}{:?}",
            started.recorder.told(),
            started.server.clients()
        )
        .contains(&token),
        "the token shown nowhere"
    );
    started.stop().await;
}

#[tokio::test]
async fn sends_a_connection_that_does_not_listen_its_answers_alone_anything_else_of_the_server_s_own_rejects()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (handle, _) = connect(&started).await;

    for kind in [
        EnvelopeKind::Notification,
        EnvelopeKind::Request,
        EnvelopeKind::Credit,
    ] {
        let sent = started
            .send(&envelope_of(kind.byte(), (2, 0)), &handle)
            .await;

        assert!(
            sent.is_err_and(|error| error
                .to_string()
                .contains("this connection does not listen")),
            "{kind:?}"
        );
    }

    let short = started.send(&[0; 4], &handle).await;

    assert!(
        short.is_err_and(
            |error| error.to_string() == "an HTTP exchange carries one envelope, as bytes"
        ),
        "four bytes"
    );
    started.stop().await;
}

#[tokio::test]
async fn resolves_a_send_for_a_handle_nobody_holds() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let nobody: ConnectionHandle = Arc::from("type=HTTP;ip=127.0.0.1;ordinal=9");

    started
        .send(&envelope_of(RESULT, (1, 0)), &nobody)
        .await
        .expect("settled");
    started.stop().await;
}

#[tokio::test]
async fn draws_a_connection_whose_connection_listener_throws_the_next_listener_told_the_throw_reported_with_it()
 {
    let started = started_behind(
        Arc::new(Throwing {
            on_connection: true,
            ..Throwing::default()
        }),
        &HttpTransportServerOptions::default(),
    )
    .await;
    let response = posted(started.port, &Post::default()).await;
    let handle = Arc::clone(&started.server.clients().last().unwrap().connection_handle);
    let told = started.recorder.told();

    // drawn and given out: its 201 and its token, the connection among those it holds
    assert_eq!(response.head.status, 201, "its 201");
    assert!(
        is_token(&response.head.fields[CONNECTION_TOKEN_HEADER]),
        "its token"
    );
    assert_eq!(told.connections, vec![Arc::clone(&handle)], "the next told");
    assert_eq!(
        told.errors,
        vec![(
            "a listener panicked: a connection listener that throws".to_owned(),
            Some(Arc::clone(&handle))
        )],
        "the throw reported with it"
    );

    let gauges = started.server.gauges().unwrap();

    assert_eq!(
        (gauges.counts["connections"], gauges.counts["addresses"]),
        (1, 1),
        "counted"
    );
    assert!(told.closes.is_empty(), "no close");
    started.stop().await;
}

#[tokio::test]
async fn hands_on_a_request_whose_message_listener_throws_its_answer_still_written_the_throw_reported_with_its_connection()
 {
    let started = started_behind(
        Arc::new(Throwing {
            on_message: true,
            ..Throwing::default()
        }),
        &HttpTransportServerOptions::default(),
    )
    .await;
    let (handle, token) = connect(&started).await;

    for (round, call_id) in [(1, 1), (2, 3)] {
        let asked = asking(&started, (&token, envelope_of(REQUEST, (call_id, 0)))).await;

        // the listener after it heard it, and its exchange still waits for its answer
        started.recorder.messages(round).await;
        until(|| gauge(&started.server, "waitingExchanges") == 1).await;
        started
            .send(&envelope_of(RESULT, (call_id, 3)), &handle)
            .await
            .unwrap();

        let response = asked.response(PATIENCE).await.unwrap();

        assert_eq!(
            (response.head.status, response.body),
            (200, envelope_of(RESULT, (call_id, 3))),
            "its answer, round {round}"
        );
        assert_eq!(
            started.recorder.errors(round).await,
            vec![
                (
                    "a listener panicked: a message listener that throws".to_owned(),
                    Some(Arc::clone(&handle))
                );
                round
            ],
            "each throw reported"
        );
        assert_eq!(
            gauge(&started.server, "waitingExchanges"),
            0,
            "none waiting"
        );
    }

    assert_eq!(started.server.clients().len(), 1, "its connection kept");
    assert!(started.recorder.told().closes.is_empty(), "no close");
    started.stop().await;
}

#[expect(
    clippy::too_many_lines,
    reason = "each option refused written whole, as the other sides' twins write them"
)]
#[test]
fn refuses_options_it_cannot_hold() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let _entered = runtime.enter();

    for (name, options) in [
        (
            "bodyBytesBudget",
            HttpTransportServerOptions {
                body_bytes_budget: Some(0),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "maximumBodyBytes",
            HttpTransportServerOptions {
                maximum_body_bytes: Some(0),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "maximumConnectionsPerAddress",
            HttpTransportServerOptions {
                maximum_connections_per_address: Some(0),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "maximumConnections",
            HttpTransportServerOptions {
                maximum_connections: Some(0),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "maximumWaitingExchanges",
            HttpTransportServerOptions {
                maximum_waiting_exchanges: Some(0),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "exchangeTimeout",
            HttpTransportServerOptions {
                exchange_timeout: Some(Duration::from_millis(2_147_483_648)),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "exchangeTimeout",
            HttpTransportServerOptions {
                exchange_timeout: Some(Duration::from_micros(500)),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "inactivityTimeout",
            HttpTransportServerOptions {
                inactivity_timeout: Some(Duration::ZERO),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "maximumWait",
            HttpTransportServerOptions {
                maximum_wait: Some(Duration::from_micros(500)),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "maximumWait",
            HttpTransportServerOptions {
                maximum_wait: Some(NEVER),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "maximumOutboxBytes",
            HttpTransportServerOptions {
                maximum_outbox_bytes: Some(0),
                ..HttpTransportServerOptions::default()
            },
        ),
    ] {
        let refused = HttpTransportServer::new(&options).expect_err(name);

        assert!(refused.to_string().starts_with(name), "{refused}");
    }

    for (exchange_timeout, inactivity_timeout, maximum_wait) in [
        (NEVER, NEVER, None),
        (
            Duration::from_millis(1),
            Duration::from_millis(1),
            Some(Duration::from_millis(1)),
        ),
    ] {
        HttpTransportServer::new(&HttpTransportServerOptions {
            exchange_timeout: Some(exchange_timeout),
            inactivity_timeout: Some(inactivity_timeout),
            maximum_wait,
            ..HttpTransportServerOptions::default()
        })
        .expect("taken");
    }
}

// spec 15.12
fn compares_host_configuration() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let _entered = runtime.enter();
    let built = |hosts: &[&str], origins: &[&str]| {
        HttpTransportServer::new(&HttpTransportServerOptions {
            hosts: Some(hosts.iter().map(|host| (*host).to_owned()).collect()),
            origins: Some(origins.iter().map(|origin| (*origin).to_owned()).collect()),
            ..HttpTransportServerOptions::default()
        })
        .is_ok()
    };

    assert!(!built(&["bead.test:8080"], &[]), "a host with a port");
    assert!(!built(&["bead.test", "bead.test:8080"], &[]), "a second");
    assert!(!built(&["bead.test", "*"], &[]), "* beside a name");
    assert!(!built(&[], &["*"]), "an origin *");
    assert!(
        !built(&[], &["https://bead.test/"]),
        "an origin with a path"
    );
    assert!(
        !built(&["*"], &["https://bead.test", "null"]),
        "an origin null"
    );
    assert!(built(&["*"], &["https://bead.test"]), "taken");
}

#[tokio::test]
async fn keeps_a_connection_whose_refused_exchange_lost_its_socket_and_closes_one_whose_answer_could_not_be_written()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let (handle, token) = connect(&started).await;
    // a refusal whose socket went before it was read
    let mut refused = RawSocket::on(port).await;

    refused
        .write(
            &Post {
                token: Some(&token),
                body: envelope_of(REQUEST, (2, 0)),
                ..Post::default()
            }
            .request(port),
        )
        .await
        .unwrap();
    refused.reset();
    rest(Duration::from_millis(100)).await;

    assert!(started.recorder.told().closes.is_empty(), "kept");

    // an answer its client does not take, then its socket gone
    let mut asked = RawSocket::on(port).await;

    asked
        .write(
            &Post {
                token: Some(&token),
                body: envelope_of(REQUEST, (1, 0)),
                ..Post::default()
            }
            .request(port),
        )
        .await
        .unwrap();
    asked.head(PATIENCE).await.expect("its head");

    let message = TransportMessage {
        caller_address: None,
        data: Bytes::from(envelope_of(RESULT, (1, 33_554_432))),
        credential: None,
        address: None,
        port: None,
        is_credential: false,
        may_overtake: false,
        is_text: false,
    };
    let Sent::Later(sending) = started.server.send(message, &handle).unwrap() else {
        panic!("an answer settles later");
    };

    asked.reset();

    let sent = patience(PATIENCE, sending).await.unwrap();

    assert!(
        sent.is_err_and(
            |error| error.to_string() == "the exchange closed before its answer went out"
        ),
        "its answer could not be written"
    );

    // a request that failed as it came lets go of what it held, and its connection is lost
    let mut broken = RawSocket::on(port).await;

    broken
        .write(chunked_head_of(port, &token).as_bytes())
        .await
        .unwrap();
    broken
        .write(&chunk_of(&envelope_of(REQUEST, (3, 0))))
        .await
        .unwrap();
    until(|| gauge(&started.server, "bodyBytes") == 8).await;
    broken.reset();

    assert_eq!(
        started.recorder.closes(1).await,
        vec![(false, handle)],
        "its connection lost"
    );
    until(|| gauge(&started.server, "bodyBytes") == 0).await;
    started.stop().await;
}

#[tokio::test]
async fn bounds_the_exchanges_under_way_on_one_connection_bodies_still_coming_included_and_closes_it_once_however_many_it_loses_after()
 {
    let started = started(&HttpTransportServerOptions {
        maximum_waiting_exchanges: Some(1),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let (handle, token) = connect(&started).await;
    // two bodies still coming, their prefix unread: under way, waiting for nothing yet
    let mut coming = Vec::new();

    for _ in 0..2 {
        let mut socket = RawSocket::on(port).await;

        socket
            .write(post_head_of(port, (&token, 16)).as_bytes())
            .await
            .unwrap();
        coming.push(socket);
    }

    rest(Duration::from_millis(50)).await;

    let third = raw_answer_of(port, post_head_of(port, (&token, 16)).as_bytes()).await;

    assert_eq!(
        (third.status, third.refusal),
        (429, Some(HTTP_REFUSALS.busy.to_owned())),
        "the third"
    );

    // closed, then each body's socket gone: the connection closes once
    started.server.close(&handle).await;

    for socket in coming {
        drop(socket);
    }

    rest(Duration::from_millis(100)).await;

    assert_eq!(
        started.recorder.told().closes,
        vec![(true, handle)],
        "closed once"
    );
    started.stop().await;
}

#[tokio::test]
async fn closes_the_socket_behind_a_refusal_of_a_body_it_will_not_read_over_http_1_alone() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let connection_of = async |fields: &[&str], body: &[u8]| {
        let mut request = head_of(("POST", "/bead"), (port, fields)).into_bytes();

        request.extend_from_slice(body);

        let answer = raw_answer_of(port, &request).await;

        (answer.refusal, answer.fields.get("connection").cloned())
    };

    // a 400 is a refusal too; and a body of no declared length, chunked, is a body all the same
    assert_eq!(
        vec![
            connection_of(&["Content-Type: text/plain", "Content-Length: 8"], &[7; 8]).await,
            connection_of(
                &["Content-Type: text/plain", "Transfer-Encoding: chunked"],
                b"8\r\n77777777\r\n0\r\n\r\n"
            )
            .await,
            connection_of(
                &[
                    &format!("Content-Type: {BEAD_MEDIA_TYPE}"),
                    &format!("{CONNECTION_TOKEN_HEADER}: not-a-token"),
                    "Content-Length: 8"
                ],
                &[7; 8]
            )
            .await,
        ],
        vec![
            (
                Some(HTTP_REFUSALS.type_refused.to_owned()),
                Some("close".to_owned())
            ),
            (
                Some(HTTP_REFUSALS.type_refused.to_owned()),
                Some("close".to_owned())
            ),
            (
                Some(HTTP_REFUSALS.malformed.to_owned()),
                Some("close".to_owned())
            ),
        ],
        "each closed"
    );
    started.stop().await;
}

#[tokio::test]
async fn bounds_its_connections_all_together_whichever_address_each_comes_from() {
    let started = started(&HttpTransportServerOptions {
        maximum_connections: Some(1),
        trusted_proxies: Some(vec![HOST.to_owned()]),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let from = |address: &str| Post {
        fields: vec![format!("X-Forwarded-For: {address}")],
        ..Post::default()
    };

    assert_eq!(
        posted(started.port, &from("10.0.0.1")).await.head.status,
        201,
        "the first"
    );
    assert_eq!(
        refusal_of(&posted(started.port, &from("10.0.0.2")).await.head),
        (503, Some(HTTP_REFUSALS.busy.to_owned())),
        "another address's"
    );
    started.stop().await;
}

#[tokio::test]
async fn ends_a_request_whose_connection_closes_as_its_body_comes_with_the_marked_404_its_head_not_out_yet()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (handle, token) = connect(&started).await;
    let envelope = envelope_of(REQUEST, (1, 8));
    let mut socket = RawSocket::on(started.port).await;

    socket
        .write(post_head_of(started.port, (&token, envelope.len())).as_bytes())
        .await
        .unwrap();
    socket.write(&envelope[..12]).await.unwrap();
    until(|| gauge(&started.server, "waitingExchanges") == 1).await;

    assert!(
        socket.head(Duration::from_millis(50)).await.is_none(),
        "nothing written yet"
    );

    started.server.close(&handle).await;

    let head = socket.head(PATIENCE).await.expect("its 404");

    assert_eq!(
        refusal_of(&head),
        (404, Some(HTTP_REFUSALS.connection_unknown.to_owned())),
        "its connection gone"
    );

    socket.write(&envelope[12..]).await.ok();

    assert!(socket.ended(PATIENCE).await, "its socket closed");
    assert_eq!(
        socket
            .reader
            .response()
            .map(|response| response.body.clone()),
        Some(Vec::new()),
        "its body empty"
    );
    assert!(
        started.recorder.told().messages.is_empty(),
        "nothing handed on"
    );
    started.stop().await;
}

// ! an envelope read whole and its connection's DELETE: the envelope told before the close, or
// never, so the router never holds a connection closed
#[tokio::test]
async fn answers_the_marked_404_an_envelope_whose_connection_a_delete_closes_as_it_is_handed_on_and_tells_nothing_of_it_after_its_close()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let mut handles = Vec::new();

    for kind in [CANCEL, REQUEST] {
        let (handle, token) = connect(&started).await;

        // its connection paused, so its body read whole waits before it is handed on
        started.server.pause(&handle);

        let coming = asking(&started, (&token, envelope_of(kind, (1, 0)))).await;

        until(|| gauge(&started.server, "bodyBytes") == 8).await;

        let deleted = raw_answer_of(
            port,
            head_of(
                ("DELETE", "/bead"),
                (port, &[&format!("{CONNECTION_TOKEN_HEADER}: {token}")]),
            )
            .as_bytes(),
        )
        .await;

        assert_eq!(deleted.status, 204, "its DELETE");
        assert_eq!(
            refusal_of(&coming.head(PATIENCE).await.unwrap()),
            (404, Some(HTTP_REFUSALS.connection_unknown.to_owned())),
            "its envelope's exchange"
        );
        handles.push(handle);
    }

    let told = started.recorder.told();

    assert!(told.messages.is_empty(), "nothing handed on");
    assert_eq!(
        told.closes,
        handles
            .iter()
            .map(|handle| (true, Arc::clone(handle)))
            .collect::<Vec<_>>(),
        "each closed"
    );
    // the 404 that ends an exchange as its connection closes is no refusal its server judged
    assert!(told.refusals.is_empty(), "no refusal");
    assert_eq!(
        (
            gauge(&started.server, "connections"),
            gauge(&started.server, "waitingExchanges")
        ),
        (0, 0),
        "nothing kept"
    );
    started.stop().await;
}

#[tokio::test]
async fn answers_a_request_an_answer_comes_for_between_its_body_s_end_and_its_hand_on_never_handing_it_on()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (handle, token) = connect(&started).await;

    // its body read whole, held at its connection's gate
    started.server.pause(&handle);

    let coming = asking(&started, (&token, envelope_of(REQUEST, (1, 0)))).await;

    until(|| gauge(&started.server, "waitingExchanges") == 1).await;
    started
        .send(&envelope_of(RESULT, (1, 0)), &handle)
        .await
        .unwrap();

    let response = coming.response(PATIENCE).await.unwrap();

    assert_eq!(
        (response.head.status, response.body),
        (200, envelope_of(RESULT, (1, 0))),
        "answered as it waited"
    );

    started.server.resume(&handle);
    rest(Duration::from_millis(50)).await;

    assert!(
        started.recorder.told().messages.is_empty(),
        "never handed on"
    );
    started.stop().await;
}

#[tokio::test]
async fn keeps_the_socket_of_an_exchange_whose_connection_closed_as_its_body_came_read_whole_and_closes_the_one_of_a_refusal_whose_body_goes_unread()
 {
    let started = started(&HttpTransportServerOptions::default()).await;
    let port = started.port;
    let (handle, token) = connect(&started).await;
    let mut coming = RawSocket::on(port).await;
    let mut after = RawSocket::on(port).await;

    coming
        .write(post_head_of(port, (&token, 16)).as_bytes())
        .await
        .unwrap();
    coming.write(&envelope_of(CANCEL, (3, 0))).await.unwrap();
    until(|| gauge(&started.server, "bodyBytes") == 8).await;
    started.server.close(&handle).await;
    coming.write(&[0; 8]).await.unwrap();

    let head = coming.response(PATIENCE).await.expect("its 404").head;

    assert_eq!(
        (refusal_of(&head), head.fields.get("connection").cloned()),
        (
            (404, Some(HTTP_REFUSALS.connection_unknown.to_owned())),
            None
        ),
        "read whole, its socket kept"
    );

    after
        .write(post_head_of(port, (&token, 8)).as_bytes())
        .await
        .unwrap();
    after.write(&envelope_of(REQUEST, (1, 0))).await.ok();

    let head = after.head(PATIENCE).await.expect("its 404");

    assert_eq!(
        (refusal_of(&head), head.fields.get("connection").cloned()),
        (
            (404, Some(HTTP_REFUSALS.connection_unknown.to_owned())),
            Some("close".to_owned())
        ),
        "its body unread, its socket closed"
    );
    assert!(after.ended(PATIENCE).await, "closed");

    coming.next();
    coming
        .write(format!("GET /else HTTP/1.1\r\nHost: {HOST}\r\n\r\n").as_bytes())
        .await
        .unwrap();

    assert_eq!(
        coming.head(PATIENCE).await.map(|head| head.status),
        Some(404),
        "a second exchange on its socket"
    );
    assert!(!coming.is_closed, "its socket kept");
    started.stop().await;
}

#[expect(
    clippy::too_many_lines,
    reason = "each refusal written whole, and the one told it awaits, as the other sides' twins hold them"
)]
#[tokio::test]
async fn tells_each_refusal_it_judges_of_its_own_its_status_its_reason_the_request_s_authority_and_origin_and_the_client_s_address_and_port_and_nothing_of_http_s_own()
 {
    let started = started(&HttpTransportServerOptions {
        hosts: Some(vec!["bead.test".to_owned()]),
        maximum_body_bytes: Some(16),
        trusted_proxies: Some(vec![HOST.to_owned()]),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let own = format!("{HOST}:{port}");
    let cases: Vec<(String, Mark<'_>, Told<'_>)> = vec![
        (
            "POST /bead HTTP/1.1\r\nHost: rebind.example:8080\r\nOrigin: http://a.example\r\nOrigin: http://b.example\r\nContent-Length: 0\r\n\r\n".to_owned(),
            (403, HTTP_REFUSALS.host),
            (Some("rebind.example:8080"), Some("http://a.example, http://b.example")),
        ),
        (
            format!("POST http://rebind.example/bead HTTP/1.1\r\nHost: {own}\r\nContent-Length: 0\r\n\r\n"),
            (403, HTTP_REFUSALS.host),
            (Some("rebind.example"), None),
        ),
        (
            "POST /bead HTTP/1.1\r\nHost: \r\nContent-Length: 0\r\n\r\n".to_owned(),
            (403, HTTP_REFUSALS.host),
            (Some(""), None),
        ),
        (
            "POST /bead HTTP/1.0\r\nContent-Length: 0\r\n\r\n".to_owned(),
            (403, HTTP_REFUSALS.host),
            (None, None),
        ),
        (
            format!("POST /other HTTP/1.1\r\nHost: {own}\r\nContent-Length: 0\r\n\r\n"),
            (404, HTTP_REFUSALS.path),
            (Some(&own), None),
        ),
        (
            format!("POST /bead HTTP/1.1\r\nHost: {own}\r\nOrigin: http://elsewhere.example\r\nContent-Length: 0\r\n\r\n"),
            (403, HTTP_REFUSALS.origin),
            (Some(&own), Some("http://elsewhere.example")),
        ),
        (
            format!("PUT /bead HTTP/1.1\r\nHost: {own}\r\nContent-Length: 0\r\n\r\n"),
            (405, HTTP_REFUSALS.method),
            (Some(&own), None),
        ),
        (
            format!("POST /bead HTTP/1.1\r\nHost: {own}\r\nContent-Type: text/plain\r\nContent-Length: 0\r\n\r\n"),
            (415, HTTP_REFUSALS.type_refused),
            (Some(&own), None),
        ),
        (
            format!(
                "POST /bead HTTP/1.1\r\nHost: {own}\r\n{CONNECTION_TOKEN_HEADER}: {UNKNOWN_TOKEN}\r\nContent-Type: {BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n"
            ),
            (404, HTTP_REFUSALS.connection_unknown),
            (Some(&own), None),
        ),
    ];
    let mut expected = Vec::new();

    for (head, (status, reason), (authority, origin)) in &cases {
        let answer = raw_answer_of(port, head.as_bytes()).await;

        assert_eq!(
            (answer.status, answer.refusal.as_deref()),
            (*status, Some(*reason)),
            "{head}"
        );

        let mut refusal = TransportServerRefusal::new(*status, *reason);

        refusal.address = Some(HOST.to_owned());
        refusal.authority = authority.map(str::to_owned);
        refusal.origin = origin.map(str::to_owned);
        refusal.port = Some(answer.local_port);
        expected.push(refusal);
    }

    // a body refused as it comes, past its bound, from behind a proxy it trusts
    let (handle, token) = connect(&started).await;
    let mut large = RawSocket::on(port).await;

    large
        .write(chunked_head_of(port, &token).as_bytes())
        .await
        .unwrap();
    large.write(&chunk_of(&[0; 17])).await.unwrap();

    let local_port = large.socket.local_addr().unwrap().port();

    assert_eq!(
        large.head(PATIENCE).await.map(|head| head.status),
        Some(413),
        "past its bound"
    );

    let mut refusal = TransportServerRefusal::new(413, HTTP_REFUSALS.too_large);

    refusal.address = Some(HOST.to_owned());
    refusal.authority = Some(own.clone());
    refusal.port = Some(local_port);
    expected.push(refusal);

    // what HTTP refuses of its own, told by none: a colon with no port, two hosts, an octet past
    // ASCII
    for head in [
        "POST /bead HTTP/1.1\r\nHost: localhost:\r\nContent-Length: 0\r\n\r\n",
        "POST /bead HTTP/1.1\r\nHost: a.test\r\nHost: b.test\r\nContent-Length: 0\r\n\r\n",
        "POST /bead HTTP/1.1\r\nHost: bead.test\r\naccept: caf\u{e9}\r\nContent-Length: 0\r\n\r\n",
    ] {
        let answer = raw_answer_of(port, &crate::testing::wire::latin1_of(head).unwrap()).await;

        assert_eq!((answer.status, answer.refusal), (400, None), "{head}");
    }

    // nor what is no refusal: a DELETE
    raw_answer_of(
        port,
        head_of(
            ("DELETE", "/bead"),
            (port, &[&format!("{CONNECTION_TOKEN_HEADER}: {token}")]),
        )
        .as_bytes(),
    )
    .await;

    // behind a proxy it trusts, the client's address the walk reaches
    let behind = raw_answer_of(
        port,
        format!(
            "POST /bead HTTP/1.1\r\nHost: rebind.example\r\nX-Forwarded-For: 203.0.113.9\r\nContent-Type: {BEAD_MEDIA_TYPE}\r\nContent-Length: 0\r\n\r\n"
        )
        .as_bytes(),
    )
    .await;
    let mut refusal = TransportServerRefusal::new(403, HTTP_REFUSALS.host);

    refusal.address = Some("203.0.113.9".to_owned());
    refusal.authority = Some("rebind.example".to_owned());
    refusal.port = Some(behind.local_port);
    expected.push(refusal);

    assert_eq!(
        started.recorder.refusals(expected.len()).await,
        expected,
        "each refusal told"
    );
    assert_eq!(
        started.recorder.told().closes,
        vec![(true, handle)],
        "its DELETE alone closed"
    );
    started.stop().await;
}

#[tokio::test]
async fn refuses_as_it_would_though_a_refusal_listener_throws_the_throw_reported_with_no_connection()
 {
    let started = started_behind(
        Arc::new(Throwing {
            on_refusal: true,
            ..Throwing::default()
        }),
        &HttpTransportServerOptions::default(),
    )
    .await;
    let port = started.port;
    let origin = posted(
        port,
        &Post {
            fields: vec!["Origin: http://elsewhere.example".to_owned()],
            ..Post::default()
        },
    )
    .await;
    let path = raw_answer_of(
        port,
        head_of(("POST", "/bead/other"), (port, &["Content-Length: 0"])).as_bytes(),
    )
    .await;
    let unknown = posted(
        port,
        &Post {
            token: Some(UNKNOWN_TOKEN),
            ..Post::default()
        },
    )
    .await;

    assert_eq!(
        vec![
            refusal_of(&origin.head),
            (path.status, path.refusal),
            refusal_of(&unknown.head)
        ],
        vec![
            (403, Some(HTTP_REFUSALS.origin.to_owned())),
            (404, Some(HTTP_REFUSALS.path.to_owned())),
            (404, Some(HTTP_REFUSALS.connection_unknown.to_owned())),
        ],
        "each refused"
    );
    assert_eq!(
        started
            .recorder
            .refusals(3)
            .await
            .iter()
            .map(|refusal| refusal.reason.clone())
            .collect::<Vec<_>>(),
        [
            HTTP_REFUSALS.origin,
            HTTP_REFUSALS.path,
            HTTP_REFUSALS.connection_unknown
        ]
        .map(str::to_owned),
        "a listener after it told all the same"
    );
    assert_eq!(
        started.recorder.errors(3).await,
        vec![
            (
                "a listener panicked: a refusal listener that throws".to_owned(),
                None
            );
            3
        ],
        "each throw reported with no connection"
    );
    // and it draws a connection as before
    assert_eq!(
        posted(port, &Post::default()).await.head.status,
        201,
        "a connect"
    );
    started.stop().await;
}

#[tokio::test]
async fn loses_an_answer_whose_client_reads_slower_than_minimum_send_bytes_per_second_its_connection_closed_at_both_ends_and_reports_it()
 {
    let started = started(&HttpTransportServerOptions {
        minimum_send_bytes_per_second: Some(1_000_000_000),
        send_grace_period: Some(Duration::from_millis(200)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let port = started.port;
    let (handle, token) = connect(&started).await;
    let mut asked = RawSocket::reading_little(port).await;

    asked
        .write(
            &Post {
                token: Some(&token),
                body: envelope_of(REQUEST, (1, 0)),
                ..Post::default()
            }
            .request(port),
        )
        .await
        .unwrap();
    started.recorder.messages(1).await;

    // * its client takes nothing of an answer larger than what a loopback's buffers hold
    let message = TransportMessage {
        caller_address: None,
        data: Bytes::from(envelope_of(RESULT, (1, 67_108_864))),
        credential: None,
        address: None,
        port: None,
        is_credential: false,
        may_overtake: false,
        is_text: false,
    };
    let Sent::Later(sending) = started.server.send(message, &handle).unwrap() else {
        panic!("an answer settles later");
    };

    assert_eq!(
        started.recorder.closes(1).await,
        vec![(false, Arc::clone(&handle))],
        "its connection dropped"
    );
    assert_eq!(
        started.recorder.told().errors,
        vec![(
            format!(
                "{handle} is dropped: what waits for its socket was not taken by its deadline, at minimumSendBytesPerSecond 1000000000 past sendGracePeriod 200 ms"
            ),
            Some(Arc::clone(&handle))
        )],
        "reported"
    );
    // its exchange lost at its client's end, its connection gone at the server's
    assert!(
        patience(PATIENCE, sending).await.unwrap().is_err(),
        "its answer lost"
    );

    let after = posted_on(&started, (&token, envelope_of(REQUEST, (3, 0)))).await;

    assert_eq!(
        refusal_of(&after.head),
        (404, Some(HTTP_REFUSALS.connection_unknown.to_owned())),
        "its connection gone"
    );
    drop(asked);
    started.stop().await;
}

#[tokio::test]
async fn keeps_an_answer_whose_client_takes_it_within_its_deadline_and_times_nothing_once_it_is_taken()
 {
    let started = started(&HttpTransportServerOptions {
        minimum_send_bytes_per_second: Some(240),
        send_grace_period: Some(Duration::from_millis(200)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let (handle, token) = connect(&started).await;
    let answered = asking(&started, (&token, envelope_of(REQUEST, (1, 0)))).await;

    started.recorder.messages(1).await;
    started
        .send(&envelope_of(RESULT, (1, 1_048_576)), &handle)
        .await
        .unwrap();

    assert_eq!(
        answered.response(PATIENCE).await.unwrap().body.len(),
        1_048_584,
        "taken whole"
    );

    // past what its grace and its rate would have judged, nothing was dropped
    rest(Duration::from_millis(1_200)).await;

    let told = started.recorder.told();

    assert!(
        told.errors.is_empty() && told.closes.is_empty(),
        "nothing dropped"
    );
    started.stop().await;
}

#[tokio::test]
async fn answers_408_a_head_that_does_not_come_whole_within_headers_timeout_at_its_address_and_its_web_socket_s_past_it_and_within_2_seconds_of_it()
 {
    let started = started(&HttpTransportServerOptions {
        headers_timeout: Some(Duration::from_millis(500)),
        ..HttpTransportServerOptions::default()
    })
    .await;
    let web_socket = crate::websocket::transport_server::WebSocketTransportServer::new(
        &crate::WebSocketTransportServerOptions {
            headers_timeout: Some(Duration::from_millis(500)),
            ..crate::WebSocketTransportServerOptions::default()
        },
    )
    .unwrap();
    let web_socket_port = web_socket
        .start(&TransportServerStartOptions {
            address: Some(HOST.to_owned()),
            find_open_port: Some(true),
            ..TransportServerStartOptions::default()
        })
        .await
        .unwrap()
        .port;

    for (port, head) in [
        (
            started.port,
            format!("POST /bead HTTP/1.1\r\nHost: {HOST}\r\n"),
        ),
        (
            web_socket_port,
            format!("GET / HTTP/1.1\r\nHost: {HOST}\r\n"),
        ),
    ] {
        // timed from before its dial: hyper arms its header timer, and the WebSocket address its
        // read's deadline, once the socket is accepted, so the 408 comes strictly past its time
        let started_at = Instant::now();
        let mut socket = RawSocket::on(port).await;

        socket.write(head.as_bytes()).await.unwrap();

        let answered = socket.head(Duration::from_secs(5)).await.expect("its 408");
        let took = started_at.elapsed();

        assert_eq!(refusal_of(&answered), (408, None), "{head}");
        assert!(
            took > Duration::from_millis(500) && took < Duration::from_millis(2_000),
            "{head}: {took:?}"
        );
    }

    web_socket.stop().await.unwrap();
    started.stop().await;
}

#[test]
fn refuses_a_headers_timeout_a_send_grace_period_a_body_grace_period_a_minimum_send_bytes_per_second_or_a_minimum_body_bytes_per_second_it_cannot_hold_as_it_is_built()
 {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let _entered = runtime.enter();

    // a rate of 1.5, which the other sides refuse, is none here: a rate is a whole number by its
    // type
    for (name, options) in [
        (
            "headersTimeout",
            HttpTransportServerOptions {
                headers_timeout: Some(Duration::ZERO),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "sendGracePeriod",
            HttpTransportServerOptions {
                send_grace_period: Some(NEVER),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "bodyGracePeriod",
            HttpTransportServerOptions {
                body_grace_period: Some(Duration::ZERO),
                ..HttpTransportServerOptions::default()
            },
        ),
        (
            "minimumBodyBytesPerSecond",
            HttpTransportServerOptions {
                minimum_body_bytes_per_second: Some(0),
                ..HttpTransportServerOptions::default()
            },
        ),
    ] {
        let refused = HttpTransportServer::new(&options).expect_err(name);

        assert!(refused.to_string().starts_with(name), "{refused}");
    }

    assert_eq!(
        HttpTransportServer::new(&HttpTransportServerOptions {
            minimum_body_bytes_per_second: Some(0),
            ..HttpTransportServerOptions::default()
        })
        .unwrap_err()
        .to_string(),
        "minimumBodyBytesPerSecond is a whole number above 0, not 0",
        "its words"
    );
}

// the twin of `"clients" is a copy without the sockets`: each entry what its connection looked like
// as it was taken, a later change leaving the copy as it was
#[tokio::test]
async fn clients_is_a_copy_without_the_sockets() {
    let started = started(&HttpTransportServerOptions::default()).await;
    let (first, _) = connect(&started).await;
    let clients = started.server.clients();

    assert_eq!(
        clients
            .iter()
            .map(|client| (
                Arc::clone(&client.connection_handle),
                client.address.clone(),
                client.port.is_some(),
                client.last_activity,
                client.transport_type
            ))
            .collect::<Vec<_>>(),
        [(
            Arc::clone(&first),
            HOST.to_owned(),
            true,
            None,
            TRANSPORT_HTTP
        )],
        "what it held then"
    );

    // in the order they were drawn, whichever went in between; the copy taken before stays
    let (second, _) = connect(&started).await;

    assert!(
        patience(PATIENCE, started.server.close(&first))
            .await
            .expect("closed in time"),
        "held"
    );

    let (third, _) = connect(&started).await;
    let handles_of = |clients: &[TransportServerClient]| {
        clients
            .iter()
            .map(|client| Arc::clone(&client.connection_handle))
            .collect::<Vec<_>>()
    };

    assert_eq!(
        handles_of(&started.server.clients()),
        [second, third],
        "those it holds now, in order"
    );
    assert_eq!(handles_of(&clients), [first], "the copy as it was");
    started.stop().await;
}

// ── Its head's delay ───────────────────────────────────────────────────────────────────────────

// a request handed on over a socket of the test's own, what its socket reads kept octet for octet
struct HandedOn {
    socket: TcpStream,
    read: Vec<u8>,
    is_closed: bool,
}

impl HandedOn {
    // reads on until `done` holds of what it read, or its socket ends, within `within`
    async fn read_until<F: Fn(&str) -> bool + Send + Sync>(
        &mut self,
        (done, within): (F, Duration),
    ) {
        use tokio::io::AsyncReadExt as _;

        let mut chunk = [0_u8; 4_096];

        patience(within, async {
            while !done(&self.text()) && !self.is_closed {
                match self.socket.read(&mut chunk).await {
                    Ok(0) | Err(_) => self.is_closed = true,
                    Ok(count) => self.read.extend_from_slice(&chunk[..count]),
                }
            }
        })
        .await
        .ok();
    }

    fn text(&self) -> String {
        text_of_latin1(&self.read)
    }

    // whether it reads nothing within a moment
    async fn is_silent(&mut self) -> bool {
        self.read_until((|_: &str| false, Duration::from_millis(50)))
            .await;
        self.read.is_empty()
    }

    // its head, in lower case, once it came whole
    async fn head(&mut self) -> String {
        self.read_until((|text: &str| text.contains("\r\n\r\n"), PATIENCE))
            .await;

        let text = self.text();

        text.split_once("\r\n\r\n")
            .map_or(text.as_str(), |(head, _)| head)
            .to_lowercase()
    }

    fn after_head(&self) -> String {
        self.text()
            .split_once("\r\n\r\n")
            .map_or_default(|(_, rest)| rest.to_owned())
    }
}

// a request of `call_id` on `token`'s connection, handed on over a socket of its own
async fn handed_on(started: &Started, (token, call_id): (&str, u32)) -> HandedOn {
    use tokio::io::AsyncWriteExt as _;

    let handed = started.recorder.told().messages.len();
    let mut socket = TcpStream::connect((HOST, started.port)).await.unwrap();
    let request = envelope_of(REQUEST, (call_id, 0));

    socket
        .write_all(post_head_of(started.port, (token, request.len())).as_bytes())
        .await
        .unwrap();
    socket.write_all(&request).await.unwrap();
    started.recorder.messages(handed.saturating_add(1)).await;

    assert_eq!(
        gauge(&started.server, "waitingExchanges"),
        1,
        "its request waiting"
    );

    HandedOn {
        socket,
        read: Vec::new(),
        is_closed: false,
    }
}

// a server on `clock`, its exchange timeout `exchange_timeout` where one is given
async fn started_on(clock: &Arc<SteppingClock>, exchange_timeout: Option<Duration>) -> Started {
    started(&HttpTransportServerOptions {
        clock: Some(Arc::<SteppingClock>::clone(clock)),
        exchange_timeout,
        ..HttpTransportServerOptions::default()
    })
    .await
}

// spec 15.7
#[tokio::test]
async fn answers_a_request_whole_when_its_answer_comes_before_40_ms_passed_from_its_hand_off_its_content_length_with_its_head_over_http_1_1()
 {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let started = started_on(&clock, None).await;
    let (_, token) = connect(&started).await;
    let answer = envelope_of(FAILURE, (5, 0));
    let answered = answer.clone();

    // a turn after its hand-off, as the router answers it, the clock never advanced
    started.server.listen(Arc::new(Hearing {
        server: started.server.clone(),
        heard: move |server: &HttpTransportServer,
                     _: &TransportMessage,
                     handle: &ConnectionHandle| {
            let server = server.clone();
            let handle = Arc::clone(handle);
            let message = TransportMessage {
                caller_address: None,
                data: Bytes::from(answered.clone()),
                credential: None,
                address: None,
                port: None,
                is_credential: false,
                may_overtake: false,
                is_text: false,
            };

            drop(crate::testing::spawn(async move {
                drop(server.send(message, &handle));
            }));
        },
    }));

    let response = posted_on(&started, (&token, envelope_of(REQUEST, (5, 0)))).await;

    assert_eq!(response.head.status, 200, "its status");
    assert_eq!(
        response.head.fields.get("content-type").map(String::as_str),
        Some(BEAD_MEDIA_TYPE),
        "of Bead's type"
    );
    assert_eq!(
        (
            response.head.fields.get("content-length").cloned(),
            response.head.fields.get("transfer-encoding").cloned()
        ),
        (Some(answer.len().to_string()), None),
        "its length with its head"
    );
    assert_eq!(response.body, answer, "its answer");
    started.stop().await;
}

// spec 15.7
#[tokio::test]
async fn sends_the_head_of_a_request_still_unanswered_40_ms_after_its_hand_off_then_its_answer_chunked_over_http_1_1()
 {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let started = started_on(&clock, None).await;
    let (handle, token) = connect(&started).await;
    let answer = envelope_of(RESULT, (7, 0));
    let mut waiting = handed_on(&started, (&token, 7)).await;

    // one timer for its head and its exchange: its head's delay first
    until(|| clock.dues() == [Duration::from_millis(40)]).await;
    clock.advance(Duration::from_millis(39)).await;

    assert!(
        waiting.is_silent().await,
        "nothing read: {:?}",
        waiting.text()
    );

    clock.advance(Duration::from_millis(1)).await;

    let head = waiting.head().await;

    assert!(head.starts_with("http/1.1 200 "), "its head: {head}");
    assert!(
        head.contains(&format!("\r\ncontent-type: {BEAD_MEDIA_TYPE}")),
        "of Bead's type: {head}"
    );
    assert!(
        head.contains("\r\ntransfer-encoding: chunked"),
        "chunked: {head}"
    );
    assert!(!head.contains("content-length"), "no length: {head}");
    // then armed again, for what is left of its exchange timeout
    assert_eq!(
        clock.dues(),
        [EXCHANGE_TIMEOUT.saturating_sub(Duration::from_millis(40))],
        "the rest of its exchange timeout"
    );

    started.send(&answer, &handle).await.unwrap();
    waiting
        .read_until((|text: &str| text.ends_with("\r\n0\r\n\r\n"), PATIENCE))
        .await;

    assert_eq!(
        waiting.after_head(),
        format!("8\r\n{}\r\n0\r\n\r\n", text_of_latin1(&answer)),
        "its answer, chunked"
    );
    started.stop().await;
}

// spec 15.7
#[tokio::test]
async fn counts_a_request_s_exchange_timeout_from_its_hand_off_the_40_ms_of_its_head_within_it() {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let started = started_on(&clock, Some(Duration::from_millis(100))).await;
    let (handle, token) = connect(&started).await;
    let mut waiting = handed_on(&started, (&token, 9)).await;

    until(|| clock.dues() == [Duration::from_millis(40)]).await;
    clock.advance(Duration::from_millis(40)).await;

    let head = waiting.head().await;

    assert!(head.starts_with("http/1.1 200 "), "its head: {head}");

    clock.advance(Duration::from_millis(59)).await;

    assert_eq!(
        started
            .server
            .clients()
            .into_iter()
            .map(|client| client.connection_handle)
            .collect::<Vec<_>>(),
        [Arc::clone(&handle)],
        "its connection still drawn"
    );
    assert!(started.recorder.told().closes.is_empty(), "nothing closed");

    clock.advance(Duration::from_millis(1)).await;

    // its connection lost, and its exchange cut after its head, never ended
    assert_eq!(
        started.recorder.closes(1).await,
        [(false, handle)],
        "closed, as lost"
    );
    waiting.read_until((|_: &str| false, PATIENCE)).await;

    assert!(waiting.is_closed, "its socket ended");
    assert!(
        !waiting.text().contains("\r\n0\r\n\r\n"),
        "never ended: {:?}",
        waiting.text()
    );
    started.stop().await;
}

// spec 15.7
#[tokio::test]
async fn cuts_a_request_whose_exchange_timeout_is_40_ms_or_less_at_that_timeout_its_head_going_with_its_cut()
 {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let started = started_on(&clock, Some(Duration::from_millis(10))).await;
    let (handle, token) = connect(&started).await;
    let mut waiting = handed_on(&started, (&token, 11)).await;

    // its exchange timer alone, at its timeout
    until(|| clock.dues() == [Duration::from_millis(10)]).await;
    clock.advance(Duration::from_millis(9)).await;

    assert!(
        waiting.is_silent().await,
        "nothing read: {:?}",
        waiting.text()
    );

    clock.advance(Duration::from_millis(1)).await;

    let head = waiting.head().await;

    assert!(head.starts_with("http/1.1 200 "), "its head: {head}");
    assert_eq!(
        started.recorder.closes(1).await,
        [(false, handle)],
        "closed, as lost"
    );
    waiting.read_until((|_: &str| false, PATIENCE)).await;

    assert!(waiting.is_closed, "its socket ended");
    assert!(
        !waiting.text().contains("\r\n0\r\n\r\n"),
        "never ended: {:?}",
        waiting.text()
    );
    // one timer armed for it, at 10 ms, and none after
    assert!(
        clock.dues().is_empty(),
        "none armed after: {:?}",
        clock.dues()
    );
    started.stop().await;
}

// spec 15.6, 15.7
#[tokio::test]
async fn ends_a_request_cancelled_before_its_head_went_204_empty_and_one_cancelled_after_it_200_empty()
 {
    let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
    let started = started_on(&clock, None).await;
    let (_, token) = connect(&started).await;
    let head_delay = Duration::from_millis(40);

    // cancelled with the clock unadvanced: its head never went, and it ends 204, empty
    let mut early = handed_on(&started, (&token, 13)).await;

    until(|| clock.dues() == [head_delay]).await;

    assert_eq!(
        posted_on(&started, (&token, envelope_of(CANCEL, (13, 0))))
            .await
            .head
            .status,
        204,
        "its cancel"
    );

    let head = early.head().await;

    assert!(head.starts_with("http/1.1 204 "), "its head: {head}");
    assert!(!head.contains("transfer-encoding"), "no body: {head}");
    assert_eq!(early.after_head(), "", "empty");

    // cancelled once its head went, 40 ms after its hand-off: its 200 ends with no body
    until(|| !clock.dues().contains(&head_delay)).await;

    let mut late = handed_on(&started, (&token, 15)).await;

    until(|| clock.dues() == [head_delay]).await;
    clock.advance(head_delay).await;

    let head = late.head().await;

    assert!(head.starts_with("http/1.1 200 "), "its head: {head}");
    assert_eq!(
        posted_on(&started, (&token, envelope_of(CANCEL, (15, 0))))
            .await
            .head
            .status,
        204,
        "its cancel"
    );
    late.read_until((|text: &str| text.ends_with("\r\n\r\n0\r\n\r\n"), PATIENCE))
        .await;

    assert_eq!(late.after_head(), "0\r\n\r\n", "ended with no body");
    started.stop().await;
}

#[test]
fn refuses_as_it_is_built_a_hosts_entry_with_a_port_and_an_origins_entry_that_is_a_star_or_null() {
    compares_host_configuration();
}

#[test]
fn refuses_as_it_is_built_a_hosts_entry_with_a_port_and_an_origins_entry_that_is_or_null() {
    compares_host_configuration();
}

#[tokio::test]
async fn http_server_diagnostics_name_its_ready_state_without_its_connections() {
    let server =
        HttpTransportServer::new(&HttpTransportServerOptions::default()).expect("a server");
    assert_eq!(
        format!("{server:?}"),
        "HttpTransportServer { ready_state: Uninitialized, .. }"
    );
    server.dispose().await.expect("disposed");
}
