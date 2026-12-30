//! A core's port, on an owner and a stepping clock: the callbacks a side supplies, its envelopes
//! and reports, and sends a test settles in any order. Kept inside the crate: the core is private.

use core::sync::atomic::{AtomicUsize, Ordering};
use core::time::Duration;
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use tokio::sync::oneshot;

use crate::credentials::session_token::SessionToken;
use crate::debug::{DebugDirection, TracedEnvelope};
use crate::envelope::constants::{CredentialScheme, RouterSide};
use crate::envelope::{
    CreditHeader, Envelope, EnvelopeHeader, FailureHeader, FailureRecord, NotificationHeader,
    ReadEnvelopeOptions,
};
use crate::failures::errors::{CallError, ProgrammerError};
use crate::failures::failure::Failure;
use crate::router::core::{
    self as router_core, BeforeAnswer, Core, Dispatch, Handler, Resolution, Resolved,
    SessionRequest, Side, Undo,
};
use crate::router::parts::{Answering, PendingCalls};
use crate::router::requester::{self, CoreRequest};
use crate::router::types::{
    ConnectionHandle, RouterAnswer, RouterError, RouterLimitsOptions, RouterResult, Signal,
    TransportMessage, limits_of,
};
use crate::runtime::clock::{Clock, Schedule, SharedClock, Timer, TimerCallback};
use crate::runtime::owner::Owner;
use crate::testing::{SteppingClock, instants, scripted};
use crate::transport::Sent;

pub(crate) type Completion<T> = oneshot::Receiver<Result<T, CallError>>;
pub(crate) type TransmitHook = Box<dyn FnMut(&mut State, &Envelope) + Send>;
pub(crate) type TokenHook =
    Box<dyn FnMut(&ConnectionHandle) -> Result<Option<SessionToken>, RouterError> + Send>;
pub(crate) type SessionHook = Box<dyn FnMut(&SessionRequest, &Signal) -> Resolution + Send>;
pub(crate) type ReadHook = Box<dyn FnOnce(&Bytes) -> Result<Option<Envelope>, Failure> + Send>;
pub(crate) type TraceHook = Box<dyn FnMut(DebugDirection, &TracedEnvelope) + Send>;
pub(crate) type DestinationHook = Box<dyn FnMut(u32) -> Option<Arc<Handler>> + Send>;

#[expect(
    clippy::struct_excessive_bools,
    reason = "a test scripts the four independent capabilities of its port"
)]
pub(crate) struct State {
    pub(crate) core: Core<Self>,
    pub(crate) tokens: BTreeMap<ConnectionHandle, SessionToken>,
    pub(crate) token: Option<TokenHook>,
    pub(crate) sending: VecDeque<Result<Sent, RouterError>>,
    pub(crate) on_transmit: Option<TransmitHook>,
    pub(crate) session: Option<SessionHook>,
    pub(crate) reader: Option<ReadHook>,
    pub(crate) on_trace: Option<TraceHook>,
    pub(crate) schemes: Vec<CredentialScheme>,
    pub(crate) destination: Option<Arc<Handler>>,
    pub(crate) destination_of: Option<DestinationHook>,
    pub(crate) held: Vec<u32>,
    pub(crate) sent: Vec<(ConnectionHandle, Envelope)>,
    pub(crate) reports: Vec<(ConnectionHandle, RouterError)>,
    pub(crate) before: Vec<BeforeAnswer>,
    pub(crate) before_sent: Vec<usize>,
    pub(crate) undone: Vec<u32>,
    pub(crate) notifications: Vec<(ConnectionHandle, NotificationHeader, Bytes)>,
    pub(crate) cancels: Vec<(u32, ConnectionHandle)>,
    pub(crate) credits: Vec<(ConnectionHandle, CreditHeader)>,
    pub(crate) answers: Vec<(ConnectionHandle, EnvelopeHeader)>,
    pub(crate) unpaired: Vec<(ConnectionHandle, FailureHeader, FailureRecord)>,
    pub(crate) traces: Vec<(DebugDirection, TracedEnvelope)>,
    pub(crate) activity: Vec<(crate::router::types::RouterActivity, ConnectionHandle)>,
    pub(crate) takes_notifications: bool,
    pub(crate) sends_notifications: bool,
    pub(crate) takes_unpaired: bool,
    pub(crate) two_way: bool,
    pub(crate) one_way: Vec<ConnectionHandle>,
    pub(crate) two_way_asked: Mutex<Vec<ConnectionHandle>>,
    pub(crate) closed: Vec<ConnectionHandle>,
}

