//! The service manager: a procedure's requester and its resolver over a router, its payloads read
//! and written by their codecs, judged by its rules, and each step of a call traced while someone
//! listens (spec/debugging.md 4).

use core::any::Any;
use core::fmt;
use core::future::Future;
use core::pin::Pin;
use core::sync::atomic::{AtomicBool, Ordering};
use core::task::{Context, Poll};
use core::time::Duration;
use std::error::Error;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::credentials::admissions::BeforeRequest;
use crate::debug::metrics::ProcedureSeries;
use crate::debug::{DebugDirection, DebugType};
use crate::envelope::constants::{ProtocolCode, RouterSide, SERVER_CONNECTION_HANDLE};
use crate::envelope::payloads::{CodecRefusal, PayloadCodec, decoded, encoded, refusal_saying};
use crate::envelope::{EnvelopeHeader, FailureHeader, FailureRecord, RequestHeader};
use crate::failures::errors::{CallError, ProgrammerError, ResolverError};
use crate::failures::failure::Failure;
use crate::failures::violations::{Judged, detail_bound_of, is_refused, violations_detail_of};
use crate::notifications::NotificationKey;
use crate::router::client::{NotificationLike, RouterClient};
use crate::router::core::{
    AdmissionRequest, AdmitFn, Answerer, Handler, Registration, RequestResolverProps,
};
use crate::router::server::RouterServer;
use crate::router::types::{
    BoxFuture, CallSession, ConnectionHandle, NotifyRequest, Recipients, RequestCredential,
    ResolvedRequestOptions, RouterAnswer, RouterError, RouterRequest, Signal, SubscriberFilter,
};
use crate::runtime::clock::SharedClock;
use crate::runtime::duration::hold;
use crate::service::identity::{
    DeclarationWay, Procedure, check_declaration, check_procedure_kind,
};
use crate::transport::{Listened, ListenerId, caught};

mod notification;
mod port;
#[cfg(test)]
pub(crate) mod tests;

pub use notification::{
    Notification, NotificationCallback, NotificationDependencies, NotificationRegistration,
    Unsubscribe,
};
pub(crate) use port::RouterLike;

// ── Traced values ────────────────────────────────────────────────────────────────────────────

/// A value a step of a trace tells: a payload as its codec read or wrote it, or a failure's
/// record, which a listener may look into by its type.
pub trait TracedValue: Any + fmt::Debug + Send + Sync {
    /// Itself, to look into by its type.
    fn as_any(&self) -> &dyn Any;
}

impl<T: Any + fmt::Debug + Send + Sync> TracedValue for T {
    fn as_any(&self) -> &dyn Any {
        self
    }
}

/// A value a step tells, shared.
pub type Traced = Arc<dyn TracedValue>;

fn traced<T: TracedValue>(value: T) -> Traced {
    Arc::new(value)
}

/// Why a step went wrong, beside it.
pub type TracedError = Arc<dyn Error + Send + Sync>;

/// One step of a call, a request or a notification, as `debug` hears it (spec/debugging.md 4.1).
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct DebugEvent {
    /// The call's id, as its router drew it; none for a notification, or a call refused first.
    pub call_id: Option<u32>,
    /// The connection the call is on: the server's, on a client.
    pub connection_handle: Option<ConnectionHandle>,
    /// Out or in.
    pub direction: DebugDirection,
    /// Once answered, the whole milliseconds from its start, its fraction dropped.
    pub duration: Option<u64>,
    /// The call's options, its credential left out.
    pub options: Option<ResolvedRequestOptions>,
    /// Its procedure's id.
    pub procedure_id: u16,
    /// Its procedure's name.
    pub procedure_name: String,
    /// What came in.
    pub rx: Option<Traced>,
    /// Its service's id.
    pub service_id: u16,
    /// Its service's revision.
    pub service_revision: u32,
    /// Its start, in milliseconds since the epoch.
    pub started_at: i64,
    /// What went out.
    pub tx: Option<Traced>,
    /// A request, a command or a notification.
    pub call_type: DebugType,
}

/// What hears each step: why it went wrong, when it did, and the step.
pub type DebugListener = Arc<dyn Fn(Option<&TracedError>, &DebugEvent) + Send + Sync>;

/// What hears each call of a procedure deprecated.
pub type DeprecatedListener = Arc<dyn Fn(&Procedure) + Send + Sync>;

// ── The router a manager runs over ───────────────────────────────────────────────────────────

/// The router a service manager runs over: a server's, or a client's.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub enum ServiceRouter {
    /// A server's router.
    Server(RouterServer),
    /// A client's router.
    Client(RouterClient),
}

// ── Options ──────────────────────────────────────────────────────────────────────────────────

// the timeout a call takes when it gives none, which the defaults' table states
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);

/// What a manager's calls take when neither they nor its options say: a timeout of 5 s.
pub const REQUEST_DEFAULTS: RequestDefaults = RequestDefaults {
    close_on_timeout: None,
    timeout: Some(DEFAULT_TIMEOUT),
};

/// What a manager's calls take when they give nothing.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct RequestDefaults {
    /// Whether a command unanswered past its timeout closes the connection it went to.
    pub close_on_timeout: Option<bool>,
    /// A call's timeout: the one [`REQUEST_DEFAULTS`] states when none.
    pub timeout: Option<Duration>,
}

/// How a service manager is built.
#[derive(Clone, Default)]
#[non_exhaustive]
pub struct ServiceManagerOptions {
    /// The clock it runs on: its router's, which one given must be.
    pub clock: Option<SharedClock>,
    /// What closes a connection a call left unanswered past its timeout.
    pub close_connection: Option<CloseConnection>,
    /// What its calls take when they give nothing.
    pub defaults: Option<RequestDefaults>,
}

impl fmt::Debug for ServiceManagerOptions {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ServiceManagerOptions")
            .field("defaults", &self.defaults)
            .finish_non_exhaustive()
    }
}

/// What every request takes, a command's among them, which takes them in [`CommandOptions`].
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct RequestOptions {
    /// Its timeout: its manager's default when none.
    pub timeout: Option<Duration>,
    /// What it is for behind the peer.
    pub destination_id: Option<u32>,
    /// The credential it presents.
    pub credential: Option<RequestCredential>,
    /// What cancels it.
    pub signal: Option<CancellationToken>,
}

impl RequestOptions {
    /// Sets its timeout.
    #[must_use]
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);

        self
    }

    /// Sets what it is for behind the peer.
    #[must_use]
    pub fn destination_id(mut self, destination_id: u32) -> Self {
        self.destination_id = Some(destination_id);

        self
    }

    /// Sets the credential it presents.
    #[must_use]
    pub fn credential(mut self, credential: RequestCredential) -> Self {
        self.credential = Some(credential);

        self
    }

    /// Sets what cancels it.
    #[must_use]
    pub fn signal(mut self, signal: CancellationToken) -> Self {
        self.signal = Some(signal);

        self
    }
}

/// What a command takes: a request's options and its close on timeout.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct CommandOptions {
    /// Whether it closes its connection unanswered past its timeout: its manager's when none.
    pub close_on_timeout: Option<bool>,
    /// Its timeout: its manager's default when none.
    pub timeout: Option<Duration>,
    /// What it is for behind the peer.
    pub destination_id: Option<u32>,
    /// The credential it presents.
    pub credential: Option<RequestCredential>,
    /// What cancels it.
    pub signal: Option<CancellationToken>,
}

impl CommandOptions {
    /// Sets whether it closes its connection unanswered past its timeout.
    #[must_use]
    pub fn close_on_timeout(mut self, close_on_timeout: bool) -> Self {
        self.close_on_timeout = Some(close_on_timeout);

        self
    }

    /// Sets its timeout.
    #[must_use]
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);

        self
    }

    /// Sets what it is for behind the peer.
    #[must_use]
    pub fn destination_id(mut self, destination_id: u32) -> Self {
        self.destination_id = Some(destination_id);

        self
    }

    /// Sets the credential it presents.
    #[must_use]
    pub fn credential(mut self, credential: RequestCredential) -> Self {
        self.credential = Some(credential);

        self
    }

    /// Sets what cancels it.
    #[must_use]
    pub fn signal(mut self, signal: CancellationToken) -> Self {
        self.signal = Some(signal);

        self
    }
}

// a notification a call subscribes, and its request as it was written when its registration was made
pub(crate) struct Subscribing {
    pub(crate) notification: Arc<dyn NotificationLike>,
    pub(crate) written: Result<Bytes, CodecRefusal>,
}

/// What a notification's registration takes.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct RegistrationOptions {
    /// Its subscribing call's timeout: its manager's default when none.
    pub timeout: Option<Duration>,
    /// What it is for behind the peer.
    pub destination_id: Option<u32>,
    /// [`RequestCredential::None`], so that its call presents no default of the client's and runs in its
    /// connection's session, in none when the connection has none (spec 13.1); any other refuses the
    /// registration. Given nothing, its call presents the client's default.
    pub credential: Option<RequestCredential>,
    /// What cancels its subscribing call.
    pub signal: Option<CancellationToken>,
    /// Whether it joins the subscription there is, or the one under way, whatever request asked for
    /// it, and hears what that one asked for, in the form its codec had the server write. Without it,
    /// a registration whose request differs is refused with a [`CallError::DifferentRequest`], also
    /// while a first one that its `signal` cancelled settles. With no subscription, it asks for one by
    /// its own request.
    pub join_existing: Option<bool>,
}

impl RegistrationOptions {
    /// Sets whether it joins the subscription there is whatever request asked for it.
    #[must_use]
    pub fn join_existing(mut self, join_existing: bool) -> Self {
        self.join_existing = Some(join_existing);

        self
    }

    /// Sets the credential its subscribing call presents.
    #[must_use]
    pub fn credential(mut self, credential: RequestCredential) -> Self {
        self.credential = Some(credential);

        self
    }

    /// Sets its subscribing call's timeout.
    #[must_use]
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);

        self
    }

    /// Sets what it is for behind the peer.
    #[must_use]
    pub fn destination_id(mut self, destination_id: u32) -> Self {
        self.destination_id = Some(destination_id);

        self
    }

    /// Sets what cancels its subscribing call.
    #[must_use]
    pub fn signal(mut self, signal: CancellationToken) -> Self {
        self.signal = Some(signal);

        self
    }
}

/// How a manager judges a value by its rules (spec 18.2).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct ValidateOptions {
    /// Whether it stops at the first violation: `false` when none.
    pub fail_fast: Option<bool>,
    /// The bytes a refusal's detail holds at most: no bound when none.
    pub maximum_bytes: Option<usize>,
}

/// The rules a value is judged by: its judgment, or the error of a rule that fails to judge,
/// answered `PROCEDURE_FAILED` and reported in its own words (spec 18.2).
pub type Validate<T> =
    Arc<dyn Fn(&T, &ValidateOptions) -> Result<Judged, Box<dyn Error + Send + Sync>> + Send + Sync>;

