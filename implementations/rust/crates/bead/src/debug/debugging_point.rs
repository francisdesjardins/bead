//! A debugging point (debugging 14; decision 0065): a WebSocket server an application starts, which
//! shows a tool what its sources tell. Nothing of Bead's builds one on its own.

use core::fmt;
use std::sync::Arc;

use super::debug_sources::DebugSources;
use super::debugging_service::DebuggingService;
use super::debugging_token::debugging_credentials_of;
use crate::failures::errors::ProgrammerError;
use crate::router::types::ConnectionHandle;
use crate::runtime::clock::{SharedClock, SystemClock};
use crate::runtime::platform::{Handle, runtime_of};
use crate::server::ServerOptions;
use crate::transport::{ServerListener, ServerTransport};
use crate::websocket::facade::{WebSocketServer, WebSocketServerOptions};
use crate::websocket::transport_server::WebSocketTransportServerOptions;

#[cfg(test)]
mod tests;

/// The origin of Bead's `DevTools` extension, as its store serves it.
pub const DEVTOOLS_EXTENSION_ORIGIN: &str = "chrome-extension://pdlhlgpjgmcckfahnhmankffnpjkgplc";

/// What a debugging point is given beside its sources.
#[derive(Clone)]
#[non_exhaustive]
pub struct DebuggingPointOptions {
    /// What a tool presents to read it: 32 visible ASCII characters at least, of an access token's
    /// grammar (spec 13.13). Whoever holds it reads what the sources tell; the point writes it
    /// nowhere.
    pub token: String,
    /// The origins whose pages may open it beside [`DEVTOOLS_EXTENSION_ORIGIN`]: an extension loaded
    /// unpacked has another.
    pub origins: Option<Vec<String>>,
    /// The runtime it runs on: the current one when none.
    pub runtime: Option<Handle>,
}

impl DebuggingPointOptions {
    /// A point read with `token`.
    #[must_use]
    pub fn new(token: &str) -> Self {
        Self {
            token: token.to_owned(),
            origins: None,
            runtime: None,
        }
    }
}

// ! never its token
impl fmt::Debug for DebuggingPointOptions {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DebuggingPointOptions")
            .field("origins", &self.origins)
            .finish_non_exhaustive()
    }
}

struct Closing {
    service: DebuggingService,
}

impl ServerListener for Closing {
    fn on_close(&self, _was_clean: bool, connection_handle: &ConnectionHandle) {
        self.service.closed(connection_handle);
    }
}

/// A debugging point over `sources`, started as any server is, by its transport's `start`, at the
/// address its application gives: the loopback when it gives none.
///
/// # Errors
///
/// A [`ProgrammerError`] for a token too short or off its grammar, an origin that is none, and no
/// runtime to run on.
pub fn create_debugging_point(
    sources: &DebugSources,
    options: &DebuggingPointOptions,
) -> Result<WebSocketServer, ProgrammerError> {
    let runtime = runtime_of(options.runtime.as_ref(), "a debugging point")?;
    #[expect(
        clippy::disallowed_methods,
        reason = "where a stack starts: its platform's clock"
    )]
    let clock: SharedClock = Arc::new(SystemClock::on(runtime.clone()));
    let origins = core::iter::once(DEVTOOLS_EXTENSION_ORIGIN.to_owned())
        .chain(options.origins.iter().flatten().cloned())
        .collect();
    let credentials = debugging_credentials_of(&options.token, &clock)?;
    let server = WebSocketServer::new(&WebSocketServerOptions {
        server: Some(ServerOptions {
            credentials: Some(credentials),
            runtime: Some(runtime),
            ..ServerOptions::default()
        }),
        transport: Some(WebSocketTransportServerOptions {
            clock: Some(Arc::clone(&clock)),
            origins: Some(origins),
            ..WebSocketTransportServerOptions::default()
        }),
    })?;
    let service = DebuggingService::new(sources, &clock)?;

    service.server().offer(server.server())?;
    server.transport().listen(Arc::new(Closing { service }));

    Ok(server)
}
