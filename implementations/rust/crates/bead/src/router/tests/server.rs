//! The server's router against bytes a test writes as its clients would: its notifications, what it
//! counts at its gates that no conversation reaches, its registry's refusals, and the relay's leg A.

use core::time::Duration;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use super::{answered, locked, options_of, request_header_of};
use crate::credentials::admissions::BeforeRequest;
use crate::debug::DebugDirection;
use crate::debug::metrics::{MetricsRegistry, MetricsRegistryOptions};
use crate::envelope::constants::{EnvelopeKind, ProcedureKind, ProtocolCode};
use crate::envelope::payloads::{CodecRefusal, PayloadCodec, TextCodec};
use crate::envelope::{Envelope, RequestHeader};
use crate::failures::errors::CallError;
use crate::router::relay::{DestinationOptions, RelayOptions};
use crate::router::server::{RouterServer, RouterServerOptions};
use crate::router::types::{
    ConnectionHandle, RequestCredential, ResolvedRequestOptions, RouterActivity, RouterError,
    RouterLimitsOptions,
};
use crate::runtime::clock::SharedClock;
use crate::service::identity::Procedure;
use crate::service::manager::{
    DebugEvent, NotifyOptions, RequestDependencies, RequestResolverDependencies, Response,
    ServiceManager, ServiceManagerOptions, ServiceRouter, TracedError,
};
use crate::testing::SteppingClock;
use crate::testing::pair::{Pair, PairOptions, echo};
use crate::testing::scripted::{ScriptedServer, Sending, handle_of};
use crate::{NotificationResolverDependencies, RouterRequest};

pub(super) fn first() -> ConnectionHandle {
    handle_of(1)
}

pub(super) fn second() -> ConnectionHandle {
    handle_of(2)
}

// the notifying procedure the tests subscribe to: procedure 5 of service 2
pub(super) fn news() -> Procedure {
    Procedure {
        procedure_id: 5,
        procedure_name: "news".to_owned(),
        procedure_kind: Some(ProcedureKind::Notifies),
        ..echo()
    }
}

// a value no codec of text writes: a Rust string holds no surrogate alone, which the other sides'
// text codecs refuse, so this codec refuses every value it is given
#[derive(Debug)]
struct Unwritable;

impl PayloadCodec for Unwritable {
    type Value = String;

    fn decode(&self, bytes: &Bytes) -> Result<String, CodecRefusal> {
        TextCodec.decode(bytes)
    }

    fn encode(&self, _value: &String) -> Result<Bytes, CodecRefusal> {
        Err(CodecRefusal::new("a text value holds a surrogate alone"))
    }

    fn encoding(&self) -> &'static str {
        "text"
    }
}

pub(super) fn name_of(connection_handle: Option<&ConnectionHandle>) -> String {
    match connection_handle {
        Some(handle) if *handle == first() => "first".to_owned(),
        Some(handle) if *handle == second() => "second".to_owned(),
        Some(handle) => handle.to_string(),
        None => "no connection".to_owned(),
    }
}

pub(super) fn text_of(payload: &Bytes) -> String {
    String::from_utf8_lossy(payload).into_owned()
}

// what a server's router reported, each with its connection
type Reports = Arc<Mutex<Vec<(RouterError, Option<ConnectionHandle>)>>>;

pub(super) fn header_of((call_id, procedure): (u32, &Procedure)) -> RequestHeader {
    RequestHeader {
        service_id: procedure.service_id,
        procedure_id: procedure.procedure_id,
        ..request_header_of(call_id)
    }
}

pub(super) fn request_of((call_id, procedure, payload): (u32, &Procedure, &str)) -> Envelope {
    Envelope::Request {
        header: header_of((call_id, procedure)),
        payload: Bytes::copy_from_slice(payload.as_bytes()),
    }
}

pub(super) fn subscribing_of(call_id: u32) -> Envelope {
    Envelope::Request {
        header: RequestHeader {
            opens_subscription: true,
            ..header_of((call_id, &news()))
        },
        payload: Bytes::new(),
    }
}

/// A server's router over a scripted transport, a service manager over it, on a stepping clock:
/// what it reports, with its connection, and what it did, kept.
pub(super) struct Served {
    pub(super) clock: Arc<SteppingClock>,
    pub(super) transport: Arc<ScriptedServer>,
    pub(super) router: RouterServer,
    pub(super) services: ServiceManager,
    pub(super) reports: Reports,
    pub(super) activity: Arc<Mutex<Vec<String>>>,
}

impl Served {
    pub(super) fn new(options: &RouterServerOptions) -> Self {
        let clock = SteppingClock::new(super::january_first());
        let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);

