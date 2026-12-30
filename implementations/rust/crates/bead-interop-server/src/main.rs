//! `bead-interop-server`, the Rust server of Bead's interop service, on 127.0.0.1, over WebSocket
//! and over HTTP, each a server of its own, and over MQTT 5 where `BEAD_MQTT_URL` names a broker,
//! its participant `rs-server`, linked with the password `BEAD_MQTT_PASSWORD` gives, serving
//! `interop-rs` alone and `interop-both` in a group with the other sides'; each given the service's
//! credentials on the system's clock, which is theirs. Beside them, the HTTP/JSON gateway of the
//! `Transcoding` service of `spec/transcoding.proto`, beadc's table and document, in front of a
//! server of its own, on a port of its own: a body past 1024 bytes refused, one stream an address
//! (decision 0052). Its first line on the standard output says their ports and those names, as
//! `{"port":n,"httpPort":m,"gatewayPort":g,"mqtt":[…]}`; it serves until its standard input
//! closes. A port given as its one argument is the WebSocket server's; none, any free one. The
//! HTTP server and the gateway take any free one. The HTTP server's `pathname` is
//! `BEAD_INTEROP_PATHNAME`, `/bead` when it is not set. Each names the origins
//! `BEAD_INTEROP_ORIGINS` lists, separated by spaces, none when it is not set: a page of another
//! origin calls them so. A router's error goes to its standard error. The TypeScript and C# sides'
//! interop servers do the same, so each side's client calls the others' server and gateway; AMQP
//! 1.0, which they serve beside, is ahead on this side.
//!
//! `cargo run --locked -p francisdesjardins-bead-interop-server -- [port]`

use std::io::{self, Read, Write};
use std::process::ExitCode;
use std::sync::Arc;

use bead::{
    BrokerParticipant, BrokerParticipantOptions, BrokerTransportServer,
    BrokerTransportServerOptions, ConnectionHandle, DebugSourceOptions, DebugSources,
    DebuggingPointOptions, HttpServer, HttpServerOptions, HttpTransportServerOptions,
    MqttBrokerAdapter, MqttBrokerAdapterOptions, RouterError, RouterLimitsOptions, Server,
    ServerOptions, ServerTransport, SharedClock, SystemClock, TransportServerStartOptions,
    WebSocketServer, WebSocketServerOptions, WebSocketTransportServerOptions,
    create_debugging_point, server_debug_source_of,
};
use bead_interop::transcoding::{TranscodingFixture, TranscodingFixtureOptions, gateway_options};
use bead_interop::{interop_credentials_of, offer_interop};

// the address both servers listen on
const HOST: &str = "127.0.0.1";

// the gateway's bounds, as the other sides' interop servers set theirs: a body past 1024 bytes
// refused 413, and one stream an address, a second answered 503
const GATEWAY_MAXIMUM_BODY_BYTES: u64 = 1024;
const GATEWAY_MAXIMUM_CONNECTIONS_PER_ADDRESS: u64 = 1;

// ! its runtime's worker stack: a typed proto read recurses on it, up to 100 levels, and a stack
// too small ends the process, as the Rust README's "The runtime" says
const WORKER_STACK_BYTES: usize = 16 * 1024 * 1024;

// its participant's id over a broker, and the names it serves there: its own alone, and the one
// every side serves in a group
const BROKER_ID: &str = "rs-server";
const BROKER_NAMES: [&str; 2] = ["interop-rs", "interop-both"];

// the servers, started, and the ports they listen on; the gateway in front of a server of its own;
// over MQTT 5, its participant and its servers
struct Served {
    server: WebSocketServer,
    http_server: HttpServer,
    transcoding: TranscodingFixture,
    port: u16,
    http_port: u16,
    mqtt: Option<Brokered>,
    debugging: Option<Debugging>,
}

struct Debugging {
    point: WebSocketServer,
    port: u16,
}

// a participant over a broker, and a server over each of its transports
struct Brokered {
    participant: BrokerParticipant,
    servers: Vec<(Server, BrokerTransportServer)>,
}

