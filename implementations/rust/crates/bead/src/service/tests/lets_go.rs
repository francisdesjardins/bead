//! What a disposed router lets go of (decision 0044): the resolvers its application gave it, what
//! they hold and their service's hooks, on a server and on a client, wherever each is dropped.
#![expect(
    clippy::disallowed_methods,
    reason = "threads that block and runtimes that end, as an application's do beside its router"
)]

use core::fmt;
use core::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use core::time::Duration;
use std::collections::BTreeMap;
use std::sync::{Arc, Barrier, Mutex, OnceLock, PoisonError, mpsc};

use bytes::Bytes;
use tokio::runtime::{Builder, Handle, Runtime};
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};
use tokio_util::sync::{CancellationToken, DropGuard};

use super::locked;
use crate::envelope::constants::{ProcedureKind, ProtocolCode};
use crate::envelope::payloads::{CodecRefusal, PayloadCodec, TextCodec};
use crate::envelope::{Envelope, RequestHeader};
use crate::failures::errors::{CallError, ProgrammerError, ResolverError};
use crate::failures::violations::Judged;
use crate::router::types::{BoxFuture, RouterError};
use crate::server::{Server, ServerOptions, SessionManager};
use crate::service::identity::Procedure;
use crate::service::manager::{
    CommandOptions, Notification, NotificationDependencies, NotificationRegistration,
    NotificationResolverDependencies, Notifier, NotifyOptions, RegistrationOptions,
    RequestDependencies, RequestOptions, RequestResolverDependencies, ResolverCall,
    ResolverCallback, Response, ServiceManagerClient, ServiceManagerServer, resolver_of,
};
use crate::service::{
    AdmissionHook, AdmissionRule, DescriptorInit, NotifyingDescriptor, ServiceClient,
    ServiceClientOptions, ServiceProcedure, ServiceServer, ServiceServerOptions, command_of,
    notifying_of,
};
use crate::testing::acting::{Heard, RefusingClock, UNCLEARED, settled};
use crate::testing::pair::{Pair, PairOptions, echo};
use crate::testing::patience;
use crate::testing::scripted::{ScriptedServer, handle_of};
use crate::transport::{ReadyState, RouterClientTransport as _, ServerTransport};

// a dispose settles ahead of the drops it asks for: each is waited for, this long at most
const PATIENCE: Duration = Duration::from_secs(5);

// ── What a resolver holds ────────────────────────────────────────────────────────────────────

// what a resolver holds of the application's, its destructor given
struct Held {
    on_drop: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    // cancels its token as it goes, a destructor that panics before it or not
    _gone: DropGuard,
}

impl Drop for Held {
    fn drop(&mut self) {
        let on_drop = self
            .on_drop
            .get_mut()
            .unwrap_or_else(PoisonError::into_inner)
            .take();

        if let Some(on_drop) = on_drop {
            on_drop();
        }
    }
}

// what a resolver holds, and what is cancelled once it was dropped
fn held<F: FnOnce() + Send + 'static>(on_drop: F) -> (Held, CancellationToken) {
    let gone = CancellationToken::new();

    (
        Held {
            on_drop: Mutex::new(Some(Box::new(on_drop))),
            _gone: gone.clone().drop_guard(),
        },
        gone,
    )
}

fn plain() -> (Held, CancellationToken) {
    held(|| {})
}

fn failing(words: &'static str) -> (Held, CancellationToken) {
    held(move || panic!("{words}"))
}

async fn let_go(gone: &CancellationToken) {
    patience(PATIENCE, gone.cancelled())
        .await
        .expect("let go of in time");
}

// a drop that waits for its gate. ! Dropped, a gate opens: a test that fails leaves no thread
// blocked for its runtime to wait for
struct Gate {
    entered: CancellationToken,
    _open: mpsc::Sender<()>,
}

fn gated() -> ((Held, CancellationToken), Gate) {
    let entered = CancellationToken::new();
    let (open, opening) = mpsc::channel::<()>();
    let entering = entered.clone();

    (
        held(move || {
            entering.cancel();
            opening.recv().ok();
        }),
        Gate {
            entered,
            _open: open,
        },
    )
}

// `work` on a thread of its own, waited for at most five seconds: a runtime held fails the test,
// and does not hang it
fn bounded<F: FnOnce() + Send + 'static>(work: F) {
    let (ended, ending) = mpsc::channel::<()>();
    let worker = std::thread::spawn(move || {
        work();
        drop(ended);
    });

    assert_eq!(
        ending.recv_timeout(PATIENCE),
        Err(mpsc::RecvTimeoutError::Disconnected),
        "its thread ended in time"
    );
    worker.join().expect("its thread's own assertions");
}

fn one_thread() -> Runtime {
    Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a runtime")
}

// ── The resolvers ────────────────────────────────────────────────────────────────────────────

fn procedure(id: u16) -> Procedure {
    Procedure {
        service_id: 9,
        procedure_id: id,
        procedure_name: format!("p{id}"),
        ..echo()
    }
}

fn command(id: u16) -> Procedure {
    Procedure {
        procedure_kind: None,
        ..procedure(id)
    }
}

async fn echoed(
    kept: Arc<Held>,
    call: ResolverCall<TextCodec, TextCodec>,
) -> Result<(), ResolverError> {
    let answered = call.response.answer(call.request.payload).await;

    drop(kept);
    answered
}

