# 0004 — Every language plays one behaviour, held by the conformance files and the interop

- **Status**: accepted
- **Scope**: every implementation, and the specification; the public surface every side shows is
  [0047](0047-every-side-shows-one-public-surface.md)'s

## Context

Bead is a protocol before it is a package. It has a TypeScript implementation and a C# one, and a
Rust one, its core, its transports over WebSocket and HTTP, its MQTT 5 binding and its HTTP/JSON
gateway, each part it lacks a row of [the support matrix](../support.md) ahead
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md),
[0049](0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md),
[0050](0050-the-rust-sides-broker-bindings-are-features-of-its-core-and-mqtt-5-a-client-of-its-own-over-its-sockets.md),
[0052](0052-the-rust-sides-gateway-is-a-feature-of-its-core-its-json-mapping-a-feature-of-its-proto-codec-and-a-head-never-holds-a-stream.md));
a builder generates servers and clients in all three from the same definitions
([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md),
[0051](0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md)), and
a constrained C side besides is where Bead goes. Implementations of the same bytes drift unless
something holds them to those bytes, and only a test every one runs does.

Three ways were weighed. One core shared by every language, compiled once and bound in each, holds
the behaviour by construction, but costs each platform its idioms and its debugging, and makes every
language wait on one toolchain. One implementation taken as the reference, the others reading its
code, makes its bugs the spec. Copies of the conformance files kept by each implementation drift as
copies do.

## Decision

**The conformance files are the contract.** [`spec/spec.md`](../../spec/spec.md) states what every
implementation does, in the RFC 2119 sense. A unit no entry cites, which `spec/units.txt` lists,
binds every implementation all the same: the entries say what a side does, and the text states what
it must. The spec and its companions state each rule once, a member in its platform's form or case,
and name no language; `spec/check.py` holds it
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md#on-the-rust-sides-form-in-the-spec-its-companions-and-the-records)).
Beside the spec, `spec/vectors.json` holds the bytes of envelopes and what they say, and what a
reader refuses with which code, a broker's parcels and the messages refused as parcels, and an
MQTT 5 PUBLISH and an AMQP 1.0 message counted to their every byte; `spec/conversations.json`
holds what a server of the interop service — its API, `spec/interop-blueprint.json`, and its
behaviour, relay and credentials, `spec/interop-service.json` — does with what its clients send,
over one connection or several: the envelopes it answers, what it reports, and the silence it
keeps; `spec/transports.json` holds what a transport's server does at its edge, over HTTP, over a
WebSocket and over a broker, in memory, over MQTT 5 and over AMQP 1.0: the exchanges, the messages
and the parcels it takes, and what it gives back; and, over a broker, what a client's transport
does with the parcels its acceptors send
([0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md),
[0041](0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md),
[0043](0043-over-amqp-1-0-a-participant-is-one-connection-whose-exclusive-inbox-ends-with-it-and-a-parcel-one-message-of-one-profile-each-counted-to-its-byte.md));
`spec/clocks.json` holds what every side's test clock does when a case advances it;
`spec/durations.json` holds what every place that takes a duration an
application gives a side makes of every input; `spec/identities.json` holds what a router takes, or
refuses, as a procedure is declared to it
([0017](0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md)); `spec/codecs.json`
holds the bytes every side's codecs write of what they read and of what they are given, in `raw`,
`text`, `json` and `proto` ([0016](0016-a-json-payload-has-one-form-whichever-side-writes-it.md),
[0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md));
`spec/validations.json` holds what each side's validators give of a payload of
`spec/validations.proto`'s messages, and what a `PAYLOAD_INVALID`'s detail writes and reads, which a
differential against protovalidate-es holds besides
([0035](0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md)).
Beside the wire, its companion [`spec/debugging.md`](../../spec/debugging.md) has two files of its
own ([0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)): `spec/debug-filters.json`
holds what a debug filter reads as and keeps, and `spec/metrics.json` what a registry writes and
what each exit of a call counts. The transcoding's companion,
[`spec/transcoding.md`](../../spec/transcoding.md), has its own, `spec/transcoding.json`, of
`spec/transcoding.proto`'s service: what a gateway answers over HTTP of a service's procedures, its
templates and bindings, its mapping of protobuf's JSON read and written, its problems, its streams
and its exchanges
([0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)).

**The interop runs both ways, and is required.** Each implementation's interop server offers the
interop service over WebSocket, over HTTP and over MQTT 5, and the TypeScript and C# sides' over
AMQP 1.0 too, each binding against a real broker, and each implementation's client calls every
other's server over each they share: the C# client against the TypeScript server, and the
TypeScript client against the C# server; over WebSocket, over HTTP and over MQTT 5, the Rust client
against every side's server, and the TypeScript and C# clients against the Rust server
([0049](0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md),
[0050](0050-the-rust-sides-broker-bindings-are-features-of-its-core-and-mqtt-5-a-client-of-its-own-over-its-sockets.md));
and each side's generated HTTP client calls each other side's gateway, the served OpenAPI
documents compared byte for byte (`HttpInteropTests.cs`, `interop.test.ts` and the Rust client's
gateway trials of `bead-interop-server`, `<side>::gateway::…`;
[0052](0052-the-rust-sides-gateway-is-a-feature-of-its-core-its-json-mapping-a-feature-of-its-proto-codec-and-a-head-never-holds-a-stream.md)).
Each side finds
the others from the directory that holds `spec/spec.md`, and starts their servers. Where another
runtime is missing, the interop is skipped, saying so; `BEAD_INTEROP_REQUIRED=1` turns the skip
into a failure, and CI sets it. The Rust server is the binary `BEAD_INTEROP_RUST_SERVER` names,
which the other sides call where it names one and skip, saying so, where it names none; the Rust
client's trials run where `BEAD_INTEROP_RUST=1` asks, and fail where they cannot start a server; CI's
`interop-rust` sets both, and `mqtt` sets them for its trials over MQTT 5. Over a broker, where
`BEAD_MQTT_URL` or `BEAD_AMQP_URL` names none, it is skipped alike, and `BEAD_MQTT_REQUIRED=1` and
`BEAD_AMQP_REQUIRED=1`, which CI sets, fail it instead.

**One vocabulary, its steps named by who acts.** A step is what the test does — `send` an envelope,
an HTTP request or a WebSocket message; `open` a connection, again once it closed; `close` it;
`advance` the clock; wait `until` a gauge says so — or what the implementation under test does next:
`expect` an envelope, a response or a close and its code, and `report` an error with the connection
it came on. Every file speaks it, whatever the bytes' direction: what reads `send` and `expect` in a
case where the implementation is a server reads the same where it is a client. A step names the
connection or the exchange it is on, `on`, wherever an entry has more than one.

**A relay is played as a conversation across connections.** Section 14 is the router's: a relay
takes a request on one connection and asks it on another, which a conversation plays once its steps
name their connections. A destination is registered on the wire, as an application would: the
interop service registers its caller's connection as a destination, under the id and the timeout
given, and unregisters it, so a destination that dies with its connection and one registered anew
are steps, not a harness's setup. A connection may be declared one that carries nothing back, as an
HTTP client that does not listen is (section 15.8), which reaches section 14.3's fourth step. Leg B's
request is then an `expect` on that connection, its flags and the credential it presents given, so a
relay that passes on a destination, or presents on leg B other than what section 14.2's table says,
fails; and every failure an entry expects gives the relays it crossed, 0 where it crossed none. The
interop's relay admits as section 14.3 has a server's relay do by default, `requireCredential`: a
call presenting a credential it forwards. A conversation's relay may give `shareLegBSession` in its
place, which admits besides a call in any session of leg A's connection's, as
`interop-service.json` says, and as this conversation of `spec/conversations.json` does:

```json
{
  "name": "a failure of the destination's crosses one relay more",
  "clauses": ["14.5.2", "14.6"],
  "relay": { "beforeRoute": "shareLegBSession" },
  "steps": [
    { "open": "client" },
    { "open": "device" },
    {
      "send": "A1 10 00 03  00 00 00 01  00 01 00 0C | 7B 22 6E 61 6D 65 22 3A 22 61 64 61 22 7D",
      "on": "client"
    },
    {
      "expect": { "kind": 17, "callId": 1, "payload": "22 61 64 61 22", "credential": "OPAQUE" },
      "on": "client"
    },
    {
      "send": "A1 10 00 03  00 00 00 01  00 01 00 0F | 7B 22 64 65 73 74 69 6E 61 74 69 6F 6E 22 3A 31 32 7D",
      "on": "device"
    },
    { "expect": { "kind": 17, "callId": 1, "payload": "31 32" }, "on": "device" },
    { "send": "A1 10 02 04  00 00 00 03  00 01 00 02  00 00 00 0C | 6E 75 6C 6C", "on": "client" },
    {
      "expect": {
        "kind": 16,
        "callId": 2,
        "flags": 0,
        "serviceId": 1,
        "procedureId": 2,
        "payload": "6E 75 6C 6C"
      },
      "on": "device"
    },
    { "send": "A1 12 00 02  00 00 00 02 | 00 07 00 01", "on": "device" },
    {
      "expect": { "kind": 18, "callId": 3, "failure": { "code": 7, "scope": 1, "relays": 1 } },
      "on": "client"
    }
  ]
}
```

What turns on a real transport at a destination on a connection of the relay's own — one over HTTP
that does not listen, its outbox past its bound, a WebSocket that closes as leg B goes — plays in
`spec/transports.json`, not on a scripted connection: a scripted refusal would test the router
against its harness.

