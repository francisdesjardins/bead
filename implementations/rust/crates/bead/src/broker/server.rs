//! A server's transport over a broker's participant (spec 15.18 to 15.23): it serves its names,
//! judges each OPEN that comes to them in order — a layout to come refused 426, a receive bound
//! under 1,024 refused 400, a copy of one it holds dropped, once its stop or its participant's
//! began 503; past `maximumConnectionsPerAddress` an OPEN takes the place of its id's oldest
//! half-open connection, and past `maximumConnections` of the oldest it holds, refused 503 where
//! there is none — and answers any other with an ACCEPT, its connection then half-open, holding its
//! place and telling nothing; it tells its router the connection, drawing its handle
//! `type=…;participant=…;ordinal=…`, once the client's first parcel naming both halves proves it
//! reads its inbox. It forgets a half-open connection whose third leg did not come within its
//! accept timeout, or whose place an OPEN took, the second with a RESET to its peer before that
//! OPEN's ACCEPT. It hands its router each envelope with its peer participant's id as its address
//! and no port, the credential its DATA carried beside it; it carries none toward its client. A
//! connection its router paused is held by its participant, never its link (spec 15.12, 15.23).

use core::fmt;
use core::sync::atomic::{AtomicBool, Ordering};
use core::time::Duration;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::SystemTime;

use crate::broker::adapter::{BrokerCapabilities, BrokerError, BrokerSubscription};
use crate::broker::client::MAXIMUM_UNSENT_BYTES;
use crate::broker::memory::TRANSPORT_BROKER;
use crate::broker::parcel::{
    LAYOUT, LEAST_BOUND, Parcel, ParcelRead, is_token, kinds, refuse_reason_of,
};
use crate::broker::participant::{
    BrokerParticipant, ConnectionOwner, End, Pair, ParticipantState, Peer, Setup, reported,
};
use crate::broker::sequence::fits;
use crate::clock::{Schedule, SharedClock, Timer};
use crate::duration::hold_finite;
use crate::errors::ProgrammerError;
use crate::failure::{ProcedureAddress, byte_count_of};
use crate::identity::procedures_taken_of;
use crate::life::Life;
use crate::router::types::{BoxFuture, ConnectionHandle, Gauges, RouterError, TransportMessage};
use crate::transport::{
    Listeners, ReadyState, Sent, ServerListener, ServerTransport, TransportServerAddress,
    TransportServerClient, TransportServerRefusal, tell_server,
};

/// The connections a server's transport holds at once by default, half-open ones among them
/// (spec 15.12).
pub const MAXIMUM_CONNECTIONS: u64 = 10_000;

/// The connections one participant's id holds at once by default (spec 15.12).
pub const MAXIMUM_CONNECTIONS_PER_ADDRESS: u64 = 64;

/// How long a half-open connection waits for its client's first parcel by default (spec 15.23).
pub const ACCEPT_TIMEOUT: Duration = Duration::from_secs(30);

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// How a broker's server transport is built (spec 15.12, 15.18, 15.23).
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct BrokerTransportServerOptions {
    /// The names it serves, each a token, a server's as a host name is (spec 15.16): its clients'
    /// OPENs go to them; one at least, none given twice.
    pub names: Vec<String>,
    /// Whether it serves its names in a group, its broker handing each OPEN to one of the
    /// participants serving it, as a name served by several needs (spec 15.18); while it holds
    /// `maximum_connections` open connections, never counting a half-open one, it then leaves its
    /// names, and serves them again once it holds fewer. False when none.
    pub is_in_group: Option<bool>,
    /// The connections it holds at once, half-open ones among them, past which an OPEN takes the
    /// place of the oldest half-open connection, or is refused 503 where none is half-open (spec
    /// 15.12, 15.18): [`MAXIMUM_CONNECTIONS`] when none.
    pub maximum_connections: Option<u64>,
    /// The connections of one participant's id it holds at once, half-open ones among them, past
    /// which its OPEN takes the place of that id's oldest half-open connection, or is refused 503
    /// where that id holds none (spec 15.12, 15.18): [`MAXIMUM_CONNECTIONS_PER_ADDRESS`] when none.
    pub maximum_connections_per_address: Option<u64>,
    /// What may wait for its broker on a connection (spec 15.23), past which the connection is
    /// lost, a CLOSE of 4000: [`MAXIMUM_UNSENT_BYTES`] when none.
    pub maximum_unsent_bytes: Option<u64>,
    /// How long a half-open connection waits for its client's first parcel naming both halves (spec
    /// 15.23): [`ACCEPT_TIMEOUT`] when none, on its participant's clock; never is refused.
    pub accept_timeout: Option<Duration>,
    /// Whether its own leg is secure, as its application says of what stands in front of it (spec
    /// 15.22); its adapter's word when none.
    pub secure: Option<bool>,
    /// The procedures each of its connections takes, by their addresses (spec 9.11): a request to
    /// any other is answered as one to no resolver. Every procedure when none; none when empty.
    pub procedures: Option<Vec<ProcedureAddress>>,
    /// The procedures a connection takes by the name its OPEN reached, each a name it serves, in
    /// place of `procedures` for that name's connections (spec 9.11, 15.16, 15.18).
    pub procedures_by_name: Option<BTreeMap<String, Vec<ProcedureAddress>>>,
}

