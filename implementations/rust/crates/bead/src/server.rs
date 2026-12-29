//! A server: a transport server, its router, its sessions and its services, built together. A
//! connection without a session closes once silent for the server's own timeout; one with a session
//! follows its session's timers; a listen held stops both while it lasts.

use core::fmt;
use core::time::Duration;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::Arc;
use std::time::SystemTime;

use tokio::runtime::Handle;

use crate::credentials::Credentials;
use crate::credentials::admissions::require_credential;
use crate::credentials::session_manager::{
    Arming, Inactivity, Session, SessionEvent, SessionManagerOptions, SessionState,
};
use crate::credentials::session_token::SessionToken;
use crate::debug::metrics::MetricsRegistry;
use crate::failures::errors::{CallError, ProgrammerError};
use crate::notifications::PacingLimitsOptions;
use crate::router::core::{self as router_core, Side};
use crate::router::relay::RelayOptions;
use crate::router::server::{
    RouterServer, RouterServerOptions, ServerState, end_connection_session,
};
use crate::router::types::{
    BoxFuture, ConnectionHandle, Gauges, IntakeLimitsOptions, RouterError, RouterLimitsOptions,
};
use crate::runtime::clock::{LayeredClocks, SharedClock, Timer, clock_of};
use crate::runtime::duration::{NEVER, hold};
use crate::runtime::ordered::Ordered;
use crate::runtime::owner::WeakOwner;
use crate::service::manager::{RequestDefaults, ServiceManagerOptions, ServiceManagerServer};
use crate::transport::life::KeptDispose;
use crate::transport::{Listened, ListenerId, ServerTransport, asked};

#[cfg(test)]
mod tests;

/// What hears what happens to a server's sessions.
pub type SessionListener = Arc<dyn Fn(&SessionEvent) + Send + Sync>;

/// How a server is built, beyond its transport.
#[derive(Clone, Default)]
#[non_exhaustive]
pub struct ServerOptions {
    /// The clock every layer runs on: its transport's, which one given must be.
    pub clock: Option<SharedClock>,
    /// The runtime its owner runs on: the current one when none. Its timers run on its clock, its
    /// transport's, so on the runtime that clock arms on.
    pub runtime: Option<Handle>,
    /// What resolves a `JWT` and an `ELSEWHERE`.
    pub credentials: Option<Credentials>,
    /// Its router's limits.
    pub limits: Option<RouterLimitsOptions>,
    /// How long a connection without a session may stay silent: [`NEVER`] by default.
    pub connection_inactivity_timeout: Option<Duration>,
    /// Whether a command unanswered past its timeout closes its connection.
    pub close_on_command_timeout: Option<bool>,
    /// What its router counts its calls into.
    pub metrics_registry: Option<MetricsRegistry>,
    /// What a paced subscription queues at most.
    pub pacing: Option<PacingLimitsOptions>,
    /// What its router holds of each connection untaken, past which it pauses that connection
    /// (spec 15.12).
    pub intake: Option<IntakeLimitsOptions>,
    /// Its router's relay's options: its admission, `require_credential` when none.
    pub relay: Option<RelayOptions>,
    /// Its sessions' defaults, and their clock, which must be its own.
    pub sessions: Option<SessionManagerOptions>,
}

impl fmt::Debug for ServerOptions {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ServerOptions")
            .field("limits", &self.limits)
            .field(
                "connection_inactivity_timeout",
                &self.connection_inactivity_timeout,
            )
            .finish_non_exhaustive()
    }
}

/// What a server keeps beside its router, in its router's owner.
pub(crate) struct Facade {
    pub(crate) sessions: SessionState,
    // the connections the transport holds: only these keep a session
    connections: Ordered<ConnectionHandle, ()>,
    // the connections being closed, so each is asked to close once
    closing: BTreeSet<ConnectionHandle>,
    // the connections with no session, each with the timer that closes it once silent
    idle: Ordered<ConnectionHandle, Option<Arc<dyn Timer>>>,
    // the listens each connection holds
    listens: Ordered<ConnectionHandle, u32>,
    connection_inactivity_timeout: Duration,
    listeners: Arc<Listened<SessionListener>>,
    // set by its dispose's job
    is_disposed: bool,
}

impl fmt::Debug for Facade {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Facade")
            .field("connections", &self.connections.len())
            .finish_non_exhaustive()
    }
}

// what arms a session's timers on the router's owner
struct SessionArming {
    owner: WeakOwner<ServerState>,
    clock: SharedClock,
}

impl Arming for SessionArming {
    fn arm(
        &self,
        due: Duration,
        (inactivity, connection_handle): (Inactivity, ConnectionHandle),
    ) -> Result<Arc<dyn Timer>, ProgrammerError> {
        // * cancelled once it fired, as a touch restarts it, its job does nothing
        self.owner
            .after((&self.clock, due), move |state: &mut ServerState| {
                reached(state, (inactivity, &connection_handle));
            })
    }
}

// the clock the sessions run on: the router's, which the server handed them
fn sessions_clock_of(state: &ServerState) -> &SharedClock {
    state
        .facade
        .as_ref()
        .map_or(&state.core.clock, |facade| facade.sessions.clock())
}