        Self::on((shared, clock), options)
    }

    pub(super) fn on(
        (shared, clock): (SharedClock, Arc<SteppingClock>),
        options: &RouterServerOptions,
    ) -> Self {
        Self::over((ScriptedServer::new(shared), clock), options)
    }

    pub(super) fn over(
        (transport, clock): (Arc<ScriptedServer>, Arc<SteppingClock>),
        options: &RouterServerOptions,
    ) -> Self {
        let carried: Arc<dyn crate::transport::ServerTransport> =
            Arc::<ScriptedServer>::clone(&transport);
        let router = RouterServer::new(carried, options).expect("a router built");
        let services = ServiceManager::new(
            ServiceRouter::Server(router.clone()),
            &ServiceManagerOptions::default(),
        )
        .expect("a manager built");
        let reports: Reports = Arc::default();
        let activity: Arc<Mutex<Vec<String>>> = Arc::default();
        let (reporting, acting) = (Arc::clone(&reports), Arc::clone(&activity));

        router.on_error(Arc::new(
            move |error: &RouterError, handle: Option<&ConnectionHandle>| {
                locked(&reporting).push((error.clone(), handle.cloned()));
            },
        ));
        router.on_activity(Arc::new(
            move |what: RouterActivity, handle: &ConnectionHandle| {
                locked(&acting).push(format!("{what:?} {}", name_of(Some(handle))));
            },
        ));

        Self {
            clock,
            transport,
            router,
            services,
            reports,
            activity,
        }
    }

    pub(super) async fn settle(&self) {
        self.clock.settle().await;
    }

    // what it reported, each by its code or its message, and its connection's name
    pub(super) fn reported(&self) -> Vec<String> {
        locked(&self.reports)
            .iter()
            .map(|(error, handle)| {
                format!(
                    "{} {}",
                    super::codes_of(core::slice::from_ref(error)).join(""),
                    name_of(handle.as_ref())
                )
            })
            .collect()
    }

    // what it sent since the last time asked, each by its connection, its kind, its call id and
    // its payload or its failure's code
    pub(super) fn sent_since(&self) -> Vec<String> {
        self.transport
            .take()
            .iter()
            .map(|(handle, envelope)| {
                let name = name_of(Some(handle));
                let call_id = envelope.call_id();

                match envelope {
                    Envelope::Failure { failure, .. } => format!(
                        "{name} failure {call_id} {}",
                        ProtocolCode::new(failure.code)
                            .name()
                            .unwrap_or("application")
                    ),
                    Envelope::Result { payload, .. } => {
                        format!("{name} result {call_id} {}", text_of(payload))
                    }
                    Envelope::Notification { payload, .. } => {
                        format!("{name} notification {call_id} {}", text_of(payload))
                    }
                    Envelope::Request { payload, .. } => {
                        format!("{name} request {call_id} {}", text_of(payload))
                    }
                    Envelope::Chunk { .. } | Envelope::Credit { .. } | Envelope::Cancel { .. } => {
                        format!("{name} {:?} {call_id}", envelope.kind())
                    }
                }
            })
            .collect()
    }

    // news resolved by answering ok at once: what notifies its subscriptions
    pub(super) fn news(&self) -> crate::service::manager::Notifier<TextCodec> {
        self.services
            .get_notification_resolver(
                &news(),
                NotificationResolverDependencies::new(
                    RequestResolverDependencies::new(TextCodec, TextCodec),
                    TextCodec,
                ),
            )
            .expect("news resolved")
            .on(Arc::new(|_request, response: Response<TextCodec>| {
                response.answer("ok".to_owned())
            }))
            .expect("news registered")
    }
}

pub(super) fn registry() -> MetricsRegistry {
    MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry")
}

pub(super) fn counted_options(registry: &MetricsRegistry) -> RouterServerOptions {
    RouterServerOptions {
        metrics_registry: Some(registry.clone()),
        ..RouterServerOptions::default()
    }
}

// what a registry counted of a procedure of service 2, its method and system labels left out
pub(super) fn counted_of((registry, procedure): (&MetricsRegistry, &str)) -> Vec<String> {
    let labels = format!("rpc_method=\"2/{procedure}\"");

    super::metrics::counts_of(registry)
        .into_iter()
        .filter(|line| line.contains(&labels))
        .map(|line| {
            line.replace("rpc_system_name=\"bead\",", "")
                .replace(&format!("{labels},"), "")
                .replace(&labels, "")
        })
        .collect()
}

fn notifications_of(registry: &MetricsRegistry) -> Vec<String> {
    counted_of((registry, "news"))
        .into_iter()
        .filter(|line| line.starts_with("bead_notifications_"))
        .collect()
}

// spec 11.7.3
#[tokio::test]
async fn a_connection_that_closes_is_no_longer_notified_and_one_that_cannot_take_it_keeps_none_from_the_others()
 {
    let served = Served::new(&RouterServerOptions::default());

    served.transport.open(&first(), true);
    served.transport.open(&second(), true);

    let news = served.news();

    served.transport.deliver(&subscribing_of(1), &first());
    served.transport.deliver(&subscribing_of(1), &second());
    served.settle().await;
    served
        .transport
        .send_as((&first(), Sending::Rejected("full".to_owned())));
    served.sent_since();
    locked(&served.activity).clear();
    news.notify("flash".to_owned(), &NotifyOptions::default())
        .await;
    served.settle().await;

    assert_eq!(served.reported(), ["full first"], "the full one reported");
    assert_eq!(
        served.sent_since(),
        ["first notification 1 flash", "second notification 1 flash"],
        "each handed it"
    );
    assert_eq!(
        *locked(&served.activity),
        ["Notification second"],
        "the one taken told"
    );

    served.transport.close_connection(&first());
    news.notify("flash".to_owned(), &NotifyOptions::default())
        .await;
    served.settle().await;

    assert_eq!(
        served.sent_since(),
        ["second notification 1 flash"],
        "the closed one no longer"
    );
    assert_eq!(served.reported().len(), 1, "nothing more reported");
}

