//! `spec/debug-records.json`, its events read as this side's own: what a source tells of each, and
//! the record written of it.

use core::num::NonZeroU16;
use core::time::Duration;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use crate::debug::debug_records::{DebugTold, debug_record_of};
use crate::debug::participant::{ParcelVerdict, ParticipantDebugEvent};
use crate::debug::{DebugDirection, DebugType, TracedEnvelope};
use crate::envelope::constants::{FailureScope, ProtocolCode, RouterSide};
use crate::envelope::read_header;
use crate::failures::errors::CallError;
use crate::failures::failure::Failure;
use crate::router::types::{ConnectionHandle, ResolvedRequestOptions};
use crate::runtime::duration::NEVER;
use crate::service::manager::{DebugEvent, Traced, TracedError};
use crate::testing::hexadecimal;

/// The failure a call of the file ended by.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FailureFixture {
    /// Its code.
    pub code: NonZeroU16,
    /// Its detail.
    pub detail: String,
    /// Its scope's number.
    pub scope: u8,
}

/// A call's options.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct OptionsFixture {
    /// Milliseconds, or `never`.
    pub timeout: Value,
    /// Its destination.
    pub destination_id: Option<u32>,
    /// Whether its timeout closes its connection.
    pub close_on_timeout: Option<bool>,
}

/// A step of a call.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[expect(missing_docs, reason = "the file's own names, one a member each")]
pub struct CallFixture {
    pub source: u32,
    pub service_id: u16,
    pub service_revision: u32,
    pub procedure_id: u16,
    pub procedure_name: String,
    pub started_at: i64,
    pub call_id: Option<u32>,
    pub connection_handle: Option<String>,
    pub direction: String,
    #[serde(rename = "type")]
    pub call_type: String,
    pub duration: Option<u64>,
    pub options: Option<OptionsFixture>,
    pub rx: Option<String>,
    pub tx: Option<String>,
    pub failure: Option<FailureFixture>,
    pub message: Option<String>,
    pub outcome: Option<String>,
}

/// An envelope, by its header's bytes.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[expect(missing_docs, reason = "the file's own names, one a member each")]
pub struct EnvelopeFixture {
    pub source: u32,
    pub at: i64,
    pub connection_handle: String,
    pub direction: String,
    pub bytes: String,
}

/// A connection opened or closed.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[expect(missing_docs, reason = "the file's own names, one a member each")]
pub struct ConnectionFixture {
    pub source: u32,
    pub at: i64,
    pub connection_handle: String,
    pub is_open: bool,
}

/// An event of a participant.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[expect(missing_docs, reason = "the file's own names, one a member each")]
pub struct ParticipantFixture {
    pub source: u32,
    pub at: i64,
    pub event: String,
    pub parcel_kind: Option<String>,
    pub direction: Option<String>,
    pub topic: Option<Vec<String>>,
    pub bytes: Option<usize>,
    pub layout: Option<u8>,
    pub flags: Option<u8>,
    pub sequence: Option<u64>,
    pub opener: Option<String>,
    pub connection: Option<u64>,
    pub connection_handle: Option<String>,
    pub id: Option<String>,
    pub incarnation: Option<String>,
    pub bound: Option<u64>,
    pub secure: Option<bool>,
    pub status: Option<u16>,
    pub carried_bytes: Option<usize>,
    pub more: Option<bool>,
    pub has_credential: Option<bool>,
    pub answers: Option<u64>,
    pub code: Option<u16>,
    pub verdict: Option<String>,
    pub awaited: Option<u64>,
    pub came: Option<u64>,
    pub state: Option<String>,
    pub ended: Option<Vec<u64>>,
    pub name: Option<String>,
    pub is_held: Option<bool>,
    pub group: Option<String>,
    pub report: Option<String>,
}

/// An event of the file, by its kind.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[expect(clippy::exhaustive_enums, reason = "the file's own kinds")]
pub enum EventFixture {
    /// A step of a call.
    Call(Box<CallFixture>),
    /// An envelope.
    Envelope(EnvelopeFixture),
    /// A connection.
    Connection(ConnectionFixture),
    /// A participant's event.
    Participant(Box<ParticipantFixture>),
}

fn direction_of(direction: &str) -> Result<DebugDirection, String> {
    match direction {
        "rx" => Ok(DebugDirection::Rx),
        "tx" => Ok(DebugDirection::Tx),
        _ => Err(format!("{direction} is no direction")),
    }
}

fn type_of(call_type: &str) -> Result<DebugType, String> {
    match call_type {
        "request" => Ok(DebugType::Request),
        "command" => Ok(DebugType::Command),
        "notification" => Ok(DebugType::Notification),
        _ => Err(format!("{call_type} is no type")),
    }
}

