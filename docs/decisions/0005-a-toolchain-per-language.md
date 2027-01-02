# 0005 — Each language keeps its own toolchain, and the root holds only what all share

- **Status**: accepted
- **Scope**: the repository, and every implementation

## Context

Each language comes with its own build, its own registry, its own lockfile, its own linter and
formatter, and its own test runner, and its contributors know those, not another's. A rule that is a
preference in each project is not a rule, so within one language every file must be judged by the
same configuration.

Two ways were weighed for the repository as a whole. One toolchain over every language, a task
runner and a manifest at the root, bolts each language after the first onto the first one's tools: a
linter and a formatter that read TypeScript and JSON do not read C#, and a root `package.json` makes
Node a prerequisite of a C# change. A polyglot build system above them all puts a tool every
contributor learns between each language and its native commands.

## Decision

**Each implementation lives in `implementations/<language>`, with its own toolchain, lockfile,
linter, formatter and test runner, and runs from its own folder.** Within it, one configuration
judges every file, and a version is held once.

- **TypeScript**, in `implementations/typescript`: Node 24.9 or later, as `engines` declares, and CI
  runs it on the current line and on that floor, 24.9; Yarn, vendored under `.yarn/releases/`
  and pointed at by `yarnPath`, so every `yarn` there runs that file whatever the machine has; one
  `yarn.lock`, installed `--immutable` in CI; `enableScripts: false` in `.yarnrc.yml`, so no
  dependency runs a script as it installs but those `package.json` names in `dependenciesMeta`,
  buf's and esbuild's, each checking its platform's binary and fetching it when the package that
  carries it was not installed; oxlint, its type-aware half on tsgolint, and oxfmt; TypeScript for
  the types; Playwright's runner for the tests, and c8 for their coverage. An install script is code
  of a dependency's author, run on every machine and every runner that installs, so every Yarn
  project of the repository sets the same line. The builder names buf's alone, and an example's
  TypeScript half esbuild's alone. The page names none, nor do the fuzz projects under `tools/fuzz/`,
  the TypeScript side's and the builder's. No tool fails when the line goes, so review holds it
  ([0006](0006-a-rule-has-its-gate.md)).
- **One Node floor**: beadc, the services `beadc init` writes, each example's TypeScript half
  and the page declare the TypeScript side's floor, so the repository runs on one Node.
  `tools/check-versions.mjs` holds each manifest's `engines.node` to the side's, and
  `tools/check-examples.mjs` holds init's, in `builder/src/init/versions.ts`. CI runs the side,
  beadc, the examples and init's row 1 on that floor, and the page's check and its deploy's tests.
  The floor names the oldest Node they run on; npm only warns below it unless `engine-strict` is
  set. A behaviour that llhttp, Node's HTTP/1 parser, gives by its own version is a row of the
  support matrix, and its test follows the version llhttp reports, `process.versions.llhttp`,
  since a Node may be built on its system's llhttp.
- **C#**, in `implementations/dotnet`: `net10.0`; `global.json` pins the SDK and the test runner,
  Microsoft.Testing.Platform; `Directory.Build.props` holds every project to one set of rules
  ([0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md)); `Directory.Packages.props`
  holds one version per package; each project has its `packages.lock.json`, and with `CI=true` a
  restore that would change one fails, as Yarn's immutable install does; `nuget.config` clears every
  source but nuget.org and maps every package to it, so every package comes from where CI takes it,
  whatever the machine's own configuration adds.
- **Rust**, in `implementations/rust`: Rust 1.101.0 and edition 2024, as `rust-toolchain.toml` pins
  them with clippy, rustfmt and llvm-tools, the toolchain's own components, and `rust-version` the
  floor at the pin; a virtual workspace of crates, one `Cargo.lock`, every build `--locked`; clippy
  and rustc's lints in the workspace's `[lints]` table, every crate inheriting it, and Cargo's own
  `[build] warnings = "deny"` in the folder's `.cargo/config.toml`, so a warning of rustc, clippy
  or rustdoc is an error, locally as in CI; rustfmt; cargo-deny for advisories, licences, bans and
  sources; Cargo's own test runner; and coverage of lines and regions, from LLVM's JSON export on
  the pinned stable ([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)).

