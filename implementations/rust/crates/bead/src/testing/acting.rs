//! A transport of each side that acts as its test tells it, and a clock whose cancels panic from
//! the point its test chooses: what the dispose of a server, of a client and of their routers meets
//! of its application's. A broker's adapter beside them, whose start waits on what its test gives.

use core::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use core::time::Duration;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use bytes::Bytes;

use super::scripted::{ScriptedClient, ScriptedConnectOptions, ScriptedServer, handle_of};
use super::{Activity, SteppingClock, patience};
use crate::broker::adapter::{
    BrokerAdapter, BrokerCapabilities, BrokerDelivery, BrokerError, BrokerListener,
    BrokerPublication, BrokerPublished, BrokerStart, BrokerSubscription,
};
use crate::broker::memory::MemoryBrokerAdapter;
use crate::envelope::constants::ProcedureKind;
use crate::envelope::{Envelope, RequestHeader, ResultHeader};
use crate::failures::errors::{ProgrammerError, TransportError};
use crate::router::client::RouterClient;
use crate::router::server::{Call, RouterServer};
use crate::router::types::{
    BoxFuture, ConnectionHandle, IntakeLimitsOptions, ResolvedRequestOptions, RouterError,
    RouterRequest, TransportMessage,
};
use crate::runtime::clock::{Clock, Schedule, SharedClock, Timer, TimerCallback};
use crate::runtime::lock::locked;
use crate::service::identity::Procedure;
use crate::transport::{
    ClientListener, ClientTransport, Connect, ReadyState, RouterClientTransport, Sent,
    ServerListener, ServerTransport, TransportClientReconnectOptions,
};

const PATIENCE: Duration = Duration::from_secs(10);

const HOUR: Duration = Duration::from_secs(3_600);

/// What a dispose fails with when its transport panics "its own" as it is let go of.
pub(crate) const ITS_OWN: &str = "a transport panicked: its own";

/// What `error` hears of [`RefusingClock`], the turn its panic ends being the router's.
pub(crate) const UNCLEARED: &str = "a turn of the router's panicked: the clock would not clear";

/// What `error` hears of [`BREAKS`], a turn's panic.
pub(crate) const BROKEN: &str = "a turn of the router's panicked: a turn breaks";

/// What a test's own turn panics.
pub(crate) const BREAKS: &str = "a turn breaks";

/// What a call the dispose found waiting fails with.
pub(crate) const UNANSWERED: &str = "the router was disposed before the answer";

/// What a call nothing of went fails with.
pub(crate) const UNSENT: &str = "the router was disposed";

type Doing = Arc<dyn Fn() + Send + Sync>;

/// What a transport does as one of its methods is called, once its test says.
#[derive(Default)]
pub(crate) struct Act(Mutex<Option<Doing>>);

impl Act {
    /// Does `doing` from now on, each time.
    pub(crate) fn does<F: Fn() + Send + Sync + 'static>(&self, doing: F) {
        *locked(&self.0) = Some(Arc::new(doing));
    }

    /// Panics `words` from now on, each time.
    pub(crate) fn panics(&self, words: &'static str) {
        self.does(move || panic!("{words}"));
    }

    // ! called outside its lock: what it does may tell it otherwise
    fn run(&self) {
        let doing = locked(&self.0).clone();

        if let Some(doing) = doing {
            doing();
        }
    }
}

type Ending = Arc<dyn Fn() -> BoxFuture<Result<(), RouterError>> + Send + Sync>;

/// What a transport's dispose gives, and how many times it was asked.
#[derive(Default)]
pub(crate) struct Disposed {
    asked: AtomicUsize,
    ending: Mutex<Option<Ending>>,
}

impl Disposed {
    /// Gives what `ending` gives from now on; `Ok` until then.
    pub(crate) fn gives<F>(&self, ending: F)
    where
        F: Fn() -> BoxFuture<Result<(), RouterError>> + Send + Sync + 'static,
    {
        *locked(&self.ending) = Some(Arc::new(ending));
    }

    /// How many times it was asked.
    pub(crate) fn asked(&self) -> usize {
        self.asked.load(Ordering::SeqCst)
    }

