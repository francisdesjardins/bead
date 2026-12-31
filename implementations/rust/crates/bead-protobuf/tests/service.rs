//! The `proto` codecs through the service layer, over a pair of the in-memory transport: a request
//! or a result that leaves a required field unset (spec 17.9.7), refused where a codec reads it or
//! writes it. `echo` takes and answers a `Probe` of `spec/codecs.proto`; a peer of no such codec
//! sends and answers its bytes raw. The value that leaves `Needs.shade` unset is a dynamic message,
//! the form that holds one; a `Probe` holds none. The twins of the TypeScript side's
//! `service/__tests__/client.test.ts` and `service/__tests__/server.test.ts`, and the C# side's `ServiceClientTests`
//! and `ServiceServerTests`.

#![expect(
    clippy::disallowed_methods,
    reason = "a native target: its calls wait on tokio's timers"
)]

use core::fmt;
use core::time::Duration;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use bead::testing::hexadecimal;
use bead::testing::instants::new_year;
use bead::testing::pair::{Pair, PairOptions, echo};
use bead::{
    AdmissionRule, CallError, DebugEvent, DescriptorInit, FailureOrigin, FailureScope,
    Notification, NotificationDependencies, NotificationRegistration, NotifyOptions,
    NotifyingDescriptor, PayloadCodec, Procedure, ProcedureKind, ProtocolCode, RawCodec,
    RegistrationOptions, RequestDependencies, RequestOptions, RequestResolverDependencies,
    Response, RouterSide, ServiceClient, ServiceClientOptions, ServiceServer, ServiceServerOptions,
    TextCodec, TracedError, notifying_of,
};
use bead_protobuf::testing::closed::bead::test as closed;
use bead_protobuf::testing::codecs::{Needs, Probe, Shade, descriptor_pool};
use bead_protobuf::testing::test as opened;
use bead_protobuf::{DynamicCodec, ProtoCodec};
use buffa::{HasMessageView, MessageField};
use buffa_descriptor::DescriptorPool;
use buffa_descriptor::generated::descriptor::field_descriptor_proto::{Label, Type};
use buffa_descriptor::generated::descriptor::{
    DescriptorProto, FieldDescriptorProto, FileDescriptorProto, FileDescriptorSet,
};
use buffa_descriptor::reflect::{
    DynamicMessage, ReflectMessage, ReflectMessageMut, Value, ValueRef,
};
use bytes::Bytes;

// how long a call is waited on
const PATIENCE: Duration = Duration::from_secs(10);

// the words the codec refuses the unset value in, reading and writing: its reason (spec 17.2)
const WORDS: &str = "a required field unset";

#[test]
fn reads_a_typed_proto_message_nested_100_deep_over_a_bead_transport() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .thread_stack_size(8 * 1024 * 1024)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        bead::testing::spawn(async {
            let pair = pair().await.expect("a pair connected");
            pair.server
                .services()
                .get_request_resolver(&echo(), RequestResolverDependencies::new(typed(), typed()))
                .expect("echo resolved")
                .on(Arc::new(
                    |request, response: Response<ProtoCodec<Probe>>| {
                        response.answer(request.payload)
                    },
                ))
                .expect("echo registered");
            let mut payload = Probe {
                text: "leaf".to_owned(),
                ..Probe::default()
            };
            for _ in 0..100 {
                payload = Probe {
                    child: MessageField::some(payload),
                    ..Probe::default()
                };
            }
            let expected = typed()
                .encode(&payload)
                .expect("the 100-level message writes");
            let call = pair
                .client
                .services()
                .get_request(&echo(), RequestDependencies::new(typed(), typed()))
                .expect("echo asked")
                .call(payload, &RequestOptions::default())
                .expect("a call");
            let answered = tokio::time::timeout(PATIENCE, call)
                .await
                .expect("answered within patience")
                .expect("answered");
            assert_eq!(
                typed().encode(&answered).expect("the result writes"),
                expected
            );
            pair.client.dispose().await.expect("client disposed");
            pair.server.dispose().await.expect("server disposed");
        })
        .await
        .expect("the RPC worker ends");
    });
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

async fn pair() -> Result<Pair, String> {
    Pair::connected(new_year(), &PairOptions::default()).await
}

