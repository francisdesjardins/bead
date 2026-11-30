# 0058 — beadc init writes a contract or one service that runs, and generate writes the wiring its choices give

- **Status**: accepted
- **Scope**: `beadc init`: its two levels, a contract and a service, its flags and its refusals,
  the files it writes in each language and layout, `BEADC-TODO.md`, a second init's rules and its
  all-or-nothing; `beadc.yaml`'s keys `init`, `contract` and `source.contract`, a transport's
  `kind`, `client.transports` and `wiring`, and the refusals `CONTRACT_VERSION_DIFFERS`,
  `CONTRACT_ROOT_OUTSIDE`, `WIRING_KIND_MISSING`, `WIRING_KIND_TWICE`, `WIRING_TWICE` and
  `WIRING_KIND_AHEAD`; the generated `<Name>Resolvers` and `<Name>CommandResolvers` on every side,
  and the TypeScript side's `ServiceCommandResolvers`; the wiring, `bead_wiring.ts`,
  `BeadWiring.cs` and `bead_wiring.rs`; the contract with generated code 9; CI's `init` job,
  `tools/check-init.mjs` and `tools/init-rows.json`. The builder, its outputs, its targets, the
  files it owns and the names a target reserves stay
  [0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)'s;
  an output's selections and its server's transports
  [0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)'s;
  the layer a generated class stands on and the counter's rule
  [0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)'s;
  the join [0036](0036-an-in-memory-transport-joins-two-routers-of-one-process-and-a-server-takes-several-transports-through-one.md)'s;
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
the same for every contract, and `examples/hello`'s three halves each write it by hand.

**A forgotten resolver fails late.** A server registers each resolver by `on`, one at a time
([0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)).
A procedure with no resolver is answered `PROCEDURE_UNKNOWN` at run time (spec 9.2), and nothing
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
- **NIST SP 800-142**, "Practical Combinatorial Testing": a 2-way covering array holds every pair
  of two factors' levels in some row. **AETG** (Cohen, Dalal, Fredman and Patton, IEEE TSE 23(7), 1997) builds one by a greedy pass.
- **npm's `before`** config installs only versions published on or before a date. **The Cargo
  Book**, "Cargo.toml vs Cargo.lock": a binary commits its lock, and a lock's versions are kept
  where the manifest still allows them. **NuGet** resolves a reference's lowest applicable version,
  and never extracts again a version its global packages folder holds.
- **git-config(1)**'s `url.<base>.insteadOf`, set for one run by `GIT_CONFIG_COUNT`, and Cargo's
  `net.git-fetch-with-cli`, which hands the fetch to git.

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

## Decision

### Two levels, by their flags

```text
beadc init <name>                                  # a contract
beadc init <name> --language typescript|csharp|rust
           [--server websocket] [--client websocket]
           [--layout file|procedure] [--contract <folder>] [--procedure <selector>]…
```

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

**Every refusal exits 2 before any write**: each of the builder's, an unknown kind, a kind the
wiring is not written over, a `--contract` outside the folder, naming the image's mount as
`generate` does, a `--contract` folder whose `beadc.yaml` holds no `contract.version`, a selector
that matches nothing (`SELECTOR_UNMATCHED`), and a contract `check` refuses.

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
    out: gen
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
- **`wiring: {}`** is allowed on one output of a file (`WIRING_TWICE`, which names several services
  in one folder as ahead). Under it, two server keys of `websocket`, or two of `http`, are refused
  (`WIRING_KIND_TWICE`): one join takes one transport of a type (spec 15.14). The wiring is written
  over WebSocket, and an output with `wiring` whose transports name another kind is refused
  (`WIRING_KIND_AHEAD`).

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
into place, all or nothing. beadc's own files go under `gen/`, Rust's under `src/generated`.

