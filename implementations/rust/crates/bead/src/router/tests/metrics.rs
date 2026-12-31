//! What a client's router traces and counts: each envelope out and in, the same bytes whether
//! anyone listens, a debug listener that panics, the calls it refuses before they go, cancels and
//! cannot hand over, the notifications it hears and the subscriptions it drops, and a call's
//! duration on a coarse clock.

use core::time::Duration;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use super::{
    Scripted, client::Notified, codes_of, failure_of, locked, notification_of, request_header_of,
    request_of, result_of, token,
};
use crate::credentials::authenticating::AccessTokenProvider;
use crate::debug::metrics::{MetricsRegistry, MetricsRegistryOptions};
use crate::debug::{
    DebugDirection, DebugFilterSource, GivenFilter, TracedEnvelope, filter_envelope_debug,
};
use crate::envelope::constants::{
    CredentialScheme, EnvelopeKind, ProcedureKind, ProtocolCode, SERVER_CONNECTION_HANDLE,
};
use crate::envelope::{Credential, Envelope, EnvelopeHeader, ResultHeader};
use crate::failures::errors::CallError;
use crate::router::client::RouterClientOptions;
use crate::router::server::Call;
use crate::router::types::RequestCredential;
use crate::runtime::clock::{Clock, Schedule, SharedClock, Timer, TimerCallback};
use crate::service::identity::Procedure;
use crate::testing::SteppingClock;
use crate::testing::pair::echo;
use crate::testing::scripted::Sending;
use crate::{RouterRequest, UnregisterNotificationOptions};

// The method shared by every sample for echo.
const LABELS: &str = "rpc_method=\"2/echo\"";

// A metric sample for the requester's echo procedure, with its status when it has one.
fn made_of(rest: &str) -> String {
    let (family, tail) = rest.split_once('{').expect("a sample");
    let duration = family.starts_with("duration");
    let prefix = if duration { "rpc" } else { "bead" };
    let labels = if duration {
        format!("rpc_system_name=\"bead\",{LABELS}")
    } else {
        LABELS.to_owned()
    };
    let comma = if tail.starts_with('}') { "" } else { "," };
    format!("{prefix}_client_call_{family}{{{labels}{comma}{tail}")
}

/// Nonzero samples, in exposition order. The absence of a sum records only zero durations.
pub(super) fn counts_of(registry: &MetricsRegistry) -> Vec<String> {
    registry
        .exposition()
        .text
        .lines()
        .filter(|line| {
            !line.is_empty()
                && !line.starts_with('#')
                && !line.ends_with(" 0")
                && !line.contains("_bucket{")
        })
        .map(str::to_owned)
        .collect()
}

// echo's handled and started counts, and its duration's _count, in order
fn echo_counts_of(registry: &MetricsRegistry) -> Vec<String> {
    let mut lines: Vec<String> = counts_of(registry)
        .into_iter()
        .filter(|line| line.contains(LABELS) && !line.contains("_sum{"))
        .collect();

    lines.sort();
    lines
}

fn registry() -> MetricsRegistry {
    MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry")
}

fn counted(registry: &MetricsRegistry) -> Scripted {
    let options = RouterClientOptions {
        metrics_registry: Some(registry.clone()),
        ..RouterClientOptions::default()
    };

    Scripted::with(&options)
}

// a call to echo counted into its requester's series
fn call_of(
    scripted: &Scripted,
    request: RouterRequest,
) -> Result<Call, crate::failures::errors::ProgrammerError> {
    let series = scripted
        .router
        .declare_requester(&echo())
        .expect("echo declared");

    scripted
        .router
        .request(Bytes::new(), RouterRequest { series, ..request })
}

// debugging 1.1, 5.1
async fn client_trace() {
    let scripted = Scripted::new();
    let seen: Arc<Mutex<Vec<(DebugDirection, TracedEnvelope)>>> = Arc::default();
    let hearing = Arc::clone(&seen);

    scripted.router.on_debug(Arc::new(
        move |direction: DebugDirection, traced: &TracedEnvelope| {
            locked(&hearing).push((direction, traced.clone()));
            let mut copy = traced.clone();
            match &mut copy.header {
                EnvelopeHeader::Request(header) => header.call_id = 99,
                EnvelopeHeader::Result(header) => header.call_id = 99,
                EnvelopeHeader::Failure(_)
                | EnvelopeHeader::Notification(_)
                | EnvelopeHeader::Chunk(_)
                | EnvelopeHeader::Credit(_)
                | EnvelopeHeader::Cancel(_) => panic!("a request or result traced"),
            }
            assert_eq!(
                copy.header.call_id(),
                99,
                "the listener can change its copy"
            );
        },
    ));

    let answering = scripted
        .router
        .request(Bytes::new(), request_of((None, super::TIMEOUT)))
        .expect("echo called");

    scripted.settle().await;
    scripted
        .transport
        .deliver(&result_of(1, Some(Credential::Opaque(token()))));

    let answered = super::answered(answering).await.expect("echo answered");

    assert_eq!(answered.header.call_id, 1, "its call id");

    scripted.settle().await;

    // on its one connection, the server, the session announced traced by its scheme alone
    let server: crate::router::types::ConnectionHandle = Arc::from(SERVER_CONNECTION_HANDLE);

    assert_eq!(
        *locked(&seen),
        [
            (
                DebugDirection::Tx,
                TracedEnvelope {
                    connection_handle: Arc::clone(&server),
                    header: EnvelopeHeader::Request(request_header_of(1)),
                    credential_scheme: None,
                }
            ),
            (
                DebugDirection::Rx,
                TracedEnvelope {
                    connection_handle: server,
                    header: EnvelopeHeader::Result(ResultHeader {
                        call_id: 1,
                        total: None,
                        credential: None,
                    }),
                    credential_scheme: Some(CredentialScheme::OPAQUE),
                }
            ),
        ],
        "each envelope, with its connection and its header"
    );
    assert!(!format!("{:?}", *locked(&seen)).contains(&token().to_string()));
}

