//! One WebSocket connection, either end's, as the C# side's `WebSocketConnection` holds it: what
//! goes out on it, in order, one message at a time; what comes in, each message whole and bounded;
//! and its close — the peer's answered at once, this side's waited for within its timeout, then
//! dropped.
//!
//! One task owns it, its socket and its timers' word among it: what the side asks of it comes by
//! its [`Commands`], and what it hears goes to its [`ConnectionHooks`], called within that task's
//! turn. Its socket is read through its [`Meter`], which judges each frame at its head. A verdict,
//! the meter's or tungstenite's, fails it (RFC 6455 §7.1.7): its close is sent here, its writing
//! ended, and what comes after is read raw and dropped to the peer's end, or to the close timeout,
//! then the socket is dropped, its close unclean whatever the peer answers.

use core::fmt;
use core::future::poll_fn;
use core::pin::Pin;
use core::task::{Context, Poll};
use core::time::Duration;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use bytes::{Buf, Bytes};
use futures_util::{Sink, Stream};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::WebSocketStream;
use tungstenite::error::{CapacityError, Error as WsError, ProtocolError};
use tungstenite::protocol::frame::CloseFrame;
use tungstenite::protocol::frame::coding::{CloseCode, Control, OpCode};
use tungstenite::protocol::{Message, Role, WebSocketConfig};

use crate::failures::failure::byte_count_of;
use crate::runtime::clock::{Schedule, SharedClock, Timer};
use crate::runtime::duration::NEVER;
use crate::runtime::lock::locked;
use crate::transport::server_bounds::{SendPace, SendPaceHooks, SendPaceOptions};
use crate::websocket::frame::{
    ABNORMAL_CLOSURE, GOING_AWAY, INVALID_FRAME_PAYLOAD_DATA, MESSAGE_TOO_BIG, NO_STATUS_RECEIVED,
    NORMAL_CLOSURE, POLICY_VIOLATION, PROTOCOL_ERROR, TRY_AGAIN_LATER,
};
use crate::websocket::frame_meter::{Meter, MeterVerdict, Verdict};
use crate::websocket::message_budget::{Outside, Partway};

#[cfg(test)]
mod tests;

/// How long, by default, a close this side begins waits for its peer's answer before the socket is
/// dropped: 5 seconds.
pub const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

/// The largest message by default: a router's largest envelope by default (spec 15.3).
pub const MAXIMUM_MESSAGE_BYTES: u64 = 16_778_240;

// the reason tungstenite gives the 1002 it reads a peer's close of a status no end sends as
const REWRITTEN: &str = "Protocol violation";

// what a failed connection reads at once of its socket, and drops
const DRAINED_BYTES: usize = 16_384;

/// A socket a connection runs over: one it can drop at once, with no closing handshake, its peer
/// reset (RFC 6455 §7.1.7).
pub(crate) trait Wire: AsyncRead + AsyncWrite + Unpin + Send + 'static {
    /// Readies its drop: once dropped, its peer is reset rather than ended.
    fn abort(&self) {}

    /// Ready once its socket ended, its peer's FIN or a reset, seen without reading it; pending
    /// while it holds bytes to read, which keep that end behind them. A socket that cannot tell
    /// never ends here.
    fn poll_ended(&self, _context: &mut Context<'_>) -> Poll<()> {
        Poll::Pending
    }
}

impl Wire for tokio::net::TcpStream {
    fn abort(&self) {
        // a socket that takes no linger is dropped as it would be
        socket2::SockRef::from(self)
            .set_linger(Some(Duration::ZERO))
            .ok();
    }

    fn poll_ended(&self, context: &mut Context<'_>) -> Poll<()> {
        ended_of(self, context)
    }
}

/// Ready once `socket` ended, by a peek of one byte, which takes nothing from it: its FIN or a
/// reset, with no byte before it.
pub(crate) fn ended_of(socket: &tokio::net::TcpStream, context: &mut Context<'_>) -> Poll<()> {
    let mut byte = [0_u8; 1];
    let mut buffer = ReadBuf::new(&mut byte);

    match socket.poll_peek(context, &mut buffer) {
        Poll::Ready(Ok(0) | Err(_)) => Poll::Ready(()),
        // ! a byte waits, its end behind it if it came: nothing wakes for it, or its owner would
        // spin on a socket that stays readable
        Poll::Ready(Ok(_)) | Poll::Pending => Poll::Pending,
    }
}

#[cfg(test)]
impl Wire for tokio::io::DuplexStream {}