#[expect(
    clippy::expect_used,
    reason = "Probe opens its closed enums, as its generator is set"
)]
fn typed() -> ProtoCodec<Probe> {
    ProtoCodec::new().expect("its codec")
}

// Probe's dynamic codec, by the pool its generated code embeds
fn dynamic() -> DynamicCodec {
    let schema = typed().schema().clone();

    DynamicCodec::new(Arc::clone(schema.pool()), schema.message())
}

// a Probe whose needs leaves its shade unset, as a dynamic message
fn unset() -> Option<DynamicMessage> {
    let pool = Arc::clone(descriptor_pool());
    let probe = pool.message_index("bead.codecs.v1.Probe")?;
    let needs = pool.message_index("bead.codecs.v1.Needs")?;
    let mut held = DynamicMessage::new(Arc::clone(&pool), needs);
    let mut message = DynamicMessage::new(Arc::clone(&pool), probe);

    held.set(pool.message(needs).field_by_name("must")?, Value::U32(1));
    message.set(
        pool.message(probe).field_by_name("needs")?,
        Value::Message(held),
    );

    Some(message)
}

// the unset value's bytes, as a peer of no such codec writes them
fn unset_bytes() -> Bytes {
    Bytes::from_static(&[0x3A, 0x02, 0x08, 0x01])
}

// a Probe whose needs is whole
fn whole() -> Probe {
    Probe {
        needs: MessageField::some(Needs {
            must: 1,
            shade: Shade::SHADE_LIGHT,
            ..Needs::default()
        }),
        ..Probe::default()
    }
}

// spec 17.2.4, 17.9.7
#[tokio::test]
async fn fails_a_call_whose_request_leaves_a_required_field_unset_before_anything_goes_and_sends_nothing()
 {
    let pair = pair().await.expect("a pair connected");
    let sent: Arc<Mutex<Vec<Bytes>>> = Arc::default();
    let sending = Arc::clone(&sent);
    let steps: Arc<Mutex<Vec<DebugEvent>>> = Arc::default();
    let hearing = Arc::clone(&steps);

    pair.server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(RawCodec, RawCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(move |request, response: Response<RawCodec>| {
            locked(&sending).push(request.payload.clone());

            response.answer(request.payload)
        }))
        .expect("echo registered");

    let manager = pair.client.services();

    manager.on_debug(Arc::new(
        move |_error: Option<&TracedError>, event: &DebugEvent| {
            locked(&hearing).push(event.clone());
        },
    ));

    // * the codec's own refusal, its writer's, as the value is written (spec 17.2, item 4)
    let refused = manager
        .get_request(&echo(), RequestDependencies::new(dynamic(), typed()))
        .expect("echo asked")
        .call(
            unset().expect("a Probe left unset"),
            &RequestOptions::default(),
        )
        .expect("a call");
    let refused = tokio::time::timeout(PATIENCE, refused)
        .await
        .expect("failed at once");

    pair.settle().await;

    assert!(
        matches!(&refused, Err(CallError::Other(error)) if error.to_string() == WORDS),
        "its codec's refusal: {refused:?}"
    );

    // no call is made: no step told, nothing sent
    assert!(locked(&steps).is_empty(), "no step told");
    assert!(locked(&sent).is_empty(), "nothing sent");

    // a Probe whose needs is whole goes as ever
    let answered = manager
        .get_request(&echo(), RequestDependencies::new(typed(), typed()))
        .expect("echo asked")
        .call(whole(), &RequestOptions::default())
        .expect("a call");
    let answered = tokio::time::timeout(PATIENCE, answered)
        .await
        .expect("answered within its patience");

    assert_eq!(answered.ok(), Some(whole()), "echoed");
    assert_eq!(
        *locked(&sent),
        [typed().encode(&whole()).expect("written")],
        "its bytes sent"
    );
}

