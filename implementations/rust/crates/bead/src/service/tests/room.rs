//! The connections a service's server names: a room whose members joined it over a scripted
//! transport, and whom `to`, `to_each` and `to_others` reach.

use core::time::Duration;
use std::sync::{Arc, Mutex};

use bytes::Bytes;

use super::locked;
use crate::credentials::{Credentials, ElsewhereSession};
use crate::envelope::payloads::{CodecRefusal, PayloadCodec, TextCodec};
use crate::envelope::{Credential, Envelope, RequestHeader, ResultHeader};
use crate::failures::errors::CallError;
use crate::router::types::{ConnectionHandle, Recipients, TransportMessage};
use crate::server::{Server, ServerOptions};
use crate::service::identity::Procedure;
use crate::service::manager::{Command, CommandOptions, CommandRequester, Notifier, NotifyOptions};
use crate::service::{
    AdmissionRule, Descriptor, DescriptorInit, NotifyingDescriptor, ServiceConnection,
    ServiceConnections, ServiceProcedure, ServiceServer, ServiceServerOptions, command_of,
    notifying_of,
};
use crate::testing::SteppingClock;
use crate::testing::pair::echo;
use crate::testing::scripted::{ScriptedServer, bytes_of, handle_of};
use crate::transport::ServerTransport;

// ── The room ─────────────────────────────────────────────────────────────────────────────────

// each value written, in order
type Encoded = Arc<Mutex<Vec<String>>>;

// text, each value it writes kept
#[derive(Debug, Clone)]
struct Said {
    encoded: Encoded,
}

impl PayloadCodec for Said {
    type Value = String;

    fn decode(&self, bytes: &Bytes) -> Result<String, CodecRefusal> {
        TextCodec.decode(bytes)
    }

    fn encode(&self, value: &String) -> Result<Bytes, CodecRefusal> {
        locked(&self.encoded).push(value.clone());

        TextCodec.encode(value)
    }

    fn encoding(&self) -> &'static str {
        TextCodec.encoding()
    }
}

// the room's one command and its one notifier, as generated code writes a service's
#[derive(Debug, Clone)]
struct RoomCommands {
    ask_name: Command<TextCodec, TextCodec>,
}

#[derive(Debug, Clone)]
struct RoomNotifiers {
    join: Notifier<Said>,
}

fn described((id, name): (u16, &str)) -> DescriptorInit<TextCodec, TextCodec> {
    DescriptorInit {
        procedure: Procedure {
            service_id: 11,
            procedure_id: id,
            service_revision: 1,
            procedure_name: name.to_owned(),
            procedure_kind: None,
            ..echo()
        },
        admission: AdmissionRule::None,
        failures: vec![],
        request: TextCodec,
        result: TextCodec,
        validate: None,
    }
}

struct Room {
    clock: Arc<SteppingClock>,
    transport: Arc<ScriptedServer>,
    server: Server,
    service: ServiceServer,
    ask_name: CommandRequester<TextCodec, TextCodec>,
    notify: RoomNotifiers,
    encoded: Encoded,
}

