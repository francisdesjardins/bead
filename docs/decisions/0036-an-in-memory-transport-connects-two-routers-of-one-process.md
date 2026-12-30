# 0036 — An in-memory transport connects two routers of one process

- **Status**: accepted
- **Scope**: the protocol, and every implementation's transports: the in-memory transport, its
  client and its server, in section 15.13 of [`spec/spec.md`](../../spec/spec.md); what 13.4, 14.3's
  step 5 and 15.1 count of it; its connect's timeout, the way `memory` of
  `transportClient.connectTimeout` in [`spec/durations.json`](../../spec/durations.json); and the
  Web Worker transport's close. A connection's handle is
  [0025](0025-a-transport-draws-each-connections-handle-and-gives-none-twice.md)'s, a listener's
  guard and a stop
  [0023](0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md)'s,
  and the credential a transport carries beside an envelope
  [0010](0010-a-request-presents-a-credential-of-a-scheme.md)'s. The joined server transport that
  takes it beside a server's other transports, and a list's refusals, are
  [0062](0062-a-server-takes-several-transports-through-one.md)'s. What a gateway of HTTP/JSON
  transcoding answers through the in-memory transport is
  [0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)'s.

## Context

**Three parts call a router of the same process, and a test is a fourth.** HTTP/JSON transcoding's
gateway calls each procedure as one more client of the application's own server, its admission,
sessions, service manager, metrics and trace the server's, one Bead connection per HTTP exchange,
each with its caller's credential and address. Rust's core plays its conformance over it without
a socket feature
([0049](0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md)).
A side's tests link a server and a client in memory, a service's and a conversation's.

