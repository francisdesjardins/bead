//! A session's listeners: one that panics, reported once on the router with its session's
//! connection, the listeners after it told, and what the event came from gone on; what the
//! listeners left hear once one deletes the session; and where the calls one makes go (spec 9.0).

use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use bytes::Bytes;
use serde_json::json;

use super::{
    Command, CommandOptions, Credential, Duration, Envelope, Fixture, IDLE, ProtocolCode,
    RequestResolverDependencies, RouterError, ServerListener, ServerOptions, ServerTransport,
    handle_of, is_empty, locked, procedure, settled, timed,
};
use crate::NotificationResolverDependencies;
use crate::credentials::Credentials;
use crate::credentials::admissions::BeforeRequest;
use crate::credentials::session_manager::SessionEvent;
use crate::envelope::RequestHeader;
use crate::envelope::constants::{EnvelopeKind, ProcedureKind};
use crate::envelope::payloads::TextCodec;
use crate::failures::errors::ResolverError;
use crate::failures::failure::Failure;
use crate::router::types::{ConnectionHandle, Subscriber};
use crate::runtime::duration::NEVER;
use crate::service::identity::Procedure;
use crate::service::manager::{NotifyOptions, ServiceCall};
use crate::testing::acting::request_of;

const fn name_of(event: &SessionEvent) -> &'static str {
    match event {
        SessionEvent::Created(_) => "created",
        SessionEvent::Updated(_) => "updated",
        SessionEvent::Deleted(_) => "deleted",
        SessionEvent::DataChanged { .. } => "dataChanged",
        SessionEvent::LastActivityChanged { .. } => "lastActivityChanged",
        SessionEvent::ConnectionInactivityTimeoutChanged { .. } => {
            "connectionInactivityTimeoutChanged"
        }
        SessionEvent::SessionInactivityTimeoutChanged { .. } => "sessionInactivityTimeoutChanged",
        SessionEvent::ConnectionInactivityTimeoutReached(_) => "connectionInactivityTimeoutReached",
        SessionEvent::SessionInactivityTimeoutReached(_) => "sessionInactivityTimeoutReached",
    }
}

type Names = Arc<Mutex<Vec<&'static str>>>;

// a listener that panics at each event of `at`, then one that hears them all
fn panicking(fixture: &Fixture, at: &'static [&'static str]) -> Names {
    let heard = Names::default();
    let hearing = Arc::clone(&heard);
    let sessions = fixture.server.sessions();

    sessions.on(Arc::new(move |event| {
        let name = name_of(event);

        assert!(!at.contains(&name), "{name}");
    }));
    sessions.on(Arc::new(move |event| locked(&hearing).push(name_of(event))));

    heard
}

fn taken<T>(kept: &Mutex<Vec<T>>) -> Vec<T> {
    core::mem::take(&mut *locked(kept))
}

fn panic_of(name: &str, fixture: &Fixture) -> (String, Option<ConnectionHandle>) {
    (
        format!("a listener panicked: {name}"),
        Some(Arc::clone(&fixture.first)),
    )
}