**The transports' file plays a server in exact octets.** The implementation is the server, the
interop service behind it, and the test is a peer of its own, over sockets of its own. The generator
renders each request to its octets — its request line, its fields in their order and their case, its
body, in pieces when a case holds one back — so every side's peers write the same bytes, and only a
given or captured value is put in: the server's `{host}`, a connection's `{token}`. A response is
read as the file's `$comment` says: one socket per exchange unless a case says otherwise; its
status; its fields by name, in any case; its body by its length, or de-chunked. Over a WebSocket,
the peer frames RFC 6455 itself where a case needs what a library will not do: a ping left
unanswered, a message in fragments, a frame past the bound. Over a broker the file plays both roles,
a server's transport and a client's, the test's peers one acceptor or two, a case reading what the
side under test publishes to a name and to their inboxes, over each side's in-memory broker and
against a real broker of each binding, the Mosquitto over MQTT 5 and the RabbitMQ over AMQP 1.0 that
the file's `brokers` describes
([0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md)). A
value drawn at random is captured by one of the shapes the schema names, each defined once in ASCII
classes — `token`, `delay-seconds`, `http-date` — never by a free pattern. A case sets the bounds it
plays by the names section 15 gives them, in a table as section 12.2 names the router's limits, and
the file's `defaults` holds their defaults, which each side checks against its own; the bound per
address is played from one source, through the address a proxy on the same machine forwards, which
section 15.12 states as every side takes it:

```json
{
  "name": "a request on a call id already waiting is refused 409, marked",
  "clauses": ["15.5.3", "15.6.9"],
  "transport": "http",
  "steps": [
    {
      "send": {
        "head": "POST /bead HTTP/1.1\r\nhost: {host}\r\ncontent-type: application/prs.bead\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
      },
      "on": "connect"
    },
    {
      "expect": {
        "status": 201,
        "fields": {
          "bead-connection-token": { "capture": "token", "shape": "token" },
          "bead-listen": null
        }
      },
      "on": "connect"
    },
    {
      "send": {
        "head": "POST /bead HTTP/1.1\r\nhost: {host}\r\nbead-connection-token: {token}\r\ncontent-type: application/prs.bead\r\ncontent-length: 36\r\nconnection: close\r\n\r\n",
        "body": "A1 10 00 03  00 00 00 01  00 01 00 03 | 7B 22 6D 69 6C 6C 69 73 65 63 6F 6E 64 73 22 3A 33 36 30 30 30 30 30 7D"
      },
      "on": "slow"
    },
    { "expect": { "status": 200 }, "on": "slow" },
    {
      "send": {
        "head": "POST /bead HTTP/1.1\r\nhost: {host}\r\nbead-connection-token: {token}\r\ncontent-type: application/prs.bead\r\ncontent-length: 15\r\nconnection: close\r\n\r\n",
        "body": "A1 10 00 03  00 00 00 01  00 01 00 01 | 22 78 22"
      },
      "on": "again"
    },
    {
      "expect": {
        "status": 409,
        "fields": { "bead-refusal": "call-waiting" },
        "body": "",
        "told": {
          "status": 409,
          "reason": "call-waiting",
          "authority": "{host}",
          "origin": null,
          "address": "127.0.0.1",
          "port": "{port}"
        }
      },
      "on": "again"
    }
  ]
}
```

**A step over a socket is done when its bytes come, or when a gauge says so.** An `expect` waits for
its bytes within a patience. What sends no byte — a listen held, a call id buried, a request waiting
— is waited on with `until` and one of the gauges every side's servers name alike: `connections`,
`addresses`, `bodyBytes`, `listens`, `waitingExchanges`, `buriedCallIds`, `outboxEnvelopes`. Silence
is asserted only after an `until`, never after a sleep, and a send whose outcome turns on an earlier
one comes after an `expect` or an `until`. A race a case sets on purpose is one whose outcome is the
same in either order, or whose order an `until` fixes. A gauge is read, and a refusal is never
scripted, because a gauge shows what the wire does not — a listen held sends nothing — where a
scripted refusal stands in for what the wire can show.

**A WebSocket's ping and a broker's heartbeat play on the real clock.** Every side pings a peer
once nothing of it has been read for its `heartbeat`, and drops it once the echo of that ping has
not come within another (section 15.3); the C# side's platform library times it, and the
TypeScript and Rust sides' own heartbeat on their platform's clock, which no clock given reaches
and their own tests may step
([0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)). Over a broker, each side
pings a connection silent for its `heartbeat`, and closes with 4001 one whose peer answers
nothing, on its platform's clock (section 15.21). A few cases are marked as played in real time,
on the platform's clock unreplaced, on every side. Over a WebSocket, at a heartbeat of
200 ms: a silent peer pinged, again after each echo; and a peer dropped that leaves a ping
unanswered, whose pong carries other data or none, or that, once pinged, sends a message but no
echo. At a heartbeat of 400 ms, a peer is never pinged that sends an unsolicited pong within each
heartbeat, or whose message comes in fragments over several heartbeats. Over each broker, at a
heartbeat of 500 ms, a silent connection pinged, none whose peer sends, and one whose peer answers
nothing closed.

**Time is a step, on the clock every side is given**
([0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)). `advance` steps it from due to
due, and `spec/check.py` refuses one that no `until` a timer armed on it precedes since the last
send, expect or advance; `wall` moves its wall clock alone, which starts where each file says; and
`spec/clocks.json` holds every side's test clock to that one meaning.

**Each entry cites its units, and a ledger holds every unit.** A unit is a clause of `spec/spec.md`,
`"15.5"`, an item of its numbered list, `"9.2.5"`, or a row of its table counted from 1, `"15.6.8"`;
besides, its front matter is unit `0`, and each section's heading and the lines it holds outside
every clause are its lead, `"15.0"`, so that every line belongs to a unit. Every vector,
conversation and transport case cites the units it checks, the generators writing them, since a
generator knows which check each refusal fails. `spec/check.py` reads the units out of the spec,
refuses a citation to none, and holds `spec/units.txt`. It lists every unit of `spec.md` with one of
two things: cited, or the reason none cites it, from a closed set, each reason held by a rule the
check applies. A `lead` unit introduces its items or rows, each cited or held, and a `defines` unit
defines what the others use: neither carries a key word of BCP 14, and no sentence follows a lead's
list. A `twins` unit is named by its own number, `spec 15.10`, by a test on each side, in its title
or a comment just above its declaration, never by its clause's number; a `builder` unit by a test of
beadc's. An `open` unit is named by its document's status line, and an `owed` one, which no entry
and no test holds, is printed on a line of the check's summary. The ledger also keeps the sha256 of
each unit's text after its number, white space folded, a table's rule aside, and the version's
number folded out of unit `0`.

- It fails when the ledger and the files disagree: a unit it lacks or one the document lost, a
  unit cited that it gives a reason, or one it calls cited that no entry cites.
- It fails when a unit's text moved since its hash was written, naming what plays the unit — the
  entries that cite it, its items' or its section's, or the tests that name it — until
  `--write-units` acknowledges that unit by name in the same diff. This is the suspect link of
  requirements traceability (DO-178C §5.5 and §6.5, ISO 26262-8 clauses 6 and 8): one unit's text
  moved leaves its links to be looked at again, and that unit's alone is acknowledged. A
  renumbered unit moves its key alone, which `--write-units` follows.
- The companion's files cite its own units, which `spec/debugging-units.txt` keeps alike.

**Every file of entries keeps one frame.** Each file of `spec/` whose entries a side plays, which
[the README](../../README.md)'s table names:

- is written by its generator in `spec/generators/`, and regenerating it gives the same bytes:
  nothing drawn at random is in it;
- follows its schema in `spec/schemas/`, repeats the version of the document it belongs to, and
  names each entry once within its group;
- cites the units each of its cases checks: every entry that plays a case — a vector, a
  conversation, a transport's case, a place, a name, an id, a fold, a procedure's kind, a payload, a
  value, a filter, a source, an exposition, an exit — and none of the fixtures, inputs and responses
  it plays them with;
- is named, on a line of its own, by a section of its document whose clauses it plays, as section 15
  names `spec/transports.json`, and a group of vectors is named by its name;
- is read by every side's tests from `spec/`: no implementation commits a copy, and a build takes
  the file of `spec/` afresh; an entry one side does not read is one nobody checks;
- is played whole by every side, but what a row of the support matrix excuses: an entry crosses a
  row by its `differs`, which names the row and the language the row excuses, the row naming the
  entry back.

The clock cases cite no unit, and no section names them: they hold every side's test clock to one
meaning of `advance`, which [0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)
decides and the spec does not state. Three files of `spec/` hold no entries, are written by hand,
and are read whole: the interop service's API, `spec/interop-blueprint.json`, a blueprint of the
builder's in its one form
([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)),
which the generators read; its behaviour, relay and credentials, `spec/interop-service.json`, under
its schema, which states each of the blueprint's procedures by its name, and which the conversations
and the transports' cases play against; and `spec/codecs.proto`, the message the codecs' `proto`
entries read and write, which section 17 names, every side's tests compile, and the codecs'
generator reads ([0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md)).
What else a file holds — its keys, the reasons its outcomes give, the ways a side takes an input,
how a side plays it — is its own record's: the durations' one harness and one helper are
[0014](0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md)'s, the codecs'
[0016](0016-a-json-payload-has-one-form-whichever-side-writes-it.md)'s and, for `proto`,
[0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md)'s, the identities'
[0017](0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md)'s, the debug filters'
and the metrics' [0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)'s.

**The surface is one too**: one name a concept, two parameters then one options object, no
tuple, the same exports on every side, each side's surface pinned to its list, as
[0047](0047-every-side-shows-one-public-surface.md) decides.

