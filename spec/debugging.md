# Bead: debugging

What a side of Bead traces, filters and counts beside the wire, stated once. The key words "MUST",
"MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED",
"NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in
[BCP 14](https://www.rfc-editor.org/info/bcp14) [[RFC 2119](https://www.rfc-editor.org/rfc/rfc2119)]
[[RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)] when, and only when, they appear in all
capitals, as shown here.

This document is the companion of [`spec.md`](spec.md), which states the wire: what it states never
goes on the wire. Sections 6 to 12 and 14 each name the conformance file that checks them; sections
1 to 5 and 13 name none: the support matrix, [`docs/support.md`](../docs/support.md), names the twin
tests that hold what of them a test can. The why of each rule is in the decisions:

- [0001](../docs/decisions/0001-the-envelope-sits-at-fixed-offsets.md): a call to a connection that
  is not open, as a closing connection's teardown fails it (9.7);
- [0013](../docs/decisions/0013-every-language-debugs-alike-at-no-cost-when-off.md): the whole of it;
- [0015](../docs/decisions/0015-a-pages-client-announces-itself-to-a-devtools-hook.md): the page
  hook that carries section 13;
- [0016](../docs/decisions/0016-a-json-payload-has-one-form-whichever-side-writes-it.md): the
  payloads it writes (4.3, 10.1);
- [0017](../docs/decisions/0017-ids-are-for-life-and-a-procedures-name-takes-one-ascii-form.md): the
  names it reads (6.10, 7.3, 8.3);
- [0023](../docs/decisions/0023-a-transport-goes-on-through-its-listeners-throw-and-takes-nothing-new-as-it-stops.md):
  what a listener of the router's or a participant's error event throws (2.2, 13.9);
- [0033](../docs/decisions/0033-a-side-bounds-what-a-peer-holds-of-it.md): a call past those its
  connection has it answer, and a requester's call past its bounds (9.4, 9.6);
- [0035](../docs/decisions/0035-a-payload-that-reads-is-held-to-its-messages-rules-before-its-resolver-sees-it.md):
  a request its rules refuse, traced and counted (4.3, 4.4, 9.4, 9.6);
- [0038](../docs/decisions/0038-over-a-broker-a-connection-is-placed-once-at-its-open-named-by-both-its-ends.md):
  a connection's capability absent from its trace (13.7);
- [0048](../docs/decisions/0048-one-contract-gives-several-packages-and-a-servers-transport-takes-the-procedures-it-is-given.md):
  a call its connection's transport does not take, counted under its procedure (7.6, 7.7, 8.3);
- [0065](../docs/decisions/0065-an-application-shows-a-process-to-devtools-on-a-bead-server-it-starts.md):
  the debugging point (section 14).

**Version: 0.17.0**. Each of its conformance files repeats it as its `debuggingVersion`, and follows
its schema in [`schemas/`](schemas/). It moves by `spec.md`'s rule, under a version of its own
([0008](../docs/decisions/0008-three-version-axes-and-names-qualified-by-their-owner.md)): the minor
when an implementation that conforms to its last version must change to conform to this one, the
patch when one that conforms passes unchanged. **Status: every section is written.**

## 1. Conformance

1.1. A side that carries the protocol whole, built with neither of section 3.5's switches, MUST
trace its calls and its envelopes, filter both, and count its calls and its notifications, as this
document states, take the families its application declares (7.8), and trace the parcels of its
participants where it carries a broker transport.

1.2. A constrained profile MAY leave out, at build time, the trace and the filter, or the metrics,
or both, as section 3.5's switches do, and the debugging point, which reads them; the
application's families go with the metrics. It conforms to `spec.md` either way, and to this
document for what it builds: what it leaves out is a row of the support matrix, not a difference of
the protocol. A side built without the metrics plays `spec/debug-filters.json` alone, one built
without the trace `spec/metrics.json` alone.

1.3. This document names what `spec.md` states by its number after that document's name, "`spec.md`
13.4", or "`spec.md` section 8" for a whole section, and what it states itself by its own, "section
3.5", or "(3.5)" in parentheses; the rows of 9.4's and 9.6's tables, whose lead names their sections
`spec.md`'s, write them bare, and this document's own as "section 9.7". It names the wire's kinds
and codes as `spec.md` states them, its kinds by `spec.md` 3.1 and its codes by `spec.md` section 8.
A code that `spec.md` section 8 gains adds a value to `code` (section 8.4), and moves the minor of
both documents.

## 2. Beside the wire

2.1. Debugging is a side's own. Nothing a side traces, filters or counts goes on the wire, and a
peer never knows whether it listens.

2.2. A listener's error never changes a call. An error a listener throws, the trace's or the one a
filter wraps, MUST be reported, as `spec.md` 9.0 reports an error: through its router's error event,
with the call's connection on a server, through which its service manager reports its own. A
listener of that error event is called within a guard as well: what it throws is dropped, and the
listeners after it are called (`spec.md` 15.1). A listener is synchronous: what it returns is not
awaited, and an error it raises once it returned is its platform's, outside this guard. The call
goes on as if nobody listened: its outcome, its answer and what goes on the wire are the same.

2.3. A side calls each listener within a guard, and counts on a path no listener runs on.

## 3. The cost when off

3.1. While nobody listens and no registry is given, a call MUST read no clock and allocate nothing
for debugging: no step, no copy of its options or its payloads, no redacted header. One check a
call, one an envelope, and one a parcel, is the whole cost. What a call allocates for itself may
hold an empty reference the trace or the registry fills, the hook through which its call id is heard
among them.

3.2. A side that traces reads, at a call's start, the wall clock for `startedAt` and the monotonic
clock for `duration`, and the monotonic clock at its end.

3.3. A side that counts reads the monotonic clock twice a call, at its router's gates (section 9),
and never the wall clock. It adds to series it reaches through what it holds already, with no lookup
of its own and no allocation: a call made, through the series it carries; a call answered, through
the resolver its request is routed to; a notification, through the subscription it goes under.

3.4. A side holds 3.1 to 3.3 by gates of its own
([0006](../docs/decisions/0006-a-rule-has-its-gate.md)), twin on every side. Its test clock counts
its readings: over a service manager on a fake router, a call made, a request answered, a
notification sent and one heard read none while nobody listens, and a call three with a listener;
on a router, a counted call reads two more than an uncounted one. Where its platform counts what a
thread allocates, a counted call's synchronous steps allocate not a byte more than an uncounted
one's, and what a call allocates while nobody listens is pinned; where it does not, the side holds
that part by inspection, a row of the support matrix.

3.5. A constrained profile (1.2) leaves out the trace and the filter by one build switch, and the
registry by another, each alone or both. Built with the registry and without the trace, it pays two
monotonic readings and a few increments a counted call, and nothing more; built with neither, it pays
nothing. A side that builds both pays the check alone while nobody listens and no registry is given.

## 4. The trace of calls

4.1. A service manager tells each step of a call to whoever listens, with the same fields on every
side, each in its platform's case:

| Field                          | What it holds                                                                                                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `direction`                    | `tx` for a step out, `rx` for a step in                                                                                                                                                                                                                                  |
| `type`                         | `request` or `command` for a call, by its router's side (8.2); `notification` for a notification sent or heard                                                                                                                                                           |
| `procedureId`, `procedureName` | its procedure                                                                                                                                                                                                                                                            |
| `serviceId`, `serviceRevision` | its procedure's service                                                                                                                                                                                                                                                  |
| `startedAt`                    | the call's start, on the wall clock; a notification's, as it is sent or heard                                                                                                                                                                                            |
| `duration`                     | whole milliseconds of the monotonic clock: the difference taken in nanoseconds, rounded to a whole one, then its fraction of a millisecond dropped, as 11.1 reads a duration; once the call's answer settled: went, or did not; none before, and none for a notification |
| `options`                      | the call's options, its defaults applied, its credential left out                                                                                                                                                                                                        |
| `rx`, `tx`                     | what came in and what went out, decoded                                                                                                                                                                                                                                  |
| the error, beside the step     | what the step failed with; a failure by its code, its scope and its detail                                                                                                                                                                                               |
| `callId`, `connectionHandle`   | its call, as its envelopes name it (5.1): its call id, and its connection, `server` on a client; none where 4.2 names none                                                                                                                                               |

A step's `rx` and `tx` may be the call's own values, not copies of them: a listener MUST NOT change
them, since its call may still read what it changed.

4.2. The steps it tells, and the call each names:

| Step                                                                                          | Direction | Its call                                                    |
| --------------------------------------------------------------------------------------------- | --------- | ----------------------------------------------------------- |
| a call made                                                                                   | `tx`      | its own, once its router drew its id; none if refused first |
| its answer, or its failure                                                                    | `rx`      | the call made's                                             |
| a request received, once admitted, decoded and judged by its rules                            | `rx`      | its request's                                               |
| the answer it sends, once its router settled it, or its resolver's failure before it answered | `tx`      | its request's                                               |
| a notification sent, and its failure to go at that start                                      | `tx`      | none: it goes to each subscription under that one's id      |
| a notification heard, or its failure to decode                                                | `rx`      | none: its subscription's call names it                      |

A notification heard has one step, though a side may read it more than once, for callbacks that read
it by codecs of their own. The step holds the first reading that succeeds, or the failure where none
does. Each failure is reported (`spec.md` 17.2, item 3).

A `tx` step with an error says that its `tx` did not go out, and why: a notification that could not
go, told at its start; an answer, told once its router settled it, with what its router refused it
with, past its limit say, or with the failure its router answered in its resolver's place, as its
subscription's queue went past its bounds (`spec.md` 11.10), whether before its resolver answered or
while that answer went to it; or none, from a resolver that failed before it answered, with what it
failed with. An answer's step is told once, whatever its outcome. A request whose answer did not go
is answered `PROCEDURE_FAILED` in its place (`spec.md` 9.5, 12.1), unless its router answered it
first, which the trace of envelopes tells (5.1). A call cancelled, gone with its connection, or
whose router was disposed, is answered nothing (`spec.md` 9.4) and tells no failure; nor does a
resolver that fails once it answered.

4.3. A request refused by its admission, or whose admission fails, answered `PROCEDURE_FAILED`
(`spec.md` 9.2, step 6), or whose payload does not decode, is not traced: no step of it was told,
and none of its answer is; nor is a call whose value does not write, which is not made (`spec.md`
17.2). A request whose payload reads and whose rules refuse it is traced: its `rx` step, decoded,
then its `tx` step with the `PAYLOAD_INVALID` its side answered (`spec.md` 18.2). A relayed call is
no call of a service manager's at the relay: neither of its legs is traced as one, and their
envelopes are, each leg under its own call id (5.1).

4.4. A call made names its call once its router drew its id, and its `tx` step is told then; one its
router refuses before drawing an id names none, and its `tx` step is told as it is refused: a value
its rules refuse before it goes among them (`spec.md` 18.2). Its `tx` step comes before its `rx`
step. A call id names its call on its connection while the call is open: once it ended, its router
may draw it again (`spec.md` 9.1).

## 5. The trace of envelopes

5.1. A router tells each envelope to whoever listens, out once it is written within its bound, in
once it reads: its direction, its connection, `server` on a client, and its header, which carries
its credential's scheme in place of its credential.

5.2. An envelope of an advisory kind is skipped before the trace, and one that does not read is
reported, not traced.

## 6. The filter

_Debug filters: `spec/debug-filters.json`._

6.1. A filter is a string of words, which this grammar reads, in ABNF
([RFC 5234](https://www.rfc-editor.org/rfc/rfc5234)), whose quoted strings are case-insensitive, in
US-ASCII alone:

```abnf
filter     = *separator [ word *( 1*separator word ) *separator ]
separator  = "," / SP / HTAB / LF / %x0B / %x0C / CR
word       = selector / exclusion / pattern
selector   = directions / types / kinds
directions = "d(" direction *( "|" direction ) ")"
types      = "t(" type *( "|" type ) ")"
kinds      = "e(" kind *( "|" kind ) ")"
direction  = "rx" / "tx"
type       = "request" / "command" / "notification" / "r" / "c" / "n"
kind       = "request" / "result" / "failure" / "notification" / "chunk" / "credit" / "cancel"
exclusion  = "-" *character
pattern    = first *character
first      = %x00-08 / %x0E-1F / %x21-27 / %x2A-2B / %x2E-10FFFF
character  = first / "-"
```

`SP`, `HTAB`, `LF` and `CR` are RFC 5234's core rules
([Appendix B.1](https://www.rfc-editor.org/rfc/rfc5234#appendix-B.1)), and its terminals Unicode
scalar values, never a surrogate.

6.2. A separator is a comma or one of the six characters C's `isspace` reads as white space in the C
locale: space, tab, line feed, vertical tab, form feed and carriage return. Nothing outside ASCII
parts two words.

6.3. `d(…)` keeps directions; `t(…)` types of call, by the trace's words, `r`, `c` and `n` kept as
the short forms of `request`, `command` and `notification`; `e(…)` kinds of envelope, by their names
in `spec.md` 3.1. A selector's letter and its values are read without regard to case, in ASCII
alone, as RFC 5234 reads a string: `D(RX)` holds, and `e(chun<U+212A>)` names no kind. Selectors of
one letter add up.

6.4. A pattern names procedures to keep, or, after `-`, to leave out, which wins. It matches a whole
name: `*` stands for any run of characters, none included, line terminators among them; an ASCII
letter stands for itself in either case; every other character stands for itself alone, compared
code point by code point, so a name outside ASCII is compared as it is. A pattern this grammar
reads never holds a parenthesis.

6.5. A call passes on its direction, its type and its procedure's name, and an envelope on its
direction and its kind, so one filter serves both. A list left empty keeps every one: an empty
filter keeps everything.

6.6. A filter reads as five lists, each in the order of its words and of a selector's values, a
value given twice kept twice: its directions, its types and its kinds, by the names of this
grammar's rules `direction`, `type` without its short forms, and `kind`, in lower case; its patterns
and its exclusions, as they were written, an exclusion without its `-`.

6.7. A word that starts with `d(`, `t(` or `e(`, in either case, and ends with `)`, is read as a
selector. A side MUST refuse a filter whose words do not all hold, naming the first that does not,
in the order of its words and of a selector's values, by its reason:

| Reason                    | A word refused                                                  | Named     |
| ------------------------- | --------------------------------------------------------------- | --------- |
| `selector empty`          | a selector with nothing within its parentheses: `d()`           | the word  |
| `value empty`             | a selector with a value left empty: `d(rx\|)`                   | the word  |
| `names nothing`           | a value that names none of its letter's: `d(UP)`, `d(rx)(tx)`   | the value |
| `holds a parenthesis`     | any other word holding `(` or `)`: `d(rx,tx)` is two such words | the word  |
| `holds a surrogate alone` | any other word holding a surrogate alone: `get` then U+D800     | the word  |

A refusal names the value or the word as it was written, quoted as JSON writes a string
([RFC 8259](https://www.rfc-editor.org/rfc/rfc8259)):
`a debug filter takes a direction among rx, tx, not "UP"`. The sentence is each side's own, and a C
side reports a code.

6.8. A filter given whole, not as a string, is refused in this grammar's names, whichever listener
it is given to: its directions, its types and its kinds, each value held to those this grammar
names. Its patterns and its exclusions are taken as they are given, never read by this grammar. One
that holds a character other than `*` that no procedure's name holds (`spec.md` 16.4), such as a
parenthesis, a separator or a surrogate alone, matches no procedure's name, and so keeps or leaves
out no procedure.

6.9. A filter given as a function is asked as its listener is made, and again at each event. The
first it gives MUST hold, or the listener is not made; one that later fails to hold, or a function
that throws, leaves the last that held, and is not reported: a filter has no router to report
through, and is asked again at the next event. A function that gives none gives no filter, which
keeps every event, as an empty filter does (6.5), as its listener is made and at any event.

6.10. The filter compares the names it is given, whatever they hold; `spec.md` section 16 states
what a procedure's name holds, and every such name is a pattern the filter reads.

## 7. The registry

_Metrics: `spec/metrics.json`._

7.1. A registry counts what its side declares, for a router given one; a router given none counts
nothing. A router takes it as its option, `metricsRegistry`, in its platform's case, which the
servers and the clients that build a router pass on. One registry given to two routers sums them.

7.2. A procedure is declared to the registry of the router it is declared on:

1. as its resolver is registered, to the server families; and, when its procedure notifies, as the
   side that notifies, to the notification families;
2. as a requester is made, through the router's `declareRequester`, in its platform's case, which
   gives back its series, to the client families;
3. as a notification is registered, on the side that hears, to the notification families.

The protocol's own procedure, `authenticate` of service 0 (`spec.md` 16.3), is declared by the router itself as
it is built, and counts against `maximumProcedures` as any other: to the server families by a server given a
verifier of access tokens, and to the client families by a client given the function that gives its own.

7.3. A registry keys a procedure by its address, its service id and its procedure id, whichever
families declare it, and holds one name for it: a declaration of an address it holds under the same
name takes the same series, and so does one of its service at another revision, which no label
carries (section 8.1), as Prometheus identifies a series by its name and its labels. A router
refuses first what `spec.md` 16.10 refuses. A side MUST refuse a declaration as it is made, never on
a call, as it refuses a resolver registered twice, for the first of these reasons that applies, in
their order:

| Reason                        | A declaration that names                                                       |
| ----------------------------- | ------------------------------------------------------------------------------ |
| `another name at its address` | an address the registry holds under another name, one by `spec.md` 16.6 or not |
| `its name at another address` | a name its service holds at another address, the two one by `spec.md` 16.6     |
| `past the ceiling`            | one procedure more than its families name at most (7.4)                        |

A declaration refused declares nothing. What a service declares as it is offered on a server is one
declaration: refused for one procedure, it declares none of them.

7.4. A side's client families name `maximumProcedures` procedures at most, its server families as
many, and its notification families as many: 1,000 by default, a whole number from 1 to
2,147,483,647, as `spec.md` 12.2 holds a count. A side MUST refuse one outside that range as the
registry is made, naming `maximumProcedures`, its range and the value. `_OTHER`'s series are its
router's, and count against none.

7.5. A registry holds every count before it counts, and a count makes none. As a procedure is
declared, it makes, in each family the procedure is declared to: its started count; its handled
count and a histogram, its buckets and its `_sum`, for each way section 9 lets its calls end; its
notifications sent, failed and heard; and its subscriptions dropped, for each code a family's exits
can end with and for a close. As it is given to a router, the registry makes that router's `_OTHER`
counts in its call families. The exposition writes every counter from 0, and the histogram of the
results. The histogram of any other end is written from its first count, whole. An alert that has to
see the first failure of a kind reads the handled counters.

7.6. The codes a family's exits can end with, by section 9's and section 10's tables:

| Series                                                                | Its codes                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a procedure's in the server families                                  | 15: `SERVICE_UNKNOWN`, `PROCEDURE_UNKNOWN`, `SESSION_REQUIRED`, `ACCESS_DENIED`, `PAYLOAD_TOO_LARGE`, `CAPACITY_EXCEEDED`, `CREDENTIAL_UNSUPPORTED`, `SUBSCRIPTION_UNSUPPORTED`, `CHUNK_INVALID`, `CREDIT_EXCEEDED`, `PAYLOAD_UNDECODABLE`, `TRANSFER_STALLED`, `PAYLOAD_INVALID`, `PROCEDURE_FAILED`, `application` |
| a procedure's in the client families, and `_OTHER`'s in both          | 25: `spec.md` section 8's 23, `application` and `_OTHER`, since a peer's answer, or a relay's, can carry any                                                                                                                                                                                                         |
| a procedure's in the notification families, as the side that notifies | 25, as a procedure's in the client families, since its application ends a subscription with the failure it chooses (`spec.md` 11.7, item 2)                                                                                                                                                                          |
| a procedure's in the notification families, as the side that hears    | 25, as a procedure's in the client families                                                                                                                                                                                                                                                                          |

A destination refused, a header that does not read and a relayed call are `_OTHER`'s, which is why
a procedure's server series take none of their codes. A route refused is `_OTHER`'s too, but for a
request its connection's transport does not take, which is its procedure's (8.3): its series take
`SERVICE_UNKNOWN` and `PROCEDURE_UNKNOWN` for it.

7.7. So a procedure writes 41 series in the server families before any call: 1 started; 19 handled,
its result, its 15 codes, `cancelled`, `closed` and `error`; and 21 in the histogram of its results,
19 buckets, its `_sum` and its `_count`. Each of the 18 other ways its calls can end adds 21 once a
call ended so: 419 at most. It writes 52 in the client families, 30 of them handled, `timeout`
besides and 25 codes, and 21 more for each of 29 ways: 661 at most. It writes 28 in the notification
families of the side that notifies, 2 sent and 26 dropped, its 25 codes and a close; and 27 in those
of the side that hears, 1 heard and 26 dropped, the same 26. `_OTHER` writes 51 series in the server
families of a registry given to a router and 52 in its client families, 639 and 661 at most.

7.8. An application declares families of its own to its registry, each a gauge or a counter, through
`declareGauge` and `declareCounter`, in its platform's case: a name, a help and the names of its
labels, none by default. The declaration gives back the family, under which the application hands
its samples (12.8). A registry holds a family once, whatever the routers it is given to. A side MUST
refuse a declaration as it is made, for the first of these reasons that applies, in their order:

| Reason                     | A family declared                                                                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `not a family name`        | by a name that is not an ASCII letter, then ASCII letters, digits and `_` alone                                                                |
| `a name kept`              | by a name that begins with `bead_` or `rpc_`, which are Bead's, or with `scrape_`, or by `up`, which Prometheus writes for each target         |
| `a suffix of another type` | as a counter, by a name that does not end in `_total`; or as a gauge, by one that ends in `_total`, `_sum`, `_count`, `_bucket` or `_created`  |
| `a name held`              | by the name of a family the registry holds, a `_total` at the end of either left aside                                                         |
| `no help`                  | with a help that is empty, or spaces and tabs alone                                                                                            |
| `not a label name`         | with a label whose name is not an ASCII letter or `_`, then ASCII letters, digits and `_` alone, or begins with `__`, or is `le` or `quantile` |
| `a label named twice`      | with two labels of one name                                                                                                                    |

A declaration refused declares nothing. The names a registry keeps are those Bead and Prometheus
write. The suffixes are those
[OpenMetrics 1.0](https://prometheus.io/docs/specs/om/open_metrics_spec/) gives the series of a
counter, a histogram and a summary, and its family names leave out a counter's `_total`. A gauge may
end in `_info`, `_gcount` or `_gsum`, which OpenMetrics gives to types that 0.0.4 has not. Names
compare case-sensitively.

7.9. A registry keeps no sample of an application's family, and bounds none: the application chooses
its labels' values and how many there are. Prometheus's `sample_limit` bounds them for a target, and
past it the scrape fails whole.

## 8. The families

_Metrics: `spec/metrics.json`._

8.1. A registry writes eleven families of its own. Two are OpenTelemetry's, its semantic
conventions for RPC, Stable at
[1.46.0](https://github.com/open-telemetry/semantic-conventions/blob/v1.46.0/docs/rpc/rpc-metrics.md):
`rpc.client.call.duration` and `rpc.server.call.duration`. Their names, their labels and their help
are what OpenTelemetry's
[Prometheus compatibility](https://github.com/open-telemetry/opentelemetry-specification/blob/v1.64.0/specification/compatibility/prometheus_and_openmetrics.md)
makes of the conventions' names, attributes and descriptions. Eight are counters of
Bead's own, since the conventions define none for RPC. They begin with `bead`, the value of
`rpc.system.name`, as the conventions name a system's own metrics, and their `rpc_method`, their
`error_type` and their `rpc_status_code` are the histograms'. The started counters follow gRPC's
[A66](https://github.com/grpc/proposal/blob/master/A66-otel-stats.md), and the `_handled_total`
families take the shape of grpc-ecosystem's
[`go-grpc-middleware`](https://github.com/grpc-ecosystem/go-grpc-middleware): a handled count is its
histogram's `_count`, written from 0. The notifications sent and heard part by role, as
OpenTelemetry's messaging conventions do, which are in Development at 1.46.0. A subscription dropped
counts once at each of its ends, in the family of its end's role, which its name says as the
conventions ask of a metric whose side is ambiguous. The histograms depart from the conventions in
two places. The conventions ask the client's for `server.address` where it is available, and a router
has none: it is given a transport, never an address. They also put `error.type` on every operation
that failed, and a result its requester cannot decode carries `rpc_status_code="OK"` and no
`error_type`, though its caller's call fails: a router counts a call as its answer comes, before its
requester decodes it (section 9.8). The last, `bead_exposition_samples_left_out`, is a gauge of the
exposition itself: the samples of an application's family it left out (12.9). Each family has its
type, the unit it counts, its labels and its help:

| Family                                    | Type      | Unit          | Labels                                                           | Help                                                                           |
| ----------------------------------------- | --------- | ------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `bead_client_call_handled_total`          | counter   | calls         | `rpc_method`, `error_type`, `rpc_status_code`                    | Each call this side made, as it ended, by its outcome.                         |
| `bead_client_call_started_total`          | counter   | calls         | `rpc_method`                                                     | Each call this side made, as its router took it.                               |
| `bead_client_subscriptions_dropped_total` | counter   | subscriptions | `rpc_method`, `error_type`, `rpc_status_code`                    | Each subscription this side opened, ended other than by its own cancel.        |
| `bead_exposition_samples_left_out`        | gauge     | samples       | `family`                                                         | Samples handed for a family that this exposition leaves out.                   |
| `bead_notifications_heard_total`          | counter   | notifications | `rpc_method`                                                     | Each notification heard under a subscription this side holds.                  |
| `bead_notifications_sent_total`           | counter   | notifications | `rpc_method`, `error_type`                                       | Each notification for one subscription, handed to its transport or not.        |
| `bead_server_call_handled_total`          | counter   | calls         | `rpc_method`, `error_type`, `rpc_status_code`                    | Each call this side answered, as it ended, by its outcome.                     |
| `bead_server_call_started_total`          | counter   | calls         | `rpc_method`                                                     | Each call this side answered, as its request opened it.                        |
| `bead_server_subscriptions_dropped_total` | counter   | subscriptions | `rpc_method`, `error_type`, `rpc_status_code`                    | Each subscription this side answered, ended other than by its client's cancel. |
| `rpc_client_call_duration_seconds`        | histogram | seconds       | `rpc_system_name`, `rpc_method`, `error_type`, `rpc_status_code` | Measures the duration of an outgoing Remote Procedure Call (RPC).              |
| `rpc_server_call_duration_seconds`        | histogram | seconds       | `rpc_system_name`, `rpc_method`, `error_type`, `rpc_status_code` | Measures the duration of an incoming Remote Procedure Call (RPC).              |

8.2. Client and server are a call's roles, as OpenTelemetry's span kinds are: a client family counts
the calls a side makes, its `tx`, and a server family those it answers, its `rx`, whatever the side.
A server's commands to a client count among its client calls, and a client's answers to them among
its server calls. A subscription is the request's that opened it: the side that hears made that
request, and the side that notifies answered it. No label says whether a call is a request or a
command: its role and its router's side do, a client's router making requests and answering
commands, a server's the reverse. One registry given to a client's router and to a server's sums the
two, under `_OTHER` and under a procedure whose definition names no kind (`spec.md` 16.11), declared
to both in one role.

8.3. `rpc_method` names a procedure whole, as `rpc.method` is a method's fully-qualified name: its
service's id, in decimal, a slash, then its name, `1/echo`. The id is what names a service on the
wire (`spec.md` 16.1), and no name holds a slash (`spec.md` 16.4). A registry holds no service's
name, so `1/echo` is what every query shows, and a dashboard that shows a name maps it from the id.
An id is one contract's: two applications can each have a service 1, so a query over several of them
groups by what tells their targets apart, `job`, as well as by `rpc_method`. A call the side has no
declaration for is `_OTHER`, as `rpc.method` is for a method its server does not recognize: a
request whose header does not read, a service or a procedure unknown, a request that names a
destination, a call made that carries no series. A call its connection's transport does not take
(`spec.md` 9.11) is its procedure's where its router declares it, as one past step 3 is (9.3), and
fails with the code it was answered: its series tells it from an absent procedure's, which no peer
can. A relay counts the calls it relays under its server families' `_OTHER`, and their leg B, which
carries none, as `_OTHER` in client families: toward a connection of the relay's own in its
registry, and through a router it calls in that router's. The notification families have no
`_OTHER`: a notification sent, heard or ended belongs to a procedure its side declared. No label is
ever a connection, a session, a call id, a destination or a credential.

8.4. A call ends by one `outcome`, and a `failure` with a `code`, by section 9's tables: a protocol
code by its name in `spec.md` section 8, `ACCESS_DENIED`; a code that section names none of,
`_OTHER`; a procedure's own failure, `application`. Its series says so with the conventions' two
attributes. `rpc_status_code` is how it ended, on every end and at either side. `error_type` repeats
it where the end is an error, and an error is not the same at the two roles, as the conventions have
it for gRPC, Connect and Dubbo:

| Outcome     | `rpc_status_code` | `error_type`, a call made | `error_type`, a call answered        |
| ----------- | ----------------- | ------------------------- | ------------------------------------ |
| `result`    | `OK`              |                           |                                      |
| `failure`   | its code          | its code                  | its code, where the side is at fault |
| `timeout`   | `timeout`         | `timeout`                 |                                      |
| `cancelled` | `cancelled`       | `cancelled`               |                                      |
| `closed`    | `closed`          | `closed`                  |                                      |
| `error`     | `error`           | `error`                   | `error`                              |

A call made is an error whenever it gave no result. A call answered is one where the side that
answered is at fault. On a procedure's own series that is `PROCEDURE_FAILED` and `error` alone: the
side holds the procedure, so any other refusal is of what its requester did or sent, of the
connection it came by, or of a bound. Under `_OTHER`, the side may also lack what it was asked for,
lose it, or pass on a code that `spec.md` section 8 does not name, which the conventions count as an
error for gRPC's `UNIMPLEMENTED`, `UNAVAILABLE` and `UNKNOWN`; the ten codes that are one there are
`LAYOUT_UNSUPPORTED`, `KIND_UNSUPPORTED`, `DESTINATION_UNKNOWN`, `DESTINATION_UNREACHABLE`,
`SERVICE_UNKNOWN`, `PROCEDURE_UNKNOWN`, `SUBSCRIPTION_UNSUPPORTED`, `PROCEDURE_FAILED`,
`DESTINATION_LOST` and `_OTHER`. `CAPACITY_EXCEEDED` is an error at neither, as the conventions
leave gRPC's `RESOURCE_EXHAUSTED` out of a server's errors.

A requester whose time passes sends a cancel (`spec.md` 9.9, 10.1), which says nothing of why. One
that hangs up closes its connection, as a request aborted at a gateway does (`transcoding.md` 9.1).
So a call its caller gave up on ends `cancelled` or `closed` at the side that answers, with no
`error_type`, where a gRPC server counts `DEADLINE_EXCEEDED`: a side too slow for its callers shows
in those two counts and in their durations, never in its errors. A `timeout` is a call made's alone.

`OK` is the conventions' word for a success, and no code's name. `application`, `timeout`,
`cancelled`, `closed` and `error` are statuses of the metrics' own, in lower case, so none is ever a
code's name either. A label left out is written nowhere, as Prometheus reads an empty one:
`error_type=""` selects what is no error, and `rpc_status_code="OK"` the results. `rpc_system_name`
is `bead` on each histogram's series, and on them alone.

8.5. What is under way is a started count less the handled counts of its role and its `rpc_method`,
whatever their labels besides. It is exact within each `rpc_method` at its reading: a registry reads
the counts of each `rpc_method` of a role once, how its calls ended before its started count, and
writes each of their lines from that one reading, so the difference never reads below 0, and a
histogram's `_count` is its handled count. Across series, a side that counts from several threads
reads each at its own instant, as Prometheus's client libraries collect. No gauge is kept besides.

## 9. The gates

_Metrics: `spec/metrics.json`._

9.1. A router counts every call at its gates:

| Gate                      | Where                                                                                                                                                                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A server call starts      | as its request opens its call, past steps 1 and 2 of `spec.md` 9.2, which answer nothing, open no call and are reported, not counted; timed from that request's arrival, so a credential's wait and a transfer's chunks fall within       |
| A server call ends        | as its answer is handed to its transport, a whole answer at its own hand-off, a result sent as a transfer at its last chunk's, or as it ends unanswered; timed to that instant                                                            |
| A client call starts      | as its router's `request` takes it, in the call's turn, once nothing makes it a programmer's error and its signal is not aborted; timed from there, so its wait for its connection to authenticate falls within (`spec.md` 13.14, item 2) |
| A client call ends        | as its router settles it: its answer come whole, a refusal of its router's, its time passed, its caller's cancel, its connection gone; timed to that instant                                                                              |
| A notification goes       | as it is handed to its transport for one subscription, at once or from its queue as a credit lets it go (`spec.md` 11.8, 11.9), or as it cannot be                                                                                        |
| A notification is heard   | as its router pairs it with a subscription it holds                                                                                                                                                                                       |
| A subscription is dropped | as its router ends it other than by its client's cancel, at each of its ends                                                                                                                                                              |

9.2. An answer, or a notification, handed to its transport and then refused by it keeps what was
counted at its hand-off, and the refusal is reported (`spec.md` 9.0).

9.3. A router takes a call it makes in this order: first what makes it a programmer's error, a
timeout or a payload's limit that does not hold, a credential no call presents (`spec.md` 13.4) and
one no header of its request holds (`spec.md` 4.4), a subscription its router does not hold, a
command that names no connection, and last a signal aborted by then, each refused and not counted: a
call cancelled before its turn starts nothing. Then the call starts; then every check that can
refuse it, each ending it in the turn it started. A call that waits for its connection to authenticate
(`spec.md` 13.14, item 2) is held to the calls that wait in that turn, and meets the checks left as it
goes. A request whose header does not read, answered at the gate (`spec.md` 9.6.2), starts and ends in one turn too, under `_OTHER`; so does a request past
the calls its connection has its side answer at once (`spec.md` 9.2, step 3), under its procedure's
series when its router declares it, `_OTHER`'s otherwise (7.3). A signal that aborts once its side
was disposed of leaves the call to that dispose, which ends it `closed`.

9.4. Each call a side answers ends as one of these, the sections `spec.md`'s:

| A call this side answers                                                                                                                                                                                                | `outcome`   | `code`                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------ |
| its result is handed to its transport, whole or by its last chunk (9.3, 12.5)                                                                                                                                           | `result`    |                                                                                                        |
| its call past those its connection has it answer at once, or past twice as many with those its resolvers outlive (9.2, step 3)                                                                                          | `failure`   | `CAPACITY_EXCEEDED`                                                                                    |
| its route is refused (9.2, steps 4 and 5)                                                                                                                                                                               | `failure`   | `DESTINATION_UNKNOWN`, `SERVICE_UNKNOWN`, `PROCEDURE_UNKNOWN`                                          |
| its credential is refused, or its verifier fails, or the token it authenticates its connection with is refused, or it would wait past the calls let wait for its issuer (9.2, step 6; 13.8, 13.9; 13.13, items 1 and 2) | `failure`   | `CREDENTIAL_UNSUPPORTED`, `SESSION_REQUIRED`, `ACCESS_DENIED`, `PROCEDURE_FAILED`, `CAPACITY_EXCEEDED` |
| its admission refuses it, or fails (9.2, step 6)                                                                                                                                                                        | `failure`   | the refusal's name, of the admission's block; `PROCEDURE_FAILED`                                       |
| its subscription cannot be carried back (9.2, step 7)                                                                                                                                                                   | `failure`   | `SUBSCRIPTION_UNSUPPORTED`                                                                             |
| its payload, or its transfer's total, past its limit, or a transfer its side takes none of (9.2, step 8; 12.3)                                                                                                          | `failure`   | `PAYLOAD_TOO_LARGE`                                                                                    |
| its transfer's opening refused: no byte of its payload, its whole total, or other than its sender places in it (12.3)                                                                                                   | `failure`   | `CHUNK_INVALID`                                                                                        |
| its transfer's opening past the transfers its connection receives at once, or past twice as many with those its resolvers outlive (12.3), or waiting for the budget past its bound (12.4)                               | `failure`   | `CAPACITY_EXCEEDED`                                                                                    |
| its request's transfer ended before its payload is whole: a chunk refused, a chunk that does not read, or nothing came (9.6.4, 12.6, 12.7)                                                                              | `failure`   | `CHUNK_INVALID`, `CREDIT_EXCEEDED`, `TRANSFER_STALLED`                                                 |
| its header does not read, and it is answered (9.6.2)                                                                                                                                                                    | `failure`   | `ENVELOPE_MALFORMED`, `LAYOUT_UNSUPPORTED`, `ENVELOPE_TOO_LARGE`                                       |
| a payload its procedure cannot read (9.5)                                                                                                                                                                               | `failure`   | `PAYLOAD_UNDECODABLE`                                                                                  |
| its payload reads and its procedure's rules refuse it (18.2)                                                                                                                                                            | `failure`   | `PAYLOAD_INVALID`                                                                                      |
| an error of its side's own before it answers: a resolver that fails, a codec that fails other than by its refusal, a rule that fails to judge, or a result it cannot send (9.0, 9.5, 12.1, 17.2, 18.2)                  | `failure`   | `PROCEDURE_FAILED`                                                                                     |
| a procedure's own failure, or a refusal of admission its resolver answers (9.5)                                                                                                                                         | `failure`   | `application`; the refusal's name                                                                      |
| its subscription's queue past its bounds before its answer (11.10)                                                                                                                                                      | `failure`   | `CAPACITY_EXCEEDED`                                                                                    |
| its result's transfer stalled, nothing coming for `transferInactivityTimeout` before its last chunk (12.7)                                                                                                              | `failure`   | `TRANSFER_STALLED`                                                                                     |
| a relayed call's answer: its destination's, passed on, or its relay's own (14.3, 14.5)                                                                                                                                  | as answered | as answered                                                                                            |
| its requester cancels it, its credential resolving or not, its transfer under way or not (10.2, 12.7)                                                                                                                   | `cancelled` |                                                                                                        |
| its connection closes, or the side is disposed (9.10, 12.10)                                                                                                                                                            | `closed`    |                                                                                                        |
| it ends with no answer handed to its transport, its handler failing and its answer as failed unable to go, and is reported (9.0)                                                                                        | `error`     |                                                                                                        |

9.5. A call whose result goes as a transfer ends at its last chunk: until then it can still end
`failure` `TRANSFER_STALLED`, `cancelled` or `closed`, and is counted so. A request that opens a
subscription and is refused in its own answer, its queue past its bounds before it, is that call's
`failure`, at both ends, never a subscription dropped.

9.6. Each call a side makes ends as one of these, the sections `spec.md`'s:

| A call this side makes                                                                                                                                                                                                                                                     | `outcome`   | `code`                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | --------------------------------- |
| it asks for `OPAQUE` and its side knows no session, or would present a default withdrawn, before it goes (13.4)                                                                                                                                                            | `failure`   | `SESSION_REQUIRED`                |
| it presents a credential its transport cannot carry, or would wait for an authentication its transport would carry in the clear, before it goes (13.4; 13.14, item 9)                                                                                                      | `failure`   | `DESTINATION_UNREACHABLE`         |
| no call id is free, or its calls waiting on the connection number `maximumAnsweringCalls`, before it goes (9.1)                                                                                                                                                            | `failure`   | `CAPACITY_EXCEEDED`               |
| its payload past its limit, a transfer its side sends none of, or one its header leaves no opening, past 1,020 bytes or without a byte within `chunkBytes` (12.1, 12.2, 12.3)                                                                                              | `failure`   | `PAYLOAD_TOO_LARGE`               |
| its value its rules refuse, before it goes, in the turn it started (18.2)                                                                                                                                                                                                  | `failure`   | `PAYLOAD_INVALID`                 |
| a result comes whole (9.7, 12.6), whether its requester decodes it or not                                                                                                                                                                                                  | `result`    |                                   |
| a failure comes (9.7), passed on by relays or not (7.5), to it or to the authentication it waits for (13.14, item 2)                                                                                                                                                       | `failure`   | its name, `application`, `_OTHER` |
| its router ends it once it went: an answer that does not read (9.6.3), its result's transfer refused or a chunk of it that does not read (9.6.4, 12.3, 12.4, 12.6)                                                                                                         | `failure`   | its name                          |
| its time passes (9.9), its transfer's inactivity (12.7, 12.8), or the 10 seconds of the authentication it waits for (13.14, item 6)                                                                                                                                        | `timeout`   |                                   |
| its caller cancels it (10.1)                                                                                                                                                                                                                                               | `cancelled` |                                   |
| its connection is not open as it starts — one its side no longer holds, or a client's transport closing, closed or reconnecting — or closes, or the side is disposed (9.10), as section 9.7 counts it                                                                      | `closed`    |                                   |
| anything else its router fails it with: a transport that refuses its request, a client's transport before its open, uninitialized or connecting, as section 9.7 counts it, or its access token's function that throws or gives what is no bearer token (13.14), among them | `error`     |                                   |

9.7. A call to a connection that is not open fails with the type a connection that closes fails it
with, and counts alike, `closed`: the two are one race with a close. A client's connection is not
open once its transport's state is a close's — closing, closed or reconnecting — however it came to
be so: a close, a connection lost, or a connect that started and failed, refused by its server or
ended as `spec.md` 15.15 ends one, which leaves its client closed. A dispose of its transport
leaves the transport closed too, whatever its state before it, one never connected among them
(`spec.md` 15.15). Before its open, its transport uninitialized or connecting, a client has no
close to race: its transport refuses the call by its ready state, and it counts `error`, as the
WebSocket API's `send()` throws an `InvalidStateError` in CONNECTING alone and leaves a connection
closing or closed, a failed one among them, to its close
([WHATWG WebSockets §3.1](https://websockets.spec.whatwg.org/#dom-websocket-send),
[§4](https://websockets.spec.whatwg.org/#feedback-from-the-protocol)). A connect refused before it
moves leaves the state as it was. A call made on a connection that closes fails and counts so too,
even when the signal it was given is that of a call the close ends: never as a cancel. Each side's
types are the support matrix's.

9.8. The metrics count what the wire carried, and the trace tells what the side made of it. A result
its requester cannot decode came as a result, and is counted so at both ends; the trace tells the
failure. A request that opens a subscription counts as a call by its answer; what follows it is the
notifications'. A failure whose code a procedure's server series take none of, which a resolver
registered on its router itself, not through a service manager, alone can answer, counts under
`PROCEDURE_FAILED`, the code a service manager answers in its place (`spec.md` 9.5), since a count
makes none (7.5).

## 10. Notifications

_Metrics: `spec/metrics.json`._

10.1. `bead_notifications_sent_total` counts at the side that notifies: `sent` for a notification
handed to its transport for one subscription, and `failed` for one that cannot be, too large for one
envelope (`spec.md` 12.1), a value that does not write (`spec.md` 17.2), counted for each
subscription it was for, its router disposed, a transport that throws as it is handed it, which is
reported. A notification sent carries no `error_type`, and one failed `error`, as a call its own
side fails.

10.2. `bead_notifications_heard_total` counts at the side that hears a notification its router pairs
with a subscription it holds, whether it decodes or not. One under no subscription is reported, and
one on a call id reserved dropped in silence (`spec.md` 11.7): neither is counted.

10.3. `bead_server_subscriptions_dropped_total` counts at the side that notifies, and
`bead_client_subscriptions_dropped_total` at the side that hears, each its own end of a
subscription, never from a service manager's `dropped` event. The `error_type` is the one section
8.4 gives the role: the status, whatever it is, at the side that hears; `PROCEDURE_FAILED` alone at
the side that notifies, on a series that is always a procedure's. That side judges no other code its
application ends one with, so an application says a fault of its own by `PROCEDURE_FAILED`:

| End                    | A subscription dropped                                                  | `rpc_status_code`                                |
| ---------------------- | ----------------------------------------------------------------------- | ------------------------------------------------ |
| the side that notifies | its queue past its bounds once it was answered (`spec.md` 11.10)        | `CAPACITY_EXCEEDED`                              |
| the side that notifies | its session ended (`spec.md` 13.6)                                      | `SESSION_REQUIRED`                               |
| the side that hears    | a failure on its call id once it was answered (`spec.md` 11.7, item 2)  | the failure's: its name, `application`, `_OTHER` |
| either                 | its connection closes, or the side is disposed (`spec.md` 11.7, item 3) | `closed`                                         |
| the side that notifies | a failure its application ends it with (`spec.md` 11.7, item 2)         | the failure's: its name, `application`, `_OTHER` |

10.4. A client's cancel (`spec.md` 11.7, item 1) drops nothing, at either end. A notification a
later one of the same key replaces in its queue (`spec.md` 11.9), or one its subscription's end
leaves queued, is neither sent nor failed: that is its pacing, or that end, which the dropped
subscriptions count.

## 11. Durations

_Metrics: `spec/metrics.json`._

11.1. A router reads its monotonic clock at a call's start gate and at its end gate, and observes
the difference in whole microseconds: the difference taken in nanoseconds, rounded to a whole one,
then its fraction of a microsecond dropped, so that a reading held as a binary fraction drops no
microsecond, and 0.3 ms less 0.2 ms reads 100 µs.

11.2. Every call that ends is observed once, whatever its outcome, under the labels of its end
(section 8.4). So a series' `_count` is the handled count of the same labels, and is its `+Inf`
bucket.

11.3. The buckets are the conventions' for a duration, 18 bounds and `+Inf`, 19 buckets, from 100 µs
to 60 s. A duration of _d_ µs falls in every bucket whose bound, in microseconds, is _d_ or more: an
integer comparison. Each bound is written as its `le`, OpenMetrics' canonical number for it, Go's
`%g` with a `.0` added when it holds no point and no exponent, the string Prometheus 3 stores
whatever a target writes. A side writes these constants from a table, formatting no number:

|  Bound, µs | `le`      |
| ---------: | --------- |
|        100 | `0.0001`  |
|        250 | `0.00025` |
|        500 | `0.0005`  |
|      1,000 | `0.001`   |
|      2,500 | `0.0025`  |
|      5,000 | `0.005`   |
|     10,000 | `0.01`    |
|     25,000 | `0.025`   |
|     50,000 | `0.05`    |
|    100,000 | `0.1`     |
|    250,000 | `0.25`    |
|    500,000 | `0.5`     |
|  1,000,000 | `1.0`     |
|  2,500,000 | `2.5`     |
|  5,000,000 | `5.0`     |
| 10,000,000 | `10.0`    |
| 30,000,000 | `30.0`    |
| 60,000,000 | `60.0`    |
|            | `+Inf`    |

11.4. A side reads its durations as finely as its platform's monotonic clock: in a browser, at the
coarsening W3C High Resolution Time sets, 100 µs or 5 µs, its `_sum` a multiple of it. The trace
keeps its whole milliseconds; its duration is the service manager's, the metrics' the router's.

## 12. The exposition

_Metrics: `spec/metrics.json`._

12.1. A registry's exposition, `exposition`, in its platform's form, writes it in
[the Prometheus text exposition format, version 0.0.4](https://prometheus.io/docs/instrumenting/exposition_formats/),
and gives its media type with it: `text/plain; version=0.0.4; charset=utf-8`.

12.2. It writes its families in the order of their names, each that holds a series as one group, its
`# HELP` line, then its `# TYPE` line, then its series; a family that holds none is not written.

12.3. Within a family, the series come by service id, then procedure id, `_OTHER` last; then by
their end: a result, or a notification sent, first; a failure by its code, by its number in
`spec.md` section 8, `application` and `_OTHER` last; then `timeout`, `cancelled`, `closed`, and an
`error`, or a notification failed, last. A histogram's series writes its buckets rising
to `+Inf`, then its `_sum`, then its `_count`. An application's samples come in the order they are
handed.

12.4. A series' labels come in the order `rpc_system_name`, `rpc_method`, `error_type`,
`rpc_status_code`, `le`, and an application's in the order its family declares them, each written
`name="value"`, a comma between, none around; a series with no label has no braces. A label's value
is written with `\`, `"` and line feed escaped as `\\`, `\"` and `\n`, and a help with `\` and line
feed escaped, as 0.0.4 escapes them; a lone surrogate in either is written U+FFFD, as `spec.md` 7.4
writes a detail.

12.5. A count, and a `_count`, is written in decimal; a `le` from 11.3's table; and a `_sum` from
its whole microseconds, held exactly past 2⁵³ µs, where a double stops being exact. A `_sum` is
written as its whole seconds, then, when microseconds remain, a point and their six digits less
their trailing zeros, never with an exponent: 10 µs `0.00001`, 2,500,000 µs `2.5`, 3,000,000 µs `3`.
An application's value is a double, written as ECMAScript's
[Number::toString](https://tc39.es/ecma262/#sec-numeric-types-number-tostring) writes it, so either
zero is `0`; one that is not finite is `NaN`, `+Inf` or `-Inf`.

12.6. A line holds no timestamp, and ends with a line feed, the last one too.

12.7. An application serves the text at a path of its own, its own families in it (12.8). The text
is a scrape target of its own beside another library's: 0.0.4 takes one `# TYPE` line a name, and
its lines as one group, and a library that follows the conventions writes
`rpc_client_call_duration_seconds` or `rpc_server_call_duration_seconds` from its first call, which
can come long after the application starts. One that knows nothing else writes either family into
its own 0.0.4 exposition can append the text to it instead. `rpc_system_name` tells the systems'
series apart in one query. A debugging point its application starts answers the same text to a tool
that holds its token (14.8). Bead opens no port.

12.8. An application hands its samples to the exposition it asks for, as readings: each a family it
declared and that family's samples, each sample a value, and a string for each of the family's
labels by the label's name. A sample that gives no labels has none. One pass over what the
application knows can give the readings of several families, which then agree with each other in the
text. A reading holds its samples as a list, made whole in that pass: a query or an iterator would
read the application's state again as the text is written. The families are written with Bead's, by
12.2; two readings of one family are one group. An exposition handed no reading writes Bead's
families alone. A side MUST refuse a reading of a family its registry did not declare, and that
exposition writes nothing.

12.9. An exposition leaves out a sample, and no other sample with it, for any of these:

1. its labels are not its family's, each once and no other, or the value of one is no string;
2. the sample has no value that is a number, or is a counter's and has NaN or a value under 0;
3. a sample written before it for the same family has the same value for each label, as 12.4 writes
   them.

`bead_exposition_samples_left_out` writes how many it left out of each family handed, by the
families' names, in their order: 0 where it left out none, so a family that has no series there was
not handed.

## 13. The trace of parcels

13.1. A participant (`spec.md` 15.16) tells its parcels, its link's transitions, its names and its
reports to whoever listens to its `debug` event, as a `ParticipantDebugEvent`, and `isDebugging`
says whether anyone listens, each in its platform's form. The events have the same fields on every
side, each in its platform's case. There is no snapshot event: the state at the start of a watch is
read by pull, never fabricated as a transition, as Redux DevTools' store initialization is no
application action.

13.2. A `parcel` event tells one parcel, or one message that is no parcel. Its `direction` is `tx`
at the attempt, as the participant hands it to its adapter, or `rx` once the participant judges it.
Its `topic` is the list of logical topic tokens (`spec.md` 15.16); its `bytes` is the payload
length. When the prefix reads, it gives `layout`, `kind` (`spec.md` 15.17's name, or `advisory` and
its byte), `flags`, `sequence` and `opener`, the opener's half in hexadecimal. The body gives only
its kind's fields: OPEN and ACCEPT `id`, `incarnation` in hexadecimal, `bound`, `secure`; REFUSE
`status`; DATA `carriedBytes`, `more`, `hasCredential`; PONG `answers`; CLOSE `code`; GONE `id` and
`incarnation`. `carriedBytes` comes from lengths, never a copy; `hasCredential` is the flag alone,
and the trace never decodes the credential.

13.3. A parcel of a connection the participant holds names `connection`, its ordinal, never reused.
`connectionHandle` is the handle the server's transport draws at the third leg (`spec.md` 15.18,
0025), from then on; `server` on a client's transport. Before the third leg a server's handle is
absent. An event names no connection the participant does not hold. On a server the handle joins its
envelopes (5.1). On a client, two connections over one participant are told apart by the ordinal
alone: a client's envelope trace knows no participant ordinal, and the join is by time.

13.4. An `rx` event gives its `verdict`: `taken`; `copy`, below the sequence awaited (`spec.md`
15.19); `loss`, with `awaited` and `came` (`spec.md` 15.19); `pair-not-held` (`spec.md` 15.21);
`retained` (`spec.md` 15.23); `off-topic`, of no inbox or departure held, nor of a name a server's
transport of the participant has; `no-parcel`; `does-not-read` (`spec.md` 15.17); or `advisory`,
skipped (`spec.md` 15.17). A `retained`, `off-topic` or `no-parcel` event gives no prefix fields: its
judgment precedes a prefix's reading.
An incoming message is told once, with its judgment, never as a preliminary reading and another
event after it.

13.5. A `link` event tells a transition once complete: `state` is `up`, as `spec.md` 15.21 defines
it, `down`, `taken-over` (0041) or `stopped`. It names its `incarnation`, the one drawn as its link
started, whether that link told `up` or not, and on a `down`, `taken-over` or `stopped` the ordinals
of the connections it ends, `ended`, read as it is called. Its names are cleared and those
connections dropped first. Before it, and once its CLOSEs were handed, a stop has told one `names`
event for each held name its broker or its adapter let go, unless it heard its link lost before
telling that name, and its `stopped` clears each name it told nothing of (`spec.md` 15.21, 15.24). A
server's transport that stops tells no `link` event of its own. Once its CLOSEs were handed, it
tells one `names` event for each held name its broker or its adapter let go, unless its participant
heard the link that asked it lost (`spec.md` 15.21). A name two stops let go together is told once.
A loss
heard as the link connects, before its `up` (`spec.md` 15.21), tells nothing. A takeover heard then
tells `taken-over`, unless a stop is under way: that stop tells `stopped`. A takeover tells no later
transition until the application starts the participant again. A stop tells none after its `stopped`
until the participant's next link starts; a reconnection that stop ends is reported (13.6) before
its `stopped`; a link the stop met as it connected is never told `up`, a
stop after a stop with no link started between tells nothing, and a dispose tells none after it. A
`names` event gives `name`, `isHeld` and `group` when any. It tells a name held or let go only when
its adapter says so: once its broker acknowledged it, or at once where its adapter holds or lets it
go at once (`spec.md` 15.24, 15.33, 15.34). A name held as the link connects is told as that link
tells `up`, just before it, in the order its broker acknowledged them: a link lost, taken over or
stopped before its `up` tells none of its names, and a name let go before it is told nothing. A
server's start that links its participant asks its names once that link tells `up` (`spec.md`
15.21), so each is told after that `up`, as its broker acknowledges it; one whose link was lost
before its broker answered is told as the next link tells `up`, just before it. A
listener that comes as the link connects hears, just before its `up`, every name held as that link
connects, those its broker acknowledged before the listener came among them, and no let-go of a name
it was not told held. Read by pull (13.8), the names held include it from its broker's
acknowledgement. It is never told on a refusal, nor on an answer from a link its participant heard
lost, whenever that answer comes. A name is told let go only once it was told held, and a
subscription asked again of a name held tells nothing. A name let go while its subscription awaits
its answer is never held, and neither transition is told of it. If that let-go fails, at a server's
transport's stop or at `maximumConnections`, and its adapter says the subscription held, the name is
told held once, as the later of the two answers comes and after that failure's report (`spec.md`
15.21). It covers a name let go at `maximumConnections` while its participant stays linked, and
taken again below it
(`spec.md` 15.18), and each name a stop lets go, as said above (`spec.md` 15.21).

13.6. A `report` event tells what the participant or one of its transports reports through its error
event while watched, in its own words, `report` (`spec.md` 15.1, 15.19 to 15.23). It names the
connection's ordinal and handle when it has one. A debug listener's own error is reported through
the participant's error event and never told back as a `report`: it cannot feed itself.

13.7. No event carries a DATA's carried bytes or a copy or hash of them, its credential, the
acceptor's half of any connection, an adapter's options, a password, a certificate, an MQTT CONNECT
or an AMQP authentication field. Under 0038 the pair is the connection's capability: `spec.md` 15.22
guards who subscribes an inbox, not who publishes to one. The opener's half stays: every member
serving the name reads it in OPEN. Ids, topics and incarnations stay; a GONE is published by its
participant's will alone, guarded by its authenticated id (`spec.md` 15.22).

13.8. Levels are read by pull, each in its platform's form: `gauges`, with their bounds,
`incarnation`, `isLinked`, the inbox and the names held. A participant's gauges give the connections
it holds, half-open ones apart; parts held against `heldBytesBudget`, and the largest one connection
holds against `maximumEnvelopePartsBytes`; bytes unsent against the sum of its connections'
`maximumUnsentBytes`, and the most one connection holds against that connection's, the smallest
among connections tied; and departures, the peers whose departure its broker holds a subscription to
(`spec.md` 15.20, 15.21, 15.23). A server's transport counts an OPEN it holds before its
participant's `up` among its own half-open connections (`spec.md` 15.18).
Transitions are pushed: a pull can miss a down and an up, or a name let go and held again, between
two reads. A pull costs nothing while nobody reads.

13.9. While nobody listens, one check a parcel is the whole cost: no event is built, no clock read,
no byte copied or decoded for the trace, and no topic joined. Each event is told synchronously at
its site within a guard, in the participant's own turn, one at a time, as an envelope is told in its
router's, so ordered per participant. A listener's error is reported through the participant's
`error` event, and the listeners after it are still called. What a listener of that `error` event
throws is dropped (`spec.md` 15.1). The participant goes on as if nobody listens. A listener
filters what it receives, as 0013's call listener does; there is no per-kind selection at the
source.

13.10. Twin tests hold each event and verdict, a takeover and no later transition, a link lost with
the ordinals it ends and restored as another incarnation, a server's start that links its
participant, its names told after that link's `up`, the names held as the link connects told
just before its `up`, in the order its broker acknowledged them, reversed from the order asked, the
pull reading each from its acknowledgement, a listener that came meanwhile hearing them all, none
told of a link lost before its `up` and a name let go before it told nothing, a reconnection a stop
ends reported before its `stopped`, each name a stop lets go told once after
its CLOSEs and before its `stopped`, each name a server transport's stop lets go told once after its
CLOSEs while its participant stays linked, a name two stops let go told once, nothing told of a name
let go once its link was lost, the answer coming before or after the next link is up, or before it
was held, at a stop or at `maximumConnections`, a name whose let-go its broker refuses kept held and
told held once, after the report, where its subscription was under way, a name let go at
`maximumConnections` while its participant stays linked and told held again below it, the acceptor's
half absent from every event, a throwing
listener reported while the
participant goes on, and no clock reading or trace construction while unwatched. Where the platform counts a thread's allocations, that count around a
parcel taken and one sent pins what they allocate while nobody listens and shows no additional trace
allocation; elsewhere this part is held by inspection, a row of the support matrix. Like sections 4
and 5, this section has no conformance file.

## 14. The debugging point

_Debug records: `spec/debug-records.json`._

14.1. An application MAY show its process to a tool, DevTools say, by a debugging point: a server of
Bead's of its own, which it starts at the address and the port it gives, and which offers one
service (14.7). A side starts none unasked, and writes nothing of a point's token anywhere. While no
tool watches, a point attaches no listener, so section 3 holds.

14.2. A point has the sources its application registers: each a server, a client or a participant of
the process. A source takes the next number from 1, never given again, and names its `side`,
`server`, `client` or `participant`, and a `name` its application gives it. One withdrawn is told no
more.

14.3. What a source tells a tool is a record, a JSON object in its canonical form (`spec.md` 17.7),
a member that has no value left out. An instant is in milliseconds since the epoch, a duration in
milliseconds, and an id a number.

| Its `kind`    | What it tells                      | Its members beside `kind` and `source`                                                                                                                                                                                                                                                                                                                           |
| ------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `call`        | a step of a call (4.1)             | `callId`, `connectionHandle`, `direction`, `type`, `serviceId`, `serviceRevision`, `procedureId`, `procedureName`, `startedAt`, `duration`, `timeout`, `closeOnTimeout`, `destinationId`, `error`                                                                                                                                                                |
| `envelope`    | an envelope (5.1)                  | `at`, `connectionHandle`, `direction`, `header`                                                                                                                                                                                                                                                                                                                  |
| `connection`  | a connection opened or closed      | `at`, `connectionHandle`, `isOpen`                                                                                                                                                                                                                                                                                                                               |
| `participant` | a participant's event (section 13) | `at` and section 13's fields: `event`, `direction`, `topic`, `bytes`, `layout`, `parcelKind`, `flags`, `sequence`, `opener`, `connection`, `connectionHandle`, `id`, `incarnation`, `bound`, `secure`, `status`, `carriedBytes`, `more`, `hasCredential`, `answers`, `code`, `verdict`, `awaited`, `came`, `state`, `ended`, `name`, `isHeld`, `group`, `report` |

14.4. A call's `timeout` is `"never"` for a call that waits without end. Its `error` is an object: a
failure's `code`, its `scope` by its number and its `detail`, left out when empty; any other error's
`message`. Beside its message, the step that ends a call its side made with no answer (9.6) has its
`outcome`: `timeout`, `cancelled` or `closed`. That detail, that message, a participant's `report` and
its `topic`, a byte counted between two levels, are cut at 1,024 bytes, and a lone surrogate in any
text is written U+FFFD, as `spec.md` 7.4 writes a detail. A record holds no payload. An error's
message is the application's own text, and a connection's handle can hold its peer's address: a tool
that holds the token reads both.

14.5. An envelope's `header` holds its `kind` by its number, `callId`, `serviceId`,
`procedureId`, `destinationId`, `opensSubscription` and `paced`, each when it is true, `total`,
`offset`, `isLast`, `creditEnd`, and `credentialScheme`, its credential's scheme by its number, never
its credential.

14.6. A `connection` record says that a source's connection opened, `isOpen` true, or closed: a
server's, by its handle; a client's own, `server`, told as it closes or is replaced by a
reconnection. A call, a subscription or a transfer of a connection told closed is over, whether or
not a step says so (4.2). Such a step, a client's failure or a resolver's late answer, comes before
that record or after it, and belongs to the call the close ended. A side hears a close as its
transport does, and a message in its router's turn: the envelopes and the steps of a call that came
just before the close, its first ones among them, can come after the record too.

14.7. The service has the id 65535, the revision 1 and the name `debugging`. Its procedures are
admitted in a session alone, which its client opens by `authenticate` (`spec.md` 13.13), and carry
JSON both ways:

| Id  | Name         | Request          | Result                                               |
| --- | ------------ | ---------------- | ---------------------------------------------------- |
| 1   | `pull`       | `{}`             | `dropped`, `protocol`, `records`, `sources`, `watch` |
| 2   | `exposition` | `{"source": id}` | `text`                                               |

`protocol` is 1: a change a tool of protocol 1 would misread moves it. Each of `sources` holds its
`id`, its `side` and its `name`.

14.8. An `exposition` is the text of the source's registry (section 12), or what the application gives
in its place, and null for a source that has none.

14.9. A connection's first `pull` starts its watch, which listens to every source, one registered
later among them. Each `pull` after it gives what the watch holds, in the order it was told and
1,000 records at most, and lets go of what it gives: the rest waits for the next. A watch holds 5,000
records at most and drops the ones that come past them, which `dropped` counts. A record that cannot
be made is dropped and counted.

14.10. A watch that no `pull` reads for 10 seconds ends: it stops listening and lets go of what it
holds. A process stopped for longer, in a debugger say, reads the `pull` that waits before it ends a
watch. The connection's next `pull` starts another, whose `watch`, a number the point never gives
twice, tells the tool that records are missing between the two. A point holds 4 watches at most, and
answers a `pull` that would start a fifth with the service's failure 1, `TOO_MANY_WATCHES`.

14.11. A point's application gives its token, of 32 visible ASCII characters at least, in the
grammar of `spec.md` 13.13. A side MUST refuse to make a point without one, whatever address it
listens on. It compares the token a client presents in a time that says nothing of it, and the
session it opens lasts a day. A point takes the origin of the DevTools extension its store serves,
`chrome-extension://pdlhlgpjgmcckfahnhmankffnpjkgplc`, beside those its application names (`spec.md`
15.12).

14.12. A listener of a point copies what a record holds and no payload. The JSON is written as the
`pull` is answered, outside the step or the envelope it tells.