// debugging 2.2, 2.3
#[tokio::test]
async fn a_debug_listener_that_throws_on_an_envelope_is_reported_and_the_envelope_and_its_call_go_on_every_listener_told()
 {
    let scripted = Scripted::new();
    let told: Arc<Mutex<Vec<DebugDirection>>> = Arc::default();
    let hearing = Arc::clone(&told);

    scripted.router.on_debug(Arc::new(
        |_direction: DebugDirection, _traced: &TracedEnvelope| {
            panic!("listener bug");
        },
    ));
    scripted.router.on_debug(Arc::new(
        move |direction: DebugDirection, _traced: &TracedEnvelope| {
            locked(&hearing).push(direction);
        },
    ));

    let answering = scripted
        .router
        .request(Bytes::new(), request_of((None, super::TIMEOUT)))
        .expect("echo called");

    scripted.settle().await;
    scripted.transport.deliver(&result_of(1, None));

    let answered = super::answered(answering).await.expect("echo answered");

    assert_eq!(answered.header.call_id, 1, "its call goes on");

    scripted.settle().await;

    assert_eq!(scripted.transport.sent().len(), 1, "its envelope goes on");
    assert_eq!(
        *locked(&told),
        [DebugDirection::Tx, DebugDirection::Rx],
        "every listener told"
    );

    let codes = scripted.codes();

    assert_eq!(codes.len(), 2, "each panic reported: {codes:?}");
    assert!(
        codes.iter().all(|code| code.contains("listener bug")),
        "reported as it panicked: {codes:?}"
    );
}

// debugging 2.1
#[tokio::test]
async fn sends_the_same_bytes_for_a_call_whether_it_is_traced_filtered_and_counted_or_nobody_listens()
 {
    let registry = registry();
    let plain = Scripted::new();
    let watched = counted(&registry);
    let told: Arc<Mutex<Vec<DebugDirection>>> = Arc::default();
    let hearing = Arc::clone(&told);

    // an empty filter keeps every envelope
    watched.router.on_debug(
        filter_envelope_debug(
            Arc::new(move |direction: DebugDirection, _traced: &TracedEnvelope| {
                locked(&hearing).push(direction);
            }),
            DebugFilterSource::Given(GivenFilter::Spec(String::new())),
        )
        .expect("a filter that keeps every envelope"),
    );

    // a call whose result announces a session, then one that presents it
    for scripted in [&plain, &watched] {
        let first = call_of(scripted, request_of((None, super::TIMEOUT))).expect("echo called");

        scripted.settle().await;
        scripted
            .transport
            .deliver(&result_of(1, Some(Credential::Opaque(token()))));
        super::answered(first).await.expect("echo answered");

        let mut presenting = request_of((None, super::TIMEOUT));

        presenting.options.credential = Some(RequestCredential::Opaque);

        let second = call_of(scripted, presenting).expect("echo called");

        scripted.settle().await;

        let (_kind, call_id) = *scripted.transport.calls().last().expect("its request");

        scripted.transport.deliver(&result_of(call_id, None));
        super::answered(second).await.expect("echo answered");
        scripted.settle().await;
    }

    let bytes = |scripted: &Scripted| {
        scripted
            .transport
            .sent()
            .into_iter()
            .map(|message| message.data)
            .collect::<Vec<Bytes>>()
    };

    assert_eq!(bytes(&plain).len(), 2, "each request handed on");
    assert!(
        matches!(
            plain.transport.envelopes().last(),
            Some(Envelope::Request { header, .. })
                if header.credential == Some(Credential::Opaque(token()))
        ),
        "the second presents the session's token"
    );
    assert_eq!(bytes(&watched), bytes(&plain), "the same bytes");
    assert_eq!(
        *locked(&told),
        [
            DebugDirection::Tx,
            DebugDirection::Rx,
            DebugDirection::Tx,
            DebugDirection::Rx
        ],
        "every envelope traced"
    );
    assert!(
        echo_counts_of(&registry).contains(&made_of("started_total{} 2")),
        "both calls counted: {:?}",
        echo_counts_of(&registry)
    );
}

// debugging 9.3, 9.6.1, 9.6.2
#[tokio::test]
async fn counts_a_call_refused_before_it_goes_session_required_or_destination_unreachable_as_started_and_ended_in_the_turn_it_started_and_a_programmer_s_error_or_an_aborted_signal_as_nothing()
 {
    let registry = registry();
    let scripted = counted(&registry);
    let asked = |credential: RequestCredential| {
        let mut request = request_of((None, super::TIMEOUT));

        request.options.credential = Some(credential);

        call_of(&scripted, request).expect("a call")
    };

    scripted.transport.carry(false);

    // OPAQUE with no session known, and an ELSEWHERE its transport cannot carry, both queued on its
    // owner, then a read right behind them: what each did in its own turn is counted by then
    let no_session = asked(RequestCredential::Opaque);
    let uncarried = asked(RequestCredential::Elsewhere("x".to_owned()));
    let reading = registry.clone();
    let in_their_turns = scripted
        .router
        .owner()
        .run(move |_state| echo_counts_of(&reading))
        .await
        .expect("read on its owner");

    assert_eq!(
        in_their_turns,
        [
            made_of(
                "handled_total{error_type=\"DESTINATION_UNREACHABLE\",rpc_status_code=\"DESTINATION_UNREACHABLE\"} 1"
            ),
            made_of(
                "handled_total{error_type=\"SESSION_REQUIRED\",rpc_status_code=\"SESSION_REQUIRED\"} 1"
            ),
            made_of("started_total{} 2"),
            made_of(
                "duration_seconds_count{error_type=\"DESTINATION_UNREACHABLE\",rpc_status_code=\"DESTINATION_UNREACHABLE\"} 1"
            ),
            made_of(
                "duration_seconds_count{error_type=\"SESSION_REQUIRED\",rpc_status_code=\"SESSION_REQUIRED\"} 1"
            ),
        ],
        "started and ended in the turn each started"
    );

    let codes: Vec<Option<u16>> = [
        super::answered(no_session).await,
        super::answered(uncarried).await,
    ]
    .iter()
    .map(|outcome| match outcome {
        Err(CallError::Failure(failure)) => Some(failure.code().get()),
        Ok(_)
        | Err(
            CallError::Cancelled(_)
            | CallError::Disconnected(_)
            | CallError::ReadyState(_)
            | CallError::DifferentRequest(_)
            | CallError::TimedOut(_)
            | CallError::Refused(_)
            | CallError::Other(_),
        ) => None,
    })
    .collect();

    assert_eq!(
        codes,
        [
            Some(ProtocolCode::SESSION_REQUIRED.get().get()),
            Some(ProtocolCode::DESTINATION_UNREACHABLE.get().get())
        ],
        "each refused by its code"
    );

    // a programmer's error, and a signal aborted already: neither is a call
    let stray = Notified::new(None);
    let aborted = CancellationToken::new();

    aborted.cancel();

    assert!(
        call_of(&scripted, request_of((Some(stray.like()), super::TIMEOUT))).is_err(),
        "a notification it does not hold refused"
    );

    // an ELSEWHERE that gives nothing to carry and a scheme to come: no RequestCredential holds
    // either
    let mut request = request_of((None, super::TIMEOUT));

    request.options.credential = Some(RequestCredential::Jwt(String::new()));

    assert!(
        call_of(&scripted, request).is_err(),
        "a JWT of no token refused"
    );

    let mut cancelled = request_of((None, super::TIMEOUT));

    cancelled.options.signal = Some(aborted);

    let cancelled = call_of(&scripted, cancelled).expect("a call aborted already");

    assert!(
        matches!(
            super::answered(cancelled).await,
            Err(CallError::Cancelled(_))
        ),
        "an aborted signal cancels it"
    );
    scripted.settle().await;

    assert!(
        echo_counts_of(&registry).contains(&made_of("started_total{} 2")),
        "nothing more started: {:?}",
        echo_counts_of(&registry)
    );
}