A test missing on one side is added to the others. `tools/check-twins.mjs` holds every TypeScript
and C# test to a Rust twin under its title's key, or to a row of `tools/twins.tsv` that gives its
class and why. It runs in CI's `commits` job ([0006](0006-a-rule-has-its-gate.md)).

What couples transports stays outside the protocol: one public port for WebSocket and HTTP comes
from a small local proxy in front, as the demo's `demo/relay.ts` is, never from a server the
transports share, so no transport needs another's server in any language.

**A difference between languages is a row of the support matrix**, `docs/support.md`, with the test
that shows it, and it stays a row until it closes. Normalising is always the aim: a difference that
can close is work to do, and one only a platform imposes says which platform, and why.

**A side may play part of the corpus while its stages land**, as the Rust side does
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)): each part it
does not play is a row of the matrix's differences, of kind open, whose cell for that side says it
is ahead, and a row of `spec/check.py`'s `AHEAD`, each part a transport of `spec/transports.json`, a
group, a file read whole, an encoding, a unit or a document whole, a durations place's owner or a
place's way. The check consults `AHEAD` at every turn: the twins skip a unit ahead, the reads a
group, a file or an encoding ahead, the durations' harness a place ahead, and the conformance
table's cell of that side states what it plays of how many where part is ahead. A stage merges once
it plays, the side's row of `SIDES` holding its twins, its reads and its counts from the stage that
brings the side in; **a part ahead that the side plays fails**, so the rows only shrink, and a stage
lands by deleting its own.

**No implementation is the reference: the set evolves together**, wherever it can. Where one
implementation does Y and another can do Y and Z, every implementation does Y: the second keeps to
Y, or comes back to it, and Z comes to all of them at once, by a decision that meets the Tenth Man
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)). A divergence is put to the user.

## Consequences

**Each behaviour is written and tested once per language.** The conformance files take most of that
cost off the wire: the vectors, the conversations, the transports' cases and the clock cases, which
every side plays but the parts its rows ahead name, written once. CI's `spec` job regenerates them
and fails on any byte that differs, or on any file a generator writes that is not committed.

**What no entry plays stays with each side's twin tests**, and `docs/support.md` says so: a
destination that is a router the relay calls through, with its two legs' limits and the session
every requester presenting none or `OPAQUE` shares behind it (sections 14.3 and 14.7), which a relay
across languages in the interop, ahead, plays in their place
([0019](0019-a-relay-terminates-each-leg-and-routes-nothing-past-it.md)); its leg B refused or lost
there over HTTP (section 14.5, its fourth and fifth rows), whose responses the twins script, which
the transports' client part over HTTP and a WebSocket, ahead, plays; HTTP/2 and TLS, which every
side's HTTP server serves and the cases do not play, a step over HTTP/2 in the conformance files
ahead; the close of a socket after a refusal of the server's own of a request that declares a body,
which needs the requests behind it in that request's own write, never in a later step, and which no
case writes; and the transport's contract with its router — its events, its handles, its gauges.
Framing cases over HTTP send on a socket that asks no close, one of them an HTTP/1.0 request that
asks `connection: keep-alive`, and expect the socket's end: they play the close a framing refusal
asks. The service of a socket's requests in their order, pipelining, and the keep of a
socket after a refusal of the server's own of a request that declares no body are played by the
step `behind`, which writes requests on an open exchange's socket.

**A twin test leaves every side one assertion at a time**, in the change that pairs that assertion
with the case that plays it, and the cell of the matrix it proves points to that case in the same
change; the twins of a transport's contract stay.

**Over a broker the file plays a client's transport; over HTTP and a WebSocket its client part is
ahead**, by a decision of its own, with the outcomes the spec names for a client's call — a result,
a failure and its code, refused, lost, timed out, disconnected — which each side gives as a property
of its error, never as a class.

**One vocabulary, and the spec's words.** The conversations and the transports' cases speak `send`
and `expect`, as their generators write them, and every side names the relays a failure crossed
`relays`, as the spec does.

**The harnesses play the conformance files without retry**, on every side: a retry would hide on
the TypeScript side what fails the C# side's run. No Playwright run retries.

**The broker's cases speak the file's vocabulary**, named connections and a clock advanced, in both
roles ([0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md) to
[0041](0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md),
[0043](0043-over-amqp-1-0-a-participant-is-one-connection-whose-exclusive-inbox-ends-with-it-and-a-parcel-one-message-of-one-profile-each-counted-to-its-byte.md)).

**`spec/check.py` holds the frame**, in the spec job, and reports group by group which sides' tests
name each file and group, failing on one a side never names. It reads the tests' sources: it sees
what a test names, not the entries it plays, so a report of what each side plays is a gate owed
([0006](0006-a-rule-has-its-gate.md)). The transports' harnesses check, on every side, that they
played every case but those excused for their language, the Rust side's over HTTP, over WebSocket,
over the in-memory broker and over MQTT 5, each case under a name of its own, its cases over AMQP
1.0 ahead (`crates/bead/tests/transports.rs`); so do the codecs' harnesses on the TypeScript and C#
sides, the C# and Rust sides' identities' and every side's durations', each checking that what it
skips is what its language is excused from or has ahead; the other harnesses skip what is excused
in their loops, and check nothing more.

**The interop needs its runtimes in one place.** In CI, the `dotnet` job runs it between the
TypeScript and C# sides: it installs the TypeScript side for its interop server, runs the C# tests,
the C# client's interop among them, then the TypeScript side's `test:interop`, and its
`test:browser`, whose page of another origin calls both sides' HTTP servers in Chromium. The
`typescript` job leaves out the tests of the C# server. The `rust` job builds the Rust interop
server and its trials' test binary once, on Linux, and `interop-rust` runs them both ways, over
WebSocket and over HTTP, in the Playwright image with no Rust toolchain: the Rust client against
every side's server, the TypeScript and C# clients against the Rust server, and the page of another
origin against every side's HTTP server, the Rust one among them
([0049](0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md)).
Over MQTT 5, the `mqtt` job runs it both ways between every side, the Rust side built there on the
`rust` job's cache
([0050](0050-the-rust-sides-broker-bindings-are-features-of-its-core-and-mqtt-5-a-client-of-its-own-over-its-sockets.md));
over AMQP 1.0, the `amqp` job runs it both ways between the TypeScript and C# sides; each against a
broker of the run's own, on the runner's host.

**A language is whole with every vector, conversation and transport case passing, and with interop
against every language already here**: a client of each against a server of each other, N × (N − 1)
pairs, two with two languages and six with three. A partial side plays the part its stages landed,
every other part a row ahead, its interop among them.

**No side decides by default.** What one language could add on its own waits for the others, or for
a decision that brings it to all of them; what a platform cannot do at all stays a row of the
matrix, never a silent fork. Where every side keeps to what one platform can do and a standard
allows more, that leveling is a row of the matrix's ["Leveled down"](../support.md#leveled-down),
to lift when the platform can.

## The Tenth Man

The decision met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) in
twelve rounds. Its objections, each with its answer, beside which the partial side's, a side that
plays part of the corpus while its stages land, are
[0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)'s, the round of
Rust's core, and the public surface's are [0047](0047-every-side-shows-one-public-surface.md)'s:

### On the files' schemas, their version and their check

| Objection                                                                                                             | Answer                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A list of groups each side keeps by hand is a count, which an edit satisfies with no test reading the group           | Accepted: no side keeps a list; `spec/check.py` reads each side's tests for the groups they name. A report of the vectors each side plays is owed ([0006](0006-a-rule-has-its-gate.md)).                   |
| The check needs `jsonschema`, against 0005's root without dependencies, and nothing verifies what the registry serves | Accepted: [0005](0005-a-toolchain-per-language.md) says so, and `spec/requirements.txt` locks it with every hash, installed with `--require-hashes --only-binary=:all:`.                                   |
| A conformance file the check does not know of goes unchecked                                                          | Accepted: every `spec/*.json` needs its schema, and every schema its file.                                                                                                                                 |
| "Every refusal" lets a refusal group pass with no section naming it                                                   | Accepted: a section names each group in full; "every refusal" gathers them, and counts for none.                                                                                                           |
| A malformed file makes the check fail on an error of its own, hiding the schema's                                     | Accepted: it reports what the schemas found, and stops there.                                                                                                                                              |
| The spec's version is a rule with no gate and no policy                                                               | Accepted: [0008](0008-three-version-axes-and-names-qualified-by-their-owner.md) says when it moves, `tools/check-versions.mjs` holds its floor, and review the rest ([0006](0006-a-rule-has-its-gate.md)). |
| An envelope's payload and failure are not tied to its kind, and a key may come twice                                  | Accepted: the schema ties them, and the check refuses a key given twice (RFC 7493).                                                                                                                        |
| A validator from the TypeScript side's lockfile, rather than Python                                                   | Refused: the spec's tools stay apart from any implementation's install, as its generators do, and the hashes give Python's lock what Yarn's has.                                                           |
| Each vector and conversation should cite the clause it checks                                                         | Accepted with the transports' conformance: every entry cites its units, and the ledger, `spec/units.txt`, gives every unit none cites its reason.                                                          |
| `specVersion` abbreviates ([0003](0003-one-word-one-meaning.md))                                                      | Refused: it is the spec's own word, as the folder, the `spec` job and the `spec-v` tags have it, and CloudEvents names its own `specversion`.                                                              |

### On the transports' conformance

