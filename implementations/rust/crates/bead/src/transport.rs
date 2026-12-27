//! What a router takes its envelopes from and hands them to (spec 15.1): a transport server's
//! connections, each under a handle it draws, and a transport client's one connection; the events
//! each tells, each listener called within a guard, so what one throws is reported and the transport
//! goes on as if it returned.

use core::fmt;
use core::future::Future;
use core::pin::Pin;
use core::sync::atomic::{AtomicU64, Ordering};
use core::task::{Context, Poll};
use core::time::Duration;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use tokio::runtime::Handle;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::failures::errors::{
    ConnectError, ProgrammerError, ReadyStateError, ReconnectError, TransportError,
};
use crate::failures::failure::ProcedureAddress;
use crate::router::types::{BoxFuture, ConnectionHandle, Gauges, RouterError, TransportMessage};
use crate::runtime::clock::{Schedule, SharedClock};
use crate::runtime::duration::hold_delay;
use crate::runtime::lock::locked;
use crate::runtime::platform;

pub(crate) mod joined_server;
pub(crate) mod life;
#[cfg(any(feature = "websocket", feature = "http"))]
pub(crate) mod server_bounds;
#[cfg(test)]
mod tests;

/// What a transport's send gives: handed over and done, or handed over and settling later.
#[non_exhaustive]
pub enum Sent {
    /// Handed over, and done.
    Done,
    /// Handed over, settling later.
    Later(BoxFuture<Result<(), RouterError>>),
}

impl fmt::Debug for Sent {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Done => formatter.write_str("Done"),
            Self::Later(_) => formatter.write_str("Later"),
        }
    }
}

/// Where a transport's end stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum ReadyState {
    /// Opening.
    Connecting,
    /// Open.
    Open,
    /// Closing.
    Closing,
    /// Closed.
    Closed,
    /// Never opened.
    Uninitialized,
    /// Reconnecting.
    Reconnecting,
}

impl ReadyState {
    /// Its name.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Connecting => "CONNECTING",
            Self::Open => "OPEN",
            Self::Closing => "CLOSING",
            Self::Closed => "CLOSED",
            Self::Uninitialized => "UNINITIALIZED",
            Self::Reconnecting => "RECONNECTING",
        }
    }

    /// Its name, as a sentence says it.
    #[must_use]
    pub const fn said(self) -> &'static str {
        match self {
            Self::Connecting => "connecting",
            Self::Open => "open",
            Self::Closing => "closing",
            Self::Closed => "closed",
            Self::Uninitialized => "uninitialized",
            Self::Reconnecting => "reconnecting",
        }
    }
}

/// What a client transport's send is refused with while it is not open (debugging 9.7): before its
/// open, uninitialized or connecting, its ready state's refusal; once its state is a close's,
/// closing, closed or reconnecting, a disconnection, as a call pending when the close came fails.
pub(crate) fn refused_unless_open(ready: ReadyState) -> RouterError {
    match ready {
        ReadyState::Uninitialized | ReadyState::Connecting => {
            RouterError::ReadyState(ReadyStateError::new(ready, ReadyState::Open))
        }
        // ! open reaches it only with no connection held, which no client keeps: a disconnection
        ReadyState::Open => RouterError::Disconnected(
            "the transport client lost its connection, not open".to_owned(),
        ),
        ReadyState::Closing | ReadyState::Closed | ReadyState::Reconnecting => {
            RouterError::Disconnected(format!(
                "the transport client is {}, not open",
                ready.said()
            ))
        }
    }
}

/// A refusal a transport server judged of its own (spec 15.1).
///
/// A request it refused as it arrived, or whose body it refused as it came, marked in
/// `bead-refusal`; over a broker, an OPEN refused (spec 15.18). It carries nothing else of the
/// request, and names no connection, since a refusal is a request's.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct TransportServerRefusal {
    /// The client's address, as its transport reads it: over a broker, the id its OPEN claims; none
    /// when its transport gives none.
    pub address: Option<String>,
    /// The request's authority as it came, its port included; none when it names none, and over a
    /// broker.
    pub authority: Option<String>,
    /// The request's `Origin` as it came; none when it sends none, and over a broker.
    pub origin: Option<String>,
    /// The client's port; none when its transport gives none, as over a broker.
    pub port: Option<u16>,
    /// The mark it was refused with: `busy`, `malformed`, `layout-refused`…
    pub reason: String,
    /// The status it was refused with.
    pub status: u16,
}

impl TransportServerRefusal {
    /// A refusal of `status` and `reason`, nothing else of it told.
    #[must_use]
    pub fn new<R: Into<String>>(status: u16, reason: R) -> Self {
        Self {
            address: None,
            authority: None,
            origin: None,
            port: None,
            reason: reason.into(),
            status,
        }
    }
}

/// A connection a transport server holds, as it tells it: its handle, the address and the port its
/// client gave, when it last delivered an envelope, and its transport's type.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct TransportServerClient {
    /// The handle its transport drew.
    pub connection_handle: ConnectionHandle,
    /// The client's address, as its transport read it: over a broker, its participant's id.
    pub address: String,
    /// The client's port; none when its transport gives none, as over a broker.
    pub port: Option<u16>,
    /// When it last delivered an envelope, as its server's clock read it; none before its first.
    pub last_activity: Option<SystemTime>,
    /// Its transport's type: [`crate::TRANSPORT_MEMORY`] or [`crate::TRANSPORT_BROKER`].
    pub transport_type: &'static str,
}