#[tokio::test]
async fn fails_a_call_whose_result_leaves_a_required_field_unset_with_payload_undecodable() {
    let pair = pair().await.expect("a pair connected");

    // * a peer of no such codec answers what the codec refuses to read (spec 17.9.7)
    pair.server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(RawCodec, RawCodec),
        )
        .expect("echo resolved")
        .on(Arc::new(|_request, response: Response<RawCodec>| {
            response.answer(unset_bytes())
        }))
        .expect("echo registered");

    let failed = pair
        .client
        .services()
        .get_request(&echo(), RequestDependencies::new(typed(), typed()))
        .expect("echo asked")
        .call(Probe::default(), &RequestOptions::default())
        .expect("a call");
    let failed = tokio::time::timeout(PATIENCE, failed)
        .await
        .expect("answered within its patience");
    let Err(CallError::Failure(failure)) = failed else {
        panic!("failed here: {failed:?}");
    };

    assert_eq!(
        (failure.protocol_code(), failure.scope()),
        (
            Some(ProtocolCode::PAYLOAD_UNDECODABLE),
            FailureScope::Protocol
        ),
        "its code"
    );
    assert_eq!(
        (failure.origin(), failure.side()),
        (FailureOrigin::Local, Some(RouterSide::Client)),
        "raised here, by the client"
    );
}

// spec 17.2.5, 17.9.7
#[tokio::test]
async fn answers_payload_undecodable_to_a_request_that_leaves_a_required_field_unset_before_its_resolver()
 {
    let pair = pair().await.expect("a pair connected");
    let resolved: Arc<Mutex<Vec<Probe>>> = Arc::default();
    let resolving = Arc::clone(&resolved);

    pair.server
        .services()
        .get_request_resolver(&echo(), RequestResolverDependencies::new(typed(), typed()))
        .expect("echo resolved")
        .on(Arc::new(
            move |request, response: Response<ProtoCodec<Probe>>| {
                locked(&resolving).push(request.payload.clone());

                response.answer(request.payload)
            },
        ))
        .expect("echo registered");

    // * a peer of no such codec sends what the codec refuses to read (spec 17.9.7)
    let failed = pair
        .client
        .services()
        .get_request(&echo(), RequestDependencies::new(RawCodec, RawCodec))
        .expect("echo asked")
        .call(unset_bytes(), &RequestOptions::default())
        .expect("a call");
    let failed = tokio::time::timeout(PATIENCE, failed)
        .await
        .expect("answered within its patience");

    pair.settle().await;

    // * its detail the codec's reason (spec 17.2, item 1)
    assert!(
        matches!(&failed, Err(CallError::Failure(failure)) if failure.protocol_code() == Some(ProtocolCode::PAYLOAD_UNDECODABLE) && failure.detail() == WORDS),
        "answered PAYLOAD_UNDECODABLE, saying its reason: {failed:?}"
    );
    assert!(locked(&resolved).is_empty(), "its resolver not called");
    assert!(locked(&pair.server_reports).is_empty(), "nothing reported");
}

#[tokio::test]
async fn answers_procedure_failed_to_a_result_that_leaves_a_required_field_unset_and_reports_it() {
    let pair = pair().await.expect("a pair connected");
    let left = unset().expect("a Probe left unset");

    pair.server
        .services()
        .get_request_resolver(
            &echo(),
            RequestResolverDependencies::new(typed(), dynamic()),
        )
        .expect("echo resolved")
        .on(Arc::new(
            move |_request, response: Response<DynamicCodec>| response.answer(left.clone()),
        ))
        .expect("echo registered");

    let failed = pair
        .client
        .services()
        .get_request(&echo(), RequestDependencies::new(typed(), typed()))
        .expect("echo asked")
        .call(Probe::default(), &RequestOptions::default())
        .expect("a call");
    let failed = tokio::time::timeout(PATIENCE, failed)
        .await
        .expect("answered within its patience");

    pair.settle().await;

    assert!(
        matches!(&failed, Err(CallError::Failure(failure)) if failure.protocol_code() == Some(ProtocolCode::PROCEDURE_FAILED)),
        "answered PROCEDURE_FAILED: {failed:?}"
    );

    // * reported in the codec's words, its writer's (spec 17.2, item 5)
    let reports: Vec<String> = locked(&pair.server_reports)
        .iter()
        .map(|(error, _)| error.to_string())
        .collect();

    assert_eq!(reports, [WORDS], "reported once");
}

// the one procedure of a service that notifies `M`, as code generated of it describes it
#[expect(
    clippy::expect_used,
    reason = "its messages hold no closed enum its generator left closed"
)]
fn news<M>() -> NotifyingDescriptor<ProtoCodec<M>, ProtoCodec<M>, ProtoCodec<M>>
where
    M: HasMessageView + ReflectMessage + Default + Clone + Send + Sync + 'static,
    for<'a> M::View<'a>: ReflectMessage,
{
    news_by(|| ProtoCodec::<M>::new().expect("its codec"))
}

