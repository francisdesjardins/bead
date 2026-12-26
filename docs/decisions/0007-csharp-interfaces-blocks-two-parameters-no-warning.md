# 0007 — The C# side composes interfaces, writes every body as a block, takes two parameters and an options record, and builds without a warning

- **Status**: accepted
- **Scope**: the C# side, `implementations/dotnet`, and its rendering, with the TypeScript side's,
  of the public surface [0047](0047-every-side-shows-one-public-surface.md) shapes; its layout and its modules are its
  [README](../../implementations/dotnet/README.md)'s

## Context

The C# side shares one surface with every other, almost name for name
([0047](0047-every-side-shows-one-public-surface.md)), and one house style with the TypeScript
side, which says things C# cannot say the way JavaScript does: functions bound to constants rather
than classes, a block for every body, two parameters and an options object, frozen tables rather than enums. .NET has conventions of
its own, and analyzers that hold them. Taking .NET's defaults alone, with expression bodies, base
classes and positional optional parameters, makes the two sides read as two designs; carrying
JavaScript's idioms over word for word fights the platform at every line.

The two runtimes also run code differently. JavaScript runs one turn at a time, so what a router
does in one turn happens with nothing between; .NET runs tasks on a pool of threads. Locks around
the router's state are safe, but let the order of what runs differ from JavaScript's; an actor per
connection is another shape again.

## Decision

**Interfaces and composition.** There is no base class of Bead's own: a type implements interfaces
and holds what it composes. Every class and record of `src/` and `interop/` is sealed or static. A
type inherits only where .NET leaves no other way: an exception from `Exception`, the router's
`SerialScheduler` from `TaskScheduler`, and in a test, a stand-in from the platform type it
replaces. Factories are static methods, and what they give is a record or a sealed class.

**Every body is a block**: a method's, a constructor's, an operator's, a local function's, a
property's, an accessor's, an indexer's and a lambda's, never an expression body, as
`arrow-body-style` asks of the TypeScript side; and a block for every branch, as `curly` asks. One
file-scoped namespace a file, `using` directives outside it with `System` first and none unused;
private fields in `_camelCase`, constants and static readonly fields in PascalCase. `.editorconfig`
states them, its rules at `warning`, and the build holds them (`EnforceCodeStyleInBuild`).

**At most two parameters, then the options.** A function takes at most two parameters, and after
them at most one options record, always last:
`FindIn(haystack, needle, new FindOptions { FromIndex = 10 })`, as the TypeScript side writes
`findIn(haystack, needle, { fromIndex: 10 })`, where a required member is one without `?`, its
options parameter then without `?` or a default, and one required in some instantiations alone a
conditional parameter type, as `ConnectParameters` is. The count is Deno's, and Bead holds it
for every function, not only the public ones; inside a side a tuple counts as one parameter, and on
the surface none is taken or given ([0047](0047-every-side-shows-one-public-surface.md)). The tuples
of three elements or more a function takes, its parameters' own types alone read, are counted
against a pin that may only fall, so a site leaves the count by a record of the call and none joins
it ([0006](0006-a-rule-has-its-gate.md)). The options record is a sealed record of `init`
properties, its name ending in `Options`; a setting the record cannot be built without is
`required`, at most two of them and never the call's operand, the record then a required parameter,
as a connect's `Host` and `Port` make it;
with none, the record is optional,
`TOptions? options = null`, or an overload without it where a platform rule asks for one (CA1032's
exception constructors) or where a member is required in some instantiations alone (a service with
no hook); a callback's options, which Bead hands, are always given
([0047](0047-every-side-shows-one-public-surface.md)). An optional parameter goes in the options; one
alone may stay positional where no second could come, as `Fail(failure, string detail = "")`. A
third essential thing is a design to revisit — a record of the call, `…Request`, as `RouterRequest`
and `NotifyRequest` are, or a type that holds two of the things — and never a third positional parameter. A `CancellationToken` goes in the options record
whenever the function takes one, as `RequestOptions.CancellationToken` does and the TypeScript
side's `signal` is; it is positional only as one of the two essentials, as in
`SessionOf(request, signal)`. An event carries at most two values, and a listener takes what its
event carries: a change is one record of it, `SessionChange`, its session, its new value and its
old, as the Web's `StorageEvent` carries a change whole, and on the TypeScript side a transport
server's connection is one record of what its platform opened it with,
`ITransportServerConnection`, its socket and its request, then its handle. A record of more than two
members is a record of `init` properties, built by name as an object is on the TypeScript side. A parameter that is a union on the TypeScript side, as a debug
filter given as it is, as its spec, or by a function that gives either, is an overload for each. A
signature .NET imposes, an override's or a platform interface's, takes what it takes.

