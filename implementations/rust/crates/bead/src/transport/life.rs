//! The half of a transport server's life every server shares, whatever its transport, and the
//! gateway with them, as the other sides' `TransportServerLife` and `createTransportServerLife` keep
//! it (decision 0049): its ready state, and the guards around its start, its stop and its dispose.
//! What starting and stopping do is its own. Beside it, the half of a transport client's life every
//! client shares: what its state refuses a connect and a reconnect, the first of a connect's ends
//! to come, and its dispose, which is final (decisions 0059 and 0063).
//!
//! Each takes effect as it is called, and its future only waits: what the transport's start or stop
//! gives is awaited by its server's cover, so a future dropped leaves the server's life as it goes.

use core::future::Future;
use core::time::Duration;
use std::sync::{Arc, Mutex, OnceLock};

use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::failures::errors::{ConnectError, ProgrammerError, TransportError};
use crate::router::types::{BoxFuture, RouterError};
use crate::runtime::lock::locked;
use crate::runtime::platform::Handle;
use crate::transport::{
    CONNECT_CANCELLED, CONNECT_DISPOSED, RECONNECTION_CANCELLED, ReadyState,
    TransportClientReconnectOptions, TransportServerAddress,
};

#[cfg(test)]
mod tests;

/// What awaits what a life waits on: its server's owner, which counts it as the side's work while it
/// can run; a future it drops leaves its waiters told the runtime let it go.
pub(crate) type Cover = Box<dyn Fn(BoxFuture<()>) + Send + Sync>;

// what a stop or a dispose settled with, shared by each that waits on it: none while under way
type Settled = watch::Receiver<Option<Outcome>>;

// what a stop or a dispose gives
type Outcome = Result<(), RouterError>;

struct LifeState {
    ready: ReadyState,
    // the start under way, which its stop ends
    begun: Option<Begun>,
    // the stop under way, which a later stop shares
    stopping: Option<Settled>,
    // its dispose, which every later one shares: a start after it is refused
    disposed: Option<Settled>,
}

// a start under way: what ends it, and what tells that its body ended
struct Begun {
    ending: CancellationToken,
    ended: oneshot::Receiver<()>,
}

// ! held by a start's future and by a stop's: dropped, its runtime's end among what drops it, it
// takes the state that future was in to Closed, or the server would stay Connecting or Closing for
// good
struct Going {
    state: Arc<Mutex<LifeState>>,
    ready: ReadyState,
    is_disarmed: bool,
}

impl Going {
    fn of(state: &Arc<Mutex<LifeState>>, ready: ReadyState) -> Self {
        Self {
            state: Arc::clone(state),
            ready,
            is_disarmed: false,
        }
    }

    // what a start whose body ended leaves its server in: Open or Closed, or the stop that met it,
    // in `Err`, with what that stop settles with while it is under way.
    // ! disarmed here, under the lock and before the start is told: its caller may start again at
    // once, and this guard would then take that start's Connecting to Closed
    fn judged(mut self, is_bound: bool) -> Result<(), Option<Settled>> {
        let state = Arc::clone(&self.state);
        let mut state = locked(&state);

        self.is_disarmed = true;

        if state.ready != ReadyState::Connecting {
            let stopping = state.stopping.clone();

            drop(state);

            return Err(stopping);
        }

        state.ready = if is_bound {
            ReadyState::Open
        } else {
            ReadyState::Closed
        };
        state.begun = None;
        drop(state);

        Ok(())
    }
}

impl Drop for Going {
    fn drop(&mut self) {
        if self.is_disarmed {
            return;
        }

        let mut state = locked(&self.state);

        if state.ready == self.ready {
            state.ready = ReadyState::Closed;
            state.begun = None;
        }

        if self.ready == ReadyState::Closing {
            state.stopping = None;
        }
    }
}

/// The words of a life's refusals.
#[derive(Clone, Copy, Debug)]
pub(crate) struct LifeWords {
    /// What it is the life of, as `the transport server`.
    pub(crate) name: &'static str,
    /// What a start its state refuses says: `{name} is already …` where none.
    pub(crate) second_start: Option<&'static str>,
}

/// A transport server's life, or a gateway's: Uninitialized until its first start.
pub(crate) struct Life {
    words: LifeWords,
    cover: Cover,
    state: Arc<Mutex<LifeState>>,
}

impl core::fmt::Debug for Life {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter
            .debug_struct("Life")
            .field("ready", &self.ready_state())
            .finish_non_exhaustive()
    }
}

