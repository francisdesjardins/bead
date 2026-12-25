# 0023 — A transport goes on through its listener's throw, and takes nothing new once its stop began

- **Status**: accepted
- **Scope**: the protocol, and every implementation's transports, server and client: the guard on a
  transport's listeners in section 15.1 of [`spec/spec.md`](../../spec/spec.md); the guard on the
  listeners of a router's, a service manager's and a session manager's events, and on a
  notification's callbacks, in 9.0; what a listener of any `error` event a side tells throws: a
  transport's, a router's, a broker participant's, a gateway's; what a connection's socket throws as
  its transport drops it or sends its close, in 15.1 too; and what a stop answers what arrives as it
  runs, 15.2, 15.3, 15.6 and 15.7; the bounds a WebSocket server's upgrade is judged by beside its
  stop, 15.2's step 8, are [0033](0033-a-side-bounds-what-a-peer-holds-of-it.md)'s. HTTP's draw of a
  connection is [0020](0020-http-draws-a-connection-by-a-token-and-a-listen-holds-it.md)'s, and a
  debug listener's throw [0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)'s. What a
  server does of a timer its clock refuses is
  [0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)'s.

## Context

**A listener of a transport's event runs the application's code inside the transport.** A transport
tells a connection opened, an envelope, a listen and a close to whoever listens: its router first,
then any listener the application adds. What one of them throws lands where its platform puts an
error nobody caught, and the two platforms put it at the two ends of the range. On Node 26.5, a
listener that throws out of a socket's callback reaches `uncaughtException`, and the process ends:
measured for a `connection` and a `message` listener over HTTP and over a WebSocket, each ending the
process. On .NET 10.0.401, a throw out of a Kestrel request is ASP.NET's unhandled exception, a 500
its logger alone hears, and the process goes on; out of a timer callback, an idle connection's or an
exchange's, the process ends. One bug of an application's ends a server on one side and vanishes on
the other.

Three reactions were weighed:

- **The connection closed as lost, or the exchange answered 500**: a reaction of the transport's own
  to its listener. The router listens first, so a listener that throws after it is the
  application's, and the router's answer then finds its exchange gone, or a 500 written over it; a
  client counts an unmarked 500 lost and drops a connection its server keeps.
- **The throw told uncaught**, on a microtask or as an unobserved task: Node's `uncaughtException`
  ends the process, and .NET's `UnobservedTaskException` fires when a collection finalizes the task
  and ends nothing. One word for a crash on one side and a silence on the other, against
  [0003](0003-one-word-one-meaning.md) and [0004](0004-one-behaviour-in-every-language.md).
- **The throw reported, and the next listener called**, as the DOM Standard's "inner invoke" (§2.10)
  does: each listener in turn, and "if this throws an exception, then report the exception", which
  HTML fires as the global's `error` event, never a throw into the dispatcher and never an end of
  the page. Bead holds that rule for a debug listener (`debugging.md` 2.2, 2.3;
  [0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)): each within a guard, its throw
  reported as spec 9.0 reports an error, through an `error` event, with the connection.

Where it is told was weighed too: through the transport's own `error`, where a socket's error goes,
which every TypeScript transport, server and client, carries, and C#'s WebSocket transports carry as
`Error`; or through the router's, its interfaces `IRouterServerTransport` and
`IRouterClientTransport` each gaining an `error` its router re-emits with the connection, so that
one listener hears everything. The second widens two public interfaces for every transport.

**A stop races what arrives.** Kestrel delivers exchanges and accepts on its own threads until its
host's `StopAsync`, so an exchange or an upgrade arrives once a stop began. Node's HTTP stop closes
every connection, its server and its idle sockets in one turn, and an HTTP/2 session's close sends
GOAWAY and refuses new streams. At a WebSocket's address, `ws` 8.22's `close()` removes its
`upgrade` listener; an upgrade whose head ends after that reaches Node's `shouldUpgradeCallback`,
which says true, and Node destroys the socket unanswered, since nobody listens to `upgrade`.
Measured on a real socket, the head in two writes, one each side of the stop: the socket destroyed,
no answer. With the callback false, Node raises `request`, and the transport's own listener answers
it. A connection drawn, or a socket kept, once a stop began is one nothing closes: the stop has
taken its snapshot.