**Every warning is an error, and the analyzers run at `latest-recommended`.**
`Directory.Build.props` holds every project to `net10.0`, the latest language version, nullable
references, implicit usings, `AnalysisLevel` at `latest-recommended`, the code style enforced in the
build, a documentation file, and `TreatWarningsAsErrors`, which makes NuGetAudit's warning on a
package under a known advisory an error ([0006](0006-a-rule-has-its-gate.md)). **Every public
member has its doc comment**: the build fails on one that has none (CS1591). A test project is
exempt, and so are underscores in a test's name (CA1707): a test says what it shows by its name.
An analyzer is
overruled only on the member it would wrongly refuse, with its reason where it stands: CA1711, on
`EnvelopeFlags`, the flags as the spec names them, and CA1716, on `IServerTransport.Error`, the
error as every side names it ([0003](0003-one-word-one-meaning.md)), and CA1720, on
`JsonFormException.Pointer` and `RequestPlace.Pointer`, a problem's pointer as RFC 9457 names it;
in the tests, CA5350, on the
SHA-1 of a WebSocket's handshake, which RFC 6455 names and on which nothing secret rests, and
VSTHRD103, on one relay test whose `Cancel` must run its callbacks before the call settles, which
`CancelAsync` would run later. **No `async void`**: the threading analyzers'
VSTHRD100 and VSTHRD101 fail the build on one, an `async` lambda given to an event among them,
whose exception ends the process; their rules that read this side's design as a fault — a result
read once its task completed, a task posted to the router's scheduler, an `Async` suffix — are
off, each with its reason, in `.editorconfig`.

**No null-forgiving operator in `src`.** `value!` turns off the compiler's check of a null where it
stands, as `unwrap` would on the Rust side, whose clippy table denies it. A value that is there has a
type that says so: a field set in the constructor, a record for each case, a pattern that binds what
it checks. Where no type can say it, for a platform's annotation or a state the code around it rules
out, the code throws an `UnreachableException`. `Bead.Analyzers`, an analyzer each project of `src` builds under, reports the
operator as BEAD001, which fails the build. The tests may use it.

**One solution, `Bead.slnx`**, laid out as the C# side's
[README](../../implementations/dotnet/README.md) says: a transport that needs a framework has a
project of its own, and each transport server over HTTP or a WebSocket is a Kestrel application of
its own, one port for both coming from a proxy in front, never from a server they share.

**A router runs on one serial scheduler, as JavaScript runs on one thread.** What a router holds is
touched from its scheduler alone, one task at a time, and a task that awaits comes back to it, so
what a router does in one turn of JavaScript happens in C# without another task between: no lock,
and the same order. Its public methods post to it from any thread. Resolvers run on the thread pool,
and a call's signal is cancelled there too, so no resolver runs on the scheduler, nor a signal's
listener; only a test runs them on the router's own scheduler, to know when everything settled. An
event a router raises, an error or a trace, runs on it, as a listener runs in JavaScript's turn, and
what that listener hands its router is posted behind that turn, never taken within it (spec 9.0). A
notification's callbacks run on a serial scheduler of their own, in the order the notifications
came, as they run in JavaScript's turn; a test holds it. A resolver that blocks its thread stalls no
other call. A router that lets go of what waits on a connection cancels its calls' signals before it
rejects what it asked, so the order is the one a synchronous abort gives in JavaScript: a resolver
waiting on a call of its own, a relay's leg B, hears its caller gone before its call's end.