// debugging 9.2
#[tokio::test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test repeats its own string a bounded number of times"
)]
async fn counts_a_notification_it_cannot_hand_to_its_transport_as_failed_and_one_its_transport_refuses_once_it_has_it_as_sent()
 {
    let registry = registry();
    let served = Served::new(&RouterServerOptions {
        limits: Some(RouterLimitsOptions {
            maximum_payload_bytes: Some(64),
            ..RouterLimitsOptions::default()
        }),
        ..counted_options(&registry)
    });

    served.transport.open(&first(), true);

    let news = served.news();

    served.transport.deliver(&subscribing_of(1), &first());
    served.settle().await;

    // whole; past the payload a router's envelope carries; refused by its transport once handed
    news.notify("small".to_owned(), &NotifyOptions::default())
        .await;
    news.notify("x".repeat(100), &NotifyOptions::default())
        .await;
    served
        .transport
        .send_as((&first(), Sending::Rejected("refused".to_owned())));
    news.notify("late".to_owned(), &NotifyOptions::default())
        .await;
    served.settle().await;

    assert_eq!(
        served.reported(),
        ["PAYLOAD_TOO_LARGE first", "refused first"],
        "each reported with its connection"
    );
    assert_eq!(
        notifications_of(&registry),
        [
            "bead_notifications_sent_total{} 2",
            "bead_notifications_sent_total{error_type=\"error\"} 1",
        ],
        "two sent, one failed"
    );
}

// a platform's shape: a codec that refuses every value stands for a text that holds a surrogate
// alone, which no Rust string holds
// spec 17.2.6
#[tokio::test]
async fn counts_a_notification_whose_value_does_not_write_as_failed_for_each_subscription_it_was_for_sends_it_to_none_reports_why_once_and_fails_no_caller()
 {
    let registry = registry();
    let served = Served::new(&counted_options(&registry));
    let told: Arc<Mutex<Vec<(bool, DebugDirection)>>> = Arc::default();
    let hearing = Arc::clone(&told);

    served.transport.open(&first(), true);
    served.transport.open(&second(), true);

    let news = served
        .services
        .get_notification_resolver(
            &news(),
            NotificationResolverDependencies::new(
                RequestResolverDependencies::new(TextCodec, TextCodec),
                Unwritable,
            ),
        )
        .expect("news resolved")
        .on(Arc::new(|_request, response: Response<TextCodec>| {
            Box::pin(async move {
                response
                    .register_notification()
                    .await
                    .map_err(crate::failures::errors::ResolverError::other)?;
                response.answer("ok".to_owned()).await
            })
        }))
        .expect("news registered");

    served.transport.deliver(&subscribing_of(1), &first());
    served.transport.deliver(&subscribing_of(1), &second());
    served.settle().await;
    served.sent_since();
    served.services.on_debug(Arc::new(
        move |error: Option<&TracedError>, event: &DebugEvent| {
            locked(&hearing).push((error.is_some(), event.direction));
        },
    ));

    // sent to none, settled all the same
    news.notify("a\u{fffd}b".to_owned(), &NotifyOptions::default())
        .await;
    served.settle().await;

    assert_eq!(served.sent_since(), Vec::<String>::new(), "sent to none");
    assert_eq!(
        served.reported(),
        ["a text value holds a surrogate alone no connection"],
        "reported once, with no connection"
    );
    assert_eq!(
        notifications_of(&registry),
        ["bead_notifications_sent_total{error_type=\"error\"} 2"],
        "failed for each subscription"
    );

    // told as a notification sent, then as its failure to go at that start (spec/debugging.md 4.2)
    assert_eq!(
        *locked(&told),
        [(false, DebugDirection::Tx), (true, DebugDirection::Tx)],
        "its steps"
    );
}

// debugging 9.4.6
#[tokio::test]
async fn counts_a_call_whose_admission_fails_procedure_failed_and_one_whose_subscription_its_connection_cannot_carry_back_subscription_unsupported()
 {
    let registry = registry();
    let served = Served::new(&counted_options(&registry));

    served.transport.open(&first(), true);
    served.transport.open(&second(), false);
    served.news();
    served
        .services
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies {
                before_request: Some(BeforeRequest::new(
                    |_request| panic!("this admission fails, on purpose"),
                    None,
                )),
                ..RequestResolverDependencies::new(TextCodec, TextCodec)
            },
        )
        .expect("echo resolved")
        .on(Arc::new(|_request, response: Response<TextCodec>| {
            response.answer("never".to_owned())
        }))
        .expect("echo registered");

    served
        .transport
        .deliver(&request_of((1, &echo(), "")), &first());
    served.transport.deliver(&subscribing_of(1), &second());
    served.settle().await;

    assert_eq!(
        served.sent_since(),
        [
            "first failure 1 PROCEDURE_FAILED",
            "second failure 1 SUBSCRIPTION_UNSUPPORTED"
        ],
        "each refused"
    );
    assert_eq!(
        served.reported(),
        ["an admission panicked: this admission fails, on purpose first"],
        "the admission's panic reported"
    );
    assert!(
        counted_of((&registry, "echo")).contains(
            &"bead_server_call_handled_total{error_type=\"PROCEDURE_FAILED\",rpc_status_code=\"PROCEDURE_FAILED\"} 1"
                .to_owned()
        ),
        "echo counted: {:?}",
        counted_of((&registry, "echo"))
    );
    assert!(
        counted_of((&registry, "news")).contains(
            &"bead_server_call_handled_total{rpc_status_code=\"SUBSCRIPTION_UNSUPPORTED\"} 1"
                .to_owned()
        ),
        "news counted: {:?}",
        counted_of((&registry, "news"))
    );

    // a subscription refused in its own answer is its call's failure: none dropped
    assert!(
        !counted_of((&registry, "news"))
            .iter()
            .any(|line| line.starts_with("bead_server_subscriptions_dropped_total")),
        "none dropped"
    );
}

