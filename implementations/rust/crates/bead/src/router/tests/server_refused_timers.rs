//! A server's router on a clock that refuses a timer: what the timer was to bound ends, or keeps
//! the timer it had, and the refusal is reported with its connection (decision 0011).

use core::time::Duration;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use super::server::{
    Served, counted_of, counted_options, first, news, registry, request_of, second, subscribing_of,
};
use super::server_jwt_calls::{AUDIENCE, ISSUER, jwk, jwt_with_kid};
use super::{answered, cancel_of, locked, options_of, result_of};
use crate::credentials::admissions::BeforeRequest;
use crate::credentials::jwt_verifier::{JwtAlgorithm, JwtKey};
use crate::credentials::{Credentials, ElsewhereSession};
use crate::envelope::constants::{EnvelopeKind, ProcedureKind, ProtocolCode, RouterSide};
use crate::envelope::payloads::TextCodec;
use crate::envelope::{
    ChunkHeader, Credential, CreditHeader, Envelope, EnvelopeHeader, RequestHeader, ResultHeader,
};
use crate::failures::errors::{CallError, ProgrammerError, ResolverError};
use crate::router::client::{RouterClient, RouterClientOptions};
use crate::router::core::Handler;
use crate::router::parts::Placement;
use crate::router::relay::{DestinationOptions, RelayOptions, RelayTarget};
use crate::router::server::{Call, RouterServerOptions};
use crate::router::types::{
    NotifyRequest, RequestCredential, RouterAnswer, RouterLimitsOptions, SessionIdentifier, Signal,
    TransportMessage,
};
use crate::runtime::clock::{Clock, Schedule, SharedClock, Timer, TimerCallback};
use crate::runtime::duration::{LONGEST_TIMER, NEVER};
use crate::service::identity::Procedure;
use crate::service::manager::{RequestResolverDependencies, Response};
use crate::testing::SteppingClock;
use crate::testing::pair::echo;
use crate::testing::scripted::{ScriptedClient, ScriptedServer, bytes_of};
use crate::{NotificationResolverDependencies, RouterRequest};

const REFUSAL: &str = "the clock refuses this timer";
const REPORTED: &str = "the clock refuses this timer first";
const START: i64 = 1_767_225_600;
const BOUNDED: Duration = Duration::from_secs(61);
const BUDGET_WAIT: Duration = Duration::from_secs(15);
const INACTIVITY: Duration = Duration::from_secs(30);
const TICK: Duration = Duration::from_millis(1);
const TOTAL: u64 = 5_000;
// a full chunk's payload
const CHUNK: u64 = 1_024 - 16;
const BROKE: &str = "a transport panicked: the transport broke first";
const THREW: &str = "a transport panicked: the transport broke";

type Refuses = Box<dyn Fn(Duration) -> bool + Send + Sync>;

// a stepping clock that refuses each timer the test says
struct Picky {
    clock: Arc<SteppingClock>,
    refuses: Mutex<Refuses>,
}

impl core::fmt::Debug for Picky {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter.debug_struct("Picky").finish_non_exhaustive()
    }
}

impl Clock for Picky {
    fn monotonic(&self) -> Duration {
        self.clock.monotonic()
    }

    fn wall(&self) -> std::time::SystemTime {
        self.clock.wall()
    }

    fn arm(
        &self,
        schedule: Schedule,
        callback: TimerCallback,
    ) -> Result<Arc<dyn Timer>, ProgrammerError> {
        if let Schedule::Once(delay) = schedule
            && locked(&self.refuses)(delay)
        {
            return Err(ProgrammerError::new(REFUSAL));
        }

        self.clock.arm(schedule, callback)
    }

    fn activity(&self) -> Option<Arc<crate::testing::Activity>> {
        self.clock.activity()
    }
}

// a router on that clock, its first connection open, an ELSEWHERE read as "id:milliseconds from the
// start", its data what was carried
struct Refusing {
    served: Served,
    clock: Arc<Picky>,
}

// one transfer of TOTAL fills the budget
fn one_transfer() -> RouterLimitsOptions {
    RouterLimitsOptions {
        buffered_bytes_budget: Some(TOTAL),
        chunk_bytes: Some(1_024),
        maximum_payload_bytes: Some(TOTAL),
        ..RouterLimitsOptions::default()
    }
}

impl Refusing {
    fn new(limits: &RouterLimitsOptions) -> Self {
        let clock = Arc::new(Picky {
            clock: SteppingClock::new(super::january_first()),
            refuses: Mutex::new(Box::new(|_| false)),
        });
        let shared: SharedClock = Arc::<Picky>::clone(&clock);
        let served = Served::on(
            (shared, Arc::clone(&clock.clock)),
            &RouterServerOptions {
                credentials: Some(Credentials {
                    audiences: vec![AUDIENCE.to_owned()],
                    keys: vec![JwtKey {
                        algorithm: JwtAlgorithm::Hs256,
                        issuer: ISSUER.to_owned(),
                        jwk: jwk(),
                    }],
                    verify: Some(Arc::new(|request, _| {
                        let carried = request.carried;
                        Box::pin(async move {
                            let (id, end) = carried.split_once(':').expect("an id and its end");
                            let end = START
                                .saturating_mul(1_000)
                                .saturating_add(end.parse().expect("an end"));

                            Ok(Some(ElsewhereSession {
                                id: id.to_owned(),
                                data: Some(json!(carried)),
                                end: json!(end).as_f64(),
                            }))
                        })
                    })),
                    ..Credentials::default()
                }),
                limits: Some(limits.clone()),
                ..RouterServerOptions::default()
            },
        );

        served.transport.open(&first(), true);

        Self { served, clock }
    }

    fn refuse(&self, refuses: impl Fn(Duration) -> bool + Send + Sync + 'static) {
        *locked(&self.clock.refuses) = Box::new(refuses);
    }

