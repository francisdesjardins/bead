//! The calls a side starts (spec 9, 10, 12): each request drawn its call id and held until its
//! answer, its timer and its cancel, the answer and the result's transfer paired with it, and its
//! call id reserved once it ends.

use core::time::Duration;
use std::sync::Arc;

use bytes::Bytes;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::debug::metrics::{CallEnding, ProcedureSeries};
use crate::envelope::constants::{CredentialScheme, ProtocolCode};
use crate::envelope::{
    CancelHeader, ChunkHeader, Credential, Envelope, EnvelopeHeader, RequestHeader, header_bytes_of,
};
use crate::failures::errors::{CallError, ProgrammerError};
use crate::failures::failure::{Failure, ProcedureAddress, byte_count_of};
use crate::router::core::{
    Answer, CallSignal, Deliver, Side, admit, deliver, grant_credit, microseconds_of,
    receive_unplaced, reported, reported_call, send_reporting,
};
use crate::router::parts::{
    CallReply, OnSent, OpeningOf, PendingRequest, Placed, Placement, Reservation, ResultReceiving,
    SendingFor, budget_wait_of, cancel_timer,
};
use crate::router::transfer::{Chunk, ChunkOutcome, OutgoingTransfer};
use crate::router::types::{
    CallAddress, ConnectionHandle, ResolvedRequestOptions, RouterActivity, RouterResult,
    reservation_of,
};
use crate::runtime::clock::SharedClock;
use crate::runtime::duration::{NEVER, hold};
use crate::transport::caught;

/// The protocol's own service (spec 16.3).
pub(crate) const PROTOCOL_SERVICE: u16 = 0;

/// A side's own step on its state as a call's id is drawn.
pub(crate) type OnDrawn<S> = Box<dyn FnOnce(&mut S, u32) + Send>;

/// What a call that waited goes with: the credential it presents, and the time it has left.
#[derive(Debug, Clone)]
pub(crate) struct Going {
    pub(crate) credential: Option<Credential>,
    pub(crate) timeout: Duration,
}

/// What a call that waited goes on by, or fails with.
pub(crate) type Goes<S> = Box<dyn FnOnce(&mut S, Result<Going, CallError>) + Send>;

/// A call that waits before it goes: how long it may, its signal, and what it goes on by.
pub(crate) struct Wait<S> {
    pub(crate) go: Goes<S>,
    pub(crate) signal: Option<CancellationToken>,
    pub(crate) timeout: Duration,
}

/// What a call waits for before it goes, in a place of its own.
pub(crate) type Waits<S> = Box<dyn FnOnce(&mut S, Wait<S>) + Send>;

// a call as it goes, in the turn it was made or once it waited
struct Leaving<S> {
    payload: Bytes,
    reply: MadeReply,
    request: CoreRequest<S>,
    signal: Option<CallSignal>,
    timeout: Duration,
}

/// A call this side makes, as its router hands it to its core.
pub(crate) struct CoreRequest<S> {
    pub(crate) connection_handle: ConnectionHandle,
    pub(crate) credential: Option<Credential>,
    // its side's own step on its state as its call id is drawn, before the application hears it
    // and before its request goes out: a subscription bound anew
    pub(crate) on_drawn: Option<OnDrawn<S>>,
    pub(crate) on_call_id: Option<Box<dyn FnOnce(u32) + Send>>,
    pub(crate) on_sent: Option<OnSent>,
    pub(crate) opens_subscription: bool,
    pub(crate) paced: bool,
    pub(crate) options: ResolvedRequestOptions,
    pub(crate) procedure: ProcedureAddress,
    pub(crate) maximum_payload_bytes: Option<u64>,
    pub(crate) refusal: Option<CallError>,
    pub(crate) series: Option<ProcedureSeries>,
    // its options' signal, held since the call was made; none, held as its turn starts
    pub(crate) signal: Option<CallSignal>,
    pub(crate) transport_credential: Option<String>,
    // none, and it goes in this turn (spec 13.14)
    pub(crate) waits: Option<Waits<S>>,
}

impl<S> core::fmt::Debug for CoreRequest<S> {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        formatter
            .debug_struct("CoreRequest")
            .field("connection_handle", &self.connection_handle)
            .field("procedure", &self.procedure)
            .finish_non_exhaustive()
    }
}

// a call's count, ended as its caller is told: its series, and its start on its router's clock
struct Counting {
    series: ProcedureSeries,
    clock: SharedClock,
    started_at: Duration,
}

// what a call made settles through: its caller's reply, and its count while its router counts
// * one type, counted or not, so the box that holds it is the same size either way, and a counted
// call allocates not a byte more (spec/debugging.md 3.3, 3.4)
struct MadeReply {
    reply: CallReply,
    counting: Option<Counting>,
}

impl MadeReply {
    // its count ended as `outcome` says, then its caller told
    fn settle(self, outcome: Result<RouterResult, CallError>) {
        if let Some(Counting {
            series,
            clock,
            started_at,
        }) = self.counting
        {
            let elapsed = clock.monotonic().saturating_sub(started_at);

            series.end(made_ending_of(&outcome), microseconds_of(elapsed));
        }

        (self.reply)(outcome);
    }
}