// the same procedure, by the codecs `codec` gives
#[expect(clippy::expect_used, reason = "its procedure holds no fault")]
fn news_by<C: PayloadCodec>(codec: impl Fn() -> C) -> NotifyingDescriptor<C, C, C> {
    notifying_of(
        DescriptorInit {
            procedure: Procedure {
                procedure_kind: Some(ProcedureKind::Notifies),
                ..echo()
            },
            admission: AdmissionRule::None,
            failures: Vec::new(),
            request: codec(),
            result: codec(),
            validate: None,
        },
        codec(),
    )
    .expect("its descriptor")
}

#[tokio::test]
async fn two_client_sides_generated_from_one_proto_share_a_subscription_and_each_hears_it() {
    use closed::__buffa::oneof::toned::Pick as ClosedPick;
    use opened::__buffa::oneof::toned::Pick as OpenedPick;

    let pair = pair().await.expect("a pair connected");
    let (one, two) = (news::<opened::Toned>(), news::<closed::Toned>());
    let served = ServiceServer::new(vec![(&one).into()], &ServiceServerOptions::default())
        .expect("a server side");
    let asked = Arc::new(Mutex::new(Vec::new()));
    let asking = Arc::clone(&asked);
    let word = |word: &str| Some(OpenedPick::Word(word.to_owned()));

    served
        .on_notifying(
            &one,
            Arc::new(move |request, response| {
                locked(&asking).push(request.payload.pick.clone());
                response.answer(request.payload)
            }),
        )
        .expect("resolved");
    served.offer(&pair.server).expect("offered");

    let options = ServiceClientOptions::default();
    let first = ServiceClient::new(vec![(&one).into()], &pair.client, &options)
        .expect("a client side")
        .notification_of(&one)
        .expect("its notification");
    let second = ServiceClient::new(vec![(&two).into()], &pair.client, &options)
        .expect("another, of its own copy")
        .notification_of(&two)
        .expect("its notification");
    let heard = Arc::new(Mutex::new(Vec::new()));
    let (by_one, by_two) = (Arc::clone(&heard), Arc::clone(&heard));
    let registering = first.register(
        opened::Toned {
            pick: word("one"),
            ..opened::Toned::default()
        },
        Arc::new(move |toned| {
            if let Some(OpenedPick::Word(word)) = toned.pick {
                locked(&by_one).push(format!("first {word}"));
            }

            Box::pin(async { Ok(()) })
        }),
        &RegistrationOptions::default(),
    );
    let _hearing = tokio::time::timeout(PATIENCE, registering)
        .await
        .expect("answered within patience")
        .expect("subscribed");
    let refused = second
        .register(
            closed::Toned {
                pick: Some(ClosedPick::Word("two".to_owned())),
                ..closed::Toned::default()
            },
            Arc::new(|_toned| Box::pin(async { Ok(()) })),
            &RegistrationOptions::default(),
        )
        .await;

    assert!(matches!(refused, Err(CallError::DifferentRequest(_))));

    let _also = second
        .register(
            closed::Toned {
                pick: Some(ClosedPick::Word("one".to_owned())),
                ..closed::Toned::default()
            },
            Arc::new(move |toned| {
                if let Some(ClosedPick::Word(word)) = toned.pick {
                    locked(&by_two).push(format!("second {word}"));
                }

                Box::pin(async { Ok(()) })
            }),
            &RegistrationOptions::default(),
        )
        .await
        .expect("registered");

    served
        .notifier_of(&one)
        .expect("its notifier")
        .notify(
            opened::Toned {
                pick: word("news"),
                ..opened::Toned::default()
            },
            &NotifyOptions::default(),
        )
        .await;
    pair.settle().await;
    assert_eq!(*locked(&heard), ["first news", "second news"]);
    assert_eq!(*locked(&asked), [word("one")]);

    // another message, whatever its type, is another payload
    let other = ServiceClient::new(
        vec![(&news::<opened::Alone>()).into()],
        &pair.client,
        &options,
    );

    assert_eq!(
        other.expect_err("another message").message(),
        "2/1 is already a notification of other payloads"
    );
}

