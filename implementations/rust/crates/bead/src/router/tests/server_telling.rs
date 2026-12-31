//! What a server's router asks of its application runs as what it tells it: what the application
//! does with the router from a filter, an admission, a session's provider or a call id's hook goes
//! behind what that turn sends (spec 9.0; decision 0045).

use core::time::Duration;
use std::sync::{Arc, Mutex, OnceLock};

use bytes::Bytes;

use super::server::{Served, first, news, request_of, subscribing_of};
use super::{locked, options_of};
use crate::RouterRequest;
use crate::credentials::{Credentials, ElsewhereSession};
use crate::envelope::constants::{ProtocolCode, RouterSide};
use crate::envelope::{Credential, Envelope, RequestHeader};
use crate::failures::errors::ResolverError;
use crate::failures::failure::Failure;
use crate::router::core::{AdmissionRefusal, Handler};
use crate::router::server::{Call, RouterServer, RouterServerOptions};
use crate::router::types::{NotifyRequest, TransportMessage};
use crate::testing::pair::echo;
use crate::testing::scripted::bytes_of;

type Calls = Arc<Mutex<Vec<Call>>>;

fn command(router: &RouterServer, payload: &'static str) -> Call {
    let mut options = options_of(Duration::from_secs(1));
    options.connection_handle = Some(first());

    router
        .request(
            Bytes::from_static(payload.as_bytes()),
            RouterRequest::new(echo(), &options),
        )
        .expect("a command")
}

// echo, whose admission does `asked`, then refuses ACCESS_DENIED
fn refusing(served: &Served, asked: impl Fn() + Send + Sync + 'static) {
    served
        .router
        .register_resolver((
            &echo(),
            Handler {
                resolve: Arc::new(|_| {
                    Box::pin(async {
                        Err::<(), _>(ResolverError::other("its resolver never runs"))
                    })
                }),
                admit: Some(Arc::new(move |_| {
                    asked();
                    Ok(Some(AdmissionRefusal::new(Failure::protocol(
                        ProtocolCode::ACCESS_DENIED,
                        RouterSide::Server,
                    ))))
                })),
                maximum_payload_bytes: None,
                forwards_credentials: false,
                notifies: false,
            },
        ))
        .expect("echo registered");
}

// spec 9.0, 11.7; decision 0045
#[tokio::test]
async fn the_subscriber_s_own_session_a_filter_deletes_ends_behind_the_notification_it_lets_go() {
    let served = Served::new(&RouterServerOptions {
        credentials: Some(Credentials {
            verify: Some(Arc::new(|request, _| {
                let carried = request.carried;
                Box::pin(async move {
                    Ok(Some(ElsewhereSession {
                        id: carried,
                        data: None,
                        end: None,
                    }))
                })
            })),
            ..Credentials::default()
        }),
        ..RouterServerOptions::default()
    });

    served.transport.open(&first(), true);
    drop(served.news());

    let Envelope::Request { header, payload } = subscribing_of(1) else {
        panic!("a request")
    };

    served.transport.deliver_message(
        &TransportMessage {
            data: bytes_of(&Envelope::Request {
                header: RequestHeader {
                    credential: Some(Credential::Elsewhere),
                    ..header
                },
                payload,
            }),
            credential: Some("ada".to_owned()),
            ..TransportMessage::default()
        },
        &first(),
    );
    served.settle().await;
    served.sent_since();

    let router = served.router.clone();
    let mut request = NotifyRequest::new(news().address());

    request.filter = Some(Arc::new(move |subscriber| {
        let session = subscriber.session.as_ref().expect("its session");

        drop(router.end_session(session.identifier.clone().expect("its identifier")));
        true
    }));
    served
        .router
        .notify(Ok(Bytes::from_static(b"x")), request)
        .await
        .expect("notified");
    served.settle().await;

    assert_eq!(
        served.sent_since(),
        ["first notification 1 x", "first failure 1 SESSION_REQUIRED"]
    );
    assert_eq!(served.reported(), Vec::<String>::new());
}

// spec 9.0; decision 0045
#[tokio::test]
async fn a_call_an_admission_makes_goes_behind_the_refusal_it_gives() {
    let served = Served::new(&RouterServerOptions::default());
    let calls = Calls::default();
    let (router, making) = (served.router.clone(), Arc::clone(&calls));

    served.transport.open(&first(), true);
    refusing(&served, move || {
        locked(&making).push(command(&router, "what time?"));
    });
    served
        .transport
        .deliver(&request_of((5, &echo(), "")), &first());
    served.settle().await;

    assert_eq!(
        served.sent_since(),
        [
            "first failure 5 ACCESS_DENIED",
            "first request 2 what time?"
        ]
    );
}

// spec 9.0, 9.1; decision 0045
#[tokio::test]
async fn a_dispose_an_admission_or_a_session_s_provider_makes_lets_the_refusal_it_gives_go() {
    for asked in ["admission", "session_of"] {
        let held: Arc<OnceLock<RouterServer>> = Arc::default();
        let disposing = Arc::clone(&held);
        let dispose = move || {
            drop(disposing.get().expect("the router").dispose());
        };
        let providing = dispose.clone();
        let served = Served::new(&RouterServerOptions {
            session_of: Some(Arc::new(move |_, _| {
                if asked == "session_of" {
                    providing();
                }

                Ok(None)
            })),
            ..RouterServerOptions::default()
        });

        held.set(served.router.clone()).expect("held once");
        served.transport.open(&first(), true);
        refusing(&served, dispose);
        served
            .transport
            .deliver(&request_of((5, &echo(), "")), &first());
        served.settle().await;

        assert_eq!(
            served.sent_since(),
            ["first failure 5 ACCESS_DENIED"],
            "{asked}"
        );
        assert_eq!(served.reported(), Vec::<String>::new(), "{asked}");
    }
}

// spec 9.0; decision 0045
#[tokio::test]
async fn a_call_made_as_a_request_hears_its_call_id_goes_behind_that_request() {
    let served = Served::new(&RouterServerOptions::default());
    let calls = Calls::default();
    let (router, making) = (served.router.clone(), Arc::clone(&calls));
    let mut options = options_of(Duration::from_secs(1));

    options.connection_handle = Some(first());

    let mut request = RouterRequest::new(echo(), &options);

    request.on_call_id = Some(Box::new(move |_| {
        locked(&making).push(command(&router, "second"));
    }));
    served.transport.open(&first(), true);

    let call = served
        .router
        .request(Bytes::from_static(b"first"), request)
        .expect("a command");

    served.settle().await;

    assert_eq!(
        served.sent_since(),
        ["first request 2 first", "first request 4 second"]
    );
    drop(call);
}
