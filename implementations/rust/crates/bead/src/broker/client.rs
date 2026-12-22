//! A client's transport over a broker's participant (spec 15.18 to 15.22): one connection at a
//! time, opened by an OPEN to a server's name, its sequence 1, naming its half, its participant's
//! id, incarnation and receive bound; it takes the first ACCEPT naming its half, its connection then
//! named by both halves, and sends at once a PING of sequence 2 naming them, the third leg; its
//! participant resets any other ACCEPT naming its half, of a second acceptor or once its connect
//! ended. It carries the credential a request presents beside it, any field value, on the first
//! part of its DATA, and takes none from its server, closing with 1002 a connection whose server's
//! DATA carries one (spec 15.22). It is secure while its own leg and its server's are, as its ACCEPT
//! said. Paused by its router, whole, its participant holds what comes on its connection, never its
//! link (spec 15.12, 15.23).

use core::fmt;
use core::future::Future;
use core::pin::Pin;
use core::sync::atomic::{AtomicBool, Ordering};
use core::task::Poll;
use core::time::Duration;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::broker::adapter::{BrokerError, BrokerPublished};
use crate::broker::parcel::{Parcel, flags, is_token, kind_named, kinds, write_parcel};
use crate::broker::participant::{
    BrokerParticipant, BrokerRefusal, BrokerRefusedError, ConnectionOwner, End, Pair,
    ParticipantState, Peer, PendingConnect, Setup, StopRecord,
};
use crate::broker::sequence::fits;
use crate::clock::{Schedule, SharedClock, Timer};
use crate::duration::{NEVER, hold};
use crate::errors::{ConnectError, ProgrammerError, ReadyStateError, TransportError};
use crate::failure::byte_count_of;
use crate::life::ClientLife;
use crate::router::types::{BoxFuture, ConnectionHandle, RouterError, TransportMessage};
use crate::transport::{
    CONNECT_TIMEOUT, ClientListener, ClientTransport, Connect, Listeners, RECONNECTION_CANCELLED,
    ReadyState, RouterClientTransport, Sent, TransportClientDisconnectOptions,
    TransportClientReconnectOptions, attempting, first_of, hold_reconnection, is_field_value,
    joined, refused_unless_open,
};

/// What may wait on a connection for its broker, by default: a WebSocket's own bound, since a
/// broker carries the same router's envelopes (spec 15.12).
pub const MAXIMUM_UNSENT_BYTES: u64 = 184_551_424;

const DISPOSED: &str = "the transport client was disposed as it connected";

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// How a broker's client transport is built.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct BrokerTransportClientOptions {
    /// What may wait for its broker on its connection (spec 15.23), past which the connection is
    /// lost, a CLOSE of 4000: [`MAXIMUM_UNSENT_BYTES`] when none.
    pub maximum_unsent_bytes: Option<u64>,
}

/// Where a broker's client connects — a server's name — and how long it waits.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct BrokerTransportClientConnectOptions {
    /// The server's name its OPEN goes to, a token (spec 15.16).
    pub server: String,
    /// What cancels it.
    pub signal: Option<CancellationToken>,
    /// How long the connect may take, a link down waited for among it (spec 15.15):
    /// [`CONNECT_TIMEOUT`] when none, or [`NEVER`].
    pub timeout: Option<Duration>,
}

impl BrokerTransportClientConnectOptions {
    /// A connect through the name `server`, within [`CONNECT_TIMEOUT`].
    #[must_use]
    pub fn new<S: Into<String>>(server: S) -> Self {
        Self {
            server: server.into(),
            signal: None,
            timeout: None,
        }
    }
}

// the connection a connect's ACCEPT opened
#[derive(Debug, Clone, Copy)]
struct Held {
    pair: Pair,
    is_peer_secure: bool,
    room: u64,
}

// a connect under way, settled once; the stop of its participant's current as it was called, which
// fails it at once, stopped as it connected (spec 15.21)
struct Attempt {
    reply: Mutex<Option<oneshot::Sender<Result<(), TransportError>>>>,
    record: Arc<StopRecord>,
    given_up: CancellationToken,
    timer: Mutex<Option<Arc<dyn Timer>>>,
    opener: Mutex<Option<u64>>,
    pair: Mutex<Option<Pair>>,
    // what ended its connection while it was under way: the connect error it fails with, built
    ended_by: Mutex<Option<ConnectError>>,
}

