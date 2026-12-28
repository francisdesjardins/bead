use core::fmt;
use core::time::Duration;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use super::*;
use crate::runtime::clock::{Clock, TimerCallback};

type Armed = Vec<(Schedule, Arc<Mutex<TimerCallback>>, Arc<AtomicBool>)>;

// * the platform's timers, read for their period and fired by hand, and its reading moved by hand:
// the other sides' `spyIntervals`
#[derive(Default)]
struct HandClock {
    now: AtomicU64,
    armed: Mutex<Armed>,
}

impl fmt::Debug for HandClock {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("HandClock").finish_non_exhaustive()
    }
}

#[derive(Debug)]
struct HandTimer(Arc<AtomicBool>);

impl Timer for HandTimer {
    fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

impl Clock for HandClock {
    fn monotonic(&self) -> Duration {
        Duration::from_millis(self.now.load(Ordering::SeqCst))
    }

    fn wall(&self) -> SystemTime {
        SystemTime::UNIX_EPOCH
    }

    fn arm(
        &self,
        schedule: Schedule,
        callback: TimerCallback,
    ) -> Result<Arc<dyn Timer>, ProgrammerError> {
        let cancelled = Arc::new(AtomicBool::new(false));

        self.armed.lock().unwrap().push((
            schedule,
            Arc::new(Mutex::new(callback)),
            Arc::clone(&cancelled),
        ));

        Ok(Arc::new(HandTimer(cancelled)))
    }
}

impl HandClock {
    fn pass(&self, milliseconds: u64) {
        self.now.fetch_add(milliseconds, Ordering::SeqCst);
    }

    fn schedules(&self) -> Vec<Schedule> {
        self.armed
            .lock()
            .unwrap()
            .iter()
            .map(|(schedule, ..)| *schedule)
            .collect()
    }

    fn is_cancelled(&self, index: usize) -> bool {
        self.armed.lock().unwrap()[index].2.load(Ordering::SeqCst)
    }

