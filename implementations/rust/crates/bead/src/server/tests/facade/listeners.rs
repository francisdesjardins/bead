//! A session listener that panics: reported once on the router with its session's connection, the
//! listeners after it told, and what the event came from gone on (spec 9.0).

use std::sync::{Arc, Mutex};

use serde_json::json;

use super::{
    Duration, Envelope, Fixture, IDLE, RouterError, ServerListener, ServerOptions, ServerTransport,
    handle_of, is_empty, locked, timed,
};
use crate::duration::NEVER;
use crate::managers::sessions::SessionEvent;
use crate::router::types::ConnectionHandle;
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

    assert!(sessions.delete(first()).await, "deleted");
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

    // the server's own reaction comes first: a session it deletes there is told before the timeout
    for (reached, timeouts, (told, closed)) in [
        (
            "connectionInactivityTimeoutReached",
            (Some(timeout), Some(NEVER)),
            (["connectionInactivityTimeoutReached", "deleted"], 1),
        ),
        (
            "sessionInactivityTimeoutReached",
            (Some(NEVER), Some(timeout)),
            (["deleted", "sessionInactivityTimeoutReached"], 0),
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
