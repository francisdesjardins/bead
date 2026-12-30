//! What both sides of a router do alike (spec 9 to 12): write what goes out, take what comes in —
//! read, checked, traced, then dispatched by kind — pair each answer with its call, send a payload
//! too large for one envelope as a transfer and put together one that comes as a transfer, and hand
//! each request to the handler registered for it. What sets a side apart is its [`Side`]: its
//! failures, how it sends, the session its answers announce, the call ids it holds, what it does
//! with a notification, and what an answer does first.
//!
//! Every function here runs in a turn of the router's owner, on its state: what waits — a resolver,
//! a verifier, a transport's send, a timer — runs off it and posts its outcome as a job of its own.

use core::fmt;
use core::ops::RangeInclusive;
use core::time::Duration;
use std::collections::{BTreeMap, BTreeSet};
use std::error::Error;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use crate::credentials::session_token::SessionToken;
use crate::debug::DebugDirection;
use crate::debug::metrics::{
    CallEnding, DeclaredSeries, Declaring, ProcedureSeries, ResolverSeries, RouterMetrics,
};
use crate::envelope::constants::{
    CredentialScheme, EnvelopeKind, EnvelopeLayout, FailureScope, ProtocolCode, RouterSide,
};
use crate::envelope::{
    CancelHeader, Credential, CreditHeader, Envelope, EnvelopeHeader, FailureHeader, FailureRecord,
    NotificationHeader, Prefix, ReadEnvelopeOptions, RequestHeader, ResultHeader, read_envelope,
    read_prefix, write_envelope,
};
use crate::failures::errors::{CallError, CapacityError, ProgrammerError, ResolverError};
use crate::failures::failure::{Failure, ProcedureAddress, byte_count_of};
use crate::failures::violations::detail_bound_of;
use crate::router::parts::{
    Admitted, Announcements, Answering, AnsweringCalls, OpeningOf, PendingCalls, Placed, Placement,
    ReceivingTransfers, RequestReceiving, ResolverRun, SendingFor, SendingTransfers,
    budget_wait_of, cancel_timer,
};
use crate::router::transfer::{Chunk, ChunkOutcome};
use crate::router::types::{
    AccessRefusal, AccessRefusalStage, BoxFuture, CallAddress, CallSession, ConnectionHandle,
    Gauges, PresentedSession, RouterActivity, RouterAnswer, RouterError, RouterLimits, Signal,
    SignalReason, TransportMessage,
};
use crate::runtime::clock::{SharedClock, Timer};
use crate::runtime::lock::locked;
use crate::runtime::owner::{Deferral, Job, Owned, WeakOwner};
use crate::transport::{Panicked, Sent, caught, caught_future, panicked_of};

/// What a router's handlers are told the router was disposed with.
pub(crate) const DISPOSED: &str = "the router was disposed";

/// What a router's send meets once nothing holds its transport any more: its owner is ending.
#[derive(Debug, Clone, Copy)]
pub(crate) struct TransportGone;

impl fmt::Display for TransportGone {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("the router's transport is gone")
    }
}

impl Error for TransportGone {}

/// The error a send meets once nothing holds its router's transport.
pub(crate) fn transport_gone() -> RouterError {
    RouterError::Other(Arc::new(TransportGone))
}

// SESSION_REQUIRED's details at a credential's resolution: one came and did not hold, or none came
const CREDENTIAL_NOT_HELD: &str = "the credential does not hold";
const NO_CREDENTIAL: &str = "no credential came";

// ── What a side gives its core ──────────────────────────────────────────────────────────────

/// What a request came with that a procedure is never handed (spec 13.1): its header as it came,
/// a `JWT`'s token in it, and what its transport carried beside it.
#[derive(Debug, Clone)]
pub(crate) struct Carried {
    pub(crate) header: RequestHeader,
    pub(crate) transport_credential: Option<String>,
}

/// A request as its admission sees it: where it came from, its header, the call's session.
#[derive(Clone)]
#[expect(
    clippy::partial_pub_fields,
    reason = "what its transport carried, a bearer's secret, stays the router's"
)]
#[non_exhaustive]
pub struct AdmissionRequest {
    pub(crate) caller_address: Option<crate::CallerAddress>,
    /// The connection it came from.
    pub connection_handle: ConnectionHandle,
    /// Its header, a `JWT`'s token left out.
    pub header: RequestHeader,
    /// The call's shared session; admission and the callback receive the same allocation.
    pub session: Option<Arc<CallSession>>,
    pub(crate) carried: Option<Carried>,
}

impl AdmissionRequest {
    /// The receiving listener's caller address when known. It is transport metadata.
    #[must_use]
    pub const fn caller_address(&self) -> Option<&crate::CallerAddress> {
        self.caller_address.as_ref()
    }
}

impl fmt::Debug for AdmissionRequest {
    // ! its public members alone: what its transport carried stays the router's, nor is it said
    // whether anything was
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AdmissionRequest")
            .field("connection_handle", &self.connection_handle)
            .field("header", &self.header)
            .field("session", &self.session)
            .finish_non_exhaustive()
    }
}

/// An admission's refusal: its failure, and what an access refused tells of it (spec 13.12).
///
/// The name of the admission Bead gives, or the name its procedure's contract gives a hook; neither
/// for one an application gives by hand.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct AdmissionRefusal {
    /// The failure answered.
    pub failure: Failure,
    /// The admission of Bead's that refused it.
    pub by: Option<String>,
    /// The hook that refused it, by the name its procedure's contract gives it.
    pub hook: Option<String>,
}

impl AdmissionRefusal {
    /// Refuses admission with `failure`, without naming an admission of Bead's.
    #[must_use]
    pub fn new(failure: Failure) -> Self {
        Self {
            failure,
            by: None,
            hook: None,
        }
    }
}

/// An admission: none admits; a refusal refuses; an error refuses as failed, reported.
pub type AdmitFn =
    Arc<dyn Fn(&AdmissionRequest) -> Result<Option<AdmissionRefusal>, ResolverError> + Send + Sync>;

/// What answers a request once its payload is whole: a resolver, or a destination's handler.
pub(crate) type ResolveFn =
    Arc<dyn Fn(RequestResolverProps) -> BoxFuture<Result<(), ResolverError>> + Send + Sync>;

/// A request's handler, as a router keeps it: what answers it, its admission, its payload's
/// limit, whether it forwards a credential unresolved, and whether it notifies.
#[derive(Clone)]
pub(crate) struct Handler {
    pub(crate) resolve: ResolveFn,
    pub(crate) admit: Option<AdmitFn>,
    pub(crate) maximum_payload_bytes: Option<u64>,
    pub(crate) forwards_credentials: bool,
    pub(crate) notifies: bool,
}

impl Handler {
    /// Asks its admission when a caller hands it a request the router has not admitted.
    pub(crate) fn self_admitting(mut self) -> Self {
        if let Some(admit) = self.admit.clone() {
            let resolve = self.resolve;
            self.resolve = Arc::new(move |props| {
                let admit = Arc::clone(&admit);
                let resolve = Arc::clone(&resolve);

                Box::pin(async move {
                    if !props.is_admitted {
                        let request = AdmissionRequest {
                            caller_address: props.caller_address.clone(),
                            connection_handle: Arc::clone(&props.connection_handle),
                            header: props.header.clone(),
                            session: props.session.clone(),
                            carried: props.carried.clone(),
                        };
                        if let Some(refused) = admit(&request)? {
                            return props
                                .answerer
                                .respond(RouterAnswer::Failure(refused.failure.record()))
                                .await
                                .map_err(ResolverError::other);
                        }
                    }

                    resolve(props).await
                })
            });
        }

        self
    }
}

impl fmt::Debug for Handler {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Handler")
            .field("maximum_payload_bytes", &self.maximum_payload_bytes)
            .field("forwards_credentials", &self.forwards_credentials)
            .field("notifies", &self.notifies)
            .finish_non_exhaustive()
    }
}

/// What a request's handler says of its answer: its payload's limit, and whether it notifies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Handled {
    pub(crate) maximum_payload_bytes: Option<u64>,
    pub(crate) notifies: bool,
}

impl From<&Handler> for Handled {
    fn from(handler: &Handler) -> Self {
        Self {
            maximum_payload_bytes: handler.maximum_payload_bytes,
            notifies: handler.notifies,
        }
    }
}

/// A request as a router dispatched it: what it is known by until nothing holds it.
#[derive(Debug)]
pub(crate) struct Dispatch {
    pub(crate) caller_address: Option<crate::CallerAddress>,
    pub(crate) id: u64,
    pub(crate) connection_handle: ConnectionHandle,
    /// Its header as a procedure is handed it: a `JWT`'s scheme alone.
    pub(crate) header: RequestHeader,
    // ! never the handler itself: the application may keep the answer it was handed, which holds
    // this record
    pub(crate) handler: Mutex<Option<Handled>>,
    pub(crate) session: Mutex<Option<Arc<CallSession>>>,
    /// What its call presented for the credential's session its side keeps, if any.
    pub(crate) presented: Mutex<Option<PresentedSession>>,
    pub(crate) answered: Mutex<Option<FailureRecord>>,
    pub(crate) origin: (Option<String>, Option<u16>),
    /// Where its resolver stands, which its call shares.
    pub(crate) run: ResolverRun,
    /// Whether this side answered its call `PROCEDURE_FAILED`, its own failure: what its resolver
    /// fails with is then reported, whatever tells it after (spec 9.0).
    pub(crate) is_failed_answered: AtomicBool,
}

pub(crate) mod sealed {
    /// The answerer's seal: only this crate supplies one.
    #[expect(
        unnameable_types,
        reason = "a sealed trait is public only as an unnameable supertrait"
    )]
    pub trait Answerer {}
}

/// What a request's handler answers its call by, from off the router's owner.
///
/// Implemented by Bead alone: an answer always goes through its owning router.
pub trait Answerer: sealed::Answerer + Send + Sync {
    /// Answers the call; settles once the answer went, or as it could not.
    ///
    /// # Errors
    ///
    /// A [`CallError`] when its answer is refused, its call is cancelled, its connection ends, or its transport fails.
    fn respond(&self, answer: RouterAnswer) -> BoxFuture<Result<(), CallError>>;

    /// The failure the router answered the call with in its handler's place, never one its handler
    /// answered.
    fn answered(&self) -> BoxFuture<Option<FailureRecord>>;

    /// Subscribes the call's connection to its procedure, on a server's router: the subscription's
    /// call id.
    ///
    /// # Errors
    ///
    /// A [`CallError`] when its request opens no subscription, or its call or connection ends.
    fn subscribe(&self) -> BoxFuture<Result<u32, CallError>>;
}

/// A request as a router hands it to its handler, its payload whole.
#[derive(Clone)]
#[expect(
    clippy::partial_pub_fields,
    reason = "what its transport carried, a bearer's secret, stays the router's"
)]
#[non_exhaustive]
pub struct RequestResolverProps {
    pub(crate) caller_address: Option<crate::CallerAddress>,
    /// Whether its router has admitted it; otherwise its handler asks its own admission.
    pub is_admitted: bool,
    /// The connection it came from.
    pub connection_handle: ConnectionHandle,
    /// Its header, a `JWT`'s token left out (spec 13.1).
    pub header: RequestHeader,
    /// Its payload, whole, still encoded.
    pub payload: Bytes,
    /// The call's shared session; admission and the callback receive the same allocation.
    pub session: Option<Arc<CallSession>>,
    /// Aborted when the call ends before its answer.
    pub signal: Signal,
    /// What answers the call.
    pub answerer: Arc<dyn Answerer>,
    pub(crate) carried: Option<Carried>,
}

impl RequestResolverProps {
    /// The receiving listener's caller address, as its admission read it.
    #[must_use]
    pub const fn caller_address(&self) -> Option<&crate::CallerAddress> {
        self.caller_address.as_ref()
    }
}

impl fmt::Debug for RequestResolverProps {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RequestResolverProps")
            .field("connection_handle", &self.connection_handle)
            .field("header", &self.header)
            .finish_non_exhaustive()
    }
}

/// What a credential resolved to: a call's session, a refusal and why in one word, or none.
#[derive(Debug, Clone)]
pub(crate) enum Resolved {
    Session(CallSession),
    /// A `JWT`'s whose `aud` does not name this side, which a relay verified for its destination: its
    /// call runs in it, and it moves nothing of a session this side keeps (spec 13.10).
    ForDestination(CallSession),
    /// The session its connection authenticated, as that authentication presented it.
    Authenticated(PresentedSession),
    Refused(String),
    None,
}

/// Why a credential's resolution failed: a bound of the side's own, or anything else.
#[derive(Debug, Clone)]
pub(crate) enum Unresolved {
    Capacity(CapacityError),
    Other(Arc<dyn Error + Send + Sync>),
}

/// A credential's resolution: now, in the turn the request came, or in a later one.
pub(crate) enum Resolution {
    Now(Result<Resolved, Unresolved>),
    Later(BoxFuture<Result<Resolved, Unresolved>>),
}

/// A request as a side resolves its credential: where it came from, and what it came with.
#[derive(Clone)]
pub(crate) struct SessionRequest {
    pub(crate) connection_handle: ConnectionHandle,
    pub(crate) carried: Carried,
}

impl fmt::Debug for SessionRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SessionRequest")
            .field("connection_handle", &self.connection_handle)
            .field("header", &self.carried.header)
            .finish_non_exhaustive()
    }
}

/// An answer about to be written, as its side is shown it before.
#[derive(Debug, Clone)]
pub(crate) struct BeforeAnswer {
    pub(crate) connection_handle: ConnectionHandle,
    pub(crate) header: RequestHeader,
    pub(crate) is_failure: bool,
    pub(crate) handler: Option<Handled>,
    pub(crate) presented: Option<PresentedSession>,
    /// Whether the call ran in its connection's session, ended since.
    pub(crate) is_past_session: bool,
}

/// What undoes what a side did before an answer that did not go out.
pub(crate) type Undo<S> = Box<dyn FnOnce(&mut S) + Send>;

