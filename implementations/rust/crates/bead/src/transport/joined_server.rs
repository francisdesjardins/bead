//! A joined transport (spec 15.14): one server transport over several, so one server — its router,
//! its admission, its sessions, its services, each offered once — takes its connections from each:
//! an in-memory transport beside a broker's, say. Each handle is the one its transport drew, and the
//! join refuses, as it is built, two transports of one type, whose handles might be one; each
//! connection's flags, the procedures it takes (spec 9.11), its sending and its closing are asked
//! of the transport that drew it, known by its handle's type, and the join names procedures when
//! one of its transports does; its pause and its resume of the transport whose events told it (spec
//! 15.12). Each transport's events are told on, with its handle, in the order that transport told
//! them, each listener within the join's guard; its stop stops every one, and its dispose disposes
//! each, both within a guard, settling once all have; its gauges are their sum. It starts nothing:
//! an application starts each transport it joined, and the join serves no port of its own, one port
//! for two coming from a proxy in front of them.

use core::fmt;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex, Weak};

use tokio::sync::Mutex as AsyncMutex;

use crate::failures::errors::ProgrammerError;
use crate::failures::failure::ProcedureAddress;
use crate::router::types::{BoxFuture, ConnectionHandle, Gauges, RouterError, TransportMessage};
use crate::runtime::clock::SharedClock;
use crate::runtime::lock::locked;
use crate::transport::{
    Listeners, Sent, ServerListener, ServerTransport, TransportServerRefusal, asked,
};

#[cfg(test)]
mod tests;

// what every handle begins with, its type then a semicolon (spec 15.1)
const TYPE_PREFIX: &str = "type=";

struct JoinedInner {
    transports: Vec<Arc<dyn ServerTransport>>,
    // each transport by the type its handles begin with
    by_type: HashMap<String, usize>,
    clock: SharedClock,
    // whether one of its transports names the procedures its connections take, asked once
    names_procedures: bool,
    listeners: Listeners<dyn ServerListener>,
    // each transport's connections as its events told them, what it is counted by when it counts
    // nothing itself
    told: Vec<Mutex<BTreeSet<ConnectionHandle>>>,
    // its dispose, which every later one shares
    disposed: Mutex<Option<Arc<AsyncMutex<Disposing>>>>,
}

// a join's dispose as it goes. A join has no runtime to run it on, so whichever dispose waits on it
// drives it, and one whose future is dropped leaves it to the next
enum Disposing {
    Asked(BoxFuture<Result<(), RouterError>>),
    Ended(Result<(), RouterError>),
}

impl JoinedInner {
    // every transport it joined asked at once, each within its guard, one that panics keeping no
    // other from its end; settled once all have, failing as the first that failed
    fn ask_each<C>(&self, call: C) -> BoxFuture<Result<(), RouterError>>
    where
        C: Fn(&dyn ServerTransport) -> BoxFuture<Result<(), RouterError>>,
    {
        let ending: Vec<BoxFuture<Result<(), RouterError>>> = self
            .transports
            .iter()
            .map(|transport| asked(|| call(&**transport)))
            .collect();

        Box::pin(async move {
            let mut outcome = Ok(());

            for end in ending {
                outcome = outcome.and(end.await);
            }

            outcome
        })
    }

