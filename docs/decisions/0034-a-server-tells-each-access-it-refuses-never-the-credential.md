# 0034 — A server tells each access it refuses, never the credential

- **Status**: accepted
- **Scope**: the protocol, and every implementation's server routers, relays and server transports:
  in [`spec/spec.md`](../../spec/spec.md), 13.12, which 9.2's step 6 and 14.3's step 1 cite, and
  15.1's address and port handed beside each envelope, the address read by an admission and a
  resolver; `spec/vectors.json`'s `credentialRefusals`. How an IP address is read past a proxy is
  [0030](0030-a-server-believes-x-forwarded-for-from-the-proxies-it-names-and-counts.md)'s.
  What a request presents and how its credential resolves are
  [0010](0010-a-request-presents-a-credential-of-a-scheme.md)'s; a refusal a server's transport
  judges of its own, and what it tells of one,
  [0026](0026-a-server-tells-each-refusal-it-judges-and-a-client-names-the-one-it-reads.md)'s; the
  guard a listener is called within,
  [0023](0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md)'s.

## Context

**A refusal judged on a request's header is the router's alone to tell.** A credential's verdict
knows why it does not hold — the step of 13.8 that refused a `JWT`, a verifier that made no session
of an `ELSEWHERE` — and the wire carries the code alone, `SESSION_REQUIRED`, `ACCESS_DENIED` or
`CREDENTIAL_UNSUPPORTED`. The admissions Bead ships refuse on the application's behalf, with no
place for it to log them: `requireSession`, `requireCredential`, every server relay's admission by
default, `shareLegBSession`, and a relay with no `beforeRoute`, which admits nobody. Without an
event, an operator reads a count, `bead_server_handled_total{rpc_status_code="SESSION_REQUIRED"}`, and a trace
that names the scheme alone, so a scanner's tokens, a stolen token replayed and an admission that
refuses a whole tenant pass unseen. A client tells its own side, its default withdrawn, by its
scheme alone (spec 13.4).

