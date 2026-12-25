//! The server facade over a scripted transport: sessions, inactivity, listens and disposal.

mod clocks;
mod listeners;
mod refused_timers;
mod relay;
mod session_rest;

use core::sync::atomic::{AtomicUsize, Ordering};
use core::time::Duration;
use std::sync::{Arc, Mutex, PoisonError};

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use crate::NotificationResolverDependencies;
use crate::credentials::admissions::require_session;
use crate::credentials::session_manager::SessionManagerOptions;
use crate::credentials::session_token::SessionToken;
use crate::envelope::constants::{EnvelopeKind, ProcedureKind, ProtocolCode, RouterSide};
use crate::envelope::{Credential, Envelope, RequestHeader};
use crate::failures::errors::{CallError, ResolverError};
use crate::router::core::AdmissionRequest;
use crate::router::types::{
    BoxFuture, CallSession, ConnectionHandle, RouterError, TransportMessage,
};
use crate::runtime::clock::SharedClock;
use crate::server::{HealthStatus, LayerGauges, Server, ServerOptions};
use crate::service::identity::Procedure;
use crate::service::manager::{
    Command, CommandOptions, RequestDependencies, RequestResolverDependencies,
};
use crate::testing::SteppingClock;
use crate::testing::acting::{
    ActingServer, BREAKS, BROKEN, Breaking, Heard, ITS_OWN, RefusingClock, UNANSWERED, UNCLEARED,
    UNSENT, answer_of, asked, call_of_server, holding_one, request_of, settled, text_frame,
};
use crate::testing::scripted::{ClosingOptions, ScriptedServer, handle_of};
use crate::transport::{ServerListener, ServerTransport, TransportServerRefusal};

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn procedure(id: u16) -> Procedure {
    Procedure {
        service_id: 1,
        procedure_id: id,
        procedure_name: match id {
            1 => "openSession",
            2 => "echo",
            3 => "closeSession",
            4 => "whoami",
            5 => "news",
            _ => "unknown",
        }
        .to_owned(),
        service_revision: 1,
        procedure_kind: Some(ProcedureKind::Request),
        maximum_payload_bytes: None,
        deprecation: None,
    }
}

type Reports = Arc<Mutex<Vec<(String, Option<ConnectionHandle>)>>>;

struct Fixture {
    clock: Arc<SteppingClock>,
    transport: Arc<ScriptedServer>,
    server: Server,
    first: ConnectionHandle,
}

#[tokio::test]
async fn takes_the_sessions_defaults_through_its_server_options() {
    let fixture = Fixture::new(&ServerOptions {
        sessions: Some(SessionManagerOptions {
            connection_inactivity_timeout: Some(Duration::from_millis(33)),
            session_inactivity_timeout: Some(Duration::from_millis(47)),
            ..SessionManagerOptions::default()
        }),
        ..ServerOptions::default()
    });
    fixture.transport.open(&fixture.first, true);
    fixture.clock.settle().await;
    let sessions = fixture.server.sessions();
    let mut session = sessions.create(Arc::clone(&fixture.first));
    session.connection_inactivity_timeout = None;
    session.session_inactivity_timeout = None;
    let stored = sessions
        .set(session)
        .expect("a session")
        .await
        .expect("stored");

    assert_eq!(
        stored.connection_inactivity_timeout,
        Some(Duration::from_millis(33))
    );
    assert_eq!(
        stored.session_inactivity_timeout,
        Some(Duration::from_millis(47))
    );
    assert_eq!(sessions.get(Arc::clone(&fixture.first)).await, Some(stored));
    fixture.server.dispose().await.expect("disposed");
}

// a command's, whose timeout the tests pass
fn command_options() -> CommandOptions {
    CommandOptions::default().timeout(Duration::from_millis(10))
}

impl Fixture {
    fn new(options: &ServerOptions) -> Self {
        let clock = SteppingClock::new(crate::testing::instants::new_year());

        Self::on((Arc::<SteppingClock>::clone(&clock), clock), options)
    }

    // on `shared`, a clock over `clock`
    fn on((shared, clock): (SharedClock, Arc<SteppingClock>), options: &ServerOptions) -> Self {
        let transport = ScriptedServer::new(shared);
        let wire: Arc<dyn ServerTransport> = Arc::<ScriptedServer>::clone(&transport);
        let server = Server::new(wire, options).expect("a server");
        Self {
            clock,
            transport,
            server,
            first: handle_of(1),
        }
    }

    // what its router reports from now on, each with its connection
    fn reports(&self) -> Reports {
        let reports = Reports::default();
        let reporting = Arc::clone(&reports);

        self.server.router().on_error(Arc::new(
            move |error: &RouterError, handle: Option<&ConnectionHandle>| {
                locked(&reporting).push((error.to_string(), handle.cloned()));
            },
        ));

        reports
    }

    fn idle(timeout: u64) -> Self {
        Self::new(&ServerOptions {
            connection_inactivity_timeout: Some(Duration::from_millis(timeout)),
            ..ServerOptions::default()
        })
    }

    fn sessions(&self, timeouts: (Option<Duration>, Option<Duration>)) {
        let sessions = self.server.sessions().clone();
        self.server
            .services()
            .get_request_resolver(
                &procedure(1),
                RequestResolverDependencies::new(
                    crate::envelope::payloads::TextCodec,
                    crate::envelope::payloads::TextCodec,
                ),
            )
            .expect("openSession")
            .register(
                (
                    Arc::new(move |request, response| {
                        let mut session = sessions.create(request.connection_handle);
                        session.connection_inactivity_timeout = timeouts.0;
                        session.session_inactivity_timeout = timeouts.1;
                        let stored = sessions.set(session).expect("a session");
                        Box::pin(async move {
                            let stored = stored.await.map_err(ResolverError::other)?;
                            response
                                .answer(stored.session_token.expect("drawn").to_string())
                                .await
                        })
                    }),
                    None,
                ),
                false,
            )
            .expect("registered");
        self.server
            .services()
            .get_request_resolver(
                &procedure(2),
                RequestResolverDependencies {
                    before_request: Some(require_session()),
                    ..RequestResolverDependencies::new(
                        crate::envelope::payloads::TextCodec,
                        crate::envelope::payloads::TextCodec,
                    )
                },
            )
            .expect("echo")
            .register(
                (
                    Arc::new(|request, response| response.answer(request.payload)),
                    None,
                ),
                false,
            )
            .expect("registered");
    }

    async fn ask(&self, call_id: u32, (id, credential): (u16, Option<Credential>)) {
        self.transport.deliver(
            &Envelope::Request {
                header: RequestHeader {
                    call_id,
                    service_id: 1,
                    procedure_id: id,
                    credential,
                    destination_id: None,
                    opens_subscription: false,
                    paced: false,
                    total: None,
                },
                payload: Bytes::from_static(b"hi"),
            },
            &self.first,
        );
        self.clock.settle().await;
    }

    async fn open(&self) {
        self.transport.open(&self.first, true);
        self.clock.settle().await;
    }

    async fn listen(&self, held: bool) {
        self.transport.tell_listen(held, &self.first);
        self.clock.settle().await;
    }

    async fn advance(&self, ms: u64) {
        self.clock.advance(Duration::from_millis(ms)).await;
    }

    fn command(
        &self,
    ) -> Command<crate::envelope::payloads::TextCodec, crate::envelope::payloads::TextCodec> {
        self.server
            .services()
            .get_command(
                &Procedure {
                    procedure_kind: Some(ProcedureKind::Command),
                    ..procedure(3)
                },
                RequestDependencies::new(
                    crate::envelope::payloads::TextCodec,
                    crate::envelope::payloads::TextCodec,
                ),
            )
            .expect("a command")
            .to(&self.first)
    }

    fn news(&self) -> crate::service::manager::Notifier<crate::envelope::payloads::TextCodec> {
        self.server
            .services()
            .get_notification_resolver(
                &Procedure {
                    procedure_kind: Some(ProcedureKind::Notifies),
                    ..procedure(5)
                },
                NotificationResolverDependencies::new(
                    RequestResolverDependencies {
                        before_request: Some(require_session()),
                        ..RequestResolverDependencies::new(
                            crate::envelope::payloads::TextCodec,
                            crate::envelope::payloads::TextCodec,
                        )
                    },
                    crate::envelope::payloads::TextCodec,
                ),
            )
            .expect("news")
            .on(Arc::new(|_, response| response.answer(String::new())))
            .expect("registered")
    }

    async fn subscribe(&self, call_id: u32, credential: Option<Credential>) {
        self.transport.deliver(
            &Envelope::Request {
                header: RequestHeader {
                    call_id,
                    service_id: 1,
                    procedure_id: 5,
                    credential,
                    opens_subscription: true,
                    destination_id: None,
                    paced: false,
                    total: None,
                },
                payload: Bytes::from_static(b"hi"),
            },
            &self.first,
        );
        self.clock.settle().await;
    }
}

