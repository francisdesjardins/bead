# 0059 — A client's dispose lets its router finish, then ends its transport for good

- **Status**: accepted
- **Scope**: on every side, a client's dispose, its order and its outcome; a router client's
  awaited dispose; a client transport's dispose, final, and what it refuses after it; and the
  client transport's trait, the TypeScript side's `IClientTransportLike`, the C# side's
  `IClientTransport` and the Rust side's `ClientTransport`. On the Rust side, `Client`'s lifetime,
  its `disconnect` and its `reconnect`, and `RouterClientTransport::disconnect`'s options and
  future. Elsewhere, the sentences of section 15.15 of [`spec/spec.md`](../../spec/spec.md) on a
  client's dispose, and the contract with generated code 10. A router's two marks and the order of
  what an application makes stay
  [0045](0045-a-router-takes-what-its-application-makes-in-one-queue-behind-the-turn-that-tells-it.md)'s;
  one word, one meaning [0003](0003-one-word-one-meaning.md)'s; the wiring and its stop
  [0058](0058-beadc-init-writes-one-service-that-runs-and-generate-writes-the-wiring-its-choices-give.md)'s;
  the counter's rule
  [0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)'s;
  the Rust side's owner, its tasks and its lints
  [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)'s; the
  public surface and its table [0047](0047-every-side-shows-one-public-surface.md)'s.

## Context

A client is built bottom up: its transport, the router on it, and the services on the router. Its
dispose takes them apart in reverse. Spec 9.1 says that a call its application makes before it
disposes of the side goes, and spec 9.0 that what an application does within a telling is taken in
a later turn. [0045](0045-a-router-takes-what-its-application-makes-in-one-queue-behind-the-turn-that-tells-it.md)
gives a router's dispose two marks: the handle's, set at the call, and the state's, set by the
dispose's own job in the router's queue, behind what came before it. A client that disposes its
transport at the first mark closes it before that job runs. A call made just before the dispose,
or within a telling, then never reaches the wire: it rejects as answered after the dispose though
it never went, or fails as its transport closed. A side's dispose is the side's whole, its
transport included, so the transport closes behind the router's job.

**A dispose is final** ([0003](0003-one-word-one-meaning.md)). A server's transport, a broker's
adapter and a broker participant are let go for good by theirs, and spec 15.21 says so for a
participant. A client's transport takes the same word, so its dispose means the same: a
reconnection it leaves running, or a connect it takes after it, would give `dispose` a second
meaning, and fix that meaning in a public trait third parties implement.

**A client owns its transport's lifetime.** It connects, disconnects and reconnects through it, and
a reconnection it started ends with it. The Rust side's `Client` does what the TypeScript side's
`createClient` and the C# side's `Client<TTransport>` do, so a facade's reconnection never
outlives its client's dispose.

**The standards weighed:**