fn echoing(kept: Held) -> ResolverCallback<TextCodec, TextCodec> {
    resolver_of(&Arc::new(kept), echoed)
}

fn registered(
    services: &ServiceManagerServer,
    (id, kept): (u16, Held),
) -> Result<(), ProgrammerError> {
    services
        .get_request_resolver(
            &procedure(id),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )?
        .on(echoing(kept))
}

// the application's dependencies, the server's sessions among them
struct Dependencies {
    sessions: SessionManager,
    _held: Held,
}

// what beadc gives each resolver: the dependencies, and what its service sends
#[derive(Clone)]
struct Given {
    dependencies: Arc<Dependencies>,
    outbound: Notifier<TextCodec>,
}

async fn joined(
    given: Given,
    call: ResolverCall<TextCodec, TextCodec>,
) -> Result<(), ResolverError> {
    let handle = &call.request.connection_handle;
    let is_known = given.dependencies.sessions.has(Arc::clone(handle)).await;

    given
        .outbound
        .to(handle)
        .notify("joined".to_owned(), &NotifyOptions::default())
        .await;
    call.response.answer(is_known.to_string()).await
}

fn described(id: u16, admission: AdmissionRule) -> DescriptorInit<TextCodec, TextCodec> {
    DescriptorInit {
        procedure: command(id),
        admission,
        failures: vec![],
        request: TextCodec,
        result: TextCodec,
        validate: None,
    }
}

type Joining = NotifyingDescriptor<TextCodec, TextCodec, TextCodec>;

fn joining(id: u16, admission: AdmissionRule) -> Joining {
    notifying_of(described(id, admission), TextCodec).expect("a procedure that notifies")
}

// a service as beadc writes it, a procedure for each of `kept`, from address 1: each resolver holds
// dependencies of its own and what the service sends
fn service_of(server: &Server, kept: Vec<Held>) -> ServiceServer {
    let all: Vec<Joining> = (1_u16..)
        .zip(&kept)
        .map(|(id, _)| joining(id, AdmissionRule::None))
        .collect();
    let service = ServiceServer::new(
        all.iter().map(ServiceProcedure::from).collect(),
        &ServiceServerOptions::default(),
    )
    .expect("a service");
    let outbound = service.notifier_of(&all[0]).expect("its notifier");

    for (descriptor, kept) in all.iter().zip(kept) {
        let given = Given {
            dependencies: Arc::new(Dependencies {
                sessions: server.sessions().clone(),
                _held: kept,
            }),
            outbound: outbound.clone(),
        };

        service
            .on_notifying(descriptor, resolver_of(&given, joined))
            .expect("its resolver");
    }

    service
}

// ── The sides ────────────────────────────────────────────────────────────────────────────────

async fn paired() -> Pair {
    Pair::connected(
        crate::testing::instants::new_year(),
        &PairOptions::default(),
    )
    .await
    .expect("a pair connected")
}

// a server over a scripted transport, two connections open, its clock's cancels panicking once told
struct Side {
    clock: Arc<RefusingClock>,
    transport: Arc<ScriptedServer>,
    server: Server,
    heard: Heard,
}

impl Side {
    async fn opened(options: &ServerOptions) -> Self {
        let clock = RefusingClock::new();
        let transport = ScriptedServer::new(Arc::<RefusingClock>::clone(&clock));
        let carried: Arc<dyn ServerTransport> = Arc::<ScriptedServer>::clone(&transport);
        let server = Server::new(carried, options).expect("a server");
        let heard = Heard::of_server(server.router());

        transport.open(&handle_of(1), true);
        transport.open(&handle_of(2), true);
        clock.stepping.settle().await;

        Self {
            clock,
            transport,
            server,
            heard,
        }
    }

    // a request a peer makes of `p<id>`
    fn ask(&self, (call_id, id): (u32, u16)) {
        self.transport.deliver(
            &Envelope::Request {
                header: RequestHeader {
                    call_id,
                    service_id: 9,
                    procedure_id: id,
                    credential: None,
                    destination_id: None,
                    opens_subscription: false,
                    paced: false,
                    total: None,
                },
                payload: Bytes::from_static(b"hi"),
            },
            &handle_of(1),
        );
    }

    // a command its server waits on, one a connection
    fn waiting(&self, ordinal: u16) -> BoxFuture<Result<String, CallError>> {
        let call = self
            .server
            .services()
            .get_command(&command(40), RequestDependencies::new(TextCodec, TextCodec))
            .expect("a command")
            .to(&handle_of(ordinal))
            .call("?".to_owned(), &CommandOptions::default())
            .expect("called");

        Box::pin(call)
    }
}

fn asked(pair: &Pair, id: u16) -> impl Future<Output = Result<String, CallError>> + Send + use<> {
    pair.client
        .services()
        .get_request(
            &procedure(id),
            RequestDependencies::new(TextCodec, TextCodec),
        )
        .expect("a request")
        .call("hi".to_owned(), &RequestOptions::default())
        .expect("called")
}

// each report of the server's router from now on: its words, and whether it names a connection
fn reports_of(server: &Server) -> UnboundedReceiver<(String, bool)> {
    let (telling, told) = unbounded_channel();

    server.router().on_error(Arc::new(move |error, handle| {
        telling.send((error.to_string(), handle.is_some())).ok();
    }));

    told
}

