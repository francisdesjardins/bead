//! A registry of Bead's metrics (`spec/debugging.md` 7 to 12): what the routers given it count,
//! summed, and its exposition in the Prometheus text format 0.0.4, byte for byte as both other
//! sides write it, an application's own gauges and counters in it. Bead opens no port.

use core::fmt;
use core::num::NonZeroU16;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::envelope::constants::{FailureScope, ProtocolCode};
use crate::failures::errors::ProgrammerError;
use crate::failures::failure::Failure;
use crate::service::identity::{Procedure, are_one_name};

mod exposition_writer;
mod families;
mod readings;

pub use families::{MetricFamily, MetricFamilyOptions};
pub use readings::{MetricReading, MetricSample};

use self::exposition_writer::{ExpositionText, ExpositionWriter, FamilyHead, label_value_of};
use self::families::{DeclaredFamilies, FamilyType, MetricFamilies};
use self::readings::{MetricReadings, ReadingsOf};

#[cfg(test)]
mod tests;

/// What an exposition is given as.
pub const METRICS_CONTENT_TYPE: &str = "text/plain; version=0.0.4; charset=utf-8";

// the procedures each group of families names at most, when nothing else is given
const MAXIMUM_PROCEDURES: usize = 1_000;

/// How a registry is built when its options say nothing: 1000 procedures at most in each group of
/// families.
pub const METRICS_REGISTRY_DEFAULTS: MetricsRegistryOptions = MetricsRegistryOptions {
    maximum_procedures: Some(MAXIMUM_PROCEDURES),
};

/// How a call ended: its result, a protocol failure by its code, or one of the others.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum CallEnding {
    /// Its result.
    Result,
    /// No answer within its timeout, for a call made.
    Timeout,
    /// Cancelled.
    Cancelled,
    /// Its connection closed under it.
    Closed,
    /// Anything else.
    Error,
    /// A failure of the procedure's own.
    Application,
    /// A protocol failure of a code section 8 names none of.
    Other,
    /// A protocol failure of a code section 8 names.
    Failure(ProtocolCode),
}

impl CallEnding {
    /// The ending of a call that failed with a failure of `code` and `scope`.
    #[must_use]
    pub fn of_failure(code: NonZeroU16, scope: FailureScope) -> Self {
        if scope == FailureScope::Application {
            return Self::Application;
        }

        let code = ProtocolCode::new(code);

        if code.name().is_some() {
            Self::Failure(code)
        } else {
            Self::Other
        }
    }
}

/// How a registry is built.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct MetricsRegistryOptions {
    /// The procedures its client families name at most, its server families as many, and its
    /// notification families as many: the ones [`METRICS_REGISTRY_DEFAULTS`] states when none,
    /// from 1 to 2,147,483,647.
    pub maximum_procedures: Option<usize>,
}

/// A registry's exposition: its media type, and its text.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct MetricsExposition {
    /// [`METRICS_CONTENT_TYPE`], which Prometheus 3 requires of a target.
    pub content_type: &'static str,
    /// Every line ended by a line feed, the last too; empty while it holds no series.
    pub text: String,
}

// OpenTelemetry's bounds, in microseconds, and each one's `le`, then +Inf's (spec/debugging.md 11.3)
const BOUNDS: [u64; 18] = [
    100, 250, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000,
    1_000_000, 2_500_000, 5_000_000, 10_000_000, 30_000_000, 60_000_000,
];
const LES: [&str; 19] = [
    "0.0001", "0.00025", "0.0005", "0.001", "0.0025", "0.005", "0.01", "0.025", "0.05", "0.1",
    "0.25", "0.5", "1.0", "2.5", "5.0", "10.0", "30.0", "60.0", "+Inf",
];

const MICROSECONDS_PER_SECOND: u64 = 1_000_000;

// the codes a procedure's series in the server families can end with (7.6), in their order: a route
// refused among them, for a request its connection's transport does not take (8.3)
const ANSWERED_CODES: [ProtocolCode; 14] = [
    ProtocolCode::SERVICE_UNKNOWN,
    ProtocolCode::PROCEDURE_UNKNOWN,
    ProtocolCode::SUBSCRIPTION_UNSUPPORTED,
    ProtocolCode::SESSION_REQUIRED,
    ProtocolCode::ACCESS_DENIED,
    ProtocolCode::PAYLOAD_TOO_LARGE,
    ProtocolCode::CAPACITY_EXCEEDED,
    ProtocolCode::CREDENTIAL_UNSUPPORTED,
    ProtocolCode::CHUNK_INVALID,
    ProtocolCode::CREDIT_EXCEEDED,
    ProtocolCode::PAYLOAD_UNDECODABLE,
    ProtocolCode::TRANSFER_STALLED,
    ProtocolCode::PAYLOAD_INVALID,
    ProtocolCode::PROCEDURE_FAILED,
];

