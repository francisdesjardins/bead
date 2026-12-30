//! What a point holds for each tool: its bounds, its lapse, and the sources its watches hear.

use core::time::Duration;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use serde_json::{Value, json};

use super::{DebugWatches, Pulled};
use crate::debug::debug_records::{DebugTold, DebugToldListener};
use crate::debug::debug_sources::{DebugSide, DebugSource, DebugSourceOptions, DebugSources};
use crate::debug::{DebugDirection, DebugType};
use crate::failures::errors::ProgrammerError;
use crate::router::types::ConnectionHandle;
use crate::runtime::clock::{Clock, Schedule, SharedClock, Timer, TimerCallback};
use crate::runtime::lock::locked;
use crate::service::manager::{DebugEvent, TracedError};
use crate::testing::SteppingClock;

type Listeners = Arc<Mutex<BTreeMap<usize, DebugToldListener>>>;

/// A source a test tells by hand, and how many listen to it.
#[derive(Clone, Default)]
struct HandSource {
    listeners: Listeners,
}

impl HandSource {
    // the source, as a point takes it
    fn source(&self) -> DebugSource {
        let listeners = Arc::clone(&self.listeners);

        DebugSource::new(
            (DebugSide::Server, &DebugSourceOptions::new("told by hand")),
            Arc::new(move |listener| {
                let listeners = Arc::clone(&listeners);
                let mut held = locked(&listeners);
                let at = held
                    .keys()
                    .next_back()
                    .map_or(0, |last| last.saturating_add(1));

                held.insert(at, listener);
                drop(held);

                Box::new(move || drop(locked(&listeners).remove(&at)))
            }),
        )
    }

    fn listening(&self) -> usize {
        locked(&self.listeners).len()
    }

    fn tell(&self, told: DebugTold<'_>) {
        let listeners: Vec<_> = locked(&self.listeners).values().cloned().collect();

        for listener in listeners {
            listener(told);
        }
    }

    // tells so many connections opened, at 0 and each millisecond after
    fn tell_opened(&self, count: i64) {
        let handle: ConnectionHandle = Arc::from("c");

        for at in 0..count {
            self.tell(DebugTold::Connection {
                at,
                connection_handle: &handle,
                is_open: true,
            });
        }
    }
}

struct Watched {
    clock: Arc<SteppingClock>,
    sources: DebugSources,
    told: HandSource,
    id: u32,
    watches: DebugWatches,
}

impl Watched {
    fn new() -> Self {
        let clock = SteppingClock::new(SystemTime::UNIX_EPOCH);
        let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
        let sources = DebugSources::new();
        let told = HandSource::default();
        let id = sources.register(told.source());
        let watches = DebugWatches::new(&sources, &shared);

        Self {
            clock,
            sources,
            told,
            id,
            watches,
        }
    }

    fn try_pull(&self, connection: &str) -> Option<Pulled> {
        self.watches
            .pull(&Arc::from(connection))
            .expect("a clock that arms")
    }

    fn pull(&self, connection: &str) -> Pulled {
        self.try_pull(connection).expect("a watch")
    }
}

fn nothing(watch: u32) -> Pulled {
    Pulled {
        dropped: 0,
        records: Vec::new(),
        watch,
    }
}

fn at_of(record: Option<&Value>) -> Option<i64> {
    record?.get("at")?.as_i64()
}

// debugging 14.9
#[tokio::test]
async fn a_watch_starts_at_its_first_pull_and_gives_what_it_held_in_order_a_thousand_records_a_pull()
 {
    let watched = Watched::new();

    watched.told.tell_opened(1);
    assert_eq!(watched.told.listening(), 0, "no pull came yet");
    assert_eq!(watched.pull("a"), nothing(1), "nothing held before it");
    assert_eq!(watched.told.listening(), 1, "it listens from then on");

    watched.told.tell_opened(1_500);

    let (first, second) = (watched.pull("a").records, watched.pull("a").records);

    assert_eq!((first.len(), second.len()), (1_000, 500), "a thousand");
    assert_eq!(
        [
            at_of(first.first()),
            at_of(first.last()),
            at_of(second.first()),
            at_of(second.last())
        ],
        [Some(0), Some(999), Some(1_000), Some(1_499)],
        "the oldest first"
    );
    assert_eq!(watched.pull("a"), nothing(1), "all given");
}

// debugging 14.9
#[tokio::test]
async fn a_watch_holds_5_000_records_and_counts_once_those_it_let_go_past_them() {
    let watched = Watched::new();

    watched.pull("a");
    watched.told.tell_opened(5_010);

    assert_eq!(watched.pull("a").dropped, 10, "past them");
    assert_eq!(watched.pull("a").dropped, 0, "counted once");
}

// an error whose words panic, as an application's own may
#[derive(Debug)]
struct Unreadable;

impl core::fmt::Display for Unreadable {
    fn fmt(&self, _formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        panic!("unreadable")
    }
}

impl std::error::Error for Unreadable {}

// debugging 14.9
#[tokio::test]
async fn a_record_that_cannot_be_made_is_counted_and_throws_nothing_into_the_call_it_tells() {
    let watched = Watched::new();
    let error: TracedError = Arc::new(Unreadable);
    let event = DebugEvent {
        call_id: None,
        connection_handle: None,
        direction: DebugDirection::Rx,
        duration: None,
        options: None,
        procedure_id: 1,
        procedure_name: "echo".to_owned(),
        rx: None,
        service_id: 1,
        service_revision: 1,
        started_at: 0,
        tx: None,
        call_type: DebugType::Request,
    };

    watched.pull("a");
    watched.told.tell(DebugTold::Call {
        error: Some(&error),
        event: &event,
    });

    assert_eq!(
        watched.pull("a"),
        Pulled {
            dropped: 1,
            ..nothing(1)
        },
        "counted"
    );
}

