//! The twins of `websocket-client.test.ts` and `WebSocketClientTests`: the client an application
//! starts from, against a raw server that reads and writes envelopes as a server does, and against
//! the server an application starts from.

use core::time::Duration;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::WebSocketStream;
use tokio_util::sync::CancellationToken;
use tungstenite::protocol::Message;
use tungstenite::protocol::frame::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;

use super::*;
use crate::credentials::session_token::SessionToken;
use crate::debug::{DebugDirection, TracedEnvelope};
use crate::envelope::constants::{FailureScope, ProcedureKind, RouterSide};
use crate::envelope::payloads::TextCodec;
use crate::envelope::{
    CancelHeader, Credential, Envelope, FailureHeader, FailureRecord, NotificationHeader,
    ReadEnvelopeOptions, RequestHeader, ResultHeader, read_envelope, write_envelope,
};
use crate::failures::errors::{ResolverError, TransportError};
use crate::failures::failure::{FailureOrigin, ProcedureAddress};
use crate::router::types::{RouterError, RouterLimitsOptions, TransportMessage};
use crate::runtime::clock::SharedClock;
use crate::service::manager::{
    NotificationDependencies, RegistrationOptions, RequestDependencies, RequestOptions,
    RequestResolverDependencies,
};
use crate::testing::SteppingClock;
use crate::testing::closed_port::closed_port;
use crate::transport::{
    ClientListener, ReadyState, RouterClientTransport, ServerTransport,
    TransportClientDisconnectOptions, TransportClientReconnectDelay,
    TransportClientReconnectOptions,
};
use crate::websocket::transport_client::WebSocketTransportClientOptions;

fn asked() -> RequestDependencies<TextCodec, TextCodec> {
    RequestDependencies::new(TextCodec, TextCodec)
}

fn text() -> RequestResolverDependencies<TextCodec, TextCodec> {
    RequestResolverDependencies::new(TextCodec, TextCodec)
}

fn token() -> SessionToken {
    SessionToken::new([9; 16]).expect("a token")
}

// a request of `text` to `procedure` through `client`'s services, as it is called
fn call_of(
    client: &WebSocketClient,
    (procedure, value): (&Procedure, &str),
    options: &RequestOptions,
) -> ServiceCall<String> {
    client
        .services()
        .get_request(procedure, asked())
        .expect("a requester")
        .call(value.to_owned(), options)
        .expect("a call")
}

fn disconnected_of(outcome: Result<String, CallError>) -> String {
    match outcome {
        Err(CallError::Disconnected(why)) => why,
        other => panic!("disconnected, not {other:?}"),
    }
}

// ── A raw server ───────────────────────────────────────────────────────────────────────────────

// a server's end of one WebSocket, which reads envelopes as a server does
struct Raw {
    socket: WebSocketStream<TcpStream>,
}

impl Raw {
    // the next envelope its client sent
    async fn next_envelope(&mut self) -> Envelope {
        patience(PATIENCE, async {
            loop {
                let Some(Ok(message)) = self.socket.next().await else {
                    panic!("an envelope before the socket's end");
                };

                if let Message::Binary(bytes) = message {
                    return read_envelope(
                        &bytes,
                        RouterSide::Server,
                        &ReadEnvelopeOptions::default(),
                    )
                    .expect("an envelope")
                    .expect("whole");
                }
            }
        })
        .await
        .expect("an envelope in time")
    }

    async fn send(&mut self, envelope: &Envelope) {
        self.socket
            .send(Message::Binary(
                write_envelope(envelope, 1_024).expect("written"),
            ))
            .await
            .expect("sent");
    }
}

// a raw server on the IPv4 loopback, and its port: the socket it takes once a client came
async fn raw_server() -> (u16, tokio::task::JoinHandle<Raw>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bound");
    let port = listener.local_addr().expect("its address").port();
    let accepting = crate::testing::spawn(async move {
        let (socket, _) = listener.accept().await.expect("accepted");
        let socket = tokio_tungstenite::accept_async(socket)
            .await
            .expect("upgraded");

        Raw { socket }
    });

    (port, accepting)
}

// a client connected to a raw server, and that server's end
async fn raw_pair() -> (WebSocketClient, Raw) {
    let client = client_with(&RouterLimitsOptions::default());
    let (port, accepting) = raw_server().await;

    connect(&client, port).await;

    let raw = patience(PATIENCE, accepting)
        .await
        .expect("in time")
        .expect("accepted");

    (client, raw)
}

fn result_to(call_id: u32, (payload, credential): (&str, Option<Credential>)) -> Envelope {
    Envelope::Result {
        header: ResultHeader {
            call_id,
            total: None,
            credential,
        },
        payload: Bytes::copy_from_slice(payload.as_bytes()),
    }
}

fn notification_on(call_id: u32, payload: &str) -> Envelope {
    Envelope::Notification {
        header: NotificationHeader { call_id },
        payload: Bytes::copy_from_slice(payload.as_bytes()),
    }
}

