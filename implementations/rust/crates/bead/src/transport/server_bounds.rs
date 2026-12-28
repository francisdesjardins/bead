//! What every server's transport over a socket bounds alike (spec 15.12), as the other sides'
//! `server-bounds.ts` and `ServerBounds.cs` bound it: its defaults, the counts it is given, held as
//! it is built, and the pace it holds what waits for a socket to.

use core::fmt;
use core::time::Duration;
use std::collections::BTreeSet;
#[cfg(feature = "http")]
use std::sync::Weak;
use std::sync::{Arc, Mutex};

use crate::failures::errors::ProgrammerError;
use crate::router::types::RouterError;
use crate::runtime::clock::{Schedule, SharedClock, Timer};
#[cfg(feature = "http")]
use crate::runtime::duration::hold_finite;
use crate::runtime::lock::locked;

#[cfg(test)]
mod tests;

/// The slowest, by default, a socket may take what waits for it once its grace passed: 240 bytes a
/// second, Kestrel's `MinResponseDataRate` (spec 15.12).
pub const MINIMUM_SEND_BYTES_PER_SECOND: u64 = 240;

/// The least time, by default, an envelope is given to be taken by its socket: 5 seconds.
pub const SEND_GRACE_PERIOD: Duration = Duration::from_secs(5);

/// How long, by default, a request's head may take to come whole: 30 seconds (spec 15.12).
pub const HEADERS_TIMEOUT: Duration = Duration::from_secs(30);

/// What a WebSocket server holds by default of messages partway, across its connections: every
/// byte their frames bring and 128 a frame (spec 15.12).
#[cfg(feature = "websocket")]
pub const MESSAGE_BYTES_BUDGET: u64 = 268_435_456;

/// The frames one WebSocket message may have by default, on every side (spec 15.3).
#[cfg(feature = "websocket")]
pub const MAXIMUM_MESSAGE_FRAMES: u64 = 16_384;

/// How long a socket closed in stages reads on and drops what still comes once its answer is
/// written, unless its client closes first: 2 seconds, as Apache httpd lingers (RFC 9112 §9.6).
pub(crate) const LINGER: Duration = Duration::from_secs(2);

/// How often what waits for a socket is judged against its deadline.
pub(crate) const CHECK: Duration = Duration::from_secs(1);

/// `value` held as a count of the option `name`: a whole number above 0.
///
/// # Errors
///
/// A [`ProgrammerError`] naming the option for 0.
pub(crate) fn hold_count(name: &str, value: u64) -> Result<u64, ProgrammerError> {
    if value == 0 {
        return Err(ProgrammerError::new(format!(
            "{name} is a whole number above 0, not 0"
        )));
    }

    Ok(value)
}

/// The two times an HTTP server waits for a head, held finite (spec 15.12): `headers_timeout`, 30 s
/// when none, then `keep_alive_timeout`, the first when none.
///
/// # Errors
///
/// A [`ProgrammerError`] naming the option off its range.
#[cfg(feature = "http")]
pub(crate) fn hold_head_times(
    headers_timeout: Option<Duration>,
    keep_alive_timeout: Option<Duration>,
) -> Result<(Duration, Duration), ProgrammerError> {
    let headers_timeout =
        hold_finite("headersTimeout", headers_timeout.unwrap_or(HEADERS_TIMEOUT))?;
    let keep_alive_timeout = hold_finite(
        "keepAliveTimeout",
        keep_alive_timeout.unwrap_or(headers_timeout),
    )?;

    Ok((headers_timeout, keep_alive_timeout))
}

/// A connection dropped behind a bound, as its server reports it on `error` (spec 15.1, 15.12):
/// its handle, then `why`, which names the bound in the spec's spelling and its value.
pub(crate) fn dropped_of(connection_handle: &str, why: &str) -> RouterError {
    RouterError::Other(Arc::new(std::io::Error::other(format!(
        "{connection_handle} is dropped: {why}"
    ))))
}

/// What a socket's pace is held to: the slowest it may take what waits, past a grace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SendPaceOptions {
    /// The slowest, in bytes a second, a socket may take what waits for it; 0 holds none.
    pub(crate) minimum_send_bytes_per_second: u64,
    /// The least time an envelope is given to be taken.
    pub(crate) send_grace_period: Duration,
}

