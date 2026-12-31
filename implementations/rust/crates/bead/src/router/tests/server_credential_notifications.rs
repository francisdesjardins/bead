//! A connection's subscriptions, one per session and procedure, and what a notification's filter
//! reads of the session each is in (spec 13.10).

use core::time::Duration;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use serde_json::{Value, json};
use tokio::sync::{Notify, oneshot};

use super::server::{Served, first, header_of, news, second, subscribing_of, text_of};
use super::server_jwt_calls::{
    AUDIENCE, Asks, ISSUER, NOW, jwk, jwt_with_kid, key_set, release_keys,
};
use super::{cancel_of, locked};
use crate::NotificationResolverDependencies;
use crate::credentials::admissions::BeforeRequest;
use crate::credentials::jwt_verifier::{JwtAlgorithm, JwtKey};
use crate::credentials::{Credentials, ElsewhereSession, JwtSetKey};
use crate::envelope::payloads::TextCodec;
use crate::envelope::{Credential, Envelope, RequestHeader, ResultHeader};
use crate::failures::errors::ResolverError;
use crate::router::relay::{DestinationOptions, RelayOptions, RelayTarget};
use crate::router::server::RouterServerOptions;
use crate::router::types::{CallSession, SessionIdentifier, Subscriber, TransportMessage};
use crate::server::{Server, ServerOptions};
use crate::service::identity::Procedure;
use crate::service::manager::{
    Notifier, NotifyOptions, RequestResolverDependencies, ResolverCallback, Response,
};
use crate::testing::SteppingClock;
use crate::testing::pair::echo;
use crate::testing::scripted::{ScriptedServer, bytes_of};

// each ELSEWHERE's session named by what its call carried, ending at `end`
fn serving(end: Option<f64>) -> (Served, Notifier<TextCodec>) {
    let served = Served::new(&RouterServerOptions {
        credentials: Some(Credentials {
            verify: Some(Arc::new(move |request, _| {
                let carried = request.carried;
                Box::pin(async move {
                    Ok(Some(ElsewhereSession {
                        data: Some(json!({"name": carried})),
                        id: carried,
                        end,
                    }))
                })
            })),
            ..Credentials::default()
        }),
        ..RouterServerOptions::default()
    });
    served.transport.open(&first(), true);
    let notifier = served
        .services
        .get_notification_resolver(
            &news(),
            NotificationResolverDependencies::new(
                RequestResolverDependencies::new(TextCodec, TextCodec),
                TextCodec,
            ),
        )
        .expect("news resolved")
        .on(Arc::new(|_, response: Response<TextCodec>| {
            response.answer("subscribed".to_owned())
        }))
        .expect("news registered");
    (served, notifier)
}

fn subscribe(served: &Served, (call_id, carried): (u32, Option<&str>)) {
    let Envelope::Request {
        mut header,
        payload,
    } = subscribing_of(call_id)
    else {
        panic!("a subscribing request")
    };
    header.credential = carried.map(|_| Credential::Elsewhere);
    served.transport.deliver_message(
        &TransportMessage {
            data: bytes_of(&Envelope::Request { header, payload }),
            credential: carried.map(str::to_owned),
            ..TransportMessage::default()
        },
        &first(),
    );
}

#[tokio::test]
async fn hands_the_filter_one_subscriber_its_connection_and_its_session_its_data_its_end_and_its_identifier()
 {
    let end = NOW + 3_600;
    let (served, notifier) = serving(Some(milliseconds_of(end)));
    subscribe(&served, (1, None));
    subscribe(&served, (3, Some("ada")));
    served.settle().await;
    served.sent_since();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let seeing = Arc::clone(&seen);
    notifier
        .notify(
            "to none".to_owned(),
            &NotifyOptions {
                filter: Some(Arc::new(move |subscriber| {
                    locked(&seeing).push(subscriber.clone());
                    false
                })),
                ..NotifyOptions::default()
            },
        )
        .await;
    served.settle().await;
    assert_eq!(
        *locked(&seen),
        [
            Subscriber {
                connection_handle: first(),
                session: None
            },
            Subscriber {
                connection_handle: first(),
                session: Some(Arc::new(CallSession {
                    data: Some(json!({"name": "ada"})),
                    end: Some(end * 1_000),
                    identifier: Some(SessionIdentifier::Id {
                        id: "ada".to_owned()
                    }),
                }))
            },
        ]
    );
    assert_eq!(served.sent_since(), Vec::<String>::new());
    assert_eq!(served.reported(), Vec::<String>::new());
}

