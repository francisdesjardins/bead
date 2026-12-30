//! A server's transport over a broker's participant (spec 15.18 to 15.23): it serves its names,
//! judges each OPEN that comes to them in order — a layout to come refused 426, a receive bound
//! under 1,024 refused 400, a copy of a connection or an OPEN it holds dropped, one it is not open
//! to take, its start not settled or its stop or its participant's begun, refused 503; past
//! `maximumConnectionsPerAddress` an OPEN takes the place of its id's oldest half-open connection,
//! and past `maximumConnections` of the oldest it holds, refused 503 where there is none — and
//! answers any other with an ACCEPT, its connection then half-open, holding its place and telling
//! nothing. While its participant's link is not up, it holds such an OPEN unanswered, in that place,
//! and answers each in the order it came once that link is up. It tells its router the connection,
//! drawing its handle `type=…;participant=…;ordinal=…`, once the client's first parcel naming both
//! halves proves it reads its inbox. It forgets a half-open connection whose third leg did not come
//! within its accept timeout, or whose place an OPEN took, the second with a RESET to its peer
//! before that OPEN's ACCEPT. It hands its router each envelope with its peer participant's id as
//! its address and no port, the credential its DATA carried beside it; it carries none toward its
//! client. A connection its router paused is held by its participant, never its link (spec 15.12,
//! 15.23).

use core::error::Error;
use core::fmt;
use core::sync::atomic::{AtomicBool, Ordering};
use core::task::{Context, Poll, Waker};
use core::time::Duration;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex, Weak};
use std::time::SystemTime;

use tokio::sync::oneshot;

use crate::broker::adapter::{BrokerCapabilities, BrokerError, BrokerSubscription};
use crate::broker::memory::TRANSPORT_BROKER;
use crate::broker::parcel::{
    LAYOUT, LEAST_BOUND, Parcel, ParcelRead, is_token, kinds, refuse_reason_of,
};
use crate::broker::participant::{
    BrokerParticipant, Config, ConnectionOwner, End, Pair, ParticipantState, Peer, Setup,
    StopRecord, reported,
};
use crate::broker::sequence::fits;
use crate::broker::transport_client::MAXIMUM_UNSENT_BYTES;
use crate::failures::errors::ProgrammerError;
use crate::failures::failure::{ProcedureAddress, byte_count_of};
use crate::router::types::{BoxFuture, ConnectionHandle, Gauges, RouterError, TransportMessage};
use crate::runtime::clock::{Schedule, SharedClock, Timer};
use crate::runtime::duration::hold_finite;
use crate::runtime::lock::locked;
use crate::runtime::owner::WeakOwner;
use crate::service::identity::procedures_taken_of;
use crate::transport::life::Life;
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
    /// 15.12, 15.18): [`MAXIMUM_CONNECTIONS`] when none. An OPEN it holds before its participant's
    /// link is up takes a place as a half-open one, and is refused 503 once another takes it.
    pub maximum_connections: Option<u64>,
    /// The connections of one participant's id it holds at once, half-open ones among them, past
    /// which its OPEN takes the place of that id's oldest half-open connection, or is refused 503
    /// where that id holds none (spec 15.12, 15.18): [`MAXIMUM_CONNECTIONS_PER_ADDRESS`] when none.
    /// An OPEN it holds before its participant's link is up counts as a half-open one.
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
    client_address: crate::ClientAddress,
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

// an OPEN held unanswered while its participant's link is not up, and the name it reached
struct HeldOpen {
    open: Parcel,
    name: String,
}

impl HeldOpen {
    fn is_of(&self, id: &str) -> bool {
        self.open.id.as_deref() == Some(id)
    }
}

struct ServerState {
    // every connection held, half-open ones among them, by its pair
    held: HashMap<Pair, HeldConnection>,
    // ! each OPEN held before its participant's link is up, in the order it came: a half-open
    // connection's place each, answered at that link's `up` (spec 15.18, 15.21)
    waiting: Vec<HeldOpen>,
    // those its router was told of, by their handle
    handles: HashMap<ConnectionHandle, Pair>,
    // whether it left its names while it holds its bound, served in a group
    is_full: bool,
    // ! whether its start asked its names, in its participant's turn, after its participant's `up`:
    // until then a link asks none of them, and from the turn a failed start let them go, before
    // its ready state says closed, none either (spec 15.21)
    has_asked: bool,
    // whether its start is under way, until its names settled
    is_starting: bool,
    // the cause of its broker's refusal it last reported
    ending: Option<Arc<dyn Error + Send + Sync>>,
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

    pub(crate) fn served(&self) -> &[String] {
        &self.names
    }

    fn ready(&self) -> ReadyState {
        self.life.ready_state()
    }

    /// Whether it serves `name` and its start is under way, its names not all settled.
    pub(crate) fn is_starting(&self, name: &str) -> bool {
        locked(&self.state).is_starting && self.names.iter().any(|served| served == name)
    }

    // whether `refusal` is of a cause it reported already, the same one its adapter gave: a link's end
    // that refused several of its names is one refusal, reported once
    fn has_reported(&self, refusal: &BrokerError) -> bool {
        let Some(ending) = refusal.denied_source() else {
            return false;
        };
        let former = locked(&self.state).ending.replace(Arc::clone(ending));

        former.is_some_and(|former| core::ptr::addr_eq(Arc::as_ptr(&former), Arc::as_ptr(ending)))
    }

