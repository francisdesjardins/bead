//! The parts of a router's core, each a structure its owner alone touches: the calls it waits on and
//! the call ids it reserved, the calls it answers and those abandoned, the transfers it sends and
//! receives, and what its answers announced.

use core::sync::atomic::{AtomicU8, Ordering};
use core::time::Duration;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

use bytes::Bytes;

use crate::credentials::session_token::SessionToken;
use crate::debug::metrics::{CallEnding, ProcedureSeries};
use crate::envelope::constants::{ProtocolCode, RouterSide};
use crate::envelope::{
    ChunkHeader, Envelope, EnvelopeHeader, MAXIMUM_HEADER_BYTES, header_bytes_of,
    unbounded_header_bytes_of,
};
use crate::failures::errors::ProgrammerError;
use crate::failures::failure::{Failure, ProcedureAddress, byte_count_of};
use crate::router::core::{CallSignal, microseconds_of};
use crate::router::transfer::{
    Chunk, ChunkOutcome, IncomingBounds, IncomingTransfer, OutgoingTransfer,
};
use crate::router::types::{CallAddress, ConnectionHandle, Gauges, RouterLimits, Signal};
use crate::runtime::clock::Timer;

#[cfg(test)]
#[path = "tests/sending_transfers.rs"]
mod sending_tests;

/// A timer a part holds, cancelled as it goes.
pub(crate) type HeldTimer = Option<Arc<dyn Timer>>;

pub(crate) fn cancel_timer(timer: &mut HeldTimer) {
    if let Some(timer) = timer.take() {
        timer.cancel();
    }
}

fn count_of(count: usize) -> u64 {
    u64::try_from(count).unwrap_or(u64::MAX)
}

fn length_of(bytes: &[u8]) -> u64 {
    count_of(bytes.len())
}

// ── Payload placement ──────────────────────────────────────────────────────────────────────

/// How a payload goes, by the router's limits: whole, as a transfer, or refused.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Placement {
    pub(crate) side: RouterSide,
    pub(crate) limits: RouterLimits,
    /// The largest envelope a payload goes whole in.
    pub(crate) whole_bytes: u64,
    /// The bytes of a payload a chunk carries.
    pub(crate) payload_bytes_per_chunk: u64,
}

// what an answer's announcement adds to its header: a credential's head, then a session's token
const ANNOUNCEMENT_BYTES: u64 = 20;

// the bytes an announcement may add to `header`: a result's, none to a request's
fn announcement_of(header: &EnvelopeHeader) -> u64 {
    if matches!(header, EnvelopeHeader::Result(_)) {
        ANNOUNCEMENT_BYTES
    } else {
        0
    }
}

/// How a payload goes: whole, or as a transfer.
#[derive(Debug)]
pub(crate) enum Placed {
    Whole,
    Transfer(OutgoingTransfer),
}

impl Placement {
    pub(crate) fn new(side: RouterSide, limits: RouterLimits) -> Self {
        let whole_bytes = limits.chunk_bytes.min(limits.maximum_envelope_bytes);
        let chunk_header = header_bytes_of(&EnvelopeHeader::Chunk(ChunkHeader {
            call_id: 1,
            offset: 0,
            is_last: true,
        }))
        .map_or(16, count_of);

        Self {
            side,
            limits,
            whole_bytes,
            payload_bytes_per_chunk: whole_bytes.saturating_sub(chunk_header),
        }
    }

    /// The bytes a payload of a procedure holds at most: its own limit, within the router's.
    pub(crate) fn payload_limit_of(&self, maximum_payload_bytes: Option<u64>) -> u64 {
        maximum_payload_bytes
            .unwrap_or(u64::MAX)
            .min(self.limits.maximum_payload_bytes)
    }

    pub(crate) fn too_large_of(&self, length: u64, limit: u64) -> Failure {
        Failure::protocol(ProtocolCode::PAYLOAD_TOO_LARGE, self.side).saying(format!(
            "a payload is {} at most, not {length}",
            byte_count_of(limit)
        ))
    }

    /// The bytes of its payload a transfer's opening carries after `opening`, its header with its
    /// total: `chunkBytes` less that header, a result's counted with the 20 bytes of an
    /// announcement in place of any it carries; 0 when none fits. Its sender places that many, and
    /// its receiver holds it to as many (spec 12.3).
    pub(crate) fn opening_bytes_of(&self, opening: &EnvelopeHeader) -> u64 {
        // ! the sender places before any announcement, which goes on as the answer goes out: a
        // result's header is counted without the credential it may carry, its 20 bytes in its place
        let counted = match opening {
            EnvelopeHeader::Result(result) if result.credential.is_some() => {
                let mut bare = result.clone();

                bare.credential = None;
                EnvelopeHeader::Result(bare)
            }
            EnvelopeHeader::Request(_)
            | EnvelopeHeader::Result(_)
            | EnvelopeHeader::Failure(_)
            | EnvelopeHeader::Notification(_)
            | EnvelopeHeader::Chunk(_)
            | EnvelopeHeader::Credit(_)
            | EnvelopeHeader::Cancel(_) => opening.clone(),
        };
        let header_bytes = unbounded_header_bytes_of(&counted).map_or(u64::MAX, count_of);

        self.whole_bytes
            .checked_sub(header_bytes)
            .and_then(|left| left.checked_sub(announcement_of(opening)))
            .unwrap_or(0)
    }

    /// How a payload goes after `header`, a request's or a result's: whole or as a transfer, a
    /// result's header counted with the announcement it may carry; or not at all.
    pub(crate) fn transfer_of(
        &self,
        payload: &Bytes,
        (header, maximum_payload_bytes): (&EnvelopeHeader, u64),
    ) -> Result<Placed, Failure> {
        let length = length_of(payload);
        let announcement = announcement_of(header);
        let too_large = |detail: String| {
            Failure::protocol(ProtocolCode::PAYLOAD_TOO_LARGE, self.side).saying(detail)
        };

        if length > maximum_payload_bytes {
            return Err(self.too_large_of(length, maximum_payload_bytes));
        }

        let header_bytes = header_bytes_of(header).map_or(u64::MAX, count_of);

        if header_bytes
            .saturating_add(announcement)
            .saturating_add(length)
            <= self.whole_bytes
        {
            return Ok(Placed::Whole);
        }

        if self.limits.maximum_transfers == 0 {
            return Err(too_large(format!(
                "a payload of {} goes as a transfer, which this side sends none of",
                byte_count_of(length)
            )));
        }

        let opening_header = with_total(header, length);
        let opening_header_bytes =
            unbounded_header_bytes_of(&opening_header).map_or(u64::MAX, count_of);
        let opening_bytes = self.opening_bytes_of(&opening_header);

        // ! a header past 1,020 bytes no reader takes, and an opening without a byte of its payload
        // none places: a payload that needs such a transfer goes whole or not at all (spec 12.3)
        if opening_header_bytes > count_of(MAXIMUM_HEADER_BYTES) {
            return Err(too_large(format!(
                "a payload of {} goes as a transfer, whose opening's header of {} passes {MAXIMUM_HEADER_BYTES}",
                byte_count_of(length),
                byte_count_of(opening_header_bytes)
            )));
        }

        if opening_bytes < 1 {
            return Err(too_large(format!(
                "a payload of {} goes as a transfer, whose opening's header of {} leaves it no byte within {}",
                byte_count_of(length),
                byte_count_of(opening_header_bytes),
                self.whole_bytes
            )));
        }

        Ok(Placed::Transfer(OutgoingTransfer::new(
            payload.clone(),
            (opening_bytes, self.payload_bytes_per_chunk),
        )))
    }