// the word of the file that is one this side writes
fn known_of(word: &str, words: &[&'static str]) -> Result<&'static str, String> {
    words
        .iter()
        .find(|known| **known == word)
        .copied()
        .ok_or_else(|| format!("{word} is no word of the companion"))
}

fn verdict_of(verdict: &str) -> Result<ParcelVerdict, String> {
    [
        ParcelVerdict::Advisory,
        ParcelVerdict::Copy,
        ParcelVerdict::DoesNotRead,
        ParcelVerdict::Loss,
        ParcelVerdict::NoParcel,
        ParcelVerdict::OffTopic,
        ParcelVerdict::PairNotHeld,
        ParcelVerdict::Retained,
        ParcelVerdict::Taken,
    ]
    .into_iter()
    .find(|known| known.as_str() == verdict)
    .ok_or_else(|| format!("{verdict} is no verdict"))
}

fn error_of(fixture: &CallFixture) -> Result<Option<TracedError>, String> {
    if let Some(FailureFixture {
        code,
        detail,
        scope,
    }) = &fixture.failure
    {
        let failure = if *scope == FailureScope::Application.number() {
            Failure::application(*code, detail)
        } else {
            Failure::protocol(ProtocolCode::new(*code), RouterSide::Server).saying(detail.as_str())
        };

        if failure.scope().number() != *scope {
            return Err(format!("{scope} is no scope"));
        }

        return Ok(Some(Arc::new(CallError::Failure(failure))));
    }

    let Some(message) = &fixture.message else {
        return Ok(None);
    };
    let ended = match fixture.outcome.as_deref() {
        None => return Ok(Some(Arc::new(std::io::Error::other(message.clone())))),
        Some("cancelled") => CallError::Cancelled(fixture.call_id),
        Some("closed") => CallError::Disconnected(message.clone()),
        Some("timeout") => CallError::TimedOut(
            fixture
                .options
                .as_ref()
                .map(options_of)
                .transpose()?
                .ok_or("a timeout has its options")?
                .timeout,
        ),
        Some(outcome) => return Err(format!("{outcome} is no outcome")),
    };

    Ok(Some(Arc::new(ended)))
}

fn options_of(fixture: &OptionsFixture) -> Result<ResolvedRequestOptions, String> {
    let timeout = match fixture.timeout.as_u64() {
        Some(milliseconds) => Duration::from_millis(milliseconds),
        None if fixture.timeout == "never" => NEVER,
        None => return Err(format!("{} is no timeout", fixture.timeout)),
    };

    Ok(ResolvedRequestOptions {
        destination_id: fixture.destination_id,
        close_on_timeout: fixture.close_on_timeout,
        ..ResolvedRequestOptions::new(timeout)
    })
}

fn traced(text: &str) -> Traced {
    Arc::new(text.to_owned())
}

fn call_of(fixture: &CallFixture) -> Result<Value, String> {
    let event = DebugEvent {
        call_id: fixture.call_id,
        connection_handle: fixture.connection_handle.as_deref().map(Arc::from),
        direction: direction_of(&fixture.direction)?,
        duration: fixture.duration,
        options: fixture.options.as_ref().map(options_of).transpose()?,
        procedure_id: fixture.procedure_id,
        procedure_name: fixture.procedure_name.clone(),
        rx: fixture.rx.as_deref().map(traced),
        service_id: fixture.service_id,
        service_revision: fixture.service_revision,
        started_at: fixture.started_at,
        tx: fixture.tx.as_deref().map(traced),
        call_type: type_of(&fixture.call_type)?,
    };
    let error = error_of(fixture)?;

    Ok(debug_record_of(
        fixture.source,
        DebugTold::Call {
            error: error.as_ref(),
            event: &event,
        },
    ))
}

// an envelope's own bytes, read by this side's codec and traced as its router does
fn envelope_of(fixture: &EnvelopeFixture) -> Result<Value, String> {
    let read = read_header(
        &hexadecimal::bytes_of(&fixture.bytes).ok_or("the entry is no hexadecimal")?,
        RouterSide::Client,
    )
    .map_err(|refused| refused.to_string())?
    .ok_or("the entry is no header")?;
    let handle: ConnectionHandle = Arc::from(fixture.connection_handle.as_str());

    Ok(debug_record_of(
        fixture.source,
        DebugTold::Envelope {
            at: fixture.at,
            direction: direction_of(&fixture.direction)?,
            envelope: &TracedEnvelope::new(&handle, &read.header),
        },
    ))
}

fn participant_of(fixture: &ParticipantFixture) -> Result<Value, String> {
    let event = ParticipantDebugEvent {
        event: known_of(&fixture.event, &["parcel", "link", "names", "report"])?,
        direction: fixture.direction.as_deref().map(direction_of).transpose()?,
        topic: fixture.topic.clone(),
        bytes: fixture.bytes,
        layout: fixture.layout,
        kind: fixture.parcel_kind.clone(),
        flags: fixture.flags,
        sequence: fixture.sequence,
        opener: fixture.opener.clone(),
        connection: fixture.connection,
        connection_handle: fixture.connection_handle.as_deref().map(Arc::from),
        id: fixture.id.clone(),
        incarnation: fixture.incarnation.clone(),
        bound: fixture.bound,
        secure: fixture.secure,
        status: fixture.status,
        carried_bytes: fixture.carried_bytes,
        more: fixture.more,
        has_credential: fixture.has_credential,
        answers: fixture.answers,
        code: fixture.code,
        verdict: fixture.verdict.as_deref().map(verdict_of).transpose()?,
        awaited: fixture.awaited,
        came: fixture.came,
        state: fixture
            .state
            .as_deref()
            .map(|state| known_of(state, &["up", "down", "taken-over", "stopped"]))
            .transpose()?,
        ended: fixture.ended.clone(),
        name: fixture.name.clone(),
        is_held: fixture.is_held,
        group: fixture.group.clone(),
        report: fixture.report.clone(),
    };

    Ok(debug_record_of(
        fixture.source,
        DebugTold::Participant {
            at: fixture.at,
            event: &event,
        },
    ))
}

/// The record this side makes of an event of the file.
///
/// # Errors
///
/// What the event holds that this side has no word for.
pub fn record_of(event: &EventFixture) -> Result<Value, String> {
    match event {
        EventFixture::Call(call) => call_of(call),
        EventFixture::Envelope(envelope) => envelope_of(envelope),
        EventFixture::Connection(connection) => Ok(debug_record_of(
            connection.source,
            DebugTold::Connection {
                at: connection.at,
                connection_handle: &Arc::from(connection.connection_handle.as_str()),
                is_open: connection.is_open,
            },
        )),
        EventFixture::Participant(participant) => participant_of(participant),
    }
}
