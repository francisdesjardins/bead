//! The server's construction gate: JWT header room, valid keys, audiences and issuers.

use std::sync::Arc;

use crate::credentials::jwt_verifier::{JwtAlgorithm, JwtKey};
use crate::credentials::{Credentials, JwtKeySet};
use crate::router::relay::RelayOptions;
use crate::router::server::{RouterServer, RouterServerOptions};
use crate::router::types::RouterLimitsOptions;
use crate::testing::SteppingClock;
use crate::testing::scripted::ScriptedServer;

#[expect(
    clippy::disallowed_methods,
    reason = "the test repeats its own string a bounded number of times"
)]
fn key(length: usize) -> JwtKey {
    JwtKey {
        algorithm: JwtAlgorithm::Hs256,
        issuer: "https://issuer.example".to_owned(),
        jwk: serde_json::from_value(serde_json::json!({"k":"A".repeat(length),"kty":"oct"}))
            .expect("a key object"),
    }
}

fn key_set(issuers: Vec<String>) -> JwtKeySet {
    JwtKeySet {
        ask: Arc::new(|_, _| Box::pin(async { Ok(Vec::new()) })),
        issuers,
        maximum_waiting_calls: None,
    }
}

fn jwt_sources() -> [Credentials; 2] {
    [
        Credentials {
            keys: vec![key(43)],
            ..Credentials::default()
        },
        Credentials {
            key_set: Some(key_set(vec!["https://keys.example".to_owned()])),
            ..Credentials::default()
        },
    ]
}