**The root has no manifest and no task runner.** It holds what every implementation shares: `spec/`
and its generators, the builder, `builder/`, the examples, `examples/`, `docs/`, `tools/`,
`.githooks/`, the CI, the README, the CHANGELOG, the licence, and the standing instructions for
Claude sessions, `CLAUDE.md` and `.claude/workflows/`; the rest of `.claude/` is each clone's own,
which git ignores. The builder and the examples are placed by
[0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md):
`examples/` holds projects written as a consumer writes one, each language's half under its own
toolchain, the house's rules by reference where its platform can and a copy held to them where it
cannot. The root's tools are Node scripts without dependencies; one that needs a program fetches it
by a pin and checks it before it runs it, as `tools/protobuf-conformance.mjs` fetches protobuf's
conformance runner by `tools/protobuf-conformance/runner.json`, its sha512,
`tools/protovalidate-differential.mjs` protovalidate-es and what it loads by
`tools/protovalidate-differential/pin.json`, each package's sha512, `tools/fuzz.mjs` the C# side's
fuzzer by `tools/fuzz/fuzzer.json`, its SHA-256, and `builder/tools/fetch-protoc.mjs` protoc by
`builder/protoc.json`, its sha256, into a folder git ignores, with no manifest and no lockfile
([0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md)).
Two root tools run the spec's Python through the interpreter they are given. `tools/release.mjs`
runs the generators and `spec/check.py`, and `tools/check-versions.mjs` runs
`spec/check.py --refused-by`. CI's commits job installs `spec/requirements.txt` for the versions'
gate. The spec's are Python 3.14's: its check, `spec/check.py`, needs `jsonschema`, and two of its
generators a library each, `make_validations.py` `google-re2`, RE2 itself, and `make_transcoding.py`
`protobuf`, protobuf's own Python library; `spec/requirements.in` names the three and
`spec/requirements.txt` locks them with every hash, installed with
`--require-hashes --only-binary=:all:`; the other generators use the standard library alone.

**Each language after Rust comes the same way**: a folder under `implementations/`, its own native
toolchain, and a CI job of its own, as Rust's is held to clippy's pedantic, nursery and cargo groups
denied and to the newest Rust norms
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)). A part every
language uses that is neither an implementation nor the spec is placed by a decision of its own, as
the builder and the examples are by
[0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md).

## Consequences

- A contributor installs the toolchains of the languages they touch, Node for the root's tools, and
  Python for the spec's, which a release's versions gate runs too. The interop asks for the
  TypeScript and C# runtimes ([0004](0004-one-behaviour-in-every-language.md)), and so do CI's
  `dotnet`, `mqtt` and `amqp` jobs.
- The house style is stated once per language, in that language's own terms: the TypeScript side's
  `curly` and `arrow-body-style` are oxlint rules whose C# counterparts are `.editorconfig` rules
  the build holds; the parameter rule is `max-params` and `bead/options-last` on the TypeScript
  side, review's on the C# side ([0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md))
  and `bead-house`'s on the Rust side
  ([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)). Keeping
  them alike is review's, not a tool's.
- The root's prose and scripts have no formatter of their own: CI holds the root's prose, scripts
  and schemas, and the spec's text, to the TypeScript side's oxfmt, through
  `-c implementations/typescript/.oxfmtrc.json` (`tools/check-format.mjs` lists them, for CI and the
  pre-commit hook), so formatting them needs that side installed. The conformance files are left
  to their generators, and the interop's blueprint to `spec/check.py`, which holds its form
  ([0022](0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md)).
- Coverage is measured by each side's own tool, c8's istanbul report, `dotnet test --coverage`'s
  cobertura and `cargo llvm-cov`'s LLVM JSON export, and read by one root script,
  `tools/coverage-report.mjs`, which merges the first two by line and reads the third's summary of
  lines and regions, an LLVM export told from istanbul's JSON by its `type`. CI's `typescript`,
  `dotnet` and `rust` jobs run it after their tests, each side held to its floor, which names its
  measures, and a floor on a measure no report measured fails ([0006](0006-a-rule-has-its-gate.md));
  a clone runs the same commands.
- Four lockfile formats, so an upgrade is made side by side, never by one command:
  - a `yarn.lock` for the TypeScript side, the builder, the page, each example's TypeScript half and
    the fuzz projects of the TypeScript side and the builder. A package that the TypeScript side's
    manifest names has the same pin and the same locked version in each of the others that name it;
  - a `packages.lock.json` per C# project, an example's among them;
  - a `Cargo.lock` for the Rust workspace, its fuzz project, each project under its `tools/` and an
    example's Rust half;
  - `spec/requirements.txt`.

## The Tenth Man