    pub(crate) fn chunk_envelope_of(call_id: u32, chunk: &Chunk) -> Envelope {
        Envelope::Chunk {
            header: ChunkHeader {
                call_id,
                offset: chunk.offset,
                is_last: chunk.is_last,
            },
            payload: chunk.bytes.clone(),
        }
    }
}

/// `header`, a request's or a result's, declaring a transfer's `total`.
pub(crate) fn with_total(header: &EnvelopeHeader, total: u64) -> EnvelopeHeader {
    match header {
        EnvelopeHeader::Request(request) => {
            let mut opening = request.clone();

            opening.total = Some(total);
            EnvelopeHeader::Request(opening)
        }
        EnvelopeHeader::Result(result) => {
            let mut opening = result.clone();

            opening.total = Some(total);
            EnvelopeHeader::Result(opening)
        }
        EnvelopeHeader::Failure(_)
        | EnvelopeHeader::Notification(_)
        | EnvelopeHeader::Chunk(_)
        | EnvelopeHeader::Credit(_)
        | EnvelopeHeader::Cancel(_) => header.clone(),
    }
}

// ── Sending transfers ──────────────────────────────────────────────────────────────────────

/// What a transfer this side sends is for: a request's payload, or a result's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SendingFor {
    Request(u64),
    Result(u64),
}

#[derive(Debug)]
struct Sending {
    outgoing: OutgoingTransfer,
    purpose: SendingFor,
    is_pumping: bool,
}

/// The transfers a router sends, on every connection, each found by its call as a credit comes.
#[derive(Debug, Default)]
pub(crate) struct SendingTransfers {
    sent: BTreeMap<ConnectionHandle, BTreeMap<u32, Sending>>,
}

impl SendingTransfers {
    /// Keeps a transfer on `call` before its opening goes, so a credit that comes back finds it.
    pub(crate) fn open(
        &mut self,
        call: &CallAddress,
        (outgoing, purpose): (OutgoingTransfer, SendingFor),
    ) {
        self.sent
            .entry(Arc::clone(&call.connection_handle))
            .or_default()
            .insert(
                call.call_id,
                Sending {
                    outgoing,
                    purpose,
                    is_pumping: false,
                },
            );
    }

    /// Ends the transfer on `call` for `purpose`, when it is that one.
    pub(crate) fn close(&mut self, call: &CallAddress, purpose: SendingFor) {
        if let Some(calls) = self.sent.get_mut(&call.connection_handle)
            && calls
                .get(&call.call_id)
                .is_some_and(|sending| sending.purpose == purpose)
        {
            calls.remove(&call.call_id);

            if calls.is_empty() {
                self.sent.remove(&call.connection_handle);
            }
        }
    }

    /// Ends every transfer, `connection_handle`'s alone when given.
    pub(crate) fn close_all(&mut self, connection_handle: Option<&ConnectionHandle>) {
        match connection_handle {
            Some(handle) => {
                self.sent.remove(handle);
            }
            None => self.sent.clear(),
        }
    }

    /// What the transfer on `call` is for, while it is held.
    pub(crate) fn purpose_of(&self, call: &CallAddress) -> Option<SendingFor> {
        self.sent
            .get(&call.connection_handle)
            .and_then(|calls| calls.get(&call.call_id))
            .map(|sending| sending.purpose)
    }

    /// Whether the transfer on `call` is still the one for `purpose`.
    pub(crate) fn is_open(&self, call: &CallAddress, purpose: SendingFor) -> bool {
        self.sent
            .get(&call.connection_handle)
            .and_then(|calls| calls.get(&call.call_id))
            .is_some_and(|sending| sending.purpose == purpose)
    }

    /// A credit received on `call`: it raises the end of the transfer sent there, and gives what
    /// it is for and whether it granted anything; none for no transfer.
    pub(crate) fn credit(&mut self, call: &CallAddress, credit_end: u64) -> Option<SendingFor> {
        let sending = self
            .sent
            .get_mut(&call.connection_handle)
            .and_then(|calls| calls.get_mut(&call.call_id))?;
        let previous = sending.outgoing.credit_end();

        sending.outgoing.grant(credit_end);

        // late, repeated, or lower: it grants nothing
        (sending.outgoing.credit_end() != previous).then_some(sending.purpose)
    }

    /// Marks the transfer on `call` as sending its chunks now, or not; false when it was already.
    pub(crate) fn begin_pump(&mut self, call: &CallAddress) -> bool {
        self.sent
            .get_mut(&call.connection_handle)
            .and_then(|calls| calls.get_mut(&call.call_id))
            .is_some_and(|sending| !core::mem::replace(&mut sending.is_pumping, true))
    }

    /// Ends a pump begun.
    pub(crate) fn end_pump(&mut self, call: &CallAddress) {
        if let Some(sending) = self
            .sent
            .get_mut(&call.connection_handle)
            .and_then(|calls| calls.get_mut(&call.call_id))
        {
            sending.is_pumping = false;
        }
    }

    /// The next chunk the credit lets go on `call`'s transfer.
    pub(crate) fn next_chunk(&mut self, call: &CallAddress) -> Option<Chunk> {
        self.sent
            .get_mut(&call.connection_handle)
            .and_then(|calls| calls.get_mut(&call.call_id))
            .and_then(|sending| sending.outgoing.next_chunk())
    }

    /// The transfers sent, counted, and their connections.
    pub(crate) fn gauges(&self) -> Gauges {
        let mut gauges = Gauges::default();

        gauges.counts.insert(
            "sendingTransfers",
            self.sent.values().map(|calls| count_of(calls.len())).sum(),
        );
        gauges.connection_handles.extend(self.sent.keys().cloned());

        gauges
    }
}

// ── Receiving transfers ────────────────────────────────────────────────────────────────────

/// How long an opening waits for the budget: half the transfer's inactivity, in whole milliseconds
/// rounded down (spec 12.4).
pub(crate) fn budget_wait_of(limits: &RouterLimits) -> Duration {
    let half = limits.transfer_inactivity_timeout.as_millis() / 2;

    Duration::from_millis(u64::try_from(half).unwrap_or(u64::MAX))
}