/// What a connection holds what waits for its socket to, a server's (spec 15.12): its bound, and
/// its pace past its grace, 0 holding none.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Pacing {
    pub(crate) maximum_unsent_bytes: u64,
    pub(crate) pace: SendPaceOptions,
}

/// What a connection reads and closes within, and what holds what waits for its socket.
#[derive(Clone)]
pub(crate) struct ConnectionBounds {
    /// The largest message it reads, and the largest frame.
    pub(crate) maximum_message_bytes: u64,
    /// How long a close this side begins waits for its peer; [`NEVER`] waits without end.
    pub(crate) close_timeout: Duration,
    /// What holds what waits for its socket, a server's; none, nothing does.
    pub(crate) pacing: Option<Pacing>,
    /// The platform's clock, which its close timeout and its pace run on.
    pub(crate) platform: SharedClock,
}

/// What a connection tells of itself, within its task's turn.
pub(crate) struct ConnectionHooks {
    /// A message whole: its bytes, and whether it came as text.
    pub(crate) deliver: Box<dyn FnMut(Bytes, bool) + Send>,
    /// A pong read, and the data it carries: its heartbeat's, which takes its ping's echo alone.
    pub(crate) answered: Box<dyn FnMut(Bytes) + Send>,
}

/// How a connection ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Ended {
    /// The status its peer's close carried: 1005 for one with none, 1006 for no close at all.
    pub(crate) code: u16,
    /// Whether this side ended it of its own: dropped behind a bound, failed, or dropped past its
    /// close timeout. Its close is unclean, whatever the peer answered.
    pub(crate) is_ended_here: bool,
    /// What failed it: a message past its bound, one that is no UTF-8, a protocol error, why it
    /// was dropped behind a bound; none when it ended as a connection does.
    pub(crate) failure: Option<Failed>,
}

impl Ended {
    /// Whether it closed by its peer's own word: a close of 1000, nothing failing it.
    pub(crate) fn is_clean(&self) -> bool {
        self.code == NORMAL_CLOSURE && !self.is_ended_here
    }
}

/// What failed a connection, as its side reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Failed {
    /// A message past its bound, which it was failed with 1009 for.
    TooBig(u64),
    /// Its peer broke the protocol, which it was failed with 1002 for, in tungstenite's words.
    Protocol(String),
    /// A text message, or a close's reason, that is no UTF-8, which it was failed with 1007 for,
    /// in tungstenite's words (spec 15.3).
    InvalidPayload(String),
    /// Dropped behind a bound of its pace, and why, naming the bound and its value.
    Dropped(String),
    /// A message past `maximumMessageFrames`, which it was failed with 1008 for.
    TooManyFrames(u64),
    /// A message that came too slowly, which it was failed with 1008 for, and why, naming the
    /// rate's bounds.
    Slow(String),
    /// Cast off by its server's `messageBytesBudget`, of this many bytes, which it was failed
    /// with 1013 for.
    CastOff(u64),
}

enum Command {
    Send(Bytes),
    Ping(Bytes),
    Close(u16),
    Drop,
    Resume,
    Outside(Outside),
}

// what the side and the connection's task share
struct Shared {
    unsent: AtomicU64,
    paused: AtomicBool,
    is_closing: AtomicBool,
    is_ended: AtomicBool,
    dropped: Mutex<Option<String>>,
    // its message partway's clock, a server's, which its router's pause stops
    partway: Option<Arc<Partway>>,
}

impl Shared {
    // `length` more held for its socket, judged and added at once, so senders that cross take no
    // more than `maximum` between them; false, nothing held, past it
    fn hold(&self, (length, maximum): (u64, u64)) -> bool {
        self.unsent
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |held| {
                held.checked_add(length).filter(|after| *after <= maximum)
            })
            .is_ok()
    }

    // `length` held no more: never below none, its end having let go of everything
    fn release(&self, length: u64) {
        self.unsent
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |held| {
                Some(held.saturating_sub(length))
            })
            .ok();
    }
}

/// What the side asks of a connection: each takes effect as it is made, carried out by its task.
#[derive(Clone)]
pub(crate) struct Commands {
    sender: mpsc::UnboundedSender<Command>,
    shared: Arc<Shared>,
    pacing: Option<Pacing>,
    pace: Option<SendPace>,
    ended: watch::Receiver<bool>,
}

impl fmt::Debug for Commands {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Commands")
            .field("unsent", &self.unsent_bytes())
            .finish_non_exhaustive()
    }
}