// debugging 9.3
#[tokio::test]
async fn counts_a_call_that_would_present_a_withdrawn_default_as_started_and_ended_in_the_turn_it_started_session_required()
 {
    let registry = registry();
    let options = RouterClientOptions {
        metrics_registry: Some(registry.clone()),
        credential: Some(RequestCredential::Jwt("a.b.c".to_owned())),
        ..RouterClientOptions::default()
    };

    let scripted = Scripted::with(&options);
    let refused = call_of(&scripted, request_of((None, super::TIMEOUT))).expect("a call");

    scripted.settle().await;
    scripted
        .transport
        .deliver(&failure_of(1, (ProtocolCode::SESSION_REQUIRED, None)));

    assert!(
        matches!(super::answered(refused).await, Err(CallError::Failure(failure)) if failure.code() == ProtocolCode::SESSION_REQUIRED.get()),
        "refused SESSION_REQUIRED"
    );

    let withdrawn = call_of(&scripted, request_of((None, super::TIMEOUT))).expect("a call");
    let withdrawn = super::answered(withdrawn).await;

    assert!(
        matches!(&withdrawn, Err(CallError::Failure(failure)) if failure.code() == ProtocolCode::SESSION_REQUIRED.get() && failure.detail() == "the default credential was withdrawn"),
        "refused before it goes: {withdrawn:?}"
    );
    assert_eq!(
        echo_counts_of(&registry),
        [
            made_of(
                "handled_total{error_type=\"SESSION_REQUIRED\",rpc_status_code=\"SESSION_REQUIRED\"} 2"
            ),
            made_of("started_total{} 2"),
            made_of(
                "duration_seconds_count{error_type=\"SESSION_REQUIRED\",rpc_status_code=\"SESSION_REQUIRED\"} 2"
            ),
        ],
        "both counted"
    );
    assert_eq!(scripted.transport.sent().len(), 1, "the second never went");
}

// debugging 9.6.12
#[tokio::test]
async fn counts_a_call_its_caller_cancels_as_cancelled_and_one_its_transport_refuses_as_an_error() {
    let registry = registry();
    let scripted = counted(&registry);
    let cancelling = CancellationToken::new();
    let mut request = request_of((None, super::TIMEOUT));

    request.options.signal = Some(cancelling.clone());

    let cancelled = call_of(&scripted, request).expect("a call");

    scripted.settle().await;
    cancelling.cancel();

    assert!(
        matches!(
            super::answered(cancelled).await,
            Err(CallError::Cancelled(_))
        ),
        "cancelled by its caller"
    );

    scripted
        .transport
        .send_as(Sending::Thrown("this transport refuses".to_owned()));

    let refused = call_of(&scripted, request_of((None, super::TIMEOUT))).expect("a call");
    let refused = super::answered(refused).await;

    assert!(
        matches!(&refused, Err(CallError::Other(error)) if error.to_string() == "this transport refuses"),
        "its transport's error: {refused:?}"
    );
    scripted.settle().await;

    assert_eq!(
        echo_counts_of(&registry),
        [
            made_of("handled_total{error_type=\"cancelled\",rpc_status_code=\"cancelled\"} 1"),
            made_of("handled_total{error_type=\"error\",rpc_status_code=\"error\"} 1"),
            made_of("started_total{} 2"),
            made_of(
                "duration_seconds_count{error_type=\"cancelled\",rpc_status_code=\"cancelled\"} 1"
            ),
            made_of("duration_seconds_count{error_type=\"error\",rpc_status_code=\"error\"} 1"),
        ],
        "one cancelled, one an error"
    );
}

// what went, by its kind
fn kinds_of(scripted: &Scripted) -> Vec<EnvelopeKind> {
    scripted
        .transport
        .envelopes()
        .iter()
        .map(Envelope::kind)
        .collect()
}

// a client whose access token never comes, and what tells it was asked for: its calls wait
fn never_authenticated(registry: &MetricsRegistry) -> (Scripted, Arc<tokio::sync::Notify>) {
    let asked = Arc::new(tokio::sync::Notify::new());
    let asking = Arc::clone(&asked);
    let scripted = Scripted::with(&RouterClientOptions {
        access_token: Some(AccessTokenProvider::new(move |_| {
            asking.notify_one();
            core::future::pending::<Result<String, _>>()
        })),
        metrics_registry: Some(registry.clone()),
        ..RouterClientOptions::default()
    });

    (scripted, asked)
}

// a client that authenticates its connection, its server's answer the test's to give
fn authenticated_by_token(registry: &MetricsRegistry) -> Scripted {
    Scripted::with(&RouterClientOptions {
        access_token: Some(AccessTokenProvider::new(|_| async {
            Ok("e30.e30.e30".to_owned())
        })),
        metrics_registry: Some(registry.clone()),
        ..RouterClientOptions::default()
    })
}

