# 0040 — A broker's adapter offers bytes at topics, and Bead keeps its own credit, credential and heartbeat

- **Status**: accepted
- **Scope**: the protocol, and every implementation's core: in [`spec/spec.md`](../../spec/spec.md),
  the credential a broker's transport carries, its security and who may serve a name, in 15.22; a
  broker that paces no call, what waits for it, nothing retained, and the bounds of a participant and
  its server's transport, in 15.23; the adapter's contract and the in-memory broker, in 15.24; the
  password an adapter is given or asks, which crosses off the machine under TLS or over a leg its
  application says is secured elsewhere, and a broker URL that holds no user information, in 15.26
  and 15.33, and the rows of `connectTimeout` in 15.30 and 15.37, which bound its ask; the
  heartbeat of 15.21, and its participant fenced once its link is taken over; the life the core
  gives an OPEN, in 15.18, and a DATA that carries a credential, in 15.22; what 13.4, 13.7 and
  14.3's step 5 count of a broker; the broker cases of
  [`spec/transports.json`](../../spec/transports.json) of a credential, security, notifications, a
  transfer, a retained message, the heartbeat, a queue's overrun, the lives a client asks and a
  link taken over; the place `brokerParticipant.heartbeat` and the way `broker` of
  `transportClient.connectTimeout` in [`spec/durations.json`](../../spec/durations.json), and the
  names of `mqttBrokerAdapter.connectTimeout` and `amqpBrokerAdapter.connectTimeout`; the twins of
  the participant, the in-memory broker, the heartbeat and the adapters' password. A credential's
  scheme is [0010](0010-a-request-presents-a-credential-of-a-scheme.md)'s; the clock
  [0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)'s; placement and the open
  [0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md)'s,
  which keeps this record's first round of the Tenth Man; parcels and parts
  [0039](0039-a-brokers-transport-numbers-its-parcels-and-sends-an-envelope-in-parts-under-its-peers-bound.md)'s;
  the in-memory transport beside the in-memory broker
  [0036](0036-an-in-memory-transport-joins-two-routers-of-one-process-and-a-server-takes-several-transports-through-one.md)'s.

## Context

**A broker paces its links, never a call.** MQTT 5's Receive Maximum (§4.9), AMQP 1.0's link credit
(§2.6.7) and a NATS subscription's pending bytes hold what one link has in flight, shared by every
connection of a participant. A notification published once to a topic many read would carry one
call id for many (spec 11.1), one session for many (11.3, 13.6) and one pace for many
([0002](0002-a-subscription-goes-at-its-clients-pace.md)).

**A broker tells no subscriber who published.** MQTT 5 and core NATS give a subscriber a message and
its topic; AMQP 1.0's `user-id` "MAY be authenticated by intermediaries" (Messaging §3.2.4), which
RabbitMQ validates. A broker authenticates each participant to itself: by a username and password,
MQTT 5's authentication exchange (§4.12), SASL, an NKey or a user JWT.

**No broker pings a connection of Bead's.** A link's keep-alive, MQTT's `PINGREQ` among them, says
the link lives, not the peer at the other end of one connection.

**A broker's queue for a subscriber is bounded, and a full one drops**: Mosquitto 2.1.2 holds 20
QoS 1 messages in flight a client and queues 1,000 above them (`max_inflight_messages`,
`max_queued_messages`), and past `max_queued_bytes` a message is "silently dropped"; EMQX 6.3.2's
`max_inflight` is 32 and `max_mqueue_len` 1,000. Every client's parcels to a server cross its
participant's one link, so a server participant's queue fills first.

The options weighed:

- **A notification once to a topic many read**: 11.1, 11.3 and 0002 refuse it.
- **The broker's word as `ELSEWHERE`**, a publisher's identity it vouches for: no capability MQTT 5
  or core NATS gives.
- **Secure by a sender's own leg**: a bearer credential would cross the far leg in the clear, though
  that leg is another participant's, which knows its own security.
- **A heartbeat every interval, whatever comes**: four parcels a connection a beat, where one owed
  on a silent connection alone does.
- **The heartbeat on the clock a side is given**: against
  [0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md), which runs a WebSocket's ping
  on the real clock, its platform timing it on the C# side, so that every side's heartbeat plays
  alike.
- **AMQP as the core**: its model of exchanges and queues would become Bead's; it is one binding
  among others, which proves the core common.

## Decision

**An adapter brings one broker's client and offers bytes at topics** (spec 15.24), the same members
on every side, name for name, each in its language's case: its handles' type, `BROKER` in memory;
the id its broker authenticates its link by; to start a link that keeps no broker session, with its
will where it takes one; to subscribe a topic, alone or in a group, said held once its broker holds
it; to let one go, said let go once its broker did, within a bound of its own, what it handed on of
it first; to publish a payload to a topic, said taken once
its broker took it, or as it goes at most once, or refused, `no-subscriber` where its broker says
so; each message, with its topic, its payload and its acknowledgement; its link lost, and whether
another link of its id took it over; the largest payload a message to a topic carries, asked by the
topic, its inbox's among them, since a binding counts a topic in each message; the delivery it
gives, at least once, its broker acknowledging each publication it took and the adapter itself, not
its library, holding what it publishes to the quota its broker gives, or at most once; whether its
leg is secure; and to end its link cleanly, so no will goes. It names its optional capabilities:
`groups`, `will`, `noSubscriber` and `expiry`, a message's life in its broker; a name served by
several participants needs `groups`. So a broker's library stays in its adapter, and the core
depends on none. The Rust side's handles' type is `transport_type`, and its messages and its link
down come to a `BrokerListener` it hands `listen`.