    fn deliver(&self, envelope: &Envelope) {
        self.served.transport.deliver(envelope, &first());
    }

    // a request, or one that opens a subscription, presenting an ELSEWHERE
    fn carry(&self, (envelope, carried): (Envelope, &str)) {
        self.served.transport.deliver_message(
            &TransportMessage {
                data: bytes_of(&presenting((envelope, Credential::Elsewhere))),
                credential: Some(carried.to_owned()),
                ..TransportMessage::default()
            },
            &first(),
        );
    }

    async fn pass(&self, time: Duration) {
        self.served.clock.advance(time).await;
    }

    fn reports(&self) -> usize {
        self.served.reported().len()
    }

    // echo, which `answer` answers
    fn echo(&self, answer: RouterAnswer) {
        self.served
            .router
            .register_resolver((
                &echo(),
                Handler {
                    resolve: Arc::new(move |props| {
                        let answer = answer.clone();

                        Box::pin(async move {
                            props
                                .answerer
                                .respond(answer)
                                .await
                                .map_err(ResolverError::other)
                        })
                    }),
                    admit: None,
                    maximum_payload_bytes: None,
                    forwards_credentials: false,
                    notifies: false,
                },
            ))
            .expect("echo registered");
    }

    // news, which subscribes at once when it says so, then answers: a request of "hold" once released
    fn news(&self, (subscribes, released): (bool, &CancellationToken)) -> Arc<Mutex<Vec<Signal>>> {
        let signals: Arc<Mutex<Vec<Signal>>> = Arc::default();
        let (hearing, released) = (Arc::clone(&signals), released.clone());

        self.served
            .services
            .get_notification_resolver(
                &news(),
                NotificationResolverDependencies::new(
                    RequestResolverDependencies::new(TextCodec, TextCodec),
                    TextCodec,
                ),
            )
            .expect("news resolved")
            .on(Arc::new(move |request, response: Response<TextCodec>| {
                locked(&hearing).push(request.signal);

                let released = released.clone();
                let holds = request.payload == "hold";

                Box::pin(async move {
                    if subscribes {
                        response
                            .register_notification()
                            .await
                            .map_err(ResolverError::other)?;
                    }

                    if holds {
                        released.cancelled().await;
                    }

                    response.answer("ok".to_owned()).await
                })
            }))
            .expect("news registered");

        signals
    }

    // the subscriptions to news a notification reaches
    async fn notified(&self) -> Vec<String> {
        drop(
            self.served
                .router
                .notify(
                    Ok(Bytes::from_static(b"x")),
                    NotifyRequest::new(news().address()),
                )
                .await,
        );
        self.served.settle().await;
        self.served.sent_since()
    }

    async fn counts(&self, names: &[&str]) -> Vec<u64> {
        let gauges = self.served.router.gauges().await.expect("distinct counts");

        names.iter().map(|&name| gauges.counts[name]).collect()
    }

    async fn dispose(self) {
        self.served.router.dispose().await.expect("disposed");
    }
}

fn presenting((envelope, credential): (Envelope, Credential)) -> Envelope {
    let Envelope::Request { header, payload } = envelope else {
        panic!("a request")
    };

    Envelope::Request {
        header: RequestHeader {
            credential: Some(credential),
            ..header
        },
        payload,
    }
}

// a request of news that opens a subscription, whose resolver holds its answer
fn holding(call_id: u32) -> Envelope {
    let Envelope::Request { header, .. } = subscribing_of(call_id) else {
        panic!("a request")
    };

    Envelope::Request {
        header,
        payload: Bytes::from_static(b"hold"),
    }
}

fn zeros(count: u64) -> Bytes {
    Bytes::from(vec![0; usize::try_from(count).expect("a count")])
}

fn placement() -> Placement {
    let served = Served::new(&RouterServerOptions {
        limits: Some(one_transfer()),
        ..RouterServerOptions::default()
    });

    Placement::new(RouterSide::Server, served.router.limits())
}

// the opening of a request's transfer of TOTAL bytes, presenting `credential`
fn opening_of((call_id, credential): (u32, Option<Credential>)) -> Envelope {
    let Envelope::Request { header, .. } = request_of((call_id, &echo(), "")) else {
        panic!("a request")
    };
    let header = RequestHeader {
        credential,
        total: Some(TOTAL),
        ..header
    };
    let payload = zeros(placement().opening_bytes_of(&EnvelopeHeader::Request(header.clone())));

    Envelope::Request { header, payload }
}

// the chunk behind that opening, more to come
fn chunk_of(call_id: u32) -> Envelope {
    let Envelope::Request { payload, .. } = opening_of((call_id, None)) else {
        panic!("a request")
    };

    Envelope::Chunk {
        header: ChunkHeader {
            call_id,
            offset: u64::try_from(payload.len()).expect("a count"),
            is_last: false,
        },
        payload: zeros(1_024 - 16),
    }
}

// the opening of the result's transfer of TOTAL bytes on call id 2
fn result_opening() -> Envelope {
    let header = ResultHeader {
        call_id: 2,
        credential: None,
        total: Some(TOTAL),
    };
    let payload = zeros(placement().opening_bytes_of(&EnvelopeHeader::Result(header.clone())));

    Envelope::Result { header, payload }
}

fn length_of(envelope: &Envelope) -> u64 {
    let (Envelope::Request { payload, .. } | Envelope::Result { payload, .. }) = envelope else {
        panic!("an opening");
    };

    u64::try_from(payload.len()).expect("a count")
}

// the chunks behind that opening
fn result_chunks() -> Vec<Envelope> {
    let mut chunks = Vec::new();
    let mut offset = length_of(&result_opening());

    while offset < TOTAL {
        let length = CHUNK.min(TOTAL.saturating_sub(offset));
        let end = offset.saturating_add(length);

        chunks.push(Envelope::Chunk {
            header: ChunkHeader {
                call_id: 2,
                offset,
                is_last: end == TOTAL,
            },
            payload: zeros(length),
        });
        offset = end;
    }

    chunks
}