impl Commands {
    /// Sends `bytes`, behind what was sent before: nothing once the connection ended or is ending;
    /// held to its pace and its bound, when it has one: what would take what waits past its bound
    /// drops the connection, and goes nowhere.
    pub(crate) fn send(&self, bytes: Bytes) {
        if self.shared.is_ended.load(Ordering::SeqCst) {
            return;
        }

        let length = u64::try_from(bytes.len()).unwrap_or(u64::MAX);

        if let Some(pacing) = &self.pacing {
            // * what waits for the socket, held (spec 15.12): an envelope that would take it past
            // its bound drops the connection
            if !self.shared.hold((length, pacing.maximum_unsent_bytes)) {
                self.drop_behind(format!(
                    "what waits for its socket would pass maximumUnsentBytes, {}",
                    byte_count_of(pacing.maximum_unsent_bytes)
                ));

                return;
            }

            if let Some(pace) = &self.pace {
                pace.hand(length);
            }
        }

        if self.sender.send(Command::Send(bytes)).is_err() && self.pacing.is_some() {
            self.shared.release(length);
        }
    }

    /// Pings its peer with `data`, ahead of what it holds unsent, behind the message under way and
    /// what its socket holds (spec 15.3), unless it closes.
    pub(crate) fn ping(&self, data: Bytes) {
        self.sender.send(Command::Ping(data)).ok();
    }

    /// Drops it at once, its close unclean, no error told: its heartbeat's word.
    pub(crate) fn drop_now(&self) {
        self.sender.send(Command::Drop).ok();
    }

    /// Closes it with `code`, behind what was sent before it, then waits for its peer's answer
    /// within its close timeout; nothing once it ended or is ending.
    pub(crate) fn close(&self, code: u16) {
        self.sender.send(Command::Close(code)).ok();
    }

    // drops it behind a bound, `why` naming it; the first why alone is kept
    fn drop_behind(&self, why: String) {
        {
            let mut dropped = locked(&self.shared.dropped);

            if dropped.is_some() || self.shared.is_ended.load(Ordering::SeqCst) {
                return;
            }

            *dropped = Some(why);
        }

        if let Some(pace) = &self.pace {
            pace.stop();
        }

        self.sender.send(Command::Drop).ok();
    }

    /// Whether the connection can ping or be dropped for an unanswered ping.
    pub(crate) fn is_open(&self) -> bool {
        !self.shared.is_closing.load(Ordering::SeqCst)
            && !self.shared.is_ended.load(Ordering::SeqCst)
    }

    /// Reads no message more, its router behind (spec 15.12): what its socket holds stays there,
    /// until a resume. Nothing once it closes, which reads on. It takes no lock.
    pub(crate) fn pause(&self) {
        if !self.shared.paused.swap(true, Ordering::SeqCst)
            && let Some(partway) = &self.shared.partway
        {
            partway.pause();
        }
    }

    /// Reads again, from its task's own step, never within this call.
    pub(crate) fn resume(&self) {
        if self.shared.paused.swap(false, Ordering::SeqCst) {
            if let Some(partway) = &self.shared.partway {
                partway.resume();
            }

            self.sender.send(Command::Resume).ok();
        }
    }

    /// What waits for its socket right now, in bytes, a server's: what it was handed and the
    /// socket has not taken yet.
    pub(crate) fn unsent_bytes(&self) -> u64 {
        self.shared.unsent.load(Ordering::SeqCst)
    }

    /// Settles once it ended.
    pub(crate) async fn ended(&self) {
        let mut ended = self.ended.clone();

        ended.wait_for(|is_ended| *is_ended).await.ok();
    }
}

// where its close stands
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Closing {
    // open
    No,
    // this side's close sent, or queued, reading on to the peer's
    ByUs,
    // failed with its status: what comes is read raw and dropped, to the peer's end or the timeout
    Failing,
    // failing, its close gone and its write side shut
    FailingShut,
}

// where its writing stands
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Writing {
    // nothing handed waits for its flush
    Idle,
    // what was handed is being flushed
    Flushing,
    // its socket went as something went out: it takes nothing more
    Broken,
}

// A pong tungstenite leaves to Bead after handing it our close.
struct ClosingPong {
    close_handed: bool,
    masks: bool,
    owed: Option<Bytes>,
    writing: Bytes,
    flushing: bool,
}