/// What a requester reads and writes by, and judges its request by.
pub struct RequestDependencies<Req: PayloadCodec, Res: PayloadCodec> {
    /// The request's codec.
    pub request: Req,
    /// The result's codec.
    pub result: Res,
    /// The rules a request is judged by before it is written.
    pub validate: Option<Validate<Req::Value>>,
    /// Whether its rules stop at the first violation.
    pub fail_fast: bool,
}

impl<Req: PayloadCodec, Res: PayloadCodec> fmt::Debug for RequestDependencies<Req, Res> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RequestDependencies")
            .field("request", &self.request)
            .field("result", &self.result)
            .finish_non_exhaustive()
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec> RequestDependencies<Req, Res> {
    /// A requester's codecs, judged by no rule.
    #[must_use]
    pub fn new(request: Req, result: Res) -> Self {
        Self {
            request,
            result,
            validate: None,
            fail_fast: false,
        }
    }
}

// ── The manager ──────────────────────────────────────────────────────────────────────────────

struct Inner {
    // the router it was given, as `router` gives it back and a server's notifier sends through it
    router: ServiceRouter,
    // what it runs over: its router, through the port
    port: Arc<dyn RouterLike>,
    clock: SharedClock,
    close_connection: Option<CloseConnection>,
    timeout: Duration,
    close_on_timeout: Option<bool>,
    debug: Listened<DebugListener>,
    deprecated: Listened<DeprecatedListener>,
    dropped: Listened<DroppedListener>,
}

/// What hears each subscription of a notification dropped, and the failure that ended it.
pub type DroppedListener = Arc<dyn Fn(&Procedure, Option<&Failure>) + Send + Sync>;

/// A service manager: requesters and resolvers over one router.
#[derive(Clone)]
pub struct ServiceManager {
    inner: Arc<Inner>,
    // the notifications this manager made, one per procedure, kept for its life. ! Held beside what
    // they hold and never within it: each holds `inner`, and a cycle would let go of neither
    notifications: Arc<Mutex<std::collections::BTreeMap<(u16, u16), notification::Known>>>,
}

impl fmt::Debug for ServiceManager {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ServiceManager")
            .field("router", &self.inner.router)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy)]
struct Started {
    instant: i64,
    timestamp: Duration,
}

fn wall_of(clock: &SharedClock) -> i64 {
    crate::runtime::clock::milliseconds_since_epoch(clock.wall())
}

// a step of a call, before it is told
#[derive(Clone)]
struct Step {
    call_id: Option<u32>,
    connection_handle: Option<ConnectionHandle>,
    direction: DebugDirection,
    error: Option<TracedError>,
    is_answered: bool,
    options: Option<ResolvedRequestOptions>,
    rx: Option<Traced>,
    started: Started,
    tx: Option<Traced>,
    call_type: DebugType,
}

impl Inner {
    fn is_debugging(&self) -> bool {
        !self.debug.is_empty()
    }

    // now, for a call starting, traced: the wall clock for its start, the monotonic for its
    // duration
    fn started_now(&self) -> Started {
        Started {
            instant: wall_of(&self.clock),
            timestamp: self.clock.monotonic(),
        }
    }

    // now, for a notification sent or heard: one step, which takes no duration
    fn notified_now(&self) -> Started {
        Started {
            instant: wall_of(&self.clock),
            timestamp: Duration::ZERO,
        }
    }

    // tells debug about one step of a call, each listener within a guard: what one panics is
    // reported through the router with the call's connection, and changes nothing of the call
    fn trace(&self, procedure: &Procedure, step: Step) {
        if self.debug.is_empty() {
            return;
        }

        let side = self.port.side();
        let duration = step.is_answered.then(|| {
            u64::try_from(
                self.clock
                    .monotonic()
                    .saturating_sub(step.started.timestamp)
                    .as_millis(),
            )
            .unwrap_or(u64::MAX)
        });
        // ! the credential a call presents stays out of what is told
        let options = step.options.map(|options| ResolvedRequestOptions {
            credential: None,
            ..options
        });
        let event = DebugEvent {
            call_id: step.call_id,
            // a step names its connection with its call, the server on a client, and none without
            connection_handle: step.call_id.and_then(|_| {
                step.connection_handle.clone().or_else(|| {
                    (side == RouterSide::Client).then(|| Arc::from(SERVER_CONNECTION_HANDLE))
                })
            }),
            direction: step.direction,
            duration,
            options,
            procedure_id: procedure.procedure_id,
            procedure_name: procedure.procedure_name.clone(),
            rx: step.rx,
            service_id: procedure.service_id,
            service_revision: procedure.service_revision,
            started_at: step.started.instant,
            tx: step.tx,
            call_type: step.call_type,
        };

        self.debug.each((
            |listener: &(dyn Fn(Option<&TracedError>, &DebugEvent) + Send + Sync + 'static)| {
                listener(step.error.as_ref(), &event);
            },
            |error: RouterError| self.port.report(&error, step.connection_handle.as_ref()),
        ));
    }

    fn deprecated(&self, procedure: &Procedure) {
        self.deprecated.each((
            |listener: &(dyn Fn(&Procedure) + Send + Sync + 'static)| listener(procedure),
            |error: RouterError| self.port.report(&error, None),
        ));
    }
}

/// What closes a connection a call left unanswered past its timeout.
pub type CloseConnection = Arc<dyn Fn(&ConnectionHandle) + Send + Sync>;

/// What a trace tells of a failure: its code, scope and detail.
fn traced_failure_of(error: &CallError) -> Option<Traced> {
    match error {
        CallError::Failure(failure) => Some(Arc::new(failure.record())),
        CallError::Cancelled(_)
        | CallError::Disconnected(_)
        | CallError::ReadyState(_)
        | CallError::DifferentRequest(_)
        | CallError::TimedOut(_)
        | CallError::Refused(_)
        | CallError::Other(_) => None,
    }
}

impl ServiceManager {
    /// A manager over `router`.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a clock given that differs from its router's, or a default timeout
    /// spec 1.4 does not hold.
    pub fn new(
        router: ServiceRouter,
        options: &ServiceManagerOptions,
    ) -> Result<Self, ProgrammerError> {
        let port = port::port_of(&router);

        Self::over((router, port), options)
    }

    // a manager over `router`, which it reads through `port`: the router's own, or, in this crate's
    // tests, a double's, `router` then one of its side that nothing calls through
    pub(crate) fn over(
        (router, port): (ServiceRouter, Arc<dyn RouterLike>),
        options: &ServiceManagerOptions,
    ) -> Result<Self, ProgrammerError> {
        let below = port.clock();
        let clock = crate::runtime::clock::clock_of(&crate::runtime::clock::LayeredClocks {
            beneath: &below,
            given: options.clock.as_ref(),
            layer: "a service manager",
            below: "its router",
        })?;
        let defaults = options.defaults.clone().unwrap_or_default();
        // held as the manager is built, rather than refused at each call it would time
        let timeout = hold(
            "a call's default timeout",
            defaults.timeout.unwrap_or(DEFAULT_TIMEOUT),
        )?;

        Ok(Self {
            inner: Arc::new(Inner {
                router,
                port,
                clock,
                close_connection: options.close_connection.clone(),
                timeout,
                close_on_timeout: defaults.close_on_timeout,
                debug: Listened::default(),
                deprecated: Listened::default(),
                dropped: Listened::default(),
            }),
            notifications: Arc::default(),
        })
    }

    /// Hears each step of each call from now on, debugging on while someone listens; the id given
    /// takes it off again, with [`ServiceManager::off`].
    pub fn on_debug(&self, listener: DebugListener) -> ListenerId {
        self.inner.debug.add(listener)
    }

    /// Hears each call of a procedure deprecated from now on; the id given takes it off again, with
    /// [`ServiceManager::off`]. Told once the call is handed to its router, so what a listener calls
    /// goes behind it. A listener that calls a deprecated procedure is told of that call too, without
    /// end: let it make none, or stop itself. What a listener panics is reported through its router
    /// and changes nothing.
    pub fn on_deprecated(&self, listener: DeprecatedListener) -> ListenerId {
        self.inner.deprecated.add(listener)
    }

    /// Hears each subscription of a notification dropped from now on; the id given takes it off
    /// again, with [`ServiceManager::off`]. Register each notification again as its own drop is told:
    /// one whose drop is still to be told is dropped again. What a listener panics is reported through its router and
    /// changes nothing.
    pub fn on_dropped(&self, listener: DroppedListener) -> ListenerId {
        self.inner.dropped.add(listener)
    }

    /// Hears no more with the listener `listener` names, whichever of its events it heard: one
    /// taken off already, or of another part, changes nothing. The last debug listener gone,
    /// debugging is off.
    pub fn off(&self, listener: ListenerId) {
        let inner = &self.inner;

        inner.debug.off(listener);
        inner.deprecated.off(listener);
        inner.dropped.off(listener);
    }

    /// The notification of `procedure`, a client's router's alone, one per procedure: asked for
    /// again, the same is given, typed by the codecs it is asked for with. Two types generated from
    /// one protobuf message are one payload, told by the message's full name: their callbacks share
    /// one subscription, and each hears what its own copy reads. So do those of two codecs an
    /// application writes, which [`PayloadCodec`] tells apart. A notification that one does not read
    /// is reported by the router, and its callbacks do not hear it. The first registration subscribes
    /// for them all, by the rules of its ask, and the last one taken away leaves by the
    /// `unsubscribe` of that ask. A registration whose request differs from the one
    /// that subscribed is refused, unless it says to join.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a manager over a server's router, which notifies; then for a
    /// procedure off spec section 16, or against its kind (spec 16.11); then for one known with
    /// another declaration, window or payload, or a window of 0.
    pub fn get_notification<Req, Res, Not>(
        &self,
        procedure: &Procedure,
        dependencies: NotificationDependencies<Req, Res, Not>,
    ) -> Result<Notification<Req, Res, Not>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
        Not: PayloadCodec,
        Req::Value: Clone + fmt::Debug + Sync,
        Res::Value: Clone + fmt::Debug + Sync,
        Not::Value: Clone + fmt::Debug + Sync,
    {
        notification::notification_of(self, (procedure, dependencies))
    }

    /// Whether anyone listens to `debug`.
    #[must_use]
    pub fn is_debugging(&self) -> bool {
        self.inner.is_debugging()
    }

    /// The router it runs over.
    #[must_use]
    pub fn router(&self) -> &ServiceRouter {
        &self.inner.router
    }