    // a beat of the timer armed `index`th, unless it was cancelled
    fn beat(&self, index: usize) {
        let (callback, cancelled) = {
            let armed = self.armed.lock().unwrap();

            (Arc::clone(&armed[index].1), Arc::clone(&armed[index].2))
        };

        if !cancelled.load(Ordering::SeqCst) {
            (callback.lock().unwrap())();
        }
    }
}

fn options_of(rate: u64, grace: u64) -> SendPaceOptions {
    SendPaceOptions {
        minimum_send_bytes_per_second: rate,
        send_grace_period: Duration::from_millis(grace),
    }
}

fn pace_of(
    clock: &Arc<HandClock>,
    (unsent, late): (&Arc<AtomicU64>, Box<dyn Fn() + Send + Sync>),
    options: &SendPaceOptions,
) -> SendPace {
    let unsent = Arc::clone(unsent);
    let shared: SharedClock = Arc::<HandClock>::clone(clock);

    SendPace::new(
        SendPaceHooks {
            queue: None,
            unsent: Box::new(move || unsent.load(Ordering::SeqCst)),
            late,
        },
        (*options, shared),
    )
}

#[test]
fn holds_what_waits_to_its_pace_a_deadline_the_longer_of_its_grace_and_its_bytes_at_its_rate_judged_each_second_late_once_past_it()
 {
    let clock = Arc::new(HandClock::default());
    let unsent = Arc::new(AtomicU64::new(0));
    let lates = Arc::new(Mutex::new(Vec::new()));
    let told = Arc::clone(&lates);
    let seen = Arc::clone(&unsent);
    let pace = pace_of(
        &clock,
        (
            &unsent,
            Box::new(move || told.lock().unwrap().push(seen.load(Ordering::SeqCst))),
        ),
        &options_of(1_000, 40),
    );

    // 10 bytes take 10 ms at its rate: its grace stands
    unsent.store(10, Ordering::SeqCst);
    pace.hand(10);

    assert_eq!(
        clock.schedules(),
        vec![Schedule::Every(CHECK)],
        "one check, each second"
    );

    clock.beat(0);

    assert!(lates.lock().unwrap().is_empty(), "within its grace");

    clock.pass(60);
    clock.beat(0);

    // late once, and judged no more
    assert_eq!(*lates.lock().unwrap(), vec![10], "late once");
    assert!(clock.is_cancelled(0), "its check stopped");
}

#[test]
fn judges_what_is_handed_as_a_tick_of_its_timer_finds_nothing_waiting() {
    let clock = Arc::new(HandClock::default());
    let shared: SharedClock = Arc::<HandClock>::clone(&clock);
    let waits = Arc::new(AtomicU64::new(0));
    let lates = Arc::new(AtomicU64::new(0));
    let handing: Arc<Mutex<Option<SendPace>>> = Arc::default();
    let pace = SendPace::new(
        SendPaceHooks {
            queue: None,
            unsent: {
                let (waits, handing) = (Arc::clone(&waits), Arc::clone(&handing));

                Box::new(move || {
                    let read = waits.load(Ordering::SeqCst);
                    let next = handing.lock().unwrap().take();

                    // * a WebSocket's next message, handed as this one was read
                    if let Some(pace) = next {
                        waits.store(10, Ordering::SeqCst);
                        pace.hand(10);
                    }

                    read
                })
            },
            late: {
                let lates = Arc::clone(&lates);

                Box::new(move || {
                    lates.fetch_add(1, Ordering::SeqCst);
                })
            },
        },
        (options_of(1_000, 40), shared),
    );

    pace.hand(10);
    *handing.lock().unwrap() = Some(pace.clone());
    clock.beat(0);
    clock.pass(60);
    clock.beat(clock.schedules().len() - 1);

    assert_eq!(lates.load(Ordering::SeqCst), 1, "late once");
    pace.stop();
}

#[test]
fn moves_its_deadline_by_the_time_each_envelope_takes_the_later_of_now_and_the_deadline_before_and_runs_none_while_nothing_waits()
 {
    let clock = Arc::new(HandClock::default());
    let unsent = Arc::new(AtomicU64::new(0));
    let is_late = Arc::new(AtomicBool::new(false));
    let late = Arc::clone(&is_late);
    let pace = pace_of(
        &clock,
        (
            &unsent,
            Box::new(move || late.store(true, Ordering::SeqCst)),
        ),
        &options_of(1_000, 20),
    );

    // two envelopes of 50 bytes: 50 ms each, the second after the first
    unsent.store(100, Ordering::SeqCst);
    pace.hand(50);
    pace.hand(50);
    clock.pass(60);
    clock.beat(0);

    assert!(!is_late.load(Ordering::SeqCst), "within its 100 ms");

    clock.pass(60);
    clock.beat(0);

    assert!(is_late.load(Ordering::SeqCst), "past its 100 ms");

    // nothing waiting, its check stops, and the next envelope starts from now
    let next = pace_of(
        &clock,
        (&unsent, Box::new(|| panic!("nothing waited"))),
        &options_of(1_000, 20),
    );

    unsent.store(0, Ordering::SeqCst);
    next.hand(10);
    clock.beat(1);

    assert!(clock.is_cancelled(1), "its check stopped");
}

#[test]
fn counts_none_of_the_time_what_it_judges_waits_behind_another_of_its_queue_and_judges_it_by_its_own_once_that_one_ends()
 {
    let clock = Arc::new(HandClock::default());
    let queue = Arc::new(SendQueue::default());
    let unsent = Arc::new(AtomicU64::new(1));
    let lates = Arc::new(Mutex::new(Vec::new()));
    let handed = |name: &'static str, bytes: u64| {
        let (waiting, told) = (Arc::clone(&unsent), Arc::clone(&lates));
        let shared: SharedClock = Arc::<HandClock>::clone(&clock);
        let pace = SendPace::new(
            SendPaceHooks {
                queue: Some(Arc::clone(&queue)),
                unsent: Box::new(move || waiting.load(Ordering::SeqCst)),
                late: Box::new(move || told.lock().unwrap().push(name)),
            },
            (options_of(1_000, 1_500), shared),
        );

        pace.hand(bytes);
        pace
    };
    let pass = |seconds: usize| {
        for _ in 0..seconds {
            clock.pass(1_000);

            for index in 0..clock.schedules().len() {
                clock.beat(index);
            }
        }

        lates.lock().unwrap().clone()
    };

    // 4,500 bytes take 4.5 s at the rate, and the two behind them have the grace alone
    let paces = [
        handed("first", 4_500),
        handed("second", 10),
        handed("third", 10),
    ];

    assert!(pass(4).is_empty(), "each within its time");
    assert_eq!(pass(1), ["first"], "past its 4.5 s");

    // the second has its own 1.5 s from there, then the third its own
    assert_eq!(pass(1), ["first"], "the second's grace begun");
    assert_eq!(pass(1), ["first", "second"], "past its 1.5 s");
    assert_eq!(pass(1), ["first", "second"], "the third's grace begun");

    // taken, it leaves its queue, and one handed then waits behind none
    unsent.store(0, Ordering::SeqCst);
    pass(1);
    unsent.store(1, Ordering::SeqCst);

    let fourth = handed("fourth", 10);

    assert_eq!(pass(1), ["first", "second"], "the fourth within its grace");
    assert_eq!(pass(1), ["first", "second", "fourth"], "past its 1.5 s");
    assert!(locked(&queue.places).waiting.is_empty(), "none waits");
    drop((paces, fourth));
}