struct Taking(tokio::sync::mpsc::UnboundedSender<usize>);

impl ClientListener for Taking {
    fn on_message(&self, message: TransportMessage) {
        self.0.send(message.data.len()).ok();
    }
}

// a message of `bytes` is taken whole, and one byte more closes its connection with 1009
async fn assert_takes(bytes: usize, options: &WebSocketClientOptions) {
    let client = WebSocketClient::new(options).expect("a client");
    let (taking, mut taken) = tokio::sync::mpsc::unbounded_channel();
    let (port, accepting) = raw_server().await;

    client.transport().listen(Arc::new(Taking(taking)));
    connect(&client, port).await;

    let mut raw = patience(PATIENCE, accepting)
        .await
        .expect("accepted in time")
        .expect("accepted");

    raw.socket
        .send(Message::Binary(Bytes::from(vec![0_u8; bytes])))
        .await
        .expect("sent");
    assert_eq!(
        patience(PATIENCE, taken.recv()).await.expect("in time"),
        Some(bytes),
        "a message of {bytes} bytes taken"
    );
    raw.socket
        .send(Message::Binary(Bytes::from(vec![
            0_u8;
            bytes.saturating_add(1)
        ])))
        .await
        .expect("sent");

    let closed = patience(PATIENCE, async {
        while let Some(Ok(message)) = raw.socket.next().await {
            if let Message::Close(frame) = message {
                return frame.map(|frame| u16::from(frame.code));
            }
        }

        None
    })
    .await
    .expect("closed in time");

    assert_eq!(closed, Some(1_009), "one byte more");
    client.dispose().await.expect("disposed");
}

// ── What it builds ─────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn builds_its_router_with_the_limits_given() {
    let client = client_with(&RouterLimitsOptions {
        maximum_payload_bytes: Some(8),
        ..RouterLimitsOptions::default()
    });
    let refused = outcome_of(
        call_of(
            &client,
            (&echo(), "much too long"),
            &RequestOptions::default(),
        ),
        PATIENCE,
    )
    .await;

    assert!(
        matches!(&refused, Err(CallError::Failure(failure)) if failure.detail() == "a payload is 8 bytes at most, not 13"),
        "refused, {refused:?}"
    );
    client.dispose().await.expect("disposed");
}

#[tokio::test]
async fn takes_a_message_of_an_envelope_at_most_more_when_the_transport_says_so_and_never_less() {
    let small = RouterLimitsOptions {
        chunk_bytes: Some(128),
        maximum_envelope_bytes: Some(256),
        window_bytes: Some(256),
        ..RouterLimitsOptions::default()
    };
    let options_of =
        |limits: Option<RouterLimitsOptions>, maximum_message_bytes| WebSocketClientOptions {
            client: Some(crate::client::ClientOptions {
                limits,
                ..crate::client::ClientOptions::default()
            }),
            transport: Some(WebSocketTransportClientOptions {
                maximum_message_bytes,
                ..WebSocketTransportClientOptions::default()
            }),
        };

    for (limits, maximum_message_bytes, expected) in [
        (None, None, 16_778_240),
        (Some(small.clone()), None, 256),
        (Some(small.clone()), Some(1_024), 1_024),
    ] {
        assert_takes(expected, &options_of(limits, maximum_message_bytes)).await;
    }

    // a socket that cuts off what the router would take
    for (limits, maximum_message_bytes, minimum) in
        [(None, 256, 16_778_240), (Some(small), 255, 256)]
    {
        let refused = WebSocketClient::new(&options_of(limits, Some(maximum_message_bytes)))
            .expect_err("refused");

        assert_eq!(
            refused.message(),
            format!(
                "maximumMessageBytes is a whole number from {minimum} to 1073741823, not {maximum_message_bytes}"
            )
        );
    }
}

// ── Against a raw server ───────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn sends_a_request_as_an_envelope_resolves_with_its_result_and_learns_the_session() {
    let (client, mut raw) = raw_pair().await;
    let answering = call_of(&client, (&echo(), "hello"), &RequestOptions::default());
    let request = raw.next_envelope().await;

    assert_eq!(
        request,
        Envelope::Request {
            header: RequestHeader {
                call_id: 1,
                service_id: 1,
                procedure_id: 2,
                destination_id: None,
                opens_subscription: false,
                paced: false,
                total: None,
                credential: None,
            },
            payload: Bytes::from_static(b"hello"),
        },
        "its request"
    );
    raw.send(&result_to(1, ("HELLO", Some(Credential::Opaque(token())))))
        .await;
    assert_eq!(
        outcome_of(answering, PATIENCE).await.ok(),
        Some("HELLO".to_owned()),
        "its result"
    );
    assert_eq!(
        client.router().session_token(),
        Some(token()),
        "its session"
    );
    client.dispose().await.expect("disposed");
}

