//! What a router takes and gives: a connection's handle, its limits, a call's options, a call's
//! session, a result, an answer, what a transport hands it, and what it tells.

use core::fmt;
use core::future::Future;
use core::net::IpAddr;
use core::pin::Pin;
use core::time::Duration;
use std::collections::{BTreeMap, BTreeSet};
use std::error::Error;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::debug::metrics::ProcedureSeries;
use crate::envelope::constants::CredentialScheme;
use crate::envelope::{FailureRecord, MAXIMUM_DETAIL_BYTES, MAXIMUM_ENVELOPE_BYTES, ResultHeader};
use crate::failures::errors::{CallError, ProgrammerError, ReadyStateError};
use crate::failures::failure::{Failure, ProcedureAddress, byte_count_of};
use crate::notifications::NotificationKey;
use crate::router::client::NotificationLike;
use crate::runtime::duration::{LONGEST_TIMER, hold_finite};
use crate::runtime::lock::locked;
use crate::screening::trusted_proxies::ip_text_of;
use crate::service::identity::Procedure;

#[cfg(test)]
mod tests;

/// A future of Bead's, boxed, as an application's callback gives one.
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// Who a request came from, as a router names the connection: `server` on a client's; on a
/// server's, the handle its transport drew.
pub type ConnectionHandle = Arc<str>;

/// A call's place: the connection it is on, and its call id there.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct CallAddress {
    /// Its connection.
    pub connection_handle: ConnectionHandle,
    /// Its call id.
    pub call_id: u32,
}

/// How much a router reads, writes and holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct RouterLimits {
    /// The bytes the transfers the router receives reserve together: each transfer's whole total,
    /// from its admission until its payload is whole or it ends. An opening it cannot hold waits for
    /// it, in the order the openings came, for half of the transfer's inactivity at most.
    pub buffered_bytes_budget: u64,
    /// A chunk's envelope, its header included, in bytes.
    pub chunk_bytes: u64,
    /// The calls a connection's peer has this side answer at once, and this side has wait.
    pub maximum_answering_calls: u64,
    /// The runs of bytes apart one transfer received may hold before it is whole.
    pub maximum_chunk_runs: u64,
    /// A failure's detail, in bytes, cut at a character's boundary.
    pub maximum_detail_bytes: u64,
    /// A whole envelope, its header included, in bytes.
    pub maximum_envelope_bytes: u64,
    /// A whole payload, in bytes, sent in one envelope or as a transfer.
    pub maximum_payload_bytes: u64,
    /// The transfers a connection receives at once; 0 sends and takes none.
    pub maximum_transfers: u64,
    /// How long a transfer waits for its next chunk or credit before it stalls; half of it,
    /// rounded down to the millisecond, how long an opening waits for the budget.
    pub transfer_inactivity_timeout: Duration,
    /// How far past the bytes it received, contiguous, a receiver lets its sender send.
    pub window_bytes: u64,
}

/// A router's limits as its options give them: each left out, the default.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct RouterLimitsOptions {
    /// See [`RouterLimits::buffered_bytes_budget`].
    pub buffered_bytes_budget: Option<u64>,
    /// See [`RouterLimits::chunk_bytes`].
    pub chunk_bytes: Option<u64>,
    /// See [`RouterLimits::maximum_answering_calls`].
    pub maximum_answering_calls: Option<u64>,
    /// See [`RouterLimits::maximum_chunk_runs`].
    pub maximum_chunk_runs: Option<u64>,
    /// See [`RouterLimits::maximum_detail_bytes`].
    pub maximum_detail_bytes: Option<u64>,
    /// See [`RouterLimits::maximum_envelope_bytes`].
    pub maximum_envelope_bytes: Option<u64>,
    /// See [`RouterLimits::maximum_payload_bytes`].
    pub maximum_payload_bytes: Option<u64>,
    /// See [`RouterLimits::maximum_transfers`].
    pub maximum_transfers: Option<u64>,
    /// See [`RouterLimits::transfer_inactivity_timeout`].
    pub transfer_inactivity_timeout: Option<Duration>,
    /// See [`RouterLimits::window_bytes`].
    pub window_bytes: Option<u64>,
}