**A Web Worker's port carries an envelope and nothing beside it**, on the TypeScript side: a
`MessagePort` carries no credential and no address (`worker-transport-server.ts`, a credential "is
not carried", the address `local`). The C# and Rust sides have no Web Worker transport.

The options weighed:

- **A `MessagePort` pair**, the Web Worker's transport within one thread: no credential and no
  address beside an envelope, so a gateway's caller would present nothing and be told by no address,
  and no C# twin.
- **A pool of ports**: the same two lacks.
- **Test doubles**, each side's own, a link between a service's server and client or a scripted
  transport under a conversation: no behaviour the spec states, none the other side shares, and
  nothing a gateway or Rust's core can run on.

## Decision

**One in-memory transport in each core** (spec 15.13), beside the core's other transports: on the
TypeScript side `memory-transport-client.ts` and `memory-transport-server.ts` over the transports'
own bases, on the C# side `MemoryTransportClient` and `MemoryTransportServer`, each end telling what
comes to it on a serial scheduler, one turn at a time, on the Rust side `MemoryTransportClient` and
`MemoryTransportServer`, each end on its router's owner. It is the same transport in every core, and
a cleaner split than a Worker's port made to carry what it does not; the Web Worker transport keeps
its messages, an envelope alone across a thread.

- **A connect draws a connection** on the server's side, its handle
  `type=MEMORY;ip=<address>;ordinal=n`, drawn as 0025 has every handle drawn, the client's
  address given as it connected, in one text, or `local`: visible ASCII but `;`, which ends a handle's part, as
  each side refuses any other before anything moves.
- **Each envelope is copied as it is sent**, and handed on whole, once, in the order sent, **in a
  later turn than its send, never within it**, so no router is entered again from its own call, as a
  socket's delivery never is; the copy keeps a sender's buffer its own, as a socket's does.
- **A credential is carried beside a request**, any field value, as `POST /bead` carries one (15.5),
  and handed to the router with the envelope it came with, so a request presenting `ELSEWHERE`
  stands for it; **none toward a client**, as no server's transport carries one: a server's command
  presenting `ELSEWHERE` over it fails before it goes, `DESTINATION_UNREACHABLE` (13.4).
- **The client's address and the port its client gave as it connected** are handed with each envelope
  (15.1), so an admission and a resolver read the address and a refusal told names both (13.12): a
  gateway gives its HTTP client's. Given none, it hands none, and its handle alone says `local`
  ([0034](0034-a-server-tells-each-access-it-refuses-never-the-credential.md)).
- **Secure at both ends**: it never leaves the process (13.4, 14.3's step 5), so a bearer credential
  crosses it.
- **Transfers taken**, under its routers' limits, and no bound, heartbeat or timeout of its own, as
  a Web Worker has none; its connect's timeout is every transport client's,
  `transportClient.connectTimeout`, by the way `memory`.
- **Either end closes a connection**, the other told in a later turn, the closer's close clean. A
  server's transport that stops closes each connection it holds and takes no connect; a connect then
  fails before anything goes.

**The Web Worker transport closes as the in-memory one does**, on the TypeScript side, the one side
with a Web Worker client: a client's close is clean at its server as its `disconnect` says,
`bead-close`, or `bead-lost` for one that is not clean, and a server's close is unclean at its
client, as every client tells a close it did not ask for; a worker's `error`, an exception its
script did not catch, which ends no worker, ends the connection of the client's own, told once on
its `error` with the error's message and where it was thrown, before its close, unclean at both ends
(spec 15.1); and one before the connection opens, a script that fails to load, fails the connect
with a `ConnectError` at once.

## Consequences

**A connection costs a router client and a handle wherever a caller draws one**: a gateway that
draws one per HTTP exchange opens and closes a connection in the trace and the connections' gauge
for each, which is what HTTP is. Each side's bench measures a connection drawn, called once and
closed over the in-memory transport against calls on one connection kept, so that cost is a number
and a regression shows ([the benches](../maintaining.md#the-benches)).

**No conformance case holds the in-memory transport**: `spec/transports.json` plays HTTP and
WebSocket over real sockets and a broker's transport over its brokers, the in-memory broker among
them, and no case of it plays the in-memory transport. Each side's twin tests hold it, by the same
sentence ([0004](0004-one-behaviour-in-every-language.md)), naming spec 15.13, which
`spec/units.txt` gives `twins`, and `docs/support.md`'s row In memory names them:
`hands each envelope on whole, once and in order, in a later turn than its send`,
`carries the credential a request presents beside it, and none toward its client`,
`hands its router the address and the port its client gave as it connected`,
`draws a handle of type MEMORY for each connect, and gives none twice`,
`tells the other end of a close in a later turn, the closer's clean`,
`closes each connection as it stops, and takes no connect after` and
`carries a transfer under its routers' credit`. Beside them, each side's
conversation player plays, through a real pair of it, the conversations whose connections it can
stand for, so the transport carries what they need — a credential beside `ELSEWHERE`, the address a
tell names, a transfer — and the C# side's service tests link a server and a client through it,
`ServiceLink.cs` built on it. Its connect's timeout is a way of `spec/durations.json`, played by
each side's harness.

**Rust's core carries the in-memory transport**, and plays its conformance over it without a
socket feature: the conversations through a scripted transport and through a pair of it, its twins
of 15.13 beside the other sides'
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)).

**A broker in memory is a broker**, which repeats, reorders and delays on purpose
([0021](0021-a-broker-is-a-transport-and-bead-is-never-a-network.md)): it shares this transport's
delivery, a message copied and handed on in a later turn than its publish, never its guarantees,
copying, holding back, dropping and handing again to another member of a group as a test asks, and
past a subscriber's queue bound dropping as a broker whose queue is full does (spec 15.24;
[0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md)).

## The Tenth Man

The in-memory broker met the round of the broker's core, which
[0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md) keeps.

The in-memory transport met the Tenth Man
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at xhigh effort, in the round of
HTTP/JSON transcoding, whose draft held the in-memory transport and the join. The round met nine
objections, each claim checked against the code, the texts it cites and the probes before it was
answered: eight accepted, one in part, none refused. They are
[0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)'s,
but the one on the in-memory connection: its answer made the join, and
[0062](0062-a-server-takes-several-transports-through-one.md) keeps it. A round of its own, on the
Web Worker client's error, holds the other in-process transport to the same close:

### On the Web Worker client's error

| Objection                                                                                                                                                                                                                                                                             | Answer                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The Web Worker client turns its worker's `error`, an exception the worker's script did not catch, which by HTML's "report an exception" ends no worker, into an unclean close, and tells no `error`, though spec 15.1 has a transport report what it ends a connection for of its own | Accepted: the client ends the connection of its own, so it tells one `error` as the connection ends, before its close, unclean, naming the error's message and its `filename:lineno:colno` where given; `IWorkerLike`'s listener takes the event, and spec 15.1 names the case |
| Its server hears that close clean, since the client posts `bead-close` whatever ended it, where spec 15.13 has the in-memory transport's server hear a client's close as clean as the client says                                                                                     | Accepted: a close the client sends after its worker's error posts `bead-lost`, beside `bead-close`, which its server tells unclean, as it does a `disconnect` that is not clean; a plain `disconnect` stays clean, so the two in-process transports agree                      |
| A worker whose script fails to load fires its `error` before the connection opens, HTML's "run a worker", and the connect waits out its timeout                                                                                                                                       | Accepted: a worker that errs before the connection opens fails the connect with a `ConnectError` at once, its words the error's                                                                                                                                                |
| A behaviour of the TypeScript side alone, with no twin, breaks the rule that both sides play one behaviour                                                                                                                                                                            | Refused: the C# side has no Web Worker client, as `docs/support.md` states; there is nothing to twin                                                                                                                                                                           |