#[tokio::test]
async fn rejects_with_the_failure_the_server_answers_its_procedure_s_own_included() {
    let (client, mut raw) = raw_pair().await;
    let answering = call_of(&client, (&echo(), "hello"), &RequestOptions::default());
    let call_id = raw.next_envelope().await.call_id();

    raw.send(&Envelope::Failure {
        header: FailureHeader {
            call_id,
            credential: None,
        },
        failure: FailureRecord {
            code: core::num::NonZeroU16::new(21).expect("a code"),
            scope: FailureScope::Application,
            detail: "not ready".to_owned(),
            relays: 0,
        },
    })
    .await;

    let refused = outcome_of(answering, PATIENCE).await;
    let Err(CallError::Failure(failure)) = refused else {
        panic!("a failure, not {refused:?}");
    };

    assert_eq!(
        (
            failure.code().get(),
            failure.detail(),
            failure.origin(),
            failure.procedure(),
            failure.side()
        ),
        (
            21,
            "not ready",
            FailureOrigin::Peer,
            Some(ProcedureAddress {
                service_id: 1,
                procedure_id: 2
            }),
            Some(RouterSide::Server)
        ),
        "its failure"
    );
    assert!(failure.is_application_code(&[21]), "its procedure's own");
    client.dispose().await.expect("disposed");
}

#[tokio::test]
async fn hears_the_notifications_of_its_subscription_under_the_call_id_that_opened_it_one_ahead_of_its_result_included()
 {
    let (client, mut raw) = raw_pair().await;
    let heard: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&heard);
    let subscribing = client
        .services()
        .get_notification(&news(), NotificationDependencies::new(asked(), TextCodec))
        .expect("a notification")
        .register(
            "subscribe".to_owned(),
            Arc::new(move |payload| {
                locked(&hearing).push(payload);

                Box::pin(async { Ok(()) })
            }),
            &RegistrationOptions::default(),
        );
    let subscribing = crate::testing::spawn(subscribing);
    let call_id = raw.next_envelope().await.call_id();

    // sent right before the result: the subscription is bound before the request went out
    raw.send(&notification_on(call_id, "first")).await;
    raw.send(&result_to(call_id, ("", None))).await;

    let held = patience(PATIENCE, subscribing)
        .await
        .expect("in time")
        .expect("its task")
        .expect("subscribed");

    raw.send(&notification_on(call_id, "news")).await;
    assert!(
        eventually(|| *locked(&heard) == ["first", "news"]).await,
        "heard, {:?}",
        locked(&heard)
    );
    drop(held);
    client.dispose().await.expect("disposed");
}

#[tokio::test]
async fn answers_the_server_s_commands_on_even_call_ids_with_the_resolver_registered() {
    let (client, mut raw) = raw_pair().await;

    client
        .services()
        .get_command_resolver(&ping(), text())
        .expect("a resolver")
        .on(Arc::new(|request, response| {
            response.answer(request.payload.to_uppercase())
        }))
        .expect("registered");
    raw.send(&Envelope::Request {
        header: RequestHeader {
            call_id: 78,
            service_id: 1,
            procedure_id: 3,
            destination_id: None,
            opens_subscription: false,
            paced: false,
            total: None,
            credential: None,
        },
        payload: Bytes::from_static(b"quiet"),
    })
    .await;
    assert_eq!(
        raw.next_envelope().await,
        result_to(78, ("QUIET", None)),
        "its answer"
    );
    client.dispose().await.expect("disposed");
}

#[tokio::test]
async fn cancels_a_request_whose_timeout_passes_and_hears_nothing_of_an_answer_too_late() {
    let (client, mut raw) = raw_pair().await;
    let errors: Arc<Mutex<Vec<String>>> = Arc::default();
    let erring = Arc::clone(&errors);

    client
        .router()
        .on_error(Arc::new(move |error: &RouterError| {
            locked(&erring).push(error.to_string());
        }));

    // a call id stays reserved as long as its call's timeout: long enough here for the late answer
    // to come back within it, and be known for late
    let answering = call_of(
        &client,
        (&echo(), "hello"),
        &RequestOptions {
            timeout: Some(Duration::from_millis(500)),
            ..RequestOptions::default()
        },
    );
    let call_id = raw.next_envelope().await.call_id();

    assert!(
        matches!(
            outcome_of(answering, PATIENCE).await,
            Err(CallError::TimedOut(_))
        ),
        "timed out"
    );
    assert_eq!(
        raw.next_envelope().await,
        Envelope::Cancel {
            header: CancelHeader { call_id: 1 },
        },
        "its cancel"
    );
    raw.send(&result_to(call_id, ("late", None))).await;

    // a call after it, answered on the same socket: its result read, the late answer was too
    let following = call_of(&client, (&echo(), "after"), &RequestOptions::default());
    let next = raw.next_envelope().await.call_id();

    raw.send(&result_to(next, ("AFTER", None))).await;
    assert_eq!(
        outcome_of(following, PATIENCE).await.ok(),
        Some("AFTER".to_owned()),
        "the one after"
    );
    assert!(locked(&errors).is_empty(), "{:?}", locked(&errors));
    client.dispose().await.expect("disposed");
}