/// How a call this side made ended, by what its router settled it with (spec/debugging.md 9.6).
pub(crate) fn made_ending_of(outcome: &Result<RouterResult, CallError>) -> CallEnding {
    match outcome {
        Ok(_) => CallEnding::Result,
        Err(CallError::Failure(failure)) => CallEnding::of_failure(failure.code(), failure.scope()),
        Err(CallError::TimedOut(_)) => CallEnding::Timeout,
        Err(CallError::Cancelled(_)) => CallEnding::Cancelled,
        Err(CallError::Disconnected(_)) => CallEnding::Closed,
        Err(_) => CallEnding::Error,
    }
}

/// Refuses a credential no header of its request holds, whatever its payload (spec 4.4).
///
/// # Errors
///
/// A [`ProgrammerError`] for a header that would pass 1,020 bytes.
pub(crate) fn assert_header_holds<S>(request: &CoreRequest<S>) -> Result<(), ProgrammerError> {
    let is_asked = request.credential.as_ref().is_some_and(|credential| {
        !matches!(
            credential.scheme(),
            CredentialScheme::OPAQUE | CredentialScheme::ELSEWHERE
        )
    });

    header_bytes_of(&EnvelopeHeader::Request(RequestHeader {
        call_id: 1,
        service_id: request.procedure.service_id.max(1),
        procedure_id: request.procedure.procedure_id.max(1),
        destination_id: request.options.destination_id,
        opens_subscription: request.opens_subscription,
        paced: request.paced,
        total: None,
        credential: if is_asked {
            request.credential.clone()
        } else {
            None
        },
    }))
    .map(|_| ())
}

// how long a call id stays reserved once its call ends: as its timeout says — and, once its result
// came in part, as long as the peer keeps the call abandoned, should that be longer
fn reserved_for(request: &PendingRequest, transfer_inactivity: Duration) -> Option<Duration> {
    if request.receiving.is_none() {
        request.timeout
    } else {
        Some(reservation_of(request.timeout).max(transfer_inactivity))
    }
}

/// Reserves this side's `call_id` on its connection for `timeout`, or the default time for none
/// or never: reserved twice, the later end stands. One whose timer the clock refuses lasts until its
/// connection closes: ! never free before its later end (spec 10.3; decision 0011).
pub(crate) fn reserve<S: Side>(state: &mut S, (call, timeout): (&CallAddress, Option<Duration>)) {
    let core = state.core();
    let lasts = reservation_of(timeout);
    let ends = core.now().saturating_add(lasts);
    let previous = core
        .pending
        .reservations
        .get(&call.connection_handle)
        .and_then(|reserved| reserved.get(&call.call_id))
        .map(|reservation| reservation.ends);

    if previous.is_some_and(|previous| previous >= ends) {
        return;
    }

    if let Some(mut previous) = core
        .pending
        .reservations
        .get_mut(&call.connection_handle)
        .and_then(|reserved| reserved.remove(&call.call_id))
    {
        cancel_timer(&mut previous.timer);
    }

    let id = core.draw_id();
    let forgotten = call.clone();
    let timer = core.after(lasts, move |state: &mut S| {
        state.core().pending.forget_reservation(&forgotten, id);
    });

    let timer = super::core::timer_of(state, (timer, &call.connection_handle));

    state
        .core()
        .pending
        .reservations
        .entry(Arc::clone(&call.connection_handle))
        .or_default()
        .insert(call.call_id, Reservation { ends, id, timer });
}

// tells the peer a call this side opened is cancelled, once, and reserves its call id in the same
// turn, so nothing drawn meanwhile takes it
fn send_cancel<S: Side>(state: &mut S, (call, timeout): (&CallAddress, Option<Duration>)) {
    let core = state.core();

    // a disposed router sends nothing; a call id reserved already had its cancel
    if core.is_disposed()
        || core
            .pending
            .is_reserved(call.call_id, &call.connection_handle)
    {
        return;
    }

    reserve(state, (call, timeout));
    send_reporting(
        state,
        (
            Envelope::Cancel {
                header: CancelHeader {
                    call_id: call.call_id,
                },
            },
            &call.connection_handle,
        ),
    );
}

// takes a call out — only while it is the one of `only`, when given — what it holds going with it:
// its timer, and the transfers it sends and receives
fn forget<S: Side>(
    state: &mut S,
    (call, only): (&CallAddress, Option<u64>),
) -> Option<PendingRequest> {
    let core = state.core();
    let mut request = core.pending.forget(call, only)?;

    cancel_timer(&mut request.timer);

    if let Some(receiving) = &request.receiving {
        let admitted = core.receivings.close(receiving.transfer);

        admit(state, admitted);
    }

    if request.sending {
        state
            .core()
            .sendings
            .close(call, SendingFor::Request(request.id));
    }

    Some(request)
}

// settles a call this side made, once
fn settle(request: &mut PendingRequest, outcome: Result<RouterResult, CallError>) {
    if let Some(reply) = request.reply.take() {
        // ! cancellation settles the caller before its deferred cleanup; an answer read in that turn
        // takes the pending call out, but cannot change that settlement
        reply(if has_cancelled(request.signal.as_ref()) {
            Err(CallError::Cancelled(Some(request.call_id)))
        } else {
            outcome
        });
    }
}

fn has_cancelled(signal: Option<&CallSignal>) -> bool {
    signal.is_some_and(CallSignal::has_cancelled)
}

// whether a call its connection's close, or its router's dispose, ends now is its signal's, ended as
// that was made (spec 9.1)
fn came_first<S: Side>(state: &mut S, signal: Option<&CallSignal>) -> bool {
    if state.core().is_disposed() {
        has_cancelled(signal)
    } else {
        signal.is_some_and(|signal| signal.is_among(&state.core().ended_first))
    }
}

