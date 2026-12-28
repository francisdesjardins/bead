//! Request options, payload encoding, defaults, deprecation and a command's trace.

use core::time::Duration;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use super::{ClientFixture, Fixture, locked};
use crate::debug::{DebugDirection, DebugType};
use crate::envelope::constants::ProcedureKind;
use crate::envelope::payloads::{JsonCodec, TextCodec};
use crate::envelope::{Envelope, ResultHeader};
use crate::router::types::{RequestCredential, TransportMessage};
use crate::service::identity::{Deprecation, Procedure};
use crate::service::manager::{
    CommandOptions, NotificationDependencies, REQUEST_DEFAULTS, RegistrationOptions,
    RequestDefaults, RequestDependencies, RequestOptions, ServiceManager, ServiceManagerOptions,
    ServiceRouter,
};
use crate::testing::pair::echo;
use crate::testing::scripted::handle_of;

fn result(call_id: u32, payload: Bytes) -> Envelope {
    Envelope::Result {
        header: ResultHeader {
            call_id,
            total: None,
            credential: None,
        },
        payload,
    }
}

// Rust's unwind boundary contains a callback panic separately from a returned error.
#[tokio::test]
async fn a_deprecated_listener_that_throws_is_reported_through_the_router_the_listeners_after_it_told_and_the_call_goes_on()
 {
    let fixture = ClientFixture::new();
    let ServiceRouter::Client(router) = fixture.manager.router() else {
        panic!("the manager holds its client router");
    };

    assert!(
        Arc::ptr_eq(&router.transport(), &fixture.router.transport()),
        "the manager's router is its supplied router"
    );

    let reported = Arc::new(Mutex::new(Vec::new()));
    let reporting = Arc::clone(&reported);

    fixture.router.on_error(Arc::new(move |error| {
        locked(&reporting).push(error.to_string());
    }));
    fixture
        .manager
        .on_deprecated(Arc::new(|_| panic!("a deprecated listener panics")));

    let seen = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&seen);

    fixture.manager.on_deprecated(Arc::new(move |procedure| {
        locked(&hearing).push(procedure.clone());
    }));

    let deprecated = Procedure {
        deprecation: Some(Deprecation::default()),
        ..echo()
    };
    let requester = fixture
        .manager
        .get_request(&deprecated, RequestDependencies::new(TextCodec, TextCodec))
        .unwrap();

    for (id, payload) in [(1, "one"), (3, "two")] {
        let call = requester
            .call(payload.to_owned(), &RequestOptions::default())
            .unwrap();

        fixture.clock.settle().await;
        fixture
            .transport
            .deliver(&result(id, Bytes::copy_from_slice(payload.as_bytes())));
        assert_eq!(
            crate::testing::patience(Duration::from_secs(5), call)
                .await
                .unwrap()
                .unwrap(),
            payload,
            "a listener's panic does not end its call or the next"
        );
    }

    assert_eq!(
        *locked(&seen),
        [deprecated.clone(), deprecated],
        "the listener after the panic hears both calls"
    );
    assert_eq!(
        *locked(&reported),
        [
            "a listener panicked: a deprecated listener panics",
            "a listener panicked: a deprecated listener panics"
        ],
        "each panic reaches the router once"
    );
    fixture.router.dispose().await.expect("disposed");
}

fn command() -> Procedure {
    Procedure {
        procedure_kind: Some(ProcedureKind::Command),
        ..echo()
    }
}