struct ClientState {
    ready: ReadyState,
    // the open connection, or the one its connect's ACCEPT opened; one this side let go of is none,
    // and its end tells nothing
    held: Option<Held>,
    // the pair of the connection its connect returned open last, held or let go, whose refusals it
    // tells
    last_opened: Option<Pair>,
    // what came on it before its connect returned, told once it has, in order
    early: Option<Vec<TransportMessage>>,
    connecting: Option<Arc<Attempt>>,
    // the options of the last connect let through, which a reconnection connects with
    last_connect: Option<BrokerTransportClientConnectOptions>,
    is_attempting: bool,
}

pub(crate) struct ClientInner {
    participant: BrokerParticipant,
    maximum_unsent: u64,
    state: Mutex<ClientState>,
    listeners: Listeners<dyn ClientListener>,
    // its router's pause, whole, which outlasts a connection: the flag each connection's
    // participant reads (spec 15.12)
    paused: Arc<AtomicBool>,
    // its dispose, final (spec 15.15)
    life: ClientLife,
}

/// A client's transport over a broker's participant, one connection at a time through a server's
/// name.
#[derive(Clone)]
pub struct BrokerTransportClient {
    inner: Arc<ClientInner>,
}

impl fmt::Debug for BrokerTransportClient {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("BrokerTransportClient")
            .field("participant", &self.inner.participant.id())
            .finish_non_exhaustive()
    }
}

impl ClientInner {
    fn tell<C: Fn(&dyn ClientListener)>(&self, call: C) {
        let listeners = self.listeners.all();

        self.listeners.each((
            |listener: &(dyn ClientListener + 'static)| call(listener),
            |error: RouterError| {
                for heard in &listeners {
                    // ! a listener of errors that panics would loop: its panic is dropped
                    // (spec 15.1)
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        heard.on_error(&error);
                    }))
                    .ok();
                }
            },
        ));
    }

    fn report(&self, error: &RouterError) {
        for listener in self.listeners.all() {
            // ! a listener of errors that panics would loop: its panic is dropped (spec 15.1)
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener.on_error(error)))
                .ok();
        }
    }

    // the connect settles, once: a failure lets go of what it drew, its half and its connection
    fn settle(self: &Arc<Self>, (attempt, outcome): (&Arc<Attempt>, Result<(), TransportError>)) {
        let Some(reply) = locked(&attempt.reply).take() else {
            return;
        };

        let timer = locked(&attempt.timer).take();

        if let Some(timer) = timer {
            timer.cancel();
        }

        attempt.given_up.cancel();

        if outcome.is_err() {
            {
                let mut state = locked(&self.state);
                let is_current = state
                    .connecting
                    .as_ref()
                    .is_some_and(|held| Arc::ptr_eq(held, attempt));

                if is_current {
                    state.connecting = None;
                    state.early = None;

                    if state.held.as_ref().map(|held| held.pair) == *locked(&attempt.pair) {
                        state.held = None;
                    }

                    if state.ready != ReadyState::Reconnecting {
                        state.ready = ReadyState::Closed;
                    }
                }
            }

            // ! what the connect drew as it ended is let go: a later ACCEPT is reset, one taken is
            let releasing = Arc::clone(attempt);

            self.participant.post(move |state: &mut ParticipantState| {
                let opener = *locked(&releasing.opener);
                let pair = *locked(&releasing.pair);

                if let Some(opener) = opener {
                    state.give_up(opener);
                }

                if let Some(pair) = pair {
                    state.reset(pair);
                }
            });
        }

        reply.send(outcome).ok();
    }

    // in its participant's turn: the first ACCEPT naming its half taken, its connection held and
    // opened, its third leg sent at once
    fn accepted(
        self: &Arc<Self>,
        (attempt, state, accept): (&Arc<Attempt>, &mut ParticipantState, &Parcel),
    ) -> Pair {
        let pair = (accept.opener, accept.acceptor);
        let peer = Peer::of(accept);
        let is_peer_secure = peer.is_secure;
        let owner: Arc<dyn ConnectionOwner> = Arc::<Self>::clone(self);

        state.hold(Setup {
            owner,
            pair,
            peer,
            sent: 1,
            maximum_unsent: self.maximum_unsent,
            is_half_open: false,
            paused: Arc::clone(&self.paused),
        });
        state.open(pair);
        *locked(&attempt.pair) = Some(pair);

        {
            let mut held = locked(&self.state);
            let is_current = held
                .connecting
                .as_ref()
                .is_some_and(|connecting| Arc::ptr_eq(connecting, attempt));

            if is_current {
                held.held = Some(Held {
                    pair,
                    is_peer_secure,
                    room: state.room_of(pair).unwrap_or(0),
                });
                held.early = Some(Vec::new());
            }
        }

        state.ping(pair);

        pair
    }
}

impl ConnectionOwner for ClientInner {
    fn is_opener(&self) -> bool {
        true
    }