    /// A requester of `procedure`, a client's router's alone, declared to its router as it is
    /// made.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a manager over a server's router, which makes commands; then for
    /// a procedure off spec section 16, or against its kind (spec 16.11); then for a procedure its
    /// router refuses to declare.
    pub fn get_request<Req, Res>(
        &self,
        procedure: &Procedure,
        dependencies: RequestDependencies<Req, Res>,
    ) -> Result<Request<Req, Res>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
        Req::Value: Clone + fmt::Debug + Sync,
        Res::Value: Clone + fmt::Debug + Sync,
    {
        self.checked((procedure, Maker::Request))?;

        Ok(Request {
            shared: self.requester_of(procedure, (dependencies, DebugType::Request))?,
        })
    }

    /// A requester of the command `procedure`, a server's router's alone, declared to its router
    /// as it is made.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a manager over a client's router, which makes requests; then for
    /// a procedure off spec section 16, or against its kind (spec 16.11); then for a procedure its
    /// router refuses to declare.
    pub fn get_command<Req, Res>(
        &self,
        procedure: &Procedure,
        dependencies: RequestDependencies<Req, Res>,
    ) -> Result<CommandRequester<Req, Res>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
        Req::Value: Clone + fmt::Debug + Sync,
        Res::Value: Clone + fmt::Debug + Sync,
    {
        self.checked((procedure, Maker::Command))?;

        Ok(CommandRequester {
            made: Handle::Made(self.requester_of(procedure, (dependencies, DebugType::Command))?),
        })
    }

    // the same requester, checked and not yet declared: given the series of its declaration, which
    // a service's offer makes with everything else it registers
    pub(crate) fn command_to_declare<Req, Res>(
        &self,
        procedure: &Procedure,
        dependencies: RequestDependencies<Req, Res>,
    ) -> Result<
        impl FnOnce(Option<ProcedureSeries>) -> CommandRequester<Req, Res> + use<Req, Res>,
        ProgrammerError,
    >
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
    {
        self.checked((procedure, Maker::Command))?;

        let manager = Arc::clone(&self.inner);
        let procedure = procedure.clone();

        Ok(move |series| CommandRequester {
            made: Handle::Made(Arc::new(RequestShared {
                manager,
                procedure,
                dependencies,
                series,
                call_type: DebugType::Command,
            })),
        })
    }

    // * the side first: a maker that is not its router's way declares nothing (spec 16.11); then
    // spec 16.10's three reasons for its way, its router's once the side holds; then, by its
    // maker, the maker's own. A maker refused declares nothing
    fn checked(&self, (procedure, maker): (&Procedure, Maker)) -> Result<(), ProgrammerError> {
        if self.inner.port.side() != maker.side() {
            return Err(ProgrammerError::new(maker.refusal()));
        }

        check_declaration(procedure)?;
        check_procedure_kind(procedure, maker.way())?;

        Ok(())
    }

    // as `checked`, for a resolver that notifies, whose notifier sends through its server's router
    // itself: the side read from the router it was given
    fn server_router(
        &self,
        (procedure, maker): (&Procedure, Maker),
    ) -> Result<&RouterServer, ProgrammerError> {
        let ServiceRouter::Server(router) = &self.inner.router else {
            return Err(ProgrammerError::new(maker.refusal()));
        };

        check_declaration(procedure)?;
        check_procedure_kind(procedure, maker.way())?;

        Ok(router)
    }

    // the requester's shared state, declared to its router; its maker checked its side
    fn requester_of<Req, Res>(
        &self,
        procedure: &Procedure,
        (dependencies, call_type): (RequestDependencies<Req, Res>, DebugType),
    ) -> Result<Arc<RequestShared<Req, Res>>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
    {
        let series = self.inner.port.declare_requester(procedure)?;

        Ok(Arc::new(RequestShared {
            manager: Arc::clone(&self.inner),
            procedure: procedure.clone(),
            dependencies,
            series,
            call_type,
        }))
    }

    // a refusal is checked once, as the resolver is asked for, after its maker's side and the
    // procedure's identity
    fn assert_refusal(
        &self,
        (procedure, before_request): (&Procedure, Option<&BeforeRequest>),
    ) -> Result<(), ProgrammerError> {
        let side = self.inner.port.side();

        if let Some(refusal) = before_request.and_then(BeforeRequest::refusal)
            && !(refusal
                .is_protocol_code(&[ProtocolCode::SESSION_REQUIRED, ProtocolCode::ACCESS_DENIED])
                && refusal.side() == Some(side))
        {
            return Err(ProgrammerError::new(format!(
                "{} refuses with a failure that is not an admission's of the {}'s table",
                procedure.procedure_name,
                side.as_str()
            )));
        }

        Ok(())
    }

    /// A resolver of the request `procedure`, a server's router's alone, to register with its
    /// callback.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a manager over a client's router, which answers commands; then for
    /// a procedure off spec section 16, or against its kind (spec 16.11); then for a refusal that
    /// is not an admission's.
    pub fn get_request_resolver<Req, Res>(
        &self,
        procedure: &Procedure,
        dependencies: RequestResolverDependencies<Req, Res>,
    ) -> Result<ResolverOf<Req, Res>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
    {
        self.checked((procedure, Maker::RequestResolver))?;
        self.assert_refusal((procedure, dependencies.before_request.as_ref()))?;

        Ok(ResolverOf {
            manager: self.clone(),
            procedure: procedure.clone(),
            dependencies,
            call_type: DebugType::Request,
        })
    }

    /// A resolver of the command `procedure`, a client's router's alone, to register with its
    /// callback.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a manager over a server's router, which answers requests; then
    /// for a procedure off spec section 16, or against its kind (spec 16.11); then for a refusal
    /// that is not an admission's.
    pub fn get_command_resolver<Req, Res>(
        &self,
        procedure: &Procedure,
        dependencies: RequestResolverDependencies<Req, Res>,
    ) -> Result<ResolverOf<Req, Res>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
    {
        self.checked((procedure, Maker::CommandResolver))?;
        self.assert_refusal((procedure, dependencies.before_request.as_ref()))?;

        Ok(ResolverOf {
            manager: self.clone(),
            procedure: procedure.clone(),
            dependencies,
            call_type: DebugType::Command,
        })
    }

    /// A resolver of `procedure` that notifies, a server's router's alone, to register with its
    /// callback: its registration gives the notifier.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a manager over a client's router, which hears notifications; then
    /// for a procedure off spec section 16, or against its kind (spec 16.11); then for a refusal
    /// that is not an admission's.
    pub fn get_notification_resolver<Req, Res, Not>(
        &self,
        procedure: &Procedure,
        dependencies: NotificationResolverDependencies<Req, Res, Not>,
    ) -> Result<NotificationResolverOf<Req, Res, Not>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
        Not: PayloadCodec,
    {
        let router = self
            .server_router((procedure, Maker::NotificationResolver))?
            .clone();
        let NotificationResolverDependencies {
            request,
            result,
            notification,
            before_request,
            validate,
            fail_fast,
        } = dependencies;
        let dependencies = RequestResolverDependencies {
            request,
            result,
            before_request,
            validate,
            fail_fast,
        };

        self.assert_refusal((procedure, dependencies.before_request.as_ref()))?;

        Ok(NotificationResolverOf {
            resolver: ResolverOf {
                manager: self.clone(),
                procedure: procedure.clone(),
                dependencies,
                call_type: DebugType::Request,
            },
            router,
            notification,
        })
    }
}

// ── The manager typed by its side ────────────────────────────────────────────────────────────

/// A client's services, over a client's router (spec 16.11).
///
/// It makes requests and notifications of its server, and the resolvers of the commands it answers.
/// A server's makers are none of its own, so asking a client's services for one does not compile;
/// its own makers do:
///
/// ```
/// # use bead::{Client, Procedure, RequestDependencies, TextCodec};
/// # fn asked(client: &Client, procedure: &Procedure) {
/// let _ = client.services().get_request(procedure, RequestDependencies::new(TextCodec, TextCodec));
/// # }
/// ```
#[derive(Debug, Clone)]
pub struct ServiceManagerClient {
    // ! the crate's alone: a test that hears both sides alike reaches the one manager beneath
    pub(crate) manager: ServiceManager,
}

impl ServiceManagerClient {
    /// A client's services over `router`.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a clock given that differs from its router's, or a default timeout
    /// spec 1.4 does not hold.
    pub(crate) fn new(
        router: RouterClient,
        options: &ServiceManagerOptions,
    ) -> Result<Self, ProgrammerError> {
        Ok(Self {
            manager: ServiceManager::new(ServiceRouter::Client(router), options)?,
        })
    }

    /// Hears each step of each call from now on, as [`ServiceManager::on_debug`] does.
    pub fn on_debug(&self, listener: DebugListener) -> ListenerId {
        self.manager.on_debug(listener)
    }

    /// Hears each call of a procedure deprecated from now on, as
    /// [`ServiceManager::on_deprecated`] does: told once the call is handed to its router, so what a
    /// listener calls goes behind it. A listener that calls a deprecated procedure is told of that
    /// call too, without end: let it make none, or stop itself.
    pub fn on_deprecated(&self, listener: DeprecatedListener) -> ListenerId {
        self.manager.on_deprecated(listener)
    }

    /// Hears each subscription of a notification dropped from now on, as
    /// [`ServiceManager::on_dropped`] does.
    pub fn on_dropped(&self, listener: DroppedListener) -> ListenerId {
        self.manager.on_dropped(listener)
    }

    /// Hears no more with the listener `listener` names, as [`ServiceManager::off`] does.
    pub fn off(&self, listener: ListenerId) {
        self.manager.off(listener);
    }

    /// Whether anyone listens to `debug`.
    #[must_use]
    pub fn is_debugging(&self) -> bool {
        self.manager.is_debugging()
    }

    /// A requester of `procedure`, as [`ServiceManager::get_request`] makes one.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a procedure off spec section 16, or against its kind (spec
    /// 16.11); then for a procedure its router refuses to declare.
    pub fn get_request<Req, Res>(
        &self,
        procedure: &Procedure,
        dependencies: RequestDependencies<Req, Res>,
    ) -> Result<Request<Req, Res>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
        Req::Value: Clone + fmt::Debug + Sync,
        Res::Value: Clone + fmt::Debug + Sync,
    {
        self.manager.get_request(procedure, dependencies)
    }

    /// The notification of `procedure`, as [`ServiceManager::get_notification`] gives it.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a procedure off spec section 16, or against its kind (spec
    /// 16.11); then for one known with another declaration or window, or a window of 0.
    pub fn get_notification<Req, Res, Not>(
        &self,
        procedure: &Procedure,
        dependencies: NotificationDependencies<Req, Res, Not>,
    ) -> Result<Notification<Req, Res, Not>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
        Not: PayloadCodec,
        Req::Value: Clone + fmt::Debug + Sync,
        Res::Value: Clone + fmt::Debug + Sync,
        Not::Value: Clone + fmt::Debug + Sync,
    {
        self.manager.get_notification(procedure, dependencies)
    }