fn arming_of(state: &ServerState) -> SessionArming {
    SessionArming {
        owner: state.core.owner.clone(),
        clock: Arc::clone(sessions_clock_of(state)),
    }
}

fn wall_of(state: &ServerState) -> SystemTime {
    crate::credentials::session_manager::wall_of(sessions_clock_of(state))
}

// what happened to the sessions, told: the server's own reaction first, then the application's
// listeners, each within a guard
fn told(state: &mut ServerState, events: Vec<SessionEvent>) {
    // * one its reaction makes happen is told behind the one under way (spec 9.0)
    let mut untold = VecDeque::from(events);

    while let Some(event) = untold.pop_front() {
        untold.extend(react(state, &event));

        let Some(facade) = state.facade.as_ref() else {
            continue;
        };
        facade.listeners.each((
            |listener: &(dyn Fn(&SessionEvent) + Send + Sync + 'static)| listener(&event),
            |error| {
                state.listeners.report(&error, Some(connection_of(&event)));
            },
        ));
    }
}

const fn connection_of(event: &SessionEvent) -> &ConnectionHandle {
    match event {
        SessionEvent::Created(session)
        | SessionEvent::Updated(session)
        | SessionEvent::Deleted(session)
        | SessionEvent::ConnectionInactivityTimeoutReached(session)
        | SessionEvent::SessionInactivityTimeoutReached(session)
        | SessionEvent::DataChanged { session, .. }
        | SessionEvent::LastActivityChanged { session, .. }
        | SessionEvent::ConnectionInactivityTimeoutChanged { session, .. }
        | SessionEvent::SessionInactivityTimeoutChanged { session, .. } => {
            &session.connection_handle
        }
    }
}

// what the server does of an event of its sessions, and the events that makes happen
fn react(state: &mut ServerState, event: &SessionEvent) -> Vec<SessionEvent> {
    let mut events = Vec::new();

    match event {
        // a session stored once its connection was gone would outlive it; the session's own timers
        // take over from the idle one
        SessionEvent::Created(session) => {
            let handle = &session.connection_handle;
            let is_open = state
                .facade
                .as_ref()
                .is_some_and(|facade| facade.connections.contains_key(handle));

            if !is_open {
                if let Some(facade) = state.facade.as_mut() {
                    facade.sessions.delete(handle, &mut events);
                }

                return events;
            }

            stop_waiting(state, handle);
            stored(state, handle);
        }
        SessionEvent::Updated(session) => stored(state, &session.connection_handle),
        // a session that ended takes with it what its connection subscribed to, and leaves the
        // connection the server's own timeout, counted from the end
        SessionEvent::Deleted(session) => {
            let handle = &session.connection_handle;
            let is_open = state
                .facade
                .as_ref()
                .is_some_and(|facade| facade.connections.contains_key(handle));

            if is_open {
                state.core.answering.end_session(handle);
                end_connection_session(state, handle);
                wait(state, handle);
            }
        }
        // a connection silent for too long is gone: closing it ends its session too; ! one whose
        // listen is held is not silent
        SessionEvent::ConnectionInactivityTimeoutReached(session) => {
            let handle = &session.connection_handle;
            let is_listening = state
                .facade
                .as_ref()
                .is_some_and(|facade| facade.listens.contains_key(handle));

            if !is_listening {
                close(state, handle);
            }
        }
        // a session unused for too long ends; its connection stays, to open another
        SessionEvent::SessionInactivityTimeoutReached(session) => {
            if let Some(facade) = state.facade.as_mut() {
                facade
                    .sessions
                    .delete(&session.connection_handle, &mut events);
            }
        }
        SessionEvent::DataChanged { .. }
        | SessionEvent::LastActivityChanged { .. }
        | SessionEvent::ConnectionInactivityTimeoutChanged { .. }
        | SessionEvent::SessionInactivityTimeoutChanged { .. } => {}
    }

    events
}

// a session stored anew restarts its connection timer, which a listen held keeps stopped
fn stored(state: &mut ServerState, handle: &ConnectionHandle) {
    let is_listening = state
        .facade
        .as_ref()
        .is_some_and(|facade| facade.listens.contains_key(handle));

    if is_listening {
        keep_session(state, handle);
    }
}

fn reached(state: &mut ServerState, (inactivity, handle): (Inactivity, &ConnectionHandle)) {
    let event = state
        .facade
        .as_ref()
        .and_then(|facade| facade.sessions.reached((inactivity, handle)));

    if let Some(event) = event {
        told(state, vec![event]);
    }
}

fn stop_waiting(state: &mut ServerState, handle: &ConnectionHandle) {
    if let Some(facade) = state.facade.as_mut()
        && let Some(Some(timer)) = facade.idle.remove(handle)
    {
        timer.cancel();
    }
}

// a connection that was never opened or is gone keeps nothing
fn forget_connection(state: &mut ServerState, handle: &ConnectionHandle) {
    let mut events = Vec::new();

    stop_waiting(state, handle);

    if let Some(facade) = state.facade.as_mut() {
        facade.connections.remove(handle);
        facade.listens.remove(handle);
        facade.sessions.delete(handle, &mut events);
    }

    told(state, events);
}

// a close asked once; one the transport no longer holds tells no close, so what it left goes now
fn close(state: &mut ServerState, handle: &ConnectionHandle) {
    // a transport gone holds no connection: its owner is ending
    let Some(transport) = state.transport() else {
        return;
    };
    let Some(facade) = state.facade.as_mut() else {
        return;
    };

    if !facade.closing.insert(Arc::clone(handle)) {
        return;
    }

    let closing = crate::transport::caught(("a transport's close", || transport.close(handle)));
    let owner = state.core.owner.clone();
    let handle = Arc::clone(handle);

    state.core.owner.cover(async move {
        let outcome = match closing {
            Ok(closing) => crate::transport::caught_future(("a transport's close", closing)).await,
            Err(panicked) => Err(panicked),
        };
        owner.offer(Box::new(move |state: &mut ServerState| {
            match outcome {
                Ok(false) => forget_connection(state, &handle),
                Ok(true) => {}
                Err(panicked) => state.listeners.report(&panicked.into(), Some(&handle)),
            }

            if let Some(facade) = state.facade.as_mut() {
                facade.closing.remove(&handle);
            }
        }));
    });
}

// a connection without a session is closed once silent for the server's own timeout, counted
// afresh; ! none runs while a listen is held, whose end arms it
fn wait(state: &mut ServerState, handle: &ConnectionHandle) {
    let Some(facade) = state.facade.as_ref() else {
        return;
    };
    let timeout = facade.connection_inactivity_timeout;
    let timer = (timeout != NEVER && !facade.listens.contains_key(handle)).then(|| {
        let closed = Arc::clone(handle);

        state.core.after(timeout, move |state: &mut ServerState| {
            close(state, &closed);
        })
    });

    // ! armed before the one it replaces stops: a refusal leaves that one to bound the silence
    let timer = match timer.transpose() {
        Ok(timer) => timer,
        Err(error) => {
            let is_bounded = matches!(facade.idle.get(handle), Some(Some(_)));

            refused(state, (error, handle));

            if !is_bounded {
                close(state, handle);
            }

            return;
        }
    };

    stop_waiting(state, handle);

    if let Some(facade) = state.facade.as_mut() {
        facade.idle.insert(Arc::clone(handle), timer);
    }
}

// a connection's timer the server restarts and its clock refuses
fn refused(state: &mut ServerState, (error, handle): (ProgrammerError, &ConnectionHandle)) {
    state.report(
        router_core::reported_call(CallError::Refused(error)),
        handle,
    );
}

// a session's connection timer, stopped while a listen is held; its session timer runs on
fn keep_session(state: &mut ServerState, handle: &ConnectionHandle) {
    let arming = arming_of(state);

    if let Some(facade) = state.facade.as_mut() {
        let reset = facade
            .sessions
            .reset_connection_inactivity_timeout((handle, NEVER), &arming);

        drop(reset);
    }
}

/// A connection drawn: before the router's own, so a resolver that stores a session finds it open.
pub(crate) fn on_connection(state: &mut ServerState, handle: &ConnectionHandle) {
    let Some(facade) = state.facade.as_mut() else {
        return;
    };

    // ! posted by its transport behind its dispose: nothing would stop the timer armed here
    if facade.is_disposed {
        return;
    }

    facade.connections.insert(Arc::clone(handle), ());
    wait(state, handle);
}

/// A message: each is activity, whatever the router makes of it; a connection that speaks is open.
pub(crate) fn on_message(state: &mut ServerState, handle: &ConnectionHandle) {
    // * a router with no facade reads no clock for a message (spec/debugging.md 3.1)
    if state
        .facade
        .as_ref()
        .is_none_or(|facade| facade.is_disposed)
    {
        return;
    }

    let now = wall_of(state);
    let arming = arming_of(state);
    let mut events = Vec::new();
    let Some(facade) = state.facade.as_mut() else {
        return;
    };

    facade.connections.insert(Arc::clone(handle), ());

    let touched = facade.sessions.touch((handle, now), (&arming, &mut events));
    let is_listening = facade.listens.contains_key(handle);
    let touched = match touched {
        Ok(session) => session.is_some(),
        // the timer before the one refused runs on: the connection stays
        Err(error) => {
            refused(state, (error, handle));

            true
        }
    };

    if !touched {
        wait(state, handle);
    } else if is_listening {
        keep_session(state, handle);
    }

    told(state, events);
}

// the end of the last listen held: the connection's silence counts anew from it
fn resume(state: &mut ServerState, handle: &ConnectionHandle) {
    let arming = arming_of(state);
    let session = state
        .facade
        .as_ref()
        .and_then(|facade| facade.sessions.get(handle));
    let Some(session) = session else {
        return wait(state, handle);
    };

    let Some(facade) = state.facade.as_mut() else {
        return;
    };
    let reset = facade.sessions.reset_connection_inactivity_timeout(
        (
            handle,
            session.connection_inactivity_timeout.unwrap_or(NEVER),
        ),
        &arming,
    );

    // the listen had stopped the connection's timer: nothing bounds its silence
    if let Err(error) = reset {
        refused(state, (error, handle));
        close(state, handle);
    }
}

/// A listen held, or its end: the first held stops the connection's timers, and the end of the last
/// arms them afresh; a listen of a connection the server does not hold counts nothing.
pub(crate) fn on_listen(state: &mut ServerState, (is_held, handle): (bool, &ConnectionHandle)) {
    let Some(facade) = state.facade.as_mut() else {
        return;
    };
    let before = facade.listens.get(handle).copied().unwrap_or(0);
    let after = if is_held {
        Some(before.saturating_add(1))
    } else {
        before.checked_sub(1)
    };
    let Some(after) = after else {
        return;
    };

    if !facade.connections.contains_key(handle) {
        return;
    }

    if after == 0 {
        facade.listens.remove(handle);

        return resume(state, handle);
    }

    facade.listens.insert(Arc::clone(handle), after);

    let is_idle = facade.idle.contains_key(handle);

    if before == 0 && is_idle {
        wait(state, handle);
    } else if before == 0 {
        keep_session(state, handle);
    }
}

/// A connection closed.
pub(crate) fn on_close(state: &mut ServerState, handle: &ConnectionHandle) {
    if state.facade.is_some() {
        forget_connection(state, handle);
    }
}

// the server's own gauges
fn facade_gauges(facade: &Facade) -> Gauges {
    let mut gauges = Gauges::default();

    gauges
        .connection_handles
        .extend(facade.connections.keys().cloned());
    gauges
        .connection_handles
        .extend(facade.idle.keys().cloned());
    gauges
        .connection_handles
        .extend(facade.listens.keys().cloned());

    for (name, count) in [
        ("closing", facade.closing.len()),
        ("connections", facade.connections.len()),
        ("idle", facade.idle.len()),
        ("listening", facade.listens.len()),
    ] {
        gauges
            .counts
            .insert(name, u64::try_from(count).unwrap_or(u64::MAX));
    }

    gauges
}

fn dispose_facade(state: &mut ServerState) {
    if let Some(facade) = state.facade.as_mut() {
        facade.is_disposed = true;

        for (_, timer) in facade.idle.drain() {
            if let Some(timer) = timer {
                timer.cancel();
            }
        }

        facade.listens.clear();
        facade.connections.clear();
        // the closes still under way settle on their own: the server asks nothing more of them
        facade.closing.clear();
    }
}

// ── Health ───────────────────────────────────────────────────────────────────────────────────

/// The ratio of a ceiling past which a count warns.
pub const WARNING_RATIO: f64 = 0.8;

/// A layer's gauges, set against the connections its transport holds.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct LayerGauges {
    /// What it found that should never be.
    pub anomalies: Vec<String>,
    /// What it holds at most, by name.
    pub ceilings: BTreeMap<&'static str, u64>,
    /// What it holds, by name.
    pub counts: BTreeMap<&'static str, u64>,
    /// The connections it keeps that the transport no longer holds.
    pub orphans: u64,
}

