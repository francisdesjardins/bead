//! Transports a test scripts, as the other sides' scripted ones are.
//!
//! What a router sends on one is recorded and read back as envelopes, what the test delivers
//! reaches the router as its transport's message, and a send is taken, refused as it is handed
//! over, or refused later, as the test says. Each keeps its router's pause (spec 15.12, decision
//! 0046): it records each call, and holds what the test delivers while paused, or while it holds
//! anything, handing it on once resumed, in order, from a task of its own its clock counts.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};

use bytes::Bytes;
use tokio::runtime::Handle;

use crate::envelope::constants::{EnvelopeKind, RouterSide};
use crate::envelope::{Envelope, ReadEnvelopeOptions, read_envelope, write_envelope};
use crate::failures::errors::TransportError;
use crate::failures::failure::ProcedureAddress;
use crate::router::types::{BoxFuture, ConnectionHandle, Gauges, RouterError, TransportMessage};
use crate::runtime::clock::SharedClock;
use crate::transport::{
    ClientListener, ClientTransport, Connect, RECONNECTION_CANCELLED, ReadyState,
    RouterClientTransport, Sent, ServerListener, ServerTransport, TransportClientDisconnectOptions,
    TransportClientReconnectOptions, TransportServerRefusal,
};

#[cfg(test)]
pub(crate) type ServerTransmitProbe =
    Arc<dyn Fn(&crate::router::server::ServerState, &ConnectionHandle) + Send + Sync>;

#[cfg(test)]
type DeclaredProbe = Arc<
    dyn Fn(&crate::service::identity::Procedure, Option<&crate::debug::metrics::ProcedureSeries>)
        + Send
        + Sync,
>;
#[cfg(test)]
type CalledProbe = Arc<dyn Fn(&crate::router::types::RouterRequest) + Send + Sync>;

#[cfg(test)]
#[derive(Clone)]
pub(crate) struct RequesterProbe {
    pub(crate) declared: DeclaredProbe,
    pub(crate) called: CalledProbe,
}

/// Four-byte draws a destination test supplies, followed by its fallback once exhausted.
#[derive(Debug)]
pub struct DestinationFills {
    fills: Mutex<VecDeque<[u8; 4]>>,
    fallback: [u8; 4],
}

impl DestinationFills {
    /// Draws `fills` in order, then `fallback` on each draw after them.
    #[must_use]
    pub fn new(fills: Vec<[u8; 4]>, fallback: [u8; 4]) -> Self {
        Self {
            fills: Mutex::new(fills.into()),
            fallback,
        }
    }

    /// The next four bytes, in the order the destination reader takes them.
    #[must_use]
    pub fn draw(&self) -> [u8; 4] {
        locked(&self.fills).pop_front().unwrap_or(self.fallback)
    }

    /// How many supplied draws remain.
    #[must_use]
    pub fn remaining(&self) -> usize {
        locked(&self.fills).len()
    }
}

#[cfg(test)]
#[derive(Debug)]
pub(crate) struct TokenFills {
    fills: Mutex<VecDeque<[u8; 16]>>,
    fallback: [u8; 16],
}

#[cfg(test)]
impl TokenFills {
    pub(crate) fn new(fills: Vec<[u8; 16]>, fallback: [u8; 16]) -> Self {
        Self {
            fills: Mutex::new(fills.into()),
            fallback,
        }
    }

    pub(crate) fn draw(&self) -> [u8; 16] {
        locked(&self.fills).pop_front().unwrap_or(self.fallback)
    }

    pub(crate) fn remaining(&self) -> usize {
        locked(&self.fills).len()
    }
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// a transport that breaks, on purpose, as it is asked `question`, as an application's might
fn assert_whole(broken: &Mutex<Option<&'static str>>, question: &str) {
    let is_broken = *locked(broken) == Some(question);

    assert!(!is_broken, "the transport broke");
}

// one connection's pause as its router set it, what it holds meanwhile, in order, and whether a
// task of its own hands that on now
#[derive(Debug, Default)]
struct Paced {
    is_paused: bool,
    is_handing: bool,
    held: VecDeque<TransportMessage>,
}

impl Paced {
    // whether what comes waits: paused, handing, or holding anything
    fn holds(&self) -> bool {
        self.is_paused || self.is_handing || !self.held.is_empty()
    }