// what a refusal of the life's own is: its application's misuse
fn refused<T: Send + 'static>(message: String) -> BoxFuture<Result<T, RouterError>> {
    Box::pin(async move { Err(RouterError::Other(Arc::new(ProgrammerError::new(message)))) })
}

// what waits on a stop or a dispose under way: what it settled with, or nothing to tell once its
// runtime let it go
fn shared(mut settled: Settled) -> BoxFuture<Result<(), RouterError>> {
    Box::pin(async move {
        settled
            .wait_for(Option::is_some)
            .await
            .map_or(Ok(()), |outcome| outcome.clone().unwrap_or(Ok(())))
    })
}

// keeps in `kept`, its owner's lock held, what a first dispose settles with, and gives what tells
// it; or gives a later one what the first settles with
fn first_of(kept: &mut Option<Settled>) -> Result<watch::Sender<Option<Outcome>>, Settled> {
    if let Some(settled) = kept {
        return Err(settled.clone());
    }

    let (settle, settled) = watch::channel(None);

    *kept = Some(settled);

    Ok(settle)
}

impl Life {
    /// A transport server's life, whose `cover` awaits what its transport's start and stop give.
    pub(crate) fn new(cover: Cover) -> Self {
        Self::named(
            LifeWords {
                name: "the transport server",
                second_start: None,
            },
            cover,
        )
    }

    /// A life that says `words`, whose `cover` awaits what its start and its stop give.
    pub(crate) fn named(words: LifeWords, cover: Cover) -> Self {
        Self {
            words,
            cover,
            state: Arc::new(Mutex::new(LifeState {
                ready: ReadyState::Uninitialized,
                begun: None,
                stopping: None,
                disposed: None,
            })),
        }
    }

    /// Where it is in its life.
    pub(crate) fn ready_state(&self) -> ReadyState {
        locked(&self.state).ready
    }

    /// Whether it was disposed: a start after it is refused.
    #[cfg(feature = "gateway")]
    pub(crate) fn is_disposed(&self) -> bool {
        locked(&self.state).disposed.is_some()
    }

    /// Starts, as `starting` does, and gives where it listens. Refused once disposed, its state
    /// kept, before anything else (decision 0003); then unless Uninitialized or Closed, a second
    /// start even while the first is under way; one that fails ends Closed, ready to start again.
    /// One its stop or its dispose meets fails once that settled, `the transport server stopped as
    /// it started`.
    pub(crate) fn start<S>(
        &self,
        starting: S,
    ) -> BoxFuture<Result<TransportServerAddress, RouterError>>
    where
        S: FnOnce() -> BoxFuture<Result<TransportServerAddress, RouterError>>,
    {
        let LifeWords { name, second_start } = self.words;
        let ending = CancellationToken::new();
        // let go once the start's body ended, which a stop that meets it waits for
        let (body, ended) = oneshot::channel::<()>();

        {
            let mut state = locked(&self.state);

            if state.disposed.is_some() {
                return refused(format!("{name} is disposed"));
            }

            if !matches!(state.ready, ReadyState::Uninitialized | ReadyState::Closed) {
                return refused(second_start.map_or_else(
                    || format!("{name} is already {}", state.ready.said()),
                    str::to_owned,
                ));
            }

            state.ready = ReadyState::Connecting;
            state.begun = Some(Begun {
                ending: ending.clone(),
                ended,
            });
        }

        let going = Going::of(&self.state, ReadyState::Connecting);
        // ! called outside the lock: what the transport does as it starts may read its state
        let started = starting();
        let (reply, outcome) = oneshot::channel();

        (self.cover)(Box::pin(async move {
            // * none where its stop came first: its future is dropped then, never polled or partway
            let bound = ending.run_until_cancelled_owned(started).await;
            let judged = going.judged(matches!(bound, Some(Ok(_))));

            drop(body);

            let told = match (judged, bound) {
                (Ok(()), Some(bound)) => bound,
                // * what it bound is its stop's to let go of: it fails once that stop settled, its
                // caller finding the state Closed
                (judged, _) => {
                    if let Err(Some(stopping)) = judged {
                        shared(stopping).await.ok();
                    }

                    Err(RouterError::Other(Arc::new(std::io::Error::other(
                        format!("{name} stopped as it started"),
                    ))))
                }
            };

            reply.send(told).ok();
        }));

        Box::pin(async move {
            outcome.await.unwrap_or_else(|_dropped| {
                Err(RouterError::Other(Arc::new(ProgrammerError::new(format!(
                    "{name}'s runtime let its start go"
                )))))
            })
        })
    }