impl core::fmt::Debug for State {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter
            .debug_struct("State")
            .field("core", &self.core)
            .finish_non_exhaustive()
    }
}

impl Side for State {
    fn read_envelope(
        &mut self,
        data: &Bytes,
        options: &ReadEnvelopeOptions,
    ) -> Result<Option<Envelope>, Failure> {
        self.reader.take().map_or_else(
            || crate::envelope::read_envelope(data, self.core.side, options),
            |read| read(data),
        )
    }

    fn core(&mut self) -> &mut Core<Self> {
        &mut self.core
    }

    fn credential_schemes(&self) -> Vec<CredentialScheme> {
        self.schemes.clone()
    }

    fn session_of(&mut self, request: &SessionRequest, signal: &Signal) -> Resolution {
        self.session.as_mut().map_or_else(
            || Resolution::Now(Ok(Resolved::None)),
            |resolve| resolve(request, signal),
        )
    }

    fn handler_of_destination(&mut self, destination_id: u32) -> Option<Arc<Handler>> {
        self.destination_of.as_mut().map_or_else(
            || self.destination.clone(),
            |handler| handler(destination_id),
        )
    }

    fn is_call_id_in_use(&self, call_id: u32, _handle: &ConnectionHandle) -> bool {
        self.held.contains(&call_id)
    }

    fn is_two_way(&self, handle: &ConnectionHandle) -> Option<bool> {
        self.two_way_asked
            .lock()
            .expect("two-way questions")
            .push(Arc::clone(handle));
        Some(self.two_way && !self.one_way.contains(handle))
    }

    fn before_answer(&mut self, answer: BeforeAnswer) -> Option<Undo<Self>> {
        let call_id = answer.header.call_id;
        self.before_sent.push(self.sent.len());
        self.before.push(answer);
        Some(Box::new(move |state| {
            state.undone.push(call_id);
        }))
    }

    fn takes_notifications(&self) -> bool {
        self.takes_notifications
    }

    fn on_notification(
        &mut self,
        header: NotificationHeader,
        (handle, payload): (&ConnectionHandle, Bytes),
    ) {
        self.notifications
            .push((Arc::clone(handle), header, payload));
    }

    fn sends_notifications(&self) -> bool {
        self.sends_notifications
    }

    fn on_subscription_credit(&mut self, header: &CreditHeader, handle: &ConnectionHandle) {
        self.credits.push((Arc::clone(handle), header.clone()));
    }

    fn on_answer_received(&mut self, header: &EnvelopeHeader, handle: &ConnectionHandle) {
        self.answers.push((Arc::clone(handle), header.clone()));
    }

    fn on_unpaired_failure(
        &mut self,
        (header, failure): (&FailureHeader, &FailureRecord),
        handle: &ConnectionHandle,
    ) -> bool {
        self.unpaired
            .push((Arc::clone(handle), header.clone(), failure.clone()));
        self.takes_unpaired
    }

    fn on_cancel(&mut self, call_id: u32, handle: &ConnectionHandle) {
        self.cancels.push((call_id, Arc::clone(handle)));
    }

    fn is_tracing(&self) -> bool {
        true
    }

    fn activity(
        &mut self,
        activity: crate::router::types::RouterActivity,
        handle: &ConnectionHandle,
    ) {
        self.activity.push((activity, Arc::clone(handle)));
    }

    fn trace(
        &mut self,
        direction: DebugDirection,
        (handle, header): (&ConnectionHandle, &EnvelopeHeader),
    ) {
        let traced = TracedEnvelope::new(handle, header);
        if let Some(hear) = &mut self.on_trace {
            hear(direction, &traced);
        }
        self.traces.push((direction, traced));
    }

    fn report(&mut self, error: RouterError, handle: &ConnectionHandle) {
        self.reports.push((Arc::clone(handle), error));
    }

    // kept, as a test reads it
    fn close(&mut self, handle: &ConnectionHandle) {
        self.closed.push(Arc::clone(handle));
    }

    fn transmit(
        &mut self,
        message: TransportMessage,
        handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        let envelope = scripted::envelope_of(&message.data, self.core.side.peer());
        self.sent.push((Arc::clone(handle), envelope.clone()));
        let sent = self.sending.pop_front().unwrap_or(Ok(Sent::Done));
        if let Some(mut hook) = self.on_transmit.take() {
            hook(self, &envelope);
            self.on_transmit = Some(hook);
        }
        sent
    }

