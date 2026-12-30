# Maintaining Bead

This guide is for whoever keeps the repository running. It covers the checks and when to run them, CI,
coverage, the benches, fuzzing, the everyday chores, the workflows done by hand, and the release.
[Building Bead](building.md) says how to build and test each part. Commands run from the repository's
root unless a step names a folder.

## What you need

- Git 2.56 or newer. `git flow` is handy for releases, and the GitHub CLI, `gh`, is needed by
  `tools/flow.mjs` and the steps below.
- The toolchain of each part you touch, as [Building Bead](building.md) names it.
- A Python virtual environment with `spec/requirements.txt` installed, for `spec/check.py`, the
  generators and part of the versions check ([how to make one](../spec/README.md#changing-a-file)).
- Docker, for the test brokers and the supply chain's scanners.
- The hooks, turned on once per clone with `git config core.hooksPath .githooks`. Before each commit they
  check the format of the staged root files and the commit's subject.

## The checks

Each check is a command that fails.

| Gate                     | Command                                                                                                            | What it refuses                                                                                                                                                                                                                                                                      | CI job                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| Commit subjects          | `node tools/check-commits.mjs develop..HEAD`, or `--message <file>`                                                | a subject that is not a Conventional Commit; a message that is not UTF-8 without a byte order mark                                                                                                                                                                                   | `commits`                      |
| Links                    | `node tools/check-links.mjs`                                                                                       | a relative Markdown link to no file or folder git keeps, or to an anchor no heading gives                                                                                                                                                                                            | `commits`                      |
| Cited tests              | `node tools/check-citations.mjs`                                                                                   | a test `docs/support.md` cites that no side declares; a cell of its differences with no citation and no word of its legend; a test skipped on every run that no cell of its side cites as "skipped, shown failing", or that the page cites as a proof; those words with no such test | `commits`                      |
| Details                  | `node tools/check-details.mjs`                                                                                     | an exception's message put into a failure's detail at a site not marked and counted as the side's own words                                                                                                                                                                          | `commits`                      |
| Byte counts              | `node tools/check-byte-counts.mjs`                                                                                 | a count of bytes in a report, an error or a refusal written without the side's helper, which says "1 byte" at 1                                                                                                                                                                      | `commits`                      |
| The wire's names         | `node tools/check-wire-names.mjs`                                                                                  | a number a wire format's standard defines with no row of `tools/wire-names.tsv`, or a name that table gives defined elsewhere, twice or with another value                                                                                                                           | `commits`                      |
| Plan words               | `node tools/check-plan-words.mjs`                                                                                  | a Markdown file under `docs/` or `spec/` that names a clone's plan, its items or lines, its scratch folders, a round's proofs or an agent's queue                                                                                                                                    | `commits`                      |
| The page                 | `node site/check.mjs`, then `node --test "site/__tests__/*.test.mjs"`                                              | a diagram or an icon that is not its source's render, a page the build no longer gives byte for byte; the deploy's own tests                                                                                                                                                         | `commits`, `site`              |
| Names                    | `node tools/check-names.mjs`                                                                                       | a public name that differs between sides with no row of `tools/names.tsv`; more names `alone` than the file's pin                                                                                                                                                                    | `commits`                      |
| Durations                | `node tools/check-durations.mjs`                                                                                   | a surface member that takes a duration and has no row of `tools/durations.tsv`                                                                                                                                                                                                       | `commits`                      |
| Twins                    | `node tools/check-twins.mjs`                                                                                       | a TypeScript or C# test with no Rust twin under its title's key and no row of `tools/twins.tsv`; a `pending` row; a reason that says `Differences,` and holds no title of the matrix                                                                                                 | `commits`                      |
| Versions                 | `node tools/check-versions.mjs --python <venv python>`                                                             | versions that disagree; a released CHANGELOG section changed; on a release branch, a version its changes owe and did not get, a conformance file its last release's schemas refuse, in a patch, and a guide's pin of another release                                                 | `commits`                      |
| The root's tools         | `node --test "tools/__tests__/*.test.mjs"`                                                                         | a root tool that fails its own tests                                                                                                                                                                                                                                                 | `commits`                      |
| Supply chain             | the last three steps of the `commits` job in `ci.yml`, a `grep` then two scanners by Docker                        | an action not pinned by its commit's full sha; a known advisory in a lockfile (OSV-Scanner); a Semgrep finding                                                                                                                                                                       | `commits`                      |
| Format                   | `node tools/check-format.mjs`                                                                                      | a root file off the TypeScript side's formatter; a curly apostrophe in any file; it needs `yarn install` in `implementations/typescript`                                                                                                                                             | `commits`                      |
| Conformance files        | the twelve generators, `git diff --exit-code -- spec`, then `python spec/check.py`                                 | a conformance file its generator does not write byte for byte; a unit whose text moved unacknowledged; a count or a schema that does not hold                                                                                                                                        | `spec`                         |
| Generated code           | `node builder/src/cli.ts generate --check`, `node tools/check-validations.mjs`, `node tools/check-transcoding.mjs` | an interop, a validator or a route table that is not what beadc writes; they need `builder/` installed                                                                                                                                                                               | `builder`                      |
| Rust descriptor set      | `node tools/check-protobuf.mjs`, from `implementations/rust`; `--write` writes it                                  | a `tests.binpb` of `bead-protobuf` that is not what protoc writes at its pin                                                                                                                                                                                                         | `rust`                         |
| Examples                 | `node tools/check-examples.mjs`                                                                                    | an example's copy of the house that differs from its source; a version `beadc init` writes that is not the sides'; a peer of the TypeScript side, in its `package.json` or its README, that does not start at the version its tests run                                              | `examples`                     |
| Hello's external halves  | `node tools/hello-external.mjs build`, then `pairs`                                                                | a half that does not build over the messages its own platform's build writes; a pair whose client or gateway parts from `tools/hello-transcript.txt`; a half that does not end as it should                                                                                          | `examples`                     |
| Protobuf conformance     | `node tools/protobuf-conformance.mjs typescript\|csharp\|rust\|differential`                                       | a codec off its failure list or under the runner's floor; two sides that read one corpus apart (Linux or macOS)                                                                                                                                                                      | `protobuf-conformance`         |
| Validators' differential | `node tools/protovalidate-differential.mjs oracle\|typescript\|csharp\|rust`                                       | a side's violations that differ from protovalidate-es's                                                                                                                                                                                                                              | `protovalidate-differential`   |
| Coverage                 | `node tools/coverage-report.mjs <report> --under <src> --floor <side>`                                             | a side under its floor in `tools/coverage-floors.json` ([Coverage](#coverage))                                                                                                                                                                                                       | `typescript`, `dotnet`, `rust` |
| Accessibility            | `node site/deploy.mjs --assemble`, then `node tools/check-a11y.mjs --serve site/out …`                             | a WCAG 2.2 AA violation on the page, the privacy policy, the not-found page or the demo ([The page](building.md#layout-and-accessibility))                                                                                                                                           | `typescript`                   |
| The page's layout        | `node layout.mjs`, from `site/`                                                                                    | the top bar, the widths, the targets, the menu or the contents' parts off their layout                                                                                                                                                                                               | `site`                         |

Each tool of `tools/` opens with a comment that says exactly what it holds, its options and what it does
not reach. Read it there when one refuses something you did not expect.

A few things to know:

- `check-format.mjs`, `check-a11y.mjs` and the tools that run beadc need `yarn install` done in
  `implementations/typescript` or `builder`.
- `check-validations.mjs`, `check-transcoding.mjs` and `check-twins.mjs` take `--write` to bring their
  files up to date.
- `check-versions.mjs` without `--python` skips the floor of the last release's schemas and says so. CI
  holds it.
- The tools' own tests skip those that need Chromium or a Python with jsonschema when there is none.
  `BEAD_A11Y_REQUIRED=1` and `BEAD_PYTHON_REQUIRED=1` make them fail instead, as CI does.
- `node tools/caches.mjs --min 500M` lists the large ignored folders of the clone and its worktrees, when
  the disk fills up. It deletes nothing.
- `node tools/probe-tree.mjs <folder>` makes a clone to probe a change in, outside the repository. Run
  again, it puts the files back as the repository has them and keeps the builds. `--remove` deletes it,
  and leaves the `node_modules` it links to in place.

### Before a push

1. Run `node tools/ci-scope.mjs --local`. It prints the commands CI would run for what your branch
   changes, compared with `origin/develop`, each with the folder to run it from. A new file counts for
   some checks only once git tracks it, so `git add -N <file>` first.
2. Run them in that order, or let the tool do it with `--run`, which stops at the first failure. `--quiet`
   prints a line per command, and the end of the output of one that fails. `--gates` leaves out the whole
   test suites, for a branch that leaves them to CI.
3. Push, then [follow the run](#a-ci-run-followed-by-its-id).

A merge into `develop` and a release run everything: `node tools/ci-scope.mjs --local --all`. To see why a
file reaches a job, ask `node tools/ci-scope.mjs --explain <path>`.

## CI

[`ci.yml`](../.github/workflows/ci.yml) runs only what a change reaches, on a feature branch and on a
pull request into `develop`. The table of paths is in `tools/ci-scope.mjs`, and a path no rule names
reaches everything. On `develop`, `main`, a release or a hotfix branch, and by hand, every job runs.

| Job                                                                | What it does                                                                                                                                                   |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scope`                                                            | Decides which jobs run                                                                                                                                         |
| `commits`                                                          | The checks of the table above that are quick, and the supply chain's scanners                                                                                  |
| `playwright`                                                       | Reads the Playwright version the browser jobs' image takes                                                                                                     |
| `spec`                                                             | Runs the generators, expects no difference, then `spec/check.py`                                                                                               |
| `typescript`, `typescript-apps`, `typescript-coverage`             | The TypeScript side on Node 26 and 24.9, then the demo, the extension and accessibility, then the coverage floor                                               |
| `dotnet`, `dotnet-format`                                          | The C# side with coverage, the interop with TypeScript both ways, and a page of another origin in Chromium                                                     |
| `rust`, `rust-windows`, `rust-lints`, `rust-coverage`, `rust-fuzz` | The Rust side: its build, its tests on Windows, clippy and the documentation, coverage, and the fuzz targets built                                             |
| `interop-rust`                                                     | The Rust client against each server, and each client against the Rust server                                                                                   |
| `mqtt`, `mqtt-rust`, `amqp`                                        | The cases, the adapters and the interop against a real broker, started for the run                                                                             |
| `builder`, `builder-image`                                         | beadc's tests on Linux and Windows, `beadc breaking` against the last release, and the image on amd64 and arm64                                                |
| `examples`                                                         | The guides' contracts; `examples/hello`: its copies and its halves, also with external messages, each client against every server, their stop and failed start |
| `init`                                                             | The projects `beadc init` writes, built and run in each language                                                                                               |
| `protobuf-conformance`, `protovalidate-differential`               | Each side's codecs and validators against the reference tools                                                                                                  |
| `site`                                                             | The page's layout, its check and its deploy's tests                                                                                                            |
| `ci-ok`                                                            | Passes when every job in scope passed. It is the one check to wait for                                                                                         |

If `scope` or `commits` fails, the run is cancelled, since the rest would have to run again anyway.

## Coverage

CI runs each side's tests under coverage and holds the result to the side's floor in
[`tools/coverage-floors.json`](../tools/coverage-floors.json). TypeScript and C# count lines and branches.
Rust counts lines and regions, because its stable compiler counts no branch.

`tools/coverage-report.mjs` reads each side's reports and prints what each file ran and the lines nothing
ran. With `--floor` it fails under the floor. A floor sits half a point under what was measured. It rises
with `--raise <side>`, and only a decision lowers it ([0006](decisions/0006-a-rule-has-its-gate.md)).

The same measures as CI's, on your machine:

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

When a CI run fails, its coverage reports stay among its artifacts for 14 days.

## The benches

Each side has a bench, and a release compares its own numbers with the last release's. No bench ever
blocks a merge.

### Comparing two versions

[`bench.yml`](../.github/workflows/bench.yml) does it on every push to a release or a hotfix branch that
changes what a bench measures. You can also start it by hand, with another `baseline`, the `sides` you
want, or a `filter` for one measure. Each side gets a runner of its own, which measures the newest `v*`
tag and the candidate in turn.

To do the same on your machine, run it alone on the machine, one side at a time:

```sh
git worktree add --detach ../bench-baseline v0.9.0
# Install the TypeScript dependencies in each tree's implementations/typescript.
node tools/bench-release.mjs typescript --tree ../bench-baseline --baseline-output baseline.json --output candidate.json
node tools/bench-compare.mjs baseline.json candidate.json --threshold 25%
```

A full comparison takes about two and a half hours for TypeScript or C#, and twenty minutes for Rust.
`--filter <id-or-name>` measures one thing, and `--transcoding` the JSON mapping alone (not on Rust).

`bench-release.mjs` starts five fresh processes a tree (`--processes`, five at least). Each does one
warm-up pass that is thrown away, then two recorded runs (`--runs`) of 3 seconds a phase (`--seconds`).
With `--tree`, it alternates the two checkouts in the order baseline, candidate, candidate, baseline, so
that neither always goes second.

### Reading a comparison

```sh
node tools/bench-compare.mjs baseline.json candidate.json --threshold 25%
node tools/bench-compare.mjs baseline.json candidate.json --threshold 25% --threshold call.p99=15% --threshold local.http.1024.call.p99=10%
```

A measure gets one of four verdicts:

- `ok`: the change is within the threshold.
- `regression`: the change is past the threshold in the wrong direction, and the processes' medians are
  unlikely to differ that way by chance (one-sided Mann-Whitney, p at most .05).
- `inconclusive`: past the threshold, but the samples do not settle it.
- `new`: the baseline has no such measure.

The change is the Hodges-Lehmann estimate: the median of every candidate over baseline ratio, minus one. A
threshold given for an ID wins over one for a name, then the default applies. A measure present only in the candidate appears as `new` until it has a
baseline. A threshold that names it takes effect once a baseline is available.

Read a `regression` or an `inconclusive` once, judge it, then fix it or explain it in the release's notes.
Never rerun until it goes away. With 112 measures a side, about one false alarm per side is expected, and
more in the slowest percentiles. On C#, the in-memory throughput settles in one of a few modes per process,
so it may flag with nothing changed. Eight processes or more settle it.

The exit code is 1 when there is a regression, which is advisory. It is 2 when the reports cannot be
compared: a report that is not valid, a measure of the baseline that is gone, or fewer than five processes
on a side when a threshold is asked for. On CI a regression is a warning on a green run, and only a
comparison refused or a measure that failed turns the job red.

### What is measured

| Layer          | Measure                                                             | Unit and scope                                                                                                                                         |
| -------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Envelope       | `codec.roundTrip`                                                   | ns per request written and read back, at 0 B, 1 KiB and 64 KiB                                                                                         |
| Payload        | `json.roundTrip`                                                    | ns per JSON string encoded and decoded, at the same sizes                                                                                              |
| Transcoding    | `transcoding.read.bead`, `transcoding.read.stock`                   | ns per body of `spec/transcoding.json`'s message of every kind of field read to its message's bytes, by Bead's mapping and by the stock library's JSON |
| Transcoding    | `transcoding.write.bead`, `transcoding.write.stock`                 | ns per message's bytes written to its body, by Bead's mapping and by the stock library's JSON                                                          |
| Service client | `serviceClient.largeContract`, `serviceClient.largeContract.memory` | ns and B per service client built from 200 text request descriptors over one unconnected client                                                        |
| Calls          | `call.p50`, `call.p95`, `call.p99`                                  | us per sequential JSON echo, at the same sizes, over HTTP, WebSocket and in memory                                                                     |
| Calls          | `call.throughput`                                                   | calls/s in batches of 32, over each transport and payload size                                                                                         |
| Calls          | `call.memory`                                                       | B/call over 2,000 sequential calls; the runtime's method below defines these bytes                                                                     |
| Exchanges      | `exchange.p50`, `exchange.p95`, `exchange.p99`                      | us per exchange in memory: a client and its connection drawn, one JSON echo, closed                                                                    |
| Exchanges      | `exchange.throughput`, `exchange.memory`                            | exchanges/s in batches of 32, and B/exchange over 2,000 sequential exchanges                                                                           |
| Notifications  | `notification.p50`, `notification.p95`, `notification.p99`          | us from the server's notify to its client's handler                                                                                                    |
| Notifications  | `notification.throughput`                                           | notifications/s received, including the final drain                                                                                                    |
| Large echo     | `transfer.echo`, `transfer.throughput`                              | ms per 20 MiB echo and MiB/s, counting both directions                                                                                                 |

The sizes are 0 B, 1 KiB and 64 KiB. TypeScript and C# measure all of it. Rust measures the envelope, the
transcoding, service client construction, and the calls and exchanges in memory. Rust omits the
allocation rows. Its
loopback layers are ahead.

Calls run twice: `local`, with client and server in one process, and `interop`, against the other
language's server in a child process. TypeScript calls C# there, and C# calls TypeScript. A few points
matter when you read the numbers:

- An exchange opens a connection, calls once and closes, as a gateway does for each HTTP request.
- The notification bench aims at one value a millisecond, with a window of 32. When a timer wakes late, it
  sends every value that is due. Its latency runs from just before the notify to the client's handler.
- Over a WebSocket the 20 MiB echo goes in transfer chunks. Over HTTP it goes in one envelope, since HTTP
  has no chunks, with both ends' limits raised to 32 MiB.
- Memory counts managed heap allocations in the whole process. The service client bench counts 2,000
  constructions. It builds the transport client and the contract outside the measurement. Native memory is not
  counted, nor is the other process in `interop`. C# reads `GC.GetTotalAllocatedBytes(true)`. Node uses
  `v8.GCProfiler`:
  `allocated = usedEnd - usedStart + sum(beforeGC.heapStatistics.usedHeapSize - afterGC.heapStatistics.usedHeapSize)`.
- Each codec warms up for 5,000 round trips, each payload size for 500 calls, and each large echo for one.

### The report's format

A bench run alone writes `bead-bench/1` with `--json`, and `bench-release.mjs` writes `bead-bench/2`. Both
name the `side`, the `environment` (machine, runtime versions, commit) and the `method`, then list the
`measures`. A measure's ID is `<scenario>.<transport>.<sizeBytes>.<name>`, with `none` as a codec's
transport. Its `direction` is `lower` for times and memory and `higher` for throughput. Version 2 adds the
runs of each process, the warm-ups thrown away and each process's median. Processes that differ in side,
environment, commit, method or measures are refused.

The Rust bench alone, from `implementations/rust`:

```sh
cargo run --release --locked --manifest-path benches/Cargo.toml -- --runs 3 --seconds 3 --json
```

With `-- --scale`, it measures what a message costs with 1, 1,000 and 10,000 connections held, and fails
when the cost at 10,000 is more than four times the cost at one.

## Fuzzing

Every side fuzzes the same ten parsers, guided by coverage: the envelope, the payload codecs, the HTTP
fields, the debug filter, the `JWT`, the WebSocket handshake and its frames, a broker's parcels, the
`proto` codecs and protobuf's JSON. The builder adds its blueprint reader. The Rust side adds two readers
of its MQTT 5 client, which the other sides leave to their libraries.

A parser may refuse its input the way it documents. Any other exception or panic is a finding, and so is
an input that takes more than a second or more memory than its bound. The comment at the top of
[`tools/fuzz.mjs`](../tools/fuzz.mjs) describes each target and each bound.

[`fuzz.yml`](../.github/workflows/fuzz.yml) runs every target ten minutes a week and uploads what it
finds. A pull request's CI only builds the targets.

TypeScript runs on Jazzer.js. C# runs on SharpFuzz with libFuzzer for Windows. Rust runs on cargo-fuzz, on
Linux or WSL, with the nightly `tools/fuzz.mjs` pins. Prepare them once, then again after a change to what
a target reads:

```sh
(cd implementations/typescript/tools/fuzz && yarn install)
(cd builder/tools/fuzz && yarn install)
node tools/fuzz.mjs fetch
node tools/fuzz.mjs seed
node tools/fuzz.mjs build typescript
node tools/fuzz.mjs build csharp
node tools/fuzz.mjs build rust        # on Linux or WSL
```

`build typescript` also needs `yarn install` done in `implementations/typescript` and `builder`. Then, ten
minutes of one target:

```sh
node tools/fuzz.mjs run typescript envelope -- -max_total_time=600
node tools/fuzz.mjs run csharp envelope -- -max_total_time=600
node tools/fuzz.mjs run rust envelope -- -max_total_time=600
```

`node tools/fuzz.mjs campaign <side> -- -max_total_time=600` runs all of a side's targets, one after the
other.

A finding is written in the target's `findings/` folder. Give it back to `run` to replay it, on any side
that has the target:

```sh
node tools/fuzz.mjs run csharp http-fields implementations/dotnet/tools/Bead.Fuzz/findings/http-fields/crash-<sha1>
node tools/fuzz.mjs run typescript http-fields implementations/dotnet/tools/Bead.Fuzz/findings/http-fields/crash-<sha1>
node tools/fuzz.mjs run csharp http-fields <finding> -- -minimize_crash=1 -runs=10000
```

Once it is fixed, the input becomes a test: a case of the side's envelope fuzz test, or of its parser's own
tests, written in hexadecimal.

## The workflows, by hand

Each workflow is a script an agent session runs. Its drafts and reports stay out of the
repository's files. A workflow that changes files leaves them in the working tree, unstaged:
staging, committing and every decision stay with the maintainer. Each one has a procedure a person
can follow in its place.

| Workflow                                                  | When                                                                 | What it produces                                                                  |
| --------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [`bead-tenth-man-round`](#bead-tenth-man-round)           | a change that reaches across the languages, before it is implemented | a design, its reasons and the Tenth Man's table; the decisions left open          |
| [`bead-implement-every-side`](#bead-implement-every-side) | a settled design, on its feature branch                              | the spec, each side and the integration, every gate run, the commits              |
| [`bead-adversarial-review`](#bead-adversarial-review)     | before a freeze: a release, a version of the spec or a companion     | findings by severity and a verdict; nothing in the repository changes             |
| [`bead-release-documents`](#bead-release-documents)       | on a release branch, after `prepare` and before the finish           | the documents as of the release, one commit                                       |
| [`bead-page-audit`](#bead-page-audit)                     | at each release, and whenever the page may have drifted              | the page's findings in both languages; with `apply`, the fixes and the build      |
| [`bead-onboarding-docs`](#bead-onboarding-docs)           | at each release, after the documents, before the finish              | the guides under [`guides/`](guides/), proven by a project outside the repository |
| [`bead-builder-design`](#bead-builder-design)             | the builder's design                                                 | a design document, its objections answered                                        |

### bead-tenth-man-round

The Tenth Man Rule ([CLAUDE.md](../CLAUDE.md#the-tenth-man-rule),
[0009](decisions/0009-conventional-commits-git-flow-and-the-tenth-man.md)) holds for every change
that reaches across the languages, and for every change to what every language's tests answer to:
the spec, its conformance files, their tooling and the shared gates. When the others agree, one
reviewer is bound to disagree.

The workflow drafts the change and has one dissenter argue against it. An objection is grave when it
shows a wrong result, a loss, a security flaw or a change of the public contract. A verifier reads
the proof of each grave one and runs its probe again; the revision checks the others as it answers
them. Each is accepted, accepted in part, refused with the passage its reason rests on, or not
checked. The revision is code: one patch per stage (`spec`, `typescript`, `csharp`, `rust`), built
and tested, beside a design, a shared part then one section per stage, and its reasons with the table
of objections. A small round, one behaviour with a few files on each side and no new record, has no
separate draft: the proposal is written whole once. `split` gives a dimension a dissenter of its own.
A dissenter that returns nothing is launched once more.

A revision that accepted a grave objection, or left one not checked, meets another round, with
`earlier`: its dissenter checks the earlier answers, then attacks the patches. Any other revision is
implemented.

By hand:

1. Write the proposal: what each side does today, by file and line, and where they differ; the
   standards in play, each named with its section; the change, as the spec's text, the conformance
   cases by file, name and unit, each side's change, the twin tests by name, the records, the rows
   of `docs/support.md` and the CHANGELOG's line.
2. Give it to a second person, who argues in writing that it is wrong: a standard misread, a peer
   or a deployment it breaks, what a platform does not allow, where the sides would still differ, a
   name, an order, a cost left out, a simpler design passed over. Each objection states its claim,
   its evidence and its remedy.
3. Answer each objection, after checking its claim: accepted, and the design changes; accepted in
   part; or refused, with its reason. Have a third person check a grave one. Write the change as code
   that passes its tests, and give that code to a dissenter again where a grave objection was accepted.
4. Write the table, Objection and Answer, under the record's `## The Tenth Man`. Decision 0009
   says which record keeps it; [Writing one](decisions/README.md#writing-one) says how a record is
   written.
5. Decide. What a standard or a decision already taken settles is settled; the rest is the
   maintainer's choice.

### bead-implement-every-side

The workflow implements a settled design in stages: the spec and its conformance first, then the
sides together, then an integration that runs every gate and the interop once over the settled
tree, and builds the commits.

By hand, on the design's feature branch:

1. The spec: its text, the generators (a generated file is never edited by hand), the ledgers by
   `python spec/check.py --write-units <unit…>` for each unit whose text the design moves, a new
   unit given its status, the record with its round, the rows of `docs/support.md`, the
   CHANGELOG's `[Unreleased]` and the counts of `spec/README.md`'s table. Then `python spec/check.py`, the format,
   the links and the versions.
2. Each side, in its own folder, with its tests. A test on one side has its twin on the others,
   named by the same sentence: `Underscored_sentence` in C#, `snake_case_sentence` in Rust. A part of
   the core, the manager or the HTTP server has its tests in the file named after it: those that go
   through the owner under the owner's describe, the others under the part's own. Run the tests of
   what changes while working, then the side's checks and its whole suite.
3. The integration: the generators again, with nothing more moving; every command
   `node tools/ci-scope.mjs --local` prints, in the order above, each side's coverage held to its
   floor and the brokers' suites among them; the interop both ways.
4. The commits, each a slice with a Conventional Commit subject, each one building and passing the
   fast gates. A feature branch may also leave the whole suites to CI: push it and follow its run.

### bead-adversarial-review

Before a freeze, the workflow reviews the scope it is given through several lenses: the spec read
as a standard; the wire and the calls; sessions, relays and transports; the conformance files and
the tests that play them; the companion `spec/debugging.md`. A second reader verifies each finding,
and one synthesis gives a verdict and the findings by severity. It changes nothing in the
repository.

By hand:

1. For each lens, one reviewer looks for what is wrong, missing or inconsistent, says what was
   looked at and found sound, and gives each finding its evidence (file and line, or a probe run and
   its output), a severity and a remedy. A blocker stops the version; a major ships only fixed or
   declared, as a row of the matrix or an open point; a minor is the rest.
2. A second reader puts each finding to the code and gives it a verdict, confirmed, in part or
   refuted, and its own severity. It reruns the proof of a blocker and a major, and of a minor only
   where reading cannot settle it. What does not reproduce is refuted.
3. One synthesis merges the duplicates, states whether the version can ship and under what
   conditions, and lists the work by severity.

### bead-release-documents

On a release branch, after `node tools/release.mjs prepare`, which lists it among what it owes by
hand, every document that states what holds and where Bead goes is brought to the release: the
records and their index, the spec and its companions, `docs/support.md`, the READMEs, `CLAUDE.md`
and the workflows' README. The CHANGELOG's released sections and what a generator writes stay as
they are.

By hand:

1. Find the documents in scope: those whose files changed since the last `v*` tag, those that cite
   a record, a section or a file that changed, and those that still state as ahead what the
   release's CHANGELOG section lists (search for `ahead`, `yet`, `until`, `will`, `planned`).
2. Rewrite each sentence that moves: what the release carries is stated as what holds, what only
   history explains leaves, and what is still ahead stays ahead, said plainly. Hold each changed
   sentence to the code.
3. The spec and its companions move in form alone. A change of a requirement's meaning, a MUST, a
   value, an order or a unit's scope, is not made here: it needs its own Tenth Man round.
4. Records may be merged, split or renamed where that reads clearer. A number names its decision
   for good: no record is renumbered, and a merged record keeps a short file that names its
   successor. Move every citation of a moved record, then update the index, its "Where Bead goes"
   and "The next decision is" line.
5. Add one CHANGELOG line under the release's Changed, run the gates, and commit
   `docs: the documents as of X.Y.Z`.
6. Hold the page to the release, as the next workflow does, with its fixes applied.

### bead-page-audit

The workflow holds every claim of the page beadproto.dev serves to the repository, in English and
in French, section by section, and with `apply` writes the fixes and rebuilds the page.

By hand:

1. For each `<section id>` of `site/src/content.en.html` and `site/src/content.fr.html` (the same
   ids in both), with `site/src/data.mjs`, `site/src/snippets/` and the diagrams' sources, check
   each claim against the repository: the spec, the conformance files, `docs/support.md`, the
   records, the READMEs, the CHANGELOG and the code. A `{{fact of="…"}}` placeholder holds by
   construction; the words around it do not.
2. Note each finding with its lines in both files, what holds and where, and its kind: false,
   stale, misleading, missing, the French apart from the English, a typo, or prose that is not
   plain. A second reader confirms or refutes each.
3. Write each fix in both languages, render the diagrams whose source moved, rebuild and check
   the page, and look at it in both themes, on a desktop and a phone
   ([The page, rebuilt and deployed](#the-page-rebuilt-and-deployed)).

### bead-onboarding-docs

The workflow writes or refreshes the guides under [`guides/`](guides/) for teams that adopt Bead
outside its repository.

By hand:

1. Gather the facts the guides state, each with its file and line: the builder's README,
   `examples/hello`, `tools/hello-pairs.mjs`, the goldens, the implementations' READMEs and
   `docs/support.md`.
2. From those facts alone, build the guides' scenario as a team would, in a folder outside the
   repository, and run it: a valid and an invalid request, the command's round trip, the paced
   subscription. The runtimes come from the release's files as [Installing Bead](guides/installing.md)
   takes them, packed from the release branch while the release is not yet published, and beadc's image
   is built from the branch under the release's tag. Correct each fact the run disproves.
3. Write the guides from that project, its snippets copied from its files. They name the release
   the branch makes and no earlier one, and they say plainly what is not published.
4. Hold each claim and snippet to the facts and the project, then run the links, the format and,
   where a guide cites a test, the citations.

### bead-builder-design

The workflow designs the builder by three angles (the front end on descriptors, the intermediate
model and its conformance, the developer's experience), one synthesis and a Tenth Man. It then writes
a design document with every objection answered, the decisions left open and what is out of scope.
The document is kept outside the repository, and its round of objections is in
[0022](decisions/0022-a-proto-becomes-one-checked-blueprint-and-each-language-is-generated-from-it.md).
A redesign of the builder by hand is a full Tenth Man round, with three drafts in place of one.

## Everyday chores

### A feature branch

A change starts on a `feature/*` branch from `develop`. Its CHANGELOG line goes under `[Unreleased]`, in
the commit that makes it.

```sh
git flow feature start <name>          # feature/<name>, from develop
git push -u origin feature/<name>
```

### Comments

A comment gives a reason, a trap or an invariant, and stays plain. One that a reader must not miss opens
with a tag after its marker, as the
[Better Comments](https://marketplace.visualstudio.com/items?itemName=aaron-bond.better-comments) extension
shows them:

- `!` for a trap, or an invariant that breaks something when it changes;
- `?` for an open question;
- `TODO` for work to do beside the code;
- `*` for the key point of a block.

Doc comments carry no tag.

### A CI run, followed by its id

```sh
gh run list --workflow ci.yml --branch feature/<name> --limit 1
gh run watch <id> --exit-status
gh run view <id> --log-failed
```

Read each run to its end. If a run was cancelled, look first at `scope` and `commits`. If a failure looks
like a flake, run the same tree again with `gh workflow run ci.yml --ref <branch>`, and investigate when it
comes back. `gh run rerun <id>` repeats a cancelled run on the same commit. A new Semgrep rule can fail a
commit that did not change. That is a finding too.

### A feature branch, finished

```sh
node tools/flow.mjs finish feature/<name> --dry-run
node tools/flow.mjs finish feature/<name>
node tools/flow.mjs finish feature/<name> --local
```

Once CI has passed on the branch, `tools/flow.mjs` merges it into `develop` with `--no-ff`, pushes
`develop` and waits for CI's run of the merge. If that run passes, it deletes the branch on `origin`, its
worktree and the local branch. If it fails, it names the failed jobs and deletes nothing.

Run it from a clone on `develop`, or name the clone with `--repo`, and never from inside the worktree it
would remove. It checks everything first: that both branches are clean and in step with `origin`, that CI
passed on the branch's head, and that the merge has no conflict. `--dry-run` stops after those checks and
says what it would do. It never pushes `main` or a tag, and refuses a release or a hotfix.

If there is a conflict, merge `develop` into the feature branch, resolve it there, push, and finish again
once CI passes.

`--local` finishes without GitHub. It merges `develop` into the branch in its worktree, runs
`tools/ci-scope.mjs --run` there, merges the branch into `develop`, then deletes the worktree and the local
branch. A conflict or a failed check stops it before the merge. Push `develop` afterwards, follow its run,
and delete the branch on `origin` once it passes.

### A twin owed

`tools/check-twins.mjs` fails on a TypeScript or C# test with no Rust twin under its title's key.
Add the Rust twin under the same sentence, or record why there is none:

```sh
node tools/check-twins.mjs --write
```

`--write` adds a `pending` row to `tools/twins.tsv` for each new test and drops each row whose test
is now twinned. A `pending` row fails until it is classified: replace `pending` with `retitled` (a
twin under another sentence), `held` (a twin the key does not reach), `ahead` (a row of
`docs/support.md`) or `native` (the platform's or the tool's own), and its `-` with the reason that
names the twin, the row or the platform.

### A unit of the spec, acknowledged

`spec/check.py` keeps the sha256 of every unit's text in `spec/units.txt`,
`spec/debugging-units.txt` and `spec/transcoding-units.txt`, and fails when a text moves. Once the
change to a unit is meant, and what plays it still holds, acknowledge it by name:

```sh
python spec/check.py --write-units 15.7 debugging:4.2 transcoding:5.2
```

It writes the hashes of the units named and of no other, follows a renumbered unit, and prints what
plays each. A new unit gets the status `?`, which fails until its author replaces it with `cited`
or a reason the ledger's header lists. A change of a unit's meaning is a Tenth Man change.

### A row of a table

Three other tables are kept by hand beside their gates. `tools/names.tsv` places each public name
the sides spell apart (`node tools/check-names.mjs`); `tools/durations.tsv` places each surface
member that takes a duration (`node tools/check-durations.mjs`); `tools/a11y-exceptions.json` holds
each accessibility exception, its rule, its selector and its reason. Each tool's header gives its
row's form.

### A dependency update

Dependabot ([`dependabot.yml`](../.github/dependabot.yml)) opens grouped pull requests against `develop`
every week, and CI judges each one. A release waits before it is proposed: three days for a patch, a week
for a minor, two weeks for a major. Security updates do not wait. Each Yarn project also refuses at install
a version younger than three days, by its `npmMinimalAgeGate`.

A few pins move by hand, and `dependabot.yml` names each with its reason: beadc's image digests, the
`typescript` alias of the example, Google.Protobuf with protobuf's Python library, the conformance runner
and protoc, the Rust toolchain, and a .NET major. Such an update lands like any change, on a
`feature/deps-…` branch with one `build(deps): …` commit each.

`builder/` and `implementations/typescript` share their tools and `@bufbuild/protobuf`, at the same versions:
an upgrade moves both `package.json` and both lockfiles in one change. A new protoc moves
`builder/protoc.json` whole, its version, its Google.Protobuf and its sums, and the C# goldens are written
again. A new Buffa moves `builder/protoc-gen-buffa.json` and the Rust workspace's requirement together, and
the Rust goldens.

### A breaking change to a contract

CI runs `beadc breaking` on the interop's blueprint and on `examples/hello`, against the last release. A
change that is meant to break gets its waiver on that line of `ci.yml`, `--except <RULE>@<subject>`, for its
one subject. The release that carries the change takes the waiver out. If a branch behind that release fails
on such a waiver, merge `develop` into it.

### Platform drift

[`drift.yml`](../.github/workflows/drift.yml) runs every Thursday at 09:43 UTC and by hand. It
runs the suites on the latest .NET 10 SDK and runtime patch, Node 26.x and 24.x, and Rust stable.
Read its results under **Actions → Platform drift**. Each job names its platform; its log and the
run's summary give the versions used. A red job means a suite or a check fails on that platform,
or its setup fails; read the failed step before attributing it to the patch. The workflow's failure
notice is the alert. The run gates no merge and stays outside `CI ok`.

A team runs the suites in an environment with the runtime it ships. Use a disposable checkout.
For C#, give that environment the intended .NET 10 runtime patch and an SDK that builds the side.
Set the checkout's `global.json` SDK entry to that SDK, keeping `test.runner` as
`Microsoft.Testing.Platform`. Install the TypeScript dependencies below first: the C# suite starts
its interop server. From `implementations/dotnet`:

```sh
dotnet --info
dotnet build Bead.slnx
dotnet test --solution Bead.slnx --filter-not-trait "server=Rust"
```

For TypeScript, select the Node version the application runs. From `implementations/typescript`:

```sh
node --version
node .yarn/releases/yarn-4.18.1.cjs install --immutable
(cd ../../builder && node .yarn/releases/yarn-4.18.1.cjs install --immutable)
node .yarn/releases/yarn-4.18.1.cjs check
node .yarn/releases/yarn-4.18.1.cjs test --grep-invert "the (C#|Rust) server of the interop service"
```

For Rust, replace `stable` with the toolchain used to build the shipped binary. From
`implementations/rust`:

```sh
export RUSTUP_TOOLCHAIN=stable
rustc --version
cargo test --workspace --all-features --locked
cargo clippy --workspace --all-targets --all-features --locked
```

These commands keep the dependency locks fixed. Rust's denied warnings and lints make a lint
introduced by stable fail the clippy step. Broker cases skip without a broker; the
[interop's instructions](building.md#the-interop) give the fuller run.

Bead's Kestrel limits live in
[`HttpTransportServer.cs`](../implementations/dotnet/src/Bead.Transport.Http/HttpTransportServer.cs)
and
[`WebSocketTransportServer.cs`](../implementations/dotnet/src/Bead.Transport.WebSockets/WebSocketTransportServer.cs),
in their `ConfigureKestrel` blocks. The TypeScript counterparts are
[`http-transport-server.ts`](../implementations/typescript/src/http/http-transport-server.ts)
and
[`websocket-transport-server.ts`](../implementations/typescript/src/websocket/websocket-transport-server.ts),
with Node's head and socket bounds in
[`server-bounds.ts`](../implementations/typescript/src/transport/server-bounds.ts). Rust's
server settings live in
[`http/transport_server.rs`](../implementations/rust/crates/bead/src/http/transport_server.rs) and
[`websocket/transport_server.rs`](../implementations/rust/crates/bead/src/websocket/transport_server.rs), with hyper's
HTTP/1.1 and HTTP/2 builders in
[`http/wire.rs`](../implementations/rust/crates/bead/src/http/wire.rs).

Take a security patch even when it breaks a test. Read the failing test and its row of
[`docs/support.md`](support.md#differences); rows of kind `platform` say which behaviour belongs
to the platform. Patch Bead's settings where needed. A platform's own compatibility mechanism,
such as .NET's `AppContext` switches, belongs to that platform's documentation. It is no Bead
setting, and any use follows the platform's documented scope and security consequences.

### The page, rebuilt and deployed

After a change to the wire or to what the page states, change both languages alike, then, from
`site/` ([The page](building.md#the-page)):

```sh
yarn install --immutable
node render.mjs --chromium <chrome> --fonts src/fonts   # the diagrams whose source moved
node icons.mjs --chromium <chrome>                      # only when the mark moved
node build.mjs
node check.mjs
node layout.mjs --chromium <chrome>
```

Look at the page in both themes, on a desktop and a phone, and commit `site/dist/` with its
sources. The deploy ships a commit that is on `origin`, from a clean tree, by the maintainer's own
login:

```sh
yarn wrangler login                 # once
node deploy.mjs --assemble          # out/ alone, a trial
node deploy.mjs
node ../tools/check-a11y.mjs https://beadproto.dev/ "https://beadproto.dev/?lng=fr" https://beadproto.dev/playground/
```

## The release

A release moves every version in one commit, on a `release/*` branch, or a `hotfix/*` branch from `main`. CI
runs every job on that commit before any tag exists.

While the product's major is 0, a release that breaks what someone calls, reads or builds moves the minor,
and a release of fixes alone moves the patch. A document whose files changed moves too, the spec or a
companion. It moves its minor when an implementation has to change to keep passing, when a conformance
file, a top-level key or a schema property was added, or when a file holds what the last release's schemas
refuse. It moves its patch otherwise ([0008](decisions/0008-three-version-axes-and-names-qualified-by-their-owner.md)).

These are the commands, for a release that moves the spec's minor. The steps below explain them.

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

1. **Review.** Before a freeze, have the release [reviewed](#bead-adversarial-review). A blocker stops the
   version.
2. **Start** from `develop`: `git flow release start X.Y.Z`.
3. **Move the image's pins by hand**, each to its tag's current digest. In `builder/Dockerfile`: the
   Dockerfile frontend, `BASE_DIGEST` and `DEBUG_DIGEST`, with `NODE_VERSION` set to the Node that base
   holds. In `ci.yml`: shellcheck's image. In `image.yml`: buildx's version, and BuildKit's image by its
   version and digest, to those GitHub's runners hold.
4. **Prepare.**

   ```sh
   node tools/release.mjs prepare [--spec <move>] [--debugging <move>] [--transcoding <move>] --python .venv/bin/python --dry-run
   node tools/release.mjs prepare [--spec <move>] [--debugging <move>] [--transcoding <move>] --python .venv/bin/python
   ```

   A move is `patch`, `minor`, `major`, `same` or `x.y.z`. The tool moves every version, the C# public
   surface files, and the CHANGELOG's date and link. It runs the generators and the page's build, checks
   the result, and lists what you still owe by hand.

5. **Publish the branch.** `git add -A && git commit -m "chore(release): X.Y.Z"`, then
   `git flow release publish X.Y.Z`. CI and the benches run on it.
6. **Do what prepare listed**, on the release branch:
   - the CHANGELOG's line for each document's new version and its tag;
   - each gate of [0006](decisions/0006-a-rule-has-its-gate.md)'s "Gates owed" that names the release,
     moved to that record's table;
   - the documents brought to the release ([bead-release-documents](#bead-release-documents)), then the
     page ([bead-page-audit](#bead-page-audit)) and the guides
     ([bead-onboarding-docs](#bead-onboarding-docs));
   - the run of `bench.yml` on the branch, [read](#reading-a-comparison). Each side's comparison is in the
     run's summary and its reports in the artifact `bench-<side>`:
     `gh run list --workflow bench.yml --branch release/X.Y.Z --limit 1`;
   - the last run of `fuzz.yml`, its findings read, each a case of its side's tests:
     `gh run list --workflow fuzz.yml --limit 1`.

   This is also the time to raise a coverage floor. A fix made on the branch gets its line under `[X.Y.Z]`.

7. **Prepare again, right before the finish**, without naming a document's move. It dates the release
   again, regenerates and checks. Commit `chore(release): X.Y.Z, dated` if something changed, and wait for
   `ci-ok` on the branch.
8. **Finish, on the maintainer's word.** `git flow release finish --keepremote X.Y.Z`, without `-p`. It
   merges into `main`, tags `vX.Y.Z` and merges back into `develop`.
9. **Tag the documents.** `node tools/release.mjs tag` tags each document whose version has no tag yet, and
   checks `main` as its run will. It may do two things more. It takes out of `ci.yml` the `beadc breaking`
   waivers this release makes moot, and prints the commit that keeps that. It also reports an entry the
   merge back filed under the released version, which you move back under `[Unreleased]` in a commit on
   `develop`.
10. **Push, on the maintainer's word.** The one line `tag` prints:
    `git push --atomic origin main develop vX.Y.Z <document tags> :release/X.Y.Z`. Follow the runs of
    `main` and `develop`.
11. **Check the image.** The tag starts [`image.yml`](../.github/workflows/image.yml), which builds beadc's
    image, publishes it under the version, attests and signs it, verifies it with the block of the
    builder's README, and prints its digest
    ([0055](decisions/0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md)).
    If it failed after it pushed the index, use `gh run rerun <run> --failed`, since a new dispatch refuses
    a version the registry already holds.
12. **Check the libraries.** The tag also starts [`packages.yml`](../.github/workflows/packages.yml), which
    packs the TypeScript tarball and the eight C# packages, checks their versions, writes `SHA256SUMS`,
    attests everything and attaches it to the tag's GitHub release
    ([0061](decisions/0061-the-libraries-are-attached-to-each-github-release-summed-and-attested-and-rust-is-taken-by-its-tag.md)).
    Rust uploads nothing, since Cargo takes the tag. Check the nine archives, the manifest and their
    attestations yourself, [as a team would](guides/installing.md#check-the-releases-archives). A rerun
    replaces the attachments and their sums, so check again after one.
13. **Write the release's note.** GitHub's generated notes are a list of pull requests, which tells a reader
    little. Replace them with a short text for someone who uses Bead: what changes for them, what they must
    adapt, how to install, and a link to the CHANGELOG for the rest. Read it over before it goes up:
    `gh release edit vX.Y.Z --notes-file <file>`.

GitHub starts no run when more than three tags are pushed at once. In that case, dispatch the image and the
packages on the tag, as the commands above show. For the packages, the run's ref and its `tag` input must
name the same tag.

To try the packing without publishing, run `yarn pack --out <path>.tgz` in `implementations/typescript` and
`dotnet pack Bead.slnx -c Release --output <folder> -p:RestoreLockedMode=true` in `implementations/dotnet`.

A hotfix starts from `main` with `git flow hotfix start X.Y.Z` and follows the same steps. There, `prepare`
takes every `beadc breaking` waiver out of `ci.yml`, since the release on `main` already made them moot.
