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
  `IDisposable` too, which is `RouterClient`'s shape.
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
- The contract 10 named by every target: a 0.17 runtime would refuse a TypeScript or C# file that
  needs nothing new.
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
4. It lets go of what it holds; a connect under way fails, told apart as disposed (spec 15.15).

After it:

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
closes its open connection cleanly, as its disconnect does, then lets go of what it holds; and it
is final, a connect or a reconnection after it its application's misuse, refused before anything
of the client moves, and a later dispose settling with it, as a participant's does (spec 15.21).
Spec 9.1 states the order already: a client's dispose is its side's, its transport included.

## Consequences

- **Nothing on the wire changes**, nor any conformance file. Unit 15.15 stays `twins`, held by the
  twins of a client transport's dispose on every side, and 9.1 stays `cited`: the row "What an
  application does with a side from within a telling, taken in a later turn behind what that turn
  sends and among what it defers, in one queue of turns per router; a call made before a dispose
  goes, a client's dispose letting it go before its transport closes, one made after fails unsent"
  of [`docs/support.md`](../support.md) cites each side's tests of a call made just before a client's
  dispose, outside a telling and within one, and of a router's awaited dispose.
- **The change breaks the surface, which SemVer allows before 1.0.0.** A router a TypeScript
  client's layers build must have `[Symbol.asyncDispose]`. The C# side's `RouterClient` is
  `IAsyncDisposable`. On the Rust side, each concrete client's inherent `disconnect`, `dispose`,
  `close` and `reconnect` go for the traits', every implementation of `RouterClientTransport`
  takes the disconnect's options, and a client's or a facade's `dispose` gives a `Result`.
- **A test that connects again after a dispose tests the drop**, or is refused its connect. Each
  side's twins name one sentence: a dispose that takes the layers apart in reverse, a call made
  just before it that goes, a second dispose that settles with the first, a failure given with its
  router disposed all the same, and a client transport's dispose that refuses a connect, cancels a
  reconnection and tells one close.
- **The wiring's stop gives a Rust client's failure**, under the contract 10 its Rust target names;
  the TypeScript and C# wirings change no line.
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
| **T-1.** Spec 9.1 at the client: Rust's facade keeps it, TypeScript and C# do not. `createClient`, `Client<TTransport>`, `WebSocketClient` and `BeadHttpClient` dispose their transport right after their router's mark, before its job. Probes: C#, 494 of 500 runs heard only `close`; TypeScript, within a telling, the server heard `["close"]` alone. | **Accepted.** Verified at `client.ts:134-141`, `Client.cs:72-77`, `RouterClient.cs:696-719` and `telling.ts:42-50`, and the TypeScript probe run again gave the same result. A client router's dispose becomes awaitable: TypeScript's `[Symbol.asyncDispose]` on `IRouterClient`, C#'s `IAsyncDisposable` on `RouterClient`, and Rust's existing future. Each client awaits it before its transport's dispose. C#'s facades delegate to `Client<TTransport>`. The 9.1 twins run over the real memory transports, outside a telling and within one. 0045's rule 4 states the client's order, and row 28 cites the twins. The C# race recorded as a flaky test (`Takes_its_layers_apart_in_reverse_…`, "closing, not open") goes with it.                                                    |
| **T-2.** Rust's `Client::disconnect` has nothing to call: `ClientTransport` lacks `disconnect`, the router's takes no options, and a subtrait member of the same name is `E0034`.                                                                                                                                                                          | **Accepted.** `RouterClientTransport::disconnect(&self, &TransportClientDisconnectOptions) -> Result<BoxFuture<()>, TransportError>`, C#'s `CloseConnection(options)` in Rust. The router calls it with the defaults and drops the future, so its turn awaits nothing. `Client` and the facades delegate to it, and the twelve implementations take the signature. It gains a default that closes none, as C#'s `CloseConnection` has one and TypeScript's member is optional: one shape on three sides.                                                                                                                                                                                                                                                                                    |
| **T-3.** One word, one meaning: the draft brings a non-final `dispose` to the Rust clients, beside the final dispose of the servers and the participants. 0003 grounds a final dispose in .NET's Dispose pattern and TC39's `Symbol.asyncDispose`, and the new trait would fix the second meaning for third parties.                                       | **Accepted, with spec 15.15.** Verified at `memory.rs:366-372`, `transport/server/types.ts:260-265`, `transport/client/types.ts:191-195` and 0003 `:57-61`. A client transport's dispose is final on every side. It cancels a reconnection under way as that reconnection's signal does. A connect or a reconnect after it is refused, `the transport client is disposed`, its state kept. A later dispose settles with the first. The objection left spec 15.15 uncited; it said a reconnection's attempt ended by the dispose "leaves the reconnection to go on". That clause changes, and 15.15 gains the finality, as 15.21 has it for a participant. 0003's paragraph names a client's transport. The internal drop stays not final, since a reconnection replaces a connection by it. |
| **T-4.** A `dispose` that gives `BoxFuture<()>` drops a failure the other sides report. The promised panic report has no channel, since `offer` drops every job once the router is disposed.                                                                                                                                                               | **In part.** The claim holds (`router/client.rs:625-629`). `ClientTransport::dispose`, `Client::dispose` and the facades give a `Result`, and the Rust wiring's `stop` gathers each client's. The error is `RouterError`, not `TransportError`: `TransportError` has no variant for a caught panic or a third party's error. Every other fallible Rust dispose gives `RouterError`, and `RouterError::Other` takes a `Panicked`. Rust API Guidelines C-DTOR-FAIL asks for this explicit, fallible close.                                                                                                                                                                                                                                                                                    |
| **T-5.** Renaming does not avoid `#[expect(clippy::same_name_method)]`, which fires on any shared name. Inherent `dispose` and `reconnect` beside the trait's add eight exceptions.                                                                                                                                                                        | **Accepted.** `disconnect`, `dispose` and `reconnect` live on the traits alone, reached by importing them, as `send`, `pause` and `resume` are. No exception is added, and the four on `disconnect` go.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **T-6.** Only the Rust wiring needs the contract 10: the TypeScript and C# wirings need nothing new, and naming 10 there would make a 0.17 runtime refuse them for nothing.                                                                                                                                                                                | **Accepted.** The rule's text supports it (`generated_code.rs:1-8`, `generated-code.ts:15`). The counter is one number, so every runtime holds `…_10`. Only the Rust target's `bead_wiring.rs` names it; the TypeScript and C# targets keep naming 9.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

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