/// How much a router reads, writes and holds when its options say nothing.
pub const LIMIT_DEFAULTS: RouterLimits = RouterLimits {
    buffered_bytes_budget: 268_435_456,
    chunk_bytes: 1_048_576,
    maximum_answering_calls: 64,
    maximum_chunk_runs: 1_024,
    maximum_detail_bytes: 1_024,
    maximum_envelope_bytes: 16_778_240,
    maximum_payload_bytes: 16_777_216,
    maximum_transfers: 4,
    transfer_inactivity_timeout: Duration::from_secs(30),
    window_bytes: 4_194_304,
};

// spec 12.2's ranges: an envelope's and a chunk's floor, and the ceilings
const ENVELOPE_FLOOR: u64 = 64;
const BYTE_CEILING: u64 = 1_073_741_823;
const COUNT_CEILING: u64 = 2_147_483_647;
const BUDGET_CEILING: u64 = 9_007_199_254_740_991;
const DETAIL_CEILING: u64 = 16_777_215;

const _: () = {
    assert!(
        MAXIMUM_DETAIL_BYTES == 1_024,
        "the detail's default is the limits'"
    );
    assert!(
        MAXIMUM_ENVELOPE_BYTES == 16_778_240,
        "the envelope's default is the limits'"
    );
};

// each whole-number limit's floor and ceiling, in spec 12.2's order
fn limit_ranges(limits: &RouterLimits) -> [(&str, u64, u64, u64); 9] {
    [
        (
            "bufferedBytesBudget",
            limits.buffered_bytes_budget,
            1,
            BUDGET_CEILING,
        ),
        (
            "chunkBytes",
            limits.chunk_bytes,
            ENVELOPE_FLOOR,
            BYTE_CEILING,
        ),
        (
            "maximumAnsweringCalls",
            limits.maximum_answering_calls,
            1,
            COUNT_CEILING,
        ),
        (
            "maximumChunkRuns",
            limits.maximum_chunk_runs,
            1,
            COUNT_CEILING,
        ),
        (
            "maximumDetailBytes",
            limits.maximum_detail_bytes,
            0,
            DETAIL_CEILING,
        ),
        (
            "maximumEnvelopeBytes",
            limits.maximum_envelope_bytes,
            ENVELOPE_FLOOR,
            BYTE_CEILING,
        ),
        (
            "maximumPayloadBytes",
            limits.maximum_payload_bytes,
            1,
            BYTE_CEILING,
        ),
        (
            "maximumTransfers",
            limits.maximum_transfers,
            0,
            COUNT_CEILING,
        ),
        ("windowBytes", limits.window_bytes, 128, COUNT_CEILING),
    ]
}

/// `given` over [`LIMIT_DEFAULTS`], where it says nothing.
///
/// # Errors
///
/// A [`ProgrammerError`] for the first limit outside its range in spec 12.2's order, then for
/// limits that do not hold together, then for a transfer's inactivity spec 1.4 refuses, held rounded.
pub fn limits_of(given: &RouterLimitsOptions) -> Result<RouterLimits, ProgrammerError> {
    let defaults = LIMIT_DEFAULTS;
    let limits = RouterLimits {
        buffered_bytes_budget: given
            .buffered_bytes_budget
            .unwrap_or(defaults.buffered_bytes_budget),
        chunk_bytes: given.chunk_bytes.unwrap_or(defaults.chunk_bytes),
        maximum_answering_calls: given
            .maximum_answering_calls
            .unwrap_or(defaults.maximum_answering_calls),
        maximum_chunk_runs: given
            .maximum_chunk_runs
            .unwrap_or(defaults.maximum_chunk_runs),
        maximum_detail_bytes: given
            .maximum_detail_bytes
            .unwrap_or(defaults.maximum_detail_bytes),
        maximum_envelope_bytes: given
            .maximum_envelope_bytes
            .unwrap_or(defaults.maximum_envelope_bytes),
        maximum_payload_bytes: given
            .maximum_payload_bytes
            .unwrap_or(defaults.maximum_payload_bytes),
        maximum_transfers: given
            .maximum_transfers
            .unwrap_or(defaults.maximum_transfers),
        transfer_inactivity_timeout: given
            .transfer_inactivity_timeout
            .unwrap_or(defaults.transfer_inactivity_timeout),
        window_bytes: given.window_bytes.unwrap_or(defaults.window_bytes),
    };

    for (name, value, minimum, maximum) in limit_ranges(&limits) {
        if value < minimum || value > maximum {
            return Err(ProgrammerError::new(format!(
                "{name} is a whole number from {minimum} to {maximum}, not {value}"
            )));
        }
    }

    let rules: [(bool, &str); 3] = [
        (
            limits.chunk_bytes <= limits.maximum_envelope_bytes,
            "a chunk's envelope is an envelope at most",
        ),
        (
            limits.window_bytes >= limits.chunk_bytes.saturating_mul(2),
            "a window holds two chunks at least, so a sender waits for no credit it is owed",
        ),
        (
            limits.maximum_payload_bytes <= limits.buffered_bytes_budget,
            "a payload fits in the budget of the transfers received",
        ),
    ];

    if let Some((_, rule)) = rules.iter().find(|(holds, _)| !holds) {
        return Err(ProgrammerError::new(format!(
            "the router's limits do not hold together: {rule}"
        )));
    }

    // never, refused: a silent transfer stalls in time, and the call id it keeps reserved goes free
    Ok(RouterLimits {
        transfer_inactivity_timeout: hold_finite(
            "a transfer's inactivity",
            limits.transfer_inactivity_timeout,
        )?,
        ..limits
    })
}

