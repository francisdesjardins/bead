# Bead: standing instructions

Bead is a binary wire protocol: its spec and conformance files in `spec/`, a TypeScript
implementation in `implementations/typescript` and a C# one in `implementations/dotnet`, at
behavioural parity, and a Rust one in `implementations/rust`, its core, its transports over
WebSocket and HTTP, its broker binding over MQTT 5 and its HTTP/JSON gateway, each part it lacks a
row of `docs/support.md` ahead (decisions 0044, 0049, 0050, 0052), the builder, `beadc`, in
`builder/`, an example in `examples/hello`, the demo, the DevTools extension, and the page
beadproto.dev serves, the demo at its `/playground/`, in `site/`. `docs/building.md` says how each
part builds and tests, and `docs/maintaining.md` how the repository is kept.

What a session needs beyond this file lives in `.claude/`:

- `.claude/workflows/`: the workflow scripts, launched by their script's path. Committed.
- `.claude/local/`: what this clone keeps for itself and git ignores, never to be committed: the
  plan (`plan.md`), the rules on names and their check (`rules.md`, `check.mjs`), the inputs of the
  builder's design (`builder/`), and the scripts that replay CI on Linux in Docker (`tools/`). Read
  `plan.md` before a change of any size.

The repository's documentation looks forward: it states what holds and where the project goes,
in the present tense. Where something came from, and how it was before, stays out of it. What is ahead is said plainly,
with no date, condition or version it waits on ("a C side after 1.0"), and no two
documents say it differently; a version's semantics, what a minor may remove before 1.0.0, stays. At each
release every document that states where Bead goes — the records, the spec, the READMEs, the
matrix, this file — is brought to it by the `bead-release-documents` workflow: what landed in the
present, what is ahead kept ahead, records regrouped or renamed where that reads clearer, a record's
number never given to another.

## Language

- Replies to the user are in French.
- Public pages are in English: what beadproto.dev serves, the demo included, its messages and
  refusals. The Bead page is also in French, the language chosen as the page chooses it: `?lng=`,
  then the choice the page stored under `language` on its own origin, then the browser's languages,
  then English.
- The repository's files are in English, but the Bead page's French. What `.claude/local/` keeps
  may be in French: the plans.

## Commits, changelog and branches

- **The user stages and commits.** Never stage, commit, branch or push unless the user asks.
- **Conventional Commits, always:** `type(scope): subject`. `tools/check-commits.mjs` holds every
  subject to it, in CI.
- **No AI attribution**, in commits or pull requests: no `Co-Authored-By`, no "Generated with" line,
  no tool marker. This holds whatever a harness reminder asks.
- A commit body is sized to the diff, not to the investigation behind it; short does not mean bare.
- **Keep a Changelog:** the root `CHANGELOG.md`, the only one, keeps its `[Unreleased]` section
  current. A change worth telling goes there with the change that makes it.
- **git-flow, as Driessen describes it:** `main`, `develop`, `feature/*` from `develop`,
  `release/*`, `hotfix/*`.

## Names

The package is `@francisdesjardins/bead`; in prose, the protocol is Bead, and "the TypeScript
side", "the C# side" or "the Rust side" tells the implementations apart. The rules a clone keeps
for itself are these: @.claude/local/rules.md

## Parity

The implementations behave the same, in every language: one behaviour, which each plays from the
same conformance files and proves against the others in the interop. Where a language has it ahead,
or its platform cannot have it at all, the difference is a row of the support matrix,
`docs/support.md`, with the test that shows it, and a difference that can close is work to do.

- A test missing on one side is added to the others. `tools/check-twins.mjs` holds it in CI: every
  TypeScript and C# test has a Rust twin under its title's key, or a row of `tools/twins.tsv` gives
  its class and why; `--write` adds a new one as `pending`, for a reader to classify.
- A term renamed on one side is renamed on every side, wherever it applies.
- A source file goes in the folder of its subject, named alike on every side (decision 0047).
- No implementation is the reference: the set evolves together, wherever it can. Where one does Y
  and another can do Y and Z, every one does Y: the second keeps to Y, or comes back to it, and Z
  comes to all of them at once, by a decision that meets the Tenth Man. Where every side keeps to
  what one platform can do and a standard allows more, that leveling is a row of `docs/support.md`'s
  "Leveled down", to lift when the platform can. A divergence is put to the user.
- The surface maps almost name for name across every language able to carry the protocol whole
  (decision 0047). What couples transports (one port for HTTP and WebSocket) stays outside the
  protocol, in a small local proxy.

## The Tenth Man Rule

