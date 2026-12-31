# 0043 — Over AMQP 1.0, a participant is one connection whose exclusive inbox ends with it, and a parcel one message of one profile, each counted to its byte

- **Status**: accepted
- **Scope**: the protocol, and every implementation's AMQP 1.0 adapter: in
  [`spec/spec.md`](../../spec/spec.md), section 15's `### AMQP 1.0 on RabbitMQ 4`, 15.32 to 15.38,
  over the core, 15.16 to 15.24, which it leaves as they stand; the cases of
  [`spec/transports.json`](../../spec/transports.json) over `amqp`, and its `brokers.amqp`; the
  groups `amqpMessages` and `amqpPublishBounds` of [`spec/vectors.json`](../../spec/vectors.json),
  written by `spec/generators/amqp_messages.py`, the profile's reference writer; the places
  `amqpBrokerAdapter.idleTimeout` and `amqpBrokerAdapter.connectTimeout` of
  [`spec/durations.json`](../../spec/durations.json); `tools/amqp-broker.mjs`, the broker every run
  plays against, on `tools/broker-fixture.mjs`, which `tools/mqtt-broker.mjs` shares; the adapters
  over rhea and AMQPNetLite and their twins, the Rust side's ahead
  ([0050](0050-the-rust-sides-broker-bindings-are-features-of-its-core-and-mqtt-5-a-client-of-its-own-over-its-sockets.md));
  the interop over AMQP 1.0 and its CI job. The core it binds is
  [0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md)'s,
  [0039](0039-a-brokers-transport-numbers-its-parcels-and-sends-an-envelope-in-parts-under-its-peers-bound.md)'s
  and
  [0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md)'s;
  the first binding, MQTT 5's,
  [0041](0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md)'s;
  the bounds [0033](0033-a-side-bounds-what-a-peer-holds-of-it.md)'s; a duration
  [0014](0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md)'s.

## Context

**What AMQP 1.0 gives, and what it lacks.** Outcomes on an unsettled transfer: `accepted`,
`released` — "the message was not and will not be acted upon" — `rejected` and `modified`
(Messaging §3.4); link credit, the receiver's to grant (Transport §2.6.7); a refused link, an ATTACH
with a null source or target and a DETACH (§2.6.3); a `max-message-size` on each ATTACH, past which a
delivery is a `message-size-exceeded` link error, unset meaning none (§2.7.3); an idle-time-out each
end announces as half what it enforces (§2.4.5); a header `ttl` in milliseconds (Messaging §3.2.1);
the anonymous terminus, a sender whose messages each name their destination by `to`. A value has
several valid encodings, and a reader takes any (Types §1.6). AMQP 1.0 has no will, no takeover and
no group name: what a broker does with queues and exchanges is its own.

**What RabbitMQ 4 gives.** Addresses v2, `/exchanges/<exchange>/<routing-key>` and
`/queues/<queue>`; a management over a link pair (Link Pairing v1.0, HTTP over AMQP), which declares
a queue and binds it in two requests, none doing both; exclusive queues, owned by their declaring
connection and deleted with it; topic permissions on topic exchanges alone, so `amq.default` is
narrowed by no key; per-message TTL, an expired message never delivered; a `max_message_size`, 16 MiB
by default, on every publisher's ATTACH; `session_max_per_connection`, 64 by default; a `heartbeat`,
60 s by default, a client silent for three of it called dead; a `user-id` checked against the
authenticated user. It answers an access it refuses by ending the session, not the link. The
open-source RabbitMQ 4.4 ships no AMQP over a WebSocket.

**What the libraries do of their own.** rhea 3.0.5 reconnects by default; a receiver accepts on its
own and restores a window of 1,000 credits as messages arrive; a sender transfers past its credit if
asked, which RabbitMQ answers by detaching the link; its own encoder writes an empty header and a
`list32` of properties, so a message's size is no formula; it keys a session's links by name alone,
so a paired receiver opened beside its sender of one name replaces it in the index; and it batches
adjacent dispositions of mixed outcomes under the first. AMQPNetLite 2.5.4 has no reconnection of
its connection factory; `Start(credit, …)` and `SetCredit(n)` restore credit on their own, where
`SetCredit(n, CreditMode.Manual)` does not; `SendAsync` treats `released` as an exception; it writes
every message through section encoders that are `internal abstract`, so no message goes already
written. RabbitMQ.AMQP.Client 1.4.1 exposes neither a peer's `max-message-size` nor manual credit,
recovers on its own by default, and is licensed `Apache-2.0 AND MPL-2.0`.

**What the probes found**, against `rabbitmq:4.4.0-management` by its digest, Erlang/OTP 29.1.2,
through rhea 3.0.5 and AMQPNetLite 2.5.4:

- the profile's writer and AMQPNetLite 2.5.4's `Message.Encode()` wrote the same bytes on 120 of
  120 rows — three addresses, five payloads across `vbin8` and `vbin32`, eight ttls across `uint0`,
  `smalluint` and `uint` — and the count `S` matched every one;
- an inbox declared exclusive on its owner's connection, 201 then 200, bound, 204, stays exclusive
  once its management's session ends: the connection owns it, not the session; a second connection
  of the id declaring it is answered 400, "cannot obtain exclusive access to locked queue", and its
  receiver is detached `amqp:resource-locked`;
- a delivery carries the bare message as published, byte for byte, behind RabbitMQ's own header, 11
  to 15 bytes, and its `x-routing-key` and `x-exchange` annotations: 64 bytes past what was published
  without a life, 55 with one;
- a receiver's `max-message-size` of 4,096 takes a delivery of 4,096 bytes and answers one of 4,097
  by ending the receiver's session, `amqp:link:message-size-exceeded`, while its publisher reads
  `accepted`;
- a topic that reaches no queue is `released`, the session kept; a malformed `to` is `rejected`
  `amqp:precondition-failed`; an exchange or a topic the user may not write, or `amq.default`, ends
  the session `amqp:unauthorized-access`, another session of the same connection publishing still;
  a receiver of a missing queue is attached with a null source and detached `amqp:not-found`; one of
  a queue the user may not read ends its session;
- an inbox ends within 2 to 3 ms of its owner's close or reset; 3 runs of 10 took one publication
  `accepted` meanwhile;
- a message of a ttl of 200 ms behind a live one, or at the head with no credit given, is never
  delivered once its life passed;
- an owner gone silent — its process reading nothing, its socket held open — is called dead after
  three of its broker's `heartbeat` and its socket closed at four: 30 s and 40 s at a `heartbeat` of
  10, 180 s and 210 s at the default 60, its inbox declared anew at once after, every declaration
  before it answered 400; the owner's own idle-time-out, 0 or 30,000, shortens none of it, and a
  publication to the dead inbox meanwhile is taken and queued;
- a connection's OPEN names a `channel-max` of 63, 64 sessions; a publisher's first credit is 170;
- a receiver detached holding an unsettled delivery has it handed back on the same connection,
  `delivery-count` 1, and a `released` copy comes behind later deliveries on one link: 1, 2, 3, 1, 4.

The options weighed:

- **One session for everything**: each access refused ends it, so a participant serving a name its
  broker denies would lose its link at each subscription, relink a second later and lose it again,
  every connection dropped each turn.
- **One session for every name, the others attached again after a refusal**: a denied subscription
  ends the session under every pending one, which the adapter cannot tell apart without reading
  RabbitMQ's description, so subscriptions would go one at a time.