    // its stop's body, in its participant's turn: its names let go, each unsubscription handed at
    // once, never behind a subscription's answer, then each connection closed with 1001; settled
    // once its broker's word on each name came
    fn stopping(self: &Arc<Self>) -> BoxFuture<Result<(), RouterError>> {
        let server = Arc::clone(self);
        let closing = self.participant.run(move |state: &mut ParticipantState| {
            // * each OPEN it held, its participant's link not up: refused 503 while its adapter is
            // up, and forgotten otherwise (spec 15.18, 15.21)
            server.end_held(state, state.config.is_adapter_up());

            // * all let go at once, each unsubscription before its CLOSEs in this turn, a name
            // counted until its broker's word came (spec 15.21)
            let leaving = server.leave_all(BY_ITS_SERVER);
            let held: Vec<Pair> = locked(&server.state).held.keys().copied().collect();

            for pair in held {
                state.close(pair, (crate::broker::parcel::codes::GOING_AWAY, false));
            }

            leaving
        });

        Box::pin(async move {
            if let Ok(leaving) = closing.await {
                leaving.await;
            }

            Ok(())
        })
    }

    // a start that failed serves nothing: each name its broker holds or was asked to hold for it let
    // go, handed before that start fails, whose failure awaits no broker's word on them; its next
    // start awaits it before it asks such a name again (spec 15.21)
    async fn give_up(self: &Arc<Self>) {
        let server = Arc::clone(self);

        self.participant
            .run(move |_state: &mut ParticipantState| {
                locked(&server.state).has_asked = false;

                // ! its participant's stop under way lets go itself of what a link up holds, and
                // ends the rest with the link: its adapter may be stopping already
                if !server.participant.config().is_stopping() {
                    drop(server.leave_all(BY_ITS_SERVER));
                }
            })
            .await
            .ok();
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

        // ! closed or never started, its name left held: another may serve it, whose ACCEPT a
        // refusal would beat
        if matches!(self.ready(), ReadyState::Closed | ReadyState::Uninitialized)
            && self.participant.naming().is_left(name)
        {
            self.participant.naming().release(name);

            return;
        }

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

        // ! an OPEN whose id and half name a connection held, or an OPEN held, is a copy, dropped
        // in silence
        let is_copy = {
            let held = locked(&self.state);

            held.held
                .values()
                .any(|connection| connection.peer_id == id && connection.opener == open.opener)
                || held
                    .waiting
                    .iter()
                    .any(|waiting| waiting.is_of(&id) && waiting.open.opener == open.opener)
        };

        if is_copy {
            return;
        }

        // * not open yet, a name its broker granted while its start awaits another; or stopping, or
        // its participant's stop under way: what its broker hands it as it lets its names go is
        // refused, its adapter still up (spec 15.18, 15.21)
        if state.config.is_stopping()
            || self.ready() != ReadyState::Open
            || !self.place_for(state, &id)
        {
            self.refuse(state, (&open, 503));
            self.busy(name);

            return;
        }

        // * its participant's link not up: held unanswered, its place taken, and answered once that
        // link is up (spec 15.18, 15.21)
        if !state.config.is_linked() {
            locked(&self.state).waiting.push(HeldOpen {
                open,
                name: name.to_owned(),
            });

            return;
        }

        self.accept(state, (&open, name));
    }

    /// In its participant's turn, as its link tells `up`: each OPEN it held answered, in the order
    /// it came, before any that comes later (spec 15.18, 15.21). Its stop called before then, from
    /// a listener of that `up` among others, leaves them to its stop's body, which refuses them.
    pub(crate) fn answer_held(self: &Arc<Self>, state: &mut ParticipantState) {
        // ! read before they are taken: its stop's body, in a later turn, refuses them 503
        if self.ready() != ReadyState::Open {
            return;
        }

        let waiting = core::mem::take(&mut locked(&self.state).waiting);

        for held in waiting {
            self.accept(state, (&held.open, &held.name));
        }
    }

    /// In its participant's turn, at a stop, its own or its participant's, before its link is up:
    /// each OPEN it held refused 503 `busy` where `is_refused`, its participant's adapter up, and
    /// forgotten otherwise; neither asks a let-go (spec 15.18, 15.21).
    pub(crate) fn end_held(&self, state: &ParticipantState, is_refused: bool) {
        let waiting = core::mem::take(&mut locked(&self.state).waiting);

        if is_refused {
            for held in &waiting {
                self.refuse(state, (&held.open, 503));
            }
        }
    }