// the codecs of each are made anew, and are one: what they do not read is told once
#[tokio::test]
async fn two_client_sides_of_one_generated_descriptor_read_a_notification_once() {
    let pair = pair().await.expect("a pair connected");
    let raw = news_by(|| RawCodec);
    let served = ServiceServer::new(vec![(&raw).into()], &ServiceServerOptions::default())
        .expect("a server side");
    let reported = Arc::new(Mutex::new(Vec::new()));
    let reporting = Arc::clone(&reported);

    pair.client.router().on_error(Arc::new(move |error| {
        locked(&reporting).push(error.to_string());
    }));
    served
        .on_notifying(
            &raw,
            Arc::new(|request, response| response.answer(request.payload)),
        )
        .expect("resolved");
    served.offer(&pair.server).expect("offered");

    for _ in 0..2 {
        let news = news::<opened::Toned>();
        let registering = ServiceClient::new(
            vec![(&news).into()],
            &pair.client,
            &ServiceClientOptions::default(),
        )
        .expect("a client side")
        .notification_of(&news)
        .expect("its notification")
        .register(
            opened::Toned::default(),
            Arc::new(|_toned| Box::pin(async { Ok(()) })),
            &RegistrationOptions::default(),
        );

        tokio::time::timeout(PATIENCE, registering)
            .await
            .expect("answered within patience")
            .expect("registered");
    }

    served
        .notifier_of(&raw)
        .expect("its notifier")
        .notify(Bytes::from_static(b"\xff"), &NotifyOptions::default())
        .await;
    pair.settle().await;
    assert_eq!(locked(&reported).len(), 1);
}

// `bead.test.Toned` of a pool of its own, its fields of text those named: a later version of its file
// when it has `note`, which the generated one does not
#[expect(clippy::expect_used, reason = "a file of one message, whole")]
fn toned_of(fields: &[(&str, i32)]) -> DynamicCodec {
    let text = |&(name, number): &(&str, i32)| FieldDescriptorProto {
        name: Some(name.to_owned()),
        number: Some(number),
        label: Some(Label::LABEL_OPTIONAL),
        r#type: Some(Type::TYPE_STRING),
        ..FieldDescriptorProto::default()
    };
    let pool = DescriptorPool::new(FileDescriptorSet {
        file: vec![FileDescriptorProto {
            name: Some("toned.proto".to_owned()),
            package: Some("bead.test".to_owned()),
            message_type: vec![DescriptorProto {
                name: Some("Toned".to_owned()),
                field: fields.iter().map(text).collect(),
                ..DescriptorProto::default()
            }],
            ..FileDescriptorProto::default()
        }],
        ..FileDescriptorSet::default()
    })
    .expect("its pool");
    let toned = pool.message_index("bead.test.Toned").expect("its message");

    DynamicCodec::new(Arc::new(pool), toned)
}

// a message of `codec`, its fields of text set
#[expect(clippy::expect_used, reason = "the fields its codec's message has")]
fn message_of(codec: &DynamicCodec, texts: &[(&str, &str)]) -> DynamicMessage {
    let schema = codec.schema();
    let mut message = DynamicMessage::new(Arc::clone(schema.pool()), schema.message());

    for (name, text) in texts {
        let field = schema
            .pool()
            .message(schema.message())
            .field_by_name(name)
            .expect("its field");

        message.set(field, Value::String((*text).to_owned()));
    }

    message
}

type News = Notification<DynamicCodec, DynamicCodec, DynamicCodec>;
type Lines = Arc<Mutex<Vec<String>>>;

// what the client sides hear, each message by its label, its word and its note
#[derive(Default)]
struct Heard(Lines);

impl Heard {
    // asks for `news` with `sent`, whose word is the label of what it hears
    async fn by(
        &self,
        news: &News,
        sent: DynamicMessage,
    ) -> Result<NotificationRegistration, CallError> {
        let by = Arc::clone(&self.0);
        let label = text_of(&sent, "word");
        let registering = news.register(
            sent,
            Arc::new(move |toned| {
                locked(&by).push(format!(
                    "{label} {} {}",
                    text_of(&toned, "word"),
                    text_of(&toned, "note")
                ));

                Box::pin(async { Ok(()) })
            }),
            &RegistrationOptions::default().join_existing(true),
        );

        tokio::time::timeout(PATIENCE, registering)
            .await
            .unwrap_or_else(|_late| Err(CallError::TimedOut(PATIENCE)))
    }
}