- **A sending session per name for OPENs**: a denied OPEN would fail no other, at a session each
  against the same 64, for a misconfiguration whose collateral is one round trip.
- **The inbox a receiver-scoped, auto-delete queue**: one declared and not yet consumed outlives a
  link that died before its ATTACH, any user its permissions grant may consume a non-exclusive one,
  and a second link of the id would join it, splitting a connection's parcels.
- **An inbox per incarnation**, `<root>.i.<id>.<n>`, so that no dead connection locks the id's next
  link: two live links of one id would each read every parcel, which nothing in AMQP prevents.
- **A pre-provisioned, durable inbox per id**: no `released` would ever tell a peer gone, a dead
  participant's inbox would grow without end, and two processes of one id would share it.
- **Publishing to `/queues/<topic>`**: it goes through `amq.default`, which no topic permission
  narrows, so any participant could write any queue.
- **A held name's loss ending the link**: the whole participant reconnecting, every connection
  dropped, for a loss the name's queue makes harmless to attach again.
- **A finite receiver `max-message-size`**, its receive bound counted from what RabbitMQ 4.4 adds to
  a delivery: any participant could end another's link with one message, and a broker that adds
  more would end it on honest parcels at its bound.
- **A fixed allowance for what a broker adds**: a number of no standard.
- **`released` or `modified` as a retry, or a hold for copies past the next**: RabbitMQ's requeue
  moves backwards on one link, which the core's sequence would have to reorder.
- **`noSubscriber` false**: `released` is, for an inbox, exactly MQTT 5's 0x10, and what tells a
  peer gone without a will; a refused OPEN fails a connect at once all the same, so the flag off
  would change the reason a connect names, not its time.
- **Name queues a server's participant declares, auto-delete**: one loses every OPEN it holds as its
  last member detaches, which a full server does while full, and needs configure on names.
- **The C# side writing the profile itself**: AMQPNetLite takes no message already written.
- **RabbitMQ.AMQP.Client**: no manual credit, no peer bound, recovery on, and a second licence.
- **AMQP over a WebSocket in a page**, and the demo over AMQP from Node: no open-source RabbitMQ 4
  offers the first, and without it the second is the interop again.
- **A publisher's identity from RabbitMQ's validated `user-id`**: properties' second field, so it
  changes the profile and its count; a capability no other binding gives; and a use of the core's
  of its own, an OPEN's id or an `ELSEWHERE` judged against it, which is a change of 15.18 and 15.22.

## Decision

**AMQP 1.0 on RabbitMQ 4 alone, over TCP or TLS** (spec 15.32): its management, its addresses and
its permissions are RabbitMQ 4's, so the binding names its broker. A parcel is one message's Data
section; a topic is its tokens joined by `.`; a participant reads a topic at `/queues/<topic>` and
writes one through the topic exchange named its root, at `/exchanges/<root>/<topic>`. A server's
name is its queue, which the deployment provisions: every participant serving it, alone or in a
group, whatever its side, consumes it, its broker handing each message to one. Its handles' type is
`AMQP`.

**A link is one fresh connection, and its incarnation ends with it** (spec 15.33). Its OPEN names
the id as its container-id, its virtual host as `vhost:<it>` and its `idleTimeout`, 30 s by default,
as its idle-time-out, the link lost once nothing came for twice that. It authenticates by SASL PLAIN,
the id its user, its password given or asked of its provider anew at each link's start, its
password crossing off the machine under TLS or over a leg its application says is secured
elsewhere, and its URL holding no user information
([0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md)),
or by SASL EXTERNAL under a client certificate RabbitMQ maps to the id's user, its `tls` of
[0053](0053-a-client-presents-the-tls-certificate-and-trusts-the-authorities-its-application-names-in-one-shape-on-every-side.md)'s type: never both, and never
ANONYMOUS, which no adapter given neither falls to. The SASL init carries the host it read, with
one final dot left out of a domain and brackets left out of an address. It carries that name
under PLAIN and EXTERNAL, in the clear and under TLS (spec 15.33). Its inbox is an exclusive,
classic, not durable queue of its name, declared through the management on that connection, 201
or 200, then bound to the root's exchange by its own name, 204. It ends with the connection, and a start that
fails between the two leaves no queue, since it closes its connection. While another connection of
the id holds the inbox, the start fails on the 400 and the participant's reconnection tries again:
the earlier link keeps the id, where MQTT 5's later one does. A link is established once its OPEN
came and its inbox's receiver attached; before that, its broker's end of its inbox's session or
receiver refuses the inbox. From then on, the end of its connection, of that session or of that
receiver is its link lost, and its inbox is never attached again in place, since a receiver detached
hands its unsettled messages back on the same connection, which the core would read behind later
parcels.

**A stop deletes its inbox** (spec 15.21, 15.24, 15.33): within one `connectTimeout` from its call,
it takes no new publication, and once what it was handed went, each outcome come, it deletes its
inbox through the management, as its inbox is let go, then detaches its receivers and closes its
connection with no error. The exclusive queue would end with the connection all the same, but only
once its broker processed the close, a parcel to it taken meanwhile; deleted, it is let go as an
MQTT 5 subscription is by its UNSUBACK, so once a stop settled a message to the inbox is `released`,
no subscriber, on every binding alike. The deletion goes after the drain, so that no CLOSE still
waiting on its sender's credit is overtaken and its peer reads `released` before its 1001. Before
its adapter's stop, its participant lets each name go, a DETACH of the name's receiver in the
stop's turn, its CLOSEs then, its receiver handing nothing on once its DETACH is asked, and awaits
each, refusing 503 `busy` the one OPEN its credit of 1 holds (spec 15.21, 15.34): an OPEN that comes
during the stop waits in its name's queue, for another member or for the participant's next link
within its life, and a peer told 1001 that connects again before its broker read the DETACH may
meet a 503 and wait one reconnection delay, the DETACH and the CLOSE's transfer riding different
sessions. A name's queue keeps holding its name's parcels through the stop (spec 15.38). A stop fails what waits on its
link, none of it a no subscriber, which `released` alone tells (spec 15.33, 15.35).

**Sessions are the walls** (spec 15.33): one for the inbox's receiver, one for each name served,
one sending to inboxes and one sending to names, each to the anonymous terminus, and the management
pair's only while a request is under way. A name its broker denies ends its own session and is
refused; a held name's receiver its broker ends is attached again once, in place, on a fresh
session, the core told nothing, since what its queue hands again is an OPEN the core drops as a
copy or resets as a second acceptor's (15.18); that refused, or the name lost a second time on the
same link, is its link lost, so the core's next link wants the name again and reports it unserved
where its broker still refuses it. While it is attached again, the name is held: a subscription to it is
held at once, and its unsubscription or a stop lets it go at once, its session ended and its
receiver never given credit (15.33). A sending session that ends, or whose sender its broker
detaches, which the adapter then ends, refuses each publication it held, the link kept, and the next
publication begins another; on the sending side the wall is per session: an OPEN to a name its
client may not call fails each OPEN in flight beside it. A subscription that the names held and
asked leave no session under the OPEN's `channel-max` is refused at once, naming it. A name's first
subscription not held within `connectTimeout` fails, its session ended and its receiver never given
credit, its link kept. A first ATTACH holds nothing yet, so its failure is the name's alone; a
re-attach's loses the link because the participant counts that name held. Every session counts
against channel-max from its BEGIN until its broker's END comes, since rhea and AMQPNetLite free its
channel only then. The management keeps one channel, one session at a time, so that a stop can
always ask its inbox's deletion. Any other session that finds no channel waits: a name attached
again first, since its bound passed loses the link; then a sending session; then a name asked, which
fails alone. A sending session begun after the start has its sender attached within one
`connectTimeout`, its channel, its BEGIN and its ATTACH's answer awaited, or the link is lost: a
broker that answers heartbeats and none of those is broken, and a server that can send nothing would
go on taking OPENs. Credit is how a broker asks a sender to wait, and has no such bound. A link
takes four sessions beside its names, its inbox's, its two senders' and the one its stop asks its
inbox's deletion on, so an OPEN that gives fewer fails its start. A link of its
own whose ATTACH is answered with no terminus of its own is refused (spec 15.33; Transport §2.6.3).

