# Bead

[![CI](https://github.com/francisdesjardins/bead/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/francisdesjardins/bead/actions/workflows/ci.yml?query=branch%3Amain)
[![Fuzz](https://github.com/francisdesjardins/bead/actions/workflows/fuzz.yml/badge.svg)](https://github.com/francisdesjardins/bead/actions/workflows/fuzz.yml)
[![Release](https://img.shields.io/github/v/tag/francisdesjardins/bead?filter=v*&sort=semver&label=release)](CHANGELOG.md)
[![Spec](https://img.shields.io/github/v/tag/francisdesjardins/bead?filter=spec-v*&sort=semver&label=)](spec/spec.md)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Bead is an exploration: how far one `.proto` file, a generator and a hybrid binary protocol can go —
a specification with its conformance files, two implementations at parity and a third, its core,
its transports over WebSocket and HTTP and its MQTT 5 binding, and the tools around them. It is a
personal project, kept at its author's pace.

Bead is a binary wire protocol for calls between a client and a server: a request and its result or
failure, a subscription and its notifications, the commands a server sends back, cancels, sessions,
relays, and transfers of large payloads under credit. Each envelope is written at fixed big-endian
offsets, behind an 8-byte prefix whose first byte is the layout, `0xA1`, so a reader knows before
anything else whether it can read the rest.

This repository holds the protocol and its implementations, side by side:

- **the specification**, and the conformance files every implementation plays;
- **a TypeScript implementation**: WebSocket, HTTP, Web Worker and in-memory transports, each a
  client and a server, a broker's core over an in-memory broker, over MQTT 5 and over AMQP 1.0, its
  adapters over MQTT.js and rhea, a server's transports joined into one, the client and server
  routers, the service, session and notification managers, a gateway that answers a service's
  procedures over HTTP and JSON, and a demo;
- **a C# implementation** at behavioural parity with it: the same envelope, the same routers, the
  WebSocket, HTTP and in-memory transports, the broker's core over an in-memory broker, over MQTT 5
  and over AMQP 1.0, its adapters over MQTTnet and AMQPNetLite, the joined one, and the same
  gateway;
- **a Rust implementation**: the envelope's codec; the client and server routers with their
  service, session and notification managers, and the service layer, its server half and its client
  half; sessions and credentials with a `JWT`'s verification; the clock it is given and every
  duration held as spec 1.4 holds it; the trace, the filter and the registry, and a participant's
  trace of its parcels; the WebSocket, HTTP and in-memory transports; the broker's core over an
  in-memory broker, MQTT 5 over a broker, and the joined transport; the `proto` payload's codec on
  Buffa and the validators' runtime; the same gateway, on its own listener or mounted on hyper, with
  protobuf's JSON by Bead's mapping; and what beadc writes for it, each package's typed server and
  client beside the messages Buffa writes, and an output's route table, document and HTTP client —
  playing every conformance file it reaches, each part it lacks a row of the support matrix ahead
  ([0044](docs/decisions/0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md),
  [0049](docs/decisions/0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md),
  [0050](docs/decisions/0050-the-rust-sides-broker-bindings-are-features-of-its-core-and-mqtt-5-a-client-of-its-own-over-its-sockets.md),
  [0051](docs/decisions/0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md),
  [0052](docs/decisions/0052-the-rust-sides-gateway-is-a-feature-of-its-core-its-json-mapping-a-feature-of-its-proto-codec-and-a-head-never-holds-a-stream.md));
- **an interop service** every side offers, which each other side's client calls over WebSocket,
  HTTP and MQTT 5, and the TypeScript and C# sides' over AMQP 1.0 too, beside a gateway whose routes
  each other side's generated HTTP client calls.

**Each release publishes its libraries through Git and its GitHub Release.** The TypeScript tarball
and the C# packages are attached with SHA-256 sums and build provenance; Rust is consumed by its
Git tag ([Install](#install),
[0061](docs/decisions/0061-the-libraries-are-attached-to-each-github-release-summed-and-attested-and-rust-is-taken-by-its-tag.md)).
No library goes to a package registry. beadc's image goes to GitHub's container registry,
`ghcr.io/francisdesjardins/beadc:<version>`, attested and signed, and a team pins it by its digest
([0055](docs/decisions/0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md)).
Before 1.0.0, the wire, the names and the API change freely, and a minor may break. The libraries
are published per release so that a team pins the version it builds against. Bead has not run in
production.

## At a glance

A service is declared once, in a `.proto` with Bead's options, and `beadc` generates its server and
its client in TypeScript, in C# and in Rust. What is left to write is the resolvers and the calls,
here abridged from [`examples/hello`](examples/hello), whose C# and Rust halves write the same:

```ts
// the server: its admission hooks, by the names the .proto gives them, and a resolver that asks
// its caller back before it answers
const hello = new HelloServer({ admissions: { greeted } });

hello.on('sayHello', async ({ connectionHandle, payload }, response) => {
  const name =
    payload.name === ''
      ? (await hello.command.askName({ question: 'What is your name?' })({ connectionHandle })).name
      : payload.name;

  return response({ greeting: `Hello, ${name}!` });
});
hello.offer(server);

// the client: answers the server's command, calls, and follows a subscription at its own pace
await using client = createWebSocketClient();
const greeter = new HelloClient(client, { windows: { countDown: 1 } });

greeter.on('askName', (_request, response) => {
  return response({ name: 'Ada' });
});
await client.connect({ host: '127.0.0.1', port });

const { greeting } = await greeter.sayHello({ name: '' })(); // 'Hello, Ada!'

await greeter.notifications.countDown({ from: 3 }, async ({ remaining }) => {
  // a window of 1: the next tick waits until this callback settles
})();
```

## Getting started for teams

**[Getting started](docs/guides/getting-started.md)** verifies beadc's published image, pins it by
its digest, and builds a service from an empty folder to a running C# server and a TypeScript
client, in Node and in a page: a request held to its rules, a command the server sends mid-call,
and a subscription the client paces. Beside it,
[real-time recipes](docs/guides/cookbook-realtime.md) — a `JWT` and admission hooks, reconnection,
Prometheus in .NET, Chrome's DevTools — and [how Bead fits together](docs/guides/architecture-overview.md),
with Bead beside gRPC-Web, Connect and SignalR.

## Next to the alternatives

gRPC-Web carries unary calls and server streaming to a browser. Connect adds a client's stream, over
a WebSocket. Neither documents a server's own call to its client. Bead carries all of these, and
subscriptions the client paces, over a WebSocket or plain HTTP.

## Why Bead

A client and its server talk in more ways than requests and answers. The server pushes changes the
client must keep up with. A large file goes up while other calls carry on. A call is cancelled
halfway. A call presents its own credential — a signed token, say — which outlives a dropped
connection and crosses a relay to the server that verifies it, and the server sometimes has to ask
the client something. Bead carries all of it in one small binary envelope, whatever carries the
envelope: WebSocket, plain HTTP where WebSocket cannot pass, a Web Worker in the page, memory
between two routers of one process, and a topic-based publish/subscribe broker, its core and an
in-memory broker on every side, MQTT 5 its first binding to a real broker
([0041](docs/decisions/0041-over-mqtt-5-a-participant-is-one-clean-link-and-a-parcel-one-publish-each-counted-to-its-byte.md))
and AMQP 1.0 on RabbitMQ 4 its second
([0043](docs/decisions/0043-over-amqp-1-0-a-participant-is-one-connection-whose-exclusive-inbox-ends-with-it-and-a-parcel-one-message-of-one-profile-each-counted-to-its-byte.md)).

- **Read without decoding.** A fixed 8-byte prefix and fixed offsets say what an envelope is, which
  call it belongs to and how long it is. A router or a relay acts on it without parsing its payload,
  whatever that payload's format.
- **Subscriptions the client can pace.** A paced subscription sends only what the client has
  credited. What waits is kept by key, so a state keeps its latest value and an event keeps every
  one. A queue past its bound ends the subscription out loud, never in silence.
- **Large payloads under credit.** A transfer goes in chunks, as fast as its receiver credits them,
  beside the calls still under way.
- **Everything a conversation needs**: cancel, sessions, a credential on each call — a JWT, or
  what its transport carries — relays that forward it to the destination that verifies it, and
  commands, the server's own calls to the client.
- **One behaviour in every language.** The spec and its conformance files are the contract. Every
  implementation plays them, the Rust side with their AMQP 1.0 cases ahead, with its binding; the
  three call each other in CI over
  WebSocket, HTTP and MQTT 5, and the TypeScript and C# ones over AMQP 1.0 too, and through each
  other's gateway.
- **No dependency.** The TypeScript side runs in browsers and in Node with nothing else installed.
  Its four optional peers come with what a project uses: protobuf-es to bind `proto`, MQTT.js over
  MQTT 5, rhea over AMQP 1.0, and undici in Node, for an HTTP client's `tls` and for a client that
  connects the loopback's names to the loopback without asking a resolver.

Bead fits wherever a client and its server hold a conversation rather than trade messages: directly,
from a browser over WebSocket or plain HTTP, and across a topic-based publish/subscribe broker that
already joins services and devices, MQTT 5's and AMQP 1.0's. Think of a dashboard
or a collaborative tool that follows state as it changes, an app that uploads large files while it
keeps working, a back office whose server needs to ask the client something, or a gateway that
forwards calls it never reads. A browser speaks Bead natively, with no proxy in between. Over a
broker, Bead adds what topics alone lack: calls with their answers and failures, cancels, each
client's own pace, and transfers under credit. Both ends keep the same API, whatever carries the
envelopes.

## Where Bead goes

- **Next**: the Rust side's AMQP 1.0 binding, a record of its own
  ([0044](docs/decisions/0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)),
  a row of the [support matrix](docs/support.md#differences) ahead.
- **Then**: a payload's rules written in CEL, a total subset beadc compiles into each side beside
  the rules it compiles already
  ([0035](docs/decisions/0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md));
  a connection's close code carried on `close`
  ([0033](docs/decisions/0033-a-side-bounds-what-a-peer-holds-of-it.md)); and a relay that carries
  a subscription, which a page across a broker needs
  ([0019](docs/decisions/0019-a-relay-terminates-each-leg-and-routes-nothing-past-it.md)).
- **Further**: one corpus read alike by every side's parsers, held as a gate as
  `tools/protobuf-conformance.mjs differential` holds a `proto` payload; the transports' client part
  of the conformance over HTTP and a WebSocket, a relay across languages in the interop, the core in
  a page and in a worker, the DevTools extension on Firefox, a counted call's cost measured against
  an uncounted one, a constrained C side and publication on npm, NuGet and crates.io, each bound
  by the records that [the index](docs/decisions/README.md#where-bead-goes) names, with what else
  is ahead.

## Layout

```
spec/                         spec.md, debugging.md, transcoding.md, the conformance files every side reads, and check.py
  generators/                 the Python scripts that write them
  schemas/                    their JSON Schemas
  pki/                        the test PKI every side's TLS tests read, and make.sh, which writes it
implementations/
  typescript/                 a Yarn project of its own: src/, interop/, demo/, devtools/, browser/, tools/
  dotnet/                     Bead.slnx: src/, interop/, tests/, tools/Bead.Fuzz; and the other tools/, outside it
  rust/                       a Cargo workspace of its own: crates/ (bead, bead-protobuf, bead-protobuf-build, bead-interop, bead-interop-server, bead-house), benches/; fuzz/ and tools/, outside it
builder/                      beadc, the builder: a Yarn project of its own: src/, proto/, test/, tools/
  Dockerfile                  beadc's image, built from the root, its tests run on the image itself
  wrappers/                   beadc.sh and beadc.ps1, which run the image, as templates beadc fills
  licenses/                   protobuf's licence, which the image ships for protoc and a package that carry none
examples/
  hello/                      a project as a consumer writes one, its TypeScript, C# and Rust halves generated by beadc
site/                         the page beadproto.dev serves, in English and French: src/, diagrams/, dist/index.html, built; its icons and its deploy
beadc.yaml                    the interop's code, generated from its blueprint by beadc
docs/
  decisions/                  the decision records, and their index
  support.md                  the support matrix: each feature in each language, and its test
tools/                        repository checks, a feature's finish, the release, the coverage report, bench-release.mjs, bench-compare.mjs and fuzz.mjs, the brokers' fixtures, mqtt-broker.mjs, amqp-broker.mjs and broker-fixture.mjs, verify-image.mjs, which runs a document's verify block for beadc's image, Node without dependencies; check-versions.mjs runs the spec's check through the Python it is given
  fuzz/                       fuzzer.json, the pin of the C# side's fuzzer and of its instrumenter
  protobuf-conformance/       runner.json, the pin of protobuf's conformance runner and its floor, and the testees' service.proto
  protovalidate-differential/ pin.json, the pin of protovalidate-es and the packages it needs
.githooks/                    the repository checks before each commit, opt-in
.github/
  workflows/                  ci.yml, the CI; fuzz.yml, the weekly fuzzing campaign; bench.yml, each side's bench against the last release; image.yml, beadc's image at each release; guides.yml, the getting-started guide's verify block
  dependabot.yml              the dependencies' updates, every week, grouped
CLAUDE.md, .claude/workflows/ the standing instructions for Claude sessions, and their workflows
```

Each implementation has its own toolchain, lockfile, linter, formatter and test runner, and runs
from its own folder. The root has no `package.json` and no task runner; it holds what every side
shares, above all `spec/`, which each reads in its tests.

## The specification and its conformance files

[`spec/spec.md`](spec/spec.md) states what every implementation does, in the RFC 2119 sense. Each
file of entries is named by a section whose clauses it plays, and each entry cites the units it
checks: [`units.txt`](spec/units.txt) lists every unit, whether an entry cites it or why none does,
and the hash of its text. Its companion, [`spec/debugging.md`](spec/debugging.md), states what a
side traces, filters and counts beside the wire, and its second,
[`spec/transcoding.md`](spec/transcoding.md), what a side's gateway answers over HTTP of its
procedures, each under a version of its own. Beside them:

| File                                                            | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`vectors.json`](spec/vectors.json)                             | 647 named vectors in 23 groups: headers and envelopes read and written back to their bytes, the refusals, each with its code, the path a transport's `pathname` writes, or its refusal, the host and the port a transport client reads at its connect, or refuses, a `JWT`'s verdicts, the credentials refused with their told reason, a broker's parcels and the messages refused as parcels, an MQTT 5 PUBLISH counted to its every byte under a bound, the Reason Codes each MQTT 5 acknowledgement's table names, an MQTT 5 CONNECT's flags and properties present, and an AMQP 1.0 message written and counted to its every byte |
| [`conversations.json`](spec/conversations.json)                 | The conversations: envelopes in and out of a server, step by step, over one connection or several, under the limits and pacing each one sets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [`transports.json`](spec/transports.json)                       | 340 cases: what a transport's server does at its edge, over HTTP, over a WebSocket and over a broker, in memory, over MQTT 5 and over AMQP 1.0, the bytes each way, and over a broker what a client's transport does with the parcels its acceptors send, and the brokers the cases over MQTT 5 and AMQP 1.0 play against                                                                                                                                                                                                                                                                                                             |
| [`clocks.json`](spec/clocks.json)                               | 9 clock cases: what every side's test clock does when a case advances it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| [`durations.json`](spec/durations.json)                         | 36 places that take a duration an application gives a side, by 58 ways, and what each makes of each of 19 inputs: held, at once, never, its default, or refused and why                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [`limits.json`](spec/limits.json)                               | 9 limits and 126 cases of their ranges and refusal order, as a router, a server or a client built with its router and the HTTP gateway judge them, the message bound and whole-envelope builds among them                                                                                                                                                                                                                                                                                                                                                                                                                             |
| [`identities.json`](spec/identities.json)                       | 31 procedure names, 28 ids and revisions and 6 procedure kinds, each declared the six ways a side declares, and 8 pairs of names: what a router takes, or refuses and why, as a procedure is declared                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| [`codecs.json`](spec/codecs.json)                               | Payloads read and values written, in `raw`, `text`, `json` and `proto`: the bytes written back, a JSON value in its canonical form, the fields a `proto` payload reads, or refused and why                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [`codecs.proto`](spec/codecs.proto)                             | `Probe`, the fixed message the `proto` rows of `codecs.json` read and write, which each side's tests generate with their stock protobuf generator                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| [`debug-filters.json`](spec/debug-filters.json)                 | 52 debug filters, what each reads as and which calls and envelopes it keeps, or why it is refused, and 6 filters given as functions, event by event                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| [`metrics.json`](spec/metrics.json)                             | 24 expositions, the text a registry writes for what it counts, byte for byte, 61 exits of the interop service's server, the series each step moved, and 5 ceilings a registry is made with, taken or refused                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [`validations.json`](spec/validations.json)                     | 180 verdicts, payloads judged by their message's rules, the violations each gives in their order, and 64 details, what `PAYLOAD_INVALID`'s detail writes and reads                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| [`validations.proto`](spec/validations.proto)                   | the messages the verdicts judge, their rules protovalidate's, which beadc generates every side's validators for                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [`transcoding.json`](spec/transcoding.json)                     | 26 templates, 197 readings, 78 writings, 66 bindings, 45 failures, 10 events and 112 exchanges: what a gateway answers over HTTP of a service's procedures, its routes and its bindings, protobuf's JSON read and written by Bead's mapping, its problems, its streams, and its exchanges over a real socket                                                                                                                                                                                                                                                                                                                          |
| [`transcoding.proto`](spec/transcoding.proto)                   | the messages and the service the entries play a gateway against, `google.api.http` rules among them, which beadc generates every side's code, route table and document of                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| [`transcoding-required.proto`](spec/transcoding-required.proto) | the messages of `edition = "2023"` that `transcoding.proto` imports, since a `proto3` file declares none of them: fields protobuf requires, `LEGACY_REQUIRED`, at every depth, and a closed enum                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [`interop-blueprint.json`](spec/interop-blueprint.json)         | the interop service's API: its one service, its 19 procedures, each with its kind, its bindings, its admission and its failures, in the builder's blueprint's form                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| [`interop-service.json`](spec/interop-service.json)             | what each procedure of the interop service takes, answers, admits and notifies, by its name; what its relay admits and forwards; and the credentials it verifies                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Every implementation reads these files from `spec/` in its tests; none keeps a copy, nor of
`spec/pki/`, the test PKI its TLS tests read, whose keys `spec/check.py` holds to `spec/` and the
tests. Twelve generators write the files, and regenerating must give the same bytes:

```sh
python spec/generators/make_vectors.py
python spec/generators/make_conversations.py
python spec/generators/make_transports.py
python spec/generators/make_clocks.py
python spec/generators/make_durations.py
python spec/generators/make_limits.py
python spec/generators/make_debug_filters.py
python spec/generators/make_metrics.py
python spec/generators/make_codecs.py
python spec/generators/make_identities.py
python spec/generators/make_validations.py
python spec/generators/make_transcoding.py
git diff --exit-code -- spec
```

Each file follows its JSON Schema in [`spec/schemas/`](spec/schemas/), and repeats the version
`spec.md` states as its `specVersion`, or, for `debug-filters.json` and `metrics.json`, the version
`debugging.md` states as its `debuggingVersion`, and, for `transcoding.json`, the one
`transcoding.md` states as its `transcodingVersion`. `spec/check.py` holds each, that the spec's
sections and the groups of vectors name each other, that every unit an entry cites is its
document's, that each ledger gives every unit of its document its status, each reason held by its
rule, and the hash of its text, which moves only where `python spec/check.py --write-units 15.7`
names the unit, and that every exposition reads as the Prometheus text format 0.0.4, that the
interop's blueprint is in its form and `interop-service.json` states its procedures, and that each
count the table above and the matrix's, in [`docs/support.md`](docs/support.md), state is what the
files hold; then it reports which groups and files each side's tests read, and fails on one a side
does not read, but where `AHEAD` holds it ahead for that side, a row of the matrix, and on one
`AHEAD` holds ahead that the side reads. It runs on Python 3.14, with `jsonschema`,
`make_validations.py` with `google-re2` and `make_transcoding.py` with `protobuf`, protobuf's own
Python library, which `spec/requirements.txt` locks with every hash; `make_validations.py` reads
Unicode 17.0.0's files where `spec/generators/ucd.json` pins them, fetched once into the temporary
folder:

```sh
python -m venv .venv    # then activate it: .venv/bin/activate, or .venv\Scripts\Activate.ps1
python -m pip install --require-hashes --only-binary=:all: -r spec/requirements.txt
python spec/check.py
```

The interop's blueprint is written by hand and laid out by `python spec/check.py --write-blueprints`:
members sorted as RFC 8785 sorts them, arrays by identity, integers alone, two spaces and a final
newline.

## Install

Choose a version from [GitHub Releases](https://github.com/francisdesjardins/bead/releases) whose
assets contain the libraries and `SHA256SUMS`. Replace `X.Y.Z` below with that version. Each
project pins its release; a library's dependencies come from their own ecosystem's sources.

### Check the release's archives

With GitHub CLI, download the TypeScript tarball, all eight C# packages and their sums, then check
every sum and GitHub build-provenance attestation before installing. The attestation must name this
repository, its packages workflow and the chosen tag, on a GitHub-hosted runner:

```sh
set -eu
gh release download vX.Y.Z --repo francisdesjardins/bead \
  --pattern '*.tgz' --pattern '*.nupkg' --pattern SHA256SUMS --dir bead-release-X.Y.Z
(
  cd bead-release-X.Y.Z
  sha256sum --check SHA256SUMS
  for archive in *.tgz *.nupkg SHA256SUMS; do
    gh attestation verify "$archive" --repo francisdesjardins/bead \
      --signer-workflow francisdesjardins/bead/.github/workflows/packages.yml \
      --source-ref refs/tags/vX.Y.Z --deny-self-hosted-runners
  done
)
```

`sha256sum` detects a changed archive against the manifest. The attestation binds its bytes to the
workflow and source. Add `--source-digest <commit>` to pin verification to a commit trusted by the
team as well as the tag. In PowerShell, `Get-FileHash <archive> -Algorithm SHA256` gives the sum to
compare with its line in `SHA256SUMS`; the `gh attestation verify` command is the same.

### TypeScript, from a tarball

Node 24.9 or later. Install the checked tarball by path from the application's folder:

```sh
npm install --save-exact ./bead-release-X.Y.Z/francisdesjardins-bead-X.Y.Z.tgz
```

The package is `@francisdesjardins/bead`; import a subpath such as
`@francisdesjardins/bead/service`. It carries JavaScript and TypeScript declarations. Install the
optional peer needed by the chosen features: `@bufbuild/protobuf` for protobuf and transcoding,
`ws` for Node's WebSocket transport, `undici` for its HTTP client, `mqtt` for MQTT 5 and `rhea` for
AMQP 1.0. A TypeScript application also takes `@types/node` and, with `ws`, `@types/ws`; include
`"node"` in its `tsconfig.json`'s `compilerOptions.types`.

### C#, from a folder feed

The packages target .NET 10. Keep all the release's `.nupkg` files together: the libraries refer to
one another at that version. Save this file as `nuget.config` in the application's folder. It takes
every `FrancisDesjardins.Bead.*` package from the checked archives' folder alone, and every other
package from nuget.org:

```xml
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="bead-release" value="bead-release-X.Y.Z" />
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />
  </packageSources>
  <packageSourceMapping>
    <packageSource key="bead-release">
      <package pattern="FrancisDesjardins.Bead.*" />
    </packageSource>
    <packageSource key="nuget.org">
      <package pattern="*" />
    </packageSource>
  </packageSourceMapping>
</configuration>
```

Then add the packages the application calls, and build:

```sh
dotnet add package FrancisDesjardins.Bead.Core --version X.Y.Z
dotnet build
```

The eight package IDs are `FrancisDesjardins.Bead.Core`, `FrancisDesjardins.Bead.Protobuf`,
`FrancisDesjardins.Bead.Transcoding`, `FrancisDesjardins.Bead.Transcoding.Http`,
`FrancisDesjardins.Bead.Transport.Http`, `FrancisDesjardins.Bead.Transport.WebSockets`,
`FrancisDesjardins.Bead.Transport.Mqtt` and `FrancisDesjardins.Bead.Transport.Amqp`. Add the ones
the application calls; NuGet restores the others they need from the same folder. No
`FrancisDesjardins.Bead.*` package is taken from nuget.org: one the folder lacks fails restore with
NU1101, and a version above the folder's with NU1102. A version below it resolves to the folder's
with the warning NU1603, an error under `TreatWarningsAsErrors`. No `dotnet` command writes a source
mapping, which NuGet reads from 6.0 on, so the file is written by hand. A package already in the
machine's global packages folder is taken from there without a lookup. No Bead package is fetched
from a registry.

### Rust, from Git

Cargo finds the named package in the repository's workspace. In the application's `Cargo.toml`:

```toml
[dependencies]
bead = { package = "francisdesjardins-bead", git = "https://github.com/francisdesjardins/bead", tag = "vX.Y.Z" }
```

Choose features such as `websocket`, `http`, `mqtt`, `transcoding` or `gateway` on this dependency
as needed. `francisdesjardins-bead-protobuf` and `francisdesjardins-bead-protobuf-build` use the
same Git URL and tag. Commit `Cargo.lock` to pin the resolved commit. Rust 1.99.1 or later and
edition 2024 are required; no Rust archive is attached to the release.

## TypeScript

In `implementations/typescript`. Node 24.9 or later. Yarn 4 is vendored under `.yarn/releases/`, and
`.yarnrc.yml` points every `yarn` there; where no `yarn` is installed,
`node .yarn/releases/yarn-4.18.1.cjs` stands for it.

```sh
cd implementations/typescript
yarn install --immutable
yarn check        # types, lint and its plugin's cases, format, comment budget, the doc examples, the generated Probe, the public surface
yarn test         # the unit tests, and the interop against the C# server and the Rust one (below)
```

The package is `@francisdesjardins/bead`; its checkout keeps `private: true` and its `exports`
point at the sources. `yarn pack` builds JavaScript and declarations under `dist/` for the tarball. What they
export, each declaration with its members, is pinned to `surface.txt`, and an options parameter is
required exactly when a member of its options is: `yarn check` holds both, through TypeScript 7's
checker, and `yarn surface:write` writes the list anew, its diff the change's to review. Its
[README](implementations/typescript/README.md) describes each layer.

## C#

In `implementations/dotnet`. The .NET 10 SDK `global.json` pins, that one and no later, with the
runtimes it brings, Kestrel's among them: a new one comes by Dependabot's pull request, which CI
judges. Tests run on Microsoft.Testing.Platform. Every warning is an error, the recommended analyzers are on, and every
public member has its doc comment. Each `src` project's public surface, its members included, is
pinned to its `PublicAPI.Shipped.txt`, what the last release shipped, and its
`PublicAPI.Unshipped.txt`, what changed since: the build refuses a public symbol neither lists and
one listed that is gone, by PublicApiAnalyzers, and `tools/release.mjs prepare` moves the second
into the first. Its [README](implementations/dotnet/README.md) describes its layout and its
modules.

```sh
cd implementations/dotnet
dotnet format Bead.slnx --verify-no-changes --exclude ../../builder/test/golden/csharp interop/Bead.Interop/Generated tests/Bead.Protobuf.Tests/Generated
dotnet build Bead.slnx
dotnet test --solution Bead.slnx
```

With `CI=true`, a restore that would change a `packages.lock.json` fails. The core's test project
generates `Probe` from `spec/codecs.proto` at each build, with Grpc.Tools, beside Google.Protobuf;
nothing it generates is committed.

## Rust

In `implementations/rust`. Rust 1.99.1 and edition 2024, as `rust-toolchain.toml` pins them, which
rustup installs with clippy, rustfmt, llvm-tools and the browser's target, `wasm32-unknown-unknown`;
on Windows, the MSVC build tools: the core pure Rust, its socket transports', its MQTT 5
binding's and its gateway's TLS, aws-lc-rs, built by the platform's C compiler
([0049](docs/decisions/0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md)).
Clippy's `pedantic`, `nursery` and `cargo` groups and chosen restriction lints are denied,
`unsafe_code` forbidden, and every warning of rustc, clippy and rustdoc an error by its
`.cargo/config.toml`
([0044](docs/decisions/0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)).
`bead-house`'s tests, among `cargo test`'s, hold what no lint holds: the parameter rule, each
options struct's shape, each library crate's public items, their members included, to its list
under `crates/bead-house/surfaces/`, which `BEAD_HOUSE_WRITE=1` writes anew, no tuple on them, and
no text a misread of UTF-8 as Windows-1252 left in any source.
Its [README](implementations/rust/README.md) describes its crates and its modules.

```sh
cd implementations/rust
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --all-features --locked
cargo clippy --workspace --all-targets --locked
cargo clippy -p francisdesjardins-bead --lib --locked
cargo clippy -p francisdesjardins-bead --lib --features websocket --locked
cargo clippy -p francisdesjardins-bead --lib --features http --locked
cargo clippy -p francisdesjardins-bead --lib --features mqtt --locked
cargo clippy -p francisdesjardins-bead --lib --features transcoding --locked
cargo clippy -p francisdesjardins-bead --lib --features gateway --locked
cargo clippy -p francisdesjardins-bead-protobuf --lib --features transcoding --locked
cargo clippy -p francisdesjardins-bead --lib --features testing,transcoding --locked --target wasm32-unknown-unknown
cargo test --workspace --all-features --locked
cargo doc --workspace --no-deps --all-features --locked
cargo build --workspace --locked
cargo deny --locked check
cargo deny --manifest-path fuzz/Cargo.toml --locked check
cargo deny --manifest-path tools/protobuf-conformance/Cargo.toml --locked check
cargo deny --manifest-path tools/protovalidate-differential/Cargo.toml --locked check
cargo deny --manifest-path ../../examples/hello/rust/Cargo.toml --locked check
```

The packages are `francisdesjardins-bead*`, their libraries `bead*`, `publish = false`. Bead takes
the application's tokio runtime, which enables its time driver, `enable_all` or `enable_time`, and
its IO driver for a socket's transport, and starts none of its own; an operation goes as it is made,
and dropping its future cancels nothing. The core spawns and reads time through one module and its
clock alone, clippy's `disallowed-methods` and `disallowed-types` holding every other path, and the
last clippy run checks that it compiles for the browser's target, which is checked, never run. Its
`proto` codec, `bead-protobuf`, is built on Buffa 0.9.2, whose generated code its tests include
under one `#[expect]` of the workspace's lints.

## The builder

In `builder/`, `beadc`: it compiles a `.proto` with buf, resolves it into a blueprint, refuses a
`.proto` or a blueprint by rule name, writes a blueprint in its form, holds a project to its last
release, `beadc breaking`, and generates a typed server and client, in TypeScript, in C# and in
Rust: each side's interop is its output
([0022](docs/decisions/0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)).
Node 24.9 or later, and a toolchain of its own, as the TypeScript side's: Yarn 4 vendored under
`.yarn/releases/`, buf from its lockfile, and protoc, which writes the C# messages, by its pin,
`protoc.json`, whose archive `tools/fetch-protoc.mjs` fetches and checks by its sha256.
protoc-gen-buffa writes the Rust messages by its pin, `protoc-gen-buffa.json`, whose binary
`tools/fetch-protoc-gen-buffa.mjs` fetches and checks by its sha256. Node runs `src/cli.ts` as
written.

```sh
cd builder
yarn install --immutable
export BEADC_PROTOC="$(node tools/fetch-protoc.mjs)"   # protoc, by its pin
export BEADC_PROTOC_GEN_BUFFA="$(node tools/fetch-protoc-gen-buffa.mjs)"   # protoc-gen-buffa, by its pin
yarn check        # types, the goldens' types, lint, format, buf's lint and format, the options' generated code
yarn test         # beadc's tests, the interop's .proto and its blueprint, and the three targets' goldens among them
node src/cli.ts check ../spec/interop-blueprint.json
node src/cli.ts blueprint --check ../spec/interop-blueprint.json
```

The last two hold the interop's blueprint to beadc's rules and to its form, as CI does. The root's
[`beadc.yaml`](beadc.yaml) names what beadc generates from that blueprint, each side's interop: from
the root, `generate` writes all three, and `generate --check`, CI's step, holds them there; the
interop's blueprint binds no message, so none needs protoc or protoc-gen-buffa:

```sh
node builder/src/cli.ts generate --check
```

Its [README](builder/README.md) gives the commands, the rules and their reasons, the TypeScript, C#
and Rust targets, the image and its wrappers, and what each option of `bead/options.proto` means.

## An example

[`examples/hello`](examples/hello/README.md) is a project written as a consumer writes one: a
`.proto` of `proto` messages, a procedure that notifies at a window of 1, its request held to a
rule, a command, a catalogue and a hook, generated by beadc into a TypeScript half, a C# half and
a Rust half, each server answering its routes over HTTP and JSON by a gateway beside it
([0022](docs/decisions/0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md),
[0051](docs/decisions/0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md),
[0052](docs/decisions/0052-the-rust-sides-gateway-is-a-feature-of-its-core-its-json-mapping-a-feature-of-its-proto-codec-and-a-head-never-holds-a-stream.md)).
Each half reaches its runtime from its source, the TypeScript half by a Yarn `portal:`, the C#
half by a `ProjectReference` and the Rust half by a path, takes the house's rules by reference
where its platform can, a copy held to them where it cannot, and builds twice: its messages
generated by beadc, and by its platform's own generator, protoc-gen-es under `buf generate`,
Grpc.Tools and Buffa through `bead_protobuf_build` in a build script.
[`pairs.mjs`](examples/hello/pairs.mjs) plays each client against each server, both modes of each
half, thirty-six pairs, then asks that server's gateway, and holds what each client writes and the
gateway answers to [`transcript.txt`](examples/hello/transcript.txt), byte for byte. Its README says
how to generate, build and run it, and what a project outside this repository writes instead.

## The page

[`site/`](site) holds the page beadproto.dev serves, and the demo at its `/playground/`: Bead
presented to a reader, in English and in French, in one document that shows the language the page
chooses, `?lng=`, then the choice it stored, then the browser's; its way back leads to the author's
site, francisdesjardins.ca. Its content is `src/content.en.html` and `src/content.fr.html`, its byte
examples and tables `src/data.mjs`, its snippets `src/snippets/`; the versions, the conformance
files' counts and the excerpts of the sources it shows are read from the repository as it builds.
Its contents are drawn from each section's `data-toc`, in two parts: the questions a team asks,
then the protocol in detail, each opened by a section's `data-part`. Each diagram is a Mermaid
source per language under `diagrams/`, rendered at build time into an SVG
that follows both themes: drawn with sentinel colours, each replaced by a token of the page. Every
SVG records the sha256 of its source.

Bead's mark is `src/favicon.svg`, Baily's beads at the Moon's edge; `icons.mjs` rasterizes it, in the same
Chromium, into the page's `src/favicon.ico` and `src/apple-touch-icon.png` and the DevTools
extension's icons, and records the sha256 of the mark and of each in `src/icons.json`. The page's
three faces, Geist, Geist Mono and Newsreader, are in `src/fonts/`, with their licence, the SIL Open
Font License.

The page, the demo and the not-found page stand on one skin, Bead's `tokens.skin.css`, over two
base sheets, the scale and the neutrals, and Bead's overrides of them, and share one top bar,
`chrome.css`, all five in `implementations/typescript/skin/`. The bar holds Bead's name and its
navigation alone: the mark and the name, a link to the other surface, the language where there are
two, the theme. It keeps 56 px at every width, on one line. The demo's own state, its transport,
its connection, who it calls as and the wire, is a strip under it. The demo links the sheets; the
build inlines them into the page, under `src/styles.css`, and into the not-found page, under the
styles of `src/404.html`.

The DevTools extension's privacy policy is a second page of both languages, at `/privacy/`: its
content is `src/privacy.en.html` and `src/privacy.fr.html`, in the page's shell, its bar and its
scripts, and the page's footer links it. Its build refuses a key of the extension's manifest, or an
address its content scripts match, that the policy does not state.

`build.mjs` and `check.mjs` need Node alone; `render.mjs`, `icons.mjs` and `layout.mjs` need the
Yarn project's Playwright and a Chromium, its own or one it is given, `render.mjs` Mermaid too and
the page's faces, so that labels are measured in the face the page draws them with. `layout.mjs`
holds the page, the privacy policy and the not-found page to their layout: the bar 56 px tall and on
one line from 320 to 1440 px, in both languages and both themes, no page wider than a phone, every
control a finger reaches 44 px on a coarse pointer, every block of code at 13 px, no name of code in
a table split inside its word on a phone, the keyboard's focus shown, the menu closed by Escape with
the focus given back, the contents in their two parts with every link landing on a section in the
page's order, and the theme set before the first paint:

```sh
cd site
node build.mjs     # writes dist/index.html, dist/privacy/index.html and dist/404.html, committed
node check.mjs     # each SVG its source's render, each icon the mark's, and the pages the build's
yarn install --immutable
node render.mjs --chromium <chrome> --fonts src/fonts
node icons.mjs --chromium <chrome>
node layout.mjs --chromium <chrome>
```

`render.mjs` renders the diagrams whose SVG is stale, `--all` every one, and fails on a colour left
that is no token. CI's `commits` job runs `check.mjs`, and the tests of `deploy.mjs`; its `site`
job runs `layout.mjs`, then `check.mjs` and the tests of `deploy.mjs` on Node 24.9, the floor
`engines.node` declares.

`tools/check-a11y.mjs` holds the page, the privacy policy, the not-found page and the demo's scenes
to WCAG 2.2 AA, at
1280 and 390 px: axe's rules of the `wcag2a`, `wcag2aa`, `wcag21aa` and `wcag22aa` tags and the
colour of statuses in both themes, with each disclosure and menu open; in the first theme, the
checks axe cannot make, the reflow at 320 px, the text spacing, the keyboard's order and its focus
shown and never under a sticky bar, 44 px targets on a coarse pointer, the states of tabs, radios
and toggles, and motion under reduced motion. Axe and Playwright are the TypeScript side's. It serves a
folder as the host does, or reads any address, so beadproto.dev after a deploy and
francisdesjardins.ca are held the same way:

```sh
node site/deploy.mjs --assemble
node tools/check-a11y.mjs --serve site/out / "/?lng=fr" /privacy/ /nowhere /playground/ /playground/#calls
node tools/check-a11y.mjs https://beadproto.dev/ "https://beadproto.dev/?lng=fr" https://beadproto.dev/playground/
node tools/check-a11y.mjs https://francisdesjardins.ca/ --scheme dark --width 390
```

It prints each violation by its rule, its element and the pages it is on, and exits 1 on any. An
exception is a line of `tools/a11y-exceptions.json`, its rule, its selector and its reason. The
demo's page tests and the DevTools panel's call it for what a test brings about: the served
transports, a call opened in each of its tabs. CI's `typescript` job runs it over `site/out`.

beadproto.dev is a Cloudflare Worker that serves files alone, `beadproto`, which `wrangler.jsonc`
configures: no script, no workers.dev address, no preview address, and a path nothing answers a 404. `deploy.mjs` assembles `out/` from the files it lists, and nothing else: the page at `/`, the
demo's static build at `/playground/`, built there from its sources, Bead's mark and the page's
faces, the 404 page, and, written as it assembles, `_redirects`, which sends `/bead` and each path
under it to the same path at the root in one 301, `_headers`, the security headers and a Content-Security-Policy
that names the page's inline scripts by their hashes, `robots.txt` and `sitemap.xml`. Then it
uploads `out/` by the Wrangler `package.json` pins:

```sh
cd site
yarn install --immutable
yarn wrangler login       # once, the operator's own login, kept in the operator's profile
node deploy.mjs           # a commit on origin, nothing changed: out/, then wrangler deploy
node deploy.mjs --assemble    # out/ alone, from the tree as it is: a trial, never uploaded
```

No token and no account is in the repository: the login is the operator's `wrangler login`, and a
`CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_ACCOUNT_ID` in the environment is refused unless `--token` says
it is meant. `deploy.mjs` refuses a tree with changes and a commit no branch of origin holds, says
which commit it ships, and lists what it wrote.

The table of the three implementations is drawn from `src/data.mjs` and held to the support matrix:
each part lists the rows of `docs/support.md`'s Features and Transports it stands for, the rest
listed as not on the page, and each cell declares the stages it says are ahead. A side's cell of the
matrix says a part ahead by the token `` ahead: `<stage>` ``, the title of a row of its differences
of kind open; the build fails on a row in no list or in two, on "ahead" said in a cell's own words,
and on a cell of the page that says otherwise than its rows. The table of the transports is drawn
from it the same way and held to the matrix's Transports: each of its rows in one transport or
listed as not on the page, and each transport's sides those whose cells carry every row it stands
for, a cell ahead whole or "not available" or "not tested" carrying none.

## Interop, every way

Each side starts the others' interop servers and calls them with its own client, over WebSocket,
over HTTP and, against a broker of the run's own, over MQTT 5; and the TypeScript and C# sides each
other's over AMQP 1.0 too
([0049](docs/decisions/0049-the-rust-sides-sockets-are-features-of-its-core-and-a-target-is-read-as-a-pages-browser-writes-it.md),
[0050](docs/decisions/0050-the-rust-sides-broker-bindings-are-features-of-its-core-and-mqtt-5-a-client-of-its-own-over-its-sockets.md)):

- the C# client against the TypeScript server: `Bead.Interop.Tests`, run by `dotnet test`, starts
  it with Node from `implementations/typescript`, which must be installed;
- the TypeScript client against the C# server: `yarn test:interop` builds and starts
  `Bead.Interop.Server` with `dotnet run`;
- the TypeScript and C# clients against the Rust server: the same runs start the binary
  `BEAD_INTEROP_RUST_SERVER` names, `bead-interop-server` as `cargo build -p
  francisdesjardins-bead-interop-server --locked` builds it, `yarn test:interop --grep "the Rust
  server"` and `Bead.Interop.Tests` filtered to the trait `server=Rust`; where it names none, both
  skip, saying so;
- the Rust client against each side's server, its own among them: the trials of
  `bead-interop-server`, `cargo test -p francisdesjardins-bead-interop-server --test interop`,
  under `BEAD_INTEROP_REQUIRED=1`, start the TypeScript server with Node, the C# one with
  `dotnet run` and the Rust one from `BEAD_INTEROP_RUST_SERVER`, else the binary the package builds; without
  it, they are ignored, saying so. A trial is a case, a transport and a server, named by the
  TypeScript side's sentence in snake case.

In the same runs, each side's generated HTTP client calls the gateway each other side's interop
server serves beside it, of `spec/transcoding.proto`'s service: protobuf's JSON and every native
encoding, its problems and the authorization it presents, a stream's result, notifications and
ending failure, and the gateway's own refusals of a route, a size and a busy stream; and the served
OpenAPI documents are compared byte for byte (`interop.test.ts`'s gateway tests under `the C#
server of the interop service` and the Rust server's; `HttpInteropTests.cs`, under `server=Rust`
too; the Rust client's gateway trials of `bead-interop-server`)
([0052](docs/decisions/0052-the-rust-sides-gateway-is-a-feature-of-its-core-its-json-mapping-a-feature-of-its-proto-codec-and-a-head-never-holds-a-stream.md)).

Where the other runtime is missing, or no Rust server is named, each skips its interop, saying so.
`BEAD_INTEROP_REQUIRED=1` turns that skip into a failure, as the CI sets it: there, a skip could
only be a path to the other side gone wrong. A run with no Rust server leaves its cases out by a filter,
as the first two commands do.

```sh
cd implementations/typescript && BEAD_INTEROP_REQUIRED=1 yarn test:interop --grep-invert "the Rust server"
cd implementations/dotnet && BEAD_INTEROP_REQUIRED=1 dotnet test --project tests/Bead.Interop.Tests --filter-not-trait "server=Rust"
cd implementations/rust && cargo build -p francisdesjardins-bead-interop-server --locked
cd implementations/rust && BEAD_INTEROP_REQUIRED=1 cargo test -p francisdesjardins-bead-interop-server --test interop --locked
export BEAD_INTEROP_RUST_SERVER="$PWD/implementations/rust/target/debug/bead-interop-server"
cd implementations/typescript && BEAD_INTEROP_REQUIRED=1 yarn test:interop --grep "the Rust server"
cd implementations/dotnet && BEAD_INTEROP_REQUIRED=1 dotnet test --project tests/Bead.Interop.Tests --filter-trait "server=Rust"
```

CI's `rust` job builds the server and the trials' test binary once and hands them on; its
`interop-rust` job runs both in the Playwright image the `dotnet` job runs in, with no Rust
toolchain, the trials reading the repository from `BEAD_INTEROP_ROOT`.

Over a broker, the broker is one of the run's own: `tools/mqtt-broker.mjs` starts a Mosquitto 2.1.2
and `tools/amqp-broker.mjs` a RabbitMQ 4.4.0, each by its digest under Docker, a password drawn for
the run, and `run` stops it whatever the command's end. The TypeScript client calls the C# server
over each by `yarn test:mqtt` and `yarn test:amqp`, among the cases over that binding and its
adapter's tests; the C# client calls the TypeScript server by `Bead.Interop.Tests`, filtered to its
transport's trait. Over MQTT 5, the Rust side plays its cases, `--test transports`, and its
adapter's twins, the fixture's among them, `--lib mqtt::`, under the features `testing` and `mqtt`;
its interop server serves over MQTT 5 too where `BEAD_MQTT_URL` names a broker, which the TypeScript
and C# clients call, `yarn test:interop --grep "the Rust server.*over MQTT 5"` and
`Bead.Interop.Tests` filtered to `server=Rust` and `transport=MQTT`; and its client's trials over
MQTT 5, `-- ::mqtt::` under `BEAD_INTEROP_REQUIRED=1`, call each side's server through the broker.
Where `BEAD_MQTT_URL` or `BEAD_AMQP_URL` names no broker, each skips, saying so; `BEAD_MQTT_REQUIRED=1`
and `BEAD_AMQP_REQUIRED=1` turn that skip into a failure, as CI's jobs `mqtt` and `amqp` set them.

```sh
cd implementations/typescript && node ../../tools/mqtt-broker.mjs run -- yarn test:mqtt
cd implementations/typescript && node ../../tools/amqp-broker.mjs run -- yarn test:amqp
cd implementations/dotnet && node ../../tools/mqtt-broker.mjs run -- dotnet test --project tests/Bead.Interop.Tests --filter-trait "transport=MQTT"
cd implementations/dotnet && node ../../tools/amqp-broker.mjs run -- dotnet test --project tests/Bead.Interop.Tests --filter-trait "transport=AMQP"
cd implementations/rust && node ../../tools/mqtt-broker.mjs run -- cargo test -p francisdesjardins-bead --features testing,mqtt --locked --test transports
cd implementations/rust && node ../../tools/mqtt-broker.mjs run -- cargo test -p francisdesjardins-bead --features testing,mqtt --locked --lib mqtt::
cd implementations/rust && BEAD_INTEROP_REQUIRED=1 node ../../tools/mqtt-broker.mjs run -- cargo test -p francisdesjardins-bead-interop-server --locked --test interop -- ::mqtt::
cd implementations/typescript && BEAD_INTEROP_REQUIRED=1 node ../../tools/mqtt-broker.mjs run -- yarn test:interop --grep "the Rust server.*over MQTT 5"
cd implementations/dotnet && BEAD_INTEROP_REQUIRED=1 node ../../tools/mqtt-broker.mjs run -- dotnet test --project tests/Bead.Interop.Tests --filter-query "/[(server=Rust)&(transport=MQTT)]"
```

The last two start the Rust server from `BEAD_INTEROP_RUST_SERVER`, as above.

A page of another origin calls each HTTP server in Chromium: `yarn test:browser`, in a Playwright
config of its own, serves a page on `localhost` whose bundled HTTP client calls each side's interop
server on `127.0.0.1`, which names the page's origin as `BEAD_INTEROP_ORIGINS` lists it. One of its
cases starts each server at a pathname that needs encoding, which an interop server reads from
`BEAD_INTEROP_PATHNAME`, `/bead` when unset. Its C# half starts `Bead.Interop.Server` with
`dotnet run`, its Rust half the binary `BEAD_INTEROP_RUST_SERVER` names, and each skips or fails
as the interop does. Over
MQTT 5, a page's client links to the broker's WebSocket, `BEAD_MQTT_WS_URL`, and calls each side's
interop server through its name, as CI's job `mqtt` runs it (`yarn test:browser --grep "MQTT 5"`);
where no broker is given, it skips, saying so.

```sh
cd implementations/typescript
yarn playwright install chromium
BEAD_INTEROP_REQUIRED=1 yarn test:browser
```

That run needs `BEAD_INTEROP_RUST_SERVER` too, as above; `--grep-invert "the Rust server"` leaves the
Rust half out.

## The demo

A page of scenes, one a tab, in francisdesjardins.ca's palette and type. Try it: a card per kind
of call — a read, a write, a subscription, a transfer either way, a cancel, a failure, a command —
each showing its result beside its buttons, over WebSocket, HTTP or a Web Worker, and, where it runs
beside a broker, over MQTT 5 with `?transport=mqtt`; the wire, folded until it is opened, a drawer
on a desktop and a sheet on a phone, logs the calls and envelopes as the client sees them. Beside
it: a sign-up form, a service beadc generates from the demo's `.proto`, whose refusals by its
payload rules show each violation under its field; the server, and what the client's and the
server's metrics registries count; and Packages, a blueprint cut into the outputs of `beadc.yaml`
by the builder's own selection and reading of it, run in the page, the YAML to copy. Its top bar is
the page's; under it, its own strip holds the transport, the connection, who it calls as and the
wire.

```sh
cd implementations/typescript
yarn demo                    # page and servers on http://localhost:8080 (DEMO_PORT moves it)
yarn playground:build:file   # the static build, into demo/dist/playground/
yarn test:demo               # its tests, once the static build is built
node ../../tools/mqtt-broker.mjs run -- yarn demo   # beside a broker, over MQTT 5 at ?transport=mqtt
```

The static build runs its server in a Web Worker of the page, every path relative, so any static
host serves it as files. `yarn test:demo`'s leg over MQTT 5 skips, saying so, where no broker is
given.

## The DevTools extension

A Bead panel in Chrome's DevTools: the calls, envelopes and metrics of each client a page builds,
which announces itself to the extension unless its options say `devtools: false`, a server in a Web
Worker of the page included, whose messages the Network panel does not show; and, in its Broker
view, each broker participant a page builds, its parcels, its link's transitions and its reports,
which announces itself alike unless its own options say `devtools: false`. The package's own filter
covers every view, and each view counts what it hides
([0015](docs/decisions/0015-a-pages-client-announces-itself-to-a-devtools-hook.md)).

```sh
cd implementations/typescript
yarn devtools:build   # unpacked, into devtools/dist/: chrome://extensions, then Load unpacked
yarn devtools:package # the zip the Chrome Web Store takes, into devtools/release/, and its SHA-256
yarn test:devtools    # its tests, once it and the demo's static build are built
```

`yarn devtools:package` builds the extension, then zips `devtools/dist/` from its own list of files:
a file the build leaves that the list does not know is a refusal. The zip is the same bytes for the
same commit, its entries sorted and stored at one fixed time, and it refuses a tree with changes
(`--trial` packages the tree as it is, a zip never to upload). The extension's privacy policy is the
page's [`/privacy/`](https://beadproto.dev/privacy/), in English and in French.

Where a broker is given, `BEAD_MQTT_URL` and `BEAD_MQTT_WS_URL`, its tests also follow the demo's
client over MQTT 5 to the panel, as CI's job `mqtt` runs them (`yarn test:devtools --grep "over
MQTT 5"`); where none is, that test skips, saying so.

## Coverage

Each side's tests run under coverage in CI, and what they run is held to the side's floor in
[`tools/coverage-floors.json`](tools/coverage-floors.json), each measure it names: lines and
branches, or lines and regions on the Rust side, whose stable compiler counts no branch. Each side
writes its own report — c8 an istanbul `coverage-final.json`, `dotnet test --coverage` one cobertura
XML per test project, `cargo llvm-cov` one LLVM JSON export — and `tools/coverage-report.mjs`
reads each, merges what the first two say of the same file, and prints each file's lines and
branches or regions run, then the lines no report ran; with `--floor`, it fails under the side's
floor, when it measured nothing, or on a measure the floor names and no report measured, and with
`--summary`, it writes the report into the run's summary. A floor sits half a point under what was measured, and
rises with `--raise`, never down but by a decision
([0006](docs/decisions/0006-a-rule-has-its-gate.md)). A run that fails keeps its reports 14 days,
among its artifacts: `coverage-typescript`, c8's HTML to browse and its lcov, `coverage-csharp`,
the cobertura files, and `coverage-rust`, the LLVM export; a green run's figures are its summary's.
CI runs the TypeScript side's tests in shards, each under c8, and c8 reports the raw coverage of
every shard as one run's, so the floor counts the lines and branches one run counts. Locally, the
same commands as CI's, the TypeScript side's tests in one run:

```sh
cd implementations/typescript
yarn test:coverage --grep-invert "the (C#|Rust) server of the interop service"
node ../../tools/coverage-report.mjs coverage/coverage-final.json --under implementations/typescript/src --floor typescript
```

```sh
cd implementations/dotnet
rm -rf TestResults/coverage  # every report in the folder is merged: a stale one counts too
dotnet test --solution Bead.slnx --coverage --coverage-output-format cobertura --results-directory TestResults/coverage
node ../../tools/coverage-report.mjs TestResults/coverage/*.cobertura.xml --under implementations/dotnet/src --floor csharp
```

```sh
cd implementations/rust
cargo llvm-cov --workspace --all-features --locked --json --summary-only --ignore-filename-regex '([/\\]tests\.rs|[/\\]tests[/\\].*|[/\\]testing\.rs|[/\\]testing[/\\].*|[/\\]generated[/\\].*|[/\\]crates[/\\]bead-goldens[/\\].*)$' --output-path coverage/rust.json
node ../../tools/coverage-report.mjs coverage/rust.json --under implementations/rust/crates/bead/src --under implementations/rust/crates/bead-protobuf/src --floor rust
```

## Measurement

The TypeScript and C# sides measure the same seven layers on the loopback, and the Rust side its
in-memory calls and exchanges, its loopback layers ahead (below). A comparison runs alone on its
machine, with Node, the TypeScript dependencies and .NET installed. The TypeScript and C# benches
each start the other side's interop server as the interop tests do: `interop/serve.ts` for
TypeScript, and `dotnet run -c Release --no-build --project interop/Bead.Interop.Server` for C#,
after one build. The server reports its WebSocket, HTTP and gateway ports and serves until its
standard input closes. A launch failure fails the bench; every reported measure has every requested
run.

For a release, `tools/bench-release.mjs` runs at least five fresh processes (five by default).
Each process runs one warm-up pass followed by two recorded runs (`--runs 2` by default). The
orchestrator asks the bench for one extra run and drops the first from the statistics, on every
side and on a previous tag's checkout alike. It runs TypeScript under `node --expose-gc`, C# from
its built binary and Rust by `cargo run` over its release build, by its lock, with the build outside
the measurement processes. The TypeScript bench's C# interop server is built once, then launched
with `--no-build`.

CI's [`bench.yml`](.github/workflows/bench.yml) measures each side on every push to a release or
hotfix branch that changes what a bench measures, and by hand: a runner of its own a side checks out
the newest `v*` tag by semver beside the candidate, measures both trees in turn by `--tree`, at the
defaults above, and compares them at 25%. By hand it also takes a `baseline` other than that tag (a
tag, a branch or a commit's full sha, to measure a branch against `develop`'s head), the `sides` to
measure, and a `filter`, one measure's ID or name, passed to `--filter`. For one side, from the
candidate's root:

```sh
git worktree add --detach ../bench-baseline v0.9.0
# Install the TypeScript dependencies in each tree's implementations/typescript.
node tools/bench-release.mjs typescript --tree ../bench-baseline --baseline-output baseline.json --output candidate.json
node tools/bench-compare.mjs baseline.json candidate.json --threshold 25%
```

`--processes` requires an integer of at least 5; `--runs` and `--seconds` require positive integers.
`--seconds` defaults to 3 and bounds each timed phase of each run. Each codec also warms for 5,000
round trips, each call payload for 500 calls, and each large echo for one call. A full bench costs
about 75 minutes per side at N=5 on the TypeScript and C# sides, and about ten on the Rust side,
depending on the machine; a full baseline/candidate interleave costs twice that. On one machine,
the sides run one after the other; CI gives each its own runner. `--transcoding` runs only the four transcoding measures and starts no interop server;
the Rust bench refuses it. `--filter <id-or-name>` on the orchestrator and on each bench selects an
exact measurement ID or name. Shared phases, such as the three percentiles of one latency run, run
once and report only the selected rows. An unmatched filter fails the run.

Each bench also runs alone, writing `bead-bench/1`; its `--runs` defaults to 3 and includes no
discarded pass. With `--json`, JSON alone goes to stdout. Without it, the TypeScript and C#
benches print their environment, method, and each measure's median, minimum and maximum, and the
Rust bench each measure's ID, unit and median. The orchestrator writes
`bead-bench/2` to stdout, or to `--output <file>`. Progress and every process's value go to stderr.

| Layer         | Measure                                                    | Unit and scope                                                                                                                                         |
| ------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Envelope      | `codec.roundTrip`                                          | ns per request written and read back, at 0 B, 1 KiB and 64 KiB                                                                                         |
| Payload       | `json.roundTrip`                                           | ns per JSON string encoded and decoded, at the same sizes                                                                                              |
| Transcoding   | `transcoding.read.bead`, `transcoding.read.stock`          | ns per body of `spec/transcoding.json`'s message of every kind of field read to its message's bytes, by Bead's mapping and by the stock library's JSON |
| Transcoding   | `transcoding.write.bead`, `transcoding.write.stock`        | ns per message's bytes written to its body, by Bead's mapping and by the stock library's JSON                                                          |
| Calls         | `call.p50`, `call.p95`, `call.p99`                         | us per sequential JSON echo, at the same sizes, over HTTP, WebSocket and in memory                                                                     |
| Calls         | `call.throughput`                                          | calls/s in batches of 32, over each transport and payload size                                                                                         |
| Calls         | `call.memory`                                              | B/call over 2,000 sequential calls; the runtime's method below defines these bytes                                                                     |
| Exchanges     | `exchange.p50`, `exchange.p95`, `exchange.p99`             | us per exchange in memory: a client and its connection drawn, one JSON echo, closed                                                                    |
| Exchanges     | `exchange.throughput`, `exchange.memory`                   | exchanges/s in batches of 32, and B/exchange over 2,000 sequential exchanges                                                                           |
| Notifications | `notification.p50`, `notification.p95`, `notification.p99` | us from the server's notify to its client's handler                                                                                                    |
| Notifications | `notification.throughput`                                  | notifications/s received, including the final drain                                                                                                    |
| Large echo    | `transfer.echo`, `transfer.throughput`                     | ms per 20 MiB echo and MiB/s, counting both directions                                                                                                 |

Every call measure runs with client and server in the same process (`local`) and with the other
language's interop server in a child process (`interop`), on each transport; in memory, locally
alone, where each exchange draws a connection as a gateway draws one per HTTP exchange, against
calls on one connection kept. The report's `side` names its client: `typescript` calls C# in
`interop`, and `csharp` calls TypeScript. Codecs, notifications and large echoes run locally. The
notification producer targets a 1 ms cadence, uses a credit window of 32 and gives every value its
own place, with no replacement key. At each wake-up it sends every value whose deadline passes,
catching up after a late timer; at most 32 values await their handlers. It sleeps until the next
deadline when caught up. Each value's monotonic timestamp is taken immediately before its own
notify; latency includes serialization, scheduling, transport and decoding. Every due notification
reaches the handler within the timed phase plus a 30 s drain allowance. Throughput records the
achieved rate, including drain time.

A WebSocket carries the 20 MiB echo as protocol transfer chunks. HTTP carries each payload in one
whole envelope, with a 32 MiB envelope and payload limit on both endpoints; HTTP supports no
protocol transfer chunks. The large-echo rows compare the cost of moving the same application
payload through each transport's supported framing.

The TypeScript and C# sides count bytes allocated on their managed heap around 2,000 calls,
process-wide, including transient objects and unrelated background work. C# uses
`GC.GetTotalAllocatedBytes(true)`. Node uses `v8.GCProfiler`, with `used_heap_size` readings just
inside its start/stop interval:
`allocated = usedEnd - usedStart + sum(beforeGC.heapStatistics.usedHeapSize - afterGC.heapStatistics.usedHeapSize)`.
The sum counts bytes reclaimed by every collection, so transient allocations count too. The
profiler's camelCase fields and the heap reading's snake_case field carry those names on Node
24.9. `--expose-gc` is optional: it allows a full GC before profiling, reducing garbage carried
into the interval. The calculation requires no explicit GC. A negative or non-finite allocation
value fails the run. Both counters include client and server in `local`, and only the client
process in `interop`. Neither counts the remote server or native allocations; V8 also excludes
external buffers such as `ArrayBuffer` backing stores. The reports state each counter and scope.

The Rust side's bench, `bead-bench`, in `implementations/rust/benches/`, measures the envelope's
codec, `codec.roundTrip`, as the other sides' do, and the interop service's echo of a JSON string
over its in-memory transport, locally alone: calls, `call.p50`, `call.p95`, `call.p99` and
`call.throughput`, on one connection kept, and exchanges, `exchange.p50` to `exchange.throughput`,
each a client and its connection drawn, called once and closed, at 0 B, 1 KiB and 64 KiB, each
measure after 500 calls of warm-up, its throughput in batches of 32. It measures no memory, and no
notification, large echo or interop; and protobuf's JSON, `transcoding.read.bead`,
`transcoding.read.stock`, `transcoding.write.bead` and `transcoding.write.stock`, Bead's mapping
beside Buffa's own JSON. Its layers on the loopback, as the other sides measure theirs, are ahead.
`node tools/bench-release.mjs rust` builds it once in release and runs it in fresh processes as it
runs the others; its report names `rust` for its side and `rustc` for its runtime, and
`tools/bench-compare.mjs` compares two of them. A release keeps its report, as it keeps the others'
(below). Alone, from `implementations/rust`:

```sh
cargo run --release --locked --manifest-path benches/Cargo.toml -- --runs 3 --seconds 3 --json
```

`-- --scale` measures instead a message's cost through a router alone and through a `Server`, each
holding 1, 1,000 and 10,000 connections, and fails unless its cost at 10,000 stays within four times
its cost at one.

Each bench's `bead-bench/1` report carries:

- `side`: `typescript`, `csharp` or `rust`;
- `environment`: CPU model and logical count, OS platform/release/architecture, Node and V8
  versions and .NET version information, or rustc's on the Rust side, and the measured Git commit;
- `method`: runs, seconds per phase, concurrency, notification interval/window, memory call count,
  the memory method/scope/limitations, and the large-echo and interop scopes;
- `measures`: rows with `id`, `name`, `scenario`, `transport`, `sizeBytes`, `unit`, `direction`, raw
  `samples` in run order, and their `median`, `min` and `max`. An even run count averages the two
  central samples. The ID is `<scenario>.<transport>.<sizeBytes>.<name>`; codecs use transport
  `none`. Latency, codec time and memory use direction `lower`; throughputs use `higher`.

The orchestrator's `bead-bench/2` keeps the same identities and environment. Its `method` adds
`processes` and `warmup`, with `runs` counting recorded runs per process. Each measure has
`processes`, an array of recorded run arrays in process order, `warmups`, the discarded runs per
process, and `medians`, the median of each process. Its `median`, `min` and `max` summarize these
process medians. Runs within a process are not independent samples. Processes that differ in
side, environment, commit, runtime versions, method, IDs or units are refused; any process failure
fails the collection without publishing a report.

The comparison reads both schemas, treating `/1` as one process. It checks units, directions,
raw samples and statistics. Every baseline measure must be in the candidate; a measure the
candidate adds is listed `new`, with no verdict. Different memory counters are identified.
Without a threshold, cross-side and single-process comparisons print and exit 0. With a
threshold, fewer than five processes on either side refuses a verdict (exit 2): re-bench the
previous tag under this method. Invalid reports, missing or incompatible baseline measures and
selectors matching nothing also exit 2.

```sh
node tools/bench-compare.mjs baseline.json candidate.json --threshold 25%
node tools/bench-compare.mjs baseline.json candidate.json --threshold 25% --threshold call.p99=15% --threshold local.http.1024.call.p99=10%
```

The effect is the Hodges–Lehmann relative change: the median of every candidate/baseline
process-median ratio, minus one, in percent. Positive means a larger value; a zero baseline gives
an unbounded increase unless both values are zero. A regression is an increase for `lower`, a
decrease for `higher`. An exact ID's threshold takes precedence over a name's, then the default;
repeat `--threshold` for distinct selectors. Equality passes.

A measure is `regression` only when its effect is strictly past the threshold and its exact
one-sided Mann–Whitney p is at most .05, over process medians in the regression's direction. It is
`inconclusive` when only the effect is past the threshold, and `ok` otherwise. Every labeling of
the pooled observations is enumerated by its rank sum, counting ties exactly. At five processes
per side without ties, U must reach 21 of 25 (p = 12/252). The output shows U, p, every process's
median, and each measure's smallest detectable change: the infimum rank-significant percentage
shift of the observed candidate spread, normalized to zero HL change, against the baseline.
This describes empirical rank resolution at these samples, not a power guarantee. Relative
resolution is unavailable with zero values or too few samples to attain p ≤ .05.

Exit 1 means at least one `regression` and is advisory; `inconclusive` alone exits 0 and still
requires review. At N=5, simulations on the transcoding measurements give roughly 1% false flags
per unchanged measure and 70–90% detection at a +35% change. These rates depend on the
measurement's distribution; 112 measures can give about one false flag per side, with noisier
tails. The threshold and p test screen findings, each read and judged. CI's `dotnet` job builds the
C# bench in Release whenever it runs, so that a release's measure finds it whole, and measures
nothing; `bench.yml` measures, and no regression fails it.

`--tree` builds and runs a checkout of the baseline, alternating the trees process by process in
ABBA order, baseline then candidate, then candidate then baseline, so that both meet the same
machine and neither always runs second. For the TypeScript and C# sides, both trees need their
TypeScript dependencies installed. `--filter` reaches the benches only when both take it; when one
has none, both run whole and their reports are selected by the same ID or name, so that a measure
meets the same phases before it, and the same warm-up, in each tree. The C# side's in-memory call
throughput settles each process in one of a few modes, from one version to the next alike: at five
processes a tree it may flag where nothing changed, and eight or more settle it.

Each release reads the run of `bench.yml` on its branch's commit before the finish: each side's
comparison in the run's summary, and its two reports and the comparison in the artifact
`bench-<side>`. A side whose bench source the baseline tag lacks is measured alone, with no
baseline. A regression shows as a warning on the run, which stays green; a comparison refused, a
measure of the baseline the candidate no longer takes among them, or a failed measure fails its job.
A `regression` or `inconclusive` is read once and judged, then explained in the release's notes or
fixed, never chased by a rerun: the interleave on one runner already holds both trees to one
machine.

## Fuzzing

Every side fuzzes the same ten parsers, guided by coverage, each fed raw bytes:
`envelope`, the envelope reader, header and body, and a failure's record; `payload-codecs`, the
`json` and `text` codecs' readers, what they read written back; `http-fields`, the HTTP transport's
field parsers, an Item of RFC 9651 for the `Bead-*` fields, `Authorization`, `X-Forwarded-For`, the
target and its `Host`, and `Origin`, the first byte picking the field; `debug-filter`, the `debug`
filter's parser and the patterns of the filter it returns; `jwt`, the JWT verifier of section 13.8,
over a token one octet a character, as the header carries it, verified as it came and again signed
with the HS256 key it may name, under the keys, audiences and clock of `spec/vectors.json`'s
verdicts; `ws-handshake`, the WebSocket transport's judgement of an upgrade before its 101 (spec
15.2), the first byte picking the whole head, its request line or one field of RFC 6455's handshake
that the rest replaces; `broker-parcel`, a broker's parcel reader (spec 15.17), a parcel that reads
written again, its writer refusing exactly what it documents, and what it writes read back to the
same parcel and the same bytes; `proto-codecs`, the `proto` codecs over `spec/codecs.proto`'s
`Probe` (spec 17.9), the first three bytes drawing a path, a depth and a number of unknown groups to
wrap what reads, which its writer then refuses as nested past 100 or writes so that its reader takes
it back; `json-form`, protobuf's JSON read by Bead's mapping over `spec/transcoding.proto`'s
`Everything` and `Edges` (transcoding 5.2), the first byte picking the message, where what reads is
written, what was written reads, and it writes again to the same text, byte for byte, never a
message's bytes compared, since a map's entries are written in 17.7.6's order and a `-0` as `0` or
left out (5.6); `websocket-frames`, the WebSocket transport's frame meter (spec 15.3) beside its
platform's reader, `ws`'s, .NET's or tungstenite's, fed the same bytes, the two agreeing on each
frame's bounds, on each message's end, and on whether the stream fails and at which frame. The Rust
side fuzzes all ten, over its core's judgement and codecs and
`bead-protobuf`'s JSON form, with cargo-fuzz on
the nightly `tools/fuzz.mjs` pins by its date, on Linux or WSL, from `implementations/rust/fuzz/`,
and two of its own, `mqtt-packets`, its MQTT 5 client's reader of a broker's packets, and
`mqtt-websocket-frames`, its MQTT 5 client's reader of a WebSocket's frames, which the other sides
leave to MQTT.js and MQTTnet and to their WebSocket clients, so neither has a twin. The TypeScript
side fuzzes one of its own, `blueprint`,
beadc's blueprint reader, its JSON, its schema and its rules, and its form written back and read
again; beadc has no C# side, so it has no twin. A target lets its parser's documented refusal pass;
any other exception or a panic, an input past 1 s, or memory past its bound, 256 MiB of its own on
the TypeScript and C# sides and libFuzzer's own on the Rust side, is a finding. The TypeScript side
runs [Jazzer.js](https://github.com/CodeIntelligenceTesting/jazzer.js) over
`implementations/typescript/tools/fuzz/`, a Yarn project of its own, installed by hand, which
neither the package's install nor a pull request's CI fetches; `blueprint` runs from
`builder/tools/fuzz/`, beadc's alike, since beadc's code imports its own `.ts` files as Node runs
them, which the TypeScript side's type-check refuses. The C# side runs
[SharpFuzz](https://github.com/Metalnem/sharpfuzz) and libFuzzer for Windows,
[libfuzzer-dotnet](https://github.com/Metalnem/libfuzzer-dotnet), over
`implementations/dotnet/tools/Bead.Fuzz`, whose fuzzer `tools/fuzz/fuzzer.json` pins by its release
and its SHA-256. `tools/fuzz.mjs` drives each side, by hand, and every week in
[`fuzz.yml`](.github/workflows/fuzz.yml), each target ten minutes, its corpus kept between runs
and its findings uploaded; a pull request's CI only builds and checks the targets.

From the root, once, then after every change to what a target reads:

```sh
(cd implementations/typescript/tools/fuzz && yarn install)
(cd builder/tools/fuzz && yarn install)
node tools/fuzz.mjs fetch
node tools/fuzz.mjs seed
node tools/fuzz.mjs build typescript
node tools/fuzz.mjs build csharp
node tools/fuzz.mjs build rust        # on Linux or WSL
```

`fetch` writes the fuzzer and SharpFuzz's instrumenter into `Bead.Fuzz/.fuzzer/`; `seed` writes the
bytes of `spec/vectors.json`, `conversations.json`, `transports.json`, `codecs.json` and
`debug-filters.json` into each side's `corpus/<target>/`, and the repository's blueprints, with each
case of `builder/test/blueprints/` applied to the interop's, into `builder/tools/fuzz/`'s;
`build typescript` bundles both folders' targets with the TypeScript side's esbuild, so it wants
`yarn install` done in `implementations/typescript` and in `builder`; `build csharp` publishes
`Bead.Fuzz` and instruments its copies of `Bead.Core`, `Bead.Transport.WebSockets`,
`Bead.Protobuf` and `Google.Protobuf`; `build rust`
builds cargo-fuzz's targets in `implementations/rust/fuzz/` on the nightly `tools/fuzz.mjs` pins,
which wants that nightly and cargo-fuzz installed. Then, for ten minutes:

```sh
node tools/fuzz.mjs run typescript envelope -- -max_total_time=600
node tools/fuzz.mjs run csharp envelope -- -max_total_time=600
node tools/fuzz.mjs run rust envelope -- -max_total_time=600
```

`node tools/fuzz.mjs campaign <side> -- -max_total_time=600` runs every target of a side in turn,
as the weekly campaign does, and fails once all have run where any found something.

A run grows its target's `corpus/<target>/` and writes a finding to `findings/<target>/`, as
`crash-`, `timeout-` or `oom-` and the input's SHA-1; git ignores both folders. The run prints the
finding's exception and its stack. Given files in place of the corpus, a run reads each once, on
any side, so a finding replays on its own side and on the others that fuzz its target:

```sh
node tools/fuzz.mjs run csharp http-fields implementations/dotnet/tools/Bead.Fuzz/findings/http-fields/crash-<sha1>
node tools/fuzz.mjs run typescript http-fields implementations/dotnet/tools/Bead.Fuzz/findings/http-fields/crash-<sha1>
node tools/fuzz.mjs run csharp http-fields <finding> -- -minimize_crash=1 -runs=10000
```

On the C# side, libFuzzer's `cov` counts its own driver's edges; the instrumented assemblies'
coverage is its `ft`. Node and Jazzer.js hold about 220 MiB before the first input, so the
TypeScript side's process limit is 512 MiB, and `blueprint`'s 768 MiB, since it loads beadc's
descriptors and schemas before it, about 170 MiB more; Node holds its heap to 256 MiB, as the C#
side's runtime holds its managed heap, so what a run keeps past it fails as a finding, never as a
slow climb to the limit. A finding becomes a case of the side's envelope fuzz test, or of its
parser's own test file, its input in hexadecimal.

## Support

[`docs/support.md`](docs/support.md) shows, feature by feature, what each implementation supports
and the test that proves it: the aim is one behaviour in every language, and a difference stays
there only until it closes. It holds beadc's two wrappers alike, `beadc.sh` beside `beadc.ps1`,
with what one shell cannot do and the test that shows it, and an example's two halves, each client
against each server.

## Repository checks

A clone needs Git 2.56 or newer for the repository's tools. CI's runners meet this floor.
`tools/git-floor.mjs` holds that floor; `flow.mjs` checks it first.

- `node tools/check-commits.mjs <range>`: every commit subject in the range is a Conventional
  Commit; merges are left out. With `--message <file>`, the message git is about to record, which
  must also be UTF-8 without a byte order mark.
- `node tools/check-links.mjs`: every relative link of the repository's Markdown resolves, to a file
  or a folder git keeps, and its anchor to a heading of the file it names. Given files, those alone.
- `node tools/check-plan-words.mjs`: no Markdown file under `docs/` or `spec/` points at what git
  does not keep: a clone's plan, its items (`m16`) and lines, its scratch folders, a round's proofs
  (`verify/`, `verified.md`), an agent's queue. Code
  spans count as prose. Given files, those alone.
- `node tools/check-citations.mjs`: every test `docs/support.md` cites, wherever it stands — a
  file, a C# class or method, a Rust function or trial, a title — is one its side's tests declare,
  an entry of a conformance file a harness names at run time, a case's label or a row of the
  matrix, its bytes copied and `…` any run of them, or a literal the tool lists with its reason;
  each language cell of the matrix's differences places a citation or says a word of its legend,
  and the cells of open rows that hold by no test number at most its `UNTESTED_OPEN`, a cell that
  cites skipped tests alone among them. A language cell of the differences says "skipped, shown
  failing" where it cites a test its side skips on every run, and nowhere else; each such test is
  cited so, and nothing outside the differences cites one. Given files, those alone.
- `node tools/check-details.mjs`: on every side, no exception's message goes into a failure's detail
  but at a site that reports alone (spec 9.0) or whose words are the side's own, a built-in codec's
  reason in spec 17.2's words or a gateway's mapping's refusal in transcoding.json's, each marked
  where it stands by `// ! a detail of the side's own words: <why>` and counted by the tool. What
  another generator writes is left unread, what beadc writes read. Given files, those alone.
- `node tools/check-byte-counts.mjs`: on every side, a count of bytes in a report, an error or a
  refusal is written by the side's helper, `byteCountOf`, `FailureException.ByteCountOf` or
  `byte_count_of`, which writes "1 byte" at 1; a count interpolated right before `bytes` fails but
  for a constant above 1 the tool names. What another generator writes is left unread. Given
  files, those alone.
- `node tools/check-wire-names.mjs`: each number a wire format's standard defines that a side reads
  — RFC 6455's, MQTT 5's, AMQP 1.0's, protobuf's encoding, UTF-8's and UTF-16's, RFC 8259's — is a
  row of `tools/wire-names.tsv`, and each name a row gives is defined exactly once in its module,
  in its side's case and with the row's value, or the row says why the side reads no such number.
  `--self` runs its own cases. Each side's lint holds the modules the table names: a hex or binary
  literal stands only in a definition there.
- `node tools/check-names.mjs`: each side's public names, read from its surface list — the
  TypeScript side's `surface.txt`, each C# project's `PublicAPI.Shipped.txt` with its Unshipped
  applied, the Rust side's `surfaces/` — are one on every side, or a row of `tools/names.tsv` says
  how one renders, why it is one side's own, or which row of the support matrix's Differences holds
  it; a row gives each name its kind, and a row whose kinds do not render each other fails, as one
  word for a number, a delegate and an enum would; a rendering names one of the tool's rules and
  cites the records that rule names, each writing its tag, `rendered: <rule>`; a C# static class
  of constants is placed by its row or by its members'. The names no reading has placed, `alone`,
  are counted against the pin on the file's first line, which only falls. `--seed` writes the file
  anew from the lists.
- `node tools/check-durations.mjs`: every member of each side's surface list that takes a duration
  an application gives is a place and a way of `spec/durations.json` in `tools/durations.tsv`, or a
  row says why none; `--seed` starts the table.
- `node tools/check-twins.mjs`: every TypeScript and C# test — a title, a `[Fact]` or `[Theory]`
  method — is played on the Rust side under its title's key, a `#[test]` or `#[tokio::test]` `fn`
  or a trial, or a row of `tools/twins.tsv` gives its class and why: a twin under another sentence,
  a twin the key does not reach, ahead for the Rust side, or native to its platform. A reason that
  says `Differences,` holds the title of a row of the matrix's differences, whole. A folder's row
  leaves out every test of a program in one language no other side has: the builder, the root's
  tools, the demo, the DevTools extension and the browser page. `--write` adds a `pending` row for
  each new one, which fails until a reader classifies it, and drops each row whose test is twinned
  or under a folder's row.
- `node tools/check-versions.mjs`: on every ref, each version agrees with itself — the TypeScript
  package's and the builder's, the C# side's and the project ranges of the C# lock files, an
  example's among them, the Rust workspace's and its lock's members, and each conformance file's
  with its document's — and each released section of the CHANGELOG stays as its tag shipped it. On a
  release or hotfix branch, a pull request into `main` and `main`, the product and each changed
  document also move one step past their last release, the CHANGELOG is dated and linked, and each
  document's tag stands where it belongs. On a release or hotfix branch and a pull request into
  `main`, it also refuses a guide under `docs/guides/`, or this README's Install, that pins a
  version other than the release's. A pin is beadc's image, the `beadc` that wrote a file, the
  release's folder and files, the tag cloned, downloaded or named by a dependency, the version
  `dotnet add package` takes, or the version a `sh` or `powershell` block sets. Each refusal gives
  its file and line. `--ref` and `--base` judge the tree as another ref, as CI does.
  `--python <path>` names a Python with `spec/requirements.txt` installed. On a release, the gate
  runs `spec/check.py --refused-by` through it to judge the floor of the last release's schemas:
  a conformance file that changed and that those schemas refuse holds its document to its minor
  at least. Without `--python`, the gate skips that floor and prints a line saying so, which
  names CI's commits job, where the floor is judged.
- `node tools/check-format.mjs`: the root's own files — the README to the CI, the spec's texts and
  schemas, the tools, the workflows, an example's files outside its halves — in the layout the
  TypeScript side's formatter gives them; with `--staged`, the staged ones alone. It needs the
  TypeScript side installed.
- `node tools/check-examples.mjs`: each project of `examples/` keeps what it copies of the house as
  the house has it — the C# half's `global.json`, `nuget.config` and `.editorconfig`, the TypeScript
  half's oxfmt options and its packages' descriptors, the Rust half's `rustfmt.toml` and every lint
  table's levels and priorities, with its own lints held to the tool's `RUST_OWN_LINTS` — and its
  wrappers, its `buf.yaml` and its git lines as `beadc wrapper` and `beadc init` write them, under a
  name `init` takes. It also holds the versions `beadc init` writes to the sides' own, and each
  peer of the TypeScript side to the version its tests run. It needs the builder installed.
- `node tools/protobuf-conformance.mjs typescript|csharp|rust|differential`: protobuf's conformance
  suite through one side's generated `proto` codec, its failure list held both ways and its count
  of tests to the floor `tools/protobuf-conformance/runner.json` pins with the runner, fetched by
  its sha512; or one corpus of `Probe` through every side's testee, read alike, compared two by
  two. The suite runs on Linux or macOS, where the runner has a binary, on Linux one of glibc 2.38
  or later; it needs the TypeScript side and the builder installed, .NET for the C# side, and
  Rust's toolchain for the Rust side.
- `node tools/protovalidate-differential.mjs oracle|typescript|csharp|rust`: protovalidate-es, at
  the pin `tools/protovalidate-differential/pin.json` holds and fetched by its sha512, over the
  verdicts of `spec/validations.json`; or those verdicts and a corpus mutated from them through one
  side's generated validators and through protovalidate-es, the violations compared by rule and by
  path
  elements. It needs the TypeScript side and the builder installed, .NET for the C# side, and
  Rust's toolchain for the Rust side.
- `node tools/check-validations.mjs [typescript|csharp|rust]`: each side's validators of
  `spec/validations.proto`, committed beside its verdicts test, are what beadc writes for it;
  `--write` writes them. It needs the builder installed.
- `node tools/check-transcoding.mjs [typescript|csharp|rust]`: each side's route table and
  document of `spec/transcoding.proto`, committed beside its gateway's tests, are what beadc writes
  for it; `--write` writes them. It needs the builder installed.
- `node tools/mqtt-broker.mjs start|stop|run -- <command…>`: a Mosquitto 2.1.2 of the run's own,
  by its digest under Docker or natively with `--native <folder>` and its plugin's `--plugin
  <file>` off Windows, that `spec/transports.json`'s `brokers.mqtt` describes, under its dynamic
  security plugin, its access control spec 15.31's, under a container name, loopback ports and a
  password drawn for the run; `start` prints `BEAD_MQTT_URL`, `BEAD_MQTT_WS_URL`,
  `BEAD_MQTT_PASSWORD` and `BEAD_MQTT_BROKER` as PowerShell's `$env:` lines, or to `$GITHUB_ENV`
  with `--github-env`; `run` starts one, runs the command under those variables and stops it
  whatever the command's end, so that each suite, terminal or worktree plays the cases over MQTT 5
  against a broker of its own.
- `node tools/amqp-broker.mjs start|stop|run -- <command…>`: a RabbitMQ 4.4.0 of the run's own, by
  its digest under Docker, that `spec/transports.json`'s `brokers.amqp` describes, its exchange,
  name queues and permissions spec 15.38's, under a container name, loopback ports and a password
  drawn for the run, listening over TCP and over TLS: the image's OpenSSL makes a CA, a server
  certificate of `localhost` and one client certificate for each authenticated id, for the run
  alone, and the broker maps a client certificate's common name to its id through SASL EXTERNAL;
  `start` prints `BEAD_AMQP_URL`, `BEAD_AMQP_TLS_URL`, `BEAD_AMQP_CA`, `BEAD_AMQP_CERTIFICATES`,
  `BEAD_AMQP_PASSWORD` and `BEAD_AMQP_BROKER` as PowerShell's `$env:` lines, or to `$GITHUB_ENV`
  with `--github-env`; `run` starts one, runs the command under those variables and stops it
  whatever the command's end. What it shares with
  `tools/mqtt-broker.mjs`, the container's name, the ports, the password, the run's folder and the
  three commands, is `tools/broker-fixture.mjs`'s.
- `node site/check.mjs`: the page's SVGs are their sources' renders, each icon the mark's, and its
  build gives the committed `site/dist/index.html`, `site/dist/privacy/index.html` and
  `site/dist/404.html` byte for byte ([The page](#the-page)).
- `node tools/check-a11y.mjs [--serve <folder>] <address…>`: those pages held to WCAG 2.2 AA, by
  axe and by the checks axe cannot make ([The page](#the-page)). It needs the TypeScript side
  installed, with Playwright's Chromium.
- `node tools/ci-scope.mjs --local [<base>]`: the commands of the CI jobs what the branch changes
  reaches, against its merge base with `origin/develop` by default, the working tree included, the
  `commits` job's first, each from its folder; `--gates` leaves out the whole suites, and `--all`
  gives every job's, for a release and a merge into `develop`. `--run` takes the same options and
  prints and runs each command from its folder, stopping at the first failure with its exit code and
  the command named; it exits 0 when every command passes. A command has the caller's environment,
  but for `BEAD_INTEROP_REQUIRED`: set where its job sets it, and unset for the Rust side's own
  suite. `--local` prints it under the job's heading. So a run that reaches the cases against the Rust
  server fails them where `BEAD_INTEROP_RUST_SERVER` names none.
  `--quiet` holds what each command prints: a line for one that passes, with its time, and the
  last 150 lines of one that fails. `--paths [<base> [<head>]]` lists each changed path and the
  jobs it reaches, and `--explain <path>…` each given path, its jobs and its rule's reason.
  One table maps each path to the jobs that read it, a path no rule names reaching every job; CI's
  `scope` job applies it.
- `node tools/caches.mjs [--repo <path>] [--min <size>]`: the ignored folders of the clone and
  each worktree, largest first, with their regular file bytes and newest modification, and totals
  per worktree and overall. `--min 500M` filters the rows, with K, M, G and T in powers of 1024;
  totals include every ignored folder. Links are not followed; an unreadable path is named and
  its total marked partial. It reads and prints only.
- `tools/fetch-pinned.mjs`: the download each Node tool of a pinned file makes, through Node's
  own `fetch`. A network error, a 408, a 429 and a 5xx are tried again, four tries in all, each pause
  twice the last or the server's `Retry-After`; any other status is refused at once, and the bytes
  are held to their pin, a sha256 or npm's sha512, before they are returned.
- `node --test "tools/__tests__/*.test.mjs"`: the root's tools' own tests, in Node's runner, each in
  repositories it makes under the system's temporary folder. Those of `check-a11y.mjs` skip,
  saying why, where the TypeScript side or its Chromium is not installed; `BEAD_A11Y_REQUIRED=1`
  fails them there instead. Those of `check-versions.mjs` that run `spec/check.py` skip, saying
  why, where no Python imports jsonschema (`BEAD_PYTHON`, then `python3`, then `python`);
  `BEAD_PYTHON_REQUIRED=1` fails them there instead, as CI's commits job sets it.

Two run before each commit, once a clone opts in with `git config core.hooksPath .githooks`:
`pre-commit` holds the staged root files to their format, when the TypeScript side is installed,
and `commit-msg` holds the subject to Conventional Commits, merges aside. Both hooks also run the
checks a clone keeps for itself in `.claude/local/`, when it has them.

## Finishing a feature

A `feature/*` branch is finished by `tools/flow.mjs finish`, from a clone on `develop` or the one
`--repo` names, each step checked before the next. It holds the branch to being on `origin`,
`develop` to being clean and at `origin/develop`, with no other worktree holding it, a worktree
that has the branch checked out to being clean, and the branch's head on `origin` to a run of
`ci.yml` that passed, awaiting one still going. `git merge-tree --write-tree`
refuses a conflict without touching the clone's files or index, naming the files and asking to merge
`develop` into the feature branch, push and let CI pass before finishing again. It then merges that
head into `develop` with `--no-ff`, git's hooks run. It pushes `develop` and awaits CI's run of the
merge; when a newer push cancels that run, it follows the newest run whose commit contains the
merge. On that run's success alone, it deletes the branch on `origin`, the worktree, its
`node_modules` folders first, and the local branch; on its failure, it names the failed jobs and
deletes nothing. It never pushes
`main` or a tag, and refuses a `release/*` or a `hotfix/*` branch, which
[Releasing](#releasing) finishes. `--dry-run` fetches, makes every check and says what it would do.

`--local` finishes a branch without GitHub. The branch must be checked out in a worktree, and
`develop` may be ahead of `origin/develop` but never behind it. The tool merges `develop` into the
branch in its worktree; a conflict aborts that merge and leaves the branch as it was. It runs
`tools/ci-scope.mjs --run` there on what the branch changes, then merges the branch into `develop`
with `--no-ff` and deletes its worktree and local branch. It pushes nothing: `develop` is pushed
afterwards, and the branch on `origin`, if any, is deleted once CI passes on `develop`.

```sh
node tools/flow.mjs finish feature/<name> --dry-run
node tools/flow.mjs finish feature/<name>
node tools/flow.mjs finish feature/<name> --local
```

## Releasing

A release moves every version in one commit, on a `release/*` branch or a `hotfix/*` one, and CI
judges that commit, every job, before any tag exists. `tools/release.mjs prepare` moves the
product's version in the TypeScript side's and the builder's `package.json`, in
`Directory.Build.props`, in the C# lock files' project ranges, an example's among them, in the Rust
workspace's `Cargo.toml` and its members in the workspace's lock and in the two locks outside it,
the fuzz targets' and protobuf's conformance testee's, in the header of the code beadc generates and
in the image an example's wrappers name, and each changed document's a step past its last release,
the spec's in that header too and in the `specVersion` of a blueprint an example generated; it moves
each C# project's `PublicAPI.Unshipped.txt` into its `PublicAPI.Shipped.txt`, a `*REMOVED*` line
taking its symbol out, so the next change is read against what the release ships; it runs the
generators, dates the CHANGELOG's version and links it, then runs the gate as a release,
`spec/check.py` and the root's format check, naming any whose tool is absent with the CI job that
holds it. The gate judges the floor of the last release's schemas through `--python`; a Python
without jsonschema skips the floor, with a line that names CI's commits job, which judges it.
`tools/release.mjs tag`, after the finish, tags each document whose version no tag names yet at the
release's `v*`, runs the gate as `main`'s run will, the floor of the last release's schemas
aside, which `prepare` and CI judged on the release branch, and prints the one push:

```sh
git flow release start 0.2.0
node tools/release.mjs prepare --spec minor --python .venv/bin/python
git add -A && git commit -m "chore(release): 0.2.0"
git flow release publish 0.2.0                 # CI judges the release commit, every job, as a release
# fixes, if any, each with its line under [0.2.0]; then, right before the finish:
node tools/release.mjs prepare --python .venv/bin/python   # re-dates, regenerates, checks
git commit -am "chore(release): 0.2.0, dated"   # only if it changed something
# wait for ci-ok on release/0.2.0
git flow release finish --keepremote 0.2.0     # without -p: origin's branch goes with the push
node tools/release.mjs tag                     # spec-v…, debugging-v… and transcoding-v… at v0.2.0, then the gate on develop
git commit -m "ci: take out the waivers v0.2.0 makes moot" -- .github/workflows/ci.yml   # only if tag took one out
git push --atomic origin main develop v0.2.0 spec-v0.2.0 debugging-v0.1.0 :release/0.2.0
gh run list --workflow image.yml --limit 1     # beadc's image, published from v0.2.0
gh workflow run image.yml --ref v0.2.0         # on the tag, only if no run started
gh run list --workflow packages.yml --branch v0.2.0 --limit 1
gh workflow run packages.yml --ref v0.2.0 -f tag=v0.2.0   # only if no run started
```

The tag `v*` starts [`image.yml`](.github/workflows/image.yml), which publishes beadc's image under
the release's version, attested and signed ([0055](docs/decisions/0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md)); GitHub starts no run when more than three tags
are pushed at once, and the release then dispatches it on the tag.

The same tag starts [`packages.yml`](.github/workflows/packages.yml). It packs the TypeScript
tarball and every packable C# project in Release, checks every archive's version against the tag,
writes `SHA256SUMS`, attests the archives and the manifest, and uploads them to the tag's GitHub
Release
([0061](docs/decisions/0061-the-libraries-are-attached-to-each-github-release-summed-and-attested-and-rust-is-taken-by-its-tag.md)).
It creates the Release with generated notes when none is present. Rust is consumed by Git tag.
This workflow is separate from the image's because the libraries are release attachments and need
no container registry permissions. Both workflows run on the tag's own commit and refuse a tag off
`main`.

After the push, check that the packages run succeeds and the release holds all nine archives,
`SHA256SUMS` and their attestations ([Install](#install)). If no run starts, dispatch it on the tag
with the matching `tag` input. A rerun replaces its release attachments, including the sums; check
their proofs again. To try the archives locally, run `yarn pack --out <path>.tgz` from
`implementations/typescript` and `dotnet pack Bead.slnx -c Release --output <folder>
-p:RestoreLockedMode=true` from `implementations/dotnet`; each uses the checkout's version and
publishes nothing.

Before `prepare`, the release moves by hand the pins of beadc's image and its lint: the Dockerfile
frontend's and the distroless base's (`BASE_DIGEST` and `DEBUG_DIGEST`) digests in `builder/Dockerfile`, with
`NODE_VERSION` to the Node the base's digest then holds, and shellcheck's
image's in `ci.yml`, each to its tag's current digest, on which CI then builds and tests the image;
and in `image.yml`, buildx's version and BuildKit's image, by its version and its digest, to those
GitHub's runners hold.
`prepare` lists what else the release owes by hand: the CHANGELOG's line, under the release, that
tells a document's new version and its tag, the spec's or a companion's; each of
[0006](docs/decisions/0006-a-rule-has-its-gate.md)'s gates owed that names the release, whose rule
moves to that record's table; the documents brought to the release by the
`bead-release-documents` workflow, then the guides under `docs/guides/` by `bead-onboarding-docs`
([`.claude/workflows/`](.claude/workflows/README.md)), both before the finish; the run of
`bench.yml` on the release's branch, each side's comparison with the last release read, as
[Measurement](#measurement) says; and the last run of `fuzz.yml`, its findings read.

A waiver of CI's `beadc breaking` step, an `--except`, holds until the release that carries its
change is the one the step compares against: the release's own commit is still compared with the
release before it, so `prepare` leaves the waivers be on a release branch, and on a hotfix, which
starts from `main`, takes every one out of the step, each moot since the release `main` holds.
After the finish, `tag` takes out of the step on the branch checked out, `develop` at its
back-merge, each waiver the tagged commit carries, and prints the commit that keeps that, made
before the push.

While the product's major is 0, a release that breaks what a consumer calls, reads or builds moves
its minor, and a release of fixes alone its patch
([0008](docs/decisions/0008-three-version-axes-and-names-qualified-by-their-owner.md)). A document
whose files changed takes `--spec`, `--debugging` or `--transcoding`: `minor` when an
implementation must change to keep passing, `patch` when a conforming one passes unchanged, and
`minor` at least when a conformance file, a top-level key of one or a property of its schemas was
added, or when a conformance file holds what its last release's schemas refuse
([0008](docs/decisions/0008-three-version-axes-and-names-qualified-by-their-owner.md)). Nothing is
staged, committed, tagged or pushed except by these commands. If `tag` reports an entry the
back-merge filed under the released version, it goes back under `[Unreleased]` in a commit on
`develop` before the push.

## CI

[`ci.yml`](.github/workflows/ci.yml) runs the jobs a change reaches. Its `scope` job maps each path
a feature branch or a pull request into `develop` changes to the jobs that read it, by the rules of
`tools/ci-scope.mjs`, a path no rule names reaching every job; a push to `develop`, `main`, a
release or a hotfix branch, and a run by hand, run every job. The jobs run on pinned runner images,
`ubuntu-26.04`, and `windows-2025` and `ubuntu-26.04-arm` for the builder's: `spec`
(regenerate, then diff, then `spec/check.py`); `playwright` (the exact version of `@playwright/test`
the TypeScript side pins, which names Microsoft's image of it, the one the `typescript` and `dotnet`
jobs run in, its Chromium already there); `typescript` on Node 26 and on the floor, 24.9 (install,
the builder's packages too, which the type-check reaches, check, the public surface held to its
list among it, the demo's static build and the DevTools extension built, then the tests, in two
shards by Playwright's `--shard`, each under c8 on Node 26), with `typescript-apps` beside it on
Node 26 (the DevTools extension tested in Chromium, the demo's tests, and the page and the demo
held to WCAG 2.2 AA) and `typescript-coverage` after it (the shards' raw coverage reported by c8 as
one run's, held to the side's floor); `dotnet`
(every C# package audited by NuGetAudit as it restores, format, build, the builder's C# goldens
among its projects and each `src` project's public surface held to its `PublicAPI` lists, the C#
bench built in Release, test under coverage, held to the side's floor, the interop both ways with
`BEAD_INTEROP_REQUIRED=1`, each side's generated HTTP client against the other's gateway among it,
and a page of another origin in Chromium against both HTTP servers); `mqtt` (on the runner's host, a
Mosquitto 2.1.2 by its digest and a password drawn for the run, with `BEAD_MQTT_REQUIRED=1` and
`BEAD_INTEROP_REQUIRED=1`: the cases over MQTT 5 on the TypeScript and C# sides, each adapter
against it over TCP and WebSocket, the interop over MQTT 5 both ways, the demo's server and its
page's client over it, a page's client in Chromium, and the DevTools extension following the
demo's client over it), with `mqtt-rust` beside it, against a broker of its own (the Rust side's
cases over MQTT 5, its adapter's, and the interop over MQTT 5 both ways with the Rust side);
`amqp` (on the runner's host, a RabbitMQ 4.4.0 by
its digest, its heartbeat lowered, and a password and TLS certificates drawn for the run, with
`BEAD_AMQP_REQUIRED=1` and `BEAD_INTEROP_REQUIRED=1`: the cases over AMQP 1.0 on the TypeScript and
C# sides, each adapter against it over TCP and over TLS with SASL EXTERNAL, and the interop over
AMQP 1.0 both ways, with no page leg, since no page reaches an AMQP 1.0 broker); `rust` (on Linux,
the toolchain its file pins, format, a build on the default features alone, the interop's server
and its trials' test binary built and handed on, the locks' alignment checked by
`tools/cargo-lock-align.mjs --check`, and cargo-deny), with four jobs beside it:
`rust-windows` (the tests on Windows), `rust-lints` (clippy, the core's library linted
with no feature and with `websocket`, `http`, `mqtt`, `transcoding` and `gateway` each alone,
`bead-protobuf`'s with `transcoding`, the core's clippy for the browser's target with
`transcoding`, and the documentation), `rust-coverage` (the tests under coverage, `bead-house`'s
holding each library crate's public surface to its list among them, lines and regions held to the
side's floor, and the tests' descriptor set held to what protoc writes at its pin) and `rust-fuzz`
(the fuzz targets built on the nightly pinned by its date); `interop-rust` (in the
Playwright image, once `rust` ends, with no Rust toolchain and `BEAD_INTEROP_REQUIRED=1`: the Rust
client against each side's server, the TypeScript and C# clients against the Rust server, and a page
of another origin in Chromium against every HTTP server, the Rust one among them); `builder`
(install, protoc by its pin's sha256, test with `BEADC_PROTOC_REQUIRED=1` and
`BEADC_WRAPPERS_REQUIRED=1`, the wrappers held to one contract against a stand-in engine, then beadc
over the interop's blueprint, its rules and its form, `beadc generate --check` over the root's
`beadc.yaml`, each side's interop, and over the demo's, and `tools/check-validations.mjs` and
`tools/check-transcoding.mjs`, every side's validators of `spec/validations.proto` and every
side's route table and document of `spec/transcoding.proto` held to what beadc
writes, on Node 26 on Linux and Windows and on 24.9 on Linux; then `beadc breaking` over the interop's blueprint and
`examples/hello`, against the last release, which carries both, on Linux; its types, the goldens'
among them, lint and format, buf's among them, on Linux; and on the image's legs, Linux on Node 26,
amd64 and arm64, each natively: beadc's image built, each wrapper run against it with
`BEADC_IMAGE_REQUIRED=1`, over the repository and `examples/hello`, and the wrappers' lint, each
linter at its pin), with `builder-image` beside it on both architectures (the image's test stage
run on the image itself); `examples` on Node 26 and on 24.9, the floor the
TypeScript half declares (what each example copies, or takes from beadc's wrapper and init, held to
its source; beadc on Node holding `examples/hello`'s generated files; buf's lint and layout over its
`.proto`; each half's gates and both its builds; then each client against each server, both modes of
each half, thirty-six pairs on Node 26 and the TypeScript and C# halves' sixteen on 24.9, each
server's gateway asked after its client);
`protobuf-conformance`
(protobuf's conformance suite, its runner by its pin's sha512, through each side's generated `proto`
codec and its JSON, each held to its failure list and the floor, the C# and Rust testees' format,
then one corpus of `Probe` through every side's testee); `protovalidate-differential`
(protovalidate-es, by its pin's sha512, over the verdicts of `spec/validations.json`, then those
verdicts and a corpus mutated from them through every side's generated validators and through
protovalidate-es, the violations compared, and the C# and Rust testees' format); and `commits`, on
every change (the subjects, the links, the cited tests, the details, the page and its deploy's
tests, the names, the durations' members, the twins, the versions, the root's tools' own tests, the
root's files under the TypeScript side's formatter, then the supply chain: every action pinned by
its commit's full sha, OSV-Scanner over every lockfile, and Semgrep's community rules for
TypeScript, C#, Rust, GitHub Actions and secrets, each scanner at its digest). `ci-ok` needs them all, so
one check stands for every job: it passes when every job in scope passed and every other was
skipped. If `scope` or `commits` fails, that job cancels the run.

Dependabot, by [`dependabot.yml`](.github/dependabot.yml), brings the dependency updates each week to
`develop` as grouped pull requests, which CI judges as any other, each release waiting out its first
days, three for a patch, a week for a minor and two for a major; each Yarn project's
`npmMinimalAgeGate` refuses at install a version younger than three days.

## How Bead is made

The ideas, the protocol's design and the TypeScript side's first versions are mine. TypeScript is
where my expertise has been these last years; the other languages are less familiar to me, and I am
not an expert in every RFC the spec cites. Much of the rest is written by AI agents working under
this repository's rules: the other implementations, the generator, much of what has changed on the
TypeScript side since, and many of the spec's readings of RFCs and other standards.

Those rules keep every language to one behaviour. They hold each one to the same conformance files,
to the interop between sides, and to a strict linter and analyzer set, and they put every change
that reaches across the languages through an adversarial review before it lands. What these gates
hold is held. Where a side departs from TypeScript's idioms, or where the spec reads a standard, it
has been checked by tests and by those reviews, and reviewed by no one with the knowledge to judge
it. Corrections from people who know better are welcome.

## Contributing

- Commit subjects follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/).
- Branches follow git-flow: `main`, `develop`, `feature/*`, `release/*`, `hotfix/*`.
- [`CHANGELOG.md`](CHANGELOG.md) follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/):
  a change worth telling goes under `[Unreleased]` with the commit that makes it; on a release
  branch, once its version is dated, under that version.
- [`docs/decisions/`](docs/decisions/README.md) holds why Bead is shaped as it is, one record a
  decision, changed rather than appended to; the CHANGELOG says what changed, a record says why
  ([0009](docs/decisions/0009-conventional-commits-git-flow-and-the-tenth-man.md)).
- [`docs/maintaining.md`](docs/maintaining.md) is the maintainer's guide: the gates and their
  order, each workflow done by hand, the everyday chores and the release.
- A comment a reader must not miss opens with its tag, after its marker (`//`, `#`), as the
  [Better Comments](https://marketplace.visualstudio.com/items?itemName=aaron-bond.better-comments)
  extension shows them: `!` an alert, a trap or an invariant that breaks something when changed;
  `?` an open question; `TODO` work to do beside the code; `*` the key point of a block. Every other
  comment stays plain, and doc comments carry no tag. In an editor without the extension, the tags
  read as they are.

## Licence

[Apache-2.0](LICENSE).