#[tokio::test]
async fn holds_one_subscription_a_procedure_per_session_of_a_connection_its_connections_and_each_credentials_each_notified_alone_and_ends_a_credentials_by_its_identifier()
 {
    let (served, notifier) = serving(None);
    for call in [
        (1, None),
        (3, Some("ada")),
        (5, Some("bob")),
        (7, Some("ada")),
    ] {
        subscribe(&served, call);
    }
    served.settle().await;
    assert_eq!(
        served.sent_since(),
        [
            "first result 1 subscribed",
            "first result 3 subscribed",
            "first result 5 subscribed",
            "first result 7 subscribed",
        ]
    );
    notifier
        .notify(
            "to ada".to_owned(),
            &NotifyOptions {
                filter: Some(Arc::new(|subscriber| {
                    claims_of(subscriber.session.as_deref()) == Some(&json!({"name": "ada"}))
                })),
                ..NotifyOptions::default()
            },
        )
        .await;
    notifier
        .notify("to all".to_owned(), &NotifyOptions::default())
        .await;
    for _ in 0..2 {
        served
            .router
            .end_session(SessionIdentifier::Id {
                id: "bob".to_owned(),
            })
            .await;
    }
    served.settle().await;
    assert_eq!(
        served.sent_since(),
        [
            "first notification 3 to ada",
            "first notification 1 to all",
            "first notification 3 to all",
            "first notification 5 to all",
            "first failure 5 SESSION_REQUIRED",
        ]
    );
    served
        .router
        .owner()
        .run(|state| {
            assert_eq!(
                state
                    .notifications
                    .subscriptions(None)
                    .into_iter()
                    .map(|subscription| (subscription.call_id, subscription.identifier))
                    .collect::<Vec<_>>(),
                [
                    (1, None),
                    (
                        3,
                        Some(SessionIdentifier::Id {
                            id: "ada".to_owned()
                        })
                    ),
                ]
            );
        })
        .await
        .expect("the remaining subscriptions");
    assert_eq!(served.reported(), Vec::<String>::new());
    assert_eq!(served.clock.dues(), Vec::<Duration>::new());
}

// ── The session a filter reads ───────────────────────────────────────────────────────────────

const AN_INSTANT: Duration = Duration::from_millis(1);
const DESTINATION: &str = "https://device.example";
// the key only the key set gives, once the test releases it: a token it signs settles late
const LATE: &str = "late";

type Settling = Arc<Mutex<BTreeMap<String, oneshot::Sender<Option<ElsewhereSession>>>>>;

fn flash() -> Procedure {
    Procedure {
        procedure_id: 7,
        procedure_name: "flash".to_owned(),
        ..news()
    }
}

// what a filter read of a session: what its credential was named, and its end, in minutes
fn read_of(session: Option<&CallSession>) -> String {
    let Some(session) = session else {
        return "no session".to_owned();
    };
    let name = session.data.as_ref().map_or("no data", |data| {
        data.as_str()
            .or_else(|| data.get("name").and_then(Value::as_str))
            .unwrap_or("unnamed")
    });
    let end = session.end.map_or_else(
        || "no end".to_owned(),
        |end| {
            end.div_euclid(60_000)
                .saturating_sub(NOW.div_euclid(60))
                .to_string()
        },
    );

    format!("{name}: {end}")
}

// a JWT of grace's named `name`, whose session ends `minutes` past the start; `claims` over its own
fn token_of((name, minutes): (&str, i64), (claims, kid): (&Value, &str)) -> Credential {
    // a session ends 60 s past its token's `exp`
    let mut all = json!({"name": name, "exp": seconds_past(minutes).saturating_sub(60)});

    for (claim, value) in claims.as_object().expect("a claims set") {
        all[claim] = value.clone();
    }

    Credential::Jwt(Bytes::from(jwt_with_kid(&all, kid)))
}

fn token(name: &str, minutes: i64) -> Credential {
    token_of((name, minutes), (&json!({}), "set-key"))
}

// what a filter reads of each subscription of `notifier`, itself keeping none
async fn reads_of(notifier: &Notifier<TextCodec>) -> Vec<String> {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let seeing = Arc::clone(&seen);

    notifier
        .notify(
            "read".to_owned(),
            &NotifyOptions::default().filter(Arc::new(move |subscriber| {
                locked(&seeing).push(read_of(subscriber.session.as_deref()));
                false
            })),
        )
        .await;

    core::mem::take(&mut *locked(&seen))
}

fn answering() -> ResolverCallback<TextCodec, TextCodec> {
    Arc::new(|_, response| response.answer("subscribed".to_owned()))
}

fn notifying(
    (served, before_request): (&Served, Option<BeforeRequest>),
    (procedure, callback): (&Procedure, ResolverCallback<TextCodec, TextCodec>),
) -> Notifier<TextCodec> {
    let mut dependencies = RequestResolverDependencies::new(TextCodec, TextCodec);

    dependencies.before_request = before_request;
    served
        .services
        .get_notification_resolver(
            procedure,
            NotificationResolverDependencies::new(dependencies, TextCodec),
        )
        .expect("resolved")
        .on(callback)
        .expect("registered")
}

