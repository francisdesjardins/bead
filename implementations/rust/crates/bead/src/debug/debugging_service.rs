//! The service a debugging point offers (debugging 14.7, 14.8; decision 0065), on whichever server
//! it is given: its procedures, its failure, and what answers it.

use core::num::NonZeroU16;
use std::sync::Arc;

use serde_json::{Value, json};

use super::debug_sources::DebugSources;
use super::debug_watches::DebugWatches;
use crate::envelope::constants::ProcedureKind;
use crate::envelope::payloads::JsonCodec;
use crate::failures::errors::{ProgrammerError, ResolverError};
use crate::router::types::ConnectionHandle;
use crate::runtime::clock::SharedClock;
use crate::service::identity::Procedure;
use crate::service::{
    AdmissionRule, Descriptor, DescriptorInit, ListedFailure, ServiceProcedure, ServiceServer,
    ServiceServerOptions, request_of,
};
use crate::transport::caught;

#[cfg(test)]
mod tests;

const SERVICE_ID: u16 = 0xFFFF;
const SERVICE_REVISION: u32 = 1;

/// The protocol of what a pull gives: a change its readers would misread moves it.
pub(crate) const DEBUGGING_PROTOCOL: u32 = 1;

/// The failure of a pull that would start a watch past those a point holds (debugging 14.10).
pub(crate) const TOO_MANY_WATCHES: ListedFailure =
    ListedFailure::new("TOO_MANY_WATCHES", NonZeroU16::MIN);

/// The debugging service's procedures (debugging 14.7): JSON both ways, each asking for a session.
#[derive(Debug, Clone)]
pub(crate) struct DebuggingProcedures {
    /// What a watch held since its last pull, with the sources of its point.
    pub(crate) pull: Descriptor<JsonCodec, JsonCodec>,
    /// A source's exposition.
    pub(crate) exposition: Descriptor<JsonCodec, JsonCodec>,
}

fn described(
    (procedure_id, procedure_name): (u16, &str),
    failures: Vec<ListedFailure>,
) -> Result<Descriptor<JsonCodec, JsonCodec>, ProgrammerError> {
    request_of(DescriptorInit {
        procedure: Procedure {
            service_id: SERVICE_ID,
            procedure_id,
            procedure_name: procedure_name.to_owned(),
            service_revision: SERVICE_REVISION,
            procedure_kind: Some(ProcedureKind::Request),
            maximum_payload_bytes: None,
            deprecation: None,
        },
        admission: AdmissionRule::Session,
        failures,
        request: JsonCodec,
        result: JsonCodec,
        validate: None,
    })
}

impl DebuggingProcedures {
    /// Its descriptors.
    pub(crate) fn new() -> Result<Self, ProgrammerError> {
        Ok(Self {
            pull: described((1, "pull"), vec![TOO_MANY_WATCHES])?,
            exposition: described((2, "exposition"), Vec::new())?,
        })
    }

    /// The service they are of, as a server and a client of it take them.
    pub(crate) fn all(&self) -> Vec<ServiceProcedure> {
        [&self.pull, &self.exposition]
            .map(ServiceProcedure::from)
            .to_vec()
    }
}

// the text a source gives as its metrics; none for one that has none, or whose own panics
fn exposition_of(sources: &DebugSources, asked: &Value) -> Option<String> {
    let id = asked.get("source").and_then(Value::as_u64)?;
    let found = sources
        .list()
        .into_iter()
        .find(|registered| u64::from(registered.id) == id)?;

    caught(("a source's exposition", || found.source.exposition())).ok()?
}

/// The debugging service of a set of sources.
#[derive(Debug, Clone)]
pub(crate) struct DebuggingService {
    server: ServiceServer,
    watches: DebugWatches,
}

impl DebuggingService {
    /// The service of `sources`, its watches on `clock`; its server is offered by who made it.
    pub(crate) fn new(
        sources: &DebugSources,
        clock: &SharedClock,
    ) -> Result<Self, ProgrammerError> {
        let procedures = DebuggingProcedures::new()?;
        let server = ServiceServer::new(procedures.all(), &ServiceServerOptions::default())?;
        let watches = DebugWatches::new(sources, clock);

        server.on(&procedures.pull, {
            let (sources, watches) = (sources.clone(), watches.clone());

            Arc::new(
                move |request, response| match watches.pull(&request.connection_handle) {
                    Ok(Some(pulled)) => response.answer(json!({
                        "dropped": pulled.dropped,
                        "protocol": DEBUGGING_PROTOCOL,
                        "records": pulled.records,
                        "sources": sources
                            .list()
                            .iter()
                            .map(|registered| json!({
                                "id": registered.id,
                                "name": registered.source.name(),
                                "side": registered.source.side().as_str(),
                            }))
                            .collect::<Vec<_>>(),
                        "watch": pulled.watch,
                    })),
                    Ok(None) => response.fail(&TOO_MANY_WATCHES.of("")),
                    Err(refused) => Box::pin(async { Err(ResolverError::other(refused)) }),
                },
            )
        })?;
        server.on(&procedures.exposition, {
            let sources = sources.clone();

            Arc::new(move |request, response| {
                response.answer(json!({ "text": exposition_of(&sources, &request.payload) }))
            })
        })?;

        Ok(Self { server, watches })
    }

    /// What answers it, offered once.
    pub(crate) const fn server(&self) -> &ServiceServer {
        &self.server
    }

    /// Lets go of what a connection that closed was reading.
    pub(crate) fn closed(&self, connection_handle: &ConnectionHandle) {
        self.watches.end(connection_handle);
    }
}
