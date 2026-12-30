//! A transport server over WebSocket connections (spec 15.2, 15.12), as the other sides'
//! `createWebSocketTransportServer` and `WebSocketTransportServer` serve them, with no HTTP server
//! beneath: it reads each connection's one head itself, under 16 KiB and 100 fields and within its
//! headers timeout, judges it in the order of spec 15.2, writes its 101 or its refusal, and hands
//! its socket, what it read past the head first, to tungstenite through the connection's frame
//! meter, which holds each message partway to the server's budget and rate (decision 0056).

use core::fmt;
use core::time::Duration;
use std::collections::{BTreeSet, HashMap};
use std::io;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::SystemTime;

use bytes::Bytes;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tungstenite::protocol::Role;

use crate::broker::participant::{BODY_GRACE_PERIOD, MINIMUM_BODY_BYTES_PER_SECOND};
use crate::failures::errors::ProgrammerError;
use crate::failures::failure::{ProcedureAddress, byte_count_of};
use crate::net::linger::close_in_stages;
use crate::net::listening::{
    Acceptance, Bound, Listening, accepting, answer_of, bind, io_error, unmarked, within,
};
use crate::net::security::is_loopback_host;
use crate::router::types::{BoxFuture, ConnectionHandle, Gauges, RouterError, TransportMessage};
use crate::runtime::clock::{SharedClock, SystemClock};
use crate::runtime::duration::{hold, hold_finite};
use crate::runtime::lock::locked;
use crate::runtime::platform::{self, Handle};
use crate::screening::head::{Head, HeadRead, begins_head, read_head};
use crate::screening::hosts_and_origins::{ReadField, assert_hosts, assert_origins, credential_of};
use crate::screening::trusted_proxies::{
    ClientAddressOptions, TrustedProxies, client_address_of, trusted_proxies_of,
};
use crate::screening::websocket_handshake::{
    HandshakeRefusal, HandshakeRequest, HandshakeTaken, busy_handshake, refusal_of_handshake,
    told_of_handshake,
};
use crate::service::identity::procedures_taken_of;
use crate::transport::life::Life;
use crate::transport::server_bounds::{
    HEADERS_TIMEOUT, MAXIMUM_MESSAGE_FRAMES, MESSAGE_BYTES_BUDGET, MINIMUM_SEND_BYTES_PER_SECOND,
    SEND_GRACE_PERIOD, SendPaceOptions, dropped_of, hold_count,
};
use crate::transport::{
    Listeners, ReadyState, Sent, ServerListener, ServerTransport, TransportServerAddress,
    TransportServerClient, TransportServerRefusal, TransportServerStartOptions, tell_server,
};
use crate::websocket::connection::Pacing;
use crate::websocket::connection::{
    CLOSE_TIMEOUT, Commands, Connection, ConnectionBounds, ConnectionHooks, Ended, Failed,
    MAXIMUM_MESSAGE_BYTES,
};
use crate::websocket::frame::{GOING_AWAY, NORMAL_CLOSURE};
use crate::websocket::frame_meter::{FrameMeterOptions, Meter, Metering};
use crate::websocket::heartbeat::{Heartbeat, HeartbeatHooks, Reads, hold_heartbeat};
use crate::websocket::message_budget::{MessageBounds, MessageBudget};
use crate::{
    HEARTBEAT, MAXIMUM_CONNECTIONS, MAXIMUM_CONNECTIONS_PER_ADDRESS, MAXIMUM_UNSENT_BYTES,
};

#[cfg(test)]
mod tests;

/// The type every handle a WebSocket transport server draws begins with (spec 15.1).
pub const TRANSPORT_WEBSOCKET: &str = "WS";

// what a head is read by at once
const READ_BYTES: usize = 4_096;