/// Settles a call [`take_all`] gave, its connection closed or its router disposed of.
pub(crate) fn disconnect<S: Side>(state: &mut S, (mut request, reason): (PendingRequest, &str)) {
    if let Some(reply) = request.reply.take() {
        reply(Err(if came_first(state, request.signal.as_ref()) {
            CallError::Cancelled(Some(request.call_id))
        } else {
            CallError::Disconnected(reason.to_owned())
        }));
    }
}

// ends a call this side waits on before its answer came whole: forgotten first, so what it holds
// goes with it, then the peer told to cancel it, then the caller told; a call ended already ends no
// more
fn end_pending<S: Side>(state: &mut S, (reason, call, id): (CallError, &CallAddress, u64)) {
    let inactivity = state.core().limits.transfer_inactivity_timeout;
    let Some(mut request) = forget(state, (call, Some(id))) else {
        return;
    };

    send_cancel(state, (call, reserved_for(&request, inactivity)));
    settle(&mut request, Err(reason));
}

// sets a waiting call's timer going again: past `delay`, it times out; none for never, nor for a
// call ended already. One the clock refuses leaves the one before it running, reported, and ends the
// call with none before (decision 0011)
fn wait<S: Side>(state: &mut S, (delay, call, id): (Option<Duration>, &CallAddress, u64)) {
    let core = state.core();

    if !core.pending.is(call, id) {
        return;
    }

    let timer = delay
        .filter(|&delay| delay != NEVER && !delay.is_zero())
        .map(|delay| {
            let ended = call.clone();

            core.after(delay, move |state: &mut S| {
                end_pending(state, (CallError::TimedOut(delay), &ended, id));
            })
        });

    let timer = match timer.transpose() {
        Ok(timer) => timer,
        // ! a timer that cannot be armed before its request went ends the call with nothing sent,
        // no cancel and no call id reserved, as the other sides' requesters throw before their
        // delivery; once it went, the peer is told to cancel it
        Err(error) => {
            let core = state.core();
            let (is_bounded, is_sent) =
                core.pending
                    .get(call)
                    .filter(|request| request.id == id)
                    .map_or((false, false), |request| {
                        // a result that waits for the budget bounds its call by its wait (spec 12.4)
                        let waits = request.receiving.as_ref().is_some_and(|receiving| {
                            core.receivings.is_waiting(receiving.transfer)
                        });

                        (request.timer.is_some() || waits, request.is_sent)
                    });

            if is_bounded {
                state.report(
                    reported_call(CallError::Refused(error)),
                    &call.connection_handle,
                );
            } else if is_sent {
                end_pending(state, (CallError::Refused(error), call, id));
            } else if let Some(mut request) = forget(state, (call, Some(id))) {
                settle(&mut request, Err(CallError::Refused(error)));
            }

            return;
        }
    };
    if let Some(request) = state.core().pending.get_mut(call) {
        cancel_timer(&mut request.timer);
        request.timer = timer;
    } else if let Some(timer) = timer {
        timer.cancel();
    }
}

// arms the wait of a result's opening the budget does not admit yet, in its transfer's timer, as a
// request's is: still waiting once it passes, its call ends with the refusal, cancelled, as one past
// its limit does
fn wait_for_budget<S: Side>(
    state: &mut S,
    ((call, id), (transfer, total)): ((&CallAddress, u64), (u64, u64)),
) {
    let core = state.core();

    if !core.pending.is(call, id) {
        return;
    }

    let wait = budget_wait_of(&core.limits);
    let ended = call.clone();
    let timer = core.after(wait, move |state: &mut S| {
        let core = state.core();

        if !core.receivings.is_waiting(transfer) {
            return;
        }

        let Some(request) = core.pending.get(&ended).filter(|request| request.id == id) else {
            return;
        };
        let Some(receiving) = &request.receiving else {
            return;
        };
        let failure = core
            .failure(ProtocolCode::CAPACITY_EXCEEDED)
            .saying(format!(
                "a total of {} waited {} milliseconds for the budget",
                byte_count_of(total),
                wait.as_millis()
            ))
            .of_call(Some(request.procedure), request.destination_id)
            .about(&EnvelopeHeader::Result(receiving.header.clone()));

        end_pending(state, (CallError::Failure(failure), &ended, id));
    });

    match timer {
        Ok(timer) => {
            let core = state.core();

            // held by its wait alone, which its admission lets go of
            if let Some(request) = core.pending.get_mut(call) {
                cancel_timer(&mut request.timer);
            }

            if let Some(receiving) = core.receivings.get_mut(transfer) {
                receiving.timer = Some(timer);
            } else {
                timer.cancel();
            }
        }
        // ! a timer that cannot be armed ends the call, as one its inactivity cannot wait on
        Err(error) => end_pending(state, (CallError::Refused(error), call, id)),
    }
}

/// A call's transfer progressing, or its result admitted: it waits on its inactivity anew.
pub(crate) fn request_progress<S: Side>(state: &mut S, (call, id): (&CallAddress, u64)) {
    let inactivity = state.core().limits.transfer_inactivity_timeout;

    wait(state, (Some(inactivity), call, id));
}