impl BrokerTransportServerOptions {
    /// A server transport serving `names`.
    #[must_use]
    pub fn new<N: Into<String>, I: IntoIterator<Item = N>>(names: I) -> Self {
        Self {
            names: names.into_iter().map(Into::into).collect(),
            is_in_group: None,
            maximum_connections: None,
            maximum_connections_per_address: None,
            maximum_unsent_bytes: None,
            accept_timeout: None,
            secure: None,
            procedures: None,
            procedures_by_name: None,
        }
    }
}

// a connection held, half-open or told, and the flag its router's pause sets, which its
// participant reads
struct HeldConnection {
    peer_id: String,
    // the name its OPEN reached, which says the procedures it takes
    name: String,
    opener: u64,
    is_peer_secure: bool,
    room: u64,
    handle: Option<ConnectionHandle>,
    accepting: Option<Arc<dyn Timer>>,
    // the order of its ACCEPT, which says the oldest half-open connection
    accepted: u64,
    // the order of its third leg, which its handle names
    arrival: u64,
    last_activity: Option<SystemTime>,
    paused: Arc<AtomicBool>,
}

struct ServerState {
    // every connection held, half-open ones among them, by its pair
    held: HashMap<Pair, HeldConnection>,
    // those its router was told of, by their handle
    handles: HashMap<ConnectionHandle, Pair>,
    // the names its broker holds a subscription to, from its SUBACK to its UNSUBACK
    subscribed: BTreeSet<String>,
    // the names asked of its broker, from its SUBSCRIBE to its SUBACK or its refusal
    joining: BTreeSet<String>,
    // whether it left its names while it holds its bound, served in a group
    is_full: bool,
    accepts: u64,
    arrivals: u64,
}

pub(crate) struct ServerInner {
    // itself, for what it sets going from its connections' ends
    me: Weak<Self>,
    participant: BrokerParticipant,
    names: Vec<String>,
    is_in_group: bool,
    maximum_connections: u64,
    maximum_per_address: u64,
    maximum_unsent: u64,
    accept_timeout: Duration,
    is_secure: bool,
    // the procedures a connection takes, every one when none, and in place of them, by the name
    // its OPEN reached
    procedures: Option<BTreeSet<ProcedureAddress>>,
    procedures_by_name: BTreeMap<String, BTreeSet<ProcedureAddress>>,
    life: Life,
    state: Mutex<ServerState>,
    listeners: Listeners<dyn ServerListener>,
}

/// A server's transport over a broker's participant, serving the names it is given.
#[derive(Clone)]
pub struct BrokerTransportServer {
    inner: Arc<ServerInner>,
}

impl fmt::Debug for BrokerTransportServer {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("BrokerTransportServer")
            .field("names", &self.inner.names)
            .finish_non_exhaustive()
    }
}

/// Refuses an OPEN with `status`, to the inbox it names: what names no inbox, nor a half, is
/// answered nowhere.
pub(crate) fn refuse_open(state: &ParticipantState, (open, status): (&Parcel, u16)) {
    let Some(id) = &open.id else {
        return;
    };

    if open.opener == 0 {
        return;
    }

    let mut refuse = Parcel::of(kinds::REFUSE);

    refuse.opener = open.opener;
    refuse.sequence = 1;
    refuse.status = Some(status);
    refuse.layouts = (status == 426).then(|| vec![LAYOUT]);
    state.quietly((state.config.inbox_of(id), &refuse));
}

impl ServerInner {
    fn tell<C: Fn(&dyn ServerListener)>(
        &self,
        (call, connection_handle): (C, Option<&ConnectionHandle>),
    ) {
        tell_server(&self.listeners, (call, connection_handle));
    }

