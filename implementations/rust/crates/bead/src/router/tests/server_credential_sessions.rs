//! Credential sessions kept by subscriptions: their latest end, connection isolation, renewal
//! in the turn an end is reached, and their last subscription leaving.

use core::time::Duration;
use std::sync::Arc;

use super::{
    RouterServer, RouterServerOptions, ServerState, clean_tracked, end_credential_session, gauges,
    held, register_tracked, resolved_session, session_read_by, subscribe_place, unregister_tracked,
};
use crate::envelope::Envelope;
use crate::envelope::constants::ProtocolCode;
use crate::failures::failure::ProcedureAddress;
use crate::notifications::SubscribingCall;
use crate::router::types::{CallSession, ConnectionHandle, PresentedSession, SessionIdentifier};
use crate::testing::scripted::{ScriptedServer, handle_of};
use crate::testing::sessions::presented;
use crate::testing::{SteppingClock, instants};

const NOW: i64 = 1_767_225_600_000;

#[tokio::test]
async fn forwards_a_subscriptions_metrics_series_until_it_is_removed() {
    let kept = SessionManager::new().await;
    kept.router
        .owner()
        .run(|state| {
            let registry = crate::debug::metrics::MetricsRegistry::new(
                &crate::debug::metrics::MetricsRegistryOptions::default(),
            )
            .expect("a registry");
            let role = registry.attach(crate::envelope::constants::RouterSide::Server);
            let procedure = crate::service::identity::Procedure {
                procedure_id: 5,
                procedure_name: "news".to_owned(),
                service_revision: 1,
                ..crate::testing::pair::echo()
            };
            let series = role
                .declare_resolver(&procedure, true)
                .expect("news counted")
                .notifying
                .expect("a notification series");
            let address = procedure.address();
            register_tracked(
                state,
                (
                    address,
                    &SubscribingCall {
                        call_id: 1,
                        connection_handle: first(),
                        presented: None,
                        paced: false,
                        series: Some(series.clone()),
                    },
                ),
            )
            .expect("subscribed");
            assert_eq!(
                state
                    .notifications
                    .subscriptions(None)
                    .iter()
                    .map(|sub| (
                        Arc::clone(&sub.connection_handle),
                        sub.call_id,
                        sub.procedure
                    ))
                    .collect::<Vec<_>>(),
                [(first(), 1, address)]
            );
            assert!(
                state
                    .notifications
                    .series_of(1, &first())
                    .expect("its series")
                    .is_same(&series)
            );
            assert!(state.notifications.series_of(3, &first()).is_none());
            assert!(state.notifications.series_of(1, &second()).is_none());
            assert_eq!(unregister_tracked(state, (1, &first())), Some(1));
            assert!(state.notifications.series_of(1, &first()).is_none());
            assert_eq!(state.notifications.subscriptions(None), []);
            assert_eq!(counts(state), (0, 0));
        })
        .await
        .expect("series kept only while registered");
    kept.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn ends_every_session_of_an_issuer_by_that_issuer_on_every_connection_sid_and_sub_alike_and_never_an_elsewheres()
 {
    let kept = SessionManager::new().await;
    kept.router
        .owner()
        .run(|state| {
            let end = Some(NOW + 3_660_000);
            let one = SessionIdentifier::JwtSid {
                issuer: "https://issuer.example".to_owned(),
                sid: "one".to_owned(),
            };
            register(state, (1, first(), 5, end, Some(grace())));
            register(state, (3, first(), 6, end, Some(one.clone())));
            register(state, (1, second(), 5, end, Some(one)));
            register(
                state,
                (
                    3,
                    second(),
                    6,
                    end,
                    Some(SessionIdentifier::JwtSub {
                        issuer: "https://other.example".to_owned(),
                        sub: "grace".to_owned(),
                    }),
                ),
            );
            register(
                state,
                (
                    5,
                    second(),
                    5,
                    None,
                    Some(SessionIdentifier::Elsewhere {
                        id: "https://issuer.example".to_owned(),
                    }),
                ),
            );
            assert_eq!(counts(state), (5, 4));
        })
        .await
        .expect("sid, sub and elsewhere held");
    kept.router
        .end_sessions_of("https://issuer.example".to_owned())
        .await;
    kept.clock.settle().await;
    assert_eq!(kept.ended(), [(first(), 1), (first(), 3), (second(), 1)]);
    assert_eq!(kept.clock.dues(), [Duration::from_mins(61)]);
    kept.router
        .end_sessions_of("https://issuer.example".to_owned())
        .await;
    kept.router
        .end_sessions_of("https://unnamed.example".to_owned())
        .await;
    assert_eq!(kept.ended(), []);
    kept.router
        .owner()
        .run(|state| {
            assert_eq!(counts(state), (2, 1));
            assert_eq!(
                state
                    .notifications
                    .subscriptions(None)
                    .into_iter()
                    .map(|sub| (sub.connection_handle, sub.call_id, sub.identifier))
                    .collect::<Vec<_>>(),
                [
                    (
                        second(),
                        3,
                        Some(SessionIdentifier::JwtSub {
                            issuer: "https://other.example".to_owned(),
                            sub: "grace".to_owned()
                        })
                    ),
                    (
                        second(),
                        5,
                        Some(SessionIdentifier::Elsewhere {
                            id: "https://issuer.example".to_owned()
                        })
                    ),
                ]
            );
        })
        .await
        .expect("only the other issuer and elsewhere remain");
    kept.router.dispose().await.expect("disposed");
}

fn first() -> ConnectionHandle {
    handle_of(1)
}
fn second() -> ConnectionHandle {
    handle_of(2)
}
fn grace() -> SessionIdentifier {
    SessionIdentifier::JwtSub {
        issuer: "https://issuer.example".to_owned(),
        sub: "grace".to_owned(),
    }
}
fn session(end: i64) -> CallSession {
    CallSession {
        data: Some(serde_json::json!("grace")),
        end: Some(end),
        identifier: Some(grace()),
    }
}

// the session a call taken after those registered runs in
fn resolving(
    state: &mut ServerState,
    (session, handle): (CallSession, &ConnectionHandle),
) -> CallSession {
    let presented = PresentedSession {
        own_end: session.end,
        session: Arc::new(session),
        number: 2,
    };

    CallSession::clone(&resolved_session(state, (presented, handle)).0)
}

fn register(
    state: &mut ServerState,
    (id, handle, procedure, end, identifier): (
        u32,
        ConnectionHandle,
        u16,
        Option<i64>,
        Option<SessionIdentifier>,
    ),
) {
    register_tracked(
        state,
        (
            ProcedureAddress {
                service_id: 2,
                procedure_id: procedure,
            },
            &SubscribingCall {
                call_id: id,
                connection_handle: handle,
                presented: identifier.map(|identifier| presented(identifier, end)),
                paced: false,
                series: None,
            },
        ),
    )
    .expect("a subscription");
}
fn counts(state: &ServerState) -> (u64, u64) {
    let gauged = gauges(state).expect("distinct counts");
    (
        gauged.counts["credentialSessions"],
        gauged.counts["timedCredentialSessions"],
    )
}

struct SessionManager {
    router: RouterServer,
    clock: Arc<SteppingClock>,
    transport: Arc<ScriptedServer>,
}

#[tokio::test]
async fn times_an_end_past_a_timers_ceiling_in_steps_the_wall_clock_read_again_at_each_due_and_ends_it_at_once_once_reached_no_timer_armed()
 {
    use crate::runtime::duration::LONGEST_TIMER;

    let kept = SessionManager::new().await;
    let span = Duration::from_mins(30 * 24 * 60 + 1);
    let end = NOW + i64::try_from(span.as_millis()).expect("thirty days fit");
    kept.router
        .owner()
        .run(move |state| {
            register(state, (1, first(), 5, Some(end), Some(grace())));
        })
        .await
        .expect("a distant end kept");
    assert_eq!(kept.clock.dues(), [LONGEST_TIMER]);
    kept.clock.advance(LONGEST_TIMER).await;
    let remaining = span.saturating_sub(LONGEST_TIMER);
    assert_eq!(kept.clock.dues(), [remaining]);
    assert_eq!(kept.ended(), Vec::new());
    kept.clock.wall_by(-1_000);
    kept.clock.advance(remaining).await;
    assert_eq!(kept.ended(), Vec::new());
    assert_eq!(kept.clock.dues(), [Duration::from_secs(1)]);
    kept.clock.advance(Duration::from_millis(999)).await;
    assert_eq!(kept.ended(), Vec::new());
    kept.clock.advance(Duration::from_millis(1)).await;
    assert_eq!(kept.ended(), [(first(), 1)]);
    assert_eq!(kept.clock.dues(), Vec::<Duration>::new());
    kept.router
        .owner()
        .run(move |state| {
            let reached = super::wall_milliseconds(state);
            register(state, (3, second(), 5, Some(reached), Some(grace())));
            assert_eq!(counts(state), (1, 0));
            assert_eq!(
                state.notifications.subscriptions(None).len(),
                1,
                "the end is behind its answer"
            );
        })
        .await
        .expect("an end reached is deferred");
    kept.clock.settle().await;
    assert_eq!(kept.ended(), [(second(), 3)]);
    kept.router
        .owner()
        .run(|state| {
            // A subscription whose call was in flight when its session ended is kept anew by its answer.
            state
                .notifications
                .register(
                    ProcedureAddress {
                        service_id: 2,
                        procedure_id: 5,
                    },
                    &SubscribingCall {
                        call_id: 3,
                        connection_handle: second(),
                        presented: Some(presented(grace(), Some(NOW))),
                        paced: false,
                        series: None,
                    },
                )
                .expect("the answered subscription");
            held(state, (3, &second(), &presented(grace(), Some(NOW))));
            assert_eq!(counts(state), (1, 0));
        })
        .await
        .expect("an answered call keeps it anew");
    kept.clock.settle().await;
    assert_eq!(kept.ended(), [(second(), 3)]);
    kept.router
        .owner()
        .run(|state| {
            held(state, (9, &second(), &presented(grace(), None)));
            assert_eq!(counts(state), (0, 0));
        })
        .await
        .expect("a failed answer keeps nothing");
    assert_eq!(kept.clock.dues(), Vec::<Duration>::new());
    kept.router.dispose().await.expect("disposed");
}
impl SessionManager {
    async fn new() -> Self {
        let clock = SteppingClock::new(instants::new_year());
        let transport = ScriptedServer::new(Arc::<SteppingClock>::clone(&clock));
        let router = RouterServer::new(
            Arc::<ScriptedServer>::clone(&transport),
            &RouterServerOptions::default(),
        )
        .expect("a router");
        transport.open(&first(), true);
        transport.open(&second(), true);
        clock.settle().await;
        Self {
            router,
            clock,
            transport,
        }
    }
    fn ended(&self) -> Vec<(ConnectionHandle, u32)> {
        self.transport
            .take()
            .into_iter()
            .map(|(handle, envelope)| {
                let Envelope::Failure { header, failure } = envelope else {
                    panic!("a session's end answers a failure")
                };
                assert_eq!(failure.code, ProtocolCode::SESSION_REQUIRED.get());
                (handle, header.call_id)
            })
            .collect()
    }
}

#[tokio::test]
async fn keeps_the_latest_credential_end_across_subscriptions_and_clears_its_timers_when_the_connection_closes()
 {
    let kept = SessionManager::new().await;
    kept.router
        .owner()
        .run(|state| {
            let ada = Some(SessionIdentifier::Elsewhere {
                id: "ada".to_owned(),
            });
            register(state, (1, first(), 5, Some(NOW + 1_000), ada.clone()));
            register(state, (3, first(), 6, Some(NOW + 2_000), ada.clone()));
            register(state, (1, second(), 5, Some(NOW + 3_000), ada));
        })
        .await
        .expect("two connections keep the credential");
    assert_eq!(
        kept.clock.dues(),
        [Duration::from_secs(2), Duration::from_secs(3)]
    );
    kept.clock.advance(Duration::from_secs(1)).await;
    assert_eq!(kept.ended(), Vec::new());
    kept.router
        .owner()
        .run(|state| {
            unregister_tracked(state, (1, &first())).expect("first subscription gone");
            let identifier = SessionIdentifier::Elsewhere {
                id: "ada".to_owned(),
            };
            register(state, (5, first(), 5, None, Some(identifier.clone())));
            assert_eq!(counts(state), (2, 1));
            assert_eq!(
                resolving(
                    state,
                    (
                        CallSession {
                            data: Some(serde_json::json!("ada")),
                            end: Some(NOW + 1_500),
                            identifier: Some(identifier)
                        },
                        &first()
                    )
                )
                .end,
                None
            );
            clean_tracked(state, &first());
            clean_tracked(state, &first());
            assert_eq!(counts(state), (1, 1));
            assert_eq!(state.kept.keys().cloned().collect::<Vec<_>>(), [second()]);
        })
        .await
        .expect("the open-ended session wins, then its connection clears");
    assert_eq!(kept.clock.dues(), [Duration::from_secs(2)]);
    kept.clock.advance(Duration::from_secs(2)).await;
    assert_eq!(kept.ended(), [(second(), 1)]);
    assert_eq!(kept.clock.dues(), Vec::<Duration>::new());
    kept.router
        .owner()
        .run(|state| {
            assert_eq!(counts(state), (0, 0));
        })
        .await
        .expect("no credential held");
    kept.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn keeps_a_credentials_session_from_its_first_subscription_on_a_connection_to_its_last_timing_its_end_meanwhile_its_connections_session_it_never_keeps()
 {
    let kept = SessionManager::new().await;
    kept.router
        .owner()
        .run(|state| {
            register(state, (1, first(), 5, None, None));
            assert_eq!(counts(state), (0, 0));
        })
        .await
        .expect("a connection's subscription keeps no credential");
    assert_eq!(kept.clock.dues(), Vec::<Duration>::new());
    kept.router
        .owner()
        .run(|state| {
            register(state, (3, first(), 5, Some(NOW + 3_660_000), Some(grace())));
            register(state, (5, first(), 6, Some(NOW + 3_660_000), Some(grace())));
            assert_eq!(counts(state), (1, 1));
            unregister_tracked(state, (3, &first())).expect("one subscription gone");
        })
        .await
        .expect("two subscriptions of one credential");
    assert_eq!(kept.clock.dues(), [Duration::from_mins(61)]);
    kept.router
        .owner()
        .run(|state| {
            unregister_tracked(state, (5, &first())).expect("the last subscription gone");
            assert_eq!(counts(state), (0, 0));
            assert_eq!(
                resolving(state, (session(NOW + 1_000), &first())),
                session(NOW + 1_000)
            );
        })
        .await
        .expect("a session not kept runs with its own end");
    assert_eq!(kept.clock.dues(), Vec::<Duration>::new());
    kept.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn ends_nothing_in_the_turn_after_its_end_was_reached_for_a_session_forgotten_or_renewed_meanwhile()
 {
    let kept = SessionManager::new().await;
    kept.router
        .owner()
        .run(|state| {
            register(state, (1, first(), 5, Some(NOW), Some(grace())));
            unregister_tracked(state, (1, &first())).expect("forgotten in the same turn");
        })
        .await
        .expect("reached, then forgotten");
    kept.clock.settle().await;
    assert_eq!(kept.ended(), Vec::new());
    kept.router
        .owner()
        .run(|state| {
            register(state, (3, first(), 5, Some(NOW), Some(grace())));
            assert_eq!(
                resolving(state, (session(NOW + 60_000), &first())),
                session(NOW + 60_000)
            );
        })
        .await
        .expect("reached, then renewed");
    kept.clock.settle().await;
    assert_eq!(kept.ended(), Vec::new());
    assert_eq!(kept.clock.dues(), [Duration::from_secs(60)]);
    kept.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn moves_a_kept_sessions_end_to_the_later_of_the_two_in_whatever_order_calls_resolve_its_timer_armed_anew_a_call_runs_with_the_end_kept()
 {
    let kept = SessionManager::new().await;
    kept.router
        .owner()
        .run(|state| {
            register(state, (1, first(), 5, Some(NOW + 3_660_000), Some(grace())));
            assert_eq!(
                resolving(state, (session(NOW + 7_260_000), &first())),
                session(NOW + 7_260_000)
            );
        })
        .await
        .expect("a newer credential renews the end");
    assert_eq!(kept.clock.dues(), [Duration::from_mins(121)]);
    kept.router
        .owner()
        .run(|state| {
            assert_eq!(
                resolving(state, (session(NOW + 3_660_000), &first())),
                session(NOW + 7_260_000)
            );
            assert_eq!(
                resolving(state, (session(NOW + 60_000), &second())),
                session(NOW + 60_000)
            );
        })
        .await
        .expect("an older credential moves nothing back, and another connection keeps nothing");
    assert_eq!(kept.clock.dues(), [Duration::from_mins(121)]);
    kept.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn ends_a_session_by_its_identifier_on_every_connection_that_keeps_it_and_forgets_those_of_a_connection_that_closes()
 {
    let kept = SessionManager::new().await;
    kept.router
        .owner()
        .run(|state| {
            register(state, (1, first(), 5, Some(NOW + 3_660_000), Some(grace())));
            register(
                state,
                (1, second(), 5, Some(NOW + 3_660_000), Some(grace())),
            );
            register(
                state,
                (
                    3,
                    second(),
                    6,
                    None,
                    Some(SessionIdentifier::Elsewhere {
                        id: "bob".to_owned(),
                    }),
                ),
            );
        })
        .await
        .expect("two credentials on two connections");
    kept.router.end_session(grace()).await;
    kept.clock.settle().await;
    assert_eq!(kept.ended(), [(first(), 1), (second(), 1)]);
    assert_eq!(kept.clock.dues(), Vec::<Duration>::new());
    kept.router.end_session(grace()).await;
    assert_eq!(kept.ended(), Vec::new());
    kept.router
        .owner()
        .run(|state| {
            clean_tracked(state, &second());
        })
        .await
        .expect("second cleared");
    kept.router
        .end_session(SessionIdentifier::Elsewhere {
            id: "bob".to_owned(),
        })
        .await;
    assert_eq!(kept.ended(), Vec::new());
    kept.router
        .owner()
        .run(|state| {
            assert_eq!(counts(state), (0, 0));
        })
        .await
        .expect("no credential held");
    kept.router.dispose().await.expect("disposed");
}

// spec 13.10
#[tokio::test]
async fn reads_the_session_kept_for_each_subscription_in_it_with_the_end_it_keeps_and_the_own_session_of_one_whose_session_is_kept_no_more()
 {
    let kept = SessionManager::new().await;
    kept.router
        .owner()
        .run(|state| {
            let read = |state: &ServerState, call_id: u32| {
                state
                    .notifications
                    .subscriptions(Some(&first()))
                    .into_iter()
                    .find(|subscription| subscription.call_id == call_id)
                    .map(|subscription| {
                        session_read_by(state, &subscription).map(Arc::unwrap_or_clone)
                    })
            };

            register(state, (1, first(), 5, None, None));
            assert_eq!(read(state, 1), Some(None), "its connection has no session");

            // in flight: its session's end leaves it subscribed
            let subscribed = subscribe_place(
                state,
                (
                    &SubscribingCall {
                        call_id: 3,
                        connection_handle: first(),
                        presented: Some(presented(grace(), Some(NOW + 60_000))),
                        paced: false,
                        series: None,
                    },
                    ProcedureAddress {
                        service_id: 2,
                        procedure_id: 6,
                    },
                ),
            );

            assert_eq!(subscribed.expect("a place"), 3);
            resolving(state, (session(NOW + 120_000), &first()));
            assert_eq!(read(state, 3), Some(Some(session(NOW + 120_000))));
            end_credential_session(state, &grace());
            assert_eq!(
                read(state, 3),
                Some(Some(CallSession {
                    data: Some(serde_json::json!("opening")),
                    ..session(NOW + 60_000)
                }))
            );
        })
        .await
        .expect("each subscription read");
}
