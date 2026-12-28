# 0061 — The libraries are attached to each GitHub Release, summed and attested, and Rust is taken by its tag

- **Status**: accepted
- **Scope**: [`.github/workflows/packages.yml`](../../.github/workflows/packages.yml); what a team
  reads of the libraries and runs to check them:
  [Installing Bead](../guides/installing.md) and [the getting-started guide](../guides/getting-started.md)'s
  sections 5 and 6; what `beadc init` writes into `BEADC-TODO.md` to check them,
  [`builder/src/init/todo.ts`](../../builder/src/init/todo.ts); the maintainer's step 12 in
  [`docs/maintaining.md`](../maintaining.md) and `PACKAGES` in
  [`tools/release.mjs`](../../tools/release.mjs). The release rules this workflow shares with the
  image's are [0055](0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md)'s;
  versions and names [0008](0008-three-version-axes-and-names-qualified-by-their-owner.md)'s;
  init's projects [0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)'s.
  The npm, NuGet and crates.io packages stay unpublished.

## Context

**A team builds against one release.** beadc's image generates code for one version, and the
runtimes it calls must be that version's. No Bead package is on a registry, so the runtimes come
from the repository's own releases.

**Each language installs from a different source.** npm installs a tarball by path. NuGet restores
from a folder feed. Beside nuget.org, it may take a package from either source that answers for it,
and nuget.org holds none of the eight ids, which anyone may publish. A package source mapping, which
NuGet reads from 6.0 on, sends `FrancisDesjardins.Bead.*` to one source alone; no `dotnet` command
writes one. Cargo takes a registry, a `git` source at a `tag`, or a path, and installs from no
archive file.

**A version's bytes never change on a registry.** npm refuses a name and version used once, even
unpublished. Cargo's publish is permanent. NuGet's lock file records each package's content hash,
and a package whose bytes changed fails restore with NU1403.

**A pack is reproducible once its time and its paths are fixed.** `dotnet pack` stamps each
package's entries with the pack's time unless `DeterministicTimestamp` holds a fixed value, which
the .NET 10 SDK leaves unset: two packs of v0.18.1 differ in all eight packages. With the commit's
time, and `ContinuousIntegrationBuild`, which maps the build's paths, two packs from two clones give
the same bytes on one platform. `yarn pack` gives one tar stream for one commit.

**GitHub proves where a file came from.** An artifact attestation is SLSA v1.0 provenance, signed
through Sigstore's public-good instance and logged in Rekor. It names the workflow, its ref and the
commit, and on its own it reaches SLSA Build Level 2. `gh attestation verify` checks it through
GitHub's API, and can refuse a self-hosted runner. cosign 3's `verify-blob-attestation` checks its
bundle against the workflow's identity and the commit without GitHub's API, and has no check of the
runner. An immutable release takes no asset added, replaced or deleted once published, and its tag
cannot move or be deleted while it exists. GitHub's own flow is a draft, its assets attached, then
published.

**`main` takes any writer's push.** The repository protects no branch, has no ruleset and keeps
immutable releases off.

### Considered

- **0055 widened to what a release publishes.** Refused: the two workflows share the attestation
  action at one pin, its permissions, the checkout's pin and the refusals of a tag, which this
  record takes from 0055 by citation. They differ in where the files go, how a team checks them and
  Rust, which are this record's. 0055's round met the image alone.
- **The release's folder beside nuget.org, unmapped.** Refused: a `FrancisDesjardins.Bead.*` id or
  version the folder lacks restores from nuget.org, whoever published it there.
- **The TypeScript tarball installed by path from a folder each clone fills.** Refused: `npm ci` fails
  in a clone, a CI job or an image until each has downloaded the file again. npm's lock holds the
  sha512 of an archive taken by its address, so only the first install takes a file on trust, and
  Installing Bead compares that one with the file it checked.
- **A cosign signature per file.** Refused: one attestation covers every file, and once its bundle
  is attached, which is ahead, cosign checks it under the identity and the commit a signature's
  certificate would name. A signature would add ten files and no check.