    /// What it reports of its own, with the connection it came on, or none.
    pub(crate) fn report(
        &self,
        (error, connection_handle): (&RouterError, Option<&ConnectionHandle>),
    ) {
        for listener in self.listeners.all() {
            // ! a listener of errors that panics would loop: its panic is dropped (spec 15.1)
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                listener.on_error(error, connection_handle);
            }))
            .ok();
        }
    }

    fn ready(&self) -> ReadyState {
        self.life.ready_state()
    }

    // its stop's body, in its participant's turn: its names let go, then each connection closed
    // with 1001; settled once its broker let each name go
    fn stopping(self: &Arc<Self>) -> BoxFuture<Result<(), RouterError>> {
        let server = Arc::clone(self);
        let closing = self.participant.run(move |state: &mut ParticipantState| {
            // * all let go at once, each unsubscription before its CLOSEs in this turn, a name
            // counted until its UNSUBACK came: its broker's word (spec 15.21)
            let leaving: Vec<BoxFuture<()>> = server
                .asked()
                .into_iter()
                .map(|name| server.leave_one(name))
                .collect();
            let held: Vec<Pair> = locked(&server.state).held.keys().copied().collect();

            for pair in held {
                state.close(pair, (crate::broker::parcel::codes::GOING_AWAY, false));
            }

            leaving
        });

        Box::pin(async move {
            if let Ok(leaving) = closing.await {
                for left in leaving {
                    left.await;
                }
            }

            Ok(())
        })
    }

    /// In its participant's turn: an OPEN, or what came to `name`, one of its names, judged in the
    /// order spec 15.18 states; no parcel, or an OPEN that does not read, dropped and reported.
    pub(crate) fn take_open(
        self: &Arc<Self>,
        state: &mut ParticipantState,
        (name, read): (&str, ParcelRead),
    ) {
        let open = match read {
            ParcelRead::NoParcel(why) => {
                let error = reported(format!("a message to the name {name} is no parcel: {why}"));

                state.config.report(&error);

                return;
            }
            ParcelRead::DoesNotRead(prefix, why) => {
                if prefix.kind == kinds::OPEN {
                    let error = reported(format!(
                        "an OPEN to the name {name} does not read, dropped: {why}"
                    ));

                    state.config.report(&error);
                }

                return;
            }
            ParcelRead::Parcel(open) if open.kind == kinds::OPEN => open,
            ParcelRead::Parcel(_) => return,
        };

        if open.layout != LAYOUT {
            self.refuse(state, (&open, 426));

            return;
        }

        // * its id a token here: an OPEN whose id is no token does not read (spec 15.17)
        if open.bound.unwrap_or(0) < LEAST_BOUND {
            self.refuse(state, (&open, 400));

            return;
        }

        let id = open.id.clone().unwrap_or_default();

        // ! an OPEN whose id and half name a connection held is a copy, dropped in silence
        if locked(&self.state)
            .held
            .values()
            .any(|connection| connection.peer_id == id && connection.opener == open.opener)
        {
            return;
        }

        // * its participant's stop under way: what its broker hands it as it lets its names go is
        // refused, its adapter still up (spec 15.18, 15.21)
        if state.config.is_stopping()
            || self.ready() != ReadyState::Open
            || !self.place_for(state, &id)
        {
            self.refuse(state, (&open, 503));

            return;
        }

        self.accept(state, (&open, name));
    }

    // * past a bound, the oldest half-open connection's place taken, of the OPEN's id first, then of
    // every id: whether a place is left to the OPEN (spec 15.18)
    fn place_for(&self, state: &mut ParticipantState, id: &str) -> bool {
        // ! each bound read as it is reached: a place its id's bound took leaves the second
        if self.count_of(Some(id)) >= self.maximum_per_address && !self.take_place(state, Some(id))
        {
            return false;
        }

        self.count_of(None) < self.maximum_connections || self.take_place(state, None)
    }

    // the connections it holds, half-open ones among them, of `id` where given
    fn count_of(&self, id: Option<&str>) -> u64 {
        let count = locked(&self.state)
            .held
            .values()
            .filter(|connection| id.is_none_or(|id| connection.peer_id == id))
            .count();

        u64::try_from(count).unwrap_or(u64::MAX)
    }

    // * a place taken: the oldest half-open connection, of `id` where given, by the order of their
    // ACCEPTs, forgotten, telling nothing, and a RESET of its pair to the inbox its OPEN named,
    // before the ACCEPT of the OPEN that takes it, so that its client learns at once (spec 15.18,
    // after RFC 4987 §3.4); whether there was one
    fn take_place(&self, state: &mut ParticipantState, id: Option<&str>) -> bool {
        let oldest = locked(&self.state)
            .held
            .iter()
            .filter(|(_, connection)| {
                connection.handle.is_none() && id.is_none_or(|id| connection.peer_id == id)
            })
            .min_by_key(|(_, connection)| connection.accepted)
            .map(|(pair, connection)| (*pair, connection.peer_id.clone()));
        let Some((pair, peer)) = oldest else {
            return false;
        };

        state.drop_connection(pair, None);
        state.reset_peer((&peer, pair));

        true
    }

    // an OPEN refused, to the inbox it names, and told (spec 15.1)
    fn refuse(&self, state: &ParticipantState, (open, status): (&Parcel, u16)) {
        let Some(id) = open.id.clone() else {
            return;
        };

        if open.opener == 0 {
            return;
        }

        refuse_open(state, (open, status));

        let mut refusal =
            TransportServerRefusal::new(status, refuse_reason_of(status).unwrap_or("busy"));

        refusal.address = Some(id);

        self.tell((
            |listener: &dyn ServerListener| listener.on_refusal(&refusal),
            None,
        ));
    }

    // an OPEN answered with an ACCEPT, its connection half-open, holding its place, its accept
    // timeout armed on the clock given
    fn accept(self: &Arc<Self>, state: &mut ParticipantState, (open, name): (&Parcel, &str)) {
        let Some(acceptor) = state.draw_half() else {
            self.refuse(state, (open, 503));

            return;
        };
        let pair = (open.opener, acceptor);
        let peer = Peer::of(open);
        let owner: Arc<dyn ConnectionOwner> = Arc::<Self>::clone(self);
        let peer_id = peer.id.clone();
        let is_peer_secure = peer.is_secure;
        let paused = Arc::new(AtomicBool::new(false));

        state.hold(Setup {
            owner,
            pair,
            peer,
            sent: 0,
            maximum_unsent: self.maximum_unsent,
            is_half_open: true,
            paused: Arc::clone(&paused),
        });

        let room = state.room_of(pair).unwrap_or(0);
        let participant = self.participant.clone();
        // * forgotten, nothing told and nothing sent (spec 15.18)
        let accepting = self.participant.clock().arm(
            Schedule::Once(self.accept_timeout),
            Box::new(move || {
                participant.post(move |state: &mut ParticipantState| {
                    if state.is_half_open(pair) {
                        state.drop_connection(pair, None);
                    }
                });
            }),
        );

        let accepting = match accepting {
            Ok(timer) => timer,
            Err(error) => {
                state.drop_connection(pair, None);
                self.participant
                    .inner
                    .config
                    .report(&RouterError::Other(Arc::new(error)));
                return;
            }
        };
        {
            let mut held = locked(&self.state);

            held.accepts = held.accepts.saturating_add(1);

            let accepted = held.accepts;

            held.held.insert(
                pair,
                HeldConnection {
                    peer_id,
                    name: name.to_owned(),
                    opener: open.opener,
                    is_peer_secure,
                    room,
                    handle: None,
                    accepting: Some(accepting),
                    accepted,
                    arrival: 0,
                    last_activity: None,
                    paused,
                },
            );
        }

        // * its first parcel, as each of its connection's: held to what may wait for its broker
        state.accept_on((pair, self.is_secure));
    }

    /// Its names subscribed, as it starts, a name refused failing its start, and as its
    /// participant's link connects again, a name refused then reported and left unheld until its
    /// participant's next link.
    pub(crate) fn relink(self: &Arc<Self>) -> BoxFuture<Result<(), BrokerError>> {
        let state = locked(&self.state);

        if !matches!(self.ready(), ReadyState::Open | ReadyState::Connecting) || state.is_full {
            return Box::pin(async { Ok(()) });
        }

        drop(state);
        self.join()
    }

    /// Its link lost, its names held no more.
    pub(crate) fn unlinked(&self) {
        let mut state = locked(&self.state);

        state.subscribed.clear();
        state.joining.clear();
    }

    /// In its participant's turn, as it stops: each name its broker holds or was asked to hold let
    /// go, its unsubscription made as it is called, its served state kept so that its participant's
    /// next link serves it again; settles once its broker let each go (spec 15.21).
    pub(crate) fn let_go(self: &Arc<Self>) -> BoxFuture<()> {
        let leaving: Vec<BoxFuture<()>> = self
            .asked()
            .into_iter()
            .map(|name| self.leave_one(name))
            .collect();

        Box::pin(async move {
            for left in leaving {
                left.await;
            }
        })
    }

    // each name its broker holds, or was asked to hold and has not answered yet
    fn asked(&self) -> Vec<String> {
        let state = locked(&self.state);

        state.subscribed.union(&state.joining).cloned().collect()
    }

    // its names subscribed, alone or in its group, all asked at once, each counted once its broker
    // holds it; refused as it starts, its start fails, and at a link anew or a rejoin, it is
    // reported and left unheld, the gauge saying so
    fn join(self: &Arc<Self>) -> BoxFuture<Result<(), BrokerError>> {
        // * one its broker holds already, its participant's link having joined it, is asked once
        let asked: Vec<String> = {
            let state = locked(&self.state);

            self.names
                .iter()
                .filter(|name| !state.subscribed.contains(*name))
                .cloned()
                .collect()
        };
        let joining: Vec<BoxFuture<Result<(), BrokerError>>> =
            asked.into_iter().map(|name| self.join_one(name)).collect();

        Box::pin(async move {
            for each in joining {
                each.await?;
            }

            Ok(())
        })
    }

    // one name subscribed, counted once its broker holds it, and asked until then, so that a stop
    // lets it go; a SUBACK that comes once its participant's stop began, or its own, holds nothing,
    // that stop letting it go
    fn join_one(self: &Arc<Self>, name: String) -> BoxFuture<Result<(), BrokerError>> {
        let config = self.participant.config();
        let record = config.current_record();
        let subscription = BrokerSubscription {
            group: self.is_in_group.then(|| name.clone()),
            ..BrokerSubscription::default()
        };

        locked(&self.state).joining.insert(name.clone());

        let subscribing = config
            .adapter
            .subscribe(&config.name_of(&name), subscription);
        let server = Arc::clone(self);

        Box::pin(async move {
            let subscribed = subscribing.await;

            // ! held from its SUBACK on, in its participant's turn, where a stop reads it: asked
            // until then
            if subscribed.is_err() {
                locked(&server.state).joining.remove(&name);
            }

            match subscribed {
                Ok(()) => {
                    let participant = server.participant.clone();

                    participant
                        .run(move |state| {
                            locked(&server.state).joining.remove(&name);

                            let is_fenced = record.is_marked()
                                || matches!(
                                    server.ready(),
                                    ReadyState::Closing | ReadyState::Closed
                                );

                            if is_fenced {
                                return;
                            }

                            locked(&server.state).subscribed.insert(name.clone());
                            state.config.name_changed((
                                &name,
                                true,
                                server.is_in_group.then_some(name.as_str()),
                            ));
                        })
                        .await
                        .ok();

                    Ok(())
                }
                Err(reason)
                    if server.ready() == ReadyState::Open
                        && !server.participant.config().is_down_as_it_links() =>
                {
                    let error = reported(format!(
                        "the name {name} is not served: its broker refused its subscription, {reason}"
                    ));

                    let participant = server.participant.clone();

                    participant
                        .run(move |state| {
                            state.config.trace_report(&error, || None);
                            server.report((&error, None));
                        })
                        .await
                        .ok();

                    Ok(())
                }
                Err(reason) => Err(reason),
            }
        })
    }

    // the connections its router was told of, open: never a half-open one
    fn open_count(state: &ServerState) -> u64 {
        u64::try_from(state.handles.len()).unwrap_or(u64::MAX)
    }

    // * served in a group: its names left while it holds its bound of open connections, so its
    // capacity is its broker's placement, and a flood of OPENs never lets them go (spec 15.18)
    fn leave(self: &Arc<Self>) {
        {
            let mut state = locked(&self.state);

            if !self.is_in_group
                || state.is_full
                || Self::open_count(&state) < self.maximum_connections
            {
                return;
            }

            state.is_full = true;
        }

        let config = Arc::clone(self.participant.config());

        for name in &self.names {
            // * counted until its UNSUBACK came
            let leaving = config.adapter.unsubscribe(&config.name_of(name));
            let server = Arc::clone(self);
            let name = name.clone();

            self.participant.cover(async move {
                let left = leaving.await;
                let posted = Arc::clone(&server);

                server
                    .participant
                    .post(move |_state: &mut ParticipantState| posted.left((name, left)));
            });
        }
    }

    // a name it left, held no more once its UNSUBACK came; one its broker refused to let go
    // reported, and held still; and one served again meanwhile, which its rejoin found still held
    // and asked nothing of, asked anew
    fn left(self: &Arc<Self>, (name, left): (String, Result<(), BrokerError>)) {
        let config = Arc::clone(self.participant.config());

        if let Err(reason) = left {
            if config.is_let_go_reported(&reason) {
                config.report(&RouterError::Other(Arc::new(reason)));
            }

            return;
        }

        // * its link lost as its participant stopped let it go of its own: told nothing
        if config.is_lost_as_it_stops() {
            return;
        }

        let is_asked_anew = {
            let mut state = locked(&self.state);

            state.subscribed.remove(&name);

            !state.is_full && self.ready() == ReadyState::Open && config.is_linked()
        };

        config.name_changed((&name, false, self.is_in_group.then_some(name.as_str())));

        if is_asked_anew {
            let joining = self.join_one(name);

            self.participant.cover(async move {
                joining.await.ok();
            });
        }
    }

    // served in a group: its names served again once it holds fewer than its bound
    fn rejoin(self: &Arc<Self>) {
        let is_served = {
            let mut state = locked(&self.state);

            if !state.is_full || Self::open_count(&state) >= self.maximum_connections {
                return;
            }

            state.is_full = false;
            drop(state);

            self.ready() == ReadyState::Open
        };

        if is_served && self.participant.is_linked() {
            let joining = self.join();

            self.participant.cover(async move {
                joining.await.ok();
            });
        }
    }

    // one name let go as it stops, or as its participant does, its unsubscription made as it is
    // called, counted until its UNSUBACK came; one its broker refused to let go is reported unless
    // its link was lost meanwhile, and held still, its stop settling all the same, and one its link
    // lost as its participant stopped told nothing (spec 15.21)
    fn leave_one(self: &Arc<Self>, name: String) -> BoxFuture<()> {
        let config = Arc::clone(self.participant.config());
        let leaving = config.adapter.unsubscribe(&config.name_of(&name));
        let server = Arc::clone(self);

        Box::pin(async move {
            let left = leaving.await;
            let participant = server.participant.clone();

            participant
                .run(move |state| {
                    if let Err(reason) = left {
                        if config.is_let_go_reported(&reason) {
                            config.report(&RouterError::Other(Arc::new(reason)));
                        }

                        return;
                    }

                    // * its link lost as it stopped let it go of its own: told nothing, and held
                    // until that stop settles (debugging 13.5)
                    if config.is_lost_as_it_stops() {
                        return;
                    }

                    locked(&server.state).subscribed.remove(&name);
                    state.config.name_changed((
                        &name,
                        false,
                        server.is_in_group.then_some(name.as_str()),
                    ));
                })
                .await
                .ok();
        })
    }
}