/// Why a connection whose socket held what waits for it past its deadline is dropped, naming the
/// pace's bounds in the spec's spelling and their values (spec 15.12).
pub(crate) fn late_of(pace: &SendPaceOptions) -> String {
    format!(
        "what waits for its socket was not taken by its deadline, at minimumSendBytesPerSecond {} past sendGracePeriod {} ms",
        pace.minimum_send_bytes_per_second,
        pace.send_grace_period.as_millis()
    )
}

/// The answers one socket carries at once, as an HTTP/2 session does, in the order it was handed
/// them: the time one waits behind another counts against that other alone (spec 15.12), as Kestrel
/// holds a session's responses to one `MinResponseDataRate`.
#[derive(Debug, Default)]
pub(crate) struct SendQueue {
    places: Mutex<Places>,
}

#[derive(Debug, Default)]
struct Places {
    waiting: BTreeSet<u64>,
    last: u64,
}

impl SendQueue {
    // an answer handed to the socket: its place, behind each that waits still
    fn enter(self: &Arc<Self>) -> Place {
        let mut places = locked(&self.places);

        places.last = places.last.saturating_add(1);

        let number = places.last;

        places.waiting.insert(number);
        drop(places);

        Place {
            queue: Arc::clone(self),
            number,
        }
    }
}

// an answer's place in its socket's queue, left as it is dropped: it waits no more
struct Place {
    queue: Arc<SendQueue>,
    number: u64,
}

impl Place {
    // whether an answer handed before it still waits
    fn is_behind(&self) -> bool {
        locked(&self.queue.places)
            .waiting
            .first()
            .is_some_and(|first| *first < self.number)
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        locked(&self.queue.places).waiting.remove(&self.number);
    }
}

/// What a pace hears of its socket: what waits for it, and that what waits is late.
pub(crate) struct SendPaceHooks {
    /// The answers its socket carries beside what it judges, over HTTP; none otherwise.
    pub(crate) queue: Option<Arc<SendQueue>>,
    /// What waits for the socket right now, in bytes.
    pub(crate) unsent: Box<dyn Fn() -> u64 + Send + Sync>,
    /// What waits passed its deadline: told once.
    pub(crate) late: Box<dyn Fn() + Send + Sync>,
}

struct PaceState {
    // the envelopes handed so far: one handed as a tick read that nothing waits keeps its check
    handed: u64,
    deadline: Option<Duration>,
    // when it was last judged, or began to be, and whether it then waited behind another
    judged: Duration,
    was_behind: bool,
    place: Option<Place>,
    timer: Option<Arc<dyn Timer>>,
}

struct PaceInner {
    hooks: SendPaceHooks,
    options: SendPaceOptions,
    clock: SharedClock,
    state: Mutex<PaceState>,
}

/// Holds what waits for one socket to a pace, as Kestrel holds a response to its
/// `MinResponseDataRate` (spec 15.12): each envelope of _S_ bytes handed moves the deadline to the
/// later of now plus the longer of the grace and _S_ at the rate, and the deadline before plus that
/// time. While what it is told waits is more than none, it is judged each second, and it hears,
/// once, that what waits is past its deadline; nothing waiting, no deadline runs. The time it waits
/// behind another of its queue moves its deadline as much. A rate of 0 holds none. Its clock is the
/// platform's, whatever clock the server is given, since it bounds what the platform's socket does,
/// as the heartbeat does (decision 0011).
#[derive(Clone)]
pub(crate) struct SendPace {
    inner: Arc<PaceInner>,
}

/// The paces of the answers one connection still writes, which outlive its place in its server's
/// registry: past the deadline of one, each is lost with it (spec 15.7). None is kept by it, since
/// each pace's own `late` holds it.
#[cfg(feature = "http")]
#[derive(Default)]
pub(crate) struct Writing {
    paces: Mutex<Vec<Weak<PaceInner>>>,
}

#[cfg(feature = "http")]
impl Writing {
    /// One more, those that judge no more let go.
    pub(crate) fn enter(&self, pace: &SendPace) {
        let mut paces = locked(&self.paces);

        // ! only when it is full: a pace runs up to a second past its answer, so a connection of many
        // small ones holds thousands, and this is called under its server's lock
        if paces.len() == paces.capacity() {
            paces.retain(|pace| {
                pace.upgrade()
                    .is_some_and(|inner| SendPace { inner }.is_running())
            });

            let room = paces.len();

            paces.reserve(room);
        }

        paces.push(Arc::downgrade(&pace.inner));
    }

    /// Each lost, once.
    pub(crate) fn lose(&self) {
        let paces = core::mem::take(&mut *locked(&self.paces));

        // ! outside its lock: each lost comes back here
        for inner in paces.iter().filter_map(Weak::upgrade) {
            SendPace { inner }.lose();
        }
    }
}

