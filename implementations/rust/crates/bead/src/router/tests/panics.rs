//! What the application's code a router calls within its turn panics (decision 0044): a hook's or
//! a transport's send's, its own call's throw, the router answering the next, as the other sides'
//! writers take a send that throws; and any other, the last resort, ending the router at once, each
//! call it waits on failed with that panic for its reason, no later call left stranded.

use core::fmt;
use core::sync::atomic::{AtomicBool, Ordering};
use core::time::Duration;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use super::server::{first, request_of};
use super::{Handed, Scripted, answer, keeping, locked, request_of as call_of, result_of};
use crate::envelope::constants::EnvelopeKind;
use crate::failures::errors::CallError;
use crate::router::client::{RouterClient, RouterClientOptions};
use crate::router::types::{RouterAnswer, RouterError, RouterRequest};
use crate::runtime::clock::{Clock, Schedule, SharedClock, Timer, TimerCallback};
use crate::testing::SteppingClock;
use crate::testing::pair::echo;
use crate::testing::scripted::{ScriptedClient, Sending};

// the words of a call's error, its kind first
fn said(outcome: &Result<crate::router::types::RouterResult, CallError>) -> String {
    match outcome {
        Ok(_) => "answered".to_owned(),
        Err(CallError::Other(error)) => format!("other: {error}"),
        Err(CallError::Disconnected(reason)) => format!("disconnected: {reason}"),
        Err(error) => format!("{error:?}"),
    }
}

// a call to echo, its hooks set by `hooked`
fn call_with<H: FnOnce(&mut RouterRequest)>(
    scripted: &Scripted,
    hooked: H,
) -> crate::router::server::Call {
    let mut request = call_of((None, super::TIMEOUT));

    hooked(&mut request);
    scripted
        .router
        .request(Bytes::from_static(b"hi"), request)
        .expect("a call")
}

// a call to echo, of no hook
fn call(scripted: &Scripted) -> crate::router::server::Call {
    call_with(scripted, |_request| {})
}