/// Sends one chunk of a request's transfer: the last one handed off, its call waits on its timeout.
pub(crate) fn send_request_chunk<S: Side>(
    state: &mut S,
    (call, id, chunk): (&CallAddress, u64, Chunk),
) {
    let envelope = Placement::chunk_envelope_of(call.call_id, &chunk);
    let mut options = Deliver::to(&call.connection_handle);
    let is_last = chunk.is_last;
    let (handed, settled) = (call.clone(), call.clone());

    options.is_credential = state.core().authentication.as_ref() == Some(&(call.clone(), id));
    options.on_hand_off = Some(Box::new(move |state: &mut S| {
        if is_last {
            // the last one handed off, the call waits on its timeout — unless a result opened as it
            // went, which waits on its own inactivity
            let timeout = state
                .core()
                .pending
                .get(&handed)
                .filter(|request| request.id == id && request.receiving.is_none())
                .map(|request| request.timeout);

            if let Some(timeout) = timeout {
                wait(state, (timeout, &handed, id));
            }
        } else {
            request_progress(state, (&handed, id));
        }
    }));
    options.then = Some(Box::new(
        move |state: &mut S, outcome: Result<(), CallError>| {
            match outcome {
                Ok(()) if is_last => {
                    state.activity(RouterActivity::Request, &settled.connection_handle);
                }
                Ok(()) => {}
                // one that cannot go out ends the call: the peer, which holds a part of it, cancels it
                Err(error) => end_pending(state, (error, &settled, id)),
            }
        },
    ));
    deliver(state, (envelope, options));
}

// a hook of the application's, called within the turn: what it panics is its throw (decision 0044)
fn hooked<C: FnOnce()>(hook: C) -> Result<(), CallError> {
    caught(("a hook", hook)).map_err(|panicked| CallError::Other(Arc::new(panicked)))
}

// the hand-off of a request, whole or a transfer's opening: sent, heard
fn on_request_hand_off<S: Side>(state: &mut S, (call, id): (&CallAddress, u64)) {
    let heard = state
        .core()
        .pending
        .get_mut(call)
        .filter(|request| request.id == id)
        .and_then(|request| {
            request.is_sent = true;

            request
                .on_sent
                .as_mut()
                .map(|on_sent| hooked(|| on_sent(true)))
        });

    // ! a hook that panics fails its own call, though it went: the call ends as a timeout ends it,
    // the peer told to cancel it, then settled with the panic; the transport refusing it after
    // tells the hook nothing more
    if let Some(Err(error)) = heard {
        end_pending(state, (error, call, id));
    }
}

// a request the transport refused, after it was handed over or before: heard, the call rejected
fn on_request_refused<S: Side>(state: &mut S, (call, id, error): (&CallAddress, u64, CallError)) {
    if let Some(mut request) = forget(state, (call, Some(id))) {
        // handed over, then refused by the transport: nothing of it went out; a hook that panics
        // fails the call with its panic
        let heard = if request.is_sent
            && let Some(on_sent) = request.on_sent.as_mut()
        {
            hooked(|| on_sent(false))
        } else {
            Ok(())
        };

        settle(&mut request, Err(heard.err().unwrap_or(error)));
    }
}

/// Makes a call: it settles as its answer, its timer, its signal or its connection does.
#[expect(
    clippy::too_many_lines,
    reason = "a call judged through each step of spec 9.1 in its order, before it waits or goes"
)]
pub(crate) fn request<S: Side>(
    state: &mut S,
    (payload, mut request, reply): (Bytes, CoreRequest<S>, CallReply),
) {
    let core = state.core();
    let procedure = request.procedure;
    let destination_id = request.options.destination_id;
    let handle = Arc::clone(&request.connection_handle);

    // what no call can take draws nothing, and is no call: it is not counted
    if request.maximum_payload_bytes == Some(0) {
        return reply(Err(CallError::Refused(ProgrammerError::new(
            "a payload's limit is a whole number above 0, not 0",
        ))));
    }

    let timeout = match hold("a call's timeout", request.options.timeout) {
        Ok(timeout) => timeout,
        Err(error) => return reply(Err(CallError::Refused(error))),
    };

    // ! a credential no header of its request holds, whatever its payload, is a programmer's
    // error, thrown before the call starts and not counted (spec 4.4)
    if let Err(error) = assert_header_holds(&request) {
        return reply(Err(CallError::Refused(error)));
    }

    let signal = request.signal.take().or_else(|| {
        request
            .options
            .signal
            .as_ref()
            .map(|signal| core.disposal.watch((signal, &request.connection_handle)))
    });

    // an aborted signal draws nothing
    if has_cancelled(signal.as_ref()) {
        return reply(Err(CallError::Cancelled(None)));
    }

    // the series it counts into, a requester's or _OTHER's; none while the router counts nothing
    let series = core.metrics.as_ref().map(|metrics| {
        request
            .series
            .clone()
            .unwrap_or_else(|| metrics.other_client().clone())
    });
    // * read only for a call counted (spec/debugging.md 3.1)
    let started_at = if series.is_some() {
        core.now()
    } else {
        Duration::ZERO
    };

    // * the call starts once nothing makes it a programmer's error, and ends wherever its router
    // settles it, each refusal after counted
    if let Some(series) = &series {
        series.start();
    }

    let reply = MadeReply {
        reply,
        counting: series.map(|series| Counting {
            series,
            clock: Arc::clone(&state.core().clock),
            started_at,
        }),
    };

    if let Some(refusal) = request.refusal {
        return reply.settle(Err(refusal));
    }

    let is_protocols = procedure.service_id == PROTOCOL_SERVICE;
    let core = state.core();
    // ! a call that waits for an authentication has its place already, and the authentication takes
    // one only while no call waits for it (spec 13.14)
    let authenticating = u64::from(
        core.authentication
            .as_ref()
            .is_some_and(|(call, id)| core.pending.is(call, *id)),
    );
    let waiting = if is_protocols {
        0
    } else {
        core.waiting.saturating_sub(authenticating)
    };

    // ! past the calls its peer answers at once, it fails before it goes, drawing no call id
    if core.pending.count_on(&handle).saturating_add(waiting) >= core.limits.maximum_answering_calls
    {
        let failure = core
            .failure(ProtocolCode::CAPACITY_EXCEEDED)
            .saying(format!(
                "the calls waiting on {handle} are {} at most",
                core.limits.maximum_answering_calls
            ))
            .of_call(Some(procedure), destination_id);

        return reply.settle(Err(CallError::Failure(failure)));
    }

    let Some(waits) = request.waits.take() else {
        return go(
            state,
            Leaving {
                payload,
                reply,
                request,
                signal,
                timeout,
            },
        );
    };
    let token = signal.as_ref().map(|signal| signal.token().clone());

    core.waiting = core.waiting.saturating_add(1);
    waits(
        state,
        Wait {
            timeout,
            signal: token,
            go: Box::new(move |state: &mut S, waited| {
                let core = state.core();

                core.waiting = core.waiting.saturating_sub(1);

                match waited {
                    // ! ended as its connection authenticated, ahead of this turn: it goes nowhere
                    Ok(_) if has_cancelled(signal.as_ref()) => {
                        reply.settle(Err(CallError::Cancelled(None)));
                    }
                    Ok(Going {
                        credential,
                        timeout,
                    }) => {
                        request.credential = credential;
                        go(
                            state,
                            Leaving {
                                payload,
                                reply,
                                request,
                                signal,
                                timeout,
                            },
                        );
                    }
                    Err(reason) => {
                        // ! its signal is heard in a later turn, maybe behind the close's or the
                        // dispose's; its timer ends it in its own
                        let is_cancelled = !matches!(reason, CallError::TimedOut(_))
                            && came_first(state, signal.as_ref());

                        reply.settle(Err(if is_cancelled {
                            CallError::Cancelled(None)
                        } else {
                            reason
                        }));
                    }
                }
            }),
        },
    );
}

