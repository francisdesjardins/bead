# Bead, on the C# side

Bead is a binary wire protocol: the envelopes of a request, its result or failure, the notifications
of a subscription and the commands a server sends back, written at fixed offsets. This solution is
its C# implementation, at behavioural parity with the TypeScript side: the same behaviour, played
from the same conformance files in [`spec/`](../../spec/), which the Rust side plays as far as it
reaches, and proven against the TypeScript and Rust sides in the interop. The rules its code keeps
— interfaces and composition, every body a block, two parameters then an options record, every
warning an error, one serial scheduler a router, and how the surface maps in .NET's terms — are
[decision 0007](../../docs/decisions/0007-csharp-interfaces-blocks-two-parameters-no-warning.md)'s.

## Install

Download the release's eight `.nupkg` files into one folder. The application's `nuget.config` maps
every `FrancisDesjardins.Bead.*` package to that folder alone, and every other package to nuget.org,
by a package source mapping. Choose the `FrancisDesjardins.Bead.*` packages the application calls,
pinned to the release's version. [Installing Bead](../../docs/guides/installing.md#c) gives the
`nuget.config`, the commands, and the sums and attestation checks. The packages target .NET 10.

## Build and test

The .NET 10 SDK, as `global.json` pins it, that one and no later, a new one coming by Dependabot's
pull request, with the test runner, Microsoft.Testing.Platform. From this folder:

```sh
dotnet format Bead.slnx --verify-no-changes --exclude ../../builder/test/golden/csharp interop/Bead.Interop/Generated tests/Bead.Protobuf.Tests/Generated
dotnet build Bead.slnx
dotnet test --solution Bead.slnx
```

`dotnet format` leaves the generated code to its generator. `dotnet build` builds every project,
the builder's C# goldens among them, which `dotnet test` does not: it builds the test projects
alone. Each `src` project's public surface, its members included, is pinned to its
`PublicAPI.Shipped.txt`, what the last release shipped, and its `PublicAPI.Unshipped.txt`, what
changed since: the build fails on a public symbol neither lists (RS0016) and on one listed that is
gone (RS0017), so a change of the surface writes its line in `PublicAPI.Unshipped.txt`, `*REMOVED*`
before a symbol it takes away, and `tools/release.mjs prepare` moves them into
`PublicAPI.Shipped.txt` (decision 0006). With `CI=true`, a restore that would change a
`packages.lock.json` fails. The interop against the TypeScript server needs that side installed;
with `BEAD_INTEROP_REQUIRED=1`, an interop that would skip fails instead. The one against the Rust
server, of the trait `server=Rust`, runs where `BEAD_INTEROP_RUST_SERVER` names its binary, and
skips or fails alike where it names none.

What plays against a real broker of MQTT 5 — the cases over MQTT 5, the adapter's link over a
WebSocket, the interop over MQTT 5 — needs one given by `BEAD_MQTT_URL`, and is skipped, saying so,
where none is; `BEAD_MQTT_REQUIRED=1` fails it instead. [`tools/mqtt-broker.mjs`](../../tools/mqtt-broker.mjs)
starts a Mosquitto of the run's own, under Docker or a native one, with a password drawn for the
run, and stops it whatever the command's end:

```sh
node ../../tools/mqtt-broker.mjs run -- dotnet test --project tests/Bead.Transport.Mqtt.Tests
node ../../tools/mqtt-broker.mjs run -- dotnet test --project tests/Bead.Interop.Tests --filter-trait "transport=MQTT"
```

What plays against a RabbitMQ 4, AMQP 1.0's broker — the cases over AMQP 1.0, what of its adapter
only a real broker shows, the interop over AMQP 1.0 — needs one given by `BEAD_AMQP_URL` alike,
`BEAD_AMQP_REQUIRED=1` failing it where none is. [`tools/amqp-broker.mjs`](../../tools/amqp-broker.mjs)
starts a RabbitMQ of the run's own under Docker, its exchange, its names' queues and its
permissions provisioned, its `heartbeat` lowered to 10 s:

```sh
node ../../tools/amqp-broker.mjs run -- dotnet test --project tests/Bead.Transport.Amqp.Tests
node ../../tools/amqp-broker.mjs run -- dotnet test --project tests/Bead.Interop.Tests --filter-trait "transport=AMQP"
```

## Layout

One solution, `Bead.slnx`:

```
src/
  Bead.Core/                    the codec, the router's core, both sides' routers, the service,
                                session and notification managers, the relay, the server over
                                them, the service layer a service is served and called through,
                                the in-memory transport, the joined server transport, and a
                                broker's core over an in-memory broker
  Bead.Protobuf/                the runtime codec of a proto message, which a generated binding
                                names: its records checked against its descriptor before
                                Google.Protobuf reads them, its required fields judged both ways,
                                its writer bounded as its reader is;
                                and what the validators beadc generates are made of: Bead.Core
                                references no Google.Protobuf
  Bead.Transport.WebSockets/    the server on Kestrel and the client on ClientWebSocket, one
                                connection class for both
  Bead.Transport.Http/          the server on Kestrel and the client on HttpClient
  Bead.Transport.Mqtt/          a broker's adapter over MQTTnet, MQTT 5's binding (spec 15.25 to
                                15.31, decision 0041)
  Bead.Transport.Amqp/          a broker's adapter over AMQPNetLite, AMQP 1.0's binding on
                                RabbitMQ 4 (spec 15.32 to 15.38, decision 0043)
  Bead.Transcoding/             the transcoding layer, pure, no socket: a route table's types, its
                                templates matched raw, a request bound from its route, Bead's own
                                mapping of protobuf's JSON over a message's descriptor, a
                                failure's problem and a stream's events
  Bead.Transcoding.Http/        the gateway on Kestrel, which answers a service's procedures as
                                HTTP routes, one more client of the application's server
  BannedSymbols.txt             what the banned-API analyzer refuses: the clock is given
  Directory.Build.props         the public-API analyzer over each project here, whose surface is
                                its PublicAPI.Shipped.txt and PublicAPI.Unshipped.txt, and
                                Bead.Analyzers
interop/
  Bead.Interop/                 the interop service, which every side serves alike
    Generated/                  its server and client, what beadc generates from the interop's
                                blueprint
    InteropHandlers.cs          its resolvers, written
    InteropCredentials.cs       its credentials: the key set and the verifier
  BannedSymbols.txt             what the banned-API analyzer refuses there: the service manager and
                                its two interfaces, called through the generated server and client
  Bead.Interop.Server/          its server, which the TypeScript and Rust sides' interop and the
                                TypeScript side's page of another origin call
tests/
  Bead.*.Tests/                 a project's tests, beside it by name
  Bead.Goldens/                 the builder's C# goldens, builder/test/golden/csharp, compiled
                                under this side's rules as a consumer compiles them
  Shared/                       what several test projects link: the test clock, the durations'
                                helper, the JSON payloads, the addresses a server listens on, the
                                seeded mutations of the conformance files' bytes, and what a
                                broker's parcel reader and writer hold, which Bead.Fuzz links too
tools/
  Bead.Analyzers/               the house rules the compiler does not have: BEAD001, no
                                null-forgiving operator in src (decision 0007)
  Bead.Benchmarks/              the bench, outside the solution: the seven layers on the loopback,
                                in the TypeScript bench's units (README, Measurement); CI's dotnet
                                job builds it in Release
  Bead.Fuzz/                    the fuzz targets, the TypeScript side's one for one, which
                                tools/fuzz.mjs runs under libFuzzer (README, Fuzzing)
  Bead.ProtobufConformance/     protobuf's conformance testee, outside the solution: its
                                Generated/ is what tools/protobuf-conformance.mjs generates at run
                                time; failing.txt, its failure list (decision 0028)
  Bead.ProtovalidateDifferential/
                                the protovalidate differential's testee, outside the solution: its
                                Generated/ is what tools/protovalidate-differential.mjs generates
                                at run time (decision 0035)
```

A transport that needs a framework has a project of its own. Each transport server over HTTP or a
WebSocket is a Kestrel application of its own: one port for both comes from a proxy in front, never
from a server they share. The in-memory transport needs none, and lives in `Bead.Core`:
`MemoryTransportClient` and `MemoryTransportServer`, two routers of one process, each envelope
copied and handed on in a later turn, a credential and the client's address beside each request
(spec 15.13). One server takes its connections from several transports through
`JoinedServerTransport`, each handle its own transport's, two of one type refused (spec 15.14): an
in-memory transport beside a WebSocket one, say, its service offered once.

Each server transport takes the procedures it is given, `Procedures`, by their addresses (spec
9.11, decision 0048): a request to any other that names no destination is answered as one to no
resolver, `SERVICE_UNKNOWN` or `PROCEDURE_UNKNOWN`, before its credential, its admission and its
payload, and counts under its procedure's series. None given, it takes every procedure; empty,
none; an address of service 0 or of procedure 0 is refused as the transport is built, and one named
twice is one (spec 9.12). A broker's server transport also takes `ProceduresByName`, a name it
serves to its own list, in place of `Procedures` for a connection its OPEN reached by that name. A
join asks the transport that drew each connection, so two transports of one type that take
different procedures, which a join does not take, are two servers. beadc writes the lists an
output's `server.transports` names in `BeadServed.cs`, `ServedProcedures`, one property per key:

```csharp
await using var admin = new WebSocketTransportServer(new WebSocketTransportServerOptions { Procedures = ServedProcedures.Admin });
```

A broker's core lives in `Bead.Core` too, needing no framework (spec 15.16 to 15.24, decisions 0038
to 0040): a broker is a transport, and Bead is never a network of its own. A `BrokerParticipant` is
one link of a side to its broker, through an `IBrokerAdapter` of that broker's client, its id the
identity the broker authenticates the link by and its inbox, `bead/i/<id>`, every parcel of its
connections' topic. `participant.Server(new BrokerTransportServerOptions { Names = ["interop"] })`
serves names, alone or, with `IsInGroup`, in a group its broker places each OPEN with;
`participant.Client()` holds one connection at a time, `Connect(new
BrokerTransportClientConnectOptions { Server = "interop" })` opening it through a name.

```csharp
var broker = new MemoryBroker();
await using var serving = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
await using var calling = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }));
await using var transport = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });
var client = calling.Client();

await transport.Start();
await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop" });
```

A connection is placed once, at its open, and named by both its ends: the client's OPEN to the name,
the ACCEPT its server answers to the client's inbox, and the client's PING naming both halves, the
third leg, which draws the server's handle, `type=BROKER;participant=<id>;ordinal=n`. A REFUSE, or a
broker that says nothing serves the name, fails the connect with a `ConnectException` whose
`InnerException` is a `BrokerRefusedException`, its `Refusal` naming the status and the reason.
Each parcel is numbered, a copy dropped before the router and a gap the connection's loss; an
envelope past the peer's receive bound goes in parts under `MaximumEnvelopePartsBytes`,
`HeldBytesBudget` and the body's rate; `Heartbeat.cs` pings a silent connection on
`TimeProvider.System`'s timer, as the TypeScript side's heartbeat does on its platform's; a
request's credential crosses in its DATA, toward the server alone. Every link is a new incarnation
that keeps no broker session, its connections lost with it and its peers reset once it is back.
A link another of its id takes over (the adapter's `Down` telling `BrokerDown.IsTakenOver`) closes
each connection alike, is reported, and connects no more until the application starts its
participant again, or a server's transport over it: two holders of one id never take each other
over without end. Any other link lost connects anew as its `Reconnect` says, a transport client's
`TransportClientReconnectOptions`, its attempts without end unless it bounds them, or stays down
where `Reconnects` is false; a fixed delay out of bounds is refused as it is built. Its
reconnection ends by its attempts, its token or, at once, its stop, reported through `Error`, what
ended it the inner exception, the stop inside where it was the stop, and its next start or connect
links it anew. A participant's `Stop` ends its link in place: each connection closed with a CLOSE
of 1001, which its adapter's stop sends before its link ends, so no will goes, and what is under way
ends with it, a connect stopped as it connected, a reconnection cancelled; once it settled, its
start, a server's start over it, or a connect or reconnect over it links it anew as another
incarnation, its transports kept, each peer whose CLOSE its broker did not take reset. A start
while it stops is an `InvalidOperationException`. Its `DisposeAsync` is final: its start, or a
connect, reconnect or server's start over it, made after it, is refused as a misuse, an
`ObjectDisposedException`, before anything moves; a server transport's and an adapter's dispose is
final alike, a start after it an `ObjectDisposedException`. An OPEN lives in
its broker its connect's time left, and a DATA that carries a credential twice the heartbeat, where
the adapter offers a message's life. While its link is up, a server transport waits for the broker
to acknowledge each subscription at start and each release at stop. Its start fails if a
subscription is refused. Its stop refuses any OPEN it still holds with 503 `busy`. The `names`
gauge counts each name from its subscription acknowledgement to its release acknowledgement.
If the link is lost or the participant stops, a pending start can settle with a name still wanted
for the next link, and a pending stop can settle without a release acknowledgement.

`MemoryBroker` offers every capability an adapter may, and copies, holds, drops and redelivers a
message as a test asks (`Fault`), bounds each subscriber's queue, and loses a link
with its will (`Lose`) or has it taken over (`TakeOver`). Its adapters, as every adapter does,
refuse as they are asked a publication or a subscription to a topic that is not of tokens (spec
15.24). The broker cases of
[`spec/transports.json`](../../spec/transports.json), in both roles, play over it in
`BrokerTransportsTests`, and the conversations through a broker pair. `BrokerCasePlayer` plays them,
over whatever broker it is given.

A participant traces its parcels (debugging 13) while anyone listens, `IsDebugging`:
`participant.Debug += (debugEvent) => …` hears each `ParticipantDebugEvent` — a parcel as it goes
out and once judged in, with its `ParcelVerdict`; its link's transitions; a name held or let go; and
its reports — never a parcel's carried bytes, a credential or the acceptor's half. Each is told
synchronously on the participant's own serial scheduler, in its order, and a listener's throw goes
to its `Error`, the listeners after it called all the same. Its levels are told by no event:
`Gauges()`, `IsLinked`, `Names` and `Incarnation` are read when asked.

A binding to a real broker is a project of its own, beside its adapter. `Bead.Transport.Mqtt`'s
`MqttBrokerAdapter` links a participant to a broker of MQTT 5 over MQTTnet (spec 15.25 to 15.31,
decision 0041): `mqtt://`, `mqtts://`, or a WebSocket of subprotocol `mqtt`, `ws://` or `wss://`;
one network connection that keeps no session, its Client Identifier the participant's id,
authenticated by a `Password` under its id, as given or what its `PasswordProvider` hands at each
link's start, by a TLS client certificate (`Tls`, a `TlsOptions`), or with neither by its User Name alone; a
subscription of QoS 1 and Retain Handling 2 for each topic, a name in a group as its shared
subscription `$share/<name>/<root>/s/<name>`; each publication of QoS 1, or of QoS 0 where its
`Delivery` is `AtMostOnce`, counted to its byte by `MqttPackets` before it goes, one of QoS 1 held
to its CONNACK's Receive Maximum. A PUBACK of 0x10 means no subscriber. MQTTnet's packet inspector
reads each acknowledgement before it decodes it. A code of 0x80 or more refuses its request whether
or not its table names it. A code under 0x80 its table does not name, or a count of codes other
than one where one is required, makes the packet unreadable (spec 15.27 to 15.29). A PUBACK for an
incoming message goes once the core takes it. The participant's GONE is its Will.

The adapter's `MqttPacketGuard` checks each packet's Remaining Length against its
`MaximumPacketSize` before reading its body (spec 15.29,
[`docs/support.md`](../../docs/support.md), "Leveled down"). An unreadable acknowledgement or a
packet past that bound ends the MQTT link without an MQTT DISCONNECT. Read once a stop's DISCONNECT
is written, it is dropped and ends nothing. Over an open WebSocket that can still write, the adapter
starts or answers the closing handshake. The failed start or link loss is told at once. MQTTnet's automation is off: no reconnection, resubscription, offline queue
or alias, each incarnation a client of its own. Its handles' type is `MQTT`.

```csharp
await using var participant = new BrokerParticipant(new MqttBrokerAdapter(new MqttBrokerAdapterOptions
{
    Id = "server",
    Password = password,
    Uri = new Uri("mqtt://127.0.0.1:1883"),
}));
await using var transport = participant.Server(new BrokerTransportServerOptions { Names = ["interop"], IsInGroup = true });

await transport.Start();
```

A password is UTF-8 text, never empty and holding no NUL; the adapter is refused as it is built, an
`ArgumentException`, given one that is not, a password and a provider both, or either beside a
certificate, and its start fails on an answer that is not. A password or a provider is refused the
same way over `mqtt` or `ws` to a host off the loopback, judged as a client's URL is (spec 13.4),
unless `SecuredElsewhere` says that something the adapter cannot see secures its leg: TLS terminated
before its broker, or a tunnel or a network that keeps what crosses it confidential. That word adds
no TLS, and `IsSecure` stays as the URL says. A URL that holds user information, `mqtt://user@host`
say, is refused before its scheme is judged, in words that name nothing of it: the id is the
user, and the password its own. Its provider is asked with a token its
start's own token, its stop and its `ConnectTimeout` cancel, and that is cancelled once its start
ends, linked or not: an ask that outlives the `ConnectTimeout` fails that start, a
`TimeoutException`, and one a stop meets an `IOException`, whether or not it hears its token, a
later answer serving nothing; what it throws fails it, an `IOException` its cause. Its start waits
`ConnectTimeout`, 30 s by default, for its password, where it asks its provider, and its CONNACK;
a subscription waits for its SUBACK, past which it fails and its UNSUBSCRIBE goes, its link kept.

A stop sends what it was handed and one UNSUBSCRIBE per filter, then awaits the UNSUBACKs and the
settle of each message it handed on, all within one `ConnectTimeout` of its call. It then sends a
DISCONNECT of 0x00 and closes its connection, within another `ConnectTimeout`. Over TCP it ends its
writing and reads until its broker's end. Over a WebSocket it sends a close of 1000 and awaits its
broker's. Either wait lasts five seconds from the DISCONNECT at most. A message read or settled once
the DISCONNECT is asked is never acknowledged. A stop asked again settles with the one under way, as
a dispose does, and a start is refused until then (spec 15.26).

The options' string says whether a password or a provider is set, never its value.

Its link is established as a CONNACK of 0x00, Session Present 0 and a Maximum QoS that is not 0 is
read. A loss right behind it is told once as its `Down`, a DISCONNECT of 0x8E as its link taken
over, and its start succeeds all the same. A CONNACK of any other code fails its start, an
`IOException` naming it, `CONNACK 0x86` say, as does one of Session Present 1 or Maximum QoS 0. A
failed start sends no MQTT DISCONNECT. A stop that finds the MQTT link up can send its DISCONNECT
before the start settles. If an unreadable packet ends the link before a stop's DISCONNECT is
written, the stop settles without a down event (spec 15.26, 15.29). A subscription or a publication
its token gives up once what it asked may have gone, at either QoS, a publication at most once given
up before its packet is written among them, retires its link, so that nothing of it enters another:
what else its link was asked fails with an `IOException` saying that what it was asked was given up
once it may have gone. A publication that waits on its broker's Receive Maximum leaves unsent as its
token is cancelled, its link kept. A URI whose IPv6 address is followed by anything but its port,
`mqtt://[::1]junk:1884` say, is refused as the adapter is built, an `ArgumentException` (RFC 3986
§3.2.2).

`MqttBrokerAdapterTests` play its every packet against a scripted MQTT 5 peer, `MqttScript`, and
`MqttTransportsTests` the cases over MQTT 5 against the broker a run gives, each participant through
a relay of its own that a case's `lose` cuts.

An MQTT 5 adapter's id is a token of base64url's alphabet, 1 to 64 characters (spec 15.16), and its
Client Identifier whatever its URL's query names. It judges `KeepAlive`, `ConnectTimeout`, its id
and `MaximumPacketSize`, then its URL, `Tls`, authentication and password in the clear, in that
order (spec 15.26). Its URL opens with a scheme followed by `://`, holds no `\`, and names a
non-empty authority and a port of ASCII digits from 1 to 65,535, where one is given. An IPv6 literal
is followed by its port or nothing. The host it reads must be a host name (spec 13.4). No
construction refusal names anything of the URL or carries a parser's inner exception. Its options
print no user information, query or fragment of the URL.

`Bead.Transport.Amqp`'s `AmqpBrokerAdapter` links a participant to a RabbitMQ 4 over AMQP 1.0, on
AMQPNetLite (spec 15.32 to 15.38, decision 0043): `amqp://` or `amqps://`; one network connection
opened anew at each start, its container-id the participant's id, authenticated by SASL PLAIN under
its id, its `Password` as given or what its `PasswordProvider` hands at each link's start, or by
EXTERNAL under a TLS client certificate (`Tls`, a `TlsOptions`). It requires one of the two
mechanisms. Its SASL init names the host it read, without a domain's final dot or an IPv6 address's
brackets, under PLAIN and EXTERNAL, in the clear and under TLS. Its password is given, asked and
refused as an MQTT 5 link's is, over `amqp` to a host off the loopback unless `SecuredElsewhere` is
set. Its URL follows the same host-name rule. It refuses user information before judging the
scheme. Its start waits `ConnectTimeout` for its password, where it asks its provider, its
broker's OPEN and its sessions. A name's subscription waits as long for its session and its
ATTACH's answer. Past that wait it fails, its session ended and its link kept; its idle-time-out its `IdleTimeout`; its inbox an exclusive queue declared through
RabbitMQ's management on that connection, so that it ends with it, and deleted through it at a
stop once what it was handed went, the whole stop within its `ConnectTimeout` (`AmqpManagement`); a
session for
its inbox's receiver, one for each name, a name's queue its members compete on, and one for each of
its two senders, to inboxes and to names, each to the anonymous terminus, through the topic
exchange named the root; each publication one message of the profile `AmqpMessages` counts to its
byte, held to its sender's credit, `released` read as no subscriber; each message handed on before
its `accepted`, which goes once the core settled it, with one more credit, its inbox's
`LinkCredit` and a name's 1, so that the name's queue hands each member one OPEN at a time; a name
let go within its `ConnectTimeout`, what it handed on settled and its DETACH answered, or its link
lost; no receiver naming a max-message-size, a message past its `MaximumMessageSize` handed on as no parcel; a held
name's receiver its broker ends attached again once. AMQPNetLite's automation is off: it reconnects
nothing, and no message goes already written, its encoders' bytes held to the profile by
`amqpMessages`. Its handles' type is `AMQP`. `AmqpBrokerAdapterTests` and `AmqpManagementTests` play
its every frame against a scripted AMQP 1.0 peer, `AmqpScript`, and against the broker a run gives
what only it shows; `AmqpTransportsTests` the cases over AMQP 1.0.

An AMQP 1.0 adapter's id and URL take the same rules, its IPv6 guard among them. It judges
`IdleTimeout`, `ConnectTimeout`, `LinkCredit` and `MaximumMessageSize` before its id, then its URL,
`Tls`, authentication and password in the clear (spec 15.33). A `ws` or `wss` scheme is refused in
words that name why before the URL's form is judged.

### HTTP/JSON transcoding, a gateway

`HttpGateway`, in `Bead.Transcoding.Http`, answers a service's procedures as routes of HTTP
([`spec/transcoding.md`](../../spec/transcoding.md), decision 0037), beside the wire, never in its
place: each call goes through one more Bead client of the application's own server, across a
`MemoryTransportServer` that server joined beside its WebSocket or HTTP one, so it meets the same
router, admission, sessions and services, each offered once. It reads everything from the route
table beadc writes in an output with a `gateway`, `BeadHttp.cs`, whose `HttpRoutes.All`,
`OpenApiDocument` and `ProblemTypes` it is given; `Bead.Transcoding` is the layer it reads them
with.

```csharp
await using var memory = new MemoryTransportServer();
await using var server = new Server<string>(new JoinedServerTransport([memory, webSocket]));
await using var gateway = new HttpGateway(new HttpGatewayOptions
{
    Transport = memory,
    Routes = HttpRoutes.All,
    Document = HttpRoutes.OpenApiDocument.ToArray(),
    ProblemTypes = HttpRoutes.ProblemTypes,
});

await memory.Start();
await gateway.Start(new HttpGatewayStartOptions { Port = 8080 });
```

It routes, binds, reads and writes as the TypeScript side's gateway does, one form of every body on
every side, and its README says it whole: every procedure a client calls at `POST
/api/<Service>/<procedure>`, one marked `NO_SIDE_EFFECTS` at `GET` and `HEAD` there too where the
query carries its request, each `google.api.http` rule as written; Bead's own mapping of protobuf's
JSON, never `JsonParser` or `JsonFormatter`; failures as `application/problem+json`; notifications
as Server-Sent Events, paced by what the response takes, a `HEAD` that asks one answered as its
`GET` begins and ended at its head, its subscription with it. **The route is no guard**: a procedure
answers its default route whatever rules map it, and what guards it is its admission. Each exchange
draws one Bead connection, closed as its response ends, its client given the router limits
`HttpGatewayOptions.Limits` gives, judged as the gateway is built, before any option of its own,
and held to spec 12.2's floor for a JWT under `bearer-jwt`. It judges a request by the HTTP transport's own gates, a
navigation from another site taken only as a `GET` that no `object` or `embed` makes, from one
`HttpPolicy`, which `HttpTransportServerOptions.Policy` takes too; a member given in the policy and
beside it, at its default as at any value, is refused. It listens on its own port, or answers in the
application's own Kestrel pipeline, `endpoints.MapBeadGateway(gateway)`, its fallback endpoint; as
the fallback it runs after every middleware, so one that reads a body there leaves it buffered
(`EnableBuffering`), which the gateway reads from its start, or runs on the application's own paths
alone (`UseWhen`). A body read before it otherwise is answered 500 and reported on `Error`, never
called with what was left. Mounted, it keeps every gate of `transcoding.md` 10.1 from its step 2,
its problems, its pace and its bounds; its host owns what HTTP refuses of its own, its head's bounds
and timeouts, its socket's write deadline, a path its own router answers first, and whatever reads
the body before it. Mounting it in a host's framework, its lines held by tests, is a round of its
own, ahead (decision 0052). One origin for `/bead` and `/api/…` comes from a proxy in front. It
serves the document at `/openapi.json`, byte for byte, with its `etag`; Swagger UI is the
application's to serve.

Every body the gateway writes meets `MaximumUnsentBytes` and its send pace,
`MinimumSendBytesPerSecond` after `SendGracePeriod`: whole answers, problems, the document and
stream events. Whole bodies go in slices of at most 64 KiB, paced one slice at a time. A drop
reports the bound on `Error`, releases the exchange's place and socket, and cancels a stream's call.

The same `BeadHttp.cs` exports a client of each service, `<Service>HttpClient`, which calls its
gateway through an `HttpClient` (`transcoding.md` 12) and is disposed with `using`:
`new HelloHttpClient(uri, options)` takes the gateway's base URL, `http` or `https` with no
userinfo, query or fragment, whose path prefixes each route, and its options an `HttpCallerOptions`
of `Bead.Transcoding`, a `Handler`, a default `Authorization` and `MaximumBodyBytes`, 16,778,240 by
default. The caller checks the base URL's host as it is built (spec 13.4). It refuses a host it
cannot read or a reading outside a host name. Each procedure a client calls is a method,
`hello.SayHello(request, options)`, the TypeScript side's `hello.sayHello` in .NET's case, on its
default `POST` route alone, whatever rules map it. One that notifies is also `hello.SubscribeCountDown(request, options)`, an async
sequence of `HttpEvent`, its result first, `IsResult` and `Result`, then each `Notification`; ending
its enumeration releases its response. `HttpCallOptions` takes a `CancellationToken`, an
`Authorization` of its own and `WithoutAuthorization`, which presents none, its client's default
either. An authorization is held to the transport's check of a field value, an `ArgumentException`
otherwise, an empty one presenting none; one that would leave the machine in the clear fails
`DestinationUnreachable` before anything is encoded or sent, by spec 13.4's rule on a URL. The
handler the client makes follows no redirect, keeps no cookie and connects as RFC 8305 asks, through
`HappyEyeballs`, and is disposed with it; a `Handler` given is the application's, never disposed,
and one that would follow a redirect, an `HttpClientHandler` or a `SocketsHttpHandler` innermost of
the `DelegatingHandler`s given whose `AllowAutoRedirect` is true, is an `ArgumentException` as the
client is built, as the HTTP transport's client refuses one; a handler of another kind that
follows all the same is caught by its answer's `RequestMessage`, gone to another URL, and fails the
call, `DestinationLost`. A problem throws a `FailureException` of its code, its scope and its
detail, and so does the failure that ends a stream; a problem of the gateway's own, which carries
no code, is read by its `bead-refusal`, then by its status, and a status an intermediary answers by
whether the procedure may have run, the status and its `Retry-After` kept in the failure's detail.
Each whole answer and each event is held to `MaximumBodyBytes`, `PayloadTooLarge` past it; a body
that does not read is `PayloadUndecodable`, and a stream cut before its failure `DestinationLost`,
never reconnected.

### The parts of the core, the manager and the HTTP server

`RouterCore`, `ServiceManager` and `HttpTransportServer` are each built of parts: a private nested
type of its owner, in a partial file named after both under `src/`, the type named after the
TypeScript module it is the twin of, in PascalCase (`RouterRequester`, `ServiceTrace`,
`HttpRequestExchange<TConnection>`); nothing of a part is reachable from outside its owner. One
row names no part: `router-limits.ts`, whose twin is the public `RouterLimits`, outside the owner.
The TypeScript side's README holds the same table:

| TypeScript module                           | C# file                                                      | What it holds                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `router/shared/router-requester.ts`         | `Bead.Core/RouterCore.Requester.cs`                          | The calls this side starts: their request, its credential, its header and its payload, whole or as a transfer; their call ids, held among the pending calls; their timers, their cancel and its reservation; an answer paired with its call, a result received in a transfer; the pending calls' gauges                               |
| `router/shared/router-writer.ts`            | `Bead.Core/RouterCore.Writer.cs`                             | What goes to the transport: an envelope under the payload's and the envelope's limits, a failure's detail cut to its envelope, traced, handed over with its transport's credential; the session announced to each connection, again when its answer does not go out, and forgotten with it; the announcements' gauges                 |
| `router/shared/payload-placement.ts`        | `Bead.Core/RouterCore.PayloadPlacement.cs`                   | How a payload goes: whole, as a transfer, or refused `PAYLOAD_TOO_LARGE`; the largest envelope a payload goes whole in, the bytes a chunk carries, a procedure's limit within the router's, a chunk's envelope                                                                                                                        |
| `router/shared/router-limits.ts`            | `Bead.Core/RouterLimits.cs`                                  | The router's limits over their defaults, checked whole and held together: `limitsOf`, whose twin is no part but the public `RouterLimits` and its `Validate`, outside the owner                                                                                                                                                       |
| `router/shared/service-trace.ts`            | `Bead.Core/ServiceManager.Trace.cs`                          | The steps a call tells `debug`: whether anyone listens, a call's start and a notification's, each step with its connection, its duration, its failure and its payloads, handed to the manager, which guards each listener                                                                                                             |
| `router/shared/service-requester.ts`        | `Bead.Core/ServiceManager.Requester.cs`                      | The calls the manager makes: their options over its defaults, their requester declared to the router, their value written, traced, `deprecated` raised, the close on timeout, their answer decoded                                                                                                                                    |
| `router/shared/service-resolver.ts`         | `Bead.Core/ServiceManager.Resolver.cs`                       | The resolver of a procedure, which the manager registers: a request admitted on its header, its payload decoded, its callback run with its signal, its one answer, or a refusal or a failure in its place, each step traced                                                                                                           |
| `transport/server/http-request-exchange.ts` | `Bead.Transport.Http/HttpTransportServer.RequestExchange.cs` | One envelope's exchange: its body read into one buffer under its limits, its prefix checked, the request handed on, a cancel's 204, the body's bytes charged and given back; its answer awaited and written here on the C# side, by the server's `send` on the TypeScript side, where Node pushes it to the response the server holds |
| `transport/server/http-server-fields.ts`    | `Bead.Transport.Http/HttpTransportServer.ServerFields.cs`    | The fields a request carries, read: its target, its authority, its counts, its listen, its body's type; the fields of a preflight and of every answer; an end written once; a malformed request refused as HTTP refuses it                                                                                                            |

What stays in each owner: in `router-core.ts` and `RouterCore.cs`, what comes in, read, traced
and dispatched, the peer's requests, their credential's session, their answers and the results
sent as transfers, the transfers a request comes in, the registrations, the teardown and the gauges
merged; in `service-manager.ts` and `ServiceManager.cs`, the manager, its events and its
notifications, a resolver's registration and the guard on each `debug` listener; in
`http-transport-server.ts` and `HttpTransportServer.cs`, the connections and their tokens checked,
the listens, the outboxes and the server's life, under one lock on the C# side.

## Modules

- **Transfers** are `Transfer`, `ReceivingTransfers` and `SendingTransfers`, wired in the router's
  core.
- **The relay** is `Relay`, its registrations under a lock, since they are registered from any
  thread and read on the router's scheduler; a destination is a `ConnectionTarget` or an
  `IRouterTarget`, which a client's router meets. Each `Destination` it lists says whether its
  connection closed; one registered on a connection the router no longer holds is closed at once,
  and `DestinationOptions.Replaces`, the registration the application holds, takes its id in its
  place under that lock, so no request meanwhile finds it unknown (spec 14.1, 14.4). A server's
  relay admits by default only a credential it forwards, `RequireCredential`: a call presenting a
  `JWT` or an `ELSEWHERE`, by its scheme alone unless the relay verifies, for its destination to
  verify; any other, one that presents none or `OPAQUE`, in leg A's connection's session or in none,
  is refused `ACCESS_DENIED`, its detail `a relay admits by default only a credential it forwards`,
  since leg A's session opens nothing at the destination (spec 14.3, 14.7). In its place,
  `RequireSession` refuses a call in none, detail `the call runs in no session`: `SESSION_REQUIRED`
  when it presents none, `ACCESS_DENIED` when it presents a credential. A relay whose requesters
  log in at it gives a `BeforeRoute` of its own, which checks the destination against the
  requester's session:

  ```csharp
  // a requester reaches a destination its session names, or forwards a credential its
  // destination verifies
  var isAdmitted = new BeforeRequest((request) =>
  {
      var forwards = request.Header.Credential?.Scheme is CredentialScheme.Jwt or CredentialScheme.Elsewhere;

      return forwards || (request.Session?.Data is Account account && account.Reaches(request.Header.DestinationId));
  });

  await using var server = new WebSocketServer<Account>(new WebSocketServerOptions
  {
      Server = new ServerOptions { Relay = new RelayOptions { BeforeRoute = isAdmitted } },
  });
  ```

  Its refusal is `ACCESS_DENIED`, without the default's detail. `ShareLegBSession`, in its place,
  lends leg B's session to every requester in a session at the relay, at every destination: it
  reads none, and refuses a call in none that presents none with `SESSION_REQUIRED`, detail
  `the call runs in no session`. A requester in any session acts at every destination with leg B's rights, as a
  deputy that lends its own authority (CWE-441).

- **The client's router** presents its `Credential` on every call that gives none of its own. A
  default is withdrawn once a call that presented it is refused `SESSION_REQUIRED`, whatever relays
  the refusal crossed: `CredentialWithdrawn` tells the application its scheme alone, never its
  bytes, and from then on, until the application gives it a default again — a credential, or
  `null`, which says "anonymous" in writing — every call that would present it fails before it
  goes, `SESSION_REQUIRED`, nothing sent and nothing withdrawn, so no call falls to its connection's
  session, or to none, in silence; `IsCredentialWithdrawn` says so (spec 13.4). A call that gives
  its own credential, `Credential.None` among them, goes: a call that needs no identity presents
  none, and so does the call that renews.

  ```csharp
  // the call that renews presents none: until a default is given again, a call that would
  // present it fails
  client.Router.CredentialWithdrawn += async (_) =>
  {
      var renewed = await SignIn(new RequestOptions { Credential = Credential.None });

      client.Router.Credential = Credential.Jwt(renewed);
  };
  ```

- **HTTP's transport** sets the shared behaviour where Kestrel's defaults would differ: no body
  limit of Kestrel's, so a body past the limit is the marked 413 and one past the budget the marked
  503; a refusal of HTTP/1 whose body it does not read says `connection: close`; a method, which
  Kestrel hands on whatever its token, is compared ordinally, as it came, on both transports, never
  as `HttpMethods` compares it, so `get` is no `GET` and is refused 405 `method-refused` as any
  method the path or the WebSocket's address does not take (RFC 9110 §9.1, spec 15.2, 15.6);
  `X-Forwarded-For`, on both transports, is read by one rule of its own, `TrustedProxies`, as the
  section below says.
  Kestrel's `MinRequestBodyDataRate` and `MinResponseDataRate` are none, Bead's own rules in their
  place (spec 15.12): a body that comes slower than `MinimumBodyBytesPerSecond`, 240, once
  `BodyGracePeriod`, 5 s, passed is refused 408 `too-slow`, marked and told, its connection kept;
  an answer, or a listen's batch, its socket still holds past the longer of `SendGracePeriod` and
  its bytes at `MinimumSendBytesPerSecond` is lost, its connection dropped at both ends and
  reported through `Error` as its connection ends, naming the bound and its value, as an outbox past
  `MaximumOutboxBytes` is. A head is Kestrel's `RequestHeadersTimeout`, the transport's
  `HeadersTimeout`, 30 s, on both transports, answered 408 as HTTP answers it. Kestrel's
  `KeepAliveTimeout` and, under TLS, its `HandshakeTimeout` are `HeadersTimeout` too: a socket with
  no answer under way, or a handshake, that takes longer is closed without a word. An HTTP/2
  session is timed by the transport, from its handshake's end and again from its last answer's
  end, a PING moving nothing, and ended by a GOAWAY past `HeadersTimeout`. Every answer written
  before its body is whole closes its socket in stages (RFC 9112 §9.6): its end flushed, what still
  comes read and dropped until its client closes or 2 seconds pass, then its socket closed, so a
  reset never erases it. Kestrel's connection has no half-close, and a shutdown of its socket races
  the answer Kestrel still sends: the socket's write side ends with that close, not first.
- **A WebSocket server** bounds its connections as an HTTP server does, `MaximumConnections`,
  10,000, and `MaximumConnectionsPerAddress`, 64, an upgrade past them refused 503 `busy` before its
  101, its place taken as it is judged (spec 15.2, step 8), so behind a proxy it needs
  `TrustedProxies` or `UnnamedProxies`, its health warning once its busiest address holds 80% of
  `MaximumConnectionsPerAddress`, gauged `largestAddressConnections`, before the first 503; and
  holds what waits for a client's socket to `MinimumSendBytesPerSecond` past `SendGracePeriod` and
  to `MaximumUnsentBytes`, the facade's drawn from its router's limits, a client behind either
  dropped, its close unclean, and reported through `Error` as its connection ends, naming the bound
  and its value. Each read of a connection's upgraded stream goes through its frame meter before
  .NET's reader sees it (spec 15.3, decision 0056). `MaximumMessageBytes` is a whole number up to
  1,073,741,823, from 64 on a transport built alone and from its router's envelope under a facade,
  which judges its router's limits first. The meter judges each frame at its head: a
  length that takes its message past `MaximumMessageBytes` fails the connection with 1009, the
  frame past `MaximumMessageFrames`, 16,384, with 1008, and a head RFC 6455 forbids with 1002.
  What a read brought before that frame is handed on; nothing from it on is. The bytes of messages
  partway are charged to `MessageBytesBudget`, 256 MiB across the connections, as they come, each
  head 128 more, gauged `messageBytes`. A charge decides byte by byte. The byte that would pass the
  budget casts off the connection whose message holds the most, the asking one's sum counting that
  byte, then, among equal sums, the one whose message began first. The asking one goes only when it
  comes first. Each fails with 1013. A message slower than `MinimumBodyBytesPerSecond`, 240, once
  `BodyGracePeriod`, 5 s, passed fails with 1008, on the server's clock. Its clock runs while a
  paused connection reads its message on. Each verdict sends its close, then drops what comes,
  unparsed, until the peer ends or `CloseTimeout` passes.
  The close is unclean whatever the peer answers, and is reported through `Error` the same way.
  Kestrel's upgraded stream has no half-close, so the server's writing ends with its socket. The
  client meters its frames alike, held to `MaximumMessageBytes` and `MaximumMessageFrames`, with no
  budget and no rate.
  `BeadHttpClient` is its client, as .NET's own is `HttpClient`.
  The connection's token, in `bead-connection-token`, is readable by script, where a socket is not:
  off the machine, HTTPS.
- **The transports** hold the same ready states on every side, and the client reconnects alike,
  its delay, attempts, token and tap, its router rejecting what waited on the connection replaced;
  a fixed delay out of bounds is refused as `Reconnect` is called, nothing changed.
  Neither client reads a `Retry-After`: a reconnection waits its own schedule, whatever a refusal's
  `Retry-After` asks (spec 15.7). A server listens on `localhost` unless `Start` is given an
  `Address`: both loopbacks, `127.0.0.1` and `::1`, on one port, so no other process can answer a
  client that reaches it by `localhost` on the family it tries first (spec 15.12). It binds each by
  a `Listen` of its own in one Kestrel application, as `ListenLocalhost` binds both, which it never
  calls: `ListenLocalhost` refuses a drawn port and reports `localhost` where it bound `127.0.0.1`
  alone. Under `FindOpenPort` the port is drawn on `127.0.0.1`; a port another socket holds on
  either loopback fails the start, and a drawn one is drawn again, eight times at most. Where the
  IPv6 loopback is absent — a container with IPv6 off — it listens on `127.0.0.1` alone and reports
  `127.0.0.1`. An `Address` given is `localhost`, both loopbacks as above, or an IP address written
  bare, RFC 3986's grammar and not the platform's parser's, which it listens on alone: a container,
  or any server another machine reaches, says `0.0.0.0` or `::`, and names its hosts; any other
  name — `LOCALHOST`, `localhost.`, `a.localhost` — `[::1]`, `127.1` or `0` is an
  `ArgumentException` as it starts. On the loopback
  it is secure (spec 13.4); behind a proxy on the same machine that serves the network in the
  clear, it says `Secure = false`. Both clients race the address families of a name, as RFC 8305 asks and Node's
  clients and the browsers do, through `HappyEyeballs`, a `SocketsHttpHandler.ConnectCallback`: a
  connect by `localhost` to a server on one family never waits out the other's refusal; an HTTP
  client or a WebSocket client given a `Handler` keeps the handler's behaviour, the WebSocket
  client's held in an invoker of its own and never disposed by it. A client connects a host it
  judges on the loopback to the loopback itself, through no proxy (spec 13.4, decision 0054): it
  connects `localhost` and a name in `.localhost` to `127.0.0.1`, then to `::1` 250 ms later or as
  soon as the first fails, and asks no resolver. It reads a host once, as the URL Standard's host
  parser reads a special scheme's host, whatever its URL's scheme: `127.0.0.1.` and `127.1` connect
  to `127.0.0.1`. A host the parser fails on, `foo.123` say, is refused before any socket opens: by
  a broker adapter or a gateway's `HttpCaller` as it is built, by a transport client at its
  connect. So is a host it reads outside a host name, `-a.localhost` or `a!b.localhost` say
  (spec 13.4). The broker adapters' and the `HttpCaller`'s URLs are .NET's `Uri`, which refuses a
  percent-escaped host as it parses it. A transport client's host is a string, and a
  percent-escaped one is read decoded. Its request names the host it read in its `Host`, and in
  its TLS server name without a final dot, as RFC 6066 §3 writes one. Its own handlers lay that
  TLS in their connect callback, and a handshake that fails there is a `SecureConnectionError`, as
  the handler's own. Through the platform's proxy on Linux, the handler lays it itself and keeps
  the dot. A connect that fails says where it went: "…; api.localhost names the loopback:
  connected to 127.0.0.1 and ::1, no resolver asked". Both clients' own handlers, a gateway's
  `HttpCaller`'s, the MQTT 5 adapter over TCP and over a WebSocket, and the AMQP 1.0
  adapter connect so; the handlers take a host off the machine through the platform's proxy,
  `HttpClient.DefaultProxy`. A `Handler` given connects as it does: over it, a resolver that sends
  a name under `.localhost` on to its DNS server, or a proxy, takes a credential judged secure
  wherever it answers, in the clear. Neither follows a redirect: one answered to a connect or an
  upgrade fails it, its status named, and one answered to a send or a listen is lost, its
  `bead-refusal` unread (spec 15.6), each client's own handler built with `AllowAutoRedirect =
  false`. A `Handler` given follows none either: an `HttpClientHandler` or a
  `SocketsHttpHandler`, innermost of the `DelegatingHandler`s given, whose `AllowAutoRedirect` is
  true is an `ArgumentException` naming it as the client is built, where the TypeScript side,
  which cannot read a `fetch` before it answers, catches one at its first answer; a handler of
  another kind that follows all the same is caught by its answer's `RequestMessage`, gone to
  another URL than the one asked, which fails the connect, and loses the connection of a send or a
  listen.
- **A client's TLS** (spec 15.39, [decision
  0053](../../docs/decisions/0053-a-client-presents-the-tls-certificate-and-trusts-the-authorities-its-application-names-in-one-shape-on-every-side.md)):
  each client, `WebSocketTransportClientOptions` and `HttpTransportClientOptions`, and each broker's
  adapter, `MqttBrokerAdapterOptions` and `AmqpBrokerAdapterOptions`, takes a `Tls`, a
  `TlsOptions` of `Bead.Core`, of three members, each PEM text: `Authorities`, the trust anchors
  its server's certificate chains to, in place of the platform's roots (RFC 5280 §6.1.1);
  `Certificate`, the client's certificate first, then the intermediates that certify it (RFC 8446
  §4.4.2); and `Key`, its private key, PKCS #8, SEC1 or PKCS #1, unencrypted, never printed. A
  certificate without its key, a key without its certificate or of another, an encrypted key, and
  a member that reads as nothing are each an `ArgumentException` as the client is built, and so is
  a `Tls` beside a `Handler`, which keeps a TLS of its own: the way to the platform's TLS. A
  transport's client holds it in the clear and uses it on a secured connect alone, through a
  `SocketsHttpHandler` of its own whose `SslOptions` present the certificate by a
  `SslStreamCertificateContext`, its intermediates with it, and judge the server by a chain to the
  authorities alone; a broker's adapter refuses it over a URL that is not TLS, and takes a password
  beside authorities alone. Its leaf is imported again from PKCS #12, since Schannel refuses an
  ephemeral key, and on Windows the platform writes the intermediates into the user's CA store,
  from which Schannel sends them. The brokers' libraries take a collection, presented as the leaf
  alone, or nothing on Windows, where no store holds its intermediates (`docs/support.md`). On
  Windows a client that presents a certificate resumes no TLS session. .NET caches the anonymous
  credential its handshake starts with, and Schannel ties it to the certificate: a client given
  none would read it and present that certificate.
- **The credential a transport carries** beside an envelope, which a call presenting `ELSEWHERE`
  stands for: over HTTP, each `POST`'s `Authorization`; over a WebSocket, its upgrade's, for every
  envelope of the connection, toward its server alone (spec 15.2, [decision
  0032](../../docs/decisions/0032-a-websocket-upgrade-from-no-page-carries-its-credential-beside-every-envelope.md)).
  `WebSocketTransportClientConnectOptions` takes it as `Credential`, a string, or as
  `CredentialProvider`, whose value each attempt awaits, a reconnection's included, with the
  attempt's token, as SignalR's `AccessTokenProvider` is: where a credential past its end is
  renewed. A client asks one credential
  at a time of each provider, identified by its delegate's reference identity. Its attempts are
  sequential: an attempt using the same provider waits for its earlier
  call to settle, then asks anew; a different provider asks at once. An answer from an earlier
  attempt serves none after it, and a late failure is observed, never left unobserved. A provider
  that ignores its token and never settles holds every later attempt that would ask it; those
  attempts end within their own cancellation, timeout and dispose bounds (spec 15.15). A provider
  honours its token so that later attempts can ask it again. The provider's token is cancelled once
  its attempt is over, its
  callbacks run apart from the connect's ending, so none takes the place of its outcome; a provider
  that cancels itself while that attempt's token is still live fails it as any failure of its does.
  What else a connect awaits, a WebSocket client's `Handler` and an HTTP client's, is bounded
  alike, one that ignores its token among them. A connect refuses, an `ArgumentException`, nothing
  moved: both given; one that is no field value — anything but visible ASCII, spaces and tabs, or a
  space or a tab first or last (RFC 9110 §5.5), which the HTTP client refuses alike before a send
  goes; one over `ws://` off the loopback. A value the provider hands that is no field value fails
  its attempt alike, which a reconnection does not try again; what it throws fails the attempt, a
  `WebSocketException` whose inner exception it is. `Carries` says what a call may present: over
  HTTP any field value, over a WebSocket the bytes its upgrade carried alone, compared by
  `CryptographicOperations.FixedTimeEquals`. An upgrade that carries an `Origin` carries none,
  whatever its `Authorization`: a page's browser writes its own authentication on it. One connection
  carries one credential: a client presents another by connecting again, and gives its router's
  default the same bytes, from one source; between the two, a call fails before it goes,
  `DESTINATION_UNREACHABLE`. A call's options present `Credential.Elsewhere(carried)`: the header's
  `Credential.Elsewhere()`, nothing to carry, a JWT with no token and a scheme to come are an
  `ArgumentException`, before the call starts (spec 13.4).

  ```csharp
  // one source for the upgrade's credential and the router's default, renewed together
  var token = await SignIn();
  client.Router.Credential = Credential.Elsewhere($"Bearer {token}");
  client.Router.CredentialWithdrawn += async (_) =>
  {
      token = await SignIn();
      client.Router.Credential = Credential.Elsewhere($"Bearer {token}");

      // a new connection, whose upgrade the provider gives the new credential
      await client.Reconnect();
  };
  await client.Connect(new WebSocketTransportClientConnectOptions
  {
      Host = "localhost",
      Port = port,
      CredentialProvider = (_) =>
      {
          return ValueTask.FromResult($"Bearer {token}");
      },
  });
  ```

  No procedure is handed a bearer credential its call came with (spec 13.1). The `RequestHeader` a
  resolver, its callback and a `BeforeRequest` are handed, a relay's `BeforeRoute` among them,
  carries a `Credential` whose `Token` is none for a `JWT`, its scheme alone; what the transport
  carried beside an `ELSEWHERE`, and a `JWT`'s token, reach the side's verifier, its `Credentials`,
  and a relay, which moves them to leg B, alone. A server's `SessionOf`, asked for a call presenting
  none or `OPAQUE`, is handed a `SessionRequest` of its connection and its header, which carries no
  transport credential.

- **A `proto` payload** is read and written by `ProtoCodecs.Of<T>()`, of `Bead.Protobuf`, which
  the code beadc generates names, and which holds spec 17.9 once over Google.Protobuf.
  `ProtoRecords.Check` walks the payload's records by the message's own descriptor first, its
  shape built once and cached by it, and refuses what protobuf refuses where a stock library reads
  on, a field at a wire type its type does not take and a map's entry with a field it does not
  declare among them ([decision
  0028](../../docs/decisions/0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md));
  a singular closed enum's record of a number its enum does not declare is dropped before the
  library reads (17.9.8). The required walk then refuses a message that leaves a field of
  `LEGACY_REQUIRED` presence unset, at any depth but inside an extension or an `Any`, reading and
  writing, with a `FormatException` of the same reason (17.9.7, [decision
  0042](../../docs/decisions/0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md)),
  its walk going 100 messages deep at most. The writer writes nothing its reader refuses (17.2): a
  value whose own fields nest a message past the bound is refused before Google.Protobuf writes any
  of it, and the bytes it writes are checked as its reader checks them, which refuses what a reading
  kept nesting past it ([decision
  0031](../../docs/decisions/0031-a-proto-payload-is-protobufs-format-and-bead-states-only-its-own.md)).
  Every codec's refusal, `PayloadCodecs`' and these, is a `FormatException` whose message is its
  reason in section 17.2's words and no others, `not JSON` or `nested past 100`, say, what more the
  side knows in its inner exception; a request whose payload does not read is answered
  `PAYLOAD_UNDECODABLE`, the refusal's reason its detail ([decision
  0016](../../docs/decisions/0016-a-json-payload-has-one-form-whichever-side-writes-it.md)).
  `ProtoCodecs.Read` reads a message by its descriptor so, as a gateway reads a result. A project
  that binds `proto` references `Bead.Protobuf`, which carries Google.Protobuf with it.