// a credit of one chunk behind `opening`
fn credit_of_one_chunk(call_id: u32, opening: &Envelope) -> Envelope {
    Envelope::Credit {
        header: CreditHeader {
            call_id,
            credit_end: length_of(opening).saturating_add(CHUNK),
            paced: false,
        },
    }
}

fn command(served: &Served, (payload, timeout): (Bytes, Duration)) -> Call {
    let mut options = options_of(timeout);
    options.connection_handle = Some(first());

    served
        .router
        .request(payload, RouterRequest::new(echo(), &options))
        .expect("a command")
}

// spec 13.10: at each of the moments a session is first kept, as its resolver subscribes, as its
// answer goes, and as that answer keeps it anew
#[tokio::test]
async fn a_credential_s_session_no_timer_bounds_as_it_is_first_kept_ends_behind_the_answer_the_refusal_reported_with_its_connection()
 {
    for (subscribes, is_ended, refusals) in [(true, false, 2), (false, false, 1), (true, true, 1)] {
        let case = format!("subscribes {subscribes}, ended {is_ended}");
        let refusing = Refusing::new(&RouterLimitsOptions::default());
        let released = CancellationToken::new();

        refusing.news((subscribes, &released));

        if !is_ended {
            refusing.refuse(|delay| delay == BOUNDED);
        }

        refusing.carry((holding(1), "ada:61000"));
        refusing.served.settle().await;

        if is_ended {
            refusing
                .served
                .router
                .end_session(SessionIdentifier::Id {
                    id: "ada".to_owned(),
                })
                .await;
            refusing.refuse(|delay| delay == BOUNDED);
        }

        released.cancel();
        refusing.served.settle().await;

        assert_eq!(
            refusing.served.sent_since(),
            ["first result 1 ok", "first failure 1 SESSION_REQUIRED"],
            "{case}"
        );
        assert_eq!(
            refusing.served.reported(),
            core::iter::repeat_n(REPORTED, refusals).collect::<Vec<_>>(),
            "{case}"
        );
        assert_eq!(refusing.notified().await, Vec::<String>::new(), "{case}");
        assert_eq!(
            refusing
                .counts(&["credentialSessions", "notifiedSubscriptions"])
                .await,
            [0, 0],
            "{case}"
        );
        refusing.dispose().await;
    }
}

// spec 13.10
#[tokio::test]
async fn a_credential_s_session_no_timer_bounds_as_a_cancel_hands_its_place_over_ends_the_cancelled_call_s_signal_aborted()
 {
    let refusing = Refusing::new(&RouterLimitsOptions::default());
    let signals = refusing.news((true, &CancellationToken::new()));

    refusing.carry((holding(1), "ada:61000"));
    refusing.served.settle().await;
    refusing.carry((subscribing_of(3), "ada:61000"));
    refusing.served.settle().await;
    assert_eq!(refusing.served.sent_since(), ["first result 3 ok"]);

    refusing.refuse(|delay| delay == BOUNDED);
    refusing.deliver(&cancel_of(1));
    refusing.served.settle().await;

    assert!(
        locked(&signals)
            .first()
            .expect("the call cancelled")
            .token()
            .is_cancelled()
    );
    assert_eq!(
        refusing.served.sent_since(),
        ["first failure 3 SESSION_REQUIRED"]
    );
    assert_eq!(refusing.served.reported(), [REPORTED]);
    assert_eq!(refusing.notified().await, Vec::<String>::new());
    refusing.dispose().await;
}

// spec 13.10: a JWT's data is that of the token whose end the session keeps
#[tokio::test]
async fn a_renewal_whose_timer_its_clock_refuses_is_answered_and_leaves_the_session_its_end_its_timer_and_a_jwt_s_data()
 {
    for is_jwt in [false, true] {
        let refusing = Refusing::new(&RouterLimitsOptions::default());
        // a token's end is its `exp` and the minute of leeway
        let present = |envelope: Envelope, seconds: i64| {
            if is_jwt {
                let exp = START.saturating_add(seconds).saturating_sub(60);
                let token = jwt_with_kid(&json!({"exp": exp}), "set-key");

                refusing.deliver(&presenting((envelope, Credential::Jwt(Bytes::from(token)))));
            } else {
                refusing.carry((envelope, &format!("ada:{}", seconds.saturating_mul(1_000))));
            }
        };
        let read: Arc<Mutex<Vec<(serde_json::Value, i64)>>> = Arc::default();
        let reading = async || {
            let hearing = Arc::clone(&read);
            let mut request = NotifyRequest::new(news().address());

            request.filter = Some(Arc::new(move |subscriber| {
                let session = subscriber.session.as_ref().expect("its session");
                let data = session.data.clone().expect("its data");
                let data = data.get("exp").cloned().unwrap_or(data);
                let end = session.end.expect("its end");

                locked(&hearing).push((data, end.saturating_sub(START.saturating_mul(1_000))));
                false
            }));
            refusing
                .served
                .router
                .notify(Ok(Bytes::new()), request)
                .await
                .expect("a filter read");
        };

        refusing.news((false, &CancellationToken::new()));
        refusing.echo(RouterAnswer::Result(Bytes::from_static(b"ok")));
        present(subscribing_of(1), 100);
        refusing.served.settle().await;
        refusing.refuse(|delay| delay == Duration::from_secs(200));
        present(request_of((3, &echo(), "")), 200);
        refusing.served.settle().await;

        assert_eq!(
            refusing.served.sent_since(),
            ["first result 1 ok", "first result 3 ok"],
            "{is_jwt}"
        );
        assert_eq!(refusing.served.reported(), [REPORTED], "{is_jwt}");
        reading().await;
        present(request_of((5, &echo(), "")), 150);
        refusing.served.settle().await;
        refusing.served.sent_since();
        reading().await;

        let expected = if is_jwt {
            [
                (json!(START.saturating_add(40)), 100_000),
                (json!(START.saturating_add(90)), 150_000),
            ]
        } else {
            [
                (json!("ada:200000"), 100_000),
                (json!("ada:150000"), 150_000),
            ]
        };

        assert_eq!(*locked(&read), expected);
        refusing
            .pass(Duration::from_secs(150).saturating_sub(TICK))
            .await;
        assert_eq!(refusing.served.sent_since(), Vec::<String>::new());
        refusing.pass(TICK).await;
        assert_eq!(
            refusing.served.sent_since(),
            ["first failure 1 SESSION_REQUIRED"],
            "{is_jwt}"
        );
        refusing.dispose().await;
    }
}