/// What sets one side of a router apart, for its core: its port.
pub(crate) trait Side: Sized + Send + 'static {
    /// Reads an envelope with this side's codec, past its prefix.
    fn read_envelope(
        &mut self,
        data: &Bytes,
        options: &ReadEnvelopeOptions,
    ) -> Result<Option<Envelope>, Failure> {
        read_envelope(data, self.core().side, options)
    }

    /// Its core.
    fn core(&mut self) -> &mut Core<Self>;

    /// The credential schemes it takes besides `OPAQUE`, which it always does.
    fn credential_schemes(&self) -> Vec<CredentialScheme> {
        Vec::new()
    }

    /// A successful answer handed to its transport, of a call that ran in its connection's session,
    /// ended since: a server's router ends what it subscribed (spec 13.6).
    fn answered_past_session(&mut self, _dispatch: &Dispatch) {}

    /// What the router did: sent a request, or took the response to one.
    fn activity(&mut self, _activity: RouterActivity, _connection_handle: &ConnectionHandle) {}

    /// Whether it holds `call_id` beyond what the core waits on — a subscription, say.
    fn is_call_id_in_use(&self, _call_id: u32, _connection_handle: &ConnectionHandle) -> bool {
        false
    }

    /// The handler of a request that names `destination_id`: a relay's.
    fn handler_of_destination(&mut self, _destination_id: u32) -> Option<Arc<Handler>> {
        None
    }

    /// Whether a connection carries both ways, none where its transport panics as it is asked,
    /// reported: the call that asks is refused `PROCEDURE_FAILED` (spec 9.0).
    fn is_two_way(&self, _connection_handle: &ConnectionHandle) -> Option<bool> {
        Some(true)
    }

    /// Whether a connection's transport takes the procedure at `address` (spec 9.11), asked of a
    /// request that names no destination: every one, unless its transport names them. None where its
    /// transport panics as it is asked, as [`Side::is_two_way`] gives none.
    fn takes_procedure(
        &self,
        _connection_handle: &ConnectionHandle,
        _address: ProcedureAddress,
    ) -> Option<bool> {
        Some(true)
    }

    /// An answer about to be written, and what undoes what it did should it not go out.
    fn before_answer(&mut self, _answer: BeforeAnswer) -> Option<Undo<Self>> {
        None
    }

    /// A cancel from `connection_handle`, once the call it cancels is forgotten.
    fn on_cancel(&mut self, _call_id: u32, _connection_handle: &ConnectionHandle) {}

    /// Whether it takes notifications.
    fn takes_notifications(&self) -> bool {
        false
    }

    /// A notification from `connection_handle`.
    fn on_notification(
        &mut self,
        _header: NotificationHeader,
        (_connection_handle, _payload): (&ConnectionHandle, Bytes),
    ) {
    }

    /// Whether it sends notifications, which a credit may count.
    fn sends_notifications(&self) -> bool {
        false
    }

    /// A credit that counts notifications.
    fn on_subscription_credit(
        &mut self,
        _header: &CreditHeader,
        _connection_handle: &ConnectionHandle,
    ) {
    }

    /// Every result and failure received, before it is paired with its call.
    fn on_answer_received(
        &mut self,
        _header: &EnvelopeHeader,
        _connection_handle: &ConnectionHandle,
    ) {
    }

    /// A failure that answers no call waiting, which it takes or not.
    fn on_unpaired_failure(
        &mut self,
        (_header, _failure): (&FailureHeader, &FailureRecord),
        _connection_handle: &ConnectionHandle,
    ) -> bool {
        false
    }

    /// Whether anyone listens to the envelopes traced.
    fn is_tracing(&self) -> bool {
        false
    }

    /// Each envelope, out or in, its header redacted.
    fn trace(
        &mut self,
        _direction: DebugDirection,
        (_connection_handle, _header): (&ConnectionHandle, &EnvelopeHeader),
    ) {
    }

    /// What went wrong that no call waits on.
    fn report(&mut self, error: RouterError, connection_handle: &ConnectionHandle);

    /// What reports with no connection, off its owner too: its listeners, never its router.
    fn reporter(&self) -> Report {
        Box::new(|_error: &RouterError| {})
    }

    /// Closes `connection_handle` of its own accord, its peer refused past the resolvers that
    /// outlive its calls (spec 9.2, step 3): a server closes that connection, a client its own.
    fn close(&mut self, connection_handle: &ConnectionHandle);

    /// Its owner ends on a job that panicked (decision 0044): each call it waits on fails now, with
    /// that panic for its reason, and it is marked disposed; a side lets go of the rest of what it
    /// holds as its dispose does, and reports the panic.
    fn ended(&mut self, panicked: &Panicked) {
        end(self, panicked);
    }

    /// Hands an envelope's bytes over to the transport.
    fn transmit(
        &mut self,
        message: TransportMessage,
        connection_handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError>;

    /// Whether anyone listens for the calls it refuses as their credential resolves or as they are
    /// admitted.
    fn is_telling_refusals(&self) -> bool {
        false
    }

    /// Tells a call it refused (spec 13.12).
    fn tell_refusal(&mut self, _refusal: AccessRefusal) {}

    /// The call's session a request's credential resolves to.
    fn session_of(&mut self, _request: &SessionRequest, _signal: &Signal) -> Resolution {
        Resolution::Now(Ok(Resolved::None))
    }

    /// The session of `connection_handle`, which its next answer announces when it changed.
    fn session_token_of(
        &mut self,
        _connection_handle: &ConnectionHandle,
    ) -> Result<Option<SessionToken>, RouterError> {
        Ok(None)
    }

    /// The session a call runs in, `presented` what its credential resolved to, and what it presented
    /// for the credential's session its side keeps: one a connection keeps already takes the later of
    /// the two ends, and the data of one of them.
    fn resolved(
        &mut self,
        presented: PresentedSession,
        _connection_handle: &ConnectionHandle,
    ) -> (Arc<CallSession>, Option<PresentedSession>) {
        (presented.session, None)
    }

    /// A request to the protocol's own service, answered by the side itself.
    fn protocol_request(&mut self, _dispatch: Arc<Dispatch>, _payload: Bytes) {}

    /// Subscribes the connection a request came from to its procedure: a server's router does; a
    /// client's, which notifies nobody, cannot.
    fn subscribe(&mut self, _dispatch: &Arc<Dispatch>) -> Result<u32, CallError> {
        Err(CallError::Refused(ProgrammerError::new(
            "a client's router subscribes nothing: it notifies nobody",
        )))
    }
}

// ── The core ─────────────────────────────────────────────────────────────────────────────────

/// A resolver registered, and the series its calls count into.
#[derive(Debug, Clone)]
pub(crate) struct Registered {
    // none once its router was disposed, its address still taken
    pub(crate) handler: Option<Arc<Handler>>,
    pub(crate) series: Option<ResolverSeries>,
}

/// Whether a router's handle was disposed, which its handle and what its transport tells share: set
/// at once by its dispose, so an operation made after it fails unsent and what its transport tells
/// is dropped; what it holds is let go by the dispose's job, behind what came before it, which sets
/// its state's own mark first (spec 9.0, 9.1; decision 0045).
#[derive(Debug, Clone, Default)]
pub(crate) struct Disposal(Arc<Disposed>);

#[derive(Debug, Default)]
struct Disposed {
    is_set: AtomicBool,
    // how many signals it held, which tells one from another, never given again
    held: AtomicU64,
    // the signals of the calls under way, by connection, so a close reads its own calls alone; once
    // it is set, those alone that had ended by then
    signals: Mutex<BTreeMap<(ConnectionHandle, u64), CancellationToken>>,
    // what its transport panicked with as a dispose let go of it
    unlistened: OnceLock<Panicked>,
}

// every call of a connection, by its key
fn calls_on(connection_handle: &ConnectionHandle) -> RangeInclusive<(ConnectionHandle, u64)> {
    (Arc::clone(connection_handle), 0)..=(Arc::clone(connection_handle), u64::MAX)
}

impl Disposal {
    /// The signals of the calls to a connection that have ended by now: asked as its close is told, for
    /// the later turn that ends its calls, which would find a signal ended in between too.
    pub(crate) fn ended_on(&self, connection_handle: &ConnectionHandle) -> BTreeSet<u64> {
        locked(&self.0.signals)
            .range(calls_on(connection_handle))
            .filter(|(_, token)| token.is_cancelled())
            .map(|((_, id), _)| *id)
            .collect()
    }

    /// Marks it disposed.
    pub(crate) fn set(&self) {
        let mut signals = locked(&self.0.signals);

        self.0.is_set.store(true, Ordering::Release);
        // ! a signal that ends from now on ends no call: its call is the dispose's, though the
        // dispose's job settles it in a later turn (spec 9.1)
        signals.retain(|_, token| token.is_cancelled());
    }

    /// Whether it was disposed.
    pub(crate) fn is_set(&self) -> bool {
        self.0.is_set.load(Ordering::Acquire)
    }

    /// Keeps what its transport panicked with as a dispose let go of it, as it comes: carried to
    /// the end of the dispose's job, it would be lost should a clock panic further down.
    pub(crate) fn keep(&self, unlistened: Result<(), Panicked>) {
        if let Err(panicked) = unlistened {
            self.0.unlistened.set(panicked).ok();
        }
    }

    /// What each dispose gives: what [`Disposal::keep`] kept, if anything.
    pub(crate) fn outcome(&self) -> Result<(), RouterError> {
        self.0
            .unlistened
            .get()
            .map_or(Ok(()), |panicked| Err(panicked.clone().into()))
    }

    /// Holds the signal of a call to a connection, to tell one that ended before that connection's
    /// close, or the dispose, from one that ended after.
    pub(crate) fn watch(
        &self,
        (token, connection_handle): (&CancellationToken, &ConnectionHandle),
    ) -> CallSignal {
        let mut signals = locked(&self.0.signals);
        let id = self.0.held.fetch_add(1, Ordering::Relaxed);
        let key = (Arc::clone(connection_handle), id);

        if !self.is_set() {
            signals.insert(key.clone(), token.clone());
        }
        drop(signals);

        CallSignal {
            disposal: self.clone(),
            key,
            token: token.clone(),
        }
    }
}

/// A call's signal, beside its router's dispose: what comes first ends the call.
#[derive(Debug)]
pub(crate) struct CallSignal {
    disposal: Disposal,
    key: (ConnectionHandle, u64),
    token: CancellationToken,
}

impl CallSignal {
    /// Whether it ended, its router not disposed by then.
    pub(crate) fn has_cancelled(&self) -> bool {
        self.token.is_cancelled() && locked(&self.disposal.0.signals).contains_key(&self.key)
    }

    /// Whether it is among those [`Disposal::ended_on`] gave.
    pub(crate) fn is_among(&self, ended: &BTreeSet<u64>) -> bool {
        ended.contains(&self.key.1)
    }

    /// The signal itself.
    pub(crate) const fn token(&self) -> &CancellationToken {
        &self.token
    }
}

impl Drop for CallSignal {
    fn drop(&mut self) {
        locked(&self.disposal.0.signals).remove(&self.key);
    }
}

/// What both sides of a router hold alike, in their owner's state.
pub(crate) struct Core<S> {
    pub(crate) side: RouterSide,
    pub(crate) limits: RouterLimits,
    pub(crate) clock: SharedClock,
    #[cfg(test)]
    pub(crate) observed_reads: Option<Arc<Mutex<Vec<Gauges>>>>,
    pub(crate) owner: WeakOwner<S>,
    pub(crate) metrics: Option<RouterMetrics>,
    pub(crate) placement: Placement,
    pub(crate) receivings: ReceivingTransfers,
    pub(crate) sendings: SendingTransfers,
    pub(crate) answering: AnsweringCalls,
    pub(crate) pending: PendingCalls,
    // the calls that wait for their connection to authenticate, and the last authentication that
    // went, by its call and its id
    pub(crate) waiting: u64,
    pub(crate) authentication: Option<(CallAddress, u64)>,
    pub(crate) announcements: Announcements,
    pub(crate) resolvers: Resolvers,
    // the handle's mark, which a debug view reads
    pub(crate) disposal: Disposal,
    // the signals that had ended as the last close taken was told: its turn sets them first, and ends
    // its calls by them (spec 9.1)
    pub(crate) ended_first: BTreeSet<u64>,
    // ! the state's mark, set first by the dispose's job, or as its owner ends: what skips an
    // answer, gates a send and sends a cancel read it, never the handle's, so the skip and the gate
    // always agree (decision 0045)
    pub(crate) disposed: bool,
    // what it defers to a later turn: its owner's queue's tail, or held as its owner ends
    pub(crate) deferral: Deferral<S>,
    // the receiving transfers of requests, by their transfer's id: the request as it waits, and
    // its handler
    pub(crate) receiving_requests: BTreeMap<u64, (Arc<Dispatch>, Arc<Handler>)>,
    // the results sent as a transfer, by their id, while they are
    pub(crate) results: BTreeMap<u64, crate::router::answers::ResultSending<S>>,
    // what settles each result sent as a transfer: its answer, the sends not heard back from, and
    // whether its last chunk went
    pub(crate) settling: BTreeMap<u64, crate::router::answers::Settling<S>>,
    pub(crate) next_id: u64,
}

impl<S> fmt::Debug for Core<S> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Core")
            .field("side", &self.side)
            .field("is_disposed", &self.disposal.is_set())
            .finish_non_exhaustive()
    }
}

impl<S: Side> Core<S> {
    pub(crate) fn new(
        owner: WeakOwner<S>,
        (side, limits, clock, metrics): (
            RouterSide,
            RouterLimits,
            SharedClock,
            Option<RouterMetrics>,
        ),
    ) -> Self {
        let placement = Placement::new(side, limits);

        Self {
            side,
            limits,
            clock,
            #[cfg(test)]
            observed_reads: None,
            deferral: Deferral::of(owner.clone()),
            owner,
            metrics,
            placement,
            receivings: ReceivingTransfers::new(side, (limits, placement.payload_bytes_per_chunk)),
            sendings: SendingTransfers::default(),
            answering: AnsweringCalls {
                most: limits.maximum_answering_calls,
                ..AnsweringCalls::default()
            },
            pending: PendingCalls::new(side),
            waiting: 0,
            authentication: None,
            announcements: Announcements::default(),
            resolvers: Resolvers::default(),
            disposal: Disposal::default(),
            ended_first: BTreeSet::new(),
            disposed: false,
            receiving_requests: BTreeMap::new(),
            results: BTreeMap::new(),
            settling: BTreeMap::new(),
            next_id: 1,
        }
    }

    /// Whether its router was disposed, by the state's mark: once the dispose's job ran, or its
    /// owner ended.
    pub(crate) const fn is_disposed(&self) -> bool {
        self.disposed
    }

    /// Marks its router over, its owner ending on a turn that panicked: what it defers from now on
    /// is held for its owner to run next, its queue closed, and it is disposed.
    pub(crate) fn mark_ended(&mut self) {
        self.deferral.end();
        self.mark_disposed();
    }

    /// Marks its router disposed: its state's mark, and its handle's should a turn of its own end
    /// it; the first thing a dispose's job does.
    pub(crate) fn mark_disposed(&mut self) {
        self.disposed = true;
        self.disposal.set();
    }

    /// A number never given before, which tells one thing from another of the same place.
    pub(crate) fn draw_id(&mut self) -> u64 {
        let id = self.next_id;

        self.next_id = self.next_id.saturating_add(1);

        id
    }

