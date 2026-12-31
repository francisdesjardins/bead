//! The server side of a router (spec 9 to 14): a connection's requests go to the resolvers
//! registered; a request of the router's own goes to the connection its options name, on an even call
//! id; a notification goes to each connection subscribed, paced where its request asked; a request
//! that names a destination goes on through the relay.

use core::fmt;
use core::future::Future;
use core::pin::Pin;
use core::task::{Context, Poll};
use core::time::Duration;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex, Weak};

use bytes::Bytes;
use tokio::runtime::Handle;
use tokio::sync::oneshot;

use crate::credentials::authentications::{
    Authenticated, Verified, authenticate, authenticated_of,
};
use crate::credentials::call_session::{
    Carriage, connection_session_of, presented_credential_of, uncarried_of,
};
use crate::credentials::session_token::SessionToken;
use crate::credentials::{
    CredentialRequest, CredentialResolver, Credentials, assert_limits_hold_jwt, takes_jwt,
};
use crate::debug::metrics::{
    DeclaredSeries, MetricsRegistry, NotificationSeries, ProcedureSeries, RouterMetrics,
};
use crate::debug::{DebugDirection, TracedEnvelope};
use crate::envelope::constants::{CredentialScheme, ProtocolCode, RouterSide, SESSION_TOKEN_BYTES};
use crate::envelope::{
    Credential, CreditHeader, Envelope, EnvelopeHeader, FailureHeader, FailureRecord, RequestHeader,
};
use crate::failures::errors::{CallError, ProgrammerError};
use crate::failures::failure::{Failure, ProcedureAddress};
use crate::notifications::{
    NotificationKey, NotificationManager, PacingLimitsOptions, PacingOutcome, SubscribingCall,
    Subscription, pacing_limits_of,
};
use crate::router::core::{
    Batch, BeforeAnswer, CallAnswer, CallSignal, Core, Dispatch, Disposal, Handler, Registration,
    Resolution, Resolved, Resolvers, Responded, SessionRequest as CoreSessionRequest, Side, Undo,
    Unresolved, answer_in_place, is_answering, reported, reported_call,
};
use crate::router::intake::Intake;
use crate::router::requester::CoreRequest;
use crate::router::types::{
    AccessRefusal, BoxFuture, CallAddress, CallSession, ConnectionHandle, Gauges,
    IntakeLimitsOptions, NotifyRequest, PresentedSession, Recipients, RequestCredential,
    RouterActivity, RouterAnswer, RouterError, RouterLimits, RouterLimitsOptions, RouterRequest,
    RouterResult, SessionIdentifier, Signal, Subscriber, SubscriberFilter, TransportMessage,
    intake_limits_of, limits_of,
};
use crate::runtime::clock::{SharedClock, Timer};
use crate::runtime::duration::{LONGEST_TIMER, hold};
use crate::runtime::lock::locked;
use crate::runtime::ordered::Ordered;
use crate::runtime::owner::{Owner, WeakOwner};
use crate::service::identity::{
    DeclarationWay, Procedure, check_declaration, check_procedure_kind,
};
use crate::transport::{
    Listened, ListenerId, Listeners, Panicked, Sent, ServerListener, ServerTransport, caught,
    caught_future,
};

// the failure of a subscription its credential's session ends
const CREDENTIAL_SESSION_ENDED: &str = "its credential's session ended";

#[cfg(test)]
#[path = "tests/server_places.rs"]
mod tests;

#[cfg(test)]
#[path = "tests/server_credential_sessions.rs"]
mod credential_tests;

/// What hears what a server's router reports: an error, and the connection it came with.
pub type ErrorListener = Arc<dyn Fn(&RouterError, Option<&ConnectionHandle>) + Send + Sync>;

/// What hears each envelope a server's router sends or takes, its header redacted.
pub type EnvelopeListener = Arc<dyn Fn(DebugDirection, &TracedEnvelope) + Send + Sync>;

/// What hears each access a server's router refuses (spec 13.12).
pub type RefusalListener = Arc<dyn Fn(&AccessRefusal) + Send + Sync>;

/// What hears what a server's router did on a connection.
pub type ActivityListener = Arc<dyn Fn(RouterActivity, &ConnectionHandle) + Send + Sync>;

/// What supplies a connection's current token for an answer or an OPAQUE command.
pub type SessionTokenProvider =
    Arc<dyn Fn(&ConnectionHandle) -> Result<Option<SessionToken>, RouterError> + Send + Sync>;

/// Resolves a connection's session for NONE or OPAQUE in the request's turn, before admission.
/// The header and signal belong to the call; no transport credential is handed to it.
pub type SessionOf = Arc<
    dyn Fn(&SessionRequest<'_>, &Signal) -> Result<Option<CallSession>, RouterError> + Send + Sync,
>;

/// A connection's request as its session provider reads it, without a transport credential.
#[derive(Debug)]
#[non_exhaustive]
pub struct SessionRequest<'a> {
    /// The client's address read for this request, when its transport knows it (spec 15.1).
    pub client_address: Option<&'a crate::ClientAddress>,
    /// The connection the request comes from.
    pub connection_handle: &'a ConnectionHandle,
    /// Its request header, before its credential is resolved.
    pub header: &'a RequestHeader,
}

/// How a server's router is built, beyond its transport.
#[derive(Clone, Default)]
#[non_exhaustive]
pub struct RouterServerOptions {
    /// The clock it runs on: its transport's, which one given must be.
    pub clock: Option<SharedClock>,
    /// The runtime its owner runs on: the current one when none. Its timers run on its clock, its
    /// transport's, so on the runtime that clock arms on.
    pub runtime: Option<Handle>,
    /// How much it reads, writes and holds.
    pub limits: Option<RouterLimitsOptions>,
    /// The last call id it draws, of its own parity: its whole range when none.
    pub last_call_id: Option<u32>,
    /// What it counts its calls into.
    pub metrics_registry: Option<MetricsRegistry>,
    /// What a paced subscription queues at most.
    pub pacing: Option<PacingLimitsOptions>,
    /// What it holds of each connection untaken, past which it pauses that connection (spec
    /// 15.12): [`crate::INTAKE_DEFAULTS`] where it says nothing.
    pub intake: Option<IntakeLimitsOptions>,
    /// What resolves a `JWT` and an `ELSEWHERE`.
    pub credentials: Option<Credentials>,
    /// Resolves NONE and OPAQUE synchronously; the server's session manager supplies it when none.
    pub session_of: Option<SessionOf>,
    /// The connection's token: the server's session manager supplies it when none is given.
    pub session_token_of: Option<SessionTokenProvider>,
    /// Its relay's options.
    pub relay: Option<crate::router::relay::RelayOptions>,
}

impl fmt::Debug for RouterServerOptions {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RouterServerOptions")
            .field("limits", &self.limits)
            .field("credentials", &self.credentials)
            .finish_non_exhaustive()
    }
}

// ── The credentials' sessions a server's connections keep ─────────────────────────────────

// a credential's session a connection keeps (spec 13.10): its calls, the timer toward its end, how
// many times it was timed, and what the call that gives it its data presented. ! that call's session
// is held at the end kept, the later of those its calls resolved to: a filter reads it as it is
#[derive(Debug)]
pub(crate) struct Kept {
    pub(crate) id: u64,
    pub(crate) calls: Vec<u32>,
    pub(crate) presented: PresentedSession,
    pub(crate) timer: Option<Arc<dyn Timer>>,
    pub(crate) timing: u64,
}

impl Kept {
    fn end(&self) -> Option<i64> {
        self.presented.session.end
    }
}

// ── Subscription places ──────────────────────────────────────────────────────────────────

// a call answered while another holds its place
#[derive(Debug, Clone)]
pub(crate) struct Waiting {
    call: SubscribingCall,
    procedure: ProcedureAddress,
}

/// What a server's router holds, in its owner.
pub(crate) struct ServerState {
    pub(crate) core: Core<Self>,
    #[cfg(test)]
    pub(crate) transmit_probe: Option<crate::testing::scripted::ServerTransmitProbe>,
    // ! its transport and its bridge held weakly: the transport holds the bridge, which holds the
    // owner, so a strong edge back would keep the owner of its own (decision 0044); the handle holds
    // the transport strongly, so it goes only once nothing holds the router
    transport: Weak<dyn ServerTransport>,
    // whether its transport names the procedures a connection takes, asked once as it is built:
    // its transport is asked of each request that names no destination then, never otherwise
    names_procedures: bool,
    pub(crate) listener: Option<Weak<dyn ServerListener>>,
    // the router's own under a server, which its own dispose takes off
    own: Option<Weak<dyn ServerListener>>,
    // the connections told closed as the server's listener is taken off
    leaving: Leaving,
    // what each connection's transport handed it that no turn took yet, its bridge's count, which
    // its end resumes (decision 0046)
    intake: Arc<Intake>,
    // the connections it follows, in the order it heard of them
    pub(crate) connections: Ordered<ConnectionHandle, ()>,
    pub(crate) credentials: CredentialResolver,
    pub(crate) notifications: NotificationManager,
    // by connection, the calls subscribed that their answer still has to settle, and for each holder
    // in flight the first call answered meanwhile for its place
    pub(crate) in_flight: Ordered<ConnectionHandle, Vec<u32>>,
    pub(crate) waiting: Ordered<ConnectionHandle, Ordered<u32, Waiting>>,
    // by connection, then by the key the identifier gives
    pub(crate) kept: Ordered<ConnectionHandle, Ordered<String, Kept>>,
    // the session each connection authenticated, held or ended: its identifier outlives it
    pub(crate) authenticated: Ordered<ConnectionHandle, Authenticated>,
    // the request of each paced subscription its resolver subscribed in flight
    pub(crate) requests: BTreeMap<(ConnectionHandle, u32), Arc<Dispatch>>,
    pub(crate) notifyings: Arc<Mutex<BTreeMap<ProcedureAddress, NotificationSeries>>>,
    pub(crate) relay: crate::router::relay::Relay,
    pub(crate) listeners: Arc<ServerListeners>,
    pub(crate) facade: Option<crate::server::Facade>,
    session_of: Option<SessionOf>,
    session_token_of: Option<SessionTokenProvider>,
}

impl Drop for ServerState {
    fn drop(&mut self) {
        crate::router::core::gone(self);
    }
}

impl fmt::Debug for ServerState {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ServerState")
            .field("connections", &self.connections.len())
            .finish_non_exhaustive()
    }
}

/// The listeners of a server's router.
#[derive(Default)]
pub(crate) struct ServerListeners {
    pub(crate) error: Listened<ErrorListener>,
    pub(crate) debug: Listened<EnvelopeListener>,
    pub(crate) access_refused: Listened<RefusalListener>,
    pub(crate) activity: Listened<ActivityListener>,
}

impl fmt::Debug for ServerListeners {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ServerListeners")
            .finish_non_exhaustive()
    }
}

impl ServerListeners {
    // each listener within a guard (spec 9.0): what one panics is reported, and the others heard
    fn guarded<L: ?Sized, C: Fn(&L)>(
        &self,
        (listeners, call): (&Listeners<L>, C),
        handle: Option<&ConnectionHandle>,
    ) {
        listeners.each((call, |error| self.report(&error, handle)));
    }

    pub(crate) fn report(&self, error: &RouterError, handle: Option<&ConnectionHandle>) {
        for listener in self.error.all() {
            // ! a listener of errors that panics would loop: its panic is dropped (spec 15.1)
            caught(("a listener", || listener(error, handle))).ok();
        }
    }
}

impl Side for ServerState {
    fn core(&mut self) -> &mut Core<Self> {
        &mut self.core
    }

    fn credential_schemes(&self) -> Vec<CredentialScheme> {
        self.credentials.schemes()
    }

    fn activity(&mut self, activity: RouterActivity, connection_handle: &ConnectionHandle) {
        let listeners = Arc::clone(&self.listeners);

        listeners.guarded(
            (
                &listeners.activity,
                |listener: &(dyn Fn(RouterActivity, &ConnectionHandle) + Send + Sync + 'static)| {
                    listener(activity, connection_handle);
                },
            ),
            Some(connection_handle),
        );
    }