- [ECMA-262, Jobs](https://tc39.es/ecma262/#sec-jobs), and Akka's `PoisonPill`, "handled after
  messages that were already queued", 0045's grounds: one FIFO of jobs, and a stop that is an
  ordinary message. The router's dispose job is that message, and a client's dispose that waits
  for it before it closes its transport keeps the order to the wire.
- [TC39 Explicit Resource Management](https://github.com/tc39/proposal-explicit-resource-management):
  `Symbol.asyncDispose` is the awaited form, and an object may have it beside `Symbol.dispose`.
  `DisposableStack.prototype.dispose` does nothing once disposed, and `use` after it throws a
  `ReferenceError`: a use after a dispose is refused, and a second dispose is harmless.
- .NET's Dispose pattern (the Framework Design Guidelines; Microsoft Learn, "Implement a Dispose
  method" and "Implement a DisposeAsync method"): "DO allow the Dispose method to be called more
  than once", and "DO throw an ObjectDisposedException from any member that cannot be used after
  the object has been disposed". A type that implements `IAsyncDisposable` typically implements
  `IDisposable` too, which is `RouterClient`'s shape. A send after a client transport's dispose
  keeps debugging 9.7's disconnection rather than an `ObjectDisposedException`, as the router
  counts a call by its refusal's type.
- The Rust API Guidelines' Dependability, C-DTOR-FAIL ("Destructors never fail") and C-DTOR-BLOCK
  ("Destructors that may block have alternatives"): an explicit close method that can report its
  failure, since `Drop` cannot. `ClientTransport::dispose` is that method, and it gives a `Result`.
- Rust's method resolution (the Reference, "Method-call expressions"): two applicable methods of
  one name from two traits in scope are ambiguous, `E0034`. Trait upcasting (RFC 3324) lets
  `Arc<dyn ClientTransport>` coerce to `Arc<dyn RouterClientTransport>` on the pinned toolchain.
  clippy's `same_name_method` fires on an inherent method that shares its name with a member of a
  trait the type implements, whatever either means.
- [RFC 6455 §7.1.1–7.1.2](https://www.rfc-editor.org/rfc/rfc6455#section-7.1.1): a WebSocket's
  clean close is the Close handshake, which a client's dispose starts with 1000. Over HTTP the
  close is spec 15.4's `DELETE`; over a broker it is the CLOSE handed to the participant, unwaited
  (spec 15.21).
- [gRPC's connectivity semantics](https://github.com/grpc/grpc/blob/master/doc/connectivity-semantics-and-api.md):
  SHUTDOWN is reached from IDLE, CONNECTING, READY and TRANSIENT_FAILURE by "Shutdown triggered by
  application" and never left, and "Any new RPCs should fail immediately".
- .NET's `ClientWebSocket.State`: `None` before `Dispose()` and `Closed` after it.
- gRPC-Go's `SupportPackageIsVersion`, the model of the generated-code counter: a file names what
  it needs.
- [SemVer 2.0.0](https://semver.org/spec/v2.0.0.html), item 4: before 1.0.0 a minor may break, and
  the commits carry `BREAKING CHANGE:`, as Conventional Commits 1.0.0 asks.

**The options weighed, and not taken:**

- Closing the transport at the router's mark, not at its job's end, on the Rust side as on the
  others: it breaks spec 9.1.
- A microtask's wait in TypeScript's `createClient` after the router's dispose, in place of a
  router member: it rests on how this package's router defers, where a client's layers take any
  router. The router's own awaited dispose states the contract in its type.
- The C# side's internal `WhenDisposed` alone: an application that builds a `RouterClient` itself
  could not wait for its job before it closes its transport. The Rust and TypeScript members are
  public, so the C# one is too. `WhenDisposed` stays internal, as `RouterServer`'s does.
- A second name for a disconnect that takes its options: one operation would have two words,
  against 0003, and a subtrait member of the same name is `E0034`.
- Inherent methods kept beside the traits', under `#[expect(clippy::same_name_method)]`: ten
  exceptions, where the methods reached through the traits need none.
- A dispose that is not final, with rows in `docs/support.md`: two meanings under `dispose` on the
  Rust side, the second fixed in a public trait. 0003 says a dispose is final, and the standards
  above agree.
- `TransportError` for `ClientTransport::dispose`: it has no variant for a caught panic or a third
  party's own error. Every other Rust dispose that can fail gives a `RouterError`, which the
  wiring's `stop` already gathers.
- A send after a dispose refused as disposed: debugging 9.7 counts the transport's closed state
  as a disconnection, so the refusal keeps that meaning.
- A server transport disposed before its start ending closed too: debugging 9.7 counts a call by
  its client's transport state, and no count reads a server's.
- The contract 10 named by every target: a runtime of contract 9 would refuse a TypeScript or C#
  file that needs nothing new.
- Amending 0045 or 0058 alone: the change spans the router's order, a dispose's meaning, the wiring,
  and a public trait and a client's lifetime that no record holds.

## Decision

### A client's dispose

**A router client's dispose is awaited.** Its handle's mark is set at the call, and the dispose
settles once its own job has run, behind what came before it (0045's rule 4). A second awaited
dispose settles with the first.

| Side       | A router client's awaited dispose                                                        |
| ---------- | ---------------------------------------------------------------------------------------- |
| TypeScript | `IRouterClient[Symbol.asyncDispose](): Promise<void>`, required                          |
| C#         | `RouterClient.DisposeAsync()`, `RouterClient` being `IDisposable` and `IAsyncDisposable` |
| Rust       | `RouterClient::dispose()`'s future                                                       |

**A client's dispose takes its layers apart in reverse**, in this order:

1. It cancels its lifetime, so a reconnection the client started ends.
2. On the TypeScript side, it withdraws what it handed the page's DevTools hook.
3. It disposes its router, awaited: the mark is set at once, and the call returns once the
   router's job has run.
4. It disposes its transport, awaited, and gives what that dispose failed with.

On the Rust side the work runs on a task of its own, so dropping the future cancels nothing
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)). A panic in
a third party's `dispose` is caught there and given as `RouterError::Other`. The C# side's
`WebSocketClient` and `BeadHttpClient` delegate their dispose to `Client<TTransport>`, and the Rust
side's facades to `Client`.

### A client transport's dispose

**A client transport's dispose is final, on every side**, in this order:

1. It marks the transport final.
2. It cancels a reconnection under way, as that reconnection's signal does: the reconnection ends
   closed, rejecting as a cancel. The cause is the TypeScript side's
   `DisconnectError('the transport client was disposed')`, the C# side's
   `OperationCanceledException` and the Rust side's `TransportError::Cancelled`.
3. It closes an open connection cleanly, as its disconnect does, telling its close.
4. It lets go of what it holds; a connect under way fails, told apart as disposed, and the client
   ends closed, whatever its state before it (spec 15.15).

After it:

- Its client is closed once the dispose settles, failed or not, whatever its state before it, one
  never connected among them. A send, or a call through its router, then fails as a disconnection
  and counts `closed` (debugging 9.7).
- A `connect` or a `reconnect` is refused before anything moves, its state kept and no reconnect
  told: the TypeScript side's `ProgrammerError`, the C# side's `ObjectDisposedException` and the
  Rust side's `TransportError::Refused(ProgrammerError)`. Each says
  `the transport client is disposed`, in the words of a server transport's
  `the transport server is disposed`.
- A later dispose, during the first or after it, settles with the first and gives its outcome.

**The internal drop is not final.** A reconnection replaces a connection by it: the TypeScript
side's `[dispose]` symbol, the C# side's private `Drop()` and the Rust side's crate-private drop.

### The Rust side's client

**`ClientTransport`**, the rendering of `IClientTransportLike` and `IClientTransport`, carries
`dispose(&self) -> BoxFuture<Result<(), RouterError>>` and
`reconnect(&self, &TransportClientReconnectOptions)`.
**`RouterClientTransport::disconnect(&self, &TransportClientDisconnectOptions)`** gives
`Result<BoxFuture<()>, TransportError>`, the C# side's `CloseConnection(options)` in Rust, with a
default that closes none, as the C# side's has one and the TypeScript side's member is optional.
The router calls it with the defaults and drops the future, so its turn awaits nothing.

**`Client` owns its transport's lifetime**: `disconnect`, `reconnect`, and a `dispose` that closes
its transport after its router and gives its failure as a `RouterError`.

**A concrete client's `disconnect`, `dispose` and `reconnect` are its traits' alone**, reached by
`use bead::RouterClientTransport` and `use bead::ClientTransport`, as `send`, `pause` and `resume`
are. Its `dispose` is the clean close, then the drop, and no `close` stands beside it. No
`#[expect(clippy::same_name_method)]` stands on them.

| Concept                           | TypeScript                             | C#                                                 | Rust                                                                                                                                           |
| --------------------------------- | -------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A client's transport              | `IClientTransportLike`                 | `IClientTransport`                                 | `ClientTransport`                                                                                                                              |
| Its dispose                       | `[Symbol.asyncDispose]()`              | `DisposeAsync()`                                   | `ClientTransport::dispose(&self) -> BoxFuture<Result<(), RouterError>>`                                                                        |
| Its reconnect                     | `reconnect(options)`                   | `Reconnect(options)`                               | `ClientTransport::reconnect(&self, &TransportClientReconnectOptions)`                                                                          |
| Its disconnect                    | `disconnect(options)`                  | `CloseConnection(options)`, a default closing none | `RouterClientTransport::disconnect(&self, &TransportClientDisconnectOptions) -> Result<BoxFuture<()>, TransportError>`, a default closing none |
| A router client's awaited dispose | `IRouterClient[Symbol.asyncDispose]()` | `RouterClient.DisposeAsync()`                      | `RouterClient::dispose()`                                                                                                                      |
| A client's dispose                | `IClient[Symbol.asyncDispose]()`       | `Client<TTransport>.DisposeAsync()`                | `Client::dispose(&self) -> BoxFuture<Result<(), RouterError>>`                                                                                 |
| A client's disconnect, reconnect  | `disconnect`, `reconnect`              | `Disconnect`, `Reconnect`                          | `Client::disconnect`, `Client::reconnect`                                                                                                      |
| The refusal after a dispose       | `ProgrammerError`                      | `ObjectDisposedException`                          | `TransportError::Refused(ProgrammerError)`                                                                                                     |
| The contract                      | `GENERATED_CODE_SUPPORTS_VERSION_10`   | `GeneratedCode.SupportsVersion10`                  | `GENERATED_CODE_SUPPORTS_VERSION_10`                                                                                                           |

### The contract with generated code 10

**The contract 10 means that a client's dispose disposes its transport, after its router, and on
the Rust side gives the transport's failure.** Every runtime holds the constant, since the counter
is one number. The Rust wiring, `bead_wiring.rs`, names it: its `stop` disposes each client, which
closes its transport, and gathers each one's error, then the gateway's, then the server's. The
TypeScript and C# wirings dispose each client through the runtime's own dispose and need nothing
new, so their targets keep naming 9.

### The spec

Spec 15.15 states a client's dispose: it ends a reconnection as that reconnection's signal does; it
closes its open connection cleanly, as its disconnect does, then lets go of what it holds; and it is
final, its client closed once it settles, whatever its state before it; a connect or a reconnection
after it its application's misuse, refused before anything of the client moves, and a later dispose
settling with it, as a participant's does (spec 15.21). Spec 9.1 states the order already: a
client's dispose is its side's, its transport included.

## Consequences

- **Nothing on the wire changes**, nor any conformance file. Unit 15.15 stays `twins`, held by the
  twins of a client transport's dispose on every side, and 9.1 stays `cited`: the row "What an
  application does with a side from within a telling, taken in a later turn behind what that turn
  sends and among what it defers, in one queue of turns per router; a call made before a dispose
  goes, a client's dispose letting it go before its transport closes, one made after fails unsent"
  of [`docs/support.md`](../support.md) cites each side's tests of a call made just before a client's
  dispose, outside a telling and within one, and of a router's awaited dispose.
- **The surface breaks, which SemVer allows before 1.0.0.** A router a TypeScript client's layers
  build must have `[Symbol.asyncDispose]`. The C# side's `RouterClient` is `IAsyncDisposable`. On
  the Rust side, a client transport's `disconnect`, `dispose` and `reconnect` are reached through
  the traits, every implementation of `RouterClientTransport` takes the disconnect's options, and a
  client's or a facade's `dispose` gives a `Result`.
- **A test that connects again after a dispose tests the drop**, or is refused its connect. Each
  side's twins name one sentence: a dispose that takes the layers apart in reverse, a call made
  just before it that goes, a second dispose that settles with the first, a failure given with its
  router disposed all the same, and a client transport's dispose that refuses a connect, cancels a
  reconnection and tells one close.
- **The wiring's stop gives a Rust client's failure**, under the contract 10 its Rust target names;
  the TypeScript and C# wirings name contract 9.
- **Its gates**: `tools/check-twins.mjs` holds the twins by their titles; `tools/check-names.mjs`
  holds `ClientTransport` and `GENERATED_CODE_SUPPORTS_VERSION_10` to `tools/names.tsv`; each
  side's surface list pins its members; `spec/check.py` holds unit 15.15's text to
  `spec/units.txt` ([0006](0006-a-rule-has-its-gate.md)).

## The Tenth Man

The change met two dissenting agents at xhigh effort
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)), against develop at `014536e8`.
The first met the proposal and raised ten objections; the second met the revised draft and raised
six. Each objection was checked against the code or a probe before it was answered. One point went
to the user, and was taken.

### The first round

Seven objections were accepted. Three were first taken in part, then accepted whole once the
second round's T-3 and T-4 closed them.

| Objection                                                                                                                                                        | Answer                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| The member that ends the transport went on the router's trait, the rendering of `IRouterClientTransport[Like]`, which has no disposal on either other side.      | **Accepted.** `ClientTransport`, the rendering of `IClientTransportLike` and `IClientTransport`, carries `dispose` and `reconnect`. |
| Two meanings of `dispose` on the Rust clients: the drop, and the trait's clean close.                                                                            | **Accepted.** One `dispose`, the clean close then the drop. The drop is crate-private.                                              |
| Rust's `Client` has no lifetime, `disconnect` or `reconnect`, and a facade's reconnection survives `facade.client().dispose()`.                                  | **Accepted.** `Client` owns a lifetime, `disconnect` and `reconnect`, and the facades delegate to it.                               |
| The order is right for spec 9.1's reason, and "starts as it is called" was wrong for the transport's half.                                                       | **Accepted.** The transport's dispose waits for the router's job. A 9.1 twin runs on every side.                                    |
| The second closes were removed without being run, and the wiring's removal relies on runtime behaviour no contract names.                                        | **Accepted.** Every second close goes, and the Rust wiring names the contract 10.                                                   |
| The twins: rows 16 and 418 both go; the spike's test hangs instead of failing; a repeated dispose is tested on Rust alone; `"await using"` is no Rust construct. | **Accepted.** One platform-neutral title on every side; every assertion in the test's body, bounded.                                |
| Concurrent disposals share no completion.                                                                                                                        | **Accepted.** First taken in part as a row; closed by the second round's T-3: a later dispose settles with the first.               |
| A Rust transport's dispose cannot report a failure, and a panic in it is swallowed.                                                                              | **Accepted.** First taken in part; closed by T-4: the dispose gives a `Result`, a caught panic its `Err`.                           |
| A dispose is not final.                                                                                                                                          | **Accepted.** First taken in part as a row; closed by T-3.                                                                          |
| Many files: the round's workflow, a record, `feat(rust)!`.                                                                                                       | **Accepted.** This round, this record, breaking commits.                                                                            |

### The second round

Five objections were accepted and one in part.

| Objection                                                                                                                                                                                                                                                                                                                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T-1.** Spec 9.1 at the client: Rust's facade keeps it, TypeScript and C# do not. `createClient`, `Client<TTransport>`, `WebSocketClient` and `BeadHttpClient` dispose their transport right after their router's mark, before its job. Probes: C#, 494 of 500 runs heard only `close`; TypeScript, within a telling, the server heard `["close"]` alone. | **Accepted.** Verified at `client.ts:134-141`, `Client.cs:72-77`, `RouterClient.cs:696-719` and `telling.ts:42-50`, and the TypeScript probe run again gave the same result. A client router's dispose is awaitable: TypeScript's `[Symbol.asyncDispose]` on `IRouterClient`, C#'s `IAsyncDisposable` on `RouterClient`, and Rust's existing future. Each client awaits it before its transport's dispose. C#'s facades delegate to `Client<TTransport>`. The 9.1 twins run over the real memory transports, outside a telling and within one. 0045's rule 4 states the client's order, and row 28 cites the twins. The C# race recorded as a flaky test (`Takes_its_layers_apart_in_reverse_…`, "closing, not open") goes with it.                                                         |
| **T-2.** Rust's `Client::disconnect` has nothing to call: `ClientTransport` lacks `disconnect`, the router's takes no options, and a subtrait member of the same name is `E0034`.                                                                                                                                                                          | **Accepted.** `RouterClientTransport::disconnect(&self, &TransportClientDisconnectOptions) -> Result<BoxFuture<()>, TransportError>`, C#'s `CloseConnection(options)` in Rust. The router calls it with the defaults and drops the future, so its turn awaits nothing. `Client` and the facades delegate to it, and the twelve implementations take the signature. It gains a default that closes none, as C#'s `CloseConnection` has one and TypeScript's member is optional: one shape on three sides.                                                                                                                                                                                                                                                                                    |
| **T-3.** One word, one meaning: the draft brings a non-final `dispose` to the Rust clients, beside the final dispose of the servers and the participants. 0003 grounds a final dispose in .NET's Dispose pattern and TC39's `Symbol.asyncDispose`, and the new trait would fix the second meaning for third parties.                                       | **Accepted, with spec 15.15.** Verified at `memory.rs:366-372`, `transport/server/types.ts:260-265`, `transport/client/types.ts:191-195` and 0003 `:57-61`. A client transport's dispose is final on every side. It cancels a reconnection under way as that reconnection's signal does. A connect or a reconnect after it is refused, `the transport client is disposed`, its state kept. A later dispose settles with the first. The objection left spec 15.15 uncited; it said a reconnection's attempt ended by the dispose "leaves the reconnection to go on". That clause changes, and 15.15 gains the finality, as 15.21 has it for a participant. 0003's paragraph names a client's transport. The internal drop stays not final, since a reconnection replaces a connection by it. |
| **T-4.** A `dispose` that gives `BoxFuture<()>` drops a failure the other sides report. The promised panic report has no channel, since `offer` drops every job once the router is disposed.                                                                                                                                                               | **In part.** The claim holds (`router/client.rs:625-629`). `ClientTransport::dispose`, `Client::dispose` and the facades give a `Result`, and the Rust wiring's `stop` gathers each client's. The error is `RouterError`, not `TransportError`: `TransportError` has no variant for a caught panic or a third party's error. Every other fallible Rust dispose gives `RouterError`, and `RouterError::Other` takes a `Panicked`. Rust API Guidelines C-DTOR-FAIL asks for this explicit, fallible close.                                                                                                                                                                                                                                                                                    |
| **T-5.** Renaming does not avoid `#[expect(clippy::same_name_method)]`, which fires on any shared name. Inherent `dispose` and `reconnect` beside the trait's add eight exceptions.                                                                                                                                                                        | **Accepted.** `disconnect`, `dispose` and `reconnect` live on the traits alone, reached by importing them, as `send`, `pause` and `resume` are. No exception is added, and the four on `disconnect` go.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **T-6.** Only the Rust wiring needs the contract 10: the TypeScript and C# wirings need nothing new, and naming 10 there would make a runtime of contract 9 refuse them for nothing.                                                                                                                                                                       | **Accepted.** The rule's text supports it (`generated_code.rs:1-8`, `generated-code.ts:15`). The counter is one number, so every runtime holds `…_10`. Only the Rust target's `bead_wiring.rs` names it; the TypeScript and C# targets keep naming 9.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### The point put to the user: a server's order

The TypeScript side's `createServer` disposes its router and stops its transport in one turn, where
the C# and Rust servers wait for their router's job before they stop their transport. Only reading
suggested that a command made just before a TypeScript server's dispose, within a telling, is lost.
The user took it on spec 9.1: a probe first, and a red one would bring the server the client's fix.

The probe, over the real in-memory transports, made a command just before the server's dispose,
outside a telling and within two: a report of bytes that are no envelope, and a resolver's throw.
Within each telling the command sent nothing at the call, so it was deferred. In every case the
client heard the command, then the close, and the command rejected "the router was disposed before
the answer". The order holds because a TypeScript server transport's stop starts in a later turn:
the transport life each of its server transports is built on, a joined one's members among them,
enters its stop from a settled promise, and the in-memory transport ends its connections in a later
turn of its own. Each alone keeps the
command ahead of the close; with both taken away, the probe heard the close alone. The server
keeps 9.1 on every side, and nothing of it changes.

### A client transport's state once its dispose settles

#### Round one

One dissenting agent met the proposal at xhigh effort, against develop at `0fe5c95b`, with the
draft's branch `feature/dispose-before-connect` (`8c8e993f`) as a reference. Each objection was
checked against the code or a probe before it was answered. Nine were accepted and two in part.

| Objection                                                                                                                                                                                                                                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T-1.** "Whatever its state before it" covers a connect and a reconnection that the proposal called unchanged, and develop fails them: as the dispose settles, a client still reads `connecting` or `reconnecting` on several transports, and a call then counts `error`. | **Accepted**, with the verifier's figures. A router call right after the settle counts `error` on all six TypeScript transports, both WebSocket constructors included, and on C#'s memory; on C#'s WebSocket by a race (`proofs/ts-window`, `proofs/cs-window`). That is at least eight transports. Rust is already `closed`. The design names three states before the dispose: never connected, connecting and reconnecting. Each twin case reads the state as the dispose settles, then again after the interrupted attempt ends. The CHANGELOG names the window.                                                          |
| **T-2.** Debugging 9.7, the support matrix, record 0059 and the dispose doc comments are left behind, and only `CloseConnection`'s C# docs give a state.                                                                                                                   | **Accepted in part.** 9.7 gains a sentence. Row 34 and its mirror `site/src/data.mjs:781` change alike, and the page is rebuilt. The matrix's dispose bullet, 0059's step 4, "After it" and "The spec", and every side's dispose doc gain the state. Refused: the four C# `DisposeAsync` docs already give one, for a cancelled reconnection, "ending Closed with an `OperationCanceledException`" (`MemoryTransportClient.cs:333-339`, `BrokerTransportClient.cs:544-550`, `WebSocketTransportClient.cs:580-588`, `HttpTransportClient.cs:500-507`). They gain the state at the settle.                                     |
| **T-3.** The standards are misread: the WebSocket API is WHATWG WebSockets and has no never-connected state; .NET's guideline argues against point 3's refusal.                                                                                                            | **Accepted.** gRPC's connectivity semantics (SHUTDOWN from IDLE by "Shutdown triggered by application") and `ClientWebSocket.State` (`None`, then `Closed` after `Dispose()`) ground the state. The WebSockets Standard, by its name, grounds the connect case alone. The send keeps 9.7's disconnection against the `ObjectDisposedException` guideline (`0059…md:56-58`). Refusal as disposed is passed over, since it would reopen the released case after an open.                                                                                                                                                       |
| **T-4.** The TypeScript side's fifth client transport, the Web Worker, is missing from the proposal and its twin.                                                                                                                                                          | **Accepted.** The worker is named and gets the twin's three cases (`worker-transport-client.test.ts:505`). C# and Rust have no worker transport, as their platform has none.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **T-5.** The twin is a new cross-module test where each transport's "in each state it holds" twin already covers every transport, and the count already follows the state.                                                                                                 | **Accepted.** The dispose's three cases go into each transport's `refuses a send by its ready state before the open and as a disconnection after it, in each state it holds`, on every side. Each asserts that no close is told. No cross-module test and no new C# reference. `a dispose disconnects an open client, and drops one never opened` becomes `…, and closes one never opened` on every side, and the TypeScript one asserts `isClosed()`. The WebSocket's `a dispose on a client never connected does nothing` becomes `a dispose on a client never connected leaves it closed, refusing a send and a connect`. |
| **T-6.** A server transport disposed before its start stays `uninitialized` on every side, so one word, dispose, leaves a client closed and a server uninitialized; `docs/support.md:582-583` is stale.                                                                    | **Accepted**, by its first remedy. 15.15's sentence names a client, and 0059 says why a server keeps its state: debugging 9.7 counts a call by a client's transport state (`spec/debugging.md:463-468`), and no count reads a server's. The stale line is corrected: the Rust side's server transports have a dispose and its twin (`life/tests.rs:100`, `websocket/server/tests.rs:537`, `http/server/tests/life.rs:1407`). Ending servers closed too is put to the user.                                                                                                                                                   |
| **T-7.** "The internal drop (what a failed connect or a lost connection runs)" is wrong: the drop runs on a dispose and on a reconnection, and the drops share no single contract.                                                                                         | **Accepted.** The design cites 0059's definition, "A reconnection replaces a connection by it" (`0059…md:151-152`). The closed state is set in each dispose's own body, and every drop keeps its contract.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **T-8.** On the TypeScript shared half, a transport whose own drop throws leaves its client `uninitialized`, the dispose rejected.                                                                                                                                         | **Accepted.** The drop runs in a `try` whose `finally` sets the state closed. C# wraps each `Disposing` in a `finally` that does the same. Rust sets it on every path of each dispose. A TypeScript test holds it: `a dispose rejects with what its transport's drop throws, its client closed all the same`. Its row in `tools/twins.tsv` says why: only the TypeScript shared half is public.                                                                                                                                                                                                                              |
| **T-9.** An application can rely on today's state through each facade's transport, and the refusal's type changes; the spec's version moves too.                                                                                                                           | **Accepted.** The item goes under Changed. It names the state and each side's refusal type, and says that a facade shows it through its transport (`client/types.ts:31`, `Client.cs:43`, `client.rs:134`). `tools/release.mjs prepare` steps the spec past `spec-v0.19.0` at the release that carries it (`README.md:1295-1305`).                                                                                                                                                                                                                                                                                            |
| **T-10.** "When the dispose settles … even before any connect" reads as a time as easily as a case.                                                                                                                                                                        | **Accepted.** "Once its dispose settles, failed or not, a client is closed, whatever its state before it, one never connected among them." It follows the idiom "a failed one among them" (`spec/debugging.md:471`).                                                                                                                                                                                                                                                                                                                                                                                                         |
| **T-11.** A dispose during a reconnection could set closed early enough for a later lose path to tell a close that develop suppresses.                                                                                                                                     | **Accepted in part.** The feared close does not come. In `proofs/ts-reconnect`, 21 of 21 cases over memory and a WebSocket tell no close, on develop and on the draft. The WebSocket's `[dispose]` parks `onclose` on `noop` before the state moves (`websocket-transport-client.ts:996-1014`). The other close paths are guarded by the current connection, which the drop clears first (HTTP `:551`, broker `:215`). The twin is accepted: each transport's reconnection case asserts that no close is told, which also holds HTTP, the broker and the worker, never run.                                                  |

2026-12-09. Judged: `spec/spec.md` 15.15, `spec/debugging.md` 9.7, `docs/support.md`,
`site/src/data.mjs`, record 0059, the five TypeScript client transports and
`transport-client.ts`, the four C# client transports with `TransportClientLife.cs` and
`IClientTransport.cs`, the four Rust client transports with `transport.rs` and `life.rs`, each
side's server life, and the draft `feature/dispose-before-connect`. Dissent: claude-opus-5-5, xhigh.

#### Round two

One dissenting agent met the revised design at xhigh effort, against develop at `0fe5c95b`, the
tree unchanged throughout. Its open question was settled as (a): a server transport keeps its
state. The round was bounded to what the revision changed. Each objection was checked against the
code or a probe before it was answered. Ten were accepted and one in part.

| Objection                                                                                                                                                                                                                     | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T2-1.** A dispose made after the server's answer and before the connect's end is undone by the TypeScript broker and worker: the connect settles, the client ends open, and a disposed transport holds a live connection.   | **Accepted.** Measured on both trees: the broker opens at depths 1 to 4 microtasks after the ACCEPT, and the worker opens and lets a send go. The broker's check after its await reads `isEndedEarly` and `connection`, never what `giveUp` set (`broker-transport-client.ts:387`). The worker checks nothing (`worker-transport-client.ts:161-197`). Each now throws after its await when it was given up on, inside its `try`, so its `catch` RESETs the pair or sends `bead-close`. This is Part A, a fix, since 15.15 already says the connect fails as disposed. `a dispose between the open and the end of connect is not undone` gains the TypeScript broker, the worker and the Rust broker. C#'s broker test takes that title, and its `native` row goes, since its reason is refuted. "What moves" names the window and its late writers.                                                                                                                                                              |
| **T2-2.** The change is breaking by the repository's own rule, so a patch release cannot carry it.                                                                                                                            | **Accepted**, revises round 1 (T-9). By decision 0008, axis 3 (`README.md:1375-1377`), a break is what a consumer "calls, reads or builds". The state, the refusal's type and the count are read, and 0.12.0 marked the opposite move **Breaking:** (`CHANGELOG.md:1529-1535`). The design splits the change. Part A holds T2-1's fix alone, which a patch release could carry. Part B carries `!` on its four commits, a `BREAKING CHANGE:` footer naming the two cases and the three types, and a `**Breaking:**` item under Changed. Which release carries each part is put to the user.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **T2-3.** In the reconnecting and closing cases neither the refusal type nor the count moves; only the state and the message do.                                                                                              | **Accepted**, revises round 1 (T-1). `notOpenOf`, `NotOpen.Of` and `refused_unless_open` give a disconnection for `reconnecting` and `closing` (`errors.ts:42-53`, `NotOpen.cs:12-20`, `transport.rs:97-110`). Measured: TypeScript and C# memory count `closed=2 error=0` before and after. "What moves" and the CHANGELOG say the type and count move only when the client never connected or was connecting, and the breaking footer names those two cases alone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **T2-4.** `closing` is reachable on the WebSocket and HTTP twins and moves, so "no twin reaches it" is wrong, and no case holds it.                                                                                           | **Accepted in part.** The six WebSocket and HTTP twins reach `closing` (TypeScript `:1735`, `:1531`; C# `:2079`, `:2092`; Rust `websocket/client/tests.rs:4587`, `http/client/tests/client.rs:559`). The TypeScript WebSocket settles `closing` on develop and `closed` with the change, with no close told either way (measured). `closing` is named among the states that move, and case 4 goes into those six twins. Refused: "the Rust WebSocket's `drop_all` moves `Open \| Connecting` alone, so `Closing` stays". It also moves a disconnect under way, `if disconnecting.is_some() \|\| matches!(…)` (`websocket/client.rs:913-917`), and the disconnect sets `Closing` and `disconnecting` under one lock (`:1234-1235`). So the Rust WebSocket is already `Closed` there, and its case 4 is green on develop. Rust's HTTP, C#'s WebSocket and C#'s HTTP are red by reading and not measured. Each stage runs them on develop first.                                                                    |
| **T2-5.** C#'s `finally` inside each `Disposing` does not cover a dispose whose cancel throws: the life never runs the transport's dispose. The `tools/twins.tsv` reason "throws nothing of a third party's" is wrong for C#. | **Accepted**, revises round 1 (T-8). Measured: a callback on the attempt's token that throws faults `CancelAsync`, the dispose fails with an `AggregateException`, and nothing is let go (`TransportClientLife.cs:102-114`). An application's `Handler` and credential source get a token joined to the reconnection's (`WebSocketTransportClient.cs:255`, `:1075`, `:1084`). `TransportClientLife.Disposing` now runs the transport's dispose in a `finally` around the cancel. The dispose still fails with the cancel's exception. It rides with Part B, because only Part B's `Closed` at the settle tells the two apart: on develop the reconnection's own `catch` ends the client `Closed` and lets go of the attempt. The TypeScript test becomes `a dispose that fails rejects, its client closed all the same`, and C# gains its twin through the memory server's `Accepting` hook. Each has a `native` row whose reason is that Rust's `CancellationToken` runs no callback and no Rust dispose fails. |
| **T2-6.** Rust's memory `reconnect` overwrites the dispose's `Closed` with `Reconnecting` when a listener of `reconnect` disposes.                                                                                            | **Accepted**, revises round 1 (T-1, "Rust is already closed"). The set follows the tell with no check (`memory.rs:1474-1482`), and `ClientLife::dispose` runs its closure synchronously (`life.rs:345-346`). Measured on a multi-thread runtime: `Reconnecting` at the settle in 156/200 and 182/200 rounds on develop, and in 101/200 and 149/200 with round one's line. The design takes the guard: `reconnect` reads `inner.life.is_disposed()` under the state's lock before it sets `Reconnecting`, and returns the reconnection cancelled if it is set. Moving the set before the tell is refused here, because it changes what a listener reads. That cross-side order is noted for the design. A twin on each side's memory transport, `a dispose made by a listener of reconnect leaves its client closed, the reconnection cancelled`, runs Rust's on a multi-thread runtime, 50 rounds from each start.                                                                                               |
| **T2-7.** The debugging companion's version step is left out, and both documents move by their minor.                                                                                                                         | **Accepted**, revises round 1 (T-9). `git diff v0.18.1 -- spec/debugging.md` is empty and it stands at 0.12.0 (`spec/debugging.md:35`). Each new sentence makes code change (`tools/release.mjs:357-360`). The design names `--spec minor --debugging minor` for the release that carries Part B, and the CHANGELOG's tag line as `CHANGELOG.md:137-139` writes it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **T2-8.** Debugging 9.7's new sentence names the client's dispose, while 9.7 counts by its transport's state.                                                                                                                 | **Accepted**, revises round 1 (T-2). A client's own dispose takes its router apart before its transport (`0059…md:116-122`, steps 3 and 4), so a later call fails by the side's dispose and never reads a state. The sentence becomes "A dispose of its transport leaves the transport closed too, whatever its state before it, one never connected among them (`spec.md` 15.15)."                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **T2-9.** Case 3 is not one case on every side: Rust's twin holds a wait on the clock, and Rust's "green" measured the wait alone.                                                                                            | **Accepted**, revises round 1 (T-1). TypeScript and C# hold an attempt (`memory-transport-client.test.ts:567`, `MemoryTransportClientTests.cs:423`), and Rust holds a wait (`memory/tests.rs:1346`). Rust's case 3 now holds an attempt, its server's accept held on the unsettled clock. The table says "not measured" for Rust's case 3, and the Rust stage runs it on develop first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **T2-10.** "closes one never opened" names an act the dispose must not do.                                                                                                                                                    | **Accepted**, revises round 1 (T-5). On the C# side, `CloseConnection` is the disconnect and refuses a client that is not open (`MemoryTransportClient.cs:275-279`). A close is the event that such a dispose must not tell (`memory/tests/lifecycle.rs:202`). The title is `a dispose disconnects an open client, and leaves one never opened closed`, in each side's form.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **T2-11.** A Rust WebSocket or HTTP dispose whose runtime drops its future settles `Ok` with neither the drop nor `Closed`.                                                                                                   | **Accepted**, by reading, not run. The open path runs `closing.await; drop_all()` inside the future the cover awaits (`websocket/client.rs:1448`, `http/client.rs:2058`). `shared` maps a dropped watch to `Ok(())` (`life.rs:61-70`). Memory and the broker dispose synchronously and have no such exit. The design names the exit, and the Rust doc of `ClientTransport::dispose` says that such a dispose settles with the state as it was. There is no twin, and no drop guard (see the alternatives).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

2026-12-09. Judged: the revised design, with its rationale and the first round's verification,
against develop at `0fe5c95b`: `spec/spec.md` 15.15, `spec/debugging.md` 9.6 and
9.7 and its version, record 0059, decision 0008, `README.md`'s Releasing, `CHANGELOG.md`'s head and
its 0.12.0 and 0.18.0 entries, `tools/release.mjs`, `tools/twins.tsv`, `docs/support.md`, the five
TypeScript client transports and `transport-client.ts`, the four C# client transports with
`TransportClientLife.cs`, and the four Rust client transports with `life.rs`. Dissent:
claude-opus-5-5, xhigh.