// decision 0044: a hook is the application's code its router calls within its turn; what it panics
// fails its own call, as a hook that throws rejects its call on the TypeScript side: a call-id hook's
// before anything of it goes, a hand-off hook's as a timeout ends its call, the peer told to cancel
// it; a hook is told its send refused only while its call waits
#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "a twin plays its sentence whole, as the other sides' twins do"
)]
async fn a_hook_that_panics_fails_its_own_call_and_the_router_answers_the_next() {
    let scripted = Scripted::new();
    let pending = async || {
        scripted
            .router
            .gauges()
            .await
            .expect("distinct counts")
            .counts
            .get("pendingCalls")
            .copied()
    };
    let broken = call_with(&scripted, |request| {
        request.on_call_id = Some(Box::new(|_call_id| {
            panic!("this hook breaks, on purpose");
        }));
    });

    scripted.settle().await;

    assert_eq!(
        said(&super::answered(broken).await),
        "other: a hook panicked: this hook breaks, on purpose",
        "its own call failed with its panic"
    );
    assert!(
        scripted.transport.envelopes().is_empty(),
        "nothing of it went out"
    );
    assert_eq!(pending().await, Some(0), "nothing of the call is kept");

    let told: Arc<Mutex<Vec<bool>>> = Arc::default();
    let telling = Arc::clone(&told);
    let handed = call_with(&scripted, |request| {
        request.on_sent = Some(Box::new(move |is_sent| {
            locked(&telling).push(is_sent);
            panic!("this hook breaks too");
        }));
    });

    scripted.settle().await;

    assert_eq!(
        said(&super::answered(handed).await),
        "other: a hook panicked: this hook breaks too",
        "a call whose hand-off hook panics fails alike"
    );

    let (kind, call_id) = scripted.transport.calls()[0];

    assert_eq!(
        scripted.transport.calls(),
        [(kind, call_id), (EnvelopeKind::Cancel, call_id)],
        "gone out, then ended by its hook as a timeout ends it: the peer told to cancel it"
    );
    assert_eq!(kind, EnvelopeKind::Request);
    assert_eq!(*locked(&told), [true]);
    assert_eq!(pending().await, Some(0), "the call forgotten");

    // a hook that panics as its transport then refuses the send: told nothing more, the call failed
    // by the hook's panic
    let released = CancellationToken::new();

    scripted.transport.send_as(Sending::Waiting {
        released: released.clone(),
        outcome: Err(RouterError::Other(Arc::new(std::io::Error::other(
            "the transport refuses it",
        )))),
    });
    locked(&told).clear();

    let telling = Arc::clone(&told);
    let transport = Arc::clone(&scripted.transport);
    let refused = call_with(&scripted, |request| {
        request.on_sent = Some(Box::new(move |is_sent| {
            locked(&telling).push(is_sent);
            // the request's send held, to be refused; the cancel's taken
            transport.send_as(Sending::Taken);
            panic!("this hook breaks, on purpose");
        }));
    });

    scripted.settle().await;

    let (_, call_id) = scripted.transport.calls()[2];

    assert_eq!(
        scripted.transport.calls()[2..],
        [
            (EnvelopeKind::Request, call_id),
            (EnvelopeKind::Cancel, call_id)
        ],
        "gone out, then cancelled"
    );

    released.cancel();
    scripted.settle().await;

    assert_eq!(*locked(&told), [true], "told nothing more");
    assert_eq!(
        said(&super::answered(refused).await),
        "other: a hook panicked: this hook breaks, on purpose",
        "the call failed by the hook's panic"
    );

    // a hook told its send refused while its call waits, that panics: its panic is the call's
    // failure
    scripted
        .transport
        .send_as(Sending::Rejected("the transport refuses it".to_owned()));
    locked(&told).clear();

    let telling = Arc::clone(&told);
    let thrown = call_with(&scripted, |request| {
        request.on_sent = Some(Box::new(move |is_sent| {
            locked(&telling).push(is_sent);

            assert!(is_sent, "this hook breaks, on purpose");
        }));
    });

    scripted.settle().await;

    assert_eq!(
        said(&super::answered(thrown).await),
        "other: a hook panicked: this hook breaks, on purpose",
        "the hook's panic is the call's failure"
    );
    assert_eq!(*locked(&told), [true, false]);

    scripted.transport.send_as(Sending::Taken);

    let next = call(&scripted);

    scripted.settle().await;

    let (_, call_id) = *scripted.transport.calls().last().expect("the next sent");

    scripted.transport.deliver(&result_of(call_id, None));

    assert_eq!(
        said(&super::answered(next).await),
        "answered",
        "the router answers the next"
    );
    assert!(
        scripted.codes().is_empty(),
        "nothing reported: {:?}",
        scripted.codes()
    );
}

// spec 15.1, decision 0044: a send that panics is the transport's throw, as the other sides'
// writers take one: undone, and its call failed with it
#[tokio::test]
async fn a_request_whose_send_panics_fails_as_its_transport_s_throw_would_and_the_router_answers_the_next()
 {
    for panicking in [
        Sending::Panicked("the transport breaks".to_owned()),
        Sending::PanickedLater("the transport breaks later".to_owned()),
    ] {
        let scripted = Scripted::new();
        let words = match &panicking {
            Sending::Panicked(words) | Sending::PanickedLater(words) => words.clone(),
            Sending::Taken
            | Sending::Thrown(_)
            | Sending::Rejected(_)
            | Sending::Error(_)
            | Sending::Waiting { .. } => String::new(),
        };

        scripted.transport.send_as(panicking);

        let broken = call(&scripted);

        scripted.settle().await;

        assert_eq!(
            said(&super::answered(broken).await),
            format!("other: a transport panicked: {words}"),
            "its call failed with the panic its transport stands for"
        );

        scripted.transport.send_as(Sending::Taken);

        let next = call(&scripted);

        scripted.settle().await;

        let (_, call_id) = *scripted.transport.calls().last().expect("the next sent");

        scripted.transport.deliver(&result_of(call_id, None));

        assert_eq!(
            said(&super::answered(next).await),
            "answered",
            "the router answers the next"
        );
        assert!(
            scripted.codes().is_empty(),
            "its caller heard it alone: {:?}",
            scripted.codes()
        );
    }
}

