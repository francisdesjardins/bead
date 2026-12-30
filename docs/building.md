# Building Bead

How to build and test each part of the repository from a clone. To use Bead in a project of your own,
read [Installing Bead](guides/installing.md) instead.

There is no root package and no task runner. Each part has its own toolchain, lockfile, linter and tests,
and runs from its own folder. If you changed something and want to know what to run,
`node tools/ci-scope.mjs --local` prints the commands your changes call for, as CI would run them.
[Maintaining Bead](maintaining.md) covers the repository's own checks, coverage, benches and fuzzing.

## TypeScript

In `implementations/typescript`, with Node 24.9 or later. Yarn 4 is vendored under `.yarn/releases/`. If
you have no `yarn` installed, `node .yarn/releases/yarn-4.18.1.cjs` stands for it.

```sh
(cd builder && yarn install --immutable)
cd implementations/typescript
yarn install --immutable
yarn check        # types, lint and its plugin's cases, format, comment budget, the doc examples, the generated Probe, the public surface
yarn test         # the unit tests, and the interop against the C# server and the Rust one (below)
```

`yarn check` needs `builder/`'s packages too, since the demo it type-checks imports the builder's sources.
`yarn test` alone does without them.

`surface.txt` lists everything the package exports, and `yarn check` fails when the list and the code
differ. If you meant to change the public surface, `yarn surface:write` writes the list again, and its
diff is part of what gets reviewed.

In the checkout the package is `private` and its `exports` point at the sources. `yarn pack` builds the
JavaScript and declarations for the tarball. The [TypeScript README](../implementations/typescript/README.md)
describes each layer.

## C#

In `implementations/dotnet`, with exactly the .NET 10 SDK that `global.json` pins.

```sh
cd implementations/dotnet
dotnet format Bead.slnx --verify-no-changes --exclude ../../builder/test/golden/csharp interop/Bead.Interop/Generated tests/Bead.Protobuf.Tests/Generated
dotnet build Bead.slnx
dotnet test --solution Bead.slnx
```

Every warning is an error, and every public member has a doc comment. Each project under `src` keeps its
public surface in two files: `PublicAPI.Shipped.txt` is what the last release shipped, and
`PublicAPI.Unshipped.txt` is what changed since. The build fails on a public symbol neither lists, and on
a listed one that is gone. A symbol you remove gets a line in `PublicAPI.Unshipped.txt`, `*REMOVED*`
before it, and a release brings `PublicAPI.Shipped.txt` up to date with those lines.