// spec 9.1; debugging 9.6: what comes first ends the call, though the dispose lets go of it in a
// later turn; its request gone already, or made in the same turn
#[tokio::test]
async fn counts_a_call_whose_signal_ends_after_the_dispose_as_closed_failed_as_disposed_and_one_whose_signal_ended_before_it_as_cancelled()
 {
    for (is_signal_first, is_settled) in
        [(true, true), (true, false), (false, true), (false, false)]
    {
        let registry = registry();
        let scripted = counted(&registry);
        let ending = CancellationToken::new();
        let mut request = request_of((None, super::TIMEOUT));

        request.options.signal = Some(ending.clone());

        let waiting = call_of(&scripted, request).expect("a call");

        if is_settled {
            scripted.settle().await;
        }

        if is_signal_first {
            ending.cancel();
        }

        let disposed = scripted.router.dispose();

        ending.cancel();
        disposed.await.expect("disposed");

        let ended = super::answered(waiting).await.expect_err("ended");
        // * a signal ended before its request's turn draws nothing, and is no call
        let counts = match (&ended, is_signal_first, is_settled) {
            (CallError::Cancelled(_), true, false) => Vec::new(),
            (CallError::Cancelled(_), true, true) => vec![
                made_of("handled_total{error_type=\"cancelled\",rpc_status_code=\"cancelled\"} 1"),
                made_of("started_total{} 1"),
                made_of(
                    "duration_seconds_count{error_type=\"cancelled\",rpc_status_code=\"cancelled\"} 1",
                ),
            ],
            (CallError::Disconnected(reason), false, _)
                if reason == "the router was disposed before the answer" =>
            {
                vec![
                    made_of("handled_total{error_type=\"closed\",rpc_status_code=\"closed\"} 1"),
                    made_of("started_total{} 1"),
                    made_of(
                        "duration_seconds_count{error_type=\"closed\",rpc_status_code=\"closed\"} 1",
                    ),
                ]
            }
            _ => panic!("signal first {is_signal_first}, settled {is_settled}: {ended:?}"),
        };

        assert_eq!(
            echo_counts_of(&registry),
            counts,
            "signal first {is_signal_first}, settled {is_settled}"
        );

        // its peer told, as of any call cancelled (spec 10.1)
        let sent: &[EnvelopeKind] = match (is_signal_first, is_settled) {
            (true, false) => &[],
            (true, true) => &[EnvelopeKind::Request, EnvelopeKind::Cancel],
            (false, _) => &[EnvelopeKind::Request],
        };

        assert_eq!(
            kinds_of(&scripted),
            sent,
            "signal first {is_signal_first}, settled {is_settled}"
        );
    }
}

// spec 9.1; debugging 9.3
#[tokio::test]
async fn a_call_whose_signal_ends_after_its_router_s_dispose_and_before_its_turn_fails_as_disposed_and_one_whose_signal_ended_before_that_dispose_as_cancelled()
 {
    for is_signal_first in [true, false] {
        let registry = registry();
        let scripted = counted(&registry);
        let ending = CancellationToken::new();
        let mut request = request_of((None, super::TIMEOUT));

        request.options.signal = Some(ending.clone());

        let waiting = call_of(&scripted, request).expect("a call");

        if is_signal_first {
            ending.cancel();
        }

        let disposed = scripted.router.dispose();

        ending.cancel();
        disposed.await.expect("disposed");

        let ended = super::answered(waiting).await.expect_err("ended");

        // * past every bound a side gives a send (spec 15.12): one cancelled never goes
        scripted.clock.advance(Duration::from_secs(5)).await;

        let went = scripted.transport.envelopes().len();

        if is_signal_first {
            assert!(matches!(ended, CallError::Cancelled(_)), "{ended:?}");
            assert!(echo_counts_of(&registry).is_empty(), "no call");
            assert_eq!(went, 0, "unsent");
        } else {
            assert_eq!(
                ended.to_string(),
                "the router was disposed before the answer"
            );
            assert!(
                echo_counts_of(&registry)
                    .iter()
                    .any(|line| line.contains("rpc_status_code=\"closed\"")),
                "closed"
            );
            assert_eq!(went, 1, "it went");
        }
    }
}

// spec 9.1; debugging 9.1 and 9.3
#[tokio::test]
async fn a_call_whose_signal_ends_before_its_turn_goes_nowhere_and_counts_nothing() {
    let registry = registry();
    let scripted = counted(&registry);
    let ending = CancellationToken::new();
    let mut request = request_of((None, super::TIMEOUT));

    request.options.signal = Some(ending.clone());

    let waiting = call_of(&scripted, request).expect("a call");

    ending.cancel();

    let ended = super::answered(waiting).await.expect_err("ended");

    assert!(matches!(ended, CallError::Cancelled(_)), "{ended:?}");
    // * past every bound a side gives a send (spec 15.12)
    scripted.clock.advance(Duration::from_secs(5)).await;
    assert!(scripted.transport.envelopes().is_empty(), "unsent");
    assert!(echo_counts_of(&registry).is_empty(), "no call");
}

// spec 9.1, 13.14; debugging 9.6: a call that waits has started, its request not gone
#[tokio::test]
async fn a_call_that_waits_for_authentication_fails_as_disposed_when_its_signal_or_its_timeout_ends_after_the_dispose_and_as_cancelled_when_its_signal_ended_before()
 {
    for (steps, status) in [
        ("dispose cancel", "closed"),
        ("dispose timeout", "closed"),
        ("cancel dispose", "cancelled"),
        // its timer first, its turn still to come
        ("timeout dispose", "timeout"),
        ("timeout cancel close", "timeout"),
    ] {
        let registry = registry();
        let (scripted, asked) = never_authenticated(&registry);
        let ending = CancellationToken::new();
        let mut request = request_of((None, super::TIMEOUT));

        request.options.signal = Some(ending.clone());

        let waiting = call_of(&scripted, request).expect("a call");
        let mut disposed = None;

        asked.notified().await;

        for step in steps.split(' ') {
            match step {
                "cancel" => ending.cancel(),
                "close" => scripted.transport.close_connection(),
                "dispose" => disposed = Some(scripted.router.dispose()),
                _ => scripted.clock.tick(super::TIMEOUT),
            }
        }

        if let Some(disposed) = disposed {
            disposed.await.expect("disposed");
        }

        let ended = super::answered(waiting).await.expect_err("ended");

        match status {
            "closed" => assert_eq!(ended.to_string(), "the router was disposed", "{steps}"),
            "timeout" => assert!(
                matches!(ended, CallError::TimedOut(_)),
                "{steps}: {ended:?}"
            ),
            _ => assert!(
                matches!(ended, CallError::Cancelled(_)),
                "{steps}: {ended:?}"
            ),
        }

        assert!(
            echo_counts_of(&registry)
                .iter()
                .any(|line| line.contains(&format!("rpc_status_code=\"{status}\"}} 1"))),
            "{steps}"
        );
        assert!(scripted.transport.envelopes().is_empty(), "{steps}");
    }
}

