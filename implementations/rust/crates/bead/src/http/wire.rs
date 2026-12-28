//! hyper's glue (decision 0049): a connection served by hyper's HTTP/1.1, its head bounded by
//! `headers_timeout` and the silence before its next one by `keep_alive_timeout` on hyper's timer,
//! the platform's; driven without its shutdown, so that the transport ends its socket itself: a head
//! that did not come in time answered 408, a socket whose answer went before its request's body was
//! whole closed in stages, any other let go. Under TLS,
//! its handshake first, within `headers_timeout` on the platform's clock, then HTTP/2 or HTTP/1.1 as
//! ALPN chose (RFC 7301), HTTP/2 by hyper's, its streams spawned through the platform; a request
//! HTTP refuses of its own resets its stream there, `PROTOCOL_ERROR`, writing nothing. An answer's
//! body is the transport's own, whole or handed on as it comes, cut where the transport cuts it.

use core::cell::{Cell, OnceCell};
use core::error::Error;
use core::fmt;
use core::future::{Future, poll_fn};
use core::pin::{Pin, pin};
use core::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use core::task::{Context, Poll, Waker};
use core::time::Duration;
use std::io;
use std::sync::{Arc, Mutex, OnceLock};

use bytes::{Buf, Bytes};
use hyper::body::{Body, Frame, Incoming, SizeHint};
use hyper::server::conn::{http1, http2};
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use rustls::ServerConfig;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc};
use tokio_rustls::TlsAcceptor;
use tokio_util::sync::CancellationToken;

use crate::net::linger::close_in_stages;
use crate::net::listening::{unless_cancelled, unmarked, within};
use crate::net::tls::H2;
use crate::router::types::BoxFuture;
use crate::runtime::clock::{HeadTimer, HyperTimer, Schedule, SharedClock, Timer};
use crate::runtime::lock::locked;
use crate::runtime::platform::{self, Handle};
use crate::screening::head::{MAXIMUM_HEAD_BYTES, MAXIMUM_HEAD_FIELDS, begins_head};
use crate::transport::server_bounds::{CHECK, LINGER, SendPace, SendQueue};

#[cfg(test)]
mod tests;

/// What an exchange's socket is cut with: an answer's body ended before its end, or an exchange
/// whose socket the transport drops before its head.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Cut;

impl fmt::Display for Cut {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("the exchange is cut")
    }
}

impl Error for Cut {}

/// What one socket's connection holds that its exchanges and its end read: whether its socket
/// still holds what was written to it, whether an answer went before its request's body was whole,
/// the heads read, the answers begun and the answers settled.
#[derive(Debug, Default)]
pub(crate) struct Flow {
    blocked: AtomicBool,
    // how often its socket was asked to flush: each time, no layer above it held a byte
    flushes: AtomicU64,
    is_http2: AtomicBool,
    lingers: AtomicBool,
    heads: AtomicU64,
    answered: AtomicU64,
    settled: AtomicU64,
    // told of each head read and each answer settled, which a session's idle span reads
    moved: Notify,
    stop: CancellationToken,
    abort: CancellationToken,
    // the paces its answers are held to, each until it judges nothing waits
    paces: Mutex<Vec<SendPace>>,
    // the answers it still holds, in the order it was handed them
    queue: Arc<SendQueue>,
    // over HTTP/1.1, what times its next head
    next_head: OnceLock<HeadTimer>,
    // an HTTP/2 stream's: the flow of its session, and the gate its body gives its pieces through
    session: Option<Arc<Self>>,
    gate: Mutex<Gate>,
}

// what an HTTP/2 stream's body gives its pieces through, one at a time
#[derive(Default)]
struct Gate {
    // whether a layer above the socket holds the last piece it gave
    is_held: bool,
    is_lost: bool,
    // the bytes of that piece until h2 takes them, let go as it is lost
    kept: Option<Bytes>,
    // its last piece went, which carries its end, and what tells that its bytes wait: until that piece is
    // written
    is_ending: bool,
    left: Option<Arc<AtomicU64>>,
    // what wakes its body, while hyper waits on it
    waker: Option<Waker>,
    // its answer under way, and what is told whether it was taken whole: as hyper lets its body go,
    // or sooner, as it is lost
    under_way: Option<UnderWay>,
    closed: Option<Closed>,
}

impl fmt::Debug for Gate {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Gate")
            .field("is_held", &self.is_held)
            .field("is_lost", &self.is_lost)
            .finish_non_exhaustive()
    }
}

// what a stream's body does next
enum Way {
    Open,
    Held,
    Lost,
}

/// A piece on its way over HTTP/2: dropped once h2 wrote its last byte, which lets the next one
/// through.
pub(crate) struct Through {
    stream: Arc<Flow>,
    length: usize,
    // whether hyper read its length, which it does once, as its body gives it
    is_measured: Cell<bool>,
    // ! empty until h2 takes it: hyper keeps this as long as its window is 0, and hears no body fail,
    // so its bytes stay in its stream's gate, where a loss lets them go
    bytes: OnceCell<Bytes>,
}

impl Through {
    // its bytes, out of its stream's gate, none where it was lost there
    fn taken(&self) -> &Bytes {
        self.bytes
            .get_or_init(|| locked(&self.stream.gate).kept.take().unwrap_or_default())
    }
}

