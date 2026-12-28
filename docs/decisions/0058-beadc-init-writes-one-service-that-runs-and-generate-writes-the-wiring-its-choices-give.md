# 0058 — beadc init writes a contract or one service that runs, and generate writes the wiring its choices give

- **Status**: accepted
- **Scope**: `beadc init`: its two levels, a contract and a service, its flags and its refusals,
  the files it writes in each language and layout, a broker's `compose.yaml`, its `broker/` files
  and `.env`, `BEADC-TODO.md`, a second init's rules and its all-or-nothing; `beadc.yaml`'s keys
  `init`, `contract` and `source.contract`, a transport's `kind`, `client.transports` and `wiring`,
  the refusals `CONTRACT_VERSION_DIFFERS`, `CONTRACT_ROOT_OUTSIDE`, `WIRING_KIND_MISSING` and
  `WIRING_KIND_TWICE`, and generate's diagnostic `WIRING_UNGENERATED`; the
  generated `<Name>Resolvers` and `<Name>CommandResolvers` on every side, and the TypeScript side's
  `ServiceCommandResolvers`; the wiring, `bead_wiring.ts`, `BeadWiring.cs` and `bead_wiring.rs`,
  over WebSocket, HTTP, MQTT 5 and AMQP 1.0, with a gateway; the C# side's `Client<TTransport>`, whose lifetime and dispose are
  [0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md)'s;
  spec 15.16's refusal of a name a broker's server transport is given twice; the contract with
  generated code 9; what a program's parts report, given to one function, the wiring's `report`,
  and the contract 14; CI's `init` job, `tools/check-init.mjs` and `tools/init-rows.json`. The
  builder, its outputs, its targets, the files it owns and the names a target reserves stay
  [0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)'s;
  an output's selections and its server's transports
  [0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)'s;
  the layer a generated class stands on and the counter's rule
  [0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)'s;
  the join [0062](0062-a-server-takes-several-transports-through-one.md)'s;
  the Rust target's layout
  [0051](0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md)'s;
  beadc's image and its wrappers
  [0055](0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md)'s.

## Context

**A team starts from a contract and wants a service that runs.** beadc generates each service's
classes, its descriptors and its catalogue
([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)). What
joins them is the application's own: each transport made by its factory, the join, the server, each
service class with each resolver registered and offered, and each client connected. That code is
the same for every contract, and each application would write it by hand.

**A forgotten resolver fails late.** Where a server registers its resolvers by `on`, one at a time
([0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)),
a procedure with no resolver is answered `PROCEDURE_UNKNOWN` at run time (spec 9.2), and nothing
fails the build. A record of every resolver, whose members the compiler requires, makes the
omission a compile error on every side: C# 11's `required` members (CS9035), TypeScript's
`satisfies` (TS2741), and Rust's struct literal (E0063).

**The forces.**

- **SemVer 2.0.0**: a contract's release is a version its owner moves, and a service takes one
  version exactly, as npm's `--save-exact` and Cargo's `=` requirement pin one.
- **gitsubmodules(7)** and **git-submodule(1)**: a gitlink, mode `160000`, pins a commit, and
  `git submodule status` marks one off its pin with `+` or `-`. beadc's image has no git and no
  network, so beadc reads files alone.
- **The Twelve-Factor App**, III (Config) and VII (Port binding): each deployment's decision comes
  from the environment. Node's `--env-file-if-exists` loads a `.env` for TypeScript; no standard
  defines the format, so C# and Rust read the environment alone.
- **POSIX `rename(2)`**: atomic within one file system, `EXDEV` across two. The image's `/tmp` is a
  tmpfs, so a staging folder for an all-or-nothing write sits inside the project.
- **clig.dev, "Interactivity"**: prompt only on a terminal. The wrappers run beadc with none.
- **OWASP ASVS 4.0.3 V4.1.5**: access controls fail securely. gRPC's generated
  `Unimplemented<Service>Server` answers `UNIMPLEMENTED`, and OpenAPI Generator's Spring
  interfaces answer `501 NOT_IMPLEMENTED`: a stub over an arbitrary contract fails until it is
  written. Spec 9.0 and 9.5 give Bead's own: a resolver that throws is answered `PROCEDURE_FAILED`,
  with no detail, and its error is reported.
- **Spec 15.14**: one join refuses two transports of one type. Spec 9.11: a procedure a transport
  does not take is answered as one to no resolver.
- **`dotnet new console`** and **`cargo new`** write no `global.json` and no
  `rust-toolchain.toml`. A template states floors: a target framework, a `rust-version`, an
  `engines.node`.
- **Rust RFC 3513** reserves `gen` in edition 2024. Edition 2018 puts `foo.rs` beside `foo/`, and
  clippy's `mod_module_files` holds it.
- **tokio's `signal` module**: `ctrl_c()` on every platform, `signal::unix` under `cfg(unix)`.
  .NET's `PosixSignalRegistration` maps `SIGINT` and `SIGTERM` to console events on Windows. Node
  listens for `SIGTERM` on Windows but never receives it from a parent.