impl Room {
    // the room, before its offer and with nobody in it
    fn built() -> Self {
        let clock = SteppingClock::new(crate::testing::instants::new_year());
        let transport = ScriptedServer::new(Arc::<SteppingClock>::clone(&clock));
        let carried: Arc<dyn ServerTransport> = Arc::<ScriptedServer>::clone(&transport);
        // a credential carried beside a call holds, and names its session
        let server = Server::new(
            carried,
            &ServerOptions {
                credentials: Some(Credentials {
                    verify: Some(Arc::new(|request, _signal| {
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
                ..ServerOptions::default()
            },
        )
        .expect("a server");
        let encoded = Encoded::default();
        let join: NotifyingDescriptor<TextCodec, TextCodec, Said> = notifying_of(
            described((1, "join")),
            Said {
                encoded: Arc::clone(&encoded),
            },
        )
        .expect("join");
        let ask_name: Descriptor<TextCodec, TextCodec> =
            command_of(described((2, "askName"))).expect("askName");
        let service = ServiceServer::new(
            vec![
                ServiceProcedure::from(&join),
                ServiceProcedure::from(&ask_name),
            ],
            &ServiceServerOptions::default(),
        )
        .expect("the room's service");

        service
            .on_notifying(
                &join,
                Arc::new(|_, response| response.answer("joined".to_owned())),
            )
            .expect("join registered");

        Self {
            clock,
            transport,
            server,
            ask_name: service.command_of(&ask_name).expect("askName's requester"),
            notify: RoomNotifiers {
                join: service.notifier_of(&join).expect("join's notifier"),
            },
            service,
            encoded,
        }
    }

    // the room, offered, and ada, bob and eve in it
    async fn open() -> Self {
        let room = Self::built();

        room.service.offer(&room.server).expect("offered");

        for name in ["ada", "bob", "eve"] {
            room.transport.open(&member(name), true);
            room.join(&member(name), (1, None)).await;
        }

        room
    }

    // a call to `join` on a connection, by its id and the credential carried beside it
    async fn join(&self, handle: &ConnectionHandle, (call_id, carried): (u32, Option<&str>)) {
        self.transport.deliver_message(
            &TransportMessage {
                data: bytes_of(&Envelope::Request {
                    header: RequestHeader {
                        call_id,
                        service_id: 11,
                        procedure_id: 1,
                        credential: carried.map(|_| Credential::Elsewhere),
                        destination_id: None,
                        opens_subscription: true,
                        paced: false,
                        total: None,
                    },
                    payload: Bytes::new(),
                }),
                credential: carried.map(str::to_owned),
                ..TransportMessage::default()
            },
            handle,
        );
        self.clock.settle().await;

        let answered = self.transport.take();

        assert!(
            matches!(answered.as_slice(), [(on, Envelope::Result { header, .. })]
                if on == handle && header.call_id == call_id),
            "joined: {answered:?}"
        );
    }

    fn to(
        &self,
        connection_handle: &ConnectionHandle,
    ) -> ServiceConnection<RoomCommands, RoomNotifiers> {
        ServiceConnection::new(
            RoomCommands {
                ask_name: self.ask_name.to(connection_handle),
            },
            self.notifiers_to(&Recipients::To(Arc::clone(connection_handle))),
        )
    }

    fn to_each<'handle, Handles>(
        &self,
        connection_handles: Handles,
    ) -> ServiceConnections<RoomNotifiers>
    where
        Handles: IntoIterator<Item = &'handle ConnectionHandle>,
    {
        ServiceConnections::new(self.notifiers_to(&Recipients::to_each(connection_handles)))
    }

    fn to_others(&self, connection_handle: &ConnectionHandle) -> ServiceConnections<RoomNotifiers> {
        ServiceConnections::new(
            self.notifiers_to(&Recipients::ToOthers(Arc::clone(connection_handle))),
        )
    }

    fn notifiers_to(&self, recipients: &Recipients) -> RoomNotifiers {
        RoomNotifiers {
            join: self.notify.join.addressed(recipients),
        }
    }

    // each notification sent since, as its connection, its call and what it says
    async fn heard(&self) -> Vec<(ConnectionHandle, u32, String)> {
        self.clock.settle().await;

        self.transport
            .take()
            .into_iter()
            .map(|(handle, envelope)| {
                let Envelope::Notification { header, payload } = envelope else {
                    panic!("a notification, not {envelope:?}");
                };

                (
                    handle,
                    header.call_id,
                    String::from_utf8(payload.to_vec()).expect("text"),
                )
            })
            .collect()
    }

    // who heard what `join` notified, by name: what is said last, to everyone, is the first that
    // each other member hears
    async fn reached(&self, (join, options): (&Notifier<Said>, &NotifyOptions)) -> Vec<String> {
        join.notify("hi".to_owned(), options).await;
        self.notify
            .join
            .notify("last".to_owned(), &NotifyOptions::default())
            .await;

        let heard = self.heard().await;
        let (said, last): (Vec<_>, Vec<_>) =
            heard.iter().partition(|(_, _, payload)| payload == "hi");
        let mut names: Vec<String> = said.iter().map(|(handle, _, _)| name_of(handle)).collect();

        assert!(
            last.iter().all(|(_, _, payload)| payload == "last"),
            "{heard:?}"
        );
        assert_eq!(
            heard.iter().rposition(|(_, _, payload)| payload == "hi"),
            said.len().checked_sub(1),
            "what is said last goes last"
        );
        names.sort_unstable();
        names
    }

    // answers the command sent on `handle` by its member's name
    async fn answer(&self, handle: &ConnectionHandle) {
        self.clock.settle().await;

        let sent = self.transport.take();
        let [(on, Envelope::Request { header, .. })] = sent.as_slice() else {
            panic!("one command, not {sent:?}");
        };

        assert_eq!(on, handle, "on its connection alone");
        self.transport.deliver(
            &Envelope::Result {
                header: ResultHeader {
                    call_id: header.call_id,
                    total: None,
                    credential: None,
                },
                payload: Bytes::from(name_of(handle)),
            },
            handle,
        );
    }
}

const NAMES: [(&str, u16); 3] = [("ada", 1), ("bob", 2), ("eve", 3)];

fn member(name: &str) -> ConnectionHandle {
    NAMES
        .iter()
        .find(|(known, _)| *known == name)
        .map(|(_, ordinal)| handle_of(*ordinal))
        .expect("a member")
}

fn name_of(handle: &ConnectionHandle) -> String {
    NAMES
        .iter()
        .find(|(_, ordinal)| handle_of(*ordinal) == *handle)
        .map(|(name, _)| (*name).to_owned())
        .expect("a member's connection")
}

fn default() -> NotifyOptions {
    NotifyOptions::default()
}

// a command to a connection that is not open fails as a call that found it closed
async fn is_not_open(ask_name: &Command<TextCodec, TextCodec>) {
    let failed = ask_name
        .call("who?".to_owned(), &CommandOptions::default())
        .expect("a call")
        .await
        .expect_err("no connection answers");

    assert!(
        matches!(&failed, CallError::Disconnected(reason)
            if reason.contains("is not an open connection")),
        "{failed:?}"
    );
}

// ── The helpers ──────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn refuses_a_command_called_before_its_service_is_offered_at_the_call() {
    let room = Room::built();
    let ada = member("ada");
    let caller = room.to(&ada);

    room.transport.open(&ada, true);
    // * refused by the call, never by its future
    assert_eq!(
        caller
            .command()
            .ask_name
            .call("who?".to_owned(), &CommandOptions::default())
            .expect_err("called before the offer")
            .message(),
        "askName is a command made as its service is offered, not before"
    );

    room.service.offer(&room.server).expect("offered");

    // what `to` gave before the offer works after it
    let call = caller
        .command()
        .ask_name
        .call("who?".to_owned(), &CommandOptions::default())
        .expect("called after the offer");

    room.answer(&ada).await;
    assert_eq!(call.await.expect("answered"), "ada");
    room.join(&ada, (1, None)).await;
    assert_eq!(
        room.reached((&caller.notify().join, &default())).await,
        ["ada"]
    );
}

#[tokio::test]
async fn sends_one_connection_a_command_and_a_notification_by_to() {
    let room = Room::open().await;
    let bob = member("bob");
    let caller = room.to(&bob);
    let call = caller
        .command()
        .ask_name
        .call(
            "who?".to_owned(),
            &CommandOptions::default().timeout(Duration::from_secs(1)),
        )
        .expect("a call");

    room.answer(&bob).await;
    assert_eq!(call.await.expect("answered"), "bob");
    assert_eq!(
        room.reached((&caller.notify().join, &default())).await,
        ["bob"]
    );
}

#[tokio::test]
async fn notifies_by_to_every_session_the_connection_holds_and_no_other_connection() {
    let room = Room::open().await;
    let (ada, bob) = (member("ada"), member("bob"));

    // each subscribed in its connection's session already, and in grace's now, whom it presents
    for handle in [&ada, &bob] {
        room.join(handle, (3, Some("grace"))).await;
    }

    room.to(&ada)
        .notify()
        .join
        .notify("one".to_owned(), &default())
        .await;
    room.notify.join.notify("last".to_owned(), &default()).await;

    let mut heard = room.heard().await;

    heard.sort_unstable();

    let mut expected = vec![
        (Arc::clone(&ada), 1, "last".to_owned()),
        (Arc::clone(&ada), 1, "one".to_owned()),
        (Arc::clone(&ada), 3, "last".to_owned()),
        (ada, 3, "one".to_owned()),
        (Arc::clone(&bob), 1, "last".to_owned()),
        (bob, 3, "last".to_owned()),
        (member("eve"), 1, "last".to_owned()),
    ];

    expected.sort_unstable();
    assert_eq!(heard, expected);
}

#[tokio::test]
async fn notifies_each_connection_of_a_list_once_one_given_twice_among_them_and_nobody_for_an_empty_list()
 {
    let room = Room::open().await;
    let (ada, eve) = (member("ada"), member("eve"));
    let twice = room.to_each([&eve, &ada, &eve]);
    // * whatever iterates
    let of_a_set = room.to_each(&std::collections::BTreeSet::from([Arc::clone(&ada)]));
    let nobody = room.to_each([]);

    assert_eq!(
        room.reached((&twice.notify().join, &default())).await,
        ["ada", "eve"]
    );
    assert_eq!(
        room.reached((&of_a_set.notify().join, &default())).await,
        ["ada"]
    );
    assert_eq!(
        room.reached((&nobody.notify().join, &default())).await,
        Vec::<String>::new()
    );
}

#[tokio::test]
async fn reads_a_list_of_connections_as_it_is_given_never_as_it_grows_after() {
    let room = Room::open().await;
    let mut joined = vec![member("ada")];
    let given = room.to_each(&joined);

    joined.push(member("bob"));

    assert_eq!(
        room.reached((&given.notify().join, &default())).await,
        ["ada"]
    );
}

#[tokio::test]
async fn notifies_every_connection_but_the_one_to_others_names() {
    let room = Room::open().await;
    let others = room.to_others(&member("bob"));

    assert_eq!(
        room.reached((&others.notify().join, &default())).await,
        ["ada", "eve"]
    );
}

#[tokio::test]
async fn passes_over_a_handle_no_connection_has_and_fails_a_command_to_it() {
    let room = Room::open().await;
    let nobody: ConnectionHandle = Arc::from("nobody");
    let gone = room.to(&nobody);
    let among = room.to_each([&nobody, &member("ada")]);
    let others = room.to_others(&nobody);

    assert_eq!(
        room.reached((&gone.notify().join, &default())).await,
        Vec::<String>::new()
    );
    assert_eq!(
        room.reached((&among.notify().join, &default())).await,
        ["ada"]
    );
    assert_eq!(
        room.reached((&others.notify().join, &default())).await,
        ["ada", "bob", "eve"]
    );
    is_not_open(&gone.command().ask_name).await;
}

#[tokio::test]
async fn keeps_by_the_filter_among_the_connections_each_helper_names() {
    let room = Room::open().await;
    let (ada, bob) = (member("ada"), member("bob"));
    let left_out = Arc::clone(&ada);
    let options = NotifyOptions::default().filter(Arc::new(move |subscriber| {
        subscriber.connection_handle != left_out
    }));
    let (to, each, others) = (
        room.to(&ada),
        room.to_each([&ada, &bob]),
        room.to_others(&bob),
    );

    assert_eq!(
        room.reached((&room.notify.join, &options)).await,
        ["bob", "eve"]
    );
    assert_eq!(
        room.reached((&to.notify().join, &options)).await,
        Vec::<String>::new()
    );
    assert_eq!(room.reached((&each.notify().join, &options)).await, ["bob"]);
    assert_eq!(
        room.reached((&others.notify().join, &options)).await,
        ["eve"]
    );
}

#[tokio::test]
async fn encodes_a_notification_once_for_the_connections_of_a_list() {
    let room = Room::open().await;
    let everyone = room.to_each(&NAMES.map(|(name, _)| member(name)));

    assert_eq!(
        room.reached((&everyone.notify().join, &default())).await,
        ["ada", "bob", "eve"]
    );
    assert_eq!(*locked(&room.encoded), ["hi", "last"]);
}

#[tokio::test]
async fn reaches_nobody_through_what_to_gave_once_its_connection_closed_and_fails_its_command() {
    let room = Room::open().await;
    let bob = member("bob");
    let caller = room.to(&bob);

    room.transport.close_connection(&bob);
    room.clock.settle().await;

    assert_eq!(
        room.reached((&caller.notify().join, &default())).await,
        Vec::<String>::new()
    );
    is_not_open(&caller.command().ask_name).await;
}

// a platform's shape: each helper gives another notifier, whose connections replace those of the one
// it is called on
#[tokio::test]
async fn a_helper_replaces_whom_a_notifier_was_given_before() {
    let room = Room::open().await;
    let (ada, bob) = (member("ada"), member("bob"));
    let join = &room.notify.join;

    for (notifier, expected) in [
        (join.to(&ada).to(&bob), vec!["bob"]),
        (join.to(&ada).to_others(&bob), vec!["ada", "eve"]),
        (
            join.to_others(&ada).to_each([&ada, &bob]),
            vec!["ada", "bob"],
        ),
        (
            join.to(&ada).addressed(&Recipients::Every),
            vec!["ada", "bob", "eve"],
        ),
    ] {
        assert_eq!(
            room.reached((&notifier, &default())).await,
            expected,
            "{notifier:?}"
        );
    }
}

// a platform's shape: what `to` gives is owned and `Send`, so a task of its own may keep it
#[tokio::test]
async fn to_keeps_what_it_gives_for_a_task_of_its_own() {
    let room = Room::open().await;
    let caller = room.to(&member("eve"));

    crate::testing::spawn(async move {
        for said in ["one", "two"] {
            caller
                .notify()
                .join
                .notify(said.to_owned(), &NotifyOptions::default())
                .await;
        }
    })
    .await
    .expect("its task done");

    assert_eq!(
        room.heard().await,
        [
            (member("eve"), 1, "one".to_owned()),
            (member("eve"), 1, "two".to_owned())
        ]
    );
}
