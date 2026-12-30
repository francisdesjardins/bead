//! The MQTT 5 adapter (spec 15.25 to 15.31; decisions 0041, 0050), Bead's own client, as the other
//! sides' `createMqttBrokerAdapter` and `MqttBrokerAdapter` hold it over MQTT.js and `MQTTnet`.
//!
//! Each start a new link, one network connection that keeps no session — Clean Start 1, no Session
//! Expiry Interval — its Client Identifier its id, authenticated by its Password under its id or by
//! its TLS client certificate, a Receive Maximum of 65,535, a Topic Alias Maximum of 0, its Maximum
//! Packet Size and its Keep Alive; its will the participant's GONE, `QoS` 1, RETAIN 0, a Will Delay
//! Interval of 0. Nothing reconnects, subscribes again or holds a publication while it is down.
//! Each subscription is of `QoS` 1, No Local 0, Retain As Published 0 and Retain Handling 2, a
//! group's its shared subscription, held once its SUBACK grants `QoS` 1, refused on `QoS` 0 or 2
//! granted, its filter kept, and on 0x80 or more; one let go once its UNSUBACK came of 0x00 or
//! 0x11, a code of 0x80 or more refusing it and none within its connect timeout failing it, its
//! link and its filter kept. Each publication is of `QoS` 1, or 0 at most once,
//! taken once its PUBLISH is written, RETAIN 0, a life in whole seconds where asked and no other
//! property, counted to its byte and refused past its CONNACK's Maximum Packet Size, held to its
//! CONNACK's Receive Maximum, later ones waiting in their order, no other packet delayed for them;
//! its PUBACK of 0x00, or of none, takes it, of 0x10 says no subscriber, of 0x80 or more refuses
//! it. A PUBACK's, a SUBACK's or an UNSUBACK's code of 0x80 or more refuses its request whether or
//! not its packet's table names it; one under 0x80 its table does not name, or a SUBACK or an
//! UNSUBACK whose count of codes is not one, is a packet its client cannot read, awaited or not, in
//! every phase (spec 15.29). Its Keep Alive, the shorter of its own and its CONNACK's Server Keep
//! Alive, a PINGREQ unanswered for half of it losing its link, counts from the last packet written.
//! Each message is handed on before its PUBACK, which goes once it and each that came before it are
//! settled (`MQTT-4.6.0-2`), or, once it is settled, at its stop's bound. One of `QoS` 2 is
//! acknowledged and handed on to nobody, its link kept. A
//! packet of a first byte its client does not read, one past its own Maximum Packet Size, read at
//! its Remaining Length, or one its client cannot read, and over a WebSocket a text message, closes its network connection, no DISCONNECT, its link lost, its start
//! failed before its CONNACK, its stop ended where it stopped, its down told where it awaits a
//! SUBACK or a PUBACK, its will going, while its DISCONNECT is unwritten; read once that is written,
//! the packet is dropped and ends nothing. A
//! DISCONNECT ends its link as it is read, by its Reason Code alone, its connection open or not:
//! one of 0x8E tells its link taken over; any other end, lost.
//!
//! A CONNACK of 0x00 that says Session Present 1 fails its start at once, and a DISCONNECT of 0x82
//! goes before its connection closes, its broker's end awaited for 5 seconds at most (spec 15.26).
//!
//! Its stop takes no publication, sends what waits on the quota and awaits each PUBACK, fails what
//! has not gone by then, sends an UNSUBSCRIBE for each filter its link asked or holds, one filter a
//! packet, all at once, and awaits their UNSUBACKs, then the settle of each message it handed on,
//! all within one connect timeout of its call. It then sends a DISCONNECT of 0x00 within a connect
//! timeout of its own, so that no will goes; nothing read once it is asked is handed on or
//! acknowledged. Over TCP it then ends its writing, under TLS its `close_notify` first, and reads on
//! to its broker's end, for 5 seconds from the DISCONNECT's write at most. Its stop settles within
//! two connect timeouts of its call, or as its link is lost before that write. Its leg is secure
//! under TLS or to the loopback.
//!
//! Over a WebSocket, once its 101 was read, each connection sends one close (spec 15.26): its
//! broker's echoed where its broker closed first (RFC 6455 §5.5.1), 1000 on every other end but a
//! failed read or write, or a broker's end with no close, which send none unless its stop asked its
//! DISCONNECT first. The frame it is writing goes whole, then its close; what it had not begun to
//! write never goes. Its broker's close loses its link as it is read. Once its link is lost or its
//! stop's DISCONNECT is written, it reads on, handing nothing on, to its broker's close and end, its
//! writing ended once both closes passed (§7.1.1), for 5 seconds at most; only its stop waits for
//! that.
//!
//! Its state is one owner's (decision 0044): each operation posts its job as it is made, and its
//! future only waits; its network connection's reads and its end come back to that owner as jobs
//! of their own, each gated by the incarnation it came on.

use core::error::Error;
use core::fmt;
use core::future::{Future, ready};
use core::pin::pin;
use core::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use core::time::Duration;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io;
use std::sync::Arc;

use bytes::{Buf, Bytes, BytesMut};
use futures_util::future::{Either, select};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use crate::broker::adapter::{
    BrokerAdapter, BrokerCapabilities, BrokerDelivery, BrokerDown, BrokerError, BrokerListener,
    BrokerMessage, BrokerMessageOptions, BrokerPublication, BrokerPublished, BrokerStart,
    BrokerSubscription, Settle, publication_not_of_tokens, subscription_not_of_tokens,
};
use crate::broker::parcel::{is_of_tokens, is_token};
use crate::failures::errors::ProgrammerError;
use crate::failures::failure::byte_count_of;
use crate::mqtt::link::{Address, Incoming, OpenOptions, Opened, Reader, Writer, address_of, open};
use crate::mqtt::packets::{
    Connect, FIRST_FAILURE, GRANTED_QOS_1, LARGEST_PACKET_SIZE, MAXIMUM_PACKET_SIZE,
    MqttAcknowledgement, MqttConnack, MqttPacket, MqttPublish, MqttPublishShapeOptions,
    MqttReading, NO_MATCHING_SUBSCRIBERS, NO_SUBSCRIPTION_EXISTED, NOT_AUTHORIZED,
    SESSION_TAKEN_OVER, SHARED_SUBSCRIPTIONS_NOT_SUPPORTED, SUCCESS, Will, code_of,
    group_filter_of, largest_payload, named_reason_of, opens_with_another, publish_bytes,
    read_packet, topic_of, write_connect, write_disconnect, write_pingreq, write_protocol_error,
    write_puback, write_pubcomp, write_publish, write_pubrec, write_subscribe, write_unsubscribe,
};
use crate::mqtt::quota::{Queued, SendQuota};
use crate::mqtt::websocket::{echo_of, normal_closure};
use crate::net::credential::{CredentialProvider, CredentialProviderError};
use crate::net::racing::{RacingOptions, Resolve};
use crate::net::security::{holds_user_information, is_broker_url_well_formed, printable_of};
use crate::net::tls::{ClientTls, TlsOptions, read_tls};
use crate::router::types::BoxFuture;
use crate::runtime::clock::{Schedule, SharedClock, SystemClock, Timer};
use crate::runtime::duration::{HoldWithinOptions, hold_finite, hold_within};
use crate::runtime::owner::{Owned, Owner, WeakOwner};
use crate::runtime::platform::{self, Handle};
use crate::transport::{Listeners, caught, caught_future};

/// How long an MQTT 5 adapter waits, by default: 30 seconds (spec 15.30).
///
/// Its start waits that long for its password, where it asks its provider, and its CONNACK, and its
/// stop for what it was handed, its UNSUBACKs and the settle of what it handed on, then for its
/// DISCONNECT and its close, its closing handshake over a WebSocket and its broker's end over TCP.
/// The TypeScript side exports it as its module's `CONNECT_TIMEOUT`; the root's
/// [`crate::CONNECT_TIMEOUT`] is the transport client's.
pub const MQTT_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// Its Keep Alive, by default: 30 seconds, its will inside two heartbeats where its CONNACK names no
/// Server Keep Alive (spec 15.26, 15.30).
pub const KEEP_ALIVE: Duration = Duration::from_secs(30);

/// The type an MQTT 5 adapter's handles begin with.
pub const TRANSPORT_MQTT: &str = "MQTT";

// the longest Keep Alive a CONNECT carries, a Two Byte Integer of seconds (MQTT 5.0 §3.1.2.10)
const LONGEST_KEEP_ALIVE: Duration = Duration::from_secs(65_535);

// a quota a CONNACK that names none gives (MQTT 5.0 §3.2.2.3.3)
const RECEIVE_MAXIMUM: u16 = 65_535;

// how long an end awaits its broker's at most: a stop's from the moment its DISCONNECT is written,
// a WebSocket's closing handshake from its link's loss, no option changing it (spec 15.26; RFC 6455
// §7.1.1)
const MQTT_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

// ! no refusal names the password it refuses: a word never carries the secret
const NOT_A_PASSWORD: &str = "a password is a non-empty string holding no NUL";

// ! no word of the URL it refuses: its user information may carry a secret
const HOLDS_USER_INFORMATION: &str =
    "a broker's URL holds no user information: its id is its user, and its password its own";
const BROKER_URL_REFUSAL: &str =
    "an MQTT 5 broker is reached by a URL of mqtt, mqtts, ws or wss naming its host";

const IN_THE_CLEAR: &str = "a password crosses off the machine under TLS or over a leg secured elsewhere: link over mqtts or wss, or to a host on the loopback, or say its leg is secured elsewhere";

/// How an MQTT 5 adapter links: its broker, its id, how it authenticates, its bounds and its
/// timeouts.
#[derive(Clone)]
#[non_exhaustive]
pub struct MqttBrokerAdapterOptions {
    /// Its broker: `mqtt://`, `mqtts://`, or a WebSocket, `ws://` or `wss://`, of subprotocol
    /// `mqtt`, its path and its query sent as spec 15.26 writes them, an escape as given.
    pub url: String,
    /// Its participant's id: its Client Identifier, and the User Name it authenticates by.
    pub id: String,
    /// Its Password, under its id as User Name, as given: UTF-8 text, never empty and holding no
    /// NUL (spec 15.26). Refused as it is built when it is not, beside a `password_provider`, and
    /// beside a client certificate; and over `mqtt` or `ws` to a host off the loopback, unless
    /// `secured_elsewhere` says its leg is secured elsewhere. With neither, its CONNECT carries its
    /// User Name alone.
    pub password: Option<String>,
    /// What hands its Password at each link's start, before its network connection opens, given a
    /// signal cancelled as its start ends, linked or not: so that one that expires renews with each
    /// incarnation. Refused as `password` is, and beside it. Its start fails as it outlives the
    /// connect timeout, or as a stop meets it, a later answer serving nothing; what it fails with
    /// fails its start, its cause; an answer that is no password fails it, refused.
    pub password_provider: Option<CredentialProvider>,
    /// Adds no TLS. Says that something the adapter cannot see secures its leg: TLS terminated
    /// before its broker, or a tunnel or a network that keeps what crosses it confidential (MQTT
    /// 5.0 §5.4.12.2). Its password is then taken over a URL in the clear off the machine (spec
    /// 15.26). Its leg's security, `is_secure`, stays as its URL says, so a bearer credential still
    /// crosses it only where a server's application says so with its transport's `secure`. A
    /// broker reached by a container's or a service's name is off the loopback (spec 13.4): its
    /// application says its leg is secured elsewhere only where it knows that the network between
    /// them keeps what crosses it confidential. Unsaid, as `Some(false)`, when none.
    pub secured_elsewhere: Option<bool>,
    /// The authorities its `mqtts` or `wss` connection judges its broker by and the client
    /// certificate it presents, which its broker ties to its id (spec 15.39), read as it is built:
    /// rustls's over aws-lc-rs, the platform's verifier judging its broker, when none. Refused over
    /// `mqtt` and `ws`.
    pub tls: Option<TlsOptions>,
    /// Its CONNECT's Maximum Packet Size, the largest packet its broker sends it, from 1 to
    /// 268,435,460 (spec 15.30): [`MAXIMUM_PACKET_SIZE`] when none.
    pub maximum_packet_size: Option<u32>,
    /// Its CONNECT's Keep Alive, sent in whole seconds rounded up, from 1 to 65,535 seconds (spec
    /// 15.30): [`KEEP_ALIVE`] when none. It is the Keep Alive its link runs unless its CONNACK names
    /// a shorter Server Keep Alive; a PINGREQ unanswered for half of it loses its link (spec 15.26).
    pub keep_alive: Option<Duration>,
    /// How long it waits: its start, for its password and its CONNACK; a subscription, for its
    /// SUBACK; a subscription let go, for its UNSUBACK; its stop, for what it was handed, its
    /// UNSUBACKs and the settle of what it handed on, then for its DISCONNECT and its close, its
    /// closing handshake over a WebSocket and its broker's end over TCP (spec 15.26, 15.27, 15.30):
    /// [`MQTT_CONNECT_TIMEOUT`] when none.
    pub connect_timeout: Option<Duration>,
    /// At least once by default, each publication of `QoS` 1; at most once, of `QoS` 0 (spec 15.28).
    pub delivery: Option<BrokerDelivery>,
    /// `false` where its broker is known to offer no shared subscription (spec 15.25): `true` when
    /// none.
    pub groups: Option<bool>,
    /// The clock its timers run on: the platform's when none.
    pub clock: Option<SharedClock>,
    /// The tokio runtime it runs on, its time and IO drivers enabled: the current one when none.
    pub runtime: Option<Handle>,
}

impl MqttBrokerAdapterOptions {
    /// An adapter of `id` to the broker at `url`, every other option its default.
    #[must_use]
    pub fn new<U: Into<String>, I: Into<String>>(url: U, id: I) -> Self {
        Self {
            url: url.into(),
            id: id.into(),
            password: None,
            password_provider: None,
            secured_elsewhere: None,
            tls: None,
            maximum_packet_size: None,
            keep_alive: None,
            connect_timeout: None,
            delivery: None,
            groups: None,
            clock: None,
            runtime: None,
        }
    }
}

