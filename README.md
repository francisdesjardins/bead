# Bead

[![CI](https://github.com/francisdesjardins/bead/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/francisdesjardins/bead/actions/workflows/ci.yml?query=branch%3Amain)
[![Fuzz](https://github.com/francisdesjardins/bead/actions/workflows/fuzz.yml/badge.svg)](https://github.com/francisdesjardins/bead/actions/workflows/fuzz.yml)
[![Release](https://img.shields.io/github/v/tag/francisdesjardins/bead?filter=v*&sort=semver&label=release)](CHANGELOG.md)
[![Spec](https://img.shields.io/github/v/tag/francisdesjardins/bead?filter=spec-v*&sort=semver&label=)](spec/spec.md)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Bead is a typed contract for teams that call each other in TypeScript, C# and Rust, from a browser, a
service or a device behind a broker. A service is declared once, in a `.proto`, and `beadc` generates
its server and its client in each language. Underneath is a binary wire protocol, with a written
specification and the conformance files every implementation plays.

It carries requests, subscriptions the client paces, large transfers, cancels, and the calls a server
makes to its client. It runs over WebSocket, plain HTTP, a Web Worker, memory, MQTT 5 and AMQP 1.0.
The Rust side's AMQP 1.0 binding is ahead, and the [support matrix](docs/support.md) lists every
other place where a side differs.

Bead is an experiment, to see how far a custom binary protocol and one `.proto` file can go. It is one
person's project, kept at its author's pace. It has not reached 1.0.0, so a minor release may break,
and it has not run in production.

## In code

What is left to write is the resolvers and the calls. This is adapted from
[`examples/hello`](examples/hello), whose C# and Rust halves do the same. There, the wiring beadc writes joins
the parts. Here `server` listens on `port`, `dependencies` go to each resolver, and the `greeted`
admission hook checks that `sayHello` has greeted the caller before `countDown` runs:

```ts
// the server: a resolver in a file of its own, which asks its caller back before it answers
export const sayHello = helloDefiners<IDependencies>().sayHello((_dependencies, { to }) => {
  return async ({ connectionHandle, payload }, response) => {
    const caller = to(connectionHandle);
    const name =
      payload.name === ''
        ? (await caller.command.askName({ question: 'What is your name?' })).name
        : payload.name;

    return response({ greeting: `Hello, ${name}!` });
  };
});

// then the service, offered with its admission hooks, by the names the .proto gives them
const hello = new HelloServer({ admissions: { greeted } });

hello.on('sayHello', sayHello(dependencies, hello));
hello.on('countDown', countDown(dependencies, hello)); // its resolver, in a file of its own
hello.offer(server);

// the client: answers the server's command, calls, and follows a subscription at its own pace
await using client = createWebSocketClient();
const greeter = new HelloClient(client, { windows: { countDown: 1 } });

greeter.on('askName', (_request, response) => {
  return response({ name: 'Ada' });
});
await client.connect({ host: '127.0.0.1', port });

const { greeting } = await greeter.sayHello({ name: '' }); // 'Hello, Ada!'

await greeter.notifications.countDown({ from: 3 }, async ({ remaining }) => {
  // a window of 1: the next tick waits until this callback settles
});
```

## Where to start

- To see it run, open [the demo](https://beadproto.dev/playground/). It has a button for each kind of
  call and logs the envelopes. Its server runs in your browser.
- To build something, start with [Your first service](docs/guides/first-service.md): a server and a
  client in one TypeScript program, then a call you add yourself. After it,
  [Getting started](docs/guides/getting-started.md) builds a complete project, a C# server and a
  TypeScript client.
- To add Bead to a project you already have, follow [Installing Bead](docs/guides/installing.md).
- To decide whether it fits, read [How Bead fits together](docs/guides/architecture-overview.md),
  which sets it beside gRPC-Web, Connect and SignalR.
- For a `JWT`, sessions, roles, reconnection, Prometheus or the DevTools panel, there are
  [recipes](docs/guides/cookbook-realtime.md), among them how to authenticate a connection with
  [your identity provider's token](docs/guides/cookbook-realtime.md#authenticate-with-your-identity-providers-token).
- To know the protocol, read [the page](https://beadproto.dev/) first, then
  [the specification](spec/spec.md).

## Why another protocol

gRPC-Web carries unary calls and server streaming to a browser. Connect adds a client's stream, over a
WebSocket. Neither documents a server's own call to its client. Bead carries all of these, over a
WebSocket or plain HTTP, and adds what a long conversation needs:

- A subscription can be paced. The server sends only what the client has credited. While it waits, a
  state keeps its latest value and an event keeps every one. A queue past its bound ends the
  subscription with a failure the client sees.
- A transfer goes in chunks, as fast as its receiver credits them, and other calls carry on beside it.
- Each call can present its own credential, which outlives a dropped connection and crosses a relay to
  the server that verifies it.
- Every envelope opens with an 8-byte prefix and keeps its fields at fixed offsets, so a router or a
  relay can forward a call without parsing its payload.
- Teams that do not speak Bead can call the same procedures in HTTP and JSON, through a gateway each
  side offers.

The TypeScript, C# and Rust sides behave alike because each plays the same conformance files, and
because they call each other in CI.

## Install

Nothing is on npm, NuGet or crates.io yet. Each [GitHub release](https://github.com/francisdesjardins/bead/releases)
carries the TypeScript tarball and the C# packages, with their SHA-256 sums and build provenance. Rust
takes the release's Git tag, and `beadc` is an image on GitHub's registry.
[Installing Bead](docs/guides/installing.md) gives the commands for each, and how to check what you
downloaded.

## What is in the repository

| Folder                                                               | What it holds                                                                       |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [`spec/`](spec/README.md)                                            | The specification, its two companions, the conformance files and their generators   |
| [`implementations/typescript`](implementations/typescript/README.md) | The TypeScript side, the demo and the DevTools extension                            |
| [`implementations/dotnet`](implementations/dotnet/README.md)         | The C# side                                                                         |
| [`implementations/rust`](implementations/rust/README.md)             | The Rust side                                                                       |
| [`builder/`](builder/README.md)                                      | `beadc`, the generator                                                              |
| [`examples/hello`](examples/hello/README.md)                         | A small project, as someone using Bead would write it, in the three languages       |
| [`site/`](site)                                                      | The page beadproto.dev serves                                                       |
| [`docs/`](docs)                                                      | The guides, the support matrix and the [decision records](docs/decisions/README.md) |

Each implementation keeps its own toolchain and runs from its own folder. All they share is `spec/`.

## Build it and run its tests

With Node 24.9, the .NET 10 SDK or Rust 1.101.0, depending on the side:

```sh
(cd builder && yarn install --immutable)
cd implementations/typescript && yarn install --immutable && yarn check && yarn test
cd implementations/dotnet && dotnet test --solution Bead.slnx
cd implementations/rust && cargo test --workspace --all-features --locked
```

[Building Bead](docs/building.md) has the rest: every check of each side, the interop between them,
the brokers, the demo, the extension and the page.

## What comes next

The Rust side's AMQP 1.0 binding comes first. After it come payload rules written in CEL, a close code
carried when a connection closes, and a relay that carries a subscription. The
[decisions' index](docs/decisions/README.md#where-bead-goes) lists what is further away, publication on
the three registries included.

## How Bead is made

The ideas, the protocol's design and the TypeScript side's first versions are mine. TypeScript is where
my expertise has been these last years. I know the other languages less well, and I am not an expert in
every RFC the spec cites. Much of the rest was written by AI agents working under this repository's
rules: the other implementations, the generator, much of what has changed on the TypeScript side since,
and many of the spec's readings of standards.

Those rules hold every side to the same conformance files, to the interop and to strict linters, and
every change that reaches across the languages goes through an adversarial review before it lands. The
tests and those reviews have checked the C# and Rust idioms and the readings of the standards. Nobody
with the knowledge to judge them has. If you have it, corrections are welcome.

## Contributing

Commits follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) and branches
follow git-flow. A change worth telling goes in the [CHANGELOG](CHANGELOG.md) with the commit that makes
it, and the reason behind a design goes in a [decision record](docs/decisions/README.md).
[Maintaining Bead](docs/maintaining.md) covers the checks, the daily chores and the release.

## Licence

[Apache-2.0](LICENSE)