| File                   | TypeScript                                                                                                                            | C#                                                                                                                                                       | Rust                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| manifest               | `package.json`: `type: module`; `start: node --env-file-if-exists=.env src/main.ts`; `check: tsc --noEmit`; `engines.node: >=24.9`    | `<Name>.csproj`: `net10.0`, `Nullable`, `ImplicitUsings`, `TreatWarningsAsErrors`; `nuget.config`: `bead-release/`, with `packageSourceMapping` `Bead.*` | `Cargo.toml`: edition 2024, `rust-version = "1.99.1"`, no `[lints]` table                  |
| toolchain pin          | none                                                                                                                                  | none, no `global.json`                                                                                                                                   | none, no `rust-toolchain.toml`                                                             |
| compiler settings      | `tsconfig.json`: Node's own, `module: nodenext`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `noEmit` | in the `.csproj`                                                                                                                                         | in `Cargo.toml`                                                                            |
| main, written once     | `src/main.ts`                                                                                                                         | `Program.cs`                                                                                                                                             | `src/main.rs`                                                                              |
| resolvers, `file`      | `src/resolvers.ts`                                                                                                                    | `Resolvers.cs`                                                                                                                                           | `src/resolvers.rs`                                                                         |
| resolvers, `procedure` | `src/resolvers/<service>/<procedure>.ts`, `…/index.ts`                                                                                | `Resolvers/<Service>/<Procedure>.cs`, `…/<Service>ResolversOf.cs`                                                                                        | `src/resolvers.rs`, `src/resolvers/<service>.rs`, `src/resolvers/<service>/<procedure>.rs` |
| command resolvers      | `src/commands.ts`, or a folder as above                                                                                               | `Commands.cs`, or a folder                                                                                                                               | `src/commands.rs`, or a folder                                                             |
| calls                  | `src/calls.ts`                                                                                                                        | `Calls.cs`                                                                                                                                               | `src/calls.rs`                                                                             |
| git lines              | `node_modules/`, `bead-release/`, `.beadc/`, `.env`                                                                                   | `bin/`, `obj/`, `bead-release/`, `.beadc/`, `.env`                                                                                                       | `/target/`, `.beadc/`, `.env`                                                              |
| `BEADC-TODO.md`        | written and printed, git-ignored                                                                                                      | the same                                                                                                                                                 | the same                                                                                   |

**Each dependency is the least the choices need**, at the floor its side states, which
`tools/check-examples.mjs` holds to that side's manifest:

| Choice             | TypeScript                                                                                                                                                               | C#                                                          | Rust                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| always             | `@francisdesjardins/bead`: `file:bead-release/francisdesjardins-bead-<v>.tgz`; dev: `typescript` `^7.0.2`, the side's `typescript-7` alias, and `@types/node` `^24.19.2` | `Bead.Core` through the transport packages, `Version="<v>"` | `bead`, `package = "francisdesjardins-bead"`, by git at `tag = "v<v>"`; `tokio = { version = "1", features = ["rt-multi-thread", "signal"] }` |
| a `proto` binding  | `@bufbuild/protobuf` `^2.17.0`, the side's peer                                                                                                                          | `Bead.Protobuf`; `Google.Protobuf` at `protoc.json`'s floor | `bead-protobuf`, by git at the tag; `buffa` and `buffa-descriptor` at `protoc-gen-buffa.json`'s pin                                           |
| `websocket` server | `ws` `^8.23.0`, a peer, and `@types/ws` `^8.18.2`, the side's devDependency                                                                                              | `Bead.Transport.WebSockets`                                 | the feature `websocket`                                                                                                                       |
| `websocket` client | `ws` and `@types/ws`, as the server; `main` hands `ws` as the transport's `WebSocket`                                                                                    | `Bead.Transport.WebSockets`                                 | the feature `websocket`                                                                                                                       |

`<v>` is the running beadc's version. There is no framework, CLI library, DI container or logger.

**A consumer gets Bead the release's way**: the release's TypeScript tarball, or its `.nupkg`s,
downloaded into `bead-release/`, which one `sha256sum -c SHA256SUMS` checks. Rust comes by its git
tag. `BEADC-TODO.md` gives the lines, the root README's "Check the release's archives" among them,
the line that loads `.env` under PowerShell and under sh, and "commit `package-lock.json` /
`Cargo.lock`".