- **A `proto` request's rules** are protovalidate's options on its message, which beadc compiles
  into each side's validator ([decision
  0035](../../docs/decisions/0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md)):
  `Validators.Of(rules)`, of `Bead.Protobuf`, makes the bindings' `Validate` of the rules it
  generates, which judge the message into an `IViolationSink`. The sink holds the violations a
  detail of `MaximumBytes` carries, each sized as its writer writes it, and counts the rest without
  building their path, so a judging holds a detail's worth whatever the request breaks; under
  `FailFast` it stops at the first. A `pattern` is a table beadc builds ahead of time,
  `Pattern.Matches` walking it a cell a code point. Rules written by hand, a `json` binding's, are
  judged alike through `Validators.Of`. The side that answers judges every request once it reads,
  before its resolver, and answers one its rules refuse `PAYLOAD_INVALID`, its violations in its
  detail, lines of canonical JSON that `Violations.Of` reads back; a client whose options say
  `Validates`, or a server's for its commands, judges the value before it is written. Every verdict
  of `spec/validations.json` plays through the validators beadc generates for
  `spec/validations.proto`, in `tests/Bead.Protobuf.Tests/Generated/`, which the root's
  `tools/check-validations.mjs` holds to beadc; the root's `tools/protovalidate-differential.mjs`
  plays them against protovalidate-es through the testee in
  `tools/Bead.ProtovalidateDifferential/`.