/// How a WebSocket transport server is built (spec 15.2, 15.12).
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct WebSocketTransportServerOptions {
    /// The clock it stamps each connection's activity and dates each refusal on, which the layers
    /// above it run on too: the platform's when none. Its close timeout and its headers timeout
    /// run on the platform's clock, whatever it is given, since they bound what the platform's
    /// socket does (decision 0011).
    pub clock: Option<SharedClock>,
    /// The tokio runtime it runs on, its time and IO drivers enabled: the current one when none.
    pub runtime: Option<Handle>,
    /// How long a close may last from the moment it begins, whichever end begins it.
    ///
    /// The heartbeat ends there, and what still waits for the peer as it passes is lost with the
    /// connection. [`CLOSE_TIMEOUT`] when none; [`crate::NEVER`] waits without end, arming no timer:
    /// a peer that answers nothing, or one gone behind a proxy, then keeps its
    /// connection's place and a stop waiting.
    pub close_timeout: Option<Duration>,
    /// How long a request's head may take to come whole, past which it is answered 408:
    /// [`HEADERS_TIMEOUT`] when none; never is refused.
    pub headers_timeout: Option<Duration>,
    /// The hosts it takes besides those every server takes, the loopback's and its own (spec
    /// 15.12); `*` takes any. None when none.
    pub hosts: Option<Vec<String>>,
    /// The largest message it reads, past which it fails the connection with 1009 at the head that
    /// takes it past (spec 15.3): [`MAXIMUM_MESSAGE_BYTES`] when none, from 64 to 1,073,741,823.
    pub maximum_message_bytes: Option<u64>,
    /// The frames one message may have, an empty one counting, past which it fails the connection
    /// with 1008 at the head of the frame past them (spec 15.3): [`MAXIMUM_MESSAGE_FRAMES`] when
    /// none; never without end.
    pub maximum_message_frames: Option<u64>,
    /// What its connections' messages partway hold together, every byte their frames bring and
    /// 128 a frame, past which a charge casts off with 1013 the connections whose messages hold the
    /// most, then the one begun first, its own only when it comes first (spec 15.12):
    /// [`MESSAGE_BYTES_BUDGET`] when none.
    pub message_bytes_budget: Option<u64>,
    /// The slowest, in bytes of payload a second, a message may come once its grace passed, past
    /// which its connection fails with 1008 (spec 15.12): [`crate::MINIMUM_BODY_BYTES_PER_SECOND`]
    /// when none.
    pub minimum_body_bytes_per_second: Option<u64>,
    /// How long a message comes, from its first byte, before its rate is held, on its clock:
    /// [`crate::BODY_GRACE_PERIOD`] when none; never is refused.
    pub body_grace_period: Option<Duration>,
    /// The connections it holds at once, past which an upgrade is refused 503 `busy` (spec 15.12):
    /// [`MAXIMUM_CONNECTIONS`] when none.
    pub maximum_connections: Option<u64>,
    /// The connections one client address holds at once: [`MAXIMUM_CONNECTIONS_PER_ADDRESS`]
    /// when none.
    pub maximum_connections_per_address: Option<u64>,
    /// The origins it takes besides its own (spec 15.12). None when none.
    pub origins: Option<Vec<String>>,
    /// Whether its connections stay off the machine's clear, as its application says of what
    /// stands in front of it (spec 13.4): by the address it listens on when none, the loopback
    /// secure and any other not.
    pub secure: Option<bool>,
    /// How long a connection is silent before it is pinged, and a ping waits for its echo, past
    /// which the connection is dropped, its close unclean, no error told (spec 15.3): [`HEARTBEAT`]
    /// when none; [`crate::NEVER`] beats none. On the platform's clock, whatever clock it is given.
    ///
    /// The wait for the echo starts again at each read of a message: a peer that sends nothing while
    /// it takes longer than two heartbeats to read one message is dropped, since the ping waits
    /// behind it.
    pub heartbeat: Option<Duration>,
    /// What may wait for one connection's socket, past which the connection is dropped, its close
    /// unclean, and reported naming the bound (spec 15.12): [`MAXIMUM_UNSENT_BYTES`] when none.
    pub maximum_unsent_bytes: Option<u64>,
    /// The slowest, in bytes a second, a socket may take what waits for it once its grace passed,
    /// past which its connection is dropped and reported (spec 15.12):
    /// [`MINIMUM_SEND_BYTES_PER_SECOND`] when none; 0 holds none.
    pub minimum_send_bytes_per_second: Option<u64>,
    /// The least time an envelope is given to be taken by its socket: [`SEND_GRACE_PERIOD`] when
    /// none; never is refused.
    pub send_grace_period: Option<Duration>,
    /// The procedures each of its connections takes, by their addresses (spec 9.11): a request to
    /// any other is answered as one to no resolver. Every procedure when none; none when empty.
    pub procedures: Option<Vec<ProcedureAddress>>,
    /// The proxies whose `X-Forwarded-For` it believes, each an IP address or a network in CIDR
    /// (spec 15.12): a connection and a refusal name the client's address the walk reaches. None
    /// trusts no proxy, the loopback among them.
    pub trusted_proxies: Option<Vec<String>>,
    /// The proxies on every path to it that `trusted_proxies` does not name, 8 at most: 0 when
    /// none.
    pub unnamed_proxies: Option<u64>,
}

// what it was built with, held
#[derive(Debug)]
struct Settings {
    close_timeout: Duration,
    headers_timeout: Duration,
    hosts: Vec<String>,
    origins: Vec<String>,
    maximum_message_bytes: u64,
    maximum_message_frames: u64,
    maximum_connections: u64,
    maximum_per_address: u64,
    secure: Option<bool>,
    heartbeat: Duration,
    pacing: Pacing,
    // the procedures a connection takes, every one when none
    procedures: Option<BTreeSet<ProcedureAddress>>,
    proxies: TrustedProxies,
}

// a connection it holds
struct Held {
    commands: Commands,
    address: String,
    port: u16,
    arrival: u64,
    last_activity: Option<SystemTime>,
}

#[derive(Default)]
struct ServerState {
    connections: HashMap<ConnectionHandle, Held>,
    listening: Vec<Listening>,
    // the rank of the last connection taken, across its starts: no handle is given twice
    ordinal: u64,
    // the places upgrades took, and those each client address took; an address that holds none is
    // not kept
    placed: u64,
    per_address: HashMap<String, u64>,
    // what it listens on, which says whether it is secure
    listens_on: Option<String>,
}

pub(crate) struct ServerInner {
    me: Weak<Self>,
    runtime: Handle,
    #[cfg(test)]
    loopback_binding: Mutex<Option<crate::net::loopbacks::LoopbackBinding>>,
    // the platform's clock, which its timers that bound the platform's socket run on
    platform: SharedClock,
    // the clock it stamps and dates on: the one given, or the platform's
    clock: SharedClock,
    settings: Settings,
    // what its connections' messages partway hold, and the rate they come at
    budget: Arc<MessageBudget>,
    life: Life,
    state: Mutex<ServerState>,
    listeners: Listeners<dyn ServerListener>,
}

