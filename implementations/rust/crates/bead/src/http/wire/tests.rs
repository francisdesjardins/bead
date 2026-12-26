//! hyper's glue: an answer under way settles once on every path, and a session with none under
//! way ends past its headers timeout.

use core::time::Duration;
use std::sync::Arc;

use rustls::pki_types::ServerName;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsConnector;

use super::*;
use crate::http::request_exchange::Responder;
use crate::net::tls::serving_config_of;
use crate::runtime::platform::{JoinHandle, runtime_of};
use crate::testing::{patience, platform_clock, rest};

// how long a test waits for what it expects
const PATIENCE: Duration = Duration::from_secs(10);

const HOST: &str = "127.0.0.1";

// the heads its flow read and the answers it settled
fn counted(flow: &Flow) -> (u64, u64) {
    (
        flow.heads.load(Ordering::SeqCst),
        flow.settled.load(Ordering::SeqCst),
    )
}

// waits until its flow counted `heads` and `settled`
async fn until_counted(flow: &Flow, (heads, settled): (u64, u64)) {
    patience(PATIENCE, async {
        while counted(flow) != (heads, settled) {
            rest(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_late| panic!("{:?}, not {:?}", counted(flow), (heads, settled)));
}

// one socket of a listener on the loopback served as `tls` says, its headers timeout
// `headers_timeout`, each exchange `exchange`'s: its flow, and its serving's end
async fn served<F: Exchange>(
    (tls, headers_timeout): (Option<Arc<ServerConfig>>, Duration),
    exchange: F,
) -> (Arc<Flow>, JoinHandle<()>, u16) {
    let listener = TcpListener::bind((HOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let flow = Arc::new(Flow::default());
    let serving = Arc::clone(&flow);
    let options = WireOptions {
        runtime: runtime_of(None, "a test").unwrap(),
        platform: Arc::new(platform_clock().unwrap()),
        headers_timeout,
        tls,
    };
    let ended = crate::testing::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();

        serve((socket, serving), (options, exchange)).await;
    });

    (flow, ended, port)
}

#[test]
fn settles_a_head_once_by_the_body_it_is_handed_to_or_as_it_is_dropped() {
    let flow = Arc::new(Flow::default());
    let answered = flow
        .head_read()
        .answered(response_of(200, (&[], AnswerBody::whole(None))));

    assert_eq!(counted(&flow), (1, 0), "under way while its body is held");
    assert!(flow.is_answering(), "answering");
    drop(answered);
    assert_eq!(counted(&flow), (1, 1), "settled as its body is dropped");

    drop(flow.head_read());
    assert_eq!(
        counted(&flow),
        (2, 2),
        "settled as it is dropped, answered none"
    );
    assert!(!flow.is_answering(), "answering nothing");
}

#[tokio::test]
async fn settles_a_head_whose_exchange_is_cut() {
    let (flow, ended, port) = served(
        (None, Duration::from_secs(10)),
        |_request: Request<Incoming>, _flow: &Arc<Flow>| -> Answered {
            Box::pin(async { Err(Cut) })
        },
    )
    .await;
    let mut socket = TcpStream::connect((HOST, port)).await.unwrap();

    socket
        .write_all(format!("GET / HTTP/1.1\r\nHost: {HOST}:{port}\r\n\r\n").as_bytes())
        .await
        .unwrap();
    patience(PATIENCE, ended).await.unwrap().unwrap();
    assert_eq!(counted(&flow), (1, 1), "its head settled");
    assert!(!flow.is_answering(), "answering nothing");
}

#[tokio::test]
async fn settles_a_head_whose_stream_its_client_resets_before_an_answer_and_ends_its_session_past_headers_timeout_after_it()
 {
    let headers_timeout = Duration::from_millis(500);
    let (flow, ended, port) = served(
        (
            Some(serving_config_of(
                &crate::testing::tls::server_config().unwrap(),
            )),
            headers_timeout,
        ),
        |_request: Request<Incoming>, _flow: &Arc<Flow>| -> Answered {
            Box::pin(core::future::pending())
        },
    )
    .await;
    let mut config = rustls::ClientConfig::clone(&crate::testing::tls::client_config().unwrap());

    config.alpn_protocols = vec![H2.to_vec()];

    let socket = TcpStream::connect((HOST, port)).await.unwrap();
    let stream = TlsConnector::from(Arc::new(config))
        .connect(ServerName::try_from(HOST.to_owned()).unwrap(), socket)
        .await
        .unwrap();
    let (session, connection) = h2::client::handshake(stream).await.unwrap();
    let driven = crate::testing::spawn(async move { connection.await.is_ok() });
    let request = ::http::Request::builder()
        .method("GET")
        .uri(format!("https://{HOST}:{port}/"))
        .body(())
        .unwrap();
    let mut ready = session.clone().ready().await.unwrap();
    let (_response, mut sending) = ready.send_request(request, true).unwrap();

    until_counted(&flow, (1, 0)).await;
    // * its answer waits past its headers timeout: a session answering is kept
    rest(headers_timeout.saturating_mul(2)).await;
    assert!(!ended.is_finished(), "its session kept while it answers");
    sending.send_reset(h2::Reason::CANCEL);
    until_counted(&flow, (1, 1)).await;
    assert!(!flow.is_answering(), "answering nothing");
    patience(PATIENCE, ended).await.unwrap().unwrap();
    drop(session);
    patience(PATIENCE, driven).await.unwrap().ok();
}

// one connection over a pipe that holds 16 bytes, its one request answered with `body` and closed:
// its client's end, and its serving's
fn served_over_a_pipe(
    (body, lingers): (Bytes, bool),
) -> (tokio::io::DuplexStream, JoinHandle<()>, Arc<Flow>) {
    let (client, socket) = tokio::io::duplex(16);
    let flow = Arc::new(Flow::default());
    let told = Arc::clone(&flow);
    let watched = Watched {
        socket,
        flow: Arc::clone(&flow),
    };
    let options = WireOptions {
        runtime: runtime_of(None, "a test").unwrap(),
        platform: Arc::new(platform_clock().unwrap()),
        headers_timeout: PATIENCE,
        tls: None,
    };
    let exchange = move |request: Request<Incoming>, flow: &Arc<Flow>| -> Answered {
        let closing = [("connection", "close".to_owned())];
        let fields = if request.uri().path() == "/kept" {
            &[][..]
        } else {
            &closing[..]
        };
        let answer = response_of(200, (fields, AnswerBody::whole(Some(body.clone()))));

        if lingers {
            flow.linger();
        }

        Box::pin(async move { Ok(answer) })
    };
    let ended = crate::testing::spawn(serve_http1((watched, flow), (options, exchange)));

    (client, ended, told)
}

// a request whose body never comes, which its answer closes the connection behind: hyper ends both
// of its sides before its socket took that answer
const UNREAD: &[u8] =
    b"POST / HTTP/1.1\r\nHost: bead.test\r\nExpect: foo\r\nContent-Length: 2\r\n\r\n";

// RFC 9112 §9.6: an answer that closes its connection is written whole before that close
#[tokio::test]
async fn writes_an_answer_whole_before_it_closes_its_connection_however_little_its_socket_takes_at_once()
 {
    for lingers in [false, true] {
        for length in [0_usize, 200_000] {
            let step = format!("{length} bytes, lingers: {lingers}");
            let (mut client, ended, _flow) =
                served_over_a_pipe((Bytes::from(vec![b'a'; length]), lingers));
            let mut answer = Vec::new();

            client.write_all(UNREAD).await.unwrap();
            patience(PATIENCE, client.read_to_end(&mut answer))
                .await
                .unwrap()
                .unwrap();
            drop(client);
            patience(PATIENCE, ended).await.unwrap().unwrap();

            let head = answer
                .windows(4)
                .position(|window| window == b"\r\n\r\n")
                .unwrap_or_else(|| panic!("{step}: its head whole, of {} bytes", answer.len()));

            assert!(answer.starts_with(b"HTTP/1.1 200 "), "{step}: its status");
            assert_eq!(answer.len(), head + 4 + length, "{step}: its body whole");
        }
    }
}

#[tokio::test]
async fn lets_go_past_its_linger_a_client_that_reads_nothing_of_an_answer_no_pace_holds() {
    let (mut client, ended, _flow) = served_over_a_pipe((Bytes::from_static(b"unread"), false));

    client.write_all(UNREAD).await.unwrap();
    patience(PATIENCE, ended).await.unwrap().unwrap();
}

// spec 15.12: a stop lets the last answer of a connection kept alive go whole
#[tokio::test]
async fn writes_the_last_answer_of_a_kept_alive_connection_whole_as_its_server_stops() {
    let (mut client, ended, flow) =
        served_over_a_pipe((Bytes::from_static(b"the last answer"), false));
    let mut answer = Vec::new();

    client
        .write_all(b"GET /kept HTTP/1.1\r\nHost: bead.test\r\n\r\n")
        .await
        .unwrap();
    until_counted(&flow, (1, 1)).await;
    assert!(flow.is_blocked(), "its answer still to be taken");
    flow.stop();
    patience(PATIENCE, client.read_to_end(&mut answer))
        .await
        .unwrap()
        .unwrap();
    patience(PATIENCE, ended).await.unwrap().unwrap();
    assert!(
        answer.ends_with(b"the last answer"),
        "its answer whole, not {} bytes",
        answer.len()
    );
}

#[test]
fn http_wire_diagnostics_name_the_cut_reset_reason_and_body_completion_without_its_bytes() {
    assert_eq!(Cut.to_string(), "the exchange is cut");
    let reason: h2::Error = h2::Reason::CANCEL.into();
    let expected = format!("the stream is reset: {reason}");
    let reset = Reset(reason);
    assert_eq!(reset.to_string(), expected);
    assert!(reset.source().is_some());
    assert_eq!(
        format!("{:?}", AnswerBody::whole(None)),
        "AnswerBody { is_whole: true, .. }"
    );
    assert_eq!(
        format!(
            "{:?}",
            AnswerBody::whole(Some(Bytes::from_static(b"private payload")))
        ),
        "AnswerBody { is_whole: false, .. }"
    );
}

// spec 15.12: a late answer whose bytes h2 wrote whole waits in its socket, which its session ends
#[test]
fn keeps_the_session_of_a_late_answer_whose_body_hyper_let_go() {
    let session = Arc::new(Flow::default());
    let stream = Arc::new(Flow::stream_of(&session));
    let mut body = AnswerBody::whole(Some(Bytes::from_static(b"answer")));
    let mut context = Context::from_waker(Waker::noop());

    body.stream = Some(Arc::clone(&stream));

    let piece = Pin::new(&mut body).poll_frame(&mut context);

    assert!(matches!(&piece, Poll::Ready(Some(Ok(_)))), "its bytes");
    assert!(
        Pin::new(&mut body).poll_frame(&mut context).is_pending(),
        "held until h2 wrote them"
    );
    drop(piece);
    assert!(
        matches!(
            Pin::new(&mut body).poll_frame(&mut context),
            Poll::Ready(None)
        ),
        "whole"
    );
    drop(body);
    stream.abort();
    assert!(!session.abort.is_cancelled(), "its session kept");
}

// an answer told as taken whole while its socket holds it still, a row of docs/support.md
#[test]
fn tells_an_answer_taken_whole_once_h2_wrote_it_while_its_blocked_socket_holds_it() {
    let session = Arc::new(Flow::default());
    let stream = Arc::new(Flow::stream_of(&session));
    let (bytes, sending) = stream.sending(Bytes::from_static(b"answer"));
    let taken = Arc::new(Mutex::new(None));
    let telling = Arc::clone(&taken);
    let mut body = AnswerBody::whole(Some(bytes)).telling(Box::new(move |is_whole| {
        *locked(&telling) = Some(is_whole);
    }));
    let mut context = Context::from_waker(Waker::noop());

    body.stream = Some(Arc::clone(&stream));
    session.blocked.store(true, Ordering::SeqCst);

    // h2 writes its bytes, and hyper lets its body go
    let piece = Pin::new(&mut body).poll_frame(&mut context);

    assert!(matches!(&piece, Poll::Ready(Some(Ok(_)))), "its bytes");
    drop(piece);
    assert!(
        matches!(
            Pin::new(&mut body).poll_frame(&mut context),
            Poll::Ready(None)
        ),
        "whole"
    );
    drop(body);
    assert_eq!(
        (*locked(&taken), sending.is_waiting()),
        (Some(true), true),
        "taken, and waiting still"
    );
}

// the length of the frame `body` gives, none when it gives none
fn given_by(body: &mut AnswerBody) -> Option<usize> {
    let mut context = Context::from_waker(Waker::noop());

    if let Poll::Ready(Some(Ok(frame))) = Pin::new(body).poll_frame(&mut context) {
        frame.data_ref().map(Bytes::len)
    } else {
        None
    }
}

// RFC 9113 §6.9.1: h2 cuts an answer to its windows, and pieces cost its throughput
#[test]
fn hands_hyper_an_http_2_answer_whole_with_its_head_or_behind_it_and_one_over_http_1_1_in_pieces() {
    let answer = Bytes::from(vec![7; PIECE_BYTES + 1]);

    for (is_http2, length) in [(true, PIECE_BYTES + 1), (false, PIECE_BYTES)] {
        for is_head_first in [false, true] {
            let session = Arc::new(Flow::default());

            session.is_http2.store(is_http2, Ordering::SeqCst);

            let flow = if is_http2 {
                Arc::new(Flow::stream_of(&session))
            } else {
                session
            };
            let (head, mut answered) = tokio::sync::oneshot::channel();
            let mut responder = Responder::new(head, (None, Arc::clone(&flow)));

            if is_head_first {
                responder.head();
            }

            responder.answer((answer.clone(), false));

            let mut body = answered.try_recv().unwrap().into_body();

            if is_http2 {
                body.stream = Some(flow);
            }

            assert_eq!(
                given_by(&mut body),
                Some(length),
                "HTTP/2 {is_http2}, behind its head {is_head_first}"
            );
        }
    }
}

// spec 15.12: `abort` ends nothing there, since hyper is about to ask the body
#[test]
fn fails_the_body_of_a_late_answer_hyper_has_not_asked_yet_and_keeps_its_session() {
    let session = Arc::new(Flow::default());
    let stream = Arc::new(Flow::stream_of(&session));
    let mut body = AnswerBody::whole(Some(Bytes::from_static(b"answer")));
    let mut context = Context::from_waker(Waker::noop());

    body.stream = Some(Arc::clone(&stream));
    stream.abort();
    assert!(
        matches!(
            Pin::new(&mut body).poll_frame(&mut context),
            Poll::Ready(Some(Err(Cut)))
        ),
        "its body fails"
    );
    assert!(!session.abort.is_cancelled(), "its session kept");
}

// a gateway's body, its pace finding it late as hyper asks it, with a slice in hand or with none
#[cfg(feature = "gateway")]
struct LateAsAsked {
    stream: Arc<Flow>,
    slice: Option<Bytes>,
}

#[cfg(feature = "gateway")]
impl Body for LateAsAsked {
    type Data = Bytes;
    type Error = Cut;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        _context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Cut>>> {
        self.stream.abort();
        self.slice.take().map_or(Poll::Pending, |slice| {
            Poll::Ready(Some(Ok(Frame::data(slice))))
        })
    }
}

// spec 15.12: `abort` finds none waiting and no piece held, so the poll it comes in fails
#[cfg(feature = "gateway")]
#[test]
fn fails_a_body_found_late_as_hyper_asks_it_a_piece_in_hand_or_none() {
    for slice in [Some(Bytes::from_static(b"a slice")), None] {
        let session = Arc::new(Flow::default());
        let stream = Arc::new(Flow::stream_of(&session));
        let has_slice = slice.is_some();
        let mut body = AnswerBody::given(Box::pin(LateAsAsked {
            stream: Arc::clone(&stream),
            slice,
        }));
        let mut context = Context::from_waker(Waker::noop());

        body.stream = Some(stream);
        assert!(
            matches!(
                Pin::new(&mut body).poll_frame(&mut context),
                Poll::Ready(Some(Err(Cut)))
            ),
            "a piece in hand {has_slice}"
        );
        assert!(!session.abort.is_cancelled(), "its session kept");
    }
}