async fn reported(told: &mut UnboundedReceiver<(String, bool)>) -> (String, bool) {
    patience(PATIENCE, told.recv())
        .await
        .expect("a report in time")
        .expect("a router that may report")
}

// ── What goes, and when ──────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_disposed_server_and_a_disposed_client_let_go_of_their_resolvers() {
    let pair = paired().await;
    let (of_service, service_gone) = plain();
    let (of_manager, manager_gone) = plain();

    // * the application keeps the service, as it keeps its server
    let service = service_of(&pair.server, vec![of_service]);

    service.offer(&pair.server).expect("offered");
    registered(pair.server.services(), (7, of_manager)).expect("registered");

    // a client's command, its resolver holding the client side it answers for
    let (of_command, command_gone) = plain();
    let (of_client, client_gone) = plain();
    let ask_name = command_of(described(20, AdmissionRule::None)).expect("a command");
    let calls = ServiceClient::new(
        vec![ServiceProcedure::from(&ask_name)],
        &pair.client,
        &ServiceClientOptions::default(),
    )
    .expect("its client side");

    calls
        .on(
            &ask_name,
            resolver_of(
                &(calls.clone(), Arc::new(of_command)),
                async |given, call: ResolverCall<TextCodec, TextCodec>| {
                    let answered = call.response.answer(call.request.payload).await;

                    drop(given);
                    answered
                },
            ),
        )
        .expect("the command's resolver");
    pair.client
        .services()
        .get_command_resolver(
            &command(21),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("a command")
        .on(echoing(of_client))
        .expect("registered");

    assert_eq!(settled(pair.server.dispose()).await, Ok(()));
    let_go(&service_gone).await;
    let_go(&manager_gone).await;
    assert!(
        !command_gone.is_cancelled() && !client_gone.is_cancelled(),
        "a client's resolvers are its own dispose's"
    );

    assert_eq!(settled(pair.client.dispose()).await, Ok(()));
    let_go(&command_gone).await;
    let_go(&client_gone).await;
    drop((service, calls));
}