    // a request of the peer's on a subscription's call id would answer that subscription
    fn is_call_id_in_use(&self, call_id: u32, connection_handle: &ConnectionHandle) -> bool {
        self.notifications.has(call_id, connection_handle)
    }

    fn handler_of_destination(&mut self, destination_id: u32) -> Option<Arc<Handler>> {
        crate::router::relay::handler_of(self, destination_id)
    }

    fn is_two_way(&self, connection_handle: &ConnectionHandle) -> Option<bool> {
        self.said((connection_handle, |transport: &dyn ServerTransport| {
            transport.is_two_way(connection_handle)
        }))
    }

    fn takes_procedure(
        &self,
        connection_handle: &ConnectionHandle,
        address: ProcedureAddress,
    ) -> Option<bool> {
        if !self.names_procedures {
            return Some(true);
        }

        self.said((connection_handle, |transport: &dyn ServerTransport| {
            transport.takes_procedure(connection_handle, address)
        }))
    }

    fn before_answer(&mut self, answer: BeforeAnswer) -> Option<Undo<Self>> {
        let BeforeAnswer {
            connection_handle,
            header,
            is_failure,
            handler,
            presented,
            is_past_session,
        } = answer;
        let call_id = header.call_id;

        // a call in flight whose credential's session ended meanwhile keeps it anew as its answer
        // subscribes it, once that answer went; a connection's own is ended by `is_past_session`
        if !is_failure
            && let Some(presented) = presented
                .clone()
                .filter(|presented| !presented.is_authentication)
        {
            let handle = Arc::clone(&connection_handle);

            self.core.later(move |state: &mut Self| {
                held(state, (call_id, &handle, &presented));
            });
        }

        let procedure = ProcedureAddress {
            service_id: header.service_id,
            procedure_id: header.procedure_id,
        };
        let series = self.series_of_procedure(procedure);
        let notifies = header.opens_subscription
            && handler.is_some_and(|handler| handler.notifies)
            && self.connections.contains_key(&connection_handle);

        settle_place(
            self,
            (
                (
                    SubscribingCall {
                        call_id,
                        connection_handle,
                        presented,
                        paced: header.paced,
                        series,
                    },
                    is_past_session,
                ),
                (is_failure, notifies, procedure),
            ),
        )
    }

    // an answer of a session that ended leaves no subscription: its failure goes right behind it,
    // and its place to the call that waited on it
    fn answered_past_session(&mut self, dispatch: &Dispatch) {
        let call = CallAddress {
            connection_handle: Arc::clone(&dispatch.connection_handle),
            call_id: dispatch.header.call_id,
        };
        let series = self
            .notifications
            .series_of(call.call_id, &call.connection_handle)
            .or_else(|| {
                self.waiting
                    .get(&call.connection_handle)?
                    .values()
                    .find(|successor| successor.call.call_id == call.call_id)?
                    .call
                    .series
                    .clone()
            });

        if !holds_or_waits(self, &call) {
            return;
        }

        let failure = if self.authenticated.contains_key(&call.connection_handle) {
            self.core
                .failure(ProtocolCode::SESSION_REQUIRED)
                .saying(CREDENTIAL_SESSION_ENDED)
        } else {
            connection_session_ended(self)
        };

        leave_waiting(self, &call);
        end_subscription(self, (call.clone(), series, failure));

        let successor = take_waiting(self, &call);

        hand_over(self, (successor, &call.connection_handle));
    }

    // a cancel takes away what its call subscribed, established or still in flight
    fn on_cancel(&mut self, call_id: u32, connection_handle: &ConnectionHandle) {
        cancel_place(
            self,
            &CallAddress {
                connection_handle: Arc::clone(connection_handle),
                call_id,
            },
        );
    }

    fn sends_notifications(&self) -> bool {
        true
    }

    // a credit lets go what the subscription queued; one for a subscription gone may have crossed
    // its end, and is dropped in silence
    fn on_subscription_credit(
        &mut self,
        header: &CreditHeader,
        connection_handle: &ConnectionHandle,
    ) {
        let released = self
            .notifications
            .pacing_of(header.call_id, connection_handle)
            .map_or_default(|pacing| pacing.credit(header.credit_end));

        for payload in released {
            send_notification(
                self,
                (
                    payload,
                    CallAddress {
                        connection_handle: Arc::clone(connection_handle),
                        call_id: header.call_id,
                    },
                ),
            );
        }
    }

    fn is_tracing(&self) -> bool {
        !self.listeners.debug.is_empty()
    }

    fn trace(
        &mut self,
        direction: DebugDirection,
        (connection_handle, header): (&ConnectionHandle, &EnvelopeHeader),
    ) {
        let listeners = Arc::clone(&self.listeners);
        let traced = TracedEnvelope::new(connection_handle, header);

        listeners.guarded(
            (
                &listeners.debug,
                |listener: &(dyn Fn(DebugDirection, &TracedEnvelope) + Send + Sync + 'static)| {
                    listener(direction, &traced);
                },
            ),
            Some(connection_handle),
        );
    }

    fn report(&mut self, error: RouterError, connection_handle: &ConnectionHandle) {
        self.listeners.report(&error, Some(connection_handle));
    }

    fn reporter(&self) -> crate::router::core::Report {
        let listeners = Arc::clone(&self.listeners);

        Box::new(move |error| listeners.report(error, None))
    }

    // ! the application's transport, asked within the turn, its close waited on off the owner: what
    // it panics is reported with its connection (spec 15.1)
    fn close(&mut self, connection_handle: &ConnectionHandle) {
        let Some(transport) = self.transport() else {
            return;
        };

        match caught(("a transport", || transport.close(connection_handle))) {
            Ok(closing) => {
                let owner = self.core.owner.clone();
                let handle = Arc::clone(connection_handle);

                self.core.owner.cover(async move {
                    if let Err(panicked) = caught_future(("a transport", closing)).await {
                        owner.offer(Box::new(move |state: &mut Self| {
                            state.report(panicked.into(), &handle);
                        }));
                    }
                });
            }
            Err(panicked) => self.report(panicked.into(), connection_handle),
        }
    }

    // ! the application's transport, called within the turn: what it panics is its throw, the
    // transport's error, as the other sides' writers take a send that throws (spec 15.1)
    fn transmit(
        &mut self,
        message: TransportMessage,
        connection_handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        let transport = self
            .transport()
            .ok_or_else(crate::router::core::transport_gone)?;

        #[cfg(test)]
        if let Some(probe) = &self.transmit_probe {
            probe(self, connection_handle);
        }

        caught(("a transport", || transport.send(message, connection_handle)))
            .unwrap_or_else(|panicked| Err(panicked.into()))
    }

    // the panic told, its transport let go of, a server's too, since its owner runs no later job,
    // then its calls failed with that panic, and the rest let go of as its dispose does.
    // ! what its transport panicked with is told here and kept nowhere: the disposes to come give
    // none
    fn ended(&mut self, panicked: &Panicked) {
        self.core.mark_ended();
        self.listeners.report(&panicked.clone().into(), None);
        resume(self);

        // * tried a last time where a dispose met a panic, which that dispose gives
        for unlistened in [unlisten(self), unlisten_own(self)] {
            if let Err(panicked) = unlistened
                && self.core.disposal.outcome().is_ok()
            {
                self.listeners.report(&panicked.into(), None);
            }
        }

        crate::router::core::end(self, panicked);
        dispose(self);
    }

    fn is_telling_refusals(&self) -> bool {
        !self.listeners.access_refused.is_empty()
    }

    // * told within a guard (spec 15.1): what a listener panics is reported with the connection
    fn tell_refusal(&mut self, refusal: AccessRefusal) {
        let listeners = Arc::clone(&self.listeners);
        let handle = Arc::clone(&refusal.connection_handle);

        listeners.guarded(
            (
                &listeners.access_refused,
                |listener: &(dyn Fn(&AccessRefusal) + Send + Sync + 'static)| {
                    listener(&refusal);
                },
            ),
            Some(&handle),
        );
    }

    fn session_of(&mut self, request: &CoreSessionRequest, signal: &Signal) -> Resolution {
        let handle = &request.connection_handle;
        let header = &request.carried.header;
        let credential = header.credential.clone();

        if let Some(CredentialScheme::JWT | CredentialScheme::ELSEWHERE) =
            credential.as_ref().map(Credential::scheme)
        {
            let audiences = header
                .destination_id
                .map(|_| crate::router::relay::audiences(&self.relay));

            return Resolution::Later(self.credentials.resolve((
                CredentialRequest {
                    audiences,
                    client_address: request.client_address.clone(),
                    credential: credential.unwrap_or(Credential::None),
                    transport_credential: request.carried.transport_credential.clone(),
                },
                signal.token().clone(),
            )));
        }

        // the protocol's own calls run in no session
        if header.service_id == 0 {
            return Resolution::Now(Ok(Resolved::None));
        }

        // once its connection authenticated, that session is the connection's, and none once ended
        if self.authenticated.contains_key(handle) {
            let held = authenticated_of(self, handle).filter(|held| match &credential {
                None => true,
                Some(Credential::Opaque(presented)) => held.token.is(presented),
                Some(_) => false,
            });

            return Resolution::Now(Ok(match held {
                Some(held) => Resolved::Authenticated(held.presented.clone()),
                None if credential.is_some() => Resolved::Refused("session".to_owned()),
                None => Resolved::None,
            }));
        }

        let session = if let Some(provider) = &self.session_of {
            match caught(("a session provider", || {
                provider(
                    &SessionRequest {
                        client_address: request.client_address.as_ref(),
                        connection_handle: handle,
                        header,
                    },
                    signal,
                )
            }))
            .unwrap_or_else(|panicked| Err(panicked.into()))
            {
                Ok(session) => session,
                Err(error) => return Resolution::Now(Err(Unresolved::Other(Arc::new(error)))),
            }
        } else {
            crate::server::sessions_of(self).and_then(|sessions| {
                connection_session_of(
                    credential.as_ref(),
                    (sessions.token_of(handle).as_ref(), sessions.data_of(handle)),
                )
            })
        };

        // an OPAQUE no session holds on its connection is refused for its session
        Resolution::Now(Ok(match session {
            Some(session) => Resolved::Session(session),
            None if matches!(credential, Some(Credential::Opaque(_))) => {
                Resolved::Refused("session".to_owned())
            }
            None => Resolved::None,
        }))
    }

    fn session_token_of(
        &mut self,
        connection_handle: &ConnectionHandle,
    ) -> Result<Option<SessionToken>, RouterError> {
        if self.authenticated.contains_key(connection_handle) {
            return Ok(authenticated_of(self, connection_handle).map(|held| held.token));
        }

        if let Some(provider) = &self.session_token_of {
            return caught(("a session token provider", || provider(connection_handle)))
                .unwrap_or_else(|panicked| Err(panicked.into()));
        }
        Ok(crate::server::sessions_of(self)
            .and_then(|sessions| sessions.token_of(connection_handle)))
    }

    fn subscribe(&mut self, dispatch: &Arc<Dispatch>) -> Result<u32, CallError> {
        subscribe(self, dispatch)
    }

