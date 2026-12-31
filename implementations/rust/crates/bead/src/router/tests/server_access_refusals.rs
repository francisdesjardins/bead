//! Credential refusals tell their stage and reason, whatever a listener does with the event.

use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use serde::Deserialize;
use serde_json::{Map, Value};

use super::server::{Served, first, header_of, request_of, second};
use super::{locked, token};
use crate::credentials::admissions::{BeforeRequest, require_session};
use crate::credentials::jwt_verifier::{JwtAlgorithm, JwtKey};
use crate::credentials::{AccessTokenVerifier, Credentials, ElsewhereSession};
use crate::envelope::authenticate::{authenticate_procedure, authentication_of};
use crate::envelope::constants::{CredentialScheme, ProtocolCode};
use crate::envelope::payloads::TextCodec;
use crate::envelope::{Credential, Envelope, RequestHeader};
use crate::failures::failure::Failure;
use crate::router::relay::{DestinationOptions, RelayOptions, RelayTarget};
use crate::router::server::RouterServerOptions;
use crate::router::types::{
    AccessRefusal, AccessRefusalStage, ClientAddress, IpClientAddress, RouterError,
    TransportMessage,
};

use crate::runtime::clock::SharedClock;
use crate::server::{Server, ServerOptions};
use crate::service::manager::{RequestResolverDependencies, Response};
use crate::testing::pair::echo;
use crate::testing::scripted::{ScriptedServer, bytes_of};
use crate::testing::{SteppingClock, instants, vectors};

// the address a transport hands beside every request of these tests
const CLIENT: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 40);

fn expected((code, scheme, reason): (u16, CredentialScheme, &str)) -> AccessRefusal {
    AccessRefusal {
        stage: AccessRefusalStage::Credential,
        code,
        credential_scheme: Some(scheme),
        reason: Some(reason.to_owned()),
        hook: None,
        service_id: 2,
        procedure_id: 1,
        destination_id: None,
        connection_handle: first(),
        address: Some("192.0.2.40".to_owned()),
        port: Some(50_040),
    }
}

fn presenting((credential, destination_id): (Credential, Option<u32>)) -> Envelope {
    Envelope::Request {
        header: RequestHeader {
            credential: Some(credential),
            destination_id,
            ..header_of((1, &echo()))
        },
        payload: Bytes::new(),
    }
}

fn message(envelope: &Envelope, carried: Option<String>) -> TransportMessage {
    TransportMessage {
        data: bytes_of(envelope),
        credential: carried,
        client_address: Some(ClientAddress::Ip(IpClientAddress::new(CLIENT.into()))),
        port: Some(50_040),
        ..TransportMessage::default()
    }
}