/// A router's limits over a transport that carries each envelope whole and no transfer.
///
/// No transfer either way, a payload up to what one envelope holds, and a window the limits'
/// rules want and nothing reads.
///
/// # Errors
///
/// A [`ProgrammerError`] for a transfer asked for, then for an envelope outside its range,
/// before the chunk and the window are derived.
pub fn whole_envelope_limits_of(
    limits: &RouterLimitsOptions,
) -> Result<RouterLimitsOptions, ProgrammerError> {
    let maximum_envelope_bytes = limits
        .maximum_envelope_bytes
        .unwrap_or(LIMIT_DEFAULTS.maximum_envelope_bytes);
    let maximum_transfers = limits.maximum_transfers.unwrap_or(0);

    if maximum_transfers != 0 {
        return Err(ProgrammerError::new(format!(
            "a transport of whole envelopes carries no transfer: maximumTransfers is 0, not {maximum_transfers}"
        )));
    }

    // before the chunk and the window are set from it (spec 15.11)
    if !(ENVELOPE_FLOOR..=BYTE_CEILING).contains(&maximum_envelope_bytes) {
        return Err(ProgrammerError::new(format!(
            "maximumEnvelopeBytes is a whole number from {ENVELOPE_FLOOR} to {BYTE_CEILING}, not {maximum_envelope_bytes}"
        )));
    }

    let mut whole = limits.clone();

    whole.chunk_bytes = Some(maximum_envelope_bytes);
    whole.maximum_envelope_bytes = Some(maximum_envelope_bytes);
    whole.maximum_transfers = Some(0);
    whole.window_bytes = Some(maximum_envelope_bytes.saturating_mul(2));

    Ok(whole)
}

/// What a router holds of each connection that its turns have not taken yet (spec 15.12).
///
/// Past either bound it pauses the connection, and resumes it once both counts are at half their
/// bound or below (decision 0046). A side's own, announced to no one, unlike the limits of
/// [`RouterLimits`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct IntakeLimits {
    /// The envelopes one connection's transport handed its router that no turn of it took yet.
    pub maximum_untaken_envelopes: u64,
    /// Their bytes.
    pub maximum_untaken_bytes: u64,
}

/// What a router holds of each connection untaken when its options say nothing: 64 envelopes, and
/// 1 MiB of them.
pub const INTAKE_DEFAULTS: IntakeLimits = IntakeLimits {
    maximum_untaken_envelopes: 64,
    maximum_untaken_bytes: 1_048_576,
};

/// A router's intake limits as its options give them: each left out, the default.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct IntakeLimitsOptions {
    /// See [`IntakeLimits::maximum_untaken_envelopes`].
    pub maximum_untaken_envelopes: Option<u64>,
    /// See [`IntakeLimits::maximum_untaken_bytes`].
    pub maximum_untaken_bytes: Option<u64>,
}