// the first step's timer runs on at a renewal refused, and ends the session
#[tokio::test]
async fn a_renewal_whose_timer_its_clock_refuses_ends_the_session_at_the_end_it_had_and_one_whose_next_step_it_refuses_ends_then()
 {
    for is_step in [false, true] {
        let refusing = Refusing::new(&RouterLimitsOptions::default());
        let (carried, armed) = if is_step {
            ("ada:2592000000", LONGEST_TIMER)
        } else {
            ("ada:61000", BOUNDED)
        };

        refusing.news((false, &CancellationToken::new()));
        refusing.echo(RouterAnswer::Result(Bytes::from_static(b"ok")));
        refusing.carry((subscribing_of(1), carried));
        refusing.served.settle().await;
        refusing.refuse(|_| true);

        let answers: &[&str] = if is_step {
            &["first result 1 ok"]
        } else {
            refusing.carry((request_of((3, &echo(), "")), "ada:121000"));
            &["first result 1 ok", "first result 3 ok"]
        };

        refusing.served.settle().await;
        refusing.pass(armed.saturating_sub(TICK)).await;
        assert_eq!(refusing.served.sent_since(), answers, "{is_step}");
        refusing.pass(TICK).await;
        assert_eq!(
            refusing.served.sent_since(),
            ["first failure 1 SESSION_REQUIRED"],
            "{is_step}"
        );
        assert_eq!(refusing.served.reported(), [REPORTED], "{is_step}");
        assert_eq!(refusing.notified().await, Vec::<String>::new());
        refusing.dispose().await;
    }
}

// spec 9.0: a failure of its own, so PROCEDURE_FAILED
#[tokio::test]
async fn a_request_s_transfer_whose_timer_its_clock_refuses_is_answered_procedure_failed_and_holds_nothing()
 {
    for moment in [
        "opening",
        "opening under a credential",
        "waiting",
        "admitted",
    ] {
        let refusing = Refusing::new(&one_transfer());
        let is_held = matches!(moment, "waiting" | "admitted");
        let refused = if is_held { 3 } else { 1 };

        refusing.echo(RouterAnswer::Result(Bytes::from_static(b"unreached")));

        if is_held {
            refusing.deliver(&opening_of((1, None)));
            refusing.served.settle().await;
            refusing.served.sent_since();
        }

        if moment == "admitted" {
            refusing.deliver(&opening_of((3, None)));
            refusing.served.settle().await;
        }

        // the wait for the budget is half the inactivity
        let waits = moment == "waiting";

        refusing.refuse(move |delay| delay == if waits { BUDGET_WAIT } else { INACTIVITY });

        if moment == "admitted" {
            refusing.deliver(&cancel_of(1));
        } else if moment == "opening under a credential" {
            refusing.carry((opening_of((1, Some(Credential::Elsewhere))), "ada:61000"));
        } else {
            refusing.deliver(&opening_of((refused, None)));
        }

        refusing.served.settle().await;
        assert_eq!(
            refusing.served.sent_since(),
            [format!("first failure {refused} PROCEDURE_FAILED")],
            "{moment}"
        );
        // the calls abandoned have the same timer, each refusal told
        assert_eq!(
            refusing.served.reported(),
            core::iter::repeat_n(REPORTED, if moment == "admitted" { 3 } else { 1 })
                .collect::<Vec<_>>(),
            "{moment}"
        );

        if waits {
            refusing.refuse(|_| false);
            refusing.deliver(&cancel_of(1));
        }

        refusing.pass(Duration::from_secs(60)).await;
        assert_eq!(
            refusing
                .counts(&[
                    "answeringCalls",
                    "bufferedBytes",
                    "receivingTransfers",
                    "reservedBytes"
                ])
                .await,
            [0, 0, 0, 0],
            "{moment}"
        );
        refusing.dispose().await;
    }
}

// spec 12.6
#[tokio::test]
async fn a_transfer_whose_timer_its_clock_refuses_as_a_chunk_comes_keeps_the_timer_it_had_the_refusal_reported()
 {
    let refusing = Refusing::new(&one_transfer());

    refusing.echo(RouterAnswer::Result(Bytes::from_static(b"unreached")));
    refusing.deliver(&opening_of((1, None)));
    refusing.served.settle().await;
    refusing.pass(Duration::from_secs(10)).await;
    refusing.refuse(|_| true);
    refusing.deliver(&chunk_of(1));
    refusing.served.settle().await;
    assert_eq!(refusing.served.reported(), [REPORTED]);
    refusing.served.sent_since();
    refusing.refuse(|_| false);
    refusing
        .pass(Duration::from_secs(20).saturating_sub(TICK))
        .await;
    assert_eq!(refusing.served.sent_since(), Vec::<String>::new());
    refusing.pass(TICK).await;
    assert_eq!(
        refusing.served.sent_since(),
        ["first failure 1 TRANSFER_STALLED"]
    );
    refusing.dispose().await;
}