// docs/support.md, Differences: neither has had its turn, and which came first is not read
#[tokio::test]
async fn a_call_whose_signal_and_timeout_end_with_no_turn_between_ends_as_cancelled_once_it_went_and_as_timed_out_while_it_waits()
 {
    // the ten seconds of the authentication it waits for
    let bound = Duration::from_secs(10);

    for (steps, waits) in [
        ("cancel timeout", false),
        ("cancel timeout", true),
        ("timeout cancel", false),
        ("timeout cancel", true),
        ("cancel bound", true),
    ] {
        let registry = registry();
        let ending = CancellationToken::new();
        let is_bound = steps.ends_with("bound");
        let mut request = request_of((None, if is_bound { bound * 6 } else { super::TIMEOUT }));

        request.options.signal = Some(ending.clone());

        let (scripted, waiting) = if waits {
            let (scripted, asked) = never_authenticated(&registry);
            let waiting = call_of(&scripted, request).expect("a call");

            asked.notified().await;
            (scripted, waiting)
        } else {
            let scripted = counted(&registry);
            let waiting = call_of(&scripted, request).expect("a call");

            scripted.settle().await;
            (scripted, waiting)
        };

        for step in steps.split(' ') {
            if step == "cancel" {
                ending.cancel();
            } else {
                scripted
                    .clock
                    .tick(if is_bound { bound } else { super::TIMEOUT });
            }
        }

        let ended = super::answered(waiting).await.expect_err("ended");

        assert_eq!(
            (
                matches!(ended, CallError::TimedOut(_)),
                matches!(ended, CallError::Cancelled(_))
            ),
            (waits, !waits),
            "{steps}, waiting {waits}: {ended:?}"
        );
    }
}

// docs/support.md, Differences; spec 9.1, 13.14: neither has had its turn; on one thread, the task
// that hears a signal waits while its owner takes both turns of a refusal that came first
#[tokio::test]
async fn a_call_whose_authentication_is_refused_and_whose_signal_ends_with_no_turn_between_ends_by_the_first_of_them_on_one_thread()
 {
    for (steps, status) in [
        ("cancel refuse", "cancelled"),
        ("refuse cancel", "SESSION_REQUIRED"),
    ] {
        let registry = registry();
        let scripted = authenticated_by_token(&registry);
        let ending = CancellationToken::new();
        let mut request = request_of((None, super::TIMEOUT));

        request.options.signal = Some(ending.clone());

        let waiting = call_of(&scripted, request).expect("a call");

        while scripted.transport.envelopes().is_empty() {
            scripted.settle().await;
        }

        for step in steps.split(' ') {
            if step == "cancel" {
                ending.cancel();
            } else {
                scripted
                    .transport
                    .deliver(&failure_of(1, (ProtocolCode::SESSION_REQUIRED, None)));
            }
        }

        let ended = super::answered(waiting).await.expect_err("ended");

        if status == "cancelled" {
            assert!(
                matches!(ended, CallError::Cancelled(_)),
                "{steps}: {ended:?}"
            );
        } else {
            assert!(
                matches!(&ended, CallError::Failure(failure)
                    if failure.is_protocol_code(&[ProtocolCode::SESSION_REQUIRED])),
                "{steps}: {ended:?}"
            );
        }

        assert!(
            echo_counts_of(&registry)
                .iter()
                .any(|line| line.contains(&format!("rpc_status_code=\"{status}\"}} 1"))),
            "{steps}"
        );
        assert_eq!(kinds_of(&scripted), [EnvelopeKind::Request], "{steps}");
    }
}

// spec 9.1; debugging 9.7: what comes first ends the call, though the close lets go of it in a later
// turn; one that waits for authentication and one that went
#[tokio::test]
async fn a_call_whose_signal_ends_after_its_connection_closed_fails_as_closed_and_one_whose_signal_ended_before_as_cancelled()
 {
    for (steps, is_closed) in [
        ("close cancel", true),
        ("close cancel dispose", true),
        // told twice, as an application that reconnects from its close has it
        ("close cancel replace", true),
        ("close cancel replace dispose", true),
        ("cancel close", false),
        ("cancel close dispose", false),
    ] {
        for waits in [false, true] {
            let registry = registry();
            let ending = CancellationToken::new();
            let mut request = request_of((None, super::TIMEOUT));

            request.options.signal = Some(ending.clone());

            let (scripted, waiting) = if waits {
                let (scripted, asked) = never_authenticated(&registry);
                let waiting = call_of(&scripted, request).expect("a call");

                asked.notified().await;

                (scripted, waiting)
            } else {
                let scripted = counted(&registry);
                let waiting = call_of(&scripted, request).expect("a call");

                scripted.settle().await;

                (scripted, waiting)
            };
            let mut disposed = None;

            for step in steps.split(' ') {
                match step {
                    "cancel" => ending.cancel(),
                    "close" => scripted.transport.close_connection(),
                    "replace" => scripted.transport.replace(),
                    _ => disposed = Some(scripted.router.dispose()),
                }
            }

            if let Some(disposed) = disposed {
                disposed.await.expect("disposed");
            }

            let ended = super::answered(waiting).await.expect_err("ended");
            let status = if is_closed { "closed" } else { "cancelled" };

            if is_closed {
                assert_eq!(
                    ended.to_string(),
                    "the connection closed before the answer",
                    "{steps}, waits {waits}"
                );
            } else {
                assert!(
                    matches!(ended, CallError::Cancelled(_)),
                    "{steps}, waits {waits}: {ended:?}"
                );
            }

            assert!(
                echo_counts_of(&registry)
                    .iter()
                    .any(|line| line.contains(&format!("rpc_status_code=\"{status}\"}} 1"))),
                "{steps}, waits {waits}"
            );
            assert_eq!(
                kinds_of(&scripted)
                    .iter()
                    .filter(|kind| **kind == EnvelopeKind::Request)
                    .count(),
                usize::from(!waits),
                "{steps}, waits {waits}"
            );
        }
    }
}