#[tokio::test]
async fn is_named_after_its_procedure_and_carries_it() {
    let fixture = ClientFixture::new();
    for procedure in [
        echo(),
        Procedure {
            procedure_id: 72,
            procedure_kind: Some(ProcedureKind::Request),
            ..echo()
        },
    ] {
        let request = fixture
            .manager
            .get_request(&procedure, RequestDependencies::new(TextCodec, TextCodec))
            .expect("a request declared");
        assert_eq!(request.procedure().procedure_name, "echo");
        assert_eq!(request.procedure(), &procedure);
    }
    assert_eq!(fixture.transport.envelopes(), []);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn declares_its_requester_to_its_router_as_it_is_made_and_hands_each_of_its_calls_the_series_it_gave()
 {
    let registry = crate::debug::metrics::MetricsRegistry::new(
        &crate::debug::metrics::MetricsRegistryOptions::default(),
    )
    .expect("a registry");
    let fixture = Fixture::with(&crate::router::server::RouterServerOptions {
        metrics_registry: Some(registry),
        ..crate::router::server::RouterServerOptions::default()
    });
    let declarations = Arc::new(Mutex::new(Vec::new()));
    let declared_series = Arc::new(Mutex::new(None::<crate::debug::metrics::ProcedureSeries>));
    let declarations_for_probe = Arc::clone(&declarations);
    let series_for_probe = Arc::clone(&declared_series);
    let calls = Arc::new(Mutex::new(Vec::new()));
    let calls_for_probe = Arc::clone(&calls);
    fixture
        .router
        .observe_requester(crate::testing::scripted::RequesterProbe {
            declared: Arc::new(move |procedure, series| {
                locked(&declarations_for_probe).push(procedure.procedure_name.clone());
                *locked(&series_for_probe) = Some(series.expect("a declared series").clone());
            }),
            called: Arc::new(move |request| {
                let same = locked(&declared_series)
                    .as_ref()
                    .expect("declared before the call")
                    .is_same(request.series.as_ref().expect("the handed series"));
                locked(&calls_for_probe).push(same);
            }),
        });
    let request = fixture
        .manager
        .get_command(&command(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("echo declared");
    assert_eq!(*locked(&declarations), ["echo"]);
    assert!(locked(&calls).is_empty(), "the declaration makes no call");
    fixture.transport.open(&handle_of(1), true);
    fixture.clock.settle().await;
    for (id, payload) in [(2, "x"), (4, "y")] {
        let answer = request
            .to(&handle_of(1))
            .call(payload.to_owned(), &CommandOptions::default())
            .expect("a command");
        fixture.clock.settle().await;
        fixture.transport.deliver(
            &result(id, Bytes::copy_from_slice(payload.as_bytes())),
            &handle_of(1),
        );
        fixture.clock.settle().await;
        assert_eq!(answer.await.expect("answered"), payload);
    }
    assert_eq!(*locked(&declarations), ["echo"]);
    assert_eq!(*locked(&calls), [true, true]);
    fixture.router.dispose().await.expect("disposed");
}

async fn command_timeout_policy() {
    use crate::envelope::FailureHeader;
    use crate::envelope::constants::{ProtocolCode, RouterSide};
    use crate::failures::errors::CallError;
    use crate::failures::failure::Failure;

    let closed = Arc::new(Mutex::new(Vec::new()));
    for (default, own, can_close, ending, closes) in [
        (true, None, true, "timeout", true),
        (true, Some(false), true, "timeout", false),
        (false, None, true, "timeout", false),
        (true, None, false, "timeout", false),
        (false, Some(true), true, "timeout", true),
        (true, None, true, "failure", false),
        (true, None, true, "closed", false),
        (true, None, true, "cancelled", false),
        (true, None, true, "result", false),
    ] {
        let fixture = Fixture::new();
        fixture.transport.open(&handle_of(1), true);
        let closing = Arc::clone(&closed);
        let manager = ServiceManager::new(
            ServiceRouter::Server(fixture.router.clone()),
            &ServiceManagerOptions {
                close_connection: can_close.then(|| -> super::super::CloseConnection {
                    Arc::new(move |handle| locked(&closing).push(Arc::clone(handle)))
                }),
                defaults: Some(RequestDefaults {
                    close_on_timeout: Some(default),
                    ..RequestDefaults::default()
                }),
                ..ServiceManagerOptions::default()
            },
        )
        .expect("a manager");
        let signal = CancellationToken::new();
        let call = manager
            .get_command(&command(), RequestDependencies::new(TextCodec, TextCodec))
            .expect("declared")
            .to(&handle_of(1))
            .call(
                "run".to_owned(),
                &CommandOptions {
                    timeout: Some(Duration::from_millis(10)),
                    close_on_timeout: own,
                    signal: Some(signal.clone()),
                    ..CommandOptions::default()
                },
            )
            .expect("called");
        fixture.clock.settle().await;
        let before = locked(&closed).len();
        match ending {
            "timeout" => fixture.clock.advance(Duration::from_millis(10)).await,
            "failure" => fixture.transport.deliver(
                &Envelope::Failure {
                    header: FailureHeader {
                        call_id: 2,
                        credential: None,
                    },
                    failure: Failure::protocol(ProtocolCode::PROCEDURE_FAILED, RouterSide::Client)
                        .record(),
                },
                &handle_of(1),
            ),
            "closed" => fixture.transport.close_connection(&handle_of(1)),
            "cancelled" => signal.cancel(),
            "result" => fixture
                .transport
                .deliver(&result(2, Bytes::from_static(b"run")), &handle_of(1)),
            _ => panic!("a test ending"),
        }
        let outcome = crate::testing::patience(Duration::from_secs(10), call)
            .await
            .expect("settled");
        match ending {
            "timeout" => assert!(
                matches!(outcome, Err(CallError::TimedOut(delay)) if delay == Duration::from_millis(10))
            ),
            "failure" => assert!(
                matches!(outcome, Err(CallError::Failure(failure)) if failure.code() == ProtocolCode::PROCEDURE_FAILED.get())
            ),
            "closed" => assert!(matches!(outcome, Err(CallError::Disconnected(_)))),
            "cancelled" => assert!(matches!(outcome, Err(CallError::Cancelled(_)))),
            "result" => assert_eq!(outcome.expect("answered"), "run"),
            _ => panic!("a test ending"),
        }
        assert_eq!(
            locked(&closed)
                .len()
                .checked_sub(before)
                .expect("close counts never drop"),
            usize::from(closes),
            "{ending}, default {default}, own {own:?}"
        );
        fixture.router.dispose().await.expect("disposed");
    }
    assert_eq!(*locked(&closed), [handle_of(1), handle_of(1)]);
}

#[tokio::test]
async fn fills_what_the_options_leave_out_and_passes_a_destination_as_it_is() {
    let fixture = Fixture::new();
    fixture.transport.open(&handle_of(1), true);
    let defaults = &fixture.manager.inner;
    assert_eq!(REQUEST_DEFAULTS.timeout, Some(Duration::from_secs(5)));
    assert_eq!(REQUEST_DEFAULTS.close_on_timeout, None);
    assert_eq!(Some(defaults.timeout), REQUEST_DEFAULTS.timeout);
    for (default_close, own_close, destination, timeout, expected_close) in [
        (None, None, None, None, false),
        (None, None, Some(4), Some(Duration::from_millis(10)), false),
        (Some(true), None, None, None, true),
        (Some(true), Some(false), None, None, false),
    ] {
        let manager = ServiceManager::new(
            ServiceRouter::Server(fixture.router.clone()),
            &ServiceManagerOptions {
                defaults: Some(RequestDefaults {
                    close_on_timeout: default_close,
                    ..RequestDefaults::default()
                }),
                ..ServiceManagerOptions::default()
            },
        )
        .expect("a manager");
        let seen = Arc::new(Mutex::new(Vec::new()));
        let hearing = Arc::clone(&seen);
        manager.on_debug(Arc::new(move |_, event| {
            if event.direction == DebugDirection::Tx {
                locked(&hearing).push(event.options.clone().expect("options"));
            }
        }));
        let options = CommandOptions {
            destination_id: destination,
            timeout,
            close_on_timeout: own_close,
            ..CommandOptions::default()
        };
        let call = manager
            .get_command(&command(), RequestDependencies::new(TextCodec, TextCodec))
            .expect("declared")
            .to(&handle_of(1))
            .call("hi".to_owned(), &options.clone())
            .expect("called");
        fixture.clock.settle().await;
        let sent = fixture.transport.take();
        let Envelope::Request { header, .. } = &sent[0].1 else {
            panic!("a request")
        };
        assert_eq!(header.destination_id, destination);
        fixture.transport.deliver(
            &result(header.call_id, Bytes::from_static(b"hi")),
            &handle_of(1),
        );
        assert_eq!(
            crate::testing::patience(Duration::from_secs(10), call)
                .await
                .expect("answered")
                .expect("result"),
            "hi"
        );
        let seen = locked(&seen).clone();
        assert_eq!(seen.len(), 1);
        assert_eq!(
            (
                seen[0].connection_handle.clone(),
                seen[0].destination_id,
                seen[0].timeout,
                seen[0].close_on_timeout.unwrap_or(false)
            ),
            (
                Some(handle_of(1)),
                destination,
                timeout.unwrap_or(Duration::from_secs(5)),
                expected_close
            )
        );
        assert_eq!(
            (
                options.destination_id,
                options.timeout,
                options.close_on_timeout
            ),
            (destination, timeout, own_close)
        );
    }
    fixture.router.dispose().await.expect("disposed");
}

// decision 0018: a requester's one way to call is `to`, which takes a connection's handle; the
// router refuses a command that names none, for whoever calls it directly
#[tokio::test]
async fn a_command_names_the_connection_it_goes_to() {
    let fixture = Fixture::new();
    fixture.transport.open(&handle_of(1), true);
    let requester = fixture
        .manager
        .get_command(&command(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared");
    let call = requester
        .to(&handle_of(1))
        .call("a".to_owned(), &CommandOptions::default())
        .expect("called");
    fixture.clock.settle().await;
    let sent = fixture.transport.take();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, handle_of(1));
    let Envelope::Request { header, .. } = &sent[0].1 else {
        panic!("a request")
    };
    fixture.transport.deliver(
        &result(header.call_id, Bytes::from_static(b"a")),
        &handle_of(1),
    );
    assert_eq!(
        crate::testing::patience(Duration::from_secs(10), call)
            .await
            .expect("answered")
            .expect("result"),
        "a"
    );
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn calls_with_its_payload_then_its_options_in_one_call() {
    let fixture = ClientFixture::new();
    let request = fixture
        .manager
        .get_request(&echo(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared");
    let news = fixture
        .manager
        .get_notification(
            &Procedure {
                procedure_id: 5,
                procedure_kind: Some(ProcedureKind::Notifies),
                ..echo()
            },
            NotificationDependencies::new(
                RequestDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("a notification");
    let mut due = Vec::new();

    for (call_id, payload, options) in [
        (1, "a", RequestOptions::default()),
        (
            3,
            "b",
            RequestOptions::default().timeout(Duration::from_millis(100)),
        ),
    ] {
        let call = request.call(payload.to_owned(), &options).expect("called");

        fixture.clock.settle().await;
        due.extend(fixture.clock.dues());
        fixture
            .transport
            .deliver(&result(call_id, Bytes::from(payload)));
        assert_eq!(call.await.expect("answered"), payload);
    }

    // a registration alike, its callback between the two
    let registering = news.register(
        "c".to_owned(),
        Arc::new(|_| Box::pin(async { Ok(()) })),
        &RegistrationOptions::default().timeout(Duration::from_millis(200)),
    );

    fixture.clock.settle().await;
    due.extend(fixture.clock.dues());
    assert_eq!(
        due,
        [
            REQUEST_DEFAULTS.timeout.expect("a default timeout"),
            Duration::from_millis(100),
            Duration::from_millis(200)
        ]
    );
    fixture.router.dispose().await.expect("disposed");
    registering.await.expect_err("its router disposed");
}

#[tokio::test]
async fn sends_the_encoded_payload_with_the_resolved_options_and_decodes_the_answer() {
    let fixture = ClientFixture::new();
    let requester = fixture
        .manager
        .get_request(&echo(), RequestDependencies::new(JsonCodec, JsonCodec))
        .expect("declared");
    let call = requester
        .call(
            serde_json::json!({ "text": "hello" }),
            &RequestOptions {
                timeout: Some(Duration::from_millis(100)),
                ..RequestOptions::default()
            },
        )
        .expect("called");
    fixture.clock.settle().await;
    assert_eq!(fixture.clock.dues(), [Duration::from_millis(100)]);
    assert!(
        matches!(&fixture.transport.envelopes()[0], Envelope::Request { payload, header } if payload.as_ref() == br#"{"text":"hello"}"# && header.call_id == 1)
    );
    fixture
        .transport
        .deliver(&result(1, Bytes::from_static(br#"{"text":"hello"}"#)));
    assert_eq!(
        crate::testing::patience(Duration::from_secs(10), call)
            .await
            .expect("answered")
            .expect("decoded"),
        serde_json::json!({ "text": "hello" })
    );
    fixture.router.dispose().await.expect("disposed");
}

async fn manager_request_defaults() {
    let fixture = ClientFixture::new();
    let manager = ServiceManager::new(
        ServiceRouter::Client(fixture.router.clone()),
        &ServiceManagerOptions {
            defaults: Some(RequestDefaults {
                timeout: Some(Duration::from_millis(50)),
                ..RequestDefaults::default()
            }),
            ..ServiceManagerOptions::default()
        },
    )
    .expect("a manager");
    let requester = manager
        .get_request(&echo(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared");
    let first = requester
        .call("a".to_owned(), &RequestOptions::default())
        .expect("called");
    let signal = CancellationToken::new();
    let second = requester
        .call(
            "b".to_owned(),
            &RequestOptions {
                destination_id: Some(2),
                signal: Some(signal.clone()),
                timeout: Some(Duration::from_millis(9)),
                ..RequestOptions::default()
            },
        )
        .expect("called");
    let third = fixture
        .manager
        .get_request(&echo(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared")
        .call("c".to_owned(), &RequestOptions::default())
        .expect("called");
    fixture.clock.settle().await;
    assert_eq!(
        fixture.clock.dues(),
        [
            Duration::from_millis(50),
            Duration::from_millis(9),
            Duration::from_secs(5)
        ]
    );
    assert_eq!(
        fixture
            .transport
            .envelopes()
            .iter()
            .map(|envelope| {
                let Envelope::Request { header, .. } = envelope else {
                    panic!("a request")
                };
                header.destination_id
            })
            .collect::<Vec<_>>(),
        [None, Some(2), None]
    );
    signal.cancel();
    assert!(matches!(
        crate::testing::patience(Duration::from_secs(10), second)
            .await
            .expect("settled"),
        Err(crate::failures::errors::CallError::Cancelled(_))
    ));
    for (id, call, payload) in [(1, first, "a"), (5, third, "c")] {
        fixture
            .transport
            .deliver(&result(id, Bytes::copy_from_slice(payload.as_bytes())));
        assert_eq!(
            crate::testing::patience(Duration::from_secs(10), call)
                .await
                .expect("answered")
                .expect("result"),
            payload
        );
    }
    crate::testing::surface::Consumer::new().refuses(
        "pub fn check(mut defaults: bead::RequestDefaults) { defaults.destination_id = Some(4); }",
        ("E0609", "no field `destination_id`"),
    );
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_deprecated_procedure_raises_deprecated_at_each_call_and_only_a_deprecated_one() {
    let fixture = ClientFixture::new();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&seen);
    fixture.manager.on_deprecated(Arc::new(move |procedure| {
        locked(&hearing).push(procedure.clone());
    }));
    let old = Procedure {
        deprecation: Some(Deprecation {
            message: Some("use echo2".to_owned()),
        }),
        ..echo()
    };
    let empty = Procedure {
        deprecation: Some(Deprecation::default()),
        ..echo()
    };
    let requester = fixture
        .manager
        .get_request(&old, RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared");
    let calls = [
        requester
            .call("a".to_owned(), &RequestOptions::default())
            .expect("called"),
        requester
            .call("b".to_owned(), &RequestOptions::default())
            .expect("called"),
        fixture
            .manager
            .get_request(&echo(), RequestDependencies::new(TextCodec, TextCodec))
            .expect("declared")
            .call("c".to_owned(), &RequestOptions::default())
            .expect("called"),
        fixture
            .manager
            .get_request(&empty, RequestDependencies::new(TextCodec, TextCodec))
            .expect("declared")
            .call("d".to_owned(), &RequestOptions::default())
            .expect("called"),
    ];
    fixture.clock.settle().await;
    for (id, call) in [1, 3, 5, 7].into_iter().zip(calls) {
        fixture.transport.deliver(&result(id, Bytes::new()));
        crate::testing::patience(Duration::from_secs(10), call)
            .await
            .expect("answered")
            .expect("result");
    }
    assert_eq!(*locked(&seen), [old.clone(), old, empty]);
    fixture.router.dispose().await.expect("disposed");
}

// the echo on its way out, a procedure of its own
fn old() -> Procedure {
    Procedure {
        procedure_id: 70,
        procedure_name: "old".into(),
        deprecation: Some(Deprecation {
            message: Some("use echo".to_owned()),
        }),
        ..echo()
    }
}

// the call id and the procedure id of each request a client's router sent, in order
fn requests_of(fixture: &ClientFixture) -> Vec<(u32, u16)> {
    fixture
        .transport
        .envelopes()
        .iter()
        .filter_map(|envelope| {
            let Envelope::Request { header, .. } = envelope else {
                return None;
            };

            Some((header.call_id, header.procedure_id))
        })
        .collect()
}

// spec 9.0
#[tokio::test]
async fn a_call_a_deprecated_listener_makes_goes_behind_the_deprecated_call_it_was_told_of() {
    let fixture = ClientFixture::new();
    let ask = fixture
        .manager
        .get_request(&echo(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared");
    let made = Arc::new(Mutex::new(Vec::new()));
    let making = Arc::clone(&made);

    fixture.manager.on_deprecated(Arc::new(move |_| {
        locked(&making).push(ask.call("made".to_owned(), &RequestOptions::default()));
    }));

    let _calling = fixture
        .manager
        .get_request(&old(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared")
        .call("old".to_owned(), &RequestOptions::default())
        .expect("called");

    fixture.clock.settle().await;

    assert!(
        matches!(locked(&made).as_slice(), [Ok(_)]),
        "its listener's call, once"
    );
    assert_eq!(
        requests_of(&fixture),
        [(1, old().procedure_id), (3, echo().procedure_id)]
    );
    fixture.router.dispose().await.expect("disposed");
}

// spec 9.0
#[tokio::test]
async fn a_call_a_deprecated_listener_makes_goes_behind_the_deprecated_call_it_was_told_of_one_made_within_a_telling()
 {
    let fixture = ClientFixture::new();
    let ask = fixture
        .manager
        .get_request(&echo(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared");
    let made = Arc::new(Mutex::new(Vec::new()));
    let making = Arc::clone(&made);

    fixture.manager.on_deprecated(Arc::new(move |_| {
        locked(&making).push(ask.call("made".to_owned(), &RequestOptions::default()));
    }));

    let requester = fixture
        .manager
        .get_request(&old(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared");
    let calls = Arc::new(Mutex::new(Vec::new()));
    let calling = Arc::clone(&calls);

    fixture.router.on_error(Arc::new(move |_| {
        locked(&calling).push(requester.call("old".to_owned(), &RequestOptions::default()));
    }));

    // * bytes that are no envelope, which the client's router reports within a telling
    fixture.transport.deliver_message(&TransportMessage {
        data: Bytes::from_static(&[0xff, 0xff, 0xff]),
        ..TransportMessage::default()
    });
    fixture.clock.settle().await;

    assert!(
        matches!(locked(&calls).as_slice(), [Ok(_)]),
        "the deprecated call, once"
    );
    assert!(
        matches!(locked(&made).as_slice(), [Ok(_)]),
        "its listener's call, once"
    );
    assert_eq!(
        requests_of(&fixture),
        [(1, old().procedure_id), (3, echo().procedure_id)]
    );
    fixture.router.dispose().await.expect("disposed");
}

// spec 9.1
#[tokio::test]
async fn a_deprecated_call_whose_listener_disposes_of_its_router_goes() {
    let fixture = ClientFixture::new();
    let router = fixture.router.clone();
    let disposals = Arc::new(Mutex::new(Vec::new()));
    let disposing = Arc::clone(&disposals);

    fixture.manager.on_deprecated(Arc::new(move |_| {
        locked(&disposing).push(router.dispose());
    }));

    let calling = fixture
        .manager
        .get_request(&old(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared")
        .call("old".to_owned(), &RequestOptions::default())
        .expect("called");
    let disposed = locked(&disposals).pop().expect("disposed by its listener");

    crate::testing::patience(Duration::from_secs(10), disposed)
        .await
        .expect("settled")
        .expect("disposed");
    crate::testing::patience(Duration::from_secs(10), calling)
        .await
        .expect("settled")
        .ok();

    assert_eq!(requests_of(&fixture), [(1, old().procedure_id)]);
}

// debugging 4.3
#[tokio::test]
async fn a_deprecated_call_refused_as_it_is_made_is_told_deprecated_once() {
    let fixture = ClientFixture::new();
    let told = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&told);

    fixture.manager.on_deprecated(Arc::new(move |procedure| {
        locked(&hearing).push(procedure.clone());
    }));

    let refused = fixture
        .manager
        .get_request(&old(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared")
        .call(
            "old".to_owned(),
            &RequestOptions::default().credential(RequestCredential::Jwt(String::new())),
        )
        .expect_err("refused as it is made");

    fixture.clock.settle().await;

    assert_eq!(
        refused.message(),
        "a call that presents a JWT gives its token, a string"
    );
    assert_eq!(*locked(&told), [old()]);
    assert_eq!(requests_of(&fixture), []);
    fixture.router.dispose().await.expect("disposed");
}

async fn command_request_trace() {
    let fixture = Fixture::new();
    let heard = fixture.heard();
    fixture.transport.open(&handle_of(1), true);
    let requester = fixture
        .manager
        .get_command(&command(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared");
    assert_eq!(requester.procedure().procedure_name, "echo");
    let call = requester
        .to(&handle_of(1))
        .call("run".to_owned(), &CommandOptions::default())
        .expect("called");
    fixture.clock.settle().await;
    assert_eq!(fixture.transport.take()[0].0, handle_of(1));
    fixture
        .transport
        .deliver(&result(2, Bytes::from_static(b"run")), &handle_of(1));
    assert_eq!(
        crate::testing::patience(Duration::from_secs(10), call)
            .await
            .expect("answered")
            .expect("result"),
        "run"
    );
    assert_eq!(
        locked(&heard)
            .iter()
            .map(|(_, event)| (event.direction, event.call_type))
            .collect::<Vec<_>>(),
        [
            (DebugDirection::Tx, DebugType::Command),
            (DebugDirection::Rx, DebugType::Command)
        ]
    );
    fixture.router.dispose().await.expect("disposed");
}

async fn command_timeout_trace() {
    let fixture = Fixture::new();
    fixture.transport.open(&handle_of(1), true);
    let manager = ServiceManager::new(
        ServiceRouter::Server(fixture.router.clone()),
        &ServiceManagerOptions {
            close_connection: Some(Arc::new(|_| {})),
            defaults: Some(RequestDefaults {
                close_on_timeout: Some(true),
                ..RequestDefaults::default()
            }),
            ..ServiceManagerOptions::default()
        },
    )
    .expect("a manager");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&seen);
    manager.on_debug(Arc::new(move |_, event| {
        if event.direction == DebugDirection::Tx {
            locked(&hearing).push(event.options.as_ref().expect("options").close_on_timeout);
        }
    }));
    let requester = manager
        .get_command(&command(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared");
    for (call_id, close) in [(2, None), (4, Some(false))] {
        let call = requester
            .to(&handle_of(1))
            .call(
                "run".to_owned(),
                &CommandOptions {
                    close_on_timeout: close,
                    ..CommandOptions::default()
                },
            )
            .expect("called");
        fixture.clock.settle().await;
        fixture
            .transport
            .deliver(&result(call_id, Bytes::from_static(b"run")), &handle_of(1));
        crate::testing::patience(Duration::from_secs(10), call)
            .await
            .expect("answered")
            .expect("result");
    }
    assert_eq!(*locked(&seen), [Some(true), Some(false)]);
    fixture.router.dispose().await.expect("disposed");
}

// decision 0047: a command's options are a request's and its own, its connection and its close; the
// four of a request's are written out on both records, so this build is what holds them equal

fn command_options(opaque: bool) {
    let signal = CancellationToken::new();
    let request = RequestOptions {
        timeout: Some(Duration::from_millis(7)),
        destination_id: Some(4),
        credential: Some(if opaque {
            RequestCredential::Opaque
        } else {
            RequestCredential::Jwt("a.b.c".to_owned())
        }),
        signal: Some(signal.clone()),
    };
    // * destructured without `..`: a field a request's options gain and a command's do not fails
    // this build
    let RequestOptions {
        timeout,
        destination_id,
        credential,
        signal: cancelling,
    } = request;
    let command = CommandOptions {
        timeout,
        destination_id,
        credential,
        signal: cancelling,
        ..CommandOptions::default()
    };
    assert_eq!(
        (
            command.close_on_timeout,
            command.timeout,
            command.destination_id
        ),
        (None, Some(Duration::from_millis(7)), Some(4))
    );
    assert_eq!(
        command.credential,
        Some(if opaque {
            RequestCredential::Opaque
        } else {
            RequestCredential::Jwt("a.b.c".to_owned())
        })
    );
    signal.cancel();
    assert!(command.signal.expect("its signal").is_cancelled());
}

// spec 16.11: a client's router makes requests and hears notifications, a server's makes commands;
// the other maker is refused as it is made, by the side before spec 16.10's reasons, and declares
// nothing

#[expect(
    clippy::too_many_lines,
    reason = "each maker on each router, by kind, as both other sides tell them"
)]
// The source fake router counts no metrics; the observer still checks every declaration.
async fn requester_sides(source_case: bool) {
    use crate::debug::metrics::{MetricsRegistry, MetricsRegistryOptions};
    use crate::failures::errors::{ProgrammerError, Refusal};
    use crate::service::identity::IdentityRefusal;

    const COMMANDS: &str = "a server's router makes commands: get_command";
    const REQUESTS: &str = "a client's router makes requests: get_request";
    const NOTIFIES: &str = "only a client hears notifications; a server notifies them";

    let of_kind = |procedure_kind| Procedure {
        procedure_kind,
        ..echo()
    };
    let told = |refused: ProgrammerError| (refused.reason(), refused.message().to_owned());
    let by_side = |message: &str| (None, message.to_owned());
    let against = |refused: &(Option<Refusal>, String)| {
        refused.0 == Some(Refusal::Identity(IdentityRefusal::AgainstItsKind))
    };
    let notifying =
        || NotificationDependencies::new(RequestDependencies::new(TextCodec, TextCodec), TextCodec);
    let kinds = [
        None,
        Some(ProcedureKind::Request),
        Some(ProcedureKind::Notifies),
        Some(ProcedureKind::Command),
    ];

    // on a server's router
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry");
    let fixture = Fixture::with(&crate::router::server::RouterServerOptions {
        metrics_registry: (!source_case).then(|| registry.clone()),
        ..crate::router::server::RouterServerOptions::default()
    });
    // * what the registry holds before any maker: a declaration adds its procedure's series
    let made = Arc::new(Mutex::new(Vec::new()));
    let making = Arc::clone(&made);
    fixture
        .router
        .observe_requester(crate::testing::scripted::RequesterProbe {
            declared: Arc::new(move |procedure, _| locked(&making).push(procedure.clone())),
            called: Arc::new(|_| {}),
        });
    let declared = registry.exposition().text;
    let request = |procedure: &Procedure| {
        fixture
            .manager
            .get_request(procedure, RequestDependencies::new(TextCodec, TextCodec))
            .map(drop)
            .map_err(told)
    };
    let notification = |procedure: &Procedure| {
        fixture
            .manager
            .get_notification(procedure, notifying())
            .map(drop)
            .map_err(told)
    };
    let command = |procedure: &Procedure| {
        fixture
            .manager
            .get_command(procedure, RequestDependencies::new(TextCodec, TextCodec))
            .map(drop)
            .map_err(told)
    };
    // * the side first, whatever the procedure: of every kind, and out of its range
    let unranged = Procedure {
        service_id: 0,
        procedure_kind: None,
        ..echo()
    };
    for procedure in kinds
        .iter()
        .map(|&kind| of_kind(kind))
        .chain([unranged.clone()])
    {
        assert_eq!(request(&procedure), Err(by_side(COMMANDS)), "{procedure:?}");
        assert_eq!(
            notification(&procedure),
            Err(by_side(NOTIFIES)),
            "{procedure:?}"
        );
    }
    // then spec 16.10's reasons, for the way of the maker of its side
    for kind in [ProcedureKind::Request, ProcedureKind::Notifies] {
        assert!(
            against(&command(&of_kind(Some(kind))).expect_err("refused")),
            "{kind:?}"
        );
    }
    assert_eq!(
        command(&unranged).expect_err("out of its range").0,
        Some(Refusal::Identity(IdentityRefusal::OutOfItsRange))
    );
    assert_eq!(registry.exposition().text, declared, "nothing declared");
    assert!(
        locked(&made).is_empty(),
        "no refused maker declares a requester"
    );
    command(&of_kind(None)).expect("a command, on a server's router");
    if !source_case {
        assert_ne!(registry.exposition().text, declared, "the command declared");
    }
    assert_eq!(*locked(&made), [of_kind(None)]);
    fixture.router.dispose().await.expect("disposed");

    // on a client's router
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry");
    let fixture = ClientFixture::with(&crate::router::client::RouterClientOptions {
        metrics_registry: (!source_case).then(|| registry.clone()),
        ..crate::router::client::RouterClientOptions::default()
    });
    let made = Arc::new(Mutex::new(Vec::new()));
    let making = Arc::clone(&made);
    fixture
        .router
        .observe_requester(crate::testing::scripted::RequesterProbe {
            declared: Arc::new(move |procedure, _| locked(&making).push(procedure.clone())),
            called: Arc::new(|_| {}),
        });
    let declared = registry.exposition().text;
    let command = |procedure: &Procedure| {
        fixture
            .manager
            .get_command(procedure, RequestDependencies::new(TextCodec, TextCodec))
            .map(drop)
            .map_err(told)
    };
    let request = |procedure: &Procedure| {
        fixture
            .manager
            .get_request(procedure, RequestDependencies::new(TextCodec, TextCodec))
            .map(drop)
            .map_err(told)
    };
    let notification = |procedure: &Procedure| {
        fixture
            .manager
            .get_notification(procedure, notifying())
            .map(drop)
            .map_err(told)
    };
    for procedure in kinds
        .iter()
        .map(|&kind| of_kind(kind))
        .chain([unranged.clone()])
    {
        assert_eq!(command(&procedure), Err(by_side(REQUESTS)), "{procedure:?}");
    }
    for refused in [
        request(&of_kind(Some(ProcedureKind::Command))),
        notification(&of_kind(Some(ProcedureKind::Command))),
    ] {
        assert!(against(&refused.expect_err("a command")));
    }
    for refused in [request(&unranged), notification(&unranged)] {
        assert_eq!(
            refused.expect_err("out of its range").0,
            Some(Refusal::Identity(IdentityRefusal::OutOfItsRange))
        );
    }
    assert_eq!(registry.exposition().text, declared, "nothing declared");
    assert!(
        locked(&made).is_empty(),
        "no refused maker declares a requester"
    );
    fixture
        .manager
        .get_request(
            &of_kind(None),
            RequestDependencies::new(TextCodec, TextCodec),
        )
        .expect("a request, on a client's router");
    fixture
        .manager
        .get_notification(
            &Procedure {
                procedure_id: 2,
                procedure_name: if source_case { "echo" } else { "news" }.to_owned(),
                procedure_kind: Some(ProcedureKind::Notifies),
                ..echo()
            },
            notifying(),
        )
        .expect("a notification, on a client's router");
    if !source_case {
        assert_ne!(registry.exposition().text, declared, "the request declared");
    }
    assert_eq!(
        *locked(&made),
        [
            of_kind(None),
            Procedure {
                procedure_id: 2,
                procedure_name: if source_case { "echo" } else { "news" }.to_owned(),
                procedure_kind: Some(ProcedureKind::Notifies),
                ..echo()
            }
        ]
    );
    fixture.router.dispose().await.expect("disposed");
}

// a request names no connection, so it has none to close, whatever its manager's defaults say
#[tokio::test]
async fn a_client_request_resolves_no_close_on_timeout() {
    let fixture = ClientFixture::new();
    let manager = ServiceManager::new(
        ServiceRouter::Client(fixture.router.clone()),
        &ServiceManagerOptions {
            close_connection: Some(Arc::new(|_| {})),
            defaults: Some(RequestDefaults {
                close_on_timeout: Some(true),
                ..RequestDefaults::default()
            }),
            ..ServiceManagerOptions::default()
        },
    )
    .expect("a manager");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&seen);
    manager.on_debug(Arc::new(move |_, event| {
        if event.direction == DebugDirection::Tx {
            locked(&hearing).push(event.options.clone().expect("options"));
        }
    }));
    let call = manager
        .get_request(&echo(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared")
        .call("run".to_owned(), &RequestOptions::default())
        .expect("called");
    fixture.clock.settle().await;
    fixture
        .transport
        .deliver(&result(1, Bytes::from_static(b"run")));
    assert_eq!(
        crate::testing::patience(Duration::from_secs(10), call)
            .await
            .expect("answered")
            .expect("result"),
        "run"
    );
    let seen = locked(&seen).clone();
    assert_eq!(seen.len(), 1);
    assert_eq!(
        (seen[0].close_on_timeout, seen[0].connection_handle.clone()),
        (None, None)
    );
    fixture.router.dispose().await.expect("disposed");
}

// what the other sides' types hold, this side's types hold too: a request's options and a
// registration's name no connection, so none to close; a registration presents no credential
#[test]
fn a_clients_calls_and_a_notifications_take_no_close_on_timeout_they_name_no_connection() {
    let consumer = crate::testing::surface::Consumer::new();
    consumer.accepts("pub fn check() { let mut options = bead::RequestOptions::default(); options.credential = None; options.timeout = None; let _ = options; }");
    consumer.accepts("pub fn check() { let mut options = bead::RegistrationOptions::default(); options.credential = Some(bead::RequestCredential::None); let _ = options; }");
    for (options, field) in [
        ("RequestOptions", "close_on_timeout = Some(true)"),
        ("RegistrationOptions", "close_on_timeout = Some(true)"),
        (
            "RequestOptions",
            "connection_handle = std::sync::Arc::from(\"server\")",
        ),
    ] {
        consumer.refuses(
            &format!("pub fn check() {{ let mut options = bead::{options}::default(); options.{field}; let _ = options; }}"),
            ("E0609", "no field"),
        );
    }
}

// a requester has no other call than `to`'s, and no option of a command names a connection
#[test]
fn a_command_names_the_connection_it_goes_to_as_the_types_require() {
    let consumer = crate::testing::surface::Consumer::new();
    let given = "command: &bead::CommandRequester<bead::TextCodec, bead::TextCodec>, handle: &bead::ConnectionHandle";
    consumer.accepts(&format!("pub fn check({given}) {{ drop(command.to(handle).call(String::new(), &bead::CommandOptions::default().timeout(core::time::Duration::from_millis(10)))); }}"));
    consumer.refuses(
        &format!("pub fn check({given}) {{ drop(command.call(String::new(), &bead::CommandOptions::default())); }}"),
        ("E0599", "the method `call`"),
    );
    consumer.refuses(
        &format!("pub fn check({given}) {{ let _ = command.to(); }}"),
        ("E0061", "takes 1 argument"),
    );
    consumer.refuses(
        "pub fn check(handle: bead::ConnectionHandle) { let mut options = bead::CommandOptions::default(); options.connection_handle = handle; }",
        ("E0609", "no field"),
    );
}

#[tokio::test]
async fn takes_the_managers_defaults_where_the_call_says_nothing_and_its_signal_as_given() {
    manager_request_defaults().await;
}

#[tokio::test]
async fn takes_the_manager_defaults_where_the_call_says_nothing_and_its_token_as_given() {
    manager_request_defaults().await;
}

#[tokio::test]
async fn one_unanswered_in_time_closes_its_connection_as_the_call_or_else_the_manager_says_nothing_else_does()
 {
    command_timeout_policy().await;
}

#[tokio::test]
async fn a_command_unanswered_in_time_closes_its_connection_as_the_call_or_else_the_manager_says_nothing_else_does()
 {
    command_timeout_policy().await;
}

#[tokio::test]
async fn get_command_asks_one_connection_as_a_servers_request_does_and_tells_debug_it_is_a_command()
{
    command_request_trace().await;
}

#[tokio::test]
async fn get_command_asks_one_connection_as_a_server_request_does_and_tells_debug_it_is_a_command()
{
    command_request_trace().await;
}

#[tokio::test]
async fn tells_debug_the_close_on_timeout_that_applies_the_calls_or_else_the_managers() {
    command_timeout_trace().await;
}

#[tokio::test]
async fn tells_debug_the_close_on_timeout_that_applies_the_call_or_else_the_manager_one() {
    command_timeout_trace().await;
}

#[test]
fn a_command_options_carry_every_option_of_a_request() {
    command_options(false);
}

#[test]
fn a_commands_options_carry_every_option_of_a_requests() {
    command_options(true);
}

#[tokio::test]
async fn makes_requests_and_notifications_on_a_client_router_alone_and_commands_on_a_server_router_alone()
 {
    requester_sides(false).await;
}

#[tokio::test]
async fn makes_requests_and_notifications_on_a_clients_router_alone_and_commands_on_a_servers_alone_refusing_the_other_as_it_is_made()
 {
    requester_sides(true).await;
}

#[tokio::test]
async fn an_answer_that_does_not_decode_fails_its_call_and_tells_debug_its_failure() {
    use crate::envelope::FailureRecord;
    use crate::envelope::constants::ProtocolCode;
    use crate::failures::errors::CallError;

    let fixture = ClientFixture::new();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&seen);

    fixture.manager.on_debug(Arc::new(move |error, event| {
        locked(&hearing).push((error.cloned(), event.clone()));
    }));

    let call = fixture
        .manager
        .get_request(&echo(), RequestDependencies::new(TextCodec, JsonCodec))
        .expect("declared")
        .call("x".to_owned(), &RequestOptions::default())
        .expect("called");

    fixture.clock.settle().await;
    fixture
        .transport
        .deliver(&result(1, Bytes::from_static(b"{")));

    let Err(CallError::Failure(failure)) = call.await else {
        panic!("its failure");
    };

    assert_eq!(failure.code(), ProtocolCode::PAYLOAD_UNDECODABLE.get());

    let seen = locked(&seen).clone();
    let [(None, sent), (Some(error), answered)] = seen.as_slice() else {
        panic!("its call, then its answer with an error: {seen:?}");
    };

    assert_eq!(
        (sent.direction, sent.call_id, sent.duration),
        (DebugDirection::Tx, Some(1), None)
    );
    assert_eq!(
        (answered.direction, answered.call_id, answered.duration),
        (DebugDirection::Rx, Some(1), Some(0))
    );
    assert!(
        matches!(error.downcast_ref::<CallError>(), Some(CallError::Failure(told)) if told.record() == failure.record()),
        "{error:?}"
    );
    assert_eq!(
        answered
            .rx
            .as_ref()
            .and_then(|value| value.as_any().downcast_ref::<FailureRecord>()),
        Some(&failure.record()),
        "its record as what came"
    );
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_command_unanswered_in_time_closes_its_connection_then_tells_debug_why_it_failed() {
    use crate::failures::errors::CallError;

    let fixture = Fixture::new();
    let told = Arc::new(Mutex::new(Vec::new()));
    let (closing, hearing) = (Arc::clone(&told), Arc::clone(&told));

    fixture.transport.open(&handle_of(1), true);

    let manager = ServiceManager::new(
        ServiceRouter::Server(fixture.router.clone()),
        &ServiceManagerOptions {
            close_connection: Some(Arc::new(move |handle| {
                locked(&closing).push(format!("closes {handle}"));
            })),
            ..ServiceManagerOptions::default()
        },
    )
    .expect("a manager");

    manager.on_debug(Arc::new(move |error, event| {
        locked(&hearing).push(format!(
            "{:?} {} {:?}",
            event.direction,
            error.map_or_else(|| "sent".to_owned(), ToString::to_string),
            event.rx
        ));
    }));

    let call = manager
        .get_command(&command(), RequestDependencies::new(TextCodec, TextCodec))
        .expect("declared")
        .to(&handle_of(1))
        .call(
            "run".to_owned(),
            &CommandOptions::default()
                .close_on_timeout(true)
                .timeout(Duration::from_millis(10)),
        )
        .expect("called");

    fixture.clock.settle().await;
    fixture.clock.advance(Duration::from_millis(10)).await;
    assert!(matches!(call.await, Err(CallError::TimedOut(_))));
    assert_eq!(
        *locked(&told),
        [
            "Tx sent None".to_owned(),
            format!("closes {}", handle_of(1)),
            "Rx no answer came in 10 milliseconds None".to_owned(),
        ]
    );
    fixture.router.dispose().await.expect("disposed");
}
