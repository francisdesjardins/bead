# 0013 — Every language traces, filters and counts its calls, and traces its participants' parcels, alike, beside the wire, at no cost when off

- **Status**: accepted
- **Scope**: a companion document, `spec/debugging.md`, with its own version, and its conformance
  files, `spec/debug-filters.json` and `spec/metrics.json`; every implementation's service manager,
  routers, broker participant, debug filter and registry; debugging 9.7, what a call to a client
  whose transport is not open fails with and counts, and 9.6's rows for it; debugging 13, the trace
  of a participant's parcels; the support matrix. Debugging 4.3 and 10.1 are
  [0016](0016-a-json-payload-has-one-form-whichever-side-writes-it.md)'s too, debugging 1.2, 6.10,
  7.3 and 8.3 [0017](0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md)'s, and
  debugging 9.7's call that a closing connection's teardown fails
  [0001](0001-the-envelope-sits-at-fixed-offsets.md)'s.

## Context

**What each platform's matching does.** Two sides that trace, filter and count alike by parity
alone, held by twin tests over the same inputs, part wherever no twin looks, as their platforms'
regular expressions and casings do:

- a separator: .NET's `\s` takes U+0085, JavaScript's U+FEFF;
- `*`: `.` in .NET takes `\r` and U+2028, so the pattern `a*` matches a name holding either there
  alone;
- case: the pattern `key` matches a name spelled with the Kelvin sign, U+212A, under .NET's
  ignore-case alone; U+0130 lowers to two code units on one platform, and stays one on the other;
- parentheses: words parted at a comma read `d(rx,tx)` as two patterns, `d(rx` and `tx)`, which
  match nothing, in silence;
- a refusal: a value is quoted as each side's writer quotes it, lowered or as typed, a quote escaped
  or not.

A language that joins would find no grammar to read, only two implementations to copy.

**A listener's error must not cross into the call.** Spec 9.5 has a side that fails before it
answers answer `PROCEDURE_FAILED`: a listener that throws on a call's answer would turn its result
into a rejection, and one that throws on a request's step would leave the request unanswered, its
requester waiting out its timeout.

**A step names its call by a key, not by an order.** Without a call id, a trace of calls is linked
to the trace of envelopes by order and by its start. On the TypeScript side that order holds, an
HTTP batch of answers included, but it rests on the depth of a promise chain no test pins; on the
C# side it holds for one call, not across the threads that make calls. On a server, requests
received from many connections hold one id at once. Six ways were weighed: none, the order pinned
by a test, which one language cannot keep; the step told inside the router's turn, which puts a
listener on the C# router's scheduler, where one connection's listener stalls every other; the
router telling the steps, which undoes where the trace lives; the id given back by `request`,
which a timeout, a cancel and a connection gone carry none of; the id on the answer's step alone,
which leaves a call in flight to its position; and the manager telling the step once its router
drew the id, from its own flow. Chosen: the last. The field follows OpenTelemetry's
`jsonrpc.request.id`, at Development status.

**A dashboard asks**, per service and per procedure, how many calls, how many failed and why, how
long they took, and how many are under way. A gauge counts what a layer holds now, never per
procedure; health is a verdict for a probe, `application/health+json`, which no scraper reads; and a
window of the last durations, every call together, round trips and handling times mixed, answers
none of it.

**A side that runs a 1 kHz loop turns its debugging off, and off must cost nothing.** A side that
builds a step, reads a clock or copies a header before it asks whether anyone listens pays it on
every call; a filter, which runs in the listener, saves none of it.

Five ways were weighed for the surface and its counts:

- **Debugging left to each implementation**, outside the spec: free, and every language that joins
  invents its own grammar and its own words.
- **OpenTelemetry's tracing and metrics APIs**, the standard for spans and instruments: a dependency
  on every side and on a constrained profile, exporters besides, and no filter grammar. The trace
  already has a span's shape, a start on the wall clock and a duration on the monotonic one
  ([0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)), which a bridge can map.
- **Each platform's Prometheus client**, `prom-client` and `prometheus-net`: a dependency a side,
  each writing its exposition its own way — the order of its series, its numbers, its help — which
  no conformance file holds alike.
- **Each platform's own instruments**: .NET's `System.Diagnostics.Metrics` and `ActivitySource`, in
  its base library, which OpenTelemetry .NET, `prometheus-net` and `dotnet-counters` read; Node's
  `diagnostics_channel`, a channel a library publishes on for whoever subscribes, `hasSubscribers`
  telling whether to build a message at all. No dependency, and no work while nobody listens. But
  Node's library has a channel and no instruments, so the TypeScript side would keep its own counts
  still; a C side has neither; and what reaches a scraper is each platform's exporter's writing,
  which a conformance file could hold by names, units and buckets and never by a byte.
- **A companion document that states what a side traces, filters and counts, held by conformance
  files, and a registry of Bead's own that writes the Prometheus text format.** Chosen.

Where to count was weighed too. The service manager, where the trace is, sees a request only once
its router admitted it: a refusal of its route, its credential or its admission (spec 9.2, steps 4
to 8) and a relayed call never reach it — a server that refuses every call `ACCESS_DENIED` would
count none failed — and its clock starts once the credential resolved and the transfer came whole,
past the waits an operator looks for. Of a call it makes, it sees neither the refusals its router
makes before the request goes nor the moment the request is handed to the transport. The router's
gates see every exit, and the instant each call starts and ends. Chosen: the gates, each named.

What to write: OpenMetrics 1.0, `application/openmetrics-text; version=1.0.0`; the Prometheus text
format 0.0.4; or both, by the scraper's `Accept`. OpenMetrics ends with `# EOF` and names a
counter's family without its `_total`, so its text cannot be appended to another; 0.0.4 is what
every Prometheus scrapes, and families of distinct names append. Chosen: 0.0.4 alone. Its bounds
were weighed apart: Prometheus 3 rewrites a histogram's `le` as it ingests a scrape, whatever the
format, into OpenMetrics' canonical numbers — `le="1"` is stored as `le="1.0"` — and its migration
guide warns that alerts, recording rules and dashboards naming a bound as a whole number, `le="1"`,
stop working; a bound under 0.0001 is stored with an exponent, `le="1e-05"`; OpenMetrics 1.0
requires that form of `le`. Chosen: each `le` in OpenMetrics' canonical form, from a table of
constants.

How to cut the families: one family a measure, a `direction` label parting the calls a side makes
from those it answers, mixes round trips with handling times, and counts a failure twice.
OpenTelemetry's semantic conventions for RPC, a Release Candidate, keep `rpc.client.call.duration`
and `rpc.server.call.duration` apart, and gRPC's A66 counts `grpc.client.attempt.started` and
`grpc.server.call.started`, so that what is under way is what started less what ended. Notifications
part the same way, by role: OpenTelemetry's messaging conventions keep
`messaging.client.sent.messages` and `messaging.client.consumed.messages` apart, and Prometheus's
naming guide asks that a sum or a mean over every label of a family mean something, which
notifications sent and heard, and subscriptions dropped at both ends, never do summed together.
Chosen: that vocabulary, calls and notifications alike.

What a label holds for a value it does not know: OpenTelemetry's `_OTHER`, the fallback of
`rpc.method` for a method a server does not recognize and of `error.type` (Stable); A66's `other`,
in lower case, for a method not registered. Chosen: `_OTHER`, on every label, `code` included.