// spec 9.0, 15.1: the twin of `free_the_call_of_an_answer_that_could_not_go_out_so_its_call_id_
// opens_again`, its transport panicking where that one's throws
#[tokio::test]
async fn an_answer_whose_send_panics_fails_as_its_transport_s_throw_would_and_its_call_id_opens_again()
 {
    let handed = Handed::default();
    let served = super::serving(crate::router::core::Handler {
        resolve: keeping((&handed, None)),
        admit: None,
        maximum_payload_bytes: None,
        forwards_credentials: false,
        notifies: false,
    });

    served
        .transport
        .deliver(&request_of((1, &echo(), "\u{1}")), &first());
    served.settle().await;
    served.transport.send_as((
        &first(),
        Sending::Panicked("the transport breaks".to_owned()),
    ));

    let answerer = Arc::clone(&locked(&handed)[0].answerer);
    let refused = answerer
        .respond(RouterAnswer::Result(Bytes::from_static(&[1])))
        .await;

    assert!(
        matches!(&refused, Err(CallError::Other(error))
            if error.to_string() == "a transport panicked: the transport breaks"),
        "the transport's panic reaches the answerer: {refused:?}"
    );

    served.transport.send_as((&first(), Sending::Taken));
    served
        .transport
        .deliver(&request_of((1, &echo(), "\u{2}")), &first());
    served.settle().await;
    answer(&handed, (1, b"2")).await;
    served.settle().await;

    assert_eq!(
        locked(&handed)
            .iter()
            .map(|props| props.header.call_id)
            .collect::<Vec<_>>(),
        [1, 1],
        "the failed answer frees the call id"
    );
    assert_eq!(
        served.sent_since(),
        ["first result 1 \u{1}", "first result 1 2"],
        "the replacement answered"
    );
    assert!(
        served.reported().is_empty(),
        "the answer's caller hears the failure alone"
    );
}

/// A clock that breaks as it arms its next timer once told to: an application's clock, called
/// within a router's turn.
pub(super) struct Breaking {
    pub(super) clock: Arc<SteppingClock>,
    pub(super) breaks: AtomicBool,
}

impl fmt::Debug for Breaking {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Breaking").finish_non_exhaustive()
    }
}

impl Clock for Breaking {
    fn monotonic(&self) -> Duration {
        self.clock.monotonic()
    }

    fn wall(&self) -> SystemTime {
        self.clock.wall()
    }

    fn arm(
        &self,
        schedule: Schedule,
        callback: TimerCallback,
    ) -> Result<Arc<dyn Timer>, crate::failures::errors::ProgrammerError> {
        // * once: the panic of one turn, what follows it arming its timers as ever
        assert!(
            !self.breaks.swap(false, Ordering::SeqCst),
            "this clock breaks, on purpose"
        );

        self.clock.arm(schedule, callback)
    }

    fn activity(&self) -> Option<Arc<crate::testing::Activity>> {
        self.clock.activity()
    }
}

// decision 0044: a panic within a turn other than at a site the spec lets throw leaves its state
// half changed, with nothing to undo it: its router ends at once, each call it waits on failed now
// with that panic for its reason, the panic reported, and a call made after refused at once, on the
// thread that ran the turn too
#[tokio::test]
async fn a_turn_that_panics_ends_its_router_failing_each_call_it_waits_on_with_that_panic_and_strands_no_later_call()
 {
    let clock = Arc::new(Breaking {
        clock: SteppingClock::new(super::january_first()),
        breaks: AtomicBool::new(false),
    });
    let shared: SharedClock = Arc::<Breaking>::clone(&clock);
    let transport = ScriptedClient::new(shared);
    let carried: Arc<dyn crate::transport::RouterClientTransport> =
        Arc::<ScriptedClient>::clone(&transport);
    let router =
        RouterClient::new(carried, &RouterClientOptions::default()).expect("a router built");
    let reported: Arc<Mutex<Vec<String>>> = Arc::default();
    let hearing = Arc::clone(&reported);

    router.on_error(Arc::new(move |error: &RouterError| {
        locked(&hearing).push(error.to_string());
    }));

    let request = || {
        router
            .request(Bytes::from_static(b"hi"), call_of((None, super::TIMEOUT)))
            .expect("a call")
    };
    let waiting = request();

    clock.clock.settle().await;
    clock.breaks.store(true, Ordering::SeqCst);

    // * its timer armed within its turn, on a clock that breaks
    let breaking = request();

    clock.clock.settle().await;

    let reason = "disconnected: a turn of the router's panicked: this clock breaks, on purpose";

    assert_eq!(
        said(&super::answered(waiting).await),
        reason,
        "the call it waited on failed now, with the panic for its reason"
    );
    assert_eq!(
        said(&super::answered(breaking).await),
        reason,
        "the call whose turn panicked too"
    );
    assert_eq!(
        *locked(&reported),
        ["a turn of the router's panicked: this clock breaks, on purpose"],
        "the panic reported"
    );

    // * on this one thread, the turn's: refused at once, never stranded
    let later = request();

    assert_eq!(
        said(&super::answered(later).await),
        "disconnected: the router was disposed",
        "a call made after refused at once"
    );
    assert_eq!(
        router.gauges().await.expect("distinct counts"),
        crate::router::types::Gauges::default(),
        "its owner gone"
    );
}