// a field of text of a dynamic message
fn text_of(message: &DynamicMessage, name: &str) -> String {
    match message
        .message_descriptor()
        .field_by_name(name)
        .map(|field| message.get(field))
    {
        Some(ValueRef::String(text)) => text.to_owned(),
        _ => "no text".to_owned(),
    }
}

// a server side of `later`, what it is asked kept as its word and its note
#[expect(clippy::expect_used, reason = "its descriptor holds no fault")]
fn serving(
    pair: &Pair,
    later: &NotifyingDescriptor<DynamicCodec, DynamicCodec, DynamicCodec>,
) -> (ServiceServer, Lines) {
    let served = ServiceServer::new(vec![later.into()], &ServiceServerOptions::default())
        .expect("a server side");
    let asked = Lines::default();
    let asking = Arc::clone(&asked);

    served
        .on_notifying(
            later,
            Arc::new(move |request, response| {
                locked(&asking).push(format!(
                    "{} {}",
                    text_of(&request.payload, "word"),
                    text_of(&request.payload, "note")
                ));
                response.answer(request.payload)
            }),
        )
        .expect("resolved");
    served.offer(&pair.server).expect("offered");

    (served, asked)
}

#[tokio::test]
async fn two_client_sides_of_a_request_with_a_map_join_when_it_is_filled_in_two_orders() {
    use buffa_types::google::protobuf::{Struct, Value};

    let pair = pair().await.expect("a pair connected");
    let typed = news::<Struct>();
    let codec = {
        let schema = ProtoCodec::<Struct>::new().expect("its codec");
        DynamicCodec::new(
            Arc::clone(schema.schema().pool()),
            schema.schema().message(),
        )
    };
    let dynamic = news_by(|| codec.clone());
    let served = ServiceServer::new(vec![(&typed).into()], &ServiceServerOptions::default())
        .expect("a server side");
    let asked = Arc::new(Mutex::new(0));
    let asking = Arc::clone(&asked);

    served
        .on_notifying(
            &typed,
            Arc::new(move |request, response| {
                *locked(&asking) += 1;
                response.answer(request.payload)
            }),
        )
        .expect("resolved");
    served.offer(&pair.server).expect("offered");

    let options = ServiceClientOptions::default();
    let given = |names: &[&str]| Struct {
        fields: names
            .iter()
            .map(|name| ((*name).to_owned(), Value::from(*name)))
            .collect(),
        ..Struct::default()
    };
    let by_type = ServiceClient::new(vec![(&typed).into()], &pair.client, &options)
        .expect("a client side")
        .notification_of(&typed)
        .expect("its notification");
    let by_schema = ServiceClient::new(vec![(&dynamic).into()], &pair.client, &options)
        .expect("another")
        .notification_of(&dynamic)
        .expect("its notification");
    let ask = |names: &[&str]| {
        by_type.register(
            given(names),
            Arc::new(|_| Box::pin(async { Ok(()) })),
            &RegistrationOptions::default(),
        )
    };
    // a registration dropped listens on
    drop(ask(&["a", "b", "c", "d"]).await.expect("subscribed"));

    for _ in 0..50 {
        drop(ask(&["d", "c", "b", "a"]).await.expect("joined"));

        let written = ProtoCodec::<Struct>::new()
            .expect("its codec")
            .encode(&given(&["b", "d", "a", "c"]))
            .expect("written");
        let read = codec.decode(&written).expect("read");

        drop(
            by_schema
                .register(
                    read,
                    Arc::new(|_| Box::pin(async { Ok(()) })),
                    &RegistrationOptions::default(),
                )
                .await
                .expect("joined by its schema alone"),
        );
    }

    assert!(matches!(
        ask(&["a"]).await,
        Err(CallError::DifferentRequest(_))
    ));
    assert_eq!(*locked(&asked), 1);
}