/// A family of Bead's: its name, its help, and its type; the exposition's own gauge is `readings`'.
type Family = (&'static str, &'static str, &'static str);

const CLIENT_DURATION: Family = (
    "rpc_client_call_duration_seconds",
    "Measures the duration of an outgoing Remote Procedure Call (RPC).",
    "histogram",
);
const CLIENT_HANDLED: Family = (
    "bead_client_call_handled_total",
    "Each call this side made, as it ended, by its outcome.",
    "counter",
);
const CLIENT_STARTED: Family = (
    "bead_client_call_started_total",
    "Each call this side made, as its router took it.",
    "counter",
);
const HEARD: Family = (
    "bead_notifications_heard_total",
    "Each notification heard under a subscription this side holds.",
    "counter",
);
const SENT: Family = (
    "bead_notifications_sent_total",
    "Each notification for one subscription, handed to its transport or not.",
    "counter",
);
const SERVER_DURATION: Family = (
    "rpc_server_call_duration_seconds",
    "Measures the duration of an incoming Remote Procedure Call (RPC).",
    "histogram",
);
const SERVER_HANDLED: Family = (
    "bead_server_call_handled_total",
    "Each call this side answered, as it ended, by its outcome.",
    "counter",
);
const SERVER_STARTED: Family = (
    "bead_server_call_started_total",
    "Each call this side answered, as its request opened it.",
    "counter",
);
const CLIENT_DROPPED: Family = (
    "bead_client_subscriptions_dropped_total",
    "Each subscription this side opened, ended other than by its own cancel.",
    "counter",
);
const SERVER_DROPPED: Family = (
    "bead_server_subscriptions_dropped_total",
    "Each subscription this side answered, ended other than by its client's cancel.",
    "counter",
);

// the ten codes that are an error of the side that answers under _OTHER
const OTHER_ERRORS: [&str; 10] = [
    "LAYOUT_UNSUPPORTED",
    "KIND_UNSUPPORTED",
    "DESTINATION_UNKNOWN",
    "DESTINATION_UNREACHABLE",
    "SERVICE_UNKNOWN",
    "PROCEDURE_UNKNOWN",
    "SUBSCRIPTION_UNSUPPORTED",
    "PROCEDURE_FAILED",
    "DESTINATION_LOST",
    "_OTHER",
];

fn status_labels(status: &str, is_error: bool) -> String {
    if is_error {
        format!(",error_type=\"{status}\",rpc_status_code=\"{status}\"")
    } else {
        format!(",rpc_status_code=\"{status}\"")
    }
}

// a slot of a call family's handled series: its outcome, and its code when it has one
#[derive(Debug, Clone, Copy)]
struct Slot {
    outcome: &'static str,
    code: Option<&'static str>,
}

// the handled series a call family's series holds, in exposition order
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Layout {
    // a procedure's in the server families: its codes
    Answered,
    // _OTHER's in the server families: every code
    AnsweredOther,
    // a procedure's, and _OTHER's, in the client families: every code, and timeout
    Made,
}

// * a slot is reached by its place in fixed tables, with no allocation (spec/debugging.md 3.3):
// result, a failure under each of the layout's codes, application, _OTHER where the layout holds
// it, timeout where it is made, then cancelled, closed and error
impl Layout {
    fn labels(self) -> Vec<String> {
        self.slots()
            .into_iter()
            .map(|Slot { outcome, code }| {
                let status = code.unwrap_or(if outcome == "result" { "OK" } else { outcome });
                let is_error = match self {
                    Self::Made => status != "OK",
                    Self::Answered => matches!(status, "PROCEDURE_FAILED" | "error"),
                    Self::AnsweredOther => status == "error" || OTHER_ERRORS.contains(&status),
                };

                status_labels(status, is_error)
            })
            .collect()
    }

    // the codes its failures are counted under by name: section 8's 23, or a procedure's answered
    // ones
    fn codes(self) -> &'static [ProtocolCode] {
        match self {
            Self::Answered => &ANSWERED_CODES,
            Self::AnsweredOther | Self::Made => &ProtocolCode::NAMED,
        }
    }

    fn holds_other(self) -> bool {
        self != Self::Answered
    }

    // its application slot, after result and each code's
    fn application(self) -> usize {
        self.codes().len().saturating_add(1)
    }

    // its _OTHER slot, where it holds one
    fn other(self) -> Option<usize> {
        self.holds_other()
            .then(|| self.application().saturating_add(1))
    }

    // its timeout slot, where it holds one
    fn timeout(self) -> Option<usize> {
        (self == Self::Made).then(|| {
            self.other()
                .unwrap_or_else(|| self.application())
                .saturating_add(1)
        })
    }

    // how many slots it holds: cancelled, closed and error last
    fn count(self) -> usize {
        self.timeout()
            .or_else(|| self.other())
            .unwrap_or_else(|| self.application())
            .saturating_add(4)
    }

    // its slots, in exposition order
    fn slots(self) -> Vec<Slot> {
        let mut slots = vec![Slot {
            outcome: "result",
            code: None,
        }];

        slots.extend(self.codes().iter().map(|code| Slot {
            outcome: "failure",
            code: code.name(),
        }));
        slots.push(Slot {
            outcome: "failure",
            code: Some("application"),
        });

        if self.holds_other() {
            slots.push(Slot {
                outcome: "failure",
                code: Some("_OTHER"),
            });
        }

        if self == Self::Made {
            slots.push(Slot {
                outcome: "timeout",
                code: None,
            });
        }

        for outcome in ["cancelled", "closed", "error"] {
            slots.push(Slot {
                outcome,
                code: None,
            });
        }

        slots
    }

    // the slot `ending` counts in: a failure the series holds no code of counts as the nearest it
    // holds, _OTHER, else PROCEDURE_FAILED (spec/debugging.md 9.8); a timeout on a call answered,
    // as an error
    fn slot_of(self, ending: CallEnding) -> usize {
        let error = self.count().saturating_sub(1);
        let codes = self.codes();
        let at = |wanted: ProtocolCode| {
            codes
                .iter()
                .position(|&code| code == wanted)
                .map(|index| index.saturating_add(1))
        };
        let other = || {
            self.other()
                .or_else(|| at(ProtocolCode::PROCEDURE_FAILED))
                .unwrap_or(error)
        };

        match ending {
            CallEnding::Result => 0,
            CallEnding::Timeout => self.timeout().unwrap_or(error),
            CallEnding::Cancelled => error.saturating_sub(2),
            CallEnding::Closed => error.saturating_sub(1),
            CallEnding::Error => error,
            CallEnding::Application => self.application(),
            CallEnding::Other => other(),
            CallEnding::Failure(code) => at(code).unwrap_or_else(other),
        }
    }
}