| Objection                                                                                                                                             | Answer                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The 409 example is a race, and nothing says when a step over a socket is done or an `advance` may run                                                 | Accepted: the example waits for the first request's head and asks an hour of `slow`; a step is done when its bytes come or a gauge says so, a dependent send comes after what settles it, and the check refuses an `advance` that no timer armed precedes.                                     |
| The relay example cannot be expected: the schema refuses its relay count, the harnesses disagree, and its client never logs in                        | Accepted: every expected failure gives its relays, 0 where it crossed none, and both sides name them `relays`; the example's relay admits a call in its client's session, `shareLegBSession`, and its client logs in.                                                                          |
| An injected clock on every timer of both sides is an architecture decision, made in a paragraph, and the reach it states is false                     | Accepted: the clock is a decision of its own, [0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md), with its alternatives and every timer it reaches or leaves.                                                                                                                  |
| Destinations registered through the harness and a scripted refusal test the router against each harness, and contradict the typed credential's design | Accepted: destinations are registered on the wire, a connection may carry nothing back, `refuse` is dropped, the rows that turn on a transport play in the transports' file, as the typed credential's record, [0010](0010-a-request-presents-a-credential-of-a-scheme.md), says.              |
| A destination that is a router called through leaves 14.3's two legs' limits and 14.7's shared session unplayed                                       | Accepted as found: those stay with the twin tests and the matrix says so. Refused here: a relay across languages in the interop, a topology of its own, which is a change of its own.                                                                                                          |
| The conversations' shape and both harnesses hold one connection, one queue and reports without their connection                                       | Accepted: `on` stands beside a step's action, each connection has its own queue, a report names its connection, and leg B's request gives its flags.                                                                                                                                           |
| A raw HTTP/1.1 peer written once per language is a new source of divergence and cannot express what it was brought for                                | Accepted: the generator renders each request to its octets, the file's comment fixes how a response is read, a shared set of response octets checks each reader, and the WebSocket peer frames RFC 6455 itself where a case needs it; one socket per exchange is named for what it leaves out. |
| The client part has no shared vocabulary and no example                                                                                               | Accepted: the client part is a decision of its own, with the outcomes the spec names for a client's call: over a broker [0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md)'s, and over HTTP and a WebSocket one ahead.                               |
| A side will skip by name a case that crosses a platform's difference, and naming the file proves nothing                                              | Accepted: a case carries `differs`, the check ties it to its row, and each harness checks that it played every case but those excused.                                                                                                                                                         |
| Retiring the twins a case covers loses what only they assert                                                                                          | Accepted: no twin is retired whole; an assertion leaves both sides when a case plays it, the matrix's cells move with it, and the transport's contract keeps its twins.                                                                                                                        |
| Excluding the WebSocket's ping leaves out a behaviour both sides share                                                                                | Accepted: it plays on the real clock, in a few cases marked so, at a heartbeat of 200 ms.                                                                                                                                                                                                      |
| HTTP/2 and TLS are not one side's: both servers serve them                                                                                            | Accepted: they are an open row of the matrix naming both servers.                                                                                                                                                                                                                              |
| Citing a clause of many rules, and a report that never fails, give false coverage; and the vectors' codes do not tie a refusal to its clause          | Accepted: a citation names its finest unit, the ledger gives each unit none cites its reason and the check fails when it is wrong, and the vectors cite too.                                                                                                                                   |
| Playwright's retries make a shared case a gate on one side only                                                                                       | Accepted: both sides' harnesses play the conformance files without retry, and the clock's case rests on the waits it removes.                                                                                                                                                                  |
| The bounds a case sets have no names the spec owns                                                                                                    | Accepted: section 15 names them in a table, the file uses those names alone, and its `defaults` are checked by each side.                                                                                                                                                                      |
| A second source address makes a machine's configuration a precondition                                                                                | Accepted: section 15.12 states the forwarded address both sides take, and the bound per address plays through it, from one source.                                                                                                                                                             |
| "The file prepares the broker's transport" claims what it does not hold                                                                               | Accepted: narrowed to a vocabulary to start from, which commits a broker's part to nothing.                                                                                                                                                                                                    |
| Two files would speak two vocabularies                                                                                                                | Accepted: one vocabulary, named by who acts, which the conversations speak too.                                                                                                                                                                                                                |
| Values captured by a free pattern match differently in each language                                                                                  | Accepted: the schema names a closed set of shapes, each in ASCII classes.                                                                                                                                                                                                                      |
| The revision leaves 0006's table and the matrix's table of files as they are                                                                          | Accepted: 0006's table holds every conformance file, the transports' among them, the matrix's table of files names it, and the spec's sections 14 and 15 name their files.                                                                                                                     |

### On the frame of every file

| Objection                                                                                                                                                                                               | Answer                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A frame stated for every file holds for none: `differs`, `reason` and `ways` each live in a few files, in shapes of their own, and the one harness and one helper hold for the durations alone          | Accepted: the paragraph states only what holds for every file of entries; what else a file holds, the durations' one harness and one helper among it, stays its own record's.                                                                                |
| "Each section it checks names it" is false of `spec.md`: the conversations, the transports' cases, the durations, the identities and the vectors are named by fewer sections than they cite             | Accepted: a file is named by a section of its document whose clauses it plays, which every file keeps; the stronger form holds of the companion alone.                                                                                                       |
| "Excuses an entry only by its `differs`" overrides what a profile and a row of the matrix excuse, and a constrained C side could not conform                                                            | Accepted in part: the bullet takes [0006](0006-a-rule-has-its-gate.md)'s words, played whole but what a row of the matrix excuses, a `differs` being how an entry crosses one. Refused: a clause on a profile's parts, which comes with the C side's record. |
| The rewording drops two limits, that `spec/check.py` sees what a test names and not what it plays, and that the transports' harnesses alone check they played every case; and the C# build reads a copy | Accepted: both limits are stated under **`spec/check.py` holds the frame**, the weaker one as weaker; no implementation commits a copy, and a build takes the file of `spec/` afresh.                                                                        |
| Changing `spec/check.py` in an editorial change reverses the round that kept `spec/` out of it; and the gap is wider, a line's label not tied to its file                                               | Accepted: an editorial change leaves `spec/check.py` as it is; the check that every file of entries is named by a line of its document, the line's label its file's, is among 0006's gates owed.                                                             |
| "Cites, entry by entry" is false beyond the clock cases: the transports' responses, the durations' inputs, the debug filters' fixtures and the identities' ways cite nothing                            | Accepted: every entry that plays a case cites its units, and the fixtures, inputs and responses it plays them with cite none.                                                                                                                                |
| `spec/codecs.proto` is written by hand, under no schema, read by every side's tests, and in neither the frame nor its exceptions; and a list of nine files is one registry more                         | Accepted: it stands beside the interop service as a file written by hand and read whole; the paragraph names the files of entries by the README's table, and lists none.                                                                                     |

### On the text of 0.2.0

The spec's preamble and its companion's, section 8's open point, sections 9.2, 11.6 and 14.3, and
the text of a few clauses reworded to what both sides do. The user chose where it asked: the text
binds, and the entries say what a side does; 11.6 takes 12.1's subject, played over a procedure that
notifies nothing; and both sides read a loopback host by one parser, the WHATWG URL Standard's, as
the round Security for 0.2.0, in [0010](0010-a-request-presents-a-credential-of-a-scheme.md),
decides.

