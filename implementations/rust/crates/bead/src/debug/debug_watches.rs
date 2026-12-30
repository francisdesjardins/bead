//! What a debugging point holds for the tools that read it (debugging 14.9, 14.10; decision 0065):
//! one watch a connection, bounded, which listens to the sources from its first pull until no pull
//! comes. It knows no server and no token.

use core::fmt;
use core::time::Duration;
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex, Weak};

use serde_json::Value;

use super::debug_records::{DebugTold, debug_record_of};
use super::debug_sources::{DebugSources, DebugSourcesListener, DebugStop, RegisteredSource};
use crate::failures::errors::ProgrammerError;
use crate::router::types::ConnectionHandle;
use crate::runtime::clock::{Schedule, SharedClock, Timer};
use crate::runtime::lock::locked;
use crate::transport::caught;

#[cfg(test)]
mod tests;

/// Half of the 10 seconds a watch no pull reads goes on (debugging 14.10).
pub(crate) const HALF_LAPSE: Duration = Duration::from_secs(5);

/// The records a watch holds between two pulls (debugging 14.9).
pub(crate) const HELD_RECORDS: usize = 5_000;

/// The records a pull gives at most (debugging 14.9).
pub(crate) const PULLED_RECORDS: usize = 1_000;

/// The watches a point holds at once (debugging 14.10).
pub(crate) const WATCHES: usize = 4;

/// What a pull gives.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Pulled {
    /// The records let go since the pull before, past what a watch holds.
    pub(crate) dropped: u64,
    /// The records, the oldest first.
    pub(crate) records: Vec<Value>,
    /// The watch's number, which another watch of the same connection does not take.
    pub(crate) watch: u32,
}

#[derive(Default)]
struct Held {
    records: VecDeque<Value>,
    dropped: u64,
}

#[derive(Default)]
struct Listening {
    // what stops listening to each source, by its number
    stops: BTreeMap<u32, DebugStop>,
    has_ended: bool,
}

struct Watch {
    number: u32,
    held: Arc<Mutex<Held>>,
    listening: Mutex<Listening>,
}

fn hold(held: &Mutex<Held>, (source, told): (u32, DebugTold<'_>)) {
    // ! this runs in the router's turn: a record that cannot be made, for an error whose words
    // panic, is counted and never thrown into the call it tells
    let record = if locked(held).records.len() < HELD_RECORDS {
        caught(("a record", || debug_record_of(source, told))).ok()
    } else {
        None
    };
    let mut held = locked(held);

    match record {
        Some(record) if held.records.len() < HELD_RECORDS => held.records.push_back(record),
        Some(_) | None => held.dropped = held.dropped.saturating_add(1),
    }
}

impl DebugSourcesListener for Watch {
    fn on_registered(&self, registered: &RegisteredSource) {
        let id = registered.id;
        let held = Arc::clone(&self.held);

        let stop = registered
            .source
            .watch(Arc::new(move |told| hold(&held, (id, told))));
        let mut listening = locked(&self.listening);

        if listening.has_ended {
            drop(listening);
            stop();
        } else {
            listening.stops.insert(id, stop);
        }
    }

    fn on_withdrawn(&self, id: u32) {
        let stop = locked(&self.listening).stops.remove(&id);

        if let Some(stop) = stop {
            stop();
        }
    }
}

impl Watch {
    fn take(&self) -> Pulled {
        let mut held = locked(&self.held);
        let count = held.records.len().min(PULLED_RECORDS);

        Pulled {
            dropped: core::mem::take(&mut held.dropped),
            records: held.records.drain(..count).collect(),
            watch: self.number,
        }
    }
}

struct Following {
    watch: Arc<Watch>,
    listener: Arc<dyn DebugSourcesListener>,
    lapse: Option<Arc<dyn Timer>>,
    // which arming of its lapse stands
    arming: u64,
}

#[derive(Default)]
struct Watching {
    last: u32,
    followed: BTreeMap<ConnectionHandle, Following>,
}

struct Shared {
    sources: DebugSources,
    clock: SharedClock,
    // ! taken before the sources' own lock and before those of what a source listens to; what a
    // source tells takes its watch's alone, in whichever lock its router holds
    watching: Mutex<Watching>,
}

impl Shared {
    // ! in two halves: a process held at a breakpoint goes on with its timer due, maybe before it
    // reads the pull that came meanwhile, and the second half leaves that pull its time
    fn lapse(
        self: &Arc<Self>,
        (connection, arming): (&ConnectionHandle, u64),
        is_last: bool,
    ) -> Result<(), ProgrammerError> {
        let shared: Weak<Self> = Arc::downgrade(self);
        let lapsing = Arc::clone(connection);
        let lapse = self.clock.arm(
            Schedule::Once(HALF_LAPSE),
            Box::new(move || {
                let Some(shared) = shared.upgrade() else {
                    return;
                };

                if is_last {
                    shared.end((&lapsing, Some(arming)));
                } else if let Some(next) = shared.halfway((&lapsing, arming))
                    && shared.lapse((&lapsing, next), true).is_err()
                {
                    // a clock that arms no second half ends the watch at its first
                    shared.end((&lapsing, Some(next)));
                }
            }),
        )?;
        let past = {
            let mut watching = locked(&self.watching);

            match watching.followed.get_mut(connection) {
                Some(following) if following.arming == arming => following.lapse.replace(lapse),
                // ended, or armed anew by a pull beside this one: this lapse is of no use
                Some(_) | None => Some(lapse),
            }
        };

        if let Some(past) = past {
            past.cancel();
        }

        Ok(())
    }

    // the number of its lapse's second half; none when a pull armed it anew, or it ended
    fn halfway(&self, (connection, arming): (&ConnectionHandle, u64)) -> Option<u64> {
        locked(&self.watching)
            .followed
            .get_mut(connection)
            .filter(|following| following.arming == arming)
            .map(|following| {
                following.arming = following.arming.saturating_add(1);
                following.arming
            })
    }

    fn end(&self, (connection, arming): (&ConnectionHandle, Option<u64>)) {
        let following = {
            let mut watching = locked(&self.watching);

            // ! a lapse that comes as a pull does finds the watch armed anew, and leaves it
            if arming.is_some_and(|arming| {
                watching
                    .followed
                    .get(connection)
                    .is_none_or(|following| following.arming != arming)
            }) {
                return;
            }

            watching.followed.remove(connection)
        };
        let Some(following) = following else {
            return;
        };

        if let Some(lapse) = following.lapse {
            lapse.cancel();
        }

        self.sources.unfollow(&following.listener);

        let stops = {
            let mut listening = locked(&following.watch.listening);

            listening.has_ended = true;
            core::mem::take(&mut listening.stops)
        };

        for stop in stops.into_values() {
            stop();
        }
    }
}

/// The watches of one debugging point, each by the connection that reads it. A clone is the same
/// watches.
#[derive(Clone)]
pub(crate) struct DebugWatches {
    shared: Arc<Shared>,
}

impl fmt::Debug for DebugWatches {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DebugWatches")
            .field("watches", &locked(&self.shared.watching).followed.len())
            .finish_non_exhaustive()
    }
}