/// Each layer's gauges.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct ServerGauges {
    /// The router's.
    pub router: LayerGauges,
    /// The server's own.
    pub server: LayerGauges,
    /// The sessions'.
    pub sessions: LayerGauges,
    /// The transport's.
    pub transport: LayerGauges,
}

/// A check's status, worst last.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[non_exhaustive]
pub enum HealthStatus {
    /// All is well.
    Pass,
    /// A count nears its ceiling.
    Warn,
    /// Something kept should not be.
    Fail,
}

impl HealthStatus {
    /// Its name, as a health check writes it.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pass => "pass",
            Self::Warn => "warn",
            Self::Fail => "fail",
        }
    }
}

/// One check of a server's health.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct HealthCheck {
    /// What it observed.
    pub observed_value: u64,
    /// What it says of it.
    pub output: Option<String>,
    /// Its status.
    pub status: HealthStatus,
}

/// A server's health: each check, and the worst status.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Health {
    /// Each check, by name.
    pub checks: BTreeMap<String, Vec<HealthCheck>>,
    /// The worst status.
    pub status: HealthStatus,
}

/// A layer's gauges, set against `held`, the connections its transport holds.
#[must_use]
pub(crate) fn layer_gauges_of(gauges: Gauges, held: &BTreeSet<ConnectionHandle>) -> LayerGauges {
    let orphans = gauges
        .connection_handles
        .iter()
        .filter(|handle| !held.contains(*handle))
        .count();

    LayerGauges {
        anomalies: gauges.anomalies,
        ceilings: gauges.ceilings,
        counts: gauges.counts,
        orphans: u64::try_from(orphans).unwrap_or(u64::MAX),
    }
}