| Objection                                                                                                                                                                                               | Answer                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Each section names the conformance files that check it" is false for 15 of 17 sections, the form this record's round refused                                                                           | Accepted: the preamble takes this record's form, each file of entries named by a section whose clauses it plays, a group of vectors by its name, each entry citing its units, the ledger, `spec/units.txt`, giving each unit none cites its reason, and the clock cases named as those no section names. The companion keeps the stronger form for its sections 6 to 12, where it holds. |
| The new MUST narrows the frame: the clock cases fall out, any row of the matrix excuses with no `differs`, and a MUST binds a demonstration rather than behaviour                                       | Accepted: the spec says that a side does what each entry says, the clock cases holding `advance` to one meaning, but an entry whose `differs` names a row and the side's language; that every side plays the files whole stays this record's to say.                                                                                                                                     |
| "Binds it all the same, held by its twin tests" claims tests that do not exist: 16.8 holds by nothing, 9.0 is a definition, a third side has none, and the companion's 1.2, 1.3 and 3.5 hold by no test | Accepted: the sentence ends at "binds it all the same"; the companion says that the support matrix names the twin tests that hold what of its sections 1 to 5 a test can.                                                                                                                                                                                                                |
| 9.2's new paragraph promises that a requester not admitted learns nothing of a relay's destinations, services or procedures, against 14.3, 0019 and the code                                            | Accepted: a request with no destination is answered `SERVICE_UNKNOWN` or `PROCEDURE_UNKNOWN` before its credential is asked; the paragraph says that such a requester learns of the destinations only what 14.3 says, and names no services or procedures.                                                                                                                               |
| "In place of steps 3 to 8", placed before the resolution paragraph, frees a relay from the later turn while the C# side admits a forwarded credential in the same turn                                  | Accepted: the paragraph follows the resolution paragraph and says steps 4 to 8, the credential resolving as that paragraph says, and section 14.2 in place of step 9; 14.3's lead says the same, and both sides take the later turn ([0001](0001-the-envelope-sits-at-fixed-offsets.md), At the wire's edges).                                                                           |
| The new `ELSEWHERE` conversation repeats what is played, and the path no entry plays, a relay that verifies presented an `ELSEWHERE`, stays unplayed                                                    | Accepted in part: the conversation of a relay that verifies an `ELSEWHERE` — a verifier that fails, one that does not hold, one that crosses — is added, played on both sides. Refused, the drop of the other: retitled, it is the one entry that reaches 14.3's second step after an `ELSEWHERE` admitted on its scheme.                                                                |
| 11.6 keeps "a subscription's result", yet the conversation sends SUBSCRIPTION to a procedure that notifies nothing, and cannot observe "subscribes nothing"                                             | Accepted: 11.6 takes 12.1's subject, the result of a request that opens a subscription, its procedure notifying or not, and the conversation cites it so; the twin tests that hold "subscribes nothing" for a procedure that notifies are named in the matrix's list of what no entry plays.                                                                                             |
| The changelog's sweep misses a line under Changed for a section 0.1.0 never had, and the new lines repeat the defect                                                                                    | Accepted: a line under Changed words a rule 0.1.0 released, every other goes into its Added entry; section 1.4's line moves to the durations' entry, and "in that order" goes until the registry's order is stated.                                                                                                                                                                      |
| The change writes totals in five places that every later change must move again                                                                                                                         | Accepted: no total in the changelog, the README's prose or this record; one count stays in `docs/support.md`, moved by each change that adds entries, and `spec/check.py` holds each count of that table, and of the README's, to the files it counts, on every push ([0006](0006-a-rule-has-its-gate.md)).                                                                              |
| 17.6's "half the smallest positive double, 5 × 10⁻³²⁴" makes half 2.5 × 10⁻³²⁴, and numbers between 2⁻¹⁰⁷⁵ and it read 0 by the text and the smallest double on both sides                              | Accepted: 17.6 says 2⁻¹⁰⁷⁵ or less, half of 2⁻¹⁰⁷⁴; two entries of `spec/codecs.json` pin both sides of it.                                                                                                                                                                                                                                                                              |
| "Each as its parser canonicalizes it" makes conforming a divergence the sides have: `127.0.0.1.` is on the loopback for the TypeScript side, not for the C# side                                        | Accepted: no clause leaves a side to its own parser; 13.4 names `[::1]` in a URL alone, and every client reads a host by the WHATWG URL Standard's host parser, `127.0.0.1.` on the loopback, a change of behaviour decided in a round of its own, Security for 0.2.0, in [0010](0010-a-request-presents-a-credential-of-a-scheme.md).                                                   |
| Judging `localhost` "on the condition that the name resolves to the loopback alone" contradicts "never by what a name resolves to", and no side evaluates it                                            | Accepted: 13.4 says that a client judges such a name by the name alone, and connects it to the loopback itself on every dialer it owns, asking no resolver ([0054](0054-a-client-connects-the-loopbacks-names-to-the-loopback-itself-through-no-resolver-and-no-proxy.md)); over a dialer it does not own, the residual is stated.                                                       |
| 9.7's "a failure on the call id of a subscription the side holds ends it" binds a server, which reports such a failure `CALL_UNKNOWN` and keeps the subscription                                        | Accepted: 9.7 says a failure a client receives on a subscription it holds, as 11.7's second item has it.                                                                                                                                                                                                                                                                                 |
| "No decision changes" is not so: the conformance contract, the companion's subject, the `ELSEWHERE` the default admission passes, and the page                                                          | Accepted: this record's Decision says that what no entry cites binds all the same, and keeps the round; [0010](0010-a-request-presents-a-credential-of-a-scheme.md) names the `ELSEWHERE` beside the `JWT` and points here; the companion keeps [0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)'s subject, which stays as it is; the page is rebuilt.                    |
| 13.4's new sentence splits a sentence before its colon; a transfer credits nothing; a listen's count is read once its query is decoded                                                                  | Accepted: the sentence follows the one it continues and names `OPAQUE`; the budget is what a side reserves for its transfers, each opening's and each credit it grants; the count is read once the query is decoded.                                                                                                                                                                     |

### On a relay's leg B on a real transport

A relay's destination on a connection of its own plays in `spec/transports.json`: one over HTTP
that does not listen, answered `DESTINATION_UNREACHABLE`; a request past its outbox, and a WebSocket
that closes as leg B goes, each answered `DESTINATION_LOST`. Section 15.9 says that an envelope past
an outbox is one its transport had. A leg B through a router the relay calls over HTTP stays with
the twins.

| Objection                                                                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The outbox at a relay is not racy: both sides answer `DESTINATION_LOST` by construction, while the procedure cannot have run; a case would choose between section 14.5's fourth and fifth rows | Accepted in part: the outbox's turn is reported whichever row it takes, and the text, not a case, decides which, by the user's decision: section 15.9 says that an envelope past its outbox is one its transport had, as a notification handed to its transport counts as sent (`debugging.md` section 10.1) and as a transport's send settles on queueing, never on delivery. A send that rejected would answer the fourth row only if the connection closed after the rejection, and would add a report to the outbox's own case. |
| Totals written by several changes at once collide                                                                                                                                              | Accepted: a change names what it adds, the totals stay in `docs/support.md` and the README's table of files, the change that merges last counts them again, and `spec/check.py` holds them to the files; the changelog states none.                                                                                                                                                                                                                                                                                                 |
| A destination over HTTP that does not listen is played over real sockets already, by twins                                                                                                     | Accepted: the case adds its registration on the wire, its exact octets and the citation of section 14.5's fourth row, and carries the twins' detail; the matrix's cell names it beside them, and they stay for what the client hears, which the file does not hold.                                                                                                                                                                                                                                                                 |
| Leaving a leg B through a router called over HTTP to scripted twins widens an exception this record bounded, with no row saying so                                                             | Accepted: the widening is a decision of its own, kept here with its reason — the transports' file plays a server, never the client a relay calls through, until it has a client part over HTTP and a WebSocket — and the record's list of what no entry plays, and the matrix's, are extended, not doubled.                                                                                                                                                                                                                         |

### On the fixes of 0.3.0

The order of an HTTP exchange's refusals, stated as every side plays it, a `Content-Length` read as
its number; the TypeScript side's reader of a JSON name that holds an escape; where each stock
`proto` library reads what protobuf refuses, four open rows, which
[0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md)
closes; and a server's hosts by default and two WebSocket sockets taken as one, two points left to
the security pass, which
[0024](0024-a-server-takes-the-loopbacks-names-ip-literals-and-the-hosts-it-is-told.md) and
[0025](0025-a-transport-draws-each-connections-handle-and-gives-none-twice.md) decide. Each part's
own text is in [0016](0016-a-json-payload-has-one-form-whichever-side-writes-it.md),
[0023](0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md)
and [0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md).

| Objection                                                                                                                                                                                                                                                                                                                                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A tag of more than 5 bytes, or past 32 bits, is no `platform` difference: protobuf's Encoding guide gives a tag as a uint32 varint and its conformance suite refuses it in REQUIRED `BadTag_*` tests, which Google.Protobuf fails and protobuf's failure list keeps; the C# side breaks 17.9.1, and the reference reader is a third reading | Accepted: 17.9.1 states the rule, and the reference refuses a tag of more than 5 bytes or past 32 bits, in both its reads of a tag; five entries are refused, the suite's three shapes on field 2 among them, and two more read or refused, a tag of 5 bytes within 32 bits and one of more than 10. Google.Protobuf reads such a tag, measured as number 7 on field 2: the C# side's `open` row, which [0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md)'s check in front of each library closes. [0031](0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md) counts the tag among what a library reads against protobuf's rules, not among what Bead states no rule of; nothing to file upstream |
| A fourth point is shared by both sides: a length whose varint sets bits past 32, which protobuf's REQUIRED `BadLength_Varint32BitOverflow` refuses and both libraries read; the three points are not the whole, and the guard is scoped to one side                                                                                         | Accepted, as a row of the matrix rather than an open point of the spec: 17.9.1 states the rule, and two entries state it in `spec/codecs.json`, so a third language plays them. [0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md)'s check in front of each library closes the row on both sides, compared with the reference reader, and protobuf's own suite runs against each side's codec, as that record has it                                                                                                                                                                                                                                                                                                     |
| 15.13 leaves out three parts of 8.3's shape; "each with its port" refuses every browser at a default port; 15.13.2 writes a handle's form the spec never states, and commits the closing to one mechanism; the two sides do not behave alike at a stop                                                                                      | Accepted: the security pass decides both points, in [0024](0024-a-server-takes-the-loopbacks-names-ip-literals-and-the-hosts-it-is-told.md) and [0025](0025-a-transport-draws-each-connections-handle-and-gives-none-twice.md): a host is named as a request's authority names it, its port aside; no two connections a transport holds are one, a handle's form is its implementation's, and a transport's stop reaches each connection it holds (section 15.1). The spec names no language                                                                                                                                                                                                                                                                              |
| The sentence for `examples/hello`'s README is false: a loopback server is reachable by a browser on the same machine through DNS rebinding, which the review proved against this example                                                                                                                                                    | Accepted: the example names no hosts, and a server's default, [0024](0024-a-server-takes-the-loopbacks-names-ip-literals-and-the-hosts-it-is-told.md)'s, takes `127.0.0.1`, which its clients connect to, and refuses a page that rebinds its name to it, as its README says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| The two sides judge "the connect's own 400" apart: the TypeScript side refuses `Content-Length: 00`, which RFC 9110 §8.6 reads as zero and the C# side draws; the order paragraph misstates three steps                                                                                                                                     | Accepted: the TypeScript side reads the field as its number; 15.4 says what a body is; a generated case draws a connect and holds a listen whose length is `00`, `send()` taking the line as written; 15.6 reads "no type, or another", "is judged by its token" and "a body or its counts", and case 1 holds a connect with no type                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| The built path's cost is up to three times, not 1.5; the conversation's validity rests on a comment no tool holds, and another test file in the worker can neutralise it; 0016 announces a report the user has not decided                                                                                                                  | In part: "up to about three times" in [0016](0016-a-json-payload-has-one-form-whichever-side-writes-it.md), linear and bounded by `maximumBodyBytes`; 0016 states what holds, and announces no report. `make_conversations.py` asserts that no other payload of `spec/*.json` names the shape, and the TypeScript unit test, the proof, draws its name per run. Refused: a check of the TypeScript tests from the spec's tooling, which reads no implementation ([0005](0005-a-toolchain-per-language.md)); and reading a string token by `slice` in a fix, a constant factor no peer can turn into more than linear work                                                                                                                                                 |
| The upstream reports are imprecise: C#'s tag needs none, protobuf's suite misses point 1 only because its case cuts the submessage at the buffer's end, and the length overflow is a report of its own to protobuf-es                                                                                                                       | Accepted: three reports put to the user, none for Google.Protobuf; the protobuf-es report on points 1 and 2 carries bytes after the submessage and proposes a suite case beside `PrematureEofInSubmessageValue`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### On the ledger of units