    /// Each OPEN it held forgotten, telling nothing, as its participant's link is taken over or its
    /// reconnection ends: its client's connect fails in its own time (spec 15.21).
    pub(crate) fn forget_held(&self) {
        locked(&self.state).waiting.clear();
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

    // the connections it holds, half-open ones and OPENs held among them, of `id` where given
    fn count_of(&self, id: Option<&str>) -> u64 {
        let (connections, waiting) = {
            let held = locked(&self.state);

            (
                held.held
                    .values()
                    .filter(|connection| id.is_none_or(|id| connection.peer_id == id))
                    .count(),
                held.waiting
                    .iter()
                    .filter(|waiting| id.is_none_or(|id| waiting.is_of(id)))
                    .count(),
            )
        };

        u64::try_from(connections.saturating_add(waiting)).unwrap_or(u64::MAX)
    }

    // * a place taken: the oldest OPEN held, of `id` where given, refused 503 `busy` at once, no
    // let-go asked; otherwise the oldest half-open connection, of `id` where given, by the order of
    // their ACCEPTs, forgotten, telling nothing, and a RESET of its pair to the inbox its OPEN
    // named, before the ACCEPT of the OPEN that takes it; so that its client learns at once (spec
    // 15.18, after RFC 4987 §3.4); whether there was one
    fn take_place(&self, state: &mut ParticipantState, id: Option<&str>) -> bool {
        let waiting = {
            let mut held = locked(&self.state);

            held.waiting
                .iter()
                .position(|waiting| id.is_none_or(|id| waiting.is_of(id)))
                .map(|at| held.waiting.remove(at))
        };

        if let Some(waiting) = waiting {
            self.refuse(state, (&waiting.open, 503));

            return true;
        }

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
            self.busy(name);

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
            name: Some(name.to_owned()),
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
                    client_address: crate::ClientAddress::Broker(crate::BrokerClientAddress::new(
                        peer_id.as_str(),
                        self.participant.config().adapter.transport_type(),
                    )),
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

    /// Its names subscribed as its participant's link connects again, where its start asked them: a
    /// name refused then is reported and left unheld until a rejoin or its participant's next link.
    pub(crate) fn relink(self: &Arc<Self>) -> BoxFuture<Result<(), BrokerError>> {
        self.join(false)
    }

    /// In its participant's turn, as it stops: each name its broker holds or was asked to hold let
    /// go, its unsubscription made as it is called, its served state kept so that its participant's
    /// next link serves it again; a let-go its own stop has under way joined, never asked again;
    /// settles once its broker's word on each name came (spec 15.21).
    pub(crate) fn let_go(self: &Arc<Self>) -> BoxFuture<()> {
        self.leave_all(BY_ITS_PARTICIPANT)
    }

    // in its participant's turn: each of its names let go as `cause` says, settling once each
    // let-go answered
    fn leave_all(self: &Arc<Self>, cause: Leaving) -> BoxFuture<()> {
        let names: BTreeSet<&String> = self.names.iter().collect();
        let leaving: Vec<oneshot::Receiver<()>> = names
            .into_iter()
            .map(|name| self.participant.naming().leave_one(name, cause))
            .collect();

        Box::pin(async move {
            for left in leaving {
                left.await.ok();
            }
        })
    }

    // whether it wants its names held: its start having asked them and not failed, and not full at
    // maximumConnections
    fn wants(&self) -> bool {
        let is_asking = {
            let state = locked(&self.state);

            state.has_asked && !state.is_full
        };

        is_asking && matches!(self.ready(), ReadyState::Open | ReadyState::Connecting)
    }

    // its names subscribed, alone or in its group, all asked at once in its participant's turn,
    // each counted once its broker holds it; refused as it starts, its start fails at the first,
    // awaiting no other's answer, and at a link anew or a rejoin, it is reported and left unheld,
    // the gauge saying so
    fn join(self: &Arc<Self>, is_start: bool) -> BoxFuture<Result<(), BrokerError>> {
        let server = Arc::clone(self);
        let asking = self.participant.run(move |_state: &mut ParticipantState| {
            if is_start {
                locked(&server.state).has_asked = true;
            }

            if !server.wants() {
                return Vec::new();
            }

            server
                .names
                .iter()
                .map(|name| server.ask((name, is_start)))
                .collect::<Vec<_>>()
        });

        Box::pin(async move {
            let asked = asking
                .await
                .map_err(|_gone| BrokerError::failed("the participant is gone"))?
                .into_iter()
                .map(|each| -> BoxFuture<Result<(), BrokerError>> {
                    Box::pin(async move { each.await.unwrap_or(Ok(())) })
                })
                .collect();

            first_refused(asked).await
        })
    }

    // * in its participant's turn: `name` subscribed where it wants it and its broker does not hold
    // it, or holds it only as a let-go that failed left it; one asked while a subscription or a
    // let-go of the name is under way on its link waits until both answered (spec 15.21)
    fn ask(
        self: &Arc<Self>,
        (name, is_start): (&str, bool),
    ) -> oneshot::Receiver<Result<(), BrokerError>> {
        let (asked, answered) = oneshot::channel();
        // ! the link sets this before reading the servers, so it finds this start if the ask waits
        let is_asked = self.participant.config().are_names_asked();

        let naming = self.participant.naming();

        naming.on_names(
            |Changing {
                 names,
                 link,
                 effects,
             }| {
                let record = names.fresh((name, link), effects);

                if !is_asked {
                    // ! no link asks its names yet: wanted, for the next one to ask
                    effects.push(Effect::Answer(vec![asked], Ok(())));
                } else if record.subscribing.is_some() || record.leaving.is_some() {
                    record.waiting.push(WaitingForName {
                        server: Arc::clone(self),
                        is_start,
                        caller: asked,
                    });
                } else if self.wants() && record.is_left() && record.is_held_otherwise(self) {
                    record.waiting.push(WaitingForName {
                        server: Arc::clone(self),
                        is_start,
                        caller: asked,
                    });
                    Naming::hand_let_go(
                        Changing {
                            names,
                            link,
                            effects,
                        },
                        Letting {
                            name,
                            cause: AGAIN,
                            callers: Vec::new(),
                        },
                    );
                } else if self.wants() && (!record.is_held || record.is_left()) {
                    naming.hand_subscription(
                        Changing {
                            names,
                            link,
                            effects,
                        },
                        Asking {
                            name,
                            server: self,
                            is_start,
                            callers: vec![asked],
                        },
                    );
                } else {
                    effects.push(Effect::Answer(vec![asked], Ok(())));
                }
            },
        );

        answered
    }

    // * in its participant's turn, an OPEN to `name` refused 503: a name a failed let-go left held,
    // which it does not want, has that let-go asked again, unless one is under way, a failure of it
    // not reported again (spec 15.18, 15.21, after MQTT 5.0 §4.8.2)
    fn busy(self: &Arc<Self>, name: &str) {
        if self.wants() {
            return;
        }

        self.participant.naming().release(name);
    }

    // the connections its router was told of, open: never a half-open one
    fn open_count(state: &ServerState) -> u64 {
        u64::try_from(state.handles.len()).unwrap_or(u64::MAX)
    }

    // * in its participant's turn, served in a group: its names left while it holds its bound of
    // open connections, so its capacity is its broker's placement, and a flood of OPENs never lets
    // them go (spec 15.18)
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

        drop(self.leave_all(BY_ITS_SERVER));
    }

    // in its participant's turn, served in a group: its names served again once it holds fewer
    // than its bound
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
            for name in &self.names {
                drop(self.ask((name, false)));
            }
        }
    }
}