    // resumed: whether a task of its own is to hand what it holds, marked handing if so
    fn resumed(&mut self) -> bool {
        self.is_paused = false;

        let is_to_hand = !self.is_handing && !self.held.is_empty();

        if is_to_hand {
            self.is_handing = true;
        }

        is_to_hand
    }

    // the next it holds to hand, or none, its hand then over: paused again, or nothing held
    fn next(&mut self) -> Option<TransportMessage> {
        let next = if self.is_paused {
            None
        } else {
            self.held.pop_front()
        };

        if next.is_none() {
            self.is_handing = false;
        }

        next
    }
}

// the runtime a scripted transport hands on from: the one it was built on, or the current one
fn runtime_of(built: Option<&Handle>) -> Option<Handle> {
    built
        .cloned()
        .or_else(|| crate::runtime::platform::runtime_of(None, "a scripted transport").ok())
}

/// How a scripted transport answers a send.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub enum Sending {
    /// Taken, and done.
    #[default]
    Taken,
    /// Refused as it is handed over, saying why.
    Thrown(String),
    /// Refused as it is handed over, with this error object.
    Error(RouterError),
    /// Taken, then refused, saying why.
    Rejected(String),
    /// Panicking as it is handed over, saying why: an application's transport that breaks.
    Panicked(String),
    /// Taken, then panicking as its sending is awaited, saying why.
    PanickedLater(String),
    /// Taken, then settled with `outcome` once `released` is cancelled.
    Waiting {
        /// What releases the send's settlement.
        released: tokio_util::sync::CancellationToken,
        /// What the send settles with once released.
        outcome: Result<(), RouterError>,
    },
}

#[expect(
    clippy::panic,
    reason = "a test's transport that breaks, on purpose, as an application's might"
)]
fn sent_of(sending: &Sending) -> Result<Sent, RouterError> {
    match sending {
        Sending::Taken => Ok(Sent::Done),
        Sending::Error(error) => Err(error.clone()),
        Sending::Thrown(message) => Err(RouterError::Other(Arc::new(std::io::Error::other(
            message.clone(),
        )))),
        Sending::Rejected(message) => {
            let error = RouterError::Other(Arc::new(std::io::Error::other(message.clone())));

            Ok(Sent::Later(Box::pin(async move { Err(error) })))
        }
        Sending::Panicked(message) => panic!("{message}"),
        Sending::PanickedLater(message) => {
            let message = message.clone();

            Ok(Sent::Later(Box::pin(async move { panic!("{message}") })))
        }
        Sending::Waiting { released, outcome } => {
            let released = released.clone();
            let outcome = outcome.clone();
            Ok(Sent::Later(Box::pin(async move {
                released.cancelled().await;
                outcome
            })))
        }
    }
}

/// The bytes of `envelope`, a failure's detail held to its default bound.
///
/// # Panics
///
/// For an envelope its writer refuses.
#[must_use]
#[expect(
    clippy::expect_used,
    reason = "a test's helper: an envelope a test writes is one"
)]
pub fn bytes_of(envelope: &Envelope) -> Bytes {
    write_envelope(envelope, 1_024).expect("an envelope a test writes")
}

/// The envelope `bytes` hold, as a router of `side` reads them.
///
/// # Panics
///
/// For bytes that are no envelope.
#[must_use]
#[expect(
    clippy::expect_used,
    reason = "a test's helper: what a router wrote is an envelope"
)]
pub fn envelope_of(bytes: &Bytes, side: RouterSide) -> Envelope {
    read_envelope(bytes, side, &ReadEnvelopeOptions::default())
        .expect("an envelope a router wrote")
        .expect("an envelope of a kind it reads")
}

/// A client's transport a test scripts: what its router sends, read as a server reads it, and what
/// the test delivers as its server.
pub struct ScriptedClient {
    me: Weak<Self>,
    clock: SharedClock,
    runtime: Option<Handle>,
    sent: Mutex<Vec<TransportMessage>>,
    listeners: Mutex<Vec<Arc<dyn ClientListener>>>,
    sending: Mutex<Sending>,
    carrying: AtomicBool,
    secure: AtomicBool,
    ready: Mutex<ReadyState>,
    paced: Mutex<Paced>,
    pauses: Mutex<Vec<bool>>,
    disconnects: AtomicUsize,
    disconnections: Mutex<Vec<TransportClientDisconnectOptions>>,
    reconnections: Mutex<Vec<TransportClientReconnectOptions>>,
    connects: Mutex<Vec<ScriptedConnectOptions>>,
    // the connects whose future ran
    opened: Arc<AtomicUsize>,
    holds_reconnections: AtomicBool,
    broken: Mutex<Option<&'static str>>,
    // the listeners still holding it as each dispose was called
    disposes: Mutex<Vec<usize>>,
    disposing: Mutex<Disposing>,
}

