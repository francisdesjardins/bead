//! The WebSocket server and client an application starts from, as the other sides'
//! `createWebSocketServer`, `createWebSocketClient`, `WebSocketServer` and `WebSocketClient` build
//! them: a [`Server`] or a [`Client`] over a WebSocket transport, its message and unsent bounds
//! drawn from its router's limits.

use core::fmt;
use std::sync::Arc;

use crate::client::{Client, ClientOptions};
use crate::credentials::{assert_limits_hold_jwt, takes_jwt};
use crate::failures::errors::{ProgrammerError, TransportError};
use crate::router::client::RouterClient;
use crate::router::server::RouterServer;
use crate::router::types::RequestCredential;
use crate::router::types::{BoxFuture, RouterError, RouterLimits, limits_of};
use crate::runtime::platform;
use crate::server::{Health, Server, ServerGauges, ServerOptions, SessionManager};
use crate::service::manager::{ServiceManagerClient, ServiceManagerServer};
use crate::transport::{
    Connect, TransportClientDisconnectOptions, TransportClientReconnectOptions,
};
use crate::websocket::transport_client::{
    WebSocketTransportClient, WebSocketTransportClientConnectOptions,
    WebSocketTransportClientOptions,
};
use crate::websocket::transport_server::{
    WebSocketTransportServer, WebSocketTransportServerOptions,
};

#[cfg(test)]
mod tests;

// what a peer that keeps every rule can be owed at once under `limits` (spec 15.12): a chunk a
// call each way, a window a transfer, and two envelopes of this side's own, at most 2⁵³ − 1
fn unsent_bytes_of(limits: &RouterLimits) -> u64 {
    limits
        .maximum_answering_calls
        .saturating_mul(limits.chunk_bytes)
        .saturating_mul(2)
        .saturating_add(limits.maximum_transfers.saturating_mul(limits.window_bytes))
        .saturating_add(limits.maximum_envelope_bytes.saturating_mul(2))
        .min(9_007_199_254_740_991)
}

// the message bound `given` says, or an envelope's under `limits`; less is refused, since the
// socket would cut off envelopes the router takes
fn message_bytes_of(given: Option<u64>, limits: &RouterLimits) -> Result<u64, ProgrammerError> {
    let maximum_message_bytes = given.unwrap_or(limits.maximum_envelope_bytes);

    super::message_bytes_of(maximum_message_bytes, limits.maximum_envelope_bytes)?;

    Ok(maximum_message_bytes)
}

// ── The server ─────────────────────────────────────────────────────────────────────────────────

/// How a WebSocket server is built: its server's options and its transport's.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct WebSocketServerOptions {
    /// The server's: its limits, its pacing, its relay, its sessions and its timeouts. Its clock,
    /// where it gives one, is its transport's.
    pub server: Option<ServerOptions>,
    /// The transport's. A message is an envelope at most, the server's limits', unless it says
    /// more; less is a [`ProgrammerError`]. What waits for a client's socket is held to what a peer
    /// that keeps every rule can be owed at once under those limits, unless it says otherwise. Its
    /// clock is every layer's.
    pub transport: Option<WebSocketTransportServerOptions>,
}

/// A server over WebSocket: a [`Server`] with a WebSocket transport server, not yet started, as its
/// bottom layer. What an application starts from: it starts its transport.
#[derive(Clone)]
pub struct WebSocketServer {
    server: Server,
    transport: WebSocketTransportServer,
}

impl fmt::Debug for WebSocketServer {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WebSocketServer")
            .finish_non_exhaustive()
    }
}

impl WebSocketServer {
    /// A server, not yet started; its options as [`WebSocketServerOptions`] says.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for limits that do not hold, a message bound outside the range from
    /// the envelope's size to 1,073,741,823, and what its transport, its router, its sessions or its services refuse their options with.
    pub fn new(options: &WebSocketServerOptions) -> Result<Self, ProgrammerError> {
        let server_options = options.server.clone().unwrap_or_default();
        let limits = limits_of(&server_options.limits.clone().unwrap_or_default())?;
        if takes_jwt(&server_options.credentials.clone().unwrap_or_default()) {
            assert_limits_hold_jwt(&limits)?;
        }
        let mut transport_options = options.transport.clone().unwrap_or_default();

        // * every layer on one runtime: the transport's own where its options name one, else the
        // server's
        if transport_options.runtime.is_none() {
            transport_options
                .runtime
                .clone_from(&server_options.runtime);
        }

        transport_options.maximum_message_bytes = Some(message_bytes_of(
            transport_options.maximum_message_bytes,
            &limits,
        )?);
        // * what waits for a client's socket is held above what a peer that keeps every rule can
        // be owed at once under the router's limits, unless given (spec 15.12)
        transport_options.maximum_unsent_bytes = Some(
            transport_options
                .maximum_unsent_bytes
                .unwrap_or_else(|| unsent_bytes_of(&limits)),
        );

        let transport = WebSocketTransportServer::new(&transport_options)?;
        let server = Server::new(Arc::new(transport.clone()), &server_options)?;

        Ok(Self { server, transport })
    }

    /// The server it builds on, which every server's code takes.
    #[must_use]
    pub const fn server(&self) -> &Server {
        &self.server
    }

    /// Its router.
    #[must_use]
    pub fn router(&self) -> &RouterServer {
        self.server.router()
    }