// over MQTT 5 where `BEAD_MQTT_URL` names a broker: a participant of its own, its name alone, and
// the one every side serves in a group, each its server, the interop offered on it
async fn brokered(server_options: &ServerOptions) -> Result<Option<Brokered>, String> {
    let Some(url) = std::env::var("BEAD_MQTT_URL")
        .ok()
        .filter(|url| !url.is_empty())
    else {
        return Ok(None);
    };
    let mut options = MqttBrokerAdapterOptions::new(url, BROKER_ID);

    options.password = std::env::var("BEAD_MQTT_PASSWORD").ok();

    let adapter = MqttBrokerAdapter::new(&options).map_err(|error| error.to_string())?;
    let participant =
        BrokerParticipant::new(Arc::new(adapter), &BrokerParticipantOptions::default())
            .map_err(|error| error.to_string())?;
    let mut servers = Vec::new();

    for (index, name) in BROKER_NAMES.into_iter().enumerate() {
        let mut transport_options = BrokerTransportServerOptions::new([name]);

        transport_options.is_in_group = Some(index == 1);

        let transport = participant
            .server(&transport_options)
            .map_err(|error| error.to_string())?;
        let server = Server::new(Arc::new(transport.clone()), server_options)
            .map_err(|error| error.to_string())?;

        server.router().on_error(Arc::new(report));
        offer_interop(&server).map_err(|error| error.to_string())?;
        servers.push((server, transport));
    }

    for (_, transport) in &servers {
        transport.start().await.map_err(|error| error.to_string())?;
    }

    Ok(Some(Brokered {
        participant,
        servers,
    }))
}

// a router's error, on the standard error, as the other sides' interop servers write it
fn report(error: &RouterError, connection_handle: Option<&ConnectionHandle>) {
    let handle = connection_handle.map_or("no connection", |handle| &**handle);

    writeln!(io::stderr().lock(), "{handle}: {error}").ok();
}

// the WebSocket server's port: the one argument given, else 0, any free one
fn port_of_arguments() -> Result<u16, String> {
    // the port to listen on, parsed as a number
    // nosemgrep: rust.lang.security.args.args
    std::env::args().nth(1).map_or(Ok(0), |given| {
        given
            .parse::<u16>()
            .map_err(|error| format!("the port {given} does not read: {error}"))
    })
}

// the origins `BEAD_INTEROP_ORIGINS` lists, separated by spaces, none when it is not set
fn origins_of_environment() -> Vec<String> {
    std::env::var("BEAD_INTEROP_ORIGINS")
        .unwrap_or_default()
        .split(' ')
        .filter(|origin| !origin.is_empty())
        .map(str::to_owned)
        .collect()
}

// the HTTP server's pathname, `BEAD_INTEROP_PATHNAME`, its transport's default when it is not set
fn pathname_of_environment() -> Option<String> {
    std::env::var("BEAD_INTEROP_PATHNAME").ok()
}

// the gateway of the `Transcoding` service, beadc's table and document, naming `origins`, on any free
// port of the loopback, in front of a server of its own
async fn transcoding_of(origins: Vec<String>) -> Result<TranscodingFixture, String> {
    let mut gateway = gateway_options()?;

    gateway.origins = Some(origins);
    gateway.maximum_body_bytes = Some(GATEWAY_MAXIMUM_BODY_BYTES);
    gateway.maximum_connections_per_address = Some(GATEWAY_MAXIMUM_CONNECTIONS_PER_ADDRESS);

    TranscodingFixture::start(&TranscodingFixtureOptions::new(&gateway)).await
}

// the WebSocket server's debugging point, where the caller gives its token
async fn debugging_of(server: &WebSocketServer) -> Result<Option<Debugging>, String> {
    let Ok(token) = std::env::var("BEAD_INTEROP_DEBUGGING_TOKEN") else {
        return Ok(None);
    };
    let sources = DebugSources::new();

    sources.register(server_debug_source_of(
        server.server(),
        &DebugSourceOptions::new("interop"),
    ));

    let point = create_debugging_point(&sources, &DebuggingPointOptions::new(&token))
        .map_err(|error| error.to_string())?;
    let mut start = TransportServerStartOptions::default();

    start.address = Some(HOST.to_owned());
    start.port = Some(0);
    start.find_open_port = Some(true);

    let address = point
        .transport()
        .start(&start)
        .await
        .map_err(|error| error.to_string())?;

    Ok(Some(Debugging {
        point,
        port: address.port,
    }))
}