    /// A failure of the protocol's, raised by this side.
    pub(crate) fn failure(&self, code: ProtocolCode) -> Failure {
        Failure::protocol(code, self.side)
    }

    /// Arms a timer that runs `job` on the owner after `due`; cancelled, its job does nothing,
    /// though it fired already.
    pub(crate) fn after<J: FnOnce(&mut S) + Send + 'static>(
        &self,
        due: Duration,
        job: J,
    ) -> Result<Arc<dyn Timer>, ProgrammerError> {
        self.owner.after((&self.clock, due), job)
    }

    /// Defers `job` to a later turn, at its owner's queue's tail, behind every job queued: never
    /// within this one (decision 0045).
    pub(crate) fn later<J: FnOnce(&mut S) + Send + 'static>(&self, job: J) {
        self.deferral.offer(Box::new(job));
    }

    /// The monotonic reading now.
    pub(crate) fn now(&self) -> Duration {
        #[cfg(test)]
        if let Some(reads) = &self.observed_reads {
            locked(reads).push(self.gauges().expect("each core part names its own counts"));
        }
        self.clock.monotonic()
    }

    /// Gauges of every part.
    pub(crate) fn gauges(&self) -> Result<Gauges, ProgrammerError> {
        Gauges::merge(vec![
            self.pending.gauges(),
            self.answering.gauges(),
            self.sendings.gauges(),
            self.receivings.gauges(),
            self.announcements.gauges(),
        ])
    }
}

// a duration in whole microseconds, its fraction dropped (spec/debugging.md 11.1)
pub(crate) fn microseconds_of(duration: Duration) -> u64 {
    u64::try_from(duration.as_micros()).unwrap_or(u64::MAX)
}

/// The error a failure reported stands for.
pub(crate) fn reported(failure: Failure) -> RouterError {
    RouterError::Failure(failure)
}

/// What a resolver's error is reported as: a call's failure, a failure, a router's error, as it is;
/// any other, as itself.
pub(crate) fn reported_error_of(error: Box<dyn Error + Send + Sync>) -> RouterError {
    let error = match error.downcast::<CallError>() {
        Ok(call) => return reported_call(*call),
        Err(error) => error,
    };
    let error = match error.downcast::<Failure>() {
        Ok(failure) => return reported(*failure),
        Err(error) => error,
    };

    match error.downcast::<RouterError>() {
        Ok(router) => *router,
        Err(error) => RouterError::Other(Arc::from(error)),
    }
}

/// What a call's failure is reported as.
pub(crate) fn reported_call(error: CallError) -> RouterError {
    match error {
        CallError::Failure(failure) => RouterError::Failure(failure),
        CallError::Other(error) => RouterError::Other(error),
        other @ (CallError::Cancelled(_)
        | CallError::Disconnected(_)
        | CallError::ReadyState(_)
        | CallError::TimedOut(_)
        | CallError::Refused(_)) => RouterError::Other(Arc::new(other)),
    }
}

// ── Writing ──────────────────────────────────────────────────────────────────────────────────

/// What a delivered envelope goes with: its transport's credential, what runs as its transport
/// has it, what hears whether it went, and the call it ends.
pub(crate) struct Deliver<S> {
    pub(crate) connection_handle: ConnectionHandle,
    pub(crate) credential: Option<String>,
    // whether its payload holds a credential, which its broker keeps no longer (spec 15.22)
    pub(crate) is_credential: bool,
    pub(crate) on_hand_off: Option<Job<S>>,
    pub(crate) then: Option<Then<S>>,
    // * held in place, never boxed, so a counted call allocates not a byte more than an uncounted
    // one (spec/debugging.md 3.3, 3.4)
    pub(crate) ends: Option<Ends>,
}

/// A counted call its envelope ends: as its ending once the envelope is handed off, as an error
/// should it not go.
pub(crate) struct Ends {
    pub(crate) series: ProcedureSeries,
    pub(crate) ending: CallEnding,
    pub(crate) started_at: Duration,
}

impl Ends {
    // counted at `now`, as its ending once its envelope `went`, as an error otherwise
    fn count(self, now: Duration, went: bool) {
        let ending = if went { self.ending } else { CallEnding::Error };

        self.series
            .end(ending, microseconds_of(now.saturating_sub(self.started_at)));
    }
}

/// What hears whether an envelope went.
pub(crate) type Then<S> = Box<dyn FnOnce(&mut S, Result<(), CallError>) + Send>;

impl<S> Deliver<S> {
    pub(crate) fn to(connection_handle: &ConnectionHandle) -> Self {
        Self {
            connection_handle: Arc::clone(connection_handle),
            credential: None,
            is_credential: false,
            on_hand_off: None,
            then: None,
            ends: None,
        }
    }
}

// the credential an answer announces, and what restores the announcement should it not go out
fn announce<S: Side>(
    state: &mut S,
    (envelope, handle): (Envelope, &ConnectionHandle),
) -> Result<(Envelope, Option<crate::router::parts::Announced>), RouterError> {
    if !matches!(envelope, Envelope::Result { .. } | Envelope::Failure { .. }) {
        return Ok((envelope, None));
    }

    let current = state.session_token_of(handle)?;
    let Some((credential, announced)) = state.core().announcements.announce((handle, current))
    else {
        return Ok((envelope, None));
    };

    let envelope = match envelope {
        Envelope::Result {
            mut header,
            payload,
        } => {
            header.credential = Some(credential);
            Envelope::Result { header, payload }
        }
        Envelope::Failure {
            mut header,
            failure,
        } => {
            header.credential = Some(credential);
            Envelope::Failure { header, failure }
        }
        other @ (Envelope::Request { .. }
        | Envelope::Notification { .. }
        | Envelope::Chunk { .. }
        | Envelope::Credit { .. }
        | Envelope::Cancel { .. }) => other,
    };

    Ok((envelope, Some(announced)))
}

/// Sends an envelope, within its limits, announced, traced and handed to the transport; `then`
/// hears, in a later turn, whether it went.
#[expect(
    clippy::too_many_lines,
    reason = "an envelope written, announced, traced and handed over, in the order spec 15.1 takes"
)]
pub(crate) fn deliver<S: Side>(state: &mut S, (envelope, options): (Envelope, Deliver<S>)) {
    let Deliver {
        connection_handle,
        credential,
        is_credential,
        on_hand_off,
        then,
        mut ends,
    } = options;
    // what did not go ends its call as an error, now; what hears it, in a later turn
    let settle = |state: &mut S,
                  outcome: Result<(), CallError>,
                  (then, ends): (Option<Then<S>>, Option<Ends>)| {
        if let Some(ends) = ends {
            ends.count(state.core().now(), false);
        }

        if let Some(then) = then {
            state.core().later(move |state| then(state, outcome));
        }
    };
    let core = state.core();

    // a disposed router is done with its transport: nothing more goes out on it
    if core.is_disposed() {
        return settle(
            state,
            Err(CallError::Disconnected(DISPOSED.to_owned())),
            (then, ends),
        );
    }

    let limits = core.limits;
    let payload_length = match &envelope {
        Envelope::Request { payload, .. }
        | Envelope::Result { payload, .. }
        | Envelope::Notification { payload, .. }
        | Envelope::Chunk { payload, .. } => Some(u64::try_from(payload.len()).unwrap_or(u64::MAX)),
        Envelope::Failure { .. } | Envelope::Credit { .. } | Envelope::Cancel { .. } => None,
    };

    // a failure, a credit and a cancel carry no payload of their own
    if let Some(length) = payload_length.filter(|&length| length > limits.maximum_payload_bytes) {
        let failure = core
            .placement
            .too_large_of(length, limits.maximum_payload_bytes)
            .about(&envelope.header());

        return settle(state, Err(CallError::Failure(failure)), (then, ends));
    }

    let (envelope, announced) = match announce(state, (envelope, &connection_handle)) {
        Ok(announced) => announced,
        Err(error) => return settle(state, Err(call_error_of(error)), (then, ends)),
    };
    let detail_bytes = detail_bound_of(
        usize::try_from(limits.maximum_detail_bytes).unwrap_or(usize::MAX),
        usize::try_from(limits.maximum_envelope_bytes).unwrap_or(usize::MAX),
    );
    let written = write_envelope(&envelope, detail_bytes)
        .map_err(CallError::Refused)
        .and_then(|bytes| {
            let length = u64::try_from(bytes.len()).unwrap_or(u64::MAX);

            // one past its limit, the peer would refuse: a notification too large for one envelope
            if length > limits.maximum_envelope_bytes {
                return Err(CallError::Failure(
                    Failure::protocol(ProtocolCode::PAYLOAD_TOO_LARGE, limits_side(state))
                        .saying(format!(
                            "an envelope is {} at most, not {length}",
                            byte_count_of(limits.maximum_envelope_bytes)
                        ))
                        .about(&envelope.header()),
                ));
            }

            Ok(bytes)
        });
    let bytes = match written {
        Ok(bytes) => bytes,
        Err(error) => {
            if let Some(announced) = announced {
                state.core().announcements.restore(announced);
            }

            return settle(state, Err(error), (then, ends));
        }
    };

    // * one check an envelope while nobody listens: no redacted header is built
    if state.is_tracing() {
        let header = envelope.header().redacted();

        state.trace(DebugDirection::Tx, (&connection_handle, &header));
    }

    let message = TransportMessage {
        data: bytes,
        credential,
        is_credential,
        ..TransportMessage::default()
    };

    match state.transmit(message, &connection_handle) {
        Err(error) => {
            if let Some(announced) = announced {
                state.core().announcements.restore(announced);
            }

            settle(state, Err(call_error_of(error)), (then, ends));
        }
        Ok(sent) => {
            if let Some(ends) = ends.take() {
                ends.count(state.core().now(), true);
            }

            if let Some(on_hand_off) = on_hand_off {
                on_hand_off(state);
            }

            match sent {
                Sent::Done => settle(state, Ok(()), (then, None)),
                Sent::Later(sending) => {
                    let owner = state.core().owner.clone();

                    state.core().owner.cover(async move {
                        // ! the transport's future: what it panics is its throw (spec 15.1)
                        let outcome = caught_future(("a transport", sending))
                            .await
                            .unwrap_or_else(|panicked| Err(panicked.into()));
                        owner.offer(Box::new(move |state: &mut S| {
                            if outcome.is_err()
                                && let Some(announced) = announced
                            {
                                state.core().announcements.restore(announced);
                            }

                            if let Some(then) = then {
                                then(state, outcome.map_err(call_error_of));
                            }
                        }));
                    });
                }
            }
        }
    }
}

fn limits_side<S: Side>(state: &mut S) -> RouterSide {
    state.core().side
}

/// The call error a router's error stands for.
pub(crate) fn call_error_of(error: RouterError) -> CallError {
    match error {
        RouterError::Failure(failure) => CallError::Failure(failure),
        RouterError::ReadyState(error) => CallError::ReadyState(error),
        RouterError::Disconnected(reason) => CallError::Disconnected(reason),
        RouterError::Other(error) => CallError::Other(error),
    }
}

/// Sends an envelope no call waits on: what keeps it from going out is reported.
pub(crate) fn send_reporting<S: Side>(
    state: &mut S,
    (envelope, handle): (Envelope, &ConnectionHandle),
) {
    deliver(state, (envelope, reporting(handle)));
}

// what an envelope no call waits on goes with: what keeps it from going out is reported
fn reporting<S: Side>(handle: &ConnectionHandle) -> Deliver<S> {
    let reported_on = Arc::clone(handle);
    let mut options = Deliver::to(handle);

    options.then = Some(Box::new(
        move |state: &mut S, outcome: Result<(), CallError>| {
            if let Err(error) = outcome {
                state.report(reported_call(error), &reported_on);
            }
        },
    ));
    options
}