    // each listener of the join's within its guard: what one panics is reported through its errors,
    // with its connection
    fn tell<C: Fn(&dyn ServerListener)>(
        &self,
        (call, connection_handle): (C, Option<&ConnectionHandle>),
    ) {
        let listeners = self.listeners.all();

        self.listeners.each((
            |listener: &(dyn ServerListener + 'static)| call(listener),
            |error: RouterError| {
                for heard in &listeners {
                    // ! a listener of errors that panics would loop: its panic is dropped
                    // (spec 15.1)
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        heard.on_error(&error, connection_handle);
                    }))
                    .ok();
                }
            },
        ));
    }

    // the transport that drew a handle, by the type it begins with; none for one of another type
    fn owner_of(&self, connection_handle: &ConnectionHandle) -> Option<&Arc<dyn ServerTransport>> {
        let typed = connection_handle.strip_prefix(TYPE_PREFIX)?;
        let kind = typed.split(';').next()?;

        self.by_type
            .get(kind)
            .and_then(|index| self.transports.get(*index))
    }

    // the transport whose events told a handle, by the connections each told; by its type for one
    // told before the join was made
    fn teller_of(&self, connection_handle: &ConnectionHandle) -> Option<&Arc<dyn ServerTransport>> {
        self.told
            .iter()
            .position(|told| locked(told).contains(connection_handle))
            .and_then(|index| self.transports.get(index))
            .or_else(|| self.owner_of(connection_handle))
    }
}

// what one transport tells, told on by the join
struct Forwarding {
    joined: Weak<JoinedInner>,
    index: usize,
}

impl Forwarding {
    fn told(&self) -> Option<Arc<JoinedInner>> {
        self.joined.upgrade()
    }
}

impl ServerListener for Forwarding {
    fn on_connection(&self, connection_handle: &ConnectionHandle) {
        let Some(joined) = self.told() else {
            return;
        };

        // counted before the join's listeners hear of it, so a gauge they read holds it
        if let Some(told) = joined.told.get(self.index) {
            locked(told).insert(Arc::clone(connection_handle));
        }

        joined.tell((
            |listener: &dyn ServerListener| listener.on_connection(connection_handle),
            Some(connection_handle),
        ));
    }

    fn on_message(&self, message: TransportMessage, connection_handle: &ConnectionHandle) {
        if let Some(joined) = self.told() {
            joined.tell((
                |listener: &dyn ServerListener| {
                    listener.on_message(message.clone(), connection_handle);
                },
                Some(connection_handle),
            ));
        }
    }

    fn on_close(&self, was_clean: bool, connection_handle: &ConnectionHandle) {
        let Some(joined) = self.told() else {
            return;
        };

        if let Some(told) = joined.told.get(self.index) {
            locked(told).remove(connection_handle);
        }

        joined.tell((
            |listener: &dyn ServerListener| listener.on_close(was_clean, connection_handle),
            Some(connection_handle),
        ));
    }

    fn on_listen(&self, is_held: bool, connection_handle: &ConnectionHandle) {
        if let Some(joined) = self.told() {
            joined.tell((
                |listener: &dyn ServerListener| listener.on_listen(is_held, connection_handle),
                Some(connection_handle),
            ));
        }
    }

    // ! a refusal names no connection: what its listener panics is reported with none
    fn on_refusal(&self, refusal: &TransportServerRefusal) {
        if let Some(joined) = self.told() {
            joined.tell((
                |listener: &dyn ServerListener| listener.on_refusal(refusal),
                None,
            ));
        }
    }

    // ! told on as it came, outside the guard: a listener of errors that panics would be reported
    // to itself
    fn on_error(&self, error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
        if let Some(joined) = self.told() {
            for listener in joined.listeners.all() {
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    listener.on_error(error, connection_handle);
                }))
                .ok();
            }
        }
    }
}

/// One server transport over several (spec 15.14), so that one server takes its connections from
/// each of them.
///
/// Its dispose disposes each transport it joined, once, and whoever awaits it drives it: a transport
/// whose dispose is an `async` block is not disposed when every future of the join's dispose is
/// dropped. A transport whose own dispose awaits its join's waits on itself.
#[derive(Clone)]
pub struct JoinedTransportServer {
    inner: Arc<JoinedInner>,
}

impl fmt::Debug for JoinedTransportServer {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("JoinedTransportServer")
            .field("transports", &self.inner.transports)
            .finish_non_exhaustive()
    }
}