With `CI=true`, a restore that would change a `packages.lock.json` fails. The core's tests generate
`Probe` from `spec/codecs.proto` at each build, so nothing generated is committed for them. The
[C# README](../implementations/dotnet/README.md) describes the projects and how the core is split.

## Rust

In `implementations/rust`. `rust-toolchain.toml` pins Rust 1.99.1, and rustup installs it with the
components and the browser target the checks use. On Windows you also need the MSVC build tools, or the GNU
host with MinGW-w64's `dlltool` on the `PATH`. The core is pure Rust, but the sockets' TLS is aws-lc-rs, which
a C compiler builds.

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
cargo deny --manifest-path tools/hello-external/Cargo.toml --locked check
cargo deny --manifest-path ../../examples/hello/rust/Cargo.toml --locked check
```

The list is long because clippy runs on each feature alone. The last clippy run checks that the core
compiles for a browser's target. It is compiled there and never run. `cargo deny` allows one version of each
dependency, and `node ../../tools/cargo-lock-align.mjs` rewrites a lock that holds two where one serves. CI
runs it with `--check`.

Warnings are errors, which `CARGO_BUILD_WARNINGS=warn` lifts for one run, and `unsafe` is forbidden
([0044](decisions/0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)). The
tests of `bead-house` hold the house rules no lint covers, such as the parameter rule and each crate's
public surface, listed under `crates/bead-house/surfaces/`. `BEAD_HOUSE_WRITE=1` writes those lists again.
The [Rust README](../implementations/rust/README.md) describes the crates and how to use them.

## The builder

`beadc`, in `builder/`, with Node 24.9 or later and a vendored Yarn like the TypeScript side's. It needs
two outside programs, protoc for the C# messages and protoc-gen-buffa for the Rust ones. Two scripts
fetch them at their pinned versions and check their sha256.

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

The last two lines hold the interop service's blueprint to beadc's rules and to its written form.

A test that needs protoc or protoc-gen-buffa skips when beadc does not find it. It fails instead under
`BEADC_PROTOC_REQUIRED=1` or `BEADC_PROTOC_GEN_BUFFA_REQUIRED=1`, as in CI.

The goldens, `builder/test/golden/`, are what the targets write. After a change to a target,
`BEADC_WRITE_GOLDEN=1 yarn test` writes them again. `yarn type-check` compiles the TypeScript ones, the C#
solution its own, and the Rust workspace's `bead-goldens` the Rust ones. The workspace's
`bead-readme` compiles the Rust blocks of the READMEs and of the realtime cookbook. `yarn options:generate` writes the
code that reads the options, and `yarn unicode:generate` the Unicode tables of a `pattern`.

Each side's interop code is generated from that blueprint, as the root's [`beadc.yaml`](../beadc.yaml)
says. From the root, this checks that the committed code is what beadc writes. Without `--check`, it
writes it. It needs neither protoc nor protoc-gen-buffa.

```sh
node builder/src/cli.ts generate --check
```

The [builder's README](../builder/README.md) has the commands, the rules, the three targets, the image and
how to build it.

## The example

[`examples/hello`](../examples/hello/README.md) is a small service written the way a project outside this
repository would write it, in the three languages. Its README says what it shows and how to run it.

The TypeScript half needs Node 24.9 or later, the C# half the .NET SDK that `dotnet/global.json` names, and the
Rust half the toolchain that `rust/rust-toolchain.toml` pins. From `examples/hello`:

```sh
cd typescript
yarn install --immutable
yarn check                # types, under the side's rules then under a consumer's, lint, format
yarn build                # dist/hello.mjs
cd ../dotnet
dotnet format Hello.csproj --verify-no-changes --exclude generated
dotnet build              # bin/Debug/net10.0/Hello.dll
cd ../rust
cargo fmt --check
cargo clippy --all-targets --locked
cargo build --locked      # target/debug/hello
```

Once the three are built, `node tools/hello-pairs.mjs`, from the root, starts each half as a server and calls
it with each half's client: nine pairs. It holds what they print, and what each server's gateway answers, to
[`tools/hello-transcript.txt`](../tools/hello-transcript.txt) byte for byte. It also cuts the connection
each half's client opens as the half starts, which must end the half with exit 1. On Linux every half is stopped by SIGTERM
and must exit 0 within 15 seconds; Windows gives a child no SIGTERM, so there the tool ends the process and
does not read its exit. The Rust half is read from `rust/target/debug/`, or from `CARGO_TARGET_DIR` where it is
set. `HELLO_RUST`, set to anything but `built`, leaves it out.

`node tools/hello-external.mjs build` builds the three halves again with the messages each platform's own
build writes, and `node tools/hello-external.mjs pairs` plays all six against each other: thirty-six pairs.
Build hello's own halves first.

After a change to hello's `.proto`, its `beadc.yaml` or a target, write its generated code again, from
`examples/hello`. With beadc on Node, and the two programs it runs as [above](#the-builder):

```sh
(cd ../../builder && yarn install --immutable)
export BEADC_PROTOC="$(node ../../builder/tools/fetch-protoc.mjs)"
export BEADC_PROTOC_GEN_BUFFA="$(node ../../builder/tools/fetch-protoc-gen-buffa.mjs)"
node ../../builder/src/cli.ts generate
node ../../builder/src/cli.ts generate --check
```

In PowerShell 7.6:

```powershell
Push-Location ../../builder; yarn install --immutable; Pop-Location
$env:BEADC_PROTOC = node ../../builder/tools/fetch-protoc.mjs
$env:BEADC_PROTOC_GEN_BUFFA = node ../../builder/tools/fetch-protoc-gen-buffa.mjs
node ../../builder/src/cli.ts generate
node ../../builder/src/cli.ts generate --check
```

`beadc.sh` and `beadc.ps1` run beadc's image instead, of the release they name. `BEADC_IMAGE` gives them
another, such as one built here:

```sh
docker build -f ../../builder/Dockerfile -t beadc:local ../..
BEADC_IMAGE=beadc:local ./beadc.sh generate       # $env:BEADC_IMAGE = 'beadc:local'; ./beadc.ps1 generate
```

## The guides' code

Each side compiles the code blocks of the guides in its own check: `yarn check` in TypeScript,
`Bead.Goldens.Tests` in C# and the crate `bead-readme` in Rust. The two contracts they need beside hello's are
in `docs/guides/contracts/`: `station`, which the getting-started guide writes, and `office`, the realtime
cookbook's. Each folder has its `.proto`, its `beadc.yaml` and what beadc generates from them.

When a guide's contract block changes, change its `.proto` alike. Then write the folder's code again, from
`docs/guides/contracts/station` or `docs/guides/contracts/office`, with the same two programs:

```sh
node ../../../../builder/src/cli.ts generate
```

## The interop

Each side starts the others' servers and calls them with its own client, over WebSocket, HTTP and MQTT 5.
The TypeScript and C# sides also do it over AMQP 1.0. The same runs call each server's HTTP gateway with
the generated HTTP clients, and compare the OpenAPI documents the gateways serve.

You need `yarn install` done in `implementations/typescript`, and the .NET SDK. The first two commands leave
the Rust server out. The next two build it and run the Rust client against each server. The last two call
it from TypeScript and C#.

```sh
cd implementations/typescript && BEAD_INTEROP_REQUIRED=1 yarn test:interop --grep-invert "the Rust server"
cd implementations/dotnet && BEAD_INTEROP_REQUIRED=1 dotnet test --project tests/Bead.Interop.Tests --filter-not-trait "server=Rust"
cd implementations/rust && cargo build -p francisdesjardins-bead-interop-server --locked
cd implementations/rust && BEAD_INTEROP_REQUIRED=1 cargo test -p francisdesjardins-bead-interop-server --test interop --locked
export BEAD_INTEROP_RUST_SERVER="$PWD/implementations/rust/target/debug/bead-interop-server"
cd implementations/typescript && BEAD_INTEROP_REQUIRED=1 yarn test:interop --grep "the Rust server"
cd implementations/dotnet && BEAD_INTEROP_REQUIRED=1 dotnet test --project tests/Bead.Interop.Tests --filter-trait "server=Rust"
```

Each line starts from the root. `BEAD_INTEROP_RUST_SERVER` names the Rust server's binary, for every run
that calls it.

Without `BEAD_INTEROP_REQUIRED=1`, a run whose other side is missing skips its cases and says so. With
it, they fail. CI always sets it, since a skip there could only mean a broken path.

### Against a broker

`tools/mqtt-broker.mjs` and `tools/amqp-broker.mjs` start a Mosquitto or a RabbitMQ under Docker for one
run, with a password drawn for it, and stop it when the command ends:

```sh
cd implementations/typescript && node ../../tools/mqtt-broker.mjs run -- yarn test:mqtt
cd implementations/typescript && node ../../tools/amqp-broker.mjs run -- yarn test:amqp
cd implementations/dotnet && node ../../tools/mqtt-broker.mjs run -- dotnet test --project tests/Bead.Transport.Mqtt.Tests
cd implementations/dotnet && node ../../tools/amqp-broker.mjs run -- dotnet test --project tests/Bead.Transport.Amqp.Tests
cd implementations/dotnet && node ../../tools/mqtt-broker.mjs run -- dotnet test --project tests/Bead.Interop.Tests --filter-trait "transport=MQTT"
cd implementations/dotnet && node ../../tools/amqp-broker.mjs run -- dotnet test --project tests/Bead.Interop.Tests --filter-trait "transport=AMQP"
cd implementations/rust && node ../../tools/mqtt-broker.mjs run -- cargo test -p francisdesjardins-bead --features testing,mqtt --locked --test transports
cd implementations/rust && node ../../tools/mqtt-broker.mjs run -- cargo test -p francisdesjardins-bead --features testing,mqtt --locked --lib mqtt::
cd implementations/rust && BEAD_INTEROP_REQUIRED=1 node ../../tools/mqtt-broker.mjs run -- cargo test -p francisdesjardins-bead-interop-server --locked --test interop -- ::mqtt::
cd implementations/typescript && BEAD_INTEROP_REQUIRED=1 node ../../tools/mqtt-broker.mjs run -- yarn test:interop --grep "the Rust server.*over MQTT 5"
cd implementations/dotnet && BEAD_INTEROP_REQUIRED=1 node ../../tools/mqtt-broker.mjs run -- dotnet test --project tests/Bead.Interop.Tests --filter-query "/[(server=Rust)&(transport=MQTT)]"
```

The last two need `BEAD_INTEROP_RUST_SERVER`, as above. The tests find the broker by `BEAD_MQTT_URL` or
`BEAD_AMQP_URL`, which `run` sets. Without one they skip and say so, and `BEAD_MQTT_REQUIRED=1` or
`BEAD_AMQP_REQUIRED=1` makes them fail instead.

### From a browser

A page served from another origin calls each side's HTTP server in Chromium:

```sh
cd implementations/typescript
yarn playwright install chromium
BEAD_INTEROP_REQUIRED=1 yarn test:browser
```

This needs `BEAD_INTEROP_RUST_SERVER` too, or `--grep-invert "the Rust server"` to leave the Rust server
out. With `BEAD_MQTT_WS_URL` set, the page also reaches each server through the broker's WebSocket, which
`--grep "MQTT 5"` runs alone.

The interop case "the panel reads a debugging point's answered and refused calls" runs the DevTools
panel's server reader against each side's WebSocket server. It asks a point without its token,
opens a watch with the token, and checks the records of an echo and a resolver failure against
[the debug records](../spec/debug-records.json). Use the TypeScript interop commands above with
`--grep "the panel reads"` to select the case.

An interop server reads `BEAD_INTEROP_DEBUGGING_TOKEN` to open a debugging point for its WebSocket
server. It reports the point's loopback port as `debuggingPort` on its startup line. It also reads
`BEAD_INTEROP_ORIGINS`, the origins it accepts, and
`BEAD_INTEROP_PATHNAME`, its path, `/bead` by default.

## The demo

The demo is a page of tabs, with a card for each kind of call: a read, a write, a subscription, a transfer
each way, a cancel, a failure and a command. It logs the envelopes as the client sees them. Other tabs
show a sign-up form held to payload rules, the metrics of both ends, and how `beadc.yaml` splits a
contract into packages.

```sh
cd implementations/typescript
yarn demo                    # page and servers on http://localhost:8080 (DEMO_PORT moves it)
yarn playground:build:file   # the static build, into demo/dist/playground/
yarn test:demo               # its tests, once the static build is built
node ../../tools/mqtt-broker.mjs run -- yarn demo   # beside a broker, over MQTT 5 at ?transport=mqtt
```

The static build runs its server in a Web Worker of the page, so any static host can serve it.

## The DevTools extension

The extension adds a Bead panel to Chrome's DevTools. It shows the calls, envelopes and metrics of each
client on a page, and the parcels and link of each broker participant. A client announces itself to the
extension unless its options say `devtools: false`
([0015](decisions/0015-a-pages-client-announces-itself-to-a-devtools-hook.md)).

```sh
cd implementations/typescript
yarn devtools:build   # unpacked, into devtools/dist/: chrome://extensions, then Load unpacked
yarn devtools:package # the zip the Chrome Web Store takes, into devtools/release/, and its SHA-256
yarn test:devtools    # its tests, once it and the demo's static build are built
```

`yarn devtools:package` gives the same bytes for the same commit. It refuses a tree with changes, and a
built file its list does not know. `--trial` packages the tree as it is, for a zip you never upload.

With `BEAD_MQTT_URL` and `BEAD_MQTT_WS_URL` set, the tests also follow the demo's client over MQTT 5.
Without them that test skips and says so.

The panel's Server form reads a debugging point
([0065](decisions/0065-an-application-shows-a-process-to-devtools-on-a-bead-server-it-starts.md)).
Its test starts one and opens the extension's page on it, in Chromium.

## The page

[`site/`](../site) holds what beadproto.dev serves: the page in English and French, the privacy policy,
the not-found page, and the demo at `/playground/`.

```sh
cd site
node build.mjs     # writes dist/index.html, dist/privacy/index.html and dist/404.html, committed
node check.mjs     # each SVG its source's render, each icon the mark's, and the pages the build's
yarn install --immutable
node render.mjs --chromium <chrome> --fonts src/fonts
node icons.mjs --chromium <chrome>
node layout.mjs --chromium <chrome>
```

`build.mjs` and `check.mjs` need Node alone. The other three need a Chromium.

### Where things are

- The text is in `src/content.en.html` and `src/content.fr.html`, and in `src/privacy.en.html` and
  `src/privacy.fr.html` for the privacy policy. Change both languages together.
- The tables and byte examples are in `src/data.mjs`, and the code in `src/snippets/`. Versions, counts
  and source excerpts are read from the repository when the page is built.
- The diagrams are Mermaid sources in `diagrams/`, one per language. `render.mjs` turns those that changed
  into SVGs that follow both themes, or every one with `--all`.
- `src/favicon.svg` is Bead's mark. `icons.mjs` makes the page's and the extension's icons from it.
- The fonts are in `src/fonts/` with their licence.
- The colours, the scale and the top bar are shared with the demo, in `implementations/typescript/skin/`.

The page's tables of implementations and transports are held to the [support matrix](support.md). The
build fails when a cell of the page disagrees with its rows there, or when a new row of the matrix is
neither on the page nor listed in `src/data.mjs` as left out. It also fails when the extension's manifest
asks for something the privacy policy does not state.

### Layout and accessibility

`layout.mjs` opens the pages from 320 to 1440 px, in both languages and both themes, and checks the top
bar, the widths, the size of touch targets and of code, the keyboard's focus, the menu and the contents.

`tools/check-a11y.mjs` holds the pages and the demo to WCAG 2.2 AA. It runs axe, then checks what axe
cannot, such as reflow, text spacing, keyboard order and reduced motion. It reads a folder or any address:

```sh
node site/deploy.mjs --assemble
node tools/check-a11y.mjs --serve site/out / "/?lng=fr" /privacy/ /nowhere /playground/ /playground/#calls
node tools/check-a11y.mjs https://beadproto.dev/ "https://beadproto.dev/?lng=fr" https://beadproto.dev/playground/
node tools/check-a11y.mjs https://francisdesjardins.ca/ --scheme dark --width 390
```

It prints each violation with its rule and its element, and exits 1 on any. An exception is a line of
`tools/a11y-exceptions.json` with its reason.

### Deploying

beadproto.dev is a Cloudflare Worker that serves files and runs no script. `deploy.mjs` assembles them in
`out/`, with the redirects, the security headers, `robots.txt` and `sitemap.xml`, then uploads them.

```sh
cd site
yarn install --immutable
yarn wrangler login       # once, the operator's own login, kept in the operator's profile
node deploy.mjs           # a commit on origin, nothing changed: out/, then wrangler deploy
node deploy.mjs --assemble    # out/ alone, from the tree as it is: a trial, never uploaded
```

It refuses a tree with changes, and a commit that is on no branch of origin. The repository holds no token
and no account. A `CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_ACCOUNT_ID` in the environment is refused unless
you pass `--token`.