/// A transfer this side receives: its id, the call it belongs to, its bytes as they come.
#[derive(Debug)]
pub(crate) struct Receiving {
    pub(crate) call: CallAddress,
    pub(crate) incoming: IncomingTransfer,
    pub(crate) is_complete: bool,
    // admitted to the budget, or waiting for it in the order it opened
    admitted: bool,
    total: u64,
    // the bytes of its payload received and held: its opening's, then each chunk's placed
    received: u64,
    // the bytes of the budget it reserves: its total, once admitted
    reserved: u64,
    pub(crate) timer: HeldTimer,
}

/// What opens a transfer: the call it is on, its total, and the bytes of its payload its sender
/// places in its opening.
#[derive(Debug, Clone, Copy)]
pub(crate) struct OpeningOf<'a> {
    pub(crate) call: &'a CallAddress,
    pub(crate) total: u64,
    pub(crate) opening_bytes: u64,
}

/// A transfer opened: its id, and whether the budget admitted it, or it waits for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Opened {
    pub(crate) id: u64,
    pub(crate) admitted: bool,
}

/// A transfer that waited, admitted as the budget freed: its id, its call, and its first credit's
/// end, granted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Admitted {
    pub(crate) id: u64,
    pub(crate) call: CallAddress,
    pub(crate) credit_end: Option<u64>,
}

/// The transfers a router receives, on every connection: the bytes of its budget they reserve,
/// the places they take on their connection, the openings that wait for that budget, the credit
/// they grant; and, by connection, those whose call ended while its resolver outlives it, by the
/// dispatch of that call.
#[derive(Debug)]
pub(crate) struct ReceivingTransfers {
    limits: RouterLimits,
    bounds: IncomingBounds,
    // the transfers open, admitted or waiting, by their id, in the order they opened
    held: BTreeMap<u64, Receiving>,
    connections: HashMap<ConnectionHandle, u64>,
    outliving: HashMap<ConnectionHandle, BTreeSet<u64>>,
    reserved: u64,
    buffered: u64,
    waiting: u64,
    next: u64,
}

impl ReceivingTransfers {
    pub(crate) fn new(
        side: RouterSide,
        (limits, payload_bytes_per_chunk): (RouterLimits, u64),
    ) -> Self {
        Self {
            limits,
            bounds: IncomingBounds {
                side,
                maximum_chunk_runs: limits.maximum_chunk_runs,
                window_bytes: limits.window_bytes,
                payload_bytes_per_chunk,
            },
            held: BTreeMap::new(),
            connections: HashMap::new(),
            outliving: HashMap::new(),
            reserved: 0,
            buffered: 0,
            waiting: 0,
            next: 0,
        }
    }

    fn outliving_on(&self, handle: &ConnectionHandle) -> u64 {
        self.outliving
            .get(handle)
            .map_or(0, |dispatches| count_of(dispatches.len()))
    }

    /// Keeps the place of the transfer a call received, its call ended while the resolver of the
    /// dispatch `dispatched` outlives it, until that resolver settles (spec 12.3).
    pub(crate) fn outlive(&mut self, (handle, dispatched): (&ConnectionHandle, u64)) {
        self.outliving
            .entry(Arc::clone(handle))
            .or_default()
            .insert(dispatched);
    }

    /// Gives back the place the resolver of the dispatch `dispatched` kept, as it settles: nothing
    /// for one that kept none, or whose connection closed since.
    pub(crate) fn settle(&mut self, (handle, dispatched): (&ConnectionHandle, u64)) {
        if let Some(dispatches) = self.outliving.get_mut(handle) {
            dispatches.remove(&dispatched);

            if dispatches.is_empty() {
                self.outliving.remove(handle);
            }
        }
    }

    /// The bytes of the budget no transfer reserves.
    pub(crate) fn available(&self) -> u64 {
        self.limits
            .buffered_bytes_budget
            .saturating_sub(self.reserved)
    }

    /// Opens a transfer from its opening, checked in spec 12.3's order: its total, its places, its
    /// opening's bytes; then admitted to the budget by its total, or waiting for it behind every
    /// opening before it. It gives the failure that refuses it, at once only for a wait of 0.
    pub(crate) fn open(&mut self, opening: &Bytes, of: OpeningOf<'_>) -> Result<Opened, Failure> {
        let OpeningOf {
            call,
            total,
            opening_bytes,
        } = of;
        let side = self.bounds.side;
        let transfers = self
            .connections
            .get(&call.connection_handle)
            .copied()
            .unwrap_or(0);
        let too_large = |detail: String| {
            Failure::protocol(ProtocolCode::PAYLOAD_TOO_LARGE, side).saying(detail)
        };
        let exceeded = |detail: String| {
            Failure::protocol(ProtocolCode::CAPACITY_EXCEEDED, side).saying(detail)
        };

        if self.limits.maximum_transfers == 0 {
            return Err(too_large("this peer takes no transfer".to_owned()));
        }

        if total == 0 {
            return Err(too_large("a transfer declares its total, not 0".to_owned()));
        }

        if total > self.limits.maximum_payload_bytes {
            return Err(too_large(format!(
                "a payload is {} at most, not {total}",
                byte_count_of(self.limits.maximum_payload_bytes)
            )));
        }

        // * the transfers whose resolvers outlive their calls keep a place too, within twice the
        // bound, checked first (spec 12.3, item 3)
        let tracked_most = self.limits.maximum_transfers.saturating_mul(2);

        if transfers.saturating_add(self.outliving_on(&call.connection_handle)) >= tracked_most {
            return Err(exceeded(format!(
                "the transfers a connection receives and those its resolvers outlive are {tracked_most} at most"
            )));
        }

        if transfers >= self.limits.maximum_transfers {
            return Err(exceeded(format!(
                "the transfers a connection receives at once are {} at most",
                self.limits.maximum_transfers
            )));
        }

        let incoming = IncomingTransfer::new(opening, (total, self.bounds))?;
        let carried = length_of(opening);

        // an opening carries what its sender places in it, no byte more or less (spec 12.3)
        if carried != opening_bytes {
            return Err(
                Failure::protocol(ProtocolCode::CHUNK_INVALID, side).saying(format!(
                    "an opening carries {} of its payload, not {carried}",
                    byte_count_of(opening_bytes)
                )),
            );
        }

        // * admitted at once only when no opening waits before it: none is passed (spec 12.4)
        let admitted = self.waiting == 0 && total <= self.available();
        let wait = budget_wait_of(&self.limits);

        if !admitted && wait.is_zero() {
            return Err(exceeded(format!(
                "a total of {} waited {} milliseconds for the budget",
                byte_count_of(total),
                wait.as_millis()
            )));
        }

        let id = self.next;

        self.next = self.next.saturating_add(1);
        self.held.insert(
            id,
            Receiving {
                call: call.clone(),
                incoming,
                is_complete: false,
                admitted,
                total,
                received: carried,
                reserved: if admitted { total } else { 0 },
                timer: None,
            },
        );
        self.connections.insert(
            Arc::clone(&call.connection_handle),
            transfers.saturating_add(1),
        );
        self.buffered = self.buffered.saturating_add(carried);

        if admitted {
            self.reserved = self.reserved.saturating_add(total);
        } else {
            self.waiting = self.waiting.saturating_add(1);
        }

        Ok(Opened { id, admitted })
    }