// a codec of text that panics as it reads, as an application's might: its throw other than its
// refusal, the one a CodecRefusal leaves it
#[derive(Debug)]
struct Unreadable;

impl PayloadCodec for Unreadable {
    type Value = String;

    fn decode(&self, _bytes: &Bytes) -> Result<String, CodecRefusal> {
        panic!("this codec breaks as it reads, on purpose")
    }

    fn encode(&self, value: &String) -> Result<Bytes, CodecRefusal> {
        TextCodec.encode(value)
    }

    fn encoding(&self) -> &'static str {
        "text"
    }
}

// echo served on the first connection through `dependencies`, a request delivered to it: what it
// sent, what it reported and what the registry counted of it
async fn counted_through<Req: PayloadCodec<Value = String>>(
    dependencies: RequestResolverDependencies<Req, TextCodec>,
) -> (Vec<String>, Vec<String>, Vec<String>) {
    let registry = registry();
    let served = Served::new(&counted_options(&registry));
    let reached = Arc::new(Mutex::new(Vec::new()));
    let reaching = Arc::clone(&reached);

    served.transport.open(&first(), true);
    served
        .services
        .get_request_resolver(&echo(), dependencies)
        .expect("echo resolved")
        .on(Arc::new(move |request, response: Response<TextCodec>| {
            locked(&reaching).push(request.payload.clone());

            response.answer(request.payload)
        }))
        .expect("echo registered");
    served
        .transport
        .deliver(&request_of((1, &echo(), "x")), &first());
    served.settle().await;

    assert!(locked(&reached).is_empty(), "never reaching the callback");

    (
        served.sent_since(),
        served.reported(),
        counted_of((&registry, "echo")),
    )
}

// a request's call counted once, a failure under PROCEDURE_FAILED, never as its codec's refusal
// nor as an error
fn assert_counted_procedure_failed(counted: &[String]) {
    assert_eq!(
        counted,
        [
            "bead_server_call_handled_total{error_type=\"PROCEDURE_FAILED\",rpc_status_code=\"PROCEDURE_FAILED\"} 1",
            "bead_server_call_started_total{} 1",
            "rpc_server_call_duration_seconds_count{error_type=\"PROCEDURE_FAILED\",rpc_status_code=\"PROCEDURE_FAILED\"} 1",
        ],
        "one immediate failure, never PAYLOAD_UNDECODABLE or an error"
    );
}

// debugging 9.4.14, spec 9.0, 17.2: the twin of "counts a request whose codec throws other than
// its refusal as failure PROCEDURE_FAILED", a codec's panic its throw
#[tokio::test]
async fn counts_a_request_whose_codec_throws_other_than_its_refusal_as_failure_procedure_failed() {
    let (sent, reported, counted) =
        counted_through(RequestResolverDependencies::new(Unreadable, TextCodec)).await;

    assert_eq!(
        sent,
        ["first failure 1 PROCEDURE_FAILED"],
        "answered PROCEDURE_FAILED"
    );
    assert_eq!(
        reported,
        ["a codec panicked: this codec breaks as it reads, on purpose first"],
        "its panic reported once, with its connection"
    );
    assert_counted_procedure_failed(&counted);
}

// debugging 9.4.14, spec 18.2
#[tokio::test]
async fn counts_a_request_whose_rule_fails_to_judge_as_failure_procedure_failed() {
    let (sent, reported, counted) = counted_through(RequestResolverDependencies {
        validate: Some(Arc::new(|_value: &String, _options| {
            Err("this rule fails to judge, on purpose".into())
        })),
        ..RequestResolverDependencies::new(TextCodec, TextCodec)
    })
    .await;

    assert_eq!(
        sent,
        ["first failure 1 PROCEDURE_FAILED"],
        "answered PROCEDURE_FAILED"
    );
    assert_eq!(
        reported,
        ["this rule fails to judge, on purpose first"],
        "its failure reported once, in its own words, with its connection"
    );
    assert_counted_procedure_failed(&counted);
}