impl ConnectionOwner for ServerInner {
    fn is_opener(&self) -> bool {
        false
    }

    // * the handle drawn at the third leg, by the proven id and the rank it came at, never given
    // twice (spec 15.1, decision 0025)
    fn opened(&self, (pair, peer): (Pair, &Peer)) -> Option<ConnectionHandle> {
        let handle: ConnectionHandle = {
            let mut state = locked(&self.state);

            state.arrivals = state.arrivals.saturating_add(1);

            let arrival = state.arrivals;
            let handle: ConnectionHandle = Arc::from(format!(
                "type={};participant={};ordinal={arrival}",
                self.participant.config().adapter.transport_type(),
                peer.id
            ));
            let held = state.held.get_mut(&pair)?;

            if let Some(timer) = held.accepting.take() {
                timer.cancel();
            }

            held.handle = Some(Arc::clone(&handle));
            held.arrival = arrival;
            state.handles.insert(Arc::clone(&handle), pair);

            handle
        };

        self.tell((
            |listener: &dyn ServerListener| listener.on_connection(&handle),
            Some(&handle),
        ));

        if let Some(me) = self.me.upgrade() {
            me.leave();
        }

        Some(handle)
    }

    fn delivered(&self, pair: Pair, message: TransportMessage) {
        let now = self.participant.clock().wall();
        let handle = {
            let mut state = locked(&self.state);
            let Some(held) = state.held.get_mut(&pair) else {
                return;
            };

            held.last_activity = Some(now);

            let handle = held.handle.clone();

            drop(state);

            handle
        };
        let Some(handle) = handle else {
            return;
        };

        self.tell((
            |listener: &dyn ServerListener| listener.on_message(message.clone(), &handle),
            Some(&handle),
        ));
    }