// what a call goes out as, in the place it has: in the turn it was made, or once it waited
#[expect(
    clippy::too_many_lines,
    reason = "a call made through each step of spec 9.1 in its order"
)]
fn go<S: Side>(
    state: &mut S,
    Leaving {
        payload,
        reply,
        request,
        signal,
        timeout,
    }: Leaving<S>,
) {
    let procedure = request.procedure;
    let destination_id = request.options.destination_id;
    let handle = Arc::clone(&request.connection_handle);
    let fail =
        |failure: Failure| CallError::Failure(failure.of_call(Some(procedure), destination_id));

    let Some(call_id) = draw_call_id(state, &handle) else {
        let failure = state
            .core()
            .failure(ProtocolCode::CAPACITY_EXCEEDED)
            .saying(format!("every call id of {handle} is in use"));

        return reply.settle(Err(fail(failure)));
    };
    let header = RequestHeader {
        call_id,
        service_id: procedure.service_id,
        procedure_id: procedure.procedure_id,
        destination_id,
        opens_subscription: request.opens_subscription,
        paced: request.paced,
        total: None,
        credential: request.credential.clone(),
    };
    let core = state.core();
    // how it goes is decided before anything is kept of it: past its limit, nothing goes
    let maximum_payload_bytes = core
        .placement
        .payload_limit_of(request.maximum_payload_bytes);
    let placed = match core.placement.transfer_of(
        &payload,
        (
            &EnvelopeHeader::Request(header.clone()),
            maximum_payload_bytes,
        ),
    ) {
        Ok(placed) => placed,
        Err(failure) => {
            return reply.settle(Err(fail(failure.about(&EnvelopeHeader::Request(header)))));
        }
    };
    let id = core.draw_id();
    let call = CallAddress {
        connection_handle: Arc::clone(&handle),
        call_id,
    };
    let (ended, watched) = oneshot::channel::<()>();
    let token = signal.as_ref().map(|signal| signal.token().clone());

    core.pending.add(
        &call,
        PendingRequest {
            id,
            call_id,
            destination_id,
            is_sent: false,
            maximum_payload_bytes,
            on_sent: request.on_sent,
            procedure,
            receiving: None,
            reply: Some(Box::new(move |outcome| {
                drop(ended);
                reply.settle(outcome);
            })),
            sending: false,
            signal,
            timeout: Some(timeout),
            timer: None,
        },
    );

    if let Some(token) = token {
        watch_signal(state, ((token, watched), (call.clone(), id)));
    }

    if procedure.service_id == PROTOCOL_SERVICE {
        state.core().authentication = Some((call.clone(), id));
    }

    // * its side's own step, within the turn: a subscription's call bound anew cancels the call
    // bound before ahead of its own request, as the other sides' facades do (decision 0045)
    if let Some(on_drawn) = request.on_drawn {
        on_drawn(state, call_id);
    }

    // ! a hook that panics fails its own call, and nothing of it goes out, as one that throws
    // rejects its call on the TypeScript side
    if let Some(on_call_id) = request.on_call_id
        && let Err(error) = hooked(|| on_call_id(call_id))
    {
        if let Some(mut request) = forget(state, (&call, Some(id))) {
            settle(&mut request, Err(error));
        }

        return;
    }

    let transport_credential = request.transport_credential;

    if let Placed::Transfer(outgoing) = placed {
        return send_request(
            state,
            ((outgoing, header), (transport_credential, &call, id)),
        );
    }

    wait(state, (Some(timeout), &call, id));

    // ! a call its timer could not wait on is settled already: nothing of it goes out
    if !state.core().pending.is(&call, id) {
        return;
    }

    let mut options = Deliver::to(&handle);
    let (handed, refused) = (call.clone(), call);

    options.credential = transport_credential;
    options.is_credential = header.service_id == PROTOCOL_SERVICE;
    options.on_hand_off = Some(Box::new(move |state: &mut S| {
        on_request_hand_off(state, (&handed, id));
    }));
    options.then = Some(Box::new(
        move |state: &mut S, outcome: Result<(), CallError>| match outcome {
            Ok(()) => state.activity(RouterActivity::Request, &refused.connection_handle),
            Err(error) => on_request_refused(state, (&refused, id, error)),
        },
    ));
    deliver(state, (Envelope::Request { header, payload }, options));
}