fn echoed(server: &Server) {
    server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(|_, response: Response<TextCodec>| {
            response.answer("ran".to_owned())
        }))
        .expect("echo registered");
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "the source's five admissions keep their complete access events together"
)]
async fn tells_the_admission_a_relay_or_a_procedure_refused_with_by_its_name_no_before_route_for_a_relay_with_none_never_its_detail()
 {
    for case in 0..5 {
        let served = Served::new(&RouterServerOptions {
            relay: (case >= 2).then(|| RelayOptions {
                before_route: match case {
                    3 => Some(crate::require_credential()),
                    4 => Some(crate::share_leg_b_session()),
                    _ => None,
                },
                ..RelayOptions::default()
            }),
            ..RouterServerOptions::default()
        });
        served.transport.open(&first(), true);
        served.transport.open(&second(), true);
        let guarded = crate::service::identity::Procedure {
            procedure_id: 9,
            procedure_name: "guarded".to_owned(),
            ..echo()
        };
        let mut dependencies = RequestResolverDependencies::new(TextCodec, TextCodec);
        dependencies.before_request = Some(if case == 1 {
            BeforeRequest::new(
                |_| false,
                Some(
                    Failure::protocol(ProtocolCode::ACCESS_DENIED, crate::RouterSide::Server)
                        .saying("the application's own reason, which is told nowhere"),
                ),
            )
        } else {
            require_session()
        });
        served
            .services
            .get_request_resolver(&guarded, dependencies)
            .expect("guarded defined")
            .on(Arc::new(|_, _| {
                panic!("the refused request never reaches its resolver")
            }))
            .expect("guarded registered");
        served
            .router
            .register_destination(
                RelayTarget::Connection(second()),
                &DestinationOptions {
                    destination_id: Some(7),
                    ..DestinationOptions::default()
                },
            )
            .expect("destination 7");
        let refusals = Arc::new(Mutex::new(Vec::new()));
        let hearing = Arc::clone(&refusals);
        served.router.on_access_refused(Arc::new(move |event| {
            locked(&hearing).push(event.clone());
        }));
        let relayed = case >= 2;
        let procedure = if relayed { echo() } else { guarded };
        let request = Envelope::Request {
            header: RequestHeader {
                destination_id: relayed.then_some(7),
                ..header_of((1, &procedure))
            },
            payload: Bytes::new(),
        };
        served.transport.deliver_message(
            &TransportMessage {
                data: bytes_of(&request),
                client_address: Some(ClientAddress::Ip(IpClientAddress::new(
                    Ipv4Addr::new(192, 0, 2, 1).into(),
                ))),
                port: Some(4_321),
                ..TransportMessage::default()
            },
            &first(),
        );
        served.settle().await;
        let code = if case == 0 || case == 4 {
            ProtocolCode::SESSION_REQUIRED
        } else {
            ProtocolCode::ACCESS_DENIED
        };
        let reason = match case {
            0 => Some("requireSession"),
            1 => None,
            2 => Some("no-before-route"),
            3 => Some("requireCredential"),
            _ => Some("shareLegBSession"),
        };
        assert_eq!(
            *locked(&refusals),
            [AccessRefusal {
                stage: AccessRefusalStage::Admission,
                code: code.get().get(),
                credential_scheme: None,
                reason: reason.map(str::to_owned),
                hook: None,
                service_id: 2,
                procedure_id: procedure.procedure_id,
                destination_id: relayed.then_some(7),
                connection_handle: first(),
                address: Some("192.0.2.1".to_owned()),
                port: Some(4_321),
            }]
        );
        let sent = served.transport.take();
        assert_eq!(sent.len(), 1);
        assert!(
            matches!(&sent[0], (handle, Envelope::Failure { header, failure }) if *handle == first() && header.call_id == 1 && failure.code == code.get())
        );
        assert_eq!(served.reported(), Vec::<String>::new());
        served.router.dispose().await.expect("disposed");
    }
}

#[derive(Deserialize)]
struct VectorKey {
    issuer: String,
    algorithm: String,
    jwk: Map<String, Value>,
}

