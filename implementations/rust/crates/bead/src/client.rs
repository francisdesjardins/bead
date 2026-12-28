//! A client: a transport client, its router and its services, built together.

use core::fmt;
use std::sync::Arc;

use tokio::runtime::Handle;
use tokio::sync::oneshot;

use crate::credentials::Credentials;
use crate::debug::metrics::MetricsRegistry;
use crate::failures::errors::{ProgrammerError, TransportError};
use crate::router::client::{RouterClient, RouterClientOptions};
use crate::router::types::{
    BoxFuture, IntakeLimitsOptions, RequestCredential, RouterError, RouterLimitsOptions,
};
use crate::runtime::platform;
use crate::service::manager::{ServiceManagerClient, ServiceManagerOptions};
use crate::transport::life::ClientLife;
use crate::transport::{
    ClientTransport, Connect, ReadyState, TransportClientDisconnectOptions,
    TransportClientReconnectOptions, asked,
};

#[cfg(test)]
mod tests;

/// How a client is built, beyond its transport.
#[derive(Clone, Default)]
#[non_exhaustive]
pub struct ClientOptions {
    /// The runtime its owner runs on: the current one when none. Its timers run on its clock, its
    /// transport's, so on the runtime that clock arms on.
    pub runtime: Option<Handle>,
    /// The credential every call presents but one that gives its own.
    pub credential: Option<RequestCredential>,
    /// Gives the access token its connection authenticates with (spec 13.14).
    pub access_token: Option<crate::credentials::authenticating::AccessTokenProvider>,
    /// What resolves a command's `JWT` and `ELSEWHERE`.
    pub credentials: Option<Credentials>,
    /// Its router's limits.
    pub limits: Option<RouterLimitsOptions>,
    /// What its router counts its calls into.
    pub metrics_registry: Option<MetricsRegistry>,
    /// What its router holds untaken of what its server sent, past which it pauses its transport
    /// (spec 15.12).
    pub intake: Option<IntakeLimitsOptions>,
}

impl fmt::Debug for ClientOptions {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ClientOptions")
            .field("limits", &self.limits)
            .finish_non_exhaustive()
    }
}

/// A client: its transport, its router and its services, on its transport's clock.
///
/// It owns its transport's lifetime: its dispose disposes its transport too, once its router's own
/// dispose ran where that transport holds a connection, and within the dispose's call otherwise.
///
/// It connects through its transport, whose own options its [`Client::connect`] takes. A `Client`
/// written with no transport is one over any, made by its `From`: it does all but connect.
pub struct Client<T: ClientTransport + ?Sized = dyn ClientTransport> {
    router: RouterClient,
    services: ServiceManagerClient,
    transport: Arc<T>,
    runtime: Handle,
    // * cancelled by its dispose, which ends a reconnection it started; its first dispose's outcome,
    // which every later one shares
    life: Arc<ClientLife>,
}

impl<T: ClientTransport + ?Sized> Clone for Client<T> {
    fn clone(&self) -> Self {
        Self {
            router: self.router.clone(),
            services: self.services.clone(),
            transport: Arc::clone(&self.transport),
            runtime: self.runtime.clone(),
            life: Arc::clone(&self.life),
        }
    }
}

impl<T: ClientTransport> From<Client<T>> for Client {
    fn from(client: Client<T>) -> Self {
        Self {
            router: client.router,
            services: client.services,
            transport: client.transport,
            runtime: client.runtime,
            life: client.life,
        }
    }
}

impl<T: ClientTransport + ?Sized> fmt::Debug for Client<T> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Client").finish_non_exhaustive()
    }
}

impl<T: ClientTransport> Client<T> {
    /// A client over `transport`, on its clock.
    ///
    /// # Errors
    ///
    /// A [`ProgrammerError`] outside a tokio runtime, given none, or on one without its time
    /// driver, and as its router or its services refuse their options.
    pub fn new(transport: Arc<T>, options: &ClientOptions) -> Result<Self, ProgrammerError> {
        let runtime = platform::runtime_of(options.runtime.as_ref(), "a client")?;
        let router_options = RouterClientOptions {
            last_call_id: None,
            clock: Some(transport.clock()),
            runtime: options.runtime.clone(),
            credential: options.credential.clone(),
            access_token: options.access_token.clone(),
            credentials: options.credentials.clone(),
            limits: options.limits.clone(),
            metrics_registry: options.metrics_registry.clone(),
            intake: options.intake.clone(),
        };
        let router = RouterClient::new(Arc::<T>::clone(&transport), &router_options)?;
        let services =
            ServiceManagerClient::new(router.clone(), &ServiceManagerOptions::default())?;
        let life = {
            let runtime = runtime.clone();

            ClientLife::new(Box::new(move |future| {
                drop(platform::spawn(&runtime, future));
            }))
        };

        Ok(Self {
            router,
            services,
            transport,
            runtime,
            life: Arc::new(life),
        })
    }