/// The health its gauges give.
#[must_use]
pub(crate) fn health_of(gauges: &ServerGauges) -> Health {
    let mut checks = BTreeMap::new();
    let mut status = HealthStatus::Pass;
    let mut check = |name: String, found: HealthCheck| {
        status = status.max(found.status);
        checks.insert(name, vec![found]);
    };

    for (layer, gauges) in [
        ("router", &gauges.router),
        ("server", &gauges.server),
        ("sessions", &gauges.sessions),
        ("transport", &gauges.transport),
    ] {
        check(
            format!("{layer}:orphans"),
            if gauges.orphans == 0 {
                HealthCheck {
                    observed_value: 0,
                    output: None,
                    status: HealthStatus::Pass,
                }
            } else {
                HealthCheck {
                    observed_value: gauges.orphans,
                    output: Some(format!(
                        "{} connections kept that the transport no longer holds",
                        gauges.orphans
                    )),
                    status: HealthStatus::Fail,
                }
            },
        );
        check(
            format!("{layer}:anomalies"),
            if gauges.anomalies.is_empty() {
                HealthCheck {
                    observed_value: 0,
                    output: None,
                    status: HealthStatus::Pass,
                }
            } else {
                HealthCheck {
                    observed_value: u64::try_from(gauges.anomalies.len()).unwrap_or(u64::MAX),
                    output: Some(gauges.anomalies.join("; ")),
                    status: HealthStatus::Fail,
                }
            },
        );

        for (name, &count) in &gauges.counts {
            if let Some(&ceiling) = gauges.ceilings.get(name) {
                // * the ratio of 0.8 held in whole numbers: a count at 4 fifths of its ceiling or past
                let is_near =
                    u128::from(count).saturating_mul(5) >= u128::from(ceiling).saturating_mul(4);

                check(
                    format!("{layer}:{name}"),
                    HealthCheck {
                        observed_value: count,
                        output: Some(format!("{count} of {ceiling}")),
                        status: if is_near {
                            HealthStatus::Warn
                        } else {
                            HealthStatus::Pass
                        },
                    },
                );
            }
        }
    }

    Health { checks, status }
}