    // a client's connection opens at its ACCEPT: it awaits no third leg of its own
    fn opened(&self, _opened: (Pair, &Peer)) -> Option<ConnectionHandle> {
        None
    }

    fn delivered(&self, pair: Pair, message: TransportMessage) {
        let message = TransportMessage {
            address: None,
            port: None,
            ..message
        };
        let is_told = {
            let mut state = locked(&self.state);
            let is_held = state.held.is_some_and(|held| held.pair == pair);
            let is_open = state.ready == ReadyState::Open;

            state
                .early
                .as_mut()
                .filter(|_| is_held)
                .map_or(is_held && is_open, |early| {
                    early.push(message.clone());

                    false
                })
        };

        if is_told {
            self.tell(|listener: &dyn ClientListener| listener.on_message(message.clone()));
        }
    }

    fn ended(&self, (pair, _handle): (Pair, Option<ConnectionHandle>), end: End) -> bool {
        let End {
            is_clean,
            reported,
            why,
        } = end;

        {
            let mut state = locked(&self.state);

            if state.held.is_none_or(|held| held.pair != pair) {
                return false;
            }

            state.held = None;

            // * one its connect has not returned yet tells nothing: the connect fails instead, as
            // its link's loss fails one awaiting its answer, or in the words of what it is
            // reported for, its cause (spec 15.21)
            if state.ready != ReadyState::Open {
                if let Some(attempt) = &state.connecting {
                    *locked(&attempt.ended_by) = why.or_else(|| {
                        reported.map(|reported| {
                            ConnectError::caused(reported.to_string(), Arc::new(reported))
                        })
                    });
                }

                return false;
            }

            state.ready = ReadyState::Closed;
            state.early = None;
        }

        let is_told = reported.is_some();

        if let Some(reported) = reported {
            self.report(&reported);
        }

        self.tell(|listener: &dyn ClientListener| listener.on_close(is_clean, false));

        is_told
    }

    // * told of the connection its connect returned open last, held or let go; one whose connect
    // never opened is reported nowhere (spec 15.15, 15.21)
    fn reported(
        &self,
        (pair, _handle): (Pair, Option<ConnectionHandle>),
        error: &RouterError,
    ) -> bool {
        if locked(&self.state).last_opened != Some(pair) {
            return false;
        }

        self.report(error);

        true
    }
}

