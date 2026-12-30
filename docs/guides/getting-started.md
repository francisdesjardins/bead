# Getting started: a C# server and a TypeScript client

If you have never used Bead, start with [Your first service](first-service.md). This guide is the complete
project that follows it. From an empty folder, you build a C# (.NET 10) server and a TypeScript client that
talk, in Node and in a browser page. It uses Bead 0.22.1. The files are those of a project built and run
this way outside the repository, and the outputs are what it printed.

> Bead's libraries come from its GitHub release and `beadc` from GitHub's container registry. Nothing is
> on npm, NuGet or crates.io yet ([Installing Bead](installing.md)). Bead has not run in production, and
> a minor release may break before 1.0.0. The [support matrix](../support.md) says what each side has.

## What you build

One service, `StationService`, with three kinds of call:

1. A request, `GetStationStatus`. Its payload carries
   [protovalidate](https://github.com/bufbuild/protovalidate) rules. If a request breaks them, the client
   gets `PAYLOAD_INVALID` and your code never runs.
2. A command, `PromptOperator`. In the middle of answering, the server calls its client back and waits for
   the answer.
3. A paced subscription, `WatchTelemetry`. The server sends samples and the client takes them at its own
   pace. A sample still waiting is replaced by a newer one, so a slow client gets the latest value and no
   backlog.

The server and the client talk over WebSocket.

## What you need

- Docker with Buildx, to verify and run beadc's image. Podman also runs it, if you set `BEADC_ENGINE`.
- GitHub's CLI, signed in with `gh auth login` or a token in `GH_TOKEN`, cosign 3 and Git, for the checks.
- `sha256sum`, or `Get-FileHash` in PowerShell.
- The .NET 10 SDK for the server, and Node 24.9 or later with npm for the client.
- bash 3.2 or later, or PowerShell 7.6 or later (`pwsh`, not Windows PowerShell).

You end up with this:

```text
station/                  your project
├── beadc.sh, beadc.ps1, beadc.yaml, buf.yaml
├── bead-release-0.22.1/  the release's tarball, packages and SHA256SUMS, checked
├── proto/station/v1/station.proto
├── generated/station.blueprint.json
├── dotnet/               the C# server; dotnet/generated/ is beadc's
└── typescript/           the TypeScript client; typescript/generated/ is beadc's
```

## 1. Pin beadc's image

`beadc` comes as an image that holds everything it runs, so you install no protobuf tools yourself. First
check that the image really is Bead's, then pin it by its digest. Run this in a folder of its own, outside
`station/`:

<!-- verify-image -->

```sh
v=0.22.1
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
$v = '0.22.1'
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

The block clones the repository to learn which commit the tag names, and checks that it is on `main`. Then
it checks who built the image, with `gh attestation verify`, and its signature, with `cosign verify`. Only
when everything passes does it set `BEADC_IMAGE`. If a check fails, it says why and changes nothing.

Keep the digest it gives you. Your CI and your shells set `BEADC_IMAGE` to it. A tag can be moved to
another image, and a digest cannot.

Now pull it and ask what it holds:

```sh
docker pull "$BEADC_IMAGE"
docker run --rm "$BEADC_IMAGE" version
```

```powershell
# in PowerShell 7.6 (pwsh)
docker pull $env:BEADC_IMAGE
docker run --rm $env:BEADC_IMAGE version
```

It prints each tool's version, and the version of the protocol it writes for:

```text
beadc 0.22.1
buf 1.76.0
protobuf-es 2.17.0
protoplugin 2.17.0
protoc-gen-es 2.17.0
protoc 36.2
protoc-gen-buffa 0.9.2
format bead-blueprint/1
spec 0.25.0
options 58500
```

For another release, use [the general block](../../builder/README.md#the-image-and-its-wrappers) with its
version.

## 2. Start the project

You run beadc through a small script, `beadc.sh` or `beadc.ps1`, which starts the image `BEADC_IMAGE`
names. The image prints both, and you commit them with your project.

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

`init station` says what it wrote. In bash:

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

In PowerShell the list also has `wrote beadc.sh`, and `kept` names `beadc.ps1` alone.

You now have a contract to edit, `proto/station/v1/station.proto`, and `beadc.yaml`, which says what to
generate from it. The outputs come in step 4. `.beadc/include/` holds copies of the imported options, for
your editor, and git ignores it. `init` never writes over a file you have.

For a service in one language, `init --language` writes the whole thing. This one has two languages, so we
write the rest by hand.

`./beadc.sh version` tells you what the script runs. Without `BEADC_IMAGE`, it pulls
`ghcr.io/francisdesjardins/beadc:0.22.1`. If your execution policy refuses `beadc.ps1`, use
`pwsh -ExecutionPolicy Bypass -File ./beadc.ps1 generate`.

## 3. Write the contract

Replace `proto/station/v1/station.proto` with the service below. Bead's options say what each `rpc` is:

- `(bead.service)` gives the service its `id` and `revision`, says who may call it (`none` means anyone
  connected), and names the enum of its own failures.
- `(bead.procedure)` gives each procedure its `id`, which goes on the wire in place of its name. On its
  own, it makes a plain request. With `command: {}`, the server makes the call and the client answers.
  With `notifies`, the request opens a subscription: its result says it is open, and the notifications
  carry the message you name.
- The `buf.validate` rules on a request's fields go into the code of each side. The server checks every
  request by them. The TypeScript client checks none by default.
  [Payload rules](../../builder/README.md#payload-rules) lists those beadc supports.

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

`beadc check` tells you when something is wrong and where. For example, an `rpc` may not use `stream`, and
each needs its `(bead.procedure)`. With `WatchTelemetry` returning `stream TelemetrySample` and
`PromptOperator`'s body emptied, it says:

```text
proto/station/v1/station.proto:28:3: error PROCEDURE_OPTIONS: station.v1.StationService.PromptOperator has no (bead.procedure): its id cannot be guessed
proto/station/v1/station.proto:31:3: error STREAM_RESERVED: station.v1.StationService.WatchTelemetry streams, which Bead keeps for its own streams
```

[The rules](../../builder/README.md#the-rules) lists them all.

## 4. Say what each language gets

Here the C# side serves and the TypeScript side calls, so each output asks for its half only: `server: {}`
or `client: {}`. Add the `outputs` to `beadc.yaml`:

```yaml
# beadc.yaml: the contract station, which beadc init wrote. ./beadc.sh blueprint (or
# ./beadc.ps1 blueprint) writes its blueprint, and check holds it to beadc's rules.
version: 1 # the file's format
init:
  beadc: 0.22.1 # the beadc whose templates wrote this folder's files
  name: station
contract:
  version: 0.1.0 # the contract's release, SemVer 2.0.0; its owner moves it at each release
source:
  proto: [proto]
blueprint: generated/station.blueprint.json
outputs:
  # the C# side serves: the server class alone, no StationClient
  - language: csharp
    out: dotnet/generated
    server: {}
  # the TypeScript side calls: the client class alone, no StationServer
  - language: typescript
    out: typescript/generated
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

`generate` writes the blueprint, `generated/station.blueprint.json`, and each output:

| Output                              | Files                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| C#, `dotnet/generated/`             | `Station/V1/StationBead.cs` (Bead's server code), `Station/V1/Station.cs` (protoc's messages), `Bead/Protobuf/Options.cs`      |
| TypeScript, `typescript/generated/` | `station/v1/station_bead.ts` (Bead's client code), `station/v1/station_pb.ts` (protoc-gen-es's messages), `bead/options_pb.ts` |

Bead's own files, `StationBead.cs` and `station_bead.ts`, say at the top which release wrote them.
`StationBead.cs` opens with:

```text
// @generated by beadc 0.22.1 from proto/station/v1/station.proto: bead-blueprint/1, spec 0.25.0.
// Do not edit: regenerate with beadc.
// Messages: protoc 36.2, for Google.Protobuf 3.36.2 or later.
```

[The names](../../builder/README.md#the-names) follow the `.proto`. `StationService` becomes `Station`, the
`rpc` `GetStationStatus` becomes `getStationStatus` in TypeScript, and the failure
`STATION_FAILURE_UNKNOWN_STATION` becomes `UNKNOWN_STATION`. In each output you find:

| C#, namespace `Station.V1`                                                                                      | TypeScript                                                                   |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `StationProcedures.GetStationStatus`, `.PromptOperator`, `.WatchTelemetry`, `.All`                              | `StationProcedures.getStationStatus`, `.promptOperator`, `.watchTelemetry`   |
| `StationFailures.GetStationStatus.UnknownStation`, `StationFailures.Is(exception, failure)`                     | `StationFailures.is(error, 'UNKNOWN_STATION')`                               |
| `StationServer`: `On`, `To`, `ToEach`, `ToOthers`, `Notify`, `Outbound`, `Offer`, `ProceduresWithoutResolver()` | `StationClient`: `getStationStatus`, `watchTelemetry`, `notifications`, `on` |
| `StationCommands.PromptOperator`, `StationNotifiers.WatchTelemetry`, `StationAdmissions`                        | `StationClientOptions`, `StationWindows`                                     |
| `StationOutbound`: what the service sends, which its resolvers are given                                        | `stationDefiners`: the types of a command's resolver, in a file of its own   |
| `StationResolvers`: a resolver for each procedure the server answers                                            | `StationCommandResolvers`: a resolver for each command the client answers    |

Commit the generated files. `generate --check` in your CI fails when they no longer match the `.proto`.

## 5. Take the release's files

Download the libraries and check them before you install anything. This is
[Installing Bead's block](installing.md#check-the-releases-archives) for 0.22.1. Run it from `station/`:

```sh
(
  # stops at the first check that fails, and leaves your shell open
  set -eu
  gh release download v0.22.1 --repo francisdesjardins/bead \
    --pattern '*.tgz' --pattern '*.nupkg' --pattern SHA256SUMS --dir bead-release-0.22.1
  cd bead-release-0.22.1
  sha256sum --check SHA256SUMS
  for archive in *.tgz *.nupkg SHA256SUMS; do
    gh attestation verify "$archive" --repo francisdesjardins/bead \
      --signer-workflow francisdesjardins/bead/.github/workflows/packages.yml \
      --source-ref refs/tags/v0.22.1 --deny-self-hosted-runners
  done
)
```

`sha256sum` prints a line a file, each `OK`:

```text
francisdesjardins-bead-0.22.1.tgz: OK
FrancisDesjardins.Bead.Core.0.22.1.nupkg: OK
FrancisDesjardins.Bead.Protobuf.0.22.1.nupkg: OK
FrancisDesjardins.Bead.Transcoding.0.22.1.nupkg: OK
FrancisDesjardins.Bead.Transcoding.Http.0.22.1.nupkg: OK
FrancisDesjardins.Bead.Transport.Amqp.0.22.1.nupkg: OK
FrancisDesjardins.Bead.Transport.Http.0.22.1.nupkg: OK
FrancisDesjardins.Bead.Transport.Mqtt.0.22.1.nupkg: OK
FrancisDesjardins.Bead.Transport.WebSockets.0.22.1.nupkg: OK
```

`gh attestation verify` prints nothing when it succeeds outside a terminal. If a file did not come from
Bead's packages workflow at tag `v0.22.1`, the block fails.
[Installing Bead](installing.md#check-the-releases-archives) has the PowerShell equivalent.

The server and the client install from this folder. Their other dependencies come from nuget.org and npm.

## 6. Write the C# server

The server is a console project in `dotnet/`. Start with `dotnet/nuget.config`, which takes Bead's packages
from the release's folder and everything else from nuget.org:

```xml
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="bead-release" value="../bead-release-0.22.1" />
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

`dotnet/StationServer.csproj` names the two packages the server calls:

```xml
<Project Sdk="Microsoft.NET.Sdk">
  <!-- StationService's C# server, over WebSocket, generated by beadc into generated/ from ../proto. -->
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <ImplicitUsings>enable</ImplicitUsings>
    <RootNamespace>StationHost</RootNamespace>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="FrancisDesjardins.Bead.Protobuf" Version="0.22.1" />
    <PackageReference Include="FrancisDesjardins.Bead.Transport.WebSockets" Version="0.22.1" />
  </ItemGroup>
</Project>
```

`FrancisDesjardins.Bead.Transport.WebSockets` brings Bead's core and ASP.NET Core's framework with it. The
generated code calls `FrancisDesjardins.Bead.Protobuf`, which brings `Google.Protobuf`.

### The resolvers

The resolvers are the service code you write. Each is a static class in a file of its own, with one method,
`Of`. It is given your application's dependencies and what the service sends, a `StationOutbound`, and it
returns the resolver. `dotnet/Dependencies.cs` holds the dependencies, here the stations the server knows:

```csharp
namespace StationHost;

/// <summary>What the resolvers are given, made in <c>Program.cs</c>. A database or another client goes here too.</summary>
internal sealed class Dependencies(IReadOnlySet<string> stations)
{
    /// <summary>The ids of the stations this server knows.</summary>
    public IReadOnlySet<string> Stations { get; } = stations;
}
```

`GetStationStatus` refuses a station it does not know, with the service's own failure. Otherwise it sends
`PromptOperator` to the client that called, by `station.To(request.ConnectionHandle)`, waits for the answer,
then replies. A command waits 5 seconds by default. A person is slower than that, so this one waits 30. If no
answer comes, the resolver catches the `TimeoutException` and answers anyway. Uncaught, it would end the call
with `PROCEDURE_FAILED`.

The operator's note comes from the client, so the server prints it through `Escaped.Of`. It stays on one
line, and no control sequence in it reaches your terminal.

`dotnet/Resolvers/Station/GetStationStatus.cs`:

```csharp
using Bead;
using Station.V1;

namespace StationHost.Resolvers.Station;

/// <summary>The resolver of <c>getStationStatus</c>.</summary>
internal static class GetStationStatus
{
    /// <summary>Answers a known station's status, once the caller's operator has been asked.</summary>
    public static ServiceResolverCallback<GetStationStatusRequest, GetStationStatusResponse, StationFailures.GetStationStatus> Of(Dependencies dependencies, StationOutbound station)
    {
        return async (request, response) =>
        {
            var stationId = request.Payload.StationId;

            if (!dependencies.Stations.Contains(stationId))
            {
                await response.Fail(StationFailures.GetStationStatus.UnknownStation, $"no station {stationId}");

                return;
            }

            var caller = station.To(request.ConnectionHandle);
            string operatorAnswer;

            try
            {
                // * the command goes to the caller's own connection, mid-call: the call answers once
                // the operator has
                var answer = await caller.Command.PromptOperator(
                    new PromptOperatorRequest { Question = $"Read {stationId}'s status?" },
                    // ! 5 seconds when none is given: a person answers slower than that
                    new CommandOptions { Timeout = TimeSpan.FromSeconds(30) });

                // the note is the peer's text: escaped, it prints as one line (spec 7.7)
                Console.Error.Write($"server: promptOperator answered acknowledged={answer.Acknowledged} note=\"{Escaped.Of(answer.Note)}\"\n");
                operatorAnswer = answer.Acknowledged ? $"acknowledged: {answer.Note}" : "declined";
            }
            // ! a command unanswered in time throws TimeoutException, not FailureException: uncaught,
            // the call answers PROCEDURE_FAILED
            catch (TimeoutException exception)
            {
                Console.Error.Write($"server: promptOperator timed out: {ErrorLine.Of(exception)}\n");
                operatorAnswer = "no answer";
            }

            await response.Answer(new GetStationStatusResponse
            {
                StationId = stationId,
                Online = true,
                OperatorAnswer = operatorAnswer,
            });
        };
    }
}
```

`WatchTelemetry` answers, which opens the subscription, then sends its samples to that connection alone. What
`To` gives is kept for the whole stream, as `caller`. The samples all carry the station's key, which is how a
newer one replaces one that waits.

`dotnet/Resolvers/Station/WatchTelemetry.cs`:

```csharp
using Bead;
using Station.V1;

namespace StationHost.Resolvers.Station;

/// <summary>The resolver of <c>watchTelemetry</c>.</summary>
internal static class WatchTelemetry
{
    // how long the server waits between two samples
    private const int PeriodMs = 10;

    /// <summary>Answers the period, then notifies the samples to the caller's connection alone.</summary>
    public static ServiceNotificationResolverCallback<WatchTelemetryRequest, WatchTelemetryResponse, NoFailure> Of(Dependencies dependencies, StationOutbound station)
    {
        _ = dependencies;

        return async (request, response) =>
        {
            var caller = station.To(request.ConnectionHandle);
            var payload = request.Payload;

            // * the answer subscribes the caller; the notifications follow it
            await response.Answer(new WatchTelemetryResponse { PeriodMs = PeriodMs });

            for (var sequence = 1; sequence <= payload.Samples; sequence += 1)
            {
                await caller.Notify.WatchTelemetry(
                    new TelemetrySample { StationId = payload.StationId, Sequence = sequence, TemperatureCelsius = 20 + (sequence / 10.0) },
                    // a sample past the client's window replaces the one of the same station still
                    // waiting: the client reads the latest, never a backlog
                    new NotifyOptions { Key = payload.StationId });
                await Task.Delay(PeriodMs);
            }
        };
    }
}
```

`dotnet/Resolvers/StationResolversOf.cs` gathers them. The generated `StationResolvers` has a required member
for each procedure, so the compiler refuses a resolver left out:

```csharp
using Station.V1;

namespace StationHost.Resolvers;

/// <summary>StationService's resolvers, a file a procedure.</summary>
internal static class StationResolversOf
{
    /// <summary>The resolvers, over the application's dependencies and what the service sends.</summary>
    public static StationResolvers Of(Dependencies dependencies, StationOutbound station)
    {
        return new()
        {
            GetStationStatus = Station.GetStationStatus.Of(dependencies, station),
            WatchTelemetry = Station.WatchTelemetry.Of(dependencies, station),
        };
    }
}
```

A request that breaks its rules never gets here. The server has already answered `PAYLOAD_INVALID`.

### The host

`WebSocketServer` is a Bead server and its WebSocket transport together. It runs its own Kestrel server on
its own port, apart from any ASP.NET Core application you have. Three things to set up:

- `Origins` lists the pages that may connect, besides those of the server's own origin. A browser from any
  other origin gets a 403. A client outside a browser sends no origin and is not concerned.
- Bead opens no port for its metrics, so this host serves them at `/metrics` from a small ASP.NET Core
  application.
- A signal is yours to hear. The program listens for SIGINT, which Ctrl-C sends, and SIGTERM from before the
  start, and stops the server on either. Bead's server leaves signals alone: with no handler, one ends the
  process at once and cuts its connections. ASP.NET Core's host takes both for itself, so the metrics'
  application is given a `QuietLifetime`, which leaves them to the program.

`ErrorLine.Of` gives an error's message as one line, with nothing in it that acts on your terminal.

The transport also limits the size and the pace of what a connection sends. The defaults are fine here, and
[Survive a dropped connection](cookbook-realtime.md#survive-a-dropped-connection) describes them.

`dotnet/Program.cs`:

```csharp
using System.Runtime.InteropServices;
using System.Text.Json;
using Bead;
using Bead.Transport.WebSockets;
// ASP.NET Core comes with FrancisDesjardins.Bead.Transport.WebSockets, which references its framework
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Station.V1;
using StationHost;
using StationHost.Resolvers;

// StationService over WebSocket on 127.0.0.1, and its metrics on /metrics, a port apart: its first
// line on the standard output says both ports, {"port":n,"metrics":m}; it serves until SIGINT or
// SIGTERM. `dotnet run -- 8080` serves on 8080, no argument on any free port.

// * the run: its last error a line, and exit 1
try
{
    var port = args.Length > 0 ? ushort.Parse(args[0], System.Globalization.CultureInfo.InvariantCulture) : (ushort)0;

    var metrics = new MetricsRegistry();

    var server = new WebSocketServer<string>(new WebSocketServerOptions
    {
        Server = new ServerOptions { MetricsRegistry = metrics },
        Transport = new WebSocketTransportServerOptions
        {
            // ! a page's upgrade is refused 403 unless its Origin is the server's own or one listed here,
            // exactly; a client outside a browser sends none
            Origins = ["http://localhost:5173"],
        },
    });

    server.Router.Error += (reason, connectionHandle) =>
    {
        Console.Error.Write($"server: {connectionHandle ?? "no connection"}: {ErrorLine.Of(reason)}\n");
    };
    server.Transport.Error += (reason, connectionHandle) =>
    {
        Console.Error.Write($"server: {connectionHandle ?? "no connection"}: {ErrorLine.Of(reason)}\n");
    };
    server.Transport.Refusal += (refusal) =>
    {
        Console.Error.Write($"server: refused {refusal.Status} {refusal.Reason}\n");
    };

    // * StationService: its resolvers over the dependencies made here, then offered on the server
    var dependencies = new Dependencies(new HashSet<string> { "ST-001", "ST-002" });
    var station = new StationServer();

    station.On(StationResolversOf.Of(dependencies, station.Outbound));
    station.Offer(server);

    // * Bead opens no port for its metrics: the application serves the registry's text where it likes
    var builder = WebApplication.CreateSlimBuilder();

    builder.WebHost.UseUrls("http://127.0.0.1:0");
    // its first line on the standard output is the ports', not the host's log
    builder.Logging.ClearProviders();
    builder.Services.AddSingleton<IHostLifetime, QuietLifetime>();

    var application = builder.Build();

    application.MapGet("/metrics", () =>
    {
        var exposition = metrics.Exposition();

        return Results.Text(exposition.Text, exposition.ContentType);
    });

    // * SIGINT and SIGTERM, each heard from here on, the start among it
    var stopping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

    void Hear(PosixSignalContext context)
    {
        context.Cancel = true;
        stopping.TrySetResult();
    }

    using var interrupt = PosixSignalRegistration.Create(PosixSignal.SIGINT, Hear);
    using var terminate = PosixSignalRegistration.Create(PosixSignal.SIGTERM, Hear);

    async Task Serve()
    {
        var address = await server.Transport.Start(new TransportServerStartOptions { Address = "127.0.0.1", Port = port, FindOpenPort = port == 0 });

        await application.StartAsync();

        var metricsPort = new Uri(application.Urls.First()).Port;

        Console.Out.Write($"{JsonSerializer.Serialize(new Dictionary<string, int> { ["port"] = address.Port, ["metrics"] = metricsPort })}\n");
        await stopping.Task;
    }

    // the server is stopped even where the metrics' application fails to
    async Task Stop()
    {
        try
        {
            await application.StopAsync();
        }
        finally
        {
            await server.DisposeAsync();
        }
    }

    // ! the first of the two: a signal amid the start waits for nothing
    var ended = await Task.WhenAny(Serve(), stopping.Task);

    // * stopped after a start that failed too, whose reason comes before the stop's
    var stopped = Stop();

    await Task.WhenAny(stopped);
    await ended;
    await stopped;
}
catch (Exception exception)
{
    Console.Error.Write($"server: {ErrorLine.Of(exception)}\n");
    Environment.ExitCode = 1;
}

// in place of the lifetime ASP.NET Core gives a host, which would take the program's signals
internal sealed class QuietLifetime : IHostLifetime
{
    public Task WaitForStartAsync(CancellationToken cancellationToken)
    {
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        return Task.CompletedTask;
    }
}
```

Go into `dotnet/`, build the server and start it on port 8080:

```sh
cd dotnet
dotnet build -c Release
dotnet run -c Release -- 8080
```

The build restores the packages first, then ends with no warning and no error. If the restore fails,
[Installing Bead](installing.md#c) explains the codes. The server's first line gives its two ports. The
metrics port is any free one:

```text
{"port":8080,"metrics":49325}
```

It runs until Ctrl-C or SIGTERM. It then closes each connection with 1001, going away, waits up to 5 seconds
for a client that does not answer, and exits 0. If it cannot start, say because the port is taken, it prints
why on its standard error and exits 1.

## 7. Write the TypeScript client

The client is a Node project in `typescript/`. Node runs the `.ts` files as they are, and the compiler only
checks them. The server keeps its terminal, so open another one in `dotnet/`. Write the `package.json` below,
then install from `typescript/`:

```sh
cd ../typescript
npm install --save-exact ../bead-release-0.22.1/francisdesjardins-bead-0.22.1.tgz
npm install --save-exact @bufbuild/protobuf@2.17.0
npm install --save-dev --save-exact typescript@7.1.2 esbuild@0.28.2 @types/node@24.19.5
```

The generated messages need `@bufbuild/protobuf`. The Node program needs `@types/node` for
`node:timers/promises` and `process`. The page needs esbuild and uses the DOM declarations from
TypeScript. npm may warn about
esbuild's install script, or block it. The page builds without it. The client uses Node's own `WebSocket`,
so it does not need `ws`.

`init station` wrote the contract alone, so git ignores only `.beadc/`. Before your first commit, add
`node_modules/`, `dist/`, `bin/` and `obj/` to `.gitignore`. Commit `bead-release-0.22.1/`: a clone installs
Bead from it, for the server and for the client.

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
    "@francisdesjardins/bead": "file:../bead-release-0.22.1/francisdesjardins-bead-0.22.1.tgz"
  },
  "devDependencies": {
    "@types/node": "24.19.5",
    "esbuild": "0.28.2",
    "typescript": "7.1.2"
  }
}
```

`typescript/tsconfig.json`:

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
  },
  "include": ["src/**/*", "generated/**/*"],
  // the page has its own options, with the DOM's types
  "exclude": ["src/page.ts"],
}
```

`typescript/tsconfig.page.json` is the page's, with the browser's types:

```jsonc
{
  // The page uses the DOM declarations. esbuild bundles it.
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "lib": ["ES2024", "ESNext.Disposable", "ESNext.Iterator", "DOM"],
    "types": [],
  },
  "include": ["src/page.ts", "generated/**/*"],
  "exclude": [],
}
```

### In Node

The client says how it answers `promptOperator` before it connects, since the server may ask as soon as a
call is under way. Two details of the code:

- A call takes its payload, then its options if it has any:
  `station.getStationStatus(payload, { timeout: 60_000 })`. A subscription takes its callback between the two.
- With a window of 1, the next sample is sent only after your callback has finished with the last one,
  including any promise it returns.

What comes from the server is printed through `escapedOf`, for the same reason as on the server. A failure's
message is already escaped, and it gives the violations of a `PAYLOAD_INVALID` on one line. That line is for a
person. A program reads the violations by `violationsOf` and never the message: this client looks at the first
one's `fieldPath` and `ruleId` to know that it was the station's id that broke its pattern.

`typescript/src/main.ts`:

```ts
// StationService's TypeScript client, in Node: it answers promptOperator, calls getStationStatus
// with a valid, an invalid and an unknown station, and follows watchTelemetry at a window of 1.
// `node src/main.ts <port>`.

import { setTimeout as sleep } from 'node:timers/promises';
import { errorLineOf, escapedOf, FailureError, ProtocolCode } from '@francisdesjardins/bead/client';
import { violationsOf } from '@francisdesjardins/bead/service';
import { createWebSocketClient } from '@francisdesjardins/bead/websocket-client';
import { StationClient, StationFailures } from '../generated/station/v1/station_bead.ts';

// how long each telemetry callback holds itself: longer than the server's period, so samples pile up
const HOLD_MS = 50;

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const isPayloadInvalid = (error: unknown): error is FailureError => {
  return error instanceof FailureError && error.isProtocol(ProtocolCode.PAYLOAD_INVALID);
};

// * the run: its last error a line, then exit 1 once it is out
try {
  const port = Number(process.argv[2]);

  await using client = createWebSocketClient();
  // * a window of 1: the next sample comes once the callback before it has settled
  const station = new StationClient(client, { windows: { watchTelemetry: 1 } });

  // ! registered before connect: the server may ask as soon as a call is under way
  let prompts = 0;

  station.on('promptOperator', async (request, response) => {
    prompts += 1;
    // * a peer's text goes through escapedOf before it is printed: one line, and no control sequence
    // reaches the terminal (spec 7.7)
    say(`client: promptOperator asked "${escapedOf(request.payload.question)}"`);

    await response({ acknowledged: true, note: 'checked by Node' });
  });

  await client.connect({ host: '127.0.0.1', port });

  // 1. a valid request: the server prompts the operator, then answers
  const status = await station.getStationStatus({ stationId: 'ST-001' });

  say(
    `client: getStationStatus ST-001 answered online=${status.online} operatorAnswer="${escapedOf(status.operatorAnswer)}" (prompts so far: ${prompts})`
  );

  // 2. a request its rules refuse: PAYLOAD_INVALID, before the resolver, so no prompt
  try {
    await station.getStationStatus({ stationId: 'station one' });
    say('client: getStationStatus "station one" answered, unexpectedly');
  } catch (error) {
    if (!isPayloadInvalid(error)) {
      throw error;
    }

    // a failure's message is one line, escaped already
    say(
      `client: getStationStatus "station one" refused, ${error.message} (prompts so far: ${prompts})`
    );

    // * a program acts on the violation's field and its rule, never on the message
    const [violation] = violationsOf(error).violations;

    if (violation?.fieldPath === 'station_id' && violation.ruleId === 'string.pattern') {
      say('client: a station id is ST- and three digits, as in ST-001');
    }
  }

  // 3. a station the server does not know: the service's own failure
  try {
    await station.getStationStatus({ stationId: 'ST-999' });
  } catch (error) {
    if (!StationFailures.is(error, 'UNKNOWN_STATION')) {
      throw error;
    }

    say(
      `client: getStationStatus ST-999 failed UNKNOWN_STATION, ${escapedOf(error.detail)} (prompts so far: ${prompts})`
    );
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
  );

  await last.promise;
  await registration.unregister();

  say(
    `client: watchTelemetry ST-001 received sequences ${received.join(' ')} of ${SAMPLES} sent, at most ${most} callback at a time`
  );

  // 5. a subscription its rules refuse
  try {
    await station.notifications.watchTelemetry({ stationId: 'ST-001', samples: 50 }, () => {});
  } catch (error) {
    if (!isPayloadInvalid(error)) {
      throw error;
    }

    say(`client: watchTelemetry samples=50 refused, ${error.message}`);
  }
  // * disconnected as it goes out of scope, after a call that failed among them
} catch (error) {
  // where the disconnect failed too, why the run did
  const reason: unknown = error instanceof SuppressedError ? error.suppressed : error;

  process.stderr.write(`client: ${errorLineOf(reason)}\n`, () => {
    process.exit(1);
  });
}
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
client: getStationStatus "station one" refused, server protocol failure 52 PAYLOAD_INVALID: station_id: does not match regex pattern `^ST-[0-9]{3}$` (string.pattern) (prompts so far: 1)
client: a station id is ST- and three digits, as in ST-001
client: getStationStatus ST-999 failed UNKNOWN_STATION, no station ST-999 (prompts so far: 1)
client: watchTelemetry ST-001 received sequences 1 4 8 12 16 20 of 20 sent, at most 1 callback at a time
client: watchTelemetry samples=50 refused, server protocol failure 52 PAYLOAD_INVALID: samples: must be greater than or equal to 1 and less than or equal to 20 (int32.gte_lte)
```

What each line shows:

- The valid request: the server's question reached the client while `getStationStatus` was waiting, and the
  operator's answer is in the result.
- The request that breaks a rule: the failure's message, with the field, the rule's words and the rule. The
  prompt count is still 1, so the resolver never ran. The line after it comes from the violation itself, read
  by `violationsOf`.
- The unknown station: the service's own failure, with the detail the resolver wrote.
- The subscription: twenty samples sent 10 ms apart, for a callback that takes 50 ms. Callbacks never
  overlap, and the last sample always arrives. Newer samples replaced those in between, and which ones you
  see changes from run to run.

If a call fails in a way the client does not expect, it prints the error's line on its standard error and
exits 1. With no server on that port, the line is `client: 1006`, since Node's own `WebSocket` gives no reason.

### In a page

The page answers `promptOperator` with a dialog, and shows the latest sample as it comes. A call waits
5 seconds by default. This one waits for a person, so the page gives it 60, more than the 30 the server
gives its command.

`typescript/src/page.ts`:

```ts
// StationService's TypeScript client, in a page: the operator answers promptOperator in a dialog,
// and the page shows the status and the latest telemetry. The server's port is the page's `?port=`.

import { FailureError, ProtocolCode } from '@francisdesjardins/bead/client';
import { createWebSocketClient } from '@francisdesjardins/bead/websocket-client';
import { StationClient } from '../generated/station/v1/station_bead.ts';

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
const status = await station.getStationStatus({ stationId: 'ST-001' }, { timeout: 60_000 });

log(`getStationStatus: online=${status.online} operatorAnswer="${status.operatorAnswer}"`);

try {
  await station.getStationStatus({ stationId: 'station one' });
} catch (error) {
  if (error instanceof FailureError && error.isProtocol(ProtocolCode.PAYLOAD_INVALID)) {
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
);

await done.promise;
log(`watchTelemetry: last ${latest?.textContent ?? ''}`);
document.body.dataset['done'] = 'true';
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

The page and the server have different origins, so the server's `Origins` must list the page's exactly. It
names `http://localhost:5173`, and the same page from `http://127.0.0.1:5173` is refused. The server's
`Refusal` event says `origin-refused`, while the page only sees its connection close, with 1006.

Do not give `connect` any `protocols`. The server selects none, so the browser would fail the connection.

Build it and serve the `typescript/` folder from `http://localhost:5173` with any static server
that serves `index.html` and `dist/page.js`, then open `http://localhost:5173/?port=8080`:

```sh
npm run build:page
```

The dialog asks "Read ST-001's status?". Accept it, and the page shows:

```text
promptOperator: "Read ST-001's status?" answered true
getStationStatus: online=true operatorAnswer="acknowledged: from the page"
getStationStatus "station one": PAYLOAD_INVALID
watchTelemetry: last #20: 22.0 °C
```

If you later serve the page from a public address while the server is on your machine or a private network,
Chrome and Firefox ask the user's permission first, and only over HTTPS. The
[support matrix](../support.md) says what each browser does.

### When the operator is slow

Two timeouts meet here: the client's for its call, 5 seconds by default, and the server's for its command,
30 seconds in this example. This is what happens against this server:

- The operator takes 6 seconds and the call kept its 5: the call rejects with `TimeoutError`, `no answer
  came in 5000 milliseconds`. The operator's late answer still reaches the server, and nothing fails there.
- The operator takes 6 seconds and the call has `{ timeout: 60_000 }`: it gets its answer.
- The operator says nothing for 30 seconds: the server's command throws `TimeoutException`, the resolver
  catches it and answers `no answer`. The connection stays open, unless you set
  `ServerOptions.CloseOnCommandTimeout` or the command's `CommandOptions.CloseOnTimeout`. A later answer is
  dropped without an error.

## 8. Read the metrics

Once the Node client and the page have run, open `/metrics` on the second port of the server's first line.
Most series are at 0. These are the ones that counted something, and the notifications sent vary from run
to run:

```text
bead_client_call_handled_total{rpc_method="1/promptOperator",rpc_status_code="OK"} 2
bead_notifications_sent_total{rpc_method="1/watchTelemetry"} 26
bead_server_call_handled_total{rpc_method="1/getStationStatus",rpc_status_code="OK"} 2
bead_server_call_handled_total{rpc_method="1/getStationStatus",rpc_status_code="PAYLOAD_INVALID"} 2
bead_server_call_handled_total{rpc_method="1/getStationStatus",rpc_status_code="application"} 1
bead_server_call_handled_total{rpc_method="1/watchTelemetry",rpc_status_code="OK"} 2
bead_server_call_handled_total{rpc_method="1/watchTelemetry",rpc_status_code="PAYLOAD_INVALID"} 1
```

The commands the server made are under `bead_client_*`, since it was the caller. A sample that was replaced
while it waited was never sent, so it is not counted. There are also counters of the calls started and
histograms of how long they took.

## Where to go next

- [Real-time recipes](cookbook-realtime.md): authentication with a `JWT`, sessions, whom to notify,
  reconnection, the test of a resolver, Prometheus, and Chrome's DevTools.
- [How Bead fits together](architecture-overview.md): what runs, and Bead beside gRPC-Web, Connect and
  SignalR.
- To catch breaking changes in CI, `./beadc.sh breaking --against-ref <ref>`
  ([Breaking](../../builder/README.md#breaking)).
- To offer the same procedures over HTTP and JSON, `gateway: {}` on an output
  ([HTTP and the OpenAPI document](../../builder/README.md#http-and-the-openapi-document)).
- [`examples/hello`](../../examples/hello) has the same three kinds of call, served in each language.