**A subscription is a receiver of its queue, unsettled, `first`, with no `max-message-size`, under
credit of its own** (spec 15.34): the inbox's `linkCredit`, 1,000 by default, and a name's 1, granted
as it attaches, one more as each message is settled, never as one arrives. A name's 1 is the
receiver-paced flow of Transport §2.6.7, which RabbitMQ's fair dispatch among competing consumers
plays at a prefetch of 1: its queue hands each member one OPEN at a time, so that one with room for
one takes it and the others wait for whichever member reads next, none prefetched by a member that
would refuse it 503; it costs a round trip per OPEN, on a connection's establishment alone. It is
held once its ATTACH named its source, and refused on an ATTACH that names none and a DETACH, or on
its session's end, naming the condition; one asked again while it is under way waits for it. A name
is let go once each message its receiver handed on was settled and then its DETACH came, none handed
on after it is asked, all within one `connectTimeout`, past which the link is lost, since a broker
that answers heartbeats and not a DETACH is broken: RabbitMQ requeues a message detached unsettled,
and an OPEN whose connection its server took and has since closed would be answered anew, its pair
gone. A name whose subscription is under way as it is let go is never held: that subscription fails
once its ATTACH is answered, or once its own bound ended its session, and the name is let go then. A
link that ends before that ATTACH is answered fails that let-go with it. Under a stop, a let-go past
its bound loses no link: the stop ends it within its own bound, and what waits to be published still
goes. An inbox, a test's peer's or its own at a stop, is let go once the management deleted it,
answered within `connectTimeout`, what comes meanwhile handed on and credited, since its messages end with it. No departure is
subscribed: the adapter offers no will.

**A publication is one message of format 0, of one profile** (spec 15.35): a header only where the
core asks a life, its `ttl` alone, in whole milliseconds rounded up, 1 at least; properties whose
`to` alone is set; one Data section; each value in the smallest of its encodings, so that a
message's size is one formula on every side. It goes within its sender's credit, later ones waiting
in their order, the TypeScript adapter keeping that queue itself on `sendable`. `accepted` is taken;
`released` is no subscriber, its exchange routing its topic to no queue: an inbox its broker ended,
or a name no deployment provisioned; `rejected`, or any other outcome, refuses it, naming its error.
A publication past its sender's ATTACH `max-message-size`, counted, is refused as it is asked. The
TypeScript side writes the profile itself and hands rhea the bytes; the C# side has AMQPNetLite
2.5.5 write them, whose encodings are the profile's, pinned by the lockfile and
`Directory.Packages.props` and held to the profile by `amqpMessages`. The reference is the spec's
writer, `spec/generators/amqp_messages.py`, which both sides play.

**A received message is settled `accepted` once the core took or dropped it, and never otherwise**
(spec 15.36), on the receiver it came on, never on its successor; `released` or `modified` would
have RabbitMQ hand it again behind later ones. A message whose body is other than one Data section,
or whose payload passes the receive bound of the topic it came to, is handed on as no parcel, its
link kept. Its header, annotations and properties are read for nothing, so nothing a broker adds to
a delivery bounds what a participant takes.

**Every bound is counted to the byte by one formula** (spec 15.37): `S = L + 10 + D + 3 + w(N) + N`,
L the header's 13 bytes counted whatever the message, D the address's bytes, w(N) 2 under 256 and 5
otherwise, the largest payload found by a search. What a participant publishes is held within its
sender's ATTACH `max-message-size`; its receive bound is the same count within its own
`maximumMessageSize`, 16,777,216 by default: `bead.i.server` takes 16,777,156 bytes, and under 4,096
a message to `bead.i.peer` carries 4,038. The receive bound is asked of the adapter by its inbox's
topic: nothing of the core changes.

**No receiver names a `max-message-size`** (spec 15.34, 15.36): RabbitMQ answers a delivery past one
by ending the receiver's session while its publisher reads `accepted`, and every participant may
write every inbox, so a finite one would let any peer end any participant's link with one message.
What a library holds of one message is bounded by the broker's `max_message_size` instead, which
every publisher's ATTACH carries and RabbitMQ enforces, `linkCredit` of them at most on their way to
the inbox's receiver.

**A deployment's broker is half of the binding** (spec 15.38): the user it authenticates is the id;
it provisions the root's topic exchange and each name's queue, bound by the name, and no participant
declares either; its permissions, anchored, let a participant alone configure, bind and read its
inbox, every participant write the exchange and by its topic permissions any inbox, a server's
participants alone read its name's queue and its clients alone write its name, and no one write the
default exchange; its queues are unbounded or hold `maximumConnections` × `maximumUnsentBytes`, one
that drops losing connections by their gaps and one that rejects ending them; it sizes its
`max_message_size` and its `session_max_per_connection` for its participants. Its topic permissions
grant every token's inbox by one pattern, `^<root>[.]i[.][A-Za-z0-9_-]+$`, never a list of ids: a
write its permissions refuse is no one transfer's outcome but a session error,
`amqp:unauthorized-access`, which ends the session that sent it and fails each publication that
session held, so a valid OPEN naming a token no user holds would end a server's inbox-sending
session. The pattern keeps clear of braces, since RabbitMQ's topic authorisation expands
`{username}`, `{vhost}` and `{client_id}` in one; the participant holds a token's length.
`tools/amqp-broker.mjs` is its example: RabbitMQ by its digest, definitions and a password drawn per run, a container name
and loopback ports of its own, its `heartbeat` 10.

**The libraries' automation is off**: no reconnection or recovery, receivers that accept nothing on
their own and restore no credit, a sender checked for credit before each transfer, every link,
session and connection given its closed callback before its first operation, every callback and
outcome gated by the incarnation it was made in. The management helper is code of Bead's own beside
rhea's two defects: it opens its pair one link after the other on its own session and ends that
session after each request, so no evicted index entry outlives it, settles nothing but `accepted`,
so no batch mixes outcomes, and fails a request under way on its link's DETACH, its session's end or
its connection's loss, matching no answer of an ended pair to a later request.

## Consequences

**An id's next link after a silent loss waits for its broker**: no link of an id takes another over,
so after its own connection went silent, the id's next link is refused until its broker reaps the
dead connection, three of its `heartbeat` and its close, 210 s by default and 40 s at a `heartbeat`
of 10. The participant's reconnection, an attempt a second without end by default, links once it is
reaped; a `maximumAttempts` an application sets outlasts that, or the reconnection ends first. A
deployment that wants a short lockout lowers its broker's `heartbeat`, at the cost of an empty frame
from every client each half of it. During it, the dead inbox still takes parcels: Bead's heartbeat
(15.21) is the only word on a peer gone silent, as for every binding without a will. A row of
"Differences" in [`docs/support.md`](../support.md).