// its OPEN, once its link is up, to the server's name, living in its broker the connect's time
// left, none when it is without end (spec 15.18); its connection once the first ACCEPT naming its
// half came, failed as its link goes down before its answer
#[expect(
    clippy::too_many_lines,
    reason = "a connect's legs in their order, its link, its OPEN, its answer and its opening, as the other sides take them"
)]
async fn opening(
    (client, attempt): (Arc<ClientInner>, Arc<Attempt>),
    (server, timeout, started): (String, Duration, Duration),
) {
    let participant = client.participant.clone();
    // * its participant's stop met before it settled, whatever it awaits: stopped as it connected
    let stopped = || {
        TransportError::Connect(ConnectError::new(
            participant.config().stopped_as_it_connected(),
        ))
    };

    // * its link up first, within its time (spec 15.15)
    if let Err(error) = participant
        .linked((Arc::clone(&attempt.record), Some(attempt.given_up.clone())))
        .await
    {
        return client.settle((&attempt, Err(error)));
    }

    let (answered, answer) = oneshot::channel();
    let asking = Arc::clone(&client);
    let asked = Arc::clone(&attempt);
    let opened = participant
        .run(move |state: &mut ParticipantState| {
            // ! given up, or its participant's stop come, as its link came up: no OPEN goes
            if asked.given_up.is_cancelled() || asked.record.is_marked() {
                return None;
            }

            let opener = state.draw_half()?;
            let config = Arc::clone(&state.config);
            let accepting = Arc::clone(&asking);
            let accepted = Arc::clone(&asked);

            *locked(&asked.opener) = Some(opener);
            state.await_answer((
                opener,
                PendingConnect {
                    accept: Box::new(move |state: &mut ParticipantState, accept: &Parcel| {
                        accepting.accepted((&accepted, state, accept))
                    }),
                    settled: answered,
                },
            ));

            let mut open = Parcel::of(kinds::OPEN);

            open.flags = Some(if config.adapter.is_secure() {
                flags::SECURE
            } else {
                0
            });
            // * the incarnation it goes under, which a refusal of it is judged against
            let incarnation = config.incarnation();

            open.opener = opener;
            open.sequence = 1;
            open.id = Some(config.id.clone());
            open.incarnation = Some(incarnation);
            open.bound = Some(config.receive_bound);

            // * its time from its start: its OPEN lives in its broker what is left of it
            let left = (timeout != NEVER).then(|| {
                timeout
                    .saturating_sub(config.clock.monotonic().saturating_sub(started))
                    .max(Duration::from_millis(1))
            });
            let payload = write_parcel(&open).ok()?;
            let topic = config.name_of(&server);

            config.trace_tx((&topic, &payload, &open), || None);

            Some((config.publish((topic, payload, left)), incarnation))
        })
        .await;
    let Ok(Some((published, incarnation))) = opened else {
        let failed = if attempt.record.is_marked() {
            stopped()
        } else {
            TransportError::Connect(ConnectError::new(DISPOSED))
        };

        return client.settle((&attempt, Err(failed)));
    };

    let mut answer = answer;
    let mut word = Some(published);
    // * the first of its answer and its OPEN's word, its answer first where both came: a word that
    // comes after its answer is late, dropped, and dropping it cancels nothing
    let answered = loop {
        let came = core::future::poll_fn(|context| {
            if let Poll::Ready(answered) = Pin::new(&mut answer).poll(context) {
                return Poll::Ready(Ok(answered));
            }

            word.as_mut().map_or(Poll::Pending, |published| {
                published.as_mut().poll(context).map(Err)
            })
        })
        .await;
        let said = match came {
            Ok(answered) => break answered,
            Err(said) => said,
        };

        word = None;

        match said {
            // * a broker that says nothing serves the name fails the connect at once (spec 15.18)
            Ok(BrokerPublished::NoSubscriber) => {
                return client.settle((
                    &attempt,
                    Err(BrokerRefusedError::new(BrokerRefusal::new(
                        BrokerRefusedError::NO_SUBSCRIBER,
                    ))
                    .connect_error()),
                ));
            }
            Ok(_) => {}
            Err(error) => {
                let failed = judged((&participant, &attempt), (error, incarnation)).await;

                // ! an answer taken before its word was judged came first: the word is late
                match answer.try_recv() {
                    Ok(answered) => break Ok(answered),
                    Err(_) => return client.settle((&attempt, Err(failed))),
                }
            }
        }
    };
    let pair = match answered {
        Ok(Ok(pair)) => pair,
        Ok(Err(error)) => return client.settle((&attempt, Err(error))),
        Err(_dropped) => {
            return client.settle((
                &attempt,
                Err(TransportError::Connect(ConnectError::new(DISPOSED))),
            ));
        }
    };
    let opening = Arc::clone(&client);
    let current = Arc::clone(&attempt);
    // ! settled in a turn of its participant's, after every parcel taken before it: a CLOSE that
    // came with its ACCEPT is the connection's end as it opened
    let outcome = participant
        .run(move |state: &mut ParticipantState| {
            let is_open = state.is_open(pair);
            let (early, reply) = {
                let mut held = locked(&opening.state);
                let is_current = held
                    .connecting
                    .as_ref()
                    .is_some_and(|connecting| Arc::ptr_eq(connecting, &current));

                // * its participant's stop come: no connection opens
                if !is_current || !is_open || current.record.is_marked() {
                    return (false, is_open);
                }

                // ! decided here, under its state's lock: a timer or a signal that took its reply
                // first leaves it unopened, and one that comes after finds none
                let Some(reply) = locked(&current.reply).take() else {
                    return (false, is_open);
                };

                held.connecting = None;
                held.ready = ReadyState::Open;
                held.last_opened = Some(pair);
                (held.early.take().unwrap_or_default(), reply)
            };

            let timer = locked(&current.timer).take();

            if let Some(timer) = timer {
                timer.cancel();
            }

            current.given_up.cancel();
            reply.send(Ok(())).ok();

            // * after what came before its connect returned, in order, then each as it comes; held
            // as any other while its router paused it
            for message in early {
                state.hand(pair, message);
            }

            (true, is_open)
        })
        .await;

    match outcome {
        Ok((true, _)) => client.settle((&attempt, Ok(()))),
        Ok((false, _)) if attempt.record.is_marked() => {
            client.settle((&attempt, Err(stopped())));
        }
        // * what ended it as it opened names the connect's failure: a refusal or a loss of its own,
        // its cause; its link's loss as it fails a connect awaiting its answer; or its server's
        // close (spec 15.21)
        Ok((false, false)) => {
            let failed = locked(&attempt.ended_by).take().unwrap_or_else(|| {
                ConnectError::new("the server closed the connection as it opened")
            });

            client.settle((&attempt, Err(TransportError::Connect(failed))));
        }
        Ok((false, true)) | Err(_) => client.settle((
            &attempt,
            Err(TransportError::Connect(ConnectError::new(DISPOSED))),
        )),
    }
}