**A resolver that is not written yet fails its call.** TypeScript throws
`new Error('TODO: answer <procedure>')`, C# throws `new NotImplementedException("TODO: answer
<procedure>")`, and Rust returns `Err(ResolverError::other("TODO: answer <procedure>"))`, never
`todo!()`. Spec 9.0 and 9.5 then answer `PROCEDURE_FAILED`, with no detail, and report the error,
which `main` prints. A command's resolver and a procedure that notifies are written the same way,
the latter's comment naming the service's notifier (`hello.notify.countDown`, `Notify.CountDown`,
`notify().count_down`). **A hook** refuses every call with the detail `the hook <name> is not
written yet`. **Init's own contract** is the one exception: its `Echo` is written whole, answering
its request's text, so a call crosses a result's encode and decode.

**The calls** make each request, and each procedure that notifies, once, with its request's
default, and print what each answered, a failure among them. They then register each notification
and print each one until the client stops.

**Main** runs the same steps on every side:

1. It reads each deployment's decision from the environment, with a loopback default, and reads no
   `.env` itself. `<KEY>` is the transport's key in upper snake case: `webSocket` gives
   `WEB_SOCKET`.

   | Variable                             | For                            | Default             |
   | ------------------------------------ | ------------------------------ | ------------------- |
   | `BEAD_<KEY>_LISTEN_HOST`             | a server transport `websocket` | `127.0.0.1`         |
   | `BEAD_<KEY>_LISTEN_PORT`             | the same                       | `8411`, never 0     |
   | `BEAD_<KEY>_HOST`, `BEAD_<KEY>_PORT` | a client transport `websocket` | `127.0.0.1`, `8411` |

   A service of both sides gets defaults that meet, so after init one process calls its own server.

2. It calls `createWiring`, then `start`. It registers a listener that prints every report, the
   router's and the transport's, as `examples/hello`'s servers do, and prints each address.
3. On the client side, it runs the calls.
4. On the server side, it serves until `SIGINT` or `SIGTERM`, then stops: TypeScript by
   `process.once`, C# by `PosixSignalRegistration`, Rust by `tokio::signal::ctrl_c()` everywhere
   and `tokio::signal::unix::signal(SignalKind::terminate())` under `#[cfg(unix)]`. A client alone
   exits after its calls.

### The layouts

- **TypeScript: a resolver module exports a factory over its service**, so it reaches `command`
  and `notify`: `export const sayHello = <Data>(hello: HelloServer<Data>):
  HelloResolvers['sayHello'] => …`. The index is `({ sayHello: sayHello(hello), … }) satisfies
  HelloResolvers`.
- **C#: a record of `required` delegates**, `<Service>Resolvers`. In the `procedure` layout, each
  procedure is a static class with `Of<TData>(HelloServer<TData>)`.
- **Rust: `src/resolvers.rs` beside `src/resolvers/`**, never `mod.rs`. Each procedure is a free
  function `of(&HelloServer) -> ResolverCallback<…>`.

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

Registration by `on` stays.

**The wiring** is one file for an output with `wiring`, under beadc's header: `bead_wiring.ts` at
the output's root; `BeadWiring.cs` in the first service's namespace, beside `BeadServed.cs`; and
`bead_wiring.rs`, the module `bead_wiring`, which `mod.rs` mounts under `#[rustfmt::skip]`. In
order, it:

1. makes each server transport by its kind's factory, passing the caller's options with
   `procedures` from `bead_served`;
2. joins them (spec 15.14);
3. makes the server and each service class, registers each resolver of the record, one line a
   procedure, and offers each service;
4. makes one client per client transport, each service's client class over it, and registers its
   command resolvers from the record.

`start` starts each server transport in key order, then connects each client, and returns each
address by key. `stop` runs in reverse. The wiring decides no port, host, TLS, credential, name or
limit: each is an option.