/// What works on its participant's names, in its turn: their records are its own, whichever server
/// transport asked, one disposed or let go of among them.
#[derive(Clone)]
pub(crate) struct Naming {
    pub(crate) config: Arc<Config>,
    pub(crate) owner: WeakOwner<ParticipantState>,
}

impl Naming {
    // in its participant's turn: `name` let go as `cause` says, where its broker holds it or was
    // asked to and has not answered: at once, never behind a subscription's answer, which it
    // meets; a let-go of the name under way on its link joined, asked of its broker once; a
    // subscription waiting behind them cancelled (spec 15.21)
    fn leave_one(&self, name: &str, cause: Leaving) -> oneshot::Receiver<()> {
        let (left, answered) = oneshot::channel();

        self.on_names(
            |Changing {
                 names,
                 link,
                 effects,
             }| {
                let record = names.fresh((name, link), effects);
                let waiting = core::mem::take(&mut record.waiting);

                if !waiting.is_empty() {
                    effects.push(Effect::Answer(callers_of(waiting), Ok(())));
                }

                if let Some(leaving) = &mut record.leaving {
                    leaving.callers.push(left);
                    leaving.is_reported |= cause.is_reported;

                    if let Some(met) = &mut record.met {
                        met.is_participant_s |= cause.is_participant_s;
                    }

                    return;
                }

                if record.subscribing.is_some() {
                    let met = record.met.get_or_insert_with(Met::default);

                    met.let_go = None;
                    met.is_participant_s |= cause.is_participant_s;
                } else if !record.is_held {
                    effects.push(Effect::Release(vec![left]));

                    return;
                }

                Self::hand_let_go(
                    Changing {
                        names,
                        link,
                        effects,
                    },
                    Letting {
                        name,
                        cause,
                        callers: vec![left],
                    },
                );
            },
        );

        answered
    }

    // a let-go of `name` handed to its adapter, for `callers`
    fn hand_let_go(
        Changing {
            names,
            link,
            effects,
        }: Changing<'_>,
        Letting {
            name,
            cause,
            callers,
        }: Letting<'_>,
    ) {
        let serial = names.serial();

        names.record_of(name).leaving = Some(Let {
            serial,
            link,
            is_reported: cause.is_reported,
            callers,
        });
        effects.push(Effect::Unsubscribe(name.to_owned(), serial));
    }

    // a subscription of `name` handed to its adapter, for `callers`, its record holding it
    fn hand_subscription(
        &self,
        Changing {
            names,
            link,
            effects,
        }: Changing<'_>,
        Asking {
            name,
            server,
            is_start,
            callers,
        }: Asking<'_>,
    ) {
        let serial = names.serial();
        let stop = self.config.current_record();
        let record = names.record_of(name);

        record.server = Arc::downgrade(server);
        record.is_in_group = server.is_in_group;
        let answering = Arc::new(Answering {
            name: name.to_owned(),
            serial,
            server: Arc::clone(server),
            answer: Mutex::new(Answer::None),
            hearing: Mutex::new(None),
        });

        record.subscribing = Some(Subscribing {
            serial,
            link,
            record: stop,
            is_start,
            callers,
            answering: Arc::clone(&answering),
        });
        effects.push(Effect::Subscribe(answering));
    }

    // in its participant's turn: a subscription's answer judged, once, whether its own task told it
    // or its link's loss read it
    fn hear(&self, answering: &Answering) {
        if let Some(subscribed) = answering.take() {
            self.subscribed(answering, subscribed);
        }
    }

    /// In its participant's turn, as its link's loss is heard, before anything of it: each refusal
    /// of its broker's that its adapter gave already, before it told that loss, is judged on that
    /// link, whatever order the two reached that turn in (spec 15.21, 15.24).
    pub(crate) fn hear_refused(&self) {
        let under_way: Vec<Arc<Answering>> = locked(&self.config.records)
            .records
            .values()
            .filter_map(|record| record.subscribing.as_ref())
            .map(|subscribing| Arc::clone(&subscribing.answering))
            .collect();

        for answering in under_way {
            if answering
                .read(&mut Context::from_waker(Waker::noop()))
                .is_pending()
            {
                // ! that read took the place of its own task's waker
                answering.wake();
            } else if answering.is_refused() {
                self.hear(&answering);
            }
        }
    }

