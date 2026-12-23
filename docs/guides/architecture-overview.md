# How Bead fits together

Read this before you decide whether to use Bead. It says what you write, what `beadc` makes of it, what
runs, and how Bead compares with gRPC-Web, Connect and SignalR.

> Bead's libraries come from its GitHub release and `beadc` from GitHub's container registry. Nothing is
> on npm, NuGet or crates.io yet ([Installing Bead](installing.md)). The [support matrix](../support.md)
> says what each side has.

## From a `.proto` to what runs

You write three things: the `.proto` that declares your services, `beadc.yaml`, which says what each
language gets, and the resolvers and calls. beadc writes what goes between them.

```mermaid
flowchart LR
  proto[".proto files<br/>Bead's options<br/>protovalidate's rules"]
  check["beadc check<br/>the rules"]
  blueprint["blueprint<br/>gen/&lt;name&gt;.blueprint.json"]
  yaml["beadc.yaml<br/>outputs: language, out,<br/>server, client, gateway"]
  generate["beadc generate"]
  ts["TypeScript output<br/>&lt;file&gt;_bead.ts<br/>&lt;file&gt;_pb.ts"]
  cs["C# output<br/>&lt;File&gt;Bead.cs<br/>&lt;File&gt;.cs"]
  rs["Rust output"]
  openapi["OpenAPI document<br/>openapi.out"]
  proto --> check --> blueprint --> generate
  yaml --> generate
  generate --> ts
  generate --> cs
  generate --> rs
  generate --> openapi
```

- **The `.proto`** is the contract. Bead's options, `import "bead/options.proto";`, give each
  service and each procedure an id the wire carries in place of its name, say whether a procedure
  is a plain request, a request that opens a subscription (`notifies`) or a command the server
  sends its client (`command`), and who is admitted. protovalidate's rules on a request's fields
  are compiled into each side, so a request they refuse is answered `PAYLOAD_INVALID` before its
  resolver runs. `stream` is Bead's own and refused in a `.proto`.
- **The blueprint** is the contract as beadc reads it, one JSON file, deterministic: what
  `beadc breaking` compares against an earlier one to find a change that breaks the wire or the
  API.
- **`beadc.yaml`** cuts the blueprint into outputs, one per language and folder. An output that
  names neither `server` nor `client` writes both halves of a service; one that names one of them
  writes that half alone, `server: {}` or `client: {}`. `gateway: {}` adds a gateway that answers its
  procedures over HTTP and JSON. Each can hold a selection of the procedures. A key beadc does not
  read is refused.
- **Each output** holds the halves it selects: a typed server, where a team writes only resolvers,
  and a typed client. Beside them are the messages protoc's plugins write: protoc-gen-es for
  TypeScript, protoc for C#, Buffa for Rust.