impl fmt::Debug for MqttBrokerAdapterOptions {
    // ! a password and a URL's user information, query and fragment reach no log or debugger
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MqttBrokerAdapterOptions")
            .field("url", &printable_of(&self.url))
            .field("id", &self.id)
            .field("has_password", &self.password.is_some())
            .field("has_password_provider", &self.password_provider.is_some())
            .field("secured_elsewhere", &self.secured_elsewhere)
            .field("has_tls", &self.tls.is_some())
            .field("maximum_packet_size", &self.maximum_packet_size)
            .field("keep_alive", &self.keep_alive)
            .field("connect_timeout", &self.connect_timeout)
            .field("delivery", &self.delivery)
            .field("groups", &self.groups)
            .finish_non_exhaustive()
    }
}

// ── What it was built with ───────────────────────────────────────────────────────────────────

// how it authenticates: its password, its provider, or neither, its certificate where it has one
enum Secret {
    None,
    Given(String),
    Provided(CredentialProvider),
}

// what its owner and its callers share, read off the owner
struct Shared {
    id: String,
    address: Address,
    secret: Secret,
    has_certificate: bool,
    tls: ClientTls,
    maximum_packet_size: u32,
    keep_alive: Duration,
    connect_timeout: Duration,
    delivery: BrokerDelivery,
    groups: bool,
    capabilities: BrokerCapabilities,
    clock: SharedClock,
    racing: RacingOptions,
    listeners: Listeners<dyn BrokerListener>,
    // its low bit set while it is up, its CONNACK read and neither stopped nor lost since; above it
    // the stops asked, against which a CONNACK read after one sets nothing
    linked: AtomicU64,
    unsettled: AtomicU64,
    // the live link's CONNACK's Maximum Packet Size, the last one's while it is down
    broker_maximum_packet_size: AtomicU32,
}

impl Shared {
    fn not_up(&self) -> BrokerError {
        BrokerError::failed(format!("the link of {} is not up", self.id))
    }

    fn stopped(&self) -> BrokerError {
        BrokerError::failed(format!("the link of {} stopped", self.id))
    }

    fn cancelled(&self, what: &str) -> BrokerError {
        BrokerError::failed(format!("{what} of the link of {} was cancelled", self.id))
    }

    fn timeout_millis(&self) -> u128 {
        self.connect_timeout.as_millis()
    }
}

// whether `password` is one: never empty and holding no NUL (spec 15.26)
fn is_password(password: &str) -> bool {
    !password.is_empty() && !password.contains('\0')
}

// a life in whole seconds, rounded up, 1 at least (spec 15.28)
fn seconds_of(life: Duration) -> u32 {
    let seconds = life
        .as_secs()
        .saturating_add(u64::from(life.subsec_nanos() > 0))
        .max(1);

    u32::try_from(seconds).unwrap_or(u32::MAX)
}

// what a Reason Code is called, after its value: `0x86, Bad User Name or Password`
fn reason_of(code: u8) -> String {
    format!(
        "{}, {}",
        code_of(code),
        named_reason_of(code).unwrap_or("no Reason Code of MQTT 5's")
    )
}

// a DISCONNECT's Reason Code, and its name where MQTT 5 gives a broker's one: 0x00, or 0x80 or more
fn disconnect_of(code: u8) -> String {
    let named = if code == SUCCESS {
        Some("Normal disconnection")
    } else {
        named_reason_of(code).filter(|_name| code >= FIRST_FAILURE)
    };

    named.map_or_else(
        || format!("DISCONNECT {}", code_of(code)),
        |name| format!("DISCONNECT {}, {name}", code_of(code)),
    )
}

// a SUBACK or an UNSUBACK of a count of Reason Codes other than one, as its loss names it: `a
// SUBACK of 2 Reason Codes for one filter`; none for any other packet
pub(super) fn count_of(packet: &MqttPacket) -> Option<String> {
    let (name, acknowledgement) = match packet {
        MqttPacket::Suback(acknowledgement) => ("a SUBACK", acknowledgement),
        MqttPacket::Unsuback(acknowledgement) => ("an UNSUBACK", acknowledgement),
        MqttPacket::Connack(_)
        | MqttPacket::Publish(_)
        | MqttPacket::ExactlyOnce(_)
        | MqttPacket::Pubrel(_)
        | MqttPacket::Puback(_)
        | MqttPacket::Pingresp
        | MqttPacket::Disconnect(_) => return None,
    };

    match acknowledgement.reason_codes.len() {
        1 => None,
        0 => Some(format!("{name} of no Reason Code")),
        count => Some(format!("{name} of {count} Reason Codes for one filter")),
    }
}

// ── The adapter ──────────────────────────────────────────────────────────────────────────────

/// An adapter over MQTT 5 (spec 15.25 to 15.31): a broker adapter as any, its acknowledgements
/// counted, its client Bead's own over the core's sockets (decision 0050).
#[derive(Clone)]
pub struct MqttBrokerAdapter {
    shared: Arc<Shared>,
    owner: Owner<State>,
}

impl fmt::Debug for MqttBrokerAdapter {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MqttBrokerAdapter")
            .field("id", &self.shared.id)
            .field("url", &self.shared.address.host)
            .finish_non_exhaustive()
    }
}

fn refused<M: Into<String>>(message: M) -> ProgrammerError {
    ProgrammerError::new(message)
}

impl MqttBrokerAdapter {
    /// An adapter, not yet linked, its options held.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] outside a tokio runtime, given none, or on one without its time or its
    /// IO driver; for an id that is no Client Identifier, a URL none of its four schemes names, a
    /// `tls` over `mqtt` or `ws`, or one that does not read (spec 15.39), a password that is none, a
    /// password beside its provider or either beside a client certificate, a Maximum Packet Size
    /// outside 1 to 268,435,460, or a Keep Alive or a connect timeout spec 1.4 does not hold. A
    /// URL that holds user information is refused before its scheme is judged, in words that name
    /// nothing of it; a password or its provider over `mqtt` or `ws` to a host off the loopback,
    /// after its password's other refusals and its host's, unless `secured_elsewhere` says its leg
    /// is secured elsewhere (spec 15.26).
    pub fn new(options: &MqttBrokerAdapterOptions) -> Result<Self, ProgrammerError> {
        Self::resolving(None, options)
    }

    /// An adapter whose link's connects ask `resolve` for a name's addresses: the platform's
    /// resolver when none, a test's otherwise.
    pub(crate) fn resolving(
        resolve: Option<Resolve>,
        options: &MqttBrokerAdapterOptions,
    ) -> Result<Self, ProgrammerError> {
        Self::on_platform((resolve, None), options)
    }

    /// An adapter whose connects ask `resolve`, and whose timers that bound its link, its connect
    /// race among them, run on `platform`: the platform's resolver and clock when none, a test's
    /// otherwise.
    pub(crate) fn on_platform(
        (resolve, platform): (Option<Resolve>, Option<SharedClock>),
        options: &MqttBrokerAdapterOptions,
    ) -> Result<Self, ProgrammerError> {
        // * in whole seconds rounded up, as its CONNECT announces it and its link runs it (spec
        // 15.26)
        let keep_alive = Duration::from_secs(u64::from(seconds_of(hold_within(
            "keepAlive",
            options.keep_alive.unwrap_or(KEEP_ALIVE),
            &HoldWithinOptions::new(LONGEST_KEEP_ALIVE),
        )?)));
        let connect_timeout = hold_finite(
            "connectTimeout",
            options.connect_timeout.unwrap_or(MQTT_CONNECT_TIMEOUT),
        )?;
        let id = &options.id;

        if !is_token(id) {
            return Err(refused(
                "an MQTT 5 adapter's id is its Client Identifier, a token of base64url's alphabet, 1 to 64 characters",
            ));
        }

        let maximum_packet_size = options.maximum_packet_size.unwrap_or(MAXIMUM_PACKET_SIZE);

        if !(1..=LARGEST_PACKET_SIZE).contains(&maximum_packet_size) {
            return Err(refused(format!(
                "maximumPacketSize is a whole number from 1 to {LARGEST_PACKET_SIZE}, not {maximum_packet_size}"
            )));
        }

        let url = &options.url;

        if holds_user_information(url) {
            return Err(refused(HOLDS_USER_INFORMATION));
        }

        if !is_broker_url_well_formed(url) {
            return Err(refused(BROKER_URL_REFUSAL));
        }

        let address = address_of(url).ok_or_else(|| refused(BROKER_URL_REFUSAL))?;
        // * one given none of its members is none
        let tls = options.tls.as_ref().filter(|tls| !tls.is_empty());

        if tls.is_some() && !address.scheme.is_tls() {
            return Err(refused("an adapter's tls is carried over mqtts or wss"));
        }

        let read = tls.map(read_tls).transpose()?.unwrap_or_default();
        let has_certificate = tls.is_some_and(|tls| tls.certificate.is_some());
        let secret = secret_of((options, has_certificate))?;

        // * a password crosses off the machine under TLS, or where its application says its leg is
        // secured elsewhere (spec 15.26)
        if !matches!(secret, Secret::None)
            && !address.is_secure()
            && options.secured_elsewhere != Some(true)
        {
            return Err(refused(IN_THE_CLEAR));
        }

        let runtime = platform::socket_runtime_of(options.runtime.as_ref(), "an MQTT 5 adapter")?;
        #[expect(
            clippy::disallowed_methods,
            reason = "where a stack starts: its platform's clock"
        )]
        let platform_clock: SharedClock =
            platform.unwrap_or_else(|| Arc::new(SystemClock::on(runtime.clone())));
        let clock = options
            .clock
            .clone()
            .unwrap_or_else(|| Arc::clone(&platform_clock));
        let delivery = options.delivery.unwrap_or(BrokerDelivery::AtLeastOnce);
        let groups = options.groups.unwrap_or(true);
        let mut capabilities = BrokerCapabilities::WILL | BrokerCapabilities::EXPIRY;

        if groups {
            capabilities = capabilities | BrokerCapabilities::GROUPS;
        }

        // * QoS 0 has no PUBACK, so no word of a subscriber
        if delivery != BrokerDelivery::AtMostOnce {
            capabilities = capabilities | BrokerCapabilities::NO_SUBSCRIBER;
        }

        let shared = Arc::new(Shared {
            id: id.clone(),
            address,
            secret,
            has_certificate,
            tls: ClientTls::Read(read),
            maximum_packet_size,
            keep_alive,
            connect_timeout,
            delivery,
            groups,
            capabilities,
            racing: RacingOptions {
                resolve,
                ..RacingOptions::on(platform_clock)
            },
            clock: Arc::clone(&clock),
            listeners: Listeners::default(),
            linked: AtomicU64::new(0),
            unsettled: AtomicU64::new(0),
            broker_maximum_packet_size: AtomicU32::new(LARGEST_PACKET_SIZE),
        });
        let held = Arc::clone(&shared);
        let owner = Owner::spawn((&runtime, &clock), move |owner| State {
            shared: held,
            owner,
            starts: 0,
            stops_at_start: 0,
            asking: None,
            link: None,
            held: None,
            closing: HashMap::new(),
            serial: 0,
            keys: 0,
            identifiers: 1,
        });

        Ok(Self { shared, owner })
    }

    /// Whether its link is up: its CONNACK read, and neither stopped nor lost since.
    #[must_use]
    pub fn is_linked(&self) -> bool {
        self.shared.linked.load(Ordering::SeqCst) & 1 == 1
    }

    /// The messages it handed its participant at least once that are not settled yet. It falls in its
    /// owner's next turn after a settle before its stop's DISCONNECT is asked, whose PUBACK goes once
    /// each message that came before it is settled (`MQTT-4.6.0-2`), or at its link's end. A message
    /// settled once its stop asked its DISCONNECT is never acknowledged, and counts until its link
    /// ends.
    #[must_use]
    pub fn unsettled(&self) -> u64 {
        self.shared.unsettled.load(Ordering::SeqCst)
    }

    // `job` run on its owner, its answer awaited; an owner gone, `gone`
    fn asked<T: Send + 'static, J: FnOnce(&mut State, oneshot::Sender<T>) + Send + 'static>(
        &self,
        (job, gone): (J, T),
    ) -> impl Future<Output = T> + Send + 'static {
        let (reply, answer) = oneshot::channel();

        self.owner
            .offer(Box::new(move |state: &mut State| job(state, reply)));

        async move { answer.await.unwrap_or(gone) }
    }
}

// what its link authenticates by, held as it is built: a password, its provider, or neither
fn secret_of(
    (options, has_certificate): (&MqttBrokerAdapterOptions, bool),
) -> Result<Secret, ProgrammerError> {
    if options.password.is_some() && options.password_provider.is_some() {
        return Err(refused(
            "a link takes a password or a password provider, not both",
        ));
    }

    if (options.password.is_some() || options.password_provider.is_some()) && has_certificate {
        return Err(refused(
            "a link authenticates by its client certificate or by a password, not both",
        ));
    }

    match (&options.password, &options.password_provider) {
        (Some(password), _) if !is_password(password) => Err(refused(NOT_A_PASSWORD)),
        (Some(password), _) => Ok(Secret::Given(password.clone())),
        (None, Some(provider)) => Ok(Secret::Provided(Arc::clone(provider))),
        (None, None) => Ok(Secret::None),
    }
}

fn gone() -> BrokerError {
    BrokerError::failed("the MQTT 5 adapter is gone")
}

impl BrokerAdapter for MqttBrokerAdapter {
    fn transport_type(&self) -> &str {
        TRANSPORT_MQTT
    }

    fn id(&self) -> &str {
        &self.shared.id
    }

    fn capabilities(&self) -> BrokerCapabilities {
        self.shared.capabilities
    }

    fn delivery(&self) -> BrokerDelivery {
        self.shared.delivery
    }

    fn is_secure(&self) -> bool {
        self.shared.address.is_secure()
    }

    // the largest payload of a message to its inbox within its own Maximum Packet Size, a life
    // counted (spec 15.30)
    fn receive_bound(&self, topic: &[String]) -> u64 {
        largest_payload(
            &topic_of(topic),
            u64::from(self.shared.maximum_packet_size),
            &MqttPublishShapeOptions::default(),
        )
        .unwrap_or_default()
    }