**An adapter refuses a topic that is not of tokens** (spec 15.16, 15.24). A publication or a
subscription to a topic one of whose segments is no token is its caller's misuse: every adapter, the
MQTT 5 one, the AMQP 1.0 one and the in-memory one, refuses it as it is asked, as 15.28 refuses a
PUBLISH past Maximum Packet Size, its publication or its subscription failing at once and nothing
thrown in its caller's turn: `a publication to a topic that is not of tokens`, `a subscription to a
topic that is not of tokens`. It names no topic and sends nothing of it. No real broker refuses by
shape, so the guard is the adapter's contract, which every path that publishes goes through, an
application's own adapter among them; the in-memory one keeps it as an adapter, not to model a
broker.

**A parcel its adapter or its broker refuses is reported**, naming the refusal, whether or not it
ends a connection (spec 15.1, 15.21): `its broker refused a {KIND}: {why}`, the parcel's kind in
capitals and the adapter's message, which names a PUBACK's Reason Code, an AMQP outcome and its
condition, a bound passed or the adapter's refusal; the adapter's own words never name a topic, and
an AMQP condition carries its broker's description as it came. It goes to the connection's report
where the parcel had one, and to the participant's otherwise. A refusal reaches the participant as a
failed publication that carries an error; `no-subscriber` is an outcome, reported nothing, and so is
a failure taken while its participant's stop is under way or its link is down, the stop or the loss
reported instead. So an adapter tells its link's loss before it fails what that link held. Over AMQP
1.0, a sending session its broker ends fails each publication it held, and reads alike on every
side: `the broker of {id} ended the session that sends to {inboxes|names}: {condition}`.

**Each side's core holds an in-memory broker** of that contract, with every optional capability:
topics and subscriptions, alone and in groups, a group's members chosen in turn; each message copied
as it is published and handed on in a later turn than its publish, in the order its publisher
published to that topic, once; a subscription let go once what it queued to it before was handed
on; a bound per message and a queue bound per subscriber it is given,
none by default, past which a message is dropped as a full broker queue drops one; a delivery level
it is given, at least once by default; `noSubscriber` refusals; expiry on its clock; wills published
as a link is lost, never at a stop; and, on a test's word, the next message copied, held behind the
one after it, dropped, or handed again to another member of its group, and a participant's link
lost, or taken over by another of its id, its subscriptions dropped and its will published as a
real takeover's are. It never leaves the process, so it is secure. A broker in memory is a broker,
which repeats, reorders and drops on purpose, and plays the conformance with no broker's binding.

**Bead keeps its own credit, end to end** (spec 15.23): a paced subscription's notifications by
their count (11.8 to 11.11), a transfer's chunks by their bytes (12.4), over the connection like any
envelope. A notification goes to its subscriber's inbox, on its connection and its call id, and
never once to a topic many read. The broker's own flow control is its link's, and paces no call.

**What waits for its broker is bounded at both ends** by `maximumUnsentBytes`, 15.12's formula: a
parcel its adapter has not had taken that would pass it loses its connection, a CLOSE of 4000,
reported naming the bound. **Nothing is retained**: a side subscribes so that its broker hands it
nothing retained, MQTT's Retain Handling 2, and drops in silence a retained message that comes all
the same, which its adapter marks `isRetained`, `IsRetained` and `is_retained`, as MQTT 5's RETAIN
flag reports it; on the TypeScript side, whose types hold nothing at run time, a message that holds
`retained` instead is no parcel, dropped and reported on its participant's `error`.

**The credential a request presents is carried in its DATA, toward the server alone** (spec 15.22):
a client's transport carries any field value (15.5) on the first part of the DATA that carries the
request, and a request presenting `ELSEWHERE` stands for it, never for the broker's authentication
of the participant that published it; a credential renews without a new connection, as over HTTP. A
server's transport carries none, so a server's command presenting `ELSEWHERE` over a broker fails
before it goes, `DESTINATION_UNREACHABLE` (13.4), and a client closes with 1002 a connection whose
server's DATA carries one.

**A broker's transport is secure while its own leg and its peer's are**: an OPEN and an ACCEPT carry
`SECURE` when their sender's own leg is, its adapter's connection under TLS, its broker on the
loopback as 13.4 judges a URL, or in memory; a client's `isSecure` follows its connection, read per
call. So a bearer credential, a `JWT` or an `ELSEWHERE`, crosses only legs under TLS or within a
machine ([RFC 6750 §5.3](https://www.rfc-editor.org/rfc/rfc6750#section-5.3)). The broker reads what
crosses it, as a proxy that terminates TLS does, which is the deployment's trust; a credential waits
in its broker's queue, so the core gives the first part of a DATA that carries one a life in its
broker, twice `heartbeat`, where its adapter offers `expiry`, so that it waits there no longer than
a live connection may be silent, and each binding states that a broker's persistence may hold it at
rest. An OPEN lives its connect's time left alike, so that one no participant took in time is
deleted in its broker rather than taken late; no other parcel has a life, a parcel deleted unsent
being a loss the heartbeat finds.

**A link authenticates by a password or by its client certificate, never both** (spec 15.26,
15.33). An adapter takes a password, or a provider it asks at each link's start, two members of one
name as a WebSocket client's credential and its provider are
([0032](0032-a-websocket-upgrade-from-no-page-carries-its-credential-beside-every-envelope.md)):
`password` and `passwordProvider` on the TypeScript side, the provider handed `{ signal }` and
answering a string or a promise of one; `Password` and `PasswordProvider` on the C# side, a
`Func<CancellationToken, ValueTask<string>>`. The ask counts in its start's `connectTimeout`, from
the start's call, with the CONNACK, or with the OPEN, the sessions and the inbox, one budget on
every side. It is raced against that timeout, the start's own signal and the link's stop, as the
WebSocket client races its provider, so a provider deaf to its signal still ends its start, its
late answer dropped; and its signal is aborted once the start ends, linked or not. Each path has
its words on every side:

- the ask outlives its time: `the link of {id} had no password within {N} ms, its connectTimeout`;
- a stop meets it: `the link of {id} stopped as it started`, whether or not the provider hears its
  signal;
- the start's own signal: its cancellation, as on every other path of a start;
- the provider throws: `the password provider failed`, its throw the cause, as 0032's
  `the credential provider failed`;
- and beside them, `the link of {id} had no CONNACK within {N} ms, its connectTimeout` and
  `the link of {id} had no OPEN and no sessions within {N} ms, its connectTimeout`.

As it is built, after its id, its URL and its TLS, an adapter refuses as a programmer's error, in
this order: a password beside its provider; either beside a `tls` that names a certificate, a `tls`
naming authorities alone being taken beside a password
([0053](0053-a-client-presents-the-tls-certificate-and-trusts-the-authorities-its-application-names-in-one-shape-on-every-side.md)); neither, over AMQP
1.0, whose PLAIN takes a password of one octet at least ([RFC 4616
§2](https://www.rfc-editor.org/rfc/rfc4616#section-2)) and whose ANONYMOUS is no mechanism of its
link; and a password that is empty or holds a NUL, which a provider's answer meets at its start, an
empty answer never taken as none, since none would lower the authentication. Over MQTT 5 an adapter
given neither sends its id as its User Name, with no Password. A password is text, as SASL PLAIN's
is: MQTT 5's Password, Binary Data ([MQTT 5.0
§3.1.3.6](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)), is kept to UTF-8, a row
of [`docs/support.md`](../support.md)'s "Leveled down". No word carries the secret, and an adapter's
options write a password or a provider in no string: the C# side's options say that one is set,
never its value, as `Credential` does. The Rust side's MQTT 5 adapter takes this form, its options'
`Debug` writing whether a password or a provider is set, never its value, and its AMQP 1.0 adapter,
ahead, takes it too
([0050](0050-the-rust-sides-broker-bindings-are-features-of-its-core-and-mqtt-5-a-client-of-its-own-over-its-sockets.md)).

A broker URL holds no user information, since an adapter's User Name is its id and its password its
own. As it is built, an adapter refuses a URL that holds any, first of its URL's refusals and before
its scheme is judged, in words that name nothing of it:
`a broker's URL holds no user information: its id is its user, and its password its own`. It reads
the URL's text before any parser does, since a parser that fails on the text leaves a later refusal
to print it whole. Its tabs and line breaks are removed as the URL Standard's [basic URL
parser](https://url.spec.whatwg.org/#concept-basic-url-parser) removes them, and an `@` in either of
two spans refuses it, `mqtt://@host` among them. The first span follows the text's first `:`, or
starts the text where it holds none. The second follows its scheme ([RFC 3986
§3.1](https://www.rfc-editor.org/rfc/rfc3986#section-3.1)) where the text opens with one once its
leading C0 controls, spaces, U+00A0 and U+FEFF are set aside, and starts the text otherwise, so that
`//user@host` is read as the network-path reference of [RFC 3986
§4.2](https://www.rfc-editor.org/rfc/rfc3986#section-4.2). Each span starts past the run of `/` and
`\` that opens it and ends before the next `/`, `?` or `#`.

A password crosses off the machine under TLS, or over a leg its application says is secured
elsewhere. As it is built, after its password's other refusals and once its host is read, an adapter
given a password or a provider is refused over a leg in the clear, `mqtt` or `ws` over MQTT 5 and
`amqp` over AMQP 1.0, to a host that 13.4 does not judge on the loopback. SASL PLAIN is not used
without adequate protection beneath it ([RFC 4616
§5](https://www.rfc-editor.org/rfc/rfc4616#section-5)), and MQTT 5's Password, which crosses its leg
as PLAIN's does, is held to the same. Its words are
`a password crosses off the machine under TLS or over a leg secured elsewhere: link over mqtts or wss, or to a host on the loopback, or say its leg is secured elsewhere`,
and over AMQP 1.0
`a password crosses off the machine under TLS or over a leg secured elsewhere: link over amqps, or to a host on the loopback, or say its leg is secured elsewhere`.
Its application says that its leg is secured elsewhere with its adapter's `securedElsewhere`,
`SecuredElsewhere` on the C# side and `secured_elsewhere` on the Rust side, where TLS terminates
before its broker, or where a tunnel or a network keeps what crosses the leg confidential ([MQTT 5.0
§5.4.12.2](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html)). That word adds no TLS
and lifts this refusal alone, and its `false` is the same as none. The adapter's `isSecure`, the
`SECURE` of its participant's OPEN or ACCEPT and 15.22 stay as its URL says, so a bearer credential
crosses that leg only where a server's application says so with its broker transport server's
`secure`. A client transport's credential has no such word: a WebSocket's upgrade (section 15.2) and
a call's `JWT` or `ELSEWHERE` (section 13.4) are refused in the clear off the machine whatever its
application says
([0032](0032-a-websocket-upgrade-from-no-page-carries-its-credential-beside-every-envelope.md)).

**A server's transport serves by its broker's word**: it starts once its broker holds each name
it serves, a name refused failing its start, and stops once it let each go, its unsubscriptions
handed before its CLOSEs; and a participant's stop lets each go in its turn, before its adapter
stops. Its gauge `names` counts a name from its broker's acknowledgement of the subscription to its
acknowledgement of the unsubscription, MQTT's SUBACK and UNSUBACK, AMQP 1.0's ATTACH that names its
source and its DETACH: a refusal is none, so a name its broker refuses to let go stays counted, and
held, until the link ends. A let-go that fails is reported, but where its adapter refused it as a
misuse, no link up, or its link was lost: outside a stop as the link reads it, during a stop by a
down its adapter told meanwhile, which the core notes and otherwise ignores.

**A participant whose link is taken over is fenced** (spec 15.21): its adapter says its link went
down for another link of its id, and the participant closes each connection, unclean, reports it,
and connects no more until its application starts it again, so that two holders of one id never
take each other over without end; the later link keeps the id. MQTT 5 says it by a DISCONNECT of
0x8E, and its will is the link's Will of Delay 0
([0041](0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md)).

**Who may serve a name is the broker's access control**, by the id it authenticates: a participant
alone subscribes its inbox, its will alone writes its departure, the server's participants alone
subscribe its name, and its clients publish to it, each binding naming the patterns its broker writes
them in, as a DNS name and its certificate place a socket's server. A participant allowed to serve
a name receives the bearer credentials its clients present.

**A heartbeat of Bead's own, on a silent connection** (spec 15.21): each end PINGs a connection once
nothing of it has come for `heartbeat`, 30 s by default or never, and closes it with 4001 when
nothing of it has come by `heartbeat` after that PING; any parcel answers, as TCP sends a keep-alive
only when nothing came within its interval
([RFC 9293 §3.8.4](https://www.rfc-editor.org/rfc/rfc9293#section-3.8.4)), and a PING waits behind
what was sent before it. It runs on the platform's timer on every side, as a WebSocket's does: the
TypeScript side's `heartbeat.ts` on `globalThis`, the C# side's `Heartbeat.cs`, its twin, on
`TimeProvider.System`'s timer, and the Rust side's `broker/heartbeat.rs` on its `SystemClock`, never
the clock its participant is given. A PING, a PONG and a CLOSE are no messages for 13.7's timeouts,
so over a broker, as over a WebSocket, a peer that only hears is silent.

## Consequences

**The heartbeat costs four parcels a connection a beat** on an idle one, each acknowledged on both
legs: about 1,333 a second through a server participant's link at 10,000 connections and 30 s. A
peer that keeps sending while it reads nothing is not found by it, as TCP's keep-alive finds none:
its own broker's queue overruns, its gap loses the connection
([0039](0039-a-brokers-transport-numbers-its-parcels-and-sends-an-envelope-in-parts-under-its-peers-bound.md)),
and its CLOSE of 4000 tells the other end.

**A broker's link is shared**: one participant's acknowledgements go as it takes each message, so a
slow call never stalls the others on its link; what paces a call is Bead's credit.

**A server's bearer credentials are its broker's to read**, and its persistence's to hold for a
message's life: the deployment's to weigh, each binding stating it.

**Ahead**: an acceptor that proves itself to its opener
([0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md)); a
publisher's identity a broker vouches for, standing for an `ELSEWHERE`, RabbitMQ's validated
`user-id` its way over AMQP 1.0
([0043](0043-over-amqp-1-0-a-participant-is-one-connection-whose-exclusive-inbox-ends-with-it-and-a-parcel-one-message-of-one-profile-each-counted-to-its-byte.md));
a relay that carries a subscription, which a page across a broker needs
([0019](0019-a-relay-terminates-each-leg-and-routes-nothing-past-it.md)); every refusal of a broker
URL as it is built naming nothing of that URL; and a word that says a client transport's leg is
secured elsewhere, for every client transport at once.

**No interop over the in-memory broker**: it joins no two processes, so the interop over a broker
is each binding's, against a real broker in CI, MQTT 5's
([0041](0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md))
and AMQP 1.0's ([0043](0043-over-amqp-1-0-a-participant-is-one-connection-whose-exclusive-inbox-ends-with-it-and-a-parcel-one-message-of-one-profile-each-counted-to-its-byte.md)), each a row of [`docs/support.md`](../support.md).

**Its gates**: the broker cases of `spec/transports.json` of a request presenting `ELSEWHERE` with
its DATA's credential and without, a client not secure by its acceptor's leg, a client refusing a
server's credential, notifications to two subscribers at their own credit, a transfer under credit,
a retained message, the heartbeat in real time and a queue's overrun; the place
`brokerParticipant.heartbeat` and the way `broker` of `transportClient.connectTimeout`; and the
twins of the participant, the in-memory broker, the heartbeat and each adapter's password, those
holding 15.24 naming it, each named by one sentence on every side.

## The Tenth Man

The decision met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) in
the round of the broker's core, which
[0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md) keeps:
its objections on a security by both legs, on the heartbeat's clock and its cost, on a broker's
queue the in-memory broker lacked and on the broker's word are answered there.

A broker adapter's password met it at xhigh effort, against a proposal of one option on every
side, a union named by its concept. Each claim was checked against each side's code and against
probes of the TypeScript and C# adapters, which ask a password before any broker is reached.
Thirteen objections: twelve accepted, one in part, none refused. The form, the one dilemma the
round named, is
[0032](0032-a-websocket-upgrade-from-no-page-carries-its-credential-beside-every-envelope.md)'s,
which decided it for the same concept. The objections, with the answers that hold:

### On a broker adapter's password

| Objection                                                                                                                                                                                                                                                                               | Answer                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A union named by its concept takes the form 0032 refused for this very concept, a secret given or asked at each attempt, and [0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md)'s sentence that the adapters' pair is the one such option still in two members is false | Accepted: 0032's form, the union refused. Two members of one name on every side, `password` and `passwordProvider`, `Password` and `PasswordProvider`, the TypeScript side's function form of `password` gone, no new public type; 0007 says so                                                               |
| Handing the provider a signal or a token bounds nothing: a provider deaf to it holds its start, on the C# side as well, and after a stop                                                                                                                                                | Accepted: each side waits on the ask under its start's bound and drops a late answer, as the WebSocket client does with its credential's provider                                                                                                                                                             |
| On the TypeScript side a stop during an ask that never answers leaves the adapter unable to start again, and its participant retrying without end                                                                                                                                       | Accepted: a stop during the ask settles that start, so the next start links, its provider asked anew                                                                                                                                                                                                          |
| Each failure of the ask reports something different, between the C# side's own two adapters too, and the CONNACK's and the OPEN's timeouts are worded differently on each side                                                                                                          | Accepted: one outcome for each path, each side's own exception or error, in one set of words; the CONNACK's and the OPEN's aligned; the C# MQTT 5 adapter asks within the same guard as its AMQP 1.0 adapter                                                                                                  |
| Bounding the ask changes what `connectTimeout` means, the sides budget it differently, and the spec and `spec/durations.json` name the CONNACK alone                                                                                                                                    | Accepted: one budget from the start's call, the ask and the CONNACK, or the OPEN, the sessions and the inbox; 15.26, 15.33 and the rows of 15.30 and 15.37 say so, and the two places' names. A place of its own is refused: a knob nobody asked for                                                          |
| A C# options record holding a password prints it in its string                                                                                                                                                                                                                          | Accepted: both options records write that a password or a provider is set, never its value, as `Credential` writes its scheme alone; a fix of a released leak                                                                                                                                                 |
| The provider's type departs from its sibling's: a `Task`, and a bare signal                                                                                                                                                                                                             | Accepted: `Func<CancellationToken, ValueTask<string>>`, and `(options: { signal: AbortSignal }) => string \| Promise<string>`, the credential provider's own; a synchronous answer through `ValueTask`                                                                                                        |
| The real "both given" is a password beside a client certificate, where the sides diverge and one fails every start; neither given falls to ANONYMOUS on one side and to a PLAIN of an empty password on the other                                                                       | Accepted: a password or a provider beside a client certificate is refused as it is built, and neither over AMQP 1.0; over MQTT 5 neither is a User Name, the id, with no Password, on every side                                                                                                              |
| An empty, a NUL-holding or a missing answer is undefined, and the sides diverge, one lowering the authentication in silence                                                                                                                                                             | Accepted: one check, of a password as built and of an answer at the start: a non-empty string holding no NUL. An empty answer is refused, never taken as none                                                                                                                                                 |
| MQTT 5's Password is Binary Data (§3.1.3.6)                                                                                                                                                                                                                                             | Accepted: the password stays text, which SASL PLAIN is, and every deployment's is; a row of "Leveled down", to lift when a binary credential is asked                                                                                                                                                         |
| Under the union, every C# site that sets a string breaks unless a conversion keeps it, and the TypeScript type reaches no entry                                                                                                                                                         | Accepted, and moot under 0032's form: every C# site that sets a string compiles as it is, and no type is exported                                                                                                                                                                                             |
| The round owes a twin for each path, on both adapters and both sides                                                                                                                                                                                                                    | Accepted: eight on each adapter, each named by one sentence on every side, and the C# side's string a row of "Differences", since no TypeScript object writes one of its own                                                                                                                                  |
| The members shipped a minor earlier than the draft says; the order of the checks is unstated; a participant retries a provider's programmer's error without end                                                                                                                         | Accepted in part: the release that shipped them named, a minor before 1.0.0 changing them ([0008](0008-three-version-axes-and-names-qualified-by-their-owner.md)); the checks in one order on every side, after the id, the URL and the TLS. The participant's retry is its own rule, work outside this round |

A broker adapter's password in the clear met it at xhigh effort, against a proposal that refused
the password as built over a leg in the clear off the machine, gave the adapter a `secure` that
made its leg secure, and refused a URL's user information on its parsed fields. Each claim was
checked against each side's code, and against probes of Node's URL and legacy `url.parse`,
.NET's `Uri` and the TypeScript adapter. Fourteen objections: ten accepted, four in part, none
refused. The escape stays and is decoupled from the leg's security, named for what the application
asserts. The user information is read from the URL's text before any parser.

### On a broker adapter's password in the clear

| Objection                                                                                                                                                                                                                                                                                                                                                                                                                            | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The promise that a URL's user information is refused "before its scheme is judged, naming nothing of it" fails on the TypeScript side: Node's URL throws on `mqtt://user:secret@[::1]junk:1884`, a parsed check never runs, and the scheme refusal prints the secret (`mqtt-broker-adapter.ts:499-504`, `amqp-broker-adapter.ts:484-488`); .NET reads that URL's user information and builds `mqtt://@host`, which Rust refuses (O1) | Accepted. Every side scans the URL's text before any parser: tabs and line breaks set aside, after the first `:` and the `/` and `\` that follow it, up to the next `/`, `?` or `#`, any `@` refused, an empty user information among them. Probes of Node's `URL`, MQTT.js's reader `url.parse` and .NET's `Uri` find user information in that span or nowhere, `ws:user:pw@host` and `mqtt:user:pw@host` included (`revise/`). The twin pins the junk host, the empty user information and the words on every side.                               |
| The escape makes the leg secure, so a deployment in the clear that claims it to get past the refusal also sends every user's `JWT` and `ELSEWHERE` over that leg (13.4 item 1, 15.22) (O2)                                                                                                                                                                                                                                           | Accepted. `securedElsewhere` lifts the password refusal alone; `isSecure`, the `SECURE` of an OPEN or ACCEPT and 15.22 stay as the URL says. A server says its own leg with its broker transport server's `secure`.                                                                                                                                                                                                                                                                                                                                 |
| 15.2's WebSocket refusal has no escape, 13.4 gives a server alone a word on what stands before it, and Go's `PlainAuth` has none; one rule for every client transport (O3)                                                                                                                                                                                                                                                           | Accepted in part. The departure is stated: the escape answers RFC 4616 §5's "adequate … protection, such as TLS" for the link's password alone, and leaves 13.4's judgment of a client by its URL whole (`spec/spec.md:890-893`). No escape is refused: over AMQP 1.0 a VPN or mesh deployment could not be built at all, since 15.33 refuses "neither" and 15.39 carries a certificate over `amqps` alone (`spec/spec.md:2748-2750`, `:2911-2912`). An escape for the WebSocket and HTTP clients is ahead, as one word for every client transport. |
| A sidecar or a tunnel usually listens on the loopback, which already passes; the escape serves only a VPN or a mesh (O3a)                                                                                                                                                                                                                                                                                                            | Accepted. The reason now names a VPN, a physically secured network and a mesh that originates TLS for a dialled name (MQTT 5.0 §5.4.12.2), and says that a loopback sidecar already passes. Where sidecars usually listen was not checked; nothing rests on it.                                                                                                                                                                                                                                                                                     |
| `secure` is one letter from the clients' `secured`, which means "use TLS", and reads as if the adapter does TLS (O4)                                                                                                                                                                                                                                                                                                                 | Accepted. `securedElsewhere`, `SecuredElsewhere`, `secured_elsewhere`; the words end "or say its leg is secured elsewhere"; the doc opens "Adds no TLS".                                                                                                                                                                                                                                                                                                                                                                                            |
| `secure: false` refuses a password that TLS protects and clears `SECURE` on a TLS leg, outside this change's scope (O5)                                                                                                                                                                                                                                                                                                              | Accepted in part. `false` is unsaid on every side, so nothing refuses a password under TLS, and the twin loses its "refusing one where it says not". A TypeScript type of `true` alone is refused: the three sides mirror one surface "almost name for name" (`0047-…md:19-20`), a C# `bool` or a Rust `Option<bool>` carries no literal `true`, and `false` behaves alike on all three.                                                                                                                                                            |
| "A network it trusts" asks nothing of the network (O6)                                                                                                                                                                                                                                                                                                                                                                               | Accepted. "TLS terminated before its broker, or a tunnel or a network that keeps what crosses it confidential", citing MQTT 5.0 §5.4.12.2, in 15.26, the docs and the CHANGELOG.                                                                                                                                                                                                                                                                                                                                                                    |
| The broker transport server's `secure` and the adapter's word speak for one leg, and 15.22 leaves unsaid which wins (O7)                                                                                                                                                                                                                                                                                                             | Accepted in part. The adapter's word now reaches the password alone, 15.26 says so, and 15.22 is not changed; the server's `secure` stays the one word on `SECURE`, as 15.22 already states, "a server's application may say otherwise of its own" (`spec/spec.md:2487-2488`). Retiring the server's `secure` is refused: 13.4 gives every server that word (`spec/spec.md:911-914`), and every server transport takes it (`transport/server/types.ts:1000-1007`).                                                                                  |
| The READMEs list each adapter's refusals and are not in the change; a new refusal as built is a Breaking line under Changed (O8)                                                                                                                                                                                                                                                                                                     | Accepted. The TypeScript README (`:1493-1496`, `:1574-1577`) and the C# README (`:257-261`, `:292-295`) change. A Breaking line under Changed names both refusals and the option, beside the Security line. The Rust README lists no adapter refusal.                                                                                                                                                                                                                                                                                               |
| Two behaviours, five options types, four spec units and about 26 files are no small round, and a client asserting its security is an architectural change (O9)                                                                                                                                                                                                                                                                       | Accepted in part. The whole workflow, then `bead-implement-every-side`. A new record is refused: record 0040's Scope holds "the password an adapter is given or asks, in 15.26 and 15.33" (`0040-…md:7-8`), and decoupled, no client asserts its security under 13.4. 0040 keeps the decision and this table.                                                                                                                                                                                                                                       |
| Under the coupling, "to the loopback alone" names nothing a test can observe (O10)                                                                                                                                                                                                                                                                                                                                                   | Accepted. Decoupled, an adapter over `amqp` off the loopback with `securedElsewhere` is built with `isSecure` false. Both tests keep their titles and their `ahead` rows; their entries off the loopback gain the option.                                                                                                                                                                                                                                                                                                                           |
| The TypeScript loopback path keeps a URL's `clientId` query, against 15.26's Client Identifier (O11)                                                                                                                                                                                                                                                                                                                                 | Accepted. The code is left alone, and the fix is ahead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| RFC 3986 §3.2.1 deprecates `user:password` only, and allows ignoring user information (O12)                                                                                                                                                                                                                                                                                                                                          | Accepted. RFC 3986 is cited for the password and for keeping it out of the words. The user-only refusal and the C# change rest on 15.26's "a User Name, the id" and on parity, Rust refusing it already. They stay in this change because the TypeScript side's hole is M1's.                                                                                                                                                                                                                                                                       |
| The twin claims "after every other refusal" while the sides order their refusals differently (O13)                                                                                                                                                                                                                                                                                                                                   | Accepted. The twin is titled "after its password’s other refusals and its host’s", what it plays. The split is older than this change. One order on every side is ahead.                                                                                                                                                                                                                                                                                                                                                                            |

Judged: `spec/spec.md` (13.4, 15.2, 15.22, 15.26, 15.33, 15.39), records 0032, 0040 and 0047, both
adapters on the TypeScript and C# sides, the Rust MQTT 5 adapter and `link.rs`, the broker transport
clients and servers, the WebSocket clients, both READMEs, `CHANGELOG.md`, `tools/twins.tsv`.

A second round, the last the change was given, met the revision at xhigh effort. It probed the scan
with a seeded differential fuzz against Node's URL and `url.parse` and .NET's `Uri`, and read each
side's refusals and the revision's text. Nine objections: seven accepted, two in part, none refused.
The scan reads a second span, from the text's scheme or its start, so a network-path reference's
user is refused too. The words say when a password crosses off the machine. The commits that break
carry `!`. What the round found beyond the refusal, its escape, its text and its twins is an open
row of `docs/support.md`, or ahead.

### On a broker adapter's password in the clear: the second round

| Objection                                                                                                                                                                                                                                                                                                                                                                                                                            | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The scan starts after the first `:`, so it passes `//user@broker.example:1883`, whose first `:` is the port's; `url.parse`, MQTT.js's reader, reads its user, and so does RFC 3986 §4.2. The sentence "Every reader of a URL finds its user information there or nowhere" is false. A fuzz of 303,230 texts finds 29 misses, each a user and never a password, and the TypeScript and Rust scheme refusals then write that user (O1) | Accepted; revises round 1's answer to its O1. The scan refuses an `@` in either of two spans. The first is round 1's. The second sets aside the leading U+0000 to U+0020, U+00A0 and U+FEFF and starts after a scheme where the text opens with one, at its start otherwise. Over the fuzz it misses nothing in Node and refuses nothing the first let through. `url.parse` trims no other code point. 15.26 cites RFC 3986 §3.1 and §4.2 and the URL Standard, never "every reader". The twins gain `//user@…` after nothing, a space, U+00A0 and U+FEFF, and a case only the first span refuses.                                                                                              |
| "Its password never crosses off the machine in the clear" is false by the design's own text: under `securedElsewhere` the password crosses a leg 15.26 itself calls in the clear, and 13.4 item 2 keeps a residual over a dialer the client does not own. The Breaking line's "one of the two" has no clear referent, and the MQTT title's "it" differs from the AMQP title's "its leg" (O2)                                         | Accepted. 15.26 says the password crosses off the machine under TLS or over a leg its application says is secured elsewhere, and names 13.4's residual. The words open `a password crosses off the machine under TLS or over a leg secured elsewhere`. The Security line ends "unless its application says the leg is secured elsewhere". The Breaking line says an adapter over `amqp` off the loopback is built only where its application sets `securedElsewhere`. The MQTT titles read "over mqtt or ws off the loopback" and "its leg is secured elsewhere", as the AMQP ones do, on all three sides.                                                                                      |
| The Rust twin asserts the scheme's words for `mqtt://foo.123:1883` where TypeScript and C# assert `foo.123 is no host a URL can name`, with no row; the C# twin plays only what .NET's `Uri` accepts, and that has no row either (O3)                                                                                                                                                                                                | Accepted in part. The Rust twin asserts a refusal whose words are not the password's and hold no password. The open row "A broker URL's host the URL Standard fails on, in an MQTT 5 adapter's words" of `docs/support.md` states the difference, and closing it is ahead. A platform row states that .NET's `Uri` refuses a `\` before the `@` and a space as it parses, citing the C# twin. That twin plays every other case, a relative `Uri` keeping the text whole. Refused: closing the Rust words in this change. That turns `address_of` from an `Option` into a `Result` (`mqtt/link.rs:76`, "`-> Option<Address>`"), one side's code beyond the refusal, outside this change's scope. |
| Four commits that each refuse an adapter that builds today carry no `!`, against Conventional Commits 1.0.0 items 11 and 13 (O4)                                                                                                                                                                                                                                                                                                     | Accepted. `docs(spec)!:`, `fix(typescript)!:`, `fix(csharp)!:` and `fix(rust)!:`. `docs(decisions)` breaks nothing and carries none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Renaming the page's row "MQTT 5 in a page, a client certificate" orphans the reason of `tools/twins.tsv:405`, which no tool checks, and the sentence added to it holds on every side alike (O5)                                                                                                                                                                                                                                      | Accepted. The row keeps its name and its text. The page's password follows 15.26 and the TypeScript README like any other.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| The user information refusal comes "before any refusal that prints the URL", yet later refusals still write the URL, a secret in it where no reader sees user information (U+FF20 for its `@`, a token in its query) (O6)                                                                                                                                                                                                            | Accepted. The design says the refusal comes before any other refusal of the URL, and the Security line claims only that the user information refusal names nothing of it. The C# scheme refusals name the URL's scheme alone. Every refusal as built naming nothing of its URL, on every side, is ahead.                                                                                                                                                                                                                                                                                                                                                                                        |
| The design leaves cells open: the tab case's C# cell, a conditional on `surface.txt`, `BrokerPasswords` or `BrokerUrls`, and a Rust scan behind `mqtt` where the other sides put theirs where both bindings reach it (O7)                                                                                                                                                                                                            | Accepted. .NET takes the tab case as absolute, and the C# twin plays it. `surface.txt` lists none of `secure.ts`'s exports, and the conditional goes. The scan is the internal `BrokerUrls` of `Bead.Core`, and the refusal in the clear is `BrokerPasswords.ClearRefusalOf`. The Rust scan is a `pub fn` of `judgement::security`, built under every feature and reached through `bead::internal`, one line more in its surface.                                                                                                                                                                                                                                                               |
| Round 1's "the departure is stated" is written only in its table: neither 15.26, nor 0040's paragraph on the refusals, nor the option's doc says that a WebSocket or HTTP client's credential has no such word (O8)                                                                                                                                                                                                                  | Accepted; revises round 1's answer to its O3. 0040's paragraph on the refusals says that a client transport's credential has no such word: a WebSocket's upgrade (15.2) and a call's `JWT` or `ELSEWHERE` (13.4) are refused in the clear off the machine whatever its application says (0032). A word for every client transport is ahead.                                                                                                                                                                                                                                                                                                                                                     |
| A broker reached by a compose service's name, `host.docker.internal` or a Kubernetes service's name is off the loopback and refused with a password, and nothing says whether a container network on one machine is "a network that keeps what crosses it confidential"; these may be the common breakages (O9)                                                                                                                      | Accepted in part. The option's doc says, on every side, that a broker reached by a container's or a service's name is off the loopback (13.4), and that its application says its leg is secured elsewhere only where it knows that the network keeps what crosses it confidential. Bead does not vouch for any network: 13.4 judges a host by what it is given, never by what a name resolves to (`spec/spec.md:890-891`). That these deployments are the common breakages was not checked. Nothing in the repository shows deployments outside it, and nothing in the answer rests on it.                                                                                                      |

Judged: round 1's `design.md` and `rationale.md`; `spec/spec.md` (13.4, 15.2, 15.22, 15.26,
15.33, 15.39); records 0009, 0032, 0040, 0047 and 0050; both adapters on the TypeScript and C#
sides, `secure.ts` and `BrokerPasswords.cs`; the Rust MQTT 5 adapter, `link.rs`,
`judgement/security.rs`, `net/racing.rs` and `lib.rs`; `docs/support.md`; `tools/twins.tsv`,
`tools/check-twins.mjs` and `tools/check-commits.mjs`; `CHANGELOG.md`.