/// Several parts' gauges as one, each count and each ceiling of one name added.
fn summed(parts: Vec<Gauges>) -> Gauges {
    let mut counts: BTreeMap<&'static str, u64> = BTreeMap::new();
    let mut ceilings: BTreeMap<&'static str, u64> = BTreeMap::new();
    let mut sum = Gauges::default();

    for part in parts {
        for (name, count) in part.counts {
            let held = counts.entry(name).or_insert(0);

            *held = held.saturating_add(count);
        }

        for (name, ceiling) in part.ceilings {
            let held = ceilings.entry(name).or_insert(0);

            *held = held.saturating_add(ceiling);
        }

        sum.connection_handles.extend(part.connection_handles);
        sum.anomalies.extend(part.anomalies);
    }

    sum.counts = counts;
    sum.ceilings = ceilings;

    sum
}

impl JoinedTransportServer {
    /// A join of `transports`, each told on from now.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for the first of its rules that any transport breaks, each judged over
    /// every transport before the next: none given, one that names no type — a join among them —
    /// two of one type, the first type given again named, and one on another clock than the
    /// first's, two platform clocks on one runtime being one. Each transport's type is read once,
    /// in the order given, and only then each one's clock, once, in the same order.
    pub fn new(transports: Vec<Arc<dyn ServerTransport>>) -> Result<Self, ProgrammerError> {
        let Some(first) = transports.first() else {
            return Err(ProgrammerError::new("a join takes one transport at least"));
        };

        // * each rule is judged over every transport before the next, so a later rule's refusal
        // means every earlier one holds (spec 15.14)
        let kinds: Vec<Option<String>> = transports
            .iter()
            .map(|transport| transport.transport_type().map(str::to_owned))
            .collect();

        if kinds.iter().any(Option::is_none) {
            return Err(ProgrammerError::new(
                "a join takes transports that name the type of their handles, never a join",
            ));
        }

        let mut by_type: HashMap<String, usize> = HashMap::new();

        // every transport names its type here, so each index is its transport's
        for (index, kind) in kinds.into_iter().flatten().enumerate() {
            // ! a handle tells two types apart, never two transports of one type, whose ranks each
            // count from 1 (decision 0025)
            if by_type.contains_key(&kind) {
                return Err(ProgrammerError::new(format!(
                    "a join takes one transport of each type: two are {kind}, whose handles might be one"
                )));
            }

            by_type.insert(kind, index);
        }

        let clock = first.clock();

        for transport in transports.iter().skip(1) {
            if !crate::runtime::clock::is_same(&clock, &transport.clock()) {
                return Err(ProgrammerError::new("a join's transports run on one clock"));
            }
        }

        let told = transports
            .iter()
            .map(|_| Mutex::new(BTreeSet::new()))
            .collect();
        let names_procedures = transports
            .iter()
            .any(|transport| transport.names_procedures());
        let inner = Arc::new(JoinedInner {
            transports,
            by_type,
            clock,
            names_procedures,
            listeners: Listeners::default(),
            told,
            disposed: Mutex::default(),
        });

        for (index, transport) in inner.transports.iter().enumerate() {
            transport.listen(Arc::new(Forwarding {
                joined: Arc::downgrade(&inner),
                index,
            }));
        }

        Ok(Self { inner })
    }

    /// The transports it joins, in the order it was given them.
    #[must_use]
    pub fn transports(&self) -> &[Arc<dyn ServerTransport>] {
        &self.inner.transports
    }
}

impl ServerTransport for JoinedTransportServer {
    fn send(
        &self,
        message: TransportMessage,
        connection_handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        self.inner
            .owner_of(connection_handle)
            .map_or(Ok(Sent::Done), |owner| {
                owner.send(message, connection_handle)
            })
    }

    // through the transport that drew it; false when none holds it
    fn close(&self, connection_handle: &ConnectionHandle) -> BoxFuture<bool> {
        match self.inner.owner_of(connection_handle) {
            Some(owner) => owner.close(connection_handle),
            None => Box::pin(async { false }),
        }
    }