#[tokio::test]
async fn a_session_listener_that_throws_as_a_call_changes_a_session_is_reported_on_the_router_with_its_connection_the_listeners_after_it_told_and_the_change_stands()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    let first = || Arc::clone(&fixture.first);
    fixture.open().await;
    let reports = fixture.reports();
    let heard = panicking(
        &fixture,
        &[
            "created",
            "updated",
            "dataChanged",
            "connectionInactivityTimeoutChanged",
            "sessionInactivityTimeoutChanged",
            "lastActivityChanged",
            "deleted",
        ],
    );
    let sessions = fixture.server.sessions();
    let told_once = |name: &'static str| {
        assert_eq!(taken(&heard), [name], "the listener after it told");
        assert_eq!(taken(&reports), [panic_of(name, &fixture)], "reported once");
    };

    let mut session = sessions
        .set(sessions.create(first()))
        .expect("held")
        .await
        .expect("stored");
    told_once("created");
    assert_eq!(sessions.get(first()).await, Some(session.clone()));

    session.data = Some(json!("set"));
    let updated = sessions.set(session.clone()).expect("held").await;
    assert_eq!(updated.expect("stored"), session);
    told_once("updated");
    assert_eq!(sessions.get(first()).await, Some(session.clone()));

    session.data = Some(json!("changed"));
    let changed = sessions.update_data(session.clone()).await;
    assert_eq!(changed, Some(session.clone()));
    told_once("dataChanged");
    assert_eq!(sessions.get(first()).await, Some(session.clone()));

    session.connection_inactivity_timeout = Some(Duration::from_secs(30));
    let changed = sessions
        .update_connection_inactivity_timeout(session.clone())
        .expect("held")
        .await;
    assert_eq!(changed.expect("armed"), Some(session.clone()));
    told_once("connectionInactivityTimeoutChanged");
    assert_eq!(sessions.get(first()).await, Some(session.clone()));

    session.session_inactivity_timeout = Some(Duration::from_secs(40));
    let changed = sessions
        .update_session_inactivity_timeout(session.clone())
        .expect("held")
        .await;
    assert_eq!(changed.expect("armed"), Some(session.clone()));
    told_once("sessionInactivityTimeoutChanged");
    assert_eq!(sessions.get(first()).await, Some(session.clone()));

    fixture.advance(1).await;
    session.last_activity += Duration::from_millis(1);
    let touched = sessions.touch(first()).await;
    assert_eq!(touched.expect("armed"), Some(session.clone()));
    told_once("lastActivityChanged");
    assert_eq!(sessions.get(first()).await, Some(session));

    assert!(
        sessions.delete(first()).await.expect("an own session"),
        "deleted"
    );
    told_once("deleted");
    assert_eq!(sessions.get(first()).await, None);

    fixture.clock.settle().await;
    assert_eq!(taken(&reports), [], "nothing reported a second time");
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_session_listener_that_throws_as_a_timer_reaches_its_timeout_is_reported_on_the_router_with_its_connection_the_listeners_after_it_told_and_the_timeout_does_what_it_does()
 {
    let timeout = Duration::from_millis(40);

    // the session its server's own reaction deletes is told behind the timeout
    for (reached, timeouts, (told, closed)) in [
        (
            "connectionInactivityTimeoutReached",
            (Some(timeout), Some(NEVER)),
            (["connectionInactivityTimeoutReached", "deleted"], 1),
        ),
        (
            "sessionInactivityTimeoutReached",
            (Some(NEVER), Some(timeout)),
            (["sessionInactivityTimeoutReached", "deleted"], 0),
        ),
    ] {
        let fixture = Fixture::new(&ServerOptions::default());
        fixture.sessions(timeouts);
        fixture.ask(1, (1, None)).await;
        let reports = fixture.reports();
        let heard = panicking(
            &fixture,
            &[
                "connectionInactivityTimeoutReached",
                "sessionInactivityTimeoutReached",
            ],
        );

        fixture.advance(40).await;

        assert_eq!(taken(&heard), told, "{reached}: told");
        assert_eq!(
            taken(&reports),
            [panic_of(reached, &fixture)],
            "{reached}: reported once"
        );
        assert!(
            !fixture
                .server
                .sessions()
                .has(Arc::clone(&fixture.first))
                .await,
            "{reached}: the session ended"
        );
        assert_eq!(fixture.transport.closed().len(), closed, "{reached}");
        fixture.server.dispose().await.expect("disposed");
    }
}

struct Errors(Arc<Mutex<Vec<String>>>);

impl ServerListener for Errors {
    fn on_error(&self, error: &RouterError, _connection_handle: Option<&ConnectionHandle>) {
        locked(&self.0).push(error.to_string());
    }
}