/// Where a transport server listens, over WebSocket as over HTTP.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct TransportServerStartOptions {
    /// The address it listens on (spec 15.12): `localhost` when none, both loopbacks, `127.0.0.1`
    /// and `::1` on one port, a keyword never resolved, so no other process answers a client that
    /// reaches it by `localhost` on the other family; a port another socket holds on either fails
    /// the start, and a port drawn is drawn again, eight times at most. Where the IPv6 loopback is
    /// absent it listens on `127.0.0.1` alone, and reports it. Or an IP address written bare, which
    /// it listens on alone: `0.0.0.0` or `::` for every interface, which a container, or any server
    /// another machine reaches, needs, its hosts named beside. RFC 3986's `IPv4address` or
    /// `IPv6address`, with no brackets, no zone, and not IPv4-mapped; another name or any other form
    /// is a [`ProgrammerError`] as it starts, which ends Closed.
    pub address: Option<String>,
    /// The port it listens on: 80 when none; 0 lets the system pick one, as `find_open_port` does.
    pub port: Option<u16>,
    /// Whether it takes any free port instead, which its start then gives: false when none.
    pub find_open_port: Option<bool>,
    /// What gives up on the start, ending Closed.
    pub signal: Option<CancellationToken>,
}

/// Where a transport server listens, as its start gives it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct TransportServerAddress {
    /// What it bound: the address it was given, `localhost` when both loopbacks took it, and
    /// `127.0.0.1` where the IPv6 loopback is absent; [`crate::MEMORY_ADDRESS`] in memory, a
    /// participant's id over a broker.
    pub address: String,
    /// The port it listens on: 0 where it serves none, in memory and over a broker.
    pub port: u16,
}

impl TransportServerAddress {
    /// Where a server listens: at `address`, on `port`.
    #[must_use]
    pub fn new<A: Into<String>>(address: A, port: u16) -> Self {
        Self {
            address: address.into(),
            port,
        }
    }
}

/// What hears a transport server's events.
pub trait ServerListener: Send + Sync {
    /// A connection drawn, under its handle.
    fn on_connection(&self, _connection_handle: &ConnectionHandle) {}

    /// A message from a connection, and what came beside it.
    fn on_message(&self, _message: TransportMessage, _connection_handle: &ConnectionHandle) {}

    /// A connection closed: `was_clean` when by its own word.
    fn on_close(&self, _was_clean: bool, _connection_handle: &ConnectionHandle) {}

    /// A listen held on a connection, `is_held`, and its end.
    fn on_listen(&self, _is_held: bool, _connection_handle: &ConnectionHandle) {}

    /// A refusal the transport judged of its own (spec 15.1), which names no connection.
    fn on_refusal(&self, _refusal: &TransportServerRefusal) {}

    /// What went wrong on a connection, or what a listener threw; none for the transport's own.
    fn on_error(&self, _error: &RouterError, _connection_handle: Option<&ConnectionHandle>) {}
}

/// A transport server, as a router reaches it.
pub trait ServerTransport: Send + Sync + fmt::Debug {
    /// Hands an envelope's bytes over for `connection_handle`, with the credential it carries.
    ///
    /// # Errors
    ///
    /// What refuses it before it is handed over: a connection not open, say.
    fn send(
        &self,
        message: TransportMessage,
        connection_handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError>;

    /// Closes a connection; settles with whether it held it.
    fn close(&self, connection_handle: &ConnectionHandle) -> BoxFuture<bool>;

    /// Hears its events from now on.
    fn listen(&self, listener: Arc<dyn ServerListener>);

    /// Hears its events no more.
    fn unlisten(&self, listener: &Arc<dyn ServerListener>);

    /// Pauses `connection_handle`, its router behind on it (spec 15.12, decision 0046): it hands
    /// nothing more of that connection, and holds what it already received, whole or still
    /// arriving, in order, until it is resumed; while it holds anything, what comes next waits
    /// behind it, paused or not, so nothing overtakes what is held. A transport whose peer is its
    /// application's own code holds without bound, and says so.
    ///
    /// Idempotent, it never blocks and tells no listener within it. Its router calls it under the
    /// lock of its counts, from a reader's thread or its own turn, so it takes no lock that this
    /// transport holds while it tells a listener.
    fn pause(&self, connection_handle: &ConnectionHandle);

    /// Resumes `connection_handle`: what it holds it hands on, in order, from a later step of its
    /// own, never within this call, asking before each hand whether it was paused again. As
    /// [`ServerTransport::pause`], idempotent, never blocking, telling no listener within it, and
    /// taking no lock this transport holds while it tells one.
    fn resume(&self, connection_handle: &ConnectionHandle);

    /// The clock it runs on, which the layers above it run on too: the same on every call. Bead's
    /// transports give the one they were given, or their platform's.
    fn clock(&self) -> SharedClock;

    /// Whether a connection carries both ways.
    fn is_two_way(&self, _connection_handle: &ConnectionHandle) -> bool {
        true
    }

    /// Whether a connection stays off the machine's clear: under TLS, on the loopback, in memory.
    fn is_secure(&self, _connection_handle: &ConnectionHandle) -> bool {
        false
    }

    /// Whether a connection carries a credential beside an envelope the router sends.
    fn carries_credential(&self, _connection_handle: &ConnectionHandle) -> bool {
        false
    }

    /// Whether it names the procedures a connection of its takes (spec 9.11): false for one given
    /// no list, whose connections take every procedure. Its router asks it once, as it is built,
    /// and then asks [`ServerTransport::takes_procedure`] of each request that names no destination,
    /// or never.
    fn names_procedures(&self) -> bool {
        false
    }

    /// Whether a connection takes the procedure at `address` (spec 9.11): a request to one it does
    /// not take is answered as one to no resolver, `SERVICE_UNKNOWN` or `PROCEDURE_UNKNOWN`.
    fn takes_procedure(
        &self,
        _connection_handle: &ConnectionHandle,
        _address: ProcedureAddress,
    ) -> bool {
        true
    }

    /// Stops it, closing every connection; settles at once when it never started or stopped
    /// already, and shares a stop under way. Each server starts itself, by a `start` of its own,
    /// which gives the [`TransportServerAddress`] it listens at. A stop that comes as it starts
    /// ends that start, lets go of what it bound, then settles; the start fails, `the transport
    /// server stopped as it started`.
    ///
    /// # Errors
    ///
    /// What the transport's own stop fails with.
    fn stop(&self) -> BoxFuture<Result<(), RouterError>>;

    /// Stops it, then ends it for good: a start after it is its application's misuse, and a later
    /// dispose settles with the first. A [`Server`](crate::Server) calls it as it is disposed, and
    /// not [`ServerTransport::stop`], so a transport's own dispose stops it first.
    ///
    /// A transport that gives none is stopped, and may start again. So is the one a wrapper holds
    /// when that wrapper forwards `stop` alone: one that stands for its transport whole forwards
    /// `dispose` too. A transport that awaits its server's dispose from its own waits on itself:
    /// give that server a transport that gives no dispose of its own.
    ///
    /// # Errors
    ///
    /// What its stop fails with.
    fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        self.stop()
    }

