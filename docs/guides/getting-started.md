# Getting started: a C# server and a TypeScript client

This guide builds one Bead service from an empty folder to a running C# (.NET 10) server and a
TypeScript client, in Node and in a browser page, at Bead 0.19.0. Every file below is a file of a
project built and run this way outside the repository, and every output quoted is what that
project printed.

> **How a team takes Bead.** Each release attaches the TypeScript tarball and the eight C#
> packages to its GitHub Release, with SHA-256 sums and build provenance; the Rust crates are taken
> by the release's Git tag ([Install](../../README.md#install)). No package goes to npm, NuGet or
> crates.io: their publication is ahead. beadc's image is on GitHub's container registry at each
> release, `ghcr.io/francisdesjardins/beadc:<version>`, attested and signed, and a team verifies it
> and pins it by its digest. This guide takes the image, the tarball and the packages of one
> release, 0.19.0, so the generator and the runtimes are one release. Bead has not run in
> production, and before 1.0.0 a minor may break. [The support matrix](../support.md) says what
> each side plays and what is ahead.

## What you build

One service, `StationService`, with three kinds of call:

1. **A request**, `GetStationStatus`, whose payload carries
   [protovalidate](https://github.com/bufbuild/protovalidate) rules: a request they refuse is
   answered `PAYLOAD_INVALID` before your resolver runs.
2. **A command**, `PromptOperator`: the server calls its client back, mid-call, and waits for the
   answer before it answers `GetStationStatus`.
3. **A paced subscription**, `WatchTelemetry`: the server notifies samples, and the client takes
   them at its own pace, by a window of credit. A sample that waits is replaced by a newer one of
   the same key, so a slow client reads the latest value and never a backlog.

The server is C#, over WebSocket. The client is TypeScript, run in Node and in a page.

## What you need

- Docker with Buildx, which the blocks below call to verify and run beadc's image. The wrappers
  also run it with Podman, named by `BEADC_ENGINE`.
- GitHub's CLI, signed in (`gh auth login`, or a token in `GH_TOKEN`), to download the release's
  files and verify them and the image; cosign 3, for the image's signature; and Git, which the
  image's check uses to read the release's commit.
- `sha256sum`, or PowerShell's `Get-FileHash`, to check the files' sums.
- The .NET 10 SDK, for the server.
- Node 24.9 or later and npm, for the client.
- bash 3.2 or later, or PowerShell 7.6 or later (`pwsh`, not Windows PowerShell), for beadc's
  wrappers.

The layout this guide builds:

```text
station/                  your project
├── beadc.sh, beadc.ps1, beadc.yaml, buf.yaml
├── bead-release-0.19.0/  the release's tarball, packages and SHA256SUMS, checked
├── proto/station/v1/station.proto
├── gen/station.blueprint.json
├── dotnet/               the C# server; dotnet/gen/ is beadc's
└── typescript/           the TypeScript client; typescript/gen/ is beadc's
```

## 1. Pin beadc's image

Verify beadc's image of the release and pin it by its digest. The image holds beadc with everything
it runs (buf, protoc-gen-es, protoc), so your machine needs no protobuf toolchain of its own
([the image](../../builder/README.md#the-image-and-its-wrappers)). Run the block in a folder of its
own, outside `station/`:

<!-- verify-image -->

```sh
v=0.19.0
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
$v = '0.19.0'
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

The clone gives the block the commit the tag names, and the `merge-base` line holds that commit to
`main`; nothing after this step reads it. The block reads the digest of the image's index once, the
one name that cannot move, and checks the image by it. `gh attestation verify` checks the build
provenance GitHub attested for it, and `cosign verify` its signature, made keylessly. Each passes
only for this repository's `.github/workflows/image.yml`, run on GitHub's runners on the release's
tag and its commit. The block sets `BEADC_IMAGE` only once every check passes. A check that fails
says why and leaves the variable as your shell had it. Keep the digest it names: your CI and your
shells set `BEADC_IMAGE` to it.

Pull the image by it:

```sh
docker pull "$BEADC_IMAGE"
docker run --rm "$BEADC_IMAGE" version
```

```powershell
# in PowerShell 7.6 (pwsh)
docker pull $env:BEADC_IMAGE
docker run --rm $env:BEADC_IMAGE version
```

`version` names beadc and every tool the image holds at its pin, and the protocol it writes for:

```text
beadc 0.19.0
buf 1.76.0
protobuf-es 2.17.0
protoplugin 2.17.0
protoc-gen-es 2.17.0
protoc 36.2
protoc-gen-buffa 0.9.2
format bead-blueprint/1
spec 0.22.0
options 58500
```

Another release's block is
[the image's general one](../../builder/README.md#the-image-and-its-wrappers), set to its version.

## 2. Start the project

beadc runs through two wrappers, `beadc.sh` and `beadc.ps1`, which the image prints. A project
commits both. Each runs the image `BEADC_IMAGE` names, here the one you pinned.

```sh
mkdir station && cd station
docker run --rm "$BEADC_IMAGE" wrapper beadc.sh > beadc.sh
docker run --rm "$BEADC_IMAGE" wrapper beadc.ps1 > beadc.ps1
chmod +x beadc.sh

bash beadc.sh init station
```

```powershell
# in PowerShell 7.6 (pwsh); init writes beadc.sh beside it
mkdir station; cd station
docker run --rm $env:BEADC_IMAGE wrapper beadc.ps1 > beadc.ps1

./beadc.ps1 init station
```

`init station` writes the contract and says what it did. The bash block prints:

```text
wrote proto/station/v1/station.proto
wrote buf.yaml
wrote beadc.yaml
wrote .beadc/include/bead/options.proto
wrote .beadc/include/buf/validate/validate.proto
wrote .beadc/include/google/api/annotations.proto
wrote .beadc/include/google/api/http.proto
kept beadc.sh, beadc's own
kept beadc.ps1, beadc's own
appended to .gitignore
appended to .gitattributes
next, in bash or in PowerShell 7.6:
  ./beadc.sh blueprint
  ./beadc.ps1 blueprint
and, since git on Windows records no mode:
  git add --chmod=+x beadc.sh
```

After the PowerShell block, whose own wrapper is `beadc.ps1`, the list also has `wrote beadc.sh`,
right after `wrote buf.yaml`, and the `kept` line names `beadc.ps1` alone.

`beadc.yaml` names the contract, its `.proto` folder and its blueprint, and no output yet; step 4
adds them. `proto/station/v1/station.proto` holds one service that `check` passes, and
`.beadc/include/` holds a copy of Bead's, protovalidate's and googleapis' options for the editor,
which `.gitignore` now leaves out. `init` writes over no file; it keeps a wrapper already there
that is byte for byte its own. Given `--language`, `init` writes a whole service in that one language
instead. This guide's service has a C# server and a TypeScript client, so it keeps one contract
and names both outputs in its `beadc.yaml`.

Without `BEADC_IMAGE`, the wrappers pull the image by the version they name,
`ghcr.io/francisdesjardins/beadc:0.19.0`. A tag can be moved to another image and a digest cannot,
so `BEADC_IMAGE` names the digest. `./beadc.sh version` prints what the wrapper runs. Where an
execution policy refuses `beadc.ps1`, `pwsh -ExecutionPolicy Bypass -File ./beadc.ps1 generate`
runs it.

## 3. Write the contract

Replace `proto/station/v1/station.proto` with the service. Bead's options say what each `rpc` is:

- `option (bead.service)` gives the service its `id`, its `revision`, who is admitted (`none`
  here: anyone connected), and the enum of its own failures.
- `option (bead.procedure)` gives each procedure its `id`, which the wire carries instead of its
  name. With neither `command` nor `notifies`, it is a plain request. `command: {}` makes it a
  call the server makes to its client. `notifies: {message: …}` makes it a request that opens a
  subscription: its `rpc` returns its result message, the answer that subscribes, and the
  notifications are of the message it names.
- beadc compiles the `buf.validate` rules on a request's fields into each side. The first set it
  compiles is listed in [Payload rules](../../builder/README.md#payload-rules).

```proto
syntax = "proto3";

package station.v1;

import "bead/options.proto";
import "buf/validate/validate.proto";

// A station's status, the operator it asks before it answers, and its telemetry, paced by its client.
service StationService {
  option (bead.service) = {
    id: 1
    revision: 1
    admission: {
      none: {}
    }
    failures: "StationFailure"
  };

  // Answers a station's status; asks the caller's operator to acknowledge first, by PromptOperator.
  rpc GetStationStatus(GetStationStatusRequest) returns (GetStationStatusResponse) {
    option (bead.procedure) = {
      id: 1
      failures: ["STATION_FAILURE_UNKNOWN_STATION"]
    };
  }

  // Asks the client's operator a question: a command the client answers, mid-call.
  rpc PromptOperator(PromptOperatorRequest) returns (PromptOperatorResponse) {
    option (bead.procedure) = {
      id: 2
      command: {}
    };
  }

  // Subscribes to a station's telemetry: answers the sampling period, then notifies each sample.
  rpc WatchTelemetry(WatchTelemetryRequest) returns (WatchTelemetryResponse) {
    option (bead.procedure) = {
      id: 3
      notifies: {message: "station.v1.TelemetrySample"}
    };
  }
}

// Which station, by its id: "ST-" and three digits.
message GetStationStatusRequest {
  string station_id = 1 [(buf.validate.field).string.pattern = "^ST-[0-9]{3}$"];
}

// The station's status, and what its operator answered.
message GetStationStatusResponse {
  string station_id = 1;
  bool online = 2;
  string operator_answer = 3;
}

// What the server asks the operator.
message PromptOperatorRequest {
  string question = 1;
}

// What the operator answered.
message PromptOperatorResponse {
  bool acknowledged = 1;
  string note = 2;
}

// Which station's telemetry, and how many samples, 1 to 20.
message WatchTelemetryRequest {
  string station_id = 1 [(buf.validate.field).string.pattern = "^ST-[0-9]{3}$"];
  int32 samples = 2 [(buf.validate.field).int32 = {
    gte: 1
    lte: 20
  }];
}

// The period between samples.
message WatchTelemetryResponse {
  int32 period_ms = 1;
}

// One sample of a station's telemetry.
message TelemetrySample {
  string station_id = 1;
  int32 sequence = 2;
  double temperature_celsius = 3;
}

// What a station call answers instead.
enum StationFailure {
  STATION_FAILURE_UNSPECIFIED = 0;
  // No station by that id.
  STATION_FAILURE_UNKNOWN_STATION = 1;
}
```

Bead keeps `stream` for its own, so an `rpc` that streams is refused, and so is one with no
`(bead.procedure)`, since its id cannot be guessed. `./beadc.sh check` says so, with the place.
With `WatchTelemetry` returning `stream TelemetrySample` and `PromptOperator`'s body emptied to
`{}`, the file above gives:

```text
proto/station/v1/station.proto:28:3: error PROCEDURE_OPTIONS: station.v1.StationService.PromptOperator has no (bead.procedure): its id cannot be guessed
proto/station/v1/station.proto:31:3: error STREAM_RESERVED: station.v1.StationService.WatchTelemetry streams, which Bead keeps for its own streams
```

Every rule beadc holds a `.proto` to is in [The rules](../../builder/README.md#the-rules).

## 4. Say what each language gets

`beadc.yaml` names the outputs. Here the C# side serves and the TypeScript side calls, so each
output writes only its half: `server: {}` writes the server class and no client, `client: {}` the
client class and no server. Add the `outputs` to what `init` wrote:

```yaml
# beadc.yaml: the contract station, which beadc init wrote. ./beadc.sh blueprint (or
# ./beadc.ps1 blueprint) writes its blueprint, and check holds it to beadc's rules.
version: 1 # the file's format
init:
  beadc: 0.19.0 # the beadc whose templates wrote this folder's files
  name: station
contract:
  version: 0.1.0 # the contract's release, SemVer 2.0.0; its owner moves it at each release
source:
  proto: [proto]
blueprint: gen/station.blueprint.json
outputs:
  # the C# side serves: the server class alone, no StationClient
  - language: csharp
    out: dotnet/gen
    server: {}
  # the TypeScript side calls: the client class alone, no StationServer
  - language: typescript
    out: typescript/gen
    importExtension: ts
    client: {}
# the output folders are beadc's own: generate takes out what it no longer writes there
clean: true
```

Then check and generate. Both print nothing when all is well.

```sh
./beadc.sh check
./beadc.sh generate
./beadc.sh generate --check   # in CI: fails when a generated file is not what the .proto gives
```

`generate` writes the blueprint, `gen/station.blueprint.json`, and each output:

| Output                        | Files                                                                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| C#, `dotnet/gen/`             | `Station/V1/StationBead.cs` (Bead's server code), `Station/V1/Station.cs` (protoc's messages), `Bead/Protobuf/Options.cs`      |
| TypeScript, `typescript/gen/` | `station/v1/station_bead.ts` (Bead's client code), `station/v1/station_pb.ts` (protoc-gen-es's messages), `bead/options_pb.ts` |

The files of Bead's code, `StationBead.cs` and `station_bead.ts`, open with the release they came
from. The others carry the notice of protoc or protoc-gen-es. `StationBead.cs` opens with:

```text
// @generated by beadc 0.19.0 from proto/station/v1/station.proto: bead-blueprint/1, spec 0.22.0.
// Do not edit: regenerate with beadc.
// Messages: protoc 36.2, for Google.Protobuf 3.36.2 or later.
```

The names follow the `.proto`: the service is `Station`, its `Service` suffix taken off; a
procedure is its `rpc` with its first letter lowered, `getStationStatus`; a failure is its enum
value less the enum's prefix, `UNKNOWN_STATION`
([The names](../../builder/README.md#the-names)). What each output holds:

| C#, namespace `Station.V1`                                                                  | TypeScript                                                                   |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `StationProcedures.GetStationStatus`, `.PromptOperator`, `.WatchTelemetry`, `.All`          | `StationProcedures.getStationStatus`, `.promptOperator`, `.watchTelemetry`   |
| `StationFailures.GetStationStatus.UnknownStation`, `StationFailures.Is(exception, failure)` | `StationFailures.is(error, 'UNKNOWN_STATION')`                               |
| `StationServer<TData>`: `On`, `Command`, `Notify`, `Offer`, `ProceduresWithoutResolver()`   | `StationClient`: `getStationStatus`, `watchTelemetry`, `notifications`, `on` |
| `StationCommands.PromptOperator`, `StationNotifiers.WatchTelemetry`, `StationAdmissions`    | `StationClientOptions`, `StationWindows`                                     |
| `StationResolvers`: a resolver for each procedure the server answers                        | `StationCommandResolvers`: a resolver for each command the client answers    |

Commit the generated files beside the `.proto`; `generate --check` holds them to it.

## 5. Take the release's files

Download the release's TypeScript tarball, its eight C# packages and their sums into
`bead-release-0.19.0/`, then check every sum and every build-provenance attestation before
installing anything. This is [the root README's block](../../README.md#check-the-releases-archives)
for 0.19.0, run from `station/`:

```sh
set -eu
gh release download v0.19.0 --repo francisdesjardins/bead \
  --pattern '*.tgz' --pattern '*.nupkg' --pattern SHA256SUMS --dir bead-release-0.19.0
(
  cd bead-release-0.19.0
  sha256sum --check SHA256SUMS
  for archive in *.tgz *.nupkg SHA256SUMS; do
    gh attestation verify "$archive" --repo francisdesjardins/bead \
      --signer-workflow francisdesjardins/bead/.github/workflows/packages.yml \
      --source-ref refs/tags/v0.19.0 --deny-self-hosted-runners
  done
)
```

`sha256sum` prints a line a file, each `OK`:

```text
francisdesjardins-bead-0.19.0.tgz: OK
FrancisDesjardins.Bead.Core.0.19.0.nupkg: OK
FrancisDesjardins.Bead.Protobuf.0.19.0.nupkg: OK
FrancisDesjardins.Bead.Transcoding.0.19.0.nupkg: OK
FrancisDesjardins.Bead.Transcoding.Http.0.19.0.nupkg: OK
FrancisDesjardins.Bead.Transport.Amqp.0.19.0.nupkg: OK
FrancisDesjardins.Bead.Transport.Http.0.19.0.nupkg: OK
FrancisDesjardins.Bead.Transport.Mqtt.0.19.0.nupkg: OK
FrancisDesjardins.Bead.Transport.WebSockets.0.19.0.nupkg: OK
```

`gh attestation verify` prints nothing on success when its output is not a terminal; any file it
cannot tie to this repository's `packages.yml`, run on GitHub's runners on tag `v0.19.0`, fails
the block. `--source-digest <commit>` pins it to a commit as well as the tag. In PowerShell,
`Get-FileHash <archive> -Algorithm SHA256` gives the sum to compare with its line in
`SHA256SUMS`, and the `gh attestation verify` command is the same.

The server and the client install from this folder, by path. No Bead package comes from a
registry; their own dependencies, `Google.Protobuf` and `@bufbuild/protobuf` among them, come from
nuget.org and npm.

## 6. Write the C# server

The server is a console project in `dotnet/`. Write its project file with its properties, and
`dotnet/nuget.config` by hand, since no `dotnet` command writes a source mapping. The file takes
every `FrancisDesjardins.Bead.*` package from the release's folder alone, and every other package
from nuget.org:

```xml
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="bead-release" value="../bead-release-0.19.0" />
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

No `FrancisDesjardins.Bead.*` package then comes from nuget.org. A `FrancisDesjardins.Bead.*`
package the folder lacks fails restore with NU1101, and a version above the folder's with NU1102. A
version below it resolves to the folder's, with the warning NU1603. That warning is an error only in
a project that sets `TreatWarningsAsErrors`, which the one below does not. A package already in your
machine's global packages folder is taken from there without a lookup. The source is a relative
path, so the file names no folder of one machine's. Then, from `dotnet/`, add the two packages the
server calls:

```sh
cd dotnet
dotnet add package FrancisDesjardins.Bead.Transport.WebSockets --version 0.19.0
dotnet add package FrancisDesjardins.Bead.Protobuf --version 0.19.0
```

`FrancisDesjardins.Bead.Transport.WebSockets` brings `FrancisDesjardins.Bead.Core` from the same
folder, and ASP.NET Core's framework with it. `FrancisDesjardins.Bead.Protobuf` is what the
generated codecs and validators call, and it brings `Google.Protobuf` 3.36.2, the floor the
generated header names, from nuget.org.

`dotnet/StationServer.csproj`, once `dotnet add package` has written its references:

```xml
<Project Sdk="Microsoft.NET.Sdk">
  <!-- StationService's C# server, over WebSocket, generated by beadc into gen/ from ../proto. -->
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <ImplicitUsings>enable</ImplicitUsings>
    <RootNamespace>StationHost</RootNamespace>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="FrancisDesjardins.Bead.Protobuf" Version="0.19.0" />
    <PackageReference Include="FrancisDesjardins.Bead.Transport.WebSockets" Version="0.19.0" />
  </ItemGroup>
</Project>
```

### The resolvers

The resolvers are the only service code you write. The class that holds them here,
`StationHost.StationResolvers`, is yours; the generated `Station.V1.StationResolvers` is another
type, which this server does not use. `GetStationStatus` refuses a station it does
not know with the service's own failure, then sends `PromptOperator` to the caller's own
connection and waits for its answer before it answers. A command waits 5 seconds when none is
given; a person answers slower, so this one waits 30. A command unanswered in time throws
`TimeoutException`, which is no `FailureException`. Left uncaught, it ends the call
`PROCEDURE_FAILED`, so the resolver catches it and answers all the same. `WatchTelemetry` answers,
which subscribes the caller, then notifies its samples to that connection alone, each under the
station's key.

A line the server prints holds a peer's text, the operator's note here, through `Escaped.Of`: the
text prints as one line, and no control sequence in it reaches the terminal
([the specification](../../spec/spec.md), 7.7).

`dotnet/StationResolvers.cs`:

```csharp
using Bead;
using Station.V1;

namespace StationHost;

/// <summary>StationService's resolvers: the only code its server writes, beside the generated <see cref="StationServer{TData}"/>.</summary>
public static class StationResolvers
{
    // the stations this server knows
    private static readonly HashSet<string> Known = ["ST-001", "ST-002"];

    // how long the server waits between two samples
    private const int PeriodMs = 10;

    /// <summary>StationService, offered on <paramref name="server"/>.</summary>
    public static StationServer<TData> Offer<TData>(IBeadServer<TData> server)
    {
        var station = new StationServer<TData>();

        station.On(StationProcedures.GetStationStatus, async (request, response) =>
        {
            var stationId = request.Payload.StationId;

            if (!Known.Contains(stationId))
            {
                await response.Fail(StationFailures.GetStationStatus.UnknownStation, $"no station {stationId}");

                return;
            }

            string operatorAnswer;

            try
            {
                // * the command goes to the caller's own connection, mid-call: the call answers once
                // the operator has
                var answer = await station.Command.PromptOperator(new PromptOperatorRequest { Question = $"Read {stationId}'s status?" })(
                    new CommandOptions
                    {
                        ConnectionHandle = request.ConnectionHandle,
                        // ! 5 seconds when none is given: a person answers slower than that
                        Timeout = TimeSpan.FromSeconds(30),
                    });

                // the note is the peer's text: escaped, it prints as one line (spec 7.7)
                Console.Error.Write($"server: promptOperator answered acknowledged={answer.Acknowledged} note=\"{Escaped.Of(answer.Note)}\"\n");
                operatorAnswer = answer.Acknowledged ? $"acknowledged: {answer.Note}" : "declined";
            }
            // ! a command unanswered in time throws TimeoutException, not FailureException: uncaught,
            // the call answers PROCEDURE_FAILED
            catch (TimeoutException exception)
            {
                Console.Error.Write($"server: promptOperator timed out: {Lines.Of(exception)}\n");
                operatorAnswer = "no answer";
            }

            await response.Answer(new GetStationStatusResponse
            {
                StationId = stationId,
                Online = true,
                OperatorAnswer = operatorAnswer,
            });
        });

        station.On(StationProcedures.WatchTelemetry, async (request, response) =>
        {
            var connectionHandle = request.ConnectionHandle;
            var payload = request.Payload;

            // * the answer subscribes the caller; the notifications follow it
            await response.Answer(new WatchTelemetryResponse { PeriodMs = PeriodMs });

            for (var sequence = 1; sequence <= payload.Samples; sequence += 1)
            {
                await station.Notify.WatchTelemetry(
                    new TelemetrySample { StationId = payload.StationId, Sequence = sequence, TemperatureCelsius = 20 + (sequence / 10.0) },
                    new NotifyOptions
                    {
                        Filter = (subscriber) =>
                        {
                            return subscriber.ConnectionHandle == connectionHandle;
                        },
                        // a sample past the client's window replaces the one of the same station
                        // still waiting: the client reads the latest, never a backlog
                        Key = payload.StationId,
                    });
                await Task.Delay(PeriodMs);
            }
        });

        station.Offer(server);

        return station;
    }
}
```

A request its rules refuse never reaches these resolvers: the server answers it
`PAYLOAD_INVALID` first.

`dotnet/Lines.cs` writes an error's line. A failure's message comes from the library already
escaped, with its detail inside; any other message goes through `Escaped.Of`:

```csharp
using Bead;

namespace StationHost;

/// <summary>What a line of the server's shows of an error (spec 7.7).</summary>
internal static class Lines
{
    /// <summary>An error's line: a failure's message as the library wrote it, escaped already; any other escaped.</summary>
    public static string Of(Exception reason)
    {
        return reason is FailureException ? reason.Message : Escaped.Of(reason.Message);
    }
}
```

### The host

The WebSocket transport is a Kestrel application of its own, started on its own port; it is not
mapped into an ASP.NET Core pipeline. A page's upgrade is refused 403 unless its `Origin` is the
server's own or one `Origins` lists, exactly; a client outside a browser sends none. Bead opens no
port for its metrics, so the host serves the registry's text on `/metrics`, from a small ASP.NET
Core application on a port apart.

The transport also bounds what each connection sends it. Each bound has a default, which an option
of `WebSocketTransportServerOptions` changes. A message is held to `MaximumMessageBytes`,
16,778,240 bytes, and to `MaximumMessageFrames`, 16,384 frames. The bytes of the messages still
arriving are held to `MessageBytesBudget`, 256 MiB across the connections. A message must come at
`MinimumBodyBytesPerSecond`, 240 bytes a second, at least, once `BodyGracePeriod`, its first
5 seconds, has passed. [Survive a dropped connection](cookbook-realtime.md#survive-a-dropped-connection)
tells which connection each closes.

`dotnet/Program.cs`:

```csharp
using System.Text.Json;
using Bead;
using Bead.Transport.WebSockets;
// ASP.NET Core comes with FrancisDesjardins.Bead.Transport.WebSockets, which references its framework
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using StationHost;

// StationService over WebSocket on 127.0.0.1, and its metrics on /metrics, a port apart: its first
// line on the standard output says both ports, {"port":n,"metrics":m}; it serves until its
// standard input closes. `dotnet run -- 8080` serves on 8080, no argument on any free port.
var port = args.Length > 0 ? ushort.Parse(args[0], System.Globalization.CultureInfo.InvariantCulture) : (ushort)0;

var metrics = new MetricsRegistry();

await using var webSocket = new WebSocketTransportServer(new WebSocketTransportServerOptions
{
    // ! a page's upgrade is refused 403 unless its Origin is the server's own or one listed here,
    // exactly; a client outside a browser sends none
    Origins = ["http://localhost:5173"],
});
await using var server = new Server<string>(webSocket, new ServerOptions { MetricsRegistry = metrics });

server.Router.Error += (reason, connectionHandle) =>
{
    Console.Error.Write($"server: {connectionHandle ?? "no connection"}: {Lines.Of(reason)}\n");
};
server.Transport.Error += (reason, connectionHandle) =>
{
    Console.Error.Write($"server: {(connectionHandle.Length == 0 ? "no connection" : connectionHandle)}: {Lines.Of(reason)}\n");
};
server.Transport.Refusal += (refusal) =>
{
    Console.Error.Write($"server: refused {refusal.Status} {refusal.Reason}\n");
};

StationResolvers.Offer(server);

var address = await webSocket.Start(new TransportServerStartOptions { Address = "127.0.0.1", Port = port, FindOpenPort = port == 0 });

// * Bead opens no port for its metrics: the application serves the registry's text where it likes
var builder = WebApplication.CreateSlimBuilder();

builder.WebHost.UseUrls("http://127.0.0.1:0");
// its first line on the standard output is the ports', not the host's log
builder.Logging.ClearProviders();

await using var application = builder.Build();

application.MapGet("/metrics", () =>
{
    var exposition = metrics.Exposition();

    return Results.Text(exposition.Text, exposition.ContentType);
});
await application.StartAsync();

var metricsPort = new Uri(application.Urls.First()).Port;

await Console.Out.WriteAsync($"{JsonSerializer.Serialize(new Dictionary<string, int> { ["port"] = address.Port, ["metrics"] = metricsPort })}\n");
await Console.Out.FlushAsync();

await Console.In.ReadToEndAsync();
await application.StopAsync();
```

From `dotnet/`, build it and start it on port 8080:

```sh
dotnet build -c Release
dotnet run -c Release -- 8080
```

The build ends with `0 Warning(s)` and `0 Error(s)`. The server's first line says its two ports,
the metrics port chosen free:

```text
{"port":8080,"metrics":50984}
```

It serves until its standard input closes.

## 7. Write the TypeScript client

The client is a Node project in `typescript/`, which Node runs as it is written: Node strips the
types and runs `src/main.ts` and the generated `.ts`, so the compiler only checks. Write its
`package.json` with its scripts, then, from `typescript/`, install the release's tarball by path
and what the client runs on:

```sh
cd ../typescript
npm install --save-exact ../bead-release-0.19.0/francisdesjardins-bead-0.19.0.tgz
npm install --save-exact @bufbuild/protobuf@2.17.0
npm install --save-dev --save-exact typescript@7.0.2 esbuild@0.28.2 @types/node@24.19.5
```

The tarball carries JavaScript and declarations for the `@francisdesjardins/bead` subpaths.
`@bufbuild/protobuf` is what the generated messages run on. esbuild bundles the page alone; npm 11
can warn that its install script is not in `allowScripts`, and the page builds without that script.
The client in Node runs on Node's global `WebSocket`, so it takes no `ws`.

`typescript/package.json`:

```json
{
  "name": "station-client",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node src/main.ts",
    "check": "tsc --noEmit && tsc --noEmit -p tsconfig.page.json",
    "build:page": "esbuild src/page.ts --bundle --platform=browser --format=esm --target=es2024 --outfile=dist/page.js"
  },
  "engines": {
    "node": ">=24.9"
  },
  "dependencies": {
    "@bufbuild/protobuf": "2.17.0",
    "@francisdesjardins/bead": "file:../bead-release-0.19.0/francisdesjardins-bead-0.19.0.tgz"
  },
  "devDependencies": {
    "@types/node": "24.19.5",
    "esbuild": "0.28.2",
    "typescript": "7.0.2"
  }
}
```

`typescript/tsconfig.json` is what `beadc init` writes for a TypeScript service, with the page left
to its own options. `skipLibCheck` is needed: three of the tarball's declarations name the DOM's
types, which a Node project's `lib` leaves out.

```jsonc
{
  // Node's own TypeScript: it strips the types and runs the source, so the compiler only checks.
  "compilerOptions": {
    "strict": true,
    "target": "esnext",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "noEmit": true,
    "lib": ["ES2024", "ESNext.Disposable", "ESNext.Iterator"],
    "types": ["node"],
    "skipLibCheck": true,
  },
  "include": ["src/**/*", "gen/**/*"],
  // the page has its own options, with the DOM's types
  "exclude": ["src/page.ts"],
}
```

`typescript/tsconfig.page.json`, the page's, with the browser's types:

```jsonc
{
  // the page: the browser's types, and no Node's; esbuild bundles it
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "lib": ["ES2024", "ESNext.Disposable", "ESNext.Iterator", "DOM"],
    "types": [],
  },
  "include": ["src/page.ts", "gen/**/*"],
  "exclude": [],
}
```

### In Node

The client registers its answer to `promptOperator` before it connects, since the server may ask
as soon as a call is under way. A call stays curried, `station.getStationStatus(payload)()`: the
second call sends it, with its options when it has any. The window of 1 credits the next sample
only once the callback before it has settled, the promise it returns included. It connects by
`127.0.0.1`, the address the server listens on. When Node can resolve the optional `undici`
package, the default client dials `localhost` and names under `.localhost` on the loopback without
using a proxy or a name resolver
([the transport](../../implementations/typescript/README.md#the-transport)).

A connect checks, in this order, the client's disposal, the timeout, the port, the host, the path,
the upgrade credential, the client's state and the caller's signal
([the specification](../../spec/spec.md), 15.15). The first that fails refuses the connect before it
dials, and changes nothing of the client. The port is a whole number from 0 to 65,535; any other is a
`ProgrammerError`. A host that is no host name, `bad host` for example, is a `ConnectError` whose
message, `the host given is no host name a client dials`, does not repeat it.

Each piece of a peer's text the client prints goes through `escapedOf`: the server's question, its
answer, a failure's detail, and each word of a violation. A `PAYLOAD_INVALID`'s violations are read
from the failure by `violationsOf`, never from its message.

`typescript/src/main.ts`:

```ts
// StationService's TypeScript client, in Node: it answers promptOperator, calls getStationStatus
// with a valid, an invalid and an unknown station, and follows watchTelemetry at a window of 1.
// `node src/main.ts <port>`.

import { setTimeout as sleep } from 'node:timers/promises';
import {
  escapedOf,
  FailureError,
  FailureScope,
  ProtocolCode,
} from '@francisdesjardins/bead/client';
import { type IViolation, violationsOf } from '@francisdesjardins/bead/service';
import { createWebSocketClient } from '@francisdesjardins/bead/websocket-client';
import { StationClient, StationFailures } from '../gen/station/v1/station_bead.ts';

// how long each telemetry callback holds itself: longer than the server's period, so samples pile up
const HOLD_MS = 50;

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

// * a peer's text goes through escapedOf before it is printed: one line, and no control sequence
// reaches the terminal (spec 7.7)
const violationLineOf = ({ fieldPath, message, ruleId }: IViolation): string => {
  return `${escapedOf(fieldPath ?? '')}: ${escapedOf(message ?? '')} (${escapedOf(ruleId)})`;
};

// a PAYLOAD_INVALID's violations, read from its detail by violationsOf, never from its message
const violationsLineOf = (error: FailureError): string => {
  const { more = 0, violations } = violationsOf(error);

  if (violations.length === 0) {
    return escapedOf(error.detail);
  }

  return `${violations.map(violationLineOf).join('; ')}${more > 0 ? `, and ${String(more)} more` : ''}`;
};

const isPayloadInvalid = (error: unknown): error is FailureError => {
  return (
    error instanceof FailureError &&
    error.scope === FailureScope.PROTOCOL &&
    error.code === ProtocolCode.PAYLOAD_INVALID
  );
};

const port = Number(process.argv[2]);

await using client = createWebSocketClient();
// * a window of 1: the next sample comes once the callback before it has settled
const station = new StationClient(client, { windows: { watchTelemetry: 1 } });

// ! registered before connect: the server may ask as soon as a call is under way
let prompts = 0;

station.on('promptOperator', async (request, response) => {
  prompts += 1;
  say(`client: promptOperator asked "${escapedOf(request.payload.question)}"`);

  await response({ acknowledged: true, note: 'checked by Node' });
});

await client.connect({ host: '127.0.0.1', port });

// 1. a valid request: the server prompts the operator, then answers
const status = await station.getStationStatus({ stationId: 'ST-001' })();

say(
  `client: getStationStatus ST-001 answered online=${status.online} operatorAnswer="${escapedOf(status.operatorAnswer)}" (prompts so far: ${prompts})`
);

// 2. a request its rules refuse: PAYLOAD_INVALID, before the resolver, so no prompt
try {
  await station.getStationStatus({ stationId: 'station one' })();
  say('client: getStationStatus "station one" answered, unexpectedly');
} catch (error) {
  if (isPayloadInvalid(error)) {
    say(
      `client: getStationStatus "station one" refused PAYLOAD_INVALID, ${violationsLineOf(error)} (prompts so far: ${prompts})`
    );
  } else {
    throw error;
  }
}

// 3. a station the server does not know: the service's own failure
try {
  await station.getStationStatus({ stationId: 'ST-999' })();
} catch (error) {
  if (StationFailures.is(error, 'UNKNOWN_STATION')) {
    say(
      `client: getStationStatus ST-999 failed UNKNOWN_STATION, ${escapedOf(error.detail)} (prompts so far: ${prompts})`
    );
  } else {
    throw error;
  }
}

// 4. the subscription, paced: one callback at a time, the latest sample after each
const SAMPLES = 20;
const received: number[] = [];
let inFlight = 0;
let most = 0;
const last = Promise.withResolvers<void>();

const registration = await station.notifications.watchTelemetry(
  { stationId: 'ST-001', samples: SAMPLES },
  async (sample) => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    received.push(sample.sequence);
    await sleep(HOLD_MS);
    inFlight -= 1;

    if (sample.sequence === SAMPLES) {
      last.resolve();
    }
  }
)();

await last.promise;
await registration.unregister();

say(
  `client: watchTelemetry ST-001 received sequences ${received.join(' ')} of ${SAMPLES} sent, at most ${most} callback at a time`
);

// 5. a subscription its rules refuse
try {
  await station.notifications.watchTelemetry({ stationId: 'ST-001', samples: 50 }, () => {})();
} catch (error) {
  if (isPayloadInvalid(error)) {
    say(`client: watchTelemetry samples=50 refused PAYLOAD_INVALID, ${violationsLineOf(error)}`);
  } else {
    throw error;
  }
}

await client.disconnect();
```

From `typescript/`, check it, then run it against the server:

```sh
npm run check
node src/main.ts 8080
```

It prints:

```text
client: promptOperator asked "Read ST-001's status?"
client: getStationStatus ST-001 answered online=true operatorAnswer="acknowledged: checked by Node" (prompts so far: 1)
client: getStationStatus "station one" refused PAYLOAD_INVALID, station_id: does not match regex pattern `^ST-[0-9]{3}$` (string.pattern) (prompts so far: 1)
client: getStationStatus ST-999 failed UNKNOWN_STATION, no station ST-999 (prompts so far: 1)
client: watchTelemetry ST-001 received sequences 1 4 8 11 14 18 20 of 20 sent, at most 1 callback at a time
client: watchTelemetry samples=50 refused PAYLOAD_INVALID, samples: must be greater than or equal to 1 and less than or equal to 20 (int32.gte_lte)
```

What each line shows:

- **The request, valid.** The server's `promptOperator` reaches the client while
  `getStationStatus` waits, and the answer comes back into the resolver's result.
- **The request, refused by its rules.** `PAYLOAD_INVALID`, with each violation's field, its
  words and its rule, as `violationsOf` reads them. The prompt count stays 1: the resolver never
  ran. The TypeScript client judges no request by default, so the server judged it.
- **The service's own failure.** `StationFailures.is(error, 'UNKNOWN_STATION')`, with the detail
  the resolver wrote.
- **The paced subscription.** Twenty samples sent 10 ms apart, a 50 ms callback, a window of 1:
  never two callbacks at once, and the last sample always arrives. The samples between were
  replaced by newer ones of the same key while they waited. Which ones arrive varies from run to
  run.

### In a page

The page answers `promptOperator` with a dialog, so the operator answers while the server's call
waits, and shows the latest sample as it comes. A call waits 5 seconds for its answer when given
no timeout. `getStationStatus` waits on the operator, so the page gives it 60 seconds, longer than
the server's 30 for its command.

`typescript/src/page.ts`:

```ts
// StationService's TypeScript client, in a page: the operator answers promptOperator in a dialog,
// and the page shows the status and the latest telemetry. The server's port is the page's `?port=`.

import { FailureError, ProtocolCode } from '@francisdesjardins/bead/client';
import { createWebSocketClient } from '@francisdesjardins/bead/websocket-client';
import { StationClient } from '../gen/station/v1/station_bead.ts';

const log = (line: string): void => {
  const item = document.createElement('li');

  item.textContent = line;
  document.querySelector('#log')?.append(item);
};

const port = Number(new URLSearchParams(location.search).get('port') ?? '8080');
const client = createWebSocketClient();
const station = new StationClient(client, { windows: { watchTelemetry: 1 } });

// * the operator answers while the server's call waits for it
station.on('promptOperator', async (request, response) => {
  const acknowledged = window.confirm(request.payload.question);

  log(`promptOperator: "${request.payload.question}" answered ${acknowledged}`);
  await response({ acknowledged, note: 'from the page' });
});

// ! the server must list this page's origin in its Origins, or it refuses the upgrade with 403: the
// page is not served from the server's own origin
await client.connect({ host: '127.0.0.1', port });

// ! a call waits 5 s for its answer when none is given: this one waits on a person, past the
// server's 30 s for the command
const status = await station.getStationStatus({ stationId: 'ST-001' })({ timeout: 60_000 });

log(`getStationStatus: online=${status.online} operatorAnswer="${status.operatorAnswer}"`);

try {
  await station.getStationStatus({ stationId: 'station one' })();
} catch (error) {
  if (error instanceof FailureError && error.code === ProtocolCode.PAYLOAD_INVALID) {
    log(`getStationStatus "station one": PAYLOAD_INVALID`);
  } else {
    throw error;
  }
}

const latest = document.querySelector('#latest');
const done = Promise.withResolvers<void>();

await using registration = await station.notifications.watchTelemetry(
  { stationId: 'ST-001', samples: 20 },
  async (sample) => {
    if (latest !== null) {
      latest.textContent = `#${sample.sequence}: ${sample.temperatureCelsius.toFixed(1)} °C`;
    }

    // a frame's paint before the next sample: the window holds it until this settles
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
    });

    if (sample.sequence === 20) {
      done.resolve();
    }
  }
)();

await done.promise;
log(`watchTelemetry: last ${latest?.textContent ?? ''}`);
document.body.dataset.done = 'true';
```

`typescript/index.html`:

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Station</title>
  </head>
  <body>
    <p id="latest">no telemetry yet</p>
    <ul id="log"></ul>
    <script type="module" src="dist/page.js"></script>
  </body>
</html>
```

This page is not served from the server's own origin, so `Origins` must list the page's. It names
`http://localhost:5173`, and the page is served from exactly that origin. Node sends no origin, so
its client needs none listed. The same page from
`http://127.0.0.1:5173` is refused 403 `origin-refused`, which the server's `Refusal` event
reports. The page's `WebSocket` reads nothing past its close, 1006.

No server selects a subprotocol, so a page's `connect` names none: the client given none offers
none. One given `protocols` fails its connect, since the server's upgrade names none of what it
offered ([the specification](../../spec/spec.md#websocket), 15.2).

Build it and serve the `typescript/` folder from `http://localhost:5173` with any static server
that serves `index.html` and `dist/page.js`, then open `http://localhost:5173/?port=8080`:

```sh
npm run build:page
```

The dialog asks "Read ST-001's status?"; once it is accepted the page lists:

```text
promptOperator: "Read ST-001's status?" answered true
getStationStatus: online=true operatorAnswer="acknowledged: from the page"
getStationStatus "station one": PAYLOAD_INVALID
watchTelemetry: last #20: 22.0 °C
```

A page on the public network that reaches a server on the loopback or a private address goes through
the browser's Local Network Access. Chrome and Firefox ask the user's permission, in a secure context
alone. [The support matrix](../support.md) gives what each browser was measured to do.

### When the operator is slow

Two timeouts meet in `getStationStatus`: the client's for its call, 5 seconds unless the call
gives one, and the server's for its command, 30 seconds here. Run against this server, an operator
who takes 6 seconds and one silent past 30 seconds give:

- **A call left at its 5 seconds** rejects with `TimeoutError`, from
  `@francisdesjardins/bead/client`, its message `no answer came in 5000 milliseconds`, while the
  operator is still answering. The server's command still takes the late answer, and the
  resolver's answer to the call that gave up raises no error.
- **The same call given `{ timeout: 60_000 }`** gets its answer once the operator has.
- **An operator silent past 30 seconds** fails the server's command with `TimeoutException`,
  `no answer came in 30000 milliseconds`. The resolver catches it and answers `no answer`, which
  the call waiting 60 seconds receives. The connection stays open: a command that times out closes
  its connection only when `ServerOptions.CloseOnCommandTimeout` or the command's
  `CommandOptions.CloseOnTimeout` says so. The operator's late answer is dropped, with no error on
  either side.

So the page gives `getStationStatus` 60 seconds, longer than the server's 30 for its command.

## 8. Read the metrics

The server counts what it answers and the commands it makes. Once the Node client and the page
have run, `GET /metrics` on its metrics port, the second of its first line's two, answers
`text/plain; version=0.0.4; charset=utf-8`. The exposition writes a series for every outcome and
every code, most of them 0; its call and notification lines that count something read (the
notifications sent vary by run, as the samples received do):

```text
bead_client_call_handled_total{service="1",procedure="promptOperator",type="command",outcome="result"} 2
bead_notifications_sent_total{service="1",procedure="watchTelemetry",outcome="sent"} 27
bead_server_call_handled_total{service="1",procedure="getStationStatus",type="request",outcome="result"} 2
bead_server_call_handled_total{service="1",procedure="getStationStatus",type="request",outcome="failure",code="PAYLOAD_INVALID"} 2
bead_server_call_handled_total{service="1",procedure="getStationStatus",type="request",outcome="failure",code="application"} 1
bead_server_call_handled_total{service="1",procedure="watchTelemetry",type="request",outcome="result"} 2
bead_server_call_handled_total{service="1",procedure="watchTelemetry",type="request",outcome="failure",code="PAYLOAD_INVALID"} 1
```

The server's own commands count as `bead_client_*`: a role, not a side. A sample replaced while it
waited is never sent, and is not counted sent. The exposition also holds the
`bead_*_call_started_total` counters and the `bead_*_call_duration_seconds` histograms.

## Where to go next

- [Real-time recipes](cookbook-realtime.md): a `JWT` and admission hooks, a connection's life and
  its reconnection, Prometheus in .NET, and Chrome's DevTools on a page's client.
- [How Bead fits together](architecture-overview.md): from the `.proto` to what runs, and Bead
  beside gRPC-Web, Connect and SignalR.
- **Breaking changes in CI**: `./beadc.sh breaking --against-ref <ref>` compares the contract
  with the one at a git ref ([Breaking](../../builder/README.md#breaking)).
- **The same procedures over HTTP and JSON**: `gateway: {}` on an output, and `openapi.out` for
  the OpenAPI document ([HTTP and the OpenAPI document](../../builder/README.md#http-and-the-openapi-document)).
- [`examples/hello`](../../examples/hello): the same three kinds of call, served in TypeScript, C#
  and Rust.