    fn ask(&self) -> BoxFuture<Result<(), RouterError>> {
        self.asked.fetch_add(1, Ordering::SeqCst);

        let ending = locked(&self.ending).clone();

        ending.map_or_else(
            || -> BoxFuture<Result<(), RouterError>> { Box::pin(async { Ok(()) }) },
            |ending| ending(),
        )
    }
}

/// A scripted server that acts as its test tells it, first as it is let go of, once it did what it
/// does otherwise.
pub(crate) struct ActingServer {
    pub(crate) inner: Arc<ScriptedServer>,
    pub(crate) unlistening: Act,
    pub(crate) pausing: Act,
    pub(crate) resuming: Act,
    pub(crate) stopping: Act,
    pub(crate) disposed: Disposed,
}

impl core::fmt::Debug for ActingServer {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter.write_str("ActingServer")
    }
}

impl ActingServer {
    pub(crate) fn new(clock: SharedClock) -> Arc<Self> {
        Arc::new(Self {
            inner: ScriptedServer::new(clock),
            unlistening: Act::default(),
            pausing: Act::default(),
            resuming: Act::default(),
            stopping: Act::default(),
            disposed: Disposed::default(),
        })
    }
}

impl ServerTransport for ActingServer {
    fn send(
        &self,
        message: TransportMessage,
        connection_handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        self.inner.send(message, connection_handle)
    }

    fn close(&self, connection_handle: &ConnectionHandle) -> BoxFuture<bool> {
        self.inner.close(connection_handle)
    }

    fn listen(&self, listener: Arc<dyn ServerListener>) {
        self.inner.listen(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ServerListener>) {
        self.unlistening.run();
        self.inner.unlisten(listener);
    }

    fn pause(&self, connection_handle: &ConnectionHandle) {
        self.inner.pause(connection_handle);
        self.pausing.run();
    }

    fn resume(&self, connection_handle: &ConnectionHandle) {
        self.inner.resume(connection_handle);
        self.resuming.run();
    }

    fn clock(&self) -> SharedClock {
        self.inner.clock()
    }

    fn stop(&self) -> BoxFuture<Result<(), RouterError>> {
        self.stopping.run();
        self.inner.stop()
    }

    fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        self.disposed.ask()
    }

    // named, so that a join takes it
    fn transport_type(&self) -> Option<&str> {
        Some("ACTING")
    }
}

/// A scripted client that acts as its test tells it, as [`ActingServer`] does.
pub(crate) struct ActingClient {
    pub(crate) inner: Arc<ScriptedClient>,
    pub(crate) unlistening: Act,
    pub(crate) pausing: Act,
    pub(crate) resuming: Act,
    pub(crate) disposed: Disposed,
}

impl core::fmt::Debug for ActingClient {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter.write_str("ActingClient")
    }
}

impl ActingClient {
    pub(crate) fn new(clock: SharedClock) -> Arc<Self> {
        Arc::new(Self {
            inner: ScriptedClient::new(clock),
            unlistening: Act::default(),
            pausing: Act::default(),
            resuming: Act::default(),
            disposed: Disposed::default(),
        })
    }
}

impl RouterClientTransport for ActingClient {
    fn send(&self, message: TransportMessage) -> Result<Sent, RouterError> {
        self.inner.send(message)
    }

    fn listen(&self, listener: Arc<dyn ClientListener>) {
        self.inner.listen(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ClientListener>) {
        self.unlistening.run();
        self.inner.unlisten(listener);
    }

    fn pause(&self) {
        self.inner.pause();
        self.pausing.run();
    }

    fn resume(&self) {
        self.inner.resume();
        self.resuming.run();
    }

    fn clock(&self) -> SharedClock {
        self.inner.clock()
    }

    fn ready_state(&self) -> ReadyState {
        self.inner.ready_state()
    }
}

impl ClientTransport for ActingClient {
    type ConnectOptions = ScriptedConnectOptions;

    fn connect(&self, options: &Self::ConnectOptions) -> Connect {
        self.inner.connect(options)
    }

    fn reconnect(
        &self,
        options: &TransportClientReconnectOptions,
    ) -> Result<BoxFuture<Result<(), TransportError>>, TransportError> {
        self.inner.reconnect(options)
    }

    fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        self.disposed.ask()
    }
}