- **SLSA Build Level 3 by a shared reusable workflow.** Refused: it moves the build out of the
  repository's workflow for a level no team has asked of Bead.
- **A Rust archive.** Refused: Cargo installs from none.
- **Signed tags.** Refused: a key is a secret to keep, rotate and publish, and the attestation names
  the tag and its commit without one.
- **GitHub Packages.** Refused: it asks a token even to install.
- **The packages on npm, NuGet and crates.io.** Refused: they stay ahead
  ([0008](0008-three-version-axes-and-names-qualified-by-their-owner.md)).

## Decision

**Each release attaches its libraries to its GitHub Release**: the TypeScript tarball
`francisdesjardins-bead-<version>.tgz`, one `.nupkg` per packable project of
`implementations/dotnet`, eight, and `SHA256SUMS` over them. No Rust archive is attached.

**It runs on the tag, under 0055's rules**: its push, or a dispatch on the tag that names it again
as its `tag` input:

```sh
gh workflow run packages.yml --ref v<version> -f tag=v<version>
```

It refuses what
[0055](0055-beadcs-image-is-published-at-each-release-under-its-version-attested-and-signed.md)'s
image refuses of a tag and its commit, an input that is not the run's tag, and a TypeScript or C#
version off the tag.

**Each archive is packed at the tag, summed and attested.** `yarn pack` packs the tarball, and
`dotnet pack Bead.slnx` every packable C# project, in Release, under the solution's locks. The run
checks each archive's version against the tag and fails without a C# package. `SHA256SUMS` gives
each archive's SHA-256, and `actions/attest-build-provenance` attests the archives and `SHA256SUMS`
in one SLSA v1.0 provenance.

**The Release is created when absent, and a run again replaces its files.** The run looks the
Release up by its tag and, when there is none, creates it published, with generated notes. It then
uploads every file with `--clobber`.

**A team checks the sums and the attestation before it installs.** Installing Bead's block
downloads the archives and `SHA256SUMS`, checks every sum, and checks each file by
`gh attestation verify` with the repository, the signer workflow, the tag and
`--deny-self-hosted-runners`. `--source-digest <commit>` binds a commit the team trusts as well.

**TypeScript installs the tarball by its release's address.** `package-lock.json` holds the sha512 of
what the first install fetched, and every later one is held to it. Installing Bead then compares that
`integrity` with the sha512 of the file whose sum and attestation it checked: npm downloads the archive
itself, and a release's file can be replaced. npm 12 takes an address only where the project's `.npmrc`
says `allow-remote=root`. The guide also gives the install by path, for a team that would have npm take
the checked file itself.

**The C# feed maps `FrancisDesjardins.Bead.*` to the release's folder alone**, and every other
package to nuget.org, by the `nuget.config` that guide gives and `beadc init` writes
([0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)).
No `FrancisDesjardins.Bead.*` package is taken from nuget.org: an id the folder lacks fails restore
with NU1101, and a version above the folder's with NU1102. A version below it resolves to the
folder's with the warning NU1603, an error under `TreatWarningsAsErrors`.

**Rust is taken by the tag.** A team names the repository and the tag in `Cargo.toml` and commits
`Cargo.lock`, which records the tag's commit.

**beadc init's projects check a download's integrity, not its origin.** A TypeScript project's lock holds
its archive's sha512, and a C# project's `BEADC-TODO.md` checks its packages against the release's
`SHA256SUMS`: each shows the download whole. Installing Bead's check shows who made it, and
`BEADC-TODO.md` has a C# team run it on the files of `bead-release/`, then hold `packages.lock.json` to them.

**The packages carry names qualified by their owner.** Each C# package's ID is
`FrancisDesjardins.` and its project's name, `FrancisDesjardins.Bead.Core` say, and its assembly is
named `Bead.Core`. The tarball carries the TypeScript package's name, `@francisdesjardins/bead`
([0008](0008-three-version-axes-and-names-qualified-by-their-owner.md)).