Its options are a record of services and a record of transports, every member required. A service
takes its server's options, a factory of its `<Name>Resolvers` over its server class, a factory of
its `<Name>CommandResolvers` over its client class where its client holds a command, and its client's
options. A transport takes its factory's options, its `procedures` aside, and its start's or its
connect's. On the TypeScript side, `createWiring<Data>(options: IWiringOptions<Data>):
IWiring<Data>`, an `AsyncDisposable` holding `server`, `services`, `clients`, `start` and `stop`. On
the C# side, `new BeadWiring<TData>(BeadWiringOptions<TData>)`, each record a sealed class of
`required` members, holding `Server`, `Services`, `Clients`, `Start()`, `Stop()` and
`DisposeAsync()`. On the Rust side, `Wiring::new(&WiringOptions)`, which gives a
`::bead::ProgrammerError`; `start`, which gives a `WiringStartError`, `Start` a server transport's
`RouterError` or `Connect` a client's `TransportError`; and `stop`, which gives a `RouterError`.
`WiringOptions` is `#[non_exhaustive]`, made by `new(services, transports)`; a service's factories
are `Arc<dyn Fn(&HelloServer) -> HelloResolvers + Send + Sync>` and the same over `&HelloClient`;
every option type taken by `&` is `Clone`.

**A transport added to `beadc.yaml` adds a required member**, so `main` stops compiling until it is
given (TS2741, CS9035, E0063).

**Contract 9.** The wiring names `GENERATED_CODE_SUPPORTS_VERSION_9`,
`GeneratedCode.SupportsVersion9` or `bead::GENERATED_CODE_SUPPORTS_VERSION_9`. On the TypeScript
side, every `_bead.ts` that prints a `<Name>CommandResolvers` names 9 too, since it imports
`ServiceCommandResolvers`, which a runtime of contract 8 lacks. The C# and Rust records stand on
callback types every runtime of contract 7 holds, so a C# or Rust service file keeps 7
([0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)).

**Owned kinds and `clean`.** The three wiring files join the files beadc owns: read by their header,
taken out under `clean`, and refused where there is no header
([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)).

**Names a target reserves**, for every contract, `wiring` or not: on the C# side, a type whose name
starts with `BeadWiring` in the namespace `BeadWiring.cs` is written in, and `<Name>Resolvers` and
`<Name>CommandResolvers` in a service's namespace; on the TypeScript and Rust sides, each target's
rule for a name it prints holds `<Name>CommandResolvers` as it holds `<Name>Resolvers`.

### A second init

Init reads the choices, `init`, `contract` and the output that holds `wiring`, and never which
files are there.

| Case                                                          | What init does                                                                                                  |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| the same choices, or a subset                                 | writes nothing, prints `nothing to add`, exit 0                                                                 |
| a contract's folder, `init` with no outputs, and `--language` | adds the service, its contract the folder's own                                                                 |
| a contrary name, language, layout or contract                 | refuses, exit 2, naming each difference: `init.layout is file; --layout procedure differs`                      |
| a planned file that is there and is not beadc's own           | refuses, exit 2, naming it                                                                                      |
| a procedure the contract gained since                         | no file: the compiler names its missing member                                                                  |
| a choice absent from the command line                         | no removal; removing is an edit of `beadc.yaml`                                                                 |
| a `beadc.yaml` with no `init`                                 | refused, exit 2: "beadc.yaml holds no init choices: init writes into a folder it made", as `cargo init` refuses |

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

**The contract.** Each row runs on init's own: `beadc init demo …`, so one name writes one
`.proto` byte for byte and the rows talk to each other.

**The job.** `init` runs `tools/check-init.mjs` over each row whose choices init writes: rows 1, 2
and 3, TypeScript in the `file` layout and C# and Rust in `procedure`, each a server and a client
over WebSocket on init's own contract. Each row:

1. is written by init from an empty folder;
2. passes `generate --check`;
3. resolves once: npm by `npm install --before=<the commit's date less 3 days>`, Dependabot's
   shortest cooldown, which every floor init writes has passed; Cargo from the project's
   `Cargo.lock` seeded with `implementations/rust/Cargo.lock`, then an unlocked `cargo fetch`,
   which keeps a locked version the manifest allows; NuGet by its exact references;
4. passes its gates, locked: `tsc --noEmit`, `dotnet build` under `TreatWarningsAsErrors`, `cargo
   clippy --all-targets --locked -- -D warnings`;
5. runs its client against each row's server, itself among them, nine runs, six across languages,
   each checking the whole line `echo: `, `Echo`'s answer to its request's default, the empty
   text;