    // ! the verifier runs in a task of its own, a turn awaiting nothing; what it settles to is taken
    // and answered in one turn, so a cancel falls before both or after both
    fn protocol_request(&mut self, dispatch: Arc<Dispatch>, payload: Bytes) {
        let token = crate::envelope::authenticate::access_token_of(&payload).map(str::to_owned);
        let Some(token) = token else {
            let failure = self
                .core
                .failure(ProtocolCode::PAYLOAD_UNDECODABLE)
                .saying("not a bearer token".to_owned());

            return crate::router::core::refuse(self, (failure, &dispatch));
        };
        let Some(signal) = crate::router::core::signal_of(self, &dispatch) else {
            return;
        };
        let owner = self.core.owner.clone();
        let verifying = self.credentials.resolve_access_token((
            crate::AccessTokenVerificationRequest {
                token,
                client_address: dispatch.client_address.clone(),
            },
            signal.token().clone(),
        ));

        dispatch.run.start();
        self.core.owner.cover(async move {
            let resolved = verifying.await;

            owner.offer(Box::new(move |state: &mut Self| {
                if dispatch.run.settle() {
                    crate::router::core::settle_resolver(state, &dispatch);
                }

                if signal.is_aborted() {
                    return;
                }

                let handle = Arc::clone(&dispatch.connection_handle);
                let refused = match resolved {
                    Ok(Resolved::Session(session)) => {
                        match authenticate(
                            state,
                            (
                                &handle,
                                Verified {
                                    number: dispatch.id,
                                    session,
                                },
                            ),
                        ) {
                            Ok(left) => {
                                return crate::router::core::respond(
                                    state,
                                    (
                                        RouterAnswer::Result(Bytes::copy_from_slice(&left)),
                                        dispatch,
                                        None,
                                    ),
                                );
                            }
                            Err((failure, reason)) => (failure, reason.to_owned()),
                        }
                    }
                    Ok(resolved) => (
                        state
                            .core
                            .failure(ProtocolCode::SESSION_REQUIRED)
                            .saying("the credential does not hold".to_owned()),
                        if let Resolved::Refused(reason) = resolved {
                            reason
                        } else {
                            "verifier".to_owned()
                        },
                    ),
                    Err(Unresolved::Capacity(error)) => {
                        state.report(RouterError::Other(Arc::new(error)), &handle);
                        return;
                    }
                    Err(Unresolved::Other(error)) => {
                        state.report(RouterError::Other(error), &handle);
                        let failure = state.core.failure(ProtocolCode::PROCEDURE_FAILED);
                        return crate::router::core::refuse(state, (failure, &dispatch));
                    }
                };
                let code = refused.0.code().get();

                crate::router::core::refuse(state, (refused.0, &dispatch));
                crate::router::core::tell_refused(
                    state,
                    (
                        &dispatch,
                        code,
                        crate::router::core::ToldBy::reason(Some(refused.1)),
                        crate::router::types::AccessRefusalStage::Credential,
                    ),
                );
            }));
        });
    }

    fn resolved(
        &mut self,
        presented: PresentedSession,
        connection_handle: &ConnectionHandle,
    ) -> (Arc<CallSession>, Option<PresentedSession>) {
        resolved_session(self, (presented, connection_handle))
    }
}

impl ServerState {
    /// Its transport, while something holds it: its handle, or the application.
    pub(crate) fn transport(&self) -> Option<Arc<dyn ServerTransport>> {
        self.transport.upgrade()
    }

    // what its transport says, asked within the turn, false for one gone; none for one that panics,
    // reported with the connection
    fn said<A: FnOnce(&dyn ServerTransport) -> bool>(
        &self,
        (connection_handle, ask): (&ConnectionHandle, A),
    ) -> Option<bool> {
        self.says(ask)
            .map_err(|panicked| {
                self.listeners
                    .report(&panicked.into(), Some(connection_handle));
            })
            .ok()
    }

    /// What its transport says as `ask` asks it, false for one gone, or what it panicked with, its
    /// caller's to report.
    pub(crate) fn says<A: FnOnce(&dyn ServerTransport) -> bool>(
        &self,
        ask: A,
    ) -> Result<bool, Panicked> {
        self.transport().map_or(Ok(false), |transport| {
            caught(("a transport", || ask(&*transport)))
        })
    }

    // the series a subscription of `procedure` counts into, as it subscribes
    fn series_of_procedure(&self, procedure: ProcedureAddress) -> Option<NotificationSeries> {
        self.core.metrics.as_ref()?;
        locked(&self.notifyings).get(&procedure).cloned()
    }
}

// ── Notifications, tracked: a credential's session kept from its first subscription to its last ──

fn register_tracked(
    state: &mut ServerState,
    (procedure, call): (ProcedureAddress, &SubscribingCall),
) -> Result<u32, ProgrammerError> {
    let call_id = state.notifications.register(procedure, call)?;

    if let Some(presented) = &call.presented
        && !presented.is_authentication
    {
        keep(state, (call_id, &call.connection_handle, presented));
    }

    Ok(call_id)
}

fn unregister_tracked(
    state: &mut ServerState,
    (call_id, handle): (u32, &ConnectionHandle),
) -> Option<u32> {
    let subscription = state.notifications.unregister(call_id, handle)?;

    release(state, (call_id, &subscription.session_key, handle));

    Some(call_id)
}

fn clean_tracked(state: &mut ServerState, handle: &ConnectionHandle) {
    state.notifications.clean(handle);

    if let Some(sessions) = state.kept.remove(handle) {
        for (_, mut session) in sessions.into_iter_entries() {
            if let Some(timer) = session.timer.take() {
                timer.cancel();
            }
        }
    }
}

trait IntoEntries<K, V> {
    fn into_iter_entries(self) -> Vec<(K, V)>;
}

impl<K: Eq + core::hash::Hash + Clone, V> IntoEntries<K, V> for Ordered<K, V> {
    fn into_iter_entries(mut self) -> Vec<(K, V)> {
        self.drain().collect()
    }
}

// ── Credential sessions ─────────────────────────────────────────────────────────────────────

fn later_of(first: Option<i64>, second: Option<i64>) -> Option<i64> {
    first.zip(second).map(|(first, second)| first.max(second))
}

pub(crate) fn wall_milliseconds(state: &ServerState) -> i64 {
    crate::runtime::clock::milliseconds_since_epoch(state.core.clock.wall())
}

// the session kept under `key`, while it is still the one timed as `timing` says
fn timed_as<'state>(
    state: &'state ServerState,
    ((handle, key), (id, timing)): ((&ConnectionHandle, &String), (u64, u64)),
) -> Option<&'state Kept> {
    state
        .kept
        .get(handle)
        .and_then(|sessions| sessions.get(key))
        .filter(|session| session.id == id && session.timing == timing)
}

// * the wall clock read again, never counted down: the time left to `next` ends the session, or arms
// the timer toward it. Gives whether the session took that end: a renewal whose timer the clock
// refuses does not
pub(crate) fn time(
    state: &mut ServerState,
    ((handle, key), next): ((&ConnectionHandle, &String), Option<i64>),
) -> bool {
    timed(state, (((handle, key), next), false))
}

// as `time`; an authentication's sooner end is never left to the timer of the later one
fn timed(
    state: &mut ServerState,
    (((handle, key), next), is_authentication): (((&ConnectionHandle, &String), Option<i64>), bool),
) -> bool {
    let Some((held, id, timing)) = state
        .kept
        .get(handle)
        .and_then(|sessions| sessions.get(key))
        .map(|session| (session.end(), session.id, session.timing.saturating_add(1)))
    else {
        return false;
    };
    // * read only for a session that ends (spec/debugging.md 3.1)
    let remaining = next
        .map(|end| end.saturating_sub(wall_milliseconds(state)))
        .and_then(|remaining| u64::try_from(remaining).ok())
        .filter(|&remaining| remaining > 0);
    let (timed_handle, timed_key) = (Arc::clone(handle), key.clone());
    let mut timer = None;

    // ! armed before the one it replaces is let go of (decision 0011)
    if let Some(remaining) = remaining {
        let delay = Duration::from_millis(remaining).min(LONGEST_TIMER);
        let (timed_handle, timed_key) = (Arc::clone(handle), key.clone());
        let armed = state.core.after(delay, move |state: &mut ServerState| {
            if let Some(session) = timed_as(state, ((&timed_handle, &timed_key), (id, timing))) {
                let end = session.end();

                time(state, ((&timed_handle, &timed_key), end));
            }
        });

        timer = super::core::timer_of(state, (armed, handle));

        if timer.is_none()
            && next != held
            && !(is_authentication && next.unwrap_or(0) < held.unwrap_or(i64::MAX))
        {
            return false;
        }
    }

    // ! ended in a turn of its own, no timer armed: a session kept by a subscribing call ends past
    // that answer; one timed again or forgotten meanwhile ends nothing
    if next.is_some() && timer.is_none() {
        state.core.later(move |state: &mut ServerState| {
            if timed_as(state, ((&timed_handle, &timed_key), (id, timing))).is_some() {
                end_kept(state, (&timed_handle, &timed_key));
            }
        });
    }

    if let Some(session) = state
        .kept
        .get_mut(handle)
        .and_then(|sessions| sessions.get_mut(key))
    {
        if let Some(before) = session.timer.take() {
            before.cancel();
        }

        session.timer = timer;
        session.timing = timing;
        session.presented.session = ending_at(&session.presented.session, next);
    }

    true
}

fn forget_kept(state: &mut ServerState, (handle, key): (&ConnectionHandle, &str)) -> Option<Kept> {
    let sessions = state.kept.get_mut(handle)?;
    let mut session = sessions.remove(&key.to_owned())?;

    if sessions.is_empty() {
        state.kept.remove(handle);
    }

    if let Some(timer) = session.timer.take() {
        timer.cancel();
    }

    Some(session)
}

// ends a session kept: forgotten first, so what its end takes away finds nothing to release
pub(crate) fn end_kept(state: &mut ServerState, (handle, key): (&ConnectionHandle, &str)) {
    if forget_kept(state, (handle, key)).is_some() {
        // one session, one end: its timer's, reached or refused, is its connection's
        if key.is_empty()
            && let Some(held) = state.authenticated.get_mut(handle)
        {
            held.is_ended = true;
            // the calls under way in it end behind their own answers (spec 13.6)
            state.core.answering.end_session(handle);
        }

        let failure = state
            .core
            .failure(ProtocolCode::SESSION_REQUIRED)
            .saying(CREDENTIAL_SESSION_ENDED);

        end_session(state, (handle, key, failure));
    }
}

fn is_jwts(presented: &PresentedSession) -> bool {
    presented.issuer().is_some()
}

// whether `next` gives a session its data in place of `held`: of two `JWT`s, the one that ends last,
// and the one taken last of two that end together; of two `ELSEWHERE`s, the one taken last
fn gives_data(next: &PresentedSession, held: &PresentedSession) -> bool {
    if is_jwts(next) && next.own_end != held.own_end {
        later_of(next.own_end, held.own_end) == next.own_end
    } else {
        next.number > held.number
    }
}

// `session` at `end`: itself when it ends then, and otherwise a copy
fn ending_at(session: &Arc<CallSession>, end: Option<i64>) -> Arc<CallSession> {
    if session.end == end {
        Arc::clone(session)
    } else {
        Arc::new(CallSession {
            end,
            ..CallSession::clone(session)
        })
    }
}

// what a call presented, brought to the session kept, whatever the order resolutions settle in: its
// end the later of the two, timed anew when it moves, and its data one of the two's
pub(crate) fn bring(
    state: &mut ServerState,
    (handle, presented): (&ConnectionHandle, &PresentedSession),
) {
    let key = presented.key();
    let Some(held) = state
        .kept
        .get(handle)
        .and_then(|sessions| sessions.get(&key))
        .map(Kept::end)
    else {
        return;
    };

    // an authentication's session is its last one's, end and data (spec 13.13)
    if presented.is_authentication {
        let is_later = state
            .kept
            .get(handle)
            .and_then(|sessions| sessions.get(&key))
            .is_some_and(|kept| presented.number > kept.presented.number);

        let is_taken = is_later && timed(state, (((handle, &key), presented.own_end), true));

        if let Some(kept) = state
            .kept
            .get_mut(handle)
            .and_then(|sessions| sessions.get_mut(&key))
        {
            if is_taken {
                kept.presented = presented.clone();
            } else {
                kept.presented
                    .learned_sub
                    .clone_from(&presented.learned_sub);
            }
        }

        return;
    }

    let moved = later_of(held, presented.own_end);
    let is_taken = moved == held || time(state, ((handle, &key), moved));
    let Some(kept) = state
        .kept
        .get_mut(handle)
        .and_then(|sessions| sessions.get_mut(&key))
    else {
        return;
    };
    let end = kept.end();

    // ! a `JWT`'s data is that of the token whose end the session keeps (spec 13.10): one whose end
    // it did not take gives it none
    if gives_data(presented, &kept.presented) && (is_taken || !is_jwts(presented)) {
        kept.presented = presented.clone();
        kept.presented.session = ending_at(&kept.presented.session, end);
    }
}