#[tokio::test]
async fn what_a_session_listener_throws_as_a_message_or_a_close_comes_is_told_on_the_router_s_error_never_the_transport_s()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    fixture.sessions((None, None));
    fixture.ask(1, (1, None)).await;
    let transported = Arc::new(Mutex::new(Vec::new()));
    fixture
        .transport
        .listen(Arc::new(Errors(Arc::clone(&transported))));
    let reports = fixture.reports();
    let heard = panicking(&fixture, &["lastActivityChanged", "deleted"]);

    fixture.advance(1).await;
    fixture.ask(3, (2, None)).await;

    assert!(
        matches!(
            fixture.transport.envelopes(&fixture.first).last(),
            Some(Envelope::Result { header, .. }) if header.call_id == 3
        ),
        "the message's call answered"
    );
    assert_eq!(taken(&heard), ["lastActivityChanged"]);
    assert_eq!(taken(&reports), [panic_of("lastActivityChanged", &fixture)]);

    fixture.transport.close_connection(&fixture.first);
    fixture.clock.settle().await;

    assert_eq!(taken(&heard), ["deleted"]);
    assert_eq!(taken(&reports), [panic_of("deleted", &fixture)]);
    assert_eq!(taken(&transported), Vec::<String>::new());
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn the_listeners_left_hear_the_event_under_way_then_the_end_of_the_session_the_listener_before_them_deleted()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    let sessions = fixture.server.sessions();
    let deleting = sessions.clone();
    let deleted = Arc::new(Mutex::new(Vec::new()));
    let asked = Arc::clone(&deleted);
    let heard = Names::default();
    let hearing = Arc::clone(&heard);

    sessions.on(Arc::new(move |event| {
        if let SessionEvent::Created(session) = event {
            locked(&asked).push(deleting.delete(Arc::clone(&session.connection_handle)));
        }
    }));
    sessions.on(Arc::new(move |event| locked(&hearing).push(name_of(event))));

    stored(&fixture, NEVER).await;
    fixture.clock.settle().await;

    let mut asked = taken(&deleted);

    assert_eq!(asked.len(), 1);
    assert!(asked.remove(0).await.expect("an own session"), "deleted");
    assert_eq!(taken(&heard), ["created", "deleted"]);
    assert!(!sessions.has(Arc::clone(&fixture.first)).await, "gone");
    fixture.server.dispose().await.expect("disposed");
}

// spec 9.0
#[tokio::test]
async fn a_filter_asked_after_one_that_deletes_its_connection_s_session_reads_the_session_its_notification_found()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    let news = fixture.news();
    let sessions = fixture.server.sessions().clone();
    let (first, second) = (Arc::clone(&fixture.first), handle_of(2));

    for handle in [&first, &second] {
        fixture.transport.open(handle, true);
        fixture.clock.settle().await;
        sessions
            .set(sessions.create(Arc::clone(handle)))
            .expect("held")
            .await
            .expect("stored");
        fixture.transport.deliver(
            &Envelope::Request {
                header: RequestHeader {
                    call_id: 1,
                    service_id: 1,
                    procedure_id: 5,
                    credential: None,
                    destination_id: None,
                    opens_subscription: true,
                    paced: false,
                    total: None,
                },
                payload: Bytes::from_static(b"hi"),
            },
            handle,
        );
        fixture.clock.settle().await;
    }

    fixture.transport.take();

    let read = Arc::new(Mutex::new(Vec::new()));
    let (reading, asked, ended) = (Arc::clone(&read), Arc::clone(&first), Arc::clone(&second));

    news.notify(
        "x".to_owned(),
        &NotifyOptions::default().filter(Arc::new(move |subscriber: &Subscriber| {
            locked(&reading).push(subscriber.session.is_some());

            if subscriber.connection_handle == asked {
                drop(sessions.delete(Arc::clone(&ended)));
            }

            subscriber.session.is_some()
        })),
    )
    .await;
    fixture.clock.settle().await;

    let sent: Vec<_> = fixture
        .transport
        .take()
        .into_iter()
        .map(|(handle, envelope)| (handle, envelope.kind()))
        .collect();

    assert_eq!(taken(&read), [true, true]);
    assert_eq!(
        sent,
        [
            (first, EnvelopeKind::Notification),
            (Arc::clone(&second), EnvelopeKind::Notification),
            (second, EnvelopeKind::Failure)
        ]
    );
    fixture.server.dispose().await.expect("disposed");
}

