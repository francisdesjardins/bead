//! Paced notifications at the server's wire: credits, queue keys, bounds and the place handed
//! to a request answered while its holder was in flight.

use core::num::NonZeroU16;
use std::sync::{Arc, Mutex, OnceLock};

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use super::server::{Served, first, news, second};
use super::{cancel_of, locked};
use crate::NotificationResolverDependencies;
use crate::debug::DebugDirection;
use crate::envelope::constants::{ProtocolCode, RouterSide};
use crate::envelope::payloads::TextCodec;
use crate::envelope::{CreditHeader, Envelope, RequestHeader};
use crate::failures::errors::{CallError, ResolverError};
use crate::failures::failure::{Failure, FailureOrigin};
use crate::notifications::{NotificationKey, PacingLimitsOptions};
use crate::router::server::RouterServerOptions;
use crate::service::manager::{Notifier, NotifyOptions, RequestResolverDependencies, Response};
use crate::testing::scripted::Sending;

struct Paced {
    served: Served,
    released: CancellationToken,
    notifier: Notifier<TextCodec>,
}

impl Paced {
    fn new(maximum: Option<u64>) -> Self {
        Self::serving(&RouterServerOptions {
            pacing: Some(PacingLimitsOptions {
                maximum_queued_notifications: maximum,
                ..PacingLimitsOptions::default()
            }),
            ..RouterServerOptions::default()
        })
    }

    fn serving(options: &RouterServerOptions) -> Self {
        let served = Served::new(options);
        served.transport.open(&first(), true);
        served.transport.open(&second(), true);
        let released = CancellationToken::new();
        let waiting = released.clone();
        let notifier = served
            .services
            .get_notification_resolver(
                &news(),
                NotificationResolverDependencies::new(
                    RequestResolverDependencies::new(TextCodec, TextCodec),
                    TextCodec,
                ),
            )
            .expect("a resolver")
            .on(Arc::new(move |request, response: Response<TextCodec>| {
                let waiting = waiting.clone();
                Box::pin(async move {
                    response
                        .register_notification()
                        .await
                        .map_err(ResolverError::other)?;
                    if request.payload == "hold" || request.payload == "fail" {
                        waiting.cancelled().await;
                    }
                    if request.payload == "fail" {
                        response
                            .fail(&Failure::application(
                                NonZeroU16::new(1).expect("a code"),
                                "",
                            ))
                            .await
                    } else {
                        response.answer("ok".to_owned()).await
                    }
                })
            }))
            .expect("a callback");
        Self {
            served,
            released,
            notifier,
        }
    }

    async fn notify(&self, payload: &str, options: &NotifyOptions) {
        self.notifier.notify(payload.to_owned(), options).await;
        self.served.settle().await;
    }

    async fn queued(&self) -> (u64, u64) {
        let counts = self
            .served
            .router
            .gauges()
            .await
            .expect("distinct counts")
            .counts;
        (counts["pausedSubscriptions"], counts["queuedNotifications"])
    }

    async fn held(&self) -> Vec<(crate::router::types::ConnectionHandle, u32)> {
        self.served
            .router
            .owner()
            .run(|state| {
                state
                    .notifications
                    .subscriptions(None)
                    .into_iter()
                    .map(|subscription| (subscription.connection_handle, subscription.call_id))
                    .collect()
            })
            .await
            .expect("subscriptions read")
    }

    async fn release(&self) {
        self.released.cancel();
        self.served.settle().await;
    }
}

// spec 13.13.5
#[tokio::test]
async fn ends_with_a_connections_session_what_was_subscribed_before_it_authenticated_paced_or_in_flight()
 {
    use crate::router::types::SessionIdentifier;

    let issuer = "https://issuer.example";
    for identifier in [
        Some(SessionIdentifier::Sid {
            issuer: issuer.to_owned(),
            sid: "one".to_owned(),
        }),
        Some(SessionIdentifier::Sub {
            issuer: issuer.to_owned(),
            sub: "ada".to_owned(),
        }),
        None,
    ] {
        check_subscriptions_before_authentication(identifier, issuer).await;
    }
}

