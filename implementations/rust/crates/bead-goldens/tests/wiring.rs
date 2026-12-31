//! The goldens' wired outputs run as an application mounts them (decision 0058). Over `wiring`, a
//! stop after a failed start settles and frees each port the start bound, and a shaping function
//! that sets the wiring's own fields is overridden. Over `keyword-wiring`, the server's options
//! reach its server: a verifier and a registry, and limits raised with its transport's bound. Each
//! service is asked what it offers once, given its server; its report hears each report once, and
//! what it panics goes no further. These are the twins of the C# side's
//! `WiringTests`, of the TypeScript target's `wiring.test.ts` and of the TypeScript side's
//! `goldens/wiring.test.ts`. That a stop lets go of what the resolvers hold is Rust's alone.

use std::error::Error;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use bead::{
    AdmissionHook, BrokerParticipant, BrokerParticipantOptions,
    BrokerTransportClientConnectOptions, BrokerTransportClientOptions,
    BrokerTransportServerOptions, CallError, ClientOptions, CommandOptions, ConnectionHandle,
    Credentials, ElsewhereSession, ElsewhereVerificationRequest, HttpClientOptions,
    HttpGatewayOptions, HttpGatewayStartOptions, HttpTransportClientConnectOptions,
    HttpTransportServerOptions, JsonCodec, MetricsRegistry, MetricsRegistryOptions,
    MqttBrokerAdapter, MqttBrokerAdapterOptions, PartReport, PayloadCodec, ProtocolCode,
    RequestCredential, RequestOptions, ResolverCall, ResolverCallback, ResolverError,
    RouterLimitsOptions, ServerOptions, SessionManager, TextCodec, TransportServerStartOptions,
    WebSocketClientOptions, WebSocketTransportClientConnectOptions,
    WebSocketTransportServerOptions, resolver_of,
};
use bead_goldens::keyword_wiring::bead_wiring::{
    Wiring as KeywordWiring, WiringAsyncOffer, WiringAsyncService, WiringClassOffer,
    WiringClassService, WiringClientOffer, WiringClientService,
    WiringClientTransports as KeywordClientTransports, WiringMqttOffer, WiringMqttService,
    WiringObjectOffer, WiringObjectService, WiringOptions as KeywordOptions, WiringOptionsOffer,
    WiringOptionsService, WiringServerOffer, WiringServerService,
    WiringServerTransports as KeywordServerTransports, WiringServices as KeywordServices,
    WiringToOffer, WiringToService, WiringTransports as KeywordTransports,
    WiringWebSocketClient as KeywordWebSocketClient,
    WiringWebSocketServer as KeywordWebSocketServer,
};
use bead_goldens::keyword_wiring::services::{
    AsyncClientOptions, AsyncOutbound, AsyncResolvers, AsyncServerOptions, ClassClientOptions,
    ClassResolvers, ClassServerOptions, ClientClientOptions, ClientResolvers, ClientServerOptions,
    MqttClientOptions, MqttCommandResolvers, MqttResolvers, MqttServerOptions, ObjectClientOptions,
    ObjectResolvers, ObjectServerOptions, OptionsClientOptions, OptionsResolvers,
    OptionsServerOptions, ServerClientOptions, ServerResolvers, ServerServerOptions,
    ToClientOptions, ToCommandResolvers, ToResolvers, ToServerOptions,
};
use bead_goldens::wiring::bead_wiring::{
    Wiring, WiringBrokerClient, WiringBrokerName, WiringBrokers, WiringClientTransports,
    WiringGateway, WiringHttpClient, WiringHttpServer, WiringMqtt, WiringMqttClient,
    WiringMqttServer, WiringOptions, WiringServerTransports, WiringServices, WiringShape,
    WiringStartError, WiringStationOffer, WiringStationService, WiringTransports,
    WiringWebSocketClient, WiringWebSocketServer,
};
use bead_goldens::wiring::services::{
    StationAdmissions, StationClientOptions, StationCommandResolvers, StationResolvers,
    StationServerOptions,
};
use serde_json::{Value, json};

// the loopback every listener and every client of a run is on
const LOOPBACK: &str = "127.0.0.1";

// what a client's upgrade carries as its `ELSEWHERE` credential
const CARRIED: &str = "Probe sub=ada";