/// `options` over [`INTAKE_DEFAULTS`], where they say nothing.
///
/// # Errors
///
/// A [`ProgrammerError`] for a bound below 1.
pub(crate) fn intake_limits_of(
    options: &IntakeLimitsOptions,
) -> Result<IntakeLimits, ProgrammerError> {
    let limits = IntakeLimits {
        maximum_untaken_envelopes: options
            .maximum_untaken_envelopes
            .unwrap_or(INTAKE_DEFAULTS.maximum_untaken_envelopes),
        maximum_untaken_bytes: options
            .maximum_untaken_bytes
            .unwrap_or(INTAKE_DEFAULTS.maximum_untaken_bytes),
    };

    for (name, value) in [
        ("maximumUntakenEnvelopes", limits.maximum_untaken_envelopes),
        ("maximumUntakenBytes", limits.maximum_untaken_bytes),
    ] {
        if value < 1 {
            return Err(ProgrammerError::new(format!(
                "{name} is a whole number above 0, not {value}"
            )));
        }
    }

    Ok(limits)
}

/// A credential's session's identifier (spec 13.10): its claim, whatever scheme gave it.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[non_exhaustive]
pub enum SessionIdentifier {
    /// The `id` an `ELSEWHERE`'s verifier gives.
    Id {
        /// Its id.
        id: String,
    },
    /// A token's `iss` with its `sid`, a `JWT`'s or an access token's.
    Sid {
        /// Its issuer.
        issuer: String,
        /// Its `sid`.
        sid: String,
    },
    /// A token's `iss` with its `sub`, a `JWT`'s or an access token's.
    Sub {
        /// Its issuer.
        issuer: String,
        /// Its `sub`.
        sub: String,
    },
}

impl SessionIdentifier {
    /// The key a session is held under, per connection (spec 11.3, 13.10): two keys are one exactly
    /// when the identifiers are one, octet for octet.
    #[must_use]
    pub fn key(&self) -> String {
        let written = match self {
            Self::Id { id } => {
                serde_json::json!(["id", id])
            }
            Self::Sid { issuer, sid } => {
                serde_json::json!(["sid", issuer, sid])
            }
            Self::Sub { issuer, sub } => {
                serde_json::json!(["sub", issuer, sub])
            }
        };

        written.to_string()
    }
}

/// The key a session is held under: empty for a connection's session.
#[must_use]
pub fn session_key_of(identifier: Option<&SessionIdentifier>) -> String {
    identifier.map_or_default(SessionIdentifier::key)
}

/// The session a call runs in, its credential resolved (spec 13.1).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
#[non_exhaustive]
pub struct CallSession {
    /// What the session holds: a connection's session's data, a `JWT`'s claims set, or what an
    /// `ELSEWHERE`'s verifier gave.
    pub data: Option<Value>,
    /// A credential's session's end, in whole milliseconds since the epoch (spec 13.10).
    pub end: Option<i64>,
    /// A credential's session's identifier; none for a connection's session.
    pub identifier: Option<SessionIdentifier>,
}

/// What a call presented for a credential's session (spec 13.10).
#[derive(Debug, Clone)]
pub(crate) struct PresentedSession {
    /// The session the call runs in, its data the credential's own.
    pub(crate) session: Arc<CallSession>,
    /// The credential's own end, which may be sooner than that of the session the call runs in.
    pub(crate) own_end: Option<i64>,
    /// Its request's place in the order its router took them.
    pub(crate) number: u64,
    /// Whether its connection authenticated with it (spec 13.13).
    pub(crate) is_authentication: bool,
    /// The `sub` its connection learned first, which a later token that gives none leaves.
    pub(crate) learned_sub: Option<Arc<str>>,
}

impl PresentedSession {
    /// The key its session is held under on its connection. ! The one its connection authenticated
    /// is its connection's, whatever its identifier: it bounds what no call's own credential does,
    /// whenever it was subscribed (spec 13.13).
    pub(crate) fn key(&self) -> String {
        if self.is_authentication {
            String::new()
        } else {
            session_key_of(self.session.identifier.as_ref())
        }
    }

    /// The issuer that names it; none for an `ELSEWHERE`'s verifier's `id`.
    pub(crate) fn issuer(&self) -> Option<&str> {
        match self.session.identifier.as_ref()? {
            SessionIdentifier::Sid { issuer, .. } | SessionIdentifier::Sub { issuer, .. } => {
                Some(issuer)
            }
            SessionIdentifier::Id { .. } => None,
        }
    }

