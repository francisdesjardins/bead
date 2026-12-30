//! What a debugging point has to show: the sources' numbers, and what each source listens to.

use core::future::pending;
use core::time::Duration;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::{
    DebugSide, DebugSource, DebugSourceOptions, DebugSources, DebugSourcesListener,
    RegisteredSource, client_debug_source_of, participant_debug_source_of, server_debug_source_of,
};
use crate::broker::memory::{MemoryBroker, MemoryBrokerAdapterOptions, MemoryBrokerOptions};
use crate::broker::participant::{BrokerParticipant, BrokerParticipantOptions};
use crate::debug::debug_records::{DebugToldListener, debug_record_of};
use crate::envelope::payloads::JsonCodec;
use crate::runtime::duration::NEVER;
use crate::runtime::lock::locked;
use crate::service::manager::{
    RequestDependencies, RequestOptions, RequestResolverDependencies, Response,
};
use crate::testing::pair::{Pair, PairOptions, echo};
use crate::transport::{TransportClientDisconnectOptions, TransportClientReconnectOptions};

fn named(name: &str) -> DebugSource {
    DebugSource::new(
        (DebugSide::Server, &DebugSourceOptions::new(name)),
        Arc::new(|_| Box::new(|| {})),
    )
}

type Told = Arc<Mutex<Vec<String>>>;

struct Following(Told);

impl DebugSourcesListener for Following {
    fn on_registered(&self, registered: &RegisteredSource) {
        locked(&self.0).push(format!("{} {}", registered.id, registered.source.name()));
    }

    fn on_withdrawn(&self, id: u32) {
        locked(&self.0).push(format!("{id} withdrawn"));
    }
}

type Heard = Arc<Mutex<Vec<Value>>>;

// what hears a source, each event as its record
fn hearing() -> (Heard, DebugToldListener) {
    let heard: Heard = Arc::default();
    let listener = {
        let heard = Arc::clone(&heard);

        Arc::new(move |told: crate::debug::debug_records::DebugTold<'_>| {
            locked(&heard).push(debug_record_of(1, told));
        })
    };

    (heard, listener)
}

fn at_1_000() -> SystemTime {
    crate::runtime::clock::instant_of_milliseconds(1_000)
}

// a record's kind, with what tells it from another of its kind
fn what_of(record: &Value) -> String {
    let word = |name: &str| {
        record
            .get(name)
            .map(ToString::to_string)
            .unwrap_or_default()
    };

    format!(
        "{} {}{} {}",
        word("kind"),
        word("direction"),
        word("isOpen"),
        word("at")
    )
}

// debugging 14.2
#[test]
fn a_source_takes_the_next_number_from_1_never_given_again_and_one_withdrawn_is_told_once() {
    let sources = DebugSources::new();
    let told: Told = Arc::default();
    let following: Arc<dyn DebugSourcesListener> = Arc::new(Following(Arc::clone(&told)));
    let first = sources.register(named("first"));

    sources.follow(&following);
    sources.register(named("second"));
    sources.withdraw(first);
    sources.withdraw(first);
    sources.register(named("third"));
    sources.unfollow(&following);
    sources.register(named("fourth"));

    assert_eq!(
        *locked(&told),
        ["1 first", "2 second", "1 withdrawn", "3 third"],
        "each once"
    );
    assert_eq!(
        sources
            .list()
            .iter()
            .map(|registered| registered.id)
            .collect::<Vec<_>>(),
        [2, 3, 4],
        "in the order they were"
    );
}

// debugging 14.1, 14.6
#[tokio::test]
async fn a_source_of_a_server_listens_while_it_is_watched_alone_and_tells_its_connections_opened_and_closed()
 {
    let pair = Pair::connected(at_1_000(), &PairOptions::default())
        .await
        .expect("a pair");
    let source = server_debug_source_of(
        &pair.server,
        &DebugSourceOptions {
            exposition: Some(Arc::new(|| Some("its families".to_owned()))),
            ..DebugSourceOptions::new("gateway")
        },
    );
    let (heard, listener) = hearing();

    pair.server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(JsonCodec, JsonCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(|request, response: Response<JsonCodec>| {
            response.answer(request.payload)
        }))
        .expect("echo registered");
    assert!(!pair.server.services().is_debugging(), "watched by none");

    let stop = source.watch(listener);

    assert!(pair.server.services().is_debugging(), "watched");

    let call = pair
        .client
        .services()
        .get_request(&echo(), RequestDependencies::new(JsonCodec, JsonCodec))
        .expect("echo asked")
        .call(json!("a payload"), &RequestOptions::default())
        .expect("a call");

    pair.settle().await;
    call.await.expect("an answer");

    let reconnecting = pair
        .client
        .reconnect(&TransportClientReconnectOptions::default())
        .expect("a reconnection");

    pair.settle().await;
    reconnecting.await.expect("reconnected");
    pair.settle().await;

    assert_eq!(
        locked(&heard).iter().map(what_of).collect::<Vec<_>>(),
        [
            r#""envelope" "rx" 1000"#,
            r#""call" "rx" "#,
            r#""envelope" "tx" 1000"#,
            r#""call" "tx" "#,
            r#""connection" false 1000"#,
            r#""connection" true 1000"#,
        ],
        "its events, in their order"
    );
    assert_eq!(
        locked(&heard)
            .get(4)
            .and_then(|record| record.get("connectionHandle").cloned()),
        Some(Value::from(&*pair.connection_handle)),
        "the connection that closed, by its handle"
    );

    stop();
    assert!(!pair.server.services().is_debugging(), "stopped");
    drop(
        pair.client
            .disconnect(&TransportClientDisconnectOptions::default())
            .expect("a disconnect"),
    );
    pair.settle().await;
    assert_eq!(locked(&heard).len(), 6, "told no more");
    assert_eq!(
        (source.side(), source.name(), source.exposition()),
        (
            DebugSide::Server,
            "gateway",
            Some("its families".to_owned())
        ),
        "as it was given"
    );
}