    fn session_token_of(
        &mut self,
        handle: &ConnectionHandle,
    ) -> Result<Option<SessionToken>, RouterError> {
        if let Some(token) = &mut self.token {
            return token(handle);
        }
        Ok(self.tokens.get(handle).copied())
    }
}

/// A core on a port a test scripts, without a client's or server's other policies.
#[derive(Debug)]
pub(crate) struct Peer {
    pub(crate) clock: Arc<SteppingClock>,
    pub(crate) owner: Owner<State>,
    armed: Arc<Mutex<Vec<Duration>>>,
    monotonic_readings: Arc<AtomicUsize>,
}

#[derive(Debug)]
struct RecordedClock {
    clock: Arc<SteppingClock>,
    armed: Arc<Mutex<Vec<Duration>>>,
    monotonic_readings: Arc<AtomicUsize>,
}

impl Clock for RecordedClock {
    fn monotonic(&self) -> Duration {
        self.monotonic_readings.fetch_add(1, Ordering::Relaxed);
        self.clock.monotonic()
    }

    fn wall(&self) -> std::time::SystemTime {
        self.clock.wall()
    }

    fn arm(
        &self,
        schedule: Schedule,
        callback: TimerCallback,
    ) -> Result<Arc<dyn Timer>, ProgrammerError> {
        let (Schedule::Once(delay) | Schedule::Every(delay)) = schedule;
        self.armed.lock().expect("timer history").push(delay);
        self.clock.arm(schedule, callback)
    }

    fn activity(&self) -> Option<Arc<crate::testing::Activity>> {
        self.clock.activity()
    }
}

/// Construction controls shared by a scripted core and its bounded-range twins.
#[derive(Debug, Default)]
#[non_exhaustive]
pub(crate) struct PeerOptions {
    pub(crate) limits: Option<RouterLimitsOptions>,
    pub(crate) last_call_id: Option<u32>,
}

impl Peer {
    pub(crate) fn new(side: RouterSide, limits: &RouterLimitsOptions) -> Self {
        Self::with_options(
            side,
            &PeerOptions {
                limits: Some(limits.clone()),
                ..PeerOptions::default()
            },
        )
        .expect("a core on valid limits")
    }

    pub(crate) fn with_options(
        side: RouterSide,
        options: &PeerOptions,
    ) -> Result<Self, ProgrammerError> {
        let pending = options.last_call_id.map_or_else(
            || Ok(PendingCalls::new(side)),
            |last| PendingCalls::bounded(side, last),
        )?;
        let clock = SteppingClock::new(instants::new_year());
        let armed = Arc::default();
        let monotonic_readings = Arc::default();
        let shared: SharedClock = Arc::new(RecordedClock {
            clock: Arc::clone(&clock),
            armed: Arc::clone(&armed),
            monotonic_readings: Arc::clone(&monotonic_readings),
        });
        let runtime =
            crate::runtime::platform::runtime_of(None, "a test's core").expect("a runtime");
        let limits = limits_of(&options.limits.clone().unwrap_or_default())?;
        let owner = Owner::spawn((&runtime, &shared), |owner| State {
            core: Core {
                pending,
                ..Core::new(owner, (side, limits, Arc::clone(&shared), None))
            },
            tokens: BTreeMap::new(),
            token: None,
            sending: VecDeque::new(),
            on_transmit: None,
            session: None,
            reader: None,
            on_trace: None,
            schemes: Vec::new(),
            destination: None,
            destination_of: None,
            held: Vec::new(),
            sent: Vec::new(),
            reports: Vec::new(),
            before: Vec::new(),
            before_sent: Vec::new(),
            undone: Vec::new(),
            notifications: Vec::new(),
            credits: Vec::new(),
            cancels: Vec::new(),
            answers: Vec::new(),
            unpaired: Vec::new(),
            traces: Vec::new(),
            activity: Vec::new(),
            takes_notifications: false,
            sends_notifications: false,
            takes_unpaired: false,
            two_way: true,
            one_way: Vec::new(),
            two_way_asked: Mutex::new(Vec::new()),
            closed: Vec::new(),
        });
        Ok(Self {
            clock,
            owner,
            armed,
            monotonic_readings,
        })
    }

    pub(crate) fn armed(&self) -> Vec<Duration> {
        self.armed.lock().expect("timer history").clone()
    }

