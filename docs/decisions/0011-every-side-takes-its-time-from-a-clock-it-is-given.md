# 0011 — Every side takes its time from a clock it is given

- **Status**: accepted
- **Scope**: every implementation, the timers the spec states and section 15.10's clock, what a
  side does of a timer its clock refuses, sections 10.3, 12.8, 12.9, 13.7 and 13.10, the conformance files and their
  harnesses. What a side holds of a duration an application gives it, spec 1.4, is
  [0014](0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md)'s.

## Context

Bead times a great deal: a call waits 5 seconds for its answer, a call id stays reserved as long, a
transfer stalls after 30, a session and a connection end once idle, an HTTP exchange gives up after
5 minutes, a listen is held 30 seconds, a cancel that comes before its request is buried 5, a client
waits between listens and between connections. The typed credential
([0010](0010-a-request-presents-a-credential-of-a-scheme.md)) adds instants from outside: a token's
`exp` and `nbf`. The conformance files state those rules
([0004](0004-one-behaviour-in-every-language.md)), and a case that waits on the real clock for one
passes or fails with the machine's load: a 5-minute timeout is never played, and a 30-second one
costs the run its time.

.NET gives a `TimeProvider`, which `FakeTimeProvider` advances by firing every timer due once the
advance ends. JavaScript's timers are globals, which `@sinonjs/fake-timers` replaces, stepping from
due to due. Two test clocks that advance differently disagree on every timer armed or repeated
within one advance.

Three ways were weighed:

- **A fake clock installed on the globals of the TypeScript harness**, as `@sinonjs/fake-timers`'
  `install()` does, changes no surface. It also moves with Bead whatever else reads the globals:
  `ws`'s close, `undici`'s timeouts, a turn Bead defers, and the test runner's own waits, which it
  freezes. A `TimeProvider` never reaches any of these on the C# side.
- **Short timeouts on the real clock, and bounded waits**, keeps every case at the mercy of a
  runner's load, its durations bent to fit.
- **A clock given to every stack, in each platform's own shape**, reaches Bead's timers and nothing
  else, alike on every side, and lets an application advance its own.

What bounds a platform's own close or socket runs on the platform's clock. A test that waits on such
a bound in real time passes or fails with the machine's load as well. A test can step it only where
the side holds the platform's clock as a value.

## Decision

**What the spec times takes the clock; what bounds a platform's own close, or its socket, takes the
platform's.** The clock times everything the spec times — a call's timeout and a relay's leg B among
it — the bounds of section 15.12, a body's rate among them, but not those it holds a platform's
socket and parser to, and a client's connect and its waits. The platform's clock times, alike on
every side, what bounds a platform's close or stop against a peer that does not answer — a close
handshake, a stop's grace, a disconnect's `DELETE`, a lingering close's 2 seconds — and a heartbeat,
a ping on a connection silent for its `heartbeat`. Each side times its own pings on its stack's
platform clock: a WebSocket's (spec 15.3) in `heartbeat.ts`, `WebSocketHeartbeat.cs` and
`websocket/heartbeat.rs`, and a broker's (spec 15.21;
[0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md))
in `heartbeat.ts`, `Heartbeat.cs` and `broker/heartbeat.rs`. The C# side's WebSocket transports set
.NET's keep-alive to infinite. The conformance files play both heartbeats in real time
([0004](0004-one-behaviour-in-every-language.md)).
What the spec times over a broker beside it takes the clock: a half-open connection's
`acceptTimeout`, and the rate of an envelope's parts (spec 15.18, 15.20). It times as well what
15.12 holds a platform's socket and parser to: what waits for a socket, its pace and its bound,
since each bounds what the platform's socket does; and a head's `headersTimeout`, since the
platform's parser alone sees a head before it is whole, and its check, Kestrel's heartbeat or Node's
`connectionsCheckingInterval`, is internal ([0033](0033-a-side-bounds-what-a-peer-holds-of-it.md)).
These run on the platforms' own timers, `node:http`'s, `undici`'s, `ws`'s, Kestrel's,
`SocketsHttpHandler`'s, hyper's, or on a side's own timer on its stack's platform clock.

**Time has three uses.** A duration runs on a timer. A deadline of Bead's own, a call id's
reservation, is compared on the monotonic reading. An instant from outside, a token's `exp` or
`nbf`, is compared against the wall clock, with its leeway; a credential's session a side keeps is
a timer armed for its credential's end less the wall clock's reading as it comes to be kept, at
each step's due, and again when a renewal moves it. Section 15.10 times a client's inactivity "on a
timer of the client's, never on a reading of its wall clock".

**A stack has one clock, set where it starts and read upward.** The transports and the session
manager take one — `clock` on the TypeScript side, `Clock` on the C# side, `clock` on the Rust side
— and each layer exposes the clock it runs on, a transport given none its platform's. A router's
transport names its clock, and a layer built on another runs on that layer's clock, and refuses one
that differs; a facade given a transport already built takes that transport's clock, and builds its
sessions on it. On the TypeScript side their builder is given it, and a session manager it builds on
another is disposed of, then refused; on the C# and Rust sides their options' clock must be it, and
options on another are refused before any session manager is built. The code the builder generates
adds none: it runs on its transport's clock.

**A router's transport names its clock, on every side.** `clock` is required on
`IRouterServerTransportLike`, `IRouterClientTransportLike` and `IJoinableTransportServer` on the
TypeScript side. `Clock` is required on `IRouterServerTransport` and `IRouterClientTransport` on the
C# side. `clock()` has no default on `ServerTransport` and `RouterClientTransport` on the Rust side.
A transport of an application's own names the clock its timers run on, as Bead's do: the one it was
given, or its platform's. A router, a server or a client runs on that clock and refuses another.
Over a transport that names none, which only a caller past the types can give, it is refused as it
is built: "a client's router runs on the clock of its transport, which names none". No layer falls
back to the clock it is given or to its platform's. A stack's clock is set at its bottom alone, so
a test clock given to a router cannot split one stack across two clocks.

**A stack holds its platform's clock beside it, and a test may replace it.** The platform's clock is
`PLATFORM_CLOCK`, the globals, on the TypeScript side; `TimeProvider.System` on the C# side; and on
the Rust side a runtime's `SystemClock`: two on one runtime are one clock, which read one monotonic
origin, the process's, and a layer takes either for the other. A stack holds it as one value, set
where it starts. Bead's own timers that bound a platform run on it, and a stack given no clock runs
on it. A test replaces it through a seam outside the public surface:

- on the Rust side, the private `on_platform`;
- on the TypeScript side, the option keyed by the symbol `PLATFORM`, which no entry of the package
  exports;
- on the C# side, the internal `Platform` of the options, which `InternalsVisibleTo` opens to the
  tests.

No clock is installed on the globals. A replaced platform clock is named "one of its own", as any
clock that is not the platform's. A platform library's own timers stay on the real clock whatever
the stack holds: `ws`'s close, the header and keep-alive timers of `node:http`, `undici`, Kestrel
and hyper, and the broker clients' own. So does a deferral to the next turn, which no clock times.

**The clock has each platform's shape.** On the C# side it is a `TimeProvider`. On the Rust side it
is a `Clock` trait, its monotonic reading, its wall clock and a timer armed, `SystemClock` the
platform's on a runtime's timers, the core telling it from any other `Clock`, which is `Any`, and a
router built on a runtime without tokio's time driver refused as it is built, never failing at its
first timer ([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)).
On the TypeScript side it is the part of the globals Bead calls — `setTimeout`, `clearTimeout`,
`setInterval`, `clearInterval`, `Date.now` and `performance.now` — which `globalThis` is by default,
so its timers keep the platform's handle, `unref` included where it has one. The pair is a row of
each side's list of terms ([0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md)). The
word is _clock_ ([0003](0003-one-word-one-meaning.md)): `clock`, `Clock`, `IClock`; a _timestamp_ is
the monotonic reading alone, and the instants a side reports are `lastActivity`, and a trace's
`startedAt`, beside its `duration` — the shape of an OpenTelemetry span: a start on the wall clock,
a duration on the monotonic one.

**One ceiling, JavaScript's: 2³¹ − 1 milliseconds**, which the C# and Rust sides keep for parity,
though their timers reach further. Every option and method that takes a timeout refuses a longer one
— a session manager's reset and a server's connection timeout among them — and _never_ is
`Infinity`, `Timeout.InfiniteTimeSpan` and `Duration::MAX`, which arm nothing. One constant a side,
beside its clock. **And one floor: a millisecond, counted whole.** Bead arms no timer for less on
the clock it is given, where Node waits a millisecond at least and .NET fires at once, nor for a
fraction, which both drop. How a side holds a duration an application gives it, between that floor
and that ceiling, is [0014](0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md)'s.

**A timer its clock refuses leaves the side as it was.** What arms a timer prepares it before it
commits anything: a session manager stores a session, or changes a timeout, only once every timer it
needs is armed, and a reset arms the successor before it stops the timer it replaces, so a refusal
stores nothing and tells nothing. What the refusal then does depends on what goes without its timer:

- **A wait with a caller fails**, its cause the clock's error: a key set's deadline (spec 13.9.3), a
  timer an application asks for, of a session manager say, and, where no timer runs before it, a
  call's wait for its answer or a result's wait for its credit. A call whose request went is
  cancelled. The requester of a result cut short is told `PROCEDURE_FAILED`, and what is reported is
  the failure of the resolver that answered (spec 12.7, 12.8).
- **A timer a side restarts of its own runs on**, the one before it kept, and the refusal is
  reported on the router's `error` with the connection: an inactivity timer as a message comes, a
  credential's session as its credential is renewed (spec 13.10), and a call's wait, on each side of
  it, as a chunk comes, as a credit does, and as its result opens or is admitted (spec 12.8). A call
  whose result waits for the budget is bounded by that wait, so a credit whose timer is refused
  leaves it waiting. Under a clock that goes on refusing, each chunk and each credit is a report,
  and the last timer armed ends the call.
- **What nothing bounds any more takes its safe side**, the refusal reported the same way. A
  connection is closed (spec 13.7), and a credential's session ends (spec 13.10). A request's
  transfer, as it opens or as the budget admits it, is answered `PROCEDURE_FAILED` and holds nothing
  (spec 12.8). A call id stays reserved, and a call abandoned, until its connection closes (spec
  10.3, 12.9).
- **An opening whose wait for the budget is refused ends at once**, whatever timer its call has:
  those behind it would wait as long as it does (spec 12.4, 12.8). A request's is answered
  `PROCEDURE_FAILED`, the refusal reported. A result's fails its call with the clock's error.

No refusal ends a router. A connection left with no timer to bound its silence, as it opens or as
its session or its last listen ends, is closed in a later turn than the event that met the refusal:
a transport may tell a close within the call, ahead of what its router has yet to hear. A
credential's session ends in a turn of its own too, past the answer that kept it. A session's own
timer refused closes nothing, since its timeout ends the session alone (spec 13.7). A session's
activity stamps before it restarts its timers, on every side alike. The round that settled the first
of these rules is [0004](0004-one-behaviour-in-every-language.md)'s, on the converse twins' six
divergences, and the one on a timer a server restarts is
[0023](0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md)'s.
What a clock throws as a router, its server or its sessions clear a timer is reported on the
router's `error`, and what cleared it carries on: a call settles, a connection that closed is
forgotten, a dispose ends. A timer it did not clear does nothing when it fires. A Rust router ends
there, as on any panic of a turn
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)). A session
manager with no server has nowhere to report it.

**`advance` steps.** It settles the side; takes the earliest timer due by now plus its milliseconds;
sets both readings to that due; fires it; settles; and so on, then sets the readings to now plus its
milliseconds. A callback reads its own due, a timer it arms counts from there, and a periodic timer
fires once for each period crossed, each at its own due. The C# harnesses' test clock keeps the
timers armed on it and fires them from due to due, a `FakeTimeProvider` giving its readings alone:
the fake fires a timer due within an advance with its readings at the end already, and timers due at
once in no order of its own. The TypeScript side's test clock is `@sinonjs/fake-timers`'
`createClock()`, never installed on the globals, and its `tickAsync` steps. The Rust side's is the
core's own `SteppingClock`, in its test kit, the C# one's twin, its own timers in armed order:
tokio's paused time is not it, since it moves no wall clock, fires every timer due at once in its
own order and settles nothing between them. Each passes one shared table of clock cases,
`spec/clocks.json`: two timers chained in one advance, a periodic timer across three periods, timers
due at once, the wall clock moved alone. A periodic timer is armed again as it is taken, before its
callback runs: it fires after every timer armed before it fired, and before any its callback arms. A
due is counted in whole milliseconds, a fraction dropped, as Node and .NET count it; each test clock
refuses a timer for less than a millisecond or past the ceiling, and an advance within another, so
what Bead never arms fails a test on every side.

