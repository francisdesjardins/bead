//! A debugging point an application starts, over a real WebSocket on the loopback.

use core::time::Duration;
use std::sync::Arc;

use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as UpgradeError, http::StatusCode};

use super::{DEVTOOLS_EXTENSION_ORIGIN, DebuggingPointOptions, create_debugging_point};
use crate::client::ClientOptions;
use crate::credentials::authenticating::AccessTokenProvider;
use crate::debug::debug_sources::{DebugSourceOptions, DebugSources, server_debug_source_of};
use crate::debug::debugging_service::DebuggingProcedures;
use crate::debug::metrics::{MetricsRegistry, MetricsRegistryOptions};
use crate::envelope::constants::{ProcedureKind, ProtocolCode};
use crate::envelope::payloads::TextCodec;
use crate::failures::errors::CallError;
use crate::server::ServerOptions;
use crate::service::identity::Procedure;
use crate::service::manager::RequestOptions;
use crate::service::{
    AdmissionRule, Descriptor, DescriptorInit, ServiceClient, ServiceClientOptions,
    ServiceProcedure, ServiceServer, ServiceServerOptions, request_of,
};
use crate::testing::{patience, rest};
use crate::transport::TransportServerStartOptions;
use crate::websocket::facade::{
    WebSocketClient, WebSocketClientOptions, WebSocketServer, WebSocketServerOptions,
};
use crate::websocket::transport_client::WebSocketTransportClientConnectOptions;

const PATIENCE: Duration = Duration::from_secs(10);

const TOKEN: &str = "a-token-that-only-this-test-knows";

fn greet() -> Descriptor<TextCodec, TextCodec> {
    request_of(DescriptorInit {
        procedure: Procedure {
            service_id: 7,
            procedure_id: 1,
            procedure_name: "greet".to_owned(),
            service_revision: 2,
            procedure_kind: Some(ProcedureKind::Request),
            maximum_payload_bytes: None,
            deprecation: None,
        },
        admission: AdmissionRule::None,
        failures: Vec::new(),
        request: TextCodec,
        result: TextCodec,
        validate: None,
    })
    .expect("a descriptor")
}

// starts a server on the IPv4 loopback, and gives its port
async fn port_of(server: &WebSocketServer) -> u16 {
    patience(
        PATIENCE,
        server.transport().start(&TransportServerStartOptions {
            address: Some("127.0.0.1".to_owned()),
            find_open_port: Some(true),
            ..TransportServerStartOptions::default()
        }),
    )
    .await
    .expect("started in time")
    .expect("started")
    .port
}

async fn connect_to(port: u16, token: Option<&'static str>) -> WebSocketClient {
    let client = WebSocketClient::new(&WebSocketClientOptions {
        client: Some(ClientOptions {
            access_token: token.map(|token| {
                AccessTokenProvider::new(move |_| async move { Ok(Some(token.to_owned())) })
            }),
            ..ClientOptions::default()
        }),
        ..WebSocketClientOptions::default()
    })
    .expect("a client");

    patience(
        PATIENCE,
        client.connect(&WebSocketTransportClientConnectOptions::new(
            "127.0.0.1",
            port,
        )),
    )
    .await
    .expect("connected in time")
    .expect("connected");

    client
}

struct Tool {
    client: WebSocketClient,
    procedures: DebuggingProcedures,
    service: ServiceClient,
}

impl Tool {
    async fn connect(port: u16, token: &'static str) -> Self {
        let client = connect_to(port, Some(token)).await;
        let procedures = DebuggingProcedures::new().expect("the procedures");
        let service = ServiceClient::new(
            procedures.all(),
            client.client(),
            &ServiceClientOptions::default(),
        )
        .expect("the service's client");

        Self {
            client,
            procedures,
            service,
        }
    }

    async fn pull(&self) -> Result<Value, CallError> {
        let call = self
            .service
            .requester_of(&self.procedures.pull)
            .expect("a requester")
            .call(json!({}), &RequestOptions::default())
            .expect("a call");

        patience(PATIENCE, call).await.expect("answered in time")
    }

    async fn exposition(&self) -> Value {
        let call = self
            .service
            .requester_of(&self.procedures.exposition)
            .expect("a requester")
            .call(json!({ "source": 1 }), &RequestOptions::default())
            .expect("a call");

        patience(PATIENCE, call)
            .await
            .expect("answered in time")
            .expect("an answer")
    }
}

// what an upgrade that names `origin` comes to
async fn upgrade_of(port: u16, origin: &'static str) -> String {
    let mut request = format!("ws://127.0.0.1:{port}/")
        .into_client_request()
        .expect("a request");

    request
        .headers_mut()
        .insert("Origin", HeaderValue::from_static(origin));

    let socket = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("a socket");

    match tokio_tungstenite::client_async(request, socket).await {
        Ok(_) => "open".to_owned(),
        Err(UpgradeError::Http(response)) if response.status() == StatusCode::FORBIDDEN => {
            "403".to_owned()
        }
        Err(error) => error.to_string(),
    }
}

fn run_of(character: char, length: usize) -> String {
    core::iter::repeat_n(character, length).collect()
}

// an application that greets, counted into `registry`
fn greeting_application(registry: &MetricsRegistry) -> WebSocketServer {
    let application = WebSocketServer::new(&WebSocketServerOptions {
        server: Some(ServerOptions {
            metrics_registry: Some(registry.clone()),
            ..ServerOptions::default()
        }),
        ..WebSocketServerOptions::default()
    })
    .expect("a server");
    let greet = greet();
    let greeter = ServiceServer::new(
        vec![ServiceProcedure::from(&greet)],
        &ServiceServerOptions::default(),
    )
    .expect("the service");

    greeter
        .on(
            &greet,
            Arc::new(|request, response| response.answer(format!("hello, {}", request.payload))),
        )
        .expect("the resolver");
    greeter.offer(application.server()).expect("offered");

    application
}