/// A router whose `echo` answers, whose `news` subscribes as it answers, and whose `flash` answers
/// once released, subscribed at once, or by its answer alone when it is late. Its key set and its
/// verifier answer as the test settles them. A request that names destination 7 is answered by
/// `second`, the connection behind it, which verifies [`DESTINATION`].
struct Reading {
    served: Served,
    news: Notifier<TextCodec>,
    flash: Notifier<TextCodec>,
    asks: Asks,
    settling: Settling,
    routed: Arc<Mutex<Vec<String>>>,
    released: Arc<Notify>,
}

impl Reading {
    async fn new(is_late: bool) -> Self {
        let (key_set, asks) = key_set();
        let settling = Settling::default();
        let verifying = Arc::clone(&settling);
        let routed = Arc::new(Mutex::new(Vec::new()));
        let routing = Arc::clone(&routed);
        let served = Served::new(&RouterServerOptions {
            credentials: Some(Credentials {
                audiences: vec![AUDIENCE.to_owned()],
                keys: vec![JwtKey {
                    algorithm: JwtAlgorithm::Hs256,
                    issuer: ISSUER.to_owned(),
                    jwk: jwk(),
                }],
                key_set: Some(key_set),
                verify_access_token: None,
                verify: Some(Arc::new(move |request, _| {
                    let carried = request.carried;
                    let (settle, settled) = oneshot::channel();

                    locked(&verifying).insert(carried, settle);

                    Box::pin(async move { Ok(settled.await?) })
                })),
            }),
            relay: Some(RelayOptions {
                before_route: Some(BeforeRequest::new(
                    move |request| {
                        locked(&routing).push(read_of(request.session.as_deref()));
                        true
                    },
                    None,
                )),
                verifies: Some(true),
                ..RelayOptions::default()
            }),
            ..RouterServerOptions::default()
        });

        served.transport.open(&first(), true);
        served.transport.open(&second(), true);
        served.transport.secure(&second(), true);
        served.transport.carry(&second(), true);
        served.settle().await;
        served
            .router
            .register_destination(
                RelayTarget::Connection(second()),
                &DestinationOptions {
                    audience: Some(DESTINATION.to_owned()),
                    destination_id: Some(7),
                    ..DestinationOptions::default()
                },
            )
            .expect("destination 7");
        served
            .services
            .get_request_resolver(
                &echo(),
                RequestResolverDependencies::new(TextCodec, TextCodec),
            )
            .expect("echo resolved")
            .on(Arc::new(|_, response: Response<TextCodec>| {
                response.answer("echoed".to_owned())
            }))
            .expect("echo registered");

        let news = notifying((&served, None), (&news(), answering()));
        let released = Arc::new(Notify::new());
        let releasing = Arc::clone(&released);
        let flash = notifying(
            (&served, None),
            (
                &flash(),
                Arc::new(move |_, response| {
                    let released = Arc::clone(&releasing);

                    Box::pin(async move {
                        if !is_late {
                            response
                                .register_notification()
                                .await
                                .map_err(ResolverError::other)?;
                        }

                        released.notified().await;
                        response.answer("subscribed".to_owned()).await
                    })
                }),
            ),
        );

        Self {
            served,
            news,
            flash,
            asks,
            settling,
            routed,
            released,
        }
    }

    // a request on `call_id`, which subscribes unless it is `echo`'s, taken by the router
    async fn present(
        &self,
        (call_id, procedure): (u32, &Procedure),
        (credential, carried): (Credential, Option<&str>),
    ) {
        self.presenting(header_of((call_id, procedure)), (credential, carried))
            .await;
    }

    async fn presenting(
        &self,
        header: RequestHeader,
        (credential, carried): (Credential, Option<&str>),
    ) {
        self.served.transport.deliver_message(
            &TransportMessage {
                data: bytes_of(&Envelope::Request {
                    header: RequestHeader {
                        opens_subscription: header.procedure_id != echo().procedure_id,
                        credential: Some(credential),
                        ..header
                    },
                    payload: Bytes::new(),
                }),
                credential: carried.map(str::to_owned),
                ..TransportMessage::default()
            },
            &first(),
        );
        self.served.settle().await;
    }

    // a request on `call_id` that presents an ELSEWHERE, whose verifier settles as `verify` says
    async fn carry(&self, call: (u32, &Procedure), carried: &str) {
        self.present(call, (Credential::Elsewhere, Some(carried)))
            .await;
    }