    /// What it holds, counted.
    fn gauges(&self) -> Option<Gauges> {
        None
    }

    /// The type every handle it draws begins with (spec 15.1), which tells its connections from
    /// another type's: `MEMORY`, `BROKER`; none for one whose handles are of several types, a join's,
    /// which no join takes.
    fn transport_type(&self) -> Option<&str> {
        None
    }
}

/// What hears a transport client's events.
pub trait ClientListener: Send + Sync {
    /// A message from its server.
    fn on_message(&self, _message: TransportMessage) {}

    /// Its connection closed: `was_clean` when by its own word, `is_quick` when its close was told
    /// so, without a wait.
    fn on_close(&self, _was_clean: bool, _is_quick: bool) {}

    /// A reconnection began.
    fn on_reconnect(&self) {}

    /// What went wrong, or what a listener threw.
    fn on_error(&self, _error: &RouterError) {}
}

/// A transport client, as a router reaches it.
pub trait RouterClientTransport: Send + Sync + fmt::Debug {
    /// Hands an envelope's bytes over, with the credential it carries beside it.
    ///
    /// # Errors
    ///
    /// What refuses it before it is handed over: before its open, uninitialized or connecting, a
    /// [`RouterError::ReadyState`]; once its state is a close's, closing, closed or reconnecting, a
    /// [`RouterError::Disconnected`] (debugging 9.7); a text message where its connection carries
    /// bytes alone, say.
    fn send(&self, message: TransportMessage) -> Result<Sent, RouterError>;

    /// Hears its events from now on.
    fn listen(&self, listener: Arc<dyn ClientListener>);

    /// Hears its events no more.
    fn unlisten(&self, listener: &Arc<dyn ClientListener>);

    /// Pauses it whole, its router behind (spec 15.12, decision 0046): it hands nothing more, and
    /// holds what it already received, whole or still arriving, in order, until it is resumed;
    /// while it holds anything, what comes next waits behind it, paused or not. What it holds of a
    /// connection is dropped with that connection; a pause outlasts it, until a resume. A transport
    /// whose peer is its application's own code holds without bound, and says so.
    ///
    /// Idempotent, it never blocks and tells no listener within it. Its router calls it under the
    /// lock of its counts, from a reader's thread or its own turn, so it takes no lock that this
    /// transport holds while it tells a listener.
    fn pause(&self);

    /// Closes its connection as `options` say, telling its close: cleanly by default. Its router
    /// calls it with the defaults, of its own accord, its server refused past the resolvers that
    /// outlive its calls (spec 9.2, step 3), in its own turn and dropping the future: the close
    /// starts as it is called, the future only waiting for its end. One that closes none stays
    /// connected, as this default.
    ///
    /// # Errors
    ///
    /// A [`TransportError::ReadyState`] when it is not open, refused as it is called, nothing
    /// changed.
    fn disconnect(
        &self,
        _options: &TransportClientDisconnectOptions,
    ) -> Result<BoxFuture<()>, TransportError> {
        Ok(Box::pin(async {}))
    }

    /// Resumes it: what it holds it hands on, in order, from a later step of its own, never within
    /// this call, asking before each hand whether it was paused again. As
    /// [`RouterClientTransport::pause`], idempotent, never blocking, telling no listener within it, and
    /// taking no lock this transport holds while it tells one.
    fn resume(&self);

    /// The clock it runs on, which the layers above it run on too: the same on every call. Bead's
    /// transports give the one they were given, or their platform's.
    fn clock(&self) -> SharedClock;

    /// Whether it stays off the machine's clear.
    fn is_secure(&self) -> bool {
        false
    }

    /// Whether it carries `credential` beside an envelope.
    fn carries(&self, _credential: &str) -> bool {
        false
    }

    /// Whether it is open.
    fn is_open(&self) -> bool {
        self.ready_state() == ReadyState::Open
    }

    /// Where it stands.
    fn ready_state(&self) -> ReadyState;
}