// its OPEN's word failed, judged in its participant's turn against the incarnation it went under:
// its broker's refusal, the adapter's error its cause; else its participant's stop; else its
// link's loss, as a connect awaiting its answer fails (spec 15.21)
async fn judged(
    (participant, attempt): (&BrokerParticipant, &Arc<Attempt>),
    (error, incarnation): (BrokerError, u128),
) -> TransportError {
    let refused = participant
        .run(move |state: &mut ParticipantState| {
            state
                .config
                .refusal_of((kinds::OPEN, &error), incarnation)
                .map(|_| error)
        })
        .await;
    let config = participant.config();

    match refused {
        Ok(Some(error)) => TransportError::Connect(ConnectError::caused(
            format!("its broker refused {}: {error}", kind_named(kinds::OPEN)),
            Arc::new(error),
        )),
        _ if attempt.record.is_marked() => {
            TransportError::Connect(ConnectError::new(config.stopped_as_it_connected()))
        }
        Ok(None) => TransportError::Connect(ConnectError::new(format!(
            "the link of {} went down as it connected",
            config.id
        ))),
        Err(_) => TransportError::Connect(ConnectError::new(DISPOSED)),
    }
}

impl BrokerTransportClient {
    /// A client transport over `participant`.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a bound under 1.
    pub fn new(
        participant: &BrokerParticipant,
        options: &BrokerTransportClientOptions,
    ) -> Result<Self, ProgrammerError> {
        if options.maximum_unsent_bytes == Some(0) {
            return Err(ProgrammerError::new(
                "maximumUnsentBytes is a whole number above 0, not 0",
            ));
        }

        Ok(Self {
            inner: Arc::new(ClientInner {
                life: {
                    let participant = participant.clone();

                    ClientLife::new(Box::new(move |future| participant.cover(future)))
                },
                participant: participant.clone(),
                maximum_unsent: options.maximum_unsent_bytes.unwrap_or(MAXIMUM_UNSENT_BYTES),
                state: Mutex::new(ClientState {
                    ready: ReadyState::Uninitialized,
                    held: None,
                    last_opened: None,
                    early: None,
                    connecting: None,
                    last_connect: None,
                    is_attempting: false,
                }),
                listeners: Listeners::default(),
                paused: Arc::new(AtomicBool::new(false)),
            }),
        })
    }

    /// Connects through a server's name, started as it is called: open once the first ACCEPT naming
    /// its half came, its third leg sent, its participant linked first where it is not, anew once
    /// its stop settled. It fails naming the REFUSE it read, or `no-subscriber` when its broker says
    /// nothing serves the name, or its broker's refusal of its OPEN, its cause, or what ended its
    /// connection as it opened, in its words (spec 15.21), or a dispose that gave up on it; past its
    /// timeout; once its signal is cancelled; at once as its participant stops before it opened,
    /// stopped as it connected, whether it awaits its answer, its participant's link or its
    /// opening; each ending closed. Its participant
    /// disposed, it is refused, a [`TransportError::Refused`], after its options' own checks and
    /// before anything moves, its state and its target kept (spec 15.21).
    pub fn connect(&self, options: &BrokerTransportClientConnectOptions) -> Connect {
        match self.start_connect(options) {
            Ok(outcome) => Connect::of(outcome),
            Err(error) => Connect::refused(error),
        }
    }