    // the verifier settled with ada's session, its data what was carried, its end in minutes
    async fn verify(&self, carried: &str, minutes: Option<i64>) {
        let settle = locked(&self.settling)
            .remove(carried)
            .expect("its verifier asked");
        let end = minutes.map(|minutes| milliseconds_of(seconds_past(minutes)));

        settle
            .send(Some(ElsewhereSession {
                id: "ada".to_owned(),
                data: Some(json!(carried)),
                end,
            }))
            .expect("its call waits still");
        self.served.settle().await;
    }

    // a request to destination 7 on call 3, and what its leg B is answered: its three envelopes
    async fn relay(&self, credential: Credential, carried: Option<&str>) {
        self.presenting(
            RequestHeader {
                destination_id: Some(7),
                ..header_of((3, &echo()))
            },
            (credential, carried),
        )
        .await;

        if let Some(carried) = carried {
            self.verify(carried, Some(120)).await;
        }

        let crossed = self.served.transport.take();
        let [(handle, Envelope::Request { header, .. })] = crossed.as_slice() else {
            panic!("one request crossed: {crossed:?}")
        };

        assert_eq!(*handle, second());
        self.served.transport.deliver(
            &Envelope::Result {
                header: ResultHeader {
                    call_id: header.call_id,
                    total: None,
                    credential: None,
                },
                payload: Bytes::from_static(b"echoed"),
            },
            &second(),
        );
        self.served.settle().await;
        assert_eq!(self.served.sent_since(), ["first result 3 echoed"]);
    }

    async fn release(&self) {
        self.released.notify_one();
        self.served.settle().await;
    }

    // ! a session kept, a JWT's of 60 minutes, then two tokens presented one after the other, the
    // second settling first when `is_reversed`: the key set has yet to give the slower one's key
    async fn renew_in_flight(is_reversed: bool, [sooner, later]: [(&str, i64); 2]) -> Self {
        let reading = Self::new(false).await;
        let [first_kid, second_kid] = if is_reversed {
            [LATE, "set-key"]
        } else {
            ["set-key", LATE]
        };

        reading
            .present((1, &news()), (token("kept", 60), None))
            .await;

        for (call_id, (name, minutes), kid) in [(3, sooner, first_kid), (5, later, second_kid)] {
            reading
                .present(
                    (call_id, &echo()),
                    (token_of((name, minutes), (&json!({}), kid)), None),
                )
                .await;
        }

        let (quick, slow) = if is_reversed { (5, 3) } else { (3, 5) };

        assert_eq!(
            reading.served.sent_since(),
            [
                "first result 1 subscribed".to_owned(),
                format!("first result {quick} echoed"),
            ],
            "the slower one waits on its key"
        );

        let mut late = jwk();

        late.insert("kid".to_owned(), json!(LATE));
        release_keys(
            &reading.asks,
            &[JwtSetKey {
                algorithm: JwtAlgorithm::Hs256,
                jwk: late,
            }],
        );
        reading.served.settle().await;
        assert_eq!(
            reading.served.sent_since(),
            [format!("first result {slow} echoed")]
        );

        reading
    }
}

// the instant `minutes` past the start, in seconds since the epoch
const fn seconds_past(minutes: i64) -> i64 {
    NOW.saturating_add(minutes.saturating_mul(60))
}

fn milliseconds_of(seconds: i64) -> f64 {
    // * whole seconds below 2^32, which a double holds
    f64::from(u32::try_from(seconds).expect("an instant of this century")) * 1_000.0
}

fn grace() -> SessionIdentifier {
    SessionIdentifier::Sub {
        issuer: ISSUER.to_owned(),
        sub: "grace".to_owned(),
    }
}

/// A server whose connection `first` subscribed to `news` in no session.
struct InNone {
    clock: Arc<SteppingClock>,
    transport: Arc<ScriptedServer>,
    server: Server,
    news: Notifier<TextCodec>,
    seen: Arc<Mutex<Vec<Option<CallSession>>>>,
}

impl InNone {
    async fn new() -> Self {
        let clock = SteppingClock::new(super::january_first());
        let transport = ScriptedServer::new(Arc::<SteppingClock>::clone(&clock));
        let server = Server::new(
            Arc::<ScriptedServer>::clone(&transport),
            &ServerOptions::default(),
        )
        .expect("a server");
        let news = server
            .services()
            .get_notification_resolver(
                &news(),
                NotificationResolverDependencies::new(
                    RequestResolverDependencies::new(TextCodec, TextCodec),
                    TextCodec,
                ),
            )
            .expect("news resolved")
            .on(Arc::new(|_, response: Response<TextCodec>| {
                response.answer("subscribed".to_owned())
            }))
            .expect("news registered");

        transport.open(&first(), true);
        transport.deliver(&subscribing_of(1), &first());
        clock.settle().await;
        transport.take();

        Self {
            clock,
            transport,
            server,
            news,
            seen: Arc::default(),
        }
    }