// spec 10.3: the call id is never free before its later end
#[tokio::test]
async fn a_call_id_whose_reservation_s_timer_its_clock_refuses_stays_reserved_until_its_connection_closes_and_its_call_ends()
 {
    let refusing = Refusing::new(&RouterLimitsOptions::default());
    let call = command(
        &refusing.served,
        (Bytes::from_static(b"now"), Duration::from_secs(1)),
    );

    refusing.served.settle().await;
    refusing.refuse(|_| true);
    refusing.pass(Duration::from_secs(1)).await;

    assert!(matches!(answered(call).await, Err(CallError::TimedOut(_))));
    assert_eq!(
        refusing.served.sent_since(),
        ["first request 2 now", "first Cancel 2"]
    );
    assert_eq!(refusing.served.reported(), [REPORTED]);
    // past twice its five seconds by default
    refusing.pass(Duration::from_secs(10)).await;
    refusing.deliver(&result_of(2, None));
    refusing.served.settle().await;
    assert_eq!(refusing.counts(&["reservedCallIds"]).await, [1]);
    assert_eq!(refusing.served.reported().len(), 1);
    refusing.served.transport.close_connection(&first());
    refusing.served.settle().await;
    assert_eq!(refusing.counts(&["reservedCallIds"]).await, [0]);
    refusing.dispose().await;
}

// spec 12.9: what comes late on it is known for late
#[tokio::test]
async fn a_call_abandoned_whose_timer_its_clock_refuses_stays_abandoned_until_its_connection_closes_its_transfer_ended()
 {
    let refusing = Refusing::new(&one_transfer());

    refusing.echo(RouterAnswer::Result(Bytes::from_static(b"unreached")));
    refusing.deliver(&opening_of((1, None)));
    refusing.served.settle().await;
    refusing.refuse(|_| true);
    refusing.deliver(&cancel_of(1));
    refusing.pass(Duration::from_secs(60)).await;
    refusing.deliver(&chunk_of(1));
    refusing.served.settle().await;

    assert_eq!(refusing.served.reported(), [REPORTED]);
    assert_eq!(
        refusing
            .counts(&["abandonedCalls", "receivingTransfers", "reservedBytes"])
            .await,
        [1, 0, 0]
    );
    refusing.served.transport.close_connection(&first());
    refusing.served.settle().await;
    assert_eq!(refusing.counts(&["abandonedCalls"]).await, [0]);
    refusing.dispose().await;
}

// spec 12.8: a call given no time, so no timer runs before its result's; one given some still ends as
// its wait for the budget is refused
#[tokio::test]
async fn a_call_whose_timer_its_clock_refuses_as_its_result_comes_fails_with_the_clock_s_error_and_is_cancelled()
 {
    for (moment, refusals, timeout) in [
        ("opening", 1, NEVER),
        ("waiting", 0, NEVER),
        ("waiting", 0, Duration::from_secs(60)),
        ("admitted", 2, NEVER),
    ] {
        let refusing = Refusing::new(&one_transfer());
        let waits = moment == "waiting";

        refusing.echo(RouterAnswer::Result(Bytes::from_static(b"unreached")));

        if moment != "opening" {
            refusing.deliver(&opening_of((1, None)));
            refusing.served.settle().await;
            refusing.served.sent_since();
        }

        let call = command(&refusing.served, (Bytes::from_static(b"all"), timeout));

        refusing.served.settle().await;

        if moment == "admitted" {
            refusing.deliver(&result_opening());
            refusing.served.settle().await;
        }

        refusing.refuse(move |delay| delay == if waits { BUDGET_WAIT } else { INACTIVITY });
        // the transfer that filled the budget goes, and the result's is admitted
        refusing.deliver(&if moment == "admitted" {
            cancel_of(1)
        } else {
            result_opening()
        });
        refusing.served.settle().await;
        assert_eq!(
            refusing
                .counts(&["pendingCalls", "receivingTransfers"])
                .await,
            [0, u64::from(waits)],
            "{moment}"
        );

        let outcome = answered(call).await;

        assert!(
            matches!(&outcome, Err(CallError::Refused(error)) if error.message() == REFUSAL),
            "{moment}: {outcome:?}"
        );
        assert_eq!(
            refusing.served.sent_since(),
            ["first request 2 all", "first Cancel 2"],
            "{moment}"
        );
        // the call id is reserved for as long as a transfer's inactivity, whose timer is refused
        // too, as the call abandoned's is
        assert_eq!(
            refusing.served.reported(),
            core::iter::repeat_n(REPORTED, refusals).collect::<Vec<_>>(),
            "{moment}"
        );
        refusing.dispose().await;
    }
}

// spec 12.4, 12.8: its wait bounds it, half the inactivity
#[tokio::test]
async fn a_call_whose_result_waits_for_the_budget_ends_with_that_wait_whether_a_credit_of_its_request_sets_a_timer_going_or_its_clock_refuses_it()
 {
    for (is_credited, refusals) in [
        (false, 0),
        (true, 0),
        // the credit's, and that of the chunk it lets go
        (true, 2),
    ] {
        let case = format!("credited {is_credited}, refused {refusals}");
        let refusing = Refusing::new(&one_transfer());

        refusing.echo(RouterAnswer::Result(Bytes::from_static(b"unreached")));
        refusing.deliver(&opening_of((1, None)));
        refusing.served.settle().await;

        let call = command(&refusing.served, (zeros(TOTAL), Duration::from_secs(60)));

        refusing.served.settle().await;
        refusing.deliver(&result_opening());
        refusing.served.settle().await;
        refusing.pass(Duration::from_secs(10)).await;
        refusing.refuse(move |_| refusals > 0);

        if is_credited {
            refusing.deliver(&credit_of_one_chunk(2, &opening_of((2, None))));
            refusing.served.settle().await;
        }

        refusing.refuse(|_| false);
        assert_eq!(
            refusing.served.reported(),
            core::iter::repeat_n(REPORTED, refusals).collect::<Vec<_>>(),
            "{case}"
        );
        refusing
            .pass(Duration::from_secs(5).saturating_sub(TICK))
            .await;
        assert_eq!(refusing.counts(&["pendingCalls"]).await, [1], "{case}");
        refusing.pass(TICK).await;
        assert_eq!(refusing.counts(&["pendingCalls"]).await, [0], "{case}");
        assert!(
            matches!(
                answered(call).await,
                Err(CallError::Failure(failure)) if failure.code() == ProtocolCode::CAPACITY_EXCEEDED.get()
            ),
            "{case}"
        );
        assert_eq!(
            refusing.served.sent_since().last().map(String::as_str),
            Some("first Cancel 2"),
            "{case}"
        );
        refusing.dispose().await;
    }
}