    /// A resolver of the command `procedure`, as [`ServiceManager::get_command_resolver`] gives
    /// one.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a procedure off spec section 16, or against its kind (spec
    /// 16.11); then for a refusal that is not an admission's.
    pub fn get_command_resolver<Req, Res>(
        &self,
        procedure: &Procedure,
        dependencies: RequestResolverDependencies<Req, Res>,
    ) -> Result<ResolverOf<Req, Res>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
    {
        self.manager.get_command_resolver(procedure, dependencies)
    }
}

/// A server's services, over a server's router (spec 16.11).
///
/// It makes commands of a client, and the resolvers of the requests and notifications it answers.
/// A client's makers are none of its own, and no notification of its own is dropped, so asking a
/// server's services for one, or to hear one dropped, does not compile; its own makers do:
///
/// ```
/// # use bead::{Procedure, RequestDependencies, Server, TextCodec};
/// # fn asked(server: &Server, procedure: &Procedure) {
/// let _ = server.services().get_command(procedure, RequestDependencies::new(TextCodec, TextCodec));
/// # }
/// ```
#[derive(Debug, Clone)]
pub struct ServiceManagerServer {
    // ! the crate's alone: a test that hears both sides alike reaches the one manager beneath
    pub(crate) manager: ServiceManager,
}

impl ServiceManagerServer {
    /// A server's services over `router`.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a clock given that differs from its router's, or a default timeout
    /// spec 1.4 does not hold.
    pub(crate) fn new(
        router: RouterServer,
        options: &ServiceManagerOptions,
    ) -> Result<Self, ProgrammerError> {
        Ok(Self {
            manager: ServiceManager::new(ServiceRouter::Server(router), options)?,
        })
    }

    /// Hears each step of each call from now on, as [`ServiceManager::on_debug`] does.
    pub fn on_debug(&self, listener: DebugListener) -> ListenerId {
        self.manager.on_debug(listener)
    }

    /// Hears each call of a procedure deprecated from now on, as
    /// [`ServiceManager::on_deprecated`] does: told once the call is handed to its router, so what a
    /// listener calls goes behind it. A listener that calls a deprecated procedure is told of that
    /// call too, without end: let it make none, or stop itself.
    pub fn on_deprecated(&self, listener: DeprecatedListener) -> ListenerId {
        self.manager.on_deprecated(listener)
    }

    /// Hears no more with the listener `listener` names, as [`ServiceManager::off`] does.
    pub fn off(&self, listener: ListenerId) {
        self.manager.off(listener);
    }

    /// Whether anyone listens to `debug`.
    #[must_use]
    pub fn is_debugging(&self) -> bool {
        self.manager.is_debugging()
    }

    /// A requester of the command `procedure`, as [`ServiceManager::get_command`] makes one.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a procedure off spec section 16, or against its kind (spec
    /// 16.11); then for a procedure its router refuses to declare.
    pub fn get_command<Req, Res>(
        &self,
        procedure: &Procedure,
        dependencies: RequestDependencies<Req, Res>,
    ) -> Result<CommandRequester<Req, Res>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
        Req::Value: Clone + fmt::Debug + Sync,
        Res::Value: Clone + fmt::Debug + Sync,
    {
        self.manager.get_command(procedure, dependencies)
    }

    /// A resolver of the request `procedure`, as [`ServiceManager::get_request_resolver`] gives
    /// one.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a procedure off spec section 16, or against its kind (spec
    /// 16.11); then for a refusal that is not an admission's.
    pub fn get_request_resolver<Req, Res>(
        &self,
        procedure: &Procedure,
        dependencies: RequestResolverDependencies<Req, Res>,
    ) -> Result<ResolverOf<Req, Res>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
    {
        self.manager.get_request_resolver(procedure, dependencies)
    }

    /// A resolver of `procedure` that notifies, as
    /// [`ServiceManager::get_notification_resolver`] gives one.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a procedure off spec section 16, or against its kind (spec
    /// 16.11); then for a refusal that is not an admission's.
    pub fn get_notification_resolver<Req, Res, Not>(
        &self,
        procedure: &Procedure,
        dependencies: NotificationResolverDependencies<Req, Res, Not>,
    ) -> Result<NotificationResolverOf<Req, Res, Not>, ProgrammerError>
    where
        Req: PayloadCodec,
        Res: PayloadCodec,
        Not: PayloadCodec,
    {
        self.manager
            .get_notification_resolver(procedure, dependencies)
    }
}

// each of a manager's six makers, its router's side's alone (spec 16.11)
#[derive(Debug, Clone, Copy)]
enum Maker {
    Request,
    Notification,
    Command,
    RequestResolver,
    CommandResolver,
    NotificationResolver,
}

impl Maker {
    // the side whose router it is made on (spec 16.11)
    const fn side(self) -> RouterSide {
        match self {
            Self::Request | Self::Notification | Self::CommandResolver => RouterSide::Client,
            Self::Command | Self::RequestResolver | Self::NotificationResolver => {
                RouterSide::Server
            }
        }
    }

    // the way it declares in, its router's once the side holds (spec 16.11)
    const fn way(self) -> DeclarationWay {
        match self {
            Self::Request | Self::Notification => DeclarationWay::ClientRequester,
            Self::Command => DeclarationWay::ServerRequester,
            Self::RequestResolver => DeclarationWay::ServerResolver,
            Self::CommandResolver => DeclarationWay::ClientResolver,
            Self::NotificationResolver => DeclarationWay::ServerNotificationResolver,
        }
    }

    // ! the words every side refuses it with on the other side's router, its maker named in this
    // side's case
    const fn refusal(self) -> &'static str {
        match self {
            Self::Request => "a server's router makes commands: get_command",
            Self::Notification => "only a client hears notifications; a server notifies them",
            Self::Command => "a client's router makes requests: get_request",
            Self::RequestResolver => "a client's router answers commands: get_command_resolver",
            Self::CommandResolver => "a server's router answers requests: get_request_resolver",
            Self::NotificationResolver => "only a server notifies; a client hears notifications",
        }
    }
}

// ── Requesters ───────────────────────────────────────────────────────────────────────────────

struct RequestShared<Req: PayloadCodec, Res: PayloadCodec> {
    manager: Arc<Inner>,
    procedure: Procedure,
    dependencies: RequestDependencies<Req, Res>,
    series: Option<ProcedureSeries>,
    call_type: DebugType,
}

/// A requester of one procedure, on a client's router.
pub struct Request<Req: PayloadCodec, Res: PayloadCodec> {
    shared: Arc<RequestShared<Req, Res>>,
}

impl<Req: PayloadCodec, Res: PayloadCodec> Clone for Request<Req, Res> {
    fn clone(&self) -> Self {
        Self {
            shared: Arc::clone(&self.shared),
        }
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec> fmt::Debug for Request<Req, Res> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Request")
            .field("procedure", &self.shared.procedure)
            .finish_non_exhaustive()
    }
}

// ── A handle given before what it sends through is made ──────────────────────────────────────

/// What a handle given before its sender is made reads at each use: the handle made since, or none
/// yet. The service layer looks its own maps up behind it, so this module reads none of them.
pub(crate) trait Lookup<Given>: Send + Sync {
    /// The handle made since it was given, or none yet.
    fn current(&self) -> Option<Given>;
}

// what a handle sends through: its sender, made, or a lookup of the handle made since it was given,
// with its procedure, which it states before
enum Handle<Made, Given> {
    Made(Arc<Made>),
    Looked {
        procedure: Arc<Procedure>,
        lookup: Arc<dyn Lookup<Given>>,
    },
}

impl<Made, Given> Clone for Handle<Made, Given> {
    fn clone(&self) -> Self {
        match self {
            Self::Made(made) => Self::Made(Arc::clone(made)),
            Self::Looked { procedure, lookup } => Self::Looked {
                procedure: Arc::clone(procedure),
                lookup: Arc::clone(lookup),
            },
        }
    }
}

/// A requester of one command, on a server's router: [`CommandRequester::to`] names the connection
/// it goes to.
///
/// A connection's handle is a value, so one that may be missing does not compile, as
/// [`Notifier::to`]'s does not:
///
/// ```compile_fail,E0308
/// # use bead::{CommandRequester, ConnectionHandle, TextCodec};
/// # fn asked(clock: &CommandRequester<TextCodec, TextCodec>, found: Option<&ConnectionHandle>) {
/// let _ = clock.to(found);
/// # }
/// ```
///
/// The handle found does:
///
/// ```
/// # use bead::{CommandRequester, ConnectionHandle, TextCodec};
/// # fn asked(clock: &CommandRequester<TextCodec, TextCodec>, found: Option<&ConnectionHandle>) {
/// let _ = found.map(|handle| clock.to(handle));
/// # }
/// ```
pub struct CommandRequester<Req: PayloadCodec, Res: PayloadCodec> {
    made: Handle<RequestShared<Req, Res>, Self>,
}

impl<Req: PayloadCodec, Res: PayloadCodec> Clone for CommandRequester<Req, Res> {
    fn clone(&self) -> Self {
        Self {
            made: self.made.clone(),
        }
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec> fmt::Debug for CommandRequester<Req, Res> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CommandRequester")
            .field("procedure", self.procedure_of())
            .finish_non_exhaustive()
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec> CommandRequester<Req, Res> {
    /// The command, to the connection `connection_handle` names.
    #[must_use]
    pub fn to(&self, connection_handle: &ConnectionHandle) -> Command<Req, Res> {
        Command {
            requester: self.clone(),
            connection_handle: Arc::clone(connection_handle),
        }
    }

    // the requester of `procedure` given before it is made: each call looks it up, and one made
    // before it is refused
    pub(crate) fn looked(procedure: Procedure, lookup: Arc<dyn Lookup<Self>>) -> Self {
        Self {
            made: Handle::Looked {
                procedure: Arc::new(procedure),
                lookup,
            },
        }
    }

    fn procedure_of(&self) -> &Procedure {
        match &self.made {
            Handle::Made(shared) => &shared.procedure,
            Handle::Looked { procedure, .. } => procedure,
        }
    }
}

/// A command to one connection, as [`CommandRequester::to`] gives it.
///
/// It holds the connection's handle, never the connection: once that connection closed, its call
/// fails.
pub struct Command<Req: PayloadCodec, Res: PayloadCodec> {
    requester: CommandRequester<Req, Res>,
    connection_handle: ConnectionHandle,
}

impl<Req: PayloadCodec, Res: PayloadCodec> Clone for Command<Req, Res> {
    fn clone(&self) -> Self {
        Self {
            requester: self.requester.clone(),
            connection_handle: Arc::clone(&self.connection_handle),
        }
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec> fmt::Debug for Command<Req, Res> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Command")
            .field("procedure", self.requester.procedure_of())
            .field("connection_handle", &self.connection_handle)
            .finish_non_exhaustive()
    }
}

/// A call's outcome, to wait for: the call went when it was made.
#[must_use = "the call is sent already; its future only waits for its answer"]
pub struct ServiceCall<T> {
    outcome: oneshot::Receiver<Result<(u32, T), CallError>>,
}

impl<T> fmt::Debug for ServiceCall<T> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ServiceCall")
            .finish_non_exhaustive()
    }
}