/// What a scripted client's dispose does as it is called, beyond counting it.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub enum Disposing {
    /// It settles at once.
    #[default]
    Settled,
    /// It fails with this error.
    Failing(RouterError),
}

impl core::fmt::Debug for ScriptedClient {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter
            .debug_struct("ScriptedClient")
            .finish_non_exhaustive()
    }
}

impl ScriptedClient {
    /// A transport on `clock`, which takes every send.
    #[must_use]
    pub fn new(clock: SharedClock) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            me: Weak::clone(me),
            clock,
            runtime: runtime_of(None),
            sent: Mutex::default(),
            listeners: Mutex::default(),
            sending: Mutex::default(),
            carrying: AtomicBool::new(true),
            secure: AtomicBool::new(true),
            ready: Mutex::new(ReadyState::Open),
            paced: Mutex::default(),
            pauses: Mutex::default(),
            disconnects: AtomicUsize::new(0),
            disconnections: Mutex::default(),
            reconnections: Mutex::default(),
            connects: Mutex::default(),
            opened: Arc::default(),
            holds_reconnections: AtomicBool::new(false),
            broken: Mutex::default(),
            disposes: Mutex::default(),
            disposing: Mutex::default(),
        })
    }

    fn tell<C: Fn(&dyn ClientListener)>(&self, call: C) {
        let listeners = locked(&self.listeners).clone();

        for listener in listeners {
            call(listener.as_ref());
        }
    }

    /// Answers each send from now on as `sending` says.
    pub fn send_as(&self, sending: Sending) {
        *locked(&self.sending) = sending;
    }

    /// Carries a credential beside an envelope from now on, or none when `carrying` is false.
    pub fn carry(&self, carrying: bool) {
        self.carrying.store(carrying, Ordering::SeqCst);
    }

    /// Reports whether this connection protects the credentials it carries.
    pub fn secure(&self, secure: bool) {
        self.secure.store(secure, Ordering::SeqCst);
    }

    /// The question that panics as its router asks it, `is_secure` or `carries`, none by default.
    pub fn set_broken(&self, question: Option<&'static str>) {
        *locked(&self.broken) = question;
    }

    /// Holds its ready state at `ready` from now on: unless open, each send is refused as every
    /// client transport refuses it, sending nothing (debugging 9.7).
    pub fn ready_as(&self, ready: ReadyState) {
        *locked(&self.ready) = ready;
    }

    /// Hands its router `envelope`, as its server sent it.
    pub fn deliver(&self, envelope: &Envelope) {
        self.deliver_message(&TransportMessage {
            data: bytes_of(envelope),
            ..TransportMessage::default()
        });
    }

    /// Hands its router `message`; or holds it, in order, while its router paused it or it holds
    /// anything.
    pub fn deliver_message(&self, message: &TransportMessage) {
        {
            let mut paced = locked(&self.paced);

            if paced.holds() {
                paced.held.push_back(message.clone());

                return;
            }

            drop(paced);
        }

        self.tell(|listener| listener.on_message(message.clone()));
    }

    /// Tells its router its connection closed, what it held dropped with it.
    pub fn close_connection(&self) {
        locked(&self.paced).held.clear();
        self.tell(|listener| listener.on_close(false, false));
    }

    /// Tells its router its connection was replaced, as a reconnection starts, what it held
    /// dropped with it.
    pub fn replace(&self) {
        locked(&self.paced).held.clear();
        self.tell(|listener| listener.on_reconnect());
    }

    /// Whether its router holds it paused.
    #[must_use]
    pub fn is_paused(&self) -> bool {
        locked(&self.paced).is_paused
    }

    /// How many messages it holds for its router.
    #[must_use]
    pub fn held(&self) -> usize {
        locked(&self.paced).held.len()
    }

    /// Each pause and resume its router asked, in order: true for a pause.
    #[must_use]
    pub fn pauses(&self) -> Vec<bool> {
        locked(&self.pauses).clone()
    }

    /// How many times it was disconnected, its router's own disconnects among them.
    #[must_use]
    pub fn disconnects(&self) -> usize {
        self.disconnects.load(Ordering::SeqCst)
    }

    /// The options of each disconnect, in order.
    #[must_use]
    pub fn disconnections(&self) -> Vec<TransportClientDisconnectOptions> {
        locked(&self.disconnections).clone()
    }

    /// The options of each connect asked of it, in order.
    #[must_use]
    pub fn connects(&self) -> Vec<ScriptedConnectOptions> {
        locked(&self.connects).clone()
    }

    /// How many of its connects ran, each a future that starts nothing until it is polled.
    #[must_use]
    pub fn opened(&self) -> usize {
        self.opened.load(Ordering::SeqCst)
    }

    /// The options of each reconnection asked of it, in order.
    #[must_use]
    pub fn reconnections(&self) -> Vec<TransportClientReconnectOptions> {
        locked(&self.reconnections).clone()
    }

    /// Holds each reconnection from now on until its signal is cancelled, when `holding`; settles
    /// each at once otherwise.
    pub fn hold_reconnections(&self, holding: bool) {
        self.holds_reconnections.store(holding, Ordering::SeqCst);
    }

    /// Each dispose, in order, as the listeners still holding it as it was called: a router
    /// that let go of it first holds it no more.
    #[must_use]
    pub fn disposes(&self) -> Vec<usize> {
        locked(&self.disposes).clone()
    }

    /// Disposes as `disposing` says from now on.
    pub fn dispose_as(&self, disposing: Disposing) {
        *locked(&self.disposing) = disposing;
    }

    // in a task of its own: what it holds handed on, in order, until its router pauses it again
    fn release(&self) {
        loop {
            let Some(message) = locked(&self.paced).next() else {
                return;
            };

            self.tell(|listener| listener.on_message(message.clone()));
        }
    }

    /// Each message its router handed it.
    #[must_use]
    pub fn sent(&self) -> Vec<TransportMessage> {
        locked(&self.sent).clone()
    }

    /// How many listeners hold this transport.
    #[must_use]
    pub fn listener_count(&self) -> usize {
        locked(&self.listeners).len()
    }

    /// Each envelope its router handed it, as a server reads it.
    #[must_use]
    pub fn envelopes(&self) -> Vec<Envelope> {
        self.sent()
            .iter()
            .map(|message| envelope_of(&message.data, RouterSide::Server))
            .collect()
    }

    /// Each envelope's kind and call id.
    #[must_use]
    pub fn calls(&self) -> Vec<(EnvelopeKind, u32)> {
        self.envelopes()
            .iter()
            .map(|envelope| (envelope.kind(), envelope.call_id()))
            .collect()
    }

    /// The end of each credit of a subscription's notifications.
    #[must_use]
    pub fn credits(&self) -> Vec<u64> {
        self.envelopes()
            .iter()
            .filter_map(|envelope| match envelope {
                Envelope::Credit { header } if header.paced => Some(header.credit_end),
                Envelope::Request { .. }
                | Envelope::Result { .. }
                | Envelope::Failure { .. }
                | Envelope::Notification { .. }
                | Envelope::Chunk { .. }
                | Envelope::Credit { .. }
                | Envelope::Cancel { .. } => None,
            })
            .collect()
    }
}