## Consequences

- **A team needs no registry for the runtimes**, and the generated code and its runtimes are one
  release.
- **A version's archives can change.** Each `.nupkg` carries its pack's time, so a run again on the
  tag packs other bytes and replaces every archive and `SHA256SUMS` together. A team's recorded
  sums, or a NuGet lock that recorded the first content hashes (NU1403), then fail.
- **The Release is published before its files land.** For the seconds the upload takes, a reader
  meets the Release without its libraries.
- **A sum shows a download whole, not who made it.** A rerun replaces an archive and its line in
  `SHA256SUMS` together, so the sums from the same Release prove nothing of origin; the attestation
  does.
- **The proofs hold as far as write access to the repository is kept.** `main` takes any writer's
  push, so a commit's ancestry says where it is, not that anyone reviewed it. The run refuses a tag
  off `main` against a mistake. Installing Bead's block checks no ancestry, and no commit unless the
  team gives `--source-digest`.
- **Verifying takes GitHub's CLI and API.** The attestation's bundle is not attached, so no check
  runs without them.
- **The proofs reach SLSA Build Level 2.**
- **The release has no Rust archive**: a Rust team needs Git and network access to the repository
  at build time, or its own vendored copy. Nothing checks the commit `Cargo.lock` holds against the
  release's attestation.
- **Its gates**: none is a pull request's. CI's init job packs the libraries from the working tree
  and builds each init project from them, restoring under the mapped `nuget.config`
  ([0006](0006-a-rule-has-its-gate.md)). `packages.yml` refuses a run off its tag, a tag whose
  commit is not the run's, a commit off `main`, a version off the tag, and a run with no C#
  package. Nothing runs the library block of Installing Bead or of Getting started.

### Ahead

- the libraries packed reproducibly by one tool, `tools/pack-libraries.mjs`, which the release and
  `tools/check-init.mjs` call, with `DeterministicTimestamp` at the commit's time and
  `ContinuousIntegrationBuild`, and a second pack from a fresh clone of the tag compared byte for
  byte;
- a version's archives attached once: the Release created as a draft with every file in one call,
  checked, then published by its id; a run that failed before publishing replacing its draft by its
  id, and a run on a published Release packing again and comparing its sums with the attached ones;
- immutable releases turned on with that flow, and checked by the run after it publishes;
- the dispatch on the tag alone, `gh workflow run packages.yml --ref v<version>`, with no input;
- the attestation's one bundle attached, `packages-<version>.sigstore.json`;
- Installing Bead's check in POSIX shell and PowerShell 7: the tag's commit resolved from a bare clone
  and held on `main`, every sum, and each file `SHA256SUMS` lists checked by `gh attestation
  verify` and by `cosign verify-blob-attestation` against the bundle, at that commit;
- its C# part judged by what restore took, and a Rust block that checks the commit
  `Cargo.lock` holds against the tag's and the release's attestation;
- its blocks run before publishing by `tools/verify-packages.mjs`, through a runner it
  shares with the image's, `tools/verify-block.mjs`, and by `guides.yml` on every push that changes
  them, beside Getting started's library block;
- `BEADC-TODO.md` giving that check whole;
- beadc's image's cosign signature weighed against its attestation, in a round of 0055's own.

## The Tenth Man

The decision met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md))
twice, each time at xhigh effort, on a proposal that also hardened the release. That hardening is
this record's Ahead, so an answer that took a mechanism says it is ahead. The first round met the
record as first proposed. Its claims were checked against the workflows, the README, the guide and
init's TODO, and by probes: two packs of v0.18.1 with and without a fixed timestamp, NuGet
restoring against a stand-in for nuget.org, cosign's flags and its check of the image's
attestation, and the repository's settings. Fifteen objections: twelve accepted, two in part, none
refused, and one not checked, on GitHub's CLI reading a draft. The second round met only what the
first made new. Its nine objections were all accepted, each proved by a probe or by gh's source at
the runner's version, and it revised the first round's answer on GitHub's CLI reading a draft, which
the first table gives as revised. Three questions went to the user. `BEADC-TODO.md` says what its
sums show, and its giving the README's whole check is ahead; `main` stays unprotected, and this
record says so; whether the image keeps its signature is a round of 0055's own.