    pub(crate) fn monotonic_readings(&self) -> usize {
        self.monotonic_readings.load(Ordering::Relaxed)
    }

    pub(crate) fn send(&self, (envelope, handle): (Envelope, ConnectionHandle)) -> Completion<()> {
        let (reply, answer) = oneshot::channel();
        self.owner.offer(Box::new(move |state| {
            let mut options = router_core::Deliver::to(&handle);
            options.then = Some(Box::new(move |_, outcome| {
                reply.send(outcome).ok();
            }));
            router_core::deliver(state, (envelope, options));
        }));
        answer
    }

    pub(crate) fn respond(
        &self,
        (answer, call): (RouterAnswer, crate::router::types::CallAddress),
    ) -> Completion<()> {
        let (reply, response) = oneshot::channel();
        self.owner.offer(Box::new(move |state| {
            let id = state.core.draw_id();
            let dispatch = Arc::new(Dispatch {
                id,
                connection_handle: Arc::clone(&call.connection_handle),
                header: scripted_header(call.call_id),
                handler: Mutex::new(None),
                session: Mutex::new(None),
                presented: Mutex::new(None),
                answered: Mutex::new(None),
                caller_address: None,
                origin: (None, None),
                run: crate::router::parts::ResolverRun::default(),
                is_failed_answered: std::sync::atomic::AtomicBool::new(false),
            });
            // * opened as a request dispatched opens it: a call abandoned on its call id forgotten
            state.core.answering.open(
                &call,
                Answering {
                    dispatched: id,
                    signal: Signal::new(),
                    run: crate::router::parts::ResolverRun::default(),
                    is_answered: false,
                    is_ended: false,
                    is_past_session: false,
                    receiving: None,
                    series: None,
                    started_at: Duration::ZERO,
                },
            );
            router_core::respond(
                state,
                (
                    answer,
                    dispatch,
                    Some(Box::new(move |_, outcome| {
                        reply.send(outcome).ok();
                    })),
                ),
            );
        }));
        response
    }

    pub(crate) fn request(
        &self,
        (payload, request): (Bytes, CoreRequest<State>),
    ) -> Completion<RouterResult> {
        let (reply, answer) = oneshot::channel();
        self.owner.offer(Box::new(move |state| {
            requester::request(
                state,
                (
                    payload,
                    request,
                    Box::new(move |outcome| {
                        reply.send(outcome).ok();
                    }),
                ),
            );
        }));
        answer
    }

    pub(crate) fn receive(&self, (envelope, handle): (Envelope, ConnectionHandle)) {
        self.owner.offer(Box::new(move |state| {
            router_core::receive(
                state,
                (
                    TransportMessage {
                        data: scripted::bytes_of(&envelope),
                        ..TransportMessage::default()
                    },
                    &handle,
                ),
            );
        }));
    }

    pub(crate) async fn settle(&self) {
        self.clock.settle().await;
    }

    pub(crate) async fn sent(&self) -> Vec<(ConnectionHandle, Envelope)> {
        self.owner
            .run(|state| state.sent.clone())
            .await
            .expect("the port lives")
    }
}

pub(crate) fn scripted_header(call_id: u32) -> crate::envelope::RequestHeader {
    crate::envelope::RequestHeader {
        call_id,
        service_id: 2,
        procedure_id: 1,
        destination_id: None,
        opens_subscription: false,
        paced: false,
        total: None,
        credential: None,
    }
}

pub(crate) fn request_of(handle: &str) -> CoreRequest<State> {
    CoreRequest {
        connection_handle: Arc::from(handle),
        credential: None,
        on_drawn: None,
        on_call_id: None,
        on_sent: None,
        opens_subscription: false,
        paced: false,
        options: crate::router::types::ResolvedRequestOptions::new(Duration::from_secs(1)),
        procedure: crate::testing::pair::echo().address(),
        maximum_payload_bytes: None,
        refusal: None,
        series: None,
        signal: None,
        transport_credential: None,
        waits: None,
    }
}

pub(crate) fn error_of(message: &str) -> RouterError {
    RouterError::Other(Arc::new(std::io::Error::other(message.to_owned())))
}

pub(crate) async fn completed<T>(answer: Completion<T>) -> Result<T, CallError> {
    crate::testing::patience(Duration::from_secs(10), answer)
        .await
        .expect("the operation settles")
        .expect("the port replies")
}