impl fmt::Debug for SendPace {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SendPace")
            .field("options", &self.inner.options)
            .finish_non_exhaustive()
    }
}

impl SendPace {
    /// A pace held to `options` on `clock`, telling `hooks`.
    pub(crate) fn new(
        hooks: SendPaceHooks,
        (options, clock): (SendPaceOptions, SharedClock),
    ) -> Self {
        Self {
            inner: Arc::new(PaceInner {
                hooks,
                options,
                clock,
                state: Mutex::new(PaceState {
                    handed: 0,
                    deadline: None,
                    judged: Duration::ZERO,
                    was_behind: false,
                    place: None,
                    timer: None,
                }),
            }),
        }
    }

    /// An envelope of `bytes` handed to the socket: its deadline moved, its check armed.
    pub(crate) fn hand(&self, bytes: u64) {
        let inner = &self.inner;
        let rate = inner.options.minimum_send_bytes_per_second;

        if rate == 0 {
            return;
        }

        // its bytes at its rate, to the millisecond
        let takes =
            Duration::from_millis(bytes.saturating_mul(1_000).checked_div(rate).unwrap_or(0));
        let now = inner.clock.monotonic();
        let earliest = now.saturating_add(takes.max(inner.options.send_grace_period));
        let mut state = locked(&inner.state);

        state.handed = state.handed.wrapping_add(1);
        state.deadline = Some(state.deadline.map_or(earliest, |before| {
            earliest.max(before.saturating_add(takes))
        }));

        if state.timer.is_none() {
            state.judged = now;
            state.place = inner.hooks.queue.as_ref().map(SendQueue::enter);
            state.was_behind = state.place.as_ref().is_some_and(Place::is_behind);

            let weak = Arc::downgrade(inner);
            let armed = inner.clock.arm(
                Schedule::Every(CHECK),
                Box::new(move || {
                    if let Some(inner) = weak.upgrade() {
                        Self { inner }.judge();
                    }
                }),
            );

            // a clock that arms no timer holds no pace: nothing it could judge by
            state.timer = armed.ok();
        }
    }

    /// Whether it still judges what waits.
    #[cfg(feature = "http")]
    pub(crate) fn is_running(&self) -> bool {
        locked(&self.inner.state).timer.is_some()
    }

    /// Whether it judges something that still waits.
    #[cfg(feature = "http")]
    pub(crate) fn is_waiting(&self) -> bool {
        self.is_running() && (self.inner.hooks.unsent)() > 0
    }

    /// What still waits is late now, lost with another's; nothing where none waits, or nothing is
    /// judged.
    #[cfg(feature = "http")]
    pub(crate) fn lose(&self) {
        if self.is_waiting() {
            self.stop();
            (self.inner.hooks.late)();
        }
    }

    /// Nothing more is judged: the socket is gone, or done.
    pub(crate) fn stop(&self) {
        self.stop_unless_handed_since(None);
    }

    // stops it, unless an envelope was handed since `handed` of them were, where given
    fn stop_unless_handed_since(&self, handed: Option<u64>) {
        let timer = {
            let mut state = locked(&self.inner.state);

            if handed.is_some_and(|handed| handed != state.handed) {
                return;
            }

            state.deadline = None;
            state.place = None;
            state.timer.take()
        };

        if let Some(timer) = timer {
            timer.cancel();
        }
    }

    // each second while it runs: nothing waiting, it stops; what waits past its deadline is late
    fn judge(&self) {
        let inner = &self.inner;
        let handed = locked(&inner.state).handed;

        // ! never read under its lock: a gateway's response takes one of its own to tell
        if (inner.hooks.unsent)() == 0 {
            self.stop_unless_handed_since(Some(handed));

            return;
        }

        let now = inner.clock.monotonic();
        let mut state = locked(&inner.state);

        // * the time since it was last judged is not its own where it waited behind another, the
        // second in which that other ended included
        if state.was_behind {
            let waited = now.saturating_sub(state.judged);

            state.deadline = state
                .deadline
                .map(|deadline| deadline.saturating_add(waited));
        }

        state.judged = now;
        state.was_behind = state.place.as_ref().is_some_and(Place::is_behind);

        let is_late = state.deadline.is_some_and(|deadline| now > deadline);

        drop(state);

        if is_late {
            self.stop();
            (inner.hooks.late)();
        }
    }
}