// one series of the call families: its counts, its buckets, its sum, under its layout
#[derive(Debug, Clone)]
struct CallData {
    layout: Layout,
    labels: Arc<[String]>,
    buckets: Vec<[u64; 19]>,
    handled: Vec<u64>,
    started: u64,
    // each end's _sum, in whole microseconds
    sums: Vec<u64>,
}

impl CallData {
    fn new(layout: Layout) -> Self {
        Self {
            layout,
            labels: layout.labels().into(),
            buckets: vec![[0; 19]; layout.count()],
            handled: vec![0; layout.count()],
            started: 0,
            sums: vec![0; layout.count()],
        }
    }

    fn end(&mut self, ending: CallEnding, microseconds: u64) {
        let slot = self.layout.slot_of(ending);
        let bucket = BOUNDS
            .iter()
            .position(|&bound| microseconds <= bound)
            .unwrap_or(BOUNDS.len());

        if let Some(handled) = self.handled.get_mut(slot) {
            *handled = handled.saturating_add(1);
        }

        if let Some(counted) = self
            .buckets
            .get_mut(slot)
            .and_then(|held| held.get_mut(bucket))
        {
            *counted = counted.saturating_add(1);
        }

        if let Some(sum) = self.sums.get_mut(slot) {
            *sum = sum.saturating_add(microseconds);
        }
    }

    fn read(&self) -> CallReading {
        let buckets = self
            .buckets
            .iter()
            .zip(&self.handled)
            .enumerate()
            .filter(|(slot, (_, count))| *slot == 0 || **count != 0)
            .map(|(slot, (buckets, _))| (slot, *buckets))
            .collect();

        CallReading {
            labels: Arc::clone(&self.labels),
            buckets,
            handled: self.handled.clone(),
            started: self.started,
            sums: self.sums.clone(),
        }
    }
}

#[derive(Debug)]
struct CallReading {
    labels: Arc<[String]>,
    buckets: Vec<(usize, [u64; 19])>,
    handled: Vec<u64>,
    started: u64,
    sums: Vec<u64>,
}

impl CallReading {
    // a _sum of whole seconds and microseconds, written exactly: never an exponent (12.5)
    fn sum(&self, slot: usize) -> String {
        let sum = self.sums.get(slot).copied().unwrap_or(0);
        let (seconds, under) = (sum / MICROSECONDS_PER_SECOND, sum % MICROSECONDS_PER_SECOND);

        if under == 0 {
            return seconds.to_string();
        }

        format!("{seconds}.{}", format!("{under:06}").trim_end_matches('0'))
    }
}

// a subscription dropped is counted with none, then under each of section 8's codes, application
// and _OTHER
const DROPPED_SLOTS: usize = ProtocolCode::NAMED.len().saturating_add(3);

// a procedure's notification series: its subscriptions dropped, none first, then under every code;
// its notifications heard, at the side that hears; its sent and failed, at the side that notifies
#[derive(Debug, Clone)]
struct Notified {
    dropped: [[u64; DROPPED_SLOTS]; 2],
    heard: Option<u64>,
    sent: Option<(u64, u64)>,
}

// a procedure the registry holds: its one name, and its series in each family, by their place in
// the registry's arenas
#[derive(Debug, Clone, Default)]
struct Entry {
    name: String,
    made: Option<usize>,
    answered: Option<usize>,
    notified: Option<usize>,
}

// the series and counts one exposition reads, copied before it formats a line
#[derive(Debug)]
struct ExpositionSnapshot {
    entries: BTreeMap<(u16, u16), Entry>,
    calls: Vec<CallReading>,
    notifications: Vec<Notified>,
    other_made: Option<usize>,
    other_answered: Option<usize>,
}

#[derive(Debug, Default)]
struct State {
    maximum: usize,
    entries: BTreeMap<(u16, u16), Entry>,
    // each group's procedures: the client families', the server families', the notifications'
    made_keys: HashSet<(u16, u16)>,
    answered_keys: HashSet<(u16, u16)>,
    notification_keys: HashSet<(u16, u16)>,
    // each service's names, and the procedure each names
    names: HashMap<u16, Vec<(String, u16)>>,
    // every call series, and _OTHER's in each role
    calls: Vec<CallData>,
    // every procedure's notification series, each reached by its place, as a call series is
    notifications: Vec<Notified>,
    other_made: Option<usize>,
    other_answered: Option<usize>,
}