    // the `sub` it claims, whatever its identifier is made of
    pub(crate) fn sub(&self) -> Option<&str> {
        if self.learned_sub.is_some() {
            return self.learned_sub.as_deref();
        }

        if let SessionIdentifier::Sub { sub, .. } = self.session.identifier.as_ref()? {
            return Some(sub);
        }

        self.issuer()?;
        self.session.data.as_ref()?.get("sub")?.as_str()
    }

    /// Whether `identifier` names its session: one that names a `sub` names every session of that
    /// issuer and `sub`, whatever its `sid` (spec 13.10).
    pub(crate) fn is_named_by(&self, identifier: &SessionIdentifier) -> bool {
        if let SessionIdentifier::Sub { issuer, sub } = identifier
            && self.issuer() == Some(issuer)
            && self.sub() == Some(sub)
        {
            return true;
        }

        self.session.identifier.as_ref() == Some(identifier)
    }

    /// Whether two are one person's: their issuer and `sub`, or their identifier with no `sub`.
    pub(crate) fn is_same_person(&self, other: &Self) -> bool {
        match (self.sub(), other.sub()) {
            (Some(sub), Some(named)) => sub == named && self.issuer() == other.issuer(),
            _ => self.session.identifier == other.session.identifier,
        }
    }
}

/// The credential a call presents, among its options.
#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum RequestCredential {
    /// None, whatever the default.
    None,
    /// The session its router learned.
    Opaque,
    /// A `JWT`, its token.
    Jwt(String),
    /// An `ELSEWHERE`: what its transport carries beside the request.
    Elsewhere(String),
}

impl fmt::Debug for RequestCredential {
    // ! a bearer credential is never written out: its scheme alone
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let scheme = match self {
            Self::None => CredentialScheme::NONE,
            Self::Opaque => CredentialScheme::OPAQUE,
            Self::Jwt(_) => CredentialScheme::JWT,
            Self::Elsewhere(_) => CredentialScheme::ELSEWHERE,
        };

        write!(formatter, "RequestCredential({scheme})")
    }
}

/// A call's signal: cancelled when the call ends before its answer, saying why.
#[derive(Debug, Clone, Default)]
pub struct Signal {
    token: CancellationToken,
    reason: Arc<Mutex<Option<SignalReason>>>,
}

/// Why a call's signal was aborted.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum SignalReason {
    /// Its requester cancelled it.
    Cancelled,
    /// Its connection closed, or its router was disposed, saying why.
    Disconnected(String),
}

impl Signal {
    /// A signal not aborted.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Aborts it, saying why: the first reason stands.
    pub fn abort(&self, reason: SignalReason) {
        {
            let mut held = locked(&self.reason);

            if held.is_none() {
                *held = Some(reason);
            }
        }

        self.token.cancel();
    }

    /// Whether it was aborted.
    #[must_use]
    pub fn is_aborted(&self) -> bool {
        self.token.is_cancelled()
    }

    /// Why it was aborted.
    #[must_use]
    pub fn reason(&self) -> Option<SignalReason> {
        locked(&self.reason).clone()
    }

    /// The token it cancels.
    #[must_use]
    pub fn token(&self) -> &CancellationToken {
        &self.token
    }
}

/// A request's options, with its manager's defaults applied.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct ResolvedRequestOptions {
    /// The call's timeout, held; [`crate::NEVER`] waits on.
    pub timeout: Duration,
    /// What the request is for behind the peer; the peer itself when none.
    pub destination_id: Option<u32>,
    /// The connection it goes to, for a router with more than one.
    pub connection_handle: Option<ConnectionHandle>,
    /// The credential it presents, for this call alone.
    pub credential: Option<RequestCredential>,
    /// What cancels it.
    pub signal: Option<CancellationToken>,
    /// Whether the connection it names is closed when it goes unanswered past its timeout: `false`
    /// when none.
    pub close_on_timeout: Option<bool>,
}