    /// Connects its transport, as its [`ClientTransport::connect`] does, started as it is called,
    /// its future only waiting for its outcome. Refused once this client's dispose was called,
    /// before anything moves; one under way as it is called fails, disposed as it connected.
    pub fn connect(&self, options: &T::ConnectOptions) -> Connect {
        if self.life.is_disposed() {
            return Connect::refused(refused());
        }

        self.transport.connect(options).driven(&self.runtime)
    }
}

impl<T: ClientTransport + ?Sized> Client<T> {
    /// Its router.
    #[must_use]
    pub const fn router(&self) -> &RouterClient {
        &self.router
    }

    /// Its services.
    #[must_use]
    pub const fn services(&self) -> &ServiceManagerClient {
        &self.services
    }

    /// Its transport.
    #[must_use]
    pub fn transport(&self) -> &T {
        &self.transport
    }

    /// Closes its transport's connection, as [`RouterClientTransport::disconnect`](crate::RouterClientTransport::disconnect)
    /// does.
    ///
    /// # Errors
    ///
    /// A [`TransportError::ReadyState`] when it is not open, refused as it is called.
    pub fn disconnect(
        &self,
        options: &TransportClientDisconnectOptions,
    ) -> Result<BoxFuture<()>, TransportError> {
        self.transport.disconnect(options)
    }

    /// Reconnects its transport, as [`ClientTransport::reconnect`] does; its dispose cancels it, as
    /// the signal given does. It starts as it is called, the future only waiting for its end.
    ///
    /// # Errors
    ///
    /// Once this client's dispose was called, a [`TransportError::Refused`], before anything moves;
    /// what its transport refuses the reconnection with, as it is called.
    pub fn reconnect(
        &self,
        options: &TransportClientReconnectOptions,
    ) -> Result<BoxFuture<Result<(), TransportError>>, TransportError> {
        if self.life.is_disposed() {
            return Err(refused());
        }

        // * its own signal joined with its dispose
        let signal = self.life.signal_of(options.signal.as_ref());
        let linked = TransportClientReconnectOptions {
            signal: Some(signal.clone()),
            ..options.clone()
        };
        // ! cancelled once the reconnection settled, or as it is refused, which lets its life
        // forget it
        let ended = signal.drop_guard();
        let reconnecting = self.transport.reconnect(&linked)?;
        // * settled by a task of its own, as it is called: its future only waits, and dropping it
        // leaves its signal to end with the reconnection
        let (done, settled) = oneshot::channel();

        drop(platform::spawn(&self.runtime, async move {
            let reconnected = reconnecting.await;

            drop(ended);
            done.send(reconnected).ok();
        }));

        Ok(Box::pin(async move {
            settled.await.unwrap_or_else(|_gone| {
                Err(TransportError::cancelled(
                    "the reconnection ended with its runtime",
                ))
            })
        }))
    }

    /// Takes its layers apart in the reverse of the order they were built in. It cancels a
    /// reconnection it started, so none reopens a connection nothing owns; disposes of its router,
    /// which fails a call made after it unsent and rejects what still waits, as disposed. It also
    /// disposes of its transport, which closes it for good. When the transport is open or closing,
    /// its dispose waits for the router's, behind a call made before it (spec 9.0, 9.1). Otherwise
    /// it starts within this call and ends any connect still under way (spec 15.15). Dropping the
    /// future cancels nothing. A later dispose settles with the first and gives its outcome.
    ///
    /// It lets go of its router's resolvers without waiting for what they hold to drop: a panic of
    /// a destructor is reported on the router's `error`, maybe after the dispose settled. Give what
    /// may fail or wait as it closes a method of its own, and call it before you dispose.
    ///
    /// # Errors
    ///
    /// Each layer is let go of whatever the one before it panicked, and it gives the first failure:
    /// what the transport panicked with as the router let go of it, or what its own dispose failed
    /// or panicked with.
    pub fn dispose(&self) -> BoxFuture<Result<(), RouterError>> {
        let router = &self.router;
        let transport = Arc::<T>::clone(&self.transport);

        self.life.dispose(move || {
            let holds = matches!(
                transport.ready_state(),
                ReadyState::Open | ReadyState::Closing
            );
            // * its router's mark set at the call, its job behind what came before it
            let disposed = router.dispose();
            // ! the transport is the application's: what its dispose panics is its failure
            let ending = move || asked(|| transport.dispose());

            // * no connection for a call to go over: its transport ends within the call, before a
            // connect under way can open (spec 15.15)
            let ended = (!holds).then(&ending);

            Box::pin(async move {
                let unlistened = disposed.await;

                unlistened.and(ended.unwrap_or_else(ending).await)
            })
        })
    }
}

// what a connect or a reconnection made after a client's dispose is refused with (spec 15.15)
fn refused() -> TransportError {
    TransportError::Refused(ProgrammerError::new("the client is disposed"))
}