    // notifies `payload` to each subscriber whose session's data is `name`, what it read kept
    async fn notify_named(&self, payload: &str, name: &'static str) {
        let seeing = Arc::clone(&self.seen);

        self.news
            .notify(
                payload.to_owned(),
                &NotifyOptions::default().filter(Arc::new(move |subscriber| {
                    let session = subscriber.session.as_deref();

                    locked(&seeing).push(session.cloned());
                    session.and_then(|session| session.data.as_ref()) == Some(&json!(name))
                })),
            )
            .await;
    }

    // what the connection heard, once everyone was notified after the rest
    async fn heard(&self) -> Vec<String> {
        self.news
            .notify("to all".to_owned(), &NotifyOptions::default())
            .await;
        self.clock.settle().await;
        self.transport
            .take()
            .iter()
            .map(|(_, envelope)| match envelope {
                Envelope::Notification { payload, .. } => text_of(payload),
                Envelope::Request { .. }
                | Envelope::Result { .. }
                | Envelope::Failure { .. }
                | Envelope::Chunk { .. }
                | Envelope::Credit { .. }
                | Envelope::Cancel { .. } => panic!("a notification: {envelope:?}"),
            })
            .collect()
    }
}

#[tokio::test]
async fn hands_the_filter_no_session_for_a_subscription_held_in_none() {
    let subscribed = InNone::new().await;

    subscribed.notify_named("to admins", "admin").await;
    assert_eq!(subscribed.heard().await, ["to all"]);
    assert_eq!(*locked(&subscribed.seen), [None]);
}

#[tokio::test]
async fn hands_the_filter_the_connection_s_session_as_it_is_when_the_notification_goes() {
    let subscribed = InNone::new().await;
    let sessions = subscribed.server.sessions();
    let session_of = |name: &str| {
        let mut session = sessions.create(first());

        session.data = Some(json!(name));
        session
    };

    subscribed.notify_named("before", "ada").await;
    sessions
        .set(session_of("ada"))
        .expect("a valid session")
        .await
        .expect("stored");
    subscribed.notify_named("as ada", "ada").await;
    sessions
        .update_data(session_of("bob"))
        .await
        .expect("updated");
    subscribed.notify_named("as bob", "ada").await;
    // a new session, in place of the one before
    sessions
        .set(session_of("ada"))
        .expect("a valid session")
        .await
        .expect("stored");
    subscribed.notify_named("as ada again", "ada").await;

    assert_eq!(
        subscribed.heard().await,
        ["as ada", "as ada again", "to all"]
    );
    assert_eq!(
        *locked(&subscribed.seen),
        [None, Some("ada"), Some("bob"), Some("ada")].map(|name| {
            name.map(|name| CallSession {
                data: Some(json!(name)),
                ..CallSession::default()
            })
        })
    );
}

// spec 13.10
#[tokio::test]
async fn keeps_the_data_of_the_jwt_whose_end_the_session_keeps_in_either_order_they_settle_while_it_is_kept()
 {
    for is_reversed in [false, true] {
        let reading = Reading::renew_in_flight(is_reversed, [("of 120", 120), ("of 90", 90)]).await;

        assert_eq!(
            reads_of(&reading.news).await,
            ["of 120: 120"],
            "{is_reversed}"
        );
        assert_eq!(reading.served.reported(), Vec::<String>::new());
    }
}

// spec 13.10
#[tokio::test]
async fn keeps_the_data_of_the_jwt_that_ends_last_when_one_that_ends_sooner_is_presented_after_it()
{
    let reading = Reading::new(false).await;

    reading
        .present((1, &news()), (token("of 60", 60), None))
        .await;
    assert_eq!(reads_of(&reading.news).await, ["of 60: 60"]);
    reading
        .present((3, &echo()), (token("of 120", 120), None))
        .await;
    assert_eq!(reads_of(&reading.news).await, ["of 120: 120"]);
    reading
        .present((5, &echo()), (token("of 30", 30), None))
        .await;
    assert_eq!(reads_of(&reading.news).await, ["of 120: 120"]);
}

// spec 13.10
#[tokio::test]
async fn keeps_the_data_of_the_jwt_that_ends_last_when_one_that_ends_sooner_subscribes() {
    let reading = Reading::new(false).await;

    reading
        .present((1, &news()), (token("of 120", 120), None))
        .await;
    reading
        .present((3, &flash()), (token("of 30", 30), None))
        .await;
    assert_eq!(reads_of(&reading.flash).await, ["of 120: 120"]);
    reading.release().await;
    assert_eq!(reads_of(&reading.flash).await, ["of 120: 120"]);
    assert_eq!(reads_of(&reading.news).await, ["of 120: 120"]);
}