    // in its participant's turn: what its broker said of a name's subscription. Held from its
    // SUBACK on; one a let-go met holds nothing unless that let-go failed, and tells its caller it
    // did not hold, never a failure; one its participant's stop overtook holds nothing; one its
    // broker refused fails its start, or is reported once it started
    fn subscribed(&self, answering: &Answering, subscribed: Result<(), BrokerError>) {
        let Answering {
            name,
            serial,
            server,
            ..
        } = answering;

        self.on_names(
            |Changing {
                 names,
                 link,
                 effects,
             }| {
                let Some(record) = names.records.get_mut(name) else {
                    return;
                };
                let Some(subscribing) = record
                    .subscribing
                    .take_if(|subscribing| subscribing.serial == *serial)
                else {
                    return;
                };

                // ! an answer of a link its participant heard lost, or of one before its last start,
                // changes nothing (spec 15.21)
                if subscribing.link != link {
                    effects.push(Effect::Answer(subscribing.callers, Ok(())));

                    return;
                }

                if let Some(met) = &mut record.met {
                    met.subscription = Some(subscribed.is_ok());
                    effects.push(Effect::Answer(subscribing.callers, Ok(())));
                } else {
                    match subscribed {
                        // * one its participant's stop met, which its adapter's stop failed: no
                        // answer, never a refusal, and reported nothing (spec 15.21)
                        Err(_) if subscribing.record.is_marked() => {
                            effects.push(Effect::Answer(subscribing.callers, Ok(())));
                        }
                        Ok(()) => {
                            if !subscribing.record.is_marked() {
                                if !record.is_held {
                                    record.is_held = true;
                                    effects.push(Effect::Tell {
                                        name: name.clone(),
                                        is_held: true,
                                        is_in_group: record.is_in_group,
                                    });
                                }

                                record.is_residual = false;
                            }

                            effects.push(Effect::Answer(subscribing.callers, Ok(())));
                        }
                        Err(reason)
                            if subscribing.is_start && server.ready() == ReadyState::Connecting =>
                        {
                            // ! its start fails some turns later, by when its participant's next
                            // link may ask its names
                            locked(&server.state).has_asked = false;
                            effects.push(Effect::Answer(subscribing.callers, Err(reason)));
                        }
                        Err(reason) => {
                            // * of a link's or a rejoin's ask: its start settled, whether or not its
                            // ready state says so yet
                            if matches!(server.ready(), ReadyState::Open | ReadyState::Connecting) {
                                effects.push(Effect::Refused {
                                    name: name.clone(),
                                    reason,
                                    server: Arc::clone(server),
                                });
                            }

                            effects.push(Effect::Answer(subscribing.callers, Ok(())));
                        }
                    }
                }

                record.settle_met(name, effects);
                self.proceed(
                    Changing {
                        names,
                        link,
                        effects,
                    },
                    name,
                );
            },
        );
    }

    // in its participant's turn: what its broker said of `name`'s let-go. Let go, it is told so
    // where it was told held; refused or not answered within its adapter's bound, it is reported
    // once where its cause reports it, and stays held (spec 15.21)
    fn left(&self, (name, serial): (&str, u64), left: Result<(), BrokerError>) {
        self.on_names(
            |Changing {
                 names,
                 link,
                 effects,
             }| {
                let Some(record) = names.records.get_mut(name) else {
                    return;
                };
                let Some(leaving) = record.leaving.take_if(|leaving| leaving.serial == serial)
                else {
                    return;
                };

                // ! an answer of a link its participant heard lost changes nothing (spec 15.21)
                if leaving.link != link {
                    effects.push(Effect::Release(leaving.callers));

                    return;
                }

                if let Some(met) = &mut record.met {
                    met.let_go = Some(left.is_ok());
                }

                match left {
                    Ok(()) if record.is_held => {
                        record.is_held = false;
                        record.is_residual = false;
                        effects.push(Effect::Tell {
                            name: name.to_owned(),
                            is_held: false,
                            is_in_group: record.is_in_group,
                        });
                    }
                    Ok(()) => {}
                    Err(reason) => {
                        // * an adapter's refusal of a misuse is never its broker's word
                        if leaving.is_reported && !matches!(reason, BrokerError::Refused(_)) {
                            effects.push(Effect::Report(reason));
                        }

                        record.is_residual = record.is_held;
                    }
                }

                record.settle_met(name, effects);
                effects.push(Effect::Release(leaving.callers));
                self.proceed(
                    Changing {
                        names,
                        link,
                        effects,
                    },
                    name,
                );
            },
        );
    }

    // * the subscription that waits behind `name`'s operations, once none is under way: asked
    // where it wants the name and its broker does not hold it, or holds it only as a failed let-go
    // left it, and otherwise settled as one that held or did not, never as a failure (spec 15.21)
    fn proceed(
        &self,
        Changing {
            names,
            link,
            effects,
        }: Changing<'_>,
        name: &str,
    ) {
        let record = names.record_of(name);

        if record.subscribing.is_some() || record.leaving.is_some() || record.waiting.is_empty() {
            return;
        }

        let waiting = core::mem::take(&mut record.waiting);
        let Some(server) = waiting.first().map(|wait| Arc::clone(&wait.server)) else {
            return;
        };
        let is_start = waiting.iter().any(|wait| wait.is_start);
        let waiting = callers_of(waiting);
        let is_asked =
            (!record.is_held || record.is_left()) && server.wants() && !self.config.is_stopping();

        if is_asked && record.is_held_otherwise(&server) {
            let how = if record.is_in_group {
                "in its group"
            } else {
                "alone"
            };

            effects.push(Effect::Answer(
                waiting,
                Err(BrokerError::failed(format!(
                    "the name {name} is still held {how}, its let-go having failed"
                ))),
            ));
        } else if is_asked {
            self.hand_subscription(
                Changing {
                    names,
                    link,
                    effects,
                },
                Asking {
                    name,
                    server: &server,
                    is_start,
                    callers: waiting,
                },
            );
        } else {
            effects.push(Effect::Answer(waiting, Ok(())));
        }
    }

    // in its participant's turn: its names' record changed under its lock, then what that asks
    // done once the lock is let go, in order: an adapter's call, a name told, a report, a caller
    // answered
    fn on_names<F: FnOnce(Changing<'_>)>(&self, change: F) {
        let config = &self.config;
        let link = config.link();
        let mut effects = Vec::new();

        {
            let mut names = locked(&config.records);

            change(Changing {
                names: &mut names,
                link,
                effects: &mut effects,
            });
        }

        for effect in effects {
            self.apply(effect);
        }
    }