/// A client's transport, whatever it runs over: what its router takes, a reconnection with the
/// options of its last connect, and a dispose that closes it.
///
/// Its connect is its own, with its own options, so a [`Client`](crate::Client) leaves it to its
/// transport. Its dispose is final (spec 15.15): it cancels a reconnection under way, as that
/// reconnection's signal does, closes an open connection cleanly, as
/// [`RouterClientTransport::disconnect`] does, and lets go of what it holds, a connect under way
/// failing; a connect or a reconnect after it is refused with a [`TransportError::Refused`], and a
/// later dispose settles with the first.
pub trait ClientTransport: RouterClientTransport + 'static {
    /// Where it connects, and how: its own options, which a [`Client`](crate::Client) over it takes.
    type ConnectOptions
    where
        Self: Sized;

    /// Connects, started as it is called, its future only waiting for its outcome.
    ///
    /// Its dispose ends a connect under way, one whose future was not polled yet among them: a
    /// future made by [`Connect::new`] waits on that dispose beside what it opens.
    fn connect(&self, options: &Self::ConnectOptions) -> Connect
    where
        Self: Sized;

    /// Connects anew with the options of its last connect, as the transport's own reconnection
    /// says, started as it is called, its future only waiting for its end.
    ///
    /// # Errors
    ///
    /// A [`TransportError`] for what refuses it before anything moves: its dispose first, as a
    /// [`TransportError::Refused`]; then what the transport's own reconnection refuses.
    fn reconnect(
        &self,
        options: &TransportClientReconnectOptions,
    ) -> Result<BoxFuture<Result<(), TransportError>>, TransportError>;

    /// Ends it for good: cancels a reconnection under way, closes an open connection cleanly,
    /// telling its close, then lets go of what it holds, a connect under way failing as disposed.
    /// It starts as it is called, the future only waiting for its end; a later dispose, during it
    /// or after it, settles with it. Its client is closed once it settles, whatever its state
    /// before it, one never connected among them. A disconnect it finds still waiting on its server
    /// it cuts short, telling that close once, as the disconnect asked, before it settles. A
    /// WebSocket or HTTP dispose whose runtime lets its close go settles with the state as it was.
    ///
    /// # Errors
    ///
    /// What its close failed with.
    fn dispose(&self) -> BoxFuture<Result<(), RouterError>>;
}

/// How a transport client's connection closes.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct TransportClientDisconnectOptions {
    /// Whether by its own word: `true` when none.
    pub is_clean: Option<bool>,
    /// Whether without a wait: `false` when none.
    pub is_quick: Option<bool>,
}

/// What gives the delay before an attempt of a reconnection, from the delay before it, none before
/// the first, and the attempt's number, from 1.
pub type TransportClientReconnectDelayResolver =
    Arc<dyn Fn(Option<Duration>, u32) -> Duration + Send + Sync>;

/// The delay between two attempts of a reconnection: one for all, or one its resolver gives each
/// attempt.
#[derive(Clone)]
#[non_exhaustive]
pub enum TransportClientReconnectDelay {
    /// The same delay each time.
    Fixed(Duration),
    /// A delay its resolver gives each attempt.
    Resolver(TransportClientReconnectDelayResolver),
}

impl fmt::Debug for TransportClientReconnectDelay {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Fixed(delay) => formatter.debug_tuple("Fixed").field(delay).finish(),
            Self::Resolver(_) => formatter.write_str("Resolver"),
        }
    }
}

/// How long a connect waits for its server when it names no timeout.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

// the delay between two attempts when none is given
const RECONNECT_DELAY: Duration = Duration::from_secs(1);

// the attempts a transport client's reconnection makes when none is given
const RECONNECT_ATTEMPTS: u32 = 5;

/// How a transport client reconnects when its options say nothing: 5 attempts at most, 1 s apart;
/// a broker participant's link goes without end.
pub const RECONNECT_DEFAULTS: TransportClientReconnectOptions = TransportClientReconnectOptions {
    delay: Some(TransportClientReconnectDelay::Fixed(RECONNECT_DELAY)),
    maximum_attempts: Some(RECONNECT_ATTEMPTS),
    signal: None,
    tap: None,
};

/// How a transport client reconnects, or a broker participant's link.
#[derive(Clone, Default)]
#[non_exhaustive]
pub struct TransportClientReconnectOptions {
    /// The delay between two attempts: the one [`RECONNECT_DEFAULTS`] states when none. A fixed one
    /// out of bounds is refused where it is given (spec 1.4); a resolver's answer is held at each
    /// attempt. One of 0 arms no timer, its next attempt in a later turn of its tokio runtime.
    pub delay: Option<TransportClientReconnectDelay>,
    /// The attempts it makes at most: its owner's default when none, the ones
    /// [`RECONNECT_DEFAULTS`] states for a transport client's reconnection, without end for a broker
    /// participant's.
    pub maximum_attempts: Option<u32>,
    /// What cancels it, read before each attempt and during each wait: a transport client's attempt
    /// under way is handed it, a broker participant's is not cut short.
    pub signal: Option<CancellationToken>,
    /// Hears each delay as it is armed, and the attempt it follows: 0 for a broker participant's
    /// wait behind a link lost too soon.
    pub tap: Option<Arc<dyn Fn(Duration, u32) + Send + Sync>>,
}

impl fmt::Debug for TransportClientReconnectOptions {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("TransportClientReconnectOptions")
            .field("delay", &self.delay)
            .field("maximum_attempts", &self.maximum_attempts)
            .finish_non_exhaustive()
    }
}

/// Whether `value` is a field's value, and so a credential a transport carries (RFC 9110 §5.5):
/// visible ASCII, spaces and tabs alone, none first or last.
#[must_use]
pub(crate) fn is_field_value(value: &str) -> bool {
    let bytes = value.as_bytes();
    let is_visible = |byte: &u8| (b'!'..=b'~').contains(byte);

    match (bytes.first(), bytes.last()) {
        (None, _) | (_, None) => true,
        (Some(first), Some(last)) => {
            is_visible(first)
                && is_visible(last)
                && bytes
                    .iter()
                    .all(|byte| *byte == b'\t' || (b' '..=b'~').contains(byte))
        }
    }
}