    /// Stops, as `stopping` does; it ends Closed, even when that fails. It settles at once when
    /// Uninitialized or Closed; a second stop, or one from a listener of what the stop causes,
    /// shares the stop under way. One that meets a start ends it: `stopping` is called once that
    /// start's body ended, whether it bound or failed, and lets go of what it bound.
    pub(crate) fn stop<S>(&self, stopping: S) -> BoxFuture<Result<(), RouterError>>
    where
        S: FnOnce() -> BoxFuture<Result<(), RouterError>> + Send + 'static,
    {
        let (settle, begun) = {
            let mut state = locked(&self.state);

            if let Some(under_way) = &state.stopping {
                return shared(under_way.clone());
            }

            if matches!(state.ready, ReadyState::Uninitialized | ReadyState::Closed) {
                return Box::pin(async { Ok(()) });
            }

            state.ready = ReadyState::Closing;

            let (settle, settled) = watch::channel(None);

            state.stopping = Some(settled);

            (settle, state.begun.take())
        };
        let settled = settle.subscribe();
        let going = Going::of(&self.state, ReadyState::Closing);
        // * called outside the lock, the stop already shared: a stop it causes shares this one
        let stopped = match begun {
            None => stopping(),
            Some(begun) => {
                begun.ending.cancel();

                Box::pin(async move {
                    begun.ended.await.ok();

                    stopping().await
                })
            }
        };

        (self.cover)(Box::pin(async move {
            let outcome = stopped.await;

            // ! Closed before it is told: its caller may start again at once
            drop(going);
            settle.send_replace(Some(outcome));
        }));

        shared(settled)
    }

    /// Stops it, as [`Life::stop`] does with `stopping`, a start it meets ended too, then ends it
    /// for good: a start after it is its application's misuse (decision 0003). A later dispose
    /// settles with the first.
    pub(crate) fn dispose<S>(&self, stopping: S) -> BoxFuture<Result<(), RouterError>>
    where
        S: FnOnce() -> BoxFuture<Result<(), RouterError>> + Send + 'static,
    {
        let first = first_of(&mut locked(&self.state).disposed);
        let settle = match first {
            Ok(settle) => settle,
            Err(settled) => return shared(settled),
        };
        let settled = settle.subscribe();
        let stopped = self.stop(stopping);

        (self.cover)(Box::pin(async move {
            settle.send_replace(Some(stopped.await));
        }));

        shared(settled)
    }
}

/// A server's dispose, kept as it is first made: a later one settles with it and gives its outcome
/// (decision 0003).
#[derive(Debug, Default)]
pub(crate) struct KeptDispose {
    settled: Mutex<Option<Settled>>,
}

impl KeptDispose {
    /// Disposes as `disposing` does, called once, outside its lock, and runs what it gives on
    /// `runtime`.
    pub(crate) fn dispose<S>(
        &self,
        runtime: &Handle,
        disposing: S,
    ) -> BoxFuture<Result<(), RouterError>>
    where
        S: FnOnce() -> BoxFuture<Result<(), RouterError>>,
    {
        let first = first_of(&mut locked(&self.settled));
        let settle = match first {
            Ok(settle) => settle,
            Err(settled) => return shared(settled),
        };
        let settled = settle.subscribe();
        let ended = disposing();

        drop(crate::runtime::platform::spawn(runtime, async move {
            settle.send_replace(Some(ended.await));
        }));

        shared(settled)
    }
}

/// What ends a connect before it settles.
#[derive(Clone, Debug)]
pub(crate) enum ConnectEnd {
    /// Its signal.
    Cancelled,
    /// Its client's dispose.
    Disposed,
    /// Its timeout.
    TimedOut,
    /// Any other, in the words it fails its connect with.
    Failed(TransportError),
}

/// The first of a connect's ends to come, which it fails by (spec 15.15).
#[derive(Debug)]
pub(crate) struct FirstEnd {
    signal: Option<CancellationToken>,
    timeout: Duration,
    first: OnceLock<ConnectEnd>,
}

impl FirstEnd {
    /// None come yet, of a connect under `signal` within `timeout`.
    pub(crate) const fn of(signal: Option<CancellationToken>, timeout: Duration) -> Self {
        Self {
            signal,
            timeout,
            first: OnceLock::new(),
        }
    }