// spec 13.10
#[tokio::test]
async fn gives_a_session_the_data_of_the_jwt_presented_last_when_two_end_together_in_either_order_they_settle_while_it_is_kept()
 {
    for is_reversed in [false, true] {
        let reading = Reading::renew_in_flight(
            is_reversed,
            [("presented first", 60), ("presented last", 60)],
        )
        .await;

        assert_eq!(
            reads_of(&reading.news).await,
            ["presented last: 60"],
            "{is_reversed}"
        );
    }
}

// spec 13.10
#[tokio::test]
async fn takes_nothing_of_a_credential_that_settled_before_its_session_was_kept() {
    let reading = Reading::new(false).await;

    reading
        .present((1, &echo()), (token("of 120", 120), None))
        .await;
    reading
        .present((3, &news()), (token("of 60", 60), None))
        .await;
    assert_eq!(reads_of(&reading.news).await, ["of 60: 60"]);

    // presented after the one that opens its session, and settled before it
    let carrying = Reading::new(false).await;

    carrying.carry((1, &news()), "opening").await;
    carrying.carry((3, &echo()), "settled before").await;
    carrying.verify("settled before", Some(120)).await;
    carrying.verify("opening", Some(60)).await;
    assert_eq!(
        carrying.served.sent_since(),
        ["first result 3 echoed", "first result 1 subscribed"]
    );
    assert_eq!(reads_of(&carrying.news).await, ["opening: 60"]);
}

// spec 13.10
#[tokio::test]
async fn gives_an_elsewhere_s_session_what_its_verifier_made_of_the_call_that_came_last_its_end_none_or_sooner_in_either_order_they_settle_while_it_is_kept()
 {
    for is_reversed in [false, true] {
        for (minutes, expected) in [(None, "came last: no end"), (Some(10), "came last: 90")] {
            let reading = Reading::new(false).await;
            let mut order = [("came first", Some(90)), ("came last", minutes)];

            reading.carry((1, &news()), "kept").await;
            reading.verify("kept", Some(60)).await;
            reading.carry((3, &echo()), "came first").await;
            reading.carry((5, &echo()), "came last").await;

            if is_reversed {
                order.reverse();
            }

            for (carried, minutes) in order {
                reading.verify(carried, minutes).await;
            }

            assert_eq!(
                reads_of(&reading.news).await,
                [expected],
                "{is_reversed} {minutes:?}"
            );
        }
    }
}

// spec 13.10
#[tokio::test]
async fn hands_the_filter_an_elsewhere_s_session_with_no_data_once_the_credential_that_gave_it_has_ended_and_with_the_next_call_s_data_after()
 {
    let reading = Reading::new(false).await;

    reading.carry((1, &news()), "of 480").await;
    reading.verify("of 480", Some(480)).await;
    reading.carry((3, &echo()), "of 10").await;
    reading.verify("of 10", Some(10)).await;
    reading
        .served
        .clock
        .advance(Duration::from_mins(10).saturating_sub(AN_INSTANT))
        .await;
    assert_eq!(reads_of(&reading.news).await, ["of 10: 480"]);
    reading.served.clock.advance(AN_INSTANT).await;

    let seen = Arc::new(Mutex::new(Vec::new()));
    let seeing = Arc::clone(&seen);

    reading
        .news
        .notify(
            "read".to_owned(),
            &NotifyOptions::default().filter(Arc::new(move |subscriber| {
                locked(&seeing).push(subscriber.session.as_deref().cloned());
                false
            })),
        )
        .await;
    assert_eq!(
        *locked(&seen),
        [Some(CallSession {
            data: None,
            end: Some(seconds_past(480).saturating_mul(1_000)),
            identifier: Some(SessionIdentifier::Id {
                id: "ada".to_owned()
            }),
        })]
    );

    reading.carry((5, &echo()), "of 31").await;
    reading.verify("of 31", Some(31)).await;
    assert_eq!(reads_of(&reading.news).await, ["of 31: 480"]);
}

// spec 13.10
#[tokio::test]
async fn hands_the_filter_the_call_s_own_session_once_its_session_ended_before_its_answer() {
    let reading = Reading::new(false).await;

    reading
        .present((1, &news()), (token("of 120", 120), None))
        .await;
    reading
        .present((3, &flash()), (token("of 30", 30), None))
        .await;
    assert_eq!(reads_of(&reading.flash).await, ["of 120: 120"]);
    reading.served.sent_since();
    reading.served.router.end_session(grace()).await;
    reading.served.settle().await;
    assert_eq!(
        reading.served.sent_since(),
        ["first failure 1 SESSION_REQUIRED"]
    );
    assert_eq!(reads_of(&reading.flash).await, ["of 30: 30"]);

    // nor is it read past that end, its call still in flight
    reading.served.clock.advance(Duration::from_mins(30)).await;
    assert_eq!(reads_of(&reading.flash).await, ["no data: 30"]);
}