#[tokio::test]
async fn rejects_a_request_still_waiting_when_the_server_closes_the_connection() {
    let (client, mut raw) = raw_pair().await;
    let answering = call_of(&client, (&echo(), "hello"), &RequestOptions::default());

    raw.next_envelope().await;
    raw.socket
        .close(Some(CloseFrame {
            code: CloseCode::Away,
            reason: "".into(),
        }))
        .await
        .expect("closed");

    // its close answered, the server ends the socket, as ws ends it
    let ending = crate::testing::spawn(async move { while raw.socket.next().await.is_some() {} });

    disconnected_of(outcome_of(answering, PATIENCE).await);
    patience(PATIENCE, ending)
        .await
        .expect("ended in time")
        .expect("its task");
    client.dispose().await.expect("disposed");
}

// ── Against the server an application starts from ──────────────────────────────────────────────

fn slow() -> Procedure {
    procedure(7, ("slow", Some(ProcedureKind::Request)))
}

// a server whose echo answers what it is asked, and whose slow call answers nothing until it is
// cancelled, counting each cancel its resolver hears; the C# side's run on the interop service
struct Served {
    server: WebSocketServer,
    port: u16,
    cancels: Arc<Mutex<u32>>,
    requested: Arc<tokio::sync::Notify>,
}

async fn served() -> Served {
    let server = server_with(&ServerOptions::default());
    let cancels: Arc<Mutex<u32>> = Arc::default();
    let requested = Arc::new(tokio::sync::Notify::new());
    let counting = Arc::clone(&cancels);
    let hearing = Arc::clone(&requested);

    server
        .services()
        .get_request_resolver(&echo(), text())
        .expect("a resolver")
        .on(Arc::new(|request, response| {
            response.answer(request.payload)
        }))
        .expect("registered");
    server
        .services()
        .get_request_resolver(&slow(), text())
        .expect("a resolver")
        .on(Arc::new(move |request, _| {
            let counting = Arc::clone(&counting);

            Box::pin(async move {
                request.signal.token().cancelled().await;
                add_one(&counting);

                Err(ResolverError::other("stopped"))
            })
        }))
        .expect("registered");
    // the next request the client's router sends, read by the server's router: what a test
    // cancels, stops or replaces after, never a delay that a loaded runner outlasts
    server
        .router()
        .on_debug(Arc::new(move |direction, traced: &TracedEnvelope| {
            if direction == DebugDirection::Rx
                && matches!(traced.header, crate::envelope::EnvelopeHeader::Request(_))
            {
                hearing.notify_one();
            }
        }));

    let port = port_of(&server).await;

    Served {
        server,
        port,
        cancels,
        requested,
    }
}

impl Served {
    async fn request_sent(&self) {
        patience(PATIENCE, self.requested.notified())
            .await
            .expect("a request in time");
    }

    async fn connected(&self) -> WebSocketClient {
        let client = client_with(&RouterLimitsOptions::default());

        connect(&client, self.port).await;

        client
    }
}

#[derive(Default)]
struct Closes(Mutex<Vec<(bool, bool)>>);

impl ClientListener for Closes {
    fn on_close(&self, was_clean: bool, is_quick: bool) {
        locked(&self.0).push((was_clean, is_quick));
    }
}

// the C# side's own: its router runs on its transport's clock
#[tokio::test]
async fn runs_its_router_on_its_transport_s_clock_which_times_a_request_out() {
    let served = served().await;
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let client = WebSocketClient::new(&WebSocketClientOptions {
        transport: Some(WebSocketTransportClientOptions {
            clock: Some(Arc::clone(&shared)),
            ..WebSocketTransportClientOptions::default()
        }),
        ..WebSocketClientOptions::default()
    })
    .expect("a client");

    assert!(
        Arc::ptr_eq(&client.router().clock(), &shared),
        "its router on its transport's clock"
    );
    connect(&client, served.port).await;

    // its timer is armed before its request goes out
    let slow_call = call_of(
        &client,
        (&slow(), "wait"),
        &RequestOptions {
            timeout: Some(Duration::from_secs(1)),
            ..RequestOptions::default()
        },
    );

    served.request_sent().await;
    clock.advance(Duration::from_secs(1)).await;
    assert!(
        matches!(
            outcome_of(slow_call, PATIENCE).await,
            Err(CallError::TimedOut(_))
        ),
        "timed out"
    );
    client.dispose().await.expect("disposed");
    served.server.dispose().await.expect("stopped");
}