// ── The sessions' handle ─────────────────────────────────────────────────────────────────────

/// A server's sessions: a handle to its router's owner, which holds them.
#[derive(Clone)]
pub struct SessionManager {
    router: RouterServer,
    listeners: Arc<Listened<SessionListener>>,
}

impl fmt::Debug for SessionManager {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SessionManager")
            .finish_non_exhaustive()
    }
}

fn on_owner<T: Send + 'static, J: FnOnce(&mut ServerState) -> T + Send + 'static>(
    router: &RouterServer,
    (job, otherwise): (J, T),
) -> BoxFuture<T> {
    let pending = router.owner().run(job);

    Box::pin(async move { pending.await.unwrap_or(otherwise) })
}

fn kept_by_its_token() -> CallError {
    CallError::Refused(ProgrammerError::new(
        "the connection authenticated by an access token keeps the session that token gave it: end_session ends it",
    ))
}

impl SessionManager {
    // runs `job` on the sessions in their owner's turn, then tells what happened to them;
    // `otherwise` once they are gone
    fn on_sessions<T, J>(&self, (job, otherwise): (J, T)) -> BoxFuture<T>
    where
        T: Send + 'static,
        J: FnOnce(&mut SessionState, (&dyn Arming, &mut Vec<SessionEvent>)) -> T + Send + 'static,
    {
        self.on_unauthenticated((None, job), otherwise)
    }

    // ! as `on_sessions`, but refused on a connection that authenticated: it has its token's session,
    // ended or not, and none beside it
    fn on_unauthenticated<T, J>(
        &self,
        (refused, job): (Option<(ConnectionHandle, T)>, J),
        otherwise: T,
    ) -> BoxFuture<T>
    where
        T: Send + 'static,
        J: FnOnce(&mut SessionState, (&dyn Arming, &mut Vec<SessionEvent>)) -> T + Send + 'static,
    {
        let pending = self.router.owner().run(move |state: &mut ServerState| {
            if let Some((handle, refusal)) = refused
                && state.authenticated.contains_key(&handle)
            {
                return Some(refusal);
            }

            let arming = arming_of(state);
            let mut events = Vec::new();
            let done = state
                .facade
                .as_mut()
                .map(|facade| job(&mut facade.sessions, (&arming, &mut events)));

            told(state, events);

            done
        });

        Box::pin(async move { pending.await.ok().flatten().unwrap_or(otherwise) })
    }

    /// A session of `connection_handle`, not stored: holding nothing, never timed out, its
    /// activity now.
    #[must_use]
    pub fn create(&self, connection_handle: ConnectionHandle) -> Session {
        Session::new(
            connection_handle,
            crate::credentials::session_manager::wall_of(&self.router.clock()),
        )
    }

    /// Hears what happens to its sessions from now on; the id given takes it off again, with
    /// [`SessionManager::off`]. What a listener panics is reported on its server's router with the
    /// session's connection, and changes nothing.
    pub fn on(&self, listener: SessionListener) -> ListenerId {
        self.listeners.add(listener)
    }

    /// Hears no more with the listener `listener` names: one taken off already, or of another
    /// part, changes nothing.
    pub fn off(&self, listener: ListenerId) {
        self.listeners.off(listener);
    }

    /// A copy of the session of `connection_handle`.
    pub fn get(&self, connection_handle: ConnectionHandle) -> BoxFuture<Option<Session>> {
        self.on_sessions((move |sessions, _| sessions.get(&connection_handle), None))
    }

    /// A copy of every session.
    pub fn all(&self) -> BoxFuture<Vec<Session>> {
        self.on_sessions((|sessions, _| sessions.all(), Vec::new()))
    }

    /// The connections that hold a session.
    pub fn connection_handles(&self) -> BoxFuture<Vec<ConnectionHandle>> {
        self.on_sessions((|sessions, _| sessions.connection_handles(), Vec::new()))
    }

    /// Whether `connection_handle` holds a session.
    pub fn has(&self, connection_handle: ConnectionHandle) -> BoxFuture<bool> {
        self.on_sessions((move |sessions, _| sessions.has(&connection_handle), false))
    }