// a call id of this side's for `handle`, skipping those waited on, reserved, or in use by the side
fn draw_call_id<S: Side>(state: &mut S, handle: &ConnectionHandle) -> Option<u32> {
    let mut candidate = state.core().pending.draw((handle, |_| false))?;
    let first = candidate;

    // the side's own call ids in use, a subscription's, are skipped too
    loop {
        if !state.is_call_id_in_use(candidate, handle) {
            return Some(candidate);
        }

        candidate = state.core().pending.draw((handle, |_| false))?;

        if candidate == first {
            return None;
        }
    }
}

// a call's signal: cancelled, the call ends — the peer told first, when its request went out
fn watch_signal<S: Side>(
    state: &mut S,
    ((signal, watched), (call, id)): (
        (CancellationToken, oneshot::Receiver<()>),
        (CallAddress, u64),
    ),
) {
    let owner = state.core().owner.clone();

    state.core().owner.cover(async move {
        // * waits no longer than its call: settled, the call drops what it was watched by
        let ended = CancellationToken::new();
        let watching = ended.clone();
        let cancelled_first = watching
            .run_until_cancelled(async move {
                tokio::pin!(watched);

                let cancel = signal.cancelled();

                tokio::pin!(cancel);

                core::future::poll_fn(|context| {
                    use core::future::Future;

                    if cancel.as_mut().poll(context).is_ready() {
                        return core::task::Poll::Ready(true);
                    }

                    watched.as_mut().poll(context).map(|_ended| false)
                })
                .await
            })
            .await;

        drop(ended);

        if cancelled_first == Some(true) {
            owner.offer(Box::new(move |state: &mut S| {
                cancelled(state, (&call, id));
            }));
        }
    });
}

// ended by its signal: gone out and unanswered, the peer is told before the caller hears of it,
// so a call made again in its place goes out behind the cancel
fn cancelled<S: Side>(state: &mut S, (call, id): (&CallAddress, u64)) {
    let inactivity = state.core().limits.transfer_inactivity_timeout;
    let Some(mut request) = forget(state, (call, Some(id))) else {
        return;
    };

    if request.is_sent {
        send_cancel(state, (call, reserved_for(&request, inactivity)));
    }

    settle(&mut request, Err(CallError::Cancelled(Some(call.call_id))));
}

// a request as a transfer: its opening, then each chunk credited; the call waits on the transfer's
// inactivity, then on its own timeout once the last chunk is handed off
fn send_request<S: Side>(
    state: &mut S,
    ((outgoing, header), (transport_credential, call, id)): (
        (OutgoingTransfer, RequestHeader),
        (Option<String>, &CallAddress, u64),
    ),
) {
    let opening = outgoing.opening();
    let total = outgoing.total();

    request_progress(state, (call, id));

    // ! a call its timer could not wait on is settled already: nothing of it goes out
    if !state.core().pending.is(call, id) {
        return;
    }

    // kept before its opening goes, so a credit that comes back as it goes finds it
    let core = state.core();

    core.sendings
        .open(call, (outgoing, SendingFor::Request(id)));

    if let Some(request) = core.pending.get_mut(call) {
        request.sending = true;
    }

    let mut options = Deliver::to(&call.connection_handle);
    let (handed, refused) = (call.clone(), call.clone());

    options.credential = transport_credential;
    options.is_credential = header.service_id == PROTOCOL_SERVICE;
    options.on_hand_off = Some(Box::new(move |state: &mut S| {
        on_request_hand_off(state, (&handed, id));
    }));
    options.then = Some(Box::new(
        move |state: &mut S, outcome: Result<(), CallError>| {
            if let Err(error) = outcome {
                on_request_refused(state, (&refused, id, error));
            }
        },
    ));
    deliver(
        state,
        (
            Envelope::Request {
                header: RequestHeader {
                    total: Some(total),
                    ..header
                },
                payload: opening,
            },
            options,
        ),
    );
}