#[tokio::test]
async fn a_resolver_still_running_at_the_dispose_is_let_go_of_as_it_ends() {
    let pair = paired().await;
    let (kept, gone) = plain();
    let (started, release) = (CancellationToken::new(), CancellationToken::new());

    pair.server
        .services()
        .get_request_resolver(
            &procedure(1),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("a resolver")
        .on(resolver_of(
            &(Arc::new(kept), started.clone(), release.clone()),
            async |(kept, started, release), _call: ResolverCall<TextCodec, TextCodec>| {
                started.cancel();
                release.cancelled().await;
                drop(kept);

                Ok(())
            },
        ))
        .expect("registered");

    let _asking = asked(&pair, 1);

    patience(PATIENCE, started.cancelled())
        .await
        .expect("started");
    assert_eq!(settled(pair.server.dispose()).await, Ok(()));
    assert!(!gone.is_cancelled(), "held as long as it runs");

    release.cancel();
    let_go(&gone).await;
}

#[tokio::test]
async fn an_answer_the_application_keeps_holds_no_resolver() {
    struct Keeping {
        own: Mutex<Vec<Response<TextCodec>>>,
        apart: Option<Arc<Mutex<Vec<Response<TextCodec>>>>>,
        is_given: bool,
        handed: CancellationToken,
        _held: Held,
    }

    // in the dependencies, given or not, then apart from them
    for (is_apart, is_given) in [(false, true), (false, false), (true, true), (true, false)] {
        let pair = paired().await;
        let (kept, gone) = plain();
        let (apart, handed) = (Arc::<Mutex<Vec<_>>>::default(), CancellationToken::new());
        let keeping = Arc::new(Keeping {
            own: Mutex::default(),
            apart: is_apart.then(|| Arc::clone(&apart)),
            is_given,
            handed: handed.clone(),
            _held: kept,
        });

        pair.server
            .services()
            .get_request_resolver(
                &procedure(1),
                RequestResolverDependencies::new(TextCodec, TextCodec),
            )
            .expect("a resolver")
            .on(resolver_of(
                &keeping,
                async |keeping: Arc<Keeping>, call: ResolverCall<TextCodec, TextCodec>| {
                    locked(keeping.apart.as_deref().unwrap_or(&keeping.own))
                        .push(call.response.clone());
                    keeping.handed.cancel();

                    if keeping.is_given {
                        call.response.answer(call.request.payload).await?;
                    }

                    Ok(())
                },
            ))
            .expect("registered");
        drop(keeping);

        let asking = asked(&pair, 1);

        patience(PATIENCE, handed.cancelled())
            .await
            .expect("handed its answer");

        if is_given {
            assert_eq!(settled(asking).await, Ok(()), "given");
        }

        assert_eq!(settled(pair.server.dispose()).await, Ok(()));
        let_go(&gone).await;
        assert_eq!(locked(&apart).len(), usize::from(is_apart), "still kept");
    }
}

#[tokio::test]
async fn a_hook_that_reads_what_its_service_sends_is_let_go_of_at_the_dispose() {
    struct Reading {
        outbound: OnceLock<Notifier<TextCodec>>,
        _held: Held,
    }

    // its resolver registered before the offer, then after it
    for is_late in [false, true] {
        let pair = paired().await;
        let (kept, gone) = plain();
        let reading = Arc::new(Reading {
            outbound: OnceLock::new(),
            _held: kept,
        });
        let of_hook = Arc::clone(&reading);
        let join = joining(1, AdmissionRule::Hook("member"));
        let service = ServiceServer::new(
            vec![ServiceProcedure::from(&join)],
            &ServiceServerOptions {
                admissions: Some(BTreeMap::from([(
                    "member",
                    AdmissionHook {
                        admits: Arc::new(move |_request| of_hook.outbound.get().is_some()),
                        detail: None,
                    },
                )])),
                ..ServiceServerOptions::default()
            },
        )
        .expect("a service");
        // * the application keeps what the service sends, which holds the service
        let outbound = service.notifier_of(&join).expect("its notifier");

        assert!(reading.outbound.set(outbound.clone()).is_ok(), "set once");

        let resolver = resolver_of(
            &reading,
            async |reading: Arc<Reading>, call: ResolverCall<TextCodec, TextCodec>| {
                let is_set = reading.outbound.get().is_some();

                call.response.answer(is_set.to_string()).await
            },
        );

        drop(reading);

        if is_late {
            service.offer(&pair.server).expect("offered");
            service.on_notifying(&join, resolver).expect("registered");
        } else {
            service.on_notifying(&join, resolver).expect("registered");
            service.offer(&pair.server).expect("offered");
        }

        assert_eq!(settled(asked(&pair, 1)).await, Ok(()), "admitted");
        assert_eq!(settled(pair.server.dispose()).await, Ok(()));
        let_go(&gone).await;
        drop((service, outbound));
    }
}

#[tokio::test]
async fn a_hook_still_admits_to_the_procedure_given_its_resolver_after_the_offer() {
    let pair = paired().await;
    let all = [1, 2].map(|id| joining(id, AdmissionRule::Hook("member")));
    let service = ServiceServer::new(
        all.iter().map(ServiceProcedure::from).collect(),
        &ServiceServerOptions {
            admissions: Some(BTreeMap::from([(
                "member",
                AdmissionHook {
                    admits: Arc::new(|_request| false),
                    detail: None,
                },
            )])),
            ..ServiceServerOptions::default()
        },
    )
    .expect("a service");

    // * the first's resolver before the offer: the hook is still the second's to be asked
    service
        .on_notifying(&all[0], echoing(plain().0))
        .expect("registered");
    service.offer(&pair.server).expect("offered");
    service
        .on_notifying(&all[1], echoing(plain().0))
        .expect("registered");

    for id in [1, 2] {
        let refused = patience(PATIENCE, asked(&pair, id))
            .await
            .expect("answered in time");

        assert!(
            matches!(&refused, Err(CallError::Failure(failure))
                if failure.protocol_code() == Some(ProtocolCode::ACCESS_DENIED)),
            "p{id} asks its hook: {refused:?}"
        );
    }
}

// ── A dispose waits for no drop ──────────────────────────────────────────────────────────────

#[test]
fn a_dispose_settles_and_disposes_of_its_transport_while_a_drop_has_not_ended() {
    bounded(|| {
        one_thread().block_on(async {
            // a server's dispose, then its router's alone before it
            for is_router_alone in [false, true] {
                let side = Side::opened(&ServerOptions::default()).await;
                let ((kept, gone), gate) = gated();

                service_of(&side.server, vec![kept])
                    .offer(&side.server)
                    .expect("offered");

                if is_router_alone {
                    assert_eq!(settled(side.server.router().dispose()).await, Ok(()));
                    assert_eq!(side.transport.stops(), 0, "the server's to dispose of");
                } else {
                    assert_eq!(settled(side.server.dispose()).await, Ok(()));
                    assert_eq!(side.transport.stops(), 1, "its transport with it");
                }

                patience(PATIENCE, gate.entered.cancelled())
                    .await
                    .expect("the drop under way");
                assert_eq!(settled(side.server.dispose()).await, Ok(()), "once more");
                assert_eq!(side.transport.stops(), 1, "asked once");
                assert!(!gone.is_cancelled(), "the drop has not ended");
                drop(gate);
                let_go(&gone).await;
            }

            let pair = paired().await;
            let ((kept, gone), gate) = gated();

            pair.client
                .services()
                .get_command_resolver(
                    &command(1),
                    RequestResolverDependencies::new(TextCodec, TextCodec),
                )
                .expect("a command")
                .on(echoing(kept))
                .expect("registered");
            assert_eq!(settled(pair.client.dispose()).await, Ok(()));
            patience(PATIENCE, gate.entered.cancelled())
                .await
                .expect("the drop under way");
            assert_eq!(settled(pair.client.dispose()).await, Ok(()), "once more");
            assert_eq!(
                pair.transport.ready_state(),
                ReadyState::Closed,
                "its connection closed"
            );
            assert!(!gone.is_cancelled(), "the drop has not ended");
            drop(gate);
            let_go(&gone).await;
        });
    });
}

#[test]
fn a_dispose_settles_while_every_blocking_thread_is_taken() {
    let one_blocking_thread = || {
        Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .expect("a runtime")
    };

    // taken by what waits for the dispose
    bounded(move || {
        one_blocking_thread().block_on(async {
            let side = Side::opened(&ServerOptions::default()).await;
            let (kept, gone) = plain();

            service_of(&side.server, vec![kept])
                .offer(&side.server)
                .expect("offered");

            let (server, runtime) = (side.server.clone(), Handle::current());
            let disposed =
                tokio::task::spawn_blocking(move || runtime.block_on(server.dispose())).await;

            assert!(matches!(disposed, Ok(Ok(()))), "settled: {disposed:?}");
            assert_eq!(side.transport.stops(), 1, "its transport with it");
            let_go(&gone).await;
        });
    });

    // taken by a read, as the standard input's holds it until a line comes
    bounded(move || {
        one_blocking_thread().block_on(async {
            let side = Side::opened(&ServerOptions::default()).await;
            let (kept, gone) = plain();
            let (line, reading) = mpsc::channel::<()>();
            let taken = CancellationToken::new();
            let taking = taken.clone();

            service_of(&side.server, vec![kept])
                .offer(&side.server)
                .expect("offered");

            let read = tokio::task::spawn_blocking(move || {
                taking.cancel();
                reading.recv().ok();
            });

            taken.cancelled().await;
            assert_eq!(settled(side.server.dispose()).await, Ok(()));
            assert_eq!(side.transport.stops(), 1, "its transport with it");
            assert!(!gone.is_cancelled(), "no thread to drop it on yet");

            drop(line);
            read.await.expect("the read ended");
            let_go(&gone).await;
        });
    });
}

// ── What a call hears ────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_request_handed_before_the_dispose_hears_no_service_unknown() {
    let side = Side::opened(&ServerOptions::default()).await;
    let (kept, gone) = plain();

    registered(side.server.services(), (1, kept)).expect("registered");

    // * queued on its router's owner, then the dispose behind it, before either is taken
    side.ask((1, 1));

    let disposing = side.server.dispose();

    assert_eq!(settled(disposing).await, Ok(()));
    let_go(&gone).await;
    side.clock.stepping.settle().await;
    assert_eq!(side.transport.take(), [], "nothing said of it");
}