// spec 9.0 and 13.7
#[tokio::test]
async fn a_session_stored_for_a_connection_gone_is_told_created_then_deleted() {
    let fixture = Fixture::new(&ServerOptions::default());
    let sessions = fixture.server.sessions();
    let heard = Names::default();
    let hearing = Arc::clone(&heard);

    sessions.on(Arc::new(move |event| locked(&hearing).push(name_of(event))));
    sessions
        .set(sessions.create(Arc::clone(&fixture.first)))
        .expect("held")
        .await
        .expect("stored");
    fixture.clock.settle().await;

    assert_eq!(taken(&heard), ["created", "deleted"]);
    assert!(!sessions.has(Arc::clone(&fixture.first)).await, "gone");
    fixture.server.dispose().await.expect("disposed");
}

// spec 9.0
#[tokio::test]
async fn a_session_s_listener_taken_off_before_its_event_is_told_does_not_hear_it() {
    let fixture = Fixture::new(&ServerOptions::default());
    let sessions = fixture.server.sessions();
    let heard = Names::default();
    let (leaving_heard, left_heard) = (Arc::clone(&heard), Arc::clone(&heard));
    let leaving = sessions.on(Arc::new(move |event| {
        if name_of(event) == "deleted" {
            locked(&leaving_heard).push("the listener taken off");
        }
    }));
    let acting = sessions.clone();

    sessions.on(Arc::new(move |event| {
        if let SessionEvent::Created(session) = event {
            drop(acting.delete(Arc::clone(&session.connection_handle)));
            acting.off(leaving);
        }

        if name_of(event) == "deleted" {
            locked(&left_heard).push("the listener left");
        }
    }));
    stored(&fixture, NEVER).await;
    fixture.clock.settle().await;

    // the one left is told after the one taken off would be
    assert_eq!(taken(&heard), ["the listener left"]);
    fixture.server.dispose().await.expect("disposed");
}

// spec 9.0
#[tokio::test]
async fn a_session_s_listener_added_before_its_event_is_told_hears_it() {
    // a listener makes the end, or the server as it reacts to a timeout
    for at in ["created", "sessionInactivityTimeoutReached"] {
        let fixture = Fixture::new(&ServerOptions::default());
        let sessions = fixture.server.sessions();
        let heard = Names::default();
        let hearing = Arc::clone(&heard);
        let acting = sessions.clone();
        let handle = Arc::clone(&fixture.first);

        sessions.on(Arc::new(move |event| {
            if name_of(event) == at {
                let adding = Arc::clone(&hearing);

                drop(acting.delete(Arc::clone(&handle)));
                acting.on(Arc::new(move |event| {
                    locked(&adding).push(name_of(event));
                }));
            }
        }));
        stored(&fixture, Duration::from_millis(30)).await;
        fixture.advance(30).await;

        assert_eq!(taken(&heard), ["deleted"], "{at}");
        fixture.server.dispose().await.expect("disposed");
    }
}

// docs/support.md, the row on an event raised on another connection
#[tokio::test]
async fn an_event_a_session_s_listener_raises_on_another_connection_is_told_in_this_side_s_order() {
    let fixture = Fixture::new(&ServerOptions::default());
    let sessions = fixture.server.sessions();
    let heard = Names::default();
    let hearing = Arc::clone(&heard);
    let acting = sessions.clone();
    let first = Arc::clone(&fixture.first);
    let second = handle_of(2);

    stored(&fixture, NEVER).await;
    sessions.on(Arc::new(move |event| {
        if name_of(event) == "created" {
            drop(acting.delete(Arc::clone(&first)));
        }
    }));
    sessions.on(Arc::new(move |event| {
        locked(&hearing).push(name_of(event));
    }));
    fixture.transport.open(&second, true);
    fixture.clock.settle().await;
    sessions
        .set(sessions.create(second))
        .expect("held")
        .await
        .expect("stored");
    fixture.clock.settle().await;

    assert_eq!(taken(&heard), ["created", "deleted"]);
    fixture.server.dispose().await.expect("disposed");
}