    fn start_connect(
        &self,
        options: &BrokerTransportClientConnectOptions,
    ) -> Result<oneshot::Receiver<Result<(), TransportError>>, TransportError> {
        let inner = &self.inner;

        // * its dispose refuses first, before anything moves
        inner.life.admit(locked(&inner.state).is_attempting)?;

        if !is_token(&options.server) {
            return Err(TransportError::Refused(ProgrammerError::new(format!(
                "a server's name is a token of base64url's alphabet, 1 to 64 characters, not \"{}\"",
                options.server
            ))));
        }

        // held here, before anything moves or is kept for a reconnection
        let timeout = hold(
            "a connect's timeout",
            options.timeout.unwrap_or(CONNECT_TIMEOUT),
        )?;

        // * its participant outranks it: a connect once it is disposed is a misuse, refused before
        // its state is read, nothing kept
        if inner.participant.is_disposed() {
            return Err(TransportError::Refused(
                inner.participant.config().disposed_refusal(),
            ));
        }

        let (attempt, reply) = {
            let mut state = locked(&inner.state);

            // ! again under its lock: what a connect let through after its dispose opens, nothing
            // would let go of
            inner.life.admit(state.is_attempting)?;
            let is_refused = if state.is_attempting {
                state.ready != ReadyState::Reconnecting
            } else {
                !matches!(state.ready, ReadyState::Uninitialized | ReadyState::Closed)
            };

            if is_refused {
                return Err(TransportError::Refused(ProgrammerError::new(format!(
                    "the transport client is already {}",
                    state.ready.said()
                ))));
            }

            if options
                .signal
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
            {
                return Err(TransportError::cancelled("the connect was cancelled"));
            }

            // without its signal: a reconnection brings its own
            state.last_connect = Some(BrokerTransportClientConnectOptions {
                signal: None,
                ..options.clone()
            });

            if !state.is_attempting {
                state.ready = ReadyState::Connecting;
            }

            let (reply, outcome) = oneshot::channel();
            let attempt = Arc::new(Attempt {
                reply: Mutex::new(Some(reply)),
                // ! the stop current as it is called: one that comes before it settles fails it at
                // once, and one called once it is let through stops what it links
                record: inner.participant.config().linking_record(),
                given_up: CancellationToken::new(),
                timer: Mutex::new(None),
                opener: Mutex::new(None),
                pair: Mutex::new(None),
                ended_by: Mutex::new(None),
            });

            state.connecting = Some(Arc::clone(&attempt));
            drop(state);

            (attempt, outcome)
        };
        let clock: SharedClock = inner.participant.clock();
        let started = clock.monotonic();

        // its timeout, on its participant's clock, armed as it is made; none for never
        if timeout != NEVER {
            let client = Arc::downgrade(inner);
            let timing = Arc::clone(&attempt);
            let timer = clock.arm(
                Schedule::Once(timeout),
                Box::new(move || {
                    if let Some(client) = client.upgrade() {
                        client.settle((&timing, Err(TransportError::TimedOut(timeout))));
                    }
                }),
            );

            let timer = match timer {
                Ok(timer) => timer,
                Err(error) => {
                    inner.settle((&attempt, Err(TransportError::Refused(error.clone()))));
                    return Err(error.into());
                }
            };
            *locked(&attempt.timer) = Some(timer);
        }

        // its signal: cancelled, the connect gives up
        if let Some(signal) = options.signal.clone() {
            let client = Arc::downgrade(inner);
            let cancelled = Arc::clone(&attempt);

            inner.participant.cover(async move {
                let is_cancelled =
                    first_of((signal.cancelled(), cancelled.given_up.cancelled())).await;

                if is_cancelled && let Some(client) = client.upgrade() {
                    client.settle((
                        &cancelled,
                        Err(TransportError::cancelled("the connect was cancelled")),
                    ));
                }
            });
        }

        inner.participant.cover(opening(
            (Arc::clone(inner), attempt),
            (options.server.clone(), timeout, started),
        ));

        Ok(reply)
    }

    /// The drop: lets go of what it holds, telling nothing: a connect under way fails, and a
    /// connection held is reset. Not final: its dispose ends with it.
    pub(crate) fn drop_all(&self) {
        let inner = &self.inner;
        let (connecting, held) = {
            let mut state = locked(&inner.state);
            let held = state.held.take();

            if state.ready == ReadyState::Open {
                state.ready = ReadyState::Closed;
            }

            (state.connecting.clone(), held)
        };

        if let Some(attempt) = connecting {
            inner.settle((
                &attempt,
                Err(TransportError::Connect(ConnectError::new(DISPOSED))),
            ));
        }

        if let Some(held) = held {
            inner
                .participant
                .post(move |state: &mut ParticipantState| state.reset(held.pair));
        }
    }

    async fn reconnecting(
        &self,
        (target, options, record): (
            BrokerTransportClientConnectOptions,
            TransportClientReconnectOptions,
            Arc<StopRecord>,
        ),
    ) -> Result<(), TransportError> {
        let inner = &self.inner;
        let clock = inner.participant.clock();
        let config = Arc::clone(inner.participant.config());
        // * its own signal joined with its participant's stop, as a dispose ends one: the stop ends
        // it at once in a wait, or once its attempt under way failed, no wait told after it
        let (joined, watching) = joined(record.signal(), options.signal.clone());
        // ! cancelled as it returns, which ends the watch of its application's signal
        let _ended = joined.clone().drop_guard();

        if let Some(watching) = watching {
            inner.participant.cover(watching);
        }

        let joined_options = TransportClientReconnectOptions {
            signal: Some(joined.clone()),
            ..options
        };

        attempting((&clock, &joined_options), |signal| {
            locked(&inner.state).is_attempting = true;

            let connecting = self.connect(&BrokerTransportClientConnectOptions {
                signal,
                ..target.clone()
            });

            locked(&inner.state).is_attempting = false;

            let (record, ending) = (Arc::clone(&record), joined.clone());

            async move {
                let connected = connecting.await;

                // ! its stop is marked before its signal is cancelled: an attempt that failed
                // with its participant's stop come cancels it itself, so no wait is told after it
                if connected.is_err() && record.is_marked() {
                    ending.cancel();
                }

                connected
            }
        })
        .await
        .map_err(|ended| config.attributed((ended, &record)))?;

        if joined.is_cancelled() {
            drop(self.disconnect(&TransportClientDisconnectOptions::default()));

            return Err(
                config.attributed((TransportError::cancelled(RECONNECTION_CANCELLED), &record))
            );
        }

        Ok(())
    }