    fn ended(&self, (pair, _handle): (Pair, Option<ConnectionHandle>), end: End) -> bool {
        let End {
            is_clean, reported, ..
        } = end;
        let handle = {
            let mut state = locked(&self.state);
            let Some(mut held) = state.held.remove(&pair) else {
                return false;
            };

            if let Some(timer) = held.accepting.take() {
                timer.cancel();
            }

            if let Some(handle) = &held.handle {
                state.handles.remove(handle);
            }

            drop(state);

            held.handle
        };

        // a half-open connection lost is reported with no handle, as its router was never told it
        let is_told = reported.is_some();

        if let Some(reported) = reported {
            self.report((&reported, handle.as_ref()));
        }

        if let Some(handle) = &handle {
            self.tell((
                |listener: &dyn ServerListener| listener.on_close(is_clean, handle),
                Some(handle),
            ));
        }

        if let Some(me) = self.me.upgrade() {
            me.rejoin();
        }

        is_told
    }

    fn reported(
        &self,
        (_pair, handle): (Pair, Option<ConnectionHandle>),
        error: &RouterError,
    ) -> bool {
        self.report((error, handle.as_ref()));

        true
    }
}

// what it holds of a connection told, its pair and what the gauges count
impl BrokerTransportServer {
    /// A server transport over `participant`, serving its options' names.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for no name, a name that is no token, a name given twice or one
    /// another of its participant's server transports serves (spec 15.16), a group its adapter
    /// does not offer, a bound under 1, an accept timeout spec 1.4 does not hold, procedures that
    /// name service 0 or an id 0, or procedures given for a name it does not serve (spec 9.12).
    pub fn new(
        participant: &BrokerParticipant,
        options: &BrokerTransportServerOptions,
    ) -> Result<Self, ProgrammerError> {
        if options.names.is_empty() || options.names.iter().any(|name| !is_token(name)) {
            return Err(ProgrammerError::new(
                "a broker's server transport serves one name at least, each a token of base64url's alphabet, 1 to 64 characters",
            ));
        }

        // * a name given twice, refused once its names are tokens, before any is reserved (spec 15.16)
        let mut given = BTreeSet::new();

        if let Some(twice) = options.names.iter().find(|name| !given.insert(*name)) {
            return Err(ProgrammerError::new(format!(
                "the name {twice} is given twice"
            )));
        }

        let is_in_group = options.is_in_group.unwrap_or(false);
        let adapter = participant.adapter();

        if is_in_group && !adapter.capabilities().contains(BrokerCapabilities::GROUPS) {
            return Err(ProgrammerError::new(format!(
                "a name served in a group needs an adapter that offers groups, and the adapter of {} does not",
                participant.id()
            )));
        }

        for (name, bound) in [
            ("maximumConnections", options.maximum_connections),
            (
                "maximumConnectionsPerAddress",
                options.maximum_connections_per_address,
            ),
            ("maximumUnsentBytes", options.maximum_unsent_bytes),
        ] {
            if bound == Some(0) {
                return Err(ProgrammerError::new(format!(
                    "{name} is a whole number above 0, not 0"
                )));
            }
        }

        // ! never without end: a half-open place held for ever is a place taken (spec 15.23)
        let accept_timeout = hold_finite(
            "acceptTimeout",
            options.accept_timeout.unwrap_or(ACCEPT_TIMEOUT),
        )?;
        let names = options.names.clone();
        let taken = "a broker's server transport";
        let procedures = options
            .procedures
            .as_deref()
            .map(|procedures| procedures_taken_of(procedures, taken))
            .transpose()?;
        let mut procedures_by_name = BTreeMap::new();

        for (name, procedures) in options.procedures_by_name.iter().flatten() {
            if !names.contains(name) {
                return Err(ProgrammerError::new(format!(
                    "{taken} takes procedures for {name}, a name it does not serve (spec 9.12)"
                )));
            }

            procedures_by_name.insert(name.clone(), procedures_taken_of(procedures, taken)?);
        }

        let covering = participant.clone();
        let inner = Arc::new_cyclic(|me| ServerInner {
            me: Weak::clone(me),
            participant: participant.clone(),
            names,
            is_in_group,
            maximum_connections: options.maximum_connections.unwrap_or(MAXIMUM_CONNECTIONS),
            maximum_per_address: options
                .maximum_connections_per_address
                .unwrap_or(MAXIMUM_CONNECTIONS_PER_ADDRESS),
            maximum_unsent: options.maximum_unsent_bytes.unwrap_or(MAXIMUM_UNSENT_BYTES),
            accept_timeout,
            is_secure: options.secure.unwrap_or_else(|| adapter.is_secure()),
            procedures,
            procedures_by_name,
            life: Life::new(Box::new(move |future| covering.cover(future))),
            state: Mutex::new(ServerState {
                held: HashMap::new(),
                handles: HashMap::new(),
                subscribed: BTreeSet::new(),
                joining: BTreeSet::new(),
                is_full: false,
                accepts: 0,
                arrivals: 0,
            }),
            listeners: Listeners::default(),
        });

        participant.reserve((&inner.names, &inner))?;

        Ok(Self { inner })
    }

