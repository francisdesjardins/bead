//! Notification endings, failed unsubscriptions and a callback arriving while the last leaves.

use core::time::Duration;
use std::sync::{Arc, Mutex, OnceLock};

use bytes::Bytes;
use tokio::sync::oneshot;

use super::notifications::{
    Heard, News, callback, deliver, notification, pending, procedure, requests, result, subscribed,
};
use super::{ClientFixture, locked};
use crate::envelope::constants::{EnvelopeKind, ProtocolCode, RouterSide};
use crate::envelope::payloads::TextCodec;
use crate::envelope::{Envelope, FailureHeader};
use crate::failures::errors::CallError;
use crate::failures::failure::Failure;
use crate::failures::violations::Judged;
use crate::router::client::RouterClientOptions;
use crate::router::types::{ResolvedRequestOptions, RouterRequest};
use crate::service::manager::{
    NotificationDependencies, RegistrationOptions, RouterLike, ServiceManager,
    ServiceManagerOptions, ServiceRouter, Unsubscribe,
};
use crate::testing::service_port::FakeRouter;
use crate::transport::ReadyState;
use crate::{
    MetricsRegistry, MetricsRegistryOptions, ProgrammerError, RequestDependencies,
    UnregisterNotificationOptions,
};

// what a server ends the call `call_id` with
pub(super) fn failed(call_id: u32) -> Envelope {
    Envelope::Failure {
        header: FailureHeader {
            call_id,
            credential: None,
        },
        failure: Failure::protocol(ProtocolCode::CAPACITY_EXCEEDED, RouterSide::Server).record(),
    }
}