    /// The pair its open connection is named by; none while it holds none.
    #[cfg(test)]
    pub(crate) fn pair(&self) -> Option<Pair> {
        let state = locked(&self.inner.state);

        state
            .held
            .filter(|_| state.ready == ReadyState::Open)
            .map(|held| held.pair)
    }
}

impl RouterClientTransport for BrokerTransportClient {
    // * copied as it is sent: the sender's buffer stays its own
    fn send(&self, message: TransportMessage) -> Result<Sent, RouterError> {
        let held = {
            let state = locked(&self.inner.state);

            match (state.held, state.ready) {
                (Some(held), ReadyState::Open) => held,
                (_, ready) => {
                    return Err(refused_unless_open(ready));
                }
            }
        };

        // refused before it goes, the connection kept: a text message is no envelope (spec 15.2)
        if message.is_text {
            return Err(RouterError::Other(Arc::new(ProgrammerError::new(
                crate::broker::TEXT_REFUSED,
            ))));
        }

        // refused before it goes, the connection kept: a field could not carry it as it is
        if let Some(credential) = &message.credential
            && !is_field_value(credential)
        {
            return Err(RouterError::Other(Arc::new(ProgrammerError::new(
                "a credential holds visible ASCII, spaces and tabs alone, none first or last",
            ))));
        }

        let credential = message
            .credential
            .as_ref()
            .filter(|credential| !credential.is_empty())
            .map(String::len);

        // refused before it goes, the connection kept: a parcel toward its server that leaves no
        // byte of the envelope beside its credential (spec 15.20)
        if !fits((held.room, credential)) {
            return Err(RouterError::Other(Arc::new(ProgrammerError::new(format!(
                "a parcel of {} leaves no byte of an envelope beside its credential",
                byte_count_of(held.room)
            )))));
        }

        self.inner
            .participant
            .post(move |state: &mut ParticipantState| state.send_on(held.pair, &message));

        Ok(Sent::Done)
    }