/// A transport server over WebSocket connections.
///
/// It reads each connection's head itself, by its headers timeout on the platform's clock, past
/// which it answers 408, and under 16 KiB and 100 fields, past which it answers 431; a head that
/// does not read is answered 400. It judges a head in the order of spec 15.2: 400 as HTTP answers
/// it to a field holding a control character, a target spec 15.12 refuses, or a `Host` missing,
/// repeated or no host; 403 `host-refused` to a host it does not take; 405 `method-refused` to a
/// method but `GET` or `HEAD`; 426 `upgrade-required` to a request that asks no WebSocket, and
/// `version-refused` to a version but 13; 400 `malformed` to a malformed upgrade; 403
/// `origin-refused` to an `Origin` neither its own nor among `origins`; then 503 `busy` once its
/// stop began, or past its bounds, a place taken as its upgrade is judged and given back as its
/// socket closes. Every refusal closes its socket in stages, and a marked one, dated by its clock,
/// is told on `on_refusal` with the client's address and port.
///
/// An upgrade it takes is answered 101, with no subprotocol and no extension, and its connection
/// drawn under its handle, `type=WS;ip=…;port=…;ordinal=…`, told on `on_connection` before any
/// frame it read with the head. Each message is handed with the connection's address, its port and
/// its upgrade's credential: its `Authorization`, as it came and trimmed, unless it carries an
/// `Origin`, whose page's browser writes its own authentication; a text message is handed alike,
/// marked `is_text`, for its router to report as no envelope (spec 15.2).
///
/// Each connection's frames are read at their heads, before tungstenite reads them (decision
/// 0056): a head whose length takes its message past `maximum_message_bytes` fails its connection
/// with 1009, reported on `on_error` naming `maximumMessageBytes`, without waiting for its payload;
/// the frame past `maximum_message_frames`, with 1008; a head RFC 6455 forbids, with 1002; a text
/// message, or a close's reason, that is no UTF-8, with 1007 (spec 15.3). What a read brings before
/// the frame so judged is handed on; nothing from it on. Each message partway is charged to
/// `message_bytes_budget` as its bytes come, and a charge that would pass it casts off with 1013
/// the connections whose messages hold the most, then the one begun first; a message that
/// comes slower than `minimum_body_bytes_per_second` once `body_grace_period` passed since its
/// first byte fails with 1008, on its clock, its time paused not counted (spec 15.12). Each is
/// reported naming its bound, its close sent, its writing ended, and what comes after dropped
/// unparsed to its peer's end or its close timeout, unclean. A peer that drops without its closing
/// handshake tells its unclean close alone. A close is clean when its peer's carried 1000.
///
/// Each connection is pinged once nothing of it has been read for `heartbeat`, its ping ahead of
/// what it holds unsent, and dropped, unclean and with no error told, once the pong that echoes that
/// ping has not come within `heartbeat` (spec 15.3). What waits for its socket is held to its pace and to
/// `maximum_unsent_bytes` (spec 15.12): a connection behind either is dropped, unclean, and reported
/// on `on_error` naming the bound and its value. A connection its router paused reads no more of
/// its socket, so TCP's window paces its peer, and reads on once resumed; one this side closes reads
/// on to its peer's close, dropping what comes (spec 15.12). A connection, and a refusal, name the
/// client's address behind the proxies `trusted_proxies` names and `unnamed_proxies` counts, the
/// upgrade's `X-Forwarded-For` entry the walk reaches, else its socket's.
///
/// Its stop refuses what comes 503, closes each connection with 1001, and settles once each ended.
#[derive(Clone)]
pub struct WebSocketTransportServer {
    inner: Arc<ServerInner>,
}

impl fmt::Debug for WebSocketTransportServer {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WebSocketTransportServer")
            .field("ready_state", &self.inner.life.ready_state())
            .finish_non_exhaustive()
    }
}

// the values of each line of the field `name`, as they came
fn lines_of<'a>(fields: &[&'a str], name: ReadField) -> Vec<&'a str> {
    fields
        .as_chunks::<2>()
        .0
        .iter()
        .filter(|[field, _]| field.eq_ignore_ascii_case(name.name()))
        .map(|[_, value]| *value)
        .collect()
}

// what a refusal at its address tells of its request, when it is marked (spec 15.1)
fn told_of(
    request: &HandshakeRequest<'_>,
    refusal: &HandshakeRefusal,
) -> Option<TransportServerRefusal> {
    refusal.refusal.map(|reason| {
        let of_request = told_of_handshake(request);
        let mut told = TransportServerRefusal::new(refusal.status, reason);

        told.authority = of_request.authority;
        told.origin = of_request.origin;

        told
    })
}

// a connection's client, as each of its messages is handed with it
struct Peer {
    address: String,
    port: u16,
    credential: Option<String>,
}

enum HeadCame {
    Whole(Head, Vec<u8>),
    Refused(u16),
    TimedOut,
    Gone,
}

// reads on from `socket` into `buffer`, to a head's end, or, before it has begun, to its first byte:
// none then
async fn head_read_of(
    (socket, buffer): (&mut TcpStream, &mut Vec<u8>),
    is_begun: bool,
) -> Option<HeadCame> {
    let mut chunk = [0_u8; READ_BYTES];

    loop {
        match socket.read(&mut chunk).await {
            Ok(0) | Err(_) => return Some(HeadCame::Gone),
            Ok(read) => buffer.extend_from_slice(chunk.get(..read).unwrap_or_default()),
        }

        match read_head(buffer) {
            HeadRead::Partial if !is_begun && begins_head(buffer) => return None,
            HeadRead::Partial => {}
            HeadRead::Refused(status) => return Some(HeadCame::Refused(status)),
            HeadRead::Whole(head) => {
                let rest = buffer.get(head.length..).unwrap_or_default().to_vec();

                return Some(HeadCame::Whole(head, rest));
            }
        }
    }
}