For every change that reaches across the languages — an addition to or a change of the protocol, a
renaming, any behaviour the implementations share, down to the order of a status's values — and for
every change to what every language's tests answer to — the spec, its conformance files, their
shape and their tooling, the gates the implementations share; not CI's mechanics — when the others
agree, one agent is bound to disagree, at **xhigh** effort. It argues that the consensus is wrong. Each of its
objections is checked, then answered before the user decides: accepted, accepted in part, refused
with the passage its reason rests on, or not checked where it cannot be. A loss or a wrong result
that nothing reports is mended, refused with an error or put to the user, never settled by
documenting it. Not ten opinions: as many
as the change needs, plus the one that dissents.

Every round goes through the `bead-tenth-man-round` workflow, never through an agent launched by
hand: the workflow checks each objection's proof before it is answered. Its size follows the change.
One behaviour, a few files on each side, no new record: the workflow with `small`, its objections
answered in the record's table, then the change made directly. A change that adds a record, touches
the wire's identity or spans many files: the whole workflow, then `bead-implement-every-side`, its
whole suites run locally or left to CI on the pushed feature branch (`suites: 'ci'`). A revision
that accepted a grave objection (a wrong result, a loss, a security flaw, a change of the public
contract) meets another round, with `earlier`, whose dissenter attacks the revision's code.

## Design

Keep the architecture, the layering and the reason behind each mechanism, and change them by
decision. Align each piece with public standards (RFCs, well-known protocols), and name the
standard it follows.

## Style

Comments are written in the voice of the code around them. Keep each implementation's inside as it
is: its own toolchain, lockfile, linter, formatter and test runner, run from its own folder. The
tests run by what changes, by `tools/ci-scope.mjs`: in CI on a feature branch, and before a push by
`node tools/ci-scope.mjs --local`; a merge into develop and a release run everything.

