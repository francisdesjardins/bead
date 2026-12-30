//! The twins of `http-client.test.ts` and `BeadHttpClientTests`: the client an application starts
//! from, against a server of the tests' own and against the server an application starts from.

use std::sync::{Arc, Mutex};

use super::*;
use crate::failures::errors::{ResolverError, TransportError};
use crate::runtime::clock::SharedClock;
use crate::testing::SteppingClock;
use crate::testing::closed_port::closed_port;
use crate::transport::{
    ClientListener, ReadyState, RouterClientTransport, TransportClientDisconnectOptions,
    TransportClientReconnectDelay, TransportClientReconnectOptions,
};

// a server whose echo answers what it is asked, and whose slow call answers nothing until it is
// cancelled; the request it reads next told, so a test acts once it went
struct Served {
    server: HttpServer,
    port: u16,
    requested: Arc<tokio::sync::Notify>,
}

async fn served() -> Served {
    let server = HttpServer::new(&HttpServerOptions::default()).expect("a server");
    let requested = Arc::new(tokio::sync::Notify::new());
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
            hearing.notify_one();

            Box::pin(async move {
                request.signal.token().cancelled().await;

                Err(ResolverError::other("stopped"))
            })
        }))
        .expect("registered");

    let port = port_of(&server).await;

    Served {
        server,
        port,
        requested,
    }
}

impl Served {
    async fn request_sent(&self) {
        patience(PATIENCE, self.requested.notified())
            .await
            .expect("a request in time");
    }

    async fn connected(&self) -> HttpClient {
        let client = client_of((false, None));

        connect(&client, self.port).await;

        client
    }
}