// debugging 9.4.14, spec 18.2, decision 0044: a rule's panic is its throw, named as a rule's
#[tokio::test]
async fn counts_a_request_whose_rule_panics_as_failure_procedure_failed_reported_as_a_rule_s_panic()
{
    let (sent, reported, counted) = counted_through(RequestResolverDependencies {
        validate: Some(Arc::new(|_value: &String, _options| {
            panic!("this rule panics as it judges, on purpose")
        })),
        ..RequestResolverDependencies::new(TextCodec, TextCodec)
    })
    .await;

    assert_eq!(
        sent,
        ["first failure 1 PROCEDURE_FAILED"],
        "answered PROCEDURE_FAILED"
    );
    assert_eq!(
        reported,
        ["a rule panicked: this rule panics as it judges, on purpose first"],
        "its panic reported once, with its connection"
    );
    assert_counted_procedure_failed(&counted);
}

// debugging 9.7: whatever it presents, which its transport carries nowhere
#[tokio::test]
async fn counts_a_command_to_a_connection_not_open_as_started_and_closed_in_the_turn_it_started() {
    for credential in [
        RequestCredential::None,
        RequestCredential::Opaque,
        RequestCredential::Jwt("a.b.c".to_owned()),
        RequestCredential::Elsewhere("ada:61000".to_owned()),
    ] {
        count_a_command_to_a_connection_not_open(credential).await;
    }
}

async fn count_a_command_to_a_connection_not_open(credential: RequestCredential) {
    let registry = registry();
    let served = Served::new(&counted_options(&registry));
    let command = Procedure {
        procedure_kind: Some(ProcedureKind::Command),
        ..echo()
    };
    let series = served
        .router
        .declare_requester(&command)
        .expect("echo declared");
    let mut options = options_of(Duration::from_secs(1));

    options.connection_handle = Some(second());
    options.credential = Some(credential);

    let call = served
        .router
        .request(
            Bytes::from_static(b"x"),
            RouterRequest {
                procedure: command,
                options,
                series,
                refusal: None,
                subscribes: None,
                on_call_id: None,
                on_sent: None,
            },
        )
        .expect("a command");

    assert!(
        matches!(answered(call).await, Err(CallError::Disconnected(_))),
        "its connection not open"
    );
    assert_eq!(
        counted_of((&registry, "echo")),
        [
            "bead_client_call_handled_total{error_type=\"closed\",rpc_status_code=\"closed\"} 1",
            "bead_client_call_started_total{} 1",
            "rpc_client_call_duration_seconds_count{error_type=\"closed\",rpc_status_code=\"closed\"} 1",
        ],
        "started and closed at once"
    );
}

// spec 9.1; debugging 9.6: what comes first ends the command, though the dispose lets go of it in a
// later turn
#[tokio::test]
async fn counts_a_command_whose_signal_ends_after_the_dispose_as_closed_failed_as_disposed_and_one_whose_signal_ended_before_it_as_cancelled()
 {
    let command = Procedure {
        procedure_kind: Some(ProcedureKind::Command),
        ..echo()
    };

    for (is_signal_first, outcome) in [(true, "cancelled"), (false, "closed")] {
        let registry = registry();
        let served = Served::new(&counted_options(&registry));
        let ending = CancellationToken::new();
        let mut options = options_of(Duration::from_secs(1));

        options.connection_handle = Some(first());
        options.signal = Some(ending.clone());
        served.transport.open(&first(), true);
        served.settle().await;
        drop(served.sent_since());

        let mut request = RouterRequest::new(command.clone(), &options);

        request.series = served
            .router
            .declare_requester(&command)
            .expect("echo declared");

        let waiting = served
            .router
            .request(Bytes::from_static(b"x"), request)
            .expect("a command");

        served.settle().await;

        if is_signal_first {
            ending.cancel();
        }

        let disposed = served.router.dispose();

        ending.cancel();
        disposed.await.expect("disposed");

        let ended = answered(waiting).await.expect_err("ended");

        assert!(
            if is_signal_first {
                matches!(ended, CallError::Cancelled(_))
            } else {
                matches!(
                    &ended,
                    CallError::Disconnected(reason)
                        if reason == "the router was disposed before the answer"
                )
            },
            "signal first {is_signal_first}: {ended:?}"
        );
        assert_eq!(
            counted_of((&registry, "echo")),
            [
                format!(
                    "bead_client_call_handled_total{{error_type=\"{outcome}\",rpc_status_code=\"{outcome}\"}} 1"
                ),
                "bead_client_call_started_total{} 1".to_owned(),
                format!(
                    "rpc_client_call_duration_seconds_count{{error_type=\"{outcome}\",rpc_status_code=\"{outcome}\"}} 1"
                ),
            ],
            "signal first {is_signal_first}"
        );

        let kinds: Vec<EnvelopeKind> = served
            .transport
            .take()
            .iter()
            .map(|(_, envelope)| envelope.kind())
            .collect();

        // its peer told, as of any call cancelled (spec 10.1)
        if is_signal_first {
            assert_eq!(kinds, [EnvelopeKind::Request, EnvelopeKind::Cancel]);
        } else {
            assert_eq!(kinds, [EnvelopeKind::Request]);
        }
    }
}

fn options_ending(ending: &CancellationToken) -> ResolvedRequestOptions {
    let mut options = options_of(Duration::from_secs(1));

    options.connection_handle = Some(first());
    options.signal = Some(ending.clone());

    options
}