// spec 9.1, 9.10: made behind a close, it goes on the next connection
#[tokio::test]
async fn a_call_that_an_earlier_close_did_not_end_fails_as_cancelled_when_its_signal_ends_ahead_of_the_next_one()
 {
    for waits in [false, true] {
        let registry = registry();
        let ending = CancellationToken::new();
        let mut request = request_of((None, super::TIMEOUT));

        request.options.signal = Some(ending.clone());

        let (scripted, asked) = if waits {
            let (scripted, asked) = never_authenticated(&registry);

            (scripted, Some(asked))
        } else {
            (counted(&registry), None)
        };

        scripted.transport.close_connection();

        let waiting = call_of(&scripted, request).expect("a call");

        if let Some(asked) = asked {
            asked.notified().await;
        }

        scripted.settle().await;
        ending.cancel();
        scripted.transport.close_connection();

        let ended = super::answered(waiting).await.expect_err("ended");

        assert!(
            matches!(ended, CallError::Cancelled(_)),
            "waits {waits}: {ended:?}"
        );
    }
}

// spec 9.1, 13.14: the authentication's answer, then its signal's end, both ahead of its turn
#[tokio::test]
async fn a_call_whose_signal_ends_once_its_connection_authenticated_and_before_its_request_goes_goes_nowhere()
 {
    let registry = registry();
    let scripted = authenticated_by_token(&registry);
    let ending = CancellationToken::new();
    let mut request = request_of((None, super::TIMEOUT));

    request.options.signal = Some(ending.clone());

    let waiting = call_of(&scripted, request).expect("a call");

    while scripted.transport.envelopes().is_empty() {
        scripted.settle().await;
    }

    scripted.transport.deliver(&Envelope::Result {
        header: ResultHeader {
            call_id: 1,
            credential: Some(Credential::Opaque(token())),
            total: None,
        },
        payload: Bytes::from_static(&[0, 9, 39, 192]),
    });
    ending.cancel();

    let ended = super::answered(waiting).await.expect_err("ended");

    assert!(matches!(ended, CallError::Cancelled(_)), "{ended:?}");
    // * past every bound a side gives a send (spec 15.12)
    scripted.clock.advance(Duration::from_secs(5)).await;
    assert_eq!(kinds_of(&scripted), [EnvelopeKind::Request]);
    assert!(
        echo_counts_of(&registry)
            .iter()
            .any(|line| line.contains("rpc_status_code=\"cancelled\"} 1")),
        "cancelled"
    );
}

// a client whose function gives a token at first; then another, or none once the test says so; how many
// times it was asked, and what has it give none
fn asked_again(is_refused: bool) -> (Scripted, Arc<Mutex<u32>>, Arc<tokio::sync::Notify>) {
    let asks = Arc::new(Mutex::new(0_u32));
    let given = Arc::new(tokio::sync::Notify::new());
    let (asked, giving) = (Arc::clone(&asks), Arc::clone(&given));
    let scripted = Scripted::with(&RouterClientOptions {
        access_token: Some(AccessTokenProvider::new(move |_| {
            let giving = Arc::clone(&giving);
            let is_first = {
                let mut asks = locked(&asked);

                *asks = asks.saturating_add(1);
                *asks == 1
            };

            async move {
                if is_first {
                    return Ok("e30.e30.e30".to_owned());
                }

                if is_refused {
                    return Ok("e31.e31.e31".to_owned());
                }

                giving.notified().await;

                Ok(String::new())
            }
        })),
        ..RouterClientOptions::default()
    });

    (scripted, asks, given)
}

// spec 9.1, 13.14: its function gives no token any more, or its server refuses the one it gives as
// another's, so its client lets its connection go
#[tokio::test]
async fn a_call_whose_signal_had_ended_as_its_client_lets_its_connection_go_fails_as_cancelled_and_one_whose_signal_ends_as_that_is_told_as_closed()
 {
    for (is_waiting, is_told, is_refused) in [
        // its signal ended ahead of the turn that lets go
        (true, false, false),
        (true, false, true),
        // its signal ended by a listener of the error that says why: one that waits, and one that went
        (true, true, false),
        (false, true, false),
    ] {
        let at = format!("waiting {is_waiting}, told {is_told}, refused {is_refused}");
        let (scripted, asks, given) = asked_again(is_refused);
        let ending = CancellationToken::new();
        let make = |credential: Option<RequestCredential>, is_ended: bool| {
            let mut request = request_of((None, super::TIMEOUT));

            request.options.credential = credential;
            request.options.signal = is_ended.then(|| ending.clone());

            call_of(&scripted, request).expect("a call")
        };

        // a session held, then ended by its server: the next call waits for another authentication
        let first = make(None, false);

        while scripted.transport.envelopes().is_empty() {
            scripted.settle().await;
        }

        scripted.transport.deliver(&Envelope::Result {
            header: ResultHeader {
                call_id: 1,
                credential: Some(Credential::Opaque(token())),
                total: None,
            },
            payload: Bytes::from_static(&[0, 9, 39, 192]),
        });

        while scripted.transport.envelopes().len() < 2 {
            scripted.settle().await;
        }

        scripted.transport.deliver(&failure_of(
            3,
            (ProtocolCode::SESSION_REQUIRED, Some(Credential::None)),
        ));
        super::answered(first).await.expect_err("ended");

        let went = make(Some(RequestCredential::None), !is_waiting);
        let waits = make(None, is_waiting);

        // its second authentication asked for, and sent when its function gives a token
        while *locked(&asks) < 2
            || scripted.transport.envelopes().len() < if is_refused { 4 } else { 3 }
        {
            scripted.settle().await;
        }

        if is_told {
            let ending = ending.clone();

            scripted.router.on_error(Arc::new(move |_| ending.cancel()));
        }

        if is_refused {
            let authenticating = scripted
                .transport
                .envelopes()
                .last()
                .map(Envelope::call_id)
                .expect("an authentication");

            scripted.transport.deliver(&failure_of(
                authenticating,
                (ProtocolCode::ACCESS_DENIED, None),
            ));
        } else {
            given.notify_one();
        }

        if !is_told {
            ending.cancel();
        }

        let (ended, other) = if is_waiting {
            (waits, went)
        } else {
            (went, waits)
        };
        let ended = super::answered(ended).await.expect_err("ended");

        if !is_told {
            assert!(matches!(ended, CallError::Cancelled(_)), "{at}: {ended:?}");
        } else if is_waiting {
            assert_eq!(
                ended.to_string(),
                "access_token gives no token any more: its connection was let go",
                "{at}"
            );
        } else {
            assert_eq!(
                ended.to_string(),
                "the connection closed before the answer",
                "{at}"
            );
        }

        super::answered(other).await.expect_err("ended");
    }
}