// spec 15.7
#[cfg(feature = "http")]
#[test]
fn loses_what_waits_with_another_once_and_nothing_where_none_waits_or_its_pace_stopped() {
    let clock = Arc::new(HandClock::default());
    let lates = Arc::new(Mutex::new(Vec::new()));
    let handed = |name: &'static str, waiting: u64| {
        let told = Arc::clone(&lates);
        let pace = pace_of(
            &clock,
            (
                &Arc::new(AtomicU64::new(waiting)),
                Box::new(move || told.lock().unwrap().push(name)),
            ),
            &options_of(1_000, 1_500),
        );

        pace.hand(10);
        pace
    };
    let (waiting, taken, stopped) = (
        handed("waiting", 1),
        handed("taken", 0),
        handed("stopped", 1),
    );

    stopped.stop();

    for pace in [&waiting, &taken, &stopped, &waiting] {
        pace.lose();
    }

    assert_eq!(*lates.lock().unwrap(), ["waiting"], "once");
    assert!(clock.is_cancelled(0), "judged no more");
}

// * each answer enters under its server's lock, and its pace runs up to a second past it
#[cfg(feature = "http")]
#[test]
fn goes_through_the_answers_a_connection_writes_only_as_its_list_is_full_and_keeps_none_past_it() {
    let clock = Arc::new(HandClock::default());
    let writing = Writing::default();
    let enter_done = || {
        let pace = pace_of(
            &clock,
            (&Arc::new(AtomicU64::new(1)), Box::new(|| {})),
            &options_of(1_000, 1_500),
        );

        pace.hand(10);
        writing.enter(&pace);
        pace.stop();
    };

    locked(&writing.paces).reserve(8);

    for _ in 0..8 {
        enter_done();
    }

    assert_eq!(
        locked(&writing.paces).len(),
        8,
        "none let go before it is full"
    );

    let room = locked(&writing.paces).capacity();

    for _ in 0..1_000 {
        enter_done();
    }

    assert_eq!(
        locked(&writing.paces).capacity(),
        room,
        "each done let go as it is full"
    );
}

#[test]
fn holds_none_at_a_rate_of_0_and_its_defaults_are_kestrel_s_240_bytes_a_second_past_5_s() {
    let clock = Arc::new(HandClock::default());
    let unsent = Arc::new(AtomicU64::new(1));
    let pace = pace_of(
        &clock,
        (&unsent, Box::new(|| panic!("no pace held"))),
        &options_of(0, 1),
    );

    pace.hand(1_000_000);

    assert!(clock.schedules().is_empty(), "no check armed");
    assert_eq!(
        (
            MINIMUM_SEND_BYTES_PER_SECOND,
            SEND_GRACE_PERIOD,
            HEADERS_TIMEOUT
        ),
        (240, Duration::from_secs(5), Duration::from_secs(30)),
        "its defaults"
    );
}

// spec 15.1, 15.12
#[test]
fn reports_a_connection_dropped_behind_its_pace_by_its_handle_naming_minimum_send_bytes_per_second_and_send_grace_period_with_their_values()
 {
    let dropped = dropped_of(
        "type=HTTP;ip=192.0.2.9;ordinal=1",
        &late_of(&SendPaceOptions {
            minimum_send_bytes_per_second: 240,
            send_grace_period: Duration::from_secs(5),
        }),
    );

    assert_eq!(
        dropped.to_string(),
        "type=HTTP;ip=192.0.2.9;ordinal=1 is dropped: what waits for its socket was not taken by its deadline, at minimumSendBytesPerSecond 240 past sendGracePeriod 5000 ms",
        "its words"
    );
}

#[test]
fn holds_a_whole_number_above_0_or_from_0_where_0_holds_none_and_refuses_any_other_naming_its_option()
 {
    assert_eq!(hold_count("n", 1).unwrap(), 1, "a whole number above 0");
    assert_eq!(
        hold_count("n", 0).unwrap_err().to_string(),
        "n is a whole number above 0, not 0",
        "0 refused, its option named"
    );
}

#[test]
fn send_pace_diagnostics_name_its_bounds_without_reading_its_hooks() {
    let clock = Arc::new(HandClock::default());
    let unsent = Arc::new(AtomicU64::new(0));
    let options = options_of(1_000, 40);
    let pace = pace_of(
        &clock,
        (&unsent, Box::new(|| panic!("formatting drops no socket"))),
        &options,
    );
    assert_eq!(
        format!("{pace:?}"),
        "SendPace { options: SendPaceOptions { minimum_send_bytes_per_second: 1000, send_grace_period: 40ms }, .. }"
    );
}