**An `advance` follows a timer armed.** Each side's test clock counts the timers armed and their
dues, and `until` waits for "a timer armed, due its milliseconds from now" before an advance:
`spec/check.py` refuses an `advance` that no such `until` precedes since the last send, expect or
advance. Bytes and gauges prove what crossed the wire; this proves what the side means to fire.

**The wall clock starts where a file says.** Each conformance file states its start as an RFC 3339
instant, and every side's test clock starts there; `advance` moves both readings together, and a
step of its own moves the wall clock alone, forward or back, as a clock set by hand moves.

**Randomness is not time.** A wait drawn at random keeps its platform's draw, and the TypeScript and
C# sides check it by its bounds, the wait their HTTP client draws before it listens again: advanced
to a millisecond short of half the wait, nothing; advanced to the whole of it, what it waited for.

**The clock does not order sockets.** A case where a timer ends a connection under an exchange
handed on expects the exchange `orLost` (spec 15.7): the clock makes the end come on time, not its
bytes come first.

**Every language plays the contract in readings and deadlines.** A side is given a monotonic reading
and a wall one; a deadline is due once the monotonic reading reaches it, and is acted on at the
side's next turn — a timer's callback, or a loop's cycle; `advance` moves the readings and lets the
side take its turns. The shapes above are the TypeScript, C# and Rust sides', the Rust side's mapped
by [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md); a language
that joins maps the contract in its own record, and a 1 kHz loop with no timer to create maps it to
deadlines it polls each cycle.

**The rule has its gate** ([0006](0006-a-rule-has-its-gate.md)). On the C# side, the banned-API
analyzer (RS0030) refuses `DateTime`'s and `DateTimeOffset`'s `Now` and `UtcNow`, `Stopwatch`,
`Environment.TickCount64`, a `Timer`'s constructors, and `Task.Delay` and `CancellationTokenSource`
given no `TimeProvider`. On the TypeScript side, oxlint's `no-restricted-globals` and
`no-restricted-properties` refuse the globals' timers and clocks. On the Rust side, clippy's
`disallowed-methods` and `disallowed-types` refuse tokio's sleeps, intervals and timeouts,
`SystemTime::now` and the `Instant`s, so that time goes through the clock
([0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md)). The
platform's clock is read where a stack starts and nowhere else: oxlint's `no-restricted-properties`
refuses a member of `PLATFORM_CLOCK`, the banned-API analyzer refuses `TimeProvider.System`, and
clippy's `disallowed-methods` refuses `SystemClock::on`. Each exception is suppressed where it
stands, with its reason, as [0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md)
overrules an analyzer.

## Consequences

**The TypeScript side's tests take a development dependency**, `@sinonjs/fake-timers`, through its
own lockfile ([0005](0005-a-toolchain-per-language.md)), never installed on the globals.

**Advancing a clock is deterministic for the timers on the clocks a side holds.** A test that
waits on a bound of Bead's own over a platform may step a test clock in the platform's place. It is
deterministic when each step waits on what its due depends on, a timer armed, a frame or a pong
read, never on a rest. A conformance case marked `realTime` plays on the platform's clock
unreplaced, on every side: a head's 408, its `after` and its `within` around its time
([0033](0033-a-side-bounds-what-a-peer-holds-of-it.md)), a WebSocket's ping, a broker's heartbeat.
So does a test of a library's own timer, or of the default itself, each bounded generously. A test
on any side may step the WebSocket heartbeat by giving its transport a test platform clock. The
support matrix records which close timer each side can step.

**Every WebSocket end bounds its close on its platform's clock.** Each closing handshake, begun or
answered, waits its close timeout at most from its beginning, 5 seconds by default (spec 15.3,
[0014](0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md)'s place
`webSocketTransport.closeTimeout`), the TypeScript client handing it to `ws`; a client over the
global `WebSocket` leaves its close to its platform, a platform row of the support matrix ("A
WebSocket client's message limit, its ping and its close timeout"). The TypeScript client's is
`ws`'s own timer, which stays real.

**No conformance case holds a timer a server's clock refuses**, since no step has a clock that
refuses. Twins hold it on each side:

- `closes a connection whose timer its clock refuses as it opens, the refusal reported with it, and nothing keeps it`;
- `closes a connection whose timer its clock refuses as its session ends, the refusal reported with it, and the delete returns`;
- `closes a connection whose timer its clock refuses as its last listen ends, the refusal reported with it`;
- `keeps a connection whose timer its clock refuses as a message comes, the refusal reported with it, its call answered and the timer it had running on`;
- `keeps a connection whose timer its clock refuses as a message comes during a listen, its call answered and no connection timer left running`;
- `an update, a reset or a touch whose timer its clock refuses fails its caller, the timer before it running on, and nothing is reported`;
- `a credential's session no timer bounds as it is first kept ends behind the answer, the refusal reported with its connection`;
- `a credential's session no timer bounds as a cancel hands its place over ends, the cancelled call's signal aborted`;
- `a renewal whose timer its clock refuses is answered and leaves the session its end, its timer and a JWT's data`;
- `a renewal whose timer its clock refuses ends the session at the end it had, and one whose next step it refuses ends then`;
- `a request's transfer whose timer its clock refuses is answered PROCEDURE_FAILED and holds nothing`;
- `a transfer whose timer its clock refuses as a chunk comes keeps the timer it had, the refusal reported`;
- `a call id whose reservation's timer its clock refuses stays reserved until its connection closes, and its call ends`;
- `a call abandoned whose timer its clock refuses stays abandoned until its connection closes, its transfer ended`;
- `a call whose timer its clock refuses as its result comes fails with the clock's error and is cancelled`;
- `a result whose timer its clock refuses is answered PROCEDURE_FAILED in its place, the refusal reported once`;
- `a call whose timer its clock refuses past its first keeps the timer it had, the refusal reported`;
- `a result comes whole though its clock refuses each timer behind its call's own`;
- `a result that comes as its request goes and whose timer its clock refuses fails its call, which is cancelled`;
- `a result whose timer its clock refuses at a credit keeps the timer it had, the refusal reported`;
- `a call whose result waits for the budget ends with that wait, whether a credit of its request sets a timer going or its clock refuses it`.

What a transport throws as its router asks it of a connection or a procedure fails its call as a
refused timer does: `what a transport throws once a credential resolved fails its call and is
reported`, and `what a transport throws as it is asked of a procedure or of a relay's target fails
its call and is reported`. Its router asks only what a request needs: `a relayed request crosses
though its target's transport throws as it is asked what that request does not need`. A relay's
target may be a connection or a client's router: what either's transport throws takes this road.

A call of the side's own fails with the throw itself, before anything of it goes. It is counted
`error` (`debugging.md` 9.3, 9.6), and reported nowhere, since its caller holds it: `a server's own
call whose transport throws as it is asked what the call needs fails with that throw, counted an
error and reported nowhere` on a server, and `fails a call with what its transport throws as it is
asked what the call needs, nothing sent, and asks nothing of one that presents none` on a client.

## The Tenth Man

A broker's heartbeat on the platform's timer, and what the spec times over a broker on the clock met
the round of the broker's core, which
[0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md) keeps.

The decision met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) in
ten rounds here, and in two more on durations, which
[0014](0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md) holds. Its objections, each
with the answer that holds:

### The clock

| Objection                                                                                                                | Answer                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `advance` has no semantics, and the two test clocks already disagree on every timer armed or repeated within one advance | Accepted: `advance` steps from due to due on both sides, and both test clocks pass one shared table of clock cases.                                                                                                |
| Across a socket, an `advance` can run before the server arms the timer it means to fire                                  | Accepted: each test clock counts its timers armed, `until` waits for one, and the check refuses an `advance` that none precedes.                                                                                   |
| The TypeScript ping on the clock creates a difference, and drops its connections on any advance of two heartbeats        | Accepted: both pings run on the platform's clock, never the clock given, and the conformance files play them in real time; a side's own tests may step its platform's clock (see "The platform's clock in tests"). |
| The wall clock is not read "for what is reported alone": 0010 compares `exp` and `nbf`, and no start is stated           | Accepted: three uses of time, the wall clock's start in each file, a step that moves it alone, and 15.10's word.                                                                                                   |
| The ceiling rests on a false premise about .NET, and the same long timeout meets three behaviours                        | Accepted: the ceiling is JavaScript's, kept for parity, refused everywhere, and _never_ is `Infinity` or `InfiniteTimeSpan`.                                                                                       |
| `time`, `ITime` and `timestamp()` break one word, one meaning                                                            | Accepted: the word is _clock_, a timestamp is the monotonic reading, and the reported instants are `lastActivity`.                                                                                                 |
| The TypeScript clock copies a .NET type no JavaScript tool implements                                                    | Accepted: it is the globals' own shape, `globalThis` by default, and the test clock is `fake-timers`' `createClock()`, never installed.                                                                            |
| A façade's one clock cannot reach layers given already built, and the draft decides the builder's surface                | Accepted: one clock a stack, read upward, a differing one refused, and the generated code adds none.                                                                                                               |
| Bounding the WebSocket close at 5 seconds alike is a shared behaviour no clause states                                   | Accepted: 15.3 states the close timeout, 5 seconds by default, which both clients and both servers hold on the real clock ([0033](0033-a-side-bounds-what-a-peer-holds-of-it.md))                                  |
| What the clock reaches is drawn by an inventory, which misses a timer, with no gate                                      | Accepted: one rule, what the spec times against what bounds a platform's close, and the analyzers' gate.                                                                                                           |
| The record lands with no shared case of `advance`, and 0010 says the clock lands with it                                 | Accepted: `advance` has its step, its rule, both test clocks and a case in each file.                                                                                                                              |
| A timer-callback contract cannot be mirrored by a C side polling deadlines on a 1 kHz loop                               | Accepted: the shapes are the TypeScript and C# sides'; the contract every language plays is in readings and deadlines.                                                                                             |
| Randomness is left on the platform, yet a TypeScript test swaps `Math.random`                                            | Accepted: both sides check a drawn wait by its bounds, and the swaps go.                                                                                                                                           |
| The first cases close connections under exchanges cut after their head, which the clock does not order                   | Accepted in part: the clock does not order sockets, and such a case expects `orLost`, which the transports' file has; a lingering close is the transports' to weigh.                                               |

### The test clocks

| Objection                                                                                                                                                            | Answer                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bead does arm a timer for no time — a server given a connection inactivity timeout of 0 — and a millisecond counted for it describes `fake-timers`, neither platform | Accepted: one floor, a millisecond; a timeout under it is refused wherever one is taken, and a server's inactivity timeout of 0 on both sides; both test clocks refuse a timer for less, and no case pins what they would do with it.          |
| "A periodic timer is armed again last" is false of both test clocks once its own callback arms a timer due with its next firing                                      | Accepted: the rule is stated in Bead's terms — armed again as it is taken, before its callback — and a case pins the order its callback's timers take.                                                                                         |
| The ceiling is a gate on the C# test clock alone, where `fake-timers` fires a timer past it a millisecond later, as Node would                                       | Accepted: both test clocks refuse a timer past the ceiling, and an advance within another; a session that ends at an `exp` past the ceiling arms the ceiling, then what is left ([0010](0010-a-request-presents-a-credential-of-a-scheme.md)). |
| Fractional dues diverge: `fake-timers` and .NET truncate to whole milliseconds, the C# test clock kept ticks                                                         | Accepted: a due is counted in whole milliseconds, a fraction dropped, on both test clocks.                                                                                                                                                     |
| The record changes without this round's objections, and the other files restate a part of `advance`                                                                  | Accepted: the objections are kept here, and the other files refer to `spec/clocks.json` for what `advance` means.                                                                                                                              |

### The trace's instants

| Objection                                                                                                                                                           | Answer                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Timing" already means a policy of the application's, the pace of notifications (0002), and the W3C standard it borrows from reads its start on the monotonic clock | Accepted: no wrapper and no word for one; `startedAt` and `duration` sit flat on the event, as every other member, in the shape of an OpenTelemetry span.               |
| "When the call started" is false of a notification, whose steps each took a start of their own, a failed notify two                                                 | Accepted: one meaning for every step — a notification's is when it is sent or heard — and a failed notify tells its failure at its sent step's start, with a twin test. |
| On the C# side, 0007 decides the types: a `DateTimeOffset` and a `TimeSpan`, the statistics with them, the truncation to whole milliseconds kept                    | Accepted: `StartedAt` and `Duration` in the platform's types, the truncation explicit, a twin test advancing 30.6 ms and telling 30.                                    |
| The renaming leaves 0011, the changelog, the demo, an internal `event` and the matrix behind                                                                        | Accepted: the internal wall reading is `instant`, and the matrix's row names every instant a side reports.                                                              |

### On the words of a layer's clock