impl<T> ServiceCall<T> {
    // its outcome, with the call id its router drew
    pub(crate) async fn with_call_id(self) -> Result<(u32, T), CallError> {
        self.outcome.await.unwrap_or_else(|_dropped| {
            Err(CallError::Disconnected(
                crate::router::core::DISPOSED.to_owned(),
            ))
        })
    }

    fn failed(error: CallError) -> Self {
        let (reply, outcome) = oneshot::channel();

        drop(reply.send(Err(error)));

        Self { outcome }
    }
}

impl<T> Future for ServiceCall<T> {
    type Output = Result<T, CallError>;

    fn poll(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Self::Output> {
        Pin::new(&mut self.outcome).poll(context).map(|outcome| {
            outcome
                .unwrap_or_else(|_dropped| {
                    Err(CallError::Disconnected(
                        crate::router::core::DISPOSED.to_owned(),
                    ))
                })
                .map(|(_, value)| value)
        })
    }
}

impl<Req, Res> Request<Req, Res>
where
    Req: PayloadCodec,
    Res: PayloadCodec,
    Req::Value: Clone + fmt::Debug + Sync,
    Res::Value: Clone + fmt::Debug + Sync,
{
    /// Its procedure.
    #[must_use]
    pub fn procedure(&self) -> &Procedure {
        &self.shared.procedure
    }

    /// Calls its procedure with `payload`, sent as it is made.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a timeout spec 1.4 does not hold, or a call its router refuses as
    /// it is made.
    pub fn call(
        &self,
        payload: Req::Value,
        options: &RequestOptions,
    ) -> Result<ServiceCall<Res::Value>, ProgrammerError> {
        // * a request names no connection, so it has none to close
        let mut resolved = self.shared.resolved_of(options.timeout)?;

        resolved.destination_id = options.destination_id;
        resolved.credential.clone_from(&options.credential);
        resolved.signal.clone_from(&options.signal);

        self.shared.call_with(payload, (resolved, None))
    }

    // a notification's subscribing call: its client's default credential, or none in writing
    pub(crate) fn subscribe_with(
        &self,
        payload: Req::Value,
        (options, subscribes): (&RegistrationOptions, Subscribing),
    ) -> Result<ServiceCall<Res::Value>, ProgrammerError> {
        let mut resolved = self.shared.resolved_of(options.timeout)?;

        resolved.destination_id = options.destination_id;
        resolved.credential.clone_from(&options.credential);
        resolved.signal.clone_from(&options.signal);

        self.shared.call_with(payload, (resolved, Some(subscribes)))
    }
}

impl<Req, Res> CommandRequester<Req, Res>
where
    Req: PayloadCodec,
    Res: PayloadCodec,
    Req::Value: Clone + fmt::Debug + Sync,
    Res::Value: Clone + fmt::Debug + Sync,
{
    /// Its procedure.
    #[must_use]
    pub fn procedure(&self) -> &Procedure {
        self.procedure_of()
    }

    fn call_on(
        &self,
        payload: Req::Value,
        (connection_handle, options): (&ConnectionHandle, &CommandOptions),
    ) -> Result<ServiceCall<Res::Value>, ProgrammerError> {
        let shared = match &self.made {
            Handle::Made(shared) => shared,
            Handle::Looked { procedure, lookup } => {
                let made = lookup.current().ok_or_else(|| {
                    ProgrammerError::new(format!(
                        "{} is a command made as its service is offered, not before",
                        procedure.procedure_name
                    ))
                })?;

                return made.call_on(payload, (connection_handle, options));
            }
        };
        let manager = &shared.manager;
        let mut resolved = shared.resolved_of(options.timeout)?;

        resolved.destination_id = options.destination_id;
        resolved.connection_handle = Some(Arc::clone(connection_handle));
        resolved.credential.clone_from(&options.credential);
        resolved.signal.clone_from(&options.signal);
        resolved.close_on_timeout = options.close_on_timeout.or(manager.close_on_timeout);

        shared.call_with(payload, (resolved, None))
    }
}

impl<Req, Res> Command<Req, Res>
where
    Req: PayloadCodec,
    Res: PayloadCodec,
    Req::Value: Clone + fmt::Debug + Sync,
    Res::Value: Clone + fmt::Debug + Sync,
{
    /// Calls its procedure with `payload` on its connection, sent as it is made.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a call made before its service is offered, a timeout spec 1.4
    /// does not hold, or a call its router refuses as it is made.
    pub fn call(
        &self,
        payload: Req::Value,
        options: &CommandOptions,
    ) -> Result<ServiceCall<Res::Value>, ProgrammerError> {
        self.requester
            .call_on(payload, (&self.connection_handle, options))
    }
}

impl<Req, Res> RequestShared<Req, Res>
where
    Req: PayloadCodec,
    Res: PayloadCodec,
    Req::Value: Clone + fmt::Debug + Sync,
    Res::Value: Clone + fmt::Debug + Sync,
{
    // a call's options of its timeout, or its manager's, held (spec 1.4)
    fn resolved_of(
        &self,
        timeout: Option<Duration>,
    ) -> Result<ResolvedRequestOptions, ProgrammerError> {
        Ok(ResolvedRequestOptions::new(hold(
            "a call's timeout",
            timeout.unwrap_or(self.manager.timeout),
        )?))
    }

    // a call of its options resolved, subscribing the notification `subscribes` names when it does
    #[expect(
        clippy::too_many_lines,
        reason = "a call made, then its steps told in their order, as the other sides tell them"
    )]
    fn call_with(
        self: &Arc<Self>,
        payload: Req::Value,
        (resolved, subscribing): (ResolvedRequestOptions, Option<Subscribing>),
    ) -> Result<ServiceCall<Res::Value>, ProgrammerError> {
        let shared = self;
        let manager = &shared.manager;
        let procedure = &shared.procedure;
        let (subscribes, written) = subscribing
            .map(|subscribing| (subscribing.notification, subscribing.written))
            .unzip();

        // * judged before it is written: PAYLOAD_INVALID, its detail under this side's bound; a rule
        // that fails to judge, or panics, fails the call before anything goes, as a value that
        // does not write
        let refusal = match refusal_of(shared, (&payload, resolved.destination_id)) {
            Ok(refusal) => refusal,
            Err(failed) => return Ok(ServiceCall::failed(CallError::Other(failed))),
        };
        let encoded = match &refusal {
            Some(_) => Bytes::new(),
            None => {
                match written.unwrap_or_else(|| encoded(&shared.dependencies.request, &payload)) {
                    Ok(encoded) => encoded,
                    // a value that does not write fails before anything goes: nothing requested,
                    // traced or deprecated
                    Err(refused) => {
                        return Ok(ServiceCall::failed(CallError::Other(Arc::new(refused))));
                    }
                }
            }
        };
        // * the one check a call makes while nobody listens: no clock is read, no step is built
        let traced = manager.is_debugging().then(|| Step {
            call_id: None,
            connection_handle: resolved.connection_handle.clone(),
            direction: DebugDirection::Tx,
            error: None,
            is_answered: false,
            options: Some(resolved.clone()),
            rx: None,
            started: manager.started_now(),
            tx: Some(traced(payload.clone())),
            call_type: shared.call_type,
        });

        let (on_call_id, call_id) = oneshot::channel::<u32>();
        let close_on_timeout = resolved.close_on_timeout.unwrap_or(false);
        let destination_id = resolved.destination_id;
        let requested = manager.port.request(encoded, {
            let mut request = RouterRequest::new(procedure.clone(), &resolved);

            request.series.clone_from(&shared.series);
            request.refusal = refusal;
            request.on_call_id = Some(Box::new(move |call_id: u32| {
                on_call_id.send(call_id).ok();
            }));
            request.subscribes = subscribes;
            request
        });

        // ! once handed over, whatever became of it: a listener's call goes behind this one, its
        // dispose lets it go (spec 9.1), and a call refused as it is made is told all the same
        if procedure.deprecation.is_some() {
            manager.deprecated(procedure);
        }

        let requested = requested?;
        let (reply, outcome) = oneshot::channel();
        let shared = Arc::clone(self);
        let connection_handle = resolved.connection_handle;

        manager.port.cover(Box::pin(async move {
            let manager = &shared.manager;
            let procedure = &shared.procedure;
            // the call's id, once its router drew it; none for a call refused first, or made over a
            // router that draws none
            let call_id = match traced {
                Some(_) => call_id.await.ok(),
                None => None,
            };

            if let Some(step) = &traced {
                manager.trace(
                    procedure,
                    Step {
                        call_id,
                        ..step.clone()
                    },
                );
            }

            let outcome = match requested.await {
                Err(reason) => {
                    // a connection that let it go unanswered is closed, when the call or the
                    // manager says so
                    if matches!(reason, CallError::TimedOut(_))
                        && close_on_timeout
                        && let Some(handle) = &connection_handle
                        && let Some(close) = &manager.close_connection
                    {
                        close(handle);
                    }

                    Err(reason)
                }
                // * a codec's panic fails the call as its refusal does (spec 17.2, item 2)
                Ok(result) => decoded(&shared.dependencies.result, &result.payload)
                    .unwrap_or_else(|panicked| Err(refusal_saying(&panicked)))
                    // an answer that does not decode fails here, with the result's header
                    .map_err(|refused| {
                        let failure = Failure::protocol(
                            ProtocolCode::PAYLOAD_UNDECODABLE,
                            manager.port.side(),
                        )
                        // ! a detail of the side's own words: its codec's reason, in spec 17.2's
                        // words; the rest in its cause
                        .saying(refused.reason().to_owned())
                        .about(&EnvelopeHeader::Result(result.header.clone()))
                        .of_call(Some(procedure.address()), destination_id)
                        .caused_by(Arc::new(refused));

                        CallError::Failure(failure)
                    })
                    .map(|value| (result.header.call_id, value)),
            };

            if let Some(step) = &traced {
                let (error, rx): (Option<TracedError>, Option<Traced>) = match &outcome {
                    Ok((_, value)) => (None, Some(Arc::new(value.clone()))),
                    Err(reason) => (Some(Arc::new(reason.clone())), traced_failure_of(reason)),
                };

                manager.trace(
                    procedure,
                    Step {
                        call_id,
                        direction: DebugDirection::Rx,
                        error,
                        is_answered: true,
                        rx,
                        ..step.clone()
                    },
                );
            }

            drop(reply.send(outcome));
        }));

        Ok(ServiceCall { outcome })
    }
}

