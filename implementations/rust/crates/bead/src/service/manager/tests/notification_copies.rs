//! A notification asked for again by another copy of its messages: one subscription, each callback
//! hearing what its own copy reads.

use core::fmt;
use core::marker::PhantomData;
use core::num::NonZeroU16;
use core::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::notifications::{Heard, callback, deliver, pending, procedure, requests, result};
use super::{ClientFixture, locked};
use crate::RequestDependencies;
use crate::debug::DebugType;
use crate::envelope::Envelope;
use crate::envelope::constants::ProtocolCode;
use crate::envelope::payloads::{CodecRefusal, PayloadCodec, TextCodec};
use crate::failures::errors::{CallError, ProgrammerError};
use crate::failures::violations::Judged;
use crate::router::types::RouterError;
use crate::service::manager::{
    Notification, NotificationCallback, NotificationDependencies, NotificationRegistration,
    RegistrationOptions, Unsubscribe, Validate,
};

const TICK: &str = "test.Tick";

// a message's value of a second copy, another type of the same payload
#[derive(Debug, Clone, PartialEq, Eq)]
struct Copied(String);

impl From<String> for Copied {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl AsRef<str> for Copied {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

// a codec that names its message as a generated one's does, and counts what it reads
struct MessageCopy<T> {
    message: &'static str,
    // which schema of its message it reads and writes by, one type serving several
    schema: u8,
    read: Arc<AtomicUsize>,
    refusal: Arc<Mutex<Option<&'static str>>>,
    of: PhantomData<fn() -> T>,
}

impl<T> MessageCopy<T> {
    fn of(message: &'static str) -> Self {
        Self {
            message,
            schema: 1,
            read: Arc::default(),
            refusal: Arc::default(),
            of: PhantomData,
        }
    }

    fn read(&self) -> usize {
        self.read.load(Ordering::SeqCst)
    }
}

impl<T> Clone for MessageCopy<T> {
    fn clone(&self) -> Self {
        Self {
            message: self.message,
            schema: self.schema,
            read: Arc::clone(&self.read),
            refusal: Arc::clone(&self.refusal),
            of: PhantomData,
        }
    }
}

impl<T> fmt::Debug for MessageCopy<T> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_tuple("MessageCopy")
            .field(&self.message)
            .finish()
    }
}

impl<T: From<String> + AsRef<str> + Send + 'static> PayloadCodec for MessageCopy<T> {
    type Value = T;

    fn decode(&self, bytes: &Bytes) -> Result<T, CodecRefusal> {
        self.read.fetch_add(1, Ordering::SeqCst);

        if let Some(reason) = *locked(&self.refusal) {
            return Err(CodecRefusal::new(reason));
        }

        TextCodec.decode(bytes).map(T::from)
    }

    fn encode(&self, value: &T) -> Result<Bytes, CodecRefusal> {
        TextCodec.encode(&value.as_ref().to_owned())
    }

    fn encoding(&self) -> &'static str {
        "proto"
    }

    fn message(&self) -> Option<&str> {
        Some(self.message)
    }

    fn is_same_codec(&self, other: &Self) -> bool {
        self.schema == other.schema
    }
}

type Asked<T> = Notification<MessageCopy<T>, MessageCopy<T>, MessageCopy<T>>;

struct Asking<'copy, T> {
    copy: &'copy MessageCopy<T>,
    rules: Option<(Validate<T>, bool)>,
    unsubscribe: Option<Unsubscribe<T>>,
    window: Option<u64>,
}

impl<'copy, T> Asking<'copy, T> {
    fn by(copy: &'copy MessageCopy<T>) -> Self {
        Self {
            copy,
            rules: None,
            unsubscribe: None,
            window: None,
        }
    }
}