// a failure the core raises itself, on what came in, for the side to hear
fn report_failure<S: Side>(
    state: &mut S,
    (failure, (handle, header)): (Failure, (&ConnectionHandle, &EnvelopeHeader)),
) {
    state.report(reported(failure.about(header)), handle);
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────────

/// Takes a message from `handle`: a text one, which is no envelope, reported `ENVELOPE_MALFORMED`
/// and handed nothing on, counted by its bytes as it was handed (spec 15.2); any other read.
pub(crate) fn receive<S: Side>(
    state: &mut S,
    (message, handle): (TransportMessage, &ConnectionHandle),
) {
    // ! handed ahead of a dispose whose own step came first: what that step cleared would be kept
    // for good
    if state.core().is_disposed() {
        return;
    }

    if message.is_text {
        let failure = state
            .core()
            .failure(ProtocolCode::ENVELOPE_MALFORMED)
            .saying("an envelope is binary, not a string");

        return state.report(reported(failure), handle);
    }

    receive_envelope(state, (message, handle));
}

/// Takes an envelope's bytes from `handle`: read, traced, then dispatched by kind.
fn receive_envelope<S: Side>(
    state: &mut S,
    (message, handle): (TransportMessage, &ConnectionHandle),
) {
    let core = state.core();
    let side = core.side;
    let limits = core.limits;
    let data = &message.data;
    let may_overtake = message.may_overtake;
    let prefix = match read_prefix(data, side) {
        Ok(prefix) => prefix,
        // what is not an envelope's prefix has no call to answer: it is reported
        Err(failure) => return state.report(reported(failure), handle),
    };
    let options = ReadEnvelopeOptions {
        chunk_bytes: usize::try_from(limits.chunk_bytes).ok(),
        maximum_detail_bytes: usize::try_from(limits.maximum_detail_bytes).ok(),
        maximum_envelope_bytes: usize::try_from(limits.maximum_envelope_bytes).ok(),
    };

    let envelope = match caught(("an envelope codec", || state.read_envelope(data, &options))) {
        Ok(Ok(Some(envelope))) => envelope,
        // an advisory kind is skipped
        Ok(Ok(None)) => return,
        Ok(Err(failure)) => return gate(state, ((failure, handle, prefix), false)),
        Err(panicked) => {
            let failure = state.core().failure(ProtocolCode::ENVELOPE_MALFORMED);
            state.report(
                reported(
                    failure
                        .clone()
                        // ! a detail of the side's own words: the report alone takes the panic; the peer gets the failure cloned before it
                        .saying(panicked.message())
                        .caused_by(Arc::new(panicked)),
                ),
                handle,
            );
            return gate(state, ((failure, handle, prefix), true));
        }
    };

    if state.is_tracing() {
        let header = envelope.header().redacted();

        state.trace(DebugDirection::Rx, (handle, &header));
    }

    match envelope {
        Envelope::Request { header, payload } => receive_request(
            state,
            (
                (header, payload),
                RequestSource {
                    handle,
                    transport_credential: message.credential,
                    origin: (message.address, message.port),
                    caller_address: message.caller_address,
                },
            ),
        ),
        Envelope::Result { header, payload } => {
            crate::router::requester::receive_answer(
                state,
                (Answer::Result(header, payload), handle, may_overtake),
            );
        }
        Envelope::Failure { header, failure } => {
            crate::router::requester::receive_answer(
                state,
                (Answer::Failure(header, failure), handle, may_overtake),
            );
        }
        Envelope::Notification { header, payload } => {
            receive_notification(state, (header, payload, handle));
        }
        Envelope::Chunk { header, payload } => {
            let chunk = Chunk {
                bytes: payload,
                is_last: header.is_last,
                offset: header.offset,
            };
            let call = CallAddress {
                connection_handle: Arc::clone(handle),
                call_id: header.call_id,
            };

            if RouterSide::of_call_id(header.call_id) == Some(side) {
                crate::router::requester::receive_result_chunk(state, (header, call, chunk));
            } else {
                receive_request_chunk(state, (header, call, chunk));
            }
        }
        // one for no transfer this side sends, or no subscription, may have crossed its end
        Envelope::Credit { header } => {
            if header.paced {
                if state.sends_notifications() {
                    state.on_subscription_credit(&header, handle);
                } else {
                    let failure = state
                        .core()
                        .failure(ProtocolCode::KIND_UNSUPPORTED)
                        .saying("this side sends no notification");

                    report_failure(state, (failure, (handle, &EnvelopeHeader::Credit(header))));
                }
            } else {
                credit_sending(state, (handle, header.call_id, header.credit_end));
            }
        }
        Envelope::Cancel { header } => receive_cancel(state, (header, handle)),
    }
}

/// An answer, a result or a failure, as it came.
#[derive(Debug, Clone)]
pub(crate) enum Answer {
    Result(ResultHeader, Bytes),
    Failure(FailureHeader, FailureRecord),
}

// whether a call id is the peer's to open on this connection, and free: a refusal on it is answered
fn is_answerable<S: Side>(state: &mut S, (call_id, handle): (u32, &ConnectionHandle)) -> bool {
    let core = state.core();
    let call = CallAddress {
        connection_handle: Arc::clone(handle),
        call_id,
    };
    let is_peers = RouterSide::of_call_id(call_id) == Some(core.side.peer());
    let is_open = core.answering.has(&call);

    is_peers && !is_open && !state.is_call_id_in_use(call_id, handle)
}

// what did not read: a request of the peer's on a free call id is answered; an answer or a chunk of
// this layout ends the call or the transfer it is for; anything else is reported, once
fn gate<S: Side>(
    state: &mut S,
    ((failure, handle, prefix), is_reported): ((Failure, &ConnectionHandle, Prefix), bool),
) {
    let Prefix {
        call_id,
        kind,
        layout,
    } = prefix;
    let is_first = layout == EnvelopeLayout::First.byte();

    if kind == EnvelopeKind::Request.byte() && is_answerable(state, (call_id, handle)) {
        return refuse_unread(state, (failure, call_id, handle));
    }

    if kind == EnvelopeKind::Chunk.byte() && is_first {
        return gate_chunk(state, ((failure, call_id, handle), is_reported));
    }

    if (kind == EnvelopeKind::Result.byte() || kind == EnvelopeKind::Failure.byte()) && is_first {
        return crate::router::requester::gate_malformed_answer(
            state,
            ((failure, call_id, handle), is_reported),
        );
    }

    if !is_reported {
        state.report(reported(failure), handle);
    }
}

// answers a request whose header does not read: a call of _OTHER's, counted, that starts and ends
// in one turn as its answer is handed off
fn refuse_unread<S: Side>(
    state: &mut S,
    (failure, call_id, handle): (Failure, u32, &ConnectionHandle),
) {
    let refusal = Envelope::Failure {
        header: FailureHeader {
            call_id,
            credential: None,
        },
        failure: failure.record(),
    };
    let series = state
        .core()
        .metrics
        .as_ref()
        .map(|metrics| metrics.other_server().clone());
    let mut options = reporting(handle);

    // * counted, it goes as an uncounted one does, its count held in place
    if let Some(series) = series {
        series.start();
        options.ends = Some(Ends {
            series,
            ending: CallEnding::of_failure(failure.code(), failure.scope()),
            started_at: state.core().now(),
        });
    }

    deliver(state, (refusal, options));
}

// a chunk that did not read ends the transfer it was for, as invalid — unless its payload came
// whole already; on a call id reserved or abandoned, it is late, and dropped in silence
fn gate_chunk<S: Side>(
    state: &mut S,
    ((failure, call_id, handle), is_reported): ((Failure, u32, &ConnectionHandle), bool),
) {
    let core = state.core();
    let call = CallAddress {
        connection_handle: Arc::clone(handle),
        call_id,
    };

    if RouterSide::of_call_id(call_id) == Some(core.side) {
        return crate::router::requester::gate_malformed_result_chunk(
            state,
            ((failure, call_id, handle), is_reported),
        );
    }

    let invalid = core
        .failure(ProtocolCode::CHUNK_INVALID)
        .saying(failure.detail().to_owned());
    let receiving = core.answering.receiving_of(&call).cloned();

    if let Some(RequestReceiving { transfer }) = receiving {
        let is_whole = core
            .receivings
            .get(transfer)
            .is_none_or(|receiving| receiving.incoming.is_whole());

        if !is_whole && let Some((dispatch, _)) = core.receiving_requests.get(&transfer).cloned() {
            return refuse(state, (invalid, &dispatch));
        }
    }

    if state.core().answering.abandoned_end_of(&call).is_some() {
        return;
    }

    if !is_reported {
        state.report(reported(failure), handle);
    }
}

// a cancel from the peer ends a call it opened: forgotten first, so an answer from what hears the
// signal finds no call to answer, then offered to the side, then the signal aborted
fn receive_cancel<S: Side>(state: &mut S, (header, handle): (CancelHeader, &ConnectionHandle)) {
    let core = state.core();
    let call_id = header.call_id;

    if RouterSide::of_call_id(call_id) == Some(core.side) {
        let failure = core
            .failure(ProtocolCode::ENVELOPE_MALFORMED)
            .saying(format!(
                "call {call_id} is this side's, which the peer cannot cancel"
            ));

        return report_failure(state, (failure, (handle, &EnvelopeHeader::Cancel(header))));
    }

    let call = CallAddress {
        connection_handle: Arc::clone(handle),
        call_id,
    };
    let taken = take_answering(state, &call);

    state.on_cancel(call_id, handle);

    if let Some(answering) = taken {
        answering.signal.abort(SignalReason::Cancelled);
    }

    crate::router::answers::cancel(state, &call);
}

fn receive_notification<S: Side>(
    state: &mut S,
    (header, payload, handle): (NotificationHeader, Bytes, &ConnectionHandle),
) {
    if !state.takes_notifications() {
        let failure = state
            .core()
            .failure(ProtocolCode::KIND_UNSUPPORTED)
            .saying("this side takes no notification");

        return report_failure(
            state,
            (failure, (handle, &EnvelopeHeader::Notification(header))),
        );
    }

    // one on a call id reserved was on its way, and is dropped in silence
    if state.core().pending.is_reserved(header.call_id, handle) {
        return;
    }

    state.on_notification(header, (handle, payload));
}

// a credit on a transfer this side sends: its end raised, then the chunks it lets go sent
fn credit_sending<S: Side>(
    state: &mut S,
    (handle, call_id, credit_end): (&ConnectionHandle, u32, u64),
) {
    let call = CallAddress {
        connection_handle: Arc::clone(handle),
        call_id,
    };
    let Some(purpose) = state.core().sendings.credit(&call, credit_end) else {
        return;
    };

    match purpose {
        SendingFor::Request(id) => crate::router::requester::request_progress(state, (&call, id)),
        SendingFor::Result(id) => result_progress(state, (&call, id)),
    }

    pump(state, (&call, purpose));
}

/// Sends the chunks the credit lets go on `call`'s transfer, one after the other, while it is open.
pub(crate) fn pump<S: Side>(state: &mut S, (call, purpose): (&CallAddress, SendingFor)) {
    if !state.core().sendings.begin_pump(call) {
        return;
    }

    while state.core().sendings.is_open(call, purpose) {
        let Some(chunk) = state.core().sendings.next_chunk(call) else {
            break;
        };

        match purpose {
            SendingFor::Request(id) => {
                crate::router::requester::send_request_chunk(state, (call, id, chunk));
            }
            SendingFor::Result(id) => send_result_chunk(state, (call, id, chunk)),
        }
    }

    state.core().sendings.end_pump(call);
}

// ── Answering ────────────────────────────────────────────────────────────────────────────────

// counts the call of a request ended, as `ending` says, while it is the one `dispatch` opened
fn end_answering<S: Side>(state: &mut S, (dispatch, ending): (&Dispatch, CallEnding)) {
    let call = CallAddress {
        connection_handle: Arc::clone(&dispatch.connection_handle),
        call_id: dispatch.header.call_id,
    };
    let core = state.core();

    if let Some(answering) = core.answering.answering_of_mut((&call, dispatch.id)) {
        answering.end(ending, || core.clock.monotonic());
    }
}

// keeps a call abandoned until its timer fires, the oldest of its connection's yielding. ! One whose
// timer the clock refuses is abandoned all the same, so what comes late on it is known for late
fn abandon<S: Side>(state: &mut S, (call, credit_end): (&CallAddress, u64)) {
    let core = state.core();
    let maximum = core.limits.maximum_transfers;
    let timeout = core.limits.transfer_inactivity_timeout;
    let mut oldest: Vec<(u64, u32)> = core
        .answering
        .abandoned
        .get(&call.connection_handle)
        .map_or_default(|calls| {
            calls
                .iter()
                .map(|(&call_id, abandoned)| (abandoned.id, call_id))
                .collect()
        });
    oldest.sort_unstable();
    let mut count = u64::try_from(oldest.len()).unwrap_or(u64::MAX);

    for (_, call_id) in oldest {
        if count < maximum {
            break;
        }

        core.answering.forget_abandoned(
            &CallAddress {
                connection_handle: Arc::clone(&call.connection_handle),
                call_id,
            },
            None,
        );
        count = count.saturating_sub(1);
    }

    let id = core.draw_id();
    let forgotten = call.clone();
    let timer = core.after(timeout, move |state: &mut S| {
        state
            .core()
            .answering
            .forget_abandoned(&forgotten, Some(id));
    });

    let timer = timer_of(state, (timer, &call.connection_handle));

    state
        .core()
        .answering
        .abandoned
        .entry(Arc::clone(&call.connection_handle))
        .or_default()
        .insert(
            call.call_id,
            crate::router::parts::Abandoned {
                credit_end,
                id,
                timer,
            },
        );
}

// takes a call out — only while `only` dispatched it, when given — what it received leaving with it,
// its call abandoned; a resolver whose turn has not come never runs, and one that runs on outlives
// its call, keeping its place, and its transfer's, until it settles (spec 9.2, steps 3 and 9)
fn forget_answering<S: Side>(
    state: &mut S,
    (call, only): (&CallAddress, Option<u64>),
) -> Option<Answering> {
    let answering = state.core().answering.forget(call, only)?;
    let outlives = answering.run.end();

    if outlives {
        state
            .core()
            .answering
            .outlive((&call.connection_handle, &answering));
    }

    if let Some(receiving) = &answering.receiving {
        // a transfer it still receives keeps its place, one that ended keeps none
        if outlives && state.core().receivings.get(receiving.transfer).is_some() {
            state
                .core()
                .receivings
                .outlive((&call.connection_handle, answering.dispatched));
        }

        let core = state.core();
        let credit_end = core
            .receivings
            .get(receiving.transfer)
            .map_or(0, |receiving| receiving.incoming.credit_end());

        abandon(state, (call, credit_end));

        let core = state.core();

        core.receiving_requests.remove(&receiving.transfer);

        let admitted = core.receivings.close(receiving.transfer);

        admit(state, admitted);
    }

    Some(answering)
}

/// Sets each transfer the budget admitted going, then sends its first credit: a request's, its
/// transfer's inactivity; a result's, its call's, set going again (spec 12.4, 12.8). One ended as
/// another was set going is skipped, and a disposed router sends nothing.
pub(crate) fn admit<S: Side>(state: &mut S, admitted: Vec<Admitted>) {
    for Admitted {
        id,
        call,
        credit_end,
    } in admitted
    {
        let core = state.core();
        let timeout = core.limits.transfer_inactivity_timeout;

        if core.is_disposed() || core.receivings.get(id).is_none() {
            continue;
        }

        if let Some((dispatch, _)) = core.receiving_requests.get(&id).cloned() {
            // nothing would bound it once admitted: it is refused in its place
            if !touch_request_transfer(state, (id, timeout)) {
                let failure = state.core().failure(ProtocolCode::PROCEDURE_FAILED);

                refuse(state, (failure, &dispatch));
            }
        } else if let Some(request) = core.pending.get(&call).filter(|request| {
            request
                .receiving
                .as_ref()
                .is_some_and(|receiving| receiving.transfer == id)
        }) {
            let request = request.id;

            crate::router::requester::request_progress(state, (&call, request));
        }

        let core = state.core();

        // ! setting its timer going may have ended it, or disposed the router: its credit goes
        // only while it is held
        if core.is_disposed() || core.receivings.get(id).is_none() {
            continue;
        }

        if let Some(credit_end) = credit_end {
            send_credit(state, (call, credit_end));
        }
    }
}

fn send_credit<S: Side>(state: &mut S, (call, credit_end): (CallAddress, u64)) {
    send_reporting(
        state,
        (
            Envelope::Credit {
                header: CreditHeader {
                    call_id: call.call_id,
                    credit_end,
                    paced: false,
                },
            },
            &call.connection_handle,
        ),
    );
}

/// Grants `transfer` the credit it is due, if any.
pub(crate) fn grant_credit<S: Side>(state: &mut S, transfer: u64) {
    if let Some(credit) = state.core().receivings.grant(transfer) {
        send_credit(state, credit);
    }
}

// takes a call out, cancelled, counted so
fn take_answering<S: Side>(state: &mut S, call: &CallAddress) -> Option<Answering> {
    let mut answering = forget_answering(state, (call, None))?;
    let core = state.core();

    answering.end(CallEnding::Cancelled, || core.clock.monotonic());

    Some(answering)
}

// closes the call `dispatch` opened, none that took its call id since: unanswered, counted an error
pub(crate) fn close_answering<S: Side>(state: &mut S, dispatch: &Dispatch) {
    let call = CallAddress {
        connection_handle: Arc::clone(&dispatch.connection_handle),
        call_id: dispatch.header.call_id,
    };

    if let Some(mut answering) = forget_answering(state, (&call, Some(dispatch.id))) {
        let core = state.core();

        answering.end(CallEnding::Error, || core.clock.monotonic());
    }
}

/// Whether the call `dispatch` opened is still to be answered.
pub(crate) fn is_answering<S: Side>(state: &mut S, dispatch: &Dispatch) -> bool {
    let call = CallAddress {
        connection_handle: Arc::clone(&dispatch.connection_handle),
        call_id: dispatch.header.call_id,
    };

    state.core().answering.is_answering((&call, dispatch.id))
}

/// The signal of the call `dispatch` opened, while it is open.
pub(crate) fn signal_of<S: Side>(state: &mut S, dispatch: &Dispatch) -> Option<Signal> {
    let call = CallAddress {
        connection_handle: Arc::clone(&dispatch.connection_handle),
        call_id: dispatch.header.call_id,
    };

    state.core().answering.signal_of((&call, dispatch.id))
}

/// What settles once an answer went, or could not.
pub(crate) type Responded<S> = Box<dyn FnOnce(&mut S, Result<(), CallError>) + Send>;

/// Answers a request, on its call id alone, while its call is open; once cancelled, or gone with
/// its connection, nothing goes out.
pub(crate) fn respond<S: Side>(
    state: &mut S,
    (mut answer, dispatch, done): (RouterAnswer, Arc<Dispatch>, Option<Responded<S>>),
) {
    // a resolver's SESSION_REQUIRED to a call that presented a credential is told ACCESS_DENIED, a
    // destination's left as it came (spec 9.2, step 6)
    if let RouterAnswer::Failure(record) = &mut answer
        && dispatch.header.destination_id.is_none()
        && dispatch.header.credential.is_some()
        && record.scope == FailureScope::Protocol
        && record.code == ProtocolCode::SESSION_REQUIRED.get()
    {
        record.code = ProtocolCode::ACCESS_DENIED.get();
    }

    answer_call(
        state,
        (
            CallAnswer {
                answer,
                dispatch,
                done,
            },
            false,
        ),
    );
}

/// A dispatched request's answer as its router sends it.
pub(crate) struct CallAnswer<S> {
    /// What answers it.
    pub(crate) answer: RouterAnswer,
    /// The request it answers.
    pub(crate) dispatch: Arc<Dispatch>,
    /// What settles once it went, or could not.
    pub(crate) done: Option<Responded<S>>,
}

/// Answers a dispatched request with a failure in its resolver's place, as [`respond`] does, and
/// holds that failure for its manager when the answer is the call's: the router's own answer,
/// never one its resolver gave (spec 11.10, debugging 4.2).
pub(crate) fn answer_in_place<S: Side>(state: &mut S, call: CallAnswer<S>) {
    answer_call(state, (call, true));
}

// an answer going out on its call, the router's own in its resolver's place when `is_in_place`
#[expect(
    clippy::too_many_lines,
    reason = "an answer held to its limits and its subscription, then written or sent as a transfer"
)]
fn answer_call<S: Side>(state: &mut S, (made, is_in_place): (CallAnswer<S>, bool)) {
    let CallAnswer {
        answer,
        dispatch,
        done,
    } = made;
    let core = state.core();
    let handle = Arc::clone(&dispatch.connection_handle);
    let call_id = dispatch.header.call_id;
    let finish = |state: &mut S, outcome: Result<(), CallError>, done: Option<Responded<S>>| {
        if let Some(done) = done {
            state.core().later(move |state| done(state, outcome));
        }
    };

    // a call its requester cancelled, its connection took away, or whose call id another request
    // opened since, is answered by nothing; once disposed, the answer goes on, to reject
    if !core.is_disposed() && !is_answering(state, &dispatch) {
        return finish(state, Ok(()), done);
    }

    let core = state.core();
    let handler = *locked(&dispatch.handler);
    let maximum_payload_bytes = core
        .placement
        .payload_limit_of(handler.and_then(|handler| handler.maximum_payload_bytes));
    let result_header = ResultHeader {
        call_id,
        total: None,
        credential: None,
    };
    let is_failure = matches!(answer, RouterAnswer::Failure(_));
    let transfer = match &answer {
        RouterAnswer::Result(payload) => {
            match core.placement.transfer_of(
                payload,
                (
                    &EnvelopeHeader::Result(result_header.clone()),
                    maximum_payload_bytes,
                ),
            ) {
                Ok(Placed::Whole) => None,
                Ok(Placed::Transfer(outgoing)) => {
                    if dispatch.header.opens_subscription {
                        let failure = core
                            .failure(ProtocolCode::PAYLOAD_TOO_LARGE)
                            .saying(format!(
                                "a subscription's result goes in one envelope, of {} at most",
                                byte_count_of(core.placement.whole_bytes)
                            ))
                            .about(&EnvelopeHeader::Result(result_header));

                        return finish(state, Err(CallError::Failure(failure)), done);
                    }

                    Some(outgoing)
                }
                Err(failure) => {
                    let failure = failure.about(&EnvelopeHeader::Result(result_header));

                    return finish(state, Err(CallError::Failure(failure)), done);
                }
            }
        }
        RouterAnswer::Failure(_) => None,
    };
    let presented = locked(&dispatch.presented).clone();
    let call = CallAddress {
        connection_handle: Arc::clone(&handle),
        call_id,
    };
    // * read once, as it is answered: a session that ends after it ends its subscription itself
    let is_past_session = !is_failure
        && presented
            .as_ref()
            .is_none_or(|presented| presented.is_authentication)
        && locked(&dispatch.session).is_some()
        && core.answering.is_past_session((&call, dispatch.id));
    let undo = state.before_answer(BeforeAnswer {
        connection_handle: Arc::clone(&handle),
        header: dispatch.header.clone(),
        is_failure,
        handler,
        presented,
        is_past_session,
    });
    // its answer going out: a second goes nowhere, and this one closes the call once done
    let is_its = state.core().answering.answer((&call, dispatch.id));

    // ! marked in the turn it goes, before its transport has it: a close its answer brings about
    // tells its resolver, which still owes the report of its failure (spec 9.0, 9.10)
    if let RouterAnswer::Failure(failure) = &answer
        && is_its
        && !state.core().is_disposed()
        && failure.scope == FailureScope::Protocol
        && failure.code == ProtocolCode::PROCEDURE_FAILED.get()
    {
        dispatch.is_failed_answered.store(true, Ordering::Release);
    }

    // ! held only for the router's own answer in its resolver's place, which its manager tells as
    // that resolver's answer settles: a failure the resolver answered is never held
    if let RouterAnswer::Failure(failure) = &answer
        && is_in_place
        && is_its
    {
        *locked(&dispatch.answered) = Some(failure.clone());
    }

    let ending = match &answer {
        RouterAnswer::Result(_) => CallEnding::Result,
        RouterAnswer::Failure(failure) => CallEnding::of_failure(failure.code, failure.scope),
    };
    let failed = {
        let dispatch = Arc::clone(&dispatch);

        move |state: &mut S, error: CallError, undo: Option<Undo<S>>| {
            // an answer that did not go out leaves nothing done for it behind, and its call closed
            if let Some(undo) = undo {
                undo(state);
            }

            close_answering(state, &dispatch);

            Err::<(), CallError>(error)
        }
    };

    if let Some(outgoing) = transfer {
        return crate::router::answers::send_result(state, (outgoing, dispatch, (undo, done)));
    }

    if !is_failure && dispatch.header.service_id == 0 {
        state.core().announcements.again(&handle);
    }

    let envelope = match answer {
        RouterAnswer::Result(payload) => Envelope::Result {
            header: result_header,
            payload,
        },
        RouterAnswer::Failure(failure) => Envelope::Failure {
            header: FailureHeader {
                call_id,
                credential: None,
            },
            failure,
        },
    };
    let mut options = Deliver::to(&handle);
    let handed = Arc::clone(&dispatch);

    // answered: the call id is the peer's to open again
    options.on_hand_off = Some(Box::new(move |state: &mut S| {
        if is_its {
            end_answering(state, (&handed, ending));
            close_answering(state, &handed);

            if is_past_session {
                state.answered_past_session(&handed);
            }
        }
    }));
    options.then = Some(Box::new(
        move |state: &mut S, outcome: Result<(), CallError>| {
            let outcome = match outcome {
                Ok(()) => Ok(()),
                Err(error) => failed(state, error, undo),
            };

            if let Some(done) = done {
                done(state, outcome);
            }
        },
    ));
    deliver(state, (envelope, options));
}

