//! A server's disposal releases its transport; its trace holds no token, owns its header and
//! changes no byte it sends.

use std::sync::{Arc, Mutex};

use bytes::Bytes;

use super::server::{
    Served, counted_of, counted_options, first, header_of, news, registry, request_of,
    subscribing_of,
};
use super::{answered, locked, options_of, token};
use crate::debug::{
    DebugDirection, DebugFilterSource, GivenFilter, filter_debug, filter_envelope_debug,
};
use crate::envelope::constants::CredentialScheme;
use crate::envelope::payloads::TextCodec;
use crate::envelope::{Credential, Envelope, EnvelopeHeader, RequestHeader, ResultHeader};
use crate::failures::errors::CallError;
use crate::router::server::RouterServerOptions;
use crate::router::types::ConnectionHandle;
use crate::service::manager::{NotifyOptions, RequestResolverDependencies, Response};
use crate::testing::pair::echo;
use crate::{NotificationResolverDependencies, RouterRequest};

#[tokio::test]
async fn a_debug_listener_that_throws_on_an_envelope_is_reported_with_its_connection_and_the_envelope_and_its_call_go_on_every_listener_told()
 {
    let served = Served::new(&RouterServerOptions::default());
    served.transport.open(&first(), true);
    served
        .services
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(TextCodec, TextCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(|request, response: Response<TextCodec>| {
            response.answer(request.payload)
        }))
        .expect("echo registered");
    let told = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&told);
    served
        .router
        .on_debug(Arc::new(|_, _| panic!("listener bug")));
    served.router.on_debug(Arc::new(move |direction, _| {
        locked(&hearing).push(direction);
    }));
    served
        .transport
        .deliver(&request_of((1, &echo(), "hi")), &first());
    served.settle().await;
    assert_eq!(served.sent_since(), ["first result 1 hi"]);
    assert_eq!(*locked(&told), [DebugDirection::Rx, DebugDirection::Tx]);
    let reports = locked(&served.reports);
    assert_eq!(reports.len(), 2);
    for (reason, handle) in reports.iter() {
        assert!(reason.to_string().contains("listener bug"));
        assert_eq!(*handle, Some(first()));
    }
}

// debugging 2.1
#[tokio::test]
async fn sends_the_same_bytes_for_an_answer_and_a_notification_whether_they_are_traced_filtered_and_counted_or_nobody_listens()
 {
    let registry = registry();
    let plain = Served::new(&RouterServerOptions::default());
    let watched = Served::new(&counted_options(&registry));
    let told = Arc::new(Mutex::new(Vec::new()));
    let (envelopes, steps) = (Arc::clone(&told), Arc::clone(&told));
    // an empty filter keeps every event
    let every = || DebugFilterSource::Given(GivenFilter::Spec(String::new()));

    watched.router.on_debug(
        filter_envelope_debug(
            Arc::new(move |direction, traced| {
                locked(&envelopes).push(format!(
                    "{} {:?}",
                    direction.as_str(),
                    traced.header.kind()
                ));
            }),
            every(),
        )
        .expect("a filter that keeps every envelope"),
    );
    watched.services.on_debug(
        filter_debug(
            Arc::new(move |_error, event| {
                locked(&steps).push(format!(
                    "{} {}",
                    event.direction.as_str(),
                    event.procedure_name
                ));
            }),
            every(),
        )
        .expect("a filter that keeps every step"),
    );

    // a subscription's answer, then a notification to it
    for served in [&plain, &watched] {
        served.transport.open(&first(), true);

        let news = served.news();

        served.transport.deliver(&subscribing_of(1), &first());
        served.settle().await;
        news.notify("flash".to_owned(), &NotifyOptions::default())
            .await;
        served.settle().await;
    }

    let bytes = |served: &Served| {
        served
            .transport
            .sent()
            .into_iter()
            .map(|(handle, message)| (handle, message.data))
            .collect::<Vec<(ConnectionHandle, Bytes)>>()
    };

    assert_eq!(bytes(&watched), bytes(&plain), "the same bytes");
    assert_eq!(
        plain.sent_since(),
        ["first result 1 ok", "first notification 1 flash"],
        "an answer and a notification handed on"
    );
    for heard in [
        "rx Request",
        "tx Result",
        "tx Notification",
        "rx news",
        "tx news",
    ] {
        assert!(
            locked(&told).iter().any(|told| told == heard),
            "{heard} traced: {:?}",
            locked(&told)
        );
    }
    assert!(
        counted_of((&registry, "news"))
            .iter()
            .any(|line| line.starts_with("bead_notifications_sent_total") && line.ends_with(" 1")),
        "the notification counted: {:?}",
        counted_of((&registry, "news"))
    );
}