#[derive(Deserialize)]
struct Verdict {
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Audiences {
    One(String),
    Many(Vec<String>),
}

#[derive(Deserialize)]
struct JwtVector {
    name: String,
    token: String,
    keys: Vec<VectorKey>,
    audience: Audiences,
    now: String,
    verdict: Verdict,
}

fn jwt_vectors() -> (Vec<JwtVector>, usize) {
    let entries: Vec<JwtVector> = vectors::of("jwtVerdicts").expect("the JWT verdicts");
    let refused = entries
        .iter()
        .filter(|vector| vector.verdict.reason.is_some())
        .count();
    assert!(refused > 0, "the corpus holds refused verdicts");
    (entries, refused)
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "the two source twins' credential and admission events share one ordered batch"
)]
async fn tells_each_access_it_refuses_its_stage_its_code_its_reason_and_what_was_called_with_the_connection_and_the_request_s_address_and_port_never_the_credential()
 {
    let vector = jwt_vectors()
        .0
        .into_iter()
        .find(|vector| vector.verdict.reason.as_deref() == Some("exp"))
        .expect("an expired JWT");
    let Audiences::One(audience) = vector.audience else {
        panic!("the expired JWT has one audience")
    };
    let clock =
        SteppingClock::new(instants::instant_of(&vector.now).expect("the vector's instant"));
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let served = Served::on(
        (shared, clock),
        &RouterServerOptions {
            credentials: Some(Credentials {
                audiences: vec![audience],
                keys: vector
                    .keys
                    .into_iter()
                    .map(|key| JwtKey {
                        issuer: key.issuer,
                        algorithm: JwtAlgorithm::named(&key.algorithm)
                            .expect("the vector's algorithm"),
                        jwk: key.jwk,
                    })
                    .collect(),
                ..Credentials::default()
            }),
            relay: Some(RelayOptions::default()),
            ..RouterServerOptions::default()
        },
    );
    served.transport.open(&first(), true);
    served.transport.open(&second(), true);
    served
        .router
        .register_destination(
            RelayTarget::Connection(second()),
            &DestinationOptions {
                destination_id: Some(4),
                ..DestinationOptions::default()
            },
        )
        .expect("destination 4");
    let mut dependencies = RequestResolverDependencies::new(TextCodec, TextCodec);
    dependencies.before_request = Some(BeforeRequest::new(
        |_| false,
        Some(
            Failure::protocol(ProtocolCode::ACCESS_DENIED, crate::RouterSide::Server)
                .saying("not this one"),
        ),
    ));
    served
        .services
        .get_request_resolver(&echo(), dependencies)
        .expect("echo resolved")
        .on(Arc::new(|_, _| {
            panic!("a refused request reaches no resolver")
        }))
        .expect("echo registered");
    let guarded = crate::service::identity::Procedure {
        procedure_id: 9,
        procedure_name: "guarded".to_owned(),
        ..echo()
    };
    let mut dependencies = RequestResolverDependencies::new(TextCodec, TextCodec);
    dependencies.before_request = Some(require_session());
    served
        .services
        .get_request_resolver(&guarded, dependencies)
        .expect("guarded resolved")
        .on(Arc::new(|_, _| {
            panic!("a refused request reaches no resolver")
        }))
        .expect("guarded registered");
    let told = Arc::new(Mutex::new(Vec::new()));
    let telling = Arc::clone(&told);
    served.router.on_access_refused(Arc::new(move |refusal| {
        locked(&telling).push(refusal.clone());
    }));
    let expired = vector.token;
    let malformed = "eyJ.not.a-token";
    for (call_id, credential) in [
        (
            1,
            Credential::ToCome {
                scheme: CredentialScheme::new(4),
                bytes: Bytes::from_static(&[1, 2]),
            },
        ),
        (3, Credential::Opaque(token())),
        (
            5,
            Credential::Jwt(Bytes::copy_from_slice(expired.as_bytes())),
        ),
        (
            11,
            Credential::Jwt(Bytes::from_static(malformed.as_bytes())),
        ),
    ] {
        let mut request = presenting((credential, None));
        let Envelope::Request { header, .. } = &mut request else {
            panic!("a request")
        };
        header.call_id = call_id;
        served
            .transport
            .deliver_message(&message(&request, None), &first());
    }
    for (call_id, procedure, destination_id) in
        [(7, echo(), None), (9, echo(), Some(4)), (13, guarded, None)]
    {
        served.transport.deliver_message(
            &message(
                &Envelope::Request {
                    header: RequestHeader {
                        destination_id,
                        ..header_of((call_id, &procedure))
                    },
                    payload: Bytes::new(),
                },
                None,
            ),
            &first(),
        );
    }
    served.settle().await;
    let mut refusals = locked(&told).clone();
    assert_eq!(refusals.len(), 7);
    // * both JWTs settle in a later turn; their relative order is no part of either source twin
    refusals[5..].sort_by(|left, right| left.reason.cmp(&right.reason));
    let admission = AccessRefusal {
        stage: AccessRefusalStage::Admission,
        credential_scheme: None,
        reason: None,
        ..expected((
            ProtocolCode::ACCESS_DENIED.get().get(),
            CredentialScheme::NONE,
            "",
        ))
    };
    assert_eq!(
        refusals,
        [
            expected((
                ProtocolCode::CREDENTIAL_UNSUPPORTED.get().get(),
                CredentialScheme::new(4),
                "scheme"
            )),
            expected((
                ProtocolCode::SESSION_REQUIRED.get().get(),
                CredentialScheme::OPAQUE,
                "session"
            )),
            admission.clone(),
            AccessRefusal {
                destination_id: Some(4),
                reason: Some("no-before-route".to_owned()),
                ..admission.clone()
            },
            AccessRefusal {
                code: ProtocolCode::SESSION_REQUIRED.get().get(),
                procedure_id: 9,
                reason: Some("requireSession".to_owned()),
                ..admission
            },
            expected((
                ProtocolCode::SESSION_REQUIRED.get().get(),
                CredentialScheme::JWT,
                "exp"
            )),
            expected((
                ProtocolCode::SESSION_REQUIRED.get().get(),
                CredentialScheme::JWT,
                "token"
            )),
        ]
    );
    let sent = served.transport.take();
    let answers: Vec<_> = sent
        .iter()
        .map(|(handle, envelope)| {
            assert_eq!(*handle, first());
            let Envelope::Failure { header, failure } = envelope else {
                panic!("each refusal answers with a failure")
            };
            (header.call_id, failure.code)
        })
        .collect();
    assert_eq!(
        answers[..5],
        [
            (1, ProtocolCode::CREDENTIAL_UNSUPPORTED.get()),
            (3, ProtocolCode::SESSION_REQUIRED.get()),
            (7, ProtocolCode::ACCESS_DENIED.get()),
            (9, ProtocolCode::ACCESS_DENIED.get()),
            (13, ProtocolCode::SESSION_REQUIRED.get()),
        ]
    );
    let mut jwt_answers = answers[5..].to_vec();
    jwt_answers.sort();
    assert_eq!(
        jwt_answers,
        [
            (5, ProtocolCode::SESSION_REQUIRED.get()),
            (11, ProtocolCode::SESSION_REQUIRED.get())
        ]
    );
    let printed = format!("{refusals:?}");
    for secret in [expired.as_str(), malformed, "not this one"] {
        assert!(!printed.contains(secret));
    }
    assert_eq!(served.reported(), Vec::<String>::new());
    served.router.dispose().await.expect("disposed");
}