    fn listen(&self, listener: Arc<dyn ClientListener>) {
        self.inner.listeners.add(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ClientListener>) {
        self.inner.listeners.remove(listener);
    }

    /// Closes the connection with a CLOSE of 1000, or by a RESET, at once, where its options say it
    /// is not clean, and tells its close as they say: its future waits on nothing, its CLOSE handed
    /// to its participant.
    ///
    /// # Errors
    ///
    /// A [`TransportError`] when it is not open.
    fn disconnect(
        &self,
        options: &TransportClientDisconnectOptions,
    ) -> Result<BoxFuture<()>, TransportError> {
        let inner = &self.inner;
        let is_clean = options.is_clean.unwrap_or(true);
        let is_quick = options.is_quick.unwrap_or(false);
        let held = {
            let mut state = locked(&inner.state);
            let held = state.held.filter(|_| state.ready == ReadyState::Open);

            let Some(held) = held else {
                return Err(TransportError::ReadyState(ReadyStateError::new(
                    state.ready,
                    ReadyState::Open,
                )));
            };

            state.held = None;
            state.ready = ReadyState::Closed;

            held
        };

        inner.participant.post(move |state: &mut ParticipantState| {
            if is_clean {
                state.close(
                    held.pair,
                    (crate::broker::parcel::codes::NORMAL_CLOSURE, true),
                );
            } else {
                state.reset(held.pair);
            }
        });
        inner.tell(|listener: &dyn ClientListener| listener.on_close(is_clean, is_quick));

        Ok(Box::pin(async {}))
    }

    // ! no lock: the flag its participant reads as each envelope of its connection comes whole,
    // holding it from then on (spec 15.23); its link reads on
    fn pause(&self) {
        self.inner.paused.store(true, Ordering::SeqCst);
    }

    // ! its state's lock alone, which it never holds as it tells a listener: what its connection
    // holds is handed on by a release turn of its participant's, never within this call
    fn resume(&self) {
        self.inner.paused.store(false, Ordering::SeqCst);

        let held = locked(&self.inner.state).held.map(|held| held.pair);

        if let Some(pair) = held {
            self.inner
                .participant
                .post(move |state: &mut ParticipantState| state.release(pair));
        }
    }

    fn clock(&self) -> SharedClock {
        self.inner.participant.clock()
    }

    // its own leg, and its server's as its ACCEPT said, read per call (spec 15.22)
    fn is_secure(&self) -> bool {
        let state = locked(&self.inner.state);

        self.inner.participant.config().adapter.is_secure()
            && state.ready == ReadyState::Open
            && state.held.is_some_and(|held| held.is_peer_secure)
    }

    // any credential a field can hold beside an envelope (spec 15.22)
    fn carries(&self, credential: &str) -> bool {
        is_field_value(credential)
    }

    fn ready_state(&self) -> ReadyState {
        locked(&self.inner.state).ready
    }
}

impl ClientTransport for BrokerTransportClient {
    /// Connects again through the name of the last connect let through, a pair drawn anew,
    /// replacing an open connection without a close, started as it is called. Called once its
    /// participant's stop settled, it links its participant anew.
    ///
    /// # Errors
    ///
    /// A [`TransportError`] once disposed, for a reconnection under way, a client never connected,
    /// one connecting or closing, its participant disposed (spec 15.21), a fixed delay out of bounds (spec 1.4), or
    /// a signal cancelled already: each refused before anything moves, in that order. A
    /// reconnection under way, or called, as its participant stops ends cancelled at once, in a
    /// wait or once its attempt under way failed, no wait told after it, the stop its source. Its dispose cancels it, as its signal does.
    fn reconnect(
        &self,
        options: &TransportClientReconnectOptions,
    ) -> Result<BoxFuture<Result<(), TransportError>>, TransportError> {
        let inner = &self.inner;
        let (target, replaced) = {
            let mut state = locked(&inner.state);

            if inner.life.is_disposed() {
                return Err(ClientLife::refused());
            }

            if state.ready == ReadyState::Reconnecting {
                return Err(TransportError::Refused(ProgrammerError::new(
                    "the transport client is already reconnecting",
                )));
            }

            let Some(target) = state.last_connect.clone() else {
                return Err(TransportError::Refused(ProgrammerError::new(
                    "the transport client was never connected",
                )));
            };

            if matches!(state.ready, ReadyState::Connecting | ReadyState::Closing) {
                return Err(TransportError::Refused(ProgrammerError::new(format!(
                    "the transport client cannot reconnect while {}",
                    state.ready.said()
                ))));
            }

            // * its participant disposed: a misuse, no reconnect told, nothing moved
            if inner.participant.is_disposed() {
                return Err(TransportError::Refused(
                    inner.participant.config().disposed_refusal(),
                ));
            }

            // * a fixed delay out of bounds refused as it is given, before anything moves
            hold_reconnection(options)?;

            if options
                .signal
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
            {
                return Err(TransportError::cancelled(RECONNECTION_CANCELLED));
            }

            let replaced = state.held.take();

            state.ready = ReadyState::Reconnecting;
            drop(state);

            (target, replaced)
        };
        // ! the stop current as it is called: one under way, or one that comes before it ends,
        // ends it at once, and one called once it is let through stops what it links
        let record = inner.participant.config().linking_record();

        inner.tell(|listener: &dyn ClientListener| listener.on_reconnect());

        if let Some(replaced) = replaced {
            inner
                .participant
                .post(move |state: &mut ParticipantState| state.reset(replaced.pair));
        }

        let (reply, outcome) = oneshot::channel();
        let client = self.clone();
        // * its own signal joined with its dispose, which ends it as that signal does
        let signal = inner.life.signal_of(options.signal.as_ref());
        let options = TransportClientReconnectOptions {
            signal: Some(signal.clone()),
            ..options.clone()
        };

        inner.participant.cover(async move {
            // ! cancelled as it ends, which lets its life forget it
            let _ended = signal.drop_guard();
            let reconnected = client.reconnecting((target, options, record)).await;

            if reconnected.is_err() {
                locked(&client.inner.state).ready = ReadyState::Closed;
            }

            reply.send(reconnected).ok();
        });

        Ok(Box::pin(async move {
            outcome
                .await
                .unwrap_or_else(|_dropped| Err(TransportError::cancelled(RECONNECTION_CANCELLED)))
        }))
    }

    // * its connection closed cleanly with a CLOSE of 1000 when open, then everything let go: its
    // close waits on nothing, handed to its participant (spec 15.21)
    fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        let client = self.clone();

        self.inner.life.dispose(move || {
            drop(RouterClientTransport::disconnect(
                &client,
                &TransportClientDisconnectOptions::default(),
            ));
            client.drop_all();
            locked(&client.inner.state).ready = ReadyState::Closed;

            Box::pin(async { Ok(()) })
        })
    }
}