**The surface maps term for term.** A promise is a `Task`, an `AbortSignal` a `CancellationToken`,
`Symbol.asyncDispose` an `IAsyncDisposable`, a frozen table an `enum`, a `WeakMap` a
`ConditionalWeakTable`. A union is an interface its sealed records implement: `IEnvelopeHeader`, and
a record per kind. A value or the failure that refuses it, a transfer opened or refused, is a tuple
of the two inside the side, the one given and the other none, and on its surface a record
([0047](0047-every-side-shows-one-public-surface.md)); an outcome that may be a refusal says so among its own
values, as `ChunkOutcome.Refused` does. A send on a connection not open throws a
`DisconnectException`; an error's `cause` is its `InnerException`; a programmer's error is .NET's
own exception, by [0047](0047-every-side-shows-one-public-surface.md)'s table, an
`ObjectDisposedException`'s message the side's own words (the Framework Design Guidelines' Dispose
pattern); and a failure is a `FailureException`. Data alike, which the TypeScript side compares by
their structure, is the data's own `Equals`, or the comparer `SessionManagerOptions.DataComparer`
names. A field that may be absent, `null` or a value, as a header's credential, is a nullable
`Credential`, a record of its `CredentialScheme` and what that scheme holds — an `OPAQUE` one's
`SessionToken`, a `JWT`'s token, a scheme to come's bytes — where the TypeScript side's is a union
of its schemes; both name the field `credential`, `Credential`, on a request and on an answer alike
([0010](0010-a-request-presents-a-credential-of-a-scheme.md)). A TypeScript union an option carries
is one member, a sealed record holding one of its arms, as `Credential` holds its scheme's and
`TransportClientReconnectOptions.Delay`, a `TransportClientReconnectDelay`, a wait or a
`TransportClientReconnectDelayResolver` ([0047](0047-every-side-shows-one-public-surface.md)), and
as a WebSocket connect's `Credential`, a `CredentialSource`, holds a credential or what gives it at
each attempt
([0032](0032-a-websocket-upgrade-from-no-page-carries-its-credential-beside-every-envelope.md)). A
broker adapter's password, given or asked at each link's start, is two members of one name on every
side, `Password` and `PasswordProvider`
([0040](0040-a-brokers-adapter-offers-bytes-at-topics-and-bead-keeps-its-own-credit-credential-and-heartbeat.md)).
**A type is built by its constructor; a factory converts or derives.** That is the Framework Design
Guidelines' "Do prefer constructors over Factories" and "Do use a Factory for conversion style
operations". So a union record of a TypeScript option is built by a constructor for each arm, as
`TransportClientReconnectDelay` is, where its arms' parameters tell them apart; where they do not,
each arm is a factory named after it, the guidelines' "individually named Factory", as
`Credential.Opaque`, `Credential.Jwt` and `Credential.Elsewhere` are, and the arm a scheme names,
`Credential.Of(scheme, bytes)`, the credential of what it is given, never a `To…`, .NET's word for a
conversion. A record of `init` properties is built by its initializer, as an object is on the
TypeScript side, `new Gauges { Counts = …, ConnectionHandles = … }`; a helper that freezes or merges
what it is given stays internal. A TypeScript function `nounOf` is C#'s `Noun.Of`, or `NounOf`
on a static class that holds several, and Rust's `noun_of`: `Violations.Of`, `HttpPath.Of`,
`rendered: of`; on the static class of its nouns it is `Nouns.Of`, `PayloadCodecs.Of` and
`Validators.Of`. Where it makes a `Noun` the Rust side holds as a type of its own, it is that
type's `new`, as `protoCodecOf` and `ProtoCodecs.Of` are `ProtoCodec::new`, `rendered: new`. A
TypeScript function `verbNoun` is C#'s `Noun.Verb`, the static class of the noun holding the verb,
and Rust's `verb_noun`: `matchesPattern`, `Pattern.Matches` and `matches_pattern`;
`checkProtoRecords`, `ProtoRecords.Check` and `check_proto_records`, `rendered: verb`. A name is
one name on every side, in each language's case, but where .NET names otherwise: a `[Flags]` enum
is plural, `EnvelopeFlags`, and the HTTP client is `BeadHttpClient`, as .NET's own is
`HttpClient`, `rendered: platform`: a C# name takes `Bead` before the name of the .NET type it
would otherwise repeat, each such type listed in `tools/check-names.mjs`. A set of flags an
implementer declares, which the wire does not carry, is a `[Flags]` enum, its name plural, on the
C# side, an object of optional booleans on the TypeScript side, the Web's dictionary of supported
features, as W3C Media Capture's `MediaTrackSupportedConstraints` is, and a bit set of associated
constants on the Rust side, as `BrokerCapabilities` is; a set the wire carries is a frozen object
of its bits on the TypeScript side, as `EnvelopeFlag` is, `rendered: flags`. A TypeScript `…Error`
is C#'s `…Exception`, `rendered: error`. A TypeScript constant `HOLDER_NAME` is C#'s
`Holder.Name`, a constant in PascalCase, `rendered: constant`. A static class of constants alone is
one table where the other sides hold one, a frozen object or a Rust constant, as `LimitDefaults` is
`LIMIT_DEFAULTS`. Where they hold its members apart, the members are their constants, as
`GeneratedCode.SupportsVersion11` is `GENERATED_CODE_SUPPORTS_VERSION_11`. A table is one or the
other, never both. A TypeScript interface that an object meets by its shape, which the other sides
hold as a type of their own, is named `I…Like`: `IServerTransportLike` is C#'s `IServerTransport`,
`rendered: like`. Where every side writes the word, as
`INotificationLike`, `NotificationLike`, it is the concept's own. `tools/names.tsv` holds each
public name's rendering ([0047](0047-every-side-shows-one-public-surface.md)). A time in milliseconds is a
`TimeSpan`, and the clock a layer takes and exposes, the TypeScript side's `IClock`, is a
`TimeProvider`, named `Clock` ([0011](0011-every-side-takes-its-time-from-a-clock-it-is-given.md)),
so a test moves it itself. A synchronous question of a router's state is a `Task`, since the state
is on the router's scheduler. A callable that carries members, a requester or a notification, is a
delegate or an interface: a request is made in three calls, as on the TypeScript side,
`GetRequest(procedure, dependencies)(payload)(options)`, and a notification registers with
`Register(payload, callback)(options)`. A callable is a `Func` or an `Action` where they say the
whole call, as the guidelines prefer, and a delegate of its own where they cannot, as
`Notifier<TNotification>` is, whose options are optional, which a `Func` cannot say.