// a call in flight whose session ended opens it anew as it is answered, and its own end is the
// session's
async fn ends_with_its_own((reading, left): (&Reading, &[&str])) {
    reading.served.settle().await;
    reading.release().await;
    assert_eq!(
        reading.served.sent_since(),
        [left, &["first result 3 subscribed"]].concat()
    );
    assert_eq!(reads_of(&reading.flash).await, ["of 30: 30"]);
    reading
        .served
        .clock
        .advance(Duration::from_mins(30).saturating_sub(AN_INSTANT))
        .await;
    assert_eq!(reading.served.sent_since(), Vec::<String>::new());
    reading.served.clock.advance(AN_INSTANT).await;
    assert_eq!(
        reading.served.sent_since(),
        ["first failure 3 SESSION_REQUIRED"]
    );
    assert_eq!(reading.served.reported(), Vec::<String>::new());
}

async fn joined_in_flight(is_late: bool) -> Reading {
    let reading = Reading::new(is_late).await;

    reading
        .present((1, &news()), (token("of 120", 120), None))
        .await;
    reading
        .present((3, &flash()), (token("of 30", 30), None))
        .await;
    assert_eq!(reading.served.sent_since(), ["first result 1 subscribed"]);

    reading
}

// spec 13.10
#[tokio::test]
async fn ends_a_session_opened_anew_with_the_credential_that_opened_it_never_with_the_end_kept_before()
 {
    let reading = joined_in_flight(false).await;

    reading.served.router.end_session(grace()).await;
    ends_with_its_own((&reading, &["first failure 1 SESSION_REQUIRED"])).await;
}

// spec 13.10
#[tokio::test]
async fn ends_a_session_opened_anew_with_the_credential_that_opened_it_its_last_subscription_gone_before_the_answer()
 {
    let reading = joined_in_flight(true).await;

    reading.served.transport.deliver(&cancel_of(1), &first());
    ends_with_its_own((&reading, &[])).await;
}

// spec 13.10, 14.3
#[tokio::test]
async fn gives_a_session_nothing_of_a_jwt_its_relay_verified_for_a_destination_alone_neither_its_data_nor_its_end()
 {
    // a later end, then the same end, which the one presented last would take
    for minutes in [120, 60] {
        let reading = Reading::new(false).await;

        reading
            .present((1, &news()), (token("here", 60), None))
            .await;
        reading.served.sent_since();
        reading
            .relay(
                token_of(
                    ("there", minutes),
                    (&json!({"aud": DESTINATION, "roles": ["admin"]}), "set-key"),
                ),
                None,
            )
            .await;

        // its call ran with its own data and its own end
        assert_eq!(*locked(&reading.routed), [format!("there: {minutes}")]);
        assert_eq!(reads_of(&reading.news).await, ["here: 60"]);
        reading
            .served
            .clock
            .advance(Duration::from_mins(60).saturating_sub(AN_INSTANT))
            .await;
        assert_eq!(reading.served.sent_since(), Vec::<String>::new());
        reading.served.clock.advance(AN_INSTANT).await;
        assert_eq!(
            reading.served.sent_since(),
            ["first failure 1 SESSION_REQUIRED"]
        );
        assert_eq!(reading.served.reported(), Vec::<String>::new());
    }
}

// spec 13.10, 14.3
#[tokio::test]
async fn gives_a_session_the_data_and_the_end_of_a_jwt_its_relay_verified_once_its_audience_names_this_side_too()
 {
    let reading = Reading::new(false).await;
    let audiences = json!([AUDIENCE, DESTINATION]);

    reading
        .present(
            (1, &news()),
            (
                token_of(("first", 60), (&json!({"aud": audiences}), "set-key")),
                None,
            ),
        )
        .await;
    reading.served.sent_since();
    reading
        .relay(
            token_of(
                ("second", 120),
                (&json!({"aud": audiences, "roles": ["admin"]}), "set-key"),
            ),
            None,
        )
        .await;
    assert_eq!(reads_of(&reading.news).await, ["second: 120"]);
    reading.served.clock.advance(Duration::from_mins(61)).await;
    reading
        .news
        .notify(
            "to admins".to_owned(),
            &NotifyOptions::default().filter(Arc::new(|subscriber| {
                roles_of(subscriber.session.as_deref()).contains(&"admin".to_owned())
            })),
        )
        .await;
    reading.served.settle().await;
    assert_eq!(
        reading.served.sent_since(),
        ["first notification 1 to admins"]
    );
    reading.served.clock.advance(Duration::from_mins(59)).await;
    assert_eq!(
        reading.served.sent_since(),
        ["first failure 1 SESSION_REQUIRED"]
    );
    assert_eq!(reading.served.reported(), Vec::<String>::new());
}