impl RouterClientTransport for ScriptedClient {
    fn send(&self, message: TransportMessage) -> Result<Sent, RouterError> {
        let ready = *locked(&self.ready);

        // refused by the one refusal every client transport gives while it is not open
        if ready != ReadyState::Open {
            return Err(crate::transport::refused_unless_open(ready));
        }

        let sending = locked(&self.sending).clone();

        // handed over, whatever it then says
        locked(&self.sent).push(message);

        sent_of(&sending)
    }

    fn listen(&self, listener: Arc<dyn ClientListener>) {
        locked(&self.listeners).push(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ClientListener>) {
        locked(&self.listeners).retain(|held| !Arc::ptr_eq(held, listener));
    }

    // ! its own locks alone, which it never holds as it tells a listener
    fn pause(&self) {
        locked(&self.pauses).push(true);
        locked(&self.paced).is_paused = true;
    }

    // counted and kept, its close told as its connection closing tells it
    fn disconnect(
        &self,
        options: &TransportClientDisconnectOptions,
    ) -> Result<BoxFuture<()>, TransportError> {
        self.disconnects.fetch_add(1, Ordering::SeqCst);
        locked(&self.disconnections).push(options.clone());
        self.close_connection();

        Ok(Box::pin(async {}))
    }

    // ! as `pause`: what it holds handed on by a task of its own, never within this call
    fn resume(&self) {
        locked(&self.pauses).push(false);

        let is_to_hand = locked(&self.paced).resumed();

        if is_to_hand
            && let Some(me) = self.me.upgrade()
            && let Some(runtime) = runtime_of(self.runtime.as_ref())
        {
            crate::runtime::owner::spawn_counted((&runtime, &self.clock), async move {
                me.release();
            });
        }
    }

    fn clock(&self) -> SharedClock {
        Arc::clone(&self.clock)
    }

    fn is_secure(&self) -> bool {
        assert_whole(&self.broken, "is_secure");

        self.secure.load(Ordering::SeqCst)
    }

    fn carries(&self, _credential: &str) -> bool {
        assert_whole(&self.broken, "carries");

        self.carrying.load(Ordering::SeqCst)
    }

    fn ready_state(&self) -> ReadyState {
        *locked(&self.ready)
    }
}

/// Where a scripted client is told to connect.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct ScriptedConnectOptions {
    /// Its host.
    pub host: Option<String>,
}