    // * the live link's bound, the last link's while it is down, a start under way among it
    fn maximum_payload_bytes(&self, topic: &[String]) -> u64 {
        let shape = MqttPublishShapeOptions {
            is_at_most_once: Some(self.shared.delivery == BrokerDelivery::AtMostOnce),
            ..MqttPublishShapeOptions::default()
        };

        largest_payload(
            &topic_of(topic),
            u64::from(
                self.shared
                    .broker_maximum_packet_size
                    .load(Ordering::SeqCst),
            ),
            &shape,
        )
        .unwrap_or_default()
    }

    fn listen(&self, listener: Arc<dyn BrokerListener>) {
        self.shared.listeners.add(listener);
    }

    fn unlisten(&self, listener: &Arc<dyn BrokerListener>) {
        self.shared.listeners.remove(listener);
    }

    fn start(&self, options: BrokerStart) -> BoxFuture<Result<(), BrokerError>> {
        Box::pin(self.asked((
            move |state: &mut State, reply| state.start((options, reply)),
            Err(gone()),
        )))
    }

    fn subscribe(
        &self,
        topic: &[String],
        options: BrokerSubscription,
    ) -> BoxFuture<Result<(), BrokerError>> {
        // ! refused as it is asked: no SUBSCRIBE goes (spec 15.24)
        if !is_of_tokens(topic) {
            return Box::pin(ready(Err(subscription_not_of_tokens())));
        }

        let topic = topic.to_vec();

        Box::pin(self.asked((
            move |state: &mut State, reply| state.subscribe((topic, options), reply),
            Err(gone()),
        )))
    }

    fn unsubscribe(&self, topic: &[String]) -> BoxFuture<Result<(), BrokerError>> {
        let topic = topic.to_vec();

        Box::pin(self.asked((
            move |state: &mut State, reply| state.unsubscribe(&topic, reply),
            Err(gone()),
        )))
    }

    fn publish(
        &self,
        publication: BrokerPublication,
    ) -> BoxFuture<Result<BrokerPublished, BrokerError>> {
        // ! refused as it is asked: no PUBLISH goes (spec 15.24)
        if !is_of_tokens(&publication.topic) {
            return Box::pin(ready(Err(publication_not_of_tokens())));
        }

        Box::pin(self.asked((
            move |state: &mut State, reply| state.publish(publication, reply),
            Err(gone()),
        )))
    }

    fn stop(&self) -> BoxFuture<()> {
        // * not linked from its call, ahead of its owner's turn (spec 15.26)
        self.shared
            .linked
            .update(Ordering::SeqCst, Ordering::SeqCst, |linked| {
                (linked | 1).wrapping_add(1)
            });

        // ! its owner held until its stop settles, though its future and every handle on its adapter
        // are dropped: its DISCONNECT goes, and no will
        let held = self.owner.clone();

        Box::pin(self.asked((
            move |state: &mut State, reply| {
                state.stop(reply);
                state.hold(held);
            },
            (),
        )))
    }
}

#[cfg(test)]
mod retirement_tests;

// ── Its network connection's tasks ───────────────────────────────────────────────────────────

// what its writer is handed
enum Outgoing {
    Packet { packet: Vec<u8>, written: Written },
    // the DISCONNECT of a start refused on its CONNACK, which its link's end does not drop
    Last(Vec<u8>),
    // over a WebSocket, the pong of a ping's payload, which dates no Keep Alive: MQTT 5.0
    // §3.1.2.10 counts Control Packets
    Pong(Bytes),
    // over a WebSocket, its close of this body, once, then told: nothing goes after it
    Close(Bytes),
    // its writing ended once what was written went, then told
    Shutdown,
}

// what completion of a packet's write settles
enum Written {
    Packet,
    Publication(u64),
    Disconnect(Arc<AtomicBool>),
}

// the first of `work` and `ended`; none once `ended` is cancelled
async fn unless_ended<F: Future>(work: F, ended: &CancellationToken) -> Option<F::Output> {
    let work = pin!(work);
    let ended = pin!(ended.cancelled());

    match select(work, ended).await {
        Either::Left((output, _)) => Some(output),
        Either::Right(((), _)) => None,
    }
}

// a task of one incarnation's connection: the owner it posts to, the incarnation it is of, and what
// lets it go
struct Tasked {
    owner: WeakOwner<State>,
    serial: u64,
    ended: CancellationToken,
}

// what comes on the connection, handed to its owner as it comes, until it ends or is let go: past
// its broker's close too, read on to its end (RFC 6455 §7.1.1)
async fn reading(mut reader: Reader, tasked: Tasked) {
    let Tasked {
        owner,
        serial,
        ended,
    } = tasked;

    loop {
        match unless_ended(reader.next(), &ended).await {
            None => return,
            Some(Ok(Some(Incoming::Bytes(bytes)))) => {
                owner.offer(Box::new(move |state: &mut State| {
                    state.read((serial, bytes));
                }));
            }
            Some(Ok(Some(Incoming::Text))) => {
                owner.offer(Box::new(move |state: &mut State| {
                    state.texted(serial);
                }));
            }
            Some(Ok(Some(Incoming::Ping(payload)))) => {
                owner.offer(Box::new(move |state: &mut State| {
                    state.pinged((serial, payload));
                }));
            }
            Some(Ok(Some(Incoming::Close(body)))) => {
                owner.offer(Box::new(move |state: &mut State| {
                    state.closed_by_its_broker((serial, body));
                }));
            }
            Some(Ok(None)) => {
                owner.offer(Box::new(move |state: &mut State| {
                    state.lost((serial, "its broker ended its network connection".to_owned()));
                }));

                return;
            }
            Some(Err(error)) => {
                let reason = error.to_string();

                owner.offer(Box::new(move |state: &mut State| {
                    state.lost((serial, reason));
                }));

                return;
            }
        }
    }
}

// a write its writer failed, told its owner
fn tell_write_failed((owner, serial): (&WeakOwner<State>, u64), error: &io::Error) {
    let reason = error.to_string();

    owner.offer(Box::new(move |state: &mut State| {
        state.write_failed((serial, reason));
    }));
}

// what a connection's writer writes with: its half, what it is handed, and what drops each packet
// it has not begun
struct Writing {
    writer: Writer,
    outgoing: mpsc::UnboundedReceiver<Outgoing>,
    closing: CancellationToken,
}

// what the owner writes, in its order, until its writing ends or the connection is let go: over a
// WebSocket, one close at most, and nothing after it
async fn writing(writing: Writing, tasked: Tasked) {
    let Writing {
        mut writer,
        mut outgoing,
        closing,
    } = writing;
    let Tasked {
        owner,
        serial,
        ended: aborted,
    } = tasked;
    let mut is_closed = false;

    loop {
        let next = match unless_ended(outgoing.recv(), &aborted).await {
            None | Some(None) => return,
            Some(Some(next)) => next,
        };

        match next {
            // ! judged as each write begins: a packet its link queued before it retired never goes,
            // nor anything of its own after its close (RFC 6455 §5.5.1). A ping before its broker's
            // close is owed a pong (§5.5.2); a write begun may go whole
            Outgoing::Packet { .. } | Outgoing::Last(_) | Outgoing::Close(_) if is_closed => {}
            Outgoing::Packet { .. } if closing.is_cancelled() => {}
            Outgoing::Packet { packet, written } => {
                match unless_ended(writer.send(packet), &aborted).await {
                    None => return,
                    Some(Ok(())) => {
                        let publication = match written {
                            Written::Packet => None,
                            Written::Publication(key) => Some(key),
                            Written::Disconnect(written) => {
                                // ! the stop's deadline can run before the owner takes another turn
                                written.store(true, Ordering::SeqCst);
                                owner.offer(Box::new(move |state: &mut State| {
                                    state.disconnect_went(serial);
                                }));
                                None
                            }
                        };
                        owner.offer(Box::new(move |state: &mut State| {
                            state.written((serial, publication));
                        }));
                    }
                    Some(Err(error)) => {
                        tell_write_failed((&owner, serial), &error);

                        return;
                    }
                }
            }
            Outgoing::Last(packet) => match unless_ended(writer.send(packet), &aborted).await {
                None => return,
                Some(Ok(())) => {}
                Some(Err(error)) => {
                    tell_write_failed((&owner, serial), &error);

                    return;
                }
            },
            Outgoing::Pong(payload) => match unless_ended(writer.pong(payload), &aborted).await {
                None => return,
                Some(Ok(())) => {}
                Some(Err(error)) => {
                    tell_write_failed((&owner, serial), &error);

                    return;
                }
            },
            Outgoing::Close(body) => match unless_ended(writer.close(body), &aborted).await {
                None => return,
                Some(Ok(())) => {
                    is_closed = true;
                    owner.offer(Box::new(move |state: &mut State| {
                        state.close_written(serial);
                    }));
                }
                Some(Err(error)) => {
                    tell_write_failed((&owner, serial), &error);

                    return;
                }
            },
            Outgoing::Shutdown => {
                if unless_ended(writer.shutdown(), &aborted).await.is_some() {
                    owner.offer(Box::new(move |state: &mut State| state.closed(serial)));
                }

                return;
            }
        }
    }
}

// ── Its owner's state ────────────────────────────────────────────────────────────────────────

// what waits for a signal of its operation's: cancelled once it settles, which ends the watch
struct Watch(CancellationToken);

impl Drop for Watch {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

// a publication of QoS 1, waiting on the quota or sent
struct Publication {
    key: u64,
    // its place among its link's requests, once sent
    place: u64,
    publish: MqttPublish,
    reply: oneshot::Sender<Result<BrokerPublished, BrokerError>>,
    // dropped as it settles
    _watch: Option<Watch>,
}

// a publication at most once, its PUBLISH of QoS 0 handed to its writer and not yet written
struct Unwritten {
    key: u64,
    reply: oneshot::Sender<Result<BrokerPublished, BrokerError>>,
    // dropped as it settles
    _watch: Option<Watch>,
}

// a SUBSCRIBE sent, awaiting its SUBACK: its caller's reply until it settles or its bound passes,
// its request kept until its SUBACK comes or its link ends, so that a late SUBACK is read and its
// identifier stays taken (spec 15.27)
struct Subscribing {
    key: String,
    // its place among its link's requests
    place: u64,
    record: u64,
    filter: String,
    reply: Option<oneshot::Sender<Result<(), BrokerError>>>,
    // dropped as it settles or its bound passes
    watch: Option<Watch>,
    timer: Option<Arc<dyn Timer>>,
}

impl Subscribing {
    // refused by its broker's own word (spec 15.27)
    fn refuse(&mut self, (id, word): (&str, &str)) {
        self.settle(Err(BrokerError::denied(format!(
            "the broker of {id} refused the subscription to {}: {word}",
            self.filter
        ))));
    }

    // its caller answered `outcome`, where it still awaits; its bound disarmed
    fn settle(&mut self, outcome: Result<(), BrokerError>) {
        if let Some(timer) = self.timer.take() {
            timer.cancel();
        }

        self.watch = None;

        if let Some(reply) = self.reply.take() {
            reply.send(outcome).ok();
        }
    }
}

// an UNSUBSCRIBE sent, awaiting its UNSUBACK: its caller's, or its stop's, which no one awaits
struct Unsubscribing {
    key: String,
    record: Option<u64>,
    filter: String,
    reply: Option<oneshot::Sender<Result<(), BrokerError>>>,
    timer: Option<Arc<dyn Timer>>,
}

// the filter a topic's SUBSCRIBE named, from its SUBSCRIBE until its UNSUBACK: each SUBSCRIBE's
// own record, so that the UNSUBACK of a former one never forgets a later one
struct FilterRecord {
    key: String,
    filter: String,
    record: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StopStep {
    // what it was handed sent and answered first
    Draining,
    // each filter let go, its UNSUBACKs awaited
    LettingGo,
    // what it handed on settled first
    Settling,
    // its DISCONNECT written, its side closing
    Disconnecting,
}

enum Phase {
    // its CONNECT sent, its CONNACK awaited
    Connecting {
        reply: StartReply,
        timer: Option<Arc<dyn Timer>>,
        watch: Option<Watch>,
    },
    Linked,
    Stopping {
        replies: Vec<oneshot::Sender<()>>,
        step: StopStep,
        timer: Option<Arc<dyn Timer>>,
        letting_go: HashSet<u16>,
    },
}

// where a WebSocket's own close is
#[derive(Clone, Copy, PartialEq, Eq)]
enum OwnClose {
    Open,
    // handed to its writer, behind its stop's DISCONNECT
    Queued,
    Written,
}

// over a WebSocket, its closing handshake (RFC 6455 §7.1)
struct Handshake {
    close: OwnClose,
}

// which of a connection's tasks ended: its reader at its broker's end or a failed read, its writer
// once its writing ended or failed
#[derive(Clone, Copy, Default)]
struct Out {
    is_read: bool,
    is_written: bool,
}

impl Out {
    const fn is_whole(self) -> bool {
        self.is_read && self.is_written
    }
}

// a connection retired and not yet ended, apart from its link's state: over a WebSocket, its closing
// handshake run on (RFC 6455 §7.1.1); over TCP, behind its DISCONNECT of 0x82, its broker's end
// awaited. Its handles, until both its tasks end or its close bound passes, which lets both go, no
// reset
struct Closing {
    outgoing: mpsc::UnboundedSender<Outgoing>,
    ended: CancellationToken,
    aborted: CancellationToken,
    timer: Option<Arc<dyn Timer>>,
    out: Out,
}

impl Drop for Closing {
    fn drop(&mut self) {
        if let Some(timer) = self.timer.take() {
            timer.cancel();
        }

        self.ended.cancel();
        self.aborted.cancel();
    }
}

// what a DISCONNECT of 0x87 refuses
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EndRefuses {
    Subscriptions,
    // * the last acknowledgement read was of 0x87: that end says again what that one refused
    Told,
}

// a link's end that refused what it left unanswered, the one cause of each of those refusals (spec
// 15.27)
#[derive(Debug)]
struct RefusingEnd;

impl fmt::Display for RefusingEnd {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("its broker ended the link")
    }
}

impl Error for RefusingEnd {}

// the QoS 1 deliveries of one link, in PUBLISH receive order
#[derive(Default)]
struct AcknowledgementOrder {
    first: usize,
    pending: VecDeque<DeliveryAcknowledgement>,
}

struct DeliveryAcknowledgement {
    identifier: u16,
    is_settled: bool,
}

impl AcknowledgementOrder {
    fn push(&mut self, identifier: u16) -> usize {
        let sequence = self.first.wrapping_add(self.pending.len());
        self.pending.push_back(DeliveryAcknowledgement {
            identifier,
            is_settled: false,
        });

        sequence
    }