    /// Records `end` unless one came before it, its signal's cancel among them, and gives what the
    /// first to come fails its connect by.
    pub(crate) fn come(&self, end: ConnectEnd) -> TransportError {
        let first = self.first.get_or_init(|| {
            if self.is_cancelled() {
                ConnectEnd::Cancelled
            } else {
                end
            }
        });

        match first {
            ConnectEnd::Cancelled => TransportError::cancelled(CONNECT_CANCELLED),
            ConnectEnd::Disposed => TransportError::Connect(ConnectError::new(CONNECT_DISPOSED)),
            ConnectEnd::TimedOut => TransportError::TimedOut(self.timeout),
            ConnectEnd::Failed(error) => error.clone(),
        }
    }

    /// What the first to come fails its connect by: none while none came.
    pub(crate) fn first(&self) -> Option<TransportError> {
        // * a cancel is read on its signal, whatever its watch has done yet
        (self.first.get().is_some() || self.is_cancelled())
            .then(|| self.come(ConnectEnd::Cancelled))
    }

    fn is_cancelled(&self) -> bool {
        self.signal
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
    }
}

// what a connect or a reconnect after a transport client's dispose is refused with
const CLIENT_DISPOSED: &str = "the transport client is disposed";

/// The half of a transport client's life every client shares, whatever its transport, as the
/// other sides' `TransportClientLife` and `createTransportClient` keep it (decision 0059): what its
/// state refuses a connect and a reconnect, and its dispose, which is final, cancels the
/// reconnection under way and is shared by every later one. What connecting and disposing do is the
/// transport's own. A [`Client`](crate::Client) keeps its own dispose, alike.
pub(crate) struct ClientLife {
    cover: Cover,
    // * cancelled by its dispose, which it marks
    lifetime: CancellationToken,
    state: Mutex<ClientLifeState>,
}

#[derive(Default)]
struct ClientLifeState {
    // its dispose, which every later one shares
    disposed: Option<Settled>,
    // the signals of its reconnections under way given one of their own, which its dispose cancels
    // with its lifetime
    reconnections: Vec<CancellationToken>,
    // the signal of the reconnection whose attempt was the last connect let through; none for
    // another
    attempted: Option<CancellationToken>,
}

impl core::fmt::Debug for ClientLife {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter
            .debug_struct("ClientLife")
            .field("is_disposed", &self.is_disposed())
            .finish_non_exhaustive()
    }
}

impl ClientLife {
    /// A life whose `cover` awaits what its transport's dispose gives, and runs its reconnections.
    pub(crate) fn new(cover: Cover) -> Self {
        Self {
            cover,
            lifetime: CancellationToken::new(),
            state: Mutex::default(),
        }
    }

    /// Whether it was disposed: a connect or a reconnect after it is refused.
    pub(crate) fn is_disposed(&self) -> bool {
        self.lifetime.is_cancelled()
    }

    /// Whether the last connect let through is an attempt of the reconnection of `signal`, or
    /// whether none is asked for: what its client holds open is what that connect opened. Read
    /// under its transport's lock, as [`ClientLife::admit_connect`] is called.
    pub(crate) fn holds_of(&self, signal: Option<&CancellationToken>) -> bool {
        signal.is_none() || locked(&self.state).attempted.as_ref() == signal
    }

    /// What a connect or a reconnect after its dispose is refused with: its application's misuse.
    pub(crate) fn refused() -> TransportError {
        TransportError::Refused(ProgrammerError::new(CLIENT_DISPOSED))
    }

    /// Lets a connect through unless it was disposed: a connect after its dispose is refused, but
    /// a reconnection's attempt, which its signal, cancelled by the dispose, ends instead.
    ///
    /// # Errors
    ///
    /// [`ClientLife::refused`]'s, once disposed.
    pub(crate) fn admit(&self, is_attempting: bool) -> Result<(), TransportError> {
        if self.is_disposed() && !is_attempting {
            return Err(Self::refused());
        }

        Ok(())
    }

    /// What a client is refused with for what its state `ready` already does: its application's
    /// misuse.
    pub(crate) fn already(ready: ReadyState) -> TransportError {
        TransportError::Refused(ProgrammerError::new(format!(
            "the transport client is already {}",
            ready.said()
        )))
    }

    /// Lets a connect through as its transport holds the lock of its state: its dispose read again,
    /// then its state, Uninitialized or Closed, then its signal. A reconnection's attempt answers
    /// to its signal alone.
    ///
    /// # Errors
    ///
    /// What refuses it, the first that does.
    pub(crate) fn admit_connect(
        &self,
        (ready, is_attempting): (ReadyState, bool),
        signal: Option<&CancellationToken>,
    ) -> Result<(), TransportError> {
        // ! under its transport's lock: what a connect let through after its dispose opens, nothing
        // would let go of
        self.admit(is_attempting)?;

        if !is_attempting && !matches!(ready, ReadyState::Uninitialized | ReadyState::Closed) {
            return Err(Self::already(ready));
        }

        if signal.is_some_and(CancellationToken::is_cancelled) {
            return Err(TransportError::cancelled(CONNECT_CANCELLED));
        }

        locked(&self.state).attempted = signal.filter(|_| is_attempting).cloned();

        Ok(())
    }

