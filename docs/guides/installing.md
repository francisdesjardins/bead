# Installing Bead

Bead's libraries come from its GitHub releases. Nothing is on npm, NuGet or crates.io yet. You give npm
the address of the release's tarball, download the C# packages, or point Cargo at the release's Git tag,
and your project pins that version. Everything else a library needs comes from its usual registry.

Pick a version on the [releases page](https://github.com/francisdesjardins/bead/releases) whose files
include the libraries and `SHA256SUMS`, and put it in place of `X.Y.Z` below.

`beadc`, the generator, is a container image.
[The image and its wrappers](../../builder/README.md#the-image-and-its-wrappers) shows how to verify it
and pin it. If you are starting from an empty folder, follow [Your first service](first-service.md), then
[Getting started](getting-started.md), which goes through all of this in a complete project.

## Check the release's archives

You need the [GitHub CLI](https://cli.github.com/). This downloads the TypeScript tarball, the eight C#
packages and their sums, then checks each file twice: its sum, and the attestation that says which
workflow built it, from which tag.

```sh
(
  # stops at the first check that fails, and leaves your shell open
  set -eu
  gh release download vX.Y.Z --repo francisdesjardins/bead \
    --pattern '*.tgz' --pattern '*.nupkg' --pattern SHA256SUMS --dir bead-release-X.Y.Z
  cd bead-release-X.Y.Z
  sha256sum --check SHA256SUMS
  for archive in *.tgz *.nupkg SHA256SUMS; do
    gh attestation verify "$archive" --repo francisdesjardins/bead \
      --signer-workflow francisdesjardins/bead/.github/workflows/packages.yml \
      --source-ref refs/tags/vX.Y.Z --deny-self-hosted-runners
  done
)
```

The sum tells you the file arrived whole. The attestation tells you it came from this repository's
packages workflow, on a GitHub-hosted runner, at that tag. If your team trusts a particular commit, add
`--source-digest <commit>` to hold the check to it as well.

In PowerShell, `Get-FileHash <archive> -Algorithm SHA256` gives the sum to compare with its line in
`SHA256SUMS`. The `gh attestation verify` command is the same.

## TypeScript

You need Node 24.9 or later. npm 12 installs from an address only where your project allows it, so add
this line to the `.npmrc` beside your `package.json`, or to the one at the root of an npm workspace:

```ini
allow-remote=root
```

Then install the release's tarball by its address, from your application's folder:

```sh
npm install https://github.com/francisdesjardins/bead/releases/download/vX.Y.Z/francisdesjardins-bead-X.Y.Z.tgz
```

Commit `.npmrc` and `package-lock.json`. The lock holds the tarball's sha512 as its `integrity`, and
`npm ci` refuses any other file. An image that runs `npm ci` copies `.npmrc` with them.

npm downloaded that tarball itself. To know that it is the one you checked above, compare the two. These
lines print the same value, the checked file's then the lock's:

```sh
node -p "'sha512-' + crypto.createHash('sha512').update(fs.readFileSync('bead-release-X.Y.Z/francisdesjardins-bead-X.Y.Z.tgz')).digest('base64')"
node -p "JSON.parse(fs.readFileSync('package-lock.json')).packages['node_modules/@francisdesjardins/bead'].integrity"
```

You can also install the file you checked, by its path, with no `.npmrc`. Every clone, CI job and image
then needs that file at that path:

```sh
npm install ./bead-release-X.Y.Z/francisdesjardins-bead-X.Y.Z.tgz
```

The package is `@francisdesjardins/bead`, and you import from its subpaths, such as
`@francisdesjardins/bead/service`. It ships JavaScript with its type declarations.

Some features need a package of their own, which you install when you use them:

| For                                                                                         | Install              |
| ------------------------------------------------------------------------------------------- | -------------------- |
| protobuf payloads, and the HTTP gateway                                                     | `@bufbuild/protobuf` |
| a WebSocket server in Node, or a client there that takes `tls`, a credential or a heartbeat | `ws`                 |
| the HTTP client in Node                                                                     | `undici`             |
| MQTT 5                                                                                      | `mqtt`               |
| AMQP 1.0                                                                                    | `rhea`               |

If your application is in TypeScript, also install `@types/node`, and `@types/ws` when you use `ws`. Add
`"node"` to `compilerOptions.types` in your `tsconfig.json`.

## C#

The packages target .NET 10. Keep all the release's `.nupkg` files in one folder, because the libraries
refer to each other at that version.

NuGet restores from a feed or a folder. In a project from `beadc init`, an MSBuild target downloads
the packages into `bead-release/` during restore. Commit the project's `packages.lock.json` to record the
package hashes. For the manual setup below, place the packages in the local source named in
`nuget.config` before restoring. To keep those packages in git, add `!bead-release-X.Y.Z/*.nupkg` to
the end of the project's `.gitignore`.

Set `<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>` in your project, and commit the
`packages.lock.json` it writes. It holds the sha512 of each package the first restore took, and a later one
refuses any other. If your machine's NuGet folder already held a package of that version, that one was
taken: compare, in base64, the sha512 of each file you checked with its `contentHash` in the lock.

If your project keeps binaries out of git, as
[NuGet's guidance](https://learn.microsoft.com/en-us/nuget/consume-packages/packages-and-source-control)
has it, commit the lock alone and have your pipeline download the same files into the folder before it
restores. The lock refuses any others.

Save this as `nuget.config` in your application's folder. It takes every `FrancisDesjardins.Bead.*`
package from the folder you checked, and everything else from nuget.org:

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

You write this file by hand, since no `dotnet` command writes a source mapping. NuGet reads one from
version 6.0 on.

Then add the packages your application calls, and build. NuGet restores the others they need from the
same folder.

```sh
dotnet add package FrancisDesjardins.Bead.Core --version X.Y.Z
dotnet build
```

The eight packages are:

- `FrancisDesjardins.Bead.Core`
- `FrancisDesjardins.Bead.Protobuf`
- `FrancisDesjardins.Bead.Transcoding`
- `FrancisDesjardins.Bead.Transcoding.Http`
- `FrancisDesjardins.Bead.Transport.Http`
- `FrancisDesjardins.Bead.Transport.WebSockets`
- `FrancisDesjardins.Bead.Transport.Mqtt`
- `FrancisDesjardins.Bead.Transport.Amqp`

Give every Bead package in your project the same version, and raise them together. Each package takes
the others at its own version alone, so a restore tells you of a mix. Treat NU1608 as an error: the project
can still build with a gateway older than its generated code.

When a restore goes wrong, the code says why:

| Code   | What happened                                                                                                          |
| ------ | ---------------------------------------------------------------------------------------------------------------------- |
| NU1101 | The package is not in the folder. It is never looked for on nuget.org.                                                 |
| NU1102 | You asked for a version above the folder's.                                                                            |
| NU1403 | A package is not the one your `packages.lock.json` holds.                                                              |
| NU1603 | You asked for a version below the folder's and got the folder's. A warning, or an error under `TreatWarningsAsErrors`. |
| NU1107 | Two of Bead's packages are at different versions.                                                                      |
| NU1605 | One of Bead's packages is at an earlier version than another needs.                                                    |
| NU1608 | One of Bead's packages is at a later version than another takes. A warning, or an error under `TreatWarningsAsErrors`. |

A package already in your machine's global packages folder is used from there, without a lookup.

## Rust

You need Rust 1.99.1 or later and edition 2024. There is no archive to download: Cargo takes the crate
from the repository, at the release's tag. In your `Cargo.toml`:

```toml
[dependencies]
bead = { package = "francisdesjardins-bead", git = "https://github.com/francisdesjardins/bead", tag = "vX.Y.Z" }
```

Turn on the features you need on that line, such as `websocket`, `http`, `mqtt`, `transcoding` or
`gateway`. `francisdesjardins-bead-protobuf` and `francisdesjardins-bead-protobuf-build` take the same
Git URL and tag.

The messages beadc generates also need `buffa` and `buffa-descriptor`, at the exact version that beadc's
release generates for. [`examples/hello/rust/Cargo.toml`](../../examples/hello/rust/Cargo.toml) has both
lines, with their features. A message that uses one of protobuf's own types, `google.protobuf.Timestamp`
say, needs `buffa-types` too, at that version and with the same features as `buffa-descriptor`.

Commit your `Cargo.lock`. It pins the commit the tag resolved to.