// spec 9.0 and 13.7
#[tokio::test]
async fn a_session_s_timeout_is_told_then_the_end_of_the_session_it_ends() {
    let fixture = Fixture::new(&ServerOptions::default());

    stored(&fixture, Duration::from_millis(30)).await;

    let heard = Names::default();
    let hearing = Arc::clone(&heard);

    fixture
        .server
        .sessions()
        .on(Arc::new(move |event| locked(&hearing).push(name_of(event))));
    fixture.advance(30).await;

    assert_eq!(
        taken(&heard),
        ["sessionInactivityTimeoutReached", "deleted"]
    );
    fixture.server.dispose().await.expect("disposed");
}

type Made = Arc<Mutex<Vec<ServiceCall<String>>>>;

// has a listener of the event named ask the fixture's command of its session's connection, the first
// time alone, and keeps the call it made
fn asking_at(fixture: &Fixture, at: &'static str) -> Made {
    let made = Made::default();
    let making = Arc::clone(&made);
    let command: Command<TextCodec, TextCodec> = fixture.command();

    fixture.server.sessions().on(Arc::new(move |event| {
        let mut calls = locked(&making);

        if name_of(event) == at && calls.is_empty() {
            calls.push(
                command
                    .call("now".to_owned(), &CommandOptions::default())
                    .expect("a call"),
            );
        }
    }));

    made
}

// what the client reads, in order: a request by its procedure, a failure by its code
fn read_by_client(fixture: &Fixture) -> Vec<(&'static str, u16)> {
    fixture
        .transport
        .envelopes(&fixture.first)
        .iter()
        .map(|envelope| match envelope {
            Envelope::Request { header, .. } => ("REQUEST", header.procedure_id),
            Envelope::Failure { failure, .. } => ("FAILURE", failure.code.get()),
            Envelope::Result { .. } => ("RESULT", 0),
            Envelope::Notification { .. }
            | Envelope::Cancel { .. }
            | Envelope::Chunk { .. }
            | Envelope::Credit { .. } => ("OTHER", 0),
        })
        .collect()
}

// the fixture's connection open, a session stored for it
async fn stored(fixture: &Fixture, session_timeout: Duration) -> SystemTime {
    fixture.open().await;

    let sessions = fixture.server.sessions();
    let mut session = sessions.create(Arc::clone(&fixture.first));

    session.session_inactivity_timeout = Some(session_timeout);

    let stored = sessions.set(session).expect("held").await;

    stored.expect("stored").last_activity
}

// spec 9.0
#[tokio::test]
async fn a_call_a_session_listener_makes_as_a_message_comes_goes_behind_what_that_message_s_turn_answers()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    stored(&fixture, NEVER).await;
    let made = asking_at(&fixture, "lastActivityChanged");
    let Envelope::Request { header, payload } = request_of(1) else {
        panic!("a request");
    };

    // * its activity is told once the millisecond changed
    fixture.advance(1).await;
    fixture.transport.deliver(
        &Envelope::Request {
            header: RequestHeader {
                service_id: 8,
                ..header
            },
            payload,
        },
        &fixture.first,
    );
    fixture.clock.settle().await;

    assert_eq!(
        read_by_client(&fixture),
        [
            ("FAILURE", ProtocolCode::SERVICE_UNKNOWN.get().get()),
            ("REQUEST", 3)
        ]
    );
    assert_eq!(locked(&made).len(), 1);
    fixture.server.dispose().await.expect("disposed");
}

// spec 9.0
#[tokio::test]
async fn the_failures_of_the_subscriptions_of_a_session_its_listener_deletes_as_a_message_comes_go_behind_what_that_message_s_turn_answers()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    let _news = fixture.news();
    stored(&fixture, NEVER).await;
    fixture.subscribe(1, None).await;
    assert_eq!(read_by_client(&fixture), [("RESULT", 0)]);
    let deleting = fixture.server.sessions().clone();
    fixture.server.sessions().on(Arc::new(move |event| {
        if let SessionEvent::LastActivityChanged { session, .. } = event {
            drop(deleting.delete(Arc::clone(&session.connection_handle)));
        }
    }));
    let Envelope::Request { header, payload } = request_of(3) else {
        panic!("a request");
    };

    fixture.advance(1).await;
    fixture.transport.deliver(
        &Envelope::Request {
            header: RequestHeader {
                service_id: 8,
                ..header
            },
            payload,
        },
        &fixture.first,
    );
    fixture.clock.settle().await;

    assert_eq!(
        read_by_client(&fixture),
        [
            ("RESULT", 0),
            ("FAILURE", ProtocolCode::SERVICE_UNKNOWN.get().get()),
            ("FAILURE", ProtocolCode::SESSION_REQUIRED.get().get())
        ]
    );
    fixture.server.dispose().await.expect("disposed");
}