// debugging 9.6: it was not its caller that cancelled it
#[tokio::test]
async fn counts_an_authentication_under_way_as_its_connection_closes_or_as_its_router_is_disposed_of_as_closed()
 {
    for is_disposed in [false, true] {
        let registry = registry();
        let scripted = authenticated_by_token(&registry);
        let waiting = call_of(&scripted, request_of((None, super::TIMEOUT))).expect("a call");

        while scripted.transport.envelopes().is_empty() {
            scripted.settle().await;
        }

        if is_disposed {
            scripted.router.dispose().await.expect("disposed");
        } else {
            scripted.transport.close_connection();
        }

        super::answered(waiting).await.expect_err("ended");
        assert!(
            counts_of(&registry)
                .iter()
                .any(|line| line.contains("0/authenticate")
                    && line.contains("rpc_status_code=\"closed\"} 1")),
            "disposed {is_disposed}"
        );
    }
}

// spec 9.1; debugging 9.3
#[tokio::test]
async fn a_call_whose_signal_had_ended_as_it_was_made_is_refused_behind_a_programmer_s_error_and_counts_nothing()
 {
    let registry = registry();
    let ended = CancellationToken::new();

    ended.cancel();

    let scripted = counted(&registry);
    let made = |credential: Option<RequestCredential>| {
        let mut request = request_of((None, super::TIMEOUT));

        request.options.signal = Some(ended.clone());
        request.options.credential = credential;

        call_of(&scripted, request)
    };

    // a credential no header of its request holds, whatever its payload
    let long = core::iter::repeat_n('a', 1_005).collect::<String>();
    let refused = made(Some(RequestCredential::Jwt(long))).expect("a call");

    assert!(matches!(
        super::answered(refused).await,
        Err(CallError::Refused(_))
    ));
    assert!(matches!(
        super::answered(made(None).expect("a call")).await,
        Err(CallError::Cancelled(_))
    ));
    scripted.clock.advance(Duration::from_secs(5)).await;
    assert!(scripted.transport.envelopes().is_empty(), "unsent");
    assert!(counts_of(&registry).is_empty(), "no call");
}

// spec 9.1
#[tokio::test]
async fn a_client_s_call_that_names_a_notification_its_router_does_not_hold_fails_as_disposed_once_its_router_was()
 {
    let scripted = Scripted::new();
    let subscribing = || RouterRequest {
        subscribes: Some(Notified::of(echo()).like()),
        ..request_of((None, super::TIMEOUT))
    };

    assert!(
        scripted
            .router
            .request(Bytes::new(), subscribing())
            .expect_err("held by no router")
            .message()
            .contains("is not the notification this router holds")
    );

    let disposed = scripted.router.dispose();
    let call = scripted
        .router
        .request(Bytes::new(), subscribing())
        .expect("a call");

    assert_eq!(
        super::answered(call)
            .await
            .expect_err("disposed")
            .to_string(),
        "the router was disposed"
    );
    disposed.await.expect("disposed");
    assert!(scripted.transport.envelopes().is_empty(), "unsent");
}

// debugging 9.6, 9.7
#[tokio::test]
async fn counts_a_call_to_a_client_not_open_by_its_transport_state_error_before_the_open_and_closed_after_it()
 {
    use crate::transport::ReadyState;

    let registry = registry();
    let scripted = counted(&registry);
    let mut failures = Vec::new();

    for ready in [
        ReadyState::Uninitialized,
        ReadyState::Connecting,
        ReadyState::Open,
        ReadyState::Closing,
        ReadyState::Closed,
        ReadyState::Reconnecting,
    ] {
        scripted.transport.ready_as(ready);

        if ready == ReadyState::Open {
            scripted
                .transport
                .send_as(Sending::Error(crate::transport::refused_unless_open(ready)));
        }
        let call = call_of(&scripted, request_of((None, super::TIMEOUT))).expect("a call");

        failures.push(match super::answered(call).await {
            Err(CallError::ReadyState(refusal)) => format!("ready state {}", refusal.got().name()),
            Err(CallError::Disconnected(reason)) => format!("disconnected: {reason}"),
            other => panic!("refused, not {other:?}"),
        });
    }

    scripted.settle().await;

    // * before its open, its ready state's refusal; once its state is a close's, a disconnection
    assert_eq!(
        failures,
        [
            "ready state UNINITIALIZED",
            "ready state CONNECTING",
            "disconnected: the transport client lost its connection, not open",
            "disconnected: the transport client is closing, not open",
            "disconnected: the transport client is closed, not open",
            "disconnected: the transport client is reconnecting, not open",
        ],
        "each by its state"
    );
    assert_eq!(
        echo_counts_of(&registry),
        [
            made_of("handled_total{error_type=\"closed\",rpc_status_code=\"closed\"} 4"),
            made_of("handled_total{error_type=\"error\",rpc_status_code=\"error\"} 2"),
            made_of("started_total{} 6"),
            made_of("duration_seconds_count{error_type=\"closed\",rpc_status_code=\"closed\"} 4"),
            made_of("duration_seconds_count{error_type=\"error\",rpc_status_code=\"error\"} 2"),
        ],
        "error before the open, closed after it"
    );
    // * the scripted transport records a send before it returns its refusal
    assert_eq!(
        scripted.transport.sent().len(),
        1,
        "the open state reaches send"
    );
}