    pub(crate) fn get(&self, id: u64) -> Option<&Receiving> {
        self.held.get(&id)
    }

    pub(crate) fn get_mut(&mut self, id: u64) -> Option<&mut Receiving> {
        self.held.get_mut(&id)
    }

    /// Whether transfer `id` waits for the budget still.
    pub(crate) fn is_waiting(&self, id: u64) -> bool {
        self.held
            .get(&id)
            .is_some_and(|receiving| !receiving.admitted)
    }

    /// The credit transfer `id` may grant now; none for none, and none while it waits.
    pub(crate) fn grant(&mut self, id: u64) -> Option<(CallAddress, u64)> {
        let receiving = self.held.get_mut(&id)?;

        if receiving.is_complete || !receiving.admitted {
            return None;
        }

        let credit_end = receiving.incoming.credit_to_grant()?;

        Some((receiving.call.clone(), credit_end))
    }

    /// Admits the openings that wait, in the order they opened, while the budget left holds each
    /// one's total: the first it does not hold stops the walk, so none passes another (spec 12.4).
    /// Each one admitted reserves its total, its wait stopped, and grants its first credit.
    pub(crate) fn admit_waiting(&mut self) -> Vec<Admitted> {
        let mut admitted = Vec::new();

        while self.waiting > 0 {
            let available = self.available();
            let Some((&id, receiving)) = self
                .held
                .iter_mut()
                .find(|(_, receiving)| !receiving.admitted)
            else {
                break;
            };

            if receiving.total > available {
                break;
            }

            receiving.admitted = true;
            receiving.reserved = receiving.total;
            cancel_timer(&mut receiving.timer);

            let credit_end = receiving.incoming.credit_to_grant();

            admitted.push(Admitted {
                id,
                call: receiving.call.clone(),
                credit_end,
            });
            self.reserved = self.reserved.saturating_add(receiving.total);
            self.waiting = self.waiting.saturating_sub(1);
        }

        admitted
    }

    // ends a transfer, and gives back what it holds: its bytes, its place, its timer, its wait
    fn end(&mut self, id: u64) {
        if let Some(mut receiving) = self.held.remove(&id) {
            cancel_timer(&mut receiving.timer);
            self.reserved = self.reserved.saturating_sub(receiving.reserved);

            if !receiving.is_complete {
                self.buffered = self.buffered.saturating_sub(receiving.received);
            }

            if !receiving.admitted {
                self.waiting = self.waiting.saturating_sub(1);
            }

            let handle = receiving.call.connection_handle;

            if let Some(transfers) = self.connections.get_mut(&handle) {
                *transfers = transfers.saturating_sub(1);

                if *transfers == 0 {
                    self.connections.remove(&handle);
                }
            }
        }
    }

    /// Ends transfer `id` while it waits still, its refusal gone out or not, and gives the openings
    /// behind it the budget admits; nothing for one ended or admitted since (spec 12.4).
    pub(crate) fn refuse_waiting(&mut self, id: u64) -> Vec<Admitted> {
        if !self.is_waiting(id) {
            return Vec::new();
        }

        self.end(id);
        self.admit_waiting()
    }

    /// Ends a transfer, admitted or waiting, and gives the openings the budget it gave back admits.
    pub(crate) fn close(&mut self, id: u64) -> Vec<Admitted> {
        if !self.held.contains_key(&id) {
            return Vec::new();
        }

        self.end(id);
        self.admit_waiting()
    }

    /// Ends every transfer, admitted or waiting, `connection_handle`'s alone when given, then gives
    /// the openings the budget given back admits.
    pub(crate) fn close_all(
        &mut self,
        connection_handle: Option<&ConnectionHandle>,
    ) -> Vec<Admitted> {
        let ids: Vec<u64> = self
            .held
            .iter()
            .filter(|(_, receiving)| {
                connection_handle.is_none_or(|handle| *handle == receiving.call.connection_handle)
            })
            .map(|(&id, _)| id)
            .collect();

        for id in ids {
            self.end(id);
        }

        // the places its resolvers kept end with their connection
        match connection_handle {
            Some(handle) => {
                self.outliving.remove(handle);
            }
            None => self.outliving.clear(),
        }

        self.admit_waiting()
    }

    /// The payload of a transfer placed whole: its bytes and its total leave the budget, its timer
    /// stops, and the openings the budget given back admits come with it.
    pub(crate) fn complete(&mut self, id: u64) -> (Bytes, Vec<Admitted>) {
        let Some(receiving) = self.held.get_mut(&id) else {
            return (Bytes::new(), Vec::new());
        };
        let payload = receiving.incoming.payload();

        cancel_timer(&mut receiving.timer);

        if !core::mem::replace(&mut receiving.is_complete, true) {
            self.buffered = self.buffered.saturating_sub(receiving.received);
        }

        let reserved = core::mem::take(&mut receiving.reserved);

        self.reserved = self.reserved.saturating_sub(reserved);

        (payload, self.admit_waiting())
    }

    /// Places a chunk on transfer `id`, its bytes held until its payload is whole.
    pub(crate) fn place(&mut self, id: u64, chunk: &Chunk) -> Result<ChunkOutcome, Failure> {
        let Some(receiving) = self.held.get_mut(&id) else {
            return Ok(ChunkOutcome::Duplicate);
        };
        let outcome = receiving
            .incoming
            .place(&chunk.bytes, (chunk.is_last, chunk.offset))?;

        if matches!(outcome, ChunkOutcome::Placed | ChunkOutcome::Complete) {
            let length = length_of(&chunk.bytes);

            receiving.received = receiving.received.saturating_add(length);
            self.buffered = self.buffered.saturating_add(length);
        }

        Ok(outcome)
    }

    /// The transfers received and those of them waiting, the bytes of the budget they reserve
    /// under its ceiling, the bytes they hold, those whose resolvers outlive their calls, counted,
    /// and their connections.
    pub(crate) fn gauges(&self) -> Gauges {
        let mut gauges = Gauges::default();

        gauges
            .ceilings
            .insert("reservedBytes", self.limits.buffered_bytes_budget);
        gauges.counts.insert("reservedBytes", self.reserved);
        gauges.counts.insert("bufferedBytes", self.buffered);
        gauges.counts.insert(
            "outlivingTransfers",
            self.outliving
                .values()
                .map(|dispatches| count_of(dispatches.len()))
                .sum(),
        );
        gauges
            .counts
            .insert("receivingTransfers", count_of(self.held.len()));
        gauges.counts.insert("waitingTransfers", self.waiting);
        gauges
            .connection_handles
            .extend(self.connections.keys().cloned());
        gauges
            .connection_handles
            .extend(self.outliving.keys().cloned());

        gauges
    }
}