impl ServerInner {
    fn tell<C: Fn(&dyn ServerListener)>(
        &self,
        (call, connection_handle): (C, Option<&ConnectionHandle>),
    ) {
        tell_server(&self.listeners, (call, connection_handle));
    }

    // what it reports of its own, with the connection it came on
    fn report(&self, (error, connection_handle): (&RouterError, Option<&ConnectionHandle>)) {
        for listener in self.listeners.all() {
            // ! a listener of errors that panics would loop: its panic is dropped (spec 15.1)
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                listener.on_error(error, connection_handle);
            }))
            .ok();
        }
    }

    // binds where `options` says, and serves what comes there
    fn listen(
        self: &Arc<Self>,
        options: &TransportServerStartOptions,
    ) -> Result<TransportServerAddress, RouterError> {
        #[cfg(test)]
        let supplied = locked(&self.loopback_binding).take();
        #[cfg(test)]
        let bound = supplied.as_ref().map_or_else(
            || bind(&self.runtime, options),
            |binding| crate::net::listening::bind_with_loopback(&self.runtime, (options, binding)),
        );
        #[cfg(not(test))]
        let bound = bind(&self.runtime, options);
        let Bound { listeners, address } = bound?;
        let listening: Vec<Listening> = listeners
            .into_iter()
            .map(|listener| {
                let server = Weak::clone(&self.me);

                let reporting = Weak::clone(&self.me);

                accepting(
                    &self.runtime,
                    Acceptance {
                        listener,
                        take: move |accepted, serving: &Arc<AtomicBool>| {
                            let Some(inner) = server.upgrade() else {
                                return false;
                            };
                            let runtime = inner.runtime.clone();

                            drop(platform::spawn(
                                &runtime,
                                inner.serve(accepted, Arc::clone(serving)),
                            ));

                            true
                        },
                        platform: Arc::clone(&self.platform),
                        report: Box::new(move |error| {
                            if let Some(inner) = reporting.upgrade() {
                                inner.report((&io_error(error), None));
                            }
                        }),
                    },
                )
            })
            .collect();
        let mut state = locked(&self.state);

        state.listening.extend(listening);
        state.listens_on = Some(address.address.clone());
        drop(state);

        Ok(address)
    }

    // its stop's body: no upgrade served from now, each listener let go, then each connection
    // closed with 1001; settled once each listener and each connection ended
    fn stopping(self: &Arc<Self>) -> BoxFuture<Result<(), RouterError>> {
        let (listening, held): (Vec<Listening>, Vec<Commands>) = {
            let mut state = locked(&self.state);

            (
                core::mem::take(&mut state.listening),
                state
                    .connections
                    .values()
                    .map(|held| held.commands.clone())
                    .collect(),
            )
        };

        for listener in &listening {
            listener.let_go();
        }

        for commands in &held {
            commands.close(GOING_AWAY);
        }

        Box::pin(async move {
            for listener in listening {
                listener.ended().await;
            }

            for commands in held {
                commands.ended().await;
            }

            Ok(())
        })
    }

    // * a place is taken as its upgrade is judged, before its 101, and given back once its socket
    // closes, whatever became of it, so upgrades that cross take no more than are left (spec 15.2,
    // step 8)
    fn place(&self, address: &str) -> bool {
        let mut state = locked(&self.state);
        let of_address = state.per_address.get(address).copied().unwrap_or(0);

        if state.placed >= self.settings.maximum_connections
            || of_address >= self.settings.maximum_per_address
        {
            return false;
        }

        state.placed = state.placed.saturating_add(1);
        state
            .per_address
            .insert(address.to_owned(), of_address.saturating_add(1));

        true
    }

    fn unplace(&self, address: &str) {
        let mut state = locked(&self.state);

        state.placed = state.placed.saturating_sub(1);

        let others = state
            .per_address
            .get(address)
            .copied()
            .unwrap_or(0)
            .saturating_sub(1);

        if others == 0 {
            state.per_address.remove(address);
        } else {
            state.per_address.insert(address.to_owned(), others);
        }
    }

    // reads a head from `socket` on the platform's clock: its first byte within the headers timeout
    // of the open, then its end within the whole of it again (spec 15.12)
    async fn head_of(&self, socket: &mut TcpStream) -> HeadCame {
        let mut buffer = Vec::new();
        let mut is_begun = false;

        loop {
            let reading = head_read_of((&mut *socket, &mut buffer), is_begun);

            match within(&self.platform, (self.settings.headers_timeout, reading)).await {
                Some(Some(came)) => return came,
                Some(None) => is_begun = true,
                None => return HeadCame::TimedOut,
            }
        }
    }

    // serves one socket accepted: its head read and judged, then refused, or upgraded and run
    async fn serve(
        self: Arc<Self>,
        (mut socket, peer): (TcpStream, SocketAddr),
        serving: Arc<AtomicBool>,
    ) {
        socket.set_nodelay(true).ok();

        let (head, read) = match self.head_of(&mut socket).await {
            HeadCame::Whole(head, read) => (head, read),
            HeadCame::Refused(status) => return self.answer(socket, unmarked(status)).await,
            HeadCame::TimedOut => return self.answer(socket, unmarked(408)).await,
            HeadCame::Gone => return,
        };
        let fields = head.fields();
        let forwarded = lines_of(&fields, ReadField::XForwardedFor).join(", ");
        // the client's address: the socket's, or, behind the proxies it names and counts, the
        // `X-Forwarded-For` entry of its upgrade the walk reaches (spec 15.12)
        let address = client_address_of(
            &peer.ip().to_string(),
            &ClientAddressOptions {
                forwarded: (!forwarded.is_empty()).then_some(forwarded.as_str()),
                trusted_proxies: Some(&self.settings.proxies),
            },
        );
        let port = peer.port();
        let request = HandshakeRequest {
            http_version: head.http_version,
            method: Some(&head.method),
            raw_fields: &fields,
            target: Some(&head.target),
        };
        let judged = refusal_of_handshake(
            &request,
            &HandshakeTaken::new(&self.settings.hosts, &self.settings.origins),
        );
        // its bounds judged after its origin, and once its stop began, busy
        let refusal = judged.or_else(|| {
            (!serving.load(Ordering::SeqCst)
                || self.life.ready_state() != ReadyState::Open
                || !self.place(&address))
            .then(busy_handshake)
        });

        if let Some(refusal) = refusal {
            let mut told = told_of(&request, &refusal);

            if let Some(told) = told.as_mut() {
                told.address = Some(address);
                told.port = Some(port);
            }

            return self.refuse(socket, (refusal, told)).await;
        }

        let upgraded = self.upgrade(&mut socket, &fields).await;

        if upgraded.is_err() {
            self.unplace(&address);

            return;
        }

        // ! an upgrade that carries an `Origin` carries no credential: a page's browser writes its
        // own authentication on it (Fetch, credentials mode `include`)
        let credential = lines_of(&fields, ReadField::Origin)
            .is_empty()
            .then(|| credential_of(&lines_of(&fields, ReadField::Authorization)).map(str::to_owned))
            .flatten();

        self.run(
            (socket, read),
            Peer {
                address,
                port,
                credential,
            },
        )
        .await;
    }

    // writes a refusal, then tells it, when it is marked, the transport's own (spec 15.1); its
    // socket closed in stages
    async fn refuse(
        &self,
        socket: TcpStream,
        (refusal, told): (HandshakeRefusal, Option<TransportServerRefusal>),
    ) {
        let HandshakeRefusal {
            fields,
            refusal: reason,
            status,
        } = refusal;
        let date = reason.map(|_| httpdate::fmt_http_date(self.clock.wall()));

        self.answer(socket, answer_of(status, (date, &fields)))
            .await;

        if let Some(told) = told {
            self.tell((
                |listener: &dyn ServerListener| listener.on_refusal(&told),
                None,
            ));
        }
    }

    // writes `answer` whole, then closes the socket in stages
    async fn answer(&self, mut socket: TcpStream, answer: String) {
        if socket.write_all(answer.as_bytes()).await.is_ok() {
            // ! closed in stages on the platform's clock, never awaited by a stop
            let platform = Arc::clone(&self.platform);

            platform::spawn(&self.runtime, async move {
                close_in_stages(socket, &platform).await;
            });
        }
    }

    // the 101 of an upgrade taken (RFC 6455 §4.2.2): no subprotocol, no extension
    async fn upgrade(&self, socket: &mut TcpStream, fields: &[&str]) -> io::Result<()> {
        let key = lines_of(fields, ReadField::SecWebsocketKey)
            .first()
            .map_or_default(|key| key.trim_matches([' ', '\t']).to_owned());
        let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());
        let answer = format!(
            "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: {accept}\r\n\r\n"
        );

        socket.write_all(answer.as_bytes()).await
    }

    /// Hands an accepted socket to registration after the stop's snapshot.
    #[cfg(test)]
    pub(crate) async fn take_socket_after_stop(self: Arc<Self>, socket: TcpStream) {
        let peer = socket.peer_addr().expect("the accepted socket's peer");

        self.run(
            (socket, Vec::new()),
            Peer {
                address: peer.ip().to_string(),
                port: peer.port(),
                credential: None,
            },
        )
        .await;
    }

    // runs a connection upgraded: drawn and told, then each message handed on, then its end told
    async fn run(self: Arc<Self>, (socket, read): (TcpStream, Vec<u8>), peer: Peer) {
        let Peer { address, port, .. } = &peer;
        let (address, port) = (address.clone(), *port);
        let bounds = ConnectionBounds {
            maximum_message_bytes: self.settings.maximum_message_bytes,
            close_timeout: self.settings.close_timeout,
            pacing: Some(self.settings.pacing),
            platform: Arc::clone(&self.platform),
        };
        // what is read of it, each read of its socket, what its heartbeat counts its silence from
        let reads = Reads::new(Arc::clone(&self.platform));
        let mut frames = FrameMeterOptions::new(true);

        frames.maximum_message_bytes = Some(self.settings.maximum_message_bytes);
        frames.maximum_message_frames = Some(self.settings.maximum_message_frames);

        // * its frames metered from what came with its upgrade on, each message partway held to
        // the server's budget and rate
        let meter = Meter::new(
            socket,
            Metering {
                read,
                reads: Arc::clone(&reads),
                frames,
                holding: Some(self.budget.holding()),
                is_upgrading: false,
            },
        );
        let (connection, commands) = Connection::open(meter, (Role::Server, bounds)).await;
        // * drawn as it is taken, never from the peer's address alone, which another socket may
        // share (spec 15.1, decision 0025)
        let handle: ConnectionHandle = {
            let mut state = locked(&self.state);

            state.ordinal = state.ordinal.saturating_add(1);

            let arrival = state.ordinal;
            let handle: ConnectionHandle = Arc::from(format!(
                "type={TRANSPORT_WEBSOCKET};ip={address};port={port};ordinal={arrival}"
            ));

            state.connections.insert(
                Arc::clone(&handle),
                Held {
                    commands: commands.clone(),
                    address: address.clone(),
                    port,
                    arrival,
                    last_activity: None,
                },
            );

            handle
        };

        // ! a stop that began as it registered closes it with its own, going away: its snapshot of
        // the connections was taken already
        if self.life.ready_state() != ReadyState::Open {
            commands.close(GOING_AWAY);
        }

        // last before it reads: a listener meets a connection already registered, and before any
        // frame that arrived with the upgrade
        self.tell((
            |listener: &dyn ServerListener| listener.on_connection(&handle),
            Some(&handle),
        ));

        // a connection that is closing has its close handshake, bounded by its close timeout, to
        // end it
        let pinging = commands.clone();
        let dropping = commands.clone();
        let opened = commands.clone();
        let heartbeat = Heartbeat::new(
            HeartbeatHooks {
                is_open: Box::new(move || opened.is_open()),
                ping: Box::new(move |data| pinging.ping(data)),
                drop: Box::new(move || dropping.drop_now()),
            },
            (self.settings.heartbeat, &reads),
        );
        let answering = heartbeat.clone();
        let delivering = Arc::clone(&self);
        let delivered = Arc::clone(&handle);
        let hooks = ConnectionHooks {
            deliver: Box::new(move |data: Bytes, is_text: bool| {
                delivering.deliver((&delivered, &peer), (data, is_text));
            }),
            answered: Box::new(move |data: Bytes| answering.answer(&data)),
        };
        let ended = connection.run(hooks).await;

        heartbeat.stop();

        self.ended(&handle, &ended);
    }

    // a message whole, its activity stamped as it is read, then handed on with its connection's
    // address and port and its upgrade's credential; a text one marked so, for its router to judge
    // (spec 15.2)
    fn deliver(&self, (handle, peer): (&ConnectionHandle, &Peer), (data, is_text): (Bytes, bool)) {
        let now = self.clock.wall();

        if let Some(held) = locked(&self.state).connections.get_mut(handle) {
            held.last_activity = Some(now);
        }

        let message = TransportMessage {
            data,
            credential: peer.credential.clone(),
            address: Some(peer.address.clone()),
            caller_address: peer.address.parse().ok().map(crate::CallerAddress::Ip),
            port: Some(peer.port),
            is_credential: false,
            may_overtake: false,
            is_text,
        };

        self.tell((
            |listener: &dyn ServerListener| listener.on_message(message.clone(), handle),
            Some(handle),
        ));
    }

    // * its end: its one error, then its close, unclean once it failed (spec 15.1)
    fn ended(&self, handle: &ConnectionHandle, ended: &Ended) {
        let held = locked(&self.state).connections.remove(handle);
        let Some(held) = held else {
            return;
        };

        self.unplace(&held.address);

        if let Some(failure) = &ended.failure {
            let error = match failure {
                Failed::TooBig(maximum) => RouterError::Other(Arc::new(io::Error::other(format!(
                    "{handle} is closed with 1009: a message past its maximumMessageBytes, {}",
                    byte_count_of(*maximum)
                )))),
                Failed::Protocol(why) => RouterError::Other(Arc::new(io::Error::other(format!(
                    "{handle} is closed with 1002: {why}"
                )))),
                Failed::InvalidPayload(why) => RouterError::Other(Arc::new(io::Error::other(
                    format!("{handle} is closed with 1007: {why}"),
                ))),
                Failed::Dropped(why) => dropped_of(handle, why),
                Failed::TooManyFrames(maximum) => {
                    RouterError::Other(Arc::new(io::Error::other(format!(
                        "{handle} is closed with 1008: a message past its maximumMessageFrames, {maximum} frames"
                    ))))
                }
                Failed::Slow(why) => RouterError::Other(Arc::new(io::Error::other(format!(
                    "{handle} is closed with 1008: {why}"
                )))),
                Failed::CastOff(budget) => RouterError::Other(Arc::new(io::Error::other(format!(
                    "{handle} is closed with 1013: the messages partway would pass messageBytesBudget, {}",
                    byte_count_of(*budget)
                )))),
            };

            self.report((&error, Some(handle)));
        }

        let is_clean = ended.is_clean();

        self.tell((
            |listener: &dyn ServerListener| listener.on_close(is_clean, handle),
            Some(handle),
        ));
    }
}