// the C# side's own
#[tokio::test]
async fn cancels_a_call_at_the_server_when_its_token_is_cancelled() {
    let served = served().await;
    let client = served.connected().await;
    let cancelling = CancellationToken::new();
    let slow_call = call_of(
        &client,
        (&slow(), "wait"),
        &RequestOptions {
            signal: Some(cancelling.clone()),
            ..RequestOptions::default()
        },
    );

    // ! cancelled once the request went out: a signal cancelled before cancels nothing at the
    // server
    served.request_sent().await;
    cancelling.cancel();
    assert!(
        matches!(
            outcome_of(slow_call, PATIENCE).await,
            Err(CallError::Cancelled(_))
        ),
        "cancelled"
    );
    // the server counts it once its resolver heard the cancel, which comes after the cancel itself
    assert!(
        eventually(|| *locked(&served.cancels) == 1).await,
        "heard at the server"
    );
    client.dispose().await.expect("disposed");
    served.server.dispose().await.expect("stopped");
}

// the C# side's own
#[tokio::test]
async fn takes_its_layers_apart_in_reverse_rejecting_what_waits_as_disposed_then_closing() {
    let served = served().await;
    let client = served.connected().await;
    let errors: Arc<Mutex<Vec<String>>> = Arc::default();
    let erring = Arc::clone(&errors);
    let closes = Arc::new(Closes::default());
    let slow_call = call_of(&client, (&slow(), "wait"), &RequestOptions::default());

    client
        .router()
        .on_error(Arc::new(move |error: &RouterError| {
            locked(&erring).push(error.to_string());
        }));
    client.transport().listen(Arc::<Closes>::clone(&closes));
    served.request_sent().await;
    patience(PATIENCE, client.dispose())
        .await
        .expect("disposed in time")
        .expect("disposed");
    assert_eq!(
        disconnected_of(outcome_of(slow_call, PATIENCE).await),
        "the router was disposed before the answer",
        "rejected as disposed"
    );
    assert_eq!(*locked(&closes.0), [(true, false)], "then closed, cleanly");
    assert!(locked(&errors).is_empty(), "{:?}", locked(&errors));
    served.server.dispose().await.expect("stopped");
}

// the C# side's own
#[tokio::test]
async fn rejects_what_waits_once_the_server_stops() {
    let served = served().await;
    let client = served.connected().await;
    let closes = Arc::new(Closes::default());
    let slow_call = call_of(&client, (&slow(), "wait"), &RequestOptions::default());

    client.transport().listen(Arc::<Closes>::clone(&closes));
    served.request_sent().await;
    served.server.transport().stop().await.expect("stopped");
    disconnected_of(outcome_of(slow_call, PATIENCE).await);
    assert!(
        eventually(|| !locked(&closes.0).is_empty()).await,
        "its close told"
    );
    assert!(
        locked(&closes.0).iter().all(|(was_clean, _)| !was_clean),
        "unclean, {:?}",
        locked(&closes.0)
    );
    client.dispose().await.expect("disposed");
    served.server.dispose().await.expect("disposed");
}

// the C# side's own
#[tokio::test]
async fn refuses_a_connect_while_open_and_a_message_limit_below_its_envelope_s() {
    let served = served().await;
    let client = served.connected().await;

    assert!(
        matches!(
            client
                .connect(&WebSocketTransportClientConnectOptions::new(
                    "127.0.0.1",
                    served.port
                ))
                .await,
            Err(TransportError::Refused(_))
        ),
        "a connect while open"
    );
    assert!(
        WebSocketClient::new(&WebSocketClientOptions {
            transport: Some(WebSocketTransportClientOptions {
                maximum_message_bytes: Some(64),
                ..WebSocketTransportClientOptions::default()
            }),
            ..WebSocketClientOptions::default()
        })
        .is_err(),
        "a message limit below its envelope's"
    );
    client.dispose().await.expect("disposed");
    served.server.dispose().await.expect("stopped");
}

// the C# side's own
#[tokio::test]
async fn connects_disconnects_and_reconnects_through_its_transport_with_the_options_given() {
    let served = served().await;
    let client = served.connected().await;
    let closes = Arc::new(Closes::default());

    client.transport().listen(Arc::<Closes>::clone(&closes));
    patience(
        PATIENCE,
        client
            .disconnect(&TransportClientDisconnectOptions {
                is_clean: Some(false),
                ..TransportClientDisconnectOptions::default()
            })
            .expect("open"),
    )
    .await
    .expect("closed in time");
    assert_eq!(*locked(&closes.0), [(false, false)], "its close told");
    assert_eq!(
        client.transport().ready_state(),
        ReadyState::Closed,
        "closed"
    );

    // the signal given reaches the transport, which refuses to start
    let cancelled = CancellationToken::new();

    cancelled.cancel();
    assert!(
        client
            .reconnect(&TransportClientReconnectOptions {
                signal: Some(cancelled),
                ..TransportClientReconnectOptions::default()
            })
            .is_err(),
        "refused"
    );
    assert_eq!(
        client.transport().ready_state(),
        ReadyState::Closed,
        "still closed"
    );
    patience(
        PATIENCE,
        client
            .reconnect(&TransportClientReconnectOptions {
                maximum_attempts: Some(1),
                ..TransportClientReconnectOptions::default()
            })
            .expect("reconnecting"),
    )
    .await
    .expect("in time")
    .expect("reconnected");
    assert_eq!(client.transport().ready_state(), ReadyState::Open, "open");
    assert_eq!(
        outcome_of(
            call_of(&client, (&echo(), "a"), &RequestOptions::default()),
            PATIENCE
        )
        .await
        .ok(),
        Some("a".to_owned()),
        "answered"
    );
    client.dispose().await.expect("disposed");
    served.server.dispose().await.expect("stopped");
}

