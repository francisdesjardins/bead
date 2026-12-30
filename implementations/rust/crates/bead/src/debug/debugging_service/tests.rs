//! The debugging service, on a server in memory, which any transport of Bead's would be.

use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde_json::{Value, json};

use super::{DebuggingProcedures, DebuggingService, TOO_MANY_WATCHES};
use crate::client::{Client, ClientOptions};
use crate::credentials::authenticating::AccessTokenProvider;
use crate::credentials::{AccessTokenVerifier, Credentials};
use crate::debug::debug_sources::{DebugSide, DebugSource, DebugSourceOptions, DebugSources};
use crate::envelope::constants::ProtocolCode;
use crate::envelope::payloads::JsonCodec;
use crate::failures::errors::CallError;
use crate::memory::{
    MemoryTransportClient, MemoryTransportClientConnectOptions, MemoryTransportClientOptions,
    MemoryTransportServer, MemoryTransportServerOptions,
};
use crate::runtime::clock::SharedClock;
use crate::server::{Server, ServerOptions};
use crate::service::manager::RequestOptions;
use crate::service::{Descriptor, ServiceClient, ServiceClientOptions, failures_of};
use crate::testing::SteppingClock;

// a source called `a source`, whose metrics are what `gives` gives
fn giving(gives: impl Fn() -> Option<String> + Send + Sync + 'static) -> DebugSource {
    DebugSource::new(
        (
            DebugSide::Server,
            &DebugSourceOptions {
                exposition: Some(Arc::new(gives)),
                ..DebugSourceOptions::new("a source")
            },
        ),
        Arc::new(|_| Box::new(|| {})),
    )
}

struct Started {
    clock: Arc<SteppingClock>,
    memory: MemoryTransportServer,
    sources: DebugSources,
    procedures: DebuggingProcedures,
}

struct Tool {
    clock: Arc<SteppingClock>,
    service: ServiceClient,
    _client: Client<MemoryTransportClient>,
}

impl Started {
    async fn new() -> Self {
        let clock = SteppingClock::new(UNIX_EPOCH);
        let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
        let memory = MemoryTransportServer::new(&MemoryTransportServerOptions {
            clock: Some(Arc::clone(&shared)),
            ..MemoryTransportServerOptions::default()
        })
        .expect("a transport");
        let server = Server::new(
            Arc::new(memory.clone()),
            &ServerOptions {
                credentials: Some(Credentials {
                    audiences: vec!["test".to_owned()],
                    verify_access_token: Some(AccessTokenVerifier::new(|_, _| async {
                        Ok(Some(
                            json!({ "aud": "test", "exp": 60, "iss": "test", "sub": "test" }),
                        ))
                    })),
                    ..Credentials::default()
                }),
                ..ServerOptions::default()
            },
        )
        .expect("a server");
        let sources = DebugSources::new();

        DebuggingService::new(&sources, &shared)
            .expect("the service")
            .server()
            .offer(&server)
            .expect("offered");
        memory.start().await.expect("started");

        Self {
            clock,
            memory,
            sources,
            procedures: DebuggingProcedures::new().expect("the procedures"),
        }
    }

    async fn connect(&self, token: Option<&'static str>) -> Tool {
        let shared: SharedClock = Arc::<SteppingClock>::clone(&self.clock);
        let transport = MemoryTransportClient::new(&MemoryTransportClientOptions {
            clock: Some(shared),
        })
        .expect("a transport");
        let client = Client::new(
            Arc::new(transport),
            &ClientOptions {
                access_token: token.map(|token| {
                    AccessTokenProvider::new(move |_| async move { Ok(Some(token.to_owned())) })
                }),
                ..ClientOptions::default()
            },
        )
        .expect("a client");

        client
            .connect(&MemoryTransportClientConnectOptions::new(
                self.memory.clone(),
            ))
            .await
            .expect("connected");

        Tool {
            clock: Arc::clone(&self.clock),
            service: ServiceClient::new(
                self.procedures.all(),
                &client,
                &ServiceClientOptions::default(),
            )
            .expect("the service's client"),
            _client: client,
        }
    }
}

impl Tool {
    async fn ask(
        &self,
        (descriptor, payload): (&Descriptor<JsonCodec, JsonCodec>, Value),
    ) -> Result<Value, CallError> {
        let call = self
            .service
            .requester_of(descriptor)
            .expect("a requester")
            .call(payload, &RequestOptions::default())
            .expect("a call");

        self.clock.settle().await;
        call.await
    }
}

// debugging 14.7 and 14.7.1
#[tokio::test]
async fn the_service_answers_a_session_alone_with_the_sources_of_its_point() {
    let started = Started::new().await;
    let tool = started.connect(Some("a-token-of-the-test")).await;
    let stranger = started.connect(None).await;
    let pull = &started.procedures.pull;

    started.sources.register(giving(|| None));

    for asked in [
        (pull, json!({})),
        (&started.procedures.exposition, json!({ "source": 1 })),
    ] {
        let refused = stranger.ask(asked).await;

        assert!(
            matches!(&refused, Err(CallError::Failure(failure)) if failure.is_protocol_code(&[ProtocolCode::SESSION_REQUIRED])),
            "{refused:?}"
        );
    }

    assert_eq!(
        tool.ask((pull, json!({}))).await.expect("an answer"),
        json!({
            "dropped": 0,
            "protocol": 1,
            "records": [],
            "sources": [{ "id": 1, "name": "a source", "side": "server" }],
            "watch": 1,
        }),
        "a session's"
    );
}

// debugging 14.8 and 14.7.2
#[tokio::test]
async fn an_exposition_is_the_source_s_text_and_null_for_one_that_has_none_that_throws_or_that_is_not_there()
 {
    let started = Started::new().await;
    let tool = started.connect(Some("a-token-of-the-test")).await;
    let mut texts = Vec::new();

    started
        .sources
        .register(giving(|| Some("its families".to_owned())));
    started.sources.register(giving(|| None));
    started.sources.register(giving(|| panic!("unreadable")));

    for asked in [
        json!({ "source": 1 }),
        json!({ "source": 2 }),
        json!({ "source": 3 }),
        json!({ "source": 4 }),
        Value::Null,
    ] {
        texts.push(
            tool.ask((&started.procedures.exposition, asked))
                .await
                .expect("an answer"),
        );
    }

    assert_eq!(
        texts,
        [
            json!({ "text": "its families" }),
            json!({ "text": null }),
            json!({ "text": null }),
            json!({ "text": null }),
            json!({ "text": null }),
        ],
        "its text, or null"
    );
}

// debugging 14.10
#[tokio::test]
async fn a_fifth_watch_is_answered_too_many_watches_its_failure_1() {
    let started = Started::new().await;
    let mut tools = Vec::new();

    for _ in 0..5 {
        tools.push(started.connect(Some("a-token-of-the-test")).await);
    }

    let mut answers = Vec::new();

    for tool in &tools {
        answers.push(tool.ask((&started.procedures.pull, json!({}))).await);
    }

    let failures = failures_of(0xFFFF, &[TOO_MANY_WATCHES]).expect("a catalogue");
    let fifth = answers.pop().expect("an answer").expect_err("a failure");

    assert!(answers.iter().all(Result::is_ok), "four are taken");
    assert!(failures.is(&fifth, &TOO_MANY_WATCHES), "{fifth:?}");
    assert_eq!(TOO_MANY_WATCHES.code(), 1, "its code");
}
