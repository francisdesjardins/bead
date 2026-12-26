//! `HelloService`'s Rust server, its gateway and its client over the wiring beadc writes.
//!
//! Each port is read from the environment, a loopback default for each; the calls are made; then
//! it serves until SIGINT or SIGTERM.

// what beadc wrote for this output: the messages under `messages`, the service under `services`,
// and the wiring main gives its choices to
#[path = "generated/mod.rs"]
pub mod generated;

mod calls;
mod commands;
mod dependencies;
mod resolvers;

use std::collections::VecDeque;
use std::env;
use std::error::Error;
use std::io::{self, Write};
use std::process::ExitCode;
use std::sync::{Arc, Mutex};

use bead::{
    ClientListener, ConnectionHandle, HttpGatewayStartOptions, RouterClientTransport, RouterError,
    ServerListener, TransportServerRefusal, TransportServerStartOptions, WebSocketClientOptions,
    WebSocketTransportClientConnectOptions, WebSocketTransportServerOptions, error_line_of,
};
use tokio::runtime::Builder;

use dependencies::{CommandDependencies, Dependencies, locked};
use generated::bead_wiring::{
    Wiring, WiringClientTransports, WiringGateway, WiringHelloOffer, WiringHelloService,
    WiringOptions, WiringServerTransports, WiringServices, WiringTransports, WiringWebSocketClient,
    WiringWebSocketServer,
};
use generated::services::hello::v1::{HelloClientOptions, HelloWindows};

const HOST: &str = "127.0.0.1";

// a typed proto read recurses on its worker's stack, up to 100 levels: see "The runtime" in Bead's
// Rust README
const WORKER_STACK_BYTES: usize = 16 * 1024 * 1024;

// ── Reports ───────────────────────────────────────────────────────────────────

// a line on the standard error
fn report(who: &str, error: &dyn Error) {
    writeln!(io::stderr().lock(), "{who}: {}", error_line_of(error)).ok();
}

fn report_of(error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
    report(
        connection_handle.map_or("no connection", |handle| &**handle),
        error,
    );
}

// what the server's transport tells: its errors, its refusals, and a connection closed, whose
// greeting is forgotten
struct Watching(Arc<Dependencies>);

impl ServerListener for Watching {
    fn on_close(&self, _was_clean: bool, connection_handle: &ConnectionHandle) {
        locked(&self.0.greeted).remove(connection_handle);
    }

    fn on_refusal(&self, refusal: &TransportServerRefusal) {
        writeln!(
            io::stderr().lock(),
            "refused {} {}",
            refusal.status,
            refusal.reason
        )
        .ok();
    }

    fn on_error(&self, error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
        report_of(error, connection_handle);
    }
}

// what the client's transport tells
struct ClientReports;

impl ClientListener for ClientReports {
    fn on_error(&self, error: &RouterError) {
        report("client", error);
    }
}

// ── Choices ───────────────────────────────────────────────────────────────────

// a port of the environment, or its default
fn port_of(name: &str, fallback: u16) -> Result<u16, String> {
    // ! a value that is no Unicode text is no port, and never taken for absent
    let Some(given) = env::var_os(name) else {
        return Ok(fallback);
    };

    // digits alone: `parse` would take `+80`
    given
        .to_str()
        .filter(|given| !given.starts_with('+'))
        .and_then(|given| given.parse().ok())
        .filter(|port| *port > 0)
        .ok_or_else(|| format!("{name} is a port, from 1 to 65535"))
}

fn services() -> WiringServices {
    WiringServices {
        hello: WiringHelloService {
            server: Arc::new(|server| {
                let dependencies = Arc::new(Dependencies::default());

                server
                    .transport()
                    .listen(Arc::new(Watching(Arc::clone(&dependencies))));

                WiringHelloOffer {
                    options: resolvers::hello::server_options(&dependencies),
                    resolvers: Box::new(move |hello| {
                        resolvers::hello::resolvers(&dependencies, hello)
                    }),
                }
            }),
            commands: Arc::new(|hello| {
                let dependencies = Arc::new(CommandDependencies {
                    names: Mutex::new(VecDeque::from(["Ada".to_owned()])),
                });

                commands::hello::commands(&dependencies, hello)
            }),
            // at a window of 1: each tick comes once the callback before it settled
            client: HelloClientOptions {
                windows: Some(HelloWindows {
                    count_down: Some(1),
                }),
                ..HelloClientOptions::default()
            },
        },
    }
}