impl ClientTransport for ScriptedClient {
    type ConnectOptions = ScriptedConnectOptions;

    // kept, then settled as it is polled: a test says what state it is in
    fn connect(&self, options: &ScriptedConnectOptions) -> Connect {
        locked(&self.connects).push(options.clone());

        let opened = Arc::clone(&self.opened);

        Connect::new(Box::pin(async move {
            opened.fetch_add(1, Ordering::SeqCst);

            Ok(())
        }))
    }

    // kept, then settled at once, or held until its signal is cancelled; refused when that signal
    // is cancelled already
    fn reconnect(
        &self,
        options: &TransportClientReconnectOptions,
    ) -> Result<BoxFuture<Result<(), TransportError>>, TransportError> {
        locked(&self.reconnections).push(options.clone());

        let signal = options.signal.clone();

        if signal
            .as_ref()
            .is_some_and(tokio_util::sync::CancellationToken::is_cancelled)
        {
            return Err(TransportError::cancelled(RECONNECTION_CANCELLED));
        }

        if !self.holds_reconnections.load(Ordering::SeqCst) {
            return Ok(Box::pin(async { Ok(()) }));
        }

        Ok(Box::pin(async move {
            match signal {
                Some(signal) => signal.cancelled_owned().await,
                None => core::future::pending().await,
            }

            Err(TransportError::cancelled(RECONNECTION_CANCELLED))
        }))
    }

    // kept, then as `dispose_as` says
    fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        let listening = self.listener_count();

        locked(&self.disposes).push(listening);

        let disposing = locked(&self.disposing).clone();

        match disposing {
            Disposing::Settled => Box::pin(async { Ok(()) }),
            Disposing::Failing(failure) => Box::pin(async move { Err(failure) }),
        }
    }
}

/// A server's transport a test scripts: the connections it opens, what its router sends on each,
/// read as a client reads it, and what the test delivers on each as its client.
pub struct ScriptedServer {
    me: Weak<Self>,
    clock: SharedClock,
    runtime: Option<Handle>,
    sent: Mutex<Vec<(ConnectionHandle, TransportMessage)>>,
    listeners: Mutex<Vec<Arc<dyn ServerListener>>>,
    sending: Mutex<HashMap<ConnectionHandle, Sending>>,
    one_way: Mutex<BTreeSet<ConnectionHandle>>,
    secure: Mutex<BTreeSet<ConnectionHandle>>,
    carrying: Mutex<BTreeSet<ConnectionHandle>>,
    paced: Mutex<HashMap<ConnectionHandle, Paced>>,
    pauses: Mutex<Vec<(bool, ConnectionHandle)>>,
    is_pacing_broken: AtomicBool,
    broken: Mutex<Option<&'static str>>,
    closing: Mutex<ClosingOptions>,
    closed: Mutex<Vec<ConnectionHandle>>,
    closed_after: Mutex<Vec<usize>>,
    stops: AtomicUsize,
    gauges: Mutex<Option<Gauges>>,
}

