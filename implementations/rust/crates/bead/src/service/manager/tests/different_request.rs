//! A registration whose request differs from the one that subscribed: refused, or joined when it asks.

use core::time::Duration;
use std::sync::{Arc, Mutex};

use bytes::Bytes;

use super::notification_endings::failed;
use super::notifications::{
    Heard, News, callback, deliver, notification, pending, procedure, requests, result,
};
use super::{ClientFixture, locked};
use crate::RequestDependencies;
use crate::envelope::Envelope;
use crate::envelope::payloads::{CodecRefusal, PayloadCodec};
use crate::failures::errors::CallError;
use crate::router::client::UnregisterNotificationOptions;
use crate::service::manager::{
    NotificationDependencies, NotificationRegistration, RegistrationOptions,
};

type Registering = crate::router::types::BoxFuture<Result<NotificationRegistration, CallError>>;

// made at once, and its outcome waited on no longer than a test bears
fn within(registering: Registering) -> Registering {
    Box::pin(async {
        crate::testing::patience(Duration::from_secs(10), registering)
            .await
            .expect("settled")
    })
}

fn ask(news: &News, (text, heard): (&str, &Heard)) -> Registering {
    within(news.register(
        text.to_owned(),
        callback(heard, &format!("{text} ")),
        &RegistrationOptions::default(),
    ))
}

fn join(news: &News, (text, heard): (&str, &Heard)) -> Registering {
    within(news.register(
        text.to_owned(),
        callback(heard, &format!("{text} joins ")),
        &RegistrationOptions::default().join_existing(true),
    ))
}

async fn answered(
    fixture: &ClientFixture,
    mut registering: Registering,
) -> NotificationRegistration {
    pending(&mut registering).await;
    fixture.clock.settle().await;

    let call_id = requests(fixture).last().expect("a request").call_id();

    fixture.transport.deliver(&result(call_id, b"subscribed"));
    registering.await.expect("subscribed")
}

// asks for `4` as its callback is let go of, which is as its notification is dropped
struct AsDropped {
    news: News,
    heard: Heard,
    made: Arc<Mutex<Option<Registering>>>,
}

impl Drop for AsDropped {
    fn drop(&mut self) {
        *locked(&self.made) = Some(ask(&self.news, ("4", &self.heard)));
    }
}

fn sent(fixture: &ClientFixture) -> Vec<Bytes> {
    requests(fixture)
        .into_iter()
        .filter_map(|envelope| {
            let Envelope::Request { payload, .. } = envelope else {
                return None;
            };

            Some(payload)
        })
        .collect()
}

fn is_refused(outcome: Result<NotificationRegistration, CallError>) -> bool {
    matches!(outcome, Err(CallError::DifferentRequest(error)) if error.procedure().procedure_name == "echo")
}