#[tokio::test]
async fn an_unsubscription_that_fails_rejects_the_last_unregister_once_the_router_let_go_all_the_same()
 {
    let fixture = ClientFixture::new();
    let refusal: Arc<dyn std::error::Error + Send + Sync> =
        Arc::new(std::io::Error::other("refused"));
    let failure = Arc::clone(&refusal);
    let mut dependencies =
        NotificationDependencies::new(RequestDependencies::new(TextCodec, TextCodec), TextCodec);
    dependencies.unsubscribe = Some(Arc::new(move |_, _| {
        let failure = Arc::clone(&failure);
        Box::pin(async move { Err(CallError::Other(failure)) })
    }));
    let notification = fixture
        .manager
        .get_notification(&procedure(), dependencies)
        .expect("declared");
    let registration = subscribed(&fixture, (&notification, callback(&Heard::default(), ""))).await;
    assert!(
        matches!(registration.unregister().await, Err(CallError::Other(error)) if Arc::ptr_eq(&error, &refusal))
    );
    assert!(!fixture.router.has_notification(&notification.as_like()));
    assert!(
        matches!(fixture.transport.envelopes().last(), Some(Envelope::Cancel { header }) if header.call_id == 1)
    );
    let _registration =
        subscribed(&fixture, (&notification, callback(&Heard::default(), ""))).await;
    assert_eq!(requests(&fixture).len(), 2);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_second_manager_on_the_same_router_cannot_take_its_procedure_over_nor_away() {
    let fixture = ClientFixture::new();
    let first = notification(&fixture);
    let heard = Heard::default();
    let registration = subscribed(&fixture, (&first, callback(&heard, ""))).await;
    let second = ServiceManager::new(
        ServiceRouter::Client(fixture.router.clone()),
        &ServiceManagerOptions::default(),
    )
    .expect("a second manager");
    let second = second
        .get_notification(
            &procedure(),
            NotificationDependencies::new(
                RequestDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("declared");
    assert!(matches!(
        second
            .register(
                "s".to_owned(),
                callback(&Heard::default(), ""),
                &RegistrationOptions::default()
            )
            .await,
        Err(CallError::Refused(_))
    ));
    deliver(&fixture, (1, "news"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["news"]);
    assert!(fixture.router.has_notification(&first.as_like()));
    assert!(!fixture.router.has_notification(&second.as_like()));
    assert_eq!(fixture.transport.sent().len(), 1);
    registration.unregister().await.expect("last out");
}

#[tokio::test]
async fn dropped_with_its_connection_it_tells_dropped_hears_nothing_more_has_nothing_to_take_away_and_asks_anew()
 {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let dropped = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&dropped);
    fixture
        .manager
        .on_dropped(Arc::new(move |procedure, failure| {
            locked(&hearing).push((procedure.clone(), failure.map(Failure::record)));
        }));
    let unsubscribed = Arc::new(Mutex::new(Vec::new()));
    let hearing = Arc::clone(&unsubscribed);
    let mut dependencies =
        NotificationDependencies::new(RequestDependencies::new(TextCodec, TextCodec), TextCodec);
    dependencies.unsubscribe = Some(Arc::new(move |_, response| {
        locked(&hearing).push(response);
        Box::pin(async { Ok(()) })
    }));
    let notification = fixture
        .manager
        .get_notification(&procedure(), dependencies)
        .expect("declared");
    let registration = subscribed(&fixture, (&notification, callback(&heard, "first "))).await;
    fixture.transport.close_connection();
    fixture.clock.settle().await;
    registration
        .unregister()
        .await
        .expect("the dropped registration has nothing to remove");
    assert_eq!(*locked(&dropped), [(procedure(), None)]);
    assert_eq!(*locked(&unsubscribed), Vec::<String>::new());
    assert_eq!(fixture.transport.sent().len(), 1);
    let _registration = subscribed(&fixture, (&notification, callback(&heard, "second "))).await;
    deliver(&fixture, (3, "news"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["second news"]);
    assert_eq!(requests(&fixture).len(), 2);
    let failure =
        Failure::protocol(ProtocolCode::CAPACITY_EXCEEDED, RouterSide::Server).saying("queued");
    fixture.transport.deliver(&Envelope::Failure {
        header: FailureHeader {
            call_id: 3,
            credential: None,
        },
        failure: failure.record(),
    });
    fixture.clock.settle().await;
    assert_eq!(
        *locked(&dropped),
        [(procedure(), None), (procedure(), Some(failure.record()))]
    );
    fixture.router.dispose().await.expect("disposed");
}

async fn dropped_registration() {
    let fixture = ClientFixture::new();
    let notification = notification(&fixture);
    let heard = Heard::default();
    let mut registering = notification.register(
        "s".to_owned(),
        callback(&heard, ""),
        &RegistrationOptions::default(),
    );
    pending(&mut registering).await;
    fixture.clock.settle().await;
    fixture
        .router
        .unregister_notification(
            &notification.as_like(),
            &UnregisterNotificationOptions {
                cancel: Some(false),
            },
        )
        .await;
    notification.as_like().drop_with(None);
    fixture.transport.deliver(&result(1, b"ok"));
    assert!(matches!(registering.await, Err(CallError::Disconnected(_))));
    deliver(&fixture, (1, "news"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), Vec::<String>::new());
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_registration_while_the_last_one_is_leaving_waits_for_it_then_registers_anew() {
    let fixture = ClientFixture::new();
    let (release, held) = oneshot::channel();
    let gate = Arc::new(Mutex::new(Some(held)));
    let mut dependencies =
        NotificationDependencies::new(RequestDependencies::new(TextCodec, TextCodec), TextCodec);
    dependencies.unsubscribe = Some(Arc::new(move |_, _| {
        let gate = locked(&gate).take().expect("one unsubscription held");
        Box::pin(async move {
            gate.await.expect("released");
            Ok(())
        })
    }));
    let notification = fixture
        .manager
        .get_notification(&procedure(), dependencies)
        .expect("declared");
    let leaving = subscribed(&fixture, (&notification, callback(&Heard::default(), ""))).await;
    let mut left = leaving.unregister();
    pending(&mut left).await;
    let heard = Heard::default();
    let mut joining = notification.register(
        "joining".to_owned(),
        callback(&heard, ""),
        &RegistrationOptions::default(),
    );
    pending(&mut joining).await;
    fixture.clock.settle().await;
    assert_eq!(requests(&fixture).len(), 1);
    release.send(()).expect("the last callback waits");
    left.await.expect("left");
    let mut after = notification.register(
        "joining".to_owned(),
        callback(&Heard::default(), ""),
        &RegistrationOptions::default(),
    );
    pending(&mut joining).await;
    pending(&mut after).await;
    fixture.clock.settle().await;
    // the first to register asks for both, the same request, though the other came as soon as the last had left
    assert!(matches!(
        requests(&fixture).as_slice(),
        [_, Envelope::Request { payload, .. }] if payload.as_ref() == b"joining"
    ));
    fixture.transport.deliver(&result(3, b"s"));
    let _registration = joining.await.expect("joined anew");
    let _joined = after.await.expect("joined with it");
    deliver(&fixture, (3, "news"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["news"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_callback_registered_while_the_last_one_is_leaving_hears_nothing_of_the_subscription_left()
 {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let (release, held) = oneshot::channel();
    let gate = Arc::new(Mutex::new(Some(held)));
    let mut dependencies =
        NotificationDependencies::new(RequestDependencies::new(TextCodec, TextCodec), TextCodec);
    dependencies.unsubscribe = Some(Arc::new(move |_, _| {
        let gate = locked(&gate).take().expect("one unsubscription held");
        Box::pin(async move {
            gate.await.expect("released");
            Ok(())
        })
    }));
    let notification = fixture
        .manager
        .get_notification(&procedure(), dependencies)
        .expect("declared");
    let last = subscribed(&fixture, (&notification, callback(&Heard::default(), ""))).await;
    let mut left = last.unregister();
    pending(&mut left).await;
    let mut joining = notification.register(
        "joining".to_owned(),
        callback(&heard, ""),
        &RegistrationOptions::default(),
    );
    pending(&mut joining).await;
    deliver(&fixture, (1, "of the one left"));
    fixture.clock.settle().await;
    release.send(()).expect("the last callback waits");
    left.await.expect("left");
    fixture.clock.settle().await;
    fixture.transport.deliver(&result(3, b"s"));
    let _registration = joining.await.expect("registered anew");
    deliver(&fixture, (3, "news"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["news"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_registration_its_unsubscribe_makes_waits_for_the_last_one_to_leave_then_registers_anew()
{
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let asked = Arc::new(OnceLock::new());
    let made = Arc::new(Mutex::new(Vec::new()));
    let mut dependencies =
        NotificationDependencies::new(RequestDependencies::new(TextCodec, TextCodec), TextCodec);
    let (asking, making) = (Arc::clone(&asked), Arc::clone(&made));
    let again = callback(&heard, "");
    dependencies.unsubscribe = Some(Arc::new(move |_, _| {
        let notification: &News = asking.get().expect("the notification asked for");
        // before it gives its future
        locked(&making).push(notification.register(
            "again".to_owned(),
            Arc::clone(&again),
            &RegistrationOptions::default(),
        ));
        Box::pin(async { Ok(()) })
    }));
    let notification = fixture
        .manager
        .get_notification(&procedure(), dependencies)
        .expect("declared");
    asked.set(notification.clone()).expect("set once");
    let last = subscribed(&fixture, (&notification, callback(&Heard::default(), ""))).await;
    last.unregister().await.expect("left");
    fixture.clock.settle().await;
    assert_eq!(requests(&fixture).len(), 2);
    fixture.transport.deliver(&result(3, b"s"));
    let again = locked(&made).pop().expect("one made");
    let _registration = again.await.expect("registered anew");
    deliver(&fixture, (3, "news"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["news"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn an_unsubscribe_that_throws_as_it_is_called_or_later_fails_the_leave_alone_and_the_next_registration_asks_anew()
 {
    // a panic is its throw (decision 0044)
    let throwing: [(&str, Unsubscribe<String>); 2] = [
        (
            "an unsubscribe panicked: at once",
            Arc::new(|_, _| panic!("at once")),
        ),
        (
            "an unsubscribe panicked: later",
            Arc::new(|_, _| Box::pin(async { panic!("later") })),
        ),
    ];

    for (told, unsubscribe) in throwing {
        let fixture = ClientFixture::new();
        let mut dependencies = NotificationDependencies::new(
            RequestDependencies::new(TextCodec, TextCodec),
            TextCodec,
        );

        dependencies.unsubscribe = Some(unsubscribe);

        let subscribing = fixture
            .manager
            .get_notification(&procedure(), dependencies)
            .expect("declared");
        let joining = notification(&fixture);
        let first = subscribed(&fixture, (&subscribing, callback(&Heard::default(), ""))).await;
        let last = joining
            .register(
                "subscribe".to_owned(),
                callback(&Heard::default(), ""),
                &RegistrationOptions::default(),
            )
            .await
            .expect("joined");

        first.unregister().await.expect("out");

        // the last out is another ask's: it is told what the one that subscribed met
        let refused = last.unregister().await.expect_err("its unsubscribe failed");

        assert_eq!(refused.to_string(), told);
        fixture.clock.settle().await;
        assert!(!fixture.router.has_notification(&joining.as_like()));
        assert_eq!(
            fixture
                .transport
                .envelopes()
                .iter()
                .filter(|envelope| matches!(envelope, Envelope::Cancel { .. }))
                .count(),
            1
        );

        let _again = subscribed(&fixture, (&joining, callback(&Heard::default(), ""))).await;

        assert_eq!(requests(&fixture).len(), 2);
        fixture.router.dispose().await.expect("disposed");
    }
}

#[tokio::test]
async fn a_registration_dropped_while_the_last_one_is_leaving_asks_for_nothing_and_the_next_asks_for_itself()
 {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let (release, held) = oneshot::channel();
    let gate = Arc::new(Mutex::new(Some(held)));
    let mut dependencies =
        NotificationDependencies::new(RequestDependencies::new(TextCodec, TextCodec), TextCodec);
    dependencies.unsubscribe = Some(Arc::new(move |_, _| {
        let gate = locked(&gate).take().expect("one unsubscription held");
        Box::pin(async move {
            gate.await.expect("released");
            Ok(())
        })
    }));
    let notification = fixture
        .manager
        .get_notification(&procedure(), dependencies)
        .expect("declared");
    let last = subscribed(&fixture, (&notification, callback(&Heard::default(), ""))).await;
    let mut left = last.unregister();
    pending(&mut left).await;
    let mut waiting = notification.register(
        "waiting".to_owned(),
        callback(&Heard::default(), ""),
        &RegistrationOptions::default(),
    );
    pending(&mut waiting).await;
    fixture.transport.close_connection();
    fixture.clock.settle().await;
    release.send(()).expect("the last callback waits");
    left.await.expect("left");
    // as soon as the last one left
    let next = notification.register(
        "next".to_owned(),
        callback(&heard, ""),
        &RegistrationOptions::default(),
    );
    fixture.clock.settle().await;
    assert!(matches!(
        requests(&fixture).as_slice(),
        [_, Envelope::Request { payload, .. }] if payload.as_ref() == b"next"
    ));
    assert!(matches!(waiting.await, Err(CallError::Disconnected(_))));
    fixture.transport.deliver(&result(3, b"s"));
    let _registration = next.await.expect("registered anew");
    deliver(&fixture, (3, "news"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["news"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_registration_made_as_its_connection_closes_is_kept_though_the_request_under_way_fails_after()
 {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let made = Arc::new(Mutex::new(Vec::new()));
    let notification = notification(&fixture);
    let (asking, making, again) = (
        notification.clone(),
        Arc::clone(&made),
        callback(&heard, ""),
    );
    fixture.manager.on_dropped(Arc::new(move |_, _| {
        locked(&making).push(asking.register(
            "again".to_owned(),
            Arc::clone(&again),
            &RegistrationOptions::default(),
        ));
    }));
    let mut before = notification.register(
        "s".to_owned(),
        callback(&Heard::default(), ""),
        &RegistrationOptions::default(),
    );
    pending(&mut before).await;
    fixture.clock.settle().await;
    fixture.transport.close_connection();
    assert!(matches!(before.await, Err(CallError::Disconnected(_))));
    fixture.clock.settle().await;
    let last = requests(&fixture).last().expect("a request").call_id();
    fixture.transport.deliver(&result(last, b"ok"));
    let again = locked(&made).pop().expect("one made");
    let _registration = again.await.expect("registered anew");
    deliver(&fixture, (last, "news"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["news"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_registration_made_as_its_notification_is_dropped_asks_anew_whatever_was_under_way() {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let made = Arc::new(Mutex::new(Vec::new()));
    let notification = notification(&fixture);
    let (asking, making, again) = (
        notification.clone(),
        Arc::clone(&made),
        callback(&heard, ""),
    );
    fixture.manager.on_dropped(Arc::new(move |_, _| {
        locked(&making).push(asking.register(
            "again".to_owned(),
            Arc::clone(&again),
            &RegistrationOptions::default(),
        ));
    }));
    let mut before = [(); 2].map(|()| {
        notification.register(
            "s".to_owned(),
            callback(&Heard::default(), ""),
            &RegistrationOptions::default(),
        )
    });
    for registering in &mut before {
        pending(registering).await;
    }
    fixture.clock.settle().await;
    let transport = Arc::clone(&fixture.transport);
    // answered, then ended, in one read
    fixture
        .router
        .owner()
        .run(move |_| {
            transport.deliver(&result(1, b"ok"));
            transport.deliver(&failed(1));
        })
        .await
        .expect("one read");
    // those of before the drop fail with it, and the one after it asks for itself
    for registering in before {
        assert!(matches!(registering.await, Err(CallError::Disconnected(_))));
    }
    fixture.clock.settle().await;
    assert!(matches!(
        requests(&fixture).as_slice(),
        [_, Envelope::Request { payload, .. }] if payload.as_ref() == b"again"
    ));
    fixture.transport.deliver(&result(3, b"ok"));
    let again = locked(&made).pop().expect("one made");
    let _registration = again.await.expect("registered anew");
    deliver(&fixture, (3, "news"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["news"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_drop_told_once_its_notification_is_registered_again_has_the_router_let_go_and_the_next_register_it()
 {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let made = Arc::new(Mutex::new(Vec::new()));
    let notification = notification(&fixture);
    let _first = subscribed(&fixture, (&notification, callback(&Heard::default(), ""))).await;
    let (asking, making, again) = (
        notification.clone(),
        Arc::clone(&made),
        callback(&heard, ""),
    );
    fixture.manager.on_dropped(Arc::new(move |_, _| {
        locked(&making).push(asking.register(
            "again".to_owned(),
            Arc::clone(&again),
            &RegistrationOptions::default(),
        ));
    }));
    // let go of, registered again, and only then told
    fixture
        .router
        .unregister_notification(
            &notification.as_like(),
            &UnregisterNotificationOptions {
                cancel: Some(false),
            },
        )
        .await;
    let mut between = notification.register(
        "between".to_owned(),
        callback(&Heard::default(), ""),
        &RegistrationOptions::default(),
    );
    pending(&mut between).await;
    fixture.clock.settle().await;
    notification.as_like().drop_with(None);
    fixture.transport.deliver(&result(3, b"ok"));
    assert!(matches!(between.await, Err(CallError::Disconnected(_))));
    fixture.clock.settle().await;
    let last = requests(&fixture).last().expect("a request").call_id();
    fixture.transport.deliver(&result(last, b"ok"));
    let again = locked(&made).pop().expect("one made");
    let _registration = again.await.expect("registered anew");
    deliver(&fixture, (last, "news"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["news"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_registration_dropped_as_it_asks_fails_as_disconnected_unless_its_server_refused_it() {
    let router = FakeRouter::client();
    let notification = router
        .manager()
        .get_notification(
            &procedure(),
            NotificationDependencies::new(
                RequestDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("declared");
    // a router's own refusal, for a notification it holds no more
    let refusal = CallError::Refused(ProgrammerError::new(
        "not the notification this router holds",
    ));
    let refused = CallError::Failure(Failure::protocol(
        ProtocolCode::ACCESS_DENIED,
        RouterSide::Server,
    ));

    for (error, is_told, is_disconnected) in [
        (&refusal, true, true),
        // let go of, and not told yet
        (&refusal, false, true),
        (&refused, true, false),
    ] {
        *locked(&router.control().request_error) = Some(error.clone());
        router.control().answering.close();
        let asked = router.calls().requests.len();
        let mut registering = notification.register(
            "s".to_owned(),
            callback(&Heard::default(), ""),
            &RegistrationOptions::default(),
        );
        pending(&mut registering).await;
        crate::testing::patience(Duration::from_secs(10), async {
            while router.calls().requests.len() == asked {
                crate::testing::yield_now().await;
            }
        })
        .await
        .expect("asked");

        if is_told {
            router.drop_all();
        } else {
            router
                .unregister_notification(
                    &notification.as_like(),
                    &UnregisterNotificationOptions::default(),
                )
                .await;
        }

        router.control().answering.open();
        let settled = registering.await.expect_err("dropped as it asked");
        assert_eq!(
            matches!(settled, CallError::Disconnected(_)),
            is_disconnected
        );
        assert_eq!(matches!(settled, CallError::Failure(_)), !is_disconnected);
    }

    // a programmer's error with nothing dropped
    *locked(&router.control().request_error) = Some(refusal);
    let settled = notification
        .register(
            "s".to_owned(),
            callback(&Heard::default(), ""),
            &RegistrationOptions::default(),
        )
        .await;
    assert!(matches!(settled, Err(CallError::Refused(_))));
}

#[tokio::test]
async fn a_second_drop_has_the_next_wait_for_the_registration_it_found_under_way_though_an_older_one_settles_meanwhile()
 {
    let router = FakeRouter::client();
    let heard = Heard::default();
    let notification = router
        .manager()
        .get_notification(
            &procedure(),
            NotificationDependencies::new(
                RequestDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("declared");
    let registering = |payload: &str, heard: &Heard| {
        notification.register(
            payload.to_owned(),
            callback(heard, ""),
            &RegistrationOptions::default(),
        )
    };
    let control = router.control();
    let last = registering("s", &Heard::default())
        .await
        .expect("registered");
    control.unregistering.close();
    let mut leaving = last.unregister();
    pending(&mut leaving).await;
    let mut before = registering("before", &Heard::default());
    pending(&mut before).await;
    notification.as_like().drop_with(None);
    let mut between = registering("between", &Heard::default());
    pending(&mut between).await;
    // each of the two is held by the router, then waits there
    control.subscribing.close();
    control.unregistering.open();
    leaving.await.expect("left");
    router.holding(&procedure()).await;
    router.drop_all();
    control.subscribing.release();
    assert!(matches!(before.await, Err(CallError::Disconnected(_))));
    router.holding(&procedure()).await;
    // the router holds the one between, about to let go of it
    let mut after = registering("after", &heard);
    pending(&mut after).await;
    control.subscribing.open();
    assert!(matches!(between.await, Err(CallError::Disconnected(_))));
    let _registration = after.await.expect("registered anew");
    router.deliver(&procedure(), b"news").await;
    let asked: Vec<_> = router
        .calls()
        .requests
        .into_iter()
        .map(|(_, payload)| payload)
        .collect();
    assert_eq!(asked, ["s", "after"]);
    assert_eq!(*locked(&heard), ["news"]);
}

#[tokio::test]
async fn a_registration_under_way_when_its_notification_is_dropped_fails_with_a_disconnect_error() {
    dropped_registration().await;
}

#[tokio::test]
async fn a_registration_under_way_when_its_notification_is_dropped_fails_with_a_disconnect_exception()
 {
    dropped_registration().await;
}

#[tokio::test]
async fn a_notification_that_came_before_its_subscription_ended_is_heard_by_its_callbacks_alone() {
    for (way, first) in [("ended", "a"), ("replaced", "a"), ("left", "")] {
        let fixture = ClientFixture::new();
        let told = Heard::default();
        let telling = Arc::clone(&told);

        fixture.router.on_error(Arc::new(move |error| {
            locked(&telling).push(error.to_string());
        }));

        let notification = notification(&fixture);
        let (before, after) = (Heard::default(), Heard::default());
        let last = subscribed(&fixture, (&notification, callback(&before, ""))).await;
        let leaving = (way == "left").then(|| last.unregister());

        deliver(&fixture, (1, "a"));

        match way {
            "ended" => fixture.transport.deliver(&failed(1)),
            "replaced" => fixture.transport.replace(),
            _ => {}
        }

        if let Some(leaving) = leaving {
            leaving.await.expect("left");
        }

        fixture.clock.settle().await;

        let _registration = subscribed(&fixture, (&notification, callback(&after, ""))).await;

        deliver(&fixture, (3, "b"));
        fixture.clock.settle().await;
        assert_eq!(locked(&before).concat(), first, "{way}");
        assert_eq!(locked(&after).concat(), "b", "{way}");
        assert_eq!(*locked(&told), Vec::<String>::new(), "{way}");
        fixture.router.dispose().await.expect("disposed");
    }
}

// what the side does today, an open row of docs/support.md: the request goes on the next connection
#[tokio::test]
async fn a_subscribing_request_queued_as_its_connection_is_replaced_fails_as_disconnected() {
    let fixture = ClientFixture::new();
    let notification = notification(&fixture).as_like();

    fixture
        .router
        .register_notification(Arc::clone(&notification))
        .expect("held");

    let options = ResolvedRequestOptions::new(Duration::from_secs(5));
    let mut request = RouterRequest::new(procedure(), &options);

    request.subscribes = Some(Arc::clone(&notification));

    // before any turn: the request's own comes first, and the replacement's behind it
    let asking = fixture
        .router
        .request(Bytes::new(), request)
        .expect("asked");

    fixture.transport.replace();
    fixture.clock.settle().await;
    assert!(matches!(asking.await, Err(CallError::Disconnected(_))));
    assert_eq!(fixture.transport.calls(), [(EnvelopeKind::Request, 1)]);
    assert!(!fixture.router.has_notification(&notification));
    fixture.router.dispose().await.expect("disposed");
}

// what the side does today, an open row of docs/support.md: held as it is registered, on its caller's
// thread, it goes with the connection its router has yet to let go of
#[tokio::test]
async fn a_notification_registered_before_its_router_took_a_replaced_connection_is_dropped_with_it()
{
    let fixture = ClientFixture::new();
    let notification = notification(&fixture).as_like();

    fixture.transport.replace();
    fixture
        .router
        .register_notification(Arc::clone(&notification))
        .expect("held");

    let options = ResolvedRequestOptions::new(Duration::from_secs(5));
    let mut request = RouterRequest::new(procedure(), &options);

    request.subscribes = Some(Arc::clone(&notification));

    let asking = fixture
        .router
        .request(Bytes::new(), request)
        .expect("asked");

    fixture.clock.settle().await;
    assert!(matches!(asking.await, Err(CallError::Disconnected(_))));
    assert_eq!(fixture.transport.calls(), []);
    assert!(!fixture.router.has_notification(&notification));
    fixture.router.dispose().await.expect("disposed");
}

// debugging 9.7: one race with a close, whether its router let go of the notification or not
#[tokio::test]
async fn a_subscribing_call_whose_connection_closes_before_its_turn_fails_and_counts_as_closed() {
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry");
    let fixture = ClientFixture::with(&RouterClientOptions {
        metrics_registry: Some(registry.clone()),
        ..RouterClientOptions::default()
    });
    let notification = notification(&fixture).as_like();

    fixture
        .router
        .register_notification(Arc::clone(&notification))
        .expect("held");
    fixture.transport.ready_as(ReadyState::Closed);
    // its router lets go of what it holds in the turn before the request's
    fixture.transport.close_connection();

    let options = ResolvedRequestOptions::new(Duration::from_secs(5));
    let mut request = RouterRequest::new(procedure(), &options);

    request.subscribes = Some(Arc::clone(&notification));

    let asking = fixture
        .router
        .request(Bytes::new(), request)
        .expect("asked");

    fixture.clock.settle().await;
    assert!(matches!(asking.await, Err(CallError::Disconnected(_))));
    assert_eq!(fixture.transport.calls(), []);

    let handled: Vec<_> = registry
        .exposition()
        .text
        .lines()
        .filter(|line| line.starts_with("bead_client_call_handled_total{") && !line.ends_with(" 0"))
        .map(str::to_owned)
        .collect();

    assert!(
        matches!(handled.as_slice(), [line] if line.contains("error_type=\"closed\"") && line.ends_with(" 1")),
        "{handled:?}"
    );
    fixture.router.dispose().await.expect("disposed");
}

// debugging 9.3: its router does not hold it as the call is made, and no connection closed
#[tokio::test]
async fn a_subscribing_call_made_once_its_notification_was_let_go_of_by_hand_is_refused_as_a_programmers_error_and_counts_nothing()
 {
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry");
    let fixture = ClientFixture::with(&RouterClientOptions {
        metrics_registry: Some(registry.clone()),
        ..RouterClientOptions::default()
    });
    let notification = notification(&fixture).as_like();

    fixture
        .router
        .register_notification(Arc::clone(&notification))
        .expect("held");
    // not waited for: it is let go of as it is asked
    drop(
        fixture
            .router
            .unregister_notification(&notification, &UnregisterNotificationOptions::default()),
    );

    let options = ResolvedRequestOptions::new(Duration::from_secs(5));
    let mut request = RouterRequest::new(procedure(), &options);

    request.subscribes = Some(Arc::clone(&notification));
    let _refused = fixture
        .router
        .request(Bytes::new(), request)
        .expect_err("not held as it is made");
    fixture.clock.settle().await;
    assert_eq!(fixture.transport.calls(), []);
    assert!(
        !registry.exposition().text.lines().any(|line| line
            .starts_with("bead_client_call_started_total{")
            && !line.ends_with(" 0"))
    );
    fixture.router.dispose().await.expect("disposed");
}

// what the side does today, an open row of docs/support.md: a leave takes effect as it is asked
#[tokio::test]
async fn a_subscribing_call_whose_notification_is_let_go_of_by_hand_right_behind_it_fails_as_disconnected_and_sends_nothing()
 {
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default()).expect("a registry");
    let fixture = ClientFixture::with(&RouterClientOptions {
        metrics_registry: Some(registry.clone()),
        ..RouterClientOptions::default()
    });
    let notification = notification(&fixture).as_like();

    fixture
        .router
        .register_notification(Arc::clone(&notification))
        .expect("held");

    let options = ResolvedRequestOptions::new(Duration::from_secs(5));
    let mut request = RouterRequest::new(procedure(), &options);

    request.subscribes = Some(Arc::clone(&notification));

    let asking = fixture
        .router
        .request(Bytes::new(), request)
        .expect("asked");

    drop(
        fixture
            .router
            .unregister_notification(&notification, &UnregisterNotificationOptions::default()),
    );
    fixture.clock.settle().await;
    assert!(matches!(asking.await, Err(CallError::Disconnected(_))));
    assert_eq!(fixture.transport.calls(), []);

    let handled: Vec<_> = registry
        .exposition()
        .text
        .lines()
        .filter(|line| line.starts_with("bead_client_call_handled_total{") && !line.ends_with(" 0"))
        .map(str::to_owned)
        .collect();

    assert!(
        matches!(handled.as_slice(), [line] if line.contains("error_type=\"closed\"") && line.ends_with(" 1")),
        "{handled:?}"
    );
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_registration_whose_connection_is_replaced_as_it_asks_opens_no_subscription_on_the_next()
{
    let fixture = ClientFixture::new();
    let transport = Arc::clone(&fixture.transport);
    let mut dependencies =
        NotificationDependencies::new(RequestDependencies::new(TextCodec, TextCodec), TextCodec);

    // ! its replacement waits for its turn, and the request's comes behind it
    dependencies.validate = Some(Arc::new(move |_, _| {
        transport.replace();

        Ok(Judged::default())
    }));

    let notification = fixture
        .manager
        .get_notification(&procedure(), dependencies)
        .expect("declared");
    let registering = notification.register(
        "s".to_owned(),
        callback(&Heard::default(), ""),
        &RegistrationOptions::default(),
    );

    fixture.clock.settle().await;
    assert_eq!(fixture.transport.calls(), []);
    assert!(matches!(registering.await, Err(CallError::Disconnected(_))));
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_callback_that_joins_a_subscription_made_by_hand_hears_it_though_the_one_before_was_left_or_refused()
 {
    for way in ["left", "refused"] {
        let fixture = ClientFixture::new();
        let heard = Heard::default();
        let notification = notification(&fixture);

        if way == "left" {
            let last = subscribed(&fixture, (&notification, callback(&Heard::default(), ""))).await;

            last.unregister().await.expect("left");
        } else {
            let registering = notification.register(
                "s".to_owned(),
                callback(&Heard::default(), ""),
                &RegistrationOptions::default(),
            );

            fixture.clock.settle().await;
            fixture.transport.deliver(&failed(1));
            assert!(matches!(registering.await, Err(CallError::Failure(_))));
        }

        fixture
            .router
            .register_notification(notification.as_like())
            .expect("held");

        let options = ResolvedRequestOptions::new(Duration::from_secs(5));
        let mut request = RouterRequest::new(procedure(), &options);

        request.subscribes = Some(notification.as_like());

        let asking = fixture
            .router
            .request(Bytes::new(), request)
            .expect("asked");

        fixture.clock.settle().await;
        fixture.transport.deliver(&result(3, b"s"));
        asking.await.expect("answered");

        // what was asked for by hand is not known to the notification
        for before in ["s", "subscribe"] {
            let refused = notification
                .register(
                    before.to_owned(),
                    callback(&Heard::default(), ""),
                    &RegistrationOptions::default(),
                )
                .await;

            assert!(matches!(refused, Err(CallError::DifferentRequest(_))));
        }

        let _registration = notification
            .register(
                "joining".to_owned(),
                callback(&heard, ""),
                &RegistrationOptions::default().join_existing(true),
            )
            .await
            .expect("joined");

        deliver(&fixture, (3, "a"));
        fixture.clock.settle().await;
        assert_eq!(*locked(&heard), ["a"], "{way}");
        fixture.router.dispose().await.expect("disposed");
    }
}

#[tokio::test]
async fn a_notification_that_came_between_an_answer_and_an_end_is_heard_though_its_registration_fails()
 {
    for way in ["ended", "replaced", "unread"] {
        let fixture = ClientFixture::new();
        let heard = Heard::default();
        let registering = notification(&fixture).register(
            "s".to_owned(),
            callback(&heard, ""),
            &RegistrationOptions::default(),
        );

        fixture.clock.settle().await;
        // before any turn, so its registration learns of its answer once its subscription ended. No
        // UTF-8, which its copy does not read, its registration ends it
        fixture
            .transport
            .deliver(&result(1, if way == "unread" { &[0xff] } else { b"s" }));
        deliver(&fixture, (1, "a"));

        if way == "ended" {
            fixture.transport.deliver(&failed(1));
        } else if way == "replaced" {
            fixture.transport.replace();
        }

        let outcome = registering.await;

        assert!(
            if way == "unread" {
                matches!(outcome, Err(CallError::Failure(_)))
            } else {
                matches!(outcome, Err(CallError::Disconnected(_)))
            },
            "{way}"
        );
        assert_eq!(*locked(&heard), ["a"], "{way}");
        fixture.router.dispose().await.expect("disposed");
    }
}