#[tokio::test]
async fn a_session_is_made_by_a_request_and_its_connection_learns_the_token_once() {
    let fixture = Fixture::new(&ServerOptions::default());
    fixture.sessions((None, None));
    fixture.ask(1, (2, None)).await;
    fixture.ask(3, (1, None)).await;
    fixture.ask(5, (2, None)).await;
    let token = fixture
        .server
        .sessions()
        .session_token_of(Arc::clone(&fixture.first))
        .await
        .expect("stored");
    let envelopes = fixture.transport.envelopes(&fixture.first);
    assert_eq!(envelopes.len(), 3);
    assert!(
        matches!(&envelopes[0], Envelope::Failure { header, failure } if header.call_id == 1 && header.credential.is_none() && failure.code == ProtocolCode::SESSION_REQUIRED.get())
    );
    assert!(
        matches!(&envelopes[1], Envelope::Result { header, payload } if header.call_id == 3 && header.credential == Some(Credential::Opaque(token)) && payload == token.to_string().as_bytes())
    );
    assert!(
        matches!(&envelopes[2], Envelope::Result { header, payload } if header.call_id == 5 && header.credential.is_none() && payload == b"hi".as_slice())
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn the_end_of_a_session_is_announced_on_the_next_answer_and_a_session_replaced_is_announced()
{
    let fixture = Fixture::new(&ServerOptions::default());
    fixture.sessions((None, None));
    let sessions = fixture.server.sessions().clone();
    fixture
        .server
        .services()
        .get_request_resolver(
            &procedure(3),
            RequestResolverDependencies::new(
                crate::envelope::payloads::TextCodec,
                crate::envelope::payloads::TextCodec,
            ),
        )
        .expect("logout")
        .register(
            (
                Arc::new(move |request, response| {
                    let deleted = sessions.delete(request.connection_handle);
                    Box::pin(async move {
                        assert!(deleted.await);
                        response.answer("bye".to_owned()).await
                    })
                }),
                None,
            ),
            false,
        )
        .expect("registered");
    fixture.ask(1, (1, None)).await;
    let opened = fixture
        .server
        .sessions()
        .session_token_of(Arc::clone(&fixture.first))
        .await
        .expect("opened");
    fixture.ask(3, (1, None)).await;
    let replaced = fixture
        .server
        .sessions()
        .session_token_of(Arc::clone(&fixture.first))
        .await
        .expect("replaced");
    assert_ne!(opened, replaced);
    fixture.ask(5, (3, None)).await;
    fixture.ask(7, (2, None)).await;
    assert_eq!(
        fixture
            .transport
            .envelopes(&fixture.first)
            .iter()
            .map(|envelope| envelope.header().credential().cloned())
            .collect::<Vec<_>>(),
        [
            Some(Credential::Opaque(opened)),
            Some(Credential::Opaque(replaced)),
            Some(Credential::None),
            None
        ]
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn require_session_refuses_a_call_in_none_with_session_required_testing_the_call_s_session_never_its_connection_s()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    fixture.open().await;
    fixture
        .server
        .sessions()
        .get_or_else_set(Arc::clone(&fixture.first))
        .await
        .expect("stored");
    let admission = require_session();
    let mut request = AdmissionRequest {
        connection_handle: Arc::clone(&fixture.first),
        header: RequestHeader {
            call_id: 1,
            service_id: 1,
            procedure_id: 2,
            credential: None,
            destination_id: None,
            opens_subscription: false,
            paced: false,
            total: None,
        },
        session: None,
        carried: None,
    };
    assert!(
        admission.admission(RouterSide::Server)(&request)
            .expect("judged")
            .is_some()
    );
    assert_eq!(
        admission.refusal().expect("its refusal").protocol_code(),
        Some(ProtocolCode::SESSION_REQUIRED)
    );
    assert_eq!(
        admission.refusal().expect("its refusal").detail(),
        "the call runs in no session"
    );
    request.session = Some(Arc::new(CallSession::default()));
    assert!(
        admission.admission(RouterSide::Server)(&request)
            .expect("judged")
            .is_none()
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn each_message_is_activity_a_connection_that_speaks_keeps_going_a_silent_one_is_closed() {
    let fixture = Fixture::new(&ServerOptions::default());
    fixture.sessions((Some(Duration::from_millis(80)), None));
    fixture.ask(1, (1, None)).await;
    for (call_id, malformed) in [(3, false), (5, true), (7, false)] {
        fixture.advance(40).await;
        if malformed {
            fixture.transport.deliver_message(
                &TransportMessage {
                    data: Bytes::from_static(&[0x0a, 0x02]),
                    ..TransportMessage::default()
                },
                &fixture.first,
            );
            fixture.clock.settle().await;
        } else {
            fixture.ask(call_id, (99, None)).await;
        }
        assert_eq!(fixture.clock.dues(), [Duration::from_millis(80)]);
    }
    assert_eq!(fixture.transport.closed().len(), 0);
    assert!(
        fixture
            .server
            .sessions()
            .has(Arc::clone(&fixture.first))
            .await
    );
    fixture.advance(79).await;
    assert_eq!(fixture.transport.closed().len(), 0);
    fixture.advance(1).await;
    assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn closes_a_connection_silent_for_a_millisecond_or_the_longest_timer_at_its_due() {
    for timeout in [1, 2_147_483_647] {
        let fixture = Fixture::idle(timeout);
        fixture.open().await;
        fixture.advance(timeout - 1).await;
        assert_eq!(fixture.transport.closed().len(), 0);
        fixture.advance(1).await;
        assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
        assert_eq!(fixture.server.sessions().all().await.len(), 0);
        fixture.server.dispose().await.expect("disposed");
    }
}

#[tokio::test]
async fn ignores_listens_outside_a_connection_and_unmatched_endings_without_changing_its_inactivity_deadline()
 {
    let fixture = Fixture::idle(60);
    fixture.listen(true).await;
    fixture.listen(false).await;
    fixture.advance(100).await;
    let counts = fixture
        .server
        .gauges()
        .await
        .expect("distinct counts")
        .server
        .counts;
    assert_eq!((counts["connections"], counts["listening"]), (0, 0));
    assert_eq!(fixture.transport.closed().len(), 0);
    assert_eq!(fixture.clock.dues().len(), 0);
    fixture.open().await;
    fixture.advance(40).await;
    fixture.listen(false).await;
    let counts = fixture
        .server
        .gauges()
        .await
        .expect("distinct counts")
        .server
        .counts;
    assert_eq!(
        (counts["connections"], counts["idle"], counts["listening"]),
        (1, 1, 0)
    );
    fixture.advance(19).await;
    assert_eq!(fixture.transport.closed().len(), 0);
    fixture.advance(1).await;
    assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
    fixture.transport.close_connection(&fixture.first);
    fixture.listen(true).await;
    fixture.listen(false).await;
    let counts = fixture
        .server
        .gauges()
        .await
        .expect("distinct counts")
        .server
        .counts;
    assert_eq!((counts["connections"], counts["listening"]), (0, 0));
    assert_eq!(fixture.clock.dues().len(), 0);
    let second = handle_of(2);
    fixture.transport.open(&second, true);
    fixture.transport.tell_listen(true, &second);
    fixture.advance(1_000).await;
    assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
    let counts = fixture
        .server
        .gauges()
        .await
        .expect("distinct counts")
        .server
        .counts;
    assert_eq!((counts["connections"], counts["listening"]), (1, 1));
    fixture.transport.tell_listen(false, &second);
    fixture.advance(59).await;
    assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
    fixture.advance(1).await;
    assert_eq!(
        fixture.transport.closed(),
        [Arc::clone(&fixture.first), second]
    );
    assert_eq!(
        fixture
            .server
            .gauges()
            .await
            .expect("distinct counts")
            .server
            .counts["listening"],
        0
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_listen_held_is_no_silence_a_connection_with_no_session_is_not_closed_while_one_is_and_is_closed_the_server_s_own_timeout_after_the_last_ends()
 {
    let fixture = Fixture::idle(60);
    fixture.open().await;
    fixture.advance(40).await;
    fixture.listen(true).await;
    assert_eq!(fixture.clock.dues().len(), 0);
    fixture.ask(1, (99, None)).await;
    fixture.advance(1_000).await;
    fixture.listen(true).await;
    fixture.listen(false).await;
    fixture.advance(1_000).await;
    assert_eq!(fixture.transport.closed().len(), 0);
    assert_eq!(fixture.clock.dues().len(), 0);
    assert_eq!(
        fixture
            .server
            .gauges()
            .await
            .expect("distinct counts")
            .server
            .counts["listening"],
        1
    );
    fixture.listen(false).await;
    assert_eq!(fixture.clock.dues(), [Duration::from_millis(60)]);
    fixture.advance(59).await;
    assert_eq!(fixture.transport.closed().len(), 0);
    fixture.advance(1).await;
    assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
    assert_eq!(
        fixture
            .server
            .gauges()
            .await
            .expect("distinct counts")
            .server
            .counts["listening"],
        0
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_listen_held_is_no_silence_for_a_session_s_connection_timeout_either_a_message_meanwhile_restarts_its_session_timer_alone_and_the_listen_s_end_counts_anew()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    fixture.transport.close_as(&ClosingOptions {
        result: Some(true),
        ..ClosingOptions::default()
    });
    fixture.sessions((
        Some(Duration::from_millis(100)),
        Some(Duration::from_millis(1_000)),
    ));
    fixture.open().await;
    fixture.listen(true).await;
    fixture.ask(1, (1, None)).await;
    assert_eq!(fixture.clock.dues(), [Duration::from_millis(1_000)]);
    fixture.advance(200).await;
    fixture.ask(3, (99, None)).await;
    fixture.ask(5, (1, None)).await;
    let last_activity = fixture
        .server
        .sessions()
        .get(Arc::clone(&fixture.first))
        .await
        .expect("stored")
        .last_activity;
    fixture.advance(400).await;
    assert_eq!(fixture.transport.closed().len(), 0);
    assert_eq!(fixture.clock.dues(), [Duration::from_millis(600)]);
    fixture.listen(false).await;
    let mut dues = fixture.clock.dues();
    dues.sort();
    assert_eq!(
        dues,
        [Duration::from_millis(100), Duration::from_millis(600)]
    );
    assert_eq!(
        fixture
            .server
            .sessions()
            .get(Arc::clone(&fixture.first))
            .await
            .expect("stored")
            .last_activity,
        last_activity
    );
    fixture.advance(99).await;
    assert_eq!(fixture.transport.closed().len(), 0);
    fixture.advance(1).await;
    assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
    fixture.advance(499).await;
    assert!(
        fixture
            .server
            .sessions()
            .has(Arc::clone(&fixture.first))
            .await
    );
    fixture.advance(1).await;
    assert!(
        !fixture
            .server
            .sessions()
            .has(Arc::clone(&fixture.first))
            .await
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_close_that_finds_the_connection_gone_already_takes_its_session_all_the_same() {
    let fixture = Fixture::new(&ServerOptions::default());
    fixture.sessions((Some(Duration::from_millis(20)), None));
    fixture.ask(1, (1, None)).await;
    assert!(
        fixture
            .server
            .sessions()
            .has(Arc::clone(&fixture.first))
            .await
    );
    fixture.advance(20).await;
    assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
    assert!(
        !fixture
            .server
            .sessions()
            .has(Arc::clone(&fixture.first))
            .await
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_connection_is_asked_to_close_once_however_many_times_it_earns_it() {
    let fixture = Fixture::new(&ServerOptions {
        close_on_command_timeout: Some(true),
        ..ServerOptions::default()
    });
    let released = CancellationToken::new();
    fixture.transport.close_as(&ClosingOptions {
        released: Some(released.clone()),
        ..ClosingOptions::default()
    });
    fixture.open().await;
    let command = fixture.command();
    let first = command
        .call("ping".to_owned(), &command_options())
        .expect("a call");
    let second = command
        .call("ping".to_owned(), &command_options())
        .expect("a call");
    fixture.advance(10).await;
    assert!(matches!(first.await, Err(CallError::TimedOut(_))));
    assert!(matches!(second.await, Err(CallError::TimedOut(_))));
    assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
    released.cancel();
    fixture.clock.settle().await;
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_command_unanswered_in_time_closes_its_connection_as_the_server_s_default_or_the_command_says()
 {
    for (default, override_value, closes) in [
        (Some(true), None, true),
        (Some(true), Some(false), false),
        (None, None, false),
        (None, Some(true), true),
    ] {
        let fixture = Fixture::new(&ServerOptions {
            close_on_command_timeout: default,
            ..ServerOptions::default()
        });
        fixture.open().await;
        let call = fixture
            .command()
            .call(
                "ping".to_owned(),
                &CommandOptions {
                    close_on_timeout: override_value,
                    ..command_options()
                },
            )
            .expect("a call");
        fixture.advance(10).await;
        assert!(matches!(call.await, Err(CallError::TimedOut(_))));
        assert_eq!(
            fixture.transport.closed(),
            if closes {
                vec![Arc::clone(&fixture.first)]
            } else {
                vec![]
            }
        );
        fixture.server.dispose().await.expect("disposed");
    }
}

#[tokio::test]
async fn limits_that_do_not_hold_together_refuse_the_server_which_leaves_nothing_on_its_transport()
{
    let clock: SharedClock = SteppingClock::new(crate::testing::instants::new_year());
    let transport = ScriptedServer::new(clock);
    let wire: Arc<dyn ServerTransport> = Arc::<ScriptedServer>::clone(&transport);
    Server::new(
        wire,
        &ServerOptions {
            limits: Some(crate::router::types::RouterLimitsOptions {
                chunk_bytes: Some(63),
                ..crate::router::types::RouterLimitsOptions::default()
            }),
            ..ServerOptions::default()
        },
    )
    .expect_err("limits that do not hold together");
    assert_eq!(transport.listener_count(), 0);
}

#[tokio::test]
async fn dispose_stops_the_timer_of_a_connection_with_no_session_nothing_is_closed_after_it() {
    let fixture = Fixture::idle(20);
    fixture.open().await;
    assert_eq!(fixture.clock.dues(), [Duration::from_millis(20)]);
    fixture.server.dispose().await.expect("disposed");
    fixture.advance(80).await;
    assert_eq!(fixture.transport.closed().len(), 0);
    assert_eq!(fixture.clock.dues().len(), 0);
}

#[tokio::test]
async fn counts_no_close_under_way_once_disposed() {
    let fixture = Fixture::idle(20);
    let release = CancellationToken::new();
    fixture.transport.close_as(&ClosingOptions {
        released: Some(release.clone()),
        ..ClosingOptions::default()
    });
    fixture.open().await;
    fixture.advance(20).await;
    assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
    assert_eq!(
        fixture
            .server
            .gauges()
            .await
            .expect("distinct counts")
            .server
            .counts["closing"],
        1
    );
    fixture.server.dispose().await.expect("disposed");
    assert_eq!(
        fixture
            .server
            .gauges()
            .await
            .expect("distinct counts")
            .server
            .counts
            .get("closing")
            .copied()
            .unwrap_or(0),
        0
    );
    release.cancel();
    fixture.clock.settle().await;
}

#[tokio::test]
async fn dispose_lets_go_of_the_transport_rejects_what_waits_forgets_the_sessions_and_stops() {
    let fixture = Fixture::new(&ServerOptions::default());
    fixture.sessions((None, None));
    fixture.ask(1, (1, None)).await;
    assert!(
        fixture
            .server
            .sessions()
            .has(Arc::clone(&fixture.first))
            .await
    );
    let waiting = fixture
        .command()
        .call("ping".to_owned(), &command_options())
        .expect("a call");
    fixture.clock.settle().await;
    fixture.server.dispose().await.expect("disposed");
    assert!(matches!(waiting.await, Err(CallError::Disconnected(_))));
    assert!(
        !fixture
            .server
            .sessions()
            .has(Arc::clone(&fixture.first))
            .await
    );
    assert_eq!(fixture.transport.stops(), 1);
    assert_eq!(fixture.transport.listener_count(), 0);
}

#[tokio::test]
async fn count_each_layer_set_against_the_connections_it_holds_when_its_transport_counts_none_back_to_nothing_as_each_closes()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    fixture.sessions((None, None));
    fixture.open().await;
    assert_eq!(
        fixture
            .server
            .gauges()
            .await
            .expect("distinct counts")
            .server
            .counts,
        [
            ("closing", 0),
            ("connections", 1),
            ("idle", 1),
            ("listening", 0)
        ]
        .into()
    );
    fixture.ask(1, (1, None)).await;
    let gauges = fixture.server.gauges().await.expect("distinct counts");
    assert_eq!(
        gauges.server.counts,
        [
            ("closing", 0),
            ("connections", 1),
            ("idle", 0),
            ("listening", 0)
        ]
        .into()
    );
    assert_eq!(
        gauges.sessions.counts,
        [("sessions", 1), ("timedConnections", 1)].into()
    );
    for layer in [&gauges.server, &gauges.sessions, &gauges.transport] {
        assert_eq!(layer.anomalies.len(), 0);
        assert_eq!(layer.ceilings.len(), 0);
        assert_eq!(layer.orphans, 0);
    }
    assert_eq!(gauges.transport.counts.len(), 0);
    assert_eq!(gauges.router.counts["connections"], 1);
    assert_eq!(gauges.router.counts["pendingCalls"], 0);
    assert_eq!(
        fixture
            .server
            .health()
            .await
            .expect("distinct counts")
            .status,
        HealthStatus::Pass
    );
    fixture.transport.close_connection(&fixture.first);
    fixture.clock.settle().await;
    let gauges = fixture.server.gauges().await.expect("distinct counts");
    assert_eq!(
        gauges.server.counts,
        [
            ("closing", 0),
            ("connections", 0),
            ("idle", 0),
            ("listening", 0)
        ]
        .into()
    );
    assert_eq!(
        gauges.sessions.counts,
        [("sessions", 0), ("timedConnections", 0)].into()
    );
    assert_eq!(
        fixture
            .server
            .health()
            .await
            .expect("distinct counts")
            .status,
        HealthStatus::Pass
    );
    fixture.server.dispose().await.expect("disposed");
}

// The C# twin observes the built layers directly; Rust has no layer factories either.
#[tokio::test]
async fn builds_each_layer_on_the_one_under_it_the_router_with_the_sessions_tokens() {
    let fixture = Fixture::new(&ServerOptions {
        limits: Some(crate::router::types::RouterLimitsOptions {
            maximum_payload_bytes: Some(8),
            ..crate::router::types::RouterLimitsOptions::default()
        }),
        ..ServerOptions::default()
    });
    let wire: Arc<dyn ServerTransport> = Arc::<ScriptedServer>::clone(&fixture.transport);
    assert!(Arc::ptr_eq(&fixture.server.transport(), &wire));
    assert!(Arc::ptr_eq(&fixture.server.router().transport(), &wire));
    assert_eq!(fixture.server.router().limits().maximum_payload_bytes, 8);
    assert!(Arc::ptr_eq(&fixture.server.router().clock(), &wire.clock()));
    fixture.sessions((None, None));
    fixture.open().await;
    let token = SessionToken::new([4; 16]).expect("a token");
    let sessions = fixture.server.sessions();
    let mut session = sessions.create(Arc::clone(&fixture.first));
    session.session_token = Some(token);
    sessions
        .set(session)
        .expect("a session")
        .await
        .expect("stored");
    fixture.ask(1, (2, None)).await;
    assert!(
        matches!(&fixture.transport.envelopes(&fixture.first)[0], Envelope::Result { header, .. } if header.credential == Some(Credential::Opaque(token)))
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "both twins keep the session snapshots and replaced-token refusals in one scenario"
)]
async fn a_request_runs_in_its_connection_s_session_presenting_none_or_its_token_as_opaque_the_session_s_data_a_copy_the_call_keeps_another_token_is_refused_session_required_whatever_its_procedure_requires()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    fixture.sessions((None, None));
    let held = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&held);
    let release = CancellationToken::new();
    let released = release.clone();
    fixture
        .server
        .services()
        .get_request_resolver(
            &procedure(4),
            RequestResolverDependencies::new(
                crate::envelope::payloads::TextCodec,
                crate::envelope::payloads::TextCodec,
            ),
        )
        .expect("whoami")
        .register(
            (
                Arc::new(move |request, response| {
                    locked(&hearing).push(request.session.clone());
                    let released = released.clone();
                    Box::pin(async move {
                        if request.header.call_id == 13 {
                            released.cancelled().await;
                        }
                        response
                            .answer(
                                request
                                    .session
                                    .and_then(|session| session.data.clone())
                                    .map_or_else(|| "none".to_owned(), |data| data.to_string()),
                            )
                            .await
                    })
                }),
                None,
            ),
            false,
        )
        .expect("registered");
    fixture.ask(1, (4, None)).await;
    fixture.ask(3, (1, None)).await;
    let sessions = fixture.server.sessions();
    let token = sessions
        .session_token_of(Arc::clone(&fixture.first))
        .await
        .expect("opened");
    sessions
        .update_data({
            let mut session = sessions.create(Arc::clone(&fixture.first));

            session.data = Some(serde_json::json!({ "name": "ada" }));
            session
        })
        .await
        .expect("updated");
    fixture.ask(5, (4, None)).await;
    fixture.ask(7, (4, Some(Credential::Opaque(token)))).await;
    fixture
        .ask(
            9,
            (
                4,
                Some(Credential::Opaque(
                    SessionToken::new([9; 16]).expect("another token"),
                )),
            ),
        )
        .await;
    let mut replacement = sessions.create(Arc::clone(&fixture.first));
    replacement.data = Some(serde_json::json!({ "name": "bob" }));
    let replacement = sessions
        .set(replacement)
        .expect("a session")
        .await
        .expect("replaced");
    assert_ne!(replacement.session_token, Some(token));
    fixture.ask(11, (4, Some(Credential::Opaque(token)))).await;
    fixture.ask(13, (4, None)).await;
    sessions
        .update_data({
            let mut session = sessions.create(Arc::clone(&fixture.first));

            session.data = Some(serde_json::json!({ "name": "eve" }));
            session
        })
        .await
        .expect("changed while held");
    release.cancel();
    fixture.clock.settle().await;
    let data_of = |name| {
        Some(CallSession {
            data: Some(serde_json::json!({ "name": name })),
            ..CallSession::default()
        })
    };
    assert_eq!(
        locked(&held)
            .iter()
            .map(|session| session.as_deref().cloned())
            .collect::<Vec<_>>(),
        [None, data_of("ada"), data_of("ada"), data_of("bob")]
    );
    let sent = fixture.transport.envelopes(&fixture.first);
    assert_eq!(
        sent.iter()
            .filter_map(|envelope| match envelope {
                Envelope::Failure { header, failure } => Some((header.call_id, failure.code)),
                Envelope::Request { .. }
                | Envelope::Result { .. }
                | Envelope::Notification { .. }
                | Envelope::Chunk { .. }
                | Envelope::Credit { .. }
                | Envelope::Cancel { .. } => None,
            })
            .collect::<Vec<_>>(),
        [
            (9, ProtocolCode::SESSION_REQUIRED.get()),
            (11, ProtocolCode::SESSION_REQUIRED.get())
        ]
    );
    assert!(
        matches!(sent.last(), Some(Envelope::Result { header, payload }) if header.call_id == 13 && payload == br#"{"name":"bob"}"#.as_slice())
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_call_presenting_its_connection_s_opaque_and_one_presenting_none_hold_one_subscription_to_a_procedure_the_connection_s_session_s()
 {
    let fixture = Fixture::new(&ServerOptions::default());
    fixture.sessions((None, None));
    let news = fixture.news();
    fixture.ask(1, (1, None)).await;
    let token = fixture
        .server
        .sessions()
        .session_token_of(Arc::clone(&fixture.first))
        .await
        .expect("opened");
    fixture.subscribe(3, None).await;
    fixture.subscribe(5, Some(Credential::Opaque(token))).await;
    assert_eq!(
        fixture.transport.calls(&fixture.first),
        [
            (EnvelopeKind::Result, 1),
            (EnvelopeKind::Result, 3),
            (EnvelopeKind::Result, 5)
        ]
    );
    let subscriptions = fixture
        .server
        .router()
        .owner()
        .run(|state| state.notifications.subscriptions(None))
        .await
        .expect("observed");
    assert_eq!(subscriptions.len(), 1);
    assert_eq!(subscriptions[0].call_id, 3);
    assert_eq!(subscriptions[0].connection_handle, fixture.first);
    assert_eq!(subscriptions[0].procedure, procedure(5).address());
    news.notify(
        "tick".to_owned(),
        &crate::service::manager::NotifyOptions::default(),
    )
    .await;
    fixture.clock.settle().await;
    assert_eq!(
        fixture.transport.calls(&fixture.first),
        [
            (EnvelopeKind::Result, 1),
            (EnvelopeKind::Result, 3),
            (EnvelopeKind::Result, 5),
            (EnvelopeKind::Notification, 3)
        ]
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_session_s_session_timeout_ends_its_session_while_a_listen_is_held_its_subscription_s_failure_goes_out_and_the_connection_stays_held()
 {
    let fixture = Fixture::idle(60);
    fixture.sessions((
        Some(Duration::from_millis(100)),
        Some(Duration::from_millis(30)),
    ));
    let _news = fixture.news();
    fixture.ask(1, (1, None)).await;
    fixture.subscribe(3, None).await;
    fixture.listen(true).await;
    assert_eq!(fixture.clock.dues(), [Duration::from_millis(30)]);
    fixture.advance(30).await;
    let sent = fixture.transport.envelopes(&fixture.first);
    assert!(
        matches!(sent.last(), Some(Envelope::Failure { header, failure }) if header.call_id == 3 && header.credential == Some(Credential::None) && failure.code == ProtocolCode::SESSION_REQUIRED.get())
    );
    assert!(
        !fixture
            .server
            .sessions()
            .has(Arc::clone(&fixture.first))
            .await
    );
    assert_eq!(fixture.clock.dues().len(), 0);
    assert_eq!(fixture.transport.closed().len(), 0);
    fixture.advance(1_000).await;
    assert_eq!(fixture.transport.closed().len(), 0);
    fixture.listen(false).await;
    assert_eq!(fixture.clock.dues(), [Duration::from_millis(60)]);
    fixture.advance(59).await;
    assert_eq!(fixture.transport.closed().len(), 0);
    fixture.advance(1).await;
    assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
    fixture.server.dispose().await.expect("disposed");
}

// The C# twin supplies a transport counting fewer connections, since its sessions expose no timer
// mutation either. The same missing connection is observed independently in both layers here.
#[tokio::test]
async fn fail_what_a_layer_keeps_for_a_connection_the_transport_does_not_hold_and_say_why() {
    let fixture = Fixture::new(&ServerOptions::default());
    fixture
        .transport
        .count_as(Some(crate::router::types::Gauges {
            counts: [("connections", 0)].into(),
            ..crate::router::types::Gauges::default()
        }));
    fixture.open().await;
    let health = fixture.server.health().await.expect("distinct counts");
    assert_eq!(health.status, HealthStatus::Fail);
    for layer in ["server", "router"] {
        let checks = &health.checks[&format!("{layer}:orphans")];
        assert_eq!(checks.len(), 1);
        assert_eq!(checks[0].observed_value, 1);
        assert_eq!(checks[0].status, HealthStatus::Fail);
        assert_eq!(
            checks[0].output.as_deref(),
            Some("1 connections kept that the transport no longer holds")
        );
    }
    assert_eq!(
        fixture
            .server
            .gauges()
            .await
            .expect("distinct counts")
            .transport
            .counts,
        [("connections", 0)].into()
    );
    fixture
        .transport
        .count_as(Some(crate::router::types::Gauges {
            counts: [("connections", 1)].into(),
            connection_handles: [Arc::clone(&fixture.first)].into(),
            ..crate::router::types::Gauges::default()
        }));
    assert_eq!(
        fixture
            .server
            .health()
            .await
            .expect("distinct counts")
            .status,
        HealthStatus::Pass
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_command_whose_timeout_passes_is_cancelled_before_its_connection_is_closed() {
    let fixture = Fixture::new(&ServerOptions {
        close_on_command_timeout: Some(true),
        ..ServerOptions::default()
    });
    fixture.open().await;
    let waiting = fixture
        .command()
        .call("ping".to_owned(), &command_options())
        .expect("a call");
    fixture.advance(10).await;
    assert!(matches!(waiting.await, Err(CallError::TimedOut(_))));
    assert_eq!(
        fixture.transport.calls(&fixture.first),
        [(EnvelopeKind::Request, 2), (EnvelopeKind::Cancel, 2)]
    );
    assert_eq!(fixture.transport.closed(), [Arc::clone(&fixture.first)]);
    assert_eq!(
        fixture.transport.closed_after(),
        [2],
        "the CANCEL is handed over before the close"
    );
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn relays_as_its_options_say_its_own_admission_and_timeout_kept_require_credential_where_it_gives_none()
 {
    use crate::router::relay::{DestinationOptions, RelayOptions, RelayTarget};

    for admits in [true, false] {
        let fixture = Fixture::new(&ServerOptions {
            relay: Some(RelayOptions {
                before_route: admits
                    .then(|| crate::credentials::admissions::BeforeRequest::new(|_| true, None)),
                timeout: Some(Duration::from_millis(250)),
                ..RelayOptions::default()
            }),
            ..ServerOptions::default()
        });
        fixture.open().await;
        let device = handle_of(2);
        fixture.transport.open(&device, true);
        fixture.clock.settle().await;
        assert_eq!(fixture.server.router().destinations().len(), 0);
        let _registered = fixture
            .server
            .router()
            .register_destination(
                RelayTarget::Connection(Arc::clone(&device)),
                &DestinationOptions {
                    destination_id: Some(7),
                    ..DestinationOptions::default()
                },
            )
            .expect("registered");
        let request = |call_id, credential| Envelope::Request {
            header: RequestHeader {
                call_id,
                service_id: 1,
                procedure_id: 2,
                credential,
                destination_id: Some(7),
                opens_subscription: false,
                paced: false,
                total: None,
            },
            payload: Bytes::from_static(b"hi"),
        };
        fixture.transport.deliver(&request(1, None), &fixture.first);
        fixture.clock.settle().await;
        if admits {
            assert!(matches!(
                &fixture.transport.envelopes(&device)[0],
                Envelope::Request { .. }
            ));
            fixture.advance(249).await;
            assert_eq!(fixture.transport.envelopes(&fixture.first).len(), 0);
            fixture.advance(1).await;
            assert!(
                matches!(fixture.transport.envelopes(&fixture.first).last(), Some(Envelope::Failure { header, failure }) if header.call_id == 1 && failure.code == ProtocolCode::DESTINATION_LOST.get())
            );
        } else {
            fixture
                .server
                .sessions()
                .get_or_else_set(Arc::clone(&fixture.first))
                .await
                .expect("stored");
            fixture.transport.deliver(&request(3, None), &fixture.first);
            fixture.transport.deliver(
                &request(5, Some(Credential::Jwt(Bytes::from_static(b"a.b.c")))),
                &fixture.first,
            );
            fixture.clock.settle().await;
            let failures = fixture.transport.envelopes(&fixture.first);
            assert_eq!(failures.len(), 3);
            for (index, code) in [
                (0, ProtocolCode::ACCESS_DENIED),
                (1, ProtocolCode::ACCESS_DENIED),
                (2, ProtocolCode::DESTINATION_UNREACHABLE),
            ] {
                let Envelope::Failure { failure, .. } = &failures[index] else {
                    panic!("refused");
                };
                assert_eq!(failure.code, code.get());
                if index < 2 {
                    assert_eq!(
                        failure.detail,
                        "a relay admits by default only a credential it forwards"
                    );
                }
            }
        }
        fixture.server.dispose().await.expect("disposed");
    }
}

struct Hearing {
    errors: Mutex<Vec<(RouterError, Option<ConnectionHandle>)>>,
    refusals: Mutex<Vec<TransportServerRefusal>>,
}

impl ServerListener for Hearing {
    fn on_error(&self, error: &RouterError, handle: Option<&ConnectionHandle>) {
        locked(&self.errors).push((error.clone(), handle.cloned()));
    }

    fn on_refusal(&self, refusal: &TransportServerRefusal) {
        locked(&self.refusals).push(refusal.clone());
    }
}

// As the C# twin, the transport gives its own refusals and errors without a socket's concrete type.
#[tokio::test]
async fn hears_its_transport_s_error_and_refusal_through_the_server_s_transport() {
    let fixture = Fixture::new(&ServerOptions::default());
    let hearing = Arc::new(Hearing {
        errors: Mutex::default(),
        refusals: Mutex::default(),
    });
    let listener: Arc<dyn ServerListener> = Arc::<Hearing>::clone(&hearing);
    fixture.server.transport().listen(Arc::clone(&listener));
    let cause: Arc<dyn std::error::Error + Send + Sync> =
        Arc::new(std::io::Error::other("a listener that throws"));
    let error = RouterError::Other(Arc::clone(&cause));
    let mut refusal = TransportServerRefusal::new(403, "host-refused");
    refusal.address = Some("127.0.0.1".to_owned());
    refusal.authority = Some("rebind.example:8080".to_owned());
    refusal.port = Some(50_000);
    fixture.transport.report(&error, Some(&fixture.first));
    fixture.transport.refuse(&refusal);
    fixture.transport.report(&error, None);
    let errors = locked(&hearing.errors).clone();
    assert_eq!(errors.len(), 2);
    assert_eq!(errors[0].1.as_ref(), Some(&fixture.first));
    assert!(errors[1].1.is_none());
    for (error, _) in errors {
        assert!(matches!(error, RouterError::Other(held) if Arc::ptr_eq(&held, &cause)));
    }
    assert_eq!(*locked(&hearing.refusals), [refusal.clone()]);
    fixture.server.transport().unlisten(&listener);
    fixture.transport.refuse(&refusal);
    fixture.transport.report(&error, None);
    assert_eq!(locked(&hearing.refusals).len(), 1);
    assert_eq!(locked(&hearing.errors).len(), 2);
    fixture.server.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_connection_that_closes_takes_its_session_and_a_close_that_fails_is_reported() {
    for at_call in [false, true] {
        let fixture = Fixture::new(&ServerOptions::default());
        fixture.sessions((Some(Duration::from_millis(30)), None));
        let errors = Arc::new(Mutex::new(Vec::new()));
        let hearing = Arc::clone(&errors);
        fixture
            .server
            .router()
            .on_error(Arc::new(move |error, handle| {
                locked(&hearing).push((error.to_string(), handle.cloned()));
            }));
        fixture.ask(1, (1, None)).await;
        fixture.transport.close_connection(&fixture.first);
        fixture.clock.settle().await;
        assert!(
            !fixture
                .server
                .sessions()
                .has(Arc::clone(&fixture.first))
                .await
        );
        fixture.ask(3, (1, None)).await;
        fixture.transport.close_as(&ClosingOptions {
            panicked: Some("refused".to_owned()),
            at_call: Some(at_call),
            ..ClosingOptions::default()
        });
        fixture.advance(30).await;
        assert_eq!(
            *locked(&errors),
            [(
                "a transport's close panicked: refused".to_owned(),
                Some(Arc::clone(&fixture.first))
            )]
        );
        assert_eq!(
            fixture
                .server
                .gauges()
                .await
                .expect("distinct counts")
                .server
                .counts["closing"],
            0
        );
        fixture.server.dispose().await.expect("disposed");
    }
}

// ── Its dispose, made once (decisions 0003 and 0045) ──────────────────────────────────────────

const IDLE: Duration = Duration::from_secs(5);

type Disposing = BoxFuture<Result<(), RouterError>>;

// a dispose made within an event, for its test to wait on
type Within = Arc<Mutex<Option<Disposing>>>;

fn timed() -> ServerOptions {
    ServerOptions {
        connection_inactivity_timeout: Some(IDLE),
        ..ServerOptions::default()
    }
}

fn is_empty(gauges: &LayerGauges) -> bool {
    gauges.counts.values().all(|count| *count == 0)
}

// a server over a transport that acts as its test tells it, on a clock whose cancels panic once
// told, its intake holding one envelope untaken
struct Acting {
    clock: Arc<RefusingClock>,
    transport: Arc<ActingServer>,
    server: Server,
    heard: Heard,
    first: ConnectionHandle,
}

impl Acting {
    async fn opened(options: &ServerOptions) -> Self {
        let clock = RefusingClock::new();
        let transport = ActingServer::new(Arc::<RefusingClock>::clone(&clock));
        let server = Server::new(
            Arc::<ActingServer>::clone(&transport),
            &ServerOptions {
                intake: Some(holding_one()),
                ..options.clone()
            },
        )
        .expect("a server");
        let heard = Heard::of_server(server.router());
        let first = handle_of(1);

        transport.inner.open(&first, true);
        clock.stepping.settle().await;

        Self {
            clock,
            transport,
            server,
            heard,
            first,
        }
    }

    async fn store_a_session(&self) {
        let sessions = self.server.sessions();
        let mut session = sessions.create(Arc::clone(&self.first));

        session.connection_inactivity_timeout = Some(IDLE);
        session.session_inactivity_timeout = Some(IDLE);
        sessions
            .set(session)
            .expect("a session")
            .await
            .expect("stored");
    }

    // counts each time its echo is asked
    fn counting_echoes(&self) -> Arc<AtomicUsize> {
        let ran = Arc::new(AtomicUsize::new(0));
        let running = Arc::clone(&ran);

        self.server
            .services()
            .get_request_resolver(
                &asked(),
                RequestResolverDependencies::new(
                    crate::envelope::payloads::TextCodec,
                    crate::envelope::payloads::TextCodec,
                ),
            )
            .expect("echo")
            .on(Arc::new(move |request, response| {
                running.fetch_add(1, Ordering::SeqCst);
                response.answer(request.payload)
            }))
            .expect("registered");

        ran
    }

    // its transport disposes of it as it pauses, then does `then`; the dispose made there is kept.
    // ! alone: a second one would let go again of what the first left behind
    fn dispose_as_it_pauses<F: Fn() + Send + Sync + 'static>(&self, then: F) -> Within {
        let within = Within::default();
        let kept = Arc::clone(&within);
        let server = self.server.clone();

        self.transport.pausing.does(move || {
            let disposing = server.dispose();

            locked(&kept).get_or_insert(disposing);
            then();
        });

        within
    }

    async fn settle(&self) {
        self.clock.stepping.settle().await;
    }
}

async fn settled_within(within: &Within) -> Result<(), String> {
    let disposing = locked(within).take().expect("disposed within the event");

    settled(disposing).await
}

#[tokio::test]
async fn a_server_s_second_dispose_settles_with_the_first_its_transport_disposed_once() {
    const FAILED: &str = "the transport would not close";

    let acting = Acting::opened(&ServerOptions::default()).await;
    let gate = CancellationToken::new();
    let held = gate.clone();

    acting.transport.disposed.gives(move || {
        let held = held.clone();

        Box::pin(async move {
            held.cancelled().await;

            Err(RouterError::Disconnected(FAILED.to_owned()))
        })
    });

    let order: Arc<Mutex<Vec<String>>> = Arc::default();
    let settling = |disposing: Disposing| {
        let order = Arc::clone(&order);

        crate::testing::spawn(async move {
            let outcome = settled(disposing).await.expect_err("failed");

            locked(&order).push(outcome);
        })
    };
    let first = settling(acting.server.dispose());
    let second = settling(acting.server.dispose());

    crate::testing::patience(Duration::from_secs(10), async {
        while acting.transport.disposed.asked() == 0 {
            crate::testing::yield_now().await;
        }
    })
    .await
    .expect("its transport's dispose asked");

    // * on this runtime of one thread, what is ready runs before this test goes on
    for _ in 0..20 {
        crate::testing::yield_now().await;
    }

    locked(&order).push("released".to_owned());
    gate.cancel();
    first.await.expect("joined");
    second.await.expect("joined");

    assert_eq!(*locked(&order), ["released", FAILED, FAILED]);
    assert_eq!(
        settled(acting.server.dispose()).await,
        Err(FAILED.to_owned()),
        "one made once it settled"
    );
    assert_eq!(acting.transport.disposed.asked(), 1, "asked once");
}

// what disposes of its server as its transport tells `at`
#[derive(Default)]
struct DisposingAt {
    at: &'static str,
    server: Mutex<Option<Server>>,
    within: Within,
}

impl DisposingAt {
    fn tell(&self, what: &str) {
        if self.at == what
            && let Some(server) = locked(&self.server).take()
        {
            *locked(&self.within) = Some(server.dispose());
        }
    }
}

impl ServerListener for DisposingAt {
    fn on_connection(&self, _connection_handle: &ConnectionHandle) {
        self.tell("connection");
    }

    fn on_message(&self, _message: TransportMessage, _connection_handle: &ConnectionHandle) {
        self.tell("message");
    }
}

#[tokio::test]
async fn a_server_disposed_as_its_transport_tells_a_connection_or_a_message_keeps_nothing_and_arms_nothing()
 {
    for at in ["connection", "message"] {
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let transport = ScriptedServer::new(Arc::<SteppingClock>::clone(&clock));
        let disposing = Arc::new(DisposingAt {
            at,
            ..DisposingAt::default()
        });

        // * told ahead of the server, which listens behind it
        transport.listen(Arc::<DisposingAt>::clone(&disposing));

        let server =
            Server::new(Arc::<ScriptedServer>::clone(&transport), &timed()).expect("a server");

        *locked(&disposing.server) = Some(server.clone());

        if at == "connection" {
            transport.open(&handle_of(1), true);
        } else {
            transport.deliver(&request_of(1), &handle_of(1));
        }

        assert_eq!(settled_within(&disposing.within).await, Ok(()), "{at}");

        let gauges = server.gauges().await.expect("gauges");

        assert_eq!(
            (
                gauges.server.counts["idle"],
                gauges.server.counts["connections"],
                gauges.router.counts["connections"],
                gauges.router.orphans
            ),
            (0, 0, 0, 0),
            "{at}"
        );
        assert_eq!(
            server.health().await.expect("health").status,
            HealthStatus::Pass,
            "{at}"
        );
        clock.advance(IDLE * 2).await;
        assert!(transport.closed().is_empty(), "{at}");
    }
}

#[tokio::test]
async fn a_server_disposes_of_all_it_holds_though_its_transport_throws_as_it_is_let_go_of_and_fails_with_it()
 {
    let its_own = || Err(ITS_OWN.to_owned());
    let acting = Acting::opened(&timed()).await;

    acting.store_a_session().await;

    let waiting = call_of_server(acting.server.router());

    acting.settle().await;
    acting.transport.unlistening.panics("its own");
    // * the last to fail, which the dispose does not give
    acting.transport.disposed.gives(|| panic!("the close"));

    let (first, second) = (acting.server.dispose(), acting.server.dispose());

    assert_eq!(
        (settled(first).await, settled(second).await),
        (its_own(), its_own())
    );
    assert_eq!(acting.transport.disposed.asked(), 1, "disposed once");
    assert_eq!(settled(waiting).await, Err(UNANSWERED.to_owned()));

    let gauges = acting.server.gauges().await.expect("gauges");

    assert!(
        is_empty(&gauges.server) && is_empty(&gauges.router) && is_empty(&gauges.sessions),
        "{gauges:?}"
    );

    // its clock panics too as a timer is cancelled, a silence timer held or not: the transport's
    // panic is the one given
    for (options, is_refusing_once) in [
        (ServerOptions::default(), false),
        (timed(), false),
        (ServerOptions::default(), true),
    ] {
        let is_timed = options.connection_inactivity_timeout.is_some();
        let acting = Acting::opened(&options).await;
        let waiting = call_of_server(acting.server.router());
        let refused = AtomicUsize::new(0);

        acting.settle().await;
        acting.transport.unlistening.does(move || {
            assert!(
                is_refusing_once && refused.fetch_add(1, Ordering::SeqCst) > 0,
                "its own"
            );
        });
        acting.clock.refuse(true);

        let (first, second) = (acting.server.dispose(), acting.server.dispose());

        assert_eq!(
            (settled(first).await, settled(second).await),
            (its_own(), its_own()),
            "timed {is_timed}"
        );
        settled(waiting).await.expect_err("failed");
        acting.settle().await;
        assert_eq!(acting.heard.words(), [UNCLEARED], "timed {is_timed}");
        // * tried again as the router's owner ends
        assert_eq!(
            acting.transport.inner.listener_count(),
            usize::from(!is_refusing_once),
            "refusing once {is_refusing_once}"
        );
    }
}

#[tokio::test]
async fn a_server_disposed_as_a_session_s_end_ends_its_subscription_arms_nothing() {
    const SESSION: Duration = Duration::from_secs(2);

    let fixture = Fixture::new(&timed());

    fixture.sessions((None, Some(SESSION)));

    let _news = fixture.news();

    fixture.open().await;
    fixture.ask(1, (1, None)).await;
    fixture.subscribe(3, None).await;

    // * the first envelope out from now on is the end of its subscription, told as its session ends
    let within = Within::default();
    let kept = Arc::clone(&within);
    let server = fixture.server.clone();

    fixture
        .server
        .router()
        .on_debug(Arc::new(move |_direction, _envelope| {
            let disposing = server.dispose();

            locked(&kept).get_or_insert(disposing);
        }));
    fixture.clock.advance(SESSION).await;
    assert_eq!(settled_within(&within).await, Ok(()));

    let gauges = fixture.server.gauges().await.expect("gauges");

    assert!(is_empty(&gauges.server), "{gauges:?}");
    fixture.clock.advance(IDLE * 2).await;
    assert!(fixture.transport.closed().is_empty(), "nothing closed");
}

#[tokio::test]
async fn a_call_made_once_a_second_dispose_returned_the_first_letting_go_of_its_transport_fails_unsent()
 {
    let acting = Acting::opened(&ServerOptions::default()).await;
    let made: Arc<Mutex<Option<crate::router::server::Call>>> = Arc::default();
    let kept = Arc::clone(&made);
    let server = acting.server.clone();

    acting.transport.unlistening.does(move || {
        drop(server.dispose());
        locked(&kept).get_or_insert_with(|| call_of_server(server.router()));
    });
    assert_eq!(settled(acting.server.dispose()).await, Ok(()));

    let call = locked(&made).take().expect("a call made");

    assert_eq!(settled(call).await, Err(UNSENT.to_owned()));
    assert!(acting.transport.inner.sent().is_empty(), "nothing went");
}

#[tokio::test]
async fn a_server_disposed_as_its_transport_pauses_a_connection_opens_no_call_for_the_message_taken_behind()
 {
    let acting = Acting::opened(&timed()).await;
    let ran = acting.counting_echoes();
    let within = acting.dispose_as_it_pauses(|| {});

    acting
        .transport
        .inner
        .deliver(&request_of(1), &acting.first);
    assert_eq!(settled_within(&within).await, Ok(()));
    acting.settle().await;

    let gauges = acting.server.gauges().await.expect("gauges");

    assert_eq!(
        (
            gauges.router.counts["answeringCalls"],
            gauges.router.orphans,
            ran.load(Ordering::SeqCst)
        ),
        (0, 0, 0),
        "no call opened, no resolver run"
    );
    assert_eq!(
        acting.server.health().await.expect("health").status,
        HealthStatus::Pass
    );

    // a text frame, whose refusal is told nowhere then
    let acting = Acting::opened(&timed()).await;
    let within = acting.dispose_as_it_pauses(|| {});

    acting
        .transport
        .inner
        .deliver_message(&text_frame(), &acting.first);
    assert_eq!(settled_within(&within).await, Ok(()));
    acting.settle().await;
    assert!(acting.heard.words().is_empty(), "{:?}", acting.heard);
}

#[tokio::test]
async fn what_a_transport_throws_as_a_server_s_dispose_resumes_a_connection_is_told_on_error_the_dispose_settling()
 {
    let acting = Acting::opened(&timed()).await;
    let within = acting.dispose_as_it_pauses(|| {});

    acting.transport.resuming.panics("no resume");
    acting
        .transport
        .inner
        .deliver(&request_of(1), &acting.first);
    assert_eq!(settled_within(&within).await, Ok(()));
    acting.settle().await;
    assert_eq!(
        acting.heard.reports(),
        [(
            "a transport panicked: no resume".to_owned(),
            Some(acting.first)
        )]
    );
}

#[tokio::test]
async fn what_a_transport_throws_as_it_pauses_a_connection_is_told_on_error_though_its_server_is_disposed_meanwhile()
 {
    let acting = Acting::opened(&timed()).await;
    let within = acting.dispose_as_it_pauses(|| panic!("no pause"));

    acting
        .transport
        .inner
        .deliver(&request_of(1), &acting.first);
    assert_eq!(settled_within(&within).await, Ok(()));
    acting.settle().await;
    assert_eq!(
        acting.heard.reports(),
        [(
            "a transport panicked: no pause".to_owned(),
            Some(acting.first)
        )]
    );
}

// decision 0044: the clock's panic, within a turn, ends the router
#[tokio::test]
async fn a_server_whose_clock_throws_as_a_timer_is_cleared_has_each_call_settle_the_throw_told_on_error()
 {
    for has_session in [false, true] {
        for ending in ["answers", "close", "dispose"] {
            let acting = Acting::opened(&timed()).await;
            let said = format!("{ending}, a session {has_session}");

            if has_session {
                acting.store_a_session().await;
            }

            // one call it answers, which waits on its signal
            acting
                .server
                .services()
                .get_request_resolver(
                    &asked(),
                    RequestResolverDependencies::new(
                        crate::envelope::payloads::TextCodec,
                        crate::envelope::payloads::TextCodec,
                    ),
                )
                .expect("echo")
                .on(Arc::new(|request, response| {
                    Box::pin(async move {
                        request.signal.token().cancelled().await;
                        response.answer(String::new()).await
                    })
                }))
                .expect("registered");
            acting
                .transport
                .inner
                .deliver(&request_of(1), &acting.first);

            let calls: Vec<_> = (0..3)
                .map(|_| call_of_server(acting.server.router()))
                .collect();

            acting.settle().await;
            acting.clock.refuse(true);

            match ending {
                "answers" => {
                    for envelope in acting.transport.inner.envelopes(&acting.first) {
                        acting
                            .transport
                            .inner
                            .deliver(&answer_of(envelope.call_id()), &acting.first);
                    }
                }
                "close" => acting.transport.inner.close_connection(&acting.first),
                _ => assert_eq!(settled(acting.server.dispose()).await, Ok(()), "{said}"),
            }

            acting.settle().await;

            for call in calls {
                settled(call).await.expect_err("failed as its router ended");
            }

            assert_eq!(acting.heard.words(), [UNCLEARED], "{said}");
            assert_eq!(acting.transport.inner.listener_count(), 0, "{said}");
            assert_eq!(settled(acting.server.dispose()).await, Ok(()), "{said}");
        }
    }
}

// decision 0044; its listener is its server's, which its router's own dispose leaves on
#[tokio::test]
async fn a_server_whose_own_router_was_disposed_first_gives_what_its_transport_throws_as_it_is_let_go_of()
 {
    let acting = Acting::opened(&ServerOptions::default()).await;

    acting.transport.unlistening.panics("its own");
    assert_eq!(settled(acting.server.router().dispose()).await, Ok(()));

    for _ in 0..2 {
        assert_eq!(
            settled(acting.server.dispose()).await,
            Err(ITS_OWN.to_owned())
        );
    }

    // * its router gives it too from then on
    assert_eq!(
        settled(acting.server.router().dispose()).await,
        Err(ITS_OWN.to_owned())
    );

    acting.settle().await;
    assert!(acting.heard.words().is_empty(), "{:?}", acting.heard);
}

#[tokio::test]
async fn a_dispose_made_while_its_router_s_first_one_runs_gives_what_that_one_threw() {
    let acting = Acting::opened(&ServerOptions::default()).await;
    let (own, whole) = (Within::default(), Within::default());
    let (kept_own, kept_whole) = (Arc::clone(&own), Arc::clone(&whole));
    let server = acting.server.clone();

    acting.transport.unlistening.does(move || {
        locked(&kept_own).get_or_insert_with(|| server.router().dispose());
        locked(&kept_whole).get_or_insert_with(|| server.dispose());
        panic!("its own")
    });

    // * the server's own router lets go of nothing until its server does: both are made then
    assert_eq!(settled(acting.server.router().dispose()).await, Ok(()));
    assert_eq!(
        settled(acting.server.dispose()).await,
        Err(ITS_OWN.to_owned())
    );
    assert_eq!(settled_within(&own).await, Err(ITS_OWN.to_owned()));
    assert_eq!(settled_within(&whole).await, Err(ITS_OWN.to_owned()));
}

// decision 0003; its listener is the one its server put on, which a later dispose of the server
// leaves on
#[tokio::test]
async fn a_server_s_router_tries_again_on_a_later_dispose_the_listener_its_server_s_dispose_left() {
    let acting = Acting::opened(&ServerOptions::default()).await;

    acting.transport.unlistening.panics("its own");
    assert_eq!(
        settled(acting.server.dispose()).await,
        Err(ITS_OWN.to_owned())
    );
    acting.transport.unlistening.does(|| {});
    assert_eq!(
        settled(acting.server.dispose()).await,
        Err(ITS_OWN.to_owned())
    );
    assert_eq!(acting.transport.inner.listener_count(), 1, "left on");
    assert_eq!(
        settled(acting.server.router().dispose()).await,
        Err(ITS_OWN.to_owned())
    );
    assert_eq!(acting.transport.inner.listener_count(), 0, "taken off");

    let asked = Arc::new(AtomicUsize::new(0));
    let asking = Arc::clone(&asked);

    acting.transport.unlistening.does(move || {
        asking.fetch_add(1, Ordering::SeqCst);
    });
    assert_eq!(
        settled(acting.server.router().dispose()).await,
        Err(ITS_OWN.to_owned())
    );
    assert_eq!(asked.load(Ordering::SeqCst), 0, "asked no more");
}

// decision 0003
#[tokio::test]
async fn a_server_s_router_disposed_ahead_of_its_server_leaves_the_listener_they_share_to_it() {
    let acting = Acting::opened(&ServerOptions::default()).await;

    for _ in 0..2 {
        assert_eq!(settled(acting.server.router().dispose()).await, Ok(()));
        assert_eq!(acting.transport.inner.listener_count(), 1, "its server's");
    }

    assert_eq!(settled(acting.server.dispose()).await, Ok(()));
    assert_eq!(acting.transport.inner.listener_count(), 0, "taken off");
}

// decision 0045
// ! on several threads: its owner's turn blocks its own, what the disposes let go of behind it
#[expect(
    clippy::disallowed_methods,
    reason = "a turn that blocks its thread, as an application's listener may"
)]
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn a_server_disposed_while_its_router_s_first_dispose_runs_asks_its_transport_once_what_that_router_held_was_let_go()
 {
    let acting = Acting::opened(&ServerOptions::default()).await;
    let waiting = call_of_server(acting.server.router());

    acting.settle().await;
    assert!(
        !acting.clock.stepping.dues().is_empty(),
        "its call's timeout"
    );

    let left = Arc::new(Mutex::new(None));
    let (kept, clock) = (Arc::clone(&left), Arc::clone(&acting.clock.stepping));

    acting.transport.disposed.gives(move || {
        *locked(&kept) = Some(clock.dues().len());

        Box::pin(async { Ok(()) })
    });

    let turn = acting.server.router().owner().run(|_state| {
        std::thread::sleep(Duration::from_millis(150));
    });
    let own = acting.server.router().dispose();

    assert_eq!(settled(acting.server.dispose()).await, Ok(()));
    turn.await.expect("its turn ran");
    assert_eq!(settled(own).await, Ok(()));
    assert_eq!(*locked(&left), Some(0), "its timers, as it is asked");
    assert_eq!(settled(waiting).await, Err(UNANSWERED.to_owned()));
}

// decision 0045: what a transport tells waits for a later turn, which finds the server disposed
#[tokio::test]
async fn a_close_told_as_a_server_s_listener_is_taken_off_ends_no_session_of_it() {
    for (is_within, told) in [(false, 1), (true, 0)] {
        let acting = Acting::opened(&ServerOptions::default()).await;
        let ended = Arc::new(AtomicUsize::new(0));
        let ending = Arc::clone(&ended);

        acting.store_a_session().await;
        acting.server.sessions().on(Arc::new(move |event| {
            if matches!(event, crate::SessionEvent::Deleted(_)) {
                ending.fetch_add(1, Ordering::SeqCst);
            }
        }));

        let (transport, first) = (
            Arc::clone(&acting.transport.inner),
            Arc::clone(&acting.first),
        );
        let close = move || transport.close_connection(&first);

        if is_within {
            acting.transport.unlistening.does(close);
        } else {
            close();
            acting.settle().await;
        }

        assert_eq!(settled(acting.server.dispose()).await, Ok(()));
        acting.settle().await;
        assert_eq!(ended.load(Ordering::SeqCst), told, "within {is_within}");
    }
}

#[tokio::test]
async fn a_router_disposed_cleanly_gives_nothing_on_a_later_dispose_though_its_transport_throws_since()
 {
    let acting = Acting::opened(&ServerOptions::default()).await;

    assert_eq!(settled(acting.server.dispose()).await, Ok(()));
    acting.transport.unlistening.panics("its own");
    assert_eq!(settled(acting.server.router().dispose()).await, Ok(()));
    assert_eq!(settled(acting.server.dispose()).await, Ok(()));
    acting.settle().await;
    assert_eq!(
        (
            acting.transport.inner.listener_count(),
            acting.transport.disposed.asked()
        ),
        (0, 1)
    );
}

// decision 0044
#[tokio::test]
async fn a_dispose_gives_a_panic_whose_payload_panics_as_it_is_dropped() {
    const NAMELESS: &str = "a transport panicked: a panic of no message";

    for is_unlistening in [false, true] {
        let acting = Acting::opened(&ServerOptions::default()).await;

        if is_unlistening {
            acting
                .transport
                .unlistening
                .does(|| std::panic::panic_any(Breaking));
        } else {
            acting
                .transport
                .disposed
                .gives(|| std::panic::panic_any(Breaking));
        }

        for _ in 0..2 {
            assert_eq!(
                settled(acting.server.dispose()).await,
                Err(NAMELESS.to_owned()),
                "unlistening {is_unlistening}"
            );
        }

        assert_eq!(
            acting.transport.disposed.asked(),
            1,
            "disposed all the same"
        );
        acting.settle().await;
        assert!(acting.heard.words().is_empty(), "{:?}", acting.heard);
    }
}

// decision 0044: its owner over, no later job of a dispose's runs, so it lets go of its transport
// as it ends, over a clock whose cancels panic too
#[tokio::test]
async fn a_server_whose_turn_panicked_is_let_go_of_by_its_transport_and_its_dispose_settles() {
    for is_refusing in [false, true] {
        let acting = Acting::opened(&timed()).await;
        let waiting = call_of_server(acting.server.router());

        acting.settle().await;
        acting.clock.refuse(is_refusing);
        acting
            .server
            .router()
            .owner()
            .offer(Box::new(|_state| panic!("{BREAKS}")));
        // * its message counted ahead of the turn that panics, its connection paused
        acting
            .transport
            .inner
            .deliver(&answer_of(77), &acting.first);
        acting.settle().await;

        assert_eq!(
            acting.transport.inner.pauses(),
            [
                (true, Arc::clone(&acting.first)),
                (false, Arc::clone(&acting.first))
            ],
            "its connection resumed, refusing {is_refusing}"
        );
        assert_eq!(
            acting.transport.inner.listener_count(),
            0,
            "let go of, refusing {is_refusing}"
        );
        assert_eq!(
            acting.heard.words(),
            [BROKEN],
            "told once, refusing {is_refusing}"
        );
        assert_eq!(settled(acting.server.dispose()).await, Ok(()));
        assert_eq!(
            settled(waiting).await,
            Err(if is_refusing { UNSENT } else { BROKEN }.to_owned())
        );
    }
}
