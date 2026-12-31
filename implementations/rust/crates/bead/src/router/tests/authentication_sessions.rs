//! The session a connection authenticated: what its end takes with it, when its function is told that
//! a kept token will not do, and what its gauges count (spec 13.6, 13.13, 13.14).

use core::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use core::time::Duration;
use std::sync::{Arc, Mutex};

use bytes::Bytes;

use tokio::sync::{Notify, Semaphore};

use crate::client::ClientOptions;
use crate::credentials::authenticating::AccessTokenProvider;
use crate::credentials::{AccessTokenVerifier, Credentials};
use crate::debug::metrics::{MetricsRegistry, MetricsRegistryOptions};
use crate::envelope::constants::{ProcedureKind, ProtocolCode};
use crate::envelope::payloads::TextCodec;
use crate::failures::errors::{CallError, ProgrammerError};
use crate::failures::failure::Failure;
use crate::router::client::{RouterClient, RouterClientOptions};
use crate::router::types::{
    RequestCredential, ResolvedRequestOptions, RouterLimitsOptions, RouterRequest,
    SessionIdentifier, Subscriber,
};
use crate::runtime::clock::{Clock, Schedule, SharedClock, Timer, TimerCallback};
use crate::server::ServerOptions;
use crate::service::identity::Procedure;
use crate::service::manager::{
    NotificationDependencies, NotificationResolverDependencies, Notifier, NotifyOptions,
    RegistrationOptions, RequestDependencies, RequestOptions, RequestResolverDependencies,
    Response,
};
use crate::testing::SteppingClock;
use crate::testing::instants::new_year;
use crate::testing::pair::{Pair, PairOptions, echo};
use crate::testing::scripted::ScriptedClient;
use crate::transport::{
    RouterClientTransport, TransportClientDisconnectOptions, TransportClientReconnectOptions,
};

const ISSUER: &str = "https://issuer.example";

type Told = Arc<Mutex<Vec<String>>>;

struct Feed {
    pair: Pair,
    notifier: Notifier<TextCodec>,
    released: Arc<Notify>,
    heard: Told,
}

fn feed() -> Procedure {
    Procedure {
        service_id: 1,
        procedure_id: 7,
        procedure_name: "feed".to_owned(),
        procedure_kind: Some(ProcedureKind::Notifies),
        ..echo()
    }
}

fn whoami() -> Procedure {
    Procedure {
        service_id: 1,
        procedure_id: 2,
        procedure_name: "whoami".to_owned(),
        ..echo()
    }
}

fn sub_of(session: Option<&Arc<crate::router::types::CallSession>>) -> String {
    session.map_or_else(
        || "nobody".to_owned(),
        |session| {
            session.data.as_ref().map_or_else(
                || "no data".to_owned(),
                |data| {
                    data["order"]
                        .as_str()
                        .or_else(|| data["sub"].as_str())
                        .unwrap_or("?")
                        .to_owned()
                },
            )
        },
    )
}

// what the verifier of the token `slow` waits for
static SLOW: Notify = Notify::const_new();

// a pair whose verifier takes a token for its `sub`, ten minutes from `new_year`'s wall reading
async fn fed(provider: impl Into<Option<AccessTokenProvider>>, waits: bool) -> Feed {
    fed_with_options(provider, waits, &FeedOptions::default()).await
}

#[derive(Default)]
struct FeedOptions {
    first_in_round: Option<Arc<Semaphore>>,
    checked: Option<Told>,
    maximum_answering_calls: Option<u64>,
    registry: Option<MetricsRegistry>,
    server_metrics: Option<MetricsRegistry>,
    without_verifier: bool,
    verifier_gate: Option<Arc<VerifierGate>>,
    refuse_first: bool,
}

#[derive(Default)]
struct VerifierGate {
    entered: Notify,
    release: Notify,
}

fn verifier_of(feed_options: &FeedOptions) -> AccessTokenVerifier {
    let start = crate::runtime::clock::milliseconds_since_epoch(new_year()) / 1000;

    let first_in_round = feed_options.first_in_round.clone();
    let checked = feed_options.checked.clone();
    let verifier_gate = feed_options.verifier_gate.clone();
    let refuse_first = AtomicBool::new(feed_options.refuse_first);
    AccessTokenVerifier::new(move |request, _signal| {
        let token = request.token;
        let first_in_round = first_in_round.clone();
        let verifier_gate = verifier_gate.clone();
        if let Some(checked) = &checked {
            checked.lock().unwrap().push(token.clone());
        }
        let refused = refuse_first.swap(false, Ordering::Relaxed);
        let (sub, end) = token.split_once('.').map_or_else(
            || (token.clone(), 600),
            |(sub, end)| (sub.to_owned(), end.parse::<i64>().unwrap()),
        );

        async move {
            if refused {
                return Ok(None);
            }
            if let Some(gate) = verifier_gate {
                gate.entered.notify_one();
                gate.release.notified().await;
            }
            if sub == "slow" {
                SLOW.notified().await;
            }
            if sub == "fault-secret-opaque" {
                return Err("the verifier failed".into());
            }
            if sub.starts_with("round-") {
                if sub.ends_with("-0")
                    && let Some(first) = first_in_round
                {
                    first
                        .acquire()
                        .await
                        .expect("release in this round")
                        .forget();
                }

                return Ok(Some(serde_json::json!({
                    "aud": "api",
                    "exp": start.saturating_add(end),
                    "iss": ISSUER,
                    "order": sub,
                    "sub": "ada",
                })));
            }
            if let Some(name) = sub.strip_prefix("person-") {
                let mut claims = serde_json::json!({
                    "aud": "api",
                    "exp": start.saturating_add(end),
                    "iss": ISSUER,
                    "sid": "same-person"
                });
                if name != "without-sub" {
                    claims["sub"] = serde_json::json!(name);
                }

                return Ok(Some(claims));
            }
            let sub = if sub == "slow" || sub == "ada-secret-opaque" {
                "ada".to_owned()
            } else {
                sub
            };
            Ok((!sub.starts_with("refused")).then(|| {
                serde_json::json!({ "aud": "api", "exp": start.saturating_add(end), "iss": ISSUER, "sub": sub })
            }))
        }
    })
}