// greets `name` through `caller`
async fn ask(caller: &WebSocketClient, name: &str) {
    let greet = greet();
    let call = ServiceClient::new(
        vec![ServiceProcedure::from(&greet)],
        caller.client(),
        &ServiceClientOptions::default(),
    )
    .expect("the service's client")
    .requester_of(&greet)
    .expect("a requester")
    .call(name.to_owned(), &RequestOptions::default())
    .expect("a call");

    patience(PATIENCE, call)
        .await
        .expect("answered in time")
        .expect("an answer");
}

fn steps_of(records: &[Value]) -> Vec<String> {
    records
        .iter()
        .map(|record| {
            let word = |name: &str| record.get(name).and_then(Value::as_str).unwrap_or_default();

            format!("{} {}", word("kind"), word("direction"))
        })
        .collect()
}

// debugging 14.11
#[tokio::test]
async fn a_point_is_refused_without_a_token_of_32_characters_or_with_one_off_its_grammar_whatever_its_address()
 {
    let whole = run_of('x', 32);
    let refused_with = |token: &str| {
        create_debugging_point(&DebugSources::new(), &DebuggingPointOptions::new(token))
            .map(drop)
            .map_err(|refused| refused.to_string())
    };

    for token in [
        String::new(),
        run_of('x', 31),
        format!("{whole} "),
        format!("{whole}é"),
        run_of('=', 32),
    ] {
        assert_eq!(
            refused_with(&token),
            Err(
                "a debugging point's token is 32 characters at least, of an access token's grammar"
                    .to_owned()
            ),
            "{token:?}, which its refusal does not say"
        );
    }

    assert_eq!(refused_with(&whole), Ok(()), "32 characters");
    assert!(
        !format!("{:?}", DebuggingPointOptions::new(&whole)).contains(&whole),
        "nor do its options' words"
    );
}

// debugging 14.1, 14.7, 14.9, 14.11, 14.12
#[tokio::test]
async fn a_tool_that_holds_the_token_reads_the_calls_of_a_server_and_nothing_listens_before_it_does_nor_after_it_goes()
 {
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry");
    let application = greeting_application(&registry);
    let sources = DebugSources::new();

    sources.register(server_debug_source_of(
        application.server(),
        &DebugSourceOptions {
            exposition: Some(Arc::new(move || Some(registry.exposition().text))),
            ..DebugSourceOptions::new("greeter")
        },
    ));

    let point = create_debugging_point(&sources, &DebuggingPointOptions::new(TOKEN))
        .expect("a debugging point");
    let caller = connect_to(port_of(&application).await, None).await;
    let port = port_of(&point).await;
    let is_debugging = || application.services().is_debugging();

    ask(&caller, "unseen").await;
    assert!(!is_debugging(), "no tool yet");

    let stranger = Tool::connect(port, "a-token-that-was-guessed-by-a-tool").await;
    let refused = stranger.pull().await;

    assert!(
        matches!(&refused, Err(CallError::Failure(failure)) if failure.is_protocol_code(&[ProtocolCode::SESSION_REQUIRED])),
        "{refused:?}"
    );
    assert!(!is_debugging(), "a stranger starts nothing");

    let tool = Tool::connect(port, TOKEN).await;

    tool.pull().await.expect("a watch");
    assert!(is_debugging(), "a tool reads");
    ask(&caller, "a secret").await;

    let mut records: Vec<Value> = Vec::new();

    while records.len() < 4 {
        let pulled = tool.pull().await.expect("records");

        records.extend(
            pulled
                .get("records")
                .and_then(Value::as_array)
                .cloned()
                .expect("a list"),
        );
    }

    assert_eq!(
        steps_of(&records),
        ["envelope rx", "call rx", "envelope tx", "call tx"],
        "its call, step by step"
    );
    assert!(
        !Value::from(records).to_string().contains("a secret"),
        "no payload"
    );
    assert!(
        tool.exposition()
            .await
            .to_string()
            .contains("# TYPE bead_server_call_started_total counter"),
        "its metrics"
    );

    patience(PATIENCE, tool.client.dispose())
        .await
        .expect("disposed in time")
        .expect("disposed");

    let gone = patience(PATIENCE, async {
        while is_debugging() {
            rest(Duration::from_millis(10)).await;
        }
    });

    assert!(gone.await.is_ok(), "nothing listens once it went");

    for disposed in [
        stranger.client.dispose(),
        caller.dispose(),
        point.dispose(),
        application.dispose(),
    ] {
        patience(PATIENCE, disposed)
            .await
            .expect("disposed in time")
            .expect("disposed");
    }
}

// debugging 14.11
#[tokio::test]
async fn a_point_takes_the_extension_s_origin_and_those_it_is_given_and_refuses_a_page_of_any_other()
 {
    let mut options = DebuggingPointOptions::new(TOKEN);

    options.origins = Some(vec!["http://tool.test".to_owned()]);

    let point = create_debugging_point(&DebugSources::new(), &options).expect("a debugging point");
    let port = port_of(&point).await;

    assert_eq!(
        [
            upgrade_of(port, DEVTOOLS_EXTENSION_ORIGIN).await,
            upgrade_of(port, "http://tool.test").await,
            upgrade_of(port, "http://any.test").await,
        ],
        ["open", "open", "403"],
        "its own, one given, any other"
    );
    patience(PATIENCE, point.dispose())
        .await
        .expect("disposed in time")
        .expect("disposed");
}