**A connect to a provisioned name with no member waits its time**, its OPEN held in the name's queue
for its life, where over MQTT 5 at least once 0x10 fails it at once; `released` has two causes, an
inbox its broker ended and a name no deployment provisioned, and never a provisioned name with no
member. A row of "Differences".

**A participant serves 60 names under RabbitMQ's default** of 64 sessions a connection, its inbox's,
the two sending ones and the management's taking four; a deployment that needs more raises
`session_max_per_connection`, at most 65,535, each session a process of its broker's. A row of
"Differences".

**A denied OPEN fails those in flight beside it**, each connect failing at once and the next OPEN
going on a fresh session: a denied name is a misconfiguration, and the binding does not spend a
session per name against the 64.

**No receiver limit**: what a library holds of a message is its broker's `max_message_size`, not the
participant's own bound, where over MQTT 5 it is the participant's Maximum Packet Size; a deployment
sizes the one against `linkCredit`, as over MQTT 5 a Receive Maximum against a Maximum Packet Size. A
row of "Differences".

**A held name's receiver is attached again once**, so an operator's withdrawn grant or deleted queue
costs a name its subscription and, at a second loss, the link; a contract that let an adapter tell
one subscription lost, the link kept, would serve it better, and is not written: AMQP 1.0 alone
would use it.

**The C# side's bytes are AMQPNetLite 2.5.5's**: an upgrade that writes another encoding fails
`amqpMessages` before anything ships. The TypeScript side writes its own and is held by the same
group.

**A participant's publications go under its broker's credit**: 170 at a time on RabbitMQ 4.4, about
5,700 a second at 30 ms a round trip.

**Order and copies hold as the core has them**: a parcel past the next awaited is a loss (15.19),
with no hold, since the binding settles each message `accepted` alone and never attaches its inbox
again in place (15.33, 15.36), so no requeue reaches a live connection.

**AMQP 1.0 runs in no page**: no open-source RabbitMQ 4 carries it over a WebSocket, so the adapter
runs in Node alone and refuses a page, naming why, a row of "Differences".