    /// The token of the session of `connection_handle`.
    pub fn session_token_of(
        &self,
        connection_handle: ConnectionHandle,
    ) -> BoxFuture<Option<SessionToken>> {
        self.on_sessions((
            move |sessions, _| sessions.token_of(&connection_handle),
            None,
        ))
    }

    /// Stores `session`, its token drawn when it has none: stored as it is called, its timeouts
    /// judged first, as both other sides judge them; its future gives the session stored.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] at once for a timeout spec 1.4 does not hold, before anything is
    /// stored. Its future fails [`CallError::Refused`] for a token another connection's session
    /// holds, which only the sessions held can tell, and [`CallError::Disconnected`] once its
    /// server is disposed.
    pub fn set(
        &self,
        session: Session,
    ) -> Result<BoxFuture<Result<Session, CallError>>, ProgrammerError> {
        // * what needs no session held is refused as it is made; a timeout left out takes the
        // default its manager held as it was built
        for timeout in [
            session.connection_inactivity_timeout,
            session.session_inactivity_timeout,
        ]
        .into_iter()
        .flatten()
        {
            hold("an inactivity timeout", timeout)?;
        }

        let refused = Some((
            Arc::clone(&session.connection_handle),
            Err(kept_by_its_token()),
        ));

        Ok(self.on_unauthenticated(
            (refused, move |sessions, taken| sessions.set(session, taken)),
            Err(CallError::Disconnected(
                "the sessions were disposed".to_owned(),
            )),
        ))
    }

    /// The session of `connection_handle`, stored first, its activity now, when it has none.
    ///
    /// # Errors
    ///
    /// A [`CallError`] when the connection or the sessions are gone, or its token cannot be drawn.
    pub fn get_or_else_set(
        &self,
        connection_handle: ConnectionHandle,
    ) -> BoxFuture<Result<Session, CallError>> {
        let refused = Some((Arc::clone(&connection_handle), Err(kept_by_its_token())));

        self.on_unauthenticated(
            (refused, move |sessions, taken| {
                sessions.get_or_else_set(&connection_handle, taken)
            }),
            Err(CallError::Disconnected(
                "the sessions were disposed".to_owned(),
            )),
        )
    }

    /// Deletes the session of `connection_handle`; whether there was one.
    ///
    /// # Errors
    ///
    /// [`CallError::Refused`] on a connection that authenticated by an access token, which keeps the
    /// session that token gave it.
    pub fn delete(
        &self,
        connection_handle: ConnectionHandle,
    ) -> BoxFuture<Result<bool, CallError>> {
        let refused = Some((Arc::clone(&connection_handle), Err(kept_by_its_token())));

        self.on_unauthenticated(
            (refused, move |sessions, (_, events)| {
                Ok(sessions.delete(&connection_handle, events))
            }),
            Ok(false),
        )
    }

    /// Stamps the activity of `connection_handle`'s session now, restarting its timers.
    ///
    /// # Errors
    ///
    /// [`CallError::Refused`] when its clock refuses a timer, the one before it running on.
    pub fn touch(
        &self,
        connection_handle: ConnectionHandle,
    ) -> BoxFuture<Result<Option<Session>, CallError>> {
        on_owner(
            &self.router,
            (
                move |state: &mut ServerState| {
                    let (now, arming) = (wall_of(state), arming_of(state));
                    let mut events = Vec::new();
                    let touched = state
                        .facade
                        .as_mut()
                        .map(|facade| {
                            facade
                                .sessions
                                .touch((&connection_handle, now), (&arming, &mut events))
                        })
                        .transpose()
                        .map(Option::flatten)
                        .map_err(CallError::Refused);

                    told(state, events);

                    touched
                },
                Ok(None),
            ),
        )
    }

    /// Stores the data `session` holds in the session of its connection.
    pub fn update_data(&self, session: Session) -> BoxFuture<Option<Session>> {
        let Session {
            connection_handle,
            data,
            ..
        } = session;

        self.on_sessions((
            move |sessions, (_, events)| sessions.update_data((&connection_handle, data), events),
            None,
        ))
    }

    /// Sets the connection's timeout `session` holds on the session of its connection, its
    /// manager's default when none.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a timeout spec 1.4 does not hold. Its future fails
    /// [`CallError::Refused`] when its clock refuses the timer, the one before it running on.
    pub fn update_connection_inactivity_timeout(
        &self,
        session: Session,
    ) -> Result<BoxFuture<Result<Option<Session>, CallError>>, ProgrammerError> {
        let Session {
            connection_handle,
            connection_inactivity_timeout: timeout,
            ..
        } = session;

        if let Some(timeout) = timeout {
            hold("an inactivity timeout", timeout)?;
        }

        Ok(self.on_sessions((
            move |sessions, taken| {
                sessions
                    .update_connection_inactivity_timeout((&connection_handle, timeout), taken)
                    .map_err(CallError::Refused)
            },
            Ok(None),
        )))
    }