    // one thing its names' record asks
    fn apply(&self, effect: Effect) {
        let config = &self.config;

        match effect {
            Effect::Subscribe(answering) => {
                let name = &answering.name;
                let subscription = BrokerSubscription {
                    group: answering.server.is_in_group.then(|| name.clone()),
                    ..BrokerSubscription::default()
                };
                let subscribing = config
                    .adapter
                    .subscribe(&config.name_of(name), subscription);

                *locked(&answering.answer) = Answer::Awaited(subscribing);

                let naming = self.clone();

                self.owner.cover(async move {
                    core::future::poll_fn(|context| answering.read(context)).await;

                    let owner = naming.owner.clone();

                    owner.offer(Box::new(move |_state: &mut ParticipantState| {
                        naming.hear(&answering);
                    }));
                });
            }
            Effect::Unsubscribe(name, serial) => {
                let leaving = config.adapter.unsubscribe(&config.name_of(&name));
                let naming = self.clone();

                self.owner.cover(async move {
                    let left = leaving.await;
                    let owner = naming.owner.clone();

                    owner.offer(Box::new(move |_state: &mut ParticipantState| {
                        naming.left((&name, serial), left);
                    }));
                });
            }
            Effect::Tell {
                name,
                is_held,
                is_in_group,
            } => {
                config.name_changed((&name, is_held, is_in_group.then_some(name.as_str())));
            }
            Effect::Report(reason) => config.report(&RouterError::Other(Arc::new(reason))),
            Effect::Refused {
                name,
                reason,
                server,
            } => {
                if server.has_reported(&reason) {
                    return;
                }

                // * its adapter's words, its error their source: a refusal of its broker's, or its own
                // bound passed
                let error = RouterError::Other(Arc::new(BrokerError::caused(
                    format!("the name {name} is not served: {reason}"),
                    Arc::new(reason),
                )));

                config.trace_report(&error, || None);
                server.report((&error, None));
            }
            Effect::Answer(callers, answer) => {
                for caller in callers {
                    caller.send(answer.clone()).ok();
                }
            }
            Effect::Release(callers) => {
                for caller in callers {
                    caller.send(()).ok();
                }
            }
        }
    }

    /// Whether its broker still holds `name` though no server wants it.
    pub(crate) fn is_left(&self, name: &str) -> bool {
        locked(&self.config.records)
            .records
            .get(name)
            .is_some_and(NameRecord::is_left)
    }

    /// As an OPEN to `name` is refused 503 or dropped: a name left held asked to go again, unless a
    /// let-go of it is under way (spec 15.18, 15.21).
    pub(crate) fn release(&self, name: &str) {
        if self.is_left(name) {
            drop(self.leave_one(name, AGAIN));
        }
    }

    /// As its participant stops: a name no server transport holds let go too (spec 15.21).
    pub(crate) fn let_go(&self, name: &str) -> BoxFuture<()> {
        let left = self.leave_one(name, BY_ITS_PARTICIPANT);

        Box::pin(async move {
            left.await.ok();
        })
    }
}

fn callers_of(waiting: Vec<WaitingForName>) -> Vec<Subscribed> {
    waiting.into_iter().map(|wait| wait.caller).collect()
}

// what a name's subscription answers each of its callers
type Subscribed = oneshot::Sender<Result<(), BrokerError>>;

// why a name is let go: whether its failure is reported, and whether its participant's stop, which
// ends its link, asked it
#[derive(Debug, Clone, Copy)]
struct Leaving {
    is_reported: bool,
    is_participant_s: bool,
}

const BY_ITS_PARTICIPANT: Leaving = Leaving {
    is_reported: true,
    is_participant_s: true,
};

// by its server's stop, or at maximumConnections
const BY_ITS_SERVER: Leaving = Leaving {
    is_reported: true,
    is_participant_s: false,
};

// again, by an OPEN refused 503 to a name a failed let-go left held
const AGAIN: Leaving = Leaving {
    is_reported: false,
    is_participant_s: false,
};

// a caller waiting behind a name's operations and the server that asked for it
struct WaitingForName {
    server: Arc<ServerInner>,
    is_start: bool,
    caller: Subscribed,
}

struct Letting<'a> {
    name: &'a str,
    cause: Leaving,
    callers: Vec<oneshot::Sender<()>>,
}

struct Asking<'a> {
    name: &'a str,
    server: &'a Arc<ServerInner>,
    // whether a refusal fails its server's start, or is reported
    is_start: bool,
    callers: Vec<Subscribed>,
}

// a subscription under way: the link it was asked on, the stop current then, and its callers
struct Subscribing {
    serial: u64,
    link: u64,
    record: Arc<StopRecord>,
    is_start: bool,
    callers: Vec<Subscribed>,
    answering: Arc<Answering>,
}

// a subscription's answer: awaited, or read and not judged yet; none before its adapter was asked,
// and once it was judged
enum Answer {
    None,
    Awaited(BoxFuture<Result<(), BrokerError>>),
    Read(Result<(), BrokerError>),
}

// a subscription handed to its adapter, whose answer its own task awaits, and its link's loss reads
struct Answering {
    name: String,
    serial: u64,
    server: Arc<ServerInner>,
    answer: Mutex<Answer>,
    hearing: Mutex<Option<Waker>>,
}

impl Answering {
    fn read(&self, context: &mut Context<'_>) -> Poll<()> {
        let mut answer = locked(&self.answer);

        if let Answer::Awaited(subscribing) = &mut *answer {
            match subscribing.as_mut().poll(context) {
                Poll::Ready(subscribed) => *answer = Answer::Read(subscribed),
                Poll::Pending => {
                    if !context.waker().will_wake(Waker::noop()) {
                        *locked(&self.hearing) = Some(context.waker().clone());
                    }

                    return Poll::Pending;
                }
            }
        }

        drop(answer);

        Poll::Ready(())
    }