The Node floor met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md))
in two rounds, each objection checked against the code, the runs and the probes before it was
answered. The first round met a proposal to declare `engines.node` as `^24.24.0 || >=26.15.0`, so
that every Node it admits runs llhttp 9.5.0 or later: seven objections, six accepted, one in part,
none refused. The second met the revision, the floor back to 24.9: seven objections, five accepted,
two in part, none refused. The floor is 24.9 on every manifest, a check holds them to it, and the
chunked test follows the version llhttp reports.

### On the Node floor and llhttp

| Objection                                                                                                                                                                                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Node version does not fix its llhttp. Node can link a system llhttp (`--shared-http-parser`), and Alpine's `nodejs` 26.15.0 does, on llhttp 9.4.4, and answers 400. The range admits it, so a test that expects the body taken on every Node the range admits fails there, and the matrix must show the 400. | **Accepted.** The test follows `process.versions.llhttp` through `isWhitespaceAroundACodingTaken`. The matrix carries a two-armed row, which adds that a Node built on its system's llhttp reads the coding as that llhttp does, Alpine's `nodejs` among them.                                                                                                                                                        |
| With the test following llhttp, nothing calls for a floor above 24.9. llhttp is the only reason the proposal gives, the side's suite passes on Node 24.9 except that test, and a 24.9 floor leg holds the 400 arm in CI.                                                                                       | **Accepted.** `engines.node` is `>=24.9` for the TypeScript side, beadc, init's services, the example and the page. ci.yml's 24.9 legs hold the 400 arm. drift.yml's weekly `check-latest` legs hold the taken arm, and so does ci.yml's `'26'` leg on an image whose Node 26 bundles llhttp 9.5.0.                                                                                                                   |
| CI needs no change. `check-latest` repeats drift.yml, and a `'26.15'` leg breaks the `matrix.node == '26'` conditions and includes, and leaves the current line or a floor unheld.                                                                                                                             | **Accepted.** CI's legs are `'26'` and `'24.9'`. ci.yml pins "Node by its line" (`.github/workflows/ci.yml:24-26`), and drift.yml runs the latest patch every Thursday and by hand (`.github/workflows/drift.yml:4-6`).                                                                                                                                                                                               |
| The floor guarantees nothing: npm only warns below it unless `engine-strict` is set, and Yarn 4 does not check it. A contributor below it gets a bare test failure.                                                                                                                                            | **Accepted in part.** No test rests on the floor, since the chunked test follows llhttp. The check of `process.version` before the suite is refused. CI holds the floor by its own legs (`docs/decisions/0005-a-toolchain-per-language.md:25-26`, "CI runs it on the current line and on that floor"), and npm's `engines` is advisory unless `engine-strict` is set (npm's `package.json` documentation, "engines"). |
| RFC 9112 §6.1 and §7 say nothing on whitespace after a coding. RFC 9112 §5.1 and RFC 9110 §5.5 do: a parser excludes a field value's trailing whitespace.                                                                                                                                                      | **Accepted.** The row and the CHANGELOG cite RFC 9112 §5.1 and RFC 9110 §5.5, which make llhttp 9.5.0's reading the conforming one.                                                                                                                                                                                                                                                                                   |
| The sentences that name one floor fit no two-floor range.                                                                                                                                                                                                                                                      | **Accepted.** With the range refused, each names 24.9: the READMEs, the guide, records 0005 and 0058, init's row 1 and ci.yml's comment, the profiler's field names on Node 24.9 among them.                                                                                                                                                                                                                          |
| beadc and the site serve no chunked request, so llhttp gives their manifests no reason to take the range.                                                                                                                                                                                                      | **Accepted.** Their floors follow the side's so that the repository runs on one Node, as this record states. llhttp is not that reason.                                                                                                                                                                                                                                                                               |

Judged: the proposal to declare `engines.node` as `^24.24.0 || >=26.15.0`, against develop at
`d4d70c1f`: the TypeScript side's, beadc's, the site's and the example's manifests,
`builder/src/init/versions.ts`, `http-transport-server.test.ts`, `.github/workflows/ci.yml` and
`drift.yml`, `docs/support.md`, `CHANGELOG.md` and records 0005 and 0058. The dissent: Opus 5.5
(`claude-opus-5-5`), effort xhigh.

### On the Node floor and llhttp, the second round