- **[The Twelve-Factor App, IX](https://12factor.net/disposability)** (Disposability): "Processes shut
  down gracefully when they receive a SIGTERM signal from the process manager."
- **[Node's signal events](https://nodejs.org/api/process.html#signal-events)**: SIGINT and SIGTERM end
  the process by default, and a listener takes that default away until it is removed. tokio's
  [`Signal`](https://docs.rs/tokio/latest/tokio/signal/unix/struct.Signal.html) keeps its handler "for
  the duration of the entire process".
- **[.NET's Generic Host](https://learn.microsoft.com/en-us/dotnet/core/extensions/generic-host)**:
  "`ConsoleLifetime` is the default `IHostLifetime` implementation", it listens for SIGINT, SIGQUIT and
  SIGTERM, and "The last implementation registered is used".
- **A name's address** comes from the platform's resolver, `getaddrinfo`, which blocks a thread and
  takes no cancellation. A .NET process ends with that thread running. A tokio runtime waits for it when
  dropped, and lets it go by
  [`shutdown_background`](https://docs.rs/tokio/latest/tokio/runtime/struct.Runtime.html#method.shutdown_background).
  Node joins it on every exit, `process.exit` among them.
- **NIST SP 800-142**, "Practical Combinatorial Testing": a 2-way covering array holds every pair
  of two factors' levels in some row. **AETG** (Cohen, Dalal, Fredman and Patton, IEEE TSE 23(7), 1997) builds one by a greedy pass.
- **npm's `before`** config installs only versions published on or before a date. **The Cargo
  Book**, "Cargo.toml vs Cargo.lock": a binary commits its lock, and a lock's versions are kept
  where the manifest still allows them. **NuGet** resolves a reference's lowest applicable version,
  and never extracts again a version its global packages folder holds.
- **git-config(1)**'s `url.<base>.insteadOf`, set for one run by `GIT_CONFIG_COUNT`, and Cargo's
  `net.git-fetch-with-cli`, which hands the fetch to git.
- **Closing before letting go**: WebSocket's Close of 1000
  ([RFC 6455 §7.1.2](https://www.rfc-editor.org/rfc/rfc6455#section-7.1.2)), MQTT 5.0's DISCONNECT
  of Reason Code 0x00, which leaves the Will unpublished (§3.14.2.1), and AMQP 1.0's `close`
  performative (Part 2, §2.4.3). Over an MQTT 5 WebSocket, the binding follows its DISCONNECT with
  a WebSocket close of 1000 (spec 15.26). A peer then sees a clean end, and a broker publishes no
  GONE (spec 15.21).
- **Disposing every resource whatever one threw**: ECMA-262's explicit resource management,
  `AsyncDisposableStack`, disposes every resource of a stack when one throws, then throws; .NET's
  "Implement a DisposeAsync method" asks that a dispose run to its end.
- **MQTT 5.0 §3.1.4**, point 3: a second CONNECT of one Client Identifier ends the first
  connection (Reason Code 0x8E, Session taken over). Spec 15.21 holds a participant's takeover the
  same way.
- **Tokens**: a name and an id are 1 to 64 characters of base64url's alphabet
  ([RFC 4648 §5](https://www.rfc-editor.org/rfc/rfc4648#section-5), spec 15.16).
- **A list that names one member twice**: JSON Schema's `uniqueItems` (JSON Schema Validation
  2020-12, §6.4.3) and a JSON reader's refusal of a member named twice (RFC 7493 §2.3) treat a
  duplicate as an error. Spec 9.12 refuses a procedure outside its ranges as a side builds it.
- **The Compose Specification's interpolation**, `${VAR:-default}` and `${VAR:?error}`.
  RabbitMQ's definitions imported at boot, a password hashed by `rabbit_password_hashing_sha256`;
  Mosquitto's `mosquitto_passwd -b`, whose `$7$` line its dynamic security plugin takes as a
  client's `encoded_password`, and that plugin's roles and default access (Mosquitto's dynamic
  security documentation).
- **gitattributes(5)**'s `text eol=lf`, which holds whatever `core.autocrlf` is.
- **Yarn's `npmMinimalAgeGate`**, `3d` in every `.yarnrc.yml` of the repository.

**The name.** The module makes and joins transports, registers resolvers and connects clients, in
one process. A service mesh, as CNCF's glossary gives it, discovers, routes and secures traffic
between services: the network of Bead's own, "nodes that route envelopes between them, find each
other", which [0021](0021-a-broker-is-a-transport-and-bead-is-never-a-network.md) says Bead never
is. The module is the **wiring**: `createWiring`, `BeadWiring<TData>`, `Wiring`.

### The options weighed

- **An interactive form.** The wrappers run with no terminal.
- **One project holding an output for every language.** A service is one language at its folder's
  root, and a second language is a second folder.
- **An empty resolver answering its result's default.** It fails open, and a `legacyRequired`
  field ([0042](0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md))
  has no default.
- **A C# `partial class`** (CS8795). Neither TypeScript nor Rust has its counterpart
  ([0047](0047-every-side-shows-one-public-surface.md)).
- **`mod.rs`.** The Rust side denies it (`mod_module_files`).
- **A contract fetched by the wrappers from a git commit.** It is a second git path on the host in
  two wrappers, and a submodule already pins the commit.
- **A `contract-lock.json`.** Nothing reads it.
- **A `.env` reader in C# and Rust.** No standard defines the format, and init adds no library.
- **A salted hash committed beside an ignored password.** A second clone holds one and not the
  other.
- **`global.json` and `rust-toolchain.toml` in the project.** They pin the maker's tools on the
  user.
- **Staging under `/tmp`**: `EXDEV` from the image's tmpfs.
- **Node's global `WebSocket` and `fetch` for a TypeScript client.** They take no TLS and no
  credential, and ask the resolver for a localhost name
  ([0054](0054-a-client-connects-the-loopbacks-names-to-the-loopback-itself-through-no-resolver-and-no-proxy.md)).
- **Cargo's `[patch]` for CI's Rust.** Cargo resolves the original tag first, which does not exist
  on a release branch before its tag.
- **ACTS or PICT in CI.** A check over committed rows holds the covering property with no new tool.
- **A stop that awaits each part in turn.** A part that refuses leaves the others running: a broker
  client is no longer open after a link loss or a failed start, and its disconnect is refused.
- **`AsyncDisposableStack` on the TypeScript side.** It throws a `SuppressedError` chain, which C#
  and Rust cannot give, where "the first error" is one behaviour on three sides; and it disposes in
  reverse order of adoption, where the wiring's order is written out.
- **A C# `DisposeAsync` that swallows.** TypeScript's `[Symbol.asyncDispose]` is its `stop` and
  rejects, so C#'s `DisposeAsync` calls `Stop`, one behaviour. An application that wants the
  stop's error calls `Stop`.
- **RabbitMQ's users made at start by `rabbitmqctl`.** The users exist only after port 5672
  listens, it needs `gosu`, an import of the topology before the topic permissions, a deletion of
  `guest`, a marker file and a trap, and its grants and names are literals, so `.env` is not the
  one source.
- **A git-ignored `definitions.json`.** A second ignored file that must agree with `.env`, written
  again by a tool at each change of a password or a user.
- **`RABBITMQ_DEFAULT_USER` and `_PASS`.** One user, and no topic permissions, where spec 15.38
  needs a user a side and topic permissions.
- **Main that reads no `_USER` and `_NAME`, init writing each value twice.** A value held in two
  files that must agree.
- **A broker user per project alone, `server` and `client`.** Two services on one broker would take
  each other over.
- **Spec 15.14's list rule for the configuration's refusals.** It orders a runtime's join, so that
  three implementations refuse alike; beadc's configuration is one implementation, and refuses in
  reading order everywhere.
- **`WIRING_GATEWAY_UNSERVED`.** A client-only output with `gateway` writes the HTTP client, a
  valid output.
- **A kind a target cannot wire as a configuration refusal.** What a target writes is generate's
  diagnostic family, `FEATURE_UNGENERATED`'s.
- **`WIRING_KEY_RESERVED`.** The nested addresses remove the collision by construction.
- **Default broker names by key position.** They depend on the order of the keys and on the side
  whose key comes first, and nothing init writes produces them.
- **A generated `BeadWiringClientOverBroker`.** A third copy of the same class, public in every
  project, where [0047](0047-every-side-shows-one-public-surface.md) calls for the runtime's class,
  as TypeScript and Rust have.
- **The wiring's own check of a name given twice.** The runtime's refusal reaches the wiring, and
  hand-written code, on three sides.
- **A `run` on the wiring**, which starts, calls, stops on a signal and closes. A process's signals are
  the application's: one that serves two wirings, or runs under a host with its own shutdown, cannot
  have the wiring take them.
- **A wiring's report as the line alone.** A structured log needs the error, its code and the
  connection, so its application would write every listener again.
- **The line, then a record, as two parameters.** A C# or a Rust lambda names the second to ignore it,
  and `report: console.error` prints the record too.
- **The error, then the connection's handle.** It names no part and gives a refusal no place.
- **A record and its listeners written into each wiring.** The same logic would stand in every project,
  and an application of two wirings would have two record types.
- **One function over every part, `reportOf(parts, report)`.** It has one shape on the TypeScript side
  alone: a C# client's transport declares its `Error` on its own class, and a Rust one is heard through
  a trait.
- **A wiring that listens to each server participant as its stop closes the server.** Listening once the
  whole server closed loses what is reported while a slow transport still closes. Listening as the broker's
  transport closes asks its dispose from the wiring, on the C# and Rust sides before the server's router
  let go of what it holds, which the server's own dispose waits for. A server made by hand would lose the
  report still.
- **A guard of its own around `report`.** It would hide an application's error that every other
  listener's throw tells.
- **A wiring that writes on the console when it is given no `report`.** Where a program's output goes is
  the application's, and one that listens to a part itself would see it twice.
- **A `report` the wiring requires.** On the C# and Rust sides an options record takes two required
  members at most, and `Services` and `Transports` are those two.
- **A second signal that cuts the stop short.** The C# main would need a count in its handler and the
  Rust one a second wait, where the wiring's stop is bounded. One behaviour on the three sides weighs
  more.
- **C#'s `await using`, and TypeScript's with its own error, as the form of a failed run.** A dispose
  that throws replaces the run's error on the C# side, and a `SuppressedError`'s message names no reason.
- **A setting by which an application keeps the platform's lifetime on Bead's C# host.** The host is
  Bead's own, and no application sees it.
- **A host or a broker's name that is no Unicode text refused in the Rust main by a line of its own.**
  Node and .NET give the program U+FFFD in its place, so the connect fails on that name, which its error
  says.
- **A `beadc.yaml` a language beside one `.proto`.** A root outside the folder that holds the file is
  refused, since the image sees one folder.

## Decision

### Two levels, by their flags

```text
beadc init <name>                                  # a contract
beadc init <name> --language typescript|csharp|rust
           [--server <kind>[,<kind>]…] [--client <kind>[,<kind>]…] [--gateway]
           [--layout file|procedure] [--contract <folder>] [--procedure <selector>]…
```

A `<kind>` is `websocket`, `http`, `mqtt` or `amqp`. `--gateway` puts a gateway beside the server,
on the in-memory transport.

**Without `--language`, init writes a contract**: a `beadc.yaml` holding `init: { beadc, name }`,
`contract: { version: 0.1.0 }`, `source` and `blueprint`, and no outputs; the `.proto` under
`proto/`, `buf.yaml`, the editor's copy of the options and the wrappers; and the contract's git
lines. `check` and `blueprint` pass on it.

**With `--language`, init writes one service** in one language, at the folder's root, that
compiles, starts and answers. A service needs `--server`, `--client` or both. `--layout` defaults to
`file`. `--procedure` takes
[0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)'s
selector, `Service/procedure` or `Service/*`, repeated, and sets the server's `procedures` and the
client's alike; without it, every procedure is selected. `--language` is given once: a second is
refused, "a service has one language; init the other in a folder of its own". `--contract
<folder>` names a folder under this one whose `beadc.yaml` holds `contract.version`; without it,
the contract is the folder's own, under `proto/`. There is no interactive form.

**Every refusal exits 2 before any write**: each of the builder's, an unknown kind, a kind its
language's target does not wire, naming `WIRING_UNGENERATED` and the row of `docs/support.md`, a
`--gateway` with no `--server`, a name past 57 characters, a `--contract` outside the folder,
naming the image's mount as `generate` does, a `--contract` folder whose `beadc.yaml` holds no
`contract.version`, a selector that matches nothing (`SELECTOR_UNMATCHED`), and a contract `check`
refuses.

### `beadc.yaml`

A service's file, its contract a folder under it:

```yaml
version: 1
init:
  beadc: 0.18.0 # the beadc whose templates wrote this folder's files
  name: station
  layout: file
source:
  proto: [contract/proto]
  contract: { path: contract, version: 1.2.0 } # the contract this service takes, at this version
blueprint: gen/station.blueprint.json
outputs:
  - language: typescript
    out: generated
    importExtension: ts
    server:
      procedures: { include: [Station/*] }
      transports:
        webSocket: { kind: websocket }
    client:
      procedures: { include: [Station/*] }
      transports:
        webSocket: { kind: websocket }
    wiring: {}
clean: true
```

- **`init`** holds the choices: `beadc`, a version; `name`, a proto package's part; and, for a
  service alone, `layout`, `file` or `procedure`. `init.beadc` keeps the first init's version,
  which dates `main`, the one file init never writes again. A later init from another beadc prints
  `this project's files are beadc <v>'s templates; this is <w>`.
- **`contract.version`** is SemVer 2.0.0, and only the contract's owner writes it. A service whose
  contract is its own holds `contract: { version }` itself, and no `source.contract`.
- **`source.contract`** holds `path`, a folder under this one, and `version`, the exact version
  this service takes. `check`, `blueprint` and `generate` read `<path>/beadc.yaml` and refuse, exit
  2, a `contract.version` that differs, naming both (`CONTRACT_VERSION_DIFFERS`), and a
  `source.proto` root outside `path` (`CONTRACT_ROOT_OUTSIDE`). It is a file read, so it holds in
  the image, and for a copy or a subtree as for a submodule.
- **A transport's `kind`** is `websocket`, `http`, `mqtt` or `amqp`. It is optional, and required
  on an output with `wiring` (`WIRING_KIND_MISSING`). A server's entry reads `{ procedures, kind }`.
- **`client.transports`** maps each key to `{ kind }` alone.
- **`wiring: {}`** is allowed on each output of a file, and beadc writes a wiring for each that has it.
  Under it, two server keys of `websocket`, or two of `http`, are refused
  (`WIRING_KIND_TWICE`): one join takes one transport of a type (spec 15.14). Several keys of
  `mqtt`, or of `amqp`, are one broker transport, each key one of its names.
- **The configuration refuses in the order it reads `beadc.yaml`**, at the first refusal, as it
  does for every other key: each output in order, then its `server` transports and its `client`
  transports in the file's order. A `gateway` on an output with no server is no refusal: the wiring
  then holds no gateway, and generate still writes the route table, the OpenAPI document and the
  `<Service>HttpClient`. Init keeps its own refusal, `--gateway serves a server`.
- **Each target declares the kinds it wires**, a set beside its `features` and `http`: TypeScript
  and C# `websocket`, `http`, `mqtt` and `amqp`; Rust `websocket`, `http` and `mqtt`. Generate
  reports a key whose kind its output's target does not wire as `WIRING_UNGENERATED`, an error of
  `FEATURE_UNGENERATED`'s family placed at the key, whose message names `docs/support.md`. Init's
  refusal of the same choice reads the same sets, and names the same code and row.
- **`init.name` is at most 57 characters**, so each token derived from it, `<init.name>-server` and
  `<init.name>-client` among them, fits spec 15.16's 64.

### The contract: its path, its version, its commit and its content

- **Its path.** `source.contract.path` names a folder under the service: a submodule (`git
  submodule add <url> contract`), a subtree or a copy. beadc reads files alone.
- **Its version.** `source.contract.version` against the contract's own `contract.version`, held
  by every command.
- **Its commit.** Where the folder is a submodule, its gitlink pins it (gitsubmodules(7)).
  `BEADC-TODO.md` gives `git submodule add <url> contract`, `git -C contract checkout v<version>`,
  and CI's `git submodule status`, which a `+` or a `-` fails.
- **Its content.** The committed blueprint, which `generate --check` holds.

### What init writes

Init plans its files from the choices and the contract's blueprint, generates, then moves every file
into place, all or nothing. The blueprint goes under `gen/`, and beadc's code under `generated/`,
`src/generated/` in Rust.

| File                                | TypeScript                                                                                                                            | C#                                                                                                                                                                         | Rust                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| manifest                            | `package.json`: `type: module`; `start: node --env-file-if-exists=.env src/main.ts`; `check: tsc --noEmit`; `engines.node: >=24.9`    | `<Name>.csproj`: `net10.0`, `Nullable`, `ImplicitUsings`, `TreatWarningsAsErrors`; `nuget.config`: `bead-release/`, with `packageSourceMapping` `FrancisDesjardins.Bead.*` | `Cargo.toml`: edition 2024, `rust-version = "1.99.1"`, no `[lints]` table                  |
| toolchain pin                       | none                                                                                                                                  | none, no `global.json`                                                                                                                                                     | none, no `rust-toolchain.toml`                                                             |
| compiler settings                   | `tsconfig.json`: Node's own, `module: nodenext`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `noEmit` | in the `.csproj`                                                                                                                                                           | in `Cargo.toml`                                                                            |
| main, written once                  | `src/main.ts`                                                                                                                         | `Program.cs`                                                                                                                                                               | `src/main.rs`                                                                              |
| dependencies, the application's own | `src/dependencies.ts`                                                                                                                 | `Dependencies.cs`                                                                                                                                                          | `src/dependencies.rs`                                                                      |
| resolvers, `file`                   | `src/resolvers.ts`                                                                                                                    | `Resolvers.cs`                                                                                                                                                             | `src/resolvers.rs`                                                                         |
| resolvers, `procedure`              | `src/resolvers/<service>.ts`, `src/resolvers/<service>/<procedure>.ts`                                                                | `Resolvers/<Service>ResolversOf.cs`, `Resolvers/<Service>/<Procedure>.cs`                                                                                                  | `src/resolvers.rs`, `src/resolvers/<service>.rs`, `src/resolvers/<service>/<procedure>.rs` |
| command resolvers                   | `src/commands.ts`, or a folder as above                                                                                               | `Commands.cs`, or a folder as above                                                                                                                                        | `src/commands.rs`, or a folder as above                                                    |
| calls                               | `src/calls.ts`                                                                                                                        | `Calls.cs`, `Lines.cs`                                                                                                                                                     | `src/calls.rs`                                                                             |
| git lines                           | `node_modules/`, `bead-release/`, `.beadc/`, `.env`                                                                                   | `bin/`, `obj/`, `bead-release/`, `.beadc/`, `.env`                                                                                                                         | `/target/`, `.beadc/`, `.env`                                                              |
| `BEADC-TODO.md`                     | written and printed, git-ignored                                                                                                      | the same                                                                                                                                                                   | the same                                                                                   |

**Each dependency is the least the choices need**, at the floor its side states, which
`tools/check-examples.mjs` holds to that side's manifest. A TypeScript peer's floor is the version
the side's own tests run, held by the same tool:

| Choice             | TypeScript                                                                                                                                                               | C#                                                                                      | Rust                                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| always             | `@francisdesjardins/bead`: `file:bead-release/francisdesjardins-bead-<v>.tgz`; dev: `typescript` `^7.0.2`, the side's `typescript-7` alias, and `@types/node` `^24.19.5` | `Bead.Core` through the transport packages, `Version="<v>"`                             | `bead`, `package = "francisdesjardins-bead"`, by git at `tag = "v<v>"`; `tokio = { version = "1", features = ["macros", "rt-multi-thread", "signal"] }` |
| a `proto` binding  | `@bufbuild/protobuf` `^2.17.0`, the side's peer                                                                                                                          | `Bead.Protobuf`; `Google.Protobuf` at `protoc.json`'s floor                             | `bead-protobuf`, by git at the tag; `buffa` and `buffa-descriptor` at `protoc-gen-buffa.json`'s pin                                                     |
| `websocket` server | `ws` `^8.23.4`, a peer, and `@types/ws` `^8.18.2`, the side's devDependency                                                                                              | `Bead.Transport.WebSockets`                                                             | the feature `websocket`                                                                                                                                 |
| `websocket` client | `ws` and `@types/ws`, as the server; `main` hands `ws` as the transport's `WebSocket`                                                                                    | `Bead.Transport.WebSockets`                                                             | the feature `websocket`                                                                                                                                 |
| `http` server      | none: `node:http`                                                                                                                                                        | `Bead.Transport.Http`, which brings the `FrameworkReference` `Microsoft.AspNetCore.App` | the feature `http`                                                                                                                                      |
| `http` client      | `undici` `^8.14.1`, a peer                                                                                                                                               | `Bead.Transport.Http`                                                                   | the feature `http`                                                                                                                                      |
| `mqtt`             | `mqtt` `^5.18.1`, a peer                                                                                                                                                 | `Bead.Transport.Mqtt`                                                                   | the feature `mqtt`                                                                                                                                      |
| `amqp`             | `rhea` `^3.0.5`, a peer                                                                                                                                                  | `Bead.Transport.Amqp`                                                                   | none: `WIRING_UNGENERATED`                                                                                                                              |
| `--gateway`        | `@bufbuild/protobuf` `^2.17.0`                                                                                                                                           | `Bead.Transcoding.Http`                                                                 | the feature `gateway`; `bead-protobuf`'s `transcoding`                                                                                                  |

`<v>` is the running beadc's version. There is no framework, CLI library, DI container or logger.

**A consumer gets Bead the release's way**: the release's TypeScript tarball, or its `.nupkg`s,
downloaded into `bead-release/` and checked by the release's `SHA256SUMS`, which shows a download
whole, not who made it. Installing Bead's "Check the release's archives" checks who made them
([0061](0061-the-libraries-are-attached-to-each-github-release-summed-and-attested-and-rust-is-taken-by-its-tag.md)).
Rust comes by its git tag. `BEADC-TODO.md` gives the lines: the sums' check, the line that loads
`.env` under PowerShell and under sh, and "commit `package-lock.json` / `Cargo.lock`". It names
that check for who made the archives.

**A resolver that is not written yet fails its call.** TypeScript throws
`new Error('TODO: answer <procedure>')`, C# throws `new NotImplementedException("TODO: answer
<procedure>")`, and Rust returns `Err(ResolverError::other("TODO: answer <procedure>"))`, never
`todo!()`. Spec 9.0 and 9.5 then answer `PROCEDURE_FAILED`, with no detail, and report the error,
which `main` prints. A command's resolver and a procedure that notifies are written the same way,
the latter's comment naming the service's notifier (`notify.countDown`, `Notify.CountDown`,
`notify().count_down`) and the helpers that name a connection. **A hook** refuses every call with the detail `the hook <name> is not
written yet`. **Init's own contract** is the one exception: its `Echo` is written whole, answering
its request's text, so a call crosses a result's encode and decode.

**The calls** make each request, and each procedure that notifies, once, with its request's
default, and print what each answered, a failure among them. On init's own contract, `Echo` is
sent the text `bead` instead, so its answer shows the text crossed both ways. They then register
each notification and print each one until the client stops.

**Main** runs the same steps on every side:

1. It reads each deployment's decision from the environment, with a loopback default, and reads no
   `.env` itself. `<KEY>` is the transport's key in upper snake case: `webSocket` gives
   `WEB_SOCKET`. `<KIND>` is `MQTT` or `AMQP`. Init writes one key a kind, `webSocket`, `http`,
   `mqtt` and `amqp`, so its broker key's `<KEY>` is its `<KIND>`. A port, from 1 to 65535, is
   written in digits alone. Any other value ends the program on `<variable> is a port, from 1 to 65535`,
   and only an absent variable gives the default. The Rust main reads a value that is no Unicode text as
   Node and .NET do, with U+FFFD in it, and never takes it for absent.

   | Variable                                                     | Read by       | For                                                                            | Default                                                                        |
   | ------------------------------------------------------------ | ------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
   | `BEAD_<KEY>_LISTEN_HOST`, `BEAD_<KEY>_LISTEN_PORT`           | main          | a `websocket` or `http` server key                                             | `127.0.0.1`; `8411` websocket, `8412` http, never 0                            |
   | `BEAD_GATEWAY_LISTEN_HOST`, `BEAD_GATEWAY_LISTEN_PORT`       | main          | the gateway                                                                    | `127.0.0.1`, `8413`                                                            |
   | `BEAD_<KEY>_HOST`, `BEAD_<KEY>_PORT`                         | main          | a `websocket` or `http` client key                                             | `127.0.0.1`, its kind's listening default                                      |
   | `BEAD_<KEY>_NAME`                                            | main, compose | a broker key's name, both sides                                                | `init.name`                                                                    |
   | `BEAD_<KIND>_BROKER`                                         | main          | a broker kind, both sides                                                      | `mqtt://127.0.0.1:1883`, `amqp://127.0.0.1:5672`                               |
   | `BEAD_<KIND>_SERVER_USER`, `BEAD_<KIND>_CLIENT_USER`         | main, compose | a kind's link, a side each: its id (spec 15.16)                                | `<init.name>-server`, `<init.name>-client`                                     |
   | `BEAD_<KIND>_SERVER_PASSWORD`, `BEAD_<KIND>_CLIENT_PASSWORD` | main, compose | the same                                                                       | none: main refuses to start without it, naming it; compose refuses by `${…:?}` |
   | `BEAD_<KIND>_MORE_SERVERS`, `BEAD_<KIND>_MORE_CLIENTS`       | compose alone | another process's users on this broker: `user:password` pairs, space-separated | empty                                                                          |

   A service of both sides gets defaults that meet, so after init one process calls its own server.
   **One user, so one id, a process and side**: two links of one id take each other over (spec
   15.21). Defaults per project keep two services apart on one broker; two processes of one
   project, or two projects of one `init.name`, set their users apart in `.env`. `BEADC-TODO.md`
   gives a split's lines: one broker, the other process's user added to its `.env` by
   `BEAD_<KIND>_MORE_CLIENTS` (or `_MORE_SERVERS`), and that process's `BEAD_<KIND>_CLIENT_USER`
   and `BEAD_<KEY>_NAME` set in its own `.env`. A key added by hand takes its name from the
   variable main gives it, and that name joins the broker's names in `compose.yaml`
   (`BEAD_BROKER_NAMES`), by a line `BEADC-TODO.md` gives.

2. It calls `createWiring`, each service's dependencies made inside that service's `server`,
   gives it the one `report` that prints each line on stderr and, where it serves, hears `SIGINT` and
   `SIGTERM`. It then calls `start` and prints each address.
3. On the client side, it runs the calls.
4. A main that serves ends on the first of two things: a signal, or the failure of its start with its
   calls. On a signal, it stops the wiring and exits 0. On a failure, it stops the wiring too, so a peer
   already connected sees its connection close, then prints why the run failed and exits 1. Where the
   stop fails as well, the run's own error is the one printed. A client alone hears no signal, and ends
   once its calls are made, by the same stop.
   - TypeScript: `await using wiring = createWiring(…)`, then
     `await Promise.race([serving(), stopping])`, the signals taken by `process.on`. The `catch` prints
     `error.suppressed` of a `SuppressedError`, which is the run's error.
   - C#: `var ended = await Task.WhenAny(Serve(), stopping.Task)`, the signals by
     `PosixSignalRegistration`, then `var stopped = wiring.Stop()`, `await Task.WhenAny(stopped)`,
     `await ended` and `await stopped`.
   - Rust: `let ended = tokio::select!` over the signals and `serving(&wiring)`, then
     `let closed = wiring.stop().await`, `ended?` and `closed?`. The signals are `SIGINT` and `SIGTERM`
     of `tokio::signal::unix` under `#[cfg(unix)]`, and `tokio::signal::windows::ctrl_c()` elsewhere.

   A second signal changes nothing while the wiring stops. That stop takes 5 s at most for a silent
   peer, and 10 s at most where the server and the client each have one.

   A signal may come while a name is being looked up, since the hosts come from the environment. The
   thread that waits for the resolver outlives the wiring's stop. C# ends at once. Rust's `main` keeps
   what `run` gave, calls `runtime.shutdown_background()`, then prints and exits. Node cannot exit
   before that thread, so the TypeScript main takes its listeners of both signals off once the wiring
   has stopped, and a second signal ends the process by its default action. The difference is a
   platform row of [`docs/support.md`](../support.md).

   The signals are the program's to hear: a C# server or gateway of Bead builds its host with a lifetime
   that takes none.

### A broker's files

Init writes these for a service that holds `mqtt` or `amqp` on either side. Its broker grants the
sides the service holds: a server-only service's takes no `BEAD_BROKER_CLIENTS` but its
`_MORE_CLIENTS`, and a client-only service's no `BEAD_BROKER_SERVERS` but its `_MORE_SERVERS`. A
client-only service in a split points at the server's broker instead, by `BEADC-TODO.md`'s lines.
Each start script takes an empty list.

- **`compose.yaml`**: one service a kind chosen.
  - `mqtt`: Mosquitto, by the digest `tools/mqtt-broker.mjs` pins; `amqp`: RabbitMQ, by the digest
    `tools/amqp-broker.mjs` pins, with a `tmpfs` for its data.
  - Each publishes on `127.0.0.1` alone, at its kind's default port, and runs
    `entrypoint: ["sh", "/bead/start.sh"]`.
  - Each takes three variables, built from main's by Compose's interpolation, main's defaults
    written in: `BEAD_BROKER_SERVERS`,
    `${BEAD_<KIND>_SERVER_USER:-<init.name>-server}:${BEAD_<KIND>_SERVER_PASSWORD:?…} ${BEAD_<KIND>_MORE_SERVERS:-}`;
    `BEAD_BROKER_CLIENTS`, the same for the client; and `BEAD_BROKER_NAMES`,
    `${BEAD_<KEY>_NAME:-<init.name>}`.
  - Mosquitto's healthcheck is `["CMD", "nc", "-z", "127.0.0.1", "1883"]`, every 2 s, and
    RabbitMQ's `["CMD", "bash", "-c", "</dev/tcp/127.0.0.1/5672"]`. Each broker reads its users
    before it listens, so a port that listens is a broker that authenticates. A healthcheck runs as
    root, so it runs none of RabbitMQ's own commands: one that came ahead of the server would make
    the Erlang cookie its own, and the server, which could not read it, would exit.
- **`broker/mosquitto.conf`** and **`broker/mosquitto-start.sh`**. The script runs before
  Mosquitto starts. It checks each user and name as a token, hashes each password by
  `mosquitto_passwd -b`, and writes the dynamic security plugin's file, spec 15.31's access
  control: its four default accesses written out, the roles `participant`, `server` and `client`,
  and no admin user. It gives the file to `mosquitto` at `0600`, then `exec`s `mosquitto`.

  The plugin grants a SUBSCRIBE only when its filter falls within a role's ACL topic, `%u` read as
  the user's name, so a link reads what its grants cover. The plugin's file is written as Mosquitto
  2.1.2's source reads it. Two of its keys are named by no page of Mosquitto's documentation:
  `defaultACLAccess` as an object of booleans (`plugins/dynamic-security/config.c:38-44`), and a
  client's `encoded_password` (`clients.c:156-163`). The image's digest holds that version. A later
  image that read them another way fails a check: every link's CONNACK holds `encoded_password`.
  `check-init`'s refusal step and the fixture's readiness check hold `subscribe` false: read as
  true, every filter is granted. `check-init`'s runs and the MQTT 5 cases hold
  `publishClientReceive` true, since a server would receive no OPEN. No check tells
  `publishClientSend` false or `unsubscribe` true from a misread; each is also the plugin's
  documented default. The documented way creates an admin with `mosquitto_ctrl dynsec init`, then
  sends every role to the running broker on `$CONTROL/dynamic-security/v1`. That leaves the
  healthcheck passing on a listening port before the grants exist, and an admin able to change
  every grant while the broker runs. From 2.1 the plugin writes a default file with a client
  granted `#` when none exists, so the script writes its own before the broker starts. Init's
  servers serve each name ungrouped. A name served in a group relies on the refusal at the
  SUBSCRIBE, since a member that may subscribe but not read would drop its share of the OPENs.

- **`broker/rabbitmq.conf`** and **`broker/rabbitmq-start.sh`**. The script runs before RabbitMQ
  boots. It checks each user and name as a token, then writes `/tmp/bead/definitions.json`: each
  user, its password salted and hashed by `rabbit_password_hashing_sha256` with the image's
  `openssl`; spec 15.38's permissions and topic permissions, each dot written `[.]`; and the `bead`
  exchange, each name's queue and its binding. It then `exec`s the image's `docker-entrypoint.sh
  rabbitmq-server`. `rabbitmq.conf` imports the definitions at boot, so the image seeds no `guest`
  user.
- **The scripts** are the same text for every project, and are LF: `.gitattributes` holds
  `broker/*.sh text eol=lf`, beside `beadc.sh`'s line. A name or a user that is no token stops the
  container with exit 2, so `up --wait` fails.
- **`.env`**, git-ignored, holds each password init draws: 18 random bytes in base64url, so no `:`
  and no space. **`.env.example`** names every variable without a value, the `_MORE_` lines
  commented.
- **The secret's one source is `.env`**, for both brokers and main. A second clone, a changed user,
  name or password, or another process's user is an edit of `.env`, then
  `docker compose up -d --force-recreate --wait`.

### The layouts

**A resolver is a function of the application's dependencies, then of what its service sends**, the
service's `<Name>Outbound`, or its client class for a command
([0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)).
Every layout writes the dependencies' type in a file of the application's own, empty: a client, a
database or a store is added there. A service's options, its hooks among them, are a function of the
dependencies too: `helloServerOptionsOf`, `HelloResolversOf.ServerOptions`, `server_options`.

- **TypeScript, `procedure`**: a procedure's file makes the definer it uses and writes no type:
  `export const sayHello = helloDefiners<IDependencies>().sayHello(({ weather }) => …)`. The index,
  `src/resolvers/hello.ts`, is `helloResolversOf = (dependencies: IDependencies, hello:
  HelloOutbound): HelloResolvers`, whose return type refuses a procedure left out.
- **TypeScript, `file`**: `helloResolversOf(dependencies, hello)` gives its record inline. Its
  return type types each resolver, so this layout uses no definer.
- **C#: a record of `required` delegates**, `<Service>Resolvers`. In the `procedure` layout, each
  procedure is a static class with `Of(Dependencies dependencies, HelloOutbound hello)`, and the
  index is `Resolvers/HelloResolversOf.cs`.
- **Rust: `src/resolvers.rs` beside `src/resolvers/`**, never `mod.rs`. Each procedure is an
  `async fn answer(given: Given, call: ResolverCall<…>) -> Result<(), ResolverError>`, whose body
  alone is the developer's. `Given` holds the dependencies and the service's outbound, and
  `resolver_of(&given, say_hello::answer)` makes the callback.

A folder named for a service holds its procedures' files alone. The index sits beside it, so an rpc
named `Index` does not take its file. A TypeScript procedure whose constant would be the service's
definers, `helloDefiners`, `dependencies`, the service's own name or one of the index's functions takes
a trailing `_`, as a reserved word does.

### What generate adds

**The records**, one per service an output selects, beside `<Name>Admissions`:

- **`<Name>Resolvers`**, where the server class holds a request or a procedure that notifies. On
  the TypeScript side, `ServiceResolvers<typeof <Name>Procedures>`. On the C# side, a sealed class
  with one `required` member a procedure, a `ServiceResolverCallback<TReq, TRes, TFailure>`, or a
  `ServiceNotificationResolverCallback<…>` for one that notifies. On the Rust side, a struct with
  one `pub` field a procedure, a `::bead::ResolverCallback<Req, Res>`; it is not
  `#[non_exhaustive]`, and its `Debug` names no callback.
- **`<Name>CommandResolvers`**, where the client class holds a command: on the TypeScript side
  `ServiceCommandResolvers<typeof <Name>Procedures>`, a type of the runtime's, each member the
  callback `on` takes; on the C# and Rust sides, as above, over the commands.

`on` takes the record whole, and stays for one resolver
([0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)).

**The wiring** is one file for an output with `wiring`, under beadc's header: `bead_wiring.ts` at
the output's root; `BeadWiring.cs` in the first service's namespace, beside `BeadServed.cs`; and
`bead_wiring.rs`, the module `bead_wiring`, which `mod.rs` mounts under `#[rustfmt::skip]`. In
order, it:

1. makes each socket server transport, `websocket` and `http`, by its kind's factory, passing the
   caller's options with `procedures` from `bead_served`;
2. makes each broker kind's links: on the server, one adapter and one participant from
   `brokers.<kind>.server`, and on the client another from `brokers.<kind>.client`; then one server
   transport a kind over the server link, its `names` each server key's `name` in key order, and
   its `proceduresByName` each of those names' `SERVED_PROCEDURES.<key>`;
3. joins the server transports, a broker kind's one transport as one (spec 15.14);
4. makes the server, asks each service, by its function of that server, for its options and the
   factory of its resolvers, makes its class of those options, hands the factory the class's
   `<Name>Outbound`, registers the record it gives by `on`, and offers the service;
5. where the output holds a gateway and a server, makes the gateway over the in-memory transport;
6. makes one client per client key, each service's client class over it, and registers the record of
   its command resolvers by `on`. A broker key's client is made over its kind's client link,
   and connects to `client.<key>.connect`, whose `server` is the name it calls.

Two broker keys given one name are refused by the runtime: a broker's server transport refuses a
name its names give twice, as it refuses one another server transport of its participant has
(spec 15.16). The wiring passes every key's name, so the refusal reaches `createWiring`,
`new BeadWiring` and `Wiring::new` with no check of its own.

**`start`** starts each socket server transport in key order; each broker kind's one server
transport in kind order, `mqtt` then `amqp`, whose start links its participant; the in-memory
transport, then the gateway over it; then each client in key order, a broker client's connect
linking its kind's client participant. Every client is connected by its own `connect`. It gives the addresses, nested as the options are:
`server`, each `websocket` or `http` server key's, where the output has one, and `gateway`, where
the wiring holds one. A wiring with neither gives nothing: TypeScript's `Promise<void>`, C#'s
`Task`, Rust's `Result<(), WiringStartError>`. A start that fails leaves what it started as it is,
and the caller stops the wiring.

**`stop`** disposes every part, whatever an earlier part did: each client in reverse key order,
each client participant in reverse kind order, the gateway, the server, which stops every joined
transport, and each server participant in reverse kind order. Once every part was asked, it gives
the first error any part gave: TypeScript rejects with it, C# rethrows it by
`ExceptionDispatchInfo`, and Rust returns the first `RouterError`, each client's, then the
gateway's, then the server's, its participants giving none. A client's dispose closes its
connection clean where it is open, then lets go: TypeScript's `[Symbol.asyncDispose]()`, C#'s
`DisposeAsync()`, and Rust's `dispose()`, of the `Client` or the facade
([0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md)). Never open, a client is let go and refuses nothing. The stop is final, since
it disposes the server: TypeScript's `[Symbol.asyncDispose]` is `stop`, and C#'s `DisposeAsync`
calls `Stop`. The wiring decides no port, host, TLS, credential, name or limit: each is an option.

Its options hold a record of services and a record of transports, both required, every member of
the transports required, and its keys under `server` and `client` alone. Where it serves, the
wiring also takes the server's options as the optional member `server`, less their clock on the
TypeScript side, and passes them to the server. Their limits bound the router alone: main sets
each socket transport's message, body, outbox and unsent bounds, the exchanges an HTTP connection
may hold waiting, and the gateway's limits, body bound and unsent bound beside them. HTTP carries no
transfer, so over HTTP the router takes a request and sends an answer whole up to its chunk alone, 1
MiB by default. To carry more over HTTP, main raises the chunk to the envelope's bound and the
window to twice the chunk, as the HTTP facade does, and sets every client of the wiring's other
transports alike (spec 12.2). A service takes one function of the server, `server`, which gives its
server class's options and a factory of its `<Name>Resolvers` over its `<Name>Outbound`; beside it,
a factory of its `<Name>CommandResolvers` over its client class where its client holds a command,
and its client's options. The function is called once the server is built, so the application makes
a service's dependencies in it once and whole, the server's sessions among them where a resolver
signs a caller in. What two services share, a database say, is made before the wiring. On the
TypeScript side, `createWiring<Data>(options: IWiringOptions<Data>): IWiring<Data>`, an
`AsyncDisposable` holding `server`, `services`, `clients`, `start` and `stop`. On the C# side, `new
BeadWiring<TData>(BeadWiringOptions<TData>)` holds `Server`, `Services`, `Clients`, `Start()`,
`Stop()` and `DisposeAsync()`. Its service and transport records are sealed classes of `required`
members. On the Rust side, `Wiring::new(&WiringOptions)`, which gives a `::bead::ProgrammerError`;
`start`, which gives a `WiringStartError`, `Start` a server transport's, the gateway's or the
in-memory transport's `RouterError`, or `Connect` a client's `TransportError`; and `stop`, which
gives a `RouterError`. `WiringOptions` is `#[non_exhaustive]`, made by `const fn new(services,
transports)`; a service's `server` is an
`Arc<dyn Fn(&bead::Server) -> WiringHelloOffer + Send + Sync>`, and its commands' factory an
`Arc<dyn Fn(&HelloClient) -> HelloCommandResolvers + Send + Sync>`; every option type taken by `&`
is `Clone`.

The records, by kind. `<Key>` is the key in PascalCase, and `?` marks an optional member: C#'s
nullable without `required`, TypeScript's optional property, Rust's plain field with its
`Default`. Rust's top-level `server` is `Option<ServerOptions>`, which `new` sets to `None`, and
the server's construction borrows the options given or a local default. `<Kind>` is `Mqtt` or `Amqp`, and the adapter's options are that kind's
(`IMqttBrokerAdapterOptions`, `MqttBrokerAdapterOptions`, and so on); AMQP 1.0's records are absent
on the Rust side.

| Record (where)                                     | TypeScript                                                                                                                                                                                                               | C#                                                                                                                                                         | Rust                                                                                                                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core server, `server`                              | `server?: Omit<IServerOptions, 'clock'>`                                                                                                                                                                                 | `Server?: Bead.ServerOptions`                                                                                                                              | `server: Option<bead::ServerOptions>`                                                                                                                                  |
| What a service offers, `services.<service>.server` | `(server) => { options: <Name>ServerOptions; resolvers: (service: <Name>Outbound) => <Name>Resolvers }`, inline                                                                                                          | `Func<IBeadServer<TData>, BeadWiring<Service>Offer>`, `BeadWiring<Service>Offer { Options; Resolvers: Func<<Name>Outbound, <Name>Resolvers> }`             | `Arc<dyn Fn(&bead::Server) -> Wiring<Service>Offer + Send + Sync>`, `Wiring<Service>Offer { options, resolvers: Box<dyn FnOnce(&<Name>Outbound) -> <Name>Resolvers> }` |
| WebSocket server, `server.<key>`                   | `{ transport?: Omit<IWebSocketTransportServerOptions, 'procedures'>; start: ITransportServerStartOptions }`                                                                                                              | `BeadWiringWebSocketServer { Transport; Start }`                                                                                                           | `WiringWebSocketServer { transport, start }`                                                                                                                           |
| WebSocket client, `client.<key>`                   | `{ client?: IWebSocketClientOptions; connect }`                                                                                                                                                                          | `BeadWiringWebSocketClient { Client?; Connect }`                                                                                                           | `WiringWebSocketClient { client, connect }`                                                                                                                            |
| HTTP server, `server.<key>`                        | `{ transport?: Omit<IHTTPTransportServerOptions, 'procedures'>; start: ITransportServerStartOptions }`                                                                                                                   | `BeadWiringHttpServer { Transport: HttpTransportServerOptions; Start }`                                                                                    | `WiringHttpServer { transport: HttpTransportServerOptions, start }`                                                                                                    |
| HTTP client, `client.<key>`                        | `{ client?: IHTTPClientOptions; connect: IHTTPTransportClientConnectOptions }`                                                                                                                                           | `BeadWiringHttpClient { Client?: BeadHttpClientOptions; Connect }`                                                                                         | `WiringHttpClient { client: HttpClientOptions, connect }`                                                                                                              |
| A broker key on the server, `server.<key>`         | `IWiringBrokerName { name: string }`                                                                                                                                                                                     | `BeadWiringBrokerName { Name }`                                                                                                                            | `WiringBrokerName { name: String }`                                                                                                                                    |
| A broker key on the client, `client.<key>`         | `IWiringBrokerClient { client?: IClientOptions; transport?: IBrokerTransportClientOptions; connect: IBrokerTransportClientConnectOptions }`                                                                              | `BeadWiringBrokerClient { Client?: ClientOptions; Transport?: BrokerTransportClientOptions; Connect }`                                                     | `WiringBrokerClient { client: ClientOptions, transport: BrokerTransportClientOptions, connect }`                                                                       |
| The broker kinds, `brokers`                        | `{ mqtt: { server; client }; amqp: { server; client } }`                                                                                                                                                                 | `BeadWiringBrokers { Mqtt: BeadWiringMqtt; Amqp: BeadWiringAmqp }`, each `{ Server; Client }`                                                              | `WiringBrokers { mqtt: WiringMqtt }`, `WiringMqtt { server, client }`                                                                                                  |
| A kind's server link, `brokers.<kind>.server`      | `IWiring<Kind>Server { adapter: I<Kind>BrokerAdapterOptions; participant?: Omit<IBrokerParticipantOptions, 'adapter'>; transport?: Omit<IBrokerTransportServerOptions, 'names' \| 'procedures' \| 'proceduresByName'> }` | `BeadWiring<Kind>Server { Adapter; Participant?: BrokerParticipantOptions; Transport?: Func<BrokerTransportServerOptions, BrokerTransportServerOptions> }` | `Wiring<Kind>Server { adapter, participant: BrokerParticipantOptions, transport: Option<WiringShape<BrokerTransportServerOptions>> }`                                  |
| A kind's client link, `brokers.<kind>.client`      | `IWiring<Kind>Client { adapter; participant?: Omit<IBrokerParticipantOptions, 'adapter'> }`                                                                                                                              | `BeadWiring<Kind>Client { Adapter; Participant? }`                                                                                                         | `Wiring<Kind>Client { adapter, participant }`                                                                                                                          |
| The gateway, `gateway`                             | `IWiringGateway { gateway: Omit<IHTTPGatewayOptions, 'document' \| 'problemTypes' \| 'routes' \| 'transport'>; start: IHTTPGatewayStartOptions }`                                                                        | `BeadWiringGateway { Gateway?: Func<HttpGatewayOptions, HttpGatewayOptions>; Start }`                                                                      | `WiringGateway { gateway: Option<WiringShape<HttpGatewayOptions>>, start }`                                                                                            |
| The addresses `start` gives                        | `IWiringAddresses { server: { <key>: ITransportServerAddress }; gateway: ITransportServerAddress }`                                                                                                                      | `BeadWiringAddresses { Server: BeadWiringServerAddresses { <Key> }; Gateway }`                                                                             | `WiringAddresses { server: WiringServerAddresses { <key> }, gateway }`                                                                                                 |
| A broker key's client, `clients.<key>`             | `{ client: IClient<BrokerTransportClient>; <service>: <Name>Client }`, inline, one per key                                                                                                                               | `BeadWiring<Key>Services { Client: Client<BrokerTransportClient>; <Service> }`                                                                             | `Wiring<Key>Services { client: Client<BrokerTransportClient>, <service> }`                                                                                             |
| The participants                                   | `participants: { <kind>: { server: IBrokerParticipant; client: IBrokerParticipant } }`                                                                                                                                   | `Participants: BeadWiringParticipants { <Kind>: BeadWiring<Kind>Participants { Server; Client } }`                                                         | `participants(): &WiringParticipants { <kind>: Wiring<Kind>Participants { server, client } }`                                                                          |
| The gateway, made                                  | `gateway: IHTTPGateway`                                                                                                                                                                                                  | `Gateway: HttpGateway`                                                                                                                                     | `gateway(): &HttpGateway`                                                                                                                                              |

- What a service offers is named `…Offer`: `…Server` would meet `WiringMqttServer` for a service
  `Mqtt`. The C# class takes no type parameter, since neither member reads `TData`. The Rust struct
  implements `Debug` by hand, naming no function.
- A TypeScript transport's options are optional there, since its server finds `node:http` or `ws`
  itself ([0047](0047-every-side-shows-one-public-surface.md)).
- C#'s and Rust's server options also carry the sessions' defaults (`Sessions`, `sessions`), which
  the TypeScript side builds through `IServerLayers.sessions` and the wiring does not reach. Rust's
  also carry its `runtime`.
- Rust's `WiringShape<Options>` is `Arc<dyn Fn(&Options) -> Options + Send + Sync>`, the options taken by `&` as
  every Rust function takes them. A record that holds one implements `Debug` by hand, naming no function.
- A server-only output's records are these without `client`, `brokers.<kind>.client` and
  `clients`, and a client-only output's without `server`, `brokers.<kind>.server`, `gateway`,
  `participants.<kind>.server`, `server` and the server.
- A broker kind's participants are a record of their own, which holds the sides that kind holds:
  one kind may be the server's alone where another is both sides'.

**Every member the wiring sets wins.** A shaping function, on the C# and Rust sides, is applied to
the options the wiring makes, and the wiring then sets its own members again over what it gives:
for a broker kind's server transport, `Names` and `ProceduresByName`, with `Procedures` set to
none; for the gateway, `Transport`, `Routes`, `Document` and `ProblemTypes`. C# writes
`shaped with { … }`, and Rust assigns the fields after the call. On the TypeScript side, `Omit`
takes none of them, and the wiring spreads main's options before its own.

**A transport added to `beadc.yaml` adds a required member**, so `main` stops compiling until it is
given (TS2741, CS9035, E0063).

**The reports.** The wiring takes an optional `report`, one function, which hears each report of each
part once, as a record of the library's: `IPartReport`, `PartReport` or `PartReport<'_>`. `line` is the whole of it on
one line, an error by the library's `errorLineOf`, `ErrorLine.Of` or `error_line_of`
([0060](0060-a-failures-detail-goes-into-its-errors-message-escaped-as-a-json-string-holds-it.md)).
`part` names what reports: `server`, its router's and its transport's reports; `gateway`; a client by its
key, `webSocket client`; a broker's client participant by its kind, `mqtt client participant`. A key holds
no space, so no two parts share a name. `error`, `connectionHandle` and `refusal` are what a structured log
takes apart, each there when the report has one, and the record is the same whatever the output serves. A
server's participant is no part of its own: its server's transport repeats each of its reports, and
only what a listener of its trace throws is heard on it alone (debugging 13.6). That transport repeats
them once it is disposed too, while no other server transport of the participant stands: the wiring's
stop disposes the server first, and the participant's own stop then reports the reconnection it ends
(spec 15.21).

The reports are the library's. `reporterOf(part, report)` gives a listener of a part's `error`, and
`attachReporter(server, report)` listens to a server's router and its transport: `Reporter.Of` and
`Reporter.Attach` on the C# side, `reporter_of` and `attach_reporter` on the Rust side. The wiring calls
them, a line a source, and a server made by hand takes them too. `report` is a listener as any other
([0023](0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md)): beside
any the application adds, called and never waited for (spec 9.0), what it throws on an error dropped, and
what it throws on a refusal told to it once more, with no connection. Without it the wiring writes nothing,
since where a program's output goes is the application's.

**The contract.** The wiring names `GENERATED_CODE_SUPPORTS_VERSION_14`,
`GeneratedCode.SupportsVersion14` or `bead::GENERATED_CODE_SUPPORTS_VERSION_14`, for the library's reports.
It covers 12, by which a broker key's client, typed by its transport, connects through itself
([0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)).
It calls the transports' factories and option types, the TypeScript one with neither `createServer`
nor `WebSocketServer`, a participant's `client` and `server` and, on the C# and Rust sides,
`JoinedTransportServer`; the Rust one's stop gathers each client's failure
([0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md)).

**Owned kinds and `clean`.** The three wiring files join the files beadc owns: read by their header,
taken out under `clean`, and refused where there is no header
([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)).

**Names a target reserves**, for every contract, `wiring` or not: on the C# side, a type whose name
starts with `BeadWiring` in the namespace `BeadWiring.cs` is written in, and `<Name>Resolvers`,
`<Name>CommandResolvers` and `<Name>Outbound` in a service's namespace; on the TypeScript and Rust
sides, each target's rule for a name it prints holds `<Name>CommandResolvers` and `<Name>Outbound` as
it holds `<Name>Resolvers`.

### A second init

Init reads the choices, `init`, `contract` and the output that holds `wiring`, and never which
files are there.

| Case                                                          | What init does                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the same choices, or a subset                                 | writes nothing, prints `nothing to add`, exit 0                                                                                                                                                                                                                                                    |
| a contract's folder, `init` with no outputs, and `--language` | adds the service, its contract the folder's own                                                                                                                                                                                                                                                    |
| one more side, transport, gateway or selector                 | adds its files alone: each file the choices plan that the held ones did not, each password `.env` lacks, and the choice in `beadc.yaml`, every line it held kept; a file both plan is the project's, written over by no init, and `BEADC-TODO.md` gives the lines the choice adds to it, as a diff |
| a contrary name, language, layout or contract                 | refuses, exit 2, naming each difference: `init.layout is file; --layout procedure differs`                                                                                                                                                                                                         |
| a `beadc.yaml` whose outputs hold several wirings             | refuses, exit 2, before anything is written: init adds to a folder that holds one                                                                                                                                                                                                                  |
| a planned file that is there and is not beadc's own           | refuses, exit 2, naming it                                                                                                                                                                                                                                                                         |
| a procedure the contract gained since                         | no file: the compiler names its missing member                                                                                                                                                                                                                                                     |
| a choice absent from the command line                         | no removal; removing is an edit of `beadc.yaml`                                                                                                                                                                                                                                                    |
| a `beadc.yaml` with no `init`                                 | refused, exit 2: "beadc.yaml holds no init choices: init writes into a folder it made", as `cargo init` refuses                                                                                                                                                                                    |

A main an earlier beadc than 0.22.0 wrote listens to each part itself and gives its wiring no `report`, so
a client or a gateway added to it would report nowhere, where main's listeners of the server hear an
added server transport. The lines a second init gives come from two mains of its own
beadc, which both hold the `report`. `BEADC-TODO.md` therefore says, where `init.beadc` is earlier, to give the
wiring a `report` if main gives none, and to take main's own listeners out, since both tell each report twice.

### All or nothing

1. Init sweeps each `.beadc/init-<id>/` whose run is gone, as a work area is swept.
2. It plans every path, its own and generate's, in memory.
3. It refuses a planned path that exists, except `beadc.yaml`, rewritten through `yaml`'s
   `Document`, its comments and order kept; `BEADC-TODO.md`; the git files, appended; and a file
   under beadc's header in an output's folder, which generate owns.
4. It writes each new content under `.beadc/init-<id>/new/`, inside the project.
5. For each path, it moves the existing file, where there is one, to `.beadc/init-<id>/old/`, then
   the new one into place, `beadc.yaml` last. On a failure, it undoes in reverse: each new file
   taken out and each old one moved back.
6. It removes the staging folder. `beadc clean` also sweeps the `.beadc/init-*` of runs gone, under
   the folder that holds `beadc.yaml`.

### CI

**The rows.** `tools/init-rows.json` holds the factors of init's choices, their constraints and its
rows: a 2-way covering set (NIST SP 800-142) drawn by AETG's greedy pass, `tools/init-rows.mjs`,
the three rows of one service that runs in each language fixed first. `tools/check-init.mjs
--rows` fails, naming the pair, on a valid pair no row covers. The constraints: Rust takes no
AMQP; a client takes no gateway; a client-only row passes `--procedure`, and each of its transports
is served on its contract by a row that holds a server; a layout counts only where a resolver file
is written; and each language writes a server's resolvers in both layouts.

**The contract.** A row of contract A runs on init's own: `beadc init demo …`, so one name writes
one `.proto` byte for byte and the rows talk to each other. A row of contract B takes hello's
`.proto` under `contract/proto`, a folder whose `beadc.yaml` states its version, as a team brings a
contract in.

**The job.** `init` runs `tools/check-init.mjs` over each row whose choices init writes. Each row:

1. is written by init from an empty folder;
2. passes `generate --check`;
3. resolves once: npm by `npm install --before=<the commit's date less 3 days>`, the window of
   Yarn's `npmMinimalAgeGate` that every `.yarnrc.yml` of the repository sets, which every floor
   init writes has passed; Cargo from the project's
   `Cargo.lock` seeded with `implementations/rust/Cargo.lock`, then an unlocked `cargo fetch`,
   which keeps a locked version the manifest allows; NuGet by its exact references;
4. passes its gates, locked: `tsc --noEmit`, `dotnet build` under `TreatWarningsAsErrors`, `cargo
   clippy --all-targets --locked -- -D warnings`;
5. runs its client against each row's server on its contract, over each transport both hold,
   itself among them. On init's own contract, each run checks the whole line `echo: bead`,
   `Echo`'s answer to the text `bead` its client sends; on contract B, each resolver not written
   yet fails its call, and a server of a subset answers a procedure outside it `PROCEDURE_UNKNOWN`
   (spec 9.11). Each run starts its processes afresh. A transport of the client that the server
   lacks is served by the client's own server where the row holds one, or else by the first other
   row of its contract that serves it. Each broker kind of a run has one broker, run by the
   `compose.yaml` of the run's first row holding it, the server row's first, with `up -d --wait`,
   and `down` after. That row's `.env` gets each other row's own users, `r<n>-server` and
   `r<n>-client`, by `BEAD_<KIND>_MORE_SERVERS` and `_MORE_CLIENTS`. Each other row's process gets
   them as `BEAD_<KIND>_SERVER_USER` and `BEAD_<KIND>_CLIENT_USER`, and every process the server
   row's `BEAD_<KEY>_NAME`;
6. on Linux, stops its server by `SIGTERM`, which ends it with exit 0 within 15 s. One project a
   language, rows 1 to 3, is also started against a peer that ends each connection: it reaches that
   peer, and exits 1 on a line that says why. On Linux, it is then started against a peer that never
   answers, and `SIGTERM` amid that start ends it with exit 0.

Row 1 runs init again with the same flags: `nothing to add`, and `git status --porcelain` is empty.
Rows 1 to 3 also run on `windows-2025`, where the harness ends a server's process, since Windows
gives a child no `SIGTERM`, and row 1 on Node 24.9. `builder-image` runs init through each wrapper
on the image, with no network, into an empty folder, then `generate --check`.

**Bead's libraries come the release's way, from the commit.** TypeScript: `tools/pack-typescript.mjs`
and `yarn pack` into the project's `bead-release/`, the path init writes. C#: `dotnet pack` of the
eight into `bead-release/`, under a `NUGET_PACKAGES` of the run's own, never cached, so a released
package of the same version never shadows the commit's. Rust: a bare repository holding one root
commit of the commit's working tree under init's tag, git's `url.<mirror>.insteadOf https://github.com/francisdesjardins/bead`
set for the run alone by `GIT_CONFIG_COUNT`, and `CARGO_NET_GIT_FETCH_WITH_CLI=true`: no `[patch]`,
no fetch of Bead from the network, and it works from CI's shallow checkout and on a release branch
before its tag. Cargo keeps what it fetched in a cache the machine's projects share, so the run takes
its tag and its checkout out of it. Nothing init wrote is edited.

### Where the user's decisions are carried out differently

| Decision                                                        | As carried out                                                                                                                                                 | Why                                                                                                                                                                                       |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| an empty resolver per procedure; after generate, a call answers | each resolver fails until it is written: a call is answered `PROCEDURE_FAILED`, and its report names the TODO; only init's own contract's `Echo` answers whole | ASVS V4.1.5; gRPC's `Unimplemented`, OpenAPI Generator's 501; spec 9.0 and 9.5                                                                                                            |
| `beadc.yaml` names the contract, its version and its subset     | `source.contract: { path, version }`, held against the contract's own `contract.version`                                                                       | SemVer 2.0.0                                                                                                                                                                              |
| the contract by a pinned git commit                             | the commit by a submodule's gitlink, outside beadc; beadc reads the path, holds the version and, by the blueprint, the content                                 | no git in the image; gitsubmodules(7)                                                                                                                                                     |
| dependencies added by `npm`, `dotnet add package`, `cargo add`  | the first init writes each manifest whole                                                                                                                      | no SDK and no network in the image; `dotnet new`, `cargo generate` and `npm create` write manifests                                                                                       |
| after init it compiles; after generate a call answers           | init ends by generating, so both hold after init                                                                                                               | `main` imports `generated/`, which only generate writes                                                                                                                                   |
| `export const open: SessionResolvers['open']`                   | `export const open = sessionDefiners<IDependencies>().open((dependencies, outbound) => …)`, a definer of the service's                                         | its types are inferred, and what it needs is given to it ([0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md#on-the-public-api-made-simpler)) |
| C#: a `partial class`, or a class per handler                   | a record of `required` delegates; a static class per handler in `procedure`, its function of the dependencies and the service's outbound                       | one surface ([0047](0047-every-side-shows-one-public-surface.md)); CS9035                                                                                                                 |
| Rust: wired in `mod.rs`                                         | `resolvers.rs` beside `resolvers/`                                                                                                                             | edition 2018's layout; `mod_module_files`                                                                                                                                                 |
| an interactive form, or flags                                   | flags only                                                                                                                                                     | no terminal under the wrappers; clig.dev                                                                                                                                                  |
| one main per transport                                          | one `main` per service, one option block per transport in it                                                                                                   | the wiring joins a service's transports in one server                                                                                                                                     |
| writes through a temporary folder                               | a staging folder inside the project                                                                                                                            | `EXDEV` from the image's tmpfs                                                                                                                                                            |
| the module named `createMesh`                                   | `createWiring`, the user's choice once the Tenth Man raised it                                                                                                 | [0021](0021-a-broker-is-a-transport-and-bead-is-never-a-network.md): Bead is never a network                                                                                              |

### Ahead

- several services in one folder;
- a local workspace of several services: a generated `compose.yaml`, then a Procfile;
- a contract fetched by the wrappers from a git commit, and a contract as a package;
- a service in a page;
- removing a choice by init;
- Rust's init over AMQP 1.0, which Rust's AMQP 1.0 binding brings;
- the joined server placing whole envelopes on a connection whose transport carries no transfer, so
  that an HTTP client and a WebSocket client at their defaults both reach one wiring past 1 MiB;
- a `check-init` row that compiles a Rust client whose keys are all brokers;
- the transports' bounds derived from the server's limits in the runtime, by a round of its own;
- the joined server's one timeout and one set of limits, by a round of its own;
- the gateway's limits defaulting from the server's, by a round of its own.

One server joins one WebSocket transport and one HTTP transport at most (spec 15.14), so one wiring
holds one socket transport of each kind. Two sockets of one kind are two servers in one process,
which is the case of several bases, ahead.

## Consequences

- **What a peer receives does not change.** No envelope, no code, no conversation
  ([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)):
  the wiring calls the public factories, and the records type the service layer that exists.
- **`beadc init <name>` writes a contract alone.** A project that wants an output in every language
  runs init once per language, each in a folder of its own.
- **A new name can break a contract's C# build.** A message or an enum named as a service's
  `<Name>Resolvers` or `<Name>CommandResolvers`, or starting with `BeadWiring` in the wiring's
  namespace, is refused by `check` (`NAME_TARGET`), whether a project names `wiring` or not.
- **Generated TypeScript that prints a command record needs contract 9 or a later one**: a runtime
  that lacks the constant fails on the counter (TS2724). A TypeScript service's file names 11.
- **A procedure added to a contract stops `main` compiling** until its resolver is written, in
  either layout: the cost of the compile-time refusal of a forgotten handler.
- **An init project over a contract not its own crosses no `proto` result**, since each of its
  resolvers fails until written. Only `examples/hello`'s pairs cross one.
- **Bead's Rust crates by git on Windows** need a short `CARGO_HOME`: one past about 90 characters
  fails Cargo's checkout with `path too long`, the repository's longest path being 168 characters.
  It is a platform row of `docs/support.md`, held under the runner's default by the `init` job's
  Windows leg.
- **The Cargo seed** keeps the workspace's versions, every feature's graph among them, where a
  project's manifest allows them; a fresh `cargo generate-lockfile` would rebuild the lock at the
  newest versions, past the repository's cooldown.
- **A wiring's stop leaves no part running.** It asks every part, whatever an earlier one threw,
  and gives the first error alone; an application that wants each part's error disposes the parts
  itself.
- **A broker's server transport given one name twice is refused as it is built**, on every side
  (spec 15.16), whether the wiring or the application's own code builds it.
- **The C# side has a client over any transport**, `Client<TTransport>`, with `ClientOptions`, as
  the TypeScript side's `createClient` and the Rust side's `Client::new` take any.
- **A service over a broker runs its broker by Docker Compose**, and its passwords live in `.env`
  alone, which git ignores: a second clone writes its own from `.env.example`.

**Its gates** ([0006](0006-a-rule-has-its-gate.md)): the builder's tests of init, of the keys, of
the wiring's rules and of the records; the goldens of the wiring and their consumers, a record
missing a resolver and a wiring missing a transport each a compile error on every side
(`yarn type-check`, `Bead.Goldens.Tests`, `bead-goldens`); `tools/check-examples.mjs`, which holds
the dependencies' table to the sides' manifests; the `init` job, `tools/check-init.mjs` and its
`--rows`, its broker rows running the start scripts; check-init's own test of its npm window
against each `.yarnrc.yml`'s `npmMinimalAgeGate`; `builder-image`'s run of init through each
wrapper; the twins of the counter and of the wiring's `report`; and the twins of a name given twice, of the stop after a failed
start and of a shaping function overridden.

## The Tenth Man

The design met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) at
xhigh effort. Each claim was checked against the code, and the signature over one WebSocket
transport was run whole in TypeScript and Rust, and its options, `Start` and `DisposeAsync` in C#.
Seventeen objections: fourteen accepted, three in part, none refused. The name went to the user,
who took the recommendation.

| Objection                                                                                                                                                                                                                                | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T1.** CI's Rust `[patch]` cannot resolve while beadc's version is ahead of the tags, and the commit's packs carry a released number that a cache can shadow. The draft edits `package.json` while saying nothing init wrote is edited. | **Accepted.** Verified: `[patch]` fails on an absent tag, and `tools/release.mjs` moves the builder's version before the tag exists. Rust: a bare mirror of the commit, the tag forced, git's `insteadOf` for the run, `CARGO_NET_GIT_FETCH_WITH_CLI`. TypeScript: init writes `file:bead-release/…tgz`, and CI drops the pack there. C#: a `NUGET_PACKAGES` of the run's own, no `setup-dotnet` cache in the job. Nothing init wrote is edited.                                                                                                                                                                                                                                                                                                                                                                                                      |
| **T2.** `cargo clippy --locked` fails on a project with no `Cargo.lock`, and the job's graphs resolve fresh, past the cooldown.                                                                                                          | **Accepted.** Verified. The first resolution is unlocked and pinned: npm by `--before` the commit's date less 3 days; Cargo seeded from `implementations/rust/Cargo.lock`, not hello's, since hello's holds only `websocket` and `gateway`'s graph. Then the gates run `--locked`. NuGet resolves deterministically already.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **T3.** A TypeScript client on Node's globals cannot take TLS or a credential, and asks the resolver for a localhost name.                                                                                                               | **Accepted.** Verified: the WebSocket client refuses `tls` beside a constructor without `ws`'s shape, and the matrix's rows on a credential over Node's global and a localhost name without undici. A WebSocket client depends on `ws` and `@types/ws`, and `main` hands `ws` as its transport's `WebSocket`. An HTTP client depends on `undici`. Both are peers the side declares.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **T4.** The nine rows are not a 2-way covering set: 72 of 232 pairs are uncovered, no row passes `--procedure`, every row holds WebSocket, and no server-only row lacks a gateway.                                                       | **In part.** The coverage is verified and accepted. The rows are drawn by AETG's greedy pass, the three rows of one service that runs seeded first, under two more constraints. First, every transport of a client-only row is served on its contract: the objection's twelve hold a C# client on init's own contract over HTTP with no such server. Second, a layout counts only where a resolver file is written. With C#'s and Rust's seeded in `procedure`, each language writes a server's resolvers in both layouts. Each client-only row passes `--procedure`, and one row is broker-only. The committed input holds thirteen rows, and the job runs each row whose choices init writes. Refused: ACTS or PICT in CI. The committed input and `check-init.mjs --rows`, which fails on an uncovered pair, hold the property without a new tool. |
| **T5.** An empty resolver answering its result's default fails open, and leaves the `legacyRequired` case open.                                                                                                                          | **Accepted.** Verified: spec 9.0 and 9.5. Run on three sides: a resolver that throws, or `Err(ResolverError::other)` in Rust, answers `PROCEDURE_FAILED` and is reported. Init's own `Echo` stays written whole, so a call crosses a result's encode and decode. What is given up: an init project over a contract not its own crosses no `proto` result; only hello's 36 pairs do.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **T6.** The versions do not all come from pins beadc holds: `ws`, `@types/ws`, `mqtt`, `rhea`, `undici` and tokio are not in the image.                                                                                                  | **Accepted.** Verified: `builder/Dockerfile` and `builder/package.json`. Init writes the TypeScript side's `peerDependencies` ranges, which Dependabot never moves, its devDependency ranges for `@types/ws` and `@types/node`, `^7.0.2` for its `typescript-7` alias, and tokio by its major. `tools/check-examples.mjs` holds the table to the sides' manifests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **T7.** Contract 9 must be named by each TypeScript `_bead.ts` that prints a command record. `./service` cannot print one.                                                                                                               | **Accepted.** Verified: `generated-code.ts`, and `service.ts` exports no `RouterClientConnectionHandle`. `ServiceCommandResolvers` is the runtime's. Each TypeScript file printing a command record names 9, hello's and the interop's among them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **T8.** `WIRING_KIND_TWICE` refuses two names of one broker transport, which 0048 and spec 15.14 allow.                                                                                                                                  | **In part.** Verified: [0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)'s "one name of a broker's", and the broker transport's `names` and `proceduresByName`. Under the wiring over a broker, one broker kind's keys make one transport, each key a name, `proceduresByName` from `SERVED_PROCEDURES`. `WIRING_KIND_TWICE` holds for `websocket` and `http` alone. Changed from the remedy: the broker's name is not the key. With `--server mqtt` the key is `mqtt`, so the name is a parameter `main` gives, `BEAD_<KEY>_NAME`, `init.name` by default.                                                                                                                                                                                                                                |
| **T9.** `beadc.yaml` names no contract version, though the user decided it does.                                                                                                                                                         | **Accepted.** The contract's file holds `contract.version` (SemVer 2.0.0). The service's `source.contract` holds `{ path, version }`, and `check`, `blueprint` and `generate` refuse a difference. It is a file read, so it holds in the image and for a copy or a subtree.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **T10.** One variable sets a both-sided service's listening port and the port its client calls.                                                                                                                                          | **Accepted.** `BEAD_<KEY>_LISTEN_HOST` and `BEAD_<KEY>_LISTEN_PORT` for a server, `BEAD_<KEY>_HOST` and `BEAD_<KEY>_PORT` for a client. Their defaults meet. The listening host serves a deployed service (twelve-factor VII).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **T11.** The broker's secret is split between a committed hash and an ignored password; Mosquitto meets the Windows bind-mount trap; C# and Rust cannot read `.env`.                                                                     | **Accepted.** Verified: `tools/mqtt-broker.mjs` and `tools/amqp-broker.mjs`. In the broker's files, no secret is derived into a committed file: `.env` is ignored, `.env.example` names the variables, Compose interpolates `.env`, and Mosquitto hashes each password at its start, in its container. Main reads the environment alone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **T12.** The job runs on Linux alone, a `SIGTERM` wait through `tokio::signal::unix` does not compile on Windows, the path margin is thin, and Node 24.9 is not run.                                                                     | **Accepted.** Rows 1 to 3 run on `windows-2025` and row 1 on Node 24.9, with no broker legs there. Rust waits on `ctrl_c()`, and on `SIGTERM` under `#[cfg(unix)]`. Windows gives a child no `SIGTERM`, so there the harness ends the process, and the clean stop is Linux's leg. The path margin is a platform row of the matrix, held under the default `CARGO_HOME`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **T13.** All or nothing breaks on a second init: `gen/` is full, the undo deletes regenerated files, and `clean` never sees `.beadc/init-*`.                                                                                             | **Accepted.** Verified: `clean`'s walk, and `generate`'s test of a file beadc owns. A file under beadc's header is exempt from the refusal. Each replaced path is moved aside into the staging folder first, and moved back on a failure. Init sweeps the stale staging folders first, and `clean` does too, with a test.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **T14.** A contract made by init cannot take a service in its folder, and `init <name>` changes meaning silently.                                                                                                                        | **Accepted.** Verified: init wrote over no file, `beadc.yaml` among them. The contract init writes `init: { beadc, name }`, and a service init over it is one more choice. The CHANGELOG's Changed line says it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **T15.** `createMesh` names the network [0021](0021-a-broker-is-a-transport-and-bead-is-never-a-network.md) says Bead never is. The module discovers and routes nothing.                                                                 | **In part: put to the user.** Verified: 0021's "a network of Bead's own: nodes that route envelopes between them, find each other", and CNCF's glossary, which gives a service mesh discovery, routing and mTLS between services. The user took the recommendation: `createWiring`, `BeadWiring<TData>`, `Wiring::new`, `bead_wiring`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **T16.** The scaffold pins Bead's development toolchains on the user's project.                                                                                                                                                          | **Accepted.** Verified: hello's `global.json` is `rollForward: disable` at 10.0.404. Init writes the floors alone: `net10.0`, `rust-version = "1.99.1"`, the Rust side's own floor, and `engines.node >=24.9`. CI pins its toolchains as it does for the rest of the repository.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **T17.** The round would settle signatures nothing has run, and its list of what is ahead omits the one-socket-a-kind limit.                                                                                                             | **Accepted.** The one-transport signature ran whole in TypeScript and Rust, which corrected Rust's start error to `WiringStartError`, and its options, `Start` and `DisposeAsync` ran in C#. The records of HTTP, the brokers and the gateway in the wiring met a round of their own, the short round below. Ahead states that one wiring holds one socket transport of each kind.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

### The short round: HTTP, the brokers and the gateway in the wiring

The signatures of HTTP, the brokers and the gateway in the wiring met one dissenter at xhigh
effort. Every record had run on its side, and one split deployment as two processes. Each
objection was checked against the code, and the revision ran on three sides:

- a stop after a failed start;
- the shaping applied first, and a shaping function that sets the wiring's members overridden;
- the addresses nested;
- both brokers derived from `.env` before they boot, under a split of three users.

Thirteen objections: twelve accepted, one in part, none refused.

| Objection                                                                                                                                                                                                       | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **O1.** The draft's stop aborts at the first part that refuses on TypeScript and C#, leaving the listeners and participants running; Rust asks every part.                                                      | **Accepted.** Verified: a disconnect is refused unless open on every side, and the run left both listeners up after the stop. Every side disposes every part in a fixed order, whatever an earlier one did, then gives the first error. A client's dispose closes clean where it is open, then lets go ([0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md)). Rust's broker client does so by its `dispose`. C#'s `DisposeAsync` calls `Stop`. Ran on three sides: the stop settles, and each port binds again at once. Twin: `a stop after a failed start settles and frees each port the start bound`. |
| **O2.** The broker files fix users and names at init time while main reads them from the environment, so `.env` is the one source for the password alone.                                                       | **Accepted.** Verified: the derived-at-start script grants literal names, and a renamed name fails with `no queue 'bead.s.renamed'`. Both brokers derive every value from the variables main reads, with main's defaults written into `compose.yaml`.                                                                                                                                                                                                                                                                                                                                                                                          |
| **O3.** A third RabbitMQ way: derive `definitions.json` in the container before boot, then exec the image's entrypoint. It has one source and no race, and needs no `gosu`, no `rabbitmqctl` and no trap.       | **Accepted.** Verified on the pinned 4.4.0: users created before the listener, `guest` not seeded, healthy in about 6 s. Mosquitto takes the same shape: its password file and ACL are derived before it starts. It ran, with RabbitMQ, under a split of three users, and a name that is no token stops the container with exit 2. Each script is LF by `broker/*.sh text eol=lf`, checked under `core.autocrlf=true`.                                                                                                                                                                                                                         |
| **O4.** The default users `server` and `client` are ids: two processes sharing a default take each other over, so a split or check-init's cross-row runs break.                                                 | **Accepted.** Verified: spec 15.21's takeover, and MQTT 5.0 §3.1.4. The rule is one user a process and side. The defaults are `<init.name>-server` and `<init.name>-client`. `BEAD_<KIND>_MORE_SERVERS` and `_MORE_CLIENTS` add another process's users to a broker's `.env`, and `BEADC-TODO.md` gives a split's lines. check-init gives each client row its own user on the server row's broker. Defaults cannot part two projects of one `init.name`; their `.env` does.                                                                                                                                                                    |
| **O5.** The shaping function runs after the wiring sets its members, so main can replace `Names`, `ProceduresByName`, the gateway's `Transport` or `Routes`, against the wiring's rule and TypeScript's `Omit`. | **Accepted.** Verified: C#'s records take `with`, and Rust's fields are public. The shaping function is applied first, and the wiring's members are set again over what it gives (`Procedures` set to none). Ran on C# and Rust, under their gates: a shaping function that empties the names and the routes leaves every call answered. Twin: `a shaping function that sets the wiring's own members is overridden`.                                                                                                                                                                                                                          |
| **O6.** C# has no client over any transport, so the broker key's record differs on three sides; a generated class would be a third copy, public in every project.                                               | **Accepted.** Verified: `tools/names.tsv:47` and `:53`, and the interop's private `BrokerClient`. The C# side gains `Client<TTransport> : IClient`, `IClientTransport` and `ClientOptions`. A broker key's services are `{ transport, client, <service> }`, one record a key, on every side.                                                                                                                                                                                                                                                                                                                                                   |
| **O7.** Two keys given one name belong to the runtime: each refuses a name another transport serves, but keeps a name given twice silently.                                                                     | **Accepted.** Verified on three sides: `Set`, `Distinct`, and the reserve loops. Spec 15.16 gains the refusal of a name given twice, beside the one it states for a name another transport serves, with a twin on each side. The wiring adds no check of its own.                                                                                                                                                                                                                                                                                                                                                                              |
| **O8.** `WIRING_GATEWAY_UNSERVED` refuses a valid output: `gateway` writes the route table, the document and the HTTP client, apart from both sides.                                                            | **Accepted.** Verified: the README and a client-only generate. Under `wiring`, an output with `gateway` and no server holds no gateway in its wiring, and still writes the HTTP client. The rule stays init's.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **O9.** A kind a target cannot wire is generate's collected diagnostic, as `FEATURE_UNGENERATED` and `HTTP_UNGENERATED` are, not a refusal thrown while reading.                                                | **Accepted.** Each target declares the kinds it wires, and generate reports `WIRING_UNGENERATED` at the key. Init's refusal reads the same sets. `WIRING_KIND_AHEAD` goes with it.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **O10.** The draft's F3 is no defect: 15.14's list rule orders a runtime join, while beadc's configuration refuses in reading order everywhere.                                                                 | **In part.** Verified: `config.ts` refuses as it reads, and outputs are mapped before `wiringOf`. The configuration keeps its reading order, and the draft's order is withdrawn. Its two inputs are answered `WIRING_KIND_TWICE`. Refused: reporting every wiring refusal at once. No other configuration refusal does, and O9 already moves the one that describes a target into generate's collected diagnostics.                                                                                                                                                                                                                            |
| **O11.** `WIRING_KEY_RESERVED` rests on the wrong reason. The flat addresses record collides by construction, and a broker key named `gateway` collides with nothing.                                           | **Accepted.** The addresses nest as the options do, `{ server: { <key> }, gateway }`, on three sides. The refusal goes. TypeScript's gateway `start` is typed `ITransportServerAddress`. Ran on three sides.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **O12.** Default broker names by key position depend on order, nothing writes them, and their length is unbounded.                                                                                              | **Accepted.** `init.name` names the one key a kind that init writes, and a key added by hand takes its name from main. `init.name` is bounded to 57 characters, so every token derived from it fits 64.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **O13.** The 3-day `--before` is right, but its bound is Yarn's `npmMinimalAgeGate`, not Dependabot's cooldown, and nothing ties them.                                                                          | **Accepted.** Verified: every `.yarnrc.yml` sets `3d`. `cooledOf`'s comment names Yarn's gate, its days are exported, and a test holds them equal to each side's gate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### The round on the wiring's server options and its main's reports

One dissenter met the branch's design at xhigh effort. Each claim was checked against the code,
and the bounds, clock and sessions probes were rerun byte for byte. Nine objections: six accepted,
three in part, none refused. The bridge round's one objection, TM-1, is carried as the last row.

| Objection                                                                                                                                                                                                                                     | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **O1.** The server's limits, passed whole, never reach the transports' bounds, which every facade derives from them: raised to 32 MiB, the wired server closes a 20 MB message with 1009 where the facade takes it, and lowered, the reverse. | **In part.** Verified by a rerun on TypeScript over WebSocket; HTTP, C# and Rust read. The member's doc comment, record 0058 and the README say the limits bound the router alone, and main sets each transport's bounds beside them. C# and Rust gain the run twin `a wired server and its WebSocket transport both raised carry an envelope past the default bound`, over the keyword-wiring golden. Refused: its HTTP leg, since the one golden with HTTP holds brokers, and `a_stop_after_a_failed_start_settles_and_frees_each_port_the_start_bound` (`bead-goldens/tests/wiring.rs:214`) shows its start failing without them; and its TypeScript leg, since that wiring test runs "over stand-ins" (`builder/src/targets/typescript/__tests__/wiring.test.ts:3`), a gap the second round's TM2-2 closes. The shared runtime derivation, and the joined server's one timeout and one set of limits, are ahead, each by a round of its own.                                             |
| **O2.** No main prints a client transport's error, which reports what it closes its connection for, or a client participant's, which reports its link given up on.                                                                            | **Accepted.** Verified: the client routers never listen to their transport's error (`router-client.ts:869-871`, `RouterClient.cs:248-250`, `transport.rs:345`). Every main subscribes each client key's transport error, `<key>: <message>`, and each client broker kind's participant error, `<kind> client participant: <message>`. A server participant's reports are ahead, as the README and this record say.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **O3.** The new text "TypeScript and C# also print server transport errors and refusals" settles a gap Rust can close; record 0058 at HEAD promised the transport's reports as `examples/hello` prints them.                                  | **Accepted.** Verified: `ServerListener::on_refusal` and `on_error` (`transport.rs:227-231`), `Server::transport` (`server.rs:1332`), and `JoinedTransportServer::listen` adding to a set (`transport/joined_server.rs:330-332`). Rust's main listens on `wiring.server().transport()` and prints refusals and errors in the other two's words, as `examples/hello/rust/src/resolvers.rs:42-56` does. The README and record state one behaviour.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **O4.** The forwarded type is not one member on every side: C#'s and Rust's carry the sessions' defaults (OWASP ASVS V3.3.2), TypeScript's has no `sessions`, and Rust's also takes `runtime`.                                                | **Accepted.** Verified: TS2353 on `sessions`, and a sessions member ignored at run time. Record 0058 states the difference below its row. `docs/support.md` holds the open row "The sessions' defaults through the wiring's server options", its TypeScript test a `@ts-expect-error` in `use-wiring.ts`. `IServerOptions` gaining `sessions` is ahead, by a round of its own. Rust's `runtime` is its platform's, stated in the doc comment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **O5.** `serverOptions` is the one member of the wiring's options named with a suffix; the C# and Rust facades name the same type `Server` and `server`, and the review asked for `server`.                                                   | **Accepted.** Verified. The three branch names already match each other, so 0047:50 holds either way. Two facts decide: the facades name this member `Server` and `server` (`WebSocketServer.cs:16`, `websocket/facade.rs:64`), and the wiring's other members are named after the part they configure. The member is `server`, `Server`, `server`. The verifier's counter-fact holds: three other `server`s sit in the options. Each is on its own path: `transports.server` the server's transports, `services.<name>.server` a service's server class, `brokers.<kind>.server` a broker link. The new one sits at the top beside `services` and `transports`, as `wiring.server` sits beside `wiring.services`.                                                                                                                                                                                                                                                                           |
| **O6.** The clock passes through whole, and the server refuses any but its transports'.                                                                                                                                                       | **Accepted.** Verified: the test clock's `ProgrammerError` (`server.ts:153-156`, `Server.cs:222`). TypeScript takes `Omit<IServerOptions, 'clock'>`, as its facades do. C#'s and Rust's doc comments say a clock given must be the transports', and Rust's that a runtime given is the one main gives each transport.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **O7.** The twin `a wiring gives its server the supplied options` proves no credential, registry or bound through the wiring, and nothing holds the member out of a client-only wiring.                                                       | **In part.** Verified. On C# and Rust it gives way to `a wired server given a verifier answers an ELSEWHERE call and counts it in its registry`, over the keyword-wiring golden, the same call refused `CREDENTIAL_UNSUPPORTED` without the member. Each target's generator test asserts that a client-only wiring has no `server`. Refused: the JWT, since `ELSEWHERE` reaches the router through the same member, "a `JWT`'s keys, audience and key set, an `ELSEWHERE`'s verifier" (`server/types.ts:140-141`); the gateway leg, since the one golden with a gateway holds brokers (`bead-goldens/tests/wiring.rs:214`) and the gateway presents to the same router, "`elsewhere`, the field whole, by default" (`http-gateway.ts:142-144`); a run on TypeScript, whose wiring test runs "over stand-ins" (`wiring.test.ts:3`) and whose golden is type-checked alone, "where no install is in CI" (`test/golden/typescript/tsconfig.json:43`). The second round's TM2-2 closes that gap. |
| **O8.** The CHANGELOG line names none of the three members.                                                                                                                                                                                   | **Accepted.** The wiring, init and the member ship in one release, so no Fixed line stands for the member: the `beadc init` entry under Added names `server` and what main prints (Keep a Changelog 1.1.0).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **O9.** `server.limits` does not set the gateway's limits, which default to `LIMIT_DEFAULTS` apart.                                                                                                                                           | **In part.** Verified: the gateway's own limits, "`LIMIT_DEFAULTS`' where they say nothing" (`http-gateway.ts:165`), apart from `server`. The member's doc comment, the record and the README say main sets the gateway's limits beside the server's. Not established: the outcome past the gateway client's envelope bound, since its requester refuses a total past `maximumPayloadBytes` first (`router/requester.ts:545-553`, read, not run); no sentence states which bound bites. Defaulting the gateway's limits from the server's, over O1's shared runtime derivation, is ahead, by a round of its own.                                                                                                                                                                                                                                                                                                                                                                             |
| **TM-1** (the bridge round). Optional Rust server options need not replace the public `const` constructor with `fn`.                                                                                                                          | **Accepted.** Compiler probes show the avoidable E0015 break. `WiringOptions::new` stays `const` and sets `server: None`; the server's construction borrows the given options or a local default. A `const` caller in `bead-goldens` holds it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Judged: `builder/src/targets/{typescript,csharp,rust}/wiring.ts`, `builder/src/init/{typescript,csharp,rust}.ts`, the six wiring goldens, their tests, `builder/README.md`, `CHANGELOG.md` and record 0058 on `feature/wiring-server-options` at `eb8d2297`; dissent at xhigh effort.

### The second round on the wiring's server options and its main's reports

One dissenter met the revised design at xhigh effort. Each claim was checked against the code, and
the TypeScript probes were rerun; the C# and Rust halves were read. Eight objections: seven
accepted, one in part, none refused. Five answers revise round 1.

| Objection                                                                                                                                                                                                                     | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **TM2-1.** A wiring serving HTTP beside WebSocket carries nothing past 1 MiB over HTTP at its defaults, and the text tells main only that the transports' bounds are its own. Round 1 refused the HTTP leg, so nobody ran it. | **In part; revises round 1 (O1).** Verified on TypeScript; C# and Rust read (`EnvelopeCodec.cs:170-190`, `http/facade.rs:40`). At the defaults the wired server refuses an HTTP request past 1 MiB with `ENVELOPE_TOO_LARGE`, and sends an HTTP answer past 1 MiB as a transfer that the HTTP client refuses with `PAYLOAD_TOO_LARGE`, where `createHTTPServer` answers both. The HTTP facade builds its router on whole-envelope limits (`http-server.ts:76`), and the wiring joins HTTP and WebSocket under one. The doc comment, README and record say that over HTTP the router takes a request and sends an answer whole up to its chunk alone, 1 MiB by default. To carry more, main raises the chunk to the envelope's bound and the window to twice the chunk, as the HTTP facade does, and sets every client of the other transports alike. Record 0058's Ahead names the join's fault. Refused: "no setting serves both legs". Spec 12.2 already asks both ends to set their limits alike, "Both ends of a connection set their limits alike: nothing announces them" (`spec/spec.md:690`). With every WebSocket client given the server's limits, a chunk of the envelope with transfers kept, or whole-envelope limits on both ends, carries 2 MiB both ways over HTTP and over WebSocket, and 10 MiB over each. The fault holds only for clients left at their defaults. |
| **TM2-2.** Round 1 refused the TypeScript leg because its wiring test runs over stand-ins "where no install is in CI"; the TypeScript job installs the builder, and the twins run over the runtime in the side's own suite.   | **Accepted; revises round 1 (O1, O7).** Verified: the TypeScript job installs the builder's packages (`.github/workflows/ci.yml:181-184`), and the comment at `builder/test/golden/typescript/tsconfig.json:43` describes the builder's job. Both twins run in a copy of the side over the keyword-wiring golden, and each fails without `server` (36, `ENVELOPE_TOO_LARGE`). They join the TypeScript side as `implementations/typescript/goldens/wiring.test.ts`, with a tsconfig that extends the golden's, a Playwright project `goldens`, one more `tsc -p` in `type-check`, and a `ci-scope` rule that sends the TypeScript goldens to the TypeScript job. The TypeScript leg runs, so no row of `docs/support.md` stands for it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **TM2-3.** The C# and Rust twins leave out two settings each needs: the client's credential at connect, and the payload bound.                                                                                                | **Accepted.** Verified on TypeScript; the C# and Rust members read. With no credential at connect, the `ELSEWHERE` call fails locally with 17 `DESTINATION_UNREACHABLE` (spec 15.2, `spec/spec.md:881-886`). With only the envelope, chunk and window raised, `maximumPayloadBytes` stays at 16,777,216 and a 20,000,000-byte call fails `PAYLOAD_TOO_LARGE`. The `ELSEWHERE` twins give the credential in `Transports.Client.WebSocket.Connect` (`transports.client.web_socket.connect`). The bound twins give both ends envelope and chunk 32 MiB, window 64 MiB and payload 24 MiB, and the server's WebSocket transport a message bound of 32 MiB. The budget stays at its default, 268,435,456 on all three sides, which the verifier's run shows is enough.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **TM2-4.** Rust's `use` line, "the traits that declare `listen` among them", gives an unused import twice, and no gate covers a client whose keys are all brokers.                                                            | **Accepted.** Verified by a rustc 1.99.1 probe and the repository's shapes: `Server::transport` is `Arc<dyn ServerTransport>` (`server.rs:1332`), a broker key's `Client::transport` is `Arc<dyn ClientTransport>` (`client.rs:134`), and a socket key's `transport()` is concrete (`websocket/facade.rs:267`). The line takes `ClientListener` where main has a client, `RouterClientTransport` only where a client key is WebSocket or HTTP, `ServerListener` and `TransportServerRefusal` where it serves, and never `ServerTransport`. The init test asserts the line for a client whose one key is `mqtt` and for a WebSocket server and client. A `check-init` row compiling such a client is ahead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **TM2-5.** The new `@ts-expect-error` lines prove an error, not the one the support row cites.                                                                                                                                | **Accepted.** Verified: the type test strips only the directives it lists and asserts two TS2741 (`typescript.test.ts:423-471`). The two new directives join its list, and it asserts four errors, TS2353 on `clock` and on `sessions` among them. It is retitled `a wiring refuses a record missing a resolver, options missing a transport, and a server given a clock or sessions`, which the support row cites.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **TM2-6.** Rust's runtime sentence names only what main gives, and the wiring builds its in-memory transport on the runtime `Wiring::new` runs on.                                                                            | **Accepted; revises round 1 (O6).** Verified by reading: the in-memory transport takes the current runtime when none is given (`memory.rs:320-328`), two platform clocks are one only on one runtime (`clock.rs:141-144`), and a join refuses a second clock (`transport/joined_server.rs:268-272`). Rust's doc comment says: "A runtime given must be the one its transports run on. Where a gateway is wired, that is the runtime `Wiring::new` runs on, since its in-memory transport takes that one."                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **TM2-7.** Round 1 refused a JWT twin partly because no JWT signer was in reach of the goldens' tests; C# has HMAC-SHA256 in its base library, and the Rust workspace locks `hmac` and `sha2`.                                | **Accepted; revises round 1 (O7).** Verified: C#'s verifier checks HS256 with `HMACSHA256.HashData` (`JwtVerifier.cs:465`), which `JwtVerifierTests.cs:132` uses to sign, and `implementations/rust/Cargo.toml:39-40` locks `hmac` and `sha2`. The sentence is struck. The refusal rests on the shared member alone: `ELSEWHERE` reaches the router through the same `credentials` member as a JWT (`server/types.ts:140-141`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **TM2-8.** The doc comment names the gateway's limits and leaves out its body bound.                                                                                                                                          | **Accepted; revises round 1 (O9).** Verified by reading: the gateway holds a body to its own `maximumBodyBytes`, 16,778,240 by default, apart from its limits (`http-gateway.ts:292`, `:550`, `:1023-1028`; `HttpGatewayOptions.cs:198`; `transcoding/http_gateway.rs:192-195`). The doc comment, record and README say "the gateway's limits and body bound".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Judged: the revised design of `builder/src/targets/{typescript,csharp,rust}/wiring.ts`, `builder/src/init/{typescript,csharp,rust}.ts`, the six wiring goldens, their tests, `builder/README.md`, `docs/support.md`, `CHANGELOG.md` and record 0058 on `feature/wiring-server-options` at `eb8d2297`; dissent at xhigh effort.

### The round on what an application writes by hand

Thirteen objections: ten accepted, three in part, none refused.

| Objection                                                                                                                                                              | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T1.** A refused request's message reads as complete when its detail was cut, and loses the text after the last line that reads. A closing line alone prints as JSON. | **Accepted.** 7.8 has a form for each shape a reader gives. A detail uncounted ends on `, the rest not read`; a closing line alone opens on `no violation written`, whether it counts or says its side stopped. 0060's "a count of 0 or a detail uncounted adds nothing" goes for the second half. `line` is on each of the 40 `read` entries, and a closing line of `stopped` alone is a new one.                                                                                                                                                                                                          |
| **T2.** "The type decides, so no text is escaped twice" is false on the three sides: a refused pathname's message is escaped already and is no failure.                | **Accepted**, by a remedy of its own. The function tests no type. It escapes what 7.7 names but `"` and `\`, so a text escaped already comes back as it is, whoever wrote it. The three sides gave the messages of the 40 entries and the pathname's refusal back as they were; the ten `escapedDetails` were played in TypeScript.                                                                                                                                                                                                                                                                         |
| **T3.** The cost left out: the transport entries grow by a fifth, since `net/url-path.ts` imports `failures/errors.ts`.                                                | **Accepted.** The escape and the error's line have files of their own, named alike on the three sides (0047), and `url-path` imports the first. The transports' entries are 4.8 to 7.8 % smaller than today. The figures of the 18 entries replace the draft's one.                                                                                                                                                                                                                                                                                                                                         |
| **T4.** hello does not become "what `beadc init` writes", and no gate would hold it if it did.                                                                         | **Accepted.** The claim goes from the record, the README and the CHANGELOG. hello's `main` is its own, over the wiring beadc writes, and its lines count as hello's. It prints its two addresses, as 0058's step 2 has init do. Its lints refuse init's text (`examples/hello/rust/Cargo.toml:83-84`, `print_stdout = "deny"`).                                                                                                                                                                                                                                                                             |
| **T5.** `WIRING_TWICE` is lifted for a layout 0058 set aside, and the design that needs no change was not weighed.                                                     | **Accepted in part.** A service a language, its contract copied, was not weighed, and now is (design D). Refused: that 0058 set the layout aside. Its Ahead lists "`wiring` on several outputs" (0058:738), and what it sets aside, "One project holding an output for every language" (0058:114), is what init writes. A file of three outputs is hello's today (`examples/hello/beadc.yaml`, "generated in each language"); the refusal is of the second `wiring` alone, "the wiring is written for one output of a file" (`builder/src/config.ts:984`). D copies the `.proto` three times under no gate. |
| **T6.** In TypeScript, `on` takes anything on a service with no command, and the order of its overloads is a trap.                                                     | **Accepted.** The set's parameter is `never` where the set is empty, and a deprecated command's type reads `ServiceCommandResolvers`. Neither order breaks a type, so the name's comes first and the comment goes. Type tests hold a server and a client that take nothing.                                                                                                                                                                                                                                                                                                                                 |
| **T7.** The definers in `dependencies.ts` collide with two services, and undo what a second init gives.                                                                | **Accepted.** Each resolver's file makes its own definer, `helloResolvers<IDependencies>().sayHello(…)`. `<service>.resolver.ts` goes, `dependencies.ts` gains nothing, and a second init touches no file of the application's.                                                                                                                                                                                                                                                                                                                                                                             |
| **T8.** The pairs lose more than the two proofs named, and a run across languages needs three variables.                                                               | **Accepted.** Each of the 36 pairs is two processes again. Each half's standard error is held in both roles, and its exit 0 on SIGTERM on Linux. The README gives the run whole, with its three variables. What Windows loses is stated.                                                                                                                                                                                                                                                                                                                                                                    |
| **T9.** The files that read hello's are not all listed, and the moved ones run every CI job.                                                                           | **Accepted.** `tools/ci-scope.mjs`, its test and `tools/check-format.mjs` are in the `hello` stage, with a rule that names the player and its transcript.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **T10.** 7.8's grammar takes `KEY OF` for `key of`.                                                                                                                    | **Accepted.** RFC 5234, section 2.3, makes a string case insensitive, so 7.8 writes its words with RFC 7405's `%s`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **T11.** Nothing a reader opens would show a program reading a failure.                                                                                                | **Accepted in part.** The getting-started client keeps a use of `violationsOf`, acting on a field and a rule. hello's two catches test their code by `isProtocol`, and throw what they do not know. Refused: that nothing shows it. beadproto.dev does, by `const { more, violations } = violationsOf(reason);` (`site/src/snippets/failure.en.txt:16`), and hello acts on `NAMELESS` by its catalogue.                                                                                                                                                                                                     |
| **T12.** The kept patch is not the prototype that ran.                                                                                                                 | **Accepted.** A script makes the prototype of the library and of beadc from a fresh tree. It was replayed on one after the last edit, and the TypeScript runtime type-checks there, `Bead.Core` builds and the Rust library passes `cargo check`.                                                                                                                                                                                                                                                                                                                                                           |
| **T13.** `on(set)` earns no public surface by hello's measure.                                                                                                         | **Accepted in part.** It saves no line in hello, and a walk refused part way leaves the first ones registered; the CHANGELOG says whom it serves. Refused: dropping it. The demo's sixteen lines become three (`implementations/typescript/demo/offer.ts:47-60`, `demo.on('ask', demoResolvers.ask);` and the rest), Rust's closures over a field go, and a resolver left out no longer compiles at the registration of a service wired by hand. The single `on`, called once a procedure, says nothing of one it was not given until `proceduresWithoutResolver` is read.                                  |

Judged: the draft of this design; `spec/spec.md` 7.6, 7.7, 15.40, 18.6 and 18.7, `spec/validations.json` and its generator; the failures, the services and the pathname's writer of the three sides; `builder/src/config.ts`, `builder/src/init/`, `builder/src/targets/` and its goldens; `examples/hello`, its pairs and its transcript; `tools/hello-external.mjs`, `tools/ci-scope.mjs`, `tools/check-format.mjs`; the demo's `offer.ts` and its resolvers; `docs/guides/getting-started.md` and `docs/guides/cookbook-realtime.md`; records 0018, 0022, 0058 and 0060, at `126c6f433`; dissent by claude-opus-5-6 at xhigh effort.

### The second round on what an application writes by hand

Fourteen objections: twelve accepted, two in part, none refused.

| Objection                                                                                                                                        | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **U1.** The new `main` ignores a stop while its connect or a call hangs, on the three sides, and init's writers do the same.                     | **Accepted; revises round 1 (T8).** A run ends on the first of the signal and its start with its calls, by `Promise.race`, `Task.WhenAny` and `tokio::select!`, in hello's three mains and init's three writers. The twelve-factor app's IX asks it. On Linux, hello's three halves exit 0 with their calls made, amid a silent connect, after two signals and with the connection cut amid a subscription; a project of init in each language, with its calls made and amid its start. The pairs and `tools/check-init.mjs` stop one process amid its start. |
| **U2.** In TypeScript, `on` takes a class's instance and answers nothing, and the prototype breaks two rules of the design.                      | **Accepted.** The walk goes over the contract's names and calls each resolver on its set, so a class's instance registers, as Connect's does. `undefined` registers nothing. An object literal's unknown name is refused before any resolver is registered. Each is a test.                                                                                                                                                                                                                                                                                   |
| **U3.** The set typed `never` breaks code generic over a service, and spells the contract out in an editor's message.                            | **Accepted; revises round 1 (T6).** `on` is two methods on the server and on the client, its set `ServiceResolvers<S> & object`. Code generic over `S` calls it, a wide type still takes a narrow one, and a name alone is an error everywhere. `on({})` compiles where nothing is to register. An editor's message for a callback forgotten still names the set's type.                                                                                                                                                                                      |
| **U4.** `errorLineOf` leaves `"` and `\`, so a server's own text can close a quoted field of a log, by the form 0060 refused as its option 7.    | **Accepted**, by the objection's second remedy; **revises round 1 (T2)**, whose claim covered any error. The line is a record of its own. Its documentation says that a log which puts it in a field encodes it for that format, and 0060's option 7 says why an error's line takes that form. A peer's text escaped where the library puts it into another error's message stays 0060's "Ahead".                                                                                                                                                             |
| **U5.** `errorLineOf` throws inside a `catch`, by a coercion the library calls wrong.                                                            | **Accepted.** It goes through `src/runtime/thrown-message.ts`, and an `Error` whose `message` is no string is written as `Non-error thrown`. A test plays a value with no prototype, whose coercion throws, and an error whose message is an object.                                                                                                                                                                                                                                                                                                          |
| **U6.** An error's line leaves out the reason, and the three halves say three things of a refused connect.                                       | **Accepted**, by the second remedy. The connect's own error says its cause, as Rust's does: `1006: connect ECONNREFUSED 127.0.0.1:1` in TypeScript, `fetch failed: connect ECONNREFUSED 127.0.0.1:1` over HTTP, and in C# over WebSocket the reason after the platform's words, which it did for a localhost name alone. The line gives the outermost message, and says so.                                                                                                                                                                                   |
| **U7.** 7.8's endings lose the text after a closing line, and two of them say what is not so.                                                    | **Accepted in part; revises round 1 (T1).** A line after a closing line leaves the detail uncounted, a rule of 18.7 the three readers follow and an entry holds. An uncounted detail ends on `, the count not given`. A closing line alone reads `no violation written, 4 left out`, or `, stopped at the first`. Refused: that the old words for it were false. Four violations were left out and none was written, where 18.6 has "N the violations it leaves out" (`spec/spec.md:3791`); the words were awkward.                                           |
| **U8.** The words can never leave a client, and the design that lets them, the message left alone, was not weighed.                              | **Accepted in part.** It is weighed whole, as design E, with the bytes of five imports and the time to build the error; the sentence on `./session-manager` is corrected. Refused: E itself. It leaves escaped JSON to every logger, uncaught error, `Display` and `ToString()`, where 7.7 is written for "whoever logs or prints that message" (`spec/spec.md:352`), and it brings back a type test on each side. C costs a client 1.5 to 2.0 %.                                                                                                             |
| **U9.** Part 1 does not land with every gate green: the page counts the spec's entries, and `bead-house` refuses a function of three parameters. | **Accepted.** `site/dist` is rebuilt in the first commit. The Rust line is written over `escaped_of`, with no writer of three parameters, and the surface's list is in the Rust stage. Both gates pass over the patch.                                                                                                                                                                                                                                                                                                                                        |
| **U10.** What the round had to hold was never written.                                                                                           | **Accepted.** `run1.patch` holds the spec's group with its generator, the three libraries, beadc, init's writers, the goldens, the tests and their tables; `run2.patch`, hello, the demo's resolvers and the external projects. A project of init was generated, built and run in each language. The design lists what the patches lack: the records and other texts, the pairs' player, the demo's samples and the guides.                                                                                                                                   |
| **U11.** 1,328 lines do not answer the complaint, and the design does not say so.                                                                | **Accepted.** The rationale says it, now of 1,349 lines, 542 of them in the mains, and says what one more cut costs. A `run` on the wiring is refused, a process's signals being the application's. A `report` on the wiring is put to the user.                                                                                                                                                                                                                                                                                                              |
| **U12.** 7.7's new last sentence is against 7.6: it tells a program to read any detail.                                                          | **Accepted.** "A program reads the failure's code, and `PAYLOAD_INVALID`'s violations as section 18.7 reads them."                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **U13.** The three halves no longer read a port alike.                                                                                           | **Accepted.** Digits alone on the three sides, in hello and in init's projects. The README says that the port is taken, and quotes no code.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **U14.** Three names a suffix apart, now in every resolver's file.                                                                               | **Accepted; revises round 1 (T7), its name and not its form.** `definersOf` and `helloDefiners`, after `ServiceDefiners`, which the library calls the type already. Both old names are unreleased.                                                                                                                                                                                                                                                                                                                                                            |

Judged: the revised design of the first round and its prototype; `spec/spec.md` 7.6, 7.7, 13.4, 15.40, 18.6
and 18.7, `spec/validations.json` and its generator; the failures, the services, the WebSocket and HTTP
clients and the pathname's writer of the three sides; `builder/src/config.ts`, `builder/src/init/`,
`builder/src/targets/` and its goldens; `examples/hello`, its pairs and its transcript;
`tools/check-init.mjs`, `site/build.mjs` and `bead-house`; the demo's `offer.ts` and its resolvers; records
0018, 0058 and 0060, at `126c6f433`; dissent by claude-opus-5-6 at xhigh effort.

### The third round on what an application writes by hand

Eight objections: five accepted, three in part, none refused.

| Objection                                                                                                                                       | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **V1.** On the C# side, SIGTERM amid the start ends the program with exit 1, since Bead's own servers take the process's signals.               | **Accepted; revises round 2 (U1).** The three hosts are given an internal lifetime that takes no signal, and a test reads it on each. Over 160 instants of the start, no exit 1 comes from a cancelled start. A program that starts a Bead server hears its own signals, which 0.19.0 did not allow, and the CHANGELOG says so under Fixed. The `refused 503 busy` a stopping server may print is left, and no test holds the standard error empty there.                                                                                                                                                                                                 |
| **V2.** 18.7's new rule throws away a count the peer gave, and the gateway's caller then reads a cut list as whole.                             | **Accepted; revises round 2 (U7).** 18.7 and its three readers stay as 0.19.0 ships them. The care is 7.7's alone: a text other than one line feed after a closing line sends the detail to the escaped form, whole. Three entries hold it, one of them the line feed, and `the count not given` is said only of a detail with no closing line.                                                                                                                                                                                                                                                                                                           |
| **V3.** Of a refused connect, TypeScript's WebSocket client still says nothing on `localhost`, and two other failures of a connect stay silent. | **Accepted in part; revises round 2 (U6).** The cause comes first, then the loopback's sentence, which TypeScript over HTTP gives where undici resolves and asks no resolver (`docs/support.md:1246`). A name not found and a certificate not trusted say their cause too, over WebSocket and HTTP, in TypeScript and C# as in Rust, all run on Linux. The words are read on port 59987. Refused: the innermost cause in C# for a refusal or a name. The `HttpRequestException` says `Connection refused (127.0.0.1:59987)` and its innermost cause `Connection refused`, so it would lose the address.                                                   |
| **V4.** A run that fails closes its wiring in C# and leaves it open in TypeScript and Rust.                                                     | **Accepted in part; revises round 2 (U1).** A failed run stops its wiring on the three sides, in hello and in init's projects, then prints its line and exits 1. A remote client sees close 1001 from each of hello's halves, which the pairs hold; of init's projects, `check-init` holds the exit and the line. Refused: C#'s `await using` and TypeScript's bare one as the forms to write. A stop that fails too would take the place of the run's error: `Stop` ends on `first?.Throw()` (`builder/src/targets/csharp/wiring.ts:1114`), which the dispose awaits, and `SuppressedError`'s message names no reason. A will over a broker was not run. |
| **V5.** A port that is no Unicode text starts the Rust half on its default.                                                                     | **Accepted in part; revises round 2 (U13).** Only an absent variable gives the default, in hello and in init's two functions, and such a port ends the program on its line. Refused: that a host or a broker's name be refused in the same way. Node and .NET give the program that text with U+FFFD in it, `686f7374efbfbd` for `host` and the byte 0xFF (on Linux), and init's `text_of` now reads it alike. The connect then fails on that name.                                                                                                                                                                                                       |
| **V6.** A second Ctrl-C used to end a TypeScript project of init, and the design takes that away without saying so.                             | **Accepted; revises round 2 (U1).** `process.on` stands, as one behaviour of the three sides. The CHANGELOG says what a TypeScript project loses, 0058's step 4 loses `once`, the reason of the refusal is corrected, and hello's README says that a silent peer holds a stop 5 s and two of them 10.                                                                                                                                                                                                                                                                                                                                                     |
| **V7.** A generated class's `on` still says it takes a name.                                                                                    | **Accepted.** "Registers one resolver by its procedure's name, or a service's whole set, before or after the offer." The goldens and the generated files follow.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **V8.** A member that is no function escapes TypeScript's four rules, and the error it gives names nothing.                                     | **Accepted.** A fifth rule: a set that is no object and a member that is no function are refused before any resolver is registered, the member by its procedure's name. The single `on` refuses such a member by the same words.                                                                                                                                                                                                                                                                                                                                                                                                                          |

Judged: the second round's design, its two patches and its answers; `spec/spec.md` 7.6 to 7.8, 13.4, 18.6 and
18.7, `spec/transcoding.md` 7.1, `spec/validations.json` and its generator; the readers of the violations, the
WebSocket and HTTP clients and the gateways of the three sides, and the hosts of the C# one;
`resolver-set.ts`; `builder/src/init/`, `builder/src/targets/typescript/templates.ts` and what they write;
`examples/hello`'s three mains; `tools/check-init.mjs` and Cargo's git cache; the ten commits' subjects;
records 0018, 0058 and 0060, and `fix/http2-send-pace`, at `126c6f433`; dissent by claude-opus-5-6 at xhigh
effort.

### The fourth round on what an application writes by hand

Ten objections: nine accepted, one in part, none refused.

| Objection                                                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **X1.** The patch prints a proxy's password in a failed connect.                                                                                                               | **Accepted; revises round 3 (V3).** A connect's message leaves out a URL's user information, in TypeScript and C#, as RFC 3986, section 3.2.1, asks. The pattern runs to the last `@` before the host and crosses no space, and in TypeScript it reads the whole message, a `fetch`'s own words among it. A test on each side feeds the words. The CHANGELOG says under Fixed that C# over `https` named them already. Rust's clients take no proxy.          |
| **X2.** Each of the pairs' player's six starts that do not come waits 30 s for nothing, 180 s a run on each of CI's two legs, and that wait races the half's own 30 s timeout. | **Accepted in part.** The peer tells the half's listeners of each connection, and once it has cut one it cuts each later one. The whole player gives its 54 lines in 15 s, where it took 194. Refused: 180 s on each leg. The Node 24.9 leg leaves the Rust half out, `HELLO_RUST: ${{ matrix.rust && 'built' \|\| 'absent' }}` (`.github/workflows/ci.yml:1217`), so it played four such starts, and the race on Rust's timeout was the Node 26 leg's alone. |
| **X3.** "10 s at most" is false: a stop amid a name's lookup lasts as long as the resolver.                                                                                    | **Accepted; revises round 3 (V6).** The 5 s and the 10 s are the wiring's stop, and every text says so. init's Rust `main` lets its runtime go without waiting, and ends in 3 ms. Node joins the thread of the lookup on every exit, so init's TypeScript `main` takes its listeners off once the wiring has stopped, and a second signal ends the process, in 7 ms. That difference is a row of `docs/support.md`. hello looks no name up.                   |
| **X4.** `check-init`'s start that does not come passes when the peer was never asked.                                                                                          | **Accepted.** The row also asks that the peer was reached, and starts the project again on another port, twice at most, where its port was taken. `isPortTaken` moves to `tools/free-port.mjs` in the first run, since `check-init` needs it there.                                                                                                                                                                                                           |
| **X5.** No conformance entry holds 7.7's "other than one U+000A" at its edges, so a wrong reader of the closing line passes the 71 details.                                    | **Accepted.** Four entries: a carriage return before the line feed, a space on each side, two line feeds, a second closing line. The two wrong readers each fail at least one. The details are 75, and `docs/support.md` says 255 where it said 251. No behaviour moves.                                                                                                                                                                                      |
| **X6.** The CHANGELOG's line on C#'s signals does not say what it takes from a program with no handler.                                                                        | **Accepted.** The line says that such a program ends at once, its connections cut and `ProcessExit` not raised, and how one that would close them hears the signal. The C# README says it where it starts a server.                                                                                                                                                                                                                                           |
| **X7.** The merge with `fix/http2-send-pace` meets two files the design does not name, and its proof is of the second round's patches.                                         | **Accepted.** `HttpTransportServer.cs`, `HttpGateway.cs`, the CHANGELOG and record 0033 join the list. The three patches as delivered merge with it at `9e45f7584` with no conflict.                                                                                                                                                                                                                                                                          |
| **X8.** init's Rust projects still take a password that is no Unicode text for absent.                                                                                         | **Accepted; revises round 3 (V5).** `secret_of` reads by `text_of`, as its neighbours do. An absent password and an empty one keep the same refusal.                                                                                                                                                                                                                                                                                                          |
| **X9.** A text in the place of the closing line still drops out of a failure's message.                                                                                        | **Accepted.** No rule moves: a reader cannot tell that text from a line cut by a bound, which 18.7 allows, and the error's `detail` keeps it. The design's table has a row for it, and record 0060 says so.                                                                                                                                                                                                                                                   |
| **X10.** Rust's failed connect names neither the address nor the host.                                                                                                         | **Accepted.** It mends no defect of the change, so it is left to a change of its own.                                                                                                                                                                                                                                                                                                                                                                         |

Judged: the third round's design, its three patches and its answers; `spec/spec.md` 7.7, 7.8 and 18.7, the
details of `spec/validations.json`, their generator and the readers of the three sides; `ConnectFailure.cs`,
`connect-failure.ts` and the WebSocket and HTTP clients, through a proxy among them; the C# side's three hosts
and `QuietHostLifetime.cs`; `builder/src/init/` and the projects it writes; `examples/hello`'s three mains;
`tools/hello-pairs.mjs`, `tools/check-init.mjs` and `tools/free-port.mjs`; the CHANGELOG's lines;
and `fix/http2-send-pace` at `9e45f7584`, the rest at `126c6f433`; dissent by claude-opus-5-6 at xhigh effort.

### The round on a wiring's report

Eight objections: six accepted, two in part, none refused.

| Objection                                                                                                                                                             | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T1.** A server participant's report is told twice, since each of its server transports repeats it.                                                                  | **Accepted.** Verified over a real Mosquitto on the three sides: one takeover gave a `server` line and an `mqtt server participant` line. The wiring listens to no server participant. The same takeover then gives one line on each side, `no connection: the link of server was taken over by another link of its id`, and the test `hears once, through its server's transport, what a broker's participant reports` holds it over the memory broker. The lines that put those reports ahead go, since a main already printed them through the server's transport. What a listener of that participant's `debug` throws reaches its own `error` alone.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **T2.** On the TypeScript side, a server's transport repeats what a listener of its participant's `debug` throws, and is told before the participant's own listeners. | **Accepted.** Debugging 13.6 gives that throw to the participant's error event, and spec 9.0 has the participant report it. The C# and Rust form is kept: the TypeScript participant hands its reports to its transports itself, after its own listeners. The test `tells what a debug listener throws by its own error alone, and what it reports by its server's transport after it` fails without the change, and C# and Rust gain its twin.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **T3.** A project an earlier beadc wrote loses the reports of a part added later, and nothing says so.                                                                | **Accepted.** Verified in the three languages. `BEADC-TODO.md` says, where `init.beadc` is earlier than 0.22.0, to give the wiring a `report` if main gives none and to take main's own listeners out. The condition is on main because `init.beadc` keeps the version that made the project. The CHANGELOG says the same.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **T4.** The code belongs in the library, as one function beside the record.                                                                                           | **Accepted in part.** The record and the functions are the library's on the three sides, and the contract is 14: "behaviour is the runtime's" ([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)), "One generic layer per runtime, which the generated classes are thin shells over" ([0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)). hello's three wirings grow by 56 lines, where the generated form took 186. Refused: the shape `reportOf(parts, report)`, one call over every part. Its rest parameter breaks `bead/options-last` (`implementations/typescript/.oxlintrc.base.json:65`). `IRouterClientTransport` declares no `Error` (`implementations/dotnet/src/Bead.Core/Router/RouterClient.cs:11`), and the HTTP transports and the gateway are in other assemblies. Rust hears a client's transport through a trait, `ClientListener`, and its router through a function (`router/client.rs:85`). A function for a server and a listener for any other part have one shape on the three sides. |
| **T5.** The record changes with the output: `error` becomes optional once a server is added, and an application's function stops compiling.                           | **Accepted.** Verified: TS18048 and CS8602 over the generated files. The record is the library's, of five members whatever the output serves, `error` optional in each.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **T6.** A client keyed `gateway` or `server` reports under another part's name.                                                                                       | **Accepted.** `generate` took both keys. A client reports as `webSocket client`, and a key holds no space. Its line begins with the same words, where a main printed `webSocket:`, and the CHANGELOG says so.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **T7.** Three texts: a participant the wiring has not, a contract that names no report, and Rust's words for a listener's panic.                                      | **Accepted.** The option's doc comment lists the parts its model makes and no other. The doc comment of contract 14 names the reports. `docs/support.md` has a platform row, "The words of what a listener threw, reported".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **T8.** Nothing says that an `async` report is not waited for.                                                                                                        | **Accepted in part.** Verified: an async lambda's exception ends a .NET process, and an async function's rejection a Node one. The option's doc comment says on every side that it is called, never waited for, so an async one catches its own errors, by spec 9.0's "A side awaits nothing a listener returns". Refused: the trap on the Rust side. `ReportListener` is an `Fn(&PartReport<'_>)` that returns nothing, and Rust refuses an async closure there (E0308, on a reduced model of the type).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Judged: the draft of this design and its patch; `builder/src/targets/{typescript,csharp,rust}/wiring.ts`, `builder/src/init/`, `builder/src/config.ts` and the six wiring goldens; `examples/hello`'s three mains and their wirings; the broker's participant and its server transport, the joined server and the counter of the three sides; `docs/support.md`, `builder/README.md` and `docs/guides/getting-started.md`; records 0018, 0022, 0023 and 0058, at `8597940de`; dissent by claude-opus-5-6 at xhigh effort.

### The second round on a wiring's report

The first round's code met the Tenth Man once a server transport's dispose had left its participant's lists. Seven
objections, all accepted, the first with another remedy than the dissent's.

| Objection                                                                                                                                                                                                                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1.** A server whose broker goes away reports nothing. Its transport repeats its participant's reports no more once it is disposed, and the reconnection the participant's stop ends (spec 15.21) is reported after that. | **Accepted; revises round 1 (T1), and [0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md)'s answer that a disposed transport leaves its participant's lists.** Verified over a real Mosquitto on the three sides: no `server` line. The last server transport disposed now hears its participant's reports while no other stands, so a participant keeps one at most, where fifty rounds kept fifty. The same probes give one line on each side, and one where the id is taken over as a slow WebSocket peer holds the stop. The tests `hears through its server's transport, disposed first, the reconnection a broker's participant's stop ends (spec 15.21)` and `tells its participant's reports once it is disposed too, while no other server transport of that participant stands` fail without it. The dissent's remedy, a stop that listens to each participant once the server's dispose settled, is not taken: a report made before the slowest transport closed stays lost. |
| **D2.** Six texts keep the number 12, a line gone from what is ahead, a count of four and two lines that moved.                                                                                                             | **Accepted.** The six are mended. The two citations name the section and the trait.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **D3.** Rust's `reporter_of` takes no name made as the program runs, where the other sides take any string.                                                                                                                 | **Accepted.** It takes a `&str`, which its reporter holds once, so a report allocates no name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **D4.** The C# function is called by several threads at once, and nothing says so.                                                                                                                                          | **Accepted.** The doc comments of `Reporter` and of the wiring's option say it. Rust's `Send + Sync` says it by its type, and Node calls it from one thread.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **D5.** `Bead.Report` makes ambiguous a contract's message `Report`.                                                                                                                                                        | **Accepted.** Verified: CS0104. The Framework Design Guidelines, "Names of Namespaces", ask that a generic type name be qualified, `EventLog` for `Log`. The record is `PartReport`, `IPartReport` on the TypeScript side.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **D6.** `BEADC-TODO.md` says that an added server transport reports nowhere, and main's listeners of the joined transport hear it.                                                                                          | **Accepted.** It names a client and a gateway, as this record does.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **D7.** In C#, the first of two functions joined in one `Report` keeps the second from a report when it throws.                                                                                                             | **Accepted.** Each function of the delegate is a listener, called whatever another throws, by `Calls_each_function_joined_in_one_report_whatever_another_throws`. The other sides join no functions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Judged: the branch's five commits on a wiring's report and their port over the contracts 12 and 13; `implementations/{typescript,dotnet,rust}`'s reports, broker participant and its server transport, server and joined server; `builder/src/targets/{typescript,csharp,rust}/wiring.ts`, `builder/src/init/` and the wiring goldens; `examples/hello`'s three mains; `spec/spec.md` 9.0, 15.1 and 15.21; `docs/support.md`, the CHANGELOG and records 0018, 0028, 0038 and 0058, at `19316292b`; dissent by claude-opus-5-6 at xhigh effort.