// spec 9.0
#[tokio::test]
async fn a_call_whose_session_the_turn_ahead_of_it_ends_runs_in_the_session_it_came_in() {
    let fixture = Fixture::new(&ServerOptions::default());
    let deleting = fixture.server.sessions().clone();
    let (transport, first) = (Arc::clone(&fixture.transport), Arc::clone(&fixture.first));
    let ending = BeforeRequest::new(
        move |_| {
            let Envelope::Request { header, payload } = request_of(3) else {
                panic!("a request");
            };
            let second = Envelope::Request {
                header: RequestHeader {
                    service_id: 1,
                    procedure_id: 2,
                    ..header
                },
                payload,
            };

            transport.deliver(&second, &first);
            drop(deleting.delete(Arc::clone(&first)));

            true
        },
        None,
    );

    fixture.sessions((None, None));
    fixture
        .server
        .services()
        .get_request_resolver(
            &procedure(6),
            RequestResolverDependencies {
                before_request: Some(ending),
                ..RequestResolverDependencies::new(TextCodec, TextCodec)
            },
        )
        .expect("ending")
        .register(
            (
                Arc::new(|request, response| response.answer(request.payload)),
                None,
            ),
            false,
        )
        .expect("registered");
    stored(&fixture, NEVER).await;
    fixture.ask(1, (6, None)).await;

    assert_eq!(read_by_client(&fixture), [("RESULT", 0), ("RESULT", 0)]);
    assert!(
        !fixture
            .server
            .sessions()
            .has(Arc::clone(&fixture.first))
            .await,
        "ended"
    );
    fixture.server.dispose().await.expect("disposed");
}

// spec 9.0
#[tokio::test]
async fn a_call_whose_session_a_listener_deletes_as_its_message_comes_runs_in_the_session_it_came_in()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    let deleting = fixture.server.sessions().clone();

    fixture.sessions((None, None));
    stored(&fixture, NEVER).await;
    fixture.server.sessions().on(Arc::new(move |event| {
        if let SessionEvent::LastActivityChanged { session, .. } = event {
            drop(deleting.delete(Arc::clone(&session.connection_handle)));
        }
    }));
    fixture.advance(1).await;
    fixture.ask(1, (2, None)).await;
    // the next one, in none, is refused
    fixture.ask(3, (2, None)).await;

    assert_eq!(
        read_by_client(&fixture),
        [
            ("RESULT", 0),
            ("FAILURE", ProtocolCode::SESSION_REQUIRED.get().get())
        ]
    );
    fixture.server.dispose().await.expect("disposed");
}

// spec 13.6 and 9.0
#[tokio::test]
async fn a_call_that_subscribes_in_a_session_a_listener_deletes_as_its_message_comes_is_ended_right_behind_its_answer()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    let news = fixture.news();
    let deleting = fixture.server.sessions().clone();

    stored(&fixture, NEVER).await;
    fixture.server.sessions().on(Arc::new(move |event| {
        if let SessionEvent::LastActivityChanged { session, .. } = event {
            drop(deleting.delete(Arc::clone(&session.connection_handle)));
        }
    }));
    fixture.advance(1).await;
    fixture.subscribe(1, None).await;

    let ended = [
        ("RESULT", 0),
        ("FAILURE", ProtocolCode::SESSION_REQUIRED.get().get()),
    ];

    assert_eq!(read_by_client(&fixture), ended);
    // no notification reaches it
    news.notify("x".to_owned(), &NotifyOptions::default()).await;
    fixture.clock.settle().await;
    assert_eq!(read_by_client(&fixture), ended);
    fixture.server.dispose().await.expect("disposed");
}

