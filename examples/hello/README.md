# hello

A small service written over what beadc generates, in TypeScript, in C# and in Rust. The contract is one
`.proto`, [`proto/hello/v1/hello.proto`](proto/hello/v1/hello.proto). From it, beadc writes the messages, a
typed server, a typed client and the wiring that joins them to their transports, in each language. What is
left is written by hand: the resolvers, the admission hook, the calls and a `main`.

Each language's half is one program. It serves `HelloService` over WebSocket and through an HTTP gateway,
calls a server with its own client, and prints what each call gave. The three halves print the same lines.

`HelloService` has one of each kind of thing a service declares:

- `sayHello` greets a name. Given none, it asks its caller's with the command `askName`, which the client
  answers. If that name is empty too, it fails with `NAMELESS`, a failure of the service's own catalogue.
- `countDown` answers, then notifies a `Tick` a step, down to 0. Its hook, `greeted`, admits only a connection
  that said hello.
- A rule in the `.proto`, `[(buf.validate.field).int32.lte = 10]`, bounds where the count starts. beadc
  compiles it into each half's validator. The server refuses a count past 10 with `PAYLOAD_INVALID`, before
  its resolver runs.
- `listGreeted` is for an administrator's program, which this example does not have. In `beadc.yaml`, each
  server, client and gateway leaves it out with `procedures: { exclude: [Hello/listGreeted] }`. There is no
  resolver to write for it, and its two messages are not in the generated code.

The client subscribes to the ticks with a window of 1, so the next one comes once the callback before it
settled.

## The files

| Path                               | What it is                                                                                               |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `beadc.yaml`, `proto/`, `buf.yaml` | The contract and its outputs, one a language, each with its server, its client, its gateway and a wiring |
| `beadc.sh`, `beadc.ps1`            | The wrappers that run beadc's image, as `beadc wrapper` prints them                                      |
| `gen/hello.blueprint.json`         | The blueprint beadc resolves the `.proto` into                                                           |
| `gen/openapi.json`                 | The OpenAPI document of the whole contract; each half's gateway serves that of the procedures it takes   |
| `typescript/`                      | The TypeScript half, a Yarn project: `src/`, and beadc's output in `generated/`                          |
| `dotnet/`                          | The C# half, one project, `Hello.csproj`, with beadc's output in `generated/`                            |
| `rust/`                            | The Rust half, a Cargo project of its own: `src/`, with beadc's output in `src/generated/`               |

A half has the same parts in each language. `main` gives the wiring its choices and runs it. `calls` makes the
calls and prints them. `dependencies` is what the resolvers are given. Each resolver has a file, under
`resolvers/`, and so does each command the client answers, under `commands/`.

## Running a half