// the Rust side's own: dropping its future cancels nothing
#[tokio::test]
async fn a_reconnection_whose_future_is_dropped_leaves_no_task_behind_once_it_settled() {
    let served = served().await;
    let client = served.connected().await;
    let signal = CancellationToken::new();

    assert!(
        eventually(|| client.transport().ready_state() == ReadyState::Open).await,
        "open"
    );

    let before = crate::testing::alive_tasks();

    for _ in 0..10 {
        drop(
            client
                .reconnect(&TransportClientReconnectOptions {
                    signal: Some(signal.clone()),
                    ..TransportClientReconnectOptions::default()
                })
                .expect("reconnecting"),
        );
        assert!(
            eventually(|| client.transport().ready_state() == ReadyState::Open).await,
            "reopened"
        );
    }

    assert!(
        eventually(|| crate::testing::alive_tasks() <= before).await,
        "no task left of the reconnections, {} alive for {before}",
        crate::testing::alive_tasks()
    );
    assert!(!signal.is_cancelled(), "the signal given untouched");
    client.dispose().await.expect("disposed");
    served.server.dispose().await.expect("stopped");
}

// the C# side's own
#[tokio::test]
async fn a_dispose_cancels_a_reconnection_under_way_and_a_token_given_still_cancels_it_too() {
    let served = served().await;
    let client = served.connected().await;
    let other = served.connected().await;
    let signal = CancellationToken::new();
    let (failed, mut waiting) = tokio::sync::mpsc::unbounded_channel();
    let reconnecting = TransportClientReconnectOptions {
        delay: Some(TransportClientReconnectDelay::Fixed(Duration::from_secs(
            60,
        ))),
        tap: Some(Arc::new(move |delay, attempt| {
            failed.send((delay, attempt)).expect("a waiting test");
        })),
        ..TransportClientReconnectOptions::default()
    };

    // each attempt targets a held port, then waits a minute
    patience(PATIENCE, served.server.transport().stop())
        .await
        .expect("in time")
        .expect("stopped");

    let refused = closed_port().expect("a held port");
    let target = WebSocketTransportClientConnectOptions::new("127.0.0.1", refused.port());

    for subject in [&client, &other] {
        assert!(
            eventually(|| subject.transport().ready_state() == ReadyState::Closed).await,
            "its server's close heard"
        );
        assert!(matches!(
            patience(PATIENCE, subject.connect(&target))
                .await
                .expect("in time"),
            Err(TransportError::Connect(_))
        ));
    }

    let by_dispose = client.reconnect(&reconnecting).expect("reconnecting");
    let by_signal = other
        .reconnect(&TransportClientReconnectOptions {
            signal: Some(signal.clone()),
            ..reconnecting.clone()
        })
        .expect("reconnecting");

    for _ in 0..2 {
        assert_eq!(
            patience(PATIENCE, waiting.recv()).await.expect("in time"),
            Some((Duration::from_secs(60), 1)),
            "waiting after its first failed attempt"
        );
    }

    client.dispose().await.expect("disposed");
    signal.cancel();
    assert!(
        matches!(
            patience(PATIENCE, by_dispose).await.expect("in time"),
            Err(TransportError::Cancelled { .. })
        ),
        "cancelled by its dispose"
    );
    assert!(
        matches!(
            patience(PATIENCE, by_signal).await.expect("in time"),
            Err(TransportError::Cancelled { .. })
        ),
        "cancelled by its signal"
    );
    assert_eq!(
        client.transport().ready_state(),
        ReadyState::Closed,
        "closed"
    );
    assert_eq!(
        other.transport().ready_state(),
        ReadyState::Closed,
        "the other closed"
    );
    other.dispose().await.expect("disposed");
    served.server.dispose().await.expect("disposed");
}

// the C# side's own
#[tokio::test]
async fn rejects_what_waits_as_replaced_once_its_transport_reconnects() {
    let served = served().await;
    let client = served.connected().await;
    let slow_call = call_of(&client, (&slow(), "wait"), &RequestOptions::default());

    served.request_sent().await;
    patience(
        PATIENCE,
        client
            .reconnect(&TransportClientReconnectOptions::default())
            .expect("reconnecting"),
    )
    .await
    .expect("in time")
    .expect("reconnected");
    assert_eq!(
        disconnected_of(outcome_of(slow_call, PATIENCE).await),
        "the connection was replaced before the answer",
        "rejected as replaced"
    );
    assert_eq!(client.transport().ready_state(), ReadyState::Open, "open");
    assert_eq!(
        outcome_of(
            call_of(&client, (&echo(), "a"), &RequestOptions::default()),
            PATIENCE
        )
        .await
        .ok(),
        Some("a".to_owned()),
        "answered"
    );
    client.dispose().await.expect("disposed");
    served.server.dispose().await.expect("stopped");
}