// the refusal its rules judge `payload` with, if any; or, apart, the error of a rule that fails to
// judge, or its panic, named as a rule's
fn refusal_of<Req: PayloadCodec, Res: PayloadCodec>(
    shared: &RequestShared<Req, Res>,
    (payload, destination_id): (&Req::Value, Option<u32>),
) -> Result<Option<CallError>, TracedError> {
    let Some(validate) = shared.dependencies.validate.as_ref() else {
        return Ok(None);
    };
    let limits = shared.manager.port.limits();
    let maximum_bytes = detail_bound_of(
        usize::try_from(limits.maximum_detail_bytes).unwrap_or(usize::MAX),
        usize::try_from(limits.maximum_envelope_bytes).unwrap_or(usize::MAX),
    );
    let options = ValidateOptions {
        fail_fast: Some(shared.dependencies.fail_fast),
        maximum_bytes: Some(maximum_bytes),
    };
    let judged = judged_by(validate, (payload, &options))?;

    Ok(is_refused(&judged).then(|| {
        CallError::Failure(
            Failure::protocol(ProtocolCode::PAYLOAD_INVALID, shared.manager.port.side())
                .saying(violations_detail_of(&judged, maximum_bytes))
                .of_call(Some(shared.procedure.address()), destination_id),
        )
    }))
}

// what `validate` judges `value` with, within a guard: or the error of a rule that fails to judge,
// in its own words, or its panic, its throw named as a rule's (spec 18.2, decision 0044)
fn judged_by<T>(
    validate: &Validate<T>,
    (value, options): (&T, &ValidateOptions),
) -> Result<Judged, TracedError> {
    caught(("a rule", || validate(value, options)))
        .map_err(|panicked| -> TracedError { Arc::new(panicked) })
        .and_then(|judging| judging.map_err(TracedError::from))
}

// ── Resolvers ────────────────────────────────────────────────────────────────────────────────

/// What a resolver reads and writes by, admits by, and judges a request by.
pub struct RequestResolverDependencies<Req: PayloadCodec, Res: PayloadCodec> {
    /// The request's codec.
    pub request: Req,
    /// The result's codec.
    pub result: Res,
    /// Whether a request may reach the callback, on its header and its call's session.
    pub before_request: Option<BeforeRequest>,
    /// The rules a request is judged by before the callback.
    pub validate: Option<Validate<Req::Value>>,
    /// Whether its rules stop at the first violation.
    pub fail_fast: bool,
}

impl<Req: PayloadCodec, Res: PayloadCodec> fmt::Debug for RequestResolverDependencies<Req, Res> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RequestResolverDependencies")
            .field("request", &self.request)
            .field("result", &self.result)
            .finish_non_exhaustive()
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec> RequestResolverDependencies<Req, Res> {
    /// A resolver's codecs, admitting every request, judged by no rule.
    #[must_use]
    pub fn new(request: Req, result: Res) -> Self {
        Self {
            request,
            result,
            before_request: None,
            validate: None,
            fail_fast: false,
        }
    }
}

/// What a resolver that notifies reads and writes by, admits by, and judges a request by: a
/// request resolver's dependencies, and its notification's codec.
pub struct NotificationResolverDependencies<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec>
{
    /// The request's codec.
    pub request: Req,
    /// The result's codec.
    pub result: Res,
    /// The notification's codec.
    pub notification: Not,
    /// Whether a request may reach the callback, on its header and its call's session.
    pub before_request: Option<BeforeRequest>,
    /// The rules a request is judged by before the callback.
    pub validate: Option<Validate<Req::Value>>,
    /// Whether its rules stop at the first violation.
    pub fail_fast: bool,
}

impl<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> fmt::Debug
    for NotificationResolverDependencies<Req, Res, Not>
{
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NotificationResolverDependencies")
            .field("request", &self.request)
            .field("result", &self.result)
            .field("notification", &self.notification)
            .finish_non_exhaustive()
    }
}

impl<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec>
    NotificationResolverDependencies<Req, Res, Not>
{
    /// A resolver's `dependencies`, and the codec of the notification it sends.
    #[must_use]
    pub fn new(dependencies: RequestResolverDependencies<Req, Res>, notification: Not) -> Self {
        let RequestResolverDependencies {
            request,
            result,
            before_request,
            validate,
            fail_fast,
        } = dependencies;

        Self {
            request,
            result,
            notification,
            before_request,
            validate,
            fail_fast,
        }
    }
}

/// A request as a resolver's callback is handed it: decoded, with its call's session.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct RequestProps<T> {
    /// The connection it came on.
    pub connection_handle: ConnectionHandle,
    /// Its header, its bearer credential said by its scheme alone.
    pub header: RequestHeader,
    /// Its payload, decoded.
    pub payload: T,
    /// Its call's shared session, the same allocation its admission receives.
    pub session: Option<Arc<CallSession>>,
    /// What tells its call ended before its answer.
    pub signal: Signal,
}

struct ResponseShared<Res: PayloadCodec> {
    manager: Arc<Inner>,
    procedure: Procedure,
    codec: Arc<Res>,
    answerer: Arc<dyn Answerer>,
    is_answered: AtomicBool,
    connection_handle: ConnectionHandle,
    call_id: u32,
    signal: Signal,
    // the step a traced request told as it came
    step: Option<Step>,
    // the failures it lists, beside those of admission
    listed: Option<Arc<[u16]>>,
}

/// What answers a request: its result, or a failure, once.
pub struct Response<Res: PayloadCodec> {
    shared: Arc<ResponseShared<Res>>,
}

impl<Res: PayloadCodec> Clone for Response<Res> {
    fn clone(&self) -> Self {
        Self {
            shared: Arc::clone(&self.shared),
        }
    }
}

impl<Res: PayloadCodec> fmt::Debug for Response<Res> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Response")
            .field("call_id", &self.shared.call_id)
            .finish_non_exhaustive()
    }
}

// a failure a resolver answers: one of its own, or a refusal of admission of its side's table
fn resolver_failure_of(
    failure: &Failure,
    side: RouterSide,
) -> Result<FailureRecord, ProgrammerError> {
    if failure.is_application()
        || (failure
            .is_protocol_code(&[ProtocolCode::SESSION_REQUIRED, ProtocolCode::ACCESS_DENIED])
            && failure.side().is_none_or(|of| of == side))
    {
        return Ok(failure.record());
    }

    Err(ProgrammerError::new(format!(
        "a resolver answers a failure of its own, from 1 to 65535, or a refusal of admission from the {}'s table, not {}",
        side.as_str(),
        failure.code()
    )))
}

impl<Res> Response<Res>
where
    Res: PayloadCodec,
    Res::Value: Clone + fmt::Debug + Sync,
{
    /// Answers its request with `value`.
    ///
    /// # Errors
    ///
    /// A [`ResolverError`] when its codec refuses the value or the answer cannot go out.
    pub fn answer(&self, value: Res::Value) -> BoxFuture<Result<(), ResolverError>> {
        let told = traced(value.clone());
        let encoded = encoded(&*self.shared.codec, &value)
            .map(RouterAnswer::Result)
            .map_err(ResolverError::other);

        self.respond((encoded, told))
    }

    /// Answers its request with `failure`: one of its own, or a refusal of admission.
    ///
    /// # Errors
    ///
    /// A [`ResolverError`] for a protocol failure outside admission, or an answer that cannot go out.
    pub fn fail(&self, failure: &Failure) -> BoxFuture<Result<(), ResolverError>> {
        let shared = &self.shared;

        // a failure it does not list is reported, and answered all the same
        if let Some(listed) = &shared.listed
            && failure.is_application()
            && !listed.contains(&failure.code().get())
        {
            shared.manager.port.report(
                &RouterError::Other(Arc::new(ProgrammerError::new(format!(
                    "{} answers failure {}, which it does not list",
                    shared.procedure.procedure_name,
                    failure.code()
                )))),
                Some(&shared.connection_handle),
            );
        }

        let told = traced(failure.record());
        let answer = resolver_failure_of(failure, shared.manager.port.side())
            .map(RouterAnswer::Failure)
            .map_err(ResolverError::other);

        self.respond((answer, told))
    }

    // what fails before the answer goes out leaves the request unanswered, to be answered as failed
    fn respond(
        &self,
        (answer, told): (Result<RouterAnswer, ResolverError>, Traced),
    ) -> BoxFuture<Result<(), ResolverError>> {
        let shared = Arc::clone(&self.shared);

        if shared.is_answered.load(Ordering::Acquire) {
            let answered = ResolverError::other(ProgrammerError::new(format!(
                "{} has answered this request already",
                shared.procedure.procedure_name
            )));

            return Box::pin(async move { Err(answered) });
        }

        let answer = match answer {
            Ok(answer) => answer,
            Err(refused) => return Box::pin(async move { Err(refused) }),
        };

        // ! answered once: of two answers made at once, the second is refused
        if shared
            .is_answered
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            let answered = ResolverError::other(ProgrammerError::new(format!(
                "{} has answered this request already",
                shared.procedure.procedure_name
            )));

            return Box::pin(async move { Err(answered) });
        }

        // * the answer goes as it is made, and its router settles it in a task of its own, which
        // tells its step: its future only waits, and one dropped answers all the same
        let responding = shared.answerer.respond(answer);
        let (reply, outcome) = oneshot::channel();
        let port = Arc::clone(&shared.manager.port);

        port.cover(Box::pin(async move {
            drop(reply.send(settled((shared, told), responding).await));
        }));

        Box::pin(async move {
            outcome.await.unwrap_or_else(|_gone| {
                Err(ResolverError::other(CallError::Disconnected(
                    crate::router::core::DISPOSED.to_owned(),
                )))
            })
        })
    }

    /// Subscribes its requester to its procedure, before it answers.
    ///
    /// # Errors
    ///
    /// A [`CallError`] when it answers first, its call opens no subscription, or the call or connection ends.
    pub fn register_notification(&self) -> BoxFuture<Result<u32, CallError>> {
        if self.shared.is_answered.load(Ordering::Acquire) {
            let error = ProgrammerError::new(format!(
                "{} subscribes before it answers",
                self.shared.procedure.procedure_name
            ));

            return Box::pin(async move { Err(CallError::Refused(error)) });
        }

        self.shared.answerer.subscribe()
    }
}