fn call_of(
    client: &HttpClient,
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

#[derive(Default)]
struct Closes(Mutex<Vec<(bool, bool)>>);

impl ClientListener for Closes {
    fn on_close(&self, was_clean: bool, is_quick: bool) {
        locked(&self.0).push((was_clean, is_quick));
    }
}

// ── What it builds ─────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn builds_on_an_http_transport_with_the_fetch_it_is_given_one_envelope_per_exchange_and_no_transfer()
 {
    // a server that draws the connection, then answers each request with its payload in upper case
    let script = scripted(Arc::new(|heard: &Heard, _| {
        if heard.body.is_empty() {
            return drawn();
        }

        request_in(&heard.body).map_or_else(
            || answer_of(204, (&[], &[])),
            |(call_id, payload)| {
                let upper = String::from_utf8_lossy(&payload).to_uppercase();

                answer_of(
                    200,
                    (
                        &[("content-type", crate::http::server_fields::BEAD_MEDIA_TYPE)],
                        &result_of(call_id, upper.as_bytes()),
                    ),
                )
            },
        )
    }))
    .await;
    let client = client_of((
        false,
        Some(crate::router::types::RouterLimitsOptions {
            maximum_envelope_bytes: Some(4_096),
            ..crate::router::types::RouterLimitsOptions::default()
        }),
    ));

    connect(&client, script.port).await;

    assert_eq!(
        ask(&client, (&echo(), "hi"), &RequestOptions::default())
            .await
            .ok(),
        Some("HI".to_owned()),
        "answered"
    );

    let limits = client.router().limits();

    assert_eq!(
        (
            limits.chunk_bytes,
            limits.maximum_envelope_bytes,
            limits.maximum_transfers,
            limits.window_bytes
        ),
        (4_096, 4_096, 0, 8_192),
        "one envelope per exchange, no transfer"
    );
    assert_eq!(
        script
            .heard()
            .iter()
            .map(|heard| heard.line.clone())
            .collect::<Vec<_>>(),
        vec!["POST /bead HTTP/1.1"; 2],
        "a connect, then the request"
    );
    client.dispose().await.expect("disposed");
}

#[tokio::test]
async fn builds_with_nothing_given_the_global_fetch_one_envelope_of_the_default_size_no_transfer() {
    let client = HttpClient::new(&HttpClientOptions::default()).expect("a client");
    let limits = client.router().limits();

    assert_eq!(
        (limits.maximum_envelope_bytes, limits.maximum_transfers),
        (
            crate::router::types::LIMIT_DEFAULTS.maximum_envelope_bytes,
            0
        ),
        "the default envelope, no transfer"
    );
    assert_eq!(
        client.transport().ready_state(),
        ReadyState::Uninitialized,
        "not yet connected"
    );
    client.dispose().await.expect("disposed");
}

#[tokio::test]
async fn reads_an_answer_no_larger_than_the_envelope_its_router_takes_and_closes_on_one_past_it() {
    let script = scripted(Arc::new(|heard: &Heard, _| {
        if heard.body.is_empty() {
            return drawn();
        }

        answer_of(
            200,
            (
                &[("content-type", crate::http::server_fields::BEAD_MEDIA_TYPE)],
                &[0; 1_025],
            ),
        )
    }))
    .await;
    let client = client_of((
        false,
        Some(crate::router::types::RouterLimitsOptions {
            maximum_envelope_bytes: Some(1_024),
            ..crate::router::types::RouterLimitsOptions::default()
        }),
    ));

    connect(&client, script.port).await;
    assert!(
        ask(&client, (&echo(), "hi"), &RequestOptions::default())
            .await
            .is_err(),
        "an answer past its envelope fails its call"
    );
    assert!(
        eventually(|| client.transport().ready_state() == ReadyState::Closed).await,
        "closed"
    );
    client.dispose().await.expect("disposed");
}

// the C# side's own: its router runs on its transport's clock
#[tokio::test]
async fn runs_its_router_on_its_transport_s_clock_which_times_a_request_out() {
    let served = served().await;
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let client = HttpClient::new(&HttpClientOptions {
        transport: Some(HttpTransportClientOptions {
            clock: Some(Arc::clone(&shared)),
            is_listening: Some(false),
            ..HttpTransportClientOptions::default()
        }),
        ..HttpClientOptions::default()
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
async fn connects_disconnects_and_reconnects_through_its_transport_with_the_options_given() {
    let served = served().await;
    let client = served.connected().await;
    let closes = Arc::new(Closes::default());

    client.transport().listen(Arc::<Closes>::clone(&closes));
    patience(
        PATIENCE,
        client
            .disconnect(&TransportClientDisconnectOptions {
                is_quick: Some(true),
                ..TransportClientDisconnectOptions::default()
            })
            .expect("open"),
    )
    .await
    .expect("closed in time");
    assert_eq!(*locked(&closes.0), [(true, true)], "its close told");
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
        ask(&client, (&echo(), "a"), &RequestOptions::default())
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

    // * the client's pool lets its idle connections go within twice its idle timeout, 8 s
    let is_settled = patience(Duration::from_secs(20), async {
        while crate::testing::alive_tasks() > before {
            rest(Duration::from_millis(10)).await;
        }
    })
    .await
    .is_ok();

    assert!(
        is_settled,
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

    for subject in [&client, &other] {
        patience(
            PATIENCE,
            subject
                .disconnect(&TransportClientDisconnectOptions::default())
                .expect("open"),
        )
        .await
        .expect("closed in time");
    }

    // each attempt targets a held port, then waits a minute
    patience(PATIENCE, served.server.dispose())
        .await
        .expect("in time")
        .expect("stopped");

    let refused = closed_port().expect("a held port");
    let target = HttpTransportClientConnectOptions::new("127.0.0.1", refused.port());

    for subject in [&client, &other] {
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
    assert!(
        matches!(
            outcome_of(slow_call, PATIENCE).await,
            Err(CallError::Disconnected(why)) if why == "the connection was replaced before the answer"
        ),
        "rejected as replaced"
    );
    assert_eq!(client.transport().ready_state(), ReadyState::Open, "open");
    assert_eq!(
        ask(&client, (&echo(), "a"), &RequestOptions::default())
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
    let unconnected = client_of((false, None));
    let failed = ask(&unconnected, (&echo(), "a"), &RequestOptions::default()).await;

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

    // ! its slow call's resolver tells each request it hears: none comes
    let failed = outcome_of(
        call_of(&client, (&slow(), "a"), &RequestOptions::default()),
        PATIENCE,
    )
    .await;

    assert!(
        matches!(&failed, Err(CallError::Disconnected(reason)) if reason == "the transport client is closed, not open"),
        "a disconnection, not {failed:?}"
    );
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
    let client = HttpClient::new(&HttpClientOptions {
        client: Some(crate::client::ClientOptions {
            runtime: Some(runtime.handle().clone()),
            ..crate::client::ClientOptions::default()
        }),
        ..HttpClientOptions::default()
    })
    .expect("built outside any runtime, on the one given");
    let served = runtime.block_on(served());

    runtime.block_on(connect(&client, served.port));
    assert_eq!(
        runtime
            .block_on(ask(&client, (&echo(), "a"), &RequestOptions::default()))
            .ok(),
        Some("a".to_owned()),
        "answered"
    );
    runtime.block_on(client.dispose()).expect("disposed");
    runtime.block_on(served.server.dispose()).expect("stopped");
}

#[tokio::test]
async fn authenticates_the_first_call_with_the_facades_access_token() {
    use crate::client::ClientOptions;
    use crate::credentials::authenticating::AccessTokenProvider;
    use crate::credentials::{AccessTokenVerifier, Credentials};
    use crate::server::ServerOptions;
    use crate::testing::wall_now;

    let expires = wall_now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("a wall time")
        .as_secs()
        .saturating_add(600);
    let server = HttpServer::new(&HttpServerOptions {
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
        ..HttpServerOptions::default()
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
    let client = HttpClient::new(&HttpClientOptions {
        client: Some(ClientOptions {
            access_token: Some(AccessTokenProvider::new(|_| async {
                Ok(Some("ada".to_owned()))
            })),
            ..ClientOptions::default()
        }),
        ..HttpClientOptions::default()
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