// a subscription of a call's session, kept from its first
fn keep(
    state: &mut ServerState,
    (call_id, handle, presented): (u32, &ConnectionHandle, &PresentedSession),
) {
    let key = presented.key();

    if let Some(session) = state
        .kept
        .get_mut(handle)
        .and_then(|sessions| sessions.get_mut(&key))
    {
        if !session.calls.contains(&call_id) {
            session.calls.push(call_id);
        }

        bring(state, (handle, presented));

        return;
    }

    let id = state.core.draw_id();

    if let Some(sessions) = state
        .kept
        .entry_or_insert_with(Arc::clone(handle), Ordered::new)
    {
        sessions.insert(
            key.clone(),
            Kept {
                id,
                calls: vec![call_id],
                // ! it opens at its credential's own end: the end its call ran with may be that of a
                // session kept before, and ended since
                presented: PresentedSession {
                    session: ending_at(&presented.session, presented.own_end),
                    ..presented.clone()
                },
                timer: None,
                timing: 0,
            },
        );
    }

    time(state, ((handle, &key), presented.own_end));
}

// a subscription gone: its session, once it holds none, is kept no more
fn release(state: &mut ServerState, (call_id, key, handle): (u32, &str, &ConnectionHandle)) {
    // its connection's session is not a credential's
    if key.is_empty() {
        return;
    }

    let is_empty = state
        .kept
        .get_mut(handle)
        .and_then(|sessions| sessions.get_mut(&key.to_owned()))
        .is_some_and(|session| {
            session.calls.retain(|held| *held != call_id);
            session.calls.is_empty()
        });

    if is_empty {
        forget_kept(state, (handle, key));
    }
}

// a subscribing call answered, its subscription held: its session kept, should it have ended while
// the call was in flight
fn held(
    state: &mut ServerState,
    (call_id, handle, presented): (u32, &ConnectionHandle, &PresentedSession),
) {
    let key = presented.key();
    let subscription = state
        .notifications
        .subscriptions(Some(handle))
        .into_iter()
        .find(|subscription| subscription.call_id == call_id);
    let is_kept = state
        .kept
        .get(handle)
        .and_then(|sessions| sessions.get(&key))
        .is_some_and(|session| session.calls.contains(&call_id));

    // a call whose answer did not go out, or that holds no subscription of that session, keeps
    // nothing
    if subscription.is_none_or(|subscription| subscription.session_key != key) || is_kept {
        return;
    }

    keep(state, (call_id, handle, presented));
}

// the session a call of `handle` runs in, `presented` what its credential resolved to, and what it
// presented for that session; none for its connection's. One the connection keeps under its
// identifier takes what it brings, and the call runs with the end kept
fn resolved_session(
    state: &mut ServerState,
    (mut presented, handle): (PresentedSession, &ConnectionHandle),
) -> (Arc<CallSession>, Option<PresentedSession>) {
    if presented.session.identifier.is_none() {
        return (presented.session, None);
    }

    let key = presented.key();

    bring(state, (handle, &presented));

    let end = state
        .kept
        .get(handle)
        .and_then(|sessions| sessions.get(&key))
        .map_or(presented.own_end, Kept::end);

    Arc::make_mut(&mut presented.session).end = end;

    (Arc::clone(&presented.session), Some(presented))
}

// the session a subscription is in, as a filter reads it: its connection's or, for a credential's,
// the one kept, a call in flight whose session is kept no more reading its own. No data is read past
// the end of the credential it came with
fn session_read_by(state: &ServerState, subscription: &Subscription) -> Option<Arc<CallSession>> {
    let handle = &subscription.connection_handle;
    let own = state
        .notifications
        .presented_of(subscription.call_id, handle)
        .filter(|own| !own.is_authentication);

    if own.is_none() && !state.authenticated.contains_key(handle) {
        return crate::server::sessions_of(state)
            .and_then(|sessions| {
                connection_session_of(
                    None,
                    (sessions.token_of(handle).as_ref(), sessions.data_of(handle)),
                )
            })
            .map(Arc::new);
    }

    // ! none, and an authenticated call's own, are the connection's: whatever it holds now
    let kept = state
        .kept
        .get(handle)
        .and_then(|sessions| sessions.get(&subscription.session_key));
    let (presented, end) = match (kept, own) {
        (Some(kept), _) => (&kept.presented, kept.end()),
        (None, Some(own)) => (own, own.own_end),
        (None, None) => return None,
    };

    Some(
        if presented
            .own_end
            .is_some_and(|own_end| own_end <= wall_milliseconds(state))
        {
            Arc::new(CallSession {
                data: None,
                end,
                identifier: presented.session.identifier.clone(),
            })
        } else {
            ending_at(&presented.session, end)
        },
    )
}

/// Ends the credential's session `identifier` names on every connection that keeps it.
pub(crate) fn end_credential_session(state: &mut ServerState, identifier: &SessionIdentifier) {
    state.authenticated.retain(|_, held| {
        held.is_ended |= held.presented.is_named_by(identifier);
        true
    });

    end_kept_where(state, |presented| presented.is_named_by(identifier));
}

// ends every kept session `is_ended` names, on every connection
fn end_kept_where(state: &mut ServerState, is_ended: impl Fn(&PresentedSession) -> bool) {
    let ending: Vec<(ConnectionHandle, String)> = state
        .kept
        .iter()
        .flat_map(|(handle, sessions)| {
            sessions
                .iter()
                .filter(|(_, session)| is_ended(&session.presented))
                .map(|(key, _)| (Arc::clone(handle), key.clone()))
                .collect::<Vec<_>>()
        })
        .collect();

    for (handle, key) in ending {
        end_kept(state, (&handle, &key));
    }
}

/// Ends every `JWT`'s session whose identifier's issuer is `issuer`, on every connection.
pub(crate) fn end_sessions_of(state: &mut ServerState, issuer: &str) {
    state.authenticated.retain(|_, held| {
        held.is_ended |= held.presented.issuer() == Some(issuer);
        true
    });

    end_kept_where(state, |presented| presented.issuer() == Some(issuer));
}

// ── Places ───────────────────────────────────────────────────────────────────────────────────

fn is_in_flight(state: &ServerState, call: &CallAddress) -> bool {
    state
        .in_flight
        .get(&call.connection_handle)
        .is_some_and(|calls| calls.contains(&call.call_id))
}

fn take_in_flight(state: &mut ServerState, call: &CallAddress) -> bool {
    let Some(calls) = state.in_flight.get_mut(&call.connection_handle) else {
        return false;
    };
    let was = calls.len();

    calls.retain(|held| *held != call.call_id);

    let taken = calls.len() != was;

    if calls.is_empty() {
        state.in_flight.remove(&call.connection_handle);
    }

    taken
}

fn take_waiting(state: &mut ServerState, holder: &CallAddress) -> Option<Waiting> {
    let calls = state.waiting.get_mut(&holder.connection_handle)?;
    let successor = calls.remove(&holder.call_id);

    if calls.is_empty() {
        state.waiting.remove(&holder.connection_handle);
    }

    successor
}

fn leave_waiting(state: &mut ServerState, call: &CallAddress) {
    if let Some(calls) = state.waiting.get_mut(&call.connection_handle) {
        calls.retain(|_, successor| successor.call.call_id != call.call_id);

        if calls.is_empty() {
            state.waiting.remove(&call.connection_handle);
        }
    }
}

// the place goes to the call that waited on it, while its connection is open and holds none
fn hand_over(state: &mut ServerState, (successor, handle): (Option<Waiting>, &ConnectionHandle)) {
    let Some(successor) = successor else {
        return;
    };

    if state.connections.contains_key(handle)
        && state
            .notifications
            .subscription_of(successor.procedure, (handle, &successor.call.session_key()))
            .is_none()
    {
        let registered = register_tracked(state, (successor.procedure, &successor.call));

        drop(registered);
    }
}

fn cancel_place(state: &mut ServerState, call: &CallAddress) {
    take_in_flight(state, call);
    unregister_tracked(state, (call.call_id, &call.connection_handle));
    leave_waiting(state, call);

    let successor = take_waiting(state, call);

    hand_over(state, (successor, &call.connection_handle));
}

// the calls a session's end ends on its connection: each established subscription it holds, and
// each call of it waiting; a call in flight is left to its answer
fn drop_places(
    state: &mut ServerState,
    (handle, key): (&ConnectionHandle, &str),
) -> Vec<(u32, Option<NotificationSeries>)> {
    let mut successors: Vec<(u32, Option<NotificationSeries>)> = Vec::new();

    if let Some(calls) = state.waiting.get_mut(handle) {
        calls.retain(|_, successor| {
            let is_of = successor.call.session_key() == key;

            if is_of {
                successors.push((successor.call.call_id, successor.call.series.clone()));
            }

            !is_of
        });

        if calls.is_empty() {
            state.waiting.remove(handle);
        }
    }

    let mut dropped: Vec<(u32, Option<NotificationSeries>)> = state
        .notifications
        .subscriptions(Some(handle))
        .into_iter()
        .filter(|held| {
            held.session_key == key
                && !is_in_flight(
                    state,
                    &CallAddress {
                        connection_handle: Arc::clone(handle),
                        call_id: held.call_id,
                    },
                )
        })
        .map(|held| {
            (
                held.call_id,
                state.notifications.series_of(held.call_id, handle),
            )
        })
        .collect();

    dropped.extend(successors);
    dropped
}

// every subscription a connection holds that was answered
fn subscribed_of(
    state: &ServerState,
    handle: &ConnectionHandle,
) -> Vec<(u32, Option<NotificationSeries>)> {
    let mut subscribed: Vec<(u32, Option<NotificationSeries>)> = state
        .notifications
        .subscriptions(Some(handle))
        .into_iter()
        .filter(|held| {
            !is_in_flight(
                state,
                &CallAddress {
                    connection_handle: Arc::clone(handle),
                    call_id: held.call_id,
                },
            )
        })
        .map(|held| {
            (
                held.call_id,
                state.notifications.series_of(held.call_id, handle),
            )
        })
        .collect();

    if let Some(calls) = state.waiting.get(handle) {
        subscribed.extend(
            calls
                .values()
                .map(|successor| (successor.call.call_id, successor.call.series.clone())),
        );
    }

    subscribed
}