// debugging 14.6
#[tokio::test]
async fn a_source_of_a_client_tells_its_connection_closed_as_it_closes_and_as_a_reconnection_replaces_it()
 {
    let pair = Pair::connected(at_1_000(), &PairOptions::default())
        .await
        .expect("a pair");
    let source = client_debug_source_of(&pair.client, &DebugSourceOptions::new("uplink"));
    let (heard, listener) = hearing();
    let stop = source.watch(listener);

    assert!(pair.client.services().is_debugging(), "watched");

    let reconnecting = pair
        .client
        .reconnect(&TransportClientReconnectOptions::default())
        .expect("a reconnection");

    pair.settle().await;
    reconnecting.await.expect("reconnected");

    let closing = pair
        .client
        .disconnect(&TransportClientDisconnectOptions::default())
        .expect("a disconnect");

    pair.settle().await;
    closing.await;
    stop();

    let closed = json!({ "at": 1_000, "connectionHandle": "server", "isOpen": false, "kind": "connection", "source": 1 });

    assert_eq!(*locked(&heard), [closed.clone(), closed], "both times");
    assert!(!pair.client.services().is_debugging(), "stopped");
    assert_eq!(
        (source.side(), source.name(), source.exposition()),
        (DebugSide::Client, "uplink", None),
        "as it was given"
    );
}

// debugging 14.4, 14.6
#[tokio::test]
async fn a_source_of_a_client_tells_how_a_call_that_got_no_answer_ended_its_time_passed_its_cancel_or_its_connection_s_close()
 {
    let pair = Pair::connected(at_1_000(), &PairOptions::default())
        .await
        .expect("a pair");
    let (heard, listener) = hearing();
    let stop =
        client_debug_source_of(&pair.client, &DebugSourceOptions::new("uplink")).watch(listener);
    let signal = CancellationToken::new();

    pair.server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(JsonCodec, JsonCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(|_, _: Response<JsonCodec>| Box::pin(pending())))
        .expect("echo registered");

    let echo = pair
        .client
        .services()
        .get_request(&echo(), RequestDependencies::new(JsonCodec, JsonCodec))
        .expect("echo asked");
    let ask = |options: RequestOptions| echo.call(Value::Null, &options).expect("a call");
    let late = ask(RequestOptions::default().timeout(Duration::from_millis(10)));
    let cancelled = ask(RequestOptions::default().signal(signal.clone()));
    let closed = ask(RequestOptions::default().timeout(NEVER));

    pair.settle().await;
    pair.clock.advance(Duration::from_millis(10)).await;
    signal.cancel();
    pair.settle().await;

    let closing = pair
        .client
        .disconnect(&TransportClientDisconnectOptions::default())
        .expect("a disconnect");

    pair.settle().await;
    closing.await;
    late.await.expect_err("its time passed");
    cancelled.await.expect_err("cancelled");
    closed.await.expect_err("its connection closed");
    stop();

    let heard = locked(&heard);
    let of_kind = |kind: &str| -> Vec<&Value> {
        heard
            .iter()
            .filter(|record| record.get("kind").and_then(Value::as_str) == Some(kind))
            .collect()
    };

    assert_eq!(
        of_kind("call")
            .into_iter()
            .filter(|record| record.get("direction").and_then(Value::as_str) == Some("rx"))
            .map(|record| record.pointer("/error/outcome").and_then(Value::as_str))
            .collect::<Vec<_>>(),
        [Some("timeout"), Some("cancelled"), Some("closed")],
        "each by its outcome"
    );
    assert_eq!(
        of_kind("connection")
            .into_iter()
            .map(|record| record.get("isOpen").and_then(Value::as_bool))
            .collect::<Vec<_>>(),
        [Some(false)],
        "and the close, told once"
    );
    drop(heard);
}

// debugging 14.2
#[tokio::test]
async fn a_source_of_a_participant_tells_its_own_events_and_has_no_exposition() {
    let broker = MemoryBroker::new(&MemoryBrokerOptions::default()).expect("a broker");
    let participant = BrokerParticipant::new(
        Arc::new(
            broker
                .adapter(&MemoryBrokerAdapterOptions::new("field"))
                .expect("an adapter"),
        ),
        &BrokerParticipantOptions::default(),
    )
    .expect("a participant");
    let source = participant_debug_source_of(
        &participant,
        &DebugSourceOptions {
            exposition: Some(Arc::new(|| Some("never asked".to_owned()))),
            ..DebugSourceOptions::new("field")
        },
    );
    let (heard, listener) = hearing();
    let stop = source.watch(listener);

    assert!(participant.is_debugging(), "watched");
    participant.start().await.expect("started");
    stop();

    let first = locked(&heard).first().cloned().expect("an event");

    assert_eq!(first.get("kind"), Some(&json!("participant")), "its kind");
    assert!(!participant.is_debugging(), "stopped");
    assert_eq!(
        (source.side(), source.exposition()),
        (DebugSide::Participant, None),
        "no exposition"
    );
    participant.dispose().await;
}