// * its messages partway held to its budget and its rate as `options` says, on its clock, the one a
// conformance case steps
fn budget_of(
    clock: &SharedClock,
    options: &WebSocketTransportServerOptions,
) -> Result<Arc<MessageBudget>, ProgrammerError> {
    let message_bytes_budget = hold_count(
        "messageBytesBudget",
        options.message_bytes_budget.unwrap_or(MESSAGE_BYTES_BUDGET),
    )?;
    let minimum_body_bytes_per_second = hold_count(
        "minimumBodyBytesPerSecond",
        options
            .minimum_body_bytes_per_second
            .unwrap_or(MINIMUM_BODY_BYTES_PER_SECOND),
    )?;
    let body_grace_period = hold_finite(
        "bodyGracePeriod",
        options.body_grace_period.unwrap_or(BODY_GRACE_PERIOD),
    )?;

    Ok(MessageBudget::new(MessageBounds {
        message_bytes_budget,
        minimum_body_bytes_per_second,
        body_grace_period,
        clock: Arc::clone(clock),
    }))
}

impl WebSocketTransportServer {
    /// A WebSocket transport server, which listens once started.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] outside a tokio runtime, given none, or on one without its time or its
    /// IO driver; for a close timeout, a headers timeout or a body's grace spec 1.4 does not hold,
    /// never among them for the headers timeout and the grace; a bound of 0; a hosts entry with a
    /// port; an origins entry that is `*` or `null`.
    pub fn new(options: &WebSocketTransportServerOptions) -> Result<Self, ProgrammerError> {
        let runtime =
            platform::socket_runtime_of(options.runtime.as_ref(), "a WebSocket transport server")?;
        #[expect(
            clippy::disallowed_methods,
            reason = "where a stack starts: its platform's clock"
        )]
        let platform: SharedClock = Arc::new(SystemClock::on(runtime.clone()));

        Self::on_platform((runtime, platform), options)
    }

    // a server on `runtime`, its timers that bound the platform's socket on `platform`: the
    // platform's clock, but in a test
    fn on_platform(
        (runtime, platform): (Handle, SharedClock),
        options: &WebSocketTransportServerOptions,
    ) -> Result<Self, ProgrammerError> {
        let close_timeout = hold(
            "a close timeout",
            options.close_timeout.unwrap_or(CLOSE_TIMEOUT),
        )?;
        let headers_timeout = hold_finite(
            "headersTimeout",
            options.headers_timeout.unwrap_or(HEADERS_TIMEOUT),
        )?;
        let maximum_message_bytes = super::message_bytes_of(
            options
                .maximum_message_bytes
                .unwrap_or(MAXIMUM_MESSAGE_BYTES),
            64,
        )?;
        let maximum_message_frames = hold_count(
            "maximumMessageFrames",
            options
                .maximum_message_frames
                .unwrap_or(MAXIMUM_MESSAGE_FRAMES),
        )?;
        let maximum_connections = hold_count(
            "maximumConnections",
            options.maximum_connections.unwrap_or(MAXIMUM_CONNECTIONS),
        )?;
        let maximum_per_address = hold_count(
            "maximumConnectionsPerAddress",
            options
                .maximum_connections_per_address
                .unwrap_or(MAXIMUM_CONNECTIONS_PER_ADDRESS),
        )?;
        let hosts = options.hosts.clone().unwrap_or_default();
        let origins = options.origins.clone().unwrap_or_default();
        let heartbeat = hold_heartbeat(options.heartbeat.unwrap_or(HEARTBEAT))?;
        let maximum_unsent_bytes = hold_count(
            "maximumUnsentBytes",
            options.maximum_unsent_bytes.unwrap_or(MAXIMUM_UNSENT_BYTES),
        )?;
        let send_grace_period = hold_finite(
            "sendGracePeriod",
            options.send_grace_period.unwrap_or(SEND_GRACE_PERIOD),
        )?;
        let procedures = options
            .procedures
            .as_deref()
            .map(|procedures| procedures_taken_of(procedures, "a WebSocket transport server"))
            .transpose()?;
        let proxies = trusted_proxies_of(
            options.trusted_proxies.as_deref().unwrap_or_default(),
            options.unnamed_proxies,
        )?;

        assert_hosts(&hosts)?;
        assert_origins(&origins)?;

        let clock = options
            .clock
            .clone()
            .unwrap_or_else(|| Arc::clone(&platform));
        let covering = runtime.clone();
        let budget = budget_of(&clock, options)?;
        let inner = Arc::new_cyclic(|me| ServerInner {
            me: Weak::clone(me),
            runtime,
            #[cfg(test)]
            loopback_binding: Mutex::default(),
            platform,
            clock,
            settings: Settings {
                close_timeout,
                headers_timeout,
                hosts,
                origins,
                maximum_message_bytes,
                maximum_message_frames,
                maximum_connections,
                maximum_per_address,
                secure: options.secure,
                heartbeat,
                pacing: Pacing {
                    maximum_unsent_bytes,
                    pace: SendPaceOptions {
                        minimum_send_bytes_per_second: options
                            .minimum_send_bytes_per_second
                            .unwrap_or(MINIMUM_SEND_BYTES_PER_SECOND),
                        send_grace_period,
                    },
                },
                procedures,
                proxies,
            },
            budget,
            life: Life::new(Box::new(move |future| {
                drop(platform::spawn(&covering, future));
            })),
            state: Mutex::new(ServerState::default()),
            listeners: Listeners::default(),
        });

        Ok(Self { inner })
    }

    /// Where it stands.
    #[must_use]
    pub fn ready_state(&self) -> ReadyState {
        self.inner.life.ready_state()
    }

    /// Starts it where `options` says, and gives where it listens: the address it bound, and its
    /// port, the one the system drew among them.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] once it is disposed, its state kept, before anything else (decision
    /// 0003); then unless Uninitialized or Closed, a second start even while the first is under
    /// way; an address that is no bare IP address nor `localhost`; a start its signal gave up; what
    /// the platform refuses the bind with, a port another socket holds among it; a stop or a
    /// dispose that meets it, told once that settled, `the transport server stopped as it started`.
    /// Each but the first two ends Closed, ready to start again unless disposed.
    pub fn start(
        &self,
        options: &TransportServerStartOptions,
    ) -> BoxFuture<Result<TransportServerAddress, RouterError>> {
        let server = Arc::clone(&self.inner);
        let options = options.clone();

        self.inner
            .life
            .start(move || Box::pin(async move { server.listen(&options) }))
    }

    /// The connections it holds, in the order they came: each its handle, its client's address and
    /// port, and when it last delivered an envelope, by its clock.
    #[must_use]
    pub fn clients(&self) -> Vec<TransportServerClient> {
        let mut held: Vec<_> = locked(&self.inner.state)
            .connections
            .iter()
            .map(|(handle, held)| {
                (
                    held.arrival,
                    TransportServerClient {
                        connection_handle: Arc::clone(handle),
                        address: held.address.clone(),
                        port: Some(held.port),
                        last_activity: held.last_activity,
                        transport_type: TRANSPORT_WEBSOCKET,
                    },
                )
            })
            .collect();

        held.sort_by_key(|(arrival, _)| *arrival);
        held.into_iter().map(|(_, client)| client).collect()
    }

    // what it holds of `handle`'s connection, its commands
    fn commands_of(&self, connection_handle: &ConnectionHandle) -> Option<Commands> {
        locked(&self.inner.state)
            .connections
            .get(connection_handle)
            .map(|held| held.commands.clone())
    }
}