[Building Bead](../../docs/building.md#the-example) says how to build each one. Then, from this folder:

```sh
node typescript/dist/hello.mjs
dotnet dotnet/bin/Debug/net10.0/Hello.dll
rust/target/debug/hello
```

Any of the three prints:

```text
webSocket listens at 127.0.0.1:8411
gateway listens at 127.0.0.1:8413
countDown before sayHello: server protocol failure 33 ACCESS_DENIED: say hello first
sayHello Bead: Hello, Bead!
sayHello, nameless: Hello, Ada!
countDown from 11: server protocol failure 52 PAYLOAD_INVALID: from: must be less than or equal to 10 (int32.lte)
countDown from 3: 3 2 1 0
sayHello, nameless again: NAMELESS, nobody to greet
```

The hook refuses the first call, since this connection has not said hello yet. In the third, the server asks
the client for a name and the client answers `Ada`. The client has only that one, so the last call is left
with nobody to greet.

The half then serves until Ctrl-C or SIGTERM, and exits 0. It waits up to 5 seconds for a peer that does not
answer its close, and up to 10 when its server and its client each have one. Docker waits 10 seconds too
before it kills a container. If a half cannot start, or if a call fails in a way it does not expect, it
prints why on its standard error and exits 1.

It listens on `127.0.0.1` alone, and three variables give its ports:

| Variable                      | What it is                                | Default |
| ----------------------------- | ----------------------------------------- | ------- |
| `BEAD_WEB_SOCKET_LISTEN_PORT` | The port its server listens on            | `8411`  |
| `BEAD_WEB_SOCKET_PORT`        | The port of the server its client calls   | `8411`  |
| `BEAD_GATEWAY_LISTEN_PORT`    | The port its gateway listens on, for HTTP | `8413`  |

## One half calling another

By default a half's client calls its own server. To have the Rust client call the C# server, start the C# half
on the default ports:

```sh
dotnet dotnet/bin/Debug/net10.0/Hello.dll
```

In a second terminal, start the Rust half with its client on the C# server's port and its own two listeners on
ports of their own:

```sh
BEAD_WEB_SOCKET_PORT=8411 BEAD_WEB_SOCKET_LISTEN_PORT=8421 BEAD_GATEWAY_LISTEN_PORT=8423 rust/target/debug/hello
```

The same two in PowerShell:

```powershell
dotnet dotnet/bin/Debug/net10.0/Hello.dll
```

```powershell
$env:BEAD_WEB_SOCKET_PORT = '8411'
$env:BEAD_WEB_SOCKET_LISTEN_PORT = '8421'
$env:BEAD_GATEWAY_LISTEN_PORT = '8423'
rust/target/debug/hello
```

The second half prints its own two addresses, 8421 and 8423, then the same six lines, answered by the first.
Give it all three variables. With `BEAD_WEB_SOCKET_PORT` alone, its server asks for the port the first half
holds, and it ends on a line that says the port is taken.

## Calling the gateway with curl

While a half runs, its gateway takes a POST for each procedure it was generated for:

```sh
curl -i -H 'content-type: application/json' -d '{"name":"Ada"}' http://127.0.0.1:8413/api/Hello/sayHello
curl -i -H 'content-type: application/json' -d '{}' http://127.0.0.1:8413/api/Hello/sayHello
curl -i -H 'content-type: application/json' -d '{"from":3}' http://127.0.0.1:8413/api/Hello/countDown
curl -i -H 'content-type: application/json' -d '{}' http://127.0.0.1:8413/api/Hello/listGreeted
curl http://127.0.0.1:8413/openapi.json
```

In PowerShell 7.6, the same lines work as they are.

The first answers 200 and `{"greeting":"Hello, Ada!"}`. The next two are refused, because each HTTP exchange is
a Bead connection of its own, which ends with it
([`spec/transcoding.md`](../../spec/transcoding.md)):

- With no name, the server's `askName` finds no client to answer it. The resolver fails, the caller gets 500
  `PROCEDURE_FAILED`, and the half prints the reason on its standard error.
- `countDown` gets 403 `ACCESS_DENIED`, whatever its number, since no exchange has said hello before.

A refusal's body is a problem ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)) with Bead's code and scope.
`listGreeted` gets 404: the gateway leaves it out, so it has no route.
The last line gives the document as beadc wrote it.

## Calling the gateway with the generated client

`gateway: {}` also gives each output a `HelloHttpClient`, which calls the gateway over HTTP. In TypeScript, from
a file of `src/`:

```ts
import { HelloHttpClient } from '../generated/bead_http.ts';

const hello = new HelloHttpClient('http://127.0.0.1:8413');
const answer = await hello.sayHello({ name: 'Ada' });
console.log(answer.greeting);
```

In C#:

```csharp
using Hello.V1;

using var hello = new HelloHttpClient(new Uri("http://127.0.0.1:8413"));
var answer = await hello.SayHello(new SayHelloRequest { Name = "Ada" });
Console.WriteLine(answer.Greeting);
```

In Rust, with the crate's feature `gateway`:

```rust,no_run
use std::error::Error;

use bead::{HttpCallOptions, HttpCallerOptions};
use hello::generated::bead_http::HelloHttpClient;
use hello::generated::messages::hello::v1::SayHelloRequest;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let hello = HelloHttpClient::new("http://127.0.0.1:8413", &HttpCallerOptions::default())?;
    let request = SayHelloRequest { name: "Ada".to_owned(), ..SayHelloRequest::default() };
    let answer = hello.say_hello(&request, &HttpCallOptions::default()).await?;
    println!("{}", answer.greeting);
    Ok(())
}
```

A refusal is thrown as a `FailureError` or a `FailureException` with its Bead code and scope. In Rust it is
the `CallError` of the call. `subscribeCountDown`, `SubscribeCountDown` and `subscribe_count_down` give the
result and then the notifications as one sequence, but this service refuses them, for the same reason as
curl's `countDown`.

## What a project of your own does differently

Here, each half takes Bead's libraries from this checkout: a `portal:` in `typescript/package.json`,
`ProjectReference`s in `dotnet/Hello.csproj`, a `path` in `rust/Cargo.toml`. Yours takes a release, as
[Installing Bead](../../docs/guides/installing.md) says for each language. A few things follow:

- In TypeScript, a release's package holds JavaScript with its type declarations. Here the `portal:` reads
  the package's sources, whose imports name no extension, so esbuild makes the program that runs, and
  [`typescript/tsconfig.consumer.json`](typescript/tsconfig.consumer.json) has what the compiler needs to read
  them.
- In Rust, [`rust/Cargo.toml`](rust/Cargo.toml) has the exact versions of `buffa` and `buffa-descriptor` that
  the generated messages need. Its lints are the Rust side's own, and they are why `main.rs` mounts the
  generated code as `pub mod generated`. Under Rust's default lints, `mod generated;` does.
- If your own build writes the messages, set `messages: external`.
  [The builder's README](../../builder/README.md#messages-your-own-build-writes) says what each language's
  build needs.
- To start a service from nothing, `beadc init` writes one that runs
  ([A service](../../builder/README.md#a-service)).