**AMQP 1.0 over TLS is played, SASL EXTERNAL among it**: the fixture's RabbitMQ listens over TLS
beside TCP, under a CA and client certificates drawn for the run, each certificate's common name its
id's user, each given to its adapter as its `tls`
([0053](0053-a-client-presents-the-tls-certificate-and-trusts-the-authorities-its-application-names-in-one-shape-on-every-side.md)), and each adapter's twin starts participants over `amqps` with SASL EXTERNAL, sends and
receives a parcel and stops their links: `amqp-broker-adapter.test.ts`'s `starts participants over
amqps with SASL EXTERNAL, sends and receives a parcel, and stops their links` and
`AmqpBrokerAdapterTests`'
`Starts_participants_over_amqps_with_SASL_EXTERNAL_sends_and_receives_a_parcel_and_stops_their_links`,
which the matrix's row of AMQP 1.0 over TLS cites. MQTT 5 over TLS is
[0041](0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md)'s.

**A stop costs a management request**, a round trip within its `connectTimeout`, to delete its
inbox, which a lost link does not: an inbox its broker reaps after a loss takes parcels until then.
Its names' DETACHes cost a round trip before its adapter's stop, within one `connectTimeout`, past
which its link is lost (spec 15.34), its CLOSEs already handed at its call: two `connectTimeout`s
at worst against a broker that answers nothing.

**Ahead**: a publisher's identity a broker vouches for, standing for an `ELSEWHERE`
([0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md)),
by a decision of its own: it is no capability MQTT 5 or core NATS gives; over AMQP 1.0 RabbitMQ
validates `user-id`, properties' second field, which changes the binding's profile and its count and
gives the core a use of its own under 15.18 and 15.22, as this record weighs it.

**Its gates**: the cases over `amqp` of `spec/transports.json` and its `brokers.amqp`, a
participant's stop among them, its inbox finding no subscriber once it settled and its name's queue
holding an OPEN; `amqpMessages` and `amqpPublishBounds`; the places `amqpBrokerAdapter.idleTimeout`
and `amqpBrokerAdapter.connectTimeout`; the adapters' twins, against a scripted AMQP 1.0 peer and
against the fixture, the inbox deleted at a stop among them, an OPEN that comes during a
participant's stop waiting in its name's queue and answered at its next link, and the management
helper's; each adapter's twin over TLS against the fixture's TLS listener, participants started over
`amqps` with SASL EXTERNAL; the interop over AMQP 1.0 both ways, a name served by two in one group
proven by no ACCEPT ever answered twice; and the CI job `amqp`, `BEAD_AMQP_REQUIRED=1`, TLS and SASL
EXTERNAL included.

## The Tenth Man

The decision met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)):
ten objections, each verified against its probe or its source before it was answered, five
accepted, five in part, none refused. The dissent also checked and upheld the draft's counts — 4,038
bytes a message to `bead.i.peer` under 4,096 — rhea's transfer already written split across frames,
and the idle-time-out each library announces against the one it enforces.

| Objection                                                                                                                                                                                                                                                                                                                                         | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The exclusive inbox's lock is read only as takeover prevention: after a silent loss, the id's next link is refused until RabbitMQ reaps the dead connection, about 60 s, where MQTT's takeover is immediate; not among the draft's open points.                                                                                                   | **Accepted, and worse than claimed.** Measured: three of the broker's `heartbeat` to call the client silent, then its close — 40.2 s at a `heartbeat` of 10, 210.0 s at the default 60 — whatever idle-time-out the owner announced, 0 or 30,000. It also falsifies two lines the objection did not name: the broker's heartbeat finding a peer dead at 60 s, and `released` hastening a gone peer, since the dead inbox takes parcels until it is reaped. The binding states the lockout (15.33, 15.38), the reconnection that outlasts it and `heartbeat` as the deployment's lever; a row of "Differences" against MQTT 5's 0x8E; the twin `fails its start on a declaration answered other than 200 or 201, naming it, and while another connection of its id holds the inbox, its participant linking once it is let go (spec 15.33)` against the fixture at a `heartbeat` of 10. An inbox per incarnation, which would lift the lock, is weighed and not taken: two live links of one id would each read every parcel.                                                                                                                                  |
| A held name's receiver loss is a link loss in one place and the inbox's alone in another; the link-fatal reading drops every name and connection for a loss a name's queue makes harmless to attach again, and the contract offers no signal for one subscription.                                                                                | **In part.** The contradiction is resolved one way, everywhere (15.33, its twins `tells its link lost once on the end of its connection, or of its inbox's session or receiver, closes its connection, and lets nothing of a lost link reach the next (spec 15.33)` and `attaches a held name's receiver again once, on a fresh session, when its broker ends it, telling no loss, and tells its link lost when that is refused or the name is lost again, never attaching a name it lets go (spec 15.33)`): only the connection and the inbox's session or receiver end the link; a held name's receiver is attached again once, in place, on a fresh session, its unsettled OPENs coming back as copies the core drops (15.18). Where that is refused, or the name is lost again on the link, the link is lost, so that the core's next link reports the name unserved — not reported unserved with the link kept, which the contract cannot say. Widening 15.24 for it was put to the user and not taken: AMQP 1.0 alone would use it. Dropping the receiver limit removes the oversize cause, leaving the operator's: a queue deleted, a grant withdrawn. |
| A finite receiver `max-message-size` and a receive bound counted from RabbitMQ 4.4's delivery weld one broker build's annotations into a conformance number, and a broker that adds more ends the inbox on honest parcels; the research recommended the receiver unlimited and a local bound.                                                     | **Accepted, for a reason the objection did not give.** Verified: RabbitMQ ends the receiver's session past its limit while the publisher reads `accepted`; unset means unlimited (§2.7.3); and 15.38 lets every participant write every inbox — so a finite limit is a lever any peer pulls to end any participant's link, under the defaults with one 16 MiB message, delivered 64 bytes past it. MQTT 5's broker discards instead (§3.1.2.11.4). No receiver names a limit (15.34); the receive bound is the publish formula within `maximumMessageSize` (15.37: 16,777,156 by default), the adapter dropping a payload past it as no parcel (15.36); a count of what the broker adds, and the vectors of it, leave; what a library holds of a message is the broker's `max_message_size`, which 15.38 states. A row of "Differences", by the standards, not of "Leveled down".                                                                                                                                                                                                                                                                             |
| One session per served name caps a participant at about 60 names under RabbitMQ's default of 64 sessions, with no MQTT analogue and no row of the matrix.                                                                                                                                                                                         | **Accepted.** A `channel-max` of 63 measured: 64 sessions, 60 names beside the inbox's, the two sending ones and the management's. The ceiling is stated (15.33, 15.38), a subscription past `channel-max` refused naming it (the twin `refuses a name whose ATTACH names no source and is detached, whose session its broker ends, or past its broker's channel-max, naming it, and keeps every other (spec 15.34)`), `session_max_per_connection` named as the deployment's lever, at most 65,535, and a row of "Differences". A held name's loss staying the name's, the session a name costs serves it. One shared session for names was weighed again and not taken: a denied subscription would fail every pending one beside it.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Byte identity between a hand-written TypeScript encoder and AMQPNetLite's has no standard behind it and makes AMQPNetLite the reference; both sides should write the profile, AMQPNetLite a cross-check.                                                                                                                                          | **In part.** The reference is the spec: 15.35's rule, each value in the smallest of its encodings (Types §1.6), and the generator's writer, `amqp_messages.py`, which both sides play through `amqpMessages`; the byte identity serves 15.37's formula, which RabbitMQ holds to the byte, 4,096 against 4,097. The C# side cannot write the profile itself: AMQPNetLite's section encoders are `internal abstract` and its sender always encodes. So its bytes are AMQPNetLite 2.5.4's, pinned by the lockfile and `Directory.Packages.props`, `amqpMessages` the gate that fails on a drift at an upgrade, as this record and `docs/support.md` say.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `noSubscriber` over AMQP fires for a name never provisioned and not for a provisioned name whose server is down, so a connect to a down server waits its time where MQTT's fails at once; perhaps the flag should be false.                                                                                                                       | **In part.** The difference is stated where a reader meets it: 15.35 gives `released`'s two causes, 15.38 the wait, `docs/support.md` a row of "Differences" with the case `a server that stops closes each connection with 1001 and lets its name go: an OPEN after it waits in its name's queue` over `amqp`. The flag stays: `released` is Messaging §3.4.4's "not and will not be acted upon", for an inbox exactly MQTT 5's 0x10, and what tells a peer gone without a will; a refused OPEN fails a connect at once all the same, so `false` would change the reason named, not the time. 15.31 already has MQTT 5 wait for a name no participant may read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| The management helper is new code beside rhea's two defects, the path the research would not call ready, with no twin for a request cut by a remote detach or a loss between declaration and binding, which leaves a queue declared and unbound.                                                                                                  | **In part.** The twins are added on both sides: `fails its start and closes its connection when its management's link is detached, its session ended or its connection lost between its inbox's declaration and its binding, and leaves no queue of its id behind (spec 15.33)`, against the fixture too, the queue's end read by management; and the helper's `fails each request under way when its link is detached, its session ends or its connection is lost, and matches no answer of an ended pair to a later request`. This record names the helper Bead's own code and the two defects of rhea's it works around. The unbound queue cannot outlive the start: the inbox is exclusive to the connection, and a failed start closes the connection, the queue ending with it. RabbitMQ's management offers no request that declares and binds at once.                                                                                                                                                                                                                                                                                                |
| The sending side's wall is coarser than "a session per name" says: one denied OPEN ends the session for names and fails every OPEN in flight on it to names the client may call.                                                                                                                                                                  | **Accepted.** Stated in 15.33 and here, with the session for inboxes alike, and against the fixture in the twin `refuses each publication a sending session held as it ends, keeps its link, and begins another for the next (spec 15.33)`. A sending session per name is weighed and not taken: it spends what the session ceiling counts for a misconfiguration whose collateral is one round trip, each connect failing at once and the next OPEN going on a fresh session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| The demo over AMQP never runs in the demo: no page offers `?transport=amqp`, so it is the interop again under the demo's name.                                                                                                                                                                                                                    | **Accepted.** No demo leg runs over AMQP, and no CI step or fixture's queue serves one. The demo, the site and DevTools align where a feature touches them, and AMQP 1.0 touches none: no page reaches the broker, and DevTools shows a handle's type as it comes. `docs/support.md`'s row `AMQP 1.0 in a page` says why.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| (a) The examples of the count change subject silently, `bead.i.peer` then `bead.i.server`; (b) the 20 bytes of a broker's header are an upper bound, not a width seen; (c) a publisher's identity is deferred again though RabbitMQ validates `user-id`; (d) 1,000 credits × 16 MiB is an exposure in flight MQTT's smaller packets do not reach. | **In part.** (a) Accepted: each example names its inbox (15.37). (b) Accepted: the 20 bytes are an upper bound over RabbitMQ's redelivery fields, counted in no bound. (c) In part: [0010](0010-a-request-presents-a-credential-of-a-scheme.md) and [0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md) cite its weighing here: `user-id` is properties' second field, so it changes the profile and its count, and it gives the core a use of its own under 15.18 and 15.22; ahead, `docs/support.md` naming `user-id` its way, the choice put to the user. (d) In part: the sentence goes in (15.38, the deployment sizing `max_message_size` against `linkCredit`); the default stays — MQTT 5's Receive Maximum of 65,535 × a Maximum Packet Size of 16 MiB is the larger exposure, so the comparison is refused.                                                                                                                                                                                                                                                                             |

The integration met a dissent of its own, each point verified against the code: its third, the
link up once the inbox's receiver attached, upheld the code as it stands, and every other was
accepted.