**The standards.** OWASP's ASVS 5.0,
[V16](https://github.com/OWASP/ASVS/blob/v5.0.0/5.0/en/0x25-V16-Security-Logging-and-Error-Handling.md):
§16.3.1 has every authentication operation logged, successful and unsuccessful; §16.3.2, failed
authorization attempts; §16.2.1, each entry with when, where, who and what; and credentials never
logged. OWASP's Logging Cheat Sheet keeps session identifiers, access tokens and passwords out of a
log; CWE-117 neutralizes what a log is given, CWE-532 keeps sensitive information out of it.

**Where a refusal came from, over HTTP.** `clients` names a connection's connect, its address and
its port, while each `POST` of that connection may come by another socket or another proxy's walk, a
stolen token among them; a transport's own refusal names its exchange's
([0026](0026-a-server-tells-each-refusal-it-judges-and-a-client-names-the-one-it-reads.md)).

**The options weighed.** Widening 0026's tell: its refusals are the transport's, judged before any
envelope, where these are the router's, judged on a request's header, and the two are told by
different parts, with different fields. Leaving an admission's refusal untold as the application's
own verdict misses the admissions Bead ships, which an application has nowhere to log. Telling a
refused token's `iss` and `sub`: they are the requester's text, and personal data.

## Decision

An authentication's credential refusal gives `verifier`, `audience`, `end`, `identifier` or `session`. It names no credential scheme. The address and port are those the transport handed over as the request arrived.

**A server's router tells each access it refuses**, `accessRefused` on the TypeScript side
(`RouterServerEventMap`), `AccessRefused` on the C# side (`RouterServer`), `on_access_refused` on
the Rust side (`RouterServer`), its record `IAccessRefusal`, `AccessRefusal` on the C# and Rust
sides, named alike (spec 13.12):

| Member                                      | What it holds                                                                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `stage`                                     | `credential` (9.2's step 6.1 or 6.2, 14.3's step 1.1 or 1.2) or `admission` (9.2's step 6.3, 14.3's step 1.3)                               |
| `code`                                      | the failure answered: `CREDENTIAL_UNSUPPORTED`, `SESSION_REQUIRED`, `ACCESS_DENIED`, or another of the admission's block                    |
| `reason`                                    | at the credential's stage, one word of a closed list; at the admission's, the Bead admission that refused; absent for an application's own  |
| `hook`                                      | where a hook refused, the name its procedure's contract gives it, for one alone as for one of several; none for an admission given by hand  |
| `credentialScheme`                          | the scheme its header named, a number to come among them                                                                                    |
| `serviceId`, `procedureId`, `destinationId` | what was called, numbers of its header; the destination's for a relayed call                                                                |
| `connectionHandle`                          | the connection the request came on                                                                                                          |
| `address`, `port`                           | the refused request's own, the client's address below in one text: an IP address or a participant's id; none where its transport knows none |

**Why is one word of a closed list, which every side reads from `spec/vectors.json`.** For a `JWT`,
the step of 13.8 that refused it — `token`, `crit`, `typ`, `kid`, `alg`, `key`, `signature`, `iss`,
`exp`, `nbf`, `aud`, `sid`, `sub` — as `jwtVerdicts` give them; for an `OPAQUE`, `session`; for an
`ELSEWHERE`, `nothing-carried`, `verifier`, its verifier having made no session of it, or `end`, its
end come as it settled; for a scheme the side takes none of, `scheme`. At the admission's stage, the
admission the spec names that refused, `requireSession`, `requireCredential` or `shareLegBSession`,
or `no-before-route` for a relay that has none, and none for the application's own. A hook's
name goes in `hook`, apart: `reason` is a closed list of Bead's words, and a contract may name a hook
`requireSession`. Each
credential's resolution hands its verdict's reason on to the router. `credentialRefusals` gives
every refusing situation but a `JWT`'s with its reason, shaped as `jwtVerdicts` are: the scheme, the
situation every side's tests set up, the code and the word.

**Never the credential**, any part of it, nor a claim of a token, nor an admission's detail, which
is the application's text (CWE-117, CWE-532). **Never a success**: every call that resolves reaches
its admission and its resolver with its session, which is where an application's own record of it
belongs.

**Told in the turn the refusal is answered**, under 15.1's guard
([0023](0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md)),
its record built only while a listener listens
([0026](0026-a-server-tells-each-refusal-it-judges-and-a-client-names-the-one-it-reads.md),
[0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)): a listener that throws is reported
with its connection, and the refusal answered as it would be. Not for a verifier or an admission
that fails, `PROCEDURE_FAILED`, which is reported (spec 9.0), nor for a call past those let wait for
an issuer, `CAPACITY_EXCEEDED` (spec 13.9): nothing was refused there. A client's router tells none.

**The transport hands the client's address, in one form.** Each envelope a server's transport hands
on carries, beside what it carried of a credential, the address and port of what brought it (spec
15.1), on the TypeScript side's `ITransportMessage` and the C# and Rust sides' `TransportMessage`
alike. The address is a `ClientAddress`, of one of two kinds:

| Kind     | What it holds                                                                                        | Which transport gives it                                                   |
| -------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `ip`     | `address`, as 15.12 reads it                                                                         | HTTP, its exchange's; WebSocket, its connection's; a gateway, its client's |
| `broker` | `participantId`, proven as its connection opened, and `transportType`, its adapter's, `MQTT` for one | a broker's                                                                 |

In memory it is the one its client gave, of either kind. A Web Worker's transport gives none, and so
does one of an application's own that knows its client by neither.

The two are told apart because they are not compared alike. An IP address is matched against
networks, and every client behind it shares it. A participant's id is a name, equal or not, and
one may read as an IP address. In one string, an admission that allows `10.0.0.1` would let that
participant in.

**An admission and a resolver read it, and read none where there is none.** The router hands the
address as it came to the request's admission, a relay's `beforeRoute` among them, and to its
resolver, as `clientAddress`. Where the transport knows none, there is none: no `local`, which an
application would have to know to refuse, and no error, since a call over a Web Worker or in memory
is a sound one. An admission that lets in the addresses it lists refuses an absent one by itself. A
call over a Unix socket is a sound one too, and it is handed on with none. A socket that its client
reset is another matter. Node no longer reports its address, and an admission that refuses a listed
address would let its request through, so the request is lost: with its connection over HTTP, cut at
a gateway. Node tells the two apart by the socket's state: a Unix socket is open and tells neither
end, where a reset one tells its own end alone, is closed, or was destroyed.

**The admission comes after the credential** (spec 9.2, step 6). So an admission by address
screens no flood of credentials that do not hold: each is verified, then refused, before it is
asked. What bounds one is what a connection and an address may hold
([0033](0033-a-side-bounds-what-a-peer-holds-of-it.md)).

**An address can be personal data.** A log of a message, of an admission's request or of a
resolver's writes it, where it writes no credential.

## Consequences

**An application chooses what it writes, and at what rate**: a scanner's every token is an event, as
0026 accepted of every refused request, and a listener that writes each to a log bounds its own
rate. **Every envelope a server's transport hands on is wider by an address and a port**, which a
Web Worker leaves empty. A connection's address is made once, as it opens. **A transport an
application writes gives a `clientAddress`** where it knows its client by an IP address or as a
broker's participant, and leaves it out otherwise. **A `JWT` refused names the step that refused it**, which tells an operator
a key rotated from a clock skewed, and tells a scanner nothing it is answered.

**The gate.** `spec/vectors.json`'s `credentialRefusals`, which every side's twins play as they play
`jwtVerdicts`, and `jwtVerdicts` themselves for a `JWT`'s reasons; no step of
`spec/conversations.json` tells it, the event being no part of the wire. Twins by the same sentence
([0004](0004-one-behaviour-in-every-language.md)): each server router's `tells each access it
refuses, its stage, its code, its reason and what was called, with the connection and the request's
address and port, never the credential`, `tells a JWT refused by the step of section 13.8 that
refused it, for every verdict of spec/vectors.json that refuses`, `tells each credential refused by
the reason spec/vectors.json's credentialRefusals gives it`, `tells the admission a relay or a
procedure refused with, by its name, no-before-route for a relay with none, never its detail`,
`tells nothing of a verifier or an admission that fails, or of a call past those let wait for an
issuer` and `refuses as it would though an accessRefused listener throws, the throw reported with
its connection`; and each HTTP server's `tells over HTTP the address and port of the exchange
refused, not its connect's`. `docs/support.md` names them. The address read is held on each side by
`gives the HTTP client address to its admission and resolver`, `gives the WebSocket client address to
its admission and resolver, its request whole or split`, `gives the broker client address to its
admission and resolver, its request whole or split`, `hands each exchange's client address and socket
port to its transport after its proxy policy`, `hands beforeRoute the address of leg A's client` and
`tells a client's address in one text: its IP, or its participant's id`; on the TypeScript side alone
by `hands on no request whose socket was reset, which no longer reports its address: lost with its
connection` and `serves nothing to a client whose socket was reset, which no longer reports its
address`; on the TypeScript and C# sides by `hands on with no address a call that comes over a Unix
socket, its connection kept`; and on the C# side by
`Refuses_an_upgrade_over_a_Unix_socket_400_marked_malformed_which_tells_no_address`.

## The Tenth Man

The decision met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at
xhigh effort, in one round with [0033](0033-a-side-bounds-what-a-peer-holds-of-it.md)'s, whose rows
on the bounds that record keeps. It met three objections on an access refused, each claim checked
against the code and ASVS 5.0's text: three accepted, none refused. The user decided that the event
is a record of its own rather than a widening of
[0026](0026-a-server-tells-each-refusal-it-judges-and-a-client-names-the-one-it-reads.md). Each
objection, with the answer that holds:

### On an access refused, told

| Objection                                                                                                                                                                                                                                                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Leaving an admission's refusal untold as "the application's own verdict" misses the admissions Bead ships — `requireSession`, `requireCredential`, `shareLegBSession`, a relay with no `beforeRoute` — which an application has nowhere to log; ASVS 5.0 §16.3.2 asks for failed authorization attempts, and §16.3.1 for every authentication operation, successes among them. | Accepted. The event is `accessRefused` / `AccessRefused`, its `stage` `credential` or `admission`, its `code`, and for a Bead admission its name as `reason`, never its detail nor a claim; it carries what was called, the "what" of §16.2.1. 13.12 cites §16.3.1 and §16.3.2 and says a success is the application's to log, since every call that resolves reaches its admission and its resolver with its session. |
| Over HTTP the address and port the event reads from `clients` are the connect's, while each `POST` may come by another socket or another proxy's walk, a stolen token among them: the "where" is not the refused request's, and differs from 0026's.                                                                                                                           | Accepted. A server's transport hands each envelope on with the address and port of what brought it — over HTTP its exchange's, read as 15.12 reads it; over a WebSocket its connection's — beside what it carried of a credential (`ITransportMessage`, `TransportMessage`), and the event names those; 15.1 says so; a twin holds an exchange's address apart from its connect's.                                     |
| The reasons outside a `JWT`'s steps — `session`, `nothing-carried`, `verifier`, `end`, `scheme` — live in no file both sides read, so twins pass when the spellings differ. Name each refusing input and its reason in `spec/vectors.json`.                                                                                                                                    | Accepted. `spec/vectors.json` holds `credentialRefusals`, shaped as `jwtVerdicts`, each situation and its reason, which both sides' twins play; the `JWT` reasons stay `jwtVerdicts`'.                                                                                                                                                                                                                                 |

### On the client's address, read by an admission and a resolver

Ten objections, nine accepted and one accepted in part:

| Objection                                                                                                                                                                                                                                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| On Linux, Node reports no `remoteAddress` for a socket its client reset. The request already read from it runs with no address, on the HTTP transport and on the gateway, and an admission that refuses a listed address lets it through.                                  | Accepted. The HTTP transport hands on no request whose address it cannot read, which is lost with its connection. The gateway cuts one whose socket reports its own end alone, and serves a Unix socket, which reports neither. Two tests hold it. The C# and Rust sides read the address as they accept.                                                                      |
| The message carries two fields for one fact, `address` in a string and the union, and a transport that fills the first alone passes silently: its admissions read nothing, while an access refused tells an address.                                                       | Accepted. The union alone is left, on the message and on the in-memory connect. The string an access refused tells derives from it. A transport that wrote `address` no longer compiles.                                                                                                                                                                                       |
| The Rust shape cannot grow: `Ip` holds a bare `IpAddr`, and the broker's record can be built and taken apart field by field, so one more fact breaks an application. One is known, the port, which RFC 6302 §2 has a server log beside an address that many clients share. | Accepted in part. Each form is a `#[non_exhaustive]` record with a `new`, so a field comes later without a break. The port is refused: spec 15.12 says "Its port is the socket's, the nearest proxy's connection's behind one", so beside an address read past a proxy it would join two machines. An access refused tells the port, and a later version can add it to a form. |
| No test holds the address over a broker or a WebSocket, whole or split over a transfer, nor through a relay: with a wrong value in its place, every suite passes on the three sides.                                                                                       | Accepted. Each side has a test for the broker, one for the WebSocket and one for the address `beforeRoute` reads.                                                                                                                                                                                                                                                              |
| The property's doc does not say what an absent address means, nor what a participant's id is worth on a broker that does not keep each inbox to its participant.                                                                                                           | Accepted. The type's doc says both on each side, and names 15.12, 15.31 and 15.38.                                                                                                                                                                                                                                                                                             |
| Spec 9.2 has an admission read the header alone, 15.1 gives the address to a refusal alone, no record says why a union or why an absence, and three tests' titles say that an admission is handed no address.                                                              | Accepted. 9.2, 14.3, 15.1, 15.13 and 15.15 say it, the titles are corrected, and this record gives the reasons.                                                                                                                                                                                                                                                                |
| The texts a message and an admission's request write for a log leave the address out on one side and write it on another, and a lint is silenced for it.                                                                                                                   | Accepted. Every side writes it, and the silenced lint is gone.                                                                                                                                                                                                                                                                                                                 |
| The spec says client's address, participant's id and an adapter's type, where the change says caller, participant and binding. A caller is the local code that calls (10.4), and `CallAddress` is a call's.                                                                | Accepted. `ClientAddress`, `participantId` and `transportType` on every side, and public fields on the Rust side in place of accessors.                                                                                                                                                                                                                                        |
| The address is rebuilt for each envelope, copied by the router, and read back from its own text on the Rust side, where a text that does not read would lose it without a word.                                                                                            | Accepted. It is made once per connection, or per exchange over HTTP, handed on as it is, and the Rust side keeps the `IpAddr` it computed.                                                                                                                                                                                                                                     |
| An admission by address does not screen a flood of credentials, since they are verified first; the hooks that verify them read no address.                                                                                                                                 | Accepted. The CHANGELOG and this record say so. The address on those hooks' request is work of its own.                                                                                                                                                                                                                                                                        |

Judged: the 70 files of the change, which are the three sides' routers, transports, in-memory
transport and gateways with their tests, `docs/support.md`, `CHANGELOG.md` and `tools/names.tsv`. The
dissent was argued by Opus 5.6 at xhigh effort.

### On the client's address, a second round

This round answers the revision of the first. Five objections, four accepted and one in part:

| Objection                                                                                                                                                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Over HTTP/2 under TLS the gateway still runs a reset client's call with no address. Behind an application that hands requests on late, once it verified a signature say, the socket tells neither end and is not destroyed yet, and the guard takes it for a Unix socket.      | **Accepted; revises round 1**, whose guard read one sign. `isReset` reads three: a socket that tells its own end alone, one whose `readyState` is `closed`, and a stream destroyed. The gateway and the HTTP transport both ask it.                                                                                                   |
| The TypeScript HTTP transport loses every request with no address, one over a Unix socket among them. Its live client loses its connection and its other calls with it, where the C# side hands the call on with none.                                                         | **Accepted; revises round 1.** Spec 15.1 says "A transport that does not know its client's address MUST hand none", so the C# side is right. The TypeScript side loses a reset socket's request alone, and hands on with no address one that comes over a Unix socket.                                                                |
| In TypeScript a transport that still writes `address` compiles, from a variable or a spread, and every reader gets no address.                                                                                                                                                 | **Accepted; revises round 1**, whose "no longer compiles" held of a literal alone. The message and the in-memory connect declare `address` as `never`, which refuses the other shapes too. What goes through an `any` still passes.                                                                                                   |
| An `ip` takes a name or an IPv4-mapped address, which an admission then compares and misses. On the Rust side an address and its text disagree, and the TypeScript connect takes a value of neither form.                                                                      | **Accepted.** `IpClientAddress::new` holds the one form of 15.12, the TypeScript connect refuses a value with no text, and the TypeScript and C# types say which form to give. That connect also runs in a page, where the address reader, built on `node:net`, does not: judging the form there is an open row of `docs/support.md`. |
| Two differences between the sides have no row of `docs/support.md`: a reset client's request, and one over a Unix socket. The C# WebSocket server opens an upgrade over one, its connection named with an empty address, and the TypeScript one answers 101 before it cuts it. | **Accepted in part.** Both have their row, and the C# server refuses that upgrade 400 `malformed`, as an HTTP server refuses the connect. The TypeScript part does not happen: its WebSocket server binds an address and a port on an HTTP server of its own, so no upgrade comes to it over a Unix socket.                           |

Judged: the revision's four commits, its design and its rationale; the guards of a reset socket on
the HTTP transport and the gateway, the message and the in-memory connect of each side, the Rust
types, and each server's code for a client over a Unix socket. The dissent was argued by Opus 5.6 at
xhigh effort.