/// One connection, owned by the task that runs it.
pub(crate) struct Connection<S: Wire> {
    socket: WebSocketStream<Meter<S>>,
    receiver: mpsc::UnboundedReceiver<Command>,
    shared: Arc<Shared>,
    pace: Option<SendPace>,
    bounds: ConnectionBounds,
    ended: watch::Sender<bool>,
    // what waits to be handed to the socket, and what was handed and not flushed yet
    queue: VecDeque<(Message, u64)>,
    in_flight: u64,
    writing: Writing,
    closing: Closing,
    pong: ClosingPong,
    // the status its peer's close carried, once it came, and whether its socket gave its last
    peer_code: Option<u16>,
    is_done: bool,
    // whether its side let go of it, so its commands are heard no more
    is_unheard: bool,
    failure: Option<Failed>,
    is_ended_here: bool,
    // its close timeout's word, once armed
    timer: Option<Arc<dyn Timer>>,
    timed_out: Option<oneshot::Receiver<()>>,
}

impl<S: Wire> fmt::Debug for Connection<S> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Connection")
            .field("closing", &self.closing)
            .finish_non_exhaustive()
    }
}

// what one step of its task met
enum Step {
    Command(Option<Command>),
    Written(Result<u64, WsError>),
    Read(Option<Result<Message, WsError>>),
    // its meter's verdict, drawn behind a message its router paused on
    Judged(Verdict),
    Drained(bool),
    TimedOut,
}

impl<S: Wire> Connection<S> {
    /// A connection over `meter`'s socket, its upgrade done and what came past its head in the
    /// meter, within `bounds`, and what the side asks of it by.
    pub(crate) async fn open(
        meter: Meter<S>,
        (role, bounds): (Role, ConnectionBounds),
    ) -> (Self, Commands) {
        let config = config_of(
            bounds.maximum_message_bytes,
            bounds.pacing.map(|pacing| pacing.maximum_unsent_bytes),
        );
        let socket = WebSocketStream::from_raw_socket(meter, role, Some(config)).await;

        Self::over(socket, bounds)
    }

    /// A connection over `socket`, its upgrade done by tungstenite under [`config_of`]'s config,
    /// within `bounds`, and what the side asks of it by.
    pub(crate) fn over(
        socket: WebSocketStream<Meter<S>>,
        bounds: ConnectionBounds,
    ) -> (Self, Commands) {
        let (sender, receiver) = mpsc::unbounded_channel();
        let (ended, watched) = watch::channel(false);
        let shared = Arc::new(Shared {
            unsent: AtomicU64::new(0),
            paused: AtomicBool::new(false),
            is_closing: AtomicBool::new(false),
            is_ended: AtomicBool::new(false),
            dropped: Mutex::new(None),
            partway: socket.get_ref().partway(),
        });
        // * what comes from outside its reads, a cast-off or its rate's timer, judged in its turn;
        // a weak sender, so its side letting it go still ends it
        let outside = sender.downgrade();

        socket.get_ref().on_outside(Box::new(move |came| {
            if let Some(sender) = outside.upgrade() {
                sender.send(Command::Outside(came)).ok();
            }
        }));

        let pacing = bounds.pacing;
        let pace = pacing.map(|pacing| {
            let unsent = Arc::downgrade(&shared);
            let late = Arc::downgrade(&shared);
            let dropping = sender.downgrade();

            SendPace::new(
                SendPaceHooks {
                    queue: None,
                    unsent: Box::new(move || {
                        unsent
                            .upgrade()
                            .map_or(0, |shared| shared.unsent.load(Ordering::SeqCst))
                    }),
                    // what waits past its deadline drops the connection, but one dropped, ended
                    // or gone already
                    late: Box::new(move || {
                        let (Some(shared), Some(sender)) = (late.upgrade(), dropping.upgrade())
                        else {
                            return;
                        };
                        {
                            let mut dropped = locked(&shared.dropped);

                            if dropped.is_some()
                                || shared.is_ended.load(Ordering::SeqCst)
                                || shared.unsent.load(Ordering::SeqCst) == 0
                            {
                                return;
                            }

                            *dropped = Some(crate::transport::server_bounds::late_of(&pacing.pace));
                        }

                        sender.send(Command::Drop).ok();
                    }),
                },
                (pacing.pace, Arc::clone(&bounds.platform)),
            )
        });
        let commands = Commands {
            sender,
            shared: Arc::clone(&shared),
            pacing,
            pace: pace.clone(),
            ended: watched,
        };
        let masks = !socket.get_ref().peer_masks();
        let connection = Self {
            socket,
            receiver,
            shared,
            pace,
            bounds,
            ended,
            queue: VecDeque::new(),
            in_flight: 0,
            writing: Writing::Idle,
            closing: Closing::No,
            pong: ClosingPong {
                close_handed: false,
                masks,
                owed: None,
                writing: Bytes::new(),
                flushing: false,
            },
            peer_code: None,
            is_done: false,
            is_unheard: false,
            failure: None,
            is_ended_here: false,
            timer: None,
            timed_out: None,
        };

        (connection, commands)
    }