impl Buf for Through {
    // ! h2 reads it first as its window opens, before it frames a byte. A piece lost by then has none,
    // so its client reads nothing of it before its reset: a body of its whole length would be taken for
    // the answer by a client that ends one at its `content-length`
    fn remaining(&self) -> usize {
        if self.is_measured.replace(true) {
            self.taken().len()
        } else {
            self.length
        }
    }

    fn chunk(&self) -> &[u8] {
        self.taken()
    }

    fn advance(&mut self, count: usize) {
        self.taken();

        if let Some(bytes) = self.bytes.get_mut() {
            bytes.advance(count.min(bytes.len()));
        }
    }
}

impl Drop for Through {
    fn drop(&mut self) {
        // ! before its body is woken: that body's end says that its bytes wait again
        drop(self.bytes.take());

        let (waker, kept, left) = {
            let mut gate = locked(&self.stream.gate);

            gate.is_held = false;

            let left = gate.is_ending.then(|| gate.left.take()).flatten();

            (gate.waker.take(), gate.kept.take(), left)
        };

        drop(kept);

        if let Some(left) = left {
            left.store(self.stream.flushes(), Ordering::SeqCst);
        }

        if let Some(waker) = waker {
            waker.wake();
        }
    }
}

/// What an answer's body hands hyper: its bytes, or over HTTP/2 a piece on its way.
pub(crate) enum Handed {
    Bytes(Bytes),
    Through(Through),
}

impl Buf for Handed {
    fn remaining(&self) -> usize {
        match self {
            Self::Bytes(bytes) => bytes.remaining(),
            Self::Through(through) => through.remaining(),
        }
    }

    fn chunk(&self) -> &[u8] {
        match self {
            Self::Bytes(bytes) => bytes.chunk(),
            Self::Through(through) => through.chunk(),
        }
    }

    fn advance(&mut self, count: usize) {
        match self {
            Self::Bytes(bytes) => bytes.advance(count),
            Self::Through(through) => through.advance(count),
        }
    }
}

impl Flow {
    // a stream's flow, of the session `session` is the flow of
    fn stream_of(session: &Arc<Self>) -> Self {
        Self {
            session: Some(Arc::clone(session)),
            ..Self::default()
        }
    }

    // its answer under way until its body is let go or it is lost, which it may be already
    fn answering(&self, (under_way, closed): (UnderWay, Option<Closed>)) {
        let mut gate = locked(&self.gate);

        if gate.is_lost {
            drop(gate);
            drop(under_way);

            if let Some(closed) = closed {
                closed(false);
            }

            return;
        }

        gate.under_way = Some(under_way);
        gate.closed = closed;
    }

    // whether its body may give its next piece, `waker` kept while one is held
    fn way(&self, waker: &Waker) -> Way {
        let mut gate = locked(&self.gate);
        let way = match (gate.is_lost, gate.is_held) {
            (true, _) => Way::Lost,
            (false, true) => Way::Held,
            (false, false) => Way::Open,
        };

        if matches!(way, Way::Held) {
            gate.waker = Some(waker.clone());
        }

        drop(gate);

        way
    }

    // hyper waits on its body, which `waker` wakes; a cut where it was lost since `way` read it
    fn awaits(&self, waker: &Waker) -> Result<(), Cut> {
        let mut gate = locked(&self.gate);

        // ! `abort` found none waiting then, and wakes none after
        if gate.is_lost {
            return Err(Cut);
        }

        gate.waker = Some(waker.clone());
        drop(gate);

        Ok(())
    }

    // `bytes` on their way through its gate, held until h2 wrote the last of them; a cut where it was
    // lost since `way` read it
    fn through(self: Arc<Self>, bytes: Bytes) -> Result<Through, Cut> {
        let mut gate = locked(&self.gate);

        // ! `abort` found no piece held then: hyper would hold this one at a window of 0, and never
        // ask its body again
        if gate.is_lost {
            return Err(Cut);
        }

        let length = bytes.len();

        gate.is_held = true;
        gate.kept = Some(bytes);
        gate.waker = None;
        drop(gate);

        Ok(Through {
            stream: self,
            length,
            is_measured: Cell::new(false),
            bytes: OnceCell::new(),
        })
    }

    // its end on its way through its gate, a piece of no octet: what it sent waits until h2 wrote it
    fn ending(self: Arc<Self>) -> Result<Through, Cut> {
        {
            let mut gate = locked(&self.gate);

            gate.is_ending = true;

            if let Some(left) = &gate.left {
                left.store(HELD, Ordering::SeqCst);
            }
        }

        self.through(Bytes::new())
    }

    // its socket's: its own, or its session's
    fn line(&self) -> &Self {
        self.session.as_deref().unwrap_or(self)
    }

    fn flushes(&self) -> u64 {
        self.line().flushes.load(Ordering::SeqCst)
    }

    /// Whether its socket serves an HTTP/2 session.
    pub(crate) fn is_http2(&self) -> bool {
        self.line().is_http2.load(Ordering::SeqCst)
    }

    /// Whether its socket held the last bytes written to it, unwritten.
    pub(crate) fn is_blocked(&self) -> bool {
        self.line().blocked.load(Ordering::SeqCst)
    }

    /// The answers its socket still holds, which a pace takes its place among.
    pub(crate) fn queue(&self) -> Arc<SendQueue> {
        Arc::clone(&self.line().queue)
    }