impl ServerTransport for WebSocketTransportServer {
    // a credential given here is not carried: nothing is toward a client, and the router fails a
    // command that presents one before it goes (decision 0032)
    fn send(
        &self,
        message: TransportMessage,
        connection_handle: &ConnectionHandle,
    ) -> Result<Sent, RouterError> {
        // refused before it goes, the connection kept: a text message is no envelope (spec 15.1)
        if message.is_text {
            return Err(RouterError::Other(Arc::new(ProgrammerError::new(
                crate::websocket::TEXT_REFUSED,
            ))));
        }

        if let Some(commands) = self.commands_of(connection_handle) {
            commands.send(message.data);
        }

        Ok(Sent::Done)
    }

    // closed with 1000; settles once it ended, false when it held none by that handle
    fn close(&self, connection_handle: &ConnectionHandle) -> BoxFuture<bool> {
        let Some(commands) = self.commands_of(connection_handle) else {
            return Box::pin(async { false });
        };

        commands.close(NORMAL_CLOSURE);

        Box::pin(async move {
            commands.ended().await;

            true
        })
    }

    fn listen(&self, listener: Arc<dyn ServerListener>) {
        self.inner.listeners.add(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn ServerListener>) {
        self.inner.listeners.remove(listener);
    }

    // ! no lock held but its state's, never held as it tells a listener: what the socket holds
    // stays there, so TCP's window paces its peer
    fn pause(&self, connection_handle: &ConnectionHandle) {
        if let Some(commands) = self.commands_of(connection_handle) {
            commands.pause();
        }
    }

    fn resume(&self, connection_handle: &ConnectionHandle) {
        if let Some(commands) = self.commands_of(connection_handle) {
            commands.resume();
        }
    }

    fn clock(&self) -> SharedClock {
        Arc::clone(&self.inner.clock)
    }

    // as its application says of what stands in front of it, else by what it listens on
    fn is_secure(&self, connection_handle: &ConnectionHandle) -> bool {
        let state = locked(&self.inner.state);

        state.connections.contains_key(connection_handle)
            && self
                .inner
                .settings
                .secure
                .unwrap_or_else(|| state.listens_on.as_deref().is_some_and(is_loopback_host))
    }

    fn stop(&self) -> BoxFuture<Result<(), RouterError>> {
        let server = Arc::clone(&self.inner);

        self.inner.life.stop(move || server.stopping())
    }

    /// Stops it, as its stop does, then ends it for good: a start after it is its application's
    /// misuse (decision 0003); a later dispose settles with the first.
    ///
    /// # Errors
    ///
    /// What its stop fails with.
    fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        let server = Arc::clone(&self.inner);

        self.inner.life.dispose(move || server.stopping())
    }