    /// Runs it to its end, telling `hooks` what it hears; the socket is dropped as it returns,
    /// reset when this side ended it of its own.
    pub(crate) async fn run(mut self, mut hooks: ConnectionHooks) -> Ended {
        while !self.is_done {
            let step = poll_fn(|context| self.poll_step(context)).await;

            self.take(step, &mut hooks);
        }

        self.end()
    }

    fn poll_step(&mut self, context: &mut Context<'_>) -> Poll<Step> {
        if !self.is_unheard
            && let Poll::Ready(command) = self.receiver.poll_recv(context)
        {
            return Poll::Ready(Step::Command(command));
        }

        if let Some(timed_out) = self.timed_out.as_mut()
            && Pin::new(timed_out).poll(context).is_ready()
        {
            self.timed_out = None;

            return Poll::Ready(Step::TimedOut);
        }

        if self.writing != Writing::Broken
            && let Poll::Ready(written) = self.poll_write(context)
        {
            return Poll::Ready(Step::Written(written));
        }

        match self.closing {
            Closing::Failing | Closing::FailingShut => {
                // * its failing close flushed, its write side shut: a peer that waits on the
                // server's end of TCP (RFC 6455 §7.1.1) ends its own, which the drain reads
                if self.closing == Closing::Failing
                    && self.queue.is_empty()
                    && self.writing != Writing::Flushing
                    && Pin::new(self.socket.get_mut())
                        .poll_shutdown(context)
                        .is_ready()
                {
                    self.closing = Closing::FailingShut;
                }

                let mut drained = [0_u8; DRAINED_BYTES];
                let mut buffer = ReadBuf::new(&mut drained);

                match Pin::new(self.socket.get_mut()).poll_read(context, &mut buffer) {
                    Poll::Ready(Ok(())) => Poll::Ready(Step::Drained(!buffer.filled().is_empty())),
                    Poll::Ready(Err(_)) => Poll::Ready(Step::Drained(false)),
                    Poll::Pending => Poll::Pending,
                }
            }
            // * no message read while its router paused it but once this side closes, which
            // reads on to its peer's close (spec 15.12); a verdict its meter drew behind the
            // message paused on fails it at once (spec 15.3), and its socket's end, seen without
            // reading it, ends it at once, what it held dropped with it
            Closing::No if self.shared.paused.load(Ordering::SeqCst) => {
                if let Some(verdict) = self.socket.get_ref().verdict() {
                    return Poll::Ready(Step::Judged(verdict.clone()));
                }

                self.socket
                    .get_ref()
                    .poll_ended(context)
                    .map(|()| Step::Read(None))
            }
            Closing::No | Closing::ByUs => self.poll_read(context),
        }
    }

    fn poll_read(&mut self, context: &mut Context<'_>) -> Poll<Step> {
        // ! tungstenite's read after the peer's close can end the connection with writes pending
        if self.peer_code.is_some() && self.writing == Writing::Flushing {
            return Poll::Pending;
        }

        if (self.peer_code.is_some() || !self.pong.writing.is_empty() || self.pong.flushing)
            && self.poll_pong(context).is_pending()
        {
            return Poll::Pending;
        }

        self.socket.get_mut().hold_close(!self.queue.is_empty());
        let read = Pin::new(&mut self.socket).poll_next(context);
        if self.socket.get_ref().is_close_waiting() && self.closing == Closing::No {
            self.closing = Closing::ByUs;
            self.arm_close_timeout();
            // The timer has not been polled by this turn's poll_step.
            context.waker().wake_by_ref();
        }

        if read.is_pending() && self.poll_pong(context).is_pending() {
            return Poll::Pending;
        }

        read.map(Step::Read)
    }