/// Cancels a call this side opened: one still waiting is rejected, the peer is sent a cancel, and
/// the call id is reserved for `timeout`, the call's own when it is waiting and none is given.
pub(crate) fn cancel<S: Side>(state: &mut S, (call, timeout): (&CallAddress, Option<Duration>)) {
    let inactivity = state.core().limits.transfer_inactivity_timeout;
    let request = forget(state, (call, None));

    // a request the transport never had leaves nothing at the other end to cancel
    match request {
        None => send_cancel(state, (call, timeout)),
        Some(mut request) => {
            if request.is_sent {
                let timeout = timeout.or(request.timeout);
                let reserved = if request.receiving.is_none() {
                    timeout
                } else {
                    Some(reservation_of(timeout).max(inactivity))
                };

                send_cancel(state, (call, reserved));
            }

            // heard after the cancel went out, so a call made again in its place goes out behind it
            settle(&mut request, Err(CallError::Cancelled(Some(call.call_id))));
        }
    }
}

/// A chunk of a call's result: the call is this side's.
pub(crate) fn receive_result_chunk<S: Side>(
    state: &mut S,
    (header, call, chunk): (ChunkHeader, CallAddress, Chunk),
) {
    let core = state.core();
    let handle = Arc::clone(&call.connection_handle);
    let length = u64::try_from(chunk.bytes.len()).unwrap_or(u64::MAX);
    let pending = core.pending.get(&call).map(|request| {
        (
            request.id,
            request.receiving.clone(),
            request.procedure,
            request.destination_id,
        )
    });
    let Some((id, Some(receiving), procedure, destination_id)) = pending else {
        // one on a call id reserved was on its way, and is dropped in silence
        if core.pending.is_reserved(call.call_id, &handle) {
            return;
        }

        let is_open = pending.is_some();

        return receive_unplaced(state, ((header, length, &handle), (None, is_open)));
    };
    let ResultReceiving {
        header: result_header,
        transfer,
    } = receiving;

    match core.receivings.place(transfer, &chunk) {
        Err(failure) => {
            let reason = CallError::Failure(failure.of_call(Some(procedure), destination_id));

            end_pending(state, (reason, &call, id));
        }
        // bytes placed are progress
        Ok(ChunkOutcome::Placed) => {
            request_progress(state, (&call, id));

            grant_credit(state, transfer);
        }
        Ok(ChunkOutcome::Complete) => {
            let core = state.core();
            let inactivity = core.limits.transfer_inactivity_timeout;
            let (payload, admitted) = core.receivings.complete(transfer);

            admit(state, admitted);

            // out before it settles; what its credit let the peer send may still come, and its call
            // id stays reserved, for it to be dropped in silence
            if let Some(mut request) = forget(state, (&call, Some(id))) {
                reserve(state, (&call, reserved_for(&request, inactivity)));
                settle(
                    &mut request,
                    Ok(RouterResult {
                        header: result_header,
                        payload,
                    }),
                );
                state.activity(RouterActivity::Response, &handle);
            }
        }
        // a chunk that brings nothing new is dropped in silence
        Ok(ChunkOutcome::Duplicate) => {}
    }
}

/// A result or a failure from the peer, paired with the call it answers.
#[expect(
    clippy::too_many_lines,
    reason = "an answer paired with its call, whole or as a transfer, as the other sides pair it"
)]
pub(crate) fn receive_answer<S: Side>(
    state: &mut S,
    (answer, handle, may_overtake): (Answer, &ConnectionHandle, bool),
) {
    let header = match &answer {
        Answer::Result(header, _) => EnvelopeHeader::Result(header.clone()),
        Answer::Failure(header, _) => EnvelopeHeader::Failure(header.clone()),
    };
    let call = CallAddress {
        connection_handle: Arc::clone(handle),
        call_id: header.call_id(),
    };

    state.on_answer_received(&header, handle);

    let core = state.core();
    let side = core.side;
    let inactivity = core.limits.transfer_inactivity_timeout;
    let pending = core.pending.get(&call).map(|request| {
        (
            request.id,
            request.receiving.is_some(),
            request.procedure,
            request.destination_id,
            request.maximum_payload_bytes,
        )
    });
    let Some((id, is_receiving, procedure, destination_id, maximum_payload_bytes)) = pending else {
        // a failure may end a call the side keeps open once answered — a subscription — which the
        // side takes; anything else answers no call
        if let Answer::Failure(failure_header, failure) = &answer
            && state.on_unpaired_failure((failure_header, failure), handle)
        {
            return;
        }

        // one on a call id reserved is late, and dropped in silence
        if state.core().pending.is_reserved(call.call_id, handle) {
            return;
        }

        let failure = state
            .core()
            .failure(ProtocolCode::CALL_UNKNOWN)
            .about(&header);

        return state.report(reported(failure), handle);
    };

    match answer {
        Answer::Failure(failure_header, record) => {
            // out before it settles, so the same response again pairs with nothing; a result it
            // received in part goes with it, its call id reserved
            if let Some(mut request) = forget(state, (&call, Some(id))) {
                if is_receiving {
                    reserve(state, (&call, reserved_for(&request, inactivity)));
                }

                let failure = Failure::received(&record, side)
                    .of_call(Some(procedure), destination_id)
                    .overtaking(may_overtake)
                    .about(&EnvelopeHeader::Failure(failure_header));

                settle(&mut request, Err(CallError::Failure(failure)));
                state.activity(RouterActivity::Response, handle);
            }
        }
        Answer::Result(result_header, payload) => {
            // a result that comes in a transfer answered the call: another answers nothing
            if is_receiving {
                let failure = state
                    .core()
                    .failure(ProtocolCode::ENVELOPE_MALFORMED)
                    .saying(format!(
                        "call {} is answered already, by a transfer",
                        call.call_id
                    ))
                    .about(&header);

                return state.report(reported(failure), handle);
            }

            let Some(total) = result_header.total else {
                if let Some(mut request) = forget(state, (&call, Some(id))) {
                    settle(
                        &mut request,
                        Ok(RouterResult {
                            header: result_header,
                            payload,
                        }),
                    );
                    state.activity(RouterActivity::Response, handle);
                }

                return;
            };

            // a transfer's opening is not its result: one refused ends the call, and the peer is
            // told to cancel it; opened, the call waits on the rest
            let core = state.core();
            let opened = if total > maximum_payload_bytes {
                Err(core.placement.too_large_of(total, maximum_payload_bytes))
            } else {
                let opening_bytes = core
                    .placement
                    .opening_bytes_of(&EnvelopeHeader::Result(result_header.clone()));

                core.receivings.open(
                    &payload,
                    OpeningOf {
                        call: &call,
                        total,
                        opening_bytes,
                    },
                )
            };
            let (transfer, admitted) = match opened {
                Ok(opened) => (opened.id, opened.admitted),
                Err(failure) => {
                    let reason = CallError::Failure(
                        failure
                            .of_call(Some(procedure), destination_id)
                            .about(&EnvelopeHeader::Result(result_header)),
                    );

                    return end_pending(state, (reason, &call, id));
                }
            };

            // kept before its first credit goes, so a chunk that credit brings at once finds it;
            // kept as well while it waits, so a cancel or a close ends it as it ends one admitted
            if let Some(request) = state.core().pending.get_mut(&call) {
                request.receiving = Some(ResultReceiving {
                    header: result_header,
                    transfer,
                });
            }

            // * one that waits for the budget is held by its wait alone, in its transfer's timer,
            // and granted nothing until admitted (spec 12.4, 12.8)
            if !admitted {
                return wait_for_budget(state, ((&call, id), (transfer, total)));
            }

            request_progress(state, (&call, id));

            grant_credit(state, transfer);
        }
    }
}