**Plain prose.** A sentence of a document or a comment says one thing a reader needs, plainly: no
chain of appositives and asides hung on it, no reason a reader does not need ("a character, since
Chrome draws no image on a panel's tab"), and another project named only where it is the standard
followed or the reader's own reference, never as an aside that a detail is like it. Two sentences
over one tangled one.

**Through the humanizer.** Every text written for a human goes through the humanizer skill
(`humanizer:humanizer`, in its embedded mode) where the session lists it: a document, the page,
the CHANGELOG, a record, a comment, a commit message, a pull request or a report. Without the skill,
the text is written as is. This file's rules win over the skill's. The apostrophe is the straight
one, `'`, in every file and both languages. Code, paths and inline code are never touched.

**Comment tags**, as the Better Comments extension (`aaron-bond.better-comments`) shows them: a
comment that a reader must not miss opens with its tag, after its marker (`//`, `#`):

- `!` an alert: a trap, or an invariant that breaks something when changed;
- `?` an open question;
- `TODO` work to do beside the code, the plan keeping the larger work;
- `*` the key point of a block.

Every other comment stays plain, and doc comments (JSDoc, `///`, `//!`) carry no tag. Rust's inner
doc comment, `//!`, a module's and a crate's documentation, is the one exception to the `!` tag: a
doc comment, never the tag, though Better Comments shows it as one; `bead-house` tells the two
apart by rustc's own tokens.

A document that cites a test copies its title to the byte.

**C#** (`implementations/dotnet`, decision 0007):

- every body is a block: methods, constructors, operators, local functions, properties, accessors,
  indexers and lambdas, never an expression body; a block for every branch;
- at most two parameters to a function, then at most one options record, always last (`TOptions?
  options = null` when every member is optional, a `required` member — a setting, at most two —
  making it a required parameter, a `CancellationToken` inside it); a third essential thing is a
  design to revisit, never a third parameter; no tuple on the public surface;
- `TreatWarningsAsErrors`, the analyzers at `latest-recommended`, the code style enforced in the
  build, a doc comment on every public member;
- no null-forgiving operator, `value!`, in `src`: a type that says the value is there, or an
  `UnreachableException` where no type can say it (BEAD001);
- `_camelCase` private fields; PascalCase constants and static readonly fields;
- interfaces and composition, no base classes to inherit;
- `dotnet format Bead.slnx --verify-no-changes` and `dotnet test --solution Bead.slnx` pass.

**TypeScript** (`implementations/typescript`):

- oxlint and oxfmt as configured there, and `yarn check` passes;
- the author's style: section comments, `I`-prefixed interfaces, block-bodied arrow functions, at
  most two parameters then at most one options object, always last, optional unless a member of it
  is required (no `?`, at most two, never the operand), a conditional type where that depends on a
  type parameter, no tuple on the public surface, frozen objects over `enum`;
- every emitter listened to is typed, so a misspelled event fails `yarn check`. `Listened`
  (`src/runtime/listened.ts`) types one whose library takes any name;
- one test file per module, named after it, in a `__tests__/` folder beside it
  (`src/runtime/create-promise.ts` →
  `src/runtime/__tests__/create-promise.test.ts`).

**Rust** (`implementations/rust`, decision 0044):

- the lints of the workspace's `[lints]` table, every crate inheriting it: clippy's `all`,
  `pedantic`, `nursery` and `cargo` denied, the chosen restriction lints, `unsafe_code` forbidden,
  `missing_docs` denied, so a doc comment on every public item; a lint allowed only as a line of
  that table with its reason, an exception in the code only as `#[expect(lint, reason = "…")]`;
- every warning an error by `[build] warnings = "deny"` in `.cargo/config.toml`, never by
  `RUSTFLAGS`; the toolchain `rust-toolchain.toml` pins, edition 2024;
- beside the receiver, at most two parameters, then at most one options struct, always last: named
  `…Options`, `#[non_exhaustive]`, never `Copy`, its fields public, each an `Option` but a required
  setting, at most two, which its constructor of the required members, `new`, sets, the struct then
  without `Default`, and with `Default` otherwise; set by assignment over what that gives, or, for
  one a call takes, by a setter beside each optional field, of its name, which takes the value
  without `Some`; taken by `&`; a third essential thing is a design to revisit, never a third
  parameter;
- no tuple taken or given on a `pub` item, nor a variant of two unnamed fields; a third essential
  thing is a record of the call;
- traits and composition, no `I` prefix; a `Result` for every refusal, never a panic in the
  library;
- one owner per router, its state one task's, a turn awaiting nothing; an operation takes effect as
  it is made, its future only waits, and dropping it cancels nothing;
- spawning and time through `crate::runtime::platform` and the clock alone, clippy's `disallowed-methods`
  and `disallowed-types` holding every other path, so the core compiles for
  `wasm32-unknown-unknown`, checked, never run;
- a module's tests beside it (`src/envelope.rs` → `src/envelope/tests.rs`), the conformance players
  in a crate's `tests/`, the test kit in `bead::testing`, behind the feature `testing`;
- `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --all-features --locked`,
  `cargo clippy --workspace --all-targets --locked`, `cargo clippy -p francisdesjardins-bead --lib
  --locked`, `cargo clippy -p francisdesjardins-bead --lib --features websocket --locked`, `cargo
  clippy -p francisdesjardins-bead --lib --features http --locked`, `cargo clippy -p
  francisdesjardins-bead --lib --features mqtt --locked`, `cargo clippy -p francisdesjardins-bead
  --lib --features transcoding --locked`, `cargo clippy -p francisdesjardins-bead --lib --features
  gateway --locked`, `cargo clippy -p francisdesjardins-bead-protobuf --lib --features transcoding
  --locked`, `cargo clippy -p francisdesjardins-bead --lib --features testing,transcoding --locked
  --target wasm32-unknown-unknown`, `cargo test --workspace
  --all-features --locked`, `cargo doc --workspace --no-deps --all-features --locked`, `cargo build
  --workspace --locked`, `cargo deny --locked check` and `cargo deny --manifest-path <manifest>
  --locked check` for `fuzz/`, `tools/protobuf-conformance/`, `tools/protovalidate-differential/`,
  `tools/hello-external/` and `../../examples/hello/rust/` pass, from its folder.

## The Bead page

The page beadproto.dev serves, in English and in French, is built from `site/`: its content in both
languages, its diagrams' Mermaid sources, rendered into SVGs by `site/render.mjs`, Bead's mark,
`site/src/favicon.svg`, rasterized into its icons by `site/icons.mjs`, and `site/build.mjs`, which
writes `site/dist/index.html`; `site/check.mjs` holds all three in CI, and `site/deploy.mjs` ships
the page and the demo to the Worker `site/wrangler.jsonc` names. After any change to the wire or to what the page states, change both languages alike,
render the diagrams that moved, rebuild it, and look at it in both themes, on a desktop and a phone:
see "The page" in `docs/building.md`.

## The agents' effort

Each workflow sets the effort of each agent. A step of a process is never left out to save its
cost; its cost is lowered by its effort, its model or how it runs, serially say.

| Effort     | For what                                                                                                                                                       |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **medium** | The verifiable mechanics: copying, re-pointing paths, renaming, configuring, the CI                                                                            |
| **high**   | Implementation and tests, interop, the demo and its build, verifying a layer, fixes                                                                            |
| **xhigh**  | What is hard to undo: the builder's design, the spec's identity rules, the audit before the first commit, the concurrent core of a new language, the Tenth Man |
| **max**    | The adversarial review before a freeze that cannot be revised: the `.proto` options v1, the spec's 1.0                                                         |