// an answer about to go out for a call: a failure takes away what it subscribed; a success keeps it,
// subscribes the call when it notifies, or has it wait on a holder in flight
fn settle_place(
    state: &mut ServerState,
    ((call, is_past_session), (is_failure, notifies, procedure)): (
        (SubscribingCall, bool),
        (bool, bool, ProcedureAddress),
    ),
) -> Option<Undo<ServerState>> {
    let address = CallAddress {
        connection_handle: Arc::clone(&call.connection_handle),
        call_id: call.call_id,
    };
    let mut is_subscribed = take_in_flight(state, &address);

    // a failure subscribes nobody, whatever its resolver did before it, and leaves its place to the
    // call that waited on it
    if is_failure {
        if is_subscribed {
            unregister_tracked(state, (call.call_id, &call.connection_handle));

            let successor = take_waiting(state, &address);

            hand_over(state, (successor, &call.connection_handle));
        }

        return None;
    }

    let holder = notifies
        .then(|| {
            state
                .notifications
                .subscription_of(procedure, (&call.connection_handle, &call.session_key()))
        })
        .flatten();

    // a notification's successful answer subscribes the connection under the request's call id,
    // when its resolver did not and the connection holds no place for it yet, before it goes out
    if notifies && holder.is_none() && register_tracked(state, (procedure, &call)).is_ok() {
        is_subscribed = true;
    }

    // answered while another call, still in flight, holds the place: the first answered waits
    if let Some(holder) = holder
        && holder != call.call_id
        && is_in_flight(
            state,
            &CallAddress {
                connection_handle: Arc::clone(&call.connection_handle),
                call_id: holder,
            },
        )
        && !state
            .waiting
            .get(&call.connection_handle)
            .is_some_and(|calls| calls.contains_key(&holder))
        && let Some(calls) = state
            .waiting
            .entry_or_insert_with(Arc::clone(&call.connection_handle), Ordered::new)
    {
        calls.insert(
            holder,
            Waiting {
                call: call.clone(),
                procedure,
            },
        );
    }

    if !is_subscribed {
        return None;
    }

    // answered, the call keeps its place: what waited on it waits no more, unless the answer does
    // not go out, which takes away what it subscribed and hands the place over; one whose session
    // ended gives its place up as it goes, to the call that waits
    let successor = (!is_past_session)
        .then(|| take_waiting(state, &address))
        .flatten();
    let handle = Arc::clone(&call.connection_handle);
    let call_id = call.call_id;

    Some(Box::new(move |state: &mut ServerState| {
        unregister_tracked(state, (call_id, &handle));

        let successor = successor.or_else(|| take_waiting(state, &address));

        hand_over(state, (successor, &handle));
    }))
}

// subscribes a call to its procedure, in its session, in flight until its answer settles it; a
// connection that holds the place in that session already gives the holder's
fn subscribe_place(
    state: &mut ServerState,
    (call, procedure): (&SubscribingCall, ProcedureAddress),
) -> Result<u32, CallError> {
    if let Some(holder) = state
        .notifications
        .subscription_of(procedure, (&call.connection_handle, &call.session_key()))
    {
        return Ok(holder);
    }

    // ! in flight before it is registered: what its registration sets going drops no call still
    // owed its answer
    if let Some(calls) = state
        .in_flight
        .entry_or_insert_with(Arc::clone(&call.connection_handle), Vec::new)
    {
        calls.push(call.call_id);
    }

    register_tracked(state, (procedure, call)).map_err(CallError::Refused)?;

    Ok(call.call_id)
}

// the server's subscribe: a request that opens a subscription, on a connection open, still owed its
// answer, subscribes its connection to its procedure
fn subscribe(state: &mut ServerState, dispatch: &Arc<Dispatch>) -> Result<u32, CallError> {
    let header = &dispatch.header;
    let handle = &dispatch.connection_handle;

    if !header.opens_subscription {
        return Err(CallError::Refused(ProgrammerError::new(format!(
            "call {} opens no subscription: an ordinary request to {}/{} subscribes nothing",
            header.call_id, header.service_id, header.procedure_id
        ))));
    }

    if !state.connections.contains_key(handle) {
        return Err(CallError::Disconnected(format!(
            "{handle} is not an open connection"
        )));
    }

    if !is_answering(state, dispatch) {
        return Err(CallError::Cancelled(Some(header.call_id)));
    }

    let procedure = ProcedureAddress {
        service_id: header.service_id,
        procedure_id: header.procedure_id,
    };
    let presented = locked(&dispatch.presented).clone();
    let call = SubscribingCall {
        call_id: header.call_id,
        connection_handle: Arc::clone(handle),
        presented,
        paced: header.paced,
        series: state.series_of_procedure(procedure),
    };
    let subscribed = subscribe_place(state, (&call, procedure))?;

    // the call took the place, in flight: its request answers it, should its queue go past its
    // bounds before its answer
    if subscribed == header.call_id && state.notifications.pacing_of(subscribed, handle).is_some() {
        state
            .requests
            .insert((Arc::clone(handle), subscribed), Arc::clone(dispatch));
    }

    Ok(subscribed)
}

// ── Notifying ────────────────────────────────────────────────────────────────────────────────

// one notification to one subscription, counted into its subscription's series
fn send_notification(state: &mut ServerState, (payload, call): (Bytes, CallAddress)) {
    let series = state.core.metrics.as_ref().and_then(|_| {
        state
            .notifications
            .series_of(call.call_id, &call.connection_handle)
    });
    let handle = Arc::clone(&call.connection_handle);

    crate::router::core::send_notification(
        state,
        (
            (payload, call, series),
            Some(Box::new(
                move |state: &mut ServerState, outcome: Result<(), CallError>| match outcome {
                    Ok(()) => state.activity(RouterActivity::Notification, &handle),
                    Err(error) => state.report(reported_call(error), &handle),
                },
            )),
        ),
    );
}

// ends an established subscription with `failure` on its call id, forgotten as the failure goes, so
// no notification follows it, and counted dropped at this end
fn end_subscription(
    state: &mut ServerState,
    (call, series, failure): (CallAddress, Option<NotificationSeries>, Failure),
) {
    if let Some(series) = &series {
        series.dropped(Some(&failure));
    }

    let handle = Arc::clone(&call.connection_handle);

    crate::router::core::send_reporting(
        state,
        (
            Envelope::Failure {
                header: FailureHeader {
                    call_id: call.call_id,
                    credential: None,
                },
                failure: failure.record(),
            },
            &handle,
        ),
    );
    unregister_tracked(state, (call.call_id, &handle));
}

// a subscription that queued past its bounds ends: in flight, its call is answered with the failure;
// established, the failure follows its answer
fn exceed(state: &mut ServerState, call: CallAddress) {
    let failure = state
        .core
        .failure(ProtocolCode::CAPACITY_EXCEEDED)
        .saying(format!(
            "the notifications queued for call {} went past their bounds",
            call.call_id
        ));
    let request = state
        .requests
        .get(&(Arc::clone(&call.connection_handle), call.call_id))
        .cloned();

    match request.filter(|request| is_answering(state, request)) {
        None => {
            let series = state
                .notifications
                .series_of(call.call_id, &call.connection_handle);

            end_subscription(state, (call, series, failure));
        }
        Some(request) => {
            let handle = Arc::clone(&call.connection_handle);

            // * the router's own answer in its resolver's place, held for its manager to tell
            answer_in_place(
                state,
                CallAnswer {
                    answer: RouterAnswer::Failure(failure.record()),
                    dispatch: request,
                    done: Some(Box::new(
                        move |state: &mut ServerState, outcome: Result<(), CallError>| {
                            if let Err(error) = outcome {
                                state.report(reported_call(error), &handle);
                            }
                        },
                    )),
                },
            );
        }
    }
}

// whether the call holds its place, or waits on the one that does
fn holds_or_waits(state: &ServerState, call: &CallAddress) -> bool {
    let handle = &call.connection_handle;

    state
        .notifications
        .subscriptions(Some(handle))
        .iter()
        .any(|held| held.call_id == call.call_id)
        || state.waiting.get(handle).is_some_and(|calls| {
            calls
                .values()
                .any(|successor| successor.call.call_id == call.call_id)
        })
}

// what ends a subscription as its connection's session ends (spec 13.6)
fn connection_session_ended(state: &ServerState) -> Failure {
    state
        .core
        .failure(ProtocolCode::SESSION_REQUIRED)
        .saying("its connection's session ended")
}

/// Ends the subscriptions of a connection's session as it ends.
pub(crate) fn end_connection_session(state: &mut ServerState, handle: &ConnectionHandle) {
    let failure = connection_session_ended(state);

    end_session(state, (handle, "", failure));
}

/// Ends what a session bounds on its connection — its connection's, whose key is empty, or a
/// credential's by its key: each established subscription, and each call waiting, with a failure on its call id.
pub(crate) fn end_session(
    state: &mut ServerState,
    (handle, key, failure): (&ConnectionHandle, &str, Failure),
) {
    for (call_id, series) in drop_places(state, (handle, key)) {
        end_subscription(
            state,
            (
                CallAddress {
                    connection_handle: Arc::clone(handle),
                    call_id,
                },
                series,
                failure.clone(),
            ),
        );
    }
}

/// Which connections a notification goes to, which of their subscriptions, and the key a paced queue
/// keeps the last of.
pub(crate) type Notifying = (
    Recipients,
    Option<SubscriberFilter>,
    Option<NotificationKey>,
);

/// Sends a notification's payload to each subscription its procedure holds on the connections
/// `recipients` names that `filter` keeps; or, given why its value does not write, sends it to
/// none, counts it failed, and reports why once.
pub(crate) fn notify(
    state: &mut ServerState,
    (payload, procedure, (recipients, filter, key)): (
        Result<Bytes, RouterError>,
        ProcedureAddress,
        Notifying,
    ),
) -> Result<(), RouterError> {
    // who gets it is settled before any is sent
    let mut targets = Vec::new();

    for subscription in state.notifications.candidates(procedure, &recipients) {
        let kept = filter.as_ref().map_or(Ok(true), |filter| {
            let subscriber = Subscriber {
                connection_handle: Arc::clone(&subscription.connection_handle),
                session: session_read_by(state, &subscription),
            };

            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| filter(&subscriber))).map_err(
                |panicked| {
                    RouterError::Other(Arc::new(crate::transport::panicked_of((
                        "a notification filter",
                        &*panicked,
                    ))))
                },
            )
        })?;

        if kept {
            targets.push(subscription);
        }
    }
    let payload = match payload {
        Ok(payload) => payload,
        // a value that does not write goes to none: each subscription it was for counts it failed,
        // and why is reported once (spec 17.2, item 6)
        Err(error) => {
            for target in &targets {
                if let Some(series) = state
                    .notifications
                    .series_of(target.call_id, &target.connection_handle)
                {
                    series.failed();
                }
            }

            state.listeners.report(&error, None);

            return Ok(());
        }
    };

    // offered in order, each before the next: a paced subscription sends it, queues it, or ends
    for target in targets {
        let call = CallAddress {
            connection_handle: Arc::clone(&target.connection_handle),
            call_id: target.call_id,
        };
        let outcome = state
            .notifications
            .pacing_of(call.call_id, &call.connection_handle)
            .map(|pacing| pacing.offer((key.clone(), payload.clone())));

        match outcome {
            None | Some(PacingOutcome::Send) => send_notification(state, (payload.clone(), call)),
            Some(PacingOutcome::Queued) => {}
            Some(PacingOutcome::Exceeded) => exceed(state, call),
        }
    }

    Ok(())
}

// ── Transport events ─────────────────────────────────────────────────────────────────────────

// the subscriptions a connection held, answered, dropped with it at this end as closed
fn drop_with(state: &ServerState, handle: &ConnectionHandle) {
    if state.core.metrics.is_some() {
        for (_, series) in subscribed_of(state, handle) {
            if let Some(series) = series {
                series.dropped(None);
            }
        }
    }
}

pub(crate) fn on_message(
    state: &mut ServerState,
    (message, handle): (TransportMessage, &ConnectionHandle),
) {
    // ! read here as in the core's `receive`: the connection is added ahead of it
    if state.core.is_disposed() {
        return;
    }

    // a connection that speaks is open, even one opened before the router was built
    state.connections.insert(Arc::clone(handle), ());
    crate::router::relay::opened(&state.relay, handle);
    crate::router::core::receive(state, (message, handle));
}

pub(crate) fn on_connection(state: &mut ServerState, handle: &ConnectionHandle) {
    // ! its bridge posts it whatever the handle's mark: the dispose may have run ahead of this job
    if state.core.is_disposed() {
        return;
    }

    state.connections.insert(Arc::clone(handle), ());
    crate::router::relay::opened(&state.relay, handle);
}