    /// `bytes` on their way to its socket, and what tells whether they wait for it still.
    pub(crate) fn sending(self: &Arc<Self>, bytes: Bytes) -> (Bytes, Sending) {
        let left = Arc::new(AtomicU64::new(HELD));

        locked(&self.gate).left = Some(Arc::clone(&left));

        let sending = Sending {
            flow: Arc::clone(self),
            left: Arc::clone(&left),
        };
        let owned = Bytes::from_owner(Owned {
            bytes,
            flow: Arc::clone(self),
            left,
        });

        (owned, sending)
    }

    /// An answer went before its request's body was whole: its socket closes in stages once its
    /// connection ends.
    pub(crate) fn linger(&self) {
        self.line().lingers.store(true, Ordering::SeqCst);
    }

    /// A request's head read, its answer under way until what it gives is dropped.
    pub(crate) fn head_read(self: &Arc<Self>) -> UnderWay {
        self.heads.fetch_add(1, Ordering::SeqCst);
        self.moved.notify_waiters();

        UnderWay {
            flow: Arc::clone(self),
        }
    }

    /// A request's body read whole. Over HTTP/1.1, what its socket reads behind it begins the next
    /// head, whose time it has in full once the answer ends.
    pub(crate) fn body_read(&self) {
        if let Some(next_head) = self.next_head.get() {
            next_head.body_read();
        }
    }

    /// An answer begun, its head handed to hyper.
    pub(crate) fn answer_begun(&self) {
        self.line().answered.fetch_add(1, Ordering::SeqCst);
    }

    /// Its connection ends once what it serves ended, or at once when it serves nothing: its
    /// server stops.
    pub(crate) fn stop(&self) {
        self.stop.cancel();
    }

    /// Its connection ends at once, its socket let go: an answer it could not write is lost. A
    /// stream's answer is told as lost and no more under way, and its body fails, which resets it
    /// alone, `INTERNAL_ERROR`: at once, or, where hyper holds a piece of it at a window of 0, once
    /// that window opens, its bytes let go at once.
    pub(crate) fn abort(&self) {
        if self.session.is_some() {
            let (waker, kept, under_way, closed) = {
                let mut gate = locked(&self.gate);

                gate.is_lost = true;
                (
                    gate.waker.take(),
                    gate.kept.take(),
                    gate.under_way.take(),
                    gate.closed.take(),
                )
            };

            drop(kept);
            drop(under_way);

            if let Some(closed) = closed {
                closed(false);
            }

            // * none waits: hyper waits on a window of 0 with a piece, is about to ask its body, which
            // fails then, or let it go, its bytes in the socket and nothing left to reset
            if let Some(waker) = waker {
                waker.wake();
            }

            return;
        }

        self.abort.cancel();
        self.stop.cancel();
    }

    /// Holds `pace` until its connection ends, or it judges nothing waits.
    pub(crate) fn pace(&self, pace: SendPace) {
        let mut paces = locked(&self.line().paces);

        paces.retain(SendPace::is_running);
        paces.push(pace);
    }

    /// Whether a pace still judges what waits for its socket.
    pub(crate) fn is_paced(&self) -> bool {
        locked(&self.paces).iter().any(SendPace::is_running)
    }

    // the paces whose answers wait for its socket now, where one that runs may have none left to judge
    fn waiting(&self) -> Vec<SendPace> {
        // ! asked outside its lock: a gateway's response takes one of its own to tell
        let mut paces = locked(&self.paces).clone();

        paces.retain(SendPace::is_waiting);
        paces
    }

    fn stop_paces(&self) {
        let paces = core::mem::take(&mut *locked(&self.paces));

        for pace in paces {
            pace.stop();
        }
    }

    // * a head read whose answer hyper has not let go of yet: one handed to it, unwritten, among
    // them
    fn is_answering(&self) -> bool {
        self.heads.load(Ordering::SeqCst) > self.settled.load(Ordering::SeqCst)
    }
}

/// A head read, its answer under way: settled once, as it is dropped. The future of its exchange
/// holds it, then the body of the response it gives, so its answer settles on every path: its
/// body let go, its stream reset by either end, its exchange cut or dropped before its answer.
#[derive(Debug)]
pub(crate) struct UnderWay {
    flow: Arc<Flow>,
}

impl UnderWay {
    /// `response`, its body holding it.
    fn answered(self, mut response: Response<AnswerBody>) -> Response<AnswerBody> {
        response.body_mut().under_way = Some(self);
        response
    }
}

impl Drop for UnderWay {
    fn drop(&mut self) {
        self.flow.settled.fetch_add(1, Ordering::SeqCst);
        self.flow.moved.notify_waiters();
    }
}

// what an answer's `left` reads while a layer above its socket holds one of its bytes
const HELD: u64 = u64::MAX;

/// An answer's bytes on their way to its socket, whatever that socket holds after them.
#[derive(Clone)]
pub(crate) struct Sending {
    flow: Arc<Flow>,
    // its flow's flushes as the last of its bytes left the layers above the socket
    left: Arc<AtomicU64>,
}

impl Sending {
    /// What they go by.
    pub(crate) const fn flow(&self) -> &Arc<Flow> {
        &self.flow
    }