#[tokio::test]
async fn a_registration_whose_request_differs_is_refused_under_way_or_held_and_the_subscription_goes_on()
 {
    let fixture = ClientFixture::new();
    let news = notification(&fixture);
    let heard: Heard = Arc::new(Mutex::default());
    let mut first = ask(&news, ("1", &heard));

    pending(&mut first).await;

    let Err(CallError::DifferentRequest(refused)) = ask(&news, ("2", &heard)).await else {
        panic!("refused under way");
    };

    assert_eq!(refused.procedure(), news.procedure());
    assert_eq!(
        refused.to_string(),
        "echo is subscribed, or being subscribed, and not by this request: leave that subscription \
         first, or join it as it is"
    );

    let held = answered(&fixture, first).await;

    assert!(is_refused(ask(&news, ("2", &heard)).await), "held");

    let also = ask(&news, ("1", &heard)).await.expect("joined");

    deliver(&fixture, (1, "news"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["1 news", "1 news"]);
    assert_eq!(sent(&fixture), ["1"]);
    drop((held, also));
}

#[tokio::test]
async fn a_registration_that_joins_the_existing_one_hears_what_another_request_asked_for_and_asks_for_itself_with_none()
 {
    let fixture = ClientFixture::new();
    let news = notification(&fixture);
    let heard: Heard = Arc::new(Mutex::default());
    let one = answered(&fixture, join(&news, ("1", &heard))).await;
    let two = join(&news, ("2", &heard)).await.expect("joined");

    deliver(&fixture, (1, "news"));
    fixture.clock.settle().await;
    one.unregister().await.expect("taken away");
    assert!(
        is_refused(ask(&news, ("2", &heard)).await),
        "by the first's"
    );
    ask(&news, ("1", &heard)).await.expect("joined");
    assert_eq!(*locked(&heard), ["1 joins news", "2 joins news"]);
    assert_eq!(sent(&fixture), ["1"]);
    drop(two);
}

#[tokio::test]
async fn a_different_request_opens_its_own_as_the_last_callback_leaves_after_a_drop_and_once_the_first_failed()
 {
    let fixture = ClientFixture::new();
    let news = notification(&fixture);
    let heard: Heard = Arc::new(Mutex::default());
    let one = answered(&fixture, ask(&news, ("1", &heard))).await;
    let left = one.unregister();
    let two = ask(&news, ("2", &heard));

    assert!(is_refused(ask(&news, ("1", &heard)).await), "by the next's");
    left.await.expect("left");
    drop(answered(&fixture, two).await);
    fixture.transport.close_connection();
    fixture.clock.settle().await;

    // dropped while its request is in flight: what fails late takes nothing from the one after it
    let made = Arc::new(Mutex::new(None));
    let as_dropped = AsDropped {
        news: notification(&fixture),
        heard: Arc::clone(&heard),
        made: Arc::clone(&made),
    };
    let mut three = within(news.register(
        "3".to_owned(),
        Arc::new(move |_| {
            let _: &AsDropped = &as_dropped;

            Box::pin(async { Ok(()) })
        }),
        &RegistrationOptions::default(),
    ));

    pending(&mut three).await;
    fixture.clock.settle().await;
    fixture.transport.close_connection();
    fixture.clock.settle().await;

    let four = locked(&made).take().expect("asked for as three dropped");

    assert!(three.await.is_err(), "dropped");
    assert!(
        is_refused(ask(&news, ("3", &heard)).await),
        "by the one after the drop"
    );

    let held = answered(&fixture, four).await;
    let also = ask(&news, ("4", &heard)).await.expect("joined");

    held.unregister().await.expect("taken away");
    also.unregister().await.expect("left");

    // one whose request its server refuses
    let mut five = ask(&news, ("5", &heard));

    pending(&mut five).await;
    fixture.clock.settle().await;

    let same = ask(&news, ("5", &heard));
    let called = requests(&fixture).last().expect("a request").call_id();

    fixture.transport.deliver(&failed(called));
    assert!(matches!(five.await, Err(CallError::Failure(_))));
    assert!(
        matches!(same.await, Err(CallError::Failure(_))),
        "as the one it joined"
    );
    drop(answered(&fixture, ask(&news, ("6", &heard))).await);
    assert_eq!(sent(&fixture), ["1", "2", "3", "4", "5", "6"]);
}

#[tokio::test]
async fn a_different_request_made_as_the_first_is_cancelled_is_refused_until_that_one_has_settled()
{
    let fixture = ClientFixture::new();
    let news = notification(&fixture);
    let heard: Heard = Arc::new(Mutex::default());
    let signal = tokio_util::sync::CancellationToken::new();
    let mut first = news.register(
        "1".to_owned(),
        callback(&heard, "1 "),
        &RegistrationOptions::default().signal(signal.clone()),
    );

    pending(&mut first).await;
    fixture.clock.settle().await;
    signal.cancel();
    // cancelled, and its call not settled yet
    assert!(is_refused(ask(&news, ("2", &heard)).await));
    assert!(matches!(first.await, Err(CallError::Cancelled(_))));
    drop(answered(&fixture, ask(&news, ("2", &heard))).await);
    assert_eq!(sent(&fixture), ["1", "2"]);
}

#[tokio::test]
async fn callbacks_of_a_notification_let_go_of_by_hand_hear_nothing_of_what_a_different_request_asks_for()
 {
    let fixture = ClientFixture::new();
    let news = notification(&fixture);
    let heard: Heard = Arc::new(Mutex::default());
    let first = answered(&fixture, ask(&news, ("1", &heard))).await;

    fixture
        .router
        .unregister_notification(&news.as_like(), &UnregisterNotificationOptions::default())
        .await;

    let second = answered(&fixture, ask(&news, ("2", &heard))).await;
    let call_id = requests(&fixture).last().expect("a request").call_id();

    // each callback is called in the order it registered, the first ahead of the one that hears
    deliver(&fixture, (call_id, "news"));
    fixture.clock.settle().await;
    first.unregister().await.expect("nothing left to take away");
    deliver(&fixture, (call_id, "more"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["2 news", "2 more"]);
    assert_eq!(sent(&fixture), ["1", "2"]);
    drop(second);
}

#[tokio::test]
async fn one_that_does_not_write_is_refused_by_its_own_error_and_one_held_by_hand_is_joined_when_asked()
 {
    let fixture = ClientFixture::new();
    let news = notification(&fixture);
    let heard: Heard = Arc::new(Mutex::default());
    let unwriting = || {
        fixture
            .manager
            .get_notification(
                &procedure(),
                NotificationDependencies::new(
                    RequestDependencies::new(Unwriting, Unwriting),
                    Unwriting,
                ),
            )
            .expect("declared")
            .register(
                "1".to_owned(),
                callback(&heard, "other "),
                &RegistrationOptions::default(),
            )
    };
    let held = answered(&fixture, ask(&news, ("1", &heard))).await;

    assert!(
        matches!(unwriting().await, Err(CallError::Other(reason)) if reason.to_string().contains("does not write"))
    );
    drop(held);

    // held by hand, its request is not known, whatever subscribed before
    fixture.transport.close_connection();
    fixture.clock.settle().await;
    fixture
        .router
        .register_notification(news.as_like())
        .expect("held by hand");
    assert!(is_refused(ask(&news, ("1", &heard)).await));
    join(&news, ("1", &heard)).await.expect("joined");
    assert_eq!(sent(&fixture), ["1"]);
}

// text, by a codec that writes nothing
#[derive(Debug)]
struct Unwriting;

impl PayloadCodec for Unwriting {
    type Value = String;

    fn encoding(&self) -> &'static str {
        "unwriting"
    }

    fn encode(&self, _value: &String) -> Result<Bytes, CodecRefusal> {
        Err(CodecRefusal::new("does not write"))
    }

    fn decode(&self, payload: &Bytes) -> Result<String, CodecRefusal> {
        crate::envelope::payloads::TextCodec.decode(payload)
    }
}