| Objection                                                                                                                                         | Answer                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A clock is still named apart on the C# side, by its type or as "the system's", so twins that pin the whole refusal would pin two strings          | Accepted: every side names a clock "the platform's" or "one of its own"; a clock's type, if it is wanted, comes to every side at once, by a decision. The prose that calls `TimeProvider.System` the system's clock stays: it names the platform's in its platform's own word.                                                                                                                               |
| One side alone pins the refusal: the Rust side asserts its end and the C# side its exception's type                                               | Accepted: each side's twin asserts the whole message.                                                                                                                                                                                                                                                                                                                                                        |
| The twins' titles do not pair: the Rust side plays two versions of the refusal, and each other side lacks one of them                             | Accepted: one title on every side, the TypeScript side's, which names the sessions, its cases joined under it; the TypeScript side gains the twin of a server's sessions built with their own options.                                                                                                                                                                                                       |
| The joined twin holds a case the TypeScript side alone can play, a router a builder made on another clock, and nothing says why                   | Accepted: the builder of a router is internal to the TypeScript side, and its tests alone give one ([0047](0047-every-side-shows-one-public-surface.md)). An application gives a builder of sessions by `IServerLayers`.                                                                                                                                                                                     |
| No side is the reference, so "the TypeScript side's words" are no ground, and every sentence that states the rule says "sessions"                 | Accepted: the noun rests on a rule. One object holds the clock, the session manager, one concept on every side, which the family names as it names "a service manager" and "a server's router", and the template's verbs are singular. The sentences that state this refusal with the layer as subject take that noun; "sessions" stays where it names the member, the option, the gauges or the collection. |
| A plural layer, "a server's sessions", is left unweighed                                                                                          | Accepted, and the plural refused: it asks the template for a number its verbs agree with, on every side and in every assertion of it, for one caller, and makes its subject the sessions, which hold no clock.                                                                                                                                                                                               |
| Nothing tells a caller the layer is named in the singular, and a facade's other layer, its services, is plural on every side                      | Accepted: each side's documentation of a layer's name says it is named in the singular, which the refusal's verbs agree with.                                                                                                                                                                                                                                                                                |
| The C# side changes two words, the layer and the one beneath, where the Rust side changes the layer alone                                         | Accepted: the change is stated as it is.                                                                                                                                                                                                                                                                                                                                                                     |
| A message released on two sides changes, and the changelog says nothing                                                                           | Accepted: the changelog's fixes say it.                                                                                                                                                                                                                                                                                                                                                                      |
| The record states a builder given the clock, the TypeScript side's mechanism, as every side's, though it is why the thing refused differs in kind | Accepted: the record states both, a session manager built then refused and disposed of on the TypeScript side, its options refused before any is built on the C# and Rust sides.                                                                                                                                                                                                                             |

### The platform's clock in tests

| Objection                                                                                                                                                                                                | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A simpler design was passed over: the Rust side passes the platform's clock through a private constructor, and the TypeScript side's equivalent is a seam outside the surface, not the globals installed | Accepted: the probes reproduce. The twin passes on installed globals, but an `expect.poll` inside the window breaks Playwright's runner and hangs the run. A stack holds its platform's clock as one value, set where it starts. A test replaces it through `on_platform` on the Rust side, the option keyed by `PLATFORM` on the TypeScript side and the internal `Platform` of the options on the C# side. Nothing is installed on the globals.                                                                        |
| What an install reaches is not what 0011 says: not `node:http`'s timeouts, but `ws`, `undici`, `AbortSignal.timeout` by load order, and Bead's own deferrals to the next turn                            | Accepted: the reach is stated by ownership. Bead's own bounds of a platform run on the platform's clock the stack holds, and a library's timers stay real. The `DELETE`'s `AbortSignal.timeout` becomes a timer on that clock. Bead's deferrals to the next turn stay on the globals. The Context's list is corrected.                                                                                                                                                                                                   |
| An install works only under a contract no gate keeps, and breaking it hangs the run rather than failing a test                                                                                           | Accepted: with the seam there is no install, so no contract. "Never installed on the globals" stays true in 0011 and in the code.                                                                                                                                                                                                                                                                                                                                                                                        |
| The proposal leaves the conformance files' `realTime` cases undecided: one case cannot be stepped on two sides and real-time on the third                                                                | Accepted: the conformance files keep `realTime` on every side, and the players build their stacks on the platform's clock unreplaced. A replaced platform clock is for each side's own tests.                                                                                                                                                                                                                                                                                                                            |
| "Rust shows it works" overstates: a stepping test still rests 50 ms on the real clock, Rust's broker heartbeat has no seam, and hyper's header timer is tokio's                                          | Accepted in part. Accepted: a stepped test is deterministic only when each step waits on what its due depends on, never on a rest; the rest before the next beat in the Rust twin becomes a wait on the pong being read; the broker's participant and the MQTT adapter gain `on_platform`; hyper's header timer is a library's and stays real, as Node's and Kestrel's do. Refused: the other rests cited do not precede a step. One is a poll within patience, and the rest prove that nothing comes within their time. |
| "As its platform allows" brings back a per-side, per-timer inventory with no gate, which 0011's own round refused                                                                                        | Accepted: one rule by ownership, and its gate. oxlint refuses a member of `PLATFORM_CLOCK`; the banned-API analyzer refuses `TimeProvider.System`; clippy refuses `SystemClock::on`. Each read where a stack starts is suppressed with its reason. The record lists what stays real, the libraries' timers.                                                                                                                                                                                                              |
| The C# cost is left out, and the seam's shape is not named under 0007                                                                                                                                    | Accepted: the seam is an `internal` init member `Platform` on each options record of a component that arms a platform's bound. Every one of Bead's own bounds of a platform moves to it in one stage. The keep-alive alone stays .NET's, a row of the support matrix.                                                                                                                                                                                                                                                    |
| A replaced platform clock is named differently on each side, and "the real clock" becomes wrong once it can be replaced                                                                                  | Accepted in part. Accepted: the record says "the platform's clock". A stack given no clock runs on its platform's clock on every side, so a replaced one is named "one of its own" everywhere, as on the Rust side. Refused: renaming the `realTime` mark, or the titles that say "on the real clock". Each plays the platform's clock unreplaced, which is the real one.                                                                                                                                                |
| The install turns many statements false, so the revision must bring every one along                                                                                                                      | Accepted: under the seam, the "never installed" sentences stay true. The revision changes 0011's Context, Decision, Consequences and the answer about both pings; 0004's paragraph on the heartbeats; 0044's sentence on the platform's socket; the TypeScript README; and the heartbeats' doc comments on every side. 0038, 0040, 0014 and 0033 still hold.                                                                                                                                                             |
| The support row belongs in Differences, kind platform, not in Leveled down, and its cells depend on the mechanism                                                                                        | Accepted: a Differences row of kind platform, "A WebSocket's heartbeat and close timeout, stepped by a test". The TypeScript and Rust sides cite their stepped twins. The C# side cites its real-time twin and names .NET's keep-alive. The TypeScript client's close timeout is `ws`'s own timer, which no seam reaches.                                                                                                                                                                                                |