    /// Whether they wait still: in a layer above their socket, a stream's window closed among the
    /// reasons, or in a socket that takes nothing and was not found empty since.
    pub(crate) fn is_waiting(&self) -> bool {
        let left = self.left.load(Ordering::SeqCst);

        left == HELD || (self.flow.is_blocked() && self.flow.flushes() <= left)
    }
}

// * an answer's bytes as `Bytes` owns them: dropped once hyper, h2 and TLS let every slice go
struct Owned {
    bytes: Bytes,
    flow: Arc<Flow>,
    left: Arc<AtomicU64>,
}

impl AsRef<[u8]> for Owned {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        self.left.store(self.flow.flushes(), Ordering::SeqCst);
    }
}

// a socket whose writes its flow watches
struct Watched<S> {
    socket: S,
    flow: Arc<Flow>,
}

impl<S> Watched<S> {
    // what a write gave: a socket that takes nothing is blocked until it takes again
    fn watched<T>(&self, poll: Poll<io::Result<T>>) -> Poll<io::Result<T>> {
        self.flow.blocked.store(poll.is_pending(), Ordering::SeqCst);

        poll
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Watched<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().socket).poll_read(context, buffer)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Watched<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        let poll = Pin::new(&mut this.socket).poll_write(context, buffer);

        this.watched(poll)
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffers: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        let poll = Pin::new(&mut this.socket).poll_write_vectored(context, buffers);

        this.watched(poll)
    }

    fn is_write_vectored(&self) -> bool {
        self.socket.is_write_vectored()
    }

    // a socket's flush holds nothing of its own: asked for once the layers above it are empty
    fn poll_flush(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.flow.flushes.fetch_add(1, Ordering::SeqCst);
        Pin::new(&mut self.get_mut().socket).poll_flush(context)
    }

    fn poll_shutdown(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().socket).poll_shutdown(context)
    }
}

// an HTTP/1.1 connection's stream, above TLS where it has any, whose reads tell a head's first byte
struct HeadWatched<S> {
    socket: S,
    heads: HeadTimer,
}

impl<S: AsyncRead + Unpin> AsyncRead for HeadWatched<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let from = buffer.filled().len();
        let poll = Pin::new(&mut this.socket).poll_read(context, buffer);

        if begins_head(buffer.filled().get(from..).unwrap_or_default()) {
            this.heads.byte_read();
        }

        poll
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for HeadWatched<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().socket).poll_write(context, buffer)
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffers: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().socket).poll_write_vectored(context, buffers)
    }

    fn is_write_vectored(&self) -> bool {
        self.socket.is_write_vectored()
    }

    fn poll_flush(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().socket).poll_flush(context)
    }

    fn poll_shutdown(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().socket).poll_shutdown(context)
    }
}

// ! what a body hands hyper at once over HTTP/1.1, and a gateway's slice: a platform's socket may
// take a whole answer in one write, whatever its client reads, which would hide its pace. A prime,
// so that the windows clients give, 64 KiB or 6 MiB, are no whole number of slices: at a window of
// 0, hyper holds the next one and hears no body fail
pub(crate) const PIECE_BYTES: usize = 65_521;

/// The next piece of `bytes`, none left once the last is taken: [`PIECE_BYTES`] at most, or over
/// HTTP/2 all of them, which h2 cuts to its windows while hyper waits on the body.
pub(crate) fn piece_of((bytes, is_http2): (&mut Option<Bytes>, bool)) -> Option<Bytes> {
    if is_http2 {
        return bytes.take();
    }

    match bytes {
        // ! split within what is left, past a piece: Bytes has no checked split
        Some(rest) if rest.len() > PIECE_BYTES => Some(rest.split_to(PIECE_BYTES)),
        _ => bytes.take(),
    }
}

/// What a streamed answer's body is handed, piece by piece.
#[derive(Debug)]
pub(crate) enum Piece {
    /// Its bytes.
    Data(Bytes),
    /// Its end: whole.
    End,
}

/// What an answer's body tells as hyper lets it go: whether it was taken whole.
pub(crate) type Closed = Box<dyn FnOnce(bool) + Send>;

// what an answer carries
enum Carried {
    Whole(Option<Bytes>),
    // * a sender dropped before its end cuts the exchange, a turn later: a head hyper still holds
    // goes out first, as a close sends the head of each request it cuts (spec 15.7)
    Streamed(mpsc::UnboundedReceiver<Piece>),
    // a body of a gateway's own, paced by its polls, cut by its error
    #[cfg(feature = "gateway")]
    Given(Pin<Box<dyn Body<Data = Bytes, Error = Cut> + Send>>),
}

/// An answer's body, whole or streamed, telling once whether hyper took it whole.
pub(crate) struct AnswerBody {
    carried: Carried,
    is_whole: bool,
    // its sender went before its end: it yielded a turn, so hyper wrote out the head it held, and
    // is cut at the next poll
    is_cut: bool,
    closed: Option<Closed>,
    // the answer it settles as hyper lets it go
    under_way: Option<UnderWay>,
    // over HTTP/2, its stream, whose gate its pieces go through
    stream: Option<Arc<Flow>>,
}

impl fmt::Debug for AnswerBody {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AnswerBody")
            .field("is_whole", &self.is_whole)
            .finish_non_exhaustive()
    }
}