impl ResolvedRequestOptions {
    /// A request's options of `timeout`, held, every other option none.
    #[must_use]
    pub const fn new(timeout: Duration) -> Self {
        Self {
            timeout,
            destination_id: None,
            connection_handle: None,
            credential: None,
            signal: None,
            close_on_timeout: None,
        }
    }
}

/// A call a router makes: a client's, or a server's own to the connection its options name.
#[non_exhaustive]
pub struct RouterRequest {
    /// The procedure it calls.
    pub procedure: Procedure,
    /// Its options, resolved: on a server's, the connection it goes to among them.
    pub options: ResolvedRequestOptions,
    /// The series it counts into: its requester's.
    pub series: Option<ProcedureSeries>,
    /// What refuses it once it started, as its requester judged it.
    pub refusal: Option<CallError>,
    /// The notification it subscribes, the one its router holds for its procedure; a client's
    /// alone, since a server's router refuses one.
    pub subscribes: Option<Arc<dyn NotificationLike>>,
    /// Hears the call's id once its router drew it.
    pub on_call_id: Option<Box<dyn FnOnce(u32) + Send>>,
    /// Hears whether its transport took it.
    pub on_sent: Option<Box<dyn FnMut(bool) + Send>>,
}

impl fmt::Debug for RouterRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RouterRequest")
            .field("procedure", &self.procedure)
            .finish_non_exhaustive()
    }
}

impl RouterRequest {
    /// A call of `procedure`, under `options`, nothing else told.
    #[must_use]
    pub fn new(procedure: Procedure, options: &ResolvedRequestOptions) -> Self {
        Self {
            procedure,
            options: options.clone(),
            series: None,
            refusal: None,
            subscribes: None,
            on_call_id: None,
            on_sent: None,
        }
    }
}

/// Which connections a notification goes to.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub enum Recipients {
    /// Every one.
    #[default]
    Every,
    /// One.
    To(ConnectionHandle),
    /// Those of a list, each once: [`Recipients::to_each`] makes it.
    ToEach(Arc<[ConnectionHandle]>),
    /// Every one but one.
    ToOthers(ConnectionHandle),
}

impl Recipients {
    /// The connections of a list, copied here, each once and in the list's order; an empty one names
    /// none.
    #[must_use]
    pub fn to_each<'handle, Handles>(connection_handles: Handles) -> Self
    where
        Handles: IntoIterator<Item = &'handle ConnectionHandle>,
    {
        let mut named = BTreeSet::new();

        Self::ToEach(
            connection_handles
                .into_iter()
                .filter(|handle| named.insert(*handle))
                .cloned()
                .collect(),
        )
    }
}

/// Who holds a subscription, as a notification's filter reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Subscriber {
    /// Its connection.
    pub connection_handle: ConnectionHandle,
    /// The session its subscription is in as the notification goes, a credential's or its
    /// connection's; none when it is in none. Its data is the session's (spec 13.10), which may
    /// differ from what the call that subscribed ran with, and none once the credential it came with
    /// ended.
    pub session: Option<Arc<CallSession>>,
}

/// Which subscriptions a notification goes to: each it keeps.
pub type SubscriberFilter = Arc<dyn Fn(&Subscriber) -> bool + Send + Sync>;

/// What a server's router notifies: the procedure whose subscriptions hear it, the connections it
/// goes to, what keeps each subscription, and the key its notifications are told apart by.
#[non_exhaustive]
pub struct NotifyRequest {
    /// The procedure whose subscriptions hear it.
    pub procedure: ProcedureAddress,
    /// The connections it goes to: every one by default.
    pub recipients: Recipients,
    /// What keeps each subscription that hears it: every one when none.
    pub filter: Option<SubscriberFilter>,
    /// The key a notification of its procedure is told apart by, which its subscription's window
    /// keeps the latest of.
    pub key: Option<NotificationKey>,
}

impl fmt::Debug for NotifyRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NotifyRequest")
            .field("procedure", &self.procedure)
            .field("recipients", &self.recipients)
            .field("key", &self.key)
            .finish_non_exhaustive()
    }
}

impl NotifyRequest {
    /// A notification of `procedure`, to every subscription of it, under no key.
    #[must_use]
    pub const fn new(procedure: ProcedureAddress) -> Self {
        Self {
            procedure,
            recipients: Recipients::Every,
            filter: None,
            key: None,
        }
    }
}