fn asked<T>(fixture: &ClientFixture, asking: Asking<'_, T>) -> Result<Asked<T>, ProgrammerError>
where
    T: From<String> + AsRef<str> + Clone + fmt::Debug + Send + Sync + 'static,
{
    let mut dependencies = NotificationDependencies::new(
        RequestDependencies::new(asking.copy.clone(), asking.copy.clone()),
        asking.copy.clone(),
    );

    if let Some((validate, fail_fast)) = asking.rules {
        dependencies.validate = Some(validate);
        dependencies.fail_fast = fail_fast;
    }

    dependencies.unsubscribe = asking.unsubscribe;
    dependencies.window = asking.window;

    fixture.manager.get_notification(&procedure(), dependencies)
}

fn hearing(heard: &Heard, label: &str) -> NotificationCallback<Copied> {
    let calling = callback(heard, label);

    Arc::new(move |copied| calling(copied.0))
}

// the first registration of a copy, its request answered
async fn subscribed<T>(
    fixture: &ClientFixture,
    (notification, callback): (&Asked<T>, NotificationCallback<T>),
) -> NotificationRegistration
where
    T: From<String> + AsRef<str> + Clone + fmt::Debug + Send + Sync + 'static,
{
    let mut registering = notification.register(
        T::from("subscribe".to_owned()),
        callback,
        &RegistrationOptions::default(),
    );

    pending(&mut registering).await;
    fixture.clock.settle().await;

    let call_id = requests(fixture).last().expect("a request").call_id();

    fixture.transport.deliver(&result(call_id, b"subscribed"));
    registering.await.expect("subscribed")
}

async fn joined<T>(
    (notification, callback): (&Asked<T>, NotificationCallback<T>),
) -> NotificationRegistration
where
    T: From<String> + AsRef<str> + Clone + fmt::Debug + Send + Sync + 'static,
{
    notification
        .register(
            T::from("subscribe".to_owned()),
            callback,
            &RegistrationOptions::default(),
        )
        .await
        .expect("registered")
}

fn cancels(fixture: &ClientFixture) -> usize {
    fixture
        .transport
        .envelopes()
        .iter()
        .filter(|envelope| matches!(envelope, Envelope::Cancel { .. }))
        .count()
}

#[tokio::test]
async fn a_notification_asked_for_by_another_copy_of_its_message_is_given_typed_by_it_and_by_another_message_refused()
 {
    let fixture = ClientFixture::new();
    let (one, two) = (
        MessageCopy::<String>::of(TICK),
        MessageCopy::<Copied>::of(TICK),
    );
    let first = asked(&fixture, Asking::by(&one)).expect("declared");
    let second = asked(&fixture, Asking::by(&two)).expect("its other copy");

    assert!(
        Arc::ptr_eq(&first.as_like(), &second.as_like()),
        "one to its router"
    );

    // the same types of another message, two copies of it, then a codec that names none
    let refused = [
        asked(
            &fixture,
            Asking::by(&MessageCopy::<String>::of("test.Tock")),
        )
        .err(),
        asked(
            &fixture,
            Asking::by(&MessageCopy::<Copied>::of("test.Tock")),
        )
        .err(),
        fixture
            .manager
            .get_notification(
                &procedure(),
                NotificationDependencies::new(
                    RequestDependencies::new(TextCodec, TextCodec),
                    TextCodec,
                ),
            )
            .err(),
    ];

    for error in refused {
        assert_eq!(
            error.expect("refused").message(),
            "2/1 is already a notification of other payloads"
        );
    }

    let windowed = asked(
        &fixture,
        Asking {
            window: Some(1),
            ..Asking::by(&two)
        },
    );

    assert_eq!(
        windowed.expect_err("another window").message(),
        "2/1 is already a notification with no window, not window 1"
    );
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn one_codec_type_of_two_schemas_of_a_message_is_two_copies_and_of_one_schema_is_one() {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let one = MessageCopy::<String>::of(TICK);
    let again = MessageCopy::<String>::of(TICK);
    let mut two = MessageCopy::<String>::of(TICK);

    two.schema = 2;

    let first = asked(&fixture, Asking::by(&one)).expect("declared");
    let same = asked(&fixture, Asking::by(&again)).expect("the same copy");
    let other = asked(&fixture, Asking::by(&two)).expect("its other copy");
    let _registered = subscribed(&fixture, (&other, callback(&heard, "b "))).await;
    let _then = joined((&first, callback(&heard, "a "))).await;
    let _also = joined((&same, callback(&heard, "a again "))).await;

    deliver(&fixture, (1, "1"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["b 1", "a 1", "a again 1"]);
    // the answer of its request is read by the copy that asked
    assert_eq!((one.read(), again.read(), two.read()), (1, 0, 2));
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_notification_asked_for_again_by_the_same_codecs_goes_by_the_rules_and_the_unsubscribe_of_its_own_ask_and_is_read_once()
 {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let left = Heard::default();
    let judged = Arc::new(Mutex::new(Vec::new()));
    let (one, two) = (
        MessageCopy::<String>::of(TICK),
        MessageCopy::<Copied>::of(TICK),
    );
    let leaving = |name: &'static str| -> Option<Unsubscribe<String>> {
        let telling = Arc::clone(&left);

        Some(Arc::new(move |call_id, answer| {
            locked(&telling).push(format!("{name} {call_id} {answer}"));
            Box::pin(async { Ok(()) })
        }))
    };
    let ruled = |fail_fast| -> Option<(Validate<String>, bool)> {
        let judging = Arc::clone(&judged);

        Some((
            Arc::new(move |_, options| {
                locked(&judging).push(options.fail_fast);
                Ok(Judged::default())
            }),
            fail_fast,
        ))
    };
    let asked_again = |(name, rules)| {
        asked(
            &fixture,
            Asking {
                rules,
                unsubscribe: leaving(name),
                ..Asking::by(&one)
            },
        )
        .expect("a handle of its copy")
    };
    let first = asked_again(("the first", None));
    let again = asked_again(("again", ruled(false)));
    let failing_fast = asked_again(("its own", ruled(true)));
    let second = asked(&fixture, Asking::by(&two)).expect("its other copy");
    let registered = subscribed(&fixture, (&failing_fast, callback(&heard, "failing fast "))).await;
    let also = joined((&first, callback(&heard, "first "))).await;
    let alike = joined((&again, callback(&heard, "again "))).await;
    let alongside = joined((&second, hearing(&heard, "second "))).await;

    // the one that asks is judged, by its own rules, and none that joins it
    assert_eq!(*locked(&judged), [Some(true)]);

    deliver(&fixture, (1, "1"));
    fixture.clock.settle().await;
    assert_eq!(
        *locked(&heard),
        ["failing fast 1", "first 1", "again 1", "second 1"]
    );
    // the answer of its request too, by the first of them
    assert_eq!((one.read(), two.read()), (2, 1));

    // the one that asked is out first: what it was given leaves all the same, by its call and its
    // answer
    for registration in [registered, also, alike, alongside] {
        assert!(locked(&left).is_empty());
        registration.unregister().await.expect("out");
    }

    assert_eq!(*locked(&left), ["its own 1 subscribed"]);

    // the next subscription goes by the ask of the one that makes it
    let registered = subscribed(&fixture, (&again, callback(&heard, ""))).await;
    let call_id = requests(&fixture).last().expect("its request").call_id();

    registered.unregister().await.expect("out");
    assert_eq!(*locked(&judged), [Some(true), Some(false)]);
    assert_eq!(
        *locked(&left),
        [
            "its own 1 subscribed".to_owned(),
            format!("again {call_id} subscribed")
        ]
    );
    assert_eq!(cancels(&fixture), 0);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_codec_of_a_message_is_told_by_its_name_in_an_arc_too() {
    let fixture = ClientFixture::new();
    let in_an_arc = |message| {
        let codec = Arc::new(MessageCopy::<Copied>::of(message));

        fixture.manager.get_notification(
            &procedure(),
            NotificationDependencies::new(
                RequestDependencies::new(Arc::clone(&codec), Arc::clone(&codec)),
                codec,
            ),
        )
    };

    asked(&fixture, Asking::by(&MessageCopy::<String>::of(TICK))).expect("declared");
    in_an_arc(TICK).expect("its other copy");
    assert_eq!(
        in_an_arc("test.Tock")
            .expect_err("another message")
            .message(),
        "2/1 is already a notification of other payloads"
    );
    fixture.router.dispose().await.expect("disposed");
}

// text in a form an application gives it, a word in front, which refuses another's and counts what it
// reads: a codec as an application writes one, which names no message
#[derive(Debug, Clone)]
struct Formed {
    form: &'static str,
    read: Arc<AtomicUsize>,
}

impl Formed {
    fn of(form: &'static str) -> Self {
        Self {
            form,
            read: Arc::default(),
        }
    }
}

impl PayloadCodec for Formed {
    type Value = String;

    fn decode(&self, bytes: &Bytes) -> Result<String, CodecRefusal> {
        self.read.fetch_add(1, Ordering::SeqCst);

        TextCodec
            .decode(bytes)?
            .strip_prefix(self.form)
            .map(str::to_owned)
            .ok_or_else(|| CodecRefusal::new(format!("not {}", self.form)))
    }

    fn encode(&self, value: &String) -> Result<Bytes, CodecRefusal> {
        TextCodec.encode(&format!("{}{value}", self.form))
    }

    fn encoding(&self) -> &'static str {
        self.form
    }
}

// one that holds nothing, of the same value
#[derive(Debug)]
struct Lettered;

static LETTERED: AtomicUsize = AtomicUsize::new(0);

impl PayloadCodec for Lettered {
    type Value = String;

    fn decode(&self, bytes: &Bytes) -> Result<String, CodecRefusal> {
        LETTERED.fetch_add(1, Ordering::SeqCst);
        TextCodec.decode(bytes)
    }

    fn encode(&self, value: &String) -> Result<Bytes, CodecRefusal> {
        TextCodec.encode(value)
    }

    fn encoding(&self) -> &'static str {
        "text"
    }
}

// the notification asked for by an application's codec: `written` gives one for each payload
fn written_by<C: PayloadCodec<Value = String>>(
    fixture: &ClientFixture,
    written: impl Fn() -> C,
) -> Notification<C, C, C> {
    fixture
        .manager
        .get_notification(
            &procedure(),
            NotificationDependencies::new(
                RequestDependencies::new(written(), written()),
                written(),
            ),
        )
        .expect("a copy of its own")
}

// a registration by `notification`, joining what there is whatever form asked for it; a request it
// sends is answered with what it asked
async fn registered_by<C: PayloadCodec<Value = String>>(
    fixture: &ClientFixture,
    (notification, heard): (&Notification<C, C, C>, NotificationCallback<String>),
) -> NotificationRegistration {
    let asked = requests(fixture).len();
    let options = RegistrationOptions::default().join_existing(true);
    let registering = notification.register("news".to_owned(), heard, &options);

    fixture.clock.settle().await;

    for request in requests(fixture).iter().skip(asked) {
        if let Envelope::Request { payload, .. } = request {
            fixture
                .transport
                .deliver(&result(request.call_id(), payload));
        }
    }

    registering.await.expect("registered")
}

// what the router reports from now on, each failure's code and detail
fn failures_of(fixture: &ClientFixture) -> Arc<Mutex<Vec<(NonZeroU16, String)>>> {
    let reported = Arc::new(Mutex::new(Vec::new()));
    let reporting = Arc::clone(&reported);

    fixture.router.on_error(Arc::new(move |error| {
        if let RouterError::Failure(failure) = error {
            locked(&reporting).push((failure.code(), failure.detail().to_owned()));
        }
    }));

    reported
}

// what each request that went holds, in their order
fn written(fixture: &ClientFixture) -> Vec<Bytes> {
    requests(fixture)
        .into_iter()
        .filter_map(|request| {
            let Envelope::Request { payload, .. } = request else {
                return None;
            };

            Some(payload)
        })
        .collect()
}

#[tokio::test]
async fn each_of_two_codecs_an_application_wrote_asks_and_hears_by_itself_and_one_that_does_not_read_the_form_asked_for_is_reported()
 {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let reported = failures_of(&fixture);
    let first = written_by(&fixture, || Formed::of("v1 "));
    let second = written_by(&fixture, || Formed::of("v2 "));
    let subscribing = (&second, callback(&heard, "second "));
    let _registered = registered_by(&fixture, subscribing).await;
    let _joined = registered_by(&fixture, (&first, callback(&heard, "first "))).await;

    // the one that subscribes writes its own request, and reads its answer
    assert_eq!(written(&fixture), ["v2 news"]);

    // a server notifies in the form it was asked in: one that joined and does not read it hears nothing
    deliver(&fixture, (1, "v2 flash"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["second flash"]);
    assert_eq!(
        *locked(&reported),
        [(
            ProtocolCode::PAYLOAD_UNDECODABLE.get(),
            "not v1 ".to_owned()
        )]
    );
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_copy_whose_codec_does_not_read_the_form_asked_for_hears_nothing_until_the_subscription_ends_also_once_the_one_that_asked_has_left()
 {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let reported = failures_of(&fixture);
    let first = written_by(&fixture, || Formed::of("v1 "));
    let second = written_by(&fixture, || Formed::of("v2 "));
    let asked = registered_by(&fixture, (&first, callback(&heard, "first "))).await;
    let joined = registered_by(&fixture, (&second, callback(&heard, "second "))).await;

    deliver(&fixture, (1, "v1 one"));
    fixture.clock.settle().await;
    asked.unregister().await.expect("left");
    deliver(&fixture, (1, "v1 two"));
    fixture.clock.settle().await;

    // reported each time, and no request goes for the one that stays
    assert_eq!(*locked(&heard), ["first one"]);
    assert_eq!(locked(&reported).len(), 2);
    assert_eq!(written(&fixture), ["v1 news"]);

    // left too, it asks in its own form as it registers again
    joined.unregister().await.expect("left too");

    let _again = registered_by(&fixture, (&second, callback(&heard, "second "))).await;
    let call_id = requests(&fixture).last().expect("a request").call_id();

    deliver(&fixture, (call_id, "v2 three"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["first one", "second three"]);
    assert_eq!(locked(&reported).len(), 2);
    assert_eq!(written(&fixture), ["v1 news", "v2 news"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn an_application_s_codec_is_a_copy_of_its_own_but_one_an_arc_holds_or_one_that_holds_nothing()
 {
    let fixture = ClientFixture::new();
    let hearing = || callback(&Heard::default(), "");
    let (cloned, held) = (Formed::of(""), Arc::new(Formed::of("")));

    // each listens on: a registration dropped takes nothing away
    for _ in 0..2 {
        let by_type = written_by(&fixture, || Lettered);
        let by_arc = written_by(&fixture, || Arc::clone(&held));
        let by_clone = written_by(&fixture, || cloned.clone());

        drop(registered_by(&fixture, (&by_type, hearing())).await);
        drop(registered_by(&fixture, (&by_arc, hearing())).await);
        drop(registered_by(&fixture, (&by_clone, hearing())).await);
    }

    // the answer is read, by the one that asked
    assert_eq!(LETTERED.swap(0, Ordering::SeqCst), 1);
    deliver(&fixture, (1, "1"));
    fixture.clock.settle().await;
    assert_eq!(
        (
            LETTERED.load(Ordering::SeqCst),
            held.read.load(Ordering::SeqCst),
            cloned.read.load(Ordering::SeqCst)
        ),
        (1, 1, 2)
    );

    // of the same value, two copies of a message: the second told by the first's name
    asked(&fixture, Asking::by(&MessageCopy::<String>::of(TICK))).expect("a copy");
    asked(&fixture, Asking::by(&MessageCopy::<Copied>::of(TICK))).expect("its other copy");

    // another message is refused, though of the value of the codecs that name none
    assert_eq!(
        asked(
            &fixture,
            Asking::by(&MessageCopy::<String>::of("test.Tock"))
        )
        .expect_err("another message")
        .message(),
        "2/1 is already a notification of other payloads"
    );
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_copy_nothing_holds_any_more_is_let_go_of_as_another_is_asked_for() {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let one = MessageCopy::<String>::of(TICK);
    let schema = |schema| MessageCopy::<String> {
        schema,
        ..MessageCopy::of(TICK)
    };
    let first = asked(&fixture, Asking::by(&one)).expect("declared");
    let _registered = subscribed(&fixture, (&first, callback(&heard, "a "))).await;
    let (listening, spent) = (schema(2), schema(3));
    let _listens = {
        let copy = asked(&fixture, Asking::by(&listening)).expect("a copy");

        joined((&copy, callback(&heard, "b "))).await
    };

    drop(asked(&fixture, Asking::by(&spent)).expect("a copy no handle holds"));

    let last = asked(&fixture, Asking::by(&schema(4))).expect("another copy");

    // the test's alone, and the one a callback listens by, whose handle went, stays with its codecs
    assert_eq!(Arc::strong_count(&spent.read), 1);
    assert_eq!(Arc::strong_count(&listening.read), 4);
    drop((first, last));
    deliver(&fixture, (1, "1"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["a 1", "b 1"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn two_copies_of_a_notification_share_a_subscription_each_reads_by_its_own_codec_once_and_the_last_of_both_leaves()
 {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let (one, two) = (
        MessageCopy::<String>::of(TICK),
        MessageCopy::<Copied>::of(TICK),
    );
    let first = asked(&fixture, Asking::by(&one)).expect("declared");
    let second = asked(&fixture, Asking::by(&two)).expect("its other copy");
    let registered = subscribed(&fixture, (&first, callback(&heard, "a "))).await;

    // the answer of its request, then the notification: a copy nobody listens on reads neither
    deliver(&fixture, (1, "1"));
    fixture.clock.settle().await;
    assert_eq!((one.read(), two.read()), (2, 0));

    let also = joined((&second, hearing(&heard, "b "))).await;

    assert!(fixture.router.has_notification(&first.as_like()));
    assert!(fixture.router.has_notification(&second.as_like()));
    deliver(&fixture, (1, "2"));
    fixture.clock.settle().await;
    assert_eq!((one.read(), two.read()), (3, 1));

    registered.unregister().await.expect("the first out");
    deliver(&fixture, (1, "3"));
    fixture.clock.settle().await;
    assert_eq!((one.read(), two.read()), (3, 2));
    assert_eq!(*locked(&heard), ["a 1", "a 2", "b 2", "b 3"]);
    assert_eq!(cancels(&fixture), 0);

    // of a copy that is out, it takes nothing away
    registered.unregister().await.expect("nothing left to take");
    assert_eq!(cancels(&fixture), 0);
    also.unregister().await.expect("the last out");
    fixture.clock.settle().await;
    assert_eq!(requests(&fixture).len(), 1);
    assert_eq!(cancels(&fixture), 1);
    assert!(!fixture.router.has_notification(&first.as_like()));
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn callbacks_of_two_copies_are_called_in_the_order_they_registered() {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let (one, two) = (
        MessageCopy::<String>::of(TICK),
        MessageCopy::<Copied>::of(TICK),
    );
    let first = asked(&fixture, Asking::by(&one)).expect("declared");
    let second = asked(&fixture, Asking::by(&two)).expect("its other copy");
    let _registered = subscribed(&fixture, (&second, hearing(&heard, "b "))).await;
    let _then = joined((&first, callback(&heard, "a "))).await;
    let _after = joined((&second, hearing(&heard, "c "))).await;
    let _last = joined((&first, callback(&heard, "d "))).await;

    deliver(&fixture, (1, "1"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["b 1", "a 1", "c 1", "d 1"]);
    assert_eq!((one.read(), two.read()), (1, 2), "once a copy");
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn the_first_callback_of_a_copy_registered_while_another_reads_hears_the_next_notification() {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let (one, two) = (
        MessageCopy::<String>::of(TICK),
        MessageCopy::<Copied>::of(TICK),
    );
    let first = asked(&fixture, Asking::by(&one)).expect("declared");
    let second = asked(&fixture, Asking::by(&two)).expect("its other copy");
    let _registered = subscribed(&fixture, (&first, callback(&heard, "a "))).await;
    let joining = Mutex::new(Some((second, hearing(&heard, "b "))));

    // told once the first copy has read, before the callbacks are called
    fixture.manager.on_debug(Arc::new(move |_, step| {
        if step.call_type != DebugType::Notification {
            return;
        }

        let registering = locked(&joining).take();

        if let Some((second, hears)) = registering {
            drop(second.register(
                Copied("subscribe".to_owned()),
                hears,
                &RegistrationOptions::default(),
            ));
        }
    }));

    deliver(&fixture, (1, "1"));
    fixture.clock.settle().await;
    deliver(&fixture, (1, "2"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["a 1", "a 2", "b 2"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_notification_that_comes_as_the_last_callback_leaves_is_read_by_the_copy_that_subscribed()
{
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let (one, two) = (
        MessageCopy::<String>::of(TICK),
        MessageCopy::<Copied>::of(TICK),
    );
    let (leave, left) = oneshot::channel::<()>();
    let left = Arc::new(Mutex::new(Some(left)));
    let first = asked(&fixture, Asking::by(&one)).expect("declared");
    let second = asked(
        &fixture,
        Asking {
            unsubscribe: Some(Arc::new(move |_, _| {
                let left = locked(&left).take();

                Box::pin(async move {
                    if let Some(left) = left {
                        left.await.expect("left by the test");
                    }

                    Ok(())
                })
            })),
            ..Asking::by(&two)
        },
    )
    .expect("its other copy");
    let registered = subscribed(&fixture, (&second, hearing(&heard, "b "))).await;
    let mut leaving = registered.unregister();

    pending(&mut leaving).await;
    fixture.clock.settle().await;
    deliver(&fixture, (1, "1"));
    fixture.clock.settle().await;
    // the answer of its request, then the notification, by the copy that asked alone
    assert_eq!((one.read(), two.read()), (0, 2));
    // also once another registered: its request has not gone
    let mut joining = first.register(
        "1".to_owned(),
        callback(&heard, "a "),
        &RegistrationOptions::default(),
    );

    pending(&mut joining).await;
    deliver(&fixture, (1, "2"));
    fixture.clock.settle().await;
    assert_eq!((one.read(), two.read()), (0, 3));
    leave.send(()).expect("its leave waits");
    leaving.await.expect("left");
    fixture.clock.settle().await;
    fixture.transport.deliver(&result(3, b"subscribed"));
    let _registration = joining.await.expect("registered anew");
    deliver(&fixture, (3, "3"));
    fixture.clock.settle().await;
    assert_eq!((one.read(), two.read()), (2, 3));
    assert_eq!(*locked(&heard), ["a 3"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn two_copies_registered_at_once_send_one_request_and_the_answer_is_read_by_the_copy_that_asked()
 {
    let fixture = ClientFixture::new();
    let left = Heard::default();
    let (one, two) = (
        MessageCopy::<String>::of(TICK),
        MessageCopy::<Copied>::of(TICK),
    );
    let (by_one, by_two) = (Arc::clone(&left), Arc::clone(&left));
    let first = asked(
        &fixture,
        Asking {
            unsubscribe: Some(Arc::new(move |_, _| {
                locked(&by_one).push("a".to_owned());
                Box::pin(async { Ok(()) })
            })),
            ..Asking::by(&one)
        },
    )
    .expect("declared");
    let second = asked(
        &fixture,
        Asking {
            unsubscribe: Some(Arc::new(move |call_id, Copied(answer)| {
                locked(&by_two).push(format!("b {call_id} {answer}"));
                Box::pin(async { Ok(()) })
            })),
            ..Asking::by(&two)
        },
    )
    .expect("its other copy");
    let mut subscribing = second.register(
        Copied("first".to_owned()),
        hearing(&Heard::default(), ""),
        &RegistrationOptions::default(),
    );
    let mut joining = first.register(
        "first".to_owned(),
        callback(&Heard::default(), ""),
        &RegistrationOptions::default(),
    );

    pending(&mut subscribing).await;
    pending(&mut joining).await;
    fixture.clock.settle().await;
    fixture.transport.deliver(&result(1, b"answer"));

    let asked = subscribing.await.expect("subscribed");
    let joined = joining.await.expect("joined");

    assert_eq!((one.read(), two.read()), (0, 1));
    assert!(
        matches!(&*requests(&fixture), [Envelope::Request { payload, .. }] if payload.as_ref() == b"first")
    );
    asked.unregister().await.expect("the first out");
    joined.unregister().await.expect("the last out");
    fixture.clock.settle().await;
    assert_eq!(*locked(&left), ["b 1 answer"]);
    assert_eq!(cancels(&fixture), 0);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn a_second_copy_waiting_on_the_first_to_register_fails_as_the_first_is_cancelled_and_asks_anew_the_next_time()
 {
    let fixture = ClientFixture::new();
    let (one, two) = (
        MessageCopy::<String>::of(TICK),
        MessageCopy::<Copied>::of(TICK),
    );
    let first = asked(&fixture, Asking::by(&one)).expect("declared");
    let second = asked(&fixture, Asking::by(&two)).expect("its other copy");
    let giving_up = CancellationToken::new();
    let mut subscribing = first.register(
        "first".to_owned(),
        callback(&Heard::default(), ""),
        &RegistrationOptions::default().signal(giving_up.clone()),
    );
    let mut waiting = second.register(
        Copied("first".to_owned()),
        hearing(&Heard::default(), ""),
        &RegistrationOptions::default(),
    );

    pending(&mut subscribing).await;
    pending(&mut waiting).await;
    fixture.clock.settle().await;
    giving_up.cancel();
    fixture.clock.settle().await;

    for failed in [subscribing.await, waiting.await] {
        assert!(matches!(failed, Err(CallError::Cancelled(_))), "{failed:?}");
    }

    assert_eq!(requests(&fixture).len(), 1);
    subscribed(&fixture, (&second, hearing(&Heard::default(), ""))).await;
    // its own request, whose answer its codec read
    assert_eq!(requests(&fixture).len(), 2);
    assert_eq!((one.read(), two.read()), (0, 1));
    fixture.router.dispose().await.expect("disposed");
}

// spec 11.11
#[tokio::test]
async fn a_paced_subscription_two_copies_hear_credits_a_notification_once_both_settled_it() {
    let fixture = ClientFixture::new();
    let heard = Heard::default();
    let (one, two) = (
        MessageCopy::<String>::of(TICK),
        MessageCopy::<Copied>::of(TICK),
    );
    let first = asked(
        &fixture,
        Asking {
            window: Some(1),
            ..Asking::by(&one)
        },
    )
    .expect("declared");
    let second = asked(
        &fixture,
        Asking {
            window: Some(1),
            ..Asking::by(&two)
        },
    )
    .expect("its other copy");
    let (settle, settled) = oneshot::channel::<()>();
    let settled = Arc::new(Mutex::new(Some(settled)));
    let _registered = subscribed(&fixture, (&first, callback(&heard, "a "))).await;
    let _also = joined((
        &second,
        Arc::new(move |_| {
            let settled = locked(&settled).take();

            Box::pin(async move {
                if let Some(settled) = settled {
                    settled.await.expect("settled by the test");
                }

                Ok(())
            })
        }),
    ))
    .await;

    deliver(&fixture, (1, "1"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["a 1"]);
    assert_eq!(fixture.transport.credits(), Vec::<u64>::new());

    settle.send(()).expect("the second waits");
    fixture.clock.settle().await;
    assert_eq!(fixture.transport.credits(), [2], "credited once");
    fixture.router.dispose().await.expect("disposed");
}

// spec 17.2.3
#[tokio::test]
async fn a_copy_that_does_not_read_a_notification_leaves_the_other_hearing_it_and_its_failure_is_reported_once()
 {
    let fixture = ClientFixture::new();
    let (heard, traced) = (Heard::default(), Heard::default());
    let reported = Arc::new(Mutex::new(Vec::new()));
    let reporting = Arc::clone(&reported);
    let tracing = Arc::clone(&traced);

    fixture.router.on_error(Arc::new(move |error| {
        if let RouterError::Failure(failure) = error {
            locked(&reporting).push((failure.code(), failure.detail().to_owned()));
        }
    }));
    fixture.manager.on_debug(Arc::new(move |error, event| {
        if event.call_type == DebugType::Notification {
            locked(&tracing).push(format!("{} {:?}", error.is_none(), event.rx));
        }
    }));

    let (one, two) = (
        MessageCopy::<String>::of(TICK),
        MessageCopy::<Copied>::of(TICK),
    );
    let second = asked(&fixture, Asking::by(&two)).expect("declared");
    let first = asked(&fixture, Asking::by(&one)).expect("its other copy");
    let _registered = subscribed(&fixture, (&second, hearing(&heard, "b "))).await;
    let _also = joined((&first, callback(&heard, "a "))).await;

    let subscribed_refusal = "a required field unset";
    let joined_refusal = "not its message";
    *locked(&two.refusal) = Some(subscribed_refusal);
    deliver(&fixture, (1, "1"));
    fixture.clock.settle().await;

    let refused = (
        ProtocolCode::PAYLOAD_UNDECODABLE.get(),
        subscribed_refusal.to_owned(),
    );

    assert_eq!(*locked(&heard), ["a 1"]);
    assert_eq!(locked(&reported).len(), 1);
    assert_eq!(locked(&reported).first(), Some(&refused));
    assert_eq!(*locked(&traced), ["true Some(\"1\")"]);

    // the joined copy's failure is reported before the router reports the subscribing copy's
    *locked(&one.refusal) = Some(joined_refusal);
    deliver(&fixture, (1, "2"));
    fixture.clock.settle().await;
    assert_eq!(*locked(&heard), ["a 1"]);
    assert_eq!(
        *locked(&reported),
        [
            refused.clone(),
            (
                ProtocolCode::PAYLOAD_UNDECODABLE.get(),
                joined_refusal.to_owned()
            ),
            refused,
        ]
    );
    assert_eq!(*locked(&traced), ["true Some(\"1\")", "false None"]);
    fixture.router.dispose().await.expect("disposed");
}

#[tokio::test]
async fn two_copies_dropped_with_their_connection_are_told_once_and_subscribe_anew_once() {
    let fixture = ClientFixture::new();
    let dropped = Arc::new(AtomicUsize::new(0));
    let telling = Arc::clone(&dropped);

    fixture.manager.on_dropped(Arc::new(move |_, _| {
        telling.fetch_add(1, Ordering::SeqCst);
    }));

    let (one, two) = (
        MessageCopy::<String>::of(TICK),
        MessageCopy::<Copied>::of(TICK),
    );
    let first = asked(&fixture, Asking::by(&one)).expect("declared");
    let second = asked(&fixture, Asking::by(&two)).expect("its other copy");
    let heard = Heard::default();
    let before = subscribed(&fixture, (&first, callback(&heard, "before "))).await;
    let _also = joined((&second, hearing(&heard, "before "))).await;

    fixture.transport.close_connection();
    fixture.clock.settle().await;
    assert_eq!(dropped.load(Ordering::SeqCst), 1);

    let _again = subscribed(&fixture, (&second, hearing(&heard, "b "))).await;
    let _joined = joined((&first, callback(&heard, "a "))).await;

    // of the connection before, it takes nothing away
    before.unregister().await.expect("nothing left to take");

    let call_id = requests(&fixture).last().expect("a request").call_id();

    deliver(&fixture, (call_id, "1"));
    fixture.clock.settle().await;
    assert_eq!(requests(&fixture).len(), 2);
    assert_eq!(*locked(&heard), ["b 1", "a 1"]);
    fixture.router.dispose().await.expect("disposed");
}