// ── Pending calls and reservations ─────────────────────────────────────────────────────────

/// A result that comes in a transfer: the header that opened it, and its transfer.
#[derive(Debug, Clone)]
pub(crate) struct ResultReceiving {
    pub(crate) header: crate::envelope::ResultHeader,
    pub(crate) transfer: u64,
}

/// What settles a call this side made.
pub(crate) type CallReply = Box<
    dyn FnOnce(Result<crate::router::types::RouterResult, crate::failures::errors::CallError>)
        + Send,
>;

/// What hears a request handed to its transport, and its transport refuse it.
pub(crate) type OnSent = Box<dyn FnMut(bool) + Send>;

/// A request waiting for its response.
pub(crate) struct PendingRequest {
    pub(crate) id: u64,
    pub(crate) call_id: u32,
    pub(crate) destination_id: Option<u32>,
    pub(crate) is_sent: bool,
    pub(crate) maximum_payload_bytes: u64,
    pub(crate) on_sent: Option<OnSent>,
    pub(crate) procedure: ProcedureAddress,
    pub(crate) receiving: Option<ResultReceiving>,
    pub(crate) reply: Option<CallReply>,
    pub(crate) sending: bool,
    // * what ends it, beside its call id: its end stands before whatever settles the call behind it
    pub(crate) signal: Option<CallSignal>,
    pub(crate) timeout: Option<Duration>,
    pub(crate) timer: HeldTimer,
}

impl core::fmt::Debug for PendingRequest {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter
            .debug_struct("PendingRequest")
            .field("id", &self.id)
            .field("is_sent", &self.is_sent)
            .finish_non_exhaustive()
    }
}

/// A call id reserved: when it is free again, on the monotonic reading, its id, and its timer, none
/// for one its clock refused.
#[derive(Debug)]
pub(crate) struct Reservation {
    pub(crate) ends: Duration,
    pub(crate) id: u64,
    pub(crate) timer: HeldTimer,
}

/// The calls one side opened and waits on, and the call ids it reserved, by connection.
#[derive(Debug)]
pub(crate) struct PendingCalls {
    first: u32,
    last: u32,
    next: u32,
    pub(crate) pending: BTreeMap<ConnectionHandle, BTreeMap<u32, PendingRequest>>,
    pub(crate) reservations: BTreeMap<ConnectionHandle, BTreeMap<u32, Reservation>>,
}

impl PendingCalls {
    pub(crate) fn new(side: RouterSide) -> Self {
        let (first, last) = side.call_ids();

        Self {
            first,
            last,
            next: first,
            pending: BTreeMap::new(),
            reservations: BTreeMap::new(),
        }
    }

    /// A side's range bounded by its own last call id; 0 and the peer's parity are refused.
    pub(crate) fn bounded(side: RouterSide, last: u32) -> Result<Self, ProgrammerError> {
        if RouterSide::of_call_id(last) != Some(side) {
            return Err(ProgrammerError::new(format!(
                "the last call id of a {side} has its own parity and is not 0, not {last}"
            )));
        }

        Ok(Self {
            last,
            ..Self::new(side)
        })
    }

    pub(crate) fn count_on(&self, handle: &ConnectionHandle) -> u64 {
        self.pending
            .get(handle)
            .map_or(0, |calls| count_of(calls.len()))
    }

    /// A call id of this side's for `handle`, skipping those waited on, reserved, or in use.
    pub(crate) fn draw<F: Fn(u32) -> bool>(
        &mut self,
        (handle, is_in_use): (&ConnectionHandle, F),
    ) -> Option<u32> {
        let count = (self.last.saturating_sub(self.first) / 2).saturating_add(1);

        for _ in 0..count {
            let call_id = self.next;

            self.next = if call_id >= self.last {
                self.first
            } else {
                call_id.saturating_add(2)
            };

            let is_taken = self
                .pending
                .get(handle)
                .is_some_and(|calls| calls.contains_key(&call_id))
                || self.is_reserved(call_id, handle)
                || is_in_use(call_id);

            if !is_taken {
                return Some(call_id);
            }
        }

        None
    }

    pub(crate) fn add(&mut self, call: &CallAddress, request: PendingRequest) {
        self.pending
            .entry(Arc::clone(&call.connection_handle))
            .or_default()
            .insert(call.call_id, request);
    }

    pub(crate) fn get(&self, call: &CallAddress) -> Option<&PendingRequest> {
        self.pending
            .get(&call.connection_handle)
            .and_then(|calls| calls.get(&call.call_id))
    }

    pub(crate) fn get_mut(&mut self, call: &CallAddress) -> Option<&mut PendingRequest> {
        self.pending
            .get_mut(&call.connection_handle)
            .and_then(|calls| calls.get_mut(&call.call_id))
    }

    /// Whether the call on `call` is still the one of `id`.
    pub(crate) fn is(&self, call: &CallAddress, id: u64) -> bool {
        self.get(call).is_some_and(|request| request.id == id)
    }

    /// Takes a call out — only while `only` is its request, when given.
    pub(crate) fn forget(
        &mut self,
        call: &CallAddress,
        only: Option<u64>,
    ) -> Option<PendingRequest> {
        let calls = self.pending.get_mut(&call.connection_handle)?;

        if only.is_some_and(|id| {
            calls
                .get(&call.call_id)
                .is_none_or(|request| request.id != id)
        }) {
            return None;
        }

        let request = calls.remove(&call.call_id);

        if calls.is_empty() {
            self.pending.remove(&call.connection_handle);
        }

        request
    }

    pub(crate) fn is_reserved(&self, call_id: u32, handle: &ConnectionHandle) -> bool {
        self.reservations
            .get(handle)
            .is_some_and(|reserved| reserved.contains_key(&call_id))
    }

    /// Takes a reservation out, while it is the one of `id`.
    pub(crate) fn forget_reservation(&mut self, call: &CallAddress, id: u64) {
        if let Some(reserved) = self.reservations.get_mut(&call.connection_handle)
            && reserved
                .get(&call.call_id)
                .is_some_and(|reservation| reservation.id == id)
        {
            reserved.remove(&call.call_id);

            if reserved.is_empty() {
                self.reservations.remove(&call.connection_handle);
            }
        }
    }