    fn settle(&mut self, sequence: usize) -> bool {
        let Some(delivery) = self.pending.get_mut(sequence.wrapping_sub(self.first)) else {
            return false;
        };

        delivery.is_settled = true;

        true
    }

    // * what is left settled, in receive order, once nothing more can be: those unsettled left out
    fn settled(&mut self) -> Vec<u16> {
        self.pending
            .drain(..)
            .filter(|delivery| delivery.is_settled)
            .map(|delivery| delivery.identifier)
            .collect()
    }

    fn next(&mut self) -> Option<u16> {
        if !self.pending.front()?.is_settled {
            return None;
        }

        self.first = self.first.wrapping_add(1);

        self.pending.pop_front().map(|delivery| delivery.identifier)
    }
}

// one network connection, from its CONNECT to its end
struct Link {
    serial: u64,
    phase: Phase,
    outgoing: mpsc::UnboundedSender<Outgoing>,
    // its reader let go, and its writer's, at its end
    ended: CancellationToken,
    aborted: CancellationToken,
    // ! cancelled as its link retires, before its down: its writer then drops each packet it has not
    // begun
    closing: CancellationToken,
    // what its writer marks once it writes the stop's DISCONNECT whole
    disconnect_written: Arc<AtomicBool>,
    // its stop's close bound, armed as its DISCONNECT is written
    close_timer: Option<Arc<dyn Timer>>,
    // over a WebSocket, its closing handshake; none over TCP
    websocket: Option<Handshake>,
    out: Out,
    buffer: BytesMut,
    // its CONNACK's Maximum Packet Size, the bound of what it publishes
    maximum_packet_size: u32,
    // its broker said no shared subscription, by its CONNACK or a SUBACK of 0x9E
    is_shared_refused: bool,
    end_refuses: EndRefuses,
    // the SUBSCRIBE and PUBLISH packets it sent, whose count places each in their order
    requests: u64,
    // ! the place of its first publication of QoS 0, which nothing answers and its broker may refuse at
    // any time: a DISCONNECT of 0x87 is no word on a subscription asked behind it
    first_unanswerable: Option<u64>,
    // ended by its broker for another link of its id, DISCONNECT 0x8E
    is_taken_over: bool,
    quota: SendQuota<Publication>,
    in_flight: HashMap<u16, Publication>,
    // in the order they were handed to its writer
    unwritten: VecDeque<Unwritten>,
    subscribing: HashMap<u16, Subscribing>,
    unsubscribing: HashMap<u16, Unsubscribing>,
    filters: Vec<FilterRecord>,
    next_identifier: u16,
    keep_alive: Duration,
    // when its writer last wrote a packet
    last_sent: Duration,
    is_pinged: bool,
    keep_alive_timer: Option<Arc<dyn Timer>>,
    // its messages handed on and unsettled
    unsettled: u64,
    acknowledgements: AcknowledgementOrder,
}

impl Drop for Link {
    fn drop(&mut self) {
        if let Some(timer) = self.close_timer.take() {
            timer.cancel();
        }

        self.ended.cancel();
    }
}

impl Link {
    fn send(&self, packet: Vec<u8>) {
        self.outgoing
            .send(Outgoing::Packet {
                packet,
                written: Written::Packet,
            })
            .ok();
    }

    // the place of the SUBSCRIBE or PUBLISH it sends, in their order
    const fn placed(&mut self) -> u64 {
        self.requests = self.requests.saturating_add(1);

        self.requests
    }

    // a PUBLISH of QoS 0 handed to its writer, its publication taken once it is written
    fn send_at_most_once(&mut self, (packet, unwritten): (Vec<u8>, Unwritten)) {
        let written = Written::Publication(unwritten.key);

        let place = self.placed();

        self.first_unanswerable.get_or_insert(place);
        self.unwritten.push_back(unwritten);
        self.outgoing
            .send(Outgoing::Packet { packet, written })
            .ok();
    }

    // * a DISCONNECT of 0x87, a request not authorized: its broker's answer to each SUBSCRIBE it
    // leaves without a SUBACK, before its link's loss, unless another request may be what it refuses
    // (MQTT 5.0 §3.14.2.1, spec 15.27), a publication sent before the first of them say: its broker
    // answers a SUBSCRIBE before it ends the link for what is behind it. It names none: of several, any
    // may be the one
    fn refused_by_its_end(&mut self, id: &str) {
        // * a subscription its stop lets go is neither held nor refused: it fails with its link
        if self.is_stopping() {
            return;
        }

        let Some(first) = self.subscribing.values().map(|asked| asked.place).min() else {
            return;
        };
        let is_doubtful = self
            .in_flight
            .values()
            .map(|publication| publication.place)
            .chain(self.first_unanswerable)
            .any(|place| place < first);

        if is_doubtful || self.end_refuses == EndRefuses::Told {
            return;
        }

        let unanswered = self.subscribing.len();
        let word = disconnect_of(NOT_AUTHORIZED);
        let end: Arc<dyn Error + Send + Sync> = Arc::new(RefusingEnd);

        for (_, mut subscribing) in self.subscribing.drain() {
            if unanswered == 1 {
                subscribing.refuse((id, &word));

                continue;
            }

            let message = format!(
                "the broker of {id} refused one of the {unanswered} subscriptions it left unanswered, {} among them: {word}",
                subscribing.filter
            );

            subscribing.settle(Err(BrokerError::denied_by(message, Arc::clone(&end))));
        }
    }

    // a Packet Identifier no packet awaiting its answer holds (MQTT 5.0 §2.2.1)
    fn identifier(&mut self) -> Option<u16> {
        for _ in 0..=u16::MAX {
            let candidate = self.next_identifier.max(1);

            self.next_identifier = candidate.checked_add(1).unwrap_or(1);

            if !self.in_flight.contains_key(&candidate)
                && !self.subscribing.contains_key(&candidate)
                && !self.unsubscribing.contains_key(&candidate)
            {
                return Some(candidate);
            }
        }

        None
    }

    fn filter_of(&self, key: &str) -> Option<&FilterRecord> {
        self.filters.iter().find(|held| held.key == key)
    }

    // `filter` recorded for `key`: in place of a former one's record, in its place
    fn record(&mut self, filter: FilterRecord) {
        match self.filters.iter_mut().find(|held| held.key == filter.key) {
            Some(held) => *held = filter,
            None => self.filters.push(filter),
        }
    }

    // the record of `key` forgotten, where it is `record` still
    fn forget(&mut self, (key, record): (&str, u64)) {
        self.filters
            .retain(|held| held.key != key || held.record != record);
    }

    const fn is_stopping(&self) -> bool {
        matches!(self.phase, Phase::Stopping { .. })
    }

    const fn is_up(&self) -> bool {
        matches!(self.phase, Phase::Linked)
    }

    // over a WebSocket, its stop's close handed to its writer
    fn is_closing(&self) -> bool {
        self.websocket
            .as_ref()
            .is_some_and(|handshake| handshake.close != OwnClose::Open)
    }

    const fn is_disconnecting(&self) -> bool {
        matches!(
            self.phase,
            Phase::Stopping {
                step: StopStep::Disconnecting,
                ..
            }
        )
    }
}

// how an incarnation ends
struct End {
    // what its awaited operations fail with
    reason: BrokerError,
    ending: Ending,
}

// what ends its connection
enum Ending {
    // over a WebSocket its close of 1000, over TCP its connection ended at once, no reset asked
    Closed,
    // its DISCONNECT of 0x82, then its close of 1000, or over TCP its writing's end and its broker's
    Refused,
    // over a WebSocket, its broker's close answered with this body (RFC 6455 §5.5.1)
    Answered(Bytes),
    // its connection ended at once, no reset asked, whatever it had yet to write: its bound passed,
    // its broker's end with no close, or a read or a write that failed
    Ended,
}

struct State {
    shared: Arc<Shared>,
    owner: WeakOwner<Self>,
    // each start and each stop its own, so that a stop as a start asks its password ends that start
    starts: u64,
    // `linked` as the start under way read it, its low bit clear: a CONNACK read once a stop was
    // asked says no link up
    stops_at_start: u64,
    // the start under way, its number and its ask, which its stop cancels
    asking: Option<(u64, CancellationToken)>,
    link: Option<Link>,
    // its own owner, from the stop of its link of that incarnation until its connection ended
    held: Option<(u64, Owner<Self>)>,
    // over a WebSocket, each retired connection whose closing handshake runs on, by its incarnation
    closing: HashMap<u64, Closing>,
    serial: u64,
    keys: u64,
    // ! the next Packet Identifier, carried from one incarnation to the next, so that an answer a
    // former link's broker sent late names none of the next one's
    identifiers: u16,
}

impl Owned for State {}

// a connection's handles, its reader and its writer at work
struct Working {
    outgoing: mpsc::UnboundedSender<Outgoing>,
    ended: CancellationToken,
    aborted: CancellationToken,
    closing: CancellationToken,
    websocket: Option<Handshake>,
}

// what settles a start: its answer, then its provider's signal cancelled in a later turn, outside
// the turn that settles it, linked or not
struct StartReply {
    reply: oneshot::Sender<Result<(), BrokerError>>,
    ask: CancellationToken,
    owner: WeakOwner<State>,
}

impl StartReply {
    fn settle(self, outcome: Result<(), BrokerError>) {
        let Self { reply, ask, owner } = self;

        reply.send(outcome).ok();
        owner.offer(Box::new(move |_state: &mut State| ask.cancel()));
    }
}

// what a start hands its linking
struct Linking {
    asked: u64,
    will: Option<BrokerPublication>,
    signal: Option<CancellationToken>,
    ask: CancellationToken,
    deadline: Duration,
    reply: StartReply,
}

// what a start's CONNECT goes with, once its connection opened
struct Started {
    will: Option<BrokerPublication>,
    signal: Option<CancellationToken>,
    deadline: Duration,
    reply: StartReply,
}

// why a linking's wait ended before its work
enum Interrupted {
    Cancelled,
    Stopped,
    Expired,
}

// what ends a start's wait before its work: its signal, its stop, and its deadline
struct Interruptions<'tokens> {
    signal: &'tokens CancellationToken,
    ask: &'tokens CancellationToken,
    expired: &'tokens CancellationToken,
}

// `work`, unless the start's signal, its stop or its deadline comes first
async fn raced<F: Future>(
    work: F,
    interruptions: &Interruptions<'_>,
) -> Result<F::Output, Interrupted> {
    let Interruptions {
        signal,
        ask,
        expired,
    } = interruptions;
    let work = pin!(work);
    let interrupted = pin!(async {
        let cancelled = pin!(signal.cancelled());
        let stopped = pin!(ask.cancelled());
        let expired = pin!(expired.cancelled());

        match select(cancelled, select(stopped, expired)).await {
            Either::Left(_) => Interrupted::Cancelled,
            Either::Right((Either::Left(_), _)) => Interrupted::Stopped,
            Either::Right((Either::Right(_), _)) => Interrupted::Expired,
        }
    });

    match select(work, interrupted).await {
        Either::Left((output, _)) => Ok(output),
        Either::Right((interrupted, _)) => Err(interrupted),
    }
}

// what a linking ends with: its password, and its network connection open
type LinkingOutcome = Result<(Option<String>, Opened), BrokerError>;

// its password asked of its provider, given the start's ask for its signal
async fn provided(
    (provider, ask): (&CredentialProvider, &CancellationToken),
) -> Result<String, BrokerError> {
    let outcome = match caught(("a password provider", || provider(ask.clone()))) {
        Ok(providing) => caught_future(("a password provider", providing))
            .await
            .unwrap_or_else(|panicked| Err(CredentialProviderError::from(panicked))),
        Err(panicked) => Err(CredentialProviderError::from(panicked)),
    };

    match outcome {
        Ok(password) if is_password(&password) => Ok(password),
        Ok(_) => Err(BrokerError::Refused(refused(NOT_A_PASSWORD))),
        Err(failed) => Err(BrokerError::caused(
            "the password provider failed",
            Arc::from(failed),
        )),
    }
}

// a start's password, then its network connection, each raced against its signal, its stop and
// its deadline; posted back to the owner, which sends its CONNECT
async fn linking((shared, owner): (Arc<Shared>, WeakOwner<State>), linking: Linking) {
    let signal = linking.signal.clone().unwrap_or_default();
    let ask = linking.ask.clone();
    let expired = CancellationToken::new();
    let left = linking.deadline.saturating_sub(shared.clock.monotonic());
    let firing = expired.clone();
    let timer = shared
        .clock
        .arm(
            Schedule::Once(left.max(Duration::from_millis(1))),
            Box::new(move || firing.cancel()),
        )
        .ok();
    let id = shared.id.clone();
    let timeout = shared.timeout_millis();
    let interrupted = |interrupted: Interrupted, waited: &str| match interrupted {
        Interrupted::Cancelled => shared.cancelled("the start"),
        Interrupted::Stopped => {
            BrokerError::failed(format!("the link of {id} stopped as it started"))
        }
        Interrupted::Expired => BrokerError::failed(format!(
            "the link of {id} had no {waited} within {timeout} ms, its connectTimeout"
        )),
    };
    let outcome: LinkingOutcome = async {
        let password = match &shared.secret {
            Secret::None => None,
            Secret::Given(password) => Some(password.clone()),
            Secret::Provided(provider) => Some(
                raced(
                    provided((provider, &ask)),
                    &Interruptions {
                        signal: &signal,
                        ask: &ask,
                        expired: &expired,
                    },
                )
                .await
                .map_err(|stop| interrupted(stop, "password"))??,
            ),
        };
        let options = OpenOptions {
            racing: &shared.racing,
            tls: &shared.tls,
        };
        let opened = raced(
            open(&shared.address, &options),
            &Interruptions {
                signal: &signal,
                ask: &ask,
                expired: &expired,
            },
        )
        .await
        .map_err(|stop| interrupted(stop, "CONNACK"))?
        .map_err(|error| {
            BrokerError::caused(
                format!("the link of {id} ended before its CONNACK: {error}"),
                Arc::new(error),
            )
        })?;

        Ok((password, opened))
    }
    .await;

    if let Some(timer) = timer {
        timer.cancel();
    }

    owner.offer(Box::new(move |state: &mut State| {
        state.linked((linking, outcome));
    }));
}