    // A pong goes once the peer has no more to read, or once we read its close. The socket must
    // finish that frame before tungstenite can write to it or end it on its next read.
    fn poll_pong(&mut self, context: &mut Context<'_>) -> Poll<()> {
        if self.closing != Closing::ByUs || self.writing != Writing::Idle {
            return Poll::Ready(());
        }

        if self.pong.writing.is_empty()
            && !self.pong.flushing
            && let Some(owed) = self.pong.owed.take()
            && let Ok(frame) = crate::websocket::frame::frame_of(
                OpCode::Control(Control::Pong),
                (owed, self.pong.masks),
            )
        {
            self.pong.writing = Bytes::from(frame);
        }

        while !self.pong.writing.is_empty() {
            match Pin::new(self.socket.get_mut()).poll_write(context, &self.pong.writing) {
                Poll::Ready(Ok(taken)) if taken > 0 => {
                    self.pong.writing.advance(taken);
                    self.pong.flushing = true;
                }
                Poll::Ready(Ok(_) | Err(_)) => {
                    self.pong.writing = Bytes::new();
                    self.pong.flushing = false;
                }
                Poll::Pending => return Poll::Pending,
            }
        }

        if self.pong.flushing
            && Pin::new(self.socket.get_mut())
                .poll_flush(context)
                .is_pending()
        {
            return Poll::Pending;
        }

        self.pong.flushing = false;
        Poll::Ready(())
    }

    // hands what waits to the socket, one message after another, and flushes it: what it flushed
    // is what the socket took
    fn poll_write(&mut self, context: &mut Context<'_>) -> Poll<Result<u64, WsError>> {
        while !self.queue.is_empty() {
            match Pin::new(&mut self.socket).poll_ready(context) {
                Poll::Ready(Ok(())) => {}
                Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                Poll::Pending => break,
            }

            let Some((message, length)) = self.queue.pop_front() else {
                break;
            };

            self.in_flight = self.in_flight.saturating_add(length);
            self.writing = Writing::Flushing;

            let is_close = matches!(message, Message::Close(_));
            if let Err(error) = Pin::new(&mut self.socket).start_send(message) {
                return Poll::Ready(Err(error));
            }
            self.pong.close_handed |= is_close;
        }

        if self.writing != Writing::Flushing {
            return Poll::Pending;
        }

        Pin::new(&mut self.socket)
            .poll_flush(context)
            .map(|flushed| {
                self.writing = Writing::Idle;

                flushed.map(|()| core::mem::take(&mut self.in_flight))
            })
    }

    fn take(&mut self, step: Step, hooks: &mut ConnectionHooks) {
        match step {
            Step::Command(Some(command)) => self.command(command),
            // its side let it go: it goes, as a stop's
            Step::Command(None) => {
                self.is_unheard = true;
                self.close(GOING_AWAY);
            }
            Step::Written(Ok(taken)) => self.taken(taken),
            // * its write buffer full of pongs to a peer that reads nothing but pings: what waits
            // for its socket passed its bound (spec 15.12)
            Step::Written(Err(WsError::WriteBufferFull(_))) => {
                let held = self
                    .bounds
                    .pacing
                    .map_or(u64::MAX, |pacing| pacing.maximum_unsent_bytes);

                self.failure.get_or_insert_with(|| {
                    Failed::Dropped(format!(
                        "what waits for its socket passed maximumUnsentBytes, {}, its peer reading none of its pongs",
                        byte_count_of(held)
                    ))
                });
                self.is_ended_here = true;
                self.is_done = true;
            }
            Step::Written(Err(_)) => {
                // ! a socket that went as this went out takes nothing more: its read says the rest
                self.writing = Writing::Broken;
                let in_flight = core::mem::take(&mut self.in_flight);

                self.taken(in_flight);
                self.queue.clear();
                self.shared.unsent.store(0, Ordering::SeqCst);
            }
            Step::Read(read) => self.read(read, hooks),
            Step::Judged(verdict) => self.fail(failed_of(verdict)),
            Step::Drained(true) => {}
            Step::Drained(false) => self.is_done = true,
            Step::TimedOut => {
                // ! marked before it ends: this side's own drop, no error
                self.is_ended_here |= self.peer_code.is_none();
                if !self.is_ended_here {
                    self.socket.get_ref().abort();
                }
                self.is_done = true;
            }
        }
    }

    fn command(&mut self, command: Command) {
        match command {
            Command::Send(bytes) => {
                let length = u64::try_from(bytes.len()).unwrap_or(u64::MAX);

                if self.closing == Closing::No && self.writing != Writing::Broken {
                    self.queue.push_back((Message::Binary(bytes), length));
                } else {
                    self.taken(length);
                }
            }
            // * ahead of what waits, as .NET's keep-alive sends its own between messages
            Command::Ping(data) => {
                if self.closing == Closing::No && self.writing != Writing::Broken {
                    self.queue.push_front((Message::Ping(data), 0));
                }
            }
            Command::Close(code) => self.close(code),
            Command::Drop => {
                let why = locked(&self.shared.dropped).clone();

                if let Some(why) = why {
                    self.failure.get_or_insert(Failed::Dropped(why));
                }

                self.is_ended_here = true;
                self.is_done = true;
            }
            // its read's gate opened: its next step reads, its rate's clock running again
            Command::Resume => self.socket.get_mut().resumed(),
            Command::Outside(Outside::CastOff) => {
                if let Some(verdict) = self.socket.get_mut().judge_cast_off() {
                    self.fail(failed_of(verdict));
                }
            }
            Command::Outside(Outside::Late) => {
                if let Some(verdict) = self.socket.get_mut().judge_late() {
                    self.fail(failed_of(verdict));
                }
            }
        }
    }