// an answer its router settles: its step told, and one its router could not send answered as failed
async fn settled<Res>(
    (shared, told): (Arc<ResponseShared<Res>>, Traced),
    responding: BoxFuture<Result<(), CallError>>,
) -> Result<(), ResolverError>
where
    Res: PayloadCodec,
    Res::Value: Clone + fmt::Debug + Sync,
{
    // a request its router answered in its place takes this answer nowhere, and settles
    let outcome = responding.await;

    // * its step told once, as its router settled it: with what its router refused it
    // with, or with the failure its router answered in its place, before or while it went;
    // a call no longer answered tells no failure (debugging 4.2), whether or not its future is
    // waited on
    if let Some(step) = shared.step.clone() {
        let error = match &outcome {
            Err(reason) => Some(reason.clone()),
            Ok(()) => shared.answerer.answered().await.map(|record| {
                CallError::Failure(
                    Failure::answered(&record, shared.manager.port.side()).about(
                        &EnvelopeHeader::Failure(FailureHeader {
                            call_id: shared.call_id,
                            credential: None,
                        }),
                    ),
                )
            }),
        }
        .filter(|_| !shared.signal.is_aborted());

        shared.manager.trace(
            &shared.procedure,
            Step {
                direction: DebugDirection::Tx,
                error: error.map(|error| -> TracedError { Arc::new(error) }),
                is_answered: true,
                tx: Some(told),
                ..step
            },
        );
    }

    if let Err(reason) = outcome {
        // an answer the router could not send is answered as failed; a call no longer
        // answered takes nothing
        let failed =
            Failure::protocol(ProtocolCode::PROCEDURE_FAILED, shared.manager.port.side()).record();

        drop(shared.answerer.respond(RouterAnswer::Failure(failed)).await);

        return Err(ResolverError::other(reason));
    }

    Ok(())
}

/// What a resolver's callback is: handed a request and what answers it.
pub type ResolverCallback<Req, Res> = Arc<
    dyn Fn(
            RequestProps<<Req as PayloadCodec>::Value>,
            Response<Res>,
        ) -> BoxFuture<Result<(), ResolverError>>
        + Send
        + Sync,
>;

/// A call a resolver answers.
#[non_exhaustive]
pub struct ResolverCall<Req: PayloadCodec, Res: PayloadCodec> {
    /// Its request.
    pub request: RequestProps<Req::Value>,
    /// What answers it.
    pub response: Response<Res>,
}

impl<Req: PayloadCodec, Res: PayloadCodec> fmt::Debug for ResolverCall<Req, Res> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // its request is left out: nothing asks a payload to be `Debug`
        formatter
            .debug_struct("ResolverCall")
            .field("response", &self.response)
            .finish_non_exhaustive()
    }
}

/// The callback that hands `answer` a clone of `given` at each call, then the call itself.
///
/// With it, a resolver is a function in a file of its own: `given` holds what the application gives
/// it and what its service sends.
///
/// ```
/// use std::sync::Arc;
///
/// use bead::{ResolverCall, ResolverCallback, ResolverError, TextCodec, resolver_of};
///
/// struct Dependencies {
///     greeting: String,
/// }
///
/// async fn answer(
///     given: Arc<Dependencies>,
///     call: ResolverCall<TextCodec, TextCodec>,
/// ) -> Result<(), ResolverError> {
///     let name = call.request.payload;
///
///     call.response.answer(format!("{}, {name}!", given.greeting)).await
/// }
///
/// let dependencies = Arc::new(Dependencies {
///     greeting: "Hello".to_owned(),
/// });
/// let say_hello: ResolverCallback<TextCodec, TextCodec> = resolver_of(&dependencies, answer);
/// # drop(say_hello);
/// ```
pub fn resolver_of<Given, Req, Res, F, Fut>(given: &Given, answer: F) -> ResolverCallback<Req, Res>
where
    Given: Clone + Send + Sync + 'static,
    Req: PayloadCodec,
    Res: PayloadCodec,
    F: Fn(Given, ResolverCall<Req, Res>) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<(), ResolverError>> + Send + 'static,
{
    let given = given.clone();

    Arc::new(move |request, response| {
        Box::pin(answer(given.clone(), ResolverCall { request, response }))
    })
}

/// A resolver of one procedure, its callback to come.
pub struct ResolverOf<Req: PayloadCodec, Res: PayloadCodec> {
    manager: ServiceManager,
    procedure: Procedure,
    dependencies: RequestResolverDependencies<Req, Res>,
    call_type: DebugType,
}

impl<Req: PayloadCodec, Res: PayloadCodec> fmt::Debug for ResolverOf<Req, Res> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ResolverOf")
            .field("procedure", &self.procedure)
            .finish_non_exhaustive()
    }
}

impl<Req, Res> ResolverOf<Req, Res>
where
    Req: PayloadCodec,
    Res: PayloadCodec,
    Req::Value: Clone + fmt::Debug + Sync,
    Res::Value: Clone + fmt::Debug + Sync,
{
    /// Registers it with `callback`.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] its router refuses it with: a second resolver of its procedure, say.
    pub fn on(self, callback: ResolverCallback<Req, Res>) -> Result<(), ProgrammerError> {
        self.register((callback, None), false)
    }

    pub(crate) fn register(
        self,
        given: (ResolverCallback<Req, Res>, Option<Arc<[u16]>>),
        notifies: bool,
    ) -> Result<(), ProgrammerError> {
        let manager = Arc::clone(&self.manager.inner);
        let (procedure, handler) = self.handler_of(given, notifies);

        manager.port.register_resolver(&procedure, handler)
    }

    // it with `callback`, to register with everything else its service's offer does
    pub(crate) fn registration(
        self,
        given: (ResolverCallback<Req, Res>, Option<Arc<[u16]>>),
        notifies: bool,
    ) -> Registration {
        let (procedure, handler) = self.handler_of(given, notifies);

        Registration::new(&procedure, handler)
    }

    fn handler_of(
        self,
        (callback, listed): (ResolverCallback<Req, Res>, Option<Arc<[u16]>>),
        notifies: bool,
    ) -> (Procedure, Handler) {
        let Self {
            manager,
            procedure,
            dependencies,
            call_type,
        } = self;
        let side = manager.inner.port.side();
        let admit = dependencies
            .before_request
            .as_ref()
            .map(|before_request| before_request.admission(side));
        let resolving = Arc::new(Resolving {
            manager: Arc::clone(&manager.inner),
            admit: admit.clone(),
            procedure: procedure.clone(),
            request: dependencies.request,
            result: Arc::new(dependencies.result),
            validate: dependencies.validate,
            fail_fast: dependencies.fail_fast,
            callback,
            call_type,
            listed,
        });
        let handler = Handler {
            resolve: Arc::new(move |props: RequestResolverProps| {
                let resolving = Arc::clone(&resolving);

                Box::pin(async move { resolving.resolve(props).await })
            }),
            admit,
            maximum_payload_bytes: procedure.maximum_payload_bytes,
            forwards_credentials: false,
            notifies,
        };

        (procedure, handler)
    }
}

struct Resolving<Req: PayloadCodec, Res: PayloadCodec> {
    manager: Arc<Inner>,
    admit: Option<AdmitFn>,
    procedure: Procedure,
    request: Req,
    result: Arc<Res>,
    validate: Option<Validate<Req::Value>>,
    fail_fast: bool,
    callback: ResolverCallback<Req, Res>,
    call_type: DebugType,
    listed: Option<Arc<[u16]>>,
}

impl<Req, Res> Resolving<Req, Res>
where
    Req: PayloadCodec,
    Res: PayloadCodec,
    Req::Value: Clone + fmt::Debug + Sync,
    Res::Value: Clone + fmt::Debug + Sync,
{
    fn failure(&self, code: ProtocolCode) -> FailureRecord {
        Failure::protocol(code, self.manager.port.side()).record()
    }

    #[expect(
        clippy::too_many_lines,
        reason = "a request decoded, judged, handed and answered, its steps told in their order"
    )]
    async fn resolve(&self, props: RequestResolverProps) -> Result<(), ResolverError> {
        let manager = &self.manager;
        // * the one check a request makes while nobody listens; traced, the call starts as it
        // arrives, its admission and its decoding counting in its duration
        let started = manager.is_debugging().then(|| manager.started_now());

        if !props.is_admitted
            && let Some(admit) = &self.admit
        {
            let request = AdmissionRequest {
                connection_handle: Arc::clone(&props.connection_handle),
                header: props.header.clone(),
                session: props.session.clone(),
                carried: props.carried.clone(),
            };
            match admit(&request) {
                Ok(None) => {}
                Ok(Some(refused)) => {
                    return props
                        .answerer
                        .respond(RouterAnswer::Failure(refused.failure.record()))
                        .await
                        .map_err(ResolverError::other);
                }
                Err(error) => {
                    drop(
                        props
                            .answerer
                            .respond(RouterAnswer::Failure(
                                self.failure(ProtocolCode::PROCEDURE_FAILED),
                            ))
                            .await,
                    );
                    return Err(error);
                }
            }
        }

        let RequestResolverProps {
            connection_handle,
            header,
            payload,
            session,
            signal,
            answerer,
            ..
        } = props;
        // a payload that does not decode never reaches the callback: its codec's refusal is the
        // payload's, answered with its reason as its detail; its panic is its side's own error,
        // answered as a resolver's that panics, and why goes on for the router to report (spec
        // 9.0, 17.2)
        let value = match decoded(&self.request, &payload) {
            Ok(Ok(value)) => value,
            Ok(Err(refused)) => {
                return answerer
                    .respond(RouterAnswer::Failure(
                        Failure::protocol(
                            ProtocolCode::PAYLOAD_UNDECODABLE,
                            self.manager.port.side(),
                        )
                        // ! a detail of the side's own words: its codec's reason, in spec 17.2's
                        // words; the rest of the refusal goes no further
                        .saying(refused.reason())
                        .record(),
                    ))
                    .await
                    .map_err(ResolverError::other);
            }
            Err(panicked) => {
                drop(
                    answerer
                        .respond(RouterAnswer::Failure(
                            self.failure(ProtocolCode::PROCEDURE_FAILED),
                        ))
                        .await,
                );

                return Err(ResolverError::other(panicked));
            }
        };
        let step = started.map(|started| Step {
            call_id: Some(header.call_id),
            connection_handle: Some(Arc::clone(&connection_handle)),
            direction: DebugDirection::Rx,
            error: None,
            is_answered: false,
            options: None,
            rx: Some(traced(value.clone())),
            started,
            tx: None,
            call_type: self.call_type,
        });

        if let Some(step) = &step {
            manager.trace(&self.procedure, step.clone());
        }

        // * a payload that reads is judged by its rules before the callback (spec 18.2)
        if let Some(validate) = &self.validate {
            let limits = manager.port.limits();
            let maximum_bytes = detail_bound_of(
                usize::try_from(limits.maximum_detail_bytes).unwrap_or(usize::MAX),
                usize::try_from(limits.maximum_envelope_bytes).unwrap_or(usize::MAX),
            );
            let options = ValidateOptions {
                fail_fast: Some(self.fail_fast),
                maximum_bytes: Some(maximum_bytes),
            };
            let judged = match judged_by(validate, (&value, &options)) {
                Ok(judged) => judged,
                // a rule that fails to judge is its side's own error, answered as a resolver's
                Err(error) => {
                    if let Some(step) = &step
                        && !signal.is_aborted()
                    {
                        manager.trace(
                            &self.procedure,
                            Step {
                                direction: DebugDirection::Tx,
                                error: Some(Arc::clone(&error)),
                                is_answered: true,
                                ..step.clone()
                            },
                        );
                    }

                    drop(
                        answerer
                            .respond(RouterAnswer::Failure(
                                self.failure(ProtocolCode::PROCEDURE_FAILED),
                            ))
                            .await,
                    );

                    return Err(ResolverError::other(error));
                }
            };

            if is_refused(&judged) {
                let failure = Failure::protocol(ProtocolCode::PAYLOAD_INVALID, manager.port.side())
                    .saying(violations_detail_of(&judged, maximum_bytes))
                    .record();

                if let Some(step) = &step {
                    manager.trace(
                        &self.procedure,
                        Step {
                            direction: DebugDirection::Tx,
                            is_answered: true,
                            tx: Some(Arc::new(failure.clone())),
                            ..step.clone()
                        },
                    );
                }

                return answerer
                    .respond(RouterAnswer::Failure(failure))
                    .await
                    .map_err(ResolverError::other);
            }
        }

        let response = Response {
            shared: Arc::new(ResponseShared {
                manager: Arc::clone(manager),
                procedure: self.procedure.clone(),
                codec: Arc::clone(&self.result),
                answerer: Arc::clone(&answerer),
                is_answered: AtomicBool::new(false),
                connection_handle: Arc::clone(&connection_handle),
                call_id: header.call_id,
                signal: signal.clone(),
                step: step.clone(),
                listed: self.listed.clone(),
            }),
        };
        let request = RequestProps {
            connection_handle,
            header,
            payload: value,
            session,
            signal: signal.clone(),
        };
        let outcome = (self.callback)(request, response.clone()).await;

        if let Err(reason) = outcome {
            // a resolver that failed before it answered still answers, told with why beside it; a
            // call no longer answered takes neither
            if !response.shared.is_answered.swap(true, Ordering::AcqRel) {
                if let Some(step) = &step
                    && !signal.is_aborted()
                {
                    manager.trace(
                        &self.procedure,
                        Step {
                            direction: DebugDirection::Tx,
                            error: Some(Arc::new(ResolverFailed(reason.to_string()))),
                            is_answered: true,
                            ..step.clone()
                        },
                    );
                }

                drop(
                    answerer
                        .respond(RouterAnswer::Failure(
                            self.failure(ProtocolCode::PROCEDURE_FAILED),
                        ))
                        .await,
                );
            }

            return Err(reason);
        }

        Ok(())
    }
}