#[tokio::test]
async fn a_call_that_reaches_a_router_disposed_alone_hears_nothing() {
    let side = Side::opened(&ServerOptions::default()).await;
    let (kept, gone) = plain();

    registered(side.server.services(), (1, kept)).expect("registered");
    side.ask((1, 1));
    side.clock.stepping.settle().await;
    assert!(
        matches!(
            side.transport.take().as_slice(),
            [(_, Envelope::Result { .. })]
        ),
        "answered before"
    );

    assert_eq!(settled(side.server.router().dispose()).await, Ok(()));
    let_go(&gone).await;
    assert_eq!(side.transport.listener_count(), 1, "its server still hears");

    // * its transport hands the request within `ask`: nothing is to come once the router ran
    side.ask((3, 1));
    side.clock.stepping.settle().await;
    assert_eq!(side.transport.take(), [], "nothing said of it");
    assert_eq!(settled(side.server.dispose()).await, Ok(()));
}

// ── After the dispose ────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_resolver_registered_after_the_dispose_is_let_go_and_a_second_is_refused() {
    let pair = paired().await;
    let services = pair.server.services();
    let (before, before_gone) = plain();
    let (after, after_gone) = plain();

    registered(services, (1, before)).expect("registered");
    assert_eq!(settled(pair.server.dispose()).await, Ok(()));
    let_go(&before_gone).await;

    registered(services, (2, after)).expect("checked, and no more");
    assert!(after_gone.is_cancelled(), "dropped where it was given");

    // * the address of each stays taken
    for id in [1, 2] {
        let (second, second_gone) = plain();

        assert_eq!(
            registered(services, (id, second))
                .expect_err("a second one")
                .message(),
            format!("p{id} is already a registered resolver")
        );
        assert!(second_gone.is_cancelled(), "dropped where it was given");
    }
}

#[tokio::test]
async fn a_service_offered_on_a_disposed_server_lets_go_of_its_resolvers() {
    let pair = paired().await;
    let (kept, gone): (Vec<_>, Vec<_>) = [plain(), plain()].into_iter().unzip();

    assert_eq!(settled(pair.server.dispose()).await, Ok(()));

    let service = service_of(&pair.server, kept);

    service.offer(&pair.server).expect("offered, to no end");
    assert!(
        gone.iter().all(CancellationToken::is_cancelled),
        "dropped where it was offered"
    );
    drop(service);
}

#[tokio::test]
async fn an_offer_refused_gives_its_refusal_and_lets_go_of_all_its_service_was_given() {
    let pair = paired().await;
    let (held, held_gone) = plain();
    let (kept, gone): (Vec<_>, Vec<_>) = [plain(), plain(), plain()].into_iter().unzip();

    registered(pair.server.services(), (2, held)).expect("registered");

    let service = service_of(&pair.server, kept);

    assert_eq!(
        service
            .offer(&pair.server)
            .expect_err("its second address is taken")
            .message(),
        "p2 is already a registered resolver"
    );
    assert!(
        gone.iter().all(CancellationToken::is_cancelled),
        "dropped where it was offered, the service kept, the one before the refusal among them"
    );
    assert!(!held_gone.is_cancelled(), "the one that holds the address");
    drop(service);
}