    /// The names it serves.
    #[must_use]
    pub fn names(&self) -> &[String] {
        &self.inner.names
    }

    /// Where it stands.
    #[must_use]
    pub fn ready_state(&self) -> ReadyState {
        self.inner.ready()
    }

    /// Starts it, and gives where: its participant's id, port 0, since it serves no port. Its
    /// participant started where it was not, linked anew where its link was taken over or its stop
    /// settled, and its names served, each subscribed; settles once its broker holds each.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] once its participant is disposed, its state kept, before anything
    /// else (spec 15.21), then once it is disposed itself (decision 0003); then unless
    /// Uninitialized or Closed, a second start even while the first is under way. What its
    /// participant's start fails with, or a name its broker refused, ending Closed.
    pub fn start(&self) -> BoxFuture<Result<TransportServerAddress, RouterError>> {
        // ! its participant disposed: its application's misuse, its state kept (spec 15.21)
        if self.inner.participant.is_disposed() {
            let disposed = self.inner.participant.config().disposed_refusal();

            return Box::pin(async move { Err(RouterError::Other(Arc::new(disposed))) });
        }

        let server = Arc::clone(&self.inner);

        self.inner.life.start(move || {
            let starting = server.participant.start();
            let id = server.participant.id().to_owned();

            Box::pin(async move {
                match starting.await {
                    Ok(()) => server.relink().await,
                    Err(error) => Err(error),
                }
                .map(|()| TransportServerAddress::new(id, 0))
                .map_err(|error| RouterError::Other(Arc::new(error)))
            })
        })
    }