/// A result, as a request resolves with it: its header, and its payload.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct RouterResult {
    /// Its header.
    pub header: ResultHeader,
    /// Its payload, whole.
    pub payload: Bytes,
}

/// An answer to a request: its result's payload, or a failure.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum RouterAnswer {
    /// A result, its payload.
    Result(Bytes),
    /// A failure.
    Failure(FailureRecord),
}

/// A client's address, as a server's transport observed it.
///
/// None, nothing is known of the client: what screens by address refuses it. A later version may add
/// a form. Either can be personal data, in a log above all.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum ClientAddress {
    /// An IP address: the client's address of spec 15.12, which every client behind it shares.
    Ip(IpClientAddress),
    /// The participant that opened the connection, its id its own only where its broker keeps each
    /// inbox to its participant (spec 15.31, 15.38).
    Broker(BrokerClientAddress),
}

impl ClientAddress {
    // it in one text, which an access refused tells and an in-memory connection's handle says
    pub(crate) fn text(&self) -> String {
        match self {
            Self::Ip(client) => ip_text_of(client.address),
            Self::Broker(client) => client.participant_id.to_string(),
        }
    }
}

/// A client's IP address.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct IpClientAddress {
    /// The IP address, behind the proxies its server trusts.
    pub address: IpAddr,
}

impl IpClientAddress {
    /// The client's address, `address`, an IPv4-mapped one as its IPv4 address: the one form of
    /// spec 15.12, which an admission compares.
    #[must_use]
    pub const fn new(address: IpAddr) -> Self {
        Self {
            address: address.to_canonical(),
        }
    }
}

/// A broker's participant, and its adapter's type.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct BrokerClientAddress {
    /// The participant's id.
    pub participant_id: Arc<str>,
    /// Its adapter's type, as the connection's handle says it.
    pub transport_type: Arc<str>,
}

impl BrokerClientAddress {
    /// The participant `participant_id`, over an adapter of `transport_type`.
    #[must_use]
    pub fn new<P: Into<Arc<str>>, T: Into<Arc<str>>>(participant_id: P, transport_type: T) -> Self {
        Self {
            participant_id: participant_id.into(),
            transport_type: transport_type.into(),
        }
    }
}

/// What a transport hands its router of one message: an envelope's bytes, and what came beside it.
#[derive(Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct TransportMessage {
    /// The client's address, as its transport observed it; none where it knows none.
    pub client_address: Option<ClientAddress>,
    /// The envelope's bytes, its transport's from the call of a send on.
    pub data: Bytes,
    /// The credential its transport carried beside it, which an `ELSEWHERE` stands for.
    pub credential: Option<String>,
    /// Whether its envelope holds a credential in its payload, as an authentication's request does
    /// (spec 15.22): given to a send, never on one received.
    pub is_credential: bool,
    /// The client's port, as its transport read it.
    pub port: Option<u16>,
    /// Whether it came by a way that keeps no order with its call's answer.
    pub may_overtake: bool,
    /// Whether it came as a text message, which is no envelope (spec 15.2). One given to a send as
    /// text is refused before it goes, its connection kept (spec 15.1).
    pub is_text: bool,
}

impl fmt::Debug for TransportMessage {
    // ! whether its transport carried a credential, never the credential; its envelope's bytes
    // counted, never written, a header's credential among them
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("TransportMessage")
            .field("data", &format_args!("{}", byte_count_of(self.data.len())))
            .field("client_address", &self.client_address)
            .field("port", &self.port)
            .field("may_overtake", &self.may_overtake)
            .field("is_text", &self.is_text)
            .field("is_credential", &self.is_credential)
            .field(
                "credential",
                &format_args!("{}", carried_or_none(self.credential.as_ref())),
            )
            .finish()
    }
}

/// How a string writes what a transport carried beside a request: whether it did, never what.
pub(crate) const fn carried_or_none(credential: Option<&String>) -> &'static str {
    if credential.is_some() {
        "carried"
    } else {
        "none"
    }
}

/// What a router did: sent or took a request, a response, or a notification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum RouterActivity {
    /// A notification.
    Notification,
    /// A request.
    Request,
    /// A response.
    Response,
}

/// The stage of a request's that refused it, told (spec 13.12).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum AccessRefusalStage {
    /// Its admission.
    Admission,
    /// Its credential.
    Credential,
}

