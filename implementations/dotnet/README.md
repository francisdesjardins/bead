# Bead, on the C# side

This solution is Bead for .NET 10: a client and a server over WebSocket, HTTP, memory, MQTT 5 or AMQP 1.0,
and a gateway that answers the same procedures over HTTP and JSON.

Most projects write a `.proto` and let [`beadc`](../../builder/README.md) generate the typed client and
server. [Getting started](../../docs/guides/getting-started.md) goes that way, from an empty folder to a C#
server. This README covers the libraries the generated code stands on. What goes on the wire is in
[the specification](../../spec/spec.md), and what each side has is in the
[support matrix](../../docs/support.md).

## Install

Take the eight packages of a [GitHub release](https://github.com/francisdesjardins/bead/releases).
[Installing Bead](../../docs/guides/installing.md#c) gives the `nuget.config`, the commands and how to check
what you downloaded. Reference the packages your application calls, and NuGet restores the others they need
from the same folder:

| To                                        | Reference `FrancisDesjardins.…` |
| ----------------------------------------- | ------------------------------- |
| connect or serve over WebSocket           | `Bead.Transport.WebSockets`     |
| connect or serve over HTTP                | `Bead.Transport.Http`           |
| read and write protobuf payloads          | `Bead.Protobuf`                 |
| connect through an MQTT 5 broker          | `Bead.Transport.Mqtt`           |
| connect through RabbitMQ 4, over AMQP 1.0 | `Bead.Transport.Amqp`           |
| answer over HTTP and JSON                 | `Bead.Transcoding.Http`         |
| call a gateway with the generated client  | `Bead.Transcoding`              |
| build on the core, or stay in memory      | `Bead.Core`                     |

A package's namespace is its name without the owner's prefix, and `Bead.Core`'s is `Bead`. The two transports
and the gateway bring ASP.NET Core's framework with them, since each serves on Kestrel.

## A client

With the `HelloClient` that beadc generates for [`examples/hello`](../../examples/hello/README.md),
connect on `port` and answer the first command with your `Name`:

```csharp
await using var client = new WebSocketClient();
// at a window of 1: each tick comes once the callback before it settled
var hello = new HelloClient(client, new ServiceClientOptions<HelloProcedures> { Windows = new HelloWindows { CountDown = 1 } });
var asked = 0;

hello.On(HelloProcedures.AskName, (_, response) =>
{
    return response.Answer(new AskNameResponse { Name = Interlocked.Increment(ref asked) == 1 ? Name : "" });
});

await client.Connect(new WebSocketTransportClientConnectOptions { Host = "127.0.0.1", Port = port });
```

`client.Services` makes the calls, `client.Router` holds the client's credential, and `client.Transport` the
connection. `BeadHttpClient` is the same client over HTTP. `Pathname` is `/` by default over WebSocket and
`/bead` over HTTP, and `Secured = true` connects over TLS. Dispose of a client you no longer need. It is
final: calls still waiting fail with a `DisconnectException`, and the client connects no more.

### Reconnecting

Nothing reconnects a client by itself. Call `client.Reconnect()` from the transport's `Close` event, whose
first argument says whether the close was clean. It connects again with the last connect's options, up to 5
times, a second apart. `Delay` and `MaximumAttempts` change that, `CancellationToken` cancels it, and `Tap`
hears each delay.

A subscription ends with its connection. `client.Services.Dropped` tells each one, and the application
subscribes again. The [cookbook](../../docs/guides/cookbook-realtime.md#survive-a-dropped-connection) goes
through a connection's life.

### Credentials

Set `AccessToken` on a client to authenticate its connection with an access token from your
identity provider. The first call that uses the connection's session waits for authentication.
The client renews it before it ends. A call or notification registration can explicitly give
none to go without waiting. See [the access-token example](../../docs/guides/cookbook-realtime.md#authenticate-with-your-identity-providers-token).

A client can present a credential with each call. `client.Router.Credential` is the default, a
`Credential.Jwt(token)` for most clients. It is withdrawn when a call that presented it is refused
`SESSION_REQUIRED`. Here `SignIn` renews the credential for your `client`:

```csharp
// the call that renews presents none: until a default is given again, a call that would
// present it fails
client.Router.CredentialWithdrawn += async (_) =>
{
    var renewed = await SignIn(new RequestOptions { Credential = Credential.None });

    client.Router.Credential = Credential.Jwt(renewed);
};
```

Until you set `Credential` again, every call that would present it fails before it goes. Set it to `null` to
go on without one. A call's own `Credential` wins over the default, `Credential.None` presents none, and
`Credential.Opaque()` presents the session the connection's server announced.

A `JWT` or an `ELSEWHERE` crosses only a secure connection: TLS, the loopback, memory, or a broker whose two
links are secure. Anywhere else the call fails before it goes, with `DESTINATION_UNREACHABLE`.

`Credential.Elsewhere(value)` stands for a credential the transport carries beside the envelope. Over HTTP it
is the `Authorization` of each `POST`. Over WebSocket it is the `Authorization` of the upgrade, so one
connection carries one, and changing it means connecting again. Here `SignIn` returns your upgrade's
credential, and `port` is the server's port:

```csharp
// one source for the upgrade's credential and the router's default, renewed together
var token = await SignIn();
client.Router.Credential = Credential.Elsewhere($"Bearer {token}");
client.Router.CredentialWithdrawn += async (_) =>
{
    token = await SignIn();
    client.Router.Credential = Credential.Elsewhere($"Bearer {token}");

    // a new connection, whose upgrade carries the new credential
    await client.Reconnect();
};
await client.Connect(new WebSocketTransportClientConnectOptions
{
    Host = "localhost",
    Port = port,
    Credential = new((_) =>
    {
        return ValueTask.FromResult($"Bearer {token}");
    }),
});
```

A connect's `Credential` is a string, or `new(…)` of a function asked for one at each attempt, reconnections
included. Attempts that share a function wait for each other, so stop when its token is cancelled. The
router's credential must hold the same bytes as the upgrade, or the call fails before it goes. A server reads
no credential from an upgrade with an `Origin`.

### TLS and localhost

A client takes `Tls`, a `TlsOptions`, among its transport's options: `Authorities`, `Certificate` and `Key`,
each PEM text. The authorities replace the platform's roots, and the certificate and its key authenticate the
client. A connect without `Secured = true` stays in the clear and leaves `Tls` unused. A broker's adapter takes
the same options with a TLS URL, under one limit: on Linux it presents the certificate without its
intermediates, and on Windows it needs them in the user's `CA` store
([support matrix](../../docs/support.md#differences)).

`localhost` and the names under `.localhost` go to the machine itself, `127.0.0.1` then `::1`, without asking
a resolver or a proxy
([0054](../../docs/decisions/0054-a-client-connects-the-loopbacks-names-to-the-loopback-itself-through-no-resolver-and-no-proxy.md)).

You can give a client an `HttpMessageHandler` of your own as `Handler`. It keeps its own TLS, proxy and
resolver, so a `Tls` beside it is refused, and a handler that sends `localhost` elsewhere gets your
credential, in the clear. Set `AllowAutoRedirect = false` on it, or the client is refused. You dispose of it
yourself.

## A server

Start the server's transport on `port`:

```csharp
await using var server = new WebSocketServer<string>(new WebSocketServerOptions
{
    Server = new ServerOptions { CloseOnCommandTimeout = true },
});

await server.Transport.Start(new TransportServerStartOptions { Port = port });
```

`CloseOnCommandTimeout` closes a connection whose client leaves a command unanswered. The type parameter is
what a session keeps. `HttpServer<TData>` is the same server over HTTP. `Port` is 80 unless you give one, and
`FindOpenPort = true` takes any free port. `Start` returns the address.

A server leaves the process's signals to your program. Hear them yourself, and call `Stop` before you exit. With
no handler, SIGINT or SIGTERM ends the process at once and cuts its connections:

```csharp
var stopping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

void Hear(PosixSignalContext context)
{
    context.Cancel = true;
    stopping.TrySetResult();
}

using var interrupt = PosixSignalRegistration.Create(PosixSignal.SIGINT, Hear);
using var terminate = PosixSignalRegistration.Create(PosixSignal.SIGTERM, Hear);

await stopping.Task;
// each connection closed with 1001, going away
await server.Transport.Stop();
```

Register them before `Start`, so a signal amid the start is heard too. `beadc init` writes a `main` that does.

The router's `Error` tells what went wrong in a call, an exception your resolver throws included, of which the
client learns only `PROCEDURE_FAILED`. The transport's tells what went wrong on a connection:

```csharp
server.Router.Error += (reason, connectionHandle) =>
{
    Console.Error.WriteLine($"router, {connectionHandle ?? "no connection"}: {ErrorLine.Of(reason)}");
};
server.Transport.Error += (reason, connectionHandle) =>
{
    Console.Error.WriteLine($"transport, {connectionHandle ?? "no connection"}: {ErrorLine.Of(reason)}");
};
```

When a listener of the transport throws, the transport's `Error` tells it. When a listener of the router, the
services or the sessions throws, the router's does. The next listener is still called. What a listener of
`Error` itself throws is dropped. An `async` lambda given to an event is `async void`, and an exception it
lets out ends the process, so catch inside it. The analyzer
[VSTHRD101](https://microsoft.github.io/vs-threading/analyzers/VSTHRD101.html), in
`Microsoft.VisualStudio.Threading.Analyzers`, finds such a listener when you build.

### Where it listens

`Start` listens on `localhost` unless you give it an `Address`: `127.0.0.1` and `::1`, on one port. An address
is `localhost` or an IP address, and any other name is an `ArgumentException`. A container, or any server
another machine reaches, says `0.0.0.0` or `::`.

A server left on `localhost` never answers another machine. The network refuses or resets the connection, so
no Bead refusal tells you. When a remote client cannot connect, check the address first.

TLS usually ends at a proxy in front of the server. The HTTP server can also end it, with the
`X509Certificate2` you give as `Certificate`. A server on the loopback counts as secure. When a proxy stands
in front, say what it does among the transport's options: `Secure = true` when it ends TLS, `Secure = false`
when it runs on the same machine and serves the network in the clear.

### Hosts, origins and proxies

A server accepts `localhost`, the names under `.localhost` and IP addresses as a request's host. Name any
other host in `Hosts`, without a port: a public name, a compose service's, a Kubernetes Service's. The others
are refused `403 host-refused`, which stops a page from rebinding its name to your server. By default, Caddy
and Traefik pass on the host the client asked for, and nginx sends the one its `proxy_pass` names.
`Hosts = ["*"]` accepts every host, and makes none of them the server's own origin.

A request whose `Origin` is not the server's own is refused `403 origin-refused` unless `Origins` names it,
such as `https://app.example`. The HTTP server answers CORS to those origins and no other. There is no
wildcard for origins, and `null` is refused.

Behind a proxy, every client has the proxy's address, and a server takes 64 connections from one address by
default. List your proxies in `TrustedProxies`, by address or by network, and the server reads the client's
address from `X-Forwarded-For`. Count in `UnnamedProxies` the ones whose addresses their platform does not
publish:

```csharp
// a sidecar on the loopback, listed, and Heroku's router before it, its addresses unpublished, counted
var server = new HttpTransportServer(new HttpTransportServerOptions
{
    TrustedProxies = ["127.0.0.1"],
    UnnamedProxies = 1,
});
```

Do not count a proxy you list. A client that can reach the server without going through a counted proxy can
write its own address there, so list the proxies instead if yours is reachable that way
([0030](../../docs/decisions/0030-a-server-believes-x-forwarded-for-from-the-proxies-it-names-and-counts.md)).

`Refusal` leaves out what HTTP itself refuses, such as a malformed request's bare 400. It tells each request
the transport refuses by a rule of Bead's, with what to add to `Hosts` or `Origins`, and never a credential:

```csharp
server.Transport.Refusal += (refusal) =>
{
    Console.Error.WriteLine($"refused {refusal.Status} {refusal.Reason}: authority {JsonSerializer.Serialize(refusal.Authority)}, origin {JsonSerializer.Serialize(refusal.Origin)}, from {refusal.Address}:{refusal.Port}");
};
```

Those strings come from the client, so quote them in a log. A page's WebSocket sees only its close, 1006.

### Credentials and sessions

Set `VerifyAccessToken` and `Audiences` on the server's credentials to accept a connection's access
token. The verifier gives the token's claims. The server uses them to open the connection's
session and count the time it has left (spec 13.11, 13.13).

`ServerOptions.Credentials` says what the server verifies. A `JWT` needs `Audiences`, and `Keys`, a `KeySet`
that asks your code for the keys of the issuers it names, or both. It must be an access token as RFC 9068
defines it, signed with `ES256` or `HS256`. An `ELSEWHERE` needs `Verify`, which gives an `ElsewhereSession`,
or `null` when the credential does not hold. A scheme you gave nothing for is refused
`CREDENTIAL_UNSUPPORTED`. The
[cookbook](../../docs/guides/cookbook-realtime.md#authenticate-calls-with-a-jwt-and-admission-hooks) has the
code, from the keys to an admission hook.

Each call runs in one session. A call that presents a `JWT` or an `ELSEWHERE` runs in that credential's
session, and `Session.Data` holds a `JWT`'s claims, a `JsonElement`. Any other call runs in its connection's
session, when a procedure has opened one with `server.Sessions.Set`. A session has two inactivity timeouts,
infinite unless you give them. The connection's closes the connection. The session's ends the session and its
subscriptions, and the connection stays.

`server.RequireSession` is the admission that lets in only a call with a session. `server.Router.EndSession`
ends a credential's session before its time, and `EndSessionsOf` every session of an issuer, when one of its
keys leaks. A credential that still holds opens a new one.

A resolver, a hook and a relay's `BeforeRoute` see a `JWT`'s scheme and never its token. The router tells each
call it refuses for its credential or its admission:

```csharp
server.Router.AccessRefused += (refusal) =>
{
    Console.Error.WriteLine($"access refused {refusal.Stage} {refusal.Code} {refusal.Reason ?? refusal.Hook}: {refusal.ServiceId}/{refusal.ProcedureId} from {refusal.Address}:{refusal.Port}");
};
```

`Reason` is one of Bead's words, and `Hook` the name of the admission hook that refused. Every token a scanner
tries is an event, so limit what you write. The rules are in
[the specification, section 13](../../spec/spec.md#13-sessions).

### Bounds and health

Over WebSocket and HTTP, a server bounds what a client can hold of it: 10,000 connections, 64 from one
address, 256 MiB of messages still coming in, and a sender or a reader slower than 240 bytes a second once 5
seconds have passed. Each is an option of the transport, with its default in its doc comment. Past one, the
server refuses the request or drops the connection, and tells it on the transport's `Refusal` or `Error`.

Two more timeouts close a silent connection over HTTP. `HttpServer<TData>` closes one that has no session after
30 seconds, unless its client listens. `ConnectionInactivityTimeout`, in `ServerOptions`, changes that, and a
WebSocket server takes it too, with none by default. The transport's `InactivityTimeout` closes any connection
that has had no exchange under way for 5 minutes.

`await server.Gauges()` counts what each layer holds now, and `await server.Health()` gives the verdict:
`Fail` for a leak or something that should never be, `Warn` when a count reaches 80% of its ceiling, `Pass`
otherwise. The library opens no endpoint for them, so serve them where you want.

## Services

beadc generates a descriptor for each procedure of a `.proto` service, and a class for each end.
[The builder's README](../../builder/README.md#the-generated-code) names what it writes, and
[Getting started](../../docs/guides/getting-started.md#the-resolvers) writes a server's resolvers.

`On` gives a procedure its resolver, and `Offer` binds the service to one server. `On` also takes a service's
resolvers at once, the `HelloResolvers` beadc generates, which has a required member for each procedure. A
client takes its commands' resolvers the same way, as `HelloCommandResolvers`. A resolver answers with a
result, a failure its procedure lists, or a refusal of admission. It runs on the thread pool, so two calls can
run at once, and what they share needs a lock. `request.Signal` is cancelled when the client cancels or its
connection closes, since the answer would go nowhere. `ProceduresWithoutResolver()` lists what nobody answers
yet. A call to one of them gets `PROCEDURE_UNKNOWN`, or `SERVICE_UNKNOWN` when no procedure of the service has
a resolver.

On the server, `Notify` reaches every subscriber. `To(connectionHandle)` narrows it to one connection,
`ToEach(connectionHandles)` to each connection of a list, and `ToOthers(connectionHandle)` to every connection
but one. Each gives a `Notify` of its own, and `Filter`, in `NotifyOptions`, narrows it further. A notification
to a handle no connection has reaches nobody. `Outbound` holds all four as delegates, so a test can give a
resolver one of its own.

To write a resolver in a file of its own, make it a function of what your application gives it, then of what
the service sends. This is the form `beadc init` writes. Here `hello` is the generated
`HelloServer` and `dependencies` is your application's `Dependencies`:

```csharp
hello.On(HelloProcedures.SayHello, SayHello.Of(dependencies, hello.Outbound));

internal sealed class Dependencies(ConcurrentDictionary<string, bool> greeted)
{
    public ConcurrentDictionary<string, bool> Greeted { get; } = greeted;
}

internal static class SayHello
{
    public static ServiceResolverCallback<SayHelloRequest, SayHelloResponse, HelloFailures.SayHello> Of(Dependencies dependencies, HelloOutbound hello)
    {
        return async (request, response) =>
        {
            dependencies.Greeted[request.ConnectionHandle] = true;
            await response.Answer(new SayHelloResponse { Greeting = $"Hello, {request.Payload.Name}!" });
        };
    }
}
```

A command's resolver is given the service's client class instead of its `Outbound`. `Dependencies` takes its
members by its constructor so that ASP.NET Core's container can make it: the container fills a constructor's
parameters, and leaves a `required` member unset without an error.

A filter reads the subscriber's `ConnectionHandle` and its `Session`: the session its subscription is in as the
notification goes, with its `Data`, its `End` and its `Identifier`. A subscriber in no session has none. Once a
client renews its `JWT`, `Session.Data` holds the claims of the token that ends last. An `ELSEWHERE`'s session
holds what your verifier made of the last call, and no data once that credential has ended.

To withdraw a role before its token ends, refuse that token's `jti` in both the hook and the filter, then call
`server.Router.EndSession(identifier)`. Ending the session alone is not enough: a token that still holds opens
a new one.

A command goes to one connection, by `To(connectionHandle).Command.<Name>`, and fails when that connection is
closed.

On the client, a call takes its payload, then its options, as in
`await hello.SayHello(new SayHelloRequest { Name = "Bead" })`. The options take a `Timeout`, 5 seconds by
default, a `CancellationToken` that cancels the call at the server too, a `Credential` and a `DestinationId`.

A call that fails or is refused throws a `FailureException`. `HelloFailures.Is(exception, …)` recognizes one of
the service's own, and `exception.Failure` has the scope, the code and the detail of any. A call that gets no
answer in time throws a `TimeoutException`, a cancelled one an `OperationCanceledException`, and one whose
connection closed a `DisconnectException`. A peer writes its detail, so print it through `Escaped.Of`.

The server checks a message's protovalidate rules before the resolver runs, and answers `PAYLOAD_INVALID`.
`Violations.Of(failure)` reads the violations back. With `Validates = true`, a client also checks before it
sends.

A `FailureException`'s `Message` is for a person. It names the code, then gives the detail, escaped, on one
line, which for a `PAYLOAD_INVALID` is its violations. A program reads the code and the violations, never the
message.

`ErrorLine.Of(exception)` gives any exception's message as one line, with nothing in it that acts on a terminal.
A log that puts the line in a quoted or a JSON field encodes it as it does any text, since a `"` in it is left as
it is.

`Reporter.Attach(server, report)` gives one function what a server's router and its transport report, a `PartReport`
each: its `Line`, and the error, the connection or the refusal it comes from. `Reporter.Of("client", report)` is a
listener of `Error` that gives it what a client's router or its transport reports.

`hello.Notifications.CountDown.Register(payload, callback)` subscribes, and the registration's
`Unregister()` takes the callback away. With a window of 1, as in the client above, the server sends the next
notification once your callback's task has completed. Without one, callbacks start in order and can overlap.
[The specification, section 11](../../spec/spec.md#11-subscriptions-and-pacing) says what a paced queue keeps.

A client subscribes to a procedure once. While that subscription stands, a second callback joins it and
sends no request, so its payload goes nowhere. A callback of another client side built on the same client,
of the same revision of the contract, joins it too, so two client sides that ask for different things take a
client each. A notification asked for again at another revision is refused, so a side of another revision
takes a client of its own. If the first registration fails or is cancelled before it is answered, the ones
that joined it meanwhile fail with it. Register them again.

A payload whose envelope would pass 1 MiB goes as a transfer, in chunks, except over HTTP. `RouterLimits` sets
the bounds of a router, listed in [the specification, 12.2](../../spec/spec.md#12-transfers), and both ends
must be given the same ones.

Without beadc, you write the descriptors yourself, `RequestProcedure` and `CommandProcedure`, and give them to
`ServiceServer` and `ServiceClient`. A payload is read by a codec: `PayloadCodecs.Raw`, `.Text` or `.Json`,
`ProtoCodecs.Of<T>()` for a protobuf message, or your own with `PayloadCodecs.Of`.

### Relays

A server can pass a call on to what stands behind it. `server.Router.RegisterDestination` registers a client's
router, or a `ConnectionTarget` for a connection of the server's own, and the client picks it with
`DestinationId`.

By default a relay admits only a call that presents a `JWT` or an `ELSEWHERE`, which it forwards for the
destination to verify. A destination registered without an `Audience` takes neither. To let a call in on its
session at the relay, check the destination in `BeforeRoute`. Here `Account` is your session data,
and its `Reaches` method says which destination it may call:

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

Such a call runs at the destination in the session the relay holds there. `server.ShareLegBSession`, given as
`BeforeRoute`, lends that session to every requester with a session at the relay, at every destination.

A destination registered on a connection dies with it, and keeps its id until you unregister it. When the same
device comes back, register its new connection with `Replaces`.
[The specification, section 14](../../spec/spec.md#14-relays) has the rest.

## Transports

`Client<TTransport>` and `Server<TData>` take any transport. `WebSocketClient`, `BeadHttpClient` and their
servers are those two over their own.

Both ends of a WebSocket ping a connection that has been silent for `Heartbeat`, 30 seconds by default, and
drop it when neither a pong that echoes the ping nor a message comes within another. HTTP is for the networks
that let no WebSocket through. Each
envelope goes in a request of its own, and the client keeps one more open, a listen, through which the server
sends its notifications and commands. `IsListening = false` on the client turns that off: its subscriptions
are then refused, and a command to it fails.

Each server over WebSocket or HTTP is a Kestrel application of its own, on its own port. One port for both
takes a proxy in front.

`MemoryTransportClient` connects to a `MemoryTransportServer` of the same process. `JoinedTransportServer`
makes one server transport of several, so one server, its sessions and its services answer on all of them.
Start each transport yourself, at its own address. Two transports of one type are refused.

A server transport also takes `Procedures`, the ones it answers. A call to any other gets the answer of a
procedure that does not exist. beadc writes that list for each transport `beadc.yaml`
[names](../../builder/README.md#several-packages-from-one-contract). Hello's list is `ServedProcedures.WebSocket`:

```csharp
await using var webSocket = new WebSocketTransportServer(new WebSocketTransportServerOptions { Procedures = ServedProcedures.WebSocket });
```

A broker's server transport takes `ProceduresByName` as well, a list for each name it serves.

### Over a broker

A participant is one link to a broker, through an adapter. Its transports serve names and connect to names:

```csharp
var broker = new MemoryBroker();
await using var serving = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "server" }));
await using var calling = new BrokerParticipant(broker.Adapter(new MemoryBrokerAdapterOptions { Id = "client" }));
await using var transport = serving.Server(new BrokerTransportServerOptions { Names = ["interop"] });
await using var client = new Client<BrokerTransportClient>(calling.Client());

await transport.Start();
await client.Connect(new BrokerTransportClientConnectOptions { Server = "interop" });
```

With `IsInGroup = true`, the broker places each new connection on one of the servers that share the name. The
connection then stays between its two ends. `Connect` fails with a `ConnectException` when the broker says that
no server has the name. When it does not say so, as when a RabbitMQ queue holds the request, `Connect` ends with
a `TimeoutException`, after 10 seconds by default.

When the link is lost, every connection of the participant closes, and the participant links itself again. It
tries without end unless `Reconnect` bounds it, or stays down with `Reconnects = false`. When another link
takes over its id, it stays down until you start it again. You can start a participant again after `Stop`, not
after its dispose. Its adapter needs no dispose of its own.

A server transport's `Error` also tells each report of its participant, after the transport's own dispose too.
Declare what its handlers use, a log for instance, before the participant, so that `await using` closes it last.

`MemoryBroker` is a whole broker in one process, for tests. `Fault` makes it hold, drop or repeat a message,
and an adapter's `Lose` and `TakeOver` end its link.

#### MQTT 5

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

The URI is `mqtt`, `mqtts`, `ws` or `wss`. The id is the MQTT Client Identifier and User Name, 1 to 64 letters,
digits, `-` or `_`. Authenticate with `Password`, with `PasswordProvider`, asked at each link, or with a TLS
client certificate, which sends no User Name.

A password over `mqtt` or `ws` to another machine is refused, a container's name included, unless you say
`SecuredElsewhere = true`. That adds no TLS: it says that something the adapter cannot see protects the link.
The link still counts as in the clear for a call's `JWT` or `ELSEWHERE`, unless it is a server's and its
transport says `Secure = true`.

By default a message is delivered at least once, and the participant drops the repeats. The access rules,
queue bounds and other settings the broker needs are in
[the specification, 15.31](../../spec/spec.md#mqtt-5).

#### AMQP 1.0

`AmqpBrokerAdapter`, in `Bead.Transport.Amqp`, takes its place for a RabbitMQ 4, over `amqp` or `amqps`. The
same rules hold for the id, the password and `SecuredElsewhere`, and here one of a password, a provider or a
client certificate is required. The broker must already have the exchange and a queue for each name, which
[the specification, 15.38](../../spec/spec.md#amqp-10-on-rabbitmq-4) lists.

## The HTTP/JSON gateway

A gateway answers a service's procedures as plain HTTP and JSON, for callers that do not speak Bead. beadc
writes its routes, its OpenAPI document and an HTTP client into `BeadHttp.cs` when an output of `beadc.yaml`
has a [`gateway`](../../builder/README.md#http-and-the-openapi-document). Join your `webSocket` server
transport to the memory transport, and give the gateway BeadHttp.cs's `HttpRoutes`:

```csharp
await using var memory = new MemoryTransportServer();
await using var server = new Server<string>(new JoinedTransportServer([memory, webSocket]));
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

The gateway is one more client of your server, over memory, so each call meets the same admission and the same
payload rules. Each request gets its own connection, so a session a procedure opens ends with the request.

Every procedure a client calls answers `POST /api/<Service>/<procedure>`, whatever other routes
`google.api.http` gives it. Guard a procedure with its admission: a proxy's rule on one path leaves the others
open. The document is at `/openapi.json`. `http.prefix` in `beadc.yaml` changes `/api`.

A request's `Authorization` is presented as an `ELSEWHERE`. With
`Authorization = GatewayAuthorization.BearerJwt`, a `Bearer` token is presented as a `JWT`. A failure is an
`application/problem+json`.

The gateway takes the hosts, origins, proxies and bounds an HTTP server takes. Build them once with
`HttpPolicy.Of` and give the result to both as `Policy`.

To answer on your own ASP.NET Core application, map it with `endpoints.MapBeadGateway(gateway)` in place of
`Start`. It is the application's fallback, and answers 404 to a path that is not its own. A middleware that
reads the body before the gateway must buffer it with `EnableBuffering`, or the call is answered 500. Your
application's Kestrel decodes a request's fields, and by default answers 400 to one that is not UTF-8. If you
give it a `RequestHeaderEncodingSelector`, return `null` for `Content-Length`: with an encoding given for that
field, Kestrel takes a control character beside its digits. Mounting
the WebSocket or HTTP server in an application of yours is ahead.

The generated `<Service>HttpClient` calls a gateway through `HttpClient`, on the default routes. Each procedure
is a method, and one that notifies has a `Subscribe…` method that you read with `await foreach`. It throws the
same `FailureException` and never reconnects. [`spec/transcoding.md`](../../spec/transcoding.md) has the rest.

## Debugging and metrics

`client.Services` and `server.Services` raise `Debug` for each step of each call: its direction, its type, its
procedure, how long it took, and what went out or came in. A router's `Debug` tells each envelope, and a broker
participant's each parcel. Of a credential, they show the scheme alone. While nobody listens, each call, envelope
or parcel costs one check.

ASP.NET Core's own diagnostics, which OpenTelemetry's instrumentation reads, show a request of Bead's own
listeners as Kestrel decoded it. Each octet of a field is one Latin-1 character, so `Montréal` sent in UTF-8
reads `MontrÃ©al`. A `Connection` that holds a control character or an octet past ASCII reads
`U+0001, close, keep-alive`, whatever its client sent, in a head Bead refuses and in a trailer it takes. Kestrel
itself refuses a head whose field holds a NUL, and an observer gets its `BadRequest` event alone, without the
request's fields.

`DebugFilters` wraps a listener so it hears part of it, in the words of
[`spec/debugging.md`, section 6](../../spec/debugging.md#6-the-filter). A `MetricsRegistry`, given to a client
or a server in its options, counts calls, notifications and durations, and the
[cookbook](../../docs/guides/cookbook-realtime.md#expose-prometheus-metrics-from-net) serves its text to
Prometheus.

The same text can carry gauges and counters of your application's own. Declare each family once on the
registry, and hand its samples to `Exposition`:

```csharp
var metrics = new MetricsRegistry();
var jobs = metrics.DeclareGauge("app_jobs", new MetricFamilyOptions
{
    Help = "How many jobs a queue holds, by queue.",
    LabelNames = ["queue"],
});
var queued = new Dictionary<string, int> { ["mail"] = 3, ["print"] = 0 };

var text = metrics.Exposition([
    new MetricReading
    {
        Family = jobs,
        Samples = [.. queued.Select(queue =>
        {
            return new MetricSample
            {
                Value = queue.Value,
                Labels = new Dictionary<string, string> { ["queue"] = queue.Key },
            };
        })],
    },
]).Text;
```

A name or a label the format or Bead keeps is refused as it is declared, with the reason. The registry keeps
no sample, so a value you no longer know is one you leave out. A sample at fault, such as one that misses a
label, is left out alone, and `bead_exposition_samples_left_out` counts it by family
([section 12.9](../../spec/debugging.md#12-the-exposition)).

## Inside the solution

`Bead.slnx` holds every project but the benches and the two conformance testees.

| Folder                                                     | What it holds                                                                                                                            |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `src/Bead.Core`                                            | The codec, the routers, the services, the sessions, the relay, the memory transport and a broker's core, with no framework               |
| `src/Bead.Protobuf`                                        | The codec of a protobuf message and the validators beadc's code calls, over Google.Protobuf                                              |
| `src/Bead.Transport.WebSockets`, `src/Bead.Transport.Http` | A client and a server each, the server on Kestrel                                                                                        |
| `src/Bead.Transport.Mqtt`, `src/Bead.Transport.Amqp`       | A broker's adapter each, over MQTTnet and AMQPNetLite                                                                                    |
| `src/Bead.Transcoding`, `src/Bead.Transcoding.Http`        | The mapping between HTTP, JSON and a call, then the gateway on Kestrel                                                                   |
| `interop/`                                                 | The service every side serves alike, and its server, which the other sides call                                                          |
| `tests/`                                                   | The tests of the projects and of the interop, the builder's C# output compiled as a consumer would, and what several test projects share |
| `tools/`                                                   | The house analyzer, the benches, the fuzz targets and the two testees                                                                    |

A transport that needs a framework or a library has a project of its own. `src/Bead.Core` has one folder for each
subject, under the name every side gives it, which
[decision 0047](../../docs/decisions/0047-every-side-shows-one-public-surface.md) lists. Its types all stay in
the namespace `Bead`.
[Decision 0007](../../docs/decisions/0007-csharp-interfaces-blocks-two-parameters-no-warning.md) has the rules
the code keeps, and [Building Bead](../../docs/building.md#c) the commands, the interop and the brokers' tests.

A router's state is touched by one task at a time, on a scheduler of its own, as JavaScript runs on one thread.
Resolvers and notification callbacks never run there, so one that blocks stalls no router.

A stack runs on one clock, a `TimeProvider` given to the transport as `Clock`, which every other layer reads. A
test gives a `FakeTimeProvider`. What bounds the platform's socket, a heartbeat or a close, stays on the real
clock ([0011](../../docs/decisions/0011-every-side-takes-its-time-from-a-clock-it-is-given.md)). An analyzer
refuses the platform's clock in `src`, but where a stack starts.

Most types carry the name of their TypeScript module in PascalCase, so
[Following a call](../typescript/README.md#following-a-call) reads the same here.

### The parts of the core, the manager and the HTTP server

`RouterCore`, `ServiceManager` and `HttpTransportServer` are each made of parts. A part is a private type
nested in its owner, in a file named after both, and nothing outside the owner reaches it. The exception is
`RouterLimits`, which is public.

| TypeScript module             | C# file                                  | What it holds                                                                                                                         |
| ----------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `router/requester.ts`         | `RouterCore.Requester.cs`                | The calls this side starts: their request, their call ids and timers, their cancel, and the answer paired with its call               |
| `router/writer.ts`            | `RouterCore.Writer.cs`                   | What goes to the transport: an envelope held to its limits, traced, with its credential, and the session announced to each connection |
| `router/payload-placement.ts` | `RouterCore.PayloadPlacement.cs`         | How a payload goes: whole, as a transfer, or refused `PAYLOAD_TOO_LARGE`                                                              |
| `router/limits.ts`            | `RouterLimits.cs`                        | The router's limits over their defaults, checked together                                                                             |
| `service/trace.ts`            | `ServiceManager.Trace.cs`                | The steps a call tells `debug`                                                                                                        |
| `service/requester.ts`        | `ServiceManager.Requester.cs`            | The calls the manager makes: their options, their value written, their answer decoded, the close on timeout                           |
| `service/resolver.ts`         | `ServiceManager.Resolver.cs`             | A procedure's resolver: the request admitted and decoded, its callback run, its one answer                                            |
| `http/request-exchange.ts`    | `HttpTransportServer.RequestExchange.cs` | One envelope's exchange: its body read under its limits, the request handed on, its answer awaited. C# also writes the answer here    |
| `http/server-fields.ts`       | `HttpTransportServer.ServerFields.cs`    | The fields a request carries, read and checked, and those of every answer                                                             |

The owner keeps the rest. The core receives, checks and dispatches envelopes. The manager holds its events, its
notifications and the registrations. The HTTP server holds the connections, their tokens, the listens and the
outboxes.