    /// Stops it, as its stop does, then ends it for good: a start after it is its application's
    /// misuse (decision 0003); a later dispose settles with the first. Its participant is its
    /// application's to dispose.
    ///
    /// # Errors
    ///
    /// What its stop is refused with: a dispose while it starts, say.
    pub fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        let server = Arc::clone(&self.inner);

        self.inner.life.dispose(move || server.stopping())
    }

    /// The connections its router was told of, in the order they came: each its handle, its peer
    /// participant's id as its address, no port, and when it last delivered an envelope.
    #[must_use]
    pub fn clients(&self) -> Vec<TransportServerClient> {
        let mut told: Vec<_> = locked(&self.inner.state)
            .held
            .values()
            .filter_map(|held| {
                held.handle.as_ref().map(|handle| {
                    let client = TransportServerClient {
                        connection_handle: Arc::clone(handle),
                        address: held.peer_id.clone(),
                        port: None,
                        last_activity: held.last_activity,
                        transport_type: TRANSPORT_BROKER,
                    };

                    (held.arrival, client)
                })
            })
            .collect();

        told.sort_by_key(|(arrival, _)| *arrival);
        told.into_iter().map(|(_, client)| client).collect()
    }
}

impl ServerTransport for BrokerTransportServer {
    // a credential given here is not carried: the router fails a command that presents one its
    // transport cannot carry before it goes (spec 15.22)
    fn send(
        &self,
        message: TransportMessage,
        connection_handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        // refused before it goes, the connection kept: a text message is no envelope (spec 15.2)
        if message.is_text {
            return Err(RouterError::Other(Arc::new(ProgrammerError::new(
                crate::broker::TEXT_REFUSED,
            ))));
        }

        let held = {
            let state = locked(&self.inner.state);

            state
                .handles
                .get(connection_handle)
                .and_then(|pair| state.held.get(pair).map(|held| (*pair, held.room)))
        };
        let Some((pair, room)) = held else {
            return Ok(Sent::Done);
        };

        // refused before it goes, the connection kept: a parcel toward its client that leaves no
        // byte of the envelope (spec 15.20)
        if !fits((room, None)) {
            return Err(RouterError::Other(Arc::new(ProgrammerError::new(format!(
                "a parcel of {} leaves no byte of an envelope beside its credential",
                byte_count_of(room)
            )))));
        }

        let message = TransportMessage {
            data: message.data,
            ..TransportMessage::default()
        };

        self.inner
            .participant
            .post(move |state: &mut ParticipantState| state.send_on(pair, &message));

        Ok(Sent::Done)
    }

    // closed with a CLOSE of 1000, its close told clean; false when it held none by that handle
    fn close(&self, connection_handle: &ConnectionHandle) -> BoxFuture<bool> {
        let server = Arc::clone(&self.inner);
        let handle = Arc::clone(connection_handle);
        let closing = self
            .inner
            .participant
            .run(move |state: &mut ParticipantState| {
                let pair = locked(&server.state).handles.get(&handle).copied();

                pair.is_some_and(|pair| {
                    state.close(pair, (crate::broker::parcel::codes::NORMAL_CLOSURE, true));

                    true
                })
            });

        Box::pin(async move { closing.await.unwrap_or(false) })
    }

