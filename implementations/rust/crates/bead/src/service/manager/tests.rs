//! The manager's requester, resolver and notification twins, on the test kit's clock.

use core::time::Duration;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use bytes::Bytes;

use super::{DebugEvent, ServiceManager, ServiceManagerOptions, ServiceRouter, TracedError};
use crate::envelope::{FailureRecord, RequestHeader};
use crate::failures::errors::CallError;
use crate::router::core::{Answerer, RequestResolverProps};
use crate::router::server::{RouterServer, RouterServerOptions};
use crate::router::types::{BoxFuture, RouterAnswer, Signal};
use crate::runtime::clock::SharedClock;
use crate::testing::SteppingClock;
use crate::testing::scripted::{ScriptedServer, handle_of};

mod admissions;
mod answer_race;
mod arrival;
mod declarations;
mod notification_copies;
mod notification_endings;
mod notification_rest;
mod notification_unit;
mod notifications;
mod notifier;
mod payloads;
mod requester;
mod resolver;
mod resolver_edges;
mod sessions;
mod trace;
pub(crate) mod trace_clocks;
mod validation;

type Heard = Arc<Mutex<Vec<(Option<String>, DebugEvent)>>>;

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

struct Fixture {
    clock: Arc<SteppingClock>,
    transport: Arc<ScriptedServer>,
    router: RouterServer,
    manager: ServiceManager,
}

impl Fixture {
    fn new() -> Self {
        Self::with(&RouterServerOptions::default())
    }

    fn with(options: &RouterServerOptions) -> Self {
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
        let transport = ScriptedServer::new(shared);
        let carried: Arc<dyn crate::transport::ServerTransport> =
            Arc::<ScriptedServer>::clone(&transport);
        let router = RouterServer::new(carried, options).expect("a server router");
        let manager = ServiceManager::new(
            ServiceRouter::Server(router.clone()),
            &ServiceManagerOptions::default(),
        )
        .expect("a manager");
        Self {
            clock,
            transport,
            router,
            manager,
        }
    }

    fn heard(&self) -> Heard {
        let heard: Heard = Arc::default();
        let hearing = Arc::clone(&heard);
        self.manager
            .on_debug(Arc::new(move |error: Option<&TracedError>, event| {
                locked(&hearing).push((error.map(ToString::to_string), event.clone()));
            }));
        heard
    }
}

#[derive(Debug, Default)]
struct Recording {
    subscriptions: Mutex<usize>,
    answers: Mutex<Vec<RouterAnswer>>,
    attempts: Mutex<Vec<RouterAnswer>>,
    refuse_payload: Mutex<Option<CallError>>,
    delay: Mutex<Option<(Arc<SteppingClock>, Duration)>>,
}

impl Recording {
    fn answers(&self) -> Vec<RouterAnswer> {
        locked(&self.answers).clone()
    }
}

impl crate::router::core::sealed::Answerer for Recording {}

impl Answerer for Recording {
    fn respond(&self, answer: RouterAnswer) -> BoxFuture<Result<(), CallError>> {
        locked(&self.attempts).push(answer.clone());
        let refusal = if matches!(answer, RouterAnswer::Result(_)) {
            locked(&self.refuse_payload).clone()
        } else {
            None
        };
        if refusal.is_none() {
            locked(&self.answers).push(answer);
        }
        let delay = locked(&self.delay).clone();
        Box::pin(async move {
            if let Some(reason) = refusal {
                // ! the clock ticked, never advanced: its router settles an answer in a task the
                // clock's advance waits on
                if let Some((clock, delay)) = delay {
                    clock.tick(delay);
                }
                return Err(reason);
            }
            Ok(())
        })
    }

    fn answered(&self) -> BoxFuture<Option<FailureRecord>> {
        Box::pin(async { None })
    }

    fn subscribe(&self) -> BoxFuture<Result<u32, CallError>> {
        let mut subscriptions = locked(&self.subscriptions);
        *subscriptions = subscriptions.saturating_add(1);
        drop(subscriptions);
        Box::pin(async { Ok(7) })
    }
}