    // what waits for each socket, all together and the most one holds, the places upgrades hold,
    // the busiest address's among them, and what messages partway hold, each under its ceiling
    fn gauges(&self) -> Option<Gauges> {
        let (unsent, handles, largest_address): (Vec<u64>, Vec<ConnectionHandle>, u64) = {
            let state = locked(&self.inner.state);

            (
                state
                    .connections
                    .values()
                    .map(|held| held.commands.unsent_bytes())
                    .collect(),
                state.connections.keys().cloned().collect(),
                state.per_address.values().copied().max().unwrap_or(0),
            )
        };
        let mut gauges = Gauges::default();

        gauges.counts.insert(
            "connections",
            u64::try_from(handles.len()).unwrap_or(u64::MAX),
        );
        gauges
            .counts
            .insert("largestAddressConnections", largest_address);
        gauges.counts.insert(
            "largestUnsentBytes",
            unsent.iter().copied().max().unwrap_or(0),
        );
        gauges.counts.insert(
            "unsentBytes",
            unsent.iter().copied().fold(0, u64::saturating_add),
        );
        gauges
            .counts
            .insert("messageBytes", self.inner.budget.held());
        gauges
            .ceilings
            .insert("connections", self.inner.settings.maximum_connections);
        gauges.ceilings.insert(
            "largestAddressConnections",
            self.inner.settings.maximum_per_address,
        );
        gauges.ceilings.insert(
            "largestUnsentBytes",
            self.inner.settings.pacing.maximum_unsent_bytes,
        );
        gauges
            .ceilings
            .insert("messageBytes", self.inner.budget.budget());
        gauges.connection_handles.extend(handles);

        Some(gauges)
    }

    fn names_procedures(&self) -> bool {
        self.inner.settings.procedures.is_some()
    }

    // false for a handle it does not hold
    fn takes_procedure(
        &self,
        connection_handle: &ConnectionHandle,
        address: ProcedureAddress,
    ) -> bool {
        locked(&self.inner.state)
            .connections
            .contains_key(connection_handle)
            && self
                .inner
                .settings
                .procedures
                .as_ref()
                .is_none_or(|procedures| procedures.contains(&address))
    }

    fn transport_type(&self) -> Option<&str> {
        Some(TRANSPORT_WEBSOCKET)
    }
}