    /// Sets the session's own timeout `session` holds on the session of its connection, its
    /// manager's default when none.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a timeout spec 1.4 does not hold. Its future fails
    /// [`CallError::Refused`] when its clock refuses the timer, the one before it running on.
    pub fn update_session_inactivity_timeout(
        &self,
        session: Session,
    ) -> Result<BoxFuture<Result<Option<Session>, CallError>>, ProgrammerError> {
        let Session {
            connection_handle,
            session_inactivity_timeout: timeout,
            ..
        } = session;

        if let Some(timeout) = timeout {
            hold("an inactivity timeout", timeout)?;
        }

        Ok(self.on_sessions((
            move |sessions, taken| {
                sessions
                    .update_session_inactivity_timeout((&connection_handle, timeout), taken)
                    .map_err(CallError::Refused)
            },
            Ok(None),
        )))
    }

    /// Restarts the connection's timer of `connection_handle`'s session at `timeout`.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a timeout spec 1.4 does not hold. Its future fails
    /// [`CallError::Refused`] when its clock refuses the timer, the one before it running on.
    pub fn reset_connection_inactivity_timeout(
        &self,
        connection_handle: ConnectionHandle,
        timeout: Duration,
    ) -> Result<BoxFuture<Result<(), CallError>>, ProgrammerError> {
        let timeout = hold("a connection inactivity timeout", timeout)?;

        Ok(self.on_sessions((
            move |sessions, (arming, _)| {
                sessions
                    .reset_connection_inactivity_timeout((&connection_handle, timeout), arming)
                    .map_err(CallError::Refused)
            },
            Ok(()),
        )))
    }

    /// Restarts the session's own timer of `connection_handle` at `timeout`.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a timeout spec 1.4 does not hold. Its future fails
    /// [`CallError::Refused`] when its clock refuses the timer, the one before it running on.
    pub fn reset_session_inactivity_timeout(
        &self,
        connection_handle: ConnectionHandle,
        timeout: Duration,
    ) -> Result<BoxFuture<Result<(), CallError>>, ProgrammerError> {
        let timeout = hold("a session inactivity timeout", timeout)?;

        Ok(self.on_sessions((
            move |sessions, (arming, _)| {
                sessions
                    .reset_session_inactivity_timeout((&connection_handle, timeout), arming)
                    .map_err(CallError::Refused)
            },
            Ok(()),
        )))
    }

    /// Its sessions and its timers, counted.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] when two parts name the same count.
    pub fn gauges(&self) -> BoxFuture<Result<Gauges, ProgrammerError>> {
        self.on_sessions((|sessions, _| sessions.gauges(), Ok(Gauges::default())))
    }
}

// ── The server ───────────────────────────────────────────────────────────────────────────────

struct Shared {
    // the runtime its dispose runs on, its router's
    runtime: Handle,
    router: RouterServer,
    services: ServiceManagerServer,
    sessions: SessionManager,
    transport: Arc<dyn ServerTransport>,
    disposed: KeptDispose,
}

/// A server: its transport, its router, its sessions and its services.
#[derive(Clone)]
pub struct Server {
    shared: Arc<Shared>,
}

impl fmt::Debug for Server {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Server").finish_non_exhaustive()
    }
}

impl Server {
    /// A server over `transport`, built before the transport starts.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] as its router, its sessions or its services refuse their options.
    pub fn new(
        transport: Arc<dyn ServerTransport>,
        options: &ServerOptions,
    ) -> Result<Self, ProgrammerError> {
        let connection_inactivity_timeout = hold(
            "a connection's inactivity timeout",
            options.connection_inactivity_timeout.unwrap_or(NEVER),
        )?;
        // * one clock for every layer: the transport's, which the sessions and the router are
        // both handed
        let runtime = crate::runtime::platform::runtime_of(options.runtime.as_ref(), "a router")?;
        let clock = clock_of(&LayeredClocks {
            beneath: &transport.clock(),
            given: options.clock.as_ref(),
            layer: "a server",
            below: "its transport",
        })?;
        let sessions_options = options.sessions.clone().unwrap_or_default();
        let sessions = SessionState::new(&SessionManagerOptions {
            clock: Some(clock_of(&LayeredClocks {
                beneath: &clock,
                given: sessions_options.clock.as_ref(),
                layer: "a server's session manager",
                below: "its server",
            })?),
            ..sessions_options
        })?;
        let listeners: Arc<Listened<SessionListener>> = Arc::default();
        let facade = Facade {
            sessions,
            connections: Ordered::new(),
            closing: BTreeSet::new(),
            idle: Ordered::new(),
            listens: Ordered::new(),
            connection_inactivity_timeout,
            listeners: Arc::clone(&listeners),
            is_disposed: false,
        };
        // a server's relay admits by default a credential it forwards, for its destination to
        // verify, and no session of leg A's
        let mut relay = options.relay.clone().unwrap_or_default();

        if relay.before_route.is_none() {
            relay.before_route = Some(require_credential());
        }

        let router = RouterServer::build(
            Arc::clone(&transport),
            (
                &RouterServerOptions {
                    last_call_id: None,
                    session_of: None,
                    clock: Some(clock),
                    runtime: Some(runtime.clone()),
                    limits: options.limits.clone(),
                    metrics_registry: options.metrics_registry.clone(),
                    pacing: options.pacing.clone(),
                    intake: options.intake.clone(),
                    credentials: options.credentials.clone(),
                    relay: Some(relay),
                    session_token_of: None,
                },
                Some(facade),
            ),
        )?;
        let closing = router.clone();
        let services = ServiceManagerServer::new(
            router.clone(),
            &ServiceManagerOptions {
                close_connection: Some(Arc::new(move |handle: &ConnectionHandle| {
                    let handle = Arc::clone(handle);
                    closing
                        .owner()
                        .offer(Box::new(move |state: &mut ServerState| {
                            close(state, &handle);
                        }));
                })),
                defaults: Some(RequestDefaults {
                    close_on_timeout: options.close_on_command_timeout,
                    timeout: None,
                }),
                clock: None,
            },
        )?;

        Ok(Self {
            shared: Arc::new(Shared {
                disposed: KeptDispose::default(),
                runtime,
                sessions: SessionManager {
                    router: router.clone(),
                    listeners,
                },
                router,
                services,
                transport,
            }),
        })
    }