| Objection                                                                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A name's receiver granted `linkCredit` prefetches the OPENs waiting in its queue, which a member with room for one refuses 503 rather than leave there.                                        | **Accepted.** A name's credit is 1 (15.34), Transport §2.6.7's receiver-paced flow and RabbitMQ's fair dispatch at a prefetch of 1; the twin `grants a name's receiver a credit of 1, so that of the OPENs its broker holds for a member with room for one it hands on one, the others left in the name's queue, none refused (spec 15.34)`. |
| (1) `a_group_at_its_bound` over AMQP blames RabbitMQ for its dropped gauge, and one waiting OPEN proves too little.                                                                            | **Accepted.** Its comment says the gauge holds 1 for less than a poll; the case waits two OPENs, frees the second by a RESET of its pair and reads the third's ACCEPT, citing 15.38, a REFUSE 503 failing it.                                                                                                                                |
| (2) The let-go's bound is the code's, not the spec's, the sides diverging past it; the TypeScript side settles on an ended link; 15.34 names another member as the reason.                     | **Accepted.** One `connectTimeout` bounds the settlement and the DETACH, the link lost past it on both sides (15.34, 15.37); a receiver that ended settles and counts nothing; 15.34 carries this record's reason, an OPEN answered anew.                                                                                                    |
| (4) A name subscribed while its subscription is under way is held before its ATTACH on one side and attaches a second receiver on the other, and one an unsubscription meets is held after it. | **Accepted.** One under way is waited for, and one an unsubscription met is let go once attached, never held (15.34), on both sides.                                                                                                                                                                                                         |
| (5) A refused inbox deletion leaves what came meanwhile unsettled and its credit spent, and the TypeScript deletion has no bound.                                                              | **Accepted.** The flag marks only the inbox's DETACH as asked, so it hands on and credits during the DELETE; each side's deletion is bounded by `connectTimeout`.                                                                                                                                                                            |
| (6) The bounds' ranges are stated nowhere, the "Leveled down" row cites 15.34, and the twins assert different things.                                                                          | **Accepted.** 15.37 states both, `maximumMessageSize`'s from a Data section's `vbin32` and an OPEN's 4-byte receive bound; the row cites 15.37; the twin of the receive bound is widened to the ranges and plays the same assertions on both sides.                                                                                          |

### On a stop that deletes its inbox

The round of [0041](0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md)'s
"On a stop that lets go of each subscription", one of whose objections reaches this binding.

| Objection                                                                                                                                                                                                                                                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The guarantee drafted for 15.21, nothing routed to a stopped participant's names or inbox, is false over AMQP 1.0: a name's queue holds an OPEN through a stop by design, and the inbox, an exclusive queue, ends only once its broker processed the CLOSE. | **Accepted, as the same guarantee on every binding.** Verified against the fixture's RabbitMQ: after the TypeScript adapter's stop settled, its DETACHes and its CLOSE awaited, 91 of 200 parcels to its inbox were taken. The stop deletes its inbox through the management after the drain, before the DETACHes and the CLOSE, within its one bounded stop, as its unsubscription of an inbox already does on both sides; 15.33 says so, and 15.21 excepts what a name's queue holds (15.38). A stop and a start at once under the same id were probed too: none of 300 starts met the former inbox. |

### On a stop that lets each name go first

The round of [0041](0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md)'s
"On a stop that lets each name go first", one of whose objections reaches this binding.

| Objection                                                                                                                                                                                                                                                                     | Answer                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The draft refused the concurrent order for a race over AMQP 1.0, a peer told 1001 reconnecting onto the stopping member, which did not show; measured on every binding, the concurrent order closes the same window, tells the 1001 a round trip sooner and settles no later. | **Accepted.** Verified against the fixture's RabbitMQ: 10 of 10 reconnections opened by the other member, none refused 503, the 1001 read at +152 to +168 ms; no OPEN taken during the stop alone, and 228 of 228 opened by the group. The stop hands its names' DETACHes, then its CLOSEs, in its turn; the race stays stated, a 503 and one reconnection delay, no loss. |

### On a name attached again

The round on the reattach of a name's receiver its broker ends, on both sides, met by one dissent
at xhigh: eight objections, each accepted, the rule they settle stated in 15.33.

| Objection                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C#: `Names` and `Reattachments` can both hold one key. A broker DETACH between a first subscription's credit and `SubscribeName` registers a reattachment, and `SubscribeName` still stores the dead receiving. An unsubscription then lets go only the dead entry, and the reattach is credited after the let-go settled. One OPEN sits unsettled, and the name reads as held but hands nothing on. A regression of the first fix of the reattach.                                 | **Accepted.** `SubscribeName` does not store a receiving that has ended: its reattachment holds the name. `Unsubscribing` lets go of a key's reattachment whether or not `Names` also held it. A twin on both sides forces it, through the script and, in C#, a test hook awaited once a name's credit went: the first ATTACH answered, then detached at once (resource-deleted), and an unsubscription as the name attaches again. It asserts the session ends with no FLOW, and that a later subscription attaches anew.                                                                                                                                      |
| The shared behaviour is one the spec does not state, and the spec says otherwise read literally. A let-go of a name being attached again settles with no word from its broker, against 15.24's "said let go by its broker" and 15.34's "once its DETACH came". A subscription during a reattach is held at once, against 15.34's "waits for it". The twins cite 15.34 for what is 15.33's. The principle "never given credit" is applied to one of the two not-yet-held paths only. | **Accepted, with the second path aligned too.** 15.33 states that while a name's receiver is attached again, the name is held: a subscription to it is held at once, and its unsubscription lets it go at once. Its session is ended whether or not its ATTACH was answered, and its receiver is never given credit (AMQP 1.0 §2.5.5). 15.24 names that one exception. A first subscription met by an unsubscription also goes without credit on both sides. Credit given there lets the broker send: at least once it is a message requeued, and at most once a pre-settled message that `Take`'s let-go guard drops, so a message lost. The twins cite 15.33. |
| C#: a stop while a name is attached again. `Stands` ignores `IsStopping`, and `Stop`'s snapshot reads `Names` alone, so a reattach answered after it is credited and hands messages on until the CLOSE. TypeScript's `endOf` ends it.                                                                                                                                                                                                                                               | **Accepted.** `Stands` refuses under `link.IsStopping`. `Stop` marks each reattachment let go and ends its session. TypeScript's `endOf` did not end it either: its reattach was credited while the stop's inbox deletion was held, so it ends each reattaching session at once too. A twin on both sides: stops while a name attaches again, its session ended, no credit.                                                                                                                                                                                                                                                                                     |
| C#'s no-FLOW assertions cannot fail through the adapter: AMQPNetLite rejects every command but END once a session sent END, and the script cuts on any frame past END. The first fix's ordering (in `Names` before credit) is pinned by no test.                                                                                                                                                                                                                                    | **Accepted.** The C# FLOW checks are labelled as the library's guarantee, in a comment that says so. A test pins the ordering: a reattached receiver is credited and a message comes, an unsubscription comes before its settle, and the DETACH waits for the DISPOSITION. Its twin lands on TypeScript.                                                                                                                                                                                                                                                                                                                                                        |
| The twins run different interleavings under one title. C# answers the let-go reattach's ATTACH after the fresh subscription holds the name, TypeScript before.                                                                                                                                                                                                                                                                                                                      | **Accepted.** Both sides run the three cases: answered before the fresh subscription, answered after it, and never answered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| TypeScript's held-END script switches off its own §2.5.5 guard: a held END defers the channel's unmapping, so any frame sent past END is read and applied.                                                                                                                                                                                                                                                                                                                          | **Accepted.** The script holds only the reply END. It refuses and records any frame past the END as it is read, and answers the held ATTACH through the session reference. The TypeScript twin then pins "nothing after END", as the C# one does.                                                                                                                                                                                                                                                                                                                                                                                                               |
| TypeScript's reattach has no bound, where C# ends the link past `connectTimeout`. TypeScript also reattaches during a stop's drain, where C# refuses under `IsStopping`. The `connectTimeout` row does not name the reattach.                                                                                                                                                                                                                                                       | **Accepted, the divergence aligned on C#'s form.** TypeScript's reattach is bounded by `connectTimeout`, past which the link is lost. `lostName` refuses during a stop. the `connectTimeout` row of the table after 15.37 names the reattach, with a twin on both sides of the bound.                                                                                                                                                                                                                                                                                                                                                                           |
| Docs, titles and the CHANGELOG. The new twin's title cites 15.34 only. The C# `Subscribe` doc says nothing of a name being attached again. The CHANGELOG's "as the TypeScript side does" holds of behaviour, not of the wire.                                                                                                                                                                                                                                                       | **Accepted.** The titles cite 15.33, on both sides alike. The C# `Subscribe` doc states it. The CHANGELOG says what each side does in behaviour, and names no wire likeness.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