/// An answer of this layout that does not read: it ends the call it answers, if one waits.
pub(crate) fn gate_malformed_answer<S: Side>(
    state: &mut S,
    ((failure, call_id, handle), is_reported): ((Failure, u32, &ConnectionHandle), bool),
) {
    let call = CallAddress {
        connection_handle: Arc::clone(handle),
        call_id,
    };
    let pending = state
        .core()
        .pending
        .get(&call)
        .map(|request| (request.id, request.procedure, request.destination_id));
    let Some((id, procedure, destination_id)) = pending else {
        // an answer of this layout on a call id reserved is late, and dropped in silence
        if state.core().pending.is_reserved(call_id, handle) {
            return;
        }

        if !is_reported {
            state.report(reported(failure), handle);
        }

        return;
    };

    // the call it answers would otherwise wait out its timeout; the peer is told
    end_pending(
        state,
        (
            CallError::Failure(failure.of_call(Some(procedure), destination_id)),
            &call,
            id,
        ),
    );
}

/// A chunk of this layout that does not read: it ends the result's transfer it was for.
pub(crate) fn gate_malformed_result_chunk<S: Side>(
    state: &mut S,
    ((failure, call_id, handle), is_reported): ((Failure, u32, &ConnectionHandle), bool),
) {
    let call = CallAddress {
        connection_handle: Arc::clone(handle),
        call_id,
    };
    let core = state.core();
    let invalid = core
        .failure(ProtocolCode::CHUNK_INVALID)
        .saying(failure.detail().to_owned());
    let pending = core
        .pending
        .get(&call)
        .filter(|request| request.receiving.is_some())
        .map(|request| (request.id, request.procedure, request.destination_id));

    if let Some((id, procedure, destination_id)) = pending {
        return end_pending(
            state,
            (
                CallError::Failure(invalid.of_call(Some(procedure), destination_id)),
                &call,
                id,
            ),
        );
    }

    if state.core().pending.is_reserved(call_id, handle) {
        return;
    }

    if !is_reported {
        state.report(reported(failure), handle);
    }
}

/// Takes every call waiting on one connection, or on all, out of the pending calls, for each to be
/// given to [`disconnect`] after.
pub(crate) fn take_all<S: Side>(
    state: &mut S,
    handle: Option<&ConnectionHandle>,
) -> Vec<PendingRequest> {
    let mut waiting = state.core().pending.take_all(handle);

    for request in &mut waiting {
        cancel_timer(&mut request.timer);
    }

    waiting
}

/// Ends each call its signal ended, its peer told: asked once the dispose was made, ahead of the
/// state's mark, past which nothing goes (spec 10.1).
pub(crate) fn end_cancelled<S: Side>(state: &mut S) {
    let ended: Vec<(CallAddress, u64)> = state
        .core()
        .pending
        .pending
        .iter()
        .flat_map(|(connection_handle, calls)| {
            calls
                .values()
                .filter(|request| has_cancelled(request.signal.as_ref()))
                .map(|request| {
                    (
                        CallAddress {
                            connection_handle: Arc::clone(connection_handle),
                            call_id: request.call_id,
                        },
                        request.id,
                    )
                })
        })
        .collect();

    for (call, id) in ended {
        cancelled(state, (&call, id));
    }
}

/// Whether `call_id` of this side's is reserved on `handle`.
#[cfg(any(test, feature = "testing"))]
pub(crate) fn is_reserved<S: Side>(
    state: &mut S,
    (call_id, handle): (u32, &ConnectionHandle),
) -> bool {
    state.core().pending.is_reserved(call_id, handle)
}