async fn fed_with_options(
    provider: impl Into<Option<AccessTokenProvider>>,
    waits: bool,
    feed_options: &FeedOptions,
) -> Feed {
    let mut client = ClientOptions::default();
    let mut credentials = Credentials::default();
    let mut server = ServerOptions::default();
    let mut options = PairOptions::default();
    client.access_token = provider.into();
    client.limits = feed_options
        .maximum_answering_calls
        .map(|maximum| RouterLimitsOptions {
            maximum_answering_calls: Some(maximum),
            ..RouterLimitsOptions::default()
        });
    client.metrics_registry = feed_options.registry.clone();
    credentials.audiences = vec!["api".to_owned()];
    credentials.verify_access_token =
        (!feed_options.without_verifier).then(|| verifier_of(feed_options));
    server.credentials = Some(credentials);
    server.metrics_registry = feed_options.server_metrics.clone();
    options.client = Some(client);
    options.server = Some(server);

    let pair = Pair::connected(new_year(), &options).await.expect("a pair");
    let released = Arc::new(Notify::new());
    let releasing = Arc::clone(&released);
    let heard: Told = Arc::default();
    let hearing = Arc::clone(&heard);

    pair.client
        .services()
        .on_dropped(Arc::new(move |_: &Procedure, failure: Option<&Failure>| {
            hearing.lock().unwrap().push(format!(
                "ended {}",
                failure.map_or(0, |failure| failure.code().get())
            ));
        }));
    pair.server
        .services()
        .get_request_resolver(
            &whoami(),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("made")
        .on(Arc::new(|request, response: Response<TextCodec>| {
            response.answer(sub_of(request.session.as_ref()))
        }))
        .expect("registered");

    let notifier = pair
        .server
        .services()
        .get_notification_resolver(
            &feed(),
            NotificationResolverDependencies::new(
                RequestResolverDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("made")
        .on(Arc::new(move |_request, response: Response<TextCodec>| {
            let releasing = Arc::clone(&releasing);

            Box::pin(async move {
                if waits {
                    releasing.notified().await;
                }

                response.answer(String::new()).await
            })
        }))
        .expect("registered");

    Feed {
        pair,
        notifier,
        released,
        heard,
    }
}

async fn settled(feed: &Feed) {
    for _ in 0..8 {
        feed.pair.clock.settle().await;
    }
}

async fn ask(feed: &Feed) -> String {
    let call = feed
        .pair
        .client
        .services()
        .get_request(&whoami(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("asked")
        .call(String::new(), &RequestOptions::default())
        .expect("a call");
    let waiting = crate::testing::spawn(async move {
        match call.await {
            Ok(answer) => answer,
            Err(CallError::Failure(failure)) => failure.code().to_string(),
            Err(other) => other.to_string(),
        }
    });

    settled(feed).await;

    assert!(waiting.is_finished(), "a call that never settled");
    waiting.await.expect("joined")
}

// registers the feed, its registration driven to its end apart
fn register(feed_: &Feed) {
    let heard = Arc::clone(&feed_.heard);
    let registering = feed_
        .pair
        .client
        .services()
        .get_notification(
            &feed(),
            NotificationDependencies::new(
                RequestDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("made")
        .register(
            String::new(),
            Arc::new(move |_| {
                heard.lock().unwrap().push("heard".to_owned());
                Box::pin(async { Ok(()) })
            }),
            &RegistrationOptions::default(),
        );

    drop(crate::testing::spawn(async move {
        drop(registering.await);
    }));
}

async fn tell(feed: &Feed) -> Vec<String> {
    let read: Told = Arc::default();
    let reading = Arc::clone(&read);
    let options = NotifyOptions {
        filter: Some(Arc::new(move |subscriber: &Subscriber| {
            reading
                .lock()
                .unwrap()
                .push(sub_of(subscriber.session.as_ref()));
            true
        })),
        ..NotifyOptions::default()
    };

    feed.notifier.notify("one".to_owned(), &options).await;
    settled(feed).await;

    read.lock().unwrap().clone()
}

fn watch_service_requests(feed: &Feed) -> Arc<AtomicUsize> {
    let sent = Arc::new(AtomicUsize::new(0));
    let sending = Arc::clone(&sent);
    feed.pair
        .client
        .router()
        .on_debug(Arc::new(move |direction, event| {
            if direction == crate::debug::DebugDirection::Tx
                && let crate::envelope::EnvelopeHeader::Request(header) = &event.header
                && header.service_id == 1
            {
                sending.fetch_add(1, Ordering::Relaxed);
            }
        }));
    sent
}

fn kept(token: &str) -> AccessTokenProvider {
    let token = token.to_owned();

    AccessTokenProvider::new(move |_| {
        let token = token.clone();

        async move { Ok(token) }
    })
}

// writes what an ask was told, and gives how many asks there were
fn counted((told, refresh): (&Mutex<Vec<bool>>, bool)) -> usize {
    let mut told = told.lock().unwrap();

    told.push(refresh);
    told.len()
}

fn ada() -> SessionIdentifier {
    SessionIdentifier::Sub {
        issuer: ISSUER.to_owned(),
        sub: "ada".to_owned(),
    }
}

#[tokio::test]
async fn ends_behind_its_answer_what_a_call_subscribed_in_a_session_ended_since_another_opened_or_not()
 {
    for is_opened_anew in [false, true] {
        let feed = fed(kept("ada"), true).await;

        assert_eq!(ask(&feed).await, "ada");
        register(&feed);
        settled(&feed).await;

        let ending = feed.pair.server.router().end_session(ada());

        settled(&feed).await;
        ending.await;

        if is_opened_anew {
            assert_eq!(ask(&feed).await, "32");
            assert_eq!(ask(&feed).await, "ada");
        }

        feed.released.notify_one();
        settled(&feed).await;

        let read = tell(&feed).await;

        assert_eq!(
            (read, feed.heard.lock().unwrap().clone()),
            (Vec::new(), vec!["ended 32".to_owned()]),
            "another opened: {is_opened_anew}"
        );
    }
}

// spec 13.14.6
#[tokio::test]
async fn tells_its_function_again_that_a_kept_token_will_not_do_after_an_ask_that_gave_nothing() {
    let (kept, is_away) = (
        Arc::new(Mutex::new("refused".to_owned())),
        Arc::new(Mutex::new(true)),
    );
    let feed = fed(
        AccessTokenProvider::new(move |ask| {
            let given = if !ask.refresh {
                Ok(kept.lock().unwrap().clone())
            } else if core::mem::take(&mut *is_away.lock().unwrap()) {
                Err("the network blinked".into())
            } else {
                "ada".clone_into(&mut kept.lock().unwrap());
                Ok("ada".to_owned())
            };

            async move { given }
        }),
        false,
    )
    .await;

    let said = [ask(&feed).await, ask(&feed).await, ask(&feed).await];

    assert_eq!(
        (said[0].as_str(), said[2].as_str()),
        ("32", "ada"),
        "{said:?}"
    );
}

#[tokio::test]
async fn counts_the_timer_of_a_credentials_session_alone_as_timed() {
    let feed = fed(kept("ada"), false).await;

    assert_eq!(ask(&feed).await, "ada");

    let gauges = feed.pair.server.gauges().await.expect("gauges");
    let counts = &gauges.router.counts;

    assert_eq!(
        (
            counts["authenticatedSessions"],
            counts["credentialSessions"],
            counts["timedCredentialSessions"]
        ),
        (1, 0, 0)
    );
}

#[tokio::test]
async fn ends_what_a_session_past_its_end_held_before_another_opens_its_timer_not_come() {
    let given = Arc::new(Mutex::new("ada.600".to_owned()));
    let giving = Arc::clone(&given);
    let feed = fed(
        AccessTokenProvider::new(move |_| {
            let given = giving.lock().unwrap().clone();

            async move { Ok(given) }
        }),
        false,
    )
    .await;

    assert_eq!(ask(&feed).await, "ada");
    register(&feed);
    settled(&feed).await;
    "ada.1300".clone_into(&mut given.lock().unwrap());
    feed.pair.clock.wall_by(700_000);

    assert_eq!(ask(&feed).await, "32");
    assert_eq!(ask(&feed).await, "ada");

    let read = tell(&feed).await;

    assert_eq!(
        (read, feed.heard.lock().unwrap().clone()),
        (Vec::new(), vec!["ended 32".to_owned()])
    );
}

fn authenticate_procedure() -> Procedure {
    Procedure {
        service_id: 0,
        procedure_id: 1,
        service_revision: 1,
        procedure_name: "authenticate".to_owned(),
        maximum_payload_bytes: Some(65_535),
        ..echo()
    }
}

fn authentication_request(feed: &Feed, token: &str) -> crate::router::server::Call {
    let mut options = ResolvedRequestOptions::new(Duration::from_secs(5));
    options.credential = Some(RequestCredential::None);
    feed.pair
        .client
        .router()
        .request(
            Bytes::from(format!("Bearer {token}")),
            RouterRequest::new(authenticate_procedure(), &options),
        )
        .expect("a call")
}

fn authenticates(feed: &Feed, token: &str) -> tokio::task::JoinHandle<u32> {
    let call = authentication_request(feed, token);

    crate::testing::spawn(async move {
        let answer = call.await.expect("answered");
        u32::from_be_bytes(answer.payload[..].try_into().expect("four bytes"))
    })
}

// spec 13.13.3
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keeps_the_last_of_five_authentications_sent_in_one_turn() {
    let first = Arc::new(Semaphore::new(0));
    let feed = fed_with_options(
        None,
        false,
        &FeedOptions {
            first_in_round: Some(Arc::clone(&first)),
            ..FeedOptions::default()
        },
    )
    .await;

    for round in 0..200 {
        let mut calls: Vec<_> = (0..5)
            .map(|index| authenticates(&feed, &format!("round-{round}-{index}")))
            .collect();
        let last = calls.pop().expect("the fifth call");
        let left = crate::testing::patience(Duration::from_secs(5), last).await;
        first.add_permits(1);

        assert!(left.expect("fifth answered").expect("joined") > 0);
        for call in calls {
            assert!(
                crate::testing::patience(Duration::from_secs(5), call)
                    .await
                    .expect("answered")
                    .expect("joined")
                    > 0
            );
        }
        let actual = feed
            .pair
            .client
            .services()
            .get_request(&whoami(), RequestDependencies::new(TextCodec, TextCodec))
            .expect("asked")
            .call(String::new(), &RequestOptions::default())
            .expect("a call");
        assert_eq!(
            crate::testing::patience(Duration::from_secs(5), actual)
                .await
                .expect("answered")
                .expect("a session"),
            format!("round-{round}-4")
        );
    }
}

// spec 13.13.2
#[tokio::test]
async fn keeps_the_first_sub_its_connection_learned_whatever_tokens_come_after() {
    let feed = fed(None, false).await;
    let first = authenticates(&feed, "person-ada");
    settled(&feed).await;
    assert!(first.await.unwrap() > 0);
    register(&feed);
    settled(&feed).await;
    let renewed = authenticates(&feed, "person-without-sub");
    settled(&feed).await;
    assert!(renewed.await.unwrap() > 0);

    let rejected = authentication_request(&feed, "person-bob");
    settled(&feed).await;
    assert!(matches!(rejected.await, Err(CallError::Failure(failure))
        if failure.code() == ProtocolCode::ACCESS_DENIED.get()));

    feed.pair.server.router().end_session(ada()).await;
    settled(&feed).await;
    assert_eq!(tell(&feed).await, Vec::<String>::new());
    assert_eq!(*feed.heard.lock().unwrap(), ["ended 32"]);
}

// spec 13.13.5
#[tokio::test]
async fn sets_and_deletes_no_session_on_a_connection_that_authenticated() {
    let feed = fed(None, false).await;
    let handle = &feed.pair.connection_handle;
    let sessions = feed.pair.server.sessions();
    let local = sessions
        .set(sessions.create(Arc::clone(handle)))
        .unwrap()
        .await
        .expect("stored");

    assert_eq!(
        sessions
            .get_or_else_set(Arc::clone(handle))
            .await
            .expect("the stored session")
            .session_token,
        local.session_token
    );
    assert!(sessions.delete(Arc::clone(handle)).await.expect("deleted"));
    let authenticated = authenticates(&feed, "ada");
    settled(&feed).await;
    assert!(authenticated.await.unwrap() > 0);

    for elapsed in [0, 700] {
        feed.pair.clock.advance(Duration::from_secs(elapsed)).await;
        settled(&feed).await;
        let refused = [
            sessions
                .set(sessions.create(Arc::clone(handle)))
                .unwrap()
                .await
                .expect_err("set refused"),
            sessions
                .get_or_else_set(Arc::clone(handle))
                .await
                .expect_err("get-or-set refused"),
            sessions
                .delete(Arc::clone(handle))
                .await
                .expect_err("delete refused"),
        ];

        for failure in refused {
            assert!(matches!(failure, CallError::Refused(reason)
            if reason.to_string().contains(
                "the connection authenticated by an access token keeps the session"
            )));
        }
        assert_eq!(sessions.session_token_of(Arc::clone(handle)).await, None);
    }
}

#[tokio::test]
async fn opens_no_session_for_an_authentication_overtaken_whose_connection_s_session_ended_since() {
    let feed = fed(None, false).await;
    let slow = authenticates(&feed, "slow");
    settled(&feed).await;
    let fast = authenticates(&feed, "ada");
    settled(&feed).await;
    assert!(fast.await.unwrap() > 0);
    feed.pair.server.router().end_session(ada()).await;
    settled(&feed).await;
    SLOW.notify_one();
    settled(&feed).await;
    assert_eq!(slow.await.unwrap(), 0);
    let gauges = feed.pair.server.gauges().await.expect("gauges");
    assert_eq!(gauges.router.counts["authenticatedSessions"], 0);
    register(&feed);
    settled(&feed).await;
    assert_eq!(tell(&feed).await, vec!["nobody".to_owned()]);
}

#[tokio::test]
async fn tells_its_function_again_that_a_kept_token_will_not_do_after_an_ask_that_outlasted_its_time()
 {
    let told: Arc<Mutex<Vec<bool>>> = Arc::default();
    let telling = Arc::clone(&told);
    let release = Arc::new(Notify::new());
    let releasing = Arc::clone(&release);
    // ! it reads no signal, and settles long after its ten seconds
    let feed = fed(
        AccessTokenProvider::new(move |ask| {
            let waits = counted((&telling, ask.refresh)) == 2;
            let releasing = Arc::clone(&releasing);
            async move {
                if waits {
                    releasing.notified().await;
                }
                Ok(if ask.refresh && !waits {
                    "ada"
                } else {
                    "refused"
                }
                .to_owned())
            }
        }),
        false,
    )
    .await;

    ask(&feed).await;

    let call = feed
        .pair
        .client
        .services()
        .get_request(&whoami(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("asked")
        .call(String::new(), &RequestOptions::default())
        .expect("a call");
    let under = crate::testing::spawn(call);

    settled(&feed).await;
    feed.pair.clock.advance(Duration::from_secs(10)).await;
    settled(&feed).await;
    assert!(matches!(under.await.unwrap(), Err(CallError::TimedOut(_))));
    release.notify_one();
    settled(&feed).await;

    assert_eq!(ask(&feed).await, "ada");
    assert_eq!(*told.lock().unwrap(), [false, true, true]);
}

#[tokio::test]
async fn tells_no_ask_so_within_the_minute_for_one_not_told_so_that_throws() {
    let told: Arc<Mutex<Vec<bool>>> = Arc::default();
    let telling = Arc::clone(&told);
    let feed = fed(
        AccessTokenProvider::new(move |ask| {
            let throws = counted((&telling, ask.refresh)) == 3;
            async move {
                if throws {
                    Err("blink".into())
                } else {
                    Ok("refused".to_owned())
                }
            }
        }),
        false,
    )
    .await;
    let mut said = Vec::new();
    for _ in 0..5 {
        said.push(ask(&feed).await);
    }
    assert_eq!(
        *told.lock().unwrap(),
        [false, true, false, false, false],
        "{said:?}"
    );
}

#[tokio::test]
async fn tells_no_ask_so_within_the_minute_of_one_its_connection_closed_under() {
    let told: Arc<Mutex<Vec<bool>>> = Arc::default();
    let telling = Arc::clone(&told);
    let release = Arc::new(Notify::new());
    let releasing = Arc::clone(&release);
    let feed = fed(
        AccessTokenProvider::new(move |ask| {
            let waits = counted((&telling, ask.refresh)) == 2;
            let releasing = Arc::clone(&releasing);
            async move {
                if waits {
                    releasing.notified().await;
                }
                Ok("refused".to_owned())
            }
        }),
        false,
    )
    .await;
    ask(&feed).await;
    let call = feed
        .pair
        .client
        .services()
        .get_request(&whoami(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("asked")
        .call(String::new(), &RequestOptions::default())
        .expect("a call");
    let under = crate::testing::spawn(async move {
        drop(call.await);
    });
    settled(&feed).await;
    let again = crate::testing::spawn({
        let transport = feed
            .pair
            .client
            .reconnect(&TransportClientReconnectOptions::default());
        async move {
            drop(transport.unwrap().await);
        }
    });
    settled(&feed).await;
    release.notify_one();
    settled(&feed).await;
    again.await.unwrap();
    under.await.unwrap();
    ask(&feed).await;
    ask(&feed).await;
    assert_eq!(*told.lock().unwrap(), [false, true, false, false]);
}

fn counted_provider(count: &Arc<AtomicUsize>, token: Option<&str>) -> AccessTokenProvider {
    let count = Arc::clone(count);
    let token = token.map(str::to_owned);

    AccessTokenProvider::new(move |_| {
        count.fetch_add(1, Ordering::Relaxed);
        let token = token.clone();

        async move { Ok(token) }
    })
}

async fn reconnect(feed: &Feed) {
    let reconnecting = feed
        .pair
        .client
        .reconnect(&TransportClientReconnectOptions::default())
        .unwrap();
    let reconnecting = crate::testing::spawn(reconnecting);
    settled(feed).await;
    reconnecting.await.unwrap().unwrap();
}

fn sent_request(feed: &Feed, options: &ResolvedRequestOptions) -> crate::router::server::Call {
    feed.pair
        .client
        .router()
        .request(Bytes::new(), RouterRequest::new(whoami(), options))
        .unwrap()
}

async fn publicly(feed: &Feed) -> String {
    let mut options = ResolvedRequestOptions::new(Duration::from_secs(5));
    options.credential = Some(RequestCredential::None);
    let result = crate::testing::spawn(sent_request(feed, &options));
    settled(feed).await;

    String::from_utf8(result.await.unwrap().unwrap().payload.to_vec()).unwrap()
}

// spec 13.14
#[tokio::test]
async fn carries_its_token_in_no_event_no_trace_and_no_report() {
    let tokens = Arc::new(Mutex::new(std::collections::VecDeque::from([
        "refused-secret-opaque",
        "fault-secret-opaque",
        "ada-secret-opaque",
    ])));
    let feed = fed(
        AccessTokenProvider::new(move |_| {
            let token = tokens.lock().unwrap().pop_front().unwrap().to_owned();

            async move { Ok(token) }
        }),
        false,
    )
    .await;
    let observed: Told = Arc::default();

    let hearing = Arc::clone(&observed);
    feed.pair
        .client
        .router()
        .on_debug(Arc::new(move |_, value| {
            hearing.lock().unwrap().push(format!("{value:?}"));
        }));
    let hearing = Arc::clone(&observed);
    feed.pair.client.router().on_error(Arc::new(move |error| {
        hearing.lock().unwrap().push(error.to_string());
    }));
    let hearing = Arc::clone(&observed);
    feed.pair
        .server
        .router()
        .on_debug(Arc::new(move |_, value| {
            hearing.lock().unwrap().push(format!("{value:?}"));
        }));
    let hearing = Arc::clone(&observed);
    feed.pair
        .server
        .router()
        .on_error(Arc::new(move |error, _| {
            hearing.lock().unwrap().push(error.to_string());
        }));
    let hearing = Arc::clone(&observed);
    feed.pair
        .server
        .router()
        .on_access_refused(Arc::new(move |refusal| {
            hearing.lock().unwrap().push(format!("{refusal:?}"));
        }));

    assert_eq!(ask(&feed).await, "32");
    assert_eq!(
        ask(&feed).await,
        ProtocolCode::PROCEDURE_FAILED.get().to_string()
    );
    assert_eq!(ask(&feed).await, "ada");
    let observed = observed.lock().unwrap().clone();
    assert_ne!(observed, Vec::<String>::new());
    assert!(
        observed
            .iter()
            .all(|entry| !entry.contains("-secret-opaque"))
    );
}

// spec 13.14.1
#[tokio::test]
async fn presents_its_connections_session_for_a_call_that_gives_no_credential_and_what_it_gives_for_any_other()
 {
    let supplied = Arc::new(Notify::new());
    let supplying = Arc::clone(&supplied);
    let feed = fed(
        AccessTokenProvider::new(move |_| {
            let supplying = Arc::clone(&supplying);

            async move {
                supplying.notified().await;
                Ok("ada".to_owned())
            }
        }),
        false,
    )
    .await;
    let waiting = crate::testing::spawn(sent_request(
        &feed,
        &ResolvedRequestOptions::new(Duration::from_secs(5)),
    ));
    settled(&feed).await;

    assert_eq!(publicly(&feed).await, "nobody");
    supplied.notify_one();
    settled(&feed).await;
    assert_eq!(
        waiting.await.unwrap().unwrap().payload,
        Bytes::from_static(b"ada")
    );
    assert_eq!(publicly(&feed).await, "ada");
}

// spec 13.14.2
#[tokio::test]
async fn holds_a_call_until_its_connection_authenticated_within_its_own_timeout_and_its_own_signal_then_sends_it_once()
 {
    let supplied = Arc::new(Notify::new());
    let supplying = Arc::clone(&supplied);
    let asks = Arc::new(AtomicUsize::new(0));
    let asking = Arc::clone(&asks);
    let feed = fed(
        AccessTokenProvider::new(move |_| {
            asking.fetch_add(1, Ordering::Relaxed);
            let supplying = Arc::clone(&supplying);

            async move {
                supplying.notified().await;
                Ok("ada".to_owned())
            }
        }),
        false,
    )
    .await;
    let waiting = crate::testing::spawn(sent_request(
        &feed,
        &ResolvedRequestOptions::new(Duration::from_secs(5)),
    ));
    let sent = watch_service_requests(&feed);
    let timing_out = crate::testing::spawn(sent_request(
        &feed,
        &ResolvedRequestOptions::new(Duration::from_millis(200)),
    ));
    let signal = tokio_util::sync::CancellationToken::new();
    let mut options = ResolvedRequestOptions::new(Duration::from_secs(5));
    options.signal = Some(signal.clone());
    let cancelling = crate::testing::spawn(sent_request(&feed, &options));
    settled(&feed).await;

    feed.pair.clock.advance(Duration::from_millis(199)).await;
    assert!(!timing_out.is_finished());
    signal.cancel();
    settled(&feed).await;
    assert!(matches!(
        cancelling.await.unwrap(),
        Err(CallError::Cancelled(_))
    ));
    feed.pair.clock.advance(Duration::from_millis(1)).await;
    settled(&feed).await;
    assert!(matches!(
        timing_out.await.unwrap(),
        Err(CallError::TimedOut(_))
    ));
    supplied.notify_one();
    settled(&feed).await;

    assert_eq!(
        waiting.await.unwrap().unwrap().payload,
        Bytes::from_static(b"ada")
    );
    assert_eq!(asks.load(Ordering::Relaxed), 1);
    feed.pair.clock.advance(Duration::from_secs(14)).await;
    settled(&feed).await;
    assert_eq!(sent.load(Ordering::Relaxed), 1);
}

// spec 13.14.2
#[tokio::test]
async fn fails_a_call_disposed_while_it_waits_for_authentication_without_sending_it() {
    let asked = Arc::new(Notify::new());
    let asking = Arc::clone(&asked);
    let supplied = Arc::new(Notify::new());
    let supplying = Arc::clone(&supplied);
    let feed = fed(
        AccessTokenProvider::new(move |_| {
            asking.notify_one();
            let supplying = Arc::clone(&supplying);
            async move {
                supplying.notified().await;
                Ok("ada".to_owned())
            }
        }),
        false,
    )
    .await;
    let sent = watch_service_requests(&feed);
    let waiting = crate::testing::spawn(sent_request(
        &feed,
        &ResolvedRequestOptions::new(Duration::from_secs(5)),
    ));
    settled(&feed).await;
    crate::testing::patience(Duration::from_secs(1), asked.notified())
        .await
        .expect("provider started");
    feed.pair.client.router().dispose().await.unwrap();
    settled(&feed).await;
    assert!(waiting.is_finished());
    let failure = waiting.await.unwrap().expect_err("a disposed call");
    let CallError::Disconnected(reason) = failure else {
        panic!("a disconnection, got {failure:?}");
    };
    assert_eq!(reason, "the router was disposed");
    supplied.notify_one();

    feed.pair.clock.advance(Duration::from_secs(14)).await;
    settled(&feed).await;
    assert_eq!(sent.load(Ordering::Relaxed), 0);
}

// spec 13.14.1
#[tokio::test]
async fn subscribes_with_none_in_writing_while_its_function_fails_and_refuses_any_other_credential_on_a_registration()
 {
    let asks = Arc::new(AtomicUsize::new(0));
    let asking = Arc::clone(&asks);
    let rig = fed(
        AccessTokenProvider::new(move |_| {
            asking.fetch_add(1, Ordering::Relaxed);

            async { Err::<String, _>("the issuer is away".into()) }
        }),
        false,
    )
    .await;
    let notification = rig
        .pair
        .client
        .services()
        .get_notification(
            &feed(),
            NotificationDependencies::new(
                RequestDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("the notification");
    let mut options = RegistrationOptions {
        credential: Some(RequestCredential::Opaque),
        ..RegistrationOptions::default()
    };
    let rejected = notification
        .register(
            String::new(),
            Arc::new(|_| Box::pin(async { Ok(()) })),
            &options,
        )
        .await;
    assert!(matches!(rejected, Err(CallError::Refused(reason))
        if reason.to_string().contains("a registration gives no credential, or none in writing")));

    options.credential = Some(RequestCredential::None);
    let subscribing = crate::testing::spawn(notification.register(
        String::new(),
        Arc::new(|_| Box::pin(async { Ok(()) })),
        &options,
    ));
    settled(&rig).await;
    let _registration = subscribing.await.expect("joined").expect("registered");

    assert_eq!(tell(&rig).await, ["nobody"]);
    rig.pair.clock.advance(Duration::from_secs(14)).await;
    settled(&rig).await;
    assert_eq!(asks.load(Ordering::Relaxed), 0);

    assert!(ask(&rig).await.contains("the issuer is away"));
    assert_eq!(asks.load(Ordering::Relaxed), 1);
}

// spec 13.14.2
#[tokio::test]
async fn fails_the_calls_that_wait_for_an_authentication_that_fails_and_the_next_call_starts_another()
 {
    for (token, refusal) in [
        (None, None),
        (Some("refused"), Some(ProtocolCode::SESSION_REQUIRED)),
        (
            Some("fault-secret-opaque"),
            Some(ProtocolCode::PROCEDURE_FAILED),
        ),
    ] {
        let asks = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(Notify::new());
        let asking = Arc::clone(&asks);
        let releasing = Arc::clone(&release);
        let feed = fed(
            AccessTokenProvider::new(move |_| {
                let first = asking.fetch_add(1, Ordering::Relaxed) == 0;
                let releasing = Arc::clone(&releasing);

                async move {
                    if first {
                        releasing.notified().await;
                        return token
                            .map(str::to_owned)
                            .ok_or_else(|| "the issuer is away".into());
                    }

                    Ok("ada".to_owned())
                }
            }),
            false,
        )
        .await;
        let options = ResolvedRequestOptions::new(Duration::from_secs(5));
        let waiting = [
            sent_request(&feed, &options),
            sent_request(&feed, &options),
            sent_request(&feed, &options),
        ];
        settled(&feed).await;
        assert_eq!(asks.load(Ordering::Relaxed), 1);
        release.notify_one();
        settled(&feed).await;

        for call in waiting {
            let failed = call.await.expect_err("the authentication failed");
            if let Some(code) = refusal {
                let CallError::Failure(failed) = failed else {
                    panic!("expected the peer's refusal, got {failed}");
                };
                assert_eq!(failed.code(), code.get());
            } else {
                assert!(
                    failed.to_string().contains("the issuer is away"),
                    "{failed}"
                );
            }
        }
        assert_eq!(asks.load(Ordering::Relaxed), 1);
        assert_eq!(ask(&feed).await, "ada");
        assert_eq!(asks.load(Ordering::Relaxed), 2);
    }
}

// spec 13.14.2
#[tokio::test]
async fn fails_every_call_that_would_wait_once_its_server_said_it_takes_no_access_token_and_asks_no_more()
 {
    let asks = Arc::new(AtomicUsize::new(0));
    let release = Arc::new(Notify::new());
    let asking = Arc::clone(&asks);
    let releasing = Arc::clone(&release);
    let provider = AccessTokenProvider::new(move |_| {
        let first = asking.fetch_add(1, Ordering::Relaxed) == 0;
        let releasing = Arc::clone(&releasing);

        async move {
            if first {
                releasing.notified().await;
            }

            Ok("ada".to_owned())
        }
    });
    let pair = Pair::connected(
        new_year(),
        &PairOptions {
            client: Some(ClientOptions {
                access_token: Some(provider),
                ..ClientOptions::default()
            }),
            ..PairOptions::default()
        },
    )
    .await
    .expect("connected");
    let procedure = whoami();
    pair.server
        .services()
        .get_request_resolver(
            &procedure,
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("the resolver")
        .on(Arc::new(|_, response| response.answer("public".to_owned())))
        .expect("registered");

    let sent = |credential| {
        let mut options = ResolvedRequestOptions::new(Duration::from_secs(5));

        options.credential = credential;
        pair.client
            .router()
            .request(
                Bytes::new(),
                RouterRequest::new(procedure.clone(), &options),
            )
            .expect("sent")
    };
    let refused = |error| {
        let CallError::Failure(failure) = error else {
            panic!("expected the unsupported server refusal");
        };

        assert_eq!(failure.code(), ProtocolCode::SERVICE_UNKNOWN.get());
        assert_eq!(failure.detail(), "its server takes no access token");
    };
    let waiting = core::array::from_fn::<_, 5, _>(|_| sent(None));
    pair.settle().await;
    assert_eq!(asks.load(Ordering::Relaxed), 1);
    release.notify_one();
    pair.settle().await;
    for call in waiting {
        refused(call.await.expect_err("the authentication failed"));
    }
    pair.clock.advance(Duration::from_secs(64)).await;

    refused(sent(None).await.expect_err("the server stayed unsupported"));
    let public = sent(Some(RequestCredential::None)).await.expect("answered");
    assert_eq!(public.payload, Bytes::from_static(b"public"));
    assert_eq!(asks.load(Ordering::Relaxed), 1);
    assert_eq!(pair.client_reports.lock().unwrap().len(), 1);

    pair.client
        .reconnect(&TransportClientReconnectOptions::default())
        .expect("reconnecting")
        .await
        .expect("reconnected");
    refused(
        sent(None)
            .await
            .expect_err("the new connection asked again"),
    );
    assert_eq!(asks.load(Ordering::Relaxed), 2);
}

// spec 13.14.3
#[tokio::test]
async fn asks_its_function_at_the_first_call_alone_at_no_connect_no_reconnection_and_on_no_connection_that_is_not_open()
 {
    let asks = Arc::new(AtomicUsize::new(0));
    let feed = fed(counted_provider(&asks, Some("ada")), false).await;

    feed.pair.clock.advance(Duration::from_secs(64)).await;
    reconnect(&feed).await;
    feed.pair.clock.advance(Duration::from_secs(64)).await;
    assert_eq!(asks.load(Ordering::Relaxed), 0);
    assert_eq!(ask(&feed).await, "ada");

    let disconnect = feed
        .pair
        .transport
        .disconnect(&TransportClientDisconnectOptions::default())
        .unwrap();
    let disconnect = crate::testing::spawn(disconnect);
    settled(&feed).await;
    disconnect.await.unwrap();
    let closed = crate::testing::spawn(sent_request(
        &feed,
        &ResolvedRequestOptions::new(Duration::from_secs(5)),
    ));
    settled(&feed).await;
    let refused = closed.await.unwrap().unwrap_err();
    assert!(matches!(
        refused,
        CallError::Disconnected(_) | CallError::ReadyState(_)
    ));
    feed.pair.clock.advance(Duration::from_secs(64)).await;
    assert_eq!(asks.load(Ordering::Relaxed), 1);
}

// spec 13.14.4
#[tokio::test]
async fn sends_no_call_again_that_its_server_refused_as_its_session_ended_and_authenticates_before_the_next()
 {
    let asks = Arc::new(AtomicUsize::new(0));
    let asking = Arc::clone(&asks);
    let feed = fed(
        AccessTokenProvider::new(move |_| {
            let first = asking.fetch_add(1, Ordering::Relaxed) == 0;

            async move { Ok(if first { "ada.600" } else { "ada.1300" }.to_owned()) }
        }),
        false,
    )
    .await;

    let sent = Arc::new(AtomicUsize::new(0));
    let sending = Arc::clone(&sent);
    feed.pair
        .client
        .router()
        .on_debug(Arc::new(move |direction, event| {
            if direction == crate::debug::DebugDirection::Tx
                && let crate::envelope::EnvelopeHeader::Request(header) = &event.header
                && header.service_id == 1
            {
                sending.fetch_add(1, Ordering::Relaxed);
            }
        }));
    assert_eq!(ask(&feed).await, "ada");
    feed.pair.clock.wall_by(700_000);
    assert_eq!(ask(&feed).await, "32");
    feed.pair.clock.advance(Duration::from_secs(74)).await;
    settled(&feed).await;
    assert_eq!(sent.load(Ordering::Relaxed), 2);
    assert_eq!(asks.load(Ordering::Relaxed), 1);
    assert_eq!(ask(&feed).await, "ada");
    assert_eq!(sent.load(Ordering::Relaxed), 3);
    assert_eq!(asks.load(Ordering::Relaxed), 2);
}

// spec 13.14.5
#[tokio::test]
async fn asks_again_five_minutes_before_the_end_or_halfway_to_it_where_that_is_later() {
    for (token, renew) in [("ada.3600", 3_300_000_u64), ("ada.240", 120_000)] {
        let asks = Arc::new(AtomicUsize::new(0));
        let feed = fed(counted_provider(&asks, Some(token)), false).await;

        assert_eq!(ask(&feed).await, "ada");
        feed.pair
            .clock
            .advance(Duration::from_millis(renew.saturating_sub(1)))
            .await;
        settled(&feed).await;
        assert_eq!(asks.load(Ordering::Relaxed), 1);
        feed.pair.clock.advance(Duration::from_millis(1)).await;
        settled(&feed).await;
        assert_eq!(asks.load(Ordering::Relaxed), 2);
    }
}

// spec 13.14.6
#[tokio::test]
async fn tells_its_function_whether_a_token_it_kept_will_do_and_sends_again_one_its_server_refused()
{
    let told = Arc::new(Mutex::new(Vec::new()));
    let telling = Arc::clone(&told);
    let checked: Told = Arc::default();
    let feed = fed_with_options(
        AccessTokenProvider::new(move |ask| {
            counted((&telling, ask.refresh));

            async { Ok(Some("ada.240".to_owned())) }
        }),
        false,
        &FeedOptions {
            checked: Some(Arc::clone(&checked)),
            refuse_first: true,
            ..FeedOptions::default()
        },
    )
    .await;

    assert_eq!(ask(&feed).await, "32");
    assert_eq!(ask(&feed).await, "ada");
    assert_eq!(*checked.lock().unwrap(), ["ada.240", "ada.240"]);
    assert_eq!(*told.lock().unwrap(), [false, true]);

    feed.pair.clock.advance(Duration::from_secs(120)).await;
    settled(&feed).await;
    assert_eq!(*told.lock().unwrap(), [false, true, true]);
}

// spec 13.14.6
#[tokio::test]
async fn tells_its_function_for_a_call_that_a_kept_token_will_not_do_once_a_minute_at_most() {
    let token = Arc::new(Mutex::new("refused"));
    let given = Arc::clone(&token);
    let told = Arc::new(Mutex::new(Vec::new()));
    let telling = Arc::clone(&told);
    let checked: Told = Arc::default();
    let feed = fed_with_options(
        AccessTokenProvider::new(move |ask| {
            counted((&telling, ask.refresh));
            let value = *given.lock().unwrap();

            async move { Ok(Some(value.to_owned())) }
        }),
        false,
        &FeedOptions {
            checked: Some(Arc::clone(&checked)),
            ..FeedOptions::default()
        },
    )
    .await;

    assert_eq!(ask(&feed).await, "32");
    assert_eq!(ask(&feed).await, "32");
    feed.pair.clock.advance(Duration::from_millis(500)).await;
    assert_eq!(ask(&feed).await, "32");
    feed.pair.clock.advance(Duration::from_millis(59_499)).await;
    assert_eq!(ask(&feed).await, "32");
    assert_eq!(*told.lock().unwrap(), [false, true, false, false]);
    feed.pair.clock.advance(Duration::from_millis(1)).await;
    assert_eq!(ask(&feed).await, "32");
    assert_eq!(*told.lock().unwrap(), [false, true, false, false, true]);

    *token.lock().unwrap() = "ada";
    assert_eq!(ask(&feed).await, "ada");
    feed.pair.clock.wall_by(700_000);
    *token.lock().unwrap() = "refused";
    assert_eq!(ask(&feed).await, "32");
    assert_eq!(told.lock().unwrap().len(), 6);
    assert_eq!(ask(&feed).await, "32");
    reconnect(&feed).await;
    assert_eq!(ask(&feed).await, "32");

    assert_eq!(
        *told.lock().unwrap(),
        [false, true, false, false, true, false, true, false]
    );
    assert_eq!(
        *checked.lock().unwrap(),
        [
            "refused", "refused", "refused", "refused", "refused", "ada", "refused", "refused"
        ]
    );
}

// debugging 7.2
#[tokio::test]
async fn counts_an_authentication_under_its_own_procedure_at_both_ends_debugging_7_2() {
    for without_verifier in [false, true] {
        let client_metrics = MetricsRegistry::new(&MetricsRegistryOptions::default()).unwrap();
        let server_metrics = MetricsRegistry::new(&MetricsRegistryOptions::default()).unwrap();
        let feed = fed_with_options(
            kept("ada"),
            false,
            &FeedOptions {
                registry: Some(client_metrics.clone()),
                server_metrics: Some(server_metrics.clone()),
                without_verifier,
                ..FeedOptions::default()
            },
        )
        .await;

        let started_at_client = "bead_client_call_started_total{rpc_method=\"0/authenticate\"}";
        let started_at_server = "bead_server_call_started_total{rpc_method=\"0/authenticate\"}";
        let other_at_server = "bead_server_call_started_total{rpc_method=\"_OTHER\"}";
        let server_series = if without_verifier {
            other_at_server
        } else {
            started_at_server
        };
        assert!(
            client_metrics
                .exposition()
                .text
                .contains(&format!("{started_at_client} 0\n"))
        );
        assert!(
            server_metrics
                .exposition()
                .text
                .contains(&format!("{server_series} 0\n"))
        );
        assert_eq!(
            ask(&feed).await,
            if without_verifier { "18" } else { "ada" }
        );
        assert!(
            client_metrics
                .exposition()
                .text
                .contains(&format!("{started_at_client} 1\n"))
        );
        assert!(
            server_metrics
                .exposition()
                .text
                .contains(&format!("{server_series} 1\n"))
        );
        if without_verifier {
            assert!(!server_metrics.exposition().text.contains(started_at_server));
        }
    }
}

// spec 13.14.2
#[tokio::test]
async fn counts_a_call_and_its_duration_from_the_turn_it_is_made_its_wait_in_it() {
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).unwrap();
    let supplied = Arc::new(Semaphore::new(0));
    let supplying = Arc::clone(&supplied);
    let feed = fed_with_options(
        AccessTokenProvider::new(move |_| {
            let supplying = Arc::clone(&supplying);

            async move {
                supplying.acquire().await.unwrap().forget();
                Ok("ada".to_owned())
            }
        }),
        false,
        &FeedOptions {
            registry: Some(registry.clone()),
            ..FeedOptions::default()
        },
    )
    .await;
    let request = feed
        .pair
        .client
        .services()
        .get_request(&whoami(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared");
    let waiting = crate::testing::spawn(
        request
            .call(String::new(), &RequestOptions::default())
            .expect("started"),
    );
    settled(&feed).await;
    assert!(
        registry
            .exposition()
            .text
            .contains("bead_client_call_started_total{rpc_method=\"1/whoami\"} 1\n")
    );
    feed.pair.clock.advance(Duration::from_millis(300)).await;
    supplied.add_permits(1);
    settled(&feed).await;
    assert_eq!(waiting.await.unwrap().unwrap(), "ada");
    assert!(registry.exposition().text.contains(
        "rpc_client_call_duration_seconds_sum{rpc_system_name=\"bead\",rpc_method=\"1/whoami\",rpc_status_code=\"OK\"} 0.3\n"
    ));

    reconnect(&feed).await;
    let expired = crate::testing::spawn(
        request
            .call(
                String::new(),
                &RequestOptions {
                    timeout: Some(Duration::from_millis(200)),
                    ..RequestOptions::default()
                },
            )
            .expect("started"),
    );
    settled(&feed).await;
    feed.pair.clock.advance(Duration::from_millis(200)).await;
    settled(&feed).await;
    assert!(matches!(
        expired.await.unwrap(),
        Err(CallError::TimedOut(_))
    ));
    assert!(registry.exposition().text.contains(
        "bead_client_call_handled_total{rpc_method=\"1/whoami\",error_type=\"timeout\",rpc_status_code=\"timeout\"} 1\n"
    ));
    supplied.add_permits(1);
    settled(&feed).await;
}

// spec 13.14.2
#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "the three call budgets share one scenario and its assertions"
)]
async fn counts_the_calls_that_wait_against_those_made_after_them_and_never_against_the_authentication()
 {
    for public_calls in [0, 1, 2] {
        let limit = if public_calls == 0 { 4 } else { 2 };
        let supplied = Arc::new(Notify::new());
        let supplying = Arc::clone(&supplied);
        let asks = Arc::new(AtomicUsize::new(0));
        let asking = Arc::clone(&asks);
        let feed = fed_with_options(
            AccessTokenProvider::new(move |_| {
                let supplying = Arc::clone(&supplying);
                asking.fetch_add(1, Ordering::Relaxed);

                async move {
                    supplying.notified().await;
                    Ok("ada".to_owned())
                }
            }),
            false,
            &FeedOptions {
                maximum_answering_calls: Some(limit),
                ..FeedOptions::default()
            },
        )
        .await;
        let public = Procedure {
            procedure_id: 3,
            procedure_name: "public".to_owned(),
            ..whoami()
        };
        let released = Arc::new(Semaphore::new(0));
        let releasing = Arc::clone(&released);
        let entered = Arc::new(AtomicUsize::new(0));
        let entering = Arc::clone(&entered);
        feed.pair
            .server
            .services()
            .get_request_resolver(
                &public,
                RequestResolverDependencies::new(TextCodec, TextCodec),
            )
            .expect("made")
            .on(Arc::new(move |_, response: Response<TextCodec>| {
                let releasing = Arc::clone(&releasing);
                entering.fetch_add(1, Ordering::Relaxed);

                Box::pin(async move {
                    releasing.acquire().await.unwrap().forget();
                    response.answer("public".to_owned()).await
                })
            }))
            .expect("declared");

        let mut public_options = ResolvedRequestOptions::new(Duration::from_secs(5));
        public_options.credential = Some(RequestCredential::None);
        let underway: Vec<_> = (0..public_calls)
            .map(|_| {
                crate::testing::spawn(
                    feed.pair
                        .client
                        .router()
                        .request(
                            Bytes::new(),
                            RouterRequest::new(public.clone(), &public_options),
                        )
                        .expect("started"),
                )
            })
            .collect();
        settled(&feed).await;
        assert_eq!(entered.load(Ordering::Relaxed), public_calls);

        let options = ResolvedRequestOptions::new(Duration::from_secs(5));
        let room = usize::try_from(limit).unwrap() - public_calls;
        let accepted: Vec<_> = (0..room)
            .map(|_| crate::testing::spawn(sent_request(&feed, &options)))
            .collect();
        let excess: Vec<_> = (0..if public_calls == 0 { 3 } else { 1 })
            .map(|_| crate::testing::spawn(sent_request(&feed, &options)))
            .collect();
        settled(&feed).await;

        for refused in excess {
            assert!(refused.is_finished());
            assert!(
                matches!(refused.await.unwrap(), Err(CallError::Failure(failure))
                if failure.code() == ProtocolCode::CAPACITY_EXCEEDED.get())
            );
        }
        if room > 0 {
            assert_eq!(asks.load(Ordering::Relaxed), 1);
            supplied.notify_one();
        }
        settled(&feed).await;
        for answered in accepted {
            assert!(answered.is_finished());
            assert_eq!(
                answered.await.unwrap().unwrap().payload,
                Bytes::from_static(b"ada")
            );
        }

        released.add_permits(public_calls);
        settled(&feed).await;
        for public_call in underway {
            assert_eq!(
                public_call.await.unwrap().unwrap().payload,
                Bytes::from_static(b"public")
            );
        }
        feed.pair.clock.advance(Duration::from_secs(14)).await;
        settled(&feed).await;
        assert_eq!(asks.load(Ordering::Relaxed), usize::from(room > 0));
    }
}

// spec 13.14.6
#[tokio::test]
async fn ends_its_functions_signal_past_ten_seconds_and_as_its_connection_closes_and_lets_it_run_to_its_end()
 {
    for closes in [false, true] {
        use core::sync::atomic::AtomicBool;

        let asks = Arc::new(AtomicUsize::new(0));
        let asking = Arc::clone(&asks);
        let started = Arc::new(Mutex::new(None));
        let starting = Arc::clone(&started);
        let first_settled = Arc::new(AtomicBool::new(false));
        let settling = Arc::clone(&first_settled);
        let finished = Arc::new(Mutex::new(Vec::new()));
        let finishing = Arc::clone(&finished);
        let release = Arc::new(Notify::new());
        let releasing = Arc::clone(&release);
        let checked: Told = Arc::default();
        let feed = fed_with_options(
            AccessTokenProvider::new(move |request| {
                let first = asking.fetch_add(1, Ordering::Relaxed) == 0;
                let settling = Arc::clone(&settling);
                let releasing = Arc::clone(&releasing);
                let finishing = Arc::clone(&finishing);
                if first {
                    *starting.lock().unwrap() = Some(request.signal);
                }

                async move {
                    if first {
                        releasing.notified().await;
                        settling.store(true, Ordering::Relaxed);
                        return Ok("refused-late".to_owned());
                    }

                    finishing
                        .lock()
                        .unwrap()
                        .push(settling.load(Ordering::Relaxed));
                    Ok("ada".to_owned())
                }
            }),
            false,
            &FeedOptions {
                checked: Some(Arc::clone(&checked)),
                ..FeedOptions::default()
            },
        )
        .await;
        let options = ResolvedRequestOptions::new(Duration::from_secs(20));
        let first = crate::testing::spawn(sent_request(&feed, &options));
        settled(&feed).await;
        let signal = started.lock().unwrap().take().expect("provider started");

        assert!(!signal.is_cancelled());
        if closes {
            reconnect(&feed).await;
        } else {
            feed.pair.clock.advance(Duration::from_millis(9_999)).await;
            settled(&feed).await;
            assert!(!signal.is_cancelled());
            assert!(!first.is_finished());
            feed.pair.clock.advance(Duration::from_millis(1)).await;
        }

        settled(&feed).await;
        assert!(first.is_finished());
        let failure = first.await.unwrap().unwrap_err();
        if closes {
            assert!(matches!(failure, CallError::Disconnected(_)));
        } else {
            assert!(matches!(failure, CallError::TimedOut(_)));
        }
        assert!(signal.is_cancelled());
        assert!(!first_settled.load(Ordering::Relaxed));

        let next = crate::testing::spawn(sent_request(&feed, &options));
        feed.pair.clock.advance(Duration::from_secs(5)).await;
        settled(&feed).await;
        assert_eq!(asks.load(Ordering::Relaxed), 1);
        assert!(checked.lock().unwrap().is_empty());
        release.notify_one();
        settled(&feed).await;

        assert!(next.is_finished());
        assert_eq!(
            next.await.unwrap().unwrap().payload,
            Bytes::from_static(b"ada")
        );
        assert_eq!(*finished.lock().unwrap(), [true]);
        assert_eq!(*checked.lock().unwrap(), ["ada"]);
    }
}

#[tokio::test]
async fn drops_what_its_verifier_settles_to_once_its_connection_closed() {
    let gate = Arc::new(VerifierGate::default());
    let feed = fed_with_options(
        None,
        false,
        &FeedOptions {
            verifier_gate: Some(Arc::clone(&gate)),
            ..FeedOptions::default()
        },
    )
    .await;
    let sent = Arc::new(AtomicUsize::new(0));
    let sending = Arc::clone(&sent);
    feed.pair
        .server
        .router()
        .on_debug(Arc::new(move |direction, _| {
            if direction == crate::debug::DebugDirection::Tx {
                sending.fetch_add(1, Ordering::Relaxed);
            }
        }));

    let attempt = crate::testing::spawn(authentication_request(&feed, "ada"));
    settled(&feed).await;
    crate::testing::patience(Duration::from_secs(1), gate.entered.notified())
        .await
        .expect("verifier started");
    let disconnect = crate::testing::spawn(
        feed.pair
            .transport
            .disconnect(&TransportClientDisconnectOptions::default())
            .unwrap(),
    );
    settled(&feed).await;
    disconnect.await.unwrap();
    assert!(matches!(
        attempt.await.unwrap(),
        Err(CallError::Disconnected(_))
    ));
    let before = sent.load(Ordering::Relaxed);
    feed.pair.clock.advance(Duration::from_secs(1)).await;
    gate.release.notify_one();
    settled(&feed).await;
    feed.pair.clock.advance(Duration::from_secs(4)).await;
    settled(&feed).await;

    assert_eq!(
        feed.pair.server.gauges().await.unwrap().router.counts["authenticatedSessions"],
        0
    );
    assert_eq!(sent.load(Ordering::Relaxed), before);
}

// spec 13.14.5
#[tokio::test]
async fn asks_again_after_an_ask_that_failed_or_gave_the_token_in_force_and_times_none_past_the_end()
 {
    let told = Arc::new(Mutex::new(Vec::new()));
    let telling = Arc::clone(&told);
    let checked: Told = Arc::default();
    let feed = fed_with_options(
        AccessTokenProvider::new(move |request| {
            let fails = counted((&telling, request.refresh)) == 2;

            async move {
                if fails {
                    return Err("the issuer did not answer".into());
                }

                Ok("ada.5".to_owned())
            }
        }),
        false,
        &FeedOptions {
            checked: Some(Arc::clone(&checked)),
            ..FeedOptions::default()
        },
    )
    .await;

    assert_eq!(ask(&feed).await, "ada");
    for (by, expected) in [
        (2_499, &[false][..]),
        (1, &[false, true]),
        (1_249, &[false, true]),
        (1, &[false, true, true]),
        (999, &[false, true, true]),
        (1, &[false, true, true, true]),
        (74_250, &[false, true, true, true]),
    ] {
        feed.pair.clock.advance(Duration::from_millis(by)).await;
        settled(&feed).await;
        assert_eq!(*told.lock().unwrap(), expected);
    }

    assert_eq!(*checked.lock().unwrap(), ["ada.5"]);
    assert!(feed.pair.transport.is_open());
}

const REFUSED_RENEWAL: &str = "the clock refuses this renewal";

#[derive(Debug)]
struct RefusingRenewalClock(Arc<SteppingClock>, Duration);

impl Clock for RefusingRenewalClock {
    fn monotonic(&self) -> Duration {
        self.0.monotonic()
    }

    fn wall(&self) -> std::time::SystemTime {
        self.0.wall()
    }

    fn arm(
        &self,
        schedule: Schedule,
        callback: TimerCallback,
    ) -> Result<Arc<dyn Timer>, ProgrammerError> {
        if schedule == Schedule::Once(self.1) {
            return Err(ProgrammerError::new(REFUSED_RENEWAL));
        }

        self.0.arm(schedule, callback)
    }

    fn activity(&self) -> Option<Arc<crate::testing::Activity>> {
        self.0.activity()
    }
}

// spec 13.14.5
#[tokio::test]
async fn reports_a_timer_its_clock_refuses_and_authenticates_at_the_first_call_past_the_end() {
    call_after_refused_renewal(Duration::ZERO).await;
}

// spec 13.14.4
#[tokio::test]
async fn counts_its_sessions_end_from_the_moment_its_request_left() {
    call_after_refused_renewal(Duration::from_millis(300)).await;
}

#[expect(
    clippy::too_many_lines,
    reason = "the two deadline cases share one scripted clock and its assertions"
)]
async fn call_after_refused_renewal(answer_delay: Duration) {
    use crate::client::Client;
    use crate::memory::{
        MemoryTransportClient, MemoryTransportClientConnectOptions, MemoryTransportClientOptions,
    };

    let checked: Told = Arc::default();
    let gate = (!answer_delay.is_zero()).then(|| Arc::new(VerifierGate::default()));
    let renewal = Duration::from_secs(600)
        .saturating_sub(answer_delay)
        .checked_div(2)
        .unwrap();
    let feed = fed_with_options(
        None,
        false,
        &FeedOptions {
            checked: Some(Arc::clone(&checked)),
            verifier_gate: gate.clone(),
            ..FeedOptions::default()
        },
    )
    .await;
    let transport = Arc::new(
        MemoryTransportClient::new(&MemoryTransportClientOptions {
            clock: Some(Arc::new(RefusingRenewalClock(
                Arc::clone(&feed.pair.clock),
                renewal,
            ))),
        })
        .unwrap(),
    );
    let asks = Arc::new(AtomicUsize::new(0));
    let asking = Arc::clone(&asks);
    let client = Client::new(
        Arc::clone(&transport),
        &ClientOptions {
            access_token: Some(AccessTokenProvider::new(move |_| {
                let first = asking.fetch_add(1, Ordering::Relaxed) == 0;

                async move { Ok(if first { "ada.600" } else { "ada.1200" }.to_owned()) }
            })),
            ..ClientOptions::default()
        },
    )
    .unwrap();
    client
        .connect(&MemoryTransportClientConnectOptions::new(
            feed.pair.memory.clone(),
        ))
        .await
        .unwrap();
    let reports: Told = Arc::default();
    let reporting = Arc::clone(&reports);
    client.router().on_error(Arc::new(move |error| {
        reporting.lock().unwrap().push(error.to_string());
    }));
    let who = client
        .services()
        .get_request(&whoami(), RequestDependencies::new(TextCodec, TextCodec))
        .unwrap();
    let ask = || who.call(String::new(), &RequestOptions::default()).unwrap();

    let first = crate::testing::spawn(ask());
    if let Some(gate) = &gate {
        settled(&feed).await;
        crate::testing::patience(Duration::from_secs(1), gate.entered.notified())
            .await
            .unwrap();
        feed.pair.clock.advance(answer_delay).await;
        gate.release.notify_one();
    }
    assert_eq!(
        crate::testing::patience(Duration::from_secs(1), first)
            .await
            .unwrap()
            .unwrap()
            .unwrap(),
        "ada"
    );
    assert!(
        reports
            .lock()
            .unwrap()
            .first()
            .unwrap()
            .contains(REFUSED_RENEWAL)
    );
    assert_eq!(reports.lock().unwrap().len(), 1);
    feed.pair
        .clock
        .advance(Duration::from_millis(599_999).saturating_sub(answer_delay.saturating_mul(2)))
        .await;
    assert_eq!(
        crate::testing::patience(Duration::from_secs(1), ask())
            .await
            .unwrap()
            .unwrap(),
        "ada"
    );
    assert_eq!(asks.load(Ordering::Relaxed), 1);
    assert_eq!(*checked.lock().unwrap(), ["ada.600"]);
    feed.pair.clock.advance(Duration::from_millis(2)).await;
    if let Some(gate) = &gate {
        assert_eq!(
            feed.pair.server.gauges().await.unwrap().router.counts["authenticatedSessions"],
            1
        );
        gate.release.notify_one();
    }
    assert_eq!(
        crate::testing::patience(Duration::from_secs(1), ask())
            .await
            .unwrap()
            .unwrap(),
        "ada"
    );
    assert_eq!(asks.load(Ordering::Relaxed), 2);
    assert_eq!(*checked.lock().unwrap(), ["ada.600", "ada.1200"]);
    assert!(transport.is_open());
    client.dispose().await.unwrap();
}

// debugging 9.6
#[tokio::test]
async fn counts_a_call_that_waited_by_how_its_wait_ended_debugging_9_6() {
    for (token, status) in [
        ("throws", "error"),
        ("refused", "SESSION_REQUIRED"),
        ("fault-secret-opaque", "PROCEDURE_FAILED"),
        ("waits", "timeout"),
    ] {
        let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).unwrap();
        let release = Arc::new(Notify::new());
        let releasing = Arc::clone(&release);
        let feed = fed_with_options(
            AccessTokenProvider::new(move |_| {
                let releasing = Arc::clone(&releasing);

                async move {
                    if token == "throws" {
                        return Err("the issuer did not answer".into());
                    }
                    if token == "waits" {
                        releasing.notified().await;
                        return Ok("ada".to_owned());
                    }

                    Ok(token.to_owned())
                }
            }),
            false,
            &FeedOptions {
                registry: Some(registry.clone()),
                ..FeedOptions::default()
            },
        )
        .await;
        let request = feed
            .pair
            .client
            .services()
            .get_request(&whoami(), RequestDependencies::new(TextCodec, TextCodec))
            .unwrap();
        let call = crate::testing::spawn(
            request
                .call(
                    String::new(),
                    &RequestOptions {
                        timeout: Some(Duration::from_secs(20)),
                        ..RequestOptions::default()
                    },
                )
                .unwrap(),
        );
        settled(&feed).await;
        if token == "waits" {
            feed.pair.clock.advance(Duration::from_secs(10)).await;
            settled(&feed).await;
        }

        assert!(call.is_finished());
        call.await.unwrap().expect_err("the call is refused");
        let labels =
            format!("rpc_method=\"1/whoami\",error_type=\"{status}\",rpc_status_code=\"{status}\"");
        let exposition = registry.exposition().text;
        assert!(exposition.contains(&format!("bead_client_call_handled_total{{{labels}}} 1\n")));
        assert!(exposition.contains(&format!(
            "rpc_client_call_duration_seconds_count{{rpc_system_name=\"bead\",{labels}}} 1\n"
        )));
        assert!(feed.pair.transport.is_open());
        release.notify_one();
        settled(&feed).await;
    }
}

// spec 13.14.6
#[tokio::test]
async fn asks_one_at_a_time_outside_its_applications_call() {
    use core::sync::atomic::AtomicBool;

    let calling = Arc::new(AtomicBool::new(false));
    let inside = Arc::clone(&calling);
    let first_settled = Arc::new(AtomicBool::new(false));
    let settling = Arc::clone(&first_settled);
    let calls = Arc::new(AtomicUsize::new(0));
    let asking = Arc::clone(&calls);
    let released = Arc::new(Notify::new());
    let releasing = Arc::clone(&released);
    let feed = fed(
        AccessTokenProvider::new(move |_| {
            assert!(!inside.load(Ordering::Relaxed));
            let first = asking.fetch_add(1, Ordering::Relaxed) == 0;
            let releasing = Arc::clone(&releasing);
            let settling = Arc::clone(&settling);

            async move {
                if first {
                    releasing.notified().await;
                    settling.store(true, Ordering::Relaxed);
                } else {
                    assert!(settling.load(Ordering::Relaxed));
                }

                Ok("ada".to_owned())
            }
        }),
        false,
    )
    .await;
    let options = ResolvedRequestOptions::new(Duration::from_secs(5));

    calling.store(true, Ordering::Relaxed);
    let first = sent_request(&feed, &options);
    calling.store(false, Ordering::Relaxed);
    let first = crate::testing::spawn(first);
    settled(&feed).await;
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    reconnect(&feed).await;
    assert!(matches!(
        first.await.unwrap(),
        Err(CallError::Disconnected(_))
    ));

    let next = crate::testing::spawn(sent_request(&feed, &options));
    settled(&feed).await;
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    released.notify_one();
    settled(&feed).await;

    assert!(next.is_finished());
    assert_eq!(
        next.await.unwrap().unwrap().payload,
        Bytes::from_static(b"ada")
    );
    assert_eq!(calls.load(Ordering::Relaxed), 2);
}

// spec 13.14.7
#[tokio::test]
async fn leaves_its_connection_anonymous_when_its_function_gives_none_and_asks_again_on_the_next_connection()
 {
    let asks = Arc::new(AtomicUsize::new(0));
    let feed = fed(counted_provider(&asks, None), false).await;

    assert_eq!(ask(&feed).await, "nobody");
    feed.pair.clock.advance(Duration::from_secs(64)).await;
    assert_eq!(ask(&feed).await, "nobody");
    assert_eq!(asks.load(Ordering::Relaxed), 1);
    reconnect(&feed).await;
    assert_eq!(ask(&feed).await, "nobody");
    assert_eq!(asks.load(Ordering::Relaxed), 2);
}

#[derive(Default)]
struct AuthenticationCloses(Mutex<Vec<bool>>);

impl crate::transport::ClientListener for AuthenticationCloses {
    fn on_close(&self, was_clean: bool, _is_quick: bool) {
        self.0.lock().unwrap().push(was_clean);
    }
}

// spec 13.14.8
#[tokio::test]
async fn lets_its_connection_go_as_lost_for_anothers_token_and_for_a_function_that_gives_none_any_more()
 {
    for substitute in [Some("grace"), None] {
        let token = Arc::new(Mutex::new(Some("ada")));
        let given = Arc::clone(&token);
        let feed = fed(
            AccessTokenProvider::new(move |_| {
                let given = *given.lock().unwrap();

                async move { Ok(given.map(str::to_owned)) }
            }),
            false,
        )
        .await;

        let closed = Arc::new(AuthenticationCloses::default());
        feed.pair
            .transport
            .listen(Arc::<AuthenticationCloses>::clone(&closed));
        let sent = watch_service_requests(&feed);
        assert_eq!(ask(&feed).await, "ada");
        *token.lock().unwrap() = substitute;
        feed.pair.server.router().end_session(ada()).await;
        assert_eq!(ask(&feed).await, "32");
        ask(&feed).await;
        settled(&feed).await;
        assert!(!feed.pair.transport.is_open());
        feed.pair.clock.advance(Duration::from_secs(4)).await;
        settled(&feed).await;
        assert_eq!(*closed.0.lock().unwrap(), [false]);
        assert_eq!(sent.load(Ordering::Relaxed), 2);

        reconnect(&feed).await;
        assert_eq!(ask(&feed).await, substitute.unwrap_or("nobody"));
    }
}

// spec 13.14.9
#[tokio::test]
async fn asks_for_no_token_over_a_transport_that_leaves_the_machine_in_the_clear() {
    let clock = SteppingClock::new(new_year());
    let timing: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let transport = ScriptedClient::new(timing);
    transport.secure(false);
    let connected: Arc<dyn RouterClientTransport> = Arc::<ScriptedClient>::clone(&transport);
    let asks = Arc::new(AtomicUsize::new(0));
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).unwrap();
    let options = RouterClientOptions {
        metrics_registry: Some(registry.clone()),
        access_token: Some(counted_provider(&asks, Some("ada"))),
        ..RouterClientOptions::default()
    };
    let client = RouterClient::new(connected, &options).unwrap();

    let request = client
        .request(
            Bytes::new(),
            RouterRequest {
                series: client.declare_requester(&whoami()).unwrap(),
                ..RouterRequest::new(
                    whoami(),
                    &ResolvedRequestOptions::new(Duration::from_secs(5)),
                )
            },
        )
        .unwrap();
    let result = crate::testing::spawn(request);
    clock.settle().await;
    assert!(
        matches!(result.await.unwrap(), Err(CallError::Failure(failure)) if failure.code() == ProtocolCode::DESTINATION_UNREACHABLE.get())
    );
    clock.advance(Duration::from_secs(14)).await;
    assert_eq!(asks.load(Ordering::Relaxed), 0);
    let none: [crate::router::types::TransportMessage; 0] = [];
    assert_eq!(transport.sent(), none);
    assert!(registry.exposition().text.lines().any(|line| {
        line.starts_with("bead_client_call_handled_total{")
            && line.ends_with("error_type=\"DESTINATION_UNREACHABLE\",rpc_status_code=\"DESTINATION_UNREACHABLE\"} 1")
    }));
}

// spec 13.13.4
#[tokio::test]
async fn fails_an_authentication_answered_what_is_no_time_left() {
    use crate::envelope::{Envelope, ResultHeader};
    use crate::testing::vectors;

    for vector in vectors::of::<serde_json::Value>("authenticationAnswers").unwrap() {
        if vector.get("refused").is_none() {
            continue;
        }

        let payload: Vec<_> = vector["bytes"]
            .as_str()
            .unwrap()
            .split_ascii_whitespace()
            .map(|byte| u8::from_str_radix(byte, 16).unwrap())
            .collect();
        let clock = SteppingClock::new(new_year());
        let timing: SharedClock = Arc::<SteppingClock>::clone(&clock);
        let transport = ScriptedClient::new(timing);
        let client = RouterClient::new(
            Arc::<ScriptedClient>::clone(&transport),
            &RouterClientOptions {
                access_token: Some(kept("ada")),
                ..RouterClientOptions::default()
            },
        )
        .unwrap();
        let waiting = client
            .request(
                Bytes::new(),
                RouterRequest::new(
                    whoami(),
                    &ResolvedRequestOptions::new(Duration::from_secs(5)),
                ),
            )
            .expect("the application call");
        clock.settle().await;
        let sent = transport.envelopes();
        let [Envelope::Request { header, .. }] = sent.as_slice() else {
            panic!("one authentication request");
        };

        assert_eq!((header.service_id, header.procedure_id), (0, 1));
        transport.deliver(&Envelope::Result {
            header: ResultHeader {
                call_id: header.call_id,
                total: None,
                credential: None,
            },
            payload: payload.into(),
        });
        clock.settle().await;
        let refused = waiting.await.expect_err("invalid authentication answer");
        assert!(matches!(refused, CallError::Refused(reason)
            if reason.to_string() == "an authentication was answered what is no time left"));
        assert_eq!(transport.sent().len(), 1, "{}", vector["name"]);
    }
}

struct ScriptedAuthentication {
    clock: Arc<SteppingClock>,
    transport: Arc<ScriptedClient>,
    client: RouterClient,
    asks: Arc<AtomicUsize>,
    read: usize,
}

impl ScriptedAuthentication {
    fn new() -> Self {
        let clock = SteppingClock::new(new_year());
        let transport = ScriptedClient::new(Arc::<SteppingClock>::clone(&clock));
        let asks = Arc::new(AtomicUsize::new(0));
        let asking = Arc::clone(&asks);
        let client = RouterClient::new(
            Arc::<ScriptedClient>::clone(&transport),
            &RouterClientOptions {
                access_token: Some(AccessTokenProvider::new(move |_| {
                    let index = asking.fetch_add(1, Ordering::Relaxed);

                    async move { Ok(format!("person-{index}")) }
                })),
                ..RouterClientOptions::default()
            },
        )
        .unwrap();

        Self {
            clock,
            transport,
            client,
            asks,
            read: 0,
        }
    }

    fn request(&self, credential: Option<RequestCredential>) -> crate::router::server::Call {
        let mut options = ResolvedRequestOptions::new(Duration::from_secs(20));
        options.credential = credential;
        self.client
            .request(Bytes::new(), RouterRequest::new(whoami(), &options))
            .unwrap()
    }

    async fn next(&mut self) -> crate::envelope::RequestHeader {
        self.clock.settle().await;
        let sent = self.transport.envelopes();
        let crate::envelope::Envelope::Request { header, .. } = &sent[self.read] else {
            panic!("a request");
        };
        self.read = self.read.saturating_add(1);

        header.clone()
    }

    async fn authenticate_with(&mut self, (credential, left): (crate::envelope::Credential, u32)) {
        use crate::envelope::{Envelope, ResultHeader};

        let header = self.next().await;
        assert_eq!((header.service_id, header.procedure_id), (0, 1));
        self.transport.deliver(&Envelope::Result {
            header: ResultHeader {
                call_id: header.call_id,
                total: None,
                credential: Some(credential),
            },
            payload: Bytes::copy_from_slice(&left.to_be_bytes()),
        });
    }

    async fn answered(
        call: crate::router::server::Call,
    ) -> Result<crate::router::types::RouterResult, CallError> {
        crate::testing::patience(Duration::from_secs(1), call)
            .await
            .expect("answered")
    }
}

// spec 13.3
#[tokio::test]
async fn takes_its_session_again_from_an_authentication_answered_after_an_older_none() {
    use crate::envelope::Credential;

    let mut scripted = ScriptedAuthentication::new();
    let older = scripted.request(Some(RequestCredential::None));
    let earlier = scripted.next().await;
    let first = scripted.request(None);
    let session = Credential::Opaque(super::token());
    scripted.authenticate_with((session.clone(), 60_000)).await;
    let first_call = scripted.next().await;
    assert_eq!(first_call.credential, Some(session.clone()));
    scripted
        .transport
        .deliver(&super::result_of(first_call.call_id, None));
    ScriptedAuthentication::answered(first).await.unwrap();
    scripted
        .transport
        .deliver(&super::result_of(earlier.call_id, Some(Credential::None)));
    ScriptedAuthentication::answered(older).await.unwrap();

    let renewed = scripted.request(None);
    scripted.authenticate_with((session.clone(), 60_000)).await;
    let mut calls = core::iter::once(renewed);
    for _ in 0..3 {
        let call = calls.next().unwrap_or_else(|| scripted.request(None));
        let header = scripted.next().await;
        assert_eq!(header.credential, Some(session.clone()));
        scripted
            .transport
            .deliver(&super::result_of(header.call_id, None));
        ScriptedAuthentication::answered(call).await.unwrap();
    }
    assert_eq!(scripted.asks.load(Ordering::Relaxed), 2);
}

// spec 13.14.4
#[tokio::test]
async fn ends_its_session_at_the_refusal_of_a_call_that_presented_it_and_at_none_of_an_older_one() {
    use crate::credentials::session_token::SessionToken;
    use crate::envelope::Credential;

    let mut scripted = ScriptedAuthentication::new();
    let old = scripted.request(None);
    let session = Credential::Opaque(super::token());
    let renewed = Credential::Opaque(SessionToken::new([2; 16]).unwrap());
    scripted.authenticate_with((session.clone(), 10_000)).await;
    let earlier = scripted.next().await;
    assert_eq!(earlier.credential, Some(session));
    scripted.clock.advance(Duration::from_secs(5)).await;
    scripted.authenticate_with((renewed.clone(), 60_000)).await;
    scripted.transport.deliver(&super::failure_of(
        earlier.call_id,
        (ProtocolCode::SESSION_REQUIRED, None),
    ));
    assert!(
        matches!(ScriptedAuthentication::answered(old).await, Err(CallError::Failure(failure))
        if failure.code() == ProtocolCode::SESSION_REQUIRED.get())
    );

    let next = scripted.request(None);
    let header = scripted.next().await;
    assert_eq!(header.credential, Some(renewed.clone()));
    scripted
        .transport
        .deliver(&super::result_of(header.call_id, None));
    ScriptedAuthentication::answered(next).await.unwrap();
    scripted.clock.advance(Duration::from_secs(14)).await;
    assert_eq!(scripted.asks.load(Ordering::Relaxed), 2);

    let current = scripted.request(None);
    let current_header = scripted.next().await;
    assert_eq!(current_header.credential, Some(renewed.clone()));
    scripted.transport.deliver(&super::failure_of(
        current_header.call_id,
        (ProtocolCode::SESSION_REQUIRED, None),
    ));
    assert!(
        matches!(ScriptedAuthentication::answered(current).await, Err(CallError::Failure(failure))
        if failure.code() == ProtocolCode::SESSION_REQUIRED.get())
    );
    let resumed = scripted.request(None);
    scripted.authenticate_with((renewed.clone(), 60_000)).await;
    let resumed_header = scripted.next().await;
    assert_eq!(resumed_header.credential, Some(renewed));
    scripted
        .transport
        .deliver(&super::result_of(resumed_header.call_id, None));
    ScriptedAuthentication::answered(resumed).await.unwrap();
    assert_eq!(scripted.asks.load(Ordering::Relaxed), 3);
}

#[tokio::test]
async fn refuses_an_access_tokens_function_beside_a_default_credential() {
    let clock = SteppingClock::new(new_year());
    let timing: SharedClock = clock;
    let transport = ScriptedClient::new(timing);
    let options = RouterClientOptions {
        access_token: Some(kept("ada")),
        credential: Some(RequestCredential::Jwt("a.b.c".to_owned())),
        ..RouterClientOptions::default()
    };

    let refused = RouterClient::new(transport, &options).err().unwrap();
    assert_eq!(
        refused.to_string(),
        "a client is given an access_token or a default credential, never both"
    );
}