// spec 13.6
#[tokio::test]
async fn a_call_that_would_subscribe_refused_once_its_session_ended_gets_its_failure_alone() {
    let fixture = Fixture::new(&ServerOptions::default());
    let deleting = fixture.server.sessions().clone();
    let _news = fixture
        .server
        .services()
        .get_notification_resolver(
            &Procedure {
                procedure_kind: Some(ProcedureKind::Notifies),
                ..procedure(5)
            },
            NotificationResolverDependencies::new(
                RequestResolverDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("news")
        .on(Arc::new(move |request, response| {
            let deleting = deleting.clone();

            Box::pin(async move {
                response
                    .register_notification()
                    .await
                    .map_err(ResolverError::other)?;
                deleting
                    .delete(request.connection_handle)
                    .await
                    .expect("an own session");
                response
                    .fail(&Failure::application(
                        core::num::NonZeroU16::new(7).expect("a code"),
                        "",
                    ))
                    .await
            })
        }))
        .expect("registered");

    stored(&fixture, NEVER).await;
    fixture.subscribe(1, None).await;
    fixture.clock.settle().await;
    assert_eq!(read_by_client(&fixture), [("FAILURE", 7)]);
    fixture.server.dispose().await.expect("disposed");
}

// spec 9.0
#[tokio::test]
async fn a_call_a_session_listener_makes_as_a_message_comes_goes_among_what_that_message_s_turn_defers_in_the_order_deferred()
 {
    let fixture = Fixture::new(&ServerOptions {
        credentials: Some(Credentials {
            verify: Some(Arc::new(|_, _| Box::pin(async { Ok(None) }))),
            ..Credentials::default()
        }),
        ..ServerOptions::default()
    });
    fixture.sessions((None, None));
    stored(&fixture, NEVER).await;
    let made = asking_at(&fixture, "lastActivityChanged");

    fixture.advance(1).await;
    // * its transport carried nothing beside it: the refusal is deferred
    fixture.ask(1, (1, Some(Credential::Elsewhere))).await;

    assert_eq!(
        read_by_client(&fixture),
        [
            ("REQUEST", 3),
            ("FAILURE", ProtocolCode::SESSION_REQUIRED.get().get())
        ]
    );
    assert_eq!(locked(&made).len(), 1);
    fixture.server.dispose().await.expect("disposed");
}

// spec 9.0
#[tokio::test]
async fn a_call_a_session_listener_makes_as_its_connection_closes_fails_unsent() {
    let fixture = Fixture::new(&ServerOptions::default());
    stored(&fixture, NEVER).await;
    let traced = Arc::new(Mutex::new(Vec::new()));
    let tracing = Arc::clone(&traced);

    fixture
        .server
        .router()
        .on_debug(Arc::new(move |direction, _| {
            locked(&tracing).push(direction);
        }));

    let made = asking_at(&fixture, "deleted");

    fixture.transport.close_connection(&fixture.first);
    fixture.clock.settle().await;

    let call = locked(&made).pop().expect("a call made");

    assert_eq!(
        settled(call).await,
        Err(format!("{} is not an open connection", fixture.first))
    );
    assert_eq!(taken(&traced), []);
    fixture.server.dispose().await.expect("disposed");
}

// spec 13.7
#[tokio::test]
async fn a_call_a_session_listener_makes_as_a_session_timeout_ends_its_session_goes_behind_the_failures_of_its_subscriptions()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    let _news = fixture.news();
    stored(&fixture, Duration::from_millis(30)).await;
    fixture.subscribe(1, None).await;
    assert_eq!(read_by_client(&fixture), [("RESULT", 0)]);
    let made = asking_at(&fixture, "sessionInactivityTimeoutReached");

    fixture.advance(30).await;

    assert_eq!(
        read_by_client(&fixture),
        [
            ("RESULT", 0),
            ("FAILURE", ProtocolCode::SESSION_REQUIRED.get().get()),
            ("REQUEST", 3)
        ]
    );
    assert_eq!(locked(&made).len(), 1);
    fixture.server.dispose().await.expect("disposed");
}

// spec 9.0
#[tokio::test]
async fn a_call_a_session_listener_makes_as_a_resolver_stores_its_session_goes_ahead_of_what_that_resolver_answers()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    // * its resolver awaits its store before it answers
    fixture.sessions((None, None));
    fixture.open().await;
    let made = asking_at(&fixture, "created");

    fixture.ask(1, (1, None)).await;

    assert_eq!(read_by_client(&fixture), [("REQUEST", 3), ("RESULT", 0)]);
    assert_eq!(locked(&made).len(), 1);
    fixture.server.dispose().await.expect("disposed");
}