/// How a scripted server's close settles, beyond its connection.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct ClosingOptions {
    /// What releases its settlement; none for a close that settles at once.
    pub released: Option<tokio_util::sync::CancellationToken>,
    /// Whether the transport held the connection: false when none.
    pub result: Option<bool>,
    /// What the close panics with as it settles, a transport that breaks.
    pub panicked: Option<String>,
    /// Whether a panic happens as close is called, rather than as its future settles.
    pub at_call: Option<bool>,
}

impl core::fmt::Debug for ScriptedServer {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter
            .debug_struct("ScriptedServer")
            .finish_non_exhaustive()
    }
}

/// The handle of the scripted connection `ordinal`, from `127.0.0.1` and a port of its own.
#[must_use]
pub fn handle_of(ordinal: u16) -> ConnectionHandle {
    Arc::from(format!(
        "type=WS;ip=127.0.0.1;port={};ordinal=1",
        50_000_u16.saturating_add(ordinal)
    ))
}

impl ScriptedServer {
    /// A transport on `clock`, which takes every send.
    #[must_use]
    pub fn new(clock: SharedClock) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            me: Weak::clone(me),
            clock,
            runtime: runtime_of(None),
            sent: Mutex::default(),
            listeners: Mutex::default(),
            sending: Mutex::default(),
            one_way: Mutex::default(),
            secure: Mutex::default(),
            carrying: Mutex::default(),
            paced: Mutex::default(),
            pauses: Mutex::default(),
            is_pacing_broken: AtomicBool::new(false),
            broken: Mutex::default(),
            closing: Mutex::default(),
            closed: Mutex::default(),
            closed_after: Mutex::default(),
            stops: AtomicUsize::new(0),
            gauges: Mutex::default(),
        })
    }

    fn tell<C: Fn(&dyn ServerListener)>(&self, call: C) {
        let listeners = locked(&self.listeners).clone();

        for listener in listeners {
            call(listener.as_ref());
        }
    }

    /// Answers each send on `connection_handle` from now on as `sending` says.
    pub fn send_as(&self, (connection_handle, sending): (&ConnectionHandle, Sending)) {
        locked(&self.sending).insert(Arc::clone(connection_handle), sending);
    }

    /// Marks `connection_handle` secure, or in the clear when `secure` is false.
    pub fn secure(&self, connection_handle: &ConnectionHandle, secure: bool) {
        let mut handles = locked(&self.secure);
        if secure {
            handles.insert(Arc::clone(connection_handle));
        } else {
            handles.remove(connection_handle);
        }
    }

    /// Carries a credential beside an envelope on this connection, or none when false.
    pub fn carry(&self, connection_handle: &ConnectionHandle, carrying: bool) {
        let mut handles = locked(&self.carrying);
        if carrying {
            handles.insert(Arc::clone(connection_handle));
        } else {
            handles.remove(connection_handle);
        }
    }

    /// Each message its router handed it, with its connection.
    #[must_use]
    pub fn sent(&self) -> Vec<(ConnectionHandle, TransportMessage)> {
        locked(&self.sent).clone()
    }

    /// How many listeners hold this transport.
    #[must_use]
    pub fn listener_count(&self) -> usize {
        locked(&self.listeners).len()
    }

    /// Makes a close settle as `options` says, recording it as it is asked.
    pub fn close_as(&self, options: &ClosingOptions) {
        *locked(&self.closing) = options.clone();
    }

    /// Each connection it was asked to close, in order.
    #[must_use]
    pub fn closed(&self) -> Vec<ConnectionHandle> {
        locked(&self.closed).clone()
    }

    /// How many messages it had been handed at each call of close, in the order asked.
    #[must_use]
    pub fn closed_after(&self) -> Vec<usize> {
        locked(&self.closed_after).clone()
    }

    /// How many times it was asked to stop.
    #[must_use]
    pub fn stops(&self) -> usize {
        self.stops.load(Ordering::SeqCst)
    }

    /// Gives `gauges` when asked, or no gauges when none.
    pub fn count_as(&self, gauges: Option<Gauges>) {
        *locked(&self.gauges) = gauges;
    }

    /// Tells its listeners a listen is held on `connection_handle`, or has ended.
    pub fn tell_listen(&self, is_held: bool, connection_handle: &ConnectionHandle) {
        self.tell(|listener| listener.on_listen(is_held, connection_handle));
    }

    /// Reports an error from a connection, or the transport's own when none.
    pub fn report(&self, error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
        let listeners = locked(&self.listeners).clone();

        for listener in listeners {
            // ! a listener of errors that panics would loop: its panic is dropped (spec 15.1)
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                listener.on_error(error, connection_handle);
            }))
            .ok();
        }
    }

    /// Tells its listeners the request its transport refused.
    pub fn refuse(&self, refusal: &TransportServerRefusal) {
        self.tell(|listener| listener.on_refusal(refusal));
    }

    /// Opens the connection `connection_handle`, two-way unless `is_two_way` is false.
    pub fn open(&self, connection_handle: &ConnectionHandle, is_two_way: bool) {
        if !is_two_way {
            locked(&self.one_way).insert(Arc::clone(connection_handle));
        }

        self.tell(|listener| listener.on_connection(connection_handle));
    }

    /// Hands its router `envelope` on `connection_handle`, as its client sent it; or holds it, as
    /// [`ScriptedServer::deliver_message`] does.
    pub fn deliver(&self, envelope: &Envelope, connection_handle: &ConnectionHandle) {
        self.deliver_message(
            &TransportMessage {
                data: bytes_of(envelope),
                ..TransportMessage::default()
            },
            connection_handle,
        );
    }

    /// Hands its router `message` on `connection_handle`; or holds it, in order, while its router
    /// paused that connection or it holds anything of it.
    pub fn deliver_message(
        &self,
        message: &TransportMessage,
        connection_handle: &ConnectionHandle,
    ) {
        {
            let mut paced = locked(&self.paced);

            if let Some(held) = paced.get_mut(connection_handle).filter(|held| held.holds()) {
                held.held.push_back(message.clone());

                return;
            }
        }

        self.tell(|listener| listener.on_message(message.clone(), connection_handle));
    }

    /// Tells its router `connection_handle` closed, what it held of it dropped with it.
    pub fn close_connection(&self, connection_handle: &ConnectionHandle) {
        locked(&self.paced).remove(connection_handle);
        self.tell(|listener| listener.on_close(false, connection_handle));
    }

    /// Whether each pause and resume its router asks panics, once it is done: an application's
    /// transport that breaks.
    pub fn set_pacing_broken(&self, is_broken: bool) {
        self.is_pacing_broken.store(is_broken, Ordering::SeqCst);
    }

    /// The question that panics as its router asks it of a connection, `is_two_way` say, none by
    /// default. It names procedures, as its router is built, when that is `takes_procedure`.
    pub fn set_broken(&self, question: Option<&'static str>) {
        *locked(&self.broken) = question;
    }

    fn asked(&self, question: &str) {
        assert_whole(&self.broken, question);
    }

    /// Whether its router holds `connection_handle` paused.
    #[must_use]
    pub fn is_paused(&self, connection_handle: &ConnectionHandle) -> bool {
        locked(&self.paced)
            .get(connection_handle)
            .is_some_and(|held| held.is_paused)
    }

    /// How many messages it holds of `connection_handle` for its router.
    #[must_use]
    pub fn held(&self, connection_handle: &ConnectionHandle) -> usize {
        locked(&self.paced)
            .get(connection_handle)
            .map_or(0, |held| held.held.len())
    }

    /// Each pause and resume its router asked, in order, with its connection: true for a pause.
    #[must_use]
    pub fn pauses(&self) -> Vec<(bool, ConnectionHandle)> {
        locked(&self.pauses).clone()
    }

    // in a task of its own: what it holds of a connection handed on, in order, until its router
    // pauses it again
    fn release(&self, connection_handle: &ConnectionHandle) {
        loop {
            let next = locked(&self.paced)
                .get_mut(connection_handle)
                .and_then(Paced::next);
            let Some(message) = next else {
                return;
            };

            self.tell(|listener| listener.on_message(message.clone(), connection_handle));
        }
    }

    /// Each envelope its router sent on `connection_handle`, as a client reads it.
    #[must_use]
    pub fn envelopes(&self, connection_handle: &ConnectionHandle) -> Vec<Envelope> {
        locked(&self.sent)
            .iter()
            .filter(|(handle, _)| handle == connection_handle)
            .map(|(_, message)| envelope_of(&message.data, RouterSide::Client))
            .collect()
    }

    /// Each envelope its router sent since the last take, on each connection, in the order sent,
    /// as a client reads it.
    pub fn take(&self) -> Vec<(ConnectionHandle, Envelope)> {
        core::mem::take(&mut *locked(&self.sent))
            .into_iter()
            .map(|(handle, message)| (handle, envelope_of(&message.data, RouterSide::Client)))
            .collect()
    }

    /// Each envelope's kind and call id, on `connection_handle`.
    #[must_use]
    pub fn calls(&self, connection_handle: &ConnectionHandle) -> Vec<(EnvelopeKind, u32)> {
        self.envelopes(connection_handle)
            .iter()
            .map(|envelope| (envelope.kind(), envelope.call_id()))
            .collect()
    }
}