A ledger of every unit, each cited or held by its reason, with the hash of its text; and 13.10.4
cited where it is played.

| Objection                                                                                                                                                                                                                                         | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `twins` hold ("the matrix names the unit or its clause") fails the first ledger on 15.10 and 12.6.5. It passes units no twin holds, since one mention of a clause excuses all of its items, and `§` is the matrix's notation for RFC sections | Accepted: `twins` holds only when a test of each side names the unit by its own number (`spec 15.10` in its title, or in a comment just above its declaration). Never the unit's clause, and never `§`. `spec/check.py` searches the test trees it already reads for the groups each side plays. A unit named on one side alone fails. Both sides' twins name their units. `builder` holds alike, over beadc's tests                                                                                                                                                      |
| `lead` and `defines` rebuild M7's blind spot: units called `lead` state requirements of their own, and when one moves, the gate names no entry                                                                                                    | Accepted: `lead` and `defines` are held mechanically. A unit with either status carries no BCP 14 key word, and no sentence follows a `lead` unit's list. 4.2, 5.1, 9.6, 12.6 and 17.2 are `cited`, by the entries that play them, the generators adding those citations; 5.2's SHOULD is cited by the header refusals whose detail says which check failed. 14.5's last sentence, which no conversation reaches, is `twins`. When a `lead` unit moves, the failure names the entries that cite its items; when a `defines` unit moves, the entries that cite its section |
| The acknowledgement is a blanket `--write-units`, wired into the workflows, so it is a pipeline step and not a person's. Merges are resolved blind, and large units train the reflex                                                              | Accepted: `--write-units` moves a hash only for the units named on its command line, and prints what plays each. Any other moved unit fails. The implementation workflow passes the units its design names. The release workflow acknowledges none, and hands the list to the user. A merge is resolved by taking each side's lines, and the check judges the result. A unit stays small enough to be read whole as it moves: 13.8's key set is a clause of its own, 13.9, and 15.2's order its items, each cited, or held by its twins                                   |
| The ledger hashes none of the text that defines conformance itself: the front matter, the key words, the version and status, each section's file line, and the companion's version rule                                                           | Accepted: each document has a unit `0` for its front matter, and each section a unit `N.0` for its heading and the lines it holds outside every clause, both `defines`. The version's number is folded out of `0`'s hash, since `tools/check-versions.mjs` holds it and every release moves it. The text after each unit's number is what is hashed, so a renumber moves the ledger's key alone                                                                                                                                                                           |

### On the converse twins' six divergences

The six behaviours the twins of the Rust side's tests found apart: a session manager's and a key
set's timer their clock refuses, an outgoing opening past its payload, a resolver that fails with a
failure, and a refusal of a result's transfer that comes after its last chunk went. Each part's own
text is in [0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md),
[0010](0010-a-request-presents-a-credential-of-a-scheme.md),
[0001](0001-the-envelope-sits-at-fixed-offsets.md) and
[0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md).

| Objection                                                                                                                                                                                                                                                                                                                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The answer of a result's transfer, settled once every send settled with the first refusal in send order, numbers each send and keeps its outcome, and holds an answer a refusal already stopped until every earlier send settled, for a determinism nobody can use: the call is closed at the last chunk's hand-off (spec 9.4), no FAILURE carries which refusal it was, and a stall and a cancel end the answer at once while a refusal waits | Accepted: the answer rejects with the first refusal its transport gives to any envelope of the transfer, as it comes, open or after the last chunk went, and resolves once the last chunk went and every envelope handed off was taken. One count a side, the sends not heard back from and whether the last went; every end settles at once, only "went" waits. POSIX `close(2)`, Node's `stream.finished` and `Promise.all` report the first failure to come; RFC 9000 §3.1 has a stream delivered once all its data was acknowledged. |
| The envelope the twins miss is the opening, the one a real transport settles last: each HTTP server answers a RESULT through its exchange and settles it once the response is written, while a CHUNK goes to the outbox and settles at once, so the opening's refusal comes after every chunk settled and is dropped on every side; the twins refuse a non-last chunk, which the listed transports do not produce                              | Accepted: two twins join the chunk's on every side, `an opening refused after the last chunk went fails the answer` and `an opening that goes after the last chunk holds the answer until it went`; the same count covers both. On HTTP, every transfer's answer waits for its opening's response; its late refusal needs a peer that credits ahead of the opening, which every side lets in.                                                                                                                                            |
| The sentence belongs in 12.7, not 12.5, and cites 9.0 for a rule it does not state: 9.0 says reported, `debugging.md` 9.2 that the counts stay and the refusal is reported, and neither that the resolver's answer rejects; "settles" is a promise's word, where the spec answers, reports and drops                                                                                                                                           | In part: 12.7, in the spec's words — the resolver "told" its answer did not go (9.10), the refusal reported (9.0, `debugging.md` 9.2), a later one dropped in silence; 12.5 does not move. A paragraph after 12.7's list, not an item: the list's lead has each item end a transfer by a failure answered on its call id, and a transport's refusal answers nothing (14.5).                                                                                                                                                              |
| The twin's title, `a ready chunk refusal is observed before a later successful final chunk`, names the at-once order, while its bodies are the deferred one; a title that says the reverse of its body is what [0003](0003-one-word-one-meaning.md) forbids                                                                                                                                                                                    | Accepted: `a chunk refused after the last one went fails the answer` on all three, the Rust body as it is, the TypeScript and C# bodies refusing after the credit let every chunk go.                                                                                                                                                                                                                                                                                                                                                    |
| `impl From<Failure> for ResolverError` stays a trap once the variant is answered `PROCEDURE_FAILED`: `?` on a `Result<_, Failure>` converts silently into the outcome its doc warns against; nothing in the library builds the variant, and its one difference from `Other` is the report's type                                                                                                                                               | Accepted: no such variant. `ResolverError` keeps `Other` and `other()`, a `Failure` taken as any error, reported as `RouterError::Failure` by `reported_error_of`'s downcast; an admission's error reported the same way. The TypeScript and C# sides have no such type for a resolver ([0047](0047-every-side-shows-one-public-surface.md)). A 0.y break.                                                                                                                                                                               |
| The clamp blesses an opening 12.3 refuses, and the twin asks for more than the spec: for `abc` and an opening of 3, 4 or `MAX` it expects an opening of all three bytes, which a receiver refuses `CHUNK_INVALID`, for an input no placement makes (22,416 transfers swept, none out of bounds); Rust's `min` is the price of its slicing lint, not a behaviour                                                                                | Accepted: no twin holds the clamp, and no source changes on TypeScript or C#; Rust's `min` stays, named by no twin. The rule lives in the placement, held by a twin there on every side: `opens every transfer with one byte of its payload at least, and leaves one at least past its opening` (spec 12.3).                                                                                                                                                                                                                             |
| The branch the draft ships on is merged into `develop`; the implementing stage would check out a branch gone or behind. And row 3's "every later call waiting for good" overstates: each call's own signal ends its wait (spec 13.9.7), what is stuck for good is the issuer                                                                                                                                                                   | Accepted: the change is made on a tree that holds every line the design names, the six rows together; the wording says the issuer stuck for good, each call's wait ended by its own signal.                                                                                                                                                                                                                                                                                                                                              |

### On the converse twins' fourteen divergences

These are the fourteen behaviours the twins of the Rust side's own tests found apart, with the MQTT 5
adapter's unsettled count:

- a hook that throws, and two resolvers that fail;
- a session's stale timer, and an in-memory reconnection cancelled by its first message;
- a 64-bit length's top bit, a provider asked within its call, and a held request answered before
  its hand-on;
- an idle HTTP/2 session, and a close's reason that is no UTF-8;
- a raw event's base64, a gateway started after its dispose, and a `content-length` over HTTP/2.

Each part's own text is in the spec (9.5, 15.2, 15.3, 15.12, 15.13 and 15.26), in
[0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md), in
[0056](0056-a-websocket-server-holds-a-message-partway-to-a-budget-and-a-rate-and-every-side-reads-its-frames-at-their-heads.md),
and in the rows of [the support matrix](../support.md).