impl AnswerBody {
    /// A body of `bytes`, none when empty.
    pub(crate) fn whole(bytes: Option<Bytes>) -> Self {
        let bytes = bytes.filter(|bytes| !bytes.is_empty());

        Self {
            // an empty one hyper never polls
            is_whole: bytes.is_none(),
            carried: Carried::Whole(bytes),
            is_cut: false,
            closed: None,
            under_way: None,
            stream: None,
        }
    }

    /// A body handed on as it comes, and what hands it on.
    pub(crate) fn streamed() -> (Self, mpsc::UnboundedSender<Piece>) {
        let (sender, receiver) = mpsc::unbounded_channel();

        (
            Self {
                carried: Carried::Streamed(receiver),
                is_whole: false,
                is_cut: false,
                closed: None,
                under_way: None,
                stream: None,
            },
            sender,
        )
    }

    /// A body of a gateway's own, handed on as it gives its frames: one taken whole at its end.
    #[cfg(feature = "gateway")]
    pub(crate) fn given(body: Pin<Box<dyn Body<Data = Bytes, Error = Cut> + Send>>) -> Self {
        Self {
            is_whole: body.is_end_stream(),
            carried: Carried::Given(body),
            is_cut: false,
            closed: None,
            under_way: None,
            stream: None,
        }
    }

    /// Itself, telling `closed` whether it was taken whole once hyper lets it go.
    pub(crate) fn telling(mut self, closed: Closed) -> Self {
        self.closed = Some(closed);
        self
    }

    // what it carries, piece by piece
    fn poll_carried(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Cut>>> {
        let this = self.get_mut();
        let polled = match &mut this.carried {
            // * a whole body is taken whole as hyper takes its last piece, which it may never poll
            // past
            Carried::Whole(bytes) => {
                let piece = piece_of((bytes, this.stream.is_some()));

                if bytes.is_none() && (this.stream.is_none() || piece.is_none()) {
                    this.ended();
                }

                return Poll::Ready(piece.map(|piece| Ok(Frame::data(piece))));
            }
            Carried::Streamed(receiver) => receiver.poll_recv(context),
            #[cfg(feature = "gateway")]
            Carried::Given(body) => {
                let polled = body.as_mut().poll_frame(context);

                // * over HTTP/1.1 hyper lets it go as it takes its last piece, and polls no more
                if matches!(polled, Poll::Ready(None))
                    || (this.stream.is_none() && body.is_end_stream())
                {
                    this.ended();
                }

                return polled;
            }
        };

        match polled {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Some(Piece::Data(bytes))) => Poll::Ready(Some(Ok(Frame::data(bytes)))),
            Poll::Ready(Some(Piece::End)) => {
                this.ended();

                Poll::Ready(None)
            }
            Poll::Ready(None) if !this.is_cut => {
                this.is_cut = true;
                context.waker().wake_by_ref();

                Poll::Pending
            }
            Poll::Ready(None) => Poll::Ready(Some(Err(Cut))),
        }
    }

    // what is told whether it was taken whole: its own, or its stream's, none once told
    fn closed(&mut self) -> Option<Closed> {
        self.closed.take().or_else(|| {
            self.stream
                .as_ref()
                .and_then(|stream| locked(&stream.gate).closed.take())
        })
    }

    fn ended(&mut self) {
        self.is_whole = true;

        if let Some(closed) = self.closed() {
            closed(true);
        }
    }
}

impl Drop for AnswerBody {
    fn drop(&mut self) {
        drop(self.under_way.take());

        if let Some(stream) = &self.stream {
            let under_way = locked(&stream.gate).under_way.take();

            drop(under_way);
        }

        if let Some(closed) = self.closed() {
            closed(self.is_whole);
        }
    }
}

impl Body for AnswerBody {
    type Data = Handed;
    type Error = Cut;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Handed>, Cut>>> {
        let Some(stream) = self.stream.clone() else {
            return self
                .poll_carried(context)
                .map_ok(|frame| frame.map_data(Handed::Bytes));
        };

        match stream.way(context.waker()) {
            Way::Lost => return Poll::Ready(Some(Err(Cut))),
            Way::Held => return Poll::Pending,
            Way::Open => {}
        }

        match self.as_mut().poll_carried(context) {
            Poll::Ready(Some(Ok(frame))) => {
                let bytes = frame.into_data().unwrap_or_default();

                Poll::Ready(Some(
                    stream
                        .through(bytes)
                        .map(|through| Frame::data(Handed::Through(through))),
                ))
            }
            Poll::Ready(Some(Err(cut))) => Poll::Ready(Some(Err(cut))),
            // ! its end goes as a piece too: the socket can take its last octet and not the frame that ends
            // it, and its client then has no whole answer
            Poll::Ready(None) => Poll::Ready(Some(
                stream
                    .ending()
                    .map(|through| Frame::data(Handed::Through(through))),
            )),
            Poll::Pending => match stream.awaits(context.waker()) {
                Ok(()) => Poll::Pending,
                Err(cut) => Poll::Ready(Some(Err(cut))),
            },
        }
    }

    fn is_end_stream(&self) -> bool {
        if let Some(stream) = &self.stream {
            let gate = locked(&stream.gate);

            if gate.is_held || gate.is_ending {
                return gate.is_ending;
            }
        }

        match &self.carried {
            Carried::Whole(bytes) => bytes.is_none(),
            Carried::Streamed(_) => false,
            #[cfg(feature = "gateway")]
            Carried::Given(body) => body.is_end_stream(),
        }
    }