async fn check_subscriptions_before_authentication(
    identifier: Option<crate::router::types::SessionIdentifier>,
    issuer: &str,
) {
    use core::time::Duration;

    use crate::router::types::Subscriber;

    let paced = authenticated_pacer(issuer);
    let served = &paced.served;
    served.transport.deliver(&request((1, true, "")), &first());
    served
        .transport
        .deliver(&request((3, false, "hold")), &second());
    served
        .transport
        .deliver(&request((5, false, "")), &second());
    served.settle().await;
    assert_eq!(
        served.sent_since(),
        ["first result 1 ok", "second result 5 ok"]
    );
    for word in ["a", "b", "c"] {
        paced
            .notify(
                word,
                &NotifyOptions {
                    filter: Some(Arc::new(|subscriber| {
                        subscriber.connection_handle == first()
                    })),
                    ..NotifyOptions::default()
                },
            )
            .await;
    }
    assert_eq!(served.sent_since(), ["first notification 1 a"]);
    assert_pending_authenticated(&paced, 0).await;

    authenticate_before_draining(&paced).await;

    let authenticated = |subscriber: &Subscriber| {
        subscriber
            .session
            .as_ref()
            .and_then(|session| session.data.as_ref())
            .and_then(|data| data["sub"].as_str())
            == Some("ada")
    };
    paced
        .notify(
            "during",
            &NotifyOptions {
                filter: Some(Arc::new(move |subscriber| {
                    subscriber.connection_handle == second() && authenticated(subscriber)
                })),
                ..NotifyOptions::default()
            },
        )
        .await;
    assert_eq!(served.sent_since(), ["second notification 3 during"]);
    served.transport.deliver(&cancel_of(3), &second());
    paced.release().await;
    paced
        .notify(
            "after",
            &NotifyOptions {
                filter: Some(Arc::new(authenticated)),
                ..NotifyOptions::default()
            },
        )
        .await;
    assert_eq!(served.sent_since(), ["second notification 5 after"]);
    served.transport.deliver(&credit(1, 4), &first());
    served.settle().await;
    assert_eq!(
        served.sent_since(),
        [
            "first notification 1 b",
            "first notification 1 c",
            "first notification 1 after"
        ]
    );
    served.clock.advance(Duration::from_secs(4)).await;
    assert_eq!(served.sent_since(), Vec::<String>::new());

    if let Some(identifier) = identifier {
        served.router.end_session(identifier).await;
    } else {
        served.router.end_sessions_of(issuer.to_owned()).await;
    }
    served.settle().await;
    let mut ended = served.sent_since();
    ended.sort_unstable();
    assert_eq!(
        ended,
        [
            "first failure 1 SESSION_REQUIRED",
            "second failure 5 SESSION_REQUIRED"
        ]
    );
    paced.notify("past end", &NotifyOptions::default()).await;
    served.clock.advance(Duration::from_secs(4)).await;
    assert_eq!(served.sent_since(), Vec::<String>::new());
}

fn authenticated_pacer(issuer: &str) -> Paced {
    use crate::credentials::{AccessTokenVerifier, Credentials};

    let exp = crate::runtime::clock::milliseconds_since_epoch(super::january_first()) / 1000;
    let issuer_claim = issuer.to_owned();
    Paced::serving(&RouterServerOptions {
        credentials: Some(Credentials {
            audiences: vec!["api".to_owned()],
            verify_access_token: Some(AccessTokenVerifier::new(move |_, _| {
                let issuer = issuer_claim.clone();
                async move {
                    Ok(Some(serde_json::json!({
                        "aud": "api",
                        "exp": exp.saturating_add(600),
                        "iss": issuer,
                        "sid": "one",
                        "sub": "ada",
                    })))
                }
            })),
            ..Credentials::default()
        }),
        ..RouterServerOptions::default()
    })
}