### A transport's clock on the Rust side

The Rust side's transports exposing their clock met the Tenth Man in one round. Its objections,
each with the answer that holds:

| Objection                                                                                                                                                                                                                                                 | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The Rust platform's clock has no identity: each transport given none builds its own `SystemClock`, its own origin, and the join compares by pointer, so exposing it refuses a join of two transports given none, and `examples/hello/rust` stops starting | Accepted: two `SystemClock`s on one runtime are one clock, read from one monotonic origin, the process's, and `clock_of` and the join take either for the other. A per-runtime registry was refused: a reused runtime id could hand a new runtime a dead clock. Each side gains the twin `joins two transports given no clock, on the platform's`; hello starts unchanged, probed. Decision 0011 states the Rust platform's clock as a runtime's.                           |
| No twin asserts the router's refusal: TypeScript's transport twin makes two checks, C#'s three, none a refusal, and no C# test refuses a layer given its own clock over a transport on the platform's                                                     | Accepted: the Rust twin makes C#'s three checks, the router's clock by identity; the refusal over a Bead transport given none goes into `runs_on_its_transports_clock_and_refuses_another`, over an in-memory transport, as TypeScript's twin does over a WebSocket one; C#'s `Runs_on_its_transport_s_clock_and_refuses_another` gains the same case. The row closes, so no cell cites it: the twins hold it.                                                              |
| A required `clock()` moves Rust from TypeScript's router contract to C#'s, drops the `on_own` case, and opens a difference no row holds                                                                                                                   | Answered in "A router's transport names its clock": every side's router transport names its clock, so the Rust side holds C#'s contract, and no layer runs on a clock of its own over a transport that names none.                                                                                                                                                                                                                                                          |
| A required `clock()` compared by pointer needs the same `Arc` on every call, which the proposal does not say, and an application's transport returning a fresh platform clock is refused in words that name the platform's twice                          | Accepted in part: equality removes the trap, a fresh `SystemClock` on the same runtime being the same clock (probe 3 accepted); one on another runtime is another clock, still refused in words that name the platform's twice. The doc comments say "the same on every call", which a test clock needs.                                                                                                                                                                    |
| The inventory misses most of what the change touches: 29 implementors, the tests built on `Clockless`, the facades' own checks, hello, and the break users meet                                                                                           | Accepted: every implementor names its clock, and the test kit holds no transport that names none (see "A router's transport names its clock"); the design lists the eight transports, the fields that go, and every test that changes or is added. The facades' checks go, the server refusing in the other sides' words; hello is held by CI's pairs. The CHANGELOG names the break: a server or a router given another clock over a Rust transport given none is refused. |
| A router built on its own runtime over a transport given none moves its timers to the transport's runtime, silently                                                                                                                                       | Accepted: the doc comments of the routers', the server's and the client's `runtime` say the owner runs there and the timers on its clock's runtime. A refusal was refused: it would be Rust's alone, and the same holds today for a transport given a clock.                                                                                                                                                                                                                |

### A router's transport names its clock

The clock required on every side's router transport met the Tenth Man in one round. Its objections,
each with the answer that holds:

| Objection                                                                                                                                                                                                                                                                                          | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The weighing costs "optional" only in its weakest form. It never costs a transport that names no clock running on the platform's, with a router given another refused. That shape closes the same hazard and breaks no surface.                                                                    | Accepted in part: that shape is weighed as a way of its own, with its gains and costs. It is refused on decisions already taken. CLAUDE.md's parity rule brings TypeScript and Rust to C#'s required clock. On Rust, "the platform's" must pick a runtime, and the router's runtime is the fallback this row closes. On C#, a default member would silently replace CS0738 for a class that declares a more-derived `Clock`. A wrapper that forgets the clock does not compile under required, on every side. The tests move their clock either way. |
| On TypeScript the fallback does not go away: under a `clockOf` that trusts the types, a JavaScript caller's transport with no clock gives a router on the platform's clock whose `clock` reads `undefined`. A clock given over it is refused in words that call the absent clock "one of its own". | Accepted: `clockOf` refuses a clock beneath that is none, as each layer is built: "a client's router runs on the clock of its transport, which names none". The routers and façades all go through it. C#'s `Clocks.Of` refuses a null beneath in the same words, since past its nullable annotations its router core falls back the same way. Each side's two routers test it under one title. The Rust side cannot be given none, so each test has a `native` row of `tools/twins.tsv`.                                                            |
| Required costs a Rust application transport more than a one-line member. It builds a clock fallibly, inside a runtime, and the runtime of its timers moves from the router to whoever builds the transport.                                                                                        | Accepted in part: the weighing counts it, and the CHANGELOG names `SystemClock::new`, built with the transport. Bead's own transports already work this way. An `#[expect]` is needed only for `SystemClock::current` or `on`, which `clippy.toml` disallows; `SystemClock::new` is allowed.                                                                                                                                                                                                                                                         |
| The join's `transports[0].clock()` fails the workspace's `indexing_slicing` lint. No clippy run holds it. Four signature-only test implementors are missing from the inventory.                                                                                                                    | Accepted in part: the join reads `transports.first()` in place of its empty check, and the refusals keep their order. The four implementors are listed. Every clippy invocation CLAUDE.md lists holds the shape, as the Rust side's gates hold every change.                                                                                                                                                                                                                                                                                         |
| RFC 1105 is cited by the wrong clause: the change adds no trait item. It changes an item's signature and drops its default.                                                                                                                                                                        | Accepted: the record cites "Major change: any non-trivial change to item signatures". The conclusion is the same.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| The client twin's third check moves to a WebSocket transport, where C#'s runs over the test kit's scripted transport given no clock.                                                                                                                                                               | Accepted: `alone` is a router over the scripted transport given no clock, on the platform's, on the TypeScript side by its factory's default and on the Rust side by a `SystemClock` given to `ScriptedClient::new`. This is C#'s `told`.                                                                                                                                                                                                                                                                                                            |

