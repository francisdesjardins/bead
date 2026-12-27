# Your first service

Start here if you have never used Bead. You go from an empty folder to a server and a client that talk,
then add a call of your own. Allow about ten minutes, and a little more for the first download, 110 MB.
This guide uses Bead 0.21.0. Its files and outputs come from a project built and run this way.

> Bead's libraries come from its GitHub release and `beadc` from GitHub's container registry. Nothing is
> on npm, NuGet or crates.io yet ([Installing Bead](installing.md)). Bead has not run in production, and
> a minor release may break before 1.0.0.

You need Docker, running, and Node 24.9 or later with npm. Use bash, which Git for Windows includes, or
PowerShell 7.6 or later (`pwsh`, not Windows PowerShell).

## 1. Write the project

`beadc` is Bead's generator. You describe your calls in one file, the contract, and it writes the
TypeScript that carries them. It comes as a Docker image, which a small script runs for you:

```sh
mkdir greeter && cd greeter
docker run --rm ghcr.io/francisdesjardins/beadc:0.21.0 wrapper beadc.sh > beadc.sh
bash beadc.sh init greeter --language typescript --server websocket --client websocket
```

```powershell
# in PowerShell 7.6 (pwsh), not Windows PowerShell
mkdir greeter; cd greeter
docker run --rm ghcr.io/francisdesjardins/beadc:0.21.0 wrapper beadc.ps1 > beadc.ps1
./beadc.ps1 init greeter --language typescript --server websocket --client websocket
```

Before you use the image for real work, [check it and pin it](getting-started.md#1-pin-beadcs-image): that
shows who built it, and protects you from a tag moved to another image.

`init` names each file it writes, then prints `BEADC-TODO.md`, which holds the commands of the next step.
You will open three of the files:

- `proto/greeter/v1/greeter.proto` is the contract. It declares one call, `Echo`.
- `src/resolvers.ts` is the server's side: one function for each call, which answers it.
- `src/calls.ts` is the client's side: it makes each call and prints the answer.

`src/main.ts` starts the server, connects the client to it and makes the calls, all in one program. The
code in `generated/` is beadc's: never edit it.

## 2. Run it

Download Bead's library, which `package.json` expects in `bead-release/`, and check that it arrived whole:

```sh
mkdir -p bead-release && cd bead-release
curl -fsSLO https://github.com/francisdesjardins/bead/releases/download/v0.21.0/francisdesjardins-bead-0.21.0.tgz
curl -fsSLO https://github.com/francisdesjardins/bead/releases/download/v0.21.0/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
cd ..
```

It prints `francisdesjardins-bead-0.21.0.tgz: OK`. PowerShell runs the same lines, except `sha256sum`.
Leave that one out, and run these two after `cd ..`. They print `True`:

```powershell
$sum = (Get-FileHash bead-release/francisdesjardins-bead-0.21.0.tgz).Hash
[bool](Select-String -Path bead-release/SHA256SUMS -Pattern "$sum  francisdesjardins-bead-0.21.0.tgz" -SimpleMatch)
```

[Installing Bead](installing.md#check-the-releases-archives) also checks who made the file. Git ignores
`bead-release/`, so whoever clones your project downloads it again. Now install, check the types and start:

```sh
npm install
npm run check
npm start
```

`npm run check` reports no error, and `npm start` prints, after the command it runs:

```text
.env not found. Continuing without it.
webSocket listens at 127.0.0.1:8411
echo: bead
```

The first line is Node's, and expected: `.env` is where you may put settings, and there is none yet. The
last one is the answer to the client's call. The server keeps running until you press Ctrl-C.

## 3. Add a call of your own

In `proto/greeter/v1/greeter.proto`, add `Greet` after `Echo`, and its two messages after the service. The
brace between them is the service's own, already there:

```proto
  // Greets a name.
  rpc Greet(GreetRequest) returns (GreetResponse) {
    option (bead.procedure) = {id: 2};
  }
}

message GreetRequest {
  string name = 1;
}

message GreetResponse {
  string greeting = 1;
}
```

`Greet` takes one message and answers with another. Its `id` is what a client calls it by, so each call has
its own and keeps it for life. The number after a field, `= 1`, does the same for the field.

Generate the code again. It now has messages, which need protobuf's library for TypeScript:

```sh
./beadc.sh generate
npm install @bufbuild/protobuf
npm run check
```

In PowerShell, the first line is `./beadc.ps1 generate`. `generate` prints nothing when all is well. The
check now fails in `src/resolvers.ts`. Its message is long, and starts by naming what you have left to write:
`error TS2741: Property 'greet' is missing in type`.

In `src/resolvers.ts`, answer the call: add `greet` after `echo`, inside the same object.

```ts
    greet: async (request, response) => {
      await response({ greeting: `Hello, ${request.payload.name}!` });
    },
```

In `src/calls.ts`, make the call: add this `try` at the end of `callGreeter`. The last brace is the
function's own, already there.

```ts
  try {
    const { greeting } = await greeter.greet({ name: 'Ada' });

    say(`greet: ${escapedOf(greeting)}`);
  } catch (error) {
    say(`greet: ${errorLineOf(error)}`);
  }
};
```

The types of `name` and `greeting` come from the contract, on both sides. `npm run check` now passes, and
`npm start` prints one line more, `greet: Hello, Ada!`. If it says `address already in use` instead, an
earlier `npm start` is still running: stop it with Ctrl-C.

## In C# or in Rust

The steps are the same, each project in a folder of its own, and its `BEADC-TODO.md` gives its commands.

- C#: `--language csharp`, with the .NET 10 SDK. Messages of your own need one package more,
  `FrancisDesjardins.Bead.Protobuf`, which you download into `bead-release/` like the first ones. It
  brings `Google.Protobuf`.
- Rust: `--language rust`, with Rust 1.99.1 or later. Cargo downloads Bead for you. Messages of your own need
  three crates more, which [Installing Bead](installing.md#rust) names.

## Where to go next

- [Getting started](getting-started.md) builds a complete project: a C# server and a TypeScript client, in
  Node and in a browser page, with rules on a request, calls from the server to its client, and live updates.
- [Real-time recipes](cookbook-realtime.md): authentication, reconnection, tests, metrics and DevTools.
- [How Bead fits together](architecture-overview.md): what runs, and Bead beside gRPC-Web, Connect and
  SignalR.