    /// Its router.
    #[must_use]
    pub fn router(&self) -> &RouterServer {
        &self.shared.router
    }

    /// Its services.
    #[must_use]
    pub fn services(&self) -> &ServiceManagerServer {
        &self.shared.services
    }

    /// Its sessions.
    #[must_use]
    pub fn sessions(&self) -> &SessionManager {
        &self.shared.sessions
    }

    /// Its transport.
    #[must_use]
    pub fn transport(&self) -> Arc<dyn ServerTransport> {
        Arc::clone(&self.shared.transport)
    }

    /// Each layer's gauges, set against the connections the transport holds.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] when two parts name the same count.
    pub fn gauges(&self) -> BoxFuture<Result<ServerGauges, ProgrammerError>> {
        let transport = Arc::clone(&self.shared.transport);
        let gauged = self
            .shared
            .router
            .owner()
            .run(move |state: &mut ServerState| {
                let router = crate::router::server::gauges(state)?;
                let (own, sessions) = match state.facade.as_ref() {
                    Some(facade) => (facade_gauges(facade), facade.sessions.gauges()?),
                    None => (Gauges::default(), Gauges::default()),
                };
                let held = transport.gauges().unwrap_or_else(|| {
                    let mut held = Gauges::default();

                    if let Some(facade) = state.facade.as_ref() {
                        held.connection_handles
                            .extend(facade.connections.keys().cloned());
                    }

                    held
                });
                let handles = held.connection_handles.clone();

                Ok(ServerGauges {
                    router: layer_gauges_of(router, &handles),
                    server: layer_gauges_of(own, &handles),
                    sessions: layer_gauges_of(sessions, &handles),
                    transport: layer_gauges_of(held, &handles),
                })
            });

        Box::pin(async move { gauged.await.unwrap_or_else(|_| Ok(ServerGauges::default())) })
    }

    /// Its health, from its gauges.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] when two parts name the same count.
    pub fn health(&self) -> BoxFuture<Result<Health, ProgrammerError>> {
        let gauges = self.gauges();

        Box::pin(async move { Ok(health_of(&gauges.await?)) })
    }

    /// Disposes of it: its router, its sessions, then its transport, by that transport's
    /// [`dispose`](ServerTransport::dispose): it starts no more, a start under way ended. Its
    /// router disposed at once, a call made after it fails unsent; what it holds is let go in a
    /// later turn, behind what came before it, a call made before it among it, and a listener's
    /// dispose too (spec 9.0, 9.1); its transport's dispose follows that turn. It takes effect as
    /// it is called, its work on a task of its own, so dropping the future cancels nothing.
    ///
    /// A step that fails keeps no other from its end, and the first failure is what it gives. A
    /// later dispose settles with the first and gives its outcome.
    ///
    /// It lets go of its router's resolvers without waiting for what they hold to drop: a panic of
    /// a destructor is reported on the router's `error`, maybe after the dispose settled. Give what
    /// may fail or wait as it closes a method of its own, and call it before you dispose.
    ///
    /// # Errors
    ///
    /// What its transport panicked with as it is let go of, or what its transport's own dispose
    /// failed or panicked with.
    pub fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        let shared = &self.shared;

        // ! by every dispose, outside the kept one: a call made once any returned fails unsent
        shared.router.mark_disposed();
        shared.disposed.dispose(&shared.runtime, || {
            let disposed = shared.router.owner().run(|state: &mut ServerState| {
                // ! first: a clock that panics as a silence timer is cancelled ends this job, and
                // its transport would be let go of as the owner ends, its panic given by no dispose
                for handle in crate::router::server::let_go_of_server(state) {
                    on_close(state, &handle);
                }
                dispose_facade(state);
                crate::router::server::dispose(state);

                if let Some(facade) = state.facade.as_mut() {
                    facade.sessions.dispose();
                }
            });
            let disposal = shared.router.disposal();
            let transport = Arc::clone(&shared.transport);

            Box::pin(async move {
                // * an owner that is gone has nothing more to tell: the panic that ended it was
                // reported on `error`
                disposed.await.ok();

                let ended = asked(|| transport.dispose()).await;

                disposal.outcome().and(ended)
            })
        })
    }

    /// Reports what went wrong that no call waits on, through its router.
    pub fn report(&self, error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
        self.shared.router.report(error, connection_handle);
    }
}

pub(crate) fn sessions_of(state: &ServerState) -> Option<&SessionState> {
    state.facade.as_ref().map(|facade| &facade.sessions)
}