// debugging 14.10
#[tokio::test]
async fn a_watch_no_pull_reads_for_10_seconds_ends_and_the_next_pull_starts_another() {
    let watched = Watched::new();
    let almost = Duration::from_millis(9_999);

    watched.pull("a");
    watched.clock.advance(almost).await;
    watched.pull("a");
    watched.told.tell_opened(1);
    watched.clock.advance(almost).await;
    assert_eq!(watched.told.listening(), 1, "a pull armed it anew");

    watched.clock.advance(Duration::from_millis(1)).await;
    assert_eq!(watched.told.listening(), 0, "ended");
    watched.told.tell_opened(1);
    assert_eq!(watched.pull("a"), nothing(2), "another");
}

// the clock of a process held at a breakpoint: what is due fires once as it goes on, and what that
// arms waits
#[derive(Default)]
struct HeldClock {
    armed: Mutex<Vec<TimerCallback>>,
}

impl HeldClock {
    fn go_on(&self) {
        let due = core::mem::take(&mut *locked(&self.armed));

        for mut callback in due {
            callback();
        }
    }
}

impl core::fmt::Debug for HeldClock {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter.debug_struct("HeldClock").finish_non_exhaustive()
    }
}

#[derive(Debug)]
struct HeldTimer;

impl Timer for HeldTimer {
    fn cancel(&self) {}
}

impl Clock for HeldClock {
    fn monotonic(&self) -> Duration {
        Duration::ZERO
    }

    fn wall(&self) -> SystemTime {
        SystemTime::UNIX_EPOCH
    }

    fn arm(
        &self,
        _schedule: Schedule,
        callback: TimerCallback,
    ) -> Result<Arc<dyn Timer>, ProgrammerError> {
        locked(&self.armed).push(callback);

        Ok(Arc::new(HeldTimer))
    }
}

// debugging 14.10
#[test]
fn a_watch_goes_on_in_a_process_held_past_its_lapse_which_reads_its_pull_after_its_timer() {
    let clock = Arc::new(HeldClock::default());
    let shared: SharedClock = Arc::<HeldClock>::clone(&clock);
    let sources = DebugSources::new();
    let told = HandSource::default();

    sources.register(told.source());

    let watches = DebugWatches::new(&sources, &shared);
    let connection: ConnectionHandle = Arc::from("a");

    watches.pull(&connection).expect("a clock that arms");
    told.tell_opened(1);
    clock.go_on();

    let pulled = watches
        .pull(&connection)
        .expect("a clock that arms")
        .expect("a watch");

    assert_eq!((pulled.records.len(), pulled.watch), (1, 1), "it goes on");
}

// debugging 14.10
#[tokio::test]
async fn a_point_holds_4_watches_refuses_a_fifth_and_takes_it_once_one_ends() {
    let watched = Watched::new();

    for connection in ["a", "b", "c", "d"] {
        watched.pull(connection);
    }

    assert_eq!(watched.try_pull("e"), None, "a fifth");
    assert_eq!(watched.pull("a").watch, 1, "one held goes on");
    assert_eq!(watched.told.listening(), 4, "four listen");
    watched.watches.end(&Arc::from("b"));
    watched.watches.end(&Arc::from("b"));
    assert_eq!(watched.pull("e").watch, 5, "taken once one ended");
}

// debugging 14.2, 14.9
#[tokio::test]
async fn a_watch_hears_a_source_registered_later_by_its_number_and_one_withdrawn_no_more() {
    let watched = Watched::new();
    let later = HandSource::default();

    watched.pull("a");
    watched.sources.register(later.source());
    later.tell_opened(1);
    watched.sources.withdraw(watched.id);
    watched.told.tell_opened(1);

    assert_eq!(
        watched.pull("a").records,
        [
            json!({ "at": 0, "connectionHandle": "c", "isOpen": true, "kind": "connection", "source": 2 })
        ],
        "the later one alone"
    );
    assert_eq!(watched.told.listening(), 0, "withdrawn, it is let go");
}

// debugging 14.10
#[test]
#[expect(
    clippy::disallowed_methods,
    reason = "a connection closes on another thread as its first pull is read"
)]
fn a_watch_ended_as_its_first_pull_starts_it_follows_the_sources_no_more() {
    let watched = Watched::new();
    let connection: ConnectionHandle = Arc::from("a");

    let has_pulled = AtomicBool::new(false);

    std::thread::scope(|scope| {
        scope.spawn(|| {
            for _ in 0..50_000 {
                watched.pull("a");
            }

            has_pulled.store(true, Ordering::Relaxed);
        });
        scope.spawn(|| {
            while !has_pulled.load(Ordering::Relaxed) {
                watched.watches.end(&connection);
            }
        });
    });
    watched.watches.end(&connection);

    let calls = Arc::new(AtomicUsize::new(0));

    watched.sources.register(DebugSource::new(
        (DebugSide::Server, &DebugSourceOptions::new("counted")),
        Arc::new({
            let calls = Arc::clone(&calls);

            move |_| {
                calls.fetch_add(1, Ordering::Relaxed);

                Box::new(|| {})
            }
        }),
    ));
    assert_eq!(calls.load(Ordering::Relaxed), 0, "nothing follows");
}