6. on Linux, stops its server by `SIGTERM`, which ends it with exit 0 within 15 s.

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
before its tag. Nothing init
wrote is edited.

### Where the user's decisions are carried out differently

| Decision                                                        | As carried out                                                                                                                                                 | Why                                                                                                 |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| an empty resolver per procedure; after generate, a call answers | each resolver fails until it is written: a call is answered `PROCEDURE_FAILED`, and its report names the TODO; only init's own contract's `Echo` answers whole | ASVS V4.1.5; gRPC's `Unimplemented`, OpenAPI Generator's 501; spec 9.0 and 9.5                      |
| `beadc.yaml` names the contract, its version and its subset     | `source.contract: { path, version }`, held against the contract's own `contract.version`                                                                       | SemVer 2.0.0                                                                                        |
| the contract by a pinned git commit                             | the commit by a submodule's gitlink, outside beadc; beadc reads the path, holds the version and, by the blueprint, the content                                 | no git in the image; gitsubmodules(7)                                                               |
| dependencies added by `npm`, `dotnet add package`, `cargo add`  | the first init writes each manifest whole                                                                                                                      | no SDK and no network in the image; `dotnet new`, `cargo generate` and `npm create` write manifests |
| after init it compiles; after generate a call answers           | init ends by generating, so both hold after init                                                                                                               | `main` imports `gen/`, which only generate writes                                                   |
| `export const open: SessionResolvers['open']`                   | a factory over the service, `(hello) => HelloResolvers['open']`                                                                                                | a resolver's `command` and `notify` are its service's                                               |
| C#: a `partial class`, or a class per handler                   | a record of `required` delegates; a static class per handler in `procedure`                                                                                    | one surface ([0047](0047-every-side-shows-one-public-surface.md)); CS9035                           |
| Rust: wired in `mod.rs`                                         | `resolvers.rs` beside `resolvers/`                                                                                                                             | edition 2018's layout; `mod_module_files`                                                           |
| an interactive form, or flags                                   | flags only                                                                                                                                                     | no terminal under the wrappers; clig.dev                                                            |
| one main per transport                                          | one `main` per service, one option block per transport in it                                                                                                   | the wiring joins a service's transports in one server                                               |
| writes through a temporary folder                               | a staging folder inside the project                                                                                                                            | `EXDEV` from the image's tmpfs                                                                      |
| the module named `createMesh`                                   | `createWiring`, the user's choice once the Tenth Man raised it                                                                                                 | [0021](0021-a-broker-is-a-transport-and-bead-is-never-a-network.md): Bead is never a network        |

### Ahead

- the wiring and init over HTTP, with a gateway on the in-memory transport, and over MQTT 5 and
  AMQP 1.0, one broker transport a kind serving each of its keys as one of its names, `main` giving
  each name, with a compose file that starts the broker and no secret derived into a committed
  file; the signatures of their records in the wiring, by a round of their own;
- a second init that adds a side, a transport, a gateway or a selector, its files alone, and
  rewrites `BEADC-TODO.md`;
- several services in one folder, `wiring` on several outputs;
- a local workspace of several services: a generated `compose.yaml`, then a Procfile;
- a contract fetched by the wrappers from a git commit, and a contract as a package;
- a service in a page;
- removing a choice by init;
- Rust's init over AMQP 1.0, after Rust's AMQP 1.0 binding.

One server joins one WebSocket transport and one HTTP transport at most (spec 15.14), so one wiring
holds one socket transport of each kind. Two sockets of one kind are two servers in one process,
which is the case of several bases, ahead.

## Consequences

- **What a peer receives does not change.** No envelope, no code, no conversation
  ([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)):
  the wiring calls the public factories, and the records type the service layer that exists.
- **`beadc init <name>` changes meaning.** It writes a contract alone, and no longer an output for
  every language. A project that relied on the old form writes its outputs by hand, or runs init
  once per language in a folder of its own.
- **A new name can break a contract's C# build.** A message or an enum named as a service's
  `<Name>Resolvers` or `<Name>CommandResolvers`, or starting with `BeadWiring` in the wiring's
  namespace, is refused by `check` (`NAME_TARGET`), whether a project names `wiring` or not.
