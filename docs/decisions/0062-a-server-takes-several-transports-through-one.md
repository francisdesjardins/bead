# 0062 — A server takes several transports through one, and a list's refusals are judged rule by rule

- **Status**: accepted
- **Scope**: the protocol, and every implementation's server transports: the joined server
  transport, in section 15.14 of [`spec/spec.md`](../../spec/spec.md); a list's refusals judged rule
  by rule, a join's (15.14) and a gateway's route table's, in section 3.9 of
  [`spec/transcoding.md`](../../spec/transcoding.md). The in-memory transport a gateway calls
  through is [0036](0036-an-in-memory-transport-connects-two-routers-of-one-process.md)'s, a
  connection's handle
  [0025](0025-a-transport-draws-each-connections-handle-and-gives-none-twice.md)'s, a stop
  [0023](0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md)'s,
  the procedures a server's transport takes
  [0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)'s,
  and a gateway of HTTP/JSON transcoding
  [0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)'s.

## Context

A gateway of HTTP/JSON transcoding calls the application's own server in process, over the in-memory
transport ([0036](0036-an-in-memory-transport-connects-two-routers-of-one-process.md)). That server
also takes connections over its other transports.

**A server is built on one transport, and a service is offered on one server, once**: TypeScript's
`IServer.transport` and its router built on it, `offer` throwing "a service is offered on one
server, once"; C#'s `Server(IServerTransport transport, …)` and `RouterServer`, `Offer` throwing
"this service's server side is offered already". A second transport given a server of its own is a
second server: a second router, session manager and service manager, every service offered twice, a
notification reaching the server it was offered on, a credential's session ended by its identifier
(13.10) on one. The interop serves WebSocket and HTTP so, two servers and two offers. What a joining
needs is per connection: `carriesCredential(handle)` and `isSecure(handle)`, `CarriesCredential` and
`IsSecure`, and every event of a server's transport keyed by its handle.

**A handle tells two types apart, never two transports of one type**: every handle opens with its
type, `type=…;`, and ends `ordinal=n`, each transport counting its ranks from 1
([0025](0025-a-transport-draws-each-connections-handle-and-gives-none-twice.md)), so two WebSocket
transports draw `type=WS;ip=…;port=…;ordinal=1` alike for two sockets from one address and port,
0025's own case.

The options weighed:

- **A server of its own for the gateway**: two offers of each service, two session managers, two
  sets of gauges, which the application keeps in step by hand.
- **The gateway mounted on the HTTP transport's listener**: a transport coupled to a gateway,
  against one port for two coming from a proxy in front
  ([0004](0004-one-behaviour-in-every-language.md)), and no router gained, since the transport's
  router is still one server's.
- **One server transport over several**, each handle its own transport's: one router, one admission,
  one session manager, each service offered once, and nothing changed in the router, the server or
  `offer`.

## Decision

**A joined server transport in each core** (spec 15.14): `joinTransports` on the TypeScript side,
`joined-transport-server.ts`, one `IServerTransportLike` over several; `JoinedServerTransport` on
the C# side, one `IServerTransport` over several; `JoinedServerTransport` on the Rust side, one
`ServerTransport` over several. Nothing changes in the router, the server or
`offer`:

- **each handle is its own transport's**: the join keeps the handle each transport drew, and
  refuses, as it is built, two transports of one type, whose handles might be one; a server that
  serves two WebSocket listeners binds them in one transport, as each binds several addresses
  already;
- **each connection's flags are its owner's**: whether it carries a credential, whether it is
  secure and whether it takes a procedure, `takesProcedure`, are asked of the transport that drew its
  handle, a handle it does not hold taking none, and its `send` and `close` go to it; the join names
  procedures when a transport it joins does
  ([0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md));
- **its events are each transport's, forwarded**: a connection, a message, a listen, a close, a
  refusal and an error, each with its handle, in the order its transport told them, each listener
  called within 15.1's guard;
