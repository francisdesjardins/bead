//! A connection's timer its clock refuses (spec 13.7): the server's own refusal reported, the
//! connection closed where nothing else bounds its silence; the application's given to its caller.

use core::time::Duration;
use std::sync::{Arc, Mutex};

use super::{Envelope, Fixture, HealthStatus, ServerOptions, locked, procedure};
use crate::credentials::session_manager::Session;
use crate::envelope::payloads::TextCodec;
use crate::failures::errors::{CallError, ProgrammerError};
use crate::router::types::ConnectionHandle;
use crate::runtime::clock::{Clock, Schedule, SharedClock, Timer, TimerCallback};
use crate::runtime::duration::NEVER;
use crate::service::manager::RequestResolverDependencies;
use crate::testing::SteppingClock;
use crate::testing::scripted::ClosingOptions;

// ! three durations apart: a timer is refused by its own
const OWN: Duration = Duration::from_secs(2);
const CONNECTION: Duration = Duration::from_secs(3);
const SESSION: Duration = Duration::from_secs(4);

const REFUSAL: &str = "the clock refuses this timer";

// a stepping clock that refuses the timer of one duration while told to
struct Refusing {
    clock: Arc<SteppingClock>,
    refused: Mutex<Option<Duration>>,
}

impl core::fmt::Debug for Refusing {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter.debug_struct("Refusing").finish_non_exhaustive()
    }
}

impl Clock for Refusing {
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
        if locked(&self.refused).is_some_and(|refused| schedule == Schedule::Once(refused)) {
            return Err(ProgrammerError::new(REFUSAL));
        }

        self.clock.arm(schedule, callback)
    }

    fn activity(&self) -> Option<Arc<crate::testing::Activity>> {
        self.clock.activity()
    }
}

// a server with a timeout of its own, whose procedure 4 answers with no session
struct Refused {
    fixture: Fixture,
    clock: Arc<Refusing>,
    reports: super::Reports,
}

impl Refused {
    fn new() -> Self {
        let clock = Arc::new(Refusing {
            clock: SteppingClock::new(crate::testing::instants::new_year()),
            refused: Mutex::default(),
        });
        let shared: SharedClock = Arc::<Refusing>::clone(&clock);
        let fixture = Fixture::on(
            (shared, Arc::clone(&clock.clock)),
            &ServerOptions {
                connection_inactivity_timeout: Some(OWN),
                ..ServerOptions::default()
            },
        );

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
                    Arc::new(|request, response| response.answer(request.payload)),
                    None,
                ),
                false,
            )
            .expect("registered");

        let reports = fixture.reports();

        Self {
            fixture,
            clock,
            reports,
        }
    }

    fn first(&self) -> ConnectionHandle {
        Arc::clone(&self.fixture.first)
    }

    fn refuse(&self, timeout: Option<Duration>) {
        *locked(&self.clock.refused) = timeout;
    }

    async fn store(&self, (connection, session): (Duration, Duration)) -> Session {
        let sessions = self.fixture.server.sessions();
        let mut made = sessions.create(self.first());

        made.connection_inactivity_timeout = Some(connection);
        made.session_inactivity_timeout = Some(session);
        sessions.set(made).expect("held").await.expect("stored")
    }

    async fn pass(&self, time: Duration) {
        self.fixture.clock.advance(time).await;
    }

    // a message whose timer of `timeout` is refused, its call answered
    async fn answered_though_refused(&self, timeout: Duration) {
        self.refuse(Some(timeout));
        self.fixture.ask(1, (4, None)).await;
        self.refuse(None);

        let envelopes = self.fixture.transport.envelopes(&self.fixture.first);

        assert!(
            matches!(
                envelopes.as_slice(),
                [Envelope::Result { header, payload }]
                    if header.call_id == 1 && payload.as_ref() == b"hi"
            ),
            "{timeout:?}: {envelopes:?}"
        );
    }

    fn reported_once(&self, case: &str) {
        assert_eq!(
            *locked(&self.reports),
            [(REFUSAL.to_owned(), Some(self.first()))],
            "{case}: reported once with its connection"
        );
    }

    fn closed(&self) -> Vec<ConnectionHandle> {
        self.fixture.transport.closed()
    }

    fn dues(&self) -> Vec<Duration> {
        let mut dues = self.fixture.clock.dues();

        dues.sort_unstable();
        dues
    }

    async fn has_session(&self) -> bool {
        self.fixture.server.sessions().has(self.first()).await
    }

    async fn dispose(self) {
        self.fixture.server.dispose().await.expect("disposed");
    }
}