| Objection                                                                                                                                                                                                                                                    | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The restored row has three cells where the matrix's table has six, so `check-citations` fails on its C# and Rust cells, and it cites no RFC by link where its neighbours do.                                                                                 | **Accepted.** The row has six cells: both arms, Alpine's `nodejs` 26.15.0 on llhttp 9.4.4 and the test in the TypeScript cell, the C# and Rust twins in theirs, and in the last, RFC 9112 §5.1 and RFC 9110 §5.5 linked, which exclude a field value's trailing whitespace before it is evaluated. `check-citations`, `check-links` and `check-format` pass with it.                                                                                                                                                                                                                      |
| drift.yml runs weekly and gates no merge, and `.github/workflows/ci.yml:24-26` gives no reason to keep `check-latest` off CI's legs. No job under `CI ok` holds the taken arm. Revises round 1's answers on the floor and on CI.                             | **Accepted.** drift.yml runs every Thursday and by hand, and gates no merge (`docs/maintaining.md`, "Platform drift"). CI keeps the runner image's Node patch, so that a Node release turns no unrelated push red, and drift.yml runs the latest patches. ci.yml's `'24.9'` legs hold the refusal arm, its `'26'` leg the arm its image's Node gives, and drift.yml's legs the taken arm. What the test holds under `CI ok`, on every leg, is the rule: its expectation follows the llhttp it runs on.                                                                                    |
| The rule that beadc, init's services, the example and the site declare the side's floor has a gate for one manifest of four, and no job runs the site on its floor. Revises round 1's answer that their floors follow the side's as this record states.      | **Accepted in part.** Held: `tools/check-versions.mjs` holds beadc's, the page's and each example's TypeScript half's `engines.node` to the side's, as it holds an example's Rust toolchain to the side's pin, and the `site` job runs the page's check and its deploy's tests on Node 24.9. Refused: `tools/check-examples.mjs` as the gate's home. It runs in the `examples` job, which a change to `site/package.json` does not reach (`tools/ci-scope.mjs`, the page's rule, "`areas: ['commits', 'typescript', 'site']`"); `check-versions` runs in the commits job on every change. |
| The Tenth Man section stops at round 1, and its credit departs from the records' form.                                                                                                                                                                       | **Accepted.** This table and its `Judged:` line follow round 1's, the opening paragraph counts both rounds, and each `Judged:` line credits the dissent as the records do.                                                                                                                                                                                                                                                                                                                                                                                                                |
| The design's instructions: `CHANGELOG.md` and the test do not come back by f9dd5125's inverse hunk, the commit that lowers the floor says it holds it, `tools/twins.tsv` has no row to keep, and the floor's new sentences land seven lines below the floor. | **Accepted.** The test, `docs/support.md` and `CHANGELOG.md` are edited by hand. The commit that lowers the floor says only that it lowers it. `tools/twins.tsv` does not move. The floor's sentences are a bullet of their own.                                                                                                                                                                                                                                                                                                                                                          |
| `process.versions.llhttp` is the version of llhttp's header at Node's build. A distributor that backports llhttp 9.5.0's change into a 9.4 package would take the body and report 9.4.                                                                       | **Accepted.** The record and the row say the test follows the version llhttp reports. A shared llhttp's soname carries its major and minor, so a minor upgrade means Node's rebuild. No backported package was at hand; a survey of the distributions' llhttp patches would settle it, and the row's "reads it as that llhttp does" covers it.                                                                                                                                                                                                                                            |
| Node may link nghttp2 and OpenSSL from its system too, as Homebrew's `node` does, and the matrix's HTTP/2 rows rest on nghttp2.                                                                                                                              | **Accepted in part.** Held: the rule stays with llhttp, the one case shown. Refused: naming nghttp2. Between Node 24.9.0's nghttp2 1.66.0 and 26.15.0's 1.71.0 no HTTP/2 test moves; the suites differ by one skip, a WebSocket client test keyed on Node's major (`websocket-transport-client.test.ts`, `fails its connect on a 101 that carries a subprotocol field, an empty one, when it offered none`). A system nghttp2 outside that span was not run.                                                                                                                              |

Judged: round 1's revision, its design and rationale, against develop at `d4d70c1f`:
`docs/support.md`, `CHANGELOG.md`, `.github/workflows/ci.yml` and `drift.yml`,
`docs/maintaining.md`, `http-transport-server.test.ts`, `tools/check-examples.mjs`,
`check-citations.mjs`, `check-format.mjs`, `check-commits.mjs` and `twins.tsv`, Node's
`node_metadata.cc`, llhttp's build, and records 0005, 0006 and 0022. The dissent: Opus 5.5
(`claude-opus-5-5`), effort xhigh.