// the groups a declaration counts against
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Group {
    Made,
    Answered,
    Notifications,
}

impl Group {
    // the groups a resolver counts against, one that notifies as the side that notifies too
    const fn of_resolver(notifies: bool) -> &'static [Self] {
        if notifies {
            &[Self::Answered, Self::Notifications]
        } else {
            &[Self::Answered]
        }
    }
}

// what one declaration added to its registry, so that a batch refused after it takes it back
#[derive(Debug)]
struct Admission {
    key: (u16, u16),
    groups: Vec<Group>,
    is_new: bool,
}

impl State {
    fn keys_of(&mut self, group: Group) -> &mut HashSet<(u16, u16)> {
        match group {
            Group::Made => &mut self.made_keys,
            Group::Answered => &mut self.answered_keys,
            Group::Notifications => &mut self.notification_keys,
        }
    }

    // the entry `procedure` is declared as, to `groups`, refused as spec/debugging.md 7.3 says
    fn admit(
        &mut self,
        procedure: &Procedure,
        groups: &[Group],
    ) -> Result<Admission, ProgrammerError> {
        let key = (procedure.service_id, procedure.procedure_id);
        let at = format!("{}/{}", procedure.service_id, procedure.procedure_id);
        let quoted = |name: &str| serde_json::to_string(name).unwrap_or_default();

        // * a name held at its address is taken as it is, exactly, with no fold
        if let Some(held) = self.entries.get(&key)
            && held.name != procedure.procedure_name
        {
            return Err(ProgrammerError::new(format!(
                "the metrics registry holds {at} as {}, and is given {}: another name at its address",
                quoted(&held.name),
                quoted(&procedure.procedure_name)
            )));
        }

        if !self.entries.contains_key(&key)
            && let Some((name, procedure_id)) =
                self.names.get(&procedure.service_id).and_then(|named| {
                    named
                        .iter()
                        .find(|(name, _)| are_one_name(name, &procedure.procedure_name))
                })
        {
            return Err(ProgrammerError::new(format!(
                "the metrics registry holds {} at {}/{procedure_id}, and is given {} at {at}: its name at another address",
                quoted(name),
                procedure.service_id,
                quoted(&procedure.procedure_name)
            )));
        }

        let maximum = self.maximum;

        for &group in groups {
            let what = match group {
                Group::Made => "client families",
                Group::Answered => "server families",
                Group::Notifications => "notification families",
            };
            let keys = self.keys_of(group);

            if !keys.contains(&key) && keys.len() >= maximum {
                return Err(ProgrammerError::new(format!(
                    "the metrics registry's {what} name {maximum} procedures at most, and {at} is one more: past the ceiling"
                )));
            }
        }

        let added = groups
            .iter()
            .copied()
            .filter(|&group| self.keys_of(group).insert(key))
            .collect();
        let is_new = !self.entries.contains_key(&key);

        if is_new {
            self.names
                .entry(procedure.service_id)
                .or_default()
                .push((procedure.procedure_name.clone(), procedure.procedure_id));
            self.entries.insert(
                key,
                Entry {
                    name: procedure.procedure_name.clone(),
                    ..Entry::default()
                },
            );
        }

        Ok(Admission {
            key,
            groups: added,
            is_new,
        })
    }

    // takes back what `admission` added: its places under the ceiling, and its name
    fn withdraw(&mut self, admission: &Admission) {
        let (service_id, procedure_id) = admission.key;

        for &group in &admission.groups {
            self.keys_of(group).remove(&admission.key);
        }

        if admission.is_new {
            self.entries.remove(&admission.key);

            if let Some(named) = self.names.get_mut(&service_id) {
                named.retain(|(_, held)| *held != procedure_id);
            }
        }
    }

    // the place of the series of the calls made to the procedure at `key`, made at 0 as its first
    // requester is
    fn made_at(&mut self, key: (u16, u16)) -> usize {
        let known = self.entries.get(&key).and_then(|entry| entry.made);

        known.unwrap_or_else(|| {
            let at = self.new_calls(Layout::Made);

            if let Some(entry) = self.entries.get_mut(&key) {
                entry.made = Some(at);
            }

            at
        })
    }

    // the places of the series of a resolver of the procedure at `key`: its calls answered, and its
    // notifications sent when it notifies
    fn answered_at(&mut self, key: (u16, u16), notifies: bool) -> (usize, Option<usize>) {
        let known = self.entries.get(&key).and_then(|entry| entry.answered);
        let at = known.unwrap_or_else(|| {
            let at = self.new_calls(Layout::Answered);

            if let Some(entry) = self.entries.get_mut(&key) {
                entry.answered = Some(at);
            }

            at
        });
        let notifying = notifies.then(|| self.notified_at(key));

        if let Some(series) = notifying.and_then(|at| self.notifications.get_mut(at)) {
            series.sent.get_or_insert((0, 0));
        }

        (at, notifying)
    }

    fn new_calls(&mut self, layout: Layout) -> usize {
        self.calls.push(CallData::new(layout));
        self.calls.len().saturating_sub(1)
    }

    // the place of the notification series of the procedure at `key`, made at 0 as its first
    // declaration that notifies or hears admits it
    fn notified_at(&mut self, key: (u16, u16)) -> usize {
        let made = self.notifications.len();
        let at = self
            .entries
            .get_mut(&key)
            .map_or(made, |entry| *entry.notified.get_or_insert(made));

        if at == made {
            self.notifications.push(Notified {
                dropped: [[0; DROPPED_SLOTS]; 2],
                heard: None,
                sent: None,
            });
        }

        at
    }
}