    /// Its services.
    #[must_use]
    pub fn services(&self) -> &ServiceManagerServer {
        self.server.services()
    }

    /// Its sessions.
    #[must_use]
    pub fn sessions(&self) -> &SessionManager {
        self.server.sessions()
    }

    /// Its transport, which the application starts.
    #[must_use]
    pub const fn transport(&self) -> &WebSocketTransportServer {
        &self.transport
    }

    /// What each layer holds, as [`Server::gauges`] gives it.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] when two parts name the same count.
    pub fn gauges(&self) -> BoxFuture<Result<ServerGauges, ProgrammerError>> {
        self.server.gauges()
    }

    /// The verdict on its gauges, as [`Server::health`] gives it.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] when two parts name the same count.
    pub fn health(&self) -> BoxFuture<Result<Health, ProgrammerError>> {
        self.server.health()
    }

    /// Lets go of its layers in the reverse of the order they were built in, then disposes of its
    /// transport, as [`Server::dispose`] does.
    ///
    /// # Errors
    ///
    /// What [`Server::dispose`] fails with.
    pub fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        self.server.dispose()
    }
}

// ── The client ─────────────────────────────────────────────────────────────────────────────────

/// How a WebSocket client is built: its client's options and its transport's.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct WebSocketClientOptions {
    /// The client's: its router's limits, its credential, its credentials, its metrics and its
    /// intake.
    pub client: Option<ClientOptions>,
    /// The transport's. A message is an envelope at most, the client's limits', unless it says
    /// more; less is a [`ProgrammerError`]. Its clock is every layer's.
    pub transport: Option<WebSocketTransportClientOptions>,
}

/// A client over WebSocket: a [`Client`] with a WebSocket transport client as its bottom layer, all
/// on its transport's clock. What an application starts from.
#[derive(Clone)]
pub struct WebSocketClient {
    client: Client,
    transport: WebSocketTransportClient,
}

impl fmt::Debug for WebSocketClient {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WebSocketClient")
            .finish_non_exhaustive()
    }
}

impl WebSocketClient {
    /// A client, not yet connected; its options as [`WebSocketClientOptions`] says.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] for limits that do not hold, a message bound outside the range from
    /// the envelope's size to 1,073,741,823, and what its transport, its router or its services refuse their options with.
    pub fn new(options: &WebSocketClientOptions) -> Result<Self, ProgrammerError> {
        let client_options = options.client.clone().unwrap_or_default();
        let runtime = platform::runtime_of(client_options.runtime.as_ref(), "a WebSocket client")?;
        let limits = limits_of(&client_options.limits.clone().unwrap_or_default())?;
        if takes_jwt(&client_options.credentials.clone().unwrap_or_default())
            || matches!(client_options.credential, Some(RequestCredential::Jwt(_)))
        {
            assert_limits_hold_jwt(&limits)?;
        }
        let mut transport_options = options.transport.clone().unwrap_or_default();

        // * every layer on one runtime: the transport's own where its options name one, else the
        // client's
        transport_options.runtime = Some(
            transport_options
                .runtime
                .clone()
                .unwrap_or_else(|| runtime.clone()),
        );
        transport_options.maximum_message_bytes = Some(message_bytes_of(
            transport_options.maximum_message_bytes,
            &limits,
        )?);

        let transport = WebSocketTransportClient::new(&transport_options)?;
        let client = Client::new(Arc::new(transport.clone()), &client_options)?;

        Ok(Self { client, transport })
    }

    /// The client it builds on, which every client's code takes.
    #[must_use]
    pub const fn client(&self) -> &Client {
        &self.client
    }

    /// Its router.
    #[must_use]
    pub const fn router(&self) -> &RouterClient {
        self.client.router()
    }

    /// Its services.
    #[must_use]
    pub const fn services(&self) -> &ServiceManagerClient {
        self.client.services()
    }

    /// Its transport.
    #[must_use]
    pub const fn transport(&self) -> &WebSocketTransportClient {
        &self.transport
    }

    /// Connects its transport, as [`WebSocketTransportClient::connect`] does.
    pub fn connect(&self, options: &WebSocketTransportClientConnectOptions) -> Connect {
        self.transport.connect(options)
    }

    /// Closes its transport's connection, as its [`Client::disconnect`] does.
    ///
    /// # Errors
    ///
    /// A [`TransportError::ReadyState`] when it is not open, refused as it is called.
    pub fn disconnect(
        &self,
        options: &TransportClientDisconnectOptions,
    ) -> Result<BoxFuture<()>, TransportError> {
        self.client.disconnect(options)
    }

    /// Reconnects its transport, as its [`Client::reconnect`] does; its dispose cancels it, as the
    /// signal given does.
    ///
    /// # Errors
    ///
    /// What its transport refuses the reconnection with, as it is called.
    pub fn reconnect(
        &self,
        options: &TransportClientReconnectOptions,
    ) -> Result<BoxFuture<Result<(), TransportError>>, TransportError> {
        self.client.reconnect(options)
    }

    /// Takes its layers apart in the reverse of the order they were built in, as its
    /// [`Client::dispose`] does: a reconnection under way cancelled, its router disposed, then,
    /// once that dispose ran, its transport closed for good. It starts as it is called, the future
    /// only waiting for its end; a later dispose settles with the first.
    ///
    /// # Errors
    ///
    /// What its transport's dispose failed with, its router disposed all the same.
    pub fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        self.client.dispose()
    }
}