#[tokio::test]
async fn two_protobuf_requests_are_the_same_when_what_they_write_differs_by_the_order_of_their_maps_alone()
 {
    // each request read from its bytes
    for (one, other, is_same) in [
        // a map, then one in a message, in a map's message and in a group
        (
            "82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02",
            "82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01",
            true,
        ),
        (
            "1A 10 82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02",
            "1A 10 82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01",
            true,
        ),
        (
            "62 15 0A 01 78 12 10 82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02",
            "62 15 0A 01 78 12 10 82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01",
            true,
        ),
        (
            "6B 82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02 6C",
            "6B 82 01 05 0A 01 62 10 02 82 01 05 0A 01 61 10 01 6C",
            true,
        ),
        // each key's value the other's
        (
            "82 01 05 0A 01 61 10 01 82 01 05 0A 01 62 10 02",
            "82 01 05 0A 01 61 10 02 82 01 05 0A 01 62 10 01",
            false,
        ),
        // a field of its own presence, and a message, left unset or set to what they are by default
        ("", "70 00", false),
        ("", "1A 00", false),
        // a field its message does not declare
        ("10 01", "10 01 F8 07 01", false),
        ("10 01 F8 07 01", "10 01 F8 07 01", true),
    ] {
        assert_eq!(
            is_joined::<Probe>((one, other)).await,
            is_same,
            "{one} and {other}"
        );
    }
}

#[tokio::test]
async fn two_doubles_of_two_requests_are_the_same_when_their_bits_are() {
    use buffa_types::google::protobuf::Value;

    for (one, other, is_same) in [
        (
            "11 00 00 00 00 00 00 F8 7F",
            "11 00 00 00 00 00 00 F8 7F",
            true,
        ),
        (
            "11 00 00 00 00 00 00 00 80",
            "11 00 00 00 00 00 00 00 00",
            false,
        ),
    ] {
        assert_eq!(
            is_joined::<Value>((one, other)).await,
            is_same,
            "{one} and {other}"
        );
    }
}

#[tokio::test]
async fn a_double_of_minus_zero_and_one_of_zero_with_no_presence_are_two_requests_the_first_alone_written()
 {
    use buffa_types::google::protobuf::DoubleValue;

    assert!(!is_joined::<DoubleValue>(("09 00 00 00 00 00 00 00 80", "")).await);
}

// whether a registration of the message `other` holds joins the one of the message `one` holds
#[expect(
    clippy::expect_used,
    reason = "the pair and the messages hold no fault"
)]
async fn is_joined<M>((one, other): (&str, &str)) -> bool
where
    M: HasMessageView + ReflectMessage + Default + Clone + fmt::Debug + Send + Sync + 'static,
    for<'a> M::View<'a>: ReflectMessage,
{
    let pair = pair().await.expect("a pair connected");
    let described = news::<M>();
    let served = ServiceServer::new(vec![(&described).into()], &ServiceServerOptions::default())
        .expect("a server side");

    served
        .on_notifying(
            &described,
            Arc::new(|request, response| response.answer(request.payload)),
        )
        .expect("resolved");
    served.offer(&pair.server).expect("offered");

    let notification = ServiceClient::new(
        vec![(&described).into()],
        &pair.client,
        &ServiceClientOptions::default(),
    )
    .expect("a client side")
    .notification_of(&described)
    .expect("its notification");
    let registering = |hex: &str| {
        let bytes = Bytes::from(hexadecimal::bytes_of(hex).expect("bytes in hexadecimal"));
        let request = ProtoCodec::<M>::new().expect("its codec").decode(&bytes);

        notification.register(
            request.expect("its message"),
            Arc::new(|_| Box::pin(async { Ok(()) })),
            &RegistrationOptions::default(),
        )
    };
    let _held = registering(one).await.expect("subscribed");

    match registering(other).await {
        Ok(_joined) => true,
        Err(refused) => {
            assert!(
                matches!(refused, CallError::DifferentRequest(_)),
                "{refused}"
            );

            false
        }
    }
}