### First round: the libraries attached to each release

| Objection                                                                                                                                                                                                                                                                                                                                                                                                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T1.** "`dotnet pack` writes the pack's time into four entries of each `.nupkg`, so two packs of one commit differ" is a setting, not a property, and the NU1403 reason against a replacing rerun rests on it. Pack with `DeterministicTimestamp` at the tag's commit time through one tool `packages.yml` and `check-init` both call, check two packs on the runner, and state the archives reproducible. | **Accepted; the packs are ahead.** Verified: two packs of v0.18.1 with no setting differ in all eight packages, and with `-p:DeterministicTimestamp=<the commit's time>` all eight are identical; SDK 10.0.404's `Pack.targets:222` defaults it to `false`. The verifier found a limit: `Bead.Core.dll` embeds its PDB's absolute path, so packs from two folders match only with `-p:ContinuousIntegrationBuild=true` and a clone with `.git`. One packing tool that passes both, which the release and `check-init` call, and a second pack from a fresh clone that refuses a difference, are ahead; so is a run on a published release that packs and compares. What that check proves is two packs on the runner; a rebuild on another platform differs. This record states its cost: a run again replaces every archive and its sum. |
| **T2.** `beadc init`'s `BEADC-TODO.md` checks sums fetched from the same release, nothing else, while saying it follows the README's check; 0058 says the same.                                                                                                                                                                                                                                             | **Accepted.** Verified at `todo.ts:89-102`, with no `attestation` under `builder/src/init`. `BEADC-TODO.md`, 0058 and the builder's README say what the TODO checks: the release's `SHA256SUMS`, which shows a download whole, not who made it. They name the root README's check for who made it, and 0061's Scope names `todo.ts`. The TODO giving that check whole, which asks GitHub's CLI of every init project, is ahead.                                                                                                                                                                                                                                                                                                                                                                                                           |
| **T3.** The README's and the guide's feed puts the release's folder beside nuget.org with no mapping, so an id or version the folder lacks restores from whoever publishes it on nuget.org; "No Bead package is fetched from a registry" does not hold.                                                                                                                                                     | **Accepted.** Verified: under the README's configuration, restore took a stand-in's `Bead.Core` 0.19.0 with exit 0, and with `Bead.*` mapped it failed NU1102. The README and the guide write the mapped `nuget.config` init already writes, since no `dotnet` command writes a mapping. Under it, 0.18.1's packages restored from the release's folder and `Google.Protobuf` from nuget.org, and 0.19.0 failed NU1102 with nuget.org's versions not considered. The release run restoring under it, and a test that holds every `nuget.config` a document shows to the mapping, are ahead.                                                                                                                                                                                                                                               |
| **T4.** Nothing runs the guide's library block, though 0055's O2 took both halves for the image.                                                                                                                                                                                                                                                                                                            | **Accepted; the run is ahead.** Verified: `guides.yml` runs the guide's image block alone. `guides.yml` running the guide's library block, after a marker of its own, in both shells, beside the image's, with the guide's quoted output from that run, is ahead. The guide pins a release that attaches no bundle, so that block checks by GitHub's CLI alone; the bundle attached is ahead.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **T5.** The draft drops the second half of 0055's sentence, "a verifier who wants the ancestry holds it", and nothing stops a new tag set off `main`; `main` is unprotected.                                                                                                                                                                                                                                | **Accepted.** `main` stays unprotected, and this record says that it takes any writer's push, so its ancestry says where a commit is, not that anyone reviewed it. The README's block resolving the tag's commit from a bare clone, holding it on `main` by `merge-base`, and passing it to both checks, guarded against an empty value, is ahead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **T6.** The record offers `cosign verify-blob-attestation` as an equal of `gh attestation verify`, but cosign has no check of the runner, and the draft's cosign command binds no commit.                                                                                                                                                                                                                   | **Accepted; the block is ahead.** Verified in cosign v3.1.4's help: five `--certificate-github-workflow-*` flags, none about the runner. The README's block chaining both checks for each file, as 0055's does, with cosign given `--certificate-github-workflow-sha` at the commit, is ahead. This record's Context says that cosign checks the identity and the commit, not the runner.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **T7.** "The image and the libraries share no job, permission or proof tool" is false, and 0061 restates 0055's rules where it could cite them.                                                                                                                                                                                                                                                             | **Accepted in part.** Verified: both run `attest-build-provenance@4d101475` with `create-storage-record: false`, both jobs hold `id-token: write` and `attestations: write`, and both share the checkout's pin and the three refusals of a tag. The Considered line says what they share and what differs, and 0061 cites 0055 for the shared rules and states only what differs. Refused: that a written rule forbids the restatement. The index's "The rule is the spec's: a record names its clause rather than restating it" speaks of the spec's clauses; citing 0055 here is a choice for clarity. The draft's table had six rows whose reason was "none", not five.                                                                                                                                                                |
| **T8.** The README offers `npm install` by the release's URL, which runs neither the sum nor the attestation.                                                                                                                                                                                                                                                                                               | **Accepted.** The form goes from the root README and from the TypeScript side's, and this record installs the tarball by path alone. Revised by [0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)'s round on what a project needs before it runs: the address, held by npm's lock and compared with the checked file.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **T9.** The record says a Rust team checks the lock's commit with `--source-digest`, but no block shows it and no run checks it.                                                                                                                                                                                                                                                                            | **Accepted; the block is ahead.** The README's Rust block, in both shells, is ahead: the commit the lock holds, equal to the tag's in a bare clone, on `main`, and named by the release's attestation through `SHA256SUMS`, one of its ten subjects. So are the release run that runs it from a lock `cargo generate-lockfile` resolves, and `check-init` holding its extraction line to the locks its Rust rows resolve. This record states its cost: nothing checks the lock's commit.                                                                                                                                                                                                                                                                                                                                                  |
| **T10.** Under the draft flow the README's block can run against the draft and hold publication, since GitHub's CLI finds a draft by its tag.                                                                                                                                                                                                                                                               | **Not checked; revised by the second round, and ahead with the draft.** The claim: `gh release download <tag>` reads a draft's assets with the run's token, so the block can run before publishing. gh's half was read at the runner's 2.106.0: `download` takes the release from `FetchRelease`, which finds a draft by GraphQL's `release(tagName:)` and reads it by id. The platform half, `GITHUB_TOKEN` seeing a draft, needs a draft, which writes to GitHub. The flow ahead does not rest on it: when the lookup misses the draft, the blocks run on the run's own files, the Release is published by its id, and the blocks run again against it, so it sets no floor on gh's version. A rehearsal on a throwaway repository runs the writes by id first.                                                                         |
| **T11.** The dispatch's `tag` input can only repeat the ref, and the maintainer types the tag twice.                                                                                                                                                                                                                                                                                                        | **Accepted; the dispatch is ahead.** `packages.yml` dropping the input and reading `github.ref_name`, as `image.yml` does, with one dispatch, `gh workflow run packages.yml --ref vX.Y.Z`, in the README, `maintaining.md` and `release.mjs`, is ahead. The run refuses an input other than its ref, and the dispatch names the tag twice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **T12.** A new `verify-release.mjs` would copy `verify-image.mjs`'s runner, under a name that reads as a check of `tools/release.mjs`.                                                                                                                                                                                                                                                                      | **Accepted; the tools are ahead.** The runner moving to `tools/verify-block.mjs`, which both entries import, and the libraries' entry named `tools/verify-packages.mjs`, after `packages.yml`, come with the run of the README's blocks, which is ahead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **T13.** Immutable releases are one switch, which the draft calls "ahead" while its own plan turns it on.                                                                                                                                                                                                                                                                                                   | **Accepted.** Verified: the setting is off, and under it no asset can be added after publication. The setting comes with the draft flow, which attaches every file before publication, turned on once that flow is on the release branch that first carries it and before that release's push, and the run then checks the published Release's `immutable` field. Both are ahead, and this record says the setting is off.                                                                                                                                                                                                                                                                                                                                                                                                                |
| **T14.** The reason against a signature per file, "its certificate would name the identity the attestation already names, and cosign checks the attestation's bundle", refutes 0055's image signature as well.                                                                                                                                                                                              | **Accepted.** Verified: `cosign verify-attestation` checks the image's 0.18.1 attestation under `image.yml`'s identity and commit with no GitHub CLI, and refuses another tag. No reason that tells blobs from images was proved. 0061's Considered keeps the reason for the libraries; this answer records that it meets 0055's reason for keeping both proofs as well, the image's second toolchain being met by its attestation. Whether the image keeps its signature is 0055's, in a round of its own, which is ahead; 0055 stands as written.                                                                                                                                                                                                                                                                                       |
| **T15.** One bundle over ten files under `packages-<version>.sigstore.json` follows no convention, though the draft says it does.                                                                                                                                                                                                                                                                           | **Accepted in part; the bundle is ahead.** Verified: the `.sigstore.json` suffix is a per-input convention, and a release-wide stem follows none. Attaching the one bundle is ahead, with the README saying that it covers every file and claiming no convention. Refused: a copy per file under `<file>.sigstore.json`. One attestation covers the ten files, so nine copies of one file add nothing a verifier checks.                                                                                                                                                                                                                                                                                                                                                                                                                  |

Judged: the record as first proposed, against `.github/workflows/packages.yml`,
`.github/workflows/image.yml`, `.github/workflows/guides.yml`, `README.md`,
`docs/guides/getting-started.md`, `docs/maintaining.md`, `tools/release.mjs`,
`tools/verify-image.mjs`, `tools/check-init.mjs`, `builder/src/init/todo.ts`,
`builder/src/init/csharp.ts`, 0055 and 0058. The dissent: Opus 5.5 (`claude-opus-5-5`), effort
xhigh.

### Second round: the revision's new mechanisms

| Objection                                                                                                                                                                                                                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1.** The C# part has nothing the tool can judge. Its block, `dotnet add package` then `dotnet build`, sets no `checked`; judged by `checked` it fails every run, and judged by its exit it passes whether or not `Bead.Core` was restored.              | **Accepted; the part is ahead.** Verified: with 0.19.0, a version the folder lacks, restore fails NU1102 and the block still exits 0, because `dotnet build` builds the bare console app last. The C# part's result of its own, read after the block, is ahead: `obj/project.assets.json` holds `Bead.Core/<version>`, and the `source` in `.nupkg.metadata` is the release's folder. Both hold for 0.18.1 and neither for 0.19.0.                                                                                                                                                                    |
| **D2.** Pasted into zsh, the POSIX check passes with no attestation when the download lacks every `.tgz` or every `.nupkg`: zsh skips a `for` whose pattern matches nothing.                                                                               | **Accepted; the loop is ahead.** Verified in zsh 5.9 against the proposed block. The check ahead reads the names `SHA256SUMS` lists, on descriptor 3, after `SHA256SUMS` itself is attested, so every file the release run summed is checked and no tool in the loop can take the names from standard input; the count of names reached must equal the list's lines. Its PowerShell block reads the same list. That form ran under dash, bash, zsh, an interactive zsh fed the block, and pwsh: replaced assets and a missing tag fail it.                                                            |
| **D3.** A second check in the same folder fails: the clone exists and is stale, gh refuses to overwrite `SHA256SUMS`, and the loop meets the earlier version's archives. Init's projects meet this at every upgrade, with nothing in the output to say so. | **Accepted; the refresh is ahead.** Verified against the proposed blocks and the TODO's versionless folder. Each block that clones fetching `main` and the tags into a clone it finds, with `--force`, each download taking `--clobber`, and the loop over `SHA256SUMS`'s names, which leaves an earlier version's files alone, are ahead. That form passed an upgrade in the TODO's folder, and again after a force-push of `main` that kept the commit.                                                                                                                                             |
| **D4.** The README's library blocks run nowhere before a release, so a fault in them is met at the tag, against the draft, and spends the version while the image of that version is already published.                                                    | **Accepted; the run is ahead.** Verified: `guides.yml` does not name `README.md`, and its one run is the guide's image block. `guides.yml` running the README's library blocks on every push that changes them, against the newest published release that attaches its bundle or, before there is one, as a parse of every block, is ahead. A fault that comes with the tag's own change would still spend the version.                                                                                                                                                                               |
| **D5.** With the draft created with its files, round one's reason against writes by release id no longer holds, and publishing by id would make a failed lookup by tag survivable.                                                                         | **Accepted; the writes by id are ahead.** Verified at gh 2.106.0: `create --draft` uploads with no lookup by tag, and gh publishes by a PATCH of the release's URL. The flow ahead publishes by id, sending `tag_name` as `gh release edit` does, and deletes a failed run's draft by id and creates it again. When `gh release view` does not find the draft by its tag within 120 seconds, it runs the blocks on the run's own files, publishes by id and runs them again against the Release. The writes by id run first at the first release that carries the flow, or on a throwaway repository. |
| **D6.** Step 5 lists the releases only when `gh release view` finds none, so a second release on the tag goes unseen.                                                                                                                                      | **Accepted; the list is ahead.** Verified: `gh release view` returns whichever lookup succeeds first, and reports "release not found" when both fail for any reason. The flow ahead reads the Release's state from the REST list alone: none, one draft, one published, or a refusal for two or more and for any error of the list.                                                                                                                                                                                                                                                                   |
| **D7.** The check of the tag's commit runs after publication, when an immutable release can no longer be corrected; it needs the first field of `ls-remote`'s line; and the draft cites a help sentence gh 2.106.0 dropped.                                | **Accepted; the checks are ahead.** The check of the tag's commit before the publication by id and again after it, on the first field of `ls-remote`'s peeled line when there is one and of the plain line otherwise, so a lightweight tag is held too, comes with that publication. The citation for a published release's tag is GitHub Docs, _Immutable releases_, with the repository's lack of a ruleset for a draft's tag.                                                                                                                                                                      |
| **D8.** "Delete the draft the run did not attach" names none, since every stray draft holds a full set of files.                                                                                                                                           | **Accepted; the sentence comes with the flow.** "Delete every draft for the tag, then run it again" goes into the README's maintainer's section and `docs/maintaining.md` with the draft flow, which is ahead.                                                                                                                                                                                                                                                                                                                                                                                        |
| **D9.** The record calls Node pinned, which `packages.yml:61` does not, though the bytes did not move.                                                                                                                                                     | **Accepted.** Verified: four Node builds gzip v0.18.1's tar stream to the released bytes. The consequence on a rebuild, which comes with the reproducible packs ahead, reads "with the pinned SDK and Yarn, on Node 26"; Node keeps its line, as CI takes it.                                                                                                                                                                                                                                                                                                                                         |

Judged: the revision's new mechanisms, against `.github/workflows/packages.yml`,
`.github/workflows/guides.yml`, `.github/workflows/image.yml`, `README.md`,
`tools/verify-image.mjs`, `tools/release.mjs`, `builder/src/init/todo.ts`,
`builder/src/init/csharp.ts`, `builder/src/init/typescript.ts`, and GitHub CLI's release commands at
2.102.0 and 2.106.0. The dissent: Opus 5.5 (`claude-opus-5-5`), effort xhigh.