| Objection                                                                                                                                                                                                                                                                                                                                                                                                                           | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The Rust settle that lowers the unsettled count itself, after checking an atomic link serial beside it, splits one owner turn in two: a retire and a new link's message between them have the late decrement lower the new link's count, saturation or not, and the callers write state the owner's comment says they only read                                                                                                     | Accepted: the decrement stays on the owner, with the PUBACK it goes with. The count's doc comment says, on every side, that it falls as its acknowledgement goes, which may be a turn after its settle, and every twin reads it once the broker holds the PUBACK or waits for it. A read in the settle's own turn, 0 on TypeScript and C# and 1 on Rust, is a platform row of the support matrix. One lock over the serial and the count is sound but leaves the owner model for a gauge, and counts settles where the doc comment counts acknowledgements                                 |
| Ending an HTTP/2 session with no request head within `headersTimeout` by a 15.12 MUST comes before its proof. Kestrel's `KeepAliveTimeout` already ends the silent, the preface-only and the idle sessions, but a PING keeps them, where the Rust timer resets on heads alone. That limit is also C#'s HTTP/1.1 idle close, in the same row as Node's 5 s and Rust's `headersTimeout`. The TypeScript probe never closed its socket | Accepted: the bound comes with its proof. 15.12 states one idle bound over HTTP/1.1 and HTTP/2 alike, a pinging session among them, and [0033](0033-a-side-bounds-what-a-peer-holds-of-it.md)'s section "On an idle socket's close" holds it; the row, `An idle socket's close`, stays a platform one for each platform's timers and bytes, and its twins run on every side                                                                                                                                                                                                                |
| The C# twin of a provider deferred past `connect` is a race: after `Task.Yield` the pool ran the provider before the caller's next read in about one round in two hundred. A multi-thread Rust runtime cannot promise "after it returns" either. The change overturns a declared row and leaves the same inline call in C#'s broker adapters                                                                                        | Accepted: the title and 15.2 say "outside the call, never within it", and each twin marks the calling thread around the call: a thread-local on C# and Rust, Rust's twin on a multi-thread runtime. The row's C# and Rust cells say where the provider's synchronous prefix runs. The MQTT 5 and AMQP 1.0 password providers take the same rule in 15.26, C#'s `BrokerPasswords.Called` deferred, with their twins. The ground is parity, two sides deferring and the third able to; no outside guidance is claimed                                                                        |
| A new record stating that a side runs its application's code for a call after the call that gives it bundles three rules no side keeps whole: a hook's throw contained, a synchronous throw taken as a rejection, a provider deferred. The TypeScript side's call-id hook runs within its `request`                                                                                                                                 | Accepted: no new record. The cancel goes into 0044 beside a hook's panic, the resolver's throw into 9.5, the providers' deferral into 15.2 and 15.26                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| The C# gateway checks its disposal only as a start begins: a dispose during the bind finds nothing listening, then the start listens. Two starts at once both listen, with no twin anywhere. The sides judge a second start's address and its "listens once" in opposite orders                                                                                                                                                     | In part: the window closes, by a stop or a dispose that waits for the start under way, on C# and TypeScript, whose bind can be overtaken too, and on Rust by a lock its start and its stop share, since its start lets go of its state between its judging and its bind. A start that throws after its bind would give an outcome Rust, which binds as its start is made, cannot. Every side gives the overtaken start its address, then listens on none. Three twins join every side: that one, two starts at once, and one order of refusals: disposed, the address, then "listens once" |
| After the change, a hand-off hook that throws on `true` has its call cancelled, but a transport that refuses the send afterwards still has the TypeScript and C# routers tell the same hook `false`, where the Rust side's `forget` finds nothing and tells none. The 9.1 sentence names as the application's code hooks Bead's own layers give                                                                                     | Accepted: a hook is told `false` only while its call is still pending, on every side, and the twins play that sequence. The hooks stay out of 9.1: they are members of the surface, which the twins and 0044 hold, and 10.1 already binds the cancel                                                                                                                                                                                                                                                                                                                                       |
| The C# test the draft counts as a pause opens its window by a seam on another thread. Moving it out of the row of the HTTP transport's races between threads leaves that row with no C# test of the race, and no C# test plays the pause                                                                                                                                                                                            | Accepted: the seam test stays in the row, retitled for its thread, with a row of `tools/twins.tsv`. A C# test under the shared title plays the pause, as the Rust one does                                                                                                                                                                                                                                                                                                                                                                                                                 |
| The 15.13 sentence that hands on what a server sent as it drew a connection before its connect settles is false while its router paused the connection, on every side. Awaiting the posted turn on every open costs each gateway exchange a thread-pool hop                                                                                                                                                                         | Accepted: the sentence excepts a paused connection, which holds what came (15.12). The C# connect awaits that turn only when something came before its open, counted as its delivery is posted, since what came is listed only in the posted turns                                                                                                                                                                                                                                                                                                                                         |
| Splitting a raw event's two details on the WHATWG forgiving-base64 decode makes a browser's decoder the rule, a third hand-written predicate, and a split no spec line states                                                                                                                                                                                                                                                       | Accepted: one detail, `an HTTP raw event holds standard padded base64`, for any string that is not RFC 4648's padded form. The predicate goes from Rust and TypeScript, C# replaces its generic catch, and `"%%"` takes that detail on every side                                                                                                                                                                                                                                                                                                                                          |
| The list of the Rust side's own tests in the support matrix keeps the stale-timer test after its twins land, and already names two disposal tests twinned on both other sides. A TypeScript twin cannot show the race                                                                                                                                                                                                               | Accepted: the three names leave the list, and the rest of the list is pruned as an item of its own. The TypeScript twin holds the order, its comment saying a cleared timer never runs                                                                                                                                                                                                                                                                                                                                                                                                     |
| Retitling the skipped C# twin for .NET's 1002 makes a third C# test of the same close, where the draft deletes duplicates for the gateway's `content-length`                                                                                                                                                                                                                                                                        | Accepted: its whole-message vector, its unclean close and its nothing handed on join the C# test that holds the 1002, retitled, and the skipped twin goes                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| The top bit judged at the third byte adds no liveness: a peer that stops at `82 ff 00` is held alike on every side. A synchronous throw reported a job later holds 9.0's "the turn that raised it" only by redefining "raised"                                                                                                                                                                                                      | Accepted: T1 rests on agreement on the byte, which 0056's "at the byte that draws it" already asks. 9.0 is not reworded and no claim is made on it; 9.5 states a resolver's failure reported in a later turn than its call                                                                                                                                                                                                                                                                                                                                                                 |

### On the header refusals' details

The detail of each header refusal at step 7, held inline by the generator.

| Objection                                                                                                                                                                                                                                                                     | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two of the 37 details contradict themselves: "is 12 bytes, not 12 of 10" and "is 16 bytes, not 16 of 14" name the length check, which holds, while the fault is that the header runs past its message. One condition on every side words both of 4.3's checks as the length's | Accepted: 4.3's run past is a check of its own on every side (spec.md:232-233 at 88356a72), worded as the credential branch words it, and the two vectors pin those words, citing 5.2, whose detail "says which check failed" (spec.md:297 at 88356a72)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A table keyed by name and applied in a post-pass drops a detail and its 5.2 with every gate green when a vector is renamed or added. Every player skips a detail a vector lacks                                                                                               | Accepted: the details sit inline, and the two comprehensions compute theirs (twelve names, not eight). The generator asserts that every `ENVELOPE_MALFORMED` header refusal whose clauses do not cite 5.1.5 carries a detail. A detail set to `None` stops the generator. No player changes. The players do not tell the steps apart, so a rule on their side would be three copies of a clause parse                                                                                                                                                                                                                                                                        |
| The run past is worded two ways, and the plain wording, the credential branch's, has no vector or test on any side                                                                                                                                                            | Accepted: the vector "a credential header running past the message" pins "a 0x10 header of 20 bytes runs past its message of 16", so both branches of 4.3's check are pinned in one wording                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| The CHANGELOG line names neither the file, its group, 5.2 nor 7.6. Its count goes stale. A blank line after it makes the list loose, where no other entry has one                                                                                                             | In part: the line names `spec/vectors.json`'s `headerRefusals`, 5.2 and 7.6, carries no count, and has no blank line after it, since CommonMark 0.31.2 §5.3 makes one blank line loosen the whole list. Refused: "no other entry has one". Six items of Unreleased's Fixed are separated by blank lines (CHANGELOG.md:233-248 at 39184ee5)                                                                                                                                                                                                                                                                                                                                   |
| "an offset of 2^53", "a chunk on call 0" and "PACED on a chunk" end at their header, so they also fail 6.3. 5.2 leaves the choice of which failing check to name to the reader                                                                                                | In part: the bytes are right, and 5.1 puts "Everything else" under step 7 (spec.md:292), so a reader of the whole envelope could read 6.3 there. One byte after each chunk's header makes each vector fail one check under either reading, and the details stay as they are. It is ahead, with "the kept bit 0x01 on a chunk" and "a credential on a chunk", which have the same shape. Refused: that these pins are shown to bind a conforming reader wrongly. The file does not read 6.3 as a check of step 7: its 6.3 and 6.4 `envelopeRefusals` carry details and cite no 5.2, since `step_seven` runs on `headerRefusals` alone (make_vectors.py:1181-1182 at 39184ee5) |
| The four failure vectors this change pins end at their header, so they also fail 7.2's 4 bytes at least                                                                                                                                                                       | In part: the bytes are right, and 7.2 says "A reader MUST refuse fewer than 4 bytes". A 4-byte record after each failure's header makes each vector fail one check under either reading, and it is ahead, with the chunks' byte and with the failure vectors pinned before. Refused: that the pins are shown wrong. The file reads a failure's record apart from step 7: `step_seven` cites 5.2 on `headerRefusals` alone (make_vectors.py:1181-1182 at 39184ee5), and `failureRefusals` carry no 5.2                                                                                                                                                                        |
| Every side writes lower-case hexadecimal where 2.3 gives "0xA1". Pinning the refusals still without a detail, as measured, would freeze lower case. The pins leave a gap open between step 5 and step 7                                                                       | In part: the case and the remaining pins are ahead. The case is decided first, then the five header refusals and the six prefix refusals are pinned, and then the schema requires `detail` in `headerRefusals`. No detail pinned so far holds a letter digit. Refused: the gap at step 5. 5.2 governs step 7 alone ("Within step 7 every check refuses with the same code", spec.md:295), and step 5 is one check (spec.md:290)                                                                                                                                                                                                                                              |
| "a total is below 2⁵³" uses another name than 1.2's "a transfer's total". Once pinned, a rename touches three readers and a vector                                                                                                                                            | Accepted: every side writes "a transfer's total is below 2⁵³", and its vector pins it, as 7.6 asks (spec.md:345-347 at 88356a72)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

