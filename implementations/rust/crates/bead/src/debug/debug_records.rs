//! What a debugging point tells a tool of what its sources tell it (debugging 14.3 to 14.6;
//! decision 0065): each event, made a record of JSON's own values, no payload in it.

use std::sync::Arc;

use serde_json::{Map, Value};

use super::participant::ParticipantDebugEvent;
use super::{DebugDirection, TracedEnvelope};
use crate::envelope::EnvelopeHeader;
use crate::failures::errors::{CallError, ResolverError};
use crate::failures::failure::Failure;
use crate::router::types::{ConnectionHandle, ResolvedRequestOptions, RouterError};
use crate::runtime::duration::NEVER;
use crate::service::manager::{DebugEvent, TracedError};

#[cfg(test)]
mod tests;

/// The bytes of UTF-8 a record keeps of a detail, a message, a report and a topic (debugging 14.4).
const MAXIMUM_TEXT_BYTES: usize = 1_024;

/// What a source tells while it is watched, by its kind.
#[derive(Debug, Clone, Copy)]
pub(crate) enum DebugTold<'a> {
    /// A step of a call, as a service manager's `debug` tells it.
    Call {
        /// What the call failed with; none for a step that did not fail.
        error: Option<&'a TracedError>,
        /// The step.
        event: &'a DebugEvent,
    },
    /// An envelope a router of either side traced.
    Envelope {
        /// When it was traced, on its router's clock, in milliseconds since the epoch.
        at: i64,
        /// Whether it went out or came in.
        direction: DebugDirection,
        /// The envelope, its credential by its scheme alone.
        envelope: &'a TracedEnvelope,
    },
    /// A connection that opened or closed.
    Connection {
        /// When it did, on its router's clock, in milliseconds since the epoch.
        at: i64,
        /// The connection, as its envelopes name it.
        connection_handle: &'a ConnectionHandle,
        /// Whether it opened.
        is_open: bool,
    },
    /// An event of a broker's participant.
    Participant {
        /// When it was told, on the participant's clock, in milliseconds since the epoch.
        at: i64,
        /// The event.
        event: &'a ParticipantDebugEvent,
    },
}