// debugging 9.7
#[tokio::test]
async fn fails_a_call_before_it_connects_by_its_ready_state_sending_nothing() {
    let unconnected = client_with(&RouterLimitsOptions::default());
    let failed = outcome_of(
        call_of(&unconnected, (&echo(), "a"), &RequestOptions::default()),
        PATIENCE,
    )
    .await;

    let Err(CallError::ReadyState(refusal)) = &failed else {
        panic!("refused by its ready state, not {failed:?}");
    };

    assert_eq!(refusal.got(), ReadyState::Uninitialized, "its state");
    assert_eq!(refusal.expected(), ReadyState::Open, "the state it needs");
    assert_eq!(
        unconnected.transport().ready_state(),
        ReadyState::Uninitialized,
        "nothing opened to send on"
    );
    unconnected.dispose().await.expect("disposed");
}

// debugging 9.7
#[tokio::test]
async fn fails_a_call_once_disconnected_as_a_disconnection_sending_nothing() {
    let served = served().await;
    let client = served.connected().await;

    patience(
        PATIENCE,
        client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("open"),
    )
    .await
    .expect("closed in time");

    let failed = outcome_of(
        call_of(&client, (&echo(), "a"), &RequestOptions::default()),
        PATIENCE,
    )
    .await;

    assert_eq!(
        disconnected_of(failed),
        "the transport client is closed, not open",
        "a disconnection"
    );
    // ! its server tells each request it reads: none came
    assert!(
        patience(Duration::from_millis(50), served.requested.notified())
            .await
            .is_err(),
        "nothing sent"
    );
    client.dispose().await.expect("disposed");
    served.server.dispose().await.expect("stopped");
}

// this side's own: the client's runtime is its transport's, every layer on it
#[test]
fn hands_its_runtime_to_its_transport_every_layer_on_it() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("a runtime");
    let client = WebSocketClient::new(&WebSocketClientOptions {
        client: Some(crate::client::ClientOptions {
            runtime: Some(runtime.handle().clone()),
            ..crate::client::ClientOptions::default()
        }),
        ..WebSocketClientOptions::default()
    })
    .expect("built outside any runtime, on the one given");
    let served = runtime.block_on(served());

    runtime.block_on(connect(&client, served.port));
    assert_eq!(
        runtime
            .block_on(outcome_of(
                call_of(&client, (&echo(), "a"), &RequestOptions::default()),
                PATIENCE,
            ))
            .ok(),
        Some("a".to_owned()),
        "answered"
    );
    runtime.block_on(client.dispose()).expect("disposed");
    runtime.block_on(served.server.dispose()).expect("stopped");
}

#[tokio::test]
async fn each_client_is_an_iclient() {
    let client = client_with(&RouterLimitsOptions::default());
    let bead_client = client.client();
    assert!(core::ptr::eq(client.router(), bead_client.router()));
    assert!(core::ptr::eq(client.services(), bead_client.services()));
    assert_eq!(
        core::any::type_name_of_val(client.services()),
        core::any::type_name::<crate::ServiceManagerClient>()
    );
    client.dispose().await.expect("disposed");
}