fn header() -> RequestHeader {
    RequestHeader {
        call_id: 7,
        service_id: 2,
        procedure_id: 1,
        destination_id: None,
        opens_subscription: false,
        paced: false,
        total: None,
        credential: None,
    }
}

fn props(recording: &Arc<Recording>, payload: &[u8]) -> RequestResolverProps {
    RequestResolverProps {
        caller_address: None,
        is_admitted: true,
        connection_handle: handle_of(1),
        header: header(),
        payload: Bytes::copy_from_slice(payload),
        session: None,
        signal: Signal::new(),
        answerer: Arc::<Recording>::clone(recording),
        carried: None,
    }
}
struct ClientFixture {
    clock: Arc<SteppingClock>,
    transport: Arc<crate::testing::scripted::ScriptedClient>,
    router: crate::router::client::RouterClient,
    manager: ServiceManager,
}

impl ClientFixture {
    fn new() -> Self {
        Self::with(&crate::router::client::RouterClientOptions::default())
    }

    fn with(options: &crate::router::client::RouterClientOptions) -> Self {
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
        let transport = crate::testing::scripted::ScriptedClient::new(shared);
        let carried: Arc<dyn crate::transport::RouterClientTransport> =
            Arc::<crate::testing::scripted::ScriptedClient>::clone(&transport);
        let router =
            crate::router::client::RouterClient::new(carried, options).expect("a client router");
        let manager = ServiceManager::new(
            ServiceRouter::Client(router.clone()),
            &ServiceManagerOptions::default(),
        )
        .expect("a manager");
        Self {
            clock,
            transport,
            router,
            manager,
        }
    }
}

#[test]
fn service_dependency_diagnostics_name_their_codecs_and_options_without_their_callbacks() {
    use super::{
        NotificationDependencies, NotifyOptions, RequestDependencies, RequestResolverDependencies,
    };
    use crate::envelope::payloads::TextCodec;
    let options = ServiceManagerOptions::default();
    assert_eq!(
        format!("{options:?}"),
        "ServiceManagerOptions { defaults: None, .. }"
    );
    let dependencies = RequestDependencies::new(TextCodec, TextCodec);
    assert_eq!(
        format!("{dependencies:?}"),
        "RequestDependencies { request: TextCodec, result: TextCodec, .. }"
    );
    let resolver = RequestResolverDependencies::new(TextCodec, TextCodec);
    assert_eq!(
        format!("{resolver:?}"),
        "RequestResolverDependencies { request: TextCodec, result: TextCodec, .. }"
    );
    let mut notification = NotificationDependencies::new(dependencies, TextCodec);
    assert_eq!(
        format!("{notification:?}"),
        "NotificationDependencies { window: None, .. }"
    );
    notification.window = Some(7);
    assert_eq!(
        format!("{notification:?}"),
        "NotificationDependencies { window: Some(7), .. }"
    );
    let mut notify = NotifyOptions::default();
    assert_eq!(format!("{notify:?}"), "NotifyOptions { key: None, .. }");
    notify.key = Some(crate::notifications::NotificationKey::Number(1));
    assert_eq!(
        format!("{notify:?}"),
        "NotifyOptions { key: Some(Number(1)), .. }"
    );
}