/// An in-memory broker's adapter whose start awaits what its test gives, once, before it goes on.
#[derive(Debug)]
pub(crate) struct ActingAdapter {
    inner: MemoryBrokerAdapter,
    starting: Awaited,
}

/// What an adapter's start awaits.
#[derive(Default)]
struct Awaited(Mutex<Option<BoxFuture<()>>>);

impl core::fmt::Debug for Awaited {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter.write_str("Awaited")
    }
}

impl ActingAdapter {
    pub(crate) fn new(inner: MemoryBrokerAdapter) -> Arc<Self> {
        Arc::new(Self {
            inner,
            starting: Awaited::default(),
        })
    }

    /// Has its next start await `before`.
    pub(crate) fn starts_after(&self, before: BoxFuture<()>) {
        *locked(&self.starting.0) = Some(before);
    }

    /// Whether its start was asked for, what it awaits taken.
    pub(crate) fn is_started(&self) -> bool {
        locked(&self.starting.0).is_none()
    }
}

impl BrokerAdapter for ActingAdapter {
    fn transport_type(&self) -> &str {
        self.inner.transport_type()
    }

    fn id(&self) -> &str {
        self.inner.id()
    }

    fn capabilities(&self) -> BrokerCapabilities {
        self.inner.capabilities()
    }

    fn delivery(&self) -> BrokerDelivery {
        self.inner.delivery()
    }

    fn is_secure(&self) -> bool {
        self.inner.is_secure()
    }

    fn receive_bound(&self, topic: &[String]) -> u64 {
        self.inner.receive_bound(topic)
    }

    fn maximum_payload_bytes(&self, topic: &[String]) -> u64 {
        self.inner.maximum_payload_bytes(topic)
    }

    fn listen(&self, listener: Arc<dyn BrokerListener>) {
        self.inner.listen(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn BrokerListener>) {
        self.inner.unlisten(listener);
    }

    fn start(&self, options: BrokerStart) -> BoxFuture<Result<(), BrokerError>> {
        let inner = self.inner.clone();
        let before = locked(&self.starting.0).take();

        Box::pin(async move {
            if let Some(before) = before {
                before.await;
            }

            inner.start(options).await
        })
    }

    fn subscribe(
        &self,
        topic: &[String],
        options: BrokerSubscription,
    ) -> BoxFuture<Result<(), BrokerError>> {
        self.inner.subscribe(topic, options)
    }

    fn unsubscribe(&self, topic: &[String]) -> BoxFuture<Result<(), BrokerError>> {
        self.inner.unsubscribe(topic)
    }

    fn publish(
        &self,
        publication: BrokerPublication,
    ) -> BoxFuture<Result<BrokerPublished, BrokerError>> {
        self.inner.publish(publication)
    }

    fn stop(&self) -> BoxFuture<()> {
        self.inner.stop()
    }
}

/// A stepping clock whose cancels panic "the clock would not clear" once its test says.
#[derive(Debug)]
pub(crate) struct RefusingClock {
    pub(crate) stepping: Arc<SteppingClock>,
    is_refusing: Arc<AtomicBool>,
}

impl RefusingClock {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            stepping: SteppingClock::new(super::instants::new_year()),
            is_refusing: Arc::default(),
        })
    }

    /// Whether each cancel panics from now on.
    pub(crate) fn refuse(&self, is_refusing: bool) {
        self.is_refusing.store(is_refusing, Ordering::SeqCst);
    }
}

impl Clock for RefusingClock {
    fn monotonic(&self) -> Duration {
        self.stepping.monotonic()
    }

    fn wall(&self) -> SystemTime {
        self.stepping.wall()
    }

    fn arm(
        &self,
        schedule: Schedule,
        callback: TimerCallback,
    ) -> Result<Arc<dyn Timer>, ProgrammerError> {
        Ok(Arc::new(RefusingTimer {
            inner: self.stepping.arm(schedule, callback)?,
            is_refusing: Arc::clone(&self.is_refusing),
        }))
    }

    fn activity(&self) -> Option<Arc<Activity>> {
        self.stepping.activity()
    }
}

#[derive(Debug)]
struct RefusingTimer {
    inner: Arc<dyn Timer>,
    is_refusing: Arc<AtomicBool>,
}

