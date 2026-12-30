# Bead, on the TypeScript side

`@francisdesjardins/bead` is Bead for TypeScript: a client and a server over WebSocket, HTTP, a Web Worker,
memory, MQTT 5 or AMQP 1.0, and a gateway that answers the same procedures over HTTP and JSON. It has no
dependency and imports no framework.

Most projects write a `.proto` and let [`beadc`](../../builder/README.md) generate the typed client and
server. [Getting started](../../docs/guides/getting-started.md) goes that way, from an empty folder. This
README covers the runtime the generated code stands on, which you can also use by hand. What goes on the
wire is in [the specification](../../spec/spec.md), and what each side has is in the
[support matrix](../../docs/support.md).

## Install

Take the tarball of a [GitHub release](https://github.com/francisdesjardins/bead/releases).
[Installing Bead](../../docs/guides/installing.md#typescript) gives the commands, how to check what you
downloaded, and the packages some features need, such as `ws`. You need Node 24.9 or later, or a browser.

The package has no root entry. You import from its subpaths:

| To                                                | Import from `@francisdesjardins/bead/…`                                                  |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| connect a client                                  | `websocket-client`, `http-client`, `worker-client`                                       |
| run a server                                      | `websocket-server`, `http-server`, `worker-server`                                       |
| serve and call typed procedures                   | `service`, and `proto` for protobuf payloads                                             |
| build a client or a server on any other transport | `client`, `server`, and the transport's own entry                                        |
| connect through a broker                          | `broker-participant`, with `mqtt-broker-adapter`, `amqp-broker-adapter`, `memory-broker` |
| answer over HTTP and JSON                         | `http-gateway`                                                                           |

`exports` in [`package.json`](package.json) lists them all, each layer's own entry among them.

## A client

Connect the client to the server's `port`:

```ts
const client = createWebSocketClient();

client.services.on('debug', (error, info) => {
  console.log(info.direction, info.procedureName, error);
});
await client.connect({ host: 'localhost', port });
```

`client.services` makes the calls, `client.router` holds the client's credential, and `client.transport` the
connection. `createHTTPClient` gives the same client over HTTP. `pathname` is `/` by default over WebSocket
and `/bead` over HTTP, and `secured: true` connects over TLS.

Dispose of a client you no longer need, with `await using` or `client[Symbol.asyncDispose]()`. It is final:
calls still waiting reject with a `DisconnectError`, and the transport connects no more.

A browser's `WebSocket` and Node's global one work as they are. In Node, you can give the client `ws`'s
instead, as `transport: { WebSocket }`. Only `ws` lets a WebSocket client send heartbeats of its own, bound
the messages it reads or the time its close takes, take `tls`, or present a credential on the upgrade.

### Reconnecting

Nothing reconnects a client by itself. Call `client.reconnect()` from the transport's `close` event, whose
first argument says whether the close was clean. It connects again with the last connect's options, up to 5
times, a second apart. `delay` and `maximumAttempts` change that, `signal` cancels it, and `tap` hears each
delay. The transport emits `reconnect` once for each `reconnect()`, before its first attempt. On a
connection still open, that is the only sign it was replaced: no `close` comes.

A subscription ends with its connection. The services tell each one through `dropped`, and the application
subscribes again. The
[reconnection recipe](../../docs/guides/cookbook-realtime.md#survive-a-dropped-connection) is a whole client
that does it.

A listener of the transport's that throws is reported on the transport's `error`. A listener of the
router's, the services' or the sessions' is reported on the router's `error`. The next listener is still
called. A promise a listener returns is yours to catch: Node ends the process on an unhandled rejection.

### Credentials

Set `accessToken` on a client to authenticate its connection with an access token from your
identity provider. The first call that uses the connection's session waits for authentication.
The client renews it before it ends. A call or notification registration can explicitly give
none to go without waiting. See [the access-token example](../../docs/guides/cookbook-realtime.md#authenticate-with-your-identity-providers-token).

A client can present a credential with each call. Give a `JWT` as the client's default, and renew it when
the router withdraws it. Here `token` is the signed credential and `signIn` returns a fresh one:

```ts
const client = createWebSocketClient({ credential: { scheme: CredentialScheme.JWT, token } });

// the call that renews presents none: until a default is given again, a call that would present it fails
client.router.on('credentialWithdrawn', () => {
  void signIn({ credential: { scheme: CredentialScheme.NONE } }).then((renewed) => {
    client.router.credential = { scheme: CredentialScheme.JWT, token: renewed };
  });
});
```

A default is withdrawn when a call that presented it is refused `SESSION_REQUIRED`. Until you set
`router.credential` again, every call that would present it fails before it goes. Set it to `undefined` to
go on without one. A call's own `credential` wins over the default, and `CredentialScheme.NONE` presents
none.

A call can also present the session its connection's server announced, with
`{ scheme: CredentialScheme.OPAQUE }`. It is never the default. A call that presents nothing runs in
whatever session its connection holds.

A `JWT` or an `ELSEWHERE` crosses only a secure connection: TLS, the loopback, a worker, memory, or a broker
whose two links are secure. Anywhere else the call fails before it goes, with `DESTINATION_UNREACHABLE`.

`ELSEWHERE` stands for a credential the transport carries beside the envelope. Over HTTP it is the
`Authorization` of each request's `POST`. Over WebSocket it is the `Authorization` of the upgrade, which
only `ws` can write, so a page presents a `JWT`. One connection carries one such credential, so changing it
means connecting again. Here `signIn` returns the credential and `port` is the server's port:

```ts
import { WebSocket } from 'ws';

// one source for the upgrade's credential and the router's default, renewed together
let token = await signIn();
const elsewhere = () => {
  return { carried: `Bearer ${token}`, scheme: CredentialScheme.ELSEWHERE } as const;
};
const client = createWebSocketClient({ credential: elsewhere(), transport: { WebSocket } });

client.router.on('credentialWithdrawn', () => {
  void signIn().then(async (renewed) => {
    token = renewed;
    client.router.credential = elsewhere();
    // a new connection, whose upgrade carries the new credential
    await client.reconnect();
  });
});
await client.connect({
  credential: () => {
    return elsewhere().carried;
  },
  host: 'localhost',
  port,
});
```

A connect's `credential` is a string, or a function asked for one at each attempt, reconnections included.
Attempts that share a function wait for each other, so stop asking when its `signal` aborts. The router's
`ELSEWHERE` must hold the same bytes as the upgrade, or the call fails before it goes. The server reads no
credential from an upgrade that carries an `Origin`.

### TLS and localhost in Node

A client takes `tls: { authorities, certificate, key }` among its transport's options, each PEM text. The
authorities replace the platform's roots, and the certificate and its key authenticate the client. Over
WebSocket it needs `ws`'s `WebSocket`. Over HTTP it needs `undici@^8.14.1`, and no `fetch` of your own. A
page takes none. Where `tls` cannot be used, building the client throws a `ProgrammerError`. A connect
without `secured: true` stays in the clear and leaves `tls` unused, with no error.

`localhost` and the names under `.localhost` go to the machine itself, `127.0.0.1` then `::1`, without
asking a resolver or a proxy. That holds in Node with `ws`'s `WebSocket`, and with undici installed when you
give no `fetch` or `WebSocket` of your own. Otherwise the platform resolves the name, and a resolver or a
proxy that sends it elsewhere gets your credential, in the clear
([0054](../../docs/decisions/0054-a-client-connects-the-loopbacks-names-to-the-loopback-itself-through-no-resolver-and-no-proxy.md)).

## A server

Give the server your verifier's `jwk` and the `port` to listen on:

```ts
const server = createWebSocketServer({
  credentials: {
    audiences: ['https://api.example.com'],
    keys: [{ algorithm: 'ES256', issuer: 'https://id.example.com', jwk }],
  },
});

server.router.on('error', (error, connectionHandle) => {
  console.error(connectionHandle ?? 'no connection', error);
});
server.transport.on('error', (error, connectionHandle) => {
  console.error(connectionHandle ?? 'the transport', error);
});
server.transport.on('refusal', ({ reason, status }) => {
  console.warn(`refused ${String(status)} ${reason}`);
});
await server.transport.start({ port });
```

The router's `error` tells what went wrong in a call. The transport's tells what went wrong on a connection,
and its `refusal` each request it refused. `createHTTPServer` gives the same server over HTTP. Dispose of a
server as you do a client.

Neither needs an option. A WebSocket server imports `ws` as it starts, so install that package. Without it,
`start` rejects with a `ProgrammerError`. To use another class, give it as `transport: { WebSocketServer }`.
An HTTP server listens on `node:http` unless its transport is given a `createServer`.

### Where it listens

`start` listens on `localhost` unless you give it an `address`: `127.0.0.1` and `::1`, on one port. An
address is `localhost` or an IP address. Any other name is a `ProgrammerError`. A container, or any server
another machine reaches, says `0.0.0.0` or `::`.

A server left on `localhost` never answers another machine. The network refuses or resets the connection, so
no Bead refusal tells you. When a remote client cannot connect, check the address first.

TLS usually ends at a proxy in front of the server. A server on the loopback counts as secure, and so does
an HTTP server built on `node:https` or on `node:http2`'s `createSecureServer`. When a proxy stands in
front, say what it does among the transport's options: `secure: true` when it ends TLS, `secure: false` when
it runs on the same machine and serves the network in the clear.

### Hosts, origins and proxies

A server accepts `localhost`, the names under `.localhost` and IP addresses as a request's host. Name any
other host in `hosts`, without a port: a public name, a compose service's, a Kubernetes Service's. The
others are refused `403 host-refused`, which stops a page from rebinding its name to your server.
`hosts: ['*']` accepts every host, and makes none of them the server's own origin.

A request whose `Origin` is not the server's own is refused `403 origin-refused` unless `origins` names it,
such as `https://app.example`. The HTTP server answers CORS to those origins and no other. There is no
wildcard for origins, and `null` is refused.

Behind a proxy, every client has the proxy's address, and a server takes 64 connections from one address by
default. List your proxies in `trustedProxies`, by address or by network, and the server reads the client's
address from `X-Forwarded-For`. Count in `unnamedProxies` the ones whose addresses their platform does not
publish:

```ts
// a sidecar on the loopback, listed, and Heroku's router before it, its addresses unpublished, counted
const server = createHTTPTransportServer({
  trustedProxies: ['127.0.0.1'],
  unnamedProxies: 1,
});
```

Do not count a proxy you list. A client that can reach the server without going through a counted proxy can
write its own address there, so list the proxies instead if yours is reachable that way
([0030](../../docs/decisions/0030-a-server-believes-x-forwarded-for-from-the-proxies-it-names-and-counts.md)).

`refusal` tells each refusal the transport judges, with its status, its reason, the host and origin asked
for and the client's address, never a credential. Listen on the HTTP transport `server`:

```ts
server.on('refusal', ({ address, authority, origin, port, reason, status }) => {
  console.warn(
    `refused ${String(status)} ${reason}: authority ${JSON.stringify(authority)}, origin ${JSON.stringify(origin)}, from ${String(address)}:${String(port)}`
  );
});
```

Those strings come from the client, so quote them in a log. A page's WebSocket sees only its close, 1006.

### Credentials and sessions

Set `verifyAccessToken` and `audiences` on the server's credentials to accept a connection's access
token. The verifier gives the token's claims. The server uses them to open the connection's
session and count the time it has left (spec 13.11, 13.13).

`credentials` says what the server verifies. A `JWT` needs `audiences`, and `keys`, a `keySet` that
fetches the keys of the issuers it names, or both. It must be an access token as RFC 9068 defines it, signed
with `ES256` or `HS256`. An `ELSEWHERE` needs `verify(carried, signal)`, which gives `{ id, data, end }`,
or nothing when the credential does not hold. A scheme you gave nothing for is refused
`CREDENTIAL_UNSUPPORTED`.

Each call runs in one session. A call that presents a `JWT` or an `ELSEWHERE` runs in that credential's
session, and `session.data` holds a `JWT`'s claims. Any other call runs in its connection's session, when a
procedure has opened one with `server.sessions.set`, and an `OPAQUE` that does not match it is refused. You
open it with two inactivity timeouts, `Infinity` unless you give them, so give the ones your security policy
asks for. The connection's timeout closes the connection. The session's ends the session and its
subscriptions, and the connection stays.

`server.requireSession` is the admission that lets in only a call with a session. Two calls end a
credential's session before its time: `server.router.endSession(identifier)` ends one, and
`endSessionsOf(issuer)` every session of an issuer, when one of its keys leaks. A credential that still
holds opens a new one.

The router tells each call it refuses for its credential or its admission through `accessRefused`, with the
stage, the code, the reason, the name of the hook that refused it, the procedure and the client's address, and
never the credential. The rules are
in [the specification, section 13](../../spec/spec.md#13-sessions), and the
[cookbook](../../docs/guides/cookbook-realtime.md#authenticate-calls-with-a-jwt-and-admission-hooks) follows
a `JWT` from client to hook.

### Bounds and health

Over WebSocket and HTTP, a server bounds what a client can hold of it: 10,000 connections, 64 from one
address, 256 MiB of messages still coming in, and a sender or a reader slower than 240 bytes a second once 5
seconds have passed. Each is an option of the transport, with its default in its doc comment. Past one, the
server refuses the request or drops the connection, and tells it on the transport's `refusal` or `error`.

A silent connection on which no procedure opened a session closes after `connectionInactivityTimeout`,
whatever credentials its calls present. It is 30 seconds in `createHTTPServer`, where a client that listens
is not silent, and without end in `createWebSocketServer`.

`server.gauges()` counts what each layer holds now, and `server.health()` gives the verdict: `fail` for a
leak or something that should never be, `warn` when a count reaches 80% of its ceiling, `pass` otherwise.
Neither names a connection. The library opens no endpoint for them, so serve them where you want.

## Services

A service is a set of procedures, each with a typed descriptor. beadc generates the descriptors of a
`.proto` service and a class for each end. By hand, you write them with `service`:

```ts
const { text } = PAYLOAD_CODECS;

export const GreeterFailures = failuresOf(7, { NOBODY_TO_GREET: 1 });

export const GreeterProcedures = Object.freeze({
  clock: commandOf({
    admission: 'none',
    failures: {},
    procedure: { procedureId: 9, procedureName: 'clock', serviceId: 7, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  news: requestOf({
    admission: 'session',
    failures: {},
    notification: text,
    procedure: { procedureId: 2, procedureName: 'news', serviceId: 7, serviceRevision: 1 },
    request: text,
    result: text,
  }),
  sayHello: requestOf({
    admission: { hook: 'polite' },
    failures: { NOBODY_TO_GREET: 1 },
    procedure: { procedureId: 1, procedureName: 'sayHello', serviceId: 7, serviceRevision: 1 },
    request: text,
    result: text,
  }),
});
```

`requestOf` declares a call the client makes, one it can also subscribe to when it has a `notification`.
`commandOf` declares a call the server makes to a client. `admission` is `none`, `session`, the name of a
hook the server provides, or several of the last two: `{ allOf: ['session', { hook: 'polite' }] }` asks them in
that order, and the first that refuses answers. `failures` lists the failures the procedure can answer, taken from the service's
catalogue.

A payload is read and written by a codec: `PAYLOAD_CODECS.raw`, `.text` or `.json`, `protoCodecOf(schema)`
from `proto` for a protobuf message, or your own with `payloadCodecOf({ decode, encode })`. A codec of yours
refuses what it cannot read with a `SyntaxError`, and what it cannot write with a `TypeError`.

### Serving

Offer the greeter on your Bead `server`. Use the caller's `connectionHandle` to send it a command:

```ts
const greeter = createServiceServer(GreeterProcedures, {
  admissions: {
    polite: {
      admits: ({ session }) => {
        return session !== undefined;
      },
      detail: 'a greeting needs a session',
    },
  },
});

greeter.on('sayHello', (request, response) => {
  return request.payload === ''
    ? response(null, GreeterFailures.of('NOBODY_TO_GREET', 'a name is needed'))
    : response(`Hello, ${request.payload}!`);
});
greeter.offer(server);

await greeter.notify.news('a new greeting', { key: 'latest' });
await greeter.to(connectionHandle).command.clock('now');
```

To write that resolver in a file of its own, use `definersOf`. It gives a definer for each procedure, a
command's included, which infers the resolver's types. You write one type, what your application gives its
resolvers. Here `IWeather` describes your weather service, `weather` supplies it, and `greeter` serves
the procedures above:

```ts
const resolver = definersOf<{ weather: IWeather }>()(GreeterProcedures);

export const sayHello = resolver.sayHello(({ weather }, { notify }) => {
  return async ({ payload }, response) => {
    await response(`Hello, ${payload}! It is ${await weather.today()}.`);
    await notify.news(`${payload} is here`);
  };
});

greeter.on('sayHello', sayHello({ weather }, greeter));
```

The second parameter is what the service sends: `notify`, `to`, `toEach` and `toOthers`. A command's resolver
is given the service's client instead. beadc generates the definers of each service, `helloDefiners` for
one named `HelloService`.

`on` gives a procedure its resolver, once. It also takes an object that has a resolver for each procedure,
under the procedure's name, and registers them all. One left out does not compile. A client takes its commands'
resolvers the same way. `offer` binds the service to one server, and `on` still works after it.
`proceduresWithoutResolver()` lists what nobody answers yet. A call to one of them gets `PROCEDURE_UNKNOWN`, or
`SERVICE_UNKNOWN` when no procedure of the service has a resolver.

A resolver answers with a result, a failure its procedure lists, or a refusal of admission. One that throws
is answered `PROCEDURE_FAILED`: the error goes to the router's `error`, and none of it to the client.
`request.signal` aborts when the client cancels or its connection closes, since the answer would go nowhere.

A hook runs before the payload is read. It is synchronous, sees the request's header and the call's session,
and admits only by returning `true`. A call it refuses is answered `ACCESS_DENIED` with its `detail`.

`notify.<name>` reaches every subscriber. `to(connectionHandle)` narrows it to one connection,
`toEach(connectionHandles)` to each connection of a list, and `toOthers(connectionHandle)` to every connection
but one. Each gives a `notify` of its own, and its `filter` option narrows it further. A notification to a
handle no connection has reaches nobody.

A filter reads the subscriber's `connectionHandle` and its `session`: the session its subscription is in as
the notification goes, with its `data`, its `end` and its `identifier`. A subscriber in no session has none.
Once a client renews its `JWT`, `session.data` holds the claims of the token that ends last. An `ELSEWHERE`'s
session holds what your verifier made of the last call, and no data once that credential has ended.

To withdraw a role before its token ends, refuse that token's `jti` in both the hook and the filter, then call
`server.router.endSession(identifier)`. Ending the session alone is not enough: a token that still holds
opens a new one.

A command goes to one connection, by `to(connectionHandle).command.<name>`, and fails when that connection is
closed. When nobody answers it in time, `closeOnCommandTimeout: true` on the server closes that connection.

### Calling

Give the greeter a Bead `client` for its calls. Here `render` displays each notification:

```ts
const greeter = createServiceClient(GreeterProcedures, client, { windows: { news: 1 } });

greeter.on('clock', (_request, response) => {
  return response('noon');
});

const greeting = await greeter.request
  .sayHello('Ada', { timeout: 2_000 })
  .catch((error: unknown) => {
    if (GreeterFailures.is(error, 'NOBODY_TO_GREET')) {
      return 'nobody';
    }
    throw error;
  });

await using news = await greeter.notifications.news('subscribe', (item) => {
  render(item);
});
```

A call takes its payload, then its options. The options take a `timeout`, 5 seconds by default, a `signal`
that cancels the call at the server too, a `credential` and a `destinationId`.

`on` answers the server's commands. A command resolver stays registered through a reconnection.

### Failures

A call that fails or is refused rejects with a `FailureError`. `GreeterFailures.is(error, name)` recognizes
one of the service's own. `error.isProtocol(codes)` recognizes the protocol's, such as `ACCESS_DENIED`, and
`error.isApplication(codes)` a service's by number, so the two sets of numbers never mix.
[The specification, section 8](../../spec/spec.md#8-the-protocols-codes) lists the protocol's codes and when
each is raised. A call that gets no answer in time rejects with a `TimeoutError`, a cancelled one with a
`CancelError`, and one whose connection closed with a `DisconnectError`.

beadc compiles a message's protovalidate rules into its procedure's descriptor. The side that answers checks
them before the resolver runs, and answers `PAYLOAD_INVALID`. `violationsOf(error)` reads the violations
back. With `validates: true`, a client also checks before it sends, and `failFast: true` stops at the first
violation.

`error.message` is for a person. It names the code, then gives the detail, escaped, on one line, which for a
`PAYLOAD_INVALID` is its violations. A program reads the code and the violations, never the message.

`errorLineOf(error)`, from `client` or `server`, gives any error's message as one line, with nothing in it that
acts on a terminal. A log that puts the line in a quoted or a JSON field encodes it as it does any text, since a
`"` in it is left as it is.

`attachReporter(server, report)`, from `server`, gives one function what a server's router and its transport
report, an `IPartReport` each: its `line`, and the error, the connection or the refusal it comes from.
`reporterOf('client', report)` is a listener of `error` that gives it what a client's router or its transport
reports.

### Subscriptions

`notifications.<name>(payload, callback, options?)` subscribes and gives a registration. `await using` or
its `unregister()` takes the callback away, and the last one taken away ends the subscription. When the server
ends a subscription, because its session ended or its queue is full, the client's services emit `dropped` with
the failure.

Give a window to pace a subscription. With `windows: { news: 1 }`, the server sends the next notification
once your callback and the promise it returns have settled. Meanwhile, a notification waits in a queue on
the server, and one sent with a `key` replaces the one waiting under the same key. A state then keeps its
latest value, and an event sent without a key keeps every one. A queue past 64 notifications or 1 MiB ends
the subscription with `CAPACITY_EXCEEDED`. The server's `pacing` option moves both bounds.

Without a window, notifications go out as they are made. With one, a callback that never settles stops its
subscription. To space notifications in time instead, do it around `notify`.

A client subscribes to a procedure once. While that subscription stands, a second callback joins it and
sends no request, so its payload goes nowhere. A callback of another client side built on the same client,
of the same revision of the contract, joins it too, so two client sides that ask for different things take a
client each. A notification asked for again at another revision is refused, so a side of another revision
takes a client of its own. If the first registration fails or is cancelled before it is answered, the ones
that joined it meanwhile fail with it. Register them again.

### Large payloads and limits

A payload whose envelope would pass 1 MiB goes as a transfer: chunks, sent as the receiver credits them,
while other calls carry on beside it. The server admits or refuses the call on its first 1 MiB, before the
rest crosses. HTTP carries no transfer, so a payload there is what one envelope holds.

`limits` sets the bounds of a router, on a client as on a server, and both ends must be given the same ones.
[The specification, 12.2](../../spec/spec.md#12-transfers) has the table, with each default and range. The
ones you are most likely to change are `maximumPayloadBytes`, 16 MiB, `maximumEnvelopeBytes`, just above it,
`maximumTransfers`, 4 at once on a connection, and `maximumAnsweringCalls`, 64. Limits that do not hold
together are a `ProgrammerError` as the client or the server is built.

### Relays

A server can pass a call on to what stands behind it. `server.router.registerDestination(target, options)`
registers a client's router, or `{ connectionHandle }` for a connection of the server's own, and the client
picks it with `destinationId`. The relay reads no payload.

By default a relay admits only a call that presents a `JWT` or an `ELSEWHERE`, which it forwards for the
destination to verify. A destination registered without an `audience` takes neither. To let a call in on its
session at the relay, check the destination in `beforeRoute`. Here `requireCredential` checks
for a credential the relay can forward, and `devicesOf` reads the destination IDs from your session:

```ts
// a requester reaches a destination its session names, or forwards a credential its destination verifies
const isAdmitted = (request: IAdmissionRequest<TransportServerConnectionHandle>): boolean => {
  const { header, session } = request;

  return (
    requireCredential(request) ||
    (session !== undefined &&
      header.destinationId !== undefined &&
      devicesOf(session).includes(header.destinationId))
  );
};

const server = createWebSocketServer({ relay: { beforeRoute: isAdmitted } });
```

Such a call runs at the destination in the session the relay holds there. `server.shareLegBSession`, given
as `beforeRoute`, lends that session to every requester with a session at the relay, at every destination.

A destination registered on a connection dies with it, and keeps its id until you unregister it. When the
same device comes back, register its new connection with `replaces`. A failure reads
`DESTINATION_UNREACHABLE` when nothing was tried, and `DESTINATION_LOST` when the procedure may have run. A
relay carries no subscription.
[The specification, section 14](../../spec/spec.md#14-relays) has the rest.

## Transports

| Transport  | Where it runs                            | What to know                               |
| ---------- | ---------------------------------------- | ------------------------------------------ |
| WebSocket  | client in a page or Node, server in Node | the server needs `ws@^8.23.4`              |
| HTTP       | client in a page or Node, server in Node | no transfer; one envelope for each request |
| Web Worker | server in a worker, client in its page   | nothing leaves the page; no `ELSEWHERE`    |
| Memory     | both in one process                      | for a gateway, or a test                   |
| MQTT 5     | a page over WebSocket, or Node           | needs `mqtt@^5.18.1`                       |
| AMQP 1.0   | Node                                     | RabbitMQ 4 alone; needs `rhea@^3.0.5`      |

To put a client or a server on any of them, give `createClient` or `createServer` its transport:
`createServer({ transport })`. A server transport also takes `procedures`, the ones it answers. A call to
any other gets the answer of a procedure that does not exist. beadc writes that list for each transport
`beadc.yaml` [names](../../builder/README.md#several-packages-from-one-contract).

### WebSocket

Each end that can ping sends a ping once a connection has been silent for `heartbeat`, 30 seconds by
default, and drops it when neither a pong that echoes the ping nor a message comes within another. A page
cannot ping but answers the server's. The
server, and a client with `ws`, take messages of 16,778,240 bytes in 16,384 frames at most, by default.

### HTTP

HTTP is for the networks that let no WebSocket through. The client opens a connection with a first request,
then sends one envelope in each `POST /bead`. It keeps one more request open, a listen, through which the
server sends its notifications and commands. `isListening: false` on the client turns that off: it is then
refused subscriptions, and commands to it reject. A connection with no request under way for 5 minutes
closes.

The server listens on `node:http`. For another, give `createServer` among the transport's options:
`node:https`'s, or `node:http2`'s with `allowHTTP1`. It is called once for each address, so twice on
`localhost`.

A browser holds 6 HTTP/1.1 connections to one origin and the listen takes one, so more calls than that wait.
HTTP/2 lifts it, over TLS. A proxy cuts a call longer than its own timeout, often 60 seconds, and the lost
exchange closes the connection. Serving HTTP and WebSocket on one port takes a proxy in front, as in the
demo's `relay.ts`.

### A Web Worker

The server runs beside its page, with no backend: a demo, a playground, a test.
`createWorkerServer({ transport: { scope: self } })` goes in the worker, and
`createWorkerClient({ transport: { worker } })` in the page. Start the server as the worker's script runs,
before anything is awaited, so that it misses no connection.

### In memory, and several transports on one server

`createMemoryTransportClient()` connects to a `createMemoryTransportServer()` of the same process, with
`connect({ server })`. Each envelope is copied and arrives in a later turn.

`joinTransports([memory, webSocket])`, from `joined-transport-server`, makes one server transport of
several, so one server, its sessions and its services answer on all of them. Start each transport yourself.
Stopping the join stops each. Two transports of one type are refused.

### A transport alone

A transport also works without a router, to carry bytes of your own:

```ts
import { createWebSocketTransportClient } from '@francisdesjardins/bead/websocket-transport-client';
import { createWebSocketTransportServer } from '@francisdesjardins/bead/websocket-transport-server';
import { createHTTPTransportClient } from '@francisdesjardins/bead/http-transport-client';
import { createHTTPTransportServer } from '@francisdesjardins/bead/http-transport-server';
```

```ts
const server = createWebSocketTransportServer();
server.on('message', ({ data }, connectionHandle) => {
  // a peer may send text, which a send refuses
  if (typeof data !== 'string') {
    void server.send({ data }, connectionHandle);
  }
});
const { port } = await server.start({ findOpenPort: true });

const client = createWebSocketTransportClient();
client.on('close', (clean) => {
  if (!clean) {
    client.reconnect({ signal: AbortSignal.timeout(30_000) }).catch((reason: unknown) => {
      console.error(reason);
    });
  }
});
await client.connect({ host: 'localhost', port });
await client.send({ data: new TextEncoder().encode('hello') });
```

The bytes you give to a `send` belong to the transport from the call on: do not change them afterwards.

### Over a broker

A participant is one link to a broker, through an adapter. Its transports serve names and connect to names:

```ts
const broker = createMemoryBroker();
const serving = createBrokerParticipant({ adapter: broker.adapter({ id: 'server' }) });
const calling = createBrokerParticipant({ adapter: broker.adapter({ id: 'client' }) });
const transport = serving.server({ names: ['interop'] });
const client = calling.client();

await transport.start();
await client.connect({ server: 'interop' });
```

With `isInGroup: true`, the broker places each new connection on one of the servers that share the name. The
connection then stays between its two ends. `connect` fails when no server has the name.

When the link is lost, every connection of the participant closes, and the participant links itself again.
It tries without end unless `reconnect` bounds it, or stays down with `reconnects: false`. When another link
takes over its id, it stays down until you start it again. You can start a participant again after `stop`,
not after its dispose.

A server transport's `error` also tells each report of its participant, after the transport's own dispose too.
Close what its listeners use, a log for instance, once the participant's dispose settled.

`createMemoryBroker()` is a whole broker in one process, for tests, which can hold, drop or repeat a
message.

#### MQTT 5

```ts
const adapter = createMqttBrokerAdapter({
  id: 'server',
  passwordProvider: () => readPassword(),
  url: 'mqtts://broker.example:8883',
});
const participant = createBrokerParticipant({ adapter });
const transport = participant.server({ isInGroup: true, names: ['interop'] });

await transport.start();
```

In Node the URL is `mqtt`, `mqtts`, `ws` or `wss`. A page opens only `ws` and `wss`, and takes no `tls`. The
id is the MQTT Client Identifier and user name, 1 to 64 letters, digits, `-` or `_`. Authenticate with
`password`, with `passwordProvider`, asked at each link, or with a TLS client certificate, which sends no
user name.

A password over `mqtt` or `ws` to another machine is refused, a container's name included, unless you say
`securedElsewhere: true`. That adds no TLS: it says that something the adapter cannot see protects the link.
The link still counts as in the clear for a call's `JWT` or `ELSEWHERE`, unless it is a server's and its
transport says `secure: true`.

By default a message is delivered at least once, and the participant drops the repeats. The access rules,
queue bounds and other settings the broker needs are in
[the specification, 15.31](../../spec/spec.md#mqtt-5).

#### AMQP 1.0

```ts
const adapter = createAmqpBrokerAdapter({
  id: 'server',
  passwordProvider: () => readPassword(),
  url: 'amqps://broker.example:5671',
});
const participant = createBrokerParticipant({ adapter });
const transport = participant.server({ isInGroup: true, names: ['interop'] });

await transport.start();
```

The URL is `amqp` or `amqps`, and it runs in Node only. The same rules hold for the id, the password and
`securedElsewhere`, and here one of a password, a provider or a client certificate is required. The broker
must already have the exchange and a queue for each name, which
[the specification, 15.38](../../spec/spec.md#amqp-10-on-rabbitmq-4) lists.

## The HTTP/JSON gateway

A gateway answers a service's procedures as plain HTTP and JSON, for callers that do not speak Bead. beadc
writes its routes, its OpenAPI document and an HTTP client into `bead_http.ts` when an output of
`beadc.yaml` has a [`gateway`](../../builder/README.md#http-and-the-openapi-document). It needs
`@bufbuild/protobuf@^2.17.0`. Join your `webSocket` server transport to the memory transport, and give
the gateway the document, problem types and routes from `bead_http.ts`:

```ts
const memory = createMemoryTransportServer();
const server = createServer({ transport: joinTransports([memory, webSocket]) });
const gateway = createHTTPGateway({
  document: OPENAPI_DOCUMENT,
  problemTypes: HTTP_PROBLEM_TYPES,
  routes: HTTP_ROUTES,
  transport: memory,
});

await memory.start();
await gateway.start({ port: 8080 });
```

The gateway is one more client of your server, over memory, so each call meets the same admission and the
same payload rules. Each request gets its own connection, so a session a procedure opens ends with the
request.

Every procedure a client calls answers `POST /api/<Service>/<procedure>`, whatever other routes
`google.api.http` gives it. Guard a procedure with its admission: a proxy's rule on one path leaves the
others open. A procedure marked `NO_SIDE_EFFECTS` also answers `GET` and `HEAD`, when a query can carry its
request. Asked for `text/event-stream`, one that notifies answers with its result, then its notifications.
The document is at `/openapi.json`. `http.prefix` in `beadc.yaml` changes `/api`.

A request's `Authorization` is presented as an `ELSEWHERE`. With `authorization: 'bearer-jwt'`, a `Bearer`
token is presented as a `JWT`. A failure is an `application/problem+json`.

The gateway takes the hosts, origins, proxies and bounds an HTTP server takes. Build them once with
`httpPolicyOf`, from `http-transport-server`, and give the result to both as `policy`.

`start` listens on `node:http`, or on what `createServer` builds, and answers 404 to a path the gateway does
not serve. To answer on a server of yours, mount `gateway.listener` there: it returns `false` for a path
that is not its own. Put it before anything that reads a body, such as Express's body parsers, or call it
from Fastify's `onRequest`. A body already read is answered 500.

Call `routeExpectations(server)` from `@francisdesjardins/bead/http-gateway` on the server you mount
the gateway on. It lets the gateway judge `Expect` as on its own listener. The call can come before
or after the server listens.

```ts
import { routeExpectations } from '@francisdesjardins/bead/http-gateway';

routeExpectations(server);
```

The generated `<Service>HttpClient` calls a gateway through `fetch`, on the default routes. Each procedure
is a method, and one that notifies has a `subscribe…` method that you read with `for await`. It throws the
same `FailureError` and never reconnects. [`spec/transcoding.md`](../../spec/transcoding.md) states all of
it.

## Debugging and metrics

`client.services` and `server.services` emit `debug` for each step of each call: its direction, its type,
its procedure, how long it took, and what went out or came in. A router's `debug` tells each envelope, and a
broker participant's each parcel. They show at most a credential's scheme. While nobody listens, each call,
envelope or parcel costs one check.

`filterDebug` and `filterEnvelopeDebug` filter your Bead `client`'s events in the words of the `debug` package:

```ts
const filter = () => {
  return process.env['DEBUG_CALLS'];
};

client.services.on(
  'debug',
  filterDebug((error, info) => {
    console.log(info.direction, info.procedureName, error);
  }, filter)
);
client.router.on(
  'debug',
  filterEnvelopeDebug(({ connectionHandle, direction, header }) => {
    console.log(connectionHandle, direction, header);
  }, filter)
);
```

`get*` keeps the procedures that match and `-getStatus` leaves one out. `d(rx)` keeps a direction,
`t(command)` a type of call, and `e(failure)` a kind of envelope. The words are parted by commas or spaces,
and an empty filter keeps everything. [`spec/debugging.md`, section 6](../../spec/debugging.md#6-the-filter)
has the grammar. A filter given as a function is asked at each event, so it can change while the program
runs. A first filter that does not hold throws a `ProgrammerError`. A later one leaves the last good one in
place, and nothing tells you.

`createMetricsRegistry()` counts calls, notifications and durations, by service and procedure. Give it as
`metricsRegistry` to a client or a server, and serve its text to Prometheus. The Bead server listens
on `port`:

```ts
import { createServer } from 'node:http';

const metricsRegistry = createMetricsRegistry();
const server = createWebSocketServer({ metricsRegistry });

createServer((request, reply) => {
  if (request.url === '/metrics') {
    const { contentType, text } = metricsRegistry.exposition();

    reply.writeHead(200, { 'content-type': contentType });
    reply.end(text);
  } else {
    reply.writeHead(404);
    reply.end();
  }
}).listen(9_464, '127.0.0.1');
await server.transport.start({ port });
```

The text names every procedure and its traffic, so choose who can reach that address.
[Section 8](../../spec/debugging.md#8-the-families) lists the families, their labels and their units. A
server that relays or answers unknown procedures counts them under `_OTHER`.

The same text can carry gauges and counters of your application's own. Declare each family once on the
registry, and hand its samples to `exposition`:

```ts
const metricsRegistry = createMetricsRegistry();
const jobs = metricsRegistry.declareGauge('app_jobs', {
  help: 'How many jobs a queue holds, by queue.',
  labelNames: ['queue'],
});
const queued = new Map([
  ['mail', 3],
  ['print', 0],
]);

const { text } = metricsRegistry.exposition([
  {
    family: jobs,
    samples: Array.from(queued, ([queue, value]) => {
      return { labels: { queue }, value };
    }),
  },
]);
```

A name or a label the format or Bead keeps is refused as it is declared, with the reason. The registry keeps
no sample, so a value you no longer know is one you leave out. A sample at fault, such as one that misses a
label, is left out alone, and `bead_exposition_samples_left_out` counts it by family
([section 12.9](../../spec/debugging.md#12-the-exposition)).

A client or a broker participant built in a page announces itself to the
[DevTools extension](#the-devtools-extension). `devtools: false` among its options keeps it out of the
panel.

## Inside the package

`src/` has one folder for each subject, under the name every side gives it:
[decision 0047](../../docs/decisions/0047-every-side-shows-one-public-surface.md) lists them.
`client.ts` and `server.ts`, at its root, put the layers together. `router/` holds the calls both sides send
and answer, `service/` the typed services above it, and `transport/` what every transport shares, each
transport having a folder of its own. `createServer` takes a session manager of your own as `sessions`.

A stack runs on one clock, set at the transport and read upward by the other layers. A test gives
`@sinonjs/fake-timers`' `createClock()` as `clock` and never touches the globals. What bounds a platform's
own close stays on the platform's clock, which a test replaces through the internal option `PLATFORM`.

The router's core, the service manager and the HTTP server are each made of parts, one module each, and each
has a C# twin.
[The C# side's table](../dotnet/README.md#the-parts-of-the-core-the-manager-and-the-http-server) says what
each holds.

### Following a call

A request, from a client to a server and back:

1. `service/requester.ts`, `callOf`: every call made starts here. It writes the payload,
   traces the call, and decodes the answer.
2. `router/router-client.ts`, `request`: binds the notification when the call subscribes.
3. `router/requester.ts`, `request`: draws the call id, waits under it, and hands the envelope
   to `router/writer.ts`. A payload too large for one goes through `sending-transfers.ts`.
4. On the server, `router/core.ts`: `receive` reads the envelope, and `receiveRequest` opens
   the call, finds its resolver, resolves its credential to a session, asks its admission, then calls the
   resolver. What does not read goes to `gate`. A transfer is judged on its opening, then put together in
   `receiving-transfers.ts` before the resolver runs.
5. `service/resolver.ts`, `createResolver`: decodes the payload, runs your callback, and
   answers through the core's `respond`. A large result goes through `sendResult`.
6. Back on the client, `receiveAnswer` in `router/requester.ts` pairs the answer with its call. A call that
   times out or is cancelled sends a CANCEL, and its call id stays reserved for a while, so a late answer is
   dropped.

A subscription is that same request, left open. `notifications/notification.ts` registers itself before the
request goes, since a notification can arrive with the answer. On the server,
`notifications/manager.ts` holds who is subscribed, `notifications/pacing.ts` the queue of a
paced subscription, and `subscription-places.ts` the place a connection has for a procedure in one session.
The first call to subscribe takes the place, and one answered while the first is still in flight waits for
it:

```mermaid
stateDiagram-v2
  [*] --> InFlight: subscribe
  [*] --> Waiting: answered while the holder is in flight
  InFlight --> Established: its answer goes out
  InFlight --> [*]: a failure, an answer that does not go out, a cancel, a close
  Waiting --> Established: the holder falls
  Waiting --> [*]: the holder answered, a cancel, an unsubscribe, the session ends, a close
  Established --> [*]: a cancel, an unsubscribe, the session ends, a close
```

A command is the server's own request. It goes through the same `callOf` and the same core, with an even
call id where a client draws odd ones, and the client's resolver answers it.

### Tests

A module's tests are in the `__tests__/` folder beside it, one file for each module, in Playwright's runner.
The commands, the interop with the other sides and the brokers' tests are in
[Building Bead](../../docs/building.md#typescript).

## The demo

`demo/` is a page and the servers it calls, on http://localhost:8080 with `yarn demo`. It shows a button for
each kind of call, a sign-up form held to payload rules, the metrics of both ends, and the envelopes as they
pass. The same page, with its server in a Web Worker, is
[the playground](https://beadproto.dev/playground/). [Building Bead](../../docs/building.md#the-demo) has
its commands.

The address picks the transport: `?transport=http`, `?transport=worker`, or `?transport=mqtt` beside a
broker. `demo/relay.ts` puts the page, the WebSocket server and the HTTP server on one port. `/health` gives
the health of both, `/metrics` what the demo's servers count, and `POST /api/SignUp/signUp` goes through a
gateway.

`demo/resolvers/` holds the procedures and `demo/token.ts` the identity provider, both on Web Crypto alone, so
they also run in the worker. The page presents an access token as a `JWT`, and asks you to log in again when
it is withdrawn. The signing key is drawn at each start, or read from `DEMO_KEY`, 32 bytes at least in
base64url.

In the page's console, `localStorage.setItem('bead:debug', 'd(rx), read')` logs the calls that filter keeps,
with no reload, and `removeItem` stops it.

## The DevTools extension

`devtools/` adds a Bead panel to Chrome's DevTools. Install it from the
[Chrome Web Store](https://chromewebstore.google.com/detail/bead-devtools/pdlhlgpjgmcckfahnhmankffnpjkgplc),
or build it as [Building Bead](../../docs/building.md#the-devtools-extension) says. The
[cookbook](../../docs/guides/cookbook-realtime.md#inspect-a-pages-client-in-chromes-devtools) goes through
its views.

The panel records from the first time its tab is shown until DevTools closes, and a page nobody inspects
pays nothing. The filter takes the words of `filterDebug` and applies to every view, and the `?` beside it
opens its syntax. A recording exports as JSON, which Import reads back. A call's context menu copies its
request, its answer or a snippet that makes it again.

The panel, the hook and what they read are written for any browser, and ask of it only what `host.ts` names.
Chrome's own part is in `devtools/chrome/`. `hook.ts` runs in the page before its scripts and defines the
hook clients announce themselves to. `chrome/bridge.ts` and `chrome/background.ts` carry what it hears to
the panel, as JSON alone
([0015](../../docs/decisions/0015-a-pages-client-announces-itself-to-a-devtools-hook.md)).