// a refusal answers a request of the peer's; the answer that cannot go out is reported
pub(crate) fn refuse<S: Side>(state: &mut S, (failure, dispatch): (Failure, &Arc<Dispatch>)) {
    let reported_on = Arc::clone(&dispatch.connection_handle);
    let closing = Arc::clone(dispatch);

    answer_in_place(
        state,
        CallAnswer {
            answer: RouterAnswer::Failure(failure.record()),
            dispatch: Arc::clone(dispatch),
            done: Some(Box::new(
                move |state: &mut S, outcome: Result<(), CallError>| {
                    if let Err(error) = outcome {
                        // a refusal that never reached the transport leaves no call open behind it
                        close_answering(state, &closing);
                        state.report(reported_call(error), &reported_on);
                    }
                },
            )),
        },
    );
}

// a request past the calls its connection has this side answer and those whose resolvers outlive
// them, refused; once its connection was refused so `tracked_most` requests in a row, nothing
// settling between, the close is reported and, once the last refusal is handed to its transport,
// the connection closed in a later turn, as RFC 9113 §10.5 lets an HTTP/2 endpoint treat "activity
// that is suspicious as a connection error" of type ENHANCE_YOUR_CALM
fn refuse_past_tracked<S: Side>(state: &mut S, (dispatch, tracked_most): (&Arc<Dispatch>, u64)) {
    let handle = Arc::clone(&dispatch.connection_handle);
    let core = state.core();
    let failure = core
        .failure(ProtocolCode::CAPACITY_EXCEEDED)
        .saying(format!(
            "the calls a connection answers and those its resolvers outlive are {tracked_most} at most"
        ));
    let run = core.answering.refused_past(&handle);

    if run != tracked_most {
        return refuse(state, (failure, dispatch));
    }

    let closing = Arc::clone(dispatch);

    answer_in_place(
        state,
        CallAnswer {
            answer: RouterAnswer::Failure(failure.record()),
            dispatch: Arc::clone(dispatch),
            done: Some(Box::new(
                move |state: &mut S, outcome: Result<(), CallError>| {
                    if let Err(error) = outcome {
                        // a refusal that never reached the transport leaves no call open behind it
                        close_answering(state, &closing);
                        state.report(reported_call(error), &closing.connection_handle);
                    }

                    // none once its router was disposed
                    state.core().later(move |state: &mut S| {
                        if !state.core().is_disposed() {
                            state.close(&closing.connection_handle);
                        }
                    });
                },
            )),
        },
    );

    let failure = state
        .core()
        .failure(ProtocolCode::CAPACITY_EXCEEDED)
        .saying(format!(
            "the calls a connection answers and those its resolvers outlive stayed at {tracked_most} for {tracked_most} requests: the connection is closed"
        ));

    state.report(reported(failure), &handle);
}

// a result's transfer progressing sets its timer going again
fn result_progress<S: Side>(state: &mut S, (call, id): (&CallAddress, u64)) {
    crate::router::answers::progress(state, (call, id));
}

fn send_result_chunk<S: Side>(state: &mut S, (call, id, chunk): (&CallAddress, u64, Chunk)) {
    crate::router::answers::send_chunk(state, (call, id, chunk));
}

// ── Dispatching ──────────────────────────────────────────────────────────────────────────────

// what a refusal is told by: why, in one word, or the hook that refused it, by its contract's name
#[derive(Default)]
pub(super) struct ToldBy {
    reason: Option<String>,
    hook: Option<String>,
}

impl ToldBy {
    pub(super) const fn reason(reason: Option<String>) -> Self {
        Self { reason, hook: None }
    }
}

// * tells the side a call refused as its credential resolved or as it was admitted, in the turn its
// refusal is answered, built only while someone listens; never the credential (spec 13.12)
pub(super) fn tell_refused<S: Side>(
    state: &mut S,
    (dispatch, code, by, refused_at): (&Dispatch, u16, ToldBy, AccessRefusalStage),
) {
    if !state.is_telling_refusals() {
        return;
    }

    let header = &dispatch.header;

    state.tell_refusal(AccessRefusal {
        stage: refused_at,
        code,
        reason: by.reason,
        hook: by.hook,
        credential_scheme: header.credential.as_ref().map(Credential::scheme),
        service_id: header.service_id,
        procedure_id: header.procedure_id,
        destination_id: header.destination_id,
        connection_handle: Arc::clone(&dispatch.connection_handle),
        address: dispatch.origin.0.clone(),
        port: dispatch.origin.1,
    });
}

// what answers a call's handler in its place: its responder, posting to the owner
struct CallAnswerer<S> {
    owner: WeakOwner<S>,
    dispatch: Arc<Dispatch>,
}

impl<S: Side> sealed::Answerer for CallAnswerer<S> {}

impl<S: Side> Answerer for CallAnswerer<S> {
    fn respond(&self, answer: RouterAnswer) -> BoxFuture<Result<(), CallError>> {
        let (reply, answered) = ::tokio::sync::oneshot::channel();
        let dispatch = Arc::clone(&self.dispatch);
        let posted = self.owner.post(Box::new(move |state: &mut S| {
            respond(
                state,
                (
                    answer,
                    dispatch,
                    Some(Box::new(move |_state: &mut S, outcome| {
                        drop(reply.send(outcome));
                    })),
                ),
            );
        }));

        Box::pin(async move {
            if posted.is_err() {
                return Err(CallError::Disconnected(DISPOSED.to_owned()));
            }

            answered
                .await
                .unwrap_or_else(|_closed| Err(CallError::Disconnected(DISPOSED.to_owned())))
        })
    }

    fn answered(&self) -> BoxFuture<Option<FailureRecord>> {
        let answered = locked(&self.dispatch.answered).clone();

        Box::pin(async move { answered })
    }

    fn subscribe(&self) -> BoxFuture<Result<u32, CallError>> {
        let (reply, subscribed) = ::tokio::sync::oneshot::channel();
        let dispatch = Arc::clone(&self.dispatch);
        let posted = self.owner.post(Box::new(move |state: &mut S| {
            drop(reply.send(state.subscribe(&dispatch)));
        }));

        Box::pin(async move {
            if posted.is_err() {
                return Err(CallError::Disconnected(DISPOSED.to_owned()));
            }

            subscribed
                .await
                .unwrap_or_else(|_closed| Err(CallError::Disconnected(DISPOSED.to_owned())))
        })
    }
}