    /// Lets a reconnect through as its transport holds the lock of its state, and gives its target,
    /// the options of the last connect let through. It is refused once disposed, then for a
    /// reconnection under way, for a client never connected, and while it connects or closes.
    ///
    /// # Errors
    ///
    /// What refuses it, the first that does: its application's misuse.
    pub(crate) fn admit_reconnect<T: Clone>(
        &self,
        (ready, last_connect): (ReadyState, Option<&T>),
    ) -> Result<T, TransportError> {
        self.admit(false)?;

        if ready == ReadyState::Reconnecting {
            return Err(Self::already(ready));
        }

        let Some(target) = last_connect else {
            return Err(TransportError::Refused(ProgrammerError::new(
                "the transport client was never connected",
            )));
        };

        if matches!(ready, ReadyState::Connecting | ReadyState::Closing) {
            return Err(TransportError::Refused(ProgrammerError::new(format!(
                "the transport client cannot reconnect while {}",
                ready.said()
            ))));
        }

        Ok(target.clone())
    }

    /// A reconnection's signal: cancelled by its dispose, or as `given` is, in the same call, as a
    /// child of it; cancelled already once disposed. Its holder cancels it as the reconnection
    /// ends, which lets the life forget it.
    pub(crate) fn signal_of(&self, given: Option<&CancellationToken>) -> CancellationToken {
        // * none given, a child of its lifetime, which its dispose cancels
        let Some(given) = given else {
            return self.lifetime.child_token();
        };
        // * one given, a child of it, which its dispose cancels from the list it keeps
        let signal = given.child_token();
        let mut state = locked(&self.state);

        // ! under its lock, as its dispose cancels: a signal kept after it is cancelled here
        if self.lifetime.is_cancelled() {
            signal.cancel();
        } else {
            state.reconnections.retain(|held| !held.is_cancelled());
            state.reconnections.push(signal.clone());
        }

        drop(state);

        signal
    }

    /// Reconnects, as `course` does, in a task of its cover's, started as it is called: `course`
    /// is given `options` with the reconnection's own signal. The future only waits.
    pub(crate) fn reconnect<C, F>(
        &self,
        course: C,
        options: &TransportClientReconnectOptions,
    ) -> BoxFuture<Result<(), TransportError>>
    where
        C: FnOnce(TransportClientReconnectOptions) -> F,
        F: Future<Output = Result<(), TransportError>> + Send + 'static,
    {
        let (reply, outcome) = oneshot::channel();
        // * its own signal joined with its dispose, which ends it as that signal does
        let signal = self.signal_of(options.signal.as_ref());
        let options = TransportClientReconnectOptions {
            signal: Some(signal.clone()),
            ..options.clone()
        };

        let running = course(options);

        (self.cover)(Box::pin(async move {
            // ! cancelled as it ends, which lets its life forget it
            let _ended = signal.drop_guard();

            reply.send(running.await).ok();
        }));

        Box::pin(async move {
            outcome
                .await
                .unwrap_or_else(|_dropped| Err(TransportError::cancelled(RECONNECTION_CANCELLED)))
        })
    }

    /// Ends it for good, then disposes as `disposing` does, called once, outside its lock. The
    /// first marks it and cancels its reconnection under way, before `disposing` tells anything; a
    /// later dispose settles with the first.
    pub(crate) fn dispose<S>(&self, disposing: S) -> BoxFuture<Result<(), RouterError>>
    where
        S: FnOnce() -> BoxFuture<Result<(), RouterError>>,
    {
        let settle = {
            let mut state = locked(&self.state);

            let settle = match first_of(&mut state.disposed) {
                Ok(settle) => settle,
                Err(settled) => return shared(settled),
            };

            // ! under its lock, with the mark: a dispose seen is every reconnection's signal
            // cancelled
            self.lifetime.cancel();

            for reconnection in state.reconnections.drain(..) {
                reconnection.cancel();
            }

            drop(state);

            settle
        };
        let settled = settle.subscribe();
        let ended = disposing();

        (self.cover)(Box::pin(async move {
            settle.send_replace(Some(ended.await));
        }));

        shared(settled)
    }
}
