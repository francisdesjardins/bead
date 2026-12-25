# 0063 — A transport client behaves alike, whatever its transport

- **Status**: accepted
- **Scope**: the protocol, and the transport clients of every implementation: what sections 15.1,
  15.12 and 15.15 of [`spec/spec.md`](../../spec/spec.md) say of a client's reconnection, of the end
  its connect fails by, of a clock that refuses it a timer, of a dispose that crosses its connect or
  its reconnection, of the text and the bytes given to a send, of an empty credential, and of a
  close that fails. With them, the text a server's send refuses, and the floor of
  `minimumBodyBytesPerSecond` for a gateway and a policy. A client's dispose, its order and its
  outcome are
  [0059](0059-a-clients-dispose-lets-its-router-finish-then-ends-its-transport-for-good.md)'s, the
  bounds a peer is held to [0033](0033-a-side-bounds-what-a-peer-holds-of-it.md)'s, the clock
  [0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)'s, and the in-memory connection
  [0036](0036-an-in-memory-transport-connects-two-routers-of-one-process.md)'s.

## Context

**A client's transport is chosen where it is built, and nothing above it changes.** A router, and
the application that listens to its transport, meet the same moments in memory, over a broker, over
HTTP, over a WebSocket and from a Web Worker: a reconnection told, a connect that several things can
end, a close that fails. Where two transports answer one of them differently, the application has to
know which one it holds.

**Standards settle most of it:**