#[test]
fn a_dependency_that_registers_as_it_drops_waits_on_no_lock() {
    // registered after the dispose, then before it
    for is_late in [true, false] {
        bounded(move || {
            one_thread().block_on(async {
                let pair = paired().await;
                let services = pair.server.services().clone();
                let (told, telling) = mpsc::channel();
                let (own, own_gone) = plain();
                let again = services.clone();
                let (kept, gone) = held(move || {
                    told.send(registered(&again, (8, own))).ok();
                });

                if is_late {
                    assert_eq!(settled(pair.server.dispose()).await, Ok(()));
                    registered(&services, (7, kept)).expect("registered");
                } else {
                    registered(&services, (7, kept)).expect("registered");
                    assert_eq!(settled(pair.server.dispose()).await, Ok(()));
                }

                let_go(&gone).await;
                telling
                    .try_recv()
                    .expect("its drop registered another")
                    .expect("registered");
                assert!(own_gone.is_cancelled(), "let go of in its turn");
            });
        });
    }
}

// a notification `news` of its own, asked for and heard with nothing answered yet
fn news(id: u16) -> Procedure {
    Procedure {
        procedure_kind: Some(ProcedureKind::Notifies),
        ..procedure(id)
    }
}

type News = Notification<TextCodec, TextCodec, TextCodec>;

fn asked_for(pair: &Pair, id: u16) -> News {
    pair.client
        .services()
        .get_notification(
            &news(id),
            NotificationDependencies::new(
                RequestDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("its notification")
}

async fn heard_by(news: &News, kept: Held) -> NotificationRegistration {
    let kept = Arc::new(kept);

    news.register(
        "s".to_owned(),
        Arc::new(move |_| {
            let kept = Arc::clone(&kept);

            Box::pin(async move {
                drop(kept);
                Ok(())
            })
        }),
        &RegistrationOptions::default(),
    )
    .await
    .expect("subscribed")
}

#[test]
fn a_callback_that_takes_another_registration_away_as_it_drops_waits_on_no_lock() {
    // taken away, then dropped with its connection
    for is_unregistered in [true, false] {
        bounded(move || {
            one_thread().block_on(async {
                let pair = paired().await;

                pair.server
                    .services()
                    .get_notification_resolver(
                        &news(30),
                        NotificationResolverDependencies::new(
                            RequestResolverDependencies::new(TextCodec, TextCodec),
                            TextCodec,
                        ),
                    )
                    .expect("its resolver")
                    .on(Arc::new(|request, response: Response<TextCodec>| {
                        response.answer(request.payload)
                    }))
                    .expect("registered");

                let news = asked_for(&pair, 30);
                let other = heard_by(&news, plain().0).await;
                let (kept, gone) = held(move || drop(other.unregister()));
                let registration = heard_by(&news, kept).await;

                if is_unregistered {
                    registration.unregister().await.expect("taken away");
                } else {
                    pair.server.dispose().await.expect("disposed");
                }

                let_go(&gone).await;
            });
        });
    }
}

// text, with something of the application's held
struct Holding {
    _held: Held,
}

impl fmt::Debug for Holding {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Holding").finish_non_exhaustive()
    }
}

impl PayloadCodec for Holding {
    type Value = String;

    fn decode(&self, bytes: &Bytes) -> Result<String, CodecRefusal> {
        TextCodec.decode(bytes)
    }

    fn encode(&self, value: &String) -> Result<Bytes, CodecRefusal> {
        TextCodec.encode(value)
    }

    fn encoding(&self) -> &'static str {
        "text"
    }
}