#[tokio::test]
async fn requester_diagnostics_name_their_procedure_without_sending_a_second_call() {
    use super::{RequestDependencies, RequestOptions};
    use crate::envelope::payloads::TextCodec;
    let fixture = ClientFixture::new();
    let procedure = crate::testing::pair::echo();
    let request = fixture
        .manager
        .get_request(&procedure, RequestDependencies::new(TextCodec, TextCodec))
        .expect("a request");
    assert_eq!(
        format!("{request:?}"),
        format!("Request {{ procedure: {procedure:?}, .. }}")
    );
    let call = request
        .call("hi".to_owned(), &RequestOptions::default())
        .expect("a call");
    assert_eq!(format!("{call:?}"), "ServiceCall { .. }");
    assert_eq!(
        format!("{:?}", fixture.manager),
        format!(
            "ServiceManager {{ router: {:?}, .. }}",
            fixture.manager.router()
        )
    );
    fixture.clock.settle().await;
    assert_eq!(fixture.transport.envelopes().len(), 1);
    fixture.router.dispose().await.expect("disposed");
    let refused = call.await.expect_err("the in-flight call is disposed");
    assert!(
        matches!(&refused, CallError::Disconnected(reason) if reason == "the router was disposed before the answer"),
        "{refused:?}"
    );
}