What this round keeps ahead of the header refusals' details: one byte after each chunk's header and
a record after each failure's, so that each vector fails one check alone; the case of a detail's
hexadecimal decided, then the remaining header and prefix refusals pinned, and `detail` required in
`headerRefusals`.

### On a header that runs past its message

4.3's run past is a check of its own on every side, and three vectors pin its words. Lines are those
of 88356a72.

| Objection                                                                                                                                                                                                                                                                                                                                                        | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The draft writes the precedence into 4.3 and 5.2, which neither the previous round nor this record asked for, and reverses 5.2's freedom for one pair of checks. No vector tells the two orders apart, twin tests bind three sides and no fourth, the order stays partial against a flag's check, and run past first drops a number from a double fault's detail | Accepted: `spec.md` and `units.txt` stay as they read. The hoist is every side's shared implementation, and the three single-fault vectors are pinned. No double fault is pinned and no twin test holds one: 5.2 leaves that choice to the reader (spec.md:297-299), and the file pins an order only where the spec states one (make_vectors.py:181-183 cites 5.1, :277-278 cites 4.4). 5.2's freedom was chosen on purpose (b5ada60e, "5.2 leaves step 7's order to the reader"), and ordering one pair would leave the rest free. The run past still comes first on every side, because the credential branch must make it before it reads its block's head |
| The draft's 4.3 binds the run past to "a header", which a reader can take for the header 4.3 defines, to the end of its `CREDENTIAL` block's padding. Two pinned vectors then run past their message, and a fourth reader that checks that first fails their pins                                                                                                | Accepted: 4.3 stays as it reads, its subject "The header's length, byte 3 times 4" (spec.md:232-233). Every side compares that stated length with the message, and the three descriptions of the check say "a length, byte 3 times 4, that runs past the message"                                                                                                                                                                                                                                                                                                                                                                                             |
| The new vector moves every side's envelope fuzz pins, 289 seeds and two digests in eleven literals over four files, and `spec/check.py`'s counts in `docs/support.md` and `README.md`                                                                                                                                                                            | Accepted: the change carries the eleven literals (290 seeds, `3d82fb38…`, `76eaf1d7…`), `docs/support.md:223`'s three counts and `README.md:227`'s. Its gates run every side's envelope fuzz test and `tools/__tests__/fuzz.test.mjs`. The page's vector count, which `site/build.mjs` computes from the file, is rebuilt in both languages                                                                                                                                                                                                                                                                                                                   |
| Two vectors with a `CREDENTIAL` block are named for running past the message, and "a JWT running past the message" pins the length check: its stated header and its message are both 24 bytes, its block's head asks for 116                                                                                                                                     | Accepted: it is named "a JWT running past the header's length and the message", beside "a JWT running past the header's length, within the message". Its bytes, its detail and the fuzz seeds stay                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| "Non-breaking" says nothing of the spec's own version. Two new pins and a reworded one are expectations changed, which moves the spec's minor by 0008                                                                                                                                                                                                            | Accepted: the change moves the spec by its minor (0008:39-41, spec.md:121-122). `tools/check-versions.mjs` does not force that move, since `detail` is already a key, so the release that carries it runs prepare with `--spec minor`. The libraries move by their patch: no call, byte or API changes (0008:76-78), and a requester acts on the code alone (spec.md:340-341)                                                                                                                                                                                                                                                                                 |
| The change names no CHANGELOG item and no record: the 0.18.0 item's exception ends, and this record keeps the split, the credential vector and the rename ahead                                                                                                                                                                                                  | In part: Unreleased gains its items, and the 0.18.0 item stays as shipped. This table joins the record, and the previous round's answers and its closing paragraph say what holds. Refused: one Changed item for all of it. The run-past details named a length check that holds, against 5.2's "says which check failed" (spec.md:297), so that item goes under Fixed, as Keep a Changelog 1.1.0 files a bug fix. The total's words and the JWT vector's name go under Changed                                                                                                                                                                               |
| "a total" is the spec's term too, in 12.3 (spec.md:747), and every side's budget detail says "a total of … waited … milliseconds". A rename grounded on the term reaches them                                                                                                                                                                                    | Accepted: the rename rewords one detail, after 1.2's list beside "a chunk's offset" and "a credit's end" (spec.md:145), which the other two 2⁵³ details already follow. The term stays, and the budget details keep "a total of …"                                                                                                                                                                                                                                                                                                                                                                                                                            |
| TypeScript's `readHeader` description lists a length that is not its blocks' and nothing for a header past its message, which becomes a check of its own                                                                                                                                                                                                         | Accepted: its list gains "a length that runs past the message" before the length against the blocks. C#'s `ReadHeader` and Rust's `read_header` list no check and stay                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

A second round, the last, met the revision. Its eight objections were each checked by a probe on a
copy of the tree or by reading the three sides: all eight accepted. Two answers of the first round,
the first and the sixth, and its lead are revised below. The change lands as three commits, the
CHANGELOG and the subsection's opening lead claim no order between the run past and the length, and
the kept bit's three vectors are kept ahead.

| Objection                                                                                                                                                                                                                                                                                                                                                     | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The first answer refuses a double-fault vector because the file pins an order only where the spec states one. No side gives the kept bit 0x01 any bytes, so its three vectors on a request, a result and a failure fail their length too, and the file pins them to the flag: with the flag checked after the length, exactly those three details move        | Accepted; revises round 1's first answer. The file pins an order where the spec states one (5.1, 4.4) or where one check cannot be judged before another: a credential's head, and a kept bit's block, which 4.1 gives no length ("0x01 is kept for a block to come", spec.md:215). No double fault of the run past and the length is pinned, since both are judged from byte 3, the kind and the flags. 4.1 does not say in words that a kept bit leaves the length unjudged, so the three vectors failing their flag alone are ahead, with the chunks' byte                                                                                             |
| The fix commit leaves this record and the decisions index calling ahead what it lands, and its `fix` type covers two renames its own CHANGELOG files under Changed. Conventional Commits' FAQ: "Go back and make multiple commits whenever possible"                                                                                                          | Accepted: three commits, each tree true. A `refactor` commit carries the two renames, their Changed items and the answer on "a transfer's total"; Angular, whose types `tools/check-commits.mjs` takes, defines it as "A code change that neither fixes a bug nor adds a feature". A `fix` commit carries the run past, the new vector, the fuzz pins, the counts and the page, the Fixed and Added items, the previous round's answers that called them ahead and the decisions index. A `docs(decisions)` commit adds these two tables. The renames' tree is checked on its own, on every side. The record counts one table a round, so it reads twelve |
| The CHANGELOG, the lead and the first answer state that the run past comes before the length on every side, though nothing holds that order: without a credential no byte is read before the length, and a length-first split passes all three pins. "They bind three sides and no fourth" misreads a twin, which `tools/check-twins.mjs` plays on every side | Accepted; revises round 1's first answer and its lead. The CHANGELOG and the lead say "a check of its own" and nothing of the order. Every side makes the run past first: by need where it reads a credential's head, and by choice without one, so that both branches keep one order. 5.2 leaves that choice to the reader (spec.md:297-299). No twin holds it, as none holds the flag against the run past: the files give no words for a double fault, and no public text claims the order                                                                                                                                                             |
| The credential vector pins words every side already wrote, a vector added for what the spec already requires (0008:41-42), which the release that first pinned step 7's details filed under Added. The Fixed item hangs three clauses on one verb                                                                                                             | Accepted; revises round 1's sixth answer. The new vector has an Added item. The Fixed item names the two run-past vectors, in sentences that each say one thing, and the renames keep their Changed items                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| The first answer cites make_vectors.py:277-278 for 4.4's order, which the fix commit moves to :279-280, and spec.md:747 moves if another branch merges first                                                                                                                                                                                                  | Accepted: both tables' lines are those of 88356a72, as this record ties a line to its commit elsewhere ("make_vectors.py:1181-1182 at 39184ee5")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| "The fuzz pins hold for this position only": every side orders its fuzz seeds by SHA-1, and with the vector moved elsewhere the same 290 seeds and digests pass                                                                                                                                                                                               | Accepted: nothing ties the pins to the vector's place. It sits after the two run-past vectors, whose check it shares                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| The Rust literal "a transfer's total is below 2⁵³" passes 100 columns, and `cargo fmt --all -- --check` fails on the line as written                                                                                                                                                                                                                          | Accepted: the Rust side writes rustfmt's four-line form, and its stage runs `cargo fmt --all` before the check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Three branches not yet merged add their own `### Changed` to Unreleased, and two change `site/dist/index.html`                                                                                                                                                                                                                                                | Accepted: the items go under `### Changed`, created between Added and Removed only if it is absent, and `site/dist/` is built again on the tree that merges, which `site/check.mjs` holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

What these rounds keep ahead: the vectors of the kept bit 0x01 on a request, a result and a
failure, made to fail their flag alone, with one byte after each chunk's header.