// spec 12.8: whichever end of its transfers the call is, it waits on
#[tokio::test]
async fn a_call_whose_timer_its_clock_refuses_past_its_first_keeps_the_timer_it_had_the_refusal_reported()
 {
    let ten = Duration::from_secs(10);

    for (moment, due, refusals) in [
        // its request credited one chunk, whose hand-off sets the timer going too
        ("request credited", 30, 2),
        // its own timeout runs still, from its start
        ("result opened", 60, 1),
        ("result received", 40, 1),
        // its request credited as the result waited; the call abandoned's timer is refused too
        ("result admitted", 40, 2),
    ] {
        let refusing = Refusing::new(&one_transfer());
        let is_admitted = moment == "result admitted";
        let is_sending = is_admitted || moment == "request credited";
        let payload = if is_sending {
            zeros(TOTAL)
        } else {
            Bytes::from_static(b"all")
        };

        if is_admitted {
            refusing.echo(RouterAnswer::Result(Bytes::from_static(b"unreached")));
            refusing.deliver(&opening_of((1, None)));
            refusing.served.settle().await;
        }

        let call = command(&refusing.served, (payload, Duration::from_secs(60)));
        let mut elapsed = ten;

        refusing.served.settle().await;

        if is_admitted {
            refusing.deliver(&result_opening());
            refusing.served.settle().await;
        }

        refusing.pass(ten).await;

        if is_admitted {
            refusing.deliver(&credit_of_one_chunk(2, &opening_of((2, None))));
            refusing.served.settle().await;
        }

        if moment == "result received" {
            refusing.deliver(&result_opening());
            refusing.served.settle().await;
            refusing.pass(ten).await;
            elapsed = elapsed.saturating_add(ten);
        }

        refusing.served.sent_since();
        refusing.refuse(|_| true);
        refusing.deliver(&match moment {
            "request credited" => credit_of_one_chunk(2, &opening_of((2, None))),
            "result opened" => result_opening(),
            "result admitted" => cancel_of(1),
            _ => result_chunks().remove(0),
        });
        refusing.served.settle().await;
        assert_eq!(
            refusing.served.reported(),
            core::iter::repeat_n(REPORTED, refusals).collect::<Vec<_>>(),
            "{moment}"
        );
        refusing.refuse(|_| false);
        refusing
            .pass(
                Duration::from_secs(due)
                    .saturating_sub(elapsed)
                    .saturating_sub(TICK),
            )
            .await;
        assert_eq!(refusing.counts(&["pendingCalls"]).await, [1], "{moment}");
        refusing.pass(TICK).await;
        assert_eq!(refusing.counts(&["pendingCalls"]).await, [0], "{moment}");
        assert!(
            matches!(answered(call).await, Err(CallError::TimedOut(_))),
            "{moment}"
        );
        assert_eq!(
            refusing.served.sent_since().last().map(String::as_str),
            Some("first Cancel 2"),
            "{moment}"
        );
        refusing.dispose().await;
    }
}

// spec 12.8: nothing of what came is lost to a clock that refuses every timer meanwhile
#[tokio::test]
async fn a_result_comes_whole_though_its_clock_refuses_each_timer_behind_its_call_s_own() {
    let refusing = Refusing::new(&one_transfer());
    let call = command(
        &refusing.served,
        (Bytes::from_static(b"all"), Duration::from_secs(60)),
    );
    let chunks = result_chunks();

    refusing.served.settle().await;
    refusing.refuse(|_| true);

    for envelope in core::iter::once(&result_opening()).chain(&chunks) {
        refusing.deliver(envelope);
        refusing.served.settle().await;
    }

    let result = answered(call).await.expect("its result, whole");

    assert_eq!(result.payload, zeros(TOTAL));
    // the opening's, each chunk's but the last, and its call id's reservation
    assert_eq!(refusing.reports(), chunks.len().saturating_add(1));
    refusing.dispose().await;
}

// spec 12.8
#[tokio::test]
async fn a_result_that_comes_as_its_request_goes_and_whose_timer_its_clock_refuses_fails_its_call_which_is_cancelled()
 {
    let refusing = Refusing::new(&one_transfer());
    let call = command(&refusing.served, (Bytes::from_static(b"all"), NEVER));

    // handed over in the turn its request goes, before anything settles
    refusing.refuse(|_| true);
    refusing.deliver(&result_opening());
    refusing.served.settle().await;
    assert_eq!(
        refusing
            .counts(&["pendingCalls", "receivingTransfers", "reservedBytes"])
            .await,
        [0, 0, 0]
    );
    assert!(matches!(
        answered(call).await,
        Err(CallError::Refused(error)) if error.message() == REFUSAL
    ));
    assert_eq!(
        refusing.served.sent_since(),
        ["first request 2 all", "first Cancel 2"]
    );
    refusing.dispose().await;
}