/// A call a server refused as its credential resolved or as it was admitted, as it tells it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct AccessRefusal {
    /// The stage that refused it.
    pub stage: AccessRefusalStage,
    /// The failure answered.
    pub code: u16,
    /// Why, in one word.
    pub reason: Option<String>,
    /// At the admission's stage, the hook that refused it, by the name its procedure's contract
    /// gives it; none for a refusal of any other admission.
    pub hook: Option<String>,
    /// The scheme its header named.
    pub credential_scheme: Option<CredentialScheme>,
    /// Its service.
    pub service_id: u16,
    /// Its procedure.
    pub procedure_id: u16,
    /// The destination it named.
    pub destination_id: Option<u32>,
    /// Its connection.
    pub connection_handle: ConnectionHandle,
    /// The client's address of the request in one text: its IP, or its participant's id.
    pub address: Option<String>,
    /// The client's port of the request.
    pub port: Option<u16>,
}

/// What went wrong that no call waits on, as a router reports it.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub enum RouterError {
    /// A failure of the protocol's, raised or received.
    Failure(Failure),
    /// A client transport's send refused by its ready state before its open: uninitialized or
    /// connecting (debugging 9.7).
    ReadyState(ReadyStateError),
    /// A client transport's send refused as its state is a close's: closing, closed or
    /// reconnecting, saying so (debugging 9.7).
    Disconnected(String),
    /// Anything else: what an application's code failed with, or a transport's error.
    Other(Arc<dyn Error + Send + Sync>),
}

impl fmt::Display for RouterError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Failure(failure) => write!(formatter, "{failure}"),
            Self::ReadyState(error) => write!(formatter, "{error}"),
            Self::Disconnected(reason) => formatter.write_str(reason),
            Self::Other(error) => write!(formatter, "{error}"),
        }
    }
}

// * transparent, as each error enum is: its inner error's words displayed, its inner error's sources
// walked, so a walk from a participant's report reaches its cause once
impl Error for RouterError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Failure(failure) => failure.source(),
            Self::ReadyState(error) => error.source(),
            Self::Disconnected(_) => None,
            Self::Other(error) => {
                let source: &(dyn Error + 'static) = error.as_ref();
                source.source()
            }
        }
    }
}

/// What a part holds right now, for diagnosis: its counts and ceilings, the connections it keeps
/// anything for, and what it found that should never be.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct Gauges {
    /// What it holds, by name.
    pub counts: BTreeMap<&'static str, u64>,
    /// What it holds at most, by name.
    pub ceilings: BTreeMap<&'static str, u64>,
    /// The connections it keeps anything for.
    pub connection_handles: BTreeSet<ConnectionHandle>,
    /// What it found that should never be.
    pub anomalies: Vec<String>,
}

impl Gauges {
    /// A part's counts and the connections it keeps, each connection held once. Ceilings and
    /// anomalies are empty; a reader borrows the snapshot to inspect it.
    #[must_use]
    pub fn new<Handles: IntoIterator<Item = ConnectionHandle>>(
        counts: BTreeMap<&'static str, u64>,
        connection_handles: Handles,
    ) -> Self {
        Self {
            counts,
            connection_handles: connection_handles.into_iter().collect(),
            ..Self::default()
        }
    }

    // the gauges of several parts as one, refused where two parts name the same count
    pub(crate) fn merge(parts: Vec<Self>) -> Result<Self, ProgrammerError> {
        let mut merged = Self::default();

        for part in parts {
            for (name, count) in part.counts {
                if merged.counts.insert(name, count).is_some() {
                    return Err(ProgrammerError::new(format!("two parts count {name}")));
                }
            }
            merged.ceilings.extend(part.ceilings);
            merged.connection_handles.extend(part.connection_handles);
            merged.anomalies.extend(part.anomalies);
        }

        Ok(merged)
    }
}

/// The longest a call id is reserved for, its call's timeout held, or the default for none.
#[must_use]
pub(crate) fn reservation_of(timeout: Option<Duration>) -> Duration {
    timeout
        .filter(|&timeout| timeout <= LONGEST_TIMER)
        .unwrap_or(crate::envelope::constants::RESERVATION)
}
