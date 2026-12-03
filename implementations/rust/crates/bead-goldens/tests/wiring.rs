//! The goldens' wired output, `wiring`, run as an application mounts it (decision 0058): a stop
//! after a failed start settles and frees each port the start bound, and a shaping function that
//! sets the wiring's own fields is overridden; the twins of the C# side's `WiringTests` and of the
//! TypeScript target's `wiring.test.ts`.

use std::net::TcpListener;
use std::sync::Arc;

use bead::{
    AdmissionHook, BrokerParticipant, BrokerParticipantOptions,
    BrokerTransportClientConnectOptions, BrokerTransportClientOptions,
    BrokerTransportServerOptions, ClientOptions, HttpClientOptions, HttpGatewayOptions,
    HttpGatewayStartOptions, HttpTransportClientConnectOptions, HttpTransportServerOptions,
    MqttBrokerAdapter, MqttBrokerAdapterOptions, RouterLimitsOptions, ServerOptions,
    TransportServerStartOptions, WebSocketClientOptions, WebSocketTransportClientConnectOptions,
    WebSocketTransportServerOptions,
};
use bead_goldens::wiring::bead_wiring::{
    Wiring, WiringBrokerClient, WiringBrokerName, WiringBrokers, WiringClientTransports,
    WiringGateway, WiringHttpClient, WiringHttpServer, WiringMqtt, WiringMqttClient,
    WiringMqttServer, WiringOptions, WiringServerTransports, WiringServices, WiringShape,
    WiringStartError, WiringStationService, WiringTransports, WiringWebSocketClient,
    WiringWebSocketServer,
};
use bead_goldens::wiring::services::{
    StationAdmissions, StationClientOptions, StationCommandResolvers, StationResolvers,
    StationServerOptions,
};

// the loopback every listener and every client of a run is on
const LOOPBACK: &str = "127.0.0.1";

// ── Helpers ───────────────────────────────────────────────────────────────────

// the ports a run draws: each listener's, and one nothing listens on, which each client and each
// broker's adapter is pointed at
struct Ports {
    web_socket: u16,
    http: u16,
    gateway: u16,
    nothing: u16,
}

// the shaping functions a run hands its broker kind's transport and its gateway, none by default
#[derive(Default)]
struct Shapes {
    broker: Option<WiringShape<BrokerTransportServerOptions>>,
    gateway: Option<WiringShape<HttpGatewayOptions>>,
}

// a port nothing listens on once it settles: drawn by binding port 0, then let go
fn port() -> std::io::Result<u16> {
    Ok(TcpListener::bind((LOOPBACK, 0))?.local_addr()?.port())
}

fn ports() -> std::io::Result<Ports> {
    Ok(Ports {
        web_socket: port()?,
        http: port()?,
        gateway: port()?,
        nothing: port()?,
    })
}

// whether `port` binds on the loopback now
fn binds(port: u16) -> bool {
    TcpListener::bind((LOOPBACK, port)).is_ok()
}

fn start_of(port: u16) -> TransportServerStartOptions {
    let mut start = TransportServerStartOptions::default();

    start.address = Some(LOOPBACK.to_owned());
    start.port = Some(port);

    start
}

// a broker adapter's link, to a broker that is not there
fn adapter_of(ports: &Ports, id: &str) -> MqttBrokerAdapterOptions {
    let mut adapter =
        MqttBrokerAdapterOptions::new(format!("mqtt://{LOOPBACK}:{}", ports.nothing), id);

    adapter.password = Some("station".to_owned());

    adapter
}

fn broker_client(name: &str) -> WiringBrokerClient {
    WiringBrokerClient {
        client: ClientOptions::default(),
        transport: BrokerTransportClientOptions::default(),
        connect: BrokerTransportClientConnectOptions::new(name),
    }
}

