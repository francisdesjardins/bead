//! A failure, as a router raises it or receives it: whose code it is, the code, why, and — deduced,
//! never sent — which side raised it and where (spec 7, 8.1).

use core::fmt;
use core::num::NonZeroU16;
use std::borrow::Cow;
use std::error::Error;
use std::sync::Arc;

use crate::envelope::constants::{FailureScope, ProtocolCode, RouterSide};
use crate::envelope::{EnvelopeHeader, FailureRecord};
use crate::failures::escaped::{escaped_of, write_escaped};
use crate::failures::violations::{Violation, violations_of};

#[cfg(test)]
mod tests;

/// Where a failure comes from: raised here, received from the peer, or received through a relay.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum FailureOrigin {
    /// Raised by this side.
    Local,
    /// Raised by the peer, through no relay.
    Peer,
    /// Received through a relay, whose side raised it is not known.
    Relayed,
}

/// A procedure, by its service and its own number in that service.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ProcedureAddress {
    /// Its service's id, from 1 to 65535.
    pub service_id: u16,
    /// Its id in its service, from 1 to 65535.
    pub procedure_id: u16,
}

/// A failure: whose code it is, the code, why, and, deduced, which side raised it and where.
///
/// Raised here, it is [`FailureOrigin::Local`], of this router's side; received through no
/// relay, the peer's; received through a relay, of no known side.
#[derive(Debug, Clone)]
pub struct Failure {
    code: NonZeroU16,
    scope: FailureScope,
    detail: String,
    origin: FailureOrigin,
    relays: u8,
    side: Option<RouterSide>,
    procedure: Option<ProcedureAddress>,
    destination_id: Option<u32>,
    may_overtake: bool,
    header: Option<Box<EnvelopeHeader>>,
    source: Option<Arc<dyn Error + Send + Sync>>,
}

impl Failure {
    /// One of the protocol's failures, raised by a router of `side`, its detail empty.
    #[must_use]
    pub fn protocol(code: ProtocolCode, side: RouterSide) -> Self {
        Self::local(code.get(), (FailureScope::Protocol, Some(side)))
    }

    /// A procedure's own failure, of `code`, saying `detail`: what a resolver answers with.
    #[must_use]
    pub fn application(code: NonZeroU16, detail: &str) -> Self {
        let mut failure = Self::local(code, (FailureScope::Application, None));

        detail.clone_into(&mut failure.detail);

        failure
    }

    // a failure raised here
    fn local(code: NonZeroU16, (scope, side): (FailureScope, Option<RouterSide>)) -> Self {
        Self {
            code,
            scope,
            detail: String::new(),
            origin: FailureOrigin::Local,
            relays: 0,
            side,
            procedure: None,
            destination_id: None,
            may_overtake: false,
            header: None,
            source: None,
        }
    }

    /// The failure a record received by a router of `side` stands for: through no relay, the
    /// peer's, of the other side; through a relay, of no known side.
    #[must_use]
    pub fn received(record: &FailureRecord, side: RouterSide) -> Self {
        let is_relayed = record.relays > 0;

        Self {
            code: record.code,
            scope: record.scope,
            detail: record.detail.clone(),
            origin: if is_relayed {
                FailureOrigin::Relayed
            } else {
                FailureOrigin::Peer
            },
            relays: record.relays,
            side: if is_relayed { None } else { Some(side.peer()) },
            procedure: None,
            destination_id: None,
            may_overtake: false,
            header: None,
            source: None,
        }
    }

    // A failure the router answers in its resolver's place is raised here, on this side.
    pub(crate) fn answered(record: &FailureRecord, side: RouterSide) -> Self {
        let mut failure = Self::local(record.code, (record.scope, Some(side)));

        failure.detail.clone_from(&record.detail);
        failure.relays = record.relays;

        failure
    }

    // A failure a gateway answered as an HTTP problem, which no envelope carried: the peer's, of no
    // side it names (transcoding 12.4).
    #[cfg(feature = "gateway")]
    pub(crate) fn answered_over_http(code: NonZeroU16, scope: FailureScope) -> Self {
        let mut failure = Self::local(code, (scope, None));

        failure.origin = FailureOrigin::Peer;

        failure
    }