    fn wake(&self) {
        let hearing = locked(&self.hearing).take();

        if let Some(hearing) = hearing {
            hearing.wake();
        }
    }

    fn is_refused(&self) -> bool {
        matches!(&*locked(&self.answer), Answer::Read(Err(reason)) if reason.is_denied())
    }

    fn take(&self) -> Option<Result<(), BrokerError>> {
        let answer = core::mem::replace(&mut *locked(&self.answer), Answer::None);

        match answer {
            Answer::Read(subscribed) => Some(subscribed),
            Answer::Awaited(_) | Answer::None => None,
        }
    }
}

// a let-go under way: the link it was asked on, whether its failure is reported, and the callers
// that await it
struct Let {
    serial: u64,
    link: u64,
    is_reported: bool,
    callers: Vec<oneshot::Sender<()>>,
}

// a subscription a let-go met: each one's answer once it came, whether its broker held the name
// and whether it let it go, and whether its participant's stop asked that let-go
#[derive(Default)]
struct Met {
    subscription: Option<bool>,
    let_go: Option<bool>,
    is_participant_s: bool,
}

/// One name's record (spec 15.21): whether its broker holds it, by its adapter's word, from the
/// `names` event that told it held to the one that told it let go, and whether only as a let-go
/// that failed left it; the subscription and the let-go under way, each with the link it was asked
/// on; the subscriptions that wait behind them; and, while a let-go meets a subscription, the
/// answers of both.
#[derive(Default)]
pub(crate) struct NameRecord {
    is_held: bool,
    is_residual: bool,
    subscribing: Option<Subscribing>,
    waiting: Vec<WaitingForName>,
    leaving: Option<Let>,
    // whose subscription its broker was asked for last, and whether in its group
    server: Weak<ServerInner>,
    is_in_group: bool,
    met: Option<Met>,
}

/// The record of each name its participant's server transports serve, by the name, a name being
/// served by one of them alone: read and written in its participant's turn alone.
#[derive(Default)]
pub(crate) struct NameRecords {
    records: HashMap<String, NameRecord>,
    serials: u64,
}

impl NameRecords {
    pub(crate) fn names(&self) -> impl Iterator<Item = &String> {
        self.records.keys()
    }

    // the next operation's serial, which its answer names
    const fn serial(&mut self) -> u64 {
        self.serials = self.serials.wrapping_add(1);
        self.serials
    }

    fn record_of(&mut self, name: &str) -> &mut NameRecord {
        self.records.entry(name.to_owned()).or_default()
    }

    // `name`'s record, what it holds of another link than `link` ended first: its callers
    // answered, nothing of it holding back what is asked on this one (spec 15.21)
    fn fresh(&mut self, (name, link): (&str, u64), effects: &mut Vec<Effect>) -> &mut NameRecord {
        let record = self.record_of(name);
        let is_stale = record
            .subscribing
            .as_ref()
            .is_some_and(|subscribing| subscribing.link != link)
            || record
                .leaving
                .as_ref()
                .is_some_and(|leaving| leaving.link != link);

        if is_stale {
            record.end(effects);
        }

        record
    }
}

impl NameRecord {
    // held though no server transport has it still: a let-go of it failed, or its own was dropped
    fn is_left(&self) -> bool {
        self.is_held && (self.is_residual || self.server.strong_count() == 0)
    }

    fn is_held_otherwise(&self, server: &ServerInner) -> bool {
        self.is_held && self.is_in_group != server.is_in_group
    }

    // * a subscription a let-go met, once both answered: held where its broker confirmed it while
    // that let-go failed, told after that failure's report, unless its participant's stop asked
    // it, which ends its link (spec 15.21)
    fn settle_met(&mut self, name: &str, effects: &mut Vec<Effect>) {
        let Some(met) = self
            .met
            .take_if(|met| met.subscription.is_some() && met.let_go.is_some())
        else {
            return;
        };

        if met.subscription == Some(true) && met.let_go == Some(false) && !met.is_participant_s {
            if !self.is_held {
                self.is_held = true;
                effects.push(Effect::Tell {
                    name: name.to_owned(),
                    is_held: true,
                    is_in_group: self.is_in_group,
                });
            }

            self.is_residual = true;
        }
    }

    // * what it has under way ended, as a heard loss, its participant's stop or a link anew ends
    // it: each caller answered at once, a subscription's as one that did not hold
    fn end(&mut self, effects: &mut Vec<Effect>) {
        if let Some(subscribing) = self.subscribing.take() {
            effects.push(Effect::Answer(subscribing.callers, Ok(())));
        }

        if let Some(leaving) = self.leaving.take() {
            effects.push(Effect::Release(leaving.callers));
        }

        let waiting = core::mem::take(&mut self.waiting);

        if !waiting.is_empty() {
            effects.push(Effect::Answer(callers_of(waiting), Ok(())));
        }

        self.met = None;
    }
}

// what a change of its names works on, in its participant's turn: their record, the link its
// participant is on, and what the change asks once the record's lock is let go
struct Changing<'a> {
    names: &'a mut NameRecords,
    link: u64,
    effects: &'a mut Vec<Effect>,
}

// what a change of its names' record asks once its lock is let go
enum Effect {
    Subscribe(Arc<Answering>),
    Unsubscribe(String, u64),
    Tell {
        name: String,
        is_held: bool,
        is_in_group: bool,
    },
    Report(BrokerError),
    Refused {
        name: String,
        reason: BrokerError,
        server: Arc<ServerInner>,
    },
    Answer(Vec<Subscribed>, Result<(), BrokerError>),
    Release(Vec<oneshot::Sender<()>>),
}