async fn authenticate_before_draining(paced: &Paced) {
    use crate::envelope::authenticate::{authenticate_procedure, authentication_of};

    let served = &paced.served;
    for connection in [first(), second()] {
        served.transport.deliver(
            &Envelope::Request {
                header: super::server::header_of((7, &authenticate_procedure())),
                payload: authentication_of("ada"),
            },
            &connection,
        );
    }
    served.settle().await;
    let mut answered = served.transport.take();
    answered.sort_by_key(|(connection, _)| super::server::name_of(Some(connection)));
    assert_eq!(
        answered
            .iter()
            .map(|(connection, answer)| (connection, answer.kind(), answer.call_id()))
            .collect::<Vec<_>>(),
        [
            (
                &first(),
                crate::envelope::constants::EnvelopeKind::Result,
                7
            ),
            (
                &second(),
                crate::envelope::constants::EnvelopeKind::Result,
                7
            )
        ]
    );
    assert_pending_authenticated(paced, 2).await;
}

async fn assert_pending_authenticated(paced: &Paced, authenticated: u64) {
    let counts = paced.served.router.gauges().await.unwrap().counts;
    assert_eq!(counts["authenticatedSessions"], authenticated);
    assert_eq!(counts["queuedNotifications"], 2);
    assert_eq!(counts["subscriptionsInFlight"], 1);
    assert_eq!(counts["subscriptionsWaiting"], 1);
}

fn request((call_id, paced, payload): (u32, bool, &str)) -> Envelope {
    Envelope::Request {
        header: RequestHeader {
            paced,
            opens_subscription: true,
            ..super::server::header_of((call_id, &news()))
        },
        payload: Bytes::copy_from_slice(payload.as_bytes()),
    }
}

fn credit(call_id: u32, credit_end: u64) -> Envelope {
    Envelope::Credit {
        header: CreditHeader {
            call_id,
            credit_end,
            paced: true,
        },
    }
}

#[tokio::test]
async fn lets_a_queue_go_with_its_subscription_unsubscribed_cancelled_its_session_ended_its_connection_closed()
 {
    let paced = Paced::new(None);
    let third = Arc::from("type=WS;ip=127.0.0.1;port=50003;ordinal=1");
    paced.served.transport.open(&third, true);
    for (handle, id, payload) in [
        (first(), 3, ""),
        (first(), 5, "other"),
        (second(), 3, ""),
        (Arc::clone(&third), 3, ""),
    ] {
        paced
            .served
            .transport
            .deliver(&request((id, true, payload)), &handle);
    }
    paced.served.settle().await;
    for payload in ["a", "b", "c"] {
        paced.notify(payload, &NotifyOptions::default()).await;
    }
    assert_eq!(paced.queued().await, (3, 6));
    assert!(
        paced
            .served
            .router
            .unsubscribe(crate::CallAddress {
                call_id: 3,
                connection_handle: first()
            })
            .await
    );
    assert_eq!(paced.queued().await, (2, 4));
    paced.served.transport.deliver(&cancel_of(3), &second());
    paced.served.settle().await;
    assert_eq!(paced.queued().await, (1, 2));
    paced
        .served
        .router
        .drop_subscriptions(
            Arc::clone(&third),
            Failure::protocol(ProtocolCode::SESSION_REQUIRED, RouterSide::Server),
        )
        .await;
    assert_eq!(paced.queued().await, (0, 0));
    paced
        .served
        .transport
        .deliver(&request((7, true, "")), &third);
    paced.served.settle().await;
    for payload in ["d", "e"] {
        paced.notify(payload, &NotifyOptions::default()).await;
    }
    assert_eq!(paced.queued().await, (1, 1));
    paced.served.transport.close_connection(&third);
    paced.served.settle().await;
    assert_eq!(paced.queued().await, (0, 0));
    assert_eq!(paced.served.reported(), Vec::<String>::new());
}