    // what the socket took: what waits is less
    fn taken(&self, bytes: u64) {
        if self.pace.is_some() {
            self.shared.release(bytes);
        }
    }

    // a close sent behind what was sent before it, the peer's answer waited for within the close
    // timeout; nothing once it closes already
    fn close(&mut self, code: u16) {
        if self.closing != Closing::No {
            return;
        }

        self.closing = Closing::ByUs;
        self.queue.push_back((close_of(code), 0));
        self.arm_close_timeout();
    }

    // fails it with `code`: its close sent, what comes read raw and dropped, its meter's charge
    // released
    fn fail(&mut self, (code, failed): (u16, Failed)) {
        self.failure.get_or_insert(failed);
        self.is_ended_here = true;
        self.socket.get_mut().stop();

        if self.closing == Closing::No {
            self.queue.push_back((close_of(code), 0));
            self.arm_close_timeout();
        }

        self.closing = Closing::Failing;
    }

    // its close timeout armed on the platform's clock, which bounds the platform's own close
    // against a peer that does not answer; never, none
    fn arm_close_timeout(&mut self) {
        self.shared.is_closing.store(true, Ordering::SeqCst);

        if self.bounds.close_timeout == NEVER || self.timer.is_some() {
            return;
        }

        let (woken, wait) = oneshot::channel::<()>();
        let mut woken = Some(woken);
        let armed = self.bounds.platform.arm(
            Schedule::Once(self.bounds.close_timeout),
            Box::new(move || {
                if let Some(woken) = woken.take() {
                    woken.send(()).ok();
                }
            }),
        );

        if let Ok(timer) = armed {
            self.timer = Some(timer);
            self.timed_out = Some(wait);
        }
    }

    fn read(&mut self, read: Option<Result<Message, WsError>>, hooks: &mut ConnectionHooks) {
        match read {
            Some(Ok(Message::Binary(bytes))) => {
                if self.closing == Closing::No {
                    (hooks.deliver)(bytes, false);
                }
            }
            Some(Ok(Message::Text(text))) => {
                if self.closing == Closing::No {
                    (hooks.deliver)(Bytes::from(text), true);
                }
            }
            Some(Ok(Message::Pong(data))) => (hooks.answered)(data),
            Some(Ok(Message::Ping(data))) => {
                // tungstenite answers by itself until it takes this side's close
                if self.pong.close_handed && self.peer_code.is_none() {
                    self.pong.owed = Some(data);
                }
            }
            Some(Ok(Message::Frame(_))) => {}
            // * its answer flushed by its next read, which ends it
            Some(Ok(Message::Close(frame))) => {
                if self.closing == Closing::No {
                    self.closing = Closing::ByUs;
                    self.arm_close_timeout();
                }

                // ! tungstenite reads a status no end sends, 1005 or 1006 say, as its own 1002 of a
                // fixed reason, and answers it so: the peer broke the protocol (RFC 6455 §7.4.1)
                if frame.as_ref().is_some_and(|frame| {
                    u16::from(frame.code) == PROTOCOL_ERROR && frame.reason.as_str() == REWRITTEN
                }) {
                    self.failure.get_or_insert_with(|| {
                        Failed::Protocol(
                            "its peer's close carried a status no end sends".to_owned(),
                        )
                    });
                }

                self.peer_code =
                    Some(frame.map_or(NO_STATUS_RECEIVED, |frame| u16::from(frame.code)));
            }
            // * its meter's verdict, which it hands tungstenite as an error of its socket
            Some(Err(WsError::Io(_))) if self.socket.get_ref().verdict().is_some() => {
                if let Some(verdict) = self.socket.get_ref().verdict().cloned() {
                    self.fail(failed_of(verdict));
                }
            }
            None
            | Some(Err(
                WsError::ConnectionClosed
                | WsError::AlreadyClosed
                | WsError::Io(_)
                | WsError::Protocol(ProtocolError::ResetWithoutClosingHandshake),
            )) => self.is_done = true,
            Some(Err(WsError::Capacity(
                CapacityError::MessageTooLong { .. } | CapacityError::TooManyHeaders,
            ))) => {
                self.fail((
                    MESSAGE_TOO_BIG,
                    Failed::TooBig(self.bounds.maximum_message_bytes),
                ));
            }
            // ! tungstenite raises one `Error::Utf8` for a text message and for a close's reason that
            // is no UTF-8, its close never answered, so both fail with 1007 (RFC 6455 §8.1, §7.4.1)
            Some(Err(error @ WsError::Utf8(_))) => {
                self.fail((
                    INVALID_FRAME_PAYLOAD_DATA,
                    Failed::InvalidPayload(error.to_string()),
                ));
            }
            Some(Err(error)) => self.fail((PROTOCOL_ERROR, Failed::Protocol(error.to_string()))),
        }
    }