/// Settles once each of `asked` succeeded, or at the first that fails, the others dropped: what they
/// asked goes on. The first in their order, of those that failed by the same poll.
pub(super) async fn first_refused(
    mut asked: Vec<BoxFuture<Result<(), BrokerError>>>,
) -> Result<(), BrokerError> {
    core::future::poll_fn(move |context| {
        let mut refused = None;

        asked.retain_mut(|each| match each.as_mut().poll(context) {
            Poll::Pending => true,
            Poll::Ready(answered) => {
                if let (None, Err(reason)) = (&refused, answered) {
                    refused = Some(reason);
                }

                false
            }
        });

        match refused {
            Some(reason) => Poll::Ready(Err(reason)),
            None if asked.is_empty() => Poll::Ready(Ok(())),
            None => Poll::Pending,
        }
    })
    .await
}

/// In its participant's turn: what is under way of each name ended, its link heard lost, stopped
/// or linked anew, its callers answered; and where `is_unheld`, each name held no more, a link
/// keeping no session (spec 15.21, 15.24).
pub(crate) fn end_names(config: &Config, is_unheld: bool) {
    let mut effects = Vec::new();

    {
        let mut names = locked(&config.records);

        for record in names.records.values_mut() {
            record.end(&mut effects);

            if is_unheld {
                record.is_held = false;
                record.is_residual = false;
            }
        }
    }

    if is_unheld {
        config.unhold_names();
    }

    for effect in effects {
        match effect {
            Effect::Answer(callers, answer) => {
                for caller in callers {
                    caller.send(answer.clone()).ok();
                }
            }
            Effect::Release(callers) => {
                for caller in callers {
                    caller.send(()).ok();
                }
            }
            Effect::Subscribe { .. }
            | Effect::Unsubscribe(..)
            | Effect::Tell { .. }
            | Effect::Report(_)
            | Effect::Refused { .. } => {}
        }
    }
}

// its start under way, from its call to its names' settling, however it ends
struct StartUnderWay {
    server: Arc<ServerInner>,
}

impl Drop for StartUnderWay {
    fn drop(&mut self) {
        locked(&self.server.state).is_starting = false;
        self.server
            .participant
            .post(|state: &mut ParticipantState| state.reset_unclosed());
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
        let (handle, client_address) = {
            let mut state = locked(&self.state);
            let Some(held) = state.held.get_mut(&pair) else {
                return;
            };

            held.last_activity = Some(now);

            let delivered = (held.handle.clone(), held.client_address.clone());

            drop(state);

            delivered
        };
        let Some(handle) = handle else {
            return;
        };
        let message = TransportMessage {
            client_address: Some(client_address),
            ..message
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
    /// another of its participant's server transports has (spec 15.16), a group its adapter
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
                waiting: Vec::new(),
                handles: HashMap::new(),
                is_full: false,
                has_asked: false,
                is_starting: false,
                ending: None,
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
    /// participant's start fails with, or the first name its broker refused, no other's answer
    /// awaited: it ends Closed, each name its broker holds or was asked to hold for it let go. A
    /// stop or a dispose that meets it, told once that settled: `the transport server stopped as it
    /// started`, its participant's own start going on.
    pub fn start(&self) -> BoxFuture<Result<TransportServerAddress, RouterError>> {
        // ! its participant disposed: its application's misuse, its state kept (spec 15.21)
        if self.inner.participant.is_disposed() {
            let disposed = self.inner.participant.config().disposed_refusal();

            return Box::pin(async move { Err(RouterError::Other(Arc::new(disposed))) });
        }

        let server = Arc::clone(&self.inner);

        self.inner.life.start(move || {
            {
                let mut state = locked(&server.state);

                state.has_asked = false;
                state.is_starting = true;
            }

            let under_way = StartUnderWay {
                server: Arc::clone(&server),
            };
            let starting = server.participant.start();
            let id = server.participant.id().to_owned();

            Box::pin(async move {
                let begun = match starting.await {
                    Ok(()) => server.join(true).await,
                    Err(error) => Err(error),
                };

                if begun.is_err() {
                    server.give_up().await;
                }

                drop(under_way);
                begun
                    .map(|()| TransportServerAddress::new(id, 0))
                    .map_err(|error| RouterError::Other(Arc::new(error)))
            })
        })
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

    /// Stops it, as its stop does, then ends it for good: a start after it is its application's
    /// misuse (decision 0003); a later dispose settles with the first. Its participant is its
    /// application's to dispose.
    ///
    /// # Errors
    ///
    /// What its stop fails with.
    fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        let server = Arc::clone(&self.inner);

        let disposed = self.inner.life.dispose(move || server.stopping());
        let back = Arc::clone(&self.inner);
        let (settle, settled) = oneshot::channel();

        self.inner.participant.cover(async move {
            let outcome = disposed.await;

            back.participant.config().give_back(&back);
            settle.send(outcome).ok();
        });

        Box::pin(async move { settled.await.unwrap_or(Ok(())) })
    }

    fn gauges(&self) -> Option<Gauges> {
        let config = self.inner.participant.config();
        let (pairs, handles, waiting) = {
            let state = locked(&self.inner.state);

            (
                state.held.keys().copied().collect::<Vec<Pair>>(),
                state
                    .handles
                    .keys()
                    .cloned()
                    .collect::<Vec<ConnectionHandle>>(),
                state.waiting.len(),
            )
        };
        // * what its participant's pull lists of its names: held by its broker's word
        let names = config.held_of(&self.inner);
        let counted = config.counted_of(&pairs);
        // * an OPEN held before its participant's link is up counts as half-open (debugging 13.8)
        let half_open = counted
            .iter()
            .filter(|counters| !counters.is_open.load(Ordering::SeqCst))
            .count()
            .saturating_add(waiting);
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