/// A registry of Bead's metrics, which a router counts into once given it; one given to two
/// routers sums them.
///
/// An application's own gauges and counters are declared on it, and written with Bead's by
/// [`exposition_with`](Self::exposition_with).
#[derive(Clone)]
pub struct MetricsRegistry {
    // the application's own (7.8), apart from the counts: neither waits for the other's lock
    families: Arc<DeclaredFamilies>,
    state: Arc<Mutex<State>>,
}

impl fmt::Debug for MetricsRegistry {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MetricsRegistry")
            .finish_non_exhaustive()
    }
}

fn locked(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A procedure's series in the call families of one role, under one type: what a router counts a
/// call into, as it starts and as it ends.
///
/// An application hands back the one it was given, and reads nothing of it.
#[derive(Clone)]
pub struct ProcedureSeries {
    state: Arc<Mutex<State>>,
    at: usize,
}

impl fmt::Debug for ProcedureSeries {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProcedureSeries")
            .field("at", &self.at)
            .finish_non_exhaustive()
    }
}

impl ProcedureSeries {
    #[cfg(test)]
    pub(crate) fn is_same(&self, other: &Self) -> bool {
        self.at == other.at && Arc::ptr_eq(&self.state, &other.state)
    }

    /// Counts a call started: a router's, or the conformance player's.
    #[doc(hidden)]
    pub fn start(&self) {
        if let Some(data) = locked(&self.state).calls.get_mut(self.at) {
            data.started = data.started.saturating_add(1);
        }
    }

    /// Counts a call ended, as `ending` says, after `microseconds`, whole: a router's, or the
    /// conformance player's.
    #[doc(hidden)]
    pub fn end(&self, ending: CallEnding, microseconds: u64) {
        if let Some(data) = locked(&self.state).calls.get_mut(self.at) {
            data.end(ending, microseconds);
        }
    }
}

/// What a router counts of a procedure's notifications: at the side that notifies, its sent and
/// failed; at the side that hears, its heard; at both, its subscriptions dropped.
#[derive(Clone)]
pub struct NotificationSeries {
    state: Arc<Mutex<State>>,
    at: usize,
    // 0 at the side that hears, 1 at the side that notifies
    end: usize,
}

impl fmt::Debug for NotificationSeries {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NotificationSeries")
            .field("at", &self.at)
            .finish_non_exhaustive()
    }
}

// the slot a subscription dropped by a failure counts in: its code's, or none's
fn drop_slot_of(failure: Option<(NonZeroU16, FailureScope)>) -> usize {
    let codes = &ProtocolCode::NAMED;

    match failure.map(|(code, scope)| CallEnding::of_failure(code, scope)) {
        None => 0,
        Some(CallEnding::Application) => codes.len().saturating_add(1),
        Some(CallEnding::Failure(code)) => {
            codes.iter().position(|named| *named == code).map_or_else(
                || codes.len().saturating_add(2),
                |index| index.saturating_add(1),
            )
        }
        Some(_) => codes.len().saturating_add(2),
    }
}

impl NotificationSeries {
    #[cfg(test)]
    pub(crate) fn is_same(&self, other: &Self) -> bool {
        self.at == other.at && Arc::ptr_eq(&self.state, &other.state)
    }

    // * its series reached by its place, with no lookup (spec/debugging.md 3.3)
    fn with<F: FnOnce(&mut Notified)>(&self, change: F) {
        if let Some(notified) = locked(&self.state).notifications.get_mut(self.at) {
            change(notified);
        }
    }

    /// Counts a subscription ended, other than by its client's cancel, by the code and the scope
    /// of its failure, or with none.
    pub fn dropped(&self, failure: Option<&Failure>) {
        let end = self.end;
        let slot = drop_slot_of(failure.map(|failure| (failure.code(), failure.scope())));

        self.with(|notified| {
            if let Some(dropped) = notified
                .dropped
                .get_mut(end)
                .and_then(|held| held.get_mut(slot))
            {
                *dropped = dropped.saturating_add(1);
            }
        });
    }

    /// Counts a notification handed to its transport for one subscription.
    pub fn sent(&self) {
        self.with(|notified| {
            if let Some((sent, _)) = notified.sent.as_mut() {
                *sent = sent.saturating_add(1);
            }
        });
    }

    /// Counts a notification that could not be handed to its transport for one subscription.
    pub fn failed(&self) {
        self.with(|notified| {
            if let Some((_, failed)) = notified.sent.as_mut() {
                *failed = failed.saturating_add(1);
            }
        });
    }

    /// Counts a notification paired with a subscription its router holds.
    pub fn heard(&self) {
        self.with(|notified| {
            if let Some(heard) = notified.heard.as_mut() {
                *heard = heard.saturating_add(1);
            }
        });
    }
}

/// What a resolver declared counts into: its calls, and its notifications when it notifies.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct ResolverSeries {
    /// Its calls.
    pub calls: ProcedureSeries,
    /// Its notifications, at the side that notifies.
    pub notifying: Option<NotificationSeries>,
}