// spec 9.0, 12.7
#[tokio::test]
async fn a_result_whose_timer_its_clock_refuses_is_answered_procedure_failed_in_its_place_the_refusal_reported_once()
 {
    let refusing = Refusing::new(&one_transfer());

    refusing.echo(RouterAnswer::Result(zeros(TOTAL)));
    refusing.refuse(|_| true);
    refusing.deliver(&request_of((1, &echo(), "")));
    refusing.served.settle().await;

    assert_eq!(
        refusing.served.sent_since(),
        ["first failure 1 PROCEDURE_FAILED"]
    );
    assert_eq!(refusing.served.reported(), [REPORTED]);
    refusing.pass(Duration::from_secs(60)).await;
    assert_eq!(refusing.served.sent_since(), Vec::<String>::new());
    assert_eq!(
        refusing
            .counts(&["answeringCalls", "sendingTransfers"])
            .await,
        [0, 0]
    );
    refusing.dispose().await;
}

// spec 12.8
#[tokio::test]
async fn a_result_whose_timer_its_clock_refuses_at_a_credit_keeps_the_timer_it_had_the_refusal_reported()
 {
    let refusing = Refusing::new(&one_transfer());

    refusing.echo(RouterAnswer::Result(zeros(TOTAL)));
    refusing.deliver(&request_of((1, &echo(), "")));
    refusing.served.settle().await;
    refusing.pass(Duration::from_secs(10)).await;
    assert_eq!(refusing.served.sent_since().len(), 1, "its opening");
    refusing.refuse(|_| true);
    // one chunk's worth, whose hand-off sets the timer going too
    refusing.deliver(&credit_of_one_chunk(1, &result_opening()));
    refusing.served.settle().await;
    assert_eq!(refusing.served.sent_since(), ["first Chunk 1"]);
    assert_eq!(refusing.served.reported(), [REPORTED, REPORTED]);
    refusing.refuse(|_| false);
    refusing
        .pass(Duration::from_secs(20).saturating_sub(TICK))
        .await;
    assert_eq!(refusing.served.sent_since(), Vec::<String>::new());
    refusing.pass(TICK).await;
    assert_eq!(
        refusing.served.sent_since(),
        ["first failure 1 TRANSFER_STALLED"]
    );
    refusing.dispose().await;
}

// spec 9.0: what this side throws of its own, in a turn nothing waits on
#[tokio::test]
async fn what_a_transport_throws_once_a_credential_resolved_fails_its_call_and_is_reported() {
    let refusing = Refusing::new(&RouterLimitsOptions::default());

    refusing.news((false, &CancellationToken::new()));
    refusing.served.transport.set_broken(Some("is_two_way"));
    refusing.carry((subscribing_of(1), "ada:61000"));
    refusing.served.settle().await;

    assert_eq!(
        refusing.served.sent_since(),
        ["first failure 1 PROCEDURE_FAILED"]
    );
    assert_eq!(refusing.served.reported(), [BROKE]);
    refusing.dispose().await;
}

// a relay, and a client's router it calls through, with what that one sends on
struct Relaying {
    served: Served,
    client: RouterClient,
    behind: Arc<ScriptedClient>,
}