pub(crate) fn on_close(
    state: &mut ServerState,
    (handle, ended): (&ConnectionHandle, BTreeSet<u64>),
) {
    state.core.ended_first = ended;
    // what it handed before its close was taken in the turns before this one: nothing of it is
    // left to resume
    state.intake.forget(handle);
    drop_with(state, handle);
    state.connections.remove(handle);
    state.authenticated.remove(handle);
    // its destinations stay unreachable until each is registered anew, on another connection
    crate::router::relay::close_connection(&state.relay, handle);
    clear_places(state, Some(handle));
    clean_tracked(state, handle);
    state.requests.retain(|(held, _), _| held != handle);
    crate::router::core::reject_pending(
        state,
        ("the connection closed before the answer", Some(handle)),
    );
}

/// Disposes of the router: what each connection held is dropped, and every call ends; its state
/// marked disposed first, so nothing of it goes out (decision 0045).
pub(crate) fn dispose(state: &mut ServerState) {
    crate::router::requester::end_cancelled(state);
    state.core.mark_disposed();

    let followed: Vec<ConnectionHandle> = state.connections.keys().cloned().collect();

    for handle in &followed {
        drop_with(state, handle);
    }

    resume(state);

    // * under a server, the listener is that server's, which its own dispose takes off
    if state.facade.is_none() {
        let_go(state);
    } else {
        let_go_of_own(state);
    }

    state.connections.clear();
    clear_places(state, None);

    for (_, sessions) in state.kept.drain() {
        for (_, mut session) in sessions.into_iter_entries() {
            if let Some(timer) = session.timer.take() {
                timer.cancel();
            }
        }
    }

    crate::router::core::dispose(state);

    for handle in &followed {
        state.notifications.clean(handle);
    }
}

// * a transport outlives its router: each connection it paused is resumed, and none paused after
// (decision 0046). A router alone resumes them before its transport is let go of. A server lets go
// of its transport first, so that a clock that panics loses nothing of that transport's panic
fn resume(state: &ServerState) {
    let transport = state.transport();
    let mut unresumed = Vec::new();

    state.intake.end(|handle| {
        if let Some(transport) = &transport
            && let Err(panicked) = caught(("a transport", || transport.resume(handle)))
        {
            unresumed.push((Arc::clone(handle), panicked));
        }
    });

    // ! told once the count's lock is let go of: a listener of errors is the application's
    for (handle, panicked) in unresumed {
        state.listeners.report(&panicked.into(), Some(&handle));
    }
}

/// Takes its listener off its transport, what that transport panics kept for each dispose to give:
/// the listener stays the router's then, for a later dispose to take off.
pub(crate) fn let_go(state: &mut ServerState) {
    let listener = state.listener.clone();
    let unlistened = unlisten(state);

    if unlistened.is_err() {
        state.listener = listener;
    }

    state.core.disposal.keep(unlistened);
}

// takes its listener off its transport, and gives what that transport panicked with
fn unlisten(state: &mut ServerState) -> Result<(), Panicked> {
    if let Some(listener) = state
        .listener
        .take()
        .and_then(|listener| listener.upgrade())
        && let Some(transport) = state.transport()
    {
        return caught(("a transport", || transport.unlisten(&listener)));
    }

    Ok(())
}

// what posts a transport's events at its router's owner's queue's tail, in the order the transport
// tells them, one told from within its router's turn too, taken in a later turn (spec 9.0): ! a
// handle to the owner, so a router lives as long as its transport holds it (decision 0044); its
// state holds the bridge and its transport weakly, so neither keeps it of its own
struct Bridge {
    leaving: Leaving,
    owner: Owner<ServerState>,
    disposal: Disposal,
    // what each connection handed and no turn took yet; its transport, held weakly as its state
    // holds it, paused and resumed by it (decision 0046)
    intake: Arc<Intake>,
    transport: Weak<dyn ServerTransport>,
}

// what a bridge keeps of the closes told while its server takes it off; none otherwise
type Leaving = Arc<Mutex<Option<Vec<ConnectionHandle>>>>;

// what a server's router hears by itself, its messages and its closes handed to it with its
// server's part: the connections its transport opens
struct OwnBridge {
    owner: Owner<ServerState>,
}

impl ServerListener for OwnBridge {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        let handle = Arc::clone(connection_handle);

        self.owner.offer(Box::new(move |state: &mut ServerState| {
            on_connection(state, &handle);
        }));
    }
}

/// As [`let_go`], for a server, whose dispose hears the closes told meanwhile: their connections.
pub(crate) fn let_go_of_server(state: &mut ServerState) -> Vec<ConnectionHandle> {
    let leaving = Arc::clone(&state.leaving);

    *locked(&leaving) = Some(Vec::new());
    let_go_of_own(state);
    let_go(state);

    locked(&leaving).take().unwrap_or_default()
}

// the router's own listener under a server, taken off by the router's own dispose
fn let_go_of_own(state: &mut ServerState) {
    let own = state.own.clone();
    let unlistened = unlisten_own(state);

    if unlistened.is_err() {
        state.own = own;
    }

    state.core.disposal.keep(unlistened);
}

fn unlisten_own(state: &mut ServerState) -> Result<(), Panicked> {
    match (
        state.own.take().and_then(|own| own.upgrade()),
        state.transport(),
    ) {
        (Some(listener), Some(transport)) => {
            caught(("a transport", || transport.unlisten(&listener)))
        }
        _ => Ok(()),
    }
}

// the transport paused or resumed on a connection, what it panicked with given back to be reported
// as its error, as the other sides report a pause that throws: what the count decided holds
// whatever it does
fn paced(
    transport: &Weak<dyn ServerTransport>,
    (handle, is_paused): (&ConnectionHandle, bool),
) -> Option<Panicked> {
    let transport = transport.upgrade()?;

    caught(("a transport", || {
        if is_paused {
            transport.pause(handle);
        } else {
            transport.resume(handle);
        }
    }))
    .err()
}

// * a server hears its transport until its own dispose, though its router alone was disposed before
// (spec 13.7): past the handle's mark, only the router's part is dropped (decision 0045)
impl ServerListener for Bridge {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        let handle = Arc::clone(connection_handle);
        // each part reads its own mark in the job
        self.owner.offer(Box::new(move |state: &mut ServerState| {
            crate::server::on_connection(state, &handle);

            if state.facade.is_none() {
                on_connection(state, &handle);
            }
        }));
    }

    // * counted as it is handed, one within a telling among them, and released once the turn
    // that takes it returned; a turn that panics ends the owner, whose end resumes every
    // connection (decisions 0044 and 0046)
    fn on_message(&self, message: TransportMessage, connection_handle: &ConnectionHandle) {
        let handle = Arc::clone(connection_handle);

        // no turn of the router's takes it: nothing to count
        if self.disposal.is_set() {
            self.owner.offer(Box::new(move |state: &mut ServerState| {
                crate::server::on_message(state, &handle);
            }));

            return;
        }

        let bytes = u64::try_from(message.data.len()).unwrap_or(u64::MAX);
        // ! counted before its job is posted, so no turn releases what is not counted yet; the
        // transport paused under the count's lock, and its pair takes no lock it holds as it tells
        let mut broken = None;
        let is_counted = self.intake.handed((&handle, bytes), |held| {
            broken = paced(&self.transport, (held, true));
        });

        // what its transport panicked with as it paused, reported in a turn of its own, whether or
        // not the router was disposed meanwhile
        if let Some(panicked) = broken {
            let reported = Arc::clone(&handle);

            self.owner.offer(Box::new(move |state: &mut ServerState| {
                state.listeners.report(&panicked.into(), Some(&reported));
            }));
        }

        let (intake, transport) = (Arc::clone(&self.intake), Weak::clone(&self.transport));
        let release = move |handle: &ConnectionHandle| {
            let mut broken = None;

            if is_counted {
                intake.taken((handle, bytes), |held| {
                    broken = paced(&transport, (held, false));
                });
            }

            broken
        };
        let releasing = release.clone();
        let posted = self.owner.post(Box::new(move |state: &mut ServerState| {
            crate::server::on_message(state, &handle);
            on_message(state, (message, &handle));

            if let Some(panicked) = releasing(&handle) {
                state.listeners.report(&panicked.into(), Some(&handle));
            }
        }));

        // an owner gone takes nothing: what it counted is released at once, with no one to tell
        if posted.is_err() {
            drop(release(connection_handle));
        }
    }

    fn on_close(&self, _was_clean: bool, connection_handle: &ConnectionHandle) {
        let handle = Arc::clone(connection_handle);

        // ! told within the dispose that takes this bridge off: that dispose ends its session
        if let Some(closed) = locked(&self.leaving).as_mut() {
            closed.push(handle);

            return;
        }

        let is_routed = !self.disposal.is_set();

        let ended = self.disposal.ended_on(connection_handle);

        self.owner.offer(Box::new(move |state: &mut ServerState| {
            crate::server::on_close(state, &handle);

            if is_routed {
                on_close(state, (&handle, ended));
            }
        }));
    }

    fn on_listen(&self, is_held: bool, connection_handle: &ConnectionHandle) {
        let handle = Arc::clone(connection_handle);
        self.owner.offer(Box::new(move |state: &mut ServerState| {
            crate::server::on_listen(state, (is_held, &handle));
        }));
    }

    // * what its transport reports is its transport's: an application hears it there, whichever
    // transport it built, as on the other sides (spec 15.1)
}

// ── The handle ───────────────────────────────────────────────────────────────────────────────

/// A call's outcome, to wait for: the call went when it was made, and dropping this sends nothing
/// more and cancels nothing.
#[must_use = "the call is sent already; its future only waits for its answer"]
#[derive(Debug)]
pub struct Call {
    answer: Option<oneshot::Receiver<Result<RouterResult, CallError>>>,
}

impl Call {
    pub(crate) fn of(answer: oneshot::Receiver<Result<RouterResult, CallError>>) -> Self {
        Self {
            answer: Some(answer),
        }
    }

    /// A call that ended before it went, with `error`: what a router of the application's own gives
    /// for a call it refuses.
    pub fn refused(error: CallError) -> Self {
        let (reply, answer) = oneshot::channel();

        drop(reply.send(Err(error)));

        Self::of(answer)
    }
}

impl Future for Call {
    type Output = Result<RouterResult, CallError>;

    fn poll(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Self::Output> {
        let Some(answer) = self.answer.as_mut() else {
            return Poll::Ready(Err(CallError::Disconnected(
                crate::router::core::DISPOSED.to_owned(),
            )));
        };

        Pin::new(answer).poll(context).map(|answer| {
            answer.unwrap_or_else(|_dropped| {
                Err(CallError::Disconnected(
                    crate::router::core::DISPOSED.to_owned(),
                ))
            })
        })
    }
}

struct Shared {
    #[cfg(test)]
    requester_probe: Mutex<Option<crate::testing::scripted::RequesterProbe>>,
    owner: Owner<ServerState>,
    disposal: Disposal,
    clock: SharedClock,
    limits: RouterLimits,
    metrics: Option<RouterMetrics>,
    resolvers: Resolvers,
    transport: Arc<dyn ServerTransport>,
    listeners: Arc<ServerListeners>,
    notifyings: Arc<Mutex<BTreeMap<ProcedureAddress, NotificationSeries>>>,
    relay: crate::router::relay::Relay,
}

/// The server side of a router, over a transport server: a handle to its owner.
#[derive(Clone)]
pub struct RouterServer {
    shared: Arc<Shared>,
}

impl fmt::Debug for RouterServer {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RouterServer")
            .finish_non_exhaustive()
    }
}

impl RouterServer {
    /// A server's router over `transport`, built before the transport starts, so it sees every
    /// connection.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] outside a tokio runtime or on one without its time driver, for a clock
    /// given that differs from its transport's, for limits that do not hold together, or for
    /// credentials that do not hold.
    pub fn new(
        transport: Arc<dyn ServerTransport>,
        options: &RouterServerOptions,
    ) -> Result<Self, ProgrammerError> {
        Self::build(transport, (options, None))
    }