/// What a router given a registry counts through: its side's declarations, and `_OTHER`'s.
#[derive(Debug, Clone)]
pub struct RouterMetrics {
    registry: MetricsRegistry,
    other_client: ProcedureSeries,
    other_server: ProcedureSeries,
}

impl RouterMetrics {
    /// `_OTHER`'s series among the calls its side makes.
    #[must_use]
    pub const fn other_client(&self) -> &ProcedureSeries {
        &self.other_client
    }

    /// `_OTHER`'s series among the calls its side answers.
    #[must_use]
    pub const fn other_server(&self) -> &ProcedureSeries {
        &self.other_server
    }

    /// A requester made, its series in the families of the calls its side makes.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a declaration the registry refuses (spec/debugging.md 7.3).
    pub fn declare_requester(
        &self,
        procedure: &Procedure,
    ) -> Result<ProcedureSeries, ProgrammerError> {
        let mut state = locked(&self.registry.state);
        let key = state.admit(procedure, &[Group::Made])?.key;
        let at = state.made_at(key);

        drop(state);

        Ok(self.calls_at(at))
    }

    /// A resolver registered, its series in the families of the calls its side answers; and, when
    /// its procedure `notifies`, in those of the side that notifies.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a declaration the registry refuses (spec/debugging.md 7.3).
    pub fn declare_resolver(
        &self,
        procedure: &Procedure,
        notifies: bool,
    ) -> Result<ResolverSeries, ProgrammerError> {
        let mut state = locked(&self.registry.state);
        let key = state.admit(procedure, Group::of_resolver(notifies))?.key;
        let places = state.answered_at(key, notifies);

        drop(state);

        Ok(self.resolver_at(places))
    }

    /// What declares several at once, all or none.
    pub(crate) fn declaring(&self) -> Declaring<'_> {
        Declaring {
            state: locked(&self.registry.state),
            metrics: self,
            requesters: Vec::new(),
            resolvers: Vec::new(),
        }
    }

    fn calls_at(&self, at: usize) -> ProcedureSeries {
        ProcedureSeries {
            state: Arc::clone(&self.registry.state),
            at,
        }
    }

    fn resolver_at(&self, (at, notifying): (usize, Option<usize>)) -> ResolverSeries {
        ResolverSeries {
            calls: self.calls_at(at),
            notifying: notifying.map(|at| NotificationSeries {
                state: Arc::clone(&self.registry.state),
                at,
                end: 1,
            }),
        }
    }

    /// A notification registered, on the side that hears.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a declaration the registry refuses (spec/debugging.md 7.3).
    pub fn declare_notification(
        &self,
        procedure: &Procedure,
    ) -> Result<NotificationSeries, ProgrammerError> {
        let mut state = locked(&self.registry.state);
        let key = state.admit(procedure, &[Group::Notifications])?.key;
        let at = state.notified_at(key);

        if let Some(series) = state.notifications.get_mut(at) {
            series.heard.get_or_insert(0);
        }

        drop(state);

        Ok(NotificationSeries {
            state: Arc::clone(&self.registry.state),
            at,
            end: 0,
        })
    }
}

/// Several declarations of one router, all kept or none. Its registry is held until they are kept,
/// so nothing else reads one refused; dropped before, it takes back each it admitted.
#[derive(Debug)]
pub(crate) struct Declaring<'registry> {
    state: MutexGuard<'registry, State>,
    metrics: &'registry RouterMetrics,
    requesters: Vec<Admission>,
    resolvers: Vec<(Admission, bool)>,
}

/// The series of a batch kept, each list in the order its declarations came.
#[derive(Debug, Default)]
pub(crate) struct DeclaredSeries {
    pub(crate) requesters: Vec<ProcedureSeries>,
    pub(crate) resolvers: Vec<ResolverSeries>,
}

impl Declaring<'_> {
    /// As [`RouterMetrics::declare_requester`], its series given once the batch is kept.
    pub(crate) fn requester(&mut self, procedure: &Procedure) -> Result<(), ProgrammerError> {
        self.requesters
            .push(self.state.admit(procedure, &[Group::Made])?);

        Ok(())
    }

    /// As [`RouterMetrics::declare_resolver`], its series given once the batch is kept.
    pub(crate) fn resolver(
        &mut self,
        procedure: &Procedure,
        notifies: bool,
    ) -> Result<(), ProgrammerError> {
        let admission = self.state.admit(procedure, Group::of_resolver(notifies))?;

        self.resolvers.push((admission, notifies));

        Ok(())
    }

    /// Keeps them all, each series made.
    pub(crate) fn keep(mut self) -> DeclaredSeries {
        let requesters = core::mem::take(&mut self.requesters);
        let resolvers = core::mem::take(&mut self.resolvers);

        DeclaredSeries {
            requesters: requesters
                .into_iter()
                .map(|admission| self.metrics.calls_at(self.state.made_at(admission.key)))
                .collect(),
            resolvers: resolvers
                .into_iter()
                .map(|(admission, notifies)| {
                    let places = self.state.answered_at(admission.key, notifies);

                    self.metrics.resolver_at(places)
                })
                .collect(),
        }
    }
}

impl Drop for Declaring<'_> {
    fn drop(&mut self) {
        for (admission, _) in self.resolvers.iter().rev() {
            self.state.withdraw(admission);
        }

        for admission in self.requesters.iter().rev() {
            self.state.withdraw(admission);
        }
    }
}