#[tokio::test]
async fn refuses_as_it_is_built_limits_that_hold_no_header_of_1020_bytes_once_it_takes_a_jwt() {
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let transport = ScriptedServer::new(clock);
    let limits = RouterLimitsOptions {
        chunk_bytes: Some(1_000),
        maximum_envelope_bytes: Some(1_000),
        window_bytes: Some(2_000),
        ..RouterLimitsOptions::default()
    };
    for mut credentials in jwt_sources() {
        credentials.audiences = vec!["https://bead.example".to_owned()];
        let error = RouterServer::new(
            Arc::<ScriptedServer>::clone(&transport),
            &RouterServerOptions {
                credentials: Some(credentials),
                limits: Some(limits.clone()),
                ..RouterServerOptions::default()
            },
        )
        .expect_err("a JWT header needs its room");
        assert!(error.message().contains("limits do not hold together"));
    }
    RouterServer::new(
        Arc::<ScriptedServer>::clone(&transport),
        &RouterServerOptions {
            credentials: Some(Credentials {
                audiences: vec!["https://bead.example".to_owned()],
                keys: vec![key(42)],
                ..Credentials::default()
            }),
            ..RouterServerOptions::default()
        },
    )
    .expect_err("a short HS256 key is a programmer error");
    let router = RouterServer::new(
        transport,
        &RouterServerOptions {
            credentials: Some(Credentials {
                verify: Some(Arc::new(|_, _| Box::pin(async { Ok(None) }))),
                ..Credentials::default()
            }),
            limits: Some(limits),
            ..RouterServerOptions::default()
        },
    )
    .expect("an ELSEWHERE verifier needs no JWT header room");
    assert_eq!(router.limits().chunk_bytes, 1_000);
    router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn refuses_as_it_is_built_keys_or_a_key_set_without_an_audience_whatever_its_relay_does_and_a_key_set_given_no_issuer()
 {
    let clock = SteppingClock::new(crate::testing::instants::new_year());
    let transport = ScriptedServer::new(clock);
    for credentials in jwt_sources() {
        for verifies in [None, Some(false), Some(true)] {
            RouterServer::new(
                Arc::<ScriptedServer>::clone(&transport),
                &RouterServerOptions {
                    credentials: Some(credentials.clone()),
                    relay: verifies.map(|verifies| RelayOptions {
                        verifies: Some(verifies),
                        ..RelayOptions::default()
                    }),
                    ..RouterServerOptions::default()
                },
            )
            .expect_err("a server verifies its own audience whatever its relay does");
        }
    }
    RouterServer::new(
        Arc::<ScriptedServer>::clone(&transport),
        &RouterServerOptions {
            credentials: Some(Credentials {
                audiences: vec!["https://bead.example".to_owned()],
                key_set: Some(key_set(Vec::new())),
                ..Credentials::default()
            }),
            ..RouterServerOptions::default()
        },
    )
    .expect_err("a key set names at least one issuer");
    RouterServer::new(
        transport,
        &RouterServerOptions {
            credentials: Some(Credentials {
                verify: Some(Arc::new(|_, _| Box::pin(async { Ok(None) }))),
                ..Credentials::default()
            }),
            ..RouterServerOptions::default()
        },
    )
    .expect("an ELSEWHERE verifier needs no audience")
    .dispose()
    .await
    .expect("disposed");
}

#[tokio::test]
async fn requests_run_in_none_without_a_session_of_and_one_presenting_a_credential_is_refused_session_required_or_credential_unsupported()
 {
    let served = super::server::Served::new(&RouterServerOptions {
        session_token_of: Some(Arc::new(|_| Ok(Some(super::token())))),
        ..RouterServerOptions::default()
    });
    served
        .services
        .get_request_resolver(
            &crate::testing::pair::echo(),
            crate::service::manager::RequestResolverDependencies::new(
                crate::envelope::payloads::TextCodec,
                crate::envelope::payloads::TextCodec,
            ),
        )
        .expect("echo resolved")
        .on(
            Arc::new(
                |request,
                 response: crate::service::manager::Response<
                    crate::envelope::payloads::TextCodec,
                >| {
                    response.answer(
                        if request.session.is_none() {
                            "none"
                        } else {
                            "a session"
                        }
                        .to_owned(),
                    )
                },
            ),
        )
        .expect("echo registered");
    for (call_id, credential) in [
        (1, None),
        (3, Some(crate::envelope::Credential::Opaque(super::token()))),
        (
            5,
            Some(crate::envelope::Credential::Jwt(bytes::Bytes::from_static(
                b"a.b.c",
            ))),
        ),
    ] {
        served.transport.deliver(
            &crate::envelope::Envelope::Request {
                header: crate::envelope::RequestHeader {
                    credential,
                    ..super::request_header_of(call_id)
                },
                payload: bytes::Bytes::new(),
            },
            &super::server::first(),
        );
        served.settle().await;
    }
    assert_eq!(
        served.sent_since(),
        [
            "first result 1 none",
            "first failure 3 SESSION_REQUIRED",
            "first failure 5 CREDENTIAL_UNSUPPORTED"
        ]
    );
    assert_eq!(served.reported(), Vec::<String>::new());
}

// spec 13.13.3
#[tokio::test]
async fn ends_an_authentications_subscriptions_at_a_sooner_end_whose_timer_its_clock_refuses() {
    use super::server::{Served, first, header_of, subscribing_of};
    use crate::credentials::AccessTokenVerifier;
    use crate::envelope::Envelope;
    use crate::envelope::authenticate::{authenticate_procedure, authentication_of};
    use crate::runtime::clock::{SharedClock, milliseconds_since_epoch};
    use crate::service::manager::NotifyOptions;
    use crate::testing::client_life::ToldClock;

    let at = crate::testing::instants::new_year();
    let exp = milliseconds_since_epoch(at) / 1000;
    let clock = SteppingClock::new(at);
    let refusing = ToldClock::over(Arc::<SteppingClock>::clone(&clock));
    let shared: SharedClock = Arc::<ToldClock>::clone(&refusing);
    let server = Served::on(
        (shared, clock),
        &RouterServerOptions {
            credentials: Some(Credentials {
                audiences: vec!["api".to_owned()],
                verify_access_token: Some(AccessTokenVerifier::new(move |request, _| async move {
                    let token = request.token;
                    let lifetime = if token == "initial" { 600 } else { 60 };

                    Ok(Some(serde_json::json!({
                        "aud": "api",
                        "exp": exp.saturating_add(lifetime),
                        "iss": "https://issuer.example",
                        "sub": "ada",
                    })))
                })),
                ..Credentials::default()
            }),
            ..RouterServerOptions::default()
        },
    );
    let notify = server.news();
    let connection = first();
    server.transport.open(&connection, true);
    let authenticate = |(call_id, token)| {
        server.transport.deliver(
            &Envelope::Request {
                header: header_of((call_id, &authenticate_procedure())),
                payload: authentication_of(token),
            },
            &connection,
        );
    };

    authenticate((1, "initial"));
    server.settle().await;
    assert_eq!(
        server.router.gauges().await.unwrap().counts["authenticatedSessions"],
        1
    );
    server.sent_since();
    server.transport.deliver(&subscribing_of(3), &connection);
    server.settle().await;
    assert_eq!(server.sent_since(), ["first result 3 ok"]);

    refusing.refuses();
    authenticate((5, "shorter"));
    server.settle().await;
    assert!(
        server
            .sent_since()
            .iter()
            .any(|answer| answer == "first failure 3 SESSION_REQUIRED")
    );
    assert_eq!(
        server.router.gauges().await.unwrap().counts["authenticatedSessions"],
        0
    );

    notify
        .notify("later".to_owned(), &NotifyOptions::default())
        .await;
    server.settle().await;
    assert_eq!(server.sent_since(), Vec::<String>::new());
}

#[tokio::test]
async fn counts_the_sessions_its_connections_authenticated_apart_from_those_a_calls_own_credential_opened()
 {
    use super::server::{Served, first, header_of, second, subscribing_of};
    use crate::credentials::{AccessTokenVerifier, ElsewhereSession};
    use crate::envelope::Envelope;
    use crate::envelope::authenticate::{authenticate_procedure, authentication_of};
    use crate::router::types::SessionIdentifier;
    use crate::service::manager::NotifyOptions;

    let now = crate::runtime::clock::milliseconds_since_epoch(super::january_first());
    let serve = Served::new(&RouterServerOptions {
        credentials: Some(Credentials {
            audiences: vec!["api".to_owned()],
            verify: Some(Arc::new(move |request, _| {
                let carried = request.carried;
                Box::pin(async move {
                    Ok(Some(ElsewhereSession {
                        data: Some(serde_json::json!({"sub": carried})),
                        end: Some(
                            f64::from(i32::try_from(now / 1000).unwrap())
                                .mul_add(1_000.0, 300_000.0),
                        ),
                        id: carried,
                    }))
                })
            })),
            verify_access_token: Some(AccessTokenVerifier::new(move |request, _| async move {
                let token = request.token;
                let mut claims = serde_json::json!({
                    "aud": "api",
                    "exp": (now / 1000).saturating_add(600),
                    "iss": "https://issuer.example",
                    "sub": "ada",
                });
                if token == "sid" {
                    claims["sid"] = serde_json::json!("one");
                }

                Ok(Some(claims))
            })),
            ..Credentials::default()
        }),
        ..RouterServerOptions::default()
    });
    let notify = serve.news();
    for (connection, token) in [(&first(), "sid"), (&second(), "sub")] {
        serve.transport.open(connection, true);
        serve.transport.deliver(
            &Envelope::Request {
                header: header_of((1, &authenticate_procedure())),
                payload: authentication_of(token),
            },
            connection,
        );
    }
    serve.settle().await;
    assert_eq!(
        serve.router.gauges().await.unwrap().counts["authenticatedSessions"],
        2
    );
    serve.sent_since();
    serve.transport.deliver(&subscribing_of(3), &first());
    deliver_elsewhere(&serve, (subscribing_of(5), "ada"));
    serve.settle().await;
    assert_eq!(
        serve.sent_since(),
        ["first result 3 ok", "first result 5 ok"]
    );
    assert_eq!(authentication_session_counts(&serve).await, [2, 1, 1]);

    serve
        .router
        .end_session(SessionIdentifier::Sub {
            issuer: "https://issuer.example".to_owned(),
            sub: "ada".to_owned(),
        })
        .await;
    serve.settle().await;
    assert_eq!(authentication_session_counts(&serve).await, [0, 1, 1]);
    assert_eq!(serve.sent_since(), ["first failure 3 SESSION_REQUIRED"]);
    notify
        .notify("still subscribed".to_owned(), &NotifyOptions::default())
        .await;
    serve.settle().await;
    assert_eq!(
        serve.sent_since(),
        ["first notification 5 still subscribed"]
    );

    serve
        .router
        .end_session(SessionIdentifier::Id {
            id: "ada".to_owned(),
        })
        .await;
    serve.settle().await;
    assert_eq!(serve.sent_since(), ["first failure 5 SESSION_REQUIRED"]);
    assert_eq!(authentication_session_counts(&serve).await, [0, 0, 0]);
}

fn deliver_elsewhere(
    serve: &super::server::Served,
    (request, carried): (crate::envelope::Envelope, &str),
) {
    use crate::envelope::{Credential, Envelope};
    use crate::router::types::TransportMessage;
    use crate::testing::scripted::bytes_of;

    let Envelope::Request {
        mut header,
        payload,
    } = request
    else {
        panic!("an ELSEWHERE request");
    };
    header.credential = Some(Credential::Elsewhere);
    serve.transport.deliver_message(
        &TransportMessage {
            data: bytes_of(&Envelope::Request { header, payload }),
            credential: Some(carried.to_owned()),
            ..TransportMessage::default()
        },
        &super::server::first(),
    );
}

async fn authentication_session_counts(serve: &super::server::Served) -> [u64; 3] {
    let gauges = serve.router.gauges().await.unwrap();
    let counts = gauges.counts;

    [
        counts["authenticatedSessions"],
        counts["credentialSessions"],
        counts["timedCredentialSessions"],
    ]
}

#[tokio::test]
async fn keeps_an_applications_own_session_to_the_later_end_whatever_identifier_it_gives() {
    use core::time::Duration;

    use super::server::{Served, first, header_of, news};
    use crate::envelope::payloads::TextCodec;
    use crate::envelope::{Envelope, RequestHeader};
    use crate::router::types::{CallSession, SessionIdentifier};
    use crate::service::manager::{RequestResolverDependencies, Response};

    let now = crate::runtime::clock::milliseconds_since_epoch(super::january_first());
    for identifier in [
        SessionIdentifier::Id {
            id: "ada".to_owned(),
        },
        SessionIdentifier::Sub {
            issuer: "https://issuer.example".to_owned(),
            sub: "ada".to_owned(),
        },
    ] {
        let served = Served::new(&RouterServerOptions {
            session_of: Some(Arc::new(move |request, _| {
                Ok(Some(CallSession {
                    data: None,
                    end: Some(now.saturating_add(if request.header.call_id == 3 {
                        10_000
                    } else {
                        5_000
                    })),
                    identifier: Some(identifier.clone()),
                }))
            })),
            ..RouterServerOptions::default()
        });
        let connection = first();
        served.transport.open(&connection, true);
        let other = crate::service::identity::Procedure {
            procedure_id: 7,
            procedure_name: "other".to_owned(),
            ..news()
        };
        for (call_id, procedure) in [(1, news()), (3, other)] {
            served
                .services
                .get_notification_resolver(
                    &procedure,
                    crate::NotificationResolverDependencies::new(
                        RequestResolverDependencies::new(TextCodec, TextCodec),
                        TextCodec,
                    ),
                )
                .unwrap()
                .on(Arc::new(|_, response: Response<TextCodec>| {
                    response.answer("registered".to_owned())
                }))
                .unwrap();
            served.transport.deliver(
                &Envelope::Request {
                    header: RequestHeader {
                        opens_subscription: true,
                        ..header_of((call_id, &procedure))
                    },
                    payload: bytes::Bytes::new(),
                },
                &connection,
            );
            served.settle().await;
            assert_eq!(
                served.sent_since(),
                [format!("first result {call_id} registered")]
            );
        }

        served.clock.advance(Duration::from_millis(9_999)).await;
        assert_eq!(served.sent_since(), Vec::<String>::new());
        served.clock.advance(Duration::from_millis(1)).await;
        let mut ended = served.sent_since();
        ended.sort_unstable();
        assert_eq!(
            ended,
            [
                "first failure 1 SESSION_REQUIRED",
                "first failure 3 SESSION_REQUIRED"
            ]
        );
        served.clock.advance(Duration::from_secs(4)).await;
        assert_eq!(served.sent_since(), Vec::<String>::new());
    }
}

#[tokio::test]
async fn gives_a_bearer_credential_to_verify_access_token_and_any_other_to_verify_and_no_payload_to_verify()
 {
    use std::sync::Mutex;

    use super::locked;
    use super::server::{Served, first, header_of, request_of};
    use crate::credentials::{AccessTokenVerifier, ElsewhereSession};
    use crate::envelope::Envelope;
    use crate::envelope::authenticate::{authenticate_procedure, authentication_of};
    use crate::envelope::payloads::TextCodec;
    use crate::service::manager::{RequestResolverDependencies, Response};
    use crate::testing::pair::echo;

    let now = crate::runtime::clock::milliseconds_since_epoch(super::january_first()) / 1000;
    for has_access_verifier in [true, false] {
        let checked = Arc::new(Mutex::new(Vec::new()));
        let elsewhere = Arc::clone(&checked);
        let access = Arc::clone(&checked);
        let serve = Served::new(&RouterServerOptions {
            credentials: Some(Credentials {
                audiences: vec!["api".to_owned()],
                verify: Some(Arc::new(move |request, _| {
                    let carried = request.carried;
                    locked(&elsewhere).push(format!("elsewhere {carried}"));
                    Box::pin(async {
                        Ok(Some(ElsewhereSession {
                            id: "ada".to_owned(),
                            data: None,
                            end: None,
                        }))
                    })
                })),
                verify_access_token: has_access_verifier.then(|| {
                    AccessTokenVerifier::new(move |request, _| {
                        let token = request.token;
                        locked(&access).push(format!("access {token}"));
                        async move {
                            Ok(Some(serde_json::json!({
                                "aud": "api",
                                "exp": now.saturating_add(600),
                                "iss": "https://issuer.example",
                                "sub": "ada",
                            })))
                        }
                    })
                }),
                ..Credentials::default()
            }),
            ..RouterServerOptions::default()
        });
        serve
            .services
            .get_request_resolver(
                &echo(),
                RequestResolverDependencies::new(TextCodec, TextCodec),
            )
            .unwrap()
            .on(Arc::new(|request, response: Response<TextCodec>| {
                response.answer(request.payload)
            }))
            .unwrap();
        let connection = first();
        serve.transport.open(&connection, true);

        for (call_id, carried) in [(1, "bEaReR here"), (3, "Interop other")] {
            deliver_elsewhere(&serve, (request_of((call_id, &echo(), "body")), carried));
            serve.settle().await;
            assert_eq!(serve.sent_since(), [format!("first result {call_id} body")]);
        }
        if !has_access_verifier {
            serve.transport.deliver(
                &Envelope::Request {
                    header: header_of((5, &authenticate_procedure())),
                    payload: authentication_of("in-body"),
                },
                &connection,
            );
            serve.settle().await;
            assert_eq!(serve.sent_since(), ["first failure 5 SERVICE_UNKNOWN"]);
        }
        assert_eq!(
            *locked(&checked),
            [
                if has_access_verifier {
                    "access here"
                } else {
                    "elsewhere bEaReR here"
                },
                "elsewhere Interop other",
            ]
        );
    }
}

#[tokio::test]
async fn answers_access_denied_where_a_resolver_gives_session_required_to_a_call_that_presented_a_credential()
 {
    use super::server::{Served, first, header_of};
    use crate::envelope::constants::{ProtocolCode, RouterSide};
    use crate::envelope::payloads::TextCodec;
    use crate::envelope::{Credential, Envelope, RequestHeader};
    use crate::failures::errors::ResolverError;
    use crate::failures::failure::Failure;
    use crate::router::core::Handler;
    use crate::router::types::{CallSession, RouterAnswer};
    use crate::service::manager::{RequestResolverDependencies, Response};
    use crate::testing::pair::echo;

    let server = Served::new(&RouterServerOptions {
        session_of: Some(Arc::new(|_, _| {
            Ok(Some(CallSession {
                data: Some(serde_json::json!("leg A")),
                end: None,
                identifier: None,
            }))
        })),
        ..RouterServerOptions::default()
    });
    let raw = crate::service::identity::Procedure {
        procedure_id: 6,
        procedure_name: "raw".to_owned(),
        ..echo()
    };
    let refusal = Failure::protocol(ProtocolCode::SESSION_REQUIRED, RouterSide::Server)
        .saying("sign in first");
    let for_service = refusal.clone();
    server
        .services
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .unwrap()
        .on(Arc::new(move |_, response: Response<TextCodec>| {
            response.fail(&for_service)
        }))
        .unwrap();
    server
        .router
        .register_resolver((
            &raw,
            Handler {
                resolve: Arc::new(move |request| {
                    let returned = request
                        .answerer
                        .respond(RouterAnswer::Failure(refusal.record()));
                    Box::pin(async move { returned.await.map_err(ResolverError::other) })
                }),
                admit: None,
                maximum_payload_bytes: None,
                forwards_credentials: false,
                notifies: false,
            },
        ))
        .unwrap();

    let connection = first();
    server.transport.open(&connection, true);
    for (call_id, procedure, credential, code) in [
        (1, &echo(), None, ProtocolCode::SESSION_REQUIRED),
        (
            3,
            &echo(),
            Some(Credential::Opaque(super::token())),
            ProtocolCode::ACCESS_DENIED,
        ),
        (
            5,
            &raw,
            Some(Credential::Opaque(super::token())),
            ProtocolCode::ACCESS_DENIED,
        ),
    ] {
        server.transport.deliver(
            &Envelope::Request {
                header: RequestHeader {
                    credential,
                    ..header_of((call_id, procedure))
                },
                payload: bytes::Bytes::new(),
            },
            &connection,
        );
        server.settle().await;
        let sent = server.transport.take();
        let [(_, Envelope::Failure { header, failure })] = sent.as_slice() else {
            panic!("expected one refusal, got {sent:?}");
        };
        assert_eq!(
            (header.call_id, failure.code, failure.detail.as_str()),
            (call_id, code.get(), "sign in first")
        );
    }
}