/// What a listener's registration gives: the id its part's `off` takes it off again by, as the
/// other sides' `off` and `-=` take a listener off. Dropped, the listener stays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ListenerId(u64);

// each registration's own id, never given twice in a process
static LISTENER_IDS: AtomicU64 = AtomicU64::new(1);

/// The listeners of one event, each under the id its registration gave, called in the order they
/// came.
pub(crate) struct Listened<T> {
    listeners: Mutex<Vec<(ListenerId, T)>>,
}

impl<T> Default for Listened<T> {
    fn default() -> Self {
        Self {
            listeners: Mutex::new(Vec::new()),
        }
    }
}

impl<T> fmt::Debug for Listened<T> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Listened").finish_non_exhaustive()
    }
}

impl<T: Clone> Listened<T> {
    /// Whether nobody listens, without copying the listener list.
    pub(crate) fn is_empty(&self) -> bool {
        locked(&self.listeners).is_empty()
    }

    /// Hears from now on, under the id it gives.
    pub(crate) fn add(&self, listener: T) -> ListenerId {
        let id = ListenerId(LISTENER_IDS.fetch_add(1, Ordering::Relaxed));

        locked(&self.listeners).push((id, listener));

        id
    }

    /// Takes off the listener `id` names, if it listens here.
    pub(crate) fn off(&self, id: ListenerId) {
        locked(&self.listeners).retain(|(held, _)| *held != id);
    }

    /// Each listener, in the order they came: a copy, so one added or taken off meanwhile changes
    /// the next telling, not this one.
    pub(crate) fn all(&self) -> Vec<T> {
        locked(&self.listeners)
            .iter()
            .map(|(_, listener)| listener.clone())
            .collect()
    }
}

/// The listeners of one end, each called within a guard (spec 15.1).
pub(crate) type Listeners<L> = Listened<Arc<L>>;

impl<L: ?Sized> Listened<Arc<L>> {
    /// Takes `listener` off, as the one given: a transport's `unlisten`.
    pub(crate) fn remove(&self, listener: &Arc<L>) {
        locked(&self.listeners).retain(|(_, held)| !Arc::ptr_eq(held, listener));
    }

    /// Calls each listener within a guard: what one panics is given to `on_error`, and the
    /// listeners after it are called all the same.
    pub(crate) fn each<C: Fn(&L), E: Fn(RouterError)>(&self, (call, on_error): (C, E)) {
        for listener in self.all() {
            if let Err(panicked) = catch_unwind(AssertUnwindSafe(|| call(&listener))) {
                on_error(panic_error(&*panicked));
            }
        }
    }
}

