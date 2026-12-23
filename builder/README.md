# beadc, Bead's builder

beadc reads the services a `.proto` declares with Bead's options, compiles it with buf, and resolves
it into a **blueprint**, `bead-blueprint/1`: each service and its procedures in the runtime's
words, with no default and no inheritance left to interpret
([decision 0022](../docs/decisions/0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)),
and, under the feature `validate`, the rules protovalidate's options give a request's message, which
each target compiles into a validator of its language
([decision 0035](../docs/decisions/0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md),
[payload rules](#payload-rules)).
`beadc check` refuses a `.proto` or a blueprint by rule name; `beadc blueprint` writes a blueprint
in its one form, and with `--check` holds one to it; `beadc generate` writes, from a blueprint, a
typed server where only resolvers are written and a client holding a requester of each procedure by
its name, in TypeScript, in C# and in Rust, and with `--check` holds them to it; `beadc breaking`
holds a project to its last release. The format's schema is the spec's,
[`spec/schemas/bead-blueprint.schema.json`](../spec/schemas/bead-blueprint.schema.json), and the
interop's blueprint, [`spec/interop-blueprint.json`](../spec/interop-blueprint.json), is what
[`test/fixtures/bead/interop/v1/interop.proto`](test/fixtures/bead/interop/v1/interop.proto) gives,
byte for byte, its `proto` members left out.

beadc runs on Node from this folder, as written: `node src/cli.ts`. It reads the spec's version and
the format's schemas from [`spec/`](../spec/) in place, beside `builder/`.

## Building and testing

The builder is a Yarn project of its own
([decision 0005](../docs/decisions/0005-a-toolchain-per-language.md)), on Node 24.9 or later, its
Yarn release vendored:

```sh
yarn install --immutable
export BEADC_PROTOC="$(node tools/fetch-protoc.mjs)"   # protoc, by its pin
export BEADC_PROTOC_GEN_BUFFA="$(node tools/fetch-protoc-gen-buffa.mjs)"   # protoc-gen-buffa, by its pin
yarn check        # types, the goldens' types, lint, format, buf's lint and format, the options' generated code, what reads beadc.yaml kept pure
yarn test         # beadc's tests, the targets' goldens among them
node src/cli.ts check ../spec/interop-blueprint.json
node src/cli.ts blueprint --check ../spec/interop-blueprint.json
```

| Script               | What it runs                                                                                                                                                                                                                                                                                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `yarn type-check`    | TypeScript 7 over `src/` and the fuzz target, `tools/fuzz/blueprint.ts`, under the TypeScript side's strictness and Node's module system, `nodenext`; then over the target's goldens, as a consumer compiles them, against `@bufbuild/protobuf`'s pin and its floor                                                                                            |
| `yarn lint`          | oxlint, type-aware, the TypeScript side's lint surface by reference                                                                                                                                                                                                                                                                                            |
| `yarn format:check`  | oxfmt, the TypeScript side's options, copied                                                                                                                                                                                                                                                                                                                   |
| `yarn buf:lint`      | `buf lint` over [`buf.yaml`](buf.yaml)'s modules: `proto/`, `test/fixtures/` and `test/messages/`                                                                                                                                                                                                                                                              |
| `yarn buf:format`    | `buf format --diff --exit-code` over the same                                                                                                                                                                                                                                                                                                                  |
| `yarn options:check` | `src/generated/bead/options_pb.ts` and `src/generated/buf/validate/validate_pb.ts`, the code the front end reads Bead's options and protovalidate's through, written again apart and compared; `yarn options:generate` writes them in place                                                                                                                    |
| `yarn pure:check`    | `src/config.ts`, `src/model/selection.ts` and `src/model/check-rust.ts`, which a page takes to build a `beadc.yaml`, their imports walked: none reaches the platform, `node:` or a package but `yaml`                                                                                                                                                          |
| `yarn unicode:check` | `src/patterns/unicode.ts`, beadc's Unicode tables, written again from the UCD files `../spec/generators/ucd.json` pins, each held to its sha256, and compared; `yarn unicode:generate` writes it in place                                                                                                                                                      |
| `yarn test`          | Playwright's runner, no browser: one test file a module, in `__tests__/` beside it; `BEADC_WRITE_GOLDEN=1 yarn test` writes the targets' goldens again; a test that runs protoc or protoc-gen-buffa skips, with its reason, where none of the pin's version is found, and fails instead under `BEADC_PROTOC_REQUIRED=1` or `BEADC_PROTOC_GEN_BUFFA_REQUIRED=1` |
| `yarn test:coverage` | the same under c8                                                                                                                                                                                                                                                                                                                                              |

**The pins are the TypeScript side's.** `@bufbuild/buf`, `@bufbuild/protobuf`,
`@bufbuild/protoc-gen-es`, TypeScript, oxlint, oxlint-tsgolint, oxfmt, Playwright, c8 and
`@types/node` take the descriptors `implementations/typescript/package.json` writes, and
`yarn.lock` locks each package the two projects share at the version the TypeScript side's lock
holds; `@bufbuild/protoplugin`, which the target is written on, takes the version protoc-gen-es
depends on. Where a caret would resolve higher here, `yarn set resolution` locks it to the
TypeScript side's version, oxlint's, say:

```sh
yarn set resolution oxlint@npm:^1.90.0 npm:1.90.0
yarn install --immutable
```

An upgrade moves both projects in one change: the descriptor in both `package.json`, then each
lock, the builder's resolution set again to the TypeScript side's locked version.

**The blueprint reader is fuzzed by hand and every week**, guided by coverage, from
[`tools/fuzz/`](tools/fuzz/blueprint.ts), a Yarn project of its own that `yarn install` there
installs, so neither this project's install nor a pull request's CI fetches Jazzer.js; the root's
`tools/fuzz.mjs` seeds, bundles and runs it ([Fuzzing](../docs/maintaining.md#fuzzing)).

**protoc is pinned by [`protoc.json`](protoc.json)**: its version, 36.2, the oldest Google.Protobuf
the C# it writes runs on, 3.36.2, the runtime its release pairs it with, and each release archive's
sha256. beadc runs the protoc `BEADC_PROTOC` names, or `protoc` on the path, only where a C# output
generates messages, and refuses one of another version, which writes other code.
[`tools/fetch-protoc.mjs`](tools/fetch-protoc.mjs) downloads this platform's archive from
protobuf's release, checks its sha256 before it reads it, extracts it into `.protoc/<version>/`,
which git ignores, and prints the executable's path. An upgrade moves `protoc.json` whole, its
version, its floor and its sums, and writes the C# goldens again. **protoc-gen-buffa is pinned
the same way**, by [`protoc-gen-buffa.json`](protoc-gen-buffa.json), for a Rust output's messages
([The Rust target](#the-rust-target)).

## The commands

| Command                                                                              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `beadc check [<root or blueprint>]`                                                  | Runs [the rules](#the-rules) over the input named, a folder of `.proto` files or a blueprint's file, or over `beadc.yaml`'s source                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `beadc blueprint [<root or blueprint>] -o <file>`                                    | Runs `check`, and writes nothing on an error; otherwise writes the blueprint in [its form](#the-form), encoded whole, then moved over the file. `--descriptor-set-out` writes buf's set                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `beadc blueprint --check [<root or blueprint>] [-o <file>]`                          | Writes nothing: holds the file `-o` names, or the blueprint given, to the blueprint in its form, naming the first line off, an array out of its order, a missing final line feed or a byte order mark                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `beadc generate`                                                                     | Runs `check` over `beadc.yaml`'s source, and writes nothing on an error, nor where an output's target does not generate a feature the blueprint requires (`FEATURE_UNGENERATED`), a route table its output asks (`HTTP_UNGENERATED`) or a kind its wiring makes (`WIRING_UNGENERATED`), nor where two rules tie or one takes a path a gateway keeps (`HTTP_ROUTE_OVERLAP`, `HTTP_ROUTE_RESERVED`), nor where an output's selections name what they cannot hold or select nothing (`SELECTOR_UNMATCHED`, `SELECTION_EMPTY`, `GATEWAY_EMPTY`); otherwise writes each output `beadc.yaml` names, the OpenAPI document `openapi.out` names, and for a `.proto` source the blueprint it names and the editor's copy of the options, Bead's, protovalidate's and googleapis' `google/api` pair, each file encoded whole, then moved over the one it replaces; refuses, before it writes anything, a file outside its output's folder, where a blueprint's `proto.file` climbs out of it, as protoc refuses a plugin's `..`, and two files at one path, compared as a system that folds case compares them, naming both sources; under `clean`, takes out of each output's folder a file of a kind it writes that it no longer writes, read by its first lines, and prints each, `beadc: generate takes out <path>: <source> no longer gives it`; without `clean`, leaves a `_bead.ts`, a `bead_http.ts`, a `bead_served.ts`, a `bead_wiring.ts` or a `.cs` under beadc's own header it no longer writes, and prints it, `beadc: generate leaves <path>: …` |
| `beadc generate --check`                                                             | Writes nothing: holds each file `generate` writes to what it would write, CRLF read as LF, naming a file that differs at its first line off, a file missing, and, under `clean`, a file of a kind `generate` writes in an output's folder that it would not write, without it, one under beadc's own header; never the editor's copy, and never a file under an output's `bin/`, `obj/` or `node_modules/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `beadc breaking [<root or blueprint>] --against <folder, - or blueprint>`            | Runs `check` over the input, then holds it to the earlier `--against` names, by [the breaking rules](#breaking), `API`'s by default or `--category WIRE`'s; prints each finding, Bead's and buf's, with its pointer, and writes nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `beadc init <name>`                                                                  | Writes a contract in the folder it runs in ([decision 0058](../docs/decisions/0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)): its `beadc.yaml`, which holds `init`, `contract.version` `0.1.0`, `source` and `blueprint`, and no output; `proto/<name>/v1/<name>.proto`, one service that `check` passes and buf's STANDARD lint takes; buf's `buf.yaml` for an editor; the editor's copy of the options; the wrappers `beadc.sh`, executable, and `beadc.ps1`; and appends to `.gitignore` and `.gitattributes` each line they lack. `check` and `blueprint` pass on it. It writes over no file, every path looked at first, but a wrapper byte for byte the one it would write, which it keeps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `beadc init <name> --language typescript\|csharp\|rust --server\|--client websocket` | Writes one service in that language at the folder's root, which compiles, starts and answers ([a service](#a-service)); in a contract's folder, adds the service, its contract the folder's own; where `beadc.yaml` holds these choices already, or more, writes nothing and prints `nothing to add`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `beadc wrapper beadc.sh\|beadc.ps1`                                                  | Prints the wrapper named, filled with beadc's version, and nothing else: it reads and writes no file, so the image's first run needs no mount ([the image and its wrappers](#the-image-and-its-wrappers))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `beadc clean [--all]`                                                                | Takes out the stale work areas under the system's temporary folder at once, never a running process's, and prints each with its bytes, `beadc: clean takes out <path>, <n> bytes`, then their count and total; `--all` also takes out an area without a marker once it is a minute old. It also takes out, under the folder that holds `beadc.yaml`, each `.beadc/init-<id>/` an init left whose run is gone, `beadc: clean takes out <path>, an init's staging gone`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `beadc version`                                                                      | beadc's version, buf's, protobuf-es's, protoplugin's, protoc-gen-es's, protoc's, `protoc 36.2`, or another's beside the pin, `protoc 35.1, pinned 36.2`, or `protoc none, pinned 36.2`, the format, the spec's version and the options' number                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Flags: `--error-format text|json|github`, `--fail-on-warning`, `--except <RULE>`, which leaves out a
warning by its name and never an error; on `breaking`, any finding, `<RULE>@<subject>`, a subject
as its finding's line prints it, buf's as `buf:<RULE>@<path>`
([breaking](#breaking)); `--against` and `--category WIRE|API`, `breaking`'s, and refused on another
command; `--language`, `--server`, `--client`, `--gateway`, `--layout`, `--contract` and `--procedure`, `init`'s ([a service](#a-service)); `--all`, `clean`'s; `--help` prints the usage. `--against-ref` is the wrappers' own: on Node, beadc
refuses it, naming the pipe that does its work, `git archive <ref>` into `--against -`.

| Exit | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | done, warnings included unless `--fail-on-warning`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 1    | an error, a warning under `--fail-on-warning`, a difference under `blueprint --check` or `generate --check`, or a breaking finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2    | the input or the call: a `.proto` buf does not compile, its messages as they came; a text that is no JSON; a bad flag; an input named to `generate`, which reads `beadc.yaml` alone; a bad `beadc.yaml`, an output of a language this beadc has no target for among them; a path outside its folder; two outputs' folders one inside the other, or one holding or inside another's `messagesOut`; a blueprint whose bindings name messages, as `generate`'s source; a file `generate` would write outside its output's folder, or two at one path; where a C# output generates messages, no protoc, one off its pin, or protoc's refusal, in its words; `init`'s name missing or no proto package's part, a language it has no target for or a second language, a choice [a service](#a-service) refuses, a file it would write over that is not beadc's own; a `wiring` its rules refuse (`WIRING_TWICE`, `WIRING_KIND_MISSING`, `WIRING_KIND_TWICE`); a `source.contract` whose folder's `contract.version` differs (`CONTRACT_VERSION_DIFFERS`), or a `.proto` root outside that folder (`CONTRACT_ROOT_OUTSIDE`); a wrapper's name other than `beadc.sh` or `beadc.ps1`; on `breaking`, `--against` missing, `--category` other than `WIRE` or `API`, an `--except` of a rule it does not run or an error of `check`'s, a breaking rule's or buf's bare, a scope on a rule that finds no subject, a scope that is a pointer, or no subject of its rule's kind, `--except WAIVER_UNUSED`, a `buf:<RULE>` buf does not know, one beadc excepts always or one its category does not run, a path neither side's roots hold; `--against-ref`, given to beadc on Node; an earlier beadc cannot read: a `.binpb`, a file that is no JSON, a blueprint its schema refuses, a `beadc.yaml` it refuses, a blueprint it names that is not there, a `.proto` buf does not compile beside no committed blueprint, a folder without `beadc.yaml` against a blueprint named on the command line; `--against -` with a terminal or nothing on standard input, an archive cut short, a path absolute, empty, holding `..` or a NUL, an entry over an earlier one, a header off ustar or its checksum, a pax `size` that is no whole number, an entry `git archive` never writes, an earlier's root that holds no `.proto`; buf's refusal of its configuration or its images, in its words; a path the file system refuses, a file where a folder is meant or no room, in one line |

A finding prints one a line, `file:line:column: severity RULE: message` at a `.proto`'s place, as
buf's source info gives it, and `file#/services/0/serviceId: severity RULE: message` at a
blueprint's JSON Pointer ([RFC 6901](https://www.rfc-editor.org/rfc/rfc6901)); a finding of
`breaking`'s own rules ends with its subject, ` [service:1/procedure:4]`, what a waiver names;
`json` writes one object a line, its `subject` among its members, `github` GitHub's workflow
commands, a file named from `GITHUB_WORKSPACE` where it is set, wherever beadc ran.

`beadc.yaml`, at a project's root, names the source when the command line names none, and what
`beadc generate` writes:

```yaml
version: 1
init: # what beadc init chose, which a later init reads
  beadc: <version> # the version of the beadc whose templates wrote this folder's files
  name: greeter
  layout: file # a service's: its resolvers in one file, or procedure, a file a procedure
contract:
  version: 0.1.0 # the contract's release, SemVer 2.0.0; its owner moves it at each release
source:
  proto: [proto] # its .proto roots; or `blueprint: <file>`, a blueprint
  # contract: { path: contract, version: 1.2.0 } # a service's contract, a folder under this one, at the version it takes
blueprint: gen/bead.blueprint.json # where `beadc blueprint` and `beadc generate` write
outputs:
  - language: typescript # or csharp, or rust
    out: gen/ts # the output's folder
    importExtension: ts # what a relative import ends with: none, js or ts (the default)
    runtime: '@francisdesjardins/bead/service' # the default; or a path relative to out, no extension
    protoRuntime: '@francisdesjardins/bead/proto' # the proto check's module, the default; or alike
    messages: generate # the default; or external, another generator's, with messagesOut
    # messagesOut: gen/messages # where messages: external finds them
    # keepValidateOptions: true # protovalidate's options kept in the messages generate writes
    # keepHttpOptions: true # google.api.http kept in the messages generate writes
    # server: # its server class, of what it selects; neither server nor client: both, whole
    #   procedures: { include: [Greeter/*], exclude: [Greeter/audit] }
    #   transports: # the procedures each transport takes, bead_served.ts, by the key it is handed
    #     webSocket: { kind: websocket } # every request and procedure that notifies the server holds
    #     admin: { procedures: { include: [Greeter/audit] } }
    # client: {} # its client class, every procedure; written beside server to keep both
    #   transports: { webSocket: { kind: websocket } } # its transports, each its kind alone
    # wiring: {} # bead_wiring.ts, createWiring, over the transports' kinds; one output a file
    # gateway: # its route table, bead_http.ts, the OpenAPI document and the HTTP client
    #   procedures: { kind: [request], idempotencyLevel: [NO_SIDE_EFFECTS] }
    #   runtime: '@francisdesjardins/bead/transcoding' # the route table's runtime, the default
  - language: csharp
    out: gen/cs
    # namespace: Acme.Greeter # for a blueprint source alone: a .proto's services take their file's
    messages: generate # the default, protoc's; or external, a project's own build's
    # client: { procedures: { include: [Greeter/sayHello] } } # its client class alone
    # gateway: {} # its route table, BeadHttp.cs, the OpenAPI document and the HTTP client
  - language: rust
    out: rust/src/generated # a module of its crate: mod generated;
    messages: generate # the default, protoc-gen-buffa's; or external, its build script's, config_of
clean: true # generate takes out what it no longer writes; off unless set, as buf's
# http:
#   prefix: /api # the default routes' prefix, the default
# openapi:
#   out: gen/openapi.json # where generate writes the OpenAPI document
#   title: Greeter # its info.title; the services' names otherwise
#   security: { type: http, scheme: bearer } # its one security scheme, the default
#   problemTypes: https://example.com/problems/ # an application failure's problem type, its name after it
```

Every path stays under the folder that holds `beadc.yaml`; one outside it is refused, with the fix:
move `beadc.yaml` up. A key beadc does not read is refused, an output's among them, and so is
`messagesOut` without `messages: external`; two outputs write two folders, neither inside the
other, and no output's folder holds another's `messagesOut` or lies in it, since under `clean`
`generate` takes out of an output's folder each file of its kinds it does not write there. A C# output names its
`namespace` for a blueprint source, whose services have no file to take one from, and never for a
`.proto` source, whose services take their file's. For a `.proto` source, `generate` writes a copy
of Bead's options to `.beadc/include/bead/options.proto` beside `beadc.yaml`, of protovalidate's
to `.beadc/include/buf/validate/validate.proto` and of googleapis' to `.beadc/include/google/api/`,
for an editor, and for a project's own generator where its messages are `external`, to resolve
`import "bead/options.proto";`, `import "buf/validate/validate.proto";` and
`import "google/api/annotations.proto";`: they are git's to ignore, and `--check` never compares
them, so a build that reads them runs after `generate`. `keepValidateOptions`, an output's, where
its messages are generated, keeps protovalidate's options in what protoc-gen-es and protoc are
handed, for a project that runs protovalidate on its own ([payload rules](#payload-rules)), and
`keepHttpOptions` keeps `google.api.http` alike. An output's `gateway` writes its route table and
embeds the document of what it selects ([HTTP and the OpenAPI document](#http-and-the-openapi-document)),
which a target without HTTP refuses, `HTTP_UNGENERATED`; `http.prefix` is the default routes'
prefix, and `openapi` the document's file, title, security scheme and problem types, each held to
its form. `http: true` and `httpRuntime` are refused, naming `gateway: {}` and `gateway.runtime`.

`init`, `contract` and `source.contract` are a service's record of its choices and its contract
([a service](#a-service)). `init` holds `beadc`, `name` and, for a service, `layout`. `contract`
holds `version`, the contract's release, in SemVer 2.0.0. `source.contract` holds `path`, a folder
under this one, and `version`, the release of the contract this service takes. `check`, `blueprint`
and `generate` read `<path>/beadc.yaml`. They refuse a `contract.version` that differs
(`CONTRACT_VERSION_DIFFERS`, naming both), and a `.proto` root outside `path`
(`CONTRACT_ROOT_OUTSIDE`). It is a file read, so it holds in the image, which has no git.

**One `.proto`, several packages**
([decision 0048](../docs/decisions/0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)).
An output's `server`, `client` and `gateway` each select the procedures their part holds, so one
contract gives a package that serves a service's orders and calls its readers, and another that
calls them alone:

- **`server`** holds `procedures`, what its server class holds (its resolvers, its commands'
  requesters, its notifiers, spec 16.11), and `transports`, a mapping whose each key, a lower-camel
  identifier, is the member of `SERVED_PROCEDURES` (`bead_served.ts`) or of `ServedProcedures`
  (`BeadServed.cs`, its key in Pascal case) the application hands one transport, or one name of a
  broker's, as its option `procedures`; each value a mapping of `procedures`, cut from the requests
  and the procedures that notify its server holds, since a server's router answers no command:
  every one where `procedures` is absent, none where it is `[]`, and `kind`, its transport's kind,
  `websocket`, `http`, `mqtt` or `amqp`, which `wiring` makes it by. A transport given a list answers a
  request to any other procedure as one to no resolver (spec 9.11), and that file names the
  generated code's contract 8.
- **`client`** holds `procedures`, what its client class holds (its requesters, its notifications,
  the resolvers of the commands it answers), and `transports`, a mapping whose each key is one client
  the wiring makes, each value `{ kind }` alone.
- **`wiring`** makes the output's transports, its server and its clients by their kinds
  ([a service](#a-service)): one output of a file holds it (`WIRING_TWICE`), each of its transports
  names its kind (`WIRING_KIND_MISSING`), and two server transports of `websocket`, or of `http`,
  are refused (`WIRING_KIND_TWICE`, spec 15.14), at the first refusal in the order `beadc.yaml` is
  read. Several keys of `mqtt`, or of `amqp`, are one broker transport, each key one of its names. A
  `gateway` beside a server is wired over the in-memory transport; an output with no server holds
  none in its wiring. A key of a kind its target does not wire is generate's `WIRING_UNGENERATED`:
  the Rust target wires no `amqp`.
- **`gateway`** holds `procedures`, the requests and procedures that notify its route table, its
  document and its `<Service>HttpClient` hold (a gateway answers no command, transcoding 2.6), and
  on a TypeScript output `runtime`, the route table's runtime; `gateway: {}` holds every one.

An output that names neither `server` nor `client` writes both whole; one that names one of them
writes that one alone, so an output that keeps both and gives its server transports writes
`client: {}` beside `server`; `gateway` is apart from both. `<Service>Procedures` holds the union of
what the three select, a service none selects is not written, and each class is printed over its
own pick: an unexported frozen pick of the descriptors in TypeScript, where a resolver of a
procedure its server does not hold is a type error; an internal list beside `All` in C#, whose
server class refuses such a resolver as it is registered.

**`procedures`** is one selection or a list of them, a procedure held when any holds it; `[]` holds
none. A selection holds `include` and `exclude`, lists of `Service/procedure` or `Service/*`, by
their Bead names, as a default route names them (transcoding 3.2): not buf's fully-qualified
`types`, `hello.v1.HelloService.SayHello`; `kind`, a list of `request`, `notifies` and `command`;
and `idempotencyLevel`, a list of `NO_SIDE_EFFECTS`, `IDEMPOTENT` and `IDEMPOTENCY_UNKNOWN`, the
last a procedure that names none. A procedure is selected when `include` names it or is absent,
its kind is in `kind` or `kind` is absent, its level is in `idempotencyLevel` or it is absent, and
no `exclude` names it. As it reads `beadc.yaml`, beadc refuses a key beyond these, a kind or a level
none of these, a selector of neither form, and a transport's key off its form; against the
blueprint, `generate` refuses a selector that names no service, no procedure of it, or one its entry
cannot hold, a command in a transport's or the gateway's, a procedure its server does not hold in a
transport's (`SELECTOR_UNMATCHED`, which names the Bead form of a selector copied from the
`.proto`, `hello.v1.HelloService/SayHello`: `Hello/sayHello`?); a `procedures` of selections that
select none, `[]` written being no slip (`SELECTION_EMPTY`); and a `gateway` that selects no route
(`GATEWAY_EMPTY`).

A split output is the goldens under [`test/golden/typescript/subsets/`](test/golden/typescript/subsets/),
[`test/golden/csharp/subsets/`](test/golden/csharp/subsets/) and
[`test/golden/rust/subsets/`](test/golden/rust/subsets/), which the three targets write from
[`test/golden/subsets.blueprint.json`](test/golden/subsets.blueprint.json), the C# side's in a
namespace of their own, `Bead.Subsets.V1`: Shop's orders served, its readers called, its readers'
routes a gateway's, three transports, one of them taking none, and Auth, which no side selects,
left out. Each target's test writes them again and compares them byte for byte. A consumer of them,
[`test/consumer/use-subsets.ts`](test/consumer/use-subsets.ts), which `yarn type-check` compiles,
holds a resolver of a procedure the server class does not serve, and a requester of one the client
class does not call, to a type error, and types `SERVED_PROCEDURES`'s members as a transport's
addresses; `Bead.Goldens.Tests` holds the C# server class's refusal of such a resolver as it is
registered.

**`clean`** is buf.gen.yaml's opt-in: protoc never removes a file, and buf removes one only under
`clean: true`. Off, the default, `generate` takes out nothing; a `_bead.ts`, a `bead_http.ts`, a
`bead_served.ts`, a `bead_wiring.ts`, a `.cs` or a `.rs` under beadc's own header that it no longer writes, which nothing but
beadc writes, it names and leaves, and `--check` fails on it, so a service a source dropped never
ships in silence. On, `generate` takes out of each output's folder a file of a kind it writes that
this run does not, in every target by its first lines: a `_bead.ts`, a `bead_http.ts`, a
`bead_served.ts`, a `bead_wiring.ts`, a `.cs` or a `.rs` under beadc's header; where messages are generated, a `_pb.ts`
under protoc-gen-es's, a `.cs` under protoc's at the path protoc gives its source, or a `.rs` under
Buffa's in a Rust output's `messages/`; and prints each. Where buf's `clean` empties the folder, beadc takes
out only by kind and header, since an output's folder may hold a project's own files: under
`clean`, the generated files' kinds in an output's folder are beadc's alone, so a protoc-gen-es file
another run left there is taken out and printed, while a `legacy_bead.ts` a person wrote, a
`*_grpc_pb.ts` and a project's own files stay. `init` writes `clean: true`, its output folders
being beadc's own.

**Where beadc works.** Each run works in a folder of its own, its work area, under the system's
temporary folder: `beadc/run-<id>`, the id mkdtemp's. In the project it writes only what it is
asked to write: the outputs, the blueprint and the editor's copy. buf builds and lints a copy of
the roots' `.proto` files made there, beside beadc's options, since buf takes no module outside the
folder it builds and the temporary folder may sit on another drive. buf's messages name the
project's files. A `.beadc/` folder among the roots, the editor's copy, never reaches buf.
protoc's output and the tree `--against -` extracts go in the work area too.

The work area holds `run.json`, its process's pid and start time, and goes as the run ends: done,
refused or failed, or ended by SIGINT, SIGTERM or SIGHUP, and on Windows by Ctrl+C or Ctrl+Break.
A run ended outright leaves its area, and so does a removal another process holds up. Each run
first sweeps the stale areas: a process's that no longer runs, and one without a readable marker
older than a day. It never touches a running process's area, nor follows a link. `beadc clean` sweeps them at once and
prints each area it takes out with its bytes, then their count and total; `beadc clean --all` also
takes out an area without a marker once it is a minute old. In the image, the work area lies in
the container's `/tmp`, which leaves with the container.

## A service

`beadc init <name> --language typescript|csharp|rust` writes one service in that language at the
folder's root. It compiles, starts and answers
([decision 0058](../docs/decisions/0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)). Its choices are flags. There is no interactive form, since the wrappers
run without a terminal.

- `--server <kind>[,<kind>]…`, `--client <kind>[,<kind>]…`, or both, give each side's transports
  by their kinds, `websocket`, `http`, `mqtt` or `amqp`. A service has one side at least.
- `--gateway` puts a gateway beside its server, on the in-memory transport.
- `--layout file`, the default, writes its resolvers in one file. `--layout procedure` writes a
  file a procedure.
- `--contract <folder>` names its contract: a folder under this one, a submodule, a subtree or a
  copy, whose `beadc.yaml` holds `contract.version`. Without it, the contract is the folder's own,
  under `proto/`.
- `--procedure Service/procedure` or `Service/*`, repeated, sets the procedures the server and the
  client hold. Without it, every procedure is held.

A kind its language's target does not wire is refused before any write, naming
`WIRING_UNGENERATED` and the support matrix's row: Rust takes no `amqp`, Rust's AMQP 1.0 binding.
`--gateway` serves a server, and is refused without `--server`. A name is at most 57 characters, so
each token init derives from it, `<name>-server` and `<name>-client`, fits spec 15.16's 64.

**What it writes.** A service is one language at its folder's root. beadc's own files go under
`gen/`, and Rust's code under `src/generated`, since edition 2024 reserves `gen`:

| File                   | TypeScript                                                                   | C#                                                                                  | Rust                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| manifest               | `package.json`, `tsconfig.json` (Node's own: `nodenext`, `noEmit`)           | `<Name>.csproj` (`net10.0`, `TreatWarningsAsErrors`), `nuget.config`                | `Cargo.toml` (edition 2024, `rust-version`)                                                |
| main, written once     | `src/main.ts`                                                                | `Program.cs`                                                                        | `src/main.rs`                                                                              |
| resolvers, `file`      | `src/resolvers.ts`                                                           | `Resolvers.cs`                                                                      | `src/resolvers.rs`                                                                         |
| resolvers, `procedure` | `src/resolvers/<service>/<procedure>.ts`, `src/resolvers/<service>/index.ts` | `Resolvers/<Service>/<Procedure>.cs`, `Resolvers/<Service>/<Service>ResolversOf.cs` | `src/resolvers.rs`, `src/resolvers/<service>.rs`, `src/resolvers/<service>/<procedure>.rs` |
| command resolvers      | `src/commands.ts`, or a folder as above                                      | `Commands.cs`, or a folder as above                                                 | `src/commands.rs`, or a folder as above                                                    |
| calls                  | `src/calls.ts`                                                               | `Calls.cs`                                                                          | `src/calls.rs`                                                                             |

It writes no toolchain pin. It also writes the wrappers, `beadc.yaml` with an output that holds
`wiring: {}`, what `generate` writes for it, the lines git owes it, and `BEADC-TODO.md`, which git
ignores: what the service needs before it runs, and the commands that build and run it.

**Its dependencies** are the least its choices need, each at the floor its side states, held by
`tools/check-examples.mjs`. Bead's own libraries come at beadc's version, the release's way: the
TypeScript tarball, or the C# packages, downloaded into `bead-release/` and checked by the release's
`SHA256SUMS`, which shows a download whole, not who made it. Installing Bead's
[Check the release's archives](../docs/guides/installing.md#check-the-releases-archives) checks who made them. The
Rust crates come by the release's git tag.

**What each part answers:**

- A resolver that is not written yet fails its call: TypeScript throws
  `new Error('TODO: answer <procedure>')`, C# throws `NotImplementedException`, and Rust returns
  `Err(ResolverError::other("TODO: answer <procedure>"))`. The peer receives `PROCEDURE_FAILED`
  (spec 9.0 and 9.5), and the server reports the error, which `main` prints. A command's resolver
  is written alike.
- Init's own contract's `Echo` is written whole: it answers its request's text.
- A hook refuses every call, with the detail `the hook <name> is not written yet`.
- The calls call each request, and each procedure that notifies, once, with its request's default,
  init's own contract's `Echo` with the text `bead`, and print what each answered. They then print
  each notification until the client stops.
- A service of both sides connects its client to its own server by default, so that it runs alone.
  `BEADC-TODO.md` says so, and names the `BEAD_<KEY>_HOST` and `BEAD_<KEY>_PORT` that point it at
  another service. A broker's client calls by `BEAD_<KEY>_NAME` instead.
- `main` reads each setting from the environment, a loopback default for each, as twelve-factor
  III and VII ask: `BEAD_<KEY>_LISTEN_HOST` and `BEAD_<KEY>_LISTEN_PORT` for a server's transport,
  `BEAD_<KEY>_HOST` and `BEAD_<KEY>_PORT` for a client's, `<KEY>` its key in upper snake case,
  `WEB_SOCKET`; `BEAD_GATEWAY_LISTEN_HOST` and `_PORT` for the gateway; `BEAD_<KEY>_NAME` for a
  broker key's name, `init.name` by default; and `BEAD_<KIND>_BROKER`, `BEAD_<KIND>_SERVER_USER`
  and `BEAD_<KIND>_CLIENT_USER` for a broker kind, `<init.name>-server` and `<init.name>-client`
  by default, one user a process and side. A broker's passwords, `BEAD_<KIND>_SERVER_PASSWORD` and
  `_CLIENT_PASSWORD`, have no default: `main` refuses to start without them, naming each. A
  service of both sides calls its own server. `main` makes the wiring, subscribes every report
  source it prints, then starts it, prints each address, runs the calls, and serves until SIGINT
  or SIGTERM. It prints, on stderr, each router's reports, each transport's errors, the server
  transport's refusals, each client participant's reports and the gateway's. A client's line names
  its key, and a participant's its kind. A server participant's reports are ahead. A client alone
  exits after its calls.

**A broker's files.** A service that holds `mqtt` or `amqp` on either side gets `compose.yaml`,
one broker a kind by the digest the repository's tools pin, on the loopback alone at its kind's
port; each broker's configuration and its start script under `broker/`, which derive its users,
its grants (spec 15.31, 15.38) and its names from `.env` and `main`'s defaults before it starts,
and stop the container with exit 2 on a user or a name that is no token; `.env`, git-ignored,
each password init draws, 18 random bytes in base64url, the one source of each for both the brokers
and `main`; and `.env.example`, every variable without its value. `.gitattributes` holds
`broker/*.sh text eol=lf`. `docker compose up -d --wait` starts the brokers; after an edit of
`.env`, `docker compose up -d --force-recreate --wait`. `BEADC-TODO.md` gives the lines of a key
added by hand and of two processes on one broker.

**The wiring.** An output that holds `wiring: {}` gets one file more from `generate`, beadc's own:
`bead_wiring.ts` at its root, `createWiring`; `BeadWiring.cs` in its first service's namespace,
`BeadWiring<TData>`; `bead_wiring.rs`, the module `bead_wiring`, `Wiring`. It makes each server
transport that listens, WebSocket or HTTP, by its kind's factory, with the procedures `bead_served`
gives its key; each broker kind's links, one participant a side, and one server transport a kind,
each of its keys one of its names; joins them, with the in-memory transport a gateway takes; makes
the server and each service class, and registers each resolver of the record its options hold; and
makes the gateway over the in-memory transport. It then makes one client a client key, each
service's client class over it, and registers its command resolvers. `start` starts each server
transport that listens in key order, each broker kind's in kind order, the in-memory one and the
gateway over it, then connects each client in key order, and gives the addresses, nested as its
options are. `stop` disposes each client, each client participant, the gateway, the server and
each server participant, every part asked whatever an earlier one did, then gives the first error.
A shaping function a broker kind's transport or the gateway takes, on the C# and Rust sides, is
applied first, and the wiring sets its own members again over what it gives. The wiring decides no
port, host, TLS, credential, name or limit: each is an option `main` gives. A wiring that serves
takes the server's options as its member `server` (`Server` on the C# side), less their clock on
the TypeScript side, and passes them to its server; left out, the server takes the runtime's
defaults. Their limits bound the router alone. `main` sets each part's own bounds beside them.
These include the socket transports' message, body and unsent bounds, the HTTP transport's outbox
and waiting exchanges, and the gateway's limits, body and unsent bounds. HTTP carries no transfer,
so over HTTP the router takes a request and sends an answer whole up to its chunk alone, 1 MiB by default. To
carry more over HTTP, `main` raises the chunk to the envelope's bound and the window to twice the
chunk, as the HTTP facade does, and sets every client of the wiring's other transports alike (spec
12.2). A transport added to `beadc.yaml` adds a member its options require, so `main` stops
compiling until it gives it. The wiring names the generated code's contract 9. The Rust side's names contract 10, since its `stop`
gathers each client's failure: it leaves each client's transport to that client's dispose, and
gives what the dispose fails with.

**A second init** reads the choices `beadc.yaml` holds, never which files are there:

- the same choices, or fewer, write nothing and print `nothing to add`;
- a contract's folder, `init` with no output, takes a service, its contract the folder's own;
- a contrary name, language, layout or contract is refused, naming each difference: `init.layout
  is file; --layout procedure differs`;
- a `beadc.yaml` with no `init` is refused: init writes into a folder it made;
- one more side, transport, gateway or selector adds its files alone: each file the choices plan
  that the held ones did not, each password `.env` lacks, and the choice in `beadc.yaml`, every
  line it held kept. A file both plan, `main` and the manifest among them, is the project's: init
  writes over none, and `BEADC-TODO.md` gives the lines the choices add to it, as a diff.

**All or nothing.** Init plans every path in memory, its own and `generate`'s, and refuses a
planned path that is there and is not beadc's own: `beadc.yaml`, rewritten through `yaml`'s
`Document` with its comments and order kept, `BEADC-TODO.md`, the git files, appended, and a file
under beadc's header in an output's folder are its own. It writes each new file under
`.beadc/init-<id>/` inside the project, since the image's `/tmp` is another file system, which
`rename(2)` refuses. It then moves each into place, `beadc.yaml` last, each file it replaces kept
beside them and put back where a move fails. A run ended outright leaves its staging folder; the
next init and `beadc clean` take it out.

## The image and its wrappers

beadc builds into an image, which its wrappers run by the name
`ghcr.io/francisdesjardins/beadc:<version>`, for linux/amd64 and linux/arm64. At each release,
[`image.yml`](../.github/workflows/image.yml) publishes it on GitHub's container registry under
beadc's version, attested and signed ([decision 0055](../docs/decisions/0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md)). [`Dockerfile`](Dockerfile) builds it from the
repository's root, since beadc's tests read `spec/` and the files of each side they hold the
generated code to; the context's ignore file, [`Dockerfile.dockerignore`](Dockerfile.dockerignore),
is beside it:

```sh
docker build -f builder/Dockerfile --target test .   # beadc's tests, on the image itself, protoc required
docker build -f builder/Dockerfile -t beadc:local .  # the image
BEADC_IMAGE=beadc:local yarn test                    # from builder/: each wrapper runs it besides
```

Its base is Google's distroless `gcr.io/distroless/nodejs26-debian13:nonroot`, pinned by its
digest: Node 26.15.0, which the test stage holds to the pin, on Debian 13's C and C++ runtimes,
with no shell, no package manager, no npm and no Corepack. The image adds beadc as this folder holds
it, with its production packages, run by Node as written; buf, protoc-gen-es, protoc at its pin with
its well-known types, protoc-gen-buffa at its pin, `bead/options.proto`, the files of `spec/` beadc
reads at their places beside it; and under `/opt/bead/licenses/` the licence texts of what it adds
to its base, which [`tools/licenses.mjs`](tools/licenses.mjs) writes and holds to the image's
`org.opencontainers.image.licenses` label: a package whose licence leaves the label fails the
build. buf, protoc and protoc-gen-buffa are static binaries; beadc runs buf's package by Node, and
protoc-gen-es in its own process. It has no SDK; its own user, 65532, the base's `nonroot`, is not
root. The stages that build run on the base's `debug` variant, the same Node beside BusyBox's
shell, pinned by its digest too. The test stage lays BusyBox's shell and `env` over the image, for
the tests' stand-ins, which are shell scripts, and the development packages' `#!/usr/bin/env node`
executables, so the wrappers' runs over the image itself are what show that beadc needs neither.

A project runs it through two wrappers, `beadc.sh` for bash 3.2 or later and `beadc.ps1` for
PowerShell 7.6 or later, which `beadc wrapper` prints and `beadc init` writes, filled with beadc's
version; a project commits both. The first run asks nothing but the engine, which pulls the image
from the registry, or finds the one built here under that name or `BEADC_IMAGE`'s:

```sh
docker run --rm ghcr.io/francisdesjardins/beadc:<version> wrapper beadc.sh > beadc.sh
bash beadc.sh init hello
./beadc.sh generate
git add --chmod=+x beadc.sh   # git on Windows records no mode
```

```powershell
# in PowerShell 7.6 (pwsh), not Windows PowerShell
docker run --rm ghcr.io/francisdesjardins/beadc:<version> wrapper beadc.ps1 > beadc.ps1
./beadc.ps1 init hello
./beadc.ps1 generate
```

A team verifies the image a version names, its provenance by GitHub's CLI and its signature by
cosign 3, which reads the signature as the workflow stores it, where cosign 2 finds none. It then
pins it by its digest in `BEADC_IMAGE`, in its CI and its shells. The block clones
Bead at the version's tag, reads the digest of the image's index once, and checks the image by it:
each check passes only for this repository's `image.yml`, run on GitHub's runners from the tag
`v<version>` at the commit the clone holds, a commit on `main`. It sets `BEADC_IMAGE` only once
every check passes, and leaves the shell open when one fails. The release's run of `image.yml`
runs it, in both shells, against the image it just signed:

<!-- verify-image -->

```sh
v=<version>
git clone --branch "v$v" https://github.com/francisdesjardins/bead bead-pinned
commit="$(git -C bead-pinned rev-parse HEAD)"
digest="$(docker buildx imagetools inspect "ghcr.io/francisdesjardins/beadc:$v" --format '{{.Manifest.Digest}}')"
image="ghcr.io/francisdesjardins/beadc@$digest"
[ -n "$digest" ] && [ -n "$commit" ] &&
  git -C bead-pinned merge-base --is-ancestor HEAD origin/main &&
  gh attestation verify "oci://$image" --repo francisdesjardins/bead \
    --signer-workflow francisdesjardins/bead/.github/workflows/image.yml \
    --source-ref "refs/tags/v$v" --source-digest "$commit" --deny-self-hosted-runners &&
  cosign verify "$image" \
    --certificate-identity "https://github.com/francisdesjardins/bead/.github/workflows/image.yml@refs/tags/v$v" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    --certificate-github-workflow-sha "$commit" &&
  export BEADC_IMAGE="$image"
```

```powershell
# in PowerShell 7.6 (pwsh), not Windows PowerShell
$v = '<version>'
git clone --branch "v$v" https://github.com/francisdesjardins/bead bead-pinned
$commit = git -C bead-pinned rev-parse HEAD
$digest = docker buildx imagetools inspect "ghcr.io/francisdesjardins/beadc:$v" --format '{{.Manifest.Digest}}'
$image = "ghcr.io/francisdesjardins/beadc@$digest"
if ($digest -and $commit) {
  git -C bead-pinned merge-base --is-ancestor HEAD origin/main &&
    gh attestation verify "oci://$image" --repo francisdesjardins/bead `
      --signer-workflow francisdesjardins/bead/.github/workflows/image.yml `
      --source-ref "refs/tags/v$v" --source-digest $commit --deny-self-hosted-runners &&
    cosign verify $image `
      --certificate-identity "https://github.com/francisdesjardins/bead/.github/workflows/image.yml@refs/tags/v$v" `
      --certificate-oidc-issuer https://token.actions.githubusercontent.com `
      --certificate-github-workflow-sha $commit &&
    Set-Item Env:BEADC_IMAGE $image
}
```

0.16.0's image alone is `develop`'s, built from its tag by a run at develop's commit
`576bf11182b4a0f65b26680ef394cc7e0ea6801c`: its block names `refs/heads/develop` and that commit
where the general one names the tag and its commit, in `--source-ref`, `--source-digest`,
`--certificate-identity` and `--certificate-github-workflow-sha`, and holds the index's
`org.opencontainers.image.revision` annotation to the tag's commit instead.

The wrappers name the version, not the digest: the digest exists once the release's tag is built,
after the commit that names the version, and an image cannot print its own digest ([decision 0055](../docs/decisions/0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md)).

The two wrappers are one contract, which
[`src/__tests__/wrappers.test.ts`](src/__tests__/wrappers.test.ts) holds them to, each case run by
bash, by `pwsh -File` and inside a pwsh session, to one engine call, one output and one exit:

- **The folder**: the nearest upward that holds `beadc.yaml`, else the current one, by its physical
  path, asked of the system, a link or a junction on the way resolved, mounted at `/work`, the run
  kept at the same place under it. A path beadc is given is the container's: relative, with `/`.
- **The engine and the image**: `docker`, or the engine `BEADC_ENGINE` names, told Docker or
  Podman by what its `--version` reports; `ghcr.io/francisdesjardins/beadc:<version>`, or the image
  `BEADC_IMAGE` names, by a tag or a digest.
- **The run**: `--rm --init --network none --read-only --tmpfs /tmp --cap-drop ALL`,
  `--security-opt no-new-privileges` and `--security-opt label=disable`; no terminal, which would
  end each line with CRLF and merge stderr into stdout, and no variable passed; the engine's output
  read as UTF-8.
- **Who writes the files**: the caller. `--user <uid>:<gid>` to a rootful engine,
  `--userns=keep-id` to rootless Podman, `--user 0:0` to rootless Docker, whose root is the caller,
  and the image's own user on Windows, where Docker Desktop maps every user to the caller.
- **The arguments**, as the shell hands them. Inside a pwsh session, PowerShell takes a bare `--`
  and cuts a `-name:value` token, which `pwsh -File` splits; quoted, `'--'` and `'-o:f'` pass whole,
  and beadc's own forms, `--except=A` and `--except A`, pass alike every way. A session's `>` on
  Windows ends each line it writes with CRLF. [The support matrix](../docs/support.md) lists what
  each shell cannot do.
- **`--against-ref <ref>`**, or `--against-ref=<ref>`, is the wrappers' own, taken out of the
  arguments, once, never beside `--against`: with git on the host, inside a work tree, `<ref>`
  naming a commit that holds the project's folder, the wrapper pipes
  `git -C <folder> archive --format=tar <ref>`, the project's folder at that ref rooted at it, into
  the engine call, which gains `-i` and, after the arguments, `--against -`. The archive holds the
  tree less what the ref's `.gitattributes` marks `export-ignore`. beadc extracts it in its work
  area, under the container's `/tmp`, which leaves with the container, and takes it out once read. `--against-ref:<ref>`, which
  `pwsh -File` would split, is refused. Inside a pwsh session, `--against-ref`'s run writes the
  engine's bytes to the process's own streams, past the session's `>` and `2>`, since `beadc.ps1`
  pipes the archive between two processes to keep the engine's exit. `--against -` given by hand
  passes `-i` too: `git archive v0.3.0 | ./beadc.sh breaking --against -`; with a terminal as its
  standard input it is refused, and so is an archive piped into `beadc.ps1` inside a session, which
  PowerShell hands the script as objects: `--against-ref` names the ref instead.

| Exit     | From a wrapper                                                                                                                                                                                                                                                                                                                               |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0, 1, 2  | beadc's own; and 2 on `--against-ref` given twice, without its ref, as `--against-ref:<ref>` or beside `--against`, outside a git work tree, for a ref that names no commit, or one that holds no project's folder, and on `--against -` from a terminal or, in a session, piped into `beadc.ps1`, the engine never called                   |
| 3        | the environment: no engine on the path, an engine that does not answer, Docker in Windows containers' mode, the engine's own failure, its 125, 126 or 127, an image it cannot pull among them; and a shell the wrapper is not written for, `sh beadc.sh`, Windows PowerShell, PowerShell 7.4 or 7.5; `--against-ref` with no git on the path |
| 130, 143 | an interrupt, a termination, which the engine's init passes on to beadc                                                                                                                                                                                                                                                                      |

An execution policy that refuses `beadc.ps1`, Windows PowerShell's `Restricted`, the Windows
client's default, a group policy's `AllSigned`, or `RemoteSigned` on a downloaded file, stops
PowerShell before the wrapper's first line, with PowerShell's exit 1:
`pwsh -ExecutionPolicy Bypass -File ./beadc.ps1 generate` runs it. On Windows, `bash` run from
PowerShell is WSL's, where `beadc.sh` acts as on Linux, its folder a `/mnt/<drive>/` path; Git Bash
runs it as Windows.

The repository runs beadc on Node from this folder, and commits no filled wrapper: the templates are
in [`wrappers/`](wrappers/), their image's tag a token that `wrapper` and `init` fill.

## The options

[`proto/bead/options.proto`](proto/bead/options.proto) is the builder's contract: package `bead`,
C# namespace `Bead.Protobuf`, one extension on each of `FileOptions`, `ServiceOptions` and
`MethodOptions`, at **58500**, of the range `descriptor.proto` leaves to one organization or to
experimental options, which the published image carries; a number of protobuf's global registry is
ahead ([decision 0008](../docs/decisions/0008-three-version-axes-and-names-qualified-by-their-owner.md),
[decision 0055](../docs/decisions/0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md)).
`OPTIONS_NUMBER` in `src/version.ts` holds the three to it.

| Option                                                    | What it means                                                                                                                                              |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `(bead.file).admission`                                   | What the file's services admit when they say nothing                                                                                                       |
| `(bead.file).reserved_services`, `reserved_service_names` | The service ids and names the file's package retired, which none of its services takes                                                                     |
| `(bead.service).id`, `revision`                           | The service's id on the wire, 1 to 65,535 (spec 16.2), and its revision, 1 to 2,147,483,647, the releases of its contract (16.9)                           |
| `(bead.service).admission`                                | What its procedures admit when they say nothing; overrides the file's                                                                                      |
| `(bead.service).failures`                                 | The enum that numbers its procedures' failures (spec 9.5), by its name; its 0 value is never one                                                           |
| `(bead.service).deprecation_message`                      | What to use instead, beside `option deprecated = true`; a deprecated service deprecates each of its procedures                                             |
| `(bead.service).reserved_ids`, `reserved_names`           | The procedure ids and names none of its rpcs takes again; the enum's own `reserved` ranges retire failure codes                                            |
| `(bead.procedure).id`                                     | The procedure's id, 1 to 65,535, its declaration's for life (16.8)                                                                                         |
| `(bead.procedure).notifies`, `command`                    | Its kind, one of a `oneof`: a request that may open a subscription to notifications of `message`, or a command the client offers; neither, a plain request |
| `(bead.procedure).admission`                              | Who may call it: `none`, every call; `session`, a call with a session; `hook`, a named admission the answering side is given                               |
| `(bead.procedure).maximum_payload_bytes`                  | The bytes a payload of it holds at most, up to 2,147,483,647; 0, the router's alone                                                                        |
| `(bead.procedure).deprecation_message`                    | What to use instead, beside `option deprecated = true`                                                                                                     |
| `(bead.procedure).failures`                               | The values of its service's failures enum it may answer, each by its name as the enum writes it                                                            |
| `bead.Raw`, `bead.Text`, `bead.Json`                      | The payload types whose bytes are the payload itself: `raw`, `text` and `json` (spec 17); any other message is `proto`                                     |

beadc compiles a copy of the options of its own, in its run's work area, first among the roots; a project imports it as `import "bead/options.proto";` and keeps no copy of its own. So it
does protovalidate's, [`proto/buf/validate/validate.proto`](proto/buf/validate/validate.proto),
vendored at [v1.2.2](https://github.com/bufbuild/protovalidate/blob/v1.2.2/proto/protovalidate/buf/validate/validate.proto)
as Buf publishes it, Apache-2.0, its licence in
[`licenses/protovalidate.txt`](licenses/protovalidate.txt): a project imports it as
`import "buf/validate/validate.proto";`, and a copy among its roots is `VALIDATE_COPY`.
`buf.yaml` leaves its lint to Buf.

## From a `.proto` to a blueprint

- **A procedure's name** is its rpc's, the first letter lowered (spec 16.4): `EndSessionsOf` gives
  `endSessionsOf`.
- **A service's name** is its `.proto` name, a trailing `Service` taken off.
- **A failure's name** is its enum value's, the enum's prefix taken off, as buf's
  `ENUM_VALUE_PREFIX` asks: `INTEROP_FAILURE_ON_PURPOSE` gives `ON_PURPOSE`.
- **An admission** is resolved into each procedure: its own, else its service's, else its file's.
- **A binding** is its message's encoding, and for `proto` alone its full name, which `proto.messages`
  lists with its file, by the path its import names: `PROTO_FILE` holds `proto.messages[].file` and
  a service's `proto.file` to that form, and to `proto.files`.
- **A deprecation** is protobuf's `option deprecated = true`, its `deprecation_message` its text: a
  service's deprecates each of its procedures. A failure's is its enum value's `[deprecated = true]`,
  which carries no message, since the options extend no `EnumValueOptions`.
- **A request's rules** are its message's protovalidate options, `(buf.validate.field)`,
  `(buf.validate.oneof)` and `(buf.validate.message)`, read into `proto.messages`, each message a
  request binding reaches through fields that hold a rule or lead to one carrying its `rules`
  ([payload rules](#payload-rules)), and `requires` naming `validate`.
- **A field protobuf requires**, of `LEGACY_REQUIRED` presence, proto2's `required` or an edition's
  `features.field_presence = LEGACY_REQUIRED`, is `legacyRequired: true` among its message's
  `fields`, its `presence` `explicit`, and `requires` names `legacy-required`: a message that leaves
  one unset neither reads nor writes on any side, and a gateway refuses it where its server would
  (spec 17.9.7,
  [decision 0042](../docs/decisions/0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md)).
  Every target generates the feature; a reader that does not know it refuses the blueprint.
- **A description** is the leading comment of a service, an rpc or a failure's value: each line's
  text after its marker, one space taken off, its end trimmed, carriage returns read as line feeds;
  a paragraph's lines joined by one space, paragraphs by a blank line. Trailing and detached comments
  are no description; a comment kept out is written detached, a blank line before the declaration.

## The names

Section 16 of the spec binds a procedure's name and the ids every side declares. What it leaves to
the builder:

- **A service's name** is an upper-case ASCII letter, then 62 ASCII letters or digits at most.
- **A failure's name** is upper-case ASCII letters and digits, in words parted by one underscore.
- **A hook's name** takes a procedure's form, spec 16.4.
- **One name a scope**, compared as spec 16.6 compares, an ASCII capital read as its small letter and
  nothing else: two services of a blueprint, two procedures or two hooks of a service; two failures of
  a service, besides, without their underscores.
- **A reserved name** is never taken again, compared alike.

**Each official target reserves names**, which `NAME_TARGET` refuses on every blueprint whatever
targets a project names, never escaping one, so a procedure's key stays the name its metrics and
filters read:

| Target     | Refuses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Every one  | A service whose types, `<Name>Procedures`, `<Name>Failures`, `<Name>Server`, `<Name>ServerOptions`, `<Name>Admissions`, `<Name>Client`, `<Name>ClientOptions`, `<Name>Windows`, `<Name>Resolvers`, `<Name>CommandResolvers`, `<Name>Commands`, `<Name>Notifiers`, `<Name>Notifications` and `<Name>HttpClient`, a message or a public type of the runtime holds already (`HttpServer`, `RouterClient`, `ServiceServer` and the others `src/targets/names.ts` lists); on a `.proto`, one a message or an enum of its C# namespace holds, in any file of the set that shares it, since C# compiles them into one                                                                                                                                                                                   |
| TypeScript | A procedure named `on`, `notifications` or `then`, or one of `Object.prototype`'s seven a procedure's name can take (`constructor`, `hasOwnProperty`, `isPrototypeOf`, `propertyIsEnumerable`, `toLocaleString`, `toString`, `valueOf`): the generated client's own members, a thenable's, and the members it would shadow, or, for `constructor`, not compile                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| C#         | A procedure whose rpc name is a notifying procedure's `Subscribe<Procedure>` method, `All`, `On`, `Notifications`, `Is`, `Code`, one of `object`'s members (`Equals`, `GetHashCode`, `GetType`, `ToString`, `MemberwiseClone`, `ReferenceEquals`, `Finalize`) or one of its service's classes, `Code` whatever it lists, since the class of failures of a procedure that lists any holds it; a hook whose C# name is one of `object`'s members or one of its service's classes; a failure whose C# name is `Code`, one of `object`'s members, or the rpc name of a procedure that lists it, whose class of failures would hold it; a service whose name starts with `BeadWiring`, and on a `.proto` a message or an enum of a service's C# namespace that does, the prefix of the wiring's types |

The TypeScript HTTP client also reserves `subscribe<Procedure>` for each notifying procedure,
as the C# client reserves `Subscribe<Procedure>`.

**A description** is written by every official target, and C#'s documentation comments are XML:
`DESCRIPTION_TARGET` refuses, on every blueprint, a description holding a character XML 1.0 holds in
no document, raw or by reference, C0's controls but tab, LF and CR, and U+FFFE and U+FFFF, rather
than one target dropping it and the targets' documentation differing.

## The TypeScript target

`beadc generate` writes, for each file a service's `proto` member names, `<file>_bead.ts` at that
`.proto`'s path under the output's folder, beside protoc-gen-es's `<file>_pb.ts`, whichever the
source, as protoc and buf write a file at the path its descriptor names; for a service with no
`proto` member, `<name>_bead.ts` at the folder's root, its `serviceName` with its first letter
lowered: the interop's is `interop_bead.ts`. A blueprint carries a `proto` path only in the form
an import names one, which the schema and `PROTO_FILE` hold, and `generate` refuses a path that
would leave the output's folder besides. The target is a
[protoplugin](https://github.com/bufbuild/protobuf-es/tree/main/packages/protoplugin) plugin, run
in beadc's process over protoc's plugin request (`google/protobuf/compiler/plugin.proto`), built
from buf's set, or empty for a blueprint alone. A file holds, for each of its services:

- **`<Name>Procedures`**, frozen: a descriptor each, `requestOf` or `commandOf`, its admission, its
  failures by name and code, its procedure as the runtime takes it, its deprecation and its payload
  limit among them, its `validate` where its request's message holds rules,
  `validatorOf(Schema, rulesOfX)` of the `proto` module, and its codecs, `PAYLOAD_CODECS.raw`,
  `.text` or `.json`, or `protoCodecOf(FooSchema)` of the `proto` module for a `proto` binding, the
  runtime's one codec of a schema, which holds spec 17.9 whole: the records checked by the
  message's own descriptor before protobuf-es reads, refusing what protobuf refuses where
  protobuf-es reads on, the nesting limit of 101, and a message that leaves a required field unset
  refused both ways
  ([decision 0028](../docs/decisions/0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md),
  [decision 0042](../docs/decisions/0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md));
- **`<Name>Failures`**, its catalogue; **`<Name>Resolvers`**, for resolvers written in a module of
  their own, and **`<Name>CommandResolvers`**, where the client holds a command, its commands'
  resolvers, the runtime's `ServiceCommandResolvers`, which names the generated code's contract 9;
  **`<Name>ServerOptions`** and **`<Name>ClientOptions`**, the service layer's options,
  and **`<Name>Admissions`** and **`<Name>Windows`**, their hooks and their windows;
- **`<Name>Server<Data>`**, where only resolvers are written: the layer's `command`, `notify`,
  `offer`, `on` and `proceduresWithoutResolver`, its options one parameter, required where a
  procedure names a hook;
- **`<Name>Client`**, over its Bead client, its options after it: a requester of each procedure
  its server answers, by its name, its `notifications` and `on`;

then, above the services, a function of rules for each message its requests' rules reach,
`rulesOf<Message>(message, sink)`, which judges each rule in spec 18.5's order into the runtime's
sink and returns true where the sink stops it, each rule's site, its id, its words and its bounds, a
frozen constant, and each pattern's table a frozen constant of its classes and a `Uint16Array` of
its cells; and, once, the contract with the runtime, `GENERATED_CODE_SUPPORTS_VERSION_7`
([decision 0018](../docs/decisions/0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md),
[decision 0035](../docs/decisions/0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md)).
Every doc comment is the description, then what the procedure admits, through protoplugin's `jsDoc`,
which writes `*/` as `*\/`.

**The procedures each transport takes**, where an output's `server` names its `transports`, are
`bead_served.ts`, at the output's root: `SERVED_PROCEDURES`, frozen, a member each key in the order
`beadc.yaml` writes them, the frozen addresses, `{ serviceId, procedureId }`, that transport takes,
its doc comment naming them, which a server transport's option `procedures` takes as they are; and
the contract with the runtime that option needs, `GENERATED_CODE_SUPPORTS_VERSION_8`, from the
output's `runtime`
([decision 0048](../docs/decisions/0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)).

**The wiring**, where an output holds `wiring`, is `bead_wiring.ts`, at the output's root:
`createWiring`, its options `IWiringOptions<Data>`, each service's server options, its resolvers'
factory and its commands', each transport's options, `ws` and `node:http` handed by `main`, each
broker kind's links and the gateway's, and what it gives, `IWiring<Data>`, its server, its
services, its gateway, its participants, its clients, `start` and `stop`. It imports the
package's modules beside the service layer `runtime` names, so a relative `runtime` is refused
([a service](#a-service)).

**A deprecation is marked** `@deprecated`, the blueprint's message or `No replacement is named.`,
on each declaration the file writes for it, as protoc-gen-es marks a deprecated rpc: a procedure's,
its own or its service's, on its descriptor and its requester, which the service layer's mapped
types carry to its notification, its command's requester, its notifier, its resolver's key and its
window; a service's on every type the file declares for it. A name passed to `on`, `of` or `is` is
marked by an overload of its own, written only where something is deprecated: `<Name>Server.on`
for a deprecated procedure, `<Name>Client.on` for a deprecated command, `<Name>Failures.of` and
`.is` for a deprecated failure, the use flagged under `on`, `of` or `is`; a name held in a
variable of a wider type, `'NOBODY' | 'LATE'`, takes the layer's own signature and is not. tsc says
nothing of a deprecation: typescript-eslint's `no-deprecated`, in `strict-type-checked`, and
oxlint's `typescript/no-deprecated` report each use, the service's own implementer's too, who
still serves the procedure; their `allow` scopes Bead's, by name or by file. It is the warning
period SemVer's FAQ asks for, ahead of the release that takes the declaration out, which `API`
holds.

**Its header leads the file**, above the imports protoplugin prints first, as `@generated` markers
and Go's `Code generated … DO NOT EDIT.` do; never protoplugin's preamble, which needs a `.proto`
and writes `/* eslint-disable */` in every file:

```ts
// @generated by beadc <version> from spec/interop-blueprint.json: bead-blueprint/1, spec <specVersion>.
// Do not edit: regenerate with beadc.
```

It names beadc's version, the product's, the source as `beadc.yaml`'s folder sees it, the format
and the blueprint's `specVersion`; where the output generates messages, a third line names
protoc-gen-es's version and the oldest `@bufbuild/protobuf` its output runs on, 2.13.0.
`tools/release.mjs prepare` moves the first line's two versions to a release's. Where the file
marks a deprecation, or names a message protobuf deprecates, itself or through the message it is
nested in, as protoplugin reads a deprecated parent, `/* eslint-disable */` closes the header,
protoc-gen-es's own directive, which oxlint and ESLint read alike, so the file's own uses of what it
marks are silenced, and only its own: a rule-named directive fails ESLint where typescript-eslint is
not loaded. Every other file keeps the TypeScript side's lint, which holds the interop's file to its
rules; protoc-gen-es writes the directive in every file, and a file that must mark loses that lint,
and no other.

**Its imports** are protoplugin's symbols: one `import type` and one `import` a module, so a clash
is aliased, as a service whose `<Name>Resolvers` is the runtime's `ServiceResolvers` imports
`ServiceResolvers as ServiceResolvers$1`. `runtime` is the module the runtime comes from: a
package's name, kept as given, or a path relative to the output's folder, without its extension,
which each file imports at its depth. `protoRuntime` is the module of the check of a `proto`
payload's records and of the validators, `@francisdesjardins/bead/proto` by default, named alike,
and imported only by a file that binds `proto`, which takes `@bufbuild/protobuf` as its peer,
already the messages'. `importExtension` is what every relative import ends with, the messages' and
the runtime's alike.

**Its messages.** Where a binding is `proto`, protoc-gen-es writes the messages in beadc's process
(`target=ts,erasable_syntax=true`), as `buf generate` writes them: the files that declare them and
every file of the project they import, `bead/options_pb.ts` among them where a file imports Bead's
options, since a `_pb.ts` imports the `_pb.ts` of each file its descriptor depends on; protobuf's
well-known types are `@bufbuild/protobuf/wkt`'s. protovalidate's options and its import are taken
out of what protoc-gen-es is handed, so no `_pb.ts` imports `buf/validate/validate_pb.ts`, unless
the output keeps them, `keepValidateOptions`. With `messages: external`, beadc writes none, and the
target imports them from `messagesOut`.

**Its goldens**, under [`test/golden/typescript/`](test/golden/typescript/): the comments fixture's
`bead/comments/v1/comments_bead.ts`, whose descriptions hold `*/`, markup, a backslash, an astral
character and two paragraphs, and the messages fixture's `messages_bead.ts`, `messages_pb.ts`,
`rules_bead.ts`, `rules_pb.ts` and `bead/options_pb.ts`, the fixture a root of its own,
[`test/messages/`](test/messages/), its `rules.proto` a request held to rules of the first set, a
`\p` pattern under a counted repetition among them, so a table's size shows, each importing the
runtime by the package's name. A test writes them again and compares them byte for
byte, their header's versions written as the current ones first, since a release moves the
versions and never a golden; `BEADC_WRITE_GOLDEN=1 yarn test` writes them. `yarn type-check`
compiles them as a consumer does, under their own
[`tsconfig.json`](test/golden/typescript/tsconfig.json): the
TypeScript side's strictness and its `Bundler` resolution, the runtime's name mapped to its source;
then under [`tsconfig.floor.json`](test/golden/typescript/tsconfig.floor.json), against the
header's floor, `@bufbuild/protobuf` 2.13.0, installed beside the pin as `@bufbuild/protobuf-floor`,
an npm alias that `version.test.ts` holds to `PROTOBUF_FLOOR`. Their lint is the TypeScript side's,
over the code it generates. A consumer of what they mark,
[`test/consumer/use-deprecated.ts`](test/consumer/use-deprecated.ts), is linted with
`typescript/no-deprecated` alone, type-aware: each use a caller or an implementer makes is reported
with its text, and none of the goldens' own; `yarn type-check` compiles it, so a callback taken
through a deprecated overload stays typed.

## The C# target

`beadc generate` writes, for each `.proto` file that declares a service, `<File>Bead.cs` beside the
`<File>.cs` protoc writes for it, in the folder of its C# namespace, `Bead/Messages/V1/MessagesBead.cs`
for `bead/messages/v1/messages.proto`, its file's base name in Pascal case as protoc names it,
whichever the source; for a service with no `proto` member, `<Name>Bead.cs` at the folder's root,
in the output's `namespace`: the interop's is `InteropBead.cs`, in `Bead.Interop`. A file's
namespace is its `csharp_namespace`, or its package in Pascal case, as protoc's C# generator gives
it, for a `.proto` source; the output's `namespace` for a blueprint, which carries no language's
option, so one contract generated from its `.proto` and from its blueprint lands in one folder
where the output names the file's namespace. The target is a
printer of its own: every type it names is qualified from `global::`, so it manages no `using`, and
no type of the namespace takes a runtime type's place. A file holds, for each of its services:

- **`<Name>Procedures`**: a descriptor each, `RequestProcedure` or `CommandProcedure`, its procedure
  as the runtime takes it, its deprecation and its payload limit among them, its admission, its
  `Validate` where its request's message holds rules,
  `global::Bead.Protobuf.Validators.Of<Message>(MessageRules.Check)`, and its codecs,
  `PayloadCodecs.Raw`, `.Text` or `.Json`, or `global::Bead.Protobuf.ProtoCodecs.Of<global::Foo>()`
  for a `proto` binding, the runtime's one codec of a message, which holds spec 17.9 whole: the
  records checked by the message's own descriptor before Google.Protobuf reads, refusing what
  protobuf refuses where Google.Protobuf reads on, the nesting limit of 101, and a message that
  leaves a required field unset refused both ways
  ([decision 0028](../docs/decisions/0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md),
  [decision 0042](../docs/decisions/0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md)),
  so a project whose code binds `proto` references the `Bead.Protobuf` assembly, which carries
  Google.Protobuf; then `All`, every one in their ids' order;
- **`<Name>Failures`**, a class of failures for each procedure that lists any, its values its own,
  and `Is`, which tells a failure received by the service's catalogue;
- **`<Name>Admissions`** and **`<Name>Windows`**, the records of its hooks, each required, and of
  the windows of its procedures that notify, which the service layer's options take typed by the
  service; and **`<Name>Commands`**, **`<Name>Notifiers`** and **`<Name>Notifications`**, a member
  a command, a procedure that notifies, and its notification, a command's call a `BoundCommand`,
  whose options name its connection;
- **`<Name>Resolvers`**, where the server holds a request or a procedure that notifies, and
  **`<Name>CommandResolvers`**, where the client holds a command: sealed classes of one `required`
  member a procedure, a `ServiceResolverCallback` or a `ServiceNotificationResolverCallback`, which
  the wiring registers;
- **`<Name>Server<TData>`**, where only resolvers are written: the layer's `Command`, `Notify`,
  `On`, `Offer` and `ProceduresWithoutResolver`, over the layer's options, `ServiceServerOptions`,
  given in its one constructor where a procedure names a hook, or by a second, beside one that takes
  none, where none does;
- **`<Name>Client`**, over its Bead client, the layer's options after it: a requester of each
  procedure its server answers, by its rpc's name, its `Notifications` and `On`;

then, after the services, a `file static class <Message>Rules` for each message its requests'
rules reach, its `Check(message, sink)` judging each rule in spec 18.5's order into the runtime's
`IViolationSink` and returning true where the sink stops it, each rule's site a static readonly
`ViolationRule`, each pattern's table a `PatternTable` of its classes and a `ushort[]` of its
cells, `file` keeping each class to its file; and, once, the contract with the runtime,
`GeneratedCode.SupportsVersion7`. Every doc comment is the description, then what the procedure
admits, through one writer: one `///` a line, the text XML-escaped, a `<para>` a paragraph where
there are two, and each character C# reads as a line's end besides LF, CR, NEL, LS and PS, written
as its reference, `&#xD;`; a string literal writes them as escapes.

**The procedures each transport takes**, where an output's `server` names its `transports`, are
`BeadServed.cs`, beside its first service's file, in its namespace: the static class
`ServedProcedures`, a property each key, in Pascal case, in the order `beadc.yaml` writes them, an
`IReadOnlyList<global::Bead.ProcedureAddress>` of the addresses that transport takes, its doc
comment naming them, which a server transport's option `Procedures` takes as they are; and the
contract with the runtime that option needs, `GeneratedCode.SupportsVersion8`
([decision 0048](../docs/decisions/0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)).

**The wiring**, where an output holds `wiring`, is `BeadWiring.cs`, beside `BeadServed.cs`:
`BeadWiring<TData>`, its options `BeadWiringOptions<TData>`, sealed classes of `required` members
down to each transport's, and what it gives, `Server`, `Services`, `Gateway`, `Participants`,
`Clients`, `Start`, `Stop` and `DisposeAsync`, which is the stop ([a service](#a-service)); a
broker key's client is `Client<BrokerTransportClient>`. Every type it declares starts with
`BeadWiring`.

**A deprecation is marked**
`[global::System.Obsolete("<its text>", DiagnosticId = "BEAD0001")]`, the blueprint's message or
`No replacement is named.`, which CA1041 asks of a mark, on each declaration the file writes for it,
as protoc's C# generator and gRPC's mark a deprecated rpc: a procedure's, its own or its service's,
on its descriptor, its requester, and its members of `<Name>Commands`, `<Name>Notifiers`,
`<Name>Notifications` and `<Name>Windows`, a required member's on its getter, since C# refuses the
mark on a required member of a type that is not obsolete (CS9042); `On(<Name>Procedures.X, …)`
names the descriptor, so the resolver's registration is marked through it. A failure's is on its
member of the class of failures, which a resolver answers and a caller's `Is` names; a service's on
every type the file declares for it. `BEAD0001`, .NET's form for a library's own deprecation, as
`SYSLIB0001`, is every mark's id: a consumer under `TreatWarningsAsErrors` keeps Bead's warnings
with `<WarningsNotAsErrors>BEAD0001</WarningsNotAsErrors>`, or silences them with `<NoWarn>` or a
`#pragma`, while every other library's `CS0618` still fails. The service's own implementer meets
the mark too, who still serves the procedure. Each side scopes Bead's deprecations with its
platform's own means; the behaviour, a deprecation reported at each use, is one.

**Its header** is beadc's, as the TypeScript target writes it, and ends with `// <auto-generated/>`,
Roslyn's mark of generated code, so a consumer's analyzers and `dotnet format` leave the file alone;
then `#nullable enable`, which a file so marked needs, and, in every file, protoc's and gRPC's own
form, the warnings of a deprecated member, protobuf's or Bead's, disabled where the file names one:
a compiler's warning is no analyzer's, which `<auto-generated/>` silences, and a message protobuf
deprecates is named by the codecs and the requesters of a procedure that binds it, deprecated or
not:

```csharp
// @generated by beadc <version> from spec/interop-blueprint.json: bead-blueprint/1, spec <specVersion>.
// Do not edit: regenerate with beadc.
// <auto-generated/>

#nullable enable
#pragma warning disable CS0612, CS0618, BEAD0001 // a deprecated member, protobuf's or Bead's, is named by its own file

namespace Bead.Interop;
```

Where the output generates messages, a third line names protoc's version and the oldest
Google.Protobuf its code runs on, both the pin's. Where a project's own rules should judge the file
anyway, as Bead's do, its `.editorconfig` says so: `[*Bead.cs]` `generated_code = false`.

**Its messages.** Where a binding is `proto`, protoc's C# generator, the stock one, writes the
messages from buf's set alone (`--descriptor_set_in`): the files that declare them and every file of
the project they import, then `bead/options.proto`, where they import it, in a run of its own with
`internal_access`, so each project keeps its copy to itself; protovalidate's options and its
import are taken out of what protoc is handed, unless the output keeps them, `keepValidateOptions`,
which runs `buf/validate/validate.proto` in that run of its own. Both runs take `base_namespace=`,
protoc's own option, so each file lands in its namespace's folder and two files of one name in two
packages never meet. From buf's set, protoc writes the code it writes from the `.proto` itself; its
embedded descriptor differs by each field's `json_name` alone, the default, which buf's set writes
and protoc's own leaves out. protoc is the [pinned](#building-and-testing) one. With
`messages: external`, beadc writes none and names each message by its namespace, as a project's own
build compiles them, Grpc.Tools among them.

**Its goldens**, under [`test/golden/csharp/`](test/golden/csharp/): the comments fixture's
`Bead/Comments/V1/CommentsBead.cs` and the messages fixture's `Bead/Messages/V1/MessagesBead.cs` and
`Bead/Messages/V1/RulesBead.cs`, with protoc's `Bead/Messages/V1/Messages.cs`,
`Bead/Messages/V1/Rules.cs` and `Bead/Protobuf/Options.cs`; the messages fixture holds a nested
message, a `oneof`, a `map`, an `optional` field and a request held to rules. A test writes them
again and compares them byte for byte, their header's versions written as the current ones first;
beadc's own files need no protoc, their messages' line being the pin's, and protoc's are compared
where the pinned protoc runs. The C# side's solution builds them as a consumer does, in
[`implementations/dotnet/tests/Bead.Goldens`](../implementations/dotnet/tests/Bead.Goldens/Bead.Goldens.csproj),
under that side's analyzers and every warning an error; their code style is that side's
`.editorconfig`, of which the goldens' own is a copy, since an `.editorconfig` reaches only the
files under its folder, and a test holds the two equal, byte for byte. A consumer of what they mark,
[`test/consumer/UseDeprecated.cs`](test/consumer/UseDeprecated.cs), the TypeScript consumer's twin,
is compiled with them by Roslyn in
[`Bead.Goldens.Tests`](../implementations/dotnet/tests/Bead.Goldens.Tests/Bead.Goldens.Tests.csproj),
every warning a warning: each use is `BEAD0001`'s with its text, and none of the goldens' own is
reported, protobuf's `CS0612` and `CS0618` none either.

## The Rust target

`beadc generate` writes a Rust output as one module tree under five roots of beadc's own
([decision 0051](../docs/decisions/0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md)),
which the output's `mod.rs` mounts and an application mounts in turn, `mod generated;` (or
`pub mod`); `beadc init --language rust` names `src/generated`, since edition 2024 reserves
`gen` (RFC 3513):

- **`messages`**, Buffa's tree as Buffa writes it, never declared again by beadc: under
  `messages: generate`, the default, `messages/mod.rs` and the files `protoc-gen-buffa` writes;
  under `messages: external`, the include file the application's build script writes into
  `OUT_DIR`, `_include.rs`, by
  `bead_protobuf_build::config_of(set, files)?.include_file("_include.rs").compile()`. One
  `#[allow]` of beadc's sits on it: Buffa's code answers to Buffa's lints, not its application's.
- **`services`**, a module a package, each segment named as Buffa names a package's
  (`services::hello::v1`), its file `services/<package>.rs`, Buffa's name for a package's file,
  holding every service of every `.proto` file of that package in the blueprint's order; a service
  with no `proto` member, or of the unnamed package, in `services` itself, from
  `services/__buffa.rs`.
- **`bead_served`**, where an output's `server` names its `transports`: `SERVED_PROCEDURES`, a
  constant of a `#[non_exhaustive]` struct whose field each key is, in snake case, in the order
  `beadc.yaml` writes them, each a `&'static [ProcedureAddress]` a transport's option `procedures`
  takes as `SERVED_PROCEDURES.web_socket.to_vec()`, and the contract with the runtime that option
  needs, `GENERATED_CODE_SUPPORTS_VERSION_8`.
- **`bead_http`**, where an output names its `gateway`: its route table, its document and each
  service's HTTP client ([HTTP and the OpenAPI document](#http-and-the-openapi-document),
  [decision 0052](../docs/decisions/0052-the-rust-sides-gateway-is-a-feature-of-its-core-its-json-mapping-a-feature-of-its-proto-codec-and-a-head-never-holds-a-stream.md)),
  and the contract with the runtime they need,
  `GENERATED_CODE_SUPPORTS_VERSION_5`, which the core's feature `gateway` gives; such an output
  depends on `bead` with `gateway` and `bead-protobuf` with `transcoding`.
- **`bead_wiring`**, where an output holds `wiring`: `Wiring`, `new(&options)`, `start()` and
  `stop()`, its options `WiringOptions`, `new(services, transports)`, each record's fields public,
  and `WiringStartError` ([a service](#a-service)); such an output depends on `bead` with each
  feature its kinds name, `websocket`, `http` and `mqtt`, and with `gateway` for a gateway.

Every file of `services`, `bead_served`, `bead_http` and `bead_wiring` is `include!`d, which rustfmt never follows, and every
item of `mod.rs` is `#[rustfmt::skip]`, so an application's `cargo fmt` changes nothing beadc
writes. Every runtime item is named from its crate's root, `::bead::…`, `::bead_protobuf::…`,
`::std::…`, `::core::…`, and a message by its path from the service's module to `messages`
(`super::super::super::messages::hello::v1::SayHelloRequest`, a nested one through Buffa's
module, a well-known type through `::buffa_types`), so no item of a module takes a runtime item's
place and generated code names no `serde_json`. A package's file holds, for each of its services:

- **`<Name>Procedures`**, a `#[non_exhaustive]` struct of public descriptor fields,
  `::bead::Descriptor` or `::bead::NotifyingDescriptor`, made once a process behind a `LazyLock`,
  since the service layer matches a descriptor by its identity: `<Name>Procedures::get()`, and
  `all()`, every one in their ids' order. A `proto` binding's codec is
  `::bead_protobuf::ProtoCodec`, which refuses a message whose generator left a repeated closed
  enum closed;
- **`<Name>Failures`**, a unit struct of an associated `ListedFailure` constant a failure,
  `<Name>Failures::NAMELESS`, its `catalogue()`, made once a process, and `is(&error, &failure)`;
- **`<Name>Admissions`**, a struct of public `AdmissionHook` fields, every hook required;
  **`<Name>ServerOptions`**, `new(admissions)` where a procedure names a hook, `Default` where none
  does; **`<Name>Windows`**, an `Option<u64>` a procedure that notifies; **`<Name>ClientOptions`**,
  `Default`; and the records of its handles, **`<Name>Requesters`**, **`<Name>Commands`**,
  **`<Name>Notifiers`** and **`<Name>Notifications`**, each `#[non_exhaustive]`, a public field a
  procedure; **`<Name>Resolvers`**, where the server holds a request or a procedure that notifies,
  and **`<Name>CommandResolvers`**, where the client holds a command, a public
  `::bead::ResolverCallback` field a procedure, not `#[non_exhaustive]`, so a missing one is a
  compiler's error, and `Debug` naming no callback;
- **`<Name>Server`**: `new(&options)`, `on_<procedure>(resolver)` for each request and procedure
  that notifies it serves, generic over the resolver and its future, an `async fn` given by its
  name, `command()`, `notify()`, `offer(&server)` and `procedures_without_resolver()`; a command,
  another service's procedure, or one it does not serve has no method;
- **`<Name>Client`**: `new(&client, &options)`, `request()`, `notifications()`, and
  `on_<command>(resolver)` for each command it answers;

then each request's rules, `rules_of_<message>`, `bead_protobuf`'s `MessageRules`, which judges each
rule in spec 18.5's order into the runtime's `ViolationSink`, each field's and each of the
message's own rules a function of its own that it calls in turn, each rule's site a constant
`ViolationRule`, each pattern's table a constant `PatternTable`, a descriptor's `validate` its
`validator_of`; and, once, the contract with the runtime, `GENERATED_CODE_SUPPORTS_VERSION_7`. A
name is Buffa's snake case, an acronym one word (`getHTTPStatus2`, `on_get_http_status2`), a keyword
a raw identifier, `r#type`, or with Buffa's `_` where Rust holds no raw one, `self_`: the key, the
descriptor's `procedureName`, never moves. The target refuses, for its output, two transports' keys
that render as one field (`getHTTP`, `getHttp`), a package whose module is a type its parent
package's service gives beside it, and, for an output with a `gateway`, a procedure a client calls
whose method would be one its `<Service>HttpClient` holds already: `new`, and `clone` and `fmt` of
`Clone` and `Debug`.

**A description** is beadc's one-line summary, then an HTML block, one `<p>` a paragraph, its text
escaped as HTML's and each character rustc refuses in a comment, a lone CR and the bidirectional
controls, as its numeric reference (CommonMark 0.31.2, §4.6). **A deprecation** is
`#[deprecated(note = "<its text>")]`, the blueprint's message or `No replacement is named.`, on each
item the file writes for it: a procedure's descriptor field, its `on_<procedure>`, its fields of the
records of handles and of `<Name>Windows`; a failure's constant; a service's every type. The
services' module allows `deprecated` for the file's own uses, as C#'s `#pragma` does, while a
consumer's are reported at its own site; it allows `dead_code`, since an application uses the items
of its own side alone, `unreachable_pub`, since it mounts the tree privately or publicly as it will,
`clippy::struct_field_names`, since a record's fields are its procedures' names, and
`clippy::type_complexity`, since a descriptor's type names each of its codecs by its whole path; `bead_http`
allows the same, since a client's fields are its procedures' names and a requester's type names its
codecs; `bead_served`
allows `dead_code` and `unreachable_pub` alike, and `messages` rustc's `unnameable_types` and
`unreachable_pub` beside Buffa's own lints. Buffa 0.9.2 marks nothing protobuf deprecates.

**Its messages.** Under `messages: generate`, beadc runs **`protoc-gen-buffa` 0.9.2**, pinned by
[`protoc-gen-buffa.json`](protoc-gen-buffa.json) as protoc is: its version, the Buffa its code
requires, `=0.9.2`, which a test holds to the Rust workspace's requirement, and each release
binary's sha256. beadc runs the plugin `BEADC_PROTOC_GEN_BUFFA` names, or `protoc-gen-buffa` on the
path, only where a Rust output generates messages, and refuses one of another version;
[`tools/fetch-protoc-gen-buffa.mjs`](tools/fetch-protoc-gen-buffa.mjs) downloads this platform's
binary from Buffa's release into `.protoc-gen-buffa/<version>/`, which git ignores, checks its
sha256 before it runs it, and prints its path. beadc hands it a `CodeGeneratorRequest` itself, no
protoc run: the set it hands protoc for the C# target, protovalidate's options and
`google.api.http` taken out unless the output keeps them, pruned to the files the messages import,
each file's bytes kept; the files that declare a bound message and the files they import,
Google's well-known types and beadc's own files apart; and `config_of`'s settings, `views=true`,
`reflect_mode=vtable`, `unknown_fields=true`, `allow_message_set=true` and an `open_enums_in` each
repeated or map field of a closed enum. The plugin writes no module root, so beadc writes
`messages/mod.rs`, as `buffa-build` writes its include file. An application's build script through
`config_of` over the same set writes the same files.

**Its goldens**, under [`test/golden/rust/`](test/golden/rust/), each a whole output: the comments
fixture's (`comments/`); the subsets' blueprint's, split, its gateway's `bead_http.rs` among them
(`subsets/`); `spec/transcoding.proto`'s with a gateway, its messages Buffa's through the plugin
(`transcoding/`); the interop's, its procedure
that notifies, its command and a failure deprecated (`deprecations/`), and its procedures, a hook
and transports named by Rust's keywords and an acronym (`keywords/`); the messages fixture's
`messages.proto`, its messages Buffa's through the plugin (`messages/`); and its `rules.proto`, its
messages its application's build's (`validations/`). Beside each golden of a `.proto` fixture,
`messages.binpb` is the set it was written from, the one handed to the plugin, or, for the external
one, buf's as it is, which the Rust side's `bead-goldens` hands `config_of`. A test writes them again
and compares them byte for byte, the plugin's files where the pinned plugin runs, as protoc's are;
`crates/bead-goldens` compiles each whole, as an application mounts it, under the workspace's
lint table.

## The rules

A rule's **level** says where it applies: `proto`, on a `.proto` input, each with its fixture under
[`test/proto/`](test/proto/), buf's `PROTOVALIDATE` under
[`test/protovalidate/`](test/protovalidate/); `generate`, between a blueprint and the targets
`generate` writes it with, its case a test of `generate`'s; `blueprint`, on any blueprint, one
written by hand included, each with its cases under [`test/blueprints/`](test/blueprints/), a JSON
Patch (RFC 6902) of the interop's blueprint and the findings it gives by rule name at their JSON
Pointers, or, for what a patch cannot state, a raw text under [`test/form/`](test/form/); or
`breaking`, between two blueprints, the earlier and the current, as [breaking](#breaking) says, each
with its cases under [`test/breaking/`](test/breaking/).

On a blueprint, the rules run in one order, and a stage that finds an error ends the reading: its
JSON and I-JSON, its format, its features, the format's schema, then the rules that span entries and
its `specVersion`. A refusal of the schema maps to its rule by its place in the blueprint; a
refusal at a place no rule names is `BLUEPRINT_SCHEMA`. The findings on identities come in spec
16.10's order: a range's first, then a name's form.

| Rule                        | Level     | Severity | Refuses                                                                                                                                                                                                                                                                                                                                   | Because                                                                                                                                                               |
| --------------------------- | --------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROCEDURE_OPTIONS`         | proto     | error    | an rpc of a Bead service without `(bead.procedure)`                                                                                                                                                                                                                                                                                       | its id cannot be guessed                                                                                                                                              |
| `SERVICE_SKIPPED`           | proto     | warning  | a service without `(bead.service)`                                                                                                                                                                                                                                                                                                        | a forgotten option would drop a service in silence                                                                                                                    |
| `STREAM_RESERVED`           | proto     | error    | `stream` on either side                                                                                                                                                                                                                                                                                                                   | kept for Bead's streams; a subscription is no stream                                                                                                                  |
| `ADMISSION_DEFAULT`         | proto     | error    | a Bead service whose file and service state no admission                                                                                                                                                                                                                                                                                  | the runtime's default admits every call                                                                                                                               |
| `ADMISSION_EMPTY`           | both      | error    | an admission that states no rule: on a `.proto`, no member of `oneof rule` set; on a blueprint, `{}`                                                                                                                                                                                                                                      | an admission says who may call                                                                                                                                        |
| `DEPRECATION_MESSAGE`       | proto     | error    | a `deprecation_message` without `option deprecated = true`                                                                                                                                                                                                                                                                                | one place says it                                                                                                                                                     |
| `FAILURES_ENUM`             | proto     | error    | a `failures` naming no enum of the set; an `allow_alias` on it; a procedure's failure naming no value of it                                                                                                                                                                                                                               | the catalogue must exist, one name a code                                                                                                                             |
| `PAYLOAD_TYPE_FIELD`        | proto     | error    | a field or an extension, a file's or a message's, whose type is `bead.Raw`, `bead.Text` or `bead.Json`; a map whose values are, by its own name                                                                                                                                                                                           | their protobuf form is never written                                                                                                                                  |
| `OPTIONS_COPY`              | proto     | error    | a `bead/options.proto` among the project's roots, read before buf compiles                                                                                                                                                                                                                                                                | beadc compiles its own                                                                                                                                                |
| `VALIDATE_COPY`             | proto     | error    | a `buf/validate/validate.proto` among the project's roots, read before buf compiles                                                                                                                                                                                                                                                       | beadc compiles its own, protovalidate's v1.2.2                                                                                                                        |
| `buf:PROTOVALIDATE`         | proto     | error    | what buf's `PROTOVALIDATE` lint rule refuses, run where a file imports protovalidate's options: a minimum above its maximum, a pattern that does not compile, a type's rules on another type, at buf's line and column                                                                                                                    | the standard's own check of coherent rules, at the builder's pin; beadc reads no rule further where it refuses one                                                    |
| `VALIDATE_RULE_UNSUPPORTED` | proto     | error    | a member of protovalidate's options beyond the first set, a predefined rule among them, `cel` and `cel_expression`, or a pattern beadc's compiler does not take                                                                                                                                                                           | a rule written and not judged would let through what a protovalidate server refuses                                                                                   |
| `VALIDATE_PATTERN_LARGE`    | proto     | error    | a `pattern` whose table passes 16,384 cells, or whose automaton passes 16 times as many while it is built: anchor it, narrow its `.`, shorten its repetition                                                                                                                                                                              | each runtime walks the table, its memory bounded                                                                                                                      |
| `VALIDATE_RULES_UNPLAYED`   | proto     | warning  | a message of the project's whose rules no request binding reaches                                                                                                                                                                                                                                                                         | Bead judges a request alone, never a result or a notification                                                                                                         |
| `HTTP_COPY`                 | proto     | error    | a `google/api/http.proto` or `annotations.proto` among the project's roots that is not googleapis' own at the commit beadc vendors, a line's CRLF read as LF, or one of the two without the other, read before buf compiles                                                                                                               | beadc compiles its own pair, pinned in [`proto/pins.json`](proto/pins.json); a project's identical pair stands for it, which buf builds in its place                  |
| `HTTP_RULE_FIELD`           | proto     | error    | a variable whose field path names no field, passes through a repeated, a map or a well-known field, or ends at a repeated, a map or a message field                                                                                                                                                                                       | `http.proto` binds a variable to a non-repeated scalar field, through non-repeated message fields                                                                     |
| `HTTP_RULE_BODY`            | proto     | error    | a `body` naming no top-level field of the request, or one its template's variable binds; a `body` on a `get` or a `delete`                                                                                                                                                                                                                | AIP-127: one field, one value; a `GET` or a `DELETE` carries no body                                                                                                  |
| `HTTP_RULE_RESPONSE_BODY`   | proto     | error    | a `response_body` naming no top-level field of the result                                                                                                                                                                                                                                                                                 | its body is that field's JSON                                                                                                                                         |
| `HTTP_RULE_CUSTOM`          | proto     | error    | a `custom` pattern                                                                                                                                                                                                                                                                                                                        | its method's semantics, `*` or `HEAD` among them, are none Bead can judge, and AIP-127 has a rule not use it                                                          |
| `HTTP_RULE_NESTED`          | proto     | error    | an `additional_bindings` within one                                                                                                                                                                                                                                                                                                       | `http.proto` forbids it                                                                                                                                               |
| `HTTP_RULE_BODY_DIFFERS`    | proto     | warning  | a binding whose `body` is not its rule's                                                                                                                                                                                                                                                                                                  | AIP-127 has every binding of a rule take one body                                                                                                                     |
| `HTTP_QUERY_UNBINDABLE`     | proto     | warning  | a `get` or a `delete` rule whose request holds, unbound by its template, a field the query cannot carry: a map, a repeated message, a well-known type but a `Timestamp`, a `Duration`, a `FieldMask` and a wrapper                                                                                                                        | no caller of that route sets the field                                                                                                                                |
| `HTTP_UPDATE_MASK`          | proto     | warning  | a `patch` whose request holds an `update_mask` that is no `google.protobuf.FieldMask`                                                                                                                                                                                                                                                     | AIP-134: a gateway fills a `FieldMask` named so from a `PATCH`'s body, and no other                                                                                   |
| `HTTP_REQUIRED_UNBOUND`     | proto     | error    | a rule whose request holds a field of `LEGACY_REQUIRED` presence, on a path each message field of which is required or held present by a variable, that neither its template, its body nor its query can set: a `Struct`, a `Value`, a `ListValue`, an `Any` or an `Empty`, a message of maps alone, or one the query reaches no field of | a gateway refuses every call to it, 400 `PAYLOAD_UNDECODABLE` (transcoding 5.2, step 4)                                                                               |
| `HTTP_PATCH_REQUIRED`       | proto     | warning  | a `patch` whose body names a message field and whose request holds an `update_mask` of `google.protobuf.FieldMask`, its body's message holding a field of `LEGACY_REQUIRED` presence no variable binds                                                                                                                                    | its derived mask names that field on every call, and a caller keeps it unchanged only by an `update_mask` of its own (transcoding 4.5, AIP-203)                       |
| `HTTP_ANY`                  | proto     | warning  | a `google.protobuf.Any` a binding reaches, at its field                                                                                                                                                                                                                                                                                   | a gateway writes one whose type is among the blueprint's messages, and answers any other 500                                                                          |
| `CSHARP_NAMESPACE`          | proto     | error    | a `csharp_namespace` that is no C# namespace, identifiers of ASCII letters, digits and `_` by dots                                                                                                                                                                                                                                        | the C# target writes it as it is, `namespace <it>;`: anything else would be the `.proto` author's code in every consumer's build, which protoc's own C# writes alike  |
| `BLUEPRINT_JSON`            | blueprint | error    | a text not UTF-8, at its byte; a member twice, a surrogate alone, a number with a fraction or an exponent, at its JSON Pointer                                                                                                                                                                                                            | I-JSON (RFC 7493 §2.1, §2.3); a reader's value changes                                                                                                                |
| `FORMAT_UNKNOWN`            | blueprint | error    | a `format` but `bead-blueprint/1`                                                                                                                                                                                                                                                                                                         | a reader refuses a major it does not know                                                                                                                             |
| `FEATURE_UNKNOWN`           | blueprint | error    | a `requires` naming a feature this beadc does not know; it knows `legacy-required` and `validate`                                                                                                                                                                                                                                         | never ignored in silence, as JOSE's `crit` (RFC 7515 §4.1.11)                                                                                                         |
| `BLUEPRINT_SCHEMA`          | blueprint | error    | a refusal of the format's schema at a place no rule names: a member unknown, a type, a member missing                                                                                                                                                                                                                                     | the format is its schema                                                                                                                                              |
| `SERVICE_ID_RANGE`          | blueprint | error    | a service id missing, 0, or past 65,535                                                                                                                                                                                                                                                                                                   | u16 (spec 16.2); 0 is the protocol's (16.3)                                                                                                                           |
| `SERVICE_REVISION_RANGE`    | blueprint | error    | a revision missing, 0, or past 2,147,483,647                                                                                                                                                                                                                                                                                              | 0 means unknown to a relay (16.9)                                                                                                                                     |
| `PROCEDURE_ID_RANGE`        | blueprint | error    | a procedure id missing, 0, or past 65,535                                                                                                                                                                                                                                                                                                 | u16, never 0 (16.2)                                                                                                                                                   |
| `FAILURE_CODE`              | blueprint | error    | a failure code below 1 or past 65,535, or two failures of one code                                                                                                                                                                                                                                                                        | codes 1 to 65,535 (spec 9.5), one name a code                                                                                                                         |
| `PROCEDURE_LIMIT_RANGE`     | blueprint | error    | a `maximumPayloadBytes` below 1 or past 2,147,483,647                                                                                                                                                                                                                                                                                     | C#'s `int?`                                                                                                                                                           |
| `RESERVED_RANGE`            | blueprint | error    | a reserved range whose first or last is 0 or past 65,535, or whose first is after its last                                                                                                                                                                                                                                                | ranges of real ids                                                                                                                                                    |
| `NAME_FORM`                 | blueprint | error    | a name off its form: a procedure's, a hook's, a service's, a failure's, a reserved one's                                                                                                                                                                                                                                                  | one name in every casing, out of the debug filter's grammar (spec 16.4, 16.5)                                                                                         |
| `SERVICE_ID_UNIQUE`         | blueprint | error    | two services of one id                                                                                                                                                                                                                                                                                                                    | one blueprint is one id space                                                                                                                                         |
| `PROCEDURE_ID_UNIQUE`       | blueprint | error    | two procedures of a service of one id                                                                                                                                                                                                                                                                                                     | one address, one procedure                                                                                                                                            |
| `ID_RESERVED`               | blueprint | error    | a service id, procedure id or failure code its scope reserved                                                                                                                                                                                                                                                                             | an id is for life (16.8)                                                                                                                                              |
| `NAME_UNIQUE`               | blueprint | error    | two names of one scope that are one, as [the names](#the-names) say                                                                                                                                                                                                                                                                       | a filter folds ASCII case (16.6)                                                                                                                                      |
| `NAME_RESERVED`             | blueprint | error    | a procedure or service name its scope reserved, compared as 16.6 compares                                                                                                                                                                                                                                                                 | a retired name keeps its dashboards                                                                                                                                   |
| `ENCODING_FIT`              | blueprint | error    | a `proto` binding to `bead.Raw`, `bead.Text` or `bead.Json`                                                                                                                                                                                                                                                                               | a payload type's encoding is its own                                                                                                                                  |
| `NOTIFICATION_MESSAGE`      | both      | error    | a notification binding missing on a procedure that notifies, or present on one that does not; on a `.proto`, a `notifies` naming no message of the set                                                                                                                                                                                    | the notifications' type; a command notifies nothing                                                                                                                   |
| `NOTIFICATION_RESULT`       | blueprint | warning  | a procedure that notifies whose result is `raw`                                                                                                                                                                                                                                                                                           | a subscription's result goes in one envelope (spec 11.6)                                                                                                              |
| `FAILURE_UNKNOWN`           | blueprint | error    | a procedure listing a failure its service's catalogue lacks                                                                                                                                                                                                                                                                               | the list narrows the catalogue                                                                                                                                        |
| `BINDING_SOURCE`            | blueprint | error    | a `proto` binding whose message `proto.messages` does not list, or a blueprint with a `proto` binding and no `proto`                                                                                                                                                                                                                      | such a blueprint is never taken alone                                                                                                                                 |
| `PROTO_FILE`                | blueprint | error    | a `proto` path off its form, `..`, absolute or by a backslash, or one `proto.files` does not list; a service's `proto` in a blueprint with no `proto`                                                                                                                                                                                     | a path a blueprint carries names a file the front end read, and nothing else: relative, by `/`, free of `.` and `..`, as protoc's plugin protocol holds a file's name |
| `NAME_TARGET`               | both      | error    | a name an official target reserves, as [the names](#the-names) list them; on a `.proto`, a class a service gives that a message or an enum of its C# namespace holds                                                                                                                                                                      | the key must be the name                                                                                                                                              |
| `HTTP_RULE_TEMPLATE`        | both      | error    | a template off `http.proto`'s grammar: no leading `/`, a `**` that is not its last segment, a variable within a variable or one that does not close, a literal that is no segment, a verb that is no literal                                                                                                                              | spec/transcoding.md 3.9; the reasons are [`spec/transcoding.json`](../spec/transcoding.json)'s `templates`                                                            |
| `HTTP_RULE_COMMAND`         | both      | error    | a rule on a command                                                                                                                                                                                                                                                                                                                       | a server sends a command; no HTTP client calls one                                                                                                                    |
| `HTTP_BINDING_NATIVE`       | both      | error    | a variable, a `body` other than `*`, a `get` or a `delete` on a `raw`, `text` or `json` request; a `response_body` on a result that is no `proto` message                                                                                                                                                                                 | such a payload has no field: its body is the payload whole                                                                                                            |
| `HTTP_GET_UNMARKED`         | both      | warning  | a `get` rule on a method not marked `option idempotency_level = NO_SIDE_EFFECTS`                                                                                                                                                                                                                                                          | served as written, its author's word that it reads; the gateway refuses a navigation from another site to it (transcoding 10.1, step 5)                               |
| `HTTP_GET_UNBINDABLE`       | both      | warning  | a procedure marked `NO_SIDE_EFFECTS` whose request the query cannot carry whole, a native one among them                                                                                                                                                                                                                                  | it has no default `GET` (transcoding 3.2)                                                                                                                             |
| `DESCRIPTION_TARGET`        | blueprint | error    | a description, a service's, a procedure's or a failure's, holding a C0 control but tab, LF and CR, or U+FFFE or U+FFFF                                                                                                                                                                                                                    | XML 1.0's `Char` holds none of them, so no C# documentation comment writes one, raw or by reference                                                                   |
| `VALIDATE_RULE_FIT`         | blueprint | error    | a field's rules of another type than its own: a scalar's or an enum's but its own, a wrapper's but its scalar's, a repeated field's but `repeated`, a map's but `map`, an item's, a key's or a value's alike; a message's `oneof` naming a field its rules do not list                                                                    | a blueprint is read without its `.proto`; what buf's PROTOVALIDATE takes on a `.proto` it takes                                                                       |
| `FEATURE_UNGENERATED`       | generate  | error    | an output whose target does not generate a feature its blueprint requires                                                                                                                                                                                                                                                                 | a rule is never declared and played by one side alone                                                                                                                 |
| `HTTP_ROUTE_OVERLAP`        | generate  | error    | two rules of one method, over every service of the blueprint, that tie under transcoding 3.5's precedence: one template up to its variables' names                                                                                                                                                                                        | no precedence tells them apart, as Vanguard refuses one method on one template                                                                                        |
| `HTTP_ROUTE_RESERVED`       | generate  | error    | a rule at `/openapi.json`, at the HTTP transport's pathname, `/bead`, or at a default route's own template, under `beadc.yaml`'s prefix                                                                                                                                                                                                   | a gateway keeps them; a rule under the prefix is taken                                                                                                                |
| `HTTP_UNGENERATED`          | generate  | error    | an output with a `gateway` whose target writes no route table                                                                                                                                                                                                                                                                             | a target without HTTP generates every other output as it does                                                                                                         |
| `WIRING_UNGENERATED`        | generate  | error    | a key of an output's `wiring` whose kind its target does not wire, placed at the key: the Rust target wires no `amqp`                                                                                                                                                                                                                     | the support matrix names the row; a target generates every other output as it does                                                                                    |
| `SELECTOR_UNMATCHED`        | generate  | error    | an `include` or `exclude` of an output's selection that names no service or no procedure of it, or one its entry cannot hold: a command in a transport's or the gateway's, a procedure its server does not hold in a transport's                                                                                                          | a selector copied from the `.proto`, or a slip, would select nothing in silence: the selector's form is the Bead names', not buf's `types`                            |
| `SELECTION_EMPTY`           | generate  | error    | a `procedures` of an output's server, client or transport whose selections select none; `[]` written is none on purpose                                                                                                                                                                                                                   | a class or a transport that holds nothing is a slip, and `[]` says none                                                                                               |
| `GATEWAY_EMPTY`             | generate  | error    | a `gateway` that selects no request and no procedure that notifies                                                                                                                                                                                                                                                                        | a gateway of no route serves only its document, which says nothing                                                                                                    |
| `SPEC_VERSION_NEWER`        | blueprint | warning  | a `specVersion` newer than the spec this beadc follows                                                                                                                                                                                                                                                                                    | its identity rules may be ones beadc does not know; `format` and `requires` carry the rest                                                                            |

## Payload rules

A `proto` request's message may hold protovalidate's rules,
[`validate.proto` v1.2.2](proto/buf/validate/validate.proto)'s `(buf.validate.field)`,
`(buf.validate.oneof)` and `(buf.validate.message)`, each meaning what that file states of it
([spec 18](../spec/spec.md#18-payload-rules),
[decision 0035](../docs/decisions/0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md)).
beadc compiles them into each target's validator; neither runtime evaluates CEL nor runs a regex
engine of its platform's.

- **The first set**, beadc's step 1: on every field `required` and `ignore`; a number's `const`,
  `lt`, `lte`, `gt`, `gte` and their ranges, the reversed included, `in` and `not_in`, and a float's
  or a double's `finite`; `bool.const`; a string's `const`, `len`, `min_len`, `max_len`,
  `len_bytes`, `min_bytes`, `max_bytes`, `pattern`, `prefix`, `suffix`, `contains`, `not_contains`,
  `in` and `not_in`; bytes' `const`, `len`, `min_len`, `max_len`, `prefix`, `suffix` and
  `contains`; an enum's `const`, `defined_only`, `in` and `not_in`; `repeated`'s `min_items`,
  `max_items`, `unique` and `items`; `map`'s `min_pairs`, `max_pairs`, `keys` and `values`;
  `(buf.validate.oneof).required`; `(buf.validate.message).oneof`; a wrapper's scalar's rules,
  judged on its value once set. `example` is carried, never judged. Every other member is
  `VALIDATE_RULE_UNSUPPORTED`: `cel` and `cel_expression`, whose rules in CEL are ahead (decision
  0035), the well-known string formats, `bytes.pattern`, `bytes.in` and `bytes.not_in`, `any`,
  `duration`, `timestamp`, `field_mask`, predefined rules, and the rules of a repeated wrapper's
  items or of a map's wrapper values, which both libraries keep as messages.
- **What is judged**: a request's message, and every message its fields reach that holds a rule or
  leads to one; a result and a notification never, so rules no request reaches are
  `VALIDATE_RULES_UNPLAYED`. Each such message is listed in `proto.messages` with its `rules`: its
  fields that hold a rule, lead to one or a message's oneof names, by number, each its name, its
  type (`{"scalar"}`, `{"enum"}`, `{"message"}` or `{"wrapper"}`, by the scalar wrapped), its
  `label` and its map's `key`, its presence, its `oneof`, and its `(buf.validate.field)` in
  protobuf's JSON mapping by proto names, a float's or a double's value as the string of the double
  it is; its own `(buf.validate.message)`; its oneofs' `(buf.validate.oneof)`, by index. The
  blueprint then requires `validate`, which each target declares it generates.
- **The order** is spec 18.5's, Bead's own: the fields by number, each's `required`, then its type's
  rules by their members' numbers, a range at its lower member, then its items by index or its
  entries by key, each key then its value, then the message it holds; then the message's oneof
  rules and its oneofs' `required`. Each rule's id, words and bounds are written by beadc, as
  `validate.proto` gives them, fixed by the rule alone.
- **A pattern** is compiled ahead of time
  ([`src/patterns/`](src/patterns/pattern.ts)): rewritten with beadc's own Unicode tables,
  [`src/patterns/unicode.ts`](src/patterns/unicode.ts), Unicode 17.0.0's, compiled by
  `@bufbuild/re2` into RE2's program, then built into the automaton of RE2's unanchored search,
  minimized: each runtime walks its table, one class and one cell a character, whatever the
  pattern. A table past 16,384 cells is `VALIDATE_PATTERN_LARGE`: anchor the pattern, narrow its
  `.`, or shorten its repetition; an unanchored counted `.`, `a.{20}`, is the usual cause.
- **protovalidate's options leave the messages**: what protoc-gen-es and protoc are handed holds
  neither the options nor the import of `validate.proto`, so no bundle carries `validate_pb` and no
  C# project compiles its classes for rules beadc compiled already, unless an output keeps them,
  `keepValidateOptions`.

[`spec/validations.json`](../spec/validations.json) fixes the verdicts, played through the
TypeScript validators beadc writes for [`spec/validations.proto`](../spec/validations.proto) by
`src/targets/typescript/__tests__/validators.test.ts`, over [`test/runtime/`](test/runtime/)'s
reference of the runtime's contract, which needs no runtime's install; the root's
[`tools/protovalidate-differential.mjs`](../tools/protovalidate-differential.mjs) holds each side's
validators to protovalidate-es 1.3.0, the violations compared by rule and by path elements.

## HTTP and the OpenAPI document

A procedure is also an HTTP route, which a gateway answers as one more client of its server
([spec/transcoding.md](../spec/transcoding.md),
[decision 0037](../docs/decisions/0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)).
beadc reads what a `.proto` says of it and writes what a gateway serves; a runtime's transcoding
layer answers it.

- **The `.proto`'s words, read as they are**: each method's `option (google.api.http)`, googleapis'
  [`http.proto`](proto/google/api/http.proto) and
  [`annotations.proto`](proto/google/api/annotations.proto), vendored at googleapis 14a161a and
  pinned by their sha256 in [`proto/pins.json`](proto/pins.json), as protovalidate's
  `validate.proto` is; and its `option idempotency_level`, `descriptor.proto`'s own. Each
  procedure's `http` member holds them, resolved: its `idempotencyLevel`, left out for
  `IDEMPOTENCY_UNKNOWN`, and its `rules`, each a method, a template, a `body` and a `responseBody`,
  each of a rule's `additional_bindings` a rule of its own in their order.
- **The messages' shapes**: every message a binding reaches, through its fields, is listed in
  `proto.messages` with its `fields`, by number, each its name, its number, its JSON name, its type,
  its label and a map's key, its presence, whether protobuf requires it, its `oneof`, its
  description and its deprecation; the
  enums they name in `proto.enums`, each value by its name and its number in their declaration's
  order, an alias among them. A well-known type of `google/protobuf/` is named by its full name
  alone, its JSON its own form; `google.protobuf.NullValue` too. These members are under no feature:
  a target that serves no HTTP leaves a route unserved, which refuses what no client was promised. A
  member added is a minor of `bead-blueprint/1`, which an older reader's schema refuses,
  fail-closed; a blueprint an earlier beadc wrote holds no `fields`, which this beadc reads.
- **The routes**: each procedure a client calls, never a command, is answered at its default route,
  `POST <prefix>/<Service>/<procedure>`, `/api` the prefix unless `beadc.yaml`'s `http.prefix` gives
  another; `GET` there where it is marked `NO_SIDE_EFFECTS` and the query carries its request whole;
  then each of its rules, served as written, a `get` rule its author's word that its method reads.
  The default routes are no member of the blueprint: beadc derives them, so a blueprint written by
  hand has them with nothing written.
- **`openapi.out`** writes one OpenAPI 3.1.1 document of the blueprint, in the blueprint's own form
  but for its arrays, which keep their order: its members sorted as RFC 8785 sorts them, two spaces,
  a final line feed. A path a route; a multi-segment variable written expanded into the path, each
  `*` a parameter named by the literal before it, a `**` one parameter of `x-bead-segments`; the
  query's fields by their JSON paths, one `required: true` where protobuf requires its field and
  each message field on its path is required too or held present by a variable, its proto name in
  its description, but an `update_mask` a `PATCH` derives from its body (transcoding 11.4); each
  message's schema the one form Bead's proto JSON form writes, its `required` each field its rules
  require and each protobuf requires, by number (11.7), a pattern beside each `format` and
  `contentEncoding` OpenAPI 3.1's base dialect only annotates, a message's rules in JSON Schema
  2020-12's words where a keyword holds them and in its description where none does; a body less
  what its variables bind written inline, its rules kept, and a field a variable binds into
  required where its message keeps a field protobuf requires left to the body (11.5); `x-bead-events` the events of a procedure that notifies; `default` a
  `Problem` of RFC 9457, 422 a `ValidationProblem` where the request holds rules, 401 with its
  `WWW-Authenticate` where the admission is not `none`; one security scheme, which an operation of
  admission `none` takes optionally. `generate --check` holds it as it holds every file.
- **An output with a `gateway`** writes, beside its services, its route table of the procedures
  it selects, the same data in each language: each procedure a client calls by its descriptor, its
  request's, result's and notification's messages, or the encoding of a native one, whether it is
  marked `NO_SIDE_EFFECTS`, its service's catalogue, and its routes, default first; the document of
  those procedures, embedded byte for byte as `generate` writes it, the one `openapi.out` writes
  where the gateway selects every request and procedure that notifies; the base of an application
  failure's problem type, `openapi.problemTypes`; and the generated code's contract 5. The
  TypeScript target writes `bead_http.ts` at the output's root, `HTTP_ROUTES`, `OPENAPI_DOCUMENT`
  and `HTTP_PROBLEM_TYPES`, each route through `routeOf` of `gateway.runtime`,
  `@francisdesjardins/bead/transcoding` by default;
  the C# target writes `BeadHttp.cs` beside its first service's file, in its namespace, the static
  class `HttpRoutes`: `All`, `OpenApiDocument`, a UTF-8 literal, and `ProblemTypes`; the Rust
  target writes `bead_http.rs` at the output's root, mounted as `bead_http`: `HttpRoutes::get()`,
  made once a process, its messages' JSON forms one `bead_protobuf::JsonForm` over the pool they
  embed, `OPENAPI_DOCUMENT`, a string literal of Rust's escapes, and `HTTP_PROBLEM_TYPES`. An output
  without it writes none and embeds nothing, so no package carries a document it never serves.
  The same file writes a client of each service, `<Service>HttpClient` (transcoding 12), over the
  runtime's caller, which writes each request and reads each answer by its gateway's mapping, an
  RFC 9457 problem read as a Bead failure of its code and its scope: a requester of each procedure
  a client calls, on its default `POST` route alone, and, for one that notifies, a stream of its
  result then its notifications, through `fetch` in TypeScript, `HttpClient` in C# and hyper in
  Rust; a command has none. Each takes its gateway's URL first and its options last:
  `new HelloHttpClient(url, options?)`, `hello.sayHello(request, options?)` and
  `hello.subscribeCountDown(request, options?)` in TypeScript, `new HelloHttpClient(uri, options)`,
  `hello.SayHello(request, options)` and `hello.SubscribeCountDown(request, options)` in C#,
  `HelloHttpClient::new(url, &options)?`, `hello.say_hello(&request, &options)` and
  `hello.subscribe_count_down(&request, &options)` in Rust, flat, as transcoding 12.1 reads.
- **`google.api.http` leaves the messages** as protovalidate's options do: what protoc-gen-es and
  protoc are handed holds neither the option nor the import of `annotations.proto`, unless an output
  keeps them, `keepHttpOptions`. `idempotency_level` stays, protobuf's own.

[`spec/transcoding.proto`](../spec/transcoding.proto)'s output is the goldens under
[`test/golden/typescript/transcoding/`](test/golden/typescript/transcoding/),
[`test/golden/csharp/transcoding/`](test/golden/csharp/transcoding/) and
[`test/golden/rust/transcoding/`](test/golden/rust/transcoding/), its document
[`test/golden/transcoding.openapi.json`](test/golden/transcoding.openapi.json); beadc's tests hold
the document to OpenAPI 3.1's own schema, vendored under [`test/openapi/`](test/openapi/) and pinned
by its sha256, every body [`spec/transcoding.json`](../spec/transcoding.json)'s `writings` hold
valid against its schemas, and every reading taken in the form a schema states valid too, those
beside it named one by one; its `templates` play through the parser and the precedence beadc refuses
ties by.

## The form

A blueprint has one form: its members in RFC 8785's order, by their names' UTF-16 code units; its
strings escaped as RFC 8785 escapes them; its numbers integers; two spaces of indentation, a final
line feed, UTF-8 without a byte order mark; its arrays sorted by identity: files by path, messages
and enums by full name, a message's fields and its rules' fields by number and its oneofs by index,
services by id, procedures by id, failures by code, a procedure's failures in their codes' order,
ranges ascending, names in their code points' order; a rule's own lists, `in` and a message's
`oneof`, an enum's values and a procedure's HTTP rules keep their `.proto`'s order, which the words
and the first name of an aliased value write. `beadc blueprint` writes every
blueprint in it, and `beadc blueprint --check` and `spec/check.py` hold one to it. A layout off its
form is no rule of `check`, as `buf lint` leaves layout to `buf format`.

## Breaking

`beadc breaking` holds the input to an earlier release of it, which `--against` names, and writes
nothing (spec 16.8 and 16.9,
[decision 0022](../docs/decisions/0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)).
It checks the input whole first, as `generate` does: an error there is `check`'s, exit 1, and
nothing is compared.

```sh
./beadc.sh breaking --against-ref v0.3.0                            # through a wrapper, at a tag
git archive --format=tar v0.3.0 | ./beadc.sh breaking --against -   # the same, piped by hand
node builder/src/cli.ts breaking --against ../bead-0.3.0            # on Node: a release's tree
node builder/src/cli.ts breaking spec/interop-blueprint.json --against earlier.json --category WIRE
```

Through a wrapper, `--against` names what the container sees: a folder under the project's, or `-`.

**Two categories, `WIRE` within `API`**, as Google's AIP-180 parts compatibility: `WIRE`, a peer
built from the earlier still talks with one built from the current, its wire compatibility widened
from the bytes to the peer, since a call answered `PROCEDURE_UNKNOWN` breaks a peer whose bytes
still parse; `API`, the default, besides, code written against the earlier's generated API still
compiles and means the same, and so do the metrics and filters that name a procedure. `API` holds
every `WIRE` rule. **The category `HTTP`** is held under either, wherever the earlier blueprint
states an HTTP member, a rule or an idempotency level, or the current `beadc.yaml` writes the
document or an output with a `gateway` ([decision
0037](../docs/decisions/0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)):
a client of the earlier's routes still reaches each, and its JSON reads the same, every route under
the current's prefix; there buf's `WIRE_JSON` stands for `WIRE` under `WIRE`,
`FIELD_SAME_JSON_NAME`, `FIELD_SAME_NAME`, `ENUM_VALUE_SAME_NAME` and `ENUM_VALUE_SAME_JSON_NAME`
among what it adds, since the mapping names what the binary wire numbers; `API`'s `FILE` holds
them already. A service or a procedure renamed moves its default route, which `SERVICE_SAME_NAME`
and `PROCEDURE_SAME_NAME` hold under `API`. A finding of `HTTP` is beside the wire, and moves no
revision.

**By id.** A service is compared by its `serviceId`, a procedure by its `procedureId` within its
service, a failure by its `code`. A name is compared exactly, as a generated member is named, but
where a reservation or a name's absence is read, which compares as spec 16.6 does. Each finding is
placed in the current input, at its JSON Pointer into the current blueprint, or on a `.proto` at the
place that pointer has there, its line ending with the pointer, ` (at /services/0/serviceRevision)`,
which `json` writes as `pointer`. A deletion is placed where its fix goes, the reservation, its
message naming the earlier's entity and its pointer. **Each finding names its subject**, its entity
by ids, which no shift moves: `service:1`, `service:1/procedure:4`, `service:1/failure:7`,
`service:1/procedure:4/failure:7`, `service:1/hook:audited`; a reservation the earlier declared,
`service:1/procedure:19-21` or `service:1/procedure:19`, `service:2-3`, `service:1/name:fail`,
`name:Retired`; a deletion the earlier's entity. Its line ends with it, ` [service:1/procedure:4]`,
which `json` writes as `subject`. It is AIP-122's hierarchy of kinds and ids, each step written
`kind:id` rather than AIP-122's `services/1/procedures/4`, which, a pointer pasted without its
slash, would read as one; SARIF 2.1.0's `logicalLocations[].fullyQualifiedName` is the field, should
`json` grow locations. A service or a procedure the earlier deprecated
and the current takes out, its id reserved, passes `WIRE` and is a finding under `API`, its
generated code gone: it goes in a release that moves the major, the minor before 1.0, which waives
it there.

| Rule                            | Category | Refuses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Because                                                                                                                                                                             |
| ------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SERVICE_NO_DELETE`             | WIRE     | a service id gone, unless the earlier deprecated the service and the current reserves its id; under `API`, a service id gone, deprecated and reserved or not                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | a peer's call is answered `SERVICE_UNKNOWN`; its generated client and server go with it, which buf's `FILE` refuses alike                                                           |
| `PROCEDURE_NO_DELETE`           | WIRE     | a procedure id gone from a service both hold, unless the earlier deprecated it, or its service, and the current reserves its id; under `API`, a procedure id gone, deprecated and reserved or not                                                                                                                                                                                                                                                                                                                                                                                                                                              | it is answered `PROCEDURE_UNKNOWN`; the id travels, the name does not; its requester and its resolver go with it, which buf's `FILE` refuses alike                                  |
| `FAILURE_NO_DELETE`             | WIRE     | a failure code gone from its catalogue, unless the current reserves it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | a code reused means another failure to an earlier peer                                                                                                                              |
| `RESERVED_NO_DELETE`            | WIRE     | an id, a code or a name the earlier reserved that the current does not, ranges read as their ids, names as spec 16.6 compares them; one finding a range the earlier declared, whatever part of it the current released, its subject that range                                                                                                                                                                                                                                                                                                                                                                                                 | a reservation is for life (16.8)                                                                                                                                                    |
| `PROCEDURE_SAME_KIND`           | WIRE     | a command that became a request, or a request, notifying or not, that became a command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | the caller and the answerer trade places                                                                                                                                            |
| `PROCEDURE_STILL_NOTIFIES`      | WIRE     | a procedure that notified and no longer does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | an earlier subscriber is answered, holds nothing and hears nothing more                                                                                                             |
| `PROCEDURE_SAME_ENCODING`       | WIRE     | a binding's encoding changed: its request's, its result's or its notification's                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | the bytes are read another way (spec 17)                                                                                                                                            |
| `PROCEDURE_MESSAGE_SWITCHED`    | WIRE     | a `proto` binding whose message is another, by its full name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | buf compares a message with its namesake alone, so nobody compared these two: check them by hand, then waive it                                                                     |
| `PROCEDURE_SAME_LIMIT`          | WIRE     | `maximumPayloadBytes` changed, either way, stated or left to the router                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | both ends hold the limit, and nothing announces it (spec 12.2)                                                                                                                      |
| `PROCEDURE_ADMISSION_TIGHTENED` | WIRE     | `none` become `session` or a hook; `session` become a hook; a hook become `session`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | a peer that never opens a session, or that a hook admitted, is refused                                                                                                              |
| `PROCEDURE_RULES_TIGHTENED`     | WIRE     | a request's rules tightened, its message one: a rule added to a field both hold, by number; `required` added; `ignore` moved toward judging; a bound raised or lowered, or become exclusive; `len`, `const`, `pattern`, `prefix`, `suffix`, `contains` or `not_contains` set or changed; `in` that lost a value, `not_in` that gained one; `defined_only`, `unique` or `finite` set; a count's minimum raised or its maximum lowered; an item's, a key's or a value's alike; a oneof's `required` set; a message's oneof rule added or changed; a range given reversed, changed. One finding a procedure, naming the field's path and the rule | a request an earlier peer sends, the current refuses (decision 0035)                                                                                                                |
| `SERVICE_SAME_NAME`             | API      | a service renamed; from a `.proto`, its full name changed, moved to another package                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | its generated types are imported by its name                                                                                                                                        |
| `SERVICE_SAME_FILE`             | API      | from a `.proto`, a service declared in another file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | the TypeScript target writes its code at `<file>_bead.ts`, which every import names                                                                                                 |
| `SERVICE_SAME_HOOKS`            | API      | the hooks a service's procedures name, as a set, compared exactly: one finding a hook added or gone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | its server's options name each, required                                                                                                                                            |
| `PROCEDURE_SAME_NAME`           | API      | a procedure renamed, a letter's case included                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | its requester, its resolver and its C# rpc name follow it, and the metrics and filters read it                                                                                      |
| `PROCEDURE_SAME_MESSAGES`       | API      | a `proto` binding whose message is another, by its full name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | the generated types change                                                                                                                                                          |
| `PROCEDURE_SAME_HOOK`           | API      | a procedure admitted by another hook                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | beadc cannot read a hook's code, and the generated member is another                                                                                                                |
| `FAILURE_SAME_NAME`             | API      | a code's failure renamed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `<Name>Failures` and the C# classes of failures name it                                                                                                                             |
| `PROCEDURE_FAILURE_NO_DELETE`   | API      | a failure, by its code, taken out of a procedure's list while its catalogue keeps it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | the procedure's C# class of failures loses a member, and the TypeScript union narrows                                                                                               |
| `NAME_NO_DELETE`                | API      | the name the earlier gave a service id, or a procedure id within a service both hold, that the current gives that id no more, as spec 16.6 compares, and does not reserve, held by another id or by none; a failure's code gone from its catalogue, reserved or not                                                                                                                                                                                                                                                                                                                                                                            | a name never comes to label another procedure (16.8); a failure's generated member goes with its code, which buf's `FILE` refuses alike, and no blueprint reserves a failure's name |
| `SERVICE_REVISION`              | API      | a revision lower than the earlier's; the earlier's, where the service changed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | it counts the releases of its contract, moves in a release whose contract differs, and never goes back (16.9)                                                                       |
| `HTTP_ROUTE_NO_DELETE`          | HTTP     | a rule of a procedure both hold gone, or its method, its template, its body or its response body changed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | a client of the earlier's route reaches nothing, or another field                                                                                                                   |
| `HTTP_GET_NO_DELETE`            | HTTP     | a procedure that had a default `GET`, marked `NO_SIDE_EFFECTS` and its request carried by the query, that has none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | its client is answered 405                                                                                                                                                          |
| `HTTP_ROUTE_SHADOWED`           | HTTP     | a route the current adds that, by transcoding 3.5's precedence, takes a path one of the earlier's answered: a new procedure's default route, literal whole, over a rule's `**` among them                                                                                                                                                                                                                                                                                                                                                                                                                                                      | its client is answered by another procedure                                                                                                                                         |
| `PROTO_SKIPPED`                 | warning  | buf's comparison of the `.proto` not run, where either side was read from a `.proto` or binds a `proto` message: a side a blueprint alone, or an earlier `.proto` this beadc does not compile                                                                                                                                                                                                                                                                                                                                                                                                                                                  | as with `SERVICE_SKIPPED`, a check not run is said; `--fail-on-warning` refuses it                                                                                                  |
| `AGAINST_BLUEPRINT`             | warning  | an earlier folder whose committed blueprint its `.proto`, compiled by this beadc, contradicts, compared by id under `API`, the first finding named; one whose `beadc.yaml` names a blueprint it does not hold                                                                                                                                                                                                                                                                                                                                                                                                                                  | Bead's rules read the blueprint and buf's the `.proto`: two readings of one release are said to differ, never compared in silence                                                   |
| `WAIVER_UNUSED`                 | warning  | an `--except`, a warning's, scoped or buf's, that waived no finding of the run, "neither side holds it" where neither holds its subject's entity by id nor reserves its id or name; nothing waives it                                                                                                                                                                                                                                                                                                                                                                                                                                          | a suppression no finding used is said, as ESLint, ruff, `@ts-expect-error` and IDE0079 say one: a mistyped subject, or a change a release has taken                                 |

A service or a procedure the current adds, a failure added to a catalogue or to a list, a request
that comes to notify, a window, a deprecation, a description and a reservation added break nothing.

**What moves a revision.** A service both sides hold, by id, has changed where any of Bead's rules
finds on it, before any waiver; where it loses a procedure, or gains one, a failure in its catalogue
or in a procedure's list, a reservation, a request that comes to notify, or an admission loosened;
where a request's rules changed, either way; where a deprecation, a procedure's, the service's or a
failure's, is added, changed or withdrawn; and, where both sides are buf images, where a message one
of its `proto` bindings reaches, by its fields' types, changed, compared as its `DescriptorProto`
with what of its file reaches the wire or a Bead target's API, its `syntax`, its `edition` and its
own `features`, which with the edition give its resolved features, and its `csharp_namespace`, which
the C# target's namespace reads; so a field added, or an edition's `DELIMITED`, moves the revision
though no blueprint shows it. Another language's file option, `go_package` and its kind, moves none:
buf's `FILE` holds it under `API`; nor does `(bead.file)`, whose admission and reservations the
blueprints' compare holds. Its revision is then the earlier's plus one at least, and otherwise the
earlier's at least. A jump, and a move where nothing changed, are no finding: `--against` may name
any release, so beadc cannot know the one it names came just before. A service the current adds is
held to nothing. Each is read through the model, never as bytes: an earlier in another member or
array order changes nothing, nor does a description.

**A waiver.** A finding is waived by `--except`, in the call a reviewer reads:

- `--except <RULE>` leaves out a warning that finds no subject, `check`'s or the run's own,
  `PROTO_SKIPPED` or `AGAINST_BLUEPRINT`. A breaking rule is never waived bare, which would waive
  a later change's finding too, in the CI that keeps the call: `--except PROCEDURE_SAME_NAME` is
  refused, exit 2, naming the subject's form, as ESLint's `no-unlimited-disable` refuses a disable
  that names no rule;
- `--except <RULE>@<subject>` waives that rule's finding whose subject is that subject, exactly,
  as its line prints it: `PROCEDURE_NO_DELETE@service:1/procedure:8` waives the one procedure and
  no other, wherever a deletion or an addition before it moves it in the array. A scope is a
  subject of the rule's own kind, one entity: `PROCEDURE_SAME_NAME@service:1` is refused, exit 2,
  naming the form, `service:<id>/procedure:<id>`, and so are a subject off the grammar, a scope that
  begins with `/` or is empty, a pointer, which shifts, and a scope on a rule that finds no subject.
  A run of ids is matched as the finding prints it, the earlier's declaration, never as a scope over
  other findings;
- `--except buf:<RULE>@<path>`, a `.proto` file or folder either side's roots hold: beadc runs buf
  without it, then waives buf's findings of that rule under the path, as buf's `ignore_only` names
  its paths and matches one, the file itself or a file under the
  folder at a part's boundary. A rule buf does not know at its pin is refused, whether buf runs or
  not, and so are one beadc excepts always, one the category's `use`, buf's `WIRE` or `FILE`, does
  not run, and `buf:<RULE>` bare.

**A waiver that waived nothing is said**, `WAIVER_UNUSED`, a warning, one an `--except` that waived
no finding of the run, a warning's, scoped or buf's, at the current input's file:
`--except PROCEDURE_SAME_NAME@service:1/procedure:4 waived nothing: take it out`, with `, and neither
side holds it` where neither side holds the subject's entity by id nor reserves its id or name,
which points at a typo. A well-formed subject neither side holds is that warning, never exit 2:
beadc cannot tell a typo from a change a release has taken. `--fail-on-warning` refuses it, and
nothing waives it: `--except WAIVER_UNUSED` is refused.

An `API` rule under `--category WIRE`, which runs none, is refused. The repository's CI scopes each
waiver to its subject, so a waiver kept until the next release waives the change it was written for
and no other, and its life ends with the release, as [its gates](#its-gates) say.

**The earlier is read, never judged.** The beadc of its release accepted it, and a later beadc may
refuse it by a rule added since. A blueprint, given or committed, is read through its JSON, its
format, its features and its schema, its rules that span entries and its `specVersion` not run;
a refusal is exit 2, its first finding quoted. A folder's `beadc.yaml` is read for its `version`,
its `source` and its `blueprint` alone, so an output key a later beadc dropped stops nothing. A
folder whose `beadc.yaml` names a blueprint it holds gives Bead's rules that blueprint, the
release's own, which `generate` writes and `generate --check` holds, so a derivation this beadc
changed since is a finding of the names it changed; its `.proto` is compiled for buf's rules alone,
its `.proto` rules not run, and a compile this beadc refuses is `PROTO_SKIPPED`, naming buf's first
message. Without a committed blueprint, the folder's `.proto` gives both, and a refusal is exit 2.
Where the folder commits a blueprint and its `.proto` compiles, the two readings are compared by
id under `API`, and a finding is `AGAINST_BLUEPRINT`'s warning, naming the first; so is a blueprint
its `beadc.yaml` names and the folder does not hold, which falls back to its `.proto`. A root the
earlier's `beadc.yaml` names that is no folder, or holds no `.proto`, is refused, exit 2, named as
the `beadc.yaml` names it: `git archive` writes a submodule as an empty folder, and leaves a link
and what `export-ignore` names out.

**buf's rules** run over two buf images, each side's `.proto` roots compiled into buf's image, whose
files mark their imports, then `buf breaking --exclude-imports` under a configuration of beadc's:
`use` is buf's `WIRE` under `WIRE`, and its `FILE` under `API`, since a generated import path
follows a file and `FILE_SAME_PACKAGE` and `FILE_SAME_CSHARP_NAMESPACE` hold what a blueprint does
not, `API` holding buf's whole `FILE`, every language's file options among them;
`bead/options.proto` and protovalidate's `buf/validate/validate.proto`, beadc's own files and never
a project's, are ignored; buf's `SERVICE_NO_DELETE` and every `RPC_*` rule are excepted, since buf
keys a service and an rpc by name, and Bead keys them by id and holds them by its own rules. A
failure's enum stays buf's too: `ENUM_VALUE_NO_DELETE_UNLESS_NUMBER_RESERVED` under `WIRE`,
`ENUM_VALUE_NO_DELETE`, `ENUM_VALUE_SAME_NAME` and `ENUM_VALUE_SAME_JSON_NAME` under `API`, the last
two under `WIRE` too, through `WIRE_JSON`, where the category `HTTP` is held. Each finding is an
error, its rule `buf:` and buf's, `buf:FIELD_SAME_TYPE`, its message buf's, at buf's line and column
in the current roots, or, for a file the current lost, at the earlier's path, on disk where the
earlier is a folder, else by the path its import names. buf's exit 100 is its findings, 0 none, any
other its refusal, exit 2. Where the category `HTTP` is not held, `WIRE_JSON` is not run: a `json`
binding's bytes are the payload itself (spec 17), never protobuf's JSON mapping.

| `--against`                           | Bead's rules read                                                                                                                                                                                                            | buf's rules read                                                          |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| a folder holding `beadc.yaml`         | the blueprint it names, `source.blueprint` or the `blueprint` output, where the folder holds it; else its `.proto` roots, compiled                                                                                           | its `.proto` roots, compiled, where both sides have them                  |
| a folder without one                  | the current source's paths, taken from the current `beadc.yaml`'s folder into this one; a root named on the command line, the folder itself as that root; a blueprint named on the command line, refused: name the earlier's | the same                                                                  |
| `-`                                   | a tar on standard input, as `git archive --format=tar` writes it, extracted in the run's work area, read as a folder, then removed                                                                                           | as a folder                                                               |
| a blueprint's file                    | that blueprint                                                                                                                                                                                                               | none: `PROTO_SKIPPED`, where a side came from a `.proto` or binds `proto` |
| a `.binpb`, or a file that is no JSON | refused, exit 2: a release's `.proto` is its tag's, named by its folder, piped as its `git archive`, or `--against-ref` through a wrapper                                                                                    |                                                                           |

**The archive** is read as `git archive` writes it and no further: POSIX.1-2001's pax interchange
format, 512-byte ustar headers, a global header skipped, an extended header's `path` and `size`,
which override the ustar header's as GNU tar and bsdtar read them, folders and regular files. A
link is not written, a file the ref's `.gitattributes` marks `export-ignore` is not in the
archive, and a submodule is an empty folder, as for every consumer of `git archive`: an earlier
that needs any of them is named by its folder. A path absolute, empty, holding `..` or a NUL, an
entry over a path an earlier one gave, a header off its checksum and an archive cut short, which a
`git archive` that failed leaves, are refused, exit 2; so is `--against -` whose standard input is
a terminal.

**Its cases**, beside the rules': a JSON Patch of the interop's blueprint for each side,
`earlier` and `current`, and the findings by rule name at their pointers, under the case's
category, `API` unless it names `WIRE`, which runs under both, in
[`test/breaking/<RULE>/`](test/breaking/); a `.proto` case for every rule, a shared earlier and in
each case its current, the findings by rule at their lines and columns, in
[`test/breaking/proto/`](test/breaking/proto/); buf's rules run once, over one pair that breaks a
field, in [`test/breaking/buf/`](test/breaking/buf/); and a tar `git archive` wrote, in
[`test/breaking/archive/`](test/breaking/archive/).

## Its gates

CI's `builder` job installs, fetches protoc by its pin and checks its sha256, then runs `yarn test`,
`BEADC_PROTOC_REQUIRED=1` turning a test that would skip without protoc into one that fails, then
`beadc check` and `beadc blueprint --check` over the interop's blueprint, and from the repository's
root `node builder/src/cli.ts generate --check` over the root's [`beadc.yaml`](../beadc.yaml), which
holds each side's interop to what beadc generates from its blueprint, and from the demo's folder
over its own, the sign-up service, then the root's `tools/check-validations.mjs` and
`tools/check-transcoding.mjs`, which hold each side's validators of `spec/validations.proto`, and
its route table and document of `spec/transcoding.proto`, to what beadc writes for them, on Linux
and on Windows, on Node 26, and on Linux on Node 24.9 besides; and `yarn check` on Linux, whose
types, the goldens' types, lint, format and generated code no platform moves. On every leg, the
wrappers' tests hold `beadc.sh` and `beadc.ps1` to one contract against a stand-in engine, a native
`docker.exe` on Windows, `BEADC_WRAPPERS_REQUIRED=1` turning a test that would skip without bash,
pwsh 7.6 or, on Windows, the right to make a symbolic link into one that fails. On Linux, last,
`beadc breaking` holds the interop's blueprint and `examples/hello` to the last release,
`git archive` piped into `--against -`: the last release carries both; one without a blueprint, or
none found, fails the step, so it never passes by comparing nothing. The last release is the newest
`vX.Y.Z`, as `tools/release.mjs` reads one, whose commit is not HEAD's, read by the tag's commit,
never by ancestry, which the shallow fetch does not hold: on a release's own commit, `main`'s, the
release before it, so a waiver the release carried still waives its change there. The step runs
under `--fail-on-warning`, so a waiver that waived nothing fails it. A waiver stands on its line,
scoped to its subject, for the cycle of the change it was written for: `tools/release.mjs tag`,
which ends on `develop` at its back-merge, writes the CI file without the waivers the tagged commit
carries, and prints the commit before the one push, which carries `develop`'s tip without them;
`prepare`, on a hotfix, which starts from `main`, writes it without every waiver, each moot since
the release `main` holds. A branch behind a release's merge-back merges `develop` first, or meets
the release's moot waivers. On the image's legs, Linux on Node 26, amd64 on `ubuntu-26.04` and arm64
on `ubuntu-26.04-arm`, each natively: the image, which `yarn test` runs through each wrapper under
`BEADC_IMAGE_REQUIRED=1`: `beadc version`, `generate --check` over the root's `beadc.yaml` and over
[`examples/hello`](../examples/hello/README.md)'s, the messages fixture in both languages, a
project's files written as the caller and an interrupt's 130; and shellcheck 0.11.0, from its image
by its digest, and PSScriptAnalyzer 1.25.0 over the wrappers. Beside them, on both architectures,
`builder-image` builds the image's test stage: beadc's tests on the image's own Node, protoc and
environment. The C# side's `dotnet` job builds the
C# goldens in its solution, under that side's gates, and `dotnet format` leaves them to their
generator. The Rust side's `rust` job compiles the Rust goldens whole under that side's lints, as an
application mounts them, through `bead-goldens`.