impl DebugWatches {
    /// The watches of `sources`, their lapse on `clock`.
    pub(crate) fn new(sources: &DebugSources, clock: &SharedClock) -> Self {
        Self {
            shared: Arc::new(Shared {
                sources: sources.clone(),
                clock: Arc::clone(clock),
                watching: Mutex::new(Watching::default()),
            }),
        }
    }

    // the watch of `connection`, started when it has none and the point holds one more, with the
    // number of its lapse's next arming; none past those a point holds
    fn read(&self, connection: &ConnectionHandle) -> Option<(Arc<Watch>, u64)> {
        let mut watching = locked(&self.shared.watching);

        if let Some(following) = watching.followed.get_mut(connection) {
            following.arming = following.arming.saturating_add(1);

            return Some((Arc::clone(&following.watch), following.arming));
        }

        if watching.followed.len() >= WATCHES {
            return None;
        }

        watching.last = watching.last.saturating_add(1);

        let watch = Arc::new(Watch {
            number: watching.last,
            held: Arc::default(),
            listening: Mutex::default(),
        });
        let listener: Arc<dyn DebugSourcesListener> = Arc::<Watch>::clone(&watch);

        watching.followed.insert(
            Arc::clone(connection),
            Following {
                watch: Arc::clone(&watch),
                listener: Arc::clone(&listener),
                lapse: None,
                arming: 0,
            },
        );
        // ! before the lock goes: its connection's close, which ends it, finds it following
        self.shared.sources.follow(&listener);
        drop(watching);

        Some((watch, 0))
    }

    /// What a connection's watch held since its last pull, the oldest first; its first pull starts
    /// the watch. None when it would start one past those a point holds.
    ///
    /// # Errors
    ///
    /// What the clock refuses the watch's lapse with: the watch is ended.
    pub(crate) fn pull(
        &self,
        connection: &ConnectionHandle,
    ) -> Result<Option<Pulled>, ProgrammerError> {
        let Some((watch, arming)) = self.read(connection) else {
            return Ok(None);
        };

        if let Err(refused) = self.shared.lapse((connection, arming), false) {
            self.end(connection);

            return Err(refused);
        }

        Ok(Some(watch.take()))
    }

    /// Ends a connection's watch, when it has one.
    pub(crate) fn end(&self, connection: &ConnectionHandle) {
        self.shared.end((connection, None));
    }
}