// hands a request to its handler: one that fails before it answers is answered PROCEDURE_FAILED,
// reported unless its call was cancelled or went with its connection
fn dispatch_to<S: Side>(
    state: &mut S,
    (handler, dispatch, payload): (Arc<Handler>, Arc<Dispatch>, Bytes),
) {
    let Some(signal) = signal_of(state, &dispatch) else {
        return;
    };

    if dispatch.header.service_id == 0 {
        return state.protocol_request(dispatch, payload);
    }

    let core = state.core();
    let owner = core.owner.clone();
    let session = locked(&dispatch.session).clone();
    let props = RequestResolverProps {
        caller_address: dispatch.caller_address.clone(),
        is_admitted: true,
        connection_handle: Arc::clone(&dispatch.connection_handle),
        header: dispatch.header.clone(),
        payload,
        session,
        signal: signal.clone(),
        answerer: Arc::new(CallAnswerer {
            owner: owner.clone(),
            dispatch: Arc::clone(&dispatch),
        }),
        carried: None,
    };
    let run = dispatch.run.clone();
    // * off the owner, on the runtime: one that blocks its thread stalls a worker, never the router
    let resolving = async move {
        // ! its turn and its call's end race: a call that ended before its turn hands it nothing,
        // and its resolver never starts (spec 9.2, step 9)
        if !run.start() {
            return Ok(());
        }

        match caught(("a resolver", || (handler.resolve)(props))) {
            Ok(resolving) => resolving.await,
            Err(panicked) => Err(ResolverError::other(panicked)),
        }
    };
    let Some(running) = owner.spawn(resolving) else {
        return;
    };

    core.owner.cover(async move {
        // ! a resolver's panic is seen on its handle, and answered as any other error is
        let outcome = match running.await {
            Ok(outcome) => outcome,
            Err(joined) => Err(ResolverError::Other(
                format!("the resolver panicked: {joined}").into(),
            )),
        };

        // * one that outlived its call gives its place back as it settles, however it settles
        if dispatch.run.settle() {
            let settled = Arc::clone(&dispatch);

            owner.offer(Box::new(move |state: &mut S| {
                settle_resolver(state, &settled);
            }));
        }

        if let Err(error) = outcome {
            owner.offer(Box::new(move |state: &mut S| {
                resolver_failed(state, (&dispatch, &signal, error));
            }));
        }
    });
}

// gives back the place a resolver that outlived its call kept, and its transfer's, as it settles
pub(crate) fn settle_resolver<S: Side>(state: &mut S, dispatch: &Dispatch) {
    let core = state.core();
    let handle = &dispatch.connection_handle;

    core.answering.settle((handle, dispatch.id));
    core.receivings.settle((handle, dispatch.id));
}

// a resolver that failed: reported unless its call was cancelled or went with its connection, or
// it was told by its signal before its failure came, one whose call this side answered
// PROCEDURE_FAILED reported all the same; then answered PROCEDURE_FAILED while it still answers, as
// the other sides' order has it
fn resolver_failed<S: Side>(
    state: &mut S,
    (dispatch, signal, error): (&Arc<Dispatch>, &Signal, ResolverError),
) {
    let handle = Arc::clone(&dispatch.connection_handle);
    let ResolverError::Other(error) = error;
    let error = reported_error_of(error);

    if !signal.is_aborted() || dispatch.is_failed_answered.load(Ordering::Acquire) {
        state.report(error, &handle);
    }

    // ! a resolver that fails before it answers is answered PROCEDURE_FAILED (spec 9.5); a call
    // cancelled, or gone with its connection, is answered nothing, and one answered keeps its
    // answer. What its report listener handed its router comes in a later turn (spec 9.0)
    if is_answering(state, dispatch) {
        let failure = state.core().failure(ProtocolCode::PROCEDURE_FAILED);

        refuse(state, (failure, dispatch));
    }
}

// an admission's refusal as it is answered: never SESSION_REQUIRED to a call that presented a
// credential, whatever its handler — the credential may hold, and its requester would withdraw it
fn answered_of<S: Side>(
    state: &mut S,
    (refusal, request): (Failure, &AdmissionRequest),
) -> Failure {
    if !refusal.is_protocol_code(&[ProtocolCode::SESSION_REQUIRED])
        || request.header.credential.is_none()
    {
        return refusal;
    }

    let denied = state.core().failure(ProtocolCode::ACCESS_DENIED);

    if refusal.detail().is_empty() {
        denied
    } else {
        denied.saying(refusal.detail().to_owned())
    }
}

// whether a failure is of the admission's block, 32 to 47, the protocol's (spec 8.1)
fn is_admission_code(failure: &Failure) -> bool {
    failure.scope() == FailureScope::Protocol && (32..=47).contains(&failure.code().get())
}

// a request admitted on the call's session, then where it goes: refused, dispatched, or its
// transfer opened, whose first credit goes only now; an opening is held to `opening_bytes`, what its
// sender placed in it by the header it sent
fn admit_routed<S: Side>(
    state: &mut S,
    (dispatch, (payload, opening_bytes), handler): (Arc<Dispatch>, (Bytes, u64), Arc<Handler>),
) {
    let handle = Arc::clone(&dispatch.connection_handle);
    let session = locked(&dispatch.session).clone();
    let request = AdmissionRequest {
        caller_address: dispatch.caller_address.clone(),
        connection_handle: Arc::clone(&handle),
        header: dispatch.header.clone(),
        session,
        carried: None,
    };

    if let Some(admit) = &handler.admit {
        match admit(&request) {
            Err(error) => {
                let ResolverError::Other(error) = error;
                let reported_error = reported_error_of(error);

                state.report(reported_error, &handle);

                let failure = state.core().failure(ProtocolCode::PROCEDURE_FAILED);

                return refuse(state, (failure, &dispatch));
            }
            Ok(Some(refusal)) => {
                let told = is_admission_code(&refusal.failure).then(|| ToldBy {
                    reason: refusal.by.clone(),
                    hook: refusal.hook.clone(),
                });
                let failure = answered_of(state, (refusal.failure, &request));
                let code = failure.code().get();

                refuse(state, (failure, &dispatch));

                if let Some(by) = told {
                    tell_refused(state, (&dispatch, code, by, AccessRefusalStage::Admission));
                }

                return;
            }
            Ok(None) => {}
        }
    }

    let header = &dispatch.header;

    // admitted, one that opens a subscription where nothing this side sends of its own goes is
    // refused: no notification could reach it
    if header.opens_subscription {
        let is_two_way = state.is_two_way(&handle);
        let core = state.core();
        let refusal = match is_two_way {
            Some(true) => None,
            Some(false) => Some(
                core.failure(ProtocolCode::SUBSCRIPTION_UNSUPPORTED)
                    .saying("this connection carries no notification back"),
            ),
            None => Some(core.failure(ProtocolCode::PROCEDURE_FAILED)),
        };

        if let Some(failure) = refusal {
            return refuse(state, (failure, &dispatch));
        }
    }

    let core = state.core();
    let maximum_payload_bytes = core
        .placement
        .payload_limit_of(handler.maximum_payload_bytes);
    let length = header
        .total
        .unwrap_or_else(|| u64::try_from(payload.len()).unwrap_or(u64::MAX));

    if length > maximum_payload_bytes {
        let failure = core.placement.too_large_of(length, maximum_payload_bytes);

        return refuse(state, (failure, &dispatch));
    }

    let Some(total) = header.total else {
        return dispatch_to(state, (handler, dispatch, payload));
    };
    let call = CallAddress {
        connection_handle: Arc::clone(&handle),
        call_id: header.call_id,
    };
    let opened = core.receivings.open(
        &payload,
        OpeningOf {
            call: &call,
            total,
            opening_bytes,
        },
    );
    let (transfer, admitted) = match opened {
        Ok(opened) => (opened.id, opened.admitted),
        Err(failure) => return refuse(state, (failure, &dispatch)),
    };
    let timeout = core.limits.transfer_inactivity_timeout;

    core.receiving_requests
        .insert(transfer, (Arc::clone(&dispatch), Arc::clone(&handler)));

    let is_timed = if admitted {
        touch_request_transfer(state, (transfer, timeout))
    } else {
        wait_for_budget(state, (transfer, total))
    };
    let core = state.core();

    // ! a transfer nothing bounds is not received: its call is refused, and it goes before its call
    // has it, which leaves none abandoned (decision 0011)
    if !is_timed {
        core.receiving_requests.remove(&transfer);

        let admitted = core.receivings.close(transfer);
        let failure = core.failure(ProtocolCode::PROCEDURE_FAILED);

        refuse(state, (failure, &dispatch));

        return admit(state, admitted);
    }

    // kept before its first credit goes, so a chunk that credit brings at once finds it; kept as
    // well while it waits, so a cancel or a close ends it as it ends one admitted
    core.answering.attach(&call, RequestReceiving { transfer });

    if admitted {
        grant_credit(state, transfer);
    }
}

// arms the wait of a request's opening the budget does not admit yet, in its transfer's timer:
// still waiting once it passes, it is refused, and the budget walks the openings behind it. Gives
// whether it is armed
fn wait_for_budget<S: Side>(state: &mut S, (transfer, total): (u64, u64)) -> bool {
    let core = state.core();
    let wait = budget_wait_of(&core.limits);
    let timer = core.after(wait, move |state: &mut S| {
        let core = state.core();
        let Some((dispatch, _)) = core.receiving_requests.get(&transfer).cloned() else {
            return;
        };

        if !core.receivings.is_waiting(transfer) {
            return;
        }

        let failure = core
            .failure(ProtocolCode::CAPACITY_EXCEEDED)
            .saying(format!(
                "a total of {} waited {} milliseconds for the budget",
                byte_count_of(total),
                wait.as_millis()
            ));

        refuse(state, (failure, &dispatch));

        // * its end walks the openings that wait in this turn, whatever its refusal did with it:
        // one its transport refused closes its call only in a later turn
        let admitted = state.core().receivings.refuse_waiting(transfer);

        admit(state, admitted);
    });

    hold_request_timer(state, (transfer, timer))
}

// keeps the timer armed for a request's transfer in its slot, in place of the one before; none
// for a transfer ended meanwhile. Gives whether it is armed: one the clock refuses leaves the one
// before running
fn hold_request_timer<S: Side>(
    state: &mut S,
    (transfer, timer): (u64, Result<Arc<dyn Timer>, ProgrammerError>),
) -> bool {
    let Some((dispatch, _)) = state.core().receiving_requests.get(&transfer).cloned() else {
        if let Ok(timer) = timer {
            timer.cancel();
        }
        return true;
    };
    let Some(timer) = timer_of(state, (timer, &dispatch.connection_handle)) else {
        return false;
    };
    if let Some(receiving) = state.core().receivings.get_mut(transfer) {
        cancel_timer(&mut receiving.timer);
        receiving.timer = Some(timer);
    } else {
        timer.cancel();
    }

    true
}

// sets a request's transfer's timer going again: silent too long, it is refused. Gives whether it
// is armed
fn touch_request_transfer<S: Side>(state: &mut S, (transfer, timeout): (u64, Duration)) -> bool {
    let core = state.core();
    let timer = core.after(timeout, move |state: &mut S| {
        let core = state.core();
        let Some((dispatch, _)) = core.receiving_requests.get(&transfer).cloned() else {
            return;
        };
        let failure = core.failure(ProtocolCode::TRANSFER_STALLED).saying(format!(
            "nothing came for {} milliseconds",
            timeout.as_millis()
        ));

        refuse(state, (failure, &dispatch));
    });

    hold_request_timer(state, (transfer, timer))
}