#[tokio::test]
async fn tells_in_its_gauges_what_its_fullest_queue_holds_at_the_bounds_its_options_give() {
    let served = Served::new(&RouterServerOptions {
        pacing: Some(PacingLimitsOptions {
            maximum_queued_notification_bytes: Some(10),
            maximum_queued_notifications: Some(4),
        }),
        ..RouterServerOptions::default()
    });
    served.transport.open(&first(), true);
    let notifier = served
        .services
        .get_notification_resolver(
            &news(),
            NotificationResolverDependencies::new(
                RequestResolverDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("news defined")
        .on(Arc::new(|_, response: Response<TextCodec>| {
            response.answer("ok".to_owned())
        }))
        .expect("news registered");
    served.transport.deliver(&request((3, true, "")), &first());
    served.settle().await;
    for payload in ["a", "bb", "ccc"] {
        notifier
            .notify(payload.to_owned(), &NotifyOptions::default())
            .await;
    }
    served.settle().await;
    let gauges = served.router.gauges().await.expect("the queue's gauges");
    assert_eq!(gauges.ceilings["largestQueuedNotificationBytes"], 10);
    assert_eq!(gauges.ceilings["largestQueuedNotifications"], 4);
    assert_eq!(gauges.counts["largestQueuedNotificationBytes"], 5);
    assert_eq!(gauges.counts["largestQueuedNotifications"], 2);
    assert_eq!(gauges.counts["queuedNotificationBytes"], 5);
    let defaults = Served::new(&RouterServerOptions::default());
    let gauges = defaults
        .router
        .gauges()
        .await
        .expect("the default ceilings");
    assert_eq!(gauges.ceilings["largestQueuedNotificationBytes"], 1_048_576);
    assert_eq!(gauges.ceilings["largestQueuedNotifications"], 64);
    assert_eq!(
        served.sent_since(),
        ["first result 3 ok", "first notification 3 a"]
    );
    assert_eq!(served.reported(), Vec::<String>::new());
}

async fn paced_queue() {
    let paced = Paced::new(None);
    paced
        .served
        .transport
        .deliver(&request((3, true, "")), &first());
    paced.served.settle().await;
    assert_eq!(paced.served.sent_since(), ["first result 3 ok"]);
    for (payload, key) in [
        ("7 a", Some(7)),
        ("7 b", Some(7)),
        ("9 a", Some(9)),
        ("event", None),
        ("7 c", Some(7)),
    ] {
        paced
            .notify(
                payload,
                &NotifyOptions {
                    key: key.map(NotificationKey::Number),
                    ..NotifyOptions::default()
                },
            )
            .await;
    }
    assert_eq!(paced.served.sent_since(), ["first notification 3 7 a"]);
    assert_eq!(paced.queued().await, (1, 3));
    paced.served.transport.deliver(&credit(3, 3), &first());
    paced.served.settle().await;
    assert_eq!(
        paced.served.sent_since(),
        ["first notification 3 7 c", "first notification 3 9 a"]
    );
    paced.served.transport.deliver(&credit(3, 2), &first());
    paced.served.transport.deliver(
        &Envelope::Credit {
            header: CreditHeader {
                call_id: 3,
                credit_end: 100,
                paced: false,
            },
        },
        &first(),
    );
    paced.served.settle().await;
    assert_eq!(paced.served.transport.take(), Vec::new());
    paced.served.transport.deliver(&credit(3, 5), &first());
    paced.served.settle().await;
    for payload in ["after", "past"] {
        paced.notify(payload, &NotifyOptions::default()).await;
    }
    assert_eq!(
        paced.served.sent_since(),
        ["first notification 3 event", "first notification 3 after"]
    );
    assert_eq!(paced.queued().await, (1, 1));
    assert_eq!(paced.served.reported(), Vec::<String>::new());
}

#[tokio::test]
async fn paces_no_subscription_that_did_not_ask_beside_one_that_did() {
    let paced = Paced::new(None);
    paced
        .served
        .transport
        .deliver(&request((3, true, "")), &first());
    paced
        .served
        .transport
        .deliver(&request((3, false, "")), &second());
    paced.served.settle().await;
    paced.served.sent_since();
    for payload in ["a", "b", "c"] {
        paced.notify(payload, &NotifyOptions::default()).await;
    }
    assert_eq!(
        paced.served.sent_since(),
        [
            "first notification 3 a",
            "second notification 3 a",
            "second notification 3 b",
            "second notification 3 c",
        ]
    );
    locked(&paced.served.activity).clear();
    paced.served.transport.deliver(&credit(3, 2), &first());
    paced.served.settle().await;
    assert_eq!(paced.served.sent_since(), ["first notification 3 b"]);
    assert_eq!(*locked(&paced.served.activity), ["Notification first"]);
}

#[tokio::test]
async fn drops_in_silence_a_credit_for_no_subscription_paced_which_may_have_crossed_its_end() {
    let paced = Paced::new(None);
    paced
        .served
        .transport
        .deliver(&request((3, false, "")), &second());
    paced.served.settle().await;
    paced.served.sent_since();
    paced.served.transport.deliver(&credit(9, 4), &first());
    paced.served.transport.deliver(&credit(3, 4), &second());
    paced.served.settle().await;
    assert_eq!(paced.served.transport.take(), Vec::new());
    assert_eq!(paced.served.reported(), Vec::<String>::new());
}

#[tokio::test]
async fn ends_an_established_subscription_whose_queue_goes_past_its_bounds_and_sends_it_nothing_after()
 {
    let paced = Paced::new(Some(2));
    paced
        .served
        .transport
        .deliver(&request((3, true, "")), &first());
    paced
        .served
        .transport
        .deliver(&request((5, true, "")), &second());
    paced.served.settle().await;
    paced.served.sent_since();
    for payload in ["a", "b", "c", "d"] {
        paced
            .notify(
                payload,
                &NotifyOptions {
                    filter: Some(Arc::new(|subscriber| {
                        subscriber.connection_handle == first()
                    })),
                    ..NotifyOptions::default()
                },
            )
            .await;
    }
    let sent = paced.served.transport.envelopes(&first());
    assert!(matches!(&sent[1], Envelope::Failure { failure, .. }
        if failure.detail == "the notifications queued for call 3 went past their bounds"));
    assert_eq!(
        paced.served.sent_since(),
        [
            "first notification 3 a",
            "first failure 3 CAPACITY_EXCEEDED"
        ]
    );
    assert_eq!(paced.held().await, [(second(), 5)]);
    assert_eq!(paced.queued().await, (0, 0));
    paced.notify("e", &NotifyOptions::default()).await;
    paced.served.transport.deliver(&credit(3, 10), &first());
    paced.served.settle().await;
    assert_eq!(paced.served.sent_since(), ["second notification 5 e"]);
    assert_eq!(paced.served.reported(), Vec::<String>::new());
}

#[tokio::test]
async fn answers_with_the_failure_a_call_in_flight_whose_queue_goes_past_its_bounds_and_hands_its_place_over()
 {
    let paced = Paced::new(Some(1));
    paced
        .served
        .transport
        .deliver(&request((3, true, "hold")), &first());
    paced
        .served
        .transport
        .deliver(&request((5, true, "")), &first());
    paced.served.settle().await;
    assert_eq!(paced.served.sent_since(), ["first result 5 ok"]);
    for payload in ["a", "b", "c"] {
        paced.notify(payload, &NotifyOptions::default()).await;
    }
    assert_eq!(
        paced.served.sent_since(),
        [
            "first notification 3 a",
            "first failure 3 CAPACITY_EXCEEDED"
        ]
    );
    for payload in ["d", "e"] {
        paced.notify(payload, &NotifyOptions::default()).await;
    }
    paced.release().await;
    assert_eq!(paced.served.sent_since(), ["first notification 5 d"]);
    assert_eq!(paced.held().await, [(first(), 5)]);
    paced.served.transport.deliver(&credit(5, 2), &first());
    paced.served.settle().await;
    assert_eq!(paced.served.sent_since(), ["first notification 5 e"]);
    assert_eq!(paced.served.reported(), Vec::<String>::new());
}

#[tokio::test]
async fn tells_the_failure_its_router_answered_in_the_resolvers_place() {
    let paced = Paced::new(Some(1));
    let told = Arc::new(Mutex::new(Vec::new()));
    let telling = Arc::clone(&told);
    paced
        .served
        .services
        .on_debug(Arc::new(move |error, event| {
            if event.call_id == Some(3) {
                let failure = error.map(|error| {
                    let error = error.downcast_ref::<CallError>().expect("a call error");
                    let CallError::Failure(failure) = error else {
                        panic!("a failure")
                    };
                    assert_eq!(failure.origin(), FailureOrigin::Local);
                    assert_eq!(
                        failure.header(),
                        Some(&crate::envelope::EnvelopeHeader::Failure(
                            crate::envelope::FailureHeader {
                                call_id: 3,
                                credential: None
                            }
                        ))
                    );
                    (failure.code(), failure.detail().to_owned(), failure.side())
                });
                locked(&telling).push((
                    event.direction,
                    event.rx.as_ref().map(|value| format!("{value:?}")),
                    event.tx.as_ref().map(|value| format!("{value:?}")),
                    failure,
                ));
            }
        }));
    paced
        .served
        .transport
        .deliver(&request((3, true, "hold")), &first());
    paced.served.settle().await;
    for payload in ["a", "b", "c"] {
        paced.notify(payload, &NotifyOptions::default()).await;
    }
    paced.release().await;
    assert_eq!(
        paced.served.sent_since(),
        [
            "first notification 3 a",
            "first failure 3 CAPACITY_EXCEEDED"
        ]
    );
    assert_eq!(
        *locked(&told),
        [
            (DebugDirection::Rx, Some("\"hold\"".to_owned()), None, None),
            (
                DebugDirection::Tx,
                Some("\"hold\"".to_owned()),
                Some("\"ok\"".to_owned()),
                Some((
                    ProtocolCode::CAPACITY_EXCEEDED.get(),
                    "the notifications queued for call 3 went past their bounds".to_owned(),
                    Some(RouterSide::Server)
                ))
            ),
        ]
    );
    assert_eq!(paced.served.reported(), Vec::<String>::new());
}

// debugging 4.2: a resolver that sends notifications past its queue's bounds, none awaited, then
// answers, all in its own flow
#[tokio::test]
async fn tells_once_with_the_failure_its_router_answered_in_its_place_an_answer_given_behind_notifications_that_went_past_their_bounds()
 {
    let served = Served::new(&RouterServerOptions {
        pacing: Some(PacingLimitsOptions {
            maximum_queued_notifications: Some(1),
            ..PacingLimitsOptions::default()
        }),
        ..RouterServerOptions::default()
    });
    served.transport.open(&first(), true);
    let notifying: Arc<OnceLock<Notifier<TextCodec>>> = Arc::default();
    let notifier = Arc::clone(&notifying);
    let made = served
        .services
        .get_notification_resolver(
            &news(),
            NotificationResolverDependencies::new(
                RequestResolverDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("a resolver")
        .on(Arc::new(move |_request, response: Response<TextCodec>| {
            let notifier = Arc::clone(&notifier);
            Box::pin(async move {
                response
                    .register_notification()
                    .await
                    .map_err(ResolverError::other)?;
                let notifier = notifier.get().expect("its notifier");
                for word in ["a", "b", "c"] {
                    // * sent as it is made: the future dropped waits on nothing it sends
                    drop(notifier.notify(word.to_owned(), &NotifyOptions::default()));
                }
                response.answer("ok".to_owned()).await
            })
        }))
        .expect("a callback");
    assert!(notifying.set(made).is_ok(), "its notifier set once");
    let told = Arc::new(Mutex::new(Vec::new()));
    let telling = Arc::clone(&told);
    served.services.on_debug(Arc::new(move |error, event| {
        if event.call_id == Some(3) {
            let code = error.map(|error| {
                let error = error.downcast_ref::<CallError>().expect("a call error");
                let CallError::Failure(failure) = error else {
                    panic!("a failure")
                };
                failure.code()
            });
            locked(&telling).push((
                event.direction,
                event.tx.as_ref().map(|value| format!("{value:?}")),
                code,
            ));
        }
    }));
    served.transport.deliver(&request((3, true, "")), &first());
    served.settle().await;
    assert_eq!(
        served.sent_since(),
        [
            "first notification 3 a",
            "first failure 3 CAPACITY_EXCEEDED"
        ]
    );
    assert_eq!(
        *locked(&told),
        [
            (DebugDirection::Rx, None, None),
            (
                DebugDirection::Tx,
                Some("\"ok\"".to_owned()),
                Some(ProtocolCode::CAPACITY_EXCEEDED.get())
            ),
        ]
    );
    assert_eq!(served.reported(), Vec::<String>::new());
}

#[tokio::test]
async fn reports_the_failure_it_could_not_send_a_call_in_flight_whose_queue_went_past_its_bounds() {
    let paced = Paced::new(Some(1));
    paced
        .served
        .transport
        .deliver(&request((3, true, "hold")), &first());
    paced.served.settle().await;
    for payload in ["a", "b"] {
        paced.notify(payload, &NotifyOptions::default()).await;
    }
    paced
        .served
        .transport
        .send_as((&first(), Sending::Thrown("gone".to_owned())));
    paced.notify("c", &NotifyOptions::default()).await;
    paced.release().await;
    paced.served.transport.send_as((&first(), Sending::Taken));
    assert_eq!(
        paced.served.sent_since(),
        [
            "first notification 3 a",
            "first failure 3 CAPACITY_EXCEEDED"
        ]
    );
    assert_eq!(paced.served.reported(), ["gone first"]);
    paced.served.transport.deliver(&credit(3, 10), &first());
    paced.served.settle().await;
    assert_eq!(paced.served.transport.take(), Vec::new());
    assert_eq!(paced.held().await, []);
}

#[tokio::test]
async fn paces_a_call_handed_its_place_as_its_own_request_asked_whatever_its_holder_asked() {
    let paced = Paced::new(None);
    for (handle, call_id, asks, payload) in [
        (first(), 1, true, "fail"),
        (first(), 3, false, "subscribe"),
        (second(), 1, false, "fail"),
        (second(), 3, true, "subscribe"),
    ] {
        paced
            .served
            .transport
            .deliver(&request((call_id, asks, payload)), &handle);
    }
    paced.served.settle().await;
    paced.served.transport.deliver(&cancel_of(1), &second());
    paced.served.settle().await;
    paced.release().await;
    paced.served.sent_since();
    for payload in ["a", "b"] {
        paced.notify(payload, &NotifyOptions::default()).await;
    }
    assert_eq!(
        paced.served.sent_since(),
        [
            "second notification 3 a",
            "first notification 3 a",
            "first notification 3 b",
        ]
    );
    assert_eq!(paced.served.reported(), Vec::<String>::new());
}

#[tokio::test]
async fn sends_one_notification_per_credit_and_queues_the_others_the_latest_of_a_key_in_its_place()
{
    paced_queue().await;
}

#[tokio::test]
async fn a_paced_subscription_is_sent_one_notification_per_credit_and_queues_the_others_the_latest_of_a_key_in_its_place()
 {
    paced_queue().await;
}