/// Tells each of a transport server's `listeners` within a guard (spec 15.1): what one panics is
/// reported to every listener's `on_error`, with the connection it was told of, none for an event
/// that names none, a refusal's, and the listeners after it are told all the same.
pub(crate) fn tell_server<C: Fn(&dyn ServerListener)>(
    listeners: &Listeners<dyn ServerListener>,
    (call, connection_handle): (C, Option<&ConnectionHandle>),
) {
    let heard = listeners.all();

    listeners.each((
        |listener: &(dyn ServerListener + 'static)| call(listener),
        |error: RouterError| {
            for listener in &heard {
                // ! a listener of errors that panics would loop: its panic is dropped (spec 15.1)
                catch_unwind(AssertUnwindSafe(|| {
                    listener.on_error(&error, connection_handle);
                }))
                .ok();
            }
        },
    ));
}

/// Tells each of a transport client's `listeners` within a guard, as [`tell_server`] tells a
/// server's: what one panics is reported to every listener's `on_error`.
pub(crate) fn tell_client<C: Fn(&dyn ClientListener)>(
    listeners: &Listeners<dyn ClientListener>,
    call: C,
) {
    let heard = listeners.all();

    listeners.each((
        |listener: &(dyn ClientListener + 'static)| call(listener),
        |error: RouterError| {
            for listener in &heard {
                report_to((&**listener, &error));
            }
        },
    ));
}

/// Reports `error` to each of a transport client's `listeners`.
pub(crate) fn report_client(listeners: &Listeners<dyn ClientListener>, error: &RouterError) {
    for listener in listeners.all() {
        report_to((&*listener, error));
    }
}

fn report_to((listener, error): (&dyn ClientListener, &RouterError)) {
    // ! a listener of errors that panics would loop: its panic is dropped (spec 15.1)
    catch_unwind(AssertUnwindSafe(|| listener.on_error(error))).ok();
}

/// What the application's code panicked with, as an error a side reports: what panicked, and its
/// message.
#[derive(Debug, Clone)]
pub(crate) struct Panicked {
    what: &'static str,
    message: String,
}

impl Panicked {
    pub(crate) fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for Panicked {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{} panicked: {}", self.what, self.message)
    }
}

impl std::error::Error for Panicked {}

impl From<Panicked> for RouterError {
    fn from(panicked: Panicked) -> Self {
        Self::Other(Arc::new(panicked))
    }
}

/// The error a listener's panic stands for, as its throw is reported.
pub(crate) fn panic_error(panicked: &(dyn core::any::Any + Send)) -> RouterError {
    RouterError::Other(Arc::new(panicked_of(("a listener", panicked))))
}

/// Calls `call`, the application's code a side runs within its turn, within a guard: what it panics
/// is its throw, the error it stands for (decision 0044), named by `what`, `a transport` say.
pub(crate) fn caught<T, C: FnOnce() -> T>((what, call): (&'static str, C)) -> Result<T, Panicked> {
    catch_unwind(AssertUnwindSafe(call)).map_err(|panicked| told_of((what, panicked)))
}

/// What a future of the application's gives, or what it panicked with as it was polled: its
/// throw, named by `what`. Polled no more once it gave either.
pub(crate) struct Caught<F> {
    future: Pin<Box<F>>,
    what: &'static str,
}

impl<F> fmt::Debug for Caught<F> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Caught")
            .field("what", &self.what)
            .finish_non_exhaustive()
    }
}

impl<F: Future> Future for Caught<F> {
    type Output = Result<F::Output, Panicked>;

    fn poll(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Self::Output> {
        let what = self.what;

        match catch_unwind(AssertUnwindSafe(|| self.future.as_mut().poll(context))) {
            Ok(Poll::Ready(output)) => Poll::Ready(Ok(output)),
            Ok(Poll::Pending) => Poll::Pending,
            Err(panicked) => Poll::Ready(Err(told_of((what, panicked)))),
        }
    }
}

/// `future`, its panic its throw, named by `what`.
pub(crate) fn caught_future<F: Future>((what, future): (&'static str, F)) -> Caught<F> {
    Caught {
        future: Box::pin(future),
        what,
    }
}

/// What a transport gives to `call`, its stop or its dispose, made at once: a panic, within the
/// call or as what it gives is polled, is its failure.
pub(crate) fn asked(
    call: impl FnOnce() -> BoxFuture<Result<(), RouterError>>,
) -> BoxFuture<Result<(), RouterError>> {
    let ending = caught(("a transport", call));

    Box::pin(async move { caught_future(("a transport", ending?)).await? })
}

// what `what` panicked with, its payload dropped within a guard
fn told_of((what, panicked): (&'static str, Box<dyn core::any::Any + Send>)) -> Panicked {
    let told = panicked_of((what, &*panicked));

    // ! a payload's drop may panic, and what that gives may panic as it is dropped in turn
    if let Err(again) = catch_unwind(AssertUnwindSafe(move || drop(panicked))) {
        #[expect(
            clippy::mem_forget,
            reason = "a payload whose drop panics is never dropped: the panic would end the task that tells the first"
        )]
        core::mem::forget(again);
    }

    told
}

/// What `what` panicked with, as an error.
pub(crate) fn panicked_of(
    (what, panicked): (&'static str, &(dyn core::any::Any + Send)),
) -> Panicked {
    let message = panicked
        .downcast_ref::<&str>()
        .map(|message| (*message).to_owned())
        .or_else(|| panicked.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "a panic of no message".to_owned());

    Panicked { what, message }
}

// ── A connect, and a reconnection's attempts ─────────────────────────────────────────────────

/// What a reconnection that its signal cancelled says.
pub(crate) const RECONNECTION_CANCELLED: &str = "the reconnection was cancelled";

/// What a link lasts not to be lost too soon, and the least waited behind one that was.
pub(crate) const SOONEST: Duration = Duration::from_secs(1);

/// What a connect that its signal gave up on says.
pub(crate) const CONNECT_CANCELLED: &str = "the connect was cancelled";

/// What a connect that its client's dispose gave up on says.
pub(crate) const CONNECT_DISPOSED: &str = "the transport client was disposed as it connected";

/// A connect's outcome, to wait for: it started when it was made.
#[must_use = "the connect started already; its future only waits for its outcome"]
pub struct Connect {
    outcome: ConnectOutcome,
}

enum ConnectOutcome {
    // under way, told by its transport's own task
    Told(oneshot::Receiver<Result<(), TransportError>>),
    // under way, over a transport an application writes
    Settling(BoxFuture<Result<(), TransportError>>),
    // refused as it was made; none once polled
    Refused(Option<TransportError>),
}

impl fmt::Debug for Connect {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Connect").finish_non_exhaustive()
    }
}

impl Connect {
    /// A connect of a transport an application writes, whose outcome `settling` gives. A
    /// [`Client`](crate::Client) runs it on a task of its own from its connect's call; awaited
    /// without a client, it runs as it is polled.
    pub fn new(settling: BoxFuture<Result<(), TransportError>>) -> Self {
        Self {
            outcome: ConnectOutcome::Settling(settling),
        }
    }

    /// This connect, run on `runtime` where it is an application's own future, so it starts as it is
    /// made and dropping it cancels nothing. Bead's transports drive theirs already.
    pub(crate) fn driven(self, runtime: &Handle) -> Self {
        let ConnectOutcome::Settling(settling) = self.outcome else {
            return self;
        };
        let (done, settled) = oneshot::channel();

        drop(platform::spawn(runtime, async move {
            // ! the application's: what it panics is its connect's failure
            let outcome = caught_future(("a transport", settling))
                .await
                .unwrap_or_else(|panicked| {
                    Err(TransportError::Connect(ConnectError::caused(
                        "the transport's connect panicked",
                        Arc::new(panicked),
                    )))
                });

            done.send(outcome).ok();
        }));

        Self::started(Ok(settled))
    }

    /// One refused as it was made.
    pub(crate) const fn refused(refusal: TransportError) -> Self {
        Self {
            outcome: ConnectOutcome::Refused(Some(refusal)),
        }
    }

    /// A connect under way, whose outcome `started` gives, or one refused as it was made.
    pub(crate) fn started(
        started: Result<oneshot::Receiver<Result<(), TransportError>>, TransportError>,
    ) -> Self {
        match started {
            Ok(outcome) => Self {
                outcome: ConnectOutcome::Told(outcome),
            },
            Err(refusal) => Self::refused(refusal),
        }
    }
}

impl Future for Connect {
    type Output = Result<(), TransportError>;

    fn poll(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Self::Output> {
        match &mut self.outcome {
            ConnectOutcome::Told(outcome) => Pin::new(outcome).poll(context).map(|outcome| {
                outcome.unwrap_or_else(|_dropped| {
                    Err(TransportError::Connect(ConnectError::new(CONNECT_DISPOSED)))
                })
            }),
            ConnectOutcome::Settling(settling) => settling.as_mut().poll(context),
            ConnectOutcome::Refused(refusal) => {
                Poll::Ready(Err(refusal.take().unwrap_or_else(|| {
                    TransportError::Connect(ConnectError::new(
                        "the connect was polled after it settled",
                    ))
                })))
            }
        }
    }
}

/// Holds the delay `options` gives, where it is given: a fixed one out of bounds is refused (spec
/// 1.4); a resolver's answer is held at each attempt.
///
/// # Errors
///
/// A [`ProgrammerError`] whose reason is a duration's refusal.
pub(crate) fn hold_reconnection(
    options: &TransportClientReconnectOptions,
) -> Result<(), ProgrammerError> {
    match &options.delay {
        Some(TransportClientReconnectDelay::Fixed(delay)) => {
            hold_delay("a delay", *delay).map(drop)
        }
        Some(TransportClientReconnectDelay::Resolver(_)) | None => Ok(()),
    }
}

/// Holds what a reconnection's `options` give before anything moves: its delay, as
/// [`hold_reconnection`] does, then its signal, cancelled already.
///
/// # Errors
///
/// What refuses it, the first that does.
pub(crate) fn admit_attempts(
    options: &TransportClientReconnectOptions,
) -> Result<(), TransportError> {
    hold_reconnection(options)?;

    if options
        .signal
        .as_ref()
        .is_some_and(CancellationToken::is_cancelled)
    {
        return Err(TransportError::cancelled(RECONNECTION_CANCELLED));
    }

    Ok(())
}

/// Whether `first` settles before `second`.
pub(crate) async fn first_of<A: Future, B: Future>((first, second): (A, B)) -> bool {
    let mut first = core::pin::pin!(first);
    let mut second = core::pin::pin!(second);

    core::future::poll_fn(|context| {
        if first.as_mut().poll(context).is_ready() {
            return Poll::Ready(true);
        }

        if second.as_mut().poll(context).is_ready() {
            return Poll::Ready(false);
        }

        Poll::Pending
    })
    .await
}

/// A signal cancelled once `first` or `second` is: a child of `first`, and what watches `second`,
/// for its caller to cover. The watch ends once either is cancelled, or once the joined signal is,
/// which its holder cancels as it is done with it.
pub(crate) fn joined(
    first: &CancellationToken,
    second: Option<CancellationToken>,
) -> (
    CancellationToken,
    Option<impl Future<Output = ()> + Send + 'static>,
) {
    let joined = first.child_token();
    let watching = second.map(|second| {
        let joining = joined.clone();

        async move {
            if first_of((second.cancelled(), joining.cancelled())).await {
                joining.cancel();
            }
        }
    });

    (joined, watching)
}

/// What an attempt of a reconnection opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Opened {
    Kept,
    /// Lost at once: no attempt that failed, and none that ends the reconnection.
    Lost,
}

/// A reconnection's attempts, on `clock`, as `options` says: the first at once, each next one after
/// its delay, at a delay of 0 in a later turn of its runtime, never within the one its last failed
/// in, each made by `attempt`, given the reconnection's signal, which is read before each. It
/// ends once one opened; with a [`TransportError::Reconnect`] once its attempts ran out; at once for
/// a misuse an attempt met, which the next would meet again, or a delay or a tap that panicked; and
/// cancelled once its signal is.
///
/// # Errors
///
/// As above.
pub(crate) async fn attempting<A, F>(
    reconnection: (&SharedClock, &TransportClientReconnectOptions),
    mut attempt: A,
) -> Result<(), TransportError>
where
    A: FnMut(Option<CancellationToken>) -> F,
    F: Future<Output = Result<(), TransportError>>,
{
    attempting_after((reconnection, false), |signal| {
        let opening = attempt(signal);

        async move { opening.await.map(|()| Opened::Kept) }
    })
    .await
}

/// As [`attempting`], for an attempt that may tell what it opened lost, and saying whether what it
/// connects anew was lost too soon. Neither is an attempt that failed: their count and their delays
/// begin anew, the delay's resolver is not asked for it, and the wait behind it is the fixed delay, a
/// second at the least, told to the tap as attempt 0.
///
/// # Errors
///
/// As [`attempting`].
pub(crate) async fn attempting_after<A, F>(
    ((clock, options), mut is_lost): ((&SharedClock, &TransportClientReconnectOptions), bool),
    mut attempt: A,
) -> Result<(), TransportError>
where
    A: FnMut(Option<CancellationToken>) -> F,
    F: Future<Output = Result<Opened, TransportError>>,
{
    let maximum_attempts = options.maximum_attempts.unwrap_or(RECONNECT_ATTEMPTS);
    let signal = &options.signal;
    let is_cancelled = || signal.as_ref().is_some_and(CancellationToken::is_cancelled);
    let mut previous = None;
    let mut number = 0_u32;

    loop {
        // * read before each attempt, the first included: an attempt under way is not cut short
        if is_cancelled() {
            return Err(TransportError::cancelled(RECONNECTION_CANCELLED));
        }

        let opened = if is_lost {
            Ok(Opened::Lost)
        } else {
            attempt(signal.clone()).await
        };

        if matches!(opened, Ok(Opened::Kept)) {
            return Ok(());
        }

        if is_cancelled() {
            return Err(TransportError::cancelled(RECONNECTION_CANCELLED));
        }

        is_lost = false;

        let next = if let Err(reason) = opened {
            number = number.saturating_add(1);

            // a misuse an attempt met, the next would meet again
            if matches!(reason, TransportError::Refused(_)) {
                return Err(reason);
            }

            if number >= maximum_attempts {
                return Err(TransportError::Reconnect(ReconnectError::new(
                    maximum_attempts,
                    Some(Arc::new(reason)),
                )));
            }

            delay_after((previous, number), options)?
        } else {
            number = 0;
            delay_again(options)?
        };

        waited((clock, options), (next, number)).await?;
        // * a resolver hears no previous delay before the first attempt that failed
        previous = (number > 0).then_some(next);
    }
}

// ! the delay behind what was lost too soon, a second at the least: at a delay of 0, a broker that
// ends each link would be linked again without a pause
fn delay_again(options: &TransportClientReconnectOptions) -> Result<Duration, TransportError> {
    let again = match &options.delay {
        None => RECONNECT_DELAY,
        Some(TransportClientReconnectDelay::Fixed(delay)) => hold_delay("a delay", *delay)?,
        Some(TransportClientReconnectDelay::Resolver(_)) => SOONEST,
    };

    Ok(again.max(SOONEST))
}

// the delay after an attempt that failed, held before its tap hears it: 0 arms none, and never
// would wait for ever
fn delay_after(
    (previous, number): (Option<Duration>, u32),
    options: &TransportClientReconnectOptions,
) -> Result<Duration, TransportError> {
    let next = match &options.delay {
        None => RECONNECT_DELAY,
        Some(TransportClientReconnectDelay::Fixed(delay)) => *delay,
        Some(TransportClientReconnectDelay::Resolver(delay_of)) => {
            // * what it panicked with alone, as the other sides report what it throws
            caught(("a reconnection's delay", || delay_of(previous, number))).map_err(
                |panicked| TransportError::Refused(ProgrammerError::new(panicked.message())),
            )?
        }
    };

    Ok(hold_delay("a delay", next)?)
}

// a reconnection's wait after its attempt of `number`, its tap told; cancelled once its signal is
async fn waited(
    (clock, options): (&SharedClock, &TransportClientReconnectOptions),
    (next, number): (Duration, u32),
) -> Result<(), TransportError> {
    // armed before tap is told, so whoever moves the clock once told moves it past the wait; none
    // at 0, which takes a turn of its runtime once told instead
    let armed = (!next.is_zero())
        .then(|| {
            let (woken, wait) = oneshot::channel::<()>();
            let mut woken = Some(woken);
            let timer = clock.arm(
                Schedule::Once(next),
                Box::new(move || {
                    if let Some(woken) = woken.take() {
                        woken.send(()).ok();
                    }
                }),
            );

            timer.map(|timer| (timer, wait))
        })
        .transpose()?;

    if let Some(tap) = &options.tap
        && let Err(panicked) = caught(("a reconnection's tap", || tap(next, number)))
    {
        if let Some((timer, _wait)) = &armed {
            timer.cancel();
        }

        return Err(TransportError::Refused(ProgrammerError::new(
            panicked.message(),
        )));
    }

    // * at 0, a turn of its runtime between two attempts, never none: an attempt refused at once
    // would otherwise run the reconnection within one poll, broken by tokio's budget alone
    let Some((timer, wait)) = armed else {
        platform::yield_now().await;

        return Ok(());
    };
    let is_woken = match &options.signal {
        Some(signal) => !first_of((signal.cancelled(), wait)).await,
        None => wait.await.is_ok(),
    };

    if is_woken {
        return Ok(());
    }

    timer.cancel();

    Err(TransportError::cancelled(RECONNECTION_CANCELLED))
}

/// What a reconnection asks of its client.
pub(crate) struct ReconnectionCourse<E, C, A> {
    /// Closes its client's state once its attempts failed, before the reconnection settles.
    pub(crate) closed: E,
    /// Closes the connection an attempt opened as the reconnection was cancelled, given the signal
    /// of its attempts: refused where that connection is closing or gone already.
    pub(crate) closing: C,
    /// Makes an attempt, under the signal it is given.
    pub(crate) attempt: A,
}

/// The attempts of a client's reconnection, on `clock`, as [`attempting`] makes them. One that
/// opened as its signal was cancelled is closed, and the reconnection cancelled once that close
/// ended, at once where it is refused.
///
/// # Errors
///
/// As [`attempting`].
pub(crate) async fn reconnecting<C, A, F, E>(
    (clock, options): (&SharedClock, &TransportClientReconnectOptions),
    course: ReconnectionCourse<E, C, A>,
) -> Result<(), TransportError>
where
    E: Fn(),
    C: FnOnce(&CancellationToken) -> Result<BoxFuture<()>, TransportError>,
    A: FnMut(Option<CancellationToken>) -> F,
    F: Future<Output = Result<(), TransportError>>,
{
    // ! its state closed for its attempts' failure alone: once one opened, the state is its
    // connection's, never this reconnection's
    attempting((clock, options), course.attempt)
        .await
        .inspect_err(|_failed| (course.closed)())?;

    if let Some(signal) = options
        .signal
        .as_ref()
        .filter(|signal| signal.is_cancelled())
    {
        // ! what its own attempt opened alone, never what its client opened since
        if let Ok(ended) = (course.closing)(signal) {
            ended.await;
        }

        return Err(TransportError::cancelled(RECONNECTION_CANCELLED));
    }

    Ok(())
}