    /// Takes out every call waited on and every call id reserved, `handle`'s alone when given, and
    /// gives the requests that were waiting.
    pub(crate) fn take_all(&mut self, handle: Option<&ConnectionHandle>) -> Vec<PendingRequest> {
        let (waiting, reserved) = match handle {
            Some(handle) => (
                self.pending.remove(handle).into_iter().collect::<Vec<_>>(),
                self.reservations
                    .remove(handle)
                    .into_iter()
                    .collect::<Vec<_>>(),
            ),
            None => (
                core::mem::take(&mut self.pending).into_values().collect(),
                core::mem::take(&mut self.reservations)
                    .into_values()
                    .collect(),
            ),
        };

        for calls in reserved {
            for (_, mut reservation) in calls {
                cancel_timer(&mut reservation.timer);
            }
        }

        waiting
            .into_iter()
            .flat_map(BTreeMap::into_values)
            .collect()
    }

    pub(crate) fn gauges(&self) -> Gauges {
        let mut gauges = Gauges::default();

        gauges.counts.insert(
            "pendingCalls",
            self.pending
                .values()
                .map(|calls| count_of(calls.len()))
                .sum(),
        );
        gauges.counts.insert(
            "reservedCallIds",
            self.reservations
                .values()
                .map(|calls| count_of(calls.len()))
                .sum(),
        );
        gauges
            .connection_handles
            .extend(self.pending.keys().cloned());
        gauges
            .connection_handles
            .extend(self.reservations.keys().cloned());

        gauges
    }
}

// ── Answering calls ────────────────────────────────────────────────────────────────────────

/// What a call to answer receives of its payload: its transfer, and the request as it waits.
#[derive(Debug, Clone)]
pub(crate) struct RequestReceiving {
    pub(crate) transfer: u64,
}

// where a resolver stands: its turn to come, running, its call ended before its turn, outliving its
// call, settled
const QUEUED: u8 = 0;
const RUNNING: u8 = 1;
const ENDED: u8 = 2;
const OUTLIVING: u8 = 3;
const SETTLED: u8 = 4;

/// Where a request's resolver stands, or its credential's verifier while it resolves, which its
/// dispatch, its call and the task that runs it share: its turn to come, running, its call ended
/// before its turn, outliving its call, or settled. The task that runs it and the owner both move
/// it, so each move is a compare-and-swap (spec 9.2, steps 3 and 9).
#[derive(Debug, Clone, Default)]
pub(crate) struct ResolverRun(Arc<AtomicU8>);

impl ResolverRun {
    fn swap(&self, (from, to): (u8, u8)) -> Result<u8, u8> {
        self.0
            .compare_exchange(from, to, Ordering::AcqRel, Ordering::Acquire)
    }

    /// Marks it running as its turn comes: `false`, and it is handed nothing, once its call ended
    /// before its turn came.
    pub(crate) fn start(&self) -> bool {
        self.swap((QUEUED, RUNNING)).is_ok()
    }

    /// Marks its credential's verifier running.
    pub(crate) fn verify(&self) {
        self.0.store(RUNNING, Ordering::Release);
    }

    /// Its verifier settled with its call open: its resolver's turn to come. `true` when its call
    /// ended meanwhile, the verifier outliving it, so the place it kept is given back.
    pub(crate) fn verified(&self) -> bool {
        match self.swap((RUNNING, QUEUED)) {
            Ok(_) => false,
            Err(_) => self.settle(),
        }
    }

    /// Its call ends: a resolver whose turn has not come never runs; `true` when one runs on,
    /// outliving its call.
    pub(crate) fn end(&self) -> bool {
        match self.swap((QUEUED, ENDED)) {
            Ok(_) => false,
            Err(_) => self.swap((RUNNING, OUTLIVING)).is_ok(),
        }
    }

    /// It settles: `true` when it outlived its call, so the place it kept is given back.
    pub(crate) fn settle(&self) -> bool {
        self.0.swap(SETTLED, Ordering::AcqRel) == OUTLIVING
    }
}

/// A call to answer: the request that opened it, its signal, where its resolver stands, whether its
/// answer is going out, what it receives of its payload; and, counted, its series and when it
/// started.
#[derive(Debug)]
pub(crate) struct Answering {
    pub(crate) dispatched: u64,
    pub(crate) signal: Signal,
    pub(crate) run: ResolverRun,
    pub(crate) is_answered: bool,
    pub(crate) is_ended: bool,
    /// Whether its connection's session ended since its request was taken.
    pub(crate) is_past_session: bool,
    pub(crate) receiving: Option<RequestReceiving>,
    pub(crate) series: Option<ProcedureSeries>,
    pub(crate) started_at: Duration,
}

impl Answering {
    /// Counts the call ended, once, as `ending` says: `clock` read only for a call counted
    /// (spec/debugging.md 3.1), its time from its start to that reading.
    pub(crate) fn end(&mut self, ending: CallEnding, clock: impl FnOnce() -> Duration) {
        if !self.is_ended
            && let Some(series) = &self.series
        {
            // * read only for a call counted (spec/debugging.md 3.1)
            let now = clock();

            self.is_ended = true;
            series.end(ending, microseconds_of(now.saturating_sub(self.started_at)));
        }
    }
}

/// A call whose transfer ended: the end its credit reached, and what forgets it, none for one whose
/// timer its clock refused.
#[derive(Debug)]
pub(crate) struct Abandoned {
    pub(crate) credit_end: u64,
    pub(crate) id: u64,
    pub(crate) timer: HeldTimer,
}

/// The calls the peer opened that this side has not answered yet, by connection, and those
/// abandoned once their transfer ended; the resolvers that outlive their call, by connection and
/// by their dispatch, each with its call's signal, and those of connections closed since; and, by
/// connection, the requests in a row refused past the calls answered and those outlived together.
#[derive(Debug, Default)]
pub(crate) struct AnsweringCalls {
    pub(crate) answering: BTreeMap<ConnectionHandle, BTreeMap<u32, Answering>>,
    pub(crate) abandoned: BTreeMap<ConnectionHandle, BTreeMap<u32, Abandoned>>,
    pub(crate) outliving: BTreeMap<ConnectionHandle, BTreeMap<u64, Signal>>,
    // ! keyed by dispatch alone: a connection the transport no longer holds leaves no orphan, and a
    // name a transport gives again finds none of its own
    pub(crate) closed: BTreeSet<u64>,
    pub(crate) refused: BTreeMap<ConnectionHandle, u64>,
    pub(crate) most: u64,
}

impl AnsweringCalls {
    /// Keeps a place for the resolver of the call `answering` on `handle`, which outlives that
    /// call, until it settles: by its dispatch, with its call's signal, aborted should its
    /// connection close first (spec 9.10).
    pub(crate) fn outlive(&mut self, (handle, answering): (&ConnectionHandle, &Answering)) {
        self.outliving
            .entry(Arc::clone(handle))
            .or_default()
            .insert(answering.dispatched, answering.signal.clone());
    }