    /// The same failure, saying `detail`.
    #[must_use]
    pub fn saying<D: Into<String>>(mut self, detail: D) -> Self {
        self.detail = detail.into();
        self
    }

    /// The same failure, about the envelope `header` said, kept without its credential.
    #[must_use]
    pub fn about(mut self, header: &EnvelopeHeader) -> Self {
        self.header = Some(Box::new(header.redacted()));
        self
    }

    /// The same failure, of the call to `procedure`, behind `destination_id` when given.
    #[must_use]
    pub fn of_call(
        mut self,
        procedure: Option<ProcedureAddress>,
        destination_id: Option<u32>,
    ) -> Self {
        self.procedure = procedure;
        self.destination_id = destination_id;
        self
    }

    /// The same failure, come by a way that keeps no order with its call's own answer.
    #[must_use]
    pub fn overtaking(mut self, may_overtake: bool) -> Self {
        self.may_overtake = may_overtake;
        self
    }

    /// The same failure, caused by `source`.
    #[must_use]
    pub fn caused_by(mut self, source: Arc<dyn Error + Send + Sync>) -> Self {
        self.source = Some(source);
        self
    }

    /// Its code, the protocol's or the procedure's own.
    #[must_use]
    pub fn code(&self) -> NonZeroU16 {
        self.code
    }

    /// Whose code it is.
    #[must_use]
    pub fn scope(&self) -> FailureScope {
        self.scope
    }

    /// Why, in its raiser's words; empty when it says nothing. It is raw, as it came: the
    /// failure's message writes it escaped (spec 7.7, 7.8).
    #[must_use]
    pub fn detail(&self) -> &str {
        &self.detail
    }

    /// Where it comes from.
    #[must_use]
    pub fn origin(&self) -> FailureOrigin {
        self.origin
    }

    /// The relays it crossed: 0 when the peer raised it.
    #[must_use]
    pub fn relays(&self) -> u8 {
        self.relays
    }

    /// The side that raised it, when known.
    #[must_use]
    pub fn side(&self) -> Option<RouterSide> {
        self.side
    }

    /// The procedure the call asked for, which a failure envelope does not repeat.
    #[must_use]
    pub fn procedure(&self) -> Option<ProcedureAddress> {
        self.procedure
    }

    /// What the call went to behind the peer, as the call named it.
    #[must_use]
    pub fn destination_id(&self) -> Option<u32> {
        self.destination_id
    }

    /// Whether it came by a way that keeps no order with the call's own answer, which it may
    /// overtake: over HTTP, a listen's batch (spec 15.9).
    #[must_use]
    pub fn may_overtake(&self) -> bool {
        self.may_overtake
    }

    /// The envelope that said it, without its credential; none for one raised before any envelope.
    #[must_use]
    pub fn header(&self) -> Option<&EnvelopeHeader> {
        self.header.as_deref()
    }

    /// Whether this is the protocol's own failure.
    #[must_use]
    pub fn is_protocol(&self) -> bool {
        self.scope == FailureScope::Protocol
    }

    /// Whether this is one of the protocol's `codes`.
    #[must_use]
    pub fn is_protocol_code(&self, codes: &[ProtocolCode]) -> bool {
        self.scope == FailureScope::Protocol && codes.iter().any(|code| code.get() == self.code)
    }

    /// Whether this is one of the protocol's `codes`, raised by the known `side`.
    /// A failure received through a relay has no known side and matches none.
    #[must_use]
    pub fn is_protocol_code_from(&self, codes: &[ProtocolCode], side: RouterSide) -> bool {
        self.side == Some(side) && self.is_protocol_code(codes)
    }

    /// Whether this is the procedure's own failure.
    #[must_use]
    pub fn is_application(&self) -> bool {
        self.scope == FailureScope::Application
    }

    /// Whether this is one of the procedure's own `codes`, never a protocol code of the same number.
    #[must_use]
    pub fn is_application_code(&self, codes: &[u16]) -> bool {
        self.is_application() && codes.contains(&self.code.get())
    }

    /// Its code as the protocol's, for a failure of the protocol's scope.
    #[must_use]
    pub fn protocol_code(&self) -> Option<ProtocolCode> {
        (self.scope == FailureScope::Protocol).then(|| ProtocolCode::new(self.code))
    }