const MIB: u64 = 1_048_576;

// what a side's resolver fails with
const TWO_LINES: &str = "one line\nand another";

// the bound of every wait
const FIVE_SECONDS: Duration = Duration::from_secs(5);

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
            server: Arc::new(|_server| WiringStationOffer {
                options: StationServerOptions::new(StationAdmissions {
                    operator: AdmissionHook {
                        admits: Arc::new(|_request| false),
                        detail: Some("the hook operator is not written yet".to_owned()),
                    },
                }),
                resolvers: Box::new(|_station| StationResolvers {
                    report: Arc::new(|request, response| {
                        Box::pin(async move { response.answer(request.payload).await })
                    }),
                    watch: Arc::new(|request, response| {
                        Box::pin(async move { response.answer(request.payload).await })
                    }),
                }),
            }),
            commands: Arc::new(|_station| StationCommandResolvers {
                ask_name: Arc::new(|_request, response| {
                    Box::pin(async move { response.answer("station".to_owned()).await })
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

// what a run of the keyword wiring is given beside its defaults: the server's options, its client
// router's limits, its server transport's message bound and the credential its client's upgrade
// carries
#[derive(Default)]
struct Given {
    server: Option<ServerOptions>,
    limits: Option<RouterLimitsOptions>,
    maximum_message_bytes: Option<u64>,
    credential: Option<String>,
}

// what a resolver that signs its caller in is given: the wiring's sessions
struct Dependencies {
    sessions: SessionManager,
}

// signs its caller in under the name its payload gives, and answers the name the session holds
async fn sign_in(
    given: Arc<Dependencies>,
    call: ResolverCall<JsonCodec, JsonCodec>,
) -> Result<(), ResolverError> {
    let ResolverCall {
        request, response, ..
    } = call;
    let mut session = given.sessions.create(request.connection_handle);

    session.data = Some(request.payload);

    let session = given
        .sessions
        .set(session)
        .map_err(ResolverError::other)?
        .await
        .map_err(ResolverError::other)?;

    response.answer(json!({ "as": session.data })).await
}

// what a side's resolver holds, beside what reaches its own service: told as it is let go of
struct Held {
    by: &'static str,
    told: Sender<&'static str>,
}

impl Drop for Held {
    fn drop(&mut self) {
        self.told.send(self.by).ok();
    }
}

// what no test calls, holding `given`
fn holding<Codec, Given>(_: Codec, given: &Given) -> ResolverCallback<Codec, Codec>
where
    Codec: PayloadCodec,
    Given: Clone + Send + Sync + 'static,
{
    resolver_of(given, |_given, _call: ResolverCall<Codec, Codec>| async {
        Ok(())
    })
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// a `report` that answers the length of its payload's JSON
fn measured() -> ResolverCallback<JsonCodec, JsonCodec> {
    Arc::new(|request, response| {
        Box::pin(async move {
            let length = serde_json::to_string(&request.payload).map_or(0, |written| written.len());

            response.answer(json!({ "length": length })).await
        })
    })
}

// what fails its call, over two lines
fn failing<Codec: PayloadCodec>(_: Codec) -> ResolverCallback<Codec, Codec> {
    Arc::new(|_request, _response| {
        Box::pin(async { Err(ResolverError::other(std::io::Error::other(TWO_LINES))) })
    })
}

// a report, as a test keeps it past the call that tells it
#[derive(Debug, PartialEq, Eq)]
struct Told {
    line: String,
    part: String,
    connection_handle: Option<ConnectionHandle>,
    error: Option<String>,
    origin: Option<String>,
}

impl From<&PartReport<'_>> for Told {
    fn from(report: &PartReport<'_>) -> Self {
        Self {
            line: report.line.to_owned(),
            part: report.part.to_owned(),
            connection_handle: report.connection_handle.cloned(),
            error: report.error.map(ToString::to_string),
            origin: report.refusal.and_then(|refusal| refusal.origin.clone()),
        }
    }
}

// the status line an upgrade is refused with: a page's, whose origin the server does not list
fn refusal_of(port: u16) -> std::io::Result<String> {
    let mut page = TcpStream::connect((LOOPBACK, port))?;
    let mut status = String::new();

    page.set_read_timeout(Some(FIVE_SECONDS))?;
    write!(
        page,
        "GET / HTTP/1.1\r\nHost: {LOOPBACK}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: https://page.example\r\n\r\n"
    )?;
    BufReader::new(page).read_line(&mut status)?;

    Ok(status)
}

// `Async`'s `report` called once: the code its server fails it with
async fn failed_of(wiring: &KeywordWiring) -> Option<ProtocolCode> {
    let made = wiring
        .clients()
        .self_
        .r#async
        .request()
        .report
        .call(json!("ada"), &RequestOptions::default())
        .ok()?;

    match made.await {
        Err(CallError::Failure(failure)) => failure.protocol_code(),
        _ => None,
    }
}

// what no test calls: the services whose procedures bear the names of the runtime's members
fn uncalled<Codec: PayloadCodec>(_: Codec) -> ResolverCallback<Codec, Codec> {
    Arc::new(|_request, _response| Box::pin(async { Ok(()) }))
}

// the keyword wiring's options: its WebSocket transport on the loopback at `port`, its client
// connected to it, and what `given` sets
fn keyword_options_of(port: u16, given: Given) -> KeywordOptions {
    let mut transport = WebSocketTransportServerOptions::default();
    let mut client = WebSocketClientOptions::default();
    let mut connect = WebSocketTransportClientConnectOptions::new(LOOPBACK, port);

    transport.maximum_message_bytes = given.maximum_message_bytes;

    if let Some(limits) = given.limits {
        let mut options = ClientOptions::default();

        options.limits = Some(limits);
        client.client = Some(options);
    }

    connect.credential = given.credential.map(Into::into);

    let services = KeywordServices {
        class: WiringClassService {
            server: Arc::new(|_server| WiringClassOffer {
                options: ClassServerOptions::default(),
                resolvers: Box::new(|_class| ClassResolvers { report: measured() }),
            }),
            client: ClassClientOptions::default(),
        },
        client: WiringClientService {
            server: Arc::new(|_server| WiringClientOffer {
                options: ClientServerOptions::default(),
                resolvers: Box::new(|_client| ClientResolvers { report: measured() }),
            }),
            client: ClientClientOptions::default(),
        },
        options: WiringOptionsService {
            server: Arc::new(|_server| WiringOptionsOffer {
                options: OptionsServerOptions::default(),
                resolvers: Box::new(|_options| OptionsResolvers { report: measured() }),
            }),
            client: OptionsClientOptions::default(),
        },
        r#async: WiringAsyncService {
            server: Arc::new(|_server| WiringAsyncOffer {
                options: AsyncServerOptions::default(),
                resolvers: Box::new(|_async| AsyncResolvers { report: measured() }),
            }),
            client: AsyncClientOptions::default(),
        },
        object: WiringObjectService {
            server: Arc::new(|_server| WiringObjectOffer {
                options: ObjectServerOptions::default(),
                resolvers: Box::new(|_object| ObjectResolvers { report: measured() }),
            }),
            client: ObjectClientOptions::default(),
        },
        server: WiringServerService {
            server: Arc::new(|_server| WiringServerOffer {
                options: ServerServerOptions::default(),
                resolvers: Box::new(|_server| ServerResolvers { report: measured() }),
            }),
            client: ServerClientOptions::default(),
        },
        to: WiringToService {
            server: Arc::new(|_server| WiringToOffer {
                options: ToServerOptions::default(),
                resolvers: Box::new(|_to| ToResolvers {
                    to: uncalled(JsonCodec),
                }),
            }),
            commands: Arc::new(|_client| ToCommandResolvers {
                notify: uncalled(TextCodec),
            }),
            client: ToClientOptions::default(),
        },
        mqtt: WiringMqttService {
            server: Arc::new(|_server| WiringMqttOffer {
                options: MqttServerOptions::default(),
                resolvers: Box::new(|_mqtt| MqttResolvers {
                    offer: uncalled(JsonCodec),
                    to: uncalled(JsonCodec),
                    notify: uncalled(JsonCodec),
                    command: uncalled(JsonCodec),
                }),
            }),
            commands: Arc::new(|_client| MqttCommandResolvers {
                to_each: uncalled(TextCodec),
                to_others: uncalled(TextCodec),
                outbound: uncalled(TextCodec),
            }),
            client: MqttClientOptions::default(),
        },
    };
    let transports = KeywordTransports {
        server: KeywordServerTransports {
            self_: KeywordWebSocketServer {
                transport,
                start: start_of(port),
            },
        },
        client: KeywordClientTransports {
            self_: KeywordWebSocketClient { client, connect },
        },
    };
    let mut options = KeywordOptions::new(services, transports);

    options.server = given.server;

    options
}

// what a run of the keyword wiring settles with: its call's outcome, or what its wiring failed by
type Run = Result<Result<Value, CallError>, Box<dyn Error + Send + Sync>>;

// the keyword wiring that `given` sets, on a port of its own, started by its own start, `Async`'s
// `report` called once with `payload`, presenting `ELSEWHERE` where its upgrade carries a
// credential, then stopped, whatever its start and its call settled with
async fn report_of(payload: Value, given: Given) -> Run {
    let mut call = RequestOptions::default();

    if let Some(carried) = &given.credential {
        call.credential = Some(RequestCredential::Elsewhere(carried.clone()));
    }

    let wiring = KeywordWiring::new(&keyword_options_of(port()?, given))?;
    let answer = match wiring.start().await {
        Ok(_) => Ok(
            match wiring
                .clients()
                .self_
                .r#async
                .request()
                .report
                .call(payload, &call)
            {
                Ok(made) => made.await,
                Err(refused) => Err(CallError::Refused(refused)),
            },
        ),
        Err(error) => Err(error),
    };

    wiring.stop().await?;

    Ok(answer?)
}

// ── The wiring ────────────────────────────────────────────────────────────────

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
    // ! the gateway's port stays unchecked: its start was never reached, so any test may hold it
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_wiring_asks_each_service_what_it_offers_once_given_its_server_then_its_resolvers_given_what_it_sends()
 {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let given = Arc::new(Mutex::new(None));
    let mut options = keyword_options_of(port().expect("a port"), Given::default());
    let (asks, server_given) = (Arc::clone(&asked), Arc::clone(&given));

    // * what its resolvers are given is held by its type: they compile over `AsyncOutbound` alone
    options.services.r#async.server = Arc::new(move |server| {
        let asks = Arc::clone(&asks);
        // its dependencies made of its server's sessions, by which its resolver signs its caller in
        let dependencies = Arc::new(Dependencies {
            sessions: server.sessions().clone(),
        });

        locked(&asks).push("server");
        *locked(&server_given) = Some(server.transport());

        WiringAsyncOffer {
            options: AsyncServerOptions::default(),
            resolvers: Box::new(move |_sends: &AsyncOutbound| {
                locked(&asks).push("resolvers");

                AsyncResolvers {
                    report: resolver_of(&dependencies, sign_in),
                }
            }),
        }
    });

    let wiring = KeywordWiring::new(&options).expect("its wiring");
    let transport = locked(&given).take().expect("the server it was given");

    assert_eq!(*locked(&asked), ["server", "resolvers"]);
    assert!(
        Arc::ptr_eq(&transport, &wiring.server().transport()),
        "the wiring's own server"
    );

    wiring.start().await.expect("its start");

    let answered = wiring
        .clients()
        .self_
        .r#async
        .request()
        .report
        .call(json!("ada"), &RequestOptions::default())
        .expect("its call")
        .await
        .expect("its answer");
    let sessions = wiring.server().sessions().all().await;

    assert_eq!(answered, json!({ "as": "ada" }));
    assert_eq!(
        sessions
            .into_iter()
            .map(|session| session.data)
            .collect::<Vec<_>>(),
        [Some(json!("ada"))]
    );
    // * asked once, whatever ran since
    assert_eq!(*locked(&asked), ["server", "resolvers"]);

    wiring.stop().await.expect("its stop");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_wirings_report_hears_each_report_once_as_one_line_beside_a_listener_of_the_applications_own()
 {
    let (tells, told) = channel();
    let (owns, own) = channel();
    let port = port().expect("a port");
    let mut options = keyword_options_of(port, Given::default());

    options.services.r#async.server = Arc::new(|_server| WiringAsyncOffer {
        options: AsyncServerOptions::default(),
        resolvers: Box::new(|_async| AsyncResolvers {
            report: failing(JsonCodec),
        }),
    });
    options.services.to.commands = Arc::new(|_client| ToCommandResolvers {
        notify: failing(TextCodec),
    });
    options.report = Some(Arc::new(move |report| {
        tells.send(Told::from(report)).expect("a test that hears");
    }));

    let wiring = KeywordWiring::new(&options).expect("its wiring");

    wiring
        .server()
        .router()
        .on_error(Arc::new(move |error, _connection_handle| {
            owns.send(error.to_string()).expect("a test that hears");
        }));
    wiring.start().await.expect("its start");

    // * its server's router
    assert_eq!(
        failed_of(&wiring).await,
        Some(ProtocolCode::PROCEDURE_FAILED)
    );

    let failed = told.recv_timeout(FIVE_SECONDS).expect("a report");
    let connection_handle = failed.connection_handle.clone().expect("its connection");

    assert_eq!(
        failed,
        Told {
            line: format!("{connection_handle}: one line\\nand another"),
            part: "server".to_owned(),
            connection_handle: Some(Arc::clone(&connection_handle)),
            error: Some(TWO_LINES.to_owned()),
            origin: None,
        }
    );

    // * its server's transport
    assert!(
        refusal_of(port)
            .expect("an answer")
            .starts_with("HTTP/1.1 403 "),
        "refused by its status"
    );
    assert_eq!(
        told.recv_timeout(FIVE_SECONDS).expect("a report"),
        Told {
            line: "refused 403 origin-refused".to_owned(),
            part: "server".to_owned(),
            connection_handle: None,
            error: None,
            origin: Some("https://page.example".to_owned()),
        }
    );

    // * its client's router, under its key
    wiring
        .services()
        .to
        .to(&connection_handle)
        .command()
        .notify
        .call("ada".to_owned(), &CommandOptions::default())
        .expect("its command")
        .await
        .expect_err("a command its client fails");

    let client = told.recv_timeout(FIVE_SECONDS).expect("a report");

    assert_eq!(client.line, "self client: one line\\nand another");
    assert_eq!(client.part, "self client");

    // * once each: a second would be told by the end of its stop
    wiring.stop().await.expect("its stop");
    assert!(told.try_recv().is_err(), "each report told once");
    assert_eq!(own.try_iter().collect::<Vec<_>>(), [TWO_LINES]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_wirings_report_that_throws_is_told_no_more_than_a_refusals_own_throw_and_the_wiring_goes_on()
 {
    let (tells, told) = channel();
    let port = port().expect("a port");
    let mut options = keyword_options_of(port, Given::default());

    options.services.r#async.server = Arc::new(|_server| WiringAsyncOffer {
        options: AsyncServerOptions::default(),
        resolvers: Box::new(|_async| AsyncResolvers {
            report: failing(JsonCodec),
        }),
    });
    options.report = Some(Arc::new(move |report| {
        tells.send(Told::from(report)).expect("a test that hears");

        std::panic::panic_any("its own");
    }));

    let wiring = KeywordWiring::new(&options).expect("its wiring");
    let next = || told.recv_timeout(FIVE_SECONDS).expect("a report");

    wiring.start().await.expect("its start");

    // * panicked on an error, dropped; on a refusal, told once more as an error of no connection
    assert_eq!(
        failed_of(&wiring).await,
        Some(ProtocolCode::PROCEDURE_FAILED)
    );
    assert!(next().connection_handle.is_some(), "its connection");
    refusal_of(port).expect("an answer");
    assert_eq!(next().line, "refused 403 origin-refused");
    assert_eq!(next().line, "no connection: a listener panicked: its own");

    // * the call after them is answered as the first was
    assert_eq!(
        failed_of(&wiring).await,
        Some(ProtocolCode::PROCEDURE_FAILED)
    );
    assert!(next().connection_handle.is_some(), "its connection");
    wiring.stop().await.expect("its stop");
    assert!(told.try_recv().is_err(), "told no more");
}