### On the timers a router arms

What a router does of a timer its clock refuses met the Tenth Man in one round, with what it asks
its application, whose objections
[0045](0045-a-router-takes-what-its-application-makes-in-one-queue-behind-the-turn-that-tells-it.md)
holds.

| Objection                                                                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1. The rule covers a renewal and a first keep, and leaves out the timer's own due. With the dispose taken out of Rust's `timer_of`, all three sides then notify past a credential's end       | Accepted. A session no timer bounds ends in a turn of its own, as at _R_ ≤ 0, and its subscriptions fail `SESSION_REQUIRED`. The refusal is reported with its connection. Spec 13.10, step 3, says it                                                                                                                                                                                                                                                          |
| T2. "Nothing stored, the call fails `PROCEDURE_FAILED`, no subscription stays" cannot hold where the answer has gone. One rule covers every first keep                                         | Accepted in part. T1's rule serves them all. A session is first kept at four moments and not three: as its resolver subscribes, as its answer goes, as that answer keeps anew a session ended meanwhile, and as a cancel hands its place over. A side does not have to undo a subscription in each case either: TypeScript marks its call "in flight before it is registered" (`notifications/subscription-places.ts:320`), so a call that fails takes it back |
| T4. A command whose call id's reservation is refused never settles on TypeScript and C#, and a request whose transfer's timer is refused is never answered. No open row can hold a lost answer | Accepted in part. Both are in this change, with the abandoned call's timer and those of a result, and no open row is written. A transfer refused so is answered `PROCEDURE_FAILED`, where the objection would answer as for a silent one: the peer was not silent, and 9.0 gives that code to "a failure a side answers for an error of its own" (`spec/spec.md:400`)                                                                                          |
| T5. On C#, a guard around `OnResolved` alone still loses what opening a transfer throws, in the same continuation                                                                              | Accepted. The guard is around the whole continuation, and around the same steps run at once or posted. What it catches fails the call and is reported with its connection. TypeScript guards the same steps, and Rust answers a transport's panic there alike                                                                                                                                                                                                  |
| T6. "The session keeps the end and the timer it had" lets a refused renewal move a `JWT`'s data                                                                                                | Accepted. The data stays with the end, as 13.10 has it. An `ELSEWHERE`'s moves, since 13.10 ties it to the request taken last                                                                                                                                                                                                                                                                                                                                  |
| T8. No port says that a clock may refuse a timer, and one rule, by what is left without its timer, serves better than one for each place that arms                                             | Accepted in part. The rule is written once, above, by what is left. "State it on the three ports" does not hold for C#, whose port is not Bead's to document: "On the C# side it is a `TimeProvider`" (this record, `:110`). The sentence is on the options of Bead's that take one, on `IClock.setTimeout` and on `Clock::arm`                                                                                                                                |
| T13. On Rust, `timer_of` without its dispose leaves a transfer with no bound, and a call id and an abandoned call unknown                                                                      | Accepted, and confirmed by a run. The dispose goes in the same commit as each caller gets its own outcome                                                                                                                                                                                                                                                                                                                                                      |

Judged: `spec/spec.md` at 9.0, 10.3, 11.7, 12.9, 13.7 and 13.10, this record, `docs/support.md`,
`clock.ts`, `credential-sessions.ts`, `subscription-places.ts`, `router/core.ts`,
`router/requester.ts`, `pending-calls.ts`, `answering-calls.ts`, `receiving-transfers.ts`,
`RouterServer.cs`, `SubscriptionPlaces.cs`, `RouterCore.cs`, `PendingCalls.cs`, `AnsweringCalls.cs`,
`ReceivingTransfers.cs`, `clock.rs`, `router/core.rs`, `router/requester.rs`, `router/answers.rs`
and `router/server.rs`; dissent by claude-opus-5-6 at xhigh effort.

### On the timers a router arms, a second round

What the round above settled met the Tenth Man again, with what a side asks its transport. No
objection was on what a side asks its application, which
[0045](0045-a-router-takes-what-its-application-makes-in-one-queue-behind-the-turn-that-tells-it.md)
holds.

| Objection                                                                                                                                                                                                                                                                       | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1 (revises round 1, T8). One timer, set going again at four places, has two opposite rules. A request received keeps the timer it had. A result received, a result sent and a request sent end their call, though the timer before still runs, and an answer that came is lost | Accepted. The rule T8 asked for, by what is left without the timer, holds for every wait of a call. The timer before runs on and the refusal is reported. With none before, the wait ends. A result's opening keeps its call's own timeout, which bounds it until its next chunk. On the Rust side the budget's wait sits where the call's timer does and bounds nothing once the budget admits the result, so it is let go of first. The cost, under a clock that goes on refusing: a report at each chunk or credit, and a transfer still moving that ends as the last timer armed comes due, `TimeoutError` or `TRANSFER_STALLED`, never sooner than the refusal would have ended it                               |
| U2. The twin on a renewal's `JWT` data waits four turns of the event loop on the TypeScript side, where Web Crypto verifies off that loop, so it fails on a busy machine                                                                                                        | Accepted. The test waits for what is sent. C# and Rust verify within the turn, and their `settle` waits until nothing is left to run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| U3. Spec 9.0 promises an answer to what a transport throws as it is asked, and no side gives it for `takesProcedure`. On the Rust side, a relay's target whose transport panics is answered `DESTINATION_UNREACHABLE`                                                           | Accepted, for the relay's three questions: whether its target is two-way, carries a credential and is secure. Each fails its call `PROCEDURE_FAILED`, reported with the connection the request came on. `takesProcedure` is asked within a guard on every side, for the procedure and as a side looks whether its service is known. A router asks its transport only what a request needs, so one that presents no bearer credential crosses whatever its target's transport throws as it is asked of credentials. The sides differed there: C# failed it, TypeScript answered `DESTINATION_UNREACHABLE`, and Rust sent it with an error told. One twin plays the five questions, and another the requests that cross |
| U4. A credential that holds is told `SESSION_REQUIRED` for a fault of the server's, where 9.0 gives `PROCEDURE_FAILED` to a side's own errors                                                                                                                                   | Accepted in part. The other code had not been weighed, and now is. `SESSION_REQUIRED` stays. Spec 13.6 gives it to every subscription of a session that ends, whatever ended it, and the session did end. The code takes nothing from the credential: such a failure "withdraws nothing" (spec 13.4), and by 13.10 "Ending a session refuses no credential". The passage of 9.2 the objection rests on is about a request refused, whose client does withdraw. The server's fault is told on its `error`, where it can be mended                                                                                                                                                                                      |
| U5. On the TypeScript side, a result that comes back within its transport's `send` is held with nothing to bound it when its timer is refused                                                                                                                                   | Accepted. The call fails at once, and is cancelled. The twin passes on C# and Rust, which post a message to a later turn                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| U6. A result cut short by a refused timer is told to the peer as `PROCEDURE_FAILED`, and reported nowhere when its resolver catches the failure                                                                                                                                 | Accepted in part. 9.0 and 12.7 read as if the side reported it apart. They now say what every side does: the cut fails the resolver's answer, and what is reported is that resolver's failure (spec 9.5). The cut reports nothing itself. A resolver that catches the failure has been told, as a caller is by "an update, a reset or a touch whose timer its clock refuses fails its caller", where "nothing is reported". A stall and a transport's refusal take the same road on every side                                                                                                                                                                                                                        |
| U7. A call id whose reservation's timer is refused could be free at the end its side already keeps, and stays reserved until its connection closes                                                                                                                              | Accepted in part. The cost is named: an entry for each such call, for as long as its connection. The remedy is refused. Call ids are drawn in sequence, "each draw starts where the last one stopped" (`implementations/dotnet/src/Bead.Core/Envelope/CallIds.cs:43`), so an entry read past its end is met again after 2³¹ − 1 draws. A gauge that forgets as it counts would free it only where an application reads its gauges. RFC 9293 §3.4.3's quiet time is a lower bound, and a call id held longer keeps what spec 10.3 guarantees. The dissent itself has the design hold as it is                                                                                                                          |