    /// Gives back the place of the resolver of the dispatch `dispatched` as it settles, on its
    /// connection or among those of connections closed since.
    pub(crate) fn settle(&mut self, (handle, dispatched): (&ConnectionHandle, u64)) {
        if let Some(dispatches) = self.outliving.get_mut(handle)
            && dispatches.remove(&dispatched).is_some()
        {
            if dispatches.is_empty() {
                self.outliving.remove(handle);
            }

            return;
        }

        self.closed.remove(&dispatched);
    }

    /// Counts, among those of connections closed, a resolver its connection's close found running.
    pub(crate) fn outlive_closed(&mut self, dispatched: u64) {
        self.closed.insert(dispatched);
    }

    /// The calls `handle` has this side answer and those whose resolvers outlive them, together.
    pub(crate) fn tracked_on(&self, handle: &ConnectionHandle) -> u64 {
        let outliving = self
            .outliving
            .get(handle)
            .map_or(0, |dispatches| count_of(dispatches.len()));

        self.count_on(handle).saturating_add(outliving)
    }

    /// Counts a request refused past the calls answered and those outlived together, and gives the
    /// requests in a row so refused on `handle`.
    pub(crate) fn refused_past(&mut self, handle: &ConnectionHandle) -> u64 {
        let run = self.refused.entry(Arc::clone(handle)).or_insert(0);

        *run = run.saturating_add(1);

        *run
    }

    /// Sets the run of refusals on `handle` back, as a request reaches step 3 and is not refused
    /// past the calls answered and those outlived together: admitted, or refused at the first
    /// ceiling.
    pub(crate) fn admitted(&mut self, handle: &ConnectionHandle) {
        self.refused.remove(handle);
    }

    /// The signals of the resolvers that outlive their call on `handle`, or on every connection
    /// when none, which now count among those of connections closed.
    pub(crate) fn close_outliving(&mut self, handle: Option<&ConnectionHandle>) -> Vec<Signal> {
        let taken: Vec<BTreeMap<u64, Signal>> = match handle {
            Some(handle) => self.outliving.remove(handle).into_iter().collect(),
            None => core::mem::take(&mut self.outliving).into_values().collect(),
        };
        let mut signals = Vec::new();

        for (dispatched, signal) in taken.into_iter().flatten() {
            self.closed.insert(dispatched);
            signals.push(signal);
        }

        match handle {
            Some(handle) => {
                self.refused.remove(handle);
            }
            None => self.refused.clear(),
        }

        signals
    }

    pub(crate) fn get(&self, call: &CallAddress) -> Option<&Answering> {
        self.answering
            .get(&call.connection_handle)
            .and_then(|calls| calls.get(&call.call_id))
    }

    fn get_mut(&mut self, call: &CallAddress) -> Option<&mut Answering> {
        self.answering
            .get_mut(&call.connection_handle)
            .and_then(|calls| calls.get_mut(&call.call_id))
    }

    pub(crate) fn has(&self, call: &CallAddress) -> bool {
        self.get(call).is_some()
    }

    pub(crate) fn count_on(&self, handle: &ConnectionHandle) -> u64 {
        self.answering
            .get(handle)
            .map_or(0, |calls| count_of(calls.len()))
    }

    // ! a request is known by the id its dispatch drew, as the other sides know it by the very
    // header dispatched: an id no dispatch of the call drew finds nothing, and answers nothing

    /// Opens a call as its request is dispatched, `answering` holding the id its dispatch drew; a
    /// call abandoned on its call id is forgotten.
    pub(crate) fn open(&mut self, call: &CallAddress, answering: Answering) {
        self.forget_abandoned(call, None);
        self.answering
            .entry(Arc::clone(&call.connection_handle))
            .or_default()
            .insert(call.call_id, answering);
    }

    /// The call the dispatch `dispatched` opened, while it is open: none once another request
    /// opened its call id, and none for an id no dispatch of this call drew.
    pub(crate) fn answering_of(
        &self,
        (call, dispatched): (&CallAddress, u64),
    ) -> Option<&Answering> {
        self.get(call)
            .filter(|answering| answering.dispatched == dispatched)
    }

    /// The call the dispatch `dispatched` opened, while it is open, to change.
    pub(crate) fn answering_of_mut(
        &mut self,
        (call, dispatched): (&CallAddress, u64),
    ) -> Option<&mut Answering> {
        self.get_mut(call)
            .filter(|answering| answering.dispatched == dispatched)
    }

    /// The signal of the call `opened` names by its dispatch, while it is open.
    pub(crate) fn signal_of(&self, opened: (&CallAddress, u64)) -> Option<Signal> {
        self.answering_of(opened)
            .map(|answering| answering.signal.clone())
    }

    /// Whether the call `opened` names by its dispatch is still to be answered: once its answer
    /// goes out, or it is closed, taken, or its call id opened again, it is not.
    pub(crate) fn is_answering(&self, opened: (&CallAddress, u64)) -> bool {
        self.answering_of(opened)
            .is_some_and(|answering| !answering.is_answered)
    }

    /// Marks the call `opened` names by its dispatch answered as its answer goes out: a second
    /// goes nowhere, and the call stays until that answer closes it. Whether it was its.
    pub(crate) fn answer(&mut self, opened: (&CallAddress, u64)) -> bool {
        let Some(answering) = self.answering_of_mut(opened) else {
            return false;
        };

        answering.is_answered = true;

        true
    }

    /// Marks the calls open on `handle` as its session ends, whatever session each runs in: one
    /// that runs in its connection's was taken while that session held.
    pub(crate) fn end_session(&mut self, handle: &ConnectionHandle) {
        if let Some(calls) = self.answering.get_mut(handle) {
            for answering in calls.values_mut() {
                answering.is_past_session = true;
            }
        }
    }

    /// Whether the session of its connection ended since the call `opened` names was taken.
    pub(crate) fn is_past_session(&self, opened: (&CallAddress, u64)) -> bool {
        self.answering_of(opened)
            .is_some_and(|answering| answering.is_past_session)
    }

    /// Gives a call what it receives of its payload, until the call leaves; a call not open
    /// receives nothing.
    pub(crate) fn attach(&mut self, call: &CallAddress, receiving: RequestReceiving) {
        if let Some(answering) = self.get_mut(call) {
            answering.receiving = Some(receiving);
        }
    }

    /// What a call receives of its payload; none for a call that receives none.
    pub(crate) fn receiving_of(&self, call: &CallAddress) -> Option<&RequestReceiving> {
        self.get(call)
            .and_then(|answering| answering.receiving.as_ref())
    }

    pub(crate) fn abandoned_end_of(&self, call: &CallAddress) -> Option<u64> {
        self.abandoned
            .get(&call.connection_handle)
            .and_then(|calls| calls.get(&call.call_id))
            .map(|abandoned| abandoned.credit_end)
    }