#[tokio::test]
async fn dispose_lets_go_of_the_transport_rejects_what_waits_forgets_every_connection_and_sends_nothing_more()
 {
    let served = Served::new(&RouterServerOptions::default());
    served.transport.open(&first(), true);
    let notifier = served.news();
    let late_subscription = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&late_subscription);
    let other = crate::service::identity::Procedure {
        procedure_id: 7,
        procedure_name: "other".to_owned(),
        ..news()
    };
    served
        .services
        .get_notification_resolver(
            &other,
            NotificationResolverDependencies::new(
                RequestResolverDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("other resolved")
        .on(Arc::new(move |request, response: Response<TextCodec>| {
            let hearing = Arc::clone(&hearing);
            Box::pin(async move {
                request.signal.token().cancelled().await;
                let outcome = response.register_notification().await;
                locked(&hearing).push(outcome);
                Ok(())
            })
        }))
        .expect("other registered");
    served.transport.deliver(&subscribing_of(1), &first());
    served.settle().await;
    assert_eq!(served.sent_since(), ["first result 1 ok"]);
    served.transport.deliver(
        &Envelope::Request {
            header: RequestHeader {
                opens_subscription: true,
                ..header_of((5, &other))
            },
            payload: Bytes::new(),
        },
        &first(),
    );
    // the same command, each time anew
    let request = || {
        let mut options = options_of(super::TIMEOUT);
        options.connection_handle = Some(first());
        RouterRequest {
            procedure: echo(),
            options,
            series: None,
            refusal: None,
            subscribes: None,
            on_call_id: None,
            on_sent: None,
        }
    };
    let waiting = served
        .router
        .request(Bytes::new(), request())
        .expect("a command waits");
    served.settle().await;
    assert_eq!(served.sent_since(), ["first request 2 "]);
    assert_eq!(served.transport.listener_count(), 1);
    served.router.dispose().await.expect("disposed");
    assert!(matches!(
        answered(waiting).await,
        Err(CallError::Disconnected(_))
    ));
    assert_eq!(served.transport.listener_count(), 0);
    served
        .router
        .owner()
        .run(|state| {
            assert_eq!(state.notifications.subscriptions(None), Vec::new());
            assert!(state.connections.is_empty());
            assert!(state.core.is_disposed());
        })
        .await
        .expect("nothing held");
    served.transport.deliver(&subscribing_of(3), &first());
    notifier
        .notify("flash".to_owned(), &NotifyOptions::default())
        .await;
    let after = served
        .router
        .request(Bytes::new(), request())
        .expect("a disposed call has its failure");
    assert!(matches!(
        answered(after).await,
        Err(CallError::Disconnected(_))
    ));
    served.settle().await;
    assert!(matches!(
        locked(&late_subscription).as_slice(),
        [Err(CallError::Disconnected(_))]
    ));
    assert_eq!(served.transport.take(), Vec::new());
    assert_eq!(served.reported(), Vec::<String>::new());
    assert_eq!(served.clock.dues(), Vec::<core::time::Duration>::new());
}

async fn server_trace() {
    let served = Served::new(&RouterServerOptions {
        session_token_of: Some(Arc::new(|_| Ok(Some(token())))),
        ..RouterServerOptions::default()
    });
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
    let seen = Arc::new(Mutex::new(Vec::new()));
    let seeing = Arc::clone(&seen);
    served.router.on_debug(Arc::new(move |direction, envelope| {
        locked(&seeing).push((direction, envelope.clone()));
        // A listener owns only its copy; its change cannot reach the envelope sent.
        let mut changed = envelope.clone();
        match &mut changed.header {
            EnvelopeHeader::Request(header) => header.call_id = 0,
            EnvelopeHeader::Result(header) => header.call_id = 0,
            EnvelopeHeader::Failure(_)
            | EnvelopeHeader::Notification(_)
            | EnvelopeHeader::Chunk(_)
            | EnvelopeHeader::Credit(_)
            | EnvelopeHeader::Cancel(_) => panic!("the request and its result alone"),
        }
        assert_eq!(changed.header.call_id(), 0);
    }));
    served
        .transport
        .deliver(&request_of((9, &echo(), "")), &first());
    served.settle().await;
    let seen = locked(&seen).clone();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].0, DebugDirection::Rx);
    assert_eq!(seen[0].1.connection_handle, first());
    assert_eq!(
        seen[0].1.header,
        EnvelopeHeader::Request(header_of((9, &echo())))
    );
    assert_eq!(seen[0].1.credential_scheme, None);
    assert_eq!(seen[1].0, DebugDirection::Tx);
    assert_eq!(seen[1].1.connection_handle, first());
    assert_eq!(
        seen[1].1.header,
        EnvelopeHeader::Result(ResultHeader {
            call_id: 9,
            total: None,
            credential: None
        })
    );
    assert_eq!(seen[1].1.credential_scheme, Some(CredentialScheme::OPAQUE));
    assert_eq!(
        served.transport.take(),
        [(
            first(),
            Envelope::Result {
                header: ResultHeader {
                    call_id: 9,
                    total: None,
                    credential: Some(Credential::Opaque(token()))
                },
                payload: Bytes::from_static(b"ok"),
            }
        )]
    );
    assert!(!format!("{seen:?}").contains(&token().to_string()));
    assert_eq!(served.reported(), Vec::<String>::new());
    served.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn tells_debug_each_envelope_with_its_connection_and_a_copy_of_its_header_without_its_token()
{
    server_trace().await;
}

#[tokio::test]
async fn tells_debug_each_envelope_with_its_connection_and_its_header_without_its_token() {
    server_trace().await;
}