// through a whole wiring: each side's resolvers hold what reaches their own service, and a stop lets
// go of both, the wiring and its options still held
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_disposed_server_and_a_disposed_client_let_go_of_their_resolvers() {
    let (told, let_go) = channel();
    let mut options = keyword_options_of(port().expect("a port"), Given::default());
    let by_client = told.clone();

    options.services.to.server = Arc::new(move |server| {
        let held = Arc::new(Held {
            by: "server",
            told: told.clone(),
        });
        let sessions = server.sessions().clone();

        WiringToOffer {
            options: ToServerOptions::default(),
            resolvers: Box::new(move |to| ToResolvers {
                to: holding(JsonCodec, &(held, sessions, to.clone())),
            }),
        }
    });
    options.services.to.commands = Arc::new(move |client| {
        let held = Arc::new(Held {
            by: "client",
            told: by_client.clone(),
        });

        ToCommandResolvers {
            notify: holding(TextCodec, &(held, client.clone())),
        }
    });

    let wiring = KeywordWiring::new(&options).expect("its wiring");

    wiring.start().await.expect("its start");
    assert!(let_go.try_recv().is_err(), "held while the wiring runs");
    wiring.stop().await.expect("its stop");

    let mut sides = [
        let_go.recv_timeout(FIVE_SECONDS).expect("a side let go"),
        let_go.recv_timeout(FIVE_SECONDS).expect("the other side"),
    ];

    sides.sort_unstable();
    assert_eq!(sides, ["client", "server"]);
    drop((wiring, options));
}