#[tokio::test]
async fn keeps_the_result_of_a_subscription_answered_before_a_later_turn_panics() {
    let scripted = Scripted::new();
    let notification = super::client::Notified::new(Some(4));
    let subscribing = scripted
        .subscribe((&notification.like(), super::TIMEOUT))
        .await;
    let transport = Arc::clone(&scripted.transport);
    let owner = scripted.router.owner().clone();
    scripted
        .router
        .owner()
        .run(move |_| {
            transport.deliver(&result_of(1, None));
            owner.offer(Box::new(|_| panic!("a later turn breaks")));
        })
        .await
        .expect("the result precedes the failing turn");
    super::answered(subscribing)
        .await
        .expect("the completed call keeps its result");
    scripted.settle().await;
    assert_eq!(
        scripted.codes(),
        ["a turn of the router's panicked: a later turn breaks"]
    );
}

// spec 13.11; decision 0044: the twin of "answers a verifier that throws at once PROCEDURE_FAILED,
// and reports it as one that rejects, never SESSION_REQUIRED", a throw at once a panic as it is
// called, and one its future panics with alike
#[tokio::test]
async fn answers_a_verifier_that_throws_at_once_procedure_failed_and_reports_it_as_one_that_rejects_never_session_required()
 {
    let verify: crate::credentials::ElsewhereVerifier = Arc::new(|request, _signal| {
        let carried = request.carried;
        assert!(carried != "throws", "this verifier throws");

        Box::pin(async move {
            assert!(carried != "panics", "this verifier panics as it is awaited");

            Err::<Option<crate::credentials::ElsewhereSession>, _>("this verifier rejects".into())
        })
    });
    let served = super::server::Served::new(&crate::router::server::RouterServerOptions {
        credentials: Some(crate::credentials::Credentials {
            verify: Some(verify),
            ..crate::credentials::Credentials::default()
        }),
        ..crate::router::server::RouterServerOptions::default()
    });

    served
        .services
        .get_request_resolver(
            &echo(),
            crate::service::manager::RequestResolverDependencies::new(
                crate::envelope::payloads::RawCodec,
                crate::envelope::payloads::RawCodec,
            ),
        )
        .expect("echo resolved")
        .on(
            Arc::new(
                |request,
                 response: crate::service::manager::Response<
                    crate::envelope::payloads::RawCodec,
                >| { response.answer(request.payload) },
            ),
        )
        .expect("echo registered");
    served.transport.open(&first(), true);

    for (call_id, carried) in [(1, "throws"), (3, "rejects"), (5, "panics")] {
        served.transport.deliver_message(
            &crate::router::types::TransportMessage {
                data: crate::testing::scripted::bytes_of(&crate::envelope::Envelope::Request {
                    header: crate::envelope::RequestHeader {
                        credential: Some(crate::envelope::Credential::Elsewhere),
                        ..super::request_header_of(call_id)
                    },
                    payload: Bytes::new(),
                }),
                credential: Some(carried.to_owned()),
                ..crate::router::types::TransportMessage::default()
            },
            &first(),
        );
    }

    served.settle().await;

    assert_eq!(
        served.sent_since(),
        [
            "first failure 1 PROCEDURE_FAILED",
            "first failure 3 PROCEDURE_FAILED",
            "first failure 5 PROCEDURE_FAILED"
        ],
        "each answered PROCEDURE_FAILED, never SESSION_REQUIRED"
    );
    assert_eq!(
        served.reported(),
        [
            "a verifier panicked: this verifier throws first",
            "this verifier rejects first",
            "a verifier panicked: this verifier panics as it is awaited first"
        ],
        "each reported, with its connection"
    );
}