- **The clock** is a `TimeProvider`, named `Clock`, which every layer takes and exposes ([decision
  0011](../../docs/decisions/0011-every-side-takes-its-time-from-a-clock-it-is-given.md)).

## Hosts and origins

Both transport servers judge a request's host and origin alike, by spec 15.12, through
`HttpTransportServerOptions` and `WebSocketTransportServerOptions`: `Hosts` before anything else of
a request but its form, `Origins` on an exchange, and on a WebSocket's upgrade once its version and
its form are a handshake's.

A field value that holds a control character other than HTAB, or a character past ASCII, is
answered 400 unmarked before anything else of the request is judged, at both transports, as HTTP
answers a malformed field (spec 15.12): Kestrel refuses an octet that is no UTF-8 and takes a
control character, which the transport refuses; over HTTP/2, its stream reset, `PROTOCOL_ERROR`.
So is a request whose target holds an octet other than visible ASCII, in its path or its query, or
whose path's percent-decoding holds NUL, `%00`: Kestrel takes a control character, HTAB, a bare CR
and DEL in a target, which the transports and the gateway refuse over every protocol through
`HostsAndOrigins.IsVisibleTarget`, and refuses `%00` in a path itself; `%00` in a query, and every
other octet percent-encoded, `%23` among them, are taken.
So is one whose target holds a `#` anywhere, since no form of a request-target carries a fragment
(RFC 9112 §3.2), or a visible character a URI leaves out that a page's browser always
percent-encodes where it stands — `"`, `<` or `>` in a path or a query, `^`, `` ` ``, `{` or `}`
in a path, by the URL Standard's path and query percent-encode sets — which make the request-line
invalid (RFC 9112 §3): Kestrel refuses a literal `#` itself since .NET 10.0.15, 400 in an HTTP/1.x
target and its stream reset over HTTP/2, and `IsVisibleTarget` refuses it alike, with the rest of
the set, wherever Kestrel hands a target on. The other visible characters a URI leaves out, `\` and
`|` in a path or a query, and `^`, `` ` ``, `{` and `}` in a query, are taken as they came. A page's
browser sends each of them unencoded in a query. In a path no page sends `\`, which the URL Standard
reads as `/`, and a Chromium page sends `|` as `%7C`, as every Bead client writes it (spec 15.40). A
server takes both as they came all the same (spec 15.12).
So is one whose value starts or ends with a space or a tab, which RFC 9113 §8.2.1 calls malformed
over HTTP/2, where Kestrel hands it on and the transport resets its stream; over HTTP/1.1 the parser
strips it first (RFC 9110 §5.5).
So is one that carries a `Content-Length` beside a `Transfer-Encoding` over HTTP/1.x, which Kestrel
hands on with the `Content-Length` removed and its value kept in an `X-Content-Length`: both
transports and the gateway read that field back beside a `Transfer-Encoding`, a client's own among
it, and refuse the request with `connection: close`, so its connection closes on every 10.0 patch
(RFC 9112 §6.1). So is one whose `Transfer-Encoding` lists anything after its first `chunked`, in
one line or across its lines: Kestrel hands it on and reads it by its final `chunked`. So is one
whose `Transfer-Encoding` lists a coding before its `chunked`, which Kestrel hands on with its body
still coded. So is an HTTP/1.0 request that carries a `Transfer-Encoding`: Kestrel reads its body as
chunked, and keeps its connection open under `Connection: keep-alive`.
`RequestFields.IsTransferEncodingFramed` refuses each at the HTTP transport, at the gateway and in
the WebSocket judgement, 400 unmarked with `connection: close`, so no request pipelined behind any
of them is read (RFC 9112 §6.1). Over HTTP/2, a `transfer-encoding`, a `keep-alive`, a
`proxy-connection` or an `upgrade`, which RFC 9113 §8.2.2 calls malformed and Kestrel hands on, has
its stream reset by the transport and the gateway.

A request names its authority by its target when the target is in absolute-form, its `Host` judged
as one field line alone, which an HTTP/1.0 request may leave out (RFC 9112 §3.2.2), for which both
servers set Kestrel's `AllowHostHeaderOverride` and read the authority from the target as it came,
never as Kestrel's `Uri` normalizes it; over HTTP/2, by its `:authority`, a `host` beside it
ignored (RFC 9113 §8.3.1), which Kestrel puts in the `Host`; otherwise by its `Host`. Over HTTP/2, a
request names no host if its authority is empty, if neither field is present, or if `host` comes in
two lines without `:authority`. The transport and gateway reset its stream `PROTOCOL_ERROR` before
judging `Hosts` or answering 417 for an unmet `Expect`. Kestrel drops an empty `:authority` and hands
on a non-empty `host` beside it for both servers to judge. See "An empty `:authority` beside a
`host`, over HTTP/2" in [`docs/support.md`](../../docs/support.md#differences).
Spec 15.12 reads an absolute-form target's scheme, `http` or `https`, in any case (RFC 3986 §3.1).
Kestrel reads one in lower case alone, `http://` or `https://`, and answers any other 400 before the
transport runs, and `HostsAndOrigins.TargetAuthorityOf` reads it alike, a row of
[`docs/support.md`](../../docs/support.md#differences),
`A target in absolute-form, its scheme's case`. An authority is a host and an optional port of
15.12's grammar, RFC 3986's narrowed: no userinfo, no percent-encoded octet, no `*`, `+`, `,`, `;`
or `=` in a name, no `IPvFuture` literal, no empty name before a port, no colon without a port.
Kestrel answers an HTTP/1.1 request without a `Host`, and an HTTP/1.1 or HTTP/1.0 request with
two, or with an authority that is none, 400 before the application runs, unmarked, and resets the
stream of such an HTTP/2 request, `PROTOCOL_ERROR`, nothing written; the transport answers alike
what Kestrel reads past.

Every server takes `localhost`, a name under `.localhost`, an IPv6 address in brackets and an IPv4
address, by the request's host, its port aside: no name a browser fetches is written as an IP
literal, and a localhost name is answered with the loopback by the resolvers RFC 6761 §6.3 asks it
of, so a page cannot rebind its name to any of them. `Hosts` names the hosts it takes besides, each
a host without its port, compared in any ASCII case as the field carries it, an IDN host in the
punycode a browser sends: `["bead.example"]` takes
`bead.example` and `bead.example:8443` alike; none and `[]` take no other. Other hosts are
refused 403 `host-refused`, including the name of a page that rebinds to the server's address.
An empty or absent host gets the same refusal on HTTP/1 requests that reach this check.
So a server reached by a name names it in `Hosts`: a public one, one behind a proxy that keeps the `Host`, as Caddy and Traefik do by default, and a service reached
by its in-cluster name, a docker-compose service's or a Kubernetes Service's; behind a proxy that
writes its upstream's address, as nginx does by default, none is needed. At the host check,
`["*"]` takes every host, including an empty or absent host over HTTP/1. It makes none of their
origins the server's own. A page that rebinds its name to the server's address passes the host's
test and is refused by the origin's, 403 `origin-refused`. A page is then taken only when
`Origins` names it, and an application under `*` that serves its own page
names that page's host in `Hosts` or its origin in `Origins`. A client that is no browser and
writes its target as its `Origin` — Python's `websocket-client` does by default — is refused
alike under `*` by a name `Hosts` does not list: list that name, or have the client write no
`Origin`, as a Bead client writes none (spec 15.2, 15.5).

`Origins` names the origins a request may come from besides the server's own, `http://` or
`https://` followed by the request's authority when its host is one the server takes by name — one
every server takes, or one `Hosts` lists — never by `*`, none by default, each compared exactly. A
request with no `Origin` comes from no page, and is taken. `null` is refused as the transport is
built: a browser sends it for every page with no origin of its own — a sandboxed frame of any
site, a `file:` or a `data:` page, one whose origin it withholds — so naming it would let any site
drive the server and read every answer; serve the page from an origin, a local development
server's or the Bead server's own, and name that one.

Over HTTP, the server answers CORS to the origins `Origins` names and to no other (spec 15.12):
their preflight is answered, allowing `Authorization`, the fields it asks for and any other
field — `access-control-allow-headers` naming `authorization`, then its
`Access-Control-Request-Headers` as they came, its lines joined by `", "`, then `*`, so a browser
that caches names and no wildcard keeps the answer too — and every answer to them names their
origin and exposes every field, so a page of a listed origin connects, calls, listens and presents
`ELSEWHERE` in `Authorization`. Every exchange of a connection goes to its one URL, a listen's
cursor and wait in `bead-after` and `bead-wait`, which a browser's preflight cache keys, so a page
preflights its connection's opening and not each listen. No answer carries `Access-Control-Allow-Credentials`:
no cookie goes across origins, and a `fetch` given to the TypeScript side's client must not use
`credentials: 'include'`. A proxy in front that answers CORS for the path stops, or replaces the
fields rather than appends them, once the server lists the origin: two `Access-Control-Allow-Origin`
fail the browser's check. A page of the public network reaching a server on the loopback or a
private address needs besides its user's permission, which the browser asks (Local Network Access),
in a secure context alone; a secure page reaching `http://` on a private address by a hostname
passes the browser's mixed-content block only with `targetAddressSpace: 'local'`, which a `fetch`
given to the TypeScript side's client adds. The server writes nothing for either. A WebSocket
answers no CORS, which no browser asks of an upgrade.

A server is refused as it is built, an `ArgumentException` naming the option and the entry, a
`Hosts` entry with a port, an empty one, one that is no host, or `*` beside another; and an
`Origins` entry that is `*`, since no origin wildcard exists, `null`, or anything but an origin as a
browser serializes it (RFC 6454 §6.2): a scheme in lower case, a host, a port with no leading
zero, nothing after; for `http`, `https`, `ws` and `wss`, the host in lower case and no default
port.

Behind a proxy, a server, over HTTP or over WebSocket alike, believes `X-Forwarded-For` from the
proxies `TrustedProxies` names, each an IP address or a network, `10.0.0.0/8` say, or the compose
network's, and as many more as `UnnamedProxies` counts: while the address reached is one they hold,
or one they do not while fewer than `UnnamedProxies` such addresses were passed, the field's next
entry from the right is the client's, so what a client wrote to the left of the first address past
the count that none of them holds is never read (spec 15.12). An entry is read in RFC 7239's node forms, `192.0.2.7`, `192.0.2.7:51234`,
`2001:db8::1` or `[2001:db8::1]:443`, its port dropped, and held in one form, IPv4-mapped as IPv4
and IPv6 as RFC 5952 writes it, hexadecimal throughout, by the transport's own reading rather than
`IPAddress.TryParse`'s; any other, `unknown` or a zone among them, ends the walk at the proxy that
wrote it. None trusts no proxy, the loopback among them; a name, a network whose bits past its
prefix are set, and a network of prefix 0, which would trust what every client writes, are an
`ArgumentException` as the transport is built. `Forwarded` is never read. The client's address so
read names its connection, `ip=` in its handle, and its refusals; its port is the socket's, the
nearest proxy's connection's behind one. A proxy neither listed nor counted is a client as any
other: every client behind it is its address, which names them on either transport and which
either server's `MaximumConnectionsPerAddress` counts, so a told `busy` whose `Address` is your
proxy's, or a `largestAddressConnections` near its ceiling on `/health`, is a proxy to list. A
proxy whose platform publishes its addresses is listed: Google Cloud's global load balancer by
`130.211.0.0/22`, `35.191.0.0/16` and the forwarding rule's own address, Cloudflare by its ranges,
an AWS ALB by its VPC's network. One whose addresses its platform does not publish — Heroku's
router, a serverless backend behind a load balancer — is counted, `UnnamedProxies`, one each, from 0
to 8, 0 by default, any other an `ArgumentOutOfRangeException` as the transport is built: a listed
proxy costs none of the count, wherever it stands, so a count is of the proxies the list does not
name alone, unlike Envoy's `xff_num_trusted_hops` and Express's `trust proxy` n, which count every
hop — a proxy both listed and counted hands the client an entry it wrote. A count is believed as
told: a request that reaches the server past a counted proxy, straight to its socket, is read by
entries its client wrote, so a server so reachable lists its proxies instead
([decision 0030](../../docs/decisions/0030-a-server-believes-x-forwarded-for-from-the-proxies-it-names-and-counts.md)).
A bound by address counts as one the users behind one NAT, and as many the addresses of one IPv6
network.

```csharp
// a sidecar on the loopback, listed, and Heroku's router before it, its addresses unpublished, counted
var server = new HttpTransportServer(new HttpTransportServerOptions
{
    TrustedProxies = ["127.0.0.1"],
    UnnamedProxies = 1,
});
```

A refused host is told on the wire, 403 and `bead-refusal: host-refused`, which `curl -i` and a
browser's network panel show. Each refusal the server judges of its own it tells, the event
`Refusal`, a `TransportServerRefusal` of its status, its reason, the request's authority and origin
as they came and the client's address and port, never the target, a token or a credential: what to
add to `Hosts` or `Origins`. The 404 that ends a listen or an exchange as its connection closes is
told by `Close` alone. A client names the status and the reason it was refused with:
`BeadHttpClient` and `HttpTransportClient`'s connect, and `WebSocketTransportClient`'s, through
`CollectHttpResponseDetails`, "the server refused the upgrade: 403 host-refused"; a page's
WebSocket reads nothing past its close, 1006, and its server's tell is then what says why.

```csharp
server.Transport.Refusal += (refusal) =>
{
    Console.Error.WriteLine($"refused {refusal.Status} {refusal.Reason}: authority {JsonSerializer.Serialize(refusal.Authority)}, origin {JsonSerializer.Serialize(refusal.Origin)}, from {refusal.Address}:{refusal.Port}");
};
```

A server's router tells each access it refuses, `AccessRefused`, an `AccessRefusal` of its stage,
`Credential` or `Admission`, the code answered, its reason — a `JWT`'s step of section 13.8, an
`OPAQUE`'s `session`, an `ELSEWHERE`'s `nothing-carried`, `verifier` or `end`, `scheme` for a scheme
the server takes none of, or the admission of Bead's own that refused, `requireSession`,
`requireCredential`, `shareLegBSession`, `no-before-route` — the scheme, what was called, the
connection, and the refused request's own address and port, over HTTP its exchange's, never its
connect's; never the credential, a claim of a token nor an admission's detail (spec 13.12). A
scanner's every token is an event: what the listener writes, and at what rate, is the
application's. `RequireSession` and `ShareLegBSession` refuse with the detail
`the call runs in no session`.

```csharp
server.Router.AccessRefused += (refusal) =>
{
    Console.Error.WriteLine($"access refused {refusal.Stage} {refusal.Code} {refusal.Reason}: {refusal.ServiceId}/{refusal.ProcedureId} from {refusal.Address}:{refusal.Port}");
};
```

A transport goes on through what its listener throws, a reconnection's listener among them, and
awaits nothing it returns (spec 15.1): what one throws is reported through the transport's `Error`,
which no router forwards to its own, and what a listener of `Error` throws is dropped, the listeners
after it told (spec 15.1). A server gives its transport as `IServerTransport`, which carries `Error`
and `Refusal` alike, so an application hears both through `server.Transport`, whichever transport it
built, beside its router's; a client's, through the client transport it built. An `async` lambda
given to one of its events is `async void`, whose exception ends the process, so a listener catches
its own, an `Error` listener's too. The threading analyzers'
[VSTHRD101](https://microsoft.github.io/vs-threading/analyzers/VSTHRD101.html) says where one is
given, at build: Bead's own projects hold it, and an application's may, by
`Microsoft.VisualStudio.Threading.Analyzers`.

An error of a side's own, a resolver that throws or a result it cannot send, is reported through its
router's `Error` and answered `PROCEDURE_FAILED` with no detail: an exception's message is the
side's, never the peer's to read (spec 9.0).

```csharp
server.Router.Error += (reason, connectionHandle) =>
{
    Console.Error.WriteLine($"router, {connectionHandle ?? "no connection"}: {reason.Message}");
};
server.Transport.Error += (reason, connectionHandle) =>
{
    Console.Error.WriteLine($"transport, {(connectionHandle.Length == 0 ? "no connection" : connectionHandle)}: {reason.Message}");
};
```

Where the platform makes the sides differ, or a difference is still open, the [support
matrix](../../docs/support.md) has the row and its test.