- [WHATWG HTML](https://html.spec.whatwg.org/multipage/server-sent-events.html#reestablish-the-connection)
  has an `EventSource` that reestablishes its connection set its state to `CONNECTING`, then fire
  `error`. .NET's SignalR client is in `Reconnecting` as its callbacks run.
- [The DOM's `AbortSignal.any`](https://dom.spec.whatwg.org/#dom-abortsignal-any) gives a dependent
  signal the reason of the first of its sources to abort.
- In .NET, an `OperationCanceledException` carries
  [the token that asked for it](https://learn.microsoft.com/dotnet/api/system.operationcanceledexception.cancellationtoken),
  so a caller can tell its own cancel from another. `TaskCanceledException` derives from it.
- [RFC 6455 §5.6](https://www.rfc-editor.org/rfc/rfc6455#section-5.6) makes a text frame UTF-8 and
  leaves a binary one to the application. An envelope is one binary message (spec 15.2). Its
  [§7](https://www.rfc-editor.org/rfc/rfc6455#section-7) and WHATWG's `WebSocket` give the closing
  state to a closing handshake.
- [RFC 9110 §11.6.2](https://www.rfc-editor.org/rfc/rfc9110#section-11.6.2) has `Authorization` hold
  credentials, which [§11.4](https://www.rfc-editor.org/rfc/rfc9110#section-11.4) opens with an
  `auth-scheme`, so an empty field is no such value. Its
  [§15.5.9](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.9) answers 408 to a request that did
  not come whole in time.

No standard says what a caller does when a clock refuses it a timer. .NET's
`TimeProvider.CreateTimer` and the `setTimeout` of a JavaScript clock may throw.

**A lock let go between a read and the act on it opens a window.** A dispose may read its client's
state in one hold of the lock and take what the client holds in another. A connect that opens
between the two settles as opened, then its connection is dropped and no close is told. That form
was measured at `3716de62`:

| Client                                   | Rounds                  | Without a close         |
| ---------------------------------------- | ----------------------- | ----------------------- |
| C#, in memory, over WebSocket, over HTTP | one each, the lock held | each time               |
| Rust, in memory                          | 60,000, nothing held    | 3,051, and 14 left open |
| Rust, over a broker                      | 5,000, nothing held     | 16                      |
| Rust, over HTTP                          | 1,000, the lock held    | 469                     |
| Rust, over WebSocket                     | 1,000, the lock held    | 487                     |

JavaScript has one thread and no such window. It has another: a connect arms its timer before it
registers itself for a drop, so a clock that disposes of the client as it is asked for that timer
finds no connect to end.

**A reconnection that closes whatever its client holds can close the wrong connection.** A listener
of the reconnected connection closes it, cancels the reconnection and connects again. The
reconnection, still ending, then closes the new connection. In memory, with a listener that works 5
ms more, C# lost 50 and 46 connections in two runs of 50, and Rust 50 and 50.

**A send that settles before its bytes are written leaves them the caller's to change.** From one
Node buffer refilled after each awaited send, 94 messages of 100 waiting behind a full socket
carried another's bytes.

The options not taken:

- **Tell `reconnect` first, and guard the rest by a flag.** It needs a second flag beside the state,
  and a send still goes on a connection about to be dropped.
- **A fixed order of a connect's ends**, cancel then dispose then timeout, as `HttpClient`
  attributes them. A JavaScript promise settles at its first end, so a dispose followed by a cancel
  would say "disposed" on one side and "cancelled" on the two others.
- **A server's refusal recorded as an end of its own.** In C#'s memory client the connect learns of
  a refusal as its continuation runs, after the dispose, so nothing could record it in time.
- **`TaskCanceledException` with the caller's token**, which breaks no `catch` of that type. The
  platform's guidance is to catch its base, and memory throws the base.
- **A cancel that does nothing once the attempt opened**, as for a connect. It is the smallest
  design, and leaves an open connection to a caller that cancelled before its `reconnect` settled.
- **A cancelled reconnection that waits for another caller's close.** It takes a completion of its
  own in the life each side's clients share. Whoever asked for that close holds its future.
- **The connection, or its serial, as what a reconnection knows its own by.** Each client names its
  connection in its own way, and its connect would have to hand it back. The reconnection's signal
  is there already, one for each.
- **The state read and the connect's end recorded in one hold of the lock.** It closes the window
  too. Taking the connect first is one statement on both sides. In Rust, `disconnect` reads the
  state under the lock itself, so one hold would split it.
- **Each TypeScript client registering its connect before its timer is armed.** A client built
  without the shared `connect` would keep the gap, which that `connect` closes once.
- **The clock's rule held to a connect and a reconnection's wait.** An HTTP client would be left
  open, hearing nothing, or its refusal unhandled.
- **A send refused `busy` that fails with what the clock refused, its connection kept.** The same
  client's next listen would lose that connection all the same.
- **The handle judged before the text on every server.** A text sent to a peer that has just gone
  would be taken in silence, and the caller's misuse seen half the time.
- **A TypeScript server that copies every message too.** `ws` holds an unmasked frame by reference,
  so the copy would cost each envelope of each connection about 30 µs at 64 KiB, for routers that
  build each envelope anew.
- **A TypeScript send that settles once written.** It changes what every caller that awaits one
  waits for.
- **A body rate of 0 that holds none, everywhere.** Kestrel allows it. It adds a case to each pace
  of each server, and a way to switch off the only bound on a slow `POST`.
- **One order of refusals for the bounds.** It would rewrite the checks of every server, client and
  gateway, for a message an application meets once, as it starts.

## Decision

**A client's state moves before its application is told** (spec 15.15). A client is reconnecting as
its `reconnect` event is told, and what a listener asks of it there is judged by that state.

**A reconnection closes only what its own attempt opened** (spec 15.15). Its identity is its own
signal. The life a side's clients share writes it under the lock that lets a connect through, and
reads it under the lock that closes. The TypeScript side takes the same rule, so that no order of
turns is relied on. The reconnection writes the closed state for its attempts' failure alone. Once
an attempt opened, the state is its connection's.

**A connect passes for a reconnection's attempt only when it is that attempt.** An application's own
connect, made while the attempt starts, is judged as any other.

**A connect fails by the first of its ends to come** (spec 15.15), as `AbortSignal.any` has it. Each
end is recorded once, where it arrives: C#'s `ConnectEnd` holds it for the four clients, Rust's
attempt and JavaScript's promise settle once. On the C# side the attempt's own token is cancelled
apart from the dispose, so a callback of the application's that throws or blocks on it neither fails
nor holds the dispose.

**A dispose takes its client's connect first, then reads the state.** Nothing can open from there,
so the state it reads is final: a dispose that crosses the opening of a connect fails that connect,
or closes what it opened. It is one statement at the head of seven disposes, C#'s in memory, over a
WebSocket and over HTTP and Rust's four. C#'s broker client reads and takes both in one hold. On the
TypeScript side the shared `connect` lets go of what a connect disposed within its own call began.

**The words are the same on every side.** A cancelled connect says "the connect was cancelled", and
one ended by a dispose "the transport client was disposed as it connected". C# throws an
`OperationCanceledException` that carries the caller's token, and a dispose or a timeout has no
inner exception.

**A connection keeps the bounds it was given, or ends** (spec 15.15). A clock that arms no timer is
its application's misuse, as [0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md) has
a wait fail at once, its cause the clock's error, when the clock refuses the timer that would bound
it. A connect fails before anything goes to its server, a reconnection ends at the attempt or the
wait that met it, and an HTTP client loses its connection, told why. The rule is the application's
clock's alone. A heartbeat runs on the platform's clock
([0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)), which arms it. On every side a
heartbeat reads its stop first, its clock once, and arms before it pings.

**Closing is a close that waits.** A client over HTTP or a WebSocket reads closing until its server
answered. In memory, over a broker or from a Web Worker nothing is waited for, and the client goes
from open to closed.

**A send takes bytes** (spec 15.1). A text message is its caller's misuse, refused before it goes. A
client judges its state first. A server judges the text first, whichever handle it is given for, so
the refusal does not depend on whether the peer has just gone. The bytes are the transport's from
the call on: their caller changes them no more. The TypeScript WebSocket client copies what its
queue holds behind a full socket, since its send settles before those bytes are written.

**An empty credential is none** (spec 15.1), over HTTP as over a WebSocket.

**A close that fails is told unclean, and its disconnect settles** (spec 15.1). The failure is told
on `error`, before the close. The caller of the disconnect asked for a client that is closed, and
has it.

**`minimumBodyBytesPerSecond` is above 0 everywhere** (spec 15.12). A gateway and a policy take what
every server takes, so no listener refuses the rate of
a policy that was checked as it was built.
[0033](0033-a-side-bounds-what-a-peer-holds-of-it.md) says why 0 is not taken.

**What stays each side's or each binding's own.** The spec says "at once" of an end and names no
turn. MQTT's calls are made in the turn that checked their link, and AMQP's are not. An MQTT link is
up at its CONNACK, an AMQP one once its inbox is attached. Which of two bounds out of their range is
named first is not stated (spec 15.12).

## Consequences

- **A listener of `reconnect` can say no goodbye on the connection it replaces.** An application
  that wants a clean close there disconnects before it reconnects.
- **A caller that ends a reconnection its own disconnect is already closing** awaits that disconnect
  for the client to read closed. A connect made before then is refused, "already closing".
- **A gateway has no setting for a body with no pace.** 1 byte a second is the slowest.
- **The TypeScript WebSocket client's queue copies what waits behind a full socket**, about 30 µs at
  64 KiB. A socket that keeps up costs no copy.
- **A caller of a server's send keeps the rule on the bytes by itself.** Nothing copies them there,
  and nothing tells a caller that changed them.
- **No conformance case holds these rules**, since the files play a server's edge and a broker
  client's parcels, never a client's calls. An empty `Authorization` a server reads as none is a
  case of `spec/transports.json`.
- **Its gate is the twins**, held by `tools/check-twins.mjs`, over every client unless a line says
  otherwise:
  - `tells reconnect once its client is reconnecting: a send, a disconnect, a connect and a second reconnect its listener asks are refused, and no close is told`;
  - `a dispose made by a listener of reconnect leaves its client closed, the reconnection cancelled`;
  - `closes what the last attempt of a reconnection opened as it was ended, and nothing its client opened since`;
  - `fails a connect whose timeout its clock cannot arm, its client closed, its server never reached`;
  - `ends a reconnection at the attempt whose timeout its clock cannot arm, whatever its delay`, in memory;
  - `loses its connection when its clock arms none of its waits, what the clock refused told before its close`, over HTTP;
  - `fails a connect by the first of its ends to come, cancelled, disposed or timed out`;
  - `keeps the refusal a connect already read when its client is disposed after it`, in memory, and over a WebSocket on the C# side;
  - `a dispose as its connect opens leaves no connection open behind it`, which over a broker on the TypeScript side is `a dispose between the open and the end of connect is not undone`;
  - `reads closed as its server hears its close, never closing`, in memory;
  - `refuses a text message before it goes, its connection kept (spec 15.2)`, by the clients and the servers over HTTP and a WebSocket;
  - `writes Authorization only with a credential, and refuses one no field carries before it goes, its connection kept`, over HTTP.
- **Some have no twin on a side whose platform has no such seam**, each a `native` row of
  `tools/twins.tsv`: a buffer refilled behind a full socket, which Rust's `Bytes` rules out; a
  callback on a connect's token, which Rust's `CancellationToken` does not run; a connect made by a
  supplied executor within a reconnection's attempt, which no code of the application's reaches in
  Rust.
- **Meeting a dispose that crosses a connect is a matter of chance where nothing holds the lock.**
  The Rust tests in memory, over a broker and over a WebSocket run 5,000 free rounds each. A correct
  client never fails them, and a faulty one may pass a run.

## The Tenth Man

The decision met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) in
three rounds, each with one dissenting agent at xhigh effort. Each objection was checked against the
code or a probe before it was answered. The first round made twelve objections, eight accepted and
four in part. The second made ten on the revision, nine accepted and one in part. The third, held to
five points, made five, four accepted and one in part. Lines are of `3716de62`.

### The first round

| Objection                                                                                                                                                                                                                                                                | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T1.** A reconnection "settles once that close is told" is false on the three sides when a close is already under way: it asks for its own, is refused, writes closed over closing, and settles. Connected again, a client can then read closed with a live connection. | **Accepted.** Three sides change. Once an attempt opened, the reconnection writes no state. What it does of a close already under way is T2-9's. The test has a row for a dispose and one for a disconnect then its signal, over every client.                                                                                                                                                                                                                                                                                                                                                      |
| **T2.** The rule on a broker client's cancelled reconnection covers an attempt that failed. When the attempt opened, Rust's broker answers `Ok` and the cancel is lost.                                                                                                  | **Accepted.** The joined signal is cancelled whatever the attempt came to. The broker's rows, by its signal and by a dispose, are in the test of an ended reconnection, and the CHANGELOG says that a cancel could be lost.                                                                                                                                                                                                                                                                                                                                                                         |
| **T3.** The README's echo server sends back what it hears. With text refused, one text frame from a peer ends its process by an unhandled rejection.                                                                                                                     | **Accepted.** The echo sends back bytes alone, and the CHANGELOG's Breaking line names the rejection to catch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **T4.** TypeScript breaks the rule it was said to hold: a dispose made by a callback of the signal finds it aborted and still wins.                                                                                                                                      | **Accepted.** One helper reads `signal.aborted` where a dispose or a timeout rejects a connect, in the five clients. The test has that case.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **T5.** A `catch` on "an end has come" replaces a server's refusal by a dispose that came after it. A refusal should be recorded as an end, in Rust too.                                                                                                                 | **Accepted in part.** The refusal stays, and 15.15 says so. WebSocket, which replaced one already, keeps its server's status. The filter takes cancellations, and T3-1 says what else. The fourth end is refused. In C#'s memory client the refusal is read only as the continuation runs, after the dispose (`MemoryTransportClient.cs:583`, `await options.Server.Accept(peer, linked.Token)`). Rust's memory settles once, by the first (`memory.rs:841`, "settled already"), and its WebSocket client replaces only an `Ok` (`websocket/transport_client.rs:708`, "Ok(opened) if !is_current"). |
| **T6.** The copy is set aside for the server's sake, but in the client the queue is the only holder of the caller's bytes. `data.slice()` in the queue fixes it.                                                                                                         | **Accepted in part.** The client's queue copies what it holds, and the test sends a refilled buffer. The line proposed is refused: a Node `Buffer`'s `slice` is a view, and 94 of 100 are still wrong, so the copy is `transferableOf` (`transferable.ts:10`, "The bytes of `data` in a buffer of their own"). The server's queue copies nothing, since `ws` holds an unmasked frame itself (`ws/lib/sender.js:167`, "if (skipMasking) return [target, data]").                                                                                                                                     |
| **T7.** A listener's disconnect changes too, and nothing says so. The spec's sentence also gives an order TypeScript does not have.                                                                                                                                      | **Accepted.** The disconnect is in the behaviour, 15.15, the Breaking line and the test's title. 15.15 says what can be seen: nothing goes on the connection replaced once the application is told.                                                                                                                                                                                                                                                                                                                                                                                                 |
| **T8.** The exception's type moves from `TaskCanceledException` to its base, and a timeout loses its inner exception. The proposal says the types stay.                                                                                                                  | **Accepted.** `OperationCanceledException` stays the choice, the type memory already throws, and a Changed line names it with the timeout's inner exception.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **T9.** TypeScript's shared server looks for the handle before its transport sees the text, so an unknown handle resolves there and is refused on the two other sides.                                                                                                   | **Accepted.** `createTransportServer.send` judges the text first, once for every transport. The server's test has a handle nobody holds.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **T10.** 0 is documented as valid and released, the sides do not differ, and 1 is no replacement: a stalled body ends in 408. Prefer to say that a policy's 0 is the gateway's alone.                                                                                    | **Accepted in part.** The CHANGELOG says that a stalled body now ends in 408 and that no setting turns it off, and 0033 says why 0 is not taken. The narrow fix is refused: 15.12 gives "0 holds none" to the send rate alone, gives the body rate nothing of the kind, and says that `bodyGracePeriod` is "never without end"; 0033 holds a body to its rate past its grace, "never without end". The code that took 0 departs from both.                                                                                                                                                          |
| **T11.** The sides are left different inside a reconnection with a delay of 0, with no row in the matrix.                                                                                                                                                                | **Accepted.** They are aligned. A clock that arms no timer is a misuse, which ends a reconnection at once on every side: a `ProgrammerError` on TypeScript and Rust, an internal `InvalidOperationException` on C#. A test runs a delay of 0.                                                                                                                                                                                                                                                                                                                                                       |
| **T12.** (Not verified by its author.) `ConnectEnd` does not say how it cancels. A handler's callback could throw or block within the dispose. Await `CancelAsync` where HTTP awaits it.                                                                                 | **Accepted in part.** The end is recorded in step, then `CancelAsync` runs with its failure observed. A test gives a handler whose callback throws, and one whose callback blocks. Awaiting it over HTTP is refused, since that is a fault there: `HttpTransportClient.cs:761`, "await connecting.CancelAsync()", lets a throwing callback fail `DisposeAsync` with an `AggregateException`, as verified.                                                                                                                                                                                           |

Judged: spec 15.1, 15.2, 15.12 and 15.15 and transcoding 10.2, `docs/support.md`, `tools/twins.tsv`,
records 0033 and 0059, `CHANGELOG.md`, the TypeScript README; the client transports of the three
sides and what they share, `transport-client.ts`, `create-promise.ts`, `reconnection.ts`,
`errors.ts` and `send-queue.ts`, `TransportClientLife.cs` and `TransportReconnection.cs`, `life.rs`,
`transport.rs` and `net/timing.rs`; their WebSocket, HTTP and in-memory server transports,
`transport-server.ts`, the gateway and its policy. The dissent: Opus 5.6 (`claude-opus-5-6`), effort
xhigh.

### The second round

| Objection                                                                                                                                                                                                 | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T2-1.** A cancelled reconnection closes whatever connection is open. When its client closed the one its attempt opened, cancelled and connected again, the new connection is closed, in C# and in Rust. | **Accepted**, revises round 1 (T1). The reconnection closes only what its own attempt opened. The identity is its own signal, which the shared life of each side writes under the lock that lets a connect through, and reads under the lock that closes. TypeScript takes it too, so that no order of turns is relied on. The test has a row for it.                                                                                                                                                                                  |
| **T2-2.** On TypeScript a connect whose timer is refused still goes out: `createPromise` rejects, then executes.                                                                                          | **Accepted.** It returns before it executes. The test asserts that the server was never reached, over every client, and its title says so.                                                                                                                                                                                                                                                                                                                                                                                             |
| **T2-3.** The clock's rule makes a TypeScript HTTP client listen again at once without end, and leaves the C# and Rust ones open and deaf.                                                                | **Accepted.** A wait or an inactivity timeout that the clock refuses loses the connection, told on `error`, then its close, unclean. The wait of a send refused `busy`, which the objection left out, goes through the same place. 15.15 says it, and one test on three sides has the three rows.                                                                                                                                                                                                                                      |
| **T2-4.** In memory on the Rust side, a dispose on another thread as the connect opens leaves the client open.                                                                                            | **Accepted.** The connect opens only while its attempt is still the client's, read in the hold of the lock that writes the state. T3-2 closes the window the dispose leaves on its side. A test runs it on two threads, in Rust and C#.                                                                                                                                                                                                                                                                                                |
| **T2-5.** `ConnectEnd` as printed breaks BEAD001 and does not build.                                                                                                                                      | **Accepted.** The class is the one that builds, `(end as ConnectEnd)?.Come(...)`.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **T2-6.** The rule on a heartbeat whose clock refuses is reached by a test's clock alone.                                                                                                                 | **Accepted.** It is dropped. The Decision says that a heartbeat runs on the platform's clock, which arms it.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **T2-7.** The words of a cancelled connect contradict the first end's rule, and have no title, no line in the stages and no place in the order.                                                           | **Accepted.** The TypeScript shared `connect` words the cancel, in one place, and `toCancelError` keeps what it says to its other callers. `ConnectEnd` and `TransportClientLife` word it in C#. The test of a connect's first end asserts it, with a row for a signal ended before the connect.                                                                                                                                                                                                                                       |
| **T2-8.** "A server's transport refuses it before it looks for the connection" is false for a join.                                                                                                       | **Accepted.** 15.1 says that a server's transport refuses it whichever connection it is given for, and that a join gives it to the transport that drew the connection and lets go of it when none did.                                                                                                                                                                                                                                                                                                                                 |
| **T2-9.** Once a reconnection closes by identity, waiting on another caller's close does not earn its lines.                                                                                              | **Accepted**, revises round 1 (T1). The wait goes, with what round 1 gave each side's shared life for it. A reconnection whose connection is already closing settles cancelled at once. The verifier's cost stands and is written in Consequences: a connect made right then is refused, "already closing", until the disconnect settles, which its caller can await. No held text promised more: 0059 has "Its client is closed once the dispose settles", of the dispose. The test's title and rows, 15.15 and 0059's step 2 follow. |
| **T2-10.** The Rust broker's cure lands without its test, and cited lines have moved.                                                                                                                     | **Accepted in part.** It lands with the rule on an ended reconnection, and the lines are those of `3716de62`. That nothing shows it before then is refused: the dispose made by a listener of `reconnect` drives it on an attempt that failed. The Rust broker answers "the transport client is already closed" there, 20 times of 20 (`broker/transport_client.rs:874`, "if connected.is_err() && record.is_marked()"), so that client's case lands with it.                                                                          |

Judged: the first round's design, whole; its rationale and its tried code; spec 15.1, 15.12, 15.14
and 15.15; `docs/support.md`, `CHANGELOG.md`, the TypeScript README; the client transports of the
three sides and what they share, `transport-client.ts`, `create-promise.ts`, `errors.ts` and
`heartbeat.ts`, `TransportClientLife.cs` and `TransportReconnection.cs`, `life.rs`, `transport.rs`,
`net/timing.rs` and `clock.rs`; the joined server transports, the broker participants and the
gateways. The dissent: Opus 5.6 (`claude-opus-5-6`), effort xhigh.

### The third round

| Objection                                                                                                                                                                                                                         | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T3-1.** In C#, the filter on `OperationCanceledException` loses the dispose's words over WebSocket when the client has a `Tls` of its own, and over HTTP a connect let through could already meet an `ObjectDisposedException`. | **Accepted**, revises round 1 (T5), whose filter took `OperationCanceledException` alone. The client takes its `HttpClient` or its invoker in the hold that lets the connect through, before anything moves. Over HTTP and WebSocket the filter also takes what the platform throws of one disposed, once an end came. A refusal already read stays: a 403 was run over HTTP and over WebSocket, with the shared invoker and with its own. The connect's test gains a clock that disposes of its client, over every client of C# and TypeScript and Rust's in memory and over a broker, and a C# WebSocket client with an authority of its own. Rust's two others arm that timer under their state's lock (`http/transport_client.rs:1648`, "timer: Mutex::new(timer_of(&inner.clock, timeout))"), which a dispose takes, so such a clock would wait on itself. The clock's row showed that on TypeScript the five clients opened after their dispose; the shared `connect` now lets go of what a connect disposed within its call began. |
| **T3-2.** The four Rust clients read their state, then drop, as three C# clients do. The second round's cure in memory leaves that window open.                                                                                   | **Accepted**, revises round 2 (T2-4). Each dispose takes its connect first and records its end, then goes on as it did: nothing can open from there, so the state read next is final. It is the same statement in the seven clients, C# in memory, over WebSocket and over HTTP and Rust's four, and the CHANGELOG names them. In Rust it goes through the connect's recorded end, so a cancel that came first keeps its words. Tried: no connection dropped without its close.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **T3-3.** The new test, rounds on two threads, passes over the fault it is for.                                                                                                                                                   | **Accepted in part.** The C# test holds the gate, Rust's over HTTP the lock, and the assertion asks a clean end of the server only where the connect opened. Two of its figures are refused. Free rounds do meet the fault over HTTP in Rust, though rarely: once in 1,500. Memory needs 5,000 rounds, not 60,000: 66 faults in 0.8 s, the dispose a spawned task. Rust's memory, broker and WebSocket clients have free rounds, 5,000 each, the held ones meeting the fault over WebSocket twice in 1,000 without the cure.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **T3-4.** The row of `tools/twins.tsv` the design kept says that Rust needs no twin, and Rust has the fault.                                                                                                                      | **Accepted.** The row goes, and Rust takes the test in its four clients. One title serves every side, `a dispose as its connect opens leaves no connection open behind it`. TypeScript has it too, as a sweep of its microtasks, but over a broker, whose test of a dispose between the open and the end of connect is that sweep already. No row is owed for it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **T3-5.** Five public doc comments leave out the cases of a reconnection ended as its attempt opened.                                                                                                                             | **Accepted.** They say that a cancel once an attempt opened closes the connection that attempt opened, if the client still holds it open. Two more said the same as the five and follow: `TransportClientOptions.cs:84-87` and the `signal` of `client/types.ts:86-88`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Judged: five points of the second round's design, with its rationale and its tried code: what a
cancelled reconnection closes and what it waits on, an HTTP client whose clock refuses it a wait,
the words of a cancelled connect, and a dispose that crosses the opening of a connect. The files:
the client transports of the three sides, `ConnectEnd.cs`, `TransportClientLife.cs`, `life.rs` and
`transport.rs`, their doc comments, the C# and Rust tests of a dispose as a connect opens,
`tools/twins.tsv`, and the designs of the listeners' guard and of a server's dispose. The dissent:
Opus 5.6 (`claude-opus-5-6`), effort xhigh.