#[tokio::test]
async fn a_client_dropped_lets_go_of_the_notifications_it_made() {
    let pair = paired().await;
    let ((kept, gone), (rules, forgotten), (leaving, left)) = (plain(), plain(), plain());
    let mut dependencies = NotificationDependencies::new(
        RequestDependencies::new(TextCodec, TextCodec),
        Holding { _held: kept },
    );

    dependencies.validate = Some(Arc::new(move |_, _| {
        let _kept = &rules;

        Ok(Judged::default())
    }));
    dependencies.unsubscribe = Some(Arc::new(move |_, _| {
        let _kept = &leaving;

        Box::pin(async { Ok(()) })
    }));
    drop(
        pair.client
            .services()
            .get_notification(&news(31), dependencies)
            .expect("its notification"),
    );
    // the rules and the `unsubscribe` of an ask are its handle's, its codecs its copy's
    let_go(&forgotten).await;
    let_go(&left).await;
    pair.client.dispose().await.expect("disposed");
    assert!(!gone.is_cancelled(), "kept for its manager's life");
    drop(pair);
    let_go(&gone).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_threads_that_ask_first_for_a_notification_are_given_the_same() {
    let pair = paired().await;

    for id in 32_u16..82 {
        let starting = Arc::new(Barrier::new(2));
        let asking = |services: &ServiceManagerClient| {
            let (services, starting) = (services.clone(), Arc::clone(&starting));

            std::thread::spawn(move || {
                starting.wait();
                services
                    .get_notification(
                        &news(id),
                        NotificationDependencies::new(
                            RequestDependencies::new(TextCodec, TextCodec),
                            TextCodec,
                        ),
                    )
                    .expect("its notification")
                    .as_like()
            })
        };
        let (one, two) = (
            asking(pair.client.services()),
            asking(pair.client.services()),
        );

        assert!(Arc::ptr_eq(
            &one.join().expect("no panic"),
            &two.join().expect("no panic")
        ));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn registrations_that_race_a_dispose_keep_nothing() {
    for round in 0_u32..50 {
        let pair = paired().await;
        let starting = Arc::new(Barrier::new(3));
        let racing: Vec<_> = [20, 21]
            .into_iter()
            .map(|id| {
                let (services, starting) = (pair.server.services().clone(), Arc::clone(&starting));

                std::thread::spawn(move || {
                    let (kept, gone) = plain();

                    starting.wait();
                    // each round ends its wait a little later, so that they meet at every point
                    (0..round * 7).for_each(|_| core::hint::spin_loop());

                    (registered(&services, (id, kept)), gone)
                })
            })
            .collect();

        starting.wait();
        (0..round * 13 % 400).for_each(|_| core::hint::spin_loop());

        let disposing = pair.server.dispose();

        for racer in racing {
            let (outcome, gone) = racer.join().expect("no panic");

            outcome.expect("registered, before or after");
            let_go(&gone).await;
        }

        assert_eq!(settled(disposing).await, Ok(()));
    }
}

// ── A destructor that waits, fails or needs a thread of its own ──────────────────────────────

// a worker of the application's that asks its router something without end, joined as it drops
fn asking<F>(ask: F) -> (Held, CancellationToken)
where
    F: Fn() -> BoxFuture<()> + Send + 'static,
{
    let (asks, is_over) = (
        Arc::new(AtomicUsize::new(0)),
        Arc::new(AtomicBool::new(false)),
    );
    let (begun, ending) = (Arc::clone(&asks), Arc::clone(&is_over));
    let runtime = Handle::current();
    let worker = std::thread::spawn(move || {
        while !ending.load(Ordering::SeqCst) {
            begun.fetch_add(1, Ordering::SeqCst);
            runtime.block_on(ask());
            std::thread::sleep(Duration::from_millis(1));
        }
    });

    held(move || {
        let seen = asks.load(Ordering::SeqCst);

        // * one more ask begun since: held up by this drop, it would never be answered
        while asks.load(Ordering::SeqCst) == seen {
            std::thread::sleep(Duration::from_millis(1));
        }

        is_over.store(true, Ordering::SeqCst);
        worker.join().expect("its worker");
    })
}

#[test]
fn a_dependency_that_joins_its_worker_as_it_drops_holds_nothing() {
    // a server's dispose, then its router's alone
    for is_router_alone in [false, true] {
        bounded(move || {
            one_thread().block_on(async {
                let pair = paired().await;
                let sessions = pair.server.sessions().clone();
                let (kept, gone) = asking(move || {
                    let all = sessions.all();

                    Box::pin(async move { drop(all.await) })
                });

                service_of(&pair.server, vec![kept])
                    .offer(&pair.server)
                    .expect("offered");

                let disposing = if is_router_alone {
                    pair.server.router().dispose()
                } else {
                    pair.server.dispose()
                };

                assert_eq!(settled(disposing).await, Ok(()));
                let_go(&gone).await;
            });
        });
    }

    bounded(|| {
        one_thread().block_on(async {
            let pair = paired().await;
            let router = pair.client.router().clone();
            let (kept, gone) = asking(move || {
                let gauges = router.gauges();

                Box::pin(async move { drop(gauges.await) })
            });

            pair.client
                .services()
                .get_command_resolver(
                    &command(1),
                    RequestResolverDependencies::new(TextCodec, TextCodec),
                )
                .expect("a command")
                .on(echoing(kept))
                .expect("registered");
            assert_eq!(settled(pair.client.dispose()).await, Ok(()));
            let_go(&gone).await;
        });
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_dependency_that_owns_a_runtime_drops_with_no_panic() {
    let pair = paired().await;
    let mut told = reports_of(&pair.server);
    // ! tokio panics as a runtime is dropped on a worker of another
    let owned = Builder::new_multi_thread()
        .worker_threads(1)
        .build()
        .expect("a runtime of its own");
    let (first, first_gone) = held(move || drop(owned));
    let (second, second_gone) = plain();

    service_of(&pair.server, vec![first, second])
        .offer(&pair.server)
        .expect("offered");
    assert_eq!(settled(pair.server.dispose()).await, Ok(()));

    // * let go of one after the other: once the second went, a report of the first is in
    let_go(&second_gone).await;
    assert!(first_gone.is_cancelled(), "the first before it");
    told.try_recv().expect_err("no report");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_panics_as_it_drops_is_reported_each_on_its_own_and_the_dispose_goes_on() {
    let pair = paired().await;
    let mut told = reports_of(&pair.server);
    let (kept, gone): (Vec<_>, Vec<_>) = ["the first", "the second", "the third"]
        .into_iter()
        .map(failing)
        .unzip();

    service_of(&pair.server, kept)
        .offer(&pair.server)
        .expect("offered");
    assert_eq!(settled(pair.server.dispose()).await, Ok(()));

    for words in ["the first", "the second", "the third"] {
        assert_eq!(
            reported(&mut told).await,
            (format!("a resolver let go panicked: {words}"), false),
            "with no connection"
        );
    }

    assert!(
        gone.iter().all(CancellationToken::is_cancelled),
        "each let go of"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_panic_of_a_drop_is_reported_once_the_application_dropped_its_server() {
    let pair = paired().await;
    let mut told = reports_of(&pair.server);
    let entered = CancellationToken::new();
    let (open, opening) = mpsc::channel::<()>();
    let entering = entered.clone();
    let (kept, _gone) = held(move || {
        entering.cancel();
        opening.recv().ok();
        panic!("a database would not close");
    });

    service_of(&pair.server, vec![kept])
        .offer(&pair.server)
        .expect("offered");
    assert_eq!(settled(pair.server.dispose()).await, Ok(()));
    patience(PATIENCE, entered.cancelled())
        .await
        .expect("the drop under way");
    drop(pair);
    drop(open);

    assert_eq!(
        reported(&mut told).await,
        (
            "a resolver let go panicked: a database would not close".to_owned(),
            false
        )
    );
}

// ── A router or a runtime that ends otherwise ────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_router_whose_turn_panicked_lets_go_of_its_resolvers() {
    // as a connection closes, then as its server's dispose cancels a silence timer
    for is_disposed in [false, true] {
        let side = Side::opened(&ServerOptions {
            connection_inactivity_timeout: is_disposed.then_some(Duration::from_secs(3_600)),
            ..ServerOptions::default()
        })
        .await;
        let (kept, gone) = plain();

        service_of(&side.server, vec![kept])
            .offer(&side.server)
            .expect("offered");

        let calls = [side.waiting(1), side.waiting(2)];

        side.clock.stepping.settle().await;
        // ! every cancel panics from now on, those of the turn that ends the router among them
        side.clock.refuse(true);

        if is_disposed {
            assert_eq!(settled(side.server.dispose()).await, Ok(()));
            assert_eq!(side.transport.stops(), 1, "its transport with it");
        } else {
            side.transport.close_connection(&handle_of(1));
        }

        let_go(&gone).await;

        for call in calls {
            settled(call).await.expect_err("its router ended");
        }

        assert_eq!(side.heard.words(), [UNCLEARED], "the turn's panic alone");
        side.clock.refuse(false);
        assert_eq!(settled(side.server.dispose()).await, Ok(()));
    }
}

#[test]
fn a_runtime_shut_down_behind_a_dispose_keeps_nothing() {
    for _ in 0..40 {
        let runtime = Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("a runtime");
        let (telling, told) = mpsc::channel();
        let gone = runtime.block_on(async {
            let pair = paired().await;
            let (first, first_gone) = failing("the first");
            let (second, second_gone) = failing("the second");

            pair.server
                .router()
                .on_error(Arc::new(move |error: &RouterError, _handle| {
                    telling.send(error.to_string()).ok();
                }));
            registered(pair.server.services(), (1, first)).expect("registered");
            registered(pair.server.services(), (2, second)).expect("registered");
            drop(pair.server.dispose());

            [first_gone, second_gone]
        });

        runtime.shutdown_background();

        for words in ["the first", "the second"] {
            assert_eq!(
                told.recv_timeout(PATIENCE),
                Ok(format!("a resolver let go panicked: {words}")),
                "reported, its runtime gone"
            );
        }

        assert!(
            gone.iter().all(CancellationToken::is_cancelled),
            "each let go of"
        );
    }
}

// a resolver that holds its own side, which only a dispose lets go of
async fn answered<Side>(
    (_side, _held): (Side, Arc<Held>),
    call: ResolverCall<TextCodec, TextCodec>,
) -> Result<(), ResolverError> {
    call.response.answer(call.request.payload).await
}

#[test]
fn a_runtime_shut_down_before_a_dispose_ran_keeps_nothing() {
    let runtime = Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a runtime");
    let (telling, told) = mpsc::channel();
    let gone = runtime.block_on(async {
        let pair = paired().await;
        let (on_server, server_gone) = failing("the server's");
        let (on_client, client_gone) = failing("the client's");
        let from_client = telling.clone();

        pair.server
            .router()
            .on_error(Arc::new(move |error: &RouterError, _handle| {
                telling.send(error.to_string()).ok();
            }));
        pair.client
            .router()
            .on_error(Arc::new(move |error: &RouterError| {
                from_client.send(error.to_string()).ok();
            }));
        pair.server
            .services()
            .get_request_resolver(
                &procedure(1),
                RequestResolverDependencies::new(TextCodec, TextCodec),
            )
            .expect("a resolver")
            .on(resolver_of(
                &(pair.server.clone(), Arc::new(on_server)),
                answered,
            ))
            .expect("registered");
        pair.client
            .services()
            .get_command_resolver(
                &command(1),
                RequestResolverDependencies::new(TextCodec, TextCodec),
            )
            .expect("a command")
            .on(resolver_of(
                &(pair.client.clone(), Arc::new(on_client)),
                answered,
            ))
            .expect("registered");

        // * no turn is given to either router before the runtime is gone: neither job runs
        drop(pair.server.dispose());
        drop(pair.client.dispose());

        [server_gone, client_gone]
    });

    drop(runtime);

    assert!(
        gone.iter().all(CancellationToken::is_cancelled),
        "each let go of"
    );

    let mut reports: Vec<_> = told.try_iter().collect();

    reports.sort_unstable();
    assert_eq!(
        reports,
        [
            "a resolver let go panicked: the client's",
            "a resolver let go panicked: the server's",
        ]
    );
}