    fn listen(&self, listener: Arc<dyn ServerListener>) {
        self.inner.listeners.add(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ServerListener>) {
        self.inner.listeners.remove(listener);
    }

    // ! its state's lock alone, which it never holds as it tells a listener: the flag its
    // participant reads as each envelope of the connection comes whole, holding it from then on
    // (spec 15.23); its link reads on
    fn pause(&self, connection_handle: &ConnectionHandle) {
        let state = locked(&self.inner.state);

        if let Some(held) = state
            .handles
            .get(connection_handle)
            .and_then(|pair| state.held.get(pair))
        {
            held.paused.store(true, Ordering::SeqCst);
        }
    }

    // ! its state's lock alone, as `pause`: what the connection holds is handed on by a release
    // turn of its participant's, behind what is queued there, never within this call
    fn resume(&self, connection_handle: &ConnectionHandle) {
        let pair = {
            let state = locked(&self.inner.state);

            state.handles.get(connection_handle).and_then(|pair| {
                state.held.get(pair).map(|held| {
                    held.paused.store(false, Ordering::SeqCst);

                    *pair
                })
            })
        };

        if let Some(pair) = pair {
            self.inner
                .participant
                .post(move |state: &mut ParticipantState| state.release(pair));
        }
    }

    fn clock(&self) -> SharedClock {
        self.inner.participant.clock()
    }

    // its own leg, and its peer's, as its OPEN said (spec 15.22)
    fn is_secure(&self, connection_handle: &ConnectionHandle) -> bool {
        let state = locked(&self.inner.state);

        self.inner.is_secure
            && state
                .handles
                .get(connection_handle)
                .and_then(|pair| state.held.get(pair))
                .is_some_and(|held| held.is_peer_secure)
    }

    // nothing is carried toward a client (spec 15.22)
    fn carries_credential(&self, _connection_handle: &ConnectionHandle) -> bool {
        false
    }

    fn names_procedures(&self) -> bool {
        self.inner.procedures.is_some() || !self.inner.procedures_by_name.is_empty()
    }

    // by the name its OPEN reached: that name's procedures, else those given every name; false for
    // a handle it does not hold
    fn takes_procedure(
        &self,
        connection_handle: &ConnectionHandle,
        address: ProcedureAddress,
    ) -> bool {
        let inner = &self.inner;
        let state = locked(&inner.state);

        state
            .handles
            .get(connection_handle)
            .and_then(|pair| state.held.get(pair))
            .is_some_and(|held| {
                inner
                    .procedures_by_name
                    .get(&held.name)
                    .or(inner.procedures.as_ref())
                    .is_none_or(|procedures| procedures.contains(&address))
            })
    }

    // its stop, its life's: no OPEN taken from now, one that comes refused 503; its names let go,
    // each unsubscription handed before each connection's CLOSE of 1001, its close told unclean,
    // settling once its broker let each go; its participant's link kept (spec 15.21)
    fn stop(&self) -> BoxFuture<Result<(), RouterError>> {
        let server = Arc::clone(&self.inner);

        self.inner.life.stop(move || server.stopping())
    }

    fn gauges(&self) -> Option<Gauges> {
        let config = self.inner.participant.config();
        let (pairs, handles, names) = {
            let state = locked(&self.inner.state);

            (
                state.held.keys().copied().collect::<Vec<Pair>>(),
                state
                    .handles
                    .keys()
                    .cloned()
                    .collect::<Vec<ConnectionHandle>>(),
                state.subscribed.len(),
            )
        };
        let counted = config.counted_of(&pairs);
        let half_open = counted
            .iter()
            .filter(|counters| !counters.is_open.load(Ordering::SeqCst))
            .count();
        let mut gauges = Gauges::default();

        gauges.counts.insert(
            "connections",
            u64::try_from(handles.len()).unwrap_or(u64::MAX),
        );
        gauges.counts.insert("departures", config.departures());
        gauges
            .counts
            .insert("halfOpen", u64::try_from(half_open).unwrap_or(u64::MAX));
        gauges.counts.insert(
            "largestPartsBytes",
            counted
                .iter()
                .map(|counters| counters.parts.load(Ordering::SeqCst))
                .max()
                .unwrap_or(0),
        );
        gauges.counts.insert(
            "largestUnsentBytes",
            counted
                .iter()
                .map(|counters| counters.unsent.load(Ordering::SeqCst))
                .max()
                .unwrap_or(0),
        );
        gauges
            .counts
            .insert("names", u64::try_from(names).unwrap_or(u64::MAX));
        gauges
            .counts
            .insert("partsBytes", config.parts_bounds.budget.held());
        gauges.counts.insert(
            "unsentBytes",
            counted
                .iter()
                .map(|counters| counters.unsent.load(Ordering::SeqCst))
                .fold(0_u64, u64::saturating_add),
        );
        gauges
            .ceilings
            .insert("connections", self.inner.maximum_connections);
        gauges
            .ceilings
            .insert("halfOpen", self.inner.maximum_connections);
        gauges.ceilings.insert(
            "largestPartsBytes",
            config.parts_bounds.maximum_envelope_parts_bytes,
        );
        gauges
            .ceilings
            .insert("largestUnsentBytes", self.inner.maximum_unsent);
        gauges
            .ceilings
            .insert("partsBytes", config.parts_bounds.budget.budget());
        gauges.connection_handles.extend(handles);

        Some(gauges)
    }

    fn transport_type(&self) -> Option<&str> {
        Some(self.inner.participant.config().adapter.transport_type())
    }
}