#[tokio::test]
async fn closes_a_connection_whose_timer_its_clock_refuses_as_it_opens_the_refusal_reported_with_it_and_nothing_keeps_it()
 {
    for case in ["it opens", "its first message"] {
        let refused = Refused::new();
        let fixture = &refused.fixture;

        fixture.transport.close_as(&ClosingOptions {
            result: Some(true),
            ..ClosingOptions::default()
        });
        refused.refuse(Some(OWN));

        if case == "it opens" {
            fixture.open().await;
        } else {
            fixture.ask(1, (4, None)).await;
        }

        assert_eq!(refused.closed(), [refused.first()], "{case}: closed once");
        fixture.transport.close_connection(&fixture.first);
        fixture.clock.settle().await;

        refused.reported_once(case);

        let gauges = fixture.server.gauges().await.expect("gauges");

        assert_eq!(gauges.server.counts.get("connections"), Some(&0), "{case}");
        assert_eq!(gauges.server.counts.get("closing"), Some(&0), "{case}");
        assert_eq!(gauges.router.counts.get("connections"), Some(&0), "{case}");
        assert_eq!(gauges.router.orphans, 0, "{case}");
        assert_eq!(
            fixture
                .server
                .health()
                .await
                .expect("a health check")
                .status,
            HealthStatus::Pass,
            "{case}"
        );
        refused.dispose().await;
    }
}

#[tokio::test]
async fn closes_a_connection_whose_timer_its_clock_refuses_as_its_session_ends_the_refusal_reported_with_it_and_the_delete_returns()
 {
    let refused = Refused::new();
    refused.fixture.open().await;
    refused.store((NEVER, NEVER)).await;
    let closed_before = Arc::new(Mutex::new(Vec::new()));
    let (counting, transport) = (
        Arc::clone(&closed_before),
        Arc::clone(&refused.fixture.transport),
    );
    refused
        .fixture
        .server
        .router()
        .on_error(Arc::new(move |_, _| {
            locked(&counting).push(transport.closed().len());
        }));

    refused.refuse(Some(OWN));
    assert!(
        refused
            .fixture
            .server
            .sessions()
            .delete(refused.first())
            .await
            .expect("an own session"),
        "the delete returns"
    );
    refused.fixture.clock.settle().await;

    refused.reported_once("its session ended");
    assert_eq!(*locked(&closed_before), [0], "reported, then closed");
    assert_eq!(refused.closed(), [refused.first()]);
    refused.dispose().await;
}

#[tokio::test]
async fn closes_a_connection_whose_timer_its_clock_refuses_as_its_last_listen_ends_the_refusal_reported_with_it()
 {
    for (case, timeout) in [("with a session", CONNECTION), ("with none", OWN)] {
        let refused = Refused::new();
        refused.fixture.open().await;

        if timeout == CONNECTION {
            refused.store((CONNECTION, SESSION)).await;
        }

        refused.fixture.listen(true).await;
        refused.refuse(Some(timeout));
        refused.fixture.listen(false).await;

        refused.reported_once(case);
        assert_eq!(refused.closed(), [refused.first()], "{case}: closed");
        refused.dispose().await;
    }
}