    fn size_hint(&self) -> SizeHint {
        match &self.carried {
            Carried::Whole(bytes) => SizeHint::with_exact(
                bytes
                    .as_ref()
                    .map_or(0, |bytes| u64::try_from(bytes.len()).unwrap_or(u64::MAX)),
            ),
            Carried::Streamed(_) => SizeHint::default(),
            #[cfg(feature = "gateway")]
            Carried::Given(body) => body.size_hint(),
        }
    }
}

/// A response of `status`, its `fields` in their order, carrying `body`.
pub(crate) fn response_of(
    status: u16,
    (fields, body): (&[(&str, String)], AnswerBody),
) -> Response<AnswerBody> {
    let mut response = Response::new(body);

    *response.status_mut() =
        ::http::StatusCode::from_u16(status).unwrap_or(::http::StatusCode::INTERNAL_SERVER_ERROR);

    for (name, value) in fields {
        if let (Ok(name), Ok(value)) = (
            ::http::header::HeaderName::from_bytes(name.as_bytes()),
            ::http::HeaderValue::from_str(value),
        ) {
            response.headers_mut().append(name, value);
        }
    }

    response
}

/// What an exchange's future gives hyper: its response, or a cut, which ends its socket with
/// nothing written.
pub(crate) type Answered = Pin<Box<dyn Future<Output = Result<Response<AnswerBody>, Cut>> + Send>>;

/// What a response HTTP answers of its own carries, 400 unmarked over HTTP/1: over HTTP/2 its
/// stream is reset instead, `PROTOCOL_ERROR`, nothing written (RFC 9113 §8.1.1).
#[derive(Debug, Clone, Copy)]
pub(crate) struct Malformed;

/// How a socket's connection is served: on which runtime, its head and its TLS handshake bounded by
/// `headers_timeout`, its silence past an answer by `keep_alive_timeout`, on the platform's clock,
/// which bounds its linger too; under `tls` when given, in clear otherwise.
pub(crate) struct WireOptions {
    pub(crate) runtime: Handle,
    pub(crate) platform: SharedClock,
    pub(crate) headers_timeout: Duration,
    pub(crate) keep_alive_timeout: Duration,
    pub(crate) tls: Option<Arc<ServerConfig>>,
}

/// What an exchange is given: the request hyper read, and its connection's flow.
pub(crate) trait Exchange:
    Fn(Request<Incoming>, &Arc<Flow>) -> Answered + Send + Sync + Unpin + 'static
{
}

impl<F> Exchange for F where
    F: Fn(Request<Incoming>, &Arc<Flow>) -> Answered + Send + Sync + Unpin + 'static
{
}

/// hyper's executor over the platform: each HTTP/2 stream of a server's, and each connection of the
/// client's pool, spawned on its runtime.
#[derive(Clone)]
pub(crate) struct Spawner {
    runtime: Handle,
}

impl Spawner {
    /// An executor on `runtime`.
    pub(crate) const fn on(runtime: Handle) -> Self {
        Self { runtime }
    }
}

impl<F> hyper::rt::Executor<F> for Spawner
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    fn execute(&self, future: F) {
        drop(platform::spawn(&self.runtime, future));
    }
}

/// Serves `socket` as `options` says, each request handed to `exchange` with its connection's
/// flow, until its client ends it, hyper fails it, or its flow's stop: in clear by hyper's
/// HTTP/1.1; under TLS, once its handshake is done within `headers_timeout`, by HTTP/2 or HTTP/1.1
/// as ALPN chose. A socket whose handshake does not end in time, or fails, is closed without a word.
pub(crate) async fn serve<F: Exchange>(
    (socket, flow): (TcpStream, Arc<Flow>),
    (options, exchange): (WireOptions, F),
) {
    socket.set_nodelay(true).ok();

    let watched = Watched {
        socket,
        flow: Arc::clone(&flow),
    };
    let Some(config) = options.tls.clone() else {
        let served: BoxFuture<()> = Box::pin(serve_http1((watched, flow), (options, exchange)));

        return served.await;
    };
    // * hyper's head timer arms only once hyper reads: the handshake has a deadline of its own
    let accepted = unless_cancelled(
        &flow.stop,
        within(
            &options.platform,
            (
                options.headers_timeout,
                TlsAcceptor::from(config).accept(watched),
            ),
        ),
    )
    .await;
    let Some(Some(Ok(secured))) = accepted else {
        return;
    };

    // * each served as a future of its own, its socket's type named
    let served: BoxFuture<()> = if secured.get_ref().1.alpn_protocol() == Some(H2) {
        flow.is_http2.store(true, Ordering::SeqCst);
        Box::pin(serve_http2((secured, flow), (options, exchange)))
    } else {
        Box::pin(serve_http1((secured, flow), (options, exchange)))
    };

    served.await;
}