#[tokio::test]
async fn a_second_client_side_of_a_later_version_asks_and_hears_by_its_own_codec() {
    use opened::__buffa::oneof::toned::Pick;

    let pair = pair().await.expect("a pair connected");
    let codec = toned_of(&[("word", 2), ("note", 3)]);
    let (older, later) = (news::<opened::Toned>(), news_by(|| codec.clone()));
    let (served, asked) = serving(&pair, &later);
    let options = ServiceClientOptions::default();
    let first = ServiceClient::new(vec![(&older).into()], &pair.client, &options)
        .expect("a client side")
        .notification_of(&older)
        .expect("its notification");
    let second = ServiceClient::new(vec![(&later).into()], &pair.client, &options)
        .expect("another, of a later version")
        .notification_of(&later)
        .expect("its notification");
    let heard = Heard::default();
    let by_first = Arc::clone(&heard.0);
    // the later registers first, a field of its version set
    let sent = message_of(&codec, &[("word", "second"), ("note", "utc")]);
    let _hearing = heard.by(&second, sent).await.expect("subscribed");
    let _also = first
        .register(
            opened::Toned::default(),
            Arc::new(move |toned| {
                if let Some(Pick::Word(word)) = toned.pick {
                    locked(&by_first).push(format!("first {word}"));
                }

                Box::pin(async { Ok(()) })
            }),
            &RegistrationOptions::default().join_existing(true),
        )
        .await
        .expect("registered");

    served
        .notifier_of(&later)
        .expect("its notifier")
        .notify(
            message_of(&codec, &[("word", "news"), ("note", "more")]),
            &NotifyOptions::default(),
        )
        .await;
    pair.settle().await;
    assert_eq!(*locked(&asked), ["second utc"]);
    assert_eq!(*locked(&heard.0), ["second news more", "first news"]);
}

#[tokio::test]
async fn two_client_sides_of_a_message_by_two_pools_each_ask_and_hear_by_their_own() {
    // each registers first in its turn: its request is written by its own pool
    for is_later_first in [true, false] {
        let pair = pair().await.expect("a pair connected");
        let (old, new) = (
            toned_of(&[("word", 2)]),
            toned_of(&[("word", 2), ("note", 3)]),
        );
        let (older, later) = (news_by(|| old.clone()), news_by(|| new.clone()));
        let (served, asked) = serving(&pair, &later);
        let options = ServiceClientOptions::default();
        let first = ServiceClient::new(vec![(&older).into()], &pair.client, &options)
            .expect("a client side")
            .notification_of(&older)
            .expect("its notification");
        let second = ServiceClient::new(vec![(&later).into()], &pair.client, &options)
            .expect("another, of its own pool")
            .notification_of(&later)
            .expect("its notification");
        let heard = Heard::default();
        let mut hearing = [
            (
                &second,
                message_of(&new, &[("word", "second"), ("note", "utc")]),
            ),
            (&first, message_of(&old, &[("word", "first")])),
        ];

        if !is_later_first {
            hearing.reverse();
        }

        for (news, sent) in hearing {
            heard.by(news, sent).await.expect("registered");
        }

        served
            .notifier_of(&later)
            .expect("its notifier")
            .notify(
                message_of(&new, &[("word", "news"), ("note", "more")]),
                &NotifyOptions::default(),
            )
            .await;
        pair.settle().await;

        let mut expected = ["second news more", "first news no text"];

        if !is_later_first {
            expected.reverse();
        }

        assert_eq!(
            *locked(&asked),
            [if is_later_first {
                "second utc"
            } else {
                "first "
            }]
        );
        assert_eq!(*locked(&heard.0), expected);
    }
}

#[tokio::test]
async fn a_dynamic_codec_is_told_apart_by_its_message_and_is_a_copy_of_a_typed_one() {
    let pair = pair().await.expect("a pair connected");
    let news = Procedure {
        procedure_kind: Some(ProcedureKind::Notifies),
        ..echo()
    };
    let services = pair.client.services();
    let requesting = || RequestDependencies::new(TextCodec, TextCodec);
    let known = services
        .get_notification(
            &news,
            NotificationDependencies::new(requesting(), dynamic()),
        )
        .expect("its notification");
    let typed = services
        .get_notification(&news, NotificationDependencies::new(requesting(), typed()))
        .expect("a copy of the same message");

    assert!(Arc::ptr_eq(&known.as_like(), &typed.as_like()));

    let pool = Arc::clone(descriptor_pool());
    let needs = pool
        .message_index("bead.codecs.v1.Needs")
        .expect("another message");
    let refused = services.get_notification(
        &news,
        NotificationDependencies::new(requesting(), DynamicCodec::new(pool, needs)),
    );

    assert_eq!(
        refused.expect_err("another message").message(),
        "2/1 is already a notification of other payloads"
    );
}