// a command to the first connection, counted into its requester's series
fn commanded(
    served: &Served,
    options: &ResolvedRequestOptions,
) -> Result<crate::router::server::Call, crate::failures::errors::ProgrammerError> {
    let command = Procedure {
        procedure_kind: Some(ProcedureKind::Command),
        ..echo()
    };
    let mut request = RouterRequest::new(command.clone(), options);

    request.series = served
        .router
        .declare_requester(&command)
        .expect("echo declared");
    served.router.request(Bytes::from_static(b"x"), request)
}

// spec 9.1; debugging 9.3
#[tokio::test]
async fn a_call_whose_signal_ends_after_its_router_s_dispose_and_before_its_turn_fails_as_disposed_and_one_whose_signal_ended_before_that_dispose_as_cancelled()
 {
    for is_signal_first in [true, false] {
        let registry = registry();
        let served = Served::new(&counted_options(&registry));
        let ending = CancellationToken::new();

        served.transport.open(&first(), true);
        served.settle().await;
        drop(served.sent_since());

        let waiting = commanded(&served, &options_ending(&ending)).expect("a command");

        if is_signal_first {
            ending.cancel();
        }

        let disposed = served.router.dispose();

        ending.cancel();
        disposed.await.expect("disposed");

        let ended = answered(waiting).await.expect_err("ended");

        // * past every bound a side gives a send (spec 15.12): one cancelled never goes
        served.clock.advance(Duration::from_secs(5)).await;

        let went = served.sent_since().len();

        if is_signal_first {
            assert!(matches!(ended, CallError::Cancelled(_)), "{ended:?}");
            assert!(counted_of((&registry, "echo")).is_empty(), "no call");
            assert_eq!(went, 0, "unsent");
        } else {
            assert_eq!(
                ended.to_string(),
                "the router was disposed before the answer"
            );
            assert!(
                counted_of((&registry, "echo"))
                    .iter()
                    .any(|line| line.contains("rpc_status_code=\"closed\"")),
                "closed"
            );
            assert_eq!(went, 1, "it went");
        }
    }
}

// spec 9.1; debugging 9.7: what comes first ends the command, though the close lets go of it in a
// later turn
#[tokio::test]
async fn a_command_whose_signal_ends_after_its_connection_closed_fails_as_closed_and_one_whose_signal_ended_before_as_cancelled()
 {
    for (steps, is_closed) in [
        ("close cancel", true),
        ("close cancel dispose", true),
        ("cancel close", false),
        ("cancel close dispose", false),
    ] {
        let registry = registry();
        let served = Served::new(&counted_options(&registry));
        let ending = CancellationToken::new();

        served.transport.open(&first(), true);
        served.settle().await;

        let waiting = commanded(&served, &options_ending(&ending)).expect("a command");

        served.settle().await;

        let mut disposed = None;

        for step in steps.split(' ') {
            match step {
                "cancel" => ending.cancel(),
                "close" => served.transport.close_connection(&first()),
                _ => disposed = Some(served.router.dispose()),
            }
        }

        if let Some(disposed) = disposed {
            disposed.await.expect("disposed");
        }

        let ended = answered(waiting).await.expect_err("ended");
        let status = if is_closed { "closed" } else { "cancelled" };

        assert!(
            if is_closed {
                matches!(ended, CallError::Disconnected(_))
            } else {
                matches!(ended, CallError::Cancelled(_))
            },
            "{steps}: {ended:?}"
        );
        assert!(
            counted_of((&registry, "echo"))
                .iter()
                .any(|line| line.contains(&format!("rpc_status_code=\"{status}\"}} 1"))),
            "{steps}"
        );
    }
}

// spec 9.1; debugging 9.1 and 9.3
#[tokio::test]
async fn a_command_whose_signal_ends_before_its_turn_goes_nowhere_and_counts_nothing() {
    let registry = registry();
    let served = Served::new(&counted_options(&registry));
    let ending = CancellationToken::new();

    served.transport.open(&first(), true);
    served.settle().await;
    drop(served.sent_since());

    let waiting = commanded(&served, &options_ending(&ending)).expect("a command");

    ending.cancel();

    let ended = answered(waiting).await.expect_err("ended");

    assert!(matches!(ended, CallError::Cancelled(_)), "{ended:?}");
    // * past every bound a side gives a send (spec 15.12)
    served.clock.advance(Duration::from_secs(5)).await;
    assert!(served.sent_since().is_empty(), "unsent");
    assert!(counted_of((&registry, "echo")).is_empty(), "no call");
}

// spec 9.1; debugging 9.3
#[tokio::test]
async fn a_call_whose_signal_had_ended_as_it_was_made_is_refused_behind_a_programmer_s_error_and_counts_nothing()
 {
    let registry = registry();
    let ended = CancellationToken::new();

    ended.cancel();

    let served = Served::new(&counted_options(&registry));

    served.transport.open(&first(), true);
    served.settle().await;
    drop(served.sent_since());

    let made = |credential: Option<RequestCredential>| {
        let mut options = options_ending(&ended);

        options.credential = credential;

        commanded(&served, &options)
    };

    // a credential no header of its request holds, whatever its payload
    let long = core::iter::repeat_n('a', 1_005).collect::<String>();
    let refused = made(Some(RequestCredential::Jwt(long))).expect("a call");

    assert!(matches!(
        answered(refused).await,
        Err(CallError::Refused(_))
    ));
    assert!(matches!(
        answered(made(None).expect("a call")).await,
        Err(CallError::Cancelled(_))
    ));
    served.clock.advance(Duration::from_secs(5)).await;
    assert!(served.sent_since().is_empty(), "unsent");
    assert!(counted_of((&registry, "echo")).is_empty(), "no call");
}