### On how a link ends

The round on a let-go its application asked meeting its stop, and on a loss met by a delivery, on the
TypeScript and C# sides, met by one dissent: twelve objections, eight of them grave.

| Objection                                                                                                                                                                                                                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T1**, grave. A C# stop that finds its link just lost waits for that link's `Down` under the bound the `Down` itself waits a listener under. It can settle first, and the start behind it takes the old `Down` for its own link's. | **Accepted.** 20 stops of 20 settled ahead of the `Down`. That stop now ends the wait for the listeners, and the `Down` is told at once. TypeScript tells both within one turn, a row of the matrix.                                                                                                                                                                                                                                                                                               |
| **T2**, grave. A C# stop takes up to two bounds behind an inbox's let-go: the END of the management's session is given a whole bound after the deletion's.                                                                          | **Accepted.** 3.5 to 3.9 s of a bound of 2 s. That END is given what the let-go's own bound leaves.                                                                                                                                                                                                                                                                                                                                                                                                |
| **T3**, grave. The TypeScript side fails as stopped the let-go of a name met as it attached, though its broker would answer before the link ends.                                                                                   | **Accepted.** That let-go waits for the ATTACH's answer and fails only as the link ends. 15.34 says "ends" where it said "is lost or stopped", which read against the rule.                                                                                                                                                                                                                                                                                                                        |
| **T4**, grave. A let-go that passes its bound under a stop ends the link, and what the stop had still to send is lost, on both sides.                                                                                               | **Accepted.** The bound ends a link whose broker answers heartbeats and no DETACH; a stop ends that link anyway, within its own. The let-go fails in its own words and ends nothing, as an unsubscription over MQTT 5 keeps its link (15.27). 15.34 says so.                                                                                                                                                                                                                                       |
| **T5**, grave. Once a let-go claimed a loss, the C# side drops every other end of that link until the let-go's caller has run. A new link's count of unsettled messages is then cleared by the old one's end.                       | **Accepted.** The condition is gone, and the count reads 1, 1, 0 where it read 1, 0, -1. The server still reports the loss once.                                                                                                                                                                                                                                                                                                                                                                   |
| **T6**. One listener that blocks delays each failure of a lost link by a `ConnectTimeout`, and a test of the suite fails for it.                                                                                                    | **Accepted.** The test gives its adapter a bound of 1 s, its reader held to the end, and fails where the `Down` is told after the calls. The matrix and the CHANGELOG state the wait.                                                                                                                                                                                                                                                                                                              |
| **T7**, grave. An inbox's let-go past its bound under a C# stop fails with an `IOException` where its doc promises a `TimeoutException`.                                                                                            | **Accepted.** It fails with the `TimeoutException`, at a stop or not.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **T8**, grave. The C# side holds, under credit, a name whose ATTACH is answered while its stop is under way, against 15.33.                                                                                                         | **Accepted, on both sides.** The TypeScript side did the same while its stop waited for a publication's outcome. Each fails that subscription with the stop and gives its receiver no credit.                                                                                                                                                                                                                                                                                                      |
| **T9**, grave. A C# let-go settles on the stop's own thread, so a caller that blocks there on the stop holds it for good. Settle it elsewhere, the stop waiting for none of that caller's code.                                     | **Accepted in part.** The let-go settles off the stop's thread, and the hold is gone. The stop still waits for that caller, one bound at most, past the one 15.33 gives a stop. Without that wait, a caller of both hears the stop first in 34 to 36 of 40 runs, though the let-go settled before it, and `628f77d18` is there for that order: `AmqpBrokerAdapter.cs:667`, "what hears both hears its failure first", and `:1248`, "settles before its stop". A row of the matrix states the cost. |
| **T10**. The TypeScript side writes an END behind its CLOSE, against AMQP 1.0 §2.4.3.                                                                                                                                               | **Accepted.** The adapter writes nothing once its CLOSE went. rhea's own answer to a DETACH its broker sends behind that CLOSE is left, an open row of the matrix.                                                                                                                                                                                                                                                                                                                                 |
| **T11**. The matrix keeps an open row on a server's report that the change closes.                                                                                                                                                  | **Accepted.** The row is gone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **T12**. 15.34 parts a rule from its reason and does not say whose stop reports, a Rust cell says "no counterpart" for what is ahead, and the CHANGELOG speaks in the code's names.                                                 | **Accepted.** Each is reworded, and a comment goes back to the type it describes.                                                                                                                                                                                                                                                                                                                                                                                                                  |

A management's session begun while the last one's END is awaited, on the C# side, came up as T2 was
checked, and is U5's below.

Judged: spec 15.24, 15.26, 15.27, 15.33 and 15.34 and `spec/units.txt`; `docs/support.md`, `CHANGELOG.md` and this record; `AmqpBrokerAdapter.cs`, `BrokerParticipant.cs`
and `AmqpBrokerAdapterTests.cs`; `amqp-broker-adapter.ts`, `management.ts` and their tests. The dissent: Opus 5.6
(`claude-opus-5-6`), effort xhigh.

### On what the callers of an ended link's calls hold

The second round on the same change, on the answers to T8 and T9 above and on the sessions of the C#
side's management, met by one dissent: nine objections, seven of them grave.