    fn listen(&self, listener: Arc<dyn ServerListener>) {
        self.inner.listeners.add(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ServerListener>) {
        self.inner.listeners.remove(listener);
    }

    // ! its told sets' locks alone, which it never holds as it tells a listener, then the pause of
    // the transport whose events told the connection
    fn pause(&self, connection_handle: &ConnectionHandle) {
        if let Some(teller) = self.inner.teller_of(connection_handle) {
            teller.pause(connection_handle);
        }
    }

    // ! as `pause`: the resume of the transport whose events told the connection
    fn resume(&self, connection_handle: &ConnectionHandle) {
        if let Some(teller) = self.inner.teller_of(connection_handle) {
            teller.resume(connection_handle);
        }
    }

    // the one clock of its transports, its first's
    fn clock(&self) -> SharedClock {
        Arc::clone(&self.inner.clock)
    }

    fn is_two_way(&self, connection_handle: &ConnectionHandle) -> bool {
        self.inner
            .owner_of(connection_handle)
            .is_some_and(|owner| owner.is_two_way(connection_handle))
    }

    fn is_secure(&self, connection_handle: &ConnectionHandle) -> bool {
        self.inner
            .owner_of(connection_handle)
            .is_some_and(|owner| owner.is_secure(connection_handle))
    }

    fn carries_credential(&self, connection_handle: &ConnectionHandle) -> bool {
        self.inner
            .owner_of(connection_handle)
            .is_some_and(|owner| owner.carries_credential(connection_handle))
    }

    fn names_procedures(&self) -> bool {
        self.inner.names_procedures
    }

    // of the transport that drew it; false for a handle none of its transports holds
    fn takes_procedure(
        &self,
        connection_handle: &ConnectionHandle,
        address: ProcedureAddress,
    ) -> bool {
        self.inner
            .owner_of(connection_handle)
            .is_some_and(|owner| owner.takes_procedure(connection_handle, address))
    }

    fn stop(&self) -> BoxFuture<Result<(), RouterError>> {
        self.inner.ask_each(|transport| transport.stop())
    }

    // a later one settles with the first and gives its outcome
    fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        let made = Arc::new(AsyncMutex::new(Disposing::Ended(Ok(()))));
        // ! held before it is kept: a dispose made as a transport is asked waits for what that gives
        let mut first = Arc::clone(&made).try_lock_owned();
        let kept =
            Arc::clone(locked(&self.inner.disposed).get_or_insert_with(|| Arc::clone(&made)));

        if let Ok(disposing) = &mut first
            && Arc::ptr_eq(&kept, &made)
        {
            **disposing = Disposing::Asked(self.inner.ask_each(|transport| transport.dispose()));
        }

        drop(first);

        Box::pin(async move {
            let mut disposing = kept.lock().await;
            let outcome = match &mut *disposing {
                Disposing::Asked(ending) => ending.await,
                Disposing::Ended(outcome) => outcome.clone(),
            };

            *disposing = Disposing::Ended(outcome.clone());
            drop(disposing);

            outcome
        })
    }

    // what its transports hold, summed: each count and each ceiling added by its name, the
    // connections any of them keeps anything for; one that counts nothing counted by its
    // connections, as its events told them
    fn gauges(&self) -> Option<Gauges> {
        let parts = self
            .inner
            .transports
            .iter()
            .zip(&self.inner.told)
            .map(|(transport, told)| {
                transport.gauges().unwrap_or_else(|| {
                    let handles = locked(told).clone();
                    let mut gauges = Gauges::default();

                    gauges.counts.insert(
                        "connections",
                        u64::try_from(handles.len()).unwrap_or(u64::MAX),
                    );
                    gauges.connection_handles = handles;

                    gauges
                })
            })
            .collect();

        Some(summed(parts))
    }

    // none: its handles are of several types, its transports'
    fn transport_type(&self) -> Option<&str> {
        None
    }
}