    /// Forgets a call abandoned, and its timer, while it is the one of `only`, when given.
    pub(crate) fn forget_abandoned(&mut self, call: &CallAddress, only: Option<u64>) {
        if let Some(calls) = self.abandoned.get_mut(&call.connection_handle)
            && calls
                .get(&call.call_id)
                .is_some_and(|abandoned| only.is_none_or(|id| abandoned.id == id))
        {
            if let Some(mut abandoned) = calls.remove(&call.call_id) {
                cancel_timer(&mut abandoned.timer);
            }

            if calls.is_empty() {
                self.abandoned.remove(&call.connection_handle);
            }
        }
    }

    /// Takes a call out — only while it is the one `only` dispatched, when given.
    pub(crate) fn forget(&mut self, call: &CallAddress, only: Option<u64>) -> Option<Answering> {
        let calls = self.answering.get_mut(&call.connection_handle)?;

        if only.is_some_and(|dispatched| {
            calls
                .get(&call.call_id)
                .is_none_or(|answering| answering.dispatched != dispatched)
        }) {
            return None;
        }

        let answering = calls.remove(&call.call_id);

        if calls.is_empty() {
            self.answering.remove(&call.connection_handle);
        }

        answering
    }

    /// Takes every call out, `handle`'s alone when given, without aborting its signal. Forgets
    /// abandoned calls and cancels their timers on the same connections.
    pub(crate) fn take_all(
        &mut self,
        handle: Option<&ConnectionHandle>,
    ) -> Vec<(CallAddress, Answering)> {
        let handles: Vec<ConnectionHandle> = handle.map_or_else(
            || {
                let mut handles: BTreeSet<ConnectionHandle> =
                    self.answering.keys().cloned().collect();
                handles.extend(self.abandoned.keys().cloned());
                handles.into_iter().collect()
            },
            |handle| vec![Arc::clone(handle)],
        );
        let mut taken = Vec::new();
        for handle in handles {
            if let Some(calls) = self.answering.remove(&handle) {
                for (call_id, answering) in calls {
                    taken.push((
                        CallAddress {
                            connection_handle: Arc::clone(&handle),
                            call_id,
                        },
                        answering,
                    ));
                }
            }
            if let Some(calls) = self.abandoned.remove(&handle) {
                for (_, mut abandoned) in calls {
                    cancel_timer(&mut abandoned.timer);
                }
            }
        }
        taken
    }

    pub(crate) fn gauges(&self) -> Gauges {
        let mut gauges = Gauges::default();
        let largest = self
            .answering
            .values()
            .map(|calls| count_of(calls.len()))
            .max()
            .unwrap_or(0);

        gauges.ceilings.insert("largestAnsweringCalls", self.most);
        gauges.counts.insert(
            "abandonedCalls",
            self.abandoned
                .values()
                .map(|calls| count_of(calls.len()))
                .sum(),
        );
        gauges.counts.insert(
            "answeringCalls",
            self.answering
                .values()
                .map(|calls| count_of(calls.len()))
                .sum(),
        );
        gauges.counts.insert("largestAnsweringCalls", largest);

        // * the busiest connection's calls answered and those outlived together, within twice the
        // bound; and every resolver that outlives its call, those of connections closed among them
        let tracked = self
            .answering
            .keys()
            .chain(self.outliving.keys())
            .map(|handle| self.tracked_on(handle))
            .max()
            .unwrap_or(0);
        let outliving = self
            .outliving
            .values()
            .map(|dispatches| count_of(dispatches.len()))
            .sum::<u64>()
            .saturating_add(count_of(self.closed.len()));

        gauges
            .ceilings
            .insert("largestTrackedCalls", self.most.saturating_mul(2));
        gauges.counts.insert("largestTrackedCalls", tracked);
        gauges.counts.insert("outlivingResolvers", outliving);
        gauges
            .connection_handles
            .extend(self.answering.keys().cloned());
        gauges
            .connection_handles
            .extend(self.abandoned.keys().cloned());
        gauges
            .connection_handles
            .extend(self.outliving.keys().cloned());

        gauges
    }
}

// ── Announcements ──────────────────────────────────────────────────────────────────────────

/// What the side's answers announced of each connection's session: a token, none once it was told
/// its session ended, and nothing for a connection never told.
#[derive(Debug, Default)]
pub(crate) struct Announcements {
    announced: HashMap<ConnectionHandle, Option<SessionToken>>,
    // the connection whose next answer announces, changed or not
    again: Option<ConnectionHandle>,
}

/// What an announcement recorded, to undo should its answer not go out.
#[derive(Debug, Clone)]
pub(crate) struct Announced {
    handle: ConnectionHandle,
    current: Option<SessionToken>,
    previous: Previous,
}

// what a connection was told before an announcement: nothing, or a session or none
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Previous {
    Untold,
    Told(Option<SessionToken>),
}

impl Announcements {
    /// The credential an answer to `handle` announces now, the session being `current`: none when
    /// it changed nothing since the last announced.
    pub(crate) fn announce(
        &mut self,
        (handle, current): (&ConnectionHandle, Option<SessionToken>),
    ) -> Option<(crate::envelope::Credential, Announced)> {
        let previous = self
            .announced
            .get(handle)
            .copied()
            .map_or(Previous::Untold, Previous::Told);
        let is_unchanged = match previous {
            Previous::Told(told) => told == current,
            Previous::Untold => current.is_none(),
        };

        if self.again.take().as_ref() != Some(handle) && is_unchanged {
            return None;
        }

        self.announced.insert(Arc::clone(handle), current);

        let credential = current.map_or(
            crate::envelope::Credential::None,
            crate::envelope::Credential::Opaque,
        );

        Some((
            credential,
            Announced {
                handle: Arc::clone(handle),
                current,
                previous,
            },
        ))
    }

    /// Has the answer about to go to `handle`, an authentication's, announce its session, changed or
    /// not: over HTTP an older answer's NONE may come after it (spec 13.3, 15.5).
    pub(crate) fn again(&mut self, handle: &ConnectionHandle) {
        self.again = Some(Arc::clone(handle));
    }

    /// Undoes what an announcement recorded, unless something since recorded over it or forgot it.
    pub(crate) fn restore(&mut self, announced: Announced) {
        if self.announced.get(&announced.handle) == Some(&announced.current) {
            match announced.previous {
                Previous::Told(previous) => {
                    self.announced.insert(announced.handle, previous);
                }
                Previous::Untold => {
                    self.announced.remove(&announced.handle);
                }
            }
        }
    }

    pub(crate) fn forget(&mut self, handle: Option<&ConnectionHandle>) {
        match handle {
            Some(handle) => {
                self.announced.remove(handle);
            }
            None => self.announced.clear(),
        }
    }

    pub(crate) fn gauges(&self) -> Gauges {
        let mut gauges = Gauges::default();

        gauges
            .counts
            .insert("announced", count_of(self.announced.len()));
        gauges
            .connection_handles
            .extend(self.announced.keys().cloned());

        gauges
    }
}