#[tokio::test]
async fn keeps_a_connection_whose_timer_its_clock_refuses_as_a_message_comes_the_refusal_reported_with_it_its_call_answered_and_the_timer_it_had_running_on()
 {
    const TICK: Duration = Duration::from_millis(1);

    for (case, timeout) in [
        ("the server's own", OWN),
        ("a session's connection", CONNECTION),
        ("a session's own", SESSION),
    ] {
        let refused = Refused::new();
        let has_session = timeout != OWN;
        let half = timeout / 2;
        refused.fixture.open().await;

        if has_session {
            refused.store((CONNECTION, SESSION)).await;
        }

        refused.pass(half).await;
        refused.answered_though_refused(timeout).await;
        refused.reported_once(case);

        refused.pass(half.saturating_sub(TICK)).await;
        assert_eq!(refused.closed(), [], "{case}: kept until its first due");
        assert_eq!(refused.has_session().await, has_session, "{case}");

        refused.pass(TICK).await;
        assert!(!refused.has_session().await, "{case}: at its first due");
        assert_eq!(
            refused.closed().len(),
            usize::from(timeout != SESSION),
            "{case}: a session's own timeout ends the session alone"
        );
        refused.reported_once(case);
        refused.dispose().await;
    }
}

#[tokio::test]
async fn keeps_a_connection_whose_timer_its_clock_refuses_as_a_message_comes_during_a_listen_its_call_answered_and_no_connection_timer_left_running()
 {
    for (case, timeout) in [
        ("its connection timer", CONNECTION),
        ("its session timer", SESSION),
    ] {
        let refused = Refused::new();
        refused.fixture.open().await;
        refused.store((CONNECTION, SESSION)).await;
        refused.fixture.listen(true).await;
        refused.pass(Duration::from_millis(500)).await;

        refused.answered_though_refused(timeout).await;

        refused.reported_once(case);
        assert_eq!(refused.closed(), [], "{case}: kept");
        assert_eq!(
            refused.dues(),
            [Duration::from_millis(3_500)],
            "{case}: the session's timer alone, at its first due"
        );
        refused.dispose().await;
    }
}

#[tokio::test]
async fn an_update_a_reset_or_a_touch_whose_timer_its_clock_refuses_fails_its_caller_the_timer_before_it_running_on_and_nothing_is_reported()
 {
    const ANOTHER: Duration = Duration::from_secs(9);

    for case in [
        "update connection",
        "update session",
        "reset connection",
        "reset session",
        "touch",
    ] {
        let refused = Refused::new();
        let sessions = refused.fixture.server.sessions();
        refused.fixture.open().await;
        let stored = refused.store((CONNECTION, SESSION)).await;
        refused.pass(Duration::from_secs(1)).await;
        // a touch restarts the connection's timer first
        refused.refuse(Some(if case == "touch" { CONNECTION } else { ANOTHER }));

        let updated = Session {
            connection_inactivity_timeout: Some(ANOTHER),
            session_inactivity_timeout: Some(ANOTHER),
            ..stored
        };
        let outcome = match case {
            "update connection" => sessions
                .update_connection_inactivity_timeout(updated)
                .expect("held")
                .await
                .map(drop),
            "update session" => sessions
                .update_session_inactivity_timeout(updated)
                .expect("held")
                .await
                .map(drop),
            "reset connection" => {
                sessions
                    .reset_connection_inactivity_timeout(refused.first(), ANOTHER)
                    .expect("held")
                    .await
            }
            "reset session" => {
                sessions
                    .reset_session_inactivity_timeout(refused.first(), ANOTHER)
                    .expect("held")
                    .await
            }
            _ => sessions.touch(refused.first()).await.map(drop),
        };

        refused.refuse(None);
        assert!(
            matches!(&outcome, Err(CallError::Refused(error)) if error.message() == REFUSAL),
            "{case}: {outcome:?}"
        );

        let held = sessions.get(refused.first()).await.expect("a session");

        assert_eq!(
            (
                held.connection_inactivity_timeout,
                held.session_inactivity_timeout
            ),
            (Some(CONNECTION), Some(SESSION)),
            "{case}: its timeouts as they were"
        );
        assert_eq!(
            refused.dues(),
            [Duration::from_secs(2), Duration::from_secs(3)],
            "{case}: both timers at their first dues"
        );

        refused.pass(Duration::from_secs(1)).await;
        assert_eq!(*locked(&refused.reports), [], "{case}: nothing reported");
        assert_eq!(refused.closed(), [], "{case}: nothing closed");
        refused.pass(Duration::from_secs(1)).await;
        assert_eq!(
            refused.closed(),
            [refused.first()],
            "{case}: at its first due"
        );
        refused.dispose().await;
    }
}