#[tokio::test]
async fn resolver_and_command_diagnostics_name_their_procedure_without_registering_them() {
    use super::{RequestDependencies, RequestResolverDependencies};
    use crate::envelope::payloads::TextCodec;
    let fixture = Fixture::new();
    let procedure = crate::testing::pair::echo();
    let mut command_procedure = procedure.clone();
    command_procedure.procedure_kind = Some(crate::envelope::constants::ProcedureKind::Command);
    let command = fixture
        .manager
        .get_command(
            &command_procedure,
            RequestDependencies::new(TextCodec, TextCodec),
        )
        .expect("a command");
    assert_eq!(
        format!("{command:?}"),
        format!("CommandRequester {{ procedure: {command_procedure:?}, .. }}")
    );
    assert_eq!(
        format!("{:?}", command.to(&Arc::from("a"))),
        format!("Command {{ procedure: {command_procedure:?}, connection_handle: \"a\", .. }}")
    );
    let resolver = fixture
        .manager
        .get_request_resolver(
            &procedure,
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("a resolver");
    assert_eq!(
        format!("{resolver:?}"),
        format!("ResolverOf {{ procedure: {procedure:?}, .. }}")
    );
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn notification_diagnostics_name_their_procedure_and_registration_without_their_callbacks() {
    use super::RegistrationOptions;
    let fixture = ClientFixture::new();
    let notification = notifications::notification(&fixture);
    let procedure = notifications::procedure();
    assert_eq!(notification.procedure(), &procedure);
    let written = format!("Notification {{ procedure: {procedure:?}, .. }}");
    assert_eq!(format!("{notification:?}"), written);
    assert_eq!(format!("{:?}", notification.as_like()), written);
    let mut registering = notification.register(
        "subscribe".to_owned(),
        Arc::new(|_| Box::pin(async { Ok(()) })),
        &RegistrationOptions::default(),
    );
    notifications::pending(&mut registering).await;
    fixture.clock.settle().await;
    fixture
        .transport
        .deliver(&notifications::result(1, b"subscribed"));
    let registration = registering.await.expect("subscribed");
    assert_eq!(
        format!("{registration:?}"),
        "NotificationRegistration { id: 1, .. }"
    );
    registration.unregister().await.expect("unregistered");
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_server_service_port_holds_no_notification_and_refuses_its_registration() {
    let server = Fixture::new();
    let client = ClientFixture::new();
    let notification = notifications::notification(&client).as_like();
    let port = &server.manager.inner.port;
    assert!(!port.has_notification(&notification));
    let Err(refused) = port.register_notification(Arc::clone(&notification)) else {
        panic!("a server hears no notification");
    };
    assert_eq!(
        refused.message(),
        "only a client hears notifications; a server notifies them"
    );
    port.unregister_notification(
        &notification,
        &crate::router::client::UnregisterNotificationOptions::default(),
    )
    .await;
    assert!(!port.has_notification(&notification));
    server.router.dispose().await.expect("disposed");
    client.router.dispose().await.expect("disposed");
}

#[tokio::test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test races answers given by native callers on separate threads"
)]
async fn a_request_is_answered_once_a_second_answer_is_a_programmer_error_and_sends_nothing() {
    use crate::envelope::constants::{ProtocolCode, RouterSide};
    use crate::failures::errors::ResolverError;
    use crate::failures::failure::Failure;
    let fixture = Fixture::new();
    let recording = Arc::new(Recording::default());
    let resolver = resolver::resolving(
        &fixture,
        Arc::new(|request, response| {
            assert_eq!(format!("{response:?}"), "Response { call_id: 7, .. }");
            Box::pin(async move {
                response.answer(request.payload.clone()).await?;
                let second = response
                    .answer(request.payload)
                    .await
                    .expect_err("a second result");
                let third = response
                    .fail(&Failure::protocol(
                        ProtocolCode::ACCESS_DENIED,
                        RouterSide::Server,
                    ))
                    .await
                    .expect_err("a second failure");
                for error in [second, third] {
                    let ResolverError::Other(error) = error;
                    assert!(error.is::<crate::failures::errors::ProgrammerError>());
                    assert_eq!(error.to_string(), "echo has answered this request already");
                }
                Ok(())
            })
        }),
    );
    resolver
        .resolve(props(&recording, b"hi"))
        .await
        .expect("the first answer");
    assert_eq!(
        recording.answers(),
        [RouterAnswer::Result(Bytes::from_static(b"hi"))]
    );

    // * native callers may answer from different threads: each attempt returns a future that
    // waits for its own outcome, and exactly one answer reaches the router
    let resolver = resolver::resolving(
        &fixture,
        Arc::new(|_request, response| {
            let gate = std::sync::Barrier::new(8);
            let responses = std::thread::scope(|scope| {
                let attempts = (0..8)
                    .map(|_| {
                        let response = &response;
                        let gate = &gate;
                        scope.spawn(move || {
                            gate.wait();
                            response.answer("hi".to_owned())
                        })
                    })
                    .collect::<Vec<_>>();
                attempts
                    .into_iter()
                    .map(|attempt| attempt.join().expect("an answer attempt"))
                    .collect::<Vec<_>>()
            });
            Box::pin(async move {
                let mut answered = 0;
                let mut refused = 0;
                for response in responses {
                    match response.await {
                        Ok(()) => answered += 1,
                        Err(ResolverError::Other(error)) => {
                            assert!(error.is::<crate::failures::errors::ProgrammerError>());
                            assert_eq!(error.to_string(), "echo has answered this request already");
                            refused += 1;
                        }
                    }
                }
                assert_eq!((answered, refused), (1, 7));
                Ok(())
            })
        }),
    );
    for _ in 0..128 {
        let recording = Arc::new(Recording::default());
        resolver
            .resolve(props(&recording, b"hi"))
            .await
            .expect("one concurrent answer");
        assert_eq!(
            recording.answers(),
            [RouterAnswer::Result(Bytes::from_static(b"hi"))]
        );
        assert_eq!(recording.attempts.lock().expect("attempts").len(), 1);
    }
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn notification_resolver_diagnostics_name_its_codecs_and_procedure_without_its_callbacks() {
    use super::NotificationResolverDependencies;
    use crate::envelope::payloads::TextCodec;
    let fixture = Fixture::new();
    let mut procedure = crate::testing::pair::echo();
    procedure.procedure_kind = Some(crate::envelope::constants::ProcedureKind::Notifies);
    let dependencies = NotificationResolverDependencies::new(
        super::RequestResolverDependencies::new(TextCodec, TextCodec),
        TextCodec,
    );
    assert_eq!(
        format!("{dependencies:?}"),
        "NotificationResolverDependencies { request: TextCodec, result: TextCodec, notification: TextCodec, .. }"
    );
    let resolver = fixture
        .manager
        .get_notification_resolver(&procedure, dependencies)
        .expect("a notifying resolver");
    assert_eq!(
        format!("{resolver:?}"),
        format!(
            "NotificationResolverOf {{ resolver: ResolverOf {{ procedure: {procedure:?}, .. }}, .. }}"
        )
    );
    fixture.router.dispose().await.expect("disposed");
}