/// Why a resolver's callback failed, as its trace tells it.
#[derive(Debug, Clone)]
struct ResolverFailed(String);

impl fmt::Display for ResolverFailed {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl Error for ResolverFailed {}

// ── Notifications, sent ──────────────────────────────────────────────────────────────────────

/// How a notification is sent.
#[derive(Clone, Default)]
#[non_exhaustive]
pub struct NotifyOptions {
    /// The subscriptions it goes to: each it keeps.
    pub filter: Option<SubscriberFilter>,
    /// What a paced subscription's queue keeps the last of.
    pub key: Option<NotificationKey>,
}

impl fmt::Debug for NotifyOptions {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NotifyOptions")
            .field("key", &self.key)
            .finish_non_exhaustive()
    }
}

impl NotifyOptions {
    /// Sets the subscriptions it goes to: each it keeps.
    #[must_use]
    pub fn filter(mut self, filter: SubscriberFilter) -> Self {
        self.filter = Some(filter);

        self
    }

    /// Sets what a paced subscription's queue keeps the last of.
    #[must_use]
    pub fn key(mut self, key: NotificationKey) -> Self {
        self.key = Some(key);

        self
    }
}

/// A resolver that notifies, its callback to come.
pub struct NotificationResolverOf<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> {
    resolver: ResolverOf<Req, Res>,
    router: RouterServer,
    notification: Not,
}

impl<Req: PayloadCodec, Res: PayloadCodec, Not: PayloadCodec> fmt::Debug
    for NotificationResolverOf<Req, Res, Not>
{
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NotificationResolverOf")
            .field("resolver", &self.resolver)
            .finish_non_exhaustive()
    }
}

impl<Req, Res, Not> NotificationResolverOf<Req, Res, Not>
where
    Req: PayloadCodec,
    Res: PayloadCodec,
    Not: PayloadCodec,
    Req::Value: Clone + fmt::Debug + Sync,
    Res::Value: Clone + fmt::Debug + Sync,
    Not::Value: Clone + fmt::Debug + Sync,
{
    /// Registers it with `callback`, and gives what notifies its subscriptions.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] its router refuses it with.
    pub fn on(
        self,
        callback: ResolverCallback<Req, Res>,
    ) -> Result<Notifier<Not>, ProgrammerError> {
        let Self {
            resolver,
            router,
            notification,
        } = self;
        let notifier = Notifier::made((&resolver, router), notification);

        resolver.register((callback, None), true)?;

        Ok(notifier)
    }

    // it with `callback`, to register with everything else its service's offer does, and its
    // notifier
    pub(crate) fn registration(
        self,
        given: (ResolverCallback<Req, Res>, Option<Arc<[u16]>>),
    ) -> (Registration, Notifier<Not>) {
        let Self {
            resolver,
            router,
            notification,
        } = self;
        let notifier = Notifier::made((&resolver, router), notification);

        (resolver.registration(given, true), notifier)
    }
}

struct NotifierShared<Not: PayloadCodec> {
    manager: Arc<Inner>,
    // the server's router its resolver was made on: only a server notifies
    router: RouterServer,
    procedure: Procedure,
    codec: Not,
}

/// What notifies the subscriptions of one procedure.
///
/// Every one, or those of the connections [`Notifier::to`], [`Notifier::to_each`] or
/// [`Notifier::to_others`] names. Each of the three gives another notifier, whose connections replace
/// those of the one it is called on.
pub struct Notifier<Not: PayloadCodec> {
    made: Handle<NotifierShared<Not>, Self>,
    recipients: Recipients,
}

impl<Not: PayloadCodec> Clone for Notifier<Not> {
    fn clone(&self) -> Self {
        Self {
            made: self.made.clone(),
            recipients: self.recipients.clone(),
        }
    }
}

impl<Not: PayloadCodec> fmt::Debug for Notifier<Not> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let procedure = match &self.made {
            Handle::Made(shared) => &shared.procedure,
            Handle::Looked { procedure, .. } => procedure,
        };

        formatter
            .debug_struct("Notifier")
            .field("procedure", procedure)
            .field("recipients", &self.recipients)
            .finish_non_exhaustive()
    }
}

impl<Not: PayloadCodec> Notifier<Not> {
    // the notifier of `resolver`'s procedure, on the server's router it is made on
    fn made<Req: PayloadCodec, Res: PayloadCodec>(
        (resolver, router): (&ResolverOf<Req, Res>, RouterServer),
        codec: Not,
    ) -> Self {
        Self {
            made: Handle::Made(Arc::new(NotifierShared {
                manager: Arc::clone(&resolver.manager.inner),
                router,
                procedure: resolver.procedure.clone(),
                codec,
            })),
            recipients: Recipients::Every,
        }
    }

    // the notifier of `procedure` given before it is made: each notification looks it up, and one
    // sent before it is made goes to nobody
    pub(crate) fn looked(procedure: Procedure, lookup: Arc<dyn Lookup<Self>>) -> Self {
        Self {
            made: Handle::Looked {
                procedure: Arc::new(procedure),
                lookup,
            },
            recipients: Recipients::Every,
        }
    }

    /// What notifies every subscription of the connection `connection_handle` names.
    #[must_use]
    pub fn to(&self, connection_handle: &ConnectionHandle) -> Self {
        self.addressed(&Recipients::To(Arc::clone(connection_handle)))
    }

    /// What notifies the subscriptions of each connection of a list, once each, read as it is
    /// called.
    #[must_use]
    pub fn to_each<'handle, Handles>(&self, connection_handles: Handles) -> Self
    where
        Handles: IntoIterator<Item = &'handle ConnectionHandle>,
    {
        self.addressed(&Recipients::to_each(connection_handles))
    }

    /// What notifies the subscriptions of every connection but the one `connection_handle` names.
    #[must_use]
    pub fn to_others(&self, connection_handle: &ConnectionHandle) -> Self {
        self.addressed(&Recipients::ToOthers(Arc::clone(connection_handle)))
    }

    /// What notifies the subscriptions of the connections `recipients` names.
    #[must_use]
    pub fn addressed(&self, recipients: &Recipients) -> Self {
        Self {
            made: self.made.clone(),
            recipients: recipients.clone(),
        }
    }
}

impl<Not> Notifier<Not>
where
    Not: PayloadCodec,
    Not::Value: Clone + fmt::Debug + Sync,
{
    /// Sends `notification` to each subscription of its connections that `options` keeps, sent as it
    /// is called; to none while it was given before its service is offered and its resolver registered.
    pub fn notify(&self, notification: Not::Value, options: &NotifyOptions) -> BoxFuture<()> {
        let shared = match &self.made {
            Handle::Made(shared) => shared,
            // * nothing made holds no subscription to send to
            Handle::Looked { lookup, .. } => {
                return match lookup.current() {
                    Some(made) => made
                        .addressed(&self.recipients)
                        .notify(notification, options),
                    None => Box::pin(async {}),
                };
            }
        };
        let manager = &shared.manager;
        // * the one check a notification makes while nobody listens
        let step = manager.is_debugging().then(|| Step {
            call_id: None,
            connection_handle: None,
            direction: DebugDirection::Tx,
            error: None,
            is_answered: false,
            options: None,
            rx: None,
            started: manager.notified_now(),
            tx: Some(traced(notification.clone())),
            call_type: DebugType::Notification,
        });

        if let Some(step) = &step {
            manager.trace(&shared.procedure, step.clone());
        }

        // a value that does not write goes to the router in its payload's place, for it to count
        // failed at each subscription it was for and report (spec 17.2, item 6)
        let payload = encoded(&shared.codec, &notification)
            .map_err(|refused| RouterError::Other(Arc::new(refused)));
        let failure = payload.as_ref().err().cloned();
        let notified = shared.router.notify(payload, {
            let mut request = NotifyRequest::new(shared.procedure.address());

            request.recipients = self.recipients.clone();
            request.filter.clone_from(&options.filter);
            request.key.clone_from(&options.key);
            request
        });
        let shared = Arc::clone(shared);

        Box::pin(async move {
            let outcome = notified.await;
            let failure = failure.or_else(|| outcome.err());

            // what keeps it from going out is told at the start it was sent with
            if let (Some(failure), Some(step)) = (failure, step) {
                shared.manager.trace(
                    &shared.procedure,
                    Step {
                        error: Some(Arc::new(failure)),
                        ..step
                    },
                );
            }
        })
    }
}