// debugging 9.1.6, 10.2, 10.3.3
#[tokio::test]
async fn counts_a_notification_heard_under_a_subscription_it_holds_and_a_subscription_dropped_at_this_end_by_the_failure_that_ends_it_or_with_its_connection_never_by_its_own_cancel()
 {
    let registry = registry();
    let scripted = counted(&registry);
    let notification = Notified::new(None);
    let other = Notified::of(Procedure {
        procedure_id: 2,
        procedure_name: "other".to_owned(),
        procedure_kind: Some(ProcedureKind::Notifies),
        ..echo()
    });

    // answered, its subscription hears a notification; one under no subscription is reported
    let subscribing = scripted
        .subscribe((&notification.like(), super::TIMEOUT))
        .await;

    scripted.transport.deliver(&result_of(1, None));
    super::answered(subscribing).await.expect("subscribed");
    scripted.transport.deliver(&notification_of(1, 5));
    scripted.transport.deliver(&notification_of(9, 5));
    scripted.settle().await;

    // a failure on its call id once answered drops it, by its code
    scripted
        .transport
        .deliver(&failure_of(1, (ProtocolCode::CAPACITY_EXCEEDED, None)));
    scripted.settle().await;

    // subscribed again, its own cancel drops nothing
    let again = scripted
        .subscribe((&notification.like(), super::TIMEOUT))
        .await;

    scripted.transport.deliver(&result_of(3, None));
    super::answered(again).await.expect("subscribed again");
    scripted
        .router
        .unregister_notification(
            &notification.like(),
            &UnregisterNotificationOptions::default(),
        )
        .await;

    // and again, a close drops it as closed; a subscription not yet answered, none
    let last = scripted
        .subscribe((&notification.like(), super::TIMEOUT))
        .await;

    scripted.transport.deliver(&result_of(5, None));
    super::answered(last)
        .await
        .expect("subscribed a third time");

    let _unanswered = scripted.subscribe((&other.like(), super::TIMEOUT)).await;

    scripted.transport.close_connection();
    scripted.settle().await;

    assert_eq!(
        codes_of(&locked(&scripted.errors)),
        ["SUBSCRIPTION_UNKNOWN"],
        "the stray reported"
    );
    assert_eq!(
        counts_of(&registry)
            .into_iter()
            .filter(|line| line.starts_with("bead_notifications_")
                || line.starts_with("bead_client_subscriptions_"))
            .collect::<Vec<_>>(),
        [
            "bead_client_subscriptions_dropped_total{rpc_method=\"2/echo\",error_type=\"CAPACITY_EXCEEDED\",rpc_status_code=\"CAPACITY_EXCEEDED\"} 1",
            "bead_client_subscriptions_dropped_total{rpc_method=\"2/echo\",error_type=\"closed\",rpc_status_code=\"closed\"} 1",
            "bead_notifications_heard_total{rpc_method=\"2/echo\"} 1",
        ],
        "one heard, two dropped"
    );
}

// a clock whose monotonic reading moves by 100 µs, as a browser's does, over a finer one
#[derive(Debug)]
struct Coarse {
    fine: Arc<SteppingClock>,
}

impl Clock for Coarse {
    fn monotonic(&self) -> Duration {
        let fine = self.fine.monotonic().as_micros();

        let step = fine.checked_rem(100).unwrap_or_default();

        Duration::from_micros(u64::try_from(fine.saturating_sub(step)).unwrap_or(u64::MAX))
    }

    fn wall(&self) -> std::time::SystemTime {
        self.fine.wall()
    }

    fn arm(
        &self,
        schedule: Schedule,
        callback: TimerCallback,
    ) -> Result<Arc<dyn Timer>, crate::failures::errors::ProgrammerError> {
        self.fine.arm(schedule, callback)
    }

    fn activity(&self) -> Option<Arc<crate::testing::Activity>> {
        self.fine.activity()
    }
}

// µs written us, an identifier being ASCII alone
// debugging 11.4
#[tokio::test]
async fn observes_a_call_on_a_clock_whose_monotonic_reading_moves_by_100_us_as_a_browser_s_does_as_0_or_100_us()
 {
    let registry = registry();
    let fine = SteppingClock::new(super::january_first());
    let coarse: SharedClock = Arc::new(Coarse {
        fine: Arc::clone(&fine),
    });
    let transport = crate::testing::scripted::ScriptedClient::new(Arc::clone(&coarse));
    let carried: Arc<dyn crate::transport::RouterClientTransport> =
        Arc::<crate::testing::scripted::ScriptedClient>::clone(&transport);
    let options = RouterClientOptions {
        metrics_registry: Some(registry.clone()),
        ..RouterClientOptions::default()
    };

    let router =
        crate::router::client::RouterClient::new(carried, &options).expect("a router built");
    let series = router.declare_requester(&echo()).expect("echo declared");

    // a call of 30 µs, from where the clock is now
    for (call_id, before) in [(1, 0), (3, 50)] {
        fine.advance(Duration::from_micros(before)).await;

        let answering = router
            .request(
                Bytes::new(),
                RouterRequest {
                    series: series.clone(),
                    ..request_of((None, super::TIMEOUT))
                },
            )
            .expect("echo called");

        fine.settle().await;
        fine.advance(Duration::from_micros(30)).await;
        transport.deliver(&result_of(call_id, None));
        super::answered(answering).await.expect("echo answered");
        fine.settle().await;
    }

    let text = registry.exposition().text;
    let lines: Vec<&str> = text.split('\n').collect();

    assert_eq!(
        lines
            .iter()
            .filter(|line| (line.starts_with("bead_client_call_")
                || line.starts_with("rpc_client_call_"))
                && line.contains(LABELS)
                && !line.contains("_bucket{")
                && !line.ends_with(" 0"))
            .copied()
            .collect::<Vec<_>>(),
        [
            made_of("handled_total{rpc_status_code=\"OK\"} 2"),
            made_of("started_total{} 2"),
            made_of("duration_seconds_sum{rpc_status_code=\"OK\"} 0.0001"),
            made_of("duration_seconds_count{rpc_status_code=\"OK\"} 2"),
        ],
        "one of 0 µs and one of 100 µs"
    );

    // both calls fall in the 100 µs bucket
    let bucket_of = |le: &str, count: u32| {
        made_of(&format!(
            "duration_seconds_bucket{{rpc_status_code=\"OK\",le=\"{le}\"}} {count}"
        ))
    };

    assert_eq!(
        lines
            .iter()
            .filter(
                |line| line.starts_with("rpc_client_call_duration_seconds_bucket{rpc_system_name=\"bead\",rpc_method=\"2/echo\"")
            )
            .take(5)
            .map(|line| (*line).to_owned())
            .collect::<Vec<_>>(),
        [
            bucket_of("0.0001", 2),
            bucket_of("0.00025", 2),
            bucket_of("0.0005", 2),
            bucket_of("0.001", 2),
            bucket_of("0.0025", 2)
        ],
        "its buckets"
    );
}

#[tokio::test]
async fn tells_each_envelope_out_and_in_with_its_connection_server_its_header_and_never_its_session_token()
 {
    client_trace().await;
}

#[tokio::test]
async fn tells_each_envelope_out_and_in_with_its_connection_server_a_copy_of_its_header_and_never_its_session_token()
 {
    client_trace().await;
}
