# beadc, Bead's builder

beadc reads the services a `.proto` declares with Bead's options, compiles the files with buf and
resolves them into a blueprint, `bead-blueprint/1`. A blueprint is one JSON file that states each service
and its procedures, with no default left to interpret
([decision 0022](../docs/decisions/0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)).
From it, beadc generates a typed server, where you write only the resolvers, and a typed client, in
TypeScript, C# and Rust. It also compares a contract with its last release.

[Your first service](../docs/guides/first-service.md) runs what `beadc init` writes and adds a call to it.
[Getting started](../docs/guides/getting-started.md) then builds a complete project, a C# server and a
TypeScript client. [How Bead fits together](../docs/guides/architecture-overview.md) shows where beadc
stands among the parts, and [Installing Bead](../docs/guides/installing.md) covers the libraries the
generated code runs on. This README is beadc's reference.

A project runs beadc from its image, through one of two [wrappers](#the-image-and-its-wrappers). In this
repository it runs on Node 24.9 or later, from its sources: `node builder/src/cli.ts`.

## The commands

| Command                                                     | What it does                                                                                                                                    |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `beadc init <name>`                                         | Writes a contract in the current folder: a `.proto` of one service, `beadc.yaml`, `buf.yaml`, the two wrappers and the lines git needs          |
| `beadc init <name> --language typescript\|csharp\|rust …`   | Writes [a service](#a-service) in that language, which compiles, starts and answers                                                             |
| `beadc check [<root or blueprint>]`                         | Runs [the rules](#the-rules) over a folder of `.proto` files, a blueprint, or `beadc.yaml`'s source                                             |
| `beadc blueprint [<root or blueprint>] [-o <file>]`         | Runs `check`, then writes the blueprint in [its form](#the-form). `--descriptor-set-out <file>` also writes buf's descriptor set                |
| `beadc blueprint --check [<root or blueprint>] [-o <file>]` | Writes nothing, and fails on the first line where the blueprint's file differs from its form                                                    |
| `beadc generate`                                            | Runs `check` over `beadc.yaml`'s source, then writes every file `beadc.yaml` names                                                              |
| `beadc generate --check`                                    | Writes nothing, and fails on a file that is missing, differs, or should no longer be there. It reads CRLF as LF                                 |
| `beadc breaking [<root or blueprint>] --against <earlier>`  | Runs `check`, then compares the input with an earlier release, by [the breaking rules](#breaking)                                               |
| `beadc wrapper beadc.sh\|beadc.ps1`                         | Prints that wrapper, filled with beadc's version                                                                                                |
| `beadc clean [--all]`                                       | Removes the [work areas](#where-beadc-works) that ended runs left behind                                                                        |
| `beadc version`                                             | Prints the versions of beadc, buf, protobuf-es, protoc and protoc-gen-buffa, the blueprint's format, the spec's version and the options' number |

`check`, `blueprint` and `breaking` read the nearest `beadc.yaml`, from the current folder upward, when the
command line names no input. `generate` reads `beadc.yaml` alone. A command that finds an error writes nothing.

| Flag                                | What it does                                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `--error-format text\|json\|github` | How findings print. `text` is the default                                                                            |
| `--fail-on-warning`                 | A warning also gives exit 1                                                                                          |
| `--except <RULE>`                   | Leaves out a warning by its name, never an error. On `breaking` it is a [waiver](#waivers), and leaves out a finding |
| `--against`, `--category WIRE\|API` | `breaking`'s: the earlier release, and which rules run                                                               |
| `--help`                            | Prints the usage                                                                                                     |

A finding prints on one line, `file:line:column: severity RULE: message` in a `.proto`. In a blueprint, its
place is a JSON Pointer ([RFC 6901](https://www.rfc-editor.org/rfc/rfc6901)):
`file#/services/0/serviceId: severity RULE: message`. `json` prints one object a line. `github` prints
GitHub's workflow commands. Where `GITHUB_WORKSPACE` is set, their paths are relative to it.

| Exit | Meaning                                                                                                                                                                                |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Done. There may be warnings                                                                                                                                                            |
| 1    | An error, a breaking finding, a difference under `--check`, or a warning under `--fail-on-warning`                                                                                     |
| 2    | The call or its input cannot be read or used: a bad flag, a `beadc.yaml` beadc refuses, a `.proto` buf does not compile, a protoc missing or off its pin, a refusal of the file system |

## `beadc.yaml`

It stands at the project's root, and says what beadc reads and what `generate` writes:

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
blueprint: generated/bead.blueprint.json # where `beadc blueprint` and `beadc generate` write
outputs:
  - language: typescript # or csharp, or rust
    out: typescript/generated # the output's folder
    importExtension: ts # what a relative import ends with: none, js or ts (the default)
    runtime: '@francisdesjardins/bead/service' # the default; or a path relative to out, no extension
    protoRuntime: '@francisdesjardins/bead/proto' # the proto check's module, the default; or alike
    messages: generate # the default; or external, another generator's, with messagesOut
    # messagesOut: typescript/messages # where messages: external finds them
    # keepValidateOptions: true # protovalidate's options kept in the messages generate writes
    # keepHttpOptions: true # google.api.http kept in the messages generate writes
    # server: # its server class, of what it selects; neither server nor client: both, whole
    #   procedures: { include: [Greeter/*], exclude: [Greeter/audit] }
    #   transports: # the procedures each transport takes, bead_served.ts, by the key it is handed
    #     webSocket: { kind: websocket } # every request and procedure that notifies the server holds
    #     admin: { procedures: { include: [Greeter/audit] } }
    # client: {} # its client class, every procedure; written beside server to keep both
    #   transports: { webSocket: { kind: websocket } } # its transports, each its kind alone
    # wiring: {} # bead_wiring.ts, createWiring, over the transports' kinds
    # gateway: # its route table, bead_http.ts, the OpenAPI document and the HTTP client
    #   procedures: { kind: [request], idempotencyLevel: [NO_SIDE_EFFECTS] }
    #   runtime: '@francisdesjardins/bead/transcoding' # the route table's runtime, the default
  - language: csharp
    out: dotnet/generated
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
#   out: generated/openapi.json # where generate writes the OpenAPI document
#   title: Greeter # its info.title; the services' names otherwise
#   security: { type: http, scheme: bearer } # its one security scheme, the default
#   problemTypes: https://example.com/problems/ # an application failure's problem type, its name after it
```

Every path stays under the folder that holds `beadc.yaml`. A key beadc does not know is refused. So are two
outputs whose folders are the same or one inside the other, since each folder is one output's own.

A C# output takes its namespace from the `.proto` file, and `namespace` is then refused. A blueprint gives
none, so with a blueprint as the source each C# output must state `namespace`. `generate` refuses a blueprint
as its source when a procedure binds a `proto` message, since only the `.proto` declares it.

For a `.proto` source, `generate` also writes a copy of the options files (Bead's, protovalidate's and
googleapis') under `.beadc/include/`, so an editor can resolve their imports. Have git ignore that folder, as
`init` does: `--check` never compares it, and a build that reads it runs after `generate`.

A service can take its contract from a folder under its own, such as a submodule: `source.contract` gives
that folder and the version the service takes. beadc reads the folder's own `beadc.yaml`, and refuses a
`contract.version` that differs (`CONTRACT_VERSION_DIFFERS`) or a `.proto` root outside the folder
(`CONTRACT_ROOT_OUTSIDE`).

### Several packages from one contract

An output's `server`, `client` and `gateway` each select the procedures they hold
([decision 0048](../docs/decisions/0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md)).
One contract can then give a package that serves some procedures, and another that only calls them. An
output that names neither `server` nor `client` writes both. An output that names one writes that one
alone, so keep both with `client: {}` beside a `server` that has settings.

- `server.procedures` is what the server class serves. `server.transports` lists the procedures each
  transport takes, by a key you choose. A transport answers a call to any other procedure as if it had no
  resolver (spec 9.11). A transport takes no command, since a server sends commands and answers none.
- `client.procedures` is what the client class calls and, for commands, answers. `client.transports` lists
  the clients the wiring makes. Beside a wired `server`, `transports: {}` leaves the client out of the wiring,
  for your application to make: one a peer, say, whose names are known only as it runs. `init --client`
  adds its transports there, and the wiring then makes it.
- `gateway.procedures` is what the HTTP routes, the OpenAPI document and the HTTP client hold. `gateway: {}`
  holds every request and every procedure that notifies.
- `wiring: {}` generates the code that makes and joins the transports, the server and the clients
  ([the wiring](#the-wiring)). Each transport then states its `kind`: `websocket`, `http`, `mqtt` or `amqp`.

A `procedures` is one selection or a list of them, and holds a procedure that any of them holds. `[]` holds
none. A selection narrows by `include` and `exclude`, by `kind` (`request`, `notifies`, `command`) and by
`idempotencyLevel` (`NO_SIDE_EFFECTS`, `IDEMPOTENT`, or `IDEMPOTENCY_UNKNOWN` for a method that states none).
`include` and `exclude` take Bead's names, `Hello/sayHello` or `Hello/*`, never the `.proto`'s. A selector
that matches nothing is refused, as are a `procedures` that selects nothing without being `[]` and a gateway
with no route.

Any output of a `beadc.yaml` may hold a `wiring`, and each of that output's transports then states its `kind`
(`WIRING_KIND_MISSING`). A server has at most one transport of kind `websocket` and one of `http`
(`WIRING_KIND_TWICE`, spec 15.14). Several `mqtt` keys, or several `amqp` keys, are several names on one
broker transport. `init` refuses a `beadc.yaml` that holds several wirings.

### Files `generate` no longer writes

`clean: true` lets `generate` remove, from each output's folder, a file of a kind it writes that this run
does not write. It tells such a file by its header: beadc's, or the header of protoc-gen-es, protoc or Buffa
where the output generates messages. It prints each file it removes. Files you wrote stay, whatever their
names. Messages that another run of the same generator wrote there carry the same header and are removed
too, so give each output a folder of its own. `init` sets `clean`.

Without `clean`, `generate` removes nothing. It names each leftover file that carries beadc's header, and
`generate --check` fails on it. It names no leftover message file, whose header is the message generator's
and which may be yours. A selection that narrows can leave one that imports a type the files beside it no
longer declare. A TypeScript build that takes it in fails, and so does a C# one where a message uses that
type. Where only an rpc of its `.proto` does, the C# build passes and the file's descriptor throws when it
is read. Take the file out, or set `clean`.

### Where beadc works

Each run works in a folder of its own, `beadc/run-<id>` under the system's temporary folder, and removes it
when it ends, on an interrupt too. If a run is killed, a later run removes its folder. `beadc clean` does so
at once and prints what it freed. A folder without a readable marker is removed after a day, or after a
minute with `clean --all`. No run touches the folder of a process still running.

## A service

`beadc init <name> --language typescript|csharp|rust` writes one service at the root of the current folder
([decision 0058](../docs/decisions/0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)).
Its choices are flags, since the wrappers run without a terminal:

| Flag                                   | What it chooses                                                                                                                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--server <kinds>`, `--client <kinds>` | The transports of each side, separated by commas: `websocket`, `http`, `mqtt`, `amqp`. At least one side is required                                                                              |
| `--gateway`                            | An HTTP gateway beside the server, which it requires                                                                                                                                              |
| `--layout file\|procedure`             | The resolvers in one file, the default, or one file a procedure                                                                                                                                   |
| `--contract <folder>`                  | A contract in a folder under this one, whose `beadc.yaml` states `contract.version`. Without it, the service takes the folder's own contract, which `init` writes under `proto/` if there is none |
| `--procedure Service/procedure`        | A procedure the service holds, or `Service/*`. The flag repeats. Without it, the service holds every procedure                                                                                    |

A name is in lower snake case, 57 characters at most. Rust refuses `amqp`, which the
[support matrix](../docs/support.md) lists as ahead.

The service is written for you to edit, but for the generated code, in `generated/`, or `src/generated/` in
Rust. Read `BEADC-TODO.md` first, which git ignores. It says where Bead's libraries come from and how to
check them, which variables the service reads with their defaults, how to add a procedure, what to commit,
and which commands build and run it.

A TypeScript project takes Bead by its release's address, so `npm install` is enough. Its `.npmrc` holds
`allow-remote=root`, which npm 12 asks for. A C# project's restore downloads Bead's packages by the
release's address into `bead-release/`, which git ignores. Commit `packages.lock.json` to record the
package hashes. A Rust project takes the crates by their git tag. Init includes the packages a
message needs.

The service runs before you write anything:

- What your resolvers need, a database or another client, goes in one type of its own file:
  `src/dependencies.ts`, `Dependencies.cs` or `src/dependencies.rs`. `main` makes it. Every resolver gets it,
  with what the service sends.
- A resolver not written yet fails its call, and the caller receives `PROCEDURE_FAILED`. The `echo` of the
  contract `init` writes is complete, and answers the text it receives.
- An admission hook not written yet refuses every call.
- The client calls each procedure once with its request's default, and prints the answers and then the
  notifications. A service with both sides calls its own server. A service with a client alone exits after
  its calls.

`main` reads each setting from the environment. A transport's variables start with its key in upper snake
case: `BEAD_WEB_SOCKET_LISTEN_HOST` and `BEAD_WEB_SOCKET_LISTEN_PORT` are where a server's `webSocket`
listens, `BEAD_WEB_SOCKET_HOST` and `BEAD_WEB_SOCKET_PORT` the server its client calls. The gateway's are
`BEAD_GATEWAY_LISTEN_HOST` and `BEAD_GATEWAY_LISTEN_PORT`. The name a broker's transport serves or calls is
`BEAD_<KEY>_NAME`. Each kind of broker, `MQTT` or `AMQP`, has `BEAD_<KIND>_BROKER`,
`BEAD_<KIND>_SERVER_USER`, `BEAD_<KIND>_CLIENT_USER` and a password for each user. Every address defaults to
`127.0.0.1`. A password has no default, and `main` refuses to start without it.

`main` gives the wiring one `report`, which prints each report of each part on stderr, a line each.

A service with `mqtt` or `amqp` also gets `compose.yaml`, which runs one broker a kind on the loopback, its
configuration under `broker/`, and `.env`, which git ignores, with passwords drawn at random. Start the
brokers with `docker compose up -d --wait`. After an edit of `.env`, add `--force-recreate`.

Run `init` again to add a side, a transport, a gateway or a procedure. It adds only the new files, and
`BEADC-TODO.md` gives the lines to add to the files you own and those they replace, as a diff. The same
choices again write nothing. A contrary name, language, layout or contract is refused, with each difference
named. Every line of the service's `beadc.yaml` stays. Where `init` cannot add a choice to it as it is
written, over an alias say, it refuses, and says how to write that output.

`--procedure` adds to a side whose `procedures` is one `include` list. Over any other selection, one with an
`exclude` say, `init` refuses a procedure that selection leaves out, and you select it there yourself. A side
added beside such a selection takes the same one, but beside `[]`, where it takes every procedure.

`init` plans every file before it writes any. It refuses to run if one of them is there already and is not
beadc's own, and puts back what it replaced if a write fails.

### The wiring

An output with `wiring: {}` gets one more file: `bead_wiring.ts` with `createWiring`, `BeadWiring.cs` with
`BeadWiring<TData>`, or `bead_wiring.rs` with `Wiring`. It makes the transports `beadc.yaml` names, the
server, the gateway and the clients, and registers your resolvers. `start` starts each part and gives the
addresses. `stop` stops every part, whatever an earlier one did, then gives the first error.

You give each service as one function, `server`. The wiring calls it once the server is made, with that
server. It returns the options of the service's server class, and a function that makes its resolvers from
what the service sends. `main` makes the dependencies inside it, and reads the server's `sessions` there if
a resolver needs them.

The wiring decides no host, port, TLS setting, credential, name or limit. Each is an option you give, so
`main` stops compiling when `beadc.yaml` gains a transport, until you give its options.

The server's limits bound the router alone, and each transport has its own beside them. Over HTTP, the
router carries a request or an answer only up to its chunk, 1 MiB by default. To carry more over HTTP,
raise the chunk to the envelope's bound and the window to twice the chunk, and set every client of the
other transports alike (spec 12.2).

Give the wiring a `report`, and it hears each report of each part once: the server's, the gateway's, each
client's and each broker's client participant's. `line` is ready for a console; `part`, `error`,
`connectionHandle` and `refusal` are what a structured log takes apart. It is called and never waited for, so
an async one catches its own errors. Without it, the wiring prints nothing.

## The image and its wrappers

At each release, [`image.yml`](../.github/workflows/image.yml) publishes
`ghcr.io/francisdesjardins/beadc:<version>` for linux/amd64 and linux/arm64, attested and signed
([decision 0055](../docs/decisions/0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md)).
The image has all beadc runs: Node, buf, protoc-gen-es, protoc, protoc-gen-buffa, the options and the spec's
schemas. It has no shell, no package manager and no SDK, its user is not root, and the licences of what it
adds to its base are under `/opt/bead/licenses/`.

A project runs it through `beadc.sh`, for bash 3.2 or later, or `beadc.ps1`, for PowerShell 7.6 or later.
Each names the image by beadc's version. The first run gets a wrapper out of the image, and the project
commits both:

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

### Verifying the image

This block checks where the image comes from, with GitHub's CLI, and its signature, with cosign 3. cosign 2
does not find that signature. The checks pass only for an image this repository's `image.yml` built, on
GitHub's runners, from the version's tag, at a commit on `main`. If all of them pass, the block sets
`BEADC_IMAGE` to the image's digest. Pin that digest in your CI and your shells. The release runs this same
block, in both shells, on the image it has just signed.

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

0.16.0's image alone names another identity: `develop`, at its commit
`576bf11182b4a0f65b26680ef394cc7e0ea6801c`. Its block gives `refs/heads/develop` and that commit in
`--source-ref`, `--source-digest`, `--certificate-identity` and `--certificate-github-workflow-sha`, and
holds the index's `org.opencontainers.image.revision` annotation to the tag's commit instead.

### What a wrapper does

A wrapper mounts the nearest folder upward that holds `beadc.yaml`, or else the current one, at `/work`. A
path you give beadc is the container's: relative, with `/`. The container has no network, a read-only file
system but for `/work` and `/tmp`, and no capability. The files it writes are yours. No variable of yours
reaches it.

| Variable       | What it sets                                                                  |
| -------------- | ----------------------------------------------------------------------------- |
| `BEADC_IMAGE`  | The image to run, by a tag or a digest, in place of the one the wrapper names |
| `BEADC_ENGINE` | The engine, `docker` by default, or Podman, which CI does not run             |

`--against-ref <ref>` is the wrappers' own flag for `breaking`. The wrapper runs `git archive` for the
project's folder at that ref and pipes it to beadc as `--against -`. It needs git on the host, and the
flag is refused beside `--against`. Write it with a space or an `=`. On Node, beadc refuses it and names the
pipe to write instead.

A wrapper exits with beadc's own code, 0, 1 or 2. It gives 2 itself when it refuses its own arguments, such
as an `--against-ref` outside a git work tree, a ref that names no commit or does not hold the project, or
`--against -` with nothing piped in. It adds these codes:

| Exit     | Meaning                                                                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3        | The environment: no engine, an engine that does not answer or runs Windows containers, an image it cannot pull, a shell the wrapper is not written for, or no git for `--against-ref` |
| 130, 143 | An interrupt, or a termination                                                                                                                                                        |

`sh beadc.sh`, Windows PowerShell and PowerShell 7.4 or 7.5 are shells it is not written for. If an
execution policy stops `beadc.ps1` before it starts, run
`pwsh -ExecutionPolicy Bypass -File ./beadc.ps1 generate`. The
[support matrix](../docs/support.md#beadcs-wrappers) lists where the two shells differ: a bare `--`, a
piped archive, redirections.

On Windows, `bash` run from PowerShell is WSL's, where `beadc.sh` acts as on Linux. Git Bash runs it as
Windows.

## The options

[`proto/bead/options.proto`](proto/bead/options.proto) defines Bead's options: one extension on each of
`FileOptions`, `ServiceOptions`, `MethodOptions` and `EnumValueOptions`, at number 58500. That number is in
the range `descriptor.proto` leaves for use inside one organization. A number of protobuf's global registry
is ahead ([decision 0008](../docs/decisions/0008-three-version-axes-and-names-qualified-by-their-owner.md)).

| Option                                                    | What it means                                                                                                                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `(bead.file).admission`                                   | What the file's services admit when they say nothing                                                                                                                                        |
| `(bead.file).reserved_services`, `reserved_service_names` | The service ids and names the file's package retired, which none of its services takes                                                                                                      |
| `(bead.service).id`, `revision`                           | The service's id on the wire, 1 to 65,535 (spec 16.2), and its revision, 1 to 2,147,483,647, the releases of its contract (16.9)                                                            |
| `(bead.service).admission`                                | What its procedures admit when they say nothing; overrides the file's                                                                                                                       |
| `(bead.service).failures`                                 | The enum that numbers its procedures' failures (spec 9.5), by its name; its 0 value is never one                                                                                            |
| `(bead.service).deprecation_message`                      | What to use instead, beside `option deprecated = true`; a deprecated service deprecates each of its procedures                                                                              |
| `(bead.service).reserved_ids`, `reserved_names`           | The procedure ids and names none of its rpcs takes again; the enum's own `reserved` ranges retire failure codes                                                                             |
| `(bead.procedure).id`                                     | The procedure's id, 1 to 65,535, its declaration's for life (16.8)                                                                                                                          |
| `(bead.procedure).notifies`, `command`                    | Its kind, one of a `oneof`: a request that may open a subscription to notifications of `message`, or a command the client offers; neither, a plain request                                  |
| `(bead.procedure).admission`                              | Who may call it: `none`, every call; `session`, a call with a session; `hook`, a named admission the answering side is given; `all_of`, several of the last two, asked in the order written |
| `(bead.procedure).maximum_payload_bytes`                  | The bytes a payload of it holds at most, up to 2,147,483,647; 0, the router's alone                                                                                                         |
| `(bead.procedure).deprecation_message`                    | What to use instead, beside `option deprecated = true`                                                                                                                                      |
| `(bead.procedure).failures`                               | The values of its service's failures enum it may answer, each by its name as the enum writes it                                                                                             |
| `(bead.failure).http_status`                              | The HTTP status a gateway answers this failure with, on a value of the failures enum; none, 400                                                                                             |
| `bead.Raw`, `bead.Text`, `bead.Json`                      | The payload types whose bytes are the payload itself: `raw`, `text` and `json` (spec 17); any other message is `proto`                                                                      |

`(bead.failure).http_status` goes on a value of the enum a service's `failures` names:

```proto
enum ShelfFailure {
  SHELF_FAILURE_UNSPECIFIED = 0;
  UNKNOWN_BOOK = 1 [(bead.failure).http_status = 404];
  ALREADY_LENT = 2 [(bead.failure).http_status = 409];
}
```

It takes 400, 403, 404, 409, 410, 422, 429, 500, 502, 503 or 504, and every route of the service answers the
failure with it (transcoding 7.8). Bead's own answer does not move: the failure keeps its code and its name
over a WebSocket, in the problem's body and in the generated clients. Three things decide which status fits:

- 403, 404, 429 and 503 are for a failure whose call did nothing. Where a proxy replaces the problem's body,
  a client reads these four as a call never tried, and may make it again.
- An HTTP client that retries may send a request again on 429 and on 500 and above. Some clients do on 409
  too. A call that must not run twice takes another status, 400 or 422 say.
- A circuit breaker may count 429, and 500 and above, against the server, and then hold back the calls of
  every procedure for a while. A failure your application meets often takes a status below 500 other than 429.

A project writes `import "bead/options.proto";` and `import "buf/validate/validate.proto";`, and keeps no
copy of either file. beadc brings both to buf itself.

## From a `.proto` to a blueprint

- A procedure's name is its rpc's with the first letter lowered (spec 16.4): `EndSessionsOf` gives
  `endSessionsOf`.
- A service's name is its `.proto` name without a trailing `Service`.
- A failure's name is its enum value's without the enum's prefix, which buf's `ENUM_VALUE_PREFIX` asks for:
  `INTEROP_FAILURE_ON_PURPOSE` gives `ON_PURPOSE`.
- An admission is the procedure's own, or else its service's, or else its file's. The nearest replaces the
  others whole ([several rules](#several-rules)).
- A binding is a message's encoding. A `proto` binding also carries the message's full name, which
  `proto.messages` lists with its file.
- A deprecation is protobuf's `option deprecated = true`, with `deprecation_message` as its text. A
  service's deprecates each of its procedures. A failure is deprecated by its enum value's
  `[deprecated = true]`, which carries no text.
- A description is the comment right above a service, an rpc or a failure's value. Its lines are joined by a
  space, and a blank line parts two paragraphs. A trailing comment is not one. To keep a comment out, leave a
  blank line between it and the declaration.
- A request's protovalidate rules go into `proto.messages`, and the blueprint then requires the feature
  `validate` ([payload rules](#payload-rules)).
- A field protobuf requires, proto2's `required` or an edition's `LEGACY_REQUIRED`, makes the blueprint
  require the feature `legacy-required`. A message that leaves one unset neither reads nor writes, on any
  side (spec 17.9.7,
  [decision 0042](../docs/decisions/0042-a-proto-message-that-leaves-a-required-field-unset-neither-reads-nor-writes-and-a-gateway-refuses-it-where-its-server-would.md)).
- An admission of several rules makes the blueprint require the feature `admission-all-of`.

A reader that does not know a feature the blueprint requires refuses the blueprint.

### Several rules

An `all_of` asks its rules in the order written, and each must admit the call. The first that refuses
answers, with its own code and detail:

```proto
service OfficeService {
  option (bead.service) = {
    id: 1
    revision: 1
    admission: {
      all_of: {
        rules: [
          {session: {}},
          {hook: "staff"}
        ]
      }
    }
  };

  rpc Refund(RefundRequest) returns (RefundResponse) {
    option (bead.procedure) = {
      id: 1
      admission: {
        all_of: {
          rules: [
            {session: {}},
            {hook: "staff"},
            {hook: "canRefund"}
          ]
        }
      }
    };
  }
}
```

A call in no session is answered `SESSION_REQUIRED`, so its caller knows to sign in. One that `staff` or
`canRefund` refuses gets `ACCESS_DENIED` with that hook's detail. `refund` writes its service's two rules
again, since its admission replaces the service's.

- Write `session` first. A hook before it answers a call in no session `ACCESS_DENIED`, and its caller is
  never told to sign in.
- A hook's `session` may still be absent in its type after a `session` rule, since the same hook may stand
  elsewhere without one.
- A client answers a command, and is given no hook. In a service admitted by a hook, each command states
  `{session: {}}` or `{none: {}}`.
- `beadc check` says nothing of a procedure that keeps some of its service's rules and adds none. In the
  service above, `{hook: "staff"}` alone lets calls in no session reach the hook.

### The form

A blueprint has one written form, so that two equal blueprints are equal files. Members are in RFC 8785's
order and strings are escaped as RFC 8785 escapes them. Numbers are integers, the indentation is two
spaces, and the file is UTF-8 with a final line feed and no byte order mark.

Arrays are sorted by identity: files by path, messages and enums by full name, fields by number, oneofs by
index, services and procedures by id, failures by code, reserved ranges ascending, names by code point. A
rule's own lists, an enum's values and a procedure's HTTP rules keep the order of the `.proto`.

`beadc blueprint` writes this form, and `beadc blueprint --check` holds a file to it. The format's schema
is [`bead-blueprint.schema.json`](../spec/schemas/bead-blueprint.schema.json). `check` reads a blueprint in
any layout.

## The names

Section 16 of the spec sets the form of a procedure's name and the ids each side declares. beadc adds:

- A service's name is an upper-case ASCII letter, then at most 62 ASCII letters or digits.
- A failure's name is in upper-case ASCII letters and digits, in words separated by one underscore.
- A hook's name has a procedure's form (spec 16.4).
- A name is unique in its scope, with ASCII case ignored (spec 16.6): the services of a blueprint, the
  procedures, the hooks and the failures of a service. Two failures also differ without their underscores.
- A reserved name is never taken again, compared the same way.

Each target also reserves the names its generated code needs. `NAME_TARGET` refuses them on every
blueprint, whichever targets the project uses. beadc never renames a procedure to make it fit, so its name
stays the one metrics and filters read.

| Target     | Refuses                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every one  | A service one of whose types, `<Name>Procedures`, `<Name>Failures`, `<Name>Server`, `<Name>ServerOptions`, `<Name>Admissions`, `<Name>Client`, `<Name>ClientOptions`, `<Name>Windows`, `<Name>Resolvers`, `<Name>CommandResolvers`, `<Name>Commands`, `<Name>Notifiers`, `<Name>Outbound`, `<Name>Notifications` or `<Name>HttpClient`, is also a message, a public type of the runtime, or a type of its C# namespace |
| TypeScript | A procedure named `on`, `notifications`, `then`, `constructor`, `hasOwnProperty`, `isPrototypeOf`, `propertyIsEnumerable`, `toLocaleString`, `toString`, `valueOf` or a notifying procedure's `subscribe<Procedure>`                                                                                                                                                                                                   |
| C#         | A procedure whose rpc name is `All`, `On`, `Notifications`, `Is`, `Code`, a notifying procedure's `Subscribe<Procedure>`, a member of `object` (`Equals`, `GetHashCode`, `GetType`, `ToString`, `MemberwiseClone`, `ReferenceEquals`, `Finalize`) or one of its service's classes                                                                                                                                      |
| C#         | A hook whose C# name is a member of `object` or one of its service's classes                                                                                                                                                                                                                                                                                                                                           |
| C#         | A failure whose C# name is `Code`, a member of `object`, or the rpc name of a procedure that lists it                                                                                                                                                                                                                                                                                                                  |
| C#         | A service whose name starts with `BeadWiring`, or a message or an enum of a service's C# namespace that does                                                                                                                                                                                                                                                                                                           |

Two more depend on what a C# output declares in the namespace of its own files. A gateway's routes are the class
`HttpRoutes`, and the procedures of a server that names its transports are `ServedProcedures`. `generate`
refuses a message or an enum of that name in an output that holds both, and beadc refuses the server transport
key `servedProcedures`, since a C# class has no member of its own name.

The runtime's public types are listed in [`src/targets/names.ts`](src/targets/names.ts).
The Rust target adds refusals of its own ([Rust](#rust)).

A description may hold no character XML 1.0 forbids, since C# writes it in an XML comment
(`DESCRIPTION_TARGET`).

## The generated code

Generated code holds the types of your contract, over the service layer of each side's library
([decision 0018](../docs/decisions/0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)).
[`examples/hello`](../examples/hello/README.md) uses it in the three languages. For a service named `Hello`,
each target writes:

| Type                                      | What it is                                                                                                                  |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `HelloProcedures`                         | A descriptor of each procedure: its ids, codecs, admission, failures, payload limit and rules                               |
| `HelloFailures`                           | The failures a resolver answers and a caller compares                                                                       |
| `HelloServer`                             | The server class, which takes your resolvers and sends what `HelloOutbound` holds                                           |
| `HelloOutbound`                           | What the server sends: its notifications to every subscriber, or its commands and notifications to the connections you name |
| `HelloClient`                             | The client class, which has a requester a procedure and the notifications                                                   |
| `HelloResolvers`, `HelloCommandResolvers` | The resolvers of the server, and those of the commands a client answers                                                     |
| `helloDefiners`, in TypeScript alone      | A definer a procedure, a function that types the resolver you give it                                                       |
| `HelloAdmissions`, `HelloWindows`         | The admission hooks, all required, and the window of each subscription                                                      |

Descriptions become doc comments, followed by what the procedure admits. A deprecated declaration is marked
the way its language marks one, with the blueprint's message or `No replacement is named.`

Beside the services, an output may hold up to three files more:

| `beadc.yaml`        | TypeScript       | C#              | Rust             | What it holds                                                                           |
| ------------------- | ---------------- | --------------- | ---------------- | --------------------------------------------------------------------------------------- |
| `server.transports` | `bead_served.ts` | `BeadServed.cs` | `bead_served.rs` | The procedures each transport takes, for its option `procedures`                        |
| `gateway`           | `bead_http.ts`   | `BeadHttp.cs`   | `bead_http.rs`   | [The routes, the OpenAPI document and the HTTP clients](#http-and-the-openapi-document) |
| `wiring`            | `bead_wiring.ts` | `BeadWiring.cs` | `bead_wiring.rs` | [The wiring](#the-wiring)                                                               |

Each file opens with beadc's version, the source and a line that says not to edit it. It also names the
version of the runtime's contract it needs, such as `GENERATED_CODE_SUPPORTS_VERSION_11`, 13 in a file
with an admission of several rules, or 15 in a route table that gives a failure an HTTP status. A library
that lacks that version fails the build.

With `messages: generate`, beadc writes the protobuf messages with each language's generator. An
output's messages follow the procedures it names. When each side it writes, `server`, `client` or
`gateway`, names its `procedures`, the output gets the types of their requests, responses,
notifications and commands, and the messages and enums those types refer to, across files. It also
gets each message that encloses one of them, with its fields, and the extensions the contract
declares of them, even in a file nothing imports. An output whose sides all name `[]` gets no message. A
transport's selection limits what it serves. The server gets the messages of every procedure it
serves.

An output gets the contract's whole message files, and the files they import, in the two cases below.

- One of its sides names no `procedures`, as `client: {}` or `gateway: {}`, or it names neither
  `server` nor `client`. It also gets files that extend those messages, even if nothing imports them.
- Its procedures reach a protobuf `Any`. The payload gives its `@type` at run time and can name
  any message of the contract. The output keeps the extensions of the messages its procedures reach,
  as a narrowed one does. An `Any` in the message of a custom option set on what they reach
  counts too, since Buf keeps that message.

A service or a procedure added to the contract therefore takes no message out of an output. If your
code uses a message that none of an output's procedures reach, leave `procedures` out of one of its
sides, or write the messages yourself with `messages: external`.

Each output has its own descriptors. If an application needs one registry shared by several
outputs, it can supply one set of message definitions through `messages: external`.

With `messages: external`, your own build chooses and writes the messages, and the generated code
imports them. The messages beadc writes carry neither protovalidate's options nor
`google.api.http`, unless the output sets `keepValidateOptions` or `keepHttpOptions`.
[Messages your own build writes](#messages-your-own-build-writes) gives each language's setup.

Writing the C# messages needs protoc, and writing the Rust ones protoc-gen-buffa, at the versions
[`protoc.json`](protoc.json) and [`protoc-gen-buffa.json`](protoc-gen-buffa.json) pin. Those files also name
the Google.Protobuf and the Buffa the code runs on. The image has both programs. On Node, beadc takes them
from `BEADC_PROTOC` and `BEADC_PROTOC_GEN_BUFFA`, or from the path, and refuses another version, which would
write other code. [`tools/fetch-protoc.mjs`](tools/fetch-protoc.mjs) and
[`tools/fetch-protoc-gen-buffa.mjs`](tools/fetch-protoc-gen-buffa.mjs) download each at its pin, check its
sha256 and print its path.

### TypeScript

A service's code is `<file>_bead.ts`, at its `.proto`'s path under the output's folder. A service with no
`.proto` gets `<name>_bead.ts` at the folder's root. protoc-gen-es writes the messages beside it, in
`<file>_pb.ts`.

```ts
// @generated by beadc <version> from spec/interop-blueprint.json: bead-blueprint/1, spec <specVersion>.
// Do not edit: regenerate with beadc.
```

Where the output generates messages, a third line names protoc-gen-es's version and the oldest
`@bufbuild/protobuf` its code runs on.

`runtime` and `protoRuntime` name the modules the code imports: a package, or a path relative to `out`
without its extension. `importExtension` is what each relative import ends with. With a `wiring`, `runtime` is
a package's path that ends in `/service`, as the default does.

A deprecation is a `@deprecated` tag. The compiler says nothing of it: typescript-eslint's and oxlint's
`no-deprecated` report each use. A file that marks something closes its header with
`/* eslint-disable */`, so your linter reports your uses and none of the file's own.

### C#

A `.proto` file's services are in `<File>Bead.cs`, in the folder of its C# namespace, beside the `<File>.cs`
protoc writes. The namespace is the file's `csharp_namespace`, or its package in Pascal case. A service with
no `.proto` gets `<Name>Bead.cs` at the folder's root, in the output's `namespace`.

```csharp
// @generated by beadc <version> from spec/interop-blueprint.json: bead-blueprint/1, spec <specVersion>.
// Do not edit: regenerate with beadc.
// <auto-generated/>

#nullable enable
#pragma warning disable CS0612, CS0618, BEAD0001 // a deprecated member, protobuf's or Bead's, is named by its own file

namespace Bead.Interop;
```

`// <auto-generated/>` keeps your analyzers and `dotnet format` off the file. To have them judge it anyway,
set `generated_code = false` under `[*Bead.cs]` in an `.editorconfig`. The `#pragma` keeps the file's own
uses of a deprecated member out of your build's warnings.

A deprecation is `[Obsolete]` with the id `BEAD0001`. Under `TreatWarningsAsErrors`,
`<WarningsNotAsErrors>BEAD0001</WarningsNotAsErrors>` keeps Bead's deprecations as warnings, while every
other library's `CS0618` still fails the build.

A project whose code binds `proto` messages references `Bead.Protobuf`.

### Rust

A Rust output is one module tree, which the application mounts with `mod generated;`
([decision 0051](../docs/decisions/0051-beadc-writes-rust-each-packages-typed-shells-beside-the-messages-buffa-writes.md)).
Each package is a module under `services`, such as `services::hello::v1`, and Buffa's messages are under
`messages`. With `messages: external`, the application's build script writes them, by
`bead_protobuf_build::config_of` ([how](#messages-your-own-build-writes)).

An output with a `gateway` needs the feature `gateway` of the `bead` crate and `transcoding` of
`bead-protobuf`. A `wiring` needs the feature of each kind it names: `websocket`, `http` or `mqtt`.

Names are in snake case, an acronym as one word: `getHTTPStatus2` gives `on_get_http_status2`. A keyword
becomes a raw identifier, `r#type`, or takes an underscore where Rust has no raw one, `self_`. The target
refuses two transports whose keys give one field (`getHTTP`, `getHttp`), a package whose module has the name
of a type its parent package's service gives, and, under a `gateway`, a procedure whose method would be
`new`, `clone` or `fmt`.

A deprecation is `#[deprecated]` on beadc's items. Buffa marks nothing protobuf deprecates. `cargo fmt`
leaves the generated files as they are.

### Messages your own build writes

With `messages: external`, beadc writes the service code alone. `beadc generate` also copies the options your
`.proto` imports into `.beadc/include/`, which git ignores, so run it once in a fresh clone before you build.
[`tools/hello-external.mjs`](../tools/hello-external.mjs) builds one project a language this way in CI.

- TypeScript: `messagesOut` names the folder protoc-gen-es writes to. `buf generate` runs it with `target=ts`
  and the `import_extension` your output has, over a `buf.yaml` whose modules are your `.proto` folder and
  `.beadc/include` ([its files](../implementations/typescript/tools/hello-external)).
- C#: reference `Grpc.Tools` with `PrivateAssets="all"`. One `<Protobuf>` item names your `.proto`, with
  `AdditionalImportDirs` at `.beadc/include`. Two more name `bead/options.proto` and
  `buf/validate/validate.proto`, with `Access="Internal"`. Each has `GrpcServices="None"`
  ([its project](../implementations/dotnet/tools/Hello.External/Hello.External.csproj)).
- Rust: your build script writes a descriptor set, by `buf build --as-file-descriptor-set` say, and gives it to
  `bead_protobuf_build::config_of(&set, &files)?.include_file("_include.rs").compile()`. The output's
  `messages` module includes the file this writes. `bead-protobuf-build` is a build dependency, taken by the
  release's tag as the other crates are
  ([its build script](../implementations/rust/tools/hello-external/build.rs)).

## The rules

`check` runs every rule below but those of [Breaking](#breaking) and those `generate` finds. A rule is an
error unless its row says warning. Reading a blueprint, beadc stops at the first stage that finds an error:
the JSON, the format, the features, the schema, then the rules that compare entries.

### On a `.proto`

| Rule                            | Refuses                                                                                                                                                                                    | Because                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `PROCEDURE_OPTIONS`             | an rpc of a Bead service without `(bead.procedure)`                                                                                                                                        | its id cannot be guessed                                                                             |
| `SERVICE_SKIPPED`               | warning: a service without `(bead.service)`                                                                                                                                                | a forgotten option would drop a service in silence                                                   |
| `STREAM_RESERVED`               | `stream` on either side                                                                                                                                                                    | it is kept for Bead's streams; a subscription is no stream                                           |
| `ADMISSION_DEFAULT`             | a Bead service whose file and service state no admission                                                                                                                                   | the runtime's default admits every call                                                              |
| `ADMISSION_RULE_LEFT_OUT`       | warning: an admission that states a rule the one it replaces lacks and leaves out one of its rules; for commands, a hook left out does not count                                           | the nearest admission replaces the others whole, and adds to none                                    |
| `DEPRECATION_MESSAGE`           | a `deprecation_message` without `option deprecated = true`                                                                                                                                 | one place says it                                                                                    |
| `FAILURES_ENUM`                 | a `failures` that names no enum, an enum with `allow_alias`, or a failure that is no value of it                                                                                           | the catalogue must exist, with one name a code                                                       |
| `PAYLOAD_TYPE_FIELD`            | a field, an extension or a map's value of type `bead.Raw`, `bead.Text` or `bead.Json`                                                                                                      | their protobuf form is never written                                                                 |
| `OPTIONS_COPY`, `VALIDATE_COPY` | a `bead/options.proto` or a `buf/validate/validate.proto` among the project's roots                                                                                                        | beadc compiles its own                                                                               |
| `HTTP_COPY`                     | a `google/api/http.proto` or `annotations.proto` that is not the one beadc pins in [`proto/pins.json`](proto/pins.json), or one without the other                                          | beadc compiles its own pair; an identical pair is accepted                                           |
| `CSHARP_NAMESPACE`              | a `csharp_namespace` that is no C# namespace in ASCII                                                                                                                                      | the C# target writes it as it is, so anything else would be code in every consumer's build           |
| `buf:PROTOVALIDATE`             | what buf's lint rule of that name refuses: a minimum above its maximum, a pattern that does not compile, a type's rules on another type                                                    | it is the standard's own check of coherent rules                                                     |
| `VALIDATE_RULE_UNSUPPORTED`     | a protovalidate rule beadc does not compile ([payload rules](#payload-rules))                                                                                                              | a rule written and not judged would let through what protovalidate refuses                           |
| `VALIDATE_PATTERN_LARGE`        | a `pattern` whose table passes 16,384 cells, or whose automaton passes 16 times as many while it is built                                                                                  | each runtime keeps the table in memory                                                               |
| `VALIDATE_RULES_UNPLAYED`       | warning: a message with rules that no request reaches                                                                                                                                      | Bead judges requests alone                                                                           |
| `HTTP_RULE_FIELD`               | a variable that names no field, passes through a repeated, a map or a well-known field, or ends at a repeated, a map or a message field                                                    | `http.proto` binds a variable to a single scalar field                                               |
| `HTTP_RULE_BODY`                | a `body` that names no top-level field of the request, or one a variable binds; a `body` on a `get` or a `delete`                                                                          | one field has one value (AIP-127), and a `GET` or a `DELETE` carries no body                         |
| `HTTP_RULE_RESPONSE_BODY`       | a `response_body` that names no top-level field of the result                                                                                                                              | the response is that field's JSON                                                                    |
| `HTTP_RULE_CUSTOM`              | a `custom` pattern                                                                                                                                                                         | beadc cannot judge its method, and AIP-127 says not to use it                                        |
| `HTTP_RULE_NESTED`              | an `additional_bindings` inside another                                                                                                                                                    | `http.proto` forbids it                                                                              |
| `HTTP_RULE_BODY_DIFFERS`        | warning: a binding whose `body` is not its rule's                                                                                                                                          | AIP-127 gives every binding of a rule one body                                                       |
| `HTTP_QUERY_UNBINDABLE`         | warning: a `get` or a `delete` that leaves the query a field it cannot carry: a map, a repeated message, or a well-known type but a `Timestamp`, a `Duration`, a `FieldMask` and a wrapper | no caller of that route can set the field                                                            |
| `HTTP_UPDATE_MASK`              | warning: a `patch` whose `update_mask` is no `google.protobuf.FieldMask`                                                                                                                   | a gateway fills only a `FieldMask` from the body (AIP-134)                                           |
| `HTTP_REQUIRED_UNBOUND`         | a rule that leaves unset, whatever its caller sends, a field protobuf requires                                                                                                             | a gateway would refuse every call to it (transcoding 5.2)                                            |
| `HTTP_PATCH_REQUIRED`           | warning: a `patch` with an `update_mask` of type `FieldMask`, whose `body` names a message field, when that message holds a field protobuf requires that no variable binds                 | the derived mask names that field on every call, unless the caller sends its own (transcoding 4.5)   |
| `HTTP_ANY`                      | warning: a `google.protobuf.Any` a binding reaches                                                                                                                                         | a gateway writes one only where its definitions hold the message it names, and otherwise answers 500 |
| `HTTP_FAILURE_STATUS_UNUSED`    | warning: a value given an `http_status` in an enum no service of the input names in its `failures`                                                                                         | no route answers that failure                                                                        |

### On a `.proto` and on a blueprint

| Rule                   | Refuses                                                                                                                             | Because                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `ADMISSION_EMPTY`      | an admission that states no rule, an `all_of` of none, or a rule of it that states nothing                                          | an admission says who may call                                |
| `ADMISSION_UNIQUE`     | a rule that stands twice in an `all_of`                                                                                             | the second changes nothing                                    |
| `NOTIFICATION_MESSAGE` | a procedure that notifies without a message, or a message on one that does not notify                                               | it is the notifications' type                                 |
| `NAME_TARGET`          | a name a target reserves ([the names](#the-names))                                                                                  | the name in the code must be the contract's                   |
| `HTTP_RULE_TEMPLATE`   | a template off `http.proto`'s grammar, such as no leading `/`, a `**` before the last segment, a variable inside a variable         | transcoding 3.9                                               |
| `HTTP_RULE_COMMAND`    | a rule on a command                                                                                                                 | a server sends commands; no HTTP client calls one             |
| `HTTP_BINDING_NATIVE`  | a variable, a `body` other than `*`, a `get` or a `delete` on a `raw`, `text` or `json` request; a `response_body` on such a result | such a payload has no field                                   |
| `HTTP_GET_UNMARKED`    | warning: a `get` rule on a method without `option idempotency_level = NO_SIDE_EFFECTS`                                              | the gateway serves it on its author's word that it only reads |
| `HTTP_GET_UNBINDABLE`  | warning: a procedure marked `NO_SIDE_EFFECTS` whose request the query cannot carry whole                                            | it gets no default `GET` (transcoding 3.2)                    |
| `HTTP_FAILURE_STATUS`  | an `http_status` out of 400, 403, 404, 409, 410, 422, 429, 500, 502, 503 and 504, or one on the enum's 0 value                      | no failure of a call can mean the others (transcoding 7.8)    |

### On a blueprint

They also run on the blueprint a `.proto` gives.

| Rule                                       | Refuses                                                                                                              | Because                                                     |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `BLUEPRINT_JSON`                           | a text that is not UTF-8, a member written twice, a lone surrogate, a number with a fraction or an exponent          | I-JSON (RFC 7493): two readers could read two values        |
| `FORMAT_UNKNOWN`                           | a `format` other than `bead-blueprint/1`                                                                             | a reader refuses a major version it does not know           |
| `FEATURE_UNKNOWN`                          | a feature in `requires` that beadc does not know; it knows `admission-all-of`, `legacy-required` and `validate`      | a feature is never ignored in silence                       |
| `BLUEPRINT_SCHEMA`                         | any other refusal of the format's schema                                                                             | the format is its schema                                    |
| `SERVICE_ID_RANGE`, `PROCEDURE_ID_RANGE`   | an id that is missing, 0 or past 65,535                                                                              | spec 16.2; a service's 0 is the protocol's own (16.3)       |
| `SERVICE_REVISION_RANGE`                   | a revision that is missing, 0 or past 2,147,483,647                                                                  | 0 means unknown (spec 16.9)                                 |
| `FAILURE_CODE`                             | a failure code below 1 or past 65,535, or two failures with one code                                                 | spec 9.5                                                    |
| `PROCEDURE_LIMIT_RANGE`                    | a `maximumPayloadBytes` below 1 or past 2,147,483,647                                                                | C# holds it in an `int`                                     |
| `RESERVED_RANGE`                           | a reserved range off the ids' range, or whose first is after its last                                                | it reserves real ids                                        |
| `NAME_FORM`                                | a name off its form ([the names](#the-names))                                                                        | one name in every language (spec 16.4, 16.5)                |
| `SERVICE_ID_UNIQUE`, `PROCEDURE_ID_UNIQUE` | two services with one id, or two procedures of a service                                                             | one address, one procedure                                  |
| `ID_RESERVED`                              | an id or a failure code its scope reserved                                                                           | an id is for life (spec 16.8)                               |
| `NAME_UNIQUE`                              | two names of a scope that are one with their case ignored                                                            | a filter ignores case (spec 16.6)                           |
| `ADMISSION_HOOK_COMMAND`                   | a command that asks a hook, its own or its service's: state `{session: {}}` or `{none: {}}` on it                    | a client answers it, and is given no hook                   |
| `NAME_RESERVED`                            | a name its scope reserved                                                                                            | dashboards still read a retired name                        |
| `ENCODING_FIT`                             | a `proto` binding to `bead.Raw`, `bead.Text` or `bead.Json`                                                          | those types have their own encoding                         |
| `NOTIFICATION_RESULT`                      | warning: a procedure that notifies and whose result is `raw`                                                         | a subscription's result travels in one envelope (spec 11.6) |
| `FAILURE_UNKNOWN`                          | a procedure that lists a failure its service does not have                                                           | the list narrows the catalogue                              |
| `BINDING_SOURCE`                           | a `proto` binding whose message `proto.messages` does not list                                                       | the blueprint could not be read alone                       |
| `PROTO_FILE`                               | a `proto` path that is absolute, holds `.`, `..` or a backslash, or is not in `proto.files`                          | a path names a file beadc read, and nothing else            |
| `DESCRIPTION_TARGET`                       | a description that holds a character XML 1.0 forbids                                                                 | no C# documentation comment can write it                    |
| `VALIDATE_RULE_FIT`                        | a field's rules of another type than the field's, or a oneof rule that names a field its message's rules do not list | a blueprint is read without its `.proto`                    |
| `SPEC_VERSION_NEWER`                       | warning: a `specVersion` newer than the spec beadc follows                                                           | beadc may not know its identity rules                       |

### As `generate` writes

| Rule                  | Refuses                                                                   | Because                                                               |
| --------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `FEATURE_UNGENERATED` | an output whose target does not generate a feature the blueprint requires | a rule declared is played on every side                               |
| `HTTP_UNGENERATED`    | a `gateway` in a target that writes no routes                             | beadc's three targets write them; one that joins without HTTP says so |
| `WIRING_UNGENERATED`  | a wired transport whose kind the target does not wire: Rust and `amqp`    | the [support matrix](../docs/support.md) has the row                  |
| `HTTP_ROUTE_OVERLAP`  | two rules of one method whose templates tie                               | no precedence tells them apart (transcoding 3.5)                      |
| `HTTP_ROUTE_RESERVED` | a rule at `/openapi.json`, at `/bead`, or at a default route              | the gateway keeps these paths                                         |
| `SELECTOR_UNMATCHED`  | a selector that names nothing, or something its entry cannot hold         | it would select nothing in silence                                    |
| `SELECTION_EMPTY`     | a `procedures` that selects nothing without being `[]`                    | `[]` is how an output says none                                       |
| `GATEWAY_EMPTY`       | a `gateway` that selects no route                                         | it would serve only its document                                      |

## Payload rules

A `proto` request's message may carry [protovalidate](https://github.com/bufbuild/protovalidate)'s rules,
which each server judges before its resolver runs
([spec 18](../spec/spec.md#18-payload-rules),
[decision 0035](../docs/decisions/0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md)).
beadc compiles them into each language's own code. No runtime evaluates CEL or runs its platform's regex
engine. beadc reads version 1.2.2 of `validate.proto`, and compiles these rules:

| On          | Rules                                                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Every field | `required`, `ignore`                                                                                                                                   |
| Numbers     | `const`, `lt`, `lte`, `gt`, `gte`, `in`, `not_in`, and `finite` on a `float` or a `double`                                                             |
| `bool`      | `const`                                                                                                                                                |
| `string`    | `const`, `len`, `min_len`, `max_len`, `len_bytes`, `min_bytes`, `max_bytes`, `pattern`, `prefix`, `suffix`, `contains`, `not_contains`, `in`, `not_in` |
| `bytes`     | `const`, `len`, `min_len`, `max_len`, `prefix`, `suffix`, `contains`                                                                                   |
| Enums       | `const`, `defined_only`, `in`, `not_in`                                                                                                                |
| `repeated`  | `min_items`, `max_items`, `unique`, `items`                                                                                                            |
| `map`       | `min_pairs`, `max_pairs`, `keys`, `values`                                                                                                             |
| A wrapper   | The rules of its scalar, once it is set                                                                                                                |
| A oneof     | `(buf.validate.oneof).required`, `(buf.validate.message).oneof`                                                                                        |

Any other rule is refused by name, `VALIDATE_RULE_UNSUPPORTED`, and never ignored: the well-known string
formats, `bytes.pattern`, `bytes.in`, `bytes.not_in`, the rules of `any`, `duration`, `timestamp` and
`field_mask`, predefined rules, and the rules of a repeated wrapper's items or a map's wrapper values.
`example` is kept and never judged. Rules in CEL, `cel` and `cel_expression`, are ahead.

The rules judged are those of the request's message and of every message its fields reach. Results and
notifications are never judged. The order is the spec's (18.5): fields by number, `required` first, then
the message's own rules.

A `pattern` is RE2's syntax over Unicode 17. beadc turns it into a table that each runtime walks in time
linear in the string. When a pattern is too large (`VALIDATE_PATTERN_LARGE`), anchor it, narrow its `.` or
shorten its repetition. An unanchored counted `.`, such as `a.{20}`, is the usual cause.

If your project runs protovalidate itself on the same messages, set `keepValidateOptions: true`.

## HTTP and the OpenAPI document

A gateway answers HTTP and JSON calls as one more client of a server. [`spec/transcoding.md`](../spec/transcoding.md)
says how it maps them, and beadc writes what it serves
([decision 0037](../docs/decisions/0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md)).

Each procedure a client calls has a default route, `POST /api/<Service>/<procedure>`. It also answers `GET`
there when its method states `option idempotency_level = NO_SIDE_EFFECTS` and the query can carry its
request. `http.prefix` in `beadc.yaml` changes `/api`. A command has no route.

A method's `option (google.api.http)` adds the routes it states. beadc has googleapis' two files, so
`import "google/api/annotations.proto";` resolves with no copy in the project.

`openapi.out` writes one OpenAPI 3.1.1 document of every route of the blueprint. It describes each route,
each message and enum a route reaches in the JSON form Bead writes, the payload rules, the failures as RFC
9457 problems and one security scheme. A message that only a command uses is not in it. The payload of a
`google.protobuf.Any` names its message at run time, so the document may not describe that message. Section
11 of the transcoding says what it holds.

An output with a `gateway` holds, in one file:

- The routes of the procedures it selects, for the runtime's gateway: `HTTP_ROUTES` in TypeScript,
  `HttpRoutes.All` in C# and `HttpRoutes::get()` in Rust.
- The OpenAPI document of those procedures, which the gateway serves at `/openapi.json`.
- A client of each service, `<Service>HttpClient`, which calls the gateway over `fetch`, `HttpClient` or
  hyper. It takes the gateway's URL, then its options. It has a requester a procedure, `sayHello(request)`,
  and `subscribe<Procedure>` for a procedure that notifies, a stream of the result and then the
  notifications (transcoding 12). A refusal comes back as the Bead failure it stands for.

If another tool reads `google.api.http` from the generated messages, set `keepHttpOptions: true`.

## Breaking

`beadc breaking` compares the input with an earlier release and says what would break the peers and the code
of that release (spec 16.8, 16.9). It writes nothing. It runs `check` first, and compares nothing if
`check` finds an error.

```sh
./beadc.sh breaking --against-ref v0.3.0                            # through a wrapper, at a tag
git archive --format=tar v0.3.0 | ./beadc.sh breaking --against -   # the same, piped by hand
node builder/src/cli.ts breaking --against ../bead-0.3.0            # on Node: a release's tree
node builder/src/cli.ts breaking spec/interop-blueprint.json --against earlier.json --category WIRE
```

Through a wrapper, `--against` names what the container sees: a folder under the project's, or `-`.

### The categories

- `WIRE`: a peer built from the earlier release still talks with one built from the current. `--category
  WIRE` runs this category alone.
- `API`, the default: besides, code written against the earlier generated code still compiles and means the
  same, and so do the metrics and filters that name a procedure.
- `HTTP`, under either: a client of the earlier HTTP routes still reaches each of them. It runs when the
  earlier contract states an HTTP rule, an idempotency level or a failure's status, when the current one
  states a failure's status, or when the current `beadc.yaml` has a `gateway` or `openapi.out`.

### What it compares

Services, procedures and failures are matched by their ids. A finding's line ends with its subject, the
entity by its ids, which stays the same when an entry before it goes: `[service:1/procedure:4]`. The other
forms are `service:1`, `service:1/failure:7`, `service:1/procedure:4/failure:7` and
`service:1/hook:audited`, and for what the earlier release reserved, `service:2-3`,
`service:1/procedure:19-21`, `name:Retired` and `service:1/name:fail`.

| Rule                             | Category                                                                                                                                                        | Refuses                                                                                                                                                                        | Because                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `SERVICE_NO_DELETE`              | WIRE                                                                                                                                                            | a service gone, unless the earlier release deprecated it and the current one reserves its id; under `API`, any service gone                                                    | its calls are answered `SERVICE_UNKNOWN`, and its generated code goes with it                 |
| `PROCEDURE_NO_DELETE`            | WIRE                                                                                                                                                            | a procedure gone, unless the earlier release deprecated it or its service and the current one reserves its id; under `API`, any procedure gone                                 | its calls are answered `PROCEDURE_UNKNOWN`, and its generated code goes with it               |
| `FAILURE_NO_DELETE`              | WIRE                                                                                                                                                            | a failure code gone and not reserved                                                                                                                                           | a code used again means another failure to an earlier peer                                    |
| `RESERVED_NO_DELETE`             | WIRE                                                                                                                                                            | an id, a code or a name no longer reserved                                                                                                                                     | a reservation is for life (spec 16.8)                                                         |
| `PROCEDURE_SAME_KIND`            | WIRE                                                                                                                                                            | a command that became a request, or a request that became a command                                                                                                            | the caller and the answerer trade places                                                      |
| `PROCEDURE_STILL_NOTIFIES`       | WIRE                                                                                                                                                            | a procedure that no longer notifies                                                                                                                                            | an earlier subscriber is answered, then hears nothing                                         |
| `PROCEDURE_SAME_ENCODING`        | WIRE                                                                                                                                                            | a binding whose encoding changed                                                                                                                                               | the bytes are read another way (spec 17)                                                      |
| `PROCEDURE_MESSAGE_SWITCHED`     | WIRE                                                                                                                                                            | a `proto` binding to another message                                                                                                                                           | buf compares a message only with one of the same name: compare the two by hand, then waive it |
| `PROCEDURE_SAME_LIMIT`           | WIRE                                                                                                                                                            | a `maximumPayloadBytes` changed either way                                                                                                                                     | both ends hold the limit, and nothing announces it (spec 12.2)                                |
| `PROCEDURE_ADMISSION_TIGHTENED`  | `session` or a hook added to what a procedure asks, or a hook become `session`; never on a command that asked a hook, which no client admitted                  | `none` become `session` or a hook, `session` become a hook, or a hook become `session`                                                                                         | a peer admitted before is refused                                                             |
| `PROCEDURE_RULES_TIGHTENED`      | WIRE                                                                                                                                                            | a request's rules made stricter: a rule added to a field both hold, a bound narrowed, a value taken out of `in`; a `const`, a `len`, a `pattern` or another exact rule changed | the current refuses a request an earlier peer sends                                           |
| `SERVICE_SAME_NAME`              | API                                                                                                                                                             | a service renamed, or moved to another package                                                                                                                                 | its generated types are imported by name                                                      |
| `SERVICE_SAME_FILE`              | API                                                                                                                                                             | a service declared in another `.proto` file                                                                                                                                    | the TypeScript import names the file                                                          |
| `SERVICE_SAME_HOOKS`             | API                                                                                                                                                             | a hook added to a service, or gone from it                                                                                                                                     | the server's options require each one                                                         |
| `PROCEDURE_SAME_NAME`            | API                                                                                                                                                             | a procedure renamed, a letter's case included                                                                                                                                  | its generated members, the metrics and the filters follow the name                            |
| `PROCEDURE_SAME_MESSAGES`        | API                                                                                                                                                             | a `proto` binding to another message                                                                                                                                           | the generated types change                                                                    |
| `PROCEDURE_SAME_HOOK`            | a procedure admitted by another hook, alone or among several                                                                                                    | a procedure admitted by another hook                                                                                                                                           | the server's option is another, and beadc cannot read a hook's code                           |
| `PROCEDURE_SAME_ADMISSION_ORDER` | the rules an admission keeps, in another order; or, no rule added, a `session` gone from before a hook that stays, or a hook from before a `session` that stays | the first that refuses answers: a caller may read another code or another detail                                                                                               |
| `FAILURE_SAME_NAME`              | API                                                                                                                                                             | a failure renamed                                                                                                                                                              | the generated failures name it                                                                |
| `PROCEDURE_FAILURE_NO_DELETE`    | API                                                                                                                                                             | a failure taken out of a procedure's list                                                                                                                                      | the generated type loses it                                                                   |
| `NAME_NO_DELETE`                 | API                                                                                                                                                             | a name that a service's or a procedure's id no longer has and that is not reserved; a failure gone, reserved or not                                                            | a name never comes to label another procedure (spec 16.8)                                     |
| `SERVICE_REVISION`               | API                                                                                                                                                             | a revision lower than the earlier one, or the same on a service that changed                                                                                                   | it counts the releases of the service's contract (spec 16.9)                                  |
| `HTTP_ROUTE_NO_DELETE`           | HTTP                                                                                                                                                            | a rule gone, or its method, template, body or response body changed                                                                                                            | a client of the route reaches nothing, or another field                                       |
| `HTTP_GET_NO_DELETE`             | HTTP                                                                                                                                                            | a procedure that no longer has its default `GET`                                                                                                                               | its client is answered 405                                                                    |
| `HTTP_ROUTE_SHADOWED`            | HTTP                                                                                                                                                            | a new route that takes a path an earlier one answered                                                                                                                          | the client is answered by another procedure                                                   |
| `HTTP_FAILURE_SAME_STATUS`       | HTTP                                                                                                                                                            | a failure whose HTTP status changed, one with none being 400                                                                                                                   | a client that reads the status reads another failure                                          |
| `PROTO_SKIPPED`                  | warning                                                                                                                                                         | buf's comparison not run, because one side has no `.proto` beadc can compile                                                                                                   | a check not run is said                                                                       |
| `AGAINST_BLUEPRINT`              | warning                                                                                                                                                         | an earlier folder whose blueprint is missing, or differs from what its `.proto` gives                                                                                          | Bead's rules read the blueprint and buf's read the `.proto`                                   |
| `WAIVER_UNUSED`                  | warning                                                                                                                                                         | an `--except` that waived nothing                                                                                                                                              | it is a typo, or a change a release already has                                               |

Additions break nothing: a service, a procedure, a failure, a reservation, a deprecation, a description, or
a request that comes to notify.

To retire a procedure, deprecate it in one release, then take it out and reserve its id. That passes `WIRE`.
It is still a finding under `API`, since its generated code goes, so waive it in a release that moves the
major version, or the minor before 1.0.0.

`SERVICE_REVISION` asks a service that changed for a revision above the earlier one. A service has changed
when one of the rules above finds on it, except `HTTP` ones, and also when it gains a procedure, a failure
or a reservation, when a request comes to notify, when an admission loosens, when a deprecation or a
request's rules change, or when a message it uses changes in the `.proto`. A waived finding still counts. A
description changes nothing. beadc does not say that a revision moved too far, since it cannot know which
release came just before.

### buf's rules

Where both sides have `.proto` files, beadc also runs `buf breaking` over their messages, with buf's
category `WIRE` or, under `API`, `FILE`. `WIRE_JSON` stands for `WIRE` when the `HTTP` category runs. A
finding prints as `buf:FIELD_SAME_TYPE`. beadc leaves out buf's `SERVICE_NO_DELETE` and `RPC_*` rules, since
buf matches services and rpcs by name and Bead's own rules match them by id.

### Waivers

`--except` waives a finding, and names its one subject:

- `--except PROCEDURE_NO_DELETE@service:1/procedure:8` waives that rule on that subject alone, as the
  finding's line prints it. A breaking rule without a subject is refused, since it would also waive the
  next change.
- `--except buf:<RULE>@<path>` waives one of buf's rules in a `.proto` file, or under a folder.
- `--except <RULE>` leaves out a warning that has no subject.

A waiver that waives nothing gives the warning `WAIVER_UNUSED`, which cannot be waived. Run CI with
`--fail-on-warning`, and it will tell you which waivers to take out.

### What `--against` takes

| `--against`                  | Bead's rules read                                                                                    | buf's rules read                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| A folder with a `beadc.yaml` | the blueprint it names, or else its `.proto` files                                                   | its `.proto` files                                                                   |
| A folder without one         | what the current `beadc.yaml` names, `.proto` files or a blueprint, at the same paths in that folder | the `.proto` files, if it names them                                                 |
| `-`                          | a tar on standard input, as `git archive --format=tar` writes it, read as a folder                   | as a folder                                                                          |
| A blueprint's file           | that blueprint                                                                                       | nothing: `PROTO_SKIPPED`, where a side has `.proto` files or binds a `proto` message |

When the command line names a `.proto` root, a folder without a `beadc.yaml` is itself the earlier root.

A `.binpb` file is refused. Compare a release by its tag, with `--against-ref` or `git archive`. beadc writes
no link the archive holds, git leaves out the files marked `export-ignore`, and a submodule is an empty
folder. If the earlier release needs one of them, check it out and name its folder.

beadc reads the earlier release without judging it by rules added since. Commit your blueprint: the
earlier release is then compared as its own beadc wrote it.

## Working on beadc

[Building](../docs/building.md#the-builder) says how to install, check and test the builder, and how its
goldens are written. [Maintaining Bead](../docs/maintaining.md) covers its dependencies, its fuzzing and its
waivers in CI.

The image builds from the repository's root, since beadc's tests read `spec/` and each side's generated
code. The last line runs the wrappers' tests on the image you built:

```sh
docker build -f builder/Dockerfile --target test .   # beadc's tests, on the image itself, protoc required
docker build -f builder/Dockerfile -t beadc:local .  # the image
BEADC_IMAGE=beadc:local yarn test                    # from builder/: each wrapper runs it besides
```