/// What hears a source, on whichever thread its events are made.
pub(crate) type DebugToldListener = Arc<dyn Fn(DebugTold<'_>) + Send + Sync>;

type Record = Map<String, Value>;

// a text cut at what a record keeps, back to the start of the character the cut fell in
fn cut_of(text: &str) -> String {
    text.char_indices()
        .take_while(|(index, character)| {
            index.saturating_add(character.len_utf8()) <= MAXIMUM_TEXT_BYTES
        })
        .map(|(_, character)| character)
        .collect()
}

// the members given, but those that have no value
fn record_of<const COUNT: usize>(members: [(&str, Option<Value>); COUNT]) -> Record {
    members
        .into_iter()
        .filter_map(|(name, value)| value.map(|value| (name.to_owned(), value)))
        .collect()
}

fn when_true(flag: bool) -> Option<Value> {
    flag.then_some(Value::Bool(true))
}

// the failure a step's error is, however its layer carries it
fn failure_in(error: &TracedError) -> Option<&Failure> {
    if let Some(failure) = error.downcast_ref::<Failure>() {
        return Some(failure);
    }

    if let Some(CallError::Failure(failure)) = error.downcast_ref::<CallError>() {
        return Some(failure);
    }

    if let Some(RouterError::Failure(failure)) = error.downcast_ref::<RouterError>() {
        return Some(failure);
    }

    let ResolverError::Other(inner) = error.downcast_ref::<ResolverError>()?;

    inner.downcast_ref::<Failure>()
}

// how a call this side made ended with no answer (debugging 9.6)
fn outcome_of(error: &TracedError) -> Option<Value> {
    match error.downcast_ref::<CallError>()? {
        CallError::TimedOut(_) => Some("timeout".into()),
        CallError::Cancelled(_) => Some("cancelled".into()),
        CallError::Disconnected(_) => Some("closed".into()),
        CallError::Failure(_)
        | CallError::ReadyState(_)
        | CallError::Refused(_)
        | CallError::Other(_) => None,
    }
}

fn error_of((error, direction): (&TracedError, DebugDirection)) -> Value {
    Value::Object(failure_in(error).map_or_else(
        || {
            record_of([
                ("message", Some(cut_of(&error.to_string()).into())),
                (
                    "outcome",
                    // a call answered ends with an answer, whatever error its resolver met on a
                    // call of its own
                    (direction == DebugDirection::Rx)
                        .then(|| outcome_of(error))
                        .flatten(),
                ),
            ])
        },
        |failure| {
            record_of([
                ("code", Some(failure.code().get().into())),
                (
                    "detail",
                    (!failure.detail().is_empty()).then(|| cut_of(failure.detail()).into()),
                ),
                ("scope", Some(failure.scope().number().into())),
            ])
        },
    ))
}

fn timeout_of(options: &ResolvedRequestOptions) -> Value {
    if options.timeout == NEVER {
        Value::from("never")
    } else {
        u64::try_from(options.timeout.as_millis())
            .unwrap_or(u64::MAX)
            .into()
    }
}

fn call_of((error, event): (Option<&TracedError>, &DebugEvent)) -> Record {
    let options = event.options.as_ref();

    record_of([
        ("callId", event.call_id.map(Value::from)),
        (
            "closeOnTimeout",
            options
                .and_then(|options| options.close_on_timeout)
                .map(Value::from),
        ),
        (
            "connectionHandle",
            event.connection_handle.as_deref().map(Value::from),
        ),
        (
            "destinationId",
            options
                .and_then(|options| options.destination_id)
                .map(Value::from),
        ),
        ("direction", Some(event.direction.as_str().into())),
        ("duration", event.duration.map(Value::from)),
        (
            "error",
            error.map(|error| error_of((error, event.direction))),
        ),
        ("procedureId", Some(event.procedure_id.into())),
        ("procedureName", Some(event.procedure_name.as_str().into())),
        ("serviceId", Some(event.service_id.into())),
        ("serviceRevision", Some(event.service_revision.into())),
        ("startedAt", Some(event.started_at.into())),
        ("timeout", options.map(timeout_of)),
        ("type", Some(event.call_type.as_str().into())),
    ])
}

// a header's fields, each flag when it is true, its credential by its scheme's number alone
fn header_of(envelope: &TracedEnvelope) -> Record {
    let header = &envelope.header;
    let mut record = match header {
        EnvelopeHeader::Request(request) => record_of([
            ("destinationId", request.destination_id.map(Value::from)),
            ("opensSubscription", when_true(request.opens_subscription)),
            ("paced", when_true(request.paced)),
            ("procedureId", Some(request.procedure_id.into())),
            ("serviceId", Some(request.service_id.into())),
            ("total", request.total.map(Value::from)),
        ]),
        EnvelopeHeader::Result(result) => record_of([("total", result.total.map(Value::from))]),
        EnvelopeHeader::Chunk(chunk) => record_of([
            ("isLast", Some(chunk.is_last.into())),
            ("offset", Some(chunk.offset.into())),
        ]),
        EnvelopeHeader::Credit(credit) => record_of([
            ("creditEnd", Some(credit.credit_end.into())),
            ("paced", when_true(credit.paced)),
        ]),
        EnvelopeHeader::Failure(_)
        | EnvelopeHeader::Notification(_)
        | EnvelopeHeader::Cancel(_) => Record::new(),
    };

    record.extend(record_of([
        ("callId", Some(header.call_id().into())),
        (
            "credentialScheme",
            envelope.credential_scheme.map(|scheme| scheme.get().into()),
        ),
        ("kind", Some(header.kind().byte().into())),
    ]));
    record
}

fn participant_of(event: &ParticipantDebugEvent) -> Record {
    record_of([
        ("answers", event.answers.map(Value::from)),
        ("awaited", event.awaited.map(Value::from)),
        ("bound", event.bound.map(Value::from)),
        ("bytes", event.bytes.map(Value::from)),
        ("came", event.came.map(Value::from)),
        ("carriedBytes", event.carried_bytes.map(Value::from)),
        ("code", event.code.map(Value::from)),
        ("connection", event.connection.map(Value::from)),
        (
            "connectionHandle",
            event.connection_handle.as_deref().map(Value::from),
        ),
        (
            "direction",
            event.direction.map(|direction| direction.as_str().into()),
        ),
        ("ended", event.ended.clone().map(Value::from)),
        ("event", Some(event.event.into())),
        ("flags", event.flags.map(Value::from)),
        ("group", event.group.as_deref().map(Value::from)),
        ("hasCredential", event.has_credential.map(Value::from)),
        ("id", event.id.as_deref().map(Value::from)),
        ("incarnation", event.incarnation.as_deref().map(Value::from)),
        ("isHeld", event.is_held.map(Value::from)),
        ("layout", event.layout.map(Value::from)),
        ("more", event.more.map(Value::from)),
        ("name", event.name.as_deref().map(Value::from)),
        ("opener", event.opener.as_deref().map(Value::from)),
        ("parcelKind", event.kind.as_deref().map(Value::from)),
        (
            "report",
            event.report.as_deref().map(|report| cut_of(report).into()),
        ),
        ("secure", event.secure.map(Value::from)),
        ("sequence", event.sequence.map(Value::from)),
        ("state", event.state.map(Value::from)),
        ("status", event.status.map(Value::from)),
        (
            "topic",
            event
                .topic
                .as_ref()
                .map(|levels| cut_of(&levels.join("\0")).split('\0').collect()),
        ),
        (
            "verdict",
            event.verdict.map(|verdict| verdict.as_str().into()),
        ),
    ])
}

/// What the source numbered `source` told, as a record (debugging 14.3): a JSON object, a member
/// that has no value left out.
#[must_use]
pub(crate) fn debug_record_of(source: u32, told: DebugTold<'_>) -> Value {
    let (kind, mut record) = match told {
        DebugTold::Call { error, event } => ("call", call_of((error, event))),
        DebugTold::Envelope {
            at,
            direction,
            envelope,
        } => (
            "envelope",
            record_of([
                ("at", Some(at.into())),
                (
                    "connectionHandle",
                    Some((*envelope.connection_handle).into()),
                ),
                ("direction", Some(direction.as_str().into())),
                ("header", Some(Value::Object(header_of(envelope)))),
            ]),
        ),
        DebugTold::Connection {
            at,
            connection_handle,
            is_open,
        } => (
            "connection",
            record_of([
                ("at", Some(at.into())),
                ("connectionHandle", Some((**connection_handle).into())),
                ("isOpen", Some(is_open.into())),
            ]),
        ),
        DebugTold::Participant { at, event } => {
            let mut record = participant_of(event);

            record.insert("at".to_owned(), at.into());
            ("participant", record)
        }
    };

    record.extend(record_of([
        ("kind", Some(kind.into())),
        ("source", Some(source.into())),
    ]));

    Value::Object(record)
}