    /// Its record, as an envelope writes it: its code, its relays, its scope and its detail.
    #[must_use]
    pub fn record(&self) -> FailureRecord {
        FailureRecord {
            code: self.code,
            scope: self.scope,
            detail: self.detail.clone(),
            relays: self.relays,
        }
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.origin == FailureOrigin::Local {
            formatter.write_str("local ")?;
        }

        match self.side {
            Some(side) => write!(formatter, "{side}")?,
            None => formatter.write_str("unknown side")?,
        }

        let is_protocol = self.scope == FailureScope::Protocol;

        write!(
            formatter,
            " {} failure {}",
            if is_protocol {
                "protocol"
            } else {
                "application"
            },
            self.code
        )?;

        if let Some(name) = self.protocol_code().and_then(ProtocolCode::name) {
            write!(formatter, " {name}")?;
        }

        if let (false, Some(procedure)) = (is_protocol, self.procedure) {
            write!(
                formatter,
                " (service {}, procedure {})",
                procedure.service_id, procedure.procedure_id
            )?;
        }

        if self.relays > 0 {
            write!(
                formatter,
                ", through {} {}",
                self.relays,
                if self.relays == 1 { "relay" } else { "relays" }
            )?;
        }

        if !self.detail.is_empty() {
            formatter.write_str(": ")?;
            write_detail(formatter, self)?;
        }

        Ok(())
    }
}

// a failure's detail as its message writes it (spec 7.7): the violations it gives, or its text
fn write_detail(formatter: &mut fmt::Formatter<'_>, failure: &Failure) -> fmt::Result {
    let read = violations_of(failure);
    let text = failure.detail.strip_suffix('\n').unwrap_or(&failure.detail);

    // * each violation is a line, and the closing one: a text after it, a single line feed aside, has
    // the detail written whole, since no reader gives it
    let is_listed = if read.more.is_none() && !read.stopped {
        !read.violations.is_empty()
    } else {
        text.matches('\n').count() == read.violations.len()
    };

    if !is_listed {
        return write_escaped(formatter, &failure.detail);
    }

    if read.violations.is_empty() {
        // a closing line alone: how many were left out, or that its side stopped
        formatter.write_str("no violation written")?;

        return match read.more {
            _ if read.stopped => formatter.write_str(", stopped at the first"),
            None | Some(0) => Ok(()),
            Some(more) => write!(formatter, ", {more} left out"),
        };
    }

    for (index, violation) in read.violations.iter().enumerate() {
        if index > 0 {
            formatter.write_str("; ")?;
        }

        write_violation(formatter, violation)?;
    }

    // how many were left out, that their side stopped, or no count given
    match read.more {
        _ if read.stopped => formatter.write_str(", then stopped"),
        None => formatter.write_str(", the count not given"),
        Some(0) => Ok(()),
        Some(more) => write!(formatter, ", and {more} more"),
    }
}

// a violation as the message writes it: its field, its words, then its rule in parentheses
fn write_violation(formatter: &mut fmt::Formatter<'_>, violation: &Violation) -> fmt::Result {
    let path = violation.field_path.as_deref().map(escaped_of);
    let field = if violation.for_key {
        Some(path.map_or_else(|| "key".to_owned(), |path| format!("key of {path}")))
    } else {
        path.map(Cow::into_owned)
    };
    let words = violation.message.as_deref().map(escaped_of);
    let said: Vec<&str> = [field.as_deref(), words.as_deref()]
        .into_iter()
        .flatten()
        .collect();

    formatter.write_str(&said.join(": "))?;

    if !said.is_empty() {
        if violation.rule_id.is_empty() {
            return Ok(());
        }

        formatter.write_str(" ")?;
    }

    write!(formatter, "({})", escaped_of(&violation.rule_id))
}

impl Error for Failure {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        self.source.as_deref().map(|source| {
            let source: &(dyn Error + 'static) = source;
            source
        })
    }
}

/// A count of bytes as a report, an error or a failure's detail writes it: `1 byte`, or `0 bytes`,
/// `2 bytes`.
pub(crate) fn byte_count_of<T: Copy + fmt::Display + PartialEq + From<u8>>(count: T) -> String {
    if count == T::from(1) {
        format!("{count} byte")
    } else {
        format!("{count} bytes")
    }
}