**Where a platform's default would make the sides differ, the C# side sets the shared behaviour**:
no body limit of Kestrel's, so a body past the limit is the marked 413 and one past the budget the
marked 503; a refusal of HTTP/1 whose body it does not read says `connection: close`;
`x-forwarded-for` is read by one rule of its own
([0030](0030-a-server-believes-x-forwarded-for-from-the-proxies-it-names-and-counts.md)).

**The gate is two commands, from `implementations/dotnet`**:
`dotnet format Bead.slnx --verify-no-changes`, then `dotnet test --solution Bead.slnx`, which
builds, and fails a run where no test ran. CI's `dotnet` job runs both, the tests under coverage
held to the side's floor, then the interop ([0006](0006-a-rule-has-its-gate.md)).

A client's `Connect` is an extension on `IClient<IClientTransport<TConnectOptions>>`. This
lets the extension require a transport that takes those options, since a method on
`Client<TTransport>` cannot constrain the class's type parameter.

## Consequences

- **The options rule, the parameter count and the events have their gate in the build.**
  `Bead.Transport.Http.Tests/SurfaceTests` reads, over the eight built `src` assemblies, three facts
  the compiler writes into them — `RequiredMemberAttribute`, the `IsExternalInit` modifier and
  `HasDefaultValue` — and holds every public options record a sealed record of `init` properties,
  taken required exactly when one of its members is `required`, a callback's argument and an
  overload's optional form apart, with two required members at most
  ([0047](0047-every-side-shows-one-public-surface.md)). Its
  `Takes_two_parameters_at_most_then_one_options_record_last` holds each public or protected method,
  constructor, a positional record's primary one among them, and delegate's `Invoke` to at most two
  parameters that are not an options record, then at most one options record, and nothing after
  it; a member the compiler writes for a record, `Deconstruct`, `Equals` and its operators, is read
  by its record's constructor. No function is excepted. Its
  `Holds_every_public_event_to_two_values_at_most` reads each public event's delegate. The
  reflection the round below refused counted every function; this one reads the public surface and
  what the compiler marks, and runs in seconds. The public
  surface is pinned, members included, by PublicApiAnalyzers: each `src` project's
  `PublicAPI.Shipped.txt` and `PublicAPI.Unshipped.txt`, under RS0016 and RS0017, which
  `tools/release.mjs prepare` brings up to date at a release; RS0026, which reads this side's own
  form, a union's overloads with the options optional and last, as a fault, is off in
  `.editorconfig` with its reason. No analyzer of .NET's recommended set counts parameters: inside
  the side, review holds the count, and the ratchet on the tuples of three elements or more a
  function takes holds their number ([0006](0006-a-rule-has-its-gate.md)).
  `RouterCoreTests.Sessions.cs`'s
  `Keeps_the_router_core_the_envelope_codec_and_the_transport_s_credential_out_of_the_public_surface`
  names what the list keeps out: the router's core and four types of its own, the envelope's codec,
  its envelope, its prefix and the options of its reading, the transport's credential out of what an
  admission, a resolver and a session's resolution are handed, and a credential's forwarding out of
  a handler's and a resolver's interfaces. Past the rule, inside the side alone, each work to do as
  it is touched: eight functions of `src/` take three — two private static methods, a private
  class's constructor, an internal class's constructor (`Notification`'s), an internal class's
  method, `AmqpManagement.Request`, whose third is its `CancellationToken`,
  `FailureException.OfProtocol`, internal, whose third, its detail, is a positional optional, and
  the gateway's two `Refuse`, whose third, its fields, is one too; and nineteen internal positional
  records take more than two members.
- Nothing in the build forbids a base class; review holds that, and every class and record of
  `src/` and `interop/` is sealed or static.
- An event a router raises, an error or a trace, runs on its scheduler, as a listener runs in
  JavaScript's turn: one that blocks stalls its router, as it would in Node.
- A transfer's timer fires on the thread pool and posts its end to the scheduler the transfers are
  touched on, where progress may have set it going again: each timer carries a generation, and a
  stale one ends nothing.
- A test only one side has is a row of the support matrix, which says why: a resolver that blocks
  its thread.

**Each difference the platform makes is a platform row of the support matrix**, with its test, and
each difference still open an open row, closing which is work to do
([0004](0004-one-behaviour-in-every-language.md)).

## The Tenth Man

The parameter rule met the Tenth Man
([0009](0009-conventional-commits-git-flow-and-the-tenth-man.md)) when it took an options object
after two parameters. Its objections, each with the answer that holds:

### On the parameter rule

| Objection                                                                                                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The rule is stricter than Deno's and the user's, yet calls itself Deno's                                    | Accepted: it is Deno's first two rules, and what Bead adds is stated as Bead's: every function, the options last, a token inside them, an event of two values. Deno's third rule and its latitude for a function given as an argument are not taken. The options are optional when every member is, required when one is; a third essential thing is a design to revisit, which Deno answers with the options object. |
| "Nothing essential in the options" condemns the house's own pattern, and is applied in two places only      | Accepted: the clause goes. A service layer's client takes its Bead client as its second parameter and its options, every one optional, after it ([0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)), as Connect-ES's `createClient(service, transport)` takes its transport; the C# records with `required` members stay, each a required options parameter.            |
| A `CancellationToken` cannot follow the options under CA1068, and six public methods take it after them     | Accepted: the token goes in the options whenever a function takes them, as `RequestOptions.CancellationToken` does and the TypeScript side's `signal` is, and is positional only as one of two essentials. The six are work to do, a break of the C# side, not exceptions. CA2016 reads a token parameter and not a record's member, so forwarding one held in the options is review's.                               |
| The text contradicts itself on a positional optional                                                        | Accepted in part: the rule on a positional optional is written here and in the lint, held by review, and [0006](0006-a-rule-has-its-gate.md)'s list says so. Refused: that nothing tells a positional optional from a third parameter: the count does, and a third positional is refused whatever it is.                                                                                                              |
| The TypeScript side's plugin refuses option types the house writes                                          | Accepted: the plugin accepts them, each with a case.                                                                                                                                                                                                                                                                                                                                                                  |
| The TypeScript side's plugin passes what the rule refuses, and loses what `max-params` caught               | Accepted, one point in part: the plugin judges written rest tuples, refuses options not last, a second options parameter and an incoherent literal, and visits the forms with an empty body. In part: a rest indexed into an event map is judged at the map, rather than every generic rest refused unless listed; a callback whose alias ends in `Options` stays review's.                                           |
| A reflection gate on the C# side is neither clean, flawless nor simple                                      | Accepted: the C# side stays on review, and its test is among [0006](0006-a-rule-has-its-gate.md)'s gates owed until one meets that bar.                                                                                                                                                                                                                                                                               |
| Exempting positional records lets the C# side make positional calls of three to five                        | Accepted in part: a record of more than two members is a record of `init` properties, `NotifyRequest` among them, and those still positional are work as they are touched. Refused: listing them as exceptions in a gate, since no C# gate counts them; and value equality is no reason to keep a record positional, a record of `init` properties having it too.                                                     |
| For events of three values, the gate judges the listener, not the event                                     | Accepted: an event carries at most two values, a listener takes what its event carries, and the plugin judges the event maps. Reshaping the five events of three values breaks both sides, and is a decision of its own.                                                                                                                                                                                              |
| `IRouterLike` would leave the service layer with two shapes, and a fix on the C# side alone aligns `notify` | Accepted: `notify` keeps its bag beside `request`'s; the C# side takes `NotifyRequest` of `init` properties and two overloads, and the TypeScript side is unchanged ([0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md)).                                                                                                                                                |
| The gates before the service layer cost more than they give it                                              | Accepted, one point refused: the text before the gates, 0006's table edited once with them, by the user's choice. Refused: that the order was taken before the user chose it.                                                                                                                                                                                                                                         |
| "The rule does not reopen the notification's call" is half true                                             | Accepted: the old count, not the call's design, forced the notification's second call. The request and the notification have one shape, and a later round makes it one call, the payload, the callback of a notification, then the options ([0018](0018-a-services-procedures-are-typed-descriptors-served-and-called-through-one-layer.md), On the public API made simpler).                                         |
| "One or two parameters" leaves out a function of its options alone                                          | Accepted: at most two parameters, then at most one options object, everywhere.                                                                                                                                                                                                                                                                                                                                        |