// spec 16.7
#[tokio::test]
async fn a_router_refuses_a_resolver_its_registry_refuses_registering_nothing_and_a_manager_a_requester_as_it_is_made_its_names_folded()
 {
    let registry = registry();
    let served = Served::new(&counted_options(&registry));
    let resolve = |procedure: &Procedure, answer: &'static str| {
        served
            .services
            .get_request_resolver(
                procedure,
                RequestResolverDependencies::new(TextCodec, TextCodec),
            )
            .and_then(|resolver| {
                resolver.on(Arc::new(move |_request, response: Response<TextCodec>| {
                    response.answer(answer.to_owned())
                }))
            })
    };

    resolve(&echo(), "echo").expect("echo registered");

    // the same procedure under its name, at another address, its case another: one name (spec 16.6)
    let renamed = resolve(
        &Procedure {
            procedure_id: 2,
            procedure_name: "eCHO".to_owned(),
            ..echo()
        },
        "again",
    )
    .expect_err("its name at another address refused");

    assert!(
        renamed.message().contains("its name at another address"),
        "refused for its name: {}",
        renamed.message()
    );

    // registered nothing: its address is free, for its own name
    resolve(
        &Procedure {
            procedure_id: 2,
            procedure_name: "twice".to_owned(),
            ..echo()
        },
        "twice",
    )
    .expect("its address free");

    let commanding = served
        .services
        .get_command(
            &Procedure {
                procedure_name: "clock".to_owned(),
                procedure_kind: Some(ProcedureKind::Command),
                ..echo()
            },
            RequestDependencies::new(TextCodec, TextCodec),
        )
        .expect_err("another name at its address refused");

    assert!(
        commanding.message().contains("another name at its address"),
        "refused for its address: {}",
        commanding.message()
    );
}

// ── The relay's leg A ────────────────────────────────────────────────────────────────────────

/// A relay on a scripted transport, its leg A the first connection, the device behind it at
/// destination 7: a server that answers echo in upper case, reached through a client's router, on
/// the relay's clock.
struct Relayed {
    served: Served,
    _device: Pair,
}

async fn relayed(limits: &RouterLimitsOptions) -> Relayed {
    let device = Pair::connected(super::january_first(), &PairOptions::default())
        .await
        .expect("a device connected");

    device
        .server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(|request, response: Response<TextCodec>| {
            response.answer(request.payload.to_uppercase())
        }))
        .expect("echo registered");

    let shared: SharedClock = Arc::<SteppingClock>::clone(&device.clock);
    let served = Served::on(
        (shared, Arc::clone(&device.clock)),
        &RouterServerOptions {
            limits: Some(limits.clone()),
            relay: Some(RelayOptions {
                before_route: Some(BeforeRequest::new(|_request| true, None)),
                ..RelayOptions::default()
            }),
            ..RouterServerOptions::default()
        },
    );

    served.transport.open(&first(), true);
    served
        .router
        .register_destination(
            device.client.router().as_relay_target(),
            &DestinationOptions {
                destination_id: Some(7),
                label: Some("the device".to_owned()),
                ..DestinationOptions::default()
            },
        )
        .expect("the device registered");

    Relayed {
        served,
        _device: device,
    }
}

// a request of echo to destination 7
fn to_device((call_id, payload): (u32, &str)) -> Envelope {
    Envelope::Request {
        header: RequestHeader {
            destination_id: Some(7),
            ..header_of((call_id, &echo()))
        },
        payload: Bytes::copy_from_slice(payload.as_bytes()),
    }
}

// spec 14.5
#[tokio::test]
async fn hands_leg_a_s_transport_the_relayed_result_once_answers_nothing_after_it_refuses_it_and_reports_why_with_leg_a_s_connection()
 {
    let relayed = relayed(&RouterLimitsOptions::default()).await;
    let served = &relayed.served;

    served
        .transport
        .send_as((&first(), Sending::Thrown("the socket is closed".to_owned())));
    served.transport.deliver(&to_device((1, "hi")), &first());
    served.settle().await;

    // its call was answered once the transport had the result: a second answer goes nowhere
    assert_eq!(served.sent_since(), ["first result 1 HI"], "handed it once");
    assert_eq!(
        served.reported(),
        ["the socket is closed first"],
        "reported with leg A's connection"
    );
}