impl Timer for RefusingTimer {
    fn cancel(&self) {
        assert!(
            !self.is_refusing.load(Ordering::SeqCst),
            "the clock would not clear"
        );
        self.inner.cancel();
    }
}

/// A report's words, and its connection.
type Report = (String, Option<ConnectionHandle>);

/// What a router's `error` heard, in order.
#[derive(Debug, Clone, Default)]
pub(crate) struct Heard(Arc<Mutex<Vec<Report>>>);

impl Heard {
    pub(crate) fn of_server(router: &RouterServer) -> Self {
        let heard = Self::default();
        let hearing = heard.clone();

        router.on_error(Arc::new(move |error, handle| {
            locked(&hearing.0).push((error.to_string(), handle.cloned()));
        }));

        heard
    }

    pub(crate) fn of_client(router: &RouterClient) -> Self {
        let heard = Self::default();
        let hearing = heard.clone();

        router.on_error(Arc::new(move |error| {
            locked(&hearing.0).push((error.to_string(), None));
        }));

        heard
    }

    pub(crate) fn reports(&self) -> Vec<Report> {
        locked(&self.0).clone()
    }

    pub(crate) fn words(&self) -> Vec<String> {
        self.reports().into_iter().map(|(words, _)| words).collect()
    }
}

/// What `settling` settles with, an error in its words; the test fails when nothing comes.
pub(crate) async fn settled<T, E: ToString>(
    settling: impl Future<Output = Result<T, E>>,
) -> Result<(), String> {
    patience(PATIENCE, settling)
        .await
        .expect("settled in time")
        .map(drop)
        .map_err(|error| error.to_string())
}

/// A panic's payload, whose own drop panics.
pub(crate) struct Breaking;

impl Drop for Breaking {
    fn drop(&mut self) {
        // ! never while a test's failure unwinds: a second panic would abort
        assert!(std::thread::panicking(), "its payload's drop");
    }
}

/// An intake that pauses its transport at its first envelope.
pub(crate) fn holding_one() -> IntakeLimitsOptions {
    IntakeLimitsOptions {
        maximum_untaken_envelopes: Some(1),
        ..IntakeLimitsOptions::default()
    }
}

/// The procedure the acting transports' requests name.
pub(crate) fn asked() -> Procedure {
    Procedure {
        service_id: 1,
        procedure_id: 2,
        procedure_name: "echo".to_owned(),
        service_revision: 1,
        procedure_kind: Some(ProcedureKind::Request),
        maximum_payload_bytes: None,
        deprecation: None,
    }
}

/// A request a peer makes of [`asked`].
pub(crate) const fn request_of(call_id: u32) -> Envelope {
    Envelope::Request {
        header: RequestHeader {
            call_id,
            service_id: 1,
            procedure_id: 2,
            credential: None,
            destination_id: None,
            opens_subscription: false,
            paced: false,
            total: None,
        },
        payload: Bytes::from_static(b"hi"),
    }
}

/// A peer's answer to `call_id`.
pub(crate) const fn answer_of(call_id: u32) -> Envelope {
    Envelope::Result {
        header: ResultHeader {
            call_id,
            credential: None,
            total: None,
        },
        payload: Bytes::from_static(b"ok"),
    }
}

/// A text frame, which a router refuses and reports.
pub(crate) fn text_frame() -> TransportMessage {
    TransportMessage {
        data: Bytes::from_static(b"hello"),
        is_text: true,
        ..TransportMessage::default()
    }
}

/// A call of `router`'s to its first connection, which waits an hour.
pub(crate) fn call_of_server(router: &RouterServer) -> Call {
    let mut options = ResolvedRequestOptions::new(HOUR);

    options.connection_handle = Some(handle_of(1));

    router
        .request(
            Bytes::from_static(b"hi"),
            RouterRequest::new(asked(), &options),
        )
        .expect("a call")
}

/// A call of `router`'s to its server, which waits an hour.
pub(crate) fn call_of_client(router: &RouterClient) -> Call {
    router
        .request(
            Bytes::from_static(b"hi"),
            RouterRequest::new(asked(), &ResolvedRequestOptions::new(HOUR)),
        )
        .expect("a call")
}