/// What a router given `registry` counts through, for the conformance player, which
/// counts with no router.
#[must_use]
pub fn router_metrics_of(registry: &MetricsRegistry) -> RouterMetrics {
    registry.attach()
}

impl MetricsRegistry {
    /// A registry, its ceiling as `options` say.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a ceiling outside 1 to 2,147,483,647.
    pub fn new(options: &MetricsRegistryOptions) -> Result<Self, ProgrammerError> {
        let maximum = options.maximum_procedures.unwrap_or(MAXIMUM_PROCEDURES);

        if !(1..=2_147_483_647).contains(&maximum) {
            return Err(ProgrammerError::new(format!(
                "maximumProcedures is a whole number from 1 to 2147483647, not {maximum}"
            )));
        }

        Ok(Self {
            families: Arc::default(),
            state: Arc::new(Mutex::new(State {
                maximum,
                ..State::default()
            })),
        })
    }

    /// What a router given the registry counts through, its `_OTHER` series made at 0 as
    /// it is given it; a router calls it as it is built.
    #[must_use]
    pub(crate) fn attach(&self) -> RouterMetrics {
        let mut state = locked(&self.state);
        let other_client = state.other_made.unwrap_or_else(|| {
            let at = state.new_calls(Layout::Made);

            state.other_made = Some(at);
            at
        });
        let other_server = state.other_answered.unwrap_or_else(|| {
            let at = state.new_calls(Layout::AnsweredOther);

            state.other_answered = Some(at);
            at
        });

        drop(state);

        RouterMetrics {
            registry: self.clone(),
            other_client: ProcedureSeries {
                state: Arc::clone(&self.state),
                at: other_client,
            },
            other_server: ProcedureSeries {
                state: Arc::clone(&self.state),
                at: other_server,
            },
        }
    }

    /// Declares `name` a gauge of the application's own: a value that goes up and down, or a state as
    /// 0 or 1.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a name outside `[A-Za-z][A-Za-z0-9_]*`, one Bead or Prometheus keeps,
    /// one the registry holds, a suffix of another type, a blank help, or a label no series can carry
    /// (`spec/debugging.md` 7.8).
    pub fn declare_gauge(
        &self,
        name: &str,
        options: &MetricFamilyOptions,
    ) -> Result<MetricFamily, ProgrammerError> {
        self.families.declare(name, (FamilyType::Gauge, options))
    }

    /// Declares `name` a counter of the application's own, a name that ends in `_total`: a count that
    /// only goes up, or starts again from 0.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`], as [`declare_gauge`](Self::declare_gauge) refuses.
    pub fn declare_counter(
        &self,
        name: &str,
        options: &MetricFamilyOptions,
    ) -> Result<MetricFamily, ProgrammerError> {
        self.families.declare(name, (FamilyType::Counter, options))
    }

    /// Every series of Bead's families, written as Prometheus scrapes 0.0.4, with its media type;
    /// [`exposition_with`](Self::exposition_with) writes the application's own beside them.
    #[must_use]
    pub fn exposition(&self) -> MetricsExposition {
        MetricsExposition {
            content_type: METRICS_CONTENT_TYPE,
            text: self.snapshot().to_string(),
        }
    }

    /// Every series it holds, as [`exposition`](Self::exposition) writes them, and `readings`, the
    /// samples of the families the application declared, each family among Bead's by its name.
    ///
    /// Readings made in one pass over what the application knows agree with each other. A sample at
    /// fault is left out alone, counted in `bead_exposition_samples_left_out`
    /// (`spec/debugging.md` 12.9).
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for a reading of a family another registry declared.
    pub fn exposition_with(
        &self,
        readings: &[MetricReading],
    ) -> Result<MetricsExposition, ProgrammerError> {
        let snapshot = self.snapshot();
        let mut text = ExpositionText::default();

        snapshot.write_families(&mut text);
        ReadingsOf(&*self.families).write(readings, &mut text)?;

        Ok(MetricsExposition {
            content_type: METRICS_CONTENT_TYPE,
            text: text.to_string(),
        })
    }

    fn snapshot(&self) -> ExpositionSnapshot {
        let state = locked(&self.state);

        ExpositionSnapshot {
            entries: state.entries.clone(),
            calls: state.calls.iter().map(CallData::read).collect(),
            notifications: state.notifications.clone(),
            other_made: state.other_made,
            other_answered: state.other_answered,
        }
    }
}

impl fmt::Display for ExpositionSnapshot {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut text = ExpositionText::default();

        self.write_families(&mut text);
        text.fmt(formatter)
    }
}

