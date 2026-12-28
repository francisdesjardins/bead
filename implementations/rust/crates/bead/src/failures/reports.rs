//! What a program's parts report, given to one function, a record each (decision 0058): the wiring
//! beadc writes gives its own parts, and a program made by hand gives those it made.

use core::fmt;
use std::sync::Arc;

use super::error_line::error_line_of;
use crate::router::types::{ConnectionHandle, RouterError};
use crate::server::Server;
use crate::transport::{ClientListener, ServerListener, TransportServerRefusal};

#[cfg(test)]
mod tests;

/// What a part of a program reports.
///
/// `line` is the whole of it, for a console; the other fields are what a structured log takes apart.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct PartReport<'report> {
    /// The report on one line, as [`error_line_of`](crate::error_line_of) writes one: after the
    /// connection's handle or `no connection` for a server's, after its part's name for any other's;
    /// `refused`, the status and the mark for a refusal.
    pub line: &'report str,
    /// The part that reports: `server`, or the name [`reporter_of`] was given.
    pub part: &'report str,
    /// What went wrong, none for a refusal.
    pub error: Option<&'report RouterError>,
    /// The connection a server's error names, where it names one.
    pub connection_handle: Option<&'report ConnectionHandle>,
    /// The request a server's transport refused, for a refusal alone.
    pub refusal: Option<&'report TransportServerRefusal>,
}

/// What hears the reports of a program's parts: a listener as any other, called and never waited for.
pub type ReportListener = Arc<dyn Fn(&PartReport<'_>) + Send + Sync>;

/// Gives what hears the reports each error of one part, as [`reporter_of`] makes it.
///
/// It is a client transport's listener itself, and by [`Reporter::listener`] that of a router, a
/// gateway or a broker participant.
#[derive(Clone)]
pub struct Reporter {
    part: Arc<str>,
    report: ReportListener,
}

impl fmt::Debug for Reporter {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Reporter")
            .field("part", &self.part)
            .finish_non_exhaustive()
    }
}

impl Reporter {
    /// It as a function, which an `on_error` takes.
    #[must_use]
    pub fn listener(self) -> Arc<dyn Fn(&RouterError) + Send + Sync> {
        Arc::new(move |error| self.on_error(error))
    }
}

impl ClientListener for Reporter {
    fn on_error(&self, error: &RouterError) {
        (self.report)(&PartReport {
            line: &format!("{}: {}", self.part, error_line_of(error)),
            part: &self.part,
            error: Some(error),
            connection_handle: None,
            refusal: None,
        });
    }
}

/// What gives `report` each error of `part`: a client's router's and its transport's, a gateway's, a
/// broker participant's.
///
/// What `report` panics is dropped, as what any listener of errors panics is (spec 9.0, 15.1).
#[must_use]
pub fn reporter_of(part: &str, report: &ReportListener) -> Reporter {
    Reporter {
        part: Arc::from(part),
        report: Arc::clone(report),
    }
}

// a server's reports, its router's and its transport's
struct ServerReporter(ReportListener);

impl ServerListener for ServerReporter {
    fn on_refusal(&self, refusal: &TransportServerRefusal) {
        (self.0)(&PartReport {
            line: &format!("refused {} {}", refusal.status, refusal.reason),
            part: "server",
            error: None,
            connection_handle: None,
            refusal: Some(refusal),
        });
    }

    fn on_error(&self, error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
        let named = connection_handle.map_or("no connection", |handle| &**handle);

        (self.0)(&PartReport {
            line: &format!("{named}: {}", error_line_of(error)),
            part: "server",
            error: Some(error),
            connection_handle,
            refusal: None,
        });
    }
}

/// Gives `report` what `server` reports, from now on: its router's errors, its transport's, and each
/// request its transport refused.
///
/// What `report` panics on a refusal comes back to it once, as an error of no connection, as what any
/// listener of a refusal panics does (spec 15.1).
pub fn attach_reporter(server: &Server, report: &ReportListener) {
    let reporter = Arc::new(ServerReporter(Arc::clone(report)));
    let transport = Arc::<ServerReporter>::clone(&reporter);

    server
        .router()
        .on_error(Arc::new(move |error, connection_handle| {
            reporter.on_error(error, connection_handle);
        }));
    server.transport().listen(transport);
}