#[expect(
    clippy::too_many_lines,
    reason = "the twin plays every refusing verdict of the vectors in one pass"
)]
#[tokio::test]
async fn tells_a_jwt_refused_by_the_step_of_section_13_8_that_refused_it_for_every_verdict_of_spec_vectors_json_that_refuses()
 {
    let (entries, refused) = jwt_vectors();
    let mut played = 0;
    for vector in entries {
        let Some(reason) = vector.verdict.reason else {
            continue;
        };
        let clock =
            SteppingClock::new(instants::instant_of(&vector.now).expect("the vector's instant"));
        let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
        let (audience, audiences) = match vector.audience {
            Audiences::One(audience) => (audience, None),
            Audiences::Many(audiences) => (
                audiences.first().expect("at least one audience").clone(),
                Some(audiences),
            ),
        };
        let served = Served::on(
            (shared, clock),
            &RouterServerOptions {
                credentials: Some(Credentials {
                    audiences: vec![audience],
                    keys: vector
                        .keys
                        .into_iter()
                        .map(|key| JwtKey {
                            issuer: key.issuer,
                            algorithm: JwtAlgorithm::named(&key.algorithm)
                                .expect("the vector's algorithm"),
                            jwk: key.jwk,
                        })
                        .collect(),
                    ..Credentials::default()
                }),
                relay: audiences.as_ref().map(|_| RelayOptions {
                    verifies: Some(true),
                    before_route: Some(BeforeRequest::new(|_| true, None)),
                    ..RelayOptions::default()
                }),
                ..RouterServerOptions::default()
            },
        );
        served.transport.open(&first(), true);
        let destination_id = audiences.map(|audiences| {
            served.transport.open(&second(), true);
            for (index, audience) in audiences.into_iter().enumerate() {
                served
                    .router
                    .register_destination(
                        RelayTarget::Connection(second()),
                        &DestinationOptions {
                            destination_id: Some(
                                7 + u32::try_from(index).expect("a destination id"),
                            ),
                            audience: Some(audience),
                            ..DestinationOptions::default()
                        },
                    )
                    .expect("the audience's destination registered");
            }
            7
        });
        served
            .services
            .get_request_resolver(
                &echo(),
                RequestResolverDependencies::new(TextCodec, TextCodec),
            )
            .expect("echo resolved")
            .on(Arc::new(|_, response: Response<TextCodec>| {
                response.answer("ran".to_owned())
            }))
            .expect("echo registered");
        let told = Arc::new(Mutex::new(Vec::new()));
        let telling = Arc::clone(&told);
        served.router.on_access_refused(Arc::new(move |refusal| {
            locked(&telling).push(refusal.clone());
        }));
        served.transport.deliver_message(
            &message(
                &presenting((Credential::Jwt(Bytes::from(vector.token)), destination_id)),
                None,
            ),
            &first(),
        );
        served.settle().await;
        let mut refusal = expected((
            ProtocolCode::SESSION_REQUIRED.get().get(),
            CredentialScheme::JWT,
            &reason,
        ));
        refusal.destination_id = destination_id;
        assert_eq!(*locked(&told), [refusal], "{}", vector.name);
        assert_eq!(
            served.sent_since(),
            ["first failure 1 SESSION_REQUIRED"],
            "{}",
            vector.name
        );
        assert_eq!(served.reported(), Vec::<String>::new(), "{}", vector.name);
        served.router.dispose().await.expect("disposed");
        played += 1;
    }
    assert_eq!(played, refused, "every refused verdict");
}