impl ExpositionSnapshot {
    #[expect(
        clippy::too_many_lines,
        reason = "one exposition, its families in the order the text format writes them"
    )]
    fn write_families<'text>(&self, writer: &mut impl ExpositionWriter<'text>) {
        let state = self;
        let notified_of = |entry: &Entry| entry.notified.and_then(|at| state.notifications.get(at));
        let labels_of = |key: Option<&(u16, u16)>| -> String {
            match key.and_then(|key| state.entries.get(key).map(|entry| (key.0, &entry.name))) {
                Some((service, name)) => {
                    format!("rpc_method=\"{service}/{}\"", label_value_of(name))
                }
                None => "rpc_method=\"_OTHER\"".to_owned(),
            }
        };
        let mut write_family = |(name, help, kind): Family, samples: Vec<String>| {
            writer.write(FamilyHead { name, help, kind }, samples);
        };
        let call_series = |is_made: bool| -> Vec<(String, &CallReading)> {
            let mut series = Vec::new();
            let mut each = |key: Option<&(u16, u16)>, at: Option<usize>| {
                if let Some(data) = at.and_then(|at| state.calls.get(at)) {
                    series.push((labels_of(key), data));
                }
            };

            for (key, entry) in &state.entries {
                each(Some(key), if is_made { entry.made } else { entry.answered });
            }

            each(
                None,
                if is_made {
                    state.other_made
                } else {
                    state.other_answered
                },
            );

            series
        };
        let calls = |is_made: bool, (duration, handled, started): (Family, Family, Family)| {
            let series = call_series(is_made);
            let durations = series
                .iter()
                .flat_map(|(labels, data)| {
                    let mut samples: Vec<String> = Vec::new();

                    for (slot, buckets) in &data.buckets {
                        let Some(status) = data.labels.get(*slot) else {
                            continue;
                        };
                        let count = data.handled.get(*slot).copied().unwrap_or(0);
                        let labels = format!("rpc_system_name=\"bead\",{labels}{status}");
                        let mut running = 0_u64;

                        for (le, &bucket) in LES.iter().zip(buckets) {
                            running = running.saturating_add(bucket);
                            samples.push(format!(
                                "{}_bucket{{{labels},le=\"{le}\"}} {running}",
                                duration.0
                            ));
                        }

                        samples.push(format!(
                            "{}_sum{{{labels}}} {}",
                            duration.0,
                            data.sum(*slot)
                        ));
                        samples.push(format!("{}_count{{{labels}}} {count}", duration.0));
                    }

                    samples
                })
                .collect::<Vec<_>>();
            let handles = series
                .iter()
                .flat_map(|(labels, data)| {
                    data.labels
                        .iter()
                        .enumerate()
                        .map(|(slot, status)| {
                            format!(
                                "{}{{{labels}{status}}} {}",
                                handled.0,
                                data.handled.get(slot).copied().unwrap_or(0)
                            )
                        })
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>();
            let starts = series
                .iter()
                .map(|(labels, data)| format!("{}{{{labels}}} {}", started.0, data.started))
                .collect::<Vec<_>>();

            [(duration, durations), (handled, handles), (started, starts)]
        };

        let codes = &ProtocolCode::NAMED;
        let drops = |end: usize, name: &str| -> Vec<String> {
            state
                .entries
                .iter()
                .filter_map(|(key, entry)| notified_of(entry).map(|notified| (key, notified)))
                .filter(|(_, notified)| {
                    if end == 0 {
                        notified.heard.is_some()
                    } else {
                        notified.sent.is_some()
                    }
                })
                .flat_map(|(key, notified)| {
                    let held = notified
                        .dropped
                        .get(end)
                        .copied()
                        .unwrap_or([0; DROPPED_SLOTS]);
                    let count_of = |slot: usize| held.get(slot).copied().unwrap_or(0);
                    codes
                        .iter()
                        .enumerate()
                        .map(|(index, code)| {
                            (
                                code.name().unwrap_or_default(),
                                count_of(index.saturating_add(1)),
                            )
                        })
                        .chain([
                            ("application", count_of(codes.len().saturating_add(1))),
                            ("_OTHER", count_of(codes.len().saturating_add(2))),
                            ("closed", count_of(0)),
                        ])
                        .map(|(status, count)| {
                            format!(
                                "{name}{{{}{}}} {count}",
                                labels_of(Some(key)),
                                status_labels(status, end == 0 || status == "PROCEDURE_FAILED")
                            )
                        })
                        .collect::<Vec<_>>()
                })
                .collect()
        };
        let [client_durations, client_handled, client_started] =
            calls(true, (CLIENT_DURATION, CLIENT_HANDLED, CLIENT_STARTED));
        let [server_durations, server_handled, server_started] =
            calls(false, (SERVER_DURATION, SERVER_HANDLED, SERVER_STARTED));

        write_family(client_handled.0, client_handled.1);
        write_family(client_started.0, client_started.1);
        write_family(CLIENT_DROPPED, drops(0, CLIENT_DROPPED.0));
        write_family(
            HEARD,
            state
                .entries
                .iter()
                .filter_map(|(key, entry)| {
                    notified_of(entry)
                        .and_then(|notified| notified.heard)
                        .map(|heard| format!("{}{{{}}} {heard}", HEARD.0, labels_of(Some(key))))
                })
                .collect(),
        );
        write_family(
            SENT,
            state
                .entries
                .iter()
                .filter_map(|(key, entry)| {
                    notified_of(entry)
                        .and_then(|notified| notified.sent)
                        .map(|sent| (key, sent))
                })
                .flat_map(|(key, (sent, failed))| {
                    let labels = labels_of(Some(key));

                    [
                        format!("{}{{{labels}}} {sent}", SENT.0),
                        format!("{}{{{labels},error_type=\"error\"}} {failed}", SENT.0),
                    ]
                })
                .collect(),
        );
        write_family(server_handled.0, server_handled.1);
        write_family(server_started.0, server_started.1);
        write_family(SERVER_DROPPED, drops(1, SERVER_DROPPED.0));
        write_family(client_durations.0, client_durations.1);
        write_family(server_durations.0, server_durations.1);
    }
}