- **Generated TypeScript that prints a command record needs contract 9**: a runtime of contract 8
  fails on the counter (TS2724), which moves `examples/hello`'s and the interop's contract line.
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

**Its gates** ([0006](0006-a-rule-has-its-gate.md)): the builder's tests of init, of the keys, of
the wiring's rules and of the records; the goldens of the wiring and their consumers, a record
missing a resolver and a wiring missing a transport each a compile error on every side
(`yarn type-check`, `Bead.Goldens.Tests`, `bead-goldens`); `tools/check-examples.mjs`, which holds
the dependencies' table to the sides' manifests; the `init` job, `tools/check-init.mjs` and its
`--rows`; `builder-image`'s run of init through each wrapper; and the twins of the counter.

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
| **T3.** A TypeScript client on Node's globals cannot take TLS or a credential, and asks the resolver for a localhost name.                                                                                                               | **Accepted.** Verified: the WebSocket client refuses `tls` beside a constructor without `ws`'s shape, and the matrix's rows on a credential over Node's global and a localhost name without undici. A WebSocket client depends on `ws` and `@types/ws`, and `main` hands `ws` as its transport's `WebSocket`. An HTTP client, ahead, depends on `undici`. Both are peers the side declares.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **T4.** The nine rows are not a 2-way covering set: 72 of 232 pairs are uncovered, no row passes `--procedure`, every row holds WebSocket, and no server-only row lacks a gateway.                                                       | **In part.** The coverage is verified and accepted. The rows are drawn by AETG's greedy pass, the three rows of one service that runs seeded first, under two more constraints. First, every transport of a client-only row is served on its contract: the objection's twelve hold a C# client on init's own contract over HTTP with no such server. Second, a layout counts only where a resolver file is written. With C#'s and Rust's seeded in `procedure`, each language writes a server's resolvers in both layouts. Each client-only row passes `--procedure`, and one row is broker-only. The committed input holds thirteen rows, and the job runs each row whose choices init writes. Refused: ACTS or PICT in CI. The committed input and `check-init.mjs --rows`, which fails on an uncovered pair, hold the property without a new tool. |
| **T5.** An empty resolver answering its result's default fails open, and leaves the `legacyRequired` case open.                                                                                                                          | **Accepted.** Verified: spec 9.0 and 9.5. Run on three sides: a resolver that throws, or `Err(ResolverError::other)` in Rust, answers `PROCEDURE_FAILED` and is reported. Init's own `Echo` stays written whole, so a call crosses a result's encode and decode. What is given up: an init project over a contract not its own crosses no `proto` result; only hello's 36 pairs do.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **T6.** The versions do not all come from pins beadc holds: `ws`, `@types/ws`, `mqtt`, `rhea`, `undici` and tokio are not in the image.                                                                                                  | **Accepted.** Verified: `builder/Dockerfile` and `builder/package.json`. Init writes the TypeScript side's `peerDependencies` ranges, which Dependabot never moves, its devDependency ranges for `@types/ws` and `@types/node`, `^7.0.2` for its `typescript-7` alias, and tokio by its major. `tools/check-examples.mjs` holds the table to the sides' manifests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **T7.** Contract 9 must be named by each TypeScript `_bead.ts` that prints a command record. `./service` cannot print one.                                                                                                               | **Accepted.** Verified: `generated-code.ts`, and `service.ts` exports no `RouterClientConnectionHandle`. `ServiceCommandResolvers` is the runtime's. Each TypeScript file printing a command record names 9, which moves hello's and the interop's contract line.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **T8.** `WIRING_KIND_TWICE` refuses two names of one broker transport, which 0048 and spec 15.14 allow.                                                                                                                                  | **In part.** Verified: [0048](0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)'s "one name of a broker's", and the broker transport's `names` and `proceduresByName`. Under the wiring over a broker, ahead, one broker kind's keys make one transport, each key a name, `proceduresByName` from `SERVED_PROCEDURES`. `WIRING_KIND_TWICE` holds for `websocket` and `http` alone. Changed from the remedy: the broker's name is not the key. With `--server mqtt` the key is `mqtt`, so the name is a parameter `main` gives, `BEAD_<KEY>_NAME`, `init.name` by default.                                                                                                                                                                                                                         |
| **T9.** `beadc.yaml` names no contract version, though the user decided it does.                                                                                                                                                         | **Accepted.** The contract's file holds `contract.version` (SemVer 2.0.0). The service's `source.contract` holds `{ path, version }`, and `check`, `blueprint` and `generate` refuse a difference. It is a file read, so it holds in the image and for a copy or a subtree.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **T10.** One variable sets a both-sided service's listening port and the port its client calls.                                                                                                                                          | **Accepted.** `BEAD_<KEY>_LISTEN_HOST` and `BEAD_<KEY>_LISTEN_PORT` for a server, `BEAD_<KEY>_HOST` and `BEAD_<KEY>_PORT` for a client. Their defaults meet. The listening host serves a deployed service (twelve-factor VII).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **T11.** The broker's secret is split between a committed hash and an ignored password; Mosquitto meets the Windows bind-mount trap; C# and Rust cannot read `.env`.                                                                     | **Accepted.** Verified: `tools/mqtt-broker.mjs` and `tools/amqp-broker.mjs`. The broker's files are ahead, and in them no secret is derived into a committed file: `.env` is ignored, `.env.example` names the variables, Compose interpolates `.env`, and Mosquitto hashes each password at its start, in its container. Main reads the environment alone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **T12.** The job runs on Linux alone, a `SIGTERM` wait through `tokio::signal::unix` does not compile on Windows, the path margin is thin, and Node 24.9 is not run.                                                                     | **Accepted.** Rows 1 to 3 run on `windows-2025` and row 1 on Node 24.9, with no broker legs there. Rust waits on `ctrl_c()`, and on `SIGTERM` under `#[cfg(unix)]`. Windows gives a child no `SIGTERM`, so there the harness ends the process, and the clean stop is Linux's leg. The path margin is a platform row of the matrix, held under the default `CARGO_HOME`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **T13.** All or nothing breaks on a second init: `gen/` is full, the undo deletes regenerated files, and `clean` never sees `.beadc/init-*`.                                                                                             | **Accepted.** Verified: `clean`'s walk, and `generate`'s test of a file beadc owns. A file under beadc's header is exempt from the refusal. Each replaced path is moved aside into the staging folder first, and moved back on a failure. Init sweeps the stale staging folders first, and `clean` does too, with a test.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **T14.** A contract made by init cannot take a service in its folder, and `init <name>` changes meaning silently.                                                                                                                        | **Accepted.** Verified: init wrote over no file, `beadc.yaml` among them. The contract init writes `init: { beadc, name }`, and a service init over it is one more choice. The CHANGELOG's Changed line says it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **T15.** `createMesh` names the network [0021](0021-a-broker-is-a-transport-and-bead-is-never-a-network.md) says Bead never is. The module discovers and routes nothing.                                                                 | **In part: put to the user.** Verified: 0021's "a network of Bead's own: nodes that route envelopes between them, find each other", and CNCF's glossary, which gives a service mesh discovery, routing and mTLS between services. The user took the recommendation: `createWiring`, `BeadWiring<TData>`, `Wiring::new`, `bead_wiring`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **T16.** The scaffold pins Bead's development toolchains on the user's project.                                                                                                                                                          | **Accepted.** Verified: hello's `global.json` is `rollForward: disable` at 10.0.404. Init writes the floors alone: `net10.0`, `rust-version = "1.99.1"`, the Rust side's own floor, and `engines.node >=24.9`. CI pins its toolchains as it does for the rest of the repository.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **T17.** The round would settle signatures nothing has run, and its list of what is ahead omits the one-socket-a-kind limit.                                                                                                             | **Accepted.** The one-transport signature ran whole in TypeScript and Rust, which corrected Rust's start error to `WiringStartError`, and its options, `Start` and `DisposeAsync` ran in C#. The records of HTTP, the brokers and the gateway in the wiring are ahead, by a round of their own. Ahead states that one wiring holds one socket transport of each kind.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