// the call's session, from what its request came with, then its admission on it; while it
// resolves, its call id stays held, and what settles once its call ended is dropped
#[expect(
    clippy::type_complexity,
    clippy::too_many_lines,
    reason = "a request, its handler and how it came, resolved and admitted in one place, as the other sides do"
)]
fn resolve_session<S: Side>(
    state: &mut S,
    ((dispatch, payload, handler), (carried, is_forwarded)): (
        (Arc<Dispatch>, Bytes, Arc<Handler>),
        (Carried, bool),
    ),
) {
    let Some(signal) = signal_of(state, &dispatch) else {
        return;
    };
    // ! counted by the header as it came: the one handed on holds no JWT's bytes (spec 12.3)
    let opening_bytes = carried.header.total.map_or(0, |_| {
        state
            .core()
            .placement
            .opening_bytes_of(&EnvelopeHeader::Request(carried.header.clone()))
    });
    let credential_scheme = carried.header.credential.as_ref().map(Credential::scheme);
    let has_credential = carried.header.credential.is_some();
    let is_later = matches!(
        credential_scheme,
        Some(CredentialScheme::JWT | CredentialScheme::ELSEWHERE)
    );

    // an ELSEWHERE its transport carried nothing beside has nothing to resolve: no credential came,
    // in a later turn all the same
    if credential_scheme == Some(CredentialScheme::ELSEWHERE)
        && carried.transport_credential.is_none()
    {
        return state.core().later(move |state: &mut S| {
            if !signal.is_aborted() {
                let failure = state
                    .core()
                    .failure(ProtocolCode::SESSION_REQUIRED)
                    .saying(NO_CREDENTIAL);
                let code = failure.code().get();

                refuse(state, (failure, &dispatch));
                tell_refused(
                    state,
                    (
                        &dispatch,
                        code,
                        ToldBy::reason(Some("nothing-carried".to_owned())),
                        AccessRefusalStage::Credential,
                    ),
                );
            }
        });
    }

    // a JWT, or an ELSEWHERE carried, that its destination's handler forwards resolves to none here,
    // its destination's to verify, in a later turn all the same
    if is_later && is_forwarded {
        return state.core().later(move |state: &mut S| {
            if !signal.is_aborted() {
                admit_routed(state, (dispatch, (payload, opening_bytes), handler));
            }
        });
    }

    let request = SessionRequest {
        connection_handle: Arc::clone(&dispatch.connection_handle),
        carried,
    };
    let resolution = state.session_of(&request, &signal);
    // NONE and OPAQUE resolve in the receive turn. A future violates that contract; its eventual
    // outcome is consumed off the owner and never admits the call (spec 13.1).
    let resolution = match resolution {
        Resolution::Later(resolving) if !is_later => {
            state.core().owner.cover(async move {
                let _outcome = resolving.await;
            });
            Resolution::Now(Err(Unresolved::Other(Arc::new(ProgrammerError::new(
                "session_of resolves a request presenting none or OPAQUE in the turn it came, never by a future",
            )))))
        }
        resolution @ (Resolution::Now(_) | Resolution::Later(_)) => resolution,
    };
    let verifying = Arc::clone(&dispatch);
    let settle = move |state: &mut S, resolved: Result<Resolved, Unresolved>| {
        match resolved {
            Ok(resolved) => {
                let (session, refused) = match resolved {
                    Resolved::Session(session) => {
                        let handle = Arc::clone(&dispatch.connection_handle);

                        // ! its number is its dispatch's, drawn as its request was taken:
                        // resolutions settle in any order
                        let presented = PresentedSession {
                            own_end: session.end,
                            session: Arc::new(session),
                            number: dispatch.id,
                            is_authentication: false,
                            learned_sub: None,
                        };
                        let (session, presented) = state.resolved(presented, &handle);

                        *locked(&dispatch.presented) = presented;

                        (Some(session), None)
                    }
                    Resolved::ForDestination(session) => (Some(Arc::new(session)), None),
                    Resolved::Authenticated(presented) => {
                        let handle = Arc::clone(&dispatch.connection_handle);
                        let (session, presented) = state.resolved(presented, &handle);

                        *locked(&dispatch.presented) = presented;

                        (Some(session), None)
                    }
                    Resolved::Refused(reason) => (None, Some(reason)),
                    Resolved::None => (None, None),
                };

                // a credential that does not hold refuses its call, whatever the procedure
                // requires, told with why when its resolution said
                if session.is_none() && has_credential {
                    let failure = state
                        .core()
                        .failure(ProtocolCode::SESSION_REQUIRED)
                        .saying(CREDENTIAL_NOT_HELD);
                    let code = failure.code().get();

                    refuse(state, (failure, &dispatch));
                    tell_refused(
                        state,
                        (
                            &dispatch,
                            code,
                            ToldBy::reason(refused),
                            AccessRefusalStage::Credential,
                        ),
                    );

                    return;
                }

                *locked(&dispatch.session) = session;
                admit_routed(state, (dispatch, (payload, opening_bytes), handler));
            }
            // a key set's bound refuses the call: nothing failed, so nothing is reported
            Err(Unresolved::Capacity(error)) => {
                let failure = state
                    .core()
                    .failure(ProtocolCode::CAPACITY_EXCEEDED)
                    // ! a detail of the side's own words: a key set's bound, whose words conversations.json fixes
                    .saying(error.message().to_owned());

                refuse(state, (failure, &dispatch));
            }
            Err(Unresolved::Other(error)) => {
                let handle = Arc::clone(&dispatch.connection_handle);

                state.report(RouterError::Other(error), &handle);

                let failure = state.core().failure(ProtocolCode::PROCEDURE_FAILED);

                refuse(state, (failure, &dispatch));
            }
        }
    };

    match resolution {
        Resolution::Now(resolved) if !is_later => settle(state, resolved),
        // ! a later turn, whether it waits or not, so the order of answers never turns on a
        // verifier
        Resolution::Now(resolved) => state.core().later(move |state: &mut S| {
            if !signal.is_aborted() {
                settle(state, resolved);
            }
        }),
        Resolution::Later(resolving) => {
            let owner = state.core().owner.clone();
            let token = signal.token().clone();

            // * its verifier runs as a resolver does: a call that ends meanwhile leaves it
            // outliving that call, its place kept until it settles (spec 10.2)
            verifying.run.verify();
            state.core().owner.cover(async move {
                // ! what a resolution panics is its throw, as a resolver's is: the call answered
                // PROCEDURE_FAILED and the panic reported (decision 0044)
                let mut resolving =
                    Box::pin(caught_future(("a credential's resolution", resolving)));
                let settled = |owner: &WeakOwner<S>, verifying: Arc<Dispatch>| {
                    owner.offer(Box::new(move |state: &mut S| {
                        settle_resolver(state, &verifying);
                    }));
                };
                let Some(resolved) = token.run_until_cancelled(resolving.as_mut()).await else {
                    // ! the verifier may ignore its signal: its task keeps no cancelled call's
                    // payload, which belongs to the settlement alone
                    drop(settle);
                    drop(resolving.await);

                    if verifying.run.settle() {
                        settled(&owner, verifying);
                    }

                    return;
                };

                // its call ended as it settled: what it settled to is dropped, its place given back
                if verifying.run.verified() {
                    settled(&owner, verifying);
                }

                let resolved =
                    resolved.unwrap_or_else(|panicked| Err(Unresolved::Other(Arc::new(panicked))));
                owner.offer(Box::new(move |state: &mut S| {
                    if !signal.is_aborted() {
                        settle(state, resolved);
                    }
                }));
            });
        }
    }
}

#[cfg(test)]
#[path = "tests/credential_schemes.rs"]
mod credential_schemes_tests;