Judged: `spec/spec.md` at 9.0, 9.2, 9.11, 10.3, 11.7, 12.7, 12.8, 13.4, 13.6 and 13.10, this record,
[0045](0045-a-router-takes-what-its-application-makes-in-one-queue-behind-the-turn-that-tells-it.md),
`docs/support.md`, `router/core.ts`, `router/requester.ts`, `pending-calls.ts`, `identifiers.ts`,
`router-server.ts`, `relay.ts`, `router-server.test.ts`, `RouterCore.cs`, `RouterCore.Requester.cs`,
`PendingCalls.cs`, `CallIds.cs`, `Relay.cs`, `router/core.rs`, `router/requester.rs`,
`router/answers.rs`, `router/parts.rs`, `router/server.rs` and `router/relay.rs`; dissent by
claude-opus-5-6 at xhigh effort.

### On the timers a router arms, a third round

The round was bounded to what the second one's corrections added.

| Objection                                                                                                                                                                                                                                                                                                                                                                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1 (revises round 2, U3). On the Rust side, one relayed request ends the whole server when its target is a client's router whose transport panics as it is asked `is_secure` or `carries`. No answer goes, and the next request gets none either                                                                                                                                                           | Accepted. U3's answer covered a connection as the target alone. Both questions to a client's router are asked within a guard, which [0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md) wants at every site that calls the application's code. The request is answered `PROCEDURE_FAILED`, reported with the connection it came on, and the router goes on. TypeScript and C# did this already. On TypeScript, `isSecure` is now read only when the request needs it, for a client's router as for a connection. The spec's 9.0 names a relay's target, and the two twins play a client's router |
| V2. A server's own call whose transport throws as it is asked what the call needs ends three ways. TypeScript throws out of `request()` and counts nothing, C# fails the call with the throw, and Rust fails it as `UNREACHABLE`, a `failure`, with the panic reported as well                                                                                                                             | Accepted. C# is right by `debugging.md` 9.3, where a call starts and then ends in the same turn, and 9.6, where "anything else its router fails it with" is an `error`. The three sides fail the call with the throw, count an `error` and report nothing. C# also asked `IsSecure` for an `ELSEWHERE` its transport had just said it does not carry, and no longer does                                                                                                                                                                                                                                                          |
| V3. A client's own call asks its transport `isSecure` whatever it presents, on the TypeScript and Rust sides. A call that presents no credential throws out of `request()` on one and panics in its caller on the other                                                                                                                                                                                    | Accepted, with what the check of the objection added: `carries`, asked for an `ELSEWHERE`, did the same. Both are asked only as the credential needs them, and what they throw fails the call as V2 says                                                                                                                                                                                                                                                                                                                                                                                                                          |
| V4 (revises round 2, U1). On the Rust side, the wait for the budget sits in the call's timer. A credit of the request replaces it, so a result refused at 15 s by the other sides waits until the budget frees or the call times out, 40 s with a credit at 10 s. As the budget admits the result, the timer a credit armed is let go of, and a call that has a timer ends when its clock refuses the next | Accepted. The budget's wait moves to the result's transfer, where a request's is on every side, and the admission lets go of that alone. U1's reading, that the call's timer at an admission is the budget's, was wrong once a credit had come. The change brought out a case on the two other sides. A credit whose timer the clock refuses, during the budget's wait, ended the call, though that wait bounds it. The refusal is now reported and the wait goes on, on every side                                                                                                                                               |
| V5. On the C# side, a server's call to a connection that closed is judged by its credential first. It fails as `UNREACHABLE` for an `ELSEWHERE` and `SESSION_REQUIRED` for an `OPAQUE`, where the others fail it as a disconnection                                                                                                                                                                        | Accepted. `debugging.md` 9.7 counts it `closed`. The connection's state is read first, then the credential. The twin on a command to a connection not open plays one of each scheme                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| V6. Spec 12.8 can be read as keeping a call's timer when its result's wait for the budget is refused, where every side ends the call                                                                                                                                                                                                                                                                       | Accepted. The behaviour stands and the text says it: such an opening ends at once whatever timer its call has, since it would hold back those behind it. A twin plays a call with a timeout of its own                                                                                                                                                                                                                                                                                                                                                                                                                            |

Judged: `spec/spec.md` at 9.0, 12.4 and 12.8, `spec/debugging.md` at 9.3, 9.6 and 9.7, this record,
[0044](0044-rust-one-owner-per-router-traits-no-unsafe-two-parameters-no-warning.md),
`docs/support.md`, `router/requester.ts`, `call-session.ts`, `router-server.ts`, `router-client.ts`,
`relay.ts`, `RouterCore.Requester.cs`, `CallSession.cs`, `Relay.cs`, `call_session.rs`,
`router/core.rs`, `router/requester.rs`, `router/server.rs`, `router/client.rs` and
`router/relay.rs`; dissent by claude-opus-5-6 at xhigh effort.