- **its stop stops every one**, and settles once all have; its gauges are their sum, each count and
  each ceiling, so 15.1's "its bounds, its gauges and its stop reach each" holds of the join;
- **its start is none of its own**: an application starts each transport it joined, at its own
  address; the join serves no port, and one port for two transports comes from a proxy in front of
  them, as the TypeScript and C# READMEs have it.

**A list's refusals are judged rule by rule** (spec 15.14; transcoding 3.9). A join is refused for
the first of its rules that any transport breaks, in the order the rules are stated, each judged
over every transport before the next:

1. **none**: a join takes one transport at least, `a join takes one transport at least`;
2. **each is a transport**: an element that is none, or no object, which only a caller past
   TypeScript's types can give, `a join takes transports, not <what it was given>`; the C# side
   keeps its `ArgumentNullException` for a null element, as its nullable surface has it, and Rust's
   types give none;
3. **each names a type, never a join**:
   `a join takes transports that name the type of their handles, never a join`;
4. **one of each type**, the first type given again named:
   `a join takes one transport of each type: two are <type>, whose handles might be one`
   ([0025](0025-a-transport-draws-each-connections-handle-and-gives-none-twice.md));
5. **one clock**: every transport runs on the first's, by each side's identity of a clock, `is_same`
   on the Rust side and the reference on the others, `a join's transports run on one clock`
   ([0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)); a transport that names no
   clock, which only a caller past TypeScript's types can give, is refused there in the words of
   0011's router refusal, `which names none`, said of the join.

Each transport's type is read once, in the order given, then each one's clock once, in the same
order; what a transport's own member throws is no refusal of the join's, and goes on as thrown. A
refusal for a later rule means every earlier rule holds over the whole list. The spec states its
refusals over several reasons in this form: 5.1 refuses an envelope "with the first check that
fails", and 16.10 a declaration for "the first of these reasons that applies". A typed caller meets
the same order, since its compiler refuses the shape rules first. A gateway's route table follows
the same rule for a list held to rules on each item and between items
([0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)):
each route's own rules over every route, then the tie between two routes of one method, of which
the first route given that ties one before it is named, with the first it ties.

## Consequences

**Two transports of one type are never joined**: an application with two WebSocket listeners gives
one transport both addresses. The join refuses the pair as it is built, before any handle could be
given twice. Two transports of one type that take different procedures are two routers, each with
its own server ([0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)).

**No conformance case holds the join**: no case of `spec/transports.json` plays a join. Each side's
twin tests hold it, by the same sentence ([0004](0004-one-behaviour-in-every-language.md)), naming
spec 15.14, which `spec/units.txt` gives `twins`, and `docs/support.md`'s row Joined names them:
`hands on each transport’s events with the handle it drew`,
`asks each connection’s flags of the transport that drew it, and sends and closes through it`,
`refuses to join two transports of one type`,
`refuses a join for the first of its rules any transport breaks, in the order the rules are stated`,
`stops every transport it joined, and sums their gauges` and
`serves one service offered once to a client of each transport`.

**Rust's core carries the joined transport**, a gateway's, with its broker's core, since 15.14's
twins join two transports of two types, the in-memory one and a broker's
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)).

## The Tenth Man

The join met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at
xhigh effort, in the round of HTTP/JSON transcoding, whose draft held the in-memory transport and
the join. The round met nine objections, each claim checked against the code, the texts it cites and
the probes before it was answered: eight accepted, one in part, none refused. Its objection on the
in-memory connection, whose answer made the join, is this record's; the others are
[0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)'s.
A round of its own, on a list's refusals, holds the join and a gateway's route table to one order.
The objections, with the answers that hold:

### On the in-memory connection