impl ServerTransport for ScriptedServer {
    fn send(
        &self,
        message: TransportMessage,
        connection_handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        let sending = locked(&self.sending)
            .get(connection_handle)
            .cloned()
            .unwrap_or_default();

        // handed over, whatever it then says
        locked(&self.sent).push((Arc::clone(connection_handle), message));

        sent_of(&sending)
    }

    #[expect(
        clippy::panic,
        reason = "a test's transport that breaks as its close settles"
    )]
    fn close(&self, connection_handle: &ConnectionHandle) -> BoxFuture<bool> {
        locked(&self.closed).push(Arc::clone(connection_handle));
        locked(&self.closed_after).push(locked(&self.sent).len());
        let options = locked(&self.closing).clone();
        if options.at_call == Some(true)
            && let Some(message) = &options.panicked
        {
            panic!("{message}");
        }
        Box::pin(async move {
            if let Some(released) = options.released {
                released.cancelled().await;
            }
            if let Some(message) = options.panicked {
                panic!("{message}");
            }
            options.result.unwrap_or(false)
        })
    }

    fn listen(&self, listener: Arc<dyn ServerListener>) {
        locked(&self.listeners).push(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ServerListener>) {
        locked(&self.listeners).retain(|held| !Arc::ptr_eq(held, listener));
    }

    // ! its own locks alone, which it never holds as it tells a listener
    fn pause(&self, connection_handle: &ConnectionHandle) {
        locked(&self.pauses).push((true, Arc::clone(connection_handle)));
        locked(&self.paced)
            .entry(Arc::clone(connection_handle))
            .or_default()
            .is_paused = true;

        // a transport that breaks, on purpose, as an application's might
        assert!(!self.is_pacing_broken.load(Ordering::SeqCst), "no pause");
    }

    // ! as `pause`: what it holds handed on by a task of its own, never within this call
    fn resume(&self, connection_handle: &ConnectionHandle) {
        locked(&self.pauses).push((false, Arc::clone(connection_handle)));

        let is_to_hand = locked(&self.paced)
            .get_mut(connection_handle)
            .is_some_and(Paced::resumed);

        if is_to_hand
            && let Some(me) = self.me.upgrade()
            && let Some(runtime) = runtime_of(self.runtime.as_ref())
        {
            let handle = Arc::clone(connection_handle);

            crate::runtime::owner::spawn_counted((&runtime, &self.clock), async move {
                me.release(&handle);
            });
        }

        // a transport that breaks, on purpose, as an application's might
        assert!(!self.is_pacing_broken.load(Ordering::SeqCst), "no resume");
    }

    fn clock(&self) -> SharedClock {
        Arc::clone(&self.clock)
    }

    fn is_two_way(&self, connection_handle: &ConnectionHandle) -> bool {
        self.asked("is_two_way");
        !locked(&self.one_way).contains(connection_handle)
    }

    fn names_procedures(&self) -> bool {
        *locked(&self.broken) == Some("takes_procedure")
    }

    fn takes_procedure(
        &self,
        _connection_handle: &ConnectionHandle,
        _address: ProcedureAddress,
    ) -> bool {
        self.asked("takes_procedure");
        true
    }

    fn is_secure(&self, connection_handle: &ConnectionHandle) -> bool {
        self.asked("is_secure");
        locked(&self.secure).contains(connection_handle)
    }

    fn carries_credential(&self, connection_handle: &ConnectionHandle) -> bool {
        self.asked("carries_credential");
        locked(&self.carrying).contains(connection_handle)
    }

    fn stop(&self) -> BoxFuture<Result<(), RouterError>> {
        self.stops.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }

    fn gauges(&self) -> Option<Gauges> {
        locked(&self.gauges).clone()
    }
}