// a socket's connection served by hyper's HTTP/1.1
async fn serve_http1<S, F>((socket, flow): (S, Arc<Flow>), (options, exchange): (WireOptions, F))
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    F: Exchange,
{
    let WireOptions {
        runtime,
        platform,
        headers_timeout,
        keep_alive_timeout,
        ..
    } = options;
    let serving = Arc::clone(&flow);
    let timer = HeadTimer::on(runtime, (headers_timeout, keep_alive_timeout));
    let heads = timer.clone();

    flow.next_head.get_or_init(|| timer.clone());

    let mut builder = http1::Builder::new();

    // ! a header read timeout is always set, on a timer of Bead's: hyper panics at one without a
    // timer, and arms 30 s by default
    builder
        .timer(timer.clone())
        .header_read_timeout(Some(headers_timeout))
        .max_header_size(MAXIMUM_HEAD_BYTES)
        .max_headers(MAXIMUM_HEAD_FIELDS)
        .keep_alive(true);

    let mut connection = builder.serve_connection(
        TokioIo::new(HeadWatched {
            socket,
            heads: timer,
        }),
        service_fn(move |request: Request<Incoming>| {
            let under_way = serving.head_read();

            heads.head_read(request.body().is_end_stream());

            let is_http_1_0 = request.version() == ::http::Version::HTTP_10
                && request.method() != ::http::Method::HEAD;
            let answered = exchange(request, &serving);
            let closing: BoxFuture<Result<Response<AnswerBody>, Cut>> = Box::pin(async move {
                answered.await.map(|response| {
                    closing_over_http_1_0((under_way.answered(response), is_http_1_0))
                })
            });

            closing
        }),
    );
    let stopped = unless_cancelled(
        &flow.stop,
        poll_fn(|context| connection.poll_without_shutdown(context)),
    )
    .await;
    let outcome = match stopped {
        Some(outcome) => outcome,
        // * its server stopped: a connection answering ends once its answers went, any other at
        // once, as one aborted
        None if flow.is_answering() && !flow.abort.is_cancelled() => {
            Pin::new(&mut connection).graceful_shutdown();

            let ended = unless_cancelled(
                &flow.abort,
                poll_fn(|context| connection.poll_without_shutdown(context)),
            )
            .await;

            match ended {
                Some(outcome) => outcome,
                None => return flow.stop_paces(),
            }
        }
        // * answering none, its last answer still to be taken
        None if flow.is_blocked() && !flow.abort.is_cancelled() => {
            Pin::new(&mut connection).graceful_shutdown();

            Ok(())
        }
        None => return flow.stop_paces(),
    };
    let is_cut = outcome.as_ref().is_err_and(hyper::Error::is_user);

    // ! hyper gives its end with what its socket did not take yet still in its buffer, which its own
    // shutdown would flush: polled on until its socket took it, or the answer is lost. Its pace
    // bounds the wait, and where none runs, its linger
    while flow.is_blocked() && !is_cut {
        let flushing = poll_fn(|context| {
            let _ended = connection.poll_without_shutdown(context);

            if flow.is_blocked() {
                Poll::Pending
            } else {
                Poll::Ready(())
            }
        });
        let Some(flushed) =
            unless_cancelled(&flow.abort, within(&platform, (LINGER, flushing))).await
        else {
            return flow.stop_paces();
        };

        if flushed.is_none() && !flow.is_paced() {
            return;
        }
    }

    flow.stop_paces();

    let parts = connection.into_parts();
    let has_read = begins_head(&parts.read_buf);
    let HeadWatched { mut socket, .. } = parts.io.into_inner();

    match outcome {
        // a head that did not come within its timeout, on a connection that answered none or with
        // a head under way, answered 408, unmarked, telling nothing (spec 15.12); a kept-alive one
        // gone idle let go without a word
        Err(error)
            if error.is_timeout() && (flow.answered.load(Ordering::SeqCst) == 0 || has_read) =>
        {
            if socket.write_all(unmarked(408).as_bytes()).await.is_ok() {
                close_in_stages(socket, &platform).await;
            }
        }
        // what hyper refused of its own, 400 or 431, it answered already
        Err(error) if error.is_parse() => close_in_stages(socket, &platform).await,
        _ if flow.lingers.load(Ordering::SeqCst) => close_in_stages(socket, &platform).await,
        _ => {}
    }
}

// ! an answer to an HTTP/1.0 request whose body has no length is delimited by its close: given
// version 1.0 and `connection: close`, as the other sides write it, where hyper would write
// `connection: keep-alive` on a head of version 1.1 before it chooses that close (RFC 9112 §9.3)
fn closing_over_http_1_0(
    (mut response, is_http_1_0): (Response<AnswerBody>, bool),
) -> Response<AnswerBody> {
    let status = response.status();
    let has_length = response
        .headers()
        .contains_key(::http::header::CONTENT_LENGTH)
        || response.body().size_hint().exact().is_some();

    if is_http_1_0
        && !has_length
        && !status.is_informational()
        && status != ::http::StatusCode::NO_CONTENT
        && status != ::http::StatusCode::NOT_MODIFIED
    {
        *response.version_mut() = ::http::Version::HTTP_10;
        response.headers_mut().insert(
            ::http::header::CONNECTION,
            ::http::HeaderValue::from_static("close"),
        );
    }

    response
}

/// What ends an HTTP/2 stream the transport ends itself: a reset of its reason, which hyper finds
/// as this error's source.
#[derive(Debug)]
pub(crate) struct Reset(h2::Error);

impl fmt::Display for Reset {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "the stream is reset: {}", self.0)
    }
}

impl Error for Reset {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        Some(&self.0)
    }
}