// what watches `signal`, posting `job` once it is cancelled, until its operation settles
fn watch<J: FnOnce(&mut State) + Send + 'static>(
    (owner, signal): (&WeakOwner<State>, CancellationToken),
    job: J,
) -> Watch {
    let done = CancellationToken::new();
    let settled = done.clone();
    let posting = owner.clone();

    owner.cover(async move {
        let cancelled = pin!(signal.cancelled());
        let settled = pin!(settled.cancelled());

        if let Either::Left(_) = select(cancelled, settled).await {
            posting.offer(Box::new(job));
        }
    });

    Watch(done)
}

impl State {
    fn now(&self) -> Duration {
        self.shared.clock.monotonic()
    }

    fn key(&mut self) -> u64 {
        self.keys = self.keys.saturating_add(1);

        self.keys
    }

    // the link of `serial`, where it is the current one
    fn link_of(&mut self, serial: u64) -> Option<&mut Link> {
        self.link.as_mut().filter(|link| link.serial == serial)
    }

    // a job posted after the delay `due` on its clock, for the link of `serial`
    fn after<J: FnOnce(&mut Self) + Send + 'static>(
        &self,
        due: Duration,
        job: J,
    ) -> Option<Arc<dyn Timer>> {
        self.owner
            .after((&self.shared.clock, due.max(Duration::from_millis(1))), job)
            .ok()
    }

    // ── Its start ────────────────────────────────────────────────────────────────────────────

    fn start(&mut self, (options, reply): (BrokerStart, oneshot::Sender<Result<(), BrokerError>>)) {
        let id = &self.shared.id;

        if self.link.is_some() || self.asking.is_some() {
            reply
                .send(Err(BrokerError::Refused(refused(format!(
                    "the link of {id} is up already"
                )))))
                .ok();

            return;
        }

        if options
            .signal
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            reply.send(Err(self.shared.cancelled("the start"))).ok();

            return;
        }

        let ask = CancellationToken::new();
        let asked = self.starts;

        self.asking = Some((asked, ask.clone()));
        self.stops_at_start = self.shared.linked.load(Ordering::SeqCst) & !1;

        let deadline = self.now().saturating_add(self.shared.connect_timeout);
        let linked = Linking {
            asked,
            will: options.will,
            signal: options.signal,
            ask: ask.clone(),
            deadline,
            reply: StartReply {
                reply,
                ask,
                owner: self.owner.clone(),
            },
        };

        self.owner.cover(linking(
            (Arc::clone(&self.shared), self.owner.clone()),
            linked,
        ));
    }

    // a start's linking ended: its CONNECT sent over the connection it opened, unless it was
    // stopped meanwhile
    fn linked(&mut self, (linking, outcome): (Linking, LinkingOutcome)) {
        let Linking {
            asked,
            will,
            signal,
            ask,
            deadline,
            reply,
        } = linking;

        // * its ask ended, the start under way now its link's; its provider's signal cancelled as
        // its start settles
        if self.asking.as_ref().is_some_and(|(held, _)| *held == asked) {
            self.asking = None;
        }

        drop(ask);

        if self.starts != asked {
            reply.settle(Err(BrokerError::failed(format!(
                "the link of {} stopped as it started",
                self.shared.id
            ))));

            return;
        }

        match outcome {
            Err(error) => reply.settle(Err(error)),
            Ok((password, opened)) => self.connect(
                (password, opened),
                Started {
                    will,
                    signal,
                    deadline,
                    reply,
                },
            ),
        }
    }

    // its CONNECT sent over `opened`, its CONNACK awaited until `deadline`
    fn connect(&mut self, (password, opened): (Option<String>, Opened), started: Started) {
        let Started {
            will,
            signal,
            deadline,
            reply,
        } = started;
        let shared = Arc::clone(&self.shared);
        let keep_alive_seconds = u16::try_from(seconds_of(shared.keep_alive)).unwrap_or(u16::MAX);
        let connect = Connect {
            client_identifier: shared.id.clone(),
            user_name: (!shared.has_certificate).then(|| shared.id.clone()),
            password,
            keep_alive: keep_alive_seconds,
            maximum_packet_size: shared.maximum_packet_size,
            will: will.map(|will| Will {
                topic: topic_of(&will.topic),
                payload: will.payload,
            }),
        };
        let written = match write_connect(&connect) {
            Ok(written) => written,
            Err(refusal) => {
                reply.settle(Err(BrokerError::Refused(refused(format!(
                    "the link of {} writes no CONNECT: {refusal}",
                    shared.id
                )))));

                return;
            }
        };

        self.serial = self.serial.saturating_add(1);

        let serial = self.serial;
        let Working {
            outgoing,
            ended,
            aborted,
            closing,
            websocket,
        } = self.set_to_work((serial, opened));
        let timer = self.after(deadline.saturating_sub(self.now()), move |state| {
            state.connack_timed_out(serial);
        });
        let watch = signal.map(|signal| {
            watch((&self.owner, signal), move |state: &mut Self| {
                state.start_given_up(serial);
            })
        });
        let link = Link {
            serial,
            phase: Phase::Connecting {
                reply,
                timer,
                watch,
            },
            outgoing,
            ended,
            aborted,
            closing,
            disconnect_written: Arc::new(AtomicBool::new(false)),
            close_timer: None,
            websocket,
            out: Out::default(),
            buffer: BytesMut::new(),
            maximum_packet_size: LARGEST_PACKET_SIZE,
            is_shared_refused: false,
            end_refuses: EndRefuses::Subscriptions,
            requests: 0,
            first_unanswerable: None,
            is_taken_over: false,
            quota: SendQuota::new(RECEIVE_MAXIMUM),
            in_flight: HashMap::new(),
            unwritten: VecDeque::new(),
            subscribing: HashMap::new(),
            unsubscribing: HashMap::new(),
            filters: Vec::new(),
            next_identifier: self.identifiers,
            keep_alive: shared.keep_alive,
            last_sent: Duration::ZERO,
            is_pinged: false,
            keep_alive_timer: None,
            unsettled: 0,
            acknowledgements: AcknowledgementOrder::default(),
        };

        link.send(written);
        self.link = Some(link);
    }

    // `opened`'s reader and writer set to work for the incarnation `serial`: the handles its link
    // keeps
    fn set_to_work(&self, (serial, opened): (u64, Opened)) -> Working {
        let (outgoing, queue) = mpsc::unbounded_channel();
        let ended = CancellationToken::new();
        let aborted = CancellationToken::new();
        let closing = CancellationToken::new();
        let Opened { reader, writer } = opened;
        let websocket = matches!(writer, Writer::WebSocket(_)).then_some(Handshake {
            close: OwnClose::Open,
        });

        self.owner.cover(reading(
            reader,
            Tasked {
                owner: self.owner.clone(),
                serial,
                ended: ended.clone(),
            },
        ));
        self.owner.cover(writing(
            Writing {
                writer,
                outgoing: queue,
                closing: closing.clone(),
            },
            Tasked {
                owner: self.owner.clone(),
                serial,
                ended: aborted.clone(),
            },
        ));

        Working {
            outgoing,
            ended,
            aborted,
            closing,
            websocket,
        }
    }

    fn connack_timed_out(&mut self, serial: u64) {
        let reason = BrokerError::failed(format!(
            "the link of {} had no CONNACK within {} ms, its connectTimeout",
            self.shared.id,
            self.shared.timeout_millis()
        ));

        if self
            .link_of(serial)
            .is_some_and(|link| matches!(link.phase, Phase::Connecting { .. }))
        {
            self.retire((
                serial,
                End {
                    reason,
                    ending: Ending::Closed,
                },
            ));
        }
    }

    fn start_given_up(&mut self, serial: u64) {
        if self
            .link_of(serial)
            .is_some_and(|link| matches!(link.phase, Phase::Connecting { .. }))
        {
            let reason = self.shared.cancelled("the start");

            self.retire((
                serial,
                End {
                    reason,
                    ending: Ending::Closed,
                },
            ));
        }
    }

    fn connacked(&mut self, (serial, connack): (u64, MqttConnack)) {
        let shared = Arc::clone(&self.shared);

        if self.link_of(serial).is_none() {
            return;
        }

        let mut ending = Ending::Closed;
        let refusal = if connack.reason_code != SUCCESS {
            // * MQTT 5 names no CONNACK Reason Code under 0x80 but its Success (MQTT 5.0 §3.2.2.2)
            let reason = if connack.reason_code >= FIRST_FAILURE {
                reason_of(connack.reason_code)
            } else {
                code_of(connack.reason_code)
            };

            Some(BrokerError::failed(format!(
                "its broker refused the link of {}: CONNACK {reason}",
                shared.id
            )))
        } else if connack.session_present {
            // * Clean Start 1 leaves no session to resume ([MQTT-3.2.2-4]): a DISCONNECT of a code
            // that says why, its CONNACK being of 0x00 (MQTT 5.0 §4.13.1)
            ending = Ending::Refused;

            Some(BrokerError::failed(format!(
                "the broker of {} says Session Present 1 under Clean Start 1",
                shared.id
            )))
        } else if connack.maximum_qos == Some(0) {
            // * its subscriptions and its will are of QoS 1, which a broker of Maximum QoS 0 refuses
            Some(BrokerError::failed(format!(
                "the broker of {} says Maximum QoS 0, and its link is of QoS 1",
                shared.id
            )))
        } else {
            None
        };

        if let Some(reason) = refusal {
            self.retire((serial, End { reason, ending }));

            return;
        }

        let stops = self.stops_at_start;
        let Some(link) = self.link_of(serial) else {
            return;
        };
        let phase = core::mem::replace(&mut link.phase, Phase::Linked);
        let maximum_packet_size = connack.maximum_packet_size.unwrap_or(LARGEST_PACKET_SIZE);

        link.maximum_packet_size = maximum_packet_size;
        link.quota = SendQuota::new(connack.receive_maximum.unwrap_or(RECEIVE_MAXIMUM));
        link.is_shared_refused = connack.shared_subscription_available == Some(false);

        // * the shorter of its own and its Server Keep Alive, its own under 0 ([MQTT-3.2.2-21],
        // MQTT 5.0 §3.1.2.10)
        if let Some(seconds) = connack.server_keep_alive.filter(|&seconds| seconds > 0) {
            link.keep_alive = link.keep_alive.min(Duration::from_secs(u64::from(seconds)));
        }

        shared
            .broker_maximum_packet_size
            .store(maximum_packet_size, Ordering::SeqCst);
        shared
            .linked
            .compare_exchange(stops, stops | 1, Ordering::SeqCst, Ordering::SeqCst)
            .ok();

        if let Phase::Connecting {
            reply,
            timer,
            watch,
        } = phase
        {
            if let Some(timer) = timer {
                timer.cancel();
            }

            drop(watch);
            reply.settle(Ok(()));
        }

        self.keep_alive(serial);
    }

    // ── Its keep alive ───────────────────────────────────────────────────────────────────────

    fn arm_keep_alive(&mut self, (serial, due): (u64, Duration)) {
        let timer = self.after(due, move |state| state.keep_alive(serial));

        if let Some(link) = self.link_of(serial) {
            link.keep_alive_timer = timer;
        }
    }

    // * a PINGREQ once nothing went for its Keep Alive in force; one whose PINGRESP has not come
    // within half of it, its link lost (MQTT 5.0 §3.1.2.10)
    fn keep_alive(&mut self, serial: u64) {
        let now = self.now();
        // * its stop's DISCONNECT asked, its own bounds hold the wait
        let Some(link) = self.link_of(serial).filter(|link| !link.is_disconnecting()) else {
            return;
        };

        if link.is_pinged {
            let reason = BrokerError::failed(format!(
                "the link of {} had no PINGRESP within half its Keep Alive",
                self.shared.id
            ));

            self.retire((
                serial,
                End {
                    reason,
                    ending: Ending::Closed,
                },
            ));

            return;
        }

        let since = now.saturating_sub(link.last_sent);
        let due = if since >= link.keep_alive {
            link.is_pinged = true;
            link.send(write_pingreq());

            link.keep_alive.checked_div(2).unwrap_or(link.keep_alive)
        } else {
            link.keep_alive.saturating_sub(since)
        };

        self.arm_keep_alive((serial, due));
    }

    // its writer wrote a packet: the last sent, and the publication at most once it took
    fn written(&mut self, (serial, publication): (u64, Option<u64>)) {
        let now = self.now();
        let Some(link) = self.link_of(serial) else {
            return;
        };

        link.last_sent = now;

        let Some(key) = publication else {
            return;
        };
        let written = link.unwritten.iter().position(|held| held.key == key);

        if let Some(publication) = written.and_then(|index| link.unwritten.remove(index)) {
            publication.reply.send(Ok(BrokerPublished::Taken)).ok();
        }
    }

    // ── What it reads ────────────────────────────────────────────────────────────────────────

    fn read(&mut self, (serial, bytes): (u64, Bytes)) {
        let maximum = self.shared.maximum_packet_size;
        let Some(link) = self.link_of(serial) else {
            return;
        };

        // ! a packet it cannot read ends nothing once its DISCONNECT is written (spec 15.26, 15.29);
        // read before then, its DISCONNECT asked or not, it ends its stop at once
        if link.disconnect_written.load(Ordering::SeqCst) {
            return;
        }

        link.buffer.extend_from_slice(&bytes);

        loop {
            let Some(link) = self.link_of(serial) else {
                return;
            };

            // * a first packet that is neither a CONNACK nor a DISCONNECT is told by what it is, its
            // body never judged
            if matches!(link.phase, Phase::Connecting { .. })
                && opens_with_another(&link.buffer, maximum)
            {
                let reason = self.lost_for("its broker sent another packet first");

                self.retire((
                    serial,
                    End {
                        reason,
                        ending: Ending::Closed,
                    },
                ));

                return;
            }

            match read_packet(&link.buffer, maximum) {
                Ok(MqttReading::Partial) => return,
                Ok(MqttReading::Packet { packet, length }) => {
                    if length <= link.buffer.len() {
                        link.buffer.advance(length);
                    } else {
                        link.buffer.clear();
                    }

                    // ! one Reason Code per filter its SUBSCRIBE or UNSUBSCRIBE named, which was
                    // one: any other count is a packet its client cannot read, judged before
                    // anything looks for what awaits it ([MQTT-3.8.4-6], [MQTT-3.11.3-2])
                    if let Some(count) = count_of(&packet) {
                        self.unreadable((serial, count));

                        return;
                    }

                    self.on_packet((serial, packet));
                }
                Err(refusal) => {
                    self.unreadable((serial, refusal.to_string()));

                    return;
                }
            }
        }
    }

    // ! over a WebSocket, a text message, by its frame's type: its link lost as on a packet its
    // client cannot read, its connection read on to its broker's close (spec 15.25)
    fn texted(&mut self, serial: u64) {
        if self
            .link_of(serial)
            .is_some_and(|link| !link.disconnect_written.load(Ordering::SeqCst))
        {
            self.unreadable((
                serial,
                "a text WebSocket message, which MQTT never sends".to_owned(),
            ));
        }
    }

    // ! past its own bound, or a packet its client cannot read: its network connection closed, no
    // DISCONNECT, in every phase, its link lost, its start failed or its stop ended (spec 15.29)
    fn unreadable(&mut self, (serial, what): (u64, String)) {
        let reason = BrokerError::failed(format!(
            "the link of {} went down: its broker sent {what}",
            self.shared.id
        ));

        self.retire((
            serial,
            End {
                reason,
                ending: Ending::Closed,
            },
        ));
    }

    fn on_packet(&mut self, (serial, packet): (u64, MqttPacket)) {
        let id = self.shared.id.clone();
        let Some(link) = self.link_of(serial) else {
            return;
        };

        // * nothing read once its DISCONNECT is asked is handed on or acknowledged, on every
        // transport; its broker's own ends its link until that one is written (spec 15.26)
        if link.is_disconnecting() && !matches!(packet, MqttPacket::Disconnect(_)) {
            return;
        }

        let is_connecting = matches!(link.phase, Phase::Connecting { .. });

        if let MqttPacket::Puback(answer)
        | MqttPacket::Suback(answer)
        | MqttPacket::Unsuback(answer) = &packet
        {
            link.end_refuses = if answer.reason_code() == NOT_AUTHORIZED {
                EndRefuses::Told
            } else {
                EndRefuses::Subscriptions
            };
        }

        match packet {
            MqttPacket::Connack(connack) if is_connecting => self.connacked((serial, connack)),
            MqttPacket::Disconnect(disconnect) if is_connecting => {
                let reason = BrokerError::failed(format!(
                    "the link of {id} ended before its CONNACK: {}",
                    disconnect_of(disconnect.reason_code)
                ));

                self.retire((
                    serial,
                    End {
                        reason,
                        ending: Ending::Closed,
                    },
                ));
            }
            MqttPacket::Connack(_) => {
                let reason = BrokerError::failed(format!(
                    "the link of {id} went down: its broker sent a second CONNACK"
                ));

                self.retire((
                    serial,
                    End {
                        reason,
                        ending: Ending::Closed,
                    },
                ));
            }
            MqttPacket::Publish(publish) => self.hand_on((serial, publish)),
            // ! dropped, its exchange completed: a broker may send its PUBREL behind a PUBREC that
            // refuses, or keep that one counted against its send quota (spec 15.29)
            MqttPacket::ExactlyOnce(identifier) => link.send(write_pubrec(identifier)),
            MqttPacket::Pubrel(identifier) => link.send(write_pubcomp(identifier)),
            MqttPacket::Puback(acknowledgement) => self.pubacked((serial, &acknowledgement)),
            MqttPacket::Suback(acknowledgement) => self.subacked((serial, &acknowledgement)),
            MqttPacket::Unsuback(acknowledgement) => self.unsubacked((serial, &acknowledgement)),
            MqttPacket::Pingresp => {
                if let Some(link) = self.link_of(serial) {
                    link.is_pinged = false;
                }
            }
            MqttPacket::Disconnect(disconnect) => {
                let is_taken_over = disconnect.reason_code == SESSION_TAKEN_OVER;

                if let Some(link) = self.link_of(serial) {
                    link.is_taken_over = is_taken_over;

                    if disconnect.reason_code == NOT_AUTHORIZED {
                        link.refused_by_its_end(&id);
                    }
                }

                let reason = BrokerError::failed(if is_taken_over {
                    format!("the link of {id} was taken over")
                } else {
                    format!(
                        "the link of {id} was lost: {}",
                        disconnect_of(disconnect.reason_code)
                    )
                });

                self.retire((
                    serial,
                    End {
                        reason,
                        ending: Ending::Closed,
                    },
                ));
            }
        }
    }

    // * handed on before its PUBACK, which goes once it and the deliveries before it are settled
    // (MQTT 5.0 §4.6); one of QoS 0 has nothing to acknowledge (spec 15.29)
    fn hand_on(&mut self, (serial, publish): (u64, MqttPublish)) {
        let owner = self.owner.clone();
        let Some(link) = self.link_of(serial) else {
            return;
        };

        let settle = publish.packet_identifier.map(|identifier| {
            let sequence = link.acknowledgements.push(identifier);
            link.unsettled = link.unsettled.saturating_add(1);

            let settle: Settle = Arc::new(move || {
                owner.offer(Box::new(move |state: &mut Self| {
                    state.settled((serial, sequence));
                }));
            });

            settle
        });

        if settle.is_some() {
            self.shared.unsettled.fetch_add(1, Ordering::SeqCst);
        }

        let topic: Vec<String> = publish.topic.split('/').map(str::to_owned).collect();
        let options = BrokerMessageOptions {
            is_retained: Some(publish.retain),
            settle,
        };

        let message = BrokerMessage::new(BrokerPublication::new(topic, publish.payload), &options);

        self.shared.listeners.each((
            |listener: &(dyn BrokerListener + 'static)| listener.on_message(&message),
            |_panicked| {},
        ));
    }

    // * a message of a lost link is never acknowledged on the next one, nor one settled once its
    // stop's DISCONNECT is asked, which counts until its link ends (spec 15.26)
    fn settled(&mut self, (serial, sequence): (u64, usize)) {
        let shared = Arc::clone(&self.shared);
        let Some(link) = self.link_of(serial) else {
            return;
        };

        if link.is_disconnecting() || !link.acknowledgements.settle(sequence) {
            return;
        }

        link.unsettled = link.unsettled.saturating_sub(1);

        let is_settled = link.unsettled == 0
            && matches!(
                link.phase,
                Phase::Stopping {
                    step: StopStep::Settling,
                    ..
                }
            );

        shared
            .unsettled
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |held| {
                Some(held.saturating_sub(1))
            })
            .ok();
        while let Some(identifier) = link.acknowledgements.next() {
            link.send(write_puback(identifier));
        }

        if is_settled {
            self.disconnect(serial);
        }
    }

    // ── Its publications ─────────────────────────────────────────────────────────────────────

    fn publish(
        &mut self,
        publication: BrokerPublication,
        reply: oneshot::Sender<Result<BrokerPublished, BrokerError>>,
    ) {
        let shared = Arc::clone(&self.shared);
        let key = self.key();
        let owner = self.owner.clone();
        let Some(link) = self.link.as_mut().filter(|link| link.is_up()) else {
            reply.send(Err(shared.not_up())).ok();

            return;
        };
        let name = topic_of(&publication.topic);
        let is_at_most_once = shared.delivery == BrokerDelivery::AtMostOnce;
        let shape = MqttPublishShapeOptions {
            is_at_most_once: Some(is_at_most_once),
            has_life: Some(publication.expires_after.is_some()),
        };

        let bytes = publish_bytes(
            u64::try_from(name.len()).unwrap_or(u64::MAX),
            u64::try_from(publication.payload.len()).unwrap_or(u64::MAX),
            &shape,
        );

        // ! counted before it goes: its broker ends the whole link on one past its bound
        if bytes > u64::from(link.maximum_packet_size) {
            reply
                .send(Err(BrokerError::failed(format!(
                    "a PUBLISH of {}, past its broker's Maximum Packet Size, {}",
                    byte_count_of(bytes),
                    byte_count_of(link.maximum_packet_size)
                ))))
                .ok();

            return;
        }

        if publication
            .signal
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            reply.send(Err(shared.cancelled("a publication"))).ok();

            return;
        }

        let publish = MqttPublish {
            topic: name,
            message_expiry_interval: publication.expires_after.map(seconds_of),
            payload: publication.payload,
            ..MqttPublish::default()
        };

        let serial = link.serial;

        // * taken once its writer wrote it, so that what its connection has not taken stays
        // counted as unsent (spec 15.23); given up before, its link retired, since it may go yet
        if is_at_most_once {
            match write_publish(&publish) {
                Ok(written) => {
                    let watch = publication.signal.map(|signal| {
                        watch((&owner, signal), move |state: &mut Self| {
                            state.publication_given_up((serial, key));
                        })
                    });

                    link.send_at_most_once((
                        written,
                        Unwritten {
                            key,
                            reply,
                            _watch: watch,
                        },
                    ));
                }
                Err(refusal) => {
                    reply
                        .send(Err(BrokerError::failed(refusal.to_string())))
                        .ok();
                }
            }

            return;
        }

        let watch = publication.signal.clone().map(|signal| {
            watch((&owner, signal), move |state: &mut Self| {
                state.publication_given_up((serial, key));
            })
        });
        let queued = link.quota.enqueue(
            (
                key,
                Publication {
                    key,
                    place: 0,
                    publish,
                    reply,
                    _watch: watch,
                },
            ),
            publication.signal.as_ref(),
        );

        match queued {
            Queued::Send(publication) => self.send_publication((serial, publication)),
            Queued::Waiting => {}
            Queued::GivenUp(publication) => {
                publication
                    .reply
                    .send(Err(shared.cancelled("a publication")))
                    .ok();
            }
            Queued::Ended(publication) => {
                publication.reply.send(Err(shared.not_up())).ok();
            }
        }
    }

    // a publication its quota took sent: its PUBLISH of QoS 1 written, its PUBACK awaited
    fn send_publication(&mut self, (serial, mut publication): (u64, Publication)) {
        let Some(link) = self.link_of(serial) else {
            return;
        };
        let Some(identifier) = link.identifier() else {
            publication
                .reply
                .send(Err(BrokerError::failed(
                    "every Packet Identifier of its link awaits an answer",
                )))
                .ok();

            // * what its room hands back sent in its turn, as after a PUBACK, whatever it frees
            let freed = link.quota.release();

            for next in freed {
                self.send_publication((serial, next));
            }

            return;
        };

        publication.publish.packet_identifier = Some(identifier);

        match write_publish(&publication.publish) {
            Ok(written) => {
                link.send(written);
                publication.place = link.placed();
                link.in_flight.insert(identifier, publication);
            }
            Err(refusal) => {
                publication
                    .reply
                    .send(Err(BrokerError::failed(refusal.to_string())))
                    .ok();

                let freed = link.quota.release();

                for next in freed {
                    self.send_publication((serial, next));
                }
            }
        }
    }

    fn pubacked(&mut self, (serial, acknowledgement): (u64, &MqttAcknowledgement)) {
        let id = self.shared.id.clone();
        let Some(link) = self.link_of(serial) else {
            return;
        };
        // * a PUBACK of no publication of its own, a former link's among them, says nothing
        let Some(publication) = link.in_flight.remove(&acknowledgement.packet_identifier) else {
            return;
        };
        // * 0x00, or none, takes it, 0x10 says no subscriber, and 0x80 or more, its table's or not,
        // refuses it; its reader refused any other (spec 15.28)
        let code = acknowledgement.reason_code();
        let outcome = if code >= FIRST_FAILURE {
            Err(BrokerError::denied(format!(
                "the broker of {id} refused a publication, PUBACK {}",
                code_of(code)
            )))
        } else if code == NO_MATCHING_SUBSCRIBERS {
            Ok(BrokerPublished::NoSubscriber)
        } else {
            Ok(BrokerPublished::Taken)
        };

        publication.reply.send(outcome).ok();

        let freed = link.quota.release();

        for next in freed {
            self.send_publication((serial, next));
        }

        self.drained(serial);
    }

    // * a publication that waits on the quota leaves it unsent as its signal is cancelled, its link
    // kept; one that went retires its link, since it may have gone
    fn publication_given_up(&mut self, (serial, key): (u64, u64)) {
        let shared = Arc::clone(&self.shared);
        let Some(link) = self.link_of(serial) else {
            return;
        };

        if let Some(publication) = link.quota.leave(key) {
            publication
                .reply
                .send(Err(shared.cancelled("a publication")))
                .ok();
            self.drained(serial);

            return;
        }

        let sent = link
            .in_flight
            .iter()
            .find(|(_, held)| held.key == key)
            .map(|(identifier, _)| *identifier);

        if let Some(publication) = sent.and_then(|identifier| link.in_flight.remove(&identifier)) {
            publication
                .reply
                .send(Err(shared.cancelled("a publication")))
                .ok();
            self.given_up(serial);

            return;
        }

        let unwritten = link.unwritten.iter().position(|held| held.key == key);

        if let Some(publication) = unwritten.and_then(|index| link.unwritten.remove(index)) {
            publication
                .reply
                .send(Err(shared.cancelled("a publication")))
                .ok();
            self.given_up(serial);
        }
    }

    // its link retired once what it was asked was given up once it may have gone
    fn given_up(&mut self, serial: u64) {
        let reason = BrokerError::failed(format!(
            "the link of {} was retired: what it was asked was given up once it may have gone",
            self.shared.id
        ));

        self.retire((
            serial,
            End {
                reason,
                ending: Ending::Closed,
            },
        ));
    }

    // ── Its subscriptions ────────────────────────────────────────────────────────────────────

    fn subscribe(
        &mut self,
        (topic, options): (Vec<String>, BrokerSubscription),
        reply: oneshot::Sender<Result<(), BrokerError>>,
    ) {
        let shared = Arc::clone(&self.shared);
        let id = &shared.id;
        let record = self.key();
        let owner = self.owner.clone();

        if options.group.is_some() && !shared.groups {
            reply
                .send(Err(BrokerError::Refused(refused(format!(
                    "the adapter of {id} offers no groups"
                )))))
                .ok();

            return;
        }

        let Some(link) = self.link.as_mut().filter(|link| link.is_up()) else {
            reply.send(Err(shared.not_up())).ok();

            return;
        };

        if options.group.is_some() && link.is_shared_refused {
            reply
                .send(Err(BrokerError::failed(format!(
                    "the broker of {id} offers no shared subscription, so no group"
                ))))
                .ok();

            return;
        }

        if options
            .signal
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            reply.send(Err(shared.cancelled("a subscription"))).ok();

            return;
        }

        let key = topic_of(&topic);
        let filter = options
            .group
            .as_ref()
            .map_or_else(|| key.clone(), |group| group_filter_of(group, &topic));
        let Some(identifier) = link.identifier() else {
            reply
                .send(Err(BrokerError::failed(
                    "every Packet Identifier of its link awaits an answer",
                )))
                .ok();

            return;
        };
        let written = match write_subscribe((identifier, &filter)) {
            Ok(written) => written,
            Err(refusal) => {
                reply
                    .send(Err(BrokerError::failed(refusal.to_string())))
                    .ok();

                return;
            }
        };
        let serial = link.serial;
        let watch = options.signal.map(|signal| {
            watch((&owner, signal), move |state: &mut Self| {
                state.subscription_given_up((serial, record));
            })
        });

        // * recorded as its SUBSCRIBE goes, so that a stop before its SUBACK lets it go: its
        // broker, reading the link's packets in their order, installs it before that UNSUBSCRIBE
        link.record(FilterRecord {
            key: key.clone(),
            filter: filter.clone(),
            record,
        });
        link.send(written);

        let place = link.placed();

        link.subscribing.insert(
            identifier,
            Subscribing {
                key,
                place,
                record,
                filter,
                reply: Some(reply),
                watch,
                timer: None,
            },
        );

        // * its SUBACK awaited within its connect timeout, past which it fails, its link kept so
        // that no will goes, and its filter let go at once (spec 15.27)
        let timer = self.after(shared.connect_timeout, move |state| {
            state.suback_timed_out(serial, (identifier, record));
        });

        if let Some(subscribing) = self
            .link_of(serial)
            .and_then(|link| link.subscribing.get_mut(&identifier))
            .filter(|subscribing| subscribing.record == record)
        {
            subscribing.timer = timer;
        }
    }

    // * past its bound: its caller failed, and its filter's UNSUBSCRIBE sent at once, as one asked
    // before that SUBACK, unawaited; its request kept, so that a late SUBACK is read, holding
    // nothing, and its identifier stays taken until it comes or its link ends (spec 15.27)
    fn suback_timed_out(&mut self, serial: u64, (identifier, record): (u16, u64)) {
        let shared = Arc::clone(&self.shared);
        let Some(subscribing) = self
            .link_of(serial)
            .and_then(|link| link.subscribing.get_mut(&identifier))
            .filter(|subscribing| subscribing.record == record && subscribing.reply.is_some())
        else {
            return;
        };
        let (key, filter) = (subscribing.key.clone(), subscribing.filter.clone());

        subscribing.timer = None;
        subscribing.settle(Err(BrokerError::failed(format!(
            "the subscription of {} to {filter} had no SUBACK within {} ms, its connectTimeout",
            shared.id,
            shared.timeout_millis()
        ))));
        self.let_go_past_bound((serial, record), (key, filter));
    }

    // the UNSUBSCRIBE of a subscription past its bound, of its own record and its own filter, so
    // that its UNSUBACK forgets that record alone; no one awaits it, and where it fails too, its
    // filter is kept for its stop
    fn let_go_past_bound(&mut self, (serial, record): (u64, u64), (key, filter): (String, String)) {
        let Some(link) = self.link_of(serial).filter(|link| link.is_up()) else {
            return;
        };
        let Some(identifier) = link.identifier() else {
            return;
        };
        let Ok(written) = write_unsubscribe((identifier, &filter)) else {
            return;
        };

        link.send(written);
        link.unsubscribing.insert(
            identifier,
            Unsubscribing {
                key,
                record: Some(record),
                filter,
                reply: None,
                timer: None,
            },
        );
    }

    fn subacked(&mut self, (serial, acknowledgement): (u64, &MqttAcknowledgement)) {
        let id = self.shared.id.clone();
        let Some(link) = self.link_of(serial) else {
            return;
        };
        let Some(mut subscribing) = link.subscribing.remove(&acknowledgement.packet_identifier)
        else {
            return;
        };

        if link.is_stopping() {
            subscribing.settle(Err(self.shared.stopped()));

            return;
        }

        let code = acknowledgement.reason_code();

        // * a late SUBACK, its bound passed, is read all the same: a grant changes nothing, its
        // UNSUBSCRIBE under way, and a refusal forgets its filter below
        if code == GRANTED_QOS_1 {
            subscribing.settle(Ok(()));

            return;
        }

        // ! kept where its broker may hold it, QoS 0 or 2 granted, which its stop lets go; a code of
        // 0x80 or more, its table's or not, installed nothing (spec 15.27)
        if code >= FIRST_FAILURE {
            link.forget((&subscribing.key, subscribing.record));
        }

        if code == SHARED_SUBSCRIPTIONS_NOT_SUPPORTED {
            link.is_shared_refused = true;
        }

        subscribing.refuse((&id, &code_of(code)));
    }

    // * a subscription given up once its SUBSCRIBE went retires its link
    fn subscription_given_up(&mut self, (serial, record): (u64, u64)) {
        let shared = Arc::clone(&self.shared);
        let Some(link) = self.link_of(serial) else {
            return;
        };
        // ! one its bound failed already is past its caller's signal: its request stays
        let sent = link
            .subscribing
            .iter()
            .find(|(_, held)| held.record == record && held.reply.is_some())
            .map(|(identifier, _)| *identifier);

        if let Some(mut subscribing) =
            sent.and_then(|identifier| link.subscribing.remove(&identifier))
        {
            subscribing.settle(Err(shared.cancelled("a subscription")));
            self.given_up(serial);
        }
    }

    fn unsubscribe(&mut self, topic: &[String], reply: oneshot::Sender<Result<(), BrokerError>>) {
        let shared = Arc::clone(&self.shared);
        let Some(link) = self.link.as_mut().filter(|link| link.is_up()) else {
            reply.send(Err(shared.not_up())).ok();

            return;
        };
        let key = topic_of(topic);
        let record = link.filter_of(&key).map(|held| held.record);
        let filter = link
            .filter_of(&key)
            .map_or_else(|| key.clone(), |held| held.filter.clone());
        let Some(identifier) = link.identifier() else {
            reply
                .send(Err(BrokerError::failed(
                    "every Packet Identifier of its link awaits an answer",
                )))
                .ok();

            return;
        };
        let written = match write_unsubscribe((identifier, &filter)) {
            Ok(written) => written,
            Err(refusal) => {
                reply
                    .send(Err(BrokerError::failed(refusal.to_string())))
                    .ok();

                return;
            }
        };
        let serial = link.serial;

        link.send(written);
        link.unsubscribing.insert(
            identifier,
            Unsubscribing {
                key,
                record,
                filter,
                reply: Some(reply),
                timer: None,
            },
        );

        // * its UNSUBACK awaited within its connect timeout, past which it fails, its link kept so
        // that no will goes, and its filter kept, which its stop lets go (spec 15.27)
        let timer = self.after(shared.connect_timeout, move |state| {
            state.unsuback_timed_out((serial, identifier));
        });

        if let Some(unsubscribing) = self
            .link_of(serial)
            .and_then(|link| link.unsubscribing.get_mut(&identifier))
        {
            unsubscribing.timer = timer;
        }
    }

    fn unsuback_timed_out(&mut self, (serial, identifier): (u64, u16)) {
        let shared = Arc::clone(&self.shared);
        let Some(unsubscribing) = self
            .link_of(serial)
            .and_then(|link| link.unsubscribing.get_mut(&identifier))
        else {
            return;
        };

        // ! its request never given up: a late UNSUBACK is read, which drops its record
        if let Some(reply) = unsubscribing.reply.take() {
            reply
                .send(Err(BrokerError::failed(format!(
                    "the subscription of {} to {} had no UNSUBACK within {} ms, its connectTimeout",
                    shared.id,
                    unsubscribing.filter,
                    shared.timeout_millis()
                ))))
                .ok();
        }
    }

    fn unsubacked(&mut self, (serial, acknowledgement): (u64, &MqttAcknowledgement)) {
        let id = self.shared.id.clone();
        let Some(link) = self.link_of(serial) else {
            return;
        };
        let identifier = acknowledgement.packet_identifier;
        let Some(unsubscribing) = link.unsubscribing.remove(&identifier) else {
            return;
        };

        if let Some(timer) = &unsubscribing.timer {
            timer.cancel();
        }

        // * the UNSUBACK's own code: 0x00, or 0x11 where its broker held none, lets it go, and one
        // of 0x80 or more, its table's or not, refuses it; its reader refused any other (spec 15.27)
        let code = acknowledgement.reason_code();
        let outcome = if code != SUCCESS && code != NO_SUBSCRIPTION_EXISTED {
            Err(BrokerError::failed(format!(
                "the broker of {id} refused to let the subscription to {} go: {}",
                unsubscribing.filter,
                code_of(code)
            )))
        } else {
            // ! the record it let go alone: a SUBSCRIBE asked again meanwhile keeps its own
            if let Some(record) = unsubscribing.record {
                link.forget((&unsubscribing.key, record));
            }

            Ok(())
        };

        if let Some(reply) = unsubscribing.reply {
            reply.send(outcome).ok();
        }

        let is_let_go = if let Phase::Stopping {
            step: StopStep::LettingGo,
            letting_go,
            ..
        } = &mut link.phase
        {
            letting_go.remove(&identifier);
            letting_go.is_empty()
        } else {
            false
        };

        // ! its next turn: a PUBLISH read with its last UNSUBACK is handed on first
        if is_let_go {
            let owner = self.owner.clone();

            owner.offer(Box::new(move |state: &mut Self| state.settling(serial)));
        }
    }

    // ── Its stop ─────────────────────────────────────────────────────────────────────────────

    // * its stop, once: no publication taken from it, and no down told but where a SUBACK or a PUBACK
    // it awaits is lost with its link; what it was handed sent first, what is left failed, each filter
    // let go, what it handed on settled, then its DISCONNECT of 0x00
    fn stop(&mut self, done: oneshot::Sender<()>) {
        let shared = Arc::clone(&self.shared);

        self.starts = self.starts.saturating_add(1);

        // * a start that asks its password, or opens its connection, ends at once, whether or
        // not its provider hears its signal, and the next start links and asks anew
        if let Some((_, ask)) = self.asking.take() {
            ask.cancel();
        }

        let Some(link) = self.link.as_mut() else {
            done.send(()).ok();

            return;
        };
        let serial = link.serial;

        match &mut link.phase {
            Phase::Stopping { replies, .. } => replies.push(done),
            Phase::Connecting { .. } => {
                let reason = BrokerError::failed(format!(
                    "the link of {} ended before its CONNACK: it stopped",
                    shared.id
                ));

                self.retire((
                    serial,
                    End {
                        reason,
                        ending: Ending::Closed,
                    },
                ));
                done.send(()).ok();
            }
            Phase::Linked => {
                shared.linked.fetch_and(!1, Ordering::SeqCst);

                // * one connect timeout from its call: what it was handed, its UNSUBACKs, then the
                // settle of what it handed on
                link.phase = Phase::Stopping {
                    replies: vec![done],
                    step: StopStep::Draining,
                    timer: None,
                    letting_go: HashSet::new(),
                };

                let timer = self.after(shared.connect_timeout, move |state| {
                    state.stop_timed_out(serial);
                });

                if let Some(Phase::Stopping { timer: held, .. }) =
                    self.link_of(serial).map(|link| &mut link.phase)
                {
                    *held = timer;
                }

                self.drained(serial);
            }
        }
    }

    // * what it was handed to publish before its stop, sent and answered first: once nothing waits
    // on the quota and every PUBACK came, each filter is let go (spec 15.24)
    fn drained(&mut self, serial: u64) {
        let Some(link) = self.link_of(serial) else {
            return;
        };

        if matches!(
            link.phase,
            Phase::Stopping {
                step: StopStep::Draining,
                ..
            }
        ) && link.quota.is_drained()
        {
            self.let_go(serial);
        }
    }

    // its connect timeout passed: what it was handed and has not gone failed, each filter let go
    // all the same, then its DISCONNECT
    fn stop_timed_out(&mut self, serial: u64) {
        let Some(step) = self.link_of(serial).and_then(|link| match link.phase {
            Phase::Stopping { step, .. } => Some(step),
            Phase::Connecting { .. } | Phase::Linked => None,
        }) else {
            return;
        };

        if step == StopStep::Draining {
            self.let_go(serial);
        }

        if let Some(Phase::Stopping {
            step: StopStep::LettingGo | StopStep::Settling,
            ..
        }) = self.link_of(serial).map(|link| &link.phase)
        {
            self.disconnect(serial);
        }
    }

    // * each filter its link asked or holds let go, one UNSUBSCRIBE each, all sent at once, after
    // what was failed that has not gone: settles once every UNSUBACK came, whatever its code, its
    // link ended, or its connect timeout passed (spec 15.26, 15.27)
    fn let_go(&mut self, serial: u64) {
        let stopped = self.shared.stopped();
        let Some(link) = self.link_of(serial) else {
            return;
        };

        for publication in link.quota.end() {
            publication.reply.send(Err(stopped.clone())).ok();
        }

        for (_, publication) in link.in_flight.drain() {
            publication.reply.send(Err(stopped.clone())).ok();
        }

        for unsubscribing in link.unsubscribing.values_mut() {
            if let Some(reply) = unsubscribing.reply.take() {
                reply.send(Err(stopped.clone())).ok();
            }
        }

        // ! one filter a packet: one UNSUBSCRIBE of them all may pass its CONNACK's Maximum Packet
        // Size, which its broker ends the link for, its will published
        let mut filters: Vec<String> = Vec::new();

        for held in &link.filters {
            if !filters.contains(&held.filter) {
                filters.push(held.filter.clone());
            }
        }

        let mut letting_go = HashSet::new();

        for filter in filters {
            let Some(identifier) = link.identifier() else {
                break;
            };

            if let Ok(written) = write_unsubscribe((identifier, &filter)) {
                link.send(written);
                link.unsubscribing.insert(
                    identifier,
                    Unsubscribing {
                        key: filter.clone(),
                        record: None,
                        filter,
                        reply: None,
                        timer: None,
                    },
                );
                letting_go.insert(identifier);
            }
        }

        let is_none = letting_go.is_empty();

        if let Phase::Stopping {
            step,
            letting_go: held,
            ..
        } = &mut link.phase
        {
            *step = StopStep::LettingGo;
            *held = letting_go;
        }

        if is_none {
            self.settling(serial);
        }
    }

    // * what it handed on settled before its DISCONNECT, within the bound of its call
    fn settling(&mut self, serial: u64) {
        // ! its stop's first bound can pass before the turn its last UNSUBACK posted, which would
        // send a second DISCONNECT
        let Some(link) = self.link_of(serial).filter(|link| !link.is_disconnecting()) else {
            return;
        };

        if link.unsettled == 0 {
            self.disconnect(serial);

            return;
        }

        if let Phase::Stopping { step, .. } = &mut link.phase {
            *step = StopStep::Settling;
        }
    }

    // * its DISCONNECT of 0x00, so that no will goes, and its close, within a connect timeout of its
    // own: past it, its network connection ended at once
    fn disconnect(&mut self, serial: u64) {
        let timeout = self.shared.connect_timeout;
        let stopped = self.shared.stopped();
        let Some(link) = self.link_of(serial) else {
            return;
        };

        if let Phase::Stopping { step, timer, .. } = &mut link.phase {
            if *step == StopStep::Disconnecting {
                return;
            }

            *step = StopStep::Disconnecting;

            if let Some(timer) = timer.take() {
                timer.cancel();
            }
        }

        for (_, mut subscribing) in link.subscribing.drain() {
            subscribing.settle(Err(stopped.clone()));
        }

        // * nothing is settled once its DISCONNECT is asked: a message unsettled by now never has its
        // PUBACK, and those settled behind it go
        for identifier in link.acknowledgements.settled() {
            link.send(write_puback(identifier));
        }

        // * over a WebSocket, its close of 1000 behind its DISCONNECT, then its broker's close
        // and end awaited (RFC 6455 §7.1.1); over TCP, its writing ended, then its broker's end
        link.outgoing
            .send(Outgoing::Packet {
                packet: write_disconnect(),
                written: Written::Disconnect(Arc::clone(&link.disconnect_written)),
            })
            .ok();

        if let Some(handshake) = link.websocket.as_mut() {
            link.outgoing.send(Outgoing::Close(normal_closure())).ok();
            handshake.close = OwnClose::Queued;
        } else {
            link.outgoing.send(Outgoing::Shutdown).ok();
        }

        let timer = self.after(timeout, move |state| state.disconnect_timed_out(serial));

        if let Some(Phase::Stopping { timer: held, .. }) =
            self.link_of(serial).map(|link| &mut link.phase)
        {
            *held = timer;
        }
    }

    // * its DISCONNECT's connect timeout passed: its connection ended, its DISCONNECT written or not
    fn disconnect_timed_out(&mut self, serial: u64) {
        let stopped = self.shared.stopped();

        if self.link_of(serial).is_none_or(|link| !link.is_stopping()) {
            return;
        }

        self.retire((
            serial,
            End {
                reason: stopped,
                ending: Ending::Ended,
            },
        ));
    }

    // * its writer wrote its stop's DISCONNECT: its close bound armed, over both transports, and
    // nowhere else (spec 15.26)
    fn disconnect_went(&mut self, serial: u64) {
        if self.link_of(serial).is_none() {
            return;
        }

        let timer = self.after(MQTT_CLOSE_TIMEOUT, move |state| {
            state.close_timed_out(serial);
        });

        if let Some(link) = self.link_of(serial) {
            link.close_timer = timer;
        }
    }

    // its writer wrote its close, its bound running since its DISCONNECT's write
    fn close_written(&mut self, serial: u64) {
        if let Some(handshake) = self
            .link_of(serial)
            .and_then(|link| link.websocket.as_mut())
        {
            handshake.close = OwnClose::Written;
        }
    }

    // * its close bound passed: its connection ended, no reset, and its stop settled where it waits
    fn close_timed_out(&mut self, serial: u64) {
        if self.link_of(serial).is_none() {
            self.let_close(serial);

            return;
        }

        let stopped = self.shared.stopped();

        self.retire((
            serial,
            End {
                reason: stopped,
                ending: Ending::Ended,
            },
        ));
    }

    // its writer ended its writing, one of its tasks done: its stop reads on to its broker's end
    fn closed(&mut self, serial: u64) {
        if let Some(closing) = self.closing.get_mut(&serial) {
            closing.out.is_written = true;

            if closing.out.is_whole() {
                self.let_close(serial);
            }

            return;
        }

        if let Some(link) = self.link_of(serial) {
            link.out.is_written = true;
        }
    }

    // over a WebSocket, a ping read before the broker's close is owed its pong
    fn pinged(&mut self, (serial, payload): (u64, Bytes)) {
        if let Some(closing) = self.closing.get(&serial) {
            closing.outgoing.send(Outgoing::Pong(payload)).ok();
        } else if let Some(link) = self.link_of(serial) {
            link.outgoing.send(Outgoing::Pong(payload)).ok();
        }
    }

    // * over a WebSocket, its broker's close: the answer of its own close, its writing then ended;
    // or its link lost as it is read, as `lost` words it, its down told once, and its close echoed
    // once what was written went (RFC 6455 §5.5.1, §7.1.3)
    fn closed_by_its_broker(&mut self, (serial, body): (u64, Bytes)) {
        if let Some(closing) = self.closing.get(&serial) {
            closing.outgoing.send(Outgoing::Shutdown).ok();

            return;
        }

        let Some(link) = self.link_of(serial) else {
            return;
        };

        // ! its stop's close of 1000, already handed to its writer, is the one close; its stop's
        // DISCONNECT unwritten, its link is lost, and the stop with it
        if link.is_closing() && link.disconnect_written.load(Ordering::SeqCst) {
            link.outgoing.send(Outgoing::Shutdown).ok();

            return;
        }

        let reason = self.lost_for("its broker closed its WebSocket");

        self.retire((
            serial,
            End {
                reason,
                ending: Ending::Answered(echo_of(&body)),
            },
        ));
    }

    // what a link lost for `why` fails what it awaits with
    fn lost_for(&self, why: &str) -> BrokerError {
        let id = &self.shared.id;
        let is_connecting = self
            .link
            .as_ref()
            .is_some_and(|link| matches!(link.phase, Phase::Connecting { .. }));

        BrokerError::failed(if is_connecting {
            format!("the link of {id} ended before its CONNACK: {why}")
        } else {
            format!("the link of {id} went down: {why}")
        })
    }

    // its reader ended, its connection ended or a read failed: a closing handshake's end, its
    // writing ended once its close went, or its link lost
    fn lost(&mut self, (serial, why): (u64, String)) {
        if let Some(closing) = self.closing.get_mut(&serial) {
            closing.out.is_read = true;
            closing.outgoing.send(Outgoing::Shutdown).ok();

            if closing.out.is_whole() {
                self.let_close(serial);
            }

            return;
        }

        if let Some(link) = self.link_of(serial) {
            link.out.is_read = true;
        }

        self.went_down((serial, why));
    }

    // its writer failed a write: a closing handshake's writing done, or its link lost
    fn write_failed(&mut self, (serial, why): (u64, String)) {
        if let Some(closing) = self.closing.get_mut(&serial) {
            closing.out.is_written = true;

            if closing.out.is_whole() {
                self.let_close(serial);
            }

            return;
        }

        if let Some(link) = self.link_of(serial) {
            link.out.is_written = true;
        }

        self.went_down((serial, why));
    }

    // * its link lost: once, as its network connection ends; a stop's end once its DISCONNECT went
    fn went_down(&mut self, (serial, why): (u64, String)) {
        let reason = self.lost_for(&why);
        // * its broker closing once it read its DISCONNECT is a clean end
        let is_disconnecting = self
            .link_of(serial)
            .is_some_and(|link| link.is_disconnecting());
        let ending = if is_disconnecting {
            Ending::Closed
        } else {
            Ending::Ended
        };

        self.retire((serial, End { reason, ending }));
    }

    // * an incarnation ended: its down told once, where it was up, then what it awaits failed,
    // what it holds let go, its connection closed, its stops told they settled
    fn retire(&mut self, (serial, end): (u64, End)) {
        if self.link.as_ref().is_none_or(|link| link.serial != serial) {
            return;
        }

        let Some(mut link) = self.link.take() else {
            return;
        };
        let shared = Arc::clone(&self.shared);
        let tell_loss = link.is_up()
            || (link.is_stopping()
                && !link.is_disconnecting()
                && (!link.in_flight.is_empty()
                    || link.subscribing.values().any(|held| held.reply.is_some())));
        let End { reason, ending } = end;
        // * a loss its stop does not tell fails nothing in its own words: what is left fails as that
        // stop does (spec 15.24)
        let reason = if link.is_stopping() && !tell_loss {
            shared.stopped()
        } else {
            reason
        };

        self.identifiers = link.next_identifier;

        link.closing.cancel();

        shared.linked.fetch_and(!1, Ordering::SeqCst);
        shared.unsettled.store(0, Ordering::SeqCst);

        if let Some(timer) = link.keep_alive_timer.take() {
            timer.cancel();
        }

        // ! told before what it awaits fails with it: a listener hears the loss first, so that a
        // publication failed by it is never taken for its broker's refusal (spec 15.21)
        if tell_loss {
            let down = BrokerDown::new(link.is_taken_over);

            shared.listeners.each((
                |listener: &(dyn BrokerListener + 'static)| listener.on_down(down),
                |_panicked| {},
            ));
        }

        let stops = match core::mem::replace(&mut link.phase, Phase::Linked) {
            Phase::Connecting {
                reply,
                timer,
                watch,
            } => {
                if let Some(timer) = timer {
                    timer.cancel();
                }

                drop(watch);
                reply.settle(Err(reason.clone()));

                Vec::new()
            }
            Phase::Stopping { replies, timer, .. } => {
                if let Some(timer) = timer {
                    timer.cancel();
                }

                replies
            }
            Phase::Linked => Vec::new(),
        };

        for publication in link.quota.end() {
            publication.reply.send(Err(reason.clone())).ok();
        }

        for (_, publication) in link.in_flight.drain() {
            publication.reply.send(Err(reason.clone())).ok();
        }

        for publication in link.unwritten.drain(..) {
            publication.reply.send(Err(reason.clone())).ok();
        }

        for (_, mut subscribing) in link.subscribing.drain() {
            subscribing.settle(Err(reason.clone()));
        }

        for (_, unsubscribing) in link.unsubscribing.drain() {
            if let Some(timer) = unsubscribing.timer {
                timer.cancel();
            }

            if let Some(reply) = unsubscribing.reply {
                reply.send(Err(reason.clone())).ok();
            }
        }

        self.end_connection((serial, &mut link), ending);
        link.ended.cancel();
        self.release(serial);

        for reply in stops {
            reply.send(()).ok();
        }
    }

    // its owner, held while its link stops
    fn hold(&mut self, held: Owner<Self>) {
        if let Some(link) = self.link.as_ref().filter(|link| link.is_stopping()) {
            self.held = Some((link.serial, held));
        }
    }

    // its owner held no longer once the connection of the link it was held for ended
    // ! that link's alone, or a later one would hold its own owner
    fn release(&mut self, serial: u64) {
        if !self.closing.contains_key(&serial) {
            self.held.take_if(|(held, _)| *held == serial);
        }
    }

    // a retired connection's handles let go, both its tasks ended or its bound passed
    fn let_close(&mut self, serial: u64) {
        self.closing.remove(&serial);
        self.release(serial);
    }

    // its connection ended as `ending` says: at once, or, over a WebSocket, its close queued and its
    // closing handshake run on
    fn end_connection(&mut self, (serial, link): (u64, &mut Link), ending: Ending) {
        let is_answer = matches!(ending, Ending::Answered(_));
        let is_refused = matches!(ending, Ending::Refused);

        if is_refused {
            link.outgoing
                .send(Outgoing::Last(write_protocol_error()))
                .ok();
        }

        let body = match ending {
            Ending::Ended => None,
            Ending::Answered(body) => Some(body),
            Ending::Closed | Ending::Refused => Some(normal_closure()),
        };

        match (body, link.websocket.as_ref()) {
            (Some(body), Some(handshake)) => {
                if handshake.close == OwnClose::Open {
                    link.outgoing.send(Outgoing::Close(body)).ok();
                }
            }
            (Some(_), None) if is_refused => {
                link.outgoing.send(Outgoing::Shutdown).ok();
            }
            // ! over TCP every other end is at once: an end of its writing would wait behind a write
            // its broker does not read, its connection held with no bound
            (_, _) => {
                link.aborted.cancel();

                return;
            }
        }

        // * both closes passed once its answer went, or its broker's end read: its writing ended
        // once its close went (RFC 6455 §7.1.1)
        if is_answer || link.out.is_read {
            link.outgoing.send(Outgoing::Shutdown).ok();
        }

        if link.out.is_whole() {
            link.aborted.cancel();

            return;
        }

        let timer = link.close_timer.take().or_else(|| {
            self.after(MQTT_CLOSE_TIMEOUT, move |state| {
                state.close_timed_out(serial);
            })
        });

        self.closing.insert(
            serial,
            Closing {
                outgoing: link.outgoing.clone(),
                ended: core::mem::take(&mut link.ended),
                aborted: link.aborted.clone(),
                timer,
                out: link.out,
            },
        );
    }
}

#[cfg(test)]
mod stop_tests;