// ── The server's options ──────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_wired_server_given_a_verifier_answers_an_elsewhere_call_and_counts_it_in_its_registry() {
    // * with no server options, the server has no verifier, and refuses the scheme
    let refused = report_of(
        json!({ "at": 1 }),
        Given {
            credential: Some(CARRIED.to_owned()),
            ..Given::default()
        },
    )
    .await
    .expect("its run");

    match refused {
        Err(CallError::Failure(failure)) => assert_eq!(
            failure.protocol_code(),
            Some(ProtocolCode::CREDENTIAL_UNSUPPORTED),
            "{failure:?}"
        ),
        other => panic!("refused CREDENTIAL_UNSUPPORTED, not {other:?}"),
    }

    // * given a verifier that accepts what the upgrade carried, and a registry, it answers and counts
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry");
    let mut credentials = Credentials::default();
    let mut server = ServerOptions::default();

    credentials.verify = Some(Arc::new(
        |request: ElsewhereVerificationRequest, _signal| {
            Box::pin(async move {
                Ok((request.carried == CARRIED).then(|| ElsewhereSession {
                    id: "ada".to_owned(),
                    data: None,
                    end: None,
                }))
            })
        },
    ));
    server.credentials = Some(credentials);
    server.metrics_registry = Some(registry.clone());

    let answered = report_of(
        json!({ "at": 1 }),
        Given {
            server: Some(server),
            credential: Some(CARRIED.to_owned()),
            ..Given::default()
        },
    )
    .await
    .expect("its run")
    .expect("its answer");

    assert_eq!(answered, json!({ "length": 8 }));
    assert!(
        registry
            .exposition()
            .text
            .contains("bead_server_call_started_total{rpc_method=\"4/report\"} 1"),
        "{}",
        registry.exposition().text
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_wired_server_and_its_websocket_transport_both_raised_carry_an_envelope_past_the_default_bound()
 {
    let mut limits = RouterLimitsOptions::default();
    let mut server = ServerOptions::default();

    // * the envelope and the chunk past the 20,000,000 bytes sent, the budget at its default
    limits.maximum_envelope_bytes = Some(32 * MIB);
    limits.chunk_bytes = Some(32 * MIB);
    limits.window_bytes = Some(64 * MIB);
    limits.maximum_payload_bytes = Some(24 * MIB);
    server.limits = Some(limits.clone());

    // * a JSON string of 19,999,998 characters, 20,000,000 bytes with its quotes
    let answered = report_of(
        Value::String(core::iter::repeat_n('x', 19_999_998).collect()),
        Given {
            server: Some(server),
            limits: Some(limits),
            maximum_message_bytes: Some(32 * MIB),
            ..Given::default()
        },
    )
    .await
    .expect("its run")
    .expect("its answer");

    assert_eq!(answered, json!({ "length": 20_000_000 }));
}