// a relay whose destination 9 has a transport that panics as it is asked `question`: its own, 9 its
// second connection, or that of a client's router
async fn relaying_broken((question, is_client): (&'static str, bool)) -> Relaying {
    let clock = SteppingClock::new(super::january_first());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let transport = ScriptedServer::new(Arc::clone(&shared));
    let behind = ScriptedClient::new(shared);
    let broken = Some(question);

    if is_client {
        behind.set_broken(broken);
    } else {
        transport.set_broken(broken);
    }

    let client = RouterClient::new(
        Arc::<ScriptedClient>::clone(&behind),
        &RouterClientOptions::default(),
    )
    .expect("a client's router");

    let served = Served::over(
        (transport, clock),
        &RouterServerOptions {
            relay: Some(RelayOptions {
                before_route: Some(BeforeRequest::new(|_| true, None)),
                ..RelayOptions::default()
            }),
            ..RouterServerOptions::default()
        },
    );

    served.transport.open(&first(), true);
    served.transport.open(&second(), true);
    served.transport.carry(&second(), true);
    served.transport.secure(&second(), true);
    served.settle().await;
    served
        .router
        .register_destination(
            if is_client {
                client.as_relay_target()
            } else {
                RelayTarget::Connection(second())
            },
            &DestinationOptions {
                destination_id: Some(9),
                audience: Some(AUDIENCE.to_owned()),
                ..DestinationOptions::default()
            },
        )
        .expect("the destination registered");
    Relaying {
        served,
        client,
        behind,
    }
}

// spec 9.0, 9.11, 14.3: asked before the call's resolver is known, and of a relay's leg B
#[tokio::test]
async fn what_a_transport_throws_as_it_is_asked_of_a_procedure_or_of_a_relay_s_target_fails_its_call_and_is_reported()
 {
    for (question, past, presents, is_client) in [
        ("takes_procedure", 0, false, false),
        // a procedure none answers, its service's others asked of
        ("takes_procedure", 900, false, false),
        ("is_two_way", 0, false, false),
        ("carries_credential", 0, true, false),
        ("is_secure", 0, true, false),
        // the target a client's router
        ("carries", 0, true, true),
        ("is_secure", 0, true, true),
    ] {
        let case = format!("{question} {past}, a client's {is_client}");
        let Relaying { served, client, .. } = relaying_broken((question, is_client)).await;

        served
            .services
            .get_request_resolver(
                &echo(),
                RequestResolverDependencies::new(TextCodec, TextCodec),
            )
            .expect("echo resolved")
            .on(Arc::new(|_, response: Response<TextCodec>| {
                Box::pin(async move { response.answer("unreached".to_owned()).await })
            }))
            .expect("echo registered");

        let Envelope::Request { header, payload } = request_of((1, &echo(), "")) else {
            panic!("a request")
        };
        let request = Envelope::Request {
            header: RequestHeader {
                credential: presents.then_some(Credential::Elsewhere),
                destination_id: (question != "takes_procedure").then_some(9),
                procedure_id: header.procedure_id.saturating_add(past),
                ..header
            },
            payload,
        };

        served.transport.deliver_message(
            &TransportMessage {
                data: bytes_of(&request),
                credential: presents.then(|| "ada:61000".to_owned()),
                ..TransportMessage::default()
            },
            &first(),
        );
        served.settle().await;
        assert_eq!(
            served.sent_since(),
            ["first failure 1 PROCEDURE_FAILED"],
            "{case}"
        );
        assert_eq!(served.reported(), [BROKE], "{case}");
        assert_eq!(
            served
                .router
                .gauges()
                .await
                .expect("distinct counts")
                .counts["answeringCalls"],
            0,
            "{case}"
        );
        client.dispose().await.expect("the client's disposed");
        served.router.dispose().await.expect("disposed");
    }
}

// spec 9.0, 14.3: step 5 judges a bearer credential alone, and what carries it an ELSEWHERE alone
#[tokio::test]
async fn a_relayed_request_crosses_though_its_target_s_transport_throws_as_it_is_asked_what_that_request_does_not_need()
 {
    for (question, is_token, is_client) in [
        ("carries_credential", false, false),
        ("is_secure", false, false),
        ("carries_credential", true, false),
        // the target a client's router
        ("carries", false, true),
        ("is_secure", false, true),
        ("carries", true, true),
    ] {
        let case = format!("{question}, a token {is_token}, a client's {is_client}");
        let Relaying {
            served,
            client,
            behind,
        } = relaying_broken((question, is_client)).await;
        let Envelope::Request { header, payload } = request_of((1, &echo(), "")) else {
            panic!("a request")
        };
        let request = Envelope::Request {
            header: RequestHeader {
                credential: is_token
                    .then(|| Credential::Jwt(Bytes::from(jwt_with_kid(&json!({}), "set-key")))),
                destination_id: Some(9),
                ..header
            },
            payload,
        };

        served.transport.deliver_message(
            &TransportMessage {
                data: bytes_of(&request),
                credential: Some("ada:61000".to_owned()),
                ..TransportMessage::default()
            },
            &first(),
        );
        served.settle().await;
        assert_eq!(
            served.sent_since(),
            if is_client {
                Vec::new()
            } else {
                vec!["second request 2 "]
            },
            "{case}"
        );
        assert_eq!(
            behind.calls(),
            if is_client {
                vec![(EnvelopeKind::Request, 1)]
            } else {
                Vec::new()
            },
            "{case}"
        );
        assert_eq!(served.reported(), Vec::<String>::new(), "{case}");
        client.dispose().await.expect("the client's disposed");
        served.router.dispose().await.expect("disposed");
    }
}

// debugging 9.3, 9.6: the call started, so what refuses it ends it, and is counted
#[tokio::test]
async fn a_server_s_own_call_whose_transport_throws_as_it_is_asked_what_the_call_needs_fails_with_that_throw_counted_an_error_and_reported_nowhere()
 {
    let token = RequestCredential::Jwt("a.b.c".to_owned());
    let carried = RequestCredential::Elsewhere("ada:61000".to_owned());
    let refused =
        "error_type=\"DESTINATION_UNREACHABLE\",rpc_status_code=\"DESTINATION_UNREACHABLE\"";
    let threw = "error_type=\"error\",rpc_status_code=\"error\"";

    for (credential, (question, carries), ending) in [
        (&RequestCredential::None, ("carries_credential", true), None),
        (&RequestCredential::None, ("is_secure", true), None),
        (&token, ("carries_credential", true), None),
        (&token, ("is_secure", true), Some(threw)),
        (&carried, ("carries_credential", true), Some(threw)),
        (&carried, ("is_secure", true), Some(threw)),
        // refused already, so asked no more
        (&carried, ("is_secure", false), Some(refused)),
    ] {
        let case = format!("{question}, carries {carries}, expects {ending:?}");
        let registry = registry();
        let served = Served::new(&counted_options(&registry));

        served.transport.open(&first(), true);
        served.transport.carry(&first(), carries);
        served.transport.secure(&first(), true);
        served.settle().await;
        served.transport.set_broken(Some(question));

        let mut options = options_of(NEVER);

        options.connection_handle = Some(first());
        options.credential = Some(credential.clone());

        let command = Procedure {
            procedure_kind: Some(ProcedureKind::Command),
            ..echo()
        };
        let series = served
            .router
            .declare_requester(&command)
            .expect("echo declared");
        let mut request = RouterRequest::new(command, &options);

        request.series = series;

        let call = served
            .router
            .request(Bytes::from_static(b"x"), request)
            .expect("a call");

        served.settle().await;
        assert_eq!(
            served.sent_since(),
            if ending.is_none() {
                vec!["first request 2 x"]
            } else {
                Vec::new()
            },
            "{case}"
        );
        assert_eq!(served.reported(), Vec::<String>::new(), "{case}");
        assert_eq!(
            counted_of((&registry, "echo"))
                .into_iter()
                .filter(|line| line.starts_with("bead_client_call_handled"))
                .collect::<Vec<_>>(),
            ending
                .map(|ending| format!("bead_client_call_handled_total{{{ending}}} 1"))
                .into_iter()
                .collect::<Vec<_>>(),
            "{case}"
        );

        if ending == Some(threw) {
            let outcome = answered(call).await;

            assert!(
                matches!(&outcome, Err(CallError::Other(error)) if error.to_string() == THREW),
                "{case}: {outcome:?}"
            );
        } else if ending == Some(refused) {
            assert!(
                matches!(
                    answered(call).await,
                    Err(CallError::Failure(failure)) if failure.code() == ProtocolCode::DESTINATION_UNREACHABLE.get()
                ),
                "{case}"
            );
        }

        served.router.dispose().await.expect("disposed");
    }
}