What a side does past its ceiling: an OpenTelemetry SDK folds the attribute sets past its
cardinality limit into one overflow set, `otel.metric.overflow` (Stable), which no value of a label
stands for. A side's procedures are known as it is built, and a C side's once it is compiled.
Chosen: a declaration past the ceiling refused as it is made, so `_OTHER` means a value not known,
never a bound reached.

How fine: OpenTelemetry's recommended buckets start at 5 ms, and the trace's whole milliseconds, a
fraction dropped, put every call under 2 ms in the first bucket and add nothing to `_sum` for a call
under one: a 1 kHz loop reads a mean of 0 s. Node and .NET read the monotonic clock finer than that;
a browser coarsens it to 100 µs, or 5 µs once cross-origin isolated ([W3C High Resolution
Time](https://www.w3.org/TR/hr-time-3/)). Two lists from 10 µs were weighed: a 1, 2.5, 5 progression
to 10 s, 19 bounds, as Prometheus's own default runs above 5 ms; and A66's, 41 bounds from 0 to 100
s, which has a bound at 1, 2, 3, 4, 5, 6, 8 and 10 ms where the first has 1, 2.5, 5 and 10. Both
count a 1 kHz loop's overruns past 1 ms exactly; A66's alone has a loop at 500 Hz or 250 Hz find its
period among its bounds, and estimates a quantile near 1 ms within 200 µs, where the first does
within 500. Chosen: whole microseconds, A66's bounds, its 0 included.

For the filter's grammar: the `debug` package's `DEBUG` as it is — names parted by commas or white
space, `*` for any run, `-` to leave a name out — matches names case-sensitively, parts them on
JavaScript's `\s`, which reaches past ASCII, and has no way to keep a direction, a type of call or a
kind of envelope. Chosen: `DEBUG`'s words, three selectors of Bead's, written in ABNF, in ASCII.

Where it lives: a section of `spec/spec.md` itself would tie a changed bucket or a filter's refusal
to the version every wire file repeats, and tag a `spec-v*`, for what never crosses the wire.
Chosen: a companion document, `spec/debugging.md`, with its own version.

## Decision

**Debugging is a side's own, and never the wire's** (debugging 1 and 2). A side that carries the
protocol whole traces its calls and its envelopes, filters both, and counts its calls and its
notifications; nothing it traces, filters or counts goes on the wire, and a peer never knows whether
it listens. A constrained profile may leave the trace and the filter out, or the metrics, or both,
at build time, and conforms to `spec/spec.md` either way, by debugging 1.2: what it leaves out is a
row of the support matrix, not a difference of the protocol.

**One surface, named alike.** Each side keeps its platform's shapes
([0007](0007-csharp-interfaces-blocks-two-parameters-no-warning.md)): an event and an emitter's
listener, a record and an object, a `TimeSpan` and milliseconds.

| Piece                  | TypeScript                                                                                   | C#                                                                                                 | Rust                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| The trace of calls     | `manager.on('debug', (error, event) => …)`, `IDebugEvent`                                    | `manager.Debug += (error, debugEvent) => …`, `DebugEvent`                                          | `manager.on_debug(listener)`, `DebugListener`, `DebugEvent`                                |
| Whether anyone listens | `manager.isDebugging`                                                                        | `manager.IsDebugging`                                                                              | `manager.is_debugging()`                                                                   |
| The trace of envelopes | `router.on('debug', ({ connectionHandle, direction, header }) => …)`                         | `router.Debug += (direction, envelope) => …`, `TracedEnvelope`                                     | `router.on_debug(listener)`, `EnvelopeListener`, `TracedEnvelope`                          |
| The trace of parcels   | `participant.on('debug', (event) => …)`, `IParticipantDebugEvent`; `participant.isDebugging` | `participant.Debug += (debugEvent) => …`, `ParticipantDebugEvent`; `participant.IsDebugging`       | `participant.on_debug(listener)`, `ParticipantDebugEvent`; `participant.is_debugging()`    |
| The filter             | `parseDebugFilter`, `filterDebug`, `filterEnvelopeDebug`, `IDebugFilter`                     | `DebugFilter.Parse`, `DebugFilters.FilterDebug`, `DebugFilters.FilterEnvelopeDebug`, `DebugFilter` | `parse_debug_filter`, `filter_debug`, `filter_envelope_debug`, `DebugFilter`               |
| The registry           | `createMetricsRegistry({ maximumProcedures })`, `IMetricsRegistry`; `metricsRegistry`        | `new MetricsRegistry(options)`, `MetricsRegistryOptions`; `MetricsRegistry`                        | `MetricsRegistry::new(&options)`, `MetricsRegistryOptions`; `metrics_registry`             |
| Its exposition         | `registry.exposition()`, `IMetricsExposition`: `{ contentType, text }`                       | `registry.Exposition()`, `MetricsExposition(ContentType, Text)`                                    | `registry.exposition()`, `MetricsExposition { content_type, text }`                        |
| A requester's series   | `router.declareRequester(procedure)`, `IProcedureSeries`; the router's request's `series`    | `router.DeclareRequester(procedure)`, `ProcedureSeries`; `RouterRequest.Series`                    | `router.declare_requester(&procedure)`, `ProcedureSeries`; the router's request's `series` |
| A step's call          | `IDebugEvent`'s `callId` and `connectionHandle`; the router's request's `onCallId`           | `DebugEvent.CallId`, `DebugEvent.ConnectionHandle`; `RouterRequest.OnCallId`                       | `DebugEvent`'s `call_id` and `connection_handle`; `RouterRequest`'s `on_call_id`           |

`metricsRegistry` is a router's option, which the servers and clients that build a router pass on.
The registry is not `Metrics`: `prometheus-net`'s static class of that name would make a bare one
ambiguous (CS0104) in an application that uses both, which
[0008](0008-three-version-axes-and-names-qualified-by-their-owner.md) avoids. A requester's series
is the handle its declaration gives back, which the manager hands to its router's `request` with
each call: `declareRequester` gives it, a `ProcedureSeries`, and the router's request carries it as
`series`.

**The trace of calls and the trace of envelopes tell each step**, at the service manager and at the
router, with the same fields on every side, as debugging 4 and 5 state. A call's options are traced
with their defaults applied and its credential left out, and an envelope's header with its
credential's scheme in place of its credential, so the header a trace hands on is the one redacted.
A client's trace of envelopes names its connection, `server`, as a server's names each of its own. A
call's `startedAt` is on the wall clock and its `duration` whole milliseconds on the monotonic
reading ([0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)). Each step of a call
names it as its envelopes do, `callId` and `connectionHandle`, `server` on a client: a call made
once its router drew its id, which the router's `request` hands its manager through `onCallId`; a
request received by its header's. The manager tells a call's `tx` step from its own flow once it
holds the id, never from its router's turn. A call refused before its id is drawn names none, and
neither does a notification, sent or heard (debugging 4.1, 4.2, 4.4). An error on a `tx` step says
its `tx` did not go out, and why, for an answer as for a notification. An answer's step is told once
its router settled the answer: with what its router refused it with, or with the failure its router
answered in its resolver's place, its subscription's queue past its bounds (spec 11.10), which the
router holds for its manager from the moment it so answers, `answeredOf`, and only then; a resolver
that failed before it answered tells a step of no answer with what it failed with. What goes in the
place of an answer that did not go, `PROCEDURE_FAILED` or the router's own failure, is the
envelopes' to tell. So the step's duration ends where debugging 9.1's server gate ends the call, and
a span a bridge makes of the step is ended once, its status from what the call returned, as
OpenTelemetry's Trace API and its RPC conventions have it. A call answered nothing tells no failure
(debugging 4.2, 4.3).

**A listener's error never changes a call** (debugging 2.2 and 2.3). It is reported, as spec 9.0
reports an error, through the router's `error` event, `Error`; the call goes on as if nobody
listened, its outcome, its answer and what goes on the wire the same. Every side calls each listener
within a guard, and counts on a path no listener runs on.

**The filter is `DEBUG`'s words, three selectors of Bead's, in ASCII** (debugging 6), its grammar in
ABNF ([RFC 5234](https://www.rfc-editor.org/rfc/rfc5234), whose quoted strings are case-insensitive,
in US-ASCII alone). Each of its choices has its reason:

- a comma, and the six characters C's `isspace` reads as white space in the C locale, part two
  words, and nothing outside ASCII does: a C side matches it in a few lines, and neither platform's
  `\s` is another's;
- `*` stands for any run of characters, line terminators among them: a pattern says "any";
- a selector, and an ASCII letter of a pattern, is read without regard to case in ASCII alone, and a
  name outside ASCII is compared as it is, code point by code point: RFC 5234's reading of a string;
- a word holding a parenthesis that is no selector is refused, `d(rx,tx)` among them: a filter that
  keeps nothing says so;
- `t(…)` takes the trace's words, `request`, `command` and `notification`, with `r`, `c` and `n` as
  their short forms: one vocabulary for the trace, the filter and the metrics;
- a refusal names the value or the word as it was written, quoted as JSON writes a string ([RFC
  8259](https://www.rfc-editor.org/rfc/rfc8259)): the words a user typed, escaped alike; and a
  filter given whole is refused in the grammar's names, one vocabulary again.

The filter compares the names it is given, whatever they hold: section 16 of `spec/spec.md` states
what a procedure's name holds
([0017](0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md)), and every such name
is a pattern the filter reads.

**A registry counts what its side declares, for a router given one** (debugging 7 to 12), and writes
its text itself, with no dependency ([0005](0005-a-toolchain-per-language.md)). Each of its choices
has its reason:

- **its families** take OpenTelemetry's semantic conventions for RPC ([Release
  Candidate](https://opentelemetry.io/docs/specs/semconv/rpc/rpc-metrics/)), named as a Prometheus
  name is written, `bead` in place of `rpc` so they never meet an application's own `rpc_*` families
  in one scrape; the started counters follow gRPC's
  [A66](https://github.com/grpc/proposal/blob/master/A66-otel-stats.md); and the notifications part
  by role, three families, as OpenTelemetry's messaging conventions do, so a sum over every label of
  a family means something (debugging 8 and 10);
- **client and server are a call's roles**, as OpenTelemetry's span kinds are: `bead_client_*`
  counts the calls a side makes, and `bead_server_*` those it answers, whatever the side;
- **in flight is started less handled**, exact within each series at its reading, and no gauge is
  kept besides: it would read that same difference at the scrape, and miss what started and ended
  between two (debugging 8.5). A registry reads each series' counts once, its handled before its
  started, and writes every line of it from that reading, so its `_count` is the sum of its handled
  counts (debugging 11.2); across series, a side that counts from several threads reads each at its
  own instant, as Prometheus's client libraries collect;
- **a value a label does not know is `_OTHER`**, on every label, `code` included, as OpenTelemetry's
  `rpc.method` and `error.type` spell it; no label is ever a connection, a session, a call id, a
  destination or a credential (debugging 8);
- **a procedure is keyed by its address, and the registry holds one name for it**: a declaration
  that names an address it holds under another name, or a name its service holds at another address,
  is refused as it is made, as a resolver registered twice is, never on a call; one of its service
  at another revision takes the same series, since no label carries a revision and Prometheus
  identifies a series by its name and its labels (debugging 7.3);
- **each family's procedures have a ceiling**, `maximumProcedures`, 1,000 by default, and a
  declaration past it is refused as it is made, so `_OTHER` means a value not known, never a bound
  reached (debugging 7.4);
- **every series is made before it counts**, at 0, for each code its family's exits can end with: an
  alert reads a series from its start, a rate sees the first increment, and a constrained side
  counts into tables it allocated once (debugging 7.5 to 7.7);
- **every call is counted at its router's gates**, which see every exit and the instant each call
  starts and ends, each gate named and each exit given its outcome and its code (debugging 9); a
  router takes a call's programmer's errors and an aborted signal first, uncounted, so every refusal
  with a code is counted alike;
- **the metrics count what the wire carried, and the trace tells what the side made of it**
  (debugging 9.8);
- **durations are whole microseconds, in A66's buckets**, its 0 included, each bound written as its
  `le`, OpenMetrics' canonical number for it, from a table of constants: the string Prometheus 3
  stores whatever a target writes, so a query reads alike on Prometheus 2 and 3 (debugging 11);
- **the exposition is the Prometheus text format 0.0.4**, its bytes stated to the last line feed,
  given with its media type, `text/plain; version=0.0.4; charset=utf-8` (debugging 12): every
  Prometheus scrapes it, and Bead's families, `bead_*` alone, append to an application's own 0.0.4
  exposition. Bead opens no port.

**A call to a client whose transport is not open fails by the transport's state as the call
reaches it**, as debugging 9.7 says: before the open, uninitialized or connecting, by its ready
state — `ReadyStateError`, `ReadyStateException`, `CallError::ReadyState` — counted `error`; once
the state is a close's, closing, closed or reconnecting, however it came to be so, a connect that
started and failed among them, as a disconnection, the type a call pending when the close came
fails with, counted `closed`. The state's name divides them, as the WebSocket API throws in
CONNECTING alone and leaves a closed connection, a failed one among them, to its close
([WHATWG WebSockets §3.1](https://websockets.spec.whatwg.org/#dom-websocket-send),
[§4](https://websockets.spec.whatwg.org/#feedback-from-the-protocol)), and as `java.nio.channels`
keeps `NotYetConnectedException` apart from `ClosedChannelException`, whose subclass
`AsynchronousCloseException` is the close that comes during the operation. Two costs are taken: on
one closed client a call fails as a disconnection and its own `disconnect` is refused by its ready
state, the first a call that met a close, the second a lifecycle operation its state refuses; and
the disconnection carries no ready state, which an application reads, live, from its client where
it acts on it.

**Nothing is paid while nobody listens and no registry is given** (debugging 3). One check a call,
one an envelope, one a parcel, is the whole cost. A side that counts reads the monotonic clock twice
a call, at its router's gates, never the wall clock, and adds to series it reaches through what it
holds already, with no lookup of its own and no allocation. Where Bead goes
([the index](README.md#where-bead-goes)), a counted call is measured against one not counted, on
each side, a measure beside those the benches take ([the root README](../../README.md#measurement)),
and it gates nothing: what the clause bounds, the readings and the allocations, its gates hold.

- **Its gates** ([0006](0006-a-rule-has-its-gate.md)): each side's test clock counts its readings;
  twin tests over a manager on a fake router show a call made, a request answered, a notification
  sent and heard reading none with nobody listening, and three a call with a listener; twin tests on
  a router show a counted call reading two more than an uncounted one. On the C# side,
  `GC.GetAllocatedBytesForCurrentThread()` around a call's synchronous steps, with no `await` within
  them, shows a counted call allocating not a byte more than an uncounted one, and pins what a call
  allocates with nobody listening. On the Rust side, a counting allocator a dev-dependency holds,
  the global allocator of a test binary of its own, shows the same of a call made and answered. The
  TypeScript side has no allocation count a test reads, and holds that part by inspection. So does
  the Rust side for what a call allocates while nobody listens. The matrix's row "What a call
  allocates for debugging" holds both.
- **Two build switches**, for a constrained profile: one leaves out the trace and the filter, the
  other the registry, each alone or both, so a 1 kHz loop that wants its dashboard builds the
  registry without the trace. A C side takes them as its preprocessor's, in its own record. Every
  side builds both, and pays the check alone.

**The companion is a document of its own, with a version of its own**
([0008](0008-three-version-axes-and-names-qualified-by-their-owner.md)), and two conformance files,
one for each build switch, which a side built without the other plays alone:
`spec/debug-filters.json` pins every filter's reading and refusal, and `spec/metrics.json` every
exposition, byte for byte, and every exit a conversation reaches, each played as
[0004](0004-one-behaviour-in-every-language.md) has every conformance file played. The sentences of
a refusal, a client's own exits that no conversation reaches, a registry shared by two routers and
the C# side's threads stay with twin tests.

**A participant traces its parcels** (debugging 13): `parcel`, at the attempt out and once judged
in, with its verdict; `link`, a completed transition; `names`, a name held or let go; and `report`,
its own words and its transports'. No event carries payload bytes, credentials or the acceptor's
half, the connection's capability (0038). Levels and bounds are read by pull. Each event is told
synchronously at its site, on the participant's scheduler on the C# side, ordered per participant;
each listener is guarded, its error reported through the participant's error event, and later
listeners called. Every side's clock gate, `reads no clock and builds no trace while nobody watches
a parcel taken or sent` and its twins, and the C# side's allocation pin hold the cost while
unwatched.

## Consequences

**A call made is told once its id is drawn.** On the TypeScript side its `tx` step comes in the
caller's turn, after its REQUEST is traced; a deprecated procedure's `deprecated` comes before it.
The call has started by then, so a `tx` listener's synchronous work counts in its duration when it
outlasts the round trip, as any work of the caller's turn does. On the C# side the step is told
once the id is heard, off the caller's thread unless its router drew the id before the manager
awaits it: steps of calls made from one thread come in no order among themselves, and a listener
counts on no caller's stack. A listener never runs on a router's scheduler.

**A step's call id is the wire's, and lives as long as its call.** A reader keys a step and its
envelopes by connection and call id between the call's opening and its end; a log longer than a
call id's turn sees an id again.

**The hook costs one empty reference a call.** The request a manager hands its router carries
`onCallId`, empty while nobody listens, as it carries the series of the registry: 8 bytes a call
on .NET, about 6 a literal on V8.

**A filter runs in its listener**: a listener that keeps one procedure pays for every event built,
and turning the trace on is a cost an application chooses.

**A registry on each side, its bytes held alike.** Each side writes the text itself, with no
dependency ([0005](0005-a-toolchain-per-language.md)). A dashboard made for OpenTelemetry's RPC
metrics reads Bead's families once its queries are rewritten: `bead` for `rpc`, `service` and
`procedure` for `rpc_method`, and its failure ratio read from `bead_*_call_handled_total` by
`outcome` and `code`, since Bead's histograms carry no `error_type`. One made for an application's
0.0.4 scrape reads them appended. An application whose scrape is OpenMetrics, or whose platform
publishes through `System.Diagnostics.Metrics`, scrapes Bead's text apart; a `Meter` beside the
registry on the C# side is a decision of its own, which meets the Tenth Man.

**Series are paid for every procedure declared, failed or not.** 64 a procedure in the server
families, 75 in the client ones, the notifications' besides: 100 procedures answered make 6,400
series in a side's server families, and the ceiling, 1,000 procedures, 64,000. A peer cannot widen
any of it: a code no name covers is `_OTHER`, a procedure unknown `_OTHER`. An application cannot
pass it: a declaration past the ceiling is refused as the side is built. Each family keeps a table
of the codes its exits can end with, and no series waits at 0 for a code its exits never reach.

**A declaration can be refused.** A resolver registered, or a requester made, under a name the
registry holds at another address, or at an address it holds under another name, is refused as the
side is built, and so is one off section 16, by its router
([0017](0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md)). Two revisions of one
service in one process, two generated copies of it say, count into the same series.

**One reading costs a series' counts copied.** The C# side copies each series' counts into a
snapshot at each exposition while its threads go on counting, and writes the series' lines from it;
the TypeScript side reads on one thread, so its reading is one already.

**Latency is not split by outcome.** A histogram carries no `outcome`, which would multiply its
series by its five or six outcomes: a burst of quick refusals lowers its quantiles, and the handled
counts show the burst.

**The finest bounds are 0 and 10 µs, and the trace keeps its milliseconds.** A 1 kHz loop reads its
calls by tens to hundreds of microseconds in the metrics, its period among A66's bounds, and by
whole milliseconds in the trace, which a span bridge reads as it is. A TypeScript side in a browser
reads them at its platform's coarsening.

**A mean and a quantile are estimates**: a mean from a histogram's `_sum` and `_count`, a quantile
as Prometheus's `histogram_quantile` estimates one within a bucket, and no minimum or maximum. The
demo's page reads them so.

**A subscription dropped counts at each of its ends.** Each family of notifications sums to one
meaning; a sum of `bead_subscriptions_dropped_total` over a fleet counts a subscription once at each
end whose router has a registry, and the target a series came from tells the two ends apart. Each
end counts it under the code of the failure that ended it, whatever that code: the side that
notifies ends one with the failure its application chooses (spec 11.7, item 2), as the side that
hears receives one, so both ends' series take every code and the count follows the wire.

**A constrained profile pays what it builds**: its row of the matrix is "not available" on every
side, each building both. A 1 kHz loop that turns the trace off and keeps the registry pays two
monotonic readings and a few increments into static tables a counted call, and nothing more; built
with neither, it pays nothing. How its registry reaches a scraper, over its supervision link or a
relay's, is the C side's to decide.

**The companion's version is an axis of
[0008](0008-three-version-axes-and-names-qualified-by-their-owner.md)'s**: its files repeat it as
`debuggingVersion`, and a release whose companion moved tags `debugging-v` and that version.

## The Tenth Man

The decision met the Tenth Man ([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) in
eleven rounds. A closing connection's teardown, with debugging 9.7 and an exit of
`spec/metrics.json`, met it in [0001](0001-the-envelope-sits-at-fixed-offsets.md)'s round, which
keeps its objections and answers. Its objections, each with the answer that holds:

### The first round

| Objection                                                                                                                                    | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Metrics given to the service manager cannot count most failures: the router refuses them first, and relays never reach a manager             | Accepted: a router counts at its gates, where every exit passes; the procedure is resolved from the registered resolvers, `_OTHER` for one unknown or relayed; a call answered is timed from its request's arrival; the trace stays at the manager; the companion lists every exit and its outcome.                                                                                                                                                                          |
| A debug listener that throws fails a call that succeeded, or leaves a request unanswered, against spec 9.5                                   | Accepted: a listener's error is reported, as 9.0 reports, and never changes a call or the wire; both sides guard each listener, and twin tests show a call unchanged and a request answered as a listener throws on its `rx` step; the metrics count on a path no listener runs on.                                                                                                                                                                                          |
| The four families repeat the statistics' fault: round trips and handling times mixed, failures counted twice, notifications counted as calls | Chosen, as the Context weighs it: OpenTelemetry's RPC vocabulary, client and server families apart; a started counter and a handled one by outcome, in flight their difference, no gauge besides; one count of failures, by `code`; a family of its own for notifications — sent, heard, failed, dropped; the outcomes and every label's values named here.                                                                                                                  |
| Buckets finer than the measurement: whole milliseconds, truncated, into buckets of 1 ms and 2.5 ms                                           | Chosen, as the Context weighs it: whole microseconds, `_sum` an integer of them written as decimal seconds by an exact rule, in A66's buckets (the second round); the trace keeps its whole milliseconds.                                                                                                                                                                                                                                                                    |
| Cardinality is set by the peer, not the application, and lazily created series break both alerts and the C profile                           | Chosen, as the Context weighs it: codes by their section-8 names, one fallback for a code none names, `application` for a procedure's own unless declared; every known series made at 0 as its resolver or requester is made; each family capped; `service` the service's id; the fallback is `_OTHER`, and a declaration past the cap is refused (the second round).                                                                                                        |
| `durations.json` pins what the spec leaves free: English refusal sentences, and client defaults that no clause states                        | Accepted, in [0014](0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md)'s file: it pins each outcome and its reason by a stable place id; the sentences stay with the twin tests; a default the file holds cites a clause that states it, or is marked informative, or left out; a close's timeout is a place its client and its server share, by [0014](0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md#on-the-places-two-owners-share)'s round. |
| `debug-filters.json` settles what a procedure name is ahead of the identity-rules decision, and pins a silent trap                           | Chosen, as the Context weighs it: ASCII alone — the comma and ASCII white space part words, case folds in ASCII, a name outside ASCII compared as it is; a word holding a parenthesis that is not a selector refused; `t()` takes the trace's words, the letters kept; the ABNF references every value; the identity rules are [0017](0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md)'s.                                                                |
| "Nothing is paid when off" has a gate for clock readings only, and the 1 kHz loop is served by the build switch, not by this rework          | Accepted: no clock reading and no allocation for debugging while nobody listens and no registry is given; readings gated over a manager on a fake router, allocations on the C# side, the TypeScript side by inspection in the matrix; two build switches; a counted call's cost stated, and its measure where Bead goes.                                                                                                                                                    |
| The platforms' own instrumentation APIs were never weighed, and a separate Bead text cannot be appended to the application's scrape          | Chosen, as the Context weighs it: a registry of Bead's, no dependency, writing the Prometheus text format 0.0.4 and giving its media type; served at `/metrics` or appended to an application's 0.0.4 scrape; the platforms' instruments weighed in the Context and set aside.                                                                                                                                                                                               |
| Section 16 inside the wire spec ties debugging's changes to the version every conformance file carries                                       | Chosen, as the Context weighs it: a companion document, `spec/debugging.md`, with its own version, its files repeating it; a constrained profile that leaves debugging out conforms to the wire, with its row in the matrix.                                                                                                                                                                                                                                                 |
| The durations file is a separate decision, bundled under a debugging title                                                                   | Accepted: durations are [0014](0014-every-place-that-takes-a-duration-is-a-row-of-one-file.md)'s.                                                                                                                                                                                                                                                                                                                                                                            |

### The second round

| Objection                                                                                                                                                  | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A bound written by the decimal rule is not the `le` Prometheus 3 stores, nor OpenMetrics' canonical number: a query copied from the scrape matches nothing | Accepted: each `le` is OpenMetrics' canonical number for its bound, a constant the companion lists and each side writes from a table; `_sum` keeps the decimal rule; `spec/metrics.json` pins the canonical strings, and `spec/check.py` checks each `le` it reads is one.                                                                                                                                                                                                                                                                                                                                              |
| A client call starts as its router draws its call id, yet the table counts exits that draw nothing and leaves refusals made before the draw uncounted      | Chosen: a client call starts as its router's `request` takes it, before any check that can refuse it with a code; a programmer's error and a signal aborted already are taken first, and stay uncounted; every refusal after starts and ends in one turn — `SESSION_REQUIRED` and `DESTINATION_UNREACHABLE` before it goes, `PAYLOAD_TOO_LARGE`, no call id free, no connection; twin tests pin each refusal made before the request goes.                                                                                                                                                                              |
| The server table says what ends a call but not when, and three conversations already played turn on it                                                     | Accepted: the gate is named — a server call ends as its answer is handed to its transport, a whole answer at its hand-off, a transfer's at its last chunk's, and is timed to it; until then a transfer's call can end `failure` `TRANSFER_STALLED`, `cancelled` or `closed`; an answer handed off then refused keeps its count and is reported; rows for 12.7's and 12.3's answers; a subscription refused in its own answer is a call's failure, never dropped, at both ends; each player reads the exposition on its core's scheduler once the step before settled; a `counted` step follows a step the server takes. |
| "No lookup, no allocation" has no mechanism for the calls a side makes, and a relay's leg B has no count the record states                                 | Accepted: a requester's declaration gives back its series, which the manager hands to its router's `request` with each call, named alike on both sides; a call that carries none counts as `_OTHER`, never by its name nor by its address; leg B counts as `_OTHER` in client families, `command` toward a connection of the relay's, `request` through a router it calls; `spec/metrics.json` pins a relayed call's lines at both of the relay's gates.                                                                                                                                                                |
| A name labels a series while an address keys it: two declarations that agree on one and differ on the other write duplicate series, in no order            | Accepted: the registry keys a procedure by its service id and procedure id and holds one name for it; a declaration that names an address it holds under another name, or a name its service holds at another address, is refused as a resolver registered twice is, as it is made, never on a call; `spec/metrics.json` holds the refusals; [0017](0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md) keeps "another name at its address" exact and folds "its name at another address" (debugging 7.3).                                                                                             |
| `bead_notifications_total` mixes two roles in one family, the fault the draft fixed for calls                                                              | Chosen, as the Context weighs it: three families — `bead_notifications_sent_total`, `sent` or `failed`; `bead_notifications_heard_total`; `bead_subscriptions_dropped_total`, by `code` — the subscriptions dropped counted at the router at both ends, never from the manager's event.                                                                                                                                                                                                                                                                                                                                 |
| `_OTHER` absorbs the ceiling's overflow, unlike the OpenTelemetry SDK it cites; A66 is misquoted; the claim about OpenTelemetry's dashboards does not hold | Chosen, as the Context weighs it: `_OTHER` for every value a label does not know, `code` included, as OpenTelemetry's `rpc.method` and `error.type` spell it; a declaration past the ceiling refused as it is made, so `_OTHER` never stands for a bound reached; A66 cited for its started counters and the bounds taken from it, never for a fallback, which it spells `other`; a dashboard made for OpenTelemetry's RPC metrics reads Bead's families once its queries are rewritten. A series is made at 0 only for a code its family's exits can end with, as the exit tables list them.                           |
| The 10 µs floor assumes a clock the TypeScript side lacks in a browser, with no row in the matrix; and the buckets weighed against loops at other periods  | Chosen, as the Context weighs it: A66's bounds, its 0 included — 41 bounds and `+Inf`, 61 and 74 series a procedure — so a loop at 1 kHz, 500 Hz or 250 Hz finds its period among them; a row of the matrix, a TypeScript side in a browser reading its durations at its platform's coarsening, with its test.                                                                                                                                                                                                                                                                                                          |

### On the bench

| Objection                                                                                                                                             | Answer                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The latency bench is a gate in this record and in the decisions' README, not in 0006's gates owed, and the change strikes it from the companion alone | Accepted: no clause of section 3 states a threshold a bench could fail on, so it measures and gates nothing. It leaves the companion's 3.4 and this record's gates together, stays here as what a bench measures, and the README names it under "Where Bead goes". |

### On the call id

| Objection                                                                                                                                                                                                                                       | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two calls to one procedure, started in one millisecond and answered in one HTTP batch, are told apart by nothing; on the TypeScript side they are linked by position, and on the C# side order is lost only across threads                      | Accepted: the batch is linked by position on the TypeScript side, under a promise chain no test pins; on the C# side one call's step comes before its request. The Context states the need as a key in place of an order, and weighs pinning the order by a test, which one language cannot keep.                                                                                                                                                                                                                                                     |
| The id on the answer's step alone is refused for leaving calls in flight unlinked, yet it closes the batch, and the standard a step maps to needs the id only once the call ends                                                                | Accepted in part: the id on the answer's step alone closes the batch and moves nothing, and a panel links a call in flight by its turn; it is weighed fairly, and loses to the manager telling the step once its router drew the id, which names every step at the same cost while nobody listens and links a call in flight across threads for a reader of C# logs. `jsonrpc.request.id` is an attribute set any time before its span ends, which favours neither.                                                                                   |
| Telling the step inside `OnCallId` puts it on the C# router's scheduler, which keeps application code off on purpose: one slow listener stalls every connection of a server, and one that makes a blocking call on the same router deadlocks it | Accepted: the step is never told inside the router's turn. The manager tells it from its own flow; a task source made with `RunContinuationsAsynchronously` keeps its continuation off the scheduler, and a C# test pins it.                                                                                                                                                                                                                                                                                                                          |
| Debugging 4.4's order sentence forces the step told inside the router's turn, and telling it from the manager's own flow once the id is drawn is never weighed                                                                                  | Accepted: the manager's own flow is the decision. Debugging 4.4 states that a call names its call once its id is drawn and that its `tx` step comes before its `rx` step, no order against its envelope; the twin test asserts the id, not the order. On the TypeScript side the step comes in the caller's turn, after its REQUEST, in the order the calls were made.                                                                                                                                                                                |
| Told inside the core, a listener's work counts in the call's duration, a listener's call re-enters mid-call, refused calls lose their order, and a caller's stack sits under the core's frames                                                  | Accepted in part: told from the manager's own flow, the step avoids the re-entry, the reorder and the deeper stack on the TypeScript side. The counted duration still spans a `tx` listener's synchronous work when it outlasts the round trip, since the call has started; the Consequences say so. On the C# side the step is told off the caller's thread unless its router drew the id first, unordered across calls, with no caller's stack to count on; said too. `deprecated` comes before the `tx` step on both sides, pinned by a twin test. |
| A `tx` step told only on failure is lost on success over a router that draws no id; an absent id means three things; a panel's fallback for an older Bead covers none                                                                           | Accepted: the manager tells the `tx` step at one place on every path, named or not. `IRouterLike`'s doc states the router's duty on both sides; a notification names none by its type; the extension keeps no fallback, and the hook's protocol stays 1.                                                                                                                                                                                                                                                                                              |
| `connectionHandle` is no option once each step names its call: a server's step without its connection names nothing; and the reason given covers only requests received                                                                         | Accepted: `connectionHandle` is part of the decision, for a server's steps and to key a client's as its envelopes are. The Context limits "one id open on many connections" to requests received; a server's commands draw from one sequence for the router on both sides.                                                                                                                                                                                                                                                                            |
| The cost while nobody listens is not none: the request handed to the router gains a field on every call, which a reflection check cannot see                                                                                                    | Accepted: one empty reference a call, 8 bytes on .NET and about 6 a literal on V8, as the series is paid; debugging 3.1 says so. The C# allocation gate is pinned absolute, which sees a field and a display class alike.                                                                                                                                                                                                                                                                                                                             |
| The id of a notification heard buys nothing and changes two public interfaces: a client holds one notification per procedure, bound to one call at a time                                                                                       | Accepted: a notification heard names no call, and `trigger`, `Trigger` stay as they are; a reader keys it by its source and its procedure, whose subscribing call names the id.                                                                                                                                                                                                                                                                                                                                                                       |
| The bytes of an envelope are a second decision bundled into this one                                                                                                                                                                            | Accepted: they are left to a decision of their own, when the panel's view of exchanges needs them.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| No standard is named for the field                                                                                                                                                                                                              | Accepted: the field follows OpenTelemetry's `jsonrpc.request.id`, at Development status, named in the Context, the nearest convention for a wire's own request id on an RPC span; Bead is not JSON-RPC, and a bridge writes the id as its string.                                                                                                                                                                                                                                                                                                     |

### On the conformance before 0.2.0

| Objection                                                                                                                                        | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A resolver that fails on its signal, its call cancelled, or under a disposed router, tells a failure step for a call answered nothing (spec 9.4) | Accepted: the manager holds the call's signal and tells a failure step only while it is not aborted, the C# side's token riding in what it answers with, within decision 0007's two parameters, as the router reports nothing for an aborted call's failure; debugging 4.2 says a call answered nothing tells no failure, and a twin test on each side holds it. The C# side posts its cancellation to its resolvers' scheduler, which leaves a window of one turn: a callback that fails for a reason of its own within it tells a step whose `PROCEDURE_FAILED` its router drops, a step that tells what the resolver did. |
| The notifying side's new row rests on no clause, and `dropSubscriptions` sends a protocol code that a resolver's answer refuses                  | Accepted in part: spec 11.7, item 2, names the failure an application ends a subscription with, and debugging 10.3's row cites it. `dropSubscriptions`, `DropSubscriptions`, takes every code, as the side that hears receives one, spec 8.1 reading a code it does not name as a number: the notifying side's series take the 24 codes, `_OTHER` among them, made at 0 as its procedure is declared, with no record of the series made. Refusing a protocol code section 8 does not name, as a resolver's answer is refused one, is weighed and left.                                                                       |
| A closure made for every request, while nobody listens, breaks debugging 3.1                                                                     | Accepted: no closure a request makes; each step is told behind the check that someone listens, the C# side building its answer's step in a method of its own, outside its asynchronous send, so that a request allocates nothing more, its gate's pin unmoved.                                                                                                                                                                                                                                                                                                                                                               |
| A guard that reads a string's tokens alone misses an f-string's literal text, which Python's tokenizer gives apart                               | Accepted: the debug filters' generator holds every string it writes to ASCII, a character outside it as its escape, reading an f-string's and a t-string's literal parts where its tokenizer has them; an entry that names a code point holds it, and so does each fixture whose comment names one, by its index.                                                                                                                                                                                                                                                                                                            |

### On the companion's 0.2.0

The round that [0004](0004-one-behaviour-in-every-language.md),
[0020](0020-http-draws-a-connection-by-a-token-and-a-listen-holds-it.md),
[0023](0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md)
and
[0028](0028-a-proto-payloads-records-are-read-against-its-message-before-its-library-reads-them.md)
share, at xhigh effort, met the trace's failure answered in a resolver's place, the one reading of
each series and the series a second revision counts into, and put no objection to them; its
objections are those records'. Each of the three rests on a standard, and none was put to the user:
a span's status set from the status its call returned, OpenTelemetry's RPC conventions; each metric
collected at its own instant, Prometheus's client libraries; and a series identified by its name and
its labels, Prometheus's.

### The trace of parcels

The round in [0015](0015-a-pages-client-announces-itself-to-a-devtools-hook.md#the-tenth-man) meets
the participant's trace, its redaction, its delivery and its page source.

### On a call to a client not yet open

| Objection                                                                                                                                                                                                                                                                                                                                                                                                                              | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The companion sides with the C# side: 9.6 and 9.7 count a call to a connection not open `closed` and the matrix pins `DisconnectError`, `DisconnectException`, `CallError::Disconnected`; the TypeScript and Rust sides count it `error`, and moving the C# side to the ready state moves its count without a word. Decide the row before the type                                                                                     | Accepted, in two halves the standards draw: a client whose transport closes, is closed or reconnects races its close, so its call fails as a disconnection and counts `closed`, the TypeScript and Rust sides coming to the C# side, as 9.7 says; a client not yet open, uninitialized or connecting, races nothing, so its transport refuses the call by its ready state and it counts `error`, as WHATWG WebSockets' `send()` throws `InvalidStateError` in CONNECTING alone, `ws` throws in CONNECTING alone, and .NET's `ClientWebSocket` refuses a send before its connect. 9.6 and 9.7 say so, the matrix's row and the CHANGELOG with them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Three shapes, not two: the Rust side's refusal is `CallError::Other` holding a `ReadyStateError`, asserted by downcast, so a C# `ReadyStateException` leaves the type first-class on two sides and a downcast on the third                                                                                                                                                                                                             | Accepted: `CallError::ReadyState(ReadyStateError)` on the Rust side, its `ReadyStateError` holding `ReadyState` values with `got()` and `expected()`; the C# side's `ReadyStateException` carries `Got` and `Expected`; `tools/names.tsv`'s row reads one name on three sides, rendered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| The C# radius is understated and the TypeScript twin missing: the clients' own `catch (DisconnectException)` around their `CloseConnection`, the in-memory and broker clients and their tests, and no TypeScript test of a call before a connect                                                                                                                                                                                       | Accepted: the eight catches take `ReadyStateException`, a close unless open refused by the ready state on every side; the four C# client transports, their tests and the facades' are listed; the twin is added on both TypeScript facades. `InvalidOperationException` stays the C# side's misuse ("already …", "cannot reconnect while …"), as `ProgrammerError` is on the TypeScript and Rust sides, which keep it apart from the ready state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| The split lives in the type and discards the state: closing, closed and reconnecting fail as a disconnection carrying a message alone, while the ready state's refusal carries `got`; on one closed client `send` and `disconnect` answer two types; `DisconnectError` gains a second meaning. Keep the ready state's refusal in every state not open, the count reading `got`, or carry the state on the disconnection                | In part. Accepted: the two costs stand in this record's paragraph — on one closed client a call fails as a disconnection and its `disconnect` is refused by its ready state, a call that met a close beside a lifecycle operation its state refuses; and the disconnection carries no state — and the disconnection's doc says its one meaning, 9.7's, on every side, the C# summary included, which named the closed connection and the dispose alone. Refused, the split by `got`: 9.7 makes a call made the instant after a close and one pending when it came one race, so an application that handles a lost connection catches one type, which that split makes two, a cost the objection's own remedy names; the WebSocket API leaves a send after the close to the close and throws in CONNECTING alone, and `java.nio.channels` makes the close before an operation and the close during it one hierarchy, `ClosedChannelException` and its `AsynchronousCloseException`, `NotYetConnectedException` apart. Refused, the state on the disconnection: the state an application acts on is its client's, live and public on every side (`readyState`, `ReadyState`, `ready_state()`), where a copy in the error is stale by the next turn, and a pending call's disconnection, or a server connection's, has no client state to carry |
| The deferred fact is true at its centre and wrong at its edge: a connect that started and failed leaves `CLOSED` on all thirteen client transports, one refused before it moves leaves `UNINITIALIZED`; and `CLOSED` after a failed connect is a resting state like `UNINITIALIZED`, so the reason "a lost connection it never had" counts it as the design does not. The rule stands on the state's name, as the WebSocket API's does | Accepted, verified at every site: the thirteen set `CLOSED` on a failed connect, a reconnection's attempt leaving `RECONNECTING`; a connect refused before it moves leaves the state as it was, as the in-memory twins assert on three sides. 9.7 and this record state the rule by the state's name — `error` before the open, `closed` once the state is a close's, however it came to be so, a connect that started and failed among them — as the WebSocket API sets a failed connection CLOSED and throws on `send()` in CONNECTING alone; the edge is written, and the reasons "a lost connection it never had" and "retry logic" are gone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| No twin crosses the boundary the split draws: none sends in `CONNECTING`, `RECONNECTING` or `CLOSING`, nor after a failed connect, and `spec/metrics.json` cannot hold it, its vocabulary connecting no client                                                                                                                                                                                                                         | Accepted, sized to what each transport holds: one twin on each of the thirteen client transports drives it through every state it holds across a turn — uninitialized, connecting, open, closing, closed by its own disconnect, closed by a failed connect, reconnecting — asserting the type, and `got` where it is the ready state's refusal, a state it passes within one turn or never takes named as left out; each client router's twin counts a call in each of the five states not open over its side's scripted transport, which refuses through the same shared refusal as the real ones. No conformance case holds it: `spec/metrics.json`'s vocabulary connects no client, nor calls before or after a connect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

### On the answer's step, the limits over HTTP and a closed connection's budget

| Objection                                                                                                                                                                                                                                                                                                                                                                        | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reading a helper's call by position turns one false positive into five false negatives: a call whose arguments a comparison, a shift or a closure splits, and a method's call in its path form, hide the words behind the split; a tuple is still read whole whichever member reaches a sink.                                                                                    | **Accepted.** A call reads by position where its arguments split plainly, and whole otherwise: in its path form, and where its list holds `<`, `>` or `\|` past its turbofishes. The five shapes are tests of the gate, and its header says a tuple is one argument, read whole.                                                                                                                                                                                                         |
| Telling the step before the send and again on a correction leaves the count a listener sees to the platform's scheduling: one program tells two steps on the TypeScript side and three on the C# side, the wire alike, as 0045's operations from outside run at once on one side and are posted on the others. A span is ended once, so a bridge cannot apply a step told twice. | **Accepted**: an answer's step is told once its router settled it: with no error, the refusal, or the failure its router answered in its place. OpenTelemetry's `End` ignores every later call, and its RPC metrics want a server span's duration to be the metric's, which debugging 9.1 ends at the answer's hand-off, a transfer's last chunk. Telling every answer's step after its send, which moves it into its duration, was weighed as a cost; it is that alignment, not a cost. |
| The resolver's check compares by identity on two sides and by value on the third, to tell a resolver's own failure from its router's, only because each core records every failure it answers with; no test holds the codes disjoint, and an in-place failure that could not be sent is still told.                                                                              | **Accepted.** The record is written by `answerInPlace` alone, the router's own answer in its resolver's place (its `refuse`, `PROCEDURE_FAILED` once a resolver failed among them, and 11.10's `exceed`), never by the resolver's `respond`, so the check is the record alone, and every statement of it holds. An in-place failure that could not go still says why the answer did not; what became of it is the envelopes' trace and its report.                                       |
| "Both sides of an HTTP connection set `maximumTransfers` to 0; limits that ask for a transfer are refused" states as HTTP's rule what only the facade does; a server over the HTTP transport, or a joined one, is built with four. A given `chunkBytes` would ask for dropped behaviour by the same reasoning.                                                                   | **In part.** 15.11 says an HTTP server or client built as one refuses, and that it replaces the chunk and the window. Refusing those as well is refused: replaced by the envelope, they make no call fail that the given limits let through, where a given transfer count makes a payload past one envelope fail at run time. What holds an HTTP connection under a joined transport to no transfer stays an open question.                                                              |
| `int?` passes over the house's shape for a fixed default that must tell given from not, makes every reader's count nullable, and maps to neither other side's.                                                                                                                                                                                                                   | **Accepted.** `MaximumTransfers` stays an `int` whose `init` sets `internal IsMaximumTransfersGiven`, as `HttpTransportServerOptions.MaximumWaitingExchanges` does; no public member moves, and the change is not breaking.                                                                                                                                                                                                                                                              |
| Six commits of seven fail a gate: the conversation's count, the Rust players and the details gate lag their commits, and the changelog is split from the changes it tells.                                                                                                                                                                                                       | **Accepted**: each change carries its gate, its CHANGELOG line and its matrix row, and what plays a change comes with it or after it.                                                                                                                                                                                                                                                                                                                                                    |

### On the companions' references to the spec

| Objection                                                                                                                                                                                                                                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2.1 filed `twins` with no test fails `check.py`, and `owed` exists for it. 2.1 also covers the participant's parcels, which router twins do not reach.                                                                                      | **Accepted.** 2.1 is `owed` in the first commit and `twins` in the commit that brings its tests, so every commit passes. A participant twin over the in-memory broker joins the router twins on every side: nine in all. The corpus variant is not taken. It is offered unproven, and the twins hold each kind of tracer.                                                                                                                                                                                                                                          |
| A 40th bare reference remains, 5.1's "(17.7.3)". The gate sees no parenthesised number and no reference qualified as `spec.md`'s that names a missing unit. Its message writes "`spec.md` 8" for a whole section. The CHANGELOG overclaims. | **Accepted.** 5.1 reads "(section 17.7.3 of `spec.md`)". Each companion's 1.3 states the compact form "(3.5)", and the gate reads it, leaving out the rows of debugging's 9.4 and 9.6, whose lead names them `spec.md`'s. The gate also checks the converse, skipping record numbers. Its message gives each companion's form, "`spec.md` section 8" for a whole section. Proven in a copy: 31 problems over develop's companions, none over the revised text, and the five injected references all reported. The CHANGELOG says what the gate refuses, both ways. |
| `// spec 15.37.2` above the bounds test, asserting the `LINK_CREDIT` constant, holds a literal, and 15.37.3 left as a follow-up needs no gate change if 15.37's text states the ceiling.                                                    | **Accepted.** `// spec 15.37.2` goes on the 15.34 credit tests, which hold the default on the wire. TypeScript asserts `[1_000, 1]` and drops `LINK_CREDIT` from its import. No C# options-default assertion is added. The bounds test keeps its naming for the floor of 1, which 15.37's "never … 0" does not exclude against a negative. 15.37's closing text gains "and `idleTimeout` reaches 1,073,741,823 ms at most", so 15.37.3 stays `defines` and the follow-up closes here.                                                                              |
| `spec.md`'s list of records gains 0059, yet 0033 and 0052 are missing from `transcoding.md`'s.                                                                                                                                              | **Accepted.** 0033 and 0052 go to the release's documents pass, as the remedy allows, which owns the records' lists.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Dropping 1.2 from 0017's Scope now leaves its Decision and table leaning on 1.2.                                                                                                                                                            | **Accepted.** 0017 is not touched here. Its Scope, Decision and table go to the records pass with 0013's Scope, which repeats the stale 1.2. `debugging.md`'s front-matter line drops 1.2 now.                                                                                                                                                                                                                                                                                                                                                                     |
| Naming `spec 10.3` in the twins that hold the fourth case is owed, not optional: no conversation can play a client's reservation.                                                                                                           | **Accepted.** The three twins' comments read "spec 10.3, 12.9.2" (`router-client.test.ts`, `RouterClientTests.cs`, `router/tests/client.rs`).                                                                                                                                                                                                                                                                                                                                                                                                                      |
| The re-wrap covers only lines past 100 columns, so widened table rows no longer line up.                                                                                                                                                    | **Accepted.** Each table the change widened is padded to its widest cell, its alignment kept, and no other. Debugging 7.6's table is 384 columns throughout, and the one-byte drift in transcoding 2.4 is a curly apostrophe. A hand re-wrap never opens a line with a section number.                                                                                                                                                                                                                                                                             |

### On the companions' references to the spec, round 2

| Objection                                                                                                                        | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Rows 9.6.11 and 9.6.12 mean debugging's own 9.7, yet the new 1.3 makes them `spec.md`'s, and the gate skips those rows entirely. | **Accepted**, and it revises round 1's answer that left those rows out of the gate. 9.6.11 reads "… or the side is disposed (9.10), as section 9.7 counts it", and 9.6.12 "… among them, as section 9.7 counts it". 1.3 says those rows write this document's own sections "section 9.7". The gate reads the rows' bare numbers against `spec.md`'s units. In a copy, `check.py` exits 0 once 9.6.11 and 9.6.12 are acknowledged, and an injected "(9.99)" is reported.                                            |
| 15.37's `idleTimeout` ceiling is a leveling with no reason given and no row of "Leveled down".                                   | **Accepted.** 15.37 reads "An OPEN's `idle-time-out` is a uint of milliseconds (AMQP 1.0 §2.7.1), and `idleTimeout` reaches 1,073,741,823 ms at most, twice it held in a platform's timer, every side keeping to it (`docs/support.md`, "Leveled down")". A row of "Leveled down" cites §2.7.1 and §2.8.6, the libraries' timers, and the place `amqpBrokerAdapter.idleTimeout` of `spec/durations.json` played on each side.                                                                                      |
| The gate reads neither `spec.md`'s references to its companions nor each companion's own form.                                   | **Accepted in part.** Both rules are taken. `spec.md`'s "`debugging.md` 9.3" and "section 9.2 of `transcoding.md`" must name a unit of that companion. Each companion refuses a reference to `spec.md` written in the other's form, which develop's debugging does four times and this change rewrites. Neither rule costs an edit to the revised text. The claim that the design's "both ways" was false is refused: it meant a companion's own sections and `spec.md`'s, and those are what round 1's gate read. |
| "C# writes the PascalCase of its sentence" keys the twins wrongly.                                                               | **Accepted.** C# writes each title as its neighbours do, a capitalised sentence joined by underscores. Each C# and Rust name keys like its TypeScript title under `tools/check-twins.mjs`.                                                                                                                                                                                                                                                                                                                         |

### On the companions' references to the spec, round 3

| Objection                                                                                                                                                                      | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The gate passes "spec N.M", `spec.md` without backticks and the link form, reads `spec.md` 0.19.0 as a section, and the CHANGELOG overstates it. Leave three-part numbers out. | **Accepted in part.** A companion refuses every form of a reference to `spec.md` but its own, those three among them, and a number whose first part is 0 is a version, not read. The CHANGELOG says so. Over develop the gate now reports 53 problems, all rewritten; injected, each form is refused. The three-part exclusion is refused: `spec.md` has 234 three-part units (`spec/units.txt`), and debugging writes "`spec.md` 9.6.2" in its 9.3. |