| Objection                                                                                                                                                                                                               | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **U1**, grave. A C# stop is still held for good, by the caller of a publication or of a start it fails: each settles on the stop's own thread, and a caller that blocks there on the stop holds it.                     | **Accepted, revises round 1** (T9, "the hold is gone"). A stop of a bound of 1 s took 7.0 s, until its caller gave up. A publication and a start now fail off the thread that ends their link, and the stop settles behind both, waiting for none of their callers. Before, it settled ahead of a publication's failure in 25 of 60 runs and of a start's in 18, now in none. A caller of both can still hear the stop first, and more often than before: in 38 to 57 of 60 runs, from 4 to 29. Nothing asks for that order. |
| **U2**, grave. A caller that blocks, as its let-go fails, on another let-go keeps a lost link up: nothing tells the loss before that caller returns.                                                                    | **Accepted.** `Down` came 5.5 s after a bound of 0.5 s. The loss is told once that failure was heard, or 100 ms after it.                                                                                                                                                                                                                                                                                                                                                                                                    |
| **U3**, grave. The C# side fails, as its stop's, a subscription whose receiver was given its credit before that stop was asked, though its broker may hand that receiver a message.                                     | **Accepted, revises round 1** (T8, on the C# side). A stop fails only a subscription given no credit. One given its credit is held and detached, also where the stop has taken the names it detaches by then: a probe found that second case in the remedy the dissent proposed.                                                                                                                                                                                                                                             |
| **U4**, grave. The wait T9's answer keeps costs a stop a whole second bound, and does not always give the order it is for.                                                                                              | **Accepted, revises round 1** (T9, "one bound at most"). A stop waits until each let-go's caller has run, within what its own bound leaves and 100 ms at least. A stop whose CLOSE came at 0.6 s of a bound of 1 s took 1.6 to 1.7 s, now 1.0 s, and is heard first in none of 240 runs on Linux. The 100 ms stay: with none, the order is lost in 33 to 36 of 40 runs where the CLOSE is never answered, and no wait keeps both against a caller that blocks for longer than the bound. A row of the matrix states them.    |
| **U5**, grave. The C# side's one management session at a time, as first written, can lose its turn: a deletion begun as the last session's channel comes free is refused by AMQPNetLite, and its turn never given back. | **Accepted.** The turn is given back where no session began, and that session waits for its channel (U7). Each of 600 deletions asked four at a time under a channel-max of 4 is answered, where 40 of 56 timed out. With both, the management keeps to one session at a time (spec 15.34), and its row leaves the matrix. A management's END that never comes holds the next deletion to its bound and the stop to its own, on both sides: 506 to 517 ms and 503 ms of 500.                                                 |
| **U6**, grave. Over an AMQP stop, a TypeScript let-go that met a subscription fails with the link where that subscription's own bound passed first. 15.34 lets the name go there.                                       | **Accepted.** The bound ends that subscription's session under a stop too, and the name is let go, as on the C# side.                                                                                                                                                                                                                                                                                                                                                                                                        |
| **U7**, grave. A C# name that waits for a channel is refused with `amqp:not-allowed` as that channel comes free: its library frees a channel only after it has told the session's end.                                  | **Accepted.** 1 to 4 of 200 subscriptions failed while an inbox was let go. A session its library finds no channel for tries again a millisecond later, by the adapter's clock, until its caller gives it up.                                                                                                                                                                                                                                                                                                                |
| **U8**. A stop asked as its link is lost settles ahead of the let-go that loss fails, on both sides.                                                                                                                    | **Accepted.** 18 to 20 of 20 on the C# side and 20 of 20 on the TypeScript side, now none. The TypeScript side also holds to it for an inbox, which the proposed remedy left out.                                                                                                                                                                                                                                                                                                                                            |
| **U9**. The matrix, the CHANGELOG and this record's answer to T9 state what U1 and U4 disprove.                                                                                                                         | **Accepted.** The first two say what holds, and this table revises the third.                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Judged: spec 15.24, 15.33 and 15.34; `docs/support.md`, `CHANGELOG.md` and this record;
`AmqpBrokerAdapter.cs`, `AmqpChannels.cs`, `AmqpEndpoints.cs`, `AmqpManagement.cs` and
`AmqpBrokerAdapterTests.cs`; `amqp-broker-adapter.ts`, `management.ts` and their tests. The
dissent: Opus 5.6 (`claude-opus-5-6`), effort xhigh.

### On what a stop waits for, and what the calls it ends say

The third round on the same change, on the answers to U1 and U4 above, met by one dissent: eleven
objections, seven of them grave.

| Objection                                                                                                                                                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **V1**, grave. The caller of a C# let-go that has settled holds a later stop for its whole bound, though the let-go succeeded and no stop was asked then.           | **Accepted, revises round 2** (U4). The stop awaited each let-go until its caller had run, whatever its outcome: 4.0 s of 4 s behind a success, a refusal, or a caller still at work 500 ms later. It awaits only those its link's end fails, and takes 0 to 1 ms.                                                                                                                                                                                                                                                                           |
| **V2**, grave. A second C# stop settles before the first, and a start is accepted meanwhile, against 15.33.                                                         | **Accepted.** An earlier commit of the branch let go of the link before the stop waited for the callers of its let-gos. It is held until the stop settles.                                                                                                                                                                                                                                                                                                                                                                                   |
| **V3**, grave. A C# let-go of an inbox its broker never answered succeeds, where the let-go of a name loses the link as that inbox's bound passes.                  | **Accepted.** 30 to 45 of 60 succeeded, now none: a let-go given up is told as it ended, a `TimeoutException` or an `IOException`. The TypeScript side already fails each.                                                                                                                                                                                                                                                                                                                                                                   |
| **V4**, grave. A C# subscription given up as its receiver is credited fails, and the receiver stays attached: its broker can hand it a message that nobody answers. | **Accepted, by another remedy.** 21 of 21 stayed attached. The dissent proposed to detach that receiver. At most once, a message its broker had already sent would then be lost, with nothing to tell it. A subscription is held once its ATTACH named its source (15.34), so one given up after its credit went succeeds and is held, as on the TypeScript side. One given up between that ATTACH and the credit fails, its session ended with nothing sent to it. Of 400 given up around their credit, none is left attached and not held. |
| **V5**, grave. The caller of a C# start over MQTT 5, failed by a stop as it asks its password, holds that stop for good. It is U1's defect.                         | **Accepted.** That start fails off the stop's thread. The TypeScript and Rust sides cannot have it: a promise's callbacks run in turns of their own, and a Rust caller never runs on the adapter's task. A twin holds each of the three.                                                                                                                                                                                                                                                                                                     |
| **V6**, grave. Of two let-gos of one inbox, the refusal of one makes the deletion the other is granted read as a loss, on both sides.                               | **Accepted, on both sides.** The deletions under way are counted where a flag said that one was.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **V7**, grave. A C# stop under a synchronization context whose one thread waits for it never settles.                                                               | **Accepted, revises round 2** (U1). The stop leaves its caller's context once it marked its link, and so does what a publication awaits, a sending session begun for it included. A `TaskScheduler` of one thread is covered too, which the dissent's remedy, clearing the context, leaves out.                                                                                                                                                                                                                                              |
| **V8**. A C# stop settles ahead of a subscription it fails.                                                                                                         | **Accepted.** 15 to 38 of 40, now none: the stop awaits each subscription as it awaits each publication.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **V9**. A C# stop writes the END of its management's session behind its CLOSE where its inbox's deletion is never answered, against AMQP 1.0 §2.4.3.                | **Accepted, revises round 1** (T10, on the C# side). 16 to 31 of 1920 stops, now none: the stop gives that deletion up at its bound and awaits its end before the CLOSE. An application's own let-go of the inbox, its bound passing as the stop's does, can still write there, in 7 of 1920 on Windows. Nothing is lost by it, and an open row of the matrix states it.                                                                                                                                                                     |
| **V10**. Two gates of CI fail at the commit judged: a released line of the CHANGELOG, and the format of a C# test.                                                  | **Accepted.** Both pass.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **V11**. A stop waits for the caller of a let-go for all its bound leaves, 4 s of 4 s, where the order it keeps needs 100 ms.                                       | **Accepted, revises round 2** (U4). It waits 100 ms at most. A caller that blocks for longer can hear the stop first, which nothing forbids.                                                                                                                                                                                                                                                                                                                                                                                                 |

Judged: spec 15.24, 15.26, 15.33 and 15.34; `docs/support.md`, `CHANGELOG.md` and this record;
`AmqpBrokerAdapter.cs`, `MqttBrokerAdapter.cs` and `AmqpBrokerAdapterTests.cs`; `amqp-broker-adapter.ts` and its
tests. The dissent: Opus 5.6 (`claude-opus-5-6`), effort xhigh.