// what hyper is given of an exchange over HTTP/2: a response HTTP answers of its own resets its
// stream instead, `PROTOCOL_ERROR`, nothing written; a cut resets it, as its socket would be cut
fn reset_of(answered: Result<Response<AnswerBody>, Cut>) -> Result<Response<AnswerBody>, Reset> {
    match answered {
        Ok(response) if response.extensions().get::<Malformed>().is_some() => {
            Err(Reset(h2::Reason::PROTOCOL_ERROR.into()))
        }
        Ok(response) => Ok(response),
        Err(Cut) => Err(Reset(h2::Reason::INTERNAL_ERROR.into())),
    }
}

// what a turn of a session's idle span ends with: its connection's end, or a head read or an
// answer settled
enum Turn {
    Ended,
    Moved,
}

// a session served by hyper's HTTP/2, its streams spawned through the platform; its server's stop
// tells it so, GOAWAY, and ends it once what it answers went, or within its linger when it
// answers nothing. A session with no answer under way reads a request's head within
// `keep_alive_timeout`, counted from its handshake's end and again in full from its last answer's
// end, or is ended so too; a PING or a SETTINGS moves nothing, and a session answering is kept
// (spec 15.12): hyper arms no timer of its own over HTTP/2
async fn serve_http2<S, F>((socket, flow): (S, Arc<Flow>), (options, exchange): (WireOptions, F))
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    F: Exchange,
{
    let WireOptions {
        runtime,
        platform,
        keep_alive_timeout,
        ..
    } = options;
    let serving = Arc::clone(&flow);

    let mut builder = http2::Builder::new(Spawner::on(runtime.clone()));

    builder
        .timer(HyperTimer::on(runtime))
        .max_header_list_size(u32::try_from(MAXIMUM_HEAD_BYTES).unwrap_or(u32::MAX));

    let mut connection = pin!(builder.serve_connection(
        TokioIo::new(socket),
        service_fn(move |request: Request<Incoming>| {
            let under_way = serving.head_read();
            let stream = Arc::new(Flow::stream_of(&serving));
            let answered = exchange(request, &stream);
            let streamed: BoxFuture<Result<Response<AnswerBody>, Reset>> = Box::pin(async move {
                reset_of(answered.await.map(|mut response| {
                    let body = response.body_mut();

                    stream.answering((under_way, body.closed.take()));
                    body.stream = Some(stream);
                    response
                }))
            });

            streamed
        }),
    ));

    // * its own end, its server's stop, or a head that did not come within its timeout while it
    // answered nothing: each head read and each answer settled begins a turn, its deadline armed
    // in full while nothing is under way
    let has_ended = loop {
        // ! taken before what is under way is read, so that a head or a settle between is heard
        let moved = flow.moved.notified();
        let mut moved = pin!(moved);

        moved.as_mut().enable();

        let is_idle = !flow.is_answering();
        // * the connection polled first: a head it reads beats the deadline in the same poll
        let turn = poll_fn(|context| {
            if connection.as_mut().poll(context).is_ready() {
                return Poll::Ready(Turn::Ended);
            }

            moved.as_mut().poll(context).map(|()| Turn::Moved)
        });
        let served = if is_idle {
            unless_cancelled(&flow.stop, within(&platform, (keep_alive_timeout, turn))).await
        } else {
            unless_cancelled(&flow.stop, turn).await.map(Some)
        };

        match served {
            Some(Some(Turn::Ended)) => break true,
            Some(Some(Turn::Moved)) => {}
            None | Some(None) => break false,
        }
    };

    if !has_ended && !flow.abort.is_cancelled() {
        // its end once aborted, or past its linger once it answers nothing
        let ended = flow.abort.child_token();
        let linger = || {
            let ending = ended.clone();

            platform
                .arm(Schedule::Once(LINGER), Box::new(move || ending.cancel()))
                .ok()
        };
        let mut lingering: Option<Arc<dyn Timer>> = None;
        // the last answers of a stop that found some under way, which go at their pace once none is
        let mut held: Option<Vec<SendPace>> = (!flow.is_answering()).then(Vec::new);

        connection.as_mut().graceful_shutdown();

        loop {
            let moved = flow.moved.notified();
            let mut moved = pin!(moved);

            moved.as_mut().enable();

            // ! an answer lost at a window of 0 leaves h2 its stream, and so its connection, for as long
            // as its client likes. Once nothing was under way, no head holds the linger back nor lets it
            // go: a client that leaves its GOAWAY's PING unanswered would hold its session for good
            if lingering.is_none() && (held.is_some() || !flow.is_answering()) {
                let held = held.get_or_insert_with(|| flow.waiting());

                if !held.iter().any(SendPace::is_waiting) {
                    lingering = linger();
                }
            }

            let turn = poll_fn(|context| {
                if connection.as_mut().poll(context).is_ready() {
                    return Poll::Ready(Turn::Ended);
                }

                moved.as_mut().poll(context).map(|()| Turn::Moved)
            });

            // * looked at again each check, since a pace tells nothing as it stops
            if matches!(
                unless_cancelled(&ended, within(&platform, (CHECK, turn))).await,
                None | Some(Some(Turn::Ended))
            ) {
                break;
            }
        }

        if let Some(timer) = lingering {
            timer.cancel();
        }
    }

    flow.stop_paces();
}