    #[expect(
        clippy::too_many_lines,
        reason = "a router put together: its options held, its owner made, its transport listened to"
    )]
    pub(crate) fn build(
        transport: Arc<dyn ServerTransport>,
        (options, facade): (&RouterServerOptions, Option<crate::server::Facade>),
    ) -> Result<Self, ProgrammerError> {
        let pending = options.last_call_id.map_or_else(
            || Ok(crate::router::parts::PendingCalls::new(RouterSide::Server)),
            |last| crate::router::parts::PendingCalls::bounded(RouterSide::Server, last),
        )?;
        let runtime = crate::runtime::platform::runtime_of(options.runtime.as_ref(), "a router")?;
        let clock = crate::runtime::clock::clock_of(&crate::runtime::clock::LayeredClocks {
            beneath: &transport.clock(),
            given: options.clock.as_ref(),
            layer: "a server's router",
            below: "its transport",
        })?;
        let limits = limits_of(&options.limits.clone().unwrap_or_default())?;
        if takes_jwt(&options.credentials.clone().unwrap_or_default()) {
            assert_limits_hold_jwt(&limits)?;
        }
        let pacing = pacing_limits_of(&options.pacing.clone().unwrap_or_default())?;
        let intake = Intake::new(intake_limits_of(
            &options.intake.clone().unwrap_or_default(),
        )?);
        let credentials = CredentialResolver::new(
            &options.credentials.clone().unwrap_or_default(),
            (Arc::clone(&clock), runtime.clone()),
        )?;

        let relay = crate::router::relay::Relay::new(
            (RouterSide::Server, limits),
            &options.relay.clone().unwrap_or_default(),
        )?;
        let metrics = options
            .metrics_registry
            .as_ref()
            .map(MetricsRegistry::attach);
        let listeners = Arc::new(ServerListeners::default());
        let notifyings = Arc::new(Mutex::new(BTreeMap::new()));
        let resolvers = Resolvers::default();

        // its address alone, so that routing finds it: the side answers it itself
        if crate::credentials::takes_access_tokens(&options.credentials.clone().unwrap_or_default())
        {
            let series = metrics
                .as_ref()
                .map(|metrics| {
                    metrics.declare_resolver(
                        &crate::envelope::authenticate::authenticate_procedure(),
                        false,
                    )
                })
                .transpose()?;

            locked(&resolvers).insert(
                (0, 1),
                crate::router::core::Registered {
                    handler: Some(Arc::new(Handler {
                        resolve: Arc::new(|_| Box::pin(async { Ok(()) })),
                        admit: None,
                        maximum_payload_bytes: Some(65_535),
                        forwards_credentials: false,
                        notifies: false,
                    })),
                    series,
                },
            );
        }

        let disposal = Disposal::default();
        let names_procedures = transport.names_procedures();
        let leaving = Leaving::default();
        let is_served = facade.is_some();
        let owner = Owner::spawn((&runtime, &clock), |weak: WeakOwner<ServerState>| {
            ServerState {
                #[cfg(test)]
                transmit_probe: None,
                core: Core {
                    pending,
                    resolvers: Arc::clone(&resolvers),
                    disposal: disposal.clone(),
                    ..Core::new(
                        weak,
                        (
                            RouterSide::Server,
                            limits,
                            Arc::clone(&clock),
                            metrics.clone(),
                        ),
                    )
                },
                transport: Arc::downgrade(&transport),
                names_procedures,
                listener: None,
                own: None,
                leaving: Arc::clone(&leaving),
                intake: Arc::clone(&intake),
                connections: Ordered::new(),
                credentials,
                notifications: NotificationManager::new(pacing),
                in_flight: Ordered::new(),
                waiting: Ordered::new(),
                kept: Ordered::new(),
                authenticated: Ordered::new(),
                requests: BTreeMap::new(),
                notifyings: Arc::clone(&notifyings),
                relay: relay.clone(),
                listeners: Arc::clone(&listeners),
                facade,
                session_of: options.session_of.clone(),
                session_token_of: options.session_token_of.clone(),
            }
        });
        let listener: Arc<dyn ServerListener> = Arc::new(Bridge {
            leaving,
            owner: owner.clone(),
            disposal: disposal.clone(),
            intake,
            transport: Arc::downgrade(&transport),
        });

        let held = Arc::downgrade(&listener);

        transport.listen(listener);

        // * the server's first, so its part of a connection comes before its router's
        let own = is_served.then(|| {
            let listener: Arc<dyn ServerListener> = Arc::new(OwnBridge {
                owner: owner.clone(),
            });
            let own = Arc::downgrade(&listener);

            transport.listen(listener);

            own
        });

        owner.offer(Box::new(move |state: &mut ServerState| {
            state.listener = Some(held);
            state.own = own;
        }));

        Ok(Self {
            shared: Arc::new(Shared {
                #[cfg(test)]
                requester_probe: Mutex::new(None),
                owner,
                disposal,
                clock,
                limits,
                metrics,
                resolvers,
                transport,
                listeners,
                notifyings,
                relay,
            }),
        })
    }

    pub(crate) fn owner(&self) -> &Owner<ServerState> {
        &self.shared.owner
    }

    #[cfg(test)]
    pub(crate) fn observe_requester(&self, probe: crate::testing::scripted::RequesterProbe) {
        *locked(&self.shared.requester_probe) = Some(probe);
    }

    #[cfg(test)]
    fn requester_probe(&self) -> Option<crate::testing::scripted::RequesterProbe> {
        locked(&self.shared.requester_probe).clone()
    }

    // marks it disposed at once, before what it holds is let go in a later turn (spec 9.0)
    pub(crate) fn mark_disposed(&self) {
        self.shared.disposal.set();
    }

    /// The clock it runs on, its transport's.
    #[must_use]
    pub fn clock(&self) -> SharedClock {
        Arc::clone(&self.shared.clock)
    }

    /// What it reads, writes and holds by.
    #[must_use]
    pub fn limits(&self) -> RouterLimits {
        self.shared.limits
    }

    /// The transport it is over.
    #[must_use]
    pub fn transport(&self) -> Arc<dyn ServerTransport> {
        Arc::clone(&self.shared.transport)
    }

    /// Hears what it reports from now on: an error, and the connection it came with; the id given
    /// takes it off again, with [`RouterServer::off`].
    pub fn on_error(&self, listener: ErrorListener) -> ListenerId {
        self.shared.listeners.error.add(listener)
    }

    /// Hears each envelope it sends or takes from now on; the id given takes it off again, with
    /// [`RouterServer::off`].
    pub fn on_debug(&self, listener: EnvelopeListener) -> ListenerId {
        self.shared.listeners.debug.add(listener)
    }

    /// Hears each access it refuses from now on (spec 13.12); the id given takes it off again, with
    /// [`RouterServer::off`].
    pub fn on_access_refused(&self, listener: RefusalListener) -> ListenerId {
        self.shared.listeners.access_refused.add(listener)
    }

    /// Hears what it did on a connection from now on; the id given takes it off again, with
    /// [`RouterServer::off`]. What a listener panics is reported with that connection and changes
    /// nothing.
    pub fn on_activity(&self, listener: ActivityListener) -> ListenerId {
        self.shared.listeners.activity.add(listener)
    }

    /// Hears no more with the listener `listener` names, whichever of its events it heard: one
    /// taken off already, or of another part, changes nothing.
    pub fn off(&self, listener: ListenerId) {
        let listeners = &self.shared.listeners;

        listeners.error.off(listener);
        listeners.debug.off(listener);
        listeners.access_refused.off(listener);
        listeners.activity.off(listener);
    }

    /// Reports what went wrong that no call waits on, with the connection it came with.
    pub fn report(&self, error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
        self.shared.listeners.report(error, connection_handle);
    }

    /// Declares a requester of `procedure` to its metrics, as it is made.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a procedure off spec section 16, or one its registry refuses.
    pub fn declare_requester(
        &self,
        procedure: &Procedure,
    ) -> Result<Option<ProcedureSeries>, ProgrammerError> {
        check_declaration(procedure)?;
        check_procedure_kind(procedure, DeclarationWay::ServerRequester)?;

        let series = self
            .shared
            .metrics
            .as_ref()
            .map(|metrics| metrics.declare_requester(procedure))
            .transpose()?;
        #[cfg(test)]
        if let Some(probe) = self.requester_probe() {
            (probe.declared)(procedure, series.as_ref());
        }
        Ok(series)
    }

    /// Registers a resolver of `procedure`.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a procedure off spec section 16, a second one for its procedure,
    /// or a declaration its registry refuses.
    pub(crate) fn register_resolver(
        &self,
        (procedure, handler): (&Procedure, Handler),
    ) -> Result<(), ProgrammerError> {
        check_declaration(procedure)?;
        check_procedure_kind(
            procedure,
            if handler.notifies {
                DeclarationWay::ServerNotificationResolver
            } else {
                DeclarationWay::ServerResolver
            },
        )?;

        let series = crate::router::core::register_resolver(
            &self.shared.resolvers,
            (
                procedure,
                handler,
                (self.shared.metrics.as_ref(), &self.shared.disposal),
            ),
        )?;

        if let Some(notifying) = series.and_then(|series| series.notifying) {
            locked(&self.shared.notifyings).insert(procedure.address(), notifying);
        }

        Ok(())
    }

    /// Registers a batch whole or not at all, each procedure's identity and kind checked as its
    /// maker made it, and gives the series of each command it declares.
    pub(crate) fn register_all(
        &self,
        batch: &Batch,
    ) -> Result<Vec<Option<ProcedureSeries>>, ProgrammerError> {
        let declared = crate::router::core::register_all(
            &self.shared.resolvers,
            (batch, (self.shared.metrics.as_ref(), &self.shared.disposal)),
        )?;
        let is_counted = declared.is_some();
        let DeclaredSeries {
            requesters,
            resolvers,
        } = declared.unwrap_or_default();

        {
            let mut notifyings = locked(&self.shared.notifyings);

            for (Registration { procedure, .. }, series) in
                batch.registrations.iter().zip(resolvers)
            {
                if let Some(notifying) = series.notifying {
                    notifyings.insert(procedure.address(), notifying);
                }
            }
        }

        let commands = if is_counted {
            requesters.into_iter().map(Some).collect()
        } else {
            vec![None; batch.requesters.len()]
        };
        #[cfg(test)]
        if let Some(probe) = self.requester_probe() {
            for (procedure, series) in batch.requesters.iter().zip(&commands) {
                (probe.declared)(procedure, series.as_ref());
            }
        }

        Ok(commands)
    }

    /// Makes a call of the server's own to the connection its options name, sent as it is made.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for options that name no connection, or a timeout spec 1.4 does not
    /// hold.
    pub fn request(&self, payload: Bytes, request: RouterRequest) -> Result<Call, ProgrammerError> {
        #[cfg(test)]
        if let Some(probe) = self.requester_probe() {
            (probe.called)(&request);
        }
        // ! its handle's mark, read once, as its job is posted, a programmer's error first: one
        // made after its router's dispose fails unsent, whatever thread or turn it is made on; one
        // made before goes (spec 9.1)
        if self.shared.disposal.is_set() {
            named_of(&request)?;

            return Ok(Call::refused(CallError::Disconnected(
                crate::router::core::DISPOSED.to_owned(),
            )));
        }

        let signal = request
            .options
            .signal
            .as_ref()
            .zip(request.options.connection_handle.as_ref())
            .map(|call| self.shared.disposal.watch(call));

        request_on(&self.shared.owner.downgrade(), ((payload, request), signal))
    }

    /// Sends a notification's payload to each subscription its procedure holds on the connections
    /// `recipients` names that `filter` keeps; or, given why its value does not write, to none.
    /// Its future gives the outcome of choosing its subscribers; each transport's send failure is
    /// reported with its connection.
    ///
    /// # Errors
    ///
    /// A filter that panics fails the notification before any subscriber is sent it.
    pub fn notify(
        &self,
        payload: Result<Bytes, RouterError>,
        request: NotifyRequest,
    ) -> BoxFuture<Result<(), RouterError>> {
        let NotifyRequest {
            procedure,
            recipients,
            filter,
            key,
        } = request;

        // ! once its handle is disposed, a notification made after it goes to nobody
        if self.shared.disposal.is_set() {
            return Box::pin(async { Ok(()) });
        }

        let posted = self.shared.owner.run(move |state: &mut ServerState| {
            notify(state, (payload, procedure, (recipients, filter, key)))
        });

        Box::pin(async move { posted.await.unwrap_or(Ok(())) })
    }

    /// Ends the credential's session `identifier` names on every connection that keeps it.
    pub fn end_session(&self, identifier: SessionIdentifier) -> BoxFuture<()> {
        // ! once its handle is disposed, the dispose's job lets every session go
        if self.shared.disposal.is_set() {
            return Box::pin(async {});
        }

        let posted = self.shared.owner.run(move |state: &mut ServerState| {
            end_credential_session(state, &identifier);
        });

        Box::pin(async move {
            posted.await.ok();
        })
    }

    /// Ends every `JWT`'s session whose identifier's issuer is `issuer`.
    pub fn end_sessions_of(&self, issuer: String) -> BoxFuture<()> {
        // ! once its handle is disposed, the dispose's job lets every session go
        if self.shared.disposal.is_set() {
            return Box::pin(async {});
        }

        let posted = self.shared.owner.run(move |state: &mut ServerState| {
            end_sessions_of(state, &issuer);
        });

        Box::pin(async move {
            posted.await.ok();
        })
    }

    /// Takes away the subscription of `call`, or its wait for a place. Gives whether the
    /// connection held that subscription; a waiting call holds none.
    pub fn unsubscribe(&self, call: CallAddress) -> BoxFuture<bool> {
        let posted = self.shared.owner.run(move |state: &mut ServerState| {
            leave_waiting(state, &call);
            unregister_tracked(state, (call.call_id, &call.connection_handle)).is_some()
        });

        Box::pin(async move { posted.await.unwrap_or(false) })
    }

    /// Ends the subscriptions of a connection's session, with `failure`.
    pub fn drop_subscriptions(
        &self,
        connection_handle: ConnectionHandle,
        failure: Failure,
    ) -> BoxFuture<()> {
        // ! once its handle is disposed, the dispose's job lets every subscription go, sending
        // nothing
        if self.shared.disposal.is_set() {
            return Box::pin(async {});
        }

        let posted = self.shared.owner.run(move |state: &mut ServerState| {
            end_session(state, (&connection_handle, "", failure));
        });

        Box::pin(async move {
            posted.await.ok();
        })
    }

    /// Registers a destination of its relay.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] as the relay refuses it.
    pub fn register_destination(
        &self,
        target: crate::router::relay::RelayTarget,
        options: &crate::router::relay::DestinationOptions,
    ) -> Result<crate::router::relay::DestinationRegistration, ProgrammerError> {
        crate::router::relay::register(&self.shared.relay, (target, options))
    }

    /// The destinations registered.
    #[must_use]
    pub fn destinations(&self) -> Vec<crate::router::relay::Destination> {
        crate::router::relay::destinations(&self.shared.relay)
    }

    /// What it holds right now, for diagnosis.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] when two parts name the same count.
    pub fn gauges(&self) -> BoxFuture<Result<Gauges, ProgrammerError>> {
        let gauged = self
            .shared
            .owner
            .run(|state: &mut ServerState| gauges(state));

        Box::pin(async move { gauged.await.unwrap_or_else(|_| Ok(Gauges::default())) })
    }

    /// Disposes of it: every call ends, and nothing more goes out. Disposed at once, a call made
    /// after it fails unsent; what it holds is let go in a later turn, behind what came before it,
    /// a call made before it among it, and a listener's dispose too (spec 9.0, 9.1).
    ///
    /// A server's own part goes on until the server's dispose: it hears its transport, and closes a
    /// connection silent past its timeout. Dispose of the server, not of its router alone, before
    /// you drop it.
    ///
    /// It lets go of its resolvers without waiting for what they hold to drop: a panic of a
    /// destructor is reported on `error`, maybe after the dispose settled. Give what may fail or
    /// wait as it closes a method of its own, and call it before you dispose.
    ///
    /// # Errors
    ///
    /// What its transport panicked with as it is let go of, once the rest is let go of too. A
    /// server's lets go of that transport itself, and gives it; where it panicked, a later dispose of
    /// that server's router takes the listener off.
    pub fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        self.shared.disposal.set();

        let disposed = self.shared.owner.run(|state: &mut ServerState| {
            dispose(state);
        });
        let disposal = self.shared.disposal.clone();

        Box::pin(async move {
            // * an owner that is gone has nothing more to tell: the panic that ended it was
            // reported on `error`
            disposed.await.ok();

            disposal.outcome()
        })
    }

    /// The mark its state and its handle share, which keeps what each dispose gives.
    pub(crate) fn disposal(&self) -> Disposal {
        self.shared.disposal.clone()
    }

    /// Whether the side settled: nothing queued, nothing running, nothing covered on a test's clock.
    #[cfg(any(test, feature = "testing"))]
    #[doc(hidden)]
    pub async fn settle(&self) {
        if let Some(activity) = self.shared.clock.activity() {
            activity.settled().await;
        }
    }
}