// the schemes the side takes, OPAQUE always, and the detail that names them
fn schemes_detail_of(schemes: &BTreeSet<u16>) -> String {
    schemes
        .iter()
        .map(|&scheme| CredentialScheme::new(scheme).to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

// a request's header as its side hands it to a procedure and its admission (spec 13.1): a `JWT`'s
// credential says its scheme alone
pub(crate) fn handed_header_of(header: &RequestHeader) -> RequestHeader {
    match &header.credential {
        Some(Credential::Jwt(_)) => RequestHeader {
            credential: Some(Credential::Jwt(Bytes::new())),
            ..header.clone()
        },
        Some(_) | None => header.clone(),
    }
}

// the schemes a destination's handler that forwards credentials unresolved takes
const FORWARDED_SCHEMES: [u16; 3] = [1, 2, 3];

struct RequestSource<'a> {
    handle: &'a ConnectionHandle,
    transport_credential: Option<String>,
    origin: (Option<String>, Option<u16>),
    caller_address: Option<crate::CallerAddress>,
}

#[expect(
    clippy::too_many_lines,
    reason = "a request taken through each step of spec 9.2 in its order, with how it came"
)]
fn receive_request<S: Side>(
    state: &mut S,
    ((header, payload), source): ((RequestHeader, Bytes), RequestSource<'_>),
) {
    let RequestSource {
        handle,
        transport_credential,
        origin,
        caller_address,
    } = source;
    let core = state.core();
    let side = core.side;
    let call_id = header.call_id;
    let call = CallAddress {
        connection_handle: Arc::clone(handle),
        call_id,
    };

    // a request of this side's own parity, or on a call id in use, would answer another call
    if RouterSide::of_call_id(call_id) == Some(side) {
        let failure = core
            .failure(ProtocolCode::ENVELOPE_MALFORMED)
            .saying(format!(
                "call {call_id} is this side's to open, not the peer's"
            ));

        return report_failure(state, (failure, (handle, &EnvelopeHeader::Request(header))));
    }

    let is_open = core.answering.has(&call);

    if is_open || state.is_call_id_in_use(call_id, handle) {
        let failure = state
            .core()
            .failure(ProtocolCode::ENVELOPE_MALFORMED)
            .saying(format!("call {call_id} is open already"));

        return report_failure(state, (failure, (handle, &EnvelopeHeader::Request(header))));
    }

    let core = state.core();
    // past the calls its connection has this side answer at once, or past twice as many with the
    // calls whose resolvers outlive them, it is refused before anything else of it is read, and
    // counted all the same
    let tracked_most = core.limits.maximum_answering_calls.saturating_mul(2);
    let is_past_tracked = core.answering.tracked_on(handle) >= tracked_most;
    let is_past_bound = core.answering.count_on(handle) >= core.limits.maximum_answering_calls;
    let registered = header
        .destination_id
        .is_none()
        .then(|| {
            locked(&core.resolvers)
                .get(&(header.service_id, header.procedure_id))
                .cloned()
        })
        .flatten();
    let series: Option<ProcedureSeries> = core.metrics.as_ref().map(|metrics| {
        registered
            .as_ref()
            .and_then(|registered| {
                registered
                    .series
                    .as_ref()
                    .map(|series| series.calls.clone())
            })
            .unwrap_or_else(|| metrics.other_server().clone())
    });
    let handed = if header.destination_id.is_none() {
        handed_header_of(&header)
    } else {
        header.clone()
    };
    let id = core.draw_id();
    let dispatch = Arc::new(Dispatch {
        caller_address: (side == RouterSide::Server)
            .then_some(caller_address)
            .flatten(),
        id,
        connection_handle: Arc::clone(handle),
        header: handed,
        handler: Mutex::new(None),
        session: Mutex::new(None),
        presented: Mutex::new(None),
        answered: Mutex::new(None),
        origin,
        run: ResolverRun::default(),
        is_failed_answered: AtomicBool::new(false),
    });

    // * its call starts as its request opens it, timed from its arrival
    if let Some(series) = &series {
        series.start();
    }

    let started_at = if series.is_some() {
        core.now()
    } else {
        Duration::ZERO
    };

    core.answering.open(
        &call,
        Answering {
            dispatched: id,
            signal: Signal::new(),
            run: dispatch.run.clone(),
            is_answered: false,
            is_ended: false,
            is_past_session: false,
            receiving: None,
            series,
            started_at,
        },
    );

    // ! what its transport carried stands for ELSEWHERE alone (spec 13.1, 15.1)
    let carried = Carried {
        transport_credential: (header.credential.as_ref().map(Credential::scheme)
            == Some(CredentialScheme::ELSEWHERE))
        .then_some(transport_credential)
        .flatten(),
        header: header.clone(),
    };

    // ! opened and refused in one turn, as HTTP/2 refuses a stream past those it lets its peer open;
    // the second ceiling first
    if is_past_tracked {
        return refuse_past_tracked(state, (&dispatch, tracked_most));
    }

    state.core().answering.admitted(handle);

    let core = state.core();

    if is_past_bound {
        let failure = core
            .failure(ProtocolCode::CAPACITY_EXCEEDED)
            .saying(format!(
                "the calls a connection has answered at once are {} at most",
                core.limits.maximum_answering_calls
            ));

        return refuse(state, (failure, &dispatch));
    }

    // the protocol's own service is this side's, never a destination's (spec 14.3)
    if header.service_id == 0 && header.destination_id.is_some() {
        let failure = state
            .core()
            .failure(ProtocolCode::SERVICE_UNKNOWN)
            .saying("no service 0".to_owned());

        return refuse(state, (failure, &dispatch));
    }

    // one that names a destination goes to the handler this side has for it — a relay's
    let destination = header
        .destination_id
        .and_then(|destination_id| state.handler_of_destination(destination_id));
    let is_destination = destination.is_some();
    // ! a resolver its connection's transport does not take is none, its series kept (spec 9.11;
    // debugging 8.3)
    let address = ProcedureAddress {
        service_id: header.service_id,
        procedure_id: header.procedure_id,
    };
    let is_taken = if registered.is_some() && header.service_id != 0 {
        state.takes_procedure(handle, address)
    } else {
        Some(true)
    };
    let handler = destination.or_else(|| {
        registered
            .filter(|_| is_taken == Some(true))
            .and_then(|registered| registered.handler)
    });

    let Some(handler) = handler else {
        let failure = if let Some(destination_id) = header.destination_id {
            state
                .core()
                .failure(ProtocolCode::DESTINATION_UNKNOWN)
                .saying(format!(
                    "this peer relays nothing, to {destination_id} or elsewhere"
                ))
        } else {
            let is_known =
                is_taken.and_then(|_| is_service_known(state, (handle, header.service_id)));
            let core = state.core();

            match is_known {
                Some(true) => core
                    .failure(ProtocolCode::PROCEDURE_UNKNOWN)
                    .saying(format!(
                        "no procedure {} in service {}",
                        header.procedure_id, header.service_id
                    )),
                Some(false) => core
                    .failure(ProtocolCode::SERVICE_UNKNOWN)
                    .saying(format!("no service {}", header.service_id)),
                // its transport panicked as it was asked, reported (spec 9.0)
                None => core.failure(ProtocolCode::PROCEDURE_FAILED),
            }
        };

        return refuse(state, (failure, &dispatch));
    };

    *locked(&dispatch.handler) = Some(Handled::from(&*handler));

    // routed, a credential of a scheme this side takes none of — or its destination's handler
    // forwards none of — is refused before it resolves, the schemes it takes named
    let is_forwarded = is_destination && handler.forwards_credentials;
    let taken: BTreeSet<u16> = if is_forwarded {
        FORWARDED_SCHEMES.into_iter().collect()
    } else {
        let mut taken: BTreeSet<u16> = state
            .credential_schemes()
            .into_iter()
            .map(CredentialScheme::get)
            .collect();

        taken.insert(CredentialScheme::OPAQUE.get());
        taken
    };

    if let Some(scheme) = header.credential.as_ref().map(Credential::scheme)
        && !taken.contains(&scheme.get())
    {
        let failure = state
            .core()
            .failure(ProtocolCode::CREDENTIAL_UNSUPPORTED)
            .saying(schemes_detail_of(&taken));
        let unsupported = failure.code().get();

        refuse(state, (failure, &dispatch));
        tell_refused(
            state,
            (
                &dispatch,
                unsupported,
                ToldBy::reason(Some("scheme".to_owned())),
                AccessRefusalStage::Credential,
            ),
        );

        return;
    }

    let handler = if is_destination {
        Arc::new(Handler {
            resolve: carrying_of(&handler, &carried),
            admit: handler
                .admit
                .clone()
                .map(|admit| admit_carrying(admit, carried.clone())),
            ..(*handler).clone()
        })
    } else {
        handler
    };

    resolve_session(
        state,
        ((dispatch, payload, handler), (carried, is_forwarded)),
    );
}

// whether a service is known on a connection (spec 9.11): a resolver of it registered whose
// address its transport takes, the registry's procedures of it scanned on a refusal's path alone;
// none where that transport panics as it is asked. They are collected first: the registry's lock is
// let go before that transport is asked, whose code may register a resolver
fn is_service_known<S: Side>(
    state: &mut S,
    (handle, service_id): (&ConnectionHandle, u16),
) -> Option<bool> {
    let procedures: Vec<u16> = locked(&state.core().resolvers)
        .keys()
        .filter(|&&(service, _)| service == service_id)
        .map(|&(_, procedure)| procedure)
        .collect();

    for procedure_id in procedures {
        let is_taken = state.takes_procedure(
            handle,
            ProcedureAddress {
                service_id,
                procedure_id,
            },
        )?;

        if is_taken {
            return Some(true);
        }
    }

    Some(false)
}

// a destination's handler as the core hands it a request: with what the request came with
fn carrying_of(handler: &Handler, carried: &Carried) -> ResolveFn {
    let resolve = Arc::clone(&handler.resolve);
    let carried = carried.clone();

    Arc::new(move |mut props: RequestResolverProps| {
        props.carried = Some(carried.clone());
        resolve(props)
    })
}

fn admit_carrying(admit: AdmitFn, carried: Carried) -> AdmitFn {
    Arc::new(move |request: &AdmissionRequest| {
        let mut request = request.clone();

        request.carried = Some(carried.clone());
        admit(&request)
    })
}

// a chunk no transfer takes: on a call abandoned, one under the credit it granted is late, and
// dropped in silence, and one past it was never granted; on a call open without a transfer, or on
// none, it is reported
pub(crate) fn receive_unplaced<S: Side>(
    state: &mut S,
    ((header, payload_length, handle), (credit_end, is_open)): (
        (crate::envelope::ChunkHeader, u64, &ConnectionHandle),
        (Option<u64>, bool),
    ),
) {
    let core = state.core();
    let call_id = header.call_id;
    let offset = header.offset;

    if let Some(credit_end) = credit_end {
        if payload_length <= credit_end.saturating_sub(offset) {
            return;
        }

        let failure = core.failure(ProtocolCode::CREDIT_EXCEEDED).saying(format!(
            "bytes from {offset} run past the credit's end of {credit_end}"
        ));

        return report_failure(state, (failure, (handle, &EnvelopeHeader::Chunk(header))));
    }

    let failure = if is_open {
        core.failure(ProtocolCode::ENVELOPE_MALFORMED)
            .saying(format!("call {call_id} receives no transfer"))
    } else {
        core.failure(ProtocolCode::CALL_UNKNOWN)
    };

    report_failure(state, (failure, (handle, &EnvelopeHeader::Chunk(header))));
}

// a chunk of a request's payload: the call is the peer's
fn receive_request_chunk<S: Side>(
    state: &mut S,
    (header, call, chunk): (crate::envelope::ChunkHeader, CallAddress, Chunk),
) {
    let core = state.core();
    let handle = Arc::clone(&call.connection_handle);
    let receiving = core.answering.receiving_of(&call).cloned();
    let length = u64::try_from(chunk.bytes.len()).unwrap_or(u64::MAX);
    let Some(RequestReceiving { transfer }) = receiving else {
        let credit_end = core.answering.abandoned_end_of(&call);
        let is_open = core.answering.has(&call);

        return receive_unplaced(state, ((header, length, &handle), (credit_end, is_open)));
    };
    let Some((dispatch, handler)) = core.receiving_requests.get(&transfer).cloned() else {
        return;
    };
    // once whole, the payload went on to the resolver, which answers the call: a chunk ends nothing
    let was_whole = core
        .receivings
        .get(transfer)
        .is_some_and(|receiving| receiving.incoming.is_whole());
    let outcome = core.receivings.place(transfer, &chunk);
    let timeout = core.limits.transfer_inactivity_timeout;

    match outcome {
        Err(failure) => {
            if was_whole {
                report_failure(state, (failure, (&handle, &EnvelopeHeader::Chunk(header))));
            } else {
                refuse(state, (failure, &dispatch));
            }
        }
        Ok(ChunkOutcome::Placed) => {
            touch_request_transfer(state, (transfer, timeout));

            grant_credit(state, transfer);
        }
        Ok(ChunkOutcome::Complete) => {
            let (payload, admitted) = state.core().receivings.complete(transfer);

            admit(state, admitted);
            dispatch_to(state, (handler, dispatch, payload));
        }
        // a chunk that brings nothing new is dropped in silence
        Ok(ChunkOutcome::Duplicate) => {}
    }
}

// ── Registering, ending ──────────────────────────────────────────────────────────────────────

/// The resolvers a router holds, by service and procedure: shared by its handle, which registers
/// them as it is asked, and its owner, which finds them.
pub(crate) type Resolvers = Arc<Mutex<BTreeMap<(u16, u16), Registered>>>;

#[cfg(test)]
#[path = "tests/answering_accounting.rs"]
mod answering_accounting_tests;

/// Registers a handler for a procedure in `resolvers`, declared to the router's `metrics`.
pub(crate) fn register_resolver(
    resolvers: &Resolvers,
    (procedure, handler, (metrics, disposal)): (
        &crate::service::identity::Procedure,
        Handler,
        (Option<&RouterMetrics>, &Disposal),
    ),
) -> Result<Option<ResolverSeries>, ProgrammerError> {
    let batch = Batch {
        registrations: vec![Registration::new(procedure, handler)],
        ..Batch::default()
    };
    let declared = register_all(resolvers, (&batch, (metrics, disposal)))?;

    Ok(declared.and_then(|mut declared| declared.resolvers.pop()))
}

/// A resolver made and not yet registered: its procedure and its handler.
pub(crate) struct Registration {
    pub(crate) procedure: crate::service::identity::Procedure,
    pub(crate) handler: Arc<Handler>,
}

impl Registration {
    pub(crate) fn new(procedure: &crate::service::identity::Procedure, handler: Handler) -> Self {
        Self {
            procedure: procedure.clone(),
            handler: Arc::new(handler),
        }
    }
}

/// What a service registers at once: the commands its server declares, its resolvers, and what
/// refused the next one as it was made, told in its turn.
#[derive(Default)]
pub(crate) struct Batch {
    pub(crate) requesters: Vec<crate::service::identity::Procedure>,
    pub(crate) registrations: Vec<Registration>,
    pub(crate) refused: Option<ProgrammerError>,
}

/// Registers a batch in `resolvers`, declared to the router's `metrics`, whole or not at all: each
/// refusal comes in the order one registered alone would meet it, and leaves both as they were.
//
// ! the batch is lent, so that a handler refused, or registered once disposed, is dropped by the
// caller with no lock held: its drop is the application's code, which may register
pub(crate) fn register_all(
    resolvers: &Resolvers,
    (batch, (metrics, disposal)): (&Batch, (Option<&RouterMetrics>, &Disposal)),
) -> Result<Option<DeclaredSeries>, ProgrammerError> {
    // ! the table's lock, then the registry's, both held to the end: nothing registers between the
    // last check and the first insertion
    let mut registered = locked(resolvers);
    let declared = declare(batch, (&registered, metrics.map(RouterMetrics::declaring)))?;
    // ! the mark read under the table's lock, which the dispose's job takes after it
    let is_disposed = disposal.is_set();

    for (at, Registration { procedure, handler }) in batch.registrations.iter().enumerate() {
        registered.insert(
            (procedure.service_id, procedure.procedure_id),
            Registered {
                handler: (!is_disposed).then(|| Arc::clone(handler)),
                series: declared
                    .as_ref()
                    .and_then(|declared| declared.resolvers.get(at))
                    .cloned(),
            },
        );
    }

    drop(registered);

    Ok(declared)
}

// the series of a batch, each of its members judged against the resolvers registered, those before it
// in the batch and the registry: one refused withdraws them all
fn declare(
    batch: &Batch,
    (registered, mut declaring): (&BTreeMap<(u16, u16), Registered>, Option<Declaring<'_>>),
) -> Result<Option<DeclaredSeries>, ProgrammerError> {
    let mut given = BTreeSet::new();

    for procedure in &batch.requesters {
        if let Some(declaring) = &mut declaring {
            declaring.requester(procedure)?;
        }
    }

    for Registration { procedure, handler } in &batch.registrations {
        let address = (procedure.service_id, procedure.procedure_id);

        if handler.maximum_payload_bytes == Some(0) {
            return Err(ProgrammerError::new(format!(
                "{}'s payload limit is a whole number above 0, not 0",
                procedure.procedure_name
            )));
        }

        if registered.contains_key(&address) || !given.insert(address) {
            return Err(ProgrammerError::new(format!(
                "{} is already a registered resolver",
                procedure.procedure_name
            )));
        }

        // declared as it is registered: one the registry refuses is not registered either
        if let Some(declaring) = &mut declaring {
            declaring.resolver(procedure, handler.notifies)?;
        }
    }

    if let Some(refused) = &batch.refused {
        return Err(refused.clone());
    }

    Ok(declaring.map(Declaring::keep))
}

/// Rejects what waits for an answer — from `handle` only, when given — saying `reason`, forgets
/// the calls the connection opened, the call ids it reserved, and the session announced to it;
/// then the signal of each call it opened is aborted.
pub(crate) fn reject_pending<S: Side>(
    state: &mut S,
    (reason, handle): (&str, Option<&ConnectionHandle>),
) {
    // its transfers first, waiting or admitted, so the budget they give back admits no opening
    // about to go; the openings of other connections it admits are credited (spec 12.10)
    let admitted = state.core().receivings.close_all(handle);

    admit(state, admitted);

    let core = state.core();

    core.sendings.close_all(handle);
    core.receiving_requests.retain(|_, (dispatch, _)| {
        handle.is_some_and(|handle| *handle != dispatch.connection_handle)
    });

    let rejected = crate::router::requester::take_all(state, handle);
    let core = state.core();

    core.announcements.forget(handle);

    // ! the calls it answers taken last, each counted closed once all are out
    let mut taken = core.answering.take_all(handle);

    // * a resolver queued never runs; each still running, its call answered or not, is told by its
    // call's signal, and counts side-wide until it settles (spec 9.10)
    for (_, answering) in &taken {
        if answering.run.end() {
            core.answering.outlive_closed(answering.dispatched);
        }
    }

    let outliving = core.answering.close_outliving(handle);

    // * each call counted reads its clock at its own end gate, and one not counted reads none
    // (spec/debugging.md 3.1, 3.3)
    for (_, answering) in &mut taken {
        answering.end(CallEnding::Closed, || core.now());
    }

    // then each call waiting settled, and each signal aborted, application code last
    for request in rejected {
        crate::router::requester::disconnect(state, (request, reason));
    }

    for (_, answering) in taken {
        answering
            .signal
            .abort(SignalReason::Disconnected(reason.to_owned()));
    }

    for signal in outliving {
        signal.abort(SignalReason::Disconnected(reason.to_owned()));
    }
}

/// The calls of a router whose owner ends on a job that panicked, once [`RouterCore::mark_ended`]
/// marked it: each it waits on failed now, with that panic for its reason, the signal of each it
/// answers aborted alike.
pub(crate) fn end<S: Side>(state: &mut S, panicked: &Panicked) {
    // ! called last of what tells anything: a clock may panic as it cancels their timers, and
    // nothing after it would run
    let taken = Taken::of(state);

    reject_pending(state, (&panicked.to_string(), None));
    drop(taken);
}

// * a router's state, as its owner ends on a job that panicked: its side's way, then what that
// deferred (decision 0044)
impl<S: Side> Owned for S {
    fn on_panic(&mut self, panicked: &(dyn core::any::Any + Send)) {
        self.ended(&panicked_of(("a turn of the router's", panicked)));
    }

    fn deferred(&mut self) -> Option<Job<Self>> {
        self.core().deferral.next()
    }
}

/// Rejects what still waits, aborts the signal of each call it still answers, and sends nothing
/// more: the cancels a dispose still owes go ahead of it.
pub(crate) fn dispose<S: Side>(state: &mut S) {
    state.core().mark_disposed();

    let taken = Taken::of(state);

    reject_pending(state, (&format!("{DISPOSED} before the answer"), None));
    drop(taken);
}

/// Lets go of a disposed router's resolvers as its state goes: its runtime may shut down before the
/// dispose's job ran.
pub(crate) fn gone<S: Side>(state: &mut S) {
    if state.core().disposal.is_set() {
        drop(Taken::of(state));
    }
}

/// Reports what went wrong with no connection, off the owner too.
pub(crate) type Report = Box<dyn Fn(&RouterError) + Send>;

// ! the resolvers of a router disposed, taken out of its table, each address kept: they go as this
// does, so a clock that panics further down the turn keeps none
struct Taken<S: Side> {
    dropping: Option<Dropping>,
    owner: WeakOwner<S>,
}

impl<S: Side> Taken<S> {
    fn of(state: &mut S) -> Self {
        let report = state.reporter();
        let core = state.core();
        let handlers: Vec<_> = locked(&core.resolvers)
            .values_mut()
            .filter_map(|registered| registered.handler.take())
            .collect();

        Self {
            dropping: (!handlers.is_empty()).then_some(Dropping { handlers, report }),
            owner: core.owner.clone(),
        }
    }
}

impl<S: Side> Drop for Taken<S> {
    fn drop(&mut self) {
        let Some(dropping) = self.dropping.take() else {
            return;
        };

        // * off the owner, on a thread that may block: a drop is the application's code
        self.owner
            .cover(crate::runtime::platform::run_blocking(move || {
                drop(dropping);
            }));
    }
}

// ! its drop is the work: a runtime that shuts down drops the closure that holds it unrun
struct Dropping {
    handlers: Vec<Arc<Handler>>,
    report: Report,
}

impl Drop for Dropping {
    fn drop(&mut self) {
        for handler in core::mem::take(&mut self.handlers) {
            if let Err(panicked) = caught(("a resolver let go", || drop(handler))) {
                (self.report)(&panicked.into());
            }
        }
    }
}

// a timer armed, or none for one its clock refuses, reported with its connection: what it was to
// bound is its caller's to end (decision 0011)
pub(crate) fn timer_of<S: Side>(
    state: &mut S,
    (armed, connection): (Result<Arc<dyn Timer>, ProgrammerError>, &ConnectionHandle),
) -> Option<Arc<dyn Timer>> {
    armed
        .map_err(|error| state.report(reported_call(CallError::Refused(error)), connection))
        .ok()
}

/// Sends a notification to one subscription, counted: sent once its transport has it, whatever the
/// transport does with it after; failed when it could not be handed to it.
pub(crate) fn send_notification<S: Side>(
    state: &mut S,
    ((payload, call, series), done): (
        (
            Bytes,
            CallAddress,
            Option<crate::debug::metrics::NotificationSeries>,
        ),
        Option<Responded<S>>,
    ),
) {
    let handed = Arc::new(Mutex::new(false));
    let mut options = Deliver::to(&call.connection_handle);
    let (on_handed, on_then) = (Arc::clone(&handed), handed);
    let (sent_series, failed_series) = (series.clone(), series);

    options.on_hand_off = Some(Box::new(move |_state: &mut S| {
        *locked(&on_handed) = true;

        if let Some(series) = &sent_series {
            series.sent();
        }
    }));
    options.then = Some(Box::new(
        move |state: &mut S, outcome: Result<(), CallError>| {
            // ! handed to its transport, and refused by it after, it keeps its count as sent
            if outcome.is_err()
                && !*locked(&on_then)
                && let Some(series) = &failed_series
            {
                series.failed();
            }

            if let Some(done) = done {
                done(state, outcome);
            }
        },
    ));
    deliver(
        state,
        (
            Envelope::Notification {
                header: NotificationHeader {
                    call_id: call.call_id,
                },
                payload,
            },
            options,
        ),
    );
}