**A Bead stop is no drain.** HTTP/2's GOAWAY
([RFC 9113 §6.8](https://www.rfc-editor.org/rfc/rfc9113#section-6.8)) stops new streams and lets
established ones finish; a Bead stop closes every connection it holds as lost (spec 15.7), so
GOAWAY is not its standard. A refusal while a server stops is HTTP's 503
([RFC 9110 §15.6.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.4)), "temporary overload or
scheduled maintenance", with a `Retry-After` in delay-seconds
([§10.2.3](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3)); a WebSocket's refusal before its
handshake is HTTP's ([RFC 6455 §4.2.2](https://www.rfc-editor.org/rfc/rfc6455#section-4.2.2)), and
its close as a server goes down is 1001, going away
([§7.4.1](https://www.rfc-editor.org/rfc/rfc6455#section-7.4.1)).

## Decision

**A transport goes on through its listener's throw** (spec 15.1). Each listener of a transport's
event, a connection opened, an envelope, a listen, a close or a reconnection, is called within its
own guard, on every transport, server and client, on every side, the Rust side's socket transports
among them: what one throws is reported, as
spec 9.0 reports an error, through its transport's `error` event with the connection it was told of;
the listeners after it are called all the same; and the transport goes on as if it returned. Its
connection is drawn and its 201 written, or its socket kept; its envelope is handed on, and the
router's answer written; its close is done; its reconnection goes on to its attempts. A listener's
throw refuses no connection, fails no exchange and closes nothing. It is
[0013](0013-every-language-debugs-alike-at-no-cost-when-off.md)'s rule for a debug listener, carried
to the transports, and the DOM's inner invoke is its standard. A listener of an `error` event, every
one a side tells — its transport's, its router's, its broker participant's, its gateway's — is
called within a guard too: what it throws is dropped, reported nowhere, since reporting it would
tell the event that threw, and the listeners after it are called all the same. Every side's
participant and gateway tell their `error` so, and so do the transports and the routers;
HTML's report of an exception is its standard: it fires no `error` for one its own `error` listener
raised
([WHATWG HTML §8.1.4.6](https://html.spec.whatwg.org/multipage/webappapis.html#report-an-exception)).
What a listener returns is its platform's: a side awaits nothing of it.

**Every other event keeps the same rule** (spec 9.0). A side calls each listener of its router's,
its services' and its sessions' events within a guard. What one throws is reported once, on that
router's `error`, with the connection the event names. Each event of a server's router and of a
session names one, and a service manager's `debug` its call's; a client router's events,
`deprecated` and `dropped` name none. The listeners after it are called all the same, and the call,
the notification, the session or the timer goes on as if the listener returned.

**A notification's callbacks are guarded too.** Each is called, whatever the others do, and one that
waits holds back none of the others: on the Rust side their futures are polled together. One that
throws before it returns is reported in the turn it throws, and has settled. The notification
settles once every callback has, so a paced subscription's credit waits for them all (spec 11.11),
and what each settled to is then reported in the order they registered. On the Rust side a callback
whose future panics as it is polled has settled with that panic. For the exception, the DOM's inner
invoke is the standard here as for a transport.

**An event is told to the listeners it had as the telling began**, as Node's `EventEmitter` does
([0045](0045-a-router-takes-what-its-application-makes-in-one-queue-behind-the-turn-that-tells-it.md)).
One added meanwhile hears the next event. One taken off meanwhile still hears this one, where the
DOM skips it; a TypeScript `once` listener that already fired is the exception. A throw changes none
of this.

**A session manager reports through its server**, by a port its package keeps to itself: a member
keyed by the symbol `REPORT_TO`, which no entry exports, on the TypeScript side, and the internal
`Report` of `SessionManagerOptions` on the C# side. The Rust side's `SessionManager` is a handle to
its server and needs none. A manager its server cannot reach reports nowhere: one an application
runs with no server, on the TypeScript and C# sides, or one it gives its TypeScript server behind an
object that calls it method by method. There the throw is unseen, as for an `error` nobody listens
to, the listeners after it are called, and the operation and its timers go on. A wrapper made by a
spread keeps the port. The manager has no `error` event of its own, which would be a third place to
listen.

**The transport's `error` is where it is told.** Every TypeScript transport carries one, and its
emitter returns `false` for an `error` nobody listens to, so a report ends nothing. On the C# side,
`HttpTransportServer` and `HttpTransportClient` carry `Error` in their WebSocket siblings' shapes,
`Action<Exception, string>` on a server, the connection's handle last, and `Action<Exception>` on a
client. The routers listen to a transport's `connection`, `message` and `close`, and a client's
router to its `reconnect`, `Reconnect` on the C# side, and forward none of its errors to their own.
A server's transport, as the server gives it, carries `error` and `refusal` as each transport does:
`IServerTransportLike` on the TypeScript side, `IServerTransport` on the C# side. So an application
hears its transport's through its server, whichever transport it built,
`server.transport.on('error', …)` and `server.Transport.Error`, where a socket's error already goes,
and a client's on the client transport it built. On the Rust side a transport's listener is a
`ServerListener` or a `ClientListener`, given to its `listen`: one given to
`server.transport().listen(…)` hears its errors by `on_error` and its refusals by `on_refusal`, one
given to a client transport its errors by `on_error`, and every listener of a transport is told what
one of them panics.

**A drop always ends its connection** (spec 15.1). A socket the application gives, a
`WebSocketServer`'s or a `WebSocket` on the TypeScript side, may throw as its transport drops it: at
a close timeout, behind a bound, at a heartbeat, or after a close that threw. It may also throw as
it sends its close. Such a socket may never close. What it throws is the connection's own error,
reported as it ends unless it had one, and the connection ends all the same, its close unclean.
What it held, its place among them (spec 15.2), is given back before its close is told. The
TypeScript server destroys the upgrade's raw socket, as `ws`'s own `terminate` does, so its TCP
connection ends ([RFC 6455 §7.1.1](https://www.rfc-editor.org/rfc/rfc6455#section-7.1.1)); the C#
side's connection cancels its read, which a socket whose abort threw may never end. What a socket
throws before a connection holds it is reported nowhere, but a client's upgrade's, which fails its
connect, its cause.

**Before its start settled, and once its stop began, a server takes nothing new** (spec 15.1, 15.2,
15.6, 15.7). A server's transport is open once its start settled, and stops when its application
stops it. Outside that time, over HTTP, it draws no connection, a connect it would take refused 503
`busy`, its `Retry-After` 1, judged where `maximumConnections` is judged, after the connect's 415
and its own 400; and it holds none, an exchange that presents a well-formed token answered the 404
marked `connection-unknown`, unlooked-up and nothing of it handed on, as the stop answers each
listen it holds, and as the exchange is answered once the stop closed its connection. At a
WebSocket's address, an upgrade it would take is refused 503 `busy`, its `Retry-After` 1, marked and
stamped as 15.6 says, the last of 15.2's steps. A client may wait longer than its reconnection's
delay, as a `Retry-After` asks (spec 15.7,
[RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3)): the field binds no
recipient, so the spec leaves the choice to each client. Bead's own clients read none for a
reconnection, which waits its schedule, a Features row of the support matrix. A request refused for
what it is — its host, its path, its origin, its method, its token's form, and a connect's type and
its own 400 — is refused so whether or not its start settled or its stop began: what a request is
comes before when it came. An exchange's type, its `Authorization` and its length are judged once
its connection is found, and a server that is not open finds none: the 404 comes first. Spec 15.6
gives the whole order. On the TypeScript side, Node's `shouldUpgradeCallback` says false while the
transport is not open, and once the HTTP server that received the request no longer serves, and the
transport's `request` listener answers the refusal.

**A connection whose opening handshake completes as the stop begins is closed going away, 1001**
(spec 15.3), by a guard at registration. No pass of the stop looks again for one: on the C# side,
the host's `StopAsync` waits on the request the guard closes, bounded by the close timeout; on the
TypeScript side, `ws` takes no upgrade once closed, and the guard is reached by an injected
`WebSocketServer` that delivers a connection after its `close()`; on the Rust side, the guard reads
the server's state once the connection is registered, the stop having taken its snapshot.

## Consequences

**A throw nobody listens for is unseen, on every side alike**: the cost
[0013](0013-every-language-debugs-alike-at-no-cost-when-off.md) takes for a debug listener. A throw
ends no process. A session manager with no server, and one given to its TypeScript server behind an
object that calls it method by method, have no router to report on, so a throw of their listeners is
unseen whoever listens. A listener's rejection is its platform's: Node's unhandled rejection ends
its process, and an async listener of a C# event is `async void`, whose exception ends its process.
So a listener catches its own. On the C# side, the threading analyzers' VSTHRD100 and VSTHRD101 find
such a listener at build: Bead's own projects are held to them
([0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md)), and an application's may be,
as the C# README says. A listener of Bead's own that throws, its router's or its server's, is
reported the same way, and a connection it leaves untracked lives until its transport closes it,
over HTTP at its `inactivityTimeout`.

**What a listener of an `error` event throws is seen nowhere**, on every side alike: an error
listener catches its own, as every listener does, or its bug is unseen; on the Rust side the
platform's panic hook prints a panic before Bead catches it, as at every site it catches one, the
matrix's row "A panic under `panic = "abort"`".

**An application listens for errors in two places**: on its router, for what spec 9.0 reports, and
on its transport, for what it ends a connection for of its own
([0033](0033-a-side-bounds-what-a-peer-holds-of-it.md), spec 15.1). The transport's `error` tells
what a listener of the transport's own events throws, and the router's `error` what one of the
router's, the services' or the sessions' throws. A router that re-emits its transport's `error`
widens `IRouterServerTransport` and `IRouterClientTransport` for every transport, and is a decision
of its own, which meets the Tenth Man.

**A transport server's error with no connection stays a row of the support matrix**: Kestrel's own
late errors go to its logger alone, so the C# side raises `Error` for a listener's throw and none
for those.

**No platform row for a stop crossed by an arrival**: every side answers it alike, the TypeScript
side through Node's `shouldUpgradeCallback` and `request`, which are the transport's own. The
matrix's row for a stop at the WebSocket server names what each side waits on.

**An event iterator keeps what its loop has not read, without bound**, as Node's `events.on` does by
default: a transport delivers a burst in one synchronous turn, so a bound on what waits between two
reads ends a loop that is not behind. A bound that tells its loop of a lag and lets it go on, as
tokio's `broadcast` tells `Lagged` or .NET's `BoundedChannelFullMode.DropOldest` drops, is ahead,
for the TypeScript and C# sides at once with an iterator on the C# side, the Rust side's events being
callbacks, by a decision of its own that meets the Tenth Man.

**No conformance case holds it.** No step of `spec/transports.json` installs a listener of the
application's, and every side's runner plays a start and a `stop` to their end before the next step,
so no step acts while a server starts, nor sends into a stop's window. Twin tests hold it on each
side, by the same sentence, each window opened by a start held, a listener the stop calls, a head
written in two halves or a scripted `WebSocketServer`; the Rust side's 1001 guard is reached by
`closes_going_away_a_connection_whose_accept_a_stop_crossed`, which hands a socket to registration
after the stop's snapshot:
`draws a connection whose connection listener throws, the next listener told, the throw reported with it`;
`hands on a request whose message listener throws, its answer still written, the throw reported with its connection`;
`refuses a connect that comes before its start settled, busy, told when to come back, drawing nothing`;
`refuses an upgrade that comes before its start settled, 503 busy, told when to come back`;
`refuses a connect that comes as it stops, busy, told when to come back, drawing nothing`;
`answers the 404 marked connection-unknown an exchange that comes as it stops, its connection not yet closed, nothing handed on`;
`refuses an upgrade that comes as it stops, 503 busy, told when to come back`;
`closes going away a connection whose accept a stop crossed`; the clients'
`hears the next message after a message listener throws, the throw reported` and
`reconnects though a reconnect listener throws, the throw reported, the next listener told`; the
servers' `hears its transport's error and refusal through the server's transport`; and, for a
listener of an `error` event that throws,
`drops behind maximumOutboxBytes a connection whose error listener throws, telling its close all the same and dropping what it threw`,
`closes with 1009, and drops behind maximumUnsentBytes, a connection whose error listener throws, telling its close all the same and dropping what it threw`
and
`fails its connection on a protocol error whose error listener throws, telling its close all the same and dropping what it threw`
at the transports, the routers'
`drops what an error listener throws, the next error listener told, and the call goes on`, the
participants' `drops what an error listener throws, the next error listener told, and the participant goes on`
and the gateways'
`writes a stream its result then each notification, each event an id`
([0004](0004-one-behaviour-in-every-language.md)).

No step installs a listener that throws on a router's, a service manager's or a session manager's
event, nor a callback that throws beside others. Twins hold these too:

- `a dropped listener that throws is reported through the router, the listeners after it told`;
- `a deprecated listener that throws is reported through the router, the listeners after it told, and the call goes on`;
- `an activity listener that throws is reported, the listeners after it told, and the call goes on`;
- `an activity listener that throws is reported once with its connection, the listeners after it told, and the notification goes`;
- `a credentialWithdrawn listener that throws is reported, the listeners after it told, and the call fails as its server refused it`;
- `a session listener that throws as a call changes a session is reported on the router with its connection, the listeners after it told, and the change stands`;
- `a session listener that throws as a timer reaches its timeout is reported on the router with its connection, the listeners after it told, and the timeout does what it does`;
- `what a session listener throws as a message or a close comes is told on the router's error, never the transport's`;
- `calls each callback of a notification though one throws, waits for them all, and reports each fault once`.

## The Tenth Man

The decision met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) in
six rounds. Their objections, each with the answer that holds:

### On a transport's listener that throws, and a stop crossed by an arrival

| Objection                                                                                                                                                                                                                                             | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A bound on `events()` ends a consumer that is not behind: a transport delivers a burst in one synchronous turn, so any burst past 1,024 ends the loop or throws in it, and Node's `events.on` and tokio's `Lagged` end nothing                        | Accepted: measured over a real `ws`, 2,000 sent and 1,025 read, then the end. No bound, as Node's default; the iterator's doc comment says how a loop ends. A bound that tells its loop of a lag and lets it go on is ahead, for both sides at once with an iterator on the C# side, which closes the matrix's row for an iterator of every event, by a decision of its own. That a silent end hides a loss is accepted; an error once the iterator drained, refused: it rejects a loop nobody awaits, which ends Node                                                                                                                                                                                                                                                                                               |
| The TypeScript side can refuse an upgrade a stop crossed as the C# side does: Node calls the transport's `shouldUpgradeCallback` and `request` listener before `ws`, and destroys the socket unanswered because `ws`'s `close()` removed its listener | Accepted: measured, no `upgrade` listener left once `ws` closed, the socket destroyed unanswered; with the callback refusing, the `request` listener answers 503 `busy`, marked. Both sides refuse it 503 `busy`, `retry-after: 1`, marked, after 15.2's refusals, and twin tests open the window on a real socket. No platform row. The TypeScript 1001 guard stays, commented as an injected `WebSocketServer`'s, its scripted test made to open the window, twin of the C# side's                                                                                                                                                                                                                                                                                                                                 |
| A throw "told uncaught" still ends the Node process, is silence on .NET under the same word, and reverses Bead's rule for a listener's throw                                                                                                          | In part: the rule accepted whole, its claim that the matrix's row for a transport server's error with no connection closes refused. `debugging.md` 2.2 and [0013](0013-every-language-debugs-alike-at-no-cost-when-off.md) report a listener's throw through an `error` event with its connection, and [0003](0003-one-word-one-meaning.md) and [0004](0004-one-behaviour-in-every-language.md) rule out one word for a crash and a silence. Each listener within a guard, its throw reported through its transport's `error`, server and client; no throw is told uncaught; the C# side's HTTP transport server and client carry `Error`. The row narrows and stays: Kestrel's own error with no connection still goes to its logger alone. A router that forwards its transport's `error` is a decision of its own |
| A stop that looks again for connections until none are left never looks twice on the TypeScript side and adds nothing on the C# side                                                                                                                  | Accepted: on the TypeScript side no upgrade crosses a stop once `ws` closed; on the C# side the host's `StopAsync` waits on the request the registration guard closes, bounded by the close timeout. No second look; the guard stays, commented so                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A conformance case holding a listen across a stop and asserting its 404 contradicts the matrix's row for a stop over HTTP, whose C# grace may cut that 404 before the wire                                                                            | Accepted: no case. With `orLost` it would prove only that the stop ends the listen; that row's twin tests stay the proof                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Citing RFC 9113 §6.8, GOAWAY, a drain, for a stop that closes every connection as lost                                                                                                                                                                | Accepted: 15.7 and 15.2 cite RFC 9110 §15.6.4 and §10.2.3 for the 503 and its `Retry-After`, and nothing for "holds none", which is Bead's own                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### On a listener's rejection, and a stop's Retry-After

| Objection                                                                                                                                                                                                               | Answer                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "As .NET's unobserved exception may" names the wrong mechanism: a C# listener is an `Action<…>` event, so an async lambda is `async void`, whose exception always ends the process                                      | Accepted: the transports' events are `Action<…>`. This record and the C# README say that an async listener of a C# event is `async void`: its exception ends the process, as Node's unhandled rejection does, so a listener catches its own |
| "A client of Bead reads no Retry-After", as spec text, binds every client, since a unit no entry cites binds a side all the same. So a third-party client that honours the field, as RFC 9110 allows, would not conform | Accepted: spec 15.7 says instead that a client MAY wait longer than its reconnection's delay, as a `Retry-After` asks (RFC 9110 §10.2.3). That Bead's own clients read none is in both READMEs and in the matrix's Features                 |

### On an error listener's own throw

| Objection                                                                                                                                                                                                                                                                                                                | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0023 already settled an error listener's throw, and refused the mechanism proposed, a rethrow: its Decision makes an error listener's throw "its platform's", its Tenth Man row says "no throw is told uncaught", and spec 15.1 says the same; the drop is a revision of 0023 and 15.1, not a line of `debugging.md` 2.2 | Accepted: the drop revises 0023's Decision and 15.1's sentence, and adds 2.2's line, all three saying it alike. The one behaviour every platform can give is the throw caught where the event is told and dropped, the next listener called: what the Rust side must do (0044) and does, and HTML's report of an exception (§8.1.4.6), which fires no `error` for one its own `error` listener raised. Every `error` event Bead tells, a router's among them, through one guarded report a side                                                                                                                                                                                                                                                                                                                                                                                                  |
| The premise misreads one rule as two: both TypeScript paths, and the C# side's, are 0023's "its platform's", the throw landing where the frame that told the event puts it; the lone divergence is the Rust side's catch, forced by 0044, which a platform row could hold with no code changed                           | In part: the premise is rewritten, three sides following one written rule. The row is refused: TypeScript and C# can drop the throw, so no platform imposes the difference, and "its platform's" is itself five outcomes — a rejected `send`, a crash, Kestrel's log, an unobserved task, a drop — one word for a crash and a silence, which 0023 refused for every other listener                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| "Left to the platform" is three behaviours: Node exits, .NET exits or writes to a `Trace` no file uses, Rust prints and goes on; rethrowing on the thread pool is worse than today and fails every exchange, against 15.1's "fails no exchange"                                                                          | Accepted: no rethrow on any side. The twin tests assert that the `send` settles as with no listener, the close is told, a second error listener hears the error, and nothing reaches the process (`trapUncaught` sees nothing on TypeScript)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| The precedent is Bead's own, uncited: every side's participant already drops what an error listener throws; 15.1's sentence names a transport's and a router's `error` alone, so a participant's or a gateway's twin would cite a unit that does not say it; no participant twin asserts the drop                        | Accepted, its evidence corrected: the TypeScript and C# participants and both gateways drop it, the C# gateway stopping at the first listener that throws; the Rust participant tells an error listener's panic once more to every error listener before it drops the second, and comes to the plain drop with every report of its side. 15.1 names every `error` event a side tells — a transport's, a router's, a broker participant's, a gateway's — and debugging 2.2 and 13.9 and transcoding's gateway unit each cite it. This record cites the participants and the gateways as the precedent and HTML as the standard, in that order. A twin on each side's participant, `drops what an error listener throws, the next error listener told, and the participant goes on`, which the Rust side's re-report fails; the gateway's twin on both sides that have one gains a second listener |
| The drop is a silence on two sides and a print on the third: HTML still offers the exception to a developer console, Bead to none, while the Rust panic hook prints it; the record owes the cost of having no logger                                                                                                     | Accepted: the Consequences say it — what a listener of an `error` event throws is seen nowhere, on every side alike; an error listener catches its own, as every listener does, or its bug is unseen; the Rust side's panic hook, the platform's, prints a panic first, as at every site Bead catches one, and the row "A panic under `panic = "abort"`" says so in its Rust cell. The TypeScript and C# READMEs, which say a listener catches its own, say an error listener's too. A logger for what Bead drops stays a decision of its own                                                                                                                                                                                                                                                                                                                                                    |

### On a socket's drop that throws

| Objection                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Reporting what a drop throws changes the spec: 15.1's list of what a transport reports is closed, and its list of what it does not report names the very sites, a heartbeat's drop and a drop at the close timeout; where Bead reports a throw, its spec names it, as [0037](0037-a-procedure-is-also-an-http-route-which-a-gateway-answers-as-one-more-client-of-its-server.md) and [0038](0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md) do | Accepted: 15.1 says that a drop always ends its connection, and that what its socket throws as its transport drops it, or as it sends its close, is the connection's own error, reported unless it had one; its list of what a transport does not report carves out what a socket throws as it drops a peer its heartbeat or its close timeout drops. This record holds the answers                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Swallow it: the drop met its purpose, and what a socket throws is its host's error                                                                                                                                                                                                                                                                                                                                                                                                   | Refused: the purpose is not met, since a socket whose drop throws may never close. That socket is the application's, given to the transport, this record's own case of the application's code run inside the transport; and a throw left unguarded reaches Node's `uncaughtException`, which ends the process                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| The first error is kept: at a bound's drop the bound is the error and the throw is not reported, so "what it throws is the connection's one error" overclaims, in the CHANGELOG and the matrix's row                                                                                                                                                                                                                                                                                 | Accepted: both say the connection's error, unless it had one, and `ends a connection dropped behind a bound whose drop throws, telling the bound, not what its drop threw, and its close` pins it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| The TypeScript server swallows what a close throws, then reports what the drop after it throws                                                                                                                                                                                                                                                                                                                                                                                       | In part: on the TypeScript server, what a close throws is the connection's first error, the drop's after it reported no more, `ends a connection whose close and drop both throw, telling what its close threw, not its drop's, and its close`. The C# side's close throws only its peer's I/O, which 15.1 reports nowhere. The TypeScript client's dispose keeps its swallow, since a dispose tells nothing of the connection it ends. Both sides' tests of a close that throws assert what is reported                                                                                                                                                                                                                                                                                                                                                     |
| The TypeScript server ends the connection on its books alone: its place and its TCP connection stay held past the close it told and past the stop (15.2, step 8), where the C# side gives the place back and aborts the socket                                                                                                                                                                                                                                                       | Accepted: the TypeScript server gives the place back as the connection ends, once, whichever comes first of that end and its raw socket's close, and destroys the upgrade's raw socket, so its TCP connection ends (RFC 6455 §7.1.1). Over a real port, through a `ws` `WebSocketServer` whose sockets' `terminate` throws, `gives back the place of a connection whose drop throws before its close is told, and ends its TCP connection` admits a new upgrade from the same address and sees the TCP connection end                                                                                                                                                                                                                                                                                                                                        |
| The C# side passes a cancellable token to every `ReceiveAsync` for a case that seldom comes                                                                                                                                                                                                                                                                                                                                                                                          | Refused, mostly: the token is what completes the drop, since a socket whose abort threw may never end its read. The task of its `CancelAsync` is observed, as the client's dispose observes its own                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| The guards are untested: a bound's drop, a close and a drop that both throw, a heartbeat's drop, a refused upgrade, the C# client's abort                                                                                                                                                                                                                                                                                                                                            | In part: a bound's drop and a close and a drop that both throw are tested on the TypeScript server, and so are a heartbeat's drop, `ends a connection whose heartbeat's drop throws, telling what it threw once and its close`, and a refused upgrade, `fails its connect on an upgrade refused whose socket's terminate throws, what it threw the cause`. The C# client's own `ClientWebSocket` takes no socket a test puts in, but it reads and writes the stream of the `Handler` it is given: `WebSocketTransportClientTests.Ends_a_connection_whose_drop_throws_after_its_answer_to_a_close_fails_telling_what_it_threw_once_and_its_close` gives it one whose dispose throws as the client aborts its socket, and `WebSocketConnectionTests.Settles_a_close_when_its_socket_throws_during_abort_keeping_what_it_threw` holds what the connection keeps |

### On every other event's listener that throws

| Objection                                                                                                                                                                 | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1. A notification's callbacks are an unguarded loop too, on every side: one that throws keeps the later ones from being called and loses the fault of one already called | Accepted. The callbacks come in on the three sides. One that throws before it returns has settled with that error, the later ones are called, and the notification settles once each has, so credit waits for them all (11.11). Each fault is reported once, in the callbacks' order. On the Rust side the panic of a callback's future counts as its failure too. When a throw is reported is revised below, R5                                                                                                                                       |
| T2. A session manager no server holds has nowhere to report, and the rule does not say what becomes of the throw                                                          | Accepted. The throw is unseen, the later listeners are called, and the operation or the timer goes on, as for an `error` nobody listens to. The record and the managers' comments say so. The Rust side has no such manager, and `docs/support.md` has the row                                                                                                                                                                                                                                                                                         |
| T3. The C# guard reads the connection from the last argument, and these events carry it elsewhere: their reports lose it                                                  | Accepted in part. `ListenerGuard.TellAbout` takes the handle beside the arguments, the routers and the managers use it, and the C# twins assert the handle. Refused: moving the transports' calls. `implementations/dotnet/src/Bead.Core/Transport/ListenerGuard.cs` states what makes their reading right, "a server's event carries its connection's handle last"                                                                                                                                                                                    |
| T4. The server's own reactions are listeners of the session manager: guarded, a timer the clock refuses is swallowed and the connection stays open for good               | Accepted in part. `wait` reports the refusal with the connection and closes it on the TypeScript and C# sides, as the Rust side does (13.7; record 0011, "A wait the timer would bound fails at once"). Refused: leaving Bead's own listeners out of the guard. This record has "A listener of Bead's own that throws, its router's or its server's, is reported the same way". A refusal as a message or a listen's end restarts a session's timer differs between the sides today, and was left open. What a refusal does is revised below, R1 to R4 |
| T5. The session manager needs a way to its server's report, and on the TypeScript side a manager the builder wraps defeats a `WeakMap`, an option or a check of identity  | Accepted in part. The C# side has an internal member of `SessionManagerOptions`, set with the clock. The TypeScript side has a member keyed by a symbol no entry exports. Refused: that the server set that member. `implementations/typescript/src/__tests__/server.test.ts` wraps the manager with `...inner`, and what is set on the wrapper never reaches it. The manager defines a function, the spread copies it, and the server calls it. A test covers a wrapped manager. What a wrapper hides is revised below, R7                            |
| T6. Reports move from the transport's `error` to the router's, and no document says it                                                                                    | Accepted. The CHANGELOG names both moves, a session's listener told by a message or a close and a TypeScript client's `activity`. The TypeScript README and record 0023's "two places" say which `error` hears what                                                                                                                                                                                                                                                                                                                                    |
| T7. A guard called with arguments already built costs an allocation for each touch nobody listens to                                                                      | Accepted. Each telling that builds its arguments first checks that someone listens, a TypeScript router's `activity` included. A C# test holds that a touch nobody listens to allocates nothing for the event. Measured for the telling alone: 0 bytes with the check, 56 with an unchecked guard, beside the 224 a touch allocates today                                                                                                                                                                                                              |
| T8. The Rust side is not already done: a session listener's panic loses its connection, the loop is written five times, and its tests carry other names                   | Accepted. `told` reports with the session's handle, the loops become `Listened::each`, two tests take their twins' titles, and the missing ones are written. How the loops call `each` is revised below, R9                                                                                                                                                                                                                                                                                                                                            |
| T9. The text must not promise when a listener's own call goes: `deprecated` and the session's events are told in their caller's turn on every side                        | Accepted. The rule is a paragraph of 9.0 apart from the one on turns, and says nothing of order. The gap with 9.0 is there today, and is a change of its own                                                                                                                                                                                                                                                                                                                                                                                           |
| T10. The motive is overstated: a sent notification is not reported as failed, only the next listener is not called                                                        | Accepted in part. The proof for a server's `activity` is the second listener and the one report. Refused: that this is the whole defect. Told with no guard, `deprecated` failed the call it warned of in `implementations/typescript/src/service/service-manager.ts`, and a session's event in `implementations/typescript/src/credentials/session-manager.ts` let a throw out of `set` after it stored, and out of a timer, which ended the process                                                                                                  |
| T11. The DOM is no model for a listener removed while an event is told: it skips it, and Bead calls it                                                                    | Accepted in part. The record names Node's `EventEmitter` for which listeners hear an event. Refused: that the DOM was cited for a removed listener. This record cites it for "The throw reported, and the next listener called", and `implementations/typescript/src/runtime/__tests__/emitter.test.ts:98`, "an emit runs over a snapshot", holds the other half                                                                                                                                                                                       |
| T12. One helper should replace the repeated closures, and the public `emit` still throws to its caller                                                                    | Accepted. `createTell` serves both routers and the managers, the transports left out below, R8. The comments of `emit` say that a listener's throw reaches its caller, but for `error`. `emit` is internal ([0047](0047-every-side-shows-one-public-surface.md)), so that caller is Bead's own code                                                                                                                                                                                                                                                    |

Judged: `spec/spec.md`, `spec/debugging.md`, records 0011, 0023 and 0045, `docs/support.md`,
`CHANGELOG.md`, `implementations/typescript/README.md`, `emitter.ts`, `lifecycle.ts`,
`router-client.ts`, `router-server.ts`, `service-manager.ts`, `notification.ts`,
`session-manager.ts`, `server.ts`, `ListenerGuard.cs`, `RouterClient.cs`, `RouterServer.cs`,
`ServiceManager.cs`, `SessionManager.cs`, `Notification.cs`, `Server.cs`, `BrokerParticipant.cs`,
`transport.rs`, `router/client.rs`, `router/server.rs`, `service/manager.rs`,
`service/manager/notification.rs`, `credentials/session_manager.rs`, `server.rs` and their tests, on
`develop` at `67cb8c9d`, the probes run at `0cdfa172` and the lines read again at `3716de62`;
dissent by claude-opus-5-6 at xhigh effort.

### On a refused timer, and on what the guard's revision added

Round 1 here is the one of the table above, T1 to T12.

| Objection                                                                                                                            | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1. The close of a refused timer is told inside the transport's own telling, and the router then keeps a connection that is gone     | Accepted, revises round 1, T4. The close goes in a later turn: a microtask on the TypeScript side, a job of the router's scheduler behind the report on the C# side. The Rust side's jobs keep the order already. The twin of a connection that opens is over HTTP on the first two sides, and reads the router's connections and the health check                                                                                                                                                  |
| R2. A change of a session's timeout must answer its caller, and on the Rust side it does not                                         | Accepted in part. A call the application makes fails with the clock's error, reports nothing and closes nothing. On the Rust side the two updates, the two resets and the touch give that refusal, a breaking change, with a twin on every side that covers the resets too. Refused: "None of them is called outside the crate". `implementations/rust/crates/bead/tests/durations.rs`, `match sessions.update_connection_inactivity_timeout({`, is another crate, and its player changes with them |
| R3. At a message the connection should be kept, since a timer still bounds it                                                        | Accepted in part, revises round 1, T4. The three `wait` arm before they stop, a refusal at a message is reported and the connection kept on every side, and the Rust side's close there goes. Refused: a close whenever "no connection timer is left to bound it". Spec 13.7 has "past its session timeout, the session ends, and the connection stays", and a session whose connection timeout is without end has no such timer by its own setting. A refused session timer never closes           |
| R4. During a listen, a message arms a connection timer only to stop it, and its refusal would close a connection no timeout runs for | Accepted. The refusal is reported and nothing closes. The server stops the connection timer after a refused touch as after any other, which also stops the one that stayed when the session timer was refused. A touch that arms none would add a parameter to a public method                                                                                                                                                                                                                      |
| R5. A callback's throw is told only once every callback has settled, and never if one never does                                     | Accepted, revises round 1, T1. It is reported in the turn it throws, as spec 9.0 has it, and that callback counts as settled. The credit still waits for them all                                                                                                                                                                                                                                                                                                                                   |
| R6. On the Rust side the callbacks after one that waits still do not run                                                             | Accepted. Their futures are polled together, with no dependency added, and the twin reads the third callback's work before the first settles                                                                                                                                                                                                                                                                                                                                                        |
| R7. The symbol port is silent for a manager wrapped method by method, though its server holds it                                     | Accepted, revises round 1, T5. The port stays, the matrix and the comments say what such a wrapper hides and that a spread keeps the report, and a test holds both. An option handed to the builder misses a manager built before the builder runs                                                                                                                                                                                                                                                  |
| R8. This change and the transport clients' meet in the same paragraph of the spec and the same files                                 | Accepted in part, revises round 1, T12. The transports' files are left out, record 0011 states the rule of a refused timer once, and the design names each place where the second to land finds the first. Refused: that the second "will rewrite the first one's text". In spec 15.1, after "and the router never sees it.", the one inserts its sentences there, the other replaces those that follow                                                                                             |
| R9. The Rust routers' `guarded` cannot keep its call sites                                                                           | Accepted, revises round 1, T8. Its six closures take the listener's own `dyn Fn`, as the service manager's do. It was built, and clippy passes                                                                                                                                                                                                                                                                                                                                                      |
| R10. Passages of the design still say that the row on refused timers is open                                                         | Accepted. The design is written whole again: one table of refusals, six twins for them, no open row, and the C# README says where a throw of each listener goes                                                                                                                                                                                                                                                                                                                                     |

Judged: the first round's `design.md` and `rationale.md`, the change of the transport clients'
`design.md`, `spec/spec.md`, records 0002, 0011, 0023 and 0045, `docs/support.md`,
`server.ts`, `session-manager.ts`, `notification.ts`, `router-client.ts`, `router-server.ts`,
`http-transport-server.ts`, `memory-transport-server.ts`, `worker-transport-server.ts`,
`broker-transport-server.ts`, `Server.cs`, `SessionManager.cs`, `Notification.cs`,
`RouterClient.cs`, `RouterServer.cs`, `HttpTransportServer.cs`, `server.rs`, `credentials/session_manager.rs`,
`service/manager/notification.rs`, `router/client.rs`, `router/server.rs`, their tests, and the
demo, the DevTools extension, `examples/hello`, beadc's wiring and the interop's servers, on
`develop` at `3716de62`; dissent by claude-opus-5-6 at xhigh effort.