// spec 13.7
#[tokio::test]
async fn a_resolver_reads_its_session_s_activity_as_of_its_own_message() {
    let fixture = Fixture::new(&ServerOptions::default());
    let sessions = fixture.server.sessions().clone();
    let read = Arc::new(Mutex::new(Vec::new()));
    let reading = Arc::clone(&read);

    fixture
        .server
        .services()
        .get_request_resolver(
            &procedure(4),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("whoami")
        .register(
            (
                Arc::new(move |request, response| {
                    let session = sessions.get(request.connection_handle);
                    let reading = Arc::clone(&reading);

                    Box::pin(async move {
                        let activity = session.await.map(|session| session.last_activity);

                        locked(&reading).push(activity);
                        response.answer(String::new()).await
                    })
                }),
                None,
            ),
            false,
        )
        .expect("registered");

    let opened = stored(&fixture, NEVER).await;

    fixture.advance(60).await;
    fixture.ask(1, (4, None)).await;

    assert_eq!(read_by_client(&fixture), [("RESULT", 0)]);
    assert_eq!(taken(&read), [Some(opened + Duration::from_millis(60))]);
    fixture.server.dispose().await.expect("disposed");
}

// spec 13.7
#[tokio::test]
async fn what_a_server_whose_router_alone_was_disposed_hears_of_its_transport() {
    let fixture = Fixture::new(&timed());
    fixture.open().await;
    let sessions = fixture.server.sessions();
    let session = sessions.create(Arc::clone(&fixture.first));
    sessions.set(session).expect("held").await.expect("stored");
    let heard = panicking(&fixture, &[]);

    fixture.server.router().dispose().await.expect("disposed");
    fixture.transport.close_connection(&fixture.first);
    fixture.clock.settle().await;

    let gauges = fixture.server.gauges().await.expect("gauges");
    assert_eq!(
        (
            gauges.server.counts["connections"],
            gauges.sessions.counts["sessions"]
        ),
        (0, 0)
    );
    assert_eq!(taken(&heard), ["deleted"]);

    let second = handle_of(2);
    fixture.transport.open(&second, true);
    fixture.clock.settle().await;

    let gauges = fixture.server.gauges().await.expect("gauges");
    assert_eq!(
        (
            gauges.server.counts["connections"],
            gauges.server.counts["idle"]
        ),
        (1, 1),
        "counted and timed"
    );

    // * a message puts its close off, a listen held stops it, and that listen's end counts it afresh
    fixture.clock.advance(IDLE * 3 / 4).await;
    fixture.transport.deliver(&request_of(1), &second);
    fixture.clock.advance(IDLE * 3 / 4).await;
    assert_eq!(fixture.transport.closed(), [], "put off");
    fixture.transport.tell_listen(true, &second);
    fixture.clock.advance(IDLE * 2).await;
    assert_eq!(fixture.transport.closed(), [], "a listen held");
    fixture.transport.tell_listen(false, &second);
    fixture.clock.advance(IDLE * 2).await;
    assert_eq!(fixture.transport.closed(), [Arc::clone(&second)]);

    fixture.transport.close_connection(&second);
    fixture.clock.settle().await;

    let gauges = fixture.server.gauges().await.expect("gauges");
    assert!(is_empty(&gauges.server), "{gauges:?}");

    fixture.server.dispose().await.expect("disposed");
    assert_eq!(fixture.transport.listener_count(), 0);
}