// spec 14.3, 15.1
#[tokio::test]
async fn hands_before_route_the_address_of_leg_a_s_client() {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let asking = Arc::clone(&asked);
    let clock = SteppingClock::new(instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let served = Served::on(
        (shared, clock),
        &RouterServerOptions {
            relay: Some(RelayOptions {
                before_route: Some(BeforeRequest::new(
                    move |request| {
                        locked(&asking).push(request.client_address.clone());

                        false
                    },
                    None,
                )),
                ..RelayOptions::default()
            }),
            ..RouterServerOptions::default()
        },
    );

    served.transport.open(&first(), true);
    served.transport.open(&second(), true);
    served
        .router
        .register_destination(
            RelayTarget::Connection(second()),
            &DestinationOptions {
                destination_id: Some(7),
                ..DestinationOptions::default()
            },
        )
        .expect("the destination registered");

    let told = Arc::new(Mutex::new(Vec::new()));
    let telling = Arc::clone(&told);

    served.router.on_access_refused(Arc::new(move |refusal| {
        locked(&telling).push((refusal.address.clone(), refusal.port));
    }));
    served.transport.deliver_message(
        &message(
            &Envelope::Request {
                header: RequestHeader {
                    destination_id: Some(7),
                    ..header_of((1, &echo()))
                },
                payload: Bytes::new(),
            },
            None,
        ),
        &first(),
    );
    served.settle().await;

    assert_eq!(
        *locked(&asked),
        [Some(ClientAddress::Ip(IpClientAddress::new(CLIENT.into())))],
        "asked of leg A's client"
    );
    assert_eq!(
        *locked(&told),
        [(Some(CLIENT.to_string()), Some(50_040))],
        "and refused, told so"
    );
    served.router.dispose().await.expect("disposed");
}

#[derive(Deserialize)]
struct CredentialVector {
    name: String,
    scheme: Value,
    situation: String,
    code: u16,
    reason: String,
}

fn credentials_for(situation: &str) -> Credentials {
    Credentials {
        verify: (situation != "no-verifier").then(|| {
            let verifier: crate::credentials::ElsewhereVerifier = Arc::new(|request, _| {
                let carried = request.carried;
                Box::pin(async move {
                    Ok(match carried.as_str() {
                        "none" => None,
                        _ => Some(ElsewhereSession {
                            id: "ada".to_owned(),
                            data: None,
                            end: (carried == "ended").then_some(1_767_225_600_000.0),
                        }),
                    })
                })
            });
            verifier
        }),
        ..Credentials::default()
    }
}

#[tokio::test]
async fn tells_each_credential_refused_by_the_reason_spec_vectors_jsons_credential_refusals_gives_it()
 {
    let entries: Vec<CredentialVector> =
        vectors::of("credentialRefusals").expect("the credential refusals");
    let count = entries.len();
    for vector in entries {
        if vector.situation.starts_with("authentication-") {
            refused_authentication(vector).await;
            continue;
        }

        let clock = SteppingClock::new(instants::new_year());
        let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
        let transport = ScriptedServer::new(shared);
        let credentials = credentials_for(&vector.situation);
        let carried: Arc<dyn crate::transport::ServerTransport> =
            Arc::<ScriptedServer>::clone(&transport);
        let server = Server::new(
            carried,
            &ServerOptions {
                credentials: Some(credentials),
                ..ServerOptions::default()
            },
        )
        .expect("a server");
        echoed(&server);
        transport.open(&first(), true);
        transport.open(&second(), true);
        clock.settle().await;
        let stored = server
            .sessions()
            .set(server.sessions().create(second()))
            .expect("a session can be set")
            .await
            .expect("a session stored");
        let credential = match vector.situation.as_str() {
            "another-connections-session" => {
                Credential::Opaque(stored.session_token.expect("a stored token"))
            }
            "no-session" => Credential::Opaque(token()),
            "no-keys" => Credential::Jwt(Bytes::from_static(b"a.b.c")),
            "scheme-to-come" => Credential::ToCome {
                scheme: CredentialScheme::new(
                    u16::try_from(vector.scheme.as_u64().expect("a scheme number"))
                        .expect("a u16 scheme"),
                ),
                bytes: Bytes::new(),
            },
            _ => Credential::Elsewhere,
        };
        let scheme = credential.scheme();
        let carried = match vector.situation.as_str() {
            "verifier-makes-none" => Some("none".to_owned()),
            "end-come" => Some("ended".to_owned()),
            "no-verifier" => Some("Interop sub=ada".to_owned()),
            _ => None,
        };
        let told = Arc::new(Mutex::new(Vec::new()));
        let telling = Arc::clone(&told);
        server.router().on_access_refused(Arc::new(move |refusal| {
            locked(&telling).push(refusal.clone());
        }));
        let reports = Arc::new(Mutex::new(Vec::new()));
        let reporting = Arc::clone(&reports);
        server.router().on_error(Arc::new(move |error, handle| {
            locked(&reporting).push((error.clone(), handle.cloned()));
        }));
        transport.deliver_message(&message(&presenting((credential, None)), carried), &first());
        clock.settle().await;
        let sent = transport.take();
        assert_eq!(sent.len(), 1, "{}", vector.name);
        let Envelope::Failure { header, failure } = &sent[0].1 else {
            panic!("a credential's refusal")
        };
        assert_eq!(sent[0].0, first());
        assert_eq!(
            (header.call_id, failure.code.get()),
            (1, vector.code),
            "{}",
            vector.name
        );
        assert_eq!(
            *locked(&told),
            [expected((vector.code, scheme, &vector.reason))],
            "{}",
            vector.name
        );
        assert_eq!(locked(&reports).len(), 0, "{}", vector.name);
        server.dispose().await.expect("the server disposed");
    }
    assert_eq!(count, 13, "every credential refusal");
}

#[tokio::test]
async fn refuses_as_it_would_though_an_access_refused_listener_throws_the_throw_reported_with_its_connection()
 {
    for in_admission in [true, false] {
        let served = Served::new(&RouterServerOptions::default());
        served.transport.open(&first(), true);
        let guarded = crate::service::identity::Procedure {
            procedure_id: 2,
            procedure_name: "guarded".to_owned(),
            ..echo()
        };
        let mut dependencies = RequestResolverDependencies::new(TextCodec, TextCodec);
        dependencies.before_request = Some(require_session());
        served
            .services
            .get_request_resolver(&guarded, dependencies)
            .expect("guarded resolved")
            .on(Arc::new(|_, response: Response<TextCodec>| {
                response.answer("unreached".to_owned())
            }))
            .expect("guarded registered");
        served
            .services
            .get_request_resolver(
                &echo(),
                RequestResolverDependencies::new(TextCodec, TextCodec),
            )
            .expect("echo resolved")
            .on(Arc::new(|_, response: Response<TextCodec>| {
                response.answer("ok".to_owned())
            }))
            .expect("echo registered");
        served
            .router
            .on_access_refused(Arc::new(|_| panic!("the listener broke")));
        let after = Arc::new(Mutex::new(Vec::new()));
        let hearing = Arc::clone(&after);
        served.router.on_access_refused(Arc::new(move |refusal| {
            locked(&hearing).push(refusal.clone());
        }));
        let refused = if in_admission {
            request_of((1, &guarded, ""))
        } else {
            presenting((
                Credential::ToCome {
                    scheme: CredentialScheme::new(4),
                    bytes: Bytes::new(),
                },
                None,
            ))
        };
        served.transport.deliver(&refused, &first());
        served
            .transport
            .deliver(&request_of((3, &echo(), "")), &first());
        served.settle().await;
        let code = if in_admission {
            "SESSION_REQUIRED"
        } else {
            "CREDENTIAL_UNSUPPORTED"
        };
        assert_eq!(
            served.sent_since(),
            [
                format!("first failure 1 {code}"),
                "first result 3 ok".to_owned()
            ]
        );
        assert_eq!(locked(&after).len(), 1);
        assert_eq!(
            locked(&after)[0].stage,
            if in_admission {
                AccessRefusalStage::Admission
            } else {
                AccessRefusalStage::Credential
            }
        );
        {
            let reports = locked(&served.reports);
            assert_eq!(reports.len(), 1);
            assert_eq!(reports[0].1, Some(first()));
            assert!(
                matches!(&reports[0].0, RouterError::Other(error) if error.to_string().contains("the listener broke"))
            );
            drop(reports);
        }
        served.router.dispose().await.expect("disposed");
    }
}

async fn refused_authentication(vector: CredentialVector) {
    let clock = SteppingClock::new(instants::new_year());
    let shared: SharedClock = Arc::<SteppingClock>::clone(&clock);
    let transport = ScriptedServer::new(shared);
    let situation = vector.situation.clone();
    let exp = i64::try_from(
        instants::new_year()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs(),
    )
    .unwrap();
    let credentials = Credentials {
        audiences: vec!["api".to_owned()],
        verify_access_token: Some(AccessTokenVerifier::new(move |request, _| {
            let token = request.token;
            let situation = situation.clone();

            async move {
                Ok((situation != "authentication-makes-none").then(|| {
                    serde_json::json!({
                        "iss": "https://issuer.example",
                        "sub": token,
                        "aud": if situation == "authentication-other-audience" { "other" } else { "api" },
                        "exp": if situation == "authentication-end-come" { exp } else { exp.saturating_add(60) }
                    })
                }))
            }
        })),
        ..Credentials::default()
    };
    let carried: Arc<dyn crate::transport::ServerTransport> =
        Arc::<ScriptedServer>::clone(&transport);
    let server = Server::new(
        carried,
        &ServerOptions {
            credentials: Some(credentials),
            ..ServerOptions::default()
        },
    )
    .unwrap();
    let handle = first();
    transport.open(&handle, true);
    clock.settle().await;
    if vector.situation == "authentication-application-session" {
        server
            .sessions()
            .set(server.sessions().create(Arc::clone(&handle)))
            .unwrap()
            .await
            .unwrap();
    }
    let told = Arc::new(Mutex::new(Vec::new()));
    let telling = Arc::clone(&told);
    server.router().on_access_refused(Arc::new(move |refusal| {
        locked(&telling).push(refusal.clone());
    }));
    let send = |call_id, token: &str| {
        transport.deliver_message(
            &message(
                &Envelope::Request {
                    header: header_of((call_id, &authenticate_procedure())),
                    payload: authentication_of(token),
                },
                None,
            ),
            &handle,
        );
    };

    if vector.situation == "authentication-as-another" {
        send(3, "grace");
        clock.settle().await;
        assert!(
            matches!(transport.take().as_slice(), [(_, Envelope::Result { header, .. })] if header.call_id == 3)
        );
    }

    send(1, "ada");
    clock.settle().await;
    assert!(
        matches!(transport.take().as_slice(), [(at, Envelope::Failure { header, failure })]
        if at == &handle && header.call_id == 1 && failure.code.get() == vector.code),
        "{}",
        vector.name
    );
    assert_eq!(
        *locked(&told),
        [AccessRefusal {
            credential_scheme: None,
            service_id: 0,
            ..expected((vector.code, CredentialScheme::NONE, &vector.reason))
        }],
        "{}",
        vector.name
    );
    server.dispose().await.unwrap();
}