// spec 14.5
#[tokio::test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test repeats its own string a bounded number of times"
)]
async fn answers_a_relayed_result_past_leg_a_s_limit_procedure_failed_with_no_detail_and_reports_payload_too_large_with_leg_a_s_connection()
 {
    // 8 bytes of prefix, 20 of an announcement and 36 of payload fill leg A's chunk of 64; one more
    // would need a transfer, which this relay sends none of
    let relayed = relayed(&RouterLimitsOptions {
        chunk_bytes: Some(64),
        window_bytes: Some(128),
        maximum_transfers: Some(0),
        ..RouterLimitsOptions::default()
    })
    .await;
    let served = &relayed.served;

    served
        .transport
        .deliver(&to_device((1, &"x".repeat(36))), &first());
    served.settle().await;
    served
        .transport
        .deliver(&to_device((3, &"y".repeat(37))), &first());
    served.settle().await;

    let sent = served.transport.envelopes(&first());

    assert!(
        matches!(sent.last(), Some(Envelope::Failure { failure, .. }) if failure.code == ProtocolCode::PROCEDURE_FAILED.get() && failure.detail.is_empty()),
        "PROCEDURE_FAILED with no detail: {:?}",
        sent.last()
    );
    assert_eq!(
        served.sent_since(),
        [
            format!("first result 1 {}", "X".repeat(36)),
            "first failure 3 PROCEDURE_FAILED".to_owned()
        ],
        "the first whole, the second failed"
    );
    assert_eq!(
        served.reported(),
        ["PAYLOAD_TOO_LARGE first"],
        "reported with leg A's connection"
    );
}

// spec 15.1
#[tokio::test]
async fn drops_what_an_error_listener_throws_the_next_error_listener_told_and_the_call_goes_on() {
    let clock = SteppingClock::new(super::january_first());
    let transport = ScriptedServer::new(Arc::<SteppingClock>::clone(&clock));
    let carried: Arc<dyn crate::transport::ServerTransport> =
        Arc::<ScriptedServer>::clone(&transport);
    let router =
        RouterServer::new(carried, &RouterServerOptions::default()).expect("a router built");
    let services = ServiceManager::new(
        ServiceRouter::Server(router.clone()),
        &ServiceManagerOptions::default(),
    )
    .expect("a manager built");
    let heard: Reports = Arc::default();
    let hearing = Arc::clone(&heard);
    let is_thrown = Arc::new(core::sync::atomic::AtomicBool::new(false));

    // a debug listener that throws once, on the request it takes
    router.on_debug(Arc::new(move |_, _| {
        assert!(
            is_thrown.swap(true, core::sync::atomic::Ordering::SeqCst),
            "listener bug"
        );
    }));
    router.on_error(Arc::new(|_, _| panic!("an error listener that throws")));
    router.on_error(Arc::new(
        move |error: &RouterError, handle: Option<&ConnectionHandle>| {
            locked(&hearing).push((error.clone(), handle.cloned()));
        },
    ));
    services
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(|request, response: Response<TextCodec>| {
            response.answer(request.payload)
        }))
        .expect("echo registered");
    transport.open(&first(), true);
    transport.deliver(&request_of((1, &echo(), "hi")), &first());
    clock.settle().await;

    // * the debug listener's throw told the next error listener, with its connection, and the
    // throw of the first dropped: the call answered with its result
    let answers: Vec<(String, u32, String)> = transport
        .take()
        .iter()
        .map(|(handle, envelope)| {
            let Envelope::Result { payload, .. } = envelope else {
                panic!("a result alone, not {envelope:?}");
            };

            (name_of(Some(handle)), envelope.call_id(), text_of(payload))
        })
        .collect();

    assert_eq!(
        answers,
        [("first".to_owned(), 1, "hi".to_owned())],
        "answered"
    );

    let heard = locked(&heard).clone();

    assert_eq!(
        heard.len(),
        1,
        "the debug listener's throw alone: {heard:?}"
    );
    assert!(
        heard[0].0.to_string().contains("listener bug"),
        "the debug listener's: {}",
        heard[0].0
    );
    assert_eq!(heard[0].1, Some(first()), "with its connection");
}

// spec 15.2, 15.12
#[tokio::test]
async fn counts_a_text_message_by_its_utf_8_bytes_then_reports_it_envelope_malformed_with_its_connection_handing_nothing_on()
 {
    let served = Served::new(&RouterServerOptions {
        intake: Some(crate::router::types::IntakeLimitsOptions {
            maximum_untaken_envelopes: None,
            maximum_untaken_bytes: Some(4),
        }),
        ..RouterServerOptions::default()
    });

    served.transport.open(&first(), true);

    // * two characters of two bytes each in UTF-8, four bytes: its bound reached as it is handed
    served.transport.deliver_message(
        &crate::router::types::TransportMessage {
            data: Bytes::from("éé"),
            is_text: true,
            ..crate::router::types::TransportMessage::default()
        },
        &first(),
    );

    assert!(
        served.transport.is_paused(&first()),
        "paused as it is handed"
    );

    served.settle().await;

    // its report follows, its count released in that turn: nothing handed on
    assert_eq!(
        served.reported(),
        ["ENVELOPE_MALFORMED first"],
        "reported with its connection"
    );
    assert!(
        matches!(&locked(&served.reports)[0].0, RouterError::Failure(failure) if failure.detail() == "an envelope is binary, not a string"),
        "said why"
    );
    assert_eq!(
        served
            .transport
            .pauses()
            .iter()
            .map(|(is_paused, handle)| (*is_paused, name_of(Some(handle))))
            .collect::<Vec<_>>(),
        [(true, "first".to_owned()), (false, "first".to_owned())],
        "paused, then resumed as its count is released"
    );
    assert!(served.sent_since().is_empty(), "nothing answered");
}