// spec 13.10, 14.3
#[tokio::test]
async fn gives_an_elsewhere_s_session_what_its_verifier_made_of_a_relayed_call() {
    let reading = Reading::new(false).await;

    reading.carry((1, &news()), "here").await;
    reading.verify("here", Some(60)).await;
    reading.served.sent_since();
    reading.relay(Credential::Elsewhere, Some("relayed")).await;
    assert_eq!(reads_of(&reading.news).await, ["relayed: 120"]);
}

fn claims_of(session: Option<&CallSession>) -> Option<&Value> {
    session.and_then(|session| session.data.as_ref())
}

// the roles a token's claims set names
fn roles_of(session: Option<&CallSession>) -> Vec<String> {
    claims_of(session)
        .and_then(|claims| claims.get("roles"))
        .and_then(Value::as_array)
        .map_or_default(|roles| {
            roles
                .iter()
                .filter_map(|role| role.as_str().map(str::to_owned))
                .collect()
        })
}

// spec 13.10
#[tokio::test]
async fn leaves_out_a_role_withdrawn_while_its_token_still_holds_once_the_hook_and_the_filter_read_it_withdrawn()
 {
    let served = Served::new(&RouterServerOptions {
        credentials: Some(Credentials {
            audiences: vec![AUDIENCE.to_owned()],
            keys: vec![JwtKey {
                algorithm: JwtAlgorithm::Hs256,
                issuer: ISSUER.to_owned(),
                jwk: jwk(),
            }],
            ..Credentials::default()
        }),
        ..RouterServerOptions::default()
    });
    let withdrawn = Arc::new(Mutex::new(Vec::<Value>::new()));
    let withdrawing = Arc::clone(&withdrawn);
    // what both the hook and the filter ask
    let is_admin = Arc::new(move |session: Option<&CallSession>| {
        let is_withdrawn = claims_of(session)
            .and_then(|claims| claims.get("jti"))
            .is_some_and(|jti| locked(&withdrawing).contains(jti));

        !is_withdrawn && roles_of(session).contains(&"admin".to_owned())
    });
    let hook = || {
        let is_admin = Arc::clone(&is_admin);

        Some(BeforeRequest::new(
            move |request| is_admin(request.session.as_deref()),
            None,
        ))
    };
    let released = Arc::new(Notify::new());
    let releasing = Arc::clone(&released);
    let news_notifier = notifying((&served, hook()), (&news(), answering()));
    let flash_notifier = notifying(
        (&served, hook()),
        (
            &flash(),
            Arc::new(move |_, response| {
                let released = Arc::clone(&releasing);

                Box::pin(async move {
                    released.notified().await;
                    response.answer("subscribed".to_owned()).await
                })
            }),
        ),
    );
    let to_admins = NotifyOptions::default().filter(Arc::new({
        let is_admin = Arc::clone(&is_admin);

        move |subscriber| is_admin(subscriber.session.as_deref())
    }));
    let subscribe = |call_id: u32, procedure: &Procedure| {
        served.transport.deliver(
            &Envelope::Request {
                header: RequestHeader {
                    opens_subscription: true,
                    credential: Some(token_of(
                        ("one", 60),
                        (&json!({"jti": "one", "roles": ["admin"]}), "set-key"),
                    )),
                    ..header_of((call_id, procedure))
                },
                payload: Bytes::new(),
            },
            &first(),
        );
    };

    served.transport.open(&first(), true);
    subscribe(1, &news());
    // admitted while the role holds, and answered once it is withdrawn
    subscribe(3, &flash());
    served.settle().await;
    news_notifier
        .notify("to admins".to_owned(), &to_admins)
        .await;
    locked(&withdrawn).push(json!("one"));

    for options in [&to_admins, &NotifyOptions::default()] {
        news_notifier.notify("after".to_owned(), options).await;
    }

    served.router.end_session(grace()).await;
    served.settle().await;
    released.notify_one();
    served.settle().await;

    for options in [&to_admins, &NotifyOptions::default()] {
        flash_notifier.notify("after".to_owned(), options).await;
    }

    subscribe(5, &news());
    served.settle().await;
    assert_eq!(
        served.sent_since(),
        [
            "first result 1 subscribed",
            "first notification 1 to admins",
            "first notification 1 after",
            "first failure 1 SESSION_REQUIRED",
            "first result 3 subscribed",
            "first notification 3 after",
            "first failure 5 ACCESS_DENIED",
        ]
    );
    assert_eq!(served.reported(), Vec::<String>::new());
}