// What the subscription places hold, apart from notifications already established.
fn place_gauges(state: &ServerState) -> Gauges {
    let mut places = Gauges::default();

    places.counts.insert(
        "subscriptionsInFlight",
        state
            .in_flight
            .values()
            .map(|calls| u64::try_from(calls.len()).unwrap_or(u64::MAX))
            .sum(),
    );
    places.counts.insert(
        "subscriptionsWaiting",
        state
            .waiting
            .values()
            .map(|calls| u64::try_from(calls.len()).unwrap_or(u64::MAX))
            .sum(),
    );
    places
        .connection_handles
        .extend(state.in_flight.keys().cloned());

    places
}

// Forgets the in-flight holders and their waiters; established subscriptions stay held.
fn clear_places(state: &mut ServerState, handle: Option<&ConnectionHandle>) {
    if let Some(handle) = handle {
        state.in_flight.remove(handle);
        state.waiting.remove(handle);
    } else {
        state.in_flight.clear();
        state.waiting.clear();
    }
}

/// What a server's router holds, merged.
pub(crate) fn gauges(state: &ServerState) -> Result<Gauges, ProgrammerError> {
    let mut own = Gauges::default();

    own.counts.insert(
        "connections",
        u64::try_from(state.connections.len()).unwrap_or(u64::MAX),
    );
    own.connection_handles
        .extend(state.connections.keys().cloned());

    let places = place_gauges(state);

    let mut sessions = Gauges::default();
    let timed: u64 = state
        .kept
        .values()
        .flat_map(Ordered::values)
        .filter(|kept| !kept.presented.is_authentication)
        .map(|kept| u64::from(kept.timer.is_some()))
        .sum();

    // the connection's own place has no key
    let kept_under = |is_own: bool| {
        state
            .kept
            .values()
            .flat_map(Ordered::keys)
            .filter(|key| key.is_empty() == is_own)
            .map(|_| 1_u64)
            .sum()
    };
    let (authenticated, presented): (u64, u64) = (kept_under(true), kept_under(false));

    sessions
        .counts
        .insert("authenticatedSessions", authenticated);
    sessions.counts.insert("credentialSessions", presented);
    sessions.counts.insert("timedCredentialSessions", timed);
    sessions
        .connection_handles
        .extend(state.kept.keys().cloned());

    Gauges::merge(vec![
        own,
        state.core.gauges()?,
        places,
        state.notifications.gauges(),
        sessions,
        crate::router::relay::gauges(&state.relay),
    ])
}

// the connection a server's call names, once it asks nothing no server does and its options hold:
// a programmer's error otherwise
fn named_of(request: &RouterRequest) -> Result<ConnectionHandle, ProgrammerError> {
    let options = &request.options;

    if request.subscribes.is_some() {
        return Err(ProgrammerError::new(
            "a server does not subscribe to notifications; it sends them",
        ));
    }

    let Some(named) = options.connection_handle.clone() else {
        return Err(ProgrammerError::new(
            "a server request names the connection it goes to",
        ));
    };

    hold("a call's timeout", options.timeout)?;

    if let Some(RequestCredential::Jwt(token)) = &options.credential
        && token.is_empty()
    {
        return Err(ProgrammerError::new(
            "a call that presents a JWT gives its token, a string",
        ));
    }

    Ok(named)
}

/// Makes a call of the server's own on the owner `owner`, sent as it is made; its signal held
/// already, or none, held as its turn starts.
pub(crate) fn request_on(
    owner: &WeakOwner<ServerState>,
    ((payload, request), signal): ((Bytes, RouterRequest), Option<CallSignal>),
) -> Result<Call, ProgrammerError> {
    let named = named_of(&request)?;
    let RouterRequest {
        procedure,
        options,
        series,
        refusal,
        on_call_id,
        on_sent,
        ..
    } = request;
    let maximum_payload_bytes = procedure.maximum_payload_bytes;
    let procedure = procedure.address();
    let (reply, answer) = oneshot::channel();
    let posted = owner.post(Box::new(move |state: &mut ServerState| {
        let is_open = state.connections.contains_key(&named);
        // OPAQUE, the connection's session, as its answers announce it; a JWT, or an ELSEWHERE
        // beside it; OPAQUE with no session refuses the call once it started
        let (token, mut own_refusal) = match state.session_token_of(&named) {
            Ok(token) => (token, None),
            Err(error) => (None, Some(crate::router::core::call_error_of(error))),
        };
        let (credential, carried) = match presented_credential_of(
            options.credential.as_ref(),
            (RouterSide::Server, token.as_ref()),
        ) {
            Ok(presented) => (presented.credential, presented.carried),
            Err(error) => {
                own_refusal = own_refusal.or(Some(error));

                (None, None)
            }
        };

        if !is_open {
            own_refusal = Some(CallError::Disconnected(format!(
                "{named} is not an open connection"
            )));
        } else if own_refusal.is_none() {
            let transport = state.transport();
            // a credential its transport cannot carry fails the call before it goes: nothing was
            // tried. So does what the transport panics with; one gone carries nothing
            let uncarried = caught(("a transport", || {
                uncarried_of(
                    credential.as_ref(),
                    &Carriage {
                        carried: carried.as_deref(),
                        takes: &|_carried: &str| {
                            transport
                                .as_ref()
                                .is_some_and(|transport| transport.carries_credential(&named))
                        },
                        side: RouterSide::Server,
                        is_secure: &|| {
                            transport
                                .as_ref()
                                .is_some_and(|transport| transport.is_secure(&named))
                        },
                    },
                )
            }));

            own_refusal = match uncarried {
                Ok(uncarried) => uncarried.map(|uncarried| {
                    CallError::Failure(uncarried.of_call(Some(procedure), options.destination_id))
                }),
                Err(panicked) => Some(CallError::Other(Arc::new(panicked))),
            };
        }

        crate::router::requester::request(
            state,
            (
                payload,
                CoreRequest {
                    connection_handle: named,
                    credential,
                    on_drawn: None,
                    on_call_id,
                    on_sent,
                    opens_subscription: false,
                    paced: false,
                    options,
                    procedure,
                    maximum_payload_bytes,
                    // * its requester's refusal before the router's own
                    refusal: refusal.or(own_refusal),
                    series,
                    signal,
                    transport_credential: carried,
                    waits: None,
                },
                Box::new(move |outcome| {
                    drop(reply.send(outcome));
                }),
            ),
        );
    }));

    if posted.is_err() {
        return Ok(Call::refused(CallError::Disconnected(
            crate::router::core::DISPOSED.to_owned(),
        )));
    }

    Ok(Call::of(answer))
}

// keeps the types a later stage names in use
const _: usize = SESSION_TOKEN_BYTES;
const _: Option<fn(&RequestHeader)> = None;
const _: Option<FailureRecord> = None;
const _: Option<Responded<ServerState>> = None;
const _: fn(Failure) -> RouterError = reported;
const _: Option<Unresolved> = None;