#[tokio::test]
async fn calls_the_server_and_reads_its_failures_as_the_peer_s() {
    use crate::envelope::payloads::JsonCodec;

    let server = server_with(&ServerOptions::default());
    let failing = procedure(8, ("fail", Some(ProcedureKind::Request)));
    server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(JsonCodec, JsonCodec),
        )
        .unwrap()
        .on(Arc::new(|request, response| {
            response.answer(request.payload)
        }))
        .unwrap();
    server
        .services()
        .get_request_resolver(
            &failing,
            RequestResolverDependencies::new(JsonCodec, JsonCodec),
        )
        .unwrap()
        .on(Arc::new(|request, response| {
            assert_eq!(request.payload, serde_json::Value::Null);
            response.fail(&crate::Failure::application(
                core::num::NonZeroU16::new(7).unwrap(),
                "this procedure fails, on purpose",
            ))
        }))
        .unwrap();
    let port = port_of(&server).await;
    let client = client_with(&RouterLimitsOptions::default());
    connect(&client, port).await;
    let echoing = client
        .services()
        .get_request(&echo(), RequestDependencies::new(JsonCodec, JsonCodec))
        .unwrap();
    let answered = patience(
        PATIENCE,
        echoing
            .call(serde_json::json!({"a": 1}), &RequestOptions::default())
            .unwrap(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(crate::json::write(&answered).unwrap(), b"{\"a\":1}");
    let refusing = client
        .services()
        .get_request(&failing, RequestDependencies::new(JsonCodec, JsonCodec))
        .unwrap();
    let refused = patience(
        PATIENCE,
        refusing
            .call(serde_json::Value::Null, &RequestOptions::default())
            .unwrap(),
    )
    .await
    .unwrap();
    let Err(CallError::Failure(failure)) = refused else {
        panic!("the peer's failure, not {refused:?}");
    };
    assert_eq!(failure.code().get(), 7);
    assert_eq!(failure.origin(), FailureOrigin::Peer);
    assert_eq!(failure.side(), Some(RouterSide::Server));
    assert_eq!(failure.detail(), "this procedure fails, on purpose");
    assert_eq!(failure.scope(), FailureScope::Application);
    assert_eq!(
        failure.procedure(),
        Some(ProcedureAddress {
            service_id: 1,
            procedure_id: 8
        })
    );
    client.dispose().await.expect("disposed");
    server.dispose().await.unwrap();
}

#[tokio::test]
async fn answers_the_server_s_command_over_the_socket() {
    use crate::envelope::payloads::JsonCodec;
    use crate::service::manager::CommandOptions;

    let server = server_with(&ServerOptions::default());
    let asking = procedure(9, ("ask", Some(ProcedureKind::Request)));
    let clock = procedure(10, ("clock", Some(ProcedureKind::Command)));
    let command = server
        .services()
        .get_command(&clock, RequestDependencies::new(JsonCodec, JsonCodec))
        .unwrap();
    server
        .services()
        .get_request_resolver(
            &asking,
            RequestResolverDependencies::new(JsonCodec, JsonCodec),
        )
        .unwrap()
        .on(Arc::new(move |request, response| {
            let command = command.clone();
            Box::pin(async move {
                assert_eq!(request.payload, serde_json::Value::Null);
                let answer = command
                    .to(&request.connection_handle)
                    .call(
                        serde_json::json!("What time is it where you are?"),
                        &CommandOptions::default().timeout(Duration::from_secs(10)),
                    )
                    .map_err(ResolverError::other)?
                    .await
                    .map_err(ResolverError::other)?;
                response.answer(answer).await
            })
        }))
        .unwrap();
    let port = port_of(&server).await;
    let client = client_with(&RouterLimitsOptions::default());
    client
        .services()
        .get_command_resolver(
            &clock,
            RequestResolverDependencies::new(JsonCodec, JsonCodec),
        )
        .unwrap()
        .on(Arc::new(|request, response| {
            assert_eq!(
                request.payload,
                serde_json::json!("What time is it where you are?")
            );
            response.answer(serde_json::json!("noon"))
        }))
        .unwrap();
    connect(&client, port).await;
    let requester = client
        .services()
        .get_request(&asking, RequestDependencies::new(JsonCodec, JsonCodec))
        .unwrap();
    let answer = patience(
        PATIENCE,
        requester
            .call(serde_json::Value::Null, &RequestOptions::default())
            .unwrap(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(crate::json::write(&answer).unwrap(), b"\"noon\"");
    client.dispose().await.expect("disposed");
    server.dispose().await.unwrap();
}

#[tokio::test]
async fn authenticates_the_first_call_with_the_facades_access_token() {
    use crate::client::ClientOptions;
    use crate::credentials::authenticating::AccessTokenProvider;
    use crate::credentials::{AccessTokenVerifier, Credentials};
    use crate::testing::wall_now;

    let expires = wall_now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("a wall time")
        .as_secs()
        .saturating_add(600);
    let server = WebSocketServer::new(&WebSocketServerOptions {
        server: Some(ServerOptions {
            credentials: Some(Credentials {
                audiences: vec!["api".to_owned()],
                verify_access_token: Some(AccessTokenVerifier::new(move |token, _| async move {
                    Ok(Some(serde_json::json!({
                        "aud": "api",
                        "exp": expires,
                        "iss": "https://issuer.example",
                        "sub": token,
                    })))
                })),
                ..Credentials::default()
            }),
            ..ServerOptions::default()
        }),
        ..WebSocketServerOptions::default()
    })
    .expect("a server");
    server
        .services()
        .get_request_resolver(&echo(), text())
        .expect("a resolver")
        .on(Arc::new(|request, response| {
            let subject = request
                .session
                .as_ref()
                .and_then(|session| session.data.as_ref())
                .and_then(|claims| claims["sub"].as_str())
                .unwrap_or("anonymous");
            response.answer(subject.to_owned())
        }))
        .expect("registered");
    let port = port_of(&server).await;
    let client = WebSocketClient::new(&WebSocketClientOptions {
        client: Some(ClientOptions {
            access_token: Some(AccessTokenProvider::new(|_| async {
                Ok(Some("ada".to_owned()))
            })),
            ..ClientOptions::default()
        }),
        ..WebSocketClientOptions::default()
    })
    .expect("a client");

    connect(&client, port).await;

    let answer = patience(
        PATIENCE,
        call_of(&client, (&echo(), ""), &RequestOptions::default()),
    )
    .await;
    assert_eq!(answer.expect("an answer in time").expect("a result"), "ada");

    client.dispose().await.expect("client disposed");
    server.dispose().await.expect("server disposed");
}