// the golden's wiring options: every listener on the loopback at its port, each client and each
// broker's adapter at one nothing listens on, and the shaping functions `shapes` gives
fn options_of(ports: &Ports, shapes: Shapes) -> WiringOptions {
    let mut gateway_start = HttpGatewayStartOptions::default();

    gateway_start.address = Some(LOOPBACK.to_owned());
    gateway_start.port = Some(ports.gateway);

    let services = WiringServices {
        station: WiringStationService {
            server: StationServerOptions::new(StationAdmissions {
                operator: AdmissionHook {
                    admits: Arc::new(|_request| false),
                    detail: Some("the hook operator is not written yet".to_owned()),
                },
            }),
            resolvers: Arc::new(|_station| StationResolvers {
                report: Arc::new(|request, response| {
                    Box::pin(async move { response.result(request.payload).await })
                }),
                watch: Arc::new(|request, response| {
                    Box::pin(async move { response.result(request.payload).await })
                }),
            }),
            commands: Arc::new(|_station| StationCommandResolvers {
                ask_name: Arc::new(|_request, response| {
                    Box::pin(async move { response.result("station".to_owned()).await })
                }),
            }),
            client: StationClientOptions::default(),
        },
    };
    let transports = WiringTransports {
        server: WiringServerTransports {
            web_socket: WiringWebSocketServer {
                transport: WebSocketTransportServerOptions::default(),
                start: start_of(ports.web_socket),
            },
            http: WiringHttpServer {
                transport: HttpTransportServerOptions::default(),
                start: start_of(ports.http),
            },
            mqtt: WiringBrokerName {
                name: "station".to_owned(),
            },
            mqtt_report: WiringBrokerName {
                name: "station_report".to_owned(),
            },
        },
        client: WiringClientTransports {
            web_socket: WiringWebSocketClient {
                client: WebSocketClientOptions::default(),
                connect: WebSocketTransportClientConnectOptions::new(LOOPBACK, ports.nothing),
            },
            http: WiringHttpClient {
                client: HttpClientOptions::default(),
                connect: HttpTransportClientConnectOptions::new(LOOPBACK, ports.nothing),
            },
            mqtt: broker_client("station"),
            mqtt_report: broker_client("station_report"),
        },
        brokers: WiringBrokers {
            mqtt: WiringMqtt {
                server: WiringMqttServer {
                    adapter: adapter_of(ports, "station-server"),
                    participant: BrokerParticipantOptions::default(),
                    transport: shapes.broker,
                },
                client: WiringMqttClient {
                    adapter: adapter_of(ports, "station-client"),
                    participant: BrokerParticipantOptions::default(),
                },
            },
        },
        gateway: WiringGateway {
            gateway: shapes.gateway,
            start: gateway_start,
        },
    };

    wiring_options(services, transports)
}

// * a const caller holds the generated constructor's const qualification
const fn wiring_options(services: WiringServices, transports: WiringTransports) -> WiringOptions {
    WiringOptions::new(services, transports)
}

// ── The wiring ────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_wiring_gives_its_server_the_supplied_options() {
    let ports = ports().expect("the ports of a run");
    let mut options = options_of(&ports, Shapes::default());
    let mut limits = RouterLimitsOptions::default();

    limits.maximum_answering_calls = Some(7);

    let mut server_options = ServerOptions::default();

    server_options.limits = Some(limits);
    options.server_options = Some(server_options);

    let wiring = Wiring::new(&options).expect("its wiring");

    assert_eq!(wiring.server().router().limits().maximum_answering_calls, 7);
    wiring.stop().await.expect("its stop");

    let defaults = Wiring::new(&options_of(&ports, Shapes::default())).expect("its defaults");
    assert_eq!(
        defaults.server().router().limits().maximum_answering_calls,
        bead::LIMIT_DEFAULTS.maximum_answering_calls
    );
    defaults.stop().await.expect("its stop");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stop_after_a_failed_start_settles_and_frees_each_port_the_start_bound() {
    let ports = ports().expect("the ports of a run");
    let wiring = Wiring::new(&options_of(&ports, Shapes::default())).expect("its wiring");

    // * its broker kind's transport fails its start, after the WebSocket and HTTP transports listen
    assert!(matches!(
        wiring.start().await,
        Err(WiringStartError::Start(_))
    ));
    assert!(!binds(ports.web_socket), "the WebSocket transport listens");
    assert!(!binds(ports.http), "the HTTP transport listens");

    // * the stop asks every part and settles, and each port binds again at once
    wiring.stop().await.expect("its stop");

    assert!(binds(ports.web_socket), "the WebSocket transport's port");
    assert!(binds(ports.http), "the HTTP transport's port");
    assert!(binds(ports.gateway), "the gateway's port");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shaping_function_that_sets_the_wirings_own_members_is_overridden() {
    let ports = ports().expect("the ports of a run");
    let broker: WiringShape<BrokerTransportServerOptions> = Arc::new(|made| {
        let mut options = made.clone();

        options.names = Vec::new();
        options.procedures_by_name = None;

        options
    });
    let gateway: WiringShape<HttpGatewayOptions> = Arc::new(|made| {
        let mut options = made.clone();

        options.routes = Vec::new();

        options
    });

    // * what the shaping functions set, the wiring sets again: its broker kind's names among them
    let wiring = Wiring::new(&options_of(
        &ports,
        Shapes {
            broker: Some(Arc::clone(&broker)),
            gateway: Some(gateway),
        },
    ))
    .expect("its wiring, whatever the shaping functions set");

    wiring.stop().await.expect("its stop");

    // * what the shaping function would have given, the runtime refuses: a transport with no name
    let participant = BrokerParticipant::new(
        Arc::new(MqttBrokerAdapter::new(&adapter_of(&ports, "other")).expect("an adapter")),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");

    participant
        .server(&broker(&BrokerTransportServerOptions::new(["station"])))
        .expect_err("a transport with no name, refused");

    participant.dispose().await;
}