    // its end, told once however it went: what waits on it settles, the socket dropped, reset when
    // this side ended it of its own
    fn end(mut self) -> Ended {
        self.shared.is_ended.store(true, Ordering::SeqCst);
        self.shared.unsent.store(0, Ordering::SeqCst);
        self.receiver.close();
        self.socket.get_mut().stop();

        if let Some(timer) = self.timer.take() {
            timer.cancel();
        }

        if let Some(pace) = &self.pace {
            pace.stop();
        }

        if self.is_ended_here {
            self.socket.get_ref().abort();
        }

        self.ended.send_replace(true);

        Ended {
            code: self.peer_code.unwrap_or(ABNORMAL_CLOSURE),
            is_ended_here: self.is_ended_here,
            failure: self.failure,
        }
    }
}

// tungstenite's write buffer, its default: what it holds before it writes to its socket
const WRITE_BUFFER_BYTES: usize = 128 * 1024;

// a frame's longest head, a client's masked (RFC 6455 §5.2), and a control frame's longest
const FRAME_HEAD_BYTES: usize = 14;
const CONTROL_FRAME_BYTES: usize = 125 + FRAME_HEAD_BYTES;

/// What tungstenite reads a connection under: no message nor frame past `maximum_message_bytes`, no
/// frame of a client's unmasked. A server's holds unwritten no more than its write buffer, the
/// largest message `maximum_unsent_bytes` lets go, and a control frame: what it holds of the
/// side's own at most, so past it only pongs to a peer that reads nothing, which wait the last
/// alone, and a message that comes then drops the connection (spec 15.12).
pub(crate) fn config_of(
    maximum_message_bytes: u64,
    maximum_unsent_bytes: Option<u64>,
) -> WebSocketConfig {
    let maximum = usize::try_from(maximum_message_bytes).unwrap_or(usize::MAX);
    let config = WebSocketConfig::default()
        .max_message_size(Some(maximum))
        .max_frame_size(Some(maximum))
        .write_buffer_size(WRITE_BUFFER_BYTES)
        .accept_unmasked_frames(false);

    maximum_unsent_bytes.map_or(config, |unsent| {
        config.max_write_buffer_size(write_bound_of(unsent))
    })
}

// what tungstenite holds unwritten at most under `maximum_unsent_bytes`: always past its write
// buffer, as tungstenite asserts
fn write_bound_of(maximum_unsent_bytes: u64) -> usize {
    WRITE_BUFFER_BYTES
        .saturating_add(usize::try_from(maximum_unsent_bytes).unwrap_or(usize::MAX))
        .saturating_add(FRAME_HEAD_BYTES)
        .saturating_add(CONTROL_FRAME_BYTES)
}

// the status a meter's verdict fails its connection with, and what failed it
fn failed_of(verdict: Verdict) -> (u16, Failed) {
    match verdict {
        Verdict::Head(MeterVerdict::TooBig(maximum)) => (MESSAGE_TOO_BIG, Failed::TooBig(maximum)),
        Verdict::Head(MeterVerdict::TooManyFrames(maximum)) => {
            (POLICY_VIOLATION, Failed::TooManyFrames(maximum))
        }
        Verdict::Head(MeterVerdict::Protocol(why)) => (
            PROTOCOL_ERROR,
            Failed::Protocol(format!("a frame head RFC 6455 forbids, {why}")),
        ),
        Verdict::Slow(why) => (POLICY_VIOLATION, Failed::Slow(why)),
        Verdict::CastOff(budget) => (TRY_AGAIN_LATER, Failed::CastOff(budget)),
    }
}

// a close frame of `code`, no reason
fn close_of(code: u16) -> Message {
    Message::Close(Some(CloseFrame {
        code: CloseCode::from(code),
        reason: tungstenite::Utf8Bytes::default(),
    }))
}