| Objection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The in-process gateway reaches no "same router": a server is built on one transport, its router on it, and a service is offered on one server, once (`IServer.transport`, `Server(IServerTransport …)`, "a service is offered on one server, once", "this service's server side is offered already"), so the in-memory transport is a second server's, with its own router, sessions, gauges and service manager, every service offered twice, a notification reaching one, a session ended by its identifier on one. The draft treats the joining as done and names no piece that does it, though its flags are per connection already. | Accepted, by its first way. Each core gains a joined server transport, `joinTransports` and `JoinedServerTransport`: each handle its own transport's, each connection's flags, sending and closing asked of the transport that drew it, the events forwarded within 15.1's guard, stop and gauges over all, two transports of one type refused as the join is built, since 0025's handle tells two types apart and may not tell two of one type; nothing changes in the router, the server or `offer`. Spec 15.14 states it, and this record keeps it, with its twins and its row of the matrix; the in-memory transport is [0036](0036-an-in-memory-transport-connects-two-routers-of-one-process.md)'s. A server of its own for the gateway was weighed and refused: two offers, two session managers, the application keeping them in step. A mount on the HTTP transport buys the router nothing once the join exists, and couples a transport to a gateway against the README's rule: a gateway answers on its own listener or as a handler an application mounts. |

### On a list's refusals

The proposal judged a join transport by transport. One dissent at xhigh met it with nine
objections: eight accepted, one in part, none refused.

| Objection                                                                                                                                                                                                                                | Answer                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The proposed twin does not pin the rule it states. Two orders other than the proposal's pass all three cases, and the case of a join before a duplicate tells no order apart. A second divergence, `[A c1, B c2, J]`, was left out.      | **Accepted.** The twin's cases tell every order apart: a duplicate before a join, a join after a clock change, a type and its clock both differing, the first type repeated named, and the empty join.                         |
| Per transport is the weaker rule. The refusals name no position. Rule by rule is monotone, every refusal order the spec states over several reasons is rule-ranked (5.1, 16.10), and a typed caller already meets the shape rules first. | **Accepted.** Every side judges rule by rule. TypeScript moves its untyped guards and keeps its order for the types. C# and Rust judge the clock after every type rule.                                                        |
| 15.14 names one rule, not four. The order lives in code alone, which is how the sides diverged, and a fourth side reads only the spec.                                                                                                   | **Accepted.** 15.14 states the rules and their order in 16.10's form. The words stay each side's own, held by the twin.                                                                                                        |
| The gateway's route table has the same divergence the other way: TypeScript and C# judge each route's rules before ties, Rust judges route by route.                                                                                     | **Accepted.** One rule for a list held to rules on each item and between items: each item's rules first, then the rules between items. Rust's gateway moves, transcoding 3.9 says so, and a twin holds it on three sides.      |
| An untyped TypeScript caller's `undefined`, `null` or sparse element is refused as "one transport at least", or by a bare TypeError.                                                                                                     | **Accepted.** TypeScript refuses it in its own words, as its other untyped guards do. C# keeps `ArgumentNullException`. These are `native` rows.                                                                               |
| The "same words on every side" are held by code alone: C# and Rust assert the duplicate's words only.                                                                                                                                    | **Accepted.** Every refusal's words are asserted on every side.                                                                                                                                                                |
| A clock that is none passes the join in TypeScript and C# when both transports name none.                                                                                                                                                | **Accepted in part.** Every side's interface requires the clock, so only an untyped TypeScript caller can give none. TypeScript refuses it there, in 0011's words. C# and Rust get `native` rows, since their types forbid it. |
| A transport's members are read at different points on each side, so a getter that throws surfaces differently.                                                                                                                           | **Accepted.** Each transport's type is read once, then its clock once, in order, on every side. What a member throws propagates as thrown, and is not the join's refusal.                                                      |
| The new title must be cited byte for byte where the twins are listed (`docs/support.md`, this record), and the CHANGELOG must name what each side changes.                                                                               | **Accepted.** Both cite it, and the CHANGELOG names each side's change.                                                                                                                                                        |

The alternatives refused:

- **Per transport, as proposed.** Its refusal says nothing a reader can locate, it is not monotone,
  and it differs from every order the spec states.
- **A twin alone, no spec text.** A side that reads only the spec would diverge again.