Each file and option is in [the builder's README](../../builder/README.md); the
[getting-started guide](getting-started.md) runs the whole path.

## What runs

At run time, a generated service is offered on a server, which runs a router on a transport. The
client is the same three layers, the other way round.

```mermaid
flowchart TB
  subgraph client["Client: TypeScript, C# or Rust"]
    cgen["generated client<br/>StationClient"]
    crouter["router and service manager"]
    ctransport["transport client"]
    cgen --> crouter --> ctransport
  end
  subgraph server["Server: TypeScript, C# or Rust"]
    sgen["generated server<br/>StationServer + your resolvers"]
    srouter["router, service, session and<br/>notification managers"]
    stransport["transport server"]
    stransport --> srouter --> sgen
  end
  ctransport <-->|"Bead envelopes over WebSocket, HTTP,<br/>a Web Worker, memory, MQTT 5 or AMQP 1.0"| stransport
```

- **The envelope** is Bead's unit on the wire: an 8-byte prefix whose first byte is the layout,
  `0xA1`, then a header at fixed big-endian offsets, so a router or a relay reads what an envelope
  is, which call it belongs to and how long it is without decoding its payload
  ([the specification](../../spec/spec.md)).
- **The transports** carry the same envelopes: WebSocket, plain HTTP where WebSocket cannot pass,
  a Web Worker in the page, memory between two routers of one process, and a broker, MQTT 5 or
  AMQP 1.0. Which side has which is a row of [the support matrix](../support.md).
- **The implementations** play the same conformance files and call each other in CI, so a C#
  server and a TypeScript client, as in the getting-started guide, are one protocol.

## One call, one command, one paced subscription

These are the three kinds of call of the getting-started project, as envelopes. A client numbers its calls
with odd ids, and a server its commands with even ones.

```mermaid
sequenceDiagram
  participant C as TypeScript client
  participant S as C#35; server
  C->>S: REQUEST getStationStatus
  Note over S: rules pass, the resolver runs
  S->>C: REQUEST promptOperator (a command)
  Note over C: the operator answers
  C->>S: RESULT promptOperator
  S->>C: RESULT getStationStatus
  C->>S: REQUEST watchTelemetry, SUBSCRIPTION and PACED
  S->>C: RESULT watchTelemetry (subscribed)
  S->>C: NOTIFICATION sample, within the credit
  Note over C: the callback settles
  C->>S: CREDIT, PACED
  S->>C: NOTIFICATION the latest sample of its key
```

The subscription's request gives the first credit. Once the credit is used, a notification waits in a queue,
and a newer one of the same key takes its place. If the queue passes its bounds, 64 notifications or 1 MiB
by default, the subscription ends with `CAPACITY_EXCEEDED`, so the client knows it missed something.

## Bead beside gRPC-Web, Connect and SignalR

Each column says what that project's own documentation says, linked below the table. "Not stated" means those
pages do not say, and nothing more.

| What a team asks                             | Bead                                                                                                                                                                                      | gRPC-Web                                                                                     | Connect                                                                                                                                                                                      | SignalR                                                                                                                                                                                                        |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where is the contract?                       | A `.proto` with Bead's options                                                                                                                                                            | `.proto` definitions, from which protoc generates the messages and the client stub           | A Protocol Buffer schema, from which the client is generated                                                                                                                                 | Hub classes in .NET; a strongly typed `Hub<T>` checks client methods at compile time                                                                                                                           |
| How does a browser reach the server?         | WebSocket or plain HTTP, with no translating proxy; TLS stands in front of the server                                                                                                     | "via a special proxy; by default, gRPC-web uses Envoy"                                       | Connect's own protocol, over the Fetch API and, for client and bidirectional streaming, a WebSocket; or gRPC-Web, which its servers take "without relying on a translating proxy like Envoy" | WebSockets, then Server-Sent Events, then Long Polling, "in order of graceful fallback"                                                                                                                        |
| What does the server push to a browser?      | Notifications of a subscription                                                                                                                                                           | Server streaming: "gRPC-web currently supports 2 RPC modes", unary and server-side streaming | Server streaming, which "works out of the box"; bidirectional streaming where the server accepts WebSockets                                                                                  | Messages to a client, a group or all; server-to-client streams                                                                                                                                                 |
| Can the client pace what it is sent?         | Yes: a window of credit per subscription; a waiting notification is replaced by a newer one of its key                                                                                    | Not stated                                                                                   | Not stated                                                                                                                                                                                   | Not stated                                                                                                                                                                                                     |
| Can the browser send a stream?               | A transfer: a large payload in chunks, under the receiver's credit                                                                                                                        | "Client-side and Bi-directional streaming is not currently supported"                        | Client and bidirectional streaming, over a WebSocket, which "your server has to accept"                                                                                                      | Client-to-server streaming                                                                                                                                                                                     |
| Can the server call the client and await it? | Yes: a command, mid-call, answered by the client's resolver                                                                                                                               | Not stated                                                                                   | Not stated                                                                                                                                                                                   | Yes: client results, `InvokeAsync` on `Client(…)` or `Caller`                                                                                                                                                  |
| Are requests checked against rules?          | Yes: protovalidate's rules, a first set, compiled into each side; `PAYLOAD_INVALID` before the resolver                                                                                   | Not stated                                                                                   | By an interceptor the server adds, which runs Protovalidate: `validate.NewServerInterceptor()` in Go, one the documentation gives in Python                                                  | Not stated                                                                                                                                                                                                     |
| What is on the wire?                         | A binary envelope at fixed offsets; its payload `raw`, `text`, `json` or `proto`                                                                                                          | `grpc-web-text` by default; binary protobuf, "Only unary calls are supported"                | Binary Protobuf or JSON                                                                                                                                                                      | JSON by default, or MessagePack                                                                                                                                                                                |
| After a dropped connection?                  | The application calls `reconnect`; each subscription is dropped and told, and the application subscribes again                                                                            | Not stated                                                                                   | A streaming call over a WebSocket fails `Unavailable`; for a long stream, "make sure your application can reconnect"                                                                         | `withAutomaticReconnect()`, off by default: 0, 2, 10 and 30 s, then stops; a new connection id. Stateful reconnect, once enabled, resumes "with the same connection ID after a temporary network interruption" |
| Which languages?                             | TypeScript and C# at parity; Rust has the core, WebSocket, HTTP, MQTT 5 and the HTTP/JSON gateway, and the support matrix lists what it lacks                                             | "A JavaScript implementation of gRPC for browser clients"                                    | Go, TypeScript and JavaScript, Swift, Kotlin, Python, Rust, Dart                                                                                                                             | An ASP.NET Core server; clients by platform                                                                                                                                                                    |
| How is it installed?                         | beadc's image from ghcr.io, pinned by its digest; the TypeScript tarball and the C# packages from the release's GitHub Release, checked by their sums and provenance; Rust by its Git tag | From npm, `grpc-web`                                                                         | From npm, `@connectrpc/connect` and `@connectrpc/connect-web`                                                                                                                                | The JavaScript client from npm, `@microsoft/signalr`                                                                                                                                                           |

The other projects' cells quote or sum up their own pages: gRPC-Web's
[README](https://github.com/grpc/grpc-web); Connect's [introduction](https://connectrpc.com/docs/introduction),
[protocol](https://connectrpc.com/docs/protocol), [web client](https://connectrpc.com/docs/web/getting-started),
[streaming in a page](https://connectrpc.com/docs/web/streaming/), and interceptors in
[Go](https://connectrpc.com/docs/go/interceptors/) and [Python](https://connectrpc.com/docs/python/interceptors/);
SignalR's [overview](https://learn.microsoft.com/en-us/aspnet/core/signalr/introduction),
[hubs](https://learn.microsoft.com/en-us/aspnet/core/signalr/hubs),
[streaming](https://learn.microsoft.com/en-us/aspnet/core/signalr/streaming),
[configuration](https://learn.microsoft.com/en-us/aspnet/core/signalr/configuration) and
[JavaScript client](https://learn.microsoft.com/en-us/aspnet/core/signalr/javascript-client).
Bead's cells come from [the root README](../../README.md), [the support matrix](../support.md),
[the builder's README](../../builder/README.md) and the implementations' READMEs.

Bead suits a client and a server that hold a conversation: state the client follows as it changes, a server
that asks its client something in the middle of a call, a large upload beside other calls, or calls across a
broker that already joins your services and devices. A browser speaks it directly, with no translating
proxy.

If plain requests and answers are all you need, the others have packages on public registries and years of
use behind them. Bead has not run in production.