fn transports() -> Result<WiringTransports, String> {
    let mut start = TransportServerStartOptions::default();

    start.address = Some(HOST.to_owned());
    start.port = Some(port_of("BEAD_WEB_SOCKET_LISTEN_PORT", 8411)?);

    let mut gateway_start = HttpGatewayStartOptions::default();

    gateway_start.address = Some(HOST.to_owned());
    gateway_start.port = Some(port_of("BEAD_GATEWAY_LISTEN_PORT", 8413)?);

    Ok(WiringTransports {
        server: WiringServerTransports {
            web_socket: WiringWebSocketServer {
                transport: WebSocketTransportServerOptions::default(),
                start,
            },
        },
        client: WiringClientTransports {
            web_socket: WiringWebSocketClient {
                client: WebSocketClientOptions::default(),
                connect: WebSocketTransportClientConnectOptions::new(
                    HOST,
                    port_of("BEAD_WEB_SOCKET_PORT", 8411)?,
                ),
            },
        },
        gateway: WiringGateway {
            gateway: None,
            start: gateway_start,
        },
    })
}

// ── Run ───────────────────────────────────────────────────────────────────────

// until SIGINT, or SIGTERM where the platform sends one, each heard from the call on
#[cfg(unix)]
fn stopping() -> io::Result<impl Future<Output = ()>> {
    use tokio::signal::unix::{SignalKind, signal};

    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;

    Ok(async move {
        tokio::select! {
            _ = interrupt.recv() => {}
            _ = terminate.recv() => {}
        }
    })
}

#[cfg(not(unix))]
fn stopping() -> io::Result<impl Future<Output = ()>> {
    let mut interrupt = tokio::signal::windows::ctrl_c()?;

    Ok(async move {
        interrupt.recv().await;
    })
}

// the start, its addresses printed, the calls, then what it serves, until it is dropped
async fn serve(wiring: &Wiring) -> Result<(), Box<dyn Error + Send + Sync>> {
    let addresses = wiring.start().await?;
    let web_socket = &addresses.server.web_socket;

    calls::say(&format!(
        "webSocket listens at {}:{}",
        web_socket.address, web_socket.port
    ))?;
    calls::say(&format!(
        "gateway listens at {}:{}",
        addresses.gateway.address, addresses.gateway.port
    ))?;

    calls::call_hello(&wiring.clients().web_socket.hello).await?;

    std::future::pending().await
}

async fn run() -> Result<(), Box<dyn Error + Send + Sync>> {
    let wiring = Wiring::new(&WiringOptions::new(services(), transports()?))?;
    let client = &wiring.clients().web_socket;

    wiring.server().router().on_error(Arc::new(report_of));
    wiring
        .gateway()
        .on_error(Arc::new(|error: &RouterError| report("gateway", error)));
    client
        .client
        .router()
        .on_error(Arc::new(|error: &RouterError| report("client", error)));
    client.client.transport().listen(Arc::new(ClientReports));

    let stopped = stopping()?;

    // ! the first of the two: a call its peer never answers keeps no signal waiting
    let ended = tokio::select! {
        () = stopped => Ok(()),
        served = serve(&wiring) => served,
    };

    // * stopped after a start that failed too, whose reason comes before the stop's
    let closed = wiring.stop().await;

    ended?;
    closed?;

    Ok(())
}

fn main() -> ExitCode {
    let ran = Builder::new_multi_thread()
        .thread_stack_size(WORKER_STACK_BYTES)
        .enable_all()
        .build()
        .map_err(Into::into)
        .and_then(|runtime| runtime.block_on(run()));

    ran.map_or_else(
        |error: Box<dyn Error + Send + Sync>| {
            report("hello", error.as_ref());

            ExitCode::FAILURE
        },
        |()| ExitCode::SUCCESS,
    )
}