// both servers, the interop service offered on each, started on the loopback: the WebSocket one on
// `port`, any free one where it is 0, the HTTP one on any free one; then the gateway
async fn served(port: u16) -> Result<Served, String> {
    let origins = origins_of_environment();
    // the interop service's credentials, on the clock both servers run on, the platform's
    #[expect(
        clippy::disallowed_methods,
        reason = "where a stack starts: its platform's clock"
    )]
    let clock: SharedClock = Arc::new(SystemClock::current().map_err(|error| error.to_string())?);
    let credentials = interop_credentials_of(&clock, &RouterLimitsOptions::default())
        .map_err(|error| error.to_string())?;
    let mut server_options = ServerOptions::default();

    server_options.credentials = Some(credentials);

    let mut transport = WebSocketTransportServerOptions::default();

    transport.origins = Some(origins.clone());

    let mut options = WebSocketServerOptions::default();

    options.server = Some(server_options.clone());
    options.transport = Some(transport);

    let server = WebSocketServer::new(&options).map_err(|error| error.to_string())?;
    let mut http_transport = HttpTransportServerOptions::default();

    http_transport.origins = Some(origins.clone());
    http_transport.pathname = pathname_of_environment();

    let mut http_options = HttpServerOptions::default();

    http_options.server = Some(server_options.clone());
    http_options.transport = Some(http_transport);

    let http_server = HttpServer::new(&http_options).map_err(|error| error.to_string())?;

    for each in [server.server(), http_server.server()] {
        each.router().on_error(Arc::new(report));
        offer_interop(each).map_err(|error| error.to_string())?;
    }

    let mut start = TransportServerStartOptions::default();

    start.address = Some(HOST.to_owned());
    start.port = Some(port);
    start.find_open_port = Some(port == 0);

    let address = server
        .transport()
        .start(&start)
        .await
        .map_err(|error| error.to_string())?;
    let mut http_start = TransportServerStartOptions::default();

    http_start.address = Some(HOST.to_owned());
    http_start.find_open_port = Some(true);

    let http_address = http_server
        .transport()
        .start(&http_start)
        .await
        .map_err(|error| error.to_string())?;

    let transcoding = transcoding_of(origins).await?;
    let mqtt = brokered(&server_options).await?;
    let debugging = debugging_of(&server).await?;

    Ok(Served {
        server,
        http_server,
        transcoding,
        port: address.port,
        http_port: http_address.port,
        mqtt,
        debugging,
    })
}

// serves until whoever started it lets go of its input, then lets its servers and its gateway go
fn serve() -> Result<(), String> {
    let port = port_of_arguments()?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .thread_stack_size(WORKER_STACK_BYTES)
        .enable_all()
        .build()
        .map_err(|error| format!("no runtime: {error}"))?;
    let served = runtime.block_on(served(port))?;
    let mut said = io::stdout().lock();

    // * the names it serves over MQTT 5, where it serves there
    let mqtt = if served.mqtt.is_some() {
        format!(r#","mqtt":["{}"]"#, BROKER_NAMES.join(r#"",""#))
    } else {
        String::new()
    };

    let debugging = served
        .debugging
        .as_ref()
        .map_or_else(String::new, |debugging| {
            format!(r#","debuggingPort":{}"#, debugging.port)
        });

    writeln!(
        said,
        r#"{{"port":{},"httpPort":{},"gatewayPort":{}{mqtt}{debugging}}}"#,
        served.port, served.http_port, served.transcoding.port
    )
    .and_then(|()| said.flush())
    .map_err(|error| format!("its ports not said: {error}"))?;
    drop(said);

    // * served on the runtime's workers while this thread waits for its input's end
    let mut input = Vec::new();

    io::stdin()
        .lock()
        .read_to_end(&mut input)
        .map_err(|error| format!("its input not read: {error}"))?;

    runtime.block_on(async {
        let debugging_outcome = if let Some(debugging) = served.debugging {
            debugging.point.dispose().await
        } else {
            Ok(())
        };

        let disposed = served.server.dispose();
        let http_disposed = served.http_server.dispose();
        let outcome = disposed.await;
        let http_outcome = http_disposed.await;
        let gateway_outcome = served.transcoding.dispose().await;
        let mut broker_outcome = Ok(());

        // * over MQTT 5, each server let go, then its participant, so that its broker publishes no
        // will
        if let Some(brokered) = served.mqtt {
            for (server, transport) in &brokered.servers {
                broker_outcome = broker_outcome.and(transport.stop().await);
                broker_outcome = broker_outcome.and(server.dispose().await);
            }

            brokered.participant.dispose().await;
        }

        outcome
            .and(http_outcome)
            .and(gateway_outcome)
            .and(broker_outcome)
            .and(debugging_outcome)
            .map_err(|error| format!("not stopped: {error}"))
    })
}

fn main() -> ExitCode {
    match serve() {
        Ok(()) => ExitCode::SUCCESS,
        Err(reason) => {
            writeln!(io::stderr().lock(), "bead-interop-server: {reason}").ok();

            ExitCode::FAILURE
        }
    }
}
