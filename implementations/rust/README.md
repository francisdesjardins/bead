# Bead, on the Rust side

This workspace is Bead for Rust: a client and a server over WebSocket, HTTP, memory or MQTT 5, and a gateway
that answers the same procedures over HTTP and JSON. It runs on your application's tokio runtime. AMQP 1.0 is
ahead.

Most projects write a `.proto` and let [`beadc`](../../builder/README.md) generate the typed client and
server. [`examples/hello`](../../examples/hello/README.md) is such a project, with a Rust server and client.
This README covers the crates the generated code stands on. What goes on the wire is in [the
specification](../../spec/spec.md), and what each side has is in the [support matrix](../../docs/support.md).

## Install

Cargo takes the crates from this repository, at a release's tag. [Installing
Bead](../../docs/guides/installing.md#rust) gives the line to add to your `Cargo.toml`. You need Rust 1.99.1
or later.

| To                                             | Depend on                               | Library               |
| ---------------------------------------------- | --------------------------------------- | --------------------- |
| connect, serve, or answer over HTTP and JSON   | `francisdesjardins-bead`                | `bead`                |
| read and write protobuf payloads               | `francisdesjardins-bead-protobuf`       | `bead_protobuf`       |
| generate the messages in your own build script | `francisdesjardins-bead-protobuf-build` | `bead_protobuf_build` |

### Features

Without a feature, `francisdesjardins-bead` has the client, the server, their services, the memory transport
and an in-memory broker. Each feature adds to it:

| Feature       | What it adds                                                                                   | What it needs |
| ------------- | ---------------------------------------------------------------------------------------------- | ------------- |
| `websocket`   | `WebSocketClient` and `WebSocketServer`                                                        | a C compiler  |
| `http`        | `HttpClient` and `HttpServer`, which also serves HTTP/2 under TLS                              | a C compiler  |
| `mqtt`        | `MqttBrokerAdapter`, for MQTT 5 over TCP, TLS or a WebSocket                                   | a C compiler  |
| `gateway`     | `HttpGateway` and `HttpCaller`, which the generated HTTP client calls through                  | a C compiler  |
| `transcoding` | a gateway's routes and problems, and the trait of a message's JSON form; `gateway` turns it on | nothing more  |
| `testing`     | the test kit of Bead's own tests, which is no API                                              | nothing more  |

The C compiler builds aws-lc-rs, the cryptography under rustls. The four features that need it also export
`bead::rustls`, for the TLS configurations you give Bead.

`francisdesjardins-bead-protobuf` has a feature `transcoding` too, for protobuf's JSON. An output of beadc
with a `gateway` needs it, beside `gateway` on the core. The messages beadc writes also need `buffa` and
`buffa-descriptor` in your `Cargo.toml`, at the one version [`examples/hello`](../../examples/hello/rust/Cargo.toml)
gives.

## A client

The `hello` package holds the code beadc generates for [`examples/hello`](../../examples/hello/README.md).
To connect with its `HelloClient`, give it a `WebSocketClient`:

```rust,no_run
use std::error::Error;

use bead::{WebSocketClient, WebSocketTransportClientConnectOptions};
use hello::generated::messages::hello::v1::AskNameResponse;
use hello::generated::services::hello::v1::{HelloClient, HelloClientOptions, HelloWindows};

async fn connect(client: &WebSocketClient, port: u16) -> Result<HelloClient, Box<dyn Error>> {
    let mut windows = HelloWindows::default();
    // at a window of 1: each tick comes once the callback before it settled
    windows.count_down = Some(1);
    let mut options = HelloClientOptions::default();
    options.windows = Some(windows);
    let hello = HelloClient::new(client.client(), &options)?;

    hello.on_ask_name(|_request, response| {
        response.answer(AskNameResponse {
            name: "Ada".to_owned(),
            ..AskNameResponse::default()
        })
    })?;

    client
        .connect(&WebSocketTransportClientConnectOptions::new("127.0.0.1", port))
        .await?;
    Ok(hello)
}
```

Options are structs you fill by assignment, over `default()` or over the `new` that takes the required ones,
as in the blocks below. Those a call takes have a setter for each field too, so you can write them in the
call. The crate where beadc writes its options can also write them as literals.

`client.services()` makes the calls, `client.router()` holds the client's credential, and `client.transport()`
the connection. `HttpClient` is the same client over HTTP. `pathname` is `/` by default over WebSocket and
`/bead` over HTTP, and `secured` connects over TLS.

An operation starts when you call it, and its future only waits for the outcome. Calls go in the order you
make them, and dropping a future cancels nothing. To cancel a call, give it a `signal`, a `CancellationToken`.

Dropping a client does not close its connection. Call `client.dispose()` when you no longer need it. Calls
still waiting then fail with `CallError::Disconnected`, and the client connects no more.

### Reconnecting

Nothing reconnects a client by itself. Give the transport a `ClientListener`, with `listen`, and call
`client.reconnect(&options)` after its `on_close`, whose first argument says whether the close was clean. It
connects again with the last connect's options, up to 5 times, a second apart. `delay` and
`maximum_attempts` change that, `signal` cancels it, and `tap` hears each delay.

A subscription ends with its connection. `client.services().on_dropped` tells each one, and the application
subscribes again.

### Credentials

Set `access_token` on a client to authenticate its connection with an access token from your
identity provider. The first call that uses the connection's session waits for authentication.
The client renews it before it ends. A call or notification registration can explicitly give
none to go without waiting. See [the access-token example](../../docs/guides/cookbook-realtime.md#authenticate-with-your-identity-providers-token).

A client can present a credential with each call: `RequestCredential::Jwt(token)` for most. Give the default
in `ClientOptions`, or later with `client.router().set_credential`. When a call that presented it is refused
`SESSION_REQUIRED`, the router withdraws it and tells `on_credential_withdrawn`. Until you set a credential
again, every call that would present the default fails before it goes. `set_credential(None)` goes on without
one.

A call's own `credential` wins over the default. `RequestCredential::None` presents none, and `Opaque`
presents the session the connection's server announced.

A `JWT` or an `ELSEWHERE` crosses only a secure connection: TLS, the loopback, memory, or a broker whose two
links are secure. Anywhere else the call fails before it goes, with `DESTINATION_UNREACHABLE`.

`RequestCredential::Elsewhere(value)` stands for a credential the transport carries beside the envelope. Over
HTTP it is the `Authorization` of each `POST`. Over WebSocket it is the `Authorization` of the upgrade, given
to the connect as `credential`, so changing it means connecting again. The connect takes a string, or a
closure asked for one at each attempt, reconnections included. Attempts that share a closure wait for each
other, so stop when its token is cancelled. The router's credential must hold the same bytes as the upgrade.

```rust
use bead::{CredentialProvider, WebSocketTransportClientConnectOptions};

fn connect_options(renew: CredentialProvider) -> WebSocketTransportClientConnectOptions {
    let mut options = WebSocketTransportClientConnectOptions::new("127.0.0.1", 8411);
    options.credential = Some(renew.into());
    options
}

let mut options = WebSocketTransportClientConnectOptions::new("127.0.0.1", 8411);
options.credential = Some("Bearer x".into());
```

### TLS and localhost

A client verifies its server by the platform's own verifier. `tls`, a `TlsOptions` among its transport's
options, gives `authorities` to trust in place of the platform's roots, and a `certificate` with its `key` to
present, each PEM text. Over WebSocket and HTTP you can give a rustls `client_config` instead. A connect that
is not `secured` stays in the clear and leaves both unused.

`localhost` and the names under `.localhost` go to the machine itself, `127.0.0.1` then `::1`, without asking
a resolver. A client uses no proxy, for any host
([0054](../../docs/decisions/0054-a-client-connects-the-loopbacks-names-to-the-loopback-itself-through-no-resolver-and-no-proxy.md)).

## A server

Build a `WebSocketServer` or an `HttpServer` from its options, offer your services on `server.server()`, then
start its transport:

```rust,no_run
use bead::{RouterError, TransportServerAddress, TransportServerStartOptions, WebSocketServer};

async fn start(server: &WebSocketServer, port: u16) -> Result<TransportServerAddress, RouterError> {
    let mut start = TransportServerStartOptions::default();
    start.address = Some("127.0.0.1".to_owned());
    start.port = Some(port);
    start.find_open_port = Some(port == 0);
    server.transport().start(&start).await
}
```

`port` is 80 unless you give one, and `find_open_port` takes any free port. `start` gives the address. Dispose
of a server as you do a client.

`server.router().on_error` tells what went wrong in a call, a resolver's own error included, of which the
client learns only `PROCEDURE_FAILED`. A `ServerListener`, given to `server.transport().listen`, hears what
went wrong on a connection in `on_error`, and each request the transport refused by a rule of Bead's in
`on_refusal`, with its status and its reason. A listener that panics is reported, and the next one is still
called. Pass text that comes from a client through `bead::escaped_of` before you print it, and an error through
`bead::error_line_of`.

### Where it listens

A server listens on `localhost` unless its start is given an `address`: `127.0.0.1` and `::1`, on one port. An
address is `localhost` or an IP address without brackets, and any other name fails the start. A container, or
any server another machine reaches, says `0.0.0.0` or `::`, and names its hosts.

A server left on `localhost` never answers another machine. The network refuses or resets the connection, so
no Bead refusal tells you. When a remote client cannot connect, check the address first.

TLS usually ends at a proxy in front of the server. The HTTP server can also end it, with the rustls
`ServerConfig` you give as `tls`. A server on the loopback counts as secure. When a proxy stands in front, say
what it does among the transport's options: `secure` is `Some(true)` when it ends TLS, and `Some(false)` when
it runs on the same machine and serves the network in the clear.

### Hosts, origins and proxies

A server accepts `localhost`, the names under `.localhost` and IP addresses as a request's host. Name any
other host in `hosts`, without a port. The others are refused `403 host-refused`, which stops a page from
rebinding its name to your server. `*` accepts every host. A request whose `Origin` is not the server's own is
refused `403 origin-refused` unless `origins` names it. There is no wildcard for origins.

Behind a proxy, every client has the proxy's address, and a server takes 64 connections from one address by
default. List your proxies in `trusted_proxies`, by address or by network, and the server reads the client's
address from `X-Forwarded-For`. Count in `unnamed_proxies` the ones whose addresses their platform does not
publish:

```rust
use bead::HttpTransportServerOptions;

// a sidecar on the loopback, listed, and a router before it, its addresses unpublished, counted
let mut options = HttpTransportServerOptions::default();
options.trusted_proxies = Some(vec!["127.0.0.1".to_owned()]);
options.unnamed_proxies = Some(1);
```

Do not count a proxy you list. A client that can reach the server without going through a counted proxy can
write its own address there, so list the proxies instead if yours is reachable that way
([0030](../../docs/decisions/0030-a-server-believes-x-forwarded-for-from-the-proxies-it-names-and-counts.md)).

### Credentials and sessions

Set `verify_access_token` and `audiences` on the server's credentials to accept a connection's access
token. The verifier gives the token's claims. The server uses them to open the connection's
session and count the time it has left (spec 13.11, 13.13).

`ServerOptions` takes `credentials`, what the server verifies. A `JWT` needs `audiences`, and `keys`, a
`key_set` that asks your code for the keys of the issuers it names, or both. It must be an access token as RFC
9068 defines it, signed with `ES256` or `HS256`. An `ELSEWHERE` needs `verify`, which gives an
`ElsewhereSession`, or `None` when the credential does not hold. A scheme you gave nothing for is refused
`CREDENTIAL_UNSUPPORTED`.

Each call runs in one session, which its resolver finds in `request.session`. A call that presents a `JWT` or
an `ELSEWHERE` runs in that credential's session. Any other call runs in its connection's session, when a
procedure has opened one with `server.sessions().set`. That session's two inactivity timeouts have no end
unless you give them one.

`server.router().end_session` ends a credential's session before its time, and `end_sessions_of` every session
of an issuer, when one of its keys leaks. `on_access_refused` tells each call refused for its credential or
its admission, with the name of the hook that refused it, and never the credential. The rules are in [the specification, section
13](../../spec/spec.md#13-sessions).

### Bounds and health

Over WebSocket and HTTP, a server bounds what a client can hold of it: 10,000 connections, 64 from one
address, 256 MiB of messages still coming in, and a sender or a reader slower than 240 bytes a second once 5
seconds have passed. Each is an option of the transport, with its default in its doc comment.

`HttpServer` closes a connection that has no session after 30 seconds of silence, unless its client listens.
`connection_inactivity_timeout`, in `ServerOptions`, changes that, and a WebSocket server takes it too, with
none by default. `bead::NEVER` is a duration without end.

`server.gauges()` counts what each layer holds now, and `server.health()` gives the verdict: `Fail` for a leak
or something that should never be, `Warn` when a count reaches 80% of its ceiling, `Pass` otherwise.

## Services

beadc generates a descriptor for each procedure of a `.proto` service, and a struct for each end. [The
builder's README](../../builder/README.md#rust) names what it writes, and
[`resolvers/hello.rs`](../../examples/hello/rust/src/resolvers/hello.rs) in `examples/hello` shows a whole
service's resolvers and its admission hook.

A generated server has an `on_…` for each procedure, and `offer` binds the service to one server. Its `on`
takes the service's resolvers at once, the `HelloResolvers` beadc generates, which has a field for each
procedure. A client's `on` takes its commands' the same way, as `HelloCommandResolvers`. A resolver is a
closure that takes the request and what answers it, and returns a future. It answers with
`response.answer(…)`, or with `response.fail(…)` for a failure its procedure lists. Resolvers run as tasks of
your runtime, so two calls can run at once. `request.signal` is cancelled when the client cancels or its
connection closes. `procedures_without_resolver()` lists what nobody answers yet. A call to one of them gets
`PROCEDURE_UNKNOWN`, or `SERVICE_UNKNOWN` when no procedure of the service has a resolver.

To write a resolver in a file of its own, make it an `async fn` that takes what you give it, then a
`ResolverCall`, the call's `request` and `response`. `resolver_of` makes the callback, and hands your function
a clone of what you gave at each call. This is the form `beadc init` writes:

```rust
// src/resolvers/hello.rs
mod hello {
    use std::sync::Arc;

    use bead::{ProgrammerError, resolver_of};
    use hello::generated::services::hello::v1::{HelloOutbound, HelloServer};

    pub struct Dependencies {
        pub greeting: String,
    }

    #[derive(Clone)]
    pub struct Given {
        pub dependencies: Arc<Dependencies>,
        pub hello: HelloOutbound,
    }

    // src/resolvers/hello/say_hello.rs
    mod say_hello {
        use bead::{ResolverCall, ResolverError};
        use hello::generated::messages::hello::v1::{SayHelloRequest, SayHelloResponse};
        use bead_protobuf::ProtoCodec;

        use super::Given;

        pub(super) async fn answer(
            given: Given,
            call: ResolverCall<ProtoCodec<SayHelloRequest>, ProtoCodec<SayHelloResponse>>,
        ) -> Result<(), ResolverError> {
            let ResolverCall { request, response, .. } = call;
            response
                .answer(SayHelloResponse {
                    greeting: format!("{}, {}!", given.dependencies.greeting, request.payload.name),
                    ..SayHelloResponse::default()
                })
                .await
        }
    }

    fn register(hello: &HelloServer, given: &Given) -> Result<(), ProgrammerError> {
        let say_hello = resolver_of(given, say_hello::answer);
        hello.on_say_hello(move |request, response| say_hello(request, response))
    }
}
```

`Dependencies` is a type of yours. A command's resolver is written the same way, with the service's client in
place of its `HelloOutbound`. A `HelloResolvers` takes what `resolver_of` returns as it is.

A server and a client let go of their resolvers when you dispose them, so a resolver can hold the server
itself. What a resolver holds is dropped on a thread that may block, and the dispose does not wait for it.
Its destructor should neither fail nor wait: close a pool or join a worker by a method of its own, before you
dispose. A destructor that panics is reported on the router's `error`, sometimes after the dispose has
settled.

On the server, `hello.notify()` reaches every subscriber. `hello.to(&handle)` narrows it to one connection,
`to_each(&handles)` to each connection of a list, and `to_others(&handle)` to every connection but one. Each
gives a `notify()` of its own, and the `filter` of `NotifyOptions` narrows it further. A notification to a
handle no connection has reaches nobody. `hello.outbound()` gives a resolver the same four, to move into its
closure:

```rust
use bead::{ConnectionHandle, NotifyOptions};
use hello::generated::messages::hello::v1::Tick;
use hello::generated::services::hello::v1::HelloOutbound;

async fn send_tick(outbound: &HelloOutbound, handle: &ConnectionHandle, remaining: i32) {
    let caller = outbound.to(handle);

    caller
        .notify()
        .count_down
        .notify(
            Tick {
                remaining,
                ..Tick::default()
            },
            &NotifyOptions::default(),
        )
        .await;
}
```

A filter reads the subscriber's `connection_handle` and its `session`: the session its subscription is in as
the notification goes, with its `data`, its `end` and its `identifier`. A subscriber in no session has none.
Once a client renews its `JWT`, the session's `data` holds the claims of the token that ends last. An
`ELSEWHERE`'s session holds what your verifier made of the last call, and no data once that credential has
ended.

To withdraw a role before its token ends, refuse that token's `jti` in both the hook and the filter, then call
`server.router().end_session(identifier)`. Ending the session alone is not enough: a token that still holds
opens a new one.

A command goes to one connection, by `hello.to(&handle).command()`, and fails when that connection is closed.
When nobody answers it in time, `close_on_command_timeout`, in `ServerOptions`, closes that connection.

On the client, a call takes its payload, then its options:

```rust
use std::error::Error;
use std::time::Duration;

use bead::RequestOptions;
use hello::generated::messages::hello::v1::{SayHelloRequest, SayHelloResponse};
use hello::generated::services::hello::v1::HelloClient;

async fn greet(
    hello: &HelloClient,
    payload: SayHelloRequest,
) -> Result<SayHelloResponse, Box<dyn Error>> {
    let answer = hello
        .request()
        .say_hello
        .call(payload, &RequestOptions::default().timeout(Duration::from_secs(2)))?
        .await?;
    Ok(answer)
}
```

The first `?` is for a call refused as you make it, for a timeout of zero, say. The options take a
`timeout`, 5 seconds by default, a `signal`, a `credential` and a `destination_id`. The error is a
`CallError`: `Failure`, `TimedOut`, `Cancelled` or `Disconnected` for most.
`HelloFailures::is(&error, …)` recognizes a failure of the service's own.

`hello.notifications().count_down.register(payload, callback, &options).await` subscribes, and the
registration's `unregister()` takes the callback away. With a window of 1, as in the client above, the server
sends the next notification once your callback's future has completed. Without one, callbacks can overlap.

A client subscribes to a procedure once. While that subscription stands, a second callback joins it and
sends no request, so its payload goes nowhere. A callback of another client side built on the same client,
of the same revision of the contract, joins it too, so two client sides that ask for different things take a
client each. A notification asked for again at another revision is refused, so a side of another revision
takes a client of its own. If the first registration fails or is cancelled before it is answered, the ones
that joined it meanwhile fail with it. Register them again.

The server checks a message's protovalidate rules before the resolver runs, and answers `PAYLOAD_INVALID`.
`violations_of(&failure)` reads the violations back.

A failure's `Display` is for a person. It names the code, then gives the detail, escaped, on one line, which
for a `PAYLOAD_INVALID` is its violations. A program reads the code and the violations, never that line.

`error_line_of(&error)` gives any error as one line, with nothing in it that acts on a terminal. A log that puts
the line in a quoted or a JSON field encodes it as it does any text, since a `"` in it is left as it is.

`attach_reporter(&server, &report)` gives one function what a server's router and its transport report, a `PartReport`
each: its `line`, and the error, the connection or the refusal it comes from. `reporter_of("client", &report)` gives it
what a client reports: it is the transport's listener, and its `listener()` the router's.

A payload whose envelope would pass 1 MiB goes as a transfer, in chunks, except over HTTP. `limits` sets the
bounds of a router, listed in [the specification, 12.2](../../spec/spec.md#12-transfers), and both ends must
be given the same ones.

A server can also pass a call on to what `server.router().register_destination` registers: another server,
through a client's router, or one of its own connections. By default it passes on only a call that presents a
`JWT` or an `ELSEWHERE`, and `relay`, in `ServerOptions`, changes that. A destination registered without an
`audience` takes neither ([section 14](../../spec/spec.md#14-relays)).

### Codecs

Without beadc, you write the descriptors with `request_of`, `notifying_of` and `command_of`, and give them to
`ServiceServer` and `ServiceClient`. A payload is read by a `PayloadCodec`: `RawCodec`, `TextCodec`,
`JsonCodec` for a `serde_json::Value`, `JsonOf<T>` for a type of yours, or `ProtoCodec<M>` for a protobuf
message. `bead::json::to_value` turns a type of yours into a `json` value and refuses a double that is not
finite, where `serde_json` writes `null`.

A message for `ProtoCodec` is one Buffa generates as `bead_protobuf_build::config_of` sets it, in your build
script, from a `FileDescriptorSet`. The messages beadc writes need none of that. `ProtoCodec::new` refuses a
message whose generator left a repeated or map field of a closed enum closed, which `config_of` opens.
`DynamicCodec` reads and writes a message by its descriptor alone.

## Transports

`Client` and `Server` take any transport. `WebSocketClient`, `HttpClient` and their servers wrap those two.

Both ends of a WebSocket ping a connection that has been silent for `heartbeat`, 30 seconds by default, and
drop it when neither a pong that echoes the ping nor a message comes within another. HTTP is for the networks
that let no WebSocket through. Each
envelope goes in a request of its own, and the client keeps one more open, a listen, through which the server
sends its notifications and commands. `Some(false)` as `is_listening` turns that off: the client's
subscriptions are then refused, and a command to it fails.

`MemoryTransportClient` connects to a `MemoryTransportServer` of the same process. `JoinedTransportServer`
makes one server transport of several, so one server and its services answer on all of them. Start each
transport yourself. Two transports of one type are refused.

A server transport also takes `procedures`, the ones it answers. A call to any other gets the answer of a
procedure that does not exist. Without a list it answers every procedure, and with an empty one none. The list
grants no access: each procedure keeps its own admission. beadc writes the lists as `SERVED_PROCEDURES`, for
the transports `beadc.yaml` [names](../../builder/README.md#several-packages-from-one-contract). A broker's
transport takes `procedures_by_name` as well, a list for each name it serves.

### Over a broker

A `BrokerParticipant` is one link to a broker, through an adapter. Its `server` gives a transport that serves
names, and its `client` one that connects to a name. With `is_in_group`, the broker places each new connection
on one of the servers that share the name.

```rust
use std::error::Error;
use std::sync::Arc;

use bead::{
    BrokerParticipant, BrokerTransportClient, BrokerTransportClientConnectOptions,
    BrokerTransportClientOptions, Client, ClientOptions,
};

async fn connect(
    calling: &BrokerParticipant,
) -> Result<Client<BrokerTransportClient>, Box<dyn Error>> {
    let transport = calling.client(&BrokerTransportClientOptions::default())?;
    let client = Client::new(Arc::new(transport), &ClientOptions::default())?;
    client.connect(&BrokerTransportClientConnectOptions::new("echo")).await?;
    Ok(client)
}
```

When the link is lost, every connection of the participant closes, and the participant links itself again. It
tries without end unless `reconnect` bounds it, or stays down with `reconnects` at `Some(false)`. When another
link takes over its id, it stays down until you start it again.

A server transport's `on_error` also tells each report of its participant, after the transport's own dispose
too, until you drop that transport. Close what its listeners use, a log for instance, once the participant's
dispose settled.

`MemoryBroker` is a whole broker in one process, for tests. Its `fault` can hold, drop or repeat a message.

`MqttBrokerAdapterOptions::new(url, id)` links to an MQTT 5 broker, by an `mqtt`, `mqtts`, `ws` or `wss` URL.
The id is the MQTT Client Identifier and User Name. Authenticate with `password`, with `password_provider`,
asked at each link, or with a client certificate in `tls`, over `mqtts` or `wss`. A password over `mqtt` or
`ws` to another machine is refused, a container's name included, unless you say `secured_elsewhere`. That adds
no TLS: it says that something the adapter cannot see protects the link. The settings the broker needs are in
[the specification, 15.31](../../spec/spec.md#mqtt-5).

## The HTTP/JSON gateway

A gateway answers a service's procedures as plain HTTP and JSON, for callers that do not speak Bead. beadc
writes its routes, its OpenAPI document and an HTTP client into `bead_http.rs` when an output of `beadc.yaml`
has a [`gateway`](../../builder/README.md#http-and-the-openapi-document). In `examples/hello` the generated
wiring builds the server and its gateway. By hand, over WebSocket and the gateway's memory transport at once:

```rust
use std::error::Error;
use std::sync::Arc;

use bead::{
    HttpGateway, HttpGatewayOptions, JoinedTransportServer, MemoryTransportServer,
    MemoryTransportServerOptions, Server, ServerOptions, ServerTransport, WebSocketTransportServer,
    WebSocketTransportServerOptions,
};
use hello::generated::bead_http::{HTTP_PROBLEM_TYPES, HttpRoutes, OPENAPI_DOCUMENT};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let web_socket = WebSocketTransportServer::new(&WebSocketTransportServerOptions::default())?;
    let memory = MemoryTransportServer::new(&MemoryTransportServerOptions::default())?;
    let transports: Vec<Arc<dyn ServerTransport>> =
        vec![Arc::new(web_socket.clone()), Arc::new(memory.clone())];
    let server = Server::new(
        Arc::new(JoinedTransportServer::new(transports)?),
        &ServerOptions::default(),
    )?;

    // * the gateway answers each procedure's routes as one more client of this server, one
    // connection an exchange, over the in-memory transport the server takes beside WebSocket
    let routes = HttpRoutes::get()?;
    let mut options = HttpGatewayOptions::new(memory.clone(), routes.all.clone());

    options.document = Some(OPENAPI_DOCUMENT.as_bytes().into());
    options.problem_types = HTTP_PROBLEM_TYPES.map(str::to_owned);
    let gateway = HttpGateway::new(&options)?;
    Ok(())
}
```

Offer your services on `server`, then start `memory`, `web_socket` and `gateway`, each on its own. The gateway
is one more client of your server, over memory, so each call meets the same admission and the same payload
rules. Each request gets its own connection, so a session a procedure opens ends with the request.

Every procedure a client calls answers `POST /api/<Service>/<procedure>`, whatever other routes
`google.api.http` gives it, and the document is at `/openapi.json`. `http.prefix` in `beadc.yaml` changes
`/api`. Guard a procedure with its admission: a proxy's rule on one path leaves the others open. A request's
`Authorization` is presented as an `ELSEWHERE`, or as a `JWT` with `GatewayAuthorization::BearerJwt`. A
failure is an `application/problem+json`.

The gateway takes the hosts, origins, proxies and bounds an HTTP server takes. Build them once with
`HttpPolicy::of` and give the result to both as `policy`. hyper cuts a target at its `#` before the gateway
reads it, so have the proxy in front refuse a `#`.

The generated `<Service>HttpClient` calls a gateway on the default routes: `say_hello(&request, &options)`,
and `subscribe_count_down(&request, &options)`, a `Stream` of the result, then the notifications, then the
failure that ends it, if there is one. It never reconnects and follows no redirect, and a credential goes only
over TLS or to the loopback.

### On a server of yours

In place of `start`, `answer(request, peer)` answers a request your application routed to it, `peer` being the
caller's address and port. Callers with a `peer` of `None` count as one address. The request and the response
are those of the `http` and `http-body` 1.x crates. With hyper, that is one `service_fn` for each socket you
accept:

```rust
use std::convert::Infallible;
use std::net::SocketAddr;

use bead::HttpGateway;
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::Request;

let gateway_service = |gateway: HttpGateway, peer: SocketAddr| {
    service_fn(move |request: Request<Incoming>| {
        let answer = gateway.answer(request, Some(peer));
        async move { Ok::<_, Infallible>(answer.await) }
    })
};
```

It answers 404 to a path that is not its own. Your server keeps its own bounds and timeouts, for a request's
head and for a socket that stops reading. Nothing may read the body before the gateway, or the call is
answered 500, unless the body is put back whole with its length. The [support
matrix](../../docs/support.md#differences) has what hyper hides from this check. Mounting it in a framework
such as axum is ahead.

## Debugging and metrics

`client.services()` and `server.services()` tell `on_debug` each step of each call. A router's `on_debug`
tells each envelope, and a broker participant's each parcel. Of a credential, they show the scheme alone.
`filter_debug` and `filter_envelope_debug` wrap a listener so it hears part of it, in the words of
[`spec/debugging.md`, section 6](../../spec/debugging.md#6-the-filter).

A `MetricsRegistry`, given to a client or a server as `metrics_registry`, counts calls, notifications and
durations. Its `exposition()` gives the text Prometheus scrapes, for you to serve.

The same text can carry gauges and counters of your application's own. Declare each family once on the
registry, and hand its samples to `exposition_with`:

```rust
use bead::{
    MetricFamilyOptions, MetricReading, MetricSample, MetricsRegistry, MetricsRegistryOptions,
    ProgrammerError,
};

fn main() -> Result<(), ProgrammerError> {
    let metrics = MetricsRegistry::new(&MetricsRegistryOptions::default())?;
    let options = MetricFamilyOptions::new("How many jobs a queue holds, by queue.")
        .label_names(vec!["queue".to_owned()]);
    let jobs = metrics.declare_gauge("app_jobs", &options)?;
    let queued = [("mail", 3.0), ("print", 0.0)];

    let samples = queued.map(|(queue, count)| MetricSample::new(count).label("queue", queue));
    let text = metrics
        .exposition_with(&[MetricReading::new(&jobs, samples)])?
        .text;

    assert!(text.contains("app_jobs{queue=\"mail\"} 3\n"));

    Ok(())
}
```

A name or a label the format or Bead keeps is refused as it is declared, with the reason. The registry keeps
no sample, so a value you no longer know is one you leave out. A sample at fault, such as one that misses a
label, is left out alone, and `bead_exposition_samples_left_out` counts it by family
([section 12.9](../../spec/debugging.md#12-the-exposition)).

## The runtime

Bead runs on your application's tokio runtime and starts none of its own. Build its parts inside the runtime,
or give them its handle as `runtime`. The runtime needs its time driver, and its IO driver for a socket, so
`enable_all` covers both. A part built without them returns a `ProgrammerError`.

A router is one task that owns its state and runs its jobs one at a time. A resolver runs in a task of its
own. One that blocks holds a worker of a multi-thread runtime, and stops everything on a current-thread one,
the router included. An admission hook, a listener and the call to a notification callback can hold the
router's task. Keep them short, and do a callback's work in the future it returns.

A server's port is let go when the server is stopped, disposed of, or idle with its last handle dropped. While
it holds a connection, dropping its handles stops nothing.

Size the stack your payloads are read on. A typed `proto` read recurses once for each level of nesting, on the
thread that runs it, and a message may be nested 100 deep. On a stack too small for that, the process ends,
whatever peer sent the payload. A frame grows with the message's fields and is larger in a debug build. The
[support matrix](../../docs/support.md#differences) has figures for a level, in its row on a typed `proto`
read.

- On a multi-thread runtime, tokio's `Builder::thread_stack_size` sizes the workers. The project `beadc init`
  writes gives them 16 MiB, as `examples/hello` does.
- On a current-thread runtime, `#[tokio::test]`'s among them, tasks run on the thread that calls `block_on`.
  Size it with `std::thread::Builder::stack_size` where you start it.
- `RUST_MIN_STACK`, in the environment, sizes every thread std starts at its default size: a test's, and
  tokio's workers when `thread_stack_size` is not set.
- A main thread's stack is the platform's: 1 MiB by default with MSVC on Windows, and `ulimit -s` on Linux.

## Inside the workspace

| Folder                        | What it holds                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------- |
| `crates/bead`                 | The core, its transports and the gateway, the test kit, and the conformance players under `tests/` |
| `crates/bead-protobuf`        | The codecs of a protobuf message, the validators beadc's code calls, and protobuf's JSON           |
| `crates/bead-protobuf-build`  | How Bead sets Buffa's generator, for a build script                                                |
| `crates/bead-interop`         | The service every side serves alike                                                                |
| `crates/bead-interop-server`  | Its server, which the other sides call, and the Rust client's trials against each side's server    |
| `crates/bead-goldens`         | The builder's Rust output, compiled as a consumer would                                            |
| `crates/bead-readme`          | The generated Hello service and the Rust README examples                                           |
| `crates/bead-house`           | The house rules no lint holds, and each library's public surface                                   |
| `benches/`, `fuzz/`, `tools/` | The benches, the fuzz targets, and the testees of protobuf's and protovalidate's conformance       |

[Decision
0044](../../docs/decisions/0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md) has
the rules the code keeps, and [Building Bead](../../docs/building.md#rust) the commands, the interop and the
broker's tests.

`crates/bead/src` has one module for each subject, under the name every side gives it:
[decision 0047](../../docs/decisions/0047-every-side-shows-one-public-surface.md) lists them. The core both
routers share is in `router`, the typed services above it in `service`, and `client` and `server` put the
layers together. Each transport has its module. `net` holds what the sockets share, and `screening` what a
server reads of a request before it takes it. The comment at the head of each module says what it holds.

A stack runs on one clock, a `Clock` given to the transport, which every other layer reads. A test steps one
of its own. What bounds the platform's socket, a heartbeat or a close, stays on the real clock
([0011](../../docs/decisions/0011-every-side-takes-its-time-from-a-clock-it-is-given.md)). Clippy refuses a
spawn, a timer or a reading of the time anywhere but in `platform` and the clock, so the core keeps compiling
for a browser.

### Tests

A module's unit tests are beside it, `src/envelope.rs`'s in `src/envelope/tests.rs`. A test the other sides
hold too is named by the same sentence, in snake case, under a comment that names the section of the spec it
holds, `// spec 15.13`. The conformance players are in the `tests/` of `crates/bead` and
`crates/bead-protobuf`. Most have one trial for each entry of their file, named after it.

`bead::testing` is the kit those tests share: a clock to step, the readers of the conformance files, scripted
transports, and the spawns and waits a test may use. What the players, the benches and the fuzz targets reach
beyond the API is `bead::internal`, hidden from the documentation and outside SemVer.
